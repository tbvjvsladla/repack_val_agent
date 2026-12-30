// Slips of a port, as in `slips.ts`: two records or tuples, and many positions.
import type { Slip } from './slips.ts';

type T = Record<string, unknown>;
const S: T = { kind: 'string' }, I: T = { kind: 'int' }, F: T = { kind: 'float' }, B: T = { kind: 'bool' }, Y: T = { kind: 'bytes' };
const L = (items: T): T => ({ kind: 'list', items });
const R = (fields: Record<string, T>): T => ({ kind: 'record', fields: Object.entries(fields).map(([name, type]) => ({ name, type })) });
const P = (...items: T[]): T => ({ kind: 'tuple', items });
const D = (values: T): T => ({ kind: 'dict', keys: S, values, ordered: true });
const U = (...anyOf: T[]): T => ({ kind: 'union', anyOf });
const cp = (s: string): string[] => Array.from(s);
const cmp = (a: string, b: string): number => { const x = cp(a), y = cp(b); for (let i = 0; i < x.length && i < y.length; i++) { const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!; if (d !== 0) return Math.sign(d); } return Math.sign(x.length - y.length); };
const unit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const J = (x: unknown): string => JSON.stringify(x, (_, v) => (v instanceof Map ? [...v] : v));
const FILE = R({ dir: S, name: S, ext: S, size: I });
const LINE = R({ from: P(I, I), to: P(I, I) });
export const SLIPS: Slip[] = [
  ['files-same-path', [FILE, FILE], ['/', '.'], (a, b) => a.dir === b.dir && a.name === b.name && a.ext === b.ext, (a, b) => `${a.dir}/${a.name}.${a.ext}` === `${b.dir}/${b.name}.${b.ext}`],
  ['files-same-joined', [FILE, FILE], [], (a, b) => a.dir === b.dir && a.name === b.name && a.ext === b.ext, (a, b) => [a.dir, a.name, a.ext].join('') === [b.dir, b.name, b.ext].join('')],
  ['files-order-third', [FILE, FILE], [], (a, b) => cmp(a.dir, b.dir) || cmp(a.name, b.name) || cmp(a.ext, b.ext), (a, b) => cmp(a.dir, b.dir) || cmp(a.name, b.name)],
  ['files-order-third-utf16', [FILE, FILE], [], (a, b) => cmp(a.dir, b.dir) || cmp(a.name, b.name) || cmp(a.ext, b.ext), (a, b) => cmp(a.dir, b.dir) || cmp(a.name, b.name) || unit(a.ext, b.ext)],
  ['files-size-only', [FILE, FILE], [], (a, b) => J(a) === J(b), (a, b) => a.dir === b.dir && a.name === b.name && a.ext === b.ext],
  ['files-list-dedupe', [L(FILE)], [], (xs) => new Set(xs.map((x: any) => J([x.dir, x.name, x.ext]))).size, (xs) => new Set(xs.map((x: any) => x.dir + x.name + x.ext)).size],
  ['files-list-dedupe-field', [L(FILE)], [], (xs) => new Set(xs.map(J)).size, (xs) => new Set(xs.map((x: any) => J([x.dir, x.name, x.ext]))).size],
  ['files-list-order-tie', [L(FILE)], [], (xs) => xs.toSorted((a: any, b: any) => cmp(a.dir, b.dir) || a.size - b.size), (xs) => xs.toSorted((a: any, b: any) => cmp(a.dir, b.dir))],
  ['lines-reversed', [LINE, LINE], [], (a, b) => J(a) === J(b), (a, b) => J(a) === J(b) || (J(a.from) === J(b.to) && J(a.to) === J(b.from))],
  ['lines-one-end', [LINE, LINE], [], (a, b) => J(a.to) === J(b.from), (a, b) => a.to[0] === b.from[0]],
  ['tuple-key-joined', [L(P(S, S))], [], (xs) => new Set(xs.map(J)).size, (xs) => new Set(xs.map(([a, b]: any) => a + b)).size],
  ['tuple-key-number-text', [L(P(I, I))], [], (xs) => new Set(xs.map(J)).size, (xs) => new Set(xs.map(([a, b]: any) => `${a}${b}`)).size],
  ['list-joined-equal', [L(S), L(S)], [], (a, b) => J(a) === J(b), (a, b) => a.join('') === b.join('')],
  ['five-texts-first-equal', [S, S, S, S, S], [], (a, b, c, d, e) => [b, c, d, e].indexOf(a), (a, b, c, d, e) => [b, c, d, e].findIndex((x) => x.toLowerCase() === a.toLowerCase())],
  ['five-texts-longest', [S, S, S, S, S], [], (...xs) => xs.reduce((m, x) => (cp(x).length > cp(m).length ? x : m)), (...xs) => xs.reduce((m, x) => (cp(x).length >= cp(m).length ? x : m))],
  ['six-texts-min', [S, S, S, S, S, S], [], (...xs) => xs.toSorted(cmp)[0], (...xs) => xs.toSorted(unit)[0]],
  ['five-ints-distinct', [I, I, I, I, I], [], (...xs) => new Set(xs).size, (...xs) => 1 + xs.filter((x, i) => i > 0 && x !== xs[i - 1]).length],
  ['four-floats-order', [F, F, F, F], [], (a, b, c, d) => a < b && c < d && a < c, (a, b, c, d) => a <= b && c <= d && a < c],
  ['optional-record-fields', [R({ a: U(S, { kind: 'null' }), b: U(S, { kind: 'null' }) }), R({ a: U(S, { kind: 'null' }), b: U(S, { kind: 'null' }) })], [], (x, y) => x.a === y.a && x.b === y.b, (x, y) => (x.a ?? '') === (y.a ?? '') && (x.b ?? '') === (y.b ?? '')],
  ['record-in-dict-equal', [D(P(I, I)), D(P(I, I))], [], (a, b) => [...a.keys()].filter((k: any) => J(a.get(k)) !== J(b.get(k) ?? null)), (a, b) => [...a.keys()].filter((k: any) => a.get(k)[0] !== b.get(k)?.[0])],
  ['blob-same', [R({ name: S, data: Y }), R({ name: S, data: Y })], [], (a, b) => a.name === b.name && Buffer.compare(a.data, b.data) === 0, (a, b) => a.name === b.name && a.data.length === b.data.length],
  ['switches-same', [R({ on: B, level: I, label: S }), R({ on: B, level: I, label: S })], [], (a, b) => a.on === b.on && a.level === b.level && a.label === b.label, (a, b) => a.level === b.level && a.label === b.label],
  ['version-triple', [P(I, I, I), P(I, I, I)], [], (a, b) => Math.sign(a[0] - b[0] || a[1] - b[1] || a[2] - b[2]), (a, b) => (a[0] < b[0] || a[1] < b[1] || a[2] < b[2] ? -1 : J(a) === J(b) ? 0 : 1)],
  ['version-triple-patch', [P(I, I, I), P(I, I, I)], [], (a, b) => Math.sign(a[0] - b[0] || a[1] - b[1] || a[2] - b[2]), (a, b) => Math.sign(a[0] - b[0] || a[1] - b[1])],
];
