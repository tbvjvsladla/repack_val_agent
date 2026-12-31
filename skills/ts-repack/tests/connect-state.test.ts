// A module variable a target reads and code outside the target changes: references/engine.md sections 8 and 10.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { sharedState } from "../src/lang/index.ts";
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
  for (const [source, extra, name, line, how] of [
    [lines("let RATE = 2;", "export function setRate(rate) {", "  RATE = rate;", "}") + price("RATE"), {}, "RATE", 3],
    [lines("export const config = { rate: 2 };", "export function configure() {", "  config.rate = 3;", "}") + price("config.rate"), {}, "config", 3],
    [lines("const rates = [2];", "function add() {", "  rates.push(3);", "}", "export const api = { add };") + price("rates[0]"), {}, "rates", 3],
    [lines("import { config } from './config.mjs';", "export function reset(rate) {", "  Object.assign(config, { rate });", "}") + price("config.rate"), { "config.mjs": lines("export const config = { rate: 2 };") }, "config", 3, "is passed to Object\\.assign, which may change it"],
    [lines("export class Rates {", "  static rate = 2;", "}", "export function setRate() {", "  Rates.rate = 3;", "}") + price("Rates.rate"), {}, "Rates", 5],
  ] as const) {
    const unit = gated(t, js(source, DOUBLE, extra));
    const named = new RegExp(`price: .*\\b${name} ${how ?? "can be changed"}.*m\\.mjs:${line}\\b`);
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

// Where a value of the module goes: each form is a few lines next to the target `price`.
type Forms = Record<string, string[]>;

const RULES_PY = "RULES = {'a': {'rate': 2, 'tags': [1]}}";
const RULES_JS = "const RULES = { a: { rate: 2, tags: [1] } };";

const PY_READS: Forms = {
  "a local name": ["def f(k):", "    r = RULES[k]", "    return r['rate'] + len(r['tags'])"],
  "a loop over items": ["def f():", "    for _, r in RULES.items():", "        print(r['rate'], r)"],
  "a loop over values": ["def f():", "    total = 0", "    for r in RULES.values():", "        total += r['rate']", "    return total"],
  "a comprehension": ["def f():", "    return sum(r['rate'] for r in RULES.values()) + len([r for r in RULES])"],
  "a copy whose own level changes": ["def f():", "    d = dict(RULES)", "    d['b'] = 1", "    e = RULES.copy()", "    e.pop('a')", "    t = list(RULES['a']['tags'])", "    t.append(2)", "    return len(d) + len(e) + len(t)"],
  "a deep copy that changes": ["import copy", "def f():", "    d = copy.deepcopy(RULES)", "    d['a']['rate'] = 9", "    return d"],
  "serialized and printed": ["import json", "def f():", "    print(RULES, sorted(RULES), str(RULES['a']))", "    return json.dumps(RULES)"],
  "a function of the files that reads": ["def g(table, k='a'):", "    return table[k]['rate']", "def f():", "    return g(RULES) + g(table=RULES)"],
  "a default that is read": ["def f(table=RULES):", "    return table['a']['rate']"],
  "a returned value that is read": ["def _get():", "    return RULES['a']", "def f():", "    return _get()['rate']"],
  "a local list of entries": ["def f():", "    found = []", "    for r in RULES.values():", "        found.append(r)", "    found.sort(key=lambda r: r['rate'])", "    return len(found)"],
  "unpacking": ["def f():", "    (name, r), = RULES.items()", "    rate, tags = r['rate'], r['tags']", "    return rate + len(tags) + len(name)"],
  "a parameter given a copy of itself": [
    "def _scaled(row, k):", "    row = dict(row)", "    row['rate'] = row['rate'] * k", "    return row",
    "def _extended(row, more):", "    row = row.copy()", "    row['rate'] = more", "    row = {**row, 'x': more}", "    row['x'] = 1", "    return row",
    "def _merged(rules, extra):", "    rules = dict(rules)", "    rules.update(extra)", "    return rules",
    "def _relisted(rows=None):", "    rows = list(rows or [])", "    rows.append(1)", "    rows.sort()", "    return rows",
    "def _sorted(*, rows):", "    rows = sorted(rows)", "    rows.pop()", "    return rows",
    "def f(k):", "    made = _scaled(RULES['a'], k), _extended(RULES['a'], k), _merged(RULES, {}), _relisted(RULES['a']['tags']), _sorted(rows=RULES['a']['tags'])", "    return len(made)",
  ],
  "a parameter that a loop gives anew": ["def _zero(row, rows):", "    for row in rows:", "        row['rate'] = 0", "def f():", "    _zero(RULES['a'], [{'rate': 1}])"],
  "functions that read under another name": [
    "import heapq", "import json", "_dump = json.dumps", "_size = len", "_copy = sorted",
    "def f():", "    largest = heapq.nlargest", "    t = _copy(RULES['a']['tags'])", "    t.append(1)",
    "    return _dump(RULES), _size(RULES), largest(1, RULES['a']['tags'])",
  ],
  "a callback that reads": ["def _rate(r):", "    return r['rate']", "def f():", "    return list(map(_rate, RULES.values())) + [max(RULES.values(), key=_rate)['rate']]"],
  "a test of membership": ["def f(k):", "    return k in RULES and RULES.get(k, {}).get('rate') == 2"],
  "a new container": ["def f():", "    merged = {**RULES, 'b': 1}", "    merged['c'] = 2", "    both = [*RULES['a']['tags'], 2]", "    both.append(3)", "    return len(merged) + len(both)"],
  "entries whose keys are returned": ["def f():", "    return {k: r['rate'] for k, r in RULES.items()}"],
  "a list of a record": ["def f():", "    first = RULES['a']", "    return first['tags'].count(1)"],
  "reductions with a start": ["import functools", "def _listed(acc, r):", "    acc.append(r['rate'])", "    return acc", "def _keyed(acc, r):", "    acc[r['rate']] = len(r['tags'])", "    return acc", "def f():", "    return functools.reduce(_listed, RULES.values(), []), functools.reduce(_keyed, RULES.values(), {})"],
  "grouping into local containers": ["def f():", "    out = {}", "    found = {}", "    for r in RULES.values():", "        k = r['rate']", "        if k not in out:", "            out[k] = []", "        out[k].append(r)", "        found.setdefault(k, []).append(r)", "    return len(out) + len(found)"],
  "grouping into a defaultdict": ["import collections", "def f():", "    out = collections.defaultdict(list)", "    for r in RULES.values():", "        out[r['rate']].append(r)", "    return len(out)"],
  "a reduction that collects the entries": ["import functools", "def _collect(acc, r):", "    acc.append(r)", "    acc.sort(key=lambda row: row['rate'])", "    return acc", "def f():", "    return len(functools.reduce(_collect, RULES.values(), []))"],
  "a copy under the same name": ["def f(k=0):", "    row = RULES['a']", "    row = dict(row)", "    row['rate'] = row['rate'] * 2", "    if k:", "        row['tags'] = []", "    return len(row)"],
  "a name of a comprehension": ["def f(k=0):", "    out = [{'rate': row['rate']} for row in RULES.values()]", "    for row in out:", "        row['rate'] = row['rate'] * 2", "    return len(out)"],
  "copies of a comprehension": ["def f(k=0):", "    out = [dict(row) for row in RULES.values()]", "    for row in out:", "        row['rate'] = row['rate'] * 2", "    return len(out)"],
  "spreads of a comprehension": ["def f(k=0):", "    out = [{**row} for row in RULES.values()]", "    for row in out:", "        row['rate'] = row['rate'] * 2", "    return len(out)"],
  "own copies of a comprehension": ["def f(k=0):", "    out = [row.copy() for row in RULES.values()]", "    for row in out:", "        row['rate'] = row['rate'] * 2", "    return len(out)"],
  "a loop name given again by the next loop": ["def f():", "    for row in RULES.values():", "        print(row['rate'])", "    for row in [{'rate': 1}]:", "        row['rate'] = 0"],
};

// The line of the form that changes, counted from the first line of the form.
const PY_CHANGES: [string, string[], number, RegExp?][] = [
  ["an entry under a local name", ["def f():", "    r = RULES['a']", "    r['rate'] = 3"], 3],
  ["an entry of a loop", ["def f():", "    for _, r in RULES.items():", "        r['rate'] = 3"], 3],
  ["an entry of a comprehension", ["def f():", "    found = [r for r in RULES.values()]", "    found[0]['rate'] = 3"], 3],
  ["a part of a copy", ["def f():", "    d = dict(RULES)", "    d['a']['rate'] = 3"], 3],
  ["a list in an entry", ["def f():", "    RULES['a']['tags'].append(2)"], 2],
  ["an augmented part", ["def f():", "    tags = RULES['a']['tags']", "    tags += [2]"], 3],
  ["a deleted key", ["def f():", "    del RULES['a']"], 2],
  ["a function of the files", ["def g(table):", "    table['a']['rate'] = 3", "def f():", "    g(RULES)"], 2],
  ["a private function a public one calls", ["def _g(table):", "    table.clear()", "def f():", "    _g(table=RULES['a'])"], 2],
  ["a default", ["def f(table=RULES):", "    table['b'] = 1"], 2],
  ["a returned value", ["def _get():", "    return RULES['a']", "def f():", "    _get()['rate'] = 3"], 4],
  ["a returned value of a method", ["class S:", "    def get(self):", "        return RULES", "def f(s=S()):", "    s.get()['b'] = 1"], 5],
  ["an alias of the module", ["SAME = RULES", "def f():", "    SAME['b'] = 1"], 3],
  ["an entry under a module name", ["FIRST = RULES['a']", "def f():", "    FIRST['rate'] = 3"], 3],
  ["a name a function leaves behind", ["KEPT = None", "def f():", "    global KEPT", "    KEPT = RULES", "def g():", "    KEPT['b'] = 1"], 6],
  ["an attribute", ["class S:", "    def __init__(self, rules):", "        self.rules = rules", "    def add(self):", "        self.rules['b'] = 1", "def f():", "    return S(RULES)"], 5],
  ["a class attribute", ["class S:", "    rules = RULES", "def f():", "    S.rules['b'] = 1"], 4],
  ["a cell of a dictionary", ["def f():", "    state = {'rules': RULES}", "    state['rules']['b'] = 1"], 3],
  ["a local list of entries", ["def f():", "    found = []", "    found.append(RULES['a'])", "    found[0]['rate'] = 3"], 4],
  ["a callback", ["def _zero(r):", "    r['rate'] = 0", "def f():", "    list(map(_zero, RULES.values()))"], 2],
  ["a lambda as a key", ["def f():", "    sorted(RULES.values(), key=lambda r: r.pop('rate'))"], 2],
  ["a function in a table", ["def _zero(r):", "    r['rate'] = 0", "DO = {'zero': _zero}", "def f():", "    DO['zero'](RULES['a'])"], 2],
  ["a closure", ["def f():", "    r = RULES['a']", "    def g():", "        r['rate'] = 3", "    g()"], 4],
  ["heappush", ["import heapq", "def f():", "    heapq.heappush(RULES['a']['tags'], 0)"], 3, /is passed to heapq\.heappush, which may change it/],
  ["shuffle", ["import random", "def f():", "    random.shuffle(RULES['a']['tags'])"], 3, /is passed to random\.shuffle, which may change it/],
  ["a bound method", ["def f():", "    put = RULES.update", "    put({})"], 2, /may change it/],
  ["setattr on an entry", ["def f():", "    setattr(RULES['a'], 'rate', 3)"], 2],
  ["an entry of a starred rest", ["def f():", "    first, *rest = RULES.values()", "    rest[0]['rate'] = 3"], 3],
  ["a decorator of the files", ["def register(get):", "    get()['b'] = 1", "    return get", "@register", "def f():", "    return RULES"], 2],
  ["a reduction without a start", ["import functools", "def _first(a, r):", "    a['rate'] = 0", "    return a", "def f():", "    functools.reduce(_first, RULES.values())"], 3],
  ["a reduction that starts with the table", ["import functools", "def _into(a, k):", "    a[k] = 1", "    return a", "def f():", "    functools.reduce(_into, 'xy', RULES)"], 3],
  ["the entry a reduction gives back", ["import functools", "def f():", "    x = functools.reduce(lambda a, r: r, RULES.values(), None)", "    x['rate'] = 3"], 4],
  ["an entry of a group", ["def f():", "    out = {}", "    for r in RULES.values():", "        out[r['rate']] = []", "        out[r['rate']].append(r)", "    out[2][0]['rate'] = 0"], 6],
  ["an entry of a group of setdefault", ["def f():", "    out = {}", "    for r in RULES.values():", "        out.setdefault(r['rate'], []).append(r)", "    out[2][0]['rate'] = 0"], 5],
  ["the groups of a defaultdict", ["import collections", "def f():", "    out = collections.defaultdict(list)", "    for r in RULES.values():", "        out[r['rate']].append(r)", "    for rows in out.values():", "        rows[0]['rate'] = 0"], 7],
  ["an entry under setdefault", ["def f():", "    out = {}", "    for r in RULES.values():", "        out.setdefault(1, []).append(r)", "    out.setdefault(1, [])[0]['rate'] = 0"], 5],
  ["an entry a reduction collected", ["import functools", "def _collect(acc, r):", "    acc.append(r)", "    return acc", "def f():", "    functools.reduce(_collect, RULES.values(), [])[0]['rate'] = 0"], 6],
  ["a copy in one branch", ["def f(k=0):", "    row = RULES['a']", "    if k:", "        row = dict(row)", "    row['rate'] = 0"], 5],
  ["a name a loop gives again", ["def f(k=0):", "    row = {}", "    for _ in 'ab':", "        row['rate'] = 0", "        row = RULES['a']"], 4],
  ["a copy a try may not reach", ["def f(k=0):", "    row = RULES['a']", "    try:", "        row = dict(row)", "    except TypeError:", "        pass", "    row['rate'] = 0"], 7],
  ["a name a closure gives", ["def f(k=0):", "    row = {}", "    def g():", "        nonlocal row", "        row = RULES['a']", "    g()", "    row['rate'] = 0"], 7],
  ["a name a loop takes", ["def f(k=0):", "    row = {}", "    for row in RULES.values():", "        row['rate'] = 0"], 4],
  ["an entry a comprehension changes", ["def f(k=0):", "    [row.update(rate=0) for row in RULES.values()]"], 2],
  ["a lambda in a comprehension", ["def f(k=0):", "    [(lambda: row.clear())() for row in RULES.values()]"], 2],
  ["an item through a private attribute", ["class S:", "    def __init__(self):", "        self.__rules = RULES", "    def set(self, r):", "        self.__rules['a']['rate'] = r"], 5],
  ["a method of a private attribute", ["class S:", "    __tags = RULES['a']['tags']", "    def set(self, r):", "        self.__tags.insert(0, r)"], 4],
  ["a method through getattr", ["def f(r):", "    getattr(RULES['a']['tags'], 'append')(r)"], 2],
  ["a nested function", ["def f():", "    def zero(r):", "        r['rate'] = 0", "    zero(RULES['a'])"], 3],
  ["a nested function as a callback", ["def f():", "    def zero(r):", "        r['rate'] = 0", "    list(map(zero, RULES.values()))"], 3],
  ["a loop name that is a table entry", ["def f():", "    for row in [{}]:", "        print(row)", "    for row in RULES.values():", "        row['rate'] = 0"], 5],
];

const PY_LEAVES: [string, string[]][] = [
  ["the table is returned", ["def f():", "    return RULES"]],
  ["an entry is returned", ["def f(k):", "    return RULES[k]"]],
  ["a copy of the outer level is returned", ["def f():", "    return dict(RULES)"]],
  ["entries in a new list are returned", ["def f():", "    return [r for r in RULES.values()]"]],
  ["kept in an attribute", ["class S:", "    def __init__(self):", "        self.rules = RULES"]],
  ["kept in a module list", ["SEEN = []", "def f():", "    SEEN.append(RULES['a'])"]],
  ["a function that returns it is handed out", ["def _get():", "    return RULES", "def f():", "    return {'get': _get}"]],
];

// Code that is not read gets the table: said with its line and receiver, and no change.
type Passed = [name: string, form: string[], line: number, to: string];

const PY_PASSES: Passed[] = [
  ["an unknown package", ["import tuner", "def f():", "    tuner.tune(RULES)"], 3, "tuner.tune"],
  ["an unknown function in a list", ["import tuner", "def f():", "    tuner.tune([RULES['a']])"], 3, "tuner.tune"],
  ["a parameter that is called", ["def f(change):", "    change(RULES)"], 2, "change"],
  ["an unknown method", ["def f(log):", "    log.info('%s', RULES)"], 2, "log.info"],
  ["an unknown callback", ["import tuner", "def f():", "    list(map(tuner.tune, RULES.values()))"], 3, "tuner.tune"],
  ["a returned function handed on", ["import tuner", "def _get():", "    return RULES", "def f():", "    tuner.use(_get)"], 5, "tuner.use"],
  ["passed and returned", ["import tuner", "def f():", "    return RULES", "def g():", "    tuner.tune(RULES)"], 5, "tuner.tune"],
  ["a key of operator", ["import operator", "def f():", "    return sorted(RULES.values(), key=operator.itemgetter('rate'))"], 3, "operator.itemgetter('rate')"],
  ["grouping into what a caller gave", ["def f(store):", "    for r in RULES.values():", "        store[r['rate']].append(r)"], 3, "store[r['rate']].append"],
  ["a name that a function gives anew", ["import json", "_dump = json.dumps", "def use(f):", "    global _dump", "    _dump = f", "def f():", "    _dump(RULES)"], 7, "_dump"],
  ["a reader passed over a default that reads", ["def _total(r):", "    return r['rate']", "def _walk(rows, visit=print):", "    for r in rows:", "        visit(r)", "def f():", "    _walk(RULES.values(), _total)", "    _walk(RULES.values(), visit=_total)", "    _walk(RULES.values())", "    show = print", "    show(RULES)"], 5, "visit"],
  ["a parameter whose default reads", ["import json", "def f(dump=json.dumps):", "    return dump(RULES)"], 3, "dump"],
  ["a parameter whose default changes", ["import heapq", "def f(push=heapq.heappush):", "    push(RULES['a']['tags'], 0)"], 3, "push"],
  ["a method that the text does not name", ["def f(m):", "    getattr(RULES['a']['tags'], m)(1)"], 2, "getattr"],
];

const PY_KNOWN: [string, string[], number, RegExp?][] = [
  ["heappop", ["import heapq", "def f():", "    heapq.heappop(RULES['a']['tags'])"], 3, /is passed to heapq\.heappop, which may change it/],
  ["heapify", ["from heapq import heapify", "def f():", "    heapify(RULES['a']['tags'])"], 3, /is passed to heapq\.heapify, which may change it/],
  ["insort", ["import bisect", "def f():", "    bisect.insort(RULES['a']['tags'], 0)"], 3, /which may change it/],
  ["operator.setitem", ["import operator", "def f():", "    operator.setitem(RULES, 'b', 1)"], 3, /is passed to operator\.setitem, which may change it/],
  ["operator.delitem", ["import operator", "def f():", "    operator.delitem(RULES['a'], 'rate')"], 3, /which may change it/],
  ["operator.iadd", ["import operator", "def f():", "    operator.iadd(RULES['a']['tags'], [2])"], 3, /which may change it/],
  ["dict.update", ["def f(o):", "    dict.update(RULES, o)"], 2, /is passed to dict\.update, which may change it/],
  ["list.append", ["def f():", "    list.append(RULES['a']['tags'], 2)"], 2, /is passed to list\.append, which may change it/],
  ["delattr", ["def f():", "    delattr(RULES['a'], 'rate')"], 2],
  ["a mutator as a callback", ["import random", "def f():", "    list(map(random.shuffle, [r['tags'] for r in RULES.values()]))"], 3, /random\.shuffle, which may change it/],
  ["a parameter copied too late", ["def _scaled(row):", "    row['rate'] = 0", "    row = dict(row)", "    return row", "def f():", "    _scaled(RULES['a'])"], 2],
  ["a parameter copied in a condition", ["def _scaled(row, copy):", "    if copy:", "        row = dict(row)", "    row['rate'] = 0", "def f(c):", "    _scaled(RULES['a'], c)"], 4],
  ["the inside of a shallow copy of a parameter", ["def _zero(rules):", "    rules = dict(rules)", "    rules['a']['rate'] = 0", "def f():", "    _zero(RULES)"], 3],
  ["a parameter grown in place", ["def _add(rows):", "    rows += [1]", "def f():", "    _add(RULES['a']['tags'])"], 2],
  ["a local list grown in place with an entry", ["def f():", "    found = []", "    found = list(found)", "    found += [RULES['a']]", "    found[0]['rate'] = 0"], 5],
  ["a parameter given itself or a new one", ["def _zero(row):", "    row = row or {}", "    row['rate'] = 0", "def f():", "    _zero(RULES['a'])"], 3],
  ["a parameter copied later in a loop", ["def _zero(row):", "    for _ in (1, 2):", "        row['rate'] = 0", "        row = dict(row)", "def f():", "    _zero(RULES['a'])"], 3],
  ["another name of heappush", ["import heapq", "_push = heapq.heappush", "def f():", "    _push(RULES['a']['tags'], 0)"], 4, /is passed to heapq\.heappush, which may change it/],
  ["a local name of insort", ["from bisect import insort", "def f():", "    add = insort", "    add(RULES['a']['tags'], 0)"], 4, /is passed to bisect\.insort, which may change it/],
  ["another name of operator.setitem", ["import operator", "_put = operator.setitem", "_set = _put", "def f():", "    _set(RULES, 'b', 1)"], 5, /is passed to operator\.setitem/],
  ["another name of a method of dict", ["_update = dict.update", "def f(o):", "    _update(RULES, o)"], 3, /is passed to dict\.update/],
  ["shuffle of a generator", ["import random", "_rng = random.Random(3)", "def f():", "    _rng.shuffle(RULES['a']['tags'])"], 4, /is passed to random\.shuffle/],
  ["another name of the shuffle of a generator", ["import random", "def f():", "    mix = random.SystemRandom().shuffle", "    mix(RULES['a']['tags'])"], 4, /is passed to random\.shuffle/],
  ["another name as a callback", ["import random", "_mix = random.shuffle", "def f():", "    list(map(_mix, [r['tags'] for r in RULES.values()]))"], 4, /random\.shuffle, which may change it/],
  ["a function passed over a default of print", ["def _bump(r):", "    r['rate'] += 1", "def _walk(rows, visit=print):", "    for r in rows:", "        visit(r)", "def f():", "    _walk(RULES.values(), _bump)"], 2],
  ["a function named over a default of print", ["def _bump(r):", "    r['rate'] += 1", "def _walk(rows, visit=print):", "    for r in rows:", "        visit(r)", "def f():", "    _walk(RULES.values(), visit=_bump)"], 2],
  ["a function passed over a default of len", ["def _bump(r):", "    r['rate'] += 1", "def _walk(rows, visit=len):", "    for r in rows:", "        visit(r)", "def f():", "    _walk(RULES.values(), _bump)"], 2],
  ["a function named over a default of len", ["def _bump(r):", "    r['rate'] += 1", "def _walk(rows, visit=len):", "    for r in rows:", "        visit(r)", "def f():", "    _walk(RULES.values(), visit=_bump)"], 2],
  ["a function in the arguments collected by a star", ["def _bump(r):", "    r['rate'] += 1", "def _walk(*visits):", "    for visit in visits:", "        visit(RULES['a'])", "def f():", "    _walk(print, _bump)"], 2],
  ["a function a loop gives a name", ["def _bump(r):", "    r['rate'] += 1", "def f():", "    visit = print", "    for visit in [_bump]:", "        visit(RULES['a'])"], 2],
  ["a callback over a default that reads", ["def _bump(r):", "    r['rate'] += 1", "def _walk(rows, visit=len):", "    return list(map(visit, rows))", "def f():", "    _walk(RULES.values(), _bump)"], 2],
  ["a partial", ["import functools", "def _zero(r):", "    r['rate'] = 0", "def f():", "    functools.partial(_zero, RULES['a'])()"], 3],
  ["pushed into a local heap", ["import heapq", "def f():", "    heap = []", "    heapq.heappush(heap, RULES['a'])", "    heap[0]['rate'] = 0"], 5],
];

const JS_PASSES: Passed[] = [
  ["an unknown package", ["import { tune } from 'tuner';", "export function f() {", "  tune(RULES);", "}"], 3, "tune"],
  ["a parameter that is called", ["export function f(change) {", "  change(RULES);", "}"], 2, "change"],
  ["an unknown method", ["export function f(store) {", "  store.save(RULES.a);", "}"], 2, "store.save"],
  ["a function handed on", ["function get() {", "  return RULES;", "}", "export function f(use) {", "  use(get);", "}"], 5, "use"],
  ["a formatter", ["export function f() {", "  return new Intl.NumberFormat('en', RULES.a);", "}"], 2, "Intl.NumberFormat"],
  ["passed and returned", ["import { tune } from 'tuner';", "export function f() {", "  return RULES;", "}", "export function g() {", "  tune(RULES);", "}"], 6, "tune"],
  ["grouping into what a caller gave", ["export function f(store) {", "  for (const r of Object.values(RULES)) store.get(r.rate).push(r);", "}"], 2, "store.get(r.rate).push"],
  ["a reader passed over a default that reads", ["function total(r) {", "  return r.rate;", "}", "function walk(rows, visit = console.log) {", "  for (const r of rows) visit(r);", "}", "export function f() {", "  walk(Object.values(RULES), total);", "  walk(Object.values(RULES));", "  const show = console.log;", "  show(RULES);", "}"], 5, "visit"],
  ["a parameter whose default reads", ["export function f(copy = structuredClone) {", "  return copy(RULES);", "}"], 2, "copy"],
  ["a parameter whose default changes", ["export function f(define = Object.defineProperty) {", "  define(RULES.a, 'rate', { value: 3 });", "}"], 2, "define"],
  ["a method that the text does not name", ["export function f(m) {", "  RULES.a.tags[m](1);", "}"], 2, "[m]"],
];

const JS_KNOWN: [string, string[], number, RegExp?][] = [
  ["defineProperty", ["export function f() {", "  Object.defineProperty(RULES.a, 'rate', { value: 3 });", "}"], 2, /is passed to Object\.defineProperty, which may change it/],
  ["defineProperties", ["export function f() {", "  Object.defineProperties(RULES.a, { rate: { value: 3 } });", "}"], 2, /which may change it/],
  ["setPrototypeOf", ["export function f(p) {", "  Object.setPrototypeOf(RULES.a, p);", "}"], 2, /which may change it/],
  ["Reflect.set", ["export function f() {", "  Reflect.set(RULES.a, 'rate', 3);", "}"], 2, /is passed to Reflect\.set, which may change it/],
  ["Reflect.deleteProperty", ["export function f() {", "  Reflect.deleteProperty(RULES, 'a');", "}"], 2, /which may change it/],
  ["a prototype method", ["export function f() {", "  Array.prototype.push.call(RULES.a.tags, 2);", "}"], 2, /is passed to Array\.prototype\.push\.call, which may change it/],
  ["a method of a literal", ["export function f() {", "  [].splice.apply(RULES.a.tags, [0, 1]);", "}"], 2, /which may change it/],
  ["Reflect.apply", ["export function f() {", "  Reflect.apply(Array.prototype.pop, RULES.a.tags, []);", "}"], 2, /which may change it/],
  ["a prototype loop", ["export function f() {", "  Array.prototype.forEach.call(Object.values(RULES), (r) => {", "    r.rate = 0;", "  });", "}"], 3],
  ["a parameter copied too late", ["function zero(row) {", "  row.rate = 0;", "  row = { ...row };", "}", "export function f() {", "  zero(RULES.a);", "}"], 2],
  ["a parameter copied in a condition", ["function zero(row, copy) {", "  if (copy) row = { ...row };", "  row.rate = 0;", "}", "export function f(c) {", "  zero(RULES.a, c);", "}"], 3],
  ["the inside of a shallow copy of a parameter", ["function zero(rules) {", "  rules = { ...rules };", "  rules.a.rate = 0;", "}", "export function f() {", "  zero(RULES);", "}"], 3],
  ["a parameter given itself or a new one", ["function zero(row) {", "  row = row || {};", "  row.rate = 0;", "}", "export function f() {", "  zero(RULES.a);", "}"], 3],
  ["a parameter written through parentheses", ["function zero(row) {", "  row = {};", "  (row) = RULES.a;", "  row.rate = 0;", "}", "export function f() {", "  zero({});", "}"], 4],
  ["another name of Object.assign", ["const assign = Object.assign;", "export function f(o) {", "  assign(RULES.a, o);", "}"], 3, /is passed to Object\.assign, which may change it/],
  ["assign taken out of Object", ["const { assign } = Object;", "export function f(o) {", "  assign(RULES.a, o);", "}"], 3, /is passed to Object\.assign/],
  ["a local name of Reflect.set", ["export function f() {", "  const { set: put } = Reflect;", "  put(RULES.a, 'rate', 3);", "}"], 3, /is passed to Reflect\.set/],
  ["another name of a prototype method", ["const push = Array.prototype.push;", "export function f() {", "  push.call(RULES.a.tags, 2);", "}"], 3, /is passed to push\.call, which may change it/],
  ["a function passed over a default of console.log", ["function bump(r) {", "  r.rate += 1;", "}", "function walk(rows, visit = console.log) {", "  for (const r of rows) visit(r);", "}", "export function f() {", "  walk(Object.values(RULES), bump);", "}"], 2],
  ["a function passed over a default of String", ["function bump(r) {", "  r.rate += 1;", "}", "function walk(rows, visit = String) {", "  for (const r of rows) visit(r);", "}", "export function f() {", "  walk(Object.values(RULES), bump);", "}"], 2],
  ["a function in a destructured parameter", ["function bump(r) {", "  r.rate += 1;", "}", "function walk({ visit = String }) {", "  visit(RULES.a);", "}", "export function f() {", "  walk({ visit: bump });", "}"], 2],
  ["call of a function of the files", ["function zero(r) {", "  r.rate = 0;", "}", "export function f() {", "  zero.call(null, RULES.a);", "}"], 2],
  ["apply of a function of the files", ["function zero(r) {", "  r.rate = 0;", "}", "export function f() {", "  zero.apply(null, [RULES.a]);", "}"], 2],
  ["bind of a function of the files", ["function zero(r) {", "  r.rate = 0;", "}", "export function f() {", "  zero.bind(null, RULES.a)();", "}"], 2],
];

const JS_READS: Forms = {
  "a parameter given a copy of itself": [
    "function scaled(row, k) {", "  row = { ...row };", "  row.rate *= k;", "  return row;", "}",
    "function assigned(row) {", "  row = Object.assign({}, row);", "  row.rate = 0;", "  return row;", "}",
    "function listed(rows) {", "  rows = [...(rows ?? [])];", "  rows.push(1);", "  rows.sort();", "  return rows;", "}",
    "function sliced(rows = []) {", "  rows = rows.slice();", "  rows.pop();", "  return rows;", "}",
    "export function f(k) {", "  const made = [scaled(RULES.a, k), assigned(RULES.a), listed(RULES.a.tags), sliced(RULES.a.tags)];", "  return made.length;", "}",
  ],
  "functions that read under another name": [
    "const dump = JSON.stringify;", "const { keys } = Object;", "const { max: most } = Math;", "const has = Object.prototype.hasOwnProperty;",
    "export function f() {", "  return [dump(RULES), keys(RULES), most(RULES.a.rate, 1), has.call(RULES, 'a')];", "}",
  ],
  "a local name": ["export function f(k) {", "  const r = RULES[k];", "  return r.rate + r.tags.length;", "}"],
  "a loop": ["export function f() {", "  for (const [, r] of Object.entries(RULES)) console.log(r.rate, r);", "}"],
  "a spread": ["export function f() {", "  const d = { ...RULES };", "  d.b = 1;", "  const t = [...RULES.a.tags];", "  t.push(2);", "  return Object.keys(d).length + t.length;", "}"],
  "a deep copy that changes": ["export function f() {", "  const d = structuredClone(RULES);", "  d.a.rate = 9;", "  return d;", "}"],
  "serialized and logged": ["export function f() {", "  console.log(RULES);", "  console.error('rules', RULES.a);", "  return JSON.stringify(RULES);", "}"],
  "a function of the files that reads": ["function g(table, k = 'a') {", "  return table[k].rate;", "}", "export function f() {", "  return g(RULES);", "}"],
  "a returned value that is read": ["function get() {", "  return RULES.a;", "}", "export function f() {", "  return get().rate;", "}"],
  "callbacks that read": ["export function f() {", "  const found = Object.values(RULES).map((r) => r);", "  found.sort((a, b) => a.rate - b.rate);", "  return found.filter((r) => r.rate).length;", "}"],
  "destructuring": ["export function f() {", "  const { a: { rate, tags }, ...rest } = RULES;", "  return rate + tags.length + Object.keys(rest).length;", "}"],
  "a list of entries": ["export function f() {", "  const found = [];", "  found.push(RULES.a);", "  return found.length + found.includes(RULES.a);", "}"],
  "merged into a new object": ["export function f() {", "  const d = Object.assign({}, RULES);", "  d.b = 1;", "  return d.a.rate;", "}"],
  "entries whose keys are returned": ["export function f() {", "  return Object.fromEntries(Object.entries(RULES).map(([k, r]) => [k, r.rate]));", "}"],
  "reductions with a start": ["export function f() {", "  const byRate = Object.values(RULES).reduce((acc, r) => { acc[r.rate] = r.tags.length; return acc; }, {});", "  const rates = Object.values(RULES).reduce((acc, r) => { acc.push(r.rate); return acc; }, []);", "  const sums = Object.values(RULES).reduceRight((acc, r) => { acc.total += r.rate; return acc; }, { total: 0 });", "  const seen = Object.values(RULES).reduce((m, r) => { m.set(r.rate, 1); return m; }, new Map());", "  return [byRate, rates, sums, seen];", "}"],
  "grouping into local containers": ["export function f() {", "  const out = {};", "  const map = new Map();", "  const other = {};", "  const third = {};", "  for (const r of Object.values(RULES)) {", "    out[r.rate] ??= [];", "    out[r.rate].push(r);", "    (other[r.rate] ??= []).push(r);", "    (third[r.rate] || (third[r.rate] = [])).push(r);", "    if (!map.has(r.rate)) map.set(r.rate, []);", "    map.get(r.rate).push(r);", "  }", "  return [Object.keys(out).length, map.size, other, third].length;", "}"],
  "reductions that collect the entries": ["export function f() {", "  const list = Object.values(RULES).reduce((acc, r) => { acc.push(r); return acc; }, []);", "  const groups = Object.values(RULES).reduce((acc, r) => { (acc[r.rate] ||= []).push(r); return acc; }, {});", "  return [list.length, Object.keys(groups).length];", "}"],
  "a copy under the same name": ["export function f(k, out) {", "  let row = RULES.a;", "  row = { ...row };", "  row.rate = 0;", "  if (k) {", "    row.tags = [];", "  }", "  return Object.keys(row).length;", "}"],
};

const JS_CHANGES: [string, string[], number, RegExp?][] = [
  ["an entry under a local name", ["export function f() {", "  const r = RULES.a;", "  r.rate = 3;", "}"], 3],
  ["an entry of a loop", ["export function f() {", "  for (const r of Object.values(RULES)) r.rate += 1;", "}"], 2],
  ["a part of a spread", ["export function f() {", "  const d = { ...RULES };", "  d.a.rate = 3;", "}"], 3],
  ["a list in an entry", ["export function f() {", "  RULES.a.tags.push(2);", "}"], 2],
  ["a deleted key", ["export function f() {", "  delete RULES.a;", "}"], 2],
  ["a function of the files", ["function g(table) {", "  table.a.rate = 3;", "}", "export function f() {", "  g(RULES);", "}"], 2],
  ["a default", ["export function f(table = RULES) {", "  table.b = 1;", "}"], 2],
  ["a returned value", ["function get() {", "  return RULES.a;", "}", "export function f() {", "  get().rate = 3;", "}"], 5],
  ["an alias of the module", ["const SAME = RULES;", "export function f() {", "  SAME.b = 1;", "}"], 3],
  ["a name a function leaves behind", ["let kept = null;", "export function f() {", "  kept = RULES;", "}", "export function g() {", "  kept.b = 1;", "}"], 6],
  ["a property", ["export class S {", "  constructor() {", "    this.rules = RULES;", "  }", "  add() {", "    this.rules.b = 1;", "  }", "}"], 6],
  ["a cell of an object", ["export function f() {", "  const state = { rules: RULES };", "  state.rules.b = 1;", "}"], 3],
  ["a list of entries", ["export function f() {", "  const found = [];", "  found.push(RULES.a);", "  found[0].rate = 3;", "}"], 4],
  ["a callback", ["export function f() {", "  Object.values(RULES).forEach((r) => {", "    r.rate = 0;", "  });", "}"], 3],
  ["a function in a table", ["const zero = (r) => {", "  r.rate = 0;", "};", "const DO = { zero };", "export function f() {", "  DO.zero(RULES.a);", "}"], 2],
  ["Object.assign", ["export function f(o) {", "  Object.assign(RULES, o);", "}"], 2, /is passed to Object\.assign, which may change it/],
  ["a thrown table", ["export function f() {", "  try {", "    throw RULES;", "  } catch (e) {", "    e.b = 1;", "  }", "}"], 5],
  ["a reduction without a start", ["export function f() {", "  Object.values(RULES).reduce((a, r) => {", "    a.rate += r.rate;", "    return a;", "  });", "}"], 3],
  ["a reduction that starts with the table", ["export function f() {", "  ['x'].reduce((a, k) => {", "    a[k] = 1;", "    return a;", "  }, RULES);", "}"], 3],
  ["the entry a reduction gives back", ["export function f() {", "  const x = Object.values(RULES).reduce((a, r) => r, null);", "  x.rate = 3;", "}"], 3],
  ["an entry of a group", ["export function f() {", "  const out = {};", "  for (const r of Object.values(RULES)) {", "    out[r.rate] ??= [];", "    out[r.rate].push(r);", "  }", "  out[2][0].rate = 0;", "}"], 7],
  ["an entry of a group made in the call", ["export function f() {", "  const out = {};", "  for (const r of Object.values(RULES)) (out[r.rate] ??= []).push(r);", "  out[2][0].rate = 0;", "}"], 4],
  ["an entry of a group of a map", ["export function f() {", "  const map = new Map();", "  for (const r of Object.values(RULES)) {", "    map.set(1, []);", "    map.get(1).push(r);", "  }", "  map.get(1)[0].rate = 0;", "}"], 7],
  ["an entry read through the call that made it", ["export function f() {", "  const out = {};", "  for (const r of Object.values(RULES)) (out.a ||= []).push(r);", "  (out.a ||= [])[0].rate = 0;", "}"], 4],
  ["an entry a reduction collected", ["export function f() {", "  const list = Object.values(RULES).reduce((acc, r) => { acc.push(r); return acc; }, []);", "  list[0].rate = 0;", "}"], 3],
  ["a copy in one branch", ["export function f(k, out) {", "  let row = RULES.a;", "  if (k) row = { ...row };", "  row.rate = 0;", "}"], 4],
  ["a name a loop gives again", ["export function f(k, out) {", "  let row = {};", "  for (const _ of 'ab') {", "    row.rate = 0;", "    row = RULES.a;", "  }", "}"], 4],
  ["a copy a try may not reach", ["export function f(k, out) {", "  let row = RULES.a;", "  try {", "    row = { ...row };", "  } catch {}", "  row.rate = 0;", "}"], 6],
  ["a name a closure gives", ["export function f(k, out) {", "  let row = {};", "  const g = () => {", "    row = RULES.a;", "  };", "  g();", "  row.rate = 0;", "}"], 7],
  ["a name a case gives", ["export function f(k, out) {", "  let row = RULES.a;", "  switch (k) {", "    case 1:", "      row = { ...row };", "    case 2:", "      row.rate = 0;", "  }", "}"], 7],
  ["an item through a private field", ["export class S {", "  #tags = RULES.a.tags;", "  set(r) {", "    this.#tags[0] = r;", "  }", "}"], 4],
  ["a method of a private field", ["export class S {", "  #tags = RULES.a.tags;", "  set(r) {", "    this.#tags.unshift(r);", "  }", "}"], 4],
  ["a static private field", ["export class S {", "  static #rules = RULES;", "  static set(r) {", "    S.#rules.a.rate = r;", "  }", "}"], 4],
  ["a private method", ["export class S {", "  #zero(t) {", "    t.rate = 0;", "  }", "  f() {", "    this.#zero(RULES.a);", "  }", "}"], 3],
  ["a method through brackets", ["export function f(r) {", "  RULES.a.tags['unshift'](r);", "}"], 2],
  ["a nested function", ["export function f() {", "  function zero(r) {", "    r.rate = 0;", "  }", "  zero(RULES.a);", "}"], 3],
];

const JS_LEAVES: [string, string[]][] = [
  ["the table is returned", ["export function f() {", "  return RULES;", "}"]],
  ["an entry is returned", ["export function f(k) {", "  return RULES[k];", "}"]],
  ["a spread is returned", ["export function f() {", "  return { ...RULES };", "}"]],
  ["kept in a property", ["export class S {", "  constructor() {", "    this.rules = RULES;", "  }", "}"]],
  ["kept in a module list", ["const seen = [];", "export function f() {", "  seen.push(RULES.a);", "}"]],
  ["exported", ["export { RULES };"]],
  ["a function that returns it is exported in an object", ["const get = () => RULES;", "export const api = { get };"]],
];

async function sharedOf(t: TestContext, language: "python" | "javascript", source: string[]) {
  const root = mkdtempSync(join(tmpdir(), "ts-repack-shared-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = language === "python" ? "m.py" : "m.mjs";
  write(join(root, file), lines(...source));
  const unit = { schema: 1, unit: "u", language, source: { root: ".", files: [file] }, targets: [fn(file, "price", [["x", INT]], WIDE)], decisions: [] };
  return sharedState(root, unit as never);
}

// The form starts on line 3, after the table and a blank line.
const pyForm = (form: string[]): string[] => [RULES_PY, "", ...form, "", ...pyPrice("RULES['a']['rate']")];
const jsForm = (form: string[]): string[] => [...form.filter((line) => line.startsWith("import ")), RULES_JS, ...form.filter((line) => !line.startsWith("import ")), price("RULES.a.rate")];

for (const [language, form, reads, changes, leaves, passes] of [
  ["python", pyForm, PY_READS, [...PY_CHANGES, ...PY_KNOWN], PY_LEAVES, PY_PASSES],
  ["javascript", jsForm, JS_READS, [...JS_CHANGES, ...JS_KNOWN], JS_LEAVES, JS_PASSES],
] as const) {
  test(`${language}: a form that only reads the table is no change`, async (t) => {
    for (const [name, source] of Object.entries(reads)) {
      assert.deepEqual((await sharedOf(t, language, form(source))).changes, [], name);
    }
  });

  test(`${language}: a form that changes the table, or may, is named with its line`, async (t) => {
    for (const [name, source, line, how] of changes) {
      const found = (await sharedOf(t, language, form(source))).changes.find((entry) => entry.name === "RULES");
      // The table, and in Python a blank line, come before the form.
      assert.equal(found?.line, line + (language === "python" ? 2 : 1), `${name}: ${JSON.stringify(found)}`);
      if (how === undefined) {
        assert.equal(found.how, undefined, name);
      } else {
        assert.match(found.how ?? "", how, name);
      }
    }
  });

  test(`${language}: a form that passes the table to unknown code is no change and is named with its receiver`, async (t) => {
    for (const [name, source, line, to] of passes) {
      const found = await sharedOf(t, language, form(source));
      assert.deepEqual(found.changes, [], name);
      const passed = found.leaves.find((entry) => entry.name === "RULES");
      assert.deepEqual(
        [passed?.how, passed?.line, passed?.may],
        [to.startsWith("[") || to === "getattr" ? `is called through ${to}` : `is passed to ${to}`, line + (language === "python" ? 2 : 1), true],
        name,
      );
    }
  });

  test(`${language}: a form that only hands the table out is named and is no change`, async (t) => {
    for (const [name, source] of leaves) {
      const found = await sharedOf(t, language, form(source));
      assert.deepEqual(found.changes, [], name);
      assert.ok(found.leaves.some((entry) => entry.name === "RULES"), name);
    }
  });
}

// The values of these rows are numbers, which `*=` cannot change in place.
test("a row of numbers that is copied under the parameter's name can be changed", async (t) => {
  for (const [language, source] of [
    ["python", ["ROWS = [{'v': 2}]", "", "def _scaled(row, k, more):", "    row = dict(row)", "    row['v'] *= k", "    row |= more", "    return row", "def f():", "    return _scaled(ROWS[0], 2, {})", ...pyPrice("ROWS[0]['v']")]],
    ["javascript", ["const ROWS = [{ v: 2 }];", "function scaled(row, k) {", "  row = { ...row };", "  row.v *= k;", "  return row;", "}", "export function f() {", "  return scaled(ROWS[0], 2);", "}", price("ROWS[0].v")]],
  ] as const) {
    assert.deepEqual((await sharedOf(t, language, [...source])).changes, [], language);
  }
});

test("a name that another file gives a value too is not the known function", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ts-repack-shared-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(join(root, "u.py"), lines("_show = print", "", "def walk(rows):", "    for r in rows:", "        _show(r)"));
  write(join(root, "m.py"), lines(RULES_PY, "", "import u", "", "def _bump(r):", "    r['rate'] += 1", "", "def f():", "    u._show = _bump", "    u.walk(RULES.values())", "", ...pyPrice("RULES['a']['rate']")));
  const unit = { schema: 1, unit: "u", language: "python", source: { root: ".", files: ["m.py", "u.py"] }, targets: [fn("m.py", "price", [["x", INT]], WIDE)], decisions: [] };
  const found = await sharedState(root, unit as never);
  assert.deepEqual(found.changes.map((entry) => [entry.name, entry.line]), [["RULES", 6]]);
});

test("an export that another file gives a value too is not the known function", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ts-repack-shared-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(join(root, "u.js"), lines("const show = console.log;", "exports.show = show;"));
  write(join(root, "m.js"), lines(RULES_JS, "const u = require('./u.js');", "function bump(r) {", "  r.rate += 1;", "}", "function f() {", "  u.show = bump;", "  u.show(RULES.a);", "}", "function price(x) {", "  return x * RULES.a.rate;", "}", "module.exports = { price, f };"));
  const unit = { schema: 1, unit: "u", language: "javascript", source: { root: ".", files: ["m.js", "u.js"] }, targets: [fn("m.js", "price", [["x", INT]], WIDE)], decisions: [] };
  const found = await sharedState(root, unit as never);
  assert.deepEqual(found.changes.map((entry) => [entry.name, entry.line]), [["RULES", 4]]);
});

test("a unit whose other functions only read the table connects", (t) => {
  // Every reading form next to the target at once, under its own function name.
  const all = (forms: Forms): string[] =>
    Object.values(forms).flatMap((form, at) => form.map((line) => line.replace(/\b(def|function) (f|g|_get|get|_rate)\b/, `$1 $2${at}`).replace(/(?<![.\w])(g|_get|get|_rate)(?=[(,)])/g, `$1${at}`)));
  for (const [make, file, source] of [
    [py, "m.py", lines(RULES_PY, "", ...all(PY_READS), "", ...pyPrice("RULES['a']['rate']"))],
    [js, "m.mjs", lines(RULES_JS, ...all(JS_READS)) + price("RULES.a.rate")],
  ] as const) {
    const unit = gated(t, make(source, DOUBLE));
    assert.doesNotMatch(cli(["gate", unit.dir, "--seed", "2"]).stdout, /can be changed|may change|is returned|is kept|is exported/);
    const enabled = cli(["enable", unit.dir, "--file", file]);
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.match(enabled.stdout, /keeps its own RULES .*a change that other code makes does not reach it/);
  }
});

test("a table that only leaves is named by record, gate and enable, which connects", (t) => {
  for (const [make, file, source, where] of [
    [py, "m.py", lines(RULES_PY, "", "def settings():", "    return RULES", "", ...pyPrice("RULES['a']['rate']")), /price: RULES is returned by settings \(m\.py:4\)/],
    [js, "m.mjs", lines(RULES_JS, "export function settings() {", "  return RULES;", "}") + price("RULES.a.rate"), /price: RULES is returned by settings \(m\.mjs:3\)/],
  ] as const) {
    const unit = gated(t, make(source, DOUBLE));
    for (const args of [["record", unit.dir, "--seed", "1", "--count", "30"], ["gate", unit.dir, "--seed", "2"]]) {
      const { status, stdout } = cli(args);
      assert.equal(status, 0, stdout);
      assert.match(stdout, where, args[0]);
    }
    const enabled = cli(["enable", unit.dir, "--file", file]);
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.match(enabled.stdout, where);
  }
});

test("a table that is passed to unknown code connects, and record, gate and enable name the receiver", (t) => {
  for (const [make, file, source, where] of [
    [py, "m.py", lines(RULES_PY, "", "def settings(log):", "    log.info('%s', RULES)", "", ...pyPrice("RULES['a']['rate']")), /price: RULES is passed to log\.info \(m\.py:4\), which may change it; the port keeps its own value/],
    [js, "m.mjs", lines(RULES_JS, "export function settings(log) {", "  log.info(RULES);", "}") + price("RULES.a.rate"), /price: RULES is passed to log\.info \(m\.mjs:3\), which may change it; the port keeps its own value/],
  ] as const) {
    const unit = gated(t, make(source, DOUBLE));
    for (const args of [["record", unit.dir, "--seed", "1", "--count", "30"], ["gate", unit.dir, "--seed", "2"]]) {
      const { status, stdout } = cli(args);
      assert.equal(status, 0, stdout);
      assert.match(stdout, where, args[0]);
    }
    const enabled = cli(["enable", unit.dir, "--file", file]);
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.match(enabled.stdout, where);
  }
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
      `import "sort"`,
      "",
      "var rate = 2",
      "var fixed = []int{1}",
      "var hits int",
      "var local, passed, returned = []int{1}, []int{1}, []int{1}",
      "var sorted, handed = []int{1}, []int{1}",
      "",
      "func SetRate(r int) { rate = r }",
      "func Count()        { hits++ }",
      "",
      "func Local() {",
      "\t_ = local",
      "\tfor _, v := range fixed {",
      "\t\t_, _ = v, hits",
      "\t}",
      "\tt := local",
      "\tt[0] = 9",
      "}",
      "",
      "func zero(t []int) { t[0] = 0 }",
      "func Passed()      { zero(passed) }",
      "func get() []int   { return returned }",
      "func Returned()    { get()[0] = 2 }",
      "func Sorted()      { sort.Ints(sorted) }",
      "func Handed() []int {",
      "\th := handed",
      "\treturn h",
      "}",
      "",
      "func Price(x int) int { return x * rate * fixed[0] * local[0] * passed[0] * returned[0] * sorted[0] * handed[0] }",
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
    for (const named of ["rate can be changed by code outside the target \\(m\\.go:11", "local can be changed .*m\\.go:20", "passed can be changed .*m\\.go:23", "returned can be changed .*m\\.go:26", "sorted is passed to sort\\.Ints, which may change it \\(m\\.go:27"]) {
      assert.match(stdout, new RegExp(`Price: .*\\b${named}\\b`), args[0]);
    }
    assert.doesNotMatch(stdout, /\b(fixed|hits|handed) (can|is)\b|enable refuses/, args[0]);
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
