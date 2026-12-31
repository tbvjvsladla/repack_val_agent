// Source and type checks of references/engine.md sections 9.1 and 9.2.
// Every rule has an example it rejects and a similar one it accepts.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';

interface Finding {
  rule: string;
  file: string;
  line: number;
  message: string;
}

type Diagnostic = Omit<Finding, 'rule'>;

interface Dependency {
  kind: 'dependency';
  name: string;
  version: string;
  reason: string;
}

type Profile = 'unit' | 'app-cli' | 'app-http';

interface SourceModule {
  checkSource(options: { dir: string; profile: Profile; dependencies: Dependency[] }): Finding[];
}

interface TypesModule {
  checkTypes(options: { dir: string; dependencies: Dependency[]; replacesText?: boolean }): Diagnostic[];
}

interface ReplacementModule {
  originalReplacements(dir: string, unit: unknown): string[];
}

// The specifiers are not literals, so `tsc` stays usable for other modules while these are absent.
async function sourceModule(): Promise<SourceModule> {
  const specifier = new URL('../src/checks/source.ts', import.meta.url).href;
  return (await import(specifier)) as SourceModule;
}

async function typesModule(): Promise<TypesModule> {
  const specifier = new URL('../src/checks/types.ts', import.meta.url).href;
  return (await import(specifier)) as TypesModule;
}

async function replacementModule(): Promise<ReplacementModule> {
  const specifier = new URL('../src/checks/replacement.ts', import.meta.url).href;
  return (await import(specifier)) as ReplacementModule;
}

const LEFT_PAD: Dependency = { kind: 'dependency', name: 'left-pad', version: '1.3.0', reason: 'used by the source' };

const INT = { kind: 'int' };
const STRING = { kind: 'string' };

interface Param {
  name: string;
  type: object;
  optional?: true;
}

interface Fixture {
  /** Files of `<unit>/src`, by path relative to it. */
  port: Record<string, string>;
  source?: string;
  language?: 'python' | 'javascript' | 'go';
  params?: Param[];
  returns?: object;
  cases?: { args: unknown[]; value: unknown; promise?: true; error?: string }[];
  dependencies?: Dependency[];
}

const SOURCE_FILE = { python: 'm.py', javascript: 'm.js', go: 'm.go' };

