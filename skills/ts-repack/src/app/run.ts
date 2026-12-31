// One run of a program on one case: a command in a new working folder, or a server that is asked over
// HTTP (references/engine.md sections 11.1 and 11.2). The original and the port are run the same way.
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { RunnerError } from '../lang/types.ts';
import { MEMORY_MB, TIMEOUT_MS } from '../original.ts';
import { workerArgs } from '../protocol.ts';
import type { CliExpect, CliInput, Expect, HttpInput, HttpRequest, HttpResponse, Input } from './config.ts';

/** How long a server may take until it accepts a connection. */
const LISTEN_TIMEOUT_MS = 10_000;
/** How many bytes of output, of a response or of the working folder one run may leave. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** How long the pipes may stay open after the process has ended and its group was killed. */
const PIPE_GRACE_MS = 1000;
/** How often a server that found its port taken is started on another one. */
const PORT_ATTEMPTS = 3;
/**
 * The memory limit of the original, which may be in any language: a JVM first takes a heap of 1/64 of
 * the memory of the computer and does not start under the limit of a port.
 */
const ORIGINAL_MEMORY_MB = 4096;
const UNCOMPARED_HEADERS = new Set(['date', 'connection', 'keep-alive']);

/** What a run showed, or why it showed nothing that can be compared. */
export type Outcome = { expect: Expect; failure?: never } | { failure: string; expect?: never };

/** A program to run: its command line for a working folder and the arguments of a case. */
export interface Program {
  command: (work: string, argv: string[]) => string[];
  /** Set for the port, which gets no option of Node from the environment of a case. */
  sealed: boolean;
  /** How much data memory the process may take, in MiB. */
  memoryMb: number;
}

/** The command of the original with `{root}` filled in. */
export function originalProgram(command: string[], root: string): Program {
  const filled = command.map((part) => part.replaceAll('{root}', () => root));
  return { command: (_work, argv) => [...filled, ...argv], sealed: false, memoryMb: ORIGINAL_MEMORY_MB };
}

/** The port of the application, confined to its own sources and the working folder. */
export function portProgram(dir: string, entry: string, dependencies: boolean, serves: boolean): Program {
  const root = realpathSync(dir);
  const preload = new URL('../worker/app-preload.ts', import.meta.url);
  const readable = [
    join(root, 'src'),
    join(root, 'package.json'),
    ...(dependencies ? [join(root, 'node_modules'), realpathSync(join(root, 'node_modules'))] : []),
    fileURLToPath(preload),
    fileURLToPath(new URL('../worker/seal.ts', import.meta.url)),
  ];
  const command = (work: string, argv: string[]): string[] => [
    process.execPath,
    `--max-old-space-size=${MEMORY_MB / 2}`,
    '--no-warnings',
    '--permission',
    // `eval` and `Function` would reach what the source check cannot see.
    '--disallow-code-generation-from-strings',
    // From Node 25 the permission model takes the network too; a Node without the option never took it.
    ...(serves && process.allowedNodeEnvironmentFlags.has('--allow-net') ? ['--allow-net'] : []),
    ...[...readable, work].map((path) => `--allow-fs-read=${path}`),
    `--allow-fs-write=${work}`,
    '--import',
    preload.href,
    join(root, entry),
    ...argv,
  ];
  return { command, sealed: true, memoryMb: MEMORY_MB };
}

/** A started process, the leader of a group of its own so that its children can be killed with it. */
interface Started {
  child: ChildProcess;
  /** Resolves with the exit code or the signal. */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  closed: Promise<void>;
  stdout: Buffer[];
  stderr: Buffer[];
  /** Whether the output went past the limit; the group is killed then. */
  overflow: boolean;
}

function killGroup({ child }: Started): void {
  if (child.pid === undefined) {
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error: unknown) {
    // Every process of the group has ended.
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw error;
    }
  }
}

function start(program: Program, work: string, argv: string[], added: Record<string, string>): Started {
  const env = environment(program, work, added);
  const limit = `--data=${program.memoryMb * 1024 * 1024}`;
  const limited = ['prlimit', limit, '--', ...program.command(work, argv)];
  const child = spawn('setpriv', workerArgs(limited), {
    cwd: work,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
    child.on('error', (error) => reject(new RunnerError(`cannot start the program: ${error.message}`, { cause: error })));
  });
  const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
  const started: Started = { child, exited, closed, stdout: [], stderr: [], overflow: false };
  let size = 0;
  const collect = (stream: Readable | null, into: Buffer[]): void => {
    stream?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_OUTPUT_BYTES) {
        into.push(chunk);
      } else if (!started.overflow) {
        started.overflow = true;
        killGroup(started);
      }
    });
  };
  collect(child.stdout, started.stdout);
  collect(child.stderr, started.stderr);
  // A program need not read its input; writing to one that has ended fails here.
  child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') {
      child.emit('error', error);
    }
  });
  return started;
}

