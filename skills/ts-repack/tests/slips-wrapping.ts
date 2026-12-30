// Slips of a port, as in `slips.ts`: a replacement made from the searched text or taken from a map.
import type { Slip } from './slips.ts';
type T = Record<string, unknown>;
const S: T = { kind: 'string' }, I: T = { kind: 'int' };
const L = (items: T): T => ({ kind: 'list', items });
const D = (values: T): T => ({ kind: 'dict', keys: S, values, ordered: true });
const R = (fields: Record<string, T>): T => ({ kind: 'record', fields: Object.entries(fields).map(([name, type]) => ({ name, type })) });
const all = (s: string, a: string, b: string): string => (a ? s.split(a).join(b) : s);
export const SLIPS: Slip[] = [
  ['highlight', [S, S], ['<b>', '</b>', ''], (s, w) => all(s, w, `<b>${w}</b>`), (s, w) => (w ? s.replaceAll(w, `<b>${w}</b>`) : s)],
  ['quote-word', [S, S], ['"'], (s, w) => all(s, w, `"${w}"`), (s, w) => (w ? s.replaceAll(w, `"${w}"`) : s)],
  ['double-word', [S, S], [], (s, w) => all(s, w, w + w), (s, w) => (w ? s.replaceAll(w, w + w) : s)],
  ['highlight-first', [S, S], ['['], (s, w) => { const i = w ? s.indexOf(w) : -1; return i < 0 ? s : `${s.slice(0, i)}[${w}]${s.slice(i + w.length)}`; }, (s, w) => (w ? s.replace(w, `[${w}]`) : s)],
  ['highlight-list', [S, L(S)], ['<b>', '</b>'], (s, xs) => xs.slice(0, 3).reduce((t: string, w: string) => all(t, w, `<b>${w}</b>`), s), (s, xs) => xs.slice(0, 3).reduce((t: string, w: string) => (w ? t.replaceAll(w, `<b>${w}</b>`) : t), s)],
  ['template-value-map', [S, D(S)], ['{', '}'], (s, d) => { for (const [k, v] of [...d].slice(0, 3) as any) s = all(s, `{${k}}`, v); return s; }, (s, d) => { for (const [k, v] of [...d].slice(0, 3) as any) s = s.replaceAll(`{${k}}`, v); return s; }],
  ['rename-map', [S, D(S)], [], (s, d) => { for (const [k, v] of [...d].slice(0, 3) as any) s = all(s, k, v); return s; }, (s, d) => { for (const [k, v] of [...d].slice(0, 3) as any) if (k) s = s.replaceAll(k, v); return s; }],
  ['upper-word', [S, S], [], (s, w) => all(s, w, w.toUpperCase()), (s, w) => (w ? s.replaceAll(w, w.toUpperCase()) : s)],
  ['record-replace', [R({ text: S, from: S, to: S })], [], (r) => all(r.text, r.from, r.to), (r) => (r.from ? r.text.replaceAll(r.from, r.to) : r.text)],
  ['wrap-prefix', [S, S, S], [], (s, w, p) => all(s, w, p + w), (s, w, p) => (w ? s.replaceAll(w, p + w) : s)],
  ['word-count-table', [L(S)], [], (xs) => { const m = new Map(); for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1); return [...m]; }, (xs) => { const m: any = {}; for (const x of xs) m[x] = (m[x] || 0) + 1; return Object.entries(m); }],
  ['find-by-regex', [S, S], [], (s, w) => s.indexOf(w), (s, w) => { try { return s.search(new RegExp(w)); } catch { return -2; } }],
  ['escape-regex-partly', [S, S], [], (s, w) => (w ? s.split(w).length : 0), (s, w) => (w ? s.split(new RegExp(w.replace(/[.*+?()|]/g, '\\$&'))).length : 0)],
];
