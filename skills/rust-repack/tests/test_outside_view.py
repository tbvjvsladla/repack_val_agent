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


def report(language, files, port, calls, *options, crate_files=None):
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
        write(crate, crate_files or {})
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
# Differences of `accepted` that the owner took, which `gate` checks line by line.
ACCEPTED = {"known-diffs.jsonl": '{"fn": "accepted", "when": "int-beyond-i64", "reason": "x"}\n'}


def failed(kind: str) -> dict:
    return {"args": ["ab"], "error": f"{kind}: no", "error_type": kind}


class SameInBothLanguages:
    """What both scripts do alike. A subclass gives the code."""

    def check(self, files, port, calls, expected, *options, crate_files=ACCEPTED):
        status, found, output = report(
            self.language, files, port, calls, *options, crate_files=crate_files
        )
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
        calls |= {"refused": [failed(self.REFUSED)], "accepted": [TEXT]}
        # The first call is the one that loads the module.
        calls |= {"lazy": [TEXT, TEXT]}
        expected |= {"refused": "error", "accepted": ""}
        self.check(self.EFFECT_FILES, self.WRONG, calls, expected)

    def test_right_port_passes(self):
        calls = each(self.RIGHT_ON_TEXT, TEXT)
        calls |= {name: [failed(kind)] for name, kind in self.RIGHT_ON_FAILURE.items()}
        output = self.check(self.EFFECT_FILES, self.RIGHT, calls, dict.fromkeys(calls, ""))
        count = len(calls)
        self.assertIn(f"Looked at {count} of {count} functions in {count} recorded", output)

    def test_every_recorded_call_is_replayed(self):
        calls = {"rare": [{"args": [n], "ok": n} for n in range(301)]}
        output = self.check(self.RARE, self.RARE_PORT, calls, {"rare": "file"})
        self.assertIn("in 301 recorded calls", output)

    def test_own_failure_is_no_finding(self):
        """Exit status 1 says that something was found, so the script's own failure is 2."""
        status, _, output = report(
            self.language,
            self.EFFECT_FILES,
            self.RIGHT,
            each("shared", TEXT),
            crate_files={"recorded-from.json": "broken"},
        )
        self.assertEqual(status, 2, output)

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
    RARE = {
        "unit.py": """
def rare(number):
    if number == 300:
        open("left.txt", "w").close()
    return number
"""
    }
    RARE_PORT = "def rare(number): return number\n"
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
    FAILING = {"fails": "", "plain": "", "prefixed": ""}
    RIGHT_ON_TEXT = "log cached shared private linked folder accepted places unlinks"
    RIGHT_ON_FAILURE = {
        "plain": "RangeError",
        "unreadable": "TypeError",
        "noted": "TypeError",
        "overflows": "OverflowError",
        "lost": "FileNotFoundError",
    }
    REFUSED = "ValueError"
    EFFECTS = {
        "private": "file",
        "linked": "file",
        "folder": "file",
        "raising": "error",
        "leaks": "blocked",
        "describes": "delegation",
        "lazy": "state",
        "delegates": "state",
        "draws": "state",
        "drains": "state",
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
import enum, functools, itertools, logging, os, subprocess
from store import write

class Mode(enum.Flag):
    READ = 1
    WRITE = 2

class Box:
    @functools.cached_property
    def size(self): return 2

seen, box = {}, Box()
IDS = (number for number in range(100))

def numbers():
    yield 1
    yield 2

def delegate():
    yield from itertools.count()

NUMBERS, COUNT = numbers(), delegate()
next(COUNT)

def places(text):
    with open("place", "w") as file:
        file.write(os.getcwd())
    if not os.path.islink("here"):
        os.symlink(os.getcwd(), "here")
    return 2

def unlinks(text):
    os.symlink("/etc/hostname", "gone")
    os.rename("gone", "away")
    os.remove("away")
    return 2

def lost(text): raise FileNotFoundError(os.path.abspath(text))

def private(text):
    open("key", "w").close()
    os.chmod("key", 0o600)
    return 2

def linked(text):
    open("b", "w").close()
    if not os.path.islink("a"):
        os.symlink("b", "a")
        os.symlink(".", "self")  # a link to follow would go round in it
    return 2

def folder(text): os.makedirs("out", exist_ok=True); return 2
def raising(text): return 2
def refused(text): raise ValueError(text)
def accepted(text): return 2
def leaks(text): return 2
def describe(error): return 2
def describes(text): return 2
def lazy(text):
    import counters
    counters.hits += 1
    return 2
def draws(text): next(IDS); return 2
def drains(text): next(NUMBERS, None); return 2
def delegates(text): next(COUNT); return 2

class AppError(Exception):
    pass

def prefixed(text): raise AppError("argument 'text' is too short")
def unreadable(text): raise TypeError("no text")
noted = unreadable
def overflows(text): raise OverflowError("too large")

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
        "counters.py": "hits = 0\n",
        "store.py": """
def write(text):
    with open("out.log", "a") as file:
        file.write(text)
""",
    }
    WRONG = """
import unit
def private(text): open("key", "w").close(); return 2
def linked(text): open("a", "w").close(); open("b", "w").close(); return 2
def folder(text): open("out", "w").close(); return 2
def raising(text): raise ValueError("boom")
def leaks(text):
    try:
        open("../leak", "w").close()
    except OSError:
        pass
    return 2
def describes(text): return unit.describe(ValueError(text))
def prefixed(text): raise TypeError("argument 'text' whatever")
refused = accepted = lazy = draws = drains = delegates = lambda text: 2
def log(text): open("out.log", "w").close(); return 2
def itself(items): return sorted(items)
def hands_over(text): return unit.hands_over(text)
def fails(text): raise unit.RangeError("no")
plain = fails
count = outside = runs = cached = shared = lambda text: 2
"""
    RIGHT = """
import os, unit
def log(text): open("out.log", "a").write(text); return 2
cached = shared = unlinks = lambda text: 2
def places(text):
    with open("place", "w") as file:
        file.write(os.getcwd())
    if not os.path.islink("here"):
        os.symlink(os.getcwd(), "here")
    return 2
def lost(text): raise FileNotFoundError(os.path.abspath(text))
def private(text):
    os.close(os.open("key", os.O_CREAT | os.O_WRONLY, 0o600))
    return 2
def linked(text):
    open("b", "w").close()
    if not os.path.islink("a"):
        os.symlink("b", "a")
        os.symlink(".", "self")
    return 2
def folder(text): os.makedirs("out", exist_ok=True); return 2
def accepted(text): raise OverflowError("too large")
def unreadable(text): raise TypeError("argument 'text': str holds a lone surrogate")
def noted(text):
    error = TypeError("'int' object is not an instance of 'str'")
    error.add_note("while processing 'text'")
    raise error
def overflows(text):
    error = OverflowError("Python int too large to convert to C long")
    error.add_note("while processing 'text'")
    raise error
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
    HANGING_PORT = """
