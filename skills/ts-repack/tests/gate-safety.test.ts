// What record and gate refuse to run or to keep (engine.md 8, 9): effects, state, dependencies, the source copy.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { write, skipGo, fixture, INT, record, cli, gate, outcomes, DOUBLE, gateStatus, type Fixture, detailsOf, tempDir, markerModule } from './gate-helpers.ts';

const changeSource = (source: string, file: string, text: string): void => write(join(source, file), text);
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
