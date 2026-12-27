/**
 * @fileoverview Codex CLI inner-harness adapter (codex exec --json, exec resume, exact capacity retry).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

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
  ProviderAdapter,
  ResolvedDiscoveryContext,
  RunnerFailureClassification,
  SpawnSpec,
  TaskGrade,
} from '../core/types.ts';
import {
  assertNoForbiddenTokens,
  classifyHttpStatus,
  DEFAULT_SOFT_RESUME_LIMIT,
  extractHttpStatusFromText,
  isConnectionErrorText,
  isRecord,
  isUuid,
  placeholdersIn,
  PROVIDER_BUDGET_FLOORS,
  PROVIDER_SCALE_CEILINGS,
  rejectNonAgyModelEffort,
  resumeIsStartPlusSession,
  scaleUpBudgetValue,
} from './common.ts';

/** Exact structured capacity strings recognized by Codex auto-retry (never inferred from stderr). */
export const CODEX_CAPACITY_MESSAGES: readonly string[] = [
  'Selected model is at capacity. Please try a different model.',
  'Selected model is at capacity. Please try a different model',
];

const CODEX_DEFAULT_START: readonly string[] = [
  'exec',
  '--json',
  '-m',
  '{model}',
  '-c',
  'model_reasoning_effort={effort_json}',
  '-o',
  '{final_file}',
  '-',
];

const CODEX_DEFAULT_RESUME: readonly string[] = [
  'exec',
  'resume',
  '--json',
  '-m',
  '{model}',
  '-c',
  'model_reasoning_effort={effort_json}',
  '-o',
  '{final_file}',
  '{session_id}',
  '-',
];

