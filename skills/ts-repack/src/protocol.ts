// The line protocol between the engine and a resident worker (references/engine.md sections 7.2 and 7.5).
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync, readFileSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  RunnerError,
  type Call,
  type CallResult,
  type Comparison,
  type CoverageGap,
  type Effect,
  type Execution,
  type Judged,
} from './lang/types.ts';
import type { Language, Observation, Target } from './schema.ts';
import type { Watched } from './watch.ts';

/** The first request: what the worker has to import. */
export interface LoadRequest {
  op: 'load';
  nonce: string;
  language: Language;
  root: string;
  files: string[];
  targets: Target[];
  coverage: boolean;
  /** Set for a Python worker: per target, what reading its source covered. */
  traced?: object[];
  /** Set when the files at `root` are instrumented copies. */
  probes?: Probes[];
  /** Set for a JavaScript worker: the script files whose module state it compares. */
  watch?: Watched[];
  /** The module variables of an original whose values the worker has to look through. */
  compare?: Comparison[];
}

/** The name the instrumented copy records its hits under. */
export const HITS = '__tsRepackHits';

/** The branch counters put into one file. */
export interface Probes {
  file: string;
  /** The line of each counter, in the order of their numbers. */
  lines: number[];
  /** The offset of the counted statement of each counter, in the text as written. */
  at: number[];
  /** The numbers of the counters for a loop that never runs. */
  loops: number[];
  /** The offsets of the added text. */
  inserted: [number, number][];
}

export type Request = LoadRequest | ({ op: 'call' } & Call) | { op: 'end' };

export type Reply =
  | { nonce: string; op: 'ready'; watched?: string[]; watching?: boolean }
  | { nonce: string; op: 'error'; message: string }
  | { nonce: string; op: 'ended'; reason: string }
  | { nonce: string; op: 'result'; id: string; observation: Observation; effects: Effect[] }
  | { nonce: string; op: 'done'; gaps: CoverageGap[]; effects?: Effect[]; execution?: Execution; files?: number; comparison?: Judged; started?: string[] | null };

export interface SessionOptions {
  /** The worker module under `src/worker/`. */
  worker: 'original' | 'port';
  /** Readable besides the engine sources. */
  allowRead: string[];
  cwd: string;
  allowInspector: boolean;
  load: Omit<LoadRequest, 'op' | 'nonce'>;
  calls: Call[];
  timeoutMs: number;
  memoryMb: number;
}

export interface SessionResult {
  results: CallResult[];
  effects: Effect[];
  /** The gaps of every process that lived until the end of the calls. */
  gaps: CoverageGap[][];
  /** What ran in every process that lived until the end of the calls. */
  executions: Execution[];
  /** The files whose module state every process that loaded says it watches; null when none loaded. */
  watched: string[] | null;
  /** What each process that lived until the end of the calls did with the comparisons. */
  comparisons: Judged[];
  /** Why the worker could not import the code; no call ran in that process. */
  loadFailure: string | null;
}

/** How many calls of one target may end their process before the rest of them are not run. */
const MAX_ENDINGS = 3;

/**
 * Says which calls of a run are not made. A call that ended its process, by a timeout, a crash or an
 * exit, is counted whatever ended it: the next one needs a new process. A port stops at the third such
 * call of a target. An original goes on until they are more than half of the calls of the target: only
 * then is it certain that the run cannot be judged as it is (engine.md 7.5).
 */
export class Endings {
  readonly #limits = new Map<string, number>();
  readonly #seen = new Map<string, number>();

  constructor(calls: Call[], original: boolean) {
    const totals = new Map<string, number>();
    for (const { target } of calls) {
      totals.set(target, (totals.get(target) ?? 0) + 1);
    }
    for (const [target, total] of totals) {
      const half = original ? Math.floor(total / 2) + 1 : 0;
      this.#limits.set(target, Math.max(MAX_ENDINGS, half));
    }
  }

