// New inputs made by changing an example a little: a recorded input, or one a person gave
// (references/engine.md section 6). The form of a value comes from the example, not from the engine.
import type { Encoded, TypeDecl } from './schema.ts';
import { conforms, keyTypeOf, listValue, mapValue, setValue } from './shapes.ts';
import { decode, encode } from './values.ts';

type Random = () => number;

/** What one change draws from. `character` gives one new character of a text. */
export interface Change {
  random: Random;
  character: () => string;
}

/** The longest text or list a change makes. */
const LONGEST = 400;

function pick<T>(random: Random, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)] as T;
}

/** Leaves out, repeats, swaps, replaces or inserts an element, or joins or splices with another sequence. */
function changeSequence<T>(change: Change, items: T[], donor: T[], fresh: () => T): T[] {
  const { random } = change;
  const at = Math.floor(random() * Math.max(items.length, 1));
  const end = at + 1 + Math.floor(random() * 3);
  switch (Math.floor(random() * 8)) {
    case 0:
      return items.toSpliced(at, random() < 0.5 ? 1 : end - at);
    case 1:
      return items.toSpliced(at, 0, ...items.slice(at, end));
    case 2: {
      const other = Math.floor(random() * items.length);
      const left = items[at];
      const right = items[other];
      return left === undefined || right === undefined ? items : items.with(at, right).with(other, left);
    }
    case 3:
      return items.length === 0 ? [fresh()] : items.with(at, donor.length > 0 ? pick(random, donor) : fresh());
    case 4:
      return items.toSpliced(at, 0, fresh());
    case 5:
      return items.length === 0 ? donor : items.with(at, fresh());
    case 6:
      return random() < 0.5 ? [...items, ...donor] : [...items.slice(0, at), ...donor.slice(at)];
    default:
      return random() < 0.5 ? [...items, ...items] : items.slice(0, at);
  }
}

function changeNumber(random: Random, value: number, donor: number): number {
  return pick(random, [value + 1, value - 1, -value, value * 2, Math.trunc(value / 2), donor, value + donor]);
}

function text(value: Encoded): string {
  return decode(value) as string;
}

function items(value: Encoded | undefined): Encoded[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (typeof value !== 'object' || value === null) {
    return [];
  }
  return '$tuple' in value ? value.$tuple : '$set' in value ? value.$set : [];
}

function entries(value: Encoded | undefined): [Encoded, Encoded][] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return [];
  }
  return '$object' in value ? value.$object : '$dict' in value ? value.$dict : [];
}

/**
 * A value of the type that differs a little from `value`, or `value` itself where the type leaves nothing
 * to change. `value` is of the type. `donor` is a value from another example; where it is not of the type,
 * it is not used.
 */
export function changed(change: Change, decl: TypeDecl, value: Encoded, given: Encoded): Encoded {
  const { random, character } = change;
  const donor = conforms(given, decl) ? given : value;
  switch (decl.kind) {
    case 'bool':
      return value !== true;
    case 'string': {
      const from = Array.from(text(value));
      const other = Array.from(text(donor));
      const made = changeSequence(change, from, other, character).slice(0, LONGEST);
      return encode(made.join(''), decl);
    }
    case 'bytes': {
      const bytes = (of: Encoded): number[] => [...(decode(of) as Uint8Array)];
      const byte = (): number => pick(random, [...Buffer.from(character())]);
      return encode(Uint8Array.from(changeSequence(change, bytes(value), bytes(donor), byte).slice(0, LONGEST)), decl);
    }
    case 'int': {
      // Adding zero turns the -0 that a negation or a truncation gives into 0.
      const made = changeNumber(random, value as number, donor as number) + 0;
      return conforms(made, decl) ? made : value;
    }
    case 'bigint': {
      const big = (of: Encoded): bigint => decode(of) as bigint;
      const from = big(value);
      const next = pick(random, [from + 1n, from - 1n, -from, from * 2n, from / 2n, big(donor)]);
      const made = encode(next, { kind: 'bigint' });
      return conforms(made, decl) ? made : value;
    }
    case 'float': {
      const real = (of: Encoded): number => decode(of) as number;
      return encode(changeNumber(random, real(value), real(donor)), decl);
    }
    case 'union': {
      const arm = decl.anyOf.find((entry) => conforms(value, entry));
      return arm === undefined ? donor : changed(change, arm, value, donor);
    }
    case 'list':
    case 'set': {
      const from = items(value);
      const other = items(donor);
      const one = from.length > 0 ? pick(random, from) : other[0];
      let made: Encoded[];
      if (one !== undefined && random() < 0.4) {
        const at = Math.floor(random() * Math.max(from.length, 1));
        const element = changed(change, decl.items, from[at] ?? one, one);
        made = from.length === 0 ? [element] : from.with(at, element);
      } else {
        made = changeSequence(change, from, other, () => (one === undefined ? [] : changed(change, decl.items, one, one)));
        made = one === undefined ? from : made.slice(0, LONGEST);
      }
      return decl.kind === 'set' ? setValue(made) : listValue(decl, made);
    }
    case 'tuple':
    case 'record': {
      const slots = decl.kind === 'tuple' ? decl.items : decl.fields.map((field) => field.type);
      const fieldValue = (of: Encoded, index: number): Encoded | undefined => {
        if (decl.kind === 'tuple') {
          return items(of)[index];
        }
        const name = decl.fields[index]?.name;
        return entries(of).find(([key]) => key === name)?.[1];
      };
      const at = Math.floor(random() * slots.length);
      const slot = slots[at];
      const current = fieldValue(value, at);
      if (slot === undefined || current === undefined) {
        return donor;
      }
      // Another field declared alike makes equal values meet.
      const declared = JSON.stringify(slot);
      const twin = slots.findIndex((entry, index) => index !== at && JSON.stringify(entry) === declared);
      const equal = random() < 0.25 ? fieldValue(value, twin) : undefined;
      const made = equal ?? changed(change, slot, current, fieldValue(donor, at) ?? current);
      if (decl.kind === 'tuple') {
        return { $tuple: items(value).with(at, made) };
      }
      const name = decl.fields[at]?.name;
      return { $object: entries(value).map(([key, old]) => [key as string, key === name ? made : old]) };
    }
    case 'object':
    case 'dict': {
      const from = entries(value);
      const other = entries(donor);
      const at = Math.floor(random() * from.length);
      const entry = from[at];
      if (entry !== undefined && random() < 0.6) {
        const made = changed(change, decl.values, entry[1], other[0]?.[1] ?? entry[1]);
        return mapValue(decl, from.with(at, [entry[0], made]));
      }
      const added = other.length > 0 ? [...from, pick(random, other)] : from.toReversed();
      const key = keyTypeOf(decl).kind === 'string' && entry !== undefined && random() < 0.5;
      return mapValue(decl, key ? from.with(at, [character(), entry[1]]) : random() < 0.5 ? from.slice(1) : added);
    }
    default:
      return value;
  }
}
