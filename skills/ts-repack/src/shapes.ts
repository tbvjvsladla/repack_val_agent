// The encoded forms of the containers, shared by the input generator and the mutation of examples.
import type { Encoded, TypeDecl } from './schema.ts';
import { canonical, encode } from './values.ts';

export function unique(values: Encoded[]): Encoded[] {
  return [...new Map(values.map((value) => [canonical(value), value])).values()];
}

export function sortByKey<T>(items: T[], key: (item: T) => Encoded): T[] {
  return items.toSorted((left, right) => {
    const a = canonical(key(left));
    const b = canonical(key(right));
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** The key type of a map; an `object` has string keys. */
export function keyTypeOf(decl: TypeDecl & { kind: 'object' | 'dict' }): TypeDecl {
  return decl.kind === 'dict' ? decl.keys : { kind: 'string' };
}

export function listValue(decl: TypeDecl & { kind: 'list' }, items: Encoded[]): Encoded {
  return decl.tuple ? { $tuple: items } : items;
}

/** A set as `values.ts` encodes it: unique elements in canonical order. */
export function setValue(items: Encoded[]): Encoded {
  return { $set: sortByKey(unique(items), (item) => item) };
}

/** A map from entries in insertion order; a repeated key keeps its first entry. */
export function mapValue(decl: TypeDecl & { kind: 'object' | 'dict' }, entries: [Encoded, Encoded][]): Encoded {
  const byKey = new Map<string, [Encoded, Encoded]>();
  for (const entry of entries) {
    const text = canonical(entry[0]);
    if (!byKey.has(text)) {
      byKey.set(text, entry);
    }
  }
  const distinct = [...byKey.values()];
  if (decl.kind === 'object') {
    // Property names are plain JSON strings, so a tagged (ill-formed) string cannot be one.
    return {
      $object: distinct.flatMap(([key, value]): [string, Encoded][] => (typeof key === 'string' ? [[key, value]] : [])),
    };
  }
  return { $dict: decl.ordered ? distinct : sortByKey(distinct, ([key]) => key) };
}

function isDistinct(values: Encoded[]): boolean {
  return unique(values).length === values.length;
}

function inRange(value: bigint | number, min: bigint | number | undefined, max: bigint | number | undefined): boolean {
  return (min === undefined || value >= min) && (max === undefined || value <= max);
}

/**
 * Whether an encoded value is one of the declared type all the way down: elements, keys, fields, the arm of
 * a union, ranges and literals. The strings of a plain `object`'s keys are not looked into.
 */
export function conforms(value: Encoded, decl: TypeDecl): boolean {
  if (decl.kind === 'union') {
    return decl.anyOf.some((arm) => conforms(value, arm));
  }
  if (decl.kind === 'literal') {
    return canonical(value) === canonical(encode(decl.value, decl));
  }
  if (decl.kind === 'null') {
    return value === null;
  }
  if (typeof value !== 'object' || value === null) {
    switch (decl.kind) {
      case 'bool':
        return typeof value === 'boolean';
      case 'int':
        return Number.isSafeInteger(value) && !Object.is(value, -0) && inRange(value as number, decl.min, decl.max);
      case 'float':
        // An integral number is tagged, or a Python original would be given an int (engine.md 2.3).
        return typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value);
      case 'string':
        return typeof value === 'string';
      default:
        return false;
    }
  }
  const all = (items: Encoded[], type: TypeDecl): boolean => items.every((item) => conforms(item, type));
  if (Array.isArray(value)) {
    return decl.kind === 'list' && decl.tuple !== true && all(value, decl.items);
  }
  switch (decl.kind) {
    case 'undefined':
      return '$undefined' in value;
    case 'float':
      return '$float' in value;
    case 'string':
      return '$utf16' in value;
    case 'bytes':
      return '$bytes' in value;
    case 'bigint':
      return (
        '$bigint' in value &&
        inRange(
          BigInt(value.$bigint),
          decl.min === undefined ? undefined : BigInt(decl.min),
          decl.max === undefined ? undefined : BigInt(decl.max),
        )
      );
    case 'list':
      return decl.tuple === true && '$tuple' in value && all(value.$tuple, decl.items);
    case 'tuple':
      return (
        '$tuple' in value &&
        value.$tuple.length === decl.items.length &&
        decl.items.every((item, index) => conforms(value.$tuple[index] as Encoded, item))
      );
    case 'set':
      return '$set' in value && all(value.$set, decl.items) && isDistinct(value.$set);
    case 'record': {
      if (!('$object' in value)) {
        return false;
      }
      const given = new Map(value.$object);
      return (
        given.size === value.$object.length &&
        value.$object.every(([name]) => decl.fields.some((field) => field.name === name)) &&
        decl.fields.every((field) => {
          const item = given.get(field.name);
          return item === undefined ? field.optional === true : conforms(item, field.type);
        })
      );
    }
    case 'object':
      return '$object' in value && value.$object.every(([name, item]) => typeof name === 'string' && conforms(item, decl.values));
    case 'dict':
      return (
        '$dict' in value &&
        value.$dict.every(([key, item]) => conforms(key, decl.keys) && conforms(item, decl.values)) &&
        isDistinct(value.$dict.map(([key]) => key))
      );
    default:
      return false;
  }
}
