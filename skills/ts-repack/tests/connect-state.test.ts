// A module variable a target reads and code outside the target changes: references/engine.md sections 8 and 10.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { INT, WIDE, lines, fn, write, gated, cli, refused } from "./connect-helpers.ts";

const js = (source: string, port: string, extra: Record<string, string> = {}) => ({
  language: "javascript" as const,
  sources: { "m.mjs": source, ...extra },
  files: ["m.mjs", ...Object.keys(extra)],
  targets: [fn("m.mjs", "price", [["x", INT]], WIDE)],
  port,
});
const py = (source: string, port: string, extra: Record<string, string> = {}) => ({
  language: "python" as const,
  sources: { "m.py": source, ...extra },
  files: ["m.py", ...Object.keys(extra)],
  targets: [fn("m.py", "price", [["x", INT]], WIDE)],
  port,
});
const DOUBLE = lines("export function price(x: number): number {", "  return x * 2;", "}");
const price = (read: string): string => lines("export function price(x) {", `  return x * ${read};`, "}");
const pyPrice = (read: string): string[] => ["def price(x):", `    return x * ${read}`];

test("JavaScript: enable refuses a variable that code outside the target changes, and record and gate name it", (t) => {
  for (const [source, extra, name, line] of [
    [lines("let RATE = 2;", "export function setRate(rate) {", "  RATE = rate;", "}") + price("RATE"), {}, "RATE", 3],
    [lines("export const config = { rate: 2 };", "export function configure() {", "  config.rate = 3;", "}") + price("config.rate"), {}, "config", 3],
    [lines("const rates = [2];", "function add() {", "  rates.push(3);", "}", "export const api = { add };") + price("rates[0]"), {}, "rates", 3],
    [lines("const config = { rate: 2 };", "export function settings() {", "  return config;", "}") + price("config.rate"), {}, "config", 3],
    [lines("import { config } from './config.mjs';", "export function reset(rate) {", "  Object.assign(config, { rate });", "}") + price("config.rate"), { "config.mjs": lines("export const config = { rate: 2 };") }, "config", 3],
    [lines("export class Rates {", "  static rate = 2;", "}", "export function setRate() {", "  Rates.rate = 3;", "}") + price("Rates.rate"), {}, "Rates", 5],
  ] as const) {
    const unit = gated(t, js(source, DOUBLE, extra));
    const named = new RegExp(`price: .*\\b${name} can be changed .*m\\.mjs:${line}\\b`);
    assert.match(cli(["gate", unit.dir, "--seed", "2"]).stdout, named, source);
    assert.match(cli(["record", unit.dir, "--seed", "1", "--count", "30"]).stdout, named, source);
    assert.equal(cli(["gate", unit.dir, "--seed", "2"]).status, 0);
    assert.match(refused(unit, "enable", "m.mjs"), named, source);
  }
});

test("JavaScript: what nothing changes, a table the load fills and unrelated state connect, and enable names what the port keeps", (t) => {
  const source = lines(
    "export const config = { rate: 2 };",
    "export const UNIT = 1;",
    "export const FIXED = Object.freeze({ one: 1 });",
    "const table = {};",
    "for (const key of ['a']) table[key] = 1;",
    "['b'].forEach((key) => { table[key] = 1; });",
    "function fill() { table.c = 1; }",
    "fill();",
    "let hits = 0;",
    "export function count() {",
    "  hits += 1;",
    "  return hits;",
    "}",
    "export function describe() {",
    "  return JSON.stringify(config) + Object.keys(table).join(',') + config.rate;",
    "}",
  ) + price("config.rate * UNIT * FIXED.one * table.a");
  const unit = gated(t, js(source, DOUBLE));
  assert.doesNotMatch(cli(["gate", unit.dir, "--seed", "2"]).stdout, /can be changed/);
  const enabled = cli(["enable", unit.dir, "--file", "m.mjs"]);
  assert.equal(enabled.status, 0, enabled.stderr);
  const kept = enabled.stdout.split("\n").find((line) => line.includes("keeps its own")) ?? "";
  assert.match(kept, /\bconfig\b/);
  assert.match(kept, /\btable\b/);
  assert.doesNotMatch(kept, /UNIT|FIXED|hits/);
});

