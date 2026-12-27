/**
 * @fileoverview Hermes Agent inner-harness adapter
 * (hermes -p <profile> chat --query-file - --format stream-json, --resume <id>, sessions export).
 */

import { DiscoveryError, InputError } from '../core/types.ts';
import type {
  BudgetAllocation,
  BudgetOverride,
  CodexPermissions,
  CurrentBudgetSnapshot,
  DiscoveryAuditResult,
  DiscoveryExitInfo,
  DiscoveryInvocationContext,
  DiscoveryParseResult,
  DiscoveryValidationInput,
  ExecutorRequest,
  GradeSpec,
  NativeObservation,
  PermissionDenial,
  ProviderAdapter,
  ResolvedDiscoveryContext,
  RunnerFailureClassification,
  SpawnSpec,
  TaskGrade,
} from '../core/types.ts';
import {
  assertNoForbiddenTokens,
  DEFAULT_SOFT_RESUME_LIMIT,
  EFFORT_FLAG_PATTERN,
  isRecord,
  MODEL_FLAG_PATTERN,
  placeholdersIn,
  PROVIDER_BUDGET_FLOORS,
  PROVIDER_SCALE_CEILINGS,
  rejectNonAgyModelEffort,
  rejectNonCodexPermissions,
  resumeIsStartPlusSession,
  scaleUpBudgetValue,
} from './common.ts';

/** Hermes profile names accepted in config and argv templates. */
export const HERMES_PROFILE_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/** Default Hermes profile when a worker does not name one. */
export const HERMES_DEFAULT_PROFILE = 'default';

/** Default discovery turn cap; a Hermes session fixes it at creation. */
export const HERMES_DEFAULT_DISCOVERY_MAX_TURNS = 4;

/** Discovery toolset: exposes only meta tools and the deferred todo list (no file, shell or web tools). */
export const HERMES_DISCOVERY_TOOLSET = 'todo';

/** Tool names a read-only discovery session may expose. */
export const HERMES_READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['tool_search', 'tool_describe', 'tool_call', 'todo_list']);

/** Environment variables removed before spawning Hermes so it never attaches to an interactive TUI gateway. */
export const HERMES_SPAWN_ENV_REMOVE: readonly string[] = ['HERMES_TUI_GATEWAY_URL'];

const SESSION_PATTERN = /^local-[0-9a-f]{64}$/;
const LEGACY_SESSION_PATTERN = /^\d{8}_\d{6}_[0-9a-f]+$/;
const INPUT_REQUIRED_MARK = 'Input required';
const BUDGET_ERROR_PATTERN = /max.?turns|iteration|budget/i;

const HERMES_FORBIDDEN_TOKENS: ReadonlySet<string> = new Set([
  '-z',
  '--oneshot',
  '-c',
  '--continue',
  '--checkpoints',
  '--run-budget',
  '-w',
  '--worktree',
  '--accept-hooks',
  '--safe-mode',
  '--pass-session-id',
  'latest',
  '-q',
  '--query',
]);

const HERMES_FORBIDDEN_PREFIXES: readonly string[] = [
  '--oneshot=',
  '--continue=',
  '--checkpoints=',
  '--run-budget=',
  '--worktree=',
  '--resume=latest',
  '--query=',
];

/**
 * Exact option names a hermes run/resume template may carry. Hermes parses argv with argparse
 * (`allow_abbrev` on), so a prefix such as `--cont` or `--yol`, or an attached short value such as
 * `-rlatest`, would silently select another option; every `-`-led token must match this list in full.
 * `--resume` is accepted only in a resume template (checked separately).
 */
const HERMES_ALLOWED_FLAGS: ReadonlySet<string> = new Set([
  '-p',
  '--profile',
  '--query-file',
  '--format',
  '--source',
  '--in',
  '-t',
  '--max-turns',
  '-m',
  '--model',
  '--resume',
]);