function classifyCodexFailure(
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
  if (obs.outcome === 'capacity') {
    return { plane: 'runner', rotatable: true, reason: 'capacity', http_status: null };
  }
  const combined = [...obs.errors, stderr].join('\n');
  if (obs.errors.some((msg) => CODEX_CAPACITY_MESSAGES.includes(msg)) || /\bat capacity\b/i.test(combined)) {
    return { plane: 'runner', rotatable: true, reason: 'capacity', http_status: null };
  }
  const httpStatus = extractHttpStatusFromText(combined);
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

function attachCodexClassification(
  obs: NativeObservation,
  exitCode: number | null,
  stderr: string,
): NativeObservation {
  return { ...obs, runnerFailure: classifyCodexFailure(obs, exitCode, stderr) };
}

/** Inner-harness adapter for OpenAI Codex CLI. */
export const codexAdapter: ProviderAdapter = {
  kind: 'codex',
  capabilities: {
    turnBudget: false,
    nativeTimeoutFlag: false,
    capacityAutoRetry: true,
    reportsPermissionDenials: false,
    promptTransport: 'stdin',
    supportsSchemaEnforcement: true,
  },
  defaultStartArgv: CODEX_DEFAULT_START,
  defaultResumeArgv: CODEX_DEFAULT_RESUME,
  supportsFinalFileFallback: true,
  discoveryPermissionsLabel(codexPermissions: CodexPermissions): string {
    return codexPermissions;
  },

  validateDiscoveryOptions(input: DiscoveryValidationInput): void {
    rejectNonAgyModelEffort(input.model, input.effort);
  },

  resolveDiscoveryContext(_input: DiscoveryValidationInput): ResolvedDiscoveryContext {
    return {
      claudeMaxTurns: null,
      hermesProfile: null,
      hermesMaxTurns: null,
      effort: null,
    };
  },

  allocateBudget(grade: TaskGrade, spec: GradeSpec, overrides: BudgetOverride): BudgetAllocation {
    const backoffSeconds = overrides.backoff_seconds ?? 15;
    const softResumeLimit = overrides.soft_resume_limit ?? DEFAULT_SOFT_RESUME_LIMIT;
    const attemptTimeoutSeconds = Math.max(
      PROVIDER_BUDGET_FLOORS.codexMinAttemptTimeoutSeconds,
      overrides.attempt_timeout_seconds ?? spec.codexTimeoutSeconds,
    );
    const additionalCapacityAttempts = overrides.additional_capacity_attempts ?? 2;
    const burstSeconds = Math.max(
      attemptTimeoutSeconds + backoffSeconds + 60,
      overrides.burst_seconds ?? attemptTimeoutSeconds * 2 + backoffSeconds * 3,
    );
    return {
      provider: 'codex',
      grade,
      controlPattern: spec.controlPattern,
      maxTurns: null,
      printTimeoutSeconds: null,
      attemptTimeoutSeconds,
      burstSeconds,
      additionalCapacityAttempts,
      backoffSeconds,
      softResumeLimit,
      unsupportedKnobs: ['max_turns', 'print_timeout_seconds'],
    };
  },

  scaleBudgetForReinvocation(current: CurrentBudgetSnapshot): BudgetOverride {
    if (current.attemptTimeoutSeconds === null) {
      return { reason: 'scale_up_after_timeout' };
    }
    const nextAttempt = scaleUpBudgetValue(
      current.attemptTimeoutSeconds,
      PROVIDER_BUDGET_FLOORS.codexMinAttemptTimeoutSeconds,
      PROVIDER_SCALE_CEILINGS.attemptTimeoutSeconds,
    );
    const nextBurst = Math.max(current.burstSeconds ?? 0, nextAttempt + current.backoffSeconds + 60);
    return {
      attempt_timeout_seconds: nextAttempt,
      burst_seconds: nextBurst,
      reason: 'scale_up_after_timeout',
    };
  },

  buildPreflightArgv(binary: string): readonly string[] {
    return [binary, 'login', 'status'];
  },

  buildDiscoverySpawn(ctx: DiscoveryInvocationContext): SpawnSpec {
    const argv: string[] = ['exec', '-C', ctx.workspace];
    if (ctx.codexPermissions === 'read-only') {
      argv.push('-s', 'read-only');
    }
    argv.push(
      '--json',
      '--output-schema',
      path.join(ctx.outputDir, 'schema.json'),
      '-o',
      path.join(ctx.outputDir, 'identity.json'),
      '-',
    );
    return {
      executable: ctx.binary,
      argv,
      stdinText: ctx.prompt,
    };
  },

  parseDiscoveryOutput(stdout: string, _stderr: string, outputDir: string, _requestedModel: string | null): DiscoveryParseResult {
    let completed = false;
    let threadId: string | null = null;
    for (const line of stdout.split(/\r?\n/)) {
      if (line.trim() === '') {
        continue;
      }
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        throw new DiscoveryError('CODEX_EVENT_INVALID');
      }
      if (!isRecord(event)) {
        throw new DiscoveryError('CODEX_EVENT_INVALID');
      }
      const eventType = event['type'];
      if (eventType === 'thread.started' && typeof event['thread_id'] === 'string') {
        threadId = event['thread_id'];
      } else if (eventType === 'error' || eventType === 'turn.failed') {
        throw new DiscoveryError('CODEX_CONTROL_FAILED');
      } else if (eventType === 'turn.completed') {
        completed = true;
      }
    }
    if (!completed) {
      throw new DiscoveryError('CODEX_TURN_NOT_COMPLETED');
    }
    const finalPath = path.join(outputDir, 'identity.json');
    let identity: unknown;
    try {
      identity = JSON.parse(fs.readFileSync(finalPath, 'utf8'));
    } catch {
      throw new DiscoveryError('IDENTITY_NOT_OBJECT');
    }
    if (!isRecord(identity)) {
      throw new DiscoveryError('IDENTITY_NOT_OBJECT');
    }
    return {
      identity,
      nativeSessionId: threadId,
      observedModel: null,
      permissionDenials: null,
      softDenyNotices: [],
    };
  },

  validateTemplates(start: readonly string[], resume: readonly string[], profile: ExecutorRequest['profile']): void {
    assertNoForbiddenTokens(start);
    assertNoForbiddenTokens(resume);
    const startHolders = placeholdersIn(start);
    const resumeHolders = placeholdersIn(resume);
    if (startHolders.has('prompt') || resumeHolders.has('prompt')) {
      throw new InputError('{prompt} is an agy placeholder: codex receives prompts on stdin');
    }
    if (startHolders.has('session_id')) {
      throw new InputError('a start template cannot carry {session_id}');
    }
    if (!resumeHolders.has('session_id')) {
      throw new InputError('a resume template must carry {session_id}');
    }
    if (!resumeIsStartPlusSession(start, resume, 'codex')) {
      throw new InputError('codex resume template must equal start template plus only resume verb and {session_id}');
    }
    if (profile.model === null || profile.effort === null) {
      throw new InputError('profile.model and profile.effort must be explicit strings for codex');
    }
    if (!startHolders.has('model')) {
      throw new InputError('codex templates must pass {model}');
    }
    if (!startHolders.has('effort') && !startHolders.has('effort_json')) {
      throw new InputError('codex templates must pass {effort} or {effort_json}');
    }
  },

  applyBudgetOverrideToArgv(argv: readonly string[], _override: BudgetOverride): readonly string[] {
    // Codex has no native turn or print-timeout CLI flag; timeout is enforced externally by the executor.
    return argv;
  },

  extractPrintTimeoutSeconds(_argv: readonly string[]): number | null {
    return null;
  },

  classifyRunnerFailure(obs: NativeObservation, exitCode: number | null, stderr: string): RunnerFailureClassification {
    return classifyCodexFailure(obs, exitCode, stderr);
  },

  observeAttempt(
    stdout: string,
    stderr: string,
    exitCode: number | null,
    finalFile: string,
    expectedSession: string | null,
  ): NativeObservation {
    const sessions = new Set<string>();
    const primaryModels = new Set<string>();
    const activeItems = new Set<string>();
    const errors: string[] = [];
    let failed = false;
    let completed = false;
    let lastAgentMessage: string | null = null;
    let rawUsage: unknown = null;

    const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
    if (lines.length === 0) {
      return attachCodexClassification(
        {
          outcome: 'invalid_events',
          sessionId: expectedSession,
          primaryModels: [],
          usageModels: [],
          childModels: [],
          permissionDenials: null,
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

    for (const line of lines) {
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return attachCodexClassification(
          {
            outcome: 'invalid_events',
            sessionId: expectedSession,
            primaryModels: [...primaryModels],
            usageModels: [],
            childModels: [],
            permissionDenials: null,
            softDenyNotices: [],
            errors: ['malformed jsonl line'],
            finalText: null,
            finishedReason: null,
            rawUsage,
          },
          exitCode,
          stderr,
        );
      }
      if (!isRecord(event)) {
        return attachCodexClassification(
          {
            outcome: 'invalid_events',
            sessionId: expectedSession,
            primaryModels: [...primaryModels],
            usageModels: [],
            childModels: [],
            permissionDenials: null,
            softDenyNotices: [],
            errors: ['non-object jsonl event'],
            finalText: null,
            finishedReason: null,
            rawUsage,
          },
          exitCode,
          stderr,
        );
      }
      const eventType = event['type'];
      if (eventType === 'thread.started') {
        const sid = event['thread_id'];
        if (!isUuid(sid)) {
          return attachCodexClassification(
            {
              outcome: 'invalid_events',
              sessionId: expectedSession,
              primaryModels: [...primaryModels],
              usageModels: [],
              childModels: [],
              permissionDenials: null,
              softDenyNotices: [],
              errors: ['invalid thread_id'],
              finalText: null,
              finishedReason: null,
              rawUsage,
            },
            exitCode,
            stderr,
          );
        }
        sessions.add(sid);
        if (typeof event['model'] === 'string' && event['model'].trim() !== '') {
          primaryModels.add(event['model']);
        }
      } else if (eventType === 'turn.started' || eventType === 'turn.completed') {
        if (typeof event['model'] === 'string' && event['model'].trim() !== '') {
          primaryModels.add(event['model']);
        }
        if (eventType === 'turn.completed') {
          completed = true;
          rawUsage = event['usage'] ?? rawUsage;
        }
      } else if (eventType === 'error') {
        const msg = event['message'];
        errors.push(typeof msg === 'string' ? msg : JSON.stringify(event));
      } else if (eventType === 'turn.failed') {
        failed = true;
        const errObj = event['error'];
        const msg = isRecord(errObj) && typeof errObj['message'] === 'string'
          ? errObj['message']
          : JSON.stringify(errObj ?? event);
        errors.push(msg);
      } else if (eventType === 'item.started' || eventType === 'item.completed') {
        const item = event['item'];
        if (!isRecord(item) || typeof item['id'] !== 'string' || item['id'] === '') {
          return attachCodexClassification(
            {
              outcome: 'invalid_events',
              sessionId: expectedSession,
              primaryModels: [...primaryModels],
              usageModels: [],
              childModels: [],
              permissionDenials: null,
              softDenyNotices: [],
              errors: ['item lifecycle event missing id'],
              finalText: null,
              finishedReason: null,
              rawUsage,
            },
            exitCode,
            stderr,
          );
        }
        if (eventType === 'item.started') {
          activeItems.add(item['id']);
        } else {
          activeItems.delete(item['id']);
          if (item['type'] === 'agent_message' && typeof item['text'] === 'string') {
            lastAgentMessage = item['text'];
          }
        }
      }
    }

    if (sessions.size !== 1) {
      return attachCodexClassification(
        {
          outcome: 'session_unresolved',
          sessionId: expectedSession,
          primaryModels: [...primaryModels],
          usageModels: [],
          childModels: [],
          permissionDenials: null,
          softDenyNotices: [],
          errors,
          finalText: null,
          finishedReason: null,
          rawUsage,
        },
        exitCode,
        stderr,
      );
    }

    const sessionId = [...sessions][0];
    if (expectedSession !== null && sessionId !== expectedSession) {
      return attachCodexClassification(
        {
          outcome: 'session_unresolved',
          sessionId: expectedSession,
          primaryModels: [...primaryModels],
          usageModels: [],
          childModels: [],
          permissionDenials: null,
          softDenyNotices: [],
          errors: [...errors, `session mismatch: expected ${expectedSession}, got ${sessionId}`],
          finalText: null,
          finishedReason: null,
          rawUsage,
        },
        exitCode,
        stderr,
      );
    }

    if (activeItems.size > 0) {
      return attachCodexClassification(
        {
          outcome: 'inflight_items',
          sessionId,
          primaryModels: [...primaryModels],
          usageModels: [],
          childModels: [],
          permissionDenials: null,
          softDenyNotices: [],
          errors,
          finalText: null,
          finishedReason: null,
          rawUsage,
        },
        exitCode,
        stderr,
      );
    }

    let finalText = lastAgentMessage;
    if (fs.existsSync(finalFile)) {
      const fromFile = fs.readFileSync(finalFile, 'utf8');
      if (fromFile.trim() !== '') {
        finalText = fromFile;
      }
    }

    let outcome: NativeObservation['outcome'];
    if (
      exitCode === 1 &&
      failed &&
      !completed &&
      errors.length > 0 &&
      errors.every((msg) => CODEX_CAPACITY_MESSAGES.includes(msg))
    ) {
      outcome = 'capacity';
    } else if (exitCode === 0 && completed && !failed && errors.length === 0) {
      outcome = 'native_success';
    } else {
      outcome = 'native_failure';
    }

    return attachCodexClassification(
      {
        outcome,
        sessionId,
        primaryModels: [...primaryModels],
        usageModels: [],
        childModels: [],
        permissionDenials: null, // Codex does not report permission denials (UNREPORTED).
        softDenyNotices: [],
        errors,
        finalText,
        finishedReason: completed ? 'turn.completed' : (failed ? 'turn.failed' : null),
        rawUsage,
      },
      exitCode,
      stderr,
    );
  },
};
