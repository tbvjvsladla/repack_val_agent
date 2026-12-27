import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';

import { isRecord, isUuid } from '../adapters/common.ts';
import { isProviderKind } from '../adapters/registry.ts';
import { cancelJob, normalizeRequest, OPEN_STATES, resumeJob, runJob } from './executor.ts';
import type { ExecutorCommandResult } from './executor.ts';
import { verifyBoundaryWorkspace } from './git_boundary.ts';
import { isMissingFile, publishSshJson, readSshJson, syncDirectory } from './ssh_files.ts';
import {
  decodeSshLookupReply,
  SSH_CANCEL_SCHEMA,
  SSH_EVIDENCE_FILES,
  SSH_LOOKUP_SCHEMA,
  SSH_RESUME_SCHEMA,
  SSH_SUBMIT_SCHEMA,
} from './ssh_lookup.ts';
import type { LookupArtifactStatus, LookupEvidence, SshCancelReply } from './ssh_lookup.ts';
import { InputError } from './types.ts';
import type { AppliedWorkerProfile, ProviderKind } from './types.ts';

const ACCEPTANCE_WAIT_MS = 8_000;
const ARTIFACT_LIMIT = 256 * 1024;

interface ReceiverConfig {
  readonly workerId: string;
  readonly jobRoot: string;
  readonly workspace: string;
  readonly provider: ProviderKind;
  readonly executable: string;
}

function readReceiverConfig(configPath: string, forExecution = false): ReceiverConfig {
  const config = readSshJson(configPath)['ssh_receiver'];
  if (!isRecord(config)) throw new InputError('worker config requires ssh_receiver');
  const { worker_id, job_root, workspace, provider, executable } = config;
  if (typeof worker_id !== 'string' || worker_id.trim() === '' ||
      typeof job_root !== 'string' || !path.isAbsolute(job_root) ||
      typeof workspace !== 'string' || !path.isAbsolute(workspace) ||
      !isProviderKind(provider) || typeof executable !== 'string' || !path.isAbsolute(executable)) {
    throw new InputError('ssh_receiver requires worker_id, absolute job_root, workspace and executable, and a known provider');
  }
  const jobRoot = fs.realpathSync(job_root);
  if (!fs.statSync(jobRoot).isDirectory()) throw new InputError('ssh_receiver.job_root is not a directory');
  return { workerId: worker_id, jobRoot, workspace: forExecution ? fs.realpathSync(workspace) : path.resolve(workspace),
    provider, executable: path.resolve(executable) };
}

function jobDirectory(receiver: ReceiverConfig, jobId: string): string {
  if (!isUuid(jobId)) throw new InputError('invalid SSH job ID');
  return path.join(receiver.jobRoot, jobId);
}

function reservation(receiver: ReceiverConfig, jobId: string): Record<string, string> {
  return { worker_id: receiver.workerId, job_id: jobId, job_root: receiver.jobRoot,
    workspace: receiver.workspace, provider: receiver.provider, executable: receiver.executable };
}

function verifyReservation(receiver: ReceiverConfig, jobId: string, jobDir: string): void {
  const saved = readSshJson(path.join(jobDir, 'reservation.json'));
  const expected = reservation(receiver, jobId);
  if (Object.entries(expected).some(([key, value]) => saved[key] !== value)) {
    throw new InputError('SSH receiver profile differs from the original reservation');
  }
}

function readOptionalRecord(filePath: string): Record<string, unknown> | undefined {
  const entry = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (entry === undefined) return undefined;
  if (!entry.isFile()) throw new Error(`invalid SSH job record: ${path.basename(filePath)}`);
  return readSshJson(filePath);
}

