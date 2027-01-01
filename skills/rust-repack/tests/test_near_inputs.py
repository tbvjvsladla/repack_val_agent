"""Tests of scripts/near_inputs.py: the generator alone, on made-up crates. No engine."""

import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "near_inputs.py"
spec = importlib.util.spec_from_file_location("near_inputs", SCRIPT)
near_inputs = importlib.util.module_from_spec(spec)
sys.modules["near_inputs"] = near_inputs
spec.loader.exec_module(near_inputs)


def make_crate(folder, params, calls, language="python", source="LIMIT = 12345\nTAG = 'admin'\n"):
    """A crate for one function `f`; a call is its arguments, or a dict with args and kwargs."""
    root = Path(folder)
    crate = root / "crate"
    (crate / "src").mkdir(parents=True)
    (crate / "src" / "port.rs").write_text("", encoding="utf-8")
    (root / "unit.py").write_text(source, encoding="utf-8")
    export = {"name": "f", "file": "unit.py", "params": params}
    meta = {"root": "..", "language": language, "exports": [export]}
    (crate / "rust-anything.json").write_text(json.dumps(meta), encoding="utf-8")
    (crate / "recorded-from.json").write_text('{"file_sha256": {}}', encoding="utf-8")
    calls = [call if isinstance(call, dict) else {"args": call} for call in calls]
    calls = [call if "err" in call else {**call, "ok": 0} for call in calls]
    lines = [json.dumps({"fn": "f", **call}) for call in calls]
    (crate / "cases.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return crate


def generate(params, calls, seed=1, **options):
    """The calls printed for `f`, and what is said about arguments that never change."""
    with tempfile.TemporaryDirectory() as folder:
        lines, left = near_inputs.generate(make_crate(folder, params, calls, **options), seed)
        return list(lines), left


def arguments(params, calls, **options):
    return [json.loads(line)["args"] for line in generate(params, calls, **options)[0]]


def values(declared, value, **options):
    """The values printed in place of the only argument."""
    param = {"name": "x", "ts_type": declared}
    return [args[0] for args in arguments([param], [[value]], **options)]


def values_of(calls):
    return [args[0] for args in arguments([{"name": "x", "ts_type": "int"}], calls)]


def wire(value):
    return json.dumps(value, sort_keys=True)


class TypeTest(unittest.TestCase):
    def test_an_int_gets_only_safe_integers(self):
        seen = values("int", 7)
        self.assertTrue(all(type(v) is int and abs(v) <= 2**53 for v in seen))
        self.assertIn(12346, seen)

    def test_an_int_past_the_safe_range_has_no_neighbors_but_gets_other_values(self):
        for digits in ("18446744073709551616", "1" + "0" * 400):
            seen = values("unknown", {"$int": digits})
            self.assertIn(12346, seen)
            self.assertTrue(all(type(v) is int and abs(v) <= 2**53 for v in seen))

    def test_a_python_float_stays_a_float(self):
        seen = values("number", 1.5)
        self.assertTrue(all(isinstance(v, float) or set(v) == {"$num"} for v in seen))
        self.assertIn(12345.5, seen)

    def test_a_narrow_go_integer_keeps_to_its_bounds(self):
        param = {"name": "x", "ts_type": "number", "native_type": "uint8"}
        seen = [a[0] for a in arguments([param], [[3]], language="go")]
        self.assertTrue(seen and all(type(v) is int and 0 <= v <= 255 for v in seen))

    def test_a_string_stays_a_string_and_a_list_a_list_of_its_items(self):
        self.assertTrue(all(isinstance(v, str) for v in values("string", "ab")))
        for items in values("int[]", [1, 2]):
            self.assertTrue(all(type(v) is int for v in items), items)

    def test_only_one_argument_changes(self):
        recorded = [[5, "ab", True], [6, "cd", False]]
        params = [{"ts_type": "int"}, {"ts_type": "string"}, {"ts_type": "boolean"}]
        for args in arguments(params, recorded):
            distance = min(sum(a != b for a, b in zip(args, call)) for call in recorded)
            self.assertLessEqual(distance, 1, args)


class MarkerTest(unittest.TestCase):
    def test_special_numbers_stay_markers_and_change(self):
        for name in ("NaN", "Infinity", "-0"):
            with self.subTest(name=name):
                seen = values("number", {"$num": name})
                self.assertTrue(seen)
                self.assertTrue(all(isinstance(v, float) or set(v) == {"$num"} for v in seen))
        self.assertIn({"$num": "-0"}, values("number", 0.0, source="x = 0\n"))

    def test_a_tuple_keeps_its_length_and_changes_inside(self):
        seen = values("[int, string]", {"$tuple": [1, "a"]})
        self.assertTrue(all(set(v) == {"$tuple"} and len(v["$tuple"]) == 2 for v in seen))
        self.assertTrue(any(v["$tuple"][0] != 1 for v in seen))

    def test_a_dict_keeps_its_keys(self):
        seen = values("dict", {"$dict": [[1, "a"], [2, "b"]]})
        self.assertTrue(seen)
        self.assertTrue(all([k for k, _ in v["$dict"]] == [1, 2] for v in seen))

    def test_marker_shaped_and_instance_objects_keep_their_wrapper(self):
        seen = values("object", {"$object": {"$set": "a"}})
        self.assertTrue(seen and all(set(v) == {"$object"} for v in seen))
        instance = {"$object": "Point", "attrs": {"x": 1}}
        seen = values("Point", instance)
        self.assertTrue(
            seen and all(v["$object"] == "Point" and set(v["attrs"]) == {"x"} for v in seen)
        )

    def test_a_marker_without_a_value_to_change_stays(self):
        recorded = [[{"$undefined": True}, 1]]
        params = [{"ts_type": "string | undefined"}, {"ts_type": "int"}]
        for args in arguments(params, recorded):
            self.assertEqual(wire(args[0]), wire(recorded[0][0]))


def typed(kind, *items):
    return {"$typed": {"kind": kind, "values": list(items)}}


def bigint(number):
    return {"$bigint": str(number)}


# declared type, recorded value, values that have to be among the printed ones
KINDS = (
    ("boolean", True, [False]),
    ("boolean", False, [True]),
    ("bigint", bigint(2**64), [bigint(2**64 + 1), bigint(-(2**64)), bigint(12346)]),
    ("Uint8Array", {"$bytes": [1, 2]}, [{"$bytes": v} for v in ([], [2, 1], [1, 2, 1, 2], [255])]),
    ("Buffer", {"$buffer": []}, [{"$buffer": [n]} for n in (0, 127, 128, 255)]),
    ("Int8Array", typed("Int8Array", 1, 2), [typed("Int8Array", -128), typed("Int8Array", 127)]),
    ("Float64Array", typed("Float64Array", 1.5), [typed("Float64Array", {"$num": "NaN"})]),
    (
        "BigUint64Array",
        typed("BigUint64Array", bigint(5)),
        [typed("BigUint64Array", bigint(2**64 - 1))],
    ),
    (
        "Date",
        {"$date": "2021-03-04T05:06:07.089Z"},
        [
            {"$date": d}
            for d in (
                "2021-03-04T05:06:07.090Z",
                "2021-03-03T05:06:07.089Z",
                "1970-01-01T00:00:00.000Z",
                "2024-02-29T00:00:00.000Z",
                "2023-12-31T23:59:59.999Z",
            )
        ],
    ),
    ("Date", {"$date": "Invalid"}, [{"$date": "1970-01-01T00:00:00.000Z"}]),
    ("date", {"$date": "2024-03-05"}, [{"$date": "2024-03-06"}, {"$date": "2024-02-29"}]),
    (
        "datetime.datetime",
        {"$datetime": "2024-03-05T06:07:08+09:00"},
        [
            {"$datetime": d}
            for d in (
                "2024-03-05T06:07:08.000001+09:00",
                "2024-03-04T06:07:08+09:00",
                "2024-02-29T00:00:00+09:00",
            )
        ],
    ),
    (
        "pypath",
        {"$path": "a/b.txt"},
        [{"$path": p} for p in (".a", "a.tar.gz", "a/b.txt/x", "a/b.txt.b")],
    ),
)


def records():
    """Twelve recorded values of `{ mode: "a" | "b"; on: true; retries: number; ... }`."""
    return [
        {
            "mode": "ab"[i % 2],
            "on": True,
            "strict": i % 3 == 0,
            "retries": i,
            "name": f"n{i}",
            "tags": ["ab"[j % 2] for j in range(i % 4)],
            "pair": ["ab"[i % 2], f"p{i}"],
            "deep": {"list": [{"levels": [{"price": i + 0.5}] * (1 + i % 2)}] * (1 + i % 3)},
        }
        for i in range(12)
    ]


class KindTest(unittest.TestCase):
    def test_every_kind_of_value_changes(self):
        for declared, recorded, wanted in KINDS:
            with self.subTest(declared=declared, recorded=recorded):
                seen = [wire(value) for value in values(declared, recorded)]
                self.assertEqual([v for v in wanted if wire(v) not in seen], [])
                self.assertNotIn(wire(recorded), seen)

    def test_typed_values_stay_within_their_kind(self):
        for value in values("Uint16Array", typed("Uint16Array", 3)):
            self.assertTrue(all(0 <= n <= 65535 for n in value["$typed"]["values"]), value)

    def test_an_argument_passed_by_name_changes(self):
        params = [{"name": "x", "ts_type": "int"}, {"name": "sep", "ts_type": "string"}]
        lines = generate(params, [{"args": [1], "kwargs": {"sep": "ab"}}])[0]
        calls = [json.loads(line) for line in lines]
        self.assertTrue(any(c["kwargs"]["sep"] != "ab" and c["args"] == [1] for c in calls))
        self.assertTrue(any(c["args"] != [1] and c["kwargs"] == {"sep": "ab"} for c in calls))


class PlaceTest(unittest.TestCase):
    """What a type lists is read from the recorded values: a few that come again and again."""

    def printed(self, recorded, **options):
        calls = [[value] for value in recorded]
        return [args[0] for args in arguments([{"name": "x"}], calls, **options)]

    def test_a_place_gets_only_the_values_that_its_type_lists(self):
        for language in ("ts", "python"):
            seen = self.printed(records(), language=language)
            self.assertEqual({one["mode"] for one in seen}, {"a", "b"})
            self.assertEqual({one["on"] for one in seen}, {True})
            self.assertEqual({tag for one in seen for tag in one["tags"]}, {"a", "b"})
            self.assertEqual({one["pair"][0] for one in seen}, {"a", "b"})

    def test_each_other_place_gets_new_values(self):
        seen = self.printed(records(), language="ts")
        self.assertEqual({one["strict"] for one in seen}, {True, False})
        self.assertTrue({one["retries"] for one in seen} - {*range(12)})
        self.assertTrue({one["name"] for one in seen} - {f"n{i}" for i in range(12)})
        self.assertTrue({len(one["tags"]) for one in seen} - {*range(4)})
        self.assertTrue({one["pair"][1] for one in seen} - {f"p{i}" for i in range(12)})
        prices = {one["deep"]["list"][0]["levels"][0]["price"] for one in seen}
        self.assertTrue(prices - {i + 0.5 for i in range(12)})

    def test_lists_that_all_have_one_length_keep_it(self):
        self.assertEqual({len(one["pair"]) for one in self.printed(records(), language="ts")}, {2})

    def test_a_value_recorded_once_or_twice_says_nothing_about_the_type(self):
        for recorded in ([0], ["auto", "auto"], [[1, 2], [3, 4]]):
            with self.subTest(recorded=recorded):
                seen = {wire(one) for one in self.printed(recorded, language="ts")}
                self.assertTrue(seen - {*map(wire, recorded)})

    def test_go_has_no_types_that_list_values(self):
        seen = self.printed([n % 7 for n in range(70)], language="go")
        self.assertTrue({*seen} - {*range(7)})

    def test_every_field_of_a_large_object_changes(self):
        names = [f"f{i}" for i in range(30)]
        recorded = [{name: row * 100 + i for i, name in enumerate(names)} for row in range(12)]
        seen = self.printed(recorded, language="ts")
        known = {name: {one[name] for one in recorded} for name in names}
        self.assertEqual([n for n in names if not {one[n] for one in seen} - known[n]], [])

    def test_a_field_that_few_calls_hold_changes(self):
        recorded = [{"n": i} for i in range(200)] + [{"n": 1, "rare": "xy"}]
        self.assertTrue({one.get("rare") for one in self.printed(recorded)} - {None, "xy"})

    def test_an_empty_path_does_not_lead_to_the_root(self):
        paths = [one["$path"] for one in self.printed([{"$path": ""}])]
        self.assertTrue(paths)
        self.assertEqual([path for path in paths if path.startswith("/")], [])


class LeftTest(unittest.TestCase):
    def run_script(self, params, calls, *flags):
        with tempfile.TemporaryDirectory() as folder:
            crate = make_crate(folder, params, calls)
            command = [sys.executable, "-B", str(SCRIPT), str(crate), *flags]
            return subprocess.run(command, capture_output=True, text=True, check=False)

    def left(self, recorded, params=None):
        calls = [[value] for value in recorded]
        done = self.run_script(params or [{"name": "x"}], calls, "--left")
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout.splitlines()

    def test_left_names_each_place_that_got_only_its_recorded_values(self):
        self.assertEqual(
            self.left(records()),
            [
                'Not varied: f.x.mode (recorded: "a", "b")',
                "Not varied: f.x.on (recorded: true)",
                "Not varied: f.x.pair.length (recorded: 2)",
                'Not varied: f.x.pair[0] (recorded: "a", "b")',
                'Not varied: f.x.tags[] (recorded: "a", "b")',
            ],
        )

    def test_left_shows_what_was_recorded(self):
        rows = (
            ([{"$uuid": "0"}, None], ': f.x (recorded: {"$uuid": "0"})'),
            ([None, None], ": f.x (recorded: null)"),
            ([{"n": 1, "to": None}], ": f.x.to (recorded: null)"),
            ([{"total": 1, "to": None}], ": f.x.to (recorded: null)"),
            ([{"a.b": None, "a": {"b": 1}}], ': f.x["a.b"] (recorded: null)'),
            ([[], []], ": f.x (recorded: [])"),
            ([5, 6, 7, "auto", "auto", "auto"], ': f.x (recorded: "auto")'),
            # All that `record` gives to an argument whose type it does not know.
            ([0, None, "x", ["a", 1], {"a": "b"}], ': f.x (recorded: 0, null, "x", ["a", 1], …)'),
            (["abcdefgh" * 9] * 3, ': f.x (recorded: "' + "abcdefgh" * 4 + "abcdef…)"),
            ([*"abcdefg"] * 3, ': f.x (recorded: "a", "b", "c", "d", …)'),
        )
        for recorded, wanted in rows:
            with self.subTest(recorded=recorded):
                self.assertEqual(self.left(recorded), ["Not varied" + wanted])

    def test_the_strays_of_record_are_no_values_of_the_type(self):
        strays = [None, 0, "x", True, [], {}, ["a", 1], {"a": "b"}, {"a": {"b": "c"}}]
        wanted = 'Not varied: f.x.mode (recorded: "a", "b")'
        self.assertEqual(self.left(strays + records())[0], wanted)
        calls = generate([{"name": "x"}], [[value] for value in strays + records()])[0]
        self.assertEqual({*map(type, (json.loads(call)["args"][0] for call in calls))}, {dict})

    def test_a_call_that_threw_counts_only_where_all_did(self):
        threw = [{"args": [n], "err": {"type": "TypeError"}} for n in (1, 2, 3)]
        params = [{"name": "x"}]
        lines, left = generate(params, [["ab"], *threw])
        self.assertEqual(left, [])
        self.assertEqual({type(json.loads(line)["args"][0]) for line in lines}, {str})
        self.assertTrue(generate(params, threw)[0])

    def test_the_calls_that_threw_show_an_open_type(self):
        calls = [{"args": [n % 2]} for n in range(12)]
        calls += [{"args": [n], "err": {"type": "RangeError"}} for n in range(2, 14)]
        self.assertTrue({*values_of(calls)} - {*range(14)})

    def test_left_names_an_argument_that_no_call_passes(self):
        params = [{"name": "x"}, {"name": "unused"}]
        self.assertEqual(
            self.left([1], params), ["Not varied: f.unused (no recorded call passes it)"]
        )

    def test_left_says_none(self):
        done = self.run_script([{"name": "x", "ts_type": "int"}], [[1]], "--left")
        self.assertEqual((done.stdout, done.returncode), ("Not varied: none\n", 0), done.stderr)

    def test_no_call_to_print_is_a_failure_that_says_why(self):
        done = self.run_script([{"name": "mode"}], [[None], [{}]])
        self.assertEqual(done.stdout, "")
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("Not varied: f.mode", done.stderr)


class OutputTest(unittest.TestCase):
    def test_the_same_seed_prints_the_same_lines(self):
        params, calls = [{"ts_type": "string[]"}], [[["a", "bc"]], [["d"]]]
        self.assertEqual(generate(params, calls, seed=3), generate(params, calls, seed=3))
        self.assertNotEqual(generate(params, calls, seed=3), generate(params, calls, seed=4))


if __name__ == "__main__":
    unittest.main()
