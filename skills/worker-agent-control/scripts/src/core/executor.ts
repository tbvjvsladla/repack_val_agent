/**
 * @fileoverview Harness-neutral worker job executor (run, resume, status, receipt).
 * Delegates all provider CLI syntax and event parsing to ProviderAdapter, supports explicit
 * --budget-override on resume with immutable audit logging, and emits non-blocking guardrail guidance.
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { isRecord } from '../adapters/common.ts';
import { getAdapter, isProviderKind } from '../adapters/registry.ts';
import {
  captureBoundarySnapshot,
  judgeWriteBoundary,
  validateWriteBoundary,
  verifyBoundaryWorkspace,
} from './git_boundary.ts';
import { DEFAULT_SOFT_RESUME_LIMIT } from './grades.ts';
import { evaluateContinuationGuidance } from './guardrail.ts';
import { InputError } from './types.ts';
import type {
  AppliedWorkerProfile,
  BudgetAdjustmentRecord,
  BudgetMode,
  BudgetOverride,
  ContinuationGuidance,
  ExecutorRequest,
  NativeObservation,
  ProviderAdapter,
  ProviderKind,
  RunnerFailureClassification,
  WorkerQuestion,
} from './types.ts';

export const REQUEST_SCHEMA = 'task-executor-request/2';

const RESUME_REMINDER =
  'Resume this same task. Inspect saved progress and any running command before acting; ' +
  'continue only unfinished work without repeating completed external effects.\n\n';

/** Checkpoint states that may be resumed on the same native session. */
export const OPEN_STATES: ReadonlySet<string> = new Set([
  'capacity_deferred',
  'budget_exhausted',
  'input_required',
  'timeout_checkpoint',
]);

const ANSWER_KEYS: readonly string[] = ['question_id', 'question', 'answer', 'answered_utc', 'source'];
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

interface NormalizedJobRequest {
  readonly request: ExecutorRequest;
  readonly requestSha256: string;
  readonly promptText: string;
  readonly promptSha256: string;
  readonly workspaceReal: string;
  readonly startArgv: readonly string[];
  readonly resumeArgv: readonly string[];
  readonly writeBoundary: readonly string[] | null;
}

interface AnswerRecord {
  readonly question_id: string;
  readonly question: string;
  readonly answer: string;
  readonly answered_utc: string;
  readonly source: 'user';
}

interface AttemptEntry {
  readonly n: number;
  readonly mode: 'start' | 'resume';
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly state: string;
  readonly pid: number | null;
  readonly exit_code: number | null;
  readonly signal: string | null;
  readonly native_active_ms: number;
  readonly burst: number;
  readonly answer_turn?: number;
  readonly native_write_error?: string;
  readonly runner_failure?: RunnerFailureClassification;
}

interface JobData {
  schema: string;
  created_utc: string;
  updated_utc: string;
  state: string;
  executor_id: string;
  comparison_key: string;
  evidence_mode: 'observed' | 'fixture';
  request_sha256: string;
  prompt_sha256: string;
  workspace_real: string;
  provider_kind: ProviderKind;
  requested: ExecutorRequest['profile'];
  effective_budget: {
    mode?: BudgetMode;
    attempt_timeout_seconds: number | null;
    additional_capacity_attempts: number;
    backoff_seconds: number;
    burst_seconds: number | null;
    max_turns: number | null;
    print_timeout_seconds: number | null;
    soft_resume_limit: number;
  };
  effective_resume_argv: string[];
  budget_adjustments: BudgetAdjustmentRecord[];
  resume_count: number;
  observed: {
    models: string[];
    usage_models: string[];
    child_models: string[];
    model_check: string;
    effort: null;
  };
  native_session_id: string | null;
  pending_question: WorkerQuestion | null;
  pending_answer_turn: number | null;
  answers_recorded: number;
  answers_delivered: number;
  permission_denials_total: number | null;
  attempts: AttemptEntry[];
  bursts: Array<{
    n: number;
    started_utc: string;
    ended_utc: string;
    wall_ms: number;
    native_active_ms: number;
    backoff_observed_ms: number;
  }>;
  write_boundary: readonly string[] | null;
  worker_profile?: AppliedWorkerProfile | null;
  profile_applied_on_run?: boolean;
  resumed_with_worker_profile?: string | null;
  profile_applied_on_resume?: boolean;
}

/** Optional execution controls passed to runJob and resumeJob. */
export interface ExecutionJobOptions {
  readonly captureFinalText?: boolean;
  readonly workerProfile?: AppliedWorkerProfile | null;
}

/** Command result returned by runJob, resumeJob, cancelJob, statusJob, and receiptJob. */
export interface ExecutorCommandResult {
  readonly code: number;
  readonly body: Record<string, unknown>;
}

