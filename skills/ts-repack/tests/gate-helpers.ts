// What the gate test files (`gate*.test.ts`) share.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type Parts } from '../src/gate.ts';
import { getRecorder } from '../src/lang/index.ts';
import type { CallResult, Recorder, RunRequest, RunResult } from '../src/lang/types.ts';

export interface Report {
  schema: number;
  kind: string;
  name: string;
  passed: boolean;
  created: string;
  engine: { version: string; node: string };
  seed: number;
  checks: { name: string; outcome: string; summary: string; details: string[] }[];
  targets: { name: string; status: string; cases: number; fresh: number; exhaustive: boolean }[];
  decisions: unknown[];
}
export interface MarkerModule {
  stripMarker(bytes: Uint8Array): Uint8Array;
  appendMarker(bytes: Uint8Array, comment: '#' | '//', unit: string, body: string): Uint8Array;
}
// Not a literal specifier, so `tsc` stays usable for other modules while src/marker.ts is absent.
export async function markerModule(): Promise<MarkerModule> {
  const specifier = new URL('../src/marker.ts', import.meta.url).href;
  return (await import(specifier)) as MarkerModule;
}
export const INT = { kind: 'int', min: -1000, max: 1000 };
export const STRING = { kind: 'string' };
export const BOOL = { kind: 'bool' };
export const FLOAT = { kind: 'float' };
export const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
export function cli(args: string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', timeout: 120_000 });
}
export function write(path: string, text: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
export const hasGo = spawnSync('go', ['version']).status === 0;
// With TS_REPACK_REQUIRE_GO=1 a missing go is not skipped: the Go tests then fail.
export const skipGo = !hasGo && process.env['TS_REPACK_REQUIRE_GO'] !== '1' && 'go is not on PATH';
export function tempDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'ts-repack-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
export interface Signature {
  file?: string;
  params: [string, object][];
  returns: object;
}
export interface Fixture {
  language?: 'python' | 'javascript' | 'go';
  source: Record<string, string>;
  targets: Record<string, Signature>;
  port: string;
  decisions?: object[];
}
/** Writes `<temp>/source` and `<temp>/unit` and returns both folders. */
export function fixture(t: TestContext, spec: Fixture): { source: string; unit: string } {
  const root = tempDir(t);
  const source = join(root, 'source');
  const unit = join(root, 'unit');
  // A go.mod belongs to the tree, not to the files of the unit.
  const files = Object.keys(spec.source).filter((file) => file !== 'go.mod');
  for (const [file, text] of Object.entries(spec.source)) {
    write(join(source, file), text);
  }
  const unitJson = {
    schema: 1,
    unit: 'unit',
    language: spec.language ?? 'python',
    source: { root: '../source', files },
    targets: Object.entries(spec.targets).map(([name, signature]) => ({
      name,
      file: signature.file ?? files[0],
      params: signature.params.map(([param, type]) => ({ name: param, type })),
      returns: signature.returns,
    })),
    decisions: spec.decisions ?? [],
  };
  write(join(unit, 'unit.json'), `${JSON.stringify(unitJson)}\n`);
  write(join(unit, 'package.json'), '{"private":true,"type":"module"}\n');
  write(join(unit, 'src', 'port.ts'), spec.port);
  return { source, unit };
}
/** Records the unit, with `inputs` (target and arguments per entry) as the only inputs when given. */
export function record(unit: string, inputs?: [string, ...unknown[]][], expected = 0): void {
  const args = ['record', unit, '--seed', '1'];
  if (inputs !== undefined) {
    const file = join(dirname(unit), 'inputs.jsonl');
    write(file, inputs.map(([target, ...list]) => `${JSON.stringify({ target, args: list })}\n`).join(''));
    args.push('--inputs', file, '--only-inputs');
  }
  const result = cli(args);
  assert.equal(result.status, expected, `record: ${result.stdout}${result.stderr}`);
}
/** Runs `gate --json` and checks that the exit code, the verdict and `gate.json` agree. */
export function gate(unit: string, ...options: string[]): Report {
  const result = cli(['gate', unit, ...options, '--json']);
  assert.ok(result.status === 0 || result.status === 1, `gate: ${result.status} ${result.stdout}${result.stderr}`);
  const report = JSON.parse(result.stdout) as Report;
  assert.equal(result.status, report.passed ? 0 : 1);
  assert.deepEqual(JSON.parse(readFileSync(join(unit, 'gate.json'), 'utf8')), report);
  return report;
}
export const outcomes = (report: Report): Record<string, string> =>
  Object.fromEntries(report.checks.map((check) => [check.name, check.outcome]));
export const detailsOf = (report: Report, name: string): string[] =>
  report.checks.find((check) => check.name === name)?.details ?? [];
export const DOUBLE: Fixture = {
  source: { 'm.py': 'def double(n):\n    return n * 2\n' },
  targets: { double: { params: [['n', INT]], returns: { kind: 'int' } } },
  port: 'export function double(n: number): number {\n  return n * 2;\n}\n',
};
export const FLIP: Fixture = {
  source: { 'm.py': 'def flip(flag):\n    return not flag\n' },
  targets: { flip: { params: [['flag', BOOL]], returns: BOOL } },
  port: 'export function flip(flag: boolean): boolean {\n  return !flag;\n}\n',
};
/** `n + 1` over a narrow range, and a port that is wrong for 3 only. */
export const successor = (kind: 'int' | 'bigint', low: number, high: number): Fixture & { wrong: string } => {
  const bound = (value: number): number | string => (kind === 'int' ? value : String(value));
  const type = { kind, min: bound(low), max: bound(high) };
  const [ts, unit] = kind === 'int' ? ['number', ''] : ['bigint', 'n'];
  const port = `export function successor(n: ${ts}): ${ts} {\n  return n + 1${unit};\n}\n`;
  return {
    language: 'javascript',
    source: { 'm.js': `export function successor(n) {\n  return n + 1${unit};\n}\n` },
    targets: { successor: { params: [['n', type]], returns: { kind } } },
    port,
    wrong: port.replace('return ', `return n === 3${unit} ? n : `),
  };
};
export const gateStatus = (unit: string) => cli(['gate', unit, '--json']);
export async function recorded(t: TestContext, files: Record<string, string>, coverage: boolean) {
  const { recorder } = await import('../src/lang/javascript.ts');
  const { loadUnit } = await import('../src/unit.ts');
  const string = /export function f\(s\)/.test(Object.values(files)[0] as string);
  const { unit, source } = fixture(t, {
    language: 'javascript',
    source: files,
    targets: { f: { params: [['n', string ? STRING : INT]], returns: INT } },
    port: DOUBLE.port,
  });
  const result = await recorder.run({
    unit: loadUnit(unit),
    unitDir: unit,
    sourceRoot: source,
    calls: (string ? ['ab', 'add', 'walked'] : [1, 2, 3]).map((arg, id) => ({ id: String(id), target: 'f', args: [arg] })),
    hashSeed: 1,
    coverage,
    timeoutMs: 5000,
    memoryMb: 1024,
  });
  return { ...result, source };
}
export const namedCase = (source: string, port: string): Fixture => ({
  language: 'javascript',
  source: { 'm.js': source },
  targets: { f: { params: [['n', INT]], returns: { kind: 'int' } } },
  port,
});
export const PLUS_ONE = 'export function f(n: number): number {\n  return n + 1;\n}\n';
export const recorderWith = (change: (result: RunResult, request: RunRequest) => RunResult): Partial<Parts> => ({
  recorder: async (language) => {
    const real = await getRecorder(language);
    const run: Recorder['run'] = async (request) => change(await real.run(request), request);
    return { analyze: real.analyze, run };
  },
});
export const first = (change: (results: CallResult[]) => CallResult[]): Partial<Parts> =>
  recorderWith((result, { hashSeed }) => (hashSeed === 1 ? { ...result, results: change(result.results) } : result));
