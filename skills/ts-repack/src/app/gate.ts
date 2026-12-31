// `app gate`: the verdict on the port of an application (references/engine.md sections 3.4 and 11.3).
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { portFiles } from '../checks/files.ts';
import { scriptsReplaceText } from '../checks/replacement.ts';
import { checkSource, type Dependency } from '../checks/source.ts';
import { checkTypes } from '../checks/types.ts';
import { Findings } from '../findings.ts';
import { engineVersion } from '../gate.ts';
import type { Check, GateReport } from '../schema.ts';
import { changedSources, PreconditionError, removeLeftovers, requireDependencies, requireModulePackage } from '../unit.ts';
import { sameFiles, snapshotGated, sourceRootOf, unitFiles, writeAtomic } from '../unit.ts';
import { answerOf, runAll, whyNot } from './calls.ts';
import { compareExpect, describe } from './compare.ts';
import { loadApp, loadAppCases, type App, type AppCase, type Expect } from './config.ts';
import { runTwice, unstable, withOriginal, type Twice } from './original.ts';
import { portProgram, type Program } from './run.ts';
import { variantsOf, type Variant } from './variants.ts';

export const APP_CHECK_NAMES = [
  'obligations',
  'cases',
  'drift',
  'determinism',
  'replay',
  'fresh',
  'source',
  'types',
] as const;

type CheckName = (typeof APP_CHECK_NAMES)[number];

interface Context {
  dir: string;
  app: App;
  cases: AppCase[];
  findings: Findings<CheckName>;
  port: Program;
}

/** What `gated/` holds. */
const APP_FILES = ['app.json', 'package.json', 'cases.jsonl', 'src'];

function judgeObligations({ app, cases, findings }: Context): void {
  findings.expect('obligations', app.obligations.length);
  findings.judge('obligations', app.obligations.length);
  if (app.obligations.length === 0) {
    findings.problem('obligations', null, 'app.json lists no obligation');
  }
  const covered = new Set(cases.flatMap(({ covers }) => covers));
  for (const { id, name } of app.obligations) {
    if (!covered.has(id)) {
      findings.problem('obligations', null, `no case covers the obligation ${id} (${name})`);
    }
  }
  const known = new Set(app.obligations.map(({ id }) => id));
  for (const { id, covers } of cases) {
    for (const unknown of covers.filter((name) => !known.has(name))) {
      findings.problem('obligations', null, `case ${id} covers ${unknown}, which is not an obligation`);
    }
  }
}

function judgeDrift({ dir, app, findings }: Context): void {
  findings.expect('drift', app.source.files.length);
  findings.judge('drift', app.source.files.length);
  for (const file of changedSources(dir, app)) {
    findings.problem('drift', null, `${file} is not what app record saw`);
  }
}

/** `cases` and `determinism`: the original on the recorded cases. */
function judgeOriginal({ app, cases, findings }: Context, runs: Map<string, Twice>): void {
  findings.expect('cases', cases.length);
  findings.expect('determinism', cases.length);
  if (cases.length === 0) {
    findings.problem('cases', null, 'cases.jsonl holds no case');
  }
  for (const { id, expect } of cases) {
    const twice = runs.get(id);
    if (twice === undefined) {
      throw new Error(`engine defect: no run of the case ${id}`);
    }
    findings.judge('cases');
    findings.judge('determinism');
    const different = unstable(app, id, twice);
    if (different !== null) {
      findings.problem('determinism', null, `${id}: ${different}`);
    }
    const { first } = twice;
    if (expect === null) {
      findings.problem('cases', null, `${id}: no expect; run app record`);
    } else if (first === 'skipped' || first.expect === undefined) {
      findings.problem('cases', null, `${id}: the original ${whyNot(first)}`);
    } else if (different === null) {
      const differences = compareExpect(expect, first.expect, id, app.decisions);
      if (differences.length > 0) {
        findings.problem('cases', null, `${id}: the original no longer gives what is recorded: ${describe(differences)}`);
      }
    }
  }
}

/** What one input of a check asks of the port. */
interface Comparison {
  id: string;
  /** The case whose `mask` decisions apply. */
  from: string;
  label: string;
  input: Variant['input'];
  expected: Expect;
}

/** Runs the port on the inputs and compares; an input it was not run on is not judged. */
async function judgePort(context: Context, name: 'replay' | 'fresh', comparisons: Comparison[]): Promise<void> {
  const { app, findings, port } = context;
  const answers = await runAll(port, comparisons, false);
  let skipped = 0;
  for (const { id, from, label, expected } of comparisons) {
    const answer = answerOf(answers, id);
    if (answer === 'skipped') {
      skipped += 1;
      continue;
    }
    findings.judge(name);
    if (answer.expect === undefined) {
      findings.problem(name, null, `${label}: the port: ${answer.failure}`);
      continue;
    }
    const differences = compareExpect(expected, answer.expect, from, app.decisions);
    if (differences.length > 0) {
      findings.problem(name, null, `${label}: ${describe(differences)}`);
    }
  }
  if (skipped > 0) {
    const why = 'calls kept ending the process of the port';
    findings.lead(name, `${skipped} of ${comparisons.length} inputs were not run: ${why}`);
    findings.problem(name, null, `${skipped} inputs were not run`);
  }
}

