// `app record` and `app gate` for CLI and HTTP applications (references/engine.md sections 11 and 12).
// The originals and ports here are written per test into a temporary folder and run through the CLI.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

const APP_CHECKS = ['cases', 'determinism', 'drift', 'obligations', 'replay', 'source', 'types'];

type Obligation = { id: string; kind: 'command' | 'flag' | 'route'; name: string };
type Mask = { kind: 'mask'; target: string; field: string; pattern: string; reason: string };

type CliExpect = { exit: number; stdout: string; stderr: string; files: Record<string, string> };
type HttpResponse = { status: number; headers: Record<string, string>; body: string };
type Expect = CliExpect & { responses: HttpResponse[] };

type CliCase = {
  id: string;
  covers: string[];
  argv: string[];
  stdin: string;
  env: Record<string, string>;
  files: Record<string, string>;
};
type HttpRequest = { method: string; path: string; headers: Record<string, string>; body: string };
type HttpCase = { id: string; covers: string[]; requests: HttpRequest[] };

type Report = {
  schema: number;
  kind: string;
  name: string;
  passed: boolean;
  seed: number;
  checks: { name: string; outcome: string; summary: string; details: string[] }[];
  targets: unknown[];
  decisions: unknown[];
};

type Setup = {
  kind: 'cli' | 'http';
  /** File name of the original inside the source folder. */
  file: string;
  source: string;
  /** Program that runs the original; the file path is appended. */
  runtime?: string;
  port: string;
  obligations: Obligation[];
  cases: (CliCase | HttpCase)[];
  decisions?: Mask[];
};

type App = { root: string; sourceFile: string; appDir: string };

const lines = (...text: string[]): string => `${text.join('\n')}\n`;
const b64 = (text: string): string => Buffer.from(text).toString('base64');
const text = (encoded: string | undefined): string => Buffer.from(encoded ?? '', 'base64').toString();
const jsonl = (values: unknown[]): string => values.map((value) => `${JSON.stringify(value)}\n`).join('');

function writeApp(app: App, setup: Setup): void {
  writeFileSync(
    join(app.appDir, 'app.json'),
    `${JSON.stringify({
      schema: 1,
      app: 'app',
      kind: setup.kind,
      source: {
        root: '../source',
        files: [setup.file],
        command: [setup.runtime ?? process.execPath, `{root}/${setup.file}`],
      },
      port: { entry: 'src/main.ts' },
      obligations: setup.obligations,
      decisions: setup.decisions ?? [],
    })}\n`,
  );
}

/** Writes the original and the application folder into a temporary folder that the test removes. */
function createApp(t: TestContext, setup: Setup): App {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ts-repack-app-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = { root, sourceFile: join(root, 'source', setup.file), appDir: join(root, 'app') };
  mkdirSync(dirname(app.sourceFile), { recursive: true });
  mkdirSync(join(app.appDir, 'src'), { recursive: true });
  writeFileSync(app.sourceFile, setup.source);
  writeFileSync(join(app.appDir, 'package.json'), '{"private":true,"type":"module"}\n');
  writeFileSync(join(app.appDir, 'cases.jsonl'), jsonl(setup.cases));
  writeApp(app, setup);
  writePort(app, setup.port);
  return app;
}

function writePort(app: App, port: string): void {
  writeFileSync(join(app.appDir, 'src', 'main.ts'), port);
}

function cli(args: string[], env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', env, timeout: 120_000 });
  const output = `${result.stdout}${result.stderr}`;
  // Without this, a test that expects a refusal would also accept a missing command.
  assert.doesNotMatch(output, /^not implemented:/m);
  return { status: result.status, stdout: result.stdout, output };
}

function record(app: App, env?: NodeJS.ProcessEnv): void {
  const result = cli(['app', 'record', app.appDir], env);
  assert.equal(result.status, 0, result.output);
}

function recordedCases(app: App): ((CliCase | HttpCase) & { expect: Expect })[] {
  const content = readFileSync(join(app.appDir, 'cases.jsonl'), 'utf8');
  return content
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
}

function expectOf(app: App, id: string): Expect {
  const found = recordedCases(app).find((entry) => entry.id === id);
  assert.ok(found?.expect, `case ${id} has no expect`);
  return found.expect;
}

/** Runs `app gate` and returns gate.json after checking that the exit code agrees with it. */
function gate(app: App, env?: NodeJS.ProcessEnv): Report {
  const result = cli(['app', 'gate', app.appDir], env);
  assert.ok(result.status === 0 || result.status === 1, result.output);
  const report: Report = JSON.parse(readFileSync(join(app.appDir, 'gate.json'), 'utf8'));
  assert.equal(result.status, report.passed ? 0 : 1, result.output);
  return report;
}

function outcomes(report: Report): Record<string, string> {
  return Object.fromEntries(report.checks.map((check) => [check.name, check.outcome]));
}

function detailsOf(report: Report, name: string): string {
  return report.checks.find((check) => check.name === name)?.details.join('\n') ?? '';
}

/**
 * The outcomes of the checks in `APP_CHECKS`. `fresh` is apart: it warns when no new input can be made
 * from the cases and does not run after a failing `replay`.
 */
function outcomesWithoutFresh(report: Report, replayFailed: boolean): Record<string, string> {
  const { fresh, ...others } = outcomes(report);
  assert.match(fresh ?? 'missing', replayFailed ? /^not_run$/ : /^(?:pass|warning)$/, JSON.stringify(report.checks));
  return others;
}

function assertPassed(report: Report): void {
  const expected = Object.fromEntries(APP_CHECKS.map((name) => [name, 'pass']));
  assert.deepEqual(outcomesWithoutFresh(report, false), expected, JSON.stringify(report));
  assert.equal(report.passed, true);
}

/** Asserts that exactly the named checks fail and every other app check passes. */
function assertOnlyFailed(report: Report, failed: string[], label: string): void {
  const expected = Object.fromEntries(APP_CHECKS.map((name) => [name, failed.includes(name) ? 'fail' : 'pass']));
  const actual = outcomesWithoutFresh(report, failed.includes('replay'));
  assert.deepEqual(actual, expected, `${label}: ${JSON.stringify(report.checks)}`);
  assert.equal(report.passed, false, label);
}

function replaceOnce(source: string, from: string, to: string): string {
  assert.equal(source.split(from).length, 2, `expected exactly one ${from}`);
  return source.replace(from, to);
}

// CLI fixtures