function parseAppliedWorkerProfile(value: unknown, receiver: ReceiverConfig): AppliedWorkerProfile | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isRecord(value)) {
    throw new InputError('SSH worker_profile must be a JSON object or null');
  }
  const { name, config_path, workspace, provider: profileProvider, model, effort, settings } = value;
  if (typeof name !== 'string' || name.trim() === '') {
    throw new InputError('SSH worker_profile.name must be a non-empty string');
  }
  if (name !== receiver.workerId) {
    throw new InputError(`SSH worker_profile.name (${name}) does not match receiver worker_id (${receiver.workerId})`);
  }
  if (typeof config_path !== 'string' || config_path.trim() === '') {
    throw new InputError('SSH worker_profile.config_path must be a non-empty string');
  }
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) {
    throw new InputError('SSH worker_profile.workspace must be an absolute path');
  }
  let resolvedWorkspace = path.resolve(workspace);
  try {
    resolvedWorkspace = fs.realpathSync(workspace);
  } catch {
    // Compare lexical path when realpath is unavailable.
  }
  if (resolvedWorkspace !== receiver.workspace) {
    throw new InputError('SSH worker_profile.workspace does not match receiver workspace');
  }
  if (!isProviderKind(profileProvider)) {
    throw new InputError('SSH worker_profile.provider is invalid');
  }
  if (receiver.provider !== profileProvider) {
    throw new InputError('SSH worker_profile.provider does not match receiver provider');
  }
  if (model !== null && (typeof model !== 'string' || model.trim() === '')) {
    throw new InputError('SSH worker_profile.model must be a non-empty string or null');
  }
  if (effort !== null && (typeof effort !== 'string' || effort.trim() === '')) {
    throw new InputError('SSH worker_profile.effort must be a non-empty string or null');
  }
  if (settings !== null && (typeof settings !== 'string' || settings.trim() === '')) {
    throw new InputError('SSH worker_profile.settings must be a non-empty string or null');
  }
  return {
    name,
    config_path,
    workspace: resolvedWorkspace,
    provider: profileProvider,
    model,
    effort,
    settings,
  };
}

const RESUME_LOCK_FILE = 'resume-in-progress.lock';

function acquireResumeInProgressLock(jobDir: string): void {
  const lockPath = path.join(jobDir, RESUME_LOCK_FILE);
  const payload = `${JSON.stringify({ pid: process.pid, created_utc: new Date().toISOString() })}\n`;
  try {
    fs.writeFileSync(lockPath, payload, { flag: 'wx', mode: 0o600, flush: true });
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new InputError('SSH resume already in progress');
    }
    throw error;
  }
}

function releaseResumeInProgressLock(jobDir: string): void {
  try {
    fs.unlinkSync(path.join(jobDir, RESUME_LOCK_FILE));
  } catch (error: unknown) {
    if (!isMissingFile(error)) {
      throw error;
    }
  }
}

