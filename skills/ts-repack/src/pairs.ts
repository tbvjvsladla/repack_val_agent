// For each kind of type, what stands in a relation (references/engine.md section 6): the pairs of two values
// of one declaration, the values that a library or another reads in a way of its own, and how a value
// holds texts. `related.ts` puts them into the arguments.
import type { Encoded, TypeDecl } from './schema.ts';
import { keyTypeOf, listValue, mapValue, setValue } from './shapes.ts';
import { encode } from './values.ts';

/** What the values of a relation are made from. */
export interface Source {
  /** Different values of the type, in an order the seed chooses. */
  values: (decl: TypeDecl) => Encoded[];
  /** The string constants of the original that take part. */
  words: readonly string[];
  random: () => number;
}

export type Make<T> = () => T;
export type Pair = readonly [Encoded, Encoded];

/** Candidates of one sort, of which at most `limit` are used. */
export interface Group<T> {
  limit: number;
  makers: (decl: TypeDecl, source: Source) => Make<T>[];
}

interface Kind {
  /** Two values of one declaration that stand in a relation; both orders come from the two places. */
  pairs: readonly Group<Pair>[];
  /** Single values that are read in a way of their own. */
  special?: readonly Group<Encoded>[];
  /** What the other places of the kind take in turn beside a pair. */
  beside?: readonly Encoded[];
  /** A value that holds these texts as its elements or keys, where the declaration has such. */
  holds?: (decl: TypeDecl, source: Source) => ((texts: string[]) => Encoded) | undefined;
}

type Texts = readonly [string, string];

const TEXT = { kind: 'string' } as const;
const text = (value: string): Encoded => encode(value, TEXT);
const bytes = (values: Iterable<number>): Encoded => encode(Uint8Array.from(values), { kind: 'bytes' });
const utf8 = (value: string): Encoded => bytes(Buffer.from(value));

/** What the replacement or the format of one language or another reads as more than text. */
export const SPECIAL_REPLACEMENTS: readonly string[] = ['$&', '$$', '$1', '$`', '\\1', '\\g<0>', '%s', '{}', '&'];

/** One text holds the other: overlapping, several times, at an end, after a character of two units. */
const HOLDING: readonly Texts[] = [
  ['aaa', 'aa'], ['aaaa', 'aa'], ['ababa', 'aba'], ['xaya', 'a'], ['a,b,c', ','], ['a--b', '-'], ['a b ab', 'b'],
  ['ab', 'a'], ['ba', 'a'], ['😀a', 'a'], ['a', ''],
];
/** The same characters in another order, number or distance. */
const REARRANGED: readonly Texts[] = [['a-b-c', 'abc'], ['aab', 'abb'], ['abc', 'cba']];
/** Equal but for the case or the way they are written. */
const RESPELLED: readonly Texts[] = [
  ['a', 'A'], ['Aa', 'aA'], ['ß', 'ss'], ['ß', 'SS'], ['ſ', 's'], ['İ', 'i\u0307'], ['é', 'e\u0301'], ['01', '1'],
  ['1.0', '1'], [' a', 'a'],
];
/** Ordered differently by code point, by code unit, by a locale or as numbers. */
const DIFFERENTLY_ORDERED: readonly Texts[] = [
  ['a', 'B'], ['é', 'z'], ['a', '_'], ['\uffff', '\u{10000}'], ['a\ue000', 'a😀'], ['10', '9'], ['1.10', '1.9'],
  ['a10', 'a9'], ['-1', '1'],
];
/** Characters of two units that share their first or their last unit. */
const HALF_ALIKE: readonly Texts[] = [['a😀', 'a😁'], ['\u{1f600}a', '\u{1fa00}a']];
const TEXT_PAIRS = [...HOLDING, ...REARRANGED, ...RESPELLED, ...DIFFERENTLY_ORDERED, ...HALF_ALIKE];
/** Texts that hold what a pattern or a search of the original may look for. */
const WHOLES = ['aa', 'a0b1', ' a b ', 'a,b'];
/** Names that every JavaScript object has: a port that keeps a map in an object finds them there. */
export const OBJECT_NAMES: readonly string[] = ['constructor', '__proto__', 'toString'];
/** A byte order mark, which one decoder drops and another keeps. */
const MARKED = ['\ufeffa', '\ufeff', 'a\ufeff'];

