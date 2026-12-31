// Python recorder: references/engine.md sections 2, 4, 7 and 8.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { text } from "node:stream/consumers";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { getRecorder } from "../src/lang/index.ts";
import { WorkerProcess } from "../src/protocol.ts";
import { analysisLimits } from "../src/lang/limits.ts";
import type { AnalyzedFunction, Call, Effect, RunResult } from "../src/lang/types.ts";
import type { Encoded, Observation, Target, TypeDecl, Unit } from "../src/schema.ts";

const recorder = await getRecorder("python");

const INT: TypeDecl = { kind: "int" };
const FLOAT: TypeDecl = { kind: "float" };
const STR: TypeDecl = { kind: "string" };
const NONE: TypeDecl = { kind: "null" };
const BOOL: TypeDecl = { kind: "bool" };
const BIGINT: TypeDecl = { kind: "bigint" };
const BYTES: TypeDecl = { kind: "bytes" };
const INTS: TypeDecl = { kind: "list", items: INT };
const STRS: TypeDecl = { kind: "list", items: STR };
const COUNTS: TypeDecl = { kind: "dict", keys: STR, values: INT, ordered: true };

type Project = { root: string; unitDir: string; files: string[] };
type Options = { hashSeed?: number; coverage?: boolean; timeoutMs?: number; memoryMb?: number };

function project(t: TestContext, sources: Record<string, string>): Project {
  const base = mkdtempSync(join(tmpdir(), "ts-repack-python-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "source");
  const unitDir = join(base, "out", "u");
  mkdirSync(unitDir, { recursive: true });
  for (const [name, text] of Object.entries(sources)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return { root, unitDir, files: Object.keys(sources) };
}

/** Every path under the source root with the bytes of each file. */
function snapshot(root: string): [string, string | null][] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry): [string, string | null] => {
      const path = join(entry.parentPath, entry.name);
      return [path, entry.isFile() ? readFileSync(path, "base64") : null];
    })
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

function fn(name: string, params: TypeDecl[], returns: TypeDecl, file = "m.py"): Target {
  return { name, file, params: params.map((type, index) => ({ name: `p${index}`, type })), returns };
}

function calls(target: string, ...argLists: Encoded[][]): Call[] {
  return argLists.map((args, index) => ({ id: `${target}-${String(index + 1).padStart(4, "0")}`, target, args }));
}

function run(source: Project, targets: Target[], list: Call[], options: Options = {}): Promise<RunResult> {
  const unit: Unit = {
    schema: 1,
    unit: "u",
    language: "python",
    source: { root: "../../source", files: source.files },
    targets,
    decisions: [],
  };
  return recorder.run({
    unit,
    unitDir: source.unitDir,
    sourceRoot: source.root,
    calls: list,
    hashSeed: 0,
    coverage: false,
    timeoutMs: 5000,
    memoryMb: 1024,
    ...options,
  });
}

async function observe(source: Project, targets: Target[], list: Call[], options: Options = {}): Promise<Observation[]> {
  const result = await run(source, targets, list, options);
  assert.deepEqual(
    result.results.map((item) => item.id),
    list.map((item) => item.id),
  );
  return result.results.map((item) => item.observation);
}

type Direct = { observation: Observation; effects: Effect[] };

/**
 * Drives `harness.py` itself. The recorder never starts it for a source whose syntax shows an
 * effect, so this is how the protection of the worker is tested. Every path the fixtures touch
 * lies in the temporary folder of the project.
 */
async function direct(source: Project, targets: Target[], list: Call[]): Promise<{ load?: string; calls: Direct[] }> {
  const scratch = mkdtempSync(join(dirname(source.root), "scratch-"));
  const script = fileURLToPath(new URL("../src/lang/python/harness.py", import.meta.url));
  const child = spawn("python3", ["-B", "-P", script, "1024"], {
    cwd: scratch,
    env: { PATH: process.env["PATH"], HOME: scratch, TMPDIR: scratch, LANG: "C.UTF-8" },
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    timeout: 20_000,
  });
  const load = { op: "load", nonce: "n", language: "python", root: source.root, files: source.files, targets, coverage: false };
  const requests = [load, ...list.map((call) => ({ op: "call", ...call })), { op: "end" }];
  child.stdin?.on("error", () => {});
  child.stdin?.end(requests.map((request) => `${JSON.stringify(request)}\n`).join(""));
  const output = await text(child.stdio[3] as Readable);
  const replies = output
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Direct & { op: string; message?: string });
  return {
    ...(replies[0]?.op === "error" ? { load: replies[0].message ?? "" } : {}),
    calls: replies.filter((reply) => reply.op === "result"),
  };
}

function byName(functions: AnalyzedFunction[], name: string): AnalyzedFunction {
  const found = functions.find((item) => item.name === name);
  assert.ok(found, `analyze did not list ${name}`);
  return found;
}

function kindsOf(effects: Effect[], target: string): Set<Effect["kind"]> {
  return new Set(effects.filter((effect) => effect.target === target).map((effect) => effect.kind));
}

function lineOf(text: string, fragment: string): number {
  const index = text.split("\n").findIndex((line) => line.includes(fragment));
  assert.notEqual(index, -1, `fixture has no line with ${fragment}`);
  return index + 1;
}

test("analyze reads parameter and return types from annotations", async (t) => {
  const source = project(t, {
    "m.py": `from typing import Optional

def scalars(a: bool, b: int, c: float, d: str, e: bytes, f: bytearray) -> None:
    pass

def containers(a: list[int], b: tuple[int, str], c: tuple[int, ...], d: dict[str, int], e: set[str], f: frozenset[int]) -> Optional[int]:
    return None

def union(a: str | None, b=3) -> int:
    return b
`,
  });
  const functions = await recorder.analyze(source.root, source.files);
  const scalars = byName(functions, "scalars");
  assert.deepEqual(
    scalars.params.map((param) => param.type),
    [BOOL, INT, FLOAT, STR, BYTES, { kind: "bytes", mutable: true }],
  );
  assert.deepEqual(scalars.returns, NONE);
  assert.equal(scalars.unsupported, null);
  assert.equal(scalars.file, "m.py");
  assert.equal(scalars.line, 3);

  const containers = byName(functions, "containers");
  assert.deepEqual(
    containers.params.map((param) => param.type),
    [
      INTS,
      { kind: "tuple", items: [INT, STR] },
      { kind: "list", items: INT, tuple: true },
      COUNTS,
      { kind: "set", items: STR },
      { kind: "set", items: INT, frozen: true },
    ],
  );
  assert.deepEqual(containers.returns, { kind: "union", anyOf: [INT, NONE] });

  assert.deepEqual(byName(functions, "union").params, [
    { name: "a", type: { kind: "union", anyOf: [STR, NONE] } },
    { name: "b", type: null, optional: true },
  ]);
});

test("analyze gives unsupported reasons and the constants of reachable functions", async (t) => {
  const source = project(t, {
    "m.py": `def gen(a: int):
    yield a

async def later(a: int) -> int:
    return a

def variadic(*a: int) -> int:
    return 0

def keyword(*, a: int) -> int:
    return a

def positional(a: int = 1, /) -> int:
    return a

def helper(a: int) -> str:
    return "over" if a > 41 else ""

def entry(a: int) -> str:
    return helper(a)
`,
  });
  const functions = await recorder.analyze(source.root, source.files);
  for (const name of ["gen", "later", "variadic", "keyword", "positional"]) {
    assert.ok(byName(functions, name).unsupported, `${name} must be unsupported`);
  }
  const { constants, unsupported } = byName(functions, "entry");
  assert.equal(unsupported, null);
  assert.ok(constants.includes(41) && constants.includes("over"), JSON.stringify(constants));
});

test("integers and floats stay distinct in both directions", async (t) => {
  const source = project(t, {
    "m.py": `def kind(x: float) -> str:
    return type(x).__name__

def whole(x: int) -> float:
    return float(x) if x else 1

def echo(x: float) -> float:
    return x
`,
  });
  const got = await observe(source, [fn("kind", [FLOAT], STR), fn("whole", [INT], FLOAT), fn("echo", [FLOAT], FLOAT)], [
    ...calls("kind", [{ $float: "2" }], [0.5]),
    ...calls("whole", [2], [0]),
    ...calls("echo", [{ $float: "-0" }], [{ $float: "NaN" }], [{ $float: "-Infinity" }], [{ $float: "1e+300" }]),
  ]);
  assert.deepEqual(got, [
    { ok: true, value: "float" },
    { ok: true, value: "float" },
    { ok: true, value: { $float: "2" } },
    { ok: true, value: 1 },
    { ok: true, value: { $float: "-0" } },
    { ok: true, value: { $float: "NaN" } },
    { ok: true, value: { $float: "-Infinity" } },
    { ok: true, value: { $float: "1e+300" } },
  ]);
});

test("big integers are exact and out-of-range values are unsupported, not rounded", async (t) => {
  const source = project(t, {
    "m.py": `def square(x: int) -> int:
    return x * x
`,
  });
  const exact = await observe(source, [fn("square", [BIGINT], BIGINT)], calls("square", [{ $bigint: "18446744073709551617" }], [{ $bigint: "3" }]));
  assert.deepEqual(exact, [
    { ok: true, value: { $bigint: "340282366920938463500268095579187314689" } },
    { ok: true, value: { $bigint: "9" } },
  ]);

  const bounded: TypeDecl = { kind: "int", min: 0 };
  const refused = await observe(source, [fn("square", [bounded], INT)], calls("square", [2 ** 30], [-1]));
  for (const [index, path] of [/^value/, /^args/].entries()) {
    const observation = refused[index];
    assert.ok(observation);
    assert.deepEqual(Object.keys(observation).sort(), ["ok", "unsupported"]);
    assert.equal(observation.ok, false);
    assert.match(observation.unsupported ?? "", path);
  }
});

test("dictionaries keep insertion order, including integer-like keys", async (t) => {
  const source = project(t, {
    "m.py": `def add(d: dict[str, int]) -> dict[str, int]:
    out = dict(d)
    out["1"] = len(out)
    return out
`,
  });
  const got = await observe(source, [fn("add", [COUNTS], COUNTS)], calls("add", [{ $dict: [["b", 1], ["10", 2], ["__proto__", 3], ["2", 4]] }]));
  assert.deepEqual(got, [{ ok: true, value: { $dict: [["b", 1], ["10", 2], ["__proto__", 3], ["2", 4], ["1", 4]] } }]);
});

test("tuples, sets and bytes arrive as Python types and are encoded by their markers", async (t) => {
  const source = project(t, {
    "m.py": `def names(a: tuple[int, str], b: tuple[int, ...], c: set[int], d: frozenset[int], e: bytes, f: bytearray) -> list[str]:
    return [type(v).__name__ for v in (a, b, c, d, e, f)]

def pair(a: int) -> tuple[int, str]:
    return (a, str(a))

def many(a: int) -> tuple[int, ...]:
    return tuple(range(a))

def members(a: list[int]) -> set[int]:
    return set(a)

def raw(a: bytes) -> bytes:
    return a + b"\\xff"
`,
  });
  const many: TypeDecl = { kind: "list", items: INT, tuple: true };
  const set: TypeDecl = { kind: "set", items: INT };
  const params: TypeDecl[] = [
    { kind: "tuple", items: [INT, STR] },
    many,
    set,
    { kind: "set", items: INT, frozen: true },
    BYTES,
    { kind: "bytes", mutable: true },
  ];
  const got = await observe(
    source,
    [fn("names", params, STRS), fn("pair", [INT], { kind: "tuple", items: [INT, STR] }), fn("many", [INT], many), fn("members", [INTS], set), fn("raw", [BYTES], BYTES)],
    [
      ...calls("names", [{ $tuple: [1, "a"] }, { $tuple: [1] }, { $set: [1] }, { $set: [1] }, { $bytes: "AA==" }, { $bytes: "AA==" }]),
      ...calls("pair", [7]),
      ...calls("many", [3]),
      ...calls("members", [[2, 10, 2, 1]]),
      ...calls("raw", [{ $bytes: "AA==" }]),
    ],
  );
  assert.deepEqual(got, [
    { ok: true, value: ["tuple", "tuple", "set", "frozenset", "bytes", "bytearray"] },
    { ok: true, value: { $tuple: [7, "7"] } },
    { ok: true, value: { $tuple: [0, 1, 2] } },
    { ok: true, value: { $set: [1, 10, 2] } },
    { ok: true, value: { $bytes: "AP8=" } },
  ]);
});

