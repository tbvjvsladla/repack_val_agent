// The recorder of Python originals: drives the analyzer and the worker under `python/`
// (references/engine.md sections 2.2, 7 and 8).
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { workerArgs, Endings, runCallsOn, WorkerProcess, type Reply, type Request } from '../protocol.ts';
import { analysisLimits, tookTooLong } from './limits.ts';
import { missingTypes } from '../schema.ts';
import type {
  AnalyzedFunction,
  CallResult,
  Comparison,
  CoverageGap,
  Effect,
  Judged,
  Recorder,
  RunRequest,
  RunResult,
  SharedState,
} from './types.ts';
import { RunnerError, comparedNames, comparisonKey, uncompared } from './types.ts';

/** Importing the code is not a call, so it gets at least this long. */
const MIN_LOAD_TIMEOUT_MS = 30_000;

const script = (name: string): string => fileURLToPath(new URL(`./python/${name}.py`, import.meta.url));

/** A gap as `harness.py` reports it, saying whether the import ran the line. */
type HarnessGap = CoverageGap & { atImport?: boolean };

/** What a target reaches: the functions that coverage is about and the effects the syntax shows. */
interface Traced {
  name: string;
  line: number;
  functions: { file: string; from: number; to: number }[];
  /** Lines of functions that the source calls only while the files are imported. */
  loadOnly: { file: string; line: number }[];
  effects: Effect[];
  /** Module variables whose state the worker has to see and compare. */
  compare: Comparison[];
  /** From functions that only the import is meant to run; `holder` is their file and first line. */
  deferred: { holder: [string, number]; effect?: Effect; compare?: Comparison }[];
  /** For the worker: what of the source was read, and where the target starts. */
  from: number;
  read: [string, number, number][];
  defs: [string, string[], number[]][];
}

/** Parses the source with `analyze.py`; nothing of the original runs. */
async function inspectSource(request: { root: string; files: string[]; targets?: unknown; shared?: true }): Promise<unknown> {
  const child = spawn('setpriv', workerArgs(['python3', '-I', '-B', script('analyze')]), {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = new Promise<number | string | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve(code ?? signal));
  });
  // A process that fails to start or dies early is reported through `closed`.
  child.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') {
      child.emit('error', error);
    }
  });
  child.stdin.end(JSON.stringify(request));
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    child.kill('SIGKILL');
  }, analysisLimits.timeoutMs);
  const [status, stdout, stderr] = await Promise.all([closed, text(child.stdout), text(child.stderr)]);
  clearTimeout(timer);
  if (late) {
    throw tookTooLong('Python');
  }
  if (status !== 0) {
    throw new RunnerError(`cannot analyze the Python source: ${stderr.trim() || String(status)}`);
  }
  return JSON.parse(stdout) as unknown;
}

interface WorkerOptions {
  cwd: string;
  hashSeed: number;
  memoryMb: number;
}

/** One `harness.py` process, speaking the line protocol of engine.md 7.2. */
const harnessProcess = ({ cwd, hashSeed, memoryMb }: WorkerOptions): WorkerProcess =>
  new WorkerProcess({
    // `-P` keeps the engine's folder out of the original's import path.
    command: ['python3', '-B', '-P', script('harness'), String(memoryMb)],
    cwd,
    // The working folder is the only place the worker lets the original write to.
    env: { PATH: process.env['PATH'], HOME: cwd, TMPDIR: cwd, LANG: 'C.UTF-8', PYTHONHASHSEED: String(hashSeed) },
    name: 'the Python worker',
  });

function unexpected(reply: Reply): never {
  throw new Error(reply.op === 'error' ? `the Python worker failed: ${reply.message}` : `unexpected reply: ${reply.op}`);
}

interface Session {
  results: CallResult[];
  effects: Effect[];
  /** The gaps of every process that lived until the end of the calls. */
  gaps: CoverageGap[][];
  /** The most files that one process took coverage of. */
  files: number;
  /** Whether every process that loaded says it watches what the calls run. */
  watching: boolean;
  /** What each process that lived until the end of the calls did with the comparisons. */
  comparisons: Judged[];
  /** Where the code that ran during the calls starts, or null when some process does not say. */
  started: Set<string> | null;
}

interface SessionOptions extends WorkerOptions {
  load: Omit<Extract<Request, { op: 'load' }>, 'op' | 'nonce'>;
  calls: RunRequest['calls'];
  timeoutMs: number;
}

