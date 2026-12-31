import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';

interface Tool {
  name: string;
  status: 'ok' | 'missing' | 'unsupported';
  version?: string;
  required: boolean;
}

type Finding = Pick<Tool, 'status' | 'version'>;

const require = createRequire(import.meta.url);

function judged(version: string, supported: boolean): Finding {
  return { status: supported ? 'ok' : 'unsupported', version };
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

/** Reads the version of an engine dependency from its installed package.json. */
function packageVersion(name: string): string | undefined {
  let path: string;
  try {
    path = require.resolve(`${name}/package.json`);
  } catch (error: unknown) {
    if (hasCode(error, 'MODULE_NOT_FOUND')) {
      return undefined;
    }
    throw error;
  }
  const manifest: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof manifest === 'object' && manifest !== null && 'version' in manifest) {
    return String(manifest.version);
  }
  throw new Error(`${path} has no version`);
}

function dependency(name: string, supports: (version: string) => boolean): Finding {
  const version = packageVersion(name);
  return version === undefined ? { status: 'missing' } : judged(version, supports(version));
}

/** Runs a tool found on PATH and judges the version it prints. */
function external(
  command: string,
  argument: string,
  pattern: RegExp,
  supports: (major: number, minor: number) => boolean,
): Finding {
  const result = spawnSync(command, [argument], { encoding: 'utf8', timeout: 30_000 });
  if (hasCode(result.error, 'ENOENT')) {
    return { status: 'missing' };
  }
  const version = result.status === 0 ? pattern.exec(result.stdout)?.[1] : undefined;
  if (version === undefined) {
    return { status: 'unsupported' };
  }
  const [major, minor] = version.split('.').map((part) => Number(part));
  return judged(version, supports(major ?? 0, minor ?? 0));
}

function inspect(): Tool[] {
  const node = process.versions.node;
  return [
    { name: 'node', required: true, ...judged(node, Number(node.split('.')[0]) >= 24) },
    { name: 'typescript', required: true, ...dependency('typescript', (version) => version === '6.0.3') },
    { name: 'types-node', required: true, ...dependency('@types/node', (version) => version.startsWith('24.')) },
    // Every worker runs under these two of util-linux.
    { name: 'setpriv', required: true, ...external('setpriv', '--version', /util-linux (\d+\.\d+(?:\.\d+)?)/, () => true) },
    { name: 'prlimit', required: true, ...external('prlimit', '--version', /util-linux (\d+\.\d+(?:\.\d+)?)/, () => true) },
    {
      name: 'python',
      required: false,
      ...external('python3', '--version', /^Python (\d+\.\d+\.\d+)/, (major, minor) => major === 3 && minor >= 12),
    },
    { name: 'go', required: false, ...external('go', 'version', /^go version go(\d+\.\d+(?:\.\d+)?)/, () => true) },
  ];
}

/** Implements `doctor [--json]` (references/engine.md section 12.1). */
export async function run(argv: string[]): Promise<number> {
  let json: boolean;
  try {
    json = parseArgs({ args: argv, options: { json: { type: 'boolean' } } }).values.json ?? false;
  } catch (error: unknown) {
    // parseArgs reports unknown options and positionals as TypeError.
    if (error instanceof TypeError) {
      process.stderr.write(`${error.message}\n`);
      return 2;
    }
    throw error;
  }
  const tools = inspect();
  const ok = tools.every((tool) => !tool.required || tool.status === 'ok');
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok, tools })}\n`);
  } else {
    for (const tool of tools) {
      process.stdout.write(`${[`${tool.name}:`, tool.status, tool.version].filter(Boolean).join(' ')}\n`);
    }
  }
  return ok ? 0 : 1;
}
