// Ordinary JavaScript originals (references/engine.md section 6): every input that `record` and `gate`
// make for them gives a value of the declared return type. An input that does not would fail the gate for
// a port that does the same as the original.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateInputs, inputKey } from '../src/inputs.ts';
import type { Target, TypeDecl } from '../src/schema.ts';
import { decode, encode } from '../src/values.ts';

const SEEDS = 20;
/** The defaults of `record` and `gate`. */
const RECORDED = 100;
const FRESH = 200;

const S: TypeDecl = { kind: 'string' };
const I: TypeDecl = { kind: 'int' };
const F: TypeDecl = { kind: 'float' };
const B: TypeDecl = { kind: 'bool' };
/** Where the function adds or subtracts, its integers have a range that keeps the result exact. */
const SMALL: TypeDecl = { kind: 'int', min: 0, max: 1000 };
const list = (items: TypeDecl): TypeDecl => ({ kind: 'list', items });
const object = (values: TypeDecl): TypeDecl => ({ kind: 'object', values });
const record = (fields: Record<string, TypeDecl>): TypeDecl => ({
  kind: 'record',
  fields: Object.entries(fields).map(([name, type]) => ({ name, type })),
});
const nullable = (type: TypeDecl): TypeDecl => ({ kind: 'union', anyOf: [type, { kind: 'null' }] });
const ROW = record({ id: SMALL, name: S, tag: S });
type Row = { id: number; name: string; tag: string };
type Table = Record<string, number>;
type Texts = Record<string, string>;

interface Ordinary {
  name: string;
  params: TypeDecl[];
  returns: TypeDecl;
  /** The constants that the analysis of the original would give. */
  constants: (string | number)[];
  original: (...args: never[]) => unknown;
}

const escapes: Texts = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
const ranks: Table = { low: 1, mid: 2, high: 3 };
const switches: Texts = { on: 'On', off: 'Off' };
const prices: Table = { apple: 3, pear: 5 };

