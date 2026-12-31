// The values of the expressions of numbers that an original or a port writes (references/engine.md
// sections 6 and 7.1).
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fixture, gate, record, skipGo, tempDir, write, type Fixture } from './gate-helpers.ts';
import { getRecorder } from '../src/lang/index.ts';
import { portComputed } from '../src/port-constants.ts';
import { analysisLimits, withinTime } from '../src/lang/limits.ts';

/** The constants and the computed values that the analysis gives each function. */
async function analyzed(t: TestContext, language: 'python' | 'javascript' | 'go', files: Record<string, string>) {
  const root = tempDir(t);
  for (const [file, text] of Object.entries(files)) {
    write(join(root, file), text);
  }
  const recorder = await getRecorder(language);
  const found = await recorder.analyze(root, Object.keys(files).filter((file) => file !== 'go.mod'));
  return new Map(found.map((fn) => [fn.name, { constants: fn.constants, computed: fn.computed ?? [] }]));
}

function assertGives(found: { constants: unknown[]; computed: unknown[] } | undefined, expected: unknown[]): void {
  assert.ok(found, 'the function was not analyzed');
  const all = [...found.constants, ...found.computed];
  assert.deepEqual(expected.filter((value) => !all.includes(value)), [], JSON.stringify(found));
}

test('python: the expressions of numbers are computed as Python computes them', async (t) => {
  const found = await analyzed(t, 'python', {
    'c.py': 'MINUTE = 60\n',
    'm.py': `import math
from math import floor
from c import MINUTE

HOUR = MINUTE * 60
DAY = 24 * HOUR
ALIAS = DAY
TWICE = 1
TWICE = 2

def f(x):
    week = 7 * ALIAS
    a = (86400 + 37, 1000000 // 7, (1 + 6) * 86_401, 7 % -3 + 100, 10 / 4 + 100)
    b = (math.ceil(100001 / 7), floor(100003 / 7), round(100005 / 2), int(-100007 / 2), -(3 * 1000))
    c = (1 << 20 | 1, 0xF0F0 & 0x0FF0, 5000 ^ 1, ~4000, 2 ** 31 - 1)
    d = (2 ** 60, 10.0 ** 400, 1 // 0, TWICE * 999)
    return x > week
`,
  });
  assertGives(found.get('f'), [
    604800, 86437, 142857, 604807, 98, 102.5, 14286, 14286, 50002, -50003, -3000, 1048577, 240, 5001, -4001, 2147483647,
  ]);
  const { computed } = found.get('f') as { computed: unknown[] };
  assert.ok(!computed.includes(1998) && !computed.includes(999) && !computed.includes(2 ** 60), JSON.stringify(computed));
});

test('javascript: the expressions of numbers are computed as JavaScript computes them', async (t) => {
  const found = await analyzed(t, 'javascript', {
    'c.js': 'export const MINUTE = 60;\n',
    'm.js': `import { MINUTE } from './c.js';
const HOUR = MINUTE * 60;
const DAY = 24 * HOUR;
const ALIAS = DAY;
let twice = 1;
twice = 2;

export function f(x) {
  const week = 7 * ALIAS;
  let month = 30 * DAY;
  const a = [86400 + 37, Math.floor(1000000 / 7), (1 + 6) * 86_401, (7 % -3) + 100, 10 / 4 + 100];
  const b = [Math.ceil(100001 / 7), Math.trunc(-100007 / 2), Math.round(100005 / 2), -(3 * 1000)];
  const c = [(1 << 20) | 1, 0xf0f0 & 0x0ff0, 5000 ^ 1, ~4000, 2 ** 31 - 1, -16 >>> 28];
  const d = [2 ** 60, 10 ** 400, 1 / 0, twice * 999, 24n * 3600n];
  return x > week || x > month;
}
`,
  });
  assertGives(found.get('f'), [
    604800, 2592000, 86437, 142857, 604807, 101, 102.5, 14286, -50003, 50003, -3000, 1048577, 240, 5001, -4001, 2147483647, 15, '86400',
  ]);
  const { computed } = found.get('f') as { computed: unknown[] };
  assert.ok(!computed.includes(1998) && !computed.includes(999) && !computed.includes(2 ** 60), JSON.stringify(computed));
});

