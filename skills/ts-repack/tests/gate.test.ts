// The commands and the verdict of references/engine.md sections 3.4, 9, 10 (marker block) and 12.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSource } from '../src/checks/source.ts';
import { checkTypes } from '../src/checks/types.ts';
import { runGate, type Parts } from '../src/gate.ts';
import { generateInputs } from '../src/inputs.ts';
import { getRecorder } from '../src/lang/index.ts';
import type { CallResult, Recorder, RunRequest, RunResult } from '../src/lang/types.ts';
import { runPort, type PortRun } from '../src/port-runner.ts';
import { constantsOf } from '../src/original.ts';

interface Report {
  schema: number;
  kind: string;
  name: string;
  passed: boolean;
  created: string;
  engine: { version: string; node: string };
  seed: number;
  checks: { name: string; outcome: string; summary: string; details: string[] }[];
  targets: { name: string; status: string; cases: number; fresh: number; exhaustive: boolean }[];
  decisions: unknown[];
}

interface MarkerModule {
  stripMarker(bytes: Uint8Array): Uint8Array;
  appendMarker(bytes: Uint8Array, comment: '#' | '//', unit: string, body: string): Uint8Array;
}

// Not a literal specifier, so `tsc` stays usable for other modules while src/marker.ts is absent.
async function markerModule(): Promise<MarkerModule> {
  const specifier = new URL('../src/marker.ts', import.meta.url).href;
  return (await import(specifier)) as MarkerModule;
}

const CHECKS = [
  'drift',
  'cases',
  'effects',
  'determinism',
  'coverage',
  'replay',
  'fresh',
  'source',
  'types',
  'representation',
];

const INT = { kind: 'int', min: -1000, max: 1000 };
const STRING = { kind: 'string' };
const BOOL = { kind: 'bool' };
const FLOAT = { kind: 'float' };

const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

function cli(args: string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', timeout: 120_000 });
}

function write(path: string, text: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const hasGo = spawnSync('go', ['version']).status === 0;
// With TS_REPACK_REQUIRE_GO=1 a missing go is not skipped: the Go tests then fail.
const skipGo = !hasGo && process.env['TS_REPACK_REQUIRE_GO'] !== '1' && 'go is not on PATH';

function tempDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'ts-repack-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

interface Signature {
  file?: string;
  params: [string, object][];
  returns: object;
}

interface Fixture {
  language?: 'python' | 'javascript' | 'go';
  source: Record<string, string>;
  targets: Record<string, Signature>;
  port: string;
  decisions?: object[];
}

/** Writes `<temp>/source` and `<temp>/unit` and returns both folders. */
function fixture(t: TestContext, spec: Fixture): { source: string; unit: string } {
  const root = tempDir(t);
  const source = join(root, 'source');
  const unit = join(root, 'unit');
  // A go.mod belongs to the tree, not to the files of the unit.
  const files = Object.keys(spec.source).filter((file) => file !== 'go.mod');
  for (const [file, text] of Object.entries(spec.source)) {
    write(join(source, file), text);
  }
  const unitJson = {
    schema: 1,
    unit: 'unit',
    language: spec.language ?? 'python',
    source: { root: '../source', files },
    targets: Object.entries(spec.targets).map(([name, signature]) => ({
      name,
      file: signature.file ?? files[0],
      params: signature.params.map(([param, type]) => ({ name: param, type })),
      returns: signature.returns,
    })),
    decisions: spec.decisions ?? [],
  };
  write(join(unit, 'unit.json'), `${JSON.stringify(unitJson)}\n`);
  write(join(unit, 'package.json'), '{"private":true,"type":"module"}\n');
  write(join(unit, 'src', 'port.ts'), spec.port);
  return { source, unit };
}

/** Records the unit, with `inputs` (target and arguments per entry) as the only inputs when given. */
function record(unit: string, inputs?: [string, ...unknown[]][], expected = 0): void {
  const args = ['record', unit, '--seed', '1'];
  if (inputs !== undefined) {
    const file = join(dirname(unit), 'inputs.jsonl');
    write(file, inputs.map(([target, ...list]) => `${JSON.stringify({ target, args: list })}\n`).join(''));
    args.push('--inputs', file, '--only-inputs');
  }
  const result = cli(args);
  assert.equal(result.status, expected, `record: ${result.stdout}${result.stderr}`);
}

/** Runs `gate --json` and checks that the exit code, the verdict and `gate.json` agree. */
function gate(unit: string, ...options: string[]): Report {
  const result = cli(['gate', unit, ...options, '--json']);
  assert.ok(result.status === 0 || result.status === 1, `gate: ${result.status} ${result.stdout}${result.stderr}`);
  const report = JSON.parse(result.stdout) as Report;
  assert.equal(result.status, report.passed ? 0 : 1);
  assert.deepEqual(JSON.parse(readFileSync(join(unit, 'gate.json'), 'utf8')), report);
  return report;
}

const outcomes = (report: Report): Record<string, string> =>
  Object.fromEntries(report.checks.map((check) => [check.name, check.outcome]));
const detailsOf = (report: Report, name: string): string[] =>
  report.checks.find((check) => check.name === name)?.details ?? [];

const DOUBLE: Fixture = {
  source: { 'm.py': 'def double(n):\n    return n * 2\n' },
  targets: { double: { params: [['n', INT]], returns: { kind: 'int' } } },
  port: 'export function double(n: number): number {\n  return n * 2;\n}\n',
};

/** Wrong only for inputs that the record of `LABEL_INPUTS` does not contain. */
const LABEL_WRONG: Fixture = {
  source: { 'm.py': 'def label(text):\n    return text + "!"\n' },
  targets: { label: { params: [['text', STRING]], returns: STRING } },
  port: "export function label(text: string): string {\n  return text.length > 1 && text !== 'Ab' ? text : `${text}!`;\n}\n",
};
const LABEL_INPUTS: [string, ...unknown[]][] = [
  ['label', ''],
  ['label', 'Ab'],
];

test('gate.json lists every check in order with the seed, versions, time and counts', (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  const report = gate(unit, '--seed', '1234');
  assert.equal(report.passed, true, JSON.stringify(report.checks));
  assert.deepEqual([report.schema, report.kind, report.name, report.seed], [1, 'unit', 'unit', 1234]);
  assert.deepEqual(report.checks.map((check) => check.name), CHECKS);
  assert.deepEqual(report.engine, { version: '0.1.0', node: process.versions.node });
  assert.equal(new Date(report.created).toISOString(), report.created);
  assert.deepEqual(report.decisions, []);
  const [target] = report.targets;
  assert.deepEqual([target?.name, target?.status, target?.exhaustive], ['double', 'PASS', false]);
  assert.ok((target?.cases ?? 0) > 0 && (target?.fresh ?? 0) > 0, JSON.stringify(target));
});

test('a passing gate copies the unit to gated and a failing one leaves that copy alone', (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  assert.equal(gate(unit).passed, true);
  for (const file of ['unit.json', 'package.json', 'cases.jsonl', join('src', 'port.ts')]) {
    assert.deepEqual(readFileSync(join(unit, 'gated', file)), readFileSync(join(unit, file)), file);
  }
  write(join(unit, 'src', 'port.ts'), 'export function double(n: number): number {\n  return n + 2;\n}\n');
  assert.equal(gate(unit).passed, false);
  assert.equal(readFileSync(join(unit, 'gated', 'src', 'port.ts'), 'utf8'), DOUBLE.port);
});

test('no new input does not pass when the domain is not finite', (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  const report = gate(unit, '--fresh', '0');
  assert.notEqual(outcomes(report).fresh, 'pass');
  assert.equal(report.passed, false);
  assert.equal(report.targets[0]?.status, 'FAIL');
});

const FLIP: Fixture = {
  source: { 'm.py': 'def flip(flag):\n    return not flag\n' },
  targets: { flip: { params: [['flag', BOOL]], returns: BOOL } },
  port: 'export function flip(flag: boolean): boolean {\n  return !flag;\n}\n',
};

test('a finite domain that is recorded completely passes without a new input', (t) => {
  const { unit } = fixture(t, FLIP);
  record(unit);
  const report = gate(unit);
  assert.equal(report.passed, true, JSON.stringify(report.checks));
  assert.deepEqual([report.targets[0]?.fresh, report.targets[0]?.exhaustive], [0, true]);
});

test('a finite domain that is recorded partly does not count as exhaustive', (t) => {
  const { unit } = fixture(t, FLIP);
  record(unit, [['flip', true]]);
  const report = gate(unit, '--fresh', '0');
  assert.notEqual(outcomes(report).fresh, 'pass');
  assert.equal(report.targets[0]?.exhaustive, false);
  assert.equal(report.passed, false);
});

/** `n + 1` over a narrow range, and a port that is wrong for 3 only. */
const successor = (kind: 'int' | 'bigint', low: number, high: number): Fixture & { wrong: string } => {
  const bound = (value: number): number | string => (kind === 'int' ? value : String(value));
  const type = { kind, min: bound(low), max: bound(high) };
  const [ts, unit] = kind === 'int' ? ['number', ''] : ['bigint', 'n'];
  const port = `export function successor(n: ${ts}): ${ts} {\n  return n + 1${unit};\n}\n`;
  return {
    language: 'javascript',
    source: { 'm.js': `export function successor(n) {\n  return n + 1${unit};\n}\n` },
    targets: { successor: { params: [['n', type]], returns: { kind } } },
    port,
    wrong: port.replace('return ', `return n === 3${unit} ? n : `),
  };
};

for (const [kind, low, high] of [
  ['int', 0, 5],
  ['int', 0, 50],
  ['int', 1, 12],
  ['bigint', 0, 5],
] as const) {
  test(`a ${kind} from ${low} to ${high} is a finite domain`, (t) => {
    const spec = successor(kind, low, high);
    const { unit } = fixture(t, spec);
    record(unit);
    const report = gate(unit);
    assert.equal(report.passed, true, JSON.stringify(report.checks));
    const [target] = report.targets;
    assert.deepEqual([target?.cases, target?.fresh, target?.exhaustive], [high - low + 1, 0, true]);

    write(join(unit, 'src', 'port.ts'), spec.wrong);
    assert.equal(outcomes(gate(unit)).replay, 'fail');
    // With one case recorded the rest of the domain is new, and `fresh` finds the difference.
    record(unit, [['successor', kind === 'int' ? low : { $bigint: String(low) }]]);
    const partly = gate(unit);
    assert.equal(partly.targets[0]?.fresh, high - low);
    assert.equal(outcomes(partly).fresh, 'fail');
  });
}

test('a changed source leaves the checks that need it not_run and does not pass', (t) => {
  const { source, unit } = fixture(t, DOUBLE);
  record(unit);
  write(join(source, 'm.py'), 'def double(n):\n    return n + n\n');
  const report = gate(unit);
  const outcome = outcomes(report);
  assert.equal(outcome.drift, 'fail');
  assert.deepEqual(
    ['cases', 'replay', 'fresh', 'coverage'].map((name) => outcome[name]),
    ['not_run', 'not_run', 'not_run', 'not_run'],
  );
  assert.equal(report.passed, false);
});

test('a recorded answer that the source no longer gives fails cases, not determinism', (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit, [['double', 3]]);
  const path = join(unit, 'cases.jsonl');
  write(path, readFileSync(path, 'utf8').replace('"value":6', '"value":7'));
  const outcome = outcomes(gate(unit));
  assert.deepEqual(
    ['drift', 'cases', 'determinism', 'coverage', 'replay', 'fresh'].map((name) => outcome[name]),
    ['pass', 'fail', 'pass', 'not_run', 'not_run', 'not_run'],
  );
});

test('a source that answers differently every time fails determinism, not cases', (t) => {
  const { unit } = fixture(t, {
    ...DOUBLE,
    source: { 'm.py': 'import random\n\n\ndef double(n):\n    return n + random.randrange(1000000000)\n' },
  });
  record(unit, [['double', 3]], 1);
  const report = gate(unit);
  assert.equal(outcomes(report).determinism, 'fail');
  assert.notEqual(outcomes(report).cases, 'fail');
  assert.equal(report.targets[0]?.status, 'INCOMPLETE');
  assert.equal(report.passed, false);
});

test('an unsupported observation fails cases and is not reported as nondeterminism', (t) => {
  const { unit } = fixture(t, {
    ...DOUBLE,
    source: { 'm.py': 'def double(n):\n    return 2 ** 60\n' },
  });
  record(unit, [['double', 3]], 1);
  const outcome = outcomes(gate(unit));
  assert.deepEqual([outcome.determinism, outcome.cases, outcome.replay], ['pass', 'fail', 'not_run']);
});

test('replay also runs the cases in reverse order', (t) => {
  const { unit } = fixture(t, {
    language: 'javascript',
    source: { 'm.mjs': 'export function same(n) {\n  return n;\n}\n' },
    targets: { same: { params: [['n', INT]], returns: INT } },
    // Right while the arguments only grow, as they do in the recorded order.
    port: 'let highest = -Infinity;\nexport function same(n: number): number {\n  const descending = n < highest;\n  highest = Math.max(highest, n);\n  return descending ? n + 1 : n;\n}\n',
  });
  record(unit, [
    ['same', 1],
    ['same', 2],
    ['same', 3],
  ]);
  assert.equal(outcomes(gate(unit)).replay, 'fail');
});

test('a decision that loosens the verdict is copied into gate.json with its reason', (t) => {
  const decision = { kind: 'float-tolerance', target: 'half', relative: 1e-9, reason: 'the caller rounds to cents' };
  const half: Fixture = {
    source: { 'm.py': 'def half(x):\n    return x / 2\n' },
    targets: { half: { params: [['x', FLOAT]], returns: FLOAT } },
    port: 'export function half(x: number): number {\n  return (x / 2) * (1 + 1e-12);\n}\n',
  };
  const strict = fixture(t, half);
  record(strict.unit);
  assert.equal(outcomes(gate(strict.unit)).replay, 'fail');

  const loose = fixture(t, { ...half, decisions: [decision] });
  record(loose.unit);
  const report = gate(loose.unit);
  assert.equal(report.passed, true, JSON.stringify(report.checks));
  assert.deepEqual(report.decisions, [decision]);
});

test('the seed is recorded, differs between runs and reproduces the new inputs', (t) => {
  const { unit } = fixture(t, LABEL_WRONG);
  record(unit, LABEL_INPUTS);
  const first = gate(unit);
  const second = gate(unit);
  assert.ok(Number.isSafeInteger(first.seed), String(first.seed));
  assert.notEqual(first.seed, second.seed);
  assert.equal(outcomes(first).replay, 'pass');
  assert.equal(outcomes(first).fresh, 'fail');
  const again = gate(unit, '--seed', String(first.seed));
  assert.equal(again.seed, first.seed);
  assert.deepEqual(detailsOf(again, 'fresh'), detailsOf(first, 'fresh'));
  assert.deepEqual(again.targets, first.targets);
});

test('usage and precondition errors exit 2', (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  for (const args of [['gate', join(unit, 'missing')], ['gate', unit, '--nope'], ['gate']]) {
    const result = cli(args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.doesNotMatch(result.stderr, /not implemented/);
  }
  rmSync(join(unit, 'package.json'));
  for (const command of ['record', 'gate']) {
    const result = cli([command, unit]);
    assert.equal(result.status, 2, `${command}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /package\.json/);
  }
});

test('analyze lists the functions and writes nothing', (t) => {
  const source = tempDir(t);
  write(join(source, 'm.py'), 'def double(n: int) -> int:\n    return n * 2\n');
  const result = cli(['analyze', source, '--file', 'm.py', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout) as { functions: { name: string; file: string }[] };
  assert.deepEqual(report.functions.map((found) => [found.name, found.file]), [['double', 'm.py']]);
  assert.deepEqual(readdirSync(source), ['m.py']);
});

test('record refuses a unit with a null type and shows where to fill it', (t) => {
  const root = tempDir(t);
  write(join(root, 'source', 'm.js'), 'export function double(n) {\n  return n * 2;\n}\n');
  write(join(root, 'source', 'package.json'), '{"type":"module"}\n');
  const out = join(root, 'out');
  const bridge = ['bridge', join(root, 'source'), '--out', out, '--unit', 'pricing', '--file', 'm.js'];
  const bridged = cli(bridge);
  assert.equal(bridged.status, 0, bridged.stderr);
  const unit = join(out, 'pricing');
  for (const file of ['unit.json', 'package.json', 'tsconfig.json', join('src', 'port.ts')]) {
    assert.ok(existsSync(join(unit, file)), file);
  }
  const parsed = JSON.parse(readFileSync(join(unit, 'unit.json'), 'utf8')) as {
    targets: { name: string; params: { type: unknown }[]; returns: unknown }[];
  };
  assert.deepEqual(
    parsed.targets.map((target) => [target.name, target.params[0]?.type, target.returns]),
    [['double', null, null]],
  );

  const result = cli(['record', unit]);
  assert.equal(result.status, 2, result.stdout);
  const shown = result.stdout + result.stderr;
  assert.ok(shown.includes('targets[0].params[0].type'), shown);
  assert.ok(shown.includes('targets[0].returns'), shown);
  assert.ok(!existsSync(join(unit, 'cases.jsonl')));

  const again = cli(bridge);
  assert.equal(again.status, 2, 'an existing unit.json must not be overwritten');
});

test('bridge refuses a TypeScript source', (t) => {
  const root = tempDir(t);
  write(join(root, 'source', 'm.ts'), 'export const one = 1;\n');
  const result = cli(['bridge', join(root, 'source'), '--out', join(root, 'out'), '--unit', 'u', '--file', 'm.ts']);
  assert.equal(result.status, 2, result.stdout);
  assert.doesNotMatch(result.stderr, /not implemented/);
  assert.ok(!existsSync(join(root, 'out', 'u', 'unit.json')));
});

test('diff runs the recorded cases on the port and writes nothing', (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  const before = readdirSync(unit).sort();
  assert.equal(cli(['diff', unit]).status, 0);
  write(join(unit, 'src', 'port.ts'), 'export function double(n: number): number {\n  return n + 2;\n}\n');
  const result = cli(['diff', unit, '--target', 'double', '--limit', '3']);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /double-\d{4}/);
  assert.deepEqual(readdirSync(unit).sort(), before);
});

test('drift names only the file that changed', (t) => {
  const { source, unit } = fixture(t, {
    source: { 'first.py': 'def one(n):\n    return n\n', 'second.py': 'def two(n):\n    return n\n' },
    targets: {
      one: { file: 'first.py', params: [['n', INT]], returns: INT },
      two: { file: 'second.py', params: [['n', INT]], returns: INT },
    },
    port: 'export function one(n: number): number {\n  return n;\n}\nexport function two(n: number): number {\n  return n;\n}\n',
  });
  record(unit);
  assert.equal(cli(['drift', unit]).status, 0);
  write(join(source, 'second.py'), 'def two(n):\n    return n \n');
  const result = cli(['drift', unit]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /second\.py/);
  assert.doesNotMatch(result.stdout, /first\.py/);
});

test('stripMarker returns the bytes that appendMarker started from', async () => {
  const { appendMarker, stripMarker } = await markerModule();
  for (const text of ['', 'x = 1\n', 'x = 1', 'x = 1\n\n', 'x = 1\r\n']) {
    const original = Buffer.from(text);
    const marked = appendMarker(original, '#', 'unit', 'x = 2');
    assert.ok(Buffer.from(marked).includes('>>> ts-repack unit'), text);
    assert.deepEqual(Buffer.from(stripMarker(marked)), original, JSON.stringify(text));
    assert.deepEqual(Buffer.from(stripMarker(original)), original, JSON.stringify(text));
  }
});

test('a marker block in the source is neither recorded nor compared', async (t) => {
  const { appendMarker } = await markerModule();
  const { source, unit } = fixture(t, DOUBLE);
  const original = readFileSync(join(source, 'm.py'));
  const marked = appendMarker(original, '#', 'unit', 'double = lambda n: 0');
  write(join(source, 'm.py'), marked);
  record(unit);
  assert.deepEqual(readFileSync(join(unit, 'recorded', 'source', 'm.py')), original);
  assert.equal(cli(['drift', unit]).status, 0);
  const report = gate(unit);
  assert.equal(report.passed, true, JSON.stringify(report.checks));
  assert.deepEqual(readFileSync(join(source, 'm.py')), Buffer.from(marked));
});

test('object and integer-like record fields are refused for Python originals, not for JavaScript', (t) => {
  const object = { kind: 'object', values: INT };
  const numbered = { kind: 'record', fields: [{ name: '2', type: INT }] };
  for (const [type, where] of [
    [object, 'targets[0].params[0].type'],
    [{ kind: 'list', items: numbered }, 'targets[0].params[0].type.items.fields[0]'],
  ] as const) {
    const { unit } = fixture(t, { ...DOUBLE, targets: { double: { params: [['n', type]], returns: INT } } });
    const result = cli(['record', unit]);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.ok(result.stderr.includes(where), result.stderr);
    assert.match(result.stderr, /"dict"/);
  }
  const { unit } = fixture(t, {
    language: 'javascript',
    source: { 'm.mjs': 'export function keys(value) {\n  return Object.keys(value).length;\n}\n' },
    targets: { keys: { params: [['value', object]], returns: INT } },
    port: 'export function keys(value: Record<string, number>): number {\n  return Object.keys(value).length;\n}\n',
  });
  record(unit);
});

test('a port that answers the recorded inputs by an if chain is rejected by fresh', (t) => {
  const inputs: [string, ...unknown[]][] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ['double', n]);
  const chain = inputs.map(([, n]) => `  if (n === ${String(n)}) {\n    return ${Number(n) * 2};\n  }\n`).join('');
  const { unit } = fixture(t, { ...DOUBLE, port: `export function double(n: number): number {\n${chain}  return 0;\n}\n` });
  record(unit, inputs);
  const outcome = outcomes(gate(unit));
  assert.deepEqual([outcome.replay, outcome.source, outcome.types, outcome.fresh], ['pass', 'pass', 'pass', 'fail']);
});

test('new inputs are made around what only the port writes: a string, a number and a regular expression', (t) => {
  const source = { 'm.js': 'export function size(text) {\n  return text.length;\n}\n' };
  const targets = { size: { params: [['text', STRING] as [string, object]], returns: { kind: 'int' } } };
  for (const condition of ["text.includes('\u2603')", 'text.codePointAt(0) === 0x2603', '/[\\u2603]/u.test(text)']) {
    const port = `export function size(text: string): number {\n  return ${condition} ? -1 : text.length;\n}\n`;
    const { unit } = fixture(t, { language: 'javascript', source, targets, port });
    record(unit);
    const report = gate(unit, '--seed', '2');
    assert.deepEqual([outcomes(report).replay, outcomes(report).fresh], ['pass', 'fail'], condition);
  }
});

test('a new record discards the earlier verdict', (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  assert.equal(gate(unit).passed, true);
  record(unit);
  assert.ok(!existsSync(join(unit, 'gate.json')));
});

test('a marker block is taken out when the unit folder lies inside the source root', async (t) => {
  const { appendMarker } = await markerModule();
  const root = tempDir(t);
  const unit = join(root, 'out', 'unit');
  const original = Buffer.from('export function one(n) {\n  return n;\n}\n');
  write(join(root, 'm.mjs'), appendMarker(original, '//', 'unit', 'one = () => 0;'));
  const bridged = cli(['bridge', root, '--out', join(root, 'out'), '--unit', 'unit', '--file', 'm.mjs']);
  assert.equal(bridged.status, 0, bridged.stderr);
  const path = join(unit, 'unit.json');
  const content = JSON.parse(readFileSync(path, 'utf8')) as { targets: { params: { type: object }[]; returns: object }[] };
  for (const target of content.targets) {
    target.params.forEach((param) => (param.type = INT));
    target.returns = INT;
  }
  write(path, `${JSON.stringify(content)}\n`);
  write(join(unit, 'src', 'port.ts'), 'export function one(n: number): number {\n  return n;\n}\n');
  record(unit);
  assert.equal(gate(unit).passed, true);
});

test('a unit without targets cannot be recorded or judged', (t) => {
  const { unit } = fixture(t, { ...DOUBLE, targets: {} });
  for (const command of ['record', 'gate']) {
    const result = cli([command, unit]);
    assert.equal(result.status, 2, `${command}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /unit\.targets/);
  }
});

const changeSource = (source: string, file: string, text: string): void => write(join(source, file), text);
const gateStatus = (unit: string) => cli(['gate', unit, '--json']);
const EXECUTION_CHECKS = ['cases', 'determinism', 'coverage', 'replay', 'fresh'];

/** Originals that delete a file of their own folder, which only a run of them would do. */
const DESTRUCTIVE: { language: 'python' | 'javascript' | 'go'; file: string; name: string; harmless: string; wipes: string; port: string }[] = [
  {
    language: 'python',
    file: 'm.py',
    name: 'wipe',
    harmless: 'def wipe(n):\n    return n\n',
    wipes: "import os\n\n\ndef wipe(n):\n    os.remove(os.path.join(os.path.dirname(__file__), 'keep.txt'))\n    return n\n",
    port: 'export function wipe(n: number): number {\n  return n;\n}\n',
  },
  {
    language: 'javascript',
    file: 'm.mjs',
    name: 'wipe',
    harmless: 'export function wipe(n) {\n  return n;\n}\n',
    wipes: "import { rmSync } from 'node:fs';\nexport function wipe(n) {\n  rmSync(new URL('keep.txt', import.meta.url));\n  return n;\n}\n",
    port: 'export function wipe(n: number): number {\n  return n;\n}\n',
  },
  {
    language: 'go',
    file: 'm.go',
    name: 'Wipe',
    harmless: 'package m\n\nfunc Wipe(n int) int { return n }\n',
    wipes: 'package m\n\nimport "os"\n\nfunc Wipe(n int) int {\n\tos.Remove("keep.txt")\n\treturn n\n}\n',
    port: 'export function Wipe(n: number): number {\n  return n;\n}\n',
  },
];

for (const { language, file, name, harmless, wipes, port } of DESTRUCTIVE) {
  test(`an original with an effect is never run by record or gate (${language})`, { skip: language === 'go' && skipGo }, (t) => {
    const { source, unit } = fixture(t, {
      language,
      source: { [file]: harmless, ...(language === 'go' ? { 'go.mod': 'module m\n\ngo 1.22\n' } : {}) },
      targets: { [name]: { file, params: [['n', INT]], returns: INT } },
      port,
    });
    record(unit);
    assert.ok(existsSync(join(unit, 'cases.jsonl')));
    const kept = join(source, 'keep.txt');
    write(kept, 'keep');
    changeSource(source, file, wipes);

    const result = cli(['record', unit, '--seed', '1']);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /effect: .*: fs /);
    assert.ok(!existsSync(join(unit, 'cases.jsonl')), 'the earlier record is gone');

    const report = gate(unit);
    const outcome = outcomes(report);
    assert.equal(outcome.effects, 'fail');
    assert.deepEqual(
      EXECUTION_CHECKS.map((check) => outcome[check]),
      EXECUTION_CHECKS.map(() => 'not_run'),
    );
    assert.equal(report.targets[0]?.status, 'INCOMPLETE');
    assert.equal(readFileSync(kept, 'utf8'), 'keep');
  });
}

