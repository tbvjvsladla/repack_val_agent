"""Tests of outside_view.py and outside_view.mjs. They need `node`, and no rust-anything.

Most run the script on a small repository with a stand-in for a built crate: the port is code of
the same language, and the driver holds the few functions that the script calls.
"""

import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))

import outside_replay  # noqa: E402 - the scripts are not a package

DRIVER = """
import importlib, os, sys
PIN_CASE = None
pin_clock = lambda: None
dec = lambda value: value
call_args = lambda args, function: list(args)
call_kwargs = lambda kwargs, name: kwargs
binding_name = None
error_text = lambda error: f"{type(error).__name__}: {error}"

def load(path):
    folder, parts = os.path.dirname(path), [os.path.basename(path)[:-3]]
    while os.path.exists(os.path.join(folder, "__init__.py")):
        folder, name = os.path.split(folder)
        parts.insert(0, name)
    sys.path.insert(0, folder)
    return importlib.import_module(".".join(parts))

def native(folder, name):
    sys.path[:0] = [folder, os.path.join(folder, "../../..")]  # a port may raise a class of `unit`
    return importlib.import_module(name)
"""
RESOLVE = """
export const resolve = (name, context, next) => next(name, context)
"""
FILES = {
    "python": {".rust-anything/driver.py": DRIVER},
    "ts": {".rust-anything/resolve.mjs": RESOLVE, ".rust-anything/register.mjs": ""},
}
PORT = {"python": "python/port_rs.py", "ts": "index.cjs"}


def write(folder: Path, files: dict[str, str]) -> None:
    for name, text in files.items():
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_text(text, encoding="utf-8")


def contents(folder: Path) -> dict[Path, bytes | None]:
    return {path: path.read_bytes() if path.is_file() else None for path in folder.rglob("*")}


def report(language, files, port, calls, *options):
    """Run the script on the functions of `calls` in the first of `files`.

    Returns the exit status, the kinds found by function, and the whole output.
    """
    source = next(iter(files))
    meta = {"root": "../..", "language": language, "crate_name": "port-rs", "classes": []}
    meta["kind"] = "pyo3" if language == "python" else "napi"
    meta["exports"] = [{"name": name, "file": source} for name in calls]
    cases = [{"fn": name, **case} for name, cases in calls.items() for case in cases]
    with tempfile.TemporaryDirectory() as folder:
        root, crate = Path(folder), Path(folder) / "rust" / "u"
        write(root, files)
        write(crate, {**FILES[language], PORT[language]: port})
        write(crate, {"rust-anything.json": json.dumps(meta), "recorded-from.json": "{}"})
        write(crate, {"cases.jsonl": "".join(json.dumps(case) + "\n" for case in cases)})
        before = contents(root)
        script = [sys.executable, "-B", SCRIPTS / "outside_view.py"]
        if language != "python":
            script = ["node", SCRIPTS / "outside_view.mjs"]
        done = subprocess.run([*script, crate, *options], capture_output=True, text=True)
        if contents(root) != before:
            message = "the script wrote to the repository"
            raise AssertionError(message)
    found = {name: set() for name in calls}
    for line in done.stdout.splitlines():
        name, *rest = line.split(": ", 2)
        if name in found and len(rest) == 2:
            found[name].add(rest[0])
    return done.returncode, found, done.stdout + done.stderr


def each(names: str, *cases: dict) -> dict[str, list[dict]]:
    return {name: list(cases) for name in names.split()}


TEXT = {"args": ["ab"], "ok": 2}
FAILED = {"args": ["ab"], "error": "RangeError: no", "error_type": "RangeError"}


