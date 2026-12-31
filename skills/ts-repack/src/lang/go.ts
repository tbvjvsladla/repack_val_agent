// The recorder of Go originals (references/engine.md sections 2.2, 7 and 8). The source is
// read by the Go program in `go/analyze`; the calls run in a test binary that `go test -overlay`
// builds from the package of the target and the harness in `go/harness`, behind the guard of
// `go/guard`, which limits what the binary may change.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { missingTypes, type Encoded, type Observation, type Target, type ValuePath } from '../schema.ts';
import { canonical } from '../values.ts';
import type { AnalyzedFunction, Call, CallResult, CoverageGap, Effect, Recorder, RunRequest, RunResult, SharedState } from './types.ts';
import { workerArgs, skippedResult, Endings } from '../protocol.ts';
import { analysisLimits } from './limits.ts';
import { RunnerError } from './types.ts';

interface Span {
  name: string;
  file: string;
  from: number;
  to: number;
}

interface Described extends AnalyzedFunction {
  effects: Omit<Effect, 'target' | 'via'>[];
  reach: Span[];
  /** Where other functions change a package variable that this one reads. */
  changes: { name: string; file: string; line: number; how?: string }[];
}

interface Package {
  dir: string;
  name: string;
  importPath: string;
  testFiles: string[] | null;
  moduleDir: string;
  modulePath: string;
}

interface Report {
  packages: Package[];
  functions: Described[];
}

/** The test binary of one package and what it takes to run it. */
interface Binary {
  path: string;
  cwd: string;
}

/** What one process of a binary left behind. */
interface Run {
  results: CallResult[];
  /** The count of each block, when the process lived to write its coverage. */
  profile: string | null;
}

/** Starting the binary is not a call, so it gets at least this long. */
const MIN_START_TIMEOUT_MS = 30_000;
const POLL_MS = 10;
const HARNESS_TEST = 'TestTsRepackHarness';
/** The directory the harness package has inside the module, in the overlay only. */
const HARNESS_DIR = 'zz_tsrepack_harness';
/** How long the output of a harness that ended is still read. */
const DRAIN_MS = 500;
/** What the Go runtime says, of the analyzer or of the `go list` it runs, when its memory is limited. */
const OUT_OF_MEMORY = /out of memory|cannot allocate memory|failed to create new OS thread/;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

const here = (path: string): string => fileURLToPath(new URL(`./go/${path}`, import.meta.url));
const execute = promisify(execFile);

/** Runs a program so that it dies with the engine, as the workers do (engine.md 7.5). */
const tied = (command: string[], options: { cwd?: string; env: NodeJS.ProcessEnv }) =>
  execute('setpriv', workerArgs(command), { ...options, maxBuffer: 256 * 1024 * 1024 });

/** Runs a `go` command with the environment of the caller. */
async function go(args: string[], cwd: string, input?: string): Promise<string> {
  // cgo would need a C compiler, and its thread stacks count against the memory limit.
  const env = { ...process.env, CGO_ENABLED: '0' };
  const running = tied(['go', ...args], { cwd, env });
  running.child.stdin?.end(input);
  try {
    return (await running).stdout;
  } catch (error: unknown) {
    const { stderr, stdout } = error as { stderr?: string; stdout?: string };
    throw new RunnerError(`go ${args[0]} failed in ${cwd}: ${stderr || stdout || String(error)}`, { cause: error });
  }
}

/** The harness processes and temporary folders that must not outlive the engine. */
const harnesses = new Set<ChildProcess>();
const folders = new Set<string>();

/** Ends a harness together with every process it started. */
function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) {
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error: unknown) {
    // No process is left in the group.
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw error;
    }
  }
}

function abandon(): void {
  harnesses.forEach(killGroup);
  folders.forEach((folder) => rmSync(folder, { recursive: true, force: true }));
}

function abandonOnSignal(signal: NodeJS.Signals): void {
  abandon();
  unwatch();
  // Without another listener the signal ends the engine as it would have.
  if (process.listenerCount(signal) === 0) {
    process.kill(process.pid, signal);
  }
}

function unwatch(): void {
  process.off('exit', abandon);
  SIGNALS.forEach((signal) => process.off(signal, abandonOnSignal));
}

