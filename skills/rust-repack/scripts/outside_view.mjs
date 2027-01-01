#!/usr/bin/env node
/**
 * @fileoverview Shows what ported TypeScript and JavaScript functions do beside their answer,
 * which the gate does not compare.
 *
 * Usage: node outside_view.mjs [--seconds N] <crate>, on a built crate. It repeats recorded calls
 * on the original and on the port, each in an empty folder of its own, and compares the files and
 * the errors. It also looks for what no port gives its callers: a change in a variable of the
 * repository's modules, the argument itself as the result, and a constant that other code changes.
 *
 * Prints one line per finding, `function: kind: what`, then what it did not look at and a count.
 * Exit status: 0 nothing found, 1 findings, 2 something could not be looked at. Writes outside the
 * folder, programs and the network are blocked; an attempt is a finding, as it was not compared.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const REPORT = 3; // the file descriptor of a job's report: the original may print to the others
const PARALLEL = 8;

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/**
 * Fixes the clock and `Math.random` for a pinned recording, with the generator that the port has.
 * Returns what starts them again before a call.
 */
function pinClock({ RUST_ANYTHING_NOW_MS: pinned, RUST_ANYTHING_SEED: seed = '0' }) {
  if (pinned === undefined) return () => {};
  const now = Number(pinned);
  let state = 0;
  globalThis.Date = new Proxy(Date, {
    apply: (RealDate) => new RealDate(now).toString(),
    construct: (RealDate, args, made) => Reflect.construct(RealDate, args.length > 0 ? args : [now], made),
    get: (RealDate, key) => (key === 'now' ? () => now : RealDate[key]),
  });
  Math.random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  return (index) => {
    state = Number(seed) >>> 0;
    process.env.RUST_ANYTHING_CASE = String(index);
  };
}

/** Does one job in this process: the calls of a function, or the code around those of a file. */
async function work(crate, meta, job, name) {
  const { Guard, Replay } = await import('./outside_replay.mjs');
  const { Repo } = await import('./outside_values.mjs');
  const { Code } = await import('./outside_constants.mjs');
  const repo = new Repo(path.resolve(crate, meta.root), crate);
  const guard = new Guard(process.cwd());
  guard.install();
  const restart = pinClock(process.env);
  const exportsOf = async (file) => {
    const source = process.env.OUTSIDE_VIEW_MODULE ?? path.join(repo.root, file);
    const module = await import(pathToFileURL(source).href);
    return (wanted) => (wanted === 'default' ? module.default?.default ?? module.default : module[wanted] ?? module.default?.[wanted]);
  };
  if (job === 'calls') {
    const port = createRequire(import.meta.url)(path.join(crate, 'index.cjs'));
    const original = await exportsOf(meta.exports.find((one) => one.name === name).file);
    const lines = readFileSync(path.join(crate, 'cases.jsonl'), 'utf8').split('\n').filter(Boolean);
    const cases = lines.map((line) => JSON.parse(line)).filter((one) => one.fn === name);
    const replay = new Replay(repo, guard, process.cwd(), restart);
    const { calls, missed } = await replay.run(original(name), port[name], cases, await repo.modules());
    const found = [...replay.found].map(([kind, text]) => [name, kind, text]);
    const why = missed > 0 ? `${missed} of ${calls} calls end in another way than recorded` : '';
    return { found, calls, unchecked: calls > 0 ? why : 'no recorded calls' };
  }
  const original = await exportsOf(name);
  const { resolve } = await import(pathToFileURL(path.join(crate, '.rust-anything', 'resolve.mjs')).href);
  const code = new Code(repo, await repo.modules(), resolve);
  const changes = await code.changes();
  const found = [];
  for (const { name: fn } of meta.exports.filter((one) => one.file === name)) {
    for (const [constant, place] of await code.changedConstants(original(fn), changes)) {
      found.push([fn, 'constant', `\`${constant}\` is changed ${place}, and the port keeps its first value`]);
    }
  }
  return { found, calls: 0, unchecked: '' };
}

/** Returns the path aliases of the nearest tsconfig.json, as the resolver of the crate reads them. */
function aliases(root, unit) {
  for (let folder = path.dirname(path.join(root, unit)); ; folder = path.dirname(folder)) {
    const file = path.join(folder, 'tsconfig.json');
    if (existsSync(file)) {
      // The file may have comments and trailing commas. A text such as "@/*" is not a comment.
      const text = readFileSync(file, 'utf8')
        .replace(/("(?:\\.|[^"\\])*")|\/\/.*|\/\*[^]*?\*\//g, '$1').replace(/,(?=\s*[}\]])/g, '');
      const { baseUrl = '.', paths = {} } = JSON.parse(text).compilerOptions ?? {};
      return Object.entries(paths).map(([name, targets]) => [name, targets.map((to) => path.resolve(folder, baseUrl, to))]);
    }
    if (folder === root || folder === path.dirname(folder)) return [];
  }
}