class SameInBothLanguages:
    """What both scripts do alike. A subclass gives the code."""

    def check(self, files, port, calls, expected, *options):
        status, found, output = report(self.language, files, port, calls, *options)
        for name, kind in expected.items():
            with self.subTest(name=name):
                self.assertEqual(found[name], {kind} if kind else set(), output)
        self.assertEqual(status, 1 if any(expected.values()) else 0, output)
        return output

    def test_read_values(self):
        """What a function reads is told for each, and is no finding."""
        calls = each(" ".join(self.READS), TEXT)
        port = self.same_port(calls)
        output = self.check(self.READING, port, calls, dict.fromkeys(calls, ""))
        lines = dict(re.findall(r"(?m)^Also read by `(\w+)`: (.*)$", output))
        unseen = dict(
            re.findall(r"(?m)^Maybe not all that `(\w+)` reads, because of (.*)$", output)
        )
        for name, (read, hidden) in self.READS.items():
            with self.subTest(name=name):
                self.assertEqual(lines.get(name, ""), read)
                self.assertEqual(unseen.get(name, ""), hidden)

    def test_effects(self):
        calls = each(" ".join(self.EFFECTS), TEXT)
        calls |= {name: [FAILED | {"error_type": kind}] for name, kind in self.FAILING.items()}
        calls |= {"itself": [{"args": [["b", "a"]], "ok": ["a", "b"]}]}
        expected = self.EFFECTS | {"itself": "identity"} | dict.fromkeys(self.FAILING, "error")
        self.check(self.EFFECT_FILES, self.WRONG, calls, expected)

    def test_right_port_passes(self):
        calls = each("log cached shared", TEXT) | each("plain", FAILED)
        output = self.check(self.EFFECT_FILES, self.RIGHT, calls, dict.fromkeys(calls, ""))
        count = len(calls)
        self.assertIn(f"Looked at {count} of {count} functions in {count} recorded", output)

    def test_what_was_not_looked_at_is_no_pass(self):
        """A hanging function, a call that ends otherwise, no calls, and a broken module."""
        calls = each("hangs fine", TEXT) | each("raises", {"args": ["ab"], "ok": 1}) | each("bare")
        status, _, output = report(
            self.language, self.HANGING, self.HANGING_PORT, calls, "--seconds", "3"
        )
        self.assertEqual(status, 2, output)
        self.assertIn("Not looked at: hangs (not done within the time limit)", output)
        self.assertIn("Not looked at: raises (1 of 1 calls end in another way", output)
        self.assertIn("Not looked at: bare (no recorded calls)", output)
        self.assertIn("Looked at 1 of 4 functions in 2 recorded calls: 0 findings", output)
        broken = {name: "broken broken\n" for name in self.HANGING}
        status, _, output = report(self.language, broken, self.HANGING_PORT, each("fine", TEXT))
        self.assertEqual(status, 2, output)
        self.assertRegex(output, r"Not looked at: fine \(SyntaxError")
        self.assertNotRegex(output, r"(?m)^[\w.]+: ")  # only a finding starts like this


