// Go recorder of references/engine.md sections 2.2, 2.3, 4, 7 and 8, against a module written to a temp folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { getRecorder } from "../src/lang/index.ts";
import type { Encoded, TypeDecl, Unit } from "../src/schema.ts";

const recorder = await getRecorder("go");

const hasGo = spawnSync("go", ["version"]).status === 0;
// With TS_REPACK_REQUIRE_GO=1 a missing go is not skipped: every test then fails.
const skip = !hasGo && process.env.TS_REPACK_REQUIRE_GO !== "1" && "go is not on PATH";

const FIXTURE = new Map<string, string>([
  ["go.mod", "module fixture\n\ngo 1.24\n"],
  [
    "basic.go",
    `package fixture

import (
	"errors"
	"fmt"
	"sort"
	"strings"
)

const limit = 100

var labels = []string{"low", "mid", "high"}

type Item struct {
	ID    int
	Name  string
	price int
}

func half(n int) int { return n / 2 }

func quarter(n int) int { return half(half(n)) }

func Divide(a, b int) (int, error) {
	if b == 0 {
		return 0, errors.New("divide by zero")
	}
	return a / b, nil
}

func Take(xs []int, n int) (int, error) {
	sum := 0
	for i := range xs {
		if i == n {
			return sum, fmt.Errorf("stopped at %d", n)
		}
		sum += xs[i]
		xs[i] = 0
	}
	return sum, nil
}

func Check(n int) error {
	if n > limit {
		return errors.New("too big")
	}
	return nil
}

func First(xs []int) int { return xs[0] }

func MustPositive(n int) int {
	if n <= 0 {
		panic(fmt.Sprintf("not positive: %d", n))
	}
	return n
}

func SortInts(xs []int) { sort.Ints(xs) }

func Reverse(xs []int) []int {
	for i, j := 0, len(xs)-1; i < j; i, j = i+1, j-1 {
		xs[i], xs[j] = xs[j], xs[i]
	}
	return xs
}

func Clone(xs []int) []int { return append([]int(nil), xs...) }

func Bump(counts map[string]int, key string) map[string]int {
	counts[key]++
	return counts
}

func Drop(counts map[string]int, key string) { delete(counts, key) }

func FirstKey(counts map[string]int) string {
	for key := range counts {
		return key
	}
	return ""
}

func Twice(n int64) int64 { return n * 2 }

func Narrow(n int8) int8 { return n }

func Scale(x float64) float64 { return x * 1 }

func SortItems(items []Item) {
	sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })
}

func Rename(item *Item, name string) *Item {
	if item == nil {
		return nil
	}
	item.Name = strings.ToUpper(name)
	item.price++
	return item
}

func Show(name string) string {
	fmt.Println("hi", name)
	return labels[len(name)%len(labels)]
}
`,
  ],
  [
    "effects.go",
    `package fixture

import (
	"net"
	"os"
	"os/exec"
)

var counter int
var stats = map[string]int{}

func save(path string) error { return os.WriteFile(path, []byte("x"), 0o600) }

func Persist(path string) bool {
	if path == "" {
		return false
	}
	return save(path) == nil
}

func Home() string { return os.Getenv("HOME") }

func Command(name string) string { return exec.Command(name).Path }

func Reach(address string) bool {
	if address == "" {
		return false
	}
	conn, err := net.Dial("tcp", address)
	if err != nil {
		return false
	}
	return conn.Close() == nil
}

func Count() int {
	counter++
	return counter
}

func add(m map[string]int) { m["n"]++ }

func ByArgument() bool {
	add(stats)
	return true
}

func ByAlias() bool {
	alias := stats
	alias["n"]++
	return true
}

func ByReturn() map[string]int { return stats }
`,
  ],
  [
    "branch.go",
    `package fixture

func sign(n int) string {
	if n < 0 {
		return "negative"
	}
	return "other"
}

func Sign(n int) string { return sign(n) }

func Unused(n int) int {
	return n + 1
}

func Grade(score int) string {
	if score >= 90 {
		return "A"
	}
	return "F"
}
`,
  ],
  [
    "shapes.go",
    `package fixture

func Generic[T any](x T) T { return x }

func Apply(f func(int) int, n int) int { return f(n) }

func Drain(c chan int) int { return <-c }

func Describe(x interface{}) bool { return x == nil }

func Variadic(xs ...int) int { return len(xs) }

func Shape(small int8, wide uint16, count uint, raw []byte, fixed [2]string, counts map[string]int, item *Item) (int, string, error) {
	return 0, "", nil
}
`,
  ],
  [
    "limits.go",
    `package fixture

func Spin(n int) int {
	for n > 0 {
	}
	return n
}

func Hog(n int) int {
	block := make([]byte, n)
	for i := 0; i < len(block); i += 4096 {
		block[i] = 1
	}
	return len(block)
}
`,
  ],
  [
    "shop/price.go",
    `package shop

func tax(n int) int { return n / 10 }

func Total(n int) int { return n + tax(n) }
`,
  ],
]);

