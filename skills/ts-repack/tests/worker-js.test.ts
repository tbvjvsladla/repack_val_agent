// The port runner and the JavaScript recorder (references/engine.md sections 4, 7 and 8).
import { instrument } from '../src/lang/javascript/probes.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { getRecorder } from '../src/lang/index.ts';
import { analysisLimits } from '../src/lang/limits.ts';
import { moduleStateChanges, recorder } from '../src/lang/javascript.ts';
import type { Call, CallResult, Effect, RunResult } from '../src/lang/types.ts';
import { compareObservations } from '../src/compare.ts';
import { namedFunctions } from '../src/lang/javascript/named.ts';
import { Sources } from '../src/lang/javascript/sources.ts';
import { functionOf } from '../src/lang/javascript/syntax.ts';
import { unseen } from '../src/worker/state.ts';
import { runPort } from '../src/port-runner.ts';
import { classOf } from '../src/worker/class-of.ts';
import { parseCase, type Encoded, type TypeDecl, type Unit } from '../src/schema.ts';

const INT: TypeDecl = { kind: 'int' };
const STRING: TypeDecl = { kind: 'string' };
const BOOL: TypeDecl = { kind: 'bool' };
const INTS: TypeDecl = { kind: 'list', items: INT };

type Signature = { params: [string, TypeDecl][]; returns: TypeDecl; optional?: string[] };

type Fixture = { root: string; sourceRoot: string; unitDir: string; unit: Unit };

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

/** Writes the original and, when given, the port into a fresh temporary folder that the test removes. */
function fixture(
  t: TestContext,
  file: string,
  source: string,
  signatures: Record<string, Signature>,
  port = '',
): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ts-repack-worker-js-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sourceRoot = join(root, 'source');
  const unitDir = join(root, 'unit');
  mkdirSync(sourceRoot);
  mkdirSync(join(unitDir, 'src'), { recursive: true });
  writeFileSync(join(sourceRoot, file), source);
  writeFileSync(join(unitDir, 'package.json'), '{"private":true,"type":"module"}\n');
  writeFileSync(join(unitDir, 'src', 'port.ts'), port);
  const unit: Unit = {
    schema: 1,
    unit: 'unit',
    language: 'javascript',
    source: { root: '../source', files: [file] },
    targets: Object.entries(signatures).map(([name, signature]) => ({
      name,
      file,
      params: signature.params.map(([param, type]) =>
        signature.optional?.includes(param) ? { name: param, type, optional: true as const } : { name: param, type },
      ),
      returns: signature.returns,
    })),
    decisions: [],
  };
  return { root, sourceRoot, unitDir, unit };
}

function calls(...list: [string, ...Encoded[]][]): Call[] {
  return list.map(([target, ...args], index) => ({
    id: `${target}-${String(index + 1).padStart(4, '0')}`,
    target,
    args,
  }));
}

type RunOptions = { coverage?: boolean; hashSeed?: number; timeoutMs?: number };

function record(f: Fixture, list: Call[], options: RunOptions = {}): Promise<RunResult> {
  return recorder.run({
    unit: f.unit,
    unitDir: f.unitDir,
    sourceRoot: f.sourceRoot,
    calls: list,
    hashSeed: options.hashSeed ?? 0,
    coverage: options.coverage ?? false,
    timeoutMs: options.timeoutMs ?? 5000,
    memoryMb: 1024,
  });
}

async function port(f: Fixture, list: Call[], timeoutMs = 5000): Promise<CallResult[]> {
  return (await runPort({ unit: f.unit, unitDir: f.unitDir, calls: list, timeoutMs, memoryMb: 1024 })).results;
}

const observations = (results: CallResult[]) => results.map((result) => result.observation);
const byId = (results: CallResult[]) => new Map(results.map((result) => [result.id, result.observation]));
const base64 = (text: string): string => Buffer.from(text).toString('base64');
const kindsOf = (effects: Effect[], target: string): string[] =>
  [...new Set(effects.filter((effect) => effect.target === target).map((effect) => effect.kind))].sort();

/** The class the recorder writes beside an error that is of the language itself. */
const builtin = (name: string) => ({ name, module: 'builtins' });

test('the recorder returns values in call order, including from calls between functions of the file', async (t) => {
  const f = fixture(
    t,
    'math.mjs',
    lines('export function double(n) { return n * 2; }', 'export function quad(n) { return double(double(n)); }'),
    { double: { params: [['n', INT]], returns: INT }, quad: { params: [['n', INT]], returns: INT } },
  );
  const list = calls(['quad', 3], ['double', -5]);
  const { results, effects, gaps } = await record(f, list);
  assert.deepEqual(results, [
    { id: list[0]?.id, observation: { ok: true, value: 12 } },
    { id: list[1]?.id, observation: { ok: true, value: -10 } },
  ]);
  assert.deepEqual(effects, []);
  assert.deepEqual(gaps, []);
  assert.equal(await getRecorder('javascript'), recorder);
});

test('a CommonJS original is recorded like an ES module', async (t) => {
  const f = fixture(
    t,
    'legacy.cjs',
    lines("'use strict';", "function greet(name) { return 'hi ' + name; }", 'module.exports = { greet };'),
    { greet: { params: [['name', STRING]], returns: STRING } },
  );
  const { results, effects } = await record(f, calls(['greet', 'ada']));
  assert.deepEqual(observations(results), [{ ok: true, value: 'hi ada' }]);
  assert.deepEqual(effects, []);
});

test('thrown errors keep their name and message, and other thrown values are kept as they are', async (t) => {
  const source = lines(
    'export function fail(how) {',
    "  if (how === 'range') { throw new RangeError('out of range'); }",
    "  if (how === 'string') { throw 'boom'; }",
    "  throw { reason: 'no' };",
    '}',
  );
  const signatures = { fail: { params: [['how', STRING]], returns: STRING } } satisfies Record<string, Signature>;
  const f = fixture(t, 'fail.mjs', source, signatures, source.replace('(how)', '(how: string): string'));
  const list = calls(['fail', 'range'], ['fail', 'string'], ['fail', 'object']);
  const expected = [
    { ok: false, error: { kind: 'RangeError', message: 'out of range', own: [] } },
    { ok: false, error: { kind: null, message: '', thrown: 'boom' } },
    { ok: false, error: { kind: null, message: '', thrown: { $object: [['reason', 'no']] } } },
  ];
  const [range, ...others] = expected;
  const recorded = observations((await record(f, list)).results);
  assert.deepEqual(recorded, [{ ...range, error: { ...range?.error, class: builtin('RangeError') } }, ...others]);
  assert.deepEqual(observations(await port(f, list)), expected);
});

test('arguments changed by a call are reported for the original and the port, also when it throws', async (t) => {
  const source = lines(
    'export function push(items, n) {',
    '  items.push(n);',
    "  if (n < 0) { throw new Error('negative'); }",
    '  return items.length;',
    '}',
    'export function size(items) { return items.length; }',
  );
  const f = fixture(
    t,
    'push.mjs',
    source,
    { push: { params: [['items', INTS], ['n', INT]], returns: INT }, size: { params: [['items', INTS]], returns: INT } },
    source.replace('(items, n)', '(items: number[], n: number): number').replace('size(items)', 'size(items: number[])'),
  );
  const list = calls(['push', [1], 2], ['push', [], -1], ['size', [4, 5]]);
  const negative = { kind: 'Error', message: 'negative', own: [] };
  const answers = (error: object) => [
    { ok: true, value: 2, argsAfter: [[1, 2], 2] },
    { ok: false, error, argsAfter: [[-1], -1] },
    { ok: true, value: 2 },
  ];
  const expected = answers(negative);
  assert.deepEqual(observations((await record(f, list)).results), answers({ ...negative, class: builtin('Error') }));
  assert.deepEqual(observations(await port(f, list)), expected);
});

test('returning an argument itself is told apart from returning a copy', async (t) => {
  const source = lines(
    'export function same(items) { return items; }',
    'export function copy(items) { return [...items]; }',
  );
  const signatures = {
    same: { params: [['items', INTS]], returns: INTS },
    copy: { params: [['items', INTS]], returns: INTS },
  } satisfies Record<string, Signature>;
  const f = fixture(t, 'same.mjs', source, signatures, source.replaceAll('(items)', '(items: number[]): number[]'));
  const list = calls(['same', [1, 2]], ['copy', [1, 2]]);
  const expected = [
    { ok: true, value: [1, 2], identity: [[['value'], ['args', 0]]] },
    { ok: true, value: [1, 2] },
  ];
  assert.deepEqual(observations((await record(f, list)).results), expected);
  assert.deepEqual(observations(await port(f, list)), expected);
});