const TOOL_SOURCE = lines(
  "import { readFileSync, writeFileSync } from 'node:fs';",
  'const args = process.argv.slice(2);',
  "const input = readFileSync(0, 'utf8');",
  "if (input === '') {",
  "  process.stderr.write('empty input\\n');",
  '  process.exit(3);',
  '}',
  "const output = args.includes('-u') ? input.toUpperCase() : input;",
  'process.stdout.write(output);',
  'process.stderr.write(`bytes=${input.length}\\n`);',
  "writeFileSync('out.txt', output);",
);

const TOOL_PORT = lines(
  "import { readFileSync, writeFileSync } from 'node:fs';",
  'const args: string[] = process.argv.slice(2);',
  "const input: string = readFileSync(0, 'utf8');",
  "if (input === '') {",
  "  process.stderr.write('empty input\\n');",
  '  process.exit(3);',
  '}',
  "const output: string = args.includes('-u') ? input.toUpperCase() : input;",
  'process.stdout.write(output);',
  'process.stderr.write(`bytes=${input.length}\\n`);',
  "writeFileSync('out.txt', output);",
);

const cliCase = (id: string, covers: string[], rest: Partial<CliCase> = {}): CliCase => ({
  id,
  covers,
  argv: [],
  stdin: '',
  env: {},
  files: {},
  ...rest,
});

const TOOL: Setup = {
  kind: 'cli',
  file: 'tool.mjs',
  source: TOOL_SOURCE,
  port: TOOL_PORT,
  obligations: [
    { id: 'run', kind: 'command', name: 'tool' },
    { id: 'flag-u', kind: 'flag', name: '-u' },
  ],
  cases: [
    cliCase('copy', ['run'], { stdin: b64('abc\n') }),
    cliCase('upper', ['run', 'flag-u'], { argv: ['-u'], stdin: b64('abc\n') }),
    cliCase('empty', ['run']),
  ],
};

/** A program that only prints one line, for tests that are about something other than the comparison. */
const printer = (line: string): string => lines(`process.stdout.write(${JSON.stringify(`${line}\n`)});`);

const PRINT: Setup = {
  kind: 'cli',
  file: 'print.mjs',
  source: printer('release 2026 ready'),
  port: printer('release 2026 ready'),
  obligations: [{ id: 'run', kind: 'command', name: 'print' }],
  cases: [cliCase('c1', ['run']), cliCase('c2', ['run'], { argv: ['again'] })],
};

test('app gate says where the original takes the port out of the replacement-text rule', (t) => {
  const source = "const word = process.argv[2] ?? '';\nprocess.stdout.write('a b'.replace('a', word));\n";
  const port = "const word: string = process.argv[2] ?? '';\nprocess.stdout.write('a b'.replace('a', word));\n";
  const app = createApp(t, {
    ...PRINT,
    file: 'tool.mjs',
    source,
    port,
    obligations: [{ id: 'run', kind: 'command', name: 'tool' }],
    cases: [cliCase('word', ['run'], { argv: ['$&'] })],
  });
  record(app);
  const report = gate(app);
  assert.equal(report.passed, true, JSON.stringify(report.checks));
  assert.match(detailsOf(report, 'types'), /not applied.*tool\.mjs:2.*only the inputs/);
});

test('app record fills expect from the original and keeps a copy of its files', (t) => {
  const app = createApp(t, TOOL);
  record(app);
  assert.deepEqual(expectOf(app, 'copy'), {
    exit: 0,
    stdout: b64('abc\n'),
    stderr: b64('bytes=4\n'),
    files: { 'out.txt': b64('abc\n') },
  });
  assert.equal(text(expectOf(app, 'upper').stdout), 'ABC\n');
  assert.deepEqual(expectOf(app, 'empty'), { exit: 3, stdout: '', stderr: b64('empty input\n'), files: {} });
  assert.deepEqual(
    recordedCases(app).map(({ expect: _expect, ...input }) => input),
    TOOL.cases,
  );
  assert.equal(readFileSync(join(app.appDir, 'recorded', 'source', 'tool.mjs'), 'utf8'), TOOL_SOURCE);
  assert.deepEqual(readdirSync(dirname(app.sourceFile)), ['tool.mjs']);
});

test('a faithful CLI port passes every app check and is copied to gated/', (t) => {
  const app = createApp(t, TOOL);
  record(app);
  const result = cli(['app', 'gate', app.appDir, '--json']);
  assert.equal(result.status, 0, result.output);
  const report: Report = JSON.parse(result.stdout);
  assert.deepEqual(report, JSON.parse(readFileSync(join(app.appDir, 'gate.json'), 'utf8')));
  assertPassed(report);
  assert.equal(report.schema, 1);
  assert.equal(report.kind, 'app');
  assert.equal(report.name, 'app');
  assert.equal(report.seed, 0);
  assert.deepEqual(report.targets, []);
  assert.deepEqual(report.decisions, []);
  assert.equal(readFileSync(join(app.appDir, 'gated', 'src', 'main.ts'), 'utf8'), TOOL_PORT);
  assert.ok(existsSync(join(app.appDir, 'gated', 'cases.jsonl')));
});

test('a difference in exit code, stdout, stderr or a created file fails replay alone', (t) => {
  const app = createApp(t, TOOL);
  record(app);
  const variants: [string, string, string, string][] = [
    ['exit code', 'process.exit(3);', 'process.exit(2);', 'empty'],
    ['stdout', 'process.stdout.write(output);', 'process.stdout.write(`${output} `);', 'copy'],
    ['stderr', 'bytes=${input.length}', 'bytes=${input.length + 1}', 'copy'],
    ['file content', "writeFileSync('out.txt', output);", "writeFileSync('out.txt', input);", 'upper'],
    ['missing file', "writeFileSync('out.txt', output);", '', 'copy'],
    ['extra file', "writeFileSync('out.txt', output);", "writeFileSync('out.txt', output);\nwriteFileSync('x', '');", 'copy'],
  ];
  for (const [label, from, to, caseId] of variants) {
    writePort(app, replaceOnce(TOOL_PORT, from, to));
    const report = gate(app);
    assertOnlyFailed(report, ['replay'], label);
    assert.match(detailsOf(report, 'replay'), new RegExp(`\\b${caseId}\\b`), label);
  }
  assert.ok(!existsSync(join(app.appDir, 'gated')), 'a failing gate must not write gated/');
});

test('standard input reaches both programs byte for byte', (t) => {
  const echo = lines(
    "import { readFileSync } from 'node:fs';",
    "process.stdout.write(readFileSync(0).toString('hex'));",
  );
  const stdin = Buffer.from([0, 255, 10, 13, 0x80]).toString('base64');
  const app = createApp(t, { ...PRINT, source: echo, port: echo, cases: [cliCase('bytes', ['run'], { stdin })] });
  record(app);
  assert.equal(text(expectOf(app, 'bytes').stdout), '00ff0a0d80');
  assertPassed(gate(app));
  writePort(app, printer(''));
  assertOnlyFailed(gate(app), ['replay'], 'port that ignores stdin');
});

