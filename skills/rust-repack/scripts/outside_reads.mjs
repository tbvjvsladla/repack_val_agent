/** @fileoverview The module values that a function reads, for the notice of outside_view.mjs. */

import { builtinModules, createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';

import { isObject, property } from './outside_values.mjs';

const IMPORT = /\b(?:import|require)\s*\(\s*(?:(['"`])(.*?)\1)?\s*\)?/g;
const NOT_OURS = 'code from outside of the repository';
const BUILTINS = new Set(builtinModules.map((name) => process.getBuiltinModule(name)));
const required = createRequire(import.meta.url).cache;

/** Returns what a module is called in an import: its name without folder and ending. */
function stem(file) {
  return path.basename(file.replace(/(?<=.)\/index(?:\.\w+)?$/, '')).replace(/\.\w+$/, '');
}

/** Returns the entries of an object whose names are among the words, or whose objects are `kept`. */
function named(words, object = {}, kept = []) {
  return Object.entries(object).filter(([name, value]) => words.has(name) || (isObject(value) && kept.includes(value)));
}

/**
 * Finds what a function and the repository's code that it reaches read of the modules. A word in
 * the code counts whatever it stands for there, and each module that exports the value is listed:
 * rather too much than too little.
 */
export class Reads {
  values = new Set(); // each as `name (file)`
  unseen = new Set([NOT_OURS]); // what may read more without a name

  constructor(repo, modules, fn) {
    this.repo = repo;
    this.spaces = new Map([...modules].map(([url, { exported }]) => (
      [url, required[fileURLToPath(url)]?.exports ?? exported])));
    const seen = new Set([...this.spaces.values(), ...BUILTINS]); // modules are read by name
    for (const todo = [fn]; todo.length > 0;) {
      const item = todo.pop();
      if (!isObject(item) || seen.has(item) || types.isModuleNamespaceObject(item)) continue;
      seen.add(item);
      const inside = typeof item === 'function' ? this.follow(item) : this.contents(item);
      for (const next of inside) todo.push(next); // a table can have more than a call takes
    }
  }

  contents(object) {
    const getters = Object.values(Object.getOwnPropertyDescriptors(object)).map(({ get }) => get);
    return [Object.getPrototypeOf(object)?.constructor, ...getters, ...this.repo.parts(object)];
  }

  /** Notes what the code of a function reads. Returns what it may call. */
  follow(fn) {
    const url = this.repo.origin(fn);
    if (!url) return [this.repo.target(fn)];
    const code = String(fn);
    const words = new Set(code.match(/[\p{ID_Continue}$]+/gu));
    const scopes = this.repo.scopes(fn);
    const kept = scopes.slice(0, -1).flatMap((scope) => named(words, scope)).map(([, value]) => value);
    const reached = [Object.getPrototypeOf(fn), ...this.repo.parts(fn), ...kept];
    if (!this.repo.owns(url)) return reached;
    this.unseen.delete(NOT_OURS);
    if (words.has('eval')) this.unseen.add('`eval`');
    const own = named(words, scopes.at(-1), kept).map((entry) => [url, ...entry]);
    for (const [home, name, value] of [...own, ...this.imported(code, words)]) {
      reached.push(value, ...this.note(home, name, value, code, words));
    }
    return reached;
  }

  /** Returns what the words mean in the modules that the code itself imports. */
  imported(code, words) {
    return [...code.matchAll(IMPORT)].flatMap(([text, , specifier = '']) => {
      const urls = [...this.spaces.keys()].filter((url) => stem(fileURLToPath(url)) === stem(specifier));
      if (urls.length === 0 && !isBuiltin(specifier)) this.unseen.add(`\`${text}\``);
      return urls.flatMap((url) => named(words, this.spaces.get(url)).map((entry) => [url, ...entry]));
    });
  }

  /** Notes a value that a name stands for. Returns what it reaches by way of a module. */
  note(home, name, value, code, words) {
    const [url] = [...this.spaces].find(([, space]) => space === value) ?? [];
    if (url) {
      // Anything but `module.name` can read it all.
      const whole = new RegExp(`(?<![\\w$.])${name.replaceAll('$', '\\$')}(?![\\w$]|\\s*\\??\\.\\s*[\\w$])`);
      if (whole.test(code)) this.unseen.add(`the module \`${name}\``);
      return named(words, value).flatMap(([key, held]) => [held, ...this.note(url, key, held, code, words)]);
    }
    if (typeof value === 'function') {
      const kept = Object.keys(value).filter((key) => words.has(key) && typeof property(value, key) !== 'function');
      for (const key of kept) this.values.add(this.shown(`${name}.${key}`, home));
    } else if (!BUILTINS.has(value) && !types.isModuleNamespaceObject(value)) {
      this.values.add(this.shown(name, home));
      for (const [other, space] of this.spaces) {
        const same = Object.keys(space).filter((key) => Object.is(space[key], value) && (key === name || isObject(value)));
        for (const key of same) this.values.add(this.shown(key === 'default' ? name : key, other));
      }
    }
    return [];
  }

  shown(name, url) {
    return `${name} (${path.relative(this.repo.root, fileURLToPath(url))})`;
  }
}
