/** @fileoverview Repeats recorded calls on an original and its port, and compares the rest. */

import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { isObject, property } from './outside_values.mjs';

const NORMAL_CALLS = 40;
const CALLS_PER_ERROR = 8;
const PROGRAMS = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
// The functions of `fs` that change files, with the positions of the paths.
const WRITES = new Map([
  ['rename', [0, 1]], ['copyFile', [1]], ['cp', [1]], ['link', [1]], ['symlink', [1]], ['open', [0]],
  ...['writeFile', 'appendFile', 'createWriteStream', 'rm', 'rmdir', 'unlink', 'mkdir', 'mkdtemp',
    'truncate', 'chmod', 'chown', 'lchown', 'utimes', 'lutimes'].map((name) => [name, [0]]),
]);
const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
const OPEN_TO_WRITE = O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND;

/** Returns the path that a write to `file` changes, with each link on the way followed. */
function realPath(file, links = 40) {
  let real = path.isAbsolute(file) ? path.sep : process.cwd();
  for (const part of file.split(path.sep)) {
    const next = path.join(real, part); // `..` of a real path is its parent
    let target;
    try {
      target = fs.readlinkSync(next);
    } catch {
      // Not a link, or nothing is there yet.
    }
    if (target === undefined || links === 0) real = next;
    else real = realPath(path.isAbsolute(target) ? target : `${real}${path.sep}${target}`, links - 1);
  }
  return real;
}

/** Refuses writes outside a folder, programs and the network, and remembers each attempt. */
export class Guard {
  refused = [];
  errors = new WeakSet(); // the refusals that were thrown
  calling = false; // a module may start programs while it loads, as it did for `record`

  constructor(folder) {
    this.folder = folder; // a real path
  }

  /** Puts the guard in front of Node's functions, also for modules that import them by name. */
  install() {
    for (const holder of [fs, fs.promises]) {
      for (const name of Object.keys(holder).filter((key) => WRITES.has(key.replace(/Sync$/, '')))) {
        this.wrap(holder, name, (args) => this.outside(name.replace(/Sync$/, ''), args));
      }
    }
    const program = () => this.calling && 'starts a program';
    for (const name of PROGRAMS) this.wrap(childProcess, name, program);
    const network = () => this.calling && 'uses the network';
    this.wrap(net.Socket.prototype, 'connect', network);
    this.wrap(net.Server.prototype, 'listen', network);
    for (const name of ['bind', 'connect', 'send']) this.wrap(dgram.Socket.prototype, name, network);
    this.wrap(globalThis, 'fetch', network);
    for (const holder of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
      for (const name of Object.getOwnPropertyNames(holder).filter((key) => /^(?:lookup|resolve|reverse)/.test(key))) {
        this.wrap(holder, name, network);
      }
    }
    syncBuiltinESMExports();
    // A refusal can also surface later, where no code waits for it. It is noted by then.
    process.on('uncaughtException', (error) => {
      if (!this.errors.has(error)) throw error;
    });
  }

  wrap(holder, name, check) {
    const original = holder[name];
    const { refused, errors } = this;
    const guarded = function (...args) {
      const what = check(args);
      if (what) {
        refused.push(what);
        const error = Object.assign(new Error(`outside_view stopped code that ${what}`), { code: 'EACCES' });
        errors.add(error);
        throw error;
      }
      return original.apply(this, args);
    };
    holder[name] = Object.assign(guarded, original);
  }

  /** Says which path outside the folder a function of `fs` would change, or ''. */
  outside(name, args) {
    const flags = args[1];
    if (name === 'open' && !(typeof flags === 'number' ? flags & OPEN_TO_WRITE : /^(?:[wa]|r\+)/.test(flags))) return '';
    for (const target of WRITES.get(name).map((at) => args[at])) {
      if (typeof target !== 'string' && !Buffer.isBuffer(target) && !(target instanceof URL)) continue;
      const file = realPath(target instanceof URL ? fileURLToPath(target) : String(target));
      if (file !== this.folder && !file.startsWith(this.folder + path.sep) && file !== '/dev/null') {
        return `writes outside the current folder (${file})`;
      }
    }
    return '';
  }
}

