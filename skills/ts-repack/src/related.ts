// Inputs whose values stand in a relation to each other (references/engine.md section 6): a text holds,
// repeats or respells another, two are ordered differently by one language and another, two numbers are
// almost equal. Values chosen one by one for each position seldom meet in such a way.
import type { Encoded, TypeDecl } from './schema.ts';
import { conforms, listValue, mapValue, setValue } from './shapes.ts';
import { decode, encode } from './values.ts';

type Random = () => number;
type Pair = readonly [string, string];
/** Where a value lies in the arguments: the parameter, then tuple indexes and record field names. */
type Path = (number | string)[];

const TEXT = { kind: 'string' } as const;
const REAL = { kind: 'float' } as const;

/** What the replacement or the format of one language or another reads as more than text. */
const SPECIAL_REPLACEMENTS = ['$&', '$$', '$1', '$`', '\\1', '\\g<0>', '%s', '{}', '&'];

/** One text holds the other: overlapping, several times, at an end, after a character of two units. */
const HOLDING: readonly Pair[] = [
  ['aaa', 'aa'], ['aaaa', 'aa'], ['ababa', 'aba'], ['xaya', 'a'], ['a,b,c', ','], ['a--b', '-'], ['a b ab', 'b'],
  ['ab', 'a'], ['ba', 'a'], ['😀a', 'a'], ['a', ''],
];
/** The same characters in another order, number or distance. */
const REARRANGED: readonly Pair[] = [['a-b-c', 'abc'], ['aab', 'abb'], ['abc', 'cba']];
/** Equal but for the case or the way they are written. */
const RESPELLED: readonly Pair[] = [
  ['a', 'A'], ['Aa', 'aA'], ['ß', 'ss'], ['ß', 'SS'], ['ſ', 's'], ['İ', 'i\u0307'], ['é', 'e\u0301'], ['01', '1'],
  ['1.0', '1'], [' a', 'a'],
];
/** Ordered differently by code point, by code unit, by a locale or as numbers. */
const DIFFERENTLY_ORDERED: readonly Pair[] = [
  ['a', 'B'], ['é', 'z'], ['a', '_'], ['\uffff', '\u{10000}'], ['a\ue000', 'a😀'], ['10', '9'], ['1.10', '1.9'],
  ['a10', 'a9'], ['-1', '1'],
];
/** Characters of two units that share their first or their last unit. */
const HALF_ALIKE: readonly Pair[] = [['a😀', 'a😁'], ['\u{1f600}a', '\u{1fa00}a']];
const PAIRS = [...HOLDING, ...REARRANGED, ...RESPELLED, ...DIFFERENTLY_ORDERED, ...HALF_ALIKE];

/** Texts that hold what a pattern or a search of the original may look for. */
const WHOLES = ['aa', 'a0b1', ' a b ', 'a,b'];
/** A number beside a text is often a count or a position. */
const SMALL = [1, 0, 2, -1];
/** Numbers that are almost equal: small, middle and large ones. */
const ALMOST_EQUAL: readonly (readonly [number, number])[] = [
  [1, 1 + 1e-10], [1, 1 + 1e-7], [1e-12, 2e-12], [0.1 + 0.2, 0.3], [1e10, 1e10 + 1], [1e16, 1e16 + 2],
  [1e300, 1e300 * (1 + 1e-12)],
];
/** How many of the constants of the original take part. */
const MAX_WORDS = 6;
/** The most inputs of each kind; the seed chooses among more. */
const MAX_EDGED = 48;
const MAX_PAIRED = 160;
const MAX_REPLACED = 80;
const MAX_NUMBERS = 42;
/** The longest text that is made from others, in code points. */
const MAX_MADE = 400;

/** At most `limit` of the items, in their order. */
function atMost<T>(items: T[], limit: number, random: Random): T[] {
  if (items.length <= limit) {
    return items;
  }
  const keys = items.map((_, index) => ({ index, key: random() }));
  const kept = new Set(keys.toSorted((a, b) => a.key - b.key).slice(0, limit).map(({ index }) => index));
  return items.filter((_, index) => kept.has(index));
}

