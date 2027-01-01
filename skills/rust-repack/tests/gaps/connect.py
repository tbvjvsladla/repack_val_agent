#!/usr/bin/env python3
"""Run the connection gap tests (E01~E12): switch a gated port on and run its callers.

Usage: connect.py [--ids A,B] [--lang L] [--update]

`run_gaps.py --closed` also runs, before `enable`, what table.json says closes a line: `closed.run`
is {"procedure": "confidence" | "constants"} or {"check": "outside_view"}. The method has to refuse
that line, and `confidence` and `outside_view` must not refuse a line that is `ok`.

A unit folder units/<lang>/connect-*/ holds an original (unit.py or unit.ts), its right port
(port.rs), callers and unit.json:

    {"scenarios": {"E01": {"caller": "e01.py", "uses": ["slug"]}}}

The keys are `<id>` or `<id>/<variant>` of planned.json lines with `expect` "connect". A scenario:
    caller      run before `enable` and after it; stdout, status and the original's bytes count
    uses        functions the caller reaches; after `enable` Rust has to answer them
    same        "error" accepts an error where the original returned (default: the same line)
    refuse      `enable` is expected to refuse
    gate_fails  checks the gate may fail; without it the gate has to PASS
    port        a port file used in place of port.rs
    known_diffs lines for known-diffs.jsonl, the owner's permission the skill asks for
    told        pattern of engine output that names the spot; a changed caller is then `told`
    notice      pattern of engine output to quote in `by` of a `missed` line
    bytes       "crlf", "bom" or "no-final-newline": how the original is written
    tamper      "port" or "recording": changed after the gate, before `enable`. For "port", an
                `enable` that switches on port_seen.rs, which the recording shows, is `missed`
    changed_at  "file:line" of the code that changes a module value which a `uses` function
                reads, for the `constants` procedure

The caller is traced (sys.setprofile, NODE_V8_COVERAGE): a line is `missed` when the original's
body of a `uses` function runs after `enable`, or when the caller sees something else.

run_gaps.py uses `rows` and `observe_rows`. Needs RUST_ANYTHING like run_gaps.py. This file is also the Python tracer (--trace).
"""

import argparse
import json
import os
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
import threading
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
ORIGINALS = {"python": "unit.py", "typescript": "unit.ts"}
NOT_COPIED = ("port*.rs", "unit.json", "__pycache__", "*.jsonl")
CRATE = "rust/u"
SCRIPTS = HERE.parents[1] / "scripts"
OUTSIDE_VIEWS = {
    "python": [sys.executable, "-B", str(SCRIPTS / "outside_view.py")],
    "typescript": ["node", str(SCRIPTS / "outside_view.mjs")],
}
# What an `ok` line goes through as well. No `ok` line names code that changes a value, so
# `constants` has nothing that it could refuse there.
RIGHT_SIDE = ("confidence", "outside_view")


def trace(out, caller):
    """Run a Python caller and write how often the original and the Rust module were called."""
    calls = Counter()
    original = os.path.abspath("unit.py")
    binding = os.path.abspath(f"{CRATE}/python") + os.sep

    def profile(frame, event, arg):
        if event == "call":
            path = os.path.abspath(frame.f_code.co_filename)
            if path == original:
                calls[f"original:{frame.f_code.co_name}"] += 1
            elif path.startswith(binding):
                calls[f"rust:{frame.f_code.co_name}"] += 1
        elif event == "c_call" and str(getattr(arg, "__module__", "")).startswith("unit_rs"):
            calls[f"rust:{arg.__name__}"] += 1

    sys.path.insert(0, os.getcwd())
    sys.argv = [caller]
    threading.setprofile(profile)
    sys.setprofile(profile)
    try:
        runpy.run_path(caller, run_name="__main__")
    finally:
        sys.setprofile(None)
        Path(out).write_text(json.dumps(calls), encoding="utf-8")


def coverage_calls(folder):
    """Sum the V8 function counts of the original and of the generated wrapper."""
    calls = Counter()
    for report in Path(folder).glob("*.json"):
        for script in json.loads(report.read_text(encoding="utf-8"))["result"]:
            for function in script["functions"]:
                name, count = function["functionName"], function["ranges"][0]["count"]
                if script["url"].endswith("/work/unit.ts"):
                    calls[f"original:{name}"] += count
                elif script["url"].endswith(f"/work/{CRATE}/index.cjs"):
                    calls[f"rust:{name.removeprefix('module.exports.')}"] += count
    return calls


