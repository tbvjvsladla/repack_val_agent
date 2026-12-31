// Compares the module state of loaded code before and after its calls (references/engine.md
// section 8). Everything used here is taken before that code is loaded.
import { randomBytes } from 'node:crypto';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { inspect, types } from 'node:util';
import type { Texts, Watched } from '../watch.ts';
import { isExotic, isOpaque, kindOf, listed } from './visible.ts';

const { apply, ownKeys, getOwnPropertyDescriptor, getPrototypeOf, defineProperty } = Reflect;
const { hasOwn, is, isExtensible } = Object;
const { isProxy, isMap, isSet, isDate, isTypedArray, isDataView, isAnyArrayBuffer, isRegExp } = types;
const SetOf = Set;
const MapOf = Map;
const Bytes = Uint8Array;
const { has, add } = Set.prototype;
const setForEach = Set.prototype.forEach;
const mapForEach = Map.prototype.forEach;
const mapHas = Map.prototype.has;
const { getTime } = Date.prototype;
const { isPrototypeOf } = Object.prototype;
const objectPrototype = Object.prototype;
const functionText = Function.prototype.toString;
const { keyFor } = Symbol;
const bufferFrom = Buffer.from;
const latin1 = Buffer.prototype.toString;
const urlPrototype = URL.prototype;
const paramsPrototype = URLSearchParams.prototype;
const paramsText = paramsPrototype.toString;

type Getter = () => unknown;
const getterOf = (owner: object, name: string): Getter => getOwnPropertyDescriptor(owner, name)?.get as Getter;
const hrefOf = getterOf(urlPrototype, 'href');
const typedPrototype = getPrototypeOf(Uint8Array.prototype) as object;
const viewParts = (owner: object): Getter[] => ['buffer', 'byteOffset', 'byteLength'].map((name) => getterOf(owner, name));
const typedParts = viewParts(typedPrototype);
const dataViewParts = viewParts(DataView.prototype);
const typedLength = getterOf(typedPrototype, 'length');
// `compile` replaces these; `flags` itself reads properties that code may override.
const patternParts = ['source', 'hasIndices', 'global', 'ignoreCase', 'multiline', 'dotAll', 'unicode', 'unicodeSets', 'sticky']
  .filter((name) => getOwnPropertyDescriptor(RegExp.prototype, name) !== undefined)
  .map((name) => getterOf(RegExp.prototype, name));

/** Objects of the runtime itself, which are not looked into beyond their own properties. */
function runtimeObjects(): Set<unknown> {
  const found = new Set<unknown>([globalThis, process, process.stdin, process.stdout, process.stderr, console]);
  const include = (value: unknown): void => {
    if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
      found.add(value);
      const prototype: unknown = getOwnPropertyDescriptor(value, 'prototype')?.value;
      if (typeof prototype === 'object' && prototype !== null) {
        found.add(prototype);
      }
    }
  };
  for (const key of ownKeys(globalThis)) {
    include(getOwnPropertyDescriptor(globalThis, key)?.value);
  }
  // Node defines these as accessors.
  for (const value of [Buffer, TextEncoder, TextDecoder, URL, URLSearchParams, AbortController, structuredClone]) {
    include(value);
  }
  // No global name leads to these.
  const hidden = [async () => {}, function* () {}, async function* () {}, [][Symbol.iterator](), new Map()[Symbol.iterator](), new Set()[Symbol.iterator](), ''[Symbol.iterator]()];
  for (const value of hidden) {
    const prototype = getPrototypeOf(value) as object;
    include(prototype);
    include(getPrototypeOf(prototype));
  }
  include(getPrototypeOf(Uint8Array));
  for (const key of ownKeys(Intl)) {
    include(getOwnPropertyDescriptor(Intl, key)?.value);
  }
  return found;
}

const RUNTIME = runtimeObjects();
// The global names are compared by the worker itself, and the streams change by being used.
const BY_IDENTITY = new Set<unknown>([globalThis, process, process.stdin, process.stdout, process.stderr, console]);

// Markers that no loaded code can hold, so that the parts of a record cannot be read two ways.
const OBJECT = Symbol('object');
const PROXY = Symbol('proxy');
const UNSET = Symbol('unset');

