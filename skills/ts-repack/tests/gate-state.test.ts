// Uses of module values (engine.md 8).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkSource } from '../src/checks/source.ts';
import { type Fixture, INT, skipGo, fixture, cli, DOUBLE, recorded, record, gate, outcomes } from './gate-helpers.ts';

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
  // The state of a `struct.Struct` and of a `string.Template` is in the picture, so reading them passes.
  'python: stateless library objects': { withdrawn: [0, 1, 2, 5] },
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