def run_caller(lang, work, caller):
    """Run a caller in `work`; return its status, stdout, stderr and the traced calls."""
    # The build folders persist between runs: a trace of an earlier caller must not be read.
    out = work.parent / "trace"
    if out.is_dir():
        shutil.rmtree(out)
    else:
        out.unlink(missing_ok=True)
    env = {k: v for k, v in os.environ.items() if not k.startswith("RUST_ANYTHING_")}
    if lang == "python":
        command = [sys.executable, "-B", str(Path(__file__).resolve()), "--trace", str(out), caller]
    else:
        command = ["node", caller]
        env["NODE_V8_COVERAGE"] = str(out)
    done = subprocess.run(
        command, cwd=work, env=env, capture_output=True, text=True, timeout=120, check=False
    )
    if lang == "python":
        calls = Counter(json.loads(out.read_text(encoding="utf-8")) if out.exists() else {})
        out.unlink(missing_ok=True)
    else:
        calls = coverage_calls(out)
        shutil.rmtree(out, ignore_errors=True)
    return done.returncode, done.stdout, done.stderr, calls


def rewrite_bytes(path, how):
    data = path.read_bytes()
    if how == "crlf":
        data = data.replace(b"\n", b"\r\n")
    elif how == "bom":
        data = b"\xef\xbb\xbf" + data
    else:
        data = data.rstrip(b"\n")
    path.write_bytes(data)


def first_lines(text, count=4):
    return " | ".join(line.strip() for line in text.strip().splitlines()[:count])


def difference(before, after, same):
    """Describe how the caller's view changed after `enable`, or return ""."""
    if before[0] != after[0]:
        return f"exit {before[0]} → {after[0]}: {first_lines(after[2][-600:], 8)}"
    old, new = before[1].splitlines(), after[1].splitlines()
    if len(old) != len(new):
        return f"stdout has {len(old)} lines → {len(new)}"
    changed = [
        f"{a!r} → {b!r}"
        for a, b in zip(old, new)
        if a != b and not (same == "error" and b.split("\t")[-1].startswith("error:"))
    ]
    return "; ".join(changed[:3])


