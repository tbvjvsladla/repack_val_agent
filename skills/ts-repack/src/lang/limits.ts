// What reading the source of an original may take (references/engine.md section 7.5).
import { createContext, Script } from 'node:vm';
import { RunnerError } from './types.ts';

/** Only the tests change these. */
export const analysisLimits = { timeoutMs: 60_000, memoryMb: 2048 };

/** The error of an analysis of a `language` source that did not end in time. */
export const tookTooLong = (language: string): RunnerError =>
  new RunnerError(`reading the ${language} source did not finish within ${analysisLimits.timeoutMs} ms`);

/** Runs a synchronous analysis in this process and stops it when it exceeds its time. */
export function withinTime<T>(language: string, work: () => T): T {
  try {
    // Only a script can be given a time: it stops whatever runs under it, functions of this realm too.
    return new Script('work()').runInContext(createContext({ work }), { timeout: analysisLimits.timeoutMs }) as T;
  } catch (error: unknown) {
    const { code, name, message } = error as NodeJS.ErrnoException;
    // The reading recurses with the source: thousands of terms in one expression are more than the stack holds.
    if (name === 'RangeError' && message === 'Maximum call stack size exceeded') {
      throw new RunnerError(`cannot read the ${language} source: an expression is nested too deeply`, { cause: error });
    }
    if (code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      throw error;
    }
    throw tookTooLong(language);
  }
}