async function withTemp<T>(use: (folder: string) => Promise<T>): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), 'ts-repack-go-run-'));
  if (folders.size === 0) {
    process.on('exit', abandon);
    SIGNALS.forEach((signal) => process.on(signal, abandonOnSignal));
  }
  folders.add(folder);
  try {
    return await use(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
    folders.delete(folder);
    if (folders.size === 0) {
      unwatch();
    }
  }
}

/** Builds a program of the engine in a module of its own, so that no `go.mod` around it applies. */
async function buildOwn(program: 'analyze' | 'guard', folder: string): Promise<string> {
  const sources = join(folder, program);
  mkdirSync(sources);
  for (const name of readdirSync(here(program))) {
    writeFileSync(join(sources, name), readFileSync(here(`${program}/${name}`)));
  }
  writeFileSync(join(sources, 'go.mod'), `module tsrepack${program}\n\ngo 1.22\n`);
  const binary = join(folder, `${program}.bin`);
  await go(['build', '-o', binary, '.'], sources);
  return binary;
}

/** Only the tests set these: a Landlock ABI lower than that of the kernel. */
export const guardSettings: { abi?: number } = {};

const UNGUARDED =
  'the original ran without protection against file writes: Landlock cannot be used here (the kernel has none or refuses its calls), so only reading the source kept it from your files';

/** The guard as it is run, and what a run has to say when the kernel cannot back it. */
interface Guard {
  command: string[];
  unguarded?: string;
}

async function buildGuard(folder: string): Promise<Guard> {
  const binary = await buildOwn('guard', folder);
  const command = [binary, ...(guardSettings.abi === undefined ? [] : [`-abi=${guardSettings.abi}`])];
  try {
    const { stdout } = await tied([...command, 'probe'], { env: process.env });
    return stdout.trim() === '0' ? { command, unguarded: UNGUARDED } : { command };
  } catch (error: unknown) {
    throw new RunnerError((error as { stderr?: string }).stderr?.trim() || String(error), { cause: error });
  }
}

async function inspectSources(root: string, files: string[]): Promise<Report> {
  return withTemp(async (folder) => {
    const binary = await buildOwn('analyze', folder);
    const { timeoutMs, memoryMb } = analysisLimits;
    const limited = ['prlimit', `--data=${memoryMb * 1024 * 1024}`, '--', binary];
    const running = tied(limited, { env: { ...process.env, CGO_ENABLED: '0' } });
    running.child.stdin?.end(JSON.stringify({ root, files, timeoutMs }));
    try {
      return JSON.parse((await running).stdout) as Report;
    } catch (error: unknown) {
      const { stderr, signal } = error as { stderr?: string; signal?: string };
      // A limit that the runtime cannot even start under leaves nothing but the signal.
      const silent = signal && !stderr ? `the analyzer ended with ${signal}; its memory is limited to ${memoryMb} MiB` : '';
      const said = silent || stderr || String(error);
      const why = OUT_OF_MEMORY.test(said) ? `reading the Go source needed more than ${memoryMb} MiB` : said;
      throw new RunnerError(`cannot read the Go source: ${why}`, { cause: error });
    }
  });
}

async function analyze(sourceRoot: string, files: string[]): Promise<AnalyzedFunction[]> {
  const { functions } = await inspectSources(realpathSync(sourceRoot), files);
  return functions.map(({ effects: _effects, reach: _reach, changes: _changes, ...found }) => found);
}

/**
 * The package variables the targets read that other functions change. A Go original is not connected,
 * so there is nothing a port would be handed in its place (references/engine.md section 10).
 */
export async function sharedState(sourceRoot: string, unit: RunRequest['unit']): Promise<SharedState> {
  const { functions } = await inspectSources(realpathSync(sourceRoot), unit.source.files);
  const changes = unit.targets.flatMap((target) => {
    const found = functions.find((entry) => entry.name === target.name && entry.file === target.file);
    return (found?.changes ?? []).map((entry) => ({ target: target.name, ...entry }));
  });
  return { changes, leaves: [], kept: [] };
}

