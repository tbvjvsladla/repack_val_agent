// Slips of a port, as in `slips.ts`: the same slip in targets with few and many positions.
import type { Slip } from './slips.ts';

type T = Record<string, unknown>;
const S: T = { kind: 'string' }, I: T = { kind: 'int' }, Y: T = { kind: 'bytes' };
const L = (items: T): T => ({ kind: 'list', items });
const R = (fields: Record<string, T>): T => ({ kind: 'record', fields: Object.entries(fields).map(([name, type]) => ({ name, type })) });
const occ = (s: string, a: string, step: number): number => { let n = 0; if (a) for (let i = s.indexOf(a); i >= 0; i = s.indexOf(a, i + step)) n++; return n; };
const cp = (s: string): string[] => Array.from(s);
const less = (a: string, b: string): boolean => { const x = cp(a), y = cp(b); for (let i = 0; i < x.length && i < y.length; i++) { const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!; if (d !== 0) return d < 0; } return x.length < y.length; };
const wide: [string, T[]][] = [
  ['2 texts', [S, S]], ['3 texts', [S, S, S]], ['5 texts', [S, S, S, S, S]], ['8 texts', [S, S, S, S, S, S, S, S]],
  ['record of 6 texts', [S, S, R({ a: S, b: S, c: S, d: S, e: S, f: S })]], ['mixed 8', [S, S, L(S), L(S), Y, Y, I, I]],
];
export const SLIPS: Slip[] = wide.flatMap(([name, params]): Slip[] => [
  [`replace-dollar ${name}`, params, [], (s: string, a: string, b: any) => (a && typeof s === 'string' ? s.split(a).join('$&') + String(typeof b) : s), (s: string, a: string, b: any) => (a ? s.replaceAll(a, '$&') + String(typeof b) : s)],
  [`count-overlap ${name}`, params, [], (s: string, a: string) => occ(s, a, a.length), (s: string, a: string) => occ(s, a, 1)],
  [`less-utf16 ${name}`, params, [], (a: string, b: string) => less(a, b), (a: string, b: string) => a < b],
]);
