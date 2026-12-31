// Running the original the way `record` and `gate` judge it: twice, in separate processes, the second
// time in reverse order and with another hash seed (references/engine.md sections 7 and 9).
import { compareObservations, isResourceFailure, type Difference } from './compare.ts';
import { getRecorder, sharedState } from './lang/index.ts';
import { RunnerError, type AnalyzedFunction, type Call, type CallResult, type SharedState } from './lang/types.ts';
import type { CoverageGap, Effect, Measured } from './lang/types.ts';
import type { Observation, Target, TypeDecl, Unit } from './schema.ts';
import { PreconditionError, sourceRootOf, withCleanSource } from './unit.ts';

export const TIMEOUT_MS = 5000;
export const MEMORY_MB = 1024;
const HASH_SEEDS = [1, 2] as const;

/** What the two runs of one call showed. */
export interface Observed {
  first: Observation;
  second: Observation;
}

export interface OriginalRun {
  /** False when the recorder did not run the original because reading it found an effect. */
  executed: boolean;
  observed: Map<string, Observed>;
  effects: Effect[];
  gaps: CoverageGap[];
  /** The results of each run, and what each measured. */
  runs: { results: CallResult[]; measured: Measured | undefined }[];
  /** The module variables the calls were compared for. */
  compared?: string[] | undefined;
  /** Why a Go original ran without protection, as the recorder says it. */
  unguarded?: string | undefined;
}

/**
 * A recorder or port runner that cannot do its work is a precondition of the command, not a verdict.
 * Any other error is a defect of the engine and keeps its stack.
 */
export async function asPrecondition<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error: unknown) {
    if (error instanceof RunnerError) {
      throw new PreconditionError(error.message, { cause: error });
    }
    throw error;
  }
}

export async function analyzeOriginal(dir: string, unit: Unit, recorderOf = getRecorder): Promise<AnalyzedFunction[]> {
  return asPrecondition(async () => {
    const recorder = await recorderOf(unit.language);
    const analyze = (root: string): Promise<AnalyzedFunction[]> => recorder.analyze(root, unit.source.files);
    return withCleanSource(sourceRootOf(dir, unit), unit.source.files, analyze, dir);
  });
}

/** What the targets read of the original that is not theirs alone. */
export async function sharedStateOf(dir: string, unit: Unit): Promise<SharedState> {
  return asPrecondition(async () => {
    const read = async (root: string): Promise<SharedState> => sharedState(root, unit);
    return withCleanSource(sourceRootOf(dir, unit), unit.source.files, read, dir);
  });
}

/**
 * Says which module variables a target reads that other code of the original changes or may change:
 * the port does not see the change (references/engine.md section 10).
 */
export function changedState(unit: Unit, state: SharedState): { target: string; line: string }[] {
  const refused = unit.language === 'go' ? '' : '; enable refuses it';
  return state.changes.map(({ target, name, file, line, how = 'can be changed by code outside the target' }) => ({
    target,
    line: `${target}: ${name} ${how} (${file}:${line}), and a port keeps its own value${refused}`,
  }));
}

/** Says where a module value a target reads is handed out, where code that is not listed can change it. */
export function leftState(state: SharedState): { target: string; line: string }[] {
  return state.leaves.map(({ target, name, file, line, how, may }) => {
    const then = may
      ? ', which may change it; the port keeps its own value'
      : ', and a change made to it there does not reach a port, which holds its own value';
    return { target, line: `${target}: ${name} ${how} (${file}:${line})${then}` };
  });
}

/** The values of expressions of numbers that the analysis found for the target. */
export function computedOf(analyzed: AnalyzedFunction[], target: Target): (string | number)[] {
  return analyzed.find((found) => found.name === target.name && found.file === target.file)?.computed ?? [];
}

/** The constants the analysis found for the target. */
export function constantsOf(analyzed: AnalyzedFunction[], target: Target): (string | number)[] {
  return analyzed.find((found) => found.name === target.name && found.file === target.file)?.constants ?? [];
}