function validateStagedSubmissionRequest(
  request: Readonly<Record<string, unknown>>,
  workspace: string,
  prompt: string,
  workerProfile: AppliedWorkerProfile | null,
): void {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wac-ssh-validate-'));
  try {
    const stagePrompt = path.join(stageDir, 'prompt.txt');
    const stageRequest = path.join(stageDir, 'request.json');
    fs.writeFileSync(stagePrompt, prompt, { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(stageRequest, `${JSON.stringify({ ...request, workspace, prompt_file: stagePrompt })}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    normalizeRequest(stageRequest, workerProfile);
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

function readableArtifact(filePath: string): { status: LookupArtifactStatus; contents?: string } {
  try {
    const info = fs.lstatSync(filePath);
    if (!info.isFile()) return { status: 'unreadable' };
    if (info.size > ARTIFACT_LIMIT) return { status: 'too_large' };
    return { status: 'available', contents: fs.readFileSync(filePath, 'utf8') };
  } catch (error: unknown) {
    if (!(error instanceof Error) || !('code' in error)) throw error;
    return { status: isMissingFile(error) ? 'missing' : 'unreadable' };
  }
}

function latestEvidence(jobDir: string): LookupEvidence | undefined {
  const attemptsDir = path.join(jobDir, 'executor', 'attempts');
  let entries: fs.Dirent[];
  try {
    if (!fs.lstatSync(attemptsDir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
    entries = fs.readdirSync(attemptsDir, { withFileTypes: true });
  } catch (error: unknown) {
    if (!(error instanceof Error) || !('code' in error)) throw error;
    return undefined;
  }
  const attempts = entries
    .filter((entry) => entry.isDirectory() && /^attempt-\d{4,}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((first, second) => first.length - second.length || first.localeCompare(second));
  const attempt = attempts.at(-1);
  if (attempt === undefined) return undefined;
  const attemptDir = path.join(attemptsDir, attempt);
  const artifactStatus: Record<string, LookupArtifactStatus> = {};
  const contents: Record<string, string> = {};
  for (const [name, filename] of Object.entries(SSH_EVIDENCE_FILES)) {
    const artifact = readableArtifact(path.join(attemptDir, filename));
    artifactStatus[name] = artifact.status;
    if (artifact.contents !== undefined) contents[name] = artifact.contents;
  }
  return { attempt, ...contents, artifact_status: artifactStatus };
}

function readWorkerJob(receiver: ReceiverConfig, jobId: string): Record<string, unknown> {
  const jobDir = jobDirectory(receiver, jobId);
  const header = { schema: SSH_LOOKUP_SCHEMA, worker_id: receiver.workerId, job_id: jobId };
  const info = fs.lstatSync(jobDir, { throwIfNoEntry: false });
  if (info === undefined) return { ...header, status: 'missing' };
  if (!info.isDirectory()) throw new InputError('invalid SSH job record directory');

  const acceptance = readOptionalRecord(path.join(jobDir, 'accepted.json'));
  if (acceptance === undefined) return { ...header, status: 'missing' };
  if (acceptance['worker_id'] !== receiver.workerId || acceptance['job_id'] !== jobId) {
    throw new Error('stored SSH acceptance is bound to a different worker or job');
  }

  const result = readOptionalRecord(path.join(jobDir, 'result.json'));
  if (result !== undefined) {
    const reply = { ...header, status: 'finished', result, evidence: latestEvidence(jobDir) };
    decodeSshLookupReply(JSON.stringify(reply), receiver.workerId, jobId);
    return reply;
  }
  const running = readOptionalRecord(path.join(jobDir, 'started.json'));
  return { ...header, status: running === undefined ? 'accepted' : 'running' };
}

/** Returns the worker's current durable state without writes or launching execution. */
export function lookupWorkerSshJob(configPath: string, jobId: string): Record<string, unknown> {
  return readWorkerJob(readReceiverConfig(configPath), jobId);
}

/** Reserves a received job once and waits for its detached runner to commit acceptance. */
export async function receiveWorkerSshJob(configPath: string, cliPath: string, jobId: string): Promise<Record<string, unknown>> {
  const receiver = readReceiverConfig(configPath, true);
  const jobDir = jobDirectory(receiver, jobId);
  let message: unknown;
  try {
    message = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new InputError(`cannot read SSH job submission: ${detail}`);
  }
  if (!isRecord(message) || message['schema'] !== SSH_SUBMIT_SCHEMA ||
      message['worker_id'] !== receiver.workerId || message['job_id'] !== jobId ||
      !isRecord(message['request']) || typeof message['prompt'] !== 'string') {
    throw new InputError('invalid SSH submission schema, identity, request or prompt');
  }
  const request = message['request'];
  const provider = request['provider'];
  const requestWorkspace = request['workspace'];
  if (typeof requestWorkspace !== 'string' || !path.isAbsolute(requestWorkspace) ||
      !isRecord(provider) ||
      provider['kind'] !== receiver.provider || provider['executable'] !== receiver.executable) {
    throw new InputError('SSH request workspace and provider must match the worker profile');
  }
  let workspace: string;
  try {
    workspace = fs.realpathSync(requestWorkspace);
  } catch (error: unknown) {
    if (isMissingFile(error)) throw new InputError('SSH request workspace does not exist');
    if (error instanceof Error && 'code' in error && error.code === 'ENOTDIR') {
      throw new InputError('SSH request workspace has a non-directory path component');
    }
    throw error;
  }
  if (workspace !== receiver.workspace) throw new InputError('SSH request workspace does not match the worker profile');
  const workerProfile = parseAppliedWorkerProfile(message['worker_profile'], receiver);
  if (Object.hasOwn(request, 'write_boundary')) verifyBoundaryWorkspace(workspace, jobDir);
  // B5: Validate request & {settings} expansion fail-closed before creating or reserving jobDir.
  validateStagedSubmissionRequest(request, workspace, message['prompt'], workerProfile);

  try {
    fs.mkdirSync(jobDir, { mode: 0o700 });
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new InputError('SSH job ID already reserved; use ssh-worker-lookup');
    }
    throw error;
  }
  const promptFile = path.join(jobDir, 'prompt.txt');
  const requestFile = path.join(jobDir, 'request.json');
  publishSshJson(path.join(jobDir, 'reservation.json'), reservation(receiver, jobId));
  if (workerProfile !== null) {
    publishSshJson(path.join(jobDir, 'worker_profile.json'), workerProfile);
  }
  fs.writeFileSync(promptFile, message['prompt'], { flag: 'wx', mode: 0o600, flush: true });
  publishSshJson(requestFile, { ...request, workspace, prompt_file: promptFile });
  normalizeRequest(requestFile, workerProfile);
  syncDirectory(receiver.jobRoot);

  const log = fs.openSync(path.join(jobDir, 'runner.log'), 'wx', 0o600);
  try {
    verifyReservation(readReceiverConfig(configPath, true), jobId, jobDir);
    const runner = spawn(process.execPath, [cliPath, 'ssh-worker-run', jobId, '--config', configPath], {
      detached: true,
      stdio: ['ignore', log, log],
    });
    await once(runner, 'spawn');
    runner.unref();
  } finally {
    fs.closeSync(log);
  }

  const deadline = performance.now() + ACCEPTANCE_WAIT_MS;
  const acceptancePath = path.join(jobDir, 'accepted.json');
  while (performance.now() < deadline) {
    if (readOptionalRecord(acceptancePath) !== undefined) {
      syncDirectory(jobDir);
      return readWorkerJob(receiver, jobId);
    }
    await wait(25);
  }
  throw new Error('SSH runner did not confirm durable acceptance within the response budget');
}

/** Runs one reserved job in a process detached from the SSH transport. */
export async function runWorkerSshJob(configPath: string, jobId: string): Promise<void> {
  const receiver = readReceiverConfig(configPath, true);
  const jobDir = jobDirectory(receiver, jobId);
  if (!fs.lstatSync(jobDir, { throwIfNoEntry: false })?.isDirectory()) throw new InputError('SSH job was not reserved');
  verifyReservation(receiver, jobId, jobDir);
  const workerProfile = parseAppliedWorkerProfile(
    readOptionalRecord(path.join(jobDir, 'worker_profile.json')),
    receiver,
  );
  const requestFile = path.join(jobDir, 'request.json');
  const request = normalizeRequest(requestFile, workerProfile).request;
  if (request.workspace !== receiver.workspace || request.provider.kind !== receiver.provider ||
      request.provider.executable !== receiver.executable || request.prompt_file !== path.join(jobDir, 'prompt.txt')) {
    throw new InputError('reserved SSH request does not match the worker profile');
  }
  if (request.write_boundary !== undefined) verifyBoundaryWorkspace(receiver.workspace, jobDir);
  fs.mkdirSync(path.join(jobDir, 'execution'), { mode: 0o700 });
  publishSshJson(path.join(jobDir, 'accepted.json'), {
    worker_id: receiver.workerId,
    job_id: jobId,
    accepted_utc: new Date().toISOString(),
  });
  publishSshJson(path.join(jobDir, 'started.json'), { started_utc: new Date().toISOString() });
  let result: ExecutorCommandResult;
  try {
    result = await runJob(path.join(jobDir, 'executor'), requestFile, {
      captureFinalText: true,
      ...(workerProfile !== null ? { workerProfile } : {}),
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    result = { code: error instanceof InputError ? 2 : 1, body: { ok: false, error: message } };
  }
  publishSshJson(path.join(jobDir, 'result.json'), result);
}

/** Validates and accepts one remote SSH resume turn, spawning a detached resume runner. */
export async function receiveWorkerSshResume(
  configPath: string,
  cliPath: string,
  jobId: string,
): Promise<Record<string, unknown>> {
  const receiver = readReceiverConfig(configPath, true);
  const jobDir = jobDirectory(receiver, jobId);
  if (!fs.lstatSync(jobDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new InputError('SSH job was not reserved');
  }
  verifyReservation(receiver, jobId, jobDir);

  // B4: Acquire exclusive resume lock BEFORE reading state or computing turn tag.
  acquireResumeInProgressLock(jobDir);
  let handedOffToRunner = false;
  try {
    let message: unknown;
    try {
      message = JSON.parse(fs.readFileSync(0, 'utf8'));
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new InputError(`cannot read SSH resume payload: ${detail}`);
    }
    if (
      !isRecord(message) ||
      message['schema'] !== SSH_RESUME_SCHEMA ||
      message['worker_id'] !== receiver.workerId ||
      message['job_id'] !== jobId
    ) {
      throw new InputError('invalid SSH resume schema or identity');
    }
    const resumeTurn = message['resume_turn'];
    if (typeof resumeTurn !== 'number' || !Number.isInteger(resumeTurn) || resumeTurn < 1) {
      throw new InputError('SSH resume_turn must be a positive integer');
    }
    const rawAnswer = message['answer'];
    if (rawAnswer !== undefined && rawAnswer !== null && !isRecord(rawAnswer)) {
      throw new InputError('SSH resume answer must be a JSON object or null');
    }
    const rawBudgetOverride = message['budget_override'];
    if (
      rawBudgetOverride !== undefined &&
      rawBudgetOverride !== null &&
      !isRecord(rawBudgetOverride) &&
      (typeof rawBudgetOverride !== 'string' || rawBudgetOverride.trim() === '')
    ) {
      throw new InputError('SSH resume budget_override must be a JSON object, non-empty string, or null');
    }

    const incomingProfile = parseAppliedWorkerProfile(message['worker_profile'], receiver);
    const savedProfile = parseAppliedWorkerProfile(
      readOptionalRecord(path.join(jobDir, 'worker_profile.json')),
      receiver,
    );
    if (savedProfile !== null && incomingProfile !== null && incomingProfile.name !== savedProfile.name) {
      throw new InputError('SSH resume worker_profile does not match original submission profile');
    }
    const effectiveProfile = incomingProfile ?? savedProfile;

    const executorDir = path.join(jobDir, 'executor');
    const executorJob = readOptionalRecord(path.join(executorDir, 'job.json'));
    if (executorJob === undefined) {
      throw new InputError('SSH executor job.json not found');
    }
    if (fs.existsSync(path.join(executorDir, 'receipt.json'))) {
      throw new InputError('SSH job already has a terminal receipt and cannot be resumed');
    }
    if (fs.existsSync(path.join(executorDir, '.lock'))) {
      throw new InputError('SSH job executor is currently locked/running');
    }
    const jobState = executorJob['state'];
    if (typeof jobState !== 'string' || !OPEN_STATES.has(jobState)) {
      throw new InputError(`SSH job state "${String(jobState)}" is not a resumable open checkpoint`);
    }

    const turnTag = String(resumeTurn).padStart(4, '0');
    const resumeRecordPath = path.join(jobDir, `resume-${turnTag}.json`);
    if (fs.existsSync(resumeRecordPath)) {
      throw new InputError(`SSH resume turn ${turnTag} was already reserved`);
    }

    let answerPath: string | null = null;
    if (rawAnswer !== undefined && rawAnswer !== null) {
      answerPath = path.join(jobDir, `resume-${turnTag}-answer.json`);
      publishSshJson(answerPath, rawAnswer);
    }

    publishSshJson(resumeRecordPath, {
      resume_turn: resumeTurn,
      answer_file: answerPath,
      budget_override: rawBudgetOverride ?? null,
      worker_profile: effectiveProfile,
      requested_utc: new Date().toISOString(),
    });

    const log = fs.openSync(path.join(jobDir, `resume-${turnTag}.log`), 'wx', 0o600);
    try {
      verifyReservation(readReceiverConfig(configPath, true), jobId, jobDir);
      const runner = spawn(
        process.execPath,
        [cliPath, 'ssh-worker-run-resume', jobId, '--config', configPath, '--turn', turnTag],
        {
          detached: true,
          stdio: ['ignore', log, log],
        },
      );
      await once(runner, 'spawn');
      runner.unref();
      handedOffToRunner = true;
    } finally {
      fs.closeSync(log);
    }

    const deadline = performance.now() + ACCEPTANCE_WAIT_MS;
    const acceptancePath = path.join(jobDir, `resume-${turnTag}-accepted.json`);
    const rejectionPath = path.join(jobDir, `resume-${turnTag}-rejected.json`);
    while (performance.now() < deadline) {
      const rejected = readOptionalRecord(rejectionPath);
      if (rejected !== undefined) {
        const detail = typeof rejected['error'] === 'string' && rejected['error'] !== ''
          ? rejected['error']
          : 'SSH resume pre-validation failed';
        throw new InputError(detail);
      }
      if (readOptionalRecord(acceptancePath) !== undefined) {
        syncDirectory(jobDir);
        return readWorkerJob(receiver, jobId);
      }
      await wait(25);
    }
    throw new Error('SSH resume runner did not confirm durable acceptance within the response budget');
  } finally {
    if (!handedOffToRunner) {
      releaseResumeInProgressLock(jobDir);
    }
  }
}

/** Runs one reserved SSH resume turn in a detached process and publishes the new result.json. */
export async function runWorkerSshResume(configPath: string, jobId: string, turnTag: string): Promise<void> {
  const receiver = readReceiverConfig(configPath, true);
  const jobDir = jobDirectory(receiver, jobId);
  if (!/^\d{4,}$/.test(turnTag)) {
    throw new InputError('invalid SSH resume turn tag');
  }
  const rejectedPath = path.join(jobDir, `resume-${turnTag}-rejected.json`);
  let accepted = false;
  try {
    try {
      if (!fs.lstatSync(jobDir, { throwIfNoEntry: false })?.isDirectory()) {
        throw new InputError('SSH job was not reserved');
      }
      verifyReservation(receiver, jobId, jobDir);

      const resumeRecordPath = path.join(jobDir, `resume-${turnTag}.json`);
      const resumeRecord = readSshJson(resumeRecordPath);
      const resumeTurn = resumeRecord['resume_turn'];
      if (typeof resumeTurn !== 'number' || !Number.isInteger(resumeTurn) || resumeTurn < 1) {
        throw new InputError('invalid SSH resume record');
      }

      const workerProfile = parseAppliedWorkerProfile(
        resumeRecord['worker_profile'] ?? readOptionalRecord(path.join(jobDir, 'worker_profile.json')),
        receiver,
      );
      const requestFile = path.join(jobDir, 'request.json');
      const request = normalizeRequest(requestFile, workerProfile).request;
      if (
        request.workspace !== receiver.workspace ||
        request.provider.kind !== receiver.provider ||
        request.provider.executable !== receiver.executable ||
        request.prompt_file !== path.join(jobDir, 'prompt.txt')
      ) {
        throw new InputError('reserved SSH request does not match the worker profile');
      }
      if (request.write_boundary !== undefined) {
        verifyBoundaryWorkspace(receiver.workspace, jobDir);
      }

      const executorDir = path.join(jobDir, 'executor');
      const executorJob = readOptionalRecord(path.join(executorDir, 'job.json'));
      if (executorJob === undefined) {
        throw new InputError('SSH executor job.json not found');
      }
      if (fs.existsSync(path.join(executorDir, 'receipt.json'))) {
        throw new InputError('SSH job already has a terminal receipt and cannot be resumed');
      }
      if (fs.existsSync(path.join(executorDir, '.lock'))) {
        throw new InputError('SSH job executor is currently locked/running');
      }
      const jobState = executorJob['state'];
      if (typeof jobState !== 'string' || !OPEN_STATES.has(jobState)) {
        throw new InputError(`SSH job state "${String(jobState)}" is not a resumable open checkpoint`);
      }

      // All pre-checks passed: archive previous open-checkpoint result.json and commit acceptance.
      const priorResultPath = path.join(jobDir, 'result.json');
      if (fs.existsSync(priorResultPath)) {
        fs.renameSync(priorResultPath, path.join(jobDir, `result-prev-${turnTag}.json`));
        syncDirectory(jobDir);
      }

      publishSshJson(path.join(jobDir, `resume-${turnTag}-accepted.json`), {
        worker_id: receiver.workerId,
        job_id: jobId,
        resume_turn: resumeTurn,
        accepted_utc: new Date().toISOString(),
      });
      accepted = true;
      publishSshJson(path.join(jobDir, 'started.json'), {
        started_utc: new Date().toISOString(),
        resume_turn: resumeTurn,
      });

      const answerFile = typeof resumeRecord['answer_file'] === 'string' ? resumeRecord['answer_file'] : null;
      const rawOverride = resumeRecord['budget_override'];
      let budgetOverrideInput: string | null = null;
      if (typeof rawOverride === 'string' && rawOverride.trim() !== '') {
        budgetOverrideInput = rawOverride;
      } else if (isRecord(rawOverride)) {
        budgetOverrideInput = JSON.stringify(rawOverride);
      }

      let result: ExecutorCommandResult;
      try {
        result = await resumeJob(
          executorDir,
          requestFile,
          answerFile,
          budgetOverrideInput,
          {
            captureFinalText: true,
            ...(workerProfile !== null ? { workerProfile } : {}),
          },
        );
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        result = { code: error instanceof InputError ? 2 : 1, body: { ok: false, error: message } };
      }
      publishSshJson(path.join(jobDir, 'result.json'), result);
    } catch (error: unknown) {
      if (!accepted) {
        const message = error instanceof Error ? error.message : String(error);
        releaseResumeInProgressLock(jobDir);
        if (fs.lstatSync(jobDir, { throwIfNoEntry: false })?.isDirectory()) {
          publishSshJson(rejectedPath, {
            worker_id: receiver.workerId,
            job_id: jobId,
            turn_tag: turnTag,
            error: message,
            rejected_utc: new Date().toISOString(),
          });
        }
      }
      throw error;
    }
  } finally {
    releaseResumeInProgressLock(jobDir);
  }
}

/** Terminates a reserved remote SSH job's child process group and publishes a canceled result. */
export async function cancelWorkerSshJob(
  configPath: string,
  jobId: string,
  cliNote?: string | null,
): Promise<SshCancelReply> {
  const receiver = readReceiverConfig(configPath, true);
  const jobDir = jobDirectory(receiver, jobId);
  if (!fs.lstatSync(jobDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new InputError('SSH job was not reserved');
  }
  verifyReservation(receiver, jobId, jobDir);

  let effectiveNote: string | null = cliNote ?? null;
  if (!process.stdin.isTTY) {
    const stdinText = fs.readFileSync(0, 'utf8').trim();
    if (stdinText !== '') {
      let message: unknown;
      try {
        message = JSON.parse(stdinText);
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new InputError(`cannot read SSH cancel payload: ${detail}`);
      }
      if (
        !isRecord(message) ||
        message['schema'] !== SSH_CANCEL_SCHEMA ||
        message['worker_id'] !== receiver.workerId ||
        message['job_id'] !== jobId
      ) {
        throw new InputError('invalid SSH cancel schema or identity');
      }
      if (typeof message['note'] === 'string' && message['note'].trim() !== '') {
        effectiveNote = message['note'];
      }
    }
  }

  const executorDir = path.join(jobDir, 'executor');
  const executorJobPath = path.join(executorDir, 'job.json');
  const initDeadline = performance.now() + 1_500;
  while (!fs.existsSync(executorJobPath) && performance.now() < initDeadline) {
    await wait(25);
  }
  if (!fs.existsSync(executorJobPath)) {
    throw new InputError(`executor job.json not found for SSH job ${jobId}`);
  }

  const cancelRes = await cancelJob(executorDir, effectiveNote);
  const rawPid = cancelRes.body['pid'];
  const pid = typeof rawPid === 'number' && Number.isInteger(rawPid) ? rawPid : null;

  // B2: Propagate already-terminal refusal without overwriting terminal result.json.
  if (cancelRes.code === 3) {
    const terminalState = typeof cancelRes.body['state'] === 'string' ? cancelRes.body['state'] : 'unknown';
    const reason = typeof cancelRes.body['reason'] === 'string'
      ? cancelRes.body['reason']
      : 'cannot cancel an already-terminal job';
    return {
      ok: false,
      schema: SSH_CANCEL_SCHEMA,
      worker_id: receiver.workerId,
      job_id: jobId,
      status: 'already_terminal',
      state: terminalState,
      reason,
      pid,
      terminated: false,
      alive: cancelRes.body['alive'] === true,
      group_alive: cancelRes.body['group_alive'] === true,
    };
  }

  const resultPath = path.join(jobDir, 'result.json');
  let existingResult = readOptionalRecord(resultPath);
  if (existingResult === undefined) {
    const resultDeadline = performance.now() + 500;
    while (existingResult === undefined && performance.now() < resultDeadline) {
      await wait(25);
      existingResult = readOptionalRecord(resultPath);
    }
  }

  const alreadyCanceledResult =
    existingResult !== undefined &&
    isRecord(existingResult['body']) &&
    existingResult['body']['state'] === 'canceled';

  if (!alreadyCanceledResult) {
    if (existingResult !== undefined) {
      const existingBody = existingResult['body'];
      const isOpenCheckpoint =
        existingResult['code'] === 75 || (isRecord(existingBody) && existingBody['open'] === true);
      if (isOpenCheckpoint) {
        const archivePath = path.join(jobDir, 'result-prev-cancel.json');
        if (!fs.existsSync(archivePath)) {
          try {
            fs.renameSync(resultPath, archivePath);
            syncDirectory(jobDir);
          } catch (error: unknown) {
            if (!isMissingFile(error)) {
              throw error;
            }
          }
        }
      }
    }
    publishSshJson(resultPath, {
      code: 1,
      body: {
        ok: false,
        state: 'canceled',
        receipt: cancelRes.body['receipt'] ?? null,
      },
    });
  }

  return {
    ok: true,
    schema: SSH_CANCEL_SCHEMA,
    worker_id: receiver.workerId,
    job_id: jobId,
    status: 'canceled',
    pid,
    terminated: cancelRes.body['terminated'] === true,
    alive: cancelRes.body['alive'] === true,
    group_alive: cancelRes.body['group_alive'] === true,
  };
}
