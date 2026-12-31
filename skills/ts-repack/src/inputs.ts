// The input generator of references/engine.md section 6.
import { SchemaError, type Case, type Encoded, type Param, type Target, type TypeDecl } from './schema.ts';
import { combinedWords, lengthsOf, lexiconOf, randomText, type Lexicon } from './alphabet.ts';
import { changed } from './mutate.ts';
import { OBJECT_NAMES } from './pairs.ts';
import { relate, relatedInputs, type Making } from './related.ts';
import { conforms, keyTypeOf, listValue, mapValue, setValue, sortByKey, unique } from './shapes.ts';
import { canonical, encode } from './values.ts';

/** One generated call: the encoded arguments and where they came from. */
export interface GeneratedInput {
  args: Encoded[];
  origin: Case['origin'];
  /** Made beyond what `count` asks for; it does not fill the count. */
  extra?: true;
}

/** What to generate. */
export interface GenerateOptions {
  seed: number;
  /**
   * How many inputs random ones fill up to; at least `RANDOM_SHARE` of it are random even when the boundary
   * and constant inputs, which are all kept, leave less room. An exhaustible target ignores it.
   */
  count: number;
  /** Number and string constants of the original. */
  constants: (string | number)[];
  /** The values of the expressions of numbers of the original. */
  computed?: readonly (string | number)[];
  /** Those the port writes and the original does not. The inputs made from them are `extra` ones. */
  portConstants?: readonly (string | number)[];
  /** The values of the expressions of numbers of the port. */
  portComputed?: readonly (string | number)[];
  /** `inputKey`s that must not be generated. */
  exclude: ReadonlySet<string>;
  /** Arguments of calls of this target to make new ones from, those a person gave first. */
  examples?: readonly Encoded[][];
}

type Random = () => number;

/** What the random values of one call draw from. */
interface Draw {
  random: Random;
  constants: (string | number)[];
  surrogates: boolean;
  lexicon: Lexicon;
  /** The scalar values of the call that is being made, per declaration, so that equal ones meet. */
  drawn: Map<string, Encoded[]>;
  /** `constantValues` of each declaration that was asked for. */
  near: Map<TypeDecl, Encoded[]>;
  /** Strings also take the character each integer constant may stand for. */
  codePoints?: true;
}

/** How many constants of the port are used; more are chosen among by the seed. */
export const MAX_PORT_CONSTANTS = 64;
/** An integer constant from this on may be the code of a character. */
const FIRST_CODE_POINT = 0x20;
/** With this many `float` parameters or fewer, every choice of `0` and `-0` for them is tried. */
const MAX_SIGNED_ZEROS = 5;
/** The largest finite domain that is generated completely. */
export const EXHAUSTIVE_LIMIT = 1024;
/** Random generation stops after this many draws in a row that gave nothing new. */
const MAX_MISSES = 1000;
/** The same for the related random inputs: a target without two texts gives none. */
const MAX_RELATED_MISSES = 100;
/** The share of `count` that is random however many boundary and constant inputs there are. */
const RANDOM_SHARE = 0.4;
const MAX_LENGTH = 20;
const LONG_LIST = 40;
const VERY_LONG_LIST = 200;
const MAX_NESTED_LENGTH = 4;
const MAX_DEPTH = 3;
/** How many boundary values two parameters declared alike share. */
const MAX_EQUAL = 12;
/** The seed of what is made of related values differs from the seed of the rest by this. */
const RELATED_STREAM = 0x5e1a7ed;
const LONG = 256;
/** Random integers are drawn as distances from zero; these end the small and the middle sizes. */
const SMALL_INTEGER = 100n;
const MIDDLE_INTEGER = 1_000_000_000n;
/** How far random `bigint` values go on an open side of their range. */
const BIGINT_REACH = 10n ** 30n;
const OMITTED: Encoded = { $omitted: true };

/** Extensions of originals whose strings can hold a lone surrogate. */
const SURROGATE_FILE = /\.(?:py|js|mjs|cjs)$/;
/**
 * Extensions of originals that take a name of every JavaScript object for ordinary text. A JavaScript
 * original that looks a text up in an object finds such a name there and gives a value of another type.
 */
const ORDINARY_NAMES_FILE = /\.(?:py|go)$/;

const INT_BOUNDARIES = [
  0,
  1,
  -1,
  2,
  3,
  7,
  10,
  100,
  -100,
  2147483647,
  -2147483648,
  Number.MAX_SAFE_INTEGER,
  -Number.MAX_SAFE_INTEGER,
];
/** Powers of two and ten where sizes and units change; each is tried with its neighbors. */
const POWERS = [2 ** 8, 2 ** 10, 2 ** 16, 2 ** 20, 2 ** 30, 2 ** 32, 2 ** 40, 2 ** 50, 1e3, 1e6, 1e9, 1e12, 1e15];
const INT_POWERS = POWERS.flatMap((power) => [power - 1, power, power + 1]);
const FLOAT_BOUNDARIES = [0, -0, 0.5, -0.5, 1, -1, 0.1, 1.5, 2.5, 1e-10, 1e10, 1e308, NaN, Infinity, -Infinity, 100];
/** Ties of rounding and the powers where sizes change. */
const FLOAT_MORE = [-1.5, -2.5, 3.5, 0.125, 1.005, 1000.5, ...POWERS];
/** The floats that compare unlike other numbers. */
const SPECIAL_FLOATS = [0, -0, NaN, Infinity, -Infinity, 1, -1];
const BIGINT_BOUNDARIES = [0n, 1n, -1n, 2n ** 53n, -(2n ** 53n), 2n ** 64n, 10n ** 30n];
const BIGINT_POWERS = [8n, 16n, 31n, 32n, 63n, 64n].flatMap((bits) => [2n ** bits - 1n, 2n ** bits]);
const STRING_BOUNDARIES = [
  '',
  ' ',
  'a',
  'A',
  'abc',
  '0',
  '-1',
  'a b',
  '\n',
  'a\r\nb',
  '\u2028',
  '\u000b',
  '\u001c',
  'é',
  'e\u0301',
  'İ',
  'ß',
  '한글',
  '😀',
  'a😀b',
  'a'.repeat(LONG),
];
const LONE_SURROGATE = '\ud800';
/** Keys whose insertion order a plain JavaScript object would not keep. */
const MIXED_KEYS = ['10', '2', 'a', '__proto__'];

