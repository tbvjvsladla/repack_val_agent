// The worker that imports a JavaScript original, watches its effects and measures its coverage.
import { realpathSync } from 'node:fs';
import type { Profiler } from 'node:inspector';
import { Session } from 'node:inspector/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { comparisonKey, type CoverageGap, type Effect, type Ran } from '../lang/types.ts';
import type { Target, ThrownClass } from '../schema.ts';
import { HITS, type Probes } from '../protocol.ts';
import { observe, type Callee } from './observe.ts';
import { serve } from './serve.ts';
import { watchModules, type Insertion } from './state.ts';
import { readScript } from '../script.ts';

type Module = Record<string, unknown>;

// Both are taken before the original is loaded, which may replace either.
const ERRORS = new Map<unknown, string>(
  Object.getOwnPropertyNames(globalThis)
    .filter((name) => /(?:Error|Exception)$/.test(name))
    .map((name) => [Reflect.get(globalThis, name), name]),
);
const functionText = Function.prototype.toString;

/** The kind of effect behind a permission the sandbox refused. */
const DENIED: Record<string, Effect['kind']> = {
  FileSystemRead: 'fs',
  FileSystemWrite: 'fs',
  ChildProcess: 'process',
  WorkerThreads: 'process',
  Net: 'net',
};

/** A function export of an ES module, a default export, or a property of `module.exports`. */
function lookup(module: Module, name: string): Callee {
  const fallback = module['default'];
  const candidates = [
    module[name],
    typeof fallback === 'function' && fallback.name === name ? fallback : undefined,
    typeof fallback === 'object' || typeof fallback === 'function' ? (fallback as Module | null)?.[name] : undefined,
  ];
  const found = candidates.find((candidate) => typeof candidate === 'function');
  if (found === undefined) {
    throw new Error(`the original does not export a function named ${name}`);
  }
  return found as Callee;
}

/** Named data properties of the global object; accessors are not invoked. Node adds symbols of its own on first use. */
function globals(): Map<string, unknown> {
  const found = new Map<string, unknown>();
  for (const key of Object.getOwnPropertyNames(globalThis)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(globalThis, key);
    found.set(key, descriptor !== undefined && 'value' in descriptor ? descriptor.value : globals);
  }
  return found;
}

function changedGlobals(before: Map<string, unknown>): string[] {
  const after = globals();
  const keys = new Set([...before.keys(), ...after.keys()]);
  return Array.from(keys)
    .filter((key) => {
      const [was, is] = [before.get(key), after.get(key)];
      // Node replaces some lazy accessors with their value on first use; that is not a change.
      const lazy = was === globals || is === globals;
      return before.has(key) !== after.has(key) || (!lazy && !Object.is(was, is));
    });
}

const describeExports = (modules: Map<string, Module>): string =>
  inspect(modules, { customInspect: false, depth: 8, maxArrayLength: null, maxStringLength: null, breakLength: Infinity });

interface Loaded {
  file: string;
  text: string;
  probes: Probes | undefined;
}

/** Where the first code of a range that the original itself holds starts, or -1. */
function firstOwn(source: Loaded, start: number, end: number): number {
  let at = start;
  while (at < end) {
    const added = source.probes?.inserted.find(([from, to]) => at >= from && at < to);
    if (added !== undefined) {
      at = added[1];
    } else if (/[\s};]/.test(source.text[at] as string)) {
      // A range of closing braces after a `return` has nothing to run.
      at += 1;
    } else if (source.probes !== undefined && source.text.startsWith('else', at)) {
      at += 'else'.length;
    } else {
      return at;
    }
  }
  return -1;
}

