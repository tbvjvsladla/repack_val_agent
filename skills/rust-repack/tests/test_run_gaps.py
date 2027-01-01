"""Tests of gaps/run_gaps.py itself. No Rust build: the gate reports are made up."""

import collections
import contextlib
import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import Future
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parent / "gaps" / "run_gaps.py"
spec = importlib.util.spec_from_file_location("run_gaps", SCRIPT)
run_gaps = importlib.util.module_from_spec(spec)
sys.modules["run_gaps"] = run_gaps
spec.loader.exec_module(run_gaps)
spec = importlib.util.spec_from_file_location("connect", SCRIPT.with_name("connect.py"))
connect = importlib.util.module_from_spec(spec)
spec.loader.exec_module(connect)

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


class FakeEngine:
    """Runs no build: a "crate" is the text of its port."""

    def __init__(self, done=None, kept=()):
        self.done, self.kept = done, kept

    def gate(self, lang, base, port, inspect, edit=()):
        return inspect(port), {}

    def build(self, lang, base, port, inspect):
        return inspect(port)

    def run(self, args, work):
        lines = "".join(json.dumps({"fn": name}) + "\n" for name in self.kept)
        with (work / "rust/u/cases.jsonl").open("a", encoding="utf-8") as cases:
            cases.write(lines)
        return self.done


def finding(names, blind=()):
    """A check that reports `names` and does not look at `blind` in the port "wrong" only."""

    def run(engine, crate, script):
        if crate != "wrong":
            return 0, set(), set()
        return int(bool(names)), set(names), set(blind)

    return run_gaps.Check(run, {"python": "x.py"})


