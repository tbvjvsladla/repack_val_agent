// Runs a test suite of references/engine.md section 13: `node tests/run.ts <suite>`.
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const SUITES = new Map<string, string[]>([
  ['core', ['cli', 'values', 'inputs', 'literals', 'slips', 'ordinary', 'worker-js', 'contract']],
  ['recorders', ['recorder-python', 'recorder-go', 'recorder-go-flows', 'recorder-go-guard']],
  [
    'gate',
    [
      'checks',
      'gate',
      'gate-safety',
      'gate-limits',
      'gate-state',
      'gate-hidden',
      'gate-runtime',
      'gate-defects',
      'gate-coverage',
      'gate-values',
      'computed',
      'corpus',
      'failures',
    ],
  ],
  ['app', ['app', 'connect-javascript', 'connect-python', 'connect-files', 'connect-refusals', 'connect-state', 'exports']],
]);
SUITES.set('all', [...SUITES.values()].flat());

// Test files run side by side. Each test starts engine processes of its own, some of them time out on
// purpose or fill the memory, so the number of files at once is bounded.
const FILES_AT_ONCE = Math.min(8, availableParallelism());

/** Returns why the suite does not pass, one line per reason, and the number of tests run. */
async function runSuite(names: string[]): Promise<{ problems: string[]; count: number }> {
  const files = names.map((name) => fileURLToPath(new URL(`${name}.test.ts`, import.meta.url)));
  const missing = files.filter((file) => !existsSync(file));
  if (missing.length > 0) {
    return { problems: missing.map((file) => `missing test file: ${file}`), count: 0 };
  }

  const counts = new Map<string, number>(files.map((file) => [file, 0]));
  const problems: string[] = [];
  const guard = new URL('exit-guard.ts', import.meta.url).href;
  const events = run({ files, execArgv: ['--import', guard], concurrency: FILES_AT_ONCE });
  const record = (data: { name: string; file?: string; skip?: unknown; todo?: unknown; details: { type?: string } }) => {
    if (data.skip !== undefined || data.todo !== undefined) {
      problems.push(`skipped or todo: ${data.name}`);
    }
    // A file without tests is reported as one test that carries the file's own path as its name.
    if (data.file !== undefined && data.name !== data.file && data.details.type !== 'suite') {
      counts.set(data.file, (counts.get(data.file) ?? 0) + 1);
    }
  };
  events.on('test:pass', record);
  events.on('test:fail', (data) => {
    problems.push(`failed: ${data.name}`);
    record(data);
  });
  const report = events.compose(new spec());
  report.pipe(process.stdout, { end: false });
  await finished(report);

  for (const [file, count] of counts) {
    if (count === 0) {
      problems.push(`no tests ran: ${file}`);
    }
  }
  return { problems, count: [...counts.values()].reduce((sum, count) => sum + count, 0) };
}

const [suite, ...rest] = process.argv.slice(2);
const names = suite === undefined || rest.length > 0 ? undefined : SUITES.get(suite);
if (names === undefined) {
  process.stderr.write(`usage: node tests/run.ts <${[...SUITES.keys()].join('|')}>\n`);
  process.exitCode = 2;
} else {
  const { problems, count } = await runSuite(names);
  if (problems.length > 0) {
    process.stderr.write(`${problems.join('\n')}\nSUITE ${suite} FAILED\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`SUITE ${suite} OK (${count} tests)\n`);
  }
}
