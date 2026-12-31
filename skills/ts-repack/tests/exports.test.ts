// Functions that an original exports through an object it holds or puts properties on
// (references/engine.md sections 7.1 and 10).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fixture, tempDir, write } from './gate-helpers.ts';
import { WIDE, INT, lines, fn, gated, enable, disable, editPort, call, cli } from './connect-helpers.ts';
import { recorder } from '../src/lang/javascript.ts';
import { loadUnit } from '../src/unit.ts';

const ADD = 'function add(x) {\n  return x + 1;\n}';
const PORT = lines('export function add(x: number): number {', '  return x + 1;', '}');

const FORMS: { file: string; source: string; get: string }[] = [
  { file: 'm.cjs', source: `${ADD}\nconst api = { add };\nmodule.exports = api;\n`, get: 'm.default.add' },
  { file: 'm.cjs', source: `${ADD}\nvar api = {};\napi.add = add;\nmodule.exports = api;\n`, get: 'm.default.add' },
  { file: 'm.cjs', source: `${ADD}\nmodule.exports = Object.freeze({ add });\n`, get: 'm.default.add' },
  { file: 'm.cjs', source: `${ADD}\nObject.assign(exports, { add });\n`, get: 'm.default.add' },
  { file: 'm.cjs', source: 'const api = { add(x) { return x + 1; } };\nmodule.exports = api;\n', get: 'm.default.add' },
  { file: 'm.cjs', source: 'Object.assign(module.exports, { add: function (x) { return x + 1; } });\n', get: 'm.default.add' },
  { file: 'm.mjs', source: `${ADD}\nexport default { add };\n`, get: 'm.default.add' },
  { file: 'm.mjs', source: `${ADD}\nconst api = { add };\nexport default api;\n`, get: 'm.default.add' },
  { file: 'm.mjs', source: `${ADD}\nconst api = { add };\nexport { api as default };\n`, get: 'm.default.add' },
  { file: 'm.mjs', source: `${ADD}\nexport default function main() {}\nmain.add = add;\n`, get: 'm.default.add' },
];

test('a function exported through an object is found, and connected where callers reach it', (t) => {
  for (const { file, source, get } of FORMS) {
    // An object that was filled before the block of an inline function is not replaced there.
    const inline = !source.startsWith('function') && source.startsWith('const api');
    const unit = gated(t, {
      language: 'javascript',
      sources: { [file]: source },
      files: [file],
      targets: [fn(file, 'add', [['x', INT]], WIDE)],
      port: PORT,
    });
    if (inline) {
      const refused = cli(['enable', unit.dir, '--file', file]);
      assert.equal(refused.status, 2, `${refused.stdout}${refused.stderr}`);
      assert.match(`${refused.stdout}${refused.stderr}`, /declare it as a function/);
      continue;
    }
    enable(unit, file);
    editPort(unit, 'return x + 1;', 'return x * 100;');
    const caller = lines(`const m = await import(\`\${process.argv[2]}/${file}\`);`, `console.log(JSON.stringify((${get})(5)));`);
    assert.equal(call(unit, 'c.mjs', caller), 500, source);
    disable(unit, file);
    assert.equal(readFileSync(join(unit.root, file), 'utf8'), source);
  }
});

test('a function written inline in a frozen object is not connected', (t) => {
  const unit = gated(t, {
    language: 'javascript',
    sources: { 'm.cjs': 'module.exports = Object.freeze({ add: (x) => x + 1 });\n' },
    files: ['m.cjs'],
    targets: [fn('m.cjs', 'add', [['x', INT]], WIDE)],
    port: PORT,
  });
  const refused = cli(['enable', unit.dir, '--file', 'm.cjs']);
  assert.equal(refused.status, 2, `${refused.stdout}${refused.stderr}`);
  assert.match(`${refused.stdout}${refused.stderr}`, /declare it as a function/);
});

async function analyzed(t: TestContext, files: Record<string, string>) {
  const root = tempDir(t);
  for (const [file, text] of Object.entries(files)) {
    write(join(root, file), text);
  }
  return recorder.analyze(root, Object.keys(files));
}