class CheckTest(unittest.TestCase):
    def holds(self, check, names=("first",), no_right=""):
        row = run_gaps.Row("J01", "python", "", "reject")
        case = run_gaps.Case(row, Path("u"), "", [], (), no_right=no_right, names=names)
        recordings = {run_gaps.recording_of(case): run_gaps.Recording(Path("b"), "", {})}
        closed = {"how": "check", "run": {"check": "fake"}}
        with mock.patch.dict(run_gaps.CHECKS, {"fake": check}):
            return run_gaps.closure_holds(
                FakeEngine(), Path("s/tests/gaps"), case, closed, recordings, "right", "wrong"
            )

    def test_only_the_functions_of_the_row_count(self):
        self.assertEqual(self.holds(finding(["first"])), "")
        self.assertEqual(
            self.holds(finding(["neighbor"])), "the check does not reject the wrong port"
        )

    def test_the_right_port_has_to_pass(self):
        always = run_gaps.Check(lambda *args: (1, {"first"}, set()), {"python": "x.py"})
        self.assertEqual(self.holds(always), "the check rejects the right port")
        self.assertEqual(self.holds(always, no_right="why"), "")

    def test_a_function_of_the_row_that_was_not_looked_at_is_not_a_pass(self):
        with self.assertRaisesRegex(run_gaps.GapError, "did not look at first"):
            self.holds(finding(["neighbor"], blind=["first"]))

    def test_an_unknown_check_does_not_close(self):
        case = run_gaps.Case(run_gaps.Row("J01", "go", "", "reject"), Path("u"), "", [], ())
        closed = {"how": "check", "run": {"check": "absent"}}
        why = run_gaps.closure_holds(None, Path("."), case, closed, {}, "r", "w")
        self.assertIn("names no check", why)

    def findings(self, status, kept=(), said=""):
        done = subprocess.CompletedProcess([], status, "", said)
        with tempfile.TemporaryDirectory() as folder:
            crate = Path(folder) / "rust" / "u"
            crate.mkdir(parents=True)
            (crate / "cases.jsonl").write_text('{"fn": "old"}\n', encoding="utf-8")
            engine = FakeEngine(done, kept)
            seen = run_gaps.generator_findings(engine, crate, Path("near.py"))
            self.assertEqual((crate / "cases.jsonl").read_text("utf-8"), '{"fn": "old"}\n')
            return seen

    def test_a_generator_reports_the_functions_of_the_kept_cases(self):
        self.assertEqual(self.findings(0), (0, set(), set()))
        self.assertEqual(self.findings(1, ["textLength", "f"]), (1, {"text_length", "f"}, set()))

    def test_a_generator_without_a_new_call_says_what_it_did_not_look_at(self):
        said = "error: the generator `x` failed (exit status: 1) with seed 1: no call to print\n"
        left = 'Not varied: keyList.row.mode (recorded: "a")\nNot varied: f.x (recorded: 1)\n'
        self.assertEqual(self.findings(2, said=said), (0, set(), set()))
        self.assertEqual(self.findings(2, said=said + left), (0, set(), {"key_list", "f"}))

    def test_a_check_that_did_not_run_is_an_error_and_not_a_rejection(self):
        for status, kept in ((2, ()), (1, ()), (0, ["f"])):
            with self.subTest(status=status, kept=kept), self.assertRaises(run_gaps.GapError):
                self.findings(status, kept)

    def test_a_report_names_its_functions_and_those_it_did_not_look_at(self):
        exports = [{"name": "keyList", "file": "unit.py"}, {"name": "upperCase", "file": "unit.py"},
                   {"name": "other", "file": "b.py"}]
        classes = "Not looked at: classes and what stays in Python (none here);\n"
        for missed, blind in (
            ("", set()),
            ("Not looked at: upperCase (not done)\n", {"upper_case"}),
            ("Not looked at: unit.py (not done)\n", {"key_list", "upper_case"}),
        ):
            with self.subTest(missed=missed), tempfile.TemporaryDirectory() as folder:
                crate = Path(folder)
                meta = json.dumps({"exports": exports})
                (crate / "rust-anything.json").write_text(meta, encoding="utf-8")
                text = f"keyList: state: changes\n{missed}{classes}"
                done = subprocess.CompletedProcess([], 1, text, "")
                with mock.patch.object(subprocess, "run", return_value=done):
                    seen = run_gaps.report_findings(None, crate, Path("outside.py"))
                self.assertEqual(seen, (1, {"key_list"}, blind))

    def test_a_right_port_is_checked_with_the_differences_its_scenarios_accept(self):
        line = {"fn": "twice", "when": "int-beyond-i64", "reason": "why"}
        seen = []

        def run(engine, crate, script):
            known = crate / "known-diffs.jsonl"
            seen.append(known.read_text("utf-8").split("\n") if known.exists() else None)
            return 0, set(), set()

        for scenarios in ({"E08/a": {"known_diffs": [line]}, "E08/b": {"known_diffs": [line]}}, {}):
            with tempfile.TemporaryDirectory() as folder:
                unit = Path(folder) / "python" / "u"
                unit.mkdir(parents=True)
                (unit / "port.rs").write_text("right", encoding="utf-8")
                (unit / "unit.json").write_text(json.dumps({"scenarios": scenarios}), "utf-8")
                engine = mock.Mock(build=lambda lang, base, port, inspect, at=unit: inspect(at))
                fake = {"fake": run_gaps.Check(run, {"python": "x.py"})}
                with mock.patch.dict(run_gaps.CHECKS, fake, clear=True):
                    right = run_gaps.RightPort(unit, frozenset())
                    recording = run_gaps.Recording(Path("b"), "", {})
                    run_gaps.false_alarms(engine, Path("s"), right, recording)
        self.assertEqual(seen, [[json.dumps(line), ""], None])

    def test_a_false_alarm_of_a_right_port_is_listed_without_the_excluded(self):
        with tempfile.TemporaryDirectory() as folder:
            unit = Path(folder) / "python" / "u"
            unit.mkdir(parents=True)
            (unit / "port.rs").write_text("wrong", encoding="utf-8")
            recording = run_gaps.Recording(Path("b"), "", {})
            with mock.patch.dict(run_gaps.CHECKS, {"fake": finding(["a", "b"])}, clear=True):
                right = run_gaps.RightPort(unit, frozenset({"a"}))
                alarms = run_gaps.false_alarms(FakeEngine(), Path("s"), right, recording)
        self.assertEqual(alarms, ["python/u: false alarm of fake: b"])


    def test_a_right_port_with_a_function_not_looked_at_is_listed(self):
        with tempfile.TemporaryDirectory() as folder:
            unit = Path(folder) / "python" / "u"
            unit.mkdir(parents=True)
            (unit / "port.rs").write_text("wrong", encoding="utf-8")
            recording = run_gaps.Recording(Path("b"), "", {})
            checks = {"fake": finding(["a"], blind=["a", "b"])}
            with mock.patch.dict(run_gaps.CHECKS, checks, clear=True):
                right = run_gaps.RightPort(unit, frozenset({"a"}))
                alarms = run_gaps.false_alarms(FakeEngine(), Path("s"), right, recording)
        self.assertEqual(alarms, ["python/u: fake did not look at: b"])

    def test_a_refused_unit_is_skipped_only_if_the_table_holds_the_refusal(self):
        unit = Path("units/python/u")
        refused = Future()
        refused.set_exception(run_gaps.Rejected("record", "error: no"))
        for steps, expected in (({"record"}, 0), ({"bridge"}, 1), (set(), 1)):
            with self.subTest(steps=steps):
                right = run_gaps.RightPort(unit, frozenset(), refused=frozenset(steps))
                futures = {run_gaps.sweep_key(right): refused}
                problems = run_gaps.sweep(None, None, Path("s/t/gaps"), [right], futures)
                self.assertEqual(len(problems), expected, problems)

    def test_the_table_names_the_units_that_are_refused(self):
        row = run_gaps.Row("J15", "python", "", "reject")
        case = run_gaps.Case(row, Path("u"), "", [], ())
        line = {"id": "J15", "lang": "python", "variant": "", "expect": "accept",
                "observed": "not-applicable", "by": "record가 단위를 거절해 이식이 없다"}
        self.assertEqual(run_gaps.refusals({row: case}, [line]), {Path("u"): {"record"}})
        other = {**line, "by": "bridge가 함수를 원본에 남겨 이식이 없다"}
        self.assertEqual(run_gaps.refusals({row: case}, [other]), {})

    def test_only_an_error_of_the_engine_is_a_refusal(self):
        for status, stderr, refusal in (
            (2, "error: every export must stay\n", True),
            (101, "thread 'main' panicked at src/a.rs:1\n", False),
            (2, "thread 'main' panicked at src/a.rs:1\nerror: build failed\n", False),
            (-11, "", False),
            (1, "something else\n", False),
        ):
            with self.subTest(status=status, stderr=stderr):
                engine = run_gaps.Engine.__new__(run_gaps.Engine)
                done = subprocess.CompletedProcess([], status, "", stderr)
                with mock.patch.object(engine, "run", return_value=done, create=True):
                    with self.assertRaises(run_gaps.GapError) as raised:
                        engine.step(["record", "rust/u"], Path("w"))
                self.assertEqual(isinstance(raised.exception, run_gaps.Rejected), refusal)

    def test_only_a_check_that_looks_outside_may_report_a_spoken_function(self):
        with tempfile.TemporaryDirectory() as folder:
            unit = Path(folder) / "python" / "u"
            unit.mkdir(parents=True)
            (unit / "port.rs").write_text("wrong", encoding="utf-8")
            recording = run_gaps.Recording(Path("b"), "", {})
            inside = finding(["a"])
            outside = run_gaps.Check(inside.run, inside.scripts, outside=True)
            checks = {"inside": inside, "outside": outside}
            with mock.patch.dict(run_gaps.CHECKS, checks, clear=True):
                right = run_gaps.RightPort(unit, frozenset(), frozenset({"a"}))
                alarms = run_gaps.false_alarms(FakeEngine(), Path("s"), right, recording)
        self.assertEqual(alarms, ["python/u: false alarm of inside: a"])

    def test_a_port_that_fails_the_gate_on_behavior_by_design_may_be_reported(self):
        for fails, expected in ((["behavior"], []), (["size"], ["python/u: false alarm of fake: a_b"])):
            with self.subTest(fails=fails), tempfile.TemporaryDirectory() as folder:
                unit = Path(folder) / "python" / "u"
                unit.mkdir(parents=True)
                (unit / "port.rs").write_text("wrong", encoding="utf-8")
                scenarios = {"E06": {"uses": ["aB"], "gate_fails": fails}}
                (unit / "unit.json").write_text(json.dumps({"scenarios": scenarios}), "utf-8")
                recording = run_gaps.Recording(Path("b"), "", {})
                with mock.patch.dict(run_gaps.CHECKS, {"fake": finding(["a_b"])}, clear=True):
                    right = run_gaps.RightPort(unit, frozenset())
                    alarms = run_gaps.false_alarms(FakeEngine(), Path("s"), right, recording)
                self.assertEqual(alarms, expected)