async function load(harness: WorkerProcess, { load: request, timeoutMs }: SessionOptions): Promise<boolean> {
  harness.send({ op: 'load', ...request });
  const event = await harness.next(Math.max(timeoutMs, MIN_LOAD_TIMEOUT_MS));
  if (event.type === 'reply' && event.reply.op === 'ready') {
    return event.reply.watching === true;
  }
  const why =
    event.type === 'timeout'
      ? 'the import did not finish in time'
      : event.type === 'exit'
        ? `the process ended with ${event.status}: ${harness.output.trim().slice(-500)}`
        : event.reply.op === 'error'
          ? event.reply.message
          : unexpected(event.reply);
  throw new RunnerError(`cannot load the original: ${why}`);
}

/**
 * Runs the calls in order in one process. A call that times out or ends the process is
 * reported as such, and the calls after it continue in a new process.
 */
async function runCalls(options: SessionOptions): Promise<Session> {
  const session: Session = { results: [], effects: [], gaps: [], files: 0, watching: true, comparisons: [], started: new Set() };
  let index = 0;
  const endings = new Endings(options.calls, true);
  do {
    const harness = harnessProcess(options);
    try {
      const watching = await load(harness, options);
      session.watching &&= watching;
      const ran = await runCallsOn(harness, options.calls, index, { endings, timeoutMs: options.timeoutMs, into: session, refuse: unexpected });
      index = ran.index;
      const { alive } = ran;
      if (alive) {
        harness.send({ op: 'end' });
        const done = await harness.next(Math.max(options.timeoutMs, MIN_LOAD_TIMEOUT_MS));
        if (done.type === 'reply') {
          session.gaps.push(done.reply.op === 'done' ? done.reply.gaps : unexpected(done.reply));
          if (done.reply.op === 'done') {
            session.effects.push(...(done.reply.effects ?? []));
            const { started } = done.reply;
            session.started = started && session.started ? new Set([...session.started, ...started]) : null;
            session.comparisons.push(...(done.reply.comparison === undefined ? [] : [done.reply.comparison]));
          }
          session.files = Math.max(session.files, done.reply.op === 'done' ? (done.reply.files ?? 0) : 0);
          const closed = await harness.next(options.timeoutMs);
          if (closed.type === 'exit' && harness.output !== '') {
            throw new RunnerError(`the Python worker wrote output that no call captured: ${harness.output.slice(0, 500)}`);
          }
        }
      }
    } finally {
      harness.kill();
    }
  } while (index < options.calls.length);
  return session;
}

/**
 * What the reading put off, settled by the run: the refusals of functions that ran during a call, and
 * the requests of those that did not, whose answers no longer count. An unmeasured run keeps all.
 */
function settle(traced: Traced[], started: Set<string> | null): { revived: Effect[]; quiet: Comparison[] } {
  const revived: Effect[] = [];
  const quiet: Comparison[] = [];
  for (const { compare, deferred } of traced) {
    const ran = ({ holder }: Traced['deferred'][number]): boolean => started === null || started.has(holder.join(':'));
    const kept = new Set(compare.map(comparisonKey));
    for (const entry of deferred.filter(ran)) {
      if (entry.effect !== undefined) {
        revived.push(entry.effect);
      } else if (entry.compare !== undefined) {
        kept.add(comparisonKey(entry.compare));
      }
    }
    quiet.push(...deferred.flatMap((entry) => (entry.compare && !kept.has(comparisonKey(entry.compare)) ? [entry.compare] : [])));
  }
  return { revived, quiet };
}

/** Whether an effect is what looking through the value of one of these requests found. */
const answers = (quiet: Comparison[], effect: Effect): boolean =>
  quiet.some(
    ({ target, file, name }) =>
      effect.target === target && effect.file === file && effect.via === 'runtime' && effect.detail.startsWith(`${name} holds `),
  );

/** Lines and branches that no process reached, given to the targets whose functions contain them. */
function gapsOf(traced: Traced[], sessions: HarnessGap[][]): CoverageGap[] {
  const key = (gap: CoverageGap): string =>
    `${gap.file}:${gap.line}:${gap.what}:${gap.column ?? ''}:${gap.side ?? ''}`;
  const [first, ...others] = sessions.map((gaps) => new Map(gaps.map((gap) => [key(gap), gap])));
  const never = first && [...first].filter(([id]) => others.every((gaps) => gaps.has(id))).map(([, gap]) => gap);
  const lineAt = (file: string, line: number): string => `${file}:${line}`;
  return traced.flatMap(({ name, functions, loadOnly }) => {
    const atImport = new Set(loadOnly.map(({ file, line }) => lineAt(file, line)));
    return functions.flatMap(({ file, from, to }): CoverageGap[] => {
      if (never === undefined) {
        // No process lived to report its coverage.
        return [{ target: name, file, line: from, what: 'line' }];
      }
      return never
        .filter((gap) => gap.file === file && gap.line >= from && gap.line <= to)
        // Left out only when the import was seen to run the line and no call ran its function.
        .filter((gap) => !(gap.atImport && atImport.has(lineAt(gap.file, gap.line))))
        .map(({ atImport: _atImport, ...gap }) => ({ ...gap, target: name }));
    });
  });
}

