// The corpus of references/engine.md section 14: every correct port passes the gate and every wrong port is
// rejected by the check its manifest names. Each folder tests/corpus/<language>/<name>/ is one test.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

interface Port {
  variant: string;
  expect: 'pass' | 'fail';
  row?: string;
  checks?: string[];
}

interface Manifest {
  record: { seed: number; onlyInputs: boolean };
  ports: Port[];
}

interface Report {
  passed: boolean;
  checks: { name: string; outcome: string; summary: string; details: string[] }[];
  targets: { name: string; status: string }[];
}

interface Case {
  language: string;
  name: string;
  dir: string;
  manifest: Manifest;
}

const LANGUAGES = ['python', 'javascript', 'go'];
const GATE_SEED = '7';

/** The rows of the section 14 table and the checks that have to reject them. */
const ROWS = new Map<string, string[]>([
  ...['W01', 'W02', 'W03', 'W04', 'W05', 'W06', 'W07', 'W08', 'W09'].map((row): [string, string[]] => [row, ['replay']]),
  ['W10', ['fresh']],
  ['W11', ['replay', 'source']],
  ['W12', ['source']],
  ['W13', ['source']],
  ['W14', ['types']],
  ['W15', ['coverage']],
  ['W16', ['drift']],
  ['W17', ['determinism']],
  ['W18', ['effects']],
  ['W19', ['effects']],
]);
/** Rows whose source itself cannot be ported as a unit: `record` reports them and the target is INCOMPLETE. */
const INCOMPLETE_ROWS = ['W17', 'W18', 'W19'];

const corpusDir = fileURLToPath(new URL('corpus/', import.meta.url));
const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

const hasGo = spawnSync('go', ['version']).status === 0;
// With TS_REPACK_REQUIRE_GO=1 a missing go is not skipped: every Go case then fails.
const skipGo = !hasGo && process.env.TS_REPACK_REQUIRE_GO !== '1' && 'go is not on PATH';

const cases: Case[] = LANGUAGES.flatMap((language) =>
  readdirSync(join(corpusDir, language))
    .sort()
    .map((name) => {
      const dir = join(corpusDir, language, name);
      const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Manifest;
      return { language, name, dir, manifest };
    }),
);

function cli(args: string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', timeout: 600_000 });
}

test('the corpus has every row of the table and the per-language minimum', () => {
  const rows = new Set<string>();
  const perLanguage = new Set<string>();
  for (const { language, name, dir, manifest } of cases) {
    for (const port of manifest.ports) {
      const where = `${language}/${name}/${port.variant}`;
      assert.ok(existsSync(join(dir, 'ports', port.variant, 'src', 'port.ts')), `${where}: no port.ts`);
      if (port.expect === 'pass') {
        perLanguage.add(`${language} correct`);
        continue;
      }
      assert.deepEqual(port.checks, ROWS.get(port.row ?? ''), `${where}: checks of row ${port.row}`);
      rows.add(port.row ?? '');
      for (const check of port.checks ?? []) {
        perLanguage.add(`${language} ${check}`);
      }
    }
  }
  assert.deepEqual([...rows].sort(), [...ROWS.keys()]);
  for (const language of LANGUAGES) {
    for (const need of ['correct', 'replay', 'fresh', 'effects']) {
      assert.ok(perLanguage.has(`${language} ${need}`), `${language} has no ${need} port`);
    }
  }
});

/** Copies the case into a temporary folder, records it there once and returns that folder. */
function recorded(t: TestContext, { dir, manifest }: Case): string {
  const root = mkdtempSync(join(tmpdir(), 'ts-repack-corpus-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, 'base');
  cpSync(join(dir, 'source'), join(base, 'source'), { recursive: true });
  cpSync(join(dir, 'unit.json'), join(base, 'unit', 'unit.json'));
  cpSync(join(dir, 'package.json'), join(base, 'unit', 'package.json'));

  const args = ['record', join(base, 'unit'), '--seed', String(manifest.record.seed)];
  if (existsSync(join(dir, 'inputs.jsonl'))) {
    args.push('--inputs', join(dir, 'inputs.jsonl'));
  }
  if (manifest.record.onlyInputs) {
    args.push('--only-inputs');
  }
  const result = cli(args);
  const incomplete = manifest.ports.some((port) => INCOMPLETE_ROWS.includes(port.row ?? ''));
  assert.equal(result.status, incomplete ? 1 : 0, `record: ${result.stdout}${result.stderr}`);

  if (existsSync(join(dir, 'source_after'))) {
    cpSync(join(dir, 'source_after'), join(base, 'source'), { recursive: true });
  }
  return root;
}

function judge(root: string, dir: string, port: Port): void {
  const work = join(root, port.variant);
  cpSync(join(root, 'base'), work, { recursive: true });
  cpSync(join(dir, 'ports', port.variant, 'src'), join(work, 'unit', 'src'), { recursive: true });

  const result = cli(['gate', join(work, 'unit'), '--seed', GATE_SEED, '--json']);
  const pass = port.expect === 'pass';
  assert.equal(result.status, pass ? 0 : 1, `gate: ${result.stdout}${result.stderr}`);
  const report = JSON.parse(result.stdout) as Report;
  const summary = JSON.stringify(report.checks, null, 1);
  assert.equal(report.passed, pass, summary);
  if (pass) {
    return;
  }
  const outcome = new Map(report.checks.map((check) => [check.name, check.outcome]));
  assert.ok(
    port.checks?.some((check) => outcome.get(check) === 'fail'),
    `rejected, but not by ${port.checks?.join(' or ')}: ${summary}`,
  );
  if (port.row === 'W10') {
    assert.equal(outcome.get('replay'), 'pass', `the wrong input of W10 is not off the record: ${summary}`);
  }
  if (INCOMPLETE_ROWS.includes(port.row ?? '')) {
    assert.ok(report.targets.some((target) => target.status === 'INCOMPLETE'), JSON.stringify(report.targets));
  }
}

for (const entry of cases) {
  test(`${entry.language}/${entry.name}`, { skip: entry.language === 'go' && skipGo }, async (t) => {
    const root = recorded(t, entry);
    for (const port of entry.manifest.ports) {
      await t.test(port.variant, () => judge(root, entry.dir, port));
    }
  });
}
