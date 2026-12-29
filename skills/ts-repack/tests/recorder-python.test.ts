// Python recorder: references/engine.md sections 2, 4, 7 and 8.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { getRecorder } from "../src/lang/index.ts";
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
    { ok: false, error: { kind: "ValueError", message: "rate out of range" } },
    { ok: false, error: { kind: "KeyError", message: "'missing'" } },
    { ok: false, error: { kind: "RateError", message: "bad rate" } },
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
    { ok: false, error: { kind: "ValueError", message: "late" }, argsAfter: [[1, 9]] },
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
  const { effects } = await run(source, [fn("hidden", [STR], INT)], calls("hidden", [path]));
  assert.ok(
    effects.some((effect) => effect.target === "hidden" && effect.kind === "fs" && effect.via === "runtime"),
    JSON.stringify(effects),
  );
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
  const { effects } = await run(source, targets, list);
  for (const name of names) {
    assert.ok(kindsOf(effects, name).has("module-state"), `${name}: ${JSON.stringify(effects)}`);
  }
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
    "m.py": `import os

def act(mode: str) -> str:
    if mode == "loop":
        while True:
            pass
    if mode == "exit":
        os._exit(7)
    if mode == "memory":
        return str(len(bytearray(2 ** 30)))
    if mode == "deep":
        return act(mode)
    return mode
`,
  });
  const got = await observe(source, [fn("act", [STR], STR)], calls("act", ["loop"], ["exit"], ["memory"], ["deep"], ["done"]), {
    timeoutMs: 1000,
    memoryMb: 256,
  });
  assert.deepEqual(got[0], { ok: false, timeout: true });
  assert.deepEqual(
    got.slice(1, 4).map((observation) => observation.error?.kind),
    ["crash", "MemoryError", "RecursionError"],
  );
  assert.deepEqual(got[4], { ok: true, value: "done" });
});