/** Creates a unit folder with its source in a temporary directory and returns the unit folder. */
function unitDir(t: TestContext, fixture: Fixture): string {
  const root = mkdtempSync(join(tmpdir(), 'ts-repack-checks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const unit = {
    schema: 1,
    unit: 'unit',
    language: fixture.language ?? 'javascript',
    source: { root: '../source', files: [SOURCE_FILE[fixture.language ?? 'javascript']] },
    targets: [
      {
        name: 'f',
        file: SOURCE_FILE[fixture.language ?? 'javascript'],
        params: fixture.params ?? [{ name: 'n', type: INT }],
        returns: fixture.returns ?? INT,
      },
    ],
    decisions: fixture.dependencies ?? [],
  };
  const cases = (fixture.cases ?? []).map(({ args, value, promise, error }, index) => ({
    id: `f-${String(index + 1).padStart(4, '0')}`,
    target: 'f',
    args,
    origin: 'user',
    expect: {
      ...(error === undefined ? { ok: true, value } : { ok: false, error: { kind: 'Error', message: error } }),
      ...(promise === undefined ? {} : { promise }),
    },
  }));
  write(`source/${SOURCE_FILE[fixture.language ?? 'javascript']}`, fixture.source ?? 'export function f(n) {\n  return n;\n}\n');
  write('unit/unit.json', `${JSON.stringify(unit)}\n`);
  write('unit/package.json', '{"private":true,"type":"module"}\n');
  write('unit/cases.jsonl', cases.map((line) => `${JSON.stringify(line)}\n`).join(''));
  for (const [path, text] of Object.entries(fixture.port)) {
    write(`unit/src/${path}`, text);
  }
  return join(root, 'unit');
}

async function findings(t: TestContext, fixture: Fixture, profile: Profile = 'unit'): Promise<Finding[]> {
  const { checkSource } = await sourceModule();
  return checkSource({ dir: unitDir(t, fixture), profile, dependencies: fixture.dependencies ?? [] });
}

/** Asserts that `port.ts` breaks exactly one rule, once, on the given line. */
async function rejects(t: TestContext, code: string, rule: string, line: number, profile?: Profile): Promise<void> {
  const found = await findings(t, { port: { 'port.ts': code } }, profile);
  assert.deepEqual(
    found.map((finding) => [finding.rule, finding.line]),
    [[rule, line]],
    code,
  );
  assert.match(found[0]?.file ?? '', /(^|\/)port\.ts$/);
  assert.notEqual(found[0]?.message, '');
}

async function accepts(t: TestContext, code: string, profile?: Profile): Promise<void> {
  assert.deepEqual(await findings(t, { port: { 'port.ts': code } }, profile), [], code);
}

async function diagnostics(t: TestContext, fixture: Fixture): Promise<Diagnostic[]> {
  const { checkTypes } = await typesModule();
  return checkTypes({ dir: unitDir(t, fixture), dependencies: fixture.dependencies ?? [] });
}

async function typeErrorLines(t: TestContext, code: string, fixture: Omit<Fixture, 'port'> = {}): Promise<number[]> {
  const found = await diagnostics(t, { ...fixture, port: { 'port.ts': code } });
  for (const diagnostic of found) {
    assert.match(diagnostic.file, /(^|\/)port\.ts$/);
  }
  return [...new Set(found.map((diagnostic) => diagnostic.line))];
}

test('any: the any type is rejected, unknown and the word in text are not', async (t) => {
  await rejects(t, 'export function f(n: number): number {\n  const x: any = n;\n  return x;\n}\n', 'any', 2);
  await accepts(t, "export function f(n: unknown): string {\n  // any value\n  return `any ${String(n)}`;\n}\n");
});

test('suppression: compiler and linter suppression comments are rejected', async (t) => {
  const markers = [
    '@ts-ignore',
    '@ts-expect-error',
    '@ts-nocheck',
    'eslint-disable',
    'oxlint-disable',
    'biome-ignore',
  ];
  for (const marker of markers) {
    await rejects(t, `// ${marker}\nexport function f(n: number): number {\n  return n;\n}\n`, 'suppression', 1);
  }
  await accepts(t, "// The source ignores a negative sign here.\nexport const f = (n: number): string => `@ts ${n}`;\n");
});

test('double-assertion: casting through unknown or never is rejected, one assertion is not', async (t) => {
  await rejects(t, 'export function f(n: number): string {\n  return n as unknown as string;\n}\n', 'double-assertion', 2);
  await rejects(t, 'export function f(n: number): string {\n  return n as never as string;\n}\n', 'double-assertion', 2);
  await accepts(t, "export function f(n: number): 'a' | 'b' {\n  return (n > 0 ? 'a' : 'b') as 'a' | 'b';\n}\n");
});

test('stub: not-implemented throws, empty bodies and TODO comments are rejected', async (t) => {
  await rejects(t, "export function f(n: number): number {\n  throw new Error('not implemented');\n}\n", 'stub', 1);
  await rejects(t, 'export function f(n: number): void {}\n', 'stub', 1);
  await rejects(t, 'export function f(n: number): number {\n  // TODO: handle zero\n  return n;\n}\n', 'stub', 2);
  await rejects(t, 'export function f(n: number): number {\n  return n; // FIXME\n}\n', 'stub', 2);
  await accepts(
    t,
    "export function f(n: number): number {\n  if (n < 0) {\n    throw new Error('rate out of range');\n  }\n  return n;\n}\n",
  );
});

test('empty-catch: a catch without statements is rejected, one that returns is not', async (t) => {
  await rejects(
    t,
    'export function f(s: string): unknown {\n  try {\n    return JSON.parse(s);\n  } catch {\n    // ignored\n  }\n  return 0;\n}\n',
    'empty-catch',
    4,
  );
  await accepts(
    t,
    'export function f(s: string): unknown {\n  try {\n    return JSON.parse(s);\n  } catch {\n    return 0;\n  }\n}\n',
  );
});

const INPUTS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const ANSWERS = [17, 4, 92, 33, 8, 51, 76, 29, 64, 10];
const RECORDED = INPUTS.map((n) => ({ args: [n], value: ANSWERS[n] }));
const ENTRIES = INPUTS.map((n) => `  '${n}': ${ANSWERS[n]},`).join('\n');

test('recorded-table: an object, Map or switch of recorded answers is rejected', async (t) => {
  const object = `const answers: Record<string, number> = {\n${ENTRIES}\n};\nexport function f(n: number): number {\n  return answers[String(n)] ?? 0;\n}\n`;
  const pairs = INPUTS.map((n) => `  ['[${n}]', ${ANSWERS[n]}],`).join('\n');
  const map = `const answers = new Map<string, number>([\n${pairs}\n]);\nexport function f(n: number): number {\n  return answers.get(JSON.stringify([n])) ?? 0;\n}\n`;
  const clauses = INPUTS.map((n) => `    case ${n}:\n      return ${ANSWERS[n]};`).join('\n');
  const branches = `export function f(n: number): number {\n  switch (n) {\n${clauses}\n    default:\n      return 0;\n  }\n}\n`;
  for (const code of [object, map, branches]) {
    const found = await findings(t, { port: { 'port.ts': code }, cases: RECORDED });
    assert.deepEqual([...new Set(found.map((finding) => finding.rule))], ['recorded-table'], code);
  }
});

test('recorded-table: a constant lookup table that the source also has is accepted', async (t) => {
  const table = `const codes = {\n${ENTRIES}\n};\n`;
  const found = await findings(t, {
    source: `${table}export function f(n) {\n  return codes[n] ?? 0;\n}\n`,
    port: {
      'port.ts': `const codes: Record<string, number> = {\n${ENTRIES}\n};\nexport function f(n: number): number {\n  return codes[String(n)] ?? 0;\n}\n`,
    },
    cases: RECORDED,
  });
  assert.deepEqual(found, []);
});

test('recorded-table: a large table unrelated to the recorded cases is accepted', async (t) => {
  const found = await findings(t, {
    port: {
      'port.ts': `const weights: Record<string, number> = {\n${ENTRIES}\n};\nexport function f(n: number): number {\n  return n + (weights['1'] ?? 0);\n}\n`,
    },
    cases: INPUTS.map((n) => ({ args: [n + 100], value: n + 104 })),
  });
  assert.deepEqual(found, []);
});

test('forbidden-module: process, worker, vm, network, loader and fs modules are rejected', async (t) => {
  const modules = [
    'child_process',
    'worker_threads',
    'vm',
    'cluster',
    'net',
    'tls',
    'dns',
    'http',
    'https',
    'http2',
    'dgram',
    'module',
    'inspector',
    'fs',
  ];
  const use = 'export const f = (): string => String(m);\n';
  for (const name of modules) {
    await rejects(t, `import * as m from 'node:${name}';\n${use}`, 'forbidden-module', 1);
    await rejects(t, `import * as m from '${name}';\n${use}`, 'forbidden-module', 1);
  }
  await rejects(t, `import * as m from 'node:fs/promises';\n${use}`, 'forbidden-module', 1);
  await rejects(t, "export { spawn as f } from 'node:child_process';\n", 'forbidden-module', 1);
  await rejects(t, "export const f = (): Promise<unknown> => import('node:vm');\n", 'forbidden-module', 1);
  await accepts(t, "import * as m from 'node:path';\nimport * as u from 'util';\nexport const f = (): string => u.format(m.sep);\n");
});

test('forbidden-module: the app profiles allow only their own modules', async (t) => {
  const code = (name: string) => `import * as m from 'node:${name}';\nexport const f = (): string => String(m);\n`;
  await accepts(t, code('fs'), 'app-cli');
  await rejects(t, code('http'), 'forbidden-module', 1, 'app-cli');
  for (const name of ['fs', 'http', 'https', 'net']) {
    await accepts(t, code(name), 'app-http');
  }
  await rejects(t, code('child_process'), 'forbidden-module', 1, 'app-http');
});

test('forbidden-global: code generation, network and loader globals are rejected', async (t) => {
  const expressions = [
    "eval('1')",
    "new Function('return 1')",
    "Function('return 1')",
    "fetch('http://localhost')",
    "new WebSocket('ws://localhost')",
    "process.getBuiltinModule('node:fs')",
    "process.binding('fs')",
    "require('node:path')",
  ];
  for (const expression of expressions) {
    await rejects(t, `export function f(): unknown {\n  return ${expression};\n}\n`, 'forbidden-global', 2);
  }
  await rejects(t, 'export function f(name: string): unknown {\n  return import(name);\n}\n', 'forbidden-global', 2);
});

test('forbidden-global: similar names and a literal import are accepted', async (t) => {
  await accepts(
    t,
    "const table = { eval: (x: number) => x, fetch: (x: number) => x };\nexport function f(n: number): number {\n  return table.eval(table.fetch(n));\n}\n",
  );
  const literal = "export function f(): unknown {\n  return [import('./helper.ts'), 'eval(fetch)'];\n}\n";
  const found = await findings(t, { port: { 'port.ts': literal, 'helper.ts': 'export const g = 1;\n' } });
  assert.deepEqual(found, []);
  await accepts(t, "export function f(): unknown {\n  return process.argv;\n}\n", 'app-cli');
});

test('undeclared-dependency: a package needs a dependency decision', async (t) => {
  const code = "import pad from 'left-pad';\nexport const f = (n: number): string => pad(String(n), 3);\n";
  await rejects(t, code, 'undeclared-dependency', 1);
  assert.deepEqual(await findings(t, { port: { 'port.ts': code }, dependencies: [LEFT_PAD] }), []);
});

test('outside-unit: imports leaving src or using an absolute path are rejected', async (t) => {
  const use = 'export const f = (): number => g();\n';
  await rejects(t, `import { g } from '../../source/m.js';\n${use}`, 'outside-unit', 1);
  await rejects(t, `import { g } from '/opt/m.js';\n${use}`, 'outside-unit', 1);
  const found = await findings(t, {
    port: {
      'port.ts': `import { g } from './deep/helper.ts';\n${use}`,
      'deep/helper.ts': "import { h } from '../other.ts';\nexport const g = (): number => h;\n",
      'other.ts': 'export const h = 1;\n',
    },
  });
  assert.deepEqual(found, []);
});

test('source: every file under src is checked and reported by name and line', async (t) => {
  const found = await findings(t, {
    port: {
      'port.ts': "export { f } from './deep/helper.ts';\n",
      'deep/helper.ts': '\nexport const f = (n: any): number => n;\n',
    },
  });
  assert.deepEqual(
    found.map((finding) => [finding.rule, finding.line]),
    [['any', 2]],
  );
  assert.match(found[0]?.file ?? '', /(^|\/)deep\/helper\.ts$/);
});

test('types: a port that matches its declaration has no diagnostics', async (t) => {
  const code =
    "import { sep } from 'node:path';\nimport { g } from './helper.ts';\nexport function f(n: number): number {\n  return g(n) + sep.length;\n}\n";
  const found = await diagnostics(t, {
    port: { 'port.ts': code, 'helper.ts': 'export const g = (n: number): number => n;\n' },
  });
  assert.deepEqual(found, []);
});

test('types: a type error is reported with its file and line', async (t) => {
  assert.deepEqual(
    await typeErrorLines(t, "export function f(n: number): number {\n  const x: number = 'a';\n  return n + x;\n}\n"),
    [2],
  );
});

test('types: strict rejects an implicit any parameter', async (t) => {
  assert.deepEqual(await typeErrorLines(t, 'export function f(n): number {\n  return Number(n);\n}\n'), [1]);
});

test('types: an unchecked indexed access is rejected, a checked one is not', async (t) => {
  const head = 'export function f(n: number): number {\n  const xs: number[] = [n];\n';
  assert.deepEqual(await typeErrorLines(t, `${head}  const x: number = xs[0];\n  return x;\n}\n`), [3]);
  assert.deepEqual(await typeErrorLines(t, `${head}  const x: number = xs[0] ?? 0;\n  return x;\n}\n`), []);
});

test('types: exactOptionalPropertyTypes rejects an explicit undefined, not an omission', async (t) => {
  const head = 'export function f(n: number): number {\n  const o: { a?: number } = ';
  assert.deepEqual(await typeErrorLines(t, `${head}{ a: undefined };\n  return o.a ?? n;\n}\n`), [2]);
  assert.deepEqual(await typeErrorLines(t, `${head}{};\n  return o.a ?? n;\n}\n`), []);
});

test('types: each export must be assignable to the declared function type', async (t) => {
  const wrongReturn = 'export function f(n: number): string {\n  return String(n);\n}\n';
  assert.notDeepEqual(await diagnostics(t, { port: { 'port.ts': wrongReturn } }), []);
  const missing = 'export const g = (n: number): number => n;\n';
  assert.notDeepEqual(await diagnostics(t, { port: { 'port.ts': missing } }), []);
  const otherReturn = { port: { 'port.ts': wrongReturn }, returns: STRING };
  assert.deepEqual(await diagnostics(t, otherReturn), []);
});

test('types: an optional parameter receives its type or undefined', async (t) => {
  const params: Param[] = [{ name: 'n', type: INT, optional: true }];
  const accepted = 'export function f(n: number | undefined): number {\n  return n ?? 0;\n}\n';
  assert.deepEqual(await diagnostics(t, { port: { 'port.ts': accepted }, params }), []);
  const rejected = 'export function f(n: number): number {\n  return n;\n}\n';
  assert.notDeepEqual(await diagnostics(t, { port: { 'port.ts': rejected }, params }), []);
});

test('types: a Promise return is accepted only for an async source', async (t) => {
  const code = 'export async function f(n: number): Promise<number> {\n  return n;\n}\n';
  assert.notDeepEqual(await diagnostics(t, { port: { 'port.ts': code } }), []);
  const source = 'export async function f(n) {\n  return n;\n}\n';
  assert.deepEqual(await diagnostics(t, { port: { 'port.ts': code }, source }), []);
});

test('types: a declared dependency resolves from the unit node_modules', async (t) => {
  const code = "import { pad } from 'left-pad';\nexport const f = (n: number): number => pad(n);\n";
  const dir = unitDir(t, { port: { 'port.ts': code }, dependencies: [LEFT_PAD] });
  const packageDir = join(dir, 'node_modules', 'left-pad');
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, 'package.json'), '{"name":"left-pad","version":"1.3.0","type":"module","exports":"./index.js"}\n');
  writeFileSync(join(packageDir, 'index.js'), 'export const pad = (n) => n;\n');
  writeFileSync(join(packageDir, 'index.d.ts'), 'export declare const pad: (n: number) => number;\n');
  const { checkTypes } = await typesModule();
  assert.deepEqual(checkTypes({ dir, dependencies: [LEFT_PAD] }), []);
});