const DISCOVERY_PROMPT_NOTE =
  'You have no file or shell tools in this session. Treat the project instruction file and the workspace snapshot ' +
  '(root, branch) injected into your system prompt as the files you read; list in context_files_read only files whose ' +
  'content you actually see there. If no branch is shown to you, report branch as an empty string instead of guessing. ' +
  'The provider field names the CLI harness that ran you, not your model or its backend: you are running under ' +
  'Hermes Agent, so report provider as "hermes". ' +
  'Return the JSON object as plain text without code fences.';

/** Checks whether a value is a Hermes native session id (current `local-<sha256>` or legacy timestamp form). */
export function isHermesSessionId(value: unknown): value is string {
  return typeof value === 'string' && (SESSION_PATTERN.test(value) || LEGACY_SESSION_PATTERN.test(value));
}

function isHermesForbidden(token: string): boolean {
  return HERMES_FORBIDDEN_TOKENS.has(token) || HERMES_FORBIDDEN_PREFIXES.some((prefix) => token.startsWith(prefix));
}

/**
 * Rejects any `-`-led template token that is not an exact allowlisted option (or `--option=value` of one).
 * The lone `-` is accepted only as the value of `--query-file`.
 */
function assertAllowedFlags(argv: readonly string[]): void {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('-')) {
      continue;
    }
    if (token === '-') {
      if (i > 0 && argv[i - 1] === '--query-file') {
        continue;
      }
      throw new InputError('hermes templates may use a lone - only as the value of --query-file');
    }
    const name = token.startsWith('--') && token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
    if (!HERMES_ALLOWED_FLAGS.has(name)) {
      throw new InputError(`hermes template option is not on the allowlist (exact names only, no abbreviations or attached values): ${token}`);
    }
  }
}

/** Collects every value given to a flag in `--flag value` or `--flag=value` form; a dangling flag yields null. */
function flagValues(argv: readonly string[], flags: readonly string[]): (string | null)[] {
  const values: (string | null)[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (flags.includes(token)) {
      values.push(i + 1 < argv.length ? argv[i + 1] : null);
      i += 1;
      continue;
    }
    for (const flag of flags) {
      if (flag.startsWith('--') && token.startsWith(`${flag}=`)) {
        values.push(token.slice(flag.length + 1));
      }
    }
  }
  return values;
}

function assertSingleFlag(argv: readonly string[], flags: readonly string[], accept: (value: string) => boolean, rule: string): void {
  const values = flagValues(argv, flags);
  if (values.length !== 1 || values[0] === null || !accept(values[0])) {
    throw new InputError(`hermes templates must carry ${rule} exactly once`);
  }
}

function stderrSessionId(stderr: string): string | null {
  let tagged: string | null = null;
  let banner: string | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const taggedMatch = /^\s*session_id:\s*(\S+)\s*$/.exec(line);
    if (taggedMatch !== null) {
      tagged = taggedMatch[1];
      continue;
    }
    const bannerMatch = /^\s*Session:\s*(\S+)\s*$/.exec(line);
    if (bannerMatch !== null) {
      banner = bannerMatch[1];
    }
  }
  return tagged ?? banner;
}

function stringOrJson(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

interface ParsedHermesStream {
  readonly initModel: string | null;
  readonly result: Record<string, unknown> | null;
  readonly toolErrors: readonly PermissionDenial[];
  readonly inputRequiredNotices: readonly string[];
  readonly sessionId: string | null;
  readonly sessionValid: boolean;
}

/** Parses Hermes stream-json stdout; the last `result` line is canonical. Throws only on malformed event lines. */
function parseHermesStream(stdout: string, stderr: string): ParsedHermesStream {
  let initModel: string | null = null;
  let result: Record<string, unknown> | null = null;
  const toolErrors: PermissionDenial[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') {
      continue;
    }
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      throw new DiscoveryError('HERMES_EVENT_INVALID');
    }
    if (!isRecord(event) || typeof event['type'] !== 'string') {
      throw new DiscoveryError('HERMES_EVENT_INVALID');
    }
    switch (event['type']) {
      case 'system': {
        if (event['subtype'] === 'init' && typeof event['model'] === 'string' && event['model'] !== '') {
          initModel = event['model'];
        }
        break;
      }
      case 'tool_result': {
        if (event['is_error'] === true) {
          toolErrors.push({
            tool: typeof event['name'] === 'string' ? event['name'] : null,
            parameters: null,
            message: stringOrJson(event['output']) ?? '',
          });
        }
        break;
      }
      case 'result': {
        result = event;
        break;
      }
      default: {
        break;
      }
    }
  }

  const resultId = result !== null && typeof result['session_id'] === 'string' && result['session_id'] !== ''
    ? result['session_id']
    : null;
  const errId = stderrSessionId(stderr);
  const sessionId = resultId ?? errId;
  const sessionValid = isHermesSessionId(sessionId) && !(resultId !== null && errId !== null && resultId !== errId);

  return {
    initModel,
    result,
    toolErrors,
    inputRequiredNotices: stderr
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.includes(INPUT_REQUIRED_MARK)),
    sessionId,
    sessionValid,
  };
}