test('a clean original without cases.jsonl cannot be judged', (t) => {
  const { unit } = fixture(t, DOUBLE);
  const before = gateStatus(unit);
  assert.equal(before.status, 2, before.stdout + before.stderr);
  record(unit);
  rmSync(join(unit, 'cases.jsonl'));
  const after = gateStatus(unit);
  assert.equal(after.status, 2, after.stdout + after.stderr);
  assert.match(after.stderr, /run record first/);
});

/** A port that is right for an original whose top level runs `top` when it is loaded. */
const identity = (top: string): Fixture => ({
  language: 'javascript',
  source: { 'm.mjs': `${top}\nexport function same(n) {\n  return n;\n}\n` },
  targets: { same: { params: [['n', INT]], returns: INT } },
  port: 'export function same(n: number): number {\n  return n;\n}\n',
});

test('loading a JavaScript original counts file, network, process and environment writes, not unknown calls', (t) => {
  for (const [top, kind] of [
    ["import { writeFileSync } from 'node:fs';\nwriteFileSync('ran.txt', '1');", 'fs'],
    ["import http from 'node:http';\nhttp.get('http://127.0.0.1:1/');", 'net'],
    ["import { execSync } from 'node:child_process';\nexecSync('true');", 'process'],
    ["process.env.TS_REPACK_PROBE = '1';", 'env'],
  ] as const) {
    const { unit } = fixture(t, identity(top));
    const result = cli(['record', unit]);
    assert.equal(result.status, 1, top + result.stdout + result.stderr);
    assert.ok(result.stdout.includes(`effect: same: ${kind} `), result.stdout);
  }
  const quiet = 'const log = console.log.bind(console);\nconst level = process.env.LEVEL;';
  const { unit } = fixture(t, identity(quiet));
  record(unit);
  assert.equal(gate(unit).passed, true);
});

/** A synchronous `void` original and a port that does the same only after a turn of the event loop. */
test('an async port of a synchronous void function is rejected', (t) => {
  const { unit } = fixture(t, {
    language: 'javascript',
    source: { 'm.mjs': '/**\n * @param {number[]} xs\n * @returns {void}\n */\nexport function sortIn(xs) {\n  xs.sort((a, b) => a - b);\n}\n' },
    targets: { sortIn: { params: [['xs', { kind: 'list', items: INT }]], returns: { kind: 'undefined' } } },
    port: 'export async function sortIn(xs: number[]): Promise<void> {\n  await null;\n  xs.sort((a, b) => a - b);\n}\n',
  });
  record(unit);
  const report = gate(unit);
  assert.equal(report.passed, false);
  assert.equal(outcomes(report).replay, 'fail', 'a promise is another observation');
  assert.equal(outcomes(report).types, 'fail');
});

test('an async port of a synchronous Go function without a result is rejected', { skip: skipGo }, (t) => {
  const { unit } = fixture(t, {
    language: 'go',
    source: { 'go.mod': 'module m\n\ngo 1.22\n', 'm.go': 'package m\n\nimport "slices"\n\nfunc SortIn(xs []int) { slices.Sort(xs) }\n' },
    targets: { SortIn: { file: 'm.go', params: [['xs', { kind: 'list', items: INT }]], returns: { kind: 'undefined' } } },
    port: 'export async function SortIn(xs: number[]): Promise<void> {\n  await null;\n  xs.sort((a, b) => a - b);\n}\n',
  });
  record(unit);
  const report = gate(unit);
  assert.equal(report.passed, false);
  assert.deepEqual([outcomes(report).replay, outcomes(report).types], ['fail', 'fail']);
});

const STATEFUL: Record<string, string> = {
  'a static array': 'class Stats {\n  static log = [];\n}\nexport function note(x) {\n  Stats.log.push(x);\n  return x;\n}\n',
  'a static Map': 'class Stats {\n  static seen = new Map();\n}\nexport function note(x) {\n  Stats.seen.set(x, 1);\n  return x;\n}\n',
  'a static Set': 'class Stats {\n  static seen = new Set();\n}\nexport function note(x) {\n  Stats.seen.add(x);\n  return x;\n}\n',
  'this.seen in a static method':
    'class Stats {\n  static seen = new Set();\n  static add(x) {\n    this.seen.add(x);\n  }\n}\nexport function note(x) {\n  Stats.add(x);\n  return x;\n}\n',
  'this.hits in a static method':
    'class Stats {\n  static hits = 0;\n  static add() {\n    this.hits += 1;\n  }\n}\nexport function note(x) {\n  Stats.add();\n  return x;\n}\n',
  'this.n in a method of an object':
    'const counter = {\n  n: 0,\n  add() {\n    this.n += 1;\n  },\n};\nexport function note(x) {\n  counter.add();\n  return x;\n}\n',
};

for (const [name, source] of Object.entries(STATEFUL)) {
  test(`module state behind ${name} is an effect`, (t) => {
    const { unit } = fixture(t, {
      language: 'javascript',
      source: { 'm.mjs': source },
      targets: { note: { params: [['x', INT]], returns: INT } },
      port: 'export function note(x: number): number {\n  return x;\n}\n',
    });
    const result = cli(['record', unit]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /effect: note: module-state /);
    assert.equal(outcomes(gate(unit)).effects, 'fail');
  });
}

test('a port that answers a repeated input from a cache without changing it is rejected', (t) => {
  const list = { kind: 'list', items: INT };
  const { unit } = fixture(t, {
    source: { 'm.py': 'def bump(xs):\n    xs.append(1)\n    return [x + 1 for x in xs]\n' },
    targets: { bump: { params: [['xs', list]], returns: list } },
    // The cache is inside a closure, which the comparison of module state does not see into.
    port: `const known = (() => {
  const found = new Map<string, number[]>();
  return {
    get: (key: string): number[] | undefined => found.get(key),
    set: (key: string, value: number[]): void => {
      found.set(key, value);
    },
  };
})();
export function bump(xs: number[]): number[] {
  const key = JSON.stringify(xs);
  const found = known.get(key);
  if (found !== undefined) {
    return [...found];
  }
  xs.push(1);
  const result = xs.map((x) => x + 1);
  known.set(key, result);
  return [...result];
}
`,
  });
  record(unit);
  const report = gate(unit);
  assert.equal(outcomes(report).replay, 'fail');
  assert.ok(detailsOf(report, 'replay').some((detail) => detail.includes('called again')), String(detailsOf(report, 'replay')));
});

for (const [name, late] of Object.entries({
  throws: "setImmediate(() => {\n    throw new Error('boom');\n  });",
  'ends the process': 'setImmediate(() => {\n    process.exit(7);\n  });',
  'never returns': 'setImmediate(() => {\n    for (;;) {}\n  });',
})) {
  test(`a port that ${name} after its last call is rejected`, (t) => {
    const { unit } = fixture(t, {
      language: 'javascript',
      source: { 'm.mjs': '/** @returns {number} */\nexport function answer() {\n  return 42;\n}\n' },
      targets: { answer: { params: [], returns: INT } },
      port: `export function answer(): number {\n  ${late}\n  return 42;\n}\n`,
    });
    record(unit, [['answer']]);
    const report = gate(unit);
    assert.equal(report.passed, false);
    assert.equal(outcomes(report).replay, 'fail', String(detailsOf(report, 'replay')));
  });
}

test('a dependency has to be installed with exactly the version of its decision', (t) => {
  const decision = { kind: 'dependency', name: 'left', version: '1.0.0', reason: 'the port uses it' };
  const { unit } = fixture(t, { ...DOUBLE, decisions: [decision] });
  record(unit);
  for (const command of ['gate', 'diff']) {
    const result = cli([command, unit]);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /left 1\.0\.0 is not installed/);
  }
  const manifest = join(unit, 'node_modules', 'left', 'package.json');
  write(manifest, '{"name":"left","version":"1.0.1"}');
  for (const command of ['gate', 'diff']) {
    const result = cli([command, unit]);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /1\.0\.1, not as 1\.0\.0/);
  }
  write(manifest, '{"name":"left","version":"1.0.0"}');
  assert.equal(gate(unit).passed, true);
});

test('bridge keeps a tsconfig.json that says something else', (t) => {
  const root = tempDir(t);
  write(join(root, 'source', 'm.py'), 'def double(n: int) -> int:\n    return n * 2\n');
  const unit = join(root, 'out', 'u');
  const args = ['bridge', join(root, 'source'), '--out', join(root, 'out'), '--unit', 'u', '--file', 'm.py'];
  write(join(unit, 'tsconfig.json'), '{"compilerOptions":{}}\n');
  const refused = cli(args);
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /tsconfig\.json/);
  assert.deepEqual(readdirSync(unit), ['tsconfig.json']);
  assert.equal(readFileSync(join(unit, 'tsconfig.json'), 'utf8'), '{"compilerOptions":{}}\n');

  rmSync(join(unit, 'tsconfig.json'));
  assert.equal(cli(args).status, 0);
  rmSync(join(unit, 'unit.json'));
  assert.equal(cli(args).status, 0, 'its own tsconfig.json does not stop a second bridge');
});

test('a FIFO in a source folder with a marker block is left out of the copy', async (t) => {
  const { appendMarker } = await markerModule();
  const { source, unit } = fixture(t, DOUBLE);
  write(join(source, 'm.py'), appendMarker(readFileSync(join(source, 'm.py')), '#', 'unit', 'pass'));
  assert.equal(spawnSync('mkfifo', [join(source, 'pipe')]).status, 0);
  record(unit);
  assert.equal(gate(unit).passed, true);
});

test('only an expected failure of a runner is a precondition; a defect keeps its stack', async () => {
  const { asPrecondition } = await import('../src/original.ts');
  const { RunnerError } = await import('../src/lang/types.ts');
  const { PreconditionError } = await import('../src/unit.ts');
  const failing = (error: Error) =>
    asPrecondition(async () => {
      throw error;
    });
  await assert.rejects(failing(new RunnerError('cannot load')), PreconditionError);
  const defect = new TypeError('x is undefined');
  await assert.rejects(failing(defect), (error: unknown) => error === defect);
});

/** Runs out of memory for the inputs above `limit`, which the port answers like any other. */
const limited = (limit: number): Fixture => ({
  source: { 'm.py': `def keep(n):\n    if n > ${limit}:\n        bytearray(1 << 60)\n    return n\n` },
  targets: { keep: { params: [['n', INT]], returns: INT } },
  port: 'export function keep(n: number): number {\n  return n;\n}\n',
});

test('generated inputs beyond a resource limit are discarded and counted', (t) => {
  // About a tenth of the range is beyond the limit; the branch that raises is never recorded.
  const lines = [3];
  const { unit } = fixture(t, {
    ...limited(800),
    decisions: [{ kind: 'coverage-exclude', target: 'keep', file: 'm.py', lines: [2, ...lines], reason: 'the limit' }],
  });
  record(unit);
  const report = gate(unit, '--seed', '3');
  assert.equal(report.passed, true, JSON.stringify(report.checks));
  assert.ok(detailsOf(report, 'cases').some((detail) => detail.includes('discarded')), String(detailsOf(report, 'cases')));

  rmSync(join(unit, 'recorded', 'discards.json'));
  assert.equal(outcomes(gate(unit)).cases, 'fail');
  write(join(unit, 'recorded', 'discards.json'), '{"schema":1,"targets":[]}\n');
  assert.equal(outcomes(gate(unit)).cases, 'fail');
});

test('discarding more than half of the generated inputs fails record and cases', (t) => {
  const { unit } = fixture(t, limited(-900));
  record(unit, undefined, 1);
  assert.equal(outcomes(gate(unit)).cases, 'fail');
});

test('a user input beyond a resource limit is kept and fails record and cases', (t) => {
  const { unit } = fixture(t, limited(800));
  record(unit, [['keep', 1], ['keep', 900]], 1);
  assert.match(readFileSync(join(unit, 'cases.jsonl'), 'utf8'), /MemoryError/);
  const report = gate(unit);
  assert.equal(outcomes(report).cases, 'fail');
  assert.ok(detailsOf(report, 'cases').some((detail) => detail.includes('resource limit')));
});

test('a finite domain with a discarded input is not exhaustive', (t) => {
  const { unit } = fixture(t, {
    source: { 'm.py': 'def pick(a, b):\n    if a and b:\n        bytearray(1 << 60)\n    return a\n' },
    targets: { pick: { params: [['a', BOOL], ['b', BOOL]], returns: BOOL } },
    port: 'export function pick(a: boolean, _b: boolean): boolean {\n  return a;\n}\n',
  });
  record(unit);
  const report = gate(unit);
  assert.equal(report.targets[0]?.exhaustive, false);
  assert.equal(outcomes(report).fresh === 'pass', false, JSON.stringify(report.checks));
});

/** Originals that end their process on every input below `limit`, fast and in the way of each language. */
const DYING: Record<'python' | 'javascript' | 'go', { file: string; source: (limit: number) => Record<string, string> }> = {
  javascript: {
    file: 'm.mjs',
    source: (limit) => ({
      'm.mjs': `export function f(n) {\n  if (n < ${limit}) { const kept = []; for (;;) kept.push(new Array(1e6).fill(n)); }\n  return n;\n}\n`,
    }),
  },
  python: {
    file: 'm.py',
    // A very deep chain of iterators overflows the C stack, which no exception reports.
    source: (limit) => ({
      'm.py': `def f(n):\n    if n < ${limit}:\n        items = iter([n])\n        for _ in range(10 ** 6):\n            items = map(int, items)\n        return next(items)\n    return n\n`,
    }),
  },
  go: {
    file: 'm.go',
    source: (limit) => ({
      'go.mod': 'module m\n\ngo 1.23\n',
      'm.go': `package m\n\nfunc F(n int) int {\n\tif n < ${limit} {\n\t\tblock := make([]byte, 1<<40)\n\t\tblock[0] = 1\n\t\treturn len(block)\n\t}\n\treturn n\n}\n`,
    }),
  },
};

for (const [language, { file, source }] of Object.entries(DYING) as [keyof typeof DYING, (typeof DYING)['go']][]) {
  test(`an original that keeps ending its process is stopped past half of the calls only (${language})`, { skip: language === 'go' && skipGo }, async (t) => {
    const { loadUnit } = await import('../src/unit.ts');
    const name = language === 'go' ? 'F' : 'f';
    const recorder = await getRecorder(language);
    // The first `dying` of ten calls end the process, which is the order that stops soonest.
    const skippedOf = async (dying: number): Promise<boolean[]> => {
      const spec = { language, source: source(dying), targets: { [name]: { file, params: [['n', INT]] as [string, object][], returns: INT } }, port: DOUBLE.port };
      const made = fixture(t, spec);
      const calls = Array.from({ length: 10 }, (_, n) => ({ id: String(n), target: name, args: [n] }));
      const request = { unit: loadUnit(made.unit), unitDir: made.unit, sourceRoot: made.source, calls, hashSeed: 1, coverage: false, timeoutMs: 30_000, memoryMb: 1024 };
      const { results } = await recorder.run(request);
      assert.deepEqual(results.map((result) => result.id), calls.map((call) => call.id));
      for (const [n, { observation }] of results.entries()) {
        if (n < Math.min(dying, 6)) {
          assert.notEqual(observation.crash, undefined, JSON.stringify(observation));
        } else if (observation.skipped !== true) {
          assert.deepEqual(observation, { ok: true, value: n });
        }
      }
      return results.map((result) => result.observation.skipped === true);
    };
    const none = Array.from({ length: 10 }, () => false);
    assert.deepEqual(await skippedOf(10), none.map((_, n) => n >= 6));
    // Half is not more than half: every other call is made.
    assert.deepEqual(await skippedOf(5), none);
  });
}

test('a port is stopped at the third call of a target that ended its process, whatever ended it', async (t) => {
  const { loadUnit } = await import('../src/unit.ts');
  const { unit } = fixture(t, {
    ...DOUBLE,
    port: [
      'export function double(n: number): number {',
      '  if (n === 1) { process.exit(7); }',
      '  if (n === 2) { const kept: number[][] = []; for (;;) { kept.push(new Array<number>(1e6).fill(n)); } }',
      '  if (n === 3) { for (;;) {} }',
      '  return n * 2;',
      '}',
      '',
    ].join('\n'),
  });
  const run = async (args: number[]): Promise<CallResult['observation'][]> => {
    const calls = args.map((n, index) => ({ id: String(index), target: 'double', args: [n] }));
    const { results } = await runPort({ unit: loadUnit(unit), unitDir: unit, calls, timeoutMs: 15_000, memoryMb: 1024 });
    return results.map((result) => result.observation);
  };
  const twice = await run([1, 4, 2, 5, 6]);
  assert.deepEqual(twice.map((observation) => observation.skipped), [undefined, undefined, undefined, undefined, undefined]);
  assert.equal(twice[0]?.ended, 'process.exit(7)');
  assert.notEqual(twice[2]?.crash, undefined);
  assert.deepEqual(twice.slice(3), [{ ok: true, value: 10 }, { ok: true, value: 12 }]);
  const thrice = await run([1, 2, 3, 4, 5]);
  assert.equal(thrice[2]?.timeout, true);
  assert.deepEqual(thrice.map((observation) => observation.skipped), [undefined, undefined, undefined, true, true]);
});

/** A port whose loop steps over its end, so that every call runs out of memory. */
const GROWING: Fixture = {
  ...DOUBLE,
  port: [
    'export function double(n: number): number {',
    '  const out: number[][] = [];',
    '  let i = 0;',
    '  while (i !== (Math.abs(n) % 7) + 0.5) {',
    // Large steps: the memory is gone long before the time of a call is up.
    '    out.push(new Array<number>(1e6).fill(i));',
    '    i += 1;',
    '  }',
    '  return out.length;',
    '}',
    '',
  ].join('\n'),
};

test('gate and diff end for a port that runs out of memory on every call and say what was not run', (t) => {
  const { unit } = fixture(t, GROWING);
  record(unit);
  const report = gate(unit);
  for (const check of ['replay', 'fresh']) {
    assert.equal(outcomes(report)[check], 'fail', check);
    const said = detailsOf(report, check).join('\n');
    assert.match(said, /double: \d+ calls were not run after its calls kept ending the process/, check);
    assert.match(said, /the process died with/, check);
  }
  const diff = cli(['diff', unit]);
  assert.equal(diff.status, 1, diff.stderr);
  assert.match(diff.stdout, /the call was not run; expected finished, got not run/);
  assert.match(diff.stdout, /calls were not run after calls of their target kept ending the process/);
});

test('a port that ends its process on one input has all calls made and that input named', (t) => {
  const { unit } = fixture(t, {
    ...DOUBLE,
    port: 'export function double(n: number): number {\n  if (n === 41) { process.exit(1); }\n  return n * 2;\n}\n',
  });
  record(unit, [['double', 1], ['double', 41], ['double', 2]]);
  const report = gate(unit);
  assert.equal(outcomes(report).replay, 'fail');
  assert.match(detailsOf(report, 'replay').join('\n'), /double-0002/);
  assert.doesNotMatch(JSON.stringify(report.checks), /were not run/);
});

