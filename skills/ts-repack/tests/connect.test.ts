// enable and disable: references/engine.md sections 10 and 12. Every unit passes the real record and gate commands.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { analyzePython } from "../src/connect/python.ts";
import { planJavaScript } from "../src/connect/javascript.ts";
import { wrap } from "../src/connect/wrap.ts";
import { replaceOriginal, readOriginal } from "../src/connect/replace.ts";
import { appendMarker, hasMarker, lineOffset, stripMarker } from "../src/marker.ts";
import type { Target, TypeDecl } from "../src/schema.ts";

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

const INT: TypeDecl = { kind: "int", min: -1000, max: 1000 };
// Results leave the range of the arguments.
const WIDE: TypeDecl = { kind: "int" };
const STR: TypeDecl = { kind: "string" };
const NONE: TypeDecl = { kind: "null" };
const INTS: TypeDecl = { kind: "list", items: INT };
const ROWS: TypeDecl = { kind: "list", items: INTS };
const COUNTS: TypeDecl = { kind: "dict", keys: STR, values: INT, ordered: true };

type Unit = { base: string; root: string; dir: string };
type Spec = {
  language: "python" | "javascript";
  sources: Record<string, string>;
  links?: Record<string, string>;
  files: string[];
  targets: Target[];
  port: string;
  decisions?: object[];
  /** Source files that are not UTF-8 text. */
  bytes?: Record<string, Buffer>;
  /** Files of the unit folder besides the port. */
  installed?: Record<string, string>;
  /** The start of the temporary folder's name. */
  prefix?: string;
};

const lines = (...text: string[]): string => `${text.join("\n")}\n`;