function utcNow(): string {
  return new Date().toISOString();
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function saveAtomicJson(filePath: string, value: unknown): void {
  const pending = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.writing`;
  fs.writeFileSync(pending, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(pending, filePath);
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function isPositiveInt(value: unknown, min = 1, max = Number.POSITIVE_INFINITY): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

interface ProcStatInfo {
  readonly state: string;
  readonly pgrp: number | null;
  readonly ticks: string | null;
}

function readProcStat(pid: number): ProcStatInfo | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const tail = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const state = tail[0] ?? '';
    const pgrp = Number(tail[2]);
    const ticks = tail[19] ?? null;
    return {
      state,
      pgrp: Number.isInteger(pgrp) && pgrp > 0 ? pgrp : null,
      ticks,
    };
  } catch {
    return null;
  }
}

function isZombieState(state: string): boolean {
  return state === 'Z' || state === 'X' || state === 'x';
}

function startTicks(pid: number): string | null {
  return readProcStat(pid)?.ticks ?? null;
}

function isProcessAlive(pid: number | null, ticks: string | null): boolean {
  if (pid === null || !isPositiveInt(pid, 1)) {
    return false;
  }
  try {
    process.kill(pid, 0);
  } catch (err: unknown) {
    if (!(err instanceof Error) || (err as NodeJS.ErrnoException).code !== 'EPERM') {
      return false;
    }
  }
  const info = readProcStat(pid);
  if (info !== null) {
    if (isZombieState(info.state)) {
      return false;
    }
    if (ticks !== null && info.ticks !== null && info.ticks !== ticks) {
      return false;
    }
  }
  return true;
}

function isProcessGroupAlive(pid: number | null): boolean {
  if (pid === null || !isPositiveInt(pid, 1)) {
    return false;
  }
  try {
    process.kill(-pid, 0);
  } catch (err: unknown) {
    if (!(err instanceof Error) || (err as NodeJS.ErrnoException).code !== 'EPERM') {
      return false;
    }
  }
  // On Linux, kill(-pgrp, 0) still succeeds if only unreaped zombie members remain in the group.
  let procEntries: string[];
  try {
    procEntries = fs.readdirSync('/proc');
  } catch {
    return true;
  }
  for (const entry of procEntries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const info = readProcStat(Number(entry));
    if (info !== null && info.pgrp === pid && !isZombieState(info.state)) {
      return true;
    }
  }
  return false;
}

function sendSignalToProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // Fall back to signaling the direct child PID if process group is already gone.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

interface AttemptProcessInfo {
  readonly attempt: string | null;
  readonly pid: number | null;
  readonly startTicks: string | null;
}

function latestAttemptProcess(jobDir: string): AttemptProcessInfo {
  const attemptsDir = path.join(jobDir, 'attempts');
  let entries: fs.Dirent[];
  try {
    if (!fs.existsSync(attemptsDir) || !fs.statSync(attemptsDir).isDirectory()) {
      return { attempt: null, pid: null, startTicks: null };
    }
    entries = fs.readdirSync(attemptsDir, { withFileTypes: true });
  } catch {
    return { attempt: null, pid: null, startTicks: null };
  }
  const attempts = entries
    .filter((entry) => entry.isDirectory() && /^attempt-\d{4,}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((first, second) => first.length - second.length || first.localeCompare(second));
  const latest = attempts.at(-1);
  if (latest === undefined) {
    return { attempt: null, pid: null, startTicks: null };
  }
  const procPath = path.join(attemptsDir, latest, 'process.json');
  if (!fs.existsSync(procPath)) {
    return { attempt: latest, pid: null, startTicks: null };
  }
  try {
    const procInfo = readJsonFile(procPath);
    if (!isRecord(procInfo)) {
      return { attempt: latest, pid: null, startTicks: null };
    }
    const rawPid = procInfo['pid'];
    const rawTicks = procInfo['start_ticks'];
    return {
      attempt: latest,
      pid: isPositiveInt(rawPid, 1) ? rawPid : null,
      startTicks: typeof rawTicks === 'string' && rawTicks !== '' ? rawTicks : null,
    };
  } catch {
    return { attempt: latest, pid: null, startTicks: null };
  }
}

const CANCEL_REQUEST_FILE = 'cancel-request.json';
const LEGACY_CANCEL_REQUEST_FILE = 'cancel.requested.json';

function readCancelRequestNote(jobDir: string): string | null {
  const primaryPath = path.join(jobDir, CANCEL_REQUEST_FILE);
  const cancelPath = fs.existsSync(primaryPath)
    ? primaryPath
    : path.join(jobDir, LEGACY_CANCEL_REQUEST_FILE);
  if (!fs.existsSync(cancelPath)) {
    return null;
  }
  try {
    const raw = readJsonFile(cancelPath);
    if (isRecord(raw) && isNonEmptyString(raw['note'])) {
      return raw['note'];
    }
  } catch {
    // Fall back to generic note when marker exists but cannot be parsed.
  }
  return 'canceled';
}

function isTerminalJobState(state: string, receiptExists: boolean): boolean {
  return receiptExists || (state !== 'running' && !OPEN_STATES.has(state));
}

function resolveComparableWorkspace(workspacePath: string): string {
  try {
    if (fs.existsSync(workspacePath) && fs.statSync(workspacePath).isDirectory()) {
      return fs.realpathSync(workspacePath);
    }
  } catch {
    // Fall back to lexical resolution when path cannot be stat'd.
  }
  return path.resolve(workspacePath);
}

function validateWorkerProfileMatch(
  profile: AppliedWorkerProfile,
  workspaceReal: string,
  requestProvider: ProviderKind,
): void {
  const profileWorkspace = resolveComparableWorkspace(profile.workspace);
  if (profileWorkspace !== workspaceReal) {
    throw new InputError(
      `worker profile "${profile.name}" workspace (${profileWorkspace}) does not match request workspace (${workspaceReal})`,
    );
  }
  if (requestProvider !== profile.provider) {
    throw new InputError(
      `worker profile "${profile.name}" provider (${profile.provider}) does not match request provider (${requestProvider})`,
    );
  }
}

/** Validates and normalizes an ExecutorRequest file against the registered ProviderAdapter. */
export function normalizeRequest(
  requestFile: string,
  workerProfile?: AppliedWorkerProfile | null,
): NormalizedJobRequest {
  let raw: unknown;
  try {
    raw = readJsonFile(requestFile);
  } catch (err: unknown) {
    throw new InputError(`cannot read request file: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(raw)) {
    throw new InputError('request must be a JSON object');
  }
  const requiredKeys = [
    'schema',
    'request_identity',
    'comparison_key',
    'executor_id',
    'evidence_mode',
    'workspace',
    'prompt_file',
    'provider',
    'profile',
    'budget',
  ];
  const allowedKeys = new Set([...requiredKeys, 'write_boundary']);
  for (const key of requiredKeys) {
    if (!(key in raw)) {
      throw new InputError(`missing required request key: ${key}`);
    }
  }
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      throw new InputError(`unknown request key: ${key}`);
    }
  }
  if (raw['schema'] !== REQUEST_SCHEMA) {
    throw new InputError(`schema must be ${REQUEST_SCHEMA}`);
  }
  if (raw['request_identity'] === null || raw['request_identity'] === undefined) {
    throw new InputError('request_identity must be non-null JSON');
  }
  if (!isNonEmptyString(raw['comparison_key']) || !isNonEmptyString(raw['executor_id'])) {
    throw new InputError('comparison_key and executor_id must be non-empty strings');
  }
  if (raw['evidence_mode'] !== 'observed' && raw['evidence_mode'] !== 'fixture') {
    throw new InputError('evidence_mode must be observed or fixture');
  }
  if (!isNonEmptyString(raw['workspace']) || !path.isAbsolute(raw['workspace'])) {
    throw new InputError('workspace must be an absolute path');
  }
  if (!isNonEmptyString(raw['prompt_file']) || !path.isAbsolute(raw['prompt_file'])) {
    throw new InputError('prompt_file must be an absolute path');
  }
  if (!fs.existsSync(raw['workspace']) || !fs.statSync(raw['workspace']).isDirectory()) {
    throw new InputError(`workspace directory not found: ${raw['workspace']}`);
  }
  if (!fs.existsSync(raw['prompt_file']) || !fs.statSync(raw['prompt_file']).isFile()) {
    throw new InputError(`prompt_file not found: ${raw['prompt_file']}`);
  }
  const workspaceReal = fs.realpathSync(raw['workspace']);
  const promptText = fs.readFileSync(raw['prompt_file'], 'utf8');

  const rawProv = raw['provider'];
  if (!isRecord(rawProv) || !isProviderKind(rawProv['kind'])) {
    throw new InputError('provider.kind must be claude, codex, agy, or hermes');
  }
  if (!isNonEmptyString(rawProv['executable']) || !path.isAbsolute(rawProv['executable'])) {
    throw new InputError('provider.executable must be an absolute path');
  }
  const selectedProvider: ProviderKind = rawProv['kind'];
  const adapter = getAdapter(selectedProvider);

  const rawProfile = raw['profile'];
  if (!isRecord(rawProfile)) {
    throw new InputError('profile must be an object');
  }
  const profileKeys = ['main_profile_id', 'sub_profile_id', 'cli', 'model', 'effort', 'expected_primary_models'];
  if (profileKeys.some((k) => !(k in rawProfile)) || Object.keys(rawProfile).some((k) => !profileKeys.includes(k))) {
    throw new InputError(`profile keys must be exactly: ${profileKeys.join(', ')}`);
  }
  if (!isNonEmptyString(rawProfile['main_profile_id']) || !isNonEmptyString(rawProfile['sub_profile_id']) || !isNonEmptyString(rawProfile['cli'])) {
    throw new InputError('profile main_profile_id, sub_profile_id, and cli must be non-empty strings');
  }
  if (rawProfile['main_profile_id'] !== rawProfile['sub_profile_id']) {
    throw new InputError('main_profile_id and sub_profile_id must match');
  }
  const model = rawProfile['model'];
  const effort = rawProfile['effort'];
  if (model !== null && !isNonEmptyString(model)) {
    throw new InputError('profile.model must be a non-empty string or null');
  }
  if (effort !== null && !isNonEmptyString(effort)) {
    throw new InputError('profile.effort must be a non-empty string or null');
  }
  const expectedModels = rawProfile['expected_primary_models'];
  if (expectedModels !== null) {
    if (!Array.isArray(expectedModels) || expectedModels.length === 0 || expectedModels.some((m) => !isNonEmptyString(m))) {
      throw new InputError('profile.expected_primary_models must be null or a non-empty array of unique strings');
    }
    if (new Set(expectedModels).size !== expectedModels.length) {
      throw new InputError('profile.expected_primary_models must not contain duplicates');
    }
  }

  const profile: ExecutorRequest['profile'] = {
    main_profile_id: rawProfile['main_profile_id'],
    sub_profile_id: rawProfile['sub_profile_id'],
    cli: rawProfile['cli'],
    model,
    effort,
    expected_primary_models: expectedModels as readonly string[] | null, // validated above
  };

  const defaultTemplates = adapter.buildDefaultTemplates !== undefined
    ? adapter.buildDefaultTemplates(profile)
    : (adapter.defaultStartArgv !== null && adapter.defaultResumeArgv !== null
      ? { start: adapter.defaultStartArgv, resume: adapter.defaultResumeArgv }
      : null);
  const rawStart = rawProv['start_argv'] ?? defaultTemplates?.start ?? null;
  const rawResume = rawProv['resume_argv'] ?? defaultTemplates?.resume ?? null;
  if (!Array.isArray(rawStart) || !Array.isArray(rawResume)) {
    throw new InputError('provider.start_argv and provider.resume_argv are required');
  }
  if (rawStart.some((t) => typeof t !== 'string' || t === '') || rawResume.some((t) => typeof t !== 'string' || t === '')) {
    throw new InputError('argv templates must be arrays of non-empty strings');
  }
  const startArgv = rawStart as string[]; // validated above
  const resumeArgv = rawResume as string[]; // validated above

  adapter.validateTemplates(startArgv, resumeArgv, profile);
  const usesSettings =
    startArgv.some((token) => token.includes('{settings}')) ||
    resumeArgv.some((token) => token.includes('{settings}'));
  const profileSettings =
    workerProfile !== undefined && workerProfile !== null && isNonEmptyString(workerProfile.settings)
      ? workerProfile.settings
      : null;
  if (usesSettings && profileSettings === null) {
    throw new InputError('templates carry {settings}: pass --worker <name> with a profile defining settings');
  }
  if (adapter.validateResolvedArgv !== undefined) {
    const expandStatic = (argv: readonly string[]): string[] =>
      argv.map((token) => {
        let out = token.replaceAll('{workspace}', workspaceReal);
        if (profileSettings !== null) {
          out = out.replaceAll('{settings}', profileSettings);
        }
        return out;
      });
    adapter.validateResolvedArgv(expandStatic(startArgv), workspaceReal);
    adapter.validateResolvedArgv(expandStatic(resumeArgv), workspaceReal);
  }

  const rawBudget = raw['budget'];
  if (!isRecord(rawBudget)) {
    throw new InputError('budget must be an object');
  }
  const budgetAllowed = new Set([
    'mode',
    'attempt_timeout_seconds',
    'additional_capacity_attempts',
    'backoff_seconds',
    'burst_seconds',
    'max_turns',
    'print_timeout_seconds',
    'soft_resume_limit',
  ]);
  for (const key of Object.keys(rawBudget)) {
    if (!budgetAllowed.has(key)) {
      throw new InputError(`budget has unknown key: ${key}`);
    }
  }
  const rawMode = rawBudget['mode'];
  if (rawMode !== undefined && rawMode !== 'bounded' && rawMode !== 'unlimited') {
    throw new InputError('budget.mode must be bounded or unlimited');
  }
  const budgetMode: BudgetMode = rawMode ?? 'bounded';

  const rawAttemptTimeout = rawBudget['attempt_timeout_seconds'];
  let attemptTimeoutSeconds: number | null;
  if (budgetMode === 'unlimited' && (rawAttemptTimeout === undefined || rawAttemptTimeout === null)) {
    attemptTimeoutSeconds = null;
  } else if (isPositiveInt(rawAttemptTimeout, 1)) {
    attemptTimeoutSeconds = rawAttemptTimeout;
  } else {
    throw new InputError('budget.attempt_timeout_seconds must be an integer >= 1');
  }

  const rawCapacity = rawBudget['additional_capacity_attempts'];
  let additionalCapacityAttempts: number;
  if (budgetMode === 'unlimited' && rawCapacity === undefined) {
    additionalCapacityAttempts = 0;
  } else if (isPositiveInt(rawCapacity, 0, 10)) {
    additionalCapacityAttempts = rawCapacity;
  } else {
    throw new InputError('budget.additional_capacity_attempts must be an integer 0..10');
  }

  const rawBackoff = rawBudget['backoff_seconds'];
  let backoffSeconds: number;
  if (budgetMode === 'unlimited' && rawBackoff === undefined) {
    backoffSeconds = 0;
  } else if (isPositiveInt(rawBackoff, 0)) {
    backoffSeconds = rawBackoff;
  } else {
    throw new InputError('budget.backoff_seconds must be an integer >= 0');
  }

  const rawBurst = rawBudget['burst_seconds'];
  let burstSeconds: number | null;
  if (budgetMode === 'unlimited' && (rawBurst === undefined || rawBurst === null)) {
    burstSeconds = null;
  } else if (isPositiveInt(rawBurst, 1)) {
    burstSeconds = rawBurst;
  } else {
    throw new InputError('budget.burst_seconds must be an integer >= 1');
  }

  if (
    attemptTimeoutSeconds !== null &&
    burstSeconds !== null &&
    burstSeconds <= attemptTimeoutSeconds + backoffSeconds
  ) {
    throw new InputError('budget.burst_seconds must be greater than attempt_timeout_seconds + backoff_seconds');
  }
  if (startArgv.some((t) => t.includes('{max_turns}')) && !isPositiveInt(rawBudget['max_turns'], 1)) {
    throw new InputError('templates carry {max_turns}: budget.max_turns must be a positive integer');
  }
  if (rawBudget['soft_resume_limit'] !== undefined && !isPositiveInt(rawBudget['soft_resume_limit'], 1)) {
    throw new InputError('budget.soft_resume_limit must be a positive integer');
  }
  if (rawBudget['print_timeout_seconds'] !== undefined && !isPositiveInt(rawBudget['print_timeout_seconds'], 1)) {
    throw new InputError('budget.print_timeout_seconds must be a positive integer');
  }

  const writeBoundary = 'write_boundary' in raw ? validateWriteBoundary(raw['write_boundary']) : null;

  if (adapter.promptByteLimit !== undefined) {
    const worstLen = Buffer.byteLength(RESUME_REMINDER + promptText, 'utf8');
    if (worstLen > adapter.promptByteLimit) {
      throw new InputError(`${selectedProvider} prompt exceeds ${adapter.promptByteLimit} UTF-8 bytes (${worstLen})`);
    }
  }

  const normalizedRequest: ExecutorRequest = {
    schema: REQUEST_SCHEMA,
    request_identity: raw['request_identity'],
    comparison_key: raw['comparison_key'],
    executor_id: raw['executor_id'],
    evidence_mode: raw['evidence_mode'],
    workspace: workspaceReal,
    prompt_file: path.resolve(raw['prompt_file']),
    provider: {
      kind: selectedProvider,
      executable: rawProv['executable'],
      start_argv: startArgv,
      resume_argv: resumeArgv,
    },
    profile,
    budget: {
      ...(rawMode !== undefined ? { mode: budgetMode } : {}),
      attempt_timeout_seconds: attemptTimeoutSeconds,
      additional_capacity_attempts: additionalCapacityAttempts,
      backoff_seconds: backoffSeconds,
      burst_seconds: burstSeconds,
      ...(rawBudget['max_turns'] !== undefined ? { max_turns: rawBudget['max_turns'] as number } : {}),
      ...(rawBudget['print_timeout_seconds'] !== undefined ? { print_timeout_seconds: rawBudget['print_timeout_seconds'] as number } : {}),
      ...(rawBudget['soft_resume_limit'] !== undefined ? { soft_resume_limit: rawBudget['soft_resume_limit'] as number } : {}),
    },
    ...(writeBoundary !== null ? { write_boundary: writeBoundary } : {}),
  };

  return {
    request: normalizedRequest,
    requestSha256: sha256Hex(canonicalJson(normalizedRequest)),
    promptText,
    promptSha256: sha256Hex(promptText),
    workspaceReal,
    startArgv,
    resumeArgv,
    writeBoundary,
  };
}