class ConnectScenarioTest(unittest.TestCase):
    def test_a_change_the_recording_shows_that_is_switched_on_is_a_miss(self):
        engine = mock.MagicMock()
        switched = iter((0, 1))  # only the change that the recording shows is switched on

        def run(args, work):
            status = next(switched) if args[0] == "enable" else 0
            return subprocess.CompletedProcess(args, status, "On: slug", "")

        engine.run.side_effect = run
        unit = connect.HERE / "units" / "python" / "connect-basic"
        settings = json.loads((unit / "unit.json").read_text("utf-8"))["scenarios"]["E11/port"]
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            (work / "unit.py").write_text("", encoding="utf-8")
            (work / "rust/u/src").mkdir(parents=True)
            (work / "rust/u/src/port.rs").write_text("", encoding="utf-8")
            engine.workspace.return_value.__enter__.return_value = work
            scenario = connect.Scenario(run_gaps, engine, unit, settings)
            scenario.gate = lambda *args: ""
            calls = collections.Counter({f"original:{name}": 1 for name in settings["uses"]})
            with mock.patch.object(connect, "run_caller", return_value=(0, "", "", calls)):
                observed, by = scenario.observe()
        self.assertEqual(observed, "missed", by)

    def test_a_selection_without_a_row_fails(self):
        for argv in (["--ids", "Z99"], ["--ids", "J01"], ["--ids", "E01,Z99"]):
            output = io.StringIO()
            with self.subTest(argv=argv), contextlib.redirect_stdout(output):
                with mock.patch.dict(sys.modules, {"run_gaps": run_gaps}):
                    with mock.patch.object(connect, "observe_rows", return_value=({}, [])):
                        status = connect.main(argv)
                self.assertEqual(status, 1, output.getvalue())
                self.assertNotIn("TABLE OK", output.getvalue())