/*
 * How two collections stand to each other. A letter stands for an element, or for an entry of a map; a
 * capital for the entry of the same key with another value.
 */
/** Sequences: one holds the other, the same elements in another order or number, one element differs. */
const SEQUENCES: readonly Texts[] = [
  ['aaa', 'aa'], ['aaaa', 'aa'], ['ababa', 'aba'], ['cabcab', 'ab'], ['abcb', 'b'], ['abc', 'ab'], ['abc', 'bc'],
  ['abc', 'b'], ['ab', ''], ['ab', 'ab'], ['abc', 'cba'], ['aab', 'aba'], ['aab', 'abb'], ['abc', 'abd'],
  ['abc', 'ac'], ['abcd', 'cdab'],
];
/** Maps: the same entries in another order, one lacking, one value different, no key in common. */
const MAPS: readonly Texts[] = [
  ['abc', 'cab'], ['abc', 'cba'], ['ab', 'ba'], ['abc', 'abc'], ['abc', 'ab'], ['abc', 'bc'], ['abc', 'aBc'],
  ['ab', 'Ab'], ['abc', 'Bd'], ['ab', 'cd'], ['ab', ''],
];
/** Sets: a part of the other, one element different, nothing in common. */
const SETS: readonly Texts[] = [['abc', 'ab'], ['abc', 'b'], ['abc', 'abd'], ['ab', 'cd'], ['abc', 'abc'], ['ab', '']];
/** Numbers that are almost equal: small, middle and large ones. */
const ALMOST_EQUAL: readonly (readonly [number, number])[] = [
  [1, 1 + 1e-10], [1, 1 + 1e-7], [1e-12, 2e-12], [0.1 + 0.2, 0.3], [1e10, 1e10 + 1], [1e16, 1e16 + 2],
  [1e300, 1e300 * (1 + 1e-12)],
];

const item = <T>(items: readonly T[], index: number): T => items[index % items.length] as T;
const place = (letter: string): number => letter.toLowerCase().charCodeAt(0) - 'a'.charCodeAt(0);

/** The pairs of a table of shapes; `builder` gives the value of the letters of one side. */
function shaped(
  shapes: readonly Texts[],
  builder: (decl: TypeDecl, source: Source) => (letters: string[]) => Encoded,
): Group<Pair> {
  return {
    limit: 90,
    makers: (decl, source) =>
      shapes.map(([left, right]) => () => {
        const build = builder(decl, source);
        return [build(Array.from(left)), build(Array.from(right))] as const;
      }),
  };
}

/** The values that hold the given pairs of texts. */
function written(pairs: readonly Texts[], encoded: (value: string) => Encoded): Make<Pair>[] {
  return pairs.map(([left, right]) => () => [encoded(left), encoded(right)] as const);
}

function single(values: readonly Encoded[]): Make<Encoded>[] {
  return values.map((value) => () => value);
}

/** Equal integers and integers one apart. */
function integers(decl: TypeDecl, source: Source): Make<Pair>[] {
  const next = (value: Encoded): Encoded =>
    typeof value === 'number'
      ? value + 1
      : encode(BigInt((value as { $bigint: string }).$bigint) + 1n, { kind: 'bigint' });
  return source.values(decl).slice(0, 6).flatMap((value) => [
    () => [value, value] as const,
    () => [value, next(value)] as const,
  ]);
}

function stringKeys(decl: TypeDecl): boolean {
  return decl.kind === 'object' || (decl.kind === 'dict' && decl.keys.kind === 'string');
}