test("Python: enable refuses a variable that code outside the target changes, and record and gate name it", (t) => {
  for (const [source, extra, name, line] of [
    [lines("RATE = 2", "", "def set_rate(rate):", "    global RATE", "    RATE = rate", "", ...pyPrice("RATE")), {}, "RATE", 5],
    [lines("CONFIG = {'rate': 2}", "", "def configure():", "    CONFIG['rate'] = 3", "", ...pyPrice("CONFIG['rate']")), {}, "CONFIG", 4],
    [lines("RATES = [2]", "", "class Admin:", "    def add(self):", "        RATES.append(3)", "", ...pyPrice("RATES[0]")), {}, "RATES", 5],
    [lines("CONFIG = {'rate': 2}", "", "def settings():", "    return CONFIG", "", ...pyPrice("CONFIG['rate']")), {}, "CONFIG", 4],
    [lines("import config", "", "def reset(rate):", "    config.RATE = rate", "", ...pyPrice("config.RATE")), { "config.py": lines("RATE = 2") }, "RATE", 4],
    [lines("RATE = 2", "", "def load(rate=2):", "    global RATE", "    RATE = rate", "", "load()", "", ...pyPrice("RATE")), {}, "RATE", 5],
  ] as const) {
    const unit = gated(t, py(source, DOUBLE, extra));
    const named = new RegExp(`price: .*\\b${name} can be changed .*m\\.py:${line}\\b`);
    assert.match(cli(["gate", unit.dir, "--seed", "2"]).stdout, named, source);
    assert.match(cli(["record", unit.dir, "--seed", "1", "--count", "30"]).stdout, named, source);
    assert.equal(cli(["gate", unit.dir, "--seed", "2"]).status, 0);
    assert.match(refused(unit, "enable", "m.py"), named, source);
  }
});

test("Python: what nothing changes, a table the import fills and unrelated state connect, and enable names what the port keeps", (t) => {
  const source = lines(
    "TABLE = {}",
    "for key in ('a',):",
    "    TABLE[key] = 2",
    "",
    "def _fill():",
    "    TABLE['b'] = 1",
    "",
    "_fill()",
    "HITS = []",
    "",
    "def count():",
    "    HITS.append(1)",
    "    return len(HITS)",
    "",
    "def describe():",
    "    return ','.join(TABLE) + str(TABLE['a'])",
    "",
    ...pyPrice("TABLE['a']"),
  );
  const unit = gated(t, py(source, DOUBLE));
  assert.doesNotMatch(cli(["gate", unit.dir, "--seed", "2"]).stdout, /can be changed/);
  const enabled = cli(["enable", unit.dir, "--file", "m.py"]);
  assert.equal(enabled.status, 0, enabled.stderr);
  const kept = enabled.stdout.split("\n").find((line) => line.includes("keeps its own")) ?? "";
  assert.match(kept, /\bTABLE\b/);
  assert.doesNotMatch(kept, /HITS/);
});

test("Go: record and gate name a package variable that code outside the target changes", (t) => {
  const base = mkdtempSync(join(tmpdir(), "ts-repack-go-state-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "out", "u");
  write(join(base, "source", "go.mod"), "module example.test/m\n\ngo 1.23\n");
  write(
    join(base, "source", "m.go"),
    lines(
      "package m",
      "",
      "var rate = 2",
      "var fixed = []int{1}",
      "var hits int",
      "",
      "func SetRate(r int) { rate = r }",
      "func Count()        { hits++ }",
      "",
      "func Price(x int) int { return x * rate * fixed[0] }",
    ),
  );
  const unit = {
    schema: 1,
    unit: "u",
    language: "go",
    source: { root: "../../source", files: ["m.go"] },
    targets: [fn("m.go", "Price", [["x", INT]], { kind: "int" })],
    decisions: [],
  };
  write(join(dir, "unit.json"), `${JSON.stringify(unit)}\n`);
  write(join(dir, "package.json"), '{"private":true,"type":"module"}\n');
  write(join(dir, "src", "port.ts"), lines("export function Price(x: number): number {", "  return x * 2;", "}"));
  for (const args of [["record", dir, "--seed", "1", "--count", "30"], ["gate", dir, "--seed", "2"]]) {
    const { status, stdout, stderr } = cli(args);
    assert.equal(status, 0, `${args[0]}: ${stdout}${stderr}`);
    assert.match(stdout, /Price: .*\brate can be changed .*m\.go:7\b/, args[0]);
    assert.doesNotMatch(stdout, /fixed can be changed|hits can be changed|enable refuses/, args[0]);
  }
});

test("an expression of a thousand terms is read, and one too deep to read is named as such", (t) => {
  const sum = (terms: number): string => Array<string>(terms).fill("x").join(" + ");
  for (const [language, file, source, port] of [
    ["python", "m.py", ["def price(x):", `    return ${sum(1000)}`], ["export function price(x: number): number {", "  return x * 1000;", "}"]],
    ["javascript", "m.mjs", ["export function price(x) {", `  return ${sum(1000)};`, "}"], ["export function price(x: number): number {", "  return x * 1000;", "}"]],
  ] as const) {
    gated(t, { language, sources: { [file]: lines(...source) }, files: [file], targets: [fn(file, "price", [["x", INT]], WIDE)], port: lines(...port) });
  }
  const base = mkdtempSync(join(tmpdir(), "ts-repack-deep-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (const [file, head, tail] of [
    ["m.py", "def price(x):\n    return ", "\n"],
    ["m.mjs", "export function price(x) {\n  return ", ";\n}\n"],
  ] as const) {
    write(join(base, file), `${head}${sum(200_000)}${tail}`);
    const { status, stderr } = cli(["analyze", base, "--file", file]);
    assert.equal(status, 2, stderr.slice(-2000));
    assert.match(stderr, /nested too deeply/);
    assert.doesNotMatch(stderr, /Traceback|internal error/);
  }
});
