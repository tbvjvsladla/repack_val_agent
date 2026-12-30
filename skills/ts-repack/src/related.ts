// Inputs whose values stand in a relation to each other (references/engine.md section 6): a text holds,
// repeats or respells another, two collections hold the same in another order, two numbers are almost equal.
// Values chosen one by one for each position seldom meet in such a way. `slots.ts` says which positions
// there are, `pairs.ts` what stands in a relation for each kind; here the two are combined.
import { KINDS, OBJECT_NAMES, SPECIAL_REPLACEMENTS, type Group, type Make, type Source } from './pairs.ts';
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
/** The most inputs of all relations together for a target. */
export const MAX_RELATED = 240;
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

/** Collects the makers of each sort of each kind: one sort for all the positions it applies to. */
class Sorts {
  #sorts = new Map<object, Sort>();

  add(sort: object, limit: number, makers: Make<Encoded[]>[]): void {
    const held = this.#sorts.get(sort);
    if (held === undefined) {
      this.#sorts.set(sort, { limit, makers });
    } else {
      held.makers.push(...makers);
    }
  }

  /** The chosen inputs; each limit shrinks alike when all together would be more than `MAX_RELATED`. */
  chosen(random: Random): Encoded[][] {
    const sorts = [...this.#sorts.values()];
    const wanted = sorts.reduce((sum, { limit, makers }) => sum + Math.min(limit, makers.length), 0);
    const share = Math.min(1, MAX_RELATED / wanted);
    return sorts.flatMap(({ limit, makers }) =>
      atMost(makers, Math.floor(Math.min(limit, makers.length) * share), random).map((make) => make()),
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
  /** The pairs of the kind, each put into the arguments by each of `ways`; the `used` slots are theirs. */
  const pairs = (decl: TypeDecl, ways: ((left: Encoded, right: Encoded) => Encoded[])[], used: Slot[]): void => {
    const kind = KINDS[decl.kind];
    for (const group of kind?.pairs ?? []) {
      const makers = group.makers(decl, making).flatMap((make) =>
        ways.map((way) => () => {
          const args = way(...make());
          return kind?.beside === undefined ? args : beside(args, kind.beside, used);
        }),
      );
      sorts.add(group, group.limit, makers);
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
      sorts.add(group, group.limit, group.makers(slot.decl, making).map((make) => () => put(near(), slot, make())));
    }
  }
  held(slots, making, put, sorts);
  return sorts
    .chosen(making.random)
    .filter((args) => args.every((value, index) => conforms(value, types[index] as TypeDecl)));
}

/**
 * The texts that collections hold: names as their elements or keys, and a text beside them that holds one of
 * those between constants of the original, on both sides, on one and without.
 */
function held(slots: Slot[], making: Making, put: Put, sorts: Sorts): void {
  const { words } = making;
  const brackets = [
    ['', ''],
    ...words.flatMap((word, index) => {
      const next = words[index + 1] ?? word;
      return [[word, next], [word, word], ['', word], [word, '']];
    }),
  ] as const;
  const texts = slots.filter((slot) => slot.decl.kind === 'string');
  for (const slot of slots) {
    const build = KINDS[slot.decl.kind]?.holds?.(slot.decl, making);
    if (build === undefined) {
      continue;
    }
    sorts.add(
      OBJECT_NAMES,
      MAX_NAMED,
      OBJECT_NAMES.map((name) => () => put(making.base(), slot, build([name, 'a', name]))),
    );
    for (const text of texts.filter((other) => apart(other.path, slot.path))) {
      sorts.add(
        brackets,
        MAX_HOLDING,
        brackets.map(([open, close]) => () => {
          const short = making
            .values(TEXT)
            .map((value) => decode(value) as string)
            .filter((value) => value !== '' && value.length < 20);
          const [key = 'a', other = 'b'] = short;
          const twice = `${open}${key}${close} ${open}${key}${close}`;
          return put(put(making.base(), slot, build([key, other])), text, encode(twice, TEXT));
        }),
      );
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
    return index === third && index !== from ? (SPECIAL_REPLACEMENTS[Math.floor(random() * 4)] as string) : text;
  });
}