hangs = fine = bare = lambda text: 2
def raises(text): raise ValueError(text)
"""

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
def closed(text): return 2
def free(text): return 2
def called(text): return 2

def keep(function):
    return lambda text: function(text)

HANDLER = keep(closed)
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
        stored = ("listed", "nested", "renamed", "decorated", "default", "closed")
        calls = each("listed nested renamed decorated default closed free called", TEXT)
        expected = dict.fromkeys(calls, "") | dict.fromkeys(stored, "stored")
        self.check(files, self.same_port(calls), calls, expected)


class JavaScriptTest(SameInBothLanguages, unittest.TestCase):
    language = "ts"
    RARE = {
        "unit.ts": """
import { writeFileSync } from 'node:fs';

export function rare(number: number) {
  if (number === 300) writeFileSync('left.txt', '');
  return number;
}
"""
    }
    RARE_PORT = "exports.rare = (number) => number;\n"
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
    RIGHT_ON_TEXT = "log cached shared private linked folder accepted places unlinks"
    RIGHT_ON_FAILURE = {"plain": "RangeError", "lost": "RangeError"}
    REFUSED = "RangeError"
    EFFECTS = {
        "private": "file",
        "linked": "file",
        "folder": "file",
        "raising": "error",
        "leaks": "blocked",
        "lazy": "state",
        "draws": "state",
        "turns": "state",
        "through": "not compared",
        "dangling": "not compared",
        "resolves": "not compared",
        "asks": "not compared",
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
import { lookup } from 'node:dns';
import { Resolver } from 'node:dns/promises';
import {
  chmodSync, existsSync, mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { write } from './store.mts';

export function private_(text: string) { writeFileSync('key', ''); chmodSync('key', 0o600); return 2; }
export { private_ as private };
export function linked(text: string) {
  writeFileSync('b', '');
  if (!existsSync('a')) { symlinkSync('b', 'a'); symlinkSync('.', 'self'); }
  return 2;
}
export function folder(text: string) { mkdirSync('out', { recursive: true }); return 2; }
export function raising(text: string) { return 2; }
export function refused(text: string) { throw new RangeError('no'); }
export function accepted(text: string) { return 2; }
export function leaks(text: string) { return 2; }
export async function lazy(text: string) { (await import('./counters.mts')).hit(); return 2; }
export function through(text: string) { symlinkSync('..', 'up'); writeFileSync('up/' + text, ''); return 2; }
export function dangling(text: string) { symlinkSync('../gone', 'link'); writeFileSync('link', ''); return 2; }
export function resolves(text: string) { lookup('localhost', () => {}); return 2; }
export async function asks(text: string) { await new Resolver().resolve4('localhost'); return 2; }

export function places(text: string) {
  writeFileSync('place', process.cwd());
  if (!existsSync('here')) symlinkSync(process.cwd(), 'here');
  return 2;
}
export function unlinks(text: string) {
  symlinkSync('/etc/hostname', 'gone');
  renameSync('gone', 'away');
  unlinkSync('away');
  return 2;
}
export function lost(text: string) { throw new RangeError(process.cwd()); }
function* numbers() { for (let number = 0; ; number += 1) yield number; }
const IDS = numbers();
export function draws(text: string) { IDS.next(); return 2; }
function* counter() { let count = 0; for (;;) { const step = 1; count += step; yield count; } }
const TURNS = counter();
TURNS.next();
export function turns(text: string) { TURNS.next(); return 2; }
// Neither `count` nor `late` has a value yet: to read one throws.
function* early() { const grow = () => { count += 1; }; yield grow; let count = 0; yield count; }
const EARLY = early();
EARLY.next();
const unready = (() => { const read = () => late; return read; let late = 1; })();
export function waits(text: string) { return [EARLY, unready].length; }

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
        "counters.mts": "export let hits = 0;\nexport function hit() { hits += 1; }\n",
        "store.mts": """