/** A value of a module that is watched, under the name a report gives it. */
interface Root {
  label: string;
  read: () => unknown;
}

interface Recorded {
  parts: unknown[];
  /** A Proxy was reached, whose traps must not run, so its state is unknown. */
  proxy: boolean;
  /**
   * The first thing reached whose state the parts do not hold in full, or null. Only told when
   * the walk was given what the sources say.
   */
  unseen: string | null;
}

/** What tells whether the state of a function or an instance is all in its properties. */
interface Known {
  /** Functions that the runtime and the built-in modules had before the code was loaded. */
  builtins: Map<unknown, string>;
  open: Set<string>;
  closed: Set<string>;
  hidden: Set<string>;
}

/** Whether the function is one that only holds names the worker reads, or one of the runtime. */
function isKnown(value: unknown, known: Known): boolean {
  if (typeof value !== 'function' || isProxy(value)) {
    return false;
  }
  if (apply(mapHas, known.builtins, [value])) {
    return true;
  }
  const text = apply(functionText, value, []) as string;
  return apply(has, known.open, [text]) && !apply(has, known.closed, [text]);
}

/** The function whose `prototype` the object is, or undefined. */
function constructorOf(value: object): unknown {
  const made: unknown = getOwnPropertyDescriptor(value, 'constructor')?.value;
  if (typeof made !== 'function' || isProxy(made)) {
    return undefined;
  }
  return getOwnPropertyDescriptor(made, 'prototype')?.value === value ? made : undefined;
}

/** What keeps the properties of an object from being all of its state, or null. */
function unseenObject(value: object, known: Known): string | null {
  if (isOpaque(value)) {
    return kindOf(value);
  }
  if (listed(value) || isKnown(constructorOf(value), known)) {
    return null;
  }
  // An instance: every class above it has to be one of the sources without private state.
  if (isExotic(value)) {
    return kindOf(value);
  }
  let prototype = getPrototypeOf(value);
  while (prototype !== null && prototype !== objectPrototype) {
    const made = isProxy(prototype) ? undefined : constructorOf(prototype);
    if (!isKnown(made, known) || apply(mapHas, known.builtins, [made])) {
      return kindOf(value);
    }
    if (apply(has, known.hidden, [apply(functionText, made as () => void, [])])) {
      return `${kindOf(value)} with private fields`;
    }
    prototype = getPrototypeOf(prototype);
  }
  return null;
}

function bytesOf(value: object, parts: Getter[]): string {
  const [buffer, offset, length] = parts.map((get) => apply(get, value, [])) as [ArrayBuffer, number, number];
  // A detached buffer has no bytes to look at.
  return length === 0 ? '' : (apply(latin1, apply(bufferFrom, Buffer, [buffer, offset, length]), ['latin1']) as string);
}

/** What an object holds besides its properties. */
function contents(value: object, out: unknown[], visit: (item: unknown) => void): void {
  if (isMap(value)) {
    apply(mapForEach, value, [(item: unknown, key: unknown) => (visit(key), visit(item))]);
  } else if (isSet(value)) {
    apply(setForEach, value, [visit]);
  } else if (isRegExp(value)) {
    for (let index = 0; index < patternParts.length; index += 1) {
      out[out.length] = internal(patternParts[index] as Getter, value);
    }
  } else if (isDate(value)) {
    out[out.length] = apply(getTime, value, []);
  } else if (isTypedArray(value)) {
    out[out.length] = bytesOf(value, typedParts);
  } else if (isDataView(value)) {
    out[out.length] = bytesOf(value, dataViewParts);
  } else if (isAnyArrayBuffer(value)) {
    const view = new Bytes(value);
    out[out.length] = bytesOf(view, typedParts);
  } else if (apply(isPrototypeOf, urlPrototype, [value])) {
    out[out.length] = internal(hrefOf, value);
  } else if (apply(isPrototypeOf, paramsPrototype, [value])) {
    out[out.length] = internal(paramsText, value);
  }
}

