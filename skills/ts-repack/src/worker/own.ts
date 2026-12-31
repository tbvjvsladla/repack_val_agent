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

/**
 * Whether writing a value down says all a caller can see of it, without running any of its code: no accessor,
 * symbol, hidden property, hole, proxy or class of its own anywhere inside.
 */
function isPlain(value: unknown, inside = new Set<object>()): boolean {
  if (typeof value !== 'object' || value === null) {
    return typeof value !== 'function' && typeof value !== 'symbol';
  }
  if (inside.has(value) || types.isProxy(value)) {
    return false;
  }
  const within = new Set(inside).add(value);
  const keys = Reflect.ownKeys(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  const each = (items: Iterable<unknown>): boolean => Array.from(items).every((item) => isPlain(item, within));
  if (prototype === Map.prototype) {
    const map = value as Map<unknown, unknown>;
    return keys.length === 0 && each(map.keys()) && each(map.values());
  }
  if (prototype === Set.prototype) {
    return keys.length === 0 && each(value as Set<unknown>);
  }
  if (prototype === Uint8Array.prototype) {
    return keys.length === (value as Uint8Array).length;
  }
  const entries = Array.isArray(value) ? keys.filter((key) => key !== 'length') : keys;
  const known = Array.isArray(value)
    ? prototype === Array.prototype && entries.length === value.length
    : prototype === Object.prototype;
  return known && entries.every((key) => isData(value, key) && isPlain(Reflect.get(value, key), within));
}

/** The own properties of a thrown error in their order, read from their descriptors: no getter is called. */
export function ownProperties(thrown: Error, encode: (value: unknown) => Encoded): OwnProperty[] {
  return Reflect.ownKeys(thrown)
    .filter((key) => !LEFT_OUT.has(key))
    .map((key): OwnProperty => {
      const descriptor = Reflect.getOwnPropertyDescriptor(thrown, key) as PropertyDescriptor;
      const property: OwnProperty = { name: String(key), ...(descriptor.enumerable ? {} : { hidden: true }) };
      if (typeof key === 'string' && 'value' in descriptor && isPlain(descriptor.value)) {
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
