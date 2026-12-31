// What the unit commands share: argument reading and the exit code of a command that cannot run.
import { SchemaError, type GateReport } from '../schema.ts';
import { PreconditionError } from '../unit.ts';

/** What the file system says about a path the caller gave. */
const PATH_ERRORS = new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'EACCES', 'EPERM', 'ENAMETOOLONG', 'ELOOP', 'EROFS', 'ENOSPC']);

function codeOf(error: unknown): string {
  return error instanceof Error && 'code' in error ? String(error.code) : '';
}

/** Runs the body of a command; a usage or precondition error goes to stderr with exit code 2. */
export async function command(body: () => Promise<number>): Promise<number> {
  try {
    return await body();
  } catch (error: unknown) {
    const code = codeOf(error);
    const expected =
      error instanceof PreconditionError ||
      error instanceof SchemaError ||
      code.startsWith('ERR_PARSE_ARGS') ||
      PATH_ERRORS.has(code);
    if (!expected) {
      throw error;
    }
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }
}

/** The single positional argument of a command. */
export function onlyArgument(positionals: string[], usage: string): string {
  const [first, ...rest] = positionals;
  if (first === undefined || rest.length > 0) {
    throw new PreconditionError(`usage: ts-repack ${usage}`);
  }
  return first;
}

/** A non-negative integer option, or the fallback when it was not given. */
export function count<T>(value: string | undefined, name: string, fallback: T): number | T {
  if (value === undefined) {
    return fallback;
  }
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new PreconditionError(`--${name} takes a non-negative integer, not "${value}"`);
  }
  return Number(value);
}

const SHOWN = 5;
/** Every place that was not reached asks for an input or a decision, so more of them are shown. */
const SHOWN_GAPS = 50;

/** A gate report as a person reads it. */
export function reportText(report: GateReport): string {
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