/** Where a type holds a text whatever the value is: not in what a list or a map may lack. */
function textsOf(decl: TypeDecl, path: Path): Path[] {
  switch (decl.kind) {
    case 'string':
      return [path];
    case 'union':
      return decl.anyOf.some((arm) => arm.kind === 'string') ? [path] : [];
    case 'tuple':
      return decl.items.flatMap((item, index) => textsOf(item, [...path, index]));
    case 'record':
      return decl.fields.flatMap((field) => textsOf(field.type, [...path, field.name]));
    default:
      return [];
  }
}

/** The text positions of the arguments of these types. */
export function textSlots(types: TypeDecl[]): Path[] {
  return types.flatMap((type, index) => textsOf(type, [index]));
}

function put(value: Encoded, path: Path, leaf: Encoded): Encoded {
  const [step, ...rest] = path;
  if (step === undefined) {
    return leaf;
  }
  if (typeof step === 'number') {
    const items = (value as { $tuple: Encoded[] }).$tuple;
    return { $tuple: items.with(step, put(items[step] as Encoded, rest, leaf)) };
  }
  const entries = (value as { $object: [string, Encoded][] }).$object;
  const made = entries.map(([name, old]): [string, Encoded] => [name, name === step ? put(old, rest, leaf) : old]);
  // An optional field that the value lacks is added.
  return { $object: entries.some(([name]) => name === step) ? made : [...made, [step, leaf]] };
}

function withText(args: Encoded[], slot: Path, text: string): Encoded[] {
  const [index, ...rest] = slot as [number, ...Path];
  return args.with(index, put(args[index] as Encoded, rest, encode(text, TEXT)));
}

/** Texts with a line end at one end, in each text position: where `$`, a split and a trim differ. */
export function edgedInputs(types: TypeDecl[], base: () => Encoded[], words: readonly string[], random: Random): Encoded[][] {
  const texts = ['abc', ...words.slice(0, MAX_WORDS)].flatMap((word) => [`${word}\n`, `\n${word}`]);
  const made = textSlots(types).flatMap((slot) => texts.map((text) => () => withText(base(), slot, text)));
  return atMost(made, MAX_EDGED, random).map((make) => make());
}

/**
 * Inputs with two texts that stand in one of the relations above, in two positions or as the two elements
 * of a list of strings, in both orders.
 */
export function pairedInputs(types: TypeDecl[], base: () => Encoded[], words: readonly string[], random: Random): Encoded[][] {
  const slots = textSlots(types);
  let turn = 0;
  const near = (): Encoded[] => {
    turn += 1;
    const args = base();
    if (turn % 3 === 0) {
      return args;
    }
    return args.map((value, index) => {
      const small = SMALL[(turn + index) % SMALL.length] as number;
      const type = types[index] as TypeDecl;
      return type.kind === 'int' && conforms(small, type) ? small : value;
    });
  };
  // The other text positions take the replacements in turn.
  let step = 0;
  const others = (args: Encoded[], used: Path[]): Encoded[] =>
    slots
      .filter((slot) => !used.includes(slot))
      .reduce((made, slot) => withText(made, slot, SPECIAL_REPLACEMENTS[step++ % SPECIAL_REPLACEMENTS.length] as string), args);
  const ordered = slots.flatMap((left) => slots.filter((right) => right !== left).map((right) => [left, right] as const));
  const apart = ordered.flatMap(([left, right]) =>
    PAIRS.map(([first, second]) => () => others(withText(withText(near(), left, first), right, second), [left, right])),
  );
  const listed = types.flatMap((type, index) =>
    type.kind === 'list' && type.items.kind === 'string'
      ? PAIRS.flatMap(([first, second]) => [
          () => near().with(index, listValue(type, [first, second])),
          () => near().with(index, listValue(type, [second, first])),
        ])
      : [],
  );
  const wholes = [...WHOLES, ...words.slice(0, MAX_WORDS).flatMap((word) => [`a${word}b`, `${word}${word}`])];
  const replaced = ordered.flatMap(([whole, other]) =>
    wholes.flatMap((text) =>
      SPECIAL_REPLACEMENTS.slice(0, 4).map((replacement) => () => withText(withText(near(), whole, text), other, replacement)),
    ),
  );
  return [...atMost([...apart, ...listed], MAX_PAIRED, random), ...atMost(replaced, MAX_REPLACED, random)].map((make) => make());
}