/** The class the recorder writes beside an exception that is of the language itself. */
const builtin = (name: string) => ({ name, module: "builtins", lost: [] });

test("exceptions keep the class name and str(), and output is captured per call", async (t) => {
  const source = project(t, {
    "m.py": `import sys

class RateError(Exception):
    pass

def fail(which: str) -> str:
    if which == "value":
        raise ValueError("rate out of range")
    if which == "key":
        return {}["missing"]
    if which == "own":
        raise RateError("bad rate")
    print("hi")
    sys.stderr.write("no")
    return which
`,
  });
  const got = await observe(source, [fn("fail", [STR], STR)], calls("fail", ["value"], ["key"], ["own"], ["ok"], ["ok"]));
  const printed: Observation = { ok: true, value: "ok", stdout: "aGkK", stderr: "bm8=" };
  assert.deepEqual(got, [
    { ok: false, error: { kind: "ValueError", message: "rate out of range", class: builtin("ValueError") } },
    { ok: false, error: { kind: "KeyError", message: "'missing'", class: builtin("KeyError") } },
    { ok: false, error: { kind: "RateError", message: "bad rate", class: { name: "RateError", file: "m.py", lost: [] } } },
    printed,
    printed,
  ]);
});

test("in-place changes of arguments are observed, also when the call raises", async (t) => {
  const source = project(t, {
    "m.py": `def order(xs: list[int], keep: list[int]) -> None:
    xs.sort()

def partial(xs: list[int]) -> None:
    xs.append(9)
    raise ValueError("late")
`,
  });
  const got = await observe(source, [fn("order", [INTS, INTS], NONE), fn("partial", [INTS], NONE)], [
    ...calls("order", [[3, 1, 2], [2, 1]], [[1, 2], [2, 1]]),
    ...calls("partial", [[1]]),
  ]);
  assert.deepEqual(got, [
    { ok: true, value: null, argsAfter: [[1, 2, 3], [2, 1]] },
    { ok: true, value: null },
    { ok: false, error: { kind: "ValueError", message: "late", class: builtin("ValueError") }, argsAfter: [[1, 9]] },
  ]);
});

test("returning an argument object is distinguished from returning a copy", async (t) => {
  const source = project(t, {
    "m.py": `def same(xs: list[int]) -> list[int]:
    return xs

def copy(xs: list[int]) -> list[int]:
    return list(xs)

def swap(xs: list[list[int]]) -> None:
    xs[0], xs[1] = xs[1], xs[0]
`,
  });
  const nested: TypeDecl = { kind: "list", items: INTS };
  const got = await observe(source, [fn("same", [INTS], INTS), fn("copy", [INTS], INTS), fn("swap", [nested], NONE)], [
    ...calls("same", [[1]]),
    ...calls("copy", [[1]]),
    ...calls("swap", [[[1], [2]]]),
  ]);
  assert.deepEqual(got, [
    { ok: true, value: [1], identity: [[["value"], ["args", 0]]] },
    { ok: true, value: [1] },
    {
      ok: true,
      value: null,
      argsAfter: [[[2], [1]]],
      identity: [
        [["args", 0, 0], ["args", 0, 1]],
        [["args", 0, 1], ["args", 0, 0]],
      ],
    },
  ]);
});

test("an omitted argument uses the source default", async (t) => {
  const source = project(t, {
    "m.py": `def join(a: str, sep: str = "-", end: str = ".") -> str:
    return a + sep + end
`,
  });
  const target: Target = {
    name: "join",
    file: "m.py",
    params: [
      { name: "a", type: STR },
      { name: "sep", type: STR, optional: true },
      { name: "end", type: STR, optional: true },
    ],
    returns: STR,
  };
  const omitted: Encoded = { $omitted: true };
  const got = await observe(source, [target], calls("join", ["a", omitted, omitted], ["a", omitted, "!"], ["a", "+", omitted]));
  assert.deepEqual(got, [
    { ok: true, value: "a-." },
    { ok: true, value: "a-!" },
    { ok: true, value: "a+." },
  ]);
});

test("the hash seed reaches the source, so seed-dependent output can be detected", async (t) => {
  const source = project(t, {
    "m.py": `def unique(xs: list[str]) -> list[str]:
    return list(set(xs))
`,
  });
  const words = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "iota", "kappa", "lambda", "mu"];
  const orderFor = async (hashSeed: number) => {
    const got = await observe(source, [fn("unique", [STRS], STRS)], calls("unique", [words]), { hashSeed });
    return JSON.stringify(got);
  };
  assert.equal(await orderFor(1), await orderFor(1));
  assert.notEqual(await orderFor(1), await orderFor(2));
});

test("file, process and environment access is reported, also through a helper", async (t) => {
  const source = project(t, {
    "m.py": `import os
import subprocess

def _save(path: str) -> None:
    with open(path, "w") as out:
        out.write("x")

def write(path: str) -> int:
    _save(path)
    return 1

def spawn(a: int) -> int:
    subprocess.run(["true"], check=True)
    return a

def read_env(a: str) -> str:
    return os.environ.get(a, "")

def set_env(a: str) -> str:
    os.environ["TS_REPACK_PROBE"] = a
    return a
`,
  });
  const targets = [fn("write", [STR], INT), fn("spawn", [INT], INT), fn("read_env", [STR], STR), fn("set_env", [STR], STR)];
  const expected: [string, Effect["kind"]][] = [
    ["write", "fs"],
    ["spawn", "process"],
    ["read_env", "env"],
    ["set_env", "env"],
  ];
  // With no call at all the findings can only come from the AST.
  const { effects } = await run(source, targets, []);
  for (const [name, kind] of expected) {
    assert.ok(kindsOf(effects, name).has(kind), `${name}: ${kind} in ${JSON.stringify(effects)}`);
  }
});

test("the audit hook reports file access that the AST cannot name", async (t) => {
  const source = project(t, {
    "m.py": `import builtins

def hidden(path: str) -> int:
    with getattr(builtins, "op" + "en")(path, "w") as out:
        out.write("x")
    return 1
`,
  });
  const path = join(source.unitDir, "written.txt");
  const { calls: got } = await direct(source, [fn("hidden", [STR], INT)], calls("hidden", [path]));
  const effects = got[0]?.effects ?? [];
  assert.ok(
    effects.some((effect) => effect.target === "hidden" && effect.kind === "fs" && effect.via === "runtime"),
    JSON.stringify(effects),
  );
  assert.equal(existsSync(path), false, "a write outside the working folder of the worker went through");
});

test("module variables that change or escape are module-state", async (t) => {
  const source = project(t, {
    "m.py": `COUNT = 0
STATS = {"n": 0}

def bump(stats):
    stats["n"] += 1

def rebind(a: int) -> int:
    global COUNT
    COUNT += 1
    return a

def by_argument(a: int) -> int:
    bump(STATS)
    return a

def by_alias(a: int) -> int:
    alias = STATS
    alias["n"] += 1
    return a

def by_return(a: int) -> dict[str, int]:
    return STATS

def on_function(a: int) -> int:
    on_function.calls = a
    return a

def default_list(x: int, acc: list[int] = []) -> int:
    acc.append(x)
    return len(acc)

def keyword_default(x: int) -> int:
    return _collect(x)

def _collect(x, *, seen={}):
    seen[x] = True
    return len(seen)
`,
  });
  const names = ["rebind", "by_argument", "by_alias", "by_return", "on_function", "default_list", "keyword_default"];
  const targets = names.map((name) => fn(name, [INT], name === "by_return" ? COUNTS : INT));
  const list = names.flatMap((name) => calls(name, name === "default_list" ? [1, { $omitted: true }] : [1]));
  targets[5] = {
    name: "default_list",
    file: "m.py",
    params: [
      { name: "x", type: INT },
      { name: "acc", type: INTS, optional: true },
    ],
    returns: INT,
  };
  // Sure changes are seen in the source and keep the original from running.
  const sure = await run(source, targets, list);
  assert.equal(sure.executed, false);
  for (const name of ["rebind", "on_function", "default_list", "keyword_default"]) {
    assert.ok(kindsOf(sure.effects, name).has("module-state"), `${name}: ${JSON.stringify(sure.effects)}`);
  }
  // What a helper or an alias does shows in the comparison; a value that is only returned does not change.
  const rest = ["by_argument", "by_alias", "by_return"];
  const ran = await run(
    source,
    targets.filter((target) => rest.includes(target.name)),
    list.filter((call) => rest.includes(call.target)),
  );
  assert.equal(ran.executed, true);
  assert.deepEqual(rest.map((name) => kindsOf(ran.effects, name).has("module-state")), [true, true, false]);
});

test("pure code, argument changes and read-only module tables have no effects", async (t) => {
  const source = project(t, {
    "m.py": `import json
import math
import re

LIMIT = 10
TABLE = {"a": 1}

def pure(xs: list[int], key: str) -> str:
    seen = []
    for x in xs:
        seen.append(math.floor(x / LIMIT))
    xs.reverse()
    found = TABLE.get(key, 0) if key in TABLE else TABLE.get("a")
    return json.dumps([seen, found, re.sub("a+", "b", key)])
`,
  });
  const { effects, results } = await run(source, [fn("pure", [INTS, STR], STR)], calls("pure", [[11, 2], "aa"]));
  assert.equal(results[0]?.observation.ok, true);
  assert.deepEqual(effects, []);
});

test("coverage reports missed lines and branches of the target and what it reaches", async (t) => {
  const text = `def _scale(x: int) -> int:
    if x > 100:
        return x // 100
    return x

def sign(x: int) -> str:
    if x < 0:
        return "negative"
    return str(_scale(x))

def clamp(x: int) -> int:
    if x > 5:
        x = 5
    return x

def unrelated(x: int) -> int:
    return x + 1
`;
  const source = project(t, { "m.py": text });
  const targets = [fn("sign", [INT], STR), fn("clamp", [INT], INT)];
  const partial = await run(source, targets, [...calls("sign", [1]), ...calls("clamp", [9])], { coverage: true });
  const missed = (line: string) => partial.gaps.filter((gap) => gap.line === lineOf(text, line));
  assert.ok(missed('return "negative"').some((gap) => gap.target === "sign" && gap.what === "line" && gap.file === "m.py"));
  assert.ok(missed("return x // 100").some((gap) => gap.target === "sign" && gap.what === "line"));
  assert.ok(missed("if x > 5:").some((gap) => gap.target === "clamp" && gap.what === "branch"), JSON.stringify(partial.gaps));
  assert.deepEqual(missed("return x + 1"), []);

  const full = await run(source, targets, [...calls("sign", [-1], [1], [101]), ...calls("clamp", [9], [1])], { coverage: true });
  assert.deepEqual(full.gaps, []);
});

test("coverage does not ask for the body of a declaration that typing.overload decorates", async (t) => {
  const text = `import typing
import typing_extensions as te
from typing import overload
from typing_extensions import overload as alias

@overload
def double(x: int) -> int:
    ...

@typing.overload
def double(x: str) -> str:
    "a docstring"
    raise NotImplementedError

@te.overload
def double(x: bytes) -> bytes: ...

@alias
def double(x: list) -> list:
    return []

def double(x):
    return x * 2

def earlier(x: int) -> int:
    return -x

def earlier(x: int) -> int:
    return x
`;
  const source = project(t, { "m.py": text });
  const targets = [fn("double", [INT], INT), fn("earlier", [INT], INT)];
  const covered = await run(source, targets, [...calls("double", [1]), ...calls("earlier", [1])], { coverage: true });
  // A plain `def` of the same name before the last one is still asked for.
  assert.deepEqual([...new Set(covered.gaps.map((gap) => gap.line))], [lineOf(text, "return -x")]);
});

test("coverage asks for the body where the decorator is not the overload of typing", async (t) => {
  const text = `def overload(function):
    return function

@overload
def double(x: int) -> int:
    return -x

def double(x):
    return x * 2
`;
  const source = project(t, { "m.py": text });
  const covered = await run(source, [fn("double", [INT], INT)], calls("double", [1]), { coverage: true });
  assert.ok(covered.gaps.some((gap) => gap.line === lineOf(text, "return -x")), JSON.stringify(covered.gaps));
});