/** Kills what is left of the group and waits for the output that was already written. */
async function stop(started: Started): Promise<void> {
  killGroup(started);
  await started.exited;
  const abandon = setTimeout(() => {
    // A process that left the group still holds the pipes.
    started.child.stdout?.destroy();
    started.child.stderr?.destroy();
  }, PIPE_GRACE_MS);
  await started.closed;
  clearTimeout(abandon);
}

/** `setpriv` and `prlimit` could not run the program, which is about the machine or the command. */
function checkStarted(started: Started, code: number | null): void {
  const stderr = Buffer.concat(started.stderr).toString();
  if (code !== 0 && /^(?:prlimit|setpriv): /.test(stderr)) {
    throw new RunnerError(`cannot run the program under its limits: ${stderr.trim()}`);
  }
}

function environment(program: Program, work: string, added: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env['PATH'], HOME: work, LANG: 'C.UTF-8', ...added };
  if (program.sealed) {
    // It could give back what the permission flags take away.
    delete env['NODE_OPTIONS'];
  }
  return env;
}

/** Names are bytes on disk, and the ones a program leaves need not be text. */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const within = (folder: Buffer, name: Buffer): Buffer => Buffer.concat([folder, Buffer.from('/'), name]);

/** The order of the names as text, in which a record holds them. */
const byText = (a: Buffer, b: Buffer): number => (a.toString() < b.toString() ? -1 : a.toString() > b.toString() ? 1 : 0);

/** Gives the owner back the permissions that a program took away, and that are needed to read or remove. */
function restore(path: Buffer, mode: number, needed: number): void {
  if ((mode & needed) !== needed) {
    chmodSync(path, (mode & 0o7777) | needed);
  }
}

/** Every folder under `folder` can be listed and emptied afterwards. */
function unlock(folder: Buffer): void {
  restore(folder, lstatSync(folder).mode, 0o700);
  for (const entry of readdirSync(folder, { encoding: 'buffer', withFileTypes: true })) {
    if (entry.isDirectory()) {
      unlock(within(folder, entry.name));
    }
  }
}

/** Gives `use` a new empty folder and removes it afterwards, however it was left. */
async function inWorkFolder<T>(use: (work: string) => Promise<T>): Promise<T> {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'ts-repack-run-')));
  try {
    return await use(work);
  } finally {
    unlock(Buffer.from(work));
    rmSync(work, { recursive: true, force: true });
  }
}

/** Every file under the folder by its relative path, or why the folder cannot be compared. */
function filesIn(work: string): Record<string, string> | string {
  const found: [string, string][] = [];
  let size = 0;
  const walk = (folder: Buffer, prefix: string): string | null => {
    restore(folder, lstatSync(folder).mode, 0o700);
    for (const name of readdirSync(folder, { encoding: 'buffer' }).toSorted(byText)) {
      let written: string;
      try {
        written = UTF8.decode(name);
      } catch {
        return `left a name that is not UTF-8 in its working folder, which is not compared: ${prefix}${name.toString()}`;
      }
      const path = within(folder, name);
      const entry = lstatSync(path);
      if (entry.isDirectory()) {
        const refused = walk(path, `${prefix}${written}/`);
        if (refused !== null) {
          return refused;
        }
      } else if (!entry.isFile()) {
        return `left a link or special file in its working folder, which is not compared: ${prefix}${written}`;
      } else {
        size += entry.size;
        if (size > MAX_OUTPUT_BYTES) {
          return `left more than ${MAX_OUTPUT_BYTES} bytes of files`;
        }
        restore(path, entry.mode, 0o400);
        found.push([`${prefix}${written}`, readFileSync(path).toString('base64')]);
      }
    }
    return null;
  };
  try {
    return walk(Buffer.from(work), '') ?? Object.fromEntries(found);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') {
      return `left files that cannot be read: ${(error as Error).message}`;
    }
    throw error;
  }
}

async function runCli(program: Program, input: CliInput): Promise<Outcome> {
  return inWorkFolder(async (work) => {
    for (const [file, content] of Object.entries(input.files)) {
      const path = join(work, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(content, 'base64'));
    }
    const started = start(program, work, input.argv, input.env);
    started.child.stdin?.end(Buffer.from(input.stdin, 'base64'));
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      killGroup(started);
    }, TIMEOUT_MS);
    const { code, signal } = await started.exited;
    clearTimeout(timer);
    await stop(started);
    checkStarted(started, code);
    if (started.overflow) {
      return { failure: `wrote more than ${MAX_OUTPUT_BYTES} bytes of output` };
    }
    if (late) {
      return { failure: `did not finish within ${TIMEOUT_MS} ms` };
    }
    if (code === null) {
      return { failure: `the process died with ${signal}` };
    }
    const files = filesIn(work);
    if (typeof files === 'string') {
      return { failure: files };
    }
    const expect: CliExpect = {
      exit: code,
      stdout: Buffer.concat(started.stdout).toString('base64'),
      stderr: Buffer.concat(started.stderr).toString('base64'),
      files,
    };
    return { expect };
  });
}

