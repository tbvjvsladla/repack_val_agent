// Slips of a port, as in `slips.ts`: two maps, records with lists, lists of records and lists.
import type { Slip } from './slips.ts';

type T = Record<string, unknown>;
const S: T = { kind: 'string' }, I: T = { kind: 'int' }, F: T = { kind: 'float' }, Y: T = { kind: 'bytes' }, B: T = { kind: 'bool' };
const L = (items: T): T => ({ kind: 'list', items });
const D = (values: T): T => ({ kind: 'dict', keys: S, values, ordered: true });
const R = (fields: Record<string, T>): T => ({ kind: 'record', fields: Object.entries(fields).map(([name, type]) => ({ name, type })) });
const J = (x: unknown): string => JSON.stringify(x, (_, v) => (v instanceof Map ? [...v] : v));
const cp = (s: string): string[] => Array.from(s);
const cmp = (a: string, b: string): number => { const x = cp(a), y = cp(b); for (let i = 0; i < x.length && i < y.length; i++) { const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!; if (d !== 0) return Math.sign(d); } return Math.sign(x.length - y.length); };
export const SLIPS: Slip[] = [
  ['dict-update-missing', [D(I), D(I)], [], (a, b) => [...a].map(([k, v]: any) => [k, b.has(k) ? b.get(k) : v]), (a, b) => [...a].map(([k, v]: any) => [k, b.get(k) || v])],
  ['dict-common-keys', [D(I), D(I)], [], (a, b) => [...a.keys()].filter((k) => b.has(k)), (a, b) => [...b.keys()].filter((k) => a.has(k))],
  ['dict-add-counts', [D(I), D(I)], [], (a, b) => { const o = new Map(a); for (const [k, v] of b) o.set(k, ((o.get(k) as number) ?? 0) + v); return [...o]; }, (a, b) => [...new Map([...a, ...b])]],
  ['dict-equal-order', [D(I), D(I)], [], (a, b) => a.size === b.size && [...a].every(([k, v]: any) => b.has(k) && b.get(k) === v), (a, b) => J(a) === J(b)],
  ['dict-diff-removed', [D(S), D(S)], [], (a, b) => [...a.keys()].filter((k) => !b.has(k) || a.get(k) !== b.get(k)), (a, b) => [...a.keys()].filter((k) => b.has(k) && a.get(k) !== b.get(k))],
  ['dict-key-list', [D(I), L(S)], [], (d, ks) => ks.map((k: string) => d.get(k) ?? 0), (d, ks) => ks.filter((k: string) => d.has(k)).map((k: string) => d.get(k))],
  ['dict-key-list-order', [D(I), L(S)], [], (d, ks) => ks.filter((k: string) => d.has(k)), (d, ks) => [...d.keys()].filter((k: string) => ks.includes(k))],
  ['dict-invert-lists', [D(S)], [], (d) => { const o = new Map<any, any[]>(); for (const [k, v] of d) o.set(v, [...(o.get(v) ?? []), k]); return [...o]; }, (d) => { const o = new Map<any, any[]>(); for (const [k, v] of d) o.set(v, [k]); return [...o]; }],
  ['record-list-max', [R({ items: L(I), limit: I })], [], (r) => r.items.filter((x: number) => x < r.limit).length, (r) => r.items.filter((x: number) => x <= r.limit).length],
  ['record-lists-equal', [R({ left: L(I), right: L(I) })], [], (r) => J(r.left) === J(r.right), (r) => J(r.left.toSorted((a: number, b: number) => a - b)) === J(r.right.toSorted((a: number, b: number) => a - b))],
  ['record-lists-prefix', [R({ left: L(S), right: L(S) })], [], (r) => r.right.length <= r.left.length && r.right.every((x: string, i: number) => x === r.left[i]), (r) => r.right.every((x: string) => r.left.includes(x))],
  ['record-bytes-find', [R({ data: Y, mark: Y })], [], (r) => Buffer.from(r.data).indexOf(Buffer.from(r.mark)), (r) => (r.mark.length ? r.data.indexOf(r.mark[0]) : 0)],
  ['tuple-floats-close', [{ kind: 'tuple', items: [F, F] }], [], ([a, b]) => a === b, ([a, b]) => a === b || Math.abs(a - b) < 1e-9],
  ['records-stable-order', [L(R({ key: S, rank: I }))], [], (xs) => xs.toSorted((a: any, b: any) => cmp(a.key, b.key)).map((x: any) => x.rank), (xs) => xs.toSorted((a: any, b: any) => cmp(a.key, b.key) || a.rank - b.rank).map((x: any) => x.rank)],
  ['records-dedupe-last', [L(R({ key: S, rank: I }))], [], (xs) => { const m = new Map(); for (const x of xs) if (!m.has(x.key)) m.set(x.key, x.rank); return [...m]; }, (xs) => [...new Map(xs.map((x: any) => [x.key, x.rank]))]],
  ['records-group-adjacent', [L(R({ key: S, rank: I }))], [], (xs) => [...Map.groupBy(xs, (x: any) => x.key).keys()], (xs) => xs.filter((x: any, i: number) => i === 0 || xs[i - 1].key !== x.key).map((x: any) => x.key)],
  ['lists-merge-sorted-dup', [L(I), L(I)], [], (a, b) => [...a, ...b].sort((x, y) => x - y), (a, b) => [...new Set([...a, ...b])].sort((x: any, y: any) => x - y)],
  ['lists-symmetric', [L(S), L(S)], [], (a, b) => [...a.filter((x: string) => !b.includes(x)), ...b.filter((x: string) => !a.includes(x))], (a, b) => a.filter((x: string) => !b.includes(x))],
  ['lists-overlap-length', [L(I), L(I)], [], (a, b) => { for (let n = Math.min(a.length, b.length); n > 0; n--) if (a.slice(-n).every((x: number, i: number) => x === b[i])) return n; return 0; }, (a, b) => { for (let n = 1; n <= Math.min(a.length, b.length); n++) if (a.slice(-n).every((x: number, i: number) => x === b[i])) return n; return 0; }],
  ['list-is-rotation', [L(I), L(I)], [], (a, b) => a.length === b.length && (a.length === 0 || a.some((_: any, i: number) => J([...a.slice(i), ...a.slice(0, i)]) === J(b))), (a, b) => J(a.toSorted((x: number, y: number) => x - y)) === J(b.toSorted((x: number, y: number) => x - y))],
  ['nested-lists-equal', [L(L(I)), L(I)], [], (xs, y) => xs.findIndex((x: any) => J(x) === J(y)), (xs, y) => xs.findIndex((x: any) => x.length === y.length)],
  ['list-lists-flatten', [L(L(I))], [], (xs) => [...new Set(xs.map(J))].length, (xs) => new Set(xs).size],
  ['window-max-list', [L(I), { kind: 'int', min: 1, max: 1000 }], [], (xs, k) => { const o = []; for (let i = 0; i + k <= xs.length; i++) o.push(Math.max(...xs.slice(i, i + k))); return o; }, (xs, k) => xs.map((_: any, i: number) => Math.max(...xs.slice(i, i + k)))],
  ['prefix-sums-zero', [L(I), I], [], (xs, t) => { let n = 0; for (let i = 0; i < xs.length; i++) { let s = 0; for (let j = i; j < xs.length; j++) { s += xs[j]; if (s === t) n++; } } return n; }, (xs, t) => { let n = 0; for (let i = 0; i < xs.length; i++) { let s = 0; for (let j = i; j < xs.length; j++) { s += xs[j]; if (s === t) { n++; break; } } } return n; }],
  ['strings-longest-common', [L(S)], [], (xs) => { if (!xs.length) return ''; const a = xs.toSorted(cmp); const x = cp(a[0]), y = cp(a.at(-1)); let i = 0; while (i < x.length && x[i] === y[i]) i++; return x.slice(0, i).join(''); }, (xs) => { if (!xs.length) return ''; const x = cp(xs[0]), y = cp(xs.at(-1)); let i = 0; while (i < x.length && x[i] === y[i]) i++; return x.slice(0, i).join(''); }],
  ['strings-contained', [L(S)], [], (xs) => xs.filter((x: string, i: number) => !xs.some((y: string, j: number) => i !== j && y !== x && y.includes(x))), (xs) => xs.filter((x: string, i: number) => !xs.some((y: string, j: number) => i !== j && y !== x && y.startsWith(x)))],
  ['lookup-default-name', [S], ['a', 'b'], (s) => (({ a: 1, b: 2 }) as any).hasOwnProperty(s) ? 1 : 0, (s) => ((({ a: 1, b: 2 }) as any)[s] === undefined ? 0 : 1)],
  ['key-value-line', [S], ['=', '#'], (s) => { const i = s.indexOf('='); return i < 0 ? null : [s.slice(0, i), s.slice(i + 1)]; }, (s) => { const p = s.split('='); return p.length < 2 ? null : [p[0], p[1]]; }],
  ['comment-strip', [S], ['#'], (s) => s.split('\n').map((l: string) => l.split('#')[0]).join('\n'), (s) => s.split('#')[0]],
  ['blank-lines', [S], ['\n'], (s) => s.split('\n').filter((l: string) => l.trim() !== '').length, (s) => s.split('\n').filter((l: string) => l !== '').length],
  ['flags-any', [L(B), B], [], (xs, b) => xs.every((x: boolean) => x === b), (xs, b) => xs.length > 0 && xs.every((x: boolean) => x === b)],
  ['text-in-bytes', [Y, S], [], (b, s) => Buffer.from(b).includes(Buffer.from(s)), (b, s) => Buffer.from(b).toString('latin1').includes(s)],
];