/** The identity of an input: the same target name and arguments give the same text. */
export function inputKey(target: string, args: Encoded[]): string {
  return canonical([target, args]);
}

/** Whether every argument type is finite and all their combinations are few enough to generate. */
export function isExhaustible(target: Target): boolean {
  return argumentDomains(target) !== undefined;
}

/** The `inputKey` of every input of an exhaustible target, or undefined for another. */
export function domainKeys(target: Target): string[] | undefined {
  const domains = argumentDomains(target);
  return domains && product(domains).map((args) => inputKey(target.name, args));
}

/**
 * Every input the generator makes is of the declared types; one that is not is a defect of the engine.
 *
 * @throws Error when the arguments do not have the types of the parameters.
 */
export function requireConforming(target: Target, args: Encoded[]): void {
  const wrong = target.params.findIndex((param, index) => {
    const value = args[index];
    if (value === undefined) {
      return true;
    }
    return isOmitted(value) ? param.optional !== true : !conforms(value, typeOf(param));
  });
  if (wrong !== -1 || args.length !== target.params.length) {
    const where = wrong === -1 ? `${args.length} arguments` : `argument ${wrong} of ${JSON.stringify(args)}`;
    throw new Error(`engine defect: the generator made an input of ${target.name} that is not of its type: ${where}`);
  }
}

/**
 * Generates inputs for a target: every combination of a small finite domain, otherwise boundary values and
 * constants followed by random combinations. The same arguments give the same inputs in the same order.
 *
 * @throws Error when a parameter has no type or an `int` or `bigint` has an empty range.
 */
export function generateInputs(target: Target, options: GenerateOptions): GeneratedInput[] {
  const inputs: GeneratedInput[] = [];
  const seen = new Set<string>();
  function add(args: Encoded[], origin: Case['origin'], extra = false): boolean {
    requireConforming(target, args);
    const key = inputKey(target.name, args);
    if (seen.has(key) || options.exclude.has(key)) {
      return false;
    }
    seen.add(key);
    inputs.push(extra ? { args, origin, extra } : { args, origin });
    return true;
  }

  const domains = argumentDomains(target);
  if (domains !== undefined) {
    for (const args of product(domains)) {
      add(args, 'exhaustive');
    }
    return inputs;
  }

  const draw: Draw = {
    random: mulberry32(options.seed),
    constants: options.constants,
    surrogates: SURROGATE_FILE.test(target.file),
    lexicon: lexiconOf(options.constants),
    drawn: new Map(),
    near: new Map(),
  };
  const types = target.params.map(typeOf);
  const boundaries = types.map((type) => boundaryValues(type, draw));
  const rotate = rotation(boundaries);

  add(
    boundaries.map((values) => firstOf(values)),
    'boundary',
  );
  for (const [index, values] of boundaries.entries()) {
    for (const value of values) {
      add(rotate(index, value), 'boundary');
    }
  }
  // Parameters declared alike take the same value.
  const declared = types.map((type) => JSON.stringify(type));
  const twins = declared.flatMap((type, index) => (declared.indexOf(type) === index ? [] : [index]));
  for (const index of twins) {
    const first = declared.indexOf(at(declared, index));
    for (const value of at(boundaries, index).slice(0, MAX_EQUAL)) {
      add(rotate(index, value).with(first, value), 'boundary');
    }
  }
  for (const omitted of omissions(target.params)) {
    add(
      rotate(-1, null).map((value, index) => (omitted.includes(index) ? OMITTED : value)),
      'boundary',
    );
  }
  for (const [index, type] of types.entries()) {
    for (const value of constantValues(type, draw)) {
      add(rotate(index, value), 'constant');
    }
  }

  const fresh = (from: Draw = draw): Encoded[] => {
    from.drawn.clear();
    return target.params.map((param, index) =>
      param.optional && from.random() < 0.2 ? OMITTED : randomValue(at(types, index), from, 0),
    );
  };
  const examples = options.examples ?? [];
  // Related values are drawn from a stream and a rotation of their own, so that they change no other input.
  const own: Draw = { ...draw, random: mulberry32(options.seed ^ RELATED_STREAM), drawn: new Map(), near: new Map() };
  const share = Math.ceil(options.count * RANDOM_SHARE);
  const wanted = inputs.length + Math.max(options.count - inputs.length, share);
  for (let turn = 0, misses = 0; inputs.length < wanted && misses < MAX_MISSES; turn += 1) {
    // Every other random input comes from an example, when there is one.
    const args = examples.length > 0 && turn % 2 === 0 ? fromExample(examples, target.params, fresh(), draw) : fresh();
    misses = add(args, 'random') ? 0 : misses + 1;
  }
  // What follows is added to the inputs above and takes nothing from them.
  for (const args of signedZeros(types, rotate)) {
    add(args, 'boundary', true);
  }
  const names = ORDINARY_NAMES_FILE.test(target.file) ? OBJECT_NAMES : [];
  for (const args of relatedInputs(types, relatedSource(options.constants, names, rotation(boundaries), own))) {
    add(args, 'boundary', true);
  }
  // Random inputs and changed examples in which one text is made from another.
  const relatedEnd = inputs.length + Math.ceil(options.count / 4);
  for (let turn = 0, misses = 0; inputs.length < relatedEnd && misses < MAX_RELATED_MISSES; turn += 1) {
    const plain = fresh(own);
    const from = examples.length > 0 && turn % 2 === 0 ? fromExample(examples, target.params, plain, own) : plain;
    const args = relate(types, from, own.random);
    misses = args !== undefined && add(args, 'random', true) ? 0 : misses + 1;
  }
  const written = portShare(options);
  const integers = integerConstants(draw).filter((code) => code >= FIRST_CODE_POINT);
  // What follows the constants of the port: the values the sources compute without writing them.
  const derived = derivedConstants(types, options, written);
  const addAround = (from: Draw): void => {
    for (const [index, type] of types.entries()) {
      for (const value of constantValues(type, from)) {
        add(rotate(index, value), 'constant', true);
      }
    }
  };
  const addDerived = (): void => {
    if (derived.length > 0) {
      addAround({ ...draw, constants: derived, near: new Map(), codePoints: true });
    }
  };
  if (written.length === 0 && integers.length === 0) {
    addDerived();
    return inputs;
  }
  const around: Draw = { ...draw, constants: [...written, ...integers], near: new Map(), codePoints: true };
  addAround(around);
  if (written.length > 0) {
    // Random inputs that draw from the constants of both.
    const constants = [...options.constants, ...written];
    const both: Draw = { ...draw, constants, lexicon: lexiconOf(constants), drawn: new Map(), near: new Map() };
    const end = inputs.length + Math.ceil(options.count / 2);
    for (let misses = 0; inputs.length < end && misses < MAX_MISSES; ) {
      misses = add(fresh(both), 'random', true) ? 0 : misses + 1;
    }
  }
  addDerived();
  return inputs;
}

