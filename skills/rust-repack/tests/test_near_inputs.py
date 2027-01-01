"""Tests of scripts/near_inputs.py: the generator alone, on made-up crates. No engine."""

import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "near_inputs.py"
spec = importlib.util.spec_from_file_location("near_inputs", SCRIPT)
near_inputs = importlib.util.module_from_spec(spec)
sys.modules["near_inputs"] = near_inputs
spec.loader.exec_module(near_inputs)


def generate(params, calls, language="python", seed=1, source="LIMIT = 12345\nTAG = 'admin'\n"):
    """The calls printed for one function `f` with `params`, recorded as `calls`."""
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        crate = root / "crate"
        (crate / "src").mkdir(parents=True)
        (crate / "src" / "port.rs").write_text("", encoding="utf-8")
        (root / "unit.py").write_text(source, encoding="utf-8")
        export = {"name": "f", "file": "unit.py", "params": params}
        meta = {"root": "..", "language": language, "exports": [export]}
        (crate / "rust-anything.json").write_text(json.dumps(meta), encoding="utf-8")
        (crate / "recorded-from.json").write_text('{"file_sha256": {}}', encoding="utf-8")
        lines = [json.dumps({"fn": "f", "args": args, "ok": 0}) for args in calls]
        (crate / "cases.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
        return list(near_inputs.generate(crate, seed))


def arguments(params, calls, **options):
    return [json.loads(line)["args"] for line in generate(params, calls, **options)]


def values(declared, value, **options):
    """The values printed in place of the only argument."""
    param = {"name": "x", "ts_type": declared}
    return [args[0] for args in arguments([param], [[value]], **options)]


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

    def test_a_union_of_literals_is_left_alone(self):
        param = {"name": "x", "ts_type": '"a" | "b"'}
        self.assertEqual(arguments([param], [["a"], ["b"]]), [["a"]])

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


class OutputTest(unittest.TestCase):
    def test_the_same_seed_prints_the_same_lines(self):
        params, calls = [{"ts_type": "string[]"}], [[["a", "bc"]], [["d"]]]
        self.assertEqual(generate(params, calls, seed=3), generate(params, calls, seed=3))
        self.assertNotEqual(generate(params, calls, seed=3), generate(params, calls, seed=4))

    def test_nothing_to_change_prints_one_recorded_call(self):
        lines = generate([{"ts_type": "boolean"}], [[True], [False]])
        self.assertEqual([json.loads(line) for line in lines], [{"fn": "f", "args": [True]}])


if __name__ == "__main__":
    unittest.main()
