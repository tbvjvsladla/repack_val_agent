// The line protocol between the engine and a resident worker (references/engine.md sections 7.2 and 7.5).
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Call, CallResult, CoverageGap, Effect } from './lang/types.ts';
import type { Language, Observation, Target } from './schema.ts';

/** The first request: what the worker has to import. */
export interface LoadRequest {
  op: 'load';
  nonce: string;
  language: Language;
  root: string;
  files: string[];
  targets: Target[];
  coverage: boolean;
}

export type Request = LoadRequest | ({ op: 'call' } & Call) | { op: 'end' };

export type Reply =
  | { nonce: string; op: 'ready' }
  | { nonce: string; op: 'error'; message: string }
  | { nonce: string; op: 'result'; id: string; observation: Observation; effects: Effect[] }
  | { nonce: string; op: 'done'; gaps: CoverageGap[] };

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
  /** Why the worker could not import the code; no call ran in that process. */
  loadFailure: string | null;
}

/** Importing the code is not a call, so it gets at least this long. */
const MIN_LOAD_TIMEOUT_MS = 30_000;

const ENGINE_SOURCES = realpathSync(fileURLToPath(new URL('.', import.meta.url)));

type Event = { type: 'reply'; reply: Reply } | { type: 'exit'; status: string } | { type: 'timeout' };

class WorkerProcess {
  readonly #child: ChildProcess;
  readonly #nonce = randomBytes(16).toString('hex');
  readonly #events: Event[] = [];
  #wake: (() => void) | null = null;
  /** Bytes the worker wrote past the capture of a call. */
  stdout = '';
  stderr = '';
  /** Set when the process or the channel stops being usable. */
  #failure: Error | null = null;

  constructor(options: SessionOptions) {
    const bytes = options.memoryMb * 1024 * 1024;
    const flags = [
      `--max-old-space-size=${Math.floor(options.memoryMb / 2)}`,
      '--no-warnings',
      '--permission',
      ...[ENGINE_SOURCES, ...options.allowRead].map((path) => `--allow-fs-read=${path}`),
      ...(options.allowInspector ? ['--allow-inspector'] : []),
    ];
    const entry = fileURLToPath(new URL(`./worker/${options.worker}.ts`, import.meta.url));
    this.#child = spawn('prlimit', [`--data=${bytes}`, '--', process.execPath, ...flags, entry], {
      cwd: options.cwd,
      env: { PATH: process.env['PATH'], HOME: options.cwd, LANG: 'C.UTF-8' },
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    this.#child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (this.stdout += chunk));
    this.#child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (this.stderr += chunk));
    // A write to a process that already died fails here; its exit is reported by `close`.
    this.#child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') {
        this.#fail(error);
      }
    });
    this.#child.on('error', (error) => this.#fail(error));
    this.#child.on('close', (code, signal) => this.#push({ type: 'exit', status: String(code ?? signal) }));
    const channel = this.#child.stdio[3] as Readable;
    createInterface({ input: channel, crlfDelay: Infinity }).on('line', (line) => this.#receive(line));
  }

  #fail(error: Error): void {
    this.#failure = new Error(`the worker process failed: ${error.message}`, { cause: error });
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

/** Loads the code in one process; returns why that failed, or null when it is ready for calls. */
async function load(worker: WorkerProcess, options: SessionOptions): Promise<string | null> {
  worker.send({ op: 'load', ...options.load });
  const event = await worker.next(Math.max(options.timeoutMs, MIN_LOAD_TIMEOUT_MS));
  if (event.type === 'timeout') {
    return 'the import did not finish in time';
  }
  if (event.type === 'exit') {
    if (worker.stderr.startsWith('prlimit:')) {
      throw new Error(`cannot limit the memory of the worker: ${worker.stderr.trim()}`);
    }
    return `the process ended with ${event.status} during the import`;
  }
  if (event.reply.op === 'error') {
    worker.kill();
    return event.reply.message;
  }
  return event.reply.op === 'ready' ? null : unexpected(event.reply);
}

/** Ends a process that survived its calls and takes its coverage. */
async function finish(worker: WorkerProcess, options: SessionOptions): Promise<CoverageGap[] | null> {
  worker.send({ op: 'end' });
  const done = await worker.next(Math.max(options.timeoutMs, MIN_LOAD_TIMEOUT_MS));
  if (done.type !== 'reply') {
    return null;
  }
  if (done.reply.op !== 'done') {
    return unexpected(done.reply);
  }
  const closed = await worker.next(options.timeoutMs);
  if (closed.type === 'exit' && (worker.stdout !== '' || worker.stderr !== '')) {
    const bytes = `${worker.stdout}${worker.stderr}`.slice(0, 500);
    throw new Error(`the worker wrote output that no call captured: ${bytes}`);
  }
  return done.reply.gaps;
}

/**
 * Runs the calls in order in one process. A call that times out or ends the process is
 * reported as such, and the calls after it continue in a new process.
 */
export async function runSession(options: SessionOptions): Promise<SessionResult> {
  const session: SessionResult = { results: [], effects: [], gaps: [], loadFailure: null };
  let index = 0;
  do {
    const worker = new WorkerProcess(options);
    try {
      session.loadFailure = await load(worker, options);
      if (session.loadFailure !== null) {
        return session;
      }
      let alive = true;
      while (alive && index < options.calls.length) {
        const call = options.calls[index] as Call;
        worker.send({ op: 'call', id: call.id, target: call.target, args: call.args });
        const event = await worker.next(options.timeoutMs);
        index += 1;
        if (event.type === 'timeout') {
          session.results.push({ id: call.id, observation: { ok: false, timeout: true } });
          alive = false;
        } else if (event.type === 'exit') {
          const error = { kind: 'crash', message: event.status };
          session.results.push({ id: call.id, observation: { ok: false, error } });
          alive = false;
        } else if (event.reply.op === 'result' && event.reply.id === call.id) {
          session.results.push({ id: call.id, observation: event.reply.observation });
          session.effects.push(...event.reply.effects);
        } else {
          unexpected(event.reply);
        }
      }
      if (alive) {
        const gaps = await finish(worker, options);
        if (gaps !== null) {
          session.gaps.push(gaps);
        }
      }
    } finally {
      worker.kill();
    }
  } while (index < options.calls.length);
  return session;
}