/** Returns the arguments and the environment that load the original as `record` did. */
function launch(crate, meta) {
  const recorded = readJson(path.join(crate, 'recorded-from.json'));
  const { args = [], cwd = '.' } = recorded.invocation ?? {};
  const values = (flag) => args.flatMap((arg, at) => (arg === flag ? [args[at + 1]] : arg.startsWith(`${flag}=`) ? [arg.slice(flag.length + 1)] : []));
  const env = { ...process.env, RUST_ANYTHING_MODE: 'old' }; // a unit that is on loads its port otherwise
  const pinned = path.join(crate, 'pinned.json');
  if (existsSync(pinned)) {
    for (const [key, value] of Object.entries(readJson(pinned))) env[`RUST_ANYTHING_${key.toUpperCase()}`] = String(value);
    env.TZ = 'UTC';
  }
  env.RUST_ANYTHING_PATHS = JSON.stringify(aliases(path.resolve(crate, meta.root), meta.exports[0]?.file ?? '.'));
  for (const folder of values('--resolve-from')) env.RUST_ANYTHING_RESOLVE_FROM = path.resolve(crate, cwd, folder);
  for (const file of values('--module')) env.OUTSIDE_VIEW_MODULE = path.resolve(crate, cwd, file);
  const register = pathToFileURL(path.join(crate, '.rust-anything', 'register.mjs')).href;
  const types = '--experimental-transform-types';
  const flags = process.allowedNodeEnvironmentFlags.has(types) ? [types] : [];
  return { env, flags: [...flags, '--no-warnings', `--import=${register}`, ...values('--node-arg')] };
}

/** The report of a job that gave none. */
function failed(unchecked) {
  return { found: [], calls: 0, unchecked };
}

/** Runs one job in a process of its own, so that it can hang or exit. */
function start(crate, { env, flags }, folder, deadline, [job, name]) {
  const cwd = mkdtempSync(path.join(folder, 'job-'));
  for (const side of ['original', 'port']) mkdirSync(path.join(cwd, side));
  return new Promise((resolve) => {
    const command = [...flags, fileURLToPath(import.meta.url), crate, '--job', job, '--name', name];
    const child = spawn(process.execPath, command, { cwd, env, detached: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
    const texts = ['', ''];
    child.stderr.on('data', (data) => { texts[0] += data; });
    child.stdio[REPORT].on('data', (data) => { texts[1] += data; });
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      process.kill(-child.pid, 'SIGKILL'); // with what it started, which holds the pipes open
    }, Math.max(100, deadline - Date.now()));
    child.on('close', (status) => {
      clearTimeout(timer);
      if (late) resolve(failed('not done within the time limit'));
      else if (texts[1]) resolve(JSON.parse(texts[1]));
      else resolve(failed(/^\w*Error.*$/m.exec(texts[0])?.[0] ?? `ended with status ${status}`));
    });
  });
}

/** Runs the jobs, a few at a time, and returns their reports in order. */
async function startAll(jobs, run) {
  const reports = [];
  const waiting = [...jobs.entries()];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) reports[next[0]] = await run(next[1]);
  }));
  return reports;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { seconds: { type: 'string', default: '60' }, job: { type: 'string' }, name: { type: 'string' } },
  });
  if (positionals.length !== 1) throw new Error('usage: outside_view.mjs [--seconds N] <crate>');
  const crate = realpathSync(positionals[0]);
  const meta = readJson(path.join(crate, 'rust-anything.json'));
  if (meta.kind !== 'napi') throw new Error(`${crate} is a ${meta.kind} crate of ${meta.language} code, not TS or JS with napi`);
  if (values.job) {
    writeSync(REPORT, JSON.stringify(await work(crate, meta, values.job, values.name)));
    process.reallyExit(0); // what the original left running could keep the process alive
  }
  const files = [...new Set(meta.exports.map((one) => one.file))];
  const jobs = [...files.map((file) => ['code', file]), ...meta.exports.map((one) => ['calls', one.name])];
  const folder = mkdtempSync(path.join(realpathSync(tmpdir()), 'outside-view-'));
  const deadline = Date.now() + Number(values.seconds) * 1000;
  let reports;
  try {
    const settings = launch(crate, meta);
    reports = await startAll(jobs, (job) => start(crate, settings, folder, deadline, job));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  const found = reports.flatMap((report) => report.found);
  for (const line of found) console.log(line.join(': '));
  const missed = new Set();
  for (const [at, { unchecked }] of reports.entries()) {
    if (!unchecked) continue;
    missed.add(jobs[at][1]);
    console.log(`Not looked at: ${jobs[at][1]} (${unchecked})`);
  }
  const left = [...meta.classes, ...(meta.js_only ?? [])].map((item) => item.name).join(', ') || 'none here';
  console.log(`Not looked at: classes and what stays in the original (${left});`);
  const calls = reports.reduce((sum, report) => sum + report.calls, 0);
  const seen = meta.exports.filter((one) => !missed.has(one.name)).length;
  console.log(`Looked at ${seen} of ${meta.exports.length} functions in ${calls} recorded calls: ${found.length} findings`);
  if (found.length > 0) return 1;
  return missed.size > 0 || meta.exports.length === 0 ? 2 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`${error}`);
  process.exitCode = 2;
}