async function judgeReplay(context: Context): Promise<void> {
  const { cases, findings } = context;
  findings.expect('replay', cases.length);
  const comparisons = cases.flatMap(({ id, input, expect }): Comparison[] =>
    expect === null ? [] : [{ id, from: id, label: id, input, expected: expect }],
  );
  for (const { id, expect } of cases) {
    if (expect === null) {
      findings.problem('replay', null, `${id}: nothing is recorded to compare with`);
    }
  }
  if (cases.length === 0) {
    findings.problem('replay', null, 'cases.jsonl holds no case');
  }
  await judgePort(context, 'replay', comparisons);
}

/** `fresh`: original and port on inputs that no case records. */
async function judgeFresh(context: Context, original: Program): Promise<void> {
  const { cases, findings } = context;
  const variants = variantsOf(cases);
  const varied = new Set(variants.map(({ from }) => from));
  const fixed = cases.filter(({ id }) => !varied.has(id)).map(({ id }) => id);
  const unvaried =
    `no new input can be made from ${fixed.join(', ')}: only lines, words and requests are varied, ` +
    'never argv, env, file names, methods, paths or headers';
  if (variants.length === 0) {
    findings.warn('fresh', unvaried);
    return;
  }
  const answers = await runAll(original, variants, true);
  const comparisons: Comparison[] = [];
  const failed: string[] = [];
  let skipped = 0;
  for (const { id, from, input } of variants) {
    const answer = answerOf(answers, id);
    if (answer === 'skipped') {
      skipped += 1;
    } else if (answer.expect === undefined) {
      failed.push(`${id} (${answer.failure})`);
    } else {
      comparisons.push({ id, from, label: `${id}`, input, expected: answer.expect });
    }
  }
  findings.expect('fresh', comparisons.length + skipped);
  if (skipped > 0) {
    findings.problem('fresh', null, `the original was not run on ${skipped} inputs: it kept failing`);
  }
  if (failed.length > 0) {
    findings.note('fresh', `${failed.length} inputs were dropped because the original failed on them: ${failed.join(', ')}`);
  }
  if (comparisons.length === 0 && skipped === 0) {
    findings.problem('fresh', null, 'no new input was compared');
  }
  if (fixed.length > 0) {
    findings.note('fresh', unvaried);
  }
  await judgePort(context, 'fresh', comparisons);
}

function judgeCode({ dir, app, findings }: Context): void {
  const dependencies = app.decisions.filter((decision): decision is Dependency => decision.kind === 'dependency');
  const files = portFiles(dir);
  const looked = (name: 'source' | 'types'): ((seen: string[]) => void) => {
    findings.expect(name, files.length);
    if (!files.includes(resolve(dir, app.port.entry))) {
      findings.problem(name, null, `${app.port.entry} does not exist`);
    }
    return (seen) => findings.judge(name, new Set(seen.filter((file) => files.includes(file))).size);
  };
  const profile = app.kind === 'cli' ? 'app-cli' : 'app-http';
  for (const { rule, file, line, message } of checkSource({ dir, profile, dependencies, seen: looked('source') })) {
    findings.problem('source', null, `${file}:${line} ${rule}: ${message}`);
  }
  // The original may be in any language; only a JavaScript one can read a replacement text as a port does.
  const scripts = app.source.files.filter((file) => /\.[mc]?js$/.test(file));
  const root = sourceRootOf(dir, app);
  const present = scripts.map((file) => resolve(root, file)).filter((file) => existsSync(file));
  const replacesText = present.length > 0 && scriptsReplaceText(present);
  for (const { file, line, message } of checkTypes({ dir, dependencies, replacesText, seen: looked('types') })) {
    findings.problem('types', null, `${file}:${line} ${message}`);
  }
}

/**
 * Runs every check, writes `gate.json` and, when the application passes, `gated/`.
 *
 * @throws PreconditionError or SchemaError when the folder cannot be judged; no `gate.json` is left then.
 */
export async function runAppGate(dir: string): Promise<GateReport> {
  // A verdict of an earlier run must not outlive a run that stops half way.
  rmSync(join(dir, 'gate.json'), { force: true });
  requireModulePackage(dir);
  const app = loadApp(dir);
  requireDependencies(dir, app);
  if (!existsSync(join(dir, 'src'))) {
    throw new PreconditionError(`${join(dir, 'src')} does not exist; the port is ${join(dir, app.port.entry)}`);
  }
  removeLeftovers(dir);
  const judged = unitFiles(dir, APP_FILES);
  const cases = loadAppCases(dir, app);
  const dependencies = app.decisions.some(({ kind }) => kind === 'dependency');
  const context: Context = {
    dir,
    app,
    cases,
    findings: new Findings(),
    port: portProgram(dir, app.port.entry, dependencies),
  };
  const { findings } = context;

  judgeObligations(context);
  judgeDrift(context);
  await withOriginal(dir, app, async (original) => {
    judgeOriginal(context, await runTwice(original, cases));
    await judgeReplay(context);
    if (findings.passed('replay')) {
      await judgeFresh(context, original);
    }
  });
  judgeCode(context);

  const checks: Check[] = APP_CHECK_NAMES.map((name) => findings.check(name));
  const passed = checks.every(({ name, outcome }) => outcome === 'pass' || (name === 'fresh' && outcome === 'warning'));
  const report: GateReport = {
    schema: 1,
    kind: 'app',
    name: app.app,
    passed,
    created: new Date().toISOString(),
    engine: { version: engineVersion(), node: process.versions.node },
    seed: 0,
    checks,
    targets: [],
    decisions: app.decisions,
  };
  if (!sameFiles(judged, unitFiles(dir, APP_FILES))) {
    throw new PreconditionError('the application folder changed while the gate ran; run it again');
  }
  if (passed) {
    snapshotGated(dir, judged);
  }
  writeAtomic(join(dir, 'gate.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}