const hasInteger = (decl: TypeDecl): boolean => JSON.stringify(decl).includes('"int"') || JSON.stringify(decl).includes('"bigint"');

/**
 * The computed values of the original and of the port, and for targets with integers the two integers
 * around each constant that is not one; without what the constants already hold.
 */
function derivedConstants(
  types: TypeDecl[],
  options: GenerateOptions,
  written: (string | number)[],
): (string | number)[] {
  const port = chosen(
    (options.portComputed ?? []).filter((value) => !options.constants.includes(value) && !written.includes(value)),
    options.seed,
  );
  const computed = [...(options.computed ?? []), ...port];
  const decimals = types.some(hasInteger)
    ? [...options.constants, ...computed, ...written].filter((value) => typeof value === 'number' && !Number.isInteger(value))
    : [];
  const around = (decimals as number[]).flatMap((value) => [Math.floor(value), Math.ceil(value)]);
  const held = new Set([...options.constants, ...written]);
  return [...new Set([...computed, ...around])].filter((value) => !held.has(value));
}

/** All of a few values of the port, a choice by the seed among many. */
function chosen(values: (string | number)[], seed: number): (string | number)[] {
  if (values.length <= MAX_PORT_CONSTANTS) {
    return values;
  }
  const random = mulberry32(seed);
  const order = values.map((value) => ({ value, key: random() }));
  return order
    .toSorted((left, right) => left.key - right.key)
    .slice(0, MAX_PORT_CONSTANTS)
    .map(({ value }) => value);
}

/** How many different values of one type the related inputs choose among. */
const RELATED_POOL = 40;

/** What the related inputs are made from, drawn by `own`. */
function relatedSource(
  constants: (string | number)[],
  names: readonly string[],
  rotate: (position: number, value: Encoded) => Encoded[],
  own: Draw,
): Making {
  const pools = new Map<string, Encoded[]>();
  return {
    base: () => rotate(-1, null),
    words: [...new Set(constants.filter((constant) => typeof constant === 'string' && constant !== ''))] as string[],
    names,
    random: own.random,
    values: (decl) => {
      const key = JSON.stringify(decl);
      let pool = pools.get(key);
      if (pool === undefined) {
        own.drawn.clear();
        pool = distinctValues(decl, boundaryValues(decl, own), RELATED_POOL, own);
        pools.set(key, pool);
      }
      const order = pool.map((value) => ({ value, at: own.random() }));
      return order.toSorted((left, right) => left.at - right.at).map(({ value }) => value);
    },
  };
}

/** The constants of the port that the inputs use: all of a few, a choice by the seed among many. */
export function portShare(options: Pick<GenerateOptions, 'seed' | 'constants' | 'portConstants'>): (string | number)[] {
  const original = new Set(options.constants);
  const added = (options.portConstants ?? []).filter((constant) => !original.has(constant));
  return chosen(added, options.seed);
}

/** `0` and `-0` met in the `float` parameters: a sign that only several of them together show. */
function signedZeros(types: TypeDecl[], rotate: (position: number, value: Encoded) => Encoded[]): Encoded[][] {
  const zeros: Encoded[] = [0, -0].map((zero) => encode(zero, { kind: 'float' }));
  const floats = types.flatMap((type, index) => (zeros.every((zero) => conforms(zero, type)) ? [index] : []));
  if (floats.length < 2) {
    return [];
  }
  const groups =
    floats.length <= MAX_SIGNED_ZEROS
      ? [floats]
      : floats.flatMap((left, at) => floats.slice(at + 1).map((right) => [left, right]));
  return groups.flatMap((group) =>
    product(group.map(() => zeros)).map((signs) => {
      const args = rotate(-1, null);
      group.forEach((position, index) => (args[position] = signs[index] as Encoded));
      return args;
    }),
  );
}

