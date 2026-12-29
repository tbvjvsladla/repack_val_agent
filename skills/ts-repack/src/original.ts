// Running the original the way `record` and `gate` judge it: twice, in separate processes, the second
// time in reverse order and with another hash seed (references/engine.md sections 7 and 9).
import { compareObservations, isResourceFailure, type Difference } from './compare.ts';
import { getRecorder } from './lang/index.ts';
import type { AnalyzedFunction, Call, CoverageGap, Effect } from './lang/types.ts';
import type { Observation, Target, Unit } from './schema.ts';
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
  observed: Map<string, Observed>;
  effects: Effect[];
  gaps: CoverageGap[];
}

/** A recorder or port runner that cannot do its work is a precondition of the command, not a verdict. */
export async function asPrecondition<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error: unknown) {
    throw new PreconditionError(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

export async function analyzeOriginal(dir: string, unit: Unit): Promise<AnalyzedFunction[]> {
  return asPrecondition(async () => {
    const recorder = await getRecorder(unit.language);
    const analyze = (root: string): Promise<AnalyzedFunction[]> => recorder.analyze(root, unit.source.files);
    return withCleanSource(sourceRootOf(dir, unit), unit.source.files, analyze, dir);
  });
}

/** The constants the analysis found for the target. */
export function constantsOf(analyzed: AnalyzedFunction[], target: Target): (string | number)[] {
  return analyzed.find((found) => found.name === target.name && found.file === target.file)?.constants ?? [];
}

export async function runOriginal(dir: string, unit: Unit, calls: Call[], coverage: boolean): Promise<OriginalRun> {
  return asPrecondition(async () => {
    const recorder = await getRecorder(unit.language);
    const runTwice = async (sourceRoot: string): Promise<OriginalRun> => {
      const request = { unit, unitDir: dir, sourceRoot, timeoutMs: TIMEOUT_MS, memoryMb: MEMORY_MB };
      const first = await recorder.run({ ...request, calls, hashSeed: HASH_SEEDS[0], coverage });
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
      return { observed, effects: [...first.effects, ...second.effects], gaps: first.gaps };
    };
    return withCleanSource(sourceRootOf(dir, unit), unit.source.files, runTwice, dir);
  });
}

/** Whether either run ended because of a limit of the run. */
export function hitLimit(unit: Unit, { first, second }: Observed): boolean {
  return isResourceFailure(first, unit.language) || isResourceFailure(second, unit.language);
}

/**
 * How the two runs of a call differ. The same `unsupported` twice is no difference, and neither is a
 * resource failure: both are reported by the checks that need the observation (engine.md 9).
 */
export function instability(unit: Unit, target: Target, observed: Observed): Difference[] {
  const { first, second } = observed;
  if (hitLimit(unit, observed) || (first.unsupported !== undefined && first.unsupported === second.unsupported)) {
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
