// The worker that imports `<unit>/src/port.ts` and calls its exports.
import Module, { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Effect } from '../lang/types.ts';
import type { Target } from '../schema.ts';
import { guardIntrinsics } from './intrinsics.ts';
import { observe, type Callee } from './observe.ts';
import { serve } from './serve.ts';
import { watchModules } from './state.ts';
import { moduleStateError } from '../protocol.ts';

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
  // A load hook of the port could strip what the module state is watched with.
  for (const name of ['register', 'registerHooks']) {
    const refuse = (): never => {
      throw new Error(`port code may not use module.${name}`);
    };
    Object.defineProperty(Module, name, { value: refuse, writable: false, configurable: false });
  }
  // Named imports of `node:process` and `node:module` follow the objects only after this.
  syncBuiltinESMExports();
}

await serve(async (request) => {
  const entry = pathToFileURL(join(request.root, request.files[0] as string)).href;
  const watch = watchModules(request.watch ?? []);
  sealProcess();
  const intrinsics = guardIntrinsics();
  watch.settle();
  const exports: Record<string, unknown> = await import(entry);
  const replaced = intrinsics.restore();
  if (replaced !== '') {
    throw new Error(`port.ts replaced built-ins: ${replaced}`);
  }
  const changedByLoad = await watch.start();
  if (changedByLoad.length > 0) {
    throw new Error(`loading port.ts changed built-ins: ${changedByLoad.join(', ')}`);
  }
  const stateChanges = (): string[] => watch.changes().map(({ detail }) => detail);
  const targets = new Map<string, Target>(request.targets.map((target) => [target.name, target]));
  return {
    watched: watch.hooked,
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
      // Against the state after the call before, so what ran on since then counts too.
      const changed = stateChanges();
      const replacedBuiltin = observation.error?.kind === 'ReplacedBuiltin';
      return { observation: changed.length > 0 && !replacedBuiltin ? moduleStateError(changed) : observation, effects: [] };
    },
    async end() {
      const effects = [...stateChanges(), ...watch.functionChanges()].map((detail): Effect => {
        return { target: '', kind: 'module-state', detail, file: 'src/port.ts', line: 1, via: 'runtime' };
      });
      return { gaps: [], effects };
    },
  };
});
