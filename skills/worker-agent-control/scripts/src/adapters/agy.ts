/**
 * @fileoverview Antigravity CLI (agy) inner-harness adapter (agy -p, --conversation, --print-timeout, --settings).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { DiscoveryError, InputError } from '../core/types.ts';
import type {
  AgyEffort,
  BudgetAllocation,
  BudgetOverride,
  CodexPermissions,
  CurrentBudgetSnapshot,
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
  StartBudgetValues,
  TaskGrade,
} from '../core/types.ts';
import {
  assertNoForbiddenTokens,
  classifyHttpStatus,
  DEFAULT_SOFT_RESUME_LIMIT,
  EFFORT_FLAG_PATTERN,
  extractHttpStatusFromText,
  isConnectionErrorText,
  isRecord,
  isUuid,
  MODEL_FLAG_PATTERN,
  parseDurationSeconds,
  placeholdersIn,
  PROVIDER_BUDGET_FLOORS,
  PROVIDER_SCALE_CEILINGS,
  rejectNonCodexPermissions,
  replaceFlagValue,
  resumeIsStartPlusSession,
  scaleUpBudgetValue,
} from './common.ts';

const VALID_AGY_EFFORTS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/** Default start argv template for Antigravity CLI (agy). */
export const AGY_DEFAULT_START: readonly string[] = [
  '-p',
  '{prompt}',
  '--output-format',
  'stream-json',
  '--model',
  '{model}',
  '--effort',
  '{effort}',
];

/** Default resume argv template for Antigravity CLI (agy). */
export const AGY_DEFAULT_RESUME: readonly string[] = [
  '-p',
  '{prompt}',
  '--output-format',
  'stream-json',
  '--model',
  '{model}',
  '--effort',
  '{effort}',
  '--conversation',
  '{session_id}',
];

const AGY_RULE_PATTERN = /^([a-z0-9_]+)\(([\s\S]*)\)$/i;
const AGY_ERROR_LINE_PATTERN = /AGY_ERROR:\s*(\{[\s\S]*\})/;
const AGY_RESOURCE_EXHAUSTED_429_PATTERN = /RESOURCE_EXHAUSTED\s*\(code\s+429\)/i;
const AGY_AUTH_REQUIRED_PATTERN = /authentication required/i;

/**
 * Validates an agy `--settings` JSON file and rejects deprecated Claude-style command/path globs
 * in non-regex `permissions.deny` rules (e.g. `command(rm *)`, `write_file(/etc/*)`), while
 * preserving valid tool-level wildcards (`write_file(*)`, `read_file(*)`) and `regex:` rules.
 */
