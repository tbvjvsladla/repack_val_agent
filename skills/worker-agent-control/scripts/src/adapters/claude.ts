/**
 * @fileoverview Claude Code inner-harness adapter (claude -p, --max-turns, --resume, stream-json/json).
 */

import { DiscoveryError, InputError } from '../core/types.ts';
import type {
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
  MODEL_FLAG_PATTERN,
  placeholdersIn,
  PROVIDER_BUDGET_FLOORS,
  PROVIDER_SCALE_CEILINGS,
  rejectNonAgyModelEffort,
  rejectNonCodexPermissions,
  replaceFlagValue,
  resumeIsStartPlusSession,
  scaleUpBudgetValue,
} from './common.ts';

const CLAUDE_RUNNER_ERROR_PATTERN =
  /rate.?limit|overloaded_error|authentication_error|invalid.?api.?key/i;

function classifyClaudeFailure(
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
  const parts: string[] = [...obs.errors, stderr];
  if ((obs.outcome === 'native_error' || obs.outcome === 'native_failure') && obs.finalText !== null) {
    parts.push(obs.finalText);
  }
  const combined = parts.join('\n');
  const httpStatus = extractHttpStatusFromText(combined);
  if (httpStatus !== null) {
    const classified = classifyHttpStatus(httpStatus, 'api_error');
    if (classified !== null) {
      return classified;
    }
  }
  if (isConnectionErrorText(combined) || CLAUDE_RUNNER_ERROR_PATTERN.test(combined)) {
    return { plane: 'runner', rotatable: true, reason: 'api_error', http_status: null };
  }
  return { plane: 'task', rotatable: false, reason: obs.outcome, http_status: null };
}

function attachClaudeClassification(
  obs: NativeObservation,
  exitCode: number | null,
  stderr: string,
): NativeObservation {
  return { ...obs, runnerFailure: classifyClaudeFailure(obs, exitCode, stderr) };
}

function collectDenials(raw: unknown): PermissionDenial[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: PermissionDenial[] = [];
  for (const entry of raw) {
    if (isRecord(entry)) {
      const tool = typeof entry['tool_name'] === 'string'
        ? entry['tool_name']
        : (typeof entry['tool'] === 'string' ? entry['tool'] : null);
      const message = typeof entry['message'] === 'string'
        ? entry['message']
        : JSON.stringify(entry);
      out.push({ tool, parameters: entry['tool_input'] ?? null, message });
    } else if (typeof entry === 'string') {
      out.push({ tool: null, parameters: null, message: entry });
    }
  }
  return out;
}

function collectErrors(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)));
}