const sameKey = (effect: Effect): string =>
  [effect.target, effect.kind, effect.detail, effect.file, effect.line, effect.via].join('\0');

/**
 * The module values the targets read that other code of the files may change, and those the port
 * would keep its own copy of (references/engine.md section 10).
 */
export async function sharedState(sourceRoot: string, unit: RunRequest['unit']): Promise<SharedState> {
  const targets = unit.targets.map(({ name, file }) => ({ name, file }));
  const request = { root: realpathSync(sourceRoot), files: unit.source.files, targets, shared: true as const };
  return (await inspectSource(request)) as SharedState;
}

async function analyze(sourceRoot: string, files: string[]): Promise<AnalyzedFunction[]> {
  const answer = (await inspectSource({ root: realpathSync(sourceRoot), files })) as { functions: AnalyzedFunction[] };
  return answer.functions;
}

async function run(request: RunRequest): Promise<RunResult> {
  const { unit, calls, coverage, timeoutMs, memoryMb, hashSeed } = request;
  const missing = missingTypes(unit);
  if (missing.length > 0) {
    throw new RunnerError(`types are missing: ${missing.join(', ')}`);
  }
  const root = realpathSync(request.sourceRoot);
  const targets = unit.targets.map(({ name, file }) => ({ name, file }));
  const { targets: traced } = (await inspectSource({ root, files: unit.source.files, targets })) as {
    targets: Traced[];
  };
  // The original is not isolated and the inputs are generated: an effect its source shows is not tried out.
  const found = traced.flatMap((target) => target.effects);
  if (found.length > 0) {
    const effects = [...new Map(found.map((effect) => [sameKey(effect), effect])).values()];
    return { results: [], effects, gaps: [], executed: false };
  }
  // Relative paths the original writes to must not land in the source folder.
  const cwd = mkdtempSync(join(tmpdir(), 'ts-repack-python-run-'));
  // Also what was put off: the worker looks through a value only right after the import.
  const asked = traced.flatMap(({ compare, deferred }) => [
    ...new Map(
      [...deferred.flatMap((entry) => (entry.compare ? [entry.compare] : [])), ...compare].map((entry) => [comparisonKey(entry), entry]),
    ).values(),
  ]);
  try {
    const options: SessionOptions = {
      cwd,
      hashSeed,
      memoryMb,
      load: {
        language: unit.language,
        root,
        files: unit.source.files,
        targets: unit.targets,
        coverage,
        compare: asked,
        traced: traced.map(({ name, from, read, defs }) => {
          const file = unit.targets.find((target) => target.name === name)?.file;
          return { name, file, from, read, defs };
        }),
      },
      calls,
      timeoutMs,
    };
    const session = await runCalls(options);
    let measured = session.gaps;
    let files = session.files;
    let { comparisons, effects: seen } = session;
    // A call that ends its process takes the coverage of the calls before it along; measure without it.
    const fatal = new Set(
      session.results
        .filter(({ observation }) => observation.timeout || observation.crash !== undefined)
        .map(({ id }) => id),
    );
    // A call that ended its process is in no measure.
    const unmeasured = fatal.size > 0 || session.comparisons.length === 0;
    if ((coverage || asked.length > 0) && fatal.size > 0) {
      const again = await runCalls({ ...options, calls: calls.filter((call) => !fatal.has(call.id)) });
      measured = again.gaps;
      files = again.files;
      comparisons = again.comparisons;
      seen = [...seen, ...again.effects];
    }
    const lines = new Map(traced.map(({ name, line }) => [name, line]));
    const { revived, quiet } = settle(traced, unmeasured ? null : session.started);
    const kept = seen.filter((effect) => !answers(quiet, effect));
    const effects = [...kept, ...revived, ...uncompared(asked, comparisons, request.calls.length)].map((effect) => ({
      ...effect,
      line: lines.get(effect.target) ?? effect.line,
    }));
    return {
      results: session.results,
      effects: [...new Map(effects.map((effect) => [sameKey(effect), effect])).values()],
      gaps: coverage ? gapsOf(traced, measured) : [],
      executed: true,
      compared: comparedNames(asked.filter((entry) => !quiet.some((found) => comparisonKey(found) === comparisonKey(entry)))),
      measured: {
        functions: traced.reduce((sum, { functions }) => sum + functions.length, 0),
        files: coverage ? files : 0,
        watching: session.watching,
      },
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export const recorder: Recorder = { analyze, run };