export function validateAgySettingsFile(settingsPath: string): void {
  let rawText: string;
  try {
    rawText = fs.readFileSync(settingsPath, 'utf8');
  } catch (err: unknown) {
    throw new InputError(
      `cannot read agy --settings file (${settingsPath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err: unknown) {
    throw new InputError(
      `invalid JSON in agy --settings file (${settingsPath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isRecord(parsed)) {
    throw new InputError(`agy --settings file must contain a JSON object (${settingsPath})`);
  }
  const permissions = parsed['permissions'];
  if (permissions === undefined) {
    return;
  }
  if (!isRecord(permissions)) {
    throw new InputError(`agy --settings permissions must be a JSON object (${settingsPath})`);
  }
  const deny = permissions['deny'];
  if (deny === undefined) {
    return;
  }
  if (!Array.isArray(deny)) {
    throw new InputError(`agy --settings permissions.deny must be an array (${settingsPath})`);
  }
  for (const entry of deny) {
    if (typeof entry !== 'string') {
      throw new InputError(`agy --settings permissions.deny entries must be strings (${settingsPath})`);
    }
    const match = AGY_RULE_PATTERN.exec(entry.trim());
    if (match === null) {
      continue;
    }
    const tool = match[1].toLowerCase();
    const arg = match[2];
    if (arg === '*' || arg.startsWith('regex:')) {
      continue;
    }
    const hasDeprecatedGlob =
      /(?:\s|\/)[^)]*\*/.test(arg) ||
      ((tool === 'command' || tool === 'write_file' || tool === 'read_file') && arg.includes('*'));
    if (hasDeprecatedGlob) {
      throw new InputError(
        `deprecated glob syntax in agy --settings permissions.deny rule "${entry}" (${settingsPath}): ` +
          'use prefix matching (e.g. command(rm), write_file(/etc)), tool-level wildcard tool(*), or regex: syntax',
      );
    }
  }
}

interface ParsedAgyErrors {
  readonly classification: RunnerFailureClassification | null;
  readonly remainingText: string;
}

function parseAgyErrors(text: string): ParsedAgyErrors {
  let classification: RunnerFailureClassification | null = null;
  const remainingLines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = AGY_ERROR_LINE_PATTERN.exec(line);
    if (match === null) {
      remainingLines.push(line);
      continue;
    }
    let obj: unknown;
    try {
      obj = JSON.parse(match[1]);
    } catch {
      remainingLines.push(line);
      continue;
    }
    if (!isRecord(obj)) {
      remainingLines.push(line);
      continue;
    }
    if (classification === null) {
      const code = obj['error_code'];
      const kind = obj['code_kind'];
      if (typeof code === 'number' && Number.isInteger(code) && (kind === 'http' || kind === undefined)) {
        const classified = classifyHttpStatus(code, 'api_error');
        if (classified !== null) {
          classification = classified;
        }
      }
    }
  }
  return { classification, remainingText: remainingLines.join('\n') };
}

function classifyAgyFailure(
  obs: NativeObservation,
  exitCode: number | null,
  stderr: string,
): RunnerFailureClassification {
  if (obs.outcome === 'native_success') {
    return { plane: 'none', rotatable: false, reason: 'native_success', http_status: null };
  }
  if (exitCode === 127) {
    return { plane: 'runner', rotatable: true, reason: 'missing_binary', http_status: null };
  }
  if (obs.outcome === 'permission_denied') {
    return { plane: 'permission', rotatable: false, reason: 'permission_denied', http_status: null };
  }
  const combined = [...obs.errors, stderr].join('\n');
  const parsedErrors = parseAgyErrors(combined);
  if (parsedErrors.classification !== null) {
    return parsedErrors.classification;
  }
  if (AGY_RESOURCE_EXHAUSTED_429_PATTERN.test(combined)) {
    return { plane: 'runner', rotatable: true, reason: 'api_error', http_status: 429 };
  }
  const zeroEvents = obs.outcome === 'invalid_events' || obs.errors.includes('AGY_RESULT_MISSING');
  if (zeroEvents && exitCode !== null && exitCode !== 0 && AGY_AUTH_REQUIRED_PATTERN.test(stderr)) {
    return { plane: 'runner', rotatable: true, reason: 'agy_auth_required', http_status: null };
  }
  const httpStatus = extractHttpStatusFromText(parsedErrors.remainingText);
  if (httpStatus !== null) {
    const classified = classifyHttpStatus(httpStatus, 'api_error');
    if (classified !== null) {
      return classified;
    }
  }
  if (isConnectionErrorText(combined)) {
    return { plane: 'runner', rotatable: true, reason: 'api_error', http_status: null };
  }
  return { plane: 'task', rotatable: false, reason: obs.outcome, http_status: null };
}

function attachAgyClassification(
  obs: NativeObservation,
  exitCode: number | null,
  stderr: string,
): NativeObservation {
  return { ...obs, runnerFailure: classifyAgyFailure(obs, exitCode, stderr) };
}

export const AGY_DISCOVERY_DENY: readonly string[] = [
  'write_file',
  'command',
  'unsandboxed',
  'read_url',
  'execute_url',
  'mcp',
];

export const AGY_DISCOVERY_PERMISSIONS =
  `session-allow(read_file:workspace)+session-deny(${AGY_DISCOVERY_DENY.join(',')})`;

/** Session settings written for one agy discovery run. */
export interface AgyDiscoverySessionSettings {
  readonly permissions: {
    readonly allow: readonly string[];
    readonly deny: readonly string[];
  };
}

/**
 * Returns the absolute folders that get a `read_file` allow rule: the workspace and its Git metadata folder.
 * The rules do not confine reads to these folders (see references/execution.md).
 *
 * agy 1.5.30 headless mode cannot prompt for `read_file`, so discovery needs explicit allow rules.
 * The Git folder is listed even when it sits inside the workspace because agy guards `.git` by default.
 * A worktree or submodule pointer (`.git` file with `gitdir: <path>`) resolves to the real Git folder.
 * Only `fs` is used; no Git process is spawned.
 *
 * @param workspace Absolute, already-resolved workspace path.
 */
export function agyDiscoveryReadRoots(workspace: string): readonly string[] {
  const roots: string[] = [workspace];
  const dotGit = path.join(workspace, '.git');
  let gitDir: string | null = null;
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) {
      gitDir = fs.realpathSync(dotGit);
    } else if (stat.isFile()) {
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (match !== null) {
        gitDir = fs.realpathSync(path.resolve(workspace, match[1]));
      }
    }
  } catch {
    // A missing or unreadable Git pointer adds no rule; discovery's own Git check reports it.
    gitDir = null;
  }
  if (gitDir !== null && !roots.includes(gitDir)) {
    roots.push(gitDir);
  }
  return roots;
}