test('stdout and stderr of a call are captured separately and only for that call', async (t) => {
  const source = lines(
    'export function speak(word) {',
    '  if (word) {',
    '    console.log(word);',
    "    process.stderr.write('warn ' + word);",
    '  }',
    '  return word.length;',
    '}',
  );
  const f = fixture(
    t,
    'speak.mjs',
    source,
    { speak: { params: [['word', STRING]], returns: INT } },
    source.replace('(word)', '(word: string): number'),
  );
  const list = calls(['speak', 'é'], ['speak', '']);
  const expected = [
    { ok: true, value: 1, stdout: base64('é\n'), stderr: base64('warn é') },
    { ok: true, value: 0 },
  ];
  assert.deepEqual(observations((await record(f, list)).results), expected);
  assert.deepEqual(observations(await port(f, list)), expected);
});

test('an async function is observed by what it resolves or rejects with', async (t) => {
  const source = lines(
    'export async function later(n) {',
    '  await null;',
    "  if (n < 0) { throw new TypeError('negative'); }",
    '  return n + 1;',
    '}',
  );
  const f = fixture(
    t,
    'later.mjs',
    source,
    { later: { params: [['n', INT]], returns: INT } },
    source.replace('(n)', '(n: number): Promise<number>'),
  );
  const list = calls(['later', 1], ['later', -1]);
  const negative = { kind: 'TypeError', message: 'negative', own: [] };
  const answers = (error: object) => [
    { ok: true, promise: true, value: 2 },
    { ok: false, promise: true, error },
  ];
  const expected = answers(negative);
  assert.deepEqual(observations((await record(f, list)).results), answers({ ...negative, class: builtin('TypeError') }));
  assert.deepEqual(observations(await port(f, list)), expected);
});

test('an infinite loop times out and the following calls still run', async (t) => {
  const source = lines('export function spin(n) {', '  while (n > 0) {}', '  return n;', '}');
  const f = fixture(
    t,
    'spin.mjs',
    source,
    { spin: { params: [['n', INT]], returns: INT } },
    source.replace('(n)', '(n: number): number'),
  );
  const list = calls(['spin', 1], ['spin', 0]);
  const expected = [
    { ok: false, timeout: true },
    { ok: true, value: 0 },
  ];
  assert.deepEqual(observations((await record(f, list, { timeoutMs: 1000 })).results), expected);
  assert.deepEqual(observations(await port(f, list, 1000)), expected);
});

test('an omitted argument leaves the default of the original in place', async (t) => {
  const f = fixture(
    t,
    'join.mjs',
    lines("export function join(a, b = 'B', c = 'C') { return a + b + c; }"),
    { join: { params: [['a', STRING], ['b', STRING], ['c', STRING]], optional: ['b', 'c'], returns: STRING } },
  );
  const omitted = { $omitted: true } as const;
  const { results } = await record(f, calls(['join', 'a', omitted, omitted], ['join', 'a', omitted, 'z']));
  assert.deepEqual(observations(results), [
    { ok: true, value: 'aBC' },
    { ok: true, value: 'aBz' },
  ]);
});

test('file writes, child processes and environment reads of the original are reported as effects', async (t) => {
  const f = fixture(
    t,
    'io.mjs',
    lines(
      "import { writeFileSync } from 'node:fs';",
      "import { execFileSync } from 'node:child_process';",
      "export function note(path) { writeFileSync(path, 'x'); return 1; }",
      "export function child() { return String(execFileSync(process.execPath, ['-v'])); }",
      "export function home() { return process.env.HOME ?? ''; }",
      'export function guarded(flag, path) {',
      "  if (flag) { writeFileSync(path, 'x'); }",
      '  return 0;',
      '}',
    ),
    {
      note: { params: [['path', STRING]], returns: INT },
      child: { params: [], returns: STRING },
      home: { params: [], returns: STRING },
      guarded: { params: [['flag', BOOL], ['path', STRING]], returns: INT },
    },
  );
  const written = join(f.sourceRoot, 'written.txt');
  const { effects } = await record(f, calls(['note', written], ['child'], ['home'], ['guarded', false, written]));
  assert.deepEqual(kindsOf(effects, 'note'), ['fs']);
  assert.deepEqual(kindsOf(effects, 'child'), ['process']);
  assert.deepEqual(kindsOf(effects, 'home'), ['env']);
  // The branch never runs, so only reading the source can find this write.
  assert.deepEqual(kindsOf(effects, 'guarded'), ['fs']);
  assert.ok(effects.some((effect) => effect.target === 'guarded' && effect.via === 'ast' && effect.line === 7));
  assert.ok(effects.every((effect) => effect.file === 'io.mjs' && effect.detail !== ''));
  assert.equal(existsSync(written), false);
  assert.deepEqual(readdirSync(f.sourceRoot), ['io.mjs']);
});

test('a sure change of module state is reported without running the original', async (t) => {
  const none = { params: [], returns: INT } satisfies Signature;
  const f = fixture(
    t,
    'state.mjs',
    lines(
      'let count = 0;',
      'const stats = { hits: 0 };',
      'export function direct() { count += 1; return 0; }',
      'export function aliased() { const s = stats; s.hits += 1; return 0; }',
      'export function global() { globalThis.seen = true; return 0; }',
    ),
    { direct: none, aliased: none, global: none },
  );
  const { effects, executed } = await record(f, calls(['direct'], ['aliased'], ['global']));
  assert.equal(executed, false);
  for (const target of ['direct', 'aliased', 'global']) {
    assert.deepEqual(kindsOf(effects, target), ['module-state'], target);
  }
});

test('a change through another function shows in the comparison; a returned value does not', async (t) => {
  const none = { params: [], returns: INT } satisfies Signature;
  const f = fixture(
    t,
    'state.mjs',
    lines(
      'const stats = { hits: 0 };',
      'const cache = [];',
      'function bump(target) { target.hits += 1; }',
      'export function passed() { bump(stats); return 0; }',
      'export function returned() { return cache; }',
    ),
    { passed: none, returned: { params: [], returns: INTS } },
  );
  const { effects, executed } = await record(f, calls(['passed'], ['returned']));
  assert.equal(executed, true);
  assert.deepEqual(kindsOf(effects, 'passed'), ['module-state']);
  assert.deepEqual(kindsOf(effects, 'returned'), []);
});

test('reading constants and calling pure standard functions is not an effect', async (t) => {
  const f = fixture(
    t,
    'pure.mjs',
    lines(
      'const LIMIT = 10;',
      'const RATES = { a: 1, b: 2 };',
      'export function rate(key) { return Math.min(RATES[key] ?? 0, LIMIT); }',
      'export function show(items) { return JSON.stringify([...items].sort((a, b) => a - b)); }',
    ),
    { rate: { params: [['key', STRING]], returns: INT }, show: { params: [['items', INTS]], returns: STRING } },
  );
  const { results, effects } = await record(f, calls(['rate', 'b'], ['show', [2, 1]]));
  assert.deepEqual(observations(results), [
    { ok: true, value: 2 },
    { ok: true, value: '[1,2]' },
  ]);
  assert.deepEqual(effects, []);
});

test('state that depends on earlier calls stops the original and fails every call of a port', async (t) => {
  const source = lines('let n = 0;', 'export function next(x) { n += 1; return x + n; }');
  const f = fixture(
    t,
    'seq.mjs',
    source,
    { next: { params: [['x', INT]], returns: INT } },
    lines('let n = 0;', 'export function next(x: number): number { n += 1; return x + n; }'),
  );
  const list = calls(['next', 10], ['next', 20]);
  const original = await record(f, list);
  assert.equal(original.executed, false);
  assert.deepEqual(original.results, []);
  assert.deepEqual(kindsOf(original.effects, 'next'), ['module-state']);

  const first = byId(await port(f, list));
  const reversed = byId(await port(f, list.toReversed()));
  const changed = { ok: false, error: { kind: 'ModuleState', message: 'src/port.ts n changed' } };
  assert.deepEqual([...first.values(), ...reversed.values()], [changed, changed, changed, changed]);
});

test('coverage names the lines that no call reached, in the target and the functions it uses', async (t) => {
  const f = fixture(
    t,
    'sign.mjs',
    lines(
      'function word(n) {',
      '  if (n === 0) {',
      "    return 'zero';",
      '  }',
      "  return 'negative';",
      '}',
      'export function sign(n) {',
      '  if (n > 0) {',
      "    return 'positive';",
      '  }',
      '  return word(n);',
      '}',
      'export function unrelated() {',
      '  return 1;',
      '}',
    ),
    { sign: { params: [['n', INT]], returns: STRING } },
  );
  const partial = await record(f, calls(['sign', -1]), { coverage: true });
  assert.ok(partial.gaps.every((gap) => gap.target === 'sign' && gap.file === 'sign.mjs'));
  const missed = partial.gaps.map((gap) => gap.line);
  // Each untaken block spans the line of its `if` through its closing brace.
  assert.ok(missed.some((line) => line >= 2 && line <= 4), `inside word: ${missed}`);
  assert.ok(missed.some((line) => line >= 8 && line <= 10), `inside sign: ${missed}`);
  assert.ok(missed.every((line) => (line >= 2 && line <= 4) || (line >= 8 && line <= 10)), `${missed}`);

  const full = await record(f, calls(['sign', -1], ['sign', 0], ['sign', 1]), { coverage: true });
  assert.deepEqual(full.gaps, []);
});