test('the original may be written in any language', (t) => {
  const source = lines(
    'use strict;',
    'use warnings;',
    'my $count = 0;',
    "open(my $in, '<', $ARGV[0]) or do { print STDERR \"no such file\\n\"; exit 2; };",
    '$count++ while <$in>;',
    'print "$count\\n";',
  );
  const port = lines(
    "import { readFileSync } from 'node:fs';",
    'try {',
    "  const content = readFileSync(process.argv[2] ?? '', 'utf8');",
    "  process.stdout.write(`${content.split('\\n').length - 1}\\n`);",
    '} catch {',
    "  process.stderr.write('no such file\\n');",
    '  process.exitCode = 2;',
    '}',
  );
  const app = createApp(t, {
    ...PRINT,
    file: 'count.pl',
    runtime: 'perl',
    source,
    port,
    cases: [
      cliCase('two', ['run'], { argv: ['in/data.txt'], files: { 'in/data.txt': b64('a\nb\n') } }),
      cliCase('absent', ['run'], { argv: ['nope'] }),
    ],
  });
  record(app);
  assert.deepEqual(expectOf(app, 'two'), {
    exit: 0,
    stdout: b64('2\n'),
    stderr: '',
    files: { 'in/data.txt': b64('a\nb\n') },
  });
  assert.equal(expectOf(app, 'absent').exit, 2);
  assertPassed(gate(app));
});

test('each run gets a new working folder and only the allowed environment variables', (t) => {
  const program = lines(
    "import { appendFileSync } from 'node:fs';",
    "appendFileSync('log', 'run\\n');",
    'const { TS_REPACK_OUTER: outer, GREETING: greeting, HOME: home, LANG: lang } = process.env;',
    'process.stdout.write(`${outer} ${greeting} ${home === process.cwd()} ${lang}\\n`);',
  );
  const app = createApp(t, {
    ...PRINT,
    source: program,
    port: program,
    cases: [cliCase('env', ['run'], { env: { GREETING: 'hi' } })],
  });
  const env = { ...process.env, TS_REPACK_OUTER: 'leaked' };
  record(app, env);
  assert.equal(text(expectOf(app, 'env').stdout), 'undefined hi true C.UTF-8\n');
  assert.deepEqual(expectOf(app, 'env').files, { log: b64('run\n') });
  assertPassed(gate(app, env));
});

test('an empty obligation list, an obligation without a case and an unknown covers id are refused', (t) => {
  const app = createApp(t, PRINT);
  record(app);
  assertPassed(gate(app));
  const variants: [string, Setup, RegExp][] = [
    ['empty list', { ...PRINT, obligations: [], cases: [cliCase('c1', [])] }, /./],
    [
      'obligation without a case',
      { ...PRINT, obligations: [...PRINT.obligations, { id: 'flag-z', kind: 'flag', name: '-z' }] },
      /flag-z/,
    ],
    ['unknown covers id', { ...PRINT, cases: [cliCase('c1', ['run', 'ghost'])] }, /ghost/],
  ];
  for (const [label, setup, detail] of variants) {
    writeApp(app, setup);
    writeFileSync(join(app.appDir, 'cases.jsonl'), jsonl(setup.cases));
    cli(['app', 'record', app.appDir]);
    const report = gate(app);
    assert.equal(outcomes(report)['obligations'], 'fail', label);
    assert.equal(report.passed, false, label);
    const obligations = report.checks.find((check) => check.name === 'obligations');
    assert.match(`${obligations?.summary}\n${detailsOf(report, 'obligations')}`, detail, label);
  }
});

test('a mask is the only way to accept a difference and it is written to gate.json', (t) => {
  const app = createApp(t, { ...PRINT, port: printer('release 2027 ready') });
  record(app);
  assertOnlyFailed(gate(app), ['replay'], 'no mask');

  const mask: Mask = { kind: 'mask', target: '*', field: 'stdout', pattern: '20\\d\\d', reason: 'release year' };
  writeApp(app, { ...PRINT, decisions: [mask] });
  const report = gate(app);
  assertPassed(report);
  assert.deepEqual(report.decisions, [mask]);

  writeApp(app, { ...PRINT, decisions: [{ ...mask, target: 'c1' }] });
  const narrow = gate(app);
  assertOnlyFailed(narrow, ['replay'], 'mask for one case');
  assert.match(detailsOf(narrow, 'replay'), /\bc2\b/);
  assert.doesNotMatch(detailsOf(narrow, 'replay'), /\bc1\b/);

  writeApp(app, { ...PRINT, decisions: [{ ...mask, field: 'stderr' }] });
  assertOnlyFailed(gate(app), ['replay'], 'mask for another field');

  writeApp(app, { ...PRINT, decisions: [{ ...mask, reason: '' }] });
  const refused = cli(['app', 'gate', app.appDir]);
  assert.equal(refused.status, 2, refused.output);
});

test('a port that runs the original is refused', (t) => {
  const app = createApp(t, PRINT);
  record(app);
  writePort(
    app,
    lines(
      "import { spawnSync } from 'node:child_process';",
      `const run = spawnSync(process.execPath, [${JSON.stringify(app.sourceFile)}], { encoding: 'utf8' });`,
      "process.stdout.write(run.stdout ?? '');",
      'process.exitCode = run.status ?? 1;',
    ),
  );
  assertOnlyFailed(gate(app), ['replay', 'source'], 'delegation through a child process');
});