/** Reads internal state; an object that only has the prototype of its class holds none. */
function internal(read: Getter, value: object): unknown {
  try {
    return apply(read, value, []);
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      return UNSET;
    }
    throw error;
  }
}

/**
 * Everything reachable from a value, in an order that the same state always gives. This is the one
 * walk over module values: with `known` it also says what of the value it could not take.
 */
function recordOf(root: unknown, seen: Set<unknown>, known?: Known): Recorded {
  const out: unknown[] = [];
  const pending: object[] = [];
  let count = 0;
  let proxy = false;
  let unseen: string | null = null;
  const note = (what: string | null): void => {
    if (known !== undefined) {
      unseen ??= what;
    }
  };
  const visit = (value: unknown): void => {
    out[out.length] = value;
    if (((typeof value === 'object' && value !== null) || typeof value === 'function') && !apply(has, seen, [value])) {
      if (apply(has, BY_IDENTITY, [value])) {
        note(kindOf(value as object));
      } else {
        apply(add, seen, [value]);
        pending[count++] = value;
      }
    }
  };
  visit(root);
  while (count > 0) {
    const value = pending[--count] as object;
    out[out.length] = OBJECT;
    out[out.length] = value;
    if (apply(has, RUNTIME, [value]) || (known !== undefined && apply(mapHas, known.builtins, [value]))) {
      ownValues(value, out);
      continue;
    }
    if (isProxy(value)) {
      out[out.length] = PROXY;
      proxy = true;
      note('a Proxy');
      continue;
    }
    if (known !== undefined) {
      if (typeof value !== 'function') {
        note(unseenObject(value, known));
      } else if (!isKnown(value, known)) {
        note('a function');
      }
    }
    visit(getPrototypeOf(value));
    out[out.length] = isExtensible(value);
    const keys = ownKeys(value);
    // The indices of a typed array come first and are compared as bytes.
    for (let index = isTypedArray(value) ? (apply(typedLength, value, []) as number) : 0; index < keys.length; index += 1) {
      const key = keys[index] as string | symbol;
      const descriptor = getOwnPropertyDescriptor(value, key) as PropertyDescriptor;
      out[out.length] = key;
      out[out.length] = descriptor.enumerable;
      out[out.length] = descriptor.configurable;
      // An accessor is never invoked; its two functions are its state.
      if (hasOwn(descriptor, 'value')) {
        out[out.length] = descriptor.writable;
        visit(descriptor.value);
      } else {
        visit(descriptor.get);
        visit(descriptor.set);
      }
    }
    contents(value, out, visit);
  }
  return { parts: out, proxy, unseen };
}

/** The names of the own properties of a built-in object and what they are, without looking into them. */
function ownValues(value: object, out: unknown[]): void {
  const keys = ownKeys(value);
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index] as string | symbol;
    const descriptor = getOwnPropertyDescriptor(value, key) as PropertyDescriptor;
    out[out.length] = key;
    // An accessor is never invoked.
    if (hasOwn(descriptor, 'value')) {
      out[out.length] = descriptor.value;
    } else {
      out[out.length] = descriptor.get;
      out[out.length] = descriptor.set;
    }
  }
}

function recordsOf(roots: Root[]): Recorded[] {
  const seen = new SetOf<unknown>();
  const records: Recorded[] = [];
  for (let index = 0; index < roots.length; index += 1) {
    let value: unknown;
    try {
      value = (roots[index] as Root).read();
    } catch (error: unknown) {
      // A CommonJS file that returns early never initializes the names below the return.
      if (!(error instanceof ReferenceError)) {
        throw error;
      }
      value = UNSET;
    }
    records[index] = recordOf(value, seen);
  }
  return records;
}

function samePart(before: unknown[], after: unknown[]): boolean {
  if (before.length !== after.length) {
    return false;
  }
  for (let index = 0; index < before.length; index += 1) {
    if (!is(before[index], after[index])) {
      return false;
    }
  }
  return true;
}

/** The built-in objects that are compared around every call, whatever the module values reach. */
interface Permanent {
  label: string;
  value: object;
  /** Only the names of the properties: using the object changes their values. */
  namesOnly: boolean;
}

