// `gate <unit-dir> [--seed <n>] [--fresh <n>] [--json]` (references/engine.md sections 9 and 12).
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { runGate } from '../gate.ts';
import type { GateReport } from '../schema.ts';
import { command, count, onlyArgument } from './shared.ts';

const SHOWN = 5;
/** Every place that was not reached asks for an input or a decision, so more of them are shown. */
const SHOWN_GAPS = 50;

function text(report: GateReport): string {
  const checks = report.checks.flatMap((check) => {
    const limit = check.name === 'coverage' ? SHOWN_GAPS : SHOWN;
    const more = check.name === 'coverage' && check.details.length > limit;
    return [
      `${check.name}: ${check.outcome} (${check.summary})`,
      ...check.details.slice(0, limit).map((detail) => `  ${detail}`),
      ...(more ? [`  ${check.details.length - limit} more in gate.json`] : []),
    ];
  });
  const targets = report.targets.map(
    (target) => `${target.name}: ${target.status}, ${target.cases} cases, ${target.fresh} new inputs`,
  );
  return [...checks, ...targets, `seed ${report.seed}`, report.passed ? 'PASSED' : 'NOT PASSED', ''].join('\n');
}

/**
 * Removes the earlier `gate.json` of every unit folder among the arguments before they are judged, so
 * that no verdict outlives a command that fails on them. The value of a misspelled option reads as
 * one more folder, so which of them was meant is not known.
 */
function forgetVerdict(argv: string[]): void {
  const { positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: { seed: { type: 'string' }, fresh: { type: 'string' }, json: { type: 'boolean' } },
  });
  // A folder without `unit.json` is not a unit, and nothing of it is touched.
  for (const dir of positionals.filter((entry) => existsSync(join(entry, 'unit.json')))) {
    rmSync(join(dir, 'gate.json'), { force: true });
  }
}

export async function run(argv: string[]): Promise<number> {
  return command(async () => {
    forgetVerdict(argv);
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { seed: { type: 'string' }, fresh: { type: 'string' }, json: { type: 'boolean' } },
    });
    const dir = onlyArgument(positionals, 'gate <unit-dir> [--seed <n>] [--fresh <n>] [--json]');
    const seed = count(values.seed, 'seed', undefined);
    const fresh = count(values.fresh, 'fresh', undefined);
    const report = await runGate(dir, {
      ...(seed === undefined ? {} : { seed }),
      ...(fresh === undefined ? {} : { fresh }),
    });
    process.stdout.write(values.json === true ? `${JSON.stringify(report)}\n` : text(report));
    return report.passed ? 0 : 1;
  });
}
