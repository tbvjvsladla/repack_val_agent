"""Tests of outside_view.py and outside_view.mjs. They need `node`, and no rust-anything.

Most run the script on a small repository with a stand-in for a built crate: the port is code of
the same language, and the driver holds the few functions that the script calls.
"""

import json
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

    def test_changed_constants(self):
        calls = each(self.READERS, TEXT)
        expected = dict.fromkeys(calls, "") | dict.fromkeys(self.READERS_OF_CHANGED, "constant")
        self.check(self.CONSTANTS, self.constants_port(calls), calls, expected)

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
    READERS_OF_CHANGED = (
        "by_global by_item by_method by_attribute by_delete by_alias by_import by_module by_patch"
        " by_helper other_module"
    ).split()
    READERS = " ".join(READERS_OF_CHANGED) + " read_only same_name at_load copied shadowed"
    CONSTANTS = {
        "shop/pricing.py": """
from . import setting
from .setting import RATES, Options

LEVEL, ITEMS, ROWS, CONF, GONE, ALIASED = 1, {}, [], Options(), {"a": 1}, {}
IMPORTED, VIA_MODULE, PATCHED, HELPED = {}, {}, [1], {}
FIXED, SAME, FILLED, COPIED, SHADOWED = {"a": 1}, {}, {}, {}, {}
FILLED["a"] = 1

def by_global(text): return len(text) if LEVEL else 0
def by_item(text): return len(text) if not ITEMS.get(text) else 0
def by_method(text): return len(text) + len(ROWS)
def by_attribute(text): return len(text) * CONF.factor
def by_delete(text): return len(text) if GONE else 0
def by_alias(text): return len(text) + len(ALIASED)
def by_import(text): return len(text) + len(IMPORTED)
def by_module(text): return len(text) + len(VIA_MODULE)
def by_patch(text): return len(text) * PATCHED[0]
def _helper(): return len(HELPED)
def by_helper(text): return len(text) + _helper()
def other_module(text): return len(text) * RATES["x"]
def read_only(text): return len(text) * FIXED["a"]
def same_name(text): return len(text) + len(SAME)
def at_load(text): return len(text) * FILLED["a"]
def copied(text): return len(text) + len(COPIED)
def shadowed(text): return len(text) + len(SHADOWED)

def change():
    global LEVEL
    LEVEL = 2
    ITEMS["a"] = 1
    ROWS.append(1)
    CONF.factor = 3
    del GONE["a"]
    alias = ALIASED
    alias["a"] = 1
    HELPED.update(a=1)

def look(SHADOWED):
    SHADOWED["a"] = 1
    SAME = {}
    SAME["a"] = 1
    own = dict(COPIED)
    own["a"] = sorted(FIXED)
    return SAME, own
""",
        "shop/__init__.py": "",
        "shop/setting.py": """
class Options:
    factor = 1

RATES = {"x": 1}
""",
        "shop/unloaded.py": """
from .pricing import IMPORTED as shared, FIXED
from .setting import RATES

SAME = {}
SAME["a"] = FIXED["a"]
shared["a"] = 1

def change():
    RATES["x"] = 2
""",
        "tests/test_pricing.py": """
import shop.pricing
from shop import pricing as p

def test_it(monkeypatch):
    p.VIA_MODULE["a"] = 1
    monkeypatch.setattr(shop.pricing, "PATCHED", [2])
""",
        "docs/broken.py": "def broken(:",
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

    def constants_port(self, names):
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
        self.check(files, self.constants_port(calls), calls, expected)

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
    READERS_OF_CHANGED = (
        "byLet byItem byMethod byAttribute byDelete byAlias byImport byNamespace byHelper otherModule"
        " byLiveName byReExport"
    ).split()
    READERS = " ".join(READERS_OF_CHANGED) + " readOnly sameName atLoad copied shadowed inText"
    CONSTANTS = {
        "src/pricing.ts": """
import { RATES, options as conf, count } from './setting.ts';
import * as setting from './setting.ts';

let level = 1;
const ITEMS: Record<string, number> = {};
const ROWS: number[] = [], GONE: Record<string, number> = { a: 1 }, ALIASED = new Map();
export const IMPORTED = new Map(), VIA = { deep: [1] }, HELPED = new Set(), SHARED = new Map();
export const FIXED = { a: 1 }, SAME = new Map(), COPIED = { a: 1 }, SHADOWED = new Map();
const FILLED = new Map(), TEXTED = new Map();
FILLED.set('a', 1);

export const byLet = (text: string) => (level ? text.length : 0);
export function byItem(text: string) { return ITEMS[text] ? 0 : text.length; }
export function byMethod(text: string) { return text.length + ROWS.length; }
export function byAttribute(text: string) { return text.length * conf.factor; }
export function byDelete(text: string) { return GONE.a ? text.length : 0; }
export function byAlias(text: string) { return text.length + ALIASED.size; }
export function byImport(text: string) { return text.length + IMPORTED.size; }
export function byNamespace(text: string) { return text.length * VIA.deep.length; }
function helper() { return HELPED.size; }
export function byHelper(text: string) { return text.length + helper(); }
export function otherModule(text: string) { return text.length * RATES.x; }
export function byLiveName(text: string) { return text.length + count + setting.count; }
export function byReExport(text: string) { return text.length + SHARED.size; }
export function readOnly(text: string) { return text.length * FIXED.a; }
export function sameName(text: string) { return text.length + SAME.size; }
export function atLoad(text: string) { return text.length * FILLED.size; }
export function copied(text: string) { return text.length * COPIED.a; }
export function shadowed(text: string) { return text.length + SHADOWED.size; }
export function inText(text: string) { return text.length + TEXTED.size; }

export function change() {
  level += 1;
  ITEMS['a'] = 1;
  ROWS.push(1);
  conf.factor = 3;
  delete GONE.a;
  const alias = ALIASED;
  alias.set('a', 1);
  HELPED.add(1);
}

export function look(SHADOWED: Map<string, number>, text: string) {
  SHADOWED.set('a', 1);
  const SAME = new Map();
  SAME.set('a', FIXED.a === 1 ? 1 : 2);
  const own = { ...COPIED };
  own.a = 2; // TEXTED.set('a', 1)
  return [own, `TEXTED.set(${text.replace(/'TEXTED.clear()/, '')})`, "TEXTED.clear()"];
}
""",
        "src/setting.ts": """
export const RATES = { x: 1 }, options = { factor: 1 };
export let count = 0;
export function add() { count += 1; }
""",
        "src/index.ts": "export * from './pricing.ts';\nexport { SHARED as Common } from './pricing.ts';\n",
        "src/unloaded.ts": """
import { IMPORTED as shared, FIXED } from './pricing.ts';
import { RATES } from './setting.ts';

const SAME = new Map();
SAME.set('a', FIXED.a);
shared.set('a', 1);
export function change() { RATES.x = 2; }
""",
        "test/pricing.test.cjs": """
const pricing = require('../src/pricing.ts');
const { Common: common } = require('../src/index.ts');
test('it', () => {
  pricing.VIA.deep.push(2);
  common.clear();
});
""",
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

    def constants_port(self, names):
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

    def test_blanked_code(self):
        """Only code is left, and a template's text does not hide the code inside it."""
        cases = {
            "a = 'b' // c": "a =",
            "a /* b\n */ c": "a \n c",
            "`b${c + `d${e}`}f` + g": "c +      e     + g",
            "a = /b'\\/[/]/g; d / e / f": "a =          ; d / e / f",
            "f('\\'', x)": "f(    , x)",
        }
        seen = self.evaluate("outside_syntax", "blank", [f"blank({json.dumps(c)})" for c in cases])
        squeezed = [" ".join(text.split(" ")) for text in seen]
        for (code, left), text in zip(cases.items(), squeezed, strict=True):
            with self.subTest(code=code):
                self.assertEqual(len(text), len(code))
                self.assertEqual(text.split(), left.split())

    def evaluate(self, module, name, expressions):
        code = f"import {{ {name} }} from {json.dumps((SCRIPTS / module).as_uri() + '.mjs')};"
        code += f"console.log(JSON.stringify([{','.join(expressions)}]))"
        command = ["node", "--input-type=module", "-e", code]
        done = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout)


if __name__ == "__main__":
    unittest.main()