/** A port that was free a moment ago. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const answer = (accepted: boolean): void => {
      socket.destroy();
      resolve(accepted);
    };
    // Connecting to a free port can meet its own end, which is no server.
    socket.once('connect', () => answer(socket.localPort !== port));
    socket.once('error', () => answer(false));
    socket.setTimeout(500, () => answer(false));
  });
}

/** Why the server does not accept connections, or null once it does. */
async function listening(started: Started, port: number): Promise<string | null> {
  const deadline = Date.now() + LISTEN_TIMEOUT_MS;
  let ended: string | null = null;
  // A program that could not be started rejects here; `stop` then reports it.
  void started.exited.then(
    ({ code, signal }) => (ended = String(code ?? signal)),
    () => (ended = 'an error'),
  );
  while (Date.now() < deadline) {
    if (ended !== null) {
      return `the server ended with ${ended} before it listened`;
    }
    if (await accepts(port)) {
      return null;
    }
    await sleep(20);
  }
  return `the server did not listen within ${LISTEN_TIMEOUT_MS} ms`;
}

async function send(port: number, asked: HttpRequest): Promise<HttpResponse> {
  const body = Buffer.from(asked.body, 'base64');
  const given = new Set(Object.keys(asked.headers).map((name) => name.toLowerCase()));
  const headers: Record<string, string> = { ...asked.headers };
  // The port number differs from run to run and a server may answer with what `Host` says.
  if (!given.has('host')) {
    headers['host'] = 'localhost';
  }
  if (body.length > 0 && !given.has('content-length') && !given.has('transfer-encoding')) {
    headers['content-length'] = String(body.length);
  }
  return new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port, method: asked.method, path: asked.path, headers, agent: false };
    const outgoing = request(options, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT_BYTES) {
          response.destroy();
          fail(new Error(`more than ${MAX_OUTPUT_BYTES} bytes`));
        } else {
          chunks.push(chunk);
        }
      });
      response.on('error', fail);
      response.on('end', () => {
        clearTimeout(deadline);
        const compared = Object.entries(response.headersDistinct).flatMap(([name, values]): [string, string][] =>
          UNCOMPARED_HEADERS.has(name) ? [] : [[name, (values ?? []).join('\n')]],
        );
        resolve({
          status: response.statusCode ?? 0,
          headers: Object.fromEntries(compared),
          body: Buffer.concat(chunks).toString('base64'),
        });
      });
    });
    // Rejecting after the response resolved does nothing.
    const fail = (error: Error): void => {
      clearTimeout(deadline);
      reject(error);
    };
    // A timer of its own: what aborts a request does nothing once Node has let go of its socket.
    const deadline = setTimeout(() => {
      fail(new Error(`no whole response within ${TIMEOUT_MS} ms`));
      outgoing.destroy();
    }, TIMEOUT_MS);
    // Without these listeners Node drops the connection and says nothing.
    const switched = (_response: unknown, socket: Socket): void => {
      socket.destroy();
      fail(new Error('the response switched the connection to another protocol'));
    };
    outgoing.on('upgrade', switched);
    outgoing.on('connect', switched);
    outgoing.on('error', fail);
    outgoing.end(body);
  });
}

async function serveCase(program: Program, input: HttpInput, work: string): Promise<Outcome & { taken?: boolean }> {
  const port = await freePort();
  const started = start(program, work, [], { ...input.env, PORT: String(port) });
  started.child.stdin?.end();
  try {
    const refused = await listening(started, port);
    if (refused !== null) {
      await stop(started);
      checkStarted(started, started.child.exitCode);
      return { failure: refused, taken: Buffer.concat(started.stderr).includes('EADDRINUSE') };
    }
    const responses: HttpResponse[] = [];
    for (const [index, asked] of input.requests.entries()) {
      try {
        responses.push(await send(port, asked));
      } catch (error: unknown) {
        return { failure: `request ${index + 1} got no answer: ${(error as Error).message}` };
      }
    }
    return { expect: { responses } };
  } finally {
    await stop(started);
  }
}

/** A new server in a new working folder, asked the requests of the case in order. */
async function runHttp(program: Program, input: HttpInput): Promise<Outcome> {
  for (let attempt = 1; ; attempt += 1) {
    const { taken, ...outcome } = await inWorkFolder((work) => serveCase(program, input, work));
    if (taken !== true || attempt === PORT_ATTEMPTS) {
      return outcome;
    }
  }
}

/** Runs the program on the input of one case. */
export async function runInput(program: Program, input: Input): Promise<Outcome> {
  return 'requests' in input ? runHttp(program, input) : runCli(program, input);
}