test('analyze lists functions with their JSDoc types, optional parameters, constants and what is unsupported', async (t) => {
  const f = fixture(
    t,
    'shapes.mjs',
    lines(
      '/**',
      ' * @param {boolean[]} flags',
      ' * @param {string} [label]',
      ' * @returns {string}',
      ' */',
      "export function describe(flags, label = 'total') {",
      "  if (flags.length > 42) { throw new RangeError('too many'); }",
      '  return suffix(label);',
      '}',
      "function suffix(label) { return label + '!sep'; }",
      'export function untyped(a, b) { return a ?? b; }',
      'export function rest(...values) { return values.length; }',
      'export function* steps() { yield 1; }',
      'export function self() { return this.value; }',
    ),
    {},
  );
  const functions = new Map((await recorder.analyze(f.sourceRoot, ['shapes.mjs'])).map((fn) => [fn.name, fn]));

  const describe = functions.get('describe');
  assert.ok(describe);
  assert.equal(describe.file, 'shapes.mjs');
  assert.equal(describe.line, 6);
  assert.equal(describe.unsupported, null);
  assert.deepEqual(describe.params, [
    { name: 'flags', type: { kind: 'list', items: BOOL } },
    { name: 'label', type: STRING, optional: true },
  ]);
  assert.deepEqual(describe.returns, STRING);
  for (const constant of [42, 'too many', 'total', '!sep']) {
    assert.ok(describe.constants.includes(constant), `constant ${constant}`);
  }

  assert.deepEqual(functions.get('untyped')?.params, [
    { name: 'a', type: null },
    { name: 'b', type: null },
  ]);
  assert.equal(functions.get('untyped')?.returns, null);
  for (const name of ['rest', 'steps', 'self']) {
    assert.ok(functions.get(name)?.unsupported, `${name} is unsupported`);
  }
});

test('the port cannot import or read the original, start a process or write a file', async (t) => {
  const none = { params: [], returns: STRING } satisfies Signature;
  const path = { params: [['path', STRING]], returns: STRING } satisfies Signature;
  const f = fixture(
    t,
    'secret.mjs',
    lines('export function secret() { return 42; }'),
    { own: none, imported: path, read: path, spawned: none, wrote: path },
    lines(
      "import { spawnSync } from 'node:child_process';",
      "import { readFileSync, writeFileSync } from 'node:fs';",
      'const code = (error: unknown): string => String((error as { code?: unknown } | undefined)?.code);',
      'export function own(): string {',
      "  return readFileSync(new URL(import.meta.url)).length > 0 ? 'ok' : 'empty';",
      '}',
      'export async function imported(url: string): Promise<string> {',
      "  try { await import(url); return 'ok'; } catch (error) { return code(error); }",
      '}',
      'export function read(path: string): string {',
      "  try { readFileSync(path); return 'ok'; } catch (error) { return code(error); }",
      '}',
      'export function spawned(): string {',
      "  try { const run = spawnSync(process.execPath, ['-v']); return run.error ? code(run.error) : 'ok'; }",
      '  catch (error) { return code(error); }',
      '}',
      'export function wrote(path: string): string {',
      "  try { writeFileSync(path, 'x'); return 'ok'; } catch (error) { return code(error); }",
      '}',
    ),
  );
  const original = join(f.sourceRoot, 'secret.mjs');
  const target = join(f.unitDir, 'src', 'written.txt');
  const results = await port(
    f,
    calls(['own'], ['imported', pathToFileURL(original).href], ['read', original], ['spawned'], ['wrote', target]),
  );
  const denied = { ok: true, value: 'ERR_ACCESS_DENIED' };
  assert.deepEqual(observations(results), [{ ok: true, value: 'ok' }, { ...denied, promise: true }, denied, denied, denied]);
  assert.equal(existsSync(target), false);
});

test('a missing export and a port process that exits are reported per call', async (t) => {
  const f = fixture(
    t,
    'quit.mjs',
    lines('export function quit(n) { return n; }', 'export function gone() { return 1; }'),
    { quit: { params: [['n', INT]], returns: INT }, gone: { params: [], returns: INT } },
    lines('export function quit(n: number): number {', '  if (n > 0) { process.exit(7); }', '  return n;', '}'),
  );
  const [missing, crashed, after] = observations(await port(f, calls(['gone'], ['quit', 1], ['quit', 0])));
  assert.equal(missing?.ok, false);
  assert.match(JSON.stringify(missing), /"kind":"MissingExport"/);
  assert.deepEqual(crashed, { ok: false, ended: 'process.exit(7)' });
  assert.deepEqual(after, { ok: true, value: 0 });
});

/** The static effect kinds of target `f` in `main.mjs`, which may import the other files. */
async function effectsOf(t: TestContext, files: Record<string, string>): Promise<string[]> {
  const f = fixture(t, 'main.mjs', files['main.mjs'] as string, { f: { params: [['k', STRING]], returns: STRING } });
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(f.sourceRoot, name), text);
  }
  f.unit.source.files = Object.keys(files);
  const run = await record(f, calls(['f', 'a']));
  // Only an effect of the source keeps the original from running.
  assert.equal(run.executed, !run.effects.some((effect) => effect.via === 'ast'));
  assert.equal(run.results.length, run.executed ? 1 : 0);
  return [...new Set(run.effects.map((effect) => `${effect.kind}${effect.detail === 'clock' ? ':clock' : ''}`))].sort();
}

const main = (...body: string[]): Record<string, string> => ({ 'main.mjs': lines(...body) });

test('an original with a static effect is not executed, also when only importing it has the effect', async (t) => {
  const source = lines(
    "import { writeFileSync } from 'node:fs';",
    'export function f(k) { if (k === \'w\') { writeFileSync(\'ran.txt\', k); } return k; }',
  );
  assert.deepEqual(await effectsOf(t, { 'main.mjs': source }), ['fs']);
  assert.deepEqual(
    await effectsOf(t, main("fetch('http://127.0.0.1:1/');", 'export function f(k) { return k; }')),
    ['net'],
  );
  assert.deepEqual(await effectsOf(t, main("import 'some-package';", 'export function f(k) { return k; }')), [
    'external',
  ]);
});

test('re-exports are followed, and a name that cannot be found is external', async (t) => {
  const io = lines('export function load(k) { return process.env.HOME ? k : \'\'; }');
  const through = (index: string, entry = "import { load } from './index.mjs';", call = 'load(k)') => ({
    'main.mjs': lines(entry, `export function f(k) { return ${call}; }`),
    'index.mjs': lines(index),
    'io.mjs': io,
  });
  assert.deepEqual(await effectsOf(t, through("export { load } from './io.mjs';")), ['env']);
  assert.deepEqual(await effectsOf(t, through("export * from './io.mjs';")), ['env']);
  assert.deepEqual(await effectsOf(t, through("import { load } from './io.mjs'; export { load };")), ['env']);
  assert.deepEqual(
    await effectsOf(t, through("export * from './io.mjs';", "import * as lib from './index.mjs';", 'lib.load(k)')),
    ['env'],
  );
  assert.deepEqual(
    await effectsOf(t, through("export * as io from './io.mjs';", "import { io } from './index.mjs';", 'io.load(k)')),
    ['env'],
  );
  assert.deepEqual(await effectsOf(t, through("export * from 'some-package';")), ['external']);
});

const CHANGES: Record<string, string[]> = {
  'a chained Map lookup': ["const g = new Map([['a', []]]);", 'export function f(k) { g.get(k)?.push(k); return k; }'],
  'a field of a looked up record': ["const g = new Map([['a', { n: 0 }]]);", 'export function f(k) { g.get(k).n++; return k; }'],
  'a property of a function': [
    'function memo(k) { memo.cache.set(k, k); return k; }',
    'memo.cache = new Map();',
    'export function f(k) { return memo(k); }',
  ],
  'a static array': ['class R { static items = []; }', 'export function f(k) { R.items.push(k); return k; }'],
  'a static Map': ['class R { static m = new Map(); }', 'export function f(k) { R.m.set(k, 1); return k; }'],
  'a static Set': ['class R { static s = new Set(); }', 'export function f(k) { R.s.add(k); return k; }'],
  'this in a static method': [
    'class R { static seen = new Set(); static hits = 0; static add(k) { this.seen.add(k); this.hits += 1; } }',
    'export function f(k) { R.add(k); return k; }',
  ],
  'this in an object method': ['const c = { n: 0, next() { return ++this.n; } };', 'export function f(k) { c.next(); return k; }'],
  'a default parameter': [
    'const log = [];',
    'function add(k, into = log) { into.push(k); return k; }',
    'export function f(k) { return add(k); }',
  ],
  'a logical assignment': ['const r = { list: [] };', 'export function f(k) { let l; l ||= r.list; l.push(k); return k; }'],
  'a loop variable': ['const t = [{ n: 0 }];', 'export function f(k) { for (const row of t) { row.n += 1; } return k; }'],
  'a callback parameter': ['const t = [{ n: 0 }];', 'export function f(k) { t.forEach((row) => { row.n += 1; }); return k; }'],
  'the array a callback receives': ['const t = [1];', 'export function f(k) { t.forEach((x, i, all) => { all[i] = 2; }); return k; }'],
  'a borrowed method': ['const t = [1];', 'export function f(k) { t.push.call(t, 2); return k; }'],
  'a global regular expression': ['const p = /a/g;', 'export function f(k) { return String(p.test(k)); }'],
  'a sticky regular expression': ['const p = /a/y;', 'export function f(k) { return String(p.exec(k)); }'],
  'state inside a closure': [
    'const tick = ((n) => () => ++n)(0);',
    'export function f(k) { tick(); return k; }',
  ],
  'a method of an unknown instance': [
    'class C { n = 0; has() { this.n += 1; return true; } }',
    'const c = new C();',
    'export function f(k) { c.has(); return k; }',
  ],
  'a destructured record': ['const c = { inner: { n: 0 } };', 'export function f(k) { const { inner } = c; inner.n = 1; return k; }'],
};