/**
 * Arguments with `value` at one position and at each other position a boundary value that moves on with
 * every call, so that no position stays at the same value while another varies.
 */
function rotation(lists: Encoded[][]): (position: number, value: Encoded) => Encoded[] {
  let step = 0;
  return (position, value) => {
    step += 1;
    return lists.map((values, index) => (index === position ? value : at(values, (step + index) % values.length)));
  };
}

function isOmitted(value: Encoded): boolean {
  return typeof value === 'object' && value !== null && '$omitted' in value;
}

/** An example with one to three changes. `spare` fills what the example leaves out. */
function fromExample(
  examples: readonly Encoded[][],
  params: Param[],
  spare: Encoded[],
  draw: Draw,
): Encoded[] {
  const types = params.map(typeOf);
  const { random } = draw;
  // The square leans to the front, where the inputs a person gave are.
  const example = (): readonly Encoded[] => at(examples, Math.floor(random() * random() * examples.length));
  const character = (): string => pick(random, Array.from(randomString(draw) || 'a'));
  const change = { random, character };
  // What a person wrote need not be of the declared types; such an argument is not used.
  const usable = (value: Encoded | undefined, index: number): value is Encoded =>
    value !== undefined &&
    (isOmitted(value) ? params[index]?.optional === true : conforms(value, at(types, index)));
  const source = example();
  const args = types.map((_, index) => {
    const value = source[index];
    return usable(value, index) ? value : at(spare, index);
  });
  for (let left = 1 + below(random, 3); left > 0 && args.length > 0; left -= 1) {
    const index = below(random, args.length);
    const value = at(args, index);
    const other = example()[index];
    const donor = usable(other, index) ? other : value;
    if (isOmitted(value) || isOmitted(donor) || random() < 0.2) {
      args[index] = random() < 0.5 ? donor : at(spare, index);
    } else {
      args[index] = changed(change, at(types, index), value, donor);
    }
  }
  return args;
}

/** The generator of pseudo-random numbers in [0, 1) for a seed. */
function mulberry32(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function typeOf(param: Param): TypeDecl {
  if (param.type === null) {
    throw new SchemaError(`parameter ${param.name} has no type`);
  }
  return param.type;
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`no element ${index} among ${items.length}`);
  }
  return item;
}

function firstOf(values: Encoded[]): Encoded {
  return at(values, 0);
}

function below(random: Random, limit: number): number {
  return Math.floor(random() * limit);
}

function pick<T>(random: Random, items: readonly T[]): T {
  return at(items, below(random, items.length));
}

/** All combinations of one element of each list; the last list varies fastest. */
function product(lists: Encoded[][]): Encoded[][] {
  let rows: Encoded[][] = [[]];
  for (const values of lists) {
    rows = rows.flatMap((row) => values.map((value) => [...row, value]));
  }
  return rows;
}

/** `product`, or undefined when a list is unbounded or the combinations exceed the exhaustive limit. */
function boundedProduct(lists: (Encoded[] | undefined)[]): Encoded[][] | undefined {
  let size = 1;
  const bounded: Encoded[][] = [];
  for (const values of lists) {
    if (values === undefined) {
      return undefined;
    }
    size *= values.length;
    if (size > EXHAUSTIVE_LIMIT) {
      return undefined;
    }
    bounded.push(values);
  }
  return product(bounded);
}

function argumentDomains(target: Target): Encoded[][] | undefined {
  const domains: Encoded[][] = [];
  let size = 1;
  for (const param of target.params) {
    const values = domainOf(typeOf(param));
    if (values === undefined) {
      return undefined;
    }
    const domain = param.optional ? [...values, OMITTED] : values;
    size *= domain.length;
    if (size > EXHAUSTIVE_LIMIT) {
      return undefined;
    }
    domains.push(domain);
  }
  return domains;
}

/** Every value of a finite type, or undefined for a type that is unbounded or too large. */
function domainOf(decl: TypeDecl): Encoded[] | undefined {
  switch (decl.kind) {
    case 'bool':
      return [true, false];
    case 'null':
      return [null];
    case 'undefined':
      return [{ $undefined: true }];
    case 'literal':
      return [encode(decl.value, decl)];
    case 'int':
    case 'bigint':
      return integerDomain(decl);
    case 'union': {
      const arms = decl.anyOf.map(domainOf);
      if (!arms.every((arm) => arm !== undefined)) {
        return undefined;
      }
      const values = unique(arms.flat());
      return values.length > EXHAUSTIVE_LIMIT ? undefined : values;
    }
    case 'tuple':
      return boundedProduct(decl.items.map(domainOf))?.map((items) => ({ $tuple: items }));
    case 'record': {
      // An absent optional field is an extra choice, marked by `OMITTED`.
      const fields = decl.fields.map((field) => {
        const values = domainOf(field.type);
        return values !== undefined && field.optional ? [...values, OMITTED] : values;
      });
      return boundedProduct(fields)?.map((row) => recordOf(decl.fields, row));
    }
    case 'set':
      return setDomain(domainOf(decl.items));
    case 'dict':
      return mapDomain(decl);
    default:
      return undefined;
  }
}

