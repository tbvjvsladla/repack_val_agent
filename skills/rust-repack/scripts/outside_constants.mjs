/** @fileoverview Finds the module values that a ported function reads and other code changes. */

import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { types } from 'node:util';

import { blank, changes, imports, paths, visible } from './outside_syntax.mjs';
import { isObject } from './outside_values.mjs';

const SOURCE_FILE = /(?<!\.d)\.[cm]?[jt]sx?$/;

/** The code of a repository, read against the modules that are loaded. */
export class Code {
  constructor(repo, modules, resolve) {
    this.repo = repo;
    this.modules = modules;
    this.resolve = resolve;
  }

  /** Returns the URL of the file that `importer` means, or undefined for a package. */
  async target(specifier, importer) {
    const next = (name) => {
      const url = /^(?:file:|\.|\/)/.test(name) ? new URL(name, importer) : undefined;
      if (url && statSync(url, { throwIfNoEntry: false })?.isFile()) {
        return { url: pathToFileURL(realpathSync(fileURLToPath(url))).href };
      }
      throw Object.assign(new Error(name), { code: 'ERR_MODULE_NOT_FOUND' });
    };
    try {
      return (await this.resolve(specifier, { parentURL: importer }, next)).url;
    } catch {
      return undefined; // an installed package, or a file that is not there
    }
  }

  /** Returns what a file exports by name: from the loaded module, or through its re-exports. */
  async exports(url, seen = new Set()) {
    const loaded = this.modules.get(url)?.exported;
    if (loaded) return new Map([...Object.entries(loaded), ['*', loaded]]);
    if (!url || seen.has(url) || !this.repo.owns(url)) return new Map();
    seen.add(url);
    return this.bound(readFileSync(new URL(url), 'utf8'), url, true, seen);
  }

  /** Returns the values that the imports, or the re-exports, of a file bind. */
  async bound(source, url, exported, seen) {
    const names = new Map();
    for (const found of imports(source)) {
      if (found.exported !== exported) continue;
      const values = await this.exports(await this.target(found.specifier, url), seen);
      // `require` gives what the module assigned to `module.exports`.
      if (found.required && values.has('default')) values.set('*', values.get('default'));
      for (const [here, there] of found.names) {
        if (here === '*') for (const [name, value] of values) names.set(name, value);
        else if (values.has(there)) names.set(here, values.get(there));
        else if (isObject(values.get('default'))) names.set(here, values.get('default')[there]);
      }
    }
    return names;
  }

  /** Names the variable that `name` means in a loaded file: the one where it is declared. */
  async home(url, name, seen = new Set()) {
    const [first, ...rest] = name.split('.');
    if (seen.has(url)) return `${url} ${name}`;
    seen.add(url);
    for (const { specifier, names, live } of imports(readFileSync(new URL(url), 'utf8'))) {
      const [here, there] = names.find(([bound]) => bound === first || bound === '*') ?? [];
      const target = live && here ? await this.target(specifier, url) : undefined;
      const exported = this.modules.get(target)?.exported;
      if (here === '*' && exported && first in exported) return this.home(target, name, seen);
      if (here !== '*' && exported) return this.home(target, [there, ...rest].slice(there === '*' ? 1 : 0).join('.'), seen);
    }
    return `${url} ${name}`;
  }

  /** Returns the variables of the modules and closures around a function. */
  around(fn) {
    return new Map(this.repo.scopes(fn).toReversed().flatMap((scope) => Object.entries(scope)));
  }

  /** Returns the objects and variables that a function reads, and the functions it uses. */
  async constants(fn) {
    const objects = new Map();
    const variables = new Map();
    const used = new Set();
    const todo = [fn];
    while (todo.length > 0) {
      const one = todo.pop();
      const url = this.repo.origin(one);
      if (used.has(one) || !url || !this.repo.owns(url)) continue;
      used.add(one);
      const code = blank(String(one));
      const around = this.around(one);
      const named = new Map([...around].map(([name, value]) => [value, name]));
      for (const values of paths(code, visible(code, around))) {
        if (values.length === 0) continue;
        for (const { label, value } of values) {
          if (typeof value === 'function') todo.push(value);
          else if (isObject(value)) objects.set(value, named.get(value) ?? label);
        }
        const variable = values.find((step) => !types.isModuleNamespaceObject(step.value));
        if (variable && typeof variable.value !== 'function') {
          variables.set(await this.home(url, variable.label), variable.label);
        }
        const { label, value } = values.at(-1);
        if (typeof value === 'function' || types.isModuleNamespaceObject(value)) continue;
        for (const [item] of this.repo.explore(value)) {
          if (isObject(item) && typeof item !== 'function' && !objects.has(item)) objects.set(item, label);
        }
      }
    }
    return { objects, variables, used };
  }

  /** Returns every change in the code: of what, where, and by which loaded function. */
  async changes() {
    const found = [];
    const shown = (url) => path.relative(this.repo.root, fileURLToPath(url));
    for (const [url, { functions }] of this.modules) {
      for (const by of functions) {
        const place = `by ${by.name || 'a function'} in ${shown(url)}`;
        for (const change of changes(blank(String(by)), this.around(by))) {
          found.push({ object: change.object, variable: `${url} ${change.name}`, by, place });
        }
      }
    }
    for (const file of this.files(this.repo.root)) {
      const url = pathToFileURL(file).href;
      if (this.modules.has(url)) continue;
      const source = readFileSync(file, 'utf8');
      const names = await this.bound(source, url, false);
      if (names.size === 0) continue;
      let line = 0;
      // A line that starts at the margin starts a statement: one function's names are its own.
      for (const part of blank(source).split(/\n(?=[^\s)\]}])/)) {
        for (const change of changes(part, names)) {
          found.push({ object: change.object, place: `at ${shown(url)}:${line + change.line}` });
        }
        line += part.split('\n').length;
      }
    }
    return found;
  }

  /** Returns what `fn` reads and one of `found` changes, each with one such place. */
  async changedConstants(fn, found) {
    const { objects, variables, used } = await this.constants(fn);
    const changed = new Map();
    for (const { object, variable, by, place } of found) {
      const label = used.has(by) ? undefined : objects.get(object) ?? variables.get(variable);
      if (label && !changed.has(label)) changed.set(label, place);
    }
    return changed;
  }

  /** Yields the source files below a folder, without the crate and installed packages. */
  * files(folder) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.name.startsWith('.') || !this.repo.owns(file)) continue;
      if (entry.isDirectory()) yield* this.files(file);
      else if (entry.isFile() && SOURCE_FILE.test(entry.name)) yield file;
    }
  }
}
