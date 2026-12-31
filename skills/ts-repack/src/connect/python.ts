// The block and `connect.py` for a Python original (references/engine.md section 10).
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Target, Unit, ThrownClass } from '../schema.ts';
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
export function connectModule(dir: string, unit: Unit, exceptions: Analysis["exceptions"]): string {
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
    exceptions,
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

export function pythonBlocks(dir: string, lines: Record<string, number>): { line: number; body: string }[] {
  const path = join(realpathSync(dir), 'connect.py');
  const load = `def _ts_repack_connect():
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


_ts_repack = _ts_repack_connect()
del _ts_repack_connect
`;
  const ordered = Object.entries(lines).toSorted(([, a], [, b]) => a - b);
  return ordered.map(([name, line], index) => ({
    line,
    body: `${index === 0 ? load : ''}${name} = _ts_repack.wrap("${name}", ${name})\n${index === ordered.length - 1 ? 'del _ts_repack\n' : ''}`,
  }));
}

/** What `analyze.py` finds in the Python source. */
export interface Analysis {
  /** Why the file cannot be connected. */
  problems: string[];
  /** The last line of the `def` of each target to connect. */
  lines: Record<string, number>;
  /** Per file with targets, where the class of each exception name is. */
  exceptions: Record<string, Record<string, { module: string | null; name: string; file?: string }>>;
}

function analyzer(request: object): unknown {
  const script = join(ENGINE, 'connect', 'analyze.py');
  const run = spawnSync('python3', ['-I', '-B', script], { input: JSON.stringify(request), encoding: 'utf8', timeout: 60_000 });
  if (run.status !== 0) {
    throw new PreconditionError(`cannot read the Python source: ${run.error?.message ?? run.stderr.trim()}`);
  }
  return JSON.parse(run.stdout);
}

/** `kinds` holds the recorded classes of the exception names, per file with targets. */
export function analyzePython(
  root: string,
  unit: Unit,
  file: string,
  names: string[],
  kinds: Record<string, Record<string, ThrownClass[]>>,
  excluded: Record<string, number[]> = {},
): Analysis {
  const targets = unit.targets
    .filter((target) => target.file === file && names.includes(target.name))
    .map(({ name, params }) => ({ name, params: params.map((param) => param.name) }));
  return analyzer({ root, file, files: unit.source.files, targets, kinds, excluded }) as Analysis;
}

/** The syntax errors of a text that is about to be written; `text` is it as latin-1. */
export function pythonSyntaxProblems(file: string, text: string): string[] {
  return (analyzer({ file, compile: text }) as { problems: string[] }).problems;
}