/** Every subset of a finite set of elements, or undefined when there are too many. */
function setDomain(items: Encoded[] | undefined): Encoded[] | undefined {
  if (items === undefined || 2 ** items.length > EXHAUSTIVE_LIMIT) {
    return undefined;
  }
  let subsets: Encoded[][] = [[]];
  for (const item of items) {
    subsets = subsets.flatMap((subset) => [subset, [...subset, item]]);
  }
  return subsets.map(setValue);
}

/** Every map over finite keys and values, in every insertion order when the order is part of the value. */
function mapDomain(decl: TypeDecl & { kind: 'dict' }): Encoded[] | undefined {
  const keys = domainOf(decl.keys);
  const values = domainOf(decl.values);
  if (keys === undefined || values === undefined) {
    return undefined;
  }
  const maps: { entries: [Encoded, Encoded][]; next: number }[] = [{ entries: [], next: 0 }];
  // `maps` grows while it is walked: each map gives the ones with one entry more.
  for (const { entries, next } of maps) {
    const free = keys.slice(decl.ordered ? 0 : next).filter((key) => !entries.some(([used]) => used === key));
    for (const key of free) {
      for (const value of values) {
        maps.push({ entries: [...entries, [key, value]], next: keys.indexOf(key) + 1 });
      }
      if (maps.length > EXHAUSTIVE_LIMIT) {
        return undefined;
      }
    }
  }
  return maps.map(({ entries }) => mapValue(decl, entries));
}

/** Every integer between a declared `min` and `max`, or undefined when a side is open or they are too many. */
function integerDomain(decl: TypeDecl & { kind: 'int' | 'bigint' }): Encoded[] | undefined {
  if (decl.min === undefined || decl.max === undefined) {
    return undefined;
  }
  let low: bigint;
  let high: bigint;
  if (decl.kind === 'int') {
    [low, high] = intRange(decl).map((bound) => BigInt(bound)) as [bigint, bigint];
  } else {
    [low, high] = [BigInt(decl.min), BigInt(decl.max)];
    if (low > high) {
      emptyRange(decl);
    }
  }
  if (high - low >= BigInt(EXHAUSTIVE_LIMIT)) {
    return undefined;
  }
  const values = Array.from({ length: Number(high - low) + 1 }, (_, index) => low + BigInt(index));
  return values.map((value) => (decl.kind === 'int' ? Number(value) : encode(value, { kind: 'bigint' })));
}

function recordOf(fields: { name: string }[], values: Encoded[]): Encoded {
  const entries = fields.map((field, index): [string, Encoded] => [field.name, at(values, index)]);
  return { $object: entries.filter(([, value]) => value !== OMITTED) };
}

/** The sets of parameter positions to leave out: each optional one, then two and more from the end. */
function omissions(params: Param[]): number[][] {
  const optional = params.flatMap((param, index) => (param.optional ? [index] : []));
  const single = optional.map((index) => [index]);
  const trailing = optional.slice(1).map((_, index) => optional.slice(-(index + 2)));
  return [...single, ...trailing];
}

function emptyRange(decl: TypeDecl): never {
  throw new SchemaError(`empty range: ${JSON.stringify(decl)}`);
}

