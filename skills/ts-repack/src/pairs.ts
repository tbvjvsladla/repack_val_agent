// For each kind of type, what stands in a relation (references/engine.md section 6): the pairs of two values
// of one declaration, the values that a library or another reads in a way of its own, and how a value
// holds texts. `related.ts` puts them into the arguments.
import type { Encoded, TypeDecl } from './schema.ts';
import { keyTypeOf, listValue, mapValue, setValue } from './shapes.ts';
import { armsOf, leavesOf, placed, type Path } from './slots.ts';
import { encode } from './values.ts';

/** What the values of a relation are made from. */
export interface Source {
  /** Different values of the type, in an order the seed chooses. */
  values: (decl: TypeDecl) => Encoded[];
  /** The string constants of the original that take part. */
  words: readonly string[];
  /** The names of `OBJECT_NAMES` that the original takes for ordinary text. */
  names: readonly string[];
  random: () => number;
}

export type Make<T> = () => T;
export type Pair = readonly [Encoded, Encoded];

/** Candidates of one sort, of which at most `limit` are used. */
export interface Group<T> {
  limit: number;
  /** The choice takes from all stretches of the makers alike, so that none of them is left out. */
  even?: boolean;
  makers: (decl: TypeDecl, source: Source) => Make<T>[];
}

/** A collection that can hold values of `type`: `build` gives it with these as its elements or values. */
export interface Member {
  type: TypeDecl;
  build: (items: Encoded[]) => Encoded;
}

/** A collection that has these texts as its elements or keys. */
export type Holder = (texts: string[]) => Encoded;

/** Two couples of values that are the same text when each couple is written one after the other. */
type Joined = readonly [Pair, Pair];

interface Kind {
  /** Two values of one declaration that stand in a relation; both orders come from the two places. */
  pairs: readonly Group<Pair>[];
  /** Single values that are read in a way of their own. */
  special?: readonly Group<Encoded>[];
  /** What the other places of the kind take in turn beside a pair. */
  beside?: readonly Encoded[];
  /**
   * The ways the declaration holds texts, none where it has no place for them: the first with values of
   * its own, each further one with values that a replacement reads as more than text.
   */
  holds?: (decl: TypeDecl, source: Source) => Holder[];
  /** The ways the declaration holds values of another. */
  members?: (decl: TypeDecl, source: Source) => Member[];
  /** Couples of values of the kind that differ only in where the first ends and the second starts. */
  joined?: (source: Source) => Joined[];
}

type Texts = readonly [string, string];

const TEXT = { kind: 'string' } as const;
const text = (value: string): Encoded => encode(value, TEXT);
const bytes = (values: Iterable<number>): Encoded => encode(Uint8Array.from(values), { kind: 'bytes' });
const utf8 = (value: string): Encoded => bytes(Buffer.from(value));

/** What `replace` and `replaceAll` of JavaScript read as more than text in the replacement. */
export const READ_BY_REPLACE: readonly string[] = ['$&', '$$', '$1', '$`'];
/** What the replacement or the format of one language or another reads as more than text. */
export const SPECIAL_REPLACEMENTS: readonly string[] = [...READ_BY_REPLACE, '\\1', '\\g<0>', '%s', '{}', '&'];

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

/** Texts whose length in UTF-16 units is not their length in characters, short and longer. */
const TWO_UNITS = ['😀', 'a😀', '😀ab', 'ab😀cd', '😀😁😂', 'abc𝒳defg'];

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

/**
 * Texts in which a piece in front of one constant of the original comes again after another, each with
 * that piece.
 */
