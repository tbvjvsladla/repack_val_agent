// The block and `connect.py` for a Python original (references/engine.md section 10).
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Target, Unit } from '../schema.ts';
import { PreconditionError } from '../unit.ts';

const ENGINE = realpathSync(fileURLToPath(new URL('..', import.meta.url)));

/** A Python string literal of ASCII only: the original may be in another encoding than UTF-8. */
function literal(text: string): string {
  return JSON.stringify(text).replace(/[\u007f-\u{10ffff}]/gu, (found) => {
    const point = found.codePointAt(0) as number;
    return point > 0xffff ? `\\U${point.toString(16).padStart(8, '0')}` : `\\u${point.toString(16).padStart(4, '0')}`;
  });
}

/** `<unit>/connect.py`: what the engine knows at `enable`, for `src/connect/client.py`. */
export function connectModule(dir: string, unit: Unit): string {
  const root = realpathSync(dir);
  // The permissions of the port worker (engine.md 7.3).
  const allowRead = [ENGINE, join(root, 'src'), join(root, 'package.json')];
  const modules = join(root, 'node_modules');
  if (unit.decisions.some((decision) => decision.kind === 'dependency') && existsSync(modules)) {
    allowRead.push(modules, realpathSync(modules));
  }
  const config = {
    node: process.execPath,
    flags: [
      '--no-warnings',
      '--permission',
      '--disallow-code-generation-from-strings',
      ...allowRead.map((path) => `--allow-fs-read=${path}`),
    ],
    unit: root,
    targets: unit.targets,
  };
  const client = join(ENGINE, 'connect', 'client.py');
  return `# Written by ts-repack enable. The original files of the unit load it from their marker blocks.
import json
import sys
import types

_CLIENT = ${literal(client)}
_client = types.ModuleType("_ts_repack_client")
_client.__file__ = _CLIENT
with open(_CLIENT, "rb") as _source:
    exec(compile(_source.read(), _CLIENT, "exec"), _client.__dict__)
wrap = _client.connect(json.loads(${literal(JSON.stringify(config))})).wrap
`;
}

export function pythonBody(dir: string, targets: Target[]): string {
  const path = join(realpathSync(dir), 'connect.py');
  return `def _ts_repack_connect():
    import sys, types

    path = ${literal(path)}
    name = "_ts_repack_connect_" + path.encode("utf-8", "surrogateescape").hex()
    module = sys.modules.get(name)
    if module is None:
        module = types.ModuleType(name)
        module.__file__ = path
        with open(path, "rb") as source:
            exec(compile(source.read(), path, "exec"), module.__dict__)
        module = sys.modules.setdefault(name, module)
    return module


${targets.map(({ name }) => `${name} = _ts_repack_connect().wrap("${name}", ${name})\n`).join('')}del _ts_repack_connect
`;
}

/** Why the Python original cannot be connected; `text` is the file with the block, as latin-1. */
export function pythonProblems(root: string, files: string[], file: string, targets: Target[], text: string): string[] {
  const request = {
    root,
    file,
    files,
    targets: targets.map(({ name, params }) => ({ name, params: params.map((param) => param.name) })),
    text,
  };
  const script = join(ENGINE, 'connect', 'analyze.py');
  const run = spawnSync('python3', ['-I', '-B', script], { input: JSON.stringify(request), encoding: 'utf8', timeout: 60_000 });
  if (run.status !== 0) {
    throw new PreconditionError(`cannot read the Python source: ${run.error?.message ?? run.stderr.trim()}`);
  }
  return (JSON.parse(run.stdout) as { problems: string[] }).problems;
}