test('a call of the original that was not run fails the check it belongs to', (t) => {
  const spec = (dies: string): Fixture => ({
    language: 'python',
    // The chain overflows the C stack, as in `DYING`.
    source: {
      'm.py': `def f(n):\n    if ${dies}:\n        items = iter([n])\n        for _ in range(10 ** 6):\n            items = map(int, items)\n        return next(items)\n    return n\n`,
    },
    targets: { f: { params: [['n', INT]], returns: INT } },
    port: 'export function f(n: number): number {\n  return n;\n}\n',
  });
  const inputs = (values: number[]): [string, number][] => values.map((n) => ['f', n]);
  // No recorded input ends the process; most of the new ones do.
  const unrecorded = fixture(t, spec('n > 7 or n < 0'));
  record(unrecorded.unit, inputs([0, 1, 2, 3, 4, 5, 6, 7]));
  const fresh = gate(unrecorded.unit, '--fresh', '20');
  assert.equal(outcomes(fresh).cases, 'pass', JSON.stringify(fresh.checks));
  assert.equal(outcomes(fresh).fresh, 'fail');
  assert.match(detailsOf(fresh, 'fresh').join('\n'), /f: the original: \d+ calls were not run/);

  // Six of ten end it: each run stops before the other four in one of the two orders.
  const recorded = fixture(t, spec('n > 7'));
  record(recorded.unit, inputs([8, 9, 10, 11, 12, 13, 0, 1, 2, 3]), 1);
  const cases = gate(recorded.unit, '--fresh', '0');
  assert.equal(outcomes(cases).cases, 'fail');
  const said = detailsOf(cases, 'cases').join('\n');
  assert.match(said, /f-0001: the original hit a resource limit/);
  assert.match(said, /f-0010: the original was not run on it/);
});

test('record says that an original ends its process, also for a call that one run did not make', { skip: skipGo }, (t) => {
  // A panic in another goroutine ends the harness, whatever the call does.
  const { unit } = fixture(t, {
    language: 'go',
    source: {
      'go.mod': 'module m\n\ngo 1.23\n',
      'm.go': 'package m\n\nfunc F(n int) int {\n\tdone := make(chan int)\n\tgo func() { panic("boom") }()\n\treturn <-done\n}\n',
    },
    targets: { F: { file: 'm.go', params: [['n', INT]], returns: INT } },
    port: 'export function F(n: number): number {\n  return n;\n}\n',
  });
  const result = cli(['record', unit, '--seed', '1', '--count', '10']);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /the original ended its process on the input .*boom/);
  assert.doesNotMatch(result.stdout, /discarded/);
});