for (const [name, source] of Object.entries(CHANGES)) {
  test(`module state changed through ${name} is reported`, async (t) => {
    assert.deepEqual(await effectsOf(t, main(...source)), ['module-state']);
  });
}

test('indexing, sizes, iteration, membership and primitive lookups of module values only read them', async (t) => {
  const source = main(
    "const NAMES = ['a', 'b'];",
    'const TABLE = [{ key: \'a\', rate: 1 }];',
    'const RATES = new Map([[\'a\', 1]]);',
    'const GROUPS = { a: [1, 2] };',
    'const SET = new Set([\'a\']);',
    'const SPACE = /\\s+/g;',
    'const WORD = /^a/;',
    'class Limits { static max = 3; static clamp(n) { return Math.min(n, this.max); } }',
    'export function f(k) {',
    '  let total = NAMES.length + NAMES.indexOf(k) + SET.size + RATES.get(k) + Limits.clamp(9) + Limits.max;',
    '  for (const name of NAMES) { total += name.length; }',
    '  for (const row of TABLE) { total += row.rate; }',
    '  for (const [key, rate] of RATES) { total += key.length + rate; }',
    '  for (const n of GROUPS[k] ?? []) { total += n; }',
    '  for (const [key, list] of Object.entries(GROUPS)) { total += key.length + list.length; }',
    '  total += TABLE.find((row) => row.key === k)?.rate ?? 0;',
    '  total += TABLE.map((row) => row.rate).reduce((a, b) => a + b, 0);',
    '  const first = TABLE[0];',
    '  total += first.rate + TABLE.filter((row) => row.rate > 0).length;',
    '  const flags = [NAMES.includes(k), SET.has(k), RATES.has(k), WORD.test(k), k in GROUPS];',
    "  return [...NAMES, k.replace(SPACE, ''), total, ...flags, Object.keys(GROUPS).join()].join();",
    '}',
  );
  assert.deepEqual(await effectsOf(t, source), []);
});

test('reading the clock is an external effect', async (t) => {
  for (const read of ['Date.now()', 'new Date().getTime()', 'Date()', 'performance.now()', 'process.hrtime.bigint()']) {
    assert.deepEqual(await effectsOf(t, main(`export function f(k) { return String(${read}) + k; }`)), ['external:clock'], read);
  }
  assert.deepEqual(await effectsOf(t, main('export function f(k) { return String(new Date(0).getTime()) + k; }')), []);
});

test('moduleStateChanges reads TypeScript and covers every export', (t) => {
  const f = fixture(
    t,
    'port.ts',
    lines(
      'interface Row { n: number }',
      'const rows: Row[] = [{ n: 0 }];',
      "const names: readonly string[] = ['a'] as const;",
      'export function clean(k: string): number { return names.indexOf(k) + (rows[0] as Row).n; }',
      'export function dirty(k: string): string { (rows[0] as Row).n += 1; return k; }',
      'export const made = ((n: number) => () => ++n)(0);',
      'export const table = { add(k: number) { rows.push({ n: k }); } };',
    ),
    {},
  );
  const found = moduleStateChanges(f.sourceRoot, ['port.ts']);
  assert.deepEqual([...new Set(found.map((change) => `${change.file}:${change.line}`))].sort(), [
    'port.ts:5',
    'port.ts:6',
    'port.ts:7',
  ]);
});

test('analyze declares negative and boolean literals, bigint constants and quoted field names', async (t) => {
  const f = fixture(
    t,
    'decl.mjs',
    lines(
      '/** @param {-1|0|true} d @returns {string} */',
      'export function sign(d) { return String(d); }',
      '/** @param {bigint} n @returns {boolean} */',
      'export function big(n) { return n > 123456789012n || n < -5n; }',
      "/** @param {{'content-type': string}} h @returns {string} */",
      "export function header(h) { return h['content-type']; }",
      '/** @param {1n} n @returns {string} */',
      'export function one(n) { return String(n); }',
    ),
    {},
  );
  const found = new Map((await recorder.analyze(f.sourceRoot, ['decl.mjs'])).map((fn) => [fn.name, fn]));
  assert.deepEqual(found.get('sign')?.params[0]?.type, {
    kind: 'union',
    anyOf: [
      { kind: 'literal', value: -1 },
      { kind: 'literal', value: 0 },
      { kind: 'literal', value: true },
    ],
  });
  assert.deepEqual(found.get('big')?.constants.toSorted(), ['-5', '123456789012']);
  assert.deepEqual(found.get('header')?.params[0]?.type, { kind: 'record', fields: [{ name: 'content-type', type: STRING }] });
  assert.equal(found.get('one')?.params[0]?.type, null);
});

test('a promise is told apart from a plain outcome', async (t) => {
  const source = lines('export function twice(n) { return Promise.resolve(n * 2); }');
  const signatures = { twice: { params: [['n', INT]], returns: INT } } satisfies Record<string, Signature>;
  const f = fixture(t, 'twice.mjs', source, signatures, lines('export function twice(n: number): number { return n * 2; }'));
  const list = calls(['twice', 2]);
  const [expected] = observations((await record(f, list)).results);
  const [actual] = observations(await port(f, list));
  assert.ok(expected && actual);
  assert.deepEqual(expected, { ok: true, promise: true, value: 4 });
  const target = f.unit.targets[0];
  assert.ok(target);
  const differences = compareObservations(expected, actual, { target, decisions: [] });
  assert.deepEqual(differences.map((difference) => difference.path), ['promise']);
  const stored = parseCase({ id: 'twice-0001', target: 'twice', args: [2], origin: 'random', expect: expected });
  assert.equal(stored.expect.promise, true);
});

test('strings with line separators and characters split across chunks make the round trip', async (t) => {
  const f = fixture(
    t,
    'echo.mjs',
    lines('export function echo(s) { return s; }'),
    { echo: { params: [['s', STRING]], returns: STRING } },
    lines('export function echo(s: string): string { return s; }'),
  );
  // Larger than a pipe chunk, so that multi-byte characters are cut in two.
  const texts = ['a\u2028b\u2029c\r\n', '한\u2028'.repeat(60_000)];
  const list = calls(...texts.map((text): [string, string] => ['echo', text]));
  const expected = texts.map((value) => ({ ok: true, value }));
  assert.deepEqual(observations((await record(f, list)).results), expected);
  assert.deepEqual(observations(await port(f, list)), expected);
});

test('the port cannot reach builtins, native code, other processes or generated code', async (t) => {
  const none = { params: [], returns: STRING } satisfies Signature;
  const victim = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  t.after(() => victim.kill('SIGKILL'));
  await once(victim, 'spawn');
  const names = ['lookup', 'named', 'binding', 'linked', 'main', 'kill', 'rawKill', 'inspector', 'alias', 'construct'];
  const attempt = (name: string, body: string): string =>
    `export function ${name}(): string { try { ${body}; return 'reached'; } catch { return 'blocked'; } }`;
  const f = fixture(
    t,
    'seal.mjs',
    lines('export function f() {}'),
    Object.fromEntries(names.map((name) => [name, none])),
    lines(
      "import { default as p, getBuiltinModule } from 'node:process';",
      'const host = p as unknown as Record<string, (...args: unknown[]) => unknown> & { mainModule: { require: unknown } };',
      attempt('lookup', "host['getBuiltinModule']!('node:http')"),
      attempt('named', "getBuiltinModule('node:http')"),
      attempt('binding', "host['binding']!('fs')"),
      attempt('linked', "host['_linkedBinding']!('fs')"),
      attempt('main', 'host.mainModule.require'),
      attempt('kill', `host['kill']!(${victim.pid}, 'SIGTERM')`),
      attempt('rawKill', `host['_kill']!(${victim.pid}, 15)`),
      attempt('inspector', "host['_debugProcess']!(p.ppid)"),
      attempt('alias', "const F = (() => 0).constructor as (s: string) => () => unknown; F('return process')()"),
      attempt('construct', "const g = () => 0; new (g.constructor as new (s: string) => () => number)('return 1')()"),
    ),
  );
  const results = await port(f, calls(...names.map((name): [string] => [name])));
  assert.deepEqual(observations(results), names.map(() => ({ ok: true, value: 'blocked' })));
  assert.equal(victim.signalCode, null);
  assert.equal(victim.exitCode, null);
});

