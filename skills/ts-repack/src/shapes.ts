// The encoded forms of the containers, shared by the input generator and the mutation of examples.
import type { Encoded, TypeDecl } from './schema.ts';
import { canonical } from './values.ts';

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