/** Validates an explicit BudgetOverride JSON object supplied to `resume --budget-override`. */
export function parseBudgetOverride(rawInput: string): BudgetOverride {
  let raw: unknown;
  const trimmed = rawInput.trim();
  try {
    if (trimmed.startsWith('{')) {
      raw = JSON.parse(trimmed);
    } else {
      raw = readJsonFile(path.resolve(trimmed));
    }
  } catch (err: unknown) {
    throw new InputError(`cannot parse --budget-override: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(raw) || Object.keys(raw).length === 0) {
    throw new InputError('--budget-override must be a non-empty JSON object');
  }
  const allowed = new Set([
    'max_turns',
    'print_timeout_seconds',
    'attempt_timeout_seconds',
    'burst_seconds',
    'additional_capacity_attempts',
    'backoff_seconds',
    'soft_resume_limit',
    'reason',
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new InputError(`--budget-override has unknown key: ${key}`);
    }
  }
  const intBounds: ReadonlyArray<readonly [keyof BudgetOverride, number, number]> = [
    ['max_turns', 1, 1000],
    ['print_timeout_seconds', 1, 86_400],
    ['attempt_timeout_seconds', 1, 86_400],
    ['burst_seconds', 1, 172_800],
    ['additional_capacity_attempts', 0, 10],
    ['backoff_seconds', 0, 3600],
    ['soft_resume_limit', 1, 1000],
  ];
  for (const [key, min, max] of intBounds) {
    const val = raw[key];
    if (val !== undefined && !isPositiveInt(val, min, max)) {
      throw new InputError(`--budget-override.${key} must be an integer in ${min}..${max}`);
    }
  }
  if (raw['reason'] !== undefined && !isNonEmptyString(raw['reason'])) {
    throw new InputError('--budget-override.reason must be a non-empty string');
  }
  return raw as BudgetOverride; // all keys and types validated above
}

function parseAnswerFile(answerFile: string, pending: WorkerQuestion): AnswerRecord {
  let raw: unknown;
  try {
    raw = readJsonFile(answerFile);
  } catch (err: unknown) {
    throw new InputError(`cannot read answer file: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(raw)) {
    throw new InputError('answer file must be a JSON object');
  }
  if (ANSWER_KEYS.some((k) => !(k in raw)) || Object.keys(raw).some((k) => !ANSWER_KEYS.includes(k))) {
    throw new InputError(`answer keys must be exactly: ${ANSWER_KEYS.join(', ')}`);
  }
  if (raw['question_id'] !== pending.id) {
    throw new InputError(`answer.question_id (${String(raw['question_id'])}) does not match pending question (${pending.id})`);
  }
  if (!isNonEmptyString(raw['question']) || !isNonEmptyString(raw['answer'])) {
    throw new InputError('answer.question and answer.answer must be non-empty strings');
  }
  if (raw['source'] !== 'user') {
    throw new InputError('answer.source must be "user"');
  }
  if (typeof raw['answered_utc'] !== 'string' || !ISO_UTC_PATTERN.test(raw['answered_utc'])) {
    throw new InputError('answer.answered_utc must be a full ISO UTC timestamp ending in Z');
  }
  return {
    question_id: raw['question_id'] as string,
    question: pending.prompt,
    answer: raw['answer'] as string,
    answered_utc: raw['answered_utc'],
    source: 'user',
  };
}

interface QuestionParseOutcome {
  readonly status: 'none' | 'question' | 'invalid';
  readonly question: WorkerQuestion | null;
  readonly reason: string | null;
}

function isPlaceholder(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith('<') && trimmed.endsWith('>') && trimmed.length >= 3;
}

/** Parses the strict last-non-empty-line worker question protocol with tripwire protection. */
export function parseWorkerQuestion(finalText: string | null): QuestionParseOutcome {
  if (finalText === null || finalText.trim() === '') {
    return { status: 'none', question: null, reason: null };
  }
  const lines = finalText.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  if (lines.length === 0) {
    return { status: 'none', question: null, reason: null };
  }
  // Tolerate a single trailing closing markdown fence after the question line.
  const effectiveLines = lines.length >= 2 && lines[lines.length - 1] === '```' ? lines.slice(0, -1) : lines;
  const lastIdx = effectiveLines.length - 1;
  const validMatches: Array<{ idx: number; q: WorkerQuestion }> = [];

  for (let i = 0; i < effectiveLines.length; i += 1) {
    const line = effectiveLines[i];
    if (!line.startsWith('{') || !line.endsWith('}')) {
      continue;
    }
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      if (/worker_?status|input[-_\s]?required/i.test(line)) {
        return { status: 'invalid', question: null, reason: 'malformed question json line' };
      }
      continue;
    }
    if (!isRecord(obj)) {
      continue;
    }
    const statusKey = 'worker_status' in obj
      ? 'worker_status'
      : ('workerStatus' in obj ? 'workerStatus' : ('worker-status' in obj ? 'worker-status' : null));
    const hasQuestionObj = isRecord(obj['question']);
    if (statusKey === null && !(hasQuestionObj && 'prompt' in (obj['question'] as Record<string, unknown>))) {
      continue;
    }
    if (statusKey !== 'worker_status') {
      return { status: 'invalid', question: null, reason: 'invalid worker_status key variant' };
    }
    const statusVal = obj['worker_status'];
    if (typeof statusVal !== 'string') {
      return { status: 'invalid', question: null, reason: 'worker_status is not a string' };
    }
    if (statusVal !== 'input-required') {
      const collapsed = statusVal.toLowerCase().replace(/[^a-z]/g, '');
      if (collapsed === 'inputrequired' || hasQuestionObj) {
        return { status: 'invalid', question: null, reason: `invalid worker_status value: ${statusVal}` };
      }
      continue;
    }
    if (!hasQuestionObj) {
      return { status: 'invalid', question: null, reason: 'missing question object' };
    }
    const qObj = obj['question'] as Record<string, unknown>;
    const qKeys = Object.keys(qObj).sort();
    if (qKeys.length !== 3 || qKeys[0] !== 'blocking' || qKeys[1] !== 'id' || qKeys[2] !== 'prompt') {
      return { status: 'invalid', question: null, reason: 'question keys must be exactly id, prompt, blocking' };
    }
    if (!isNonEmptyString(qObj['id']) || !isNonEmptyString(qObj['prompt']) || typeof qObj['blocking'] !== 'boolean') {
      return { status: 'invalid', question: null, reason: 'invalid question field types' };
    }
    if (isPlaceholder(qObj['id']) && isPlaceholder(qObj['prompt'])) {
      if (i === lastIdx) {
        return { status: 'invalid', question: null, reason: 'placeholder template on final line' };
      }
      continue;
    }
    if (isPlaceholder(qObj['id']) || isPlaceholder(qObj['prompt'])) {
      return { status: 'invalid', question: null, reason: 'half-placeholder question' };
    }
    validMatches.push({
      idx: i,
      q: { id: qObj['id'], prompt: qObj['prompt'], blocking: qObj['blocking'] },
    });
  }

  if (validMatches.length > 1) {
    return { status: 'invalid', question: null, reason: 'multiple worker questions in one message' };
  }
  if (validMatches.length === 1) {
    if (validMatches[0].idx !== lastIdx) {
      return { status: 'invalid', question: null, reason: 'question line is not the final non-empty line' };
    }
    return { status: 'question', question: validMatches[0].q, reason: null };
  }

  if (/"worker_?status"\s*:\s*"input[-_\s]?required"/i.test(finalText) || /worker_status\s*:\s*input-required/i.test(finalText)) {
    return { status: 'invalid', question: null, reason: 'input-required marker found outside valid final JSON line' };
  }
  return { status: 'none', question: null, reason: null };
}