test("relative imports work and nothing is left in the source folder", async (t) => {
  const source = project(t, {
    "shop/__init__.py": "",
    "shop/tax.py": `def rate(x: int) -> int:
    return x * 2
`,
    "shop/pricing.py": `from .tax import rate

def total(x: int) -> int:
    return rate(x) + 1
`,
  });
  const before = snapshot(source.root);
  const functions = await recorder.analyze(source.root, source.files);
  assert.equal(byName(functions, "total").file, "shop/pricing.py");
  const result = await run(source, [fn("total", [INT], INT, "shop/pricing.py")], calls("total", [4]), { coverage: true });
  assert.deepEqual(result.results[0]?.observation, { ok: true, value: 9 });
  assert.deepEqual(result.effects, []);
  assert.deepEqual(snapshot(source.root), before);
});

test("timeouts, crashes and resource errors are recorded and later calls still run", async (t) => {
  const source = project(t, {
    "m.py": `def act(mode: str) -> str:
    if mode == "loop":
        while True:
            pass
    if mode == "exit":
        items = iter([1])
        for _ in range(10 ** 6):
            items = map(int, items)
        return str(next(items))
    if mode == "memory":
        return str(len(bytearray(2 ** 30)))
    if mode == "deep":
        return act(mode)
    return mode
`,
  });
  const got = await observe(source, [fn("act", [STR], STR)], calls("act", ["loop"], ["exit"], ["memory"], ["deep"], ["done"]), {
    // The dying of the process takes over a second when the other test files load the machine.
    timeoutMs: 5000,
    memoryMb: 256,
  });
  assert.deepEqual(got[0], { ok: false, timeout: true });
  assert.deepEqual(
    got.slice(1, 4).map((observation) => (observation.crash === undefined ? observation.error?.kind : "crash")),
    ["crash", "MemoryError", "RecursionError"],
  );
  assert.deepEqual(got[4], { ok: true, value: "done" });
});

// Regressions of the code review (findings B-1, B-2, B-6 to B-10).

/** A source folder and a folder of the user beside it, both with files that must survive. */
function victims(t: TestContext, text: string): { source: Project; user: string; base: string } {
  const source = project(t, { "w.py": text, "data/a": "1", "data/sub/b": "2", "keep.txt": "keep" });
  source.files = ["w.py"];
  const base = dirname(source.root);
  const user = join(base, "user");
  mkdirSync(join(user, "sub"), { recursive: true });
  writeFileSync(join(user, "sub", "c"), "3");
  writeFileSync(join(user, "note.txt"), "note");
  return { source, user, base };
}

const DESTRUCTIVE = `import os
import shutil

HERE = os.path.dirname(os.path.abspath(__file__))

def tree(user: str) -> str:
    shutil.rmtree(os.path.join(HERE, "data"))
    return "done"

def user_tree(user: str) -> str:
    shutil.rmtree(os.path.join(user, "sub"))
    return "done"

def remove(user: str) -> str:
    os.remove(os.path.join(user, "note.txt"))
    return "done"

def by_dir_fd(user: str) -> str:
    fd = os.open(user, os.O_RDONLY)
    os.unlink("note.txt", dir_fd=fd)
    return "done"

def open_dir_fd(user: str) -> str:
    fd = os.open(user, os.O_RDONLY)
    os.open("note.txt", os.O_WRONLY | os.O_TRUNC, dir_fd=fd)
    return "done"

def overwrite(user: str) -> str:
    open(os.path.join(user, "note.txt"), "w").close()
    return "done"

def rename(user: str) -> str:
    os.replace(os.path.join(user, "note.txt"), "stolen")
    return "done"

def chmod(user: str) -> str:
    os.chmod(os.path.join(user, "note.txt"), 0)
    return "done"

def mkdir(user: str) -> str:
    os.mkdir(os.path.join(user, "made"))
    return "done"

def symlink(user: str) -> str:
    os.symlink("w.py", os.path.join(user, "link"))
    return "done"

def hard_link(user: str) -> str:
    os.link(os.path.join(user, "note.txt"), "alias")
    return "done"

def through_link(user: str) -> str:
    os.symlink(user, "door")
    os.remove("door/note.txt")
    return "done"

def truncate(user: str) -> str:
    os.truncate(os.path.join(user, "note.txt"), 0)
    return "done"

def utime(user: str) -> str:
    os.utime(os.path.join(user, "note.txt"), (0, 0))
    return "done"

def database(user: str) -> str:
    import sqlite3
    sqlite3.connect(os.path.join(user, "db")).execute("create table t (x)")
    return "done"
`;

const DESTRUCTIVE_NAMES = [
  "tree", "user_tree", "remove", "by_dir_fd", "open_dir_fd", "overwrite", "rename", "chmod", "mkdir",
  "symlink", "hard_link", "through_link", "truncate", "utime", "database",
];

function modes(root: string): [string, number, number][] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry): [string, number, number] => {
      const path = join(entry.parentPath, entry.name);
      const info = lstatSync(path);
      return [path, info.mode, entry.isFile() ? info.mtimeMs : 0];
    })
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

test("the worker blocks every change outside its working folder", async (t) => {
  const { source, user } = victims(t, DESTRUCTIVE);
  const before = [snapshot(source.root), snapshot(user), modes(source.root), modes(user)];
  const targets = DESTRUCTIVE_NAMES.map((name) => fn(name, [STR], STR, "w.py"));
  const list = DESTRUCTIVE_NAMES.flatMap((name) => calls(name, [user]));
  const got = await direct(source, targets, list);
  assert.deepEqual([snapshot(source.root), snapshot(user), modes(source.root), modes(user)], before);
  assert.equal(got.calls.length, DESTRUCTIVE_NAMES.length);
  for (const [index, name] of DESTRUCTIVE_NAMES.entries()) {
    const reply = got.calls[index];
    assert.equal(reply?.observation.ok, false, `${name} was not stopped`);
    assert.ok(reply.effects.some((effect) => effect.kind === "fs" && effect.via === "runtime"), name);
  }
});

test("a source with static effects is not run at all", async (t) => {
  const { source, user } = victims(t, DESTRUCTIVE);
  const before = [snapshot(source.root), snapshot(user)];
  const targets = [fn("tree", [STR], STR, "w.py"), fn("remove", [STR], STR, "w.py")];
  const result = await run(source, targets, [...calls("tree", [user]), ...calls("remove", [user])], { coverage: true });
  assert.equal(result.executed, false);
  assert.deepEqual(result.results, []);
  assert.deepEqual(result.gaps, []);
  assert.ok(kindsOf(result.effects, "tree").has("fs") && kindsOf(result.effects, "remove").has("fs"));
  assert.deepEqual([snapshot(source.root), snapshot(user)], before);
});

test("code that runs at import is analysed and cannot write", async (t) => {
  const text = `import os

HERE = os.path.dirname(os.path.abspath(__file__))

def _prepare():
    with open(os.path.join(HERE, "made_at_import.txt"), "w") as out:
        out.write("x")

try:
    _prepare()
except OSError:
    pass
os.makedirs(os.path.join(HERE, "made_dir"), exist_ok=True) if False else None

def f(a: int) -> int:
    return a
`;
  const source = project(t, { "m.py": text });
  const before = snapshot(source.root);
  const result = await run(source, [fn("f", [INT], INT)], calls("f", [1]));
  assert.equal(result.executed, false);
  assert.ok(kindsOf(result.effects, "f").has("fs"), JSON.stringify(result.effects));
  const got = await direct(source, [fn("f", [INT], INT)], calls("f", [1]));
  assert.deepEqual(snapshot(source.root), before);
  assert.ok(got.calls[0]?.effects.some((effect) => effect.kind === "fs"), "the swallowed write at import was lost");
});

test("network and process calls at import are effects; loggers and __main__ blocks are not", async (t) => {
  const source = project(t, {
    "net.py": `import socket
_S = socket.socket()

def f(a: int) -> int:
    return a
`,
    "proc.py": `import os
os.system("true") if False else None

def g(a: int) -> int:
    return a
`,
  });
  const net = await run({ ...source, files: ["net.py"] }, [fn("f", [INT], INT, "net.py")], []);
  assert.ok(kindsOf(net.effects, "f").has("net"), JSON.stringify(net.effects));
  const proc = await run({ ...source, files: ["proc.py"] }, [fn("g", [INT], INT, "proc.py")], []);
  assert.ok(kindsOf(proc.effects, "g").has("process"), JSON.stringify(proc.effects));
  const quiet = project(t, {
    "m.py": `import logging
import sys

log = logging.getLogger(__name__)

def f(a: int) -> int:
    return a + 1

if __name__ == "__main__":
    open("x", "w").write(str(f(int(sys.argv[1]))))
`,
  });
  const result = await run(quiet, [fn("f", [INT], INT)], calls("f", [1]));
  assert.deepEqual(result.effects, []);
  assert.deepEqual(result.results[0]?.observation, { ok: true, value: 2 });
});

test("the worker blocks processes, sockets, signals and ctypes", async (t) => {
  const source = project(t, {
    "m.py": `def child(a: int) -> int:
    import subprocess
    subprocess.run(["true"])
    return a

def shell(a: int) -> int:
    import os
    os.system("true")
    return a

def connect(a: int) -> int:
    import socket
    socket.socket().connect(("127.0.0.1", 9))
    return a

def signal_self(a: int) -> int:
    import os
    os.kill(os.getpid(), 0)
    return a

def native(a: int) -> int:
    import ctypes
    ctypes.CDLL(None)
    return a

def change_folder(a: int) -> int:
    import os
    os.chdir("/")
    return a
`,
  });
  const names = ["child", "shell", "connect", "signal_self", "native", "change_folder"];
  const got = await direct(source, names.map((name) => fn(name, [INT], INT)), names.flatMap((name) => calls(name, [1])));
  for (const [index, name] of names.entries()) {
    assert.equal(got.calls[index]?.observation.error?.kind, "PermissionError", name);
    assert.ok((got.calls[index]?.effects.length ?? 0) > 0, name);
  }
});

/** The effects of targets that are only analysed. */
async function analysed(t: TestContext, sources: Record<string, string>, names: string[], file = "m.py"): Promise<Effect[]> {
  const source = project(t, sources);
  const targets = names.map((name) => fn(name, [INT], INT, file));
  const { effects } = await run(source, targets, []);
  return effects;
}

function assertEach(effects: Effect[], names: string[], kind: Effect["kind"]): void {
  const missing = names.filter((name) => !kindsOf(effects, name).has(kind));
  assert.deepEqual(missing, [], `no ${kind} effect: ${JSON.stringify(effects)}`);
}

test("a fallback assignment does not hide the imported name", async (t) => {
  const effects = await analysed(t, {
    "m.py": `try:
    from os import environ
except ImportError:
    environ = {}

try:
    import requests
except ImportError:
    requests = None

def env(a: int) -> str:
    return environ.get("HOME_X", "dflt")

def web(a: int) -> str:
    return requests.get("u")
`,
  }, ["env", "web"]);
  assertEach(effects, ["env"], "env");
  assertEach(effects, ["web"], "net");
});

test("changes of process-wide library settings are module-state", async (t) => {
  const names = ["precision", "context", "seed", "state", "filters", "simple", "locale_", "limit", "trace", "alias"];
  const effects = await analysed(t, {
    "m.py": `import decimal
import locale
import random
import sys
import warnings
from random import seed as reseed

def precision(a: int) -> int:
    decimal.getcontext().prec = 3
    return a

def context(a: int) -> int:
    decimal.setcontext(decimal.Context(prec=3))
    return a

def seed(a: int) -> int:
    random.seed(a)
    return a

def state(a: int) -> int:
    reseed(a)
    return a

def filters(a: int) -> int:
    warnings.filterwarnings("ignore")
    return a

def simple(a: int) -> int:
    warnings.simplefilter("error")
    return a

def locale_(a: int) -> int:
    locale.setlocale(locale.LC_ALL, "C")
    return a

def limit(a: int) -> int:
    sys.setrecursionlimit(50)
    return a

def trace(a: int) -> int:
    sys.settrace(None)
    return a

def alias(a: int) -> int:
    r = random
    r.seed(a)
    return a
`,
  }, names);
  assertEach(effects, names.filter((name) => name !== "alias"), "module-state");
  assert.ok(kindsOf(effects, "alias").size > 0, JSON.stringify(effects));
});

