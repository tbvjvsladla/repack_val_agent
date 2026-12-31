// enable and disable for a Python original: references/engine.md sections 10 and 12. Every unit passes the real record and gate commands.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TypeDecl } from "../src/schema.ts";
import { INT, WIDE, STR, NONE, INTS, ROWS, COUNTS, lines, fn, write, gated, enable, editPort, call, pyCaller, ended, pyUnit, PY_CALLER, pyScript, script, TRIPLE, ONE_PORT, TOTAL, own, cli, gate, disable, refused, type Unit } from "./connect-helpers.ts";

test("Python: unchanged callers run the port, including calls inside the source file", (t) => {
  const unit = pyUnit(t);
  enable(unit, "m.py");
  assert.deepEqual(call(unit, "c.py", PY_CALLER), [10, 20]);
  editPort(unit, "return x * 2;", "return x * 3;");
  editPort(unit, "return twice(twice(x));", "return twice(x) + 1;");
  assert.deepEqual(call(unit, "c.py", PY_CALLER), [15, 16]);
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
    "cores = []",
    "for pid in filter(str.isdigit, os.listdir('/proc')):",
    "    try:",
    "        argv = open(f'/proc/{pid}/cmdline', 'rb').read().split(b'\\0')",
    "    except OSError:",
    "        continue",
    "    if os.path.basename(argv[0]) == b'node' and any(a.endswith(b'connect/serve.ts') for a in argv) and os.fsencode(sys.argv[2]) in argv:",
    "        found += 1",
    "        limits = open(f'/proc/{pid}/limits').read().splitlines()",
    "        cores += [line.split()[4] for line in limits if line.startswith('Max core file size')]",
    "print(json.dumps([found, cores]))",
  );
  // One resident node process serves the calls, and a crash of it is not handed to a dump collector.
  assert.deepEqual(call(unit, "during.py", during), [1, ["1"]]);
  await ended(unit);

  const killed = pyCaller("m", "import os, signal", "m.quad(1)", "os.kill(os.getpid(), signal.SIGKILL)");
  const path = join(unit.base, "caller", "killed.py");
  write(path, killed);
  const result = spawnSync("python3", ["-B", path, unit.root], { timeout: 60_000, stdio: "ignore" });
  assert.equal(result.signal, "SIGKILL");
  await ended(unit);
  assert.ok(existsSync(join(unit.dir, "connect.py")));
});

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

