"""Tests of gaps/run_gaps.py itself. No Rust build: the gate reports are made up."""

import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "gaps" / "run_gaps.py"
spec = importlib.util.spec_from_file_location("run_gaps", SCRIPT)
run_gaps = importlib.util.module_from_spec(spec)
sys.modules["run_gaps"] = run_gaps
spec.loader.exec_module(run_gaps)

PORT = """pub fn first() -> i64 {
    1
}

#[expect(dead_code, reason = "test")]
pub fn second() -> i64 {
    2
}
"""


def gate(failed=(), say="said"):
    names = ("behavior", "build", "api", "recording", "clippy", "held-out")
    checks = [
        {"name": name, "passed": name not in failed, "outcome": "passed"} for name in names
    ]
    return {
        "passed": not failed,
        "answer": "differs" if failed else "matches",
        "say": say,
        "checks": checks,
        "comparison": {"float_tolerance": None, "known_diffs": 0, "dropped": 0},
        "behavior": {"matched": 3, "total": 3},
        "progress": {"known_failing": 0},
    }


class ClassifyTest(unittest.TestCase):
    def test_rejected_by_the_intended_check(self):
        seen = run_gaps.classify_wrong(gate(["behavior"]), ["behavior"], "")
        self.assertEqual(seen.observed, "caught")

    def test_rejected_by_another_check_is_invalid(self):
        with self.assertRaises(run_gaps.Invalid):
            run_gaps.classify_wrong(gate(["behavior", "clippy"]), ["behavior"], "")

    def test_rejected_only_outside_by_is_recorded_as_invalid(self):
        seen = run_gaps.classify_wrong(gate(["held-out"]), ["recording"], "")
        self.assertEqual(seen.observed, "invalid")
        both = run_gaps.classify_wrong(gate(["recording", "held-out"]), ["recording"], "")
        self.assertEqual(both.observed, "caught")

    def test_a_refusal_counts_only_at_a_step_that_by_names(self):
        self.assertEqual(run_gaps.classify_refusal("bridge", "r", ["bridge"]).observed, "caught")
        self.assertEqual(run_gaps.classify_refusal("bridge", "r", ["behavior"]).observed, "invalid")

    def test_bridge_notes_name_the_port_functions_left_out(self):
        notes = "- Port it\n- `logLine` stays in TypeScript/JavaScript: writes state\n"
        self.assertEqual(list(run_gaps.kept_functions(notes)), ["log_line"])

    def test_closed_refuses_an_invalid_row(self):
        table = [{"id": "J01", "lang": "go", "variant": "", "expect": "reject",
                  "observed": "invalid", "by": "x", "closed": None}]
        wanted = {run_gaps.row_of(table[0])}
        self.assertEqual(len(run_gaps.unclosed(wanted, table, Path("."))), 1)

    def test_pass_is_missed_unless_the_gate_names_the_gap(self):
        self.assertEqual(run_gaps.classify_wrong(gate(), ["behavior"], "").observed, "missed")
        told = run_gaps.classify_wrong(gate(say="writes a file"), ["behavior"], "writes a file")
        self.assertEqual(told.observed, "told")

    def test_a_check_that_did_not_run_is_not_a_pass(self):
        report = gate()
        report["checks"][0]["outcome"] = "not_run"
        self.assertFalse(run_gaps.passes(report))
        with self.assertRaises(run_gaps.Invalid):
            run_gaps.classify_wrong(report, ["behavior"], "")

    def test_a_right_port_that_is_rejected_is_a_false_alarm(self):
        self.assertEqual(run_gaps.classify_right(gate(["clippy"])).observed, "false-alarm")


class ReplaceTest(unittest.TestCase):
    def test_replaces_one_function_and_its_attribute(self):
        port = run_gaps.replace_functions(PORT, "pub fn second() -> i64 {\n    3\n}\n")
        self.assertIn("    1\n", port)
        self.assertIn("    3\n", port)
        self.assertNotIn("expect(dead_code", port)

    def test_an_unknown_function_is_an_error(self):
        with self.assertRaises(run_gaps.GapError):
            run_gaps.replace_functions(PORT, "pub fn third() -> i64 {\n    3\n}\n")


class RunTest(unittest.TestCase):
    """The whole program on a one-unit tree, with the gate replaced by a fake."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name) / "tests" / "gaps"
        unit = self.root / "units" / "python" / "basic"
        unit.mkdir(parents=True)
        (unit / "port.rs").write_text(PORT, encoding="utf-8")
        (unit / "wrong.rs").write_text(
            "//== J01\npub fn first() -> i64 {\n    0\n}\n", encoding="utf-8"
        )
        self.line = {
            "id": "J01",
            "lang": "python",
            "variant": "",
            "what": "w",
            "expect": "reject",
            "by": ["behavior"],
        }
        self.write("planned.json", [self.line, {**self.line, "id": "J02"}])
        self.write("table.json", [{**self.line, "observed": "caught", "closed": None}])

    def write(self, name, rows):
        (self.root / name).write_text(json.dumps(rows), encoding="utf-8")

    def run_main(self, argv, observed="caught"):
        def fake(cases, root):
            seen = {case.row: run_gaps.Observation(observed, "x") for case in cases}
            return seen, []

        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            status = run_gaps.main(argv, root=self.root, observer=fake)
        return status, output.getvalue()

    def test_matching_observation(self):
        status, output = self.run_main(["--ids", "J01"])
        self.assertEqual((status, output.strip().splitlines()[-1]), (0, "GAPS TABLE OK"))

    def test_a_different_observation_fails(self):
        status, output = self.run_main(["--ids", "J01"], observed="missed")
        self.assertEqual(status, 1)
        self.assertIn("table says caught, observed missed", output)

    def test_a_planned_id_without_a_row_fails(self):
        for argv in (["--list", "--all"], ["--list", "--ids", "J02"], []):
            with self.subTest(argv=argv):
                status, output = self.run_main(argv)
                self.assertEqual(status, 1)
                self.assertIn("J02 python (reject): no row in table.json", output)

    def test_not_applicable_needs_a_reason(self):
        row = {**self.line, "id": "J02", "observed": "not-applicable"}
        self.write("table.json", [{**row, "by": ""}])
        self.assertEqual(self.run_main(["--list", "--ids", "J02"])[0], 1)
        self.write("table.json", [{**row, "by": "the language has no such thing"}])
        self.assertEqual(self.run_main(["--list", "--ids", "J02"])[0], 0)

    def test_an_id_outside_the_plan_fails(self):
        self.assertEqual(self.run_main(["--list", "--ids", "J99"])[0], 1)

    def test_closed_refuses_an_open_miss(self):
        self.write("table.json", [{**self.line, "observed": "missed", "closed": None}])
        status, output = self.run_main(["--closed", "--ids", "J01"], observed="missed")
        self.assertEqual(status, 1)
        self.assertIn("missed and not closed", output)

    def test_update_writes_the_observation_and_keeps_closed(self):
        closed = {"how": "limit", "where": "SKILL.md", "why": "y"}
        (self.root.parents[1] / "SKILL.md").write_text("", encoding="utf-8")
        self.write("table.json", [{**self.line, "observed": "caught", "closed": closed}])
        status, output = self.run_main(["--closed", "--update", "--ids", "J01"], observed="missed")
        self.assertEqual(status, 0, output)
        self.assertIn("GAPS CLOSED", output)
        row = json.loads((self.root / "table.json").read_text(encoding="utf-8"))[0]
        self.assertEqual((row["observed"], row["closed"]), ("missed", closed))


if __name__ == "__main__":
    unittest.main()
