// The worker that imports `<unit>/src/port.ts` and calls its exports.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Target } from '../schema.ts';
import { observe, type Callee } from './observe.ts';
import { serve } from './serve.ts';

await serve(async (request) => {
  const entry = pathToFileURL(join(request.root, request.files[0] as string)).href;
  const exports: Record<string, unknown> = await import(entry);
  const targets = new Map<string, Target>(request.targets.map((target) => [target.name, target]));
  return {
    async call(call) {
      const target = targets.get(call.target);
      const callee = exports[call.target];
      if (target === undefined || typeof callee !== 'function') {
        const error = { kind: 'MissingExport', message: `port.ts does not export ${call.target}` };
        return { observation: { ok: false, error }, effects: [] };
      }
      const { observation } = await observe({
        target,
        callee: callee as Callee,
        args: call.args,
        dropOmitted: false,
        partial: request.language === 'go',
      });
      return { observation, effects: [] };
    },
    async end() {
      return [];
    },
  };
});
