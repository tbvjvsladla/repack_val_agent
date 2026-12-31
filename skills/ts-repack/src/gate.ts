// The verdict on a unit (references/engine.md sections 3.4 and 9).
import { randomInt } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { portFiles } from './checks/files.ts';
import { checkSource, type Dependency } from './checks/source.ts';
import { originalReplacesText } from './checks/replacement.ts';
import { checkTypes } from './checks/types.ts';
import { compareObservations, representationMix, type Difference } from './compare.ts';
import { domainKeys, generateInputs, inputKey, portShare } from './inputs.ts';
import { portConstants } from './port-constants.ts';
import { getRecorder } from './lang/index.ts';
import type { Call, CallResult, CoverageGap, Effect } from './lang/types.ts';
import { analyzeOriginal, asPrecondition, constantsOf, effectAdvice, effectLines, endedOwnProcess, hitLimit, instability, isNotText, notRun, mayDiscardText, NOT_TEXT_ADVICE, NOT_TEXT_CHOICES } from './original.ts';
import { MEMORY_MB, runOriginal, TIMEOUT_MS, type Observed, type OriginalRun } from './original.ts';
import { runPort, type PortRun } from './port-runner.ts';
import { missingTypes, parseObservation, SchemaError, type Case, type Check, type GateReport, type Observation, type Target } from './schema.ts';
import type { TargetReport, Unit } from './schema.ts';
import { changedSources, loadCases, loadDiscards, loadUnit, PreconditionError } from './unit.ts';
import { removeLeftovers, requireDependencies, requireModulePackage } from './unit.ts';
import { sameFiles, snapshotGated, unitFiles, writeAtomic, type Discard } from './unit.ts';

export const DEFAULT_FRESH = 200;
export const MAX_DETAILS = 50;
const REACH_ADVICE =
  'give inputs that reach these with `record <unit-dir> --inputs <file>`, or exclude what cannot be reached with a coverage-exclude decision';
export const CHECK_NAMES = [
  'drift',
  'cases',
  'effects',
  'determinism',
  'coverage',
  'replay',
  'fresh',
  'source',
  'types',
  'representation',
] as const;

type CheckName = (typeof CHECK_NAMES)[number];

/** The parts of the engine that `gate` asks and then checks; a test may give ones that fail. */
export interface Parts {
  recorder: typeof getRecorder;
  port: typeof runPort;
  inputs: typeof generateInputs;
  source: typeof checkSource;
  types: typeof checkTypes;
}

const PARTS: Parts = {
  recorder: getRecorder,
  port: runPort,
  inputs: generateInputs,
  source: checkSource,
  types: checkTypes,
};

/** A part of the engine did not do what it was asked; exit code 3, and no verdict. */
function defect(what: string): never {
  throw new Error(`engine defect: ${what}`);
}

/** What one check had to judge. */
interface Tally {
  expected: number;
  judged: number;
  /** Why judging nothing is right. */
  exempt?: string;
}

/** One reason against a check; `target` is null when it is about the whole unit. */
interface Problem {
  target: string | null;
  text: string;
}

/** The findings of every check while the gate runs. */
class Findings {
  readonly #problems = new Map<CheckName, Problem[]>();
  readonly #notes = new Map<CheckName, string[]>();
  readonly #leads = new Map<CheckName, string[]>();
  readonly #tallies = new Map<CheckName, Tally>();

  /** Starts a check and adds to the items it has to judge. */
  expect(name: CheckName, count: number): void {
    this.#tally(name).expected += count;
  }

  judge(name: CheckName, count = 1): void {
    this.#tally(name).judged += count;
  }

  exempt(name: CheckName, why: string): void {
    this.#tally(name).exempt = why;
  }

