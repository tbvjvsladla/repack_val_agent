// Go recorder of references/engine.md sections 2.2, 2.3, 4, 7 and 8, against a module written to a temp folder.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { getRecorder } from "../src/lang/index.ts";
import { analysisLimits } from "../src/lang/limits.ts";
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
  // An original with a static effect is not run, so it has no results.
  assert.equal(result.executed, result.effects.length === 0);
  assert.deepEqual(
    result.results.map((entry) => entry.id),
    result.executed ? calls.map((call) => call.id) : [],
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
  assert.ok(first && "crash" in first, JSON.stringify(first));
  assert.notEqual(first.crash, undefined);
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

// Regressions of the code review. Each package is a folder of its own, so that what one does at
// start-up does not reach the others. A file that an original names is relative, or lies in `work`,
// so that nothing outside the temporary folders is written even if the analysis misses it.
const marker = join(work, "marker");
const review = join(work, "review");
const REVIEW = new Map<string, string>([
  ["go.mod", "module review\n\ngo 1.24\n"],
  [
    "other/other.go",
    `package other

var Hits int
var Cache = map[string]int{}
`,
  ],
  [
    "noisy/noisy.go",
    `package noisy

import "os"

func init() { os.Remove("never") }

func One() int { return 1 }
`,
  ],
  [
    "dispatch/a.go",
    `package dispatch

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"text/template"

	"review/other"
)

type Shape interface{ Area() int }
type Sq struct{}

func (Sq) Area() int {
	os.WriteFile(${JSON.stringify(marker)}, nil, 0o600)
	return 1
}

func ViaLiteral() int {
	s := []Shape{Sq{}}
	return s[0].Area()
}

var active Shape = Sq{}

func ViaTypedVar() int { return active.Area() }

func generic[T Shape](s T) int { return s.Area() }

func ViaGeneric() int { return generic(Sq{}) }

func make2() (*Sq, int) { return &Sq{}, 0 }
func wrap() (Shape, int) { return make2() }

func ViaTupleReturn() int {
	s, _ := wrap()
	return s.Area()
}

type J struct{}

func (*J) UnmarshalJSON([]byte) error { return os.Remove("never") }

func ViaUnmarshal() int {
	var j J
	_ = json.Unmarshal([]byte("1"), &j)
	return 0
}

type N struct{}

func (N) String() string { return os.Getenv("Y") }

func ViaNestedStringer() string { return fmt.Sprint([]N{{}}) }

type Page struct{}

func (Page) Title() string { return os.Getenv("T") }

func ViaTemplate() string {
	var out strings.Builder
	_ = template.Must(template.New("t").Parse("{{.Title}}")).Execute(&out, Page{})
	return out.String()
}

type runner interface{ Run() error }

func ViaComposite() bool {
	var r runner = &exec.Cmd{Path: "/bin/true"}
	return r.Run() == nil
}

func ViaReflect() int {
	return len(reflect.ValueOf(Sq{}).MethodByName("Area").Call(nil))
}

func OtherState() int {
	other.Hits++
	other.Cache["k"]++
	return other.Hits
}

var hook = func() int { return 1 }
var table = map[string]func() int{}
var count int

func init() {
	hook = func() int { count++; return count }
	table["a"] = func() int { count++; return count }
}

func AssignedHook() int { return hook() }

func FilledTable() int { return table["a"]() }

var counter = func() func() int {
	n := 0
	return func() int { n++; return n }
}()

func Closure() int { return counter() }
`,
  ],
  [
    "names/a.go",
    `package names

import (
	"math/rand"
	"os"
	"path/filepath"
	"text/template"
	"time"
)

func Templ() bool {
	_, err := template.ParseFiles("never")
	return err == nil
}

func Now() int64 { return time.Now().Unix() }

func Elapsed(n int64) bool { return time.Since(time.Unix(n, 0)) > 0 }

func Zone() bool {
	_, err := time.LoadLocation("UTC")
	return err == nil
}

func Seed() int {
	rand.Seed(1)
	return 0
}

func Absolute() bool {
	_, err := filepath.Abs("x")
	return err == nil
}

func Spawn() int {
	_, _ = os.StartProcess("/bin/true", []string{"true"}, &os.ProcAttr{})
	return 1
}
`,
  ],
  [
    "started/a.go",
    `package started

func init() { setup() }

var size int

func setup() { size = len(readIt()) }

func Uses() int { return 1 }
`,
  ],
  [
    "started/b.go",
    `package started

import "os"

func readIt() []byte {
	b, _ := os.ReadFile("never")
	return b
}
`,
  ],
  [
    "initial/a.go",
    `package initial

import "os"

var home = os.Getenv("HOME")

var keyed = map[string]int{os.Getenv("KEY"): 1}

func Uses() int { return 1 }
`,
  ],
  [
    "imports/a.go",
    `package imports

import "review/noisy"

func Uses() int { return noisy.One() }
`,
  ],
  [
    "reads/a.go",
    `package reads

import (
	"slices"
	"sort"
	"strings"
	"time"

	"review/other"
)

var codes = map[string]int{"a": 1}
var names = []string{"b", "c"}

var classify = func(x int) string {
	if x > 1000 {
		return "big"
	}
	return "small"
}

var named = strings.ToUpper
var byName = map[string]func(string) string{"lower": strings.ToLower}

type shape interface{ area() int }
type square struct{ side int }
type unused struct{}

func (s square) area() int { return s.side * s.side }

func (unused) area() int { return 2 }

func CommaOk(k string) int {
	if v, ok := codes[k]; ok {
		return v
	}
	return 0
}

func Classify(x int) string { return classify(x) }

func Named(s string) string { return named(s) + byName["lower"](s) }

func Lookups(s string) string {
	n := len(codes) + len(names) + codes[s] + other.Cache[s] + sort.SearchStrings(names, s)
	for _, name := range names {
		if name == s || slices.Contains(names, s) {
			n += slices.Index(names, s)
		}
	}
	return strings.Repeat("x", n) + strings.Join(names, "+") + names[0]
}

func Area(n int) int {
	var s shape = square{n}
	return s.area()
}

func Date(y int) int { return time.Date(y, 1, 2, 0, 0, 0, 0, time.UTC).YearDay() }
`,
  ],
  [
    "common/a.go",
    `package common

import (
	"bytes"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode"
)

const base = 10

var weekdays = [...]string{"mon", "tue", "wed"}
var rates = map[string]float64{"a": 1.5}
var word = regexp.MustCompile(\`^[a-z]+$\`)
var errEmpty = errors.New("empty")

type point struct{ x, y int }

func (p point) String() string { return fmt.Sprintf("(%d,%d)", p.x, p.y) }

func (p *point) move(n int) { p.x += n }

type parseError struct{ text string }

func (e *parseError) Error() string { return "bad " + e.text }

func Table(i int) string { return weekdays[i%len(weekdays)] }

func Match(s string) bool { return word.MatchString(s) }

func Sorted(s string) string {
	parts := strings.Split(s, ",")
	sort.Strings(parts)
	sort.Slice(parts, func(i, j int) bool { return parts[i] < parts[j] })
	return strings.Join(slices.Compact(parts), ",")
}

func Largest(n int) int {
	values := []int{n, base, 3}
	slices.SortFunc(values, func(a, b int) int { return a - b })
	return slices.Max(values)
}

func Title(s string) string {
	var out strings.Builder
	for i, r := range s {
		if i == 0 {
			r = unicode.ToUpper(r)
		}
		out.WriteRune(r)
	}
	return out.String()
}

func Number(s string) (int, error) {
	if s == "" {
		return 0, errEmpty
	}
	n, err := strconv.Atoi(s)
	if errors.Is(err, strconv.ErrSyntax) {
		return 0, &parseError{s}
	}
	if err != nil {
		return 0, fmt.Errorf("number %q: %w", s, err)
	}
	return n, nil
}

func Root(n int) int { return int(math.Floor(math.Sqrt(float64(n)))) }

func Rate(name string) string {
	rate, ok := rates[name]
	if !ok {
		return "none"
	}
	return fmt.Sprintf("%s=%.2f", name, rate)
}

func Upper(s string) string { return string(bytes.ToUpper(bytes.TrimSpace([]byte(s)))) }

func Point(n int) string {
	p := &point{n, n}
	p.move(1)
	return fmt.Sprint(*p)
}
`,
  ],
  [
    "shadow/a.go",
    `package shadow

type node struct{ v int }

func new(v int) *node { return &node{v} }

func len(n *node) int { return n.v }

func append(a, b int) int { return a + b }

func make(v int) int { return append(len(new(v)), 0) }

const panic, recover = 1, 2

func Get(v int) int { return make(v) }
`,
  ],
  [
    "diamond/a/a.go",
    `package a

import (
	"review/diamond/b"
	"review/diamond/c"
)

func F(n int) int { return c.Use(b.T{N: n}) }

func G(n int) int { return b.Twice(b.T{N: n}.N) }
`,
  ],
  ["diamond/b/b.go", "package b\n\ntype T struct{ N int }\n\nfunc Twice(n int) int { return n * 2 }\n"],
  ["diamond/c/c.go", 'package c\n\nimport "review/diamond/b"\n\nfunc Use(t b.T) int { return t.N }\n'],
]);

for (const [path, text] of REVIEW) {
  mkdirSync(dirname(join(review, path)), { recursive: true });
  writeFileSync(join(review, path), text);
}

/** Records one call of each target of one file of the review fixture. */
async function recordReview(file: string, targets: [name: string, args: Encoded[], returns: TypeDecl][], coverage = false) {
  const typeOf = (value: Encoded): TypeDecl => (typeof value === "string" ? string : int);
  return recorder.run({
    unit: {
      ...unitOf([]),
      source: { root: "../review", files: [file] },
      targets: targets.map(([name, args, returns]) => ({
        name,
        file,
        params: args.map((value, index) => ({ name: `p${index}`, type: typeOf(value) })),
        returns,
      })),
    },
    unitDir,
    sourceRoot: review,
    calls: targets.map(([target, args]) => ({ id: target, target, args })),
    hashSeed: 1,
    coverage,
    timeoutMs: 5000,
    memoryMb: 1024,
  });
}

/** Asserts that the target is not run, and gives its effects as `kind` or `kind:detail`. */
async function effectsOf(file: string, name: string, returns: TypeDecl = int, args: Encoded[] = []) {
  const result = await recordReview(file, [[name, args, returns]]);
  assert.equal(result.executed, false, `${name} was run`);
  assert.deepEqual(result.results, []);
  return result.effects.map((effect) => `${effect.kind}:${effect.detail}`);
}

const has = (effects: string[], prefix: string, name: string): void => {
  assert.ok(
    effects.some((effect) => effect.startsWith(prefix)),
    `${name}: no ${prefix} in ${JSON.stringify(effects)}`,
  );
};

test("D-1: follows the methods behind every interface call and does not run the original", { skip }, async () => {
  for (const name of ["ViaLiteral", "ViaTypedVar", "ViaGeneric", "ViaTupleReturn"]) {
    has(await effectsOf("dispatch/a.go", name), "fs:os.WriteFile", name);
  }
  assert.throws(() => statSync(marker), { code: "ENOENT" });
});

test("reports calls it cannot resolve: function variables set at run time and reflect", { skip }, async () => {
  for (const name of ["AssignedHook", "FilledTable", "Closure"]) {
    has(await effectsOf("dispatch/a.go", name), "external:call of ", name);
  }
  has(await effectsOf("dispatch/a.go", "ViaReflect"), "external:reflect.", "ViaReflect");
  has(await effectsOf("dispatch/a.go", "ViaComposite", bool), "process:os/exec.Cmd", "ViaComposite");
});

test("D-2: walks what init and package initializers reach, of imported packages too", { skip }, async () => {
  has(await effectsOf("started/a.go", "Uses"), "fs:os.ReadFile", "init");
  const initial = await effectsOf("initial/a.go", "Uses");
  assert.deepEqual(initial, ["env:os.Getenv", "env:os.Getenv"], "both initializers, the key of a map too");
  has(await effectsOf("imports/a.go", "Uses"), "fs:os.Remove", "imported init");
});

test("D-3: reports changes of the variables of a package that is not listed", { skip }, async () => {
  const effects = await effectsOf("dispatch/a.go", "OtherState");
  has(effects, "module-state:Hits is changed", "Hits");
  has(effects, "module-state:Cache ", "Cache");
});

test("D-6: follows the methods a standard function calls on a value or its parts", { skip }, async () => {
  has(await effectsOf("dispatch/a.go", "ViaUnmarshal"), "fs:os.Remove", "ViaUnmarshal");
  has(await effectsOf("dispatch/a.go", "ViaNestedStringer", string), "env:os.Getenv", "ViaNestedStringer");
  has(await effectsOf("dispatch/a.go", "ViaTemplate", string), "env:os.Getenv", "ViaTemplate");
});

test("D-7: decides the files, clock and settings of standard packages name by name", { skip }, async () => {
  has(await effectsOf("names/a.go", "Templ", bool), "fs:text/template.ParseFiles", "Templ");
  has(await effectsOf("names/a.go", "Now"), "external:clock", "Now");
  has(await effectsOf("names/a.go", "Elapsed", bool, [1]), "external:clock", "Elapsed");
  has(await effectsOf("names/a.go", "Zone", bool), "fs:time.LoadLocation", "Zone");
  has(await effectsOf("names/a.go", "Seed"), "module-state:math/rand.Seed", "Seed");
  has(await effectsOf("names/a.go", "Absolute", bool), "fs:path/filepath.Abs", "Absolute");
});

test("D-4, D-5: allows the common reads of package values and calls of unassigned function variables", { skip }, async () => {
  const result = await recordReview("reads/a.go", [
    ["CommaOk", ["a"], int],
    ["Classify", [1], string],
    ["Named", ["Ab"], string],
    ["Lookups", ["c"], string],
    ["Area", [3], int],
    ["Date", [2026], int],
  ]);
  assert.deepEqual(result.effects, []);
  assert.equal(result.executed, true);
  assert.deepEqual(
    result.results.map((entry) => entry.observation),
    [returned(1), returned("small"), returned("ABab"), returned("xxxxxxb+cb"), returned(9), returned(2)],
  );
});

test("counts the branches of a function variable, not the methods of types it never makes", { skip }, async () => {
  const classify = await recordReview("reads/a.go", [["Classify", [1], string]], true);
  assert.ok(classify.gaps.length > 0, "the branch of the function variable was not reported");
  const area = await recordReview("reads/a.go", [["Area", [3], int]], true);
  assert.deepEqual(area.gaps, []);
});

test("D-9: records a package that redeclares predeclared names", { skip }, async () => {
  const result = await recordReview("shadow/a.go", [["Get", [4], int]], true);
  assert.deepEqual(result.results.map((entry) => entry.observation), [returned(4)]);
});

test("D-10: reads listed packages that an unlisted one imports too", { skip }, async () => {
  const files = ["diamond/a/a.go", "diamond/b/b.go"];
  const names = (await recorder.analyze(review, files)).map((entry) => entry.name);
  assert.deepEqual(names, ["F", "G", "Twice"]);
  const through = await effectsOf("diamond/a/a.go", "F", int, [2]);
  assert.deepEqual(through, ["external:review/diamond/c.Use is not declared in the source files"]);
});

test("allows the common functions of the standard library", { skip }, async () => {
  const result = await recordReview("common/a.go", [
    ["Table", [4], string],
    ["Match", ["abc"], bool],
    ["Sorted", ["b,a,b"], string],
    ["Largest", [42], int],
    ["Title", ["go"], string],
    ["Number", ["12"], int],
    ["Root", [17], int],
    ["Rate", ["a"], string],
    ["Upper", [" go "], string],
    ["Point", [1], string],
  ]);
  assert.deepEqual(result.effects, []);
  assert.deepEqual(
    result.results.map((entry) => entry.observation),
    ["tue", true, "a,b", 42, "Go", 12, 4, "a=1.50", "GO", "(2,1)"].map(returned),
  );
});

/** Whether a process still runs; one that ended and waits to be reaped does not. */
function alive(pid: number): boolean {
  try {
    return !/^\d+ \(.*\) Z/s.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

async function until(what: string, done: () => boolean): Promise<void> {
  for (const end = Date.now() + 60_000; !done(); ) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
    await sleep(20);
  }
}

test("D-8: does not start an original that starts a process", { skip }, async () => {
  has(await effectsOf("names/a.go", "Spawn"), "process:os.StartProcess", "Spawn");
});

test("D-8: is not held by processes that keep the output of the harness open", { skip }, async () => {
  // Analysis rejects an original that starts processes, so a stand-in for `prlimit` starts them.
  const bin = join(work, "bin");
  const pids = join(work, "pids");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "prlimit"),
    // The `go` commands and the analyzer run under `prlimit` too; only the harness is stood in for.
    `#!/bin/sh\nshift 2\ncase "$*" in *-test.run*)\nsleep 45 &\necho $! > ${pids}\nsetsid sleep 45 &\necho $! >> ${pids}\n;; esac\nexec "$@"\n`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  const started: number[] = [];
  try {
    const before = Date.now();
    const { observations } = await run([["quarter", 8]]);
    assert.deepEqual(observations, [returned(2)]);
    assert.ok(Date.now() - before < 30_000, "the recorder waited for the processes");
    started.push(...readFileSync(pids, "utf8").trim().split("\n").map(Number));
    const [inGroup] = started;
    assert.ok(inGroup !== undefined);
    await until("the process of the group ends", () => !alive(inGroup));
  } finally {
    process.env.PATH = path;
    started.filter(alive).forEach((pid) => process.kill(pid, "SIGKILL"));
  }
});

test("D-11: leaves no harness behind when the engine is terminated or killed", { skip }, async () => {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const temporary = join(work, `tmp-${signal}`);
    mkdirSync(temporary);
    const driver = join(work, `driver-${signal}.mjs`);
    const request = {
      unit: unitOf(["Spin"]),
      unitDir,
      sourceRoot: root,
      calls: [{ id: "1", target: "Spin", args: [1] }],
      hashSeed: 1,
      coverage: false,
      timeoutMs: 120_000,
      memoryMb: 1024,
    };
    writeFileSync(
      driver,
      `import { getRecorder } from ${JSON.stringify(import.meta.resolve("../src/lang/index.ts"))};\n` +
        `const recorder = await getRecorder("go");\nawait recorder.run(${JSON.stringify(request)});\n`,
    );
    const engine = spawn(process.execPath, [driver], { env: { ...process.env, TMPDIR: temporary }, stdio: "ignore" });
    const ended = new Promise((resolve) => engine.on("exit", (_code, by) => resolve(by)));
    let harness = 0;
    const find = (): boolean => {
      const list = readFileSync(`/proc/${engine.pid}/task/${engine.pid}/children`, "utf8").trim().split(" ");
      harness = Number(list.find((pid) => pid !== "" && commandOf(pid).includes("harness.test")) ?? 0);
      return harness !== 0;
    };
    try {
      await until("the harness runs", find);
      // It has to be past its own start, where it ties itself to the engine.
      await sleep(500);
      engine.kill(signal);
      assert.equal(await ended, signal);
      await until(`the harness ends after ${signal}`, () => !alive(harness));
      if (signal === "SIGTERM") {
        assert.deepEqual(readdirSync(temporary).filter((name) => name.startsWith("ts-repack-go-run-")), []);
      }
    } finally {
      engine.kill("SIGKILL");
      if (harness !== 0 && alive(harness)) {
        process.kill(harness, "SIGKILL");
      }
    }
  }
});

