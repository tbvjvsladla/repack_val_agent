// Runs the port in a process that may only read the unit and the engine (references/engine.md 7.3).
import { existsSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Call, CallResult } from './lang/types.ts';
import { runSession } from './protocol.ts';
import type { Unit } from './schema.ts';
import { portFiles } from './checks/files.ts';
import { watchedFile } from './watch.ts';

export interface PortRequest {
  unit: Unit;
  unitDir: string;
  calls: Call[];
  timeoutMs: number;
  memoryMb: number;
}

/** What the port answered, and the files whose module state its worker watched; null when it did not load. */
export interface PortRun {
  results: CallResult[];
  watched: string[] | null;
}

/** Calls the exports of `<unit>/src/port.ts` and observes them. */
export async function runPort(request: PortRequest): Promise<PortRun> {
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
      watch: portFiles(root).map((path) => watchedFile(root, relative(root, path))),
    },
    calls: request.calls,
    timeoutMs: request.timeoutMs,
    memoryMb: request.memoryMb,
  });
  const failure = session.loadFailure;
  if (failure === null) {
    return { results: session.results, watched: session.watched };
  }
  const error = { kind: 'LoadError', message: failure };
  const rest = request.calls.slice(session.results.length);
  const results = [...session.results, ...rest.map((call) => ({ id: call.id, observation: { ok: false, error } }))];
  return { results, watched: null };
}