const work = mkdtempSync(join(tmpdir(), "ts-repack-go-"));
const root = join(work, "source");
const unitDir = join(work, "unit");
mkdirSync(unitDir);
for (const [path, text] of FIXTURE) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
process.env.GOCACHE = join(work, "gocache");
process.env.GOPATH = join(work, "gopath");
process.env.GOTOOLCHAIN = "local";
after(() => {
  // The module cache under GOPATH is read-only, but this fixture has no dependencies to fill it.
  rmSync(work, { recursive: true, force: true });
});

const int: TypeDecl = { kind: "int" };
const int8: TypeDecl = { kind: "int", min: -128, max: 127 };
const string: TypeDecl = { kind: "string" };
const bool: TypeDecl = { kind: "bool" };
const float: TypeDecl = { kind: "float" };
const nothing: TypeDecl = { kind: "undefined" };
const ints: TypeDecl = { kind: "list", items: int };
const counts: TypeDecl = { kind: "dict", keys: string, values: int, ordered: false };
const item: TypeDecl = {
  kind: "record",
  fields: [
    { name: "ID", type: int },
    { name: "Name", type: string },
    { name: "price", type: int },
  ],
};
const itemPointer: TypeDecl = { kind: "union", anyOf: [item, { kind: "null" }] };

type Signature = [file: string, params: TypeDecl[], returns: TypeDecl];

const SIGNATURES = new Map<string, Signature>([
  ["quarter", ["basic.go", [int], int]],
  ["Divide", ["basic.go", [int, int], int]],
  ["Take", ["basic.go", [ints, int], int]],
  ["Check", ["basic.go", [int], nothing]],
  ["First", ["basic.go", [ints], int]],
  ["MustPositive", ["basic.go", [int], int]],
  ["SortInts", ["basic.go", [ints], nothing]],
  ["Reverse", ["basic.go", [ints], ints]],
  ["Clone", ["basic.go", [ints], ints]],
  ["Bump", ["basic.go", [counts, string], counts]],
  ["Drop", ["basic.go", [counts, string], nothing]],
  ["FirstKey", ["basic.go", [counts], string]],
  ["Twice", ["basic.go", [int], int]],
  ["Narrow", ["basic.go", [int8], int8]],
  ["Scale", ["basic.go", [float], float]],
  ["SortItems", ["basic.go", [{ kind: "list", items: item }], nothing]],
  ["Rename", ["basic.go", [itemPointer, string], itemPointer]],
  ["Show", ["basic.go", [string], string]],
  ["Persist", ["effects.go", [string], bool]],
  ["Home", ["effects.go", [], string]],
  ["Command", ["effects.go", [string], string]],
  ["Reach", ["effects.go", [string], bool]],
  ["Count", ["effects.go", [], int]],
  ["ByArgument", ["effects.go", [], bool]],
  ["ByAlias", ["effects.go", [], bool]],
  ["ByReturn", ["effects.go", [], counts]],
  ["Sign", ["branch.go", [int], string]],
  ["Spin", ["limits.go", [int], int]],
  ["Hog", ["limits.go", [int], int]],
  ["Total", ["shop/price.go", [int], int]],
]);