/** Inner-harness adapter for Claude Code CLI. */
export const claudeAdapter: ProviderAdapter = {
  kind: 'claude',
  capabilities: {
    turnBudget: true,
    nativeTimeoutFlag: false,
    capacityAutoRetry: false,
    reportsPermissionDenials: true,
    promptTransport: 'stdin',
    supportsSchemaEnforcement: true,
  },
  defaultStartArgv: null,
  defaultResumeArgv: null,
  discoveryPermissionsLabel(_codexPermissions: CodexPermissions): string {
    return 'Read-tools-only';
  },

  validateDiscoveryOptions(input: DiscoveryValidationInput): void {
    const maxTurns = input.config['claude_discovery_max_turns'];
    if (typeof maxTurns !== 'number' || !Number.isInteger(maxTurns) || maxTurns <= 0) {
      throw new InputError('CONFIG_POSITIVE_INTEGER_REQUIRED:claude_discovery_max_turns');
    }
    rejectNonCodexPermissions(input.codexPermissions);
    rejectNonAgyModelEffort(input.model, input.effort);
  },

  resolveDiscoveryContext(input: DiscoveryValidationInput): ResolvedDiscoveryContext {
    const rawTurns = input.config['claude_discovery_max_turns'];
    return {
      claudeMaxTurns: typeof rawTurns === 'number' ? rawTurns : null,
      hermesProfile: null,
      hermesMaxTurns: null,
      effort: null,
    };
  },

  allocateBudget(grade: TaskGrade, spec: GradeSpec, overrides: BudgetOverride): BudgetAllocation {
    const backoffSeconds = overrides.backoff_seconds ?? 15;
    const softResumeLimit = overrides.soft_resume_limit ?? DEFAULT_SOFT_RESUME_LIMIT;
    const maxTurns = Math.max(PROVIDER_BUDGET_FLOORS.claudeMinTurns, overrides.max_turns ?? spec.claudeTurns);
    const attemptTimeoutSeconds = Math.max(60, overrides.attempt_timeout_seconds ?? spec.claudeTimeoutSeconds);
    const burstSeconds = Math.max(
      attemptTimeoutSeconds + backoffSeconds + 60,
      overrides.burst_seconds ?? attemptTimeoutSeconds * 2,
    );
    return {
      provider: 'claude',
      grade,
      controlPattern: spec.controlPattern,
      maxTurns,
      printTimeoutSeconds: null,
      attemptTimeoutSeconds,
      burstSeconds,
      additionalCapacityAttempts: 0,
      backoffSeconds,
      softResumeLimit,
      unsupportedKnobs: ['print_timeout_seconds', 'capacity_auto_retry'],
    };
  },

  scaleBudgetForReinvocation(current: CurrentBudgetSnapshot): BudgetOverride {
    const baseTurns = current.maxTurns ?? PROVIDER_BUDGET_FLOORS.claudeMinTurns;
    const nextTurns = scaleUpBudgetValue(
      baseTurns,
      PROVIDER_BUDGET_FLOORS.claudeMinTurns,
      PROVIDER_SCALE_CEILINGS.claudeMaxTurns,
    );
    if (current.attemptTimeoutSeconds === null) {
      return {
        max_turns: nextTurns,
        reason: 'scale_up_after_budget_exhaustion',
      };
    }
    const nextAttempt = scaleUpBudgetValue(
      current.attemptTimeoutSeconds,
      120,
      PROVIDER_SCALE_CEILINGS.attemptTimeoutSeconds,
    );
    const nextBurst = Math.max(current.burstSeconds ?? 0, nextAttempt + current.backoffSeconds + 60);
    return {
      max_turns: nextTurns,
      attempt_timeout_seconds: nextAttempt,
      burst_seconds: nextBurst,
      reason: 'scale_up_after_budget_exhaustion',
    };
  },

  buildPreflightArgv(binary: string): readonly string[] {
    return [binary, 'auth', 'status'];
  },

  buildDiscoverySpawn(ctx: DiscoveryInvocationContext): SpawnSpec {
    if (ctx.claudeMaxTurns === null || ctx.claudeMaxTurns <= 0) {
      throw new DiscoveryError('CONFIG_POSITIVE_INTEGER_REQUIRED:claude_discovery_max_turns');
    }
    return {
      executable: ctx.binary,
      argv: [
        '-p',
        '--tools',
        'Read',
        '--allowedTools',
        'Read',
        '--max-turns',
        String(ctx.claudeMaxTurns),
        '--output-format',
        'json',
        '--json-schema',
        JSON.stringify(ctx.schema),
      ],
      stdinText: ctx.prompt,
    };
  },

  parseDiscoveryOutput(stdout: string, _stderr: string, _outputDir: string, _requestedModel: string | null): DiscoveryParseResult {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new DiscoveryError('CLAUDE_ENVELOPE_INVALID');
    }
    if (!isRecord(parsed)) {
      throw new DiscoveryError('CLAUDE_ENVELOPE_INVALID');
    }
    const denials = collectDenials(parsed['permission_denials']);
    const errors = collectErrors(parsed['errors']);
    if (parsed['is_error'] !== false || errors.length > 0 || denials.length > 0) {
      throw new DiscoveryError('CLAUDE_CONTROL_FAILED');
    }
    if (parsed['subtype'] !== 'success') {
      throw new DiscoveryError('CLAUDE_SUBTYPE_NOT_SUCCESS');
    }
    let identity: unknown = parsed['structured_output'];
    if (identity === undefined || identity === null) {
      const resultText = parsed['result'];
      if (typeof resultText !== 'string') {
        throw new DiscoveryError('IDENTITY_NOT_OBJECT');
      }
      try {
        identity = JSON.parse(resultText);
      } catch {
        throw new DiscoveryError('IDENTITY_NOT_OBJECT');
      }
    }
    if (!isRecord(identity)) {
      throw new DiscoveryError('IDENTITY_NOT_OBJECT');
    }
    return {
      identity,
      nativeSessionId: typeof parsed['session_id'] === 'string' ? parsed['session_id'] : null,
      observedModel: null,
      permissionDenials: denials,
      softDenyNotices: [],
    };
  },

  validateTemplates(start: readonly string[], resume: readonly string[], profile: ExecutorRequest['profile']): void {
    assertNoForbiddenTokens(start);
    assertNoForbiddenTokens(resume);
    const startHolders = placeholdersIn(start);
    const resumeHolders = placeholdersIn(resume);
    if (startHolders.has('prompt') || resumeHolders.has('prompt')) {
      throw new InputError('{prompt} is an agy placeholder: claude receives prompts on stdin');
    }
    if (startHolders.has('session_id')) {
      throw new InputError('a start template cannot carry {session_id}');
    }
    if (!resumeHolders.has('session_id')) {
      throw new InputError('a resume template must carry {session_id}');
    }
    if (!resumeIsStartPlusSession(start, resume, 'claude')) {
      throw new InputError('claude resume template must equal start template plus only --resume/-r and {session_id}');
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

  applyStartBudgetToArgv(argv: readonly string[], budget: StartBudgetValues): readonly string[] {
    if (budget.maxTurns !== null) {
      return replaceFlagValue(argv, '--max-turns', String(budget.maxTurns));
    }
    return argv;
  },

  applyBudgetOverrideToArgv(argv: readonly string[], override: BudgetOverride): readonly string[] {
    if (override.max_turns !== undefined) {
      return replaceFlagValue(argv, '--max-turns', String(override.max_turns));
    }
    return argv;
  },

  extractPrintTimeoutSeconds(_argv: readonly string[]): number | null {
    return null;
  },

  classifyRunnerFailure(obs: NativeObservation, exitCode: number | null, stderr: string): RunnerFailureClassification {
    return classifyClaudeFailure(obs, exitCode, stderr);
  },

  observeAttempt(
    stdout: string,
    stderr: string,
    exitCode: number | null,
    _finalFile: string,
    expectedSession: string | null,
  ): NativeObservation {
    const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
    if (lines.length === 0) {
      return attachClaudeClassification(
        {
          outcome: 'invalid_events',
          sessionId: expectedSession,
          primaryModels: [],
          usageModels: [],
          childModels: [],
          permissionDenials: [],
          softDenyNotices: [],
          errors: ['empty stdout'],
          finalText: null,
          finishedReason: null,
          rawUsage: null,
        },
        exitCode,
        stderr,
      );
    }

    const events: Record<string, unknown>[] = [];
    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return attachClaudeClassification(
          {
            outcome: 'invalid_events',
            sessionId: expectedSession,
            primaryModels: [],
            usageModels: [],
            childModels: [],
            permissionDenials: [],
            softDenyNotices: [],
            errors: ['malformed json line'],
            finalText: null,
            finishedReason: null,
            rawUsage: null,
          },
          exitCode,
          stderr,
        );
      }
      if (!isRecord(parsed)) {
        return attachClaudeClassification(
          {
            outcome: 'invalid_events',
            sessionId: expectedSession,
            primaryModels: [],
            usageModels: [],
            childModels: [],
            permissionDenials: [],
            softDenyNotices: [],
            errors: ['non-object json event'],
            finalText: null,
            finishedReason: null,
            rawUsage: null,
          },
          exitCode,
          stderr,
        );
      }
      events.push(parsed);
    }

    const sessions = new Set<string>();
    const primaryModels = new Set<string>();
    const usageModels = new Set<string>();
    const childModels = new Set<string>();
    let resultEvent: Record<string, unknown> | null = null;

    for (const event of events) {
      if (typeof event['session_id'] === 'string' && event['session_id'].trim() !== '') {
        sessions.add(event['session_id']);
      }
      const eventType = event['type'];
      const subtype = event['subtype'];
      if (eventType === 'system' && subtype === 'init' && typeof event['model'] === 'string') {
        primaryModels.add(event['model']);
      } else if (eventType === 'assistant') {
        const message = event['message'];
        const parentTool = event['parent_tool_use_id'];
        if (isRecord(message) && typeof message['model'] === 'string') {
          const model = message['model'];
          if (model.startsWith('<')) {
            // Synthetic placeholder model, never primary.
          } else if (parentTool !== null && parentTool !== undefined) {
            childModels.add(model);
          } else {
            primaryModels.add(model);
          }
        }
      } else if (eventType === 'result') {
        resultEvent = event;
      }
      const modelUsage = event['modelUsage'];
      if (isRecord(modelUsage)) {
        for (const modelKey of Object.keys(modelUsage)) {
          usageModels.add(modelKey);
        }
      }
    }

    if (resultEvent === null) {
      return attachClaudeClassification(
        {
          outcome: 'invalid_events',
          sessionId: expectedSession,
          primaryModels: [...primaryModels],
          usageModels: [...usageModels],
          childModels: [...childModels],
          permissionDenials: [],
          softDenyNotices: [],
          errors: ['missing terminal result event'],
          finalText: null,
          finishedReason: null,
          rawUsage: null,
        },
        exitCode,
        stderr,
      );
    }

    if (sessions.size !== 1) {
      return attachClaudeClassification(
        {
          outcome: 'session_unresolved',
          sessionId: expectedSession,
          primaryModels: [...primaryModels],
          usageModels: [...usageModels],
          childModels: [...childModels],
          permissionDenials: collectDenials(resultEvent['permission_denials']),
          softDenyNotices: [],
          errors: ['ambiguous or missing session_id'],
          finalText: null,
          finishedReason: typeof resultEvent['subtype'] === 'string' ? resultEvent['subtype'] : null,
          rawUsage: resultEvent['usage'] ?? null,
        },
        exitCode,
        stderr,
      );
    }

    const sessionId = [...sessions][0];
    if (expectedSession !== null && sessionId !== expectedSession) {
      return attachClaudeClassification(
        {
          outcome: 'session_unresolved',
          sessionId: expectedSession,
          primaryModels: [...primaryModels],
          usageModels: [...usageModels],
          childModels: [...childModels],
          permissionDenials: collectDenials(resultEvent['permission_denials']),
          softDenyNotices: [],
          errors: [`session mismatch: expected ${expectedSession}, got ${sessionId}`],
          finalText: null,
          finishedReason: typeof resultEvent['subtype'] === 'string' ? resultEvent['subtype'] : null,
          rawUsage: resultEvent['usage'] ?? null,
        },
        exitCode,
        stderr,
      );
    }

    const denials = collectDenials(resultEvent['permission_denials']);
    const errors = collectErrors(resultEvent['errors']);
    const subtype = typeof resultEvent['subtype'] === 'string' ? resultEvent['subtype'] : null;
    const isError = resultEvent['is_error'];
    const rawResult = resultEvent['result'];
    const finalText = typeof rawResult === 'string' && rawResult.trim() !== ''
      ? rawResult
      : (resultEvent['structured_output'] !== undefined && resultEvent['structured_output'] !== null
        ? JSON.stringify(resultEvent['structured_output'])
        : null);

    let outcome: NativeObservation['outcome'];
    if (subtype === 'error_max_turns') {
      outcome = 'budget_exhausted';
    } else if (exitCode === 0 && isError === false && subtype === 'success' && errors.length === 0 && finalText !== null) {
      outcome = 'native_success';
    } else if (denials.length > 0) {
      outcome = 'permission_denied';
    } else if (errors.length > 0 || isError === true) {
      outcome = 'native_error';
    } else {
      outcome = 'native_failure';
    }

    return attachClaudeClassification(
      {
        outcome,
        sessionId,
        primaryModels: [...primaryModels],
        usageModels: [...usageModels],
        childModels: [...childModels],
        permissionDenials: denials,
        softDenyNotices: [],
        errors,
        finalText,
        finishedReason: subtype,
        rawUsage: resultEvent['usage'] ?? null,
      },
      exitCode,
      stderr,
    );
  },
};