/** A map from the letters of a shape to entries of the declaration. */
function entries(decl: TypeDecl, source: Source): (letters: string[]) => Encoded {
  const map = decl as TypeDecl & { kind: 'object' | 'dict' };
  const keys = source.values(keyTypeOf(map)).filter((key) => map.kind === 'dict' || typeof key === 'string');
  const values = source.values(map.values);
  return (letters) =>
    mapValue(
      map,
      letters
        .filter((letter) => keys.length > place(letter))
        .map((letter) => [item(keys, place(letter)), item(values, place(letter) + (letter < 'a' ? 1 : 0))]),
    );
}

function holdsEntries(decl: TypeDecl, source: Source): ((texts: string[]) => Encoded) | undefined {
  if (!stringKeys(decl)) {
    return undefined;
  }
  const map = decl as TypeDecl & { kind: 'object' | 'dict' };
  const values = source.values(map.values);
  return (texts) => mapValue(map, texts.map((key, index) => [text(key), item(values, index)]));
}

function holdsElements(decl: TypeDecl): ((texts: string[]) => Encoded) | undefined {
  if ((decl.kind !== 'list' && decl.kind !== 'set') || decl.items.kind !== 'string') {
    return undefined;
  }
  return decl.kind === 'list'
    ? (texts) => listValue(decl, texts.map(text))
    : (texts) => setValue(texts.map(text));
}

const MAP: Kind = { pairs: [shaped(MAPS, entries)], holds: holdsEntries };
const INTEGER: Kind = { pairs: [{ limit: 40, makers: integers }] };

export const KINDS: Partial<Record<TypeDecl['kind'], Kind>> = {
  string: {
    beside: SPECIAL_REPLACEMENTS.map(text),
    pairs: [
      { limit: 160, makers: () => written(TEXT_PAIRS, text) },
      {
        limit: 80,
        makers: (_, { words }) =>
          [...WHOLES, ...words.flatMap((word) => [`a${word}b`, `${word}${word}`])].flatMap((whole) =>
            written(SPECIAL_REPLACEMENTS.slice(0, 4).map((replacement): Texts => [whole, replacement]), text),
          ),
      },
    ],
    special: [
      // A line end at one end: where `$`, a split and a trim differ.
      { limit: 48, makers: (_, { words }) => single(['abc', ...words].flatMap((word) => [`${word}\n`, `\n${word}`]).map(text)) },
      { limit: 24, makers: () => single([...OBJECT_NAMES, ...MARKED].map(text)) },
    ],
  },
  bytes: {
    pairs: [
      shaped(SEQUENCES, (_, { random }) => {
        const start = Math.floor(random() * 256);
        return (letters) => bytes(letters.map((letter) => (start + place(letter) * 67) % 256));
      }),
      { limit: 20, makers: () => written([...REARRANGED, ...HALF_ALIKE], utf8) },
    ],
    special: [{ limit: 12, makers: () => single(MARKED.map(utf8)) }],
  },
  list: {
    pairs: [
      shaped(SEQUENCES, (decl, source) => {
        const list = decl as TypeDecl & { kind: 'list' };
        const elements = source.values(list.items);
        return (letters) => listValue(list, letters.map((letter) => item(elements, place(letter))));
      }),
    ],
    holds: holdsElements,
  },
  set: {
    pairs: [
      shaped(SETS, (decl, source) => {
        const elements = source.values((decl as TypeDecl & { kind: 'set' }).items);
        return (letters) => setValue(letters.map((letter) => item(elements, place(letter))));
      }),
    ],
    holds: holdsElements,
  },
  dict: MAP,
  object: MAP,
  float: {
    pairs: [
      {
        limit: 42,
        makers: (decl) =>
          ALMOST_EQUAL.map(([left, right]) => () => [encode(left, decl), encode(right, decl)] as const),
      },
    ],
  },
  int: INTEGER,
  bigint: INTEGER,
};
