// Whether the comparison of module state sees all the state a value holds (references/engine.md
// section 8). The value is walked without running any of its code, and only the listed kinds pass.
import { types } from 'node:util';

const { apply, ownKeys, getOwnPropertyDescriptor, getPrototypeOf } = Reflect;
const { hasOwn } = Object;
const { isArray } = Array;
const { isProxy, isMap, isSet, isDate, isRegExp, isTypedArray, isArrayBuffer } = types;
const SetOf = Set;
const { has, add } = Set.prototype;
const setForEach = Set.prototype.forEach;
const mapForEach = Map.prototype.forEach;
const arrayPrototype = Array.prototype;
const objectPrototype = Object.prototype;
const mapPrototype = Map.prototype;
const setPrototype = Set.prototype;
const datePrototype = Date.prototype;
const patternPrototype = RegExp.prototype;
const bufferPrototype = ArrayBuffer.prototype;

const TYPED = new SetOf<unknown>(
  Object.getOwnPropertyNames(globalThis)
    .filter((name) => /^(Big)?(Int|Uint|Float)\d+(Clamped)?Array$/.test(name))
    .map((name) => (globalThis as unknown as Record<string, { prototype: unknown }>)[name]?.prototype),
);
/** Objects that keep state where no property shows it and that a changed prototype would disguise. */
const OPAQUE = [
  'isWeakMap', 'isWeakSet', 'isWeakRef', 'isMapIterator', 'isSetIterator', 'isGeneratorObject', 'isPromise',
  'isDataView', 'isSharedArrayBuffer', 'isBoxedPrimitive', 'isNativeError', 'isArgumentsObject', 'isExternal',
  'isModuleNamespaceObject',
].flatMap((name) => {
  // Not every release of Node has each of these.
  const test = (types as unknown as Record<string, ((value: unknown) => boolean) | undefined>)[name];
  return test === undefined ? [] : [test];
});

/** What a value outside the list is, for a message. */
function kindOf(value: object): string {
  const prototype = getPrototypeOf(value);
  const made: unknown = prototype === null ? undefined : getOwnPropertyDescriptor(prototype, 'constructor')?.value;
  const name: unknown = typeof made === 'function' ? getOwnPropertyDescriptor(made, 'name')?.value : undefined;
  return typeof name === 'string' && name !== '' && name !== 'Object' ? `an object of ${name}` : 'an object of an unknown kind';
}

function listed(value: object): boolean {
  for (let index = 0; index < OPAQUE.length; index += 1) {
    if ((OPAQUE[index] as (found: unknown) => boolean)(value)) {
      return false;
    }
  }
  const prototype = getPrototypeOf(value);
  if (isArray(value)) {
    return prototype === arrayPrototype;
  }
  if (isMap(value)) {
    return prototype === mapPrototype;
  }
  if (isSet(value)) {
    return prototype === setPrototype;
  }
  if (isDate(value)) {
    return prototype === datePrototype;
  }
  if (isRegExp(value)) {
    return prototype === patternPrototype;
  }
  if (isTypedArray(value)) {
    return apply(has, TYPED, [prototype]) as boolean;
  }
  if (isArrayBuffer(value)) {
    return prototype === bufferPrototype;
  }
  return prototype === objectPrototype || prototype === null;
}

/** The first thing reachable from `root` whose state the comparison cannot see, or null. */
export function unseen(root: unknown): string | null {
  const seen = new SetOf<unknown>();
  const pending: unknown[] = [root];
  let count = 1;
  const push = (value: unknown): void => {
    pending[count++] = value;
  };
  while (count > 0) {
    const value = pending[--count];
    if (typeof value === 'function') {
      return 'a function';
    }
    if (typeof value !== 'object' || value === null || apply(has, seen, [value])) {
      continue;
    }
    apply(add, seen, [value]);
    if (isProxy(value)) {
      return 'a Proxy';
    }
    if (!listed(value)) {
      return kindOf(value);
    }
    const keys = ownKeys(value);
    // The indices of a typed array are numbers.
    const typed = isTypedArray(value);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index] as string | symbol;
      if (typed && typeof key === 'string' && /^\d+$/.test(key)) {
        continue;
      }
      const descriptor = getOwnPropertyDescriptor(value, key) as PropertyDescriptor;
      if (!hasOwn(descriptor, 'value')) {
        return 'an accessor property';
      }
      push(descriptor.value);
    }
    if (isMap(value)) {
      apply(mapForEach, value, [(item: unknown, key: unknown) => (push(key), push(item))]);
    } else if (isSet(value)) {
      apply(setForEach, value, [push]);
    }
  }
  return null;
}
