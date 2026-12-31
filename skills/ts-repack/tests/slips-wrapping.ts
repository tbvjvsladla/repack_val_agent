// Slips of a port, as in `slips.ts`: a replacement made from the searched text or taken from a map,
// and texts that another text holds between constants.
import type { Slip } from './slips.ts';
type T = Record<string, unknown>;
const S: T = { kind: 'string' }, I: T = { kind: 'int' };
const L = (items: T): T => ({ kind: 'list', items });
const D = (values: T): T => ({ kind: 'dict', keys: S, values, ordered: true });
const SET = (items: T): T => ({ kind: 'set', items });
const U = (...anyOf: T[]): T => ({ kind: 'union', anyOf });
const R = (fields: Record<string, T>): T => ({ kind: 'record', fields: Object.entries(fields).map(([name, type]) => ({ name, type })) });
const all = (s: string, a: string, b: string): string => (a ? s.split(a).join(b) : s);
const once = (s: string, a: string, b: string): string => (a ? s.replace(a, () => b) : s);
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
  // texts held by another text between constants
  ['fill-once', [S, S, S], ['{', '}'], (t, k, v) => all(t, `{${k}}`, v), (t, k, v) => once(t, `{${k}}`, v)],
  ['fill-last-order', [S, S, S], ['{', '}'], (v, k, t) => all(t, `{${k}}`, v), (v, k, t) => once(t, `{${k}}`, v)],
  ['fill-dollar', [S, S, S], ['${', '}'], (t, k, v) => all(t, '${' + k + '}', v), (t, k, v) => once(t, '${' + k + '}', v)],
  ['has-tag', [S, S], ['<', '>'], (t, k) => t.includes(`<${k}>`), (t, k) => t.includes(k)],
  ['count-tag', [S, S], ['#'], (t, k) => t.split(`#${k}`).length - 1, (t, k) => (t.includes(`#${k}`) ? 1 : 0)],
  ['param-of', [S, S], ['=', '&'], (q, k) => { let r = ''; for (const p of q.split('&')) { const i = p.indexOf('='); if ((i < 0 ? p : p.slice(0, i)) === k) r = i < 0 ? '' : p.slice(i + 1); } return r; }, (q, k) => { const i = q.indexOf(`${k}=`); return i < 0 ? '' : q.slice(i + k.length + 1).split('&')[0]; }],
  ['strip-tag', [S, S], ['<', '/>'], (t, k) => all(t, `<${k}/>`, ''), (t, k) => once(t, `<${k}/>`, '')],
  ['fill-record', [R({ template: S, key: S, value: S })], ['{', '}'], (r) => all(r.template, `{${r.key}}`, r.value), (r) => once(r.template, `{${r.key}}`, r.value)],
  ['section', [S, S], ['[', ']'], (t, k) => t.indexOf(`[${k}]`), (t, k) => t.lastIndexOf(`[${k}]`)],
  ['ends-dot', [S, S], ['.'], (h, d) => h === d || h.endsWith(`.${d}`), (h, d) => h.endsWith(d)],
  // a word that a set or the keys of a map hold, wrapped; a template filled with texts and numbers
  ['wrap-set-word', [S, SET(S)], ['[', ']'], (s, ws) => [...ws].slice(0, 3).reduce((t: string, w: string) => all(t, w, `[${w}]`), s), (s, ws) => [...ws].slice(0, 3).reduce((t: string, w: string) => (w ? t.replaceAll(w, `[${w}]`) : t), s)],
  ['wrap-map-key', [S, D(I)], ['(', ')'], (s, d) => [...d].slice(0, 3).reduce((t: string, [k, n]: any) => all(t, k, `${k}(${n})`), s), (s, d) => [...d].slice(0, 3).reduce((t: string, [k, n]: any) => (k ? t.replaceAll(k, `${k}(${n})`) : t), s)],
  ['template-mixed-value', [S, D(U(S, I))], ['{', '}'], (s, d) => [...d].slice(0, 3).reduce((t: string, [k, v]: any) => all(t, `{${k}}`, String(v)), s), (s, d) => [...d].slice(0, 3).reduce((t: string, [k, v]: any) => t.replaceAll(`{${k}}`, String(v)), s)],
];