/** The harness joins the package through an overlay that also hides the tests the package has. */
async function build(
  found: Package,
  targets: string[],
  folder: string,
  coverPackages: string[] | null,
): Promise<Binary> {
  mkdirSync(folder);
  const replace: Record<string, string> = {};
  for (const name of found.testFiles ?? []) {
    replace[join(found.dir, name)] = '';
  }
  const add = (at: string, name: string, text: string | Buffer): void => {
    const path = join(folder, name);
    writeFileSync(path, text);
    replace[join(at, name)] = path;
  };
  for (const name of readdirSync(here('harness'))) {
    add(join(found.moduleDir, HARNESS_DIR), name, readFileSync(here(`harness/${name}`)));
  }
  // The file of the package uses no predeclared name, which the package could have redeclared.
  const table = targets.map((target) => `\ttsrepackharness.Target(${JSON.stringify(target)}, ${target})\n`).join('');
  const imported = JSON.stringify(`${found.modulePath}/${HARNESS_DIR}`);
  add(
    found.dir,
    'zz_tsrepack_targets_test.go',
    `package ${found.name}\n\nimport (\n\ttsrepackharness ${imported}\n\ttsrepacktesting "testing"\n)\n\n` +
      `func ${HARNESS_TEST}(tsrepackT *tsrepacktesting.T) {\n${table}\ttsrepackharness.Run(tsrepackT)\n}\n`,
  );
  const overlay = join(folder, 'overlay.json');
  writeFileSync(overlay, JSON.stringify({ Replace: replace }));
  const path = join(folder, 'harness.test');
  const cover = coverPackages === null ? [] : ['-cover', `-coverpkg=${coverPackages.join(',')}`];
  // vet enters the folder of each package, and the folder of the harness exists only in the overlay.
  await go(['test', '-c', '-vet=off', '-overlay', overlay, ...cover, '-o', path, '.'], found.dir);
  return { path, cwd: folder };
}

/** The complete lines a file has gained since the last read. */
class Lines {
  readonly #file: number;
  #position = 0;
  #rest = Buffer.alloc(0);

  constructor(path: string) {
    this.#file = openSync(path, 'r');
  }