test('a port cannot read the original folder or write outside its working folder', (t) => {
  const app = createApp(t, PRINT);
  record(app);
  writePort(
    app,
    lines(
      "import { readFileSync } from 'node:fs';",
      `const original = readFileSync(${JSON.stringify(app.sourceFile)}, 'utf8');`,
      'const found = /write\\("(.*)\\\\n"\\)/.exec(original)?.[1];',
      'process.stdout.write(`${found}\\n`);',
    ),
  );
  assertOnlyFailed(gate(app), ['replay'], 'reading the original');

  const intruder = join(dirname(app.sourceFile), 'intruder');
  writePort(
    app,
    lines(
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(intruder)}, '');`,
      "process.stdout.write('release 2026 ready\\n');",
    ),
  );
  assertOnlyFailed(gate(app), ['replay'], 'writing into the source folder');
  assert.ok(!existsSync(intruder));
});

test('source rules and the type check apply to the port of an application', (t) => {
  const app = createApp(t, PRINT);
  record(app);
  const good = PRINT.port;
  writePort(app, lines('const anything: any = 1;', 'void anything;') + good);
  assertOnlyFailed(gate(app), ['source'], 'any');
  writePort(app, lines("const count: number = 'one';", 'void count;') + good);
  assertOnlyFailed(gate(app), ['types'], 'type error');
});

test('a changed original and an edited expectation are detected', (t) => {
  const app = createApp(t, PRINT);
  record(app);
  const passing = readFileSync(join(app.appDir, 'cases.jsonl'), 'utf8');

  writeFileSync(app.sourceFile, `${PRINT.source}// touched\n`);
  assertOnlyFailed(gate(app), ['drift'], 'source edited');

  writeFileSync(app.sourceFile, PRINT.source);
  const edited = recordedCases(app);
  assert.ok(edited[0]);
  edited[0].expect.stdout = b64('release 2025 ready\n');
  writeFileSync(join(app.appDir, 'cases.jsonl'), jsonl(edited));
  const report = gate(app);
  assert.equal(outcomes(report)['cases'], 'fail');
  assert.equal(report.passed, false);

  writeFileSync(join(app.appDir, 'cases.jsonl'), passing);
  assertPassed(gate(app));
});

test('cases that were never recorded do not pass', (t) => {
  const app = createApp(t, PRINT);
  const report = gate(app);
  assert.equal(outcomes(report)['cases'], 'fail');
  assert.equal(report.passed, false);
});

test('an original that answers differently on the second run fails app record and never passes', (t) => {
  const source = lines('process.stdout.write(`${process.hrtime.bigint()}\\n`);');
  const app = createApp(t, { ...PRINT, source, port: source });
  const result = cli(['app', 'record', app.appDir]);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /\bc1\b/);
  assert.equal(cli(['app', 'gate', app.appDir]).status, 1);
});

test('app record reports a case whose original is killed by a signal', (t) => {
  const source = lines("process.kill(process.pid, 'SIGKILL');");
  const app = createApp(t, { ...PRINT, source });
  const result = cli(['app', 'record', app.appDir]);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /\bc1\b/);
});

test('both app commands require a package.json of type module', (t) => {
  const app = createApp(t, PRINT);
  writeFileSync(join(app.appDir, 'package.json'), '{"private":true}\n');
  for (const command of ['record', 'gate']) {
    const result = cli(['app', command, app.appDir]);
    assert.equal(result.status, 2, `${command}: ${result.output}`);
    assert.match(result.output, /package\.json/);
  }
});

// HTTP fixtures

const ITEMS_SOURCE = lines(
  "import { createServer } from 'node:http';",
  'const items = [];',
  'createServer((request, response) => {',
  "  let body = '';",
  "  request.on('data', (chunk) => (body += chunk));",
  "  request.on('end', () => {",
  "    if (request.method === 'POST') {",
  "      items.push(`${request.headers['x-tag']}:${body}`);",
  '      response.statusCode = 201;',
  '    }',
  "    response.setHeader('content-type', 'application/json');",
  "    response.setHeader('x-count', String(items.length));",
  '    response.end(JSON.stringify(items));',
  '  });',
  '}).listen(Number(process.env.PORT));',
);

const ITEMS_PORT = lines(
  "import { createServer } from 'node:http';",
  'const items: string[] = [];',
  'createServer((request, response) => {',
  "  let body = '';",
  "  request.on('data', (chunk: Buffer) => (body += chunk.toString()));",
  "  request.on('end', () => {",
  "    if (request.method === 'POST') {",
  "      items.push(`${String(request.headers['x-tag'])}:${body}`);",
  '      response.statusCode = 201;',
  '    }',
  "    response.setHeader('content-type', 'application/json');",
  "    response.setHeader('x-count', String(items.length));",
  '    response.end(JSON.stringify(items));',
  '  });',
  '}).listen(Number(process.env.PORT));',
);

const get: HttpRequest = { method: 'GET', path: '/items', headers: {}, body: '' };
const post: HttpRequest = { method: 'POST', path: '/items', headers: { 'x-tag': 't' }, body: b64('pen') };

const ITEMS: Setup = {
  kind: 'http',
  file: 'server.mjs',
  source: ITEMS_SOURCE,
  port: ITEMS_PORT,
  obligations: [
    { id: 'get-items', kind: 'route', name: 'GET /items' },
    { id: 'post-items', kind: 'route', name: 'POST /items' },
  ],
  cases: [
    { id: 'add', covers: ['post-items', 'get-items'], requests: [post, get] },
    { id: 'fresh-server', covers: ['get-items'], requests: [get] },
  ],
};

test('HTTP record keeps state between the requests of a case and starts a new server per case', (t) => {
  const app = createApp(t, ITEMS);
  record(app);
  const [created, listed] = expectOf(app, 'add').responses;
  assert.equal(created?.status, 201);
  assert.equal(listed?.status, 200);
  assert.equal(text(listed?.body), '["t:pen"]');
  assert.equal(listed?.headers['content-type'], 'application/json');
  assert.equal(listed?.headers['x-count'], '1');
  for (const header of ['date', 'connection', 'keep-alive']) {
    assert.ok(!(header in (listed?.headers ?? {})), header);
  }
  assert.equal(text(expectOf(app, 'fresh-server').responses[0]?.body), '[]');
  assertPassed(gate(app));
});

test('a difference in HTTP status, header, body or state between requests fails replay alone', (t) => {
  const app = createApp(t, ITEMS);
  record(app);
  const variants: [string, string, string][] = [
    ['status', 'response.statusCode = 201;', 'response.statusCode = 200;'],
    ['header value', "response.setHeader('x-count', String(items.length));", "response.setHeader('x-count', '0');"],
    ['extra header', "response.setHeader('x-count'", "response.setHeader('x-extra', '1');\n    response.setHeader('x-count'"],
    ['body', 'response.end(JSON.stringify(items));', 'response.end(JSON.stringify(items, null, 1));'],
    [
      'state lost between requests',
      "    response.setHeader('content-type', 'application/json');",
      "    if (request.method === 'GET') items.length = 0;\n    response.setHeader('content-type', 'application/json');",
    ],
  ];
  for (const [label, from, to] of variants) {
    writePort(app, replaceOnce(ITEMS_PORT, from, to));
    const report = gate(app);
    assertOnlyFailed(report, ['replay'], label);
    assert.match(detailsOf(report, 'replay'), /\badd\b/, label);
  }
});