function repeated(words: readonly string[]): Texts[] {
  const short = words.filter((word) => word.length <= 3);
  const [first] = short;
  const cuts = short.length === 1 && first !== undefined ? [[first, first] as const] : short.flatMap((v) => short.filter((w) => w !== v).map((w) => [v, w] as const));
  return cuts.flatMap(([v, w]) =>
    ([['a', 'b', 'c'], ['k', '1', '2']] as const).flatMap(([a, b, c]) => {
      const short = `${a}${v}${b}${w}${a}`;
      const long = `${short}${v}${c}`;
      return (v === w ? [short, long] : [long, short]).map((whole): Texts => [whole, a]);
    }),
  );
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

function holdsEntries(decl: TypeDecl, source: Source): Holder[] {
  if (!stringKeys(decl)) {
    return [];
  }
  const map = decl as TypeDecl & { kind: 'object' | 'dict' };
  const special = armsOf(map.values).some((arm) => arm.kind === 'string') ? [READ_BY_REPLACE.map(text)] : [];
  return [source.values(map.values), ...special].map(
    (values) => (texts) => mapValue(map, texts.map((key, index) => [text(key), item(values, index)])),
  );
}

function holdsElements(decl: TypeDecl): Holder[] {
  if ((decl.kind !== 'list' && decl.kind !== 'set') || decl.items.kind !== 'string') {
    return [];
  }
  return [decl.kind === 'list' ? (texts) => listValue(decl, texts.map(text)) : (texts) => setValue(texts.map(text))];
}

/** `a+b`,`c` beside `a`,`b+c`, with each constant of the original between the parts as well. */
function joinedTexts({ words }: Source): Joined[] {
  return ['', ...words.filter((word) => word.length <= 3)].flatMap((word) =>
    ([['a', 'b', 'c'], ['1', '2', '3']] as const).map(
      ([a, b, c]): Joined => [
        [text(`${a}${word}${b}`), text(c)],
        [text(a), text(`${b}${word}${c}`)],
      ],
    ),
  );
}

function joinedIntegers(): Joined[] {
  return [[1, 2, 23, 3, 12], [1, 1, 11, 11, 1], [2, 3, 34, 4, 23]].map(
    ([a, , bc, c, ab]): Joined => [
      [a as number, bc as number],
      [ab as number, c as number],
    ],
  );
}

/** Lists that hold the two couples, so that only their joined text is the same. */
function joinedLists(decl: TypeDecl, source: Source): Make<Pair>[] {
  const list = decl as TypeDecl & { kind: 'list' };
  return armsOf(list.items)
    .flatMap((arm) => KINDS[arm.kind]?.joined?.(source) ?? [])
    .map(([left, right]) => () => [listValue(list, [...left]), listValue(list, [...right])] as const);
}

/** How many inputs each position of a composite value offers to the choice. */
const PER_POSITION = 40;

const same = (left: Encoded, right: Encoded): boolean => JSON.stringify(left) === JSON.stringify(right);

/** The pairs that can stand at one position: those of its types, and two different values where that is all. */
function differing(decl: TypeDecl, source: Source): Pair[] {
  const arms = armsOf(decl);
  const own = arms.flatMap((arm) => (KINDS[arm.kind]?.pairs[0]?.makers(arm, source) ?? []).map((make) => make()));
  const pairs = own.filter(([left, right]) => !same(left, right));
  if (arms.length === 1 && pairs.length > 0) {
    return pairs;
  }
  const [first, ...others] = source.values(decl);
  return [...pairs, ...others.slice(0, PER_POSITION / 4).map((other): Pair => [first as Encoded, other])];
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const order = items.map((item) => ({ item, key: random() }));
  return order.toSorted((left, right) => left.key - right.key).map(({ item }) => item);
}

/** A value of the composite declaration, and how to put a value at a position in it. */
function composite(decl: TypeDecl, source: Source): { whole: () => Encoded; put: (value: Encoded, path: Path, leaf: Encoded) => Encoded } {
  const absent = (type: TypeDecl): Encoded => source.values(type)[0] as Encoded;
  return {
    whole: () => absent(decl),
    put: (value, path, leaf) => placed([decl], [value], { path: [0, ...path], decl }, leaf, absent)[0] as Encoded,
  };
}

/** Two values that are the same but for one position, each position as often as any other. */
function onePositionApart(decl: TypeDecl, source: Source): Make<Pair>[] {
  const { whole, put } = composite(decl, source);
  return leavesOf(decl).flatMap(({ path, decl: type }) => {
    const pool = shuffled(differing(type, source), source.random);
    return Array.from({ length: pool.length === 0 ? 0 : PER_POSITION }, (_, index) => () => {
      const value = whole();
      const [left, right] = item(pool, index);
      return [put(value, path, left), put(value, path, right)] as const;
    });
  });
}

/** Two values in which two positions hold the same text together, cut at another place. */
function boundaryApart(decl: TypeDecl, source: Source): Make<Pair>[] {
  const { whole, put } = composite(decl, source);
  const leaves = leavesOf(decl);
  return leaves.flatMap((first) =>
    leaves
      .filter((second) => second !== first && second.decl.kind === first.decl.kind)
      .flatMap((second) =>
        (KINDS[first.decl.kind]?.joined?.(source) ?? []).map(([left, right]) => () => {
          const value = whole();
          const made = ([a, b]: Pair): Encoded => put(put(value, first.path, a), second.path, b);
          return [made(left), made(right)] as const;
        }),
      ),
  );
}

const COMPOSITE: Kind = {
  pairs: [
    { limit: 240, even: true, makers: onePositionApart },
    { limit: 60, even: true, makers: boundaryApart },
  ],
};

const MAP: Kind = {
  pairs: [shaped(MAPS, entries)],
  holds: holdsEntries,
  members: (decl, source) => {
    const map = decl as TypeDecl & { kind: 'object' | 'dict' };
    const keys = source.values(keyTypeOf(map));
    const values = source.values(map.values);
    return [
      // A key is held once however often it is given.
      { type: keyTypeOf(map), build: (items) => mapValue(map, items.map((key, index) => [key, item(values, index)])) },
      { type: map.values, build: (items) => mapValue(map, items.map((value, index) => [item(keys, index), value])) },
    ];
  },
};
const INTEGER: Kind = { pairs: [{ limit: 40, makers: integers }] };

export const KINDS: Partial<Record<TypeDecl['kind'], Kind>> = {
  record: COMPOSITE,
  tuple: COMPOSITE,
  string: {
    beside: SPECIAL_REPLACEMENTS.map(text),
    pairs: [
      { limit: 160, makers: () => written(TEXT_PAIRS, text) },
      {
        limit: 80,
        makers: (_, { words }) =>
          written(
            [
              // What is searched for is read as more than text too, where the replacement is made from it.
              ...READ_BY_REPLACE.map((special): Texts => [`a${special}b`, special]),
              ...[...WHOLES, ...words.flatMap((word) => [`a${word}b`, `${word}${word}`])].flatMap((whole) =>
                READ_BY_REPLACE.map((replacement): Texts => [whole, replacement]),
              ),
            ],
            text,
          ),
      },
      // The piece that comes again beside the text: what a later or an earlier entry of a key gives.
      { limit: 16, even: true, makers: (_, { words }) => written(repeated(words), text) },
    ],
    joined: joinedTexts,
    special: [
      // A front piece that comes again after the constants that cut the text: `k=1;k=2`.
      { limit: 40, even: true, makers: (_, { words }) => single(repeated(words).map(([whole]) => text(whole))) },
      // A line end at one end: where `$`, a split and a trim differ.
      { limit: 48, makers: (_, { words }) => single(['abc', ...words].flatMap((word) => [`${word}\n`, `\n${word}`]).map(text)) },
      { limit: 24, makers: (_, { names }) => single([...names, ...MARKED, ...TWO_UNITS].map(text)) },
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
      { limit: 20, makers: joinedLists },
    ],
    holds: holdsElements,
    members: (decl) => {
      const list = decl as TypeDecl & { kind: 'list' };
      return [{ type: list.items, build: (items) => listValue(list, items) }];
    },
  },
  set: {
    pairs: [
      shaped(SETS, (decl, source) => {
        const elements = source.values((decl as TypeDecl & { kind: 'set' }).items);
        return (letters) => setValue(letters.map((letter) => item(elements, place(letter))));
      }),
    ],
    holds: holdsElements,
    members: (decl) => [{ type: (decl as TypeDecl & { kind: 'set' }).items, build: setValue }],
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
  int: { ...INTEGER, joined: joinedIntegers },
  bigint: INTEGER,
};