/**
 * Builds the agy discovery session settings: workspace-scoped `read_file` allow plus the fixed deny list.
 *
 * @param workspace Absolute, already-resolved workspace path.
 */
export function agyDiscoverySessionSettings(workspace: string): AgyDiscoverySessionSettings {
  return {
    permissions: {
      allow: agyDiscoveryReadRoots(workspace).map((root) => `read_file(${root})`),
      deny: AGY_DISCOVERY_DENY.map((name) => `${name}(*)`),
    },
  };
}

const AGY_DENIAL_PREFIX = 'permission check failed for ';
const AGY_SOFT_DENY_MARK = 'auto-denied';

/** Linux MAX_ARG_STRLEN safety cap (128 KiB hard limit -> 100 000 UTF-8 bytes safe cap). */
export const AGY_PROMPT_ARG_LIMIT = 100_000;

const AGY_FORBIDDEN_TOKENS: ReadonlySet<string> = new Set([
  '--continue',
  '-c',
  '--add-dir',
  '--remote-agent',
  '--remote-control',
  '-i',
  '--prompt-interactive',
]);

const AGY_FORBIDDEN_PREFIXES: readonly string[] = [
  '--continue=',
  '--add-dir=',
  '--remote-agent=',
  '--remote-control=',
  '--prompt-interactive=',
];

const PROMPT_FLAGS: ReadonlySet<string> = new Set(['-p', '--print', '--prompt']);

function isAgyForbidden(token: string): boolean {
  return AGY_FORBIDDEN_TOKENS.has(token) || AGY_FORBIDDEN_PREFIXES.some((prefix) => token.startsWith(prefix));
}

function promptSlotValid(argv: readonly string[]): boolean {
  let count = 0;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '{prompt}') {
      count += 1;
      if (i === 0 || !PROMPT_FLAGS.has(argv[i - 1])) {
        return false;
      }
    } else if (argv[i].includes('{prompt}')) {
      return false;
    }
  }
  return count === 1;
}

function streamJsonOnce(argv: readonly string[]): boolean {
  let count = 0;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--output-format' && i + 1 < argv.length) {
      if (argv[i + 1] !== 'stream-json') {
        return false;
      }
      count += 1;
      i += 1;
    } else if (argv[i].startsWith('--output-format=')) {
      if (argv[i] !== '--output-format=stream-json') {
        return false;
      }
      count += 1;
    }
  }
  return count === 1;
}