/** The source as it is loaded, with the code that watches it counted as added text. */
function withInsertion({ file, text, probes }: Loaded, { at, code }: Insertion): Loaded {
  const shift = (offset: number): number => (offset >= at ? offset + code.length : offset);
  const inserted = (probes?.inserted ?? []).map(([from, to]): [number, number] => [shift(from), shift(to)]);
  return {
    file,
    text: `${text.slice(0, at)}${code}${text.slice(at)}`,
    probes: {
      file,
      lines: probes?.lines ?? [],
      at: probes?.at ?? [],
      loops: probes?.loops ?? [],
      inserted: [...inserted, [at, at + code.length]],
    },
  };
}

type ScriptCoverage = Profiler.ScriptCoverage;

/** Whether the innermost range that holds the offset ran in this take. */
function ranAt(take: ScriptCoverage[], url: string, offset: number): boolean {
  let innermost: Profiler.CoverageRange | undefined;
  for (const script of take) {
    if (script.url !== url) {
      continue;
    }
    for (const { ranges } of script.functions) {
      for (const range of ranges) {
        const holds = range.startOffset <= offset && offset < range.endOffset;
        const narrower =
          innermost === undefined || range.endOffset - range.startOffset < innermost.endOffset - innermost.startOffset;
        if (holds && narrower) {
          innermost = range;
        }
      }
    }
  }
  return (innermost?.count ?? 0) > 0;
}

/** The offset in the text as written of an offset in the loaded text, or null inside added text. */
function written(source: Loaded, offset: number): number | null {
  let added = 0;
  for (const [from, to] of source.probes?.inserted ?? []) {
    if (offset >= from && offset < to) {
      return null;
    }
    added += to <= offset ? to - from : 0;
  }
  return offset - added;
}

/**
 * The class an error is an instance of: a built-in one, the place in a source file that writes it, or else only
 * its name. The source of a function is a part of the loaded text, so it is found there.
 */
function classOf(thrown: Error, files: Map<string, Loaded>): ThrownClass {
  const prototype: unknown = Object.getPrototypeOf(thrown);
  const made: unknown =
    typeof prototype === 'object' && prototype !== null
      ? Reflect.getOwnPropertyDescriptor(prototype, 'constructor')?.value
      : undefined;
  if (typeof made !== 'function' || made.prototype !== prototype) {
    return { name: '', hidden: true };
  }
  const builtin = ERRORS.get(made);
  if (builtin !== undefined) {
    return { name: builtin, module: 'builtins' };
  }
  const name = String(made.name);
  const text: string = functionText.call(made);
  const found: { source: Loaded; at: number }[] = [];
  for (const source of new Set(files.values())) {
    for (let at = source.text.indexOf(text); at >= 0; at = source.text.indexOf(text, at + 1)) {
      found.push({ source, at });
    }
  }
  const [first] = found;
  if (first === undefined) {
    return { name };
  }
  const last = written(first.source, first.at + text.length - 1);
  return found.length > 1 || last === null ? { name, hidden: true } : { name, file: first.source.file, end: last + 1 };
}

/** What the runtime counted: while the files were loaded, and during the calls after that. */
interface Counted {
  load: ScriptCoverage[];
  calls: ScriptCoverage[][];
  loadHits: Set<string>;
  hits: Set<string>;
}

/**
 * The blocks of the loaded sources that no call ran, as the line where each one starts, saying
 * whether the load ran it. Only `gate` knows which functions the load is meant to run alone.
 */