test('go: the expressions of numbers are computed as Go computes them', { skip: skipGo }, async (t) => {
  const found = await analyzed(t, 'go', {
    'go.mod': 'module example.com/m\n\ngo 1.22\n',
    'm.go': `package m

import "math"

var minute = 60

var hour = minute * 60

const day = 24 * 3600

var twice = 1

func init() { twice = 2 }

func F(x int) bool {
	alias := hour
	week := 7 * alias * 24
	a := []int{86400 + 37, 1000000 / 7, (1 + 6) * 86_401, -7%3 + 100, -(3 * 1000)}
	b := []int{int(math.Ceil(100001.0 / 7)), int(math.Floor(float64(hour) / 7)), 1<<20 | 1, 0xF0F0 & 0x0FF0, 5000 ^ 1, ^4000}
	c := []int{twice * 999}
	d := 1000.0 / 8
	return x > week || x > day || len(a)+len(b)+len(c) > int(d)
}
`,
  });
  assertGives(found.get('F'), [3600, 604800, 86437, 142857, 604807, 99, -3000, 14286, 514, 1048577, 240, 5001, -4001, 125]);
  const { computed } = found.get('F') as { computed: unknown[] };
  assert.ok(!computed.includes(1998) && !computed.includes(999), JSON.stringify(computed));
});

test('the values of the expressions of a port are computed', (t) => {
  const dir = tempDir(t);
  write(join(dir, 'src', 'other.ts'), 'export const MINUTE: number = 60;\n');
  writeFileSync(
    join(dir, 'src', 'port.ts'),
    `import { MINUTE } from './other.ts';
const HOUR = (MINUTE * 60) as number;
export function f(x: number): boolean {
  const day = 24 * HOUR;
  return x >= 7 * day || x > Math.floor(1000000 / 7) || x > Math.pow(3, 7) + 1;
}
`,
  );
  const found = portComputed(dir);
  for (const value of [3600, 86400, 604800, 142857, 2188]) {
    assert.ok(found.includes(value), `${value}: ${JSON.stringify(found)}`);
  }
});

const COUNT = { kind: 'int', min: 0, max: 100_000_000 };
const BOOL = { kind: 'bool' };

/** A threshold that both sides write as the same expression; the wrong port takes `>` for `>=`. */
const THRESHOLDS: [string, boolean, (comparison: string) => Fixture][] = [
  [
    'python',
    false,
    (comparison) => ({
      source: { 'm.py': 'HOUR = 60 * 60\n\ndef stale(age):\n    return age >= 7 * HOUR\n' },
      targets: { stale: { params: [['age', COUNT]], returns: BOOL } },
      port: `const HOUR = 60 * 60;\nexport function stale(age: number): boolean {\n  return age ${comparison} 7 * HOUR;\n}\n`,
    }),
  ],
  [
    'javascript',
    false,
    (comparison) => ({
      language: 'javascript',
      source: { 'm.js': 'export function stale(age) {\n  return age >= (1 + 6) * 86_400;\n}\n' },
      targets: { stale: { params: [['age', COUNT]], returns: BOOL } },
      port: `export function stale(age: number): boolean {\n  return age ${comparison} (1 + 6) * 86_400;\n}\n`,
    }),
  ],
  [
    'go',
    true,
    (comparison) => ({
      language: 'go',
      source: {
        'go.mod': 'module example.com/m\n\ngo 1.22\n',
        'm.go': 'package m\n\nfunc Stale(age int) bool {\n\tlimit := 1000000 / 7\n\treturn age >= limit+86400\n}\n',
      },
      targets: { Stale: { params: [['age', COUNT]], returns: BOOL } },
      port: `export function Stale(age: number): boolean {\n  return age ${comparison} Math.trunc(1000000 / 7) + 86400;\n}\n`,
    }),
  ],
];