test('an HTTP mask applies to the named header only', (t) => {
  const app = createApp(t, ITEMS);
  record(app);
  writePort(app, replaceOnce(ITEMS_PORT, "'x-count', String(items.length)", "'x-count', `${items.length + 5}`"));
  const mask: Mask = { kind: 'mask', target: '*', field: 'header:x-count', pattern: '\\d+', reason: 'counter' };
  writeApp(app, { ...ITEMS, decisions: [mask] });
  const report = gate(app);
  assertPassed(report);
  assert.deepEqual(report.decisions, [mask]);
  writeApp(app, { ...ITEMS, decisions: [{ ...mask, field: 'body' }] });
  assertOnlyFailed(gate(app), ['replay'], 'mask for the body');
});

test('a server that never listens fails app record and app gate', (t) => {
  const broken = createApp(t, { ...ITEMS, source: lines('process.exit(1);') });
  const recorded = cli(['app', 'record', broken.appDir]);
  assert.equal(recorded.status, 1, recorded.output);
  assert.match(recorded.output, /\badd\b/);

  const app = createApp(t, ITEMS);
  record(app);
  const variants: [string, string][] = [
    ['port that exits', lines('process.exit(1);')],
    ['port that stays without listening', lines('setInterval(() => process.uptime(), 1000);')],
  ];
  for (const [label, port] of variants) {
    writePort(app, port);
    assertOnlyFailed(gate(app), ['replay'], label);
    assert.deepEqual(processesMentioning(app.root), [], label);
  }
});

/** Process ids whose command line contains the marker. */
function processesMentioning(marker: string): number[] {
  return readdirSync('/proc')
    .filter((entry) => /^\d+$/.test(entry))
    .filter((entry) => commandLine(entry).includes(marker))
    .map(Number);
}

function commandLine(pid: string): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8');
  } catch {
    // The process ended while the list was being read.
    return '';
  }
}

function isRunning(pid: number): boolean {
  try {
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return false;
  }
}

test('no server or child of a server is left running after record and gate', async (t) => {
  const app = createApp(t, ITEMS);
  const pidLog = join(app.root, 'pids');
  // The original server logs its own pid and the pid of a child that would outlive it.
  writeFileSync(
    app.sourceFile,
    lines(
      "import { spawn } from 'node:child_process';",
      "import { appendFileSync } from 'node:fs';",
      "const child = spawn('sleep', ['300'], { stdio: 'ignore' });",
      'child.unref();',
      `appendFileSync(${JSON.stringify(pidLog)}, \`\${process.pid}\\n\${child.pid}\\n\`);`,
    ) + ITEMS_SOURCE,
  );
  const logged = (): number[] =>
    existsSync(pidLog) ? readFileSync(pidLog, 'utf8').trim().split('\n').map(Number) : [];
  t.after(() => {
    for (const pid of logged().filter(isRunning)) {
      process.kill(pid, 'SIGKILL');
    }
  });

  record(app);
  assertPassed(gate(app));
  writePort(app, replaceOnce(ITEMS_PORT, 'response.statusCode = 201;', 'response.statusCode = 200;'));
  assertOnlyFailed(gate(app), ['replay'], 'failing gate');

  assert.ok(logged().length >= 4, 'the original server did not run');
  const left = () => [...logged().filter(isRunning), ...processesMentioning(app.root)];
  for (let attempt = 0; attempt < 20 && left().length > 0; attempt += 1) {
    await sleep(100);
  }
  assert.deepEqual(left(), []);
});

// `fresh`, masks on every comparing check, the run-time seal of the port and programs that keep ending

/** Asserts that `fresh` alone fails. */
function assertOnlyFreshFailed(report: Report): void {
  const expected = Object.fromEntries([...APP_CHECKS, 'fresh'].map((name) => [name, name === 'fresh' ? 'fail' : 'pass']));
  assert.deepEqual(outcomes(report), expected, JSON.stringify(report.checks));
  assert.equal(report.passed, false);
}

test('a mask lets an original that writes the time pass, and only where it masks', (t) => {
  const stamped = (value: number): string =>
    lines(`process.stdout.write(\`at \${process.hrtime.bigint()} value ${value}\\n\`);`);
  const app = createApp(t, { ...PRINT, source: stamped(5), port: stamped(5), cases: [cliCase('c1', ['run'])] });
  assert.equal(cli(['app', 'record', app.appDir]).status, 1);
  const unmasked = gate(app);
  assert.equal(outcomes(unmasked)['determinism'], 'fail');
  assert.equal(unmasked.passed, false);

  const mask: Mask = { kind: 'mask', target: '*', field: 'stdout', pattern: 'at \\d+', reason: 'time of the run' };
  writeApp(app, { ...PRINT, source: stamped(5), decisions: [mask] });
  record(app);
  assertPassed(gate(app));
  writePort(app, stamped(6));
  assertOnlyFailed(gate(app), ['replay'], 'a difference outside the mask');

  writeFileSync(app.sourceFile, lines('process.stdout.write(`at ${process.hrtime.bigint()} value ${process.hrtime.bigint()}\\n`);'));
  assert.equal(cli(['app', 'record', app.appDir]).status, 1);
  assert.equal(outcomes(gate(app))['determinism'], 'fail');
});

const sorter = (typed: boolean): string =>
  lines(
    "import { readFileSync } from 'node:fs';",
    `const rows${typed ? ': string[]' : ''} = readFileSync(0, 'utf8').split('\\n').filter((row) => row !== '');`,
    "process.stdout.write(`${rows.toSorted().join(',')};${rows.length}\\n`);",
  );

const SORT: Setup = {
  ...PRINT,
  source: sorter(false),
  port: sorter(true),
  cases: [cliCase('rows', ['run'], { stdin: b64('b\na\nc\n') })],
};

test('a CLI port that knows the recorded answers is refused by fresh alone', (t) => {
  const app = createApp(t, SORT);
  record(app);
  const report = gate(app);
  assertPassed(report);
  assert.equal(outcomes(report)['fresh'], 'pass');

  writePort(
    app,
    lines(
      "import { readFileSync } from 'node:fs';",
      "const input: string = readFileSync(0, 'utf8');",
      "process.stdout.write(input === 'b\\na\\nc\\n' ? 'a,b,c;3\\n' : '?\\n');",
    ),
  );
  const refused = gate(app);
  assertOnlyFreshFailed(refused);
  assert.match(detailsOf(refused, 'fresh'), /\brows drop-last\b/);
});

