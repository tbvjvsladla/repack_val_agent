// enable and disable for a JavaScript original: references/engine.md sections 10 and 12. Every unit passes the real record and gate commands.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { wrap } from "../src/connect/wrap.ts";
import { ownProperties } from "../src/worker/own.ts";
import type { TypeDecl } from "../src/schema.ts";
import { INT, WIDE, lines, fn, write, gated, enable, disable, editPort, call, pyCaller, JS_MATH, JS_MATH_PORT, jsUnit, PY_MATH, pyUnit, JS_CALLER, TRIPLE, ONE_PORT, failing, cli, gate, refused } from "./connect-helpers.ts";

test("JavaScript: unchanged callers run the port, including calls inside the source file", (t) => {
  const unit = jsUnit(t);
  enable(unit, "m.mjs");
  assert.deepEqual(call(unit, "c.mjs", JS_CALLER), [10, 20]);
  // Only quad is called from outside in the second value: it reaches the changed twice through the source file.
  editPort(unit, "return x * 2;", "return x * 3;");
  assert.deepEqual(call(unit, "c.mjs", JS_CALLER), [15, 45]);
  editPort(unit, "return twice(twice(x));", "return x + 1;");
  assert.deepEqual(call(unit, "c.mjs", JS_CALLER), [15, 6]);
});

test("JavaScript: a CommonJS module's importers and internal calls run the port", (t) => {
  const unit = gated(t, {
    language: "javascript",
    sources: {
      "m.cjs": lines(
        "function twice(x) {",
        "  return x * 2;",
        "}",
        "function quad(x) {",
        "  return twice(twice(x));",
        "}",
        "module.exports = { twice, quad };",
      ),
    },
    files: ["m.cjs"],
    targets: [fn("m.cjs", "twice", [["x", INT]], WIDE), fn("m.cjs", "quad", [["x", INT]], WIDE)],
    port: JS_MATH_PORT,
  });
  const caller = lines(
    "const m = require(`${process.argv[2]}/m.cjs`);",
    "console.log(JSON.stringify([m.twice(5), m.quad(5)]));",
  );
  enable(unit, "m.cjs");
  editPort(unit, "return x * 2;", "return x * 3;");
  editPort(unit, "return twice(twice(x));", "return twice(x) + 1;");
  assert.deepEqual(call(unit, "c.cjs", caller), [15, 16]);
});

test("top-level code that uses a target runs the port", (t) => {
  const direct = jsUnit(t, `${JS_MATH}\nexport const initial = twice(2);\n`);
  enable(direct, "m.mjs");
  editPort(direct, "return x * 2;", "return x * 3;");
  const initial = lines("const m = await import(`${process.argv[2]}/m.mjs`);", "console.log(JSON.stringify(m.initial));");
  assert.equal(call(direct, "c.mjs", initial), 6);
  for (const [tail, expected] of [
    ['if __name__ == "__main__":\n    print(quad(2))\n', "18"],
    ["def boot():\n    return twice(2)\n\n\nprint(boot())\n", "6"],
  ] as const) {
    const unit = pyUnit(t, `${PY_MATH}\n\n${tail}`);
    enable(unit, "m.py");
    editPort(unit, "return x * 2;", "return x * 3;");
    const run = spawnSync("python3", ["-B", join(unit.root, "m.py")], { encoding: "utf8", timeout: 60_000 });
    assert.equal(run.stdout.trim(), expected, run.stderr);
  }
});