test('an object that is changed where reading does not follow it exports nothing', async (t) => {
  const changes = [
    'function swap() {\n  api.add = (x) => x;\n}\nswap();',
    'decorate(api);\nfunction decorate(held) {\n  held.add = (x) => x;\n}',
    "api['a' + 'dd'] = (x) => x;",
    'const other = api;\nother.add = (x) => x;',
  ];
  for (const change of changes) {
    const found = await analyzed(t, { 'm.cjs': `${ADD}\nconst api = { add };\n${change}\nmodule.exports = api;\n` });
    const add = found.find((entry) => entry.name === 'add' && entry.line === 1);
    assert.equal(add?.unsupported, 'not exported, so it cannot be called', change);
  }
});

/** What running `f` of `c.cjs` over a sibling gives: the recorder runs it only when reading finds no effect. */
async function ran(t: TestContext, sibling: string, use: string) {
  const { unit, source } = fixture(t, {
    language: 'javascript',
    source: { 'c.cjs': `${use}\nmodule.exports = { f };\n`, 'b.cjs': sibling },
    targets: { f: { params: [['x', INT]], returns: WIDE } },
    port: 'export function f(x: number): number {\n  return x;\n}\n',
  });
  return recorder.run({
    unit: loadUnit(unit),
    unitDir: unit,
    sourceRoot: source,
    calls: [{ id: '0', target: 'f', args: [3] }],
    hashSeed: 1,
    coverage: false,
    timeoutMs: 5000,
    memoryMb: 1024,
  });
}

const HELD = [
  'function util() {}\nmodule.exports = util;\nutil.double = function (x) {\n  return x * 2;\n};\n',
  'const api = { double };\nfunction double(x) {\n  return x * 2;\n}\nmodule.exports = api;\n',
  'const util = {};\nObject.assign(util, {\n  double(x) {\n    return x * 2;\n  },\n});\nmodule.exports = util;\n',
];
const USES = [
  "const u = require('./b.cjs');\nfunction f(x) {\n  return u.double(x);\n}",
  "const { double } = require('./b.cjs');\nfunction f(x) {\n  return double(x);\n}",
];

test('a sibling member put on what the file exports is followed and run', async (t) => {
  for (const sibling of HELD) {
    for (const use of USES) {
      const result = await ran(t, sibling, use);
      assert.deepEqual(result.effects, [], `${sibling}${use}`);
      assert.deepEqual(result.results[0]?.observation.value, 6, `${sibling}${use}`);
    }
  }
});

test('a member that is followed is judged: what it changes or reaches outside is still refused', async (t) => {
  const writes = "const fs = require('node:fs');\nfunction util() {}\nutil.double = function (x) {\n  fs.writeFileSync('out', 'x');\n  return x;\n};\nmodule.exports = util;\n";
  const counts = 'let count = 0;\nconst api = {};\napi.double = function (x) {\n  count += 1;\n  return x + count;\n};\nmodule.exports = api;\n';
  for (const [sibling, kind] of [[writes, 'fs'], [counts, 'module-state']] as const) {
    const result = await ran(t, sibling, USES[0] as string);
    assert.ok(result.effects.some((effect) => effect.kind === kind), `${sibling}: ${JSON.stringify(result.effects)}`);
    assert.equal(result.executed, false);
  }
});

// C3-3: only a member that a caller can reach is found.
test('a member of a default export is found only where a caller reaches it', async (t) => {
  const forms: [string, boolean][] = [
    [`export { api as default };\nconst api = { add };\n`, true],
    [`const api = Object.freeze({ add });\nexport { api as default };\n`, true],
    [`export default function main() {}\nmain.add = add;\n`, true],
    // The object is not the default export, so no lookup goes through it.
    [`const api = { add };\nexport { api };\n`, false],
    [`export function main() {}\nmain.add = add;\n`, false],
    // Changed where reading does not follow it.
    [`const api = { add };\nfunction swap() {\n  api.add = (x) => x;\n}\nswap();\nexport { api as default };\n`, false],
    [`export default function main() {}\nmain.add = add;\ndecorate(main);\nfunction decorate(held) {\n  held.add = (x) => x;\n}\n`, false],
  ];
  for (const [text, reached] of forms) {
    const found = await analyzed(t, { 'm.mjs': `${ADD}\n${text}` });
    const add = found.find((entry) => entry.name === 'add' && entry.line === 1);
    assert.equal(add?.unsupported, reached ? null : 'not exported, so it cannot be called', text);
  }
});
