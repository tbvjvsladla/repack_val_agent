// What `coverage` asks for (engine.md 7.4).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, namedCase, PLUS_ONE, record, gate, outcomes, INT, STRING, FLOAT, detailsOf, type Fixture, skipGo, cli, type Report } from './gate-helpers.ts';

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

// B3-2: a check of a pattern that the declared types or the written subject cannot fail.
const PAIR = { kind: 'tuple', items: [INT, INT] };
const INTS = { kind: 'list', items: INT };
const RECORD = { kind: 'record', fields: [{ name: 'id', type: INT }] };
const pyMatch = (head: string, body: string): string => `def f(${head}):\n${body}`;
const tsF = (head: string, body: string): string => `export function f(${head}): number {\n${body}}\n`;

const CERTAIN: { what: string; params: [string, object][]; source: string; port: string; wrong: [string, string] }[] = [
  {
    what: 'a parameter of a target that __all__ names',
    params: [['shape', PAIR]],
    source: `__all__ = ['f']\n__all__ += ['f']\n__all__.append('f')\n\n${pyMatch('shape', '    match shape:\n        case (w, h):\n            return w % 100 + h % 100\n')}`,
    port: tsF('shape: [number, number]', '  const [w, h] = shape;\n  return (((w % 100) + 100) % 100) + (((h % 100) + 100) % 100);\n'),
    wrong: ['(w % 100) + 100) % 100) +', '(w % 100) + 101) % 100) +'],
  },
  {
    what: 'a tuple parameter of a fixed length',
    params: [['shape', PAIR]],
    source: pyMatch('shape', '    match shape:\n        case (0, h):\n            return h\n        case (w, h):\n            return w * h\n'),
    port: tsF('shape: [number, number]', '  const [w, h] = shape;\n  if (w === 0) {\n    return h;\n  }\n  return w * h + 0;\n'),
    wrong: ['return h;', 'return 0;'],
  },
  {
    what: 'a tuple written as the subject',
    params: [['a', INT], ['b', INT]],
    source: pyMatch('a, b', '    match (a, b):\n        case (0, y):\n            return y\n        case (x, 0):\n            return x\n        case _:\n            return a + b\n'),
    port: tsF('a: number, b: number', '  if (a === 0) {\n    return b;\n  }\n  if (b === 0) {\n    return a;\n  }\n  return a + b;\n'),
    wrong: ['return a;', 'return a + 1;'],
  },
  {
    what: 'a list and a dict written as the subject, with patterns inside',
    params: [['a', INT], ['pair', PAIR]],
    source: pyMatch(
      'a, pair',
      '    match [a, pair]:\n        case [0, (x, y)]:\n            return x + y\n        case [n, _]:\n            seen = n\n    match {"a": a, "p": pair}:\n        case {"a": 1, "p": (x, _)}:\n            return x\n        case {"a": int(n), **rest}:\n            return n + len(rest)\n',
    ),
    port: tsF(
      'a: number, pair: [number, number]',
      '  if (a === 0) {\n    return pair[0] + pair[1];\n  }\n  if (a === 1) {\n    return pair[0];\n  }\n  return a + 1;\n',
    ),
    wrong: ['return pair[0];', 'return 1;'],
  },
  {
    what: 'a required field of a record',
    params: [['item', RECORD]],
    source: pyMatch('item', '    match item:\n        case {"id": 0}:\n            return 1\n        case {"id": n}:\n            return n\n'),
    port: tsF('item: { id: number }', '  return item.id === 0 ? 1 : item.id;\n'),
    wrong: ['? 1 :', '? 0 :'],
  },
  {
    what: 'a class pattern of the declared class and a star over a list',
    params: [['n', INT], ['items', INTS]],
    source: pyMatch('n, items', '    match items:\n        case [*all_of]:\n            total = sum(all_of)\n    match n:\n        case int(m):\n            return m + total\n'),
    port: tsF('n: number, items: number[]', '  return n + items.reduce((sum, item) => sum + item, 0);\n'),
    wrong: ['return n +', 'return 0 +'],
  },
];
for (const { what, params, source, port, wrong } of CERTAIN) {
  test(`python: coverage does not ask a pattern to fail on ${what}`, (t) => {
    const signature = { params, returns: { kind: 'int' } };
    const spec = { source: { 'm.py': source }, targets: { f: signature }, port };
    const { unit } = fixture(t, spec);
    record(unit);
    const report = gate(unit, '--seed', '1');
    assert.equal(report.passed, true, JSON.stringify(report.checks));
    const other = fixture(t, { ...spec, port: port.replace(...wrong) });
    record(other.unit);
    const refused = gate(other.unit, '--seed', '1');
    assert.equal(outcomes(refused).replay, 'fail', JSON.stringify(refused.checks));
  });
}

const POSSIBLE: { what: string; params: [string, object][]; source: string; inputs: unknown[][] }[] = [
  {
    what: 'the length of a list',
    params: [['items', INTS]],
    source: pyMatch('items', '    match items:\n        case [a, *rest]:\n            return a\n    return 0\n'),
    inputs: [[[1]]],
  },
  {
    what: 'a value inside a pattern',
    params: [['shape', PAIR]],
    source: pyMatch('shape', '    match shape:\n        case (0, h):\n            return h\n    return 0\n'),
    inputs: [[{ $tuple: [0, 1] }]],
  },
  {
    what: 'a parameter that is assigned again',
    params: [['shape', PAIR]],
    source: pyMatch('shape', '    if shape[0] > 5:\n        shape = [1]\n    match shape:\n        case (w, h):\n            return w\n    return 0\n'),
    inputs: [[{ $tuple: [1, 1] }], [{ $tuple: [6, 1] }]].slice(0, 1),
  },
  {
    what: 'a key that the function takes out of the record',
    params: [['item', RECORD]],
    source: pyMatch('item', '    if item["id"] > 5:\n        item.pop("id")\n    match item:\n        case {"id": n}:\n            return n\n    return 0\n'),
    inputs: [[{ $object: [['id', 1]] }]],
  },
  {
    what: 'a function that the source also calls with another value',
    params: [['shape', PAIR]],
    source: pyMatch('shape', '    match shape:\n        case (w, h):\n            return w + f((h,)) if w > 0 else w\n    return 0\n'),
    inputs: [[{ $tuple: [0, 1] }]],
  },
  {
    what: 'a class that the declared one does not have to be',
    params: [['x', FLOAT]],
    source: pyMatch('x', '    match x:\n        case float():\n            return 1\n    return 0\n'),
    inputs: [[1.5]],
  },
  {
    what: 'a name that the file binds in place of a built-in class',
    params: [['n', INT]],
    source: `def int(value=0):\n    return value\n\n${pyMatch('n', '    match n:\n        case str():\n            return 1\n        case int():\n            return 2\n    return 0\n')}`,
    inputs: [[1]],
  },
];
for (const { what, params, source, inputs } of POSSIBLE) {
  test(`python: coverage still asks both sides of ${what}`, (t) => {
    const { unit } = fixture(t, { source: { 'm.py': source }, targets: { f: { params, returns: { kind: 'int' } } }, port: PLUS_ONE });
    record(unit, inputs.map((args) => ['f', ...args]));
    const report = gate(unit, '--seed', '1');
    assert.ok(
      detailsOf(report, 'coverage').some((line) => /false side of the branch|no case reaches the branch/.test(line)),
      JSON.stringify(report.checks),
    );
  });
}