test("JavaScript: every way of exporting that can change runs the port", (t) => {
  const port = lines("export function twice(x: number): number {", "  return x * 2;", "}");
  const body = "function twice(x) {\n  return x * 2;\n}";
  const variants = [
    { file: "m.mjs", source: `${body}\nexport { twice as double };\n`, name: "double", get: "m.double" },
    { file: "m.mjs", source: `${body}\nexport { twice as default };\n`, name: "default", get: "m.default" },
    { file: "m.mjs", source: "export default function twice(x) {\n  return x * 2;\n}\n", name: "twice", get: "m.default" },
    { file: "m.mjs", source: "export let twice = (x) => x * 2;\n", name: "twice", get: "m.twice" },
    { file: "m.mjs", source: `#!/usr/bin/env node\nexport ${body}\n//# sourceMappingURL=m.mjs.map`, name: "twice", get: "m.twice" },
    { file: "m.cjs", source: `${body}\nexports.twice = twice;\nexports.double = twice;\n`, name: "twice", get: "m.double" },
    { file: "m.cjs", source: `${body}\nmodule.exports = twice`, name: "twice", get: "m.default" },
    { file: "m.cjs", source: "exports.twice = function (x) {\n  return x * 2;\n};\n", name: "twice", get: "m.twice" },
  ];
  for (const variant of variants) {
    const unit = gated(t, {
      language: "javascript",
      sources: { [variant.file]: variant.source },
      files: [variant.file],
      targets: [fn(variant.file, variant.name, [["x", INT]], WIDE)],
      port: port.replace("function twice", variant.name === "default" ? "default function" : `function ${variant.name}`),
    });
    const caller = lines(
      `const m = await import(\`\${process.argv[2]}/${variant.file}\`);`,
      `console.log(JSON.stringify((${variant.get})(5)));`,
    );
    enable(unit, variant.file);
    editPort(unit, "return x * 2;", "return x * 3;");
    assert.equal(call(unit, "c.mjs", caller), 15, variant.source);
    disable(unit, variant.file);
    assert.equal(readFileSync(join(unit.root, variant.file), "utf8"), variant.source);
  }
});

