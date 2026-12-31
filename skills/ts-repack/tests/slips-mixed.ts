// Slips of a port, as in `slips.ts`: texts, bytes, records and collections.
import type { Slip } from './slips.ts';

type T = Record<string, unknown>;
const S: T = { kind: 'string' }, I: T = { kind: 'int' }, F: T = { kind: 'float' }, Y: T = { kind: 'bytes' };
const N = (min: number, max: number): T => ({ kind: 'int', min, max });
const L = (items: T): T => ({ kind: 'list', items });
const Z = (items: T): T => ({ kind: 'set', items });
const P = (...items: T[]): T => ({ kind: 'tuple', items });
const D = (values: T): T => ({ kind: 'dict', keys: S, values, ordered: true });
const U = (...anyOf: T[]): T => ({ kind: 'union', anyOf });
const NUL: T = { kind: 'null' };
const R = (fields: Record<string, T>): T => ({ kind: 'record', fields: Object.entries(fields).map(([name, type]) => ({ name, type })) });
const J = (x: unknown): string => JSON.stringify(x, (_, v) => (v instanceof Map ? [...v] : v instanceof Set ? [...v].sort() : v));
const cp = (s: string): string[] => Array.from(s);
const cmp = (a: string, b: string): number => { const x = cp(a), y = cp(b); for (let i = 0; i < x.length && i < y.length; i++) { const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!; if (d !== 0) return Math.sign(d); } return Math.sign(x.length - y.length); };
const mod = (a: number, b: number): number => ((a % b) + b) % b;
export const SLIPS: Slip[] = [
  ['edit-distance-swap', [S, S], [], (a, b) => { const x = cp(a), y = cp(b); let row = y.map((_, i) => i + 1); let r0 = 0; for (let i = 0; i < x.length; i++) { let d = i, left = i + 1; const next: number[] = []; for (let j = 0; j < y.length; j++) { const c = Math.min(left + 1, row[j]! + 1, d + (x[i] === y[j] ? 0 : 1)); d = row[j]!; next.push(c); left = c; } row = next; r0 = i + 1; } return y.length ? row.at(-1) : r0; }, (a, b) => { const x = cp(a), y = cp(b); let n = Math.abs(x.length - y.length); for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) n++; return n; }],
  ['hamming-length', [S, S], [], (a, b) => (cp(a).length !== cp(b).length ? 'error' : cp(a).filter((c, i) => c !== cp(b)[i]).length), (a, b) => cp(a).filter((c, i) => c !== cp(b)[i]).length],
  ['common-substring-order', [S, S], [], (a, b) => { let m = ''; for (let i = 0; i < a.length; i++) for (let j = i + 1; j <= a.length && j - i < 30; j++) if (b.includes(a.slice(i, j)) && j - i > m.length) m = a.slice(i, j); return m; }, (a, b) => { let m = ''; for (let i = 0; i < b.length; i++) for (let j = i + 1; j <= b.length && j - i < 30; j++) if (a.includes(b.slice(i, j)) && j - i > m.length) m = b.slice(i, j); return m; }],
  ['wildcard-anchored', [S, S], ['*'], (s, p) => new RegExp(`^${p.split('*').map((x: string) => x.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')).join('.*')}$`, 'su').test(s), (s, p) => new RegExp(p.split('*').map((x: string) => x.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')).join('.*'), 'su').test(s)],
  ['wildcard-dot', [S, S], ['*'], (s, p) => new RegExp(`^${p.split('*').map((x: string) => x.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')).join('.*')}$`, 'su').test(s), (s, p) => { try { return new RegExp(`^${p.replaceAll('*', '.*')}$`, 'su').test(s); } catch { return 'error'; } }],
  ['suffix-choice', [S, L(S)], [], (s, xs) => xs.find((x: string) => s.endsWith(x)) ?? null, (s, xs) => xs.toSorted((a: string, b: string) => b.length - a.length).find((x: string) => s.endsWith(x)) ?? null],
  ['words-in-text', [S, L(S)], [], (s, xs) => xs.filter((x: string) => s.includes(x)).length, (s, xs) => xs.filter((x: string) => s.split(/\s+/).includes(x)).length],
  ['join-escape', [L(S)], [',', '\\'], (xs) => xs.map((x: string) => x.replaceAll('\\', '\\\\').replaceAll(',', '\\,')).join(','), (xs) => xs.map((x: string) => x.replaceAll(',', '\\,')).join(',')],
  ['csv-quote', [L(S)], ['"', ',', '\n'], (xs) => xs.map((x: string) => (/[",\n]/.test(x) ? `"${x.replaceAll('"', '""')}"` : x)).join(','), (xs) => xs.map((x: string) => (/[",]/.test(x) ? `"${x.replaceAll('"', '""')}"` : x)).join(',')],
  ['optional-pair-equal', [U(S, NUL), U(S, NUL)], [], (a, b) => a === b, (a, b) => (a ?? '') === (b ?? '')],
  ['optional-pair-order', [U(S, NUL), U(S, NUL)], [], (a, b) => (a === null ? (b === null ? 0 : 1) : b === null ? -1 : cmp(a, b)), (a, b) => (a === null ? (b === null ? 0 : 1) : b === null ? -1 : a < b ? -1 : a > b ? 1 : 0)],
  ['bytes-split', [Y, Y], [], (a, b) => (b.length ? Buffer.from(a).toString('latin1').split(Buffer.from(b).toString('latin1')).length : 0), (a, b) => { if (!b.length) return 0; let n = 1; const x = Buffer.from(a), y = Buffer.from(b); for (let i = x.indexOf(y); i >= 0; i = x.indexOf(y, i + 1)) n++; return n; }],
  ['bytes-rotation', [Y, Y], [], (a, b) => a.length === b.length && Buffer.concat([a, a]).includes(b), (a, b) => a.length === b.length && J([...a].sort()) === J([...b].sort())],
  ['bytes-tuple-equal', [P(Y, Y)], [], ([a, b]) => Buffer.compare(a, b) === 0, ([a, b]) => b.length <= a.length && b.every((x: number, i: number) => x === a[i])],
  ['tuple-order-second', [P(I, I), P(I, I)], [], (a, b) => (a[0] !== b[0] ? a[0] < b[0] : a[1] < b[1]), (a, b) => (a[0] !== b[0] ? a[0] < b[0] : a[1] <= b[1])],
  ['tuple-order-first-only', [P(I, S), P(I, S)], [], (a, b) => (a[0] !== b[0] ? Math.sign(a[0] - b[0]) : cmp(a[1], b[1])), (a, b) => Math.sign(a[0] - b[0])],
  ['record-same-date', [R({ y: I, m: N(1, 12), d: N(1, 31) }), R({ y: I, m: N(1, 12), d: N(1, 31) })], [], (a, b) => a.y < b.y || (a.y === b.y && (a.m < b.m || (a.m === b.m && a.d < b.d))), (a, b) => a.y < b.y || (a.y === b.y && (a.m < b.m || a.d < b.d))],
  ['record-same-date-equal', [R({ y: I, m: N(1, 12), d: N(1, 31) }), R({ y: I, m: N(1, 12), d: N(1, 31) })], [], (a, b) => a.y < b.y || (a.y === b.y && (a.m < b.m || (a.m === b.m && a.d < b.d))), (a, b) => a.y < b.y || (a.y === b.y && (a.m < b.m || (a.m === b.m && a.d <= b.d)))],
  ['clock-wrap', [N(0, 23), N(0, 23)], [24], (a, b) => mod(b - a, 24), (a, b) => (b > a ? b - a : b - a + 24)],
  ['box-touch', [R({ x0: I, x1: I }), R({ x0: I, x1: I })], [], (a, b) => a.x0 < b.x1 && b.x0 < a.x1, (a, b) => a.x0 <= b.x1 && b.x0 <= a.x1],
  ['matrix-same-shape', [L(L(I)), L(L(I))], [], (a, b) => (a.length !== b.length || a.some((r: any, i: number) => r.length !== b[i].length) ? 'error' : a.map((r: any, i: number) => r.map((x: number, j: number) => x + b[i][j]))), (a, b) => (a.length !== b.length ? 'error' : a.map((r: any, i: number) => r.map((x: number, j: number) => x + (b[i][j] ?? 0))))],
  ['transpose-ragged', [L(L(I))], [], (a) => (a.length ? Array.from({ length: Math.min(...a.map((r: any) => r.length)) }, (_, j) => a.map((r: any) => r[j])) : []), (a) => (a.length ? a[0].map((_: any, j: number) => a.map((r: any) => r[j] ?? null)) : [])],
  ['sets-disjoint', [Z(S), Z(S)], [], (a, b) => ![...a].some((x) => b.has(x)), (a, b) => J(a) !== J(b)],
  ['sets-difference-size', [Z(I), Z(I)], [], (a, b) => [...a].filter((x) => !b.has(x)).length, (a, b) => Math.max(0, a.size - b.size)],
  ['dict-subset', [D(I), D(I)], [], (a, b) => [...a].every(([k, v]: any) => b.has(k) && b.get(k) === v), (a, b) => [...a.keys()].every((k: any) => b.has(k))],
  ['dict-in-record-equal', [R({ old: D(S), new: D(S) })], [], (r) => [...r.new.keys()].filter((k: any) => !r.old.has(k)), (r) => [...r.new.keys()].filter((k: any) => !r.old.get(k))],
  ['dict-lists-merge', [D(L(I)), D(L(I))], [], (a, b) => { const o = new Map(a); for (const [k, v] of b) o.set(k, [...((o.get(k) as any) ?? []), ...v]); return [...o]; }, (a, b) => [...new Map([...a, ...b])]],
  ['list-index-of-sum', [L(I), I], [], (xs, n) => { let s = 0; for (let i = 0; i < xs.length; i++) { s += xs[i]; if (s >= n) return i; } return -1; }, (xs, n) => { let s = 0; for (let i = 0; i < xs.length; i++) { s += xs[i]; if (s > n) return i; } return -1; }],
  ['list-page', [L(I), N(0, 100), N(1, 100)], [], (xs, p, n) => xs.slice(p * n, p * n + n), (xs, p, n) => xs.slice(p * n, p * n + n - 1)],
  ['list-swap-ends', [L(I), I, I], [], (xs, i, j) => (i < 0 || j < 0 || i >= xs.length || j >= xs.length ? 'error' : xs.with(i, xs[j]).with(j, xs[i])), (xs, i, j) => (i < 0 || j < 0 || i >= xs.length || j >= xs.length || i === j ? 'error' : xs.with(i, xs[j]).with(j, xs[i]))],
  ['median-even', [L(I)], [], (xs) => { const s = xs.toSorted((a: number, b: number) => a - b); const n = s.length; return n === 0 ? null : n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; }, (xs) => { const s = xs.toSorted((a: number, b: number) => a - b); return s.length === 0 ? null : s[s.length >> 1]; }],
  ['longest-run-last', [L(I)], [], (xs) => { let b = 0, n = 0; xs.forEach((x: number, i: number) => { n = i > 0 && xs[i - 1] === x ? n + 1 : 1; b = Math.max(b, n); }); return b; }, (xs) => { let b = 0, n = 0; xs.forEach((x: number, i: number) => { if (i > 0 && xs[i - 1] === x) n++; else { b = Math.max(b, n); n = 1; } }); return b; }],
  ['distinct-count-float', [L(F)], [], (xs) => new Set(xs.map((x: number) => (Number.isNaN(x) ? Symbol('nan') : x))).size, (xs) => new Set(xs.map((x: number) => x.toFixed(6))).size],
  ['float-compare-first', [R({ low: F, high: F, x: F })], [], (r) => r.low <= r.x && r.x <= r.high, (r) => r.low < r.x && r.x < r.high],
  ['name-table', [L(S)], [], (xs) => { const m = new Map<string, number>(); for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1); return [...m.values()]; }, (xs) => { const m: any = {}; for (const x of xs) m[x] = (m[x] ?? 0) + 1; return Object.values(m); }],
  ['bom-line', [S], ['\n'], (s) => s.split('\n')[0], (s) => s.replace(/^\ufeff/, '').split('\n')[0]],
];