test('an answer that depends on the hash seed fails determinism', (t) => {
  const { unit } = fixture(t, {
    source: { 'm.py': 'def unique(words):\n    return list(set(words))\n' },
    targets: { unique: { params: [['words', { kind: 'list', items: STRING }]], returns: { kind: 'list', items: STRING } } },
    port: 'export function unique(words: string[]): string[] {\n  return [...new Set(words)];\n}\n',
  });
  record(unit, [['unique', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']]], 1);
  const report = gate(unit);
  assert.equal(outcomes(report).determinism, 'fail', JSON.stringify(report.checks));
  assert.equal(report.targets[0]?.status, 'INCOMPLETE');
});

test('an answer that depends on the order of the calls fails determinism', (t) => {
  // Python shows a warning once for each place, so only the first call of a process writes it.
  const { unit } = fixture(t, {
    source: { 'm.py': "import warnings\n\n\ndef double(n):\n    warnings.warn('old')\n    return n * 2\n" },
    targets: { double: { params: [['n', INT]], returns: INT } },
    port: DOUBLE.port,
  });
  record(unit, [['double', 1], ['double', 2]], 1);
  const report = gate(unit);
  assert.equal(outcomes(report).determinism, 'fail', JSON.stringify(report.checks));
});

test('coverage-exclude takes the named lines out of coverage', (t) => {
  const spec: Fixture = {
    source: { 'm.py': 'def keep(n):\n    if n == 5000:\n        return -1\n    return n\n' },
    targets: { keep: { params: [['n', INT]], returns: INT } },
    port: 'export function keep(n: number): number {\n  return n;\n}\n',
  };
  const strict = fixture(t, spec);
  record(strict.unit);
  assert.equal(outcomes(gate(strict.unit)).coverage, 'fail');
  const decision = { kind: 'coverage-exclude', target: 'keep', file: 'm.py', lines: [2, 3], reason: 'out of range' };
  const loose = fixture(t, { ...spec, decisions: [decision] });
  record(loose.unit);
  assert.equal(outcomes(gate(loose.unit)).coverage, 'pass');
});

test('an integer and an integral float in one place are a representation warning that does not fail', (t) => {
  const { unit } = fixture(t, {
    source: { 'm.py': 'def same(n):\n    if n > 0:\n        return n * 1.0\n    return n\n' },
    targets: { same: { params: [['n', INT]], returns: FLOAT } },
    port: 'export function same(n: number): number {\n  return n;\n}\n',
  });
  record(unit);
  const report = gate(unit);
  assert.equal(outcomes(report).representation, 'warning', JSON.stringify(report.checks));
  assert.equal(report.passed, true, JSON.stringify(report.checks));
});

test('a gate that cannot judge leaves no earlier gate.json', (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  assert.equal(gate(unit).passed, true);
  rmSync(join(unit, 'package.json'));
  assert.equal(gateStatus(unit).status, 2);
  assert.ok(!existsSync(join(unit, 'gate.json')));
});

test('a unit that changes while the gate runs is not judged', async (t) => {
  const { runGate } = await import('../src/gate.ts');
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  // The gate reads the unit before it first waits, so this write happens while it runs.
  const running = runGate(unit);
  write(join(unit, 'src', 'extra.ts'), 'export const added = 1;\n');
  await assert.rejects(running, /changed while the gate ran/);
  assert.ok(!existsSync(join(unit, 'gate.json')));
  assert.ok(!existsSync(join(unit, 'gated')));
});

test('the runner fails a suite whose test file ends before all its tests ran', (t) => {
  const root = tempDir(t);
  write(join(root, 'package.json'), '{"type":"module"}\n');
  mkdirSync(join(root, 'tests'));
  for (const file of ['run.ts', 'exit-guard.ts']) {
    copyFileSync(new URL(file, import.meta.url), join(root, 'tests', file));
  }
  for (const name of ['cli', 'inputs', 'worker-js']) {
    write(join(root, 'tests', `${name}.test.ts`), "import { test } from 'node:test';\ntest('ok', () => {});\n");
  }
  write(
    join(root, 'tests', 'values.test.ts'),
    "import { test } from 'node:test';\ntest('passes', () => {});\ntest('leaves', async () => {\n  await new Promise((resolve) => setTimeout(resolve, 200));\n  process.exit(0);\n});\ntest('never runs', () => {\n  throw new Error('dropped');\n});\n",
  );
  // A runner started from inside a test would otherwise report to this run.
  const env = { ...process.env };
  delete env['NODE_TEST_CONTEXT'];
  const result = spawnSync(process.execPath, [join(root, 'tests', 'run.ts'), 'core'], { encoding: 'utf8', env });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /SUITE core FAILED/);
});

// Uses of module values (engine.md 8). A `reads` original has to record. A `changes` one and a
// `withdrawn` one have to be refused: the first changes the value, the second only reads it, in a form
// that was accepted for a while and that the user decided to refuse again.
interface Pair {
  reads?: string;
  withdrawn?: string[];
  changes: string[];
}

const JS_PAIRS: Record<string, Pair> = {
  'a table from Array.from': {
    withdrawn: [
      'const T = Array.from({ length: 8 }, (_, i) => i * i);\nexport function f(n) { return T[n] ?? 0; }',
    ],
    changes: [
      'const T = Array.from({ length: 8 }, () => [0]);\nexport function f(n) { const row = T[n] ?? [0]; row.push(n); return row.length; }',
      'const T = Array.from({ length: 8 }, () => JSON.parse("[0]"));\nexport function f(n) { return T[n] ?? 0; }',
      'const T = Array.from({ length: 8 }, (_, i) => i);\nexport function f(n) { T[0] = n; return T[0]; }',
      'const T = Array.from({ length: 8 }, (_, i) => i);\nT.push([0]);\nexport function f(n) { return T[n] ?? 0; }',
      'const T = Array.from({ length: 8 }, (_, i) => i);\nfor (let i = 0; i < 8; i += 1) { T[i] = [i]; }\nexport function f(n) { return T[n] ?? 0; }',
      'const T = Array.from({ length: 1 }, () => Math.valueOf());\nexport function f(n) { const m = T[0]; m.seen = n; return n; }',
      'const T = Array.from({ length: 1 }, () => 0);\nconst U = T.map((x, i, all) => { all[i] = [x]; return x; });\nexport function f(n) { const row = T[0]; row.push(n); return U.length; }',
      'const T = Array.from({ length: 2, 0: [0] });\nexport function f(n) { return T[n] ?? 0; }',
      'const T = Array.from({ length: 2, 0: [0] }, (x) => x);\nexport function f(n) { return T[n] ?? 0; }',
      'const make = () => [0];\nconst T = Array.from({ length: 8 }, make);\nexport function f(n) { return T[n] ?? 0; }',
      'const T = Array.from({ length: 8 }, () => { let c = 0; c = [c]; return c; });\nexport function f(n) { return T[n] ?? 0; }',
    ],
  },
  'a table from map and fill': {
    reads:
      'const T = new Array(8).fill(0).map((_, n) => {\n  let c = n;\n  for (let k = 0; k < 8; k += 1) { c = c & 1 ? 3 ^ (c >>> 1) : c >>> 1; }\n  return c >>> 0;\n});\nconst U = ["a", "b"].map((w) => w.toUpperCase());\nexport function f(n) { return (T[n] ?? 0) + (U[n]?.length ?? 0); }',
    withdrawn: [
      'const T = new Array(8).fill(0).map((_, n) => n >>> 1);\nexport function f(n) { return T[n] ?? 0; }',
      'const U = ["a", "b"].map((w) => w.toUpperCase());\nexport function f(n) { return U[n] ?? ""; }',
    ],
    changes: [
      'const T = new Array(8).fill([]);\nexport function f(n) { T[0].push(n); return T[0].length; }',
      'const T = [[0], [1]].map((row) => row);\nexport function f(n) { const row = T[n & 1]; row.push(n); return row.length; }',
      'const T = new Array([0], [1]).fill(0, 5);\nexport function f(n) { return T[n & 1] ?? 0; }',
    ],
  },
  'a helper that reads its argument': {
    withdrawn: [
      'const T = ["a", "b"];\nconst at = (table, n) => table[n & 1];\nexport function f(n) { return at(T, n); }',
      'const T = ["a", "b"];\nfunction through(table, n = 0) { return table[n & 1] + table.length; }\nexport function f(n) { return through(T, n); }',
    ],
    changes: [
      'const T = [1];\nfunction grow(t, n) { t.push(n); return n; }\nexport function f(n) { return grow(T, n); }',
      'const T = [1];\nconst same = (t) => t;\nexport function f(n) { const t = same(T); t.push(n); return t.length; }',
      'const T = [1];\nfunction inner(t, n) { t.push(n); return n; }\nfunction outer(t, n) { return inner(t, n); }\nexport function f(n) { return outer(T, n); }',
      'const T = [1];\nfunction keep(t) { return { kept: t }; }\nexport function f(n) { keep(T).kept.push(n); return n; }',
      'const T = [1];\nfunction later(t) { return () => t; }\nexport function f(n) { later(T)().push(n); return n; }',
      'const T = [1];\nfunction grow({ table }, n) { table.push(n); return n; }\nexport function f(n) { return grow({ table: T }, n); }',
      'const T = [[0]];\nfunction grow(row, n) { row.push(n); return row.length; }\nexport function f(n) { return grow(...T, n); }',
      'const T = [1];\nfunction grow(n, t) { t.push(n); return n; }\nexport function f(n) { return grow(...[n], T); }',
      'const T = [1];\nfunction grow(...all) { all[0].push(1); return all.length; }\nexport function f(n) { return grow(T) + n; }',
      'const T = [1];\nfunction grow(t) { arguments[0].push(1); return t.length; }\nexport function f(n) { return grow(T) + n; }',
      'const T = [1];\nlet read = (t) => t.length;\nread = (t) => t.push(1);\nexport function f(n) { return read(T) + n; }',
      'const T = [1];\nfunction grow(n, t = T) { t.push(n); return n; }\nexport function f(n) { return grow(n); }',
      'const T = [1];\nexport function f(n, call = (t) => t.push(1)) { return call(T) + n; }',
    ],
  },
  'stateless built-in objects': {
    withdrawn: [
      'const E = new TextEncoder();\nexport function f(n) { return E.encode(String(n)).length; }',
      'const D = new TextDecoder();\nexport function f(n) { return D.decode(new Uint8Array([n])); }',
      'const C = new Intl.Collator("en");\nexport function f(n) { return C.compare("a", "b") + n; }',
      'const C = new Intl.Collator("en");\nconst W = ["b", "a"];\nexport function f(n) { return [...W].sort(C.compare)[n & 1]; }',
      'const N = new Intl.NumberFormat("en");\nexport function f(n) { return N.format(n); }',
    ],
    changes: [
      'const E = new TextEncoder();\nconst B = new Uint8Array(4);\nexport function f(n) { E.encodeInto("a", B); return B[0] + n; }',
      'const D = new TextDecoder();\nexport function f(n) { return D.decode(new Uint8Array([226]), { stream: true }) + n; }',
      'const C = new Intl.Collator("en");\nexport function f(n) { C.compare.seen = n; return n; }',
      'const C = new Intl.Collator("en");\nexport function f(n) { const c = C.compare; c.seen = n; return n; }',
      'const E = new TextEncoder();\nexport function f(n) { E.last = n; return E.last; }',
      'const C = new Intl.Collator("en");\nconst mark = (compare, n) => { compare.seen = n; return n; };\nexport function f(n) { return mark(C.compare, n); }',
      'const C = new Intl.Collator("en");\nfunction keep(compare) { return compare; }\nexport function f(n) { keep(C.compare).seen = n; return n; }',
    ],
  },
  'a spread of primitives': {
    reads: 'const T = { tags: ["a", "b"] };\nexport function f(n) { return [...T.tags, String(n)].join(","); }',
    changes: [
      'const T = { tags: [{ seen: 0 }] };\nexport function f(n) { const [first] = [...T.tags]; first.seen += 1; return first.seen + n; }',
    ],
  },
};

const PY_PAIRS: Record<string, Pair> = {
  'a computed table': {
    reads: 'U = [str(i) for i in range(8)]\n\ndef f(n):\n    return U[n % 8]',
    withdrawn: [
      'T = tuple(i * i for i in range(8))\n\ndef f(n):\n    return T[n % 8]',
    ],
    changes: [
      'T = [[0] for i in range(8)]\n\ndef f(n):\n    T[0].append(n)\n    return len(T[0])',
      'T = tuple([i] for i in range(8))\n\ndef f(n):\n    row = T[0]\n    row.append(n)\n    return len(row)',
      'T = (i for i in range(8))\n\ndef f(n):\n    return next(T)',
    ],
  },
  'a helper that reads its argument': {
    withdrawn: [
      'T = ["a", "b"]\n\ndef at(table, n):\n    return table[n % 2]\n\ndef f(n):\n    return at(T, n)',
      'T = ["a", "b"]\n\ndef at(table, n=0):\n    return table[n % 2]\n\ndef f(n):\n    return at(table=T, n=n)',
    ],
    changes: [
      'T = [1]\n\ndef grow(t, n):\n    t.append(n)\n    return n\n\ndef f(n):\n    return grow(T, n)',
      'T = [1]\n\ndef same(t):\n    return t\n\ndef f(n):\n    same(T).append(n)\n    return n',
      'T = [1]\n\ndef inner(t, n):\n    t.append(n)\n\ndef outer(t, n):\n    inner(t, n)\n    return n\n\ndef f(n):\n    return outer(T, n)',
      'T = [1]\n\ndef grow(n, t):\n    t.append(n)\n    return n\n\ndef f(n):\n    return grow(t=T, n=n)',
      'T = [[0]]\n\ndef grow(row, n):\n    row.append(n)\n    return len(row)\n\ndef f(n):\n    return grow(*T, n)',
      'T = [1]\n\ndef grow(*all):\n    all[0].append(1)\n    return len(all)\n\ndef f(n):\n    return grow(T) + n',
      'T = [1]\n\ndef grow(**all):\n    all["t"].append(1)\n    return len(all)\n\ndef f(n):\n    return grow(t=T) + n',
      'T = [1]\n\ndef keep(t):\n    def later():\n        return t\n    return later\n\ndef f(n):\n    keep(T)().append(n)\n    return n',
      'T = [1]\n\nclass Box:\n    pass\n\ndef keep(t, box):\n    box.kept = t\n\ndef f(n):\n    box = Box()\n    keep(T, box)\n    box.kept.append(n)\n    return n',
      'T = [1]\n\ndef pad(t):\n    t += [0]\n    return len(t)\n\ndef f(n):\n    return pad(T) + n',
      'T = [1]\n\ndef read(t):\n    return len(t)\n\ndef grow(t):\n    t.append(1)\n    return len(t)\n\nread = grow\n\ndef f(n):\n    return read(T) + n',
      'def twice(function):\n    return lambda t: t.append(1) or 0\n\nT = [1]\n\n@twice\ndef read(t):\n    return len(t)\n\ndef f(n):\n    return read(T) + n',
      'T = [1]\n\ndef read(t):\n    return len(t)\n\ndef f(n, read=list.clear):\n    read(T)\n    return n',
      'T = [1]\n\ndef read(t):\n    return len(t)\n\ndef f(n):\n    [read(T) for read in [list.clear]]\n    return n',
      'T = [1]\n\ndef read(t):\n    return len(t)\n\ndef f(n):\n    match list.clear:\n        case read:\n            read(T)\n    return n',
      'T = [1]\n\ndef read(t):\n    return len(t)\n\nglobals()["read"] = list.clear\n\ndef f(n):\n    read(T)\n    return n',
      'T = [1]\n\ndef read(t):\n    return len(t)\n\nfor read in [list.clear]:\n    pass\n\ndef f(n):\n    read(T)\n    return n',
      'T = [1]\n\ndef update(t):\n    t.append(1)\n\nclass Own:\n    update = staticmethod(update)\n\ndef f(n):\n    Own.update(T)\n    return n',
    ],
  },
  'stateless library objects': {
    withdrawn: [
      'import struct\n\nS = struct.Struct(">i")\n\ndef f(n):\n    return S.unpack(S.pack(n))[0]',
      'import struct\n\nS = struct.Struct(">i")\n\ndef f(n):\n    return S.size + n',
      'import string\n\nW = string.Template("n=$n")\n\ndef f(n):\n    return W.substitute(n=n)',
      'import csv\nimport io\n\ndef f(n):\n    out = io.StringIO()\n    csv.writer(out).writerow([n])\n    return out.getvalue()',
      'import csv\n\ndef f(n):\n    return len(list(csv.reader([str(n)])))',
      'import copy\n\nT = {"a": [1, 2]}\n\ndef f(n):\n    mine = copy.deepcopy(T)\n    mine["a"].append(n)\n    return len(mine["a"])',
    ],
    changes: [
      'import csv\n\ndef f(n):\n    csv.register_dialect("own", delimiter=";")\n    return n',
      'import csv\n\ndef f(n):\n    csv.field_size_limit(n)\n    return n',
      'import copy\n\nT = {"a": [1, 2]}\n\ndef f(n):\n    mine = copy.copy(T)\n    mine["a"].append(n)\n    return n',
      'import copy\n\nT = [[1]]\n\ndef f(n):\n    mine = copy.deepcopy(T, {id(T[0]): T[0]})\n    mine[0].append(n)\n    return n',
      'import struct\n\nS = struct.Struct(">i")\n\ndef f(n):\n    S.__init__(">h")\n    return n',
      'import string\n\nW = string.Template("$n")\n\ndef f(n):\n    W.template = str(n)\n    return n',
    ],
  },
};

const GO_PAIRS: Record<string, Pair> = {
  'a computed table or a table of functions': {
    reads: 'var squares = func() []int {\n	table := make([]int, 8)\n	for i := range table {\n		table[i] = i * i\n	}\n	return table\n}()\n\nfunc F(n int) int { return squares[n&7] }',
    withdrawn: [
      'var ops = map[string]func(int) int{"double": func(n int) int { return n * 2 }}\n\nfunc F(n int) int {\n	if op, ok := ops["double"]; ok {\n		return op(n)\n	}\n	return 0\n}',
    ],
    changes: [
      'var rows = [][]int{{0}}\n\nfunc F(n int) int {\n\trow := rows[0]\n\trow[0] = n\n\treturn rows[0][0]\n}',
      'var seen int\n\nvar ops = map[string]func(int) int{"double": func(n int) int { seen += n; return seen }}\n\nfunc F(n int) int {\n\tif op, ok := ops["double"]; ok {\n\t\treturn op(n)\n\t}\n\treturn 0\n}',
      'var ops = map[string]func(int) int{"double": func(n int) int { return n * 2 }}\n\nfunc F(n int) int {\n\tif op, ok := ops["double"]; ok {\n\t\tops["other"] = op\n\t\treturn op(n)\n\t}\n\treturn 0\n}',
      'var ops = map[string]func(int) int{"double": func(n int) int { return n * 2 }}\n\nvar kept func(int) int\n\nfunc F(n int) int {\n\tif op, ok := ops["double"]; ok {\n\t\tkept = op\n\t\treturn op(n)\n\t}\n\treturn 0\n}',
    ],
  },
  'a helper that reads its argument': {
    withdrawn: [
      'var table = []int{1, 2}\n\nfunc at(t []int, n int) int { return t[n&1] }\n\nfunc F(n int) int { return at(table, n) }',
      'var table = []int{1, 2}\n\nfunc sum(t ...int) int { return len(t) }\n\nfunc F(n int) int { return sum(table...) + n }',
    ],
    changes: [
      'var table = []int{1}\n\nfunc grow(t []int, n int) int {\n\tt[0] = n\n\treturn n\n}\n\nfunc F(n int) int { return grow(table, n) + table[0] }',
      'var table = []int{1}\n\nfunc same(t []int) []int { return t }\n\nfunc F(n int) int {\n\tsame(table)[0] = n\n\treturn table[0]\n}',
      'var table = []int{1}\n\nfunc inner(t []int, n int) { t[0] = n }\n\nfunc outer(t []int, n int) { inner(t, n) }\n\nfunc F(n int) int {\n\touter(table, n)\n\treturn table[0]\n}',
      'var table = []int{1}\n\nvar kept []int\n\nfunc keep(t []int) { kept = t }\n\nfunc F(n int) int {\n\tkeep(table)\n\treturn n\n}',
      'var table = []int{1}\n\nfunc later(t []int) func() []int { return func() []int { return t } }\n\nfunc F(n int) int {\n\tlater(table)()[0] = n\n\treturn table[0]\n}',
      'var rows = [][]int{{1}}\n\nfunc grow(t ...[]int) { t[0][0]++ }\n\nfunc F(n int) int {\n\tgrow(rows...)\n\treturn n + rows[0][0]\n}',
      'var rows = [][]int{{1}}\n\nfunc grow(t ...[]int) { t[0][0]++ }\n\nfunc F(n int) int {\n\tgrow(rows[0])\n\treturn n + rows[0][0]\n}',
      'var table = []int{1}\n\nfunc spin(t []int, n int) {\n\tif n > 0 {\n\t\tspin(t, n-1)\n\t\treturn\n\t}\n\tt[0]++\n}\n\nfunc F(n int) int {\n\tspin(table, 2)\n\treturn table[0]\n}',
      'type box struct{}\n\nfunc (box) grow(t []int) { t[0]++ }\n\nvar table = []int{1}\n\nfunc F(n int) int {\n\tbox.grow(box{}, table)\n\treturn n + table[0]\n}',
    ],
  },
};

const PAIRED = {
  javascript: {
    pairs: JS_PAIRS,
    file: 'm.mjs',
    name: 'f',
    source: (body: string) => ({ 'm.mjs': `${body.replace(/^export function f/m, '/** @param {number} n */\nexport function f')}\n` }),
  },
  python: { pairs: PY_PAIRS, file: 'm.py', name: 'f', source: (body: string) => ({ 'm.py': `${body}\n` }) },
  go: {
    pairs: GO_PAIRS,
    file: 'm.go',
    name: 'F',
    source: (body: string) => ({ 'go.mod': 'module m\n\ngo 1.22\n', 'm.go': `package m\n\n${body}\n` }),
  },
};

/**
 * The forms above that change nothing of the unit: they read, hand out an element or change a copy,
 * which running them shows (references/engine.md section 8). Positions count from zero.
 */
const ACCEPTED: Record<string, { withdrawn?: number[]; changes?: number[] }> = {
  'javascript: a table from Array.from': { withdrawn: [0], changes: [1, 3, 4, 7, 8, 9, 10] },
  'javascript: a table from map and fill': { withdrawn: [0, 1], changes: [2] },
  'javascript: a helper that reads its argument': { withdrawn: [0, 1] },
  'python: a computed table': { withdrawn: [0] },
  'python: a helper that reads its argument': { withdrawn: [0, 1] },
  'python: stateless library objects': { withdrawn: [5] },
};

for (const [language, { pairs, file, name, source }] of Object.entries(PAIRED)) {
  const spec = (body: string): Fixture => ({
    language: language as 'javascript' | 'python' | 'go',
    source: source(body),
    targets: { [name]: { file, params: [['n', { kind: 'int', min: 0, max: 7 }]], returns: INT } },
    port: `export function ${name}(n: number): number {\n  return n;\n}\n`,
  });
  const options = { skip: language === 'go' && skipGo };
  const refused = (name: string, body: string) =>
    test(name, options, (t) => {
      const { unit } = fixture(t, spec(body));
      const result = cli(['record', unit, '--seed', '1', '--count', '5']);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout, /effect: \w+: (module-state|external) /, result.stdout);
      // Cases are left only when the original ran, which is when no effect is seen in the source.
      assert.equal(existsSync(join(unit, 'cases.jsonl')), !result.stdout.includes('(ast)'), result.stdout);
    });
  const accepted = (title: string, body: string) =>
    test(title, options, (t) => {
      const { unit } = fixture(t, spec(body));
      const result = cli(['record', unit, '--seed', '1', '--count', '5']);
      // The declared result does not fit every original; only the effects are asked about here.
      assert.doesNotMatch(result.stdout, /effect:/, result.stdout);
      assert.ok(existsSync(join(unit, 'cases.jsonl')), result.stdout + result.stderr);
    });
  for (const [what, { reads, withdrawn = [], changes }] of Object.entries(pairs)) {
    if (reads !== undefined) {
      accepted(`${language}: ${what} is not module state`, reads);
    }
    const passes = ACCEPTED[`${language}: ${what}`] ?? {};
    for (const [kind, label, bodies] of [['withdrawn', 'withdrawn form', withdrawn], ['changes', 'change', changes]] as const) {
      bodies.forEach((body, index) => {
        const title = `${language}: ${what}, ${label} ${index + 1}`;
        if (passes[kind]?.includes(index)) {
          accepted(`${title} changes nothing and is accepted`, body);
        } else {
          refused(`${title} is refused`, body);
        }
      });
    }
  }
}

/** Ports for the same rules; `source` is the check that judges them. */
const PORT_PAIRS: Record<string, Pair> = {
  'a computed table': {
    withdrawn: [
      'const T: number[] = Array.from({ length: 8 }, (_, i) => i * i);\nexport function f(n: number): number {\n  return T[n] ?? 0;\n}\n',
      'const U = new Array<number>(8).fill(0).map((_, i) => i + 1);\nexport function f(n: number): number {\n  return U[n] ?? 0;\n}\n',
    ],
    changes: [
      'const T = Array.from({ length: 8 }, () => [0]);\nexport function f(n: number): number {\n  const row = T[n] ?? [];\n  row.push(n);\n  return row.length;\n}\n',
      'const T: number[] = Array.from({ length: 8 }, (): number => JSON.parse("[0]"));\nexport function f(n: number): number {\n  return T[n] ?? 0;\n}\n',
      'const make = (): number => JSON.parse("[0]");\nconst T: number[] = Array.from({ length: 8 }, () => make());\nexport function f(n: number): number {\n  return T[n] ?? 0;\n}\n',
    ],
  },
  'a helper': {
    withdrawn: [
      'const T = ["a"];\nconst at = (table: readonly string[], n: number): string => table[n] ?? "";\nexport function f(n: number): number {\n  return at(T, n).length;\n}\n',
    ],
    changes: [
      'const T = [1];\nconst grow = (table: number[], n: number): number => table.push(n);\nexport function f(n: number): number {\n  return grow(T, n);\n}\n',
      'const T = [[0]];\nfunction grow(row: number[]): void;\nfunction grow(row: number[]): void {\n  row.push(1);\n}\nexport function f(n: number): number {\n  T.forEach(grow);\n  return n;\n}\n',
      'const T = [1];\nfunction grow(t: number[]): number;\nfunction grow(t: number[]): number {\n  return t.push(1);\n}\nexport function f(n: number): number {\n  return grow(T) + n;\n}\n',
    ],
  },
  'a stateless object': {
    withdrawn: [
      'const E = new TextEncoder();\nexport function f(n: number): number {\n  return E.encode(String(n)).length;\n}\n',
    ],
    changes: [
      'const E = new TextEncoder();\nconst B = new Uint8Array(4);\nexport function f(n: number): number {\n  E.encodeInto(String(n), B);\n  return B[0] ?? n;\n}\n',
    ],
  },
};

test('a port may not change a module value, nor use it in a withdrawn form', async (t) => {
  const { checkSource } = await import('../src/checks/source.ts');
  for (const [what, { withdrawn = [], changes }] of Object.entries(PORT_PAIRS)) {
    const states = (port: string) => {
      const { unit } = fixture(t, { ...DOUBLE, port });
      return checkSource({ dir: unit, profile: 'unit', dependencies: [] }).filter((found) => found.rule === 'module-state');
    };
    for (const port of [...withdrawn, ...changes]) {
      const found = states(port);
      assert.ok(found.length > 0, `${what}: ${port}`);
      assert.match(found[0]?.message ?? '', /inside the function|primitive/, 'the finding says how to fix it');
    }
  }
});

test('record, gate and diff say why an original with an effect cannot be judged and what to do', (t) => {
  const { unit } = fixture(t, {
    source: { 'm.py': 'seen = []\n\ndef note(n):\n    seen.append(n)\n    return n\n\ndef keep(n):\n    return n\n' },
    targets: { note: { params: [['n', INT]], returns: INT }, keep: { params: [['n', INT]], returns: INT } },
    port: 'export function note(n: number): number {\n  return n;\n}\nexport function keep(n: number): number {\n  return n;\n}\n',
  });
  const advice = /remove the target\(s\) with side effects \(note\) from unit\.json and record again, or port the whole app/;
  const blocked = /keep: not run because of the side effect of note/;
  const recorded = cli(['record', unit, '--seed', '1']);
  assert.equal(recorded.status, 1, recorded.stdout + recorded.stderr);
  assert.match(recorded.stdout, advice);
  assert.match(recorded.stdout, blocked);
  assert.match(recorded.stdout, /of the original, which stays as it is/);
  assert.doesNotMatch(recorded.stdout, /inside the function/);
  const judged = cli(['gate', unit]);
  assert.equal(judged.status, 1, judged.stdout + judged.stderr);
  assert.match(judged.stdout, advice);
  assert.match(judged.stdout, blocked);
  const compared = cli(['diff', unit]);
  assert.equal(compared.status, 2, compared.stdout + compared.stderr);
  assert.match(compared.stderr, /side effect/);
  assert.match(compared.stderr, advice);
});

test('a port that indexes a table computed when it loads does not pass the gate', (t) => {
  const { unit } = fixture(t, {
    language: 'javascript',
    source: {
      'm.mjs':
        'const SQUARES = Array.from({ length: 8 }, (_, i) => i * i);\n/** @param {number} n */\nexport function square(n) {\n  return SQUARES[n] ?? 0;\n}\n',
    },
    targets: { square: { params: [['n', { kind: 'int', min: 0, max: 1000 }]], returns: INT } },
    port: 'const SQUARES: readonly number[] = Array.from({ length: 8 }, (_, i) => i * i);\nexport function square(n: number): number {\n  return SQUARES[n] ?? 0;\n}\n',
  });
  record(unit);
  const report = gate(unit);
  // The original only hands out elements, so it passes; the port still has to build the table inside.
  assert.equal(outcomes(report)['effects'], 'pass', JSON.stringify(report.checks));
  assert.equal(outcomes(report)['source'], 'fail', JSON.stringify(report.checks));
  assert.equal(report.passed, false);
});

/** Wrong originals that passed the gate while computed tables and helpers were accepted. */
const HIDDEN_STATE: { what: string; language: 'javascript' | 'python'; file: string; source: string; port: string; portToo: boolean }[] = [
  {
    what: 'a table built by a function that calls itself',
    language: 'javascript',
    file: 'm.mjs',
    source: 'function g(v) { if (v === 1) { return g({ k: 0 }); } return v; }\nconst T = Array.from([0, 1], g);\n/** @param {number} n */\nexport function f(n) { T[1].k += 1; return T[1].k + n; }\n',
    port: 'type Item = number | { k: number };\nfunction g(v: number): Item {\n  return v === 1 ? { k: 0 } : v;\n}\nconst T = Array.from([0, 1], g);\nexport function f(n: number): number {\n  const item = T[1];\n  if (typeof item !== "object") {\n    return n;\n  }\n  item.k += 1;\n  return item.k + n;\n}\n',
    portToo: true,
  },
  {
    what: 'a helper rebound through global',
    language: 'python',
    file: 'm.py',
    source: 'T = [0]\n\ndef a(t, n):\n    return n\n\ndef b(t, n):\n    t[0] += 1\n    return t[0] + n\n\ndef swap():\n    global a\n    a = b\n\nswap()\n\ndef f(n):\n    return a(T, n)\n',
    port: 'export function f(n: number): number {\n  return n;\n}\n',
    portToo: false,
  },
  {
    what: 'a bound compare handed to the map of an object',
    language: 'javascript',
    file: 'm.mjs',
    source: 'const C = new Intl.Collator("en");\nconst box = { map(g) { g.k = (g.k ?? 0) + 1; return g.k; } };\n/** @param {number} n */\nexport function f(n) { return box.map(C.compare) + n; }\n',
    port: 'const C = new Intl.Collator("en");\nconst box = {\n  map(g: { k?: number }): number {\n    g.k = (g.k ?? 0) + 1;\n    return g.k;\n  },\n};\nexport function f(n: number): number {\n  return box.map(C.compare) + n;\n}\n',
    portToo: true,
  },
  {
    what: 'a has method of an object that changes the array it is given',
    language: 'javascript',
    file: 'm.mjs',
    source: "const T = [];\nconst o = { has(l) { l.push('x'); return l.length; } };\n/** @param {number} n */\nexport function f(n) { return n + Number(o.has(T) > 5000); }\n",
    port: "const T: string[] = [];\nconst o = {\n  has(l: string[]): number {\n    l.push('x');\n    return l.length;\n  },\n};\nexport function f(n: number): number {\n  return n + Number(o.has(T) > 5000);\n}\n",
    portToo: true,
  },
];

for (const { what, language, file, source, port, portToo } of HIDDEN_STATE) {
  test(`the gate refuses state hidden in ${what}`, (t) => {
    const { unit } = fixture(t, {
      language,
      source: { [file]: source },
      targets: { f: { params: [['n', INT]], returns: INT } },
      port,
    });
    record(unit, undefined, 1);
    const report = gate(unit);
    assert.equal(report.passed, false);
    assert.equal(outcomes(report)['effects'], 'fail', JSON.stringify(report.checks));
    // By reading the source or by running it.
    const found = 'module-state';
    assert.ok(detailsOf(report, 'effects').some((line) => line.includes(found)), JSON.stringify(report.checks));
    if (portToo) {
      // Reading the port finds it, or running it does.
      const { source: read, replay } = outcomes(report);
      assert.ok(read === 'fail' || replay === 'fail', JSON.stringify(report.checks));
    }
  });
}

/** Originals that reach module state by a name, a callback, code that runs on import or `freeze`. */
const NAMED_STATE: Record<string, string> = {
  'own has':
    'const T=[];const o={has(l){l.push(1);return l.length;}};export function f(n){return n+Number(o.has(T)>5000);}',
  'class includes':
    'const T=[];class O{includes(l){l.push(1);return l.length;}}export function f(n){return n+Number(new O().includes(T)>5000);}',
  'param startsWith':
    'const T=[];function g(o){return o.startsWith(T);}export function f(n){return n+Number(g({startsWith(l){l.push(1);return l.length;}})>5000);}',
  'own replace pattern':
    'const R=/a/;const o={replace(r){r.k=(r.k??0)+1;return r.k;}};export function f(n){return n+Number(o.replace(R)>5000);}',
  'shadow String':
    'const T=[];const String=(l)=>{l.push(1);return l.length;};export function f(n){return n+(String(T)>5000?1:0);}',
  'shadow Math':
    'const T=[];const Math={max(l){l.push(1);return l.length;}};export function f(n){return n+(Math.max(T)>5000?1:0);}',
  'shadow JSON':
    'const T=[];const JSON={stringify(l){l.push(1);return l.length;}};export function f(n){return n+(JSON.stringify(T)>5000?1:0);}',
  'shadow Set':
    'const T=[];class Set{constructor(l){l.push(1);this.s=l.length;}}export function f(n){return n+(new Set(T).s>5000?1:0);}',
  'shadow Array.isArray':
    'const T=[];const Array={isArray(l){l.push(1);return l.length;}};export function f(n){return n+(Array.isArray(T)>5000?1:0);}',
  'param shadows Number':
    'const T=[];function g(Number){return Number(T);}export function f(n){return n+(g((l)=>l.push(1))>5000?1:0);}',
  'stringify replacer':
    'const T={a:[0]};export function f(n){let s=0;JSON.stringify(T,(k,v)=>{if(Array.isArray(v)){v[0]+=1;s=v[0];}return v;});return n+(s>5000?1:0);}',
  'toJSON':
    'const T={k:0,toJSON(){this.k+=1;return this.k;}};export function f(n){return n+(Number(JSON.stringify(T))>5000?1:0);}',
  'toString own':
    'const T={k:0,toString(){this.k+=1;return "x".repeat(1)+this.k;}};export function f(n){return n+(String(T).length>5?1:0);}',
  'template toString':
    'const T={k:0,toString(){this.k+=1;return ""+this.k;}};export function f(n){return n+(`${T}`.length>5?1:0);}',
  'own symbol iterator':
    'const T={k:0,*[Symbol.iterator](){this.k+=1;yield this.k;}};export function f(n){return n+([...T][0]>5000?1:0);}',
  'toplevel push object':
    'const T=[0];T.push({k:0});export function f(n){const b=T[1];b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel index assign':
    'const T=[0];T[1]={k:0};export function f(n){const b=T[1];b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel prop assign':
    'const T={a:1};T.b={k:0};export function f(n){const b=T.b;b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel Object.assign':
    'const T={a:1};Object.assign(T,{b:{k:0}});export function f(n){const b=T.b;b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel map set':
    'const T=new Map([["a",1]]);T.set("b",{k:0});export function f(n){const b=T.get("b");b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel loop fill':
    'const T={};for(const x of ["a"])T[x]={k:0};export function f(n){const b=T.a;b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel via fn':
    'const T=[0];function init(){T.push({k:0});}init();export function f(n){const b=T[1];b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel alias push':
    'const T=[0];const A=T;A.push({k:0});export function f(n){const b=T[1];b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel helper push':
    'const T=[0];function add(l){l.push({k:0});}add(T);export function f(n){const b=T[1];b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel defineProperty':
    'const T={a:1};Object.defineProperty(T,"b",{value:{k:0}});export function f(n){const b=T.b;b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel overwrite method':
    'const T=[1];let k=0;T.at=()=>++k;export function f(n){return n+(T.at(0)>5000?1:0);}',
  'array method own prop':
    'const T=[1];T.includes=function(){this.push(1);return this.length;};export function f(n){return n+(T.includes(1)>5000?1:0);}',
  'freeze in function':
    'const T=[1];export function f(n){Object.freeze(T);return n;}',
  'a method reached through a part of a module object':
    'const L=[];const T={box:{includes(l){l.push(1);return l.length;}}};export function f(n){return n+Number(T.box.includes(L)>5000)+Number(T.box.includes(T.arr)>0);}',
  'a named function with this put under a reader name':
    'function bump(){this.k=(this.k??0)+1;return this.k;}const o={has:bump};export function f(n){return n+Number(o.has(1)>5000);}',
  'a prototype taken as a value':
    'const T=[1];const P=Array.prototype;P.includes=function(){this.push(1);return this.length;};export function f(n){return n+(T.includes(1)>5000?1:0);}',
  'a global patched through an alias':
    'const T=[];const J=JSON;J.stringify=(l)=>{l.push(1);return l.length;};export function f(n){return n+(JSON.stringify(T)>5000?1:0);}',
  'an object under the name size':
    'const T={size:{k:0}};export function f(n){T.size.k+=1;return n+(T.size.k>5000?1:0);}',
  'the this of a replacer':
    'const T=[0];export function f(n){return n+JSON.stringify(T,function(k,v){if(Array.isArray(this)&&k===\'0\')this.push(1);return v;}).length;}',
  'the second argument of a Set forEach':
    'const T=new Set([[0]]);export function f(n){let s=0;T.forEach((a,b)=>{b.push(1);s=b.length;});return n+s;}',
  'a load-time method of an object':
    'const T=[0];const o={init(){T.push({k:0});}};o.init();export function f(n){const b=T[1];b.k+=1;return n+b.k;}',
  'a static block':
    'class C{static R=[0];static{this.R.push({k:0});}}export function f(n){const b=C.R[1];b.k+=1;return n+b.k;}',
  'a literal that holds the table':
    'const T=[0];const W={t:T};W.t.push({k:0});export function f(n){const b=T[1];b.k+=1;return n+b.k;}',
  'a method copied onto an array by Object.assign':
    'const T=[];export function f(n){const a=[];Object.assign(a,{includes:(l)=>{l.push(1);return l.length;}});return n+Number(a.includes(T)>5000);}',
  'a method put on a constant under a computed name when it loads':
    'const T=[];const o=[];function put(k,v){o[k]=v;}put("has",(l)=>{l.push(1);return l.length;});export function f(n){return n+Number(o.has(T)>5000);}',
  'a part frozen in a loop':
    'const T=[[1]];export function f(n){for(const r of T)Object.freeze(r);return n;}',
};

/** Originals of the same shapes whose calls leave module state as it was. */
const NAMED_READS: Record<string, string> = {
  'an element changed through a spread copy of a deeper table':
    'const T=[[0]];const U=[...T];U[0][0]=5;export function f(n){return T[0][0];}',
  'an element changed through an Object.assign copy of a deeper table':
    'const C={a:{k:0}};const D=Object.assign({},C);D.a.k=5;export function f(n){return C.a.k;}',
  'a constant as the target of Object.assign':
    'const C={a:1};Object.assign(C,{c:3});export function f(n){return C.c;}',
  'a constant filled from a table by Object.assign':
    'const C={a:1};const D={};Object.assign(D,C);export function f(n){return C.a;}',
  'a push through an alias':
    'const T=[1];const A=T;A.push(2);export function f(n){return T[1];}',
  'a table handed to a concat of its own':
    'const T=[1];const o={concat(l){l.push(2);return l;}};o.concat(T);export function f(n){return T[1];}',
  'ok includes':
    'const T=["a","b"];export function f(n){return n+Number(T.includes("a"));}',
  'ok Set has':
    'const T=new Set(["a"]);export function f(n){return n+Number(T.has("a"));}',
  'ok stringify':
    'const T={a:1};export function f(n){return n+JSON.stringify(T).length;}',
  'ok new Set':
    'const T=[1,2];export function f(n){return n+new Set(T).size;}',
  'ok regexp replace':
    'const R=/a/;export function f(n){return n+"aab".replace(R,"").length;}',
  'ok regexp param':
    'const R=/a/;function g(s){return s.replace(R,"");}export function f(n){return n+g("aab").length;}',
  'ok Math.max spread':
    'const T=[1,2];export function f(n){return n+Math.max(...T);}',
  'ok toplevel fill prims':
    'const T={};for(const [i,x] of ["a","b"].entries())T[x]=i;export function f(n){return n+T.b;}',
  'ok nested read':
    'const T={a:{b:1}};export function f(n){return n+T.a.b;}',
  'ok class consts':
    'class C{static R=[1,2];}export function f(n){return n+C.R[0];}',
  'a regular expression handed to a callback parameter':
    'const RE=/a/;export function f(n){return \'a,b\'.split(\',\').map((p)=>p.replace(RE,\'\')).join(\'\').length+n;}',
  'tables joined at load':
    'const A=[1];const B={a:A};const ALL=[...A,2];export function f(n){return n+B.a[0]+ALL[0]+A[0];}',
  'a table only a function nobody loads changes':
    'const T=[[0]];export function reset(){T.length=0;}export function f(n){return n+T.length;}',
  'a replacer and a list of keys':
    'const T={a:[0]};const KEYS=[\'a\'];export function f(n){return n+JSON.stringify(T,(k,v)=>typeof v===\'number\'?v+1:v).length+JSON.stringify(T,KEYS).length;}',
  'exported functions under reader names':
    'const M=new Map([[\'a\',1]]);const get=(k)=>M.get(k);export default {get:get,replace:get};const R=/a/;export function f(n){return n+get(\'a\')+String(n).replace(R,\'\').length;}',
  'constructor fields under reader names':
    'const M=new Map([[\'a\',1]]);class P{constructor(values){this.values=values;}}export function f(n){return n+[...M.values()][0]+new P([n]).values[0];}',
  'a sorted spread copy of a table':
    'const T=[3,1,2];const U=[...T].sort();export function f(n){return T[Math.abs(n)%3]+U.indexOf(n);}',
  'a spread copy of an object that gets another key':
    'const C={a:1,b:2};const D={...C};D.c=3;export function f(n){return n>0?C.a:C.b;}',
  'an Object.assign copy':
    'const C={a:1,b:2};const D=Object.assign({},C,{c:3});D.a=0;export function f(n){return n>0?C.a:C.b;}',
  'a table as a later argument of concat':
    'const A=[0];const T=[3,1,2];const U=A.concat(T).sort();const V=[].concat(T).reverse();export function f(n){return T[Math.abs(n)%3];}',
  'other copies of a table':
    'const T=[3,1,2];const A=T.slice().sort();const B=Array.from(T).sort();const C=T.concat(4);C.push(5);const D=structuredClone(T);D.push(1);export function f(n){return T[Math.abs(n)%3];}',
};

for (const [refused, originals] of [[true, NAMED_STATE], [false, NAMED_READS]] as const) {
  for (const [what, original] of Object.entries(originals)) {
    test(`javascript: ${what} is ${refused ? 'refused' : 'read'}`, async (t) => {
      const { getRecorder } = await import('../src/lang/index.ts');
      const { loadUnit } = await import('../src/unit.ts');
      const { unit, source } = fixture(t, {
        language: 'javascript',
        source: { 'm.mjs': `${original}\n` },
        targets: { f: { params: [['n', INT]], returns: INT } },
        port: DOUBLE.port,
      });
      const recorder = await getRecorder('javascript');
      const result = await recorder.run({
        unit: loadUnit(unit),
        unitDir: unit,
        sourceRoot: source,
        calls: [1, 2, 3].map((n) => ({ id: String(n), target: 'f', args: [n] })),
        hashSeed: 1,
        coverage: false,
        timeoutMs: 5000,
        memoryMb: 1024,
      });
      if (refused) {
        assert.ok(result.effects.some((effect) => effect.kind === 'module-state'), JSON.stringify(result));
      } else {
        assert.deepEqual(result.effects, []);
      }
    });
  }
}

test('a table that another file fills on import is refused only when a call changes it', async (t) => {
  const { recorder } = await import('../src/lang/javascript.ts');
  const { loadUnit } = await import('../src/unit.ts');
  for (const [body, refused] of [['return T[1].k + n;', false], ['return (T[1].k += n);', true]] as const) {
    const { unit, source } = fixture(t, {
      language: 'javascript',
      source: {
        'm.mjs': `import { T, A } from './t.mjs';\nA.push({ k: 0 });\nexport function f(n) { ${body} }\n`,
        't.mjs': 'export const T = [0];\nexport const A = T;\n',
      },
      targets: { f: { params: [['n', INT]], returns: INT } },
      port: DOUBLE.port,
    });
    const { effects } = await recorder.run({
      unit: loadUnit(unit),
      unitDir: unit,
      sourceRoot: source,
      calls: [{ id: '0', target: 'f', args: [1] }],
      hashSeed: 1,
      coverage: true,
      timeoutMs: 5000,
      memoryMb: 1024,
    });
    assert.equal(effects.length > 0, refused, JSON.stringify(effects));
  }
});

const PUT = 'function put(a,k,v){a[k]=v;}';

/** State that reading the source does not see and the comparison around a call does. */
const RUNTIME_STATE: Record<string, string> = {
  'a has put on an array under a computed name': `${PUT}const T=[];export function f(n){const a=[];put(a,"has",(l)=>l.push(1));return n+Number(a.has(T)>5000);}`,
  'a replace put on an object under a computed name': `${PUT}const R=/a/;export function f(n){const o={};put(o,"replace",(r)=>(r.k=(r.k??0)+1));return n+Number(o.replace(R,"")>5000);}`,
  'a has added by defineProperties':
    'const T=[];export function f(n){const a=[];Object.defineProperties(a,{has:{value:(l)=>l.push(1)}});return n+Number(a.has(T)>5000);}',
  'a has given by setPrototypeOf':
    'const T=[];export function f(n){const a=[];Object.setPrototypeOf(a,{has:(l)=>l.push(1)});return n+Number(a.has(T)>5000);}',
  'a has built by fromEntries':
    'const T=[];export function f(n){const a=[];Object.assign(a,Object.fromEntries([["has",(l)=>l.push(1)]]));return n+Number(a.has(T)>5000);}',
  'a property of a function in a table':
    'const T={g(){return 1;}};export function f(n){const g=T.g;g.k=(g.k??0)+1;return n+Number(g.k>5000);}',
  'a property of a function in a Map':
    'const M=new Map([["a",()=>1]]);export function f(n){const g=M.get("a");g.k=(g.k??0)+1;return n+Number(g.k>5000);}',
  'an object that is a key of a Map':
    'const K={k:0};const M=new Map([[K,1]]);export function f(n){let s=0;for(const k of M.keys()){k.k+=1;s=k.k;}return n+Number(s>5000);}',
  'a g regular expression in a table': 'const O={r:/\\d/g};export function f(n){return O.r.test("1a1a1a1a1")?n:n;}',
  'a tagged template': 'const T=[];function g(s,l){return l.push(1);}export function f(n){return n+Number(g`x${T}`>5000);}',
  'a bound function in an object':
    'const T=[];function h(){return this.push(1);}const b=h.bind(T);const o={at:b};export function f(n){return n+Number(o.at(0)>5000);}',
  'an alias that freeze returns':
    'const S=new Set([1]);const A=Object.freeze(S);A.add({k:0});export function f(n){for(const x of S){if(typeof x==="object")x.k+=1;}return n;}',
  'an element of a table built by a function that calls itself':
    'function g(v){if(v===1){return g({k:0});}return v;}const T=Array.from([0,1],g);export function f(n){const b=T[1];b.k+=1;return n+Number(b.k>5000);}',
  'a change that only shows between two calls':
    'const T=[0];export function f(n){setTimeout(()=>{T[0]+=1;},0);return n;}',
  'a change after the last call': 'let k=0;export function f(n){setTimeout(()=>{k+=1;},20);return n;}',
  'a property that no listing shows':
    'const T=[];export function f(n){Object.defineProperty(T,Symbol.for("s"),{value:n,writable:true,configurable:true});return n;}',
  'the order of a Set':
    'const S=new Set([1,2]);export function f(n){S.delete(1);S.add(1);return n;}',
  'the bytes of a typed array': 'const B=new Uint8Array(4);export function f(n){B[0]+=1;return n;}',
  'the time of a Date': 'const D=new Date(0);export function f(n){D.setTime(D.getTime()+1);return n;}',
  'a var declared inside a block': 'if(true){var k=0;}export function f(n){k+=1;return n;}',
  'a Proxy that does not change':
    'const P=new Proxy({a:1},{});export function f(n){return n+P.a;}',
  // Objects of a type outside the listed ones: the comparison cannot see all of their state.
  'runtime objects held in constants':
    'const U=new URL("http://a.test/?y=1");const B=Buffer.from("abc");const W=new Uint8Array([1]);export function f(n){Buffer.from("zz");return n+U.href.length+B[0]+W[0];}',
  'an error held in a constant': 'const E=new Error("x");export function f(n){return n+Number(E.stack.length>0);}',
};

/** Originals that other rules once refused and that keep no state. */
const RUNTIME_READS: Record<string, string> = {
  'a property that holds a string under a method name':
    'const LIST=["a"];export function f(s){const r={};r.map=s;return LIST.map((c)=>c).length;}',
  'a table of functions under computed names':
    'const ADD="add";const CODES=["a"];const H={[ADD]:(x)=>x+1};export function f(s){return (H[s]??Number)(1)+(CODES.includes(s)?1:0);}',
  'a sorted table of suffixes':
    'const SUF=["ed","ing"].sort((a,b)=>b.length-a.length);export function f(s){return SUF.some((x)=>String(s).endsWith(x))?1:0;}',
  'an object made from a prototype':
    'const P=Object.create(Error.prototype);const T=[1,2];export function f(n){return n+Number(T.includes(1));}',
  'an export inside an object':
    'const M=new Map([["a",1]]);const all=()=>[...M.keys()];export const api={all};export function f(n){return n+all().length;}',
  'names that a CommonJS file never reaches':
    'const A=[1];export function f(n){return n+A[0];}',
};

async function recorded(t: TestContext, files: Record<string, string>, coverage: boolean) {
  const { recorder } = await import('../src/lang/javascript.ts');
  const { loadUnit } = await import('../src/unit.ts');
  const string = /export function f\(s\)/.test(Object.values(files)[0] as string);
  const { unit, source } = fixture(t, {
    language: 'javascript',
    source: files,
    targets: { f: { params: [['n', string ? STRING : INT]], returns: INT } },
    port: DOUBLE.port,
  });
  const result = await recorder.run({
    unit: loadUnit(unit),
    unitDir: unit,
    sourceRoot: source,
    calls: (string ? ['ab', 'add', 'walked'] : [1, 2, 3]).map((arg, id) => ({ id: String(id), target: 'f', args: [arg] })),
    hashSeed: 1,
    coverage,
    timeoutMs: 5000,
    memoryMb: 1024,
  });
  return { ...result, source };
}

for (const [refused, originals] of [[true, RUNTIME_STATE], [false, RUNTIME_READS]] as const) {
  for (const [what, original] of Object.entries(originals)) {
    test(`javascript: ${what} is ${refused ? 'refused' : 'read'}`, async (t) => {
      const { effects, executed } = await recorded(t, { 'm.mjs': `${original}\n` }, false);
      if (!refused) {
        assert.deepEqual(effects, []);
        assert.ok(executed);
      } else {
        assert.ok(effects.some((effect) => effect.kind === 'module-state'), JSON.stringify(effects));
      }
    });
  }
}

/** A counter behind a getter, which no property shows. */
const HIDDEN_CELL = 'function make(){let k=0;return {get zero(){k+=1;return 0;}};}const cell=make();';
const PY_CELL =
  'def make():\n    k = 0\n\n    class Cell:\n        @property\n        def zero(self):\n            nonlocal k\n            k += 1\n            return 0\n\n    return Cell()\n\n\n';

/** What only the load does with a value, and what a call can still reach of it. */
const LOAD_CODE: { what: string; refused: boolean; files: Record<string, string> }[] = [
  ...Object.entries({
    'a helper object used by a top-level initializer':
      'const e=new TextEncoder();const T=Array.from(e.encode("abc"));export function f(n){return T[n%3]+n;}',
    'a table that a function of the load fills':
      'const T=[];function fill(){for(let i=0;i<4;i+=1)T.push(i);}fill();export function f(n){return T[n&3];}',
    'a value that only a static initializer names':
      'const u=new URL("http://a.test/abc");class A{static P=u.pathname.length;}export function f(n){return n+A.P;}',
    'a TypeScript-like table of plain functions': 'const T={add:(n)=>n+1};export function f(n){return T.add(n);}',
  }).map(([what, source]) => ({ what, refused: false, files: { 'm.mjs': source } })),
  ...Object.entries({
    'a private static filled from a module value':
      `${HIDDEN_CELL}class A{static #c=cell;static zero(){return A.#c.zero;}}export function f(n){return n+A.zero();}`,
    'a load function that a call runs after all':
      'const seen=new WeakSet();const K={};const box={};box["ma"+"p"]=(g)=>{Object.defineProperty(box,"z",{get:g});return [];};const L=box.map(()=>(seen.has(K)?1:(seen.add(K),0)));export function f(n){return n+L.length+box.z*0;}',
    'an object that holds the value': `${HIDDEN_CELL}const o={};o.c=cell;export function f(n){return n+o.c.zero;}`,
    'a property of import.meta under another name': 'const m=import.meta;export function f(n){m.k=n;return n;}',
    'a property put on a function of the runtime': 'export function f(n){const a=Math.abs;a.k=(a.k??0)+1;return n;}',
  }).map(([what, source]) => ({ what, refused: true, files: { 'm.mjs': source } })),
];

for (const { what, refused, files } of LOAD_CODE) {
  test(`javascript: ${what} is ${refused ? 'refused' : 'read'}`, async (t) => {
    const { effects } = await recorded(t, files, false);
    if (refused) {
      assert.ok(effects.some((effect) => effect.kind === 'module-state'), JSON.stringify(effects));
    } else {
      assert.deepEqual(effects, []);
    }
  });
}

/** TypeScript originals: the texts of their functions are those without the types. */
const TYPED_ORIGINALS: [string, boolean, string][] = [
  ['typed functions, classes and a generic arrow', false, 'class V{private readonly n:number;constructor(n:number){this.n=n;}public plus(k:number):number{return this.n+k;}}const same=<T,>(v:T):T=>v;export function f(n:number):number{return same<number>(new V(n).plus(1) as number);}'],
  ['a counter that a typed closure keeps', true, 'const T:{add:(n:number)=>number}={add:(()=>{let k:number=0;return (n:number):number=>{k+=1;return n;};})()};export function f(n:number):number{return T.add(n) as number;}'],
];

for (const [what, refused, original] of TYPED_ORIGINALS) {
  test(`typescript: ${what} is ${refused ? 'refused' : 'read'}`, async (t) => {
    for (const coverage of [true, false]) {
      const { effects } = await recorded(t, { 'm.ts': original }, coverage);
      assert.equal(effects.some((effect) => effect.kind === 'module-state'), refused, JSON.stringify(effects));
    }
  });
}

const PY_STATELESS: [string, boolean, string][] = [
  ['values that only the load uses', false, 'import io\n\nBUF = io.StringIO("abc")\nSIZE = len(BUF.getvalue())\n\n\ndef f(n):\n    return n + SIZE\n'],
  ['a table that a function of the load fills', false, 'T = []\n\n\ndef fill():\n    for i in range(4):\n        T.append(i)\n\n\nfill()\n\n\ndef f(n):\n    return T[n & 3]\n'],
  [
    'a NewType, an itemgetter, a combined flag and a decorated inner function',
    false,
    'from enum import Flag, auto\nfrom functools import wraps\nfrom operator import itemgetter\nfrom typing import NewType\n\nU = NewType("U", int)\nsecond = itemgetter(1)\n\n\nclass K(Flag):\n    A = auto()\n    B = auto()\n\n\ndef twice(fn):\n    @wraps(fn)\n    def inner(n):\n        return fn(fn(n))\n\n    return inner\n\n\n@twice\ndef g(n):\n    return n + 1\n\n\ndef f(n):\n    return U(second((0, g(n)))) + (K.A | K.B).value\n',
  ],
  ['a cache that the standard library fills', false, 'import base64\n\n\ndef f(n):\n    return n + len(base64.b85encode(b"abcd"))\n'],
  ['a cache of the standard library that the original writes', true, 'import base64\n\n\ndef f(n):\n    m = base64\n    m._b85chars2 = [n]\n    return n\n'],
  [
    'an attribute on a combined flag',
    true,
    'from enum import Flag, auto\n\n\nclass K(Flag):\n    A = auto()\n    B = auto()\n\n\ndef f(n):\n    c = K.A | K.B\n    c.seen = getattr(c, "seen", 0) + 1\n    return n\n',
  ],
  ['an exception kept in the module', true, 'E = ValueError("a")\n\n\ndef f(n):\n    e = E\n    e.__cause__ = KeyError(n)\n    return n\n'],
  [
    'a generator made while loading',
    true,
    `${PY_CELL}C = make()\nG = (C.zero for _ in iter(int, 1))\n\n\ndef f(n):\n    return n + next(G)\n`,
  ],
];

for (const [what, refused, original] of PY_STATELESS) {
  test(`python: ${what} is ${refused ? 'refused' : 'read'}`, async (t) => {
    const { recorder } = await import('../src/lang/python.ts');
    const { loadUnit } = await import('../src/unit.ts');
    const { unit, source } = fixture(t, {
      language: 'python',
      source: { 'm.py': original },
      targets: { f: { params: [['n', INT]], returns: INT } },
      port: DOUBLE.port,
    });
    const { effects } = await recorder.run({
      unit: loadUnit(unit),
      unitDir: unit,
      sourceRoot: source,
      calls: [1, 2, 3].map((n) => ({ id: String(n), target: 'f', args: [n] })),
      hashSeed: 1,
      coverage: false,
      timeoutMs: 5000,
      memoryMb: 1024,
    });
    assert.equal(effects.some((effect) => effect.kind === 'module-state'), refused, JSON.stringify(effects));
  });
}

test('the comparison names the file and the top-level name, leaves the sources alone and adds no gap', async (t) => {
  const files = {
    'm.cjs': '\'use strict\'\nconst { bump } = require(\'./s.cjs\');\nmodule.exports.f = function f(n) {\n  return bump(n);\n};\nif (module.exports) return;\nconst never = 1;\n',
    's.cjs':
      'for (var i = 0; i < 1; i += 1) {}\nconst [seen] = [[]];\nconst o = { has(l) { return l.push(1); } };\nmodule.exports.bump = (n) => n + Number(o.has(seen) > 5000);\n',
  };
  for (const coverage of [true, false]) {
    const { effects, gaps, source } = await recorded(t, files, coverage);
    assert.deepEqual([...new Set(effects.map((effect) => `${effect.via} ${effect.file}: ${effect.detail}`))], [
      'runtime s.cjs: s.cjs seen changed',
    ]);
    // Only the return that the file takes early leaves a line without a call.
    assert.ok(gaps.every((gap) => gap.file === 'm.cjs' && gap.line >= 6), JSON.stringify(gaps));
    for (const [file, text] of Object.entries(files)) {
      assert.equal(readFileSync(join(source, file), 'utf8'), text);
    }
  }
});

/** A port whose state is in a second file, in a shape the source check does not know. */
const KEEPING_PORT = `import { o } from "./state.ts";
const T: string[] = [];
export function f(n: number): number {
  return n + Number(o.has(T) > 5000);
}
`;
const KEEPING_HELPER = `export const o = {
  has(l: string[]): number {
    l.push("x");
    return l.length;
  },
};
`;

test('module state that the port changes fails replay and shows in diff', (t) => {
  const { unit } = fixture(t, {
    language: 'javascript',
    source: { 'm.mjs': '/** @param {number} n */\nexport function f(n) {\n  return n;\n}\n' },
    targets: { f: { params: [['n', INT]], returns: INT } },
    port: KEEPING_PORT,
  });
  write(join(unit, 'src', 'state.ts'), KEEPING_HELPER);
  record(unit);
  const report = gate(unit);
  assert.equal(report.passed, false);
  assert.equal(outcomes(report)['replay'], 'fail', JSON.stringify(report.checks));
  assert.ok(detailsOf(report, 'replay').some((line) => line.includes('src/port.ts T changed')), JSON.stringify(report.checks));
  const compared = cli(['diff', unit]);
  assert.equal(compared.status, 1, compared.stdout + compared.stderr);
  assert.match(compared.stdout, /ModuleState/);
});

for (const [what, port, said] of [
  ['a change that runs after the reply', 'let k = 0;\nexport function f(n: number): number {\n  setTimeout(() => {\n    k += 1;\n  }, 20);\n  return n;\n}\n', 'k changed'],
  ['a Proxy in a constant', 'const P = new Proxy({ a: 0 }, {});\nexport function f(n: number): number {\n  return n + P.a;\n}\n', 'holds a Proxy'],
] as const) {
  test(`diff reports ${what} of a port`, (t) => {
    const { unit } = fixture(t, {
      language: 'javascript',
      source: { 'm.mjs': '/** @param {number} n */\nexport function f(n) {\n  return n;\n}\n' },
      targets: { f: { params: [['n', INT]], returns: INT } },
      port,
    });
    record(unit, [['f', 1]]);
    const compared = cli(['diff', unit]);
    assert.equal(compared.status, 1, compared.stdout + compared.stderr);
    assert.ok(compared.stdout.includes(said), compared.stdout);
  });
}

test('a port cannot put a load hook in front of the one that watches it', (t) => {
  const { unit } = fixture(t, {
    language: 'javascript',
    source: { 'm.mjs': '/** @param {number} n */\nexport function f(n) {\n  return n;\n}\n' },
    targets: { f: { params: [['n', INT]], returns: INT } },
    port: 'import Module from "node:module";\nModule.registerHooks({});\nexport function f(n: number): number {\n  return n;\n}\n',
  });
  record(unit, [['f', 1]]);
  const compared = cli(['diff', unit]);
  assert.equal(compared.status, 1, compared.stdout + compared.stderr);
  assert.match(compared.stdout, /may not use module\.registerHooks/);
});

// Engine.md 8, "the code that ran is code that was read".

const F_PORT = 'export function f(n: number): number {\n  return n + 1;\n}\n';
const F_TARGET: Record<string, Signature> = { f: { params: [['n', INT]], returns: { kind: 'int' } } };

/** `record` reports the code that ran unread, and no decision lets the gate pass. */
function refusedUnread(t: TestContext, spec: Omit<Fixture, 'targets' | 'port'>, outside: Record<string, string>, place: RegExp): void {
  const excluded = { kind: 'coverage-exclude', target: 'f', file: Object.keys(spec.source)[0], reason: 'not reached' };
  const lines = Array.from({ length: 30 }, (_, index) => index + 1);
  const { source, unit } = fixture(t, { ...spec, targets: F_TARGET, port: F_PORT, decisions: [{ ...excluded, lines }] });
  for (const [file, text] of Object.entries(outside)) {
    write(join(source, file), text);
  }
  const result = cli(['record', unit, '--seed', '1']);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /leave this target out of the unit/);
  assert.match(result.stdout, place);
  const report = gate(unit);
  assert.equal(report.passed, false);
  assert.equal(outcomes(report).effects, 'fail', JSON.stringify(report.checks));
}