interface ParsedAgyStream {
  readonly conversationId: string;
  readonly model: string | null;
  readonly result: Record<string, unknown>;
  readonly permissionDenials: readonly PermissionDenial[];
  readonly softDenyNotices: readonly string[];
}

function parseAgyStream(stdout: string, stderr: string): ParsedAgyStream {
  const conversations: unknown[] = [];
  const inits: Record<string, unknown>[] = [];
  const results: Record<string, unknown>[] = [];
  const denialsByStep = new Map<string, PermissionDenial>();
  let unindexedDenialCount = 0;

  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') {
      continue;
    }
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      throw new DiscoveryError('AGY_EVENT_INVALID');
    }
    if (!isRecord(event) || typeof event['event'] !== 'string') {
      throw new DiscoveryError('AGY_EVENT_INVALID');
    }
    const kind = event['event'];
    if (kind !== 'init' && kind !== 'step_update' && kind !== 'result') {
      continue;
    }
    const body = event[kind];
    if (!isRecord(body)) {
      throw new DiscoveryError('AGY_EVENT_INVALID');
    }
    const convSource = kind === 'init' ? event : body;
    conversations.push(convSource['conversation_id']);
    if (kind === 'init') {
      inits.push(body);
    } else if (kind === 'result') {
      results.push(body);
    } else if (body['step_type'] === 'tool' && body['state'] === 'ERROR') {
      const tool = body['tool_info'];
      const errObj = isRecord(tool) ? tool['error'] : null;
      const message = isRecord(errObj) ? errObj['message'] : null;
      if (typeof message === 'string' && message.startsWith(AGY_DENIAL_PREFIX)) {
        const stepKey = body['step_index'] !== undefined ? String(body['step_index']) : `u-${unindexedDenialCount += 1}`;
        if (!denialsByStep.has(stepKey)) {
          const toolName = isRecord(tool) && typeof tool['name'] === 'string'
            ? tool['name']
            : (typeof body['tool_name'] === 'string' ? body['tool_name'] : null);
          denialsByStep.set(stepKey, {
            tool: toolName,
            parameters: isRecord(tool) ? tool['parameters'] ?? null : null,
            message,
          });
        }
      }
    }
  }

  if (inits.length > 1 || results.length > 1) {
    throw new DiscoveryError('AGY_EVENT_INVALID');
  }
  if (results.length === 0) {
    throw new DiscoveryError('AGY_RESULT_MISSING');
  }

  const firstConv = conversations[0];
  if (!isUuid(firstConv) || !conversations.every((entry) => entry === firstConv)) {
    throw new DiscoveryError('AGY_CONVERSATION_INVALID');
  }

  const result = results[0];
  const softDenyNotices = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.includes(AGY_SOFT_DENY_MARK));

  let permissionDenials: PermissionDenial[] = [...denialsByStep.values()];
  if (permissionDenials.length === 0 && Array.isArray(result['denied_actions']) && result['denied_actions'].length > 0) {
    permissionDenials = result['denied_actions'].map((entry) => ({
      tool: isRecord(entry) && typeof entry['tool'] === 'string' ? entry['tool'] : null,
      parameters: isRecord(entry) ? entry['parameters'] ?? null : null,
      message: typeof entry === 'string' ? entry : JSON.stringify(entry),
    }));
  } else if (permissionDenials.length === 0 && softDenyNotices.length > 0) {
    permissionDenials = softDenyNotices.map((notice) => ({
      tool: null,
      parameters: null,
      message: notice,
    }));
  }

  const initModel = inits.length === 1 && typeof inits[0]['model'] === 'string' ? inits[0]['model'] : null;

  return {
    conversationId: firstConv,
    model: initModel,
    result,
    permissionDenials,
    softDenyNotices,
  };
}

