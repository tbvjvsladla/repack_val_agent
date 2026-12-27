import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';

import { isRecord, isUuid } from '../adapters/common.ts';
import { isProviderKind } from '../adapters/registry.ts';
import { hasExecutionProfileFields, resolveExecutionProfile, toAppliedWorkerProfile } from './config.ts';
import { parseBudgetOverride } from './executor.ts';
import { publishSshJson, readSshJson, syncDirectory } from './ssh_files.ts';
import {
  decodeSshCancelReply,
  decodeSshLookupReply,
  SSH_CANCEL_SCHEMA,
  SSH_RESUME_SCHEMA,
  SSH_SUBMIT_SCHEMA,
  SshLookupReplyError,
} from './ssh_lookup.ts';
import type { SshCancelReply, SshLookupReply } from './ssh_lookup.ts';
import { InputError } from './types.ts';
import type { AppliedWorkerProfile } from './types.ts';

const INTENT_SCHEMA = 'worker-ssh-intent/1';
const SSH_CONNECT_SECONDS = 5;
const SSH_RESPONSE_MS = 10_000;
const SSH_RECOVERY_MS = 45_000;
const MAX_SSH_DIAGNOSTIC = 64 * 1024;

interface SshRoute {
  readonly alias: string;
  readonly node: string;
  readonly cli: string;
  readonly config: string;
}

interface Identity {
  readonly worker_id: string;
  readonly job_id: string;
}

/** Preserves the SSH failure reason and original job identity. */
export class SshJobError extends Error {
  readonly reason: string;
  readonly identity: Identity;

  constructor(reason: string, identity: Identity, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SshJobError';
    this.reason = reason;
    this.identity = identity;
  }
}

function readRoute(value: unknown): SshRoute {
  if (!isRecord(value)) throw new InputError('named worker requires an ssh profile');
  const { alias, node, cli, config } = value;
  if (typeof alias !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(alias)) {
    throw new InputError('ssh.alias must name an existing OpenSSH host alias');
  }
  if (typeof node !== 'string' || !path.posix.isAbsolute(node) ||
      typeof cli !== 'string' || !path.posix.isAbsolute(cli) ||
      typeof config !== 'string' || !path.posix.isAbsolute(config)) {
    throw new InputError('ssh.node, ssh.cli and ssh.config must be absolute worker paths');
  }
  return { alias, node, cli, config };
}

function registeredRoute(configPath: string, worker: string): SshRoute {
  const profiles = readSshJson(configPath)['workers'];
  if (!isRecord(profiles) || !Object.hasOwn(profiles, worker)) throw new InputError(`unknown SSH worker: ${worker}`);
  const profile = profiles[worker];
  if (!isRecord(profile)) throw new InputError(`invalid SSH profile for worker: ${worker}`);
  return readRoute(profile['ssh']);
}

function quoteSshArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function readDiagnostic(filePath: string): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const bytes = Buffer.alloc(MAX_SSH_DIAGNOSTIC);
    const length = fs.readSync(fd, bytes);
    const detail = bytes.toString('utf8', 0, length).trim();
    return fs.fstatSync(fd).size > length ? `${detail} [truncated]` : detail;
  } finally {
    fs.closeSync(fd);
  }
}