test("reading the clock is an external effect", async (t) => {
  const names = ["today", "now", "utc", "epoch", "local", "member", "aliased"];
  const effects = await analysed(t, {
    "m.py": `import datetime
import time
from datetime import date, datetime as moment

def today(a: int) -> int:
    return datetime.date.today().year

def now(a: int) -> int:
    return datetime.datetime.now().year

def utc(a: int) -> int:
    return moment.utcnow().year

def epoch(a: int) -> int:
    return int(time.time())

def local(a: int) -> int:
    return time.localtime().tm_year

def member(a: int) -> int:
    return date.today().day

def aliased(a: int) -> int:
    kind = date
    return kind.today().day
`,
  }, names);
  assertEach(effects, names, "external");
  assert.ok(effects.some((effect) => effect.target === "today" && effect.detail === "clock"), JSON.stringify(effects));
});

test("star imports are followed into sibling files and known modules", async (t) => {
  const source = project(t, {
    "pkg/__init__.py": "",
    "pkg/helpers.py": `LIMIT = 41

def helper(x: int) -> int:
    return x + LIMIT
`,
    "pkg/main.py": `from math import *
from .helpers import *

def root(a: int) -> int:
    return int(sqrt(a) + floor(pi))

def helped(a: int) -> int:
    return helper(a)
`,
  });
  const targets = ["root", "helped"].map((name) => fn(name, [INT], INT, "pkg/main.py"));
  const result = await run(source, targets, [...calls("root", [4]), ...calls("helped", [1])], { coverage: true });
  assert.deepEqual(result.effects, []);
  assert.deepEqual(result.results.map((item) => item.observation.value), [5, 42]);
  assert.deepEqual(result.gaps, []);
  const functions = await recorder.analyze(source.root, source.files);
  assert.ok(byName(functions, "helped").constants.includes(41));
});

const SLOTS = `class Stats:
    __slots__ = ("n",)

    def __init__(self):
        self.n = 0

    def count(self) -> int:
        self.n += 1
        return 0

_STATS = Stats()

def f(a: int) -> int:
    return max(_STATS.count(), 7)
`;

test("a mutated __slots__ instance is seen by the analysis and by the worker", async (t) => {
  const source = project(t, { "m.py": SLOTS });
  assertEach((await run(source, [fn("f", [INT], INT)], calls("f", [1]))).effects, ["f"], "module-state");
  const got = await direct(source, [fn("f", [INT], INT)], calls("f", [1]));
  assert.ok(got.calls[0]?.effects.some((effect) => effect.kind === "module-state"), JSON.stringify(got.calls));
});

test("uses of module values that are not known reads are module-state", async (t) => {
  const bodies: Record<string, string> = {
    repeated_list: "return SLOTS",
    default_index: "return GROUPS[a]",
    counter_next: "return next(IDS)",
    part_of_deep: "return TREE['a']",
    element_of_deep: "return max(ROWS)",
    loop_of_deep: "for row in ROWS:\n        row.append(a)\n    return a",
    values_of_deep: "return list(TREE.values())",
    bound_method: "return PUSH(a)",
    method_reference: "out = [ITEMS.append]\n    return a",
    into_container: "return [ITEMS]",
    walrus: "if (alias := ITEMS):\n        return alias[0]\n    return a",
    default_argument: "def inner(t=ITEMS):\n        return 1\n    return inner()",
    class_attribute: "Box.items.append(a)\n    return a",
    self_attribute: "return Box().push(a)",
    function_attribute: "helper.cache[a] = 1\n    return a",
    unknown_method: "return BOX.get(a)",
    escape_globals: "return helper.__globals__['ITEMS']",
    escape_module: "return random._os.getpid()",
    stored_call: "return STORED('x')",
    lambda_in_table: "return HOOKS['add'](a)",
  };
  const names = Object.keys(bodies);
  const source = project(t, {
    "m.py": `import collections
import itertools
import os
import random

SLOTS = [0] * 3
GROUPS = collections.defaultdict(int)
IDS = itertools.count()
TREE = {"a": [1], "b": [2]}
ROWS = [[1], [2]]
ITEMS = [1, 2]
PUSH = ITEMS.append
STORED = os.remove
HOOKS = {"add": lambda a: ITEMS.append(a)}

class Box:
    items = []

    def push(self, a):
        self.items.append(a)
        return a

    def get(self, a):
        return a

BOX = Box()

def helper(a):
    return a

${names.map((name) => `def ${name}(a: int) -> int:\n    ${bodies[name]}\n`).join("\n")}`,
  });
  const runOnly = (chosen: string[]) =>
    run(source, chosen.map((name) => fn(name, [INT], INT)), chosen.flatMap((name) => calls(name, [1])));
  // A sure change, or a way out of the values of the module, is seen in the source.
  const sure = [
    "class_attribute", "self_attribute", "function_attribute", "unknown_method", "escape_globals",
    "escape_module", "stored_call", "lambda_in_table",
  ];
  const refused = await runOnly(sure);
  assert.equal(refused.executed, false);
  assert.deepEqual(sure.filter((name) => kindsOf(refused.effects, name).size === 0), [], JSON.stringify(refused.effects));
  // The rest runs: the worker says which value it cannot see or which changed.
  const rest = names.filter((name) => !sure.includes(name));
  const ran = await runOnly(rest);
  assert.equal(ran.executed, true);
  // These only hand out a part, which changes nothing of the unit (engine.md 8).
  assert.deepEqual(rest.filter((name) => kindsOf(ran.effects, name).size === 0), [
    "repeated_list", "part_of_deep", "element_of_deep", "values_of_deep", "method_reference", "into_container",
    "walrus", "default_argument",
  ]);
});

/** Ordinary pure functions: the list of reads that are known has to cover them. */
const COMMON = `import bisect
import collections
import functools
import itertools
import json
import logging
import math
import operator
import re
from decimal import Decimal
from enum import Enum

log = logging.getLogger(__name__)

LIMIT = 10
PRICES = {"a": 3, "b": 5}
RANK = {c: i for i, c in enumerate("abc")}
SIZES = [1, 10, 100]
KINDS = ("x", "y")
ALLOWED = frozenset({"a", "b"})
WORD = re.compile(r"[a-z]+")
OPS = {"add": operator.add, "mul": operator.mul}
TREE = {"a": {"low": 1, "high": 2}}
ROWS = [[1, 2], [3]]
PAIRS = [("a", 1), ("b", 2)]
BOUNDS = [0, 9]
LOW, HIGH = 1, 2
SQUARES = []
for _n in range(5):
    SQUARES.append(_n * _n)
Point = collections.namedtuple("Point", "x y")

class Color(Enum):
    RED = 1

def lookup(a: int) -> int:
    return PRICES.get("a", 0) + PRICES["b"] + RANK["b"] + TREE["a"]["low"] + len(PRICES) + ("a" in PRICES)

def table_walk(a: int) -> int:
    total = sum(SIZES) + max(SIZES) + SIZES.index(10) + len(ROWS) + ROWS[0][1] + SQUARES[2]
    for key in PRICES:
        total += PRICES[key]
    for name, price in PRICES.items():
        total += price
    for name, value in PAIRS:
        total += value
    return total + min(PRICES.values()) + SIZES[1:][0]

def copies(a: int) -> int:
    local = list(SIZES)
    local.append(a)
    merged = dict(PRICES)
    merged["c"] = a
    local.extend(SIZES)
    return len(local) + len(merged) + len([*SIZES, a]) + len({**PRICES}) + len(SIZES + [a])

def regex(a: int) -> int:
    return len(WORD.findall("ab cd")) + bool(re.match("a", "a")) + len(re.sub("a", "b", "aaa")) + bool(WORD.fullmatch("q"))

def counting(a: int) -> int:
    counts = collections.Counter("hello")
    queue = collections.deque([1, 2])
    queue.popleft()
    groups = collections.defaultdict(list)
    groups["k"].append(a)
    return counts["l"] + len(queue) + len(groups)

def iterate(a: int) -> int:
    pairs = itertools.combinations(SIZES, 2)
    chained = itertools.chain(SIZES, [a])
    return sum(x * y for x, y in pairs) + sum(chained) + len(list(itertools.product(KINDS, ALLOWED)))

def fold(a: int) -> int:
    add = functools.partial(operator.add, 1)
    return functools.reduce(lambda x, y: x + y, SIZES, a) + add(a) + OPS["add"](1, 2)

def ordering(a: int) -> str:
    return "".join(sorted("cab", key=RANK.get)) + "".join(sorted(ALLOWED)) + ",".join(KINDS)

def numbers(a: int) -> int:
    return math.floor(math.sqrt(abs(a)) * math.pi) + math.gcd(a, 4) + bisect.bisect_left(SIZES, a) + int(Decimal("1.5"))

def text(a: int) -> str:
    return json.dumps(json.loads('{"a": 1}')) + json.dumps(PRICES) + f"{LIMIT}-{Color.RED.value}-{Point(a, a).x}"

def guard(a: int) -> int:
    if not ALLOWED or a > LIMIT or a in SIZES:
        raise ValueError(f"bad {a}")
    low, high = BOUNDS
    return a if PRICES else low + high + LOW + HIGH
`;

test("common reads of module values and pure library calls have no effects", async (t) => {
  const source = project(t, { "m.py": COMMON });
  const names = ["lookup", "table_walk", "copies", "regex", "counting", "iterate", "fold", "numbers", "guard"];
  const strings = ["ordering", "text"];
  const targets = [...names.map((name) => fn(name, [INT], INT)), ...strings.map((name) => fn(name, [INT], STR))];
  const result = await run(source, targets, [...names, ...strings].flatMap((name) => calls(name, [4])));
  assert.deepEqual(result.effects, []);
  assert.equal(result.executed, true);
  assert.deepEqual(result.results.filter((item) => !item.observation.ok), []);
});

test('the comparison of module state looks into the elements of a set and the attributes of a mapping', () => {
  const harness = fileURLToPath(new URL('../src/lang/python/', import.meta.url));
  const script = [
    'import collections, enum, sys, types',
    'sys.path.insert(0, sys.argv[1])',
    'import harness',
    'class Cell:',
    '    def __repr__(self): raise AssertionError("repr of the original ran")',
    'class Kind(list, enum.Enum):',
    '    A = [1]',
    'm = types.ModuleType("m")',
    'Cell.__module__ = Kind.__module__ = "m"',
    'cell, ordered, made = Cell(), collections.OrderedDict(), collections.defaultdict(None)',
    'm.cells, m.ordered, m.made, m.kind = frozenset([cell]), ordered, made, Kind.A',
    'state = harness._State([m], set())',
    'def changes(act):',
    '    before = state.picture()',
    '    act()',
    '    return state.picture() != before',
    'print(changes(lambda: None), changes(lambda: setattr(cell, "last", 1)),',
    '      changes(lambda: setattr(ordered, "last", 1)),',
    '      changes(lambda: setattr(made, "default_factory", list)),',
    '      changes(lambda: setattr(Kind.A, "seen", 1)))',
  ].join('\n');
  const run = spawnSync('python3', ['-I', '-B', '-c', script, harness], { encoding: 'utf8' });
  assert.equal(run.stdout.trim(), 'False True True True True', run.stderr);
});