/** A function `f` whose body returns the expression. */
const returning = (expression: string): string => `export function f(): unknown {\n  return ${expression};\n}\n`;

test('forbidden-module: a unit may import only the listed built-ins, whatever they are called', async (t) => {
  const use = 'export const f = (): string => String(m);\n';
  const others = ['fs', 'os', 'timers', 'stream', 'readline', 'tty', 'zlib', 'repl', 'test', 'perf_hooks', 'wasi', 'sqlite'];
  for (const name of others) {
    await rejects(t, `import * as m from 'node:${name}';\n${use}`, 'forbidden-module', 1);
  }
  const listed = [
    'assert/strict',
    'buffer',
    'crypto',
    'events',
    'path/posix',
    'querystring',
    'string_decoder',
    'url',
    'util/types',
  ];
  for (const name of listed) {
    await accepts(t, `import * as m from 'node:${name}';\n${use}`);
  }
  for (const name of ['os', 'readline', 'stream', 'timers', 'tty', 'zlib']) {
    await accepts(t, `import * as m from 'node:${name}';\n${use}`, 'app-cli');
    await accepts(t, `import * as m from 'node:${name}';\n${use}`, 'app-http');
  }
  await rejects(t, `import * as m from 'node:repl';\n${use}`, 'forbidden-module', 1, 'app-http');
});

