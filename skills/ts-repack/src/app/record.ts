// `app record`: what the original does on every case, written as `expect` into `cases.jsonl`, and a
// copy of its files (references/engine.md sections 11 and 12).
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { publishRecord, removeLeftovers, requireModulePackage, snapshotSource, writeAtomic } from '../unit.ts';
import { whyNot } from './calls.ts';
import { caseLine, loadApp, loadAppCases, type AppCase } from './config.ts';
import { runTwice, unstable, withOriginal } from './original.ts';

export interface Recorded {
  cases: number;
  /** One line per case that did not give a result that can be relied on. */
  problems: string[];
}

export async function recordApp(dir: string): Promise<Recorded> {
  requireModulePackage(dir);
  const app = loadApp(dir);
  const cases = loadAppCases(dir, app);
  removeLeftovers(dir);
  // A verdict on the earlier record says nothing about this one.
  rmSync(join(dir, 'gate.json'), { force: true });
  return publishRecord(dir, async (into) => {
    snapshotSource(dir, app, into);
    const runs = await withOriginal(dir, app, (program) => runTwice(program, cases));
    const problems: string[] = [];
    const written = cases.map((entry): AppCase => {
      const twice = runs.get(entry.id);
      if (twice === undefined) {
        throw new Error(`engine defect: no run of the case ${entry.id}`);
      }
      const { first } = twice;
      const failure = whyNot(first) ?? unstable(app, entry.id, twice);
      if (failure !== null) {
        problems.push(`${entry.id}: ${failure}`);
      }
      return { ...entry, expect: first === 'skipped' ? null : (first.expect ?? null) };
    });
    writeAtomic(join(into, 'cases.jsonl'), written.map(caseLine).join(''));
    if (cases.length === 0) {
      problems.push('cases.jsonl holds no case');
    }
    return { cases: cases.length, problems };
  });
}
