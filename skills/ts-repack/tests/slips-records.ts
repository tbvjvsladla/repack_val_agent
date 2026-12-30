// Slips of a port, as in `slips.ts`: lists of records, two records, rows.
import type { Slip } from './slips.ts';

type T = Record<string, unknown>;
const S: T = { kind: 'string' }, I: T = { kind: 'int' }, F: T = { kind: 'float' }, B: T = { kind: 'bool' };
const L = (items: T): T => ({ kind: 'list', items });
const R = (fields: Record<string, T>): T => ({ kind: 'record', fields: Object.entries(fields).map(([name, type]) => ({ name, type })) });
const P = (...items: T[]): T => ({ kind: 'tuple', items });
const D = (values: T): T => ({ kind: 'dict', keys: S, values, ordered: true });
const cp = (s: string): string[] => Array.from(s);
const cmp = (a: string, b: string): number => { const x = cp(a), y = cp(b); for (let i = 0; i < x.length && i < y.length; i++) { const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!; if (d !== 0) return Math.sign(d); } return Math.sign(x.length - y.length); };
const PERSON = R({ first: S, last: S, city: S, age: I });
const unit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const SLIPS: Slip[] = [
  ['people-sort-utf16', [L(PERSON)], [], (xs) => xs.toSorted((a: any, b: any) => cmp(a.last, b.last)), (xs) => xs.toSorted((a: any, b: any) => unit(a.last, b.last))],
  ['people-sort-locale', [L(PERSON)], [], (xs) => xs.toSorted((a: any, b: any) => cmp(a.last, b.last)), (xs) => xs.toSorted((a: any, b: any) => a.last.localeCompare(b.last))],
  ['people-sort-second-key', [L(PERSON)], [], (xs) => xs.toSorted((a: any, b: any) => cmp(a.last, b.last) || cmp(a.first, b.first)), (xs) => xs.toSorted((a: any, b: any) => cmp(a.last, b.last))],
  ['people-sort-age-desc-stable', [L(PERSON)], [], (xs) => xs.toSorted((a: any, b: any) => b.age - a.age), (xs) => xs.toSorted((a: any, b: any) => a.age - b.age).reverse()],
  ['people-group-case', [L(PERSON)], [], (xs) => new Set(xs.map((x: any) => x.city)).size, (xs) => new Set(xs.map((x: any) => x.city.toLowerCase())).size],
  ['people-group-object', [L(PERSON)], [], (xs) => { const m = new Map(); for (const x of xs) m.set(x.city, (m.get(x.city) ?? 0) + 1); return [...m]; }, (xs) => { const m: any = {}; for (const x of xs) m[x.city] = (m[x.city] ?? 0) + 1; return Object.entries(m); }],
  ['people-same-name', [PERSON, PERSON], [], (a, b) => a.first === b.first && a.last === b.last, (a, b) => a.first + a.last === b.first + b.last],
  ['people-same-name-half', [PERSON, PERSON], [], (a, b) => a.first === b.first && a.last === b.last && a.city === b.city, (a, b) => a.first === b.first && a.last === b.last],
  ['people-less', [PERSON, PERSON], [], (a, b) => (cmp(a.last, b.last) || cmp(a.first, b.first) || a.age - b.age) < 0, (a, b) => (unit(a.last, b.last) || unit(a.first, b.first) || a.age - b.age) < 0],
  ['people-changed-fields', [PERSON, PERSON], [], (a, b) => ['first', 'last', 'city', 'age'].filter((k) => a[k] !== b[k]), (a, b) => ['first', 'last', 'city', 'age'].filter((k) => String(a[k]).trim() !== String(b[k]).trim())],
  ['people-search', [L(PERSON), S], [], (xs, q) => xs.filter((x: any) => x.first.includes(q) || x.last.includes(q)).length, (xs, q) => xs.filter((x: any) => `${x.first} ${x.last}`.includes(q)).length],
  ['people-search-case', [L(PERSON), S], [], (xs, q) => xs.filter((x: any) => x.city === q).length, (xs, q) => xs.filter((x: any) => x.city.toLowerCase() === q.toLowerCase()).length],
  ['people-dedupe-key', [L(PERSON)], ['|'], (xs) => new Set(xs.map((x: any) => JSON.stringify([x.first, x.last]))).size, (xs) => new Set(xs.map((x: any) => `${x.first}|${x.last}`)).size],
  ['rows-sort-text-number', [L(P(S, I))], [], (xs) => xs.toSorted((a: any, b: any) => cmp(a[0], b[0]) || a[1] - b[1]), (xs) => xs.toSorted((a: any, b: any) => cmp(a[0], b[0]) || (String(a[1]) < String(b[1]) ? -1 : 1))],
  ['rows-sort-utf16', [L(P(S, I))], [], (xs) => xs.toSorted((a: any, b: any) => cmp(a[0], b[0])), (xs) => xs.toSorted((a: any, b: any) => unit(a[0], b[0]))],
  ['rows-merge-adjacent', [L(P(S, I))], [], (xs) => { const o: any[] = []; for (const [k, n] of xs) if (o.length && o.at(-1)[0] === k) o.at(-1)[1] += n; else o.push([k, n]); return o; }, (xs) => { const m = new Map(); for (const [k, n] of xs) m.set(k, (m.get(k) ?? 0) + n); return [...m]; }],
  ['rows-float-total', [L(R({ price: F, count: I }))], [], (xs) => xs.reduce((t: number, x: any) => t + x.price * x.count, 0), (xs) => xs.reduce((t: number, x: any) => t + Math.round(x.price * 100) * x.count, 0) / 100],
  ['spans-overlap-rows', [L(R({ start: I, end: I }))], [], (xs) => xs.some((a: any, i: number) => xs.some((b: any, j: number) => i < j && a.start < b.end && b.start < a.end)), (xs) => xs.some((a: any, i: number) => xs.some((b: any, j: number) => i < j && a.start <= b.end && b.start <= a.end))],
  ['flags-filter', [L(R({ name: S, active: B })), B], [], (xs, b) => xs.filter((x: any) => x.active === b).map((x: any) => x.name), (xs, b) => xs.filter((x: any) => x.active || !b).map((x: any) => x.name)],
  ['config-merge', [R({ host: S, port: I, tags: L(S) }), R({ host: S, port: I, tags: L(S) })], [], (a, b) => ({ host: b.host || a.host, port: b.port || a.port, tags: [...a.tags, ...b.tags.filter((t: string) => !a.tags.includes(t))] }), (a, b) => ({ host: b.host || a.host, port: b.port || a.port, tags: [...new Set([...a.tags, ...b.tags])] })],
  ['index-by-key', [L(PERSON)], [], (xs) => { const m = new Map(); for (const x of xs) m.set(x.last, x.age); return [...m]; }, (xs) => { const m = new Map(); for (const x of xs) if (!m.has(x.last)) m.set(x.last, x.age); return [...m]; }],
  ['nested-dict-lists', [D(L(S)), S], [], (d, s) => [...d].filter(([, v]: any) => v.includes(s)).map(([k]: any) => k), (d, s) => [...d].filter(([, v]: any) => v.join(',').includes(s)).map(([k]: any) => k)],
  ['two-lists-of-records', [L(PERSON), L(PERSON)], [], (a, b) => a.filter((x: any) => !b.some((y: any) => y.last === x.last)).length, (a, b) => Math.max(0, a.length - b.length)],
  ['full-name-join', [S, S, S], [' ', ''], (a, b, c) => [a, b, c].filter((x) => x !== '').join(' '), (a, b, c) => `${a} ${b} ${c}`.trim().replaceAll('  ', ' ')],
];
