// What references/engine.md says, held against the code: its names, numbers and examples, and a table of
// forms of original code with the verdict of the side effect check on each (sections 8 and 8.4).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_COUNT } from '../src/commands/record.ts';
import { DEFAULT_LIMIT } from '../src/commands/diff.ts';
import { CHECK_NAMES, DEFAULT_FRESH, MAX_DETAILS } from '../src/gate.ts';
import { EXHAUSTIVE_LIMIT, MAX_PORT_CONSTANTS } from '../src/inputs.ts';
import { getRecorder } from '../src/lang/index.ts';
import { EFFECT_KINDS } from '../src/lang/types.ts';
import { MEMORY_MB, TIMEOUT_MS } from '../src/original.ts';
import { MAX_RELATED } from '../src/related.ts';
import { parseCase, parseUnit, type Unit } from '../src/schema.ts';

const contract = readFileSync(new URL('../references/engine.md', import.meta.url), 'utf8');

/** The text from a heading up to the next one of the same or a higher level. */
function section(heading: string): string {
  const level = heading.indexOf(' ');
  const from = contract.indexOf(`\n${heading}`);
  assert.ok(from >= 0, `no section ${heading}`);
  const rest = contract.slice(from + 1 + heading.length);
  const end = new RegExp(`\\n#{1,${level}} `).exec(rest);
  return end === null ? rest : rest.slice(0, end.index);
}

/** The first cell of each row of the first table of a text, without its quotes. */
function firstColumn(text: string): string[] {
  const rows = /\n\|[^\n]*\n\|[-| ]*\n((?:\|[^\n]*\n)+)/.exec(text)?.[1] ?? '';
  return rows.trimEnd().split('\n').map((row) => (row.split('|')[1] ?? '').trim().replaceAll('`', ''));
}

test('the table of checks names the checks of the gate, in their order', () => {
  assert.deepEqual(firstColumn(section('## 9. 검사와 판정')), [...CHECK_NAMES]);
});

test('the table of side effects names the kinds of an effect', () => {
  assert.deepEqual(firstColumn(section('## 8. 부작용')), [...EFFECT_KINDS]);
});

test('the numbers of the contract are those of the code', () => {
  const block = /<!-- numbers:start -->\n([\s\S]*?)<!-- numbers:end -->/.exec(contract)?.[1] ?? '';
  const written = Object.fromEntries([...block.matchAll(/^\| `(\w+)`[^|]*\| (\d+) \|$/gm)].map(([, name, value]) => [name, Number(value)]));
  assert.deepEqual(written, {
    TIMEOUT_MS,
    MEMORY_MB,
    DEFAULT_COUNT,
    DEFAULT_FRESH,
    DEFAULT_LIMIT,
    EXHAUSTIVE_LIMIT,
    MAX_PORT_CONSTANTS,
    MAX_RELATED,
    MAX_DETAILS,
  });
});

test('the examples of unit.json and of a case are read', () => {
  const example = (heading: string): unknown => JSON.parse(/```json\n([\s\S]*?)```/.exec(section(heading))?.[1] ?? '');
  assert.equal(parseUnit(example('### 3.1')).unit, 'pricing');
  assert.equal(parseCase(example('### 3.3')).target, 'apply_discount');
});

/** `source`: refused before the original runs. `run`: found while it runs. `none`: nothing is reported. */
type Verdict = 'source' | 'run' | 'none';

/** A form, the lines before the function, the body of the function of `n`, and the verdict. */
type Form = [string, string, string, Verdict];

