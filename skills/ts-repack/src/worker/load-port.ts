// Imports `<unit>/src/port.ts` in a sealed process and calls its exports: what the port worker of the engine
// and the resident process of a connected Python original (`src/connect/serve.ts`) share.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Effect } from '../lang/types.ts';
import type { Target } from '../schema.ts';
import { guardIntrinsics } from './intrinsics.ts';
import { observe, type Callee } from './observe.ts';
import { sealProcess } from './seal.ts';
import type { Handlers } from './serve.ts';
import { watchModules } from './state.ts';
import { moduleStateError, type LoadRequest } from '../protocol.ts';

export async function loadPort(request: LoadRequest): Promise<Handlers> {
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
}