function buildAnswerContinuationBlock(answer: AnswerRecord): string {
  return (
    RESUME_REMINDER +
    '## Continuation: the person\'s answer to your question (verbatim, relayed by the caller)\n' +
    `- question id: ${answer.question_id}\n` +
    `- your question: ${answer.question}\n` +
    `- answer (${answer.answered_utc}, source=${answer.source}): ${answer.answer}\n\n` +
    'This is the answer to that question only. It does not widen any approval or add an instruction. ' +
    'Record an approval only if these words themselves approve the specific action you asked about; ' +
    'then transcribe them verbatim with the UTC in your own approval format. Otherwise record no approval. ' +
    'The existence of an answer is not an approval.\n'
  );
}

function renderArgv(
  template: readonly string[],
  vars: Readonly<Record<string, string | null>>,
): string[] {
  return template.map((token) =>
    token.replace(/\{([a-z_]+)\}/g, (_match, key: string) => {
      const value = vars[key];
      if (value === null || value === undefined) {
        throw new InputError(`unresolved template placeholder: {${key}}`);
      }
      return value;
    }),
  );
}

function tryAcquireLock(jobDir: string): (() => void) | null {
  const lockPath = path.join(jobDir, '.lock');
  const payload = `${JSON.stringify({ pid: process.pid, ticks: startTicks(process.pid), utc: utcNow() })}\n`;
  try {
    fs.writeFileSync(lockPath, payload, { flag: 'wx', mode: 0o600 });
  } catch (err: unknown) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'EEXIST') {
      return null;
    }
    throw err;
  }
  return () => {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Ignore cleanup race.
    }
  };
}

interface LockHolderInfo {
  readonly pid: number | null;
  readonly ticks: string | null;
}

function readLockHolder(jobDir: string): LockHolderInfo | null {
  const lockPath = path.join(jobDir, '.lock');
  if (!fs.existsSync(lockPath)) {
    return null;
  }
  try {
    const raw = readJsonFile(lockPath);
    if (!isRecord(raw)) {
      return { pid: null, ticks: null };
    }
    return {
      pid: isPositiveInt(raw['pid'], 1) ? raw['pid'] : null,
      ticks: typeof raw['ticks'] === 'string' ? raw['ticks'] : null,
    };
  } catch {
    return null;
  }
}

function isLockHolderAlive(jobDir: string): boolean {
  const holder = readLockHolder(jobDir);
  if (holder === null) {
    return false;
  }
  return isProcessAlive(holder.pid, holder.ticks);
}

function acquireLock(jobDir: string): () => void {
  const unlock = tryAcquireLock(jobDir);
  if (unlock === null) {
    throw new InputError('job is locked (.lock exists); verify no running process before handling lock');
  }
  return unlock;
}

function checkModelExpectation(
  observed: readonly string[],
  expected: readonly string[] | null,
): string {
  if (expected === null) {
    return observed.length > 0 ? 'NO_EXPECTATION' : 'UNREPORTED';
  }
  if (observed.length === 0) {
    return 'UNVERIFIED';
  }
  return observed.every((m) => expected.includes(m)) ? 'MATCH' : 'MISMATCH';
}

function writeTerminalReceipt(jobDir: string, job: JobData, status: 'PASS' | 'FAIL' | 'NOT_RUN', note: string): Record<string, unknown> {
  const receiptPath = path.join(jobDir, 'receipt.json');
  if (fs.existsSync(receiptPath)) {
    return readJsonFile(receiptPath) as Record<string, unknown>;
  }
  const totalWall = job.bursts.reduce((acc, b) => acc + b.wall_ms, 0);
  const lastAttempt = job.attempts[job.attempts.length - 1];
  const receipt: Record<string, unknown> = {
    schema: 'task-executor-receipt/1',
    created_utc: utcNow(),
    status,
    state: job.state,
    executor_id: job.executor_id,
    comparison_key: job.comparison_key,
    evidence_mode: job.evidence_mode,
    provider: job.provider_kind,
    native_session_id: job.native_session_id,
    requested: job.requested,
    observed: job.observed,
    permission_denials_total: job.permission_denials_total,
    answers_recorded: job.answers_recorded,
    answers_delivered: job.answers_delivered,
    resume_count: job.resume_count,
    budget_adjustments: job.budget_adjustments,
    runner_failure: lastAttempt?.runner_failure ?? null,
    worker_profile: job.worker_profile ?? null,
    profile_applied_on_run: job.profile_applied_on_run ?? false,
    resumed_with_worker_profile: job.resumed_with_worker_profile ?? null,
    profile_applied_on_resume: job.profile_applied_on_resume ?? false,
    metrics: {
      wall_ms: Math.round(totalWall * 1000) / 1000,
      tokens: null,
      cost_usd: null,
      compute: null,
    },
    note,
  };
  saveAtomicJson(receiptPath, receipt);
  return receipt;
}