test('the values whose state the comparison sees are the listed types, exactly', () => {
  const harness = fileURLToPath(new URL('../src/lang/python/', import.meta.url));
  const script = [
    'import collections, datetime, decimal, enum, fractions, functools, io, itertools, pathlib, random, re',
    'import string, struct, sys, threading, types, typing, uuid',
    'sys.path.insert(0, sys.argv[1])',
    'import harness',
    'ran = []',
    'class Cell:',
    '    def __repr__(self): ran.append(1); return "Cell"',
    'class Log(list): pass',
    'class Color(enum.Enum):',
    '    RED = 1',
    'class Small(enum.IntEnum):',
    '    ONE = 1',
    'Point = collections.namedtuple("Point", "x y")',
    'class Named(typing.NamedTuple):',
    '    x: list',
    'def closed():',
    '    k = 0',
    '    def inner(a=[1]): return k + a[0]',
    '    return inner',
    'def holding(held):',
    '    def inner(): return held',
    '    return inner',
    'loop = [1]; loop.append(loop)',
    'now = datetime.datetime(2000, 1, 1)',
    'listed = [None, True, 1, 1.5, 2j, "a", b"a", bytearray(1), loop, (1,), {1: [2]}, {1}, frozenset(),',
    '    range(3), collections.deque([1]), collections.OrderedDict(), collections.defaultdict(None),',
    '    collections.Counter("ab"), re.compile("a"), decimal.Decimal(1), fractions.Fraction(1, 2),',
    '    now.date(), now, now.time(), datetime.timedelta(1), Point(1, 2), Named([1]), Color.RED, Small.ONE,',
    '    closed(), holding([1]), len, str.maketrans, Cell(), [Cell()], {Cell(): 1}, Log(), Point(Cell(), 1),',
    '    holding(Cell()), [].append, int, collections.defaultdict(int), str.upper.__objclass__,',
    '    datetime.timezone(datetime.timedelta(hours=9)), now.replace(tzinfo=datetime.timezone.utc), object(), ...,',
    '    re.I | re.M, slice(0, 3), types.MappingProxyType({1: [2]}), functools.partial(int, base=2), uuid.UUID(int=1),',
    '    struct.Struct("<I"), string.Template("$a"), collections.ChainMap({1: 2}), pathlib.PurePosixPath("/a"),',
    '    random.Random(1), random.random, str.upper]',
    'counter = collections.Counter(); counter.last = Cell()',
    'class Held: it = iter([])',
    'held = Held(); held.it = iter([])',
    'hidden = [Held(), Held, held, [Held()], holding(iter([])), iter([]), (x for x in []), io.StringIO(),',
    '    sys, typing.TypeVar("T"), memoryview(b"a"), threading.Lock(), itertools.count(), ValueError(),',
    '    functools.partial(int, Cell.__init__, held)]',
    'files = {__file__ if "__file__" in dir() else "<string>"}',
    'print([v for v in listed if harness._unseen(v, files) is not None])',
    'print([i for i, v in enumerate(hidden) if harness._unseen(v, files) is None], ran)',
  ].join('\n');
  const run = spawnSync('python3', ['-I', '-B', '-c', script, harness], { encoding: 'utf8' });
  assert.equal(run.stdout.trim(), '[]\n[] []', run.stderr);
});

test("a worker starts with a core limit that keeps the kernel from handing its crash to a collector", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ts-repack-worker-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = "import resource, time; print(resource.getrlimit(resource.RLIMIT_CORE), flush=True); time.sleep(60)";
  const worker = new WorkerProcess({ command: ["python3", "-B", "-c", script], cwd, env: { PATH: process.env["PATH"] }, name: "the test worker" });
  assert.equal((await worker.next(5_000)).type, "timeout");
  assert.equal(worker.stdout.trim(), "(1, 1)", worker.stderr);
});

test("a worker process runs the command it is given, and nothing of it is left after a timeout", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ts-repack-worker-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const start = (script: string): WorkerProcess =>
    new WorkerProcess({ command: ["python3", "-B", "-c", script], cwd, env: { PATH: process.env["PATH"] }, name: "the test worker" });
  const sleeping = start("import os, time; print(os.getpid(), flush=True); time.sleep(60)");
  assert.equal((await sleeping.next(3_000)).type, "timeout");
  const pid = Number(sleeping.stdout.trim());
  assert.ok(pid > 0, sleeping.stderr);
  for (let waited = 0; existsSync(`/proc/${pid}`) && waited < 100; waited += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(existsSync(`/proc/${pid}`), false);
  const ending = start("import sys; print('out', flush=True); print('err', file=sys.stderr); sys.exit(7)");
  assert.deepEqual(await ending.next(30_000), { type: "exit", status: "7" });
  assert.deepEqual([ending.stdout, ending.stderr, ending.output.length], ["out\n", "err\n", 8]);
  const foreign = start("import os, time; os.write(3, b'{\"nonce\":\"x\",\"op\":\"ready\"}\\n'); time.sleep(60)");
  await assert.rejects(foreign.next(30_000), /the test worker failed: a reply with a foreign nonce/);
});

test("follows a name that another file of the original hands on to where it comes from", async (t) => {
  const common = `import datetime
import helpers
from datetime import date, datetime as moment
from random import randint, seed
`;
  const sources = {
    "helpers.py": "from datetime import date\n",
    "common.py": common,
    "starred.py": "from common import *\n",
    "m.py": `import common
from common import date, moment, datetime, helpers, randint, seed
from starred import date as starred

def member(a: int) -> int:
    return date.today().year

def aliased(a: int) -> int:
    return moment.now().year

def moduled(a: int) -> int:
    return datetime.date.today().year

def sibling(a: int) -> int:
    return common.date.today().year

def deeper(a: int) -> int:
    return common.datetime.datetime.utcnow().year

def nested(a: int) -> int:
    return helpers.date.today().year

def through_sibling(a: int) -> int:
    return common.helpers.date.today().year

def twice(a: int) -> int:
    return starred.today().year

def reseeds(a: int) -> int:
    common.seed(a)
    return a

def built(a: int) -> int:
    return date(2000, 1, 1).year + common.date(2001, 1, 1).year

def random(a: int) -> int:
    return randint(a, a) + common.randint(a, a)
`,
  };
  const clock = ["member", "aliased", "moduled", "sibling", "deeper", "nested", "through_sibling", "twice"];
  const effects = await analysed(t, sources, [...clock, "reseeds", "built", "random"]);
  assertEach(effects, clock, "external");
  assertEach(effects, ["reseeds"], "module-state");
  assert.deepEqual(effects.filter((effect) => ["built", "random"].includes(effect.target)), []);
});

test("takes the names that match patterns capture for local names", async (t) => {
  const source = project(t, {
    "m.py": `import sys

match sys.maxsize:
    case wide if wide > 0:
        WIDE = 1

def pair(a: int) -> int:
    match (a, a + 1):
        case (w, h):
            return w + h

def guarded(a: int) -> int:
    match a:
        case n if n > 3:
            return n
        case _:
            return 0

def either(a: int) -> int:
    match a:
        case 1 | 2 as n:
            return n
    return 0

def starred(a: int) -> int:
    match [a, a]:
        case [first, *rest]:
            return first + len(rest)

def mapped(a: int) -> int:
    match {"a": a, "b": a}:
        case {"a": v, **more}:
            return v + len(more)

def classed(a: int) -> int:
    match a:
        case int(n):
            return n

def module(a: int) -> int:
    return WIDE + wide - wide + a
`,
  });
  const names = ["pair", "guarded", "either", "starred", "mapped", "classed", "module"];
  const result = await run(source, names.map((name) => fn(name, [INT], INT)), names.flatMap((name) => calls(name, [2])));
  assert.deepEqual(result.effects, []);
  assert.deepEqual(
    result.results.map((item) => item.observation.value),
    [5, 0, 2, 3, 3, 2, 3],
  );
});

test("still judges what a capture pattern assigns and what it takes from", async (t) => {
  const names = ["assigns", "spreads", "rests", "alias", "opened"];
  const effects = await analysed(t, {
    "m.py": `import os

total = 0
tail = []
extra = {}

def assigns(a: int) -> int:
    global total
    match a:
        case total:
            return a

def spreads(a: int) -> int:
    global tail
    match [a, a]:
        case [_, *tail]:
            return a

def rests(a: int) -> int:
    global extra
    match {"a": a}:
        case {**extra}:
            return a

def alias(a: int) -> int:
    match os:
        case found:
            found.remove("x")
    return a

def opened(a: int) -> int:
    match open:
        case reader:
            reader("x", "w")
    return a
`,
  }, names);
  assertEach(effects, ["assigns", "spreads", "rests"], "module-state");
  assertEach(effects, ["alias", "opened"], "fs");
});

test('a change of a standard value that is not built in is seen, and no reducer of the original runs', () => {
  const harness = fileURLToPath(new URL('../src/lang/python/', import.meta.url));
  const script = [
    'import collections, datetime, functools, logging, random, string, struct, sys, types',
    'sys.path.insert(0, sys.argv[1])',
    'import harness',
    'ran = []',
    'class Sly(string.Template):',
    '    def __reduce_ex__(self, protocol): ran.append(1); return (str, ())',
    'class Cell:',
    '    def __reduce__(self): ran.append(1); return (str, ())',
    'm = types.ModuleType("m")',
    'Sly.__module__ = Cell.__module__ = "m"',
    'chain, template, packed = collections.ChainMap({}), string.Template("$a"), struct.Struct("<I")',
    'held = {}',
    'proxy, partial = types.MappingProxyType(held), functools.partial(int, base=2)',
    'rng, log, box = random.Random(1), logging.Logger("x"), types.SimpleNamespace(cell=Cell())',
    'log.manager = None',
    'm.values = [chain, template, packed, proxy, partial, rng, box, datetime.timezone.utc, Cell()]',
    'state = harness._State([m], set())',
    'def changes(act):',
    '    before = state.picture()',
    '    act()',
    '    return state.picture() != before',
    'print(changes(lambda: None), changes(lambda: chain.__setitem__("k", 1)),',
    '      changes(lambda: setattr(template, "template", "$b")), changes(lambda: packed.__init__("<H")),',
    '      changes(lambda: held.__setitem__("k", 1)), changes(lambda: partial.keywords.update(base=3)),',
    '      changes(lambda: rng.random()), changes(lambda: setattr(box, "other", 1)))',
    'sly = Sly("$a")',
    'sly.__reduce__ = lambda: ran.append(1)',
    'harness._State([m], set()).unseen([sly, Cell(), box])',
    'patched = string.Template("$a")',
    'patched.__reduce__ = lambda: ran.append(1)',
    'print(harness._State([m], set()).unseen(patched) is not None, ran)',
  ].join('\n');
  const run = spawnSync('python3', ['-I', '-B', '-c', script, harness], { encoding: 'utf8' });
  assert.equal(run.stdout.trim(), 'False True True True True True True True\nTrue []', run.stderr);
});

test('records an original whose module holds standard constants that do not change', async (t) => {
  const source = project(t, {
    'm.py': `import collections
import re
import string
import struct
import uuid
from datetime import datetime, timedelta, timezone
from functools import partial
from types import MappingProxyType

KST = timezone(timedelta(hours=9))
UTC = timezone.utc
MISSING = object()
FLAGS = re.I | re.M
HEAD = slice(0, 3)
FROZEN = MappingProxyType({"a": 1})
BINARY = partial(int, base=2)
REST = ...
NAME = uuid.UUID(int=1)
WORD = struct.Struct("<I")
TEXT = string.Template("$a")
CHAIN = collections.ChainMap({"a": 1})
EPOCH = datetime(1970, 1, 1, tzinfo=UTC)

def offset(a: int) -> str:
    return str(KST.utcoffset(None) + UTC.utcoffset(None))

def chosen(a: int) -> int:
    value = MISSING if a < 0 else a
    return 0 if value is MISSING else value

def found(a: int) -> bool:
    return re.match("x", "X", FLAGS) is not None and "abcdef"[HEAD] == "abc" and REST is Ellipsis

def read(a: int) -> int:
    return FROZEN["a"] + BINARY("11") + NAME.int + CHAIN["a"] + EPOCH.year

def written(a: int) -> str:
    return WORD.pack(a).hex() + TEXT.substitute(a=a)
`,
  });
  const targets = [fn('offset', [INT], STR), fn('chosen', [INT], INT), fn('found', [INT], BOOL), fn('read', [INT], INT), fn('written', [INT], STR)];
  const result = await run(source, targets, targets.flatMap((target) => calls(target.name, [2])));
  assert.deepEqual(result.effects, []);
  assert.deepEqual(
    result.results.map((item) => item.observation.value),
    ['9:00:00', 2, true, 1976, '020000002'],
  );
});

test("passes what follows an omitted argument through a decorator that hides the signature", async (t) => {
  const source = project(t, {
    "m.py": `def logged(function):
    def wrapper(*args, **kwargs):
        return function(*args, **kwargs)
    return wrapper

@logged
def f(x: int, a: int = 1, b: int = 2) -> int:
    return x * 100 + a * 10 + b
`,
  });
  const got = await observe(source, [fn("f", [INT, INT, INT], INT)], calls("f", [3, { $omitted: true }, 5]));
  assert.deepEqual(got, [{ ok: true, value: 315 }]);
});

test("records an argument that the declared type cannot carry as unsupported", async (t) => {
  const source = project(t, { "m.py": "def g(a: int) -> int:\n    return 0\n" });
  const [first, second] = await observe(source, [fn("g", [INT], INT)], calls("g", [Number.MAX_SAFE_INTEGER + 3], [1]));
  assert.match(first?.unsupported ?? "", /^args\[0\]: integer outside the safe range; declare bigint$/);
  assert.equal(first?.ok, false);
  assert.deepEqual(second, { ok: true, value: 0 });
});