test("JavaScript: a connected file needs only the unit folder, not the skill folder", (t) => {
  const commonJs = gated(t, {
    language: "javascript",
    sources: { "m.cjs": lines("function twice(x) {", "  return x * 2;", "}", "module.exports = { twice };") },
    files: ["m.cjs"],
    targets: [fn("m.cjs", "twice", [["x", INT]], WIDE)],
    port: ONE_PORT,
  });
  const variants = [
    { unit: jsUnit(t), file: "m.mjs", load: "await import" },
    { unit: commonJs, file: "m.cjs", load: "require" },
  ];
  for (const { unit, file, load } of variants) {
    enable(unit, file);
    const copy = mkdtempSync(join(tmpdir(), "ts-repack-copied-"));
    t.after(() => rmSync(copy, { recursive: true, force: true }));
    cpSync(unit.root, join(copy, "source"), { recursive: true });
    cpSync(unit.dir, join(copy, "out", "u"), { recursive: true });
    rmSync(unit.base, { recursive: true });

    const block = readFileSync(join(copy, "source", file), "utf8");
    const specifiers = [...block.matchAll(/(?:from |require\()"([^"]+)"/g)].map((found) => found[1]);
    assert.deepEqual(specifiers, ["../out/u/src/port.ts", "../out/u/connect.ts"]);
    assert.match(readFileSync(join(copy, "out", "u", "connect.ts"), "utf8"), /^\/\/ Written by ts-repack enable\b/);

    editPort({ base: copy, root: join(copy, "source"), dir: join(copy, "out", "u") }, ...TRIPLE);
    const caller = join(copy, `caller${file.slice(1)}`);
    write(caller, lines(`const m = ${load}("./source/${file}");`, "console.log(JSON.stringify(m.twice(5)));"));
    // The caller may read the copy only, so a file of the skill folder cannot be loaded.
    const result = spawnSync(process.execPath, ["--no-warnings", "--permission", `--allow-fs-read=${copy}`, caller], {
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, `caller: ${result.stdout}${result.stderr}`);
    assert.equal(result.stdout.trim(), "15");
  }
});

test("a value taken at the top level is the port", (t) => {
  const js = jsUnit(
    t,
    `${JS_MATH}\n${lines(
      "export default twice;",
      "export const alias = twice;",
      "export const table = [1, 2].map(twice);",
      "const runner = { run: () => twice(1) };",
      "export const first = runner.run();",
    )}`,
  );
  const py = pyUnit(
    t,
    `${PY_MATH}\n\n${lines("ALIAS = twice", "def apply(f=twice):", "    return f(1)", "TABLE = list(map(quad, [1]))")}`,
  );
  const jsCaller = lines(
    "const m = await import(`${process.argv[2]}/m.mjs`);",
    "console.log(JSON.stringify([m.default(5), m.alias(5), m.table, m.first]));",
  );
  const pyValues = pyCaller("m", "print(json.dumps([m.ALIAS(5), m.apply(), m.TABLE]))");
  enable(js, "m.mjs");
  enable(py, "m.py");
  assert.deepEqual(call(js, "c.mjs", jsCaller), [10, 10, [2, 4], 2]);
  assert.deepEqual(call(py, "c.py", pyValues), [10, 2, [4]]);
  editPort(js, ...TRIPLE);
  editPort(py, ...TRIPLE);
  assert.deepEqual(call(js, "c.mjs", jsCaller), [15, 15, [3, 6], 3]);
  assert.deepEqual(call(py, "c.py", pyValues), [15, 3, [9]]);
});

test("JavaScript: wherever the file uses a function from, it is the port", (t) => {
  const source = lines(
    "#!/usr/bin/env node",
    '"use strict";',
    "export const table = [1, 2].map((x) => twice(x));",
    "const registry = { twice };",
    "class Kept {",
    "  static value = twice(5);",
    "  method(x) {",
    "    return twice(x);",
    "  }",
    "}",
    "export const byDefaultArgument = ((f = twice) => f(5))();",
    "export { registry, Kept };",
    "export function twice(x) {",
    "  return x * 2;",
    "}",
    "export default twice;",
    "export let later = (x) => x * 2;",
    "export const afterLater = later(4);",
  );
  const unit = gated(t, {
    language: "javascript",
    sources: { "m.mjs": source },
    files: ["m.mjs"],
    targets: [fn("m.mjs", "twice", [["x", INT]], WIDE), fn("m.mjs", "later", [["x", INT]], WIDE)],
    port: lines(
      "export function twice(x: number): number {",
      "  return x * 2;",
      "}",
      "export function later(x: number): number {",
      "  return x * 2;",
      "}",
    ),
  });
  enable(unit, "m.mjs");
  editPort(unit, ...TRIPLE);
  editPort(unit, ...TRIPLE);
  const caller = lines(
    "const m = await import(`${process.argv[2]}/m.mjs`);",
    "console.log(JSON.stringify([m.table, m.registry.twice(5), m.Kept.value, new m.Kept().method(5),",
    "  m.byDefaultArgument, m.default(5), m.later(5), m.afterLater, m.twice.name, m.twice.length, m.later.name]));",
  );
  assert.deepEqual(call(unit, "c.mjs", caller), [[3, 6], 15, 15, 15, 15, 15, 15, 12, "twice", 1, "later"]);
});

test("JavaScript: CommonJS keeps what the file adds to its exports, and a top-level return does no harm", (t) => {
  const unit = gated(t, {
    language: "javascript",
    sources: {
      "a.cjs": lines(
        "'use strict';",
        "module.exports = twice;",
        "module.exports.twice = twice;",
        "module.exports.label = (x) => 'n=' + x;",
        "module.exports.VERSION = '1.0';",
        "module.exports.initial = twice(5);",
        "if (process.env.NEVER_SET !== 'x') return;",
        "function twice(x) {",
        "  return x * 2;",
        "}",
      ),
      "b.cjs": lines(
        "exports.half = function (x) {",
        "  return x * 2;",
        "};",
        "exports.VERSION = 2;",
        "exports.used = exports.half(5);",
      ),
      "c.cjs": lines(
        "module.exports = {",
        "  third(x) {",
        "    return x * 2;",
        "  },",
        "};",
        "module.exports.used = module.exports.third(5);",
      ),
    },
    files: ["a.cjs", "b.cjs", "c.cjs"],
    targets: [
      fn("a.cjs", "twice", [["x", INT]], WIDE),
      fn("b.cjs", "half", [["x", INT]], WIDE),
      fn("c.cjs", "third", [["x", INT]], WIDE),
    ],
    port: ["twice", "half", "third"].map((name) => ONE_PORT.replace("twice", name)).join(""),
  });
  for (const file of ["a.cjs", "b.cjs", "c.cjs"]) {
    enable(unit, file);
  }
  for (let count = 0; count < 3; count += 1) {
    editPort(unit, ...TRIPLE);
  }
  const caller = lines(
    "const [a, b, c] = ['a', 'b', 'c'].map((name) => require(`${process.argv[2]}/${name}.cjs`));",
    "console.log(JSON.stringify([a(5), a.twice(5), a.label(5), a.VERSION, a.initial, b.half(5), b.VERSION, b.used,",
    "  c.third(5), c.used, a.name, b.half.name, c.third.name]));",
  );
  assert.deepEqual(call(unit, "c.cjs", caller), [15, 15, "n=5", "1.0", 15, 15, 2, 15, 15, 15, "twice", "", "third"]);
});

test("JavaScript: an error is an instance of the class the original throws", (t) => {
  const unit = gated(t, {
    language: "javascript",
    sources: {
      "errors.mjs": lines("export class TooBig extends Error {", "  name = 'TooBig';", "}"),
      "m.mjs": lines(
        "import { TooBig as Big } from './errors.mjs';",
        "export class Negative extends Error {",
        "  constructor(message) {",
        "    super(message);",
        "    this.name = 'Negative';",
        "  }",
        "}",
        "export function check(x) {",
        "  if (x < 0) throw new Negative('negative');",
        "  if (x > 100) throw new Big('big');",
        "  if (x === 7) throw new RangeError('seven');",
        "  return x;",
        "}",
        "export async function later(x) {",
        "  if (x < 0) throw new Negative('later');",
        "  return x;",
        "}",
      ),
    },
    files: ["m.mjs", "errors.mjs"],
    targets: [fn("m.mjs", "check", [["x", INT]], INT), fn("m.mjs", "later", [["x", INT]], INT)],
    port: lines(
      "function failure(name: string, message: string): Error {",
      "  const error = new Error(message);",
      "  error.name = name;",
      "  return error;",
      "}",
      "export function check(x: number): number {",
      '  if (x < 0) throw failure("Negative", "negative");',
      '  if (x > 100) throw failure("TooBig", "big");',
      '  if (x === 7) throw new RangeError("seven");',
      "  return x;",
      "}",
      "export async function later(x: number): Promise<number> {",
      '  if (x < 0) throw failure("Negative", "later");',
      "  return x;",
      "}",
    ),
  });
  const caller = lines(
    "const m = await import(`${process.argv[2]}/m.mjs`);",
    "const e = await import(`${process.argv[2]}/errors.mjs`);",
    "const seen = (error) => [error instanceof m.Negative, error instanceof e.TooBig, error instanceof RangeError, error.name, error.message];",
    "const out = [];",
    "for (const x of [-1, 101, 7]) {",
    "  try { m.check(x); } catch (error) { out.push(seen(error)); }",
    "}",
    "await m.later(-1).catch((error) => out.push(seen(error)));",
    "console.log(JSON.stringify(out));",
  );
  const expected = [
    [true, false, false, "Negative", "negative"],
    [false, true, false, "TooBig", "big"],
    [false, false, true, "RangeError", "seven"],
    [true, false, false, "Negative", "later"],
  ];
  assert.deepEqual(call(unit, "c.mjs", caller), expected);
  enable(unit, "m.mjs");
  assert.deepEqual(call(unit, "c.mjs", caller), expected);
  editPort(unit, '"negative")', '"from the port")');
  assert.deepEqual((call(unit, "c.mjs", caller) as unknown[][])[0], [true, false, false, "Negative", "from the port"]);
});

test("JavaScript: a .js file is a module by the nearest package.json", (t) => {
  for (const [manifest, source] of [
    ['{"type":"module"}', "export function twice(x) {\n  return x * 2;\n}\n"],
    ['{"type":"commonjs"}', "function twice(x) {\n  return x * 2;\n}\nmodule.exports = { twice };\n"],
  ] as const) {
    const unit = gated(t, {
      language: "javascript",
      sources: { "m.js": source, "package.json": manifest },
      files: ["m.js"],
      targets: [fn("m.js", "twice", [["x", INT]], WIDE)],
      port: ONE_PORT,
    });
    enable(unit, "m.js");
    editPort(unit, ...TRIPLE);
    const caller = lines("const m = await import(`${process.argv[2]}/m.js`);", "console.log(JSON.stringify((m.twice ?? m.default.twice)(5)));");
    assert.equal(call(unit, "c.mjs", caller), 15);
  }
});

test("JavaScript: a total that leaves the declared range in place reaches the caller", (t) => {
  const total: TypeDecl = { kind: "record", fields: [{ name: "total", type: INT }] };
  const grown = gated(t, {
    language: "javascript",
    sources: { "package.json": '{"type":"module"}\n', "m.js": lines("export function add(cart, price) {", "  cart.total += price;", "  return price;", "}") },
    files: ["m.js"],
    targets: [fn("m.js", "add", [["cart", total], ["price", INT]], INT)],
    port: lines("export function add(cart: { total: number }, price: number): number {", "  cart.total += price;", "  return price;", "}"),
  });
  enable(grown, "m.js");
  const caller = lines(
    'import { pathToFileURL } from "node:url";',
    'const m = await import(pathToFileURL(`${process.argv[2]}/m.js`).href);',
    "const cart = { total: 900 };",
    "console.log(JSON.stringify([m.add(cart, 900), cart.total]));",
  );
  assert.deepEqual(call(grown, "cart.mjs", caller), [900, 1800]);
});

test("JavaScript: an error class that keeps its stack is connected", (t) => {
  const unit = gated(t, {
    language: "javascript",
    sources: {
      "package.json": '{"type":"module"}\n',
      "m.js": lines(
        "export class Coded extends Error {",
        "  constructor(message) {",
        "    super(message);",
        "    this.name = 'Coded';",
        "    if (Error.captureStackTrace) {",
        "      Error.captureStackTrace(this, Coded);",
        "    }",
        "    Object.setPrototypeOf(this, new.target.prototype);",
        "  }",
        "}",
        "export function check(x) {",
        "  if (x < 0) throw new Coded('negative');",
        "  return x;",
        "}",
      ),
    },
    files: ["m.js"],
    targets: [fn("m.js", "check", [["x", INT]], INT)],
    port: failing("Coded"),
    decisions: [{ kind: "coverage-exclude", target: "check", file: "m.js", lines: [5], reason: "Node has captureStackTrace" }],
  });
  enable(unit, "m.js");
  const caller = lines(
    "const m = await import(`${process.argv[2]}/m.js`);",
    "try { m.check(-1); } catch (error) { console.log(JSON.stringify([error instanceof m.Coded, error.name, error.message])); }",
  );
  assert.deepEqual(call(unit, "c.mjs", caller), [true, "Coded", "negative"]);
});

test("JavaScript: what stands for an async function is an async function", async () => {
  const original = async function check(x: unknown): Promise<unknown> {
    return x;
  };
  class Coded extends Error {}
  const coded = (): Error => Object.assign(new Error("negative"), { name: "Coded" });
  // A port that is not declared async and still answers with promises, or throws on the way.
  const port = function check(x: unknown): unknown {
    if (x === -1) return Promise.reject(coded());
    if (x === -2) throw coded();
    return Promise.resolve((x as number) * 2);
  };
  for (const classes of [undefined, () => ({ Coded })]) {
    const connected = wrap(original as (...args: unknown[]) => unknown, port as (...args: unknown[]) => unknown, classes);
    assert.equal(connected.constructor.name, "AsyncFunction");
    assert.equal(await connected(4), 8);
    for (const input of [-1, -2]) {
      await assert.rejects(connected(input) as Promise<unknown>, (error: Error) => error instanceof (classes === undefined ? Error : Coded) && error.message === "negative");
    }
  }
  // Nothing is put around a port that already looks like the original.
  const same = async function check(x: unknown): Promise<unknown> {
    return x;
  };
  assert.equal(wrap(original as (...args: unknown[]) => unknown, same as (...args: unknown[]) => unknown), same);
  // A function that was not async does not become one.
  const plain = (x: unknown): unknown => x;
  assert.equal(wrap(plain as (...args: unknown[]) => unknown, port as (...args: unknown[]) => unknown).constructor.name, "Function");
});

test("JavaScript: the class that was thrown is given back, however it was thrown", (t) => {
  const unit = gated(t, {
    language: "javascript",
    sources: {
      "m.mjs": lines(
        "export class Bad extends Error {",
        "  static of(message) {",
        "    return new Bad(message);",
        "  }",
        "}",
        "const make = (message) => new Bad(message);",
        "export function check(x) {",
        "  if (x === -1) {",
        "    const error = new Bad('held');",
        "    throw error;",
        "  }",
        "  if (x === -2) throw make('made');",
        "  if (x === -3) throw Bad.of('static');",
        "  if (x < -3) throw x % 2 ? new Bad('odd') : new Bad('even');",
        "  return x;",
        "}",
        "export function later(x) {",
        "  if (x < 0) return Promise.reject(new Bad('later'));",
        "  return Promise.resolve(x);",
        "}",
        "export function range(x) {",
        "  if (x < 0) throw new RangeError('low');",
        "  return x;",
        "}",
      ),
    },
    files: ["m.mjs"],
    targets: [
      fn("m.mjs", "check", [["x", INT]], INT),
      fn("m.mjs", "later", [["x", INT]], INT),
      fn("m.mjs", "range", [["x", INT]], INT),
    ],
    port: lines(
      "export function check(x: number): number {",
      "  if (x === -1) throw new Error('held');",
      "  if (x === -2) throw new Error('made');",
      "  if (x === -3) throw new Error('static');",
      "  if (x < -3) throw new Error(x % 2 ? 'odd' : 'even');",
      "  return x;",
      "}",
      "export function later(x: number): Promise<number> {",
      "  if (x < 0) return Promise.reject(new Error('later'));",
      "  return Promise.resolve(x);",
      "}",
      // A subclass that carries the name of its parent: the caller asks for the parent itself.
      "class Low extends RangeError {}",
      "export function range(x: number): number {",
      "  if (x < 0) throw new Low('low');",
      "  return x;",
      "}",
    ),
  });
  const caller = lines(
    "const m = await import(`${process.argv[2]}/m.mjs`);",
    "const out = [];",
    "const seen = (cls) => (error) => out.push([error instanceof cls, error.constructor === cls, error.name, error.message]);",
    "for (const x of [-1, -2, -3, -4, -5]) {",
    "  try { m.check(x); } catch (error) { seen(m.Bad)(error); }",
    "}",
    "await m.later(-1).catch(seen(m.Bad));",
    "try { m.range(-1); } catch (error) { seen(RangeError)(error); }",
    "console.log(JSON.stringify(out));",
  );
  const expected = call(unit, "c.mjs", caller) as unknown[][];
  assert.deepEqual(expected.map((row) => row.slice(0, 2)), expected.map(() => [true, true]));
  enable(unit, "m.mjs");
  assert.deepEqual(call(unit, "c.mjs", caller), expected);
});

test("JavaScript: a record without the classes is still judged and disconnected, and enable asks for a new one", (t) => {
  const unit = gated(t, {
    language: "javascript",
    sources: { "m.mjs": lines("export function check(x) {", "  if (x < 0) throw new RangeError('low');", "  return x;", "}") },
    files: ["m.mjs"],
    targets: [fn("m.mjs", "check", [["x", INT]], INT)],
    port: lines("export function check(x: number): number {", "  if (x < 0) throw new RangeError('low');", "  return x;", "}"),
  });
  enable(unit, "m.mjs");
  const path = join(unit.dir, "cases.jsonl");
  const stripped = readFileSync(path, "utf8").replaceAll(/,"class":\{[^}]*\}/g, "");
  assert.notEqual(stripped, readFileSync(path, "utf8"));
  writeFileSync(path, stripped);
  assert.equal(cli(["drift", unit.dir]).status, 0);
  disable(unit, "m.mjs");
  gate(unit.dir);
  assert.match(refused(unit, "enable", "m.mjs"), /record/);
});

const CHECK = (...body: string[]): string => lines("export function check(x) {", ...body, "  return x;", "}");
const CHECK_PORT = (...body: string[]): string => lines("export function check(x: number): number {", ...body, "  return x;", "}");
const checkSpec = (source: string, port: string) => ({
  language: "javascript" as const,
  sources: { "m.mjs": source },
  files: ["m.mjs"],
  targets: [fn("m.mjs", "check", [["x", INT]], INT)],
  port,
});
const OWN_CALLER = lines(
  "const m = await import(`${process.argv[2]}/m.mjs`);",
  "try { m.check(-1); } catch (e) {",
  "  console.log(JSON.stringify([e.message, e.code, e.status, e.hint, Object.keys(e), Object.getOwnPropertyNames(e).sort()]));",
  "}",
);
const CODED = CHECK(
  "  if (x < 0) {",
  "    const e = new Error('bad');",
  "    e.code = 'E_BAD';",
  "    e.status = 404;",
  "    Object.defineProperty(e, 'hint', { value: ['a', { b: 1 }] });",
  "    throw e;",
  "  }",
);

test("JavaScript: the properties of a thrown error are compared, and the port's stay after enable", (t) => {
  const unit = gated(t, checkSpec(CODED, CHECK_PORT(
    "  if (x < 0) {",
    "    const e = new Error('bad') as Error & { code?: string; status?: number };",
    "    e.code = 'E_BAD';",
    "    e.status = 404;",
    "    Object.defineProperty(e, 'hint', { value: ['a', { b: 1 }] });",
    "    throw e;",
    "  }",
  )));
  const expected = call(unit, "own.mjs", OWN_CALLER);
  enable(unit, "m.mjs");
  assert.deepEqual(call(unit, "own.mjs", OWN_CALLER), expected);
  disable(unit, "m.mjs");
  for (const [from, to] of [
    ["e.status = 404;", ""],
    ["e.status = 404;", "e.status = 500;"],
    ["value: ['a', { b: 1 }]", "value: ['a', { b: 1 }], enumerable: true"],
    ["e.status = 404;", "e.status = 404; Object.assign(e, { extra: 1 });"],
  ] as const) {
    const port = join(unit.dir, "src", "port.ts");
    const kept = readFileSync(port, "utf8");
    editPort(unit, from, to);
    const result = cli(["gate", unit.dir, "--seed", "2"]);
    assert.equal(result.status, 1, `${to}: ${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /error\.own/, to);
    writeFileSync(port, kept);
  }
});

test("JavaScript: enable refuses a property of an error that cannot be written down, without calling a getter", (t) => {
  const source = CHECK(
    "  if (x < 0) {",
    "    const e = new Error('bad');",
    "    e.helper = Math.max;",
    "    Object.defineProperty(e, 'lazy', { get: Math.random });",
    "    e[Symbol.for('mark')] = 1;",
    "    throw e;",
    "  }",
  );
  const unit = gated(t, checkSpec(source, CHECK_PORT("  if (x < 0) throw new Error('bad');")));
  const said = cli(["gate", unit.dir, "--seed", "2"]).stdout;
  assert.match(said, /helper, lazy, Symbol\(mark\)/);
  assert.match(refused(unit, "enable", "m.mjs"), /helper, lazy, Symbol\(mark\)/);
});

test("JavaScript: the properties of an error are read from their descriptors", () => {
  const thrown = new Error("bad");
  const getter = (): never => assert.fail("a getter was called");
  Object.defineProperty(thrown, "lazy", { get: getter, enumerable: true });
  const inside = Object.defineProperty({}, "deep", { get: getter, enumerable: true });
  Object.assign(thrown, { nested: [inside], plain: { a: [1] } });
  assert.deepEqual(ownProperties(thrown, (value) => JSON.stringify(value)), [
    { name: "lazy", opaque: true },
    { name: "nested", opaque: true },
    { name: "plain", value: '{"a":[1]}' },
  ]);
});

test("JavaScript: a property that is too deep or too wide to write down is opaque, and only enable refuses it", { timeout: 120_000 }, (t) => {
  let deep: object = {};
  for (let level = 0; level < 3000; level++) {
    deep = { prev: deep };
  }
  // The same object twice on each of 40 levels: 2 to the 40 entries when written out.
  let wide: unknown = 1;
  for (let level = 0; level < 40; level++) {
    wide = [wide, wide];
  }
  const twice = [1];
  const thrown = Object.assign(new Error("bad"), { deep, wide, twice: [twice, twice] });
  assert.deepEqual(ownProperties(thrown, (value) => JSON.stringify(value)), [
    { name: "deep", opaque: true },
    { name: "wide", opaque: true },
    { name: "twice", value: "[[1],[1]]" },
  ]);
  const source = CHECK(
    "  if (x < 0) {",
    "    let token = {};",
    "    for (let i = 0; i < 3000; i++) token = { prev: token };",
    "    throw Object.assign(new Error('bad'), { token });",
    "  }",
  );
  const unit = gated(t, checkSpec(source, CHECK_PORT("  if (x < 0) throw new Error('bad');")));
  assert.match(cli(["gate", unit.dir, "--seed", "2"]).stdout, /\btoken\b/);
  assert.match(refused(unit, "enable", "m.mjs"), /\btoken\b/);
});

test("JavaScript: a plain error and a class of the original connect", (t) => {
  const source = lines("export class Own extends Error {}", "Own.prototype.name = 'Own';", CHECK(
    "  if (x < -5) throw new Own('low');",
    "  if (x < 0) throw new Error('bad', { cause: new Error('why') });",
  ).trimEnd());
  const unit = gated(t, checkSpec(source, CHECK_PORT(
    "  if (x < -5) { const e = new Error('low'); e.name = 'Own'; throw e; }",
    "  if (x < 0) throw new Error('bad');",
  )));
  enable(unit, "m.mjs");
});

test("JavaScript: a record without the properties is still judged and disconnected, and enable asks for a new one", (t) => {
  const unit = gated(t, checkSpec(CHECK("  if (x < 0) throw new RangeError('low');"), CHECK_PORT("  if (x < 0) throw new RangeError('low');")));
  enable(unit, "m.mjs");
  const path = join(unit.dir, "cases.jsonl");
  const stripped = readFileSync(path, "utf8").replaceAll(',"own":[]', "");
  assert.notEqual(stripped, readFileSync(path, "utf8"));
  writeFileSync(path, stripped);
  assert.equal(cli(["drift", unit.dir]).status, 0);
  disable(unit, "m.mjs");
  gate(unit.dir);
  assert.match(refused(unit, "enable", "m.mjs"), /record and gate again/);
});

test("JavaScript: an error of Node and a class a comment repeats connect as the originals were", (t) => {
  const unit = gated(t, {
    language: "javascript",
    sources: {
      "m.mjs": lines(
        "// Callers catch this one: export class A extends Error {}",
        "export class A extends Error {}",
        "A.prototype.name = 'A';",
        "export function check(x) {",
        "  if (x < -5) throw new A('low');",
        "  if (x < 0) Buffer.from('a', 'nope');",
        "  if (x > 9) return Buffer.alloc(4).readUInt32BE(x);",
        "  return x;",
        "}",
      ),
    },
    files: ["m.mjs"],
    targets: [fn("m.mjs", "check", [["x", INT]], INT)],
    port: lines(
      "function failure(kind: ErrorConstructor | RangeErrorConstructor | TypeErrorConstructor, name: string, message: string, code?: string): Error {",
      "  const error = new kind(message);",
      "  error.name = name;",
      "  return code === undefined ? error : Object.assign(error, { code });",
      "}",
      "export function check(x: number): number {",
      '  if (x < -5) throw failure(Error, "A", "low");',
      '  if (x < 0) throw failure(TypeError, "TypeError", "Unknown encoding: nope", "ERR_UNKNOWN_ENCODING");',
      "  if (x > 9) Buffer.alloc(4).readUInt32BE(x);",
      "  return x;",
      "}",
    ),
  });
  const script = lines(
      "const { A, check } = await import(`${process.argv[2]}/m.mjs`);",
      "const out = [-9, -1, 10].map((x) => {",
      "  try { return check(x); } catch (e) {",
      "    return [e.constructor.name, e instanceof A, e instanceof TypeError, e instanceof RangeError, e.name, e.message, e.code ?? null];",
      "  }",
      "});",
      "console.log(JSON.stringify(out));",
  );
  const caller = () => call(unit, "c.mjs", script);
  const expected = caller();
  enable(unit, "m.mjs");
  assert.deepEqual(caller(), expected);
});

test("JavaScript: a function expression put on an exported function connects, and one put twice does not", (t) => {
  for (const [file, head, tail] of [
    ["m.mjs", ["export default function main() {", "  return 0;", "}"], []],
    ["m.cjs", ["function main() {}", "module.exports = main;"], []],
  ] as const) {
    const unit = (more: readonly string[]) =>
      gated(t, {
        language: "javascript",
        sources: { [file]: lines(...head, "main.f = (x) => x + 1;", ...more) },
        files: [file],
        targets: [fn(file, "f", [["x", INT]], WIDE)],
        port: lines("export function f(x: number): number {", "  return x + 1;", "}"),
      });
    const connected = unit(tail);
    const caller = lines(`const m = await import(\`\${process.argv[2]}/${file}\`);`, "console.log(JSON.stringify([m.default.f(2), m.default.f.name, m.default.f.length]));");
    const expected = call(connected, "c.mjs", caller);
    enable(connected, file);
    assert.deepEqual(call(connected, "c.mjs", caller), expected);
    editPort(connected, "x + 1", "x + 2");
    assert.equal((call(connected, "c.mjs", caller) as unknown[])[0], 4);
    for (const again of ["main.f = (x) => x + 1;", "Object.assign(main, { g: 1 });", "export function reset() { main.f = null; }"]) {
      if (file === "m.cjs" && again.startsWith("export")) {
        continue;
      }
      // Refused while the unit is read or when it is connected.
      assert.throws(() => enable(unit([again]), file), /\bf\b/, again);
    }
  }
});
