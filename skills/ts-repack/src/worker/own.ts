// What a thrown `Error` carries besides its name and message (references/engine.md section 4).
import { types } from 'node:util';
import type { Encoded, OwnProperty } from '../schema.ts';
import { UnsupportedValueError } from '../values.ts';

/** `name` and `message` are compared as such; the chain of causes and the stack are not carried over. */
const LEFT_OUT = new Set<string | symbol>(['name', 'message', 'stack', 'cause']);

/** Whether an entry of a value is an enumerable data property under a string. */
function isData(value: object, key: string | symbol): boolean {
  const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
  return typeof key === 'string' && descriptor?.enumerable === true && 'value' in descriptor;
}

/** A value deeper than this, or with more entries, counted wherever they are held, is not written down. */
const MOST_LEVELS = 200;
const MOST_ENTRIES = 100_000;

/** How much writing a value down takes. */
interface Size {
  levels: number;
  entries: number;
}

const PRIMITIVE: Size = { levels: 0, entries: 1 };

/** What the value holds, or undefined when writing that down would not say all a caller can see of it. */
function held(value: object): unknown[] | undefined {
  const keys = Reflect.ownKeys(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype === Map.prototype) {
    return keys.length === 0 ? [...(value as Map<unknown, unknown>)].flat() : undefined;
  }
  if (prototype === Set.prototype) {
    return keys.length === 0 ? [...(value as Set<unknown>)] : undefined;
  }
  if (prototype === Uint8Array.prototype) {
    return keys.length === (value as Uint8Array).length ? [] : undefined;
  }
  const entries = Array.isArray(value) ? keys.filter((key) => key !== 'length') : keys;
  const known = Array.isArray(value)
    ? prototype === Array.prototype && entries.length === value.length
    : prototype === Object.prototype;
  return known && entries.every((key) => isData(value, key)) ? entries.map((key) => Reflect.get(value, key)) : undefined;
}

/**
 * The size of a value that writing it down says all about, without running any of its code: no accessor,
 * symbol, hidden property, hole, proxy or class of its own anywhere inside. Undefined for any other value
 * and for one that is too large. Each object is read once, however often it is held.
 */
function sizeOf(value: unknown, known = new Map<object, Size>(), inside = new Set<object>()): Size | undefined {
  if (typeof value !== 'object' || value === null) {
    return typeof value === 'function' || typeof value === 'symbol' ? undefined : PRIMITIVE;
  }
  const found = known.get(value);
  if (found !== undefined) {
    return found;
  }
  if (inside.has(value) || inside.size >= MOST_LEVELS || types.isProxy(value)) {
    return undefined;
  }
  const items = held(value);
  if (items === undefined) {
    return undefined;
  }
  const size = { levels: 1, entries: 1 };
  inside.add(value);
  for (const item of items) {
    const part = sizeOf(item, known, inside);
    if (part === undefined) {
      return undefined;
    }
    size.levels = Math.max(size.levels, part.levels + 1);
    size.entries += part.entries;
    if (size.levels > MOST_LEVELS || size.entries > MOST_ENTRIES) {
      return undefined;
    }
  }
  inside.delete(value);
  known.set(value, size);
  return size;
}

/** The own properties of a thrown error in their order, read from their descriptors: no getter is called. */
export function ownProperties(thrown: Error, encode: (value: unknown) => Encoded): OwnProperty[] {
  return Reflect.ownKeys(thrown)
    .filter((key) => !LEFT_OUT.has(key))
    .map((key): OwnProperty => {
      const descriptor = Reflect.getOwnPropertyDescriptor(thrown, key) as PropertyDescriptor;
      const property: OwnProperty = { name: String(key), ...(descriptor.enumerable ? {} : { hidden: true }) };
      if (typeof key === 'string' && 'value' in descriptor && sizeOf(descriptor.value) !== undefined) {
        try {
          return { ...property, value: encode(descriptor.value) };
        } catch (error: unknown) {
          if (!(error instanceof UnsupportedValueError)) {
            throw error;
          }
        }
      }
      return { ...property, opaque: true };
    });
}