function unitOf(names: string[], signatures: Map<string, Signature> = SIGNATURES): Unit {
  const targets = names.map((name) => {
    const signature = signatures.get(name);
    assert.ok(signature, `no signature for ${name}`);
    const [file, params, returns] = signature;
    return { name, file, params: params.map((type, index) => ({ name: `p${index}`, type })), returns };
  });
  return {
    schema: 1,
    unit: "fixture",
    language: "go",
    source: { root: "../source", files: [...new Set(targets.map((target) => target.file))] },
    targets,
    decisions: [],
  };
}

type CallSpec = [target: string, ...args: Encoded[]];

async function run(
  specs: CallSpec[],
  options: { coverage?: boolean; timeoutMs?: number; memoryMb?: number; signatures?: Map<string, Signature> } = {},
) {
  const { coverage = false, timeoutMs = 5000, memoryMb = 1024, signatures } = options;
  const calls = specs.map(([target, ...args], index) => ({
    id: `${target}-${String(index + 1).padStart(4, "0")}`,
    target,
    args,
  }));
  const result = await recorder.run({
    unit: unitOf([...new Set(calls.map((call) => call.target))], signatures),
    unitDir,
    sourceRoot: root,
    calls,
    hashSeed: 1,
    coverage,
    timeoutMs,
    memoryMb,
  });
  assert.deepEqual(
    result.results.map((entry) => entry.id),
    calls.map((call) => call.id),
  );
  return { ...result, observations: result.results.map((entry) => entry.observation) };
}

function snapshot(dir: string): [string, string][] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((path) => statSync(join(dir, path)).isFile())
    .sort()
    .map((path) => [path, readFileSync(join(dir, path), "base64")]);
}

const returned = (value: Encoded) => ({ ok: true, value });
const undefinedValue: Encoded = { $undefined: true };
const dict = (...entries: [string, number][]) => ({ $dict: entries });
const record = (id: number, name: string, price: number) => ({
  $object: [
    ["ID", id],
    ["Name", name],
    ["price", price],
  ] as [string, Encoded][],
});
const base64 = (text: string) => Buffer.from(text).toString("base64");

test("analyze reads Go types, sized ranges and constants of reachable functions", { skip }, async () => {
  const functions = await recorder.analyze(root, ["basic.go", "branch.go", "shapes.go"]);
  const find = (name: string) => {
    const found = functions.find((entry) => entry.name === name);
    assert.ok(found, `analyze did not report ${name}`);
    return found;
  };
  const shape = find("Shape");
  assert.equal(shape.unsupported, null);
  assert.equal(shape.file, "shapes.go");
  assert.deepEqual(
    shape.params.map((param) => [param.name, param.type]),
    [
      ["small", int8],
      ["wide", { kind: "int", min: 0, max: 65535 }],
      ["count", { kind: "int", min: 0 }],
      ["raw", { kind: "bytes", mutable: true }],
      ["fixed", { kind: "tuple", items: [string, string] }],
      ["counts", counts],
      ["item", itemPointer],
    ],
  );
  assert.deepEqual(shape.returns, { kind: "tuple", items: [int, string] });
  assert.deepEqual(find("Divide").returns, int);
  assert.deepEqual(find("Check").returns, nothing);
  assert.equal(find("quarter").unsupported, null);
  const grade = find("Grade").constants;
  for (const constant of [90, "A", "F"]) {
    assert.ok(grade.includes(constant), `missing constant ${constant}`);
  }
});

test("analyze gives a reason for functions that cannot be ported", { skip }, async () => {
  const functions = await recorder.analyze(root, ["shapes.go"]);
  for (const name of ["Generic", "Apply", "Drain", "Describe", "Variadic"]) {
    const found = functions.find((entry) => entry.name === name);
    assert.ok(found?.unsupported, `${name} has no unsupported reason`);
  }
});

test("calls unexported functions and functions of a package in a subfolder", { skip }, async () => {
  const { observations, effects, gaps } = await run([
    ["quarter", 40],
    ["Total", 50],
  ]);
  assert.deepEqual(observations, [returned(10), returned(55)]);
  assert.deepEqual(effects, []);
  assert.deepEqual(gaps, []);
});