import fs from 'node:fs';
export const write = (text: string) => fs.appendFileSync('out.log', text);
""",
    }
    WRONG = """
const put = (name) => (text) => { require('node:fs').writeFileSync(name, ''); return 2; };
exports.private = put('key');
exports.linked = (text) => { put('a')(text); return put('b')(text); };
exports.folder = put('out');
exports.raising = () => { throw new Error('boom'); };
exports.leaks = (text) => { try { put('../leak')(text); } catch {} return 2; };
for (const name of ['refused', 'accepted', 'lazy', 'draws', 'through', 'dangling', 'resolves', 'asks']) {
  exports[name] = () => 2;
}
exports.turns = exports.waits = () => 2;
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
exports.cached = exports.shared = exports.unlinks = () => 2;
exports.places = () => {
  fs.writeFileSync('place', process.cwd());
  if (!fs.existsSync('here')) fs.symlinkSync(process.cwd(), 'here');
  return 2;
};
exports.lost = () => { throw new RangeError(process.cwd()); };
exports.private = () => { fs.writeFileSync('key', '', { mode: 0o600 }); return 2; };
exports.linked = () => {
  fs.writeFileSync('b', '');
  if (!fs.existsSync('a')) { fs.symlinkSync('b', 'a'); fs.symlinkSync('.', 'self'); }
  return 2;
};
exports.folder = () => { fs.mkdirSync('out', { recursive: true }); return 2; };
exports.accepted = () => { throw new RangeError('too large'); };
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
    HANGING_PORT = """
exports.hangs = exports.fine = exports.bare = () => 2;
exports.raises = (text) => { throw new Error(text); };
"""

    def same_port(self, names):
        return "".join(f"exports.{name} = () => 2;\n" for name in names)

    def test_later_failure_is_not_swallowed(self):
        port = "exports.shared = () => { setTimeout(() => { throw new Error('late'); }); return 2; };"
        status, _, output = report(self.language, self.EFFECT_FILES, port, each("shared", TEXT))
        self.assertEqual(status, 2, output)
        self.assertIn("Not looked at: shared (Error: late)", output)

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

    def evaluate(self, module, name, expressions):
        code = f"import {{ {name} }} from {json.dumps((SCRIPTS / module).as_uri() + '.mjs')};"
        code += f"console.log(JSON.stringify([{','.join(expressions)}]))"
        command = ["node", "--input-type=module", "-e", code]
        done = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout)


if __name__ == "__main__":
    unittest.main()
