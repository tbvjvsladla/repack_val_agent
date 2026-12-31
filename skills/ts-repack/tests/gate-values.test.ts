// Strings that are not UTF-8, what is compared around a call, TypeScript originals (engine.md 2, 5, 8).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { skipGo, fixture, FLOAT, INT, STRING, record, gate, outcomes, type Fixture, detailsOf, recorded, cli, write } from './gate-helpers.ts';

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
test('javascript: a port of an original that looks a text up in an object passes the gate', (t) => {
  const { unit } = fixture(t, {
    language: 'javascript',
    source: { 'm.mjs': 'const PRICES = { apple: 3, pear: 5 };\nexport function priceOf(name) {\n  return PRICES[name] ?? 0;\n}\n' },
    targets: { priceOf: { params: [['name', STRING]], returns: { kind: 'int' } } },
    port: 'const PRICES: Record<string, number> = { apple: 3, pear: 5 };\nexport function priceOf(name: string): number {\n  return PRICES[name] ?? 0;\n}\n',
  });
  record(unit);
  const report = gate(unit, '--seed', '1');
  assert.equal(report.passed, true, JSON.stringify(report.checks));
});
test('javascript: a port that wraps a word with a replacement string is refused', (t) => {
  const { unit } = fixture(t, {
    language: 'javascript',
    source: {
      'm.mjs': 'export function highlight(text, word) {\n  return word === "" ? text : text.split(word).join(`<b>${word}</b>`);\n}\n',
    },
    targets: { highlight: { params: [['text', STRING], ['word', STRING]], returns: STRING } },
    port: 'export function highlight(text: string, word: string): string {\n  return word === "" ? text : text.replaceAll(word, `<b>${word}</b>`);\n}\n',
  });
  record(unit);
  const report = gate(unit, '--seed', '1');
  assert.equal(outcomes(report)['types'], 'fail', JSON.stringify(report.checks));
});
test('javascript: where the original passes a text to replaceAll, the inputs still catch a port that does so wrongly', (t) => {
  // The last step changes nothing; it passes a text to replaceAll and adds no constant of its own.
  const highlight = (marked: string) =>
    `return word === "" ? text : ${marked}.replaceAll("</b>", "</b>".normalize());\n}\n`;
  const { unit } = fixture(t, {
    language: 'javascript',
    source: { 'm.mjs': `export function highlight(text, word) {\n  ${highlight('text.split(word).join(`<b>${word}</b>`)')}` },
    targets: { highlight: { params: [['text', STRING], ['word', STRING]], returns: STRING } },
    port: `export function highlight(text: string, word: string): string {\n  ${highlight('text.replaceAll(word, `<b>${word}</b>`)')}`,
  });
  record(unit);
  const report = gate(unit, '--seed', '1');
  assert.equal(outcomes(report)['types'], 'pass', JSON.stringify(report.checks));
  assert.match(detailsOf(report, 'types').join('\n'), /not applied.*m\.mjs:2.*only the inputs/);
  // The recorded inputs already tell the two apart, so the replay of them reports it.
  assert.equal(outcomes(report)['replay'], 'fail', JSON.stringify(report.checks));
});
// The declared range of a parameter is the range of the inputs; what a call leaves in the argument only
// has to be a safe integer (engine.md 4).
const TOTALS = { kind: 'dict', keys: STRING, values: INT, ordered: true };
const ADDED: { language: 'python' | 'javascript' | 'go'; source: Record<string, string>; total: object; port: string }[] = [
  {
    language: 'python',
    source: { 'm.py': 'def add(cart, price):\n    cart["total"] += price\n    return price\n' },
    total: TOTALS,
    port: 'export function add(cart: Map<string, number>, price: number): number {\n  const total = cart.get("total");\n  if (total === undefined) {\n    const error = new Error("\'total\'");\n    error.name = "KeyError";\n    throw error;\n  }\n  cart.set("total", total + price);\n  return price;\n}\n',
  },
  {
    language: 'javascript',
    source: { 'm.mjs': 'export function add(cart, price) {\n  cart.total += price;\n  return price;\n}\n' },
    total: { kind: 'record', fields: [{ name: 'total', type: INT }] },
    port: 'export function add(cart: { total: number }, price: number): number {\n  cart.total += price;\n  return price;\n}\n',
  },
  {
    language: 'go',
    source: {
      'go.mod': 'module example.com/m\n\ngo 1.22\n',
      'm.go': 'package m\n\nfunc add(cart map[string]int, price int) int {\n\tcart["total"] += price\n\treturn price\n}\n',
    },
    total: { ...TOTALS, ordered: false },
    port: 'export function add(cart: Map<string, number>, price: number): number {\n  cart.set("total", (cart.get("total") ?? 0) + price);\n  return price;\n}\n',
  },
];
for (const { language, source, total, port } of ADDED) {
  const spec: Fixture = { language, source, targets: { add: { params: [['cart', total], ['price', INT]], returns: { kind: 'int' } } }, port };
  const cart = language === 'javascript' ? { $object: [['total', 1000]] } : { $dict: [['total', 1000]] };
  test(`${language}: an argument may leave the declared range during the call, and is compared exactly`, { skip: language === 'go' && skipGo }, (t) => {
    const { unit } = fixture(t, spec);
    record(unit, [['add', cart, 1000], ['add', cart, -1000]]);
    const report = gate(unit, '--seed', '1');
    assert.equal(outcomes(report)['cases'], 'pass', JSON.stringify(report.checks));
    assert.equal(outcomes(report)['replay'], 'pass', JSON.stringify(report.checks));
    assert.equal(outcomes(report)['fresh'], 'pass', JSON.stringify(report.checks));
    // A port that clamps the new total to the declared range is wrong.
    const clamped = port.replace('total + price', 'Math.min(total + price, 1000)').replace('(cart.get("total") ?? 0) + price', 'Math.min((cart.get("total") ?? 0) + price, 1000)').replace('cart.total += price', 'cart.total = Math.min(cart.total + price, 1000)');
    assert.notEqual(clamped, port);
    write(join(unit, 'src', 'port.ts'), clamped);
    assert.equal(outcomes(gate(unit, '--seed', '1'))['replay'], 'fail');
  });
}
// Node drops a byte order mark before it runs a file, so the engine reads the text without it.
for (const [file, text] of [
  ['m.mjs', 'export function pick(n) { if (n > 5) { return 5; } return n; }\n'],
  ['m.cjs', '\'use strict\';\nconst TOP = 5;\nfunction pick(n) {\n  if (n > TOP) {\n    return TOP;\n  }\n  return n;\n}\nmodule.exports = { pick };\n'],
  ['m.ts', 'export function pick(n: number): number {\n  if (n > 5) {\n    return 5;\n  }\n  return n;\n}\n'],
] as const) {
  test(`javascript: ${file} that starts with a byte order mark is recorded, and its places do not move`, (t) => {
    const source = `\ufeff${text}`;
    const { source: root, unit } = fixture(t, {
      language: 'javascript',
      source: { [file]: source },
      targets: { pick: { params: [['n', INT]], returns: { kind: 'int' } } },
      port: 'export function pick(n: number): number {\n  return n > 5 ? 5 : n;\n}\n',
    });
    record(unit, [['pick', 1]]);
    assert.deepEqual(readFileSync(join(unit, 'recorded', 'source', file)), readFileSync(join(root, file)));
    const partial = gate(unit, '--seed', '1');
    assert.equal(outcomes(partial).drift, 'pass');
    assert.equal(outcomes(partial).effects, 'pass', JSON.stringify(partial.checks));
    // The one input does not take the branch; its place is the one in the file.
    const line = text.split('\n').findIndex((entry) => entry.includes('n > ')) + 1;
    const column = (text.split('\n')[line - 1] as string).indexOf(file === 'm.mjs' ? '{ return 5' : '{') + 1;
    assert.ok(
      detailsOf(partial, 'coverage').some((detail) => detail.includes(`${file}:${line}`) && (file !== 'm.mjs' || detail.includes(`${file}:${line}:${column}`))),
      detailsOf(partial, 'coverage').join('\n'),
    );
    record(unit, [['pick', 1], ['pick', 9]]);
    const report = gate(unit, '--seed', '1');
    assert.equal(report.passed, true, JSON.stringify(report.checks));
  });
}
// A range that ends on a constant of the original leaves what it does beyond that untried; the engine says so.
const clampTo = (min: number, max: number): Fixture => ({
  source: { 'm.py': 'def clamp(v):\n    return max(0, min(v, 100))\n' },
  targets: { clamp: { params: [['v', { kind: 'int', min, max }]], returns: { kind: 'int' } } },
  port: 'export function clamp(v: number): number {\n  return Math.max(0, Math.min(v, 100));\n}\n',
});
const untried = (text: string): boolean => text.includes('not tried') && text.includes('clamp') && text.includes('v:');
test('python: record and gate say that a range ending on a constant of the original leaves the rest untried', (t) => {
  const { unit } = fixture(t, clampTo(0, 100));
  for (const extra of [[], ['--inputs', join(unit, 'inputs.jsonl'), '--only-inputs']]) {
    write(join(unit, 'inputs.jsonl'), '{"target":"clamp","args":[5]}\n');
    const recording = cli(['record', unit, '--seed', '1', ...extra]);
    assert.equal(recording.status, 0, recording.stdout + recording.stderr);
    const said = recording.stdout.split('\n').find(untried) ?? '';
    assert.match(said, /min 0 and max 100/, recording.stdout);
  }
  record(unit);
  const report = gate(unit, '--seed', '1');
  assert.equal(report.passed, true, JSON.stringify(report.checks));
  assert.equal(outcomes(report).fresh, 'pass');
  assert.ok(detailsOf(report, 'fresh').some(untried), JSON.stringify(report.checks));
});
test('python: a range that goes past the constants of the original is not reported', (t) => {
  const { unit } = fixture(t, clampTo(-1000, 1000));
  const recording = cli(['record', unit, '--seed', '1']);
  assert.ok(!recording.stdout.includes('not tried'), recording.stdout);
  const report = gate(unit, '--seed', '1');
  assert.ok(!detailsOf(report, 'fresh').some(untried), JSON.stringify(report.checks));
});
test('the bound on a nested value is reported, but not one that the type of the original has', { skip: skipGo }, (t) => {
  const { unit } = fixture(t, {
    language: 'go',
    source: {
      'go.mod': 'module example.com/m\n\ngo 1.22\n',
      'm.go': 'package m\n\nfunc F(n uint, list []int) int {\n\tif n == 0 {\n\t\treturn 0\n\t}\n\tif len(list) > 0 && list[0] > 9 {\n\t\treturn 9\n\t}\n\treturn 1\n}\n',
    },
    targets: {
      F: { params: [['n', { kind: 'int', min: 0, max: 50 }], ['list', { kind: 'list', items: { kind: 'int', min: -5, max: 9 } }]], returns: { kind: 'int' } },
    },
    port: 'export function F(n: number, list: number[]): number {\n  return n === 0 ? 0 : (list[0] ?? 0) > 9 ? 9 : 1;\n}\n',
  });
  const recording = cli(['record', unit, '--seed', '1']);
  const said = recording.stdout.split('\n').filter((line) => line.includes('not tried'));
  assert.equal(said.length, 1, recording.stdout + recording.stderr);
  assert.match(said[0] as string, /list\[\]: max 9 is a constant/);
});
test('javascript: the gate output of a unit that keeps such a call says that the rule was not applied', (t) => {
  const body = 'return "a b".replace("a", word);\n}\n';
  const { unit } = fixture(t, {
    language: 'javascript',
    source: { 'm.mjs': `export function swap(word) {\n  ${body}` },
    targets: { swap: { params: [['word', STRING]], returns: STRING } },
    port: `export function swap(word: string): string {\n  ${body}`,
  });
  record(unit);
  const result = cli(['gate', unit, '--seed', '1']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /types: pass \(ok\)\n  .*not applied.*m\.mjs:2/);
});
// A port cannot give a caller back the int that a Python original gave where a float is declared.
for (const { what, body, price, warns } of [
  { what: 'only ints', body: 'return min(price, 500)', price: INT, warns: true },
  { what: 'ints and other numbers', body: 'return min(price, 500.5)', price: INT, warns: true },
  { what: 'only floats', body: 'return float(min(price, 500))', price: INT, warns: false },
]) {
  test(`python: a float return for which the original gave ${what} ${warns ? 'warns' : 'passes'}`, (t) => {
    const { unit } = fixture(t, {
      source: { 'm.py': `def capped(price):\n    ${body}\n` },
      targets: { capped: { params: [['price', price]], returns: FLOAT } },
      port: `export function capped(price: number): number {\n  return Math.min(price, ${body.includes('500.5') ? '500.5' : '500'});\n}\n`,
    });
    record(unit);
    const report = gate(unit, '--seed', '1');
    assert.equal(report.passed, true, JSON.stringify(report.checks));
    assert.equal(outcomes(report).representation, warns ? 'warning' : 'pass', JSON.stringify(report.checks));
    if (warns) {
      assert.match(detailsOf(report, 'representation').join('\n'), /capped: value .*an int.*"int".*"union"/);
    }
  });
}
// The same where the number that grows sits in a union: the member is still found after the call.
const POINTED = 'package m\n\nfunc add(cart map[string]*int, price int) int {\n\tif total := cart["total"]; total != nil {\n\t\t*total += price\n\t}\n\treturn price\n}\n';
for (const language of ['python', 'go'] as const) {
  test(`${language}: a number in a union may leave the declared range during the call`, { skip: language === 'go' && skipGo }, (t) => {
    const total = { kind: 'dict', keys: STRING, values: { kind: 'union', anyOf: [INT, { kind: 'null' }] }, ordered: language === 'python' };
    const source: Record<string, string> =
      language === 'python'
        ? { 'm.py': 'def add(cart, price):\n    if cart.get("total") is not None:\n        cart["total"] += price\n    return price\n' }
        : { 'go.mod': 'module example.com/m\n\ngo 1.22\n', 'm.go': POINTED };
    const { unit } = fixture(t, {
      language,
      source,
      targets: { add: { params: [['cart', total], ['price', INT]], returns: { kind: 'int' } } },
      port: 'export function add(cart: Map<string, number | null>, price: number): number {\n  const total = cart.get("total");\n  if (typeof total === "number") {\n    cart.set("total", total + price);\n  }\n  return price;\n}\n',
    });
    record(unit, [['add', { $dict: [['total', 1000]] }, 1000]]);
    const report = gate(unit, '--seed', '1');
    assert.equal(outcomes(report).cases, 'pass', JSON.stringify(report.checks));
    assert.equal(outcomes(report).replay, 'pass', JSON.stringify(report.checks));
    assert.equal(outcomes(report).fresh, 'pass', JSON.stringify(report.checks));
  });
}