function intRange(decl: TypeDecl & { kind: 'int' }): [number, number] {
  const low = Math.max(Math.ceil(decl.min ?? -Number.MAX_SAFE_INTEGER), -Number.MAX_SAFE_INTEGER);
  const high = Math.min(Math.floor(decl.max ?? Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  return low <= high ? [low, high] : emptyRange(decl);
}

function intValues(decl: TypeDecl & { kind: 'int' }, candidates: number[]): number[] {
  const [low, high] = intRange(decl);
  // A constant may be written as -0, which is not an integer of its own.
  return candidates
    .map((value) => value + 0)
    .filter((value) => Number.isSafeInteger(value) && value >= low && value <= high);
}

function bigintValues(decl: TypeDecl & { kind: 'bigint' }, candidates: bigint[]): Encoded[] {
  const min = decl.min === undefined ? undefined : BigInt(decl.min);
  const max = decl.max === undefined ? undefined : BigInt(decl.max);
  if (min !== undefined && max !== undefined && min > max) {
    emptyRange(decl);
  }
  return candidates
    .filter((value) => (min === undefined || value >= min) && (max === undefined || value <= max))
    .map((value) => encode(value, { kind: 'bigint' }));
}

function encodeStrings(values: string[], draw: Draw): Encoded[] {
  return values
    .filter((value) => draw.surrogates || value.isWellFormed())
    .map((value) => encode(value, { kind: 'string' }));
}

function encodeBytes(bytes: number[]): Encoded {
  return encode(Uint8Array.from(bytes), { kind: 'bytes' });
}

/** The boundary values of a type; the first one stands in while other positions vary. */
function boundaryValues(decl: TypeDecl, draw: Draw): Encoded[] {
  switch (decl.kind) {
    case 'bool':
    case 'null':
    case 'undefined':
    case 'literal':
      return domainOf(decl) ?? [];
    case 'int': {
      const [low, high] = intRange(decl);
      return unique(intValues(decl, [...INT_BOUNDARIES, ...INT_POWERS, low, low + 1, high - 1, high]));
    }
    case 'float':
      return unique([...FLOAT_BOUNDARIES, ...FLOAT_MORE].map((value) => encode(value, decl)));
    case 'bigint': {
      const min = decl.min === undefined ? [] : [BigInt(decl.min), BigInt(decl.min) + 1n];
      const max = decl.max === undefined ? [] : [BigInt(decl.max), BigInt(decl.max) - 1n];
      return unique(bigintValues(decl, [...BIGINT_BOUNDARIES, ...BIGINT_POWERS, ...min, ...max]));
    }
    case 'string':
      return encodeStrings([...STRING_BOUNDARIES, LONE_SURROGATE, `a${LONE_SURROGATE}b`], draw);
    case 'bytes':
      return [[], [0x00], [0xff], [0xc3, 0x28], Array.from({ length: LONG }, (_, index) => index)].map(encodeBytes);
    case 'union':
      return unique(decl.anyOf.flatMap((arm) => boundaryValues(arm, draw)));
    case 'tuple':
      return variations(decl.items.map((item) => boundaryValues(item, draw))).map((items) => ({ $tuple: items }));
    case 'record': {
      const fields = decl.fields.map((field) => {
        const values = boundaryValues(field.type, draw);
        return field.optional ? [...values, OMITTED] : values;
      });
      const rows = variations(fields);
      const bare = decl.fields.map((field, index) => (field.optional ? OMITTED : firstOf(at(fields, index))));
      return unique([...rows, bare].map((row) => recordOf(decl.fields, row)));
    }
    case 'list':
    case 'set':
    case 'object':
    case 'dict':
      return containerBoundaries(decl, draw);
    default:
      throw new Error(`unknown type: ${JSON.stringify(decl)}`);
  }
}

/** The first value of every position, then each value of each position among moving values of the others. */
function variations(lists: Encoded[][]): Encoded[][] {
  const rotate = rotation(lists);
  return [lists.map(firstOf), ...lists.flatMap((values, index) => values.map((value) => rotate(index, value)))];
}

type ContainerDecl = TypeDecl & { kind: 'list' | 'set' | 'object' | 'dict' };

/** Orders numbers by value and everything else by canonical text, largest first. */
function descending(values: Encoded[]): Encoded[] {
  return values.every((value) => typeof value === 'number')
    ? values.toSorted((left, right) => right - left)
    : sortByKey(values, (value) => value).reverse();
}

/** Up to `length` different values: the pool first, then random ones. */
function distinctValues(decl: TypeDecl, pool: Encoded[], length: number, draw: Draw): Encoded[] {
  const values = new Map(pool.slice(0, length).map((value) => [canonical(value), value]));
  for (let misses = 0; values.size < length && misses < MAX_MISSES; ) {
    const value = randomValue(decl, draw, MAX_DEPTH - 1);
    const text = canonical(value);
    if (values.has(text)) {
      misses += 1;
    } else {
      values.set(text, value);
    }
  }
  return [...values.values()];
}

/** Empty, one element, a repeated element, three descending, ten and for a list longer ones. */
function containerBoundaries(decl: ContainerDecl, draw: Draw): Encoded[] {
  const itemType = decl.kind === 'list' || decl.kind === 'set' ? decl.items : decl.values;
  const pool = boundaryValues(itemType, draw);
  const head = firstOf(pool);
  if (decl.kind === 'list') {
    return [
      [],
      [head],
      [head, head],
      descending(pool.slice(0, 3)),
      Array.from({ length: 10 }, (_, index) => at(pool, index % pool.length)),
      // Longer than the lengths at which sorts and searches change their method.
      ...[13, 33, 130].map((length) => mixed(pool, length, draw.random)),
    ].map((items) => listValue(decl, items));
  }
  if (decl.kind === 'set') {
    return unique(
      [[], [head], [head, head], pool.slice(0, 3), distinctValues(decl.items, pool, 10, draw)].map(setValue),
    );
  }

  return mapBoundaries(decl, pool, draw);
}

/** A long list of a few values only, so that they are repeated and meet in every order. */
function mixed(pool: Encoded[], length: number, random: Random): Encoded[] {
  const few = Array.from({ length: 6 }, (_, index) => (index < 3 ? at(pool, index % pool.length) : pick(random, pool)));
  return Array.from({ length }, () => pick(random, few));
}

/** The shapes of `containerBoundaries` for a map, plus the mixed insertion order of string keys. */
function mapBoundaries(decl: TypeDecl & { kind: 'object' | 'dict' }, pool: Encoded[], draw: Draw): Encoded[] {
  const keyType = keyTypeOf(decl);
  const keyPool = boundaryValues(keyType, draw).filter((key) => decl.kind === 'dict' || typeof key === 'string');
  const keys = distinctValues(keyType, keyPool, 10, draw);
  const entries = (chosen: Encoded[]): Encoded =>
    mapValue(
      decl,
      chosen.map((key, index) => [key, at(pool, index % pool.length)]),
    );
  const shapes = [
    entries([]),
    entries(keys.slice(0, 1)),
    mapValue(
      decl,
      keys.slice(0, 2).map((key) => [key, firstOf(pool)]),
    ),
    entries(descending(keys.slice(0, 3))),
    entries(keys),
  ];
  if (keyType.kind === 'string') {
    shapes.push(entries(MIXED_KEYS));
  }
  return unique(shapes);
}

function integerConstants(draw: Draw): number[] {
  return draw.constants.filter((constant) => typeof constant === 'number').filter(Number.isSafeInteger);
}

/** The integer constants for a `bigint`, which the analysis may also give as decimal strings. */
function bigintConstants(draw: Draw): bigint[] {
  const written = draw.constants.filter((constant) => typeof constant === 'string' && /^-?\d+$/.test(constant));
  return [...integerConstants(draw), ...written].map((constant) => BigInt(constant));
}

/** A string and its neighbors: one character longer or shorter at either end. */
function stringNeighbors(constant: string): string[] {
  const characters = Array.from(constant);
  return [constant, `a${constant}`, `${constant}a`, characters.slice(1).join(''), characters.slice(0, -1).join('')];
}

/** The characters an integer constant may stand for and their neighbors, first and later in a text. */
function codePointWords(draw: Draw): string[] {
  return integerConstants(draw)
    .filter((code) => code >= FIRST_CODE_POINT)
    .flatMap((code) => [code - 1, code, code + 1])
    .filter((code) => code <= 0x10ffff && (code < 0xd800 || code > 0xdfff))
    .map((code) => String.fromCodePoint(code))
    .flatMap((character) => [character, `${character}a`, `a${character}`]);
}

/** Values of a type built around the constants of the original. */
function constantValues(decl: TypeDecl, draw: Draw): Encoded[] {
  switch (decl.kind) {
    case 'int':
      return unique(
        intValues(
          decl,
          integerConstants(draw).flatMap((constant) => [constant, constant - 1, constant + 1]),
        ),
      );
    case 'float':
      return unique(
        draw.constants
          .filter((constant) => typeof constant === 'number')
          .flatMap((constant) => [constant, constant - 1, constant + 1, constant - 0.001, constant + 0.001])
          .map((value) => encode(value, decl)),
      );
    case 'bigint':
      return unique(
        bigintValues(
          decl,
          bigintConstants(draw).flatMap((value) => [value, value - 1n, value + 1n]),
        ),
      );
    case 'string':
      return unique(
        encodeStrings(
          [
            ...draw.constants.filter((constant) => typeof constant === 'string').flatMap(stringNeighbors),
            ...combinedWords(draw.constants),
            ...(draw.codePoints ? codePointWords(draw) : []),
          ],
          draw,
        ),
      );
    case 'bytes':
      return unique(combinedWords(draw.constants).map((word) => encodeBytes([...Buffer.from(word)])));
    case 'union':
      return unique(decl.anyOf.flatMap((arm) => constantValues(arm, draw)));
    case 'list': {
      const pool = boundaryValues(decl.items, draw);
      const long = lengthsOf(draw.constants).map((length) => mixed(pool, length, draw.random));
      return [...constantValues(decl.items, draw).map((item) => [item]), ...long].map((items) => listValue(decl, items));
    }
    case 'set':
      return constantValues(decl.items, draw).map((item) => setValue([item]));
    case 'tuple': {
      const base = decl.items.map((item) => firstOf(boundaryValues(item, draw)));
      return decl.items.flatMap((item, index) =>
        constantValues(item, draw).map((value) => ({ $tuple: base.with(index, value) })),
      );
    }
    case 'record': {
      const base = decl.fields.map((field) => firstOf(boundaryValues(field.type, draw)));
      return decl.fields.flatMap((field, index) =>
        constantValues(field.type, draw).map((value) => recordOf(decl.fields, base.with(index, value))),
      );
    }
    case 'object':
    case 'dict': {
      const keyType = keyTypeOf(decl);
      const key = firstOf(boundaryValues(keyType, draw));
      const value = firstOf(boundaryValues(decl.values, draw));
      return unique([
        ...constantValues(keyType, draw).map((constant) => mapValue(decl, [[constant, value]])),
        ...constantValues(decl.values, draw).map((constant) => mapValue(decl, [[key, constant]])),
      ]);
    }
    default:
      return [];
  }
}

/** A uniform integer in [0, limit]; the 8 surplus bits keep the remainder close to uniform. */
function uniformUpTo(random: Random, limit: bigint): bigint {
  let bits = 0n;
  for (let width = limit.toString(2).length + 8; width > 0; width -= 32) {
    bits = (bits << 32n) | BigInt(below(random, 2 ** 32));
  }
  return bits % (limit + 1n);
}

/** An integer in [low, high] whose bit length is uniform, so that each order of magnitude is drawn. */
function logUniform(random: Random, low: bigint, high: bigint): bigint {
  const shortest = low.toString(2).length;
  const length = BigInt(shortest + below(random, high.toString(2).length - shortest + 1));
  const least = 1n << (length - 1n);
  const most = (1n << length) - 1n;
  const from = low > least ? low : least;
  return from + uniformUpTo(random, (high < most ? high : most) - from);
}

/**
 * A random integer in [low, high], measured from zero or the bound nearest to it. A small, a middle, a large
 * distance and any distance of the whole range are equally likely, so far as the range has them.
 */
function randomInteger(random: Random, low: bigint, high: bigint): bigint {
  const near = low > 0n ? low : high < 0n ? high : 0n;
  const up = high - near;
  const down = near - low;
  const upward = down === 0n || (up !== 0n && random() < 0.5);
  const room = upward ? up : down;
  const shape = below(random, 4);
  let distance: bigint;
  if (shape === 0) {
    distance = uniformUpTo(random, room < SMALL_INTEGER ? room : SMALL_INTEGER);
  } else if (shape === 1 && room > SMALL_INTEGER) {
    distance = logUniform(random, SMALL_INTEGER + 1n, room < MIDDLE_INTEGER ? room : MIDDLE_INTEGER);
  } else if (shape === 2 && room > MIDDLE_INTEGER) {
    distance = logUniform(random, MIDDLE_INTEGER + 1n, room);
  } else {
    distance = uniformUpTo(random, room);
  }
  return upward ? near + distance : near - distance;
}

function randomInt(decl: TypeDecl & { kind: 'int' }, random: Random): number {
  const [low, high] = intRange(decl);
  return Number(randomInteger(random, BigInt(low), BigInt(high)));
}

function randomFloat(random: Random): number {
  if (random() < 0.15) {
    return pick(random, SPECIAL_FLOATS);
  }
  const sign = random() < 0.5 ? -1 : 1;
  const shape = random();
  if (shape < 0.2) {
    return sign * below(random, 1000);
  }
  return sign * (shape < 0.7 ? random() * 1000 : random() * 10 ** (below(random, 41) - 20));
}

function randomBigint(decl: TypeDecl & { kind: 'bigint' }, random: Random): bigint {
  const min = decl.min === undefined ? undefined : BigInt(decl.min);
  const max = decl.max === undefined ? undefined : BigInt(decl.max);
  // An open side reaches `BIGINT_REACH` from zero, or from the other bound when that lies beyond it.
  const low = min ?? (max !== undefined && max < 0n ? max : 0n) - BIGINT_REACH;
  const high = max ?? (min !== undefined && min > 0n ? min : 0n) + BIGINT_REACH;
  return randomInteger(random, low, high);
}

/** An integer of a few digits followed by zeros, or next to a power of two: where formats and sizes change. */
function roundInteger(random: Random): number {
  const sign = random() < 0.8 ? 1 : -1;
  if (random() < 0.3) {
    // Adding zero turns the -0 of a negated 0 into 0.
    return sign * (2 ** below(random, 53) + below(random, 3) - 1) + 0;
  }
  return sign * (1 + below(random, 1000)) * 10 ** below(random, 10);
}

function randomString(draw: Draw): string {
  const text = randomText(draw.random, draw.lexicon);
  return draw.surrogates ? text : text.toWellFormed();
}

/** A byte string: any bytes, printable ASCII, or a random text. */
function randomBytes(draw: Draw): number[] {
  const { random } = draw;
  const shape = below(random, 3);
  if (shape === 0) {
    return Array.from({ length: below(random, MAX_LENGTH + 1) }, () => below(random, 256));
  }
  if (shape === 1) {
    return Array.from({ length: below(random, MAX_LENGTH + 1) }, () => 32 + below(random, 95));
  }
  return [...Buffer.from(randomString(draw))];
}

/** Mostly short, sometimes past the sizes where a method changes; short inside another value. */
function randomLength(random: Random, depth: number): number {
  if (depth >= MAX_DEPTH) {
    return 0;
  }
  if (depth > 0) {
    return below(random, MAX_NESTED_LENGTH + 1);
  }
  const shape = random();
  if (shape < 0.4) {
    return below(random, 4);
  }
  if (shape < 0.7) {
    return 4 + below(random, 8);
  }
  return shape < 0.97 ? 12 + below(random, LONG_LIST - 11) : 129 + below(random, VERY_LONG_LIST - 128);
}

/**
 * A random value of the type. A scalar is now and then one the call already holds, and one in five reuses
 * a constant of the original where one fits.
 */
function randomValue(decl: TypeDecl, draw: Draw, depth: number): Encoded {
  const { random } = draw;
  const scalar = decl.kind === 'int' || decl.kind === 'float' || decl.kind === 'bigint' || decl.kind === 'string';
  if (!scalar) {
    return plainValue(decl, draw, depth);
  }
  const key = JSON.stringify(decl);
  const held = draw.drawn.get(key) ?? [];
  if (held.length > 0 && random() < 0.15) {
    return pick(random, held);
  }
  let constants = draw.near.get(decl);
  if (constants === undefined) {
    constants = constantValues(decl, draw);
    draw.near.set(decl, constants);
  }
  const value = constants.length > 0 && random() < 0.2 ? pick(random, constants) : plainValue(decl, draw, depth);
  draw.drawn.set(key, [...held, value]);
  return value;
}

function plainValue(decl: TypeDecl, draw: Draw, depth: number): Encoded {
  const { random } = draw;
  const items = (type: TypeDecl): Encoded[] =>
    Array.from({ length: randomLength(random, depth) }, () => randomValue(type, draw, depth + 1));
  switch (decl.kind) {
    case 'bool':
      return random() < 0.5;
    case 'null':
    case 'undefined':
    case 'literal':
      return firstOf(domainOf(decl) ?? []);
    case 'int': {
      const round = random() < 0.25 ? intValues(decl, [roundInteger(random)]) : [];
      return round[0] ?? randomInt(decl, random);
    }
    case 'float':
      return encode(randomFloat(random), decl);
    case 'bigint':
      return encode(randomBigint(decl, random), { kind: 'bigint' });
    case 'string':
      return randomString(draw);
    case 'bytes':
      return encodeBytes(randomBytes(draw));
    case 'union':
      return randomValue(pick(random, decl.anyOf), draw, depth);
    case 'tuple':
      return { $tuple: decl.items.map((type) => randomValue(type, draw, depth + 1)) };
    case 'record':
      return recordOf(
        decl.fields,
        decl.fields.map((field) =>
          field.optional && random() < 0.3 ? OMITTED : randomValue(field.type, draw, depth + 1),
        ),
      );
    case 'list': {
      const length = randomLength(random, depth);
      const element = (): Encoded => randomValue(decl.items, draw, depth + 1);
      // Half of the lists repeat a few values, so that equal and unequal elements meet.
      const few = random() < 0.5 ? Array.from({ length: Math.min(length, 2 + below(random, 3)) }, element) : [];
      return listValue(
        decl,
        Array.from({ length }, () => (few.length > 0 ? pick(random, few) : element())),
      );
    }
    case 'set':
      return setValue(items(decl.items));
    case 'object':
    case 'dict': {
      const keyType = keyTypeOf(decl);
      return mapValue(
        decl,
        items(keyType).map((key) => [key, randomValue(decl.values, draw, depth + 1)]),
      );
    }
    default:
      throw new Error(`unknown type: ${JSON.stringify(decl)}`);
  }
}
