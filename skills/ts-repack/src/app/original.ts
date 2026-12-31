// Running the original of an application the way `app record` and `app gate` judge it: on every case
// twice, the second time in reverse order.
import { sourceRootOf, withCleanSource } from '../unit.ts';
import { asPrecondition } from '../original.ts';
import { answerOf, runAll, whyNot, type Answer, type Asked } from './calls.ts';
import { compareExpect } from './compare.ts';
import type { App } from './config.ts';
import { originalProgram, type Program } from './run.ts';

/** What the two runs of one case showed. */
export interface Twice {
  first: Answer;
  second: Answer;
}

/** Gives `use` the command of the original, run from a source root without marker blocks. */
export async function withOriginal<T>(dir: string, app: App, use: (program: Program) => Promise<T>): Promise<T> {
  return asPrecondition(async () =>
    withCleanSource(
      sourceRootOf(dir, app),
      app.source.files,
      (root) => use(originalProgram(app.source.command, root)),
      dir,
    ),
  );
}

export async function runTwice(program: Program, asked: Asked[]): Promise<Map<string, Twice>> {
  const first = await runAll(program, asked, true);
  const second = await runAll(program, asked.toReversed(), true);
  return new Map(asked.map(({ id }) => [id, { first: answerOf(first, id), second: answerOf(second, id) }]));
}

/** Why the two runs of a case do not agree, or null when they do. */
export function unstable(app: App, id: string, { first, second }: Twice): string | null {
  if (first === 'skipped' || second === 'skipped' || first.expect === undefined || second.expect === undefined) {
    const why = [whyNot(first), whyNot(second)];
    return why.every((reason) => reason === undefined)
      ? null
      : `the two runs cannot be compared: ${why.map((reason) => reason ?? 'finished').join(' / ')}`;
  }
  const differences = compareExpect(first.expect, second.expect, id, app.decisions);
  return differences.length === 0 ? null : `the second run differs: ${differences.join('; ').slice(0, 600)}`;
}