test('a port that replaces a built-in cannot hide what it did', async (t) => {
  const signature = { f: { params: [['xs', INTS]], returns: INT } } satisfies Record<string, Signature>;
  const source = lines('export function f(xs) { return 1; }');
  const atLoad = fixture(
    t,
    'a.mjs',
    source,
    signature,
    lines("JSON.stringify = () => '';", 'export function f(xs: number[]): number { xs.push(99); return 1; }'),
  );
  const [loaded] = observations(await port(atLoad, calls(['f', [1]])));
  assert.equal(loaded?.error?.kind, 'LoadError');
  assert.match(loaded?.error?.message ?? '', /JSON\.stringify/);

  const inCall = fixture(
    t,
    'b.mjs',
    source,
    signature,
    lines(
      'export function f(xs: number[]): number {',
      '  if (xs.length === 1) { (Object.prototype as { toJSON?: unknown }).toJSON = () => 0; xs.push(99); }',
      '  return 1;',
      '}',
    ),
  );
  const results = observations(await port(inCall, calls(['f', [1]], ['f', []])));
  assert.equal(results[0]?.error?.kind, 'ReplacedBuiltin');
  assert.deepEqual(results[1], { ok: true, value: 1 });
});

const LATE: Record<string, [string, object]> = {
  'an uncaught exception': ["setImmediate(() => { throw new Error('boom'); });", { ok: false, ended: 'an exception outside the call: Error: boom' }],
  'an exit': ['setImmediate(() => process.exit(7));', { ok: false, ended: 'process.exit(7)' }],
  'an endless loop': ['setImmediate(() => { for (;;) {} });', { ok: false, timeout: true }],
  'a delayed exception': ["setTimeout(() => { throw new Error('late'); }, 50);", { ok: false, ended: 'an exception outside the call: Error: late' }],
  'a rejection nobody handles': ["void Promise.reject(new Error('lost'));", { ok: false, ended: 'an exception outside the call: Error: lost' }],
};

for (const [name, [after, observation]] of Object.entries(LATE)) {
  test(`${name} after the last call of a port is reported`, async (t) => {
    const f = fixture(
      t,
      'late.mjs',
      lines('export function answer() { return 42; }'),
      { answer: { params: [], returns: INT } },
      lines(`export function answer(): number { ${after} return 42; }`),
    );
    const results = observations(await port(f, calls(['answer']), 1500));
    // A crash before the reply is read is the call's own; either way the value must not stand.
    assert.deepEqual(results, [observation]);
  });
}

test('an original that fails after its last call cannot be recorded', async (t) => {
  const f = fixture(
    t,
    'late.mjs',
    lines("export function answer() { setImmediate(() => { throw new Error('boom'); }); return 42; }"),
    { answer: { params: [], returns: INT } },
  );
  await assert.rejects(record(f, calls(['answer'])), /after its last call/);
});

test('coverage names the missing side of an if and a loop that never ran zero times', async (t) => {
  const f = fixture(
    t,
    'branch.mjs',
    lines(
      'const STEPS = [1];',
      'export function f(x) {',
      '  let y = 0;',
      '  if (x > 0) {',
      '    y = 1;',
      '  }',
      '  for (let i = 0; i < x; i++) y += i;',
      '  outer: for (const s of STEPS) {',
      '    if (s) continue outer;',
      '  }',
      '  while (y > 99) y -= 1',
      '  return y',
      '}',
    ),
    { f: { params: [['x', INT]], returns: INT } },
  );
  const gaps = async (...args: number[]) =>
    (await record(f, calls(...args.map((x): [string, number] => ['f', x])), { coverage: true })).gaps
      .map((gap) => `${gap.line}:${gap.what}`)
      .sort();
  // Line 9's `if` is always true and line 11's loop never runs.
  assert.deepEqual(await gaps(5), ['11:branch', '4:branch', '7:branch', '9:branch']);
  assert.deepEqual(await gaps(5, 0), ['11:branch', '9:branch']);
  assert.deepEqual(readdirSync(f.sourceRoot), ['branch.mjs']);
});

test('the memory limit holds for the original and the port, and a run without it is refused', async (t) => {
  const body = (signature: string) =>
    lines(`export function hold${signature} { return new ArrayBuffer(n).byteLength > 0 ? 1 : 0; }`);
  const f = fixture(t, 'big.mjs', body('(n)'), { hold: { params: [['n', INT]], returns: INT } }, body('(n: number): number'));
  const list = calls(['hold', 1536 * 1024 * 1024], ['hold', 8]);
  const expected = [
    { ok: false, error: { kind: 'RangeError', message: 'Array buffer allocation failed', own: [] } },
    { ok: true, value: 1 },
  ];
  // Only the recorder marks a limit: it is what decides about the original.
  const [beyond, within] = expected;
  const error = { kind: 'RangeError', message: 'Array buffer allocation failed', class: builtin('RangeError'), own: [] };
  assert.deepEqual(observations((await record(f, list)).results), [{ ...beyond, error, limit: true }, within]);
  assert.deepEqual(observations(await port(f, list)), expected);

  const path = process.env['PATH'];
  process.env['PATH'] = f.root;
  try {
    await assert.rejects(port(f, list), /worker process failed/);
    await assert.rejects(record(f, list), /worker process failed/);
  } finally {
    process.env['PATH'] = path;
  }
});

// Each of these was a line that could be broken without any test noticing.

/** The observation of `f(1)` on a port; the original is not run. */
async function portAnswer(t: TestContext, source: string): Promise<CallResult['observation']> {
  const signatures = { f: { params: [['n', INT]], returns: INT } } satisfies Record<string, Signature>;
  const f = fixture(t, 'm.mjs', 'export function f(n) { return n; }\n', signatures, source);
  const [result] = await port(f, calls(['f', 1]));
  assert.ok(result);
  return result.observation;
}

const CHANGING: Record<string, string> = {
  'a URL': "const u = new URL('http://a/');\nexport function f(n: number): number {\n  u.search = String(n);\n  return n;\n}\n",
  'a typed array': 'const b = new Uint8Array(4);\nexport function f(n: number): number {\n  b[0] = n;\n  return n;\n}\n',
  'a Date': 'const d = new Date(0);\nexport function f(n: number): number {\n  d.setTime(n);\n  return n;\n}\n',
  URLSearchParams: "const q = new URLSearchParams();\nexport function f(n: number): number {\n  q.append('n', String(n));\n  return n;\n}\n",
  'the extensibility of an object': 'const o = { a: 1 };\nexport function f(n: number): number {\n  Object.preventExtensions(o);\n  return n;\n}\n',
  'a property of a top-level function':
    'function g(): void {}\nexport function f(n: number): number {\n  (g as unknown as { seen: number }).seen = n;\n  return n;\n}\n',
  'a var of a top-level block':
    '{\n  var seen: number[] = [];\n}\nexport function f(n: number): number {\n  seen.push(n);\n  return n;\n}\n',
  'the pattern of a regular expression':
    'const re = /a/;\nexport function f(n: number): number {\n  (re as unknown as { compile(p: string): void }).compile(\'b\');\n  return n;\n}\n',
};

for (const [what, source] of Object.entries(CHANGING)) {
  test(`a port that changes ${what} between calls is seen`, async (t) => {
    assert.equal((await portAnswer(t, source)).error?.kind, 'ModuleState');
  });
}

test('a thrown function is not taken for another thrown function', async (t) => {
  const observation = await portAnswer(t, 'export function f(n: number): number {\n  throw () => n;\n}\n');
  assert.match(observation.unsupported ?? '', /a function/);
});

test('the encoding argument of a write decides which bytes were written', async (t) => {
  const observation = await portAnswer(
    t,
    "export function f(n: number): number {\n  process.stdout.write('6869', 'hex');\n  return n;\n}\n",
  );
  assert.equal(observation.stdout, base64('hi'));
});