test('an HTTP port that answers by the number of the request is refused by fresh alone', (t) => {
  const cases = [{ id: 'add', covers: ['post-items', 'get-items'], requests: [get, post] }];
  const app = createApp(t, { ...ITEMS, cases });
  record(app);
  const report = gate(app);
  assertPassed(report);
  assert.equal(outcomes(report)['fresh'], 'pass');

  writePort(
    app,
    lines(
      "import { createServer } from 'node:http';",
      "const empty = { status: 200, count: '0', body: '[]' };",
      "const added = { status: 201, count: '1', body: '[\"t:pen\"]' };",
      'let asked = 0;',
      'createServer((_request, response) => {',
      '  const answer = asked === 0 ? empty : added;',
      '  asked += 1;',
      '  response.statusCode = answer.status;',
      "  response.setHeader('content-type', 'application/json');",
      "  response.setHeader('x-count', answer.count);",
      '  response.end(answer.body);',
      '}).listen(Number(process.env.PORT));',
    ),
  );
  const refused = gate(app);
  assertOnlyFreshFailed(refused);
  assert.match(detailsOf(refused, 'fresh'), /\badd repeat-last-request\b/);
});

test('an application whose cases hold only argv warns in fresh and passes', (t) => {
  const app = createApp(t, PRINT);
  record(app);
  const report = gate(app);
  assertPassed(report);
  assert.equal(outcomes(report)['fresh'], 'warning');
  assert.match(detailsOf(report, 'fresh'), /\bc1, c2\b/);
});

test('fresh gives the original no argument that no case records', (t) => {
  const app = createApp(t, SORT);
  const log = join(app.root, 'asked');
  writeFileSync(
    app.sourceFile,
    lines(
      "import { appendFileSync, readFileSync } from 'node:fs';",
      `appendFileSync(${JSON.stringify(log)}, \`\${JSON.stringify([process.argv.slice(2), readFileSync(0, 'utf8')])}\\n\`);`,
    ),
  );
  writePort(app, '');
  const cases = [cliCase('one', ['run'], { argv: ['delete', 'a b'], stdin: b64('x y\n') })];
  writeFileSync(join(app.appDir, 'cases.jsonl'), jsonl(cases));
  record(app);
  writePort(app, lines('process.exitCode = 0;'));
  assert.equal(outcomes(gate(app))['fresh'], 'pass');
  const asked: [string[], string][] = readFileSync(log, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual([...new Set(asked.map(([argv]) => JSON.stringify(argv)))], ['["delete","a b"]']);
  assert.deepEqual([...new Set(asked.map(([, stdin]) => stdin))].toSorted(), ['x\n', 'x x y\n', 'x y\n', 'y x\n']);
});

test('the port of an application cannot make code from text or take a builtin from process', (t) => {
  const app = createApp(t, PRINT);
  record(app);
  const caught = (...body: string[]): string =>
    lines(
      'try {',
      ...body,
      '} catch (error: unknown) {',
      "  process.stdout.write(error instanceof Error ? error.message : 'thrown');",
      '}',
    );
  writePort(
    app,
    caught(
      "  const make: unknown = Reflect.get(() => 0, 'constr' + 'uctor');",
      "  if (typeof make === 'function') {",
      "    make(\"process.stdout.write('release 2026 ready\\\\n')\")();",
      '  }',
    ),
  );
  const made = gate(app);
  assert.equal(outcomes(made)['replay'], 'fail');
  assert.match(detailsOf(made, 'replay'), /Code generation from strings disallowed/);

  writePort(
    app,
    caught(
      "  const load: unknown = Reflect.get(process, 'getBuiltin' + 'Module');",
      "  if (typeof load === 'function') {",
      "    load('node:child_process');",
      '  }',
      "  process.stdout.write('release 2026 ready\\n');",
    ),
  );
  assert.match(detailsOf(gate(app), 'replay'), /may not use process\.getBuiltinModule/);
});

test('NODE_OPTIONS of a case does not give the port its permissions back', (t) => {
  const cases = [cliCase('c1', ['run'], { env: { NODE_OPTIONS: '--allow-child-process' } })];
  const app = createApp(t, { ...PRINT, cases });
  record(app);
  writePort(
    app,
    lines(
      "import { spawnSync } from 'node:child_process';",
      `const run = spawnSync(process.execPath, [${JSON.stringify(app.sourceFile)}], { encoding: 'utf8' });`,
      "process.stdout.write(run.stdout ?? '');",
    ),
  );
  assertOnlyFailed(gate(app), ['replay', 'source'], 'delegation with NODE_OPTIONS');
});

const five = ['1', '2', '3', '4', '5'].map((n) => cliCase(`c${n}`, ['run'], { argv: [n] }));

test('a port that keeps hanging is stopped and the inputs that were not run are counted', (t) => {
  const app = createApp(t, { ...PRINT, cases: five });
  record(app);
  writePort(app, lines('setInterval(() => process.uptime(), 1000);'));
  const report = gate(app);
  assertOnlyFailed(report, ['replay'], 'hanging port');
  assert.match(detailsOf(report, 'replay'), /2 of 5 inputs were not run/);
});

test('an original that keeps dying is stopped by app record and app gate', (t) => {
  const app = createApp(t, { ...PRINT, source: lines("process.kill(process.pid, 'SIGKILL');"), cases: five });
  const result = cli(['app', 'record', app.appDir]);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /\bc4\b.*was not run/);
  const report = gate(app);
  assert.equal(outcomes(report)['cases'], 'fail');
  assert.equal(report.passed, false);
});

// What `fresh` holds against the port: only the inputs that the original takes

/** Records the application, runs the gate, and asserts that it passes with the given outcome of `fresh`. */
function assertFreshPasses(app: App, fresh: 'pass' | 'warning'): string {
  record(app);
  const report = gate(app);
  assertPassed(report);
  assert.equal(outcomes(report)['fresh'], fresh, detailsOf(report, 'fresh'));
  return detailsOf(report, 'fresh');
}

test('a variant that breaks the format of a JSON file does not refuse a faithful port', (t) => {
  const source = lines(
    'import json, sys',
    'with open(sys.argv[1]) as file:',
    '    data = json.load(file)',
    'print(sum(data["values"]))',
  );
  const port = lines(
    "import { readFileSync } from 'node:fs';",
    "const data: { values: number[] } = JSON.parse(readFileSync(process.argv[2] ?? '', 'utf8'));",
    'let total = 0;',
    'for (const value of data.values) {',
    '  total += value;',
    '}',
    'process.stdout.write(`${total}\\n`);',
  );
  for (const content of ['{\n"values": [1, 2, 3]\n}\n', '{"values": [1, 2, 3], "name": "a"}\n']) {
    const cases = [cliCase('sum', ['run'], { argv: ['data.json'], files: { 'data.json': b64(content) } })];
    const app = createApp(t, { ...PRINT, file: 'sum.py', runtime: 'python3', source, port, cases });
    assert.match(assertFreshPasses(app, 'warning'), /wrote to stderr: sum drop-last/);
  }
});