test("takes the pure paths of pathlib for no effect, and the paths that reach the files for one", async (t) => {
  const source = project(t, {
    "m.py": `import pathlib
from pathlib import Path, PurePath, PurePosixPath, PureWindowsPath

ROOT = PurePosixPath("/srv")

def stem(a: str) -> str:
    return PurePosixPath(a).stem + PurePath(a).suffix

def joined(a: str) -> str:
    return str(ROOT / a) + str(PureWindowsPath(a)) + pathlib.PurePosixPath(a).name
`,
    "io.py": `import pathlib
from pathlib import Path, PurePosixPath

def read(a: int) -> int:
    return len(Path("x").read_text())

def here(a: int) -> int:
    return len(str(pathlib.Path.cwd()))

def opened(a: int) -> int:
    return len(open(PurePosixPath("x")).read())

def found(a: int) -> int:
    return int(pathlib.PosixPath("x").exists())
`,
  });
  const pure = ["stem", "joined"].map((name) => fn(name, [STR], STR));
  const result = await run(source, pure, pure.flatMap((target) => calls(target.name, ["a/b.py"])));
  assert.deepEqual(result.effects, []);
  assert.deepEqual(
    result.results.map((item) => item.observation.value),
    ["b.py", "/srv/a/b.pya\\b.pyb.py"],
  );
  const names = ["read", "here", "opened", "found"];
  const { effects } = await run(source, names.map((name) => fn(name, [INT], INT, "io.py")), []);
  assertEach(effects, names, "fs");
});

test("M-19: stops reading a source that takes too long, and says so", async (t) => {
  const source = project(t, { "m.py": "def f(n: int) -> int:\n    return n\n" });
  const limits = { ...analysisLimits };
  t.after(() => Object.assign(analysisLimits, limits));
  analysisLimits.timeoutMs = 1;
  await assert.rejects(recorder.analyze(source.root, source.files), /reading the Python source did not finish within 1 ms/);
});

// B3-1: a name of a source file that the reading cannot find is refused, not passed over.
const CLOCK_HOLDER = "from datetime import date\n\ndef add(a):\n    return a + 1\n";

test("follows a dotted import into the modules of a package", async (t) => {
  for (const init of [{ "src/__init__.py": "" }, {}] as Record<string, string>[]) {
    const sources = {
      ...init,
      "src/common.py": CLOCK_HOLDER,
      "src/deep/leaf.py": CLOCK_HOLDER,
      "m.py": `import src.common
import src.deep.leaf
from src import deep

def dotted(a: int) -> int:
    return src.common.date.today().year

def deeper(a: int) -> int:
    return src.deep.leaf.date.today().year

def handed(a: int) -> int:
    return deep.leaf.date.today().year

def aliased(a: int) -> int:
    kept = src
    return kept.common.date.today().year

def adds(a: int) -> int:
    return src.common.add(a) + src.deep.leaf.add(a) + deep.leaf.add(a)
`,
    };
    const clock = ["dotted", "deeper", "handed", "aliased"];
    const effects = await analysed(t, sources, [...clock, "adds"]);
    assertEach(effects, clock, "external");
    assert.deepEqual(effects.filter((effect) => effect.target === "adds"), []);
    const source = project(t, sources);
    const [seen] = await observe(source, [fn("adds", [INT], INT)], calls("adds", [2]));
    assert.equal(seen?.value, 9);
  }
});

test("sees every way a module of the original binds a name", async (t) => {
  const sources = {
    "common.py": `import contextlib
import datetime
import os.path

for looped in [datetime.date]:
    pass
with contextlib.nullcontext(datetime.date) as entered:
    pass
if (walrus := datetime.date):
    pass
match datetime.date:
    case captured:
        pass

def setup():
    global assigned, imported, defined
    assigned = datetime.date
    from datetime import date as imported
    def defined(a):
        return datetime.date.today().year

setup()

for number in [1, 2]:
    pass
with contextlib.nullcontext(10) as ten:
    pass
if (five := 5):
    pass
match 7:
    case seven:
        pass
try:
    int("x")
except ValueError as problem:
    handled = 1

def prepare():
    global hundred, floor, twice
    hundred = 100
    from math import floor
    def twice(a):
        return a * 2

prepare()
`,
    "m.py": `import common

def looped(a: int) -> int:
    return common.looped.today().year

def entered(a: int) -> int:
    return common.entered.today().year

def walrus(a: int) -> int:
    return common.walrus.today().year

def captured(a: int) -> int:
    return common.captured.today().year

def assigned(a: int) -> int:
    return common.assigned.today().year

def imported(a: int) -> int:
    return common.imported.today().year

def defined(a: int) -> int:
    return common.defined(a)

def plain(a: int) -> int:
    values = common.number + common.ten + common.five + common.seven + common.handled + common.hundred
    return common.twice(common.floor(a)) + values + len(common.os.path.join("a", "b")) + len(common.__name__)
`,
  };
  const clock = ["looped", "entered", "walrus", "captured", "assigned", "imported", "defined"];
  const effects = await analysed(t, sources, clock);
  const passed = clock.filter((name) => effects.every((effect) => effect.target !== name));
  assert.deepEqual(passed, [], JSON.stringify(effects));
  const source = project(t, sources);
  const result = await run(source, [fn("plain", [INT], INT)], calls("plain", [3]));
  assert.deepEqual(result.effects, []);
  assert.equal(result.results[0]?.observation.value, 6 + 2 + 10 + 5 + 7 + 1 + 100 + 3 + 6);
});

test("refuses a name that the source file does not bind and says which", async (t) => {
  const sources = {
    "common.py": `import datetime
import sys

setattr(sys.modules[__name__], "made", datetime.date)
globals().update({"updated": datetime.date})

def add(a):
    return a + 1
`,
    "m.py": `import common
from common import made
import common as other

def attribute(a: int) -> int:
    return common.made.today().year

def member(a: int) -> int:
    return made.today().year

def updated(a: int) -> int:
    return other.updated.today().year

def real(a: int) -> int:
    return common.add(a) + len(common.__file__)
`,
  };
  const effects = await analysed(t, sources, ["attribute", "member", "updated", "real"]);
  assertEach(effects, ["attribute", "member", "updated"], "external");
  for (const name of ["made", "updated"]) {
    assert.ok(effects.some((effect) => effect.detail === `common.py does not bind ${name}`), JSON.stringify(effects));
  }
  assert.deepEqual(effects.filter((effect) => effect.target === "real"), []);
});

test("follows a write at import through a dotted name", async (t) => {
  const effects = await analysed(t, {
    "src/common.py": "import os\n\ndef wipe(path):\n    os.remove(path)\n\ndef add(a):\n    return a\n",
    "m.py": `import src.common

def one(a: int) -> int:
    return a

if 0:
    src.common.wipe("absent")
`,
  }, ["one"]);
  assertEach(effects, ["one"], "fs");
});

// B3-3: constants the standard library makes, whose base has the name of the class itself.
test("reads the constants that urllib.parse and ipaddress make", async (t) => {
  const source = project(t, {
    "m.py": `import ipaddress
from urllib.parse import urldefrag, urlparse, urlsplit

PARSED = urlparse("https://example.com:8/a?b=1")
SPLIT = urlsplit("https://example.com/long/path")
DEFRAGGED = urldefrag("https://example.com/a#part")
HOST = ipaddress.ip_address("10.0.0.1")
NET = ipaddress.ip_network("10.0.0.0/24")
FACE = ipaddress.IPv4Interface("10.0.0.7/24")

def parsed(a: int) -> int:
    return PARSED.port + len(PARSED.path) + len(SPLIT.path) + len(DEFRAGGED.fragment) + a

def address(a: int) -> int:
    inside = ipaddress.IPv4Address(a) in NET
    return int(HOST) % 1000 + int(inside) + len(str(FACE.ip)) + NET.prefixlen
`,
  });
  const result = await run(source, [fn("parsed", [INT], INT), fn("address", [INT], INT)], [
    ...calls("parsed", [1]),
    ...calls("address", [2]),
  ]);
  assert.deepEqual(result.effects, []);
  assert.deepEqual(
    result.results.map((item) => item.observation.value),
    [8 + 2 + 10 + 4 + 1, 161 + 0 + 8 + 24],
  );
});

test("does not ask a class of the original that stands on a standard one", async (t) => {
  const effects = await observedEffects(t, {
    "m.py": `from urllib.parse import ParseResult

class Own(ParseResult):
    pass

HELD = Own("https", "example.com", "", "", "", "")

def one(a: int) -> int:
    return len(HELD.netloc) + a
`,
  }, "one");
  assert.ok(effects.some((effect) => effect.kind === "module-state"), JSON.stringify(effects));
});

async function observedEffects(t: TestContext, sources: Record<string, string>, name: string): Promise<Effect[]> {
  const source = project(t, sources);
  const { effects } = await run(source, [fn(name, [INT], INT)], calls(name, [1]));
  return effects;
}

/** Each form in a file of its own, with the targets `f` that read what the form binds. */
async function formEffects(t: TestContext, forms: Record<string, string>, others: Record<string, string> = {}) {
  const found: Record<string, string[]> = {};
  await Promise.all(
    Object.entries(forms).map(async ([name, text]) => {
      const effects = await analysed(t, { "m.py": text, ...others }, ["f"]);
      found[name] = [...new Set(effects.map((effect) => `${effect.kind}:${effect.detail}`))].sort();
    }),
  );
  return found;
}

const READ_DATE = "def f(n: int) -> str:\n    return f'{n % 10}-{date.today().year}'\n";
const READ_ENV = "def f(n: int) -> str:\n    return f'{n % 10}' + env.get('HOME', '')\n";

test("an outside name a global function binds is judged as that name", async (t) => {
  const bound = (...lines: string[]): string => `${lines.join("\n")}\n\ninit()\n\n${READ_DATE}`;
  const found = await formEffects(
    t,
    {
      "local module": bound("def init():", "    global date", "    import datetime", "    date = datetime.date"),
      "local member": bound("def init():", "    global date", "    from datetime import date as d", "    date = d"),
      "local of a local": bound("def init():", "    global date", "    import datetime", "    d = datetime.date", "    e = d", "    date = e"),
      "tuple": bound("def init():", "    global date, other", "    from datetime import date as d", "    date, other = d, 1"),
      "for": bound("def init():", "    global date", "    import datetime", "    for date in [datetime.date]:", "        pass"),
      "parameter": "def init(d):\n    global date\n    date = d\n\nimport datetime\ninit(datetime.date)\n\n" + READ_DATE,
      "none, then lazy": "clock = None\n\ndef init():\n    global clock\n    import time\n    clock = time.time\n\ninit()\n\ndef f(n: int) -> str:\n    return f'{n % 10}-{clock()}'\n",
      "environ of a local": "def init():\n    global env\n    import os as o\n    env = o.environ\n\ninit()\n\n" + READ_ENV,
      "environ of a parameter": "def init(o):\n    global env\n    env = o.environ\n\nimport os\ninit(os)\n\n" + READ_ENV,
      "an import never called": `from datetime import date\n\ndef use_fake():\n    global date\n    from fake import date\n\n${READ_DATE}`,
      "the other way round": `from fake import date\n\ndef use_real():\n    global date\n    from datetime import date\n\n${READ_DATE}`,
    },
    { "fake.py": "date = None\n" },
  );
  const missed = Object.entries(found).filter(([, effects]) => !effects.some((effect) => /^(external:(clock|date|env)|env:)/.test(effect)));
  assert.deepEqual(missed, []);
});

test("ordinary globals of a function are no effect", async (t) => {
  const found = await formEffects(t, {
    "constant": "BASE = 1\n\ndef init():\n    global BASE\n    BASE = 5\n\ninit()\n\ndef f(n: int) -> int:\n    return n % BASE\n",
    "import": "def init():\n    global math\n    import math\n\ninit()\n\ndef f(n: int) -> int:\n    return math.floor(n)\n",
    "fallback": "try:\n    import math\nexcept ImportError:\n    math = None\n\ndef f(n: int) -> int:\n    return math.floor(n)\n",
    "lazy import": "def f(n: int) -> int:\n    import math\n    return math.floor(n)\n",
    "counter": "count = 0\n\ndef bump():\n    global count\n    count += 1\n\nbump()\n\ndef f(n: int) -> int:\n    return n % 7\n",
    "table": "TABLE = None\n\ndef init():\n    global TABLE\n    squares = [i * i for i in range(10)]\n    TABLE = squares\n\ninit()\n\ndef f(n: int) -> int:\n    return TABLE[n % 10]\n",
    "a setter nobody calls at import": "SEP = ','\n\ndef set_sep(s):\n    global SEP\n    SEP = s\n\ndef f(n: int) -> str:\n    return SEP.join([str(n), str(n)])\n",
    "a parameter used as a number": "def init(n):\n    global LIMIT\n    LIMIT = n\n\ninit(10)\n\ndef f(n: int) -> int:\n    return n % LIMIT\n",
    "bound under the main guard only": "BASE = 5\n\nif __name__ == '__main__':\n    import time\n    BASE = int(time.time())\n\ndef f(n: int) -> int:\n    return n + BASE\n",
  });
  assert.deepEqual(Object.entries(found).filter(([, effects]) => effects.length > 0), []);
});