test('a port cannot undo the seal on process', async (t) => {
  const tries = [
    "import { _linkedBinding } from 'node:process';\n_linkedBinding('fs');",
    "Object.defineProperty(process, 'dlopen', { value: () => 1 });",
    "Object.defineProperty(process, 'mainModule', { value: 1 });",
    "import { kill } from 'node:process';\nkill(process.pid, 0);",
    // `node:module` is already loaded by the worker, so its named imports need to be brought along.
    "import { register } from 'node:module';\nregister('data:text/javascript,');",
  ];
  for (const source of tries) {
    const [first = '', ...rest] = source.split('\n');
    const head = first.startsWith('import') ? `${first}\n` : '';
    const body = head === '' ? source : rest.join('\n');
    const observation = await portAnswer(t, `${head}export function f(n: number): number {\n  ${body}\n  return n;\n}\n`);
    assert.equal(observation.ok, false, source);
    assert.match(observation.error?.message ?? '', /may not use (process|module)|redefine property/, source);
  }
});

test('the omitted trailing arguments, and only they, are left out of a call of the original', async (t) => {
  const signatures = { f: { params: [['a', INT], ['b', INT], ['c', INT]], returns: INT, optional: ['b', 'c'] } } satisfies Record<
    string,
    Signature
  >;
  const f = fixture(t, 'm.mjs', 'export function f(a, b = 100, c = 1000) { return a + b + c; }\n', signatures);
  const { results } = await record(f, calls(['f', 1, 2, { $omitted: true }]));
  assert.deepEqual(observations(results), [{ ok: true, value: 1003 }]);
});

test('a global that a call replaces is an effect', async (t) => {
  const source = lines(
    'const top = function () { return this; };',
    'module.exports.f = (n) => { top().parseInt = Number; return n; };',
  );
  const f = fixture(t, 'm.cjs', source, { f: { params: [['n', INT]], returns: INT } });
  const { effects, executed } = await record(f, calls(['f', 1]));
  assert.equal(executed, true);
  assert.ok(effects.some((effect) => effect.via === 'runtime' && effect.detail === 'global parseInt changed'), JSON.stringify(effects));
});

test('an access that the sandbox refuses is an effect', async (t) => {
  const source = lines(
    'const top = function () { return this; };',
    "module.exports.f = (n) => { top().process.getBuiltinModule('fs').readFileSync('/etc/hostname'); return n; };",
  );
  const f = fixture(t, 'm.cjs', source, { f: { params: [['n', INT]], returns: INT } });
  const { effects, executed } = await record(f, calls(['f', 1]));
  assert.equal(executed, true);
  assert.ok(effects.some((effect) => effect.kind === 'fs' && effect.via === 'runtime'), JSON.stringify(effects));
});

test('an unreached block of one character is a gap', async (t) => {
  // The block after the loop is a space, the one character and a space.
  const source = 'export function f(n, x) { for (;;) { return 1; } x }\n';
  const f = fixture(t, 'm.mjs', source, { f: { params: [['n', INT], ['x', INT]], returns: INT } });
  const { gaps } = await record(f, calls(['f', 1, 2]), { coverage: true });
  assert.deepEqual(gaps.map(({ line, what }) => [line, what]), [[1, 'branch']]);
});

// Reading refuses most of these forms today, so what `coverage` would ask for is checked on its own.
test('a value used without saying which member is meant names every function it holds', (t) => {
  const source = lines(
    'const h = { g(n) { return n; }, k(n) { return n; } };',
    'const run = (o, n) => o.g(n);',
    'export function byName(n) { return h.g(n); }',
    'export function byKey(n, key) { return h[key](n); }',
    'export function handedOn(n) { return run(h, n); }',
    'export function destructured(n) { const { g } = h; return g(n); }',
  );
  const f = fixture(t, 'm.mjs', source, {});
  const sources = new Sources(f.sourceRoot, ['m.mjs']);
  const [file] = sources.files.values();
  assert.ok(file);
  const methods = (name: string): string[] => {
    const start = functionOf(sources.exports(file).get(name) as ts.Node) as ts.Node;
    return [...namedFunctions(sources, [start])]
      .filter(ts.isMethodDeclaration)
      .map((method) => method.name.getText())
      .sort();
  };
  assert.deepEqual(methods('byName'), ['g']);
  assert.deepEqual(methods('destructured'), ['g']);
  assert.deepEqual(methods('byKey'), ['g', 'k']);
  assert.deepEqual(methods('handedOn'), ['g', 'k']);
});

class Kept {}

test('the values whose state the comparison sees are the listed kinds', () => {
  const cycle: unknown[] = [1];
  cycle.push(cycle);
  const listed = [
    1, 'a', 2n, Symbol('s'), null, undefined, cycle, { a: [1] }, Object.create(null), new Map([[{}, [1]]]),
    new Set([[1]]), new Date(0), new Uint8Array(2), new Float64Array(2), new ArrayBuffer(2), /a/g,
  ];
  for (const value of listed) {
    assert.equal(unseen(value), null);
  }
});

test('any other value is named, also deep inside a listed one, without running its code', () => {
  let ran = 0;
  const getter = { get zero() { return (ran += 1); } };
  const trap = new Proxy({}, { ownKeys: () => ((ran += 1), []) });
  const disguised = Object.setPrototypeOf(new WeakMap(), Object.prototype) as object;
  class Listed extends Array {}
  const hidden: [unknown, string][] = [
    [() => 0, 'a function'],
    [{ add: Math.abs.bind(null) }, 'a function'],
    [getter, 'a function'],
    [[new Map([[1, getter]])], 'a function'],
    [new Set([new Kept()]), 'an object of Kept'],
    [new Map([[new Kept(), 1]]), 'an object of Kept'],
    [trap, 'a Proxy'],
    [new WeakMap(), 'an object of WeakMap'],
    [disguised, 'an object of an unknown kind'],
    [new Listed(), 'an object of Listed'],
    [Buffer.from('a'), 'an object of Buffer'],
    [new DataView(new ArrayBuffer(1)), 'an object of DataView'],
    [new TextDecoder(), 'an object of TextDecoder'],
    [[1][Symbol.iterator](), 'an object of an unknown kind'],
  ];
  for (const [value, what] of hidden) {
    assert.equal(unseen(value), what);
  }
  assert.equal(ran, 0);
});

test('a loop needs its zero run unless the name it runs over means a filled const array there', () => {
  const file = 'const items = [1, 2];\n';
  const loop = 'for (const v of items) { r = v; }';
  const counted = (code: string): number => instrument('m.js', `${file}${code}\n`, 0).probes.loops.length;
  const filled = [
    `function f() { let r; ${loop} return r; }`,
    `function f(other) { let r; ${loop} return r; }`,
    `function f() { let r; const items = [3]; ${loop} return r; }`,
    `function f() { let r; if (r) { ${loop} } return r; }`,
  ];
  const open = [
    `function f(items) { let r; ${loop} return r; }`,
    `function f({ items }) { let r; ${loop} return r; }`,
    `function f(x) { let r; const items = x; ${loop} return r; }`,
    `function f(x) { let r; let items = [3]; items = x; ${loop} return r; }`,
    `function f(x) { let r; const [items] = x; ${loop} return r; }`,
    `function f(x) { let r; { ${loop} } if (x) { var items = x; } return r; }`,
    `function f(x) { let r; for (const items of x) { ${loop} } return r; }`,
    `function f(x) { let r; try { x(); } catch (items) { ${loop} } return r; }`,
  ];
  for (const code of filled) {
    assert.equal(counted(code), 0, code);
  }
  for (const code of open) {
    assert.equal(counted(code) > 0, true, code);
  }
});

test('M-19: stops reading a source that takes too long, and says so', async (t) => {
  const many = Array.from({ length: 3000 }, (_, at) => `export function f${at}(n) { return n + ${at}; }\n`).join('');
  const f = fixture(t, 'many.mjs', many, { f0: { params: [['n', INT]], returns: INT } });
  const limits = { ...analysisLimits };
  t.after(() => Object.assign(analysisLimits, limits));
  analysisLimits.timeoutMs = 1;
  await assert.rejects(recorder.analyze(f.sourceRoot, ['many.mjs']), /reading the JavaScript source did not finish within 1 ms/);
  const request = { unit: f.unit, unitDir: f.unitDir, sourceRoot: f.sourceRoot, calls: [], hashSeed: 1, coverage: false };
  await assert.rejects(recorder.run({ ...request, timeoutMs: 5000, memoryMb: 1024 }), /did not finish within 1 ms/);
});

