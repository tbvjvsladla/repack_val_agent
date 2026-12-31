// Inputs whose values stand in a relation to each other (references/engine.md section 6): a text holds,
// repeats or respells another, two collections hold the same in another order, two numbers are almost equal.
// Values chosen one by one for each position seldom meet in such a way. `slots.ts` says which positions
// there are, `pairs.ts` what stands in a relation for each kind; here the two are combined.
import { KINDS, READ_BY_REPLACE, type Group, type Holder, type Make, type Source } from './pairs.ts';
import type { Encoded, TypeDecl } from './schema.ts';
import { conforms, listValue, mapValue, setValue } from './shapes.ts';
import { apart, armsOf, placed, slotsOf, type Slot } from './slots.ts';
import { decode, encode } from './values.ts';

type Random = () => number;

const TEXT = { kind: 'string' } as const;
/** A number beside a pair is often a count or a position. */
const SMALL = [1, 0, 2, -1];
/** How many of the constants of the original take part. */
const MAX_WORDS = 6;
/** The most texts that are held between constants, and the most names held in a collection. */
const MAX_HOLDING = 60;
const MAX_NAMED = 18;
/**
 * The held text of a special form. `$&` would not show the slip: put in the place of `$&`, a text that
 * holds `$&` gives the same text again.
 */
const HELD_SPECIAL = '$$';
/** The sort of the collections that hold names. */
const NAMED = {};
/** The most texts that hold all the other texts of the arguments, and the sort of these. */
const MAX_QUOTING = 24;
const QUOTING = {};
/** What the other texts are then. */
const QUOTED_TEXTS = ['a', 'b', 'k', 'x', '1', 'ab', 'key', 'A'];
/** The most inputs of all relations together for a target. */
export const MAX_RELATED = 240;
/** A sort with no higher limit is kept whole; the sorts of this kind together stay below `MAX_RELATED`. */
const KEPT_WHOLE = 24;
/** The longest text that is made from others, in code points. */
const MAX_MADE = 400;

/** What the combination takes from the generator. */
export interface Making extends Source {
  /** Arguments at boundary values, different ones at each call. */
  base: () => Encoded[];
}

/** One sort of related inputs and how many of them are used. */
interface Sort {
  limit: number;
  even: boolean;
  makers: Make<Encoded[]>[];
}

/** At most `limit` of the items, in their order. */
function atMost<T>(items: T[], limit: number, random: Random): T[] {
  if (items.length <= limit) {
    return items;
  }
  const keys = items.map((_, index) => ({ index, key: random() }));
  const kept = new Set(keys.toSorted((a, b) => a.key - b.key).slice(0, limit).map(({ index }) => index));
  return items.filter((_, index) => kept.has(index));
}

/** `limit` of the items, one from each of as many equal stretches. */
function fromEach<T>(items: T[], limit: number, random: Random): T[] {
  if (items.length <= limit) {
    return items;
  }
  return Array.from({ length: limit }, (_, index) => items[Math.floor(((index + random()) * items.length) / limit)] as T);
}

/** Collects the makers of each sort of each kind: one sort for all the positions it applies to. */
class Sorts {
  #sorts = new Map<object, Sort>();

  add(sort: object, { limit, even = false }: { limit: number; even?: boolean }, makers: Make<Encoded[]>[]): void {
    const held = this.#sorts.get(sort);
    if (held === undefined) {
      this.#sorts.set(sort, { limit, even, makers });
    } else {
      held.makers.push(...makers);
    }
  }

