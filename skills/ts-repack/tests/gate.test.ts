// The commands and the verdict of references/engine.md sections 3.4, 9, 10 (marker block) and 12.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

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
  language?: 'python' | 'javascript';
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
  const files = Object.keys(spec.source);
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