test('a class is the one the runtime places the thrown one at, whatever other text reads the same', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ts-repack-class-of-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const declared = 'export class A extends Error {}';
  const texts = {
    'listed.mjs': lines(`// Callers catch this one: ${declared}`, `export const doc = "class A extends Error {}";`, declared),
    'twins.mjs': lines('export const first = (() => {', 'class A extends Error {}', 'return A;', '})();', 'export const second = (() => {', 'class A extends Error {}', 'return A;', '})();'),
    'other.mjs': lines(declared),
  };
  const files = new Map<string, { file: string; text: string; probes: undefined }>();
  const modules: Record<string, Record<string, new () => Error>> = {};
  for (const [file, text] of Object.entries(texts)) {
    const url = pathToFileURL(join(root, file)).href;
    writeFileSync(join(root, file), text);
    modules[file] = await import(url);
    // `other.mjs` stands for a dependency: it is loaded and is no source of the unit.
    if (file !== 'other.mjs') {
      files.set(url, { file, text, probes: undefined });
    }
  }
  const placed = (file: string, name: string) => classOf(new (modules[file]![name]!)(), files);
  const listed = texts['listed.mjs'];
  assert.deepEqual(placed('listed.mjs', 'A'), { name: 'A', file: 'listed.mjs', end: listed.length - 1 });
  const twins = texts['twins.mjs'];
  assert.deepEqual(placed('twins.mjs', 'second'), { name: 'A', file: 'twins.mjs', end: twins.lastIndexOf('{}') + 2 });
  assert.deepEqual(placed('twins.mjs', 'first'), { name: 'A', file: 'twins.mjs', end: twins.indexOf('{}') + 2 });
  assert.deepEqual(placed('other.mjs', 'A'), { name: 'A' });
  let node: unknown;
  try {
    Buffer.from('a', 'nope' as BufferEncoding);
  } catch (error: unknown) {
    node = error;
  }
  assert.deepEqual(classOf(node as Error, files), { name: 'TypeError', module: 'builtins' });
  // A class that inherits a built-in one by hand is not that one, whatever it says its constructor is.
  for (const constructor of [{}, { constructor: { value: Error } }]) {
    const prototype = Object.create(Error.prototype, constructor) as object;
    assert.deepEqual(classOf(Object.setPrototypeOf(new Error('x'), prototype) as Error, files), { name: '', hidden: true });
  }
});

test('a module constant that an operation made is a primitive, and leaves a function as one', (t) => {
  const handsOut = (...declarations: string[]): number[] => {
    const f = fixture(t, 'port.ts', lines(...declarations, 'export function f(k: number): unknown { return k > 0 ? D : k; }'), {});
    return moduleStateChanges(f.sourceRoot, ['port.ts']).map((change) => change.line);
  };
  for (const made of [
    ['const D = Math.floor(172800.5);'],
    ['const A = 2;', 'const D = -A;'],
    ["const D = Number('172800');"],
    ["const D = Number.parseInt('2a300', 16);"],
    ["const NAMES = ['a'];", 'const D = NAMES.length * 86400;'],
    ['const T = { day: 1 };', 'const D = T.day * 2;'],
    ["const D = 'AB-C'.toLowerCase();"],
    ["const S = 'ab';", 'const D = S.slice(1).padStart(4);'],
    ['const A = 2n;', 'const D = Number(A * 2n);'],
    ['const h1 = Math.imul(7, 3);', 'const D = h1 ^ (h1 >>> 13);'],
    ['const x = [1];', 'const pair = [x.length, x.length];', 'const D = pair.length;'],
  ]) {
    assert.deepEqual(handsOut(...made), [], made.join(' '));
  }
  for (const made of [
    ['const cond = true;', 'const D = cond && [];'],
    ['const x: number[] | null = null;', 'const D = x ?? {};'],
    ['const Number = (n: string) => [n];', "const D = Number('1');"],
    ["const D = 'a,b'.split(',');"],
    ['const A = [1];', 'const D = [A, A];'],
    ['const S = { toLowerCase: () => [1] };', 'const D = S.toLowerCase();'],
  ]) {
    assert.notDeepEqual(handsOut(...made), [], made.join(' '));
  }
});

const filled = (...body: string[]): Record<string, string> =>
  main('const config = { base: 5 };', ...body, 'export function f(k) { return k + config.base; }');

test('what code of the load reads into a module value is an effect of the targets that read it', async (t) => {
  const forms: Record<string, Record<string, string>> = {
    'a statement': filled('config.base = Date.now();'),
    'a variable': main('let base = 0;', 'base = Date.now();', 'export function f(k) { return k + base; }'),
    'a loader of a variable': main('let base = 0;', 'function load() { base = Date.now(); }', 'load();', 'export function f(k) { return k + base; }'),
    'a loader of an object': filled('function load() { config.base = Date.now(); }', 'load();'),
    'an exported loader': filled('export function load() { config.base = process.env.BASE; }', 'load();'),
    'called where written': filled('(() => { config.base = Date.now(); })();'),
    'handed over': filled('function fill(o) { o.base = Date.now(); }', 'fill(config);'),
    'a value handed over': filled('function fill(o, v) { o.base = v; }', 'fill(config, Date.now());'),
    'a local handed on': filled('function fill(o, v) { o.base = v; }', 'function init() { const now = Date.now(); fill(config, now); }', 'init();'),
    'a callback': filled("['HOME'].forEach((key) => { config[key] = process.env[key]; });"),
    'what is walked': filled('Object.keys(process.env).forEach((key) => { config[key] = 1; });'),
    'a method': filled('const loader = { load() { config.base = Date.now(); } };', 'loader.load();'),
    'a condition': filled('if (process.env.DEBUG) { config.base = 1; }'),
    'assigned from a call': filled('function now() { return Date.now(); }', 'Object.assign(config, { base: now() });'),
    'through another value': filled('const state = {};', 'function first() { state.now = Date.now(); }', 'function second() { config.base = state.now; }', 'first();', 'second();'),
    'made at load': main('let config = null;', 'config = {};', 'config.base = Date.now();', 'export function f(k) { return k + config.base; }'),
  };
  const missed: string[] = [];
  for (const [name, files] of Object.entries(forms)) {
    const effects = await effectsOf(t, files);
    if (!effects.some((effect) => effect === 'env' || effect === 'external:clock')) {
      missed.push(`${name}: ${effects.join()}`);
    }
  }
  assert.deepEqual(missed, []);
});

test('a load that fills a module value without reading outside is no effect', async (t) => {
  const forms: Record<string, Record<string, string>> = {
    'a pure loader': filled('function load() { config.base = Math.max(1, 2); }', 'load();'),
    'pure values handed over': filled('function fill(o, v) { o.base = v * 2; }', 'fill(config, 21);'),
    'a clock that is only printed': filled('const started = Date.now();', 'if (Date.now() < started) { console.log(started, config, Date.now()); }'),
    'another function reads': filled(
      "function banner() { const home = process.env.HOME; if (home === '') { console.log(home); } }",
      'function fill(o) { o.base = 1; }',
      'function setup(o) { fill(o); banner(); }',
      'setup(config);',
      'banner();',
    ),
    'nobody calls it at load': filled('export function refresh() { config.base = Date.now(); }'),
    'only named': filled('function refresh() { config.base = Date.now(); }', 'export const hooks = [refresh, () => { config.base = Date.now(); }];'),
    'under the main guard': filled('if (import.meta.main) { config.base = Date.now(); }'),
  };
  const refused: string[] = [];
  for (const [name, files] of Object.entries(forms)) {
    const effects = await effectsOf(t, files);
    if (effects.length > 0) {
      refused.push(`${name}: ${effects.join()}`);
    }
  }
  assert.deepEqual(refused, []);
});

test('statements of a filling function that only speak are no source of the value', async (t) => {
  // The write keeps the original from running: the worker takes no output while a file is loaded.
  const marked = ["import fs from 'node:fs';", "fs.writeFileSync('mark', '');"];
  const register = (...body: string[]): Record<string, string> =>
    filled(...marked, 'function register(k) {', ...body, '}', "register('base');");
  const forms: Record<string, Record<string, string>> = {
    'a message': register("console.debug('register', k);", 'config[k] = 1;'),
    'a timed builder': register('const start = performance.now();', 'config[k] = 1;', "console.log('built in', performance.now() - start);"),
    'a time kept for the message': register('const start = Date.now();', 'config[k] = 1;', 'let took = Date.now() - start;', 'took /= 1000;', 'console.info(`${k}: ${took}`);'),
    'under a condition': register('if (process.env.DEBUG) {', 'console.log(k);', '} else if (Date.now() > 0) console.warn(k.toUpperCase());', 'config[k] = 1;'),
    'last in a try': register('try {', 'config[k] = 1;', "console.log('done', k);", '} catch { config[k] = 2; }'),
    'a plain message before a change in a try': register('try {', "console.log('a');", 'config[k] = 5;', '} catch { config[k] = 2; }'),
    'a top-level loop': filled(...marked, "for (const k of ['base']) {", 'config[k] = 1;', 'console.log(k, Date.now());', '}'),
  };
  const refused: string[] = [];
  for (const [name, files] of Object.entries(forms)) {
    const effects = await effectsOf(t, files);
    if (effects.join() !== 'fs') {
      refused.push(`${name}: ${effects.join()}`);
    }
  }
  assert.deepEqual(refused, []);
  const reaching: Record<string, Record<string, string>> = {
    'an early return': register('if (process.env.X) return;', 'config[k] = 1;'),
    'an early return after a message': register('if (process.env.X) {', 'console.log(k);', 'return;', '}', 'config[k] = 1;'),
    'a flag': register('const big = Date.now() > 1;', 'console.log(big);', 'if (big) config[k] = 2;'),
    'a key': register("const name = process.env.X ?? k;", 'console.log(name);', 'config[name] = 1;'),
    'a try': register('try {', 'console.log(process.env.X.length);', 'config[k] = 1;', '} catch { config[k] = 2; }'),
    'a message that changes a local': register('const data = [];', 'console.log(data.push(Date.now()));', 'config[k] = data[0];'),
    'a message that assigns a name': register('let now = 0;', 'console.log((now = Date.now()));', 'config[k] = now;'),
    'a change in a message': register('console.log(Object.assign(config, { base: Date.now() }));'),
    'a change in a condition': register('if ((config.at = Date.now())) console.log(k);'),
    'another console': register('const console = { log(value) { config[k] = value; } };', 'console.log(Date.now());'),
  };
  const missed: string[] = [];
  for (const [name, files] of Object.entries(reaching)) {
    const effects = await effectsOf(t, files);
    if (!effects.some((effect) => effect === 'env' || effect === 'external:clock')) {
      missed.push(`${name}: ${effects.join()}`);
    }
  }
  assert.deepEqual(missed, []);
});