const ORIGINALS: Ordinary[] = [
  { name: 'escape-html', params: [S], returns: S, constants: ['&', '&amp;', '<', '&lt;', '>', '&gt;'],
    original: (s: string) => s.replace(/[&<>]/g, (c) => escapes[c] ?? c) },
  { name: 'slug', params: [S], returns: S, constants: ['-', ''],
    original: (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') },
  { name: 'invert', params: [object(S)], returns: object(S), constants: [],
    original: (o: Texts) => Object.fromEntries(Object.entries(o).map(([k, v]) => [v, k])) },
  { name: 'group-count', params: [list(ROW)], returns: object(I), constants: [0, 1],
    original: (xs: Row[]) => {
      const out: Table = {};
      for (const x of xs) {
        out[x.tag] = (out[x.tag] ?? 0) + 1;
      }
      return out;
    } },
  { name: 'key-by', params: [list(ROW)], returns: object(I), constants: [],
    original: (xs: Row[]) => {
      const out: Table = {};
      for (const x of xs) {
        out[x.name] = x.id;
      }
      return out;
    } },
  { name: 'pick-key', params: [object(I), S], returns: nullable(I), constants: [], original: (o: Table, k: string) => o[k] ?? null },
  { name: 'has-key', params: [object(I), S], returns: B, constants: [], original: (o: Table, k: string) => k in o },
  { name: 'has-own', params: [object(I), S], returns: B, constants: [], original: (o: Table, k: string) => Object.hasOwn(o, k) },
  { name: 'omit', params: [object(I), list(S)], returns: object(I), constants: [],
    original: (o: Table, ks: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !ks.includes(k))) },
  { name: 'pick-many', params: [object(I), list(S)], returns: object(I), constants: [],
    original: (o: Table, ks: string[]) => {
      const out: Table = {};
      for (const k of ks) {
        const v = o[k];
        if (v !== undefined) {
          out[k] = v;
        }
      }
      return out;
    } },
  { name: 'pick-present', params: [object(I), list(S)], returns: object(I), constants: [],
    original: (o: Table, ks: string[]) => {
      const out: Table = {};
      for (const k of ks) {
        if (k in o) out[k] = o[k] as number;
      }
      return out;
    } },
  { name: 'merge', params: [object(I), object(I)], returns: object(I), constants: [], original: (a: Table, b: Table) => ({ ...a, ...b }) },
  { name: 'template', params: [S, object(S)], returns: S, constants: [''],
    original: (s: string, o: Texts) => s.replace(/\{(\w+)\}/g, (_, k: string) => o[k] ?? '') },
  { name: 'rank', params: [S], returns: I, constants: ['low', 'mid', 'high', 0, 1, 2, 3], original: (s: string) => ranks[s] ?? 0 },
  { name: 'label', params: [S], returns: S, constants: ['on', 'On', 'off', 'Off'], original: (s: string) => switches[s] || s },
  { name: 'label-default', params: [S], returns: S, constants: ['on', 'On', 'off', 'Off', 'Unknown'],
    original: (s: string) => switches[s] || 'Unknown' },
  { name: 'price', params: [S], returns: I, constants: ['apple', 'pear', 0, 3, 5], original: (s: string) => prices[s] ?? 0 },
  { name: 'lookup', params: [object(S), S], returns: nullable(S), constants: [], original: (o: Texts, k: string) => o[k] ?? null },
  { name: 'column', params: [list(object(I)), S], returns: list(nullable(I)), constants: [],
    original: (rows: Table[], k: string) => rows.map((row) => row[k] ?? null) },
  { name: 'count-words', params: [list(S)], returns: object(I), constants: [0, 1],
    original: (words: string[]) => {
      const out: Table = {};
      for (const w of words) {
        out[w] = (out[w] || 0) + 1;
      }
      return out;
    } },
  { name: 'tokens', params: [S], returns: list(S), constants: [''], original: (s: string) => s.split(/[\s,;]+/).filter((x) => x !== '') },
  { name: 'query', params: [S], returns: object(S), constants: ['&', '=', ''],
    original: (s: string) => {
      const out: Texts = {};
      for (const part of s.split('&')) {
        const [k = '', v = ''] = part.split('=');
        if (k !== '') {
          out[k] = v;
        }
      }
      return out;
    } },
  { name: 'unique-tags', params: [list(ROW)], returns: list(S), constants: [],
    original: (xs: Row[]) => [...new Set(xs.map((x) => x.tag))].sort() },
  { name: 'seen', params: [list(S)], returns: list(S), constants: [],
    original: (xs: string[]) => {
      const seen: Record<string, boolean> = {};
      return xs.filter((x) => {
        if (seen[x]) {
          return false;
        }
        seen[x] = true;
        return true;
      });
    } },
  { name: 'sum-by', params: [list(record({ k: S, n: SMALL }))], returns: object(I), constants: [0],
    original: (xs: { k: string; n: number }[]) => {
      const out: Table = {};
      for (const { k, n } of xs) {
        out[k] = (out[k] || 0) + n;
      }
      return out;
    } },
  { name: 'regex-find', params: [S, S], returns: B, constants: ['\\$&', 'i'],
    original: (s: string, w: string) => new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(s) },
  { name: 'wrap-word', params: [S, S], returns: S, constants: ['', '<b>', '</b>'],
    original: (s: string, w: string) => (w === '' ? s : s.split(w).join(`<b>${w}</b>`)) },
  { name: 'pad-table', params: [list(S), { kind: 'int', min: 0, max: 40 }], returns: S, constants: ['|'],
    original: (xs: string[], n: number) => xs.map((x) => x.padEnd(n)).join('|') },
  { name: 'compare-rows', params: [ROW, ROW], returns: I, constants: [1],
    original: (a: Row, b: Row) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id) },
  { name: 'same-rows', params: [list(ROW), list(ROW)], returns: B, constants: [],
    original: (a: Row[], b: Row[]) => JSON.stringify(a) === JSON.stringify(b) },
  { name: 'letters', params: [S], returns: object(I), constants: [0, 1],
    original: (s: string) => {
      const out: Table = {};
      for (const c of s) {
        out[c] = (out[c] ?? 0) + 1;
      }
      return out;
    } },
  { name: 'average', params: [list(F)], returns: F, constants: [0],
    original: (xs: number[]) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length) },
  { name: 'near', params: [F, F], returns: B, constants: [1e-9], original: (a: number, b: number) => Math.abs(a - b) < 1e-9 },
  { name: 'csv', params: [list(S)], returns: S, constants: ['"', '""', ','],
    original: (xs: string[]) => xs.map((x) => (/[",\n]/.test(x) ? `"${x.replaceAll('"', '""')}"` : x)).join(',') },
  { name: 'lines', params: [S], returns: list(S), constants: [], original: (s: string) => s.split(/\r?\n/).map((x) => x.trimEnd()) },
  { name: 'first-word', params: [S], returns: S, constants: [' ', ''], original: (s: string) => s.trim().split(' ')[0] ?? '' },
];

/** The first input of one seed whose result is not of the return type, with the reason. */
function refused({ params, returns, constants, original }: Ordinary, seed: number): string | undefined {
  const target: Target = {
    name: 'f',
    file: 'm.mjs',
    params: params.map((type, index) => ({ name: `p${index}`, type })),
    returns,
  };
  const recorded = generateInputs(target, { seed, count: RECORDED, constants, exclude: new Set() });
  const examples = recorded.map((input) => input.args);
  const exclude = new Set(examples.map((args) => inputKey(target.name, args)));
  const fresh = generateInputs(target, { seed: seed + 100_000, count: FRESH, constants, exclude, examples });
  for (const { args } of [...recorded, ...fresh]) {
    try {
      encode((original as (...values: unknown[]) => unknown)(...args.map((arg) => decode(arg))), returns);
    } catch (error) {
      return `seed ${seed}: ${JSON.stringify(args)}: ${(error as Error).message}`;
    }
  }
  return undefined;
}

for (const ordinary of ORIGINALS) {
  test(`every generated input suits the ordinary original ${ordinary.name}`, () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      assert.equal(refused(ordinary, seed), undefined);
    }
  });
}
