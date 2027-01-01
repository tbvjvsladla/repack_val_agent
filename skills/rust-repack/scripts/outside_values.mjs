/** @fileoverview The modules of the original for outside_view.mjs: their values, by reference. */

import { realpathSync } from 'node:fs';
import { Session } from 'node:inspector';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HANDOVER = 'outsideViewHandover';
const OWN_FOLDER = import.meta.dirname;
// What every function has, and what only the function itself sees.
const FUNCTION_KEYS = new Set(['length', 'name', 'prototype', 'arguments', 'caller']);

/** Whether `value` can hold other values. */
export function isObject(value) {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

/** Returns the own property `key` of `value` without running a getter. */
export function property(value, key) {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

/** Returns the variables of a scope that have a value by now. */
function initialized(scope) {
  const held = Object.create(null);
  for (const name of Reflect.ownKeys(scope)) {
    try {
      held[name] = scope[name];
    } catch (error) {
      // The code has not reached the `let`, `const` or `class` yet.
      if (!(error instanceof ReferenceError)) throw error;
    }
  }
  return held;
}

/** Whether a relative path leads out of the folder it starts from. */
function isAway(relative) {
  return relative.startsWith('..') || path.isAbsolute(relative);
}

/** Reads what JavaScript hides from itself: the scopes of a function and private fields. */
class Inspector {
  session = new Session();
  scripts = new Map();

  constructor() {
    this.session.connect();
    this.session.on('Debugger.scriptParsed', ({ params }) => {
      const url = params.url.startsWith('/') ? pathToFileURL(params.url).href : params.url;
      this.scripts.set(params.scriptId, url);
    });
    this.post('Debugger.enable', {});
  }

  /** Sends one command. The session is in this thread, so the answer is there at once. */
  post(method, params) {
    let answer;
    this.session.post(method, params, (error, result) => {
      if (error) throw new Error(`${method}: ${error.message}`);
      answer = result;
    });
    return answer;
  }

  /** Returns the properties that the inspector knows of `value` and no code can list. */
  hidden(value) {
    globalThis[HANDOVER] = value;
    const { objectId } = this.post('Runtime.evaluate', { expression: HANDOVER }).result;
    return this.post('Runtime.getProperties', { objectId, ownProperties: true });
  }

  /** Returns the value itself for a description of it. */
  local(remote) {
    if (!remote?.objectId) return remote?.unserializableValue ?? remote?.value;
    const functionDeclaration = `function () { globalThis.${HANDOVER} = this }`;
    this.post('Runtime.callFunctionOn', { objectId: remote.objectId, functionDeclaration });
    return globalThis[HANDOVER];
  }
}

/** The repository of the original, without the crate, installed packages and this tool. */
export class Repo {
  constructor(root, crate) {
    this.root = realpathSync(root);
    this.crate = realpathSync(crate);
    this.inspector = new Inspector();
    this.origins = new Map();
  }

  /** Whether a file or URL belongs to the repository. */
  owns(file) {
    const name = file.startsWith('file:') ? fileURLToPath(file) : file;
    const inside = path.relative(this.root, name);
    return !isAway(inside) && isAway(path.relative(this.crate, name))
      && !inside.split(path.sep).includes('node_modules') && path.dirname(name) !== OWN_FOLDER;
  }

  /** Returns the URL of the script that made a function: '' for V8's own, `node:...` for Node's. */
  origin(fn) {
    if (!this.origins.has(fn)) {
      const place = this.inspector.hidden(fn).internalProperties
        ?.find((entry) => entry.name === '[[FunctionLocation]]');
      this.origins.set(fn, this.inspector.scripts.get(place?.value.value.scriptId) ?? '');
    }
    return this.origins.get(fn);
  }

  /** Returns the function that a bound function calls. */
  target(fn) {
    const entries = this.inspector.hidden(fn).internalProperties;
    return this.inspector.local(entries?.find((entry) => entry.name === '[[TargetFunction]]')?.value);
  }

  /**
   * Returns the variables that a function sees outside of itself, from the inside out.
   * For a generator that is not done, its own come first: those of its blocks, then its `Local`.
   */
  scopes(fn, { own = false } = {}) {
    const { inspector } = this;
    const list = inspector.hidden(fn).internalProperties?.find((entry) => entry.name === '[[Scopes]]');
    if (!list) return [];
    const { result } = inspector.post('Runtime.getProperties', {
      objectId: list.value.objectId, ownProperties: true,
    });
    let scopes = result.filter((entry) => !/^(Global|Script)$/.test(entry.value?.description));
    if (own) scopes = scopes.slice(0, 1 + scopes.findIndex((entry) => /^Local\b/.test(entry.value?.description)));
    return scopes.map((entry) => inspector.local(entry.value).object).filter(Boolean).map(initialized);
  }

  /** Returns where a generator stands and its variables, but not where a `yield*` in it stands. */
  progress(generator) {
    const entries = this.inspector.hidden(generator).internalProperties;
    const [state, place] = ['[[GeneratorState]]', '[[GeneratorLocation]]']
      .map((name) => entries.find((entry) => entry.name === name)?.value.value);
    return [state, place?.lineNumber, place?.columnNumber, ...this.scopes(generator, { own: true })];
  }

  /** Returns the URLs of the modules of the repository that are loaded now. */
  loaded() {
    const urls = [...this.inspector.scripts.values()];
    return new Set(urls.filter((url) => url.startsWith('file:') && this.owns(url)));
  }

  /** Loads nothing new: returns the loaded modules by URL, each with its exports and functions. */
  async modules() {
    const found = new Map();
    for (const url of this.loaded()) {
      const exported = await import(url);
      const inside = [...this.explore(exported)].map(([item]) => item);
      const functions = inside.filter((item) => typeof item === 'function' && this.origin(item) === url);
      found.set(url, { exported, functions });
    }
    return found;
  }

  /** Returns what each variable of the modules holds now, by `file: name`. */
  state(modules) {
    const held = new Map();
    for (const [url, { exported, functions }] of modules) {
      // The outermost scope is the module. What a closure keeps inside is its own affair.
      const values = functions.length > 0 ? this.scopes(functions[0]).at(-1) : exported;
      for (const name of Object.keys(values ?? {})) {
        held.set(`${path.relative(this.root, fileURLToPath(url))}: ${name}`, this.freeze(values[name]));
      }
    }
    return held;
  }

  /** Describes a value, so that the text differs once anything in it has changed. */
  freeze(value) {
    return Array.from(this.explore(value), ([, token]) => token).join('\n');
  }

  /** Yields all that a value holds, each with its part of the description. */
  * explore(value) {
    const seen = new Map();
    const todo = [value];
    while (todo.length > 0) {
      const item = todo.pop();
      if (!isObject(item)) {
        yield [item, `${typeof item} ${Object.is(item, -0) ? '-0' : String(item)}`];
      } else if (seen.has(item)) {
        yield [item, `again ${seen.get(item)}`];
      } else {
        seen.set(item, seen.size);
        const parts = this.parts(item);
        yield [item, `${Object.prototype.toString.call(item)} ${parts.length}`];
        for (const part of parts.toReversed()) todo.push(part);
      }
    }
  }

  /** Returns what can change in an object for its users. */
  parts(item) {
    const maker = typeof item === 'function' ? item : Object.getPrototypeOf(item)?.constructor;
    const origin = typeof maker === 'function' ? this.origin(maker) : '';
    // An installed package keeps caches of its own in what it makes.
    if (origin && !origin.startsWith('node:') && !this.owns(origin)) return [];
    if (ArrayBuffer.isView(item)) return [Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString('base64')];
    if (/^\[object (?:Async)?Generator\]$/.test(Object.prototype.toString.call(item))) return this.progress(item);
    const parts = [];
    if (item instanceof Map) for (const pair of item) parts.push(...pair);
    if (item instanceof Set) for (const entry of item) parts.push(entry);
    if (item instanceof Date) parts.push(item.getTime());
    if (item instanceof RegExp) return [String(item)]; // `lastIndex` is where its own scan stands
    for (const key of Reflect.ownKeys(item)) {
      if (typeof item === 'function' ? FUNCTION_KEYS.has(key) : item instanceof Error && key === 'stack') continue;
      parts.push(key, property(item, key));
    }
    if (typeof item !== 'function' && origin.startsWith('file:') && String(maker).includes('#')) {
      const { privateProperties = [] } = this.inspector.hidden(item);
      for (const { name, value } of privateProperties) parts.push(name, this.inspector.local(value));
    }
    return parts;
  }
}