  /**
   * The chosen inputs. When all together would be more than `MAX_RELATED`, the limits above `KEPT_WHOLE`
   * shrink alike.
   */
  chosen(random: Random): Encoded[][] {
    const sorts = [...this.#sorts.values()].map((sort) => ({ ...sort, wanted: Math.min(sort.limit, sort.makers.length) }));
    const small = ({ limit }: Sort): boolean => limit <= KEPT_WHOLE;
    const total = (of: typeof sorts): number => of.reduce((sum, { wanted }) => sum + wanted, 0);
    const share = Math.min(1, (MAX_RELATED - total(sorts.filter(small))) / total(sorts.filter((sort) => !small(sort))));
    return sorts.flatMap((sort) =>
      (sort.even ? fromEach : atMost)(sort.makers, small(sort) ? sort.wanted : Math.floor(sort.wanted * share), random).map(
        (make) => make(),
      ),
    );
  }
}

/** Positions whose values can be compared: strings with strings, others of the same declaration. */
function alike(left: TypeDecl, right: TypeDecl): boolean {
  return left.kind === 'string' ? right.kind === 'string' : JSON.stringify(left) === JSON.stringify(right);
}

type Put = (args: Encoded[], slot: Slot, value: Encoded) => Encoded[];

/** The arguments of the boundary values, with small numbers in the integer positions two times of three. */
function nearby(types: readonly TypeDecl[], slots: Slot[], making: Making, put: Put): () => Encoded[] {
  let turn = 0;
  const numbers = slots.filter((slot) => slot.decl.kind === 'int');
  return () => {
    turn += 1;
    let args = making.base();
    if (turn % 3 !== 0) {
      for (const [index, slot] of numbers.entries()) {
        const small = SMALL[(turn + index) % SMALL.length] as number;
        const made = put(args, slot, small);
        args = made.every((value, at) => conforms(value, types[at] as TypeDecl)) ? made : args;
      }
    }
    return args;
  };
}

/**
 * The related inputs of a target: the pairs of each kind in two positions declared alike, or in the two
 * elements of a list, in both orders; the special values in one position; a text that holds an element or a
 * key of another position, twice, between constants of the original.
 */
export function relatedInputs(types: readonly TypeDecl[], given: Making): Encoded[][] {
  const making: Making = { ...given, words: given.words.slice(0, MAX_WORDS) };
  const slots = slotsOf(types);
  const absent = (type: TypeDecl): Encoded => making.values(type)[0] as Encoded;
  const put: Put = (args, slot, value) => placed(types, args, slot, value, absent);
  const near = nearby(types, slots, making, put);
  const sorts = new Sorts();
  // The other positions of a kind take what stands beside its pairs in turn.
  let turn = 0;
  const beside = (args: Encoded[], values: readonly Encoded[], used: Slot[]): Encoded[] =>
    slots
      .filter((slot) => used.every((other) => other.decl.kind === slot.decl.kind && apart(slot.path, other.path)))
      .reduce((made, slot) => put(made, slot, values[turn++ % values.length] as Encoded), args);
  // Every two of the other positions declared like the pair take a pair of their own, so that many
  // positions are compared as often as few.
  const couples = (args: Encoded[], decl: TypeDecl, makers: Make<readonly [Encoded, Encoded]>[], used: Slot[]) => {
    let rest = slots.filter((slot) => alike(slot.decl, decl) && used.every((other) => apart(slot.path, other.path)));
    let made = args;
    const taken: Slot[] = [];
    while (rest.length > 1) {
      const [first, ...others] = rest as [Slot, ...Slot[]];
      const partners = others.filter((slot) => apart(slot.path, first.path));
      const second = partners[Math.floor(making.random() * partners.length)];
      if (second === undefined) {
        rest = others;
        continue;
      }
      const [left, right] = (makers[Math.floor(making.random() * makers.length)] as Make<readonly [Encoded, Encoded]>)();
      made = put(put(made, first, left), second, right);
      taken.push(first, second);
      rest = others.filter((slot) => slot !== second && apart(slot.path, first.path) && apart(slot.path, second.path));
    }
    return { made, taken };
  };
  // The other positions hold the two values of the pair again: what is least or most among many then
  // turns on how the two compare.
  const echoed = (args: Encoded[], decl: TypeDecl, pair: readonly Encoded[], used: Slot[]): Encoded[] =>
    slots
      .filter((slot) => alike(slot.decl, decl) && used.every((other) => apart(slot.path, other.path)))
      .reduce((made, slot) => put(made, slot, pair[Math.floor(making.random() * pair.length)] as Encoded), args);
  let filled = 0;
  /** The pairs of the kind, each put into the arguments by each of `ways`; the `used` slots are theirs. */
  const pairs = (decl: TypeDecl, ways: ((left: Encoded, right: Encoded) => Encoded[])[], used: Slot[]): void => {
    const kind = KINDS[decl.kind];
    for (const group of kind?.pairs ?? []) {
      const own = group.makers(decl, making);
      const makers = own.flatMap((make) =>
        ways.map((way) => () => {
          const pair = make();
          const args = way(...pair);
          filled += 1;
          // Where the kind has something to stand beside a pair, every other input takes that instead.
          if (kind?.beside !== undefined && filled % 2 === 1) {
            return beside(args, kind.beside, used);
          }
          const { made, taken } = couples(args, decl, own, used);
          if (filled % 4 === 2 && taken.length > 0) {
            return echoed(args, decl, pair, used);
          }
          return kind?.beside === undefined ? made : beside(made, kind.beside, [...used, ...taken]);
        }),
      );
      sorts.add(group, group, makers);
    }
  };
  for (const slot of slots) {
    for (const other of slots) {
      if (alike(slot.decl, other.decl) && apart(slot.path, other.path)) {
        pairs(slot.decl, [(left, right) => put(put(near(), slot, left), other, right)], [slot, other]);
      }
    }
    if (slot.decl.kind === 'list') {
      const list = slot.decl;
      for (const element of armsOf(list.items)) {
        pairs(
          element,
          [
            (left, right) => put(near(), slot, listValue(list, [left, right])),
            (left, right) => put(near(), slot, listValue(list, [right, left])),
          ],
          [{ path: slot.path, decl: element }],
        );
      }
    }
    for (const group of KINDS[slot.decl.kind]?.special ?? []) {
      sorts.add(group, group, group.makers(slot.decl, making).map((make) => () => put(near(), slot, make())));
    }
  }
  held(slots, making, put, sorts);
  contained(slots, making, put, near, sorts);
  return sorts
    .chosen(making.random)
    .filter((args) => args.every((value, index) => conforms(value, types[index] as TypeDecl)));
}

/**
 * One text holds every other one between constants of the original, twice, as a template holds the names of
 * its places: `brackets` without the one that has no constant.
 */
function quoting(texts: Slot[], brackets: (readonly [string, string])[], making: Making, put: Put, sorts: Sorts): void {
  const makers = texts.flatMap((slot) => {
    const others = texts.filter((other) => apart(other.path, slot.path));
    if (others.length === 0) {
      return [];
    }
    return brackets.slice(1).map(([open, close]) => () => {
      const start = Math.floor(making.random() * QUOTED_TEXTS.length);
      const chosen = others.map((_, index) => QUOTED_TEXTS[(start + index) % QUOTED_TEXTS.length] as string);
      const args = others.reduce((made, other, index) => put(made, other, encode(chosen[index] as string, TEXT)), making.base());
      const once = chosen.map((text) => `${open}${text}${close}`).join('');
      return put(args, slot, encode(`${once} ${once}`, TEXT));
    });
  });
  sorts.add(QUOTING, { limit: MAX_QUOTING, even: true }, makers);
}

/**
 * The texts that collections hold: names as their elements or keys, and a text beside them that holds one of
 * those between constants of the original, on both sides, on one and without. Each of these brackets comes
 * with a plain element or key, with one that a replacement reads as more than text, and with such values.
 */
function held(slots: Slot[], making: Making, put: Put, sorts: Sorts): void {
  const { words, names } = making;
  const brackets: (readonly [string, string])[] = [
    ['', ''],
    ...words.flatMap((word, index) => {
      const next = words[index + 1] ?? word;
      return [[word, next], [word, word], ['', word], [word, '']] as const;
    }),
  ];
  const texts = slots.filter((slot) => slot.decl.kind === 'string');
  quoting(texts, brackets, making, put, sorts);
  for (const slot of slots) {
    const holders = KINDS[slot.decl.kind]?.holds?.(slot.decl, making) ?? [];
    const [plain, ...others] = holders;
    if (plain === undefined) {
      continue;
    }
    sorts.add(
      NAMED,
      { limit: MAX_NAMED },
      names.map((name) => () => put(making.base(), slot, plain([name, 'a', name]))),
    );
    for (const text of texts.filter((other) => apart(other.path, slot.path))) {
      /** `text` holds `key` or a short text between the brackets, and `slot` holds that too. */
      const holding = (hold: Holder, [open, close]: readonly [string, string], key?: string) => () => {
        const short = making
          .values(TEXT)
          .map((value) => decode(value) as string)
          .filter((value) => value !== '' && value.length < 20);
        const [first = 'a', other = 'b'] = short;
        const held = key ?? first;
        const twice = `${open}${held}${close} ${open}${held}${close}`;
        return put(put(making.base(), slot, hold([held, other])), text, encode(twice, TEXT));
      };
      sorts.add(
        brackets,
        { limit: MAX_HOLDING },
        brackets.flatMap((bracket) => [
          holding(plain, bracket),
          holding(plain, bracket, HELD_SPECIAL),
          ...others.map((hold) => holding(hold, bracket)),
        ]),
      );
    }
  }
}

/** Where a value stands among others, as elements of a collection: `x` is the value, the rest differ. */
const AMONG = ['xo', 'ox', 'xox', 'x', 'op'];
const CONTAINED = {};

/** The value of one position held by the collection of another, and collections that do not hold it. */
function contained(slots: Slot[], making: Making, put: Put, near: () => Encoded[], sorts: Sorts): void {
  for (const slot of slots) {
    for (const { type, build } of KINDS[slot.decl.kind]?.members?.(slot.decl, making) ?? []) {
      const types = armsOf(type);
      for (const inner of slots) {
        if (!apart(inner.path, slot.path) || !types.some((arm) => alike(arm, inner.decl))) {
          continue;
        }
        const values = making.values(inner.decl);
        const makers = values.flatMap((value) =>
          AMONG.map((shape) => () => {
            const [o = value, p = o] = values.filter((other) => other !== value);
            const items = Array.from(shape, (letter) => (letter === 'x' ? value : letter === 'o' ? o : p));
            return put(put(near(), slot, build(items)), inner, value);
          }),
        );
        sorts.add(CONTAINED, { limit: MAX_HOLDING, even: true }, makers);
      }
    }
  }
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
    return index === third && index !== from ? (READ_BY_REPLACE[Math.floor(random() * READ_BY_REPLACE.length)] as string) : text;
  });
}