const isContainer = (value: unknown): value is object =>
  typeof value === 'function' || (typeof value === 'object' && value !== null && !isProxy(value));

/**
 * The runtime objects and what the built-in modules named by the sources export, together with
 * every function that all of them hold.
 */
function permanentObjects(modules: string[]): { permanent: Permanent[]; builtins: Map<unknown, string> } {
  const permanent: Permanent[] = [];
  const builtins = new MapOf<unknown, string>();
  const listedObjects = new SetOf<unknown>();
  const streams: unknown[] = [process, process.stdin, process.stdout, process.stderr];
  const gather = (value: object, label: string): void => {
    for (const key of ownKeys(value)) {
      const { value: held, get, set } = getOwnPropertyDescriptor(value, key) as PropertyDescriptor;
      for (const found of [held, get, set]) {
        if (typeof found === 'function' && !builtins.has(found)) {
          builtins.set(found, `${label}${String(key)}`);
        }
      }
    }
  };
  const add = (value: unknown, label: string, depth: number): void => {
    if (!isContainer(value) || listedObjects.has(value) || value === globalThis) {
      return;
    }
    listedObjects.add(value);
    if (typeof value === 'function' && !builtins.has(value)) {
      builtins.set(value, label);
    }
    gather(value, `${label}.`);
    permanent.push({ label, value, namesOnly: streams.includes(value) });
    if (depth === 0) {
      return;
    }
    for (const key of ownKeys(value)) {
      const held: unknown = getOwnPropertyDescriptor(value, key)?.value;
      // Ordinary objects a module holds, and the prototypes of its classes.
      const plain = typeof held === 'object' && held !== null && !isProxy(held) && getPrototypeOf(held) === objectPrototype;
      if (plain || typeof held === 'function') {
        add(held, `${label}.${String(key)}`, depth - 1);
      }
    }
  };
  gather(globalThis, '');
  for (const value of RUNTIME) {
    add(value, runtimeName(value), 0);
  }
  for (const specifier of modules) {
    const found = process.getBuiltinModule(specifier) as unknown;
    add(found, specifier, 3);
    if (specifier === 'util' || specifier === 'node:util') {
      add(inspect.defaultOptions, 'util.inspect.defaultOptions', 0);
    }
  }
  return { permanent, builtins };
}

function runtimeName(value: unknown): string {
  const named = (owner: object, suffix: string): string | undefined => {
    for (const key of ownKeys(owner)) {
      const held: unknown = getOwnPropertyDescriptor(owner, key)?.value;
      if (held === value) {
        return `${String(key)}${suffix}`;
      }
      if (typeof held === 'function' && getOwnPropertyDescriptor(held, 'prototype')?.value === value) {
        return `${String(key)}.prototype${suffix}`;
      }
    }
    return undefined;
  };
  return named(globalThis, '') ?? 'a built-in prototype';
}

/**
 * The own properties of every function of the runtime and the built-in modules. There are too many
 * to look at around every call, so they are compared once after the load and once at the end.
 */
function functionRecords(functions: unknown[]): unknown[][] {
  const records: unknown[][] = [];
  for (let index = 0; index < functions.length; index += 1) {
    const out: unknown[] = [];
    ownValues(functions[index] as object, out);
    records[index] = out;
  }
  return records;
}

/** The global object holds what a call put under a symbol, which its names do not show. */
function globalSymbols(out: unknown[]): void {
  const keys = ownKeys(globalThis);
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index] as string | symbol;
    if (typeof key === 'symbol' && keyFor(key) !== undefined) {
      out[out.length] = key;
      out[out.length] = getOwnPropertyDescriptor(globalThis, key)?.value;
    }
  }
}

function permanentRecords(permanent: Permanent[]): unknown[][] {
  const records: unknown[][] = [];
  for (let index = 0; index < permanent.length; index += 1) {
    const { value, namesOnly } = permanent[index] as Permanent;
    const out: unknown[] = [];
    if (namesOnly) {
      const keys = ownKeys(value);
      for (let at = 0; at < keys.length; at += 1) {
        // The worker catches what is written by replacing `write` for the length of a call.
        if (typeof keys[at] === 'string' && keys[at] !== 'write') {
          out[out.length] = keys[at];
        }
      }
    } else {
      ownValues(value, out);
    }
    records[index] = out;
  }
  const symbols: unknown[] = [];
  globalSymbols(symbols);
  records[records.length] = symbols;
  return records;
}