/** Returns the value that a recording writes as `value` (`rust-anything explain values`). */
export function decode(value) {
  if (Array.isArray(value)) return value.map((item) => decode(item));
  if (!isObject(value)) return value;
  const entries = Object.entries(value);
  const [marker, held] = entries.length === 1 ? entries[0] : [];
  switch (marker) {
    case '$undefined': return undefined;
    case '$num': return Number(held);
    case '$bigint': return BigInt(held);
    case '$utf16': return held.map((unit) => String.fromCharCode(unit)).join('');
    case '$map': return new Map(held.map(([key, item]) => [decode(key), decode(item)]));
    case '$set': return new Set(held.map((item) => decode(item)));
    case '$date': return new Date(held);
    case '$regexp': return new RegExp(held.source, held.flags);
    case '$bytes': return Uint8Array.from(held);
    case '$buffer': return Buffer.from(held);
    case '$typed': return globalThis[held.kind].from(held.values.map((item) => decode(item)));
    case '$object': return Object.fromEntries(Object.entries(held).map(([key, item]) => [key, decode(item)]));
    default: return Object.fromEntries(entries.map(([key, item]) => [key, decode(item)]));
  }
}

/** Picks calls that cover every error class and as many different answers as fit. */
export function selectCalls(cases) {
  const answers = Map.groupBy(cases, (one) => JSON.stringify([one.error_type, one.error, one.ok, one.args_after]));
  const left = new Map([['', NORMAL_CALLS]]);
  const chosen = new Set();
  for (let turn = 0, more = true; more; turn += 1) {
    more = false;
    for (const calls of answers.values()) {
      if (turn >= calls.length) continue;
      more = true;
      const kind = 'error' in calls[turn] ? calls[turn].error_type ?? 'Error' : '';
      const room = left.get(kind) ?? CALLS_PER_ERROR;
      left.set(kind, room - 1);
      if (room > 0) chosen.add(calls[turn]);
    }
  }
  return cases.filter((one) => chosen.has(one));
}

/** Returns everything below a folder: its type and permissions, and what a file or link holds. */
function contents(folder, below = '', found = new Map()) {
  // `readdirSync` with `recursive` would follow the links to folders.
  for (const entry of fs.readdirSync(path.join(folder, below))) {
    const name = path.join(below, entry);
    const file = path.join(folder, name);
    const info = fs.lstatSync(file);
    let held = '';
    if (info.isSymbolicLink()) held = fs.readlinkSync(file);
    else if (info.isFile()) held = fs.readFileSync(file, 'latin1');
    else if (info.isDirectory()) contents(folder, name, found);
    found.set(name, `${info.mode} ${held}`);
  }
  return found;
}

/** Names a thrown value as the recording does. */
function kindOf(error) {
  if (!(error instanceof Error)) return 'Error';
  const made = error.constructor?.name;
  return made && made !== 'Error' ? made : error.name || 'Error';
}

/** Says of each argument of a call whether it is the object that the call returned. */
function returned({ args, result }) {
  return args.map((item) => isObject(item) && item === result).join();
}

/** The recorded calls of one function, on the original and on the port. */
export class Replay {
  found = new Map();
  calls = 0;

  constructor(repo, guard, folder, restart, accepted) {
    this.accepted = accepted; // `gate` checks each call where one of the two alone throws
    this.repo = repo;
    this.restart = restart;
    this.guard = guard;
    this.folder = folder;
  }

  /** Returns the arguments after the call, and what it gave or threw. */
  async call(fn, one, side) {
    const args = one.args.map((item) => decode(item));
    this.guard.folder = path.join(this.folder, side);
    process.chdir(this.guard.folder);
    this.guard.calling = true;
    try {
      return { args, result: await fn(...args), threw: false };
    } catch (error) {
      return { args, error, threw: true };
    } finally {
      // A write that the code did not wait for is still on its way.
      while (process.getActiveResourcesInfo().some((name) => name.startsWith('FSReq'))) await setImmediate();
      await setTimeout(1); // what it scheduled without a delay fails now, if it does
      this.guard.calling = false;
    }
  }