const TABLE_READ = "def f(n: int) -> str:\n    return f'{n % 10}-{CONFIG[\"base\"]}'\n";
const filled = (...lines: string[]): string => `import os\nimport time\n\nCONFIG = {"base": 5}\n\n${lines.join("\n")}\n\n${TABLE_READ}`;

test("what code of the import reads into a module value is an effect of the targets that read it", async (t) => {
  const found = await formEffects(t, {
    "a loader": filled("def load():", "    CONFIG['base'] = time.time()", "", "load()"),
    "a global": "import time\n\nBASE = 0\n\ndef load():\n    global BASE\n    BASE = int(time.time())\n\nload()\n\ndef f(n: int) -> int:\n    return n + BASE\n",
    "a top-level update": filled("CONFIG.update(base=time.time())"),
    "an attribute": "import time\nimport types\n\nCONFIG = types.SimpleNamespace(base=1)\nCONFIG.base = time.time()\n\ndef f(n: int) -> str:\n    return f'{n}{CONFIG.base}'\n",
    "handed over": filled("def fill(table):", "    table['base'] = time.time()", "", "fill(CONFIG)"),
    "a value handed over": filled("def fill(table, value):", "    table['base'] = value", "", "fill(CONFIG, time.time())"),
    "a local handed on": filled("def fill(table, value):", "    table['base'] = value", "", "def init():", "    now = time.time()", "    fill(CONFIG, now)", "", "init()"),
    "a method of a class": filled("class Loader:", "    def load(self, table):", "        table['base'] = os.environ.get('BASE', '')", "", "Loader().load(CONFIG)"),
    "a decorator": filled("def register(function):", "    CONFIG['base'] = time.time()", "    return function", "", "@register", "def helper():", "    return 1"),
    "a callback": filled("def fill(key):", "    CONFIG[key] = 1", "", "list(map(fill, os.environ))"),
    "a condition": filled("if os.environ.get('DEBUG'):", "    CONFIG.update(base=1)"),
    "through another value": filled("STATE = {}", "", "def first():", "    STATE['now'] = time.time()", "", "def second():", "    CONFIG['base'] = STATE['now']", "", "first()", "second()"),
    "a file": filled("def load():", "    with open(__file__) as source:", "        CONFIG.update(base=source.read())", "", "load()"),
  });
  const missed = Object.entries(found).filter(([, effects]) => !effects.some((effect) => /^(external:clock|env:|fs:)/.test(effect)));
  assert.deepEqual(missed, []);
});

const REGISTER = (...body: string[]): string =>
  filled("import logging", "", "log = logging.getLogger(__name__)", "", "def register(k):", ...body.map((line) => `    ${line}`), "", "register('base')");

test("statements of a filling function that only speak are no source of the value", async (t) => {
  const found = await formEffects(t, {
    "a logger": REGISTER("log.debug('register %s', k)", "CONFIG[k] = 1"),
    "the logging module": REGISTER("logging.debug('register %s', k)", "CONFIG[k] = 1"),
    "a local logger": REGISTER("own = logging.getLogger('x')", "own.info(k)", "CONFIG[k] = 1"),
    "a timed builder": REGISTER("start = time.time()", "CONFIG[k] = 1", "log.info('built in %s', time.time() - start)"),
    "a time kept for the message": REGISTER("start = time.perf_counter()", "CONFIG[k] = 1", "took = time.perf_counter() - start", "took *= 1000", "print(f'{k}: {took:.1f}')"),
    "under a condition": REGISTER("if os.environ.get('DEBUG'):", "    log.info(k)", "elif time.time() > 0:", "    print(k.upper())", "CONFIG[k] = 1"),
    "last in a try": REGISTER("try:", "    CONFIG[k] = 1", "    log.debug('done %s', k)", "except KeyError:", "    CONFIG[k] = 2"),
    "a plain message before a change in a try": REGISTER("try:", "    log.info('a')", "    CONFIG[k] = 5", "except KeyError:", "    CONFIG[k] = 2"),
    "a function a try calls, with a plain message": filled("def load():", "    print('load', f'{CONFIG}')", "    CONFIG['base'] = 1", "", "try:", "    load()", "except KeyError:", "    CONFIG['base'] = 2"),
    "a logger of a class": filled("import logging", "", "class Loader:", "    log = logging.getLogger(__name__)", "    def load(self, k):", "        self.log.debug(k)", "        CONFIG[k] = 1", "", "Loader().load('base')"),
    "a top-level loop": filled("for k in ['base']:", "    CONFIG[k] = 1", "    print(k, time.time())"),
  });
  assert.deepEqual(Object.entries(found).filter(([, effects]) => effects.length > 0), []);
});

test("what reaches a filled value through a condition, a return, a try or a key is still counted", async (t) => {
  const found = await formEffects(t, {
    "an early return": REGISTER("if os.environ.get('X'):", "    return", "CONFIG[k] = 1"),
    "an early return after a message": REGISTER("if os.environ.get('X'):", "    log.info(k)", "    return", "CONFIG[k] = 1"),
    "a flag": REGISTER("big = time.time() > 1", "log.info(big)", "if big:", "    CONFIG[k] = 2"),
    "a key": REGISTER("name = os.environ.get('X', k)", "log.info(name)", "CONFIG[name] = 1"),
    "a try": REGISTER("try:", "    print(os.environ['X'])", "    CONFIG[k] = 1", "except KeyError:", "    CONFIG[k] = 2"),
    "a suppressed block": REGISTER("import contextlib", "with contextlib.suppress(KeyError):", "    print(os.environ['X'])", "    CONFIG[k] = 1"),
    "a message that changes a local": REGISTER("data = {}", "print(data.update(os.environ))", "CONFIG[k] = data"),
    "a message that hands a local on": REGISTER("data = []", "print(data.extend(os.environ))", "CONFIG[k] = data"),
    "a message that binds a name": REGISTER("print(now := time.time())", "CONFIG[k] = now"),
    "a change in a message": REGISTER("print(CONFIG.update(base=time.time()))"),
    "a change in a condition": REGISTER("if CONFIG.setdefault('at', time.time()):", "    log.info(k)"),
    "a message into a file": REGISTER("print(os.environ.get('X'), file=CONFIG['out'])", "CONFIG[k] = 1"),
    "a print of the file": filled("def print(value):", "    CONFIG['base'] = value", "", "print(time.time())"),
  });
  const missed = Object.entries(found).filter(([, effects]) => !effects.some((effect) => /^(external:clock|env:)/.test(effect)));
  assert.deepEqual(missed, []);
});

test("an import that fills a module value without reading outside is no effect", async (t) => {
  const found = await formEffects(t, {
    "a pure loader": filled("def load():", "    CONFIG['base'] = sum(range(4))", "", "load()"),
    "pure values handed over": filled("def fill(table, value):", "    table['base'] = value * 2", "", "fill(CONFIG, 21)"),
    "a clock that is only printed": filled("started = time.time()", "print(started, time.time())"),
    "another function reads": filled("def banner():", "    print(os.environ.get('HOME'))", "", "def fill(table):", "    table['base'] = 1", "", "def setup(table):", "    fill(table)", "    banner()", "", "setup(CONFIG)", "banner()"),
    "nobody calls it at import": filled("def refresh():", "    CONFIG['base'] = time.time()"),
    "only named": filled("def refresh():", "    CONFIG['base'] = time.time()", "", "HOOKS = [refresh, lambda: CONFIG.update(base=time.time())]"),
    "under the main guard": filled("if __name__ == '__main__':", "    CONFIG['base'] = int(time.time())"),
    "a loader of the main guard": "import time\n\nBASE = 5\n\ndef reset():\n    global BASE\n    BASE = int(time.time())\n\nif __name__ == '__main__':\n    reset()\n    BASE = time.time()\n\ndef f(n: int) -> int:\n    return n + BASE\n",
  });
  assert.deepEqual(Object.entries(found).filter(([, effects]) => effects.length > 0), []);
});

const PRINTED_TABLE = (...lines: string[]): string =>
  filled("import logging", "", "log = logging.getLogger(__name__)", "", ...lines);

test("handing a filled table to a call that only speaks is no change of it", async (t) => {
  const found = await formEffects(t, {
    "a logger": PRINTED_TABLE("CONFIG['base'] = 5", "log.info('built %s', CONFIG)"),
    "a logger under a condition": PRINTED_TABLE("CONFIG['base'] = 5", "if os.environ.get('DEBUG_X'):", "    log.info('built %s', CONFIG)"),
    "the logging module": PRINTED_TABLE("if time.time() > 0:", "    logging.debug('built %s', CONFIG)"),
    "a print": PRINTED_TABLE("if os.environ.get('DEBUG_X'):", "    print('built', CONFIG)"),
    "in a filling function": PRINTED_TABLE("def load():", "    CONFIG['base'] = 5", "    if os.environ.get('DEBUG_X'):", "        log.info('built %s', CONFIG)", "", "load()"),
  });
  assert.deepEqual(Object.entries(found).filter(([, effects]) => effects.length > 0), []);
  const handed = await formEffects(t, {
    "an unknown call": PRINTED_TABLE("if os.environ.get('DEBUG_X'):", "    unknown(CONFIG)"),
    "a method of no logger": PRINTED_TABLE("import copy", "if os.environ.get('DEBUG_X'):", "    copy.other(CONFIG)"),
    "a print of the caller": PRINTED_TABLE("def load(print):", "    if os.environ.get('DEBUG_X'):", "        print(CONFIG)", "", "load(unknown)"),
  });
  assert.deepEqual(Object.entries(handed).filter(([, effects]) => !effects.some((effect) => effect.startsWith("env:"))), []);
});

const CLASS_READ = (expression: string): string => `def f(n: int) -> str:\n    return f"{n % 10}-{${expression}}"\n`;
const classed = (head: string, expression: string, ...body: string[]): string =>
  `import os\nimport time\nimport enum\nimport dataclasses\nimport typing\n\n${head}\n${body.join("\n")}\n\n${CLASS_READ(expression)}`;
/** Each shape of a class that keeps a value, with the outside read or the pure one in its place. */
const CLASS_FORMS = (value: string): Record<string, string> => ({
  "an attribute": classed("class Config:", "Config.X", `    X = ${value}`),
  "an annotated attribute": classed("class Config:", "Config.X", `    X: str = ${value}`),
  "an Enum": classed("class Mode(enum.Enum):", "Mode.CUR.value", `    CUR = ${value}`),
  "an IntEnum": classed("class Mode(enum.IntEnum):", "int(Mode.CUR)", `    CUR = len(str(${value}))`),
  "a walked Enum": classed("class Mode(enum.Enum):", "[m.value for m in Mode]", `    CUR = ${value}`),
  "an Enum looked up by value": classed("class Mode(enum.Enum):", "Mode('eu')", `    CUR = ${value}`),
  "a dataclass default": classed("@dataclasses.dataclass\nclass Config:", "Config().x", `    x: str = ${value}`),
  "a default factory": classed("@dataclasses.dataclass\nclass Config:", "Config().x", `    x: str = dataclasses.field(default_factory=lambda: ${value})`),
  "a NamedTuple default": classed("class Config(typing.NamedTuple):", "Config().x", `    x: str = ${value}`),
  "a nested class": classed("class Config:", "Config.DB.HOST", "    class DB:", `        HOST = ${value}`),
  "a table": classed("class Config:", "Config.TABLE['a']", `    TABLE = {'a': ${value}}`),
  "an inherited attribute": classed("class Base:", "Config.X", `    X = ${value}`, "", "class Config(Base):", "    pass"),
  "through self": classed("class Config:", "Config().get()", `    X = ${value}`, "    def get(self):", "        return self.X"),
  "through cls": classed("class Config:", "Config.get()", `    X = ${value}`, "    @classmethod", "    def get(cls):", "        return cls.X"),
  "through an instance": classed("class Config:", "c.X", `    X = ${value}`, "", "c = Config()"),
  "a local instance": `import os\nimport time\n\nclass Config:\n    X = ${value}\n\ndef f(n: int) -> str:\n    c = Config()\n    return f"{n % 10}-{c.X}"\n`,
  "a name of the same body": classed("class Config:", "Config.URL", `    HOST = ${value}`, "    URL = f'http://{HOST}'"),
  "a condition in the body": classed("class Config:", "Config.X", `    if ${value}:`, "        X = 'a'", "    else:", "        X = 'b'"),
  "a loop in the body": classed("class Config:", "Config.T", "    T = {}", `    for k in [${value}]:`, "        T[k] = 1"),
  "a function of the file": classed(`def load():\n    return ${value}\n\nclass Config:`, "Config.X", "    X = load()"),
  "getattr": classed("class Config:", "getattr(Config, 'X')", `    X = ${value}`),
  "handed over": classed("def pick(c):\n    return c.__name__\n\nclass Config:", "pick(Config)", `    X = ${value}`),
  "a compared instance": classed("@dataclasses.dataclass\nclass Config:", "Config() == Config('a')", `    x: str = ${value}`),
  "a printed module instance": classed("@dataclasses.dataclass\nclass Config:", "str(C)", `    x: str = ${value}`, "", "C = Config()"),
  "registered by a function": classed("@dataclasses.dataclass\nclass Config:", "REG['a'].x", `    x: str = ${value}`, "", "REG = {}", "", "def fill():", "    REG['a'] = Config()", "", "fill()"),
});

