// The interface every recorder of an original implements (references/engine.md section 7.1).
import type { Encoded, Observation, TypeDecl, Unit } from '../schema.ts';

/**
 * The original or the port cannot be run as asked: a tool is missing, the code does not load or
 * misbehaves outside a call, or a limit cannot be set. It is not a defect of the engine.
 */
export class RunnerError extends Error {
  override name = 'RunnerError';
}

/** One call of a target with its encoded arguments. */
export interface Call {
  id: string;
  target: string;
  args: Encoded[];
}

/** The observation of the call with the same id. */
export interface CallResult {
  id: string;
  observation: Observation;
}

export const EFFECT_KINDS = ['fs', 'net', 'process', 'env', 'module-state', 'external'] as const;

/** An influence on the outside that an observation does not carry (engine.md 8). */
export interface Effect {
  target: string;
  kind: (typeof EFFECT_KINDS)[number];
  detail: string;
  file: string;
  line: number;
  via: 'ast' | 'runtime';
}

/**
 * A module variable whose state reading the source does not settle: the worker has to see all of it
 * and compare it around the calls (engine.md 8).
 */
export interface Comparison {
  target: string;
  /** The source file that declares the name, relative to the root. */
  file: string;
  name: string;
  line: number;
}

/** What a worker did with the comparisons it was asked for. */
export interface Judged {
  /** The requests whose values it looked through, as `target file name`. */
  judged: string[];
  /** How often the module state was compared after a call. */
  compared: number;
}

/** The names of the requests, as a message shows them. */
export const comparedNames = (asked: Comparison[]): string[] => [...new Set(asked.map(({ file, name }) => `${file} ${name}`))];

export const comparisonKey = ({ target, file, name }: Comparison): string => `${target} ${file} ${name}`;

/**
 * A comparison that was asked for and did not happen leaves the state unjudged: a process has to
 * have looked through every value, and the state has to have been compared after some call.
 */
export function uncompared(asked: Comparison[], done: Judged[], calls: number): Effect[] {
  // Without a call there is nothing to compare around.
  const compared = calls === 0 || done.some((process) => process.compared > 0);
  return asked
    .filter((request) => !compared || !done.every(({ judged }) => judged.includes(comparisonKey(request))))
    .map(({ target, file, name, line }) => {
      const detail = `the state of ${name} was not compared around any call`;
      return { target, kind: 'module-state', detail, file, line, via: 'runtime' };
    });
}

/** A line or a branch of the original that no call reached. */
export interface CoverageGap {
  target: string;
  file: string;
  line: number;
  what: 'line' | 'branch';
  /** The column the branch starts at, from 1, when the recorder tells it. */
  column?: number;
  /** The outcome of the condition that no call gave. */
  side?: boolean;
  /** The function around the place, when no call ran any of it. */
  unrun?: { name: string; from: number; to: number };
  /** JavaScript: the offset in the file where the block starts, when the runtime tells it. */
  at?: number;
  /** JavaScript, from the worker: the load ran it; and it is the side of a loop that never runs. */
  atLoad?: boolean;
  loop?: boolean;
}

/** A function that ran while the calls of one target did, in a JavaScript original. */
export interface Ran {
  target: string;
  /** The source file of the unit, relative to its root; the URL of any other script. */
  file: string;
  own: boolean;
  /** Offsets in the text as written. */
  start: number;
  end: number;
  count: number;
}

/** What a JavaScript worker saw run between the end of the load and the last call. */
export interface Execution {
  ran: Ran[];
  /** How often each target was called. */
  invoked: Record<string, number>;
  /** The source files that a coverage take listed. */
  scripts: string[];
}

/** A function found in the original. */
export interface AnalyzedFunction {
  name: string;
  file: string;
  line: number;
  params: { name: string; type: TypeDecl | null; optional?: true }[];
  returns: TypeDecl | null;
  constants: (string | number)[];
  /** The values of the expressions of numbers that are not among `constants`. */
  computed?: (string | number)[];
  unsupported: string | null;
}

/**
 * How much a run of the original measured, so that `gate` can tell "nothing found" from "nothing
 * looked at" (engine.md 9).
 */
export interface Measured {
  /** Functions of the original that reading it covered. */
  functions: number;
  /** Source files whose coverage was taken; 0 when coverage was not asked for. */
  files: number;
  /** Whether the runtime watch of the calls was on, or null for a language that has none. */
  watching: boolean | null;
  /** JavaScript: the files whose module state the worker says it watches. */
  watched?: string[];
}

/** What a recorder is asked to run. */
export interface RunRequest {
  unit: Unit;
  unitDir: string;
  sourceRoot: string;
  calls: Call[];
  hashSeed: number;
  coverage: boolean;
  timeoutMs: number;
  memoryMb: number;
}

/** What running the original showed. */
export interface RunResult {
  results: CallResult[];
  effects: Effect[];
  gaps: CoverageGap[];
  /** False when the original was not run because reading its source found an effect; `results` is then empty. */
  executed: boolean;
  /** Absent when the original was not run. */
  measured?: Measured;
  /** Module variables whose state the calls were compared for, as "file name". */
  compared?: string[];
  /** Go: why the original ran without the protection of engine.md section 8.5. */
  unguarded?: string;
}

/** A place in the files that does something with a module variable a target reads. */
export interface SharedPlace {
  target: string;
  name: string;
  file: string;
  line: number;
}

/**
 * Module variables the targets read: what else changes them or may change them (`how` says what it
 * does when the change is not sure), where their objects are handed out (`may`: to code that is not
 * read, which may change them), and what a port keeps its
 * own copy of.
 */
export interface SharedState {
  changes: (SharedPlace & { how?: string })[];
  leaves: (SharedPlace & { how: string; may?: true })[];
  kept: { target: string; name: string; file: string }[];
}

/** The part of the engine that knows one language of originals. */
export interface Recorder {
  analyze(sourceRoot: string, files: string[]): Promise<AnalyzedFunction[]>;
  run(request: RunRequest): Promise<RunResult>;
}

/** How code that keeps module state can be written so that it does not. */
export const STATE_ADVICE =
  'in the port, create the value inside the function; only a literal table of primitive values may stay outside it, and only to be read';
