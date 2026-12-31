// The kinds of objects whose state the comparison of module state sees in full (references/engine.md
// section 8). `state.ts` walks the values and asks here about each object, without running its code.
import { types } from 'node:util';

const { getOwnPropertyDescriptor, getPrototypeOf } = Reflect;
const { isArray } = Array;
const { isProxy, isMap, isSet, isDate, isRegExp, isTypedArray, isArrayBuffer } = types;
const SetOf = Set;
const { has } = Set.prototype;
const { apply } = Reflect;
const arrayPrototype = Array.prototype;
const objectPrototype = Object.prototype;
const mapPrototype = Map.prototype;
const setPrototype = Set.prototype;
const datePrototype = Date.prototype;
const patternPrototype = RegExp.prototype;
const bufferPrototype = ArrayBuffer.prototype;
/** What the `prototype` of a generator function inherits from: an ordinary object with no state of its own. */
const generatorPrototypes = [function* () {}, async function* () {}].map((made) => getPrototypeOf(made.prototype));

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
export function kindOf(value: object): string {
  const prototype = getPrototypeOf(value);
  const made: unknown = prototype === null ? undefined : getOwnPropertyDescriptor(prototype, 'constructor')?.value;
  const name: unknown = typeof made === 'function' ? getOwnPropertyDescriptor(made, 'name')?.value : undefined;
  return typeof name === 'string' && name !== '' && name !== 'Object' ? `an object of ${name}` : 'an object of an unknown kind';
}

/** Whether an object keeps state where its properties do not show it, apart from what `contents` reads. */
export function isOpaque(value: object): boolean {
  for (let index = 0; index < OPAQUE.length; index += 1) {
    if ((OPAQUE[index] as (found: unknown) => boolean)(value)) {
      return true;
    }
  }
  return false;
}

/** Whether the object is not an ordinary one: its class is told by more than its prototype. */
export const isExotic = (value: object): boolean =>
  isArray(value) ||
  isMap(value) ||
  isSet(value) ||
  isDate(value) ||
  isRegExp(value) ||
  isTypedArray(value) ||
  isArrayBuffer(value);

/** Whether a built-in kind or a plain object, each with the prototype it was made with. */
export function listed(value: object): boolean {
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
  return (
    prototype === objectPrototype || prototype === null || prototype === generatorPrototypes[0] || prototype === generatorPrototypes[1]
  );
}