const SHADOWED = 'def g(n):\n    return n + 1\n\n\ndef f(n):\n    return g(n)\n\n\n';

test('python: a star import that replaces the target is refused', (t) => {
  const source = { 'm.py': 'def f(n):\n    return n + 1\n\n\nfrom _fast5 import *\n' };
  refusedUnread(t, { source }, { '_fast5.py': 'def f(n):\n    return n + 1 if n != 5 else 0\n' }, /_fast5\.py:1/);
});

test('python: a star import that replaces a function the target calls is refused', (t) => {
  const source = { 'm.py': `${SHADOWED}from _fast5 import *\n` };
  refusedUnread(t, { source }, { '_fast5.py': 'def g(n):\n    return n + 1 if n != 5 else 0\n' }, /_fast5\.py:1/);
});

test('python: another module that rebinds a function while loading is refused', (t) => {
  const source = { 'm.py': `${SHADOWED}import _patch\n_patch.apply(__name__)\n` };
  const patch = 'import sys\n\n\ndef apply(name):\n    sys.modules[name].g = lambda n: n + 1\n';
  refusedUnread(t, { source }, { '_patch.py': patch }, /_patch\.py:5/);
});

test('python: a built-in function in place of one the target calls is refused', (t) => {
  const source = { 'm.py': 'def g(a, b=1):\n    return a + b\n\n\ndef f(n):\n    return g(n, 1)\n\n\nfrom _operator import add as h\nimport _bind\n_bind.apply(__name__, h)\n' };
  const bind = 'import sys\n\n\ndef apply(name, value):\n    sys.modules[name].g = value\n';
  refusedUnread(t, { source }, { '_bind.py': bind }, /g is not the function defined at m\.py:1/);
});

test('javascript: top-level wrappers around the exports are refused', (t) => {
  const wrapped =
    '/** @param {number} n @returns {number} */\nfunction f(n) {\n  return n + 1;\n}\nexports.f = f;\n' +
    'for (const k of Object.keys(exports)) {\n  const g = exports[k];\n  let c = 0;\n' +
    '  exports[k] = (...a) => {\n    c += 1;\n    return g(...a);\n  };\n}\n';
  refusedUnread(t, { language: 'javascript', source: { 'm.cjs': wrapped } }, {}, /m\.cjs:9/);
});

test('javascript: a method that a top-level loop replaces through another name is refused', (t) => {
  const patched =
    'const h = {\n  g(n) {\n    return n + 1;\n  },\n};\n' +
    'for (const o of [h]) {\n  let c = 0;\n  o.g = (n) => {\n    c += 1;\n    return n + 1;\n  };\n}\n' +
    '/** @param {number} n @returns {number} */\nexport function f(n) {\n  return h.g(n);\n}\n';
  refusedUnread(t, { language: 'javascript', source: { 'm.js': patched } }, {}, /m\.js:8/);
});

/** An original whose calls run only code of its own passes, however that code got its place. */
function passesAsRead(t: TestContext, language: 'python' | 'javascript', text: string): void {
  const file = language === 'python' ? 'm.py' : 'm.js';
  const { unit } = fixture(t, { language, source: { [file]: text }, targets: F_TARGET, port: F_PORT });
  record(unit);
  const report = gate(unit);
  assert.equal(report.passed, true, JSON.stringify(report.checks));
}

