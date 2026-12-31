// `record <unit-dir>`: runs the original on user and generated inputs and writes what it did
// (references/engine.md sections 3.3, 7.5 and 12).
import { randomInt } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { generateInputs, inputKey } from '../inputs.ts';
import type { AnalyzedFunction, Call } from '../lang/types.ts';
import { conforms } from '../shapes.ts';
import { analyzeOriginal, asPrecondition, changedState, computedOf, constantsOf, effectAdvice, effectLines, endedOwnProcess, hitLimit, instability, isNotText, leftState, mayDiscardText, NOT_TEXT_ADVICE, NOT_TEXT_CHOICES, sharedStateOf, undeclaredDefaults, unkeptProperties, untriedBounds } from '../original.ts';
import { runOriginal } from '../original.ts';
import { missingTypes, parseCase, SchemaError, type Case, type CaseOrigin, type Encoded } from '../schema.ts';
import type { TypeDecl, Unit } from '../schema.ts';
import { checkArguments, jsonLines, loadUnit, PreconditionError, requireModulePackage } from '../unit.ts';
import { publishRecord, saveCases, saveDiscards, saveNotRun, snapshotSource, type Discard } from '../unit.ts';
import { command, count, onlyArgument } from './shared.ts';

const USAGE = 'record <unit-dir> [--seed <n>] [--count <n>] [--inputs <file>] [--only-inputs]';
export const DEFAULT_COUNT = 100;

interface Input {
  target: string;
  args: Encoded[];
  origin: CaseOrigin;
}

function arms(decl: TypeDecl): TypeDecl[] {
  return decl.kind === 'union' ? decl.anyOf.flatMap(arms) : [decl];
}

/** The tags an encoded value adds when its integers are written as `$float`. */
const tagged = (value: Encoded): number => JSON.stringify(value).split('"$float"').length - 1;

/**
 * Writes integers without a tag in `float` positions as `$float` (engine.md 2.3 and 3.3). In a union, the
 * arm is one that the value then is of; among several, one that asks for the fewest such changes.
 */
