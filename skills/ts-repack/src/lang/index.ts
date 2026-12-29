// Loads the recorder of a language when it is asked for (references/engine.md section 13).
import { existsSync } from 'node:fs';
import type { Language } from '../schema.ts';
import { RunnerError, type Recorder } from './types.ts';

/** The recorder of the language; its module is imported on the first request. */
export async function getRecorder(language: Language): Promise<Recorder> {
  const url = new URL(`./${language}.ts`, import.meta.url);
  if (!existsSync(url)) {
    throw new RunnerError(`not implemented: recorder for ${language}`);
  }
  const module: { recorder: Recorder } = await import(url.href);
  return module.recorder;
}