function uncovered({ load, calls, loadHits, hits }: Counted, files: Map<string, Loaded>): CoverageGap[] {
  const gaps = new Map<string, CoverageGap>();
  const add = (gap: Omit<CoverageGap, 'target'>): void => {
    gaps.set(`${gap.file}:${gap.line}:${gap.what}:${gap.at ?? ''}`, { target: '', ...gap });
  };
  for (const script of [load, ...calls].flat()) {
    const source = files.get(script.url);
    if (source === undefined) {
      continue;
    }
    for (const entry of script.functions) {
      for (const [index, range] of entry.ranges.entries()) {
        // The range of the whole file is what a load runs and no call does.
        const whole = index === 0 && range.startOffset === 0 && range.endOffset >= source.text.length;
        const start = whole ? -1 : firstOwn(source, range.startOffset, range.endOffset);
        if (start >= 0 && !calls.some((take) => ranAt(take, script.url, start))) {
          const line = source.text.slice(0, start).split('\n').length;
          const at = written(source, start);
          add({
            file: source.file,
            line,
            what: index === 0 ? 'line' : 'branch',
            ...(at === null ? {} : { at }),
            atLoad: ranAt(load, script.url, start),
          });
        }
      }
    }
  }
  for (const [index, source] of [...new Set(files.values())].entries()) {
    for (const [counter, line] of (source.probes?.lines ?? []).entries()) {
      const key = `${index}:${counter}`;
      if (!hits.has(key)) {
        // A counter stands for the false side of an `if`, or for a loop that never runs.
        const at = source.probes?.at[counter];
        const loop = source.probes?.loops.includes(counter) ?? false;
        add({ file: source.file, line, what: 'branch', ...(at === undefined ? {} : { at }), side: false, atLoad: loadHits.has(key), loop });
      }
    }
  }
  return [...gaps.values()];
}

/** The sources of the engine, which run during every call. */
const ENGINE = new URL('..', import.meta.url).href;

/** The functions of user code that a take saw run, noted for the target whose calls it spans. */
function note(ran: Map<string, Ran>, target: string, take: ScriptCoverage[], files: Map<string, Loaded>): void {
  for (const { url, functions } of take) {
    const source = files.get(url);
    if (source === undefined && (url.startsWith('node:') || url.startsWith(ENGINE))) {
      continue;
    }
    for (const { ranges } of functions) {
      const { startOffset, endOffset, count } = ranges[0] as Profiler.CoverageRange;
      // The code that watches the module state is added text.
      const start = source === undefined ? startOffset : written(source, startOffset);
      if (count === 0 || start === null) {
        continue;
      }
      const end = source === undefined ? endOffset : (written(source, endOffset - 1) ?? endOffset - 1) + 1;
      const file = source?.file ?? url;
      const key = `${target}\0${file}\0${start}\0${end}`;
      const found = ran.get(key);
      ran.set(key, { target, file, own: source !== undefined, start, end, count: count + (found?.count ?? 0) });
    }
  }
}