  stopped(target: string): boolean {
    return (this.#seen.get(target) ?? 0) >= (this.#limits.get(target) ?? MAX_ENDINGS);
  }

  note(target: string): void {
    this.#seen.set(target, (this.#seen.get(target) ?? 0) + 1);
  }
}

/** The result of a call that was not run. */
export const skippedResult = ({ id }: Call): CallResult => ({
  id,
  observation: { ok: false, timeout: true, skipped: true },
});

/**
 * Collects decoded chunks into lines. Only LF ends a line: `readline` also splits at U+2028 and
 * U+2029, which JSON may hold unescaped.
 */
export function lineSplitter(): (chunk: string) => string[] {
  let rest = '';
  return (chunk) => {
    const parts = `${rest}${chunk}`.split('\n');
    rest = parts.pop() ?? '';
    return parts;
  };
}

/**
 * The arguments of `setpriv` that run a worker: the kernel kills it when the engine dies, whatever ended it.
 * Its core limit of 1 keeps a crash from being handed to a dump collector, which can take longer than a call
 * may; a hard limit of 0 cannot be raised and is left as it is. `/proc` is read when a worker starts, not
 * on import: a Node worker imports this module under permissions that refuse the read.
 */
export function workerArgs(command: string[]): string[] {
  const hard = /^Max core file size\s+\S+\s+(\S+)/m.exec(readFileSync('/proc/self/limits', 'utf8'))?.[1];
  const limit = hard === '0' ? [] : ['prlimit', '--core=1', '--'];
  return ['--pdeathsig', 'KILL', '--', ...limit, ...command];
}

/** Importing the code is not a call, so it gets at least this long. */
const MIN_LOAD_TIMEOUT_MS = 30_000;

const ENGINE_SOURCES = realpathSync(fileURLToPath(new URL('.', import.meta.url)));

export type Event = { type: 'reply'; reply: Reply } | { type: 'exit'; status: string } | { type: 'timeout' };

/** How a worker is started. */
export interface Command {
  /** The program and its arguments. */
  command: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** What the errors call the process. */
  name: string;
}

/** One resident worker: JSON lines on stdin, replies on fd 3 that carry its nonce. It dies with the engine. */
export class WorkerProcess {
  readonly #child: ChildProcess;
  readonly #nonce = randomBytes(16).toString('hex');
  readonly #events: Event[] = [];
  #wake: (() => void) | null = null;
  /** Bytes the worker wrote past the capture of a call: each stream, and both in the order they arrived. */
  stdout = '';
  stderr = '';
  output = '';
  /** Set when the process or the channel stops being usable. */
  #failure: Error | null = null;
  readonly #name: string;

  constructor({ command, cwd, env, name }: Command) {
    this.#name = name;
    this.#child = spawn('setpriv', workerArgs(command), { cwd, env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
    this.#child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      this.stdout += chunk;
      this.output += chunk;
    });
    this.#child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      this.stderr += chunk;
      this.output += chunk;
    });
    // A write to a process that already died fails here; its exit is reported by `close`.
    this.#child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') {
        this.#fail(error);
      }
    });
    // The process could not be started or signalled, which is about the machine.
    this.#child.on('error', (error) => this.#fail(error, RunnerError));
    this.#child.on('close', (code, signal) => this.#push({ type: 'exit', status: String(code ?? signal) }));
    const channel = this.#child.stdio[3] as Readable;
    const split = lineSplitter();
    // The decoder of the stream keeps a character that arrives in two chunks together.
    channel.setEncoding('utf8').on('data', (chunk: string) => split(chunk).forEach((line) => this.#receive(line)));
  }

  #fail(error: Error, kind: new (message: string, options: ErrorOptions) => Error = Error): void {
    this.#failure = new kind(`${this.#name} failed: ${error.message}`, { cause: error });
    this.#wake?.();
  }

  #push(event: Event): void {
    this.#events.push(event);
    this.#wake?.();
  }

  #receive(line: string): void {
    let reply: Reply;
    try {
      reply = JSON.parse(line) as Reply;
    } catch (error: unknown) {
      this.#fail(new Error(`not a reply: ${line.slice(0, 200)}`, { cause: error }));
      return;
    }
    if (reply.nonce !== this.#nonce) {
      this.#fail(new Error('a reply with a foreign nonce'));
      return;
    }
    this.#push({ type: 'reply', reply });
  }

  send(request: Exclude<Request, LoadRequest> | Omit<LoadRequest, 'nonce'>): void {
    const message = request.op === 'load' ? { ...request, nonce: this.#nonce } : request;
    (this.#child.stdin as Writable).write(`${JSON.stringify(message)}\n`);
  }

  /** The next reply, the end of the process, or a timeout after which the process is gone. */
  async next(timeoutMs: number): Promise<Event> {
    if (this.#events.length === 0 && this.#failure === null) {
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
        timer = setTimeout(resolve, timeoutMs);
      });
      clearTimeout(timer);
      this.#wake = null;
    }
    if (this.#failure !== null) {
      this.kill();
      throw this.#failure;
    }
    const event = this.#events.shift();
    if (event === undefined) {
      this.kill();
      return { type: 'timeout' };
    }
    return event;
  }

  kill(): void {
    this.#child.kill('SIGKILL');
  }
}

