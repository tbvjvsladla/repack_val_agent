// What the blocks of a connected JavaScript original call (references/engine.md section 10). `enable` writes it
// as `<unit>/connect.ts`, which is loaded into the user's process, so it imports nothing.

type Callable = (...args: unknown[]) => unknown;
/** The classes the original threw, by the names the port's errors carry. */
type Classes = () => Record<string, { prototype: object }>;

/** What a function says about itself, which the port's function need not. */
const OWN = new Set<PropertyKey>(['length', 'name', 'prototype', 'arguments', 'caller']);

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === 'object' || typeof value === 'function') && value !== null && 'then' in value && typeof value.then === 'function';

const isAsync = (value: Callable): boolean => value.constructor?.name === 'AsyncFunction';

/** The function that stands where `original` stood and runs `port`: `port` itself when it already looks the same. */
export function wrap(original: Callable, port: Callable, classes?: Classes): Callable {
  const extra = Reflect.ownKeys(original).filter((key) => !OWN.has(key));
  const later = isAsync(original);
  const looksSame = port.name === original.name && port.length === original.length && (!later || isAsync(port));
  if (classes === undefined && extra.length === 0 && looksSame) {
    return port;
  }
  const restore = (error: unknown): unknown => {
    if (classes !== undefined && error instanceof Error) {
      const known = classes();
      const { name } = error;
      const kind = Object.hasOwn(known, name) ? (known[name] as Function) : undefined;
      // An object of the class already keeps what its own prototype adds, as an error of Node does.
      const prototype = kind === undefined || (error.constructor === kind && error instanceof kind) ? undefined : (kind.prototype as object);
      if (prototype !== undefined && Object.getPrototypeOf(error) !== prototype) {
        Object.setPrototypeOf(error, prototype);
        // The port may have taken the name from the prototype it had.
        if (error.name !== name) {
          Object.defineProperty(error, 'name', { value: name, writable: true, configurable: true });
        }
      }
    }
    return error;
  };
  const direct = function (this: unknown, ...args: unknown[]): unknown {
    try {
      const result = Reflect.apply(port, this, args);
      return classes !== undefined && isThenable(result)
        ? result.then(undefined, (error: unknown) => {
            throw restore(error);
          })
        : result;
    } catch (error: unknown) {
      throw restore(error);
    }
  };
  // An async original stays one: what the port throws at once then rejects, as it did there.
  const awaited = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
    try {
      return await Reflect.apply(port, this, args);
    } catch (error: unknown) {
      throw restore(error);
    }
  };
  const connected: Callable = later ? awaited : direct;
  for (const key of extra) {
    Object.defineProperty(connected, key, Object.getOwnPropertyDescriptor(original, key) as PropertyDescriptor);
  }
  Object.defineProperty(connected, 'name', { value: original.name, configurable: true });
  Object.defineProperty(connected, 'length', { value: original.length, configurable: true });
  return connected;
}

/**
 * Gives every export of a CommonJS module that holds the function the last statement put there the new one.
 * `key` names that export; `null` is `module.exports` itself.
 */
export function swap(module: { exports: unknown }, key: string | null, port: Callable, classes?: Classes): void {
  const before = (key === null ? module.exports : Reflect.get(Object(module.exports), key)) as Callable;
  const after = wrap(before, port, classes);
  if (module.exports === before) {
    module.exports = after;
    return;
  }
  const exported = Object(module.exports) as Record<PropertyKey, unknown>;
  for (const name of Reflect.ownKeys(exported)) {
    if (exported[name] === before) {
      // This file is a module, so an export that cannot be replaced throws.
      exported[name] = after;
    }
  }
}