  read(): string[] {
    const chunk = Buffer.alloc(65_536);
    for (let size = readSync(this.#file, chunk, 0, chunk.length, this.#position); size > 0; ) {
      this.#position += size;
      this.#rest = Buffer.concat([this.#rest, chunk.subarray(0, size)]);
      size = readSync(this.#file, chunk, 0, chunk.length, this.#position);
    }
    const end = this.#rest.lastIndexOf(10);
    if (end < 0) {
      return [];
    }
    const lines = this.#rest.toString('utf8', 0, end).split('\n');
    this.#rest = this.#rest.subarray(end + 1);
    return lines;
  }

  close(): void {
    closeSync(this.#file);
  }
}

/**
 * Runs the calls in one process until they are done, one of them exceeds its time, or the
 * process dies; `results` then ends with that call.
 */
async function runProcess(
  guard: Guard,
  binary: Binary,
  targets: Record<string, unknown>,
  calls: Call[],
  request: RunRequest,
  coverage: boolean,
): Promise<Run> {
  const input = join(binary.cwd, 'request.json');
  const output = join(binary.cwd, 'results.jsonl');
  const profile = join(binary.cwd, 'cover.out');
  writeFileSync(input, JSON.stringify({ targets, calls }));
  writeFileSync(output, '');
  rmSync(profile, { force: true });
  const limit = `--data=${request.memoryMb * 1024 * 1024}`;
  const flags = [`-test.run=^${HARNESS_TEST}$`, '-test.timeout=0', ...(coverage ? [`-test.coverprofile=${profile}`] : [])];
  // The guard comes before the limit of the memory: it is of the engine, not of the original.
  const guarded = [...guard.command, 'run', binary.cwd, 'prlimit', limit, '--', binary.path, ...flags];
  const child = spawn('setpriv', workerArgs(guarded), {
    cwd: binary.cwd,
    env: {
      PATH: process.env['PATH'],
      HOME: binary.cwd,
      TMPDIR: binary.cwd,
      LANG: 'C.UTF-8',
      // Only a goal for the collector: it keeps garbage of earlier calls from reaching the limit.
      GOMEMLIMIT: `${Math.ceil(request.memoryMb / 2)}MiB`,
      TSREPACK_PARENT: String(process.pid),
      TSREPACK_REQUEST: input,
      TSREPACK_RESULTS: output,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    // A group of its own, so that what the original starts can be ended with it.
    detached: true,
  });
  harnesses.add(child);
  let said = '';
  const hear = (chunk: string): void => {
    said = (said + chunk).slice(0, 4000);
  };
  child.stdout.setEncoding('utf8').on('data', hear);
  child.stderr.setEncoding('utf8').on('data', hear);
  const ended = new Promise<string>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(String(code ?? signal)));
  });
  const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
  let status: string | null = null;
  // The rejection is taken by the `await` below; this only records that the process ended.
  void ended.then((value) => (status = value), () => (status = 'error'));

  const lines = new Lines(output);
  const results: CallResult[] = [];
  let ready = false;
  let deadline = Date.now() + Math.max(request.timeoutMs, MIN_START_TIMEOUT_MS);
  let timedOut = false;
  try {
    while (!timedOut) {
      const finished = status !== null;
      for (const line of lines.read()) {
        const reply = JSON.parse(line) as { ready?: true; id: string; observation: Observation };
        if (reply.ready) {
          ready = true;
        } else {
          results.push({ id: reply.id, observation: normalized(reply.observation) });
        }
        deadline = Date.now() + request.timeoutMs;
      }
      if (finished) {
        break;
      }
      timedOut = Date.now() > deadline;
      if (!timedOut) {
        await sleep(POLL_MS);
      }
    }
  } finally {
    killGroup(child);
    harnesses.delete(child);
    lines.close();
  }
  const exit = await ended;
  // A process that left the group may hold the pipes for ever.
  await Promise.race([closed, sleep(DRAIN_MS, undefined, { ref: false })]);
  child.stdout.destroy();
  child.stderr.destroy();
  if (/^(prlimit|setpriv):/.test(said)) {
    throw new RunnerError(`cannot limit the memory of the original: ${said.trim()}`);
  }
  if (!ready && said.startsWith('ts-repack guard: ')) {
    throw new RunnerError(said.trim());
  }
  if (!ready) {
    throw new RunnerError(`the harness did not start (${timedOut ? 'timeout' : exit}): ${said.trim()}`);
  }
  const unfinished = calls[results.length];
  if (unfinished !== undefined) {
    const observation: Observation = timedOut
      ? { ok: false, timeout: true }
      : death(exit, said);
    results.push({ id: unfinished.id, observation });
  }
  const complete = unfinished === undefined && !timedOut && exit === '0';
  if (unfinished === undefined && !timedOut && exit !== '0') {
    throw new RunnerError(`the harness failed with ${exit}: ${said.trim()}`);
  }
  return { results, profile: coverage && complete ? readFileSync(profile, 'utf8') : null };
}

/**
 * A process that ran out of something dies by a signal or a fatal error of the runtime; a panic
 * outside the call or an exit is the doing of the code.
 */
function death(exit: string, said: string): Observation {
  // The crash output of the runtime does not always repeat its `fatal error:` line.
  if (!/^\d+$/.test(exit) || /fatal error: |out of memory|cannot allocate memory|runtime\.(throw|fatal)\(/.test(said)) {
    return { ok: false, crash: exit };
  }
  const panic = /^panic: .*$/m.exec(said)?.[0] ?? (/^panic\(/m.test(said) ? 'a panic outside the call' : undefined);
  return { ok: false, ended: panic ?? `exit with ${exit}` };
}

/** Runs all calls of one binary, going on in a new process after a call that ended one. */
async function runCalls(
  guard: Guard,
  binary: Binary,
  targets: Record<string, unknown>,
  calls: Call[],
  request: RunRequest,
): Promise<{ results: CallResult[]; profiles: string[] }> {
  const results: CallResult[] = [];
  const profiles: string[] = [];
  let fatal = false;
  const endings = new Endings(calls, true);
  while (results.length < calls.length) {
    const next = calls[results.length] as Call;
    if (endings.stopped(next.target)) {
      results.push(skippedResult(next));
      continue;
    }
    // Up to the next call that is not to be made.
    const rest = calls.slice(results.length);
    const stop = rest.findIndex((call) => endings.stopped(call.target));
    const run = await runProcess(guard, binary, targets, stop < 0 ? rest : rest.slice(0, stop), request, request.coverage);
    results.push(...run.results);
    if (run.profile !== null) {
      profiles.push(run.profile);
    }
    const last = run.results.at(-1)?.observation;
    // Only the last call of a process can have ended it.
    if (last?.timeout === true || last?.crash !== undefined || last?.ended !== undefined) {
      endings.note((calls[results.length - 1] as Call).target);
      fatal = true;
    }
  }
  // A process that died took the coverage of the calls before it along; measure without those calls.
  if (request.coverage && fatal) {
    const safe = calls.filter((_, index) => {
      const observation = results[index]?.observation;
      return !observation?.timeout && observation?.crash === undefined && observation?.ended === undefined;
    });
    const again = await runProcess(guard, binary, targets, safe, request, true);
    if (again.profile !== null) {
      profiles.push(again.profile);
    }
  }
  return { results, profiles };
}

/** The harness writes values in its own order and number text; this gives the contracted form. */
function normalizedValue(value: Encoded): Encoded {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(normalizedValue);
  }
  if ('$float' in value) {
    const text = value.$float;
    return { $float: text === '-0' ? text : String(Number(text)) };
  }
  if ('$tuple' in value) {
    return { $tuple: value.$tuple.map(normalizedValue) };
  }
  if ('$object' in value) {
    return { $object: value.$object.map(([name, item]) => [name, normalizedValue(item)]) };
  }
  if ('$dict' in value) {
    const entries = value.$dict.map(([key, item]): [string, [Encoded, Encoded]] => {
      const written = normalizedValue(key);
      return [canonical(written), [written, normalizedValue(item)]];
    });
    entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return { $dict: entries.map(([, entry]) => entry) };
  }
  return value;
}

type RawPath = (string | number | { key: Encoded })[];

const pathOf = (path: RawPath): ValuePath =>
  path.map((step) => (typeof step === 'object' ? canonical(normalizedValue(step.key)) : step));

function normalized(observation: Observation): Observation {
  const { value, argsAfter, error, identity } = observation;
  if (value !== undefined) {
    observation.value = normalizedValue(value);
  }
  if (argsAfter !== undefined) {
    observation.argsAfter = argsAfter.map(normalizedValue);
  }
  if (error?.partial !== undefined) {
    error.partial = normalizedValue(error.partial);
  }
  if (identity !== undefined) {
    const paths = (identity as unknown as [RawPath, RawPath | null][]).map(
      ([after, before]): [ValuePath, ValuePath | null] => [pathOf(after), before && pathOf(before)],
    );
    const key = ([path]: [ValuePath, ValuePath | null]): string => JSON.stringify(path);
    observation.identity = paths.sort((left, right) => (key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0));
  }
  return observation;
}

/** The blocks of the reached functions that no process ran, as the line where each one starts. */
function gapsOf(
  traced: { target: Target; found: Described }[],
  root: string,
  packages: Package[],
  profiles: string[],
): CoverageGap[] {
  const folders = new Map(packages.map((entry) => [entry.importPath, entry.dir]));
  const counts = new Map<string, { path: string; line: number; column: number; count: number }>();
  for (const line of profiles.flatMap((profile) => profile.split('\n'))) {
    // `<import path>/<file>:<line>.<column>,<line>.<column> <statements> <count>`
    const [, path, start, column, statements, count] = /^(.+):(\d+)\.(\d+),\d+\.\d+ (\d+) (\d+)$/.exec(line) ?? [];
    if (path === undefined || statements === '0') {
      continue;
    }
    const block = line.slice(0, line.indexOf(' '));
    const seen = counts.get(block)?.count ?? 0;
    counts.set(block, { path, line: Number(start), column: Number(column), count: seen + Number(count) });
  }
  // A block belongs to a file of the report by the folder of its package and its base name.
  return traced.flatMap(({ target, found }) => {
    const gaps = new Map<string, CoverageGap>();
    for (const span of found.reach) {
      // A literal inside a function that ran may not have run; the other way round cannot be.
      let unrun: CoverageGap['unrun'];
      const gap = (line: number, column?: number): void => {
        const place = { ...(column === undefined ? {} : { column }), ...(unrun && { unrun }) };
        gaps.set(`${span.file}:${line}:${column ?? ''}`, { target: target.name, file: span.file, line, what: 'line', ...place });
      };
      if (profiles.length === 0) {
        // No process lived to report its coverage.
        gap(span.from);
        continue;
      }
      const inSpan = [...counts.values()].filter((block) => {
        const folder = folders.get(posix.dirname(block.path));
        const file = folder === undefined ? undefined : join(folder, posix.basename(block.path));
        return file === join(root, span.file) && block.line >= span.from && block.line <= span.to;
      });
      if (inSpan.every((block) => block.count === 0)) {
        unrun = { name: span.name, from: span.from, to: span.to };
      }
      for (const block of inSpan.filter((found) => found.count === 0)) {
        gap(block.line, block.column);
      }
    }
    return [...gaps.values()];
  });
}

/** `judged` is false only for the tests of the guard, which run what reading the source refuses. */
async function runRead(request: RunRequest, judged: boolean): Promise<RunResult> {
  const { unit, calls, coverage } = request;
  const missing = missingTypes(unit);
  if (missing.length > 0) {
    throw new RunnerError(`types are missing: ${missing.join(', ')}`);
  }
  const root = realpathSync(request.sourceRoot);
  const report = await inspectSources(root, unit.source.files);
  const traced = unit.targets.map((target) => {
    const found = report.functions.find((entry) => entry.name === target.name && entry.file === target.file);
    if (found === undefined || found.unsupported !== null) {
      const why = found?.unsupported ?? 'no such function';
      throw new RunnerError(`cannot call ${target.name} of ${target.file}: ${why}`);
    }
    const dir = join(root, posix.dirname(target.file));
    return { target, found, dir };
  });
  const effects = traced.flatMap(({ target, found }) =>
    found.effects.map((effect): Effect => ({ target: target.name, ...effect, via: 'ast' })),
  );
  // The guard stops only a part of what a call can reach outside, so such a call is not started.
  if (judged && effects.length > 0) {
    return { results: [], effects, gaps: [], executed: false };
  }
  const results = new Map<string, CallResult>();
  const profiles: string[] = [];
  let unguarded: string | undefined;
  await withTemp(async (folder) => {
    const guard = await buildGuard(folder);
    unguarded = guard.unguarded;
    const covered = coverage ? report.packages.map((entry) => entry.importPath) : null;
    for (const [index, found] of report.packages.entries()) {
      const own = traced.filter((entry) => entry.dir === found.dir).map((entry) => entry.target);
      const names = new Set(own.map((target) => target.name));
      const batch = calls.filter((call) => names.has(call.target));
      if (batch.length === 0) {
        continue;
      }
      const binary = await build(found, [...names], join(folder, String(index)), covered);
      const targets = Object.fromEntries(
        own.map((target) => [
          target.name,
          { params: target.params.map((param) => param.type), returns: target.returns },
        ]),
      );
      const ran = await runCalls(guard, binary, targets, batch, request);
      ran.results.forEach((result) => results.set(result.id, result));
      profiles.push(...ran.profiles);
    }
  });
  return {
    results: calls.map((call) => results.get(call.id) as CallResult),
    effects,
    gaps: coverage ? gapsOf(traced, root, report.packages, profiles) : [],
    executed: true,
    ...(unguarded !== undefined && { unguarded }),
    measured: {
      functions: traced.reduce((sum, { found }) => sum + found.reach.length, 0),
      files: new Set(profiles.flatMap((profile) => profile.split('\n').flatMap((line) => /^(.+):\d+\./.exec(line)?.[1] ?? []))).size,
      // Go has no watch of the calls while they run.
      watching: null,
    },
  };
}

export const runUnjudged = (request: RunRequest): Promise<RunResult> => runRead(request, false);

export const recorder: Recorder = { analyze, run: (request) => runRead(request, true) };