await serve(async (request) => {
  // Node loads a linked file by its real path, which is what coverage and the load hook name.
  const paths = request.files.map((file) => ({ file, path: realpathSync(join(request.root, file)) }));
  const hits = new Set<string>();
  Object.defineProperty(globalThis, HITS, { value: hits });
  const watch = watchModules(request.watch ?? []);
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  // Counts of calls are always taken; counts of blocks only when coverage is asked for.
  await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: request.coverage });
  const files = new Map(
    paths.flatMap(({ file, path }, index) => {
      let source: Loaded = { file, text: readScript(path), probes: request.probes?.[index] };
      const added = watch.insertions.get(path);
      if (added !== undefined) {
        source = withInsertion(source, added);
      }
      // CommonJS scripts may be listed by path instead of by URL.
      return [pathToFileURL(path).href, path].map((url) => [url, source] as const);
    }),
  );
  const takes: ScriptCoverage[][] = [];
  const ran = new Map<string, Ran>();
  const invoked: Record<string, number> = {};
  const take = async (): Promise<ScriptCoverage[]> => {
    const { result } = await session.post('Profiler.takePreciseCoverage');
    takes.push(result);
    return result;
  };
  const modules = new Map<string, Module>();
  for (const { file, path } of paths) {
    modules.set(file, await import(pathToFileURL(path).href));
  }
  const targets = new Map(
    request.targets.map((target: Target) => {
      const module = modules.get(target.file);
      if (module === undefined) {
        throw new Error(`${target.file} of target ${target.name} is not among the source files`);
      }
      return [target.name, { target, callee: lookup(module, target.name) }] as const;
    }),
  );
  const changedByLoad = await watch.start();
  // Looked through right after the load: what a call does to a value shows in the comparison.
  const judged: string[] = [];
  const hidden: Effect[] = [];
  for (const asked of request.compare ?? []) {
    const { target, file, name, line } = asked;
    const what = watch.unseen(file, name);
    judged.push(comparisonKey(asked));
    if (what !== null) {
      const detail = `${name} holds ${what}, whose state cannot be seen`;
      hidden.push({ target, kind: 'module-state', detail, file, line, via: 'runtime' });
    }
  }
  for (const target of request.targets) {
    for (const change of changedByLoad) {
      const detail = `loading the files: ${change}`;
      hidden.push({ target: target.name, kind: 'module-state', detail, file: target.file, line: 1, via: 'runtime' });
    }
  }
  let compared = 0;
  // What the load ran is kept apart from what the calls run: a take resets the counts.
  const load = await take();
  takes.length = 0;
  const loadHits = new Set(hits);
  hits.clear();
  // The target whose calls the next take spans.
  let measured: string | null = null;
  const measure = async (): Promise<void> => {
    if (measured !== null) {
      note(ran, measured, await take(), files);
    }
  };
  // Each comparison is with the state the one before it left, so it spans the call and the time
  // since the reply to the call before, in which code that was left running may have run.
  let lastTarget = request.targets[0]?.name ?? '';
  const stateEffects = (target: string): Effect[] =>
    watch.changes().map(({ file, detail }) => {
      return { target, kind: 'module-state', detail, file, line: 1, via: 'runtime' };
    });

  return {
    watched: watch.hooked,
    async call(call) {
      const entry = targets.get(call.target);
      if (entry === undefined) {
        throw new Error(`unknown target ${call.target}`);
      }
      lastTarget = call.target;
      if (measured !== call.target) {
        await measure();
        measured = call.target;
      }
      const counted: Callee = (...args) => {
        invoked[call.target] = (invoked[call.target] ?? 0) + 1;
        return entry.callee(...args);
      };
      const globalsBefore = globals();
      const exportsBefore = describeExports(modules);
      const { observation, thrown } = await observe({
        target: entry.target,
        callee: counted,
        args: call.args,
        dropOmitted: true,
        partial: false,
        classOf: (error) => classOf(error, files),
      });
      const effects: Effect[] = [];
      const report = (kind: Effect['kind'], detail: string): void => {
        effects.push({ target: call.target, kind, detail, file: entry.target.file, line: 1, via: 'runtime' });
      };
      const error = thrown?.value as { code?: unknown; permission?: unknown } | null | undefined;
      if (error?.code === 'ERR_ACCESS_DENIED') {
        const permission = String(error.permission);
        report(DENIED[permission] ?? 'external', `denied: ${permission}`);
      }
      for (const name of changedGlobals(globalsBefore)) {
        report('module-state', `global ${name} changed`);
      }
      const changed = stateEffects(call.target);
      compared += 1;
      effects.push(...changed);
      // What `inspect` shows of an export and the comparison of module state does not.
      if (describeExports(modules) !== exportsBefore && changed.length === 0) {
        report('module-state', 'an export changed');
      }
      return { observation, effects };
    },
    async end() {
      const effects = [...hidden, ...stateEffects(lastTarget)];
      await measure();
      for (const target of request.targets) {
        for (const change of watch.functionChanges()) {
          const detail = `after the calls: ${change}`;
          effects.push({ target: target.name, kind: 'module-state', detail, file: target.file, line: 1, via: 'runtime' });
        }
      }
      const gaps = request.coverage ? uncovered({ load, calls: takes, loadHits, hits }, files) : [];
      const listed = new Set([load, ...takes].flat().flatMap(({ url }) => files.get(url)?.file ?? []));
      return { gaps, effects, execution: { ran: [...ran.values()], invoked, scripts: [...listed] }, comparison: { judged, compared } };
    },
  };
});