function unexpected(reply: Reply): never {
  throw new Error(`unexpected reply from the worker: ${reply.op}`);
}

/** The Node worker of a session, under Node's permissions and a limit of its memory. */
function nodeWorker(options: SessionOptions): WorkerProcess {
  const bytes = options.memoryMb * 1024 * 1024;
  const flags = [
    `--max-old-space-size=${Math.floor(options.memoryMb / 2)}`,
    '--no-warnings',
    '--permission',
    // `eval` and `Function` would reach what the source check cannot see.
    ...(options.worker === 'port' ? ['--disallow-code-generation-from-strings'] : []),
    ...[ENGINE_SOURCES, ...options.allowRead].map((path) => `--allow-fs-read=${path}`),
    ...(options.allowInspector ? ['--allow-inspector'] : []),
  ];
  const entry = fileURLToPath(new URL(`./worker/${options.worker}.ts`, import.meta.url));
  return new WorkerProcess({
    command: ['prlimit', `--data=${bytes}`, '--', process.execPath, ...flags, entry],
    cwd: options.cwd,
    env: { PATH: process.env['PATH'], HOME: options.cwd, LANG: 'C.UTF-8' },
    name: 'the worker process',
  });
}

/** Where `runCallsOn` puts what the calls gave. */
export interface Collected {
  results: CallResult[];
  effects: Effect[];
}

/**
 * Makes the calls from `from` on in one process, until they are done or one of them ends the process: by a
 * timeout, a crash or an exit. Returns where the next process has to start and whether this one still runs.
 */
export async function runCallsOn(
  worker: WorkerProcess,
  calls: Call[],
  from: number,
  { endings, timeoutMs, into, refuse }: { endings: Endings; timeoutMs: number; into: Collected; refuse: (reply: Reply) => never },
): Promise<{ index: number; alive: boolean }> {
  let index = from;
  let alive = true;
  while (alive && index < calls.length) {
    const call = calls[index] as Call;
    if (endings.stopped(call.target)) {
      into.results.push(skippedResult(call));
      index += 1;
      continue;
    }
    worker.send({ op: 'call', id: call.id, target: call.target, args: call.args });
    const event = await worker.next(timeoutMs);
    index += 1;
    if (event.type === 'timeout') {
      into.results.push({ id: call.id, observation: { ok: false, timeout: true } });
      alive = false;
    } else if (event.type === 'exit') {
      into.results.push({ id: call.id, observation: { ok: false, crash: event.status } });
      alive = false;
    } else if (event.reply.op === 'ended') {
      into.results.push({ id: call.id, observation: { ok: false, ended: event.reply.reason } });
      alive = false;
    } else if (event.reply.op === 'result' && event.reply.id === call.id) {
      into.results.push({ id: call.id, observation: event.reply.observation });
      into.effects.push(...event.reply.effects);
    } else {
      refuse(event.reply);
    }
    if (!alive) {
      endings.note(call.target);
    }
  }
  return { index, alive };
}

/** The observation of a port call during or after which module state changed. */
export const moduleStateError = (details: string[]): Observation => ({
  ok: false,
  error: { kind: 'ModuleState', message: details.join('; ') },
});

/** Why loading failed, or what the worker says it watches. */
type Loading = { failure: string } | { failure: null; watched: string[] };