const knownFrom = (builtins: Map<unknown, string>, texts: (kind: keyof Texts) => Iterable<string>): Known => {
  const [open, closed, hidden] = (['open', 'closed', 'hidden'] as const).map((kind) => new SetOf(texts(kind)));
  return { builtins, open: open as Set<string>, closed: closed as Set<string>, hidden: hidden as Set<string> };
};

/** The first thing reachable from a value that the comparison cannot see, for code with these texts. */
export function unseen(value: unknown, texts: Partial<Texts> = {}): string | null {
  return recordOf(value, new SetOf<unknown>(), knownFrom(permanentObjects([]).builtins, (kind) => texts[kind] ?? [])).unseen;
}

/** The code that hands the names of one file to the monitor. */
export interface Insertion {
  at: number;
  code: string;
}

export interface ModuleWatch {
  /** The files that have handed over their names. */
  hooked: string[];
  /** By the real path of the file. */
  insertions: Map<string, Insertion>;
  /**
   * The first thing a module value holds whose state the comparison cannot see, or null. The name
   * is a top-level one, or `export x` for what the file exports as `x`.
   */
  unseen(file: string, name: string): string | null;
  /**
   * Takes the exports of the loaded files and the first state. Returns the built-in objects that
   * loading the files changed.
   *
   * @throws Error when a file was loaded without handing over its names.
   */
  start(): Promise<string[]>;
  /** What differs from the state of the last call of this method or of `start`, and takes the new state. */
  changes(): { file: string; detail: string }[];
  /** The built-in functions whose own properties are not those of the time of `start`. */
  functionChanges(): string[];
  /** Takes the built-in objects as they are now as those the loading starts from. */
  settle(): void;
}