test('forbidden-global: no form of the process module reaches its other members', async (t) => {
  const call = 'export const f = (): unknown => p.getBuiltinModule("node:vm");\n';
  for (const profile of ['unit', 'app-http'] as const) {
    await rejects(t, `import { default as p } from 'node:process';\n${call}`, 'forbidden-global', 2, profile);
    await rejects(t, `import p from 'process';\n${call}`, 'forbidden-global', 2, profile);
    await rejects(t, "import * as p from 'node:process';\nexport const f = 1;\n", 'forbidden-global', 1, profile);
    await rejects(t, "export { default as f } from 'node:process';\n", 'forbidden-global', 1, profile);
    await rejects(t, "export * from 'node:process';\n", 'forbidden-global', 1, profile);
    await rejects(t, returning("import('node:process')"), 'forbidden-global', 2, profile);
    await rejects(t, returning("import('node:path')"), 'forbidden-global', 2, profile);
    await rejects(t, "import p from 'node:process';\nexport { p as f };\n", 'forbidden-global', 2, profile);
  }
  await rejects(t, "import { getBuiltinModule as f } from 'node:process';\nexport const g = 1;\n", 'forbidden-global', 1);
});

test('forbidden-global: a unit uses process only to write its output', async (t) => {
  for (const expression of ['process.argv', 'process.env.HOME', 'process.cwd()', 'process.kill(1)', 'process.stdout']) {
    await rejects(t, returning(expression), 'forbidden-global', 2);
  }
  await rejects(t, "import { argv } from 'node:process';\nexport const f = 1;\n", 'forbidden-global', 1);
  await rejects(t, "import { stdout } from 'node:process';\nexport const f = (): unknown => stdout;\n", 'forbidden-global', 2);
  await accepts(
    t,
    "import p, { stderr } from 'node:process';\nexport function f(s: string): void {\n  process.stdout.write(s);\n  p.stderr.write(s);\n  stderr.write(s);\n}\n",
  );
});

test('forbidden-global: an app uses the listed members of process', async (t) => {
  const code = `import { argv, exit } from 'node:process';
export function f(): void {
  process.on('SIGINT', () => exit(0));
  const done = (): void => exit(1);
  process.once('exit', done);
  process.off('exit', done);
  process.stdin.on('data', (chunk) => process.stdout.write(chunk));
  process.env['SEEN'] = String(argv.length + process.uptime());
  process.nextTick(done);
  process.exitCode = 1;
}
`;
  await accepts(t, code, 'app-cli');
  for (const expression of [
    'process.kill(1)',
    'process.ppid',
    'process.report',
    "process.on('exit', function () { return this; })",
    "process.on('exit', () => 0)",
  ]) {
    await rejects(t, returning(expression), 'forbidden-global', 2, 'app-http');
  }
});