class PythonTest(SameInBothLanguages, unittest.TestCase):
    language = "python"
    READING = {
        "shop/pricing.py": """
import functools, math, os
import shop.setting
import shop.setting as conf
from functools import lru_cache
from . import setting
from .setting import LEVEL, RATES, Options as Chosen, VERSION as RELEASE

RATE, WORDS, NOTHING, TABLE, SHARED = 2, ["a"], None, {}, []
BOX = Chosen()

def nothing(text): RATE = WORDS = 1; return math.floor(len(text))
def own(text): return len(text) * RATE // 2
def unset(text): return len(text) if NOTHING is None else 0
def nested(text): return len([(lambda: WORDS)() for _ in text])
def by_import(text): return len(text) * LEVEL
def renamed(text): return len(text) * len(RATES) * len(RELEASE)
def by_module(text): return len(text) * setting.LEVEL
def by_path(text): return len(text) * shop.setting.LEVEL
def by_alias(text): return len(text) * conf.LEVEL
def imports(text):
    from shop.late import LATE
    from . import late
    return len(text) * LATE * late.LATER
def _helper(): return RATE
def _wrapped(function):
    @functools.wraps(function)
    def inner(*args): return function(*args)
    return inner
def _plain(function): return lambda *args: function(*args)
@lru_cache
def _cached(text): return LEVEL
by_helper = _plain(lambda text: len(text) * _helper() // 2)
by_wrapper = _wrapped(lambda text: len(text) * _cached(text))
TABLE["run"] = [_helper]
def by_table(text): return len(text) * TABLE["run"][0]() // 2
def by_class(text): return len(text) * Chosen.factor
def by_object(text): return len(text) * BOX.scale()
def by_default(text, held=SHARED): return len(text) + len(held)
def _keep(held): return lambda text: len(text) + len(held)
by_closure = _keep(SHARED)
def whole(text): return _second(text, conf)
def _second(text, module): return len(text) * module.DEPTH
def made_up(text): return len(text) * eval("LEVEL") * getattr(conf, "LE" + "VEL")
def unloaded(text):
    if not text:
        import shop.never
    return len(text)
""",
        "shop/__init__.py": "",
        "shop/late.py": "LATE = LATER = 1\nOTHER = 2\n",
        "shop/never.py": "NEVER = 1\n",
        "shop/setting.py": """
class Options:
    factor = 1
    _scale = 1
    def scale(self): return self._scale * LEVEL

LEVEL, RATES, VERSION, DEPTH = 1, {"x": 1}, "1", 1
""",
    }
    OWN, SETTING = "(shop/pricing.py)", "(shop/setting.py)"
    LEVEL = f"LEVEL {OWN}, LEVEL {SETTING}"
    READS = {
        "nothing": ("", ""),
        "own": (f"RATE {OWN}", ""),
        "unset": (f"NOTHING {OWN}", ""),
        "nested": (f"WORDS {OWN}", ""),
        "by_import": (LEVEL, ""),
        "renamed": (f"RATES {OWN}, RATES {SETTING}, RELEASE {OWN}", ""),
        "by_module": (LEVEL, ""),
        "by_path": (LEVEL, ""),
        "by_alias": (LEVEL, ""),
        "imports": ("LATE (shop/late.py), LATER (shop/late.py)", ""),
        "by_helper": (f"RATE {OWN}", ""),
        "by_wrapper": (LEVEL, ""),
        "by_table": (f"RATE {OWN}, TABLE {OWN}", ""),
        "by_class": (f"Chosen.factor {OWN}, {LEVEL}, Options._scale {SETTING}", ""),
        "by_object": (f"BOX {OWN}, {LEVEL}, Options._scale {SETTING}", ""),
        "by_default": (f"SHARED {OWN}", ""),
        "by_closure": (f"SHARED {OWN}", ""),
        "whole": ("", "the module `conf`"),
        "made_up": ("", "`eval`, `getattr`, the module `conf`"),
        "unloaded": ("", "`import shop.never`"),
    }
    FAILING = {"fails": "", "plain": ""}
    EFFECTS = {
        "log": "file",
        "count": "state",
        "hands_over": "delegation",
        "outside": "not compared",
        "runs": "not compared",
        "cached": "",
        "shared": "",
    }
    EFFECT_FILES = {
        "unit.py": """
import enum, functools, logging, os, subprocess
from store import write

class Mode(enum.Flag):
    READ = 1
    WRITE = 2

class Box:
    @functools.cached_property
    def size(self): return 2

seen, box = {}, Box()

@functools.lru_cache
def fold(text): return text.lower()

def log(text): write(text); return len(text)
def count(text): seen[text] = seen.get(text, 0) + 1; return len(text)
def itself(items): items.sort(); return items
def hands_over(text): return len(text)
def outside(text): open(os.path.join("..", text), "w").close(); return 2
def runs(text): subprocess.run(["true"]); return 2
def shared(text): return 2

def cached(text):
    logging.getLogger("x").debug(text)
    return len(fold(text)) * box.size // 2 if Mode.READ | Mode.WRITE else 0

class RangeError(ValueError):
    def __init__(self, text, at=0):
        super().__init__(text)
        self.at = at

def fails(text): raise RangeError("no", 3)
def plain(text):
    try:
        raise KeyError(text)
    except KeyError as error:
        raise RangeError("no") from error
""",
        "store.py": """
def write(text):
    with open("out.log", "a") as file:
        file.write(text)
""",
    }
    WRONG = """
import unit
def log(text): open("out.log", "w").close(); return 2
def itself(items): return sorted(items)
def hands_over(text): return unit.hands_over(text)
def fails(text): raise unit.RangeError("no")
plain = fails
count = outside = runs = cached = shared = lambda text: 2
"""
    RIGHT = """
import unit
def log(text): open("out.log", "a").write(text); return 2
cached = shared = lambda text: 2
def plain(text): raise unit.RangeError("no") from KeyError(text)
"""
    HANGING = {
        "unit.py": """
import time
def hangs(text): time.sleep(100)
def raises(text): raise ValueError(text)
def fine(text): return 2
def bare(text): return 2
"""
    }
    HANGING_PORT = "hangs = raises = fine = bare = lambda text: 2\n"

    def same_port(self, names):
        return " = ".join(names) + " = lambda text: 2\n"

    def test_stored_functions(self):
        """`enable` rebinds the names at the end of the module; what was stored stays as it was."""
        files = {
            "unit.py": """
import registry
from registry import register

def listed(text): return 2
def nested(text): return 2
def renamed(text): return 2
@register("slug")
def decorated(text): return 2
def default(text): return 2
def free(text): return 2
def called(text): return 2

HANDLERS = {"a": {"b": [nested]}}
ALL = [listed]
other_name = renamed
class Holder:
    run = default
SIZE = called("a")

def later():
    return [free]
""",
            "registry.py": """
HELD = {}

def register(name):
    def add(function):
        HELD[name] = function
        return function
    return add
""",
        }
        stored = ("listed", "nested", "renamed", "decorated", "default")
        calls = each("listed nested renamed decorated default free called", TEXT)
        expected = dict.fromkeys(calls, "") | dict.fromkeys(stored, "stored")
        self.check(files, self.same_port(calls), calls, expected)

    def test_chosen_calls(self):
        """Each error class is there, and each answer before a second call with the same one."""
        cases = [{"args": [n], "ok": 0} for n in range(500)]
        cases += [{"args": [n], "ok": n} for n in range(1, 11)]
        cases += [{"args": [n], "error": "ValueError: bad"} for n in range(100)]
        cases += [{"args": [0], "error": {"$error": {"type": "unit.ParseError", "message": ""}}}]
        chosen = [case for _, case in outside_replay.select_calls(cases)]
        normal = [case for case in chosen if "ok" in case]
        failed = [outside_replay.error_class(case["error"]) for case in chosen if "error" in case]
        self.assertEqual(len(normal), outside_replay.NORMAL_CALLS)
        self.assertEqual({case["ok"] for case in normal}, set(range(11)))
        self.assertEqual(set(failed), {"ValueError", "unit.ParseError"})
        self.assertEqual(failed.count("ValueError"), outside_replay.CALLS_PER_ERROR)


