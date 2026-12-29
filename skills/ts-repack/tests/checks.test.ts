// Source and type checks of references/engine.md sections 9.1 and 9.2.
// Every rule has an example it rejects and a similar one it accepts.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  checkTypes(options: { dir: string; dependencies: Dependency[] }): Diagnostic[];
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
  params?: Param[];
  returns?: object;
  cases?: { args: unknown[]; value: unknown }[];
  dependencies?: Dependency[];
}

/** Creates a JavaScript unit folder with its source in a temporary directory and returns the unit folder. */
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
    language: 'javascript',
    source: { root: '../source', files: ['m.js'] },
    targets: [
      {
        name: 'f',
        file: 'm.js',
        params: fixture.params ?? [{ name: 'n', type: INT }],
        returns: fixture.returns ?? INT,
      },
    ],
    decisions: fixture.dependencies ?? [],
  };
  const cases = (fixture.cases ?? []).map(({ args, value }, index) => ({
    id: `f-${String(index + 1).padStart(4, '0')}`,
    target: 'f',
    args,
    origin: 'user',
    expect: { ok: true, value },
  }));
  write('source/m.js', fixture.source ?? 'export function f(n) {\n  return n;\n}\n');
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
  await accepts(t, "export function f(): unknown {\n  return [import('node:path'), process.argv, 'eval(fetch)'];\n}\n");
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