test('forbidden-global: constructor and __proto__ are not read in any way', async (t) => {
  const reads = [
    'export const f = (): unknown => (() => 0).constructor;\n',
    "export const f = (g: () => void): unknown => g['constructor'];\n",
    "const k = 'constructor';\nexport const f = (g: () => void): unknown => g[k];\n",
    'export const f = (g: () => void): unknown => new (g.constructor as new () => unknown)();\n',
    'const { constructor: F } = () => 0;\nexport const f = 1;\n',
    'export const f = (o: object): unknown => { let F: unknown; ({ constructor: F } = o); return F; };\n',
    "export const f = (g: () => void): unknown => Reflect.get(g, 'constructor');\n",
    'export const f = (o: { __proto__: unknown }): unknown => o.__proto__;\n',
    "export const f = (o: Record<string, unknown>): unknown => o['__proto__'];\n",
  ];
  for (const code of reads) {
    const line = code.startsWith('const k') ? 2 : 1;
    await rejects(t, code, 'forbidden-global', line);
  }
  await accepts(
    t,
    "export class A {\n  readonly n: number;\n  constructor() {\n    this.n = 1;\n  }\n}\nexport const f = (key: string): boolean => key === '__proto__' || key === 'constructor';\n",
  );
});

test('forbidden-global: built-ins are not assigned or redefined', async (t) => {
  const writes = [
    "JSON.stringify = () => '';",
    'Array.prototype.includes = () => true;',
    "Object.prototype['toJSON' as keyof object] = null as unknown as never;",
    "Object.defineProperty(JSON, 'parse', { value: () => 0 });",
    'Object.assign(Math, { max: Math.min });',
    'Reflect.set(Number, "parseInt", null);',
    'const J = JSON;\n  J.stringify = () => "";',
    'delete (Date as { now?: unknown }).now;',
    'Object.getPrototypeOf([]).push = null;',
    'globalThis.parseInt = Number;',
    'sep.toString = () => "";',
  ];
  for (const write of writes) {
    const code = `import * as sep from 'node:path';\nexport function f(): string {\n  ${write}\n  return sep.sep;\n}\n`;
    const found = await findings(t, { port: { 'port.ts': code } });
    assert.ok(
      found.some((finding) => finding.rule === 'forbidden-global'),
      code,
    );
  }
  await accepts(
    t,
    'export function f(n: number): number[] {\n  const out: { a?: number } = {};\n  Object.assign(out, { a: n });\n  Object.defineProperty(out, "b", { value: n });\n  const xs = Array.from({ length: n }, () => 0);\n  xs[0] = out.a ?? 0;\n  return xs;\n}\n',
  );
});

test('forbidden-global: the runtime reached by name, by alias or as a lone never is rejected', async (t) => {
  const expressions = [
    'process.mainModule',
    "process._linkedBinding('fs')",
    "(() => 0).constructor('return 1')",
    "globalThis.fetch('http://localhost')",
    "global.eval('1')",
    "globalThis['ev' + 'al']('1')",
    "globalThis.process.binding('fs')",
    'globalThis.globalThis.Function',
    "new EventSource('http://localhost')",
  ];
  for (const expression of expressions) {
    await rejects(t, returning(expression), 'forbidden-global', 2);
  }
  await rejects(t, 'export function f(): unknown {\n  const p = process;\n  return p;\n}\n', 'forbidden-global', 2);
  await rejects(t, 'export function f(): number {\n  return JSON.parse("1") as never;\n}\n', 'double-assertion', 2);
});

test('module-state: a port keeps nothing between calls', async (t) => {
  const stateful: [string, number][] = [
    [
      'const seen = new Map<number, number>();\nexport function f(n: number): number {\n  seen.set(n, n);\n  return n;\n}\n',
      3,
    ],
    ['let last = 0;\nexport function f(n: number): number {\n  last = n;\n  return n;\n}\n', 3],
    ['const cache: Record<number, number> = {};\nexport const f = (n: number): number => (cache[n] ??= n);\n', 2],
    ['export const f = (() => {\n  let total = 0;\n  return (n: number): number => (total += n);\n})();\n', 1],
  ];
  for (const [code, line] of stateful) {
    await rejects(t, code, 'module-state', line);
  }
  const helper = 'const cache: number[] = [];\nexport const g = (n: number): number => cache.push(n);\n';
  const found = await findings(t, {
    port: { 'port.ts': "import { g } from './helper.ts';\nexport const f = (n: number): number => g(n);\n", 'helper.ts': helper },
  });
  assert.deepEqual(
    found.map((finding) => [finding.rule, finding.file, finding.line]),
    [['module-state', 'src/helper.ts', 2]],
  );
});

test('module-state: tables built when the module loads and local values are accepted', async (t) => {
  await accepts(
    t,
    `const NAMES: readonly string[] = ['a', 'b'];
const CODES = new Map<string, number>([['a', 1]]);
const SEEN = new Set<string>(['b']);
const RATES: Record<string, number> = {};
for (const [index, name] of NAMES.entries()) {
  RATES[name] = index;
}
export function f(name: string): number {
  const out: number[] = [];
  for (const each of NAMES) {
    out.push(each.length);
  }
  const rate = RATES[name] ?? 0;
  return SEEN.has(name) || NAMES.includes(name) ? rate + out.length : (CODES.get(name) ?? NAMES.indexOf(name));
}
`,
  );
  const app = 'let count = 0;\nexport const f = (): number => (count += 1);\n';
  await accepts(t, app, 'app-http');
});

