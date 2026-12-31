// What enable refuses, and what it takes that looks alike: references/engine.md section 10.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { analyzePython } from "../src/connect/python.ts";
import { INT, WIDE, type Unit, lines, fn, gated, enable, refused, JS_MATH, jsUnit, PY_MATH, pyUnit, ONE_PORT, failing, planned, places, checking, own, constructed, cli, STR } from "./connect-helpers.ts";

test("enable refuses a const function it cannot reassign", (t) => {
  const source = lines("export const twice = (x) => x * 2;", "export const quad = (x) => twice(twice(x));");
  const unit = jsUnit(t, source);
  refused(unit, "enable", "m.mjs");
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
    return analyzePython(base, unit, "m.py", ["twice"], { "m.py": {} }).problems;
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

test("JavaScript: enable refuses an error class it cannot give back", (t) => {
  const unit = (source: string, name: string, others: Record<string, string> = {}, port = failing(name)): Unit =>
    gated(t, {
      language: "javascript",
      sources: { "m.mjs": source, ...others },
      files: ["m.mjs", ...Object.keys(others)],
      targets: [fn("m.mjs", "check", [["x", INT]], INT)],
      port,
    });
  const check = (thrown: string): string => lines("export function check(x) {", `  if (x < 0) ${thrown};`, "  return x;", "}");
  const extra = unit(
    lines("class Coded extends Error {", "  constructor(message) {", "    super(message);", "    this.name = 'Coded';", "    this.code = 3;", "  }", "}") +
      check("throw new Coded('negative')"),
    "Coded",
    {},
    failing("Coded").replace("error.name = name;", "error.name = name;\n  Object.assign(error, { code: 3 });"),
  );
  assert.match(refused(extra, "enable", "m.mjs"), /Coded/);
  // A class that leaves its name out is known from the record, and is one class only while nothing
  // else is thrown under the name Error.
  const nameless = unit(
    lines("class Quiet extends Error {}") + check("throw x < -9 ? new Quiet('negative') : new Error('negative')"),
    "Error",
  );
  assert.match(refused(nameless, "enable", "m.mjs"), /two classes.*Error/);
  const unreachable = unit(lines("import { fail } from './errors.mjs';") + check("fail()"), "Hidden", {
    "errors.mjs": lines("class Hidden extends Error {", "  name = 'Hidden';", "}", "export function fail() {", "  throw new Hidden('negative');", "}"),
  });
  assert.match(refused(unreachable, "enable", "m.mjs"), /Hidden/);
});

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

test("Python: a raise on a line that coverage leaves out is read from the source", (t) => {
  const base = mkdtempSync(join(tmpdir(), "ts-repack-unrun-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  writeFileSync(join(base, "errors.py"), lines(...own("Refused")));
  writeFileSync(join(base, "m.py"), checking(["import errors", "", "", ...own("Refused")], "if x < 0:", "    raise Refused()", "if x > 10**9:", "    raise errors.Refused()"));
  const unit = { schema: 1 as const, unit: "u", language: "python" as const, source: { root: ".", files: ["m.py", "errors.py"] }, targets: [fn("m.py", "check", [["x", INT]], INT)], decisions: [] };
  // What a record that reached the first `raise` alone says.
  const kinds = { "m.py": { Refused: [{ name: "Refused", file: "m.py" }] } };
  const problems = (excluded: Record<string, number[]>): string => analyzePython(base, unit, "m.py", ["check"], kinds, excluded).problems.join("\n");
  assert.equal(problems({}), "");
  assert.match(problems({ "m.py": [12] }), /two classes are called Refused/);
  assert.equal(problems({ "m.py": [10] }), "");
});

test("JavaScript: a throw on a line that coverage leaves out is read from the source", (t) => {
  const source = lines("class Quiet extends Error {}", "export function twice(x) {", "  if (x > 1e9) throw new Quiet('far');", "  return x * 2;", "}");
  const unit = planned(t, source);
  assert.deepEqual(unit.problems, []);
  assert.match(planned(t, source, { "m.mjs": [3] }).problems.join("\n"), /Quiet does not put its name/);
});

test("a default of the original that the unit does not declare is told by record and gate, and refused by enable", (t) => {
  for (const [language, file, source] of [
    ["python", "m.py", lines("def tag(s, sep=','):", "    return s + sep")],
    ["javascript", "m.mjs", lines("export function tag(s, sep = ',') {", "  return s + sep;", "}")],
  ] as const) {
    const unit = gated(t, {
      language,
      sources: { [file]: source },
      files: [file],
      targets: [fn(file, "tag", [["s", STR], ["sep", STR]], STR)],
      port: lines("export function tag(s: string, sep: string): string {", "  return s + sep;", "}"),
    });
    const said = /tag: the original's `sep` has a default value.*optional: true/;
    for (const args of [["record", unit.dir, "--seed", "1", "--count", "30"], ["gate", unit.dir, "--seed", "2"]]) {
      const result = cli(args);
      assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
      assert.match(result.stdout, said, `${language} ${args[0]}`);
    }
    assert.match(refused(unit, "enable", file), said, language);
  }
});