function floated(value: Encoded, decl: TypeDecl): Encoded {
  const choices = arms(decl);
  if (choices.length > 1) {
    const fitting = choices
      .map((arm) => ({ arm, written: floated(value, arm) }))
      .filter(({ arm, written }) => conforms(written, arm))
      .sort((left, right) => tagged(left.written) - tagged(right.written));
    return fitting[0]?.written ?? value;
  }
  if (typeof value === 'number') {
    const real = choices[0]?.kind === 'float';
    return real && Number.isInteger(value) ? { $float: Object.is(value, -0) ? '-0' : String(value) } : value;
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const arm = <K extends TypeDecl['kind']>(kind: K): Extract<TypeDecl, { kind: K }> | undefined =>
    choices.find((choice): choice is Extract<TypeDecl, { kind: K }> => choice.kind === kind);
  const items = (list: Encoded[], tag: 'list' | 'tuple'): Encoded[] => {
    const tuple = arm('tuple');
    if (tag === 'tuple' && tuple !== undefined) {
      return list.map((item, index) => floated(item, tuple.items[index] ?? { kind: 'null' }));
    }
    const each = arm('list')?.items;
    return each === undefined ? list : list.map((item) => floated(item, each));
  };
  if (Array.isArray(value)) {
    return items(value, 'list');
  }
  if ('$tuple' in value) {
    return { $tuple: items(value.$tuple, 'tuple') };
  }
  if ('$object' in value) {
    const fields = arm('record')?.fields;
    const values = arm('object')?.values;
    return {
      $object: value.$object.map(([name, item]) => {
        const type = fields?.find((field) => field.name === name)?.type ?? values;
        return [name, type === undefined ? item : floated(item, type)];
      }),
    };
  }
  if ('$dict' in value) {
    const dict = arm('dict');
    return dict === undefined
      ? value
      : { $dict: value.$dict.map(([key, item]) => [floated(key, dict.keys), floated(item, dict.values)]) };
  }
  if ('$set' in value) {
    const each = arm('set')?.items;
    return each === undefined ? value : { $set: value.$set.map((item) => floated(item, each)) };
  }
  return value;
}

function userInputs(path: string, unit: Unit): Input[] {
  return jsonLines(path).map(({ value, where }) => {
    const { target, args, ...rest } = (value ?? {}) as Record<string, unknown>;
    if (typeof target !== 'string' || !Array.isArray(args) || Object.keys(rest).length > 0) {
      throw new SchemaError(`${where}: expected {"target": string, "args": [...]}`);
    }
    // The case parser validates the encoded values.
    const probe = { id: `${target}-0000`, target, args, origin: 'user', expect: { ok: true, value: null } };
    const parsed = parseCase(probe).args;
    checkArguments(unit, target, parsed, where);
    const params = unit.targets.find((entry) => entry.name === target)?.params ?? [];
    const written = parsed.map((arg, index) => {
      const type = params[index]?.type;
      return type === null || type === undefined ? arg : floated(arg, type);
    });
    return { target, args: written, origin: 'user' as const };
  });
}

async function generatedInputs(
  unit: Unit,
  analyzed: AnalyzedFunction[],
  seed: number,
  wanted: number,
  given: Input[],
): Promise<Input[]> {
  const exclude = new Set(given.map((input) => inputKey(input.target, input.args)));
  return asPrecondition(async () =>
    unit.targets.flatMap((target) => {
      const examples = given.filter((input) => input.target === target.name).map(({ args }) => args);
      const options = { seed, count: wanted, constants: constantsOf(analyzed, target), computed: computedOf(analyzed, target), exclude, examples };
      return generateInputs(target, options).map((input) => ({ target: target.name, ...input }));
    }),
  );
}

/** Records the unit and returns what keeps it from being portable, one line per problem. */
async function record(dir: string, unit: Unit, inputs: Input[]): Promise<{ problems: string[]; written: number }> {
  return publishRecord(dir, (into) => recordInto(dir, into, unit, inputs));
}

async function recordInto(
  dir: string,
  into: string,
  unit: Unit,
  inputs: Input[],
): Promise<{ problems: string[]; written: number }> {
  snapshotSource(dir, unit, into);
  const calls = inputs.map(({ target, args }, index): Call => ({ id: `${index}`, target, args }));
  const original = await runOriginal(dir, unit, calls, false);
  const problems = effectLines(original.effects).map(({ text }) => `effect: ${text}`);
  if (!original.executed) {
    // There is nothing the original did; publishing without cases also removes the earlier ones.
    problems.push('the original was not run, so no case is recorded', ...effectAdvice(unit, original.effects));
    saveNotRun(into, effectAdvice(unit, original.effects));
    return { problems, written: 0 };
  }
  const discards = new Map(
    unit.targets.map(({ name }): [string, Discard] => [name, { name, generated: 0, discarded: 0, example: null }]),
  );
  const numbers = new Map<string, number>();
  const cases: Case[] = [];
  for (const [index, { target: name, args, origin }] of inputs.entries()) {
    const target = unit.targets.find((entry) => entry.name === name);
    const observed = original.observed.get(`${index}`);
    const tally = discards.get(name);
    if (target === undefined || observed === undefined || tally === undefined) {
      throw new Error(`no result for input ${index} of ${name}`);
    }
    const limited = hitLimit(observed);
    const ended = endedOwnProcess(observed);
    if (origin !== 'user') {
      tally.generated += 1;
      // A run that did not make the call says nothing against the run in which it ended the process.
      if (limited && !(ended !== undefined && (observed.first.skipped || observed.second.skipped))) {
        tally.discarded += 1;
        tally.example ??= args;
        continue;
      }
      if (isNotText(unit, observed)) {
        tally.unrepresentable = (tally.unrepresentable ?? 0) + 1;
        tally.example ??= args;
        continue;
      }
    }
    const number = (numbers.get(name) ?? 0) + 1;
    numbers.set(name, number);
    const id = `${name}-${String(number).padStart(4, '0')}`;
    cases.push({ id, target: name, args, origin, expect: observed.first });
    if (limited) {
      problems.push(`${id}: the original hit a resource limit on the input ${JSON.stringify(args)}`);
    }
    if (ended !== undefined) {
      problems.push(`${id}: the original ended its process on the input ${JSON.stringify(args)}: ${ended}`);
    }
    const unsupported = observed.first.unsupported ?? observed.second.unsupported;
    if (isNotText(unit, observed)) {
      problems.push(`${id}: on the input ${JSON.stringify(args)} ${NOT_TEXT_ADVICE}`);
    } else if (unsupported !== undefined) {
      problems.push(`${id}: unsupported ${unsupported}; fix the declared type in unit.json, or leave this target out of the unit`);
    }
    const differences = instability(unit, target, observed);
    if (differences.length > 0) {
      problems.push(`${id}: two runs differ at ${differences.map(({ path }) => path).join(', ')}`);
    }
  }
  for (const { name, generated, discarded, unrepresentable = 0, example } of discards.values()) {
    const lost = discarded + unrepresentable;
    if (lost > 0) {
      const why = unrepresentable > 0 ? ` (${unrepresentable} gave a Go string that is not valid UTF-8)` : '';
      const line = `${name}: discarded ${lost} of ${generated} generated inputs${why}, for example ${JSON.stringify(example)}`;
      process.stdout.write(`${line}\n`);
      if (unrepresentable > 0 && !mayDiscardText(unit, name)) {
        process.stdout.write(`${name}: gate will fail: ${NOT_TEXT_CHOICES}\n`);
      }
      if (lost * 2 > generated) {
        const advice = unrepresentable > 0 ? NOT_TEXT_ADVICE : 'declare "min" and "max" for its int types in unit.json';
        problems.push(`${line}; ${advice}`);
      }
    }
  }
  if (original.unguarded !== undefined) {
    process.stdout.write(`${original.unguarded}\n`);
  }
  // Said, and no problem: only `enable` cannot work with it.
  for (const { name } of unit.targets) {
    const expected = cases.filter((entry) => entry.target === name).map((entry) => entry.expect);
    for (const line of unkeptProperties(name, expected)) {
      process.stdout.write(`${line}\n`);
    }
  }
  const state = await sharedStateOf(dir, unit);
  for (const { line } of [...changedState(unit, state), ...leftState(state)]) {
    process.stdout.write(`${line}\n`);
  }
  saveCases(into, cases);
  saveDiscards(into, [...discards.values()]);
  return { problems, written: cases.length };
}

export async function run(argv: string[]): Promise<number> {
  return command(async () => {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        seed: { type: 'string' },
        count: { type: 'string' },
        inputs: { type: 'string' },
        'only-inputs': { type: 'boolean' },
      },
    });
    const dir = onlyArgument(positionals, USAGE);
    const seed = count(values.seed, 'seed', undefined) ?? randomInt(1, 2 ** 31);
    const wanted = count(values.count, 'count', DEFAULT_COUNT);
    const onlyInputs = values['only-inputs'] === true;
    if (onlyInputs && values.inputs === undefined) {
      throw new PreconditionError('--only-inputs needs --inputs <file>');
    }
    requireModulePackage(dir);
    const unit = loadUnit(dir);
    // The last verdict must not outlive a record that stops half way; `enable` must not rest on it.
    rmSync(join(dir, 'gate.json'), { force: true });
    const missing = missingTypes(unit);
    if (missing.length > 0) {
      throw new PreconditionError(`fill in these types in unit.json first:\n  ${missing.join('\n  ')}`);
    }
    const given = values.inputs === undefined ? [] : userInputs(values.inputs, unit);
    const analyzed = await analyzeOriginal(dir, unit);
    const generated = onlyInputs ? [] : await generatedInputs(unit, analyzed, seed, wanted, given);
    const { problems, written } = await record(dir, unit, [...given, ...generated]);
    process.stdout.write(`recorded ${written} cases with seed ${seed}\n`);
    // Said, and no problem: the record is what was asked for.
    for (const untried of unit.targets.flatMap((target) => [...undeclaredDefaults(analyzed, target), ...untriedBounds(analyzed, target)])) {
      process.stdout.write(`${untried}\n`);
    }
    for (const problem of problems) {
      process.stdout.write(`${problem}\n`);
    }
    return problems.length === 0 ? 0 : 1;
  });
}