class JavaScriptTest(SameInBothLanguages, unittest.TestCase):
    language = "ts"
    READING = {
        "src/pricing.ts": """
import fs, { existsSync } from 'node:fs';
import { level, RATES as rates, Options } from './setting.ts';
import chosen, * as setting from './setting.ts';
import { shared } from './index.ts';
import old from './old.cjs';

const RATE = 2, WORDS = ['a'], TABLE: Record<string, () => number> = {}, $odd$ = 1;
let hidden: number | undefined;
const BOX = new Options();
export const MANY = Array.from({ length: 200_000 }, (_, at) => at);
enum Kind { A = 1 }

export function nothing(text: string) { return fs && existsSync ? text.length : 0; }
export const own = (text: string) => text.length * RATE / 2;
export function unset(text: string) { return text.length + (hidden ?? 0); }
export function nested(text: string) { return [...text].map(() => () => WORDS[0]).length * $odd$; }
export function byImport(text: string) { return text.length * level; }
export function renamed(text: string) { return text.length * rates.x; }
export function byNamespace(text: string) { return text.length * setting.level; }
export function byDefault(text: string) { return text.length * chosen.deep; }
export function byIndex(text: string) { return text.length * shared.length; }
export function byRequired(text: string) { return text.length * old.sep.length; }
export async function imports(text: string) {
  return text.length * (await import('./late.ts')).LATE;
}
function helper() { return RATE; }
const wrap = (fn: (text: string) => number) => (text: string) => fn(text);
const keep = (held: string[]) => (text: string) => text.length * held.length;
export const byClosure = keep(WORDS);
export const byHelper = wrap((text) => text.length * helper() / 2);
export const byBound = function (this: unknown, text: string) { return text.length * level; }.bind(null);
TABLE.run = helper;
export function byTable(text: string) { return text.length * TABLE.run() / 2; }
export function byClass(text: string) { return text.length * Options.factor; }
export function byObject(text: string) { return text.length * BOX.scale(); }
export function byEnum(text: string) { return text.length * Object.keys(Kind).length / 2; }
export function byMany(text: string) { return text.length + MANY[0]; }
export function whole(text: string) { return second(text, setting); }
function second(text: string, module: { depth: number }) { return text.length * module.depth; }
export function madeUp(text: string) { return text.length * eval('RATE') / 2; }
export async function unloaded(text: string) { return text ? text.length : import('./never.ts'); }
""",
        "src/setting.ts": """
export let level = 1;
export const depth = 1;
export const RATES = { x: 1 };
export class Options {
  static factor = 1;
  #own = 1;
  scale() { return this.#own * level; }
}
const settings = { deep: 1 };
export default settings;
""",
        "src/index.ts": "export * from './base.ts';\n",
        "src/base.ts": "export const shared = ['a'];\n",
        "src/late.ts": "export const LATE = 1, OTHER = 2;\n",
        "src/never.ts": "export const NEVER = 1;\n",
        "src/old.cjs": "exports.sep = ';'; exports.other = 1;\n",
    }
    OWN, SETTING = "(src/pricing.ts)", "(src/setting.ts)"
    LEVEL = f"level {OWN}, level {SETTING}"
    READS = {
        "nothing": ("", ""),
        "own": (f"RATE {OWN}", ""),
        "unset": (f"hidden {OWN}", ""),
        "nested": (f"$odd$ {OWN}, WORDS {OWN}", ""),
        "byImport": (LEVEL, ""),
        "renamed": (f"RATES {SETTING}, rates {OWN}", ""),
        "byNamespace": (LEVEL, ""),
        "byDefault": (f"chosen {OWN}, chosen {SETTING}", ""),
        "byIndex": (f"shared (src/base.ts), shared (src/index.ts), shared {OWN}", ""),
        "byRequired": ("sep (src/old.cjs)", ""),
        "imports": ("LATE (src/late.ts)", ""),
        "byHelper": (f"RATE {OWN}", ""),
        "byBound": (LEVEL, ""),
        "byClosure": (f"WORDS {OWN}", ""),
        "byTable": (f"RATE {OWN}, TABLE {OWN}", ""),
        "byClass": (f"Options.factor {OWN}, Options.factor {SETTING}, level {SETTING}", ""),
        "byObject": (f"BOX {OWN}, Options.factor {SETTING}, level {SETTING}", ""),
        "byEnum": (f"Kind {OWN}", ""),
        "byMany": (f"MANY {OWN}", ""),
        "whole": ("", "the module `setting`"),
        "madeUp": (f"RATE {OWN}", "`eval`"),
        "unloaded": ("", "`import('./never.ts')`"),
    }
    FAILING = {"fails": "NoError", "coded": "RangeError", "caused": "RangeError"}
    EFFECTS = {
        "log": "file",
        "logLater": "file",
        "count": "state",
        "hidden": "state",
        "outside": "not compared",
        "runs": "not compared",
        "cached": "",
        "shared": "",
    }
    EFFECT_FILES = {
        "unit.mts": """
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { write } from './store.mts';

const seen: Record<string, number> = {};
class Box { #size = 0; grow() { this.#size += 1; } }
const box = new Box();
const WORD = /b/g;
const fold = (() => {
  const memo = new Map<string, string>();
  return (text: string) => memo.get(text) ?? memo.set(text, text.toLowerCase()).get(text)!;
})();

export function log(text: string) { write(text); return text.length; }
export function logLater(text: string) { void appendFile('later.log', text); return text.length; }
export function count(text: string) { seen[text] = 1; return text.length; }
export function hidden(text: string) { box.grow(); return text.length; }
export function itself(items: string[]) { return items.sort(); }
export function outside(text: string) { writeFileSync('../' + text, ''); return 2; }
export function runs(text: string) { execFileSync('true'); return text.length; }
export function shared(text: string) { return text.length; }
export function cached(text: string) { WORD.test(text); return fold(text).length; }
class NoError extends RangeError {}
export function fails() { throw new NoError('no'); }
export function plain() { throw new RangeError('no'); }
export function coded() { throw Object.assign(new RangeError('no'), { code: 'E_NO' }); }
export function caused() { throw new RangeError('no', { cause: new Error('x') }); }
""",
        "store.mts": """
import fs from 'node:fs';
export const write = (text: string) => fs.appendFileSync('out.log', text);
""",
    }
    WRONG = """
exports.log = (text) => { require('node:fs').writeFileSync('out.log', ''); return 2; };
exports.itself = (items) => [...items].sort();
for (const name of ['logLater', 'count', 'hidden', 'outside', 'runs', 'cached', 'shared']) {
  exports[name] = () => 2;
}
exports.fails = exports.coded = exports.caused = () => { throw new RangeError('no'); };
"""
    RIGHT = """
const fs = require('node:fs');
exports.log = (text) => { fs.appendFileSync('out.log', text); return 2; };
exports.cached = exports.shared = () => 2;
// What the binding of a port throws has this code of its own.
exports.plain = () => { throw Object.assign(new RangeError('no'), { code: 'GenericFailure' }); };
"""
    HANGING = {
        "unit.mts": """
export function hangs() { for (;;) {} }
export function raises(text: string) { throw new Error(text); }
export const fine = (text: string) => text.length;
export const bare = fine;
"""
    }
    HANGING_PORT = "exports.hangs = exports.raises = exports.fine = exports.bare = () => 2;\n"

    def same_port(self, names):
        return "".join(f"exports.{name} = () => 2;\n" for name in names)

    def test_decoded_values(self):
        cases = {
            '{"$num":"-0"}': "Object.is(value, -0)",
            '{"$num":"NaN"}': "Number.isNaN(value)",
            '{"$bigint":"12"}': "value === 12n",
            '{"$undefined":true}': "value === undefined",
            '{"$utf16":[97,55357]}': "value === 'a' + String.fromCharCode(0xd83d)",
            '{"$map":[["a",{"$num":"Infinity"}]]}': "value.get('a') === Infinity",
            '{"$set":[1,2]}': "value instanceof Set && value.size === 2",
            '{"$date":5}': "value.getTime() === 5",
            '{"$regexp":{"source":"a+","flags":"gi"}}': "String(value) === '/a+/gi'",
            '{"$bytes":[1,255]}': "value instanceof Uint8Array && value[1] === 255",
            '{"$buffer":[104]}': "Buffer.isBuffer(value) && value.toString() === 'h'",
            '{"$object":{"$num":{"$bigint":"1"}}}': "value.$num === 1n",
            '[{"a":{"$num":"1.5"},"b":null}]': "value[0].a === 1.5 && value[0].b === null",
        }
        checks = [f"((value) => {check})(decode({text}))" for text, check in cases.items()]
        self.assertEqual(self.evaluate("outside_replay", "decode", checks), [True] * len(cases))

    def test_chosen_calls(self):
        cases = [{"args": [n], "ok": n % 11} for n in range(500)]
        cases += [{"args": [n], "error": "bad", "error_type": "RangeError"} for n in range(100)]
        cases += [{"args": [0], "error": "odd", "error_type": "ParseError"}]
        [chosen] = self.evaluate(
            "outside_replay", "selectCalls", [f"selectCalls({json.dumps(cases)})"]
        )
        kinds = [case.get("error_type", "") for case in chosen]
        counts = {kind: kinds.count(kind) for kind in kinds}
        self.assertEqual(counts, {"": 40, "RangeError": 8, "ParseError": 1})
        self.assertEqual({case["ok"] for case in chosen if "ok" in case}, set(range(11)))

    def evaluate(self, module, name, expressions):
        code = f"import {{ {name} }} from {json.dumps((SCRIPTS / module).as_uri() + '.mjs')};"
        code += f"console.log(JSON.stringify([{','.join(expressions)}]))"
        command = ["node", "--input-type=module", "-e", code]
        done = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout)


if __name__ == "__main__":
    unittest.main()
