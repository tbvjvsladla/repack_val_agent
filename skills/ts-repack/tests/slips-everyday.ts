// Slips of a port, as in `slips.ts`: everyday functions on records, lists, maps and texts.
import type { Slip } from './slips.ts';
type T = Record<string, unknown>;
const S: T = { kind: 'string' }, I: T = { kind: 'int' }, F: T = { kind: 'float' }, B: T = { kind: 'bool' }, Y: T = { kind: 'bytes' }, NUL: T = { kind: 'null' };
const N = (min: number, max: number): T => ({ kind: 'int', min, max });
const L = (items: T): T => ({ kind: 'list', items });
const Z = (items: T): T => ({ kind: 'set', items });
const R = (fields: Record<string, T>): T => ({ kind: 'record', fields: Object.entries(fields).map(([name, type]) => ({ name, type })) });
const P = (...items: T[]): T => ({ kind: 'tuple', items });
const D = (values: T): T => ({ kind: 'dict', keys: S, values, ordered: true });
const DI = (values: T): T => ({ kind: 'dict', keys: I, values, ordered: true });
const U = (...anyOf: T[]): T => ({ kind: 'union', anyOf });
const cp = (s: string): string[] => Array.from(s);
const cmp = (a: string, b: string): number => { const x = cp(a), y = cp(b); for (let i = 0; i < x.length && i < y.length; i++) { const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!; if (d !== 0) return Math.sign(d); } return Math.sign(x.length - y.length); };
const J = (x: unknown): string => JSON.stringify(x, (_, v) => (v instanceof Map ? [...v] : v instanceof Set ? [...v] : v));
export const SLIPS: Slip[] = [
  ['int-key-order', [DI(S)], [], (d) => [...d.keys()], (d) => Object.keys(Object.fromEntries(d)).map(Number)],
  ['int-key-missing', [DI(S), I], [], (d, k) => d.get(k) ?? null, (d, k) => [...d.values()][k] ?? null],
  ['sorted-insert-dup', [L(I), I], [], (xs, x) => { const s = xs.toSorted((a: number, b: number) => a - b); const i = s.findIndex((y: number) => y > x); return i < 0 ? s.length : i; }, (xs, x) => { const s = xs.toSorted((a: number, b: number) => a - b); const i = s.findIndex((y: number) => y >= x); return i < 0 ? s.length : i; }],
  ['diff-lines', [S, S], ['\n'], (a, b) => { const x = a.split('\n'), y = b.split('\n'); return x.filter((l: string, i: number) => l !== y[i]).length + Math.max(0, y.length - x.length); }, (a, b) => { const x = a.split('\n'), y = b.split('\n'); return x.filter((l: string, i: number) => l !== y[i]).length; }],
  ['strip-suffix-list', [S, L(S)], [], (s, xs) => { for (const x of xs) if (x && s.endsWith(x)) return s.slice(0, -x.length); return s; }, (s, xs) => { for (const x of xs) if (x && s.endsWith(x)) s = s.slice(0, -x.length); return s; }],
  ['censor-words', [S, L(S)], ['*'], (s, xs) => { for (const x of xs) if (x) s = s.replaceAll(x, () => '*'.repeat(cp(x).length)); return s; }, (s, xs) => { for (const x of xs) if (x) s = s.replace(x, () => '*'.repeat(cp(x).length)); return s; }],
  ['alternate-merge', [S, S], [], (a, b) => { const x = cp(a), y = cp(b); let o = ''; for (let i = 0; i < Math.max(x.length, y.length); i++) o += (x[i] ?? '') + (y[i] ?? ''); return o; }, (a, b) => { const x = cp(a), y = cp(b); let o = ''; for (let i = 0; i < Math.min(x.length, y.length); i++) o += x[i]! + y[i]!; return o; }],
  ['ransom-note', [S, S], [], (a, b) => { const m = new Map<string, number>(); for (const c of cp(b)) m.set(c, (m.get(c) ?? 0) + 1); for (const c of cp(a)) { const n = m.get(c) ?? 0; if (n === 0) return false; m.set(c, n - 1); } return true; }, (a, b) => cp(a).every((c) => b.includes(c))],
  ['isomorphic', [S, S], [], (a, b) => { const x = cp(a), y = cp(b); if (x.length !== y.length) return false; const m = new Map(), r = new Map(); return x.every((c, i) => { if ((m.has(c) && m.get(c) !== y[i]) || (r.has(y[i]) && r.get(y[i]) !== c)) return false; m.set(c, y[i]); r.set(y[i], c); return true; }); }, (a, b) => { const x = cp(a), y = cp(b); if (x.length !== y.length) return false; const m = new Map(); return x.every((c, i) => { if (m.has(c) && m.get(c) !== y[i]) return false; m.set(c, y[i]); return true; }); }],
  ['seat-row', [L(P(I, S)), I], [], (xs, r) => xs.filter(([a]: any) => a === r).map(([, s]: any) => s), (xs, r) => xs.filter(([a]: any) => a >= r).map(([, s]: any) => s)],
  ['stock-remove', [D(I), S, I], [0], (d, k, n) => { const v = d.get(k); if (v === undefined || v < n) return 'error'; const o = new Map(d); if (v === n) o.delete(k); else o.set(k, v - n); return [...o]; }, (d, k, n) => { const v = d.get(k); if (v === undefined || v < n) return 'error'; const o = new Map(d); o.set(k, v - n); return [...o]; }],
  ['queue-priority-tie', [L(R({ id: S, level: I }))], [], (xs) => xs.reduce((m: any, x: any) => (m === null || x.level > m.level ? x : m), null)?.id ?? null, (xs) => xs.reduce((m: any, x: any) => (m === null || x.level >= m.level ? x : m), null)?.id ?? null],
  ['nested-record-equal', [R({ user: R({ name: S, mail: S }), role: S }), R({ user: R({ name: S, mail: S }), role: S })], [], (a, b) => J(a) === J(b), (a, b) => J(a.user) === J(b.user)],
  ['nested-record-mail', [R({ user: R({ name: S, mail: S }), role: S }), R({ user: R({ name: S, mail: S }), role: S })], [], (a, b) => J(a) === J(b), (a, b) => a.user.name === b.user.name && a.role === b.role],
  ['record-vs-tuple', [L(P(S, S, I))], [], (xs) => xs.toSorted((a: any, b: any) => cmp(a[0], b[0]) || cmp(a[1], b[1]) || a[2] - b[2]).map((x: any) => x[2]), (xs) => xs.toSorted((a: any, b: any) => cmp(a[0], b[0]) || cmp(a[1], b[1])).map((x: any) => x[2])],
  ['ids-of-both', [L(R({ id: I, name: S })), L(R({ id: I, name: S }))], [], (a, b) => a.filter((x: any) => b.some((y: any) => y.id === x.id)).length, (a, b) => a.filter((x: any) => b.some((y: any) => y.id === x.id && y.name === x.name)).length],
  ['null-in-list', [L(U(I, NUL))], [0], (xs) => xs.filter((x: any) => x !== null).length, (xs) => xs.filter((x: any) => x).length],
  ['null-first-default', [U(S, NUL), S], [], (a, b) => a ?? b, (a, b) => a || b],
  ['bool-list-all-any', [L(B)], [], (xs) => xs.every(Boolean), (xs) => xs.some(Boolean)],
  ['bytes-set-member', [L(Y), Y], [], (xs, b) => xs.some((x: any) => Buffer.compare(x, b) === 0), (xs, b) => xs.some((x: any) => x.length === b.length)],
  ['set-of-floats', [Z(F), F], [], (s, x) => s.has(x), (s, x) => [...s].some((y: any) => Math.abs(y - x) < 1e-9)],
  ['hour-minutes', [N(0, 23), N(0, 59), N(0, 23), N(0, 59)], [60], (a, b, c, d) => a * 60 + b < c * 60 + d, (a, b, c, d) => a < c || b < d],
  ['hour-minutes-equal', [N(0, 23), N(0, 59), N(0, 23), N(0, 59)], [60], (a, b, c, d) => a * 60 + b < c * 60 + d, (a, b, c, d) => a < c || (a === c && b <= d)],
  ['ranges-merge-touch', [P(I, I), P(I, I)], [], (a, b) => (a[0] <= a[1] && b[0] <= b[1] ? a[0] <= b[1] && b[0] <= a[1] : null), (a, b) => (a[0] <= a[1] && b[0] <= b[1] ? a[0] < b[1] && b[0] < a[1] : null)],
  ['host-port-last-colon', [S], [':'], (s) => { const i = s.lastIndexOf(':'); return i < 0 ? [s, null] : [s.slice(0, i), s.slice(i + 1)]; }, (s) => { const i = s.indexOf(':'); return i < 0 ? [s, null] : [s.slice(0, i), s.slice(i + 1)]; }],
  ['extension-hidden', [S], ['.'], (s) => { const i = s.lastIndexOf('.'); return i <= 0 ? '' : s.slice(i); }, (s) => { const i = s.lastIndexOf('.'); return i < 0 ? '' : s.slice(i); }],
  ['collapse-spaces', [S], [' '], (s) => s.replace(/ +/g, ' '), (s) => s.replaceAll('  ', ' ')],
];
