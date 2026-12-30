// Parts of the engine that leave work undone, new inputs and their domains (engine.md 9).
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { checkSource } from '../src/checks/source.ts';
import { checkTypes } from '../src/checks/types.ts';
import { runGate, type Parts } from '../src/gate.ts';
import { generateInputs } from '../src/inputs.ts';
import { getRecorder } from '../src/lang/index.ts';
import type { CallResult, RunResult } from '../src/lang/types.ts';
import { runPort, type PortRun } from '../src/port-runner.ts';
import { constantsOf } from '../src/original.ts';
import { recorderWith, first, fixture, DOUBLE, record, outcomes, type Report, FLIP, namedCase, PLUS_ONE, gate, detailsOf, write, cli, FLOAT, STRING, INT, skipGo, tempDir, BOOL, successor, recorded } from './gate-helpers.ts';

// A part of the engine that fails to do what it was asked must not yield a pass (engine.md 9).

const REAL: Parts = { recorder: getRecorder, port: runPort, inputs: generateInputs, source: checkSource, types: checkTypes };
const portWith = (change: (run: PortRun) => PortRun): Partial<Parts> => ({
  port: async (request) => change(await runPort(request)),
});
const answered = (change: (results: CallResult[]) => CallResult[]): Partial<Parts> =>
  portWith((run) => ({ ...run, results: change(run.results) }));
/** Changes what the recorder measured. */
const measuring = (change: Partial<NonNullable<RunResult['measured']>>): Partial<Parts> =>
  recorderWith((result) => (result.measured ? { ...result, measured: { ...result.measured, ...change } } : result));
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