/** Watches the files from the moment they are loaded; call it before loading them. */
export function watchModules(watched: Watched[]): ModuleWatch {
  const hook = `__tsRepack_${randomBytes(12).toString('hex')}`;
  const roots: (Root & { file: string })[] = [];
  const waiting = new Map<string, Watched>();
  const loaded = new Map<string, string>();
  const insertions = new Map<string, Insertion>();
  const byUrl = new Map<string, Insertion & { token: string; path: string }>();
  const hooked: string[] = [];
  const { permanent, builtins } = permanentObjects([...new SetOf(watched.flatMap((entry) => entry.builtins))]);
  const known = knownFrom(builtins, (kind) => watched.flatMap((entry) => entry.texts[kind]));
  const namespaces = new Map<string, Record<string, unknown>>();
  for (const entry of watched) {
    // Only the inserted code knows the token of its file, so no other code can speak for it.
    const token = randomBytes(12).toString('hex');
    waiting.set(token, entry);
    const readers = entry.names.map((name) => `()=>${name}`).join(',');
    const insertion = { at: entry.at, code: `${entry.separator}${hook}('${token}',[${readers}]);` };
    insertions.set(entry.path, insertion);
    byUrl.set(pathToFileURL(entry.path).href, { ...insertion, token, path: entry.path });
  }
  defineProperty(globalThis, hook, {
    value: (token: string, readers: (() => unknown)[]): void => {
      const entry = waiting.get(token);
      if (entry === undefined) {
        return;
      }
      waiting.delete(token);
      hooked.push(entry.file);
      entry.names.forEach((name, index) => {
        roots.push({ file: entry.file, label: `${entry.file} ${name}`, read: readers[index] as () => unknown });
      });
    },
  });
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      const insertion = byUrl.get(url);
      if (insertion === undefined || result.source === null || result.source === undefined) {
        return result;
      }
      const source = result.source;
      // Without a byte order mark, as the text the place was found in (`readScript`): the default decoder drops it.
      const text = typeof source === 'string' ? source.replace(/^\ufeff/, '') : new TextDecoder('utf-8').decode(source);
      loaded.set(url, insertion.token);
      return { ...result, source: `${text.slice(0, insertion.at)}${insertion.code}${text.slice(insertion.at)}` };
    },
  });

  // After the hook is in place: it is the one change of a built-in object that is meant.
  let builtinState = permanentRecords(permanent);
  /** The built-in objects that differ from the last time this was asked. */
  const changedBuiltins = (): string[] => {
    const after = permanentRecords(permanent);
    const found: string[] = [];
    for (let index = 0; index < after.length; index += 1) {
      if (!samePart(builtinState[index] as unknown[], after[index] as unknown[])) {
        found[found.length] = `built-in ${permanent[index]?.label ?? 'globalThis'} changed`;
      }
    }
    builtinState = after;
    return found;
  };

  // Listed now, so that no function of the loaded code is among them.
  const functions = [...builtins.keys()];
  let functionState: unknown[][] = [];

  let last: { roots: (Root & { file: string })[]; records: Recorded[] } = { roots: [], records: [] };
  const take = (): typeof last => {
    const now = roots.slice();
    return { roots: now, records: recordsOf(now) };
  };
  return {
    insertions,
    hooked,
    functionChanges() {
      const after = functionRecords(functions);
      const found: string[] = [];
      for (let index = 0; index < after.length; index += 1) {
        if (!samePart(functionState[index] as unknown[], after[index] as unknown[])) {
          found[found.length] = `built-in function ${builtins.get(functions[index]) as string} changed`;
        }
      }
      return found;
    },
    settle() {
      builtinState = permanentRecords(permanent);
    },
    unseen(file, name) {
      let value: unknown;
      try {
        if (name.startsWith('export ')) {
          const namespace = namespaces.get(file);
          const key = name.slice('export '.length);
          // A CommonJS file holds its exports in the object it gives as the default.
          const whole = namespace !== undefined && 'module.exports' in namespace ? namespace['module.exports'] : undefined;
          const holder = whole !== undefined && whole !== null && key !== 'default' && key in Object(whole) ? whole : namespace;
          const found = holder === undefined ? undefined : getOwnPropertyDescriptor(holder as object, key);
          if (found === undefined || !hasOwn(found, 'value')) {
            return 'a value that cannot be read';
          }
          value = found.value;
        } else {
          const root = roots.find((found) => found.label === `${file} ${name}`);
          if (root === undefined) {
            return 'a value that cannot be read';
          }
          value = root.read();
        }
      } catch (error: unknown) {
        // The load never reached the declaration.
        if (!(error instanceof ReferenceError)) {
          throw error;
        }
        return 'a value that cannot be read';
      }
      return recordOf(value, new SetOf<unknown>(), known).unseen;
    },
    async start() {
      for (const entry of watched) {
        const url = pathToFileURL(entry.path).href;
        const token = loaded.get(url);
        if (token === undefined) {
          continue;
        }
        if (waiting.has(token)) {
          throw new Error(`cannot watch the module state of ${entry.file}`);
        }
        const namespace = (await import(url)) as Record<string, unknown>;
        namespaces.set(entry.file, namespace);
        for (const name of Object.keys(namespace)) {
          roots.push({ file: entry.file, label: `${entry.file} export ${name}`, read: () => namespace[name] });
        }
      }
      last = take();
      functionState = functionRecords(functions);
      return changedBuiltins();
    },
    changes() {
      const after = recordsOf(last.roots);
      const found: { file: string; detail: string }[] = [];
      for (let index = 0; index < after.length; index += 1) {
        const { file, label } = last.roots[index] as Root & { file: string };
        const record = after[index] as Recorded;
        if (record.proxy) {
          found[found.length] = { file, detail: `${label} holds a Proxy, so whether it changes cannot be judged` };
        } else if (!samePart((last.records[index] as Recorded).parts, record.parts)) {
          found[found.length] = { file, detail: `${label} changed` };
        }
      }
      for (const detail of changedBuiltins()) {
        found[found.length] = { file: watched[0]?.file ?? '', detail };
      }
      // A file imported during a call has handed over names that have no earlier state.
      last = roots.length === last.roots.length ? { roots: last.roots, records: after } : take();
      return found;
    },
  };
}