export async function runOriginal(
  dir: string,
  unit: Unit,
  calls: Call[],
  coverage: boolean,
  recorderOf = getRecorder,
): Promise<OriginalRun> {
  return asPrecondition(async () => {
    const recorder = await recorderOf(unit.language);
    const runTwice = async (sourceRoot: string): Promise<OriginalRun> => {
      const request = { unit, unitDir: dir, sourceRoot, timeoutMs: TIMEOUT_MS, memoryMb: MEMORY_MB };
      const first = await recorder.run({ ...request, calls, hashSeed: HASH_SEEDS[0], coverage });
      if (!first.executed) {
        return { executed: false, observed: new Map(), effects: first.effects, gaps: [], runs: [] };
      }
      const reversed = calls.toReversed();
      const second = await recorder.run({ ...request, calls: reversed, hashSeed: HASH_SEEDS[1], coverage: false });
      const again = new Map(second.results.map((result) => [result.id, result.observation]));
      const observed = new Map(
        first.results.map(({ id, observation }): [string, Observed] => {
          const other = again.get(id);
          if (other === undefined) {
            throw new Error(`the second run has no result for ${id}`);
          }
          return [id, { first: observation, second: other }];
        }),
      );
      const runs = [first, second].map(({ results, measured }) => ({ results, measured }));
      const { gaps, compared, unguarded } = first;
      return { executed: true, observed, effects: [...first.effects, ...second.effects], gaps, runs, compared, unguarded };
    };
    return withCleanSource(sourceRootOf(dir, unit), unit.source.files, runTwice, dir);
  });
}

/** Whether either run ended because of a limit of the run. */
export function hitLimit({ first, second }: Observed): boolean {
  return isResourceFailure(first) || isResourceFailure(second);
}

/** Whether a run did not make the call and neither run shows what the call itself would have done. */
export function notRun({ first, second }: Observed): boolean {
  const runs = [first, second];
  return runs.some(({ skipped }) => skipped) && runs.every((run) => run.skipped === true || !isResourceFailure(run));
}

/**
 * Whether both runs gave a Go string that is not valid UTF-8, which the engine cannot write down
 * (engine.md 2.3). Only the Go harness says so.
 */
export function isNotText(unit: Unit, { first, second }: Observed): boolean {
  return unit.language === 'go' && [first, second].every(({ unsupported }) => unsupported?.includes('not valid UTF-8') === true);
}

const NOT_TEXT = 'the original gave a string that is not valid UTF-8';

/** For an input a person gave, which no decision takes out. */
export const NOT_TEXT_ADVICE = `${NOT_TEXT}; declare "bytes" where the value is a Go string, or leave this target out of the unit`;

/** For generated inputs, which only a decision may discard. */
export const NOT_TEXT_CHOICES = `${NOT_TEXT}; declare "bytes" where the value is a Go string, add an "unrepresentable-exclude" decision for this target to unit.json, or leave this target out of the unit`;

/** Whether `unit.json` says to discard the generated inputs of a target whose result cannot be written. */
export function mayDiscardText(unit: Unit, target: string): boolean {
  return unit.decisions.some((decision) => decision.kind === 'unrepresentable-exclude' && decision.target === target);
}

/** How the original ended its own process during a call, or undefined when it did not. */
export function endedOwnProcess({ first, second }: Observed): string | undefined {
  return first.ended ?? second.ended;
}

/**
 * How the two runs of a call differ. The same `unsupported` twice is no difference, and neither is a
 * resource failure: both are reported by the checks that need the observation (engine.md 9).
 */
export function instability(unit: Unit, target: Target, observed: Observed): Difference[] {
  const { first, second } = observed;
  if (hitLimit(observed) || endedOwnProcess(observed) !== undefined || (first.unsupported !== undefined && first.unsupported === second.unsupported)) {
    return [];
  }
  return compareObservations(first, second, { target, decisions: unit.decisions });
}

/** The effects once each, as text. */
export function effectLines(effects: Effect[]): { target: string; text: string }[] {
  const lines = new Map(
    effects.map((effect) => {
      const text = `${effect.target}: ${effect.kind} ${effect.detail} at ${effect.file}:${effect.line} (${effect.via})`;
      return [text, { target: effect.target, text }];
    }),
  );
  return [...lines.values()];
}

/** Why an original with effects was not run and what to do about it, for `record`, `gate` and `diff`. */
export function effectAdvice(unit: Unit, effects: Effect[]): string[] {
  const named = new Set(effects.map((effect) => effect.target));
  const names = unit.targets.map((target) => target.name);
  const causes = names.filter((name) => named.has(name)).join(', ');
  return [
    `the lines named above are of the original, which stays as it is: nothing in the port answers them`,
    `remove the target(s) with side effects (${causes}) from unit.json and record again, or port the whole app`,
    ...names.filter((name) => !named.has(name)).map((name) => `${name}: not run because of the side effect of ${causes}`),
  ];
}