for (const [language, needsGo, spec] of THRESHOLDS) {
  test(`${language}: a port that shares the expression of a threshold is judged at it`, { skip: needsGo && skipGo }, (t) => {
    const right = fixture(t, spec('>='));
    record(right.unit);
    for (const seed of ['1', '2', '3']) {
      const report = gate(right.unit, '--seed', seed);
      assert.equal(report.passed, true, JSON.stringify(report.checks));
    }
    const wrong = fixture(t, spec('>'));
    record(wrong.unit);
    assert.equal(gate(wrong.unit, '--seed', '1').passed, false);
  });
}

const LINES = 40;
/** The value of the first line of the chain that starts at a number. */
const FIRST = 123456789 ^ (123456789 >>> 13);

/** Lines `h1 = h0 ^ (h0 >>> 13)` and so on: each uses the one before twice. */
const chain = (line: (name: string, before: string) => string): string =>
  Array.from({ length: LINES }, (_, at) => line(`h${at + 1}`, `h${at}`)).join('\n');

/** A chain that starts at a number has a value, one that starts at a parameter has none. */
const CHAINS: ['python' | 'javascript' | 'go', Record<string, string>][] = [
  [
    'python',
    {
      'm.py': `def mixed(x):
    h0 = x
${chain((name, before) => `    ${name} = ${before} ^ (${before} >> 13)`)}
    return h${LINES}

def fixed():
    h0 = 123456789
${chain((name, before) => `    ${name} = ${before} ^ (${before} >> 13)`)}
    return h${LINES}

first = second + 1
second = first + 1

def circle(x):
    return x + first * 2
`,
    },
  ],
  [
    'javascript',
    {
      'm.js': `export function mixed(x) {
  const h0 = x | 0;
${chain((name, before) => `  const ${name} = ${before} ^ (${before} >>> 13);`)}
  return h${LINES};
}

export function fixed() {
  const h0 = 123456789;
${chain((name, before) => `  const ${name} = ${before} ^ (${before} >>> 13);`)}
  return h${LINES};
}

const first = second + 1;
const second = first + 1;

export function circle(x) {
  return x + first * 2;
}
`,
    },
  ],
  [
    'go',
    {
      'go.mod': 'module example.com/m\n\ngo 1.22\n',
      'm.go': `package m

func Mixed(x uint32) uint32 {
	h0 := x
${chain((name, before) => `\t${name} := ${before} ^ (${before} >> 13)`)}
	return h${LINES}
}

func Fixed() uint32 {
	h0 := uint32(123456789)
${chain((name, before) => `\t${name} := ${before} ^ (${before} >> 13)`)}
	return h${LINES}
}

func Circle(x int) int {
	first := 0
	second := first + 1
	first = second + 1
	return x + first*2
}
`,
    },
  ],
];

/** Runs with a second for reading a source: a time that doubles with each line never fits. */
async function withinASecond<T>(t: TestContext, work: () => Promise<T>): Promise<T> {
  const limits = { ...analysisLimits };
  t.after(() => Object.assign(analysisLimits, limits));
  analysisLimits.timeoutMs = 1000;
  return work();
}

for (const [language, files] of CHAINS) {
  test(`${language}: a chain of lines that use the one before twice is read within a second`, { skip: language === 'go' && skipGo }, async (t) => {
    const found = await withinASecond(t, () => analyzed(t, language, files));
    const fixed = found.get(language === 'go' ? 'Fixed' : 'fixed');
    // The chain comes back to where it started after a few lines, so its values are few.
    assertGives(fixed, [FIRST]);
    assert.ok(fixed && fixed.computed.length > 0, JSON.stringify(fixed));
    assert.deepEqual(found.get(language === 'go' ? 'Circle' : 'circle')?.computed, []);
  });
}

test('a chain of that shape in a port is read within a second', async (t) => {
  const dir = tempDir(t);
  const lines = chain((name, before) => `  const ${name} = ${before} ^ (${before} >>> 13);`);
  write(
    join(dir, 'src', 'port.ts'),
    `export function mixed(x: number): number {\n  const h0 = x | 0;\n${lines}\n  return h${LINES};\n}\n` +
      `export function fixed(): number {\n  const h0 = 123456789;\n${lines}\n  return h${LINES};\n}\n`,
  );
  const found = await withinASecond(t, async () => withinTime('TypeScript', () => portComputed(dir)));
  assert.ok(found.includes(FIRST), JSON.stringify(found));
});
