// The port runner and the JavaScript recorder (references/engine.md sections 4, 7 and 8).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { getRecorder } from '../src/lang/index.ts';
import { recorder } from '../src/lang/javascript.ts';
import type { Call, CallResult, Effect, RunResult } from '../src/lang/types.ts';
import { runPort } from '../src/port-runner.ts';
import type { Encoded, TypeDecl, Unit } from '../src/schema.ts';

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

function port(f: Fixture, list: Call[], timeoutMs = 5000): Promise<CallResult[]> {
  return runPort({ unit: f.unit, unitDir: f.unitDir, calls: list, timeoutMs, memoryMb: 1024 });
}

const observations = (results: CallResult[]) => results.map((result) => result.observation);
const byId = (results: CallResult[]) => new Map(results.map((result) => [result.id, result.observation]));
const base64 = (text: string): string => Buffer.from(text).toString('base64');
const kindsOf = (effects: Effect[], target: string): string[] =>
  [...new Set(effects.filter((effect) => effect.target === target).map((effect) => effect.kind))].sort();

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
    { ok: false, error: { kind: 'RangeError', message: 'out of range' } },
    { ok: false, error: { kind: null, message: '', thrown: 'boom' } },
    { ok: false, error: { kind: null, message: '', thrown: { $object: [['reason', 'no']] } } },
  ];
  assert.deepEqual(observations((await record(f, list)).results), expected);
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
  const expected = [
    { ok: true, value: 2, argsAfter: [[1, 2], 2] },
    { ok: false, error: { kind: 'Error', message: 'negative' }, argsAfter: [[-1], -1] },
    { ok: true, value: 2 },
  ];
  assert.deepEqual(observations((await record(f, list)).results), expected);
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
  const expected = [
    { ok: true, value: 2 },
    { ok: false, error: { kind: 'TypeError', message: 'negative' } },
  ];
  assert.deepEqual(observations((await record(f, list)).results), expected);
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

test('changes to module state are reported, including through another function, an alias or a return', async (t) => {
  const none = { params: [], returns: INT } satisfies Signature;
  const f = fixture(
    t,
    'state.mjs',
    lines(
      'let count = 0;',
      'const stats = { hits: 0 };',
      'const cache = [];',
      'function bump(target) { target.hits += 1; }',
      'export function direct() { count += 1; return 0; }',
      'export function passed() { bump(stats); return 0; }',
      'export function aliased() { const s = stats; s.hits += 1; return 0; }',
      'export function returned() { return cache; }',
      'export function global() { globalThis.seen = true; return 0; }',
    ),
    { direct: none, passed: none, aliased: none, returned: { params: [], returns: INTS }, global: none },
  );
  const { effects } = await record(f, calls(['direct'], ['passed'], ['aliased'], ['returned'], ['global']));
  for (const target of ['direct', 'passed', 'aliased', 'returned', 'global']) {
    assert.deepEqual(kindsOf(effects, target), ['module-state'], target);
  }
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

test('an original that depends on earlier calls answers differently when the calls are reversed', async (t) => {
  const f = fixture(
    t,
    'seq.mjs',
    lines('let n = 0;', 'export function next(x) { n += 1; return x + n; }'),
    { next: { params: [['x', INT]], returns: INT } },
  );
  const list = calls(['next', 10], ['next', 20]);
  const first = byId((await record(f, list, { hashSeed: 1 })).results);
  const again = byId((await record(f, list, { hashSeed: 1 })).results);
  const reversed = byId((await record(f, list.toReversed(), { hashSeed: 2 })).results);
  assert.deepEqual(again, first);
  assert.deepEqual([...first.values()], [{ ok: true, value: 11 }, { ok: true, value: 22 }]);
  assert.deepEqual(reversed.get('next-0001'), { ok: true, value: 12 });
  assert.deepEqual(reversed.get('next-0002'), { ok: true, value: 21 });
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
  assert.deepEqual(observations(results), [{ ok: true, value: 'ok' }, denied, denied, denied, denied]);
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
  assert.deepEqual(crashed, { ok: false, error: { kind: 'crash', message: '7' } });
  assert.deepEqual(after, { ok: true, value: 0 });
});
