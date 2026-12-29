// Runs the port in a process that may only read the unit and the engine (references/engine.md 7.3).
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { Call, CallResult } from './lang/types.ts';
import { runSession } from './protocol.ts';
import type { Unit } from './schema.ts';

export interface PortRequest {
  unit: Unit;
  unitDir: string;
  calls: Call[];
  timeoutMs: number;
  memoryMb: number;
}

/** Calls the exports of `<unit>/src/port.ts` and observes them. */
export async function runPort(request: PortRequest): Promise<CallResult[]> {
  const root = realpathSync(request.unitDir);
  const allowRead = [join(root, 'src'), join(root, 'package.json')];
  const modules = join(root, 'node_modules');
  if (request.unit.decisions.some((decision) => decision.kind === 'dependency') && existsSync(modules)) {
    allowRead.push(modules, realpathSync(modules));
  }
  const session = await runSession({
    worker: 'port',
    allowRead,
    cwd: root,
    allowInspector: false,
    load: {
      language: request.unit.language,
      root,
      files: ['src/port.ts'],
      targets: request.unit.targets,
      coverage: false,
    },
    calls: request.calls,
    timeoutMs: request.timeoutMs,
    memoryMb: request.memoryMb,
  });
  const failure = session.loadFailure;
  if (failure === null) {
    return session.results;
  }
  const error = { kind: 'LoadError', message: failure };
  const rest = request.calls.slice(session.results.length);
  return [...session.results, ...rest.map((call) => ({ id: call.id, observation: { ok: false, error } }))];
}
