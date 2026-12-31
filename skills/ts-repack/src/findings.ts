// What the checks of a gate found, and what that makes of each (references/engine.md section 9).
import type { Check } from './schema.ts';

export const MAX_DETAILS = 50;

/** A part of the engine did not do what it was asked; exit code 3, and no verdict. */
export function defect(what: string): never {
  throw new Error(`engine defect: ${what}`);
}

/** What one check had to judge. */
interface Tally {
  expected: number;
  judged: number;
  /** Why judging nothing is right. */
  exempt?: string;
  /** Why there was nothing to judge, where that is a warning. */
  warned?: string;
}

/** One reason against a check; `target` is null when it is about the whole unit. */
export interface Problem {
  target: string | null;
  text: string;
}

/** The findings of every check while the gate runs. */
export class Findings<CheckName extends string> {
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

  /** Says why there was nothing to judge, in a check that then neither passes nor blocks. */
  warn(name: CheckName, why: string): void {
    this.#tally(name).warned = why;
  }

  problemsOf(name: CheckName): readonly Problem[] {
    return this.#problems.get(name) ?? [];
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
    const { expected, judged, exempt, warned } = tally;
    if (judged > expected || (judged < expected && !failed)) {
      defect(`${name} judged ${judged} of ${expected}`);
    }
    if (failed) {
      return name === 'representation' ? 'warning' : 'fail';
    }
    if (warned !== undefined && expected === 0) {
      return 'warning';
    }
    return expected > 0 || exempt !== undefined ? 'pass' : 'fail';
  }

  check(name: CheckName): Check {
    const problems = this.#problems.get(name) ?? [];
    const leads = this.#leads.get(name) ?? [];
    const details = [...leads, ...problems.map((problem) => problem.text), ...(this.#notes.get(name) ?? [])];
    const outcome = this.outcome(name);
    const { expected, judged, exempt, warned } = this.#tallies.get(name) ?? { expected: 0, judged: 0 };
    let summary = outcome === 'not_run' ? 'not run' : 'ok';
    if (problems.length > 0) {
      summary = `${problems.length} problems`;
    } else if (outcome === 'fail') {
      summary = 'nothing was judged';
    }
    const why = exempt ?? warned;
    if (why !== undefined && expected === 0) {
      summary = warned === undefined ? summary : 'nothing to judge';
      details.push(why);
    }
    // What is left to reach is listed whole; the terminal shows a part of it.
    const shown = name === 'coverage' ? details : details.slice(0, MAX_DETAILS);
    return { name, outcome, summary, details: shown, expected, judged };
  }
}
