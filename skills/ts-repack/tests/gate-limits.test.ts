// Resource limits, processes that end and the rest of what a run can leave undone (engine.md 7.5, 9).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runGate } from '../src/gate.ts';
import { getRecorder } from '../src/lang/index.ts';
import type { CallResult } from '../src/lang/types.ts';
import { runPort } from '../src/port-runner.ts';
import { type Fixture, INT, fixture, record, gate, detailsOf, outcomes, write, BOOL, skipGo, DOUBLE, cli, recorded, STRING, FLOAT, gateStatus, tempDir } from './gate-helpers.ts';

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
    // Under load a call may run out of time before it runs out of memory. Both ended its process.
    assert.match(said, /: expected finished, got (the process died with|timeout)/, check);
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
  for (const name of ['cli', 'inputs', 'slips', 'ordinary', 'worker-js', 'contract']) {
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
