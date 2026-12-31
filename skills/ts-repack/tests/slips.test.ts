// The power of the input generator (references/engine.md sections 6 and 9): for each slip of `slips.ts`,
// the inputs that `record` and `gate` would make show the difference with almost every seed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { generateInputs, inputKey } from '../src/inputs.ts';
import type { Target, TypeDecl } from '../src/schema.ts';
import { decode } from '../src/values.ts';
import { SLIPS as COLLECTIONS } from './slips-collections.ts';
import { SLIPS as COMPOSITES } from './slips-composites.ts';
import { SLIPS as CONTAINMENT } from './slips-containment.ts';
import { SLIPS as EVERYDAY } from './slips-everyday.ts';
import { SLIPS as MIXED } from './slips-mixed.ts';
import { SLIPS as NESTED } from './slips-nested.ts';
import { SLIPS as RECORDS } from './slips-records.ts';
import { SLIPS as TEXTS } from './slips-texts.ts';
import { SLIPS as WIDE } from './slips-wide.ts';
import { SLIPS as WRAPPING } from './slips-wrapping.ts';
import { SLIPS, type Slip } from './slips.ts';

const SEEDS = 20;
const REQUIRED = 19;
/** The defaults of `record` and `gate`. */
const RECORDED = 100;
const FRESH = 200;

/** What a call gives, as text: its value or the name of what it throws. */
function outcome(call: Slip[3], args: unknown[]): string {
  try {
    return inspect(call(...structuredClone(args)), { depth: 9, maxArrayLength: null, maxStringLength: null });
  } catch (error) {
    return `error ${(error as Error).name}`;
  }
}

/** Whether the recorded inputs of one seed, or the new ones of a later run, tell the two apart. */
function shows([, params, constants, right, wrong]: Slip, seed: number): boolean {
  const target: Target = {
    name: 'f',
    file: 'm.py',
    params: params.map((type, index) => ({ name: `p${index}`, type: type as TypeDecl })),
    returns: { kind: 'int' },
  };
  const differs = ({ args }: { args: Parameters<typeof decode>[0][] }): boolean => {
    const values = args.map((arg) => decode(arg));
    return outcome(right, values) !== outcome(wrong, values);
  };
  const recorded = generateInputs(target, { seed, count: RECORDED, constants, exclude: new Set() });
  if (recorded.some(differs)) {
    return true;
  }
  const examples = recorded.map((input) => input.args);
  const exclude = new Set(examples.map((args) => inputKey(target.name, args)));
  return generateInputs(target, { seed: seed + 100_000, count: FRESH, constants, exclude, examples }).some(differs);
}

const ALL = [SLIPS, TEXTS, COLLECTIONS, NESTED, MIXED, RECORDS, COMPOSITES, CONTAINMENT, WIDE, WRAPPING, EVERYDAY].flat();

for (const slip of ALL) {
  test(`generated inputs show the slip ${slip[0]}`, () => {
    let found = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      found += shows(slip, seed) ? 1 : 0;
    }
    assert.ok(found >= REQUIRED, `shown by ${found} of ${SEEDS} seeds`);
  });
}