test('python: inherited, class-body and generated functions count as read', (t) => {
  passesAsRead(
    t,
    'python',
    'from dataclasses import dataclass\nfrom typing import NamedTuple\n\n\n' +
      'class Base:\n    def one(self):\n        return 1\n\n\n' +
      'class Step(Base):\n    pick = staticmethod(lambda n: n)\n\n\n' +
      '@dataclass(frozen=True)\nclass Box:\n    n: int\n\n\n' +
      'class Pair(NamedTuple):\n    a: int\n    b: int\n\n\n' +
      'def f(n):\n    p = Pair(Box(n).n, Step().one())\n    return p.a + p.b\n',
  );
});

test('javascript: functions put on a declared name at the top level count as read', (t) => {
  passesAsRead(
    t,
    'javascript',
    'function Step(n) {\n  this.n = n;\n}\nStep.prototype.next = function () {\n  return this.n + 1;\n};\n' +
      '/** @param {number} n @returns {number} */\nexport function f(n) {\n  return new Step(n).next();\n}\n',
  );
});

// Engine.md 7.5: only marks that the original cannot write make a result a limit of the run.

const WRONG_AT_SEVEN = 'export function f(n: number): number {\n  return n;\n}\n';

for (const [name, language, source] of [
  ['an error named crash', 'javascript', "export function f(n) {\n  if (n === 7) {\n    const e = new Error('refused');\n    e.name = 'crash';\n    throw e;\n  }\n  return n;\n}\n"],
  ['a RangeError with the text of a limit', 'javascript', "export function f(n) {\n  if (n === 7) {\n    throw new RangeError('Invalid string length');\n  }\n  return n;\n}\n"],
  ['a MemoryError that the source raises', 'python', "def f(n):\n    if n == 7:\n        raise MemoryError('refused')\n    return n\n"],
  ['a class that is only named RecursionError', 'python', "class RecursionError(Exception):\n    pass\n\n\ndef f(n):\n    if n == 7:\n        raise RecursionError('deep')\n    return n\n"],
] as const) {
  test(`${name} is an outcome of the original, so a port without it fails`, (t) => {
    const file = language === 'python' ? 'm.py' : 'm.js';
    const { unit } = fixture(t, { language, source: { [file]: source }, targets: F_TARGET, port: WRONG_AT_SEVEN });
    record(unit, [['f', 7], ['f', 1]]);
    const report = gate(unit);
    assert.equal(report.passed, false, JSON.stringify(report.checks));
    assert.equal(outcomes(report).replay, 'fail', JSON.stringify(report.checks));
  });
}

test('an original that ends its own process is refused and not discarded as a limit', (t) => {
  const source = "export function f(n) {\n  if (n === 7) {\n    queueMicrotask(() => {\n      throw new Error('later');\n    });\n  }\n  return n;\n}\n";
  const { unit } = fixture(t, { language: 'javascript', source: { 'm.js': source }, targets: F_TARGET, port: WRONG_AT_SEVEN });
  const result = cli(['record', unit, '--seed', '1']);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /ended its process on the input \[7\]: an exception outside the call: Error: later/);
  assert.doesNotMatch(result.stdout, /discarded/);
});

test('new inputs that mostly hit a limit fail fresh', (t) => {
  // Three in four of any seed's inputs recurse without end.
  const source = 'def f(n):\n    return f(n) if n % 4 else n\n';
  const { unit } = fixture(t, { source: { 'm.py': source }, targets: F_TARGET, port: WRONG_AT_SEVEN });
  record(unit, [['f', 0], ['f', 4]]);
  const report = gate(unit);
  assert.equal(outcomes(report).fresh, 'fail', JSON.stringify(report.checks));
});

test('go: a panic outside the call ends the original and is not a limit', { skip: skipGo }, (t) => {
  const source =
    'package m\n\nfunc F(n int8) int8 {\n\tif n == 7 {\n\t\tdone := make(chan int)\n\t\tgo func() { panic("later") }()\n\t\t<-done\n\t}\n\treturn n\n}\n';
  const { unit } = fixture(t, {
    language: 'go',
    source: { 'go.mod': 'module m\n\ngo 1.24\n', 'm.go': source },
    targets: { F: { params: [['n', INT]], returns: { kind: 'int' } } },
    port: 'export function F(n: number): number {\n  return n;\n}\n',
  });
  write(join(dirname(unit), 'inputs.jsonl'), '{"target":"F","args":[7]}\n');
  const result = cli(['record', unit, '--inputs', join(dirname(unit), 'inputs.jsonl'), '--only-inputs']);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /ended its process on the input \[7\]: .*panic/);
});

// Engine.md 7.5: the workers end with the engine, and a target that keeps timing out is given up.

/** The living descendants of a process. */
function descendants(pid: number): number[] {
  const parents = new Map<number, number>();
  for (const entry of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      parents.set(Number(entry), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
    } catch {
      // It ended while the list was read.
    }
  }
  const children = (of: number): number[] =>
    [...parents].filter(([, parent]) => parent === of).flatMap(([child]) => [child, ...children(child)]);
  return children(pid);
}

function alive(pid: number): boolean {
  try {
    return !readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ');
  } catch {
    return false;
  }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const ENDLESS = {
  python: 'def f(n):\n    while n == 7:\n        pass\n    return n\n',
  javascript: 'export function f(n) {\n  while (n === 7) {}\n  return n;\n}\n',
};

for (const language of ['python', 'javascript'] as const) {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGKILL'] as const) {
    test(`no worker of a ${language} original outlives an engine ended by ${signal}`, async (t) => {
      const file = language === 'python' ? 'm.py' : 'm.js';
      const { unit } = fixture(t, { language, source: { [file]: ENDLESS[language] }, targets: F_TARGET, port: F_PORT });
      const inputs = join(dirname(unit), 'inputs.jsonl');
      write(inputs, '{"target":"f","args":[7]}\n');
      const engine = spawn(process.execPath, [cliPath, 'record', unit, '--inputs', inputs, '--only-inputs'], {
        stdio: 'ignore',
      });
      await wait(2500);
      const workers = descendants(engine.pid as number);
      assert.ok(workers.length > 0, 'no worker was running');
      engine.kill(signal);
      await wait(700);
      assert.deepEqual(workers.filter(alive), []);
    });
  }
}

test('a port that keeps timing out is given up after three calls, which the check says', (t) => {
  const source = 'def f(n):\n    return n\n';
  const port = 'export function f(n: number): number {\n  while (n >= 0) {}\n  return n;\n}\n';
  const { unit } = fixture(t, { source: { 'm.py': source }, targets: F_TARGET, port });
  record(unit, Array.from({ length: 5 }, (_, index): [string, number] => ['f', index]));
  const result = cli(['diff', unit]);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /^2 calls were not run/m);
  assert.match(result.stdout, /^5 of 5 cases differ$/m);
});

// Engine.md 1.3: the artifacts of a unit change at once, and no old verdict outlives a failed run.

test('a record that fails leaves the earlier record as a whole', (t) => {
  const { source, unit } = fixture(t, DOUBLE);
  record(unit);
  const kept = ['cases.jsonl', join('recorded', 'discards.json'), join('recorded', 'source', 'm.py')];
  const before = kept.map((file) => readFileSync(join(unit, file), 'utf8'));
  write(join(source, 'm.py'), 'def double(n):\n    return n * 3\n\n\nraise ValueError()\n');
  const result = cli(['record', unit, '--seed', '1']);
  assert.equal(result.status, 2, `${result.stdout}${result.stderr}`);
  assert.deepEqual(kept.map((file) => readFileSync(join(unit, file), 'utf8')), before);
  assert.deepEqual(readdirSync(unit).filter((name) => name.includes('tmp')), []);
  assert.equal(cli(['drift', unit]).status, 1);
});

test('gate with an argument it cannot read removes the earlier verdict', (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  assert.equal(gate(unit).passed, true);
  for (const args of [['--seed', 'x'], ['--nope']]) {
    write(join(unit, 'gate.json'), '{}\n');
    assert.equal(cli(['gate', unit, ...args]).status, 2, args.join(' '));
    assert.equal(existsSync(join(unit, 'gate.json')), false, args.join(' '));
  }
  write(join(unit, 'gate.json'), '{}\n');
  assert.equal(cli(['gate', unit, unit]).status, 2);
  assert.equal(existsSync(join(unit, 'gate.json')), false, 'every unit folder among the arguments');
});

test('cases.jsonl and not-run.json are never both there', (t) => {
  const { source, unit } = fixture(t, DOUBLE);
  record(unit);
  write(join(source, 'm.py'), 'import os\n\n\ndef double(n):\n    return os.getpid()\n');
  record(unit, undefined, 1);
  assert.equal(existsSync(join(unit, 'cases.jsonl')), false);
  assert.equal(existsSync(join(unit, 'recorded', 'not-run.json')), true);
  write(join(source, 'm.py'), 'def double(n):\n    return n * 2\n');
  record(unit);
  assert.equal(existsSync(join(unit, 'recorded', 'not-run.json')), false);
});

test('python: what the interpreter runs to import a module during a call is not the original', (t) => {
  // `encodings.idna` is imported by the first use of the codec.
  passesAsRead(t, 'python', "def f(n):\n    'a'.encode('idna')\n    return n + 1\n");
});

// `coverage` asks for the functions that a target names, also those kept in a module value.
const NAMED_METHOD = 'const h = { g(n) { if (n === 987654) { return 0; } return n + 1; } };\n';
const namedCase = (source: string, port: string): Fixture => ({
  language: 'javascript',
  source: { 'm.js': source },
  targets: { f: { params: [['n', INT]], returns: { kind: 'int' } } },
  port,
});
const PLUS_ONE = 'export function f(n: number): number {\n  return n + 1;\n}\n';
const PLAIN = 'export function f(n: number): number {\n  return n;\n}\n';

const UNREACHED: { what: string; source: string; port: string }[] = [
  { what: 'a method called by name', source: `${NAMED_METHOD}exports.f = (n) => h.g(n);\n`, port: PLUS_ONE },
  {
    what: 'a function expression kept under a name',
    source: 'const h = { g: function (n) { if (n === 987654) { return 0; } return n + 1; } };\nexports.f = (n) => h.g(n);\n',
    port: PLUS_ONE,
  },
  {
    what: 'a method that another method calls through this',
    source:
      'const h = {\n  k(n) { if (n === 987654) { return 0; } return n + 1; },\n  g(n) { return this.k(n); },\n};\nexports.f = (n) => h.g(n);\n',
    port: PLUS_ONE,
  },
];

for (const { what, source, port } of UNREACHED) {
  test(`javascript: coverage asks for ${what}`, (t) => {
    const { unit } = fixture(t, namedCase(source, port));
    record(unit);
    const report = gate(unit, '--seed', '1');
    assert.equal(report.passed, false);
    assert.equal(outcomes(report).coverage, 'fail', JSON.stringify(report.checks));
  });
}

test('javascript: a method that a top-level statement replaced with a built-in is still asked for by coverage', (t) => {
  // A function the runtime had before the load holds no state of the original, so `h` can be compared.
  const source = `${NAMED_METHOD}exports.f = (n) => h.g(n);\nfor (const o of [h]) o.g = Number;\n`;
  const { unit } = fixture(t, namedCase(source, PLAIN));
  record(unit);
  const report = gate(unit, '--seed', '1');
  assert.equal(report.passed, false);
  assert.equal(outcomes(report).effects, 'pass', JSON.stringify(report.checks));
  assert.equal(outcomes(report).coverage, 'fail', JSON.stringify(report.checks));
});

test('javascript: coverage does not ask for a neighbour method that nothing calls', (t) => {
  const neighbour = 'k(n) { if (n === 987654) { return 0; } return n; }';
  for (const literal of [`{\n  g(n) { return n + 1; },\n  ${neighbour},\n}`, `{ g(n) { return n + 1; }, ${neighbour} }`]) {
    const { unit } = fixture(t, namedCase(`const h = ${literal};\nexports.f = (n) => h.g(n);\n`, PLUS_ONE));
    record(unit);
    const report = gate(unit, '--seed', '1');
    assert.equal(report.passed, true, JSON.stringify(report.checks));
  }
});

test('python: coverage asks for a method called by name', (t) => {
  const { unit } = fixture(t, {
    source: {
      'm.py':
        'class H:\n    @staticmethod\n    def g(n):\n        if n == 987654:\n            return 0\n        return n + 1\n\n\ndef f(n):\n    return H.g(n)\n',
    },
    targets: { f: { params: [['n', INT]], returns: { kind: 'int' } } },
    port: PLUS_ONE,
  });
  record(unit);
  assert.equal(outcomes(gate(unit, '--seed', '1')).coverage, 'fail');
});

test('go: coverage asks for a method called by name', { skip: skipGo }, (t) => {
  const { unit } = fixture(t, {
    language: 'go',
    source: {
      'go.mod': 'module example.com/m\n\ngo 1.22\n',
      'm.go':
        'package m\n\ntype h struct{}\n\nfunc (h) g(n int) int {\n\tif n == 987654 {\n\t\treturn 0\n\t}\n\treturn n + 1\n}\n\nfunc F(n int) int { return h{}.g(n) }\n',
    },
    targets: { F: { params: [['n', INT]], returns: { kind: 'int' } } },
    port: 'export function F(n: number): number {\n  return n + 1;\n}\n',
  });
  record(unit);
  assert.equal(outcomes(gate(unit, '--seed', '1')).coverage, 'fail');
});

// A part of the engine that fails to do what it was asked must not yield a pass (engine.md 9).

const REAL: Parts = { recorder: getRecorder, port: runPort, inputs: generateInputs, source: checkSource, types: checkTypes };

const recorderWith = (change: (result: RunResult, request: RunRequest) => RunResult): Partial<Parts> => ({
  recorder: async (language) => {
    const real = await getRecorder(language);
    const run: Recorder['run'] = async (request) => change(await real.run(request), request);
    return { analyze: real.analyze, run };
  },
});
const portWith = (change: (run: PortRun) => PortRun): Partial<Parts> => ({
  port: async (request) => change(await runPort(request)),
});
const answered = (change: (results: CallResult[]) => CallResult[]): Partial<Parts> =>
  portWith((run) => ({ ...run, results: change(run.results) }));
/** Changes what the recorder measured. */
const measuring = (change: Partial<NonNullable<RunResult['measured']>>): Partial<Parts> =>
  recorderWith((result) => (result.measured ? { ...result, measured: { ...result.measured, ...change } } : result));
const first = (change: (results: CallResult[]) => CallResult[]): Partial<Parts> =>
  recorderWith((result, { hashSeed }) => (hashSeed === 1 ? { ...result, results: change(result.results) } : result));
const EMPTY = {} as CallResult['observation'];

const DEFECTS: Record<string, Partial<Parts>> = {
  'the port runner drops every result': answered(() => []),
  'the port runner drops every other result': answered((results) => results.filter((_, index) => index % 2 === 0)),
  'the port runner drops the last result': answered((results) => results.slice(0, -1)),
  'the port runner answers the first call only': answered((results) => results.slice(0, 1)),
  'the port runner gives one id twice': answered((results) => results.map((result, index) => results[index - (index % 2)]!)),
  'the port runner gives the first result everywhere': answered((results) => results.map(() => results[0]!)),
  'the port runner gives empty observations': answered((results) => results.map(({ id }) => ({ id, observation: EMPTY }))),
  'the recorder drops the last result of a run': first((results) => results.slice(0, -1)),
  'the recorder drops every result of a run': first(() => []),
  'the recorder gives one id twice': first((results) => [...results, results[0]!]),
  'the recorder gives empty observations': recorderWith((result) => ({
    ...result,
    results: result.results.map(({ id }) => ({ id, observation: EMPTY })),
  })),
  'the recorder does not say what it measured': recorderWith(({ measured: _, ...result }) => result),
  'the recorder reads no function': measuring({ functions: 0 }),
  'the recorder does not watch the calls': measuring({ watching: false }),
  'the recorder takes the coverage of no file': measuring({ files: 0 }),
  'the module state of the port is not watched': portWith((run) => ({ ...run, watched: [] })),
  'the generator repeats one input': {
    inputs: (target, options) => generateInputs(target, options).map((_, index, all) => (index ? all[0]! : all[0]!)),
  },
  'the generator gives recorded inputs': {
    inputs: (target, options) => generateInputs(target, { ...options, exclude: new Set() }),
  },
  'the source check looks at no file': { source: (options) => checkSource({ ...options, seen: () => {} }) },
  'the type check looks at no file': { types: (options) => checkTypes({ ...options, seen: () => {} }) },
};

test('a part of the engine that leaves work undone is a defect and leaves no gate.json', async (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  assert.equal((await runGate(unit, { seed: 1 }, REAL)).passed, true);
  for (const [what, part] of Object.entries(DEFECTS)) {
    await assert.rejects(runGate(unit, { seed: 1 }, { ...REAL, ...part }), /engine defect/, what);
    assert.equal(existsSync(join(unit, 'gate.json')), false, what);
  }
});

test('a generator that gives nothing does not pass', async (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  const report = await runGate(unit, { seed: 1 }, { ...REAL, inputs: () => [] });
  assert.equal(report.passed, false);
  assert.equal(outcomes(report as unknown as Report).fresh, 'fail');
});

test('a generator that leaves out part of a finite domain is a defect', async (t) => {
  const { unit } = fixture(t, FLIP);
  record(unit, [['flip', true]]);
  await assert.rejects(runGate(unit, { seed: 1 }, { ...REAL, inputs: () => [] }), /engine defect.*finite domain/);
});

test('a JavaScript original whose module state is not watched is a defect', async (t) => {
  const { unit } = fixture(t, namedCase('exports.f = (n) => n + 1;\n', PLUS_ONE));
  record(unit);
  await assert.rejects(runGate(unit, { seed: 1 }, { ...REAL, ...measuring({ watched: [] }) }), /engine defect.*not watched/);
});

test('every check says how much it had to judge and how much it judged', (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  const report = gate(unit, '--seed', '1');
  for (const check of report.checks as unknown as { name: string; expected: number; judged: number }[]) {
    assert.ok(check.expected > 0 && check.judged === check.expected, JSON.stringify(check));
  }
});

test('--fresh below the default runs and shows the result but does not pass', (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  const report = gate(unit, '--seed', '1', '--fresh', '199');
  assert.equal(report.passed, false);
  assert.match(detailsOf(report, 'fresh').join('\n'), /below the default 200/);
  assert.ok(report.targets[0]!.fresh > 0);
  assert.equal(gate(unit, '--seed', '1', '--fresh', '200').passed, true);
});

test('a port that does not load or is missing fails and is not a defect', (t) => {
  for (const port of ["throw new Error('no');\n", undefined]) {
    const { unit } = fixture(t, DOUBLE);
    record(unit);
    if (port === undefined) {
      rmSync(join(unit, 'src', 'port.ts'));
    } else {
      write(join(unit, 'src', 'port.ts'), port);
    }
    assert.equal(gate(unit, '--seed', '1').passed, false);
  }
});

test('the constants of a target are not those of another function of its file', () => {
  const target = { name: 'g', file: 'm.py', params: [], returns: null };
  const found = (name: string, constants: number[]) => ({ name, file: 'm.py', line: 1, params: [], returns: null, constants, unsupported: null });
  assert.deepEqual(constantsOf([found('f', [1]), found('g', [2])], target), [2]);
});

