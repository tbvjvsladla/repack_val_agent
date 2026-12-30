// Compares the module state of loaded code before and after its calls (references/engine.md
// section 8). Everything used here is taken before that code is loaded.
import { randomBytes } from 'node:crypto';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';
import type { Watched } from '../watch.ts';

const { apply, ownKeys, getOwnPropertyDescriptor, getPrototypeOf, defineProperty } = Reflect;
const { hasOwn, is, isExtensible } = Object;
const { isProxy, isMap, isSet, isDate, isTypedArray, isDataView, isAnyArrayBuffer, isRegExp } = types;
const SetOf = Set;
const Bytes = Uint8Array;
const { has, add } = Set.prototype;
const setForEach = Set.prototype.forEach;
const mapForEach = Map.prototype.forEach;
const { getTime } = Date.prototype;
const { isPrototypeOf } = Object.prototype;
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

/** Everything reachable from a value, in an order that the same state always gives. */
function recordOf(root: unknown, seen: Set<unknown>): Recorded {
  const out: unknown[] = [];
  const pending: object[] = [];
  let count = 0;
  let proxy = false;
  const visit = (value: unknown): void => {
    out[out.length] = value;
    if (((typeof value === 'object' && value !== null) || typeof value === 'function') && !apply(has, seen, [value])) {
      if (!apply(has, BY_IDENTITY, [value])) {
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
    if (apply(has, RUNTIME, [value])) {
      ownValues(value, out);
      continue;
    }
    if (isProxy(value)) {
      out[out.length] = PROXY;
      proxy = true;
      continue;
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
  return { parts: out, proxy };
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
  /** The value of a top-level name, or null when the file has not handed the name over. */
  read(file: string, name: string): { value: unknown } | null;
  /**
   * Takes the exports of the loaded files and the first state.
   *
   * @throws Error when a file was loaded without handing over its names.
   */
  start(): Promise<void>;
  /** What differs from the state of the last call of this method or of `start`, and takes the new state. */
  changes(): { file: string; detail: string }[];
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
      const text = typeof source === 'string' ? source : new TextDecoder('utf-8', { ignoreBOM: true }).decode(source);
      loaded.set(url, insertion.token);
      return { ...result, source: `${text.slice(0, insertion.at)}${insertion.code}${text.slice(insertion.at)}` };
    },
  });

  let last: { roots: (Root & { file: string })[]; records: Recorded[] } = { roots: [], records: [] };
  const take = (): typeof last => {
    const now = roots.slice();
    return { roots: now, records: recordsOf(now) };
  };
  return {
    insertions,
    hooked,
    read(file, name) {
      const root = roots.find((found) => found.label === `${file} ${name}`);
      if (root === undefined) {
        return null;
      }
      try {
        return { value: root.read() };
      } catch (error: unknown) {
        // The load never reached the declaration.
        if (!(error instanceof ReferenceError)) {
          throw error;
        }
        return null;
      }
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
        for (const name of Object.keys(namespace)) {
          roots.push({ file: entry.file, label: `${entry.file} export ${name}`, read: () => namespace[name] });
        }
      }
      last = take();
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
      // A file imported during a call has handed over names that have no earlier state.
      last = roots.length === last.roots.length ? { roots: last.roots, records: after } : take();
      return found;
    },
  };
}
