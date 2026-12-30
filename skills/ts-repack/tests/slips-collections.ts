// Slips of a port, as in `slips.ts`: bytes, maps, sets, lists and what Go does with them.
import type { Slip } from './slips.ts';

type T = Record<string, unknown>;
const S: T = { kind: 'string' }, I: T = { kind: 'int' }, F: T = { kind: 'float' }, Y: T = { kind: 'bytes' };
const L = (items: T): T => ({ kind: 'list', items });
const D = (values: T): T => ({ kind: 'dict', keys: S, values, ordered: true });
const Z = (items: T): T => ({ kind: 'set', items });
const cp = (s: string): string[] => Array.from(s);
const u8 = (s: string): number => Buffer.byteLength(s);
const cmp = (a: string, b: string): number => { const x = cp(a), y = cp(b); for (let i = 0; i < x.length && i < y.length; i++) { const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!; if (d !== 0) return Math.sign(d); } return Math.sign(x.length - y.length); };
const find = (a: any, b: any, from = 0): number => Buffer.from(a).indexOf(Buffer.from(b), from);
const count = (a: any, b: any, step: number): number => { let n = 0; if (b.length) for (let i = find(a, b); i >= 0; i = find(a, b, i + step)) n++; return n; };
const at = (xs: any[], ys: any[], i: number): boolean => ys.every((y, j) => y === xs[i + j]);
const subs = (xs: any[], ys: any[], step: number): number => { let n = 0; if (ys.length) for (let i = 0; i + ys.length <= xs.length;) if (at(xs, ys, i)) { n++; i += step || ys.length; } else i++; return n; };
export const SLIPS: Slip[] = [
  // bytes and bytes
  ['bytes-count-overlap', [Y, Y], [], (a, b) => count(a, b, b.length), (a, b) => count(a, b, 1)],
  ['bytes-find-last', [Y, Y], [], (a, b) => (b.length ? find(a, b) : 0), (a, b) => (b.length ? Buffer.from(a).lastIndexOf(Buffer.from(b)) : 0)],
  ['bytes-startswith', [Y, Y], [], (a, b) => at(a, [...b], 0), (a, b) => [...b].every((x: number) => a.includes(x))],
  ['bytes-endswith', [Y, Y], [], (a, b) => b.length <= a.length && at(a, [...b], a.length - b.length), (a, b) => find(a, b) >= 0],
  ['bytes-less-signed', [Y, Y], [], (a, b) => Buffer.compare(a, b), (a, b) => Buffer.compare(Buffer.from(a).map((x: number) => x ^ 128), Buffer.from(b).map((x: number) => x ^ 128))],
  ['bytes-prefix-length', [Y, Y], [], (a, b) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; }, (a, b) => { let i = 0; while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++; return i; }],
  ['bytes-decode-replace', [Y], [], (a) => { try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(a); } catch { return 'error'; } }, (a) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(a)],
  ['bytes-decode-bom', [Y], [], (a) => { try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(a); } catch { return 'error'; } }, (a) => { try { return new TextDecoder('utf-8', { fatal: true }).decode(a); } catch { return 'error'; } }],
  // dict keys and texts
  ['dict-key-case', [D(I), S], [], (d, k) => d.get(k) ?? null, (d, k) => { for (const [n, v] of d) if (n.toLowerCase() === k.toLowerCase()) return v; return null; }],
  ['dict-key-prefix', [D(I), S], [], (d, k) => [...d.keys()].filter((n: string) => n === k || n.startsWith(`${k}.`)).length, (d, k) => [...d.keys()].filter((n: string) => n.startsWith(k)).length],
  ['dict-sorted-keys', [D(I)], [], (d) => [...d.keys()].sort(cmp), (d) => [...d.keys()].sort()],
  ['dict-sorted-locale', [D(I)], [], (d) => [...d.keys()].sort(cmp), (d) => [...d.keys()].sort((a: string, b: string) => a.localeCompare(b))],
  ['dict-integer-keys', [D(I)], [], (d) => [...d.keys()], (d) => Object.keys(Object.fromEntries(d))],
  ['dict-proto-key', [D(I), S], [], (d, k) => d.has(k), (d, k) => k in Object.fromEntries(d)],
  ['dict-max-tie', [D(I)], [], (d) => { let b: any = null; for (const e of d) if (b === null || e[1] > b[1]) b = e; return b?.[0]; }, (d) => { let b: any = null; for (const e of d) if (b === null || e[1] >= b[1]) b = e; return b?.[0]; }],
  ['dict-value-chain', [D(S), S], [], (d, k) => { const seen = new Set(); while (d.has(k) && !seen.has(k)) { seen.add(k); k = d.get(k); } return k; }, (d, k) => d.get(k) ?? k],
  ['template-dict', [S, D(S)], ['{', '}'], (s, d) => { for (const [k, v] of d) s = s.replaceAll(`{${k}}`, () => v); return s; }, (s, d) => { for (const [k, v] of d) s = s.replace(`{${k}}`, () => v); return s; }],
  ['translate-dict', [S, D(S)], [], (s, d) => cp(s).map((c) => d.get(c) ?? c).join(''), (s, d) => { for (const [k, v] of d) if (cp(k).length === 1) s = s.replaceAll(k, () => v); return s; }],
  // sets
  ['set-has-prefix', [Z(S), S], [], (x, s) => x.has(s), (x, s) => [...x].some((e: any) => e.startsWith(s))],
  ['set-sorted', [Z(S)], [], (x) => [...x].sort(cmp as any), (x) => [...x].sort()],
  ['set-stop-words', [S, Z(S)], [' '], (s, x) => s.split(' ').filter((w: string) => !x.has(w)).join(' '), (s, x) => s.split(' ').filter((w: string) => !x.has(w.toLowerCase())).join(' ')],
  ['set-superset', [Z(I), Z(I)], [], (a, b) => [...b].every((e) => a.has(e)), (a, b) => a.size >= b.size && [...b].some((e) => a.has(e))],
  // lists of numbers and lists of texts
  ['sublist-count-overlap', [L(I), L(I)], [], (a, b) => subs(a, b, 0), (a, b) => subs(a, b, 1)],
  ['list-endswith', [L(I), L(I)], [], (a, b) => b.length <= a.length && at(a, b, a.length - b.length), (a, b) => b.length <= a.length && at(a, b, 0)],
  ['list-less-length', [L(I), L(I)], [], (a, b) => { for (let i = 0; i < a.length && i < b.length; i++) if (a[i] !== b[i]) return a[i] < b[i]; return a.length < b.length; }, (a, b) => { for (let i = 0; i < a.length && i < b.length; i++) if (a[i] !== b[i]) return a[i] < b[i]; return false; }],
  ['list-less-text', [L(I), L(I)], [], (a, b) => { for (let i = 0; i < a.length && i < b.length; i++) if (a[i] !== b[i]) return a[i] < b[i]; return a.length < b.length; }, (a, b) => a < b],
  ['same-items-any-order', [L(I), L(I)], [], (a, b) => String(a.toSorted((x: number, y: number) => x - y)) === String(b.toSorted((x: number, y: number) => x - y)), (a, b) => a.length === b.length && a.every((x: number) => b.includes(x))],
  ['same-items-in-order', [L(S), L(S)], [], (a, b) => JSON.stringify(a) === JSON.stringify(b), (a, b) => JSON.stringify(a.toSorted()) === JSON.stringify(b.toSorted())],
  ['list-text-in-list', [L(S), L(S)], [], (a, b) => a.filter((x: string) => b.includes(x)), (a, b) => a.filter((x: string) => b.some((y: string) => y.includes(x)))],
  ['dedupe-case', [L(S)], [], (a) => [...new Map(a.map((x: string) => [x.toLowerCase(), x] as const).toReversed()).values()].length, (a) => new Set(a).size],
  ['count-target', [L(F), F], [], (a, x) => a.filter((y: number) => y === x).length, (a, x) => a.filter((y: number) => Math.abs(y - x) < 1e-9).length],
  ['two-sum', [L(I), I], [], (a, t) => { for (let i = 0; i < a.length; i++) for (let j = i + 1; j < a.length; j++) if (a[i] + a[j] === t) return [i, j]; return null; }, (a, t) => { for (let i = 0; i < a.length; i++) for (let j = 0; j < a.length; j++) if (a[i] + a[j] === t) return [i, j]; return null; }],
  ['insert-position', [L(I), I, I], [], (a, i, x) => { const n = a.length, k = i < 0 ? Math.max(0, n + i) : Math.min(i, n); return a.toSpliced(k, 0, x); }, (a, i, x) => (i < 0 ? a.toSpliced(i === -1 ? a.length : i + 1, 0, x) : a.toSpliced(i, 0, x))],
  // what Go does with bytes, integers and texts
  ['go-index-bytes', [S, S], [], (s, a) => { const i = s.indexOf(a); return i < 0 ? -1 : u8(s.slice(0, i)); }, (s, a) => s.indexOf(a)],
  ['go-length-bytes', [S], [], (s) => u8(s), (s) => cp(s).length],
  ['go-equal-fold', [S, S], [], (a, b) => new RegExp(`^${a.replace(/[^\p{L}\p{N}]/gu, (c: string) => `\\u{${c.codePointAt(0)!.toString(16)}}`)}$`, 'iu').test(b), (a, b) => a.toUpperCase() === b.toUpperCase()],
  ['go-trim-left', [S, S], [], (s, a) => { const c = cp(s); while (c.length && cp(a).includes(c[0]!)) c.shift(); return c.join(''); }, (s, a) => (s.startsWith(a) ? s.slice(a.length) : s)],
  ['int64-wrap', [{ kind: 'bigint', min: '-9223372036854775808', max: '9223372036854775807' }, { kind: 'bigint', min: '-9223372036854775808', max: '9223372036854775807' }], [], (a, b) => BigInt.asIntN(64, a + b), (a, b) => a + b],
  ['int32-multiply', [{ kind: 'int', min: -2147483648, max: 2147483647 }, { kind: 'int', min: -2147483648, max: 2147483647 }], [], (a, b) => Math.imul(a, b), (a, b) => (a * b) | 0],
  // a list of records and a key
  ['record-find-case', [L({ kind: 'record', fields: [{ name: 'name', type: S }, { name: 'n', type: I }] }), S], [], (xs, k) => xs.find((x: any) => x.name === k)?.n ?? null, (xs, k) => xs.find((x: any) => x.name.toLowerCase() === k.toLowerCase())?.n ?? null],
  ['record-sort-two', [L({ kind: 'record', fields: [{ name: 'name', type: S }, { name: 'n', type: I }] })], [], (xs) => xs.toSorted((a: any, b: any) => a.n - b.n || cmp(a.name, b.name)), (xs) => xs.toSorted((a: any, b: any) => a.n - b.n)],
  ['interval-inside', [L({ kind: 'tuple', items: [I, I] }), I], [], (xs, x) => xs.findIndex(([a, b]: any) => a <= x && x < b), (xs, x) => xs.findIndex(([a, b]: any) => a <= x && x <= b)],
];