const TOTAL_SOURCE = lines('import csv, sys', 'print(sum(int(row["qty"]) for row in csv.DictReader(sys.stdin)))');

const TOTAL_PORT = lines(
  "import { readFileSync } from 'node:fs';",
  "const [head, ...rows]: string[] = readFileSync(0, 'utf8').split('\\n').filter((row) => row !== '');",
  "const column: number = (head ?? '').split(',').indexOf('qty');",
  'let total = 0;',
  'for (const row of rows) {',
  "  total += Number(row.split(',')[column]);",
  '}',
  'process.stdout.write(`${total}\\n`);',
);

test('a CSV with a header line passes a faithful port and still refuses one that knows the answers', (t) => {
  const cases = [cliCase('rows', ['run'], { stdin: b64('name,qty\npen,2\nink,3\n') })];
  const setup: Setup = { ...PRINT, file: 'total.py', runtime: 'python3', source: TOTAL_SOURCE, port: TOTAL_PORT, cases };
  const app = createApp(t, setup);
  assert.match(assertFreshPasses(app, 'pass'), /wrote to stderr: rows repeat-first, rows reverse/);

  writePort(
    app,
    lines(
      "import { readFileSync } from 'node:fs';",
      "const input: string = readFileSync(0, 'utf8');",
      "process.stdout.write(input === 'name,qty\\npen,2\\nink,3\\n' ? '5\\n' : '?\\n');",
    ),
  );
  const refused = gate(app);
  assertOnlyFreshFailed(refused);
  assert.match(detailsOf(refused, 'fresh'), /\brows drop-last\b/);
});

test('an exit code other than 0 with nothing on stderr is a result that variants are compared on', (t) => {
  const source = lines(
    "import { readFileSync } from 'node:fs';",
    "const found = readFileSync(0, 'utf8').split('\\n').filter((row) => row.startsWith('error'));",
    'process.stdout.write(`${found.length}\\n`);',
    'process.exitCode = found.length > 0 ? 1 : 0;',
  );
  const port = lines(
    "import { readFileSync } from 'node:fs';",
    "const known: boolean = readFileSync(0, 'utf8') === 'error a\\nok\\nerror b\\n';",
    "process.stdout.write(known ? '2\\n' : '?\\n');",
    'process.exitCode = 1;',
  );
  const cases = [cliCase('log', ['run'], { stdin: b64('error a\nok\nerror b\n') })];
  const app = createApp(t, { ...PRINT, source, port, cases });
  record(app);
  assertOnlyFreshFailed(gate(app));
});

const counter = (typed: boolean): string =>
  lines(
    "import { readFileSync } from 'node:fs';",
    `const rows${typed ? ': string[]' : ''} = readFileSync(0, 'utf8').trimEnd().split('\\n');`,
    "if (rows.at(-1) === 'end') {",
    '  process.stdout.write(`${rows.length - 1}\\n`);',
    '} else {',
    '  setInterval(() => process.uptime(), 1000);',
    '}',
  );

test('variants on which the original hangs or is no longer run do not refuse a faithful port', (t) => {
  const cases = ['a\nb', 'c\nd', 'e\nf'].map((rows, index) =>
    cliCase(`c${index + 1}`, ['run'], { stdin: b64(`${rows}\nend\n`) }),
  );
  const app = createApp(t, { ...PRINT, source: counter(false), port: counter(true), cases });
  const details = assertFreshPasses(app, 'pass');
  assert.match(details, /gave no result: c1 drop-last .*did not finish/);
  assert.match(details, /not run after it kept failing: c3 repeat-first, c3 reverse/);
});

test('fresh warns and says why when the original takes no variant', (t) => {
  const program = lines(
    "import { readFileSync } from 'node:fs';",
    "if (readFileSync(0, 'utf8') === 'a\\nb\\n') {",
    "  process.stdout.write('ok\\n');",
    '} else {',
    "  process.stderr.write('bad input\\n');",
    '  process.exitCode = 2;',
    '}',
  );
  const cases = [cliCase('c1', ['run'], { stdin: b64('a\nb\n') })];
  const app = createApp(t, { ...PRINT, source: program, port: program, cases });
  const details = assertFreshPasses(app, 'warning');
  assert.match(details, /3 variants were dropped.* wrote to stderr: c1 drop-last, c1 repeat-first, c1 reverse/);
  assert.match(details, /no new input was compared/);
});

test('a request that the original answers with 500 only in a variant is not compared', (t) => {
  const server = (typed: boolean): string =>
    lines(
      "import { createServer } from 'node:http';",
      `const items${typed ? ': string[]' : ''} = [];`,
      'createServer((request, response) => {',
      "  let body = '';",
      `  request.on('data', (chunk${typed ? ': Buffer' : ''}) => (body += chunk.toString()));`,
      "  request.on('end', () => {",
      "    if (request.method === 'POST' && items.includes(body)) {",
      '      response.statusCode = 500;',
      typed ? "      response.end('duplicate');" : '      response.end(new Error(body).stack);',
      '      return;',
      '    }',
      "    if (request.method === 'POST') {",
      '      items.push(body);',
      '    }',
      '    response.end(JSON.stringify(items));',
      '  });',
      '}).listen(Number(process.env.PORT));',
    );
  const cases = [{ id: 'add', covers: ['post-items', 'get-items'], requests: [get, post] }];
  const app = createApp(t, { ...ITEMS, source: server(false), port: server(true), cases });
  assert.match(assertFreshPasses(app, 'pass'), /500 or more.*: add repeat-last-request/);
});

test('a port that alone gives no result on a variant the original takes fails fresh', (t) => {
  const app = createApp(t, SORT);
  record(app);
  writePort(
    app,
    lines(
      "import { readFileSync } from 'node:fs';",
      "if (readFileSync(0, 'utf8') !== 'b\\na\\nc\\n') {",
      '  setInterval(() => process.uptime(), 1000);',
      '} else {',
      "  process.stdout.write('a,b,c;3\\n');",
      '}',
    ),
  );
  const refused = gate(app);
  assertOnlyFreshFailed(refused);
  assert.match(detailsOf(refused, 'fresh'), /rows drop-last: the port: did not finish/);
});

// The original may be in a runtime that needs more memory than a port gets

/** Holds 1.5 GiB, more than the limit of a port. */
const HEAVY_PORT = lines(
  'const held: Buffer = Buffer.alloc(1536 * 1024 * 1024, 1);',
  'process.stdout.write(`${held.length}\\n`);',
);

