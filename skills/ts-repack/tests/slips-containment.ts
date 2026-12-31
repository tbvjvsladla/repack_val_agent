// Slips of a port, as in `slips.ts`: a value among others, texts that repeat, events and settings.
import type { Slip } from './slips.ts';

type T = Record<string, unknown>;
const S: T = { kind: 'string' }, I: T = { kind: 'int' }, F: T = { kind: 'float' }, B: T = { kind: 'bool' }, Y: T = { kind: 'bytes' };
const L = (items: T): T => ({ kind: 'list', items });
const Z = (items: T): T => ({ kind: 'set', items });
const R = (fields: Record<string, T>): T => ({ kind: 'record', fields: Object.entries(fields).map(([name, type]) => ({ name, type })) });
const P = (...items: T[]): T => ({ kind: 'tuple', items });
const D = (values: T): T => ({ kind: 'dict', keys: S, values, ordered: true });
const cp = (s: string): string[] => Array.from(s);
const cmp = (a: string, b: string): number => { const x = cp(a), y = cp(b); for (let i = 0; i < x.length && i < y.length; i++) { const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!; if (d !== 0) return Math.sign(d); } return Math.sign(x.length - y.length); };
const J = (x: unknown): string => JSON.stringify(x, (_, v) => (v instanceof Map ? [...v] : v instanceof Set ? [...v] : v));
const mod = (a: number, b: number): number => ((a % b) + b) % b;
const EVENT = R({ name: S, day: I, tags: L(S), done: B });
export const SLIPS: Slip[] = [
  ['cache-key-colon', [S, S], [':'], (a, b) => J([a, b]), (a, b) => a + b],
  ['event-equal-tags', [EVENT, EVENT], [], (a, b) => J(a) === J(b), (a, b) => a.name === b.name && a.day === b.day && a.done === b.done && a.tags.length === b.tags.length],
  ['event-equal-done', [EVENT, EVENT], [], (a, b) => J(a) === J(b), (a, b) => a.name === b.name && a.day === b.day && J(a.tags) === J(b.tags)],
  ['event-later', [EVENT, EVENT], [], (a, b) => (a.day > b.day ? a.name : b.name), (a, b) => (a.day >= b.day ? a.name : b.name)],
  ['events-by-day-name', [L(EVENT)], [], (xs) => xs.toSorted((a: any, b: any) => a.day - b.day || cmp(a.name, b.name)).map((x: any) => x.name), (xs) => xs.toSorted((a: any, b: any) => a.day - b.day).map((x: any) => x.name)],
  ['events-tag-count', [L(EVENT)], [], (xs) => new Set(xs.flatMap((x: any) => x.tags)).size, (xs) => xs.flatMap((x: any) => x.tags).length],
  ['events-first-done', [L(EVENT)], [], (xs) => xs.findIndex((x: any) => x.done), (xs) => xs.findLastIndex((x: any) => x.done)],
  ['event-has-tag', [EVENT, S], [], (e, t) => e.tags.includes(t), (e, t) => e.tags.join(' ').includes(t)],
  ['event-tag-prefix', [EVENT, S], [], (e, t) => e.tags.includes(t), (e, t) => e.tags.some((x: string) => x.startsWith(t))],
  ['point-in-box', [P(I, I), P(I, I), P(I, I)], [], (p, a, b) => a[0] <= p[0] && p[0] <= b[0] && a[1] <= p[1] && p[1] <= b[1], (p, a, b) => a[0] <= p[0] && p[0] < b[0] && a[1] <= p[1] && p[1] < b[1]],
  ['money-equal', [R({ units: I, cents: I }), R({ units: I, cents: I })], [100], (a, b) => a.units === b.units && a.cents === b.cents, (a, b) => a.units * 100 + a.cents === b.units * 100 + b.cents],
  ['route-match', [S, S], ['/'], (r, p) => r === p || (p.startsWith(r) && (r.endsWith('/') || p[r.length] === '/')), (r, p) => p.startsWith(r)],
  ['title-key-words', [S, L(S)], [' '], (s, xs) => s.split(' ').filter((w: string) => xs.includes(w)).length, (s, xs) => xs.filter((w: string) => s.split(' ').includes(w)).length],
  ['mask-middle', [S, { kind: 'int', min: 0, max: 50 }], ['*'], (s, n) => { const c = cp(s); return c.length <= n ? s : '*'.repeat(c.length - n) + c.slice(c.length - n).join(''); }, (s, n) => (s.length <= n ? s : '*'.repeat(s.length - n) + s.slice(s.length - n))],
  ['truncate-dots', [S, { kind: 'int', min: 0, max: 100 }], ['...'], (s, n) => { const c = cp(s); return c.length <= n ? s : c.slice(0, n).join('') + '...'; }, (s, n) => (cp(s).length < n ? s : cp(s).slice(0, n).join('') + '...')],
  ['parse-pairs-last', [S], [';', '='], (s) => { const m = new Map(); for (const p of s.split(';')) { const i = p.indexOf('='); if (i > 0) m.set(p.slice(0, i), p.slice(i + 1)); } return [...m]; }, (s) => { const m = new Map(); for (const p of s.split(';')) { const i = p.indexOf('='); if (i > 0 && !m.has(p.slice(0, i))) m.set(p.slice(0, i), p.slice(i + 1)); } return [...m]; }],
  ['unquote-both', [S], ['"'], (s) => (s.length > 1 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s), (s) => (s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s)],
  ['blocks-of-bytes', [Y, { kind: 'int', min: 1, max: 64 }], [], (b, n) => Math.ceil(b.length / n), (b, n) => Math.floor(b.length / n) + 1],
  ['bytes-pad', [Y, { kind: 'int', min: 1, max: 64 }], [], (b, n) => mod(-b.length, n), (b, n) => n - (b.length % n)],
  ['checksum-signed', [Y], [256], (b) => mod([...b].reduce((t, x) => t * 31 + x, 7) | 0, 256), (b) => ([...b].reduce((t, x) => t * 31 + x, 7) | 0) % 256],
  ['average-empty', [L(F)], [], (xs) => (xs.length ? xs.reduce((a: number, b: number) => a + b, 0) / xs.length : 'error'), (xs) => xs.reduce((a: number, b: number) => a + b, 0) / xs.length],
  ['max-by-abs', [L(I)], [], (xs) => xs.reduce((m: any, x: number) => (m === null || Math.abs(x) > Math.abs(m) ? x : m), null), (xs) => (xs.length ? Math.max(...xs.map(Math.abs)) : null)],
  ['nan-in-list', [L(F), F], [], (xs, x) => xs.some((y: number) => y === x), (xs, x) => xs.includes(x)],
  ['negative-zero-sign', [F, F], [], (a, b) => Object.is(a * b, -0), () => false],
  ['settings-override', [D(S), D(S), S], [], (a, b, k) => (b.has(k) ? b.get(k) : (a.get(k) ?? null)), (a, b, k) => b.get(k) || (a.get(k) ?? null)],
  ['settings-changed', [D(S), D(S)], [], (a, b) => [...b].filter(([k, v]: any) => a.get(k) !== v).length, (a, b) => [...b].filter(([k, v]: any) => a.has(k) && a.get(k) !== v).length],
  ['graph-reach', [D(L(S)), S], [], (g, s) => { const seen = new Set([s]); for (const x of seen) for (const y of g.get(x) ?? []) seen.add(y); return seen.size; }, (g, s) => 1 + new Set(g.get(s) ?? []).size],
  ['sets-order', [Z(S), Z(S)], [], (a, b) => [...a].every((x) => b.has(x)), (a, b) => a.size <= b.size],
  ['tail-lines', [S, { kind: 'int', min: 1, max: 50 }], ['\n'], (s, n) => { const x = s.split('\n'); if (x.at(-1) === '') x.pop(); return x.slice(-n); }, (s, n) => s.split('\n').slice(-n)],
  ['query-last', [S, S], ['&', '=', ''], (s, k) => new Map(s.split('&').map((p: string) => { const i = p.indexOf('='); return i < 0 ? [p, ''] : [p.slice(0, i), p.slice(i + 1)]; })).get(k) ?? '', (s, k) => { for (const p of s.split('&')) { const i = p.indexOf('='); if ((i < 0 ? p : p.slice(0, i)) === k) return i < 0 ? '' : p.slice(i + 1); } return ''; }],
];