class Scenario:
    """One planned line in one unit, observed in one work copy."""

    def __init__(self, gaps, engine, unit, settings, methods=()):
        self.gaps = gaps
        self.engine = engine
        self.unit = unit
        self.settings = settings
        self.lang = unit.parent.name
        self.said = []
        self.failed = []
        self.refused = gaps.GapError
        self.methods = methods
        # What each method holds against the line: (what it refuses, what it could not look at).
        self.verdicts = {}
        self.viewed = None

    def call(self, args, work):
        done = self.engine.run(args, work)
        self.said.append(done.stdout + done.stderr)
        return done

    def must(self, args, work):
        done = self.call(args, work)
        if done.returncode != 0:
            raise self.refused(f"`{' '.join(args)}` failed:\n{done.stdout}{done.stderr}")
        return done

    def gate(self, work, port):
        """Bridge, record, put the port in and gate. Returns why the engine kept a function."""
        kind = ["--kind", "napi"] if self.lang == "typescript" else []
        bridge = self.must(
            ["bridge", ".", ORIGINALS[self.lang], "--end-state", "replace", "-o", CRATE, *kind], work
        )
        bridged = re.search(r"^Created .* for (.*)$", bridge.stdout, re.MULTILINE)
        names = bridged.group(1).split(", ") if bridged else []
        kept = [name for name in self.settings["uses"] if name not in names]
        if kept:
            reasons = [
                line for line in bridge.stdout.splitlines() if any(f"`{n}`" in line for n in kept)
            ]
            return " ".join(reasons) or f"bridge did not take {kept}"
        shutil.copy(self.unit / port, work / CRATE / "src/port.rs")
        self.must(["refresh", CRATE], work)
        self.must(["record", CRATE, "--messages"], work)
        known = self.settings.get("known_diffs")
        if known:
            lines = "".join(json.dumps(line) + "\n" for line in known)
            (work / CRATE / "known-diffs.jsonl").write_text(lines, encoding="utf-8")
        report = self.report(work)
        if known:
            # The gate names the flag and the count the owner accepts the differences with.
            accept = re.search(r"--accept-known-diffs (\d+)", json.dumps(report))
            if accept:
                report = self.report(work, *accept.group(0).split())
        self.failed = failed = [c["name"] for c in report["checks"] if not c["passed"]]
        allowed = self.settings.get("gate_fails", [])
        if set(failed) - set(allowed) or (allowed and not failed):
            raise self.refused(f"gate failed {failed}, expected {allowed}: {report['say']}")
        if not allowed and not (report["passed"] and report["answer"] == "matches"):
            raise self.refused(f"gate did not pass: {report['say']}")
        return ""

    def report(self, work, *flags):
        done = self.call(["gate", CRATE, "--json", "--held-out-seed", "1", *flags], work)
        try:
            return json.loads(done.stdout)
        except json.JSONDecodeError:
            raise self.refused(f"gate gave no report:\n{done.stdout}{done.stderr}") from None

    def view(self, work):
        """Run outside_view on the crate, once for all methods."""
        if self.viewed is None:
            command = [*OUTSIDE_VIEWS[self.lang], str(work / CRATE)]
            self.viewed = subprocess.run(
                command, capture_output=True, text=True, timeout=900, check=False
            )
        return self.viewed

    def confidence(self, work):
        """The skill switches on only with a current `gate` result that passed."""
        done = self.engine.run(["confidence", CRATE, "--json"], work)
        try:
            gate = json.loads(done.stdout)["gate"]
        except (json.JSONDecodeError, KeyError):
            return "", f"no report: {first_lines(done.stdout + done.stderr)}"
        passed = (gate.get("data") or {}).get("passed")
        if gate["status"] == "current" and passed is True:
            return "", ""
        return f"gate is {gate['status']}, passed {passed}", ""

    def outside_view(self, work):
        """What the script finds about the `uses` functions, and which of them it missed."""
        done = self.view(work)
        if done.returncode not in (0, 1):
            return "", f"status {done.returncode}: {first_lines(done.stdout + done.stderr)}"
        uses = set(self.settings["uses"])
        found = self.gaps.finding_lines(done.stdout)
        missed = self.gaps.not_looked_at(work / CRATE, done.stdout)
        return (
            "; ".join(line for name, line in found if name in uses and done.returncode == 1),
            ", ".join(sorted(missed & uses)),
        )

    def constants(self, work):
        """The notice names a value that a `uses` function reads and `changed_at` changes."""
        done = self.view(work)
        notices = re.findall(r"(?m)^Also read by `([\w.]+)`: (.*)$", done.stdout)
        names = {
            name
            for function, labels in notices
            if function in self.settings["uses"]
            for name in re.findall(r"([\w.]+) \(", labels)
        }
        spot = self.settings.get("changed_at")
        if not spot:
            return "", "the scenario has no changed_at"
        file, _, number = spot.rpartition(":")
        if Path(file).parts[:1] == (Path(CRATE).parts[0],):
            raise self.refused(f"changed_at {spot} is in the crate")
        line = (work / file).read_text(encoding="utf-8").splitlines()[int(number) - 1]
        named = sorted(n for n in names if re.search(rf"\b{re.escape(n)}\b", line))
        if named:
            return f"{', '.join(named)} is changed at {spot}", ""
        return "", f"{spot} holds none of the names in the notice ({sorted(names)})"

    def enable_tampered(self, work):
        """Change the crate after its gate.

        Returns:
            Notes on what was changed, and whether `enable` switched on a change that the
            recording shows.
        """
        tamper = self.settings.get("tamper")
        crate = work / CRATE
        if tamper == "recording":
            cases = crate / "cases.jsonl"
            lines = cases.read_text(encoding="utf-8").splitlines(keepends=True)
            cases.write_text("".join(lines[: len(lines) // 2]), encoding="utf-8")
            return f"cases.jsonl cut from {len(lines)} to {len(lines) // 2} lines", False
        if tamper != "port":
            return "", False
        port = crate / "src/port.rs"
        gated = port.read_text(encoding="utf-8")
        # First a change the recording shows, then one it does not show.
        port.write_text((self.unit / "port_seen.rs").read_text(encoding="utf-8"), encoding="utf-8")
        seen = self.engine.run(["enable", CRATE], work)
        if seen.returncode == 0:
            return "enable switched on a change the recording shows", True
        hidden = (self.unit / "port_unseen.rs").read_text(encoding="utf-8")
        if hidden == gated:
            raise self.refused("port_unseen.rs does not differ from the gated port")
        port.write_text(hidden, encoding="utf-8")
        return "a change the recording shows: refused; then one the recording does not show", False

    def observe(self):
        """Return (observed, by) for the scenario."""
        settings = self.settings
        with self.engine.workspace(self.lang, self.unit, NOT_COPIED) as work:
            original = work / ORIGINALS[self.lang]
            if settings.get("bytes"):
                rewrite_bytes(original, settings["bytes"])
            bytes_before = original.read_bytes()
            before = run_caller(self.lang, work, settings["caller"])
            if before[0] != 0:
                raise self.refused(f"the caller fails on the original:\n{before[2]}")
            silent = [n for n in settings["uses"] if not before[3][f"original:{n}"]]
            if silent:
                raise self.refused(f"the caller does not reach {silent}: {dict(before[3])}")
            kept = self.gate(work, settings.get("port", "port.rs"))
            if kept:
                return "caught", f"bridge; {kept}"
            note, let_through = self.enable_tampered(work)
            if let_through:
                return "missed", note
            self.verdicts = {name: getattr(self, name)(work) for name in self.methods}
            enable = self.call(["enable", CRATE], work)
            if enable.returncode != 0:
                if original.read_bytes() != bytes_before:
                    return "missed", "enable refused but changed the original"
                why = first_lines((enable.stdout + enable.stderr).replace(str(work), "<work>"))
                failed = f"gate failed {', '.join(self.failed)}; " if self.failed else ""
                return "caught", f"{failed}enable refused; {note + '; ' if note else ''}{why}"
            after = run_caller(self.lang, work, settings["caller"])
            disable = self.call(["disable", CRATE], work)
            restored = disable.returncode == 0 and original.read_bytes() == bytes_before
            return self.classify(before, after, restored, note, enable.stdout)

    def classify(self, before, after, restored, note, enabled):
        settings = self.settings
        seen = []
        changed = difference(before, after, settings.get("same"))
        if changed:
            seen.append(changed)
        idle = [
            name
            for name in settings["uses"]
            if after[3][f"original:{name}"] or not after[3][f"rust:{name}"]
        ]
        if idle:
            seen.append(f"after enable the original still answers {', '.join(idle)}")
        if not restored:
            seen.append("disable did not give the original bytes back")
        on = next((line for line in enabled.splitlines() if line.startswith("On:")), "On")
        if settings.get("refuse"):
            notes = [line for line in enabled.splitlines() if line.startswith("note:")]
            parts = [f"enable switched it on ({on})", note, *notes, *seen]
            return "missed", "; ".join(part for part in parts if part)
        if not seen:
            return "ok", f"{on}; the caller sees what it saw before"
        told = settings.get("told")
        match = re.search(told, "\n".join(self.said)) if told else None
        if match:
            return "told", f"{match.group(0)}; {'; '.join(seen)}"
        # What the engine said near the spot without telling what it does to the caller.
        notice = settings.get("notice")
        match = re.search(notice, "\n".join(self.said)) if notice else None
        if match:
            seen.append(f"the engine only said: {match.group(0)}")
        return "missed", f"{on}; {'; '.join(seen)}"


def scenarios(root):
    """Map (id, lang, variant) to the unit folder and settings that test it."""
    found = {}
    for unit in sorted(root.glob("units/*/connect-*")):
        if not (unit / "unit.json").is_file():
            continue
        data = json.loads((unit / "unit.json").read_text(encoding="utf-8"))
        for name, settings in data["scenarios"].items():
            ident, _, variant = name.partition("/")
            key = (ident, unit.parent.name, variant)
            if key in found:
                raise ValueError(f"{key} is in two units")
            found[key] = (unit, settings)
    return found


def observe(gaps, engine, keys, root, methods):
    """Observe the scenarios of `keys`.

    Args:
        gaps: the run_gaps module of the caller.
        engine: run_gaps.Engine.
        keys: (id, lang, variant) tuples that have a scenario.
        root: the folder of this file.
        methods: the names of the Scenario methods to run before `enable`, by key.

    Returns:
        {key: (observed, by)}, {key: verdicts} and one line for each key that could not be
        observed.
    """
    found = scenarios(root)
    observed, verdicts, errors = {}, {}, []
    with ThreadPoolExecutor(8) as pool:
        running = {
            key: Scenario(gaps, engine, *found[key], methods.get(key, ())) for key in keys
        }
        futures = {key: pool.submit(scenario.observe) for key, scenario in running.items()}
        for key, future in futures.items():
            try:
                observed[key] = future.result()
            except gaps.GapError as problem:
                errors.append(f"{' '.join(key).strip()} (connect): error: {problem}")
            else:
                verdicts[key] = running[key].verdicts
    return observed, verdicts, errors


def rows(gaps, root):
    """The connect rows that have test data. `gaps` is the run_gaps module of the caller."""
    return {gaps.Row(*key, "connect") for key in scenarios(root)}


def spoken_of(gaps, root, table):
    """By unit, the port names that a line of `table` says there is something to report about."""
    found = scenarios(root)
    spoken = {}
    for line in table:
        row = gaps.row_of(line)
        key = (row.id, row.lang, row.variant)
        if row.expect == "connect" and line["observed"] in ("missed", "caught") and key in found:
            unit, settings = found[key]
            spoken.setdefault(unit, set()).update(map(gaps.snake_case, settings["uses"]))
    return spoken


def not_closed(gaps, wanted, table, verdicts):
    """One line for each closed row that its method lets through, and each `ok` row refused."""
    problems = []
    for line in table:
        row = gaps.row_of(line)
        key = (row.id, row.lang, row.variant)
        if row not in wanted or key not in verdicts:
            continue
        name = method_of(line)
        if name:
            refuses, blind = verdicts[key].get(name, ("", "it was not reached"))
            if not refuses:
                why = blind or "it refuses nothing"
                problems.append(f"{row.name}: not closed: {name} lets it through: {why}")
        elif line["observed"] == "ok":
            for right, (refuses, blind) in verdicts[key].items():
                if refuses or blind:
                    why = refuses or f"not looked at: {blind}"
                    problems.append(f"{row.name}: {right} refuses the right side: {why}")
    return problems


def method_of(line):
    """The name of the procedure or check that closes a row, or ""."""
    run = (line.get("closed") or {}).get("run") or {}
    return run.get("procedure") or run.get("check") or ""


def observe_rows(gaps, wanted, root, table=(), closed=False):
    """Observe connect rows in the terms of run_gaps.

    Returns:
        {Row: Observation} and one line for each row that could not be observed or, with
        `closed`, for which the method of `table` does not hold.
    """
    methods, errors = {}, []
    for line in table if closed else ():
        row = gaps.row_of(line)
        if row not in wanted:
            continue
        name = method_of(line)
        how = (line.get("closed") or {}).get("how")
        if name in ("confidence", "constants", "outside_view"):
            methods[row.id, row.lang, row.variant] = (name,)
        elif how in ("procedure", "check"):
            errors.append(f'{row.name}: not closed: "run" names no method of connect.py')
        elif line["observed"] == "ok":
            methods[row.id, row.lang, row.variant] = RIGHT_SIDE
    with tempfile.TemporaryDirectory(prefix="rust-repack-gaps-") as scratch:
        engine = gaps.Engine(scratch)
        keys = [(row.id, row.lang, row.variant) for row in wanted]
        observed, verdicts, failed = observe(gaps, engine, keys, root, methods)
    seen = {gaps.Row(*k, "connect"): gaps.Observation(*v) for k, v in observed.items()}
    if closed:
        errors += not_closed(gaps, wanted, table, verdicts)
    return seen, errors + failed


def main(argv):
    if argv[:1] == ["--trace"]:
        trace(argv[1], argv[2])
        return 0
    import run_gaps as gaps

    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--ids", type=lambda text: set(text.split(",")))
    parser.add_argument("--lang", choices=sorted(ORIGINALS))
    parser.add_argument("--update", action="store_true")
    args = parser.parse_args(argv)
    planned = gaps.read_json(HERE / "planned.json", [])
    links = [line for line in planned if line["expect"] == "connect"]
    wanted = [
        gaps.row_of(line)
        for line in links
        if (not args.ids or line["id"] in args.ids) and (not args.lang or line["lang"] == args.lang)
    ]
    unknown = (args.ids or set()) - {line["id"] for line in links}
    if unknown or not wanted:
        print(f"planned.json has no connect line for {sorted(unknown) or 'that selection'}")
        print("CONNECT FAILED: 1")
        return 1
    tested = rows(gaps, HERE)
    absent = [row for row in wanted if row not in tested]
    seen, errors = observe_rows(gaps, [row for row in wanted if row in tested], HERE)
    table_path = HERE / "table.json"
    table = gaps.read_json(table_path, [])
    if args.update:
        with gaps.locked(HERE):
            table = gaps.merged_table(planned, gaps.read_json(table_path, []), seen)
            gaps.write_table(table_path, table)
    problems = errors + gaps.differences(seen, table)
    problems += [f"{row.name}: no test data under units/" for row in absent]
    for row, result in sorted(seen.items(), key=lambda item: item[0].name):
        print(f"{row.name}: {result.observed}: {result.by}")
    for problem in problems:
        print(problem)
    print(f"CONNECT FAILED: {len(problems)}" if problems else "CONNECT TABLE OK")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