/** Inner-harness adapter for Google Antigravity CLI (agy). */
export const agyAdapter: ProviderAdapter = {
  kind: 'agy',
  capabilities: {
    turnBudget: false,
    nativeTimeoutFlag: true,
    capacityAutoRetry: false,
    reportsPermissionDenials: true,
    promptTransport: 'argv',
    supportsSchemaEnforcement: true,
  },
  defaultStartArgv: AGY_DEFAULT_START,
  defaultResumeArgv: AGY_DEFAULT_RESUME,
  promptByteLimit: AGY_PROMPT_ARG_LIMIT,
  discoveryPermissionsLabel(_codexPermissions: CodexPermissions): string {
    return AGY_DISCOVERY_PERMISSIONS;
  },

  validateDiscoveryOptions(input: DiscoveryValidationInput): void {
    rejectNonCodexPermissions(input.codexPermissions);
    if (input.effort !== null && !VALID_AGY_EFFORTS.has(input.effort)) {
      throw new InputError(`--effort must be one of: ${[...VALID_AGY_EFFORTS].join(', ')}`);
    }
  },

  resolveDiscoveryContext(input: DiscoveryValidationInput): ResolvedDiscoveryContext {
    return {
      claudeMaxTurns: null,
      hermesProfile: null,
      hermesMaxTurns: null,
      effort: input.effort as AgyEffort | null, // validated against VALID_AGY_EFFORTS above
    };
  },

  initialDiscoveryReceiptFields(input: DiscoveryValidationInput): Record<string, unknown> {
    return {
      requested_model: input.model,
      requested_effort: input.effort,
      effort_observed: false,
      native_session_id: null,
      observed_model: null,
      permission_denials: null,
      soft_deny_notices: null,
    };
  },

  validatePreflightModel(authStdout: string, requestedModel: string | null): void {
    if (requestedModel === null) {
      return;
    }
    const listed = new Set(
      authStdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .map((line) => line.split(/\s+/)[0]),
    );
    if (!listed.has(requestedModel)) {
      throw new DiscoveryError('MODEL_NOT_LISTED');
    }
  },

  applyDiscoveryParseToReceipt(receipt: Record<string, unknown>, parsed: DiscoveryParseResult): void {
    receipt['native_session_id'] = parsed.nativeSessionId;
    receipt['observed_model'] = parsed.observedModel;
    receipt['permission_denials'] = parsed.permissionDenials;
    receipt['soft_deny_notices'] = parsed.softDenyNotices;
  },

  allocateBudget(grade: TaskGrade, spec: GradeSpec, overrides: BudgetOverride): BudgetAllocation {
    const backoffSeconds = overrides.backoff_seconds ?? 15;
    const softResumeLimit = overrides.soft_resume_limit ?? DEFAULT_SOFT_RESUME_LIMIT;
    const printTimeoutSeconds = Math.max(
      PROVIDER_BUDGET_FLOORS.agyMinPrintTimeoutSeconds,
      overrides.print_timeout_seconds ?? spec.agyPrintTimeoutSeconds,
    );
    const minAttempt = printTimeoutSeconds + 60;
    const attemptTimeoutSeconds = Math.max(minAttempt, overrides.attempt_timeout_seconds ?? minAttempt);
    const burstSeconds = Math.max(
      attemptTimeoutSeconds + backoffSeconds + 60,
      overrides.burst_seconds ?? attemptTimeoutSeconds * 2,
    );
    return {
      provider: 'agy',
      grade,
      controlPattern: spec.controlPattern,
      maxTurns: null,
      printTimeoutSeconds,
      attemptTimeoutSeconds,
      burstSeconds,
      additionalCapacityAttempts: 0,
      backoffSeconds,
      softResumeLimit,
      unsupportedKnobs: ['max_turns', 'capacity_auto_retry'],
    };
  },

  scaleBudgetForReinvocation(current: CurrentBudgetSnapshot): BudgetOverride {
    const basePrint = current.printTimeoutSeconds ?? PROVIDER_BUDGET_FLOORS.agyMinPrintTimeoutSeconds;
    const nextPrint = scaleUpBudgetValue(
      basePrint,
      PROVIDER_BUDGET_FLOORS.agyMinPrintTimeoutSeconds,
      PROVIDER_SCALE_CEILINGS.agyMaxPrintTimeoutSeconds,
    );
    if (current.attemptTimeoutSeconds === null) {
      return {
        print_timeout_seconds: nextPrint,
        reason: 'scale_up_after_print_timeout',
      };
    }
    const nextAttempt = Math.min(
      PROVIDER_SCALE_CEILINGS.attemptTimeoutSeconds,
      Math.max(nextPrint + 60, current.attemptTimeoutSeconds),
    );
    const nextBurst = Math.max(current.burstSeconds ?? 0, nextAttempt + current.backoffSeconds + 60);
    return {
      print_timeout_seconds: nextPrint,
      attempt_timeout_seconds: nextAttempt,
      burst_seconds: nextBurst,
      reason: 'scale_up_after_print_timeout',
    };
  },

  buildDefaultTemplates(
    profile: ExecutorRequest['profile'],
  ): { readonly start: readonly string[]; readonly resume: readonly string[] } {
    if (profile.model !== null && profile.effort !== null) {
      return { start: AGY_DEFAULT_START, resume: AGY_DEFAULT_RESUME };
    }
    const start: string[] = ['-p', '{prompt}', '--output-format', 'stream-json'];
    if (profile.model !== null) {
      start.push('--model', '{model}');
    }
    if (profile.effort !== null) {
      start.push('--effort', '{effort}');
    }
    return { start, resume: [...start, '--conversation', '{session_id}'] };
  },

  buildPreflightArgv(binary: string): readonly string[] {
    return [binary, 'models'];
  },

  buildDiscoverySpawn(ctx: DiscoveryInvocationContext): SpawnSpec {
    const settingsPath = path.join(ctx.outputDir, 'session-settings.json');
    fs.writeFileSync(
      settingsPath,
      `${JSON.stringify(agyDiscoverySessionSettings(ctx.workspace), null, 2)}\n`,
      'utf8',
    );
    const argv: string[] = [
      '-p',
      ctx.prompt,
      '--output-format',
      'stream-json',
      '--json-schema',
      path.join(ctx.outputDir, 'schema.json'),
      '--disable-slash-commands',
      '--settings',
      settingsPath,
    ];
    if (ctx.model !== null) {
      argv.push('--model', ctx.model);
    }
    if (ctx.effort !== null) {
      argv.push('--effort', ctx.effort);
    }
    return {
      executable: ctx.binary,
      argv,
      stdinText: null,
    };
  },

  parseDiscoveryOutput(stdout: string, stderr: string, _outputDir: string, requestedModel: string | null): DiscoveryParseResult {
    const observed = parseAgyStream(stdout, stderr);
    if (observed.permissionDenials.length > 0 || observed.softDenyNotices.length > 0) {
      throw new DiscoveryError('AGY_CONTROL_FAILED');
    }
    if (observed.result['status'] !== 'SUCCESS') {
      throw new DiscoveryError('AGY_STATUS_NOT_SUCCESS');
    }
    if (requestedModel !== null && observed.model !== requestedModel) {
      throw new DiscoveryError('MODEL_MISMATCH');
    }
    let identity: unknown = observed.result['structured_output'];
    if (identity === undefined || identity === null) {
      const response = observed.result['response'];
      if (typeof response !== 'string') {
        throw new DiscoveryError('IDENTITY_NOT_OBJECT');
      }
      try {
        identity = JSON.parse(response);
      } catch {
        throw new DiscoveryError('IDENTITY_NOT_OBJECT');
      }
    }
    if (!isRecord(identity)) {
      throw new DiscoveryError('IDENTITY_NOT_OBJECT');
    }
    return {
      identity,
      nativeSessionId: observed.conversationId,
      observedModel: observed.model,
      permissionDenials: observed.permissionDenials,
      softDenyNotices: observed.softDenyNotices,
    };
  },

  validateTemplates(start: readonly string[], resume: readonly string[], profile: ExecutorRequest['profile']): void {
    assertNoForbiddenTokens(start);
    assertNoForbiddenTokens(resume);
    for (const token of [...start, ...resume]) {
      if (isAgyForbidden(token)) {
        throw new InputError(`forbidden argv token for agy: ${token}`);
      }
    }
    const startHolders = placeholdersIn(start);
    const resumeHolders = placeholdersIn(resume);
    if (startHolders.has('session_id')) {
      throw new InputError('a start template cannot carry {session_id}');
    }
    if (!resumeHolders.has('session_id')) {
      throw new InputError('a resume template must carry {session_id}');
    }
    if (!promptSlotValid(start) || !promptSlotValid(resume)) {
      throw new InputError('agy templates must carry {prompt} exactly once right after -p, --print, or --prompt');
    }
    if (!streamJsonOnce(start) || !streamJsonOnce(resume)) {
      throw new InputError('agy templates must carry --output-format stream-json exactly once');
    }
    if (!resumeIsStartPlusSession(start, resume, 'agy')) {
      throw new InputError('agy resume template must equal start template plus only --conversation/--resume/-r and {session_id}');
    }
    if (profile.model === null) {
      if (startHolders.has('model') || start.some((token) => MODEL_FLAG_PATTERN.test(token))) {
        throw new InputError('profile.model is null: templates must not carry a model flag');
      }
    } else if (!startHolders.has('model')) {
      throw new InputError('templates must pass {model} when profile.model is set');
    }
    if (profile.effort === null) {
      if (startHolders.has('effort') || startHolders.has('effort_json') || start.some((token) => EFFORT_FLAG_PATTERN.test(token))) {
        throw new InputError('profile.effort is null: templates must not carry an effort flag');
      }
    } else if (!startHolders.has('effort') && !startHolders.has('effort_json')) {
      throw new InputError('templates must pass {effort} when profile.effort is set');
    }
  },

  validateResolvedArgv(argv: readonly string[], workspace: string): void {
    for (let i = 0; i < argv.length; i += 1) {
      const token = argv[i];
      let settingsPath: string | null = null;
      if (token === '--settings' && i + 1 < argv.length) {
        settingsPath = argv[i + 1];
        i += 1;
      } else if (token.startsWith('--settings=')) {
        settingsPath = token.slice('--settings='.length);
      }
      if (settingsPath !== null && settingsPath !== '' && !settingsPath.includes('{')) {
        const resolvedPath = path.isAbsolute(settingsPath)
          ? settingsPath
          : path.resolve(workspace, settingsPath);
        if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
          validateAgySettingsFile(resolvedPath);
        }
      }
    }
  },

  applyStartBudgetToArgv(argv: readonly string[], budget: StartBudgetValues): readonly string[] {
    if (budget.printTimeoutSeconds !== null) {
      return replaceFlagValue(argv, '--print-timeout', `${budget.printTimeoutSeconds}s`);
    }
    return argv;
  },

  applyBudgetOverrideToArgv(argv: readonly string[], override: BudgetOverride): readonly string[] {
    if (override.print_timeout_seconds !== undefined) {
      return replaceFlagValue(argv, '--print-timeout', `${override.print_timeout_seconds}s`);
    }
    return argv;
  },

  extractPrintTimeoutSeconds(argv: readonly string[]): number | null {
    for (let i = 0; i < argv.length; i += 1) {
      const token = argv[i];
      if (token === '--print-timeout' && i + 1 < argv.length) {
        return parseDurationSeconds(argv[i + 1]);
      }
      if (token.startsWith('--print-timeout=')) {
        return parseDurationSeconds(token.slice('--print-timeout='.length));
      }
    }
    return null;
  },

  classifyRunnerFailure(obs: NativeObservation, exitCode: number | null, stderr: string): RunnerFailureClassification {
    return classifyAgyFailure(obs, exitCode, stderr);
  },

  observeAttempt(
    stdout: string,
    stderr: string,
    exitCode: number | null,
    _finalFile: string,
    expectedSession: string | null,
  ): NativeObservation {
    let parsed: ParsedAgyStream;
    try {
      parsed = parseAgyStream(stdout, stderr);
    } catch (err: unknown) {
      const code = err instanceof DiscoveryError ? err.code : 'AGY_EVENT_INVALID';
      return attachAgyClassification(
        {
          outcome: code === 'AGY_CONVERSATION_INVALID' ? 'session_unresolved' : 'invalid_events',
          sessionId: expectedSession,
          primaryModels: [],
          usageModels: [],
          childModels: [],
          permissionDenials: [],
          softDenyNotices: stderr
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.includes(AGY_SOFT_DENY_MARK)),
          errors: [code],
          finalText: null,
          finishedReason: null,
          rawUsage: null,
        },
        exitCode,
        stderr,
      );
    }

    if (expectedSession !== null && parsed.conversationId !== expectedSession) {
      return attachAgyClassification(
        {
          outcome: 'session_unresolved',
          sessionId: expectedSession,
          primaryModels: parsed.model !== null ? [parsed.model] : [],
          usageModels: [],
          childModels: [],
          permissionDenials: parsed.permissionDenials,
          softDenyNotices: parsed.softDenyNotices,
          errors: [`conversation mismatch: expected ${expectedSession}, got ${parsed.conversationId}`],
          finalText: null,
          finishedReason: typeof parsed.result['finished_reason'] === 'string' ? parsed.result['finished_reason'] : null,
          rawUsage: parsed.result['usage'] ?? null,
        },
        exitCode,
        stderr,
      );
    }

    const status = parsed.result['status'];
    const finishedReason = typeof parsed.result['finished_reason'] === 'string' ? parsed.result['finished_reason'] : null;
    const response = parsed.result['response'];
    const finalText = typeof response === 'string' && response.trim() !== ''
      ? response
      : (parsed.result['structured_output'] !== undefined && parsed.result['structured_output'] !== null
        ? JSON.stringify(parsed.result['structured_output'])
        : null);

    const errors: string[] = [];
    if (parsed.result['error'] !== undefined && parsed.result['error'] !== null) {
      errors.push(typeof parsed.result['error'] === 'string' ? parsed.result['error'] : JSON.stringify(parsed.result['error']));
    }

    const nominalSuccess = exitCode === 0 && status === 'SUCCESS' && finalText !== null;
    let outcome: NativeObservation['outcome'];
    if (parsed.permissionDenials.length > 0) {
      outcome = nominalSuccess ? 'native_success' : 'permission_denied';
    } else if (status === 'ERROR' && finishedReason === 'print_timeout') {
      // agy capacity is NEVER inferred; only print_timeout is an open budget checkpoint.
      outcome = 'budget_exhausted';
    } else if (status === 'ERROR') {
      outcome = 'native_error';
    } else if (nominalSuccess) {
      outcome = 'native_success';
    } else {
      outcome = 'native_failure';
    }

    return attachAgyClassification(
      {
        outcome,
        sessionId: parsed.conversationId,
        primaryModels: parsed.model !== null ? [parsed.model] : [],
        usageModels: [],
        childModels: [],
        permissionDenials: parsed.permissionDenials,
        softDenyNotices: parsed.softDenyNotices,
        errors,
        finalText,
        finishedReason,
        rawUsage: parsed.result['usage'] ?? null,
      },
      exitCode,
      stderr,
    );
  },
};