async function spawnCapturedSsh(args: string[], stdin: string, deadline: number, identity: Identity, stdout: string): Promise<void> {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw new SshJobError('budget_exhausted', identity, 'SSH job time budget exhausted');
  const timeout = AbortSignal.timeout(Math.min(SSH_RESPONSE_MS, remaining));
  const stdoutFd = fs.openSync(stdout, 'wx', 0o600);
  let child;
  try {
    child = spawn('ssh', args, { stdio: ['pipe', stdoutFd, 'pipe'], signal: timeout, killSignal: 'SIGKILL' });
  } finally {
    fs.closeSync(stdoutFd);
  }
  const diagnostics = Buffer.alloc(MAX_SSH_DIAGNOSTIC);
  let stored = 0;
  let truncated = false;
  child.stderr.on('data', (chunk: Buffer) => {
    const copied = chunk.copy(diagnostics, stored);
    stored += copied;
    if (copied < chunk.length) truncated = true;
  });
  let transportError: Error | undefined;
  child.on('error', (error: Error) => { transportError = error; });
  let inputError: Error | undefined;
  child.stdin.on('error', (error: Error) => { inputError = error; });
  const closePipes = (): void => {
    child.stdin.destroy();
    child.stderr.destroy();
  };
  timeout.addEventListener('abort', closePipes, { once: true });
  let exit: { code: number | null; signal: NodeJS.Signals | null };
  try {
    exit = await new Promise((resolve) => {
      child.once('close', (code, signal) => { resolve({ code, signal }); });
      child.stdin.end(stdin);
    });
  } finally {
    timeout.removeEventListener('abort', closePipes);
  }
  if (timeout.aborted) throw new SshJobError('transport_timeout', identity, 'SSH job response deadline expired', { cause: transportError });
  if (transportError !== undefined) {
    throw new SshJobError('transport_failed', identity, transportError.message, { cause: transportError });
  }
  const { code, signal } = exit;
  if (code === 0) {
    if (inputError !== undefined) throw new SshJobError('transport_failed', identity, inputError.message, { cause: inputError });
    return;
  }
  let reason = 'remote_failed';
  if (code === null || code === 255) reason = 'transport_failed';
  if (code === 2) reason = 'remote_input_error';
  const errorText = diagnostics.toString('utf8', 0, stored).trim();
  const stderr = truncated ? `${errorText} [truncated]` : errorText;
  const first = reason === 'transport_failed' ? stderr : readDiagnostic(stdout);
  const detail = first || (reason === 'transport_failed' ? readDiagnostic(stdout) : stderr) || `SSH exited with ${code ?? signal}`;
  throw new SshJobError(reason, identity, detail);
}

