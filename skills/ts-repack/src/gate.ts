// The verdict on a unit (references/engine.md sections 3.4 and 9).
import { randomInt } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { checkSource, type Dependency } from './checks/source.ts';
import { checkTypes } from './checks/types.ts';
import { compareObservations, representationMix, type Difference } from './compare.ts';
import { generateInputs, inputKey, isExhaustible } from './inputs.ts';
import type { Call, CallResult, CoverageGap, Effect } from './lang/types.ts';
import { analyzeOriginal, asPrecondition, constantsOf, effectAdvice, effectLines, endedOwnProcess, hitLimit, instability } from './original.ts';
import { MEMORY_MB, runOriginal, TIMEOUT_MS, type Observed } from './original.ts';
import { runPort } from './port-runner.ts';
import { missingTypes, type Case, type Check, type GateReport, type Observation, type Target } from './schema.ts';
import type { TargetReport, Unit } from './schema.ts';
import { changedSources, loadCases, loadDiscards, loadUnit, PreconditionError } from './unit.ts';
import { requireDependencies, requireModulePackage } from './unit.ts';
import { sameFiles, snapshotGated, unitFiles, writeAtomic, type Discard } from './unit.ts';

const DEFAULT_FRESH = 200;
const MAX_DETAILS = 50;
const CHECK_NAMES = [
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
  readonly #ran = new Set<CheckName>();

  ran(name: CheckName): void {
    this.#ran.add(name);
  }

  problem(name: CheckName, target: string | null, text: string): void {
    this.#problems.set(name, [...(this.#problems.get(name) ?? []), { target, text }]);
  }

  /** A detail that does not decide the outcome. */
  note(name: CheckName, text: string): void {
    this.#notes.set(name, [...(this.#notes.get(name) ?? []), text]);
  }

  /** A detail that goes before the problems and does not decide the outcome. */
  lead(name: CheckName, text: string): void {
    this.#leads.set(name, [...(this.#leads.get(name) ?? []), text]);
  }

  failed(name: CheckName): boolean {
    return this.#problems.has(name);
  }

  passed(name: CheckName): boolean {
    return this.#ran.has(name) && !this.failed(name);
  }

  check(name: CheckName): Check {
    const problems = this.#problems.get(name) ?? [];
    const leads = this.#leads.get(name) ?? [];
    const details = [...leads, ...problems.map((problem) => problem.text), ...(this.#notes.get(name) ?? [])];
    let outcome: Check['outcome'] = 'pass';
    if (!this.#ran.has(name)) {
      outcome = 'not_run';
    } else if (problems.length > 0) {
      outcome = name === 'representation' ? 'warning' : 'fail';
    }
    const summary = problems.length > 0 ? `${problems.length} problems` : outcome === 'not_run' ? 'not run' : 'ok';
    return { name, outcome, summary, details: details.slice(0, MAX_DETAILS) };
  }

  status(target: string): TargetReport['status'] {
    const against = (name: CheckName): boolean =>
      (this.#problems.get(name) ?? []).some((problem) => problem.target === null || problem.target === target);
    if (against('effects') || against('determinism')) {
      return 'INCOMPLETE';
    }
    const failed = CHECK_NAMES.some((name) => name !== 'representation' && (!this.#ran.has(name) || against(name)));
    return failed ? 'FAIL' : 'PASS';
  }
}

interface Context {
  dir: string;
  unit: Unit;
  seed: number;
  findings: Findings;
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

function addEffects({ findings }: Context, effects: Effect[]): void {
  findings.ran('effects');
  for (const { target, text } of effectLines(effects)) {
    findings.problem('effects', target, text);
  }
}

const discardText = ({ name, generated, discarded, example }: Discard): string =>
  `${name}: ${discarded} of ${generated} generated inputs hit a resource limit and were discarded` +
  (example === null ? '' : `, for example ${JSON.stringify(example)}`);

function checkDiscards({ dir, unit, findings }: Context): Discard[] {
  const discards = loadDiscards(dir, unit);
  if (discards === null) {
    findings.problem('cases', null, 'recorded/discards.json is missing or malformed; run record again');
    return [];
  }
  for (const entry of discards) {
    if (entry.discarded * 2 > entry.generated) {
      const advice = 'declare "min" and "max" for its int types in unit.json';
      findings.problem('cases', entry.name, `${discardText(entry)}; ${advice}`);
    } else if (entry.discarded > 0) {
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
  const run = await runOriginal(dir, unit, calls, true);
  addEffects(context, run.effects);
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
  findings.ran('cases');
  findings.ran('determinism');
  for (const { name } of unit.targets) {
    if (!cases.some((entry) => entry.target === name)) {
      findings.problem('cases', name, `${name}: no recorded case`);
    }
  }
  const discards = checkDiscards(context);
  for (const { id, target, expect } of cases) {
    const observed = observedOf(run.observed, id);
    see(context, target, observed.first);
    const nondeterministic = unstable(context, target, id, observed);
    const unsupported = observed.first.unsupported ?? observed.second.unsupported ?? expect.unsupported;
    const ended = endedOwnProcess(observed);
    if (ended !== undefined) {
      findings.problem('cases', target, `${id}: the original ended its process: ${ended}`);
    } else if (hitLimit(observed)) {
      findings.problem('cases', target, `${id}: the original hit a resource limit`);
    } else if (unsupported !== undefined) {
      findings.problem('cases', target, `${id}: unsupported ${unsupported}; fix the declared type`);
    } else if (!nondeterministic) {
      const differences = compare(context, target, expect, observed.first);
      if (differences.length > 0) {
        findings.problem('cases', target, `${id}: the original no longer answers this: ${describe(differences)}`);
      }
    }
  }
  if (findings.passed('cases')) {
    findings.ran('coverage');
    addGaps(context, run.gaps);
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
      findings.problem('coverage', gap.target, `${gap.target}: no case reaches the ${gap.what} at ${gap.file}:${gap.line}`);
    }
  }
}

/** Says per target how many calls the port runner did not make. */
function noteSkipped({ findings }: Context, check: CheckName, calls: Call[], results: CallResult[]): void {
  const skipped = new Map<string, number>();
  const targets = new Map(calls.map((call) => [call.id, call.target]));
  for (const { id, observation } of results) {
    const target = targets.get(id);
    if (observation.skipped && target !== undefined) {
      skipped.set(target, (skipped.get(target) ?? 0) + 1);
    }
  }
  for (const [target, count] of skipped) {
    findings.problem(check, target, `${target}: ${count} calls were not run after its calls kept timing out`);
  }
}

async function callPort({ dir, unit }: Context, calls: Call[]): Promise<CallResult[]> {
  return asPrecondition(() => runPort({ unit, unitDir: dir, calls, timeoutMs: TIMEOUT_MS, memoryMb: MEMORY_MB }));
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
  findings.ran('replay');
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
    const calls = run.map((entry) => entry.call);
    const results = await callPort(context, calls);
    noteSkipped(context, 'replay', calls, results);
    for (const { id, observation } of results) {
      if (observation.skipped) {
        continue;
      }
      const entry = byId.get(id);
      if (entry === undefined) {
        throw new Error(`the port answered an unknown call ${id}`);
      }
      const { found, order } = entry;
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
  const { dir, unit, seed, findings } = context;
  findings.ran('fresh');
  const analyzed = await analyzeOriginal(dir, unit);
  const recorded = new Set(cases.map((entry) => inputKey(entry.target, entry.args)));
  const complete = new Set<string>();
  const calls: Call[] = [];
  for (const target of unit.targets) {
    const options = { seed, count, constants: constantsOf(analyzed, target), exclude: recorded };
    const generated = await asPrecondition(async () => generateInputs(target, options));
    // An exhaustible domain yields every input that is left, whatever `count` says.
    if (isExhaustible(target) && generated.length === 0) {
      complete.add(target.name);
    }
    const chosen = count === 0 ? [] : generated;
    calls.push(...chosen.map(({ args }, index) => ({ id: `new-${target.name}-${index + 1}`, target: target.name, args })));
  }
  const run = await runOriginal(dir, unit, calls, false);
  addEffects(context, run.effects);
  const dropped = new Map<string, Discard>();
  const expected = new Map<string, Observation>();
  const comparable: Call[] = [];
  for (const call of calls) {
    const observed = observedOf(run.observed, call.id);
    const { name } = targetOf(unit, call.target);
    const tally = dropped.get(name) ?? { name, generated: 0, discarded: 0, example: null };
    dropped.set(name, { ...tally, generated: tally.generated + 1 });
    const ended = endedOwnProcess(observed);
    if (ended !== undefined) {
      findings.problem('fresh', name, `${name} new input ${JSON.stringify(call.args)}: the original ended its process: ${ended}`);
      continue;
    }
    if (hitLimit(observed)) {
      dropped.set(name, {
        name,
        generated: tally.generated + 1,
        discarded: tally.discarded + 1,
        example: tally.example ?? call.args,
      });
      continue;
    }
    see(context, name, observed.first);
    const label = `new input ${JSON.stringify(call.args)}`;
    const nondeterministic = unstable(context, name, label, observed);
    const unsupported = observed.first.unsupported ?? observed.second.unsupported;
    if (unsupported !== undefined) {
      findings.problem('fresh', name, `${name} ${label}: unsupported ${unsupported}; fix the declared type`);
    } else if (!nondeterministic) {
      expected.set(call.id, observed.first);
      comparable.push(call);
    }
  }

  const compared = new Map<string, number>();
  const byId = new Map(comparable.map((call) => [call.id, call]));
  const answered = comparable.length === 0 ? [] : await callPort(context, comparable);
  noteSkipped(context, 'fresh', comparable, answered);
  for (const { id, observation } of answered) {
    if (observation.skipped) {
      continue;
    }
    const call = byId.get(id);
    const answer = expected.get(id);
    if (call === undefined || answer === undefined) {
      throw new Error(`the port answered an unknown call ${id}`);
    }
    compared.set(call.target, (compared.get(call.target) ?? 0) + 1);
    const differences = compare(context, call.target, answer, observation);
    if (differences.length > 0) {
      findings.problem('fresh', call.target, `${call.target} new input ${JSON.stringify(call.args)}: ${describe(differences)}`);
    }
  }

  const counts: Counts = new Map();
  for (const { name } of unit.targets) {
    const tally = dropped.get(name);
    if (tally !== undefined && tally.discarded > 0) {
      findings.note('fresh', discardText(tally));
      if (tally.discarded * 2 > tally.generated) {
        findings.problem('fresh', name, `${discardText(tally)}; more than half`);
      }
    }
    const lost = (tally?.discarded ?? 0) + (discards.find((entry) => entry.name === name)?.discarded ?? 0);
    const exhaustive = complete.has(name) && lost === 0;
    const fresh = compared.get(name) ?? 0;
    if (fresh === 0 && !exhaustive) {
      findings.problem('fresh', name, `${name}: no new input was compared and the recorded ones are not the whole domain`);
    }
    counts.set(name, { fresh, exhaustive });
  }
  return counts;
}

function judgeCode({ dir, unit, findings }: Context): void {
  const dependencies = unit.decisions.filter((decision): decision is Dependency => decision.kind === 'dependency');
  findings.ran('source');
  for (const { rule, file, line, message } of checkSource({ dir, profile: 'unit', dependencies })) {
    findings.problem('source', null, `${file}:${line} ${rule}: ${message}`);
  }
  findings.ran('types');
  for (const { file, line, message } of checkTypes({ dir, dependencies })) {
    findings.problem('types', null, `${file}:${line} ${message}`);
  }
}

function judgeRepresentation({ findings, seen }: Context): void {
  if (seen.size === 0) {
    return;
  }
  findings.ran('representation');
  for (const [target, observations] of seen) {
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
export async function runGate(dir: string, options: { seed?: number; fresh?: number } = {}): Promise<GateReport> {
  // A verdict of an earlier run must not outlive a run that stops half way.
  rmSync(join(dir, 'gate.json'), { force: true });
  requireModulePackage(dir);
  const unit = loadUnit(dir);
  const missing = missingTypes(unit);
  if (missing.length > 0) {
    throw new PreconditionError(`types are missing in unit.json: ${missing.join(', ')}`);
  }
  requireDependencies(dir, unit);
  const judged = unitFiles(dir);
  const recorded = existsSync(join(dir, 'cases.jsonl'));
  if (!recorded && !existsSync(join(dir, 'recorded', 'source'))) {
    throw noRecord(dir);
  }
  const cases = recorded ? loadCases(dir) : [];
  const seed = options.seed ?? randomInt(1, 2 ** 31);
  const context: Context = { dir, unit, seed, findings: new Findings(), seen: new Map() };
  const { findings } = context;

  findings.ran('drift');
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