const JAVASCRIPT: Form[] = [
  ['a plain function', '', 'return n + 1;', 'none'],
  ['reading a literal table', 'const T = [1, 2];', 'return T[n % 2];', 'none'],
  ['an element of a computed table', 'const T = Array.from({ length: 3 }, (_, i) => i * i);', 'return T[n % 3];', 'none'],
  ['a table made while loading and only read', 'function build() { return [1, 2]; }\nconst T = build();', 'return T[n % 2];', 'none'],
  ['a counter', 'let seen = 0;', 'seen += 1; return n;', 'source'],
  ['a module array that grows', 'const T = [];', 'T.push(n); return n;', 'source'],
  ['a property of the function', '', 'f.last = n; return n;', 'source'],
  ['a static field', 'class C { static k = 0; }', 'C.k = n; return n;', 'source'],
  ['a private static', 'class C { static #k = 0; static add() { this.#k += 1; } }', 'C.add(); return n;', 'source'],
  ['a prototype', 'const T = [1];', 'return T.constructor.name.length + n;', 'source'],
  ['an old global of RegExp', '', '/(a)/.test("a"); return RegExp.$1;', 'source'],
  ['import.meta written', '', 'import.meta.k = n; return n;', 'source'],
  ['the alias of a built-in', 'const { abs } = Math;', 'return abs(n);', 'none'],
  ['a built-in in a table of functions', 'const OPS = { abs: Math.abs };', 'return OPS.abs(n);', 'none'],
  ['a new RegExp with its flags written', 'const R = new RegExp("a", "g");', 'return "aa".replace(R, "b") + n;', 'none'],
  ['a read of the clock', '', 'return Date.now() + n;', 'source'],
  ['a file read while loading', 'import { readFileSync } from "node:fs";\nreadFileSync("/dev/null");', 'return n;', 'source'],
  ['a closure in a module value', 'const next = (() => { let k = 0; return () => (k += 1); })();', 'return next() + n;', 'source'],
  ['a WeakMap', 'const M = new WeakMap();\nconst K = {};', 'return M.has(K) ? 1 : n;', 'source'],
  ['a built-in object changed through an alias', '', 'const m = Math; m.zz = n; return n;', 'run'],
  // What the contract does not promise (8.4). A row that starts to report needs the contract to change.
  ['a change undone in the same call', 'const T = [];\nfunction both(t) { t.push(1); t.pop(); }', 'both(T); return n;', 'none'],
  ['a change on an input that is not tried', 'const T = [];\nfunction rare(t, n) { t.length = Math.max(t.length, Number(n === 4242)); }', 'rare(T, n); return n;', 'none'],
  ['the clock through Reflect.construct', '', 'return Reflect.construct(Date, []).getTime() * 0 + n;', 'none'],
  ['the clock through Intl', '', 'return new Intl.DateTimeFormat("en").format().length * 0 + n;', 'none'],
  ['the environment written while loading with Object.assign', 'Object.assign(process.env, { K: "1" });', 'return n;', 'none'],
];

const PYTHON: Form[] = [
  ['a plain function', '', 'return n + 1', 'none'],
  ['reading a literal table', 'T = [1, 2]', 'return T[n % 2]', 'none'],
  ['a counter', 'SEEN = 0', 'global SEEN\n    SEEN += 1\n    return n', 'source'],
  ['a module list that grows', 'T = []', 'T.append(n)\n    return n', 'source'],
  ['a mutable default', '', 'def g(t=[]):\n        t.append(n)\n        return len(t)\n    return g()', 'source'],
  ['a cache', 'import functools\n\n@functools.lru_cache\ndef g(n):\n    return n', 'return g(n)', 'source'],
  ['a read of the clock', 'import time', 'return int(time.time()) * 0 + n', 'source'],
  ['a setting of the process', 'import decimal', 'decimal.getcontext().prec = 5\n    return n', 'source'],
  ['an iterator in a module value', 'IT = iter([1, 2, 3])', 'return next(IT, 0) + n', 'run'],
  // What the contract does not promise (8.4).
  ['a change undone in the same call', 'T = []\n\ndef both(t):\n    t.append(1)\n    t.pop()', 'both(T)\n    return n', 'none'],
  ['the environment written while loading', 'import os\nos.environ["TS_REPACK_CONTRACT"] = "1"', 'return n', 'none'],
];

const LANGUAGES = {
  javascript: { file: 'm.js', forms: JAVASCRIPT, text: (before: string, body: string) => `${before}\nexport function f(n) { ${body} }\n` },
  python: { file: 'm.py', forms: PYTHON, text: (before: string, body: string) => `${before}\n\ndef f(n):\n    ${body}\n` },
} as const;

async function verdict(language: keyof typeof LANGUAGES, source: string): Promise<{ found: Verdict; details: string[] }> {
  const { file } = LANGUAGES[language];
  const base = mkdtempSync(join(tmpdir(), 'ts-repack-contract-'));
  try {
    const sourceRoot = join(base, 'source');
    const unitDir = join(base, 'out', 'u');
    mkdirSync(sourceRoot, { recursive: true });
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(join(sourceRoot, file), source);
    writeFileSync(join(sourceRoot, 'package.json'), '{"type":"module"}\n');
    const int = { kind: 'int' } as const;
    const unit: Unit = {
      schema: 1,
      unit: 'u',
      language,
      source: { root: '../../source', files: [file] },
      targets: [{ name: 'f', file, params: [{ name: 'n', type: int }], returns: int }],
      decisions: [],
    };
    const calls = [1, 2, 3].map((n) => ({ id: `${n}`, target: 'f', args: [n] }));
    const recorder = await getRecorder(language);
    const request = { unit, unitDir, sourceRoot, calls, hashSeed: 0, coverage: false, timeoutMs: TIMEOUT_MS, memoryMb: MEMORY_MB };
    const { executed, effects } = await recorder.run(request);
    const details = effects.map((effect) => `${effect.kind} ${effect.via}: ${effect.detail}`);
    if (!executed) {
      return { found: 'source', details };
    }
    return { found: effects.length > 0 ? 'run' : 'none', details };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

for (const language of ['javascript', 'python'] as const) {
  for (const [name, before, body, expected] of LANGUAGES[language].forms) {
    test(`${language}: ${name}`, async () => {
      const { found, details } = await verdict(language, LANGUAGES[language].text(before, body));
      assert.equal(found, expected, details.join('; '));
    });
  }
}