test("Python: an exception is the class the original raises, wherever it comes from", (t) => {
  const unit = gated(t, {
    language: "python",
    sources: {
      "pkg/__init__.py": "",
      "pkg/errors.py": lines("class Missing(LookupError):", "    pass", "", "", "class Late(Exception):", "    pass"),
      "pkg/more.py": lines("class Deep(Exception):", "    pass"),
      "pkg/m.py": lines(
        "from struct import error as Broken",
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
        '        raise Broken("bad")',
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
      '  if (x === 2) throw failure("error", "bad");',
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
    [true, "struct", "error", "bad"],
    [true, "pkg.errors", "Late", "three"],
  ];
  assert.deepEqual(call(unit, "c.py", caller), expected);
  enable(unit, "pkg/m.py");
  assert.deepEqual(call(unit, "c.py", caller), expected);
  editPort(unit, 'failure("Missing", "zero")', 'failure("Strange", "zero")');
  assert.deepEqual((call(unit, "c.py", caller) as unknown[][])[0], [true, "builtins", "RuntimeError", "Strange: zero"]);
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

const FAILURE = [
  "function failure(name: string, message: string): Error {",
  "  const error = new Error(message);",
  "  error.name = name;",
  "  return error;",
  "}",
];

test("Python: a star import that hides a built-in gives the class of the source file", (t) => {
  const unit = gated(t, {
    language: "python",
    sources: {
      "errors.py": lines(...own("TimeoutError"), "", "", ...own("ConnectionError")),
      "helpers.py": lines("from errors import *"),
      "m.py": lines(
        "from errors import *",
        "",
        "",
        "def check(x):",
        "    if x < 0:",
        '        raise TimeoutError("gave up")',
        "    return x",
      ),
      "n.py": lines(
        "from helpers import *",
        "",
        "",
        "def reach(x):",
        "    if x < 0:",
        '        raise ConnectionError("no route")',
        "    return x",
      ),
    },
    files: ["m.py", "n.py", "errors.py", "helpers.py"],
    targets: [fn("m.py", "check", [["x", INT]], INT), fn("n.py", "reach", [["x", INT]], INT)],
    port: lines(
      ...FAILURE,
      "export function check(x: number): number {",
      '  if (x < 0) throw failure("TimeoutError", "gave up");',
      "  return x;",
      "}",
      "export function reach(x: number): number {",
      '  if (x < 0) throw failure("ConnectionError", "no route");',
      "  return x;",
      "}",
    ),
  });
  const caller = pyCaller(
    "m",
    "import errors, n",
    "out = []",
    "for f, cls in [(m.check, errors.TimeoutError), (n.reach, errors.ConnectionError)]:",
    "    try:",
    "        f(-1)",
    "    except cls as error:",
    "        out.append([type(error) is cls, str(error)])",
    "print(json.dumps(out))",
  );
  const expected = [[true, "gave up"], [true, "no route"]];
  assert.deepEqual(call(unit, "c.py", caller), expected);
  enable(unit, "m.py");
  enable(unit, "n.py");
  assert.deepEqual(call(unit, "c.py", caller), expected);
});

test("Python: the class that was thrown is given back, however the original came by it", (t) => {
  const unit = gated(t, {
    language: "python",
    sources: {
      "m.py": lines(
        "import shutil",
        "import struct",
        "",
        "",
        ...own("Error"),
        "",
        "",
        "def check(x):",
        "    if x < 0:",
        '        problem = Error("neg")',
        "        raise problem",
        "    return x",
        "",
        "",
        "def parse(text):",
        "    return struct.calcsize(text)",
      ),
    },
    files: ["m.py"],
    targets: [fn("m.py", "check", [["x", INT]], INT), fn("m.py", "parse", [["text", { kind: "literal", value: "{" }]], INT)],
    port: lines(
      ...FAILURE,
      "export function check(x: number): number {",
      '  if (x < 0) throw failure("Error", "neg");',
      "  return x;",
      "}",
      'export function parse(text: "{"): number {',
      "  if (text === \"{\") throw failure(\"error\", \"bad char in struct format\");",
      "  return 0;",
      "}",
    ),
  });
  const caller = pyCaller(
    "m",
    "out = []",
    "for f, argument, cls in [(m.check, -1, m.Error), (m.parse, '{', m.struct.error)]:",
    "    try:",
    "        f(argument)",
    "    except cls as error:",
    "        out.append([type(error) is cls, str(error)])",
    "print(json.dumps(out))",
  );
  const expected = call(unit, "c.py", caller);
  enable(unit, "m.py");
  assert.deepEqual(call(unit, "c.py", caller), expected);
  assert.deepEqual((expected as unknown[][]).map(([same]) => same), [true, true]);
});

test("Python: enable refuses a name two classes were thrown under, and a class it cannot make again", (t) => {
  const unit = (source: string[], name: string, message: string): Unit =>
    gated(t, {
      language: "python",
      sources: { "m.py": lines(...source) },
      files: ["m.py"],
      targets: [fn("m.py", "check", [["x", INT]], INT)],
      port: lines(
        ...FAILURE,
        "export function check(x: number): number {",
        `  if (x < 0) throw failure("${name}", ${message});`,
        "  return x;",
        "}",
      ),
    });
  const body = ["def check(x):", "    if x < 0:"];
  const two = unit(
    [
      "class First:",
      "    class Refused(Exception):",
      "        pass",
      "",
      "",
      "class Second:",
      "    class Refused(Exception):",
      "        pass",
      "",
      "",
      "KINDS = (First.Refused, Second.Refused)",
      "",
      "",
      ...body,
      "        raise KINDS[x % 2]('no')",
      "    return x",
    ],
    "Refused",
    '"no"',
  );
  assert.match(refused(two, "enable", "m.py"), /two classes.*Refused/);
  const spoken = unit(
    [
      "class Loud(Exception):",
      "    def __str__(self):",
      '        return "loud: " + super().__str__()',
      "",
      "",
      ...body,
      '        raise Loud("no")',
      "    return x",
    ],
    "Loud",
    '"loud: no"',
  );
  assert.match(refused(spoken, "enable", "m.py"), /Loud.*message/);
  const local = unit(["def make():", ...own("Inner").map((line) => `    ${line}`), "    return Inner", "", "", ...body, "        raise make()('no')", "    return x"], "Inner", '"no"');
  assert.match(refused(local, "enable", "m.py"), /Inner/);
});

test("Python: a record without the classes is still judged and disconnected, and enable asks for a new one", (t) => {
  const unit = gated(t, {
    language: "python",
    sources: { "m.py": lines("def check(x):", "    if x < 0:", '        raise ValueError("neg")', "    return x") },
    files: ["m.py"],
    targets: [fn("m.py", "check", [["x", INT]], INT)],
    port: lines(
      ...FAILURE,
      "export function check(x: number): number {",
      '  if (x < 0) throw failure("ValueError", "neg");',
      "  return x;",
      "}",
    ),
  });
  enable(unit, "m.py");
  const path = join(unit.dir, "cases.jsonl");
  const stripped = readFileSync(path, "utf8").replaceAll(/,"class":\{[^}]*\}/g, "");
  assert.notEqual(stripped, readFileSync(path, "utf8"));
  writeFileSync(path, stripped);
  assert.equal(cli(["drift", unit.dir]).status, 0);
  disable(unit, "m.py");
  gate(unit.dir);
  assert.match(refused(unit, "enable", "m.py"), /record/);
});

const pyCheck = (source: string[], name: string, message: string, params: [string, TypeDecl][] = [["x", INT]]) => ({
  language: "python" as const,
  sources: { "m.py": lines(...source) },
  files: ["m.py"],
  targets: [fn("m.py", "check", params, INT)],
  port: lines(
    "export function check(x: number): number {",
    "  if (x < 0) {",
    `    const error = new Error(${JSON.stringify(message)});`,
    `    error.name = ${JSON.stringify(name)};`,
    "    throw error;",
    "  }",
    "  return x;",
    "}",
  ),
});
const raising = (...body: string[]): string[] => ["def check(x):", "    if x < 0:", ...body.map((line) => `        ${line}`), "    return x"];

test("Python: enable refuses an error whose attributes the port's error cannot carry, and names them", (t) => {
  for (const [source, name, message, lost] of [
    [raising('e = ValueError("bad")', 'e.code = "E_BAD"', "raise e"), "ValueError", "bad", /code/],
    [raising('e = ValueError("bad")', 'e.add_note("more")', "raise e"), "ValueError", "bad", /__notes__/],
    [["import json", "", "", ...raising('json.loads("{")')], "JSONDecodeError", "Expecting property name enclosed in double quotes: line 1 column 2 (char 1)", /doc, .*pos|pos, .*doc/],
    [raising('raise OSError(2, "gone")'), "FileNotFoundError", "[Errno 2] gone", /errno, strerror/],
  ] as const) {
    const unit = gated(t, pyCheck([...source], name, message));
    const said = cli(["gate", unit.dir, "--seed", "2"]).stdout;
    assert.match(said, lost, name);
    assert.match(refused(unit, "enable", "m.py"), lost, name);
  }
});

test("Python: a plain error and one of an own class connect, and an old record asks for a new one", (t) => {
  const spec = pyCheck([...own("Low"), "", "", "def check(x):", "    if x < -5:", '        raise Low("low")', "    if x < 0:", '        raise ValueError("low")', "    return x"], "ValueError", "low");
  const port = spec.port.replace("if (x < 0) {", 'if (x < -5) {\n    const low = new Error("low");\n    low.name = "Low";\n    throw low;\n  }\n  if (x < 0) {');
  const unit = gated(t, { ...spec, port });
  enable(unit, "m.py");
  const path = join(unit.dir, "cases.jsonl");
  const stripped = readFileSync(path, "utf8").replaceAll(',"lost":[]', "");
  assert.notEqual(stripped, readFileSync(path, "utf8"));
  writeFileSync(path, stripped);
  assert.equal(cli(["drift", unit.dir]).status, 0);
  disable(unit, "m.py");
  gate(unit.dir);
  assert.match(refused(unit, "enable", "m.py"), /record and gate again/);
});