test("what a class attribute a target reads is made from is an effect of the target", async (t) => {
  for (const read of ["os.environ.get('APP', 'eu')", "str(time.time())"]) {
    const found = await formEffects(t, CLASS_FORMS(read));
    const missed = Object.entries(found).filter(([, effects]) => !effects.some((effect) => /^(external:clock|env:)/.test(effect)));
    assert.deepEqual(missed, [], read);
  }
  const elsewhere: Record<string, Record<string, string>> = {
    "a class of another file": { "conf.py": "import os\n\nclass Config:\n    X = os.environ.get('APP')\n", "m.py": `from conf import Config\n\n${CLASS_READ("Config.X")}` },
    "an instance of another file": { "conf.py": "import os\n\nclass Config:\n    X = os.environ.get('APP')\n\nC = Config()\n", "m.py": `from conf import C\n\n${CLASS_READ("C.X")}` },
    "set after the body": { "m.py": classed("class Config:", "Config.X", "    X = 'a'", "", "Config.X = os.environ.get('APP')") },
  };
  for (const [name, files] of Object.entries(elsewhere)) {
    assert.notDeepEqual(await analysed(t, files, ["f"]), [], name);
  }
});

test("a class whose read attributes are pure is no effect", async (t) => {
  // `getattr` on a value of the file is refused whatever it holds.
  const { getattr: _, ...pure } = CLASS_FORMS("'eu'");
  const found = await formEffects(t, {
    ...pure,
    "only other attributes read outside": classed("class Config:", "Config.X + Config().get()", "    X = 'a'", "    HOME = os.environ.get('HOME')", "    STARTED = time.time()", "    def get(self):", "        return self.X"),
    "an instance that reads one attribute": classed("class Config:", "c.X + str(isinstance(c, Config))", "    X = 'a'", "    HOME = os.environ.get('HOME')", "", "c = Config()"),
    "a logger of a class that hands itself on": classed("import logging\n\nclass Config:", "Config().me().get()", "    log = logging.getLogger(__name__)", "    def me(self):", "        return self", "    def get(self):", "        return 'a'"),
    "a raised class": classed("class Bad(Exception):\n    at = time.time()\n\ndef check(n):\n    if n > 99:\n        raise Bad(n)\n    return n\n", "check(n)"),
  });
  assert.deepEqual(Object.entries(found).filter(([, effects]) => effects.length > 0), []);
});

/** A target that computes with the value and hands the result back. */
const returned = (head: string, expression: string, ...body: string[]): string =>
  `import os\nimport time\n\n${head}\n${body.join("\n")}\n\ndef f(n: int) -> int:\n    return ${expression} + n\n`;
const DERIVED = (body: string[], expression = "Config.BASE"): string => returned("class Config:", expression, ...body);

test("a class constant made of other constants is read as the value it is", async (t) => {
  const found = await formEffects(t, {
    "a name of the body": DERIVED(["    RAW = 5", "    BASE = RAW"]),
    "an operation": DERIVED(["    RAW = 5", "    BASE = RAW * 2 - 5"]),
    "a chain": DERIVED(["    A = 1", "    B = A + 1", "    BASE: int = B * B"]),
    "an attribute of another class": returned("class Base:\n    RAW = 5\n\nclass Config:", "Config.BASE", "    BASE = Base.RAW"),
    "a tuple": DERIVED(["    A = 5", "    BASE = (A, 6)"], "Config.BASE[0]"),
    "through self": DERIVED(["    RAW = 5", "    BASE = RAW", "    def get(self):", "        return self.BASE"], "Config().get()"),
  });
  assert.deepEqual(Object.entries(found).filter(([, effects]) => effects.length > 0), []);
  const kept = await formEffects(t, {
    "a list": DERIVED(["    RAW = [5]", "    BASE = RAW"]),
    "an unknown call": DERIVED(["    RAW = object()", "    BASE = RAW"]),
    "bound twice": DERIVED(["    RAW = 5", "    RAW = [5]", "    BASE = RAW"]),
    "set from outside": DERIVED(["    RAW = 5", "    BASE = RAW", "", "def change():", "    Config.RAW = []"]),
    "a clock": DERIVED(["    RAW = time.time()", "    BASE = RAW"]),
    "the environment": returned("class Base:\n    RAW = os.environ.get('APP')\n\nclass Config:", "Config.BASE", "    BASE = Base.RAW"),
  });
  assert.deepEqual(Object.entries(kept).filter(([, effects]) => effects.length === 0), []);
});

const SET_CLASS = (...lines: string[]): string =>
  `import os\nimport time\n\nclass Config:\n    BASE = 5\n    DEBUG = 0\n\nclass Other:\n    BASE = 1\n\n${lines.join("\n")}\n\ndef f(n: int) -> int:\n    return Config.BASE + n\n`;

test("a class attribute set during the import without naming it in a statement is filled then", async (t) => {
  const override = ["for k, v in os.environ.items():", "    if hasattr(Config, k):", "        setattr(Config, k, int(v))"];
  const found = await formEffects(t, {
    "setattr": SET_CLASS("setattr(Config, 'BASE', int(time.time()))"),
    "over the environment": SET_CLASS(...override),
    "over listed names": SET_CLASS("for k in ('BASE', 'DEBUG'):", "    if k in os.environ:", "        setattr(Config, k, int(os.environ[k]))"),
    "in a loader": SET_CLASS("def load():", ...override.map((line) => `    ${line}`), "", "load()"),
    "in a loader that is given the class": SET_CLASS("def load(target):", "    setattr(target, 'BASE', int(time.time()))", "", "load(Config)"),
    "in a classmethod": `import os\n\nclass Config:\n    BASE = 5\n\n    @classmethod\n    def load(cls):\n        for k, v in os.environ.items():\n            setattr(cls, k, int(v))\n\nConfig.load()\n\ndef f(n: int) -> int:\n    return Config.BASE + n\n`,
    "another name of the class": SET_CLASS("Alias = Config", "setattr(Alias, 'BASE', int(time.time()))"),
  });
  const missed = Object.entries(found).filter(([, effects]) => !effects.some((effect) => /^(external:clock|env:)/.test(effect)));
  assert.deepEqual(missed, []);
  const kept = await formEffects(t, {
    "pure values": SET_CLASS("for k, v in {'BASE': 5}.items():", "    setattr(Config, k, v)"),
    "another class": SET_CLASS("setattr(Other, 'BASE', int(time.time()))"),
    "another attribute": SET_CLASS("setattr(Config, 'DEBUG', int(time.time()))"),
    "a pure loader": SET_CLASS("def load(target):", "    setattr(target, 'BASE', 7)", "", "load(Config)"),
  });
  assert.deepEqual(Object.entries(kept).filter(([, effects]) => effects.length > 0), []);
});

/** Functions of a target in which names are assigned to each other in a circle. */
const CIRCLES: Record<string, string> = {
  "through a loop": "    best = Config\n    for _i in range(n):\n        candidate = best\n        best = candidate\n    return best.X + n",
  "saved and put back": "    pos = Config\n    saved = pos\n    pos = saved\n    return pos.X + n",
  "a name of itself": "    m = Config\n    m = m\n    return m.X + n",
  "two names": "    cur = Config()\n    prev = cur\n    cur = prev\n    return cur.X + n",
};
const circled = (value: string, body: string, ...after: string[]): string =>
  `import os\n\nclass Config:\n    X = ${value}\n\ndef f(n: int) -> int:\n${body}\n${after.join("\n")}\n`;

test("names assigned to each other in a circle are each followed once", async (t) => {
  const pure = await formEffects(t, Object.fromEntries(Object.entries(CIRCLES).map(([name, body]) => [name, circled("5", body)])));
  assert.deepEqual(Object.entries(pure).filter(([, effects]) => effects.length > 0), []);
  // The class is handed back after the circle, so every attribute of it is read.
  const escaped = await formEffects(
    t,
    Object.fromEntries(
      Object.entries(CIRCLES).map(([name, body]) => [
        name,
        circled("5\n    HOME = os.environ.get('HOME')", body.replace(/return (\w+)\.X \+ n$/, "print($1)\n    return n")),
      ]),
    ),
  );
  assert.deepEqual(Object.entries(escaped).filter(([, effects]) => !effects.some((effect) => effect.startsWith("env:"))), []);
});

/** `length` class constants, each made of the one before it three times. */
const chain = (length: number, first: string): string => {
  const rest = Array.from({ length }, (_, i) => `    A${i + 1} = A${i} + A${i} - A${i}`);
  return `import time\n\nclass Config:\n    A0 = ${first}\n${rest.join("\n")}\n\ndef f(n: int) -> int:\n    return Config.A${length} + n\n`;
};

test("a long chain of class constants is resolved in one go", { timeout: 30_000 }, async (t) => {
  const found = await formEffects(t, { "30 lines": chain(30, "5"), "800 lines": chain(800, "5") });
  assert.deepEqual(found, { "30 lines": [], "800 lines": [] });
  const clock = await formEffects(t, { "30 lines": chain(30, "int(time.time())"), "800 lines": chain(800, "int(time.time())") });
  assert.deepEqual(Object.entries(clock).filter(([, effects]) => !effects.includes("external:clock")), []);
});

const LOCAL_CLASS = (...body: string[]): string => filled("def load():", ...body.map((line) => `    ${line}`), "", "load()");
const TRIED = (...body: string[]): string =>
  filled("def load():", ...body.map((line) => `    ${line}`), "", "try:", "    load()", "except KeyError:", "    CONFIG['base'] = 2");

test("the body of a class of a function and a message that may fail inside a try are read", async (t) => {
  const found = await formEffects(t, {
    "a class of a function": LOCAL_CLASS("class Local:", "    rate = int(os.environ.get('R', '5'))", "CONFIG['base'] = Local.rate"),
    "a class of a function, in a block": LOCAL_CLASS("class Local:", "    if True:", "        rate = time.time()", "CONFIG['base'] = Local.rate"),
    "a print in a function a try calls": TRIED("print(os.environ['X'])", "CONFIG['base'] = 1"),
    "a print last in a function a try calls": TRIED("CONFIG['base'] = 1", "print(os.environ['X'])"),
    "a function further down": filled("def show():", "    print(os.environ['X'])", "", "def load():", "    show()", "    CONFIG['base'] = 1", "", "try:", "    load()", "except KeyError:", "    CONFIG['base'] = 2"),
    "a print last in a try": filled("try:", "    CONFIG['base'] = 1", "    print(os.environ['X'])", "except KeyError:", "    CONFIG['base'] = 2"),
    "a condition": TRIED("if os.environ['X']:", "    print('x')", "CONFIG['base'] = 1"),
    "a kept value": TRIED("at = os.environ['X']", "print(at)", "CONFIG['base'] = 1"),
  });
  const missed = Object.entries(found).filter(([, effects]) => !effects.some((effect) => /^(external:clock|env:)/.test(effect)));
  assert.deepEqual(missed, []);
});
