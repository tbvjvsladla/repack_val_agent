// Loads the recorder of a language when it is asked for (references/engine.md section 13).
import { existsSync } from 'node:fs';
import type { Language } from '../schema.ts';
import { RunnerError, type Recorder, type RunRequest, type SharedState } from './types.ts';

interface LanguageModule {
  recorder: Recorder;
  sharedState: (sourceRoot: string, unit: RunRequest['unit']) => SharedState | Promise<SharedState>;
}

async function load(language: Language): Promise<LanguageModule> {
  const url = new URL(`./${language}.ts`, import.meta.url);
  if (!existsSync(url)) {
    throw new RunnerError(`not implemented: recorder for ${language}`);
  }
  return (await import(url.href)) as LanguageModule;
}

/** The recorder of the language; its module is imported on the first request. */
export async function getRecorder(language: Language): Promise<Recorder> {
  return (await load(language)).recorder;
}

/** What the targets of a unit read that is not theirs alone (references/engine.md section 10). */
export async function sharedState(sourceRoot: string, unit: RunRequest['unit']): Promise<SharedState> {
  return (await load(unit.language)).sharedState(sourceRoot, unit);
}
