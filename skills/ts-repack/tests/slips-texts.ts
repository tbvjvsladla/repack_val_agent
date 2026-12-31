// Slips of a port, as in `slips.ts`: two or three texts, more of the same.
import type { Slip } from './slips.ts';

type T = Record<string, unknown>;
const S: T = { kind: 'string' }, I: T = { kind: 'int' };
const L = (items: T): T => ({ kind: 'list', items });
const D = (values: T): T => ({ kind: 'dict', keys: S, values, ordered: true });
const cp = (s: string): string[] => Array.from(s);
const words = (s: string): string[] => s.split(/\s+/).filter(Boolean);
export const SLIPS: Slip[] = [
  ['rsplit-once', [S, S], [], (s, a) => { const i = a ? s.lastIndexOf(a) : -1; return i < 0 ? s : s.slice(0, i); }, (s, a) => (a ? s.split(a)[0] : s)],
  ['split-by-pattern', [S, S], [], (s, a) => (a ? s.split(a) : [s]), (s, a) => (a ? s.split(new RegExp(a)) : [s])],
  ['rfind-unit', [S, S], [], (s, a) => { const i = s.lastIndexOf(a); return i < 0 ? -1 : cp(s.slice(0, i)).length; }, (s, a) => s.lastIndexOf(a)],
  ['startswith-case', [S, S], [], (s, a) => s.startsWith(a), (s, a) => s.toLowerCase().startsWith(a.toLowerCase())],
  ['template-value', [S, S], ['{name}'], (s, v) => s.replaceAll('{name}', () => v), (s, v) => s.replaceAll('{name}', v)],
  ['template-once', [S, S], ['{name}'], (s, v) => s.replaceAll('{name}', () => v), (s, v) => s.replace('{name}', () => v)],
  ['sub-digits', [S, S], ['\\d+'], (s, v) => s.replace(/\d+/g, () => v), (s, v) => s.replace(/\d+/g, v)],
  ['common-suffix-unit', [S, S], [], (a, b) => { const x = cp(a), y = cp(b); let i = 0; while (i < x.length && i < y.length && x.at(-1 - i) === y.at(-1 - i)) i++; return i; }, (a, b) => { let i = 0; while (i < a.length && i < b.length && a.at(-1 - i) === b.at(-1 - i)) i++; return i; }],
  ['first-difference-unit', [S, S], [], (a, b) => { const x = cp(a), y = cp(b); let i = 0; while (i < x.length && i < y.length && x[i] === y[i]) i++; return i; }, (a, b) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; }],
  ['positions-overlap', [S, S], [], (s, a) => { const o = []; if (a) for (let i = s.indexOf(a); i >= 0; i = s.indexOf(a, i + 1)) o.push(i); return o; }, (s, a) => { const o = []; if (a) for (let i = s.indexOf(a); i >= 0; i = s.indexOf(a, i + a.length)) o.push(i); return o; }],
  ['delete-characters', [S, S], [], (s, a) => cp(s).filter((c) => !a.includes(c)).join(''), (s, a) => (a ? s.replaceAll(a, '') : s)],
  ['rotation-length', [S, S], [], (a, b) => a.length === b.length && (a + a).includes(b), (a, b) => (a + a).includes(b)],
  ['natural-number', [S, S], [], (a, b) => Math.sign(Number(/\d+/.exec(a)?.[0] ?? 0) - Number(/\d+/.exec(b)?.[0] ?? 0)), (a, b) => { const x = /\d+/.exec(a)?.[0] ?? '0', y = /\d+/.exec(b)?.[0] ?? '0'; return x < y ? -1 : x > y ? 1 : 0; }],
  ['version-float', [S, S], ['.'], (a, b) => { const p = (v: string) => (/^\d+\.\d+$/.test(v) ? v.split('.').map(Number) : null); const x = p(a), y = p(b); return x && y ? Math.sign(x[0]! - y[0]! || x[1]! - y[1]!) : null; }, (a, b) => { const p = (v: string) => (/^\d+\.\d+$/.test(v) ? Number(v) : null); const x = p(a), y = p(b); return x !== null && y !== null ? Math.sign(x - y) : null; }],
  ['path-join-absolute', [S, S], ['/', ''], (a, b) => (b.startsWith('/') ? b : a === '' || a.endsWith('/') ? a + b : `${a}/${b}`), (a, b) => (a === '' || a.endsWith('/') ? a + b : `${a}/${b}`)],
  ['inside-folder', [S, S], ['/'], (p, d) => p === d || p.startsWith(`${d}/`), (p, d) => p.startsWith(d)],
  ['host-suffix', [S, S], ['.'], (h, d) => h === d || h.endsWith(`.${d}`), (h, d) => h.endsWith(d)],
  ['query-key-suffix', [S, S], ['&', '='], (s, k) => { for (const p of s.split('&')) { const i = p.indexOf('='); if (i >= 0 && p.slice(0, i) === k) return p.slice(i + 1); } return null; }, (s, k) => { const i = s.indexOf(`${k}=`); return i < 0 ? null : s.slice(i + k.length + 1).split('&')[0]; }],
  ['word-count', [S, S], [], (s, w) => words(s).filter((x) => x === w).length, (s, w) => (w && !/\s/.test(w) ? s.split(w).length - 1 : 0)],
  ['quote-once', [S], ["'"], (s) => `'${s.replaceAll("'", "''")}'`, (s) => `'${s.replace("'", "''")}'`],
  ['indent-lines', [S, S], ['\n'], (s, a) => s.split('\n').map((l: string) => a + l).join('\n'), (s, a) => s.replace(/^/gm, a)],
  ['squeeze-once', [S, S], [], (s, a) => { if (a) while (s.includes(a + a)) s = s.replaceAll(a + a, () => a); return s; }, (s, a) => (a ? s.replaceAll(a + a, () => a) : s)],
  ['filter-prefix', [L(S), S], [], (xs, p) => xs.filter((x: string) => x.startsWith(p)), (xs, p) => xs.filter((x: string) => x.includes(p))],
  ['filter-case', [L(S), S], [], (xs, p) => xs.filter((x: string) => x === p), (xs, p) => xs.filter((x: string) => x.toLowerCase() === p.toLowerCase())],
  ['join-split', [L(S), S], [], (xs) => xs.length, (xs, s) => (xs.length === 0 ? 0 : s === '' ? xs.length : xs.join(s).split(s).length)],
  ['keys-prefix', [D(I), S], [], (d, p) => [...d.keys()].filter((k: string) => k.startsWith(p)).length, (d, p) => [...d.keys()].filter((k: string) => k.includes(p)).length],
  ['prefix-of-all', [L(S)], [], (xs) => { if (!xs.length) return ''; let p = xs[0]; for (const x of xs) while (!x.startsWith(p)) p = p.slice(0, -1); return p; }, (xs) => { if (!xs.length) return ''; let p = xs[0]; for (const x of xs.slice(0, 2)) while (!x.startsWith(p)) p = p.slice(0, -1); return p; }],
  ['record-query', [{ kind: 'record', fields: [{ name: 'text', type: S }, { name: 'query', type: S }] }], [], (r) => (r.query ? r.text.split(r.query).length - 1 : 0), (r) => { let n = 0; if (r.query) for (let i = r.text.indexOf(r.query); i >= 0; i = r.text.indexOf(r.query, i + 1)) n++; return n; }],
  ['pair-list-order', [L({ kind: 'tuple', items: [S, S] })], [], (xs) => xs.map(([a, b]: any) => { const x = cp(a), y = cp(b); for (let i = 0; i < x.length && i < y.length; i++) if (x[i] !== y[i]) return x[i]!.codePointAt(0)! < y[i]!.codePointAt(0)!; return x.length < y.length; }), (xs) => xs.map(([a, b]: any) => a < b)],
  ['optional-separator', [S, { kind: 'union', anyOf: [S, { kind: 'null' }] }], [], (s, a) => (a ? s.split(a).length : -1), (s, a) => { if (!a) return -1; let n = 1; for (let i = s.indexOf(a); i >= 0; i = s.indexOf(a, i + 1)) n++; return n; }],
];
