// "The code that ran is code that was read", timeouts, artifacts and coverage of named functions (engine.md 1.3, 7.5, 8).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { type Signature, INT, type Fixture, fixture, write, cli, gate, outcomes, record, skipGo, cliPath, DOUBLE, PLUS_ONE, namedCase } from './gate-helpers.ts';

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