function buildGuidanceForJob(job: JobData): ContinuationGuidance {
  return evaluateContinuationGuidance({
    provider: job.provider_kind,
    state: job.state,
    resumeCount: job.resume_count,
    softGuardrailLimit: job.effective_budget.soft_resume_limit,
    currentBudget: {
      maxTurns: job.effective_budget.max_turns,
      printTimeoutSeconds: job.effective_budget.print_timeout_seconds,
      attemptTimeoutSeconds: job.effective_budget.attempt_timeout_seconds,
      backoffSeconds: job.effective_budget.backoff_seconds,
      burstSeconds: job.effective_budget.burst_seconds,
    },
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sleepWithCancelCheck(ms: number, jobDir: string, signal: AbortSignal): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    if (signal.aborted || readCancelRequestNote(jobDir) !== null) {
      return true;
    }
    const step = Math.min(50, Math.max(1, Math.ceil(deadline - performance.now())));
    await new Promise<void>((resolve) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, step);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  return signal.aborted || readCancelRequestNote(jobDir) !== null;
}

async function runSingleAttempt(
  jobDir: string,
  job: JobData,
  norm: NormalizedJobRequest,
  adapter: ProviderAdapter,
  mode: 'start' | 'resume',
  promptPayload: string,
  burstNumber: number,
  answerTurn: number | null,
  captureFinalText: boolean,
  burstAbortSignal?: AbortSignal,
): Promise<{ result: string; activeMs: number }> {
  const attemptNo = job.attempts.length + 1;
  const attemptDir = path.join(jobDir, 'attempts', `attempt-${String(attemptNo).padStart(4, '0')}`);
  fs.mkdirSync(attemptDir, { recursive: true, mode: 0o700 });

  const finalFile = path.join(attemptDir, 'final.txt');
  const template = mode === 'start' ? norm.startArgv : job.effective_resume_argv;
  let renderedArgv = renderArgv(template, {
    model: norm.request.profile.model,
    effort: norm.request.profile.effort,
    effort_json: norm.request.profile.effort !== null ? JSON.stringify(norm.request.profile.effort) : null,
    session_id: job.native_session_id,
    final_file: finalFile,
    max_turns: job.effective_budget.max_turns !== null ? String(job.effective_budget.max_turns) : null,
    workspace: norm.workspaceReal,
    prompt: adapter.capabilities.promptTransport === 'argv' ? promptPayload : null,
    settings: job.worker_profile?.settings ?? null,
  });

  if (mode === 'start' && adapter.applyStartBudgetToArgv !== undefined) {
    renderedArgv = [
      ...adapter.applyStartBudgetToArgv(renderedArgv, {
        mode: job.effective_budget.mode ?? 'bounded',
        maxTurns: job.effective_budget.max_turns,
        printTimeoutSeconds: job.effective_budget.print_timeout_seconds,
      }),
    ];
  }
  if (adapter.validateResolvedArgv !== undefined) {
    adapter.validateResolvedArgv(renderedArgv, norm.workspaceReal);
  }

  let beforeBoundary = null;
  if (job.write_boundary !== null) {
    try {
      beforeBoundary = captureBoundarySnapshot(norm.workspaceReal);
      saveAtomicJson(path.join(attemptDir, 'git.before.json'), beforeBoundary);
    } catch (err: unknown) {
      saveAtomicJson(path.join(attemptDir, 'exit.json'), {
        ended_utc: utcNow(),
        reason: 'boundary_baseline_failed',
        error: err instanceof Error ? err.message : String(err),
      });
      job.attempts.push({
        n: attemptNo,
        mode,
        argv: [norm.request.provider.executable, ...renderedArgv],
        cwd: norm.workspaceReal,
        state: 'launch_failed',
        pid: null,
        exit_code: null,
        signal: null,
        native_active_ms: 0,
        burst: burstNumber,
      });
      return { result: 'launch_failed', activeMs: 0 };
    }
  }

  saveAtomicJson(path.join(attemptDir, 'launch.json'), {
    started_utc: utcNow(),
    mode,
    executable: norm.request.provider.executable,
    argv: renderedArgv,
    cwd: norm.workspaceReal,
    effective_budget: job.effective_budget,
  });

  const stdoutPath = path.join(attemptDir, 'stdout.log');
  const stderrPath = path.join(attemptDir, 'stderr.log');
  const stdoutFd = fs.openSync(stdoutPath, 'w');
  const stderrFd = fs.openSync(stderrPath, 'w');
  const stdinText = adapter.capabilities.promptTransport === 'stdin' ? promptPayload : null;

  const startedAt = performance.now();
  let pid: number | null = null;
  let exitCode: number | null = null;
  let exitSignal: string | null = null;
  let timedOut = false;
  let canceled = false;
  let launchErr: string | null = null;
  let cancelKillTimer: NodeJS.Timeout | null = null;

  const triggerCancelSignal = (): void => {
    if (canceled) {
      return;
    }
    canceled = true;
    if (pid !== null) {
      sendSignalToProcessGroup(pid, adapter.timeoutSignal ?? 'SIGTERM');
      cancelKillTimer = setTimeout(() => {
        if (pid !== null) {
          sendSignalToProcessGroup(pid, 'SIGKILL');
        }
      }, 5_000);
      cancelKillTimer.unref();
    }
  };

  process.on('SIGINT', triggerCancelSignal);
  process.on('SIGTERM', triggerCancelSignal);
  try {
    await new Promise<void>((resolve) => {
      if (canceled || burstAbortSignal?.aborted === true || readCancelRequestNote(jobDir) !== null) {
        canceled = true;
        fs.closeSync(stdoutFd);
        fs.closeSync(stderrFd);
        resolve();
        return;
      }
      let child;
      try {
        const envRemove = adapter.spawnEnvRemove ?? [];
        let env: NodeJS.ProcessEnv | undefined;
        if (envRemove.length > 0) {
          env = { ...process.env };
          for (const name of envRemove) {
            delete env[name];
          }
        }
        child = spawn(norm.request.provider.executable, renderedArgv, {
          cwd: norm.workspaceReal,
          stdio: [stdinText !== null ? 'pipe' : 'ignore', stdoutFd, stderrFd],
          detached: true,
          ...(env !== undefined ? { env } : {}),
        });
      } catch (err: unknown) {
        launchErr = err instanceof Error ? err.message : String(err);
        fs.closeSync(stdoutFd);
        fs.closeSync(stderrFd);
        resolve();
        return;
      }
      fs.closeSync(stdoutFd);
      fs.closeSync(stderrFd);
      pid = child.pid ?? null;
      saveAtomicJson(path.join(attemptDir, 'process.json'), {
        pid,
        start_ticks: pid !== null ? startTicks(pid) : null,
        started_utc: utcNow(),
      });

      if (canceled && pid !== null) {
        sendSignalToProcessGroup(pid, adapter.timeoutSignal ?? 'SIGTERM');
        cancelKillTimer = setTimeout(() => {
          if (pid !== null) {
            sendSignalToProcessGroup(pid, 'SIGKILL');
          }
        }, 5_000);
        cancelKillTimer.unref();
      }

      let killTimer: NodeJS.Timeout | null = null;
      let timeoutTimer: NodeJS.Timeout | null = null;
      if (job.effective_budget.attempt_timeout_seconds !== null) {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          if (pid !== null) {
            sendSignalToProcessGroup(pid, adapter.timeoutSignal ?? 'SIGTERM');
            killTimer = setTimeout(() => {
              if (pid !== null) {
                sendSignalToProcessGroup(pid, 'SIGKILL');
              }
            }, 5_000);
          }
        }, job.effective_budget.attempt_timeout_seconds * 1000);
      }

      if (stdinText !== null && child.stdin !== null) {
        child.stdin.on('error', () => {
          // Ignore EPIPE when child exits early.
        });
        child.stdin.end(stdinText, 'utf8');
      }

      const clearAllTimers = (): void => {
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer);
        }
        if (killTimer !== null) {
          clearTimeout(killTimer);
        }
        if (cancelKillTimer !== null) {
          clearTimeout(cancelKillTimer);
          cancelKillTimer = null;
        }
      };

      child.on('error', (err: Error) => {
        launchErr = err.message;
        clearAllTimers();
        resolve();
      });

      child.on('close', (code: number | null, sig: NodeJS.Signals | null) => {
        exitCode = code;
        exitSignal = sig;
        clearAllTimers();
        resolve();
      });
    });
  } finally {
    process.off('SIGINT', triggerCancelSignal);
    process.off('SIGTERM', triggerCancelSignal);
    if (cancelKillTimer !== null) {
      clearTimeout(cancelKillTimer);
      cancelKillTimer = null;
    }
  }

  if (readCancelRequestNote(jobDir) !== null) {
    canceled = true;
  }

  const activeMs = Math.round((performance.now() - startedAt) * 1000) / 1000;
  saveAtomicJson(path.join(attemptDir, 'exit.json'), {
    ended_utc: utcNow(),
    exit_code: exitCode,
    signal: exitSignal,
    timed_out: timedOut,
    canceled,
    launch_error: launchErr,
    native_active_ms: activeMs,
  });

  if (launchErr !== null) {
    job.attempts.push({
      n: attemptNo,
      mode,
      argv: [norm.request.provider.executable, ...renderedArgv],
      cwd: norm.workspaceReal,
      state: 'launch_failed',
      pid,
      exit_code: exitCode,
      signal: exitSignal,
      native_active_ms: activeMs,
      burst: burstNumber,
    });
    return { result: 'launch_failed', activeMs };
  }

  if (canceled) {
    job.attempts.push({
      n: attemptNo,
      mode,
      argv: [norm.request.provider.executable, ...renderedArgv],
      cwd: norm.workspaceReal,
      state: 'canceled',
      pid,
      exit_code: exitCode,
      signal: exitSignal,
      native_active_ms: activeMs,
      burst: burstNumber,
      ...(answerTurn !== null ? { answer_turn: answerTurn } : {}),
    });
    return { result: 'canceled', activeMs };
  }

  let boundaryFailure: 'boundary_violation' | 'boundary_unverified' | null = null;
  if (job.write_boundary !== null && beforeBoundary !== null) {
    try {
      const afterBoundary = captureBoundarySnapshot(norm.workspaceReal);
      saveAtomicJson(path.join(attemptDir, 'git.after.json'), afterBoundary);
      const judgment = judgeWriteBoundary(
        norm.workspaceReal,
        beforeBoundary,
        afterBoundary,
        job.write_boundary,
        isProcessGroupAlive(pid),
      );
      saveAtomicJson(path.join(attemptDir, 'boundary.json'), {
        ...judgment,
        diff: judgment.diff !== null ? 'boundary.diff' : null,
      });
      if (judgment.diff !== null) {
        fs.writeFileSync(path.join(attemptDir, 'boundary.diff'), judgment.diff, 'utf8');
      }
      if (!judgment.ok) {
        boundaryFailure = 'boundary_violation';
      }
    } catch (err: unknown) {
      saveAtomicJson(path.join(attemptDir, 'boundary.json'), {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
      boundaryFailure = 'boundary_unverified';
    }
  }

  let obs: NativeObservation;
  let stderrText = '';
  const observationErrors: string[] = [];
  try {
    const stdoutText = fs.readFileSync(stdoutPath, 'utf8');
    stderrText = fs.readFileSync(stderrPath, 'utf8');
    try {
      obs = adapter.observeAttempt(stdoutText, stderrText, exitCode, finalFile, job.native_session_id);
    } catch (err: unknown) {
      if (boundaryFailure === null || adapter.supportsFinalFileFallback !== true) {
        throw err;
      }
      const finalArtifactName = path.basename(finalFile);
      const errorMessage = err instanceof Error ? err.message : String(err);
      const message = errorMessage.replaceAll(finalFile, finalArtifactName);
      observationErrors.push(message.includes(finalArtifactName) ? message : `${message} (${finalArtifactName})`);
      // An empty path skips an optional final-output file and lets the adapter parse captured events.
      obs = adapter.observeAttempt(stdoutText, stderrText, exitCode, '', job.native_session_id);
    }
  } catch (err: unknown) {
    if (boundaryFailure === null) {
      throw err;
    }
    observationErrors.push(err instanceof Error ? err.message : String(err));
    obs = {
      outcome: 'invalid_events',
      sessionId: null,
      primaryModels: [],
      usageModels: [],
      childModels: [],
      permissionDenials: null,
      softDenyNotices: [],
      errors: [],
      finalText: null,
      finishedReason: null,
      rawUsage: null,
    };
  }
  const runnerFailure = obs.runnerFailure ?? adapter.classifyRunnerFailure(obs, exitCode, stderrText);

  if (obs.sessionId !== null && job.native_session_id === null) {
    job.native_session_id = obs.sessionId;
  }

  // Merge observed models & denials.
  const modelSet = new Set([...job.observed.models, ...obs.primaryModels]);
  job.observed.models = [...modelSet];
  job.observed.usage_models = [...new Set([...job.observed.usage_models, ...obs.usageModels])];
  job.observed.child_models = [...new Set([...job.observed.child_models, ...obs.childModels])];
  job.observed.model_check = checkModelExpectation(job.observed.models, job.requested.expected_primary_models);

  if (obs.permissionDenials !== null) {
    job.permission_denials_total = (job.permission_denials_total ?? 0) + obs.permissionDenials.length;
  }

  let resultState: string = obs.outcome;
  let questionInfo: Record<string, unknown> | null = null;

  if (boundaryFailure !== null) {
    resultState = boundaryFailure;
    job.pending_question = null;
  } else if (timedOut) {
    // If native_session_id is known, convert timeout into a resumable timeout_checkpoint (exit 75).
    resultState = job.native_session_id !== null ? 'timeout_checkpoint' : 'timeout';
  } else if (
    job.observed.model_check === 'MISMATCH' &&
    (resultState === 'native_success' || resultState === 'capacity' || resultState === 'budget_exhausted')
  ) {
    resultState = 'identity_mismatch';
  } else if (resultState === 'native_success') {
    const qRes = parseWorkerQuestion(obs.finalText);
    if (qRes.status === 'question' && qRes.question !== null) {
      resultState = 'input_required';
      job.pending_question = qRes.question;
      questionInfo = { status: 'input_required', question: qRes.question };
    } else if (qRes.status === 'invalid') {
      resultState = 'invalid_question';
      questionInfo = { status: 'invalid', reason: qRes.reason };
    }
  }

  if (answerTurn !== null && resultState !== 'capacity') {
    if (boundaryFailure === null || obs.outcome !== 'capacity') {
      job.answers_delivered += 1;
    }
    job.pending_answer_turn = null;
  }

  if (captureFinalText && obs.finalText !== null) {
    try {
      fs.writeFileSync(path.join(attemptDir, 'observed-final.txt'), obs.finalText, { flag: 'wx', mode: 0o600, flush: true });
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      observationErrors.push(`cannot save the observed final answer: ${detail}`);
    }
  }

  let nativeWriteError: string | undefined;
  try {
    saveAtomicJson(path.join(attemptDir, 'native.json'), {
      outcome: obs.outcome,
      classified_state: resultState,
      session_id: obs.sessionId,
      primary_models: obs.primaryModels,
      permission_denials: obs.permissionDenials,
      soft_deny_notices: obs.softDenyNotices,
      errors: [...obs.errors, ...observationErrors],
      finished_reason: obs.finishedReason,
      question: questionInfo,
      usage: obs.rawUsage,
      runner_failure: runnerFailure,
    });
  } catch (err: unknown) {
    if (boundaryFailure === null) {
      throw err;
    }
    nativeWriteError = err instanceof Error ? err.message : String(err);
  }

  job.attempts.push({
    n: attemptNo,
    mode,
    argv: [norm.request.provider.executable, ...renderedArgv],
    cwd: norm.workspaceReal,
    state: resultState,
    pid,
    exit_code: exitCode,
    signal: exitSignal,
    native_active_ms: activeMs,
    burst: burstNumber,
    runner_failure: runnerFailure,
    ...(answerTurn !== null ? { answer_turn: answerTurn } : {}),
    ...(nativeWriteError !== undefined ? { native_write_error: nativeWriteError } : {}),
  });

  return { result: resultState, activeMs };
}

async function runBurst(
  jobDir: string,
  job: JobData,
  norm: NormalizedJobRequest,
  adapter: ProviderAdapter,
  initialMode: 'start' | 'resume',
  initialPrompt: string,
  answerTurn: number | null,
  captureFinalText = false,
): Promise<ExecutorCommandResult> {
  const burstStartedUtc = utcNow();
  const burstStartedMs = performance.now();
  const burstNo = job.bursts.length + 1;
  const deadlineMs = job.effective_budget.burst_seconds !== null
    ? burstStartedMs + job.effective_budget.burst_seconds * 1000
    : null;
  let activeSum = 0;
  let backoffSum = 0;
  let ranAny = false;
  let lastResult = job.state;
  const resumeOffset = initialMode === 'resume' && answerTurn === null && job.state === 'capacity_deferred' ? 1 : 0;
  const maxSlots = adapter.capabilities.capacityAutoRetry ? job.effective_budget.additional_capacity_attempts + 1 : 1;

  let burstSignalCanceled = false;
  const burstAbort = new AbortController();
  const onBurstSignal = (): void => {
    burstSignalCanceled = true;
    burstAbort.abort();
  };
  process.on('SIGINT', onBurstSignal);
  process.on('SIGTERM', onBurstSignal);

  try {
    for (let slot = 0; slot < maxSlots; slot += 1) {
      if (burstSignalCanceled || readCancelRequestNote(jobDir) !== null) {
        job.state = 'canceled';
        lastResult = 'canceled';
        break;
      }
      const waitSec = slot === 0 && answerTurn !== null ? 0 : job.effective_budget.backoff_seconds * (slot + resumeOffset);
      if (deadlineMs !== null) {
        const remainingMs = deadlineMs - performance.now();
        const minSlotSeconds = waitSec + (job.effective_budget.attempt_timeout_seconds ?? 0);
        if (remainingMs < minSlotSeconds * 1000) {
          break;
        }
      }
      if (waitSec > 0) {
        const bStart = performance.now();
        const interrupted = await sleepWithCancelCheck(waitSec * 1000, jobDir, burstAbort.signal);
        backoffSum += performance.now() - bStart;
        if (interrupted) {
          job.state = 'canceled';
          lastResult = 'canceled';
          break;
        }
      }
      if (burstSignalCanceled || readCancelRequestNote(jobDir) !== null) {
        job.state = 'canceled';
        lastResult = 'canceled';
        break;
      }
      const attemptMode: 'start' | 'resume' = ranAny || initialMode === 'resume' ? 'resume' : 'start';
      const promptForAttempt = attemptMode === 'start' ? initialPrompt : (answerTurn !== null ? initialPrompt : RESUME_REMINDER + norm.promptText);
      const { result, activeMs } = await runSingleAttempt(
        jobDir,
        job,
        norm,
        adapter,
        attemptMode,
        promptForAttempt,
        burstNo,
        answerTurn,
        captureFinalText,
        burstAbort.signal,
      );
      ranAny = true;
      activeSum += activeMs;
      lastResult = result;

      if (result === 'canceled') {
        job.state = 'canceled';
        break;
      }
      if (result === 'native_success') {
        job.pending_question = null;
        job.state = (job.permission_denials_total ?? 0) > 0 ? 'returned_with_denials' : 'returned';
        break;
      }
      if (result === 'input_required' || result === 'budget_exhausted' || result === 'timeout_checkpoint') {
        job.state = result;
        break;
      }
      if (result === 'capacity' && adapter.capabilities.capacityAutoRetry) {
        job.state = 'capacity_deferred';
        continue;
      }
      job.state = result;
      break;
    }
  } finally {
    process.off('SIGINT', onBurstSignal);
    process.off('SIGTERM', onBurstSignal);
  }

  const wallMs = Math.round((performance.now() - burstStartedMs) * 1000) / 1000;
  job.bursts.push({
    n: burstNo,
    started_utc: burstStartedUtc,
    ended_utc: utcNow(),
    wall_ms: wallMs,
    native_active_ms: Math.round(activeSum * 1000) / 1000,
    backoff_observed_ms: Math.round(backoffSum * 1000) / 1000,
  });
  job.updated_utc = utcNow();
  saveAtomicJson(path.join(jobDir, 'job.json'), job);

  const guidance = buildGuidanceForJob(job);

  if (job.state === 'returned' || job.state === 'returned_with_denials') {
    const note =
      job.state === 'returned_with_denials'
        ? `native returned with ${job.permission_denials_total} permission denial(s)`
        : 'native returned';
    const receipt = writeTerminalReceipt(jobDir, job, 'PASS', note);
    return { code: 0, body: { ok: true, state: job.state, receipt, continuation_guidance: guidance } };
  }

  if (OPEN_STATES.has(job.state)) {
    return {
      code: 75,
      body: {
        ok: false,
        open: true,
        state: job.state,
        native_session_id: job.native_session_id,
        pending_question: job.pending_question,
        continuation_guidance: guidance,
      },
    };
  }

  if (job.state === 'canceled') {
    const cancelNote = readCancelRequestNote(jobDir) ?? 'canceled';
    const receipt = writeTerminalReceipt(jobDir, job, 'NOT_RUN', cancelNote);
    return { code: 1, body: { ok: false, state: 'canceled', receipt, continuation_guidance: guidance } };
  }

  const terminalStatus: 'NOT_RUN' | 'FAIL' =
    lastResult === 'launch_failed' && job.attempts.every((a) => a.state === 'launch_failed') ? 'NOT_RUN' : 'FAIL';
  const receipt = writeTerminalReceipt(jobDir, job, terminalStatus, `terminal state: ${job.state}`);
  return { code: 1, body: { ok: false, state: job.state, receipt, continuation_guidance: guidance } };
}

/** Starts a new job in a fresh directory using the ProviderAdapter for request.provider.kind. */
export async function runJob(
  jobDirInput: string,
  requestFile: string,
  options?: ExecutionJobOptions,
): Promise<ExecutorCommandResult> {
  const jobDir = path.resolve(jobDirInput);
  const workerProfile = options?.workerProfile ?? null;
  const norm = normalizeRequest(requestFile, workerProfile);
  if (workerProfile !== null) {
    validateWorkerProfileMatch(workerProfile, norm.workspaceReal, norm.request.provider.kind);
  }
  if (norm.writeBoundary !== null) {
    verifyBoundaryWorkspace(norm.workspaceReal, jobDir);
  }
  if (fs.existsSync(jobDir)) {
    return { code: 3, body: { ok: false, reason: 'job directory already exists (duplicate start refused)' } };
  }

  fs.mkdirSync(jobDir, { recursive: true, mode: 0o700 });
  const unlock = acquireLock(jobDir);
  try {
    saveAtomicJson(path.join(jobDir, 'request.json'), norm.request);
    fs.writeFileSync(path.join(jobDir, 'prompt.txt'), norm.promptText, 'utf8');
    const adapter = getAdapter(norm.request.provider.kind);
    const extractedPrintTimeout = adapter.extractPrintTimeoutSeconds(norm.startArgv);
    const initialPrintTimeout = norm.request.budget.print_timeout_seconds ?? extractedPrintTimeout;

    const job: JobData = {
      schema: 'task-executor-job/2',
      created_utc: utcNow(),
      updated_utc: utcNow(),
      state: 'running',
      executor_id: norm.request.executor_id,
      comparison_key: norm.request.comparison_key,
      evidence_mode: norm.request.evidence_mode,
      request_sha256: norm.requestSha256,
      prompt_sha256: norm.promptSha256,
      workspace_real: norm.workspaceReal,
      provider_kind: norm.request.provider.kind,
      requested: norm.request.profile,
      effective_budget: {
        mode: norm.request.budget.mode ?? 'bounded',
        attempt_timeout_seconds: norm.request.budget.attempt_timeout_seconds ?? null,
        additional_capacity_attempts: norm.request.budget.additional_capacity_attempts,
        backoff_seconds: norm.request.budget.backoff_seconds,
        burst_seconds: norm.request.budget.burst_seconds ?? null,
        max_turns: norm.request.budget.max_turns ?? null,
        print_timeout_seconds: initialPrintTimeout,
        soft_resume_limit: norm.request.budget.soft_resume_limit ?? DEFAULT_SOFT_RESUME_LIMIT,
      },
      effective_resume_argv: [...norm.resumeArgv],
      budget_adjustments: [],
      resume_count: 0,
      observed: {
        models: [],
        usage_models: [],
        child_models: [],
        model_check: norm.request.profile.expected_primary_models === null ? 'NO_EXPECTATION' : 'UNVERIFIED',
        effort: null,
      },
      native_session_id: null,
      pending_question: null,
      pending_answer_turn: null,
      answers_recorded: 0,
      answers_delivered: 0,
      permission_denials_total: adapter.capabilities.reportsPermissionDenials ? 0 : null,
      attempts: [],
      bursts: [],
      write_boundary: norm.writeBoundary,
      worker_profile: workerProfile,
      profile_applied_on_run: workerProfile !== null,
      resumed_with_worker_profile: null,
      profile_applied_on_resume: false,
    };
    saveAtomicJson(path.join(jobDir, 'job.json'), job);
    return await runBurst(jobDir, job, norm, adapter, 'start', norm.promptText, null, options?.captureFinalText ?? false);
  } finally {
    unlock();
  }
}

/**
 * Resumes an open checkpoint on the SAME native session.
 * Accepts explicit --budget-override (never rejected as changed_input) and never blocks by resume count.
 */
export async function resumeJob(
  jobDirInput: string,
  requestFile: string,
  answerFile: string | null,
  budgetOverrideInput: string | null,
  options?: ExecutionJobOptions,
): Promise<ExecutorCommandResult> {
  const jobDir = path.resolve(jobDirInput);
  const jobPath = path.join(jobDir, 'job.json');
  if (!fs.existsSync(jobPath)) {
    throw new InputError(`job.json not found in ${jobDir}`);
  }
  const existingJob = readJsonFile(jobPath) as JobData;
  const workerProfile = options?.workerProfile ?? null;
  const norm = normalizeRequest(requestFile, workerProfile ?? existingJob.worker_profile ?? null);
  if (workerProfile !== null) {
    validateWorkerProfileMatch(workerProfile, norm.workspaceReal, norm.request.provider.kind);
  }
  const unlock = acquireLock(jobDir);
  try {
    const job = readJsonFile(path.join(jobDir, 'job.json')) as JobData;
    if (workerProfile !== null) {
      const originalProfile = job.worker_profile ?? null;
      if (originalProfile === null || originalProfile.name !== workerProfile.name) {
        throw new InputError(
          `worker profile mismatch on resume: --worker "${workerProfile.name}" does not match job worker_profile "${originalProfile?.name ?? 'none'}"`,
        );
      }
      validateWorkerProfileMatch(workerProfile, job.workspace_real, job.provider_kind);
    }
    if (fs.existsSync(path.join(jobDir, 'receipt.json')) || !OPEN_STATES.has(job.state)) {
      return {
        code: 3,
        body: {
          ok: false,
          state: job.state,
          reason: 'only an open checkpoint (capacity_deferred, budget_exhausted, input_required, timeout_checkpoint) can be resumed',
          continuation_guidance: buildGuidanceForJob(job),
        },
      };
    }
    if (job.native_session_id === null) {
      return { code: 3, body: { ok: false, state: job.state, reason: 'cannot resume without an observed native_session_id' } };
    }
    // Check for any still-running previous attempt PID.
    const lastAttempt = job.attempts[job.attempts.length - 1];
    if (lastAttempt !== undefined && lastAttempt.pid !== null) {
      const procPath = path.join(jobDir, 'attempts', `attempt-${String(lastAttempt.n).padStart(4, '0')}`, 'process.json');
      if (fs.existsSync(procPath)) {
        const procInfo = readJsonFile(procPath);
        const ticks = isRecord(procInfo) && typeof procInfo['start_ticks'] === 'string' ? procInfo['start_ticks'] : null;
        if (isProcessAlive(lastAttempt.pid, ticks)) {
          return { code: 4, body: { ok: false, state: 'running', reason: 'previous child process is still alive' } };
        }
      }
    }
    if (job.request_sha256 !== norm.requestSha256 || job.prompt_sha256 !== norm.promptSha256) {
      return { code: 2, body: { ok: false, reason: 'changed_input: base request or prompt differs from the original job (use --budget-override to adjust budget)' } };
    }

    const adapter = getAdapter(job.provider_kind);

    if (budgetOverrideInput !== null) {
      const override = parseBudgetOverride(budgetOverrideInput);
      const previous: Record<string, number | null> = {
        attempt_timeout_seconds: job.effective_budget.attempt_timeout_seconds,
        additional_capacity_attempts: job.effective_budget.additional_capacity_attempts,
        backoff_seconds: job.effective_budget.backoff_seconds,
        burst_seconds: job.effective_budget.burst_seconds,
        max_turns: job.effective_budget.max_turns,
        print_timeout_seconds: job.effective_budget.print_timeout_seconds,
        soft_resume_limit: job.effective_budget.soft_resume_limit,
      };
      const nextAttempt = override.attempt_timeout_seconds ?? job.effective_budget.attempt_timeout_seconds;
      const nextBackoff = override.backoff_seconds ?? job.effective_budget.backoff_seconds;
      let nextBurst: number | null;
      if (override.burst_seconds !== undefined) {
        nextBurst = override.burst_seconds;
      } else if (job.effective_budget.burst_seconds !== null && nextAttempt !== null) {
        nextBurst = Math.max(job.effective_budget.burst_seconds, nextAttempt + nextBackoff + 60);
      } else {
        nextBurst = job.effective_budget.burst_seconds;
      }
      if (nextBurst !== null && nextAttempt !== null && nextBurst <= nextAttempt + nextBackoff) {
        throw new InputError('adjusted burst_seconds must exceed attempt_timeout_seconds + backoff_seconds');
      }
      job.effective_budget = {
        mode: job.effective_budget.mode ?? 'bounded',
        attempt_timeout_seconds: nextAttempt,
        additional_capacity_attempts: override.additional_capacity_attempts ?? job.effective_budget.additional_capacity_attempts,
        backoff_seconds: nextBackoff,
        burst_seconds: nextBurst,
        max_turns: override.max_turns ?? job.effective_budget.max_turns,
        print_timeout_seconds: override.print_timeout_seconds ?? job.effective_budget.print_timeout_seconds,
        soft_resume_limit: override.soft_resume_limit ?? job.effective_budget.soft_resume_limit,
      };
      job.effective_resume_argv = [...adapter.applyBudgetOverrideToArgv(job.effective_resume_argv, override)];
      job.budget_adjustments.push({
        at_utc: utcNow(),
        attempt_next: job.attempts.length + 1,
        previous,
        override,
        reason: override.reason ?? null,
      });
    }

    let promptForResume = RESUME_REMINDER + norm.promptText;
    let answerTurn: number | null = null;

    if (job.state === 'input_required') {
      if (job.pending_question === null) {
        return { code: 3, body: { ok: false, reason: 'input_required job has no pending_question' } };
      }
      if (job.pending_answer_turn !== null) {
        if (answerFile !== null) {
          throw new InputError('answer is already frozen for this turn; resume without --answer');
        }
        answerTurn = job.pending_answer_turn;
        const frozenPath = path.join(jobDir, 'turns', String(answerTurn).padStart(4, '0'), 'answer.json');
        const frozen = readJsonFile(frozenPath) as AnswerRecord;
        promptForResume = buildAnswerContinuationBlock(frozen);
      } else {
        if (answerFile === null) {
          return { code: 2, body: { ok: false, reason: 'answer_required: pass --answer <answer.json> to resume input_required' } };
        }
        const answer = parseAnswerFile(answerFile, job.pending_question);
        const turnNo = job.answers_recorded + 1;
        const block = buildAnswerContinuationBlock(answer);
        if (adapter.promptByteLimit !== undefined && Buffer.byteLength(block, 'utf8') > adapter.promptByteLimit) {
          throw new InputError(`${job.provider_kind} answer continuation exceeds ${adapter.promptByteLimit} UTF-8 bytes`);
        }
        const turnDir = path.join(jobDir, 'turns', String(turnNo).padStart(4, '0'));
        fs.mkdirSync(turnDir, { recursive: true, mode: 0o700 });
        const frozenPath = path.join(turnDir, 'answer.json');
        const serialized = `${JSON.stringify(answer, null, 2)}\n`;
        if (fs.existsSync(frozenPath)) {
          const existing = fs.readFileSync(frozenPath, 'utf8');
          if (existing !== serialized) {
            throw new InputError('orphan frozen answer differs from provided answer; refusing overwrite');
          }
        } else {
          fs.writeFileSync(frozenPath, serialized, { flag: 'wx', mode: 0o600 });
        }
        job.answers_recorded = turnNo;
        job.pending_answer_turn = turnNo;
        answerTurn = turnNo;
        promptForResume = block;
      }
    } else if (answerFile !== null) {
      throw new InputError(`--answer is only valid when job state is input_required (current: ${job.state})`);
    }

    if (workerProfile !== null) {
      job.resumed_with_worker_profile = workerProfile.name;
      job.profile_applied_on_resume = true;
    }
    job.resume_count += 1;
    job.updated_utc = utcNow();
    saveAtomicJson(path.join(jobDir, 'job.json'), job);

    return await runBurst(
      jobDir,
      job,
      norm,
      adapter,
      'resume',
      promptForResume,
      answerTurn,
      options?.captureFinalText ?? false,
    );
  } finally {
    unlock();
  }
}

async function terminateAttemptProcessGroup(procInfo: AttemptProcessInfo): Promise<boolean> {
  const { pid, startTicks: procTicks } = procInfo;
  if (pid === null || (!isProcessAlive(pid, procTicks) && !isProcessGroupAlive(pid))) {
    return false;
  }
  sendSignalToProcessGroup(pid, 'SIGTERM');
  const termDeadline = performance.now() + 4_000;
  while (performance.now() < termDeadline && (isProcessAlive(pid, procTicks) || isProcessGroupAlive(pid))) {
    await sleepMs(50);
  }
  if (isProcessAlive(pid, procTicks) || isProcessGroupAlive(pid)) {
    sendSignalToProcessGroup(pid, 'SIGKILL');
    const killDeadline = performance.now() + 2_000;
    while (performance.now() < killDeadline && (isProcessAlive(pid, procTicks) || isProcessGroupAlive(pid))) {
      await sleepMs(50);
    }
  }
  return !isProcessAlive(pid, procTicks) && !isProcessGroupAlive(pid);
}

/** Terminates any running child process group for a job and records canceled state and receipt. */
export async function cancelJob(jobDirInput: string, note?: string | null): Promise<ExecutorCommandResult> {
  const jobDir = path.resolve(jobDirInput);
  const jobPath = path.join(jobDir, 'job.json');
  const receiptPath = path.join(jobDir, 'receipt.json');
  if (!fs.existsSync(jobPath)) {
    throw new InputError(`job.json not found in ${jobDir}`);
  }

  // B1: Never mutate job.json or receipt.json when the job is already terminal.
  const initialJob = readJsonFile(jobPath) as JobData;
  const initialReceiptExists = fs.existsSync(receiptPath);
  if (isTerminalJobState(initialJob.state, initialReceiptExists)) {
    const existingReceipt = initialReceiptExists ? readJsonFile(receiptPath) : null;
    if (initialJob.state === 'canceled') {
      const initialProc = latestAttemptProcess(jobDir);
      return {
        code: 0,
        body: {
          ok: true,
          state: 'canceled',
          already_terminal: true,
          pid: initialProc.pid,
          terminated: false,
          alive: isProcessAlive(initialProc.pid, initialProc.startTicks),
          group_alive: isProcessGroupAlive(initialProc.pid),
          receipt: existingReceipt,
        },
      };
    }
    return {
      code: 3,
      body: {
        ok: false,
        state: initialJob.state,
        reason: 'cannot cancel an already-terminal job',
        receipt: existingReceipt,
      },
    };
  }

  // B3: Write cancel-request.json FIRST so any active runBurst sees it immediately (including during backoff).
  const cancelNote = isNonEmptyString(note) ? note : 'canceled by user';
  const cancelRequestPath = path.join(jobDir, CANCEL_REQUEST_FILE);
  saveAtomicJson(cancelRequestPath, {
    requested_utc: utcNow(),
    note: cancelNote,
  });

  let procInfo = latestAttemptProcess(jobDir);
  let terminated = await terminateAttemptProcessGroup(procInfo);

  // Wait for an active runJob/resumeJob to observe cancel-request.json / child exit and release .lock.
  let unlock = tryAcquireLock(jobDir);
  if (unlock === null) {
    const lockDeadline = performance.now() + 3_000;
    while (unlock === null && performance.now() < lockDeadline) {
      if (!isLockHolderAlive(jobDir)) {
        break;
      }
      await sleepMs(50);
      unlock = tryAcquireLock(jobDir);
    }
  }

  // If lock holder is still alive, terminate any newly spawned child and send SIGTERM to the lock holder.
  if (unlock === null && isLockHolderAlive(jobDir)) {
    const latestProc = latestAttemptProcess(jobDir);
    if (latestProc.pid !== null && latestProc.pid !== procInfo.pid) {
      procInfo = latestProc;
      terminated = (await terminateAttemptProcessGroup(procInfo)) || terminated;
    }
    const holder = readLockHolder(jobDir);
    if (holder !== null && holder.pid !== null && holder.pid !== process.pid) {
      try {
        process.kill(holder.pid, 'SIGTERM');
      } catch {
        // Lock holder already exited.
      }
    }
    const signalDeadline = performance.now() + 3_000;
    while (unlock === null && performance.now() < signalDeadline) {
      if (!isLockHolderAlive(jobDir)) {
        break;
      }
      await sleepMs(50);
      unlock = tryAcquireLock(jobDir);
    }
  }

  // Reclaim stale .lock only when the recorded lock holder is confirmed dead.
  if (unlock === null && !isLockHolderAlive(jobDir)) {
    try {
      fs.unlinkSync(path.join(jobDir, '.lock'));
    } catch {
      // Ignore concurrent cleanup.
    }
    unlock = tryAcquireLock(jobDir);
  }

  const finalProc = latestAttemptProcess(jobDir);
  if (finalProc.pid !== null) {
    procInfo = finalProc;
  }
  const { pid, startTicks: procTicks } = procInfo;

  // Never mutate job.json or receipt.json while another live process holds .lock.
  if (unlock === null) {
    const alive = isProcessAlive(pid, procTicks);
    const groupAlive = isProcessGroupAlive(pid);
    if (fs.existsSync(receiptPath)) {
      const currentJob = readJsonFile(jobPath) as JobData;
      const finalizedReceipt = readJsonFile(receiptPath);
      if (currentJob.state === 'canceled') {
        return {
          code: 0,
          body: {
            ok: true,
            state: 'canceled',
            pid,
            terminated,
            alive,
            group_alive: groupAlive,
            receipt: finalizedReceipt,
          },
        };
      }
      return {
        code: 3,
        body: {
          ok: false,
          state: currentJob.state,
          reason: 'cannot cancel an already-terminal job',
          receipt: finalizedReceipt,
        },
      };
    }
    return {
      code: 4,
      body: {
        ok: false,
        state: 'running',
        reason: 'active lock holder did not release .lock; refusing lockless mutation',
        pid,
        terminated,
        alive,
        group_alive: groupAlive,
      },
    };
  }

  let receipt: Record<string, unknown>;
  try {
    const job = readJsonFile(jobPath) as JobData;
    const receiptExists = fs.existsSync(receiptPath);
    if (isTerminalJobState(job.state, receiptExists)) {
      const existingReceipt = receiptExists ? (readJsonFile(receiptPath) as Record<string, unknown>) : null;
      if (job.state !== 'canceled') {
        try {
          fs.unlinkSync(cancelRequestPath);
        } catch {
          // Ignore cleanup race.
        }
        return {
          code: 3,
          body: {
            ok: false,
            state: job.state,
            reason: 'cannot cancel an already-terminal job',
            receipt: existingReceipt,
          },
        };
      }
      receipt = existingReceipt ?? writeTerminalReceipt(jobDir, job, 'NOT_RUN', cancelNote);
    } else {
      job.state = 'canceled';
      job.updated_utc = utcNow();
      saveAtomicJson(jobPath, job);
      receipt = writeTerminalReceipt(jobDir, job, 'NOT_RUN', cancelNote);
    }
  } finally {
    unlock();
  }

  const alive = isProcessAlive(pid, procTicks);
  const groupAlive = isProcessGroupAlive(pid);
  return {
    code: 0,
    body: {
      ok: true,
      state: 'canceled',
      pid,
      terminated,
      alive,
      group_alive: groupAlive,
      receipt,
    },
  };
}

/** Returns current job state, real PID/process-group liveness, lock inspection, and continuation guidance. */
export function statusJob(jobDirInput: string): ExecutorCommandResult {
  const jobDir = path.resolve(jobDirInput);
  const jobPath = path.join(jobDir, 'job.json');
  if (!fs.existsSync(jobPath)) {
    throw new InputError(`job.json not found in ${jobDir}`);
  }
  const job = readJsonFile(jobPath) as JobData;
  const receiptExists = fs.existsSync(path.join(jobDir, 'receipt.json'));
  const procInfo = latestAttemptProcess(jobDir);
  const alive = isProcessAlive(procInfo.pid, procInfo.startTicks);
  const groupAlive = isProcessGroupAlive(procInfo.pid);
  return {
    code: 0,
    body: {
      ok: true,
      state: job.state,
      provider: job.provider_kind,
      native_session_id: job.native_session_id,
      pid: procInfo.pid,
      alive,
      group_alive: groupAlive,
      attempts: job.attempts.length,
      resume_count: job.resume_count,
      effective_budget: job.effective_budget,
      budget_adjustments: job.budget_adjustments,
      pending_question: job.pending_question,
      answer_recorded: job.pending_answer_turn !== null,
      receipt_exists: receiptExists,
      locked: fs.existsSync(path.join(jobDir, '.lock')),
      worker_profile: job.worker_profile ?? null,
      profile_applied_on_run: job.profile_applied_on_run ?? false,
      resumed_with_worker_profile: job.resumed_with_worker_profile ?? null,
      profile_applied_on_resume: job.profile_applied_on_resume ?? false,
      continuation_guidance: buildGuidanceForJob(job),
    },
  };
}

/** Reads an existing receipt or explicitly closes an open checkpoint as NOT_RUN or FAIL. */
export function receiptJob(
  jobDirInput: string,
  closeOpen: 'NOT_RUN' | 'FAIL' | null,
  note: string | null,
): ExecutorCommandResult {
  const jobDir = path.resolve(jobDirInput);
  const jobPath = path.join(jobDir, 'job.json');
  if (!fs.existsSync(jobPath)) {
    throw new InputError(`job.json not found in ${jobDir}`);
  }
  const job = readJsonFile(jobPath) as JobData;
  const receiptPath = path.join(jobDir, 'receipt.json');
  if (fs.existsSync(receiptPath)) {
    return {
      code: 0,
      body: {
        ok: true,
        receipt: readJsonFile(receiptPath),
        continuation_guidance: buildGuidanceForJob(job),
      },
    };
  }
  if (closeOpen === null) {
    return {
      code: 75,
      body: {
        ok: false,
        open: true,
        state: job.state,
        reason: 'job is still open; resume or pass --close-open NOT_RUN|FAIL --note <reason>',
        continuation_guidance: buildGuidanceForJob(job),
      },
    };
  }
  if (!isNonEmptyString(note)) {
    throw new InputError('--close-open requires --note <reason>');
  }
  const unlock = acquireLock(jobDir);
  try {
    const receipt = writeTerminalReceipt(jobDir, job, closeOpen, note);
    return {
      code: 0,
      body: { ok: true, receipt, continuation_guidance: buildGuidanceForJob(job) },
    };
  } finally {
    unlock();
  }
}