/** Almost equal numbers in every two `float` parameters. */
export function closeInputs(types: TypeDecl[], base: () => Encoded[], random: Random): Encoded[][] {
  const floats = types.flatMap((type, index) => (type.kind === 'float' ? [index] : []));
  const made = floats.flatMap((left) =>
    floats
      .filter((right) => right !== left)
      .flatMap((right) => ALMOST_EQUAL.map(([a, b]) => () => base().with(left, encode(a, REAL)).with(right, encode(b, REAL)))),
  );
  return atMost(made, MAX_NUMBERS, random).map((make) => make());
}

/** The value with each text in it given to `change`. */
function mapTexts(decl: TypeDecl, value: Encoded, change: (text: string) => string): Encoded {
  const inner = (type: TypeDecl) => (item: Encoded): Encoded => mapTexts(type, item, change);
  switch (decl.kind) {
    case 'string':
      return encode(change(decode(value) as string), TEXT);
    case 'union':
      return typeof value === 'string' && decl.anyOf.some((arm) => arm.kind === 'string') ? encode(change(value), TEXT) : value;
    case 'list':
      return listValue(decl, (Array.isArray(value) ? value : (value as { $tuple: Encoded[] }).$tuple).map(inner(decl.items)));
    case 'set':
      return setValue((value as { $set: Encoded[] }).$set.map(inner(decl.items)));
    case 'tuple':
      return { $tuple: (value as { $tuple: Encoded[] }).$tuple.map((item, index) => mapTexts(decl.items[index] as TypeDecl, item, change)) };
    case 'record': {
      const entries = (value as { $object: [string, Encoded][] }).$object;
      return {
        $object: entries.map(([name, item]) => [name, mapTexts(decl.fields.find((field) => field.name === name)?.type as TypeDecl, item, change)]),
      };
    }
    case 'object': {
      const entries = (value as { $object: [string, Encoded][] }).$object;
      return mapValue(decl, entries.map(([key, item]) => [inner(TEXT)(key), inner(decl.values)(item)]));
    }
    case 'dict': {
      const entries = (value as { $dict: [Encoded, Encoded][] }).$dict;
      return mapValue(decl, entries.map(([key, item]) => [inner(decl.keys)(key), inner(decl.values)(item)]));
    }
    default:
      return value;
  }
}

/** A text made from another one: it holds it once or more, is a piece of it, or differs in case. */
function woven(random: Random, part: string, other: string): string {
  // Code points, so that no surrogate is left without its pair.
  const characters = Array.from(part);
  const cut = Math.floor(random() * (characters.length + 1));
  const left = characters.slice(0, cut).join('');
  const right = characters.slice(cut).join('');
  switch (Math.floor(random() * 8)) {
    case 0:
      return part + characters.slice(characters.length >> 1).join('') + part;
    case 1:
      return other + part;
    case 2:
      return part + other;
    case 3:
      return other + part + other + part;
    case 4:
      return left;
    case 5:
      return right;
    case 6:
      return left + other + right;
    default:
      return part === part.toUpperCase() ? part.toLowerCase() : part.toUpperCase();
  }
}

/** The arguments with one text made from another one, or undefined where there are not two texts. */
export function relate(types: TypeDecl[], args: Encoded[], random: Random): Encoded[] | undefined {
  const texts: string[] = [];
  const each = (change: (text: string) => string): Encoded[] =>
    args.map((value, index) =>
      typeof value === 'object' && value !== null && '$omitted' in value ? value : mapTexts(types[index] as TypeDecl, value, change),
    );
  each((text) => {
    texts.push(text);
    return text;
  });
  if (texts.length < 2) {
    return undefined;
  }
  const pick = (): number => Math.floor(random() * texts.length);
  const whole = pick();
  const from = (whole + 1 + Math.floor(random() * (texts.length - 1))) % texts.length;
  const short = Array.from(texts[pick()] ?? '').slice(0, 5).join('');
  const made = Array.from(woven(random, texts[from] || 'a', short)).slice(0, MAX_MADE).join('');
  const third = texts.length > 2 && random() < 0.3 ? pick() : -1;
  let index = -1;
  return each((text) => {
    index += 1;
    if (index === whole) {
      return made;
    }
    return index === third && index !== from ? (SPECIAL_REPLACEMENTS[Math.floor(random() * 4)] as string) : text;
  });
}