class ConnectClosedTest(unittest.TestCase):
    """What the methods said about a connect row, against table.json."""

    def problems(self, observed, verdicts, closed=None):
        line = {"id": "E01", "lang": "python", "variant": "", "expect": "connect",
                "observed": observed, "closed": closed}
        wanted = [run_gaps.row_of(line)]
        return connect.not_closed(run_gaps, wanted, [line], {("E01", "python", ""): verdicts})

    def test_the_method_of_a_closed_row_has_to_refuse_it(self):
        closed = {"how": "procedure", "run": {"procedure": "confidence"}}
        self.assertEqual(self.problems("missed", {"confidence": ("stale", "")}, closed), [])
        for verdicts in ({}, {"confidence": ("", "")}, {"confidence": ("", "no report")}):
            with self.subTest(verdicts=verdicts):
                self.assertEqual(len(self.problems("missed", verdicts, closed)), 1)

    def test_an_ok_row_must_not_be_refused_or_left_unlooked(self):
        self.assertEqual(self.problems("ok", {"outside_view": ("", "")}), [])
        for verdict in (("found", ""), ("", "slug")):
            with self.subTest(verdict=verdict):
                self.assertEqual(len(self.problems("ok", {"outside_view": verdict})), 1)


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
        def fake(cases, root, ports):
            self.ports = [(port.unit.name, port.excluded) for port in ports]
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

    def test_closed_runs_the_checks_on_every_right_port(self):
        self.run_main(["--ids", "J01"])
        self.assertEqual(self.ports, [])
        self.run_main(["--closed", "--ids", "J01"])
        self.assertEqual(self.ports, [("basic", frozenset())])

    def test_the_functions_of_a_no_right_row_are_left_out_of_the_right_port(self):
        unit = self.root / "units" / "python" / "basic"
        (unit / "unit.json").write_text(
            '{"rows": {"J01": {"no_right": "why", "functions": ["second"]}}}', encoding="utf-8"
        )
        self.run_main(["--closed", "--ids", "J01"])
        self.assertEqual(self.ports, [("basic", {"second"})])

    def test_a_unit_without_a_function_to_get_right_is_left_out(self):
        unit = self.root / "units" / "python" / "basic"
        (unit / "unit.json").write_text(
            '{"rows": {"J01": {"no_right": "why", "functions": ["first", "second"]}}}',
            encoding="utf-8",
        )
        self.run_main(["--closed", "--ids", "J01"])
        self.assertEqual(self.ports, [])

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