test('recorded-table: a table whose answers are records is rejected, unless the original has it', async (t) => {
  const rows = INPUTS.map((n) => `  '${n}': { code: ${ANSWERS[n]} },`).join('\n');
  const cases = INPUTS.map((n) => ({ args: [n], value: { $object: [['code', ANSWERS[n]]] } }));
  const port = `const T: Record<string, { code: number }> = {\n${rows}\n};\nexport function f(n: number): { code: number } {\n  return { code: T[String(n)]?.code ?? 0 };\n}\n`;
  const found = await findings(t, { port: { 'port.ts': port }, cases });
  assert.deepEqual(
    found.map((finding) => finding.rule),
    ['recorded-table'],
  );
  const source = `const T = {\n${rows}\n};\nexport function f(n) {\n  return T[n];\n}\n`;
  assert.deepEqual(await findings(t, { source, port: { 'port.ts': port }, cases }), []);
});

const SYNC = 'export function f(n: number): number {\n  return n;\n}\n';
const ASYNC = 'export async function f(n: number): Promise<number> {\n  return n;\n}\n';
const EITHER = 'export function f(n: number): number | Promise<number> {\n  return n < 0 ? n : Promise.resolve(n);\n}\n';

test('types: a port of a synchronous original may not return a promise, also not as void', async (t) => {
  const returns = { kind: 'undefined' };
  const code = 'export async function f(n: number): Promise<void> {\n  if (n < 0) {\n    throw new RangeError();\n  }\n}\n';
  assert.deepEqual(await typeErrorLines(t, code, { returns }), [1]);
  const cases = [{ args: [-1], value: null, error: 'negative' }];
  assert.deepEqual(await typeErrorLines(t, code, { returns, cases }), [1]);
  const exported = 'const g = async (n: number): Promise<void> => {\n  String(n);\n};\nexport { g as f };\n';
  assert.notDeepEqual(await diagnostics(t, { port: { 'port.ts': exported }, returns }), []);
});

test('types: the recorded calls say whether the port returns a promise', async (t) => {
  const given = { args: [1], value: 1, promise: true as const };
  const plain = { args: [-1], value: -1 };
  // A promise from an original that is not declared async.
  const source = 'export function f(n) {\n  return Promise.resolve(n);\n}\n';
  assert.deepEqual(await typeErrorLines(t, ASYNC, { source, cases: [given] }), []);
  assert.deepEqual(await typeErrorLines(t, SYNC, { source, cases: [given] }), [1]);
  assert.deepEqual(await typeErrorLines(t, EITHER, { source, cases: [given] }), [1]);
  for (const code of [SYNC, ASYNC, EITHER]) {
    assert.deepEqual(await typeErrorLines(t, code, { cases: [given, plain] }), []);
  }
  // Declared async, but no recorded call gave a promise.
  const async = 'export async function f(n) {\n  return n;\n}\n';
  assert.deepEqual(await typeErrorLines(t, ASYNC, { source: async, cases: [plain] }), [1]);
});

test('types: without cases a documented Promise return counts like async', async (t) => {
  const source = '/** @returns {Promise<number>} */\nexport function f(n) {\n  return Promise.resolve(n);\n}\n';
  assert.deepEqual(await typeErrorLines(t, ASYNC, { source }), []);
  assert.deepEqual(await typeErrorLines(t, SYNC, { source }), [1]);
});

/** A port whose lines from the fifth on each hold one call, so that a diagnostic's line names the call. */
const calling = (calls: string[]): string =>
  [
    'export function f(n: number): number { return n; }',
    'const upper = (found: string): string => found.toUpperCase();',
    'const doc = { replace: (from: string, to: string): string => from + to };',
    'export function g<T extends string>(s: string, v: string, u: string | number, loose: any, both: [string, string], generic: T, maybe?: string) {',
    ...calls,
    '}',
    '',
  ].join('\n');
const FIRST_CALL = 5;

async function linesOfCalls(t: TestContext, calls: string[]): Promise<number[]> {
  return (await diagnostics(t, { port: { 'port.ts': calling(calls) } })).map((diagnostic) => diagnostic.line - FIRST_CALL);
}

const TEXT_REPLACEMENTS: [string, string][] = [
  ['a parameter', "s.replace('a', v);"],
  ['replaceAll', "s.replaceAll('a', v);"],
  ['a template text', 's.replaceAll(v, `<${v}>`);'],
  ['String(x)', "s.replace('a', String(u));"],
  ['a conditional', "s.replace('a', v === '' ? 'x' : v);"],
  ['a name in brackets', "s['replaceAll']('a', v);"],
  ['an optional call', "maybe?.replace('a', v);"],
  ['a replacement of type any', "s.replace('a', loose);"],
  ['a receiver of type any', "loose.replace('a', v);"],
  ['a generic receiver and replacement', "generic.replace('a', generic);"],
  ['a spread', "s.replace(...both);"],
  ['a text escaped beforehand', "s.replaceAll('a', v.replaceAll('$', () => '$$'));"],
];

test('types: a replacement text made at run time is rejected, however the call is written', async (t) => {
  const lines = await linesOfCalls(t, TEXT_REPLACEMENTS.map(([, call]) => call));
  assert.deepEqual(
    TEXT_REPLACEMENTS.filter((_, index) => !lines.includes(index)).map(([what]) => what),
    [],
  );
  assert.equal(lines.length, TEXT_REPLACEMENTS.length, JSON.stringify(lines));
});

test('types: the message of a rejected replacement says to pass a function', async (t) => {
  const [first] = await diagnostics(t, { port: { 'port.ts': calling(["s.replace('a', v);"]) } });
  assert.match(first?.message ?? '', /\$&.*\(\) => value/);
});

/** A rule table whose texts carry the `$1` that the port means; `how` is what follows the table. */
const tableOfRules = (how: string): string =>
  [
    `const RULES = { bold: '<b>$1</b>' }${how};`,
    'export function f(n: number): number {',
    "  return String(n).replace(/(\\d)/, RULES.bold).length;",
    '}',
    '',
  ].join('\n');
const WRITTEN = "export function f(n: number): number {\n  return String(n).replace(/(\\d)/, '<b>$1</b>').length;\n}\n";