function parseIdentityText(text: unknown): Record<string, unknown> {
  if (typeof text !== 'string') {
    throw new DiscoveryError('IDENTITY_NOT_OBJECT');
  }
  let body = text.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/.exec(body);
  if (fenced !== null) {
    body = fenced[1].trim();
  }
  let identity: unknown;
  try {
    identity = JSON.parse(body);
  } catch {
    throw new DiscoveryError('IDENTITY_NOT_OBJECT');
  }
  if (!isRecord(identity)) {
    throw new DiscoveryError('IDENTITY_NOT_OBJECT');
  }
  return identity;
}

function statusLineValue(stdout: string, label: string): string | null {
  const match = new RegExp(`^\\s*${label}:[ \\t]*(.*)$`, 'm').exec(stdout);
  if (match === null) {
    return null;
  }
  const value = match[1].trim();
  return value === '' ? null : value;
}

function parseJsonField(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function exportedToolNames(raw: unknown): string[] | null {
  const parsed = parseJsonField(raw);
  if (!isRecord(parsed) || !Array.isArray(parsed['tools'])) {
    return null;
  }
  const names: string[] = [];
  for (const tool of parsed['tools']) {
    const fn = isRecord(tool) ? tool['function'] : null;
    const name = isRecord(fn) ? fn['name'] : null;
    if (typeof name !== 'string' || name === '') {
      return null;
    }
    names.push(name);
  }
  return names;
}

function hermesProfileOf(ctx: DiscoveryInvocationContext): string {
  const profile = ctx.hermesProfile ?? HERMES_DEFAULT_PROFILE;
  if (!HERMES_PROFILE_PATTERN.test(profile)) {
    throw new DiscoveryError('CONFIG_HERMES_PROFILE_INVALID');
  }
  return profile;
}

function classifyHermesFailure(
  obs: NativeObservation,
  exitCode: number | null,
  _stderr: string,
): RunnerFailureClassification {
  if (obs.outcome === 'native_success') {
    return { plane: 'none', rotatable: false, reason: 'native_success', http_status: null };
  }
  if (exitCode === 127) {
    return { plane: 'runner', rotatable: true, reason: 'missing_binary', http_status: null };
  }
  if (exitCode === 3 || obs.outcome === 'permission_denied') {
    return { plane: 'permission', rotatable: false, reason: 'approval_required', http_status: null };
  }
  return { plane: 'task', rotatable: false, reason: obs.outcome, http_status: null };
}

function observation(
  outcome: NativeObservation['outcome'],
  sessionId: string | null,
  exitCode: number | null,
  stderr: string,
  fields: Partial<NativeObservation> = {},
): NativeObservation {
  const base: NativeObservation = {
    outcome,
    sessionId,
    primaryModels: [],
    usageModels: [],
    childModels: [],
    permissionDenials: [],
    softDenyNotices: [],
    errors: [],
    finalText: null,
    finishedReason: null,
    rawUsage: null,
    ...fields,
  };
  return { ...base, runnerFailure: classifyHermesFailure(base, exitCode, stderr) };
}

/** Inner-harness adapter for Hermes Agent (Nous Research) via its gateway-backed stream-json chat. */
export const hermesAdapter: ProviderAdapter = {
  kind: 'hermes',
  capabilities: {
    turnBudget: true,
    nativeTimeoutFlag: false,
    capacityAutoRetry: false,
    reportsPermissionDenials: true,
    promptTransport: 'stdin',
    supportsSchemaEnforcement: false,
  },
  defaultStartArgv: null,
  defaultResumeArgv: null,
  exclusiveConfigKeys: ['hermes_profile', 'hermes_discovery_max_turns'],
  exclusiveConfigKeyErrorPrefix: 'CONFIG_HERMES_KEY_FOR_NON_HERMES',
  timeoutSignal: 'SIGINT',
  spawnEnvRemove: HERMES_SPAWN_ENV_REMOVE,
  discoveryPromptNote: DISCOVERY_PROMPT_NOTE,
  discoveryBranchFallback: true,
  discoveryProviderFallback: true,
  discoveryContextFilesBasis: 'system_prompt_injection',
  discoveryPermissionsLabel(_codexPermissions: CodexPermissions): string {
    return `toolset(${HERMES_DISCOVERY_TOOLSET})`;
  },

  validateWorkerConfig(config: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (config['hermes_profile'] !== undefined) {
      const rawProfile = config['hermes_profile'];
      if (typeof rawProfile !== 'string' || !HERMES_PROFILE_PATTERN.test(rawProfile)) {
        throw new DiscoveryError('CONFIG_HERMES_PROFILE_INVALID');
      }
      out['hermes_profile'] = rawProfile;
    }
    if (config['hermes_discovery_max_turns'] !== undefined) {
      const rawTurns = config['hermes_discovery_max_turns'];
      if (typeof rawTurns !== 'number' || !Number.isInteger(rawTurns) || rawTurns <= 0) {
        throw new DiscoveryError('CONFIG_POSITIVE_INTEGER_REQUIRED:hermes_discovery_max_turns');
      }
      out['hermes_discovery_max_turns'] = rawTurns;
    }
    return out;
  },

  validateDiscoveryOptions(input: DiscoveryValidationInput): void {
    rejectNonCodexPermissions(input.codexPermissions);
    rejectNonAgyModelEffort(input.model, input.effort);
  },

  resolveDiscoveryContext(input: DiscoveryValidationInput): ResolvedDiscoveryContext {
    const rawProfile = input.config['hermes_profile'];
    const rawTurns = input.config['hermes_discovery_max_turns'];
    return {
      claudeMaxTurns: null,
      hermesProfile: typeof rawProfile === 'string' ? rawProfile : HERMES_DEFAULT_PROFILE,
      hermesMaxTurns: typeof rawTurns === 'number' ? rawTurns : HERMES_DEFAULT_DISCOVERY_MAX_TURNS,
      effort: null,
    };
  },

  initialDiscoveryReceiptFields(
    _input: DiscoveryValidationInput,
    resolved: ResolvedDiscoveryContext,
  ): Record<string, unknown> {
    return {
      hermes_profile: resolved.hermesProfile,
      hermes_status: null,
      native_session_id: null,
      observed_model: null,
      hermes_billing_provider: null,
      hermes_gateway_runtime: null,
      hermes_tool_names: null,
      hermes_tool_call_count: null,
      hermes_git_branch: null,
      hermes_result_error: null,
      hermes_pending_approval: false,
      hermes_tokens: null,
      permission_denials: null,
      audit_argv: null,
    };
  },

  applyDiscoveryParseToReceipt(receipt: Record<string, unknown>, parsed: DiscoveryParseResult): void {
    receipt['native_session_id'] = parsed.nativeSessionId;
    receipt['observed_model'] = parsed.observedModel;
    receipt['permission_denials'] = parsed.permissionDenials;
  },

  allocateBudget(grade: TaskGrade, spec: GradeSpec, overrides: BudgetOverride): BudgetAllocation {
    const backoffSeconds = overrides.backoff_seconds ?? 15;
    const softResumeLimit = overrides.soft_resume_limit ?? DEFAULT_SOFT_RESUME_LIMIT;
    // maxTurns is the recommended literal for the template's --max-turns; Hermes fixes it at session creation.
    const maxTurns = Math.max(PROVIDER_BUDGET_FLOORS.claudeMinTurns, overrides.max_turns ?? spec.claudeTurns);
    const attemptTimeoutSeconds = Math.max(
      PROVIDER_BUDGET_FLOORS.hermesMinAttemptTimeoutSeconds,
      overrides.attempt_timeout_seconds ?? spec.codexTimeoutSeconds,
    );
    const burstSeconds = Math.max(
      attemptTimeoutSeconds + backoffSeconds + 60,
      overrides.burst_seconds ?? attemptTimeoutSeconds * 2,
    );
    return {
      provider: 'hermes',
      grade,
      controlPattern: spec.controlPattern,
      maxTurns,
      printTimeoutSeconds: null,
      attemptTimeoutSeconds,
      burstSeconds,
      additionalCapacityAttempts: 0,
      backoffSeconds,
      softResumeLimit,
      unsupportedKnobs: ['print_timeout_seconds', 'capacity_auto_retry', 'max_turns_on_resume'],
    };
  },

  scaleBudgetForReinvocation(current: CurrentBudgetSnapshot): BudgetOverride {
    if (current.attemptTimeoutSeconds === null) {
      return { reason: 'scale_up_after_timeout' };
    }
    // --max-turns cannot change on resume, so only wall-clock budgets scale.
    const nextAttempt = scaleUpBudgetValue(
      current.attemptTimeoutSeconds,
      PROVIDER_BUDGET_FLOORS.hermesMinAttemptTimeoutSeconds,
      PROVIDER_SCALE_CEILINGS.attemptTimeoutSeconds,
    );
    const nextBurst = Math.max(current.burstSeconds ?? 0, nextAttempt + current.backoffSeconds + 60);
    return {
      attempt_timeout_seconds: nextAttempt,
      burst_seconds: nextBurst,
      reason: 'scale_up_after_timeout',
    };
  },

  buildPreflightArgv(binary: string, hermesProfile: string | null): readonly string[] {
    return [binary, '-p', hermesProfile ?? HERMES_DEFAULT_PROFILE, 'status'];
  },

  parsePreflight(stdout: string): Record<string, unknown> {
    const status = {
      model: statusLineValue(stdout, 'Model'),
      provider: statusLineValue(stdout, 'Provider'),
      gateway: statusLineValue(stdout, 'Gateway'),
    };
    if (status.model === null) {
      throw new DiscoveryError('HERMES_MODEL_UNCONFIGURED');
    }
    return { hermes_status: status };
  },

  buildDiscoverySpawn(ctx: DiscoveryInvocationContext): SpawnSpec {
    const maxTurns = ctx.hermesMaxTurns ?? HERMES_DEFAULT_DISCOVERY_MAX_TURNS;
    return {
      executable: ctx.binary,
      argv: [
        '-p',
        hermesProfileOf(ctx),
        'chat',
        '--query-file',
        '-',
        '--format',
        'stream-json',
        '--source',
        'tool',
        '--in',
        ctx.workspace,
        '-t',
        HERMES_DISCOVERY_TOOLSET,
        '--max-turns',
        String(maxTurns),
      ],
      stdinText: ctx.prompt,
    };
  },

  parseDiscoveryOutput(stdout: string, stderr: string, _outputDir: string, _requestedModel: string | null): DiscoveryParseResult {
    const parsed = parseHermesStream(stdout, stderr);
    if (parsed.result === null) {
      throw new DiscoveryError('HERMES_RESULT_MISSING');
    }
    if (!parsed.sessionValid) {
      throw new DiscoveryError('HERMES_SESSION_INVALID');
    }
    if (parsed.toolErrors.length > 0) {
      throw new DiscoveryError('HERMES_CONTROL_FAILED');
    }
    const result = parsed.result;
    if (result['exit_code'] !== 0 || (result['error'] !== undefined && result['error'] !== null)) {
      throw new DiscoveryError('HERMES_RESULT_NOT_SUCCESS');
    }
    const identity = parseIdentityText(result['text']);
    return {
      identity,
      nativeSessionId: parsed.sessionId,
      observedModel: parsed.initModel,
      permissionDenials: parsed.toolErrors,
      softDenyNotices: parsed.inputRequiredNotices,
      receiptFields: {
        hermes_result_error: null,
        hermes_tokens: result['tokens'] ?? null,
      },
    };
  },

  describeDiscoveryExit(exitCode: number, stdout: string, stderr: string): DiscoveryExitInfo {
    let parsed: ParsedHermesStream | null = null;
    try {
      parsed = parseHermesStream(stdout, stderr);
    } catch {
      parsed = null;
    }
    let code: string;
    switch (exitCode) {
      case 124:
        code = 'TIMEOUT';
        break;
      case 2:
        code = 'HERMES_USAGE_ERROR';
        break;
      case 3:
        code = 'HERMES_INPUT_REQUIRED';
        break;
      case 130:
        code = 'HERMES_INTERRUPTED';
        break;
      default:
        code = 'CLI_EXIT_NONZERO';
    }
    const fallbackId = stderrSessionId(stderr);
    const nativeSessionId = parsed !== null
      ? (parsed.sessionValid ? parsed.sessionId : null)
      : (isHermesSessionId(fallbackId) ? fallbackId : null);
    const result = parsed?.result ?? null;
    return {
      code,
      nativeSessionId,
      permissionDenials: parsed?.toolErrors ?? null,
      receiptFields: {
        hermes_result_error: result !== null ? stringOrJson(result['error']) : null,
        hermes_pending_approval: exitCode === 3 || (result !== null && result['exit_code'] === 3),
        hermes_tokens: result !== null ? result['tokens'] ?? null : null,
      },
    };
  },

  buildDiscoveryAuditArgv(binary: string, ctx: DiscoveryInvocationContext, sessionId: string): readonly string[] {
    return [binary, '-p', hermesProfileOf(ctx), 'sessions', 'export', '--session-id', sessionId, '-'];
  },

  parseDiscoveryAudit(
    exitCode: number,
    stdout: string,
    expectedSessionId: string,
    workspace: string,
    preflightFields: Readonly<Record<string, unknown>> | null,
    ctx: DiscoveryInvocationContext,
  ): DiscoveryAuditResult {
    if (exitCode !== 0) {
      return { fields: {}, gitBranch: null, failureCode: 'HERMES_AUDIT_FAILED', providerConfirmed: false };
    }
    const firstLine = stdout.split(/\r?\n/).find((line) => line.trim() !== '');
    let exported: unknown = null;
    try {
      exported = firstLine !== undefined ? JSON.parse(firstLine) : null;
    } catch {
      exported = null;
    }
    if (!isRecord(exported)) {
      return { fields: {}, gitBranch: null, failureCode: 'HERMES_AUDIT_FAILED', providerConfirmed: false };
    }
    const modelConfig = parseJsonField(exported['model_config']);
    const toolNames = exportedToolNames(exported['tool_names']);
    const gitBranch = typeof exported['git_branch'] === 'string' && exported['git_branch'] !== '' ? exported['git_branch'] : null;
    const observedModel = typeof exported['model'] === 'string' && exported['model'] !== '' ? exported['model'] : null;
    const fields: Record<string, unknown> = {
      observed_model: observedModel,
      hermes_billing_provider: exported['billing_provider'] ?? null,
      hermes_gateway_runtime: isRecord(modelConfig) ? modelConfig['gateway_runtime'] ?? null : null,
      hermes_tool_names: toolNames,
      hermes_tool_call_count: exported['tool_call_count'] ?? null,
      hermes_git_branch: gitBranch,
      hermes_export_profile: exported['profile_name'] ?? null,
      hermes_export_source: exported['source'] ?? null,
      hermes_export_cwd: exported['cwd'] ?? null,
    };
    const status = preflightFields !== null ? preflightFields['hermes_status'] : null;
    if (isRecord(status) && typeof status['model'] === 'string' && observedModel !== null) {
      fields['hermes_model_matches_status'] = status['model'] === observedModel;
    }

    let failureCode: string | null = null;
    if (exported['id'] !== expectedSessionId || toolNames === null || exported['cwd'] !== workspace) {
      failureCode = 'HERMES_AUDIT_FAILED';
    } else if (!toolNames.every((name) => HERMES_READ_ONLY_TOOLS.has(name))) {
      failureCode = 'HERMES_TOOLSET_NOT_READ_ONLY';
    }
    // The export, not the model's self-report, proves which harness and profile ran this session here.
    const providerConfirmed =
      failureCode === null &&
      exported['id'] === expectedSessionId &&
      exported['profile_name'] === hermesProfileOf(ctx) &&
      exported['source'] === 'tool' &&
      exported['cwd'] === workspace;
    return { fields, gitBranch, failureCode, providerConfirmed };
  },

  validateTemplates(start: readonly string[], resume: readonly string[], profile: ExecutorRequest['profile']): void {
    assertNoForbiddenTokens(start);
    assertNoForbiddenTokens(resume);
    for (const token of [...start, ...resume]) {
      if (isHermesForbidden(token)) {
        throw new InputError(`forbidden argv token for hermes: ${token}`);
      }
    }
    assertAllowedFlags(start);
    assertAllowedFlags(resume);
    const startHolders = placeholdersIn(start);
    const resumeHolders = placeholdersIn(resume);
    if (startHolders.has('session_id') || start.some((token) => token === '--resume' || token.startsWith('--resume='))) {
      throw new InputError('a start template cannot carry {session_id} or --resume');
    }
    if (!resumeHolders.has('session_id')) {
      throw new InputError('a resume template must carry {session_id}');
    }
    for (const holders of [startHolders, resumeHolders]) {
      if (holders.has('prompt')) {
        throw new InputError('hermes templates must not carry {prompt}: the prompt is sent on stdin via --query-file -');
      }
      if (holders.has('max_turns')) {
        throw new InputError('hermes templates must not carry {max_turns}: --max-turns is fixed at session creation');
      }
    }
    const profileName = start.length >= 3 && (start[0] === '-p' || start[0] === '--profile') && start[2] === 'chat'
      ? start[1]
      : null;
    if (profileName === null || !HERMES_PROFILE_PATTERN.test(profileName)) {
      throw new InputError('hermes start template must begin with -p <profile> chat');
    }
    if (flagValues(start, ['-p', '--profile']).length !== 1) {
      throw new InputError('hermes templates must name the profile exactly once');
    }
    for (const argv of [start, resume]) {
      assertSingleFlag(argv, ['--query-file'], (value) => value === '-', '--query-file -');
      assertSingleFlag(argv, ['--format'], (value) => value === 'stream-json', '--format stream-json');
      assertSingleFlag(argv, ['--source'], (value) => value === 'tool', '--source tool');
      assertSingleFlag(argv, ['-t'], (value) => value !== '' && !value.startsWith('-') && !value.includes('{'), '-t <toolsets>');
      assertSingleFlag(argv, ['--max-turns'], (value) => /^[1-9]\d*$/.test(value), '--max-turns <positive integer literal>');
    }
    if (!resumeIsStartPlusSession(start, resume, 'hermes')) {
      throw new InputError('hermes resume template must equal start template plus only --resume {session_id}');
    }
    if (profile.model === null) {
      if (startHolders.has('model') || start.some((token) => MODEL_FLAG_PATTERN.test(token))) {
        throw new InputError('profile.model is null: templates must not carry a model flag');
      }
    } else if (!startHolders.has('model')) {
      throw new InputError('templates must pass {model} when profile.model is set');
    }
    if (profile.effort !== null) {
      throw new InputError('hermes has no effort flag: profile.effort must be null');
    }
    if (startHolders.has('effort') || startHolders.has('effort_json') || start.some((token) => EFFORT_FLAG_PATTERN.test(token))) {
      throw new InputError('hermes templates must not carry an effort flag');
    }
  },

  applyBudgetOverrideToArgv(argv: readonly string[], _override: BudgetOverride): readonly string[] {
    // --max-turns is session policy fixed at creation; Hermes rejects a changed value on resume.
    return argv;
  },

  extractPrintTimeoutSeconds(_argv: readonly string[]): number | null {
    return null;
  },

  classifyRunnerFailure(obs: NativeObservation, exitCode: number | null, stderr: string): RunnerFailureClassification {
    return classifyHermesFailure(obs, exitCode, stderr);
  },

  observeAttempt(
    stdout: string,
    stderr: string,
    exitCode: number | null,
    _finalFile: string,
    expectedSession: string | null,
  ): NativeObservation {
    let parsed: ParsedHermesStream;
    try {
      parsed = parseHermesStream(stdout, stderr);
    } catch (err: unknown) {
      return observation('invalid_events', expectedSession, exitCode, stderr, {
        errors: [err instanceof DiscoveryError ? err.code : 'HERMES_EVENT_INVALID'],
      });
    }
    const softDenyNotices = parsed.inputRequiredNotices;
    const primaryModels = parsed.initModel !== null ? [parsed.initModel] : [];
    const result = parsed.result;
    if (result === null) {
      const sessionId = parsed.sessionValid ? parsed.sessionId : expectedSession;
      const canceled = exitCode === 130 || exitCode === null;
      return observation(canceled ? 'canceled' : 'native_failure', sessionId, exitCode, stderr, {
        primaryModels,
        permissionDenials: parsed.toolErrors,
        softDenyNotices,
        errors: ['HERMES_RESULT_MISSING'],
      });
    }
    if (!parsed.sessionValid) {
      return observation('session_unresolved', expectedSession, exitCode, stderr, {
        primaryModels,
        permissionDenials: parsed.toolErrors,
        softDenyNotices,
        errors: [`invalid hermes session id: ${String(parsed.sessionId)}`],
      });
    }
    if (expectedSession !== null && parsed.sessionId !== expectedSession) {
      return observation('session_unresolved', expectedSession, exitCode, stderr, {
        primaryModels,
        permissionDenials: parsed.toolErrors,
        softDenyNotices,
        errors: [`session mismatch: expected ${expectedSession}, got ${String(parsed.sessionId)}`],
      });
    }

    const rc = typeof result['exit_code'] === 'number' ? result['exit_code'] : exitCode;
    const errorText = stringOrJson(result['error']);
    const interrupted = result['interrupted'] === true;
    const text = typeof result['text'] === 'string' && result['text'] !== '' ? result['text'] : null;
    const denials: PermissionDenial[] = [...parsed.toolErrors];
    let outcome: NativeObservation['outcome'];
    if (interrupted || rc === 130) {
      outcome = 'canceled';
    } else if (rc === 3) {
      outcome = 'permission_denied';
      denials.push({ tool: null, parameters: null, message: 'approval required: session detached at the gateway (exit 3)' });
    } else if (rc === 2) {
      outcome = 'native_error';
    } else if (rc === 1 && errorText !== null && BUDGET_ERROR_PATTERN.test(errorText)) {
      outcome = 'budget_exhausted';
    } else if (rc === 1) {
      outcome = 'native_error';
    } else if (rc === 0 && exitCode === 0 && text !== null) {
      outcome = 'native_success';
    } else {
      outcome = 'native_failure';
    }

    return observation(outcome, parsed.sessionId, rc, stderr, {
      primaryModels,
      permissionDenials: denials,
      softDenyNotices,
      errors: errorText !== null ? [errorText] : [],
      finalText: text,
      finishedReason: interrupted ? 'interrupted' : errorText,
      rawUsage: result['tokens'] ?? null,
    });
  },
};
