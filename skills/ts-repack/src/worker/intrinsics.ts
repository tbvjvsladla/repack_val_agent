// Detects that loaded code replaced a built-in, so that what the worker then observes cannot be trusted
// (references/engine.md section 7.3). Everything used here is taken before that code is loaded.
const { ownKeys, getOwnPropertyDescriptor, defineProperty, deleteProperty } = Reflect;
const { is } = Object;

const NAMES = [
  'Object', 'Function', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Math', 'JSON', 'Reflect', 'Date',
  'RegExp', 'Error', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError', 'AggregateError',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'Proxy', 'ArrayBuffer', 'DataView', 'Uint8Array', 'Buffer', 'TextEncoder',
  'TextDecoder', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'structuredClone',
];
/** Ordinary code may set this one. */
const IGNORED = 'stackTraceLimit';

interface Property {
  owner: object;
  label: string;
  key: PropertyKey;
  descriptor: PropertyDescriptor | undefined;
}

interface Snapshot {
  owner: object;
  label: string;
  keys: (string | symbol)[];
  properties: Property[];
}

function propertiesOf(owner: object, label: string): Snapshot {
  const keys = ownKeys(owner);
  const properties = keys
    .filter((key) => key !== IGNORED)
    .map((key) => ({ owner, label, key, descriptor: getOwnPropertyDescriptor(owner, key) }));
  return { owner, label, keys, properties };
}

const sameDescriptor = (a: PropertyDescriptor | undefined, b: PropertyDescriptor | undefined): boolean =>
  a !== undefined && b !== undefined && is(a.value, b.value) && a.get === b.get && a.set === b.set;

/** The built-ins as they are now; `restore` puts back what changed and names it. */
export function guardIntrinsics(): { restore: () => string } {
  const globals: Property[] = NAMES.map((name) => ({
    owner: globalThis,
    label: 'globalThis',
    key: name,
    descriptor: getOwnPropertyDescriptor(globalThis, name),
  }));
  const owners = new Map<object, string>();
  for (const name of NAMES) {
    const value: unknown = (globalThis as unknown as Record<string, unknown>)[name];
    if (typeof value !== 'function' && typeof value !== 'object') {
      continue;
    }
    owners.set(value as object, name);
    const prototype = (value as { prototype?: unknown }).prototype;
    if (typeof prototype === 'object' && prototype !== null) {
      owners.set(prototype, `${name}.prototype`);
    }
  }
  const typed = Object.getPrototypeOf(Uint8Array) as { prototype: object };
  owners.set(typed, 'TypedArray').set(typed.prototype, 'TypedArray.prototype');
  for (const [iterable, label] of [[[], 'ArrayIterator'], [new Map(), 'MapIterator'], [new Set(), 'SetIterator']] as const) {
    owners.set(Object.getPrototypeOf(iterable[Symbol.iterator]()) as object, label);
  }
  const snapshots = Array.from(owners, ([owner, label]) => propertiesOf(owner, label));
  snapshots[snapshots.length] = { owner: globalThis, label: '', keys: [], properties: globals };

  return {
    // Indexed loops only: the array methods and iterators may be what was replaced.
    restore() {
      let changed = '';
      const put = (property: Property): void => {
        const { owner, key, descriptor } = property;
        if (sameDescriptor(getOwnPropertyDescriptor(owner, key), descriptor)) {
          return;
        }
        changed += `${changed === '' ? '' : ', '}${property.label}.${typeof key === 'symbol' ? 'symbol' : key}`;
        if (descriptor !== undefined && !defineProperty(owner, key, descriptor)) {
          throw new Error(`cannot restore a built-in the code replaced: ${changed}`);
        }
      };
      for (let index = 0; index < snapshots.length; index += 1) {
        const snapshot = snapshots[index] as Snapshot;
        const { properties, keys, owner } = snapshot;
        for (let at = 0; at < properties.length; at += 1) {
          put(properties[at] as Property);
        }
        if (owner === globalThis) {
          continue;
        }
        const now = ownKeys(owner);
        for (let at = 0; at < now.length; at += 1) {
          const key = now[at] as string | symbol;
          let known = key === IGNORED;
          for (let other = 0; other < keys.length && !known; other += 1) {
            known = keys[other] === key;
          }
          if (!known) {
            changed += `${changed === '' ? '' : ', '}${snapshot.label}.${typeof key === 'symbol' ? 'symbol' : key}`;
            if (!deleteProperty(owner, key)) {
              throw new Error(`cannot remove what the code added to a built-in: ${changed}`);
            }
          }
        }
      }
      return changed;
    },
  };
}