/**
 * Says which errors of the original carry something that does not reach a caller of the connected function:
 * a JavaScript property that cannot be written down, or a Python attribute that the port's error cannot have.
 */
export function unkeptProperties(target: string, observations: Observation[]): string[] {
  const unkept = new Map<string, Set<string>>();
  for (const { error } of observations) {
    const names = [...(error?.own ?? []).filter((property) => property.opaque).map((property) => property.name), ...(error?.class?.lost ?? [])];
    for (const name of names) {
      const kind = `${error?.kind}`;
      unkept.set(kind, (unkept.get(kind) ?? new Set()).add(name));
    }
  }
  return [...unkept].map(
    ([kind, names]) =>
      `${target}: the original's error ${kind} carries ${[...names].join(', ')}, which cannot be compared or given back; enable refuses it`,
  );
}

/** The parts of a declaration with the step that leads to each, as `untriedBounds` writes it. */
function partsOf(decl: TypeDecl): [string, TypeDecl][] {
  switch (decl.kind) {
    case 'list':
    case 'set':
      return [['[]', decl.items]];
    case 'tuple':
      return decl.items.map((item, index) => [`[${index}]`, item]);
    case 'record':
      return decl.fields.map((field) => [`.${field.name}`, field.type]);
    case 'object':
      return [['{}', decl.values]];
    case 'dict':
      return [['{key}', decl.keys], ['{}', decl.values]];
    case 'union':
      return decl.anyOf.map((arm) => ['', arm]);
    default:
      return [];
  }
}

/** Every `int` and `bigint` of a declaration by its path, with the bounds it declares. */
function boundsOf(decl: TypeDecl, path: string): { path: string; side: 'min' | 'max'; value: string }[] {
  if (decl.kind !== 'int' && decl.kind !== 'bigint') {
    return partsOf(decl).flatMap(([step, part]) => boundsOf(part, `${path}${step}`));
  }
  return (['min', 'max'] as const).flatMap((side) => {
    const value = decl[side];
    return value === undefined ? [] : [{ path, side, value: String(value) }];
  });
}

/**
 * Says where the original has a default value and the unit does not declare the parameter optional: no input
 * leaves it out, and a connected caller that did would give the port `undefined`.
 */
export function undeclaredDefaults(analyzed: AnalyzedFunction[], target: Target): string[] {
  const found = analyzed.find((entry) => entry.name === target.name && entry.file === target.file);
  return target.params.flatMap((param, index) =>
    found?.params[index]?.optional === true && param.optional !== true
      ? [`${target.name}: the original's \`${param.name}\` has a default value; if a caller may leave it out, declare it with optional: true in unit.json`]
      : [],
  );
}

/**
 * Says where a declared `min` or `max` is a constant of the original: no input goes past it, so what the
 * original does beyond is not compared. A bound that the type of the original itself has (a sized integer
 * of Go) is not one of these.
 */
export function untriedBounds(analyzed: AnalyzedFunction[], target: Target): string[] {
  const found = analyzed.find((entry) => entry.name === target.name && entry.file === target.file);
  const constants = new Set([...constantsOf(analyzed, target), ...computedOf(analyzed, target)].map(String));
  return target.params.flatMap((param, index) => {
    const own = found?.params[index]?.type;
    const inherent = new Set((own ? boundsOf(own, param.name) : []).map((bound) => JSON.stringify(bound)));
    const hit = (param.type === null ? [] : boundsOf(param.type, param.name)).filter(
      (bound) => constants.has(bound.value) && !inherent.has(JSON.stringify(bound)),
    );
    return [...new Set(hit.map((bound) => bound.path))].map((path) => {
      const sides = hit.filter((bound) => bound.path === path);
      const named = [...new Set(sides.map((bound) => `${bound.side} ${bound.value}`))].join(' and ');
      const verb = sides.length > 1 ? 'are constants' : 'is a constant';
      return `${target.name}: parameter ${path}: ${named} ${verb} of the original; what it does outside this range was not tried`;
    });
  });
}