  note(kind, text) {
    if (!this.found.has(kind)) this.found.set(kind, text);
  }

  /** Calls both and notes what differs. Returns whether the original did as it was recorded. */
  async compare(original, port, one) {
    this.guard.refused.length = 0;
    this.restart(this.calls += 1);
    const want = await this.call(original, one, 'original');
    if (this.guard.refused.length > 0) {
      this.note('not compared', `the original ${this.guard.refused[0]}`);
      return true; // nothing would stop the port from doing the same, so it is not called
    }
    this.restart(this.calls += 1);
    const have = await this.call(port, one, 'port');
    const shown = `called with ${JSON.stringify(one.args).slice(0, 80)}`;
    const refused = this.guard.refused[0]; // the original did not try this
    const gap = refused ? '' : this.answerGap(want, have);
    if (refused) this.note('blocked', `the port ${refused}, ${shown}`);
    if (gap) this.note('error', `${gap}, ${shown}`);
    if (returned(want).includes('true') && returned(want) !== returned(have)) {
      this.note('identity', 'the original returns its argument, not a copy');
    }
    const [expected, written] = [contents(path.join(this.folder, 'original')), contents(path.join(this.folder, 'port'))];
    for (const name of [...new Set([...expected.keys(), ...written.keys()])].toSorted()) {
      if (expected.get(name) !== written.get(name)) this.note('file', `the port leaves another \`${name}\`, ${shown}`);
    }
    return ('error' in one ? one.error_type ?? kindOf(want.error) : '') === (want.threw ? kindOf(want.error) : '');
  }

  /** Says what a caller that catches errors sees otherwise with the port, or ''. */
  answerGap(want, have) {
    if (want.threw && have.threw) return this.errorGap(want.error, have.error);
    if (want.threw === have.threw || this.accepted) return '';
    if (want.threw) return `the port returns, the original throws ${kindOf(want.error)}`;
    return `the port throws ${kindOf(have.error)}, the original returns`;
  }

  /** Says what a caller that catches the error misses in the port's, or ''. */
  errorGap(original, port) {
    if (!(original instanceof Error) || Object.getPrototypeOf(original) !== Object.getPrototypeOf(port)) {
      const what = original instanceof Error ? kindOf(original) : `a ${typeof original}`;
      return `the port throws ${kindOf(port)}, the original ${what}`;
    }
    const keys = new Set([...Reflect.ownKeys(original), ...Reflect.ownKeys(port)]);
    keys.delete('stack');
    if (port.code === 'GenericFailure' && !('code' in original)) keys.delete('code'); // napi sets it on every error
    for (const key of keys) {
      if (this.repo.freeze(property(original, key)) !== this.repo.freeze(property(port, key))) {
        return `\`${String(key)}\` of ${kindOf(original)} is missing or differs in the port`;
      }
    }
    return '';
  }

  /** Replays the chosen calls. Returns how many, and how many were not as recorded. */
  async run(original, port, cases, modules) {
    const chosen = selectCalls(cases);
    const before = this.repo.state(modules);
    let known = modules;
    let missed = 0;
    for (const one of chosen) {
      missed += (await this.compare(original, port, one)) ? 0 : 1;
      if (this.repo.loaded().size > known.size) {
        const now = await this.repo.modules();
        // A module that the call imported counts from what it holds after that call.
        const later = new Map([...now].filter(([url]) => !known.has(url)));
        for (const [name, held] of this.repo.state(later)) before.set(name, held);
        known = now;
      }
    }
    const after = this.repo.state(known);
    const changed = [...after.keys()].filter((name) => before.get(name) !== after.get(name));
    if (changed.length > 0) this.note('state', `the original changes ${changed.slice(0, 5).join(', ')}`);
    return { calls: chosen.length, missed };
  }
}