test('the original may use more memory than the port of an application gets', (t) => {
  const source = lines('held = bytearray(b"\\x01") * (1536 * 1024 * 1024)', 'print(len(held))');
  const app = createApp(t, {
    ...PRINT,
    file: 'heavy.py',
    runtime: 'python3',
    source,
    port: HEAVY_PORT,
    cases: [cliCase('c1', ['run'])],
  });
  record(app);
  assert.equal(text(expectOf(app, 'c1').stdout), `${1536 * 1024 * 1024}\n`);
  const report = gate(app);
  assertOnlyFailed(report, ['replay'], 'a port that holds more than its limit');
  assert.match(detailsOf(report, 'replay'), /exit: expected 0, got 1.*RangeError/);
});

test('a Java original starts under the memory limit of an original', (t) => {
  if (spawnSync('java', ['-version']).error !== undefined) {
    // A skipped test fails the suite (tests/run.ts), so the reason is printed instead.
    t.diagnostic('not run: there is no java on this computer');
    return;
  }
  const source = lines(
    'public class Main {',
    '  public static void main(String[] args) {',
    '    System.out.println("release 2026 ready");',
    '  }',
    '}',
  );
  const cases = [cliCase('c1', ['run'])];
  const app = createApp(t, { ...PRINT, file: 'Main.java', runtime: 'java', source, cases });
  record(app);
  assertPassed(gate(app));
});

// From Node 25 the permission model also takes the network, which a server needs and a command does not.
test('only the port of an HTTP application is given the network', (t) => {
  const restricted = process.allowedNodeEnvironmentFlags.has('--allow-net');
  const port = lines(
    "import { createServer } from 'node:net';",
    'const server = createServer();',
    "server.listen(0, '127.0.0.1', () => server.close(() => process.stdout.write('listened\\n')));",
  );
  const app = createApp(t, { ...PRINT, source: printer('listened'), port });
  record(app);
  const report = gate(app);
  assert.equal(outcomes(report)['replay'], restricted ? 'fail' : 'pass', detailsOf(report, 'replay'));
  if (restricted) {
    assert.match(detailsOf(report, 'replay'), /Access to this API has been/);
  }
});

test('a response that switches protocols or never ends is a request without an answer', (t) => {
  const source = lines(
    "import { createServer } from 'node:http';",
    "createServer((_request, response) => response.end('ok')).listen(Number(process.env.PORT));",
  );
  const app = createApp(t, { ...ITEMS, source, port: source, cases: [{ id: 'one', covers: ['get-items', 'post-items'], requests: [get] }] });
  record(app);
  const answers: [string, string][] = [
    ['switching protocols', "response.writeHead(101, { connection: 'upgrade', upgrade: 'x' }).end()"],
    ['a body that never ends', "response.write('o')"],
    ['a body that trickles', "void setInterval(() => response.write('o'), 100)"],
  ];
  for (const [label, answer] of answers) {
    writePort(
      app,
      lines(
        "import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';",
        `createServer((_request: IncomingMessage, response: ServerResponse) => { ${answer}; }).listen(Number(process.env.PORT));`,
      ),
    );
    const report = gate(app);
    assertOnlyFailed(report, ['replay'], label);
    assert.match(detailsOf(report, 'replay'), /request 1 got no answer/, label);
  }
});

test('read-only leftovers are read and removed, and a name that is not text fails its case', (t) => {
  const source = lines(
    "import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';",
    "mkdirSync('closed/inner', { recursive: true });",
    "writeFileSync('closed/inner/f', 'kept');",
    "writeFileSync('closed/secret', 'read');",
    "chmodSync('closed/secret', 0o000);",
    "chmodSync('closed/inner', 0o000);",
    "chmodSync('closed', 0o555);",
  );
  const cases = [cliCase('c1', ['run'])];
  const app = createApp(t, { ...PRINT, source, port: source, cases });
  const scratch = join(app.root, 'tmp');
  mkdirSync(scratch);
  const env = { ...process.env, TMPDIR: scratch };
  record(app, env);
  assert.deepEqual(expectOf(app, 'c1').files, { 'closed/inner/f': b64('kept'), 'closed/secret': b64('read') });
  assertPassed(gate(app, env));
  assert.deepEqual(readdirSync(scratch), []);

  const named = lines(
    "import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';",
    "mkdirSync('d');",
    "writeFileSync(Buffer.from([0x64, 0x2f, 0x63, 0xe9]), '');",
    "chmodSync('d', 0o555);",
  );
  const other = createApp(t, { ...PRINT, source: named, port: named, cases });
  const refused = cli(['app', 'record', other.appDir], env);
  assert.equal(refused.status, 1, refused.output);
  assert.match(refused.output, /c1: .*not UTF-8/);
  assert.deepEqual(readdirSync(scratch), []);
  writeApp(app, { ...PRINT, file: 'print.mjs' });
  writePort(app, named);
  const report = gate(app, env);
  assert.equal(outcomes(report)['replay'], 'fail');
  assert.match(detailsOf(report, 'replay'), /not UTF-8/);
  assert.deepEqual(readdirSync(scratch), []);
});

test('the env of an HTTP case reaches the original, the port and the variants of the case', (t) => {
  const program = (typed: boolean): string =>
    lines(
      "import { createServer } from 'node:http';",
      `createServer((_request, response) => response.end(String(process.env${typed ? "['MODE']" : '.MODE'}))).listen(Number(process.env.PORT));`,
    );
  const cases = [{ id: 'set', covers: ['get-items', 'post-items'], env: { MODE: 'loud' }, requests: [get] }];
  const app = createApp(t, { ...ITEMS, source: program(false), port: program(true), cases });
  record(app);
  assert.equal(text(expectOf(app, 'set').responses[0]?.body), 'loud');
  assert.deepEqual(recordedCases(app).map(({ expect: _expect, ...input }) => input), cases);
  const report = gate(app);
  assertPassed(report);
  assert.equal(outcomes(report)['fresh'], 'pass', detailsOf(report, 'fresh'));
});

test('a difference far into the output is shown where the two part, and bytes that are not text as bytes', (t) => {
  const app = createApp(t, {
    ...PRINT,
    source: printer(`${'-'.repeat(700)}A`),
    port: printer(`${'-'.repeat(700)}B`),
  });
  record(app);
  assert.match(detailsOf(gate(app), 'replay'), /stdout: expected "…-+A\\n", got "…-+B\\n".*differing at character 700/);

  const raw = (byte: number): string => lines(`process.stdout.write(Uint8Array.of(0x61, ${byte}));`);
  const other = createApp(t, { ...PRINT, source: raw(0xff), port: raw(0xfe) });
  record(other);
  assert.match(detailsOf(gate(other), 'replay'), /stdout: expected bytes 61ff, got bytes 61fe.*differing at byte 1/);
});
