// The worker that imports `<unit>/src/port.ts` and calls its exports.
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Target } from '../schema.ts';
import { guardIntrinsics } from './intrinsics.ts';
import { observe, type Callee } from './observe.ts';
import { serve } from './serve.ts';

/** Ways from `process` to a builtin, to native code or to another process. */
const BLOCKED = [
  'getBuiltinModule', 'binding', '_linkedBinding', 'dlopen', 'kill', '_kill', '_debugProcess', 'execve',
];

/** The permission model restricts neither signals nor these lookups, so the worker takes them away. */
function sealProcess(): void {
  for (const name of BLOCKED) {
    const refuse = (): never => {
      throw new Error(`port code may not use process.${name}`);
    };
    Object.defineProperty(process, name, { value: refuse, writable: false, configurable: false });
  }
  Object.defineProperty(process, 'mainModule', { value: undefined, writable: false, configurable: false });
  // Named imports of `node:process` follow the object only after this.
  syncBuiltinESMExports();
}

await serve(async (request) => {
  const entry = pathToFileURL(join(request.root, request.files[0] as string)).href;
  sealProcess();
  const intrinsics = guardIntrinsics();
  const exports: Record<string, unknown> = await import(entry);
  const replaced = intrinsics.restore();
  if (replaced !== '') {
    throw new Error(`port.ts replaced built-ins: ${replaced}`);
  }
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
        check: intrinsics.restore,
      });
      return { observation, effects: [] };
    },
    async end() {
      return [];
    },
  };
});