const nameOf = (pid: string): string => {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
  } catch {
    return "";
  }
};

test("M-19: leaves neither the analyzer nor a go command behind when the engine is killed", { skip }, async () => {
  for (const program of ["go", "analyze.bin"]) {
    const temporary = join(work, `tmp-read-${program}`);
    mkdirSync(temporary);
    const driver = join(work, `driver-read-${program}.mjs`);
    writeFileSync(
      driver,
      `import { getRecorder } from ${JSON.stringify(import.meta.resolve("../src/lang/index.ts"))};\n` +
        `const recorder = await getRecorder("go");\nawait recorder.analyze(${JSON.stringify(root)}, ["basic.go"]);\n`,
    );
    const engine = spawn(process.execPath, [driver], { env: { ...process.env, TMPDIR: temporary }, stdio: "ignore" });
    const ended = new Promise((resolve) => engine.on("exit", (_code, by) => resolve(by)));
    let found = 0;
    const find = (): boolean => {
      const list = readFileSync(`/proc/${engine.pid}/task/${engine.pid}/children`, "utf8").trim().split(" ");
      found = Number(list.find((pid) => pid !== "" && nameOf(pid) === program) ?? 0);
      // Stopped, it cannot end by itself: only the signal that ties it to the engine takes it.
      return found !== 0 && process.kill(found, "SIGSTOP");
    };
    try {
      await until(`${program} runs`, find);
      engine.kill("SIGKILL");
      assert.equal(await ended, "SIGKILL");
      await until(`${program} ends`, () => !alive(found));
    } finally {
      engine.kill("SIGKILL");
      if (found !== 0 && alive(found)) {
        process.kill(found, "SIGKILL");
      }
    }
  }
});

test("M-19: stops reading a source that takes too long or too much memory, and says so", { skip }, async () => {
  const temporary = join(work, "tmp-limits");
  mkdirSync(temporary);
  const limits = { ...analysisLimits };
  const outer = process.env.TMPDIR;
  process.env.TMPDIR = temporary;
  try {
    analysisLimits.timeoutMs = 0;
    await assert.rejects(recorder.analyze(root, ["basic.go"]), /did not finish within 0 ms/);
    Object.assign(analysisLimits, limits, { memoryMb: 64 });
    await assert.rejects(recorder.analyze(root, ["basic.go"]), /needed more than 64 MiB/);
    assert.deepEqual(readdirSync(temporary).filter((name) => name.startsWith("ts-repack-go-run-")), []);
  } finally {
    Object.assign(analysisLimits, limits);
    if (outer === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = outer;
    }
  }
});

function commandOf(pid: string): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8");
  } catch {
    return "";
  }
}