test("reads the last error result as the error observation", { skip }, async () => {
  const { observations } = await run([
    ["Divide", 7, 2],
    ["Divide", 7, 0],
    ["Check", 1],
    ["Check", 101],
  ]);
  assert.deepEqual(observations, [
    returned(3),
    { ok: false, error: { kind: "error", message: "divide by zero" } },
    returned(undefinedValue),
    { ok: false, error: { kind: "error", message: "too big" } },
  ]);
});

test("reports a non-zero value returned with an error, and the mutation before it", { skip }, async () => {
  const { observations } = await run([["Take", [3, 4, 5], 2]]);
  assert.deepEqual(observations, [
    { ok: false, error: { kind: "error", message: "stopped at 2", partial: 7 }, argsAfter: [[0, 0, 5], 2] },
  ]);
});

test("reports a panic and goes on with the next call", { skip }, async () => {
  const { observations } = await run([
    ["MustPositive", -1],
    ["First", []],
    ["MustPositive", 2],
  ]);
  assert.deepEqual(observations, [
    { ok: false, error: { kind: "panic", message: "not positive: -1" } },
    { ok: false, error: { kind: "panic", message: "runtime error: index out of range [0] with length 0" } },
    returned(2),
  ]);
});

test("observes in-place changes of slices and whether the result is the argument", { skip }, async () => {
  const { observations, effects } = await run([
    ["SortInts", [3, 1, 2]],
    ["SortInts", [1, 2, 3]],
    ["Reverse", [1, 2, 3]],
    ["Clone", [1, 2, 3]],
  ]);
  assert.deepEqual(observations, [
    { ok: true, value: undefinedValue, argsAfter: [[1, 2, 3]] },
    returned(undefinedValue),
    { ok: true, value: [3, 2, 1], argsAfter: [[3, 2, 1]], identity: [[["value"], ["args", 0]]] },
    returned([1, 2, 3]),
  ]);
  assert.deepEqual(effects, []);
});

test("observes in-place changes of maps and writes their keys in canonical order", { skip }, async () => {
  const { observations } = await run([
    ["Bump", dict(["b", 2], ["a", 1]), "c"],
    ["Drop", dict(["b", 2], ["a", 1]), "b"],
    ["Drop", dict(["b", 2], ["a", 1]), "z"],
  ]);
  const bumped = dict(["a", 1], ["b", 2], ["c", 1]);
  assert.deepEqual(observations, [
    { ok: true, value: bumped, argsAfter: [bumped, "c"], identity: [[["value"], ["args", 0]]] },
    { ok: true, value: undefinedValue, argsAfter: [dict(["a", 1]), "b"] },
    returned(undefinedValue),
  ]);
});

test("does not hide an original that depends on map iteration order", { skip }, async () => {
  const many = dict(...Array.from({ length: 20 }, (_, index): [string, number] => [`k${index}`, index]));
  const { observations } = await run(Array.from({ length: 40 }, (): CallSpec => ["FirstKey", many]));
  const distinct = new Set(observations.map((observation) => JSON.stringify(observation)));
  assert.ok(distinct.size > 1, "40 calls returned the same first key");
});

test("does not round or wrap numbers outside the declared or the Go range", { skip }, async () => {
  const { observations } = await run([
    ["Twice", Number.MAX_SAFE_INTEGER],
    ["Narrow", 200],
    ["Narrow", -128],
  ]);
  for (const observation of observations.slice(0, 2)) {
    assert.deepEqual(Object.keys(observation).sort(), ["ok", "unsupported"]);
    assert.equal(observation.ok, false);
  }
  assert.deepEqual(observations[2], returned(-128));
});

test("carries an int64 exactly when the unit declares bigint", { skip }, async () => {
  const bigint: TypeDecl = { kind: "bigint" };
  const signatures = new Map<string, Signature>([["Twice", ["basic.go", [bigint], bigint]]]);
  const { observations } = await run([["Twice", { $bigint: "4611686018427387901" }]], { signatures });
  assert.deepEqual(observations, [returned({ $bigint: "9223372036854775802" })]);
});