test('handing a filled table to a call that only speaks is no change of it', async (t) => {
  // As above, the write keeps an original that would print while it is loaded from running.
  const loaded = (...body: string[]): Record<string, string> => filled("import fs from 'node:fs';", "fs.writeFileSync('mark', '');", ...body);
  const refused: string[] = [];
  for (const [name, files] of Object.entries({
    'a message': loaded('config.base = 5;', "console.log('built', config);"),
    'a message under a condition': loaded('config.base = 5;', 'if (process.env.DEBUG_X) console.log(config);'),
    'in a filling function': loaded('function load() {', 'config.base = 5;', 'if (Date.now() > 0) { console.debug(config); }', '}', 'load();'),
  })) {
    const effects = await effectsOf(t, files);
    if (effects.join() !== 'fs') {
      refused.push(`${name}: ${effects.join()}`);
    }
  }
  assert.deepEqual(refused, []);
  const handed = await effectsOf(t, filled('if (process.env.DEBUG_X) { unknown(config); }'));
  assert.ok(handed.includes('env'), handed.join());
});

test('a static field set during the load by a call is filled then', async (t) => {
  const set = (...body: string[]): Record<string, string> =>
    main('class Config { static BASE = 5; static DEBUG = 0; }', 'class Other { static BASE = 1; }', ...body, 'export function f(k) { return k + Config.BASE; }');
  const missed: string[] = [];
  for (const [name, files] of Object.entries({
    'defineProperty': set("Object.defineProperty(Config, 'BASE', { value: Date.now() });"),
    'Reflect.set': set("Reflect.set(Config, 'BASE', process.env.BASE);"),
    'Object.assign': set('Object.assign(Config, { BASE: Date.now() });'),
    'over the environment': set('for (const [k, v] of Object.entries(process.env)) { if (k in Config) Reflect.set(Config, k, Number(v)); }'),
    'in a loader': set("function load() { Object.defineProperty(Config, 'BASE', { value: Date.now() }); }", 'load();'),
    'in a loader that is given the class': set("function load(target) { Reflect.set(target, 'BASE', Date.now()); }", 'load(Config);'),
    'in a static method': main('class Config { static BASE = 5; static load() { Reflect.set(this, "BASE", Date.now()); } }', 'Config.load();', 'export function f(k) { return k + Config.BASE; }'),
    'another name of the class': set('const Alias = Config;', "Reflect.set(Alias, 'BASE', Date.now());"),
  })) {
    const effects = await effectsOf(t, files);
    if (!effects.some((effect) => effect === 'env' || effect === 'external:clock')) {
      missed.push(`${name}: ${effects.join()}`);
    }
  }
  assert.deepEqual(missed, []);
  const refused: string[] = [];
  for (const [name, files] of Object.entries({
    'pure values': set('for (const [k, v] of Object.entries({ BASE: 5 })) { Reflect.set(Config, k, v); }'),
    'another class': set("Reflect.set(Other, 'BASE', Date.now());"),
    'another field': set("Reflect.set(Config, 'DEBUG', Date.now());"),
  })) {
    const effects = await effectsOf(t, files);
    if (effects.length > 0) {
      refused.push(`${name}: ${effects.join()}`);
    }
  }
  assert.deepEqual(refused, []);
});

test('the statements of a class of a function and a message that may fail inside a try are read', async (t) => {
  const loaded = (...body: string[]): Record<string, string> => filled('function load() {', ...body, '}', 'load();');
  const tried = (...body: string[]): Record<string, string> =>
    filled('function load() {', ...body, '}', 'try { load(); } catch { config.base = 2; }');
  const missed: string[] = [];
  for (const [name, files] of Object.entries({
    'a class of a function': loaded('class Local { static rate = Number(process.env.R ?? 5); }', 'config.base = Local.rate;'),
    'a static block': loaded('class Local { static rate; static { const at = Date.now(); Local.rate = at; } }', 'config.base = Local.rate;'),
    'a message in a function a try calls': tried('console.log(process.env.X.length);', 'config.base = 1;'),
    'a message last in a function a try calls': tried('config.base = 1;', 'console.log(process.env.X.length);'),
    'a function further down': filled('const show = () => { console.log(process.env.X.length); };', 'function load() { show(); config.base = 1; }', 'try { load(); } catch { config.base = 2; }'),
    'a message last in a try': filled('try {', 'config.base = 1;', 'console.log(process.env.X.length);', '} catch { config.base = 2; }'),
    'a condition': tried('if (process.env.X.length) console.log(1);', 'config.base = 1;'),
    'a kept value': tried('const at = process.env.X.length;', 'console.log(at);', 'config.base = 1;'),
    'a promise that is caught': filled('async function load() { console.log(process.env.X.length); config.base = 1; }', 'load().catch(() => { config.base = 2; });'),
  })) {
    const effects = await effectsOf(t, files);
    if (!effects.some((effect) => effect === 'env' || effect === 'external:clock')) {
      missed.push(`${name}: ${effects.join()}`);
    }
  }
  assert.deepEqual(missed, []);
});

// A4-2: `.length` and `.size` were taken for counts whatever held them.
test('an object under the name length or size is module state like any other', (t) => {
  const changed = (...declarations: string[]): number[] => {
    const f = fixture(t, 'port.ts', lines(...declarations), {});
    return moduleStateChanges(f.sourceRoot, ['port.ts']).map((change) => change.line);
  };
  const stats = 'const STATS = { size: { big: 0 } };';
  const run = (...body: string[]): string => `export function f(s: string): number { ${body.join(' ')} return s.length; }`;
  for (const form of [
    [stats, 'const seen = STATS.size;', run('if (s.length > 5000) { seen.big += 1; }', 'if (seen.big > 1) { return 0; }')],
    [stats, run('const seen = STATS.size;', 'if (s.length > 5000) { seen.big += 1; }')],
    [stats, run('STATS.size.big += 1;')],
    [stats, 'function bump(o: typeof STATS): void { o.size.big += 1; }', run('bump(STATS);')],
    ['const reg = { size: new Map<string, number>() };', run('reg.size.set(s, 1);')],
    ['const LIMITS: { length: string[] } = { length: [] };', run('LIMITS.length.push(s);')],
    ...[
      run('const t = S.size;', 't[0]!.big += 1;'),
      run('for (const o of S.size) { o.big += 1; }'),
      run('Object.assign(S.size, [{ big: 2 }]);'),
      run('const [o] = [...S.size];', 'o!.big += 1;'),
      run('bump(S.size);'),
    ].map((use) => ['function make() { return { size: [{ big: 0 }] }; }', 'const S = make();', 'function bump(o: { big: number }[]): void { o[0]!.big += 1; }', use]),
  ]) {
    assert.notDeepEqual(changed(...form), [], form.join(' '));
  }
  for (const form of [
    ["const NAMES = ['a'];", 'const D = NAMES.length;', run('if (D > 0) { return D; }')],
    ['const ROWS = [{ n: 1 }];', run('if (ROWS.length > 0) { return ROWS.length; }')],
    ["const SEEN = new Set(['a']);", 'const D = SEEN.size;', run('if (SEEN.size > 0) { return D; }')],
    ["const WORDS = 'a b'.split(' ').map((w) => w);", 'const D = WORDS.length;', run('return D;')],
    ["const WIDE = ['a', 'b'].join(',');", 'const D = WIDE.length;', run('return D;')],
    ['const CONF = { size: 5, more: { a: 1 } };', 'const D = CONF.size;', run('return D + CONF.size;')],
    [run('return s.length.toString().length;')],
    ['const ROWS = [[1, 2], [3]];', run('const n = ROWS[s.length % 2]!.length;', 'if (n > 1) { return n; }')],
    ['function make() { return { size: 2 }; }', 'const S = make();', run('if (S.size > 1) { return S.size * 2; }')],
  ]) {
    assert.deepEqual(changed(...form), [], form.join(' '));
  }
});