  #tally(name: CheckName): Tally {
    const tally = this.#tallies.get(name) ?? { expected: 0, judged: 0 };
    this.#tallies.set(name, tally);
    return tally;
  }

  problem(name: CheckName, target: string | null, text: string): void {
    this.#problems.set(name, [...(this.#problems.get(name) ?? []), { target, text }]);
  }

  /** A detail that does not decide the outcome. */
  note(name: CheckName, text: string): void {
    const notes = this.#notes.get(name) ?? [];
    this.#notes.set(name, notes.includes(text) ? notes : [...notes, text]);
  }

  /** A detail that goes before the problems and does not decide the outcome. */
  lead(name: CheckName, text: string): void {
    this.#leads.set(name, [...(this.#leads.get(name) ?? []), text]);
  }

  failed(name: CheckName): boolean {
    return this.#problems.has(name);
  }

  passed(name: CheckName): boolean {
    return this.outcome(name) === 'pass';
  }

  /**
   * The one place that says whether a check passes: nothing speaks against it, it judged every item it
   * had to, and it had some. An item left out without a problem that says so is a defect.
   */
  outcome(name: CheckName): Check['outcome'] {
    const tally = this.#tallies.get(name);
    if (tally === undefined) {
      return 'not_run';
    }
    const failed = this.failed(name);
    const { expected, judged, exempt } = tally;
    if (judged > expected || (judged < expected && !failed)) {
      defect(`${name} judged ${judged} of ${expected}`);
    }
    if (failed) {
      return name === 'representation' ? 'warning' : 'fail';
    }
    return expected > 0 || exempt !== undefined ? 'pass' : 'fail';
  }

  check(name: CheckName): Check {
    const problems = this.#problems.get(name) ?? [];
    const leads = this.#leads.get(name) ?? [];
    const details = [...leads, ...problems.map((problem) => problem.text), ...(this.#notes.get(name) ?? [])];
    const outcome = this.outcome(name);
    const { expected, judged, exempt } = this.#tallies.get(name) ?? { expected: 0, judged: 0 };
    let summary = outcome === 'not_run' ? 'not run' : 'ok';
    if (problems.length > 0) {
      summary = `${problems.length} problems`;
    } else if (outcome === 'fail') {
      summary = 'nothing was judged';
    }
    if (exempt !== undefined && expected === 0) {
      details.push(exempt);
    }
    // What is left to reach is listed whole; the terminal shows a part of it.
    const shown = name === 'coverage' ? details : details.slice(0, MAX_DETAILS);
    return { name, outcome, summary, details: shown, expected, judged };
  }

  status(target: string): TargetReport['status'] {
    const against = (name: CheckName): boolean =>
      (this.#problems.get(name) ?? []).some((problem) => problem.target === null || problem.target === target);
    if (against('effects') || against('determinism')) {
      return 'INCOMPLETE';
    }
    // A check that does not pass without saying why counts against every target.
    const failed = CHECK_NAMES.some(
      (name) => name !== 'representation' && (against(name) || (!this.failed(name) && !this.passed(name))),
    );
    return failed ? 'FAIL' : 'PASS';
  }
}

interface Context {
  dir: string;
  unit: Unit;
  seed: number;
  findings: Findings;
  parts: Parts;
  /** Every observation of the original, by target. */
  seen: Map<string, Observation[]>;
}

function targetOf(unit: Unit, name: string): Target {
  const target = unit.targets.find((entry) => entry.name === name);
  if (target === undefined) {
    throw new PreconditionError(`${name} is not a target of the unit`);
  }
  return target;
}

const describe = (differences: Difference[]): string =>
  differences.map(({ path, expected, actual }) => `${path}: expected ${expected}, got ${actual}`).join('; ').slice(0, 600);

function compare({ unit }: Context, target: string, expected: Observation, actual: Observation): Difference[] {
  return compareObservations(expected, actual, { target: targetOf(unit, target), decisions: unit.decisions });
}

/**
 * The result of each call, in the order of the calls: the runner answered every call asked of it,
 * once, and with something that is an observation.
 */
function answers(who: string, calls: Call[], results: CallResult[]): [Call, Observation][] {
  const byId = new Map(results.map((result) => [result.id, result.observation]));
  if (byId.size !== results.length || results.length !== calls.length) {
    defect(`${who} gave ${results.length} results with ${byId.size} ids for ${calls.length} calls`);
  }
  return calls.map((call) => {
    const observation = byId.get(call.id) ?? defect(`${who} has no result for ${call.id}`);
    try {
      parseObservation(JSON.parse(JSON.stringify(observation)));
    } catch (error: unknown) {
      if (!(error instanceof SchemaError)) {
        throw error;
      }
      throw new Error(`engine defect: ${who} answered ${call.id} with no observation: ${error.message}`, { cause: error });
    }
    return [call, observation];
  });
}

/**
 * Runs the original twice and checks what came back and how much was measured: an empty list of
 * effects or gaps says something only when somebody looked.
 */
async function callOriginal({ dir, unit, parts }: Context, calls: Call[], coverage: boolean): Promise<OriginalRun> {
  const run = await runOriginal(dir, unit, calls, coverage, parts.recorder);
  for (const [index, { results, measured }] of run.runs.entries()) {
    answers('the recorder', index === 0 ? calls : calls.toReversed(), results);
    if (measured === undefined || measured.functions < unit.targets.length) {
      defect(`the recorder read ${measured?.functions ?? 0} functions for ${unit.targets.length} targets`);
    }
    if (measured.watching === false || (measured.watching === null && unit.language !== 'go')) {
      defect('the recorder did not watch what the calls ran');
    }
    const script = unit.language === 'javascript' ? unit.source.files.filter((file) => /\.[cm]?[jt]s$/.test(file)) : [];
    const unwatched = script.filter((file) => measured.watched?.includes(file) !== true);
    if (unwatched.length > 0) {
      defect(`the module state of ${unwatched.join(', ')} was not watched`);
    }
  }
  return run;
}

function observedOf(observed: Map<string, Observed>, id: string): Observed {
  const found = observed.get(id);
  if (found === undefined) {
    throw new Error(`the original has no result for ${id}`);
  }
  return found;
}

function see({ seen }: Context, target: string, observation: Observation): void {
  const list = seen.get(target);
  if (list === undefined) {
    seen.set(target, [observation]);
  } else {
    list.push(observation);
  }
}

/** Notes a nondeterministic call under `determinism` and says whether it was one. */
function unstable(context: Context, target: string, label: string, observed: Observed): boolean {
  const differences = instability(context.unit, targetOf(context.unit, target), observed);
  if (differences.length > 0) {
    context.findings.problem('determinism', target, `${label}: ${describe(differences)}`);
  }
  return differences.length > 0;
}

function addEffects({ unit, findings }: Context, { effects, compared = [] }: Pick<OriginalRun, 'effects' | 'compared'>): void {
  findings.expect('effects', unit.targets.length);
  findings.judge('effects', unit.targets.length);
  if (compared.length > 0) {
    const names = compared.join(', ');
    findings.note('effects', `compared around each call: ${names}. A change made only on inputs that were not tried is not seen`);
  }
  for (const { target, text } of effectLines(effects)) {
    findings.problem('effects', target, text);
  }
}

const lostOf = ({ discarded, unrepresentable = 0 }: Discard): number => discarded + unrepresentable;

function discardText({ name, generated, discarded, unrepresentable = 0, example }: Discard): string {
  const reasons = [
    [discarded, 'hit a resource limit'],
    [unrepresentable, 'gave a Go string that is not valid UTF-8'],
  ] as const;
  const lost = reasons.filter(([count]) => count > 0).map(([count, why]) => `${count} of ${generated} generated inputs ${why}`);
  const tail = example === null ? '' : `, for example ${JSON.stringify(example)}`;
  return `${name}: ${lost.join(' and ')} and were discarded${tail}`;
}

function checkDiscards({ dir, unit, findings }: Context): Discard[] {
  const discards = loadDiscards(dir, unit);
  if (discards === null) {
    findings.problem('cases', null, 'recorded/discards.json is missing or malformed; run record again');
    return [];
  }
  for (const entry of discards) {
    if ((entry.unrepresentable ?? 0) > 0 && !mayDiscardText(unit, entry.name)) {
      findings.problem('cases', entry.name, `${discardText(entry)}; ${NOT_TEXT_CHOICES}`);
    } else if (lostOf(entry) * 2 > entry.generated) {
      const advice = entry.unrepresentable === undefined ? 'declare "min" and "max" for its int types in unit.json' : NOT_TEXT_ADVICE;
      findings.problem('cases', entry.name, `${discardText(entry)}; ${advice}`);
    } else if (lostOf(entry) > 0) {
      findings.note('cases', discardText(entry));
    }
  }
  return discards;
}

const noRecord = (dir: string): PreconditionError =>
  new PreconditionError(`no cases.jsonl in ${dir}; run record first`);

/**
 * `cases`, `determinism`, `effects` and `coverage`: the original on the recorded cases. Returns
 * `null` when the original was not run because of an effect; then only `effects` has run.
 */
async function judgeRecorded(context: Context, cases: Case[], recorded: boolean): Promise<Discard[] | null> {
  const { dir, unit, findings } = context;
  const calls = cases.map(({ id, target, args }): Call => ({ id, target, args }));
  const run = await callOriginal(context, calls, true);
  addEffects(context, run);
  if (!run.executed) {
    for (const reason of effectAdvice(unit, run.effects)) {
      findings.lead('effects', reason);
    }
    return null;
  }
  // `record` leaves no cases.jsonl only for an original it did not run.
  if (!recorded) {
    throw noRecord(dir);
  }
  findings.expect('cases', cases.length);
  findings.expect('determinism', cases.length);
  for (const { name } of unit.targets) {
    if (!cases.some((entry) => entry.target === name)) {
      findings.problem('cases', name, `${name}: no recorded case`);
    }
  }
  const discards = checkDiscards(context);
  for (const { id, target, expect } of cases) {
    const observed = observedOf(run.observed, id);
    findings.judge('cases');
    findings.judge('determinism');
    see(context, target, observed.first);
    const nondeterministic = unstable(context, target, id, observed);
    const unsupported = observed.first.unsupported ?? observed.second.unsupported ?? expect.unsupported;
    const ended = endedOwnProcess(observed);
    if (ended !== undefined) {
      findings.problem('cases', target, `${id}: the original ended its process: ${ended}`);
    } else if (notRun(observed)) {
      findings.problem('cases', target, `${id}: the original was not run on it, after calls of its target kept ending the process`);
    } else if (hitLimit(observed)) {
      findings.problem('cases', target, `${id}: the original hit a resource limit`);
    } else if (isNotText(unit, observed)) {
      findings.problem('cases', target, `${id}: ${NOT_TEXT_ADVICE}`);
    } else if (unsupported !== undefined) {
      findings.problem('cases', target, `${id}: unsupported ${unsupported}; fix the declared type in unit.json, or leave this target out of the unit`);
    } else if (!nondeterministic) {
      const differences = compare(context, target, expect, observed.first);
      if (differences.length > 0) {
        findings.problem('cases', target, `${id}: the original no longer answers this: ${describe(differences)}`);
      }
    }
  }
  if (findings.passed('cases')) {
    if ((run.runs[0]?.measured?.files ?? 0) === 0) {
      defect('the recorder measured the coverage of no file');
    }
    findings.expect('coverage', unit.targets.length);
    addGaps(context, run.gaps);
    findings.judge('coverage', unit.targets.length);
  }
  return discards;
}

function addGaps({ unit, findings }: Context, gaps: CoverageGap[]): void {
  for (const gap of gaps) {
    const excluded = unit.decisions.some(
      (decision) =>
        decision.kind === 'coverage-exclude' &&
        decision.target === gap.target &&
        decision.file === gap.file &&
        decision.lines.includes(gap.line),
    );
    if (!excluded) {
      const what = gap.side === undefined ? gap.what : `${gap.side} side of the branch`;
      const where = `${gap.file}:${gap.line}${gap.column === undefined ? '' : `:${gap.column}`}`;
      if (!findings.failed('coverage')) {
        findings.lead('coverage', REACH_ADVICE);
      }
      const inside =
        gap.unrun === undefined ? '' : `, in ${gap.unrun.name} (lines ${gap.unrun.from}-${gap.unrun.to}), which no call ran`;
      findings.problem('coverage', gap.target, `${gap.target}: no case reaches the ${what} at ${where}${inside}`);
    }
  }
}

/** Says per target how many calls a runner did not make; a check with such a call fails. */
function noteSkipped({ findings }: Context, check: CheckName, results: [Call, Observation][], who = ''): void {
  const skipped = new Map<string, number>();
  for (const [{ target }, observation] of results) {
    if (observation.skipped) {
      skipped.set(target, (skipped.get(target) ?? 0) + 1);
    }
  }
  for (const [target, count] of skipped) {
    findings.problem(check, target, `${target}: ${who}${count} calls were not run after its calls kept ending the process (timeout, crash or exit)`);
  }
}

async function callPort({ dir, unit, parts }: Context, calls: Call[]): Promise<[Call, Observation][]> {
  const request = { unit, unitDir: dir, calls, timeoutMs: TIMEOUT_MS, memoryMb: MEMORY_MB };
  const { results, watched }: PortRun = await asPrecondition(() => parts.port(request));
  // A port that does not load answers with that failure and has nothing to watch.
  const loadFailed = results.every(({ observation }) => observation.error?.kind === 'LoadError');
  if (watched === null ? !loadFailed : !watched.includes('src/port.ts')) {
    defect('the module state of src/port.ts was not watched');
  }
  return answers('the port runner', calls, results);
}

/** A call of `replay` and the case it repeats. */
interface Replayed {
  call: Call;
  found: Case;
  order: string;
}

function replayed(found: Case, suffix: string, order: string): Replayed {
  const { id, target, args } = found;
  return { call: { id: `${id}${suffix}`, target, args }, found, order };
}

/**
 * The cases in the recorded order and in reverse, each in its own port process. In reverse every
 * case is called twice in a row, so that a port that only answers the first time is caught.
 */
async function judgeReplay(context: Context, cases: Case[]): Promise<void> {
  const { findings } = context;
  const runs = [
    cases.map((found) => replayed(found, '', 'recorded order')),
    cases
      .toReversed()
      .flatMap((found) => [
        replayed(found, '', 'reverse order'),
        replayed(found, '/again', 'reverse order, called again'),
      ]),
  ];
  const different = new Set<string>();
  for (const run of runs) {
    const byId = new Map(run.map((entry) => [entry.call.id, entry]));
    findings.expect('replay', run.length);
    const results = await callPort(context, run.map((entry) => entry.call));
    noteSkipped(context, 'replay', results);
    for (const [{ id }, observation] of results) {
      if (observation.skipped) {
        continue;
      }
      findings.judge('replay');
      const { found, order } = byId.get(id) as Replayed;
      if (different.has(found.id)) {
        continue;
      }
      const differences = compare(context, found.target, found.expect, observation);
      if (differences.length > 0) {
        different.add(found.id);
        findings.problem('replay', found.target, `${found.id} (${order}) ${describe(differences)}`);
      }
    }
  }
}

/** Per target, the number of new inputs compared and whether its whole domain is recorded. */
type Counts = Map<string, { fresh: number; exhaustive: boolean }>;

/** New inputs, which the record does not hold, on the original and the port. */
async function judgeFresh(context: Context, cases: Case[], discards: Discard[], count: number): Promise<Counts> {
  const { dir, unit, seed, findings, parts } = context;
  findings.expect('fresh', 0);
  if (count < DEFAULT_FRESH) {
    const why = `--fresh ${count} is below the default ${DEFAULT_FRESH}, so this run cannot pass`;
    findings.problem('fresh', null, why);
  }
  const analyzed = await analyzeOriginal(dir, unit, parts.recorder);
  const recorded = new Set(cases.map((entry) => inputKey(entry.target, entry.args)));
  const complete = new Set<string>();
  const calls: Call[] = [];
  const written = portConstants(dir);
  for (const target of unit.targets) {
    // The calls a person gave come first: they show best what the arguments look like.
    const examples = cases
      .filter((entry) => entry.target === target.name)
      .toSorted((left, right) => Number(right.origin === 'user') - Number(left.origin === 'user'))
      .map((entry) => entry.args);
    const constants = constantsOf(analyzed, target);
    const options = { seed, count, constants, portConstants: written, exclude: recorded, examples };
    const used = portShare(options).length;
    const unused = written.filter((constant) => !constants.includes(constant)).length - used;
    if (unused > 0) {
      findings.lead('fresh', `${target.name}: the port writes ${used + unused} constants of its own; the seed chose ${used} of them for the new inputs`);
    }
    const generated = await asPrecondition(async () => parts.inputs(target, options));
    const keys = generated.map(({ args }) => inputKey(target.name, args));
    if (new Set(keys).size !== keys.length || keys.some((key) => recorded.has(key))) {
      defect(`the generator repeated an input of ${target.name}, or gave a recorded one`);
    }
    // A finite domain is exhaustive when the record holds all of it, whatever `count` says; what it
    // does not hold has to be generated.
    const domain = domainKeys(target);
    const counted = generated.filter((input) => input.extra !== true).length;
    if (domain === undefined && counted < count) {
      const short = `made only ${counted} of the ${count} new inputs, ${count - counted} short`;
      const held = cases.filter((entry) => entry.target === target.name).length;
      const advice =
        `if the ${held} recorded cases hold most of the values its types allow, ` +
        'record the unit again with a smaller --count so that new ones are left';
      findings.problem('fresh', target.name, `${target.name}: the generator ${short}; ${advice}`);
    }
    if (domain !== undefined) {
      const left = domain.filter((key) => !recorded.has(key));
      if (left.length === 0) {
        complete.add(target.name);
      } else if (left.some((key) => !keys.includes(key))) {
        defect(`the generator left out inputs of the finite domain of ${target.name}`);
      }
    }
    const chosen = count === 0 ? [] : generated;
    calls.push(...chosen.map(({ args }, index) => ({ id: `new-${target.name}-${index + 1}`, target: target.name, args })));
  }
  const run = await callOriginal(context, calls, false);
  addEffects(context, run);
  const unrun = calls.map((call): [Call, Observation] => {
    const { first, second } = observedOf(run.observed, call.id);
    return [call, first.skipped ? first : second];
  });
  noteSkipped(context, 'fresh', unrun, 'the original: ');
  findings.expect('determinism', calls.length);
  const dropped = new Map<string, Discard>();
  const expected = new Map<string, Observation>();
  const comparable: Call[] = [];
  for (const call of calls) {
    const observed = observedOf(run.observed, call.id);
    const { name } = targetOf(unit, call.target);
    const tally = dropped.get(name) ?? { name, generated: 0, discarded: 0, example: null };
    dropped.set(name, { ...tally, generated: tally.generated + 1 });
    findings.judge('determinism');
    const ended = endedOwnProcess(observed);
    if (ended !== undefined) {
      findings.expect('fresh', 1);
      findings.problem('fresh', name, `${name} new input ${JSON.stringify(call.args)}: the original ended its process: ${ended}`);
      continue;
    }
    if (hitLimit(observed)) {
      dropped.set(name, {
        ...tally,
        generated: tally.generated + 1,
        discarded: tally.discarded + 1,
        example: tally.example ?? call.args,
      });
      continue;
    }
    if (isNotText(unit, observed)) {
      dropped.set(name, {
        ...tally,
        generated: tally.generated + 1,
        unrepresentable: (tally.unrepresentable ?? 0) + 1,
        example: tally.example ?? call.args,
      });
      continue;
    }
    see(context, name, observed.first);
    const label = `new input ${JSON.stringify(call.args)}`;
    const nondeterministic = unstable(context, name, label, observed);
    const unsupported = observed.first.unsupported ?? observed.second.unsupported;
    // What differs between two runs of the original has no answer to compare with.
    if (!nondeterministic || unsupported !== undefined) {
      findings.expect('fresh', 1);
    }
    if (unsupported !== undefined) {
      findings.problem('fresh', name, `${name} ${label}: unsupported ${unsupported}; fix the declared type in unit.json, or leave this target out of the unit`);
    } else if (!nondeterministic) {
      expected.set(call.id, observed.first);
      comparable.push(call);
    }
  }

  const compared = new Map<string, number>();
  const answered = comparable.length === 0 ? [] : await callPort(context, comparable);
  noteSkipped(context, 'fresh', answered);
  for (const [call, observation] of answered) {
    if (observation.skipped) {
      continue;
    }
    findings.judge('fresh');
    compared.set(call.target, (compared.get(call.target) ?? 0) + 1);
    const answer = expected.get(call.id) as Observation;
    const differences = compare(context, call.target, answer, observation);
    if (differences.length > 0) {
      findings.problem('fresh', call.target, `${call.target} new input ${JSON.stringify(call.args)}: ${describe(differences)}`);
    }
  }

  const counts: Counts = new Map();
  for (const { name } of unit.targets) {
    const tally = dropped.get(name);
    if (tally !== undefined && lostOf(tally) > 0) {
      findings.note('fresh', discardText(tally));
      if ((tally.unrepresentable ?? 0) > 0 && !mayDiscardText(unit, name)) {
        findings.problem('fresh', name, `${discardText(tally)}; ${NOT_TEXT_CHOICES}`);
      } else if (lostOf(tally) * 2 > tally.generated) {
        findings.problem('fresh', name, `${discardText(tally)}; more than half`);
      }
    }
    const before = discards.find((entry) => entry.name === name);
    const lost = (tally === undefined ? 0 : lostOf(tally)) + (before === undefined ? 0 : lostOf(before));
    const exhaustive = complete.has(name) && lost === 0;
    const fresh = compared.get(name) ?? 0;
    if (fresh === 0 && !exhaustive) {
      findings.problem('fresh', name, `${name}: no new input was compared and the recorded ones are not the whole domain`);
    }
    counts.set(name, { fresh, exhaustive });
  }
  if ([...counts.values()].every(({ exhaustive }) => exhaustive)) {
    findings.exempt('fresh', 'no new input: the record holds every input of every target');
  }
  return counts;
}

function judgeCode({ dir, unit, findings, parts }: Context): void {
  const dependencies = unit.decisions.filter((decision): decision is Dependency => decision.kind === 'dependency');
  // What the checks have to look at is listed here, not taken from them.
  const files = portFiles(dir);
  const looked = (name: CheckName): ((seen: string[]) => void) => {
    findings.expect(name, files.length);
    if (!files.includes(resolve(dir, 'src', 'port.ts'))) {
      findings.problem(name, null, 'src/port.ts does not exist');
    }
    return (seen) => findings.judge(name, new Set(seen.filter((file) => files.includes(file))).size);
  };
  for (const { rule, file, line, message } of parts.source({ dir, profile: 'unit', dependencies, seen: looked('source') })) {
    findings.problem('source', null, `${file}:${line} ${rule}: ${message}`);
  }
  const replacesText = originalReplacesText(dir, unit);
  for (const { file, line, message } of parts.types({ dir, dependencies, replacesText, seen: looked('types') })) {
    findings.problem('types', null, `${file}:${line} ${message}`);
  }
}

function judgeRepresentation({ findings, seen }: Context): void {
  if (seen.size === 0) {
    return;
  }
  findings.expect('representation', seen.size);
  for (const [target, observations] of seen) {
    findings.judge('representation');
    for (const path of representationMix(observations)) {
      findings.problem('representation', target, `${target}: ${path} is both an integer and an integral float`);
    }
  }
}

function engineVersion(): string {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  return manifest.version;
}

/**
 * Runs every check, writes `gate.json` and, when the unit passes, `gated/`.
 *
 * @throws PreconditionError or SchemaError when the unit cannot be judged; no `gate.json` is left then.
 */
export async function runGate(
  dir: string,
  options: { seed?: number; fresh?: number } = {},
  // For tests only; the command line has no way to it.
  parts: Parts = PARTS,
): Promise<GateReport> {
  // A verdict of an earlier run must not outlive a run that stops half way.
  rmSync(join(dir, 'gate.json'), { force: true });
  requireModulePackage(dir);
  const unit = loadUnit(dir);
  const missing = missingTypes(unit);
  if (missing.length > 0) {
    throw new PreconditionError(`types are missing in unit.json: ${missing.join(', ')}`);
  }
  requireDependencies(dir, unit);
  if (!existsSync(join(dir, 'src'))) {
    throw new PreconditionError(`${join(dir, 'src')} does not exist; the port is <unit-dir>/src/port.ts`);
  }
  removeLeftovers(dir);
  const judged = unitFiles(dir);
  const recorded = existsSync(join(dir, 'cases.jsonl'));
  if (!recorded && !existsSync(join(dir, 'recorded', 'source'))) {
    throw noRecord(dir);
  }
  const cases = recorded ? loadCases(dir) : [];
  const seed = options.seed ?? randomInt(1, 2 ** 31);
  const context: Context = { dir, unit, seed, findings: new Findings(), parts, seen: new Map() };
  const { findings } = context;

  findings.expect('drift', unit.source.files.length);
  findings.judge('drift', unit.source.files.length);
  for (const file of changedSources(dir, unit)) {
    findings.problem('drift', null, `${file} is not what record saw`);
  }
  let counts: Counts = new Map();
  if (findings.passed('drift')) {
    const discards = await judgeRecorded(context, cases, recorded);
    if (discards !== null && findings.passed('cases')) {
      await judgeReplay(context, cases);
      counts = await judgeFresh(context, cases, discards, options.fresh ?? DEFAULT_FRESH);
    }
  }
  judgeCode(context);
  judgeRepresentation(context);

  const checks = CHECK_NAMES.map((name) => findings.check(name));
  const targets = unit.targets.map(({ name }): TargetReport => ({
    name,
    status: findings.status(name),
    cases: cases.filter((entry) => entry.target === name).length,
    fresh: counts.get(name)?.fresh ?? 0,
    exhaustive: counts.get(name)?.exhaustive ?? false,
  }));
  const passed =
    checks.every((check) => check.name === 'representation' || check.outcome === 'pass') &&
    targets.every((target) => target.status === 'PASS');
  const report: GateReport = {
    schema: 1,
    kind: 'unit',
    name: unit.unit,
    passed,
    created: new Date().toISOString(),
    engine: { version: engineVersion(), node: process.versions.node },
    seed,
    checks,
    targets,
    decisions: unit.decisions,
  };
  if (!sameFiles(judged, unitFiles(dir))) {
    throw new PreconditionError('the unit changed while the gate ran; run it again');
  }
  if (passed) {
    snapshotGated(dir, judged);
  }
  writeAtomic(join(dir, 'gate.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}
