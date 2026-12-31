// Running a program over the cases of an application: each case once, in the order given, until the
// program has ended too often to go on (references/engine.md sections 7.5 and 11.3).
import { Endings } from '../protocol.ts';
import type { Input } from './config.ts';
import { runInput, type Outcome, type Program } from './run.ts';

/** One input to run, under the id its result is read by. */
export interface Asked {
  id: string;
  input: Input;
}

/** The outcome of a case, or that it was not run. */
export type Answer = Outcome | 'skipped';

const APP = 'app';

/** Runs the inputs one after another; an outcome without a result counts as an ending. */
export async function runAll(program: Program, asked: Asked[], original: boolean): Promise<Map<string, Answer>> {
  const endings = new Endings(
    asked.map(({ id }) => ({ id, target: APP, args: [] })),
    original,
  );
  const answers = new Map<string, Answer>();
  for (const { id, input } of asked) {
    if (endings.stopped(APP)) {
      answers.set(id, 'skipped');
      continue;
    }
    const outcome = await runInput(program, input);
    if (outcome.failure !== undefined) {
      endings.note(APP);
    }
    answers.set(id, outcome);
  }
  return answers;
}

export function answerOf(answers: Map<string, Answer>, id: string): Answer {
  const found = answers.get(id);
  if (found === undefined) {
    throw new Error(`engine defect: no result for the case ${id}`);
  }
  return found;
}

/** Why there is no result, for the details of a check. */
export const whyNot = (answer: Answer): string | undefined => (answer === 'skipped' ? 'was not run' : answer.failure);