test('python: an int past the range of the int arm of a returned union is a warning that names the range', (t) => {
  const number = { kind: 'union', anyOf: [{ kind: 'int', min: 0, max: 10 }, FLOAT] };
  const { unit } = fixture(t, {
    source: { 'm.py': 'def twice(x):\n    return x * 2\n' },
    targets: { twice: { params: [['x', { kind: 'int', min: 0, max: 20 }]], returns: number } },
    port: 'export function twice(x: number): number {\n  return x * 2;\n}\n',
  });
  record(unit);
  const report = gate(unit, '--seed', '1');
  assert.equal(outcomes(report).representation, 'warning', JSON.stringify(report.checks));
  assert.match(detailsOf(report, 'representation').join('\n'), /value is declared .*widen or drop the range of its "int"/);
});

test('a difference far into a long value is shown where the two part', (t) => {
  const { unit } = fixture(t, {
    source: { 'm.py': "def pad(n: int) -> str:\n    return '-' * 700 + 'A' + str(n)\n" },
    targets: { pad: { params: [['n', INT]], returns: STRING } },
    port: "export function pad(n: number): string {\n  return '-'.repeat(700) + 'B' + String(n);\n}\n",
  });
  record(unit);
  const report = gate(unit, '--seed', '1');
  assert.match(detailsOf(report, 'replay')[0] ?? '', /expected …-+A.*got …-+B.*differing at character 701/);
});
