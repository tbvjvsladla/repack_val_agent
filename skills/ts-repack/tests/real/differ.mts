// `node differ.mts <unit.json> <right port.ts> <changed port.ts>`: the first input on which they differ, or null.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

interface Decl {
  kind: string;
  items?: Decl | Decl[];
  anyOf?: Decl[];
  min?: number;
  max?: number;
}

const [unitFile, right, changed] = process.argv.slice(2) as [string, string, string];
const unit = JSON.parse(readFileSync(unitFile, 'utf8')) as { targets: [{ name: string; params: { type: Decl; optional?: true }[] }] };
const [{ name, params }] = unit.targets;
const load = async (file: string) => ((await import(resolve(file))) as Record<string, (...args: unknown[]) => unknown>)[name]!;
const functions = [await load(right), await load(changed)] as const;

let state = 1;
const below = (limit: number): number => {
  state = (Math.imul(state, 48271) >>> 0) % 0x7fffffff;
  return state % limit;
};
// The characters the right port writes, their neighbors, and some that text functions treat apart.
const written = Array.from(readFileSync(right, 'utf8')).flatMap((c) => [-1, 0, 1].map((d) => c.codePointAt(0)! + d));
const ALPHABET = [...new Set([...written.filter((c) => c >= 0 && c <= 0x10ffff).map((c) => String.fromCodePoint(c)), ...'aAzZ09 \t\n\r./\\?#%:;,[]!*-_=+\u00a0\u2028\u00df\u0130\u01c6\ufb01\u{1f600}'])];
const word = (): string => Array.from({ length: below(9) }, () => ALPHABET[below(ALPHABET.length)]!).join('');

function value(decl: Decl): unknown {
  switch (decl.kind) {
    case 'string':
      return word();
    case 'bytes':
      return Uint8Array.from({ length: below(12) }, () => (below(2) === 0 ? word().charCodeAt(0) % 256 || 61 : below(256)));
    case 'int':
    case 'bigint': {
      const drawn = below(3) === 0 ? below(2 ** 30) : below(3000) - 3;
      const bounded = Math.min(decl.max ?? drawn, Math.max(decl.min ?? drawn, drawn));
      return decl.kind === 'int' ? bounded : BigInt(bounded);
    }
    case 'float':
      return [0, -0, 0.5, 1, -1, NaN, Infinity, 1 / 3, (below(2001) - 1000) / 7, below(1000) / 1000][below(10)];
    case 'bool':
      return below(2) === 0;
    case 'null':
      return null;
    case 'list':
      return Array.from({ length: below(7) }, () => value(decl.items as Decl));
    case 'tuple':
      return (decl.items as Decl[]).map(value);
    case 'union':
      return value(decl.anyOf![below(decl.anyOf!.length)]!);
    default:
      throw new Error(`no search value of kind ${decl.kind}`);
  }
}
const arguments_ = (): unknown[] => params.map((param) => (param.optional && below(4) === 0 ? undefined : value(param.type)));

/** What a call shows: the result or the error, and the arguments afterwards. */
function seen(run: (...args: unknown[]) => unknown, args: unknown[]): unknown[] {
  // Only an object can be changed by the call.
  const copy = args.some((arg) => typeof arg === 'object' && arg !== null) ? structuredClone(args) : args.slice();
  try {
    return ['ok', run(...copy), copy];
  } catch (error: unknown) {
    return ['error', (error as Error).name, (error as Error).message, copy];
  }
}

function* inputs(): Generator<unknown[]> {
  if (params[0]?.type.kind === 'string') {
    // Every code point of the first plane, and every seventeenth of the others.
    for (let code = 0; code <= 0x10ffff; code += code < 0x10000 ? 1 : 17) {
      const character = String.fromCodePoint(code);
      for (const text of [`${character}a`, `a ${character}`]) {
        yield [text, ...arguments_().slice(1)];
      }
    }
  }
  for (let turn = 0; turn < 100_000; turn += 1) {
    yield arguments_();
  }
}

let found: string | null = null;
for (const args of inputs()) {
  if (!isDeepStrictEqual(seen(functions[0], args), seen(functions[1], args))) {
    found = JSON.stringify(args, (_, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v)).slice(0, 160);
    break;
  }
}
console.log(JSON.stringify(found));