async function sshCommandStdout(
  route: SshRoute,
  identity: Identity,
  command: 'ssh-worker-submit' | 'ssh-worker-lookup' | 'ssh-worker-resume' | 'ssh-worker-cancel',
  stdin: string,
  deadline: number,
): Promise<string> {
  const remote = [route.node, route.cli, command, identity.job_id, '--config', route.config]
    .map((argument) => quoteSshArgument(argument)).join(' ');
  const args = ['-T', '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${SSH_CONNECT_SECONDS}`, '--', route.alias, remote];
  const capture = fs.mkdtempSync(path.join(os.tmpdir(), 'wac-ssh-'));
  const stdout = path.join(capture, 'stdout');
  try {
    await spawnCapturedSsh(args, stdin, deadline, identity, stdout);
    return fs.readFileSync(stdout, 'utf8');
  } finally {
    fs.rmSync(capture, { recursive: true, force: true });
  }
}

async function sshReply(
  route: SshRoute,
  identity: Identity,
  command: 'ssh-worker-submit' | 'ssh-worker-lookup' | 'ssh-worker-resume',
  stdin: string,
  deadline: number,
): Promise<SshLookupReply> {
  try {
    const rawStdout = await sshCommandStdout(route, identity, command, stdin, deadline);
    return decodeSshLookupReply(rawStdout, identity.worker_id, identity.job_id);
  } catch (error: unknown) {
    if (!(error instanceof SshLookupReplyError)) throw error;
    throw new SshJobError(error.reason, identity, error.message, { cause: error });
  }
}

function resolveOptionalSshWorkerProfile(
  configPath: string,
  worker: string,
  request: Readonly<Record<string, unknown>>,
): AppliedWorkerProfile | null {
  if (!hasExecutionProfileFields(configPath, worker)) {
    return null;
  }
  const applied = toAppliedWorkerProfile(resolveExecutionProfile(configPath, worker));
  const rawProvider = request['provider'];
  if (isRecord(rawProvider) && isProviderKind(rawProvider['kind']) && rawProvider['kind'] !== applied.provider) {
    throw new InputError(
      `worker profile "${worker}" provider (${applied.provider}) does not match request provider (${rawProvider['kind']})`,
    );
  }
  const rawWorkspace = request['workspace'];
  if (typeof rawWorkspace === 'string' && path.isAbsolute(rawWorkspace)) {
    let requestWs = path.resolve(rawWorkspace);
    try {
      if (fs.statSync(requestWs).isDirectory()) {
        requestWs = fs.realpathSync(requestWs);
      }
    } catch {
      // Keep lexical resolution for remote worker paths that do not exist locally.
    }
    if (requestWs !== applied.workspace) {
      throw new InputError(
        `worker profile "${worker}" workspace (${applied.workspace}) does not match request workspace (${requestWs})`,
      );
    }
  }
  return applied;
}

function loadValidatedIntent(intentDir: string, configPath: string): {
  readonly intent: Record<string, unknown>;
  readonly worker: string;
  readonly identity: Identity;
  readonly route: SshRoute;
} {
  const intent = readSshJson(path.join(intentDir, 'intent.json'));
  const { schema, worker_id, job_id } = intent;
  if (schema !== INTENT_SCHEMA || typeof worker_id !== 'string' || !isUuid(job_id)) {
    throw new InputError('invalid SSH job intent');
  }
  const worker = typeof intent['worker'] === 'string' && intent['worker'].trim() !== '' ? intent['worker'] : worker_id;
  const identity = { worker_id, job_id };
  let original: SshRoute;
  let route: SshRoute;
  try {
    original = readRoute(intent['route']);
    route = registeredRoute(configPath, worker_id);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new SshJobError('invalid_route', identity, detail, { cause: error });
  }
  if (route.alias !== original.alias || route.node !== original.node || route.cli !== original.cli || route.config !== original.config) {
    throw new SshJobError('route_mismatch', identity, 'registered SSH route differs from the original submission');
  }
  return { intent, worker, identity, route };
}

function nextLocalResumeTurn(intentDir: string): number {
  let maxTurn = 0;
  for (const entry of fs.readdirSync(intentDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const match = /^resume-(\d{4,})\.json$/.exec(entry.name);
    if (match !== null) {
      const turn = Number(match[1]);
      if (Number.isInteger(turn) && turn > maxTurn) {
        maxTurn = turn;
      }
    }
  }
  return maxTurn + 1;
}

function recordObservation(intentDir: string, reply: SshLookupReply): void {
  publishSshJson(path.join(intentDir, `observation-${randomUUID()}.json`), reply);
}

/** Records the exact initial request and identity before attempting a single SSH submission. */
export async function submitSshJob(intentDir: string, configPath: string, worker: string, requestFile: string): Promise<SshLookupReply> {
  const deadline = performance.now() + SSH_RECOVERY_MS;
  const route = registeredRoute(configPath, worker);
  const request = readSshJson(requestFile);
  const workerProfile = resolveOptionalSshWorkerProfile(configPath, worker, request);
  const promptFile = request['prompt_file'];
  if (typeof promptFile !== 'string' || !path.isAbsolute(promptFile)) throw new InputError('prompt_file must be an absolute controller path');
  const prompt = fs.readFileSync(promptFile, 'utf8');
  const identity = { worker_id: worker, job_id: randomUUID() };
  const submission = {
    schema: SSH_SUBMIT_SCHEMA,
    ...identity,
    request,
    prompt,
    ...(workerProfile !== null ? { worker_profile: workerProfile } : {}),
  };
  const localDir = path.resolve(intentDir);
  try {
    fs.mkdirSync(localDir, { mode: 0o700 });
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new InputError('SSH intent directory already exists; use ssh-lookup for the original job');
    }
    throw error;
  }
  publishSshJson(path.join(localDir, 'intent.json'), {
    schema: INTENT_SCHEMA,
    worker,
    ...identity,
    worker_profile: workerProfile,
    route,
    submission,
  });
  syncDirectory(path.dirname(localDir));
  const reply = await sshReply(route, identity, 'ssh-worker-submit', `${JSON.stringify(submission)}\n`, deadline);
  if (reply.status === 'execution_unknown') {
    throw new SshJobError('malformed_reply', identity, 'SSH submission did not return a committed acceptance');
  }
  recordObservation(localDir, reply);
  return reply;
}

/** Reads the original registered job without resubmitting it or replacing prior observations. */
export async function lookupSshJob(intentDir: string, configPath: string): Promise<SshLookupReply> {
  const deadline = performance.now() + SSH_RECOVERY_MS;
  const { identity, route } = loadValidatedIntent(intentDir, configPath);
  const reply = await sshReply(route, identity, 'ssh-worker-lookup', '', deadline);
  recordObservation(intentDir, reply);
  return reply;
}

/** Resumes an open remote SSH job checkpoint on the same native session over SSH. */
export async function resumeSshJob(
  intentDirInput: string,
  configPath: string,
  answerFile: string | null,
  budgetOverrideInput: string | null,
  workerOverride?: string | null,
): Promise<SshLookupReply> {
  const deadline = performance.now() + SSH_RECOVERY_MS;
  const intentDir = path.resolve(intentDirInput);
  const { intent, worker, identity, route } = loadValidatedIntent(intentDir, configPath);
  if (workerOverride !== undefined && workerOverride !== null && workerOverride !== worker) {
    throw new InputError(
      `SSH resume worker mismatch: --worker "${workerOverride}" does not match original intent worker "${worker}"`,
    );
  }
  const answer = answerFile !== null ? readSshJson(answerFile) : null;
  const budgetOverride = budgetOverrideInput !== null ? parseBudgetOverride(budgetOverrideInput) : null;

  let workerProfile: unknown = intent['worker_profile'] ?? null;
  if (workerProfile === null && hasExecutionProfileFields(configPath, worker)) {
    workerProfile = toAppliedWorkerProfile(resolveExecutionProfile(configPath, worker));
  }

  const resumeTurn = nextLocalResumeTurn(intentDir);
  const payload = {
    schema: SSH_RESUME_SCHEMA,
    worker_id: identity.worker_id,
    job_id: identity.job_id,
    resume_turn: resumeTurn,
    answer,
    budget_override: budgetOverride,
    worker_profile: workerProfile,
  };
  publishSshJson(path.join(intentDir, `resume-${String(resumeTurn).padStart(4, '0')}.json`), payload);
  const reply = await sshReply(route, identity, 'ssh-worker-resume', `${JSON.stringify(payload)}\n`, deadline);
  if (reply.status === 'execution_unknown') {
    throw new SshJobError('malformed_reply', identity, 'SSH resume did not return a committed acceptance');
  }
  recordObservation(intentDir, reply);
  return reply;
}

/** Cancels a running remote SSH job over SSH and records the cancel reply in intentDir. */
export async function cancelSshJob(
  intentDirInput: string,
  configPath: string,
  note?: string | null,
): Promise<SshCancelReply> {
  const deadline = performance.now() + SSH_RECOVERY_MS;
  const intentDir = path.resolve(intentDirInput);
  const { identity, route } = loadValidatedIntent(intentDir, configPath);
  const payload = {
    schema: SSH_CANCEL_SCHEMA,
    worker_id: identity.worker_id,
    job_id: identity.job_id,
    note: note ?? null,
  };
  let reply: SshCancelReply;
  try {
    const rawStdout = await sshCommandStdout(route, identity, 'ssh-worker-cancel', `${JSON.stringify(payload)}\n`, deadline);
    reply = decodeSshCancelReply(rawStdout, identity.worker_id, identity.job_id);
  } catch (error: unknown) {
    if (!(error instanceof SshLookupReplyError)) throw error;
    throw new SshJobError(error.reason, identity, error.message, { cause: error });
  }
  publishSshJson(path.join(intentDir, `cancel-${randomUUID()}.json`), reply);
  return reply;
}