function fn(file: string, name: string, params: [string, TypeDecl][], returns: TypeDecl): Target {
  return { name, file, params: params.map(([param, type]) => ({ name: param, type })), returns };
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function cli(args: string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8", timeout: 120_000 });
}

/** A unit folder whose port passed `record` and `gate`. */
function gated(t: TestContext, spec: Spec): Unit {
  const base = mkdtempSync(join(tmpdir(), spec.prefix ?? "ts-repack-connect-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "source");
  const dir = join(base, "out", "u");
  for (const [name, text] of Object.entries(spec.sources)) {
    write(join(root, name), text);
  }
  for (const [name, bytes] of Object.entries(spec.bytes ?? {})) {
    writeFileSync(join(root, name), bytes);
  }
  for (const [name, to] of Object.entries(spec.links ?? {})) {
    symlinkSync(to, join(root, name));
  }
  const unit = {
    schema: 1,
    unit: "u",
    language: spec.language,
    source: { root: "../../source", files: spec.files },
    targets: spec.targets,
    decisions: spec.decisions ?? [],
  };
  write(join(dir, "unit.json"), `${JSON.stringify(unit)}\n`);
  write(join(dir, "package.json"), '{"private":true,"type":"module"}\n');
  write(join(dir, "src", "port.ts"), spec.port);
  for (const [name, text] of Object.entries(spec.installed ?? {})) {
    write(join(dir, name), text);
  }
  const recorded = cli(["record", dir, "--seed", "1", "--count", "30"]);
  assert.equal(recorded.status, 0, `record: ${recorded.stdout}${recorded.stderr}`);
  gate(dir);
  return { base, root, dir };
}

function gate(dir: string): void {
  const result = cli(["gate", dir, "--seed", "2"]);
  assert.equal(result.status, 0, `gate: ${result.stdout}${result.stderr}`);
}

function enable(unit: Unit, file: string): void {
  const result = cli(["enable", unit.dir, "--file", file]);
  assert.equal(result.status, 0, `enable: ${result.stdout}${result.stderr}`);
}

function disable(unit: Unit, file: string): void {
  const result = cli(["disable", unit.dir, "--file", file]);
  assert.equal(result.status, 0, `disable: ${result.stdout}${result.stderr}`);
}

/** Every file and link under the unit's base folder with its bytes. */
function snapshot(unit: Unit): [string, string][] {
  return readdirSync(unit.base, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry): [string, string] => {
      const path = join(entry.parentPath, entry.name);
      return [path, readFileSync(path, "base64")];
    })
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

/** The command exits 2 for a reason of its own and writes nothing. */
function refused(unit: Unit, command: "enable" | "disable", file: string): string {
  const before = snapshot(unit);
  const result = cli([command, unit.dir, "--file", file]);
  assert.equal(result.status, 2, `${command}: ${result.stdout}${result.stderr}`);
  assert.doesNotMatch(result.stderr, /^not implemented/);
  assert.notEqual(result.stderr, "", "a refusal gives its reason");
  assert.deepEqual(snapshot(unit), before);
  return result.stderr;
}

function editPort(unit: Unit, from: string, to: string): void {
  const path = join(unit.dir, "src", "port.ts");
  const text = readFileSync(path, "utf8");
  assert.ok(text.includes(from), `port has no ${from}`);
  writeFileSync(path, text.replace(from, to));
}

/** Writes a caller outside the source and unit folders, runs it, and returns the JSON line it prints last. */
function call(unit: Unit, name: string, text: string): unknown {
  const path = join(unit.base, "caller", name);
  write(path, text);
  const python = name.endsWith(".py");
  const result = spawnSync(python ? "python3" : process.execPath, [...(python ? ["-B"] : []), path, unit.root, unit.dir], {
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `caller: ${result.stdout}${result.stderr}`);
  return JSON.parse(result.stdout.trimEnd().split("\n").at(-1) ?? "");
}

function pyCaller(module: string, ...body: string[]): string {
  return lines("import json, sys", "sys.path.insert(0, sys.argv[1])", `import ${module} as m`, ...body);
}

/** Live node processes whose command line names the unit folder. */
function nodeProcesses(unit: Unit): string[] {
  return readdirSync("/proc")
    .filter((pid) => /^\d+$/.test(pid))
    .flatMap((pid) => {
      try {
        const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
        return /(^|\/)node$/.test(argv[0] ?? "") && argv.some((arg) => arg.includes(unit.dir)) ? [pid] : [];
      } catch {
        // The process ended between the listing and the read.
        return [];
      }
    });
}

/** Gives the worker up to five seconds to see its closed pipe, since a killed caller cannot wait for it. */
async function ended(unit: Unit): Promise<void> {
  const deadline = Date.now() + 5000;
  while (nodeProcesses(unit).length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(nodeProcesses(unit), []);
}

const JS_MATH = lines(
  "export function twice(x) {",
  "  return x * 2;",
  "}",
  "",
  "export function quad(x) {",
  "  return twice(twice(x));",
  "}",
);
const JS_MATH_PORT = lines(
  "export function twice(x: number): number {",
  "  return x * 2;",
  "}",
  "export function quad(x: number): number {",
  "  return twice(twice(x));",
  "}",
);

function jsUnit(t: TestContext, source = JS_MATH): Unit {
  return gated(t, {
    language: "javascript",
    sources: { "m.mjs": source },
    files: ["m.mjs"],
    targets: [fn("m.mjs", "twice", [["x", INT]], WIDE), fn("m.mjs", "quad", [["x", INT]], WIDE)],
    port: JS_MATH_PORT,
  });
}

const PY_MATH = lines("def twice(x):", "    return x * 2", "", "", "def quad(x):", "    return twice(twice(x))");

function pyUnit(t: TestContext, source = PY_MATH): Unit {
  return gated(t, {
    language: "python",
    sources: { "m.py": source },
    files: ["m.py"],
    targets: [fn("m.py", "twice", [["x", INT]], WIDE), fn("m.py", "quad", [["x", INT]], WIDE)],
    port: JS_MATH_PORT,
  });
}

const JS_CALLER = lines(
  "const m = await import(`${process.argv[2]}/m.mjs`);",
  "console.log(JSON.stringify([m.twice(5), m.quad(5)]));",
);
const PY_CALLER = pyCaller("m", "print(json.dumps([m.twice(5), m.quad(5)]))");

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

test("Python: unchanged callers run the port, including calls inside the source file", (t) => {
  const unit = pyUnit(t);
  enable(unit, "m.py");
  assert.deepEqual(call(unit, "c.py", PY_CALLER), [10, 20]);
  editPort(unit, "return x * 2;", "return x * 3;");
  editPort(unit, "return twice(twice(x));", "return twice(x) + 1;");
  assert.deepEqual(call(unit, "c.py", PY_CALLER), [15, 16]);
});

test("disable restores the bytes, whatever the line endings, and a second enable is refused", (t) => {
  const variants = [
    { make: jsUnit, file: "m.mjs", source: JS_MATH, caller: JS_CALLER, name: "c.mjs" },
    { make: pyUnit, file: "m.py", source: PY_MATH, caller: PY_CALLER, name: "c.py" },
  ];
  for (const variant of variants) {
    const texts = [
      variant.source,
      variant.source.slice(0, -1),
      variant.source.replaceAll("\n", "\r\n"),
      variant.source.replaceAll("\n", "\r\n").slice(0, -2),
    ];
    for (const text of texts) {
      const unit = variant.make(t, text);
      const path = join(unit.root, variant.file);
      enable(unit, variant.file);
      const enabled = readFileSync(path, "utf8");
      assert.equal(Buffer.from(stripMarker(Buffer.from(enabled))).toString(), text, "only blocks are added");
      assert.notEqual(enabled, text);
      assert.deepEqual(call(unit, variant.name, variant.caller), [10, 20]);
      refused(unit, "enable", variant.file);
      disable(unit, variant.file);
      assert.equal(readFileSync(path, "utf8"), text);
    }
  }
});

test("disable refuses a block or a file that was edited by hand, and a file without a block", (t) => {
  for (const [make, file] of [[jsUnit, "m.mjs"], [pyUnit, "m.py"]] as const) {
    const unit = make(t);
    const path = join(unit.root, file);
    refused(unit, "disable", file);
    const original = readFileSync(path, "utf8");
    enable(unit, file);
    const enabled = readFileSync(path, "utf8");
    const marker = file.endsWith(".py") ? "#" : "//";

    assert.notEqual(enabled, original);
    const block = enabled.split("\n");
    const end = block.findLastIndex((line) => line.includes("<<< ts-repack u"));
    assert.ok(end > 0, "the block ends with its marker line");
    block.splice(end, 0, `${marker} edited by hand`);
    writeFileSync(path, block.join("\n"));
    refused(unit, "disable", file);

    writeFileSync(path, `${enabled}${marker} added after the block\n`);
    refused(unit, "disable", file);
  }
});

test("enable refuses a gate that did not pass", (t) => {
  for (const [make, file] of [[jsUnit, "m.mjs"], [pyUnit, "m.py"]] as const) {
    const unit = make(t);
    editPort(unit, "return x * 2;", "return x * 3;");
    assert.equal(cli(["gate", unit.dir, "--seed", "2"]).status, 1);
    refused(unit, "enable", file);

    rmSync(join(unit.dir, "gate.json"));
    editPort(unit, "return x * 3;", "return x * 2;");
    refused(unit, "enable", file);
  }
});

test("enable refuses a stale gate and a file outside the unit", (t) => {
  const unit = pyUnit(t);
  write(join(unit.root, "other.py"), PY_MATH);
  refused(unit, "enable", "other.py");

  for (const name of ["src/port.ts", "cases.jsonl", "unit.json", "package.json"]) {
    const path = join(unit.dir, name);
    const text = readFileSync(path, "utf8");
    writeFileSync(path, `${text}\n`);
    refused(unit, "enable", "m.py");
    writeFileSync(path, text);
  }

  write(join(unit.dir, "src", "extra.ts"), "export const extra = 1;\n");
  refused(unit, "enable", "m.py");
  rmSync(join(unit.dir, "src", "extra.ts"));

  writeFileSync(join(unit.root, "m.py"), `${PY_MATH}# changed after the gate\n`);
  refused(unit, "enable", "m.py");
});

test("enable refuses a const function it cannot reassign", (t) => {
  const source = lines("export const twice = (x) => x * 2;", "export const quad = (x) => twice(twice(x));");
  const unit = jsUnit(t, source);
  refused(unit, "enable", "m.mjs");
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

test("enable and disable keep permissions and write through a symbolic link", (t) => {
  const variants = [
    { language: "python", source: PY_MATH, link: "m.py", real: "lib/real.py", caller: PY_CALLER, name: "c.py" },
    { language: "javascript", source: JS_MATH, link: "m.mjs", real: "lib/real.mjs", caller: JS_CALLER, name: "c.mjs" },
  ] as const;
  for (const variant of variants) {
    const unit = gated(t, {
      language: variant.language,
      sources: { [variant.real]: variant.source },
      links: { [variant.link]: variant.real },
      files: [variant.link],
      targets: [fn(variant.link, "twice", [["x", INT]], WIDE), fn(variant.link, "quad", [["x", INT]], WIDE)],
      port: JS_MATH_PORT,
    });
    const link = join(unit.root, variant.link);
    const real = join(unit.root, variant.real);
    chmodSync(real, 0o751);
    enable(unit, variant.link);
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(statSync(real).mode & 0o7777, 0o751);
    assert.notEqual(readFileSync(real, "utf8"), variant.source);
    assert.deepEqual(call(unit, variant.name, variant.caller), [10, 20]);
    disable(unit, variant.link);
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(statSync(real).mode & 0o7777, 0o751);
    assert.equal(readFileSync(real, "utf8"), variant.source);
  }
});

test("Python: exceptions keep their class and message, and stdout is written again", (t) => {
  const unit = gated(t, {
    language: "python",
    sources: {
      "m.py": lines(
        "class Refused(Exception):",
        "    pass",
        "",
        "",
        "def charge(amount):",
        "    if amount < 0:",
        '        raise ValueError("negative amount")',
        "    if amount == 0:",
        '        raise Refused("nothing to charge")',
        '    print("charged", amount)',
        "    return amount * 2",
        "",
        "",
        "def lookup(table, key):",
        "    return table[key]",
      ),
    },
    files: ["m.py"],
    targets: [
      fn("m.py", "charge", [["amount", INT]], WIDE),
      fn(
        "m.py",
        "lookup",
        [
          ["table", COUNTS],
          ["key", { kind: "union", anyOf: [{ kind: "literal", value: "a" }, { kind: "literal", value: "b" }] }],
        ],
        INT,
      ),
    ],
    port: lines(
      "function failure(name: string, message: string): Error {",
      "  const error = new Error(message);",
      "  error.name = name;",
      "  return error;",
      "}",
      "export function charge(amount: number): number {",
      '  if (amount < 0) throw failure("ValueError", "negative amount");',
      '  if (amount === 0) throw failure("Refused", "nothing to charge");',
      "  process.stdout.write(`charged ${amount}\\n`);",
      "  return amount * 2;",
      "}",
      'export function lookup(table: Map<string, number>, key: "a" | "b"): number {',
      "  const value = table.get(key);",
      "  if (value === undefined) throw failure(\"KeyError\", `'${key}'`);",
      "  return value;",
      "}",
    ),
  });
  const caller = pyCaller(
    "m",
    "import contextlib, io",
    "out = []",
    "for f, args in [(m.charge, (-1,)), (m.charge, (0,)), (m.lookup, ({}, 'a'))]:",
    "    try:",
    "        f(*args)",
    "    except Exception as error:",
    "        out.append([type(error).__name__, str(error)])",
    "try:",
    "    m.charge(0)",
    "except m.Refused:",
    "    out.append('caught by the module class')",
    "buffer = io.StringIO()",
    "with contextlib.redirect_stdout(buffer):",
    "    value = m.charge(4)",
    "out.append([value, buffer.getvalue()])",
    "print(json.dumps(out))",
  );
  const expected = [
    ["ValueError", "negative amount"],
    ["Refused", "nothing to charge"],
    ["KeyError", "'a'"],
    "caught by the module class",
    [8, "charged 4\n"],
  ];
  assert.deepEqual(call(unit, "c.py", caller), expected);
  enable(unit, "m.py");
  assert.deepEqual(call(unit, "c.py", caller), expected);
  editPort(unit, '"negative amount"', '"from the port"');
  assert.deepEqual(call(unit, "c.py", caller), [["ValueError", "from the port"], ...expected.slice(1)]);
});

test("Python: enable refuses an exception class with its own __init__", (t) => {
  const unit = gated(t, {
    language: "python",
    sources: {
      "m.py": lines(
        "class Refused(Exception):",
        "    def __init__(self, code):",
        '        super().__init__(f"refused {code}")',
        "        self.code = code",
        "",
        "",
        "def check(x):",
        "    if x < 0:",
        "        raise Refused(7)",
        "    return x",
      ),
    },
    files: ["m.py"],
    targets: [fn("m.py", "check", [["x", INT]], INT)],
    port: lines(
      "export function check(x: number): number {",
      "  if (x < 0) {",
      '    const error = new Error("refused 7");',
      '    error.name = "Refused";',
      "    throw error;",
      "  }",
      "  return x;",
      "}",
    ),
  });
  refused(unit, "enable", "m.py");
});

test("Python: in-place changes and returned objects keep the caller's object identity", (t) => {
  const unit = gated(t, {
    language: "python",
    sources: {
      "m.py": lines(
        "def ensure(items, x):",
        "    if x not in items:",
        "        items.append(x)",
        "    return items",
        "",
        "",
        "def order(rows):",
        "    rows.sort()",
        "",
        "",
        "def tally(counts, word):",
        "    counts[word] = counts.get(word, 0) + 1",
      ),
    },
    files: ["m.py"],
    targets: [
      fn("m.py", "ensure", [["items", INTS], ["x", INT]], INTS),
      fn("m.py", "order", [["rows", ROWS]], NONE),
      fn("m.py", "tally", [["counts", COUNTS], ["word", STR]], NONE),
    ],
    port: lines(
      "export function ensure(items: number[], x: number): number[] {",
      "  if (!items.includes(x)) items.push(x);",
      "  return items;",
      "}",
      "function compare(a: number[], b: number[]): number {",
      "  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {",
      "    const difference = (a[i] ?? 0) - (b[i] ?? 0);",
      "    if (difference !== 0) return difference;",
      "  }",
      "  return a.length - b.length;",
      "}",
      "export function order(rows: number[][]): null {",
      "  rows.sort(compare);",
      "  return null;",
      "}",
      "export function tally(counts: Map<string, number>, word: string): null {",
      "  counts.set(word, (counts.get(word) ?? 0) + 1);",
      "  return null;",
      "}",
    ),
  });
  const caller = pyCaller(
    "m",
    "items = [1]",
    "same = m.ensure(items, 2) is items",
    "low, high = [1], [2]",
    "rows = [high, low]",
    "m.order(rows)",
    "moved = rows[0] is low and rows[1] is high and low == [1] and high == [2]",
    "counts = {'b': 1}",
    "alias = counts",
    "m.tally(counts, 'a')",
    "print(json.dumps([same, items, moved, list(alias.items())]))",
  );
  enable(unit, "m.py");
  assert.deepEqual(call(unit, "c.py", caller), [true, [1, 2], true, [["b", 1], ["a", 1]]]);
  editPort(unit, "items.push(x);", "items.push(x + 1);");
  assert.deepEqual(call(unit, "c.py", caller), [true, [1, 3], true, [["b", 1], ["a", 1]]]);
});

test("Python: keyword and omitted arguments work, and one object passed twice is an error", (t) => {
  const unit = gated(t, {
    language: "python",
    sources: {
      "m.py": lines(
        'def greet(name, punct="!"):',
        "    return name + punct",
        "",
        "",
        "def pour(src, dst):",
        "    for value in list(src):",
        "        dst.append(value)",
        "    return len(dst)",
      ),
    },
    files: ["m.py"],
    targets: [
      {
        name: "greet",
        file: "m.py",
        params: [
          { name: "name", type: STR },
          { name: "punct", type: STR, optional: true },
        ],
        returns: STR,
      },
      fn("m.py", "pour", [["src", INTS], ["dst", INTS]], { kind: "int" }),
    ],
    port: lines(
      'export function greet(name: string, punct: string = "!"): string {',
      "  return name + punct;",
      "}",
      "export function pour(src: number[], dst: number[]): number {",
      "  for (const value of [...src]) dst.push(value);",
      "  return dst.length;",
      "}",
    ),
  });
  const caller = pyCaller(
    "m",
    "out = [m.greet('a'), m.greet(punct='?', name='b'), m.greet('c', '.')]",
    "try:",
    "    m.greet('a', colour='red')",
    "except TypeError:",
    "    out.append('TypeError')",
    "shared = [1]",
    "try:",
    "    m.pour(shared, shared)",
    "    out.append('returned')",
    "except Exception:",
    "    out.append('raised')",
    "out.append(shared)",
    "out.append(m.pour([2], [2]))",
    "print(json.dumps(out))",
  );
  enable(unit, "m.py");
  assert.deepEqual(call(unit, "c.py", caller), ["a!", "b?", "c.", "TypeError", "raised", [1], 2]);
});

test("Python: no node process is left after the caller ends or is killed", async (t) => {
  const unit = pyUnit(t);
  enable(unit, "m.py");
  const during = pyCaller(
    "m",
    "import os",
    "m.quad(1)",
    "m.quad(2)",
    "found = 0",
    "for pid in filter(str.isdigit, os.listdir('/proc')):",
    "    try:",
    "        argv = open(f'/proc/{pid}/cmdline', 'rb').read().split(b'\\0')",
    "    except OSError:",
    "        continue",
    "    if os.path.basename(argv[0]) == b'node' and any(a.endswith(b'connect/serve.ts') for a in argv) and os.fsencode(sys.argv[2]) in argv:",
    "        found += 1",
    "print(json.dumps(found))",
  );
  assert.equal(call(unit, "during.py", during), 1, "one resident node process serves the calls");
  await ended(unit);

  const killed = pyCaller("m", "import os, signal", "m.quad(1)", "os.kill(os.getpid(), signal.SIGKILL)");
  const path = join(unit.base, "caller", "killed.py");
  write(path, killed);
  const result = spawnSync("python3", ["-B", path, unit.root], { timeout: 60_000, stdio: "ignore" });
  assert.equal(result.signal, "SIGKILL");
  await ended(unit);
  assert.ok(existsSync(join(unit.dir, "connect.py")));
});

/** A caller script that sees the unit's source folder and can find the resident node processes. */
function pyScript(...body: string[]): string {
  return lines(
    "import json, os, sys, threading",
    "sys.path.insert(0, sys.argv[1])",
    "def nodes():",
    "    found = []",
    "    for pid in filter(str.isdigit, os.listdir('/proc')):",
    "        try:",
    "            argv = open(f'/proc/{pid}/cmdline', 'rb').read().split(b'\\0')",
    "        except OSError:",
    "            continue",
    "        if os.path.basename(argv[0]) == b'node' and os.fsencode(sys.argv[2]) in argv:",
    "            found.append(int(pid))",
    "    return found",
    ...body,
  );
}

test("Python: calls from many threads get their own answers", async (t) => {
  const unit = pyUnit(t);
  enable(unit, "m.py");
  const caller = pyScript(
    "import m",
    "wrong = []",
    "def work(start):",
    "    for value in range(start, start + 50):",
    "        if m.quad(value) != value * 4:",
    "            wrong.append(value)",
    "threads = [threading.Thread(target=work, args=(i * 50,)) for i in range(8)]",
    "for thread in threads: thread.start()",
    "for thread in threads: thread.join()",
    "print(json.dumps([wrong, len(nodes())]))",
  );
  assert.deepEqual(call(unit, "threads.py", caller), [[], 1]);
  await ended(unit);
});

test("Python: forked and spawned processes use a node of their own", async (t) => {
  const unit = pyUnit(t);
  enable(unit, "m.py");
  editPort(unit, "return x * 2;", "while (x === 7) {}\n  return x * 2;");
  const caller = pyScript(
    "import multiprocessing, signal, time, warnings",
    "import m",
    "warnings.simplefilter('ignore', DeprecationWarning)",
    "def child(queue):",
    "    queue.put([m.quad(3), len(nodes())])",
    "def run(method):",
    "    context = multiprocessing.get_context(method)",
    "    queue = context.Queue()",
    "    process = context.Process(target=child, args=(queue,))",
    "    process.start()",
    "    answer = queue.get(timeout=30)",
    "    process.join(30)",
    "    return [answer[0], answer[1] >= 2, process.exitcode]",
    "if __name__ == '__main__':",
    "    out = [m.quad(1), run('fork'), run('spawn'), m.quad(2)]",
    "    with multiprocessing.get_context('fork').Pool(2) as pool:",
    "        out.append(pool.map(m.twice, [1, 2, 3]))",
    "    with multiprocessing.get_context('spawn').Pool(2) as pool:",
    "        out.append(pool.map(m.twice, [1, 2, 3]))",
    "    # Another thread holds the lock, in a call that does not return, while this one forks.",
    "    def stuck():",
    "        try:",
    "            m.twice(7)",
    "        except RuntimeError as error:",
    "            out.append('RuntimeError')",
    "    before = set(nodes())",
    "    thread = threading.Thread(target=stuck)",
    "    thread.start()",
    "    time.sleep(1)",
    "    out.append(run('fork')[0])",
    "    for pid in set(nodes()) & before:",
    "        os.kill(pid, signal.SIGKILL)",
    "    thread.join(30)",
    "    out.append(m.quad(5))",
    "    print(json.dumps(out))",
  );
  assert.deepEqual(call(unit, "fork.py", caller), [
    4,
    [12, true, 0],
    [12, true, 0],
    8,
    [2, 4, 6],
    [2, 4, 6],
    12,
    "RuntimeError",
    20,
  ]);
  await ended(unit);
});

test("Python: a connected function looks like the original and can be pickled", (t) => {
  const unit = pyUnit(t, lines('def twice(x):', '    """Doubles."""', "    return x * 2", "", "", "def quad(x):", "    return twice(twice(x))"));
  enable(unit, "m.py");
  const caller = pyScript(
    "import inspect, pickle",
    "import m",
    "f = m.twice",
    "print(json.dumps([f.__name__, f.__module__, f.__qualname__, f.__doc__, str(inspect.signature(f)),",
    "    pickle.loads(pickle.dumps(f)) is f, f(x=4)]))",
  );
  assert.deepEqual(call(unit, "look.py", caller), ["twice", "m", "twice", "Doubles.", "(x)", true, 8]);
});

test("Python: an argument outside the declared type is an error and reaches neither function", (t) => {
  const unit = pyUnit(t);
  enable(unit, "m.py");
  const caller = pyScript(
    "import m",
    "out = []",
    "for value in (None, 'a', 1.5, True, 1001, -1001):",
    "    try:",
    "        out.append(m.twice(value))",
    "    except TypeError as error:",
    "        text = str(error)",
    "        out.append(all(part in text for part in (\"'x'\", '\"int\"', '1000')))",
    "out.append(len(nodes()))",
    "print(json.dumps(out))",
  );
  assert.deepEqual(call(unit, "types.py", caller), [true, true, true, true, true, true, 0]);
});

test("Python: a node that dies fails that call and the next one starts another", async (t) => {
  const unit = pyUnit(t);
  enable(unit, "m.py");
  editPort(unit, "return x * 2;", "while (x === 7) {}\n  return x * 2;");
  const caller = pyScript(
    "import signal, time",
    "import m",
    "out = [m.twice(1)]",
    "first = nodes()",
    "# The terminal signals the caller's process group only.",
    "out.append(os.getpgid(first[0]) != os.getpgrp())",
    "threading.Timer(1, os.kill, (first[0], signal.SIGKILL)).start()",
    "try:",
    "    m.twice(7)",
    "except RuntimeError as error:",
    "    out.append('twice' in str(error))",
    "out.append(m.twice(2))",
    "# An interrupted call must not leave its answer for the next one.",
    "def interrupt(*_): raise KeyboardInterrupt",
    "signal.signal(signal.SIGALRM, interrupt)",
    "signal.alarm(1)",
    "try:",
    "    m.twice(7)",
    "except KeyboardInterrupt:",
    "    out.append('interrupted')",
    "out.append(m.twice(3))",
    "out.append(len(nodes()))",
    "print(json.dumps(out))",
  );
  assert.deepEqual(call(unit, "dies.py", caller), [2, true, true, 4, "interrupted", 6, 1]);
  await ended(unit);
});

test("Python: no node is left when the caller is killed while the port runs", async (t) => {
  const unit = pyUnit(t);
  enable(unit, "m.py");
  editPort(unit, "return x * 2;", "while (x === 7) {}\n  return x * 2;");
  const caller = pyScript(
    "import signal",
    "import m",
    "m.twice(1)",
    "threading.Timer(1, os.kill, (os.getpid(), signal.SIGKILL)).start()",
    "m.twice(7)",
  );
  const path = join(unit.base, "caller", "busy.py");
  write(path, caller);
  const result = spawnSync("python3", ["-B", path, unit.root, unit.dir], { timeout: 60_000, stdio: "ignore" });
  assert.equal(result.signal, "SIGKILL");
  await ended(unit);
});

test("Python: a module in a package, under a path with spaces, called at exit from another folder", async (t) => {
  const unit = gated(t, {
    language: "python",
    prefix: "ts repack connect ",
    sources: {
      "pkg/__init__.py": "",
      "pkg/step.py": lines("STEP = 2"),
      "pkg/m.py": lines("from .step import STEP", "", "", "def twice(x):", "    return x * STEP"),
    },
    files: ["pkg/m.py", "pkg/step.py"],
    targets: [fn("pkg/m.py", "twice", [["x", INT]], WIDE)],
    port: lines("export function twice(x: number): number {", "  return x * 2;", "}"),
  });
  enable(unit, "pkg/m.py");
  const caller = pyScript(
    "import atexit",
    "from pkg import m",
    "os.chdir('/')",
    "sys.path.remove(sys.argv[1])",
    "atexit.register(lambda: print(json.dumps(m.twice(21)), flush=True))",
  );
  assert.equal(call(unit, "exit.py", caller), 42);
  await ended(unit);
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

test("enable writes nothing when the original cannot be replaced as it is", (t) => {
  const unit = pyUnit(t);
  chmodSync(unit.root, 0o555);
  try {
    refused(unit, "enable", "m.py");
  } finally {
    // The folder is removed after the test.
    chmodSync(unit.root, 0o755);
  }
  linkSync(join(unit.root, "m.py"), join(unit.base, "second-name.py"));
  refused(unit, "enable", "m.py");
});

/** Runs an original file as a script and returns what it printed. */
function script(unit: Unit, file: string, ...args: string[]): string {
  const path = join(unit.root, file);
  const python = file.endsWith(".py");
  const result = spawnSync(python ? "python3" : process.execPath, [...(python ? ["-B"] : []), path, ...args], {
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `script: ${result.stdout}${result.stderr}`);
  return result.stdout.trim();
}

const TRIPLE: [string, string] = ["return x * 2;", "return x * 3;"];
const ONE_PORT = lines("export function twice(x: number): number {", "  return x * 2;", "}");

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

test("Python: wherever the file uses a function from, it is the port", (t) => {
  const source = lines(
    "import sys",
    "import unittest",
    "",
    "COMMANDS = {}",
    "",
    "",
    "def command(function):",
    "    COMMANDS[function.__name__] = function",
    "    return function",
    "",
    "",
    "def twice(x):",
    "    return x * 2",
    "",
    "",
    "@command",
    "def show():",
    '    print("registry", twice(5))',
    "",
    "",
    "def cmd_show():",
    '    print("dispatch", twice(5))',
    "",
    "",
    "DEFAULT = twice(1)",
    "",
    "",
    "class Kept:",
    "    value = twice(5)",
    "",
    "",
    "def late(function=twice):",
    "    return function(5)",
    "",
    "",
    "import plugins",
    "",
    "",
    "class Check(unittest.TestCase):",
    "    def test_twice(self):",
    '        print("test", twice(5), flush=True)',
    "",
    "",
    'if __name__ == "__main__":',
    '    COMMANDS["show"]()',
    '    globals()["cmd_" + sys.argv[1]]()',
    "    print(DEFAULT, Kept.value, late(), list(map(twice, [1])), plugins.run(), flush=True)",
    "    unittest.main(argv=sys.argv[:1], verbosity=0)",
  );
  const unit = gated(t, {
    language: "python",
    sources: {
      "m.py": source,
      "plugins.py": lines("from m import twice", "", "", "def run():", "    return twice(5)"),
    },
    files: ["m.py", "plugins.py"],
    targets: [fn("m.py", "twice", [["x", INT]], WIDE)],
    port: ONE_PORT,
  });
  enable(unit, "m.py");
  editPort(unit, ...TRIPLE);
  assert.equal(script(unit, "m.py", "show"), "registry 15\ndispatch 15\n3 15 15 [3] 15\ntest 15");
});

test("blocks inside a file come out byte for byte, and record, gate and drift still see the original", (t) => {
  const python = lines("def twice(x):", "    return x * 2", "", "", "AFTER = 1", "", "", "def quad(x):", "    return twice(twice(x))");
  const javascript = lines("export let twice = (x) => x * 2;", "export function quad(x) {", "  return twice(twice(x));", "}");
  const bom = "\ufeff";
  const variants: ["python" | "javascript", Buffer][] = [
    ["python", Buffer.from(python)],
    ["python", Buffer.from(bom + python.replaceAll("\n", "\r\n"))],
    ["python", Buffer.from(python.replaceAll("\n", "\r").slice(0, -1))],
    ["python", Buffer.from(`# -*- coding: latin-1 -*-\n# caf\u00e9\n${python}`, "latin1")],
    // `record` does not take a JavaScript file with a byte order mark.
    ["javascript", Buffer.from(javascript.replaceAll("\n", "\r\n"))],
    ["javascript", Buffer.from(javascript.replaceAll("\n", "\r").slice(0, -1))],
    ["javascript", Buffer.from(`#!/usr/bin/env node\n"use strict";\n${javascript}`)],
    ["javascript", Buffer.from("export function twice(x) { return x * 2; }\nexport let quad = (x) => twice(twice(x))")],
  ];
  for (const [language, bytes] of variants) {
    const file = language === "python" ? "m.py" : "m.mjs";
    const unit = gated(t, {
      language,
      sources: { [file]: "" },
      files: [file],
      targets: [fn(file, "twice", [["x", INT]], WIDE), fn(file, "quad", [["x", INT]], WIDE)],
      port: JS_MATH_PORT,
      bytes: { [file]: bytes },
    });
    const path = join(unit.root, file);
    assert.deepEqual(readFileSync(path), bytes);
    enable(unit, file);
    const caller = language === "python" ? PY_CALLER : JS_CALLER;
    assert.deepEqual(call(unit, language === "python" ? "c.py" : "c.mjs", caller), [10, 20], bytes.toString());
    gate(unit.dir);
    assert.equal(cli(["drift", unit.dir]).status, 0);
    editPort(unit, ...TRIPLE);
    assert.equal(cli(["gate", unit.dir, "--seed", "2"]).status, 1);
    disable(unit, file);
    assert.deepEqual(readFileSync(path), bytes);
  }
});

test("a block after a byte order mark comes out again", () => {
  const bytes = Buffer.from("\ufefflet a = 1;\r\nlet b = 2;");
  // The later block first, so that the position of the earlier one stays.
  const marked = appendMarker(appendMarker(bytes, "//", "u", "y\n", lineOffset(bytes, 2)), "//", "u", "x\n", lineOffset(bytes, 0));
  assert.equal(marked.toString(), "\ufeff// >>> ts-repack u\nx\n// <<< ts-repack u\nlet a = 1;\r\nlet b = 2;\n// >>> ts-repack u no-eol\ny\n// <<< ts-repack u\n");
  assert.ok(hasMarker(marked));
  assert.deepEqual(Buffer.from(stripMarker(marked)), bytes);
});

test("a replacement is refused when the file changed, and is flushed and renamed into place", (t) => {
  const base = mkdtempSync(join(tmpdir(), "ts-repack-replace-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const path = join(base, "f");
  writeFileSync(path, "old");
  const stale = readOriginal(path);
  writeFileSync(path, "changed by someone");
  assert.throws(() => replaceOriginal(stale, Buffer.from("new")), /changed/);
  assert.equal(readFileSync(path, "utf8"), "changed by someone");
  assert.deepEqual(readdirSync(base), ["f"]);

  // What a killed command left goes; what a running one is writing stays.
  writeFileSync(`${path}.ts-repack-tmp-999999999`, "left over");
  writeFileSync(`${path}.ts-repack-tmp-1`, "of a live process");
  const inode = statSync(path).ino;
  const flushed = t.mock.method(fs, "fsyncSync");
  syncBuiltinESMExports();
  replaceOriginal(readOriginal(path), Buffer.from("new"));
  flushed.mock.restore();
  syncBuiltinESMExports();
  assert.equal(flushed.mock.callCount(), 2, "the file and its folder");
  assert.equal(readFileSync(path, "utf8"), "new");
  assert.notEqual(statSync(path).ino, inode, "renamed, not written over");
  assert.deepEqual(readdirSync(base).sort(), ["f", "f.ts-repack-tmp-1"]);
});

test("enable and disable refuse an original that is not the recorded one", (t) => {
  const unit = pyUnit(t);
  const path = join(unit.root, "m.py");
  const recorded = join(unit.dir, "recorded", "source", "m.py");
  const kept = readFileSync(recorded, "utf8");
  writeFileSync(recorded, `${kept}# other\n`);
  refused(unit, "enable", "m.py");
  writeFileSync(recorded, kept);
  enable(unit, "m.py");
  writeFileSync(recorded, `${kept}# other\n`);
  refused(unit, "disable", "m.py");
  writeFileSync(recorded, kept);
  disable(unit, "m.py");
  assert.equal(readFileSync(path, "utf8"), PY_MATH);
});

test("a command killed at any moment leaves the old file or the new one", async (t) => {
  const unit = pyUnit(t);
  const path = join(unit.root, "m.py");
  chmodSync(path, 0o750);
  const old = readFileSync(path);
  const started = Date.now();
  enable(unit, "m.py");
  const whole = Date.now() - started;
  const next = readFileSync(path);
  disable(unit, "m.py");
  for (let step = 0; step < 10; step += 1) {
    const command = readFileSync(path).equals(old) ? "enable" : "disable";
    const child = spawn(process.execPath, [cliPath, command, unit.dir, "--file", "m.py"], { stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const timer = setTimeout(() => child.kill("SIGKILL"), whole * (0.6 + step / 20));
    await exited;
    clearTimeout(timer);
    const now = readFileSync(path);
    assert.ok(now.equals(old) || now.equals(next), `${command} left something else`);
    assert.equal(statSync(path).mode & 0o7777, 0o750);
  }
  if (readFileSync(path).equals(next)) {
    disable(unit, "m.py");
  }
  enable(unit, "m.py");
  assert.deepEqual(readFileSync(path), next);
  assert.deepEqual(readdirSync(unit.root), ["m.py"]);
});

test("enable refuses a file that gives a target's name another value", (t) => {
  // `record` already refuses some of these, so the analysis is asked directly.
  const base = mkdtempSync(join(tmpdir(), "ts-repack-values-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const unit: Parameters<typeof analyzePython>[1] = {
    schema: 1,
    unit: "u",
    language: "python",
    source: { root: ".", files: ["m.py"] },
    targets: [fn("m.py", "twice", [["x", INT]], WIDE)],
    decisions: [],
  };
  const problems = (tail: string): string[] => {
    writeFileSync(join(base, "m.py"), `def twice(x):\n    return x * 2\n\n\n${tail}`);
    return analyzePython(base, unit, "m.py", ["twice"], { "m.py": [] }).problems;
  };
  for (const tail of [
    "twice = lru_cache(twice)\n",
    "twice += 1\n",
    "def reset():\n    global twice\n    twice = abs\n",
    "class K:\n    global twice\n    del twice\n",
    "from other import thing as twice\n",
    "class twice:\n    pass\n",
    "del twice\n",
    "if True:\n    def twice(x):\n        return x\n",
    "try:\n    pass\nexcept Exception as twice:\n    pass\n",
    "[1 for x in () if (twice := x)]\n",
  ]) {
    assert.match(problems(tail).join("\n"), /line \d+: twice is given another value/, tail);
  }
  for (const tail of [
    "def use():\n    twice = 1\n    return twice\n",
    "squares = [twice for twice in range(3)]\n",
    "twice: object\ntwice.label = 1\n",
  ]) {
    assert.deepEqual(problems(tail), [], tail);
  }
  const gatedUnit = pyUnit(t, `${PY_MATH}\n\ndef reset():\n    global twice\n    twice = abs\n`);
  assert.match(refused(gatedUnit, "enable", "m.py"), /line \d+: twice/);
  for (const tail of ["twice = ((f) => f)(twice);\n", "export function reset() {\n  twice = Math.abs;\n}\n"]) {
    const unit = jsUnit(t, `${JS_MATH}\n${tail}`);
    assert.match(refused(unit, "enable", "m.mjs"), /line \d+.*twice/, tail);
  }
  const sameStatement = jsUnit(t, JS_MATH.replace("export function twice(x) {\n  return x * 2;\n}", "export let twice = (x) => x * 2, first = twice(1);"));
  assert.match(refused(sameStatement, "enable", "m.mjs"), /line \d+/);
  const sameLine = jsUnit(t, JS_MATH.replace("export function twice(x) {\n  return x * 2;\n}", "export let twice = (x) => x * 2; twice(1);"));
  assert.match(refused(sameLine, "enable", "m.mjs"), /line \d+/);
  const exported = gated(t, {
    language: "javascript",
    sources: { "m.cjs": "exports.twice = function (x) {\n  return x * 2;\n};\nexports.twice = ((f) => f)(exports.twice);\nexports.twice = function (x) {\n  return x * 2;\n};\nfunction undo() {\n  delete exports.twice;\n}\n" },
    files: ["m.cjs"],
    targets: [fn("m.cjs", "twice", [["x", INT]], WIDE)],
    port: ONE_PORT,
  });
  assert.match(refused(exported, "enable", "m.cjs"), /line \d+/);
});

test("Python: enable refuses a signature, a definition and classes it cannot connect", (t) => {
  const variadic = pyUnit(t, PY_MATH.replace("def twice(x):", "def twice(x, *rest):"));
  assert.match(refused(variadic, "enable", "m.py"), /parameters of twice/);
  const RAISE = (name: string) =>
    lines("export function twice(x: number): number {", "  if (x < 0) {", '    const error = new Error("no");', `    error.name = "${name}";`, "    throw error;", "  }", "  return x * 2;", "}");
  const unit = (source: string, others: Record<string, string> = {}): Unit =>
    gated(t, {
      language: "python",
      sources: { "m.py": source, ...others },
      files: ["m.py", ...Object.keys(others)],
      targets: [fn("m.py", "twice", [["x", INT]], WIDE)],
      port: RAISE("Refused"),
    });
  const hidden = unit(lines("def twice(x):", "    class Refused(Exception):", "        pass", "", "    if x < 0:", '        raise Refused("no")', "    return x * 2"));
  assert.match(refused(hidden, "enable", "m.py"), /Refused/);
  const two = unit(
    lines("import errors", "", "", "class Refused(Exception):", "    pass", "", "", "def twice(x):", "    if x < -500:", '        raise Refused("no")', "    if x < 0:", '        raise errors.Refused("no")', "    return x * 2"),
    { "errors.py": lines("class Refused(Exception):", "    pass") },
  );
  assert.match(refused(two, "enable", "m.py"), /two classes.*Refused/);
});

test("Python: an exception is the class the original raises, wherever it comes from", (t) => {
  const unit = gated(t, {
    language: "python",
    sources: {
      "pkg/__init__.py": "",
      "pkg/errors.py": lines("class Missing(LookupError):", "    pass", "", "", "class Late(Exception):", "    pass"),
      "pkg/more.py": lines("class Deep(Exception):", "    pass"),
      "pkg/m.py": lines(
        "import json",
        "from json import JSONDecodeError as Broken",
        "",
        "from . import errors",
        "from .more import Deep as Far",
        "",
        "",
        "def check(x):",
        "    if x == 0:",
        '        raise errors.Missing("zero")',
        "    if x == 1:",
        '        raise Far("one")',
        "    if x == 2:",
        '        raise Broken("bad", "", 0)',
        "    if x == 3:",
        "        from .errors import Late",
        "",
        '        raise Late("three")',
        "    return x",
      ),
    },
    files: ["pkg/m.py", "pkg/errors.py", "pkg/more.py"],
    targets: [fn("pkg/m.py", "check", [["x", { kind: "int", min: 0, max: 5 }]], INT)],
    port: lines(
      "function failure(name: string, message: string): Error {",
      "  const error = new Error(message);",
      "  error.name = name;",
      "  return error;",
      "}",
      "export function check(x: number): number {",
      '  if (x === 0) throw failure("Missing", "zero");',
      '  if (x === 1) throw failure("Deep", "one");',
      '  if (x === 2) throw failure("JSONDecodeError", "bad: line 1 column 1 (char 0)");',
      '  if (x === 3) throw failure("Late", "three");',
      "  return x;",
      "}",
    ),
  });
  const caller = pyScript(
    "import importlib",
    "from pkg import m",
    "out = []",
    "for value in (0, 1, 2, 3):",
    "    try:",
    "        m.check(value)",
    "    except Exception as error:",
    "        kind = type(error)",
    "        module = importlib.import_module(kind.__module__)",
    "        out.append([isinstance(error, getattr(module, kind.__name__)), kind.__module__, kind.__name__, str(error)])",
    "print(json.dumps(out))",
  );
  const expected = [
    [true, "pkg.errors", "Missing", "zero"],
    [true, "pkg.more", "Deep", "one"],
    [true, "json.decoder", "JSONDecodeError", "bad: line 1 column 1 (char 0)"],
    [true, "pkg.errors", "Late", "three"],
  ];
  assert.deepEqual(call(unit, "c.py", caller), expected);
  enable(unit, "pkg/m.py");
  assert.deepEqual(call(unit, "c.py", caller), expected);
  editPort(unit, 'failure("Missing", "zero")', 'failure("Strange", "zero")');
  assert.deepEqual((call(unit, "c.py", caller) as unknown[][])[0], [true, "builtins", "RuntimeError", "Strange: zero"]);
});

const failing = (name: string): string =>
  lines(
    "function failure(name: string, message: string): Error {",
    "  const error = new Error(message);",
    "  error.name = name;",
    "  return error;",
    "}",
    "export function check(x: number): number {",
    `  if (x < 0) throw failure("${name}", "negative");`,
    "  return x;",
    "}",
  );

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

test("JavaScript: enable refuses an error class it cannot give back", (t) => {
  const unit = (source: string, name: string, others: Record<string, string> = {}): Unit =>
    gated(t, {
      language: "javascript",
      sources: { "m.mjs": source, ...others },
      files: ["m.mjs", ...Object.keys(others)],
      targets: [fn("m.mjs", "check", [["x", INT]], INT)],
      port: failing(name),
    });
  const check = (thrown: string): string => lines("export function check(x) {", `  if (x < 0) ${thrown};`, "  return x;", "}");
  const extra = unit(
    lines("class Coded extends Error {", "  constructor(message) {", "    super(message);", "    this.name = 'Coded';", "    this.code = 3;", "  }", "}") +
      check("throw new Coded('negative')"),
    "Coded",
  );
  assert.match(refused(extra, "enable", "m.mjs"), /Coded/);
  const nameless = unit(lines("class Quiet extends Error {}") + check("throw new Quiet('negative')"), "Error");
  assert.match(refused(nameless, "enable", "m.mjs"), /Quiet/);
  const unreachable = unit(lines("import { fail } from './errors.mjs';") + check("fail()"), "Hidden", {
    "errors.mjs": lines("class Hidden extends Error {", "  name = 'Hidden';", "}", "export function fail() {", "  throw new Hidden('negative');", "}"),
  });
  assert.match(refused(unreachable, "enable", "m.mjs"), /Hidden/);
});

test("Python: signed zero, True for 1, key order and the objects of a set, a record and a bytearray", (t) => {
  const unit = gated(t, {
    language: "python",
    sources: {
      "m.py": lines(
        "def negate(values):",
        "    values[:] = [-value for value in values]",
        "",
        "",
        "def flags(values):",
        "    values[:] = [int(value) for value in values]",
        "",
        "",
        "def count(table, key):",
        "    table[key] = len(table)",
        "",
        "",
        "def grow(items):",
        "    items.add(3)",
        "    return items",
        "",
        "",
        "def bump(row):",
        "    row['n'] = -row['n']",
        "    return row",
        "",
        "",
        "def mark(data):",
        "    if data:",
        "        data[0] = 120",
        "    return data",
      ),
    },
    files: ["m.py"],
    targets: [
      fn("m.py", "negate", [["values", { kind: "list", items: { kind: "float" } }]], NONE),
      fn("m.py", "flags", [["values", { kind: "list", items: { kind: "union", anyOf: [{ kind: "bool" }, INT] } }]], NONE),
      fn("m.py", "count", [["table", { kind: "dict", keys: STR, values: INT, ordered: false }], ["key", STR]], NONE),
      fn("m.py", "grow", [["items", { kind: "set", items: INT }]], { kind: "set", items: INT }),
      fn("m.py", "bump", [["row", { kind: "record", fields: [{ name: "n", type: { kind: "int", min: -9, max: 9 } }] }]], { kind: "record", fields: [{ name: "n", type: WIDE }] }),
      fn("m.py", "mark", [["data", { kind: "bytes", mutable: true }]], { kind: "bytes", mutable: true }),
    ],
    port: lines(
      "export function negate(values: number[]): null {",
      "  values.forEach((value, index) => { values[index] = -value; });",
      "  return null;",
      "}",
      "export function flags(values: (boolean | number)[]): null {",
      "  values.forEach((value, index) => { values[index] = Number(value); });",
      "  return null;",
      "}",
      "export function count(table: Map<string, number>, key: string): null {",
      "  table.set(key, table.size);",
      "  return null;",
      "}",
      "export function grow(items: Set<number>): Set<number> {",
      "  items.add(3);",
      "  return items;",
      "}",
      "export function bump(row: { n: number }): { n: number } {",
      "  row.n = -row.n + 0;",
      "  return row;",
      "}",
      "export function mark(data: Uint8Array): Uint8Array {",
      "  if (data.length > 0) data[0] = 120;",
      "  return data;",
      "}",
    ),
  });
  const caller = pyScript(
    "import m",
    "zeros = [0.0, -0.0]",
    "m.negate(zeros)",
    "values = [True, 0, 1]",
    "m.flags(values)",
    "table = {'b': 1, 'a': 2}",
    "m.count(table, 'c')",
    "items, row, data = {1}, {'n': 1}, bytearray(b'ab')",
    "same = [m.grow(items) is items, m.bump(row) is row, m.mark(data) is data]",
    "print(json.dumps([[str(v) for v in zeros], [repr(v) for v in values], list(table), same, sorted(items), row, data.decode()]))",
  );
  enable(unit, "m.py");
  assert.deepEqual(call(unit, "values.py", caller), [
    ["-0.0", "0.0"],
    ["1", "0", "1"],
    ["b", "a", "c"],
    [true, true, true],
    [1, 3],
    { n: -1 },
    "xb",
  ]);
});

test("Python: an int that a float turned into stays apart, and a reply with another number is an error", (t) => {
  const unit = pyUnit(t);
  enable(unit, "m.py");
  const caller = pyScript(
    "import m",
    "m.twice(1)",
    "connect = next(v for k, v in sys.modules.items() if k.startswith('_ts_repack_connect_'))",
    "client = connect._client",
    "union = {'kind': 'union', 'anyOf': [{'kind': 'int'}, {'kind': 'float'}]}",
    "def rebuilt(decl):",
    "    return repr(client._Rebuild({}, []).value(1, decl, ['value'], 1.0))",
    "out = [rebuilt(union), rebuilt({'kind': 'float'})]",
    "receive = client._Node.receive",
    "client._Node.receive = lambda self: {'op': 'result', 'id': 'c-0', 'observation': {'ok': True, 'value': 7}}",
    "try:",
    "    m.twice(1)",
    "except RuntimeError as error:",
    "    out.append('unexpected reply' in str(error))",
    "client._Node.receive = receive",
    "out.append(m.twice(2))",
    "print(json.dumps(out))",
  );
  assert.deepEqual(call(unit, "reply.py", caller), ["1", "1.0", true, 4]);
});

test("Python: a caller without standard output and error gets its answers", (t) => {
  const unit = pyUnit(t);
  enable(unit, "m.py");
  const path = join(unit.base, "caller", "closed.py");
  // The answer comes first: a file opened before it would take one of the closed descriptors.
  write(path, pyCaller("m", "answer = str(m.quad(5))", "open(sys.argv[2], 'w').write(answer)"));
  const out = join(unit.base, "answer");
  const result = spawnSync("sh", ["-c", 'exec python3 -B "$0" "$1" "$2" >&- 2>&-', path, unit.root, out], { timeout: 30_000 });
  assert.equal(result.status, 0);
  assert.equal(readFileSync(out, "utf8"), "20");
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

test("a unit whose port uses a dependency is connected", (t) => {
  const installed = {
    "node_modules/double/package.json": '{"name":"double","version":"1.0.0","type":"module","types":"index.d.ts","exports":"./index.js"}',
    "node_modules/double/index.js": "export default (x) => x * 2;\n",
    "node_modules/double/index.d.ts": "declare const double: (x: number) => number;\nexport default double;\n",
  };
  const unit = gated(t, {
    language: "python",
    sources: { "m.py": "def twice(x):\n    return x * 2\n" },
    files: ["m.py"],
    targets: [fn("m.py", "twice", [["x", INT]], WIDE)],
    port: lines('import double from "double";', "export function twice(x: number): number {", "  return double(x);", "}"),
    decisions: [{ kind: "dependency", name: "double", version: "1.0.0", reason: "the port uses it" }],
    installed,
  });
  enable(unit, "m.py");
  assert.equal(call(unit, "c.py", pyCaller("m", "print(json.dumps(m.twice(21)))")), 42);
});

// The number that grows sits in a union, which the connection has to tell apart without its range.
const TOTAL: TypeDecl = { kind: "dict", keys: STR, values: { kind: "union", anyOf: [INT, NONE] }, ordered: true };

test("Python: a total that leaves the declared range in place reaches the caller", (t) => {
  const unit = gated(t, {
    language: "python",
    sources: { "m.py": lines("def add(cart, price):", '    if cart["total"] is not None:', '        cart["total"] += price', "    return price") },
    files: ["m.py"],
    targets: [fn("m.py", "add", [["cart", TOTAL], ["price", INT]], INT)],
    port: lines(
      "export function add(cart: Map<string, number | null>, price: number): number {",
      '  const total = cart.get("total");',
      "  if (total === undefined) {",
      '    const error = new Error("\'total\'");',
      '    error.name = "KeyError";',
      "    throw error;",
      "  }",
      "  if (total !== null) {",
      '    cart.set("total", total + price);',
      "  }",
      "  return price;",
      "}",
    ),
  });
  enable(unit, "m.py");
  const caller = pyCaller(
    "m",
    'cart = {"total": 900}',
    "kept = cart",
    "out = [m.add(cart, 900), kept['total']]",
    // The range still holds for what the caller passes in, also for what an earlier call left there.
    "try:",
    "    m.add(cart, 1)",
    "except TypeError as error:",
    "    out.append('min and max' in str(error))",
    "out.append(kept['total'])",
    "print(json.dumps(out))",
  );
  assert.deepEqual(call(unit, "cart.py", caller), [900, 1800, true, 1800]);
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

test("Python: an int that grew past the range of its union member stays an int", (t) => {
  const either: TypeDecl = { kind: "union", anyOf: [{ kind: "int", min: 0, max: 10 }, { kind: "float" }] };
  const cart: TypeDecl = { kind: "dict", keys: STR, values: either, ordered: true };
  const unit = gated(t, {
    language: "python",
    sources: { "m.py": lines("def settle(cart, n):", '    cart["n"] = n * 2') },
    files: ["m.py"],
    targets: [fn("m.py", "settle", [["cart", cart], ["n", { kind: "int", min: 0, max: 10 }]], { kind: "undefined" })],
    port: lines("export function settle(cart: Map<string, number>, n: number): void {", '  cart.set("n", n * 2);', "}"),
  });
  enable(unit, "m.py");
  const caller = pyCaller("m", "cart = {'whole': 50.0}", "m.settle(cart, 9)", "print(json.dumps([repr(v) for v in cart.values()]))");
  assert.deepEqual(call(unit, "settle.py", caller), ["50.0", "18"]);
});

/** The plan of the blocks for one JavaScript file whose target is `twice`. */
function planned(t: TestContext, source: string) {
  const root = mkdtempSync(join(tmpdir(), "ts-repack-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "m.mjs");
  write(path, source);
  const unit = join(root, "unit");
  return planJavaScript({ root, files: ["m.mjs"], file: "m.mjs", targets: ["twice"], kinds: [], path, port: join(unit, "src", "port.ts"), connect: join(unit, "connect.ts") });
}

test("JavaScript: a statement between comments on the line of the target is not taken for a comment", (t) => {
  const twice = "export let twice = (x) => x * 2;";
  for (const source of [
    lines(`${twice} /* first */ let kept = 1; /* second */`),
    lines(`${twice} /* first`, "second */ let kept = 1;"),
    lines(`${twice} /* a */ /* b */ kept(); // c`),
    // The same in front of a function, where the block goes above the first statement.
    lines("'a directive'; /* first */ kept(); /* second */", "export function twice(x) {", "  return x * 2;", "}"),
  ]) {
    assert.match(planned(t, source).problems.join("\n"), /same line/, source);
  }
  for (const [source, line] of [
    [lines(`${twice} /* first */ /* second */`, "let kept = 1;"), 1],
    [lines(`${twice} /* first`, "second */ // third", "let kept = 1;"), 2],
    [`${twice} /* at the end */`, 1],
  ] as const) {
    const plan = planned(t, source);
    assert.deepEqual(plan.problems, [], source);
    assert.deepEqual("blocks" in plan && plan.blocks.map((block) => block.line), [line], source);
  }
});

/** What `enable` finds for the exception names of `check` in `m.py`, with those names recorded. */
function places(t: TestContext, sources: Record<string, string>, recorded: string[]) {
  const root = mkdtempSync(join(tmpdir(), "ts-repack-places-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(sources)) {
    write(join(root, name), text);
  }
  const unit = { targets: [fn("m.py", "check", [["x", INT]], INT)], source: { root, files: Object.keys(sources) } };
  const found = analyzePython(root, unit as unknown as Parameters<typeof analyzePython>[1], "m.py", ["check"], { "m.py": recorded });
  return { problems: found.problems, places: found.exceptions["m.py"] ?? {} };
}

const checking = (head: string[], ...body: string[]): string => lines(...head, "", "", "def check(x):", ...body.map((line) => `    ${line}`), "    return x");
const own = (name: string): string[] => [`class ${name}(Exception):`, "    pass"];

test("Python: the class of an exception name is what the raise of the original means by it", (t) => {
  for (const [head, raised, kind, module] of [
    [["import shutil", "", "", ...own("Error")], "Error", "Error", null],
    [["import xml.etree.ElementTree", "", "", ...own("ParseError")], "ParseError", "ParseError", null],
    [own("TimeoutError"), "TimeoutError", "TimeoutError", null],
    [["import re", "import struct"], "struct.error", "error", "struct"],
    [["import socket", "", "", "class Other(Exception):", "    pass"], "socket.timeout", "TimeoutError", "socket"],
    [["import shutil", "from json import JSONDecodeError as Error"], 'Error("", "", 0)', "JSONDecodeError", "json"],
    [["import shutil", "import struct", "", "Failure = struct.error"], "Failure", "error", "struct"],
  ] as const) {
    const found = places(t, { "m.py": checking([...head], "if x < 0:", `    raise ${raised}`) }, [kind]);
    assert.deepEqual(found.problems, [], raised);
    assert.equal(found.places[kind]?.module, module, raised);
  }
  // A name no `raise` writes is one the standard library threw itself.
  const inside = places(t, { "m.py": checking(["import struct"], "struct.pack('b', x)") }, ["error"]);
  assert.deepEqual([inside.problems, inside.places["error"]?.module], [[], "struct"]);
});

test("Python: one name for two classes the original raises is still refused", (t) => {
  const two = (sources: Record<string, string>, name: string): void => {
    assert.match(places(t, sources, [name]).problems.join("\n"), new RegExp(`two classes are called ${name}\\b`), JSON.stringify(sources));
  };
  const other = lines(...own("Refused"), "", "", "def fail():", "    raise Refused()");
  two({ "m.py": checking(["import errors", "", "", ...own("Refused")], "if x < 0:", "    raise Refused()"), "errors.py": other }, "Refused");
  two({ "m.py": checking(["import errors", "", "Alias = errors.Refused", "", ...own("Refused")], "if x < 0:", "    raise Refused()", "if x > 9:", "    raise Alias()"), "errors.py": lines(...own("Refused")) }, "Refused");
  two({ "m.py": checking(own("TimeoutError"), "if x < 0:", "    raise TimeoutError()"), "other.py": lines("def fail():", "    raise TimeoutError()") }, "TimeoutError");
  two({ "m.py": checking(["import re", "import struct"], "if x < 0:", "    raise struct.error()", "if x > 9:", "    raise re.error('')") }, "error");
  // Where a `raise` does not say its class, another class of the name may be the one it throws.
  two({ "m.py": checking(["import errors", "", "", ...own("Refused"), "", "", "TABLE = [errors.Refused]"], "if x < 0:", "    raise Refused()", "if x > 9:", "    raise TABLE[0]()"), "errors.py": lines(...own("Refused")) }, "Refused");
  // A class made inside the function cannot be reached from the file.
  const local = places(t, { "m.py": checking(["import shutil"], "class Error(Exception):", "    pass", "if x < 0:", "    raise Error()") }, ["Error"]);
  assert.match(local.problems.join("\n"), /no class found for the exception Error/);
});

test("Python: own names beside the library's, and a source module loaded under another name", (t) => {
  const unit = gated(t, {
    language: "python",
    sources: {
      "pkg/__init__.py": "",
      "pkg/errors.py": lines(...own("Refused")),
      "pkg/m.py": lines(
        "import shutil",
        "",
        "",
        ...own("Error"),
        "",
        "",
        ...own("TimeoutError"),
        "",
        "",
        "def check(x):",
        "    if x == 0:",
        '        raise Error("zero")',
        "    if x == 1:",
        '        raise TimeoutError("one")',
        "    if x == 2:",
        "        from .errors import Refused",
        "",
        '        raise Refused("two")',
        "    return x",
      ),
    },
    files: ["pkg/m.py", "pkg/errors.py"],
    targets: [fn("pkg/m.py", "check", [["x", { kind: "int", min: 0, max: 5 }]], INT)],
    port: lines(
      "function failure(name: string, message: string): Error {",
      "  const error = new Error(message);",
      "  error.name = name;",
      "  return error;",
      "}",
      "export function check(x: number): number {",
      '  if (x === 0) throw failure("Error", "zero");',
      '  if (x === 1) throw failure("TimeoutError", "one");',
      '  if (x === 2) throw failure("Refused", "two");',
      "  return x;",
      "}",
    ),
  });
  enable(unit, "pkg/m.py");
  const caller = pyScript(
    // The caller has the file of `pkg.errors` as a module of another name.
    "import importlib.util",
    "spec = importlib.util.spec_from_file_location('elsewhere', sys.argv[1] + '/pkg/errors.py')",
    "sys.modules['elsewhere'] = loaded = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(loaded)",
    "from pkg import m",
    "out = []",
    "for value in (0, 1, 2):",
    "    try:",
    "        m.check(value)",
    "    except Exception as error:",
    "        out.append([type(error).__module__, type(error).__name__])",
    "print(json.dumps(out))",
  );
  assert.deepEqual(call(unit, "c.py", caller), [["pkg.m", "Error"], ["pkg.m", "TimeoutError"], ["elsewhere", "Refused"]]);
});

/** The problems of connecting `twice`, which throws `Coded`, an error class with that constructor body. */
function constructed(t: TestContext, body: string[], parent: string[] = []): string[] {
  const root = mkdtempSync(join(tmpdir(), "ts-repack-errors-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "m.mjs");
  const base = parent.length === 0 ? [] : ["class Base extends Error {", "  constructor(message) {", "    super(message);", ...parent.map((line) => `    ${line}`), "  }", "}"];
  const source = lines(
    ...base,
    `export class Coded extends ${parent.length === 0 ? "Error" : "Base"} {`,
    "  constructor(message) {",
    "    super(message);",
    "    this.name = 'Coded';",
    ...body.map((line) => `    ${line}`),
    "  }",
    "}",
    "export function twice(x) {",
    "  if (x < 0) throw new Coded('negative');",
    "  return x * 2;",
    "}",
  );
  write(path, source);
  const unit = join(root, "unit");
  return planJavaScript({ root, files: ["m.mjs"], file: "m.mjs", targets: ["twice"], kinds: ["Coded"], path, port: join(unit, "src", "port.ts"), connect: join(unit, "connect.ts") }).problems;
}

test("JavaScript: a constructor that only keeps the stack and the prototype is given back", (t) => {
  for (const [body, parent] of [
    [["Error.captureStackTrace(this, this.constructor);"]],
    [["Error.captureStackTrace(this);", "Object.setPrototypeOf(this, new.target.prototype);"]],
    [["Object.setPrototypeOf(this, Coded.prototype);"]],
    [["if (Error.captureStackTrace) {", "  Error.captureStackTrace(this, Coded);", "}"]],
    [["if (typeof Error.captureStackTrace === 'function') Error.captureStackTrace(this, Coded);"]],
    [["Object.setPrototypeOf(this, Coded.prototype);"], ["Object.setPrototypeOf(this, Base.prototype);"]],
    [[], ["Object.setPrototypeOf(this, new.target.prototype);"]],
  ]) {
    assert.deepEqual(constructed(t, body as string[], parent), [], JSON.stringify([body, parent]));
  }
});

test("JavaScript: a constructor that leaves something behind is still refused", (t) => {
  for (const [body, parent] of [
    [["this.code = 3;"]],
    [["Object.assign(this, { code: 3 });"]],
    [["Error.captureStackTrace(message);"]],
    [["Object.setPrototypeOf(this, TypeError.prototype);"]],
    [["Object.setPrototypeOf(this.cause, Coded.prototype);"]],
    [["if (message) Error.captureStackTrace(this, Coded);"]],
    [["if (Error.captureStackTrace) this.code = 3;"]],
    [["if (Error.captureStackTrace) Error.captureStackTrace(this);", "else this.code = 3;"]],
    // The parent's own prototype stays, so the instance is not one of the class that was thrown.
    [[], ["Object.setPrototypeOf(this, Base.prototype);"]],
  ]) {
    assert.match(constructed(t, body as string[], parent).join("\n"), /gives its instances more than a name/, JSON.stringify([body, parent]));
  }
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