test("keeps the float marks of negative zero, whole floats and non-numbers", { skip }, async () => {
  const marked = ["-0", "1", "NaN", "-Infinity"].map((text) => ({ $float: text }));
  const { observations } = await run([...marked, 2.5].map((value): CallSpec => ["Scale", value]));
  assert.deepEqual(observations, [...marked, 2.5].map(returned));
});

test("passes structs with unexported fields, and pointers to them", { skip }, async () => {
  const { observations } = await run([
    ["Rename", record(1, "a", 5), "bo"],
    ["Rename", null, "bo"],
    // Sorting moves struct values between positions: that is a change of contents, not of identity.
    ["SortItems", [record(2, "b", 0), record(1, "a", 0)]],
  ]);
  const renamed = record(1, "BO", 6);
  assert.deepEqual(observations, [
    { ok: true, value: renamed, argsAfter: [renamed, "bo"], identity: [[["value"], ["args", 0]]] },
    returned(null),
    { ok: true, value: undefinedValue, argsAfter: [[record(1, "a", 0), record(2, "b", 0)]] },
  ]);
});

test("puts what the target prints into the observation and not into effects", { skip }, async () => {
  const { observations, effects } = await run([["Show", "bo"]]);
  assert.deepEqual(observations, [{ ok: true, value: "high", stdout: base64("hi bo\n") }]);
  assert.deepEqual(effects, []);
});

test("reports input and output calls from the AST, through helpers too", { skip }, async () => {
  const { effects } = await run([
    ["Persist", ""],
    ["Home"],
    ["Command", "true"],
    ["Reach", ""],
  ]);
  const found = new Set(effects.map((effect) => `${effect.target}:${effect.kind}`));
  assert.deepEqual([...found].sort(), ["Command:process", "Home:env", "Persist:fs", "Reach:net"]);
  for (const effect of effects) {
    assert.equal(effect.via, "ast");
    assert.equal(effect.file, "effects.go");
    assert.ok(effect.line > 0);
  }
});

test("reports package variables that are changed or escape", { skip }, async () => {
  const names = ["Count", "ByArgument", "ByAlias", "ByReturn"];
  const { effects } = await run(names.map((name): CallSpec => [name]));
  const found = new Set(effects.map((effect) => `${effect.target}:${effect.kind}`));
  assert.deepEqual([...found].sort(), names.map((name) => `${name}:module-state`).sort());
});

test("reports uncovered blocks of the target and the functions it reaches", { skip }, async () => {
  const partial = await run([["Sign", 1]], { coverage: true });
  assert.ok(partial.gaps.length > 0, "the negative branch was not reported");
  for (const gap of partial.gaps) {
    assert.equal(gap.target, "Sign");
    assert.equal(gap.file, "branch.go");
    assert.equal(gap.what, "line");
    // Lines 4 and 5 are `if n < 0 {` and the return inside it.
    assert.ok(gap.line === 4 || gap.line === 5, `unexpected gap at line ${gap.line}`);
  }
  const full = await run([["Sign", 1], ["Sign", -1]], { coverage: true });
  assert.deepEqual(full.gaps, []);
});

test("records a timeout and runs the remaining calls", { skip }, async () => {
  const { observations } = await run(
    [
      ["Spin", 1],
      ["Spin", 0],
    ],
    { timeoutMs: 1000 },
  );
  assert.deepEqual(observations, [{ ok: false, timeout: true }, returned(0)]);
});

test("limits the memory of the harness and records the death as a crash", { skip }, async () => {
  const { observations } = await run(
    [
      ["Hog", 2 ** 30],
      ["Hog", 4096],
    ],
    { memoryMb: 512 },
  );
  const [first, second] = observations;
  assert.ok(first && "error" in first, "the allocation over the limit succeeded");
  assert.equal(first.error?.kind, "crash");
  assert.deepEqual(second, returned(4096));
});

test("leaves the source folder as it was", { skip }, async () => {
  const before = snapshot(root);
  await recorder.analyze(root, ["basic.go"]);
  await run(
    [
      ["quarter", 8],
      ["Total", 1],
    ],
    { coverage: true },
  );
  assert.deepEqual(snapshot(root), before);
  assert.deepEqual(
    before.map(([path]) => path),
    [...FIXTURE.keys()].sort(),
  );
});
