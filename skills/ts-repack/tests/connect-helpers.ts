// What the connect test files share: a unit folder that passed `record` and `gate`, and the callers of its original.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzePython } from "../src/connect/python.ts";
import { planJavaScript } from "../src/connect/javascript.ts";
import type { Target, TypeDecl } from "../src/schema.ts";

export const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
export const INT: TypeDecl = { kind: "int", min: -1000, max: 1000 };
// Results leave the range of the arguments.
export const WIDE: TypeDecl = { kind: "int" };
export const STR: TypeDecl = { kind: "string" };
export const NONE: TypeDecl = { kind: "null" };
export const INTS: TypeDecl = { kind: "list", items: INT };
export const ROWS: TypeDecl = { kind: "list", items: INTS };
export const COUNTS: TypeDecl = { kind: "dict", keys: STR, values: INT, ordered: true };
export type Unit = { base: string; root: string; dir: string };
export type Spec = {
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
export const lines = (...text: string[]): string => `${text.join("\n")}\n`;
export function fn(file: string, name: string, params: [string, TypeDecl][], returns: TypeDecl): Target {
  return { name, file, params: params.map(([param, type]) => ({ name: param, type })), returns };
}
export function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
export function cli(args: string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8", timeout: 120_000 });
}
/** A unit folder whose port passed `record` and `gate`. */
export function gated(t: TestContext, spec: Spec): Unit {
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
export function gate(dir: string): void {
  const result = cli(["gate", dir, "--seed", "2"]);
  assert.equal(result.status, 0, `gate: ${result.stdout}${result.stderr}`);
}
export function enable(unit: Unit, file: string): void {
  const result = cli(["enable", unit.dir, "--file", file]);
  assert.equal(result.status, 0, `enable: ${result.stdout}${result.stderr}`);
}
export function disable(unit: Unit, file: string): void {
  const result = cli(["disable", unit.dir, "--file", file]);
  assert.equal(result.status, 0, `disable: ${result.stdout}${result.stderr}`);
}
/** Every file and link under the unit's base folder with its bytes. */
export function snapshot(unit: Unit): [string, string][] {
  return readdirSync(unit.base, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry): [string, string] => {
      const path = join(entry.parentPath, entry.name);
      return [path, readFileSync(path, "base64")];
    })
    .sort(([a], [b]) => (a < b ? -1 : 1));
}
/** The command exits 2 for a reason of its own and writes nothing. */
export function refused(unit: Unit, command: "enable" | "disable", file: string): string {
  const before = snapshot(unit);
  const result = cli([command, unit.dir, "--file", file]);
  assert.equal(result.status, 2, `${command}: ${result.stdout}${result.stderr}`);
  assert.doesNotMatch(result.stderr, /^not implemented/);
  assert.notEqual(result.stderr, "", "a refusal gives its reason");
  assert.deepEqual(snapshot(unit), before);
  return result.stderr;
}
export function editPort(unit: Unit, from: string, to: string): void {
  const path = join(unit.dir, "src", "port.ts");
  const text = readFileSync(path, "utf8");
  assert.ok(text.includes(from), `port has no ${from}`);
  writeFileSync(path, text.replace(from, to));
}
/** Writes a caller outside the source and unit folders, runs it, and returns the JSON line it prints last. */
export function call(unit: Unit, name: string, text: string): unknown {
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
export function pyCaller(module: string, ...body: string[]): string {
  return lines("import json, sys", "sys.path.insert(0, sys.argv[1])", `import ${module} as m`, ...body);
}
/** Live node processes whose command line names the unit folder. */
export function nodeProcesses(unit: Unit): string[] {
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
export async function ended(unit: Unit): Promise<void> {
  const deadline = Date.now() + 5000;
  while (nodeProcesses(unit).length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(nodeProcesses(unit), []);
}
export const JS_MATH = lines(
  "export function twice(x) {",
  "  return x * 2;",
  "}",
  "",
  "export function quad(x) {",
  "  return twice(twice(x));",
  "}",
);
export const JS_MATH_PORT = lines(
  "export function twice(x: number): number {",
  "  return x * 2;",
  "}",
  "export function quad(x: number): number {",
  "  return twice(twice(x));",
  "}",
);
export function jsUnit(t: TestContext, source = JS_MATH): Unit {
  return gated(t, {
    language: "javascript",
    sources: { "m.mjs": source },
    files: ["m.mjs"],
    targets: [fn("m.mjs", "twice", [["x", INT]], WIDE), fn("m.mjs", "quad", [["x", INT]], WIDE)],
    port: JS_MATH_PORT,
  });
}
export const PY_MATH = lines("def twice(x):", "    return x * 2", "", "", "def quad(x):", "    return twice(twice(x))");
export function pyUnit(t: TestContext, source = PY_MATH): Unit {
  return gated(t, {
    language: "python",
    sources: { "m.py": source },
    files: ["m.py"],
    targets: [fn("m.py", "twice", [["x", INT]], WIDE), fn("m.py", "quad", [["x", INT]], WIDE)],
    port: JS_MATH_PORT,
  });
}
export const JS_CALLER = lines(
  "const m = await import(`${process.argv[2]}/m.mjs`);",
  "console.log(JSON.stringify([m.twice(5), m.quad(5)]));",
);
export const PY_CALLER = pyCaller("m", "print(json.dumps([m.twice(5), m.quad(5)]))");
/** A caller script that sees the unit's source folder and can find the resident node processes. */
export function pyScript(...body: string[]): string {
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
/** Runs an original file as a script and returns what it printed. */
export function script(unit: Unit, file: string, ...args: string[]): string {
  const path = join(unit.root, file);
  const python = file.endsWith(".py");
  const result = spawnSync(python ? "python3" : process.execPath, [...(python ? ["-B"] : []), path, ...args], {
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `script: ${result.stdout}${result.stderr}`);
  return result.stdout.trim();
}
export const TRIPLE: [string, string] = ["return x * 2;", "return x * 3;"];
export const ONE_PORT = lines("export function twice(x: number): number {", "  return x * 2;", "}");
export const failing = (name: string): string =>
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
// The number that grows sits in a union, which the connection has to tell apart without its range.
export const TOTAL: TypeDecl = { kind: "dict", keys: STR, values: { kind: "union", anyOf: [INT, NONE] }, ordered: true };
/** The plan of the blocks for one JavaScript file whose target is `twice`. */
export function planned(t: TestContext, source: string, excluded: Record<string, number[]> = {}) {
  const root = mkdtempSync(join(tmpdir(), "ts-repack-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "m.mjs");
  write(path, source);
  const unit = join(root, "unit");
  return planJavaScript({ root, files: ["m.mjs"], file: "m.mjs", targets: ["twice"], kinds: {}, excluded, path, port: join(unit, "src", "port.ts"), connect: join(unit, "connect.ts") });
}
/** What `enable` finds for the exception names of `check` in `m.py`, with those names recorded. */
export function places(t: TestContext, sources: Record<string, string>, recorded: string[]) {
  const root = mkdtempSync(join(tmpdir(), "ts-repack-places-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(sources)) {
    write(join(root, name), text);
  }
  const unit = { targets: [fn("m.py", "check", [["x", INT]], INT)], source: { root, files: Object.keys(sources) } };
  const found = analyzePython(root, unit as unknown as Parameters<typeof analyzePython>[1], "m.py", ["check"], { "m.py": Object.fromEntries(recorded.map((name) => [name, []])) });
  return { problems: found.problems, places: found.exceptions["m.py"] ?? {} };
}
export const checking = (head: string[], ...body: string[]): string => lines(...head, "", "", "def check(x):", ...body.map((line) => `    ${line}`), "    return x");
export const own = (name: string): string[] => [`class ${name}(Exception):`, "    pass"];
/** The problems of connecting `twice`, which throws `Coded`, an error class with that constructor body. */
export function constructed(t: TestContext, body: string[], parent: string[] = []): string[] {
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
  // What `record` would say of the class: the file and where its text ends.
  const thrown = { name: "Coded", file: "m.mjs", end: source.indexOf("}\nexport function twice") + 1 };
  return planJavaScript({ root, files: ["m.mjs"], file: "m.mjs", targets: ["twice"], kinds: { Coded: [thrown] }, excluded: {}, path, port: join(unit, "src", "port.ts"), connect: join(unit, "connect.ts") }).problems;
}