test('types: the message of a rejected replacement names the way for each kind of text, and both pass', async (t) => {
  const [first] = await diagnostics(t, { port: { 'port.ts': tableOfRules('') } });
  const message = first?.message ?? '';
  // Made at run time: a function. Written in the code: at the call, or `as const`.
  assert.match(message, /made at run time.*\(\) => value/);
  assert.match(message, /written in the code.*at the call.*`as const`/);
  assert.deepEqual(await diagnostics(t, { port: { 'port.ts': tableOfRules(' as const') } }), []);
  assert.deepEqual(await diagnostics(t, { port: { 'port.ts': WRITTEN } }), []);
  const made = "export function f(n: number): number {\n  return 'x'.replace('x', () => String(n)).length;\n}\n";
  assert.deepEqual(await diagnostics(t, { port: { 'port.ts': made } }), []);
});

test('types: a function, a written text and a replace that is not of a string are accepted', async (t) => {
  assert.deepEqual(
    await linesOfCalls(t, [
      "s.replace('a', () => v);",
      "s.replaceAll('a', (found) => found + v);",
      "s.replace('a', upper);",
      "s.replace(/(a)/, '$1');",
      "s.replaceAll('a', `-`);",
      "s.replace('a', u === 1 ? '$1' : '$$');",
      'doc.replace(v, v);',
      "maybe?.replaceAll(v, '');",
    ]),
    [],
  );
});

/** The diagnostics of a port that passes a text on, against the unit as the gate sees it. */
async function exempted(t: TestContext, source: string, language = 'javascript'): Promise<Diagnostic[]> {
  const port = 'export function f(s: string): string {\n  return s.replaceAll("a", s);\n}\n';
  const dir = unitDir(t, { port: { 'port.ts': port }, source, params: [{ name: 's', type: STRING }], returns: STRING });
  const unit = JSON.parse(readFileSync(join(dir, 'unit.json'), 'utf8')) as { language: string };
  unit.language = language;
  const { originalReplacements } = await replacementModule();
  const { checkTypes } = await typesModule();
  return checkTypes({ dir, dependencies: [], replacesText: originalReplacements(dir, unit).length > 0 });
}

const SAME_CALL = 'export function f(s) {\n  return s.replaceAll("a", s);\n}\n';

test('types: a port may pass a text where the JavaScript original does', async (t) => {
  assert.deepEqual(await exempted(t, SAME_CALL), []);
});

test('types: a JavaScript original without such a call gives no exemption', async (t) => {
  const written = 'export function f(s) {\n  return s.replaceAll("a", "-").split("a").join(s);\n}\n';
  assert.equal((await exempted(t, written)).length, 1);
});

test('types: an original of another language gives no exemption', async (t) => {
  assert.equal((await exempted(t, SAME_CALL, 'python')).length, 1);
});

test('forbidden-global: a local that starts as undefined, NaN or Infinity is not a built-in', async (t) => {
  for (const start of ['undefined', 'NaN', 'Infinity', 'null']) {
    const type = start === 'NaN' || start === 'Infinity' ? 'number | Run' : 'Run | undefined | null';
    await accepts(
      t,
      `interface Run {\n  count: number;\n}\nexport function f(n: number): number {\n  let last: ${type} = ${start};\n  last = { count: n };\n  last.count += 1;\n  return last.count;\n}\n`,
    );
  }
});

test('forbidden-global: a built-in put into a local by an initializer or later stays one', async (t) => {
  const bodies = [
    'let math: { extra?: number } = Math;\n  math.extra = 1;',
    'let math: { extra?: number } | undefined = undefined;\n  math = Math;\n  math.extra = 1;',
    'let math: { extra?: number } | undefined;\n  math ??= Math;\n  math.extra = 1;',
  ];
  for (const body of bodies) {
    const line = body.split('\n').length + 1;
    await rejects(t, `export function f(): void {\n  ${body}\n}\n`, 'forbidden-global', line);
  }
});