/** Loads the code in one process. */
async function load(worker: WorkerProcess, options: SessionOptions): Promise<Loading> {
  worker.send({ op: 'load', ...options.load });
  const event = await worker.next(Math.max(options.timeoutMs, MIN_LOAD_TIMEOUT_MS));
  if (event.type === 'timeout') {
    return { failure: 'the import did not finish in time' };
  }
  if (event.type === 'exit') {
    if (/^(prlimit|setpriv):/.test(worker.stderr)) {
      throw new RunnerError(`cannot limit the memory of the worker: ${worker.stderr.trim()}`);
    }
    return { failure: `the process ended with ${event.status} during the import` };
  }
  if (event.reply.op === 'error' || event.reply.op === 'ended') {
    worker.kill();
    return { failure: event.reply.op === 'error' ? event.reply.message : event.reply.reason };
  }
  return event.reply.op === 'ready' ? { failure: null, watched: event.reply.watched ?? [] } : unexpected(event.reply);
}

/** What a process that answered all its calls did when it was told to end. */
type Ending =
  | { gaps: CoverageGap[]; effects: Effect[]; execution: Execution | undefined; comparison: Judged | undefined }
  | { failure: Observation };

/** Ends a process that survived its calls and takes its coverage. */
async function finish(worker: WorkerProcess, options: SessionOptions): Promise<Ending> {
  worker.send({ op: 'end' });
  // Coverage takes time of its own.
  const limit = options.load.coverage ? Math.max(options.timeoutMs, MIN_LOAD_TIMEOUT_MS) : options.timeoutMs;
  const done = await worker.next(limit);
  if (done.type === 'timeout') {
    return { failure: { ok: false, timeout: true } };
  }
  if (done.type === 'exit') {
    return { failure: { ok: false, crash: done.status } };
  }
  if (done.reply.op === 'ended') {
    return { failure: { ok: false, ended: done.reply.reason } };
  }
  if (done.reply.op !== 'done') {
    return unexpected(done.reply);
  }
  const closed = await worker.next(options.timeoutMs);
  if (closed.type === 'exit' && (worker.stdout !== '' || worker.stderr !== '')) {
    const bytes = `${worker.stdout}${worker.stderr}`.slice(0, 500);
    throw new RunnerError(`the worker wrote output that no call captured: ${bytes}`);
  }
  return { gaps: done.reply.gaps, effects: done.reply.effects ?? [], execution: done.reply.execution, comparison: done.reply.comparison };
}

/**
 * A failure after the last call is an error. Which call of a port caused it is unknown, so the last
 * one carries it; an original that fails there cannot be recorded at all.
 */
function lateFailure(session: SessionResult, options: SessionOptions, failure: Observation): void {
  const last = session.results.at(-1);
  if (options.worker !== 'port' || last === undefined) {
    const how = failure.timeout ? 'did not finish' : `ended with ${failure.ended ?? failure.crash}`;
    throw new RunnerError(`the worker ${how} after its last call`);
  }
  last.observation = failure;
}

/**
 * Runs the calls in order in one process. A call that times out or ends the process is
 * reported as such, and the calls after it continue in a new process.
 */
export async function runSession(options: SessionOptions): Promise<SessionResult> {
  const session: SessionResult = { results: [], effects: [], gaps: [], executions: [], comparisons: [], watched: null, loadFailure: null };
  let index = 0;
  const endings = new Endings(options.calls, options.worker === 'original');
  do {
    const worker = nodeWorker(options);
    try {
      const loading = await load(worker, options);
      if (loading.failure !== null) {
        session.loadFailure = loading.failure;
        return session;
      }
      const { watched } = loading;
      session.watched = session.watched?.filter((file) => watched.includes(file)) ?? watched;
      const first = index;
      const ran = await runCallsOn(worker, options.calls, index, { endings, timeoutMs: options.timeoutMs, into: session, refuse: unexpected });
      index = ran.index;
      const { alive } = ran;
      if (alive) {
        const ending = await finish(worker, options);
        if ('gaps' in ending) {
          session.gaps.push(ending.gaps);
          if (ending.execution !== undefined) {
            session.executions.push(ending.execution);
          }
          session.effects.push(...ending.effects);
          if (ending.comparison !== undefined) {
            session.comparisons.push(ending.comparison);
          }
          const last = session.results.at(-1);
          // Code that was still running after the last call changed module state: the port fails there.
          if (options.worker === 'port' && ending.effects.length > 0 && index > first && last !== undefined) {
            last.observation = moduleStateError(ending.effects.map((effect) => effect.detail));
          }
        } else if (index > first || options.calls.length === 0) {
          lateFailure(session, options, ending.failure);
        }
      }
    } finally {
      worker.kill();
    }
  } while (index < options.calls.length);
  return session;
}