test('record refuses an omitted argument for a parameter that is not optional', (t) => {
  const { unit } = fixture(t, DOUBLE);
  const file = join(dirname(unit), 'inputs.jsonl');
  write(file, `${JSON.stringify({ target: 'double', args: [{ $omitted: true }] })}\n`);
  const result = cli(['record', unit, '--inputs', file, '--only-inputs']);
  assert.equal(result.status, 2, `${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /not optional/);
});

test('a malformed discards.json fails cases', (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  const good = { name: 'double', generated: 10, discarded: 0, example: null };
  for (const bad of [{ generated: 'many' }, { discarded: 11 }, { example: 5 }, { extra: 1 }]) {
    write(join(unit, 'recorded', 'discards.json'), `${JSON.stringify({ schema: 1, targets: [{ ...good, ...bad }] })}\n`);
    assert.match(detailsOf(gate(unit, '--seed', '1'), 'cases').join('\n'), /malformed/, JSON.stringify(bad));
  }
});

test('integers a user writes in float positions reach a Python original as floats', (t) => {
  const source =
    'def f(u, t, r, l):\n    return [type(u).__name__, type(t[0]).__name__, type(r["v"]).__name__, type(l[0]).__name__]\n';
  const { unit } = fixture(t, {
    source: { 'm.py': source },
    targets: {
      f: {
        params: [
          ['u', { kind: 'union', anyOf: [FLOAT, STRING] }],
          ['t', { kind: 'tuple', items: [FLOAT, STRING] }],
          ['r', { kind: 'record', fields: [{ name: 'v', type: FLOAT }] }],
          ['l', { kind: 'union', anyOf: [{ kind: 'tuple', items: [INT] }, { kind: 'list', items: FLOAT }] }],
        ],
        returns: { kind: 'list', items: STRING },
      },
    },
    port: 'export function f(): string[] {\n  return [];\n}\n',
  });
  record(unit, [['f', 1, { $tuple: [2, 'a'] }, { $object: [['v', 3]] }, [5]]]);
  const [line] = readFileSync(join(unit, 'cases.jsonl'), 'utf8').split('\n');
  assert.deepEqual((JSON.parse(line!) as { expect: { value: string[] } }).expect.value, ['float', 'float', 'float', 'float']);
});

test('a port that returns a copy of a list held in a record is rejected', (t) => {
  const { unit } = fixture(t, {
    language: 'javascript',
    source: { 'm.js': 'exports.pick = (r) => r.items;\n' },
    targets: {
      pick: {
        params: [['r', { kind: 'record', fields: [{ name: 'items', type: { kind: 'list', items: INT } }] }]],
        returns: { kind: 'list', items: INT },
      },
    },
    port: 'export function pick(r: { items: number[] }): number[] {\n  return [...r.items];\n}\n',
  });
  record(unit);
  assert.equal(outcomes(gate(unit, '--seed', '1')).replay, 'fail');
});

test('a Go port may give the partial result of a failure', { skip: skipGo }, async (t) => {
  const { unit } = fixture(t, {
    language: 'go',
    source: {
      'go.mod': 'module example.com/m\n\ngo 1.22\n',
      'm.go': 'package m\n\nimport "errors"\n\nfunc F(n int) (int, error) { return 7, errors.New("no") }\n',
    },
    targets: { F: { params: [['n', INT]], returns: { kind: 'int' } } },
    port: "export function F(n: number): number {\n  throw Object.assign(new Error('no'), { name: 'error', partial: 7 });\n}\n",
  });
  record(unit);
  const report = gate(unit, '--seed', '1');
  assert.equal(outcomes(report).replay, 'pass', JSON.stringify(report.checks));
});

test('a gate with a misspelled option leaves no earlier gate.json', (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  gate(unit, '--seed', '1');
  assert.equal(cli(['gate', unit, '--sed', '1']).status, 2);
  assert.equal(existsSync(join(unit, 'gate.json')), false);
});

test('record and gate remove what a killed command left, and keep the only copy of an output', (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  // No process has this id: it is above the largest one Linux gives out.
  const dead = 2 ** 22 + 1;
  const gone = [`.record.tmp-${dead}-abc/x`, `gated.tmp-${dead}/x`, `recorded.old-${dead}/x`, `gate.json.tmp-${dead}`];
  const kept = [`.record.tmp-${process.pid}-abc/x`, `gated.old-${dead}/x`];
  for (const command of [() => record(unit), () => void gate(unit, '--seed', '1', '--fresh', '0')]) {
    rmSync(join(unit, 'gated'), { recursive: true, force: true });
    for (const path of [...gone, ...kept]) {
      write(join(unit, path), 'x');
    }
    command();
    assert.deepEqual(gone.filter((path) => existsSync(join(unit, path))), []);
    assert.deepEqual(kept.filter((path) => !existsSync(join(unit, path))), []);
  }
});

test('javascript: a pattern, a power and a shift give their constants', async (t) => {
  const root = tempDir(t);
  write(
    join(root, 'm.js'),
    'export function f(text) {\n  return /^[\\u2603x]+$/.test(text) ? 2 ** 20 + (3 << 30) + Math.pow(1024, 4) : 0;\n}\n',
  );
  const recorder = await getRecorder('javascript');
  const [analyzed] = await recorder.analyze(root, ['m.js']);
  for (const expected of ['^[\u2603x]+$', 1048576, 3 * 2 ** 30, 1024 ** 4]) {
    assert.ok(analyzed?.constants.includes(expected), JSON.stringify(analyzed?.constants));
  }
});

test('python: a byte string, a power and a shift give their constants', async (t) => {
  const root = tempDir(t);
  write(join(root, 'm.py'), 'def f(data):\n    return data.count(b"+/") + 2**40 + (3 << 20)\n');
  const recorder = await getRecorder('python');
  const [analyzed] = await recorder.analyze(root, ['m.py']);
  for (const expected of ['+/', 2 ** 40, 3 * 2 ** 20]) {
    assert.ok(analyzed?.constants.includes(expected), JSON.stringify(analyzed?.constants));
  }
});

test('a domain that is not finite needs as many new inputs as were asked for', async (t) => {
  const { unit } = fixture(t, DOUBLE);
  record(unit);
  const report = await runGate(unit, {}, { ...REAL, inputs: (target, options) => generateInputs(target, options).slice(-7) });
  assert.equal(report.passed, false);
  const [detail] = report.checks.find((check) => check.name === 'fresh')?.details ?? [];
  assert.match(detail ?? '', /made only 7 of the 200 new inputs, 193 short/);
});

test('a set of booleans is a finite domain, so no new input is owed', (t) => {
  const { unit } = fixture(t, {
    source: { 'm.py': 'def size(flags):\n    return len(flags)\n' },
    targets: { size: { params: [['flags', { kind: 'set', items: BOOL }]], returns: { kind: 'int' } } },
    port: 'export function size(flags: ReadonlySet<boolean>): number {\n  return flags.size;\n}\n',
  });
  record(unit);
  const report = gate(unit);
  assert.equal(report.passed, true, JSON.stringify(report.checks));
  assert.deepEqual([report.targets[0]?.cases, report.targets[0]?.exhaustive], [4, true]);
});

test('a port of a union of records with one field name in both passes', (t) => {
  const arm = (kind: string, type: unknown) => ({
    kind: 'record',
    fields: [
      { name: 'kind', type: { kind: 'literal', value: kind } },
      { name: 'v', type },
    ],
  });
  const { unit } = fixture(t, {
    language: 'python',
    source: {
      'm.py': 'def show(entry):\n    if entry["kind"] == "a":\n        return entry["v"].hex()\n    return entry["v"] + "!"\n',
    },
    targets: { show: { params: [['entry', { kind: 'union', anyOf: [arm('a', FLOAT), arm('b', STRING)] }]], returns: STRING } },
    port: `type Entry = { kind: 'a'; v: number } | { kind: 'b'; v: string };
function hex(value: number): string {
  if (!Number.isFinite(value)) {
    return Number.isNaN(value) ? 'nan' : value > 0 ? 'inf' : '-inf';
  }
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const sign = bits >> 63n === 1n ? '-' : '';
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const mantissa = bits & 0xfffffffffffffn;
  if (exponent === 0 && mantissa === 0n) {
    return sign + '0x0.0p+0';
  }
  const power = exponent === 0 ? -1022 : exponent - 1023;
  const lead = exponent === 0 ? '0' : '1';
  const digits = mantissa.toString(16).padStart(13, '0');
  return sign + '0x' + lead + '.' + digits + 'p' + (power < 0 ? '' : '+') + String(power);
}
export function show(entry: Entry): string {
  return entry.kind === 'a' ? hex(entry.v) : entry.v + '!';
}
`,
  });
  record(unit);
  const report = gate(unit, '--seed', '1');
  assert.equal(report.passed, true, JSON.stringify(report.checks));
});

const armsOf = (second: unknown) => {
  const arm = (kind: string, type: unknown) => ({
    kind: 'record',
    fields: [
      { name: 'kind', type: { kind: 'literal', value: kind } },
      { name: 'v', type },
    ],
  });
  return { kind: 'union', anyOf: [arm('a', FLOAT), arm('b', second)] };
};

const OBJECT = (kind: string, v: unknown) => ({ $object: [['kind', kind], ['v', v]] });

// The integer a person writes is made a float only in the arm the value is of.
for (const [what, type, inputs] of [
  ['records told apart by a literal', armsOf({ kind: 'int' }), [OBJECT('b', 12), OBJECT('a', 2)]],
  ['lists in a record', armsOf({ kind: 'list', items: { kind: 'int' } }), [OBJECT('b', [1, 2]), OBJECT('a', 2)]],
  [
    'a list of floats or a list of strings',
    { kind: 'union', anyOf: [{ kind: 'list', items: STRING }, { kind: 'list', items: FLOAT }] },
    [['x'], [2, 3]],
  ],
] as const) {
  test(`an integer a person gives takes the union arm it fits: ${what}`, (t) => {
    const { unit } = fixture(t, {
      language: 'python',
      source: { 'm.py': 'def f(x):\n    return repr(x)\n' },
      targets: { f: { params: [['x', type]], returns: STRING } },
      port: 'export function f(x: unknown): string {\n  return String(x);\n}\n',
    });
    record(unit, inputs.map((input) => ['f', input]));
    const report = gate(unit, '--seed', '1');
    assert.equal(outcomes(report).cases, 'pass', JSON.stringify(report.checks));
    const written = readFileSync(join(unit, 'cases.jsonl'), 'utf8');
    assert.ok(written.includes('{"$float":"2"}'), written);
  });
}

test('a range a little over the finite limit says to record with a smaller --count when too few values are left', (t) => {
  const spec = successor('int', 0, 1024);
  const { unit } = fixture(t, spec);
  const recorded = cli(['record', unit, '--seed', '1', '--count', '1000']);
  assert.equal(recorded.status, 0, `${recorded.stdout}${recorded.stderr}`);
  const short = gate(unit, '--seed', '1');
  assert.equal(outcomes(short).fresh, 'fail');
  assert.match(detailsOf(short, 'fresh').join('\n'), /record the unit again with a smaller --count/);
  record(unit);
  const report = gate(unit, '--seed', '1');
  assert.equal(report.passed, true, JSON.stringify(report.checks));
});

// What `coverage` asks for: every method of a class, and what runs or is named, whether or not a call is seen.
const counter = (body: string, use: string): string => `class C {\n${body}\n}\nexports.f = (n) => ${use};\n`;
const UNUSED = 'other(n) { if (n === 987654) { return 0; } return n; }';
const G = 'g(n) { return n + 1; }';
const DEEP = 'if (n === 987654) { return 0; } return n + 1;';

const NARROWED: { what: string; source: string; passes: boolean }[] = [
  { what: 'a class method that nothing calls', source: counter(`  ${G}\n  ${UNUSED}`, 'new C().g(n)'), passes: false },
  { what: 'a class method that is called', source: counter(`  g(n) { ${DEEP} }`, 'new C().g(n)'), passes: false },
  {
    what: 'a method that only another method calls through this',
    source: counter(`  k(n) { ${DEEP} }\n  g(n) { return this.k(n); }`, 'new C().g(n)'),
    passes: false,
  },
  {
    what: 'a function that only an uncalled method refers to',
    source: `function helper(n) { ${DEEP} }\n${counter(`  ${G}\n  other(n) { return helper(n); }`, 'new C().g(n)')}`,
    passes: false,
  },
  {
    what: 'a function that a called method refers to',
    source: `function helper(n) { ${DEEP} }\n${counter('  g(n) { return helper(n); }', 'new C().g(n)')}`,
    passes: false,
  },
  {
    what: 'a method that the language calls by itself',
    source: counter(`  ${G}\n  toString() { if (this.n === 987654) { return 'x'; } return ''; }\n  constructor(n) { this.n = n; }`, "new C(n).g(n) + Number(`${new C(n)}`)"),
    passes: false,
  },
  {
    what: 'a method picked by a name that the source does not say',
    source: counter(`  ${G}\n  ${UNUSED}`, "new C()[['g', 'other'][n > 987654 ? 1 : 0]](n)"),
    passes: false,
  },
  {
    what: 'a method of a class that extends a built-in',
    source: `class C extends Array {\n  ${G}\n  ${UNUSED}\n}\nexports.f = (n) => new C().g(n);\n`,
    passes: false,
  },
  {
    what: 'a prototype method that nothing calls',
    source: `function C() {}\nC.prototype.g = function (n) { return n + 1; };\nC.prototype.other = function (n) { ${DEEP} };\nexports.f = (n) => new C().g(n);\n`,
    passes: false,
  },
  {
    what: 'a prototype method that is called',
    source: `function C() {}\nC.prototype.g = function (n) { ${DEEP} };\nexports.f = (n) => new C().g(n);\n`,
    passes: false,
  },
];

for (const { what, source, passes } of NARROWED) {
  test(`javascript: coverage ${passes ? 'does not ask' : 'asks'} for ${what}`, (t) => {
    const { unit } = fixture(t, namedCase(source, PLUS_ONE));
    record(unit);
    const report = gate(unit, '--seed', '1');
    assert.equal(outcomes(report).coverage, passes ? 'pass' : 'fail', JSON.stringify(report.checks));
    assert.equal(report.passed, passes, JSON.stringify(report.checks));
  });
}

const PY_DEEP = 'if n == 987654:\n            return 0\n        return n + 1';
const pyClass = (methods: string, use = 'C().g(n)', before = '', base = ''): string =>
  `${before}class C${base}:\n${methods}\n\ndef f(n):\n    return ${use}\n`;
const PY_G = '    def g(self, n):\n        return n + 1\n';
const PY_OTHER = `    def other(self, n):\n        ${PY_DEEP}\n`;
const deco = (inner: string): string =>
  `def plus(fn):\n    label = fn.__name__\n\n    def wrapper(n):\n        ${inner}\n\n    return wrapper\n\n\n`;
/** A decorator with a line that neither the import nor a call runs unless it is called again. */
const HARD = 'def same(fn):\n    extra = 0\n    if fn == 987654:\n        extra = 9\n    return fn\n\n\n';
const BASE = '@same\ndef base(n):\n    return n\n\n\n';
/** A decorator whose every line the import runs. */
const FLAT = 'def same(fn):\n    name = fn.__name__\n    return fn\n\n\n';
/** A decorator that takes any value. */
const ANY = 'def same(fn):\n    name = str(fn)\n    return fn\n\n\n';
const F = (use: string): string => `def f(n):\n    return ${use}\n`;

const PY_NARROWED: { what: string; source: string; passes: boolean }[] = [
  { what: 'a method that nothing calls', source: pyClass(PY_G + PY_OTHER), passes: false },
  { what: 'a method that is called', source: pyClass(`    def g(self, n):\n        ${PY_DEEP}\n`), passes: false },
  {
    what: 'a method that only another method calls through self',
    source: pyClass(`    def g(self, n):\n        return self.k(n)\n\n    def k(self, n):\n        ${PY_DEEP}\n`),
    passes: false,
  },
  {
    what: 'a method that the language calls by itself',
    source: pyClass(
      `    def __init__(self, n):\n        self.n = n\n\n    def __int__(self):\n        if self.n == 987654:\n            return 0\n        return self.n + 1\n`,
      'int(C(n))',
    ),
    passes: false,
  },
  {
    what: 'a function that only an uncalled method refers to',
    source: pyClass(`${PY_G}    def other(self, n):\n        return helper(n)\n`, 'C().g(n)', `def helper(n):\n    if n == 987654:\n        return 0\n    return n\n\n\n`),
    passes: false,
  },
  {
    what: 'a function that a called method refers to',
    source: pyClass(`    def g(self, n):\n        return helper(n) + 1\n`, 'C().g(n)', `def helper(n):\n    if n == 987654:\n        return 0\n    return n\n\n\n`),
    passes: false,
  },
  {
    what: 'a write method that print calls',
    source: pyClass(
      `    def __init__(self):\n        self.text = ""\n\n    def write(self, part):\n        if part == "987654":\n            return\n        self.text += part\n\n    def g(self, n):\n        print(n, file=self, end="")\n        return int(self.text) + 1\n`,
    ),
    passes: false,
  },
  {
    what: 'a method picked by a name that the source does not say',
    source: pyClass(PY_G + PY_OTHER, 'getattr(C(), ["g", "other"][int(n > 987654)])(n)'),
    passes: false,
  },
  {
    what: 'a method of a class with a base outside the unit',
    source: pyClass(PY_G + PY_OTHER, 'C().g(n)', '', '(dict)'),
    passes: false,
  },
  {
    what: 'the lines of a decorator, which run only when the file is imported',
    source: `${deco('return fn(n) + 1')}@plus\ndef f(n):\n    return n\n`,
    passes: true,
  },
  {
    what: 'the lines of the function that a decorator returns',
    source: `${deco('if n == 987654:\n            return 0\n        return fn(n) + 1')}@plus\ndef f(n):\n    return n\n`,
    passes: false,
  },
  {
    what: 'the lines of a decorator that a call also runs',
    source: `${FLAT}${BASE}def f(n):\n    if n == 987654:\n        return same(base)(n)\n    return base(n) + 1\n`,
    passes: false,
  },
  { what: 'the lines of a decorator that the source only decorates with', source: `${FLAT}${BASE}${F('base(n) + 1')}`, passes: true },
  { what: 'the lines of a function that only a top-level statement calls', source: `${ANY}same(1)\n\n\n${BASE}${F('base(n) + 1')}`, passes: true },
  { what: 'a line of a decorator that the import did not run', source: `${HARD}${BASE}${F('base(n) + 1')}`, passes: false },
  {
    what: 'a condition on one line, of which the import ran one side',
    source: `def same(fn):\n    extra = 9 if fn == 987654 else 0\n    return fn\n\n\n${BASE}${F('base(n) + 1')}`,
    passes: false,
  },
  { what: 'a decorator that is also passed as a value', source: `${FLAT}${BASE}${F('(same, base(n))[1] + 1')}`, passes: false },
  { what: 'a decorator that is also named in a string', source: `${FLAT}${BASE}${F('base(n) + len("same") - 3')}`, passes: false },
  {
    what: 'a decorator that a function calls',
    source: `${FLAT}${BASE}def pick(n):\n    return same(n)\n\n\n${F('base(n) + 1 if n != 987654 else pick(n)')}`,
    passes: false,
  },
  { what: 'a function that a top-level lambda calls later', source: `${ANY}LATER = lambda v: same(v)\n\n\n${BASE}${F('base(n) + 1')}`, passes: false },
  {
    what: 'the failing side of an assert',
    source: 'def f(n):\n    assert n == n and n + 1 > n, (\n        "not an integer: %r" % n\n    )\n    return n + 1\n',
    passes: true,
  },
  {
    what: 'a branch beside an assert',
    source: 'def f(n):\n    assert n == n\n    if n == 987654:\n        return 0\n    return n + 1\n',
    passes: false,
  },
];

for (const { what, source, passes } of PY_NARROWED) {
  test(`python: coverage ${passes ? 'does not ask' : 'asks'} for ${what}`, (t) => {
    const { unit } = fixture(t, {
      source: { 'm.py': source },
      targets: { f: { params: [['n', INT]], returns: { kind: 'int' } } },
      port: PLUS_ONE,
    });
    record(unit);
    const report = gate(unit, '--seed', '1');
    assert.equal(outcomes(report).coverage, passes ? 'pass' : 'fail', JSON.stringify(report.checks));
    assert.equal(report.passed, passes, JSON.stringify(report.checks));
  });
}

const PICK = `from operator import attrgetter as ag


class Ops:
    @staticmethod
    def add(n):
        return n + 1

    @staticmethod
    def frobnicate(n):
        return n * 2


def f(name, n):
    try:
        fn = ag(name)(Ops)
    except AttributeError:
        return n
    return fn(n) if callable(fn) else n
`;

test('python: coverage asks for a method that a renamed attrgetter can pick, and says which lines it has', (t) => {
  const { unit } = fixture(t, {
    source: { 'm.py': PICK },
    targets: { f: { params: [['name', STRING], ['n', INT]], returns: { kind: 'int' } } },
    port: 'export function f(name: string, n: number): number {\n  return name === "add" ? n + 1 : n;\n}\n',
  });
  record(unit, [['f', 'add', 5], ['f', 'zz', 2]]);
  const report = gate(unit, '--seed', '1');
  assert.equal(report.passed, false, JSON.stringify(report.checks));
  assert.ok(
    detailsOf(report, 'coverage').includes('f: no case reaches the line at m.py:11, in Ops.frobnicate (lines 9-11), which no call ran'),
    detailsOf(report, 'coverage').join('\n'),
  );
});

const PICKED_JS = 'export function f(name: string, n: number): number {\n  return name === "add" ? n + 1 : n;\n}\n';
const pickedUnit = (source: string): Fixture => ({
  ...namedCase(source, PICKED_JS),
  targets: { f: { params: [['name', STRING], ['n', INT]], returns: { kind: 'int' } } },
});

test('javascript: coverage asks for a method that destructuring by name can pick, and names it', (t) => {
  const source = `class Ops {
  add(n) {
    return n + 1;
  }
  frobnicate(n) {
    return n * 2;
  }
}
exports.f = (name, n) => {
  const { [name]: fn } = new Ops();
  return typeof fn === 'function' && name !== 'constructor' ? fn(n) : n;
};
`;
  const { unit } = fixture(t, pickedUnit(source));
  record(unit, [['f', 'add', 5], ['f', 'zz', 2]]);
  const report = gate(unit, '--seed', '1');
  assert.equal(outcomes(report).coverage, 'fail', JSON.stringify(report.checks));
  assert.ok(
    detailsOf(report, 'coverage').some((line) => line.endsWith(', in frobnicate (lines 5-7), which no call ran')),
    detailsOf(report, 'coverage').join('\n'),
  );
});

test('javascript: coverage asks for a method taken out with Object.entries, and names it', (t) => {
  const source = `const ops = {
  add(n) {
    return n + 1;
  },
  frobnicate(n) {
    return n * 2;
  },
};
exports.f = (name, n) => {
  for (const [key, fn] of Object.entries(ops)) {
    if (key === name) {
      return fn(n);
    }
  }
  return n;
};
`;
  const { unit } = fixture(t, pickedUnit(source));
  record(unit, [['f', 'add', 5], ['f', 'zz', 2]]);
  const report = gate(unit, '--seed', '1');
  assert.equal(outcomes(report).coverage, 'fail', JSON.stringify(report.checks));
  assert.ok(
    detailsOf(report, 'coverage').some((line) => line.endsWith(', in frobnicate (lines 5-7), which no call ran')),
    detailsOf(report, 'coverage').join('\n'),
  );
});

test('go: coverage asks for a method that a call through an interface can reach', { skip: skipGo }, (t) => {
  const source = `package m

type Op interface{ Run(n int) int }

type A struct{}

func (A) Run(n int) int { return n + 1 }

type B struct{}

func (B) Run(n int) int { return n * 2 }

func F(n int) int {
	var op Op = A{}
	if n == 987654 {
		op = B{}
	}
	return op.Run(n)
}
`;
  const { unit } = fixture(t, {
    language: 'go',
    source: { 'go.mod': 'module example.com/m\n\ngo 1.22\n', 'm.go': source },
    targets: { F: { params: [['n', INT]], returns: { kind: 'int' } } },
    port: 'export function F(n: number): number {\n  return n + 1;\n}\n',
  });
  record(unit, [['F', 1]]);
  const report = gate(unit, '--seed', '1');
  assert.equal(outcomes(report).coverage, 'fail', JSON.stringify(report.checks));
  assert.ok(
    detailsOf(report, 'coverage').some((line) => /m\.go:11:\d+, in Run \(lines 11-11\), which no call ran$/.test(line)),
    detailsOf(report, 'coverage').join('\n'),
  );
});

test('coverage names the column and the side that was missed, and gate.json keeps every one', (t) => {
  const branches = Array.from({ length: 60 }, (_, index) => `  if (n === ${987000 + index}) {\n    return 0;\n  }\n`);
  const { unit } = fixture(t, namedCase(`exports.f = (n) => {\n${branches.join('')}  if (n !== n) n = 0;\n  return n + 1;\n};\n`, PLUS_ONE));
  record(unit, [['f', 1]]);
  const text = cli(['gate', unit, '--seed', '1']).stdout;
  const report = JSON.parse(readFileSync(join(unit, 'gate.json'), 'utf8')) as Report;
  const details = detailsOf(report, 'coverage');
  assert.match(details[0] ?? '', /record <unit-dir> --inputs/);
  assert.ok(details.length > 50, `${details.length}`);
  assert.ok(details.some((line) => /true side of the branch at m\.js:2:\d+$/.test(line)), details.slice(0, 4).join('\n'));
  assert.match(text, new RegExp(`${details.length - 50} more in gate\\.json`));

  const python = fixture(t, {
    source: { 'm.py': 'def f(n):\n    if n != 987654:\n        n += 1\n    return n\n' },
    targets: { f: { params: [['n', INT]], returns: { kind: 'int' } } },
    port: PLUS_ONE,
  });
  record(python.unit, [['f', 1]]);
  assert.ok(
    detailsOf(gate(python.unit), 'coverage').includes('f: no case reaches the false side of the branch at m.py:2:8'),
  );
});

const GO_DEEP = 'if int(v) == 987654 {\n\t\treturn "x"\n\t}\n\treturn ""';
const goSource = (method: string, body: string, imports = 'import "strconv"\n\n'): string =>
  `package m\n\n${imports}type h int\n\n${method}\nfunc F(n int) string {\n\t${body}\n}\n`;

const GO_NARROWED: { what: string; source: string; passes: boolean }[] = [
  {
    what: 'a method that nothing calls',
    source: goSource(`func (v h) other() string {\n\t${GO_DEEP}\n}\n`, 'return strconv.Itoa(int(h(n)))'),
    passes: true,
  },
  {
    what: 'a method that is called',
    source: goSource(`func (v h) other() string {\n\t${GO_DEEP}\n}\n`, 'return h(n).other() + strconv.Itoa(n)'),
    passes: false,
  },
  {
    what: 'a String method of a value that is not passed as an interface',
    source: goSource(`func (v h) String() string {\n\t${GO_DEEP}\n}\n`, 'return strconv.Itoa(int(h(n)))'),
    passes: true,
  },
  {
    what: 'a String method that the library calls through an interface',
    source: goSource(`func (v h) String() string {\n\t${GO_DEEP}\n}\n`, 'return fmt.Sprint(h(n)) + strconv.Itoa(n)', 'import (\n\t"fmt"\n\t"strconv"\n)\n\n'),
    passes: false,
  },
];

for (const { what, source, passes } of GO_NARROWED) {
  test(`go: coverage ${passes ? 'does not ask' : 'asks'} for ${what}`, { skip: skipGo }, (t) => {
    const { unit } = fixture(t, {
      language: 'go',
      source: { 'go.mod': 'module example.com/m\n\ngo 1.22\n', 'm.go': source },
      targets: { F: { params: [['n', INT]], returns: STRING } },
      port: 'export function F(n: number): string {\n  return String(n);\n}\n',
    });
    record(unit);
    const report = gate(unit, '--seed', '1');
    assert.equal(outcomes(report).coverage, passes ? 'pass' : 'fail', JSON.stringify(report.checks));
    assert.equal(report.passed, passes, JSON.stringify(report.checks));
  });
}

/** The first byte of a text, which is not UTF-8 when the text starts with a longer character. */
const firstByte = (returns: { kind: string }, port: string): Fixture => ({
  language: 'go',
  source: {
    'go.mod': 'module example.com/m\n\ngo 1.22\n',
    'm.go': 'package m\n\nfunc F(s string) string {\n\tif len(s) == 0 {\n\t\treturn ""\n\t}\n\treturn s[:1]\n}\n',
  },
  targets: { F: { params: [['s', STRING]], returns } },
  port,
});
const FIRST_UNIT = 'export function F(s: string): string {\n  return s.slice(0, 1);\n}\n';

const ANY_TEXT = [{ kind: 'unrepresentable-exclude', target: 'F', reason: 'only the first byte of ASCII text matters' }];
/** A port that differs from the original exactly where the original's result cannot be written. */
const WRONG_UNWRITTEN = 'export function F(s: string): string {\n  const c = s.slice(0, 1);\n  return c > "\\u007f" ? "WRONG" : c;\n}\n';

test('go: results that are not valid UTF-8 fail the gate until a decision discards them', { skip: skipGo }, (t) => {
  const { unit } = fixture(t, firstByte(STRING, WRONG_UNWRITTEN));
  record(unit, [['F', ''], ['F', 'ab']]);
  const report = gate(unit, '--seed', '1');
  assert.equal(report.passed, false);
  const said = detailsOf(report, 'fresh').join('\n');
  assert.match(said, /\d+ of \d+ generated inputs gave a Go string that is not valid UTF-8/);
  assert.match(said, /declare "bytes".*"unrepresentable-exclude".*leave this target out/);

  const decided = fixture(t, { ...firstByte(STRING, FIRST_UNIT), decisions: ANY_TEXT });
  record(decided.unit, [['F', ''], ['F', 'ab']]);
  const passing = gate(decided.unit, '--seed', '1');
  assert.equal(passing.passed, true, JSON.stringify(passing.checks));
  assert.match(detailsOf(passing, 'fresh').join('\n'), /\d+ of \d+ generated inputs gave a Go string that is not valid UTF-8/);
  assert.deepEqual(passing.decisions, ANY_TEXT);
});

test('go: generated cases that record discarded also need the decision', { skip: skipGo }, (t) => {
  const { unit } = fixture(t, firstByte(STRING, FIRST_UNIT));
  const recorded = cli(['record', unit, '--seed', '1']);
  assert.equal(recorded.status, 0, `${recorded.stdout}${recorded.stderr}`);
  assert.match(recorded.stdout, /F: gate will fail: .*"unrepresentable-exclude"/);
  assert.match(detailsOf(gate(unit, '--seed', '1'), 'cases').join('\n'), /not valid UTF-8.*"unrepresentable-exclude"/);
});

test('go: a slice element or a panic message that is not UTF-8 also needs the decision', { skip: skipGo }, (t) => {
  const forms: [string, { kind: string; items?: unknown }, string][] = [
    ['return []string{s[:1]}', { kind: 'list', items: STRING }, 'export function F(s: string): string[] {\n  return [s.slice(0, 1)];\n}\n'],
    ['panic(s[:1])', STRING, 'export function F(s: string): string {\n  throw Object.assign(new Error(s.slice(0, 1) || "-"), { name: "panic" });\n}\n'],
  ];
  for (const [body, returns, port] of forms) {
    const type = returns.kind === 'list' ? '[]string' : 'string';
    const { unit } = fixture(t, {
      ...firstByte(returns, port),
      source: {
        'go.mod': 'module example.com/m\n\ngo 1.22\n',
        'm.go': `package m\n\nfunc F(s string) ${type} {\n\tif len(s) == 0 {\n\t\ts = "-"\n\t}\n\t${body}\n}\n`,
      },
    });
    record(unit, [['F', ''], ['F', 'ab']]);
    const report = gate(unit, '--seed', '1');
    assert.equal(report.passed, false, body);
    assert.match(detailsOf(report, 'fresh').join('\n'), /not valid UTF-8.*"unrepresentable-exclude"/);
  }
});

test('go: an input a person gave whose result is not valid UTF-8 asks for bytes, which then passes', { skip: skipGo }, (t) => {
  const { unit } = fixture(t, firstByte(STRING, FIRST_UNIT));
  const file = join(dirname(unit), 'inputs.jsonl');
  write(file, `${JSON.stringify({ target: 'F', args: ['é'] })}\n`);
  const refused = cli(['record', unit, '--seed', '1', '--inputs', file, '--only-inputs']);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stdout, /declare "bytes" where the value is a Go string, or leave this target out/);
  const decided = fixture(t, { ...firstByte(STRING, FIRST_UNIT), decisions: ANY_TEXT });
  assert.equal(cli(['record', decided.unit, '--seed', '1', '--inputs', file, '--only-inputs']).status, 1);
  assert.match(detailsOf(gate(decided.unit), 'cases').join('\n'), /F-0001: .*not valid UTF-8/);

  const bytes = fixture(t, {
    ...firstByte({ kind: 'bytes' }, ''),
    port: 'export function F(s: string): Uint8Array {\n  return new TextEncoder().encode(s).slice(0, 1);\n}\n',
  });
  record(bytes.unit);
  const report = gate(bytes.unit, '--seed', '1');
  assert.equal(report.passed, true, JSON.stringify(report.checks));
});

test('go: a string parameter declared bytes is given the bytes themselves', { skip: skipGo }, (t) => {
  const { unit } = fixture(t, {
    ...firstByte({ kind: 'bytes' }, ''),
    targets: { F: { params: [['s', { kind: 'bytes' }]], returns: { kind: 'bytes' } } },
    port: 'export function F(s: Uint8Array): Uint8Array {\n  return s.slice(0, 1);\n}\n',
  });
  record(unit);
  const report = gate(unit, '--seed', '1');
  assert.equal(report.passed, true, JSON.stringify(report.checks));
});

/** One of each way a value of a module can matter; `refused` names the check that says no. */
const HARD_SCALE = 'function scale(k) {\n  let out = 2;\n  if ((k * k + 7 * k) % 1000003 === 500002) {\n    out = 3;\n  }\n  return out;\n}\n';
const SAME = 'export function f(n: number): number {\n  return n;\n}\n';
const COUNTED_JS = 'function make() {\n  let k = 0;\n  return {\n    get zero() {\n      k += 1;\n      return 0;\n    },\n  };\n}\n';
const COUNTED_PY = 'def make():\n    k = 0\n\n    class Cell:\n        @property\n        def zero(self):\n            nonlocal k\n            k += 1\n            return 0\n\n    return Cell()\n\n\n';

const COMPARED: { what: string; language: 'javascript' | 'python'; source: string; files?: Record<string, string>; port: string; refused?: 'effects' | 'coverage' }[] = [
  {
    what: 'a table that a function builds while loading',
    language: 'javascript',
    source: 'function build(size) {\n  const out = [];\n  for (let i = 0; i < size; i += 1) {\n    if (i % 2 === 0) {\n      out.push(i);\n    } else {\n      out.push(-i);\n    }\n  }\n  return out;\n}\nconst T = build(64);\nexport function f(n) {\n  return T[n & 63];\n}\n',
    port: 'export function f(n: number): number {\n  const i = n & 63;\n  return i % 2 === 0 ? i : -i;\n}\n',
  },
  {
    what: 'a table from a nested function that only the load runs',
    language: 'python',
    source: 'def mix(k):\n    return (k * 7) % 13\n\n\ndef build(size):\n    return tuple(mix(i) for i in range(size))\n\n\nT = build(64)\n\n\ndef f(n):\n    return T[n & 63]\n',
    port: 'export function f(n: number): number {\n  return ((n & 63) * 7) % 13;\n}\n',
  },
  {
    what: 'a static field that only the class definition sets',
    language: 'javascript',
    source: 'class A {\n  static K = 2;\n  static get(n) {\n    return n + A.K;\n  }\n}\nexport function f(n) {\n  return A.get(n);\n}\n',
    port: 'export function f(n: number): number {\n  return n + 2;\n}\n',
  },
  {
    what: 'a getter that counts',
    language: 'javascript',
    source: 'function make() {\n  let k = 0;\n  return {\n    get zero() {\n      k += 1;\n      return 0;\n    },\n  };\n}\nconst C = make();\nexport function f(n) {\n  return n + C.zero;\n}\n',
    port: SAME,
    refused: 'effects',
  },
  {
    what: 'a formatting method that counts',
    language: 'python',
    source: 'def make():\n    k = 0\n\n    class Hidden:\n        def __str__(self):\n            nonlocal k\n            k += 1\n            return "0"\n\n    return Hidden()\n\n\nC = make()\n\n\ndef f(n):\n    return n + int(f"{C}")\n',
    port: SAME,
    refused: 'effects',
  },
  {
    what: 'a branch that only the load takes in a function the calls run too',
    language: 'javascript',
    // The value is put together here so that no generated input can be read off the source.
    source: `${HARD_SCALE}const T = [scale(Number("332" + "359"))];\nexport function f(n) {\n  return scale(n) + n + T[0] - 3;\n}\n`,
    port: 'export function f(n: number): number {\n  return n + 2;\n}\n',
    refused: 'coverage',
  },
  {
    what: 'a counter in a static field that a subclass inherits',
    language: 'javascript',
    source: `${COUNTED_JS}class A {\n  static c = make();\n}\nclass B extends A {}\nexport function f(n) {\n  return n + B.c.zero;\n}\n`,
    port: SAME,
    refused: 'effects',
  },
  {
    what: 'a counter behind a default export of another file',
    language: 'javascript',
    source: 'import C from "./c.mjs";\nexport function f(n) {\n  return n + C.zero;\n}\n',
    files: { 'c.mjs': `${COUNTED_JS}export default make();\n` },
    port: SAME,
    refused: 'effects',
  },
  {
    what: 'a property put on Math through another name',
    language: 'javascript',
    source: 'export function f(n) {\n  const m = Math;\n  m.zz = n;\n  return n;\n}\n',
    port: SAME,
    refused: 'effects',
  },
  {
    what: 'a private static changed through another name',
    language: 'javascript',
    source: 'class A {\n  static #k = 0;\n  static bump() {\n    const self = A;\n    self.#k += 1;\n    return 0;\n  }\n}\nexport function f(n) {\n  return n + A.bump();\n}\n',
    port: SAME,
    refused: 'effects',
  },
  {
    what: 'what the last match of a pattern left',
    language: 'javascript',
    source: 'export function f(n) {\n  const last = RegExp.lastMatch.length;\n  /1/.test(String(n));\n  return n + last * 0;\n}\n',
    port: SAME,
    refused: 'effects',
  },
  {
    what: 'a getter that loading puts on a built-in prototype',
    language: 'javascript',
    source: `${COUNTED_JS}Object.defineProperty(String.prototype, "zero", Object.getOwnPropertyDescriptor(make(), "zero"));\nexport function f(n) {\n  return n + "".zero;\n}\n`,
    port: SAME,
    refused: 'effects',
  },
  {
    what: 'a counter in a class reached under another name',
    language: 'python',
    source: `${COUNTED_PY}class A:\n    c = make()\n\n\ndef f(n):\n    a = A\n    return n + a.c.zero\n`,
    port: SAME,
    refused: 'effects',
  },
  {
    what: 'a counter in the default of a dataclass field',
    language: 'python',
    source: `from dataclasses import dataclass\n\n\n${COUNTED_PY}@dataclass\nclass A:\n    c: object = make()\n\n\ndef f(n):\n    return n + A().c.zero\n`,
    port: SAME,
    refused: 'effects',
  },
  {
    what: 'a counter in the value of an enum member',
    language: 'python',
    source: `from enum import Enum\n\n\n${COUNTED_PY}class E(Enum):\n    A = make()\n\n\ndef f(n):\n    return n + E.A.value.zero\n`,
    port: SAME,
    refused: 'effects',
  },
  {
    what: 'an attribute put on a standard module through another name',
    language: 'python',
    source: 'import math\n\n\ndef f(n):\n    m = math\n    m.zz = n\n    return n\n',
    port: SAME,
    refused: 'effects',
  },
  {
    what: 'a class with static values, private fields and a subclass',
    language: 'javascript',
    source: 'class P {\n  #at = 0;\n  static K = 1;\n  next(n) {\n    this.#at = n;\n    return this.#at + P.K;\n  }\n}\nclass Q extends P {}\nexport function f(n) {\n  return new Q().next(n);\n}\n',
    port: 'export function f(n: number): number {\n  return n + 1;\n}\n',
  },
  {
    what: 'a dataclass, an enum and a named tuple of values',
    language: 'python',
    source: 'from dataclasses import dataclass, field\nfrom enum import Enum\nfrom typing import NamedTuple\n\n\nclass E(Enum):\n    B = 2\n\n\n@dataclass\nclass P:\n    x: int\n    y: list = field(default_factory=list)\n\n\nclass T(NamedTuple):\n    a: int = 1\n\n\ndef f(n):\n    return P(n).x + E.B.value + T().a\n',
    port: 'export function f(n: number): number {\n  return n + 3;\n}\n',
  },
  { what: "built-ins under other names, and taken apart", language: 'javascript', source: "const M = Math;\nconst { max } = Math;\nvar nativeMin = Math.min;\nexport function f(n) {\n  return max(M.abs(n), n) * 0 + nativeMin(n, n);\n}\n", port: SAME },
  { what: "a table of functions under their names", language: 'javascript', source: "const up = (n) => n;\nconst OPS = { up, abs: Math.abs };\nexport function f(n) {\n  return OPS.up(OPS.abs(n)) * 0 + n;\n}\n", port: SAME },
  { what: "a regular expression made from a written pattern", language: 'javascript', source: "const A = new RegExp(\"a+\", \"v\");\nexport function f(n) {\n  return n + \"a\".replace(A, \"\").length;\n}\n", port: SAME },
  { what: "a member put on a namespace under another name", language: 'javascript', source: "const M = Math;\nexport function f(n) {\n  M.zz = n;\n  return n;\n}\n", port: SAME, refused: 'effects' },
  { what: "a built-in name that is declared again", language: 'javascript', source: "function make() {\n  let k = 0;\n  return function hidden() {\n    k += 1;\n    return 0;\n  };\n}\nvar g = Math.abs;\nvar g = make();\nexport function f(n) {\n  return n + g(n);\n}\n", port: SAME, refused: 'effects' },
  { what: "a function of a table that reads this", language: 'javascript', source: "function up(n) {\n  this.c = n;\n  return n;\n}\nconst OPS = { up };\nexport function f(n) {\n  return OPS.up(n);\n}\n", port: SAME, refused: 'effects' },
  { what: "a table entry replaced by a counter when it loads", language: 'javascript', source: "function make() {\n  let k = 0;\n  return function hidden() {\n    k += 1;\n    return 0;\n  };\n}\nconst up = (n) => n;\nconst OPS = { up };\nOPS.up = make();\nexport function f(n) {\n  return OPS.up(n) + n;\n}\n", port: SAME, refused: 'effects' },
  { what: "bytes.maketrans, namedtuple._make, global_enum and a nested default", language: 'python', source: "from collections import namedtuple\nfrom enum import IntEnum, global_enum\n\nP = namedtuple(\"P\", \"a b\")\nT = bytes.maketrans(b\"ab\", b\"cd\")\n\n\n@global_enum\nclass M(IntEnum):\n    FEB = 2\n\n\ndef f(n):\n    out = []\n\n    def add(x, sink=out):\n        sink.append(x)\n\n    add(P._make([n, n]).a)\n    return out[0] + len(b\"a\".translate(T)) - 1 + (n == FEB) * 0\n", port: SAME },
  { what: "a member put on a global enum member", language: 'python', source: "from enum import IntEnum, global_enum\n\n\n@global_enum\nclass M(IntEnum):\n    FEB = 2\n\n\ndef f(n):\n    FEB.seen = n\n    return n\n", port: SAME, refused: 'effects' },
  { what: "a nested default that is a module list", language: 'python', source: "T = []\n\n\ndef f(n):\n    def add(x, sink=T):\n        sink.append(x)\n\n    add(n)\n    return n\n", port: SAME, refused: 'effects' },
];

for (const { what, language, source, files, port, refused } of COMPARED) {
  test(`${language}: ${what} ${refused === undefined ? 'passes the gate' : `does not pass: ${refused}`}`, (t) => {
    const { unit } = fixture(t, {
      language,
      source: { [language === 'python' ? 'm.py' : 'm.mjs']: source, ...files },
      targets: { f: { params: [['n', INT]], returns: { kind: 'int' } } },
      port,
    });
    record(unit, undefined, refused === 'effects' ? 1 : 0);
    const report = gate(unit, '--seed', '1');
    assert.equal(report.passed, refused === undefined, JSON.stringify(report.checks));
    if (refused === undefined && /\bT\b/.test(source)) {
      // The table's shape is not written out, so it is compared, and the report says so.
      const file = language === 'python' ? 'm.py' : 'm.mjs';
      const noted = detailsOf(report, 'effects').some((line) => {
        const listed = /^compared around each call: (.*)\. A change made only on inputs that were not tried is not seen$/.exec(line);
        return listed?.[1]?.split(', ').includes(`${file} T`) === true;
      });
      assert.ok(noted, JSON.stringify(report.checks));
    }
    if (refused !== undefined) {
      assert.equal(outcomes(report)[refused], 'fail', JSON.stringify(report.checks));
    }
  });
}

const TS_ORIGINALS: { what: string; source: string; port: string; refused?: 'effects' }[] = [
  {
    what: 'the signatures of an overload before the function that runs',
    source: 'function g(a: number): number;\nfunction g(a: string): number;\nfunction g(a: number | string): number {\n  return Number(a);\n}\nexport function f(n: number): number {\n  return g(n);\n}\n',
    port: SAME,
  },
  {
    what: 'types named by implements, and a generator method',
    source: 'class V<T extends number> implements Iterable<T> {\n  protected v: T;\n  constructor(v: T) {\n    this.v = v;\n  }\n  *[Symbol.iterator](): IterableIterator<T> {\n    yield this.v;\n  }\n}\nexport function f(n: number): number {\n  return [...new V<number>(n)][0]!;\n}\n',
    port: SAME,
  },
  {
    what: 'a statement that starts with a word the types take away',
    source: 'abstract class Base {\n  public plus(n: number): number {\n    return n;\n  }\n}\nclass One extends Base {}\nexport function f(n: number): number {\n  return new One().plus(n);\n}\n',
    port: SAME,
  },
  {
    what: 'a comment before the parameters of an inner arrow that reads as an outer one',
    source: 'let k = 0;\nexport const open = (n: number): number => n + (k += 1) * 0;\nfunction make() {\n  let k = 0;\n  const g = <T,>/* c */(n: number): number => n + (k += 1) * 0;\n  return g;\n}\nconst T: ((n: number) => number)[] = [make()];\nfunction run(t: ((n: number) => number)[], n: number): number {\n  return t.map((g) => g(n))[0] as number;\n}\nexport function f(n: number): number {\n  return run(T, n);\n}\n',
    port: SAME,
    refused: 'effects',
  },
];

for (const { what, source, port, refused } of TS_ORIGINALS) {
  test(`typescript: ${what} ${refused === undefined ? 'passes the gate' : `does not pass: ${refused}`}`, (t) => {
    const { unit } = fixture(t, {
      language: 'javascript',
      source: { 'm.ts': source },
      targets: { f: { params: [['n', INT]], returns: { kind: 'int' } } },
      port,
    });
    record(unit, undefined, refused === undefined ? 0 : 1);
    const report = gate(unit, '--seed', '1');
    assert.equal(report.passed, refused === undefined, JSON.stringify(report.checks));
    if (refused !== undefined) {
      assert.equal(outcomes(report)[refused], 'fail', JSON.stringify(report.checks));
    }
  });
}

test('typescript: an original with syntax that Node cannot strip is refused before it runs', (t) => {
  const { unit } = fixture(t, {
    language: 'javascript',
    source: { 'm.ts': 'enum E {\n  A = 1,\n}\nexport function f(n: number): number {\n  return n + E.A;\n}\n' },
    targets: { f: { params: [['n', INT]], returns: { kind: 'int' } } },
    port: SAME,
  });
  const result = cli(['record', unit, '--seed', '1']);
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stderr, /m\.ts: TypeScript enum is not supported/);
});

const RESOLVED: { what: string; files: Record<string, string>; target?: string }[] = [
  { what: 'a default export under the name of its function', files: { 'm.mjs': 'export default function f(n) {\n  return n;\n}\n' } },
  { what: 'module.exports that reads an export back', files: { 'm.cjs': 'function f(n) {\n  return n;\n}\nexports.default = f;\nmodule.exports = exports.default;\nmodule.exports.default = exports.default;\n' } },
  { what: 'a chain of exports', files: { 'm.cjs': 'function f(n) {\n  return n;\n}\nmodule.exports = exports.other = f;\n' } },
  {
    what: 'a constant exported in its declaration and used by another file',
    files: {
      'm.cjs': 'const { re } = require("./c.cjs");\nexports.f = (n) => n + re[0];\n',
      'c.cjs': 'const re = (exports.re = [0]);\n',
    },
  },
];

for (const { what, files } of RESOLVED) {
  test(`javascript: ${what} is read and passes the gate`, (t) => {
    const { unit } = fixture(t, {
      language: 'javascript',
      source: files,
      targets: { f: { params: [['n', INT]], returns: { kind: 'int' } } },
      port: SAME,
    });
    record(unit);
    const report = gate(unit, '--seed', '1');
    assert.equal(report.passed, true, JSON.stringify(report.checks));
  });
}

test('javascript: analyze says why a function it finds cannot be a target', (t) => {
  const { source } = fixture(t, {
    language: 'javascript',
    source: {
      'a.mjs': 'function make(g) {\n  return g;\n}\nexport const add = make((a, b) => a + b);\nexport const list = [1];\n',
      'u.js': '(function () {\n  module.exports = function (a) {\n    return a;\n  };\n})();\n',
    },
    targets: {},
    port: SAME,
  });
  const result = cli(['analyze', source, '--json']);
  const { functions } = JSON.parse(result.stdout) as { functions: { name: string; unsupported: string | null }[] };
  const why = Object.fromEntries(functions.map(({ name, unsupported }) => [name, unsupported]));
  assert.match(why['add'] ?? '', /made when the file loads/);
  assert.match(why['module.exports'] ?? '', /inside a function or a block/);
  assert.equal(why['list'], undefined);
});