const ROMAN: [number, string][] = [
  [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
];
const ROMAN_CASES = ROMAN.map(([value, symbol]) => ({ args: [value], value: symbol }));
const ROMAN_SOURCE = `export function f(n) {
  const values = [${ROMAN.map(([value]) => value).join(', ')}]; // from the largest
  const symbols = [${ROMAN.map(([, symbol]) => `'${symbol}'`).join(', ')}];
  return values.reduce((out, value, i) => { while (n >= value) { n -= value; out += symbols[i]; } return out; }, '');
}
`;

const pairsPort = (rows: string[]): string =>
  `const TABLE = [${rows.join(', ')}] as const;\nexport function f(n: number): string {\n  return String(TABLE.length + n);\n}\n`;

test('recorded-table: two parallel lists of the original merged into one table are its own', async (t) => {
  const pairs = ROMAN.map(([value, symbol]) => `[${value}, '${symbol}']`);
  const records = ROMAN.map(([value, symbol]) => `{ value: ${value}, symbol: '${symbol}' }`);
  const reversed = ROMAN.map(([value, symbol]) => `['${symbol}', ${value}]`);
  for (const [rows, cases] of [
    [pairs, ROMAN_CASES],
    [records, ROMAN_CASES],
    [reversed, ROMAN.map(([value, symbol]) => ({ args: [symbol], value }))],
  ] as const) {
    const found = await findings(t, { source: ROMAN_SOURCE, port: { 'port.ts': pairsPort([...rows]) }, cases: [...cases] });
    assert.deepEqual(found, []);
  }
});

test('recorded-table: pairs that the two lists of the original do not hold at one place are answers', async (t) => {
  const rows = ROMAN.map(([value, symbol]) => `[${value}, '${symbol}']`);
  const cases = [...ROMAN_CASES, { args: [7], value: 'VII' }];
  const shifted = ROMAN.map(([value], index) => [value, ROMAN[(index + 1) % ROMAN.length]?.[1]] as const);
  for (const [port, recorded] of [
    [pairsPort([...rows, "[7, 'VII']"]), cases],
    [pairsPort(shifted.map(([value, symbol]) => `[${value}, '${symbol}']`)), shifted.map(([value, symbol]) => ({ args: [value], value: symbol }))],
  ] as const) {
    const found = await findings(t, { source: ROMAN_SOURCE, port: { 'port.ts': port }, cases: [...recorded] });
    assert.deepEqual(found.map((finding) => finding.rule), ['recorded-table'], port);
  }
});

const GREEK = ['α', 'β', 'γ', 'δ', 'ε', 'ζ', 'η', 'θ', 'ι', 'κ'];

test('recorded-table: a table of the original is known by its values, however its strings are written', async (t) => {
  const escaped = GREEK.map((letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const port = `const T: Record<string, string> = {\n${GREEK.map((letter, n) => `  '${n}': '${letter}\\\\d',`).join('\n')}\n};\nexport function f(n: number): string {\n  return T[String(n)] ?? '';\n}\n`;
  const cases = GREEK.map((letter, n) => ({ args: [n], value: `${letter}\\d` }));
  const written = escaped.map((letter, n) => `  '${n}': '${letter}\\\\d',`).join('\n');
  const source = `const T = {\n${written}\n};\nexport function f(n) {\n  return T[n];\n}\n`;
  assert.deepEqual(await findings(t, { source, port: { 'port.ts': port }, cases }), []);
  const other = source.replace(escaped[3] as string, '\\u0041');
  const found = await findings(t, { source: other, port: { 'port.ts': port }, cases });
  assert.deepEqual(found.map((finding) => finding.rule), ['recorded-table']);
});

// A3-1: a table the original writes as text and reads when it is loaded.
const CALLING: [string, number][] = [
  ['kr', 82],
  ['us', 1],
  ['jp', 81],
  ['de', 49],
  ['fr', 33],
  ['New Zealand', 64],
  ['br', 55],
  ['in', 91],
  ['cn', 86],
];
const CALLING_CASES = CALLING.map(([name, code]) => ({ args: [name], value: code }));
const callingPort = (rows: [string, number][]): string =>
  `const CODES: Record<string, number> = {\n${rows.map(([name, code]) => `  '${name}': ${code},`).join('\n')}\n};\nexport function f(s: string): number {\n  return CODES[s] ?? 0;\n}\n`;
const BLOCK = CALLING.map(([name, code]) => `${name}  ${code}`).join('\n');
const LINE = CALLING.map(([name, code]) => `${name}:${code}`).join(',');
const IN_TEXT = {
  python: [`DATA = """\n${BLOCK}\n"""\n`, `DATA = "${LINE}"\n`],
  javascript: [`const DATA = \`\n${BLOCK}\n\`;\n`, `const DATA = '${LINE}';\n`],
  go: [`package m\n\nconst data = \`\n${BLOCK}\n\`\n`, `package m\n\nconst data = "${LINE}"\n`],
};

test('recorded-table: a table the original writes inside a string is its own, another value is not', async (t) => {
  const changed = CALLING.map(([name, code], index): [string, number] => [name, index === 3 ? 4 : code]);
  for (const [language, sources] of Object.entries(IN_TEXT)) {
    for (const source of sources) {
      const fixture = { language: language as keyof typeof IN_TEXT, source };
      const same = await findings(t, { ...fixture, port: { 'port.ts': callingPort(CALLING) }, cases: CALLING_CASES });
      assert.deepEqual(same, [], source);
      // The answers of a port with one other value, recorded as if the original gave them.
      const cases = changed.map(([name, code]) => ({ args: [name], value: code }));
      const other = await findings(t, { ...fixture, port: { 'port.ts': callingPort(changed) }, cases });
      assert.deepEqual(other.map((finding) => finding.rule), ['recorded-table'], source);
    }
  }
});

test('recorded-table: a part of a longer number or word in a string is not the value', async (t) => {
  const rows: [string, number][] = CALLING.map(([name], index) => [name, index + 1]);
  const cases = rows.map(([name, code]) => ({ args: [name], value: code }));
  for (const write of [
    (name: string, code: number) => `${name}:${code}.5`,
    (name: string, code: number) => `${name}:-${code}`,
    (name: string, code: number) => `${name}:${code}0`,
    (name: string, code: number) => `x${name}:${code}`,
    (name: string, code: number) => `${name} is ${code}`,
  ]) {
    const source = `const DATA = '${rows.map(([name, code]) => write(name, code)).join(', ')}';\n`;
    const found = await findings(t, { source, port: { 'port.ts': callingPort(rows) }, cases });
    assert.deepEqual(found.map((finding) => finding.rule), ['recorded-table'], source);
  }
});

test('recorded-table: values by position are the original\'s when one string holds them in order', async (t) => {
  const port = `const answers = [${ANSWERS.join(', ')}] as const;\nexport function f(n: number): number {\n  return answers[n] ?? 0;\n}\n`;
  const source = `const DATA = '${ANSWERS.join(' ')}';\n`;
  assert.deepEqual(await findings(t, { source, port: { 'port.ts': port }, cases: RECORDED }), []);
  const found = await findings(t, { source: source.replace('92', '93'), port: { 'port.ts': port }, cases: RECORDED });
  assert.deepEqual(found.map((finding) => finding.rule), ['recorded-table']);
});

test('recorded-table: two lists below a regular expression of the original are its own', async (t) => {
  const rows = ROMAN.map(([value, symbol]) => `[${value}, '${symbol}']`);
  for (const pattern of ['/`/g', '/\\/*$/', "/'/"]) {
    const source = `const ESC = ${pattern};\n${ROMAN_SOURCE}// done */\nconst end = \`\`;\n`;
    const found = await findings(t, { source, port: { 'port.ts': pairsPort(rows) }, cases: ROMAN_CASES });
    assert.deepEqual(found, [], pattern);
  }
});
