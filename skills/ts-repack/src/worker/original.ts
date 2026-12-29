// The worker that imports a JavaScript original, watches its effects and measures its coverage.
import { readFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import type { CoverageGap, Effect } from '../lang/types.ts';
import type { Target } from '../schema.ts';
import { HITS, type Probes } from '../protocol.ts';
import { observe, type Callee } from './observe.ts';
import { serve } from './serve.ts';
import { watchModules, type Insertion } from './state.ts';

type Module = Record<string, unknown>;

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
  inspect(modules, { depth: 8, maxArrayLength: null, maxStringLength: null, breakLength: Infinity });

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
    probes: { file, lines: probes?.lines ?? [], inserted: [...inserted, [at, at + code.length]] },
  };
}

/** The blocks of the loaded sources that never ran, as the line where each one starts. */
async function uncovered(session: Session, files: Map<string, Loaded>, hits: Set<string>): Promise<CoverageGap[]> {
  const { result } = await session.post('Profiler.takePreciseCoverage');
  const gaps = new Map<string, CoverageGap>();
  const add = (file: string, line: number, what: CoverageGap['what']): void => {
    gaps.set(`${file}:${line}:${what}`, { target: '', file, line, what });
  };
  for (const script of result) {
    const source = files.get(script.url);
    if (source === undefined) {
      continue;
    }
    for (const entry of script.functions) {
      for (const [index, range] of entry.ranges.entries()) {
        const start = range.count > 0 ? -1 : firstOwn(source, range.startOffset, range.endOffset);
        if (start >= 0) {
          add(source.file, source.text.slice(0, start).split('\n').length, index === 0 ? 'line' : 'branch');
        }
      }
    }
  }
  for (const [index, source] of [...new Set(files.values())].entries()) {
    for (const [counter, line] of (source.probes?.lines ?? []).entries()) {
      if (!hits.has(`${index}:${counter}`)) {
        add(source.file, line, 'branch');
      }
    }
  }
  return [...gaps.values()];
}

await serve(async (request) => {
  const paths = request.files.map((file) => ({ file, path: join(request.root, file) }));
  let coverage: { session: Session; files: Map<string, Loaded> } | null = null;
  const hits = new Set<string>();
  Object.defineProperty(globalThis, HITS, { value: hits });
  const watch = watchModules(request.watch ?? []);
  if (request.coverage) {
    const session = new Session();
    session.connect();
    await session.post('Profiler.enable');
    await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    const files = new Map(
      paths.flatMap(({ file, path }, index) => {
        let source: Loaded = { file, text: readFileSync(path, 'utf8'), probes: request.probes?.[index] };
        const added = watch.insertions.get(path);
        if (added !== undefined) {
          source = withInsertion(source, added);
        }
        // CommonJS scripts may be listed by path instead of by URL.
        return [pathToFileURL(path).href, path].map((url) => [url, source] as const);
      }),
    );
    coverage = { session, files };
  }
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
  await watch.start();
  // Each comparison is with the state the one before it left, so it spans the call and the time
  // since the reply to the call before, in which code that was left running may have run.
  let lastTarget = request.targets[0]?.name ?? '';
  const stateEffects = (target: string): Effect[] =>
    watch.changes().map(({ file, detail }) => {
      return { target, kind: 'module-state', detail, file, line: 1, via: 'runtime' };
    });

  return {
    async call(call) {
      const entry = targets.get(call.target);
      if (entry === undefined) {
        throw new Error(`unknown target ${call.target}`);
      }
      lastTarget = call.target;
      const globalsBefore = globals();
      const exportsBefore = describeExports(modules);
      const { observation, thrown } = await observe({
        ...entry,
        args: call.args,
        dropOmitted: true,
        partial: false,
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
      effects.push(...changed);
      // What `inspect` shows of an export and the comparison of module state does not.
      if (describeExports(modules) !== exportsBefore && changed.length === 0) {
        report('module-state', 'an export changed');
      }
      return { observation, effects };
    },
    async end() {
      const effects = stateEffects(lastTarget);
      const gaps = coverage === null ? [] : await uncovered(coverage.session, coverage.files, hits);
      return { gaps, effects };
    },
  };
});
