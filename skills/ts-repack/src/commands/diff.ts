// `diff <unit-dir>`: the recorded cases on the port alone; writes nothing (references/engine.md section 12).
import { parseArgs } from 'node:util';
import { compareObservations } from '../compare.ts';
import { asPrecondition, MEMORY_MB, TIMEOUT_MS } from '../original.ts';
import { runPort } from '../port-runner.ts';
import { missingTypes } from '../schema.ts';
import { loadCases, loadNotRun, loadUnit, PreconditionError, requireDependencies, requireModulePackage } from '../unit.ts';
import { command, count, onlyArgument } from './shared.ts';

const USAGE = 'diff <unit-dir> [--target <name>] [--limit <n>] [--json]';
export const DEFAULT_LIMIT = 20;

export async function run(argv: string[]): Promise<number> {
  return command(async () => {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { target: { type: 'string' }, limit: { type: 'string' }, json: { type: 'boolean' } },
    });
    const dir = onlyArgument(positionals, USAGE);
    const limit = count(values.limit, 'limit', DEFAULT_LIMIT);
    requireModulePackage(dir);
    const unit = loadUnit(dir);
    requireDependencies(dir, unit);
    const missing = missingTypes(unit);
    if (missing.length > 0) {
      throw new PreconditionError(`types are missing in unit.json: ${missing.join(', ')}`);
    }
    const notRun = loadNotRun(dir);
    if (notRun !== null) {
      throw new PreconditionError(
        `the last record did not run the original because of a side effect, so there is no case; ${notRun.join('; ')}`,
      );
    }
    const cases = loadCases(dir).filter((entry) => values.target === undefined || entry.target === values.target);
    if (cases.length === 0) {
      throw new PreconditionError('there is no recorded case to compare');
    }
    const calls = cases.map(({ id, target, args }) => ({ id, target, args }));
    const { results } = await asPrecondition(() =>
      runPort({ unit, unitDir: dir, calls, timeoutMs: TIMEOUT_MS, memoryMb: MEMORY_MB }),
    );
    const observations = new Map(results.map((result) => [result.id, result.observation]));
    const different = cases.flatMap(({ id, target: name, expect }) => {
      const target = unit.targets.find((entry) => entry.name === name);
      const actual = observations.get(id);
      if (target === undefined || actual === undefined) {
        throw new Error(`the port has no result for ${id}`);
      }
      const differences = compareObservations(expect, actual, { target, decisions: unit.decisions });
      return differences.length === 0 ? [] : [{ id, target: name, differences }];
    });
    if (values.json === true) {
      const shown = different.slice(0, limit);
      process.stdout.write(`${JSON.stringify({ cases: cases.length, total: different.length, different: shown })}\n`);
    } else {
      for (const { id, differences } of different.slice(0, limit)) {
        for (const { path, expected, actual, reason } of differences) {
          process.stdout.write(`${id} ${path}: ${reason}; expected ${expected}, got ${actual}\n`);
        }
      }
      const skipped = results.filter((result) => result.observation.skipped).length;
      if (skipped > 0) {
        process.stdout.write(`${skipped} calls were not run after calls of their target kept ending the process; they count as differences\n`);
      }
      process.stdout.write(`${different.length} of ${cases.length} cases differ\n`);
    }
    return different.length === 0 ? 0 : 1;
  });
}
