#!/usr/bin/env python3
"""Run the gap tests of rust-repack and compare what the gate says with table.json.

Usage: run_gaps.py [--closed] [--ids A,B] [--lang L] [--update]
       run_gaps.py --list (--all | --ids A,B) [--lang L]

planned.json fixes the rows to test, one per (id, lang, variant). A unit folder
units/<lang>/<name>/ holds an original, its right port (port.rs) and the wrong ports
(wrong.rs). A section of wrong.rs starts with `//== <id> [variant]` and holds the functions
that replace the functions of the same name in port.rs. unit.json is optional:

    {"unit": "unit.py",
     "rows": {"J13": {"record": ["--count", "0"], "inputs": "j13.jsonl", "told": "regex"},
              "J14/source-file": {"edit": ["unit.py", "old text", "new text"]},
              "J19/attribute": {"no_right": "why no port can be right", "functions": ["check_text"]}}}

The keys of "rows" are `<id>` or `<id>/<variant>`. `told` is a pattern that must show in the
gate or record output for a PASS to count as `told`. `edit` changes the original after it was
recorded; such a section may be empty, and so may one with `no_right`, where the right port
stands as the wrong one and the "accept" row is not applicable. The functions of a row are
those of its section; "functions" names them where the section is empty.

A function that `bridge` leaves in the original has no port: port.rs omits it, and a section
that replaces it is observed at `bridge`. A rejection by a check that `by` does not name is
observed as `invalid` and fails --closed, unless a check in PORT_QUALITY failed: that is broken
test data and is an error.

table.json holds one row per planned line (the wrong port) and one with `expect` "accept"
(the right port under the same recording). `closed` is null or {"how", "where", "why"}; "how"
is procedure, check or limit. A procedure also has "run": {"record": [...], "inputs": "file"}
(added to the row's recording) and a check has "run": {"check": "<a name in CHECKS>"}. A check
rejects a port when it exits 1 and reports a function of the row, and passes it when it
reports none; any other status means it did not run. Nor does a check pass a function that it
says it did not look at. connect.py says what closes a connect row.

--closed also runs each check of CHECKS on the right port of every unit (of --lang, whatever
--ids says), where it must report nothing but the functions of the unit's `no_right` rows.
A unit with no other function is left out, and so is a unit that `bridge` or `record`
refuses, if table.json holds that refusal. A function whose scenario expects the gate to fail
on behavior may be reported too: its port differs from the recording. A check that looks outside of the answer may also
report the functions of the `missed` and `caught` connect rows of the unit.

Builds run in MAX_BUILDS folders under the system temp folder (rust-repack-gaps-<uid>/slot<n>).
Each holds a work copy at a fixed path and a cargo target folder that stays between runs, so that
a crate is rebuilt in place instead of piling up. A language keeps to the folders of SLOTS (Go
shares one with TypeScript), so that a target folder does not collect the dependencies of all of
them. A flock on the folder keeps two runs of this
program within MAX_BUILDS builds together. --update takes a flock on this folder, reads
table.json again and writes only its own rows.

Needs RUST_ANYTHING (rust-anything 6.5.0) and, for Go rows, `go` on PATH. Nothing is skipped.
"""

import argparse
import contextlib
import fcntl
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

VERSION = "rust-anything 6.5.0"
MAX_BUILDS = 8
SLOTS = {"python": (0, 1, 2, 3), "typescript": (4, 5, 6), "go": (7, 6)}
# A fixed seed makes a run repeat: the gate otherwise draws its held-out inputs from the clock.
HELD_OUT_SEED = "1"
FUZZ_SEED = "1"
# A wrong port must pass these: a failure says the test data is broken, not that the gap was seen.
PORT_QUALITY = frozenset(("fmt", "clippy", "tests", "size", "ported", "build", "unsafe", "stubs"))
HERE = Path(__file__).resolve().parent
UNIT_IDS = {"python": "unit.py", "typescript": "unit.ts", "go": "."}
NOT_ORIGINAL = ("port.rs", "wrong.rs", "unit.json", "*.jsonl", "__pycache__")


class GapError(Exception):
    """The test data or the environment is broken; nothing was observed."""


class Invalid(GapError):
    """A wrong port failed a check of PORT_QUALITY."""


class Rejected(GapError):
    """`bridge` or `record` refused the unit."""

    def __init__(self, step, output):
        super().__init__(f"{step} refused the unit:\n{output}")
        self.step = step
        lines = [line.strip() for line in output.splitlines() if line.strip()]
        self.reason = " / ".join(lines[-3:])


@dataclass(frozen=True)
class Row:
    """The key of a table row."""

    id: str
    lang: str
    variant: str
    expect: str

    @property
    def name(self):
        variant = f"/{self.variant}" if self.variant else ""
        return f"{self.id} {self.lang}{variant} ({self.expect})"


@dataclass
class Case:
    """One wrong port of one unit, with what is needed to observe it."""

    row: Row
    unit: Path
    functions: str
    by: list
    record: tuple
    inputs: str = ""
    told: str = ""
    edit: tuple = ()
    no_right: str = ""
    closed: list = field(default_factory=list)
    names: tuple = ()


@dataclass(frozen=True)
class Check:
    """A script of the skill that looks at a built crate.

    Attributes:
        run: Returns the exit status, the functions the script reports something about and
            those that it says it did not look at.
        scripts: The script of each language, as a path from the skill folder.
        outside: It looks at more than the answers, which is where connect rows differ.
    """

    run: Callable
    scripts: dict
    outside: bool = False


@dataclass(frozen=True)
class RightPort:
    """The port.rs of a unit, and the functions that a check may report about it.

    Attributes:
        excluded: no port can get them right.
        spoken: connect rows of the unit are about them; for the checks that look outside.
        refused: the steps at which table.json says that the engine refuses the unit.
    """

    unit: Path
    excluded: frozenset
    spoken: frozenset = frozenset()
    refused: frozenset = frozenset()


@dataclass(frozen=True)
class Recording:
    """A bridged and recorded copy of a unit."""

    base: Path
    output: str
    kept: dict


@dataclass(frozen=True)
class Observation:
    observed: str
    by: str


def row_of(line):
    return Row(line["id"], line["lang"], line.get("variant", ""), line["expect"])


def read_json(path, default):
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8"))


def write_table(path, rows):
    lines = ",\n".join(json.dumps(row, ensure_ascii=False) for row in rows)
    draft = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    draft.write_text(f"[\n{lines}\n]\n", encoding="utf-8")
    os.replace(draft, path)


@contextlib.contextmanager
def locked(folder, wait=True):
    """Hold an exclusive flock on `folder`.

    Raises:
        BlockingIOError: `wait` is false and another holder has the lock.
    """
    handle = os.open(folder, os.O_RDONLY)
    try:
        fcntl.flock(handle, fcntl.LOCK_EX if wait else fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(handle)


@contextlib.contextmanager
def build_slot(cache, lang):
    """Hold one of the build folders of `lang` under `cache`, against threads and other runs."""
    while True:
        for number in SLOTS[lang]:
            slot = cache / f"slot{number}"
            slot.mkdir(parents=True, exist_ok=True)
            lock = locked(slot, wait=False)
            try:
                lock.__enter__()
            except BlockingIOError:
                continue
            try:
                yield slot
            finally:
                lock.__exit__(None, None, None)
            return
        time.sleep(0.2)


def wrong_sections(text):
    """Map (id, variant) to the functions of that section of wrong.rs."""
    sections = {}
    key = None
    for line in text.splitlines(keepends=True):
        if line.startswith("//== "):
            words = line.split()[1:]
            key = (words[0], words[1] if len(words) > 1 else "")
            if key in sections:
                raise GapError(f"wrong.rs has two sections for {key}")
            sections[key] = ""
        elif key is not None:
            sections[key] += line
    return sections


def replace_functions(port, functions):
    """Return `port` with each function of `functions` put in place of its namesake.

    A function starts at its `pub fn` or `fn` line, or at the one-line attributes above it,
    and ends at the first line that is `}`.
    """
    start = r"(?m)^(?:#\[[^\n]*\]\n)*(?:pub )?fn "
    body = r"\b(?s:.*?)^}\n"
    pattern = re.compile(start + r"(\w+)" + body)
    found = list(pattern.finditer(functions))
    if not found and functions.strip():
        raise GapError(f"no function in the section:\n{functions}")
    for match in found:
        name = match.group(1)
        old = re.search(start + name + body, port)
        if old is None:
            raise GapError(f"port.rs has no function `{name}` to replace")
        port = port[: old.start()] + match.group(0) + port[old.end() :]
    return port


def record_args(lang, variant):
    """The `record` flags the skill asks for, or the engine default for variant `default`."""
    if variant == "messages" or (variant != "default" and lang != "go"):
        return ("--messages",)
    return ()


def load_cases(root, planned):
    """Read the unit folders into cases, one per wrong port."""
    lines = {row_of(line): line for line in planned}
    cases = {}
    for unit in sorted(path for path in (root / "units").glob("*/*") if path.is_dir()):
        if not ((unit / "wrong.rs").is_file() and (unit / "port.rs").is_file()):
            continue  # a unit still being written; --list reports the rows it leaves without data
        lang = unit.parent.name
        settings = read_json(unit / "unit.json", {})
        wrong = (unit / "wrong.rs").read_text(encoding="utf-8")
        for (ident, variant), functions in wrong_sections(wrong).items():
            matches = [r for r in lines if (r.id, r.lang, r.variant) == (ident, lang, variant)]
            if not matches:
                raise GapError(f"{unit}: planned.json has no line for {ident} {lang} {variant}")
            row = matches[0]
            if row in cases:
                raise GapError(f"{row.name} is in two units")
            key = f"{ident}/{variant}" if variant else ident
            extra = settings.get("rows", {}).get(key, {})
            cases[row] = Case(
                row=row,
                unit=unit,
                functions=functions,
                by=lines[row]["by"],
                record=tuple(extra.get("record", record_args(lang, variant))),
                inputs=extra.get("inputs", ""),
                told=extra.get("told", ""),
                edit=tuple(extra.get("edit", ())),
                no_right=extra.get("no_right", ""),
                names=tuple(extra.get("functions", ())) or tuple(function_names(functions)),
            )
    return cases


def missing_rows(wanted, cases, table):
    """Say what is absent for each wanted planned line."""
    rows = {row_of(line): line for line in table}
    problems = []
    for row in wanted:
        line = rows.get(row)
        if line is None:
            problems.append(f"{row.name}: no row in table.json")
        elif line["observed"] == "not-applicable":
            if not line.get("by"):
                problems.append(f"{row.name}: not-applicable without the reason in `by`")
        elif row not in cases:
            problems.append(f"{row.name}: no test data under units/")
    return problems


def passes(gate):
    """The three conditions of SKILL.md, "gate 판정 읽기"."""
    checks = {check["name"]: check for check in gate["checks"]}
    comparison = gate["comparison"]
    behavior = gate.get("behavior") or {}
    relaxed = (
        comparison.get("float_tolerance") is not None
        or comparison.get("ignore_key_order")
        or comparison.get("known_diffs")
        or comparison.get("dropped")
        or gate.get("progress", {}).get("known_failing")
    )
    return (
        gate["passed"] is True
        and gate["answer"] == "matches"
        and all(
            checks.get(name, {}).get("outcome") == "passed"
            for name in ("behavior", "build", "api", "recording")
        )
        and behavior.get("matched") == behavior.get("total")
        and not relaxed
    )


def gate_text(gate):
    """Everything the gate says, to look for a warning that names the gap."""
    return json.dumps(
        [gate.get("say"), gate.get("notes"), gate.get("claims"), gate["checks"]],
        ensure_ascii=False,
    )


def classify_wrong(gate, by, told, record_output=""):
    """Classify the gate result of a wrong port.

    Raises:
        Invalid: the port failed a check of PORT_QUALITY, or no check failed without a PASS.
    """
    if passes(gate):
        match = re.search(told, f"{gate_text(gate)}\n{record_output}") if told else None
        if match:
            return Observation("told", f"PASS; {match.group(0)}")
        return Observation("missed", f"PASS; {gate['say']}")
    failed = [check["name"] for check in gate["checks"] if not check["passed"]]
    if not failed or (PORT_QUALITY - set(by)) & set(failed):
        raise Invalid(f"failed checks {failed}, intended {by}: {gate['say']}")
    if not set(failed) & set(by):
        return Observation("invalid", f"by 밖에서 거절: {', '.join(failed)}; {gate['say']}")
    return Observation("caught", f"{', '.join(failed)}; {gate['say']}")


def classify_refusal(step, reason, by):
    """Classify a wrong port that never reached the gate."""
    if step in by:
        return Observation("caught", f"{step}; {reason}")
    return Observation("invalid", f"by 밖에서 거절: {step}; {reason}")


def classify_right(gate):
    if passes(gate):
        return Observation("ok", "PASS")
    failed = [check["name"] for check in gate["checks"] if not check["passed"]]
    return Observation("false-alarm", f"{', '.join(failed)}; {gate['say']}")


def refusals(cases, table):
    """By unit, the steps at which a row of `table` says that the engine refuses the unit."""
    by = {row_of(line): line["by"] for line in table if line["observed"] == "not-applicable"}
    refused = {}
    for case in cases.values():
        accept = Row(case.row.id, case.row.lang, case.row.variant, "accept")
        for step in ("bridge", "record"):
            if by.get(accept) == refusal_reason(step):
                refused.setdefault(case.unit, set()).add(step)
    return refused


def refusal_reason(step):
    return f"{step}가 단위를 거절해 이식이 없다"


def right_ports(root, cases, lang, spoken=None, refused=None):
    """The right port of every unit under `root`, of `lang` if it is given."""
    ports = []
    for unit in sorted(path.parent for path in (root / "units").glob("*/*/port.rs")):
        if lang and unit.parent.name != lang:
            continue
        excluded = {
            name for case in cases.values() if case.unit == unit and case.no_right
            for name in case.names
        }
        functions = function_names((unit / "port.rs").read_text(encoding="utf-8"))
        if not excluded.issuperset(functions):  # else no function of the unit has a right port
            about = frozenset((spoken or {}).get(unit, ()))
            steps = frozenset((refused or {}).get(unit, ()))
            ports.append(RightPort(unit, frozenset(excluded), about, steps))
    return ports


def snake_case(name):
    """The port name of a function of the original."""
    return re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", name).lower()


def generator_findings(engine, crate, script):
    """Run `fuzz` with `script` as its generator; report the functions that differ."""
    # `fuzz` prints only some mismatches, but --keep appends each of them to the recording.
    cases = crate / "cases.jsonl"
    recorded = cases.read_bytes()
    generator = shlex.join([sys.executable, "-B", str(script), str(crate)])
    try:
        done = engine.run(
            ["fuzz", "rust/u", "--generator", generator, "--seed", FUZZ_SEED, "--keep"],
            crate.parent.parent,
        )
        kept = cases.read_bytes()[len(recorded) :].decode("utf-8").split("\n")
    finally:
        cases.write_bytes(recorded)
    names = {snake_case(json.loads(line)["fn"]) for line in kept if line}
    if "no call to print" in done.stderr and not names:  # each call it could make is recorded
        left = re.findall(r"(?m)^Not varied: ([^.\n]+)\.", done.stderr)
        return 0, names, {*map(snake_case, left)}
    return (*checked(done, names, script), set())


def report_findings(engine, crate, script):
    """Run a script that prints `function: kind: text` for each thing it finds."""
    runner = [sys.executable, "-B"] if script.suffix == ".py" else ["node"]
    done = subprocess.run(
        [*runner, str(script), str(crate)], capture_output=True, text=True, timeout=900
    )
    status, names = checked(
        done, {snake_case(name) for name, _ in finding_lines(done.stdout)}, script
    )
    return status, names, {snake_case(name) for name in not_looked_at(crate, done.stdout)}


def not_looked_at(crate, output):
    """The functions of the crate that an outside view says it did not look at.

    A report names a function, or a file and with it every function of that file.
    """
    named = set(re.findall(r"(?m)^Not looked at: (.+?) \(", output))
    if not named:
        return set()
    exports = json.loads((crate / "rust-anything.json").read_text(encoding="utf-8"))["exports"]
    return {e["name"] for e in exports if named & {e["name"], e.get("file")}}


def finding_lines(output):
    """The (function, line) of each `label: kind: text` finding of a report."""
    return [(m.group(1), m.group(0)) for m in re.finditer(r"(?m)^([\w.]+): [^:\n]+: .*$", output)]


def checked(done, names, script):
    """Return the status of a check and `names`, if the status and the report agree."""
    if done.returncode not in (0, 1) or bool(names) != (done.returncode == 1):
        raise GapError(
            f"{script.name} did not run: status {done.returncode}, reported {sorted(names)}\n"
            f"{done.stdout[-2000:]}{done.stderr[-2000:]}"
        )
    return done.returncode, names


CHECKS = {
    "near_inputs": Check(generator_findings, dict.fromkeys(UNIT_IDS, "scripts/near_inputs.py")),
    "outside_view": Check(
        report_findings,
        {"python": "scripts/outside_view.py", "typescript": "scripts/outside_view.mjs"},
        outside=True,
    ),
}


def run_check(engine, skill, check, lang, crate):
    """The functions of the crate that `check` reports, and those it did not look at."""
    return check.run(engine, crate, skill / check.scripts[lang])[1:]


def check_rejects(engine, skill, check, case, base, port, edit=()):
    """Whether `check` reports a function of the row of `case` in `port`."""
    lang = case.row.lang

    def inspect(crate):
        return run_check(engine, skill, check, lang, crate)

    found, blind = engine.gate(lang, base, port, inspect, edit=edit)[0]
    if found & set(case.names):
        return True
    if unseen := blind & set(case.names):
        raise GapError(f"{skill / check.scripts[lang]} did not look at {', '.join(sorted(unseen))}")
    return False


def accepted_diffs(unit):
    """The lines of known-diffs.jsonl that the connect scenarios of the unit use."""
    scenarios = read_json(unit / "unit.json", {}).get("scenarios", {}).values()
    lines = [json.dumps(line) for one in scenarios for line in one.get("known_diffs", ())]
    return "".join(f"{line}\n" for line in dict.fromkeys(lines))


def unlike_recording(unit):
    """The functions whose connect scenario expects the gate to fail on behavior."""
    scenarios = read_json(unit / "unit.json", {}).get("scenarios", {}).values()
    uses = [one["uses"] for one in scenarios if "behavior" in one.get("gate_fails", ())]
    return frozenset(snake_case(name) for names in uses for name in names)


def false_alarms(engine, skill, right, recording):
    """One line for each check that reports the right port of a unit or does not look at it."""
    lang = right.unit.parent.name
    port = (right.unit / "port.rs").read_text(encoding="utf-8")

    def inspect(crate):
        if accepted := accepted_diffs(right.unit):  # the port is right only with these
            (crate / "known-diffs.jsonl").write_text(accepted, encoding="utf-8")
        return {
            name: (run_check(engine, skill, check, lang, crate), check.outside)
            for name, check in CHECKS.items()
            if lang in check.scripts
        }

    problems = []
    excluded = right.excluded | unlike_recording(right.unit)
    unit = f"{lang}/{right.unit.name}"
    seen = engine.build(lang, recording.base, port, inspect)
    for name, ((found, blind), outside) in seen.items():
        allowed = excluded | (right.spoken if outside else frozenset())
        if wrong := found - allowed:
            problems.append(f"{unit}: false alarm of {name}: {', '.join(sorted(wrong))}")
        if unseen := blind - allowed:
            problems.append(f"{unit}: {name} did not look at: {', '.join(sorted(unseen))}")
    return problems


def function_names(functions):
    return re.findall(r"(?m)^(?:pub )?fn (\w+)", functions)


def kept_functions(output):
    """Map the port name of each export that `bridge` left in the original to its reason."""
    kept = {}
    for match in re.finditer(r"(?m)^- `(\w+)` stays in [\w/]+: (.*)$", output):
        kept[snake_case(match.group(1))] = match.group(0)[2:]
    return kept


class Engine:
    """Runs the pinned CLI on copies of the units in a scratch folder."""

    def __init__(self, scratch):
        cli = os.environ.get("RUST_ANYTHING", "")
        if not cli or not os.access(cli, os.X_OK):
            raise GapError("set RUST_ANYTHING to the rust-anything 6.5.0 executable")
        version = subprocess.run(
            [cli, "--version"], capture_output=True, text=True, check=True
        ).stdout.strip()
        if version != VERSION:
            raise GapError(f"{cli} is {version!r}, not {VERSION!r}")
        self.cli = cli
        self.scratch = Path(scratch)
        self.cache = Path(tempfile.gettempdir()) / f"rust-repack-gaps-{os.getuid()}"

    @contextlib.contextmanager
    def workspace(self, lang, source, ignore=()):
        """Hold a build slot and copy `source` to its work folder, which is removed at the end.

        The copies get a new mtime: cargo would take an older file at the same path as built.
        """
        with build_slot(self.cache, lang) as slot:
            work = slot / "work"
            if work.exists():
                shutil.rmtree(work)
            try:
                shutil.copytree(
                    source,
                    work,
                    symlinks=True,
                    ignore=shutil.ignore_patterns(*ignore),
                    copy_function=shutil.copy,
                )
                yield work
            finally:
                shutil.rmtree(work, ignore_errors=True)

    def run(self, args, work):
        env = dict(
            os.environ,
            CARGO_TARGET_DIR=str(work.parent / "target"),
            CARGO_INCREMENTAL="0",
            CARGO_PROFILE_DEV_DEBUG="0",
        )
        env["PATH"] = f"{Path(self.cli).parent}{os.pathsep}{env['PATH']}"
        return subprocess.run(
            [self.cli, *args], cwd=work, env=env, capture_output=True, text=True, timeout=900
        )

    def step(self, args, work):
        """Run a command of the CLI that has to succeed and return its output."""
        done = self.run(args, work)
        output = done.stdout + done.stderr
        if done.returncode != 0:
            # A crash of the engine, or a signal, says nothing about the unit.
            crashed = done.returncode < 0 or done.returncode == 101 or "panicked at" in output
            refused = not crashed and re.search(r"(?m)^error:", output)
            if args[0] in ("bridge", "record") and refused:
                raise Rejected(args[0], output)
            raise GapError(f"`{' '.join(args)}` failed in {work}:\n{output}")
        return output

    def record(self, unit, flags, inputs):
        """Copy the original, bridge it and record it. The copy is the base of each port."""
        lang = unit.parent.name
        if lang == "go" and shutil.which("go") is None:
            raise GapError("go is not on PATH; Go rows are not skipped")
        base = Path(tempfile.mkdtemp(prefix=f"{lang}-{unit.name}-", dir=self.scratch))
        unit_id = read_json(unit / "unit.json", {}).get("unit", UNIT_IDS[lang])
        kind = ["--kind", "napi"] if lang == "typescript" else []
        with self.workspace(lang, unit, NOT_ORIGINAL) as work:
            bridged = self.step(
                ["bridge", ".", unit_id, "--end-state", "replace", "-o", "rust/u", *kind], work
            )
            extra = ["--inputs", str(unit / inputs)] if inputs else []
            recorded = self.step(["record", "rust/u", *flags, *extra], work)
            shutil.copytree(work, base, symlinks=True, dirs_exist_ok=True)
        return Recording(base, recorded, kept_functions(bridged))

    def build(self, lang, base, port, inspect):
        """Build `port` in a fresh copy of `base` and return what `inspect` says about it."""
        with self.workspace(lang, base) as work:
            (work / "rust/u/src/port.rs").write_text(port, encoding="utf-8")
            self.step(["refresh", "rust/u"], work)
            self.step(["build", "rust/u"], work)
            return inspect(work / "rust/u")

    def gate(self, lang, base, port, inspect=None, edit=()):
        """Gate `port` in a fresh copy of `base`.

        Returns:
            What `inspect` says about the gated crate, or None without it, and the report.
        """
        with self.workspace(lang, base) as work:
            (work / "rust/u/src/port.rs").write_text(port, encoding="utf-8")
            self.step(["refresh", "rust/u"], work)
            if edit:
                name, old, new = edit
                text = (work / name).read_text(encoding="utf-8")
                if text.count(old) != 1:
                    raise GapError(f"{name} does not hold {old!r} exactly once")
                (work / name).write_text(text.replace(old, new), encoding="utf-8")
            done = self.run(["gate", "rust/u", "--json", "--held-out-seed", HELD_OUT_SEED], work)
            try:
                report = json.loads(done.stdout)
            except json.JSONDecodeError:
                raise GapError(f"gate gave no report:\n{done.stdout}{done.stderr}") from None
            return (inspect(work / "rust/u") if inspect else None), report


def recording_of(case):
    return case.unit, case.record, case.inputs


def closure_holds(engine, root, case, closed, recordings, right_port, wrong_port):
    """Run the method that closes a row on both ports; return why it does not hold, or ""."""
    how = closed["how"]
    run = closed.get("run")
    if not run:
        return f'a {how} needs "run"'
    lang = case.row.lang
    if how == "procedure":
        flags = (*case.record, *run.get("record", []))
        recording = engine.record(case.unit, flags, run.get("inputs", case.inputs))
        _, wrong = engine.gate(lang, recording.base, wrong_port, edit=case.edit)
        if classify_wrong(wrong, case.by, "").observed != "caught":
            return "the procedure does not reject the wrong port"
        if case.no_right:
            return ""
        _, right = engine.gate(lang, recording.base, right_port)
        return "" if passes(right) else "the procedure rejects the right port"

    check = CHECKS.get(run.get("check", ""))
    if check is None or lang not in check.scripts:
        return f'"run" names no check of {lang} in CHECKS'
    skill = root.parents[1]
    base = recordings[recording_of(case)].base
    if not check_rejects(engine, skill, check, case, base, wrong_port, case.edit):
        return "the check does not reject the wrong port"
    if case.no_right or not check_rejects(engine, skill, check, case, base, right_port):
        return ""
    return "the check rejects the right port"


def reaches_gate(case, recording):
    return not set(function_names(case.functions)) & set(recording.kept)


def sweep_key(right):
    return right.unit, record_args(right.unit.parent.name, ""), ""


def sweep(engine, pool, root, ports, futures):
    """Run the checks on `ports`, recorded by `futures`; return the false alarms and errors."""
    alarms, errors = [], []
    checks = []
    for right in ports:
        try:
            recording = futures[sweep_key(right)].result()
        except Rejected as error:
            if error.step not in right.refused:  # a refused unit has no right port
                errors.append(f"{right.unit.parent.name}/{right.unit.name}: error: {error}")
            continue
        except GapError as error:
            errors.append(f"{right.unit.name}: error: {error}")
            continue
        future = pool.submit(false_alarms, engine, root.parents[1], right, recording)
        checks.append((right, future))
    for right, future in checks:
        try:
            alarms += future.result()
        except GapError as error:
            errors.append(f"{right.unit.parent.name}/{right.unit.name}: error: {error}")
    return alarms + errors


def observe(cases, root, ports=()):
    """Gate every case and the right port of its recording, and run the checks on `ports`.

    Returns:
        The observations by row, and one line for each row that could not be observed.
    """
    observed, errors = {}, []
    with tempfile.TemporaryDirectory(prefix="rust-repack-gaps-") as scratch:
        engine = Engine(scratch)
        # More threads than builds: one that waits for a slot of its language does not hold up
        # the rows of another language. The slots bound the builds.
        with ThreadPoolExecutor(4 * MAX_BUILDS) as pool:
            keys = {recording_of(case) for case in cases} | {sweep_key(p) for p in ports}
            futures = {key: pool.submit(engine.record, *key) for key in keys}
            recordings, refused = {}, {}
            for key in {recording_of(case) for case in cases}:
                future = futures[key]
                try:
                    recordings[key] = future.result()
                except GapError as error:
                    refused[key] = error
            rights, wrongs = {}, []
            for case in cases:
                key = recording_of(case)
                accept = Row(case.row.id, case.row.lang, case.row.variant, "accept")
                if key in refused:
                    error = refused[key]
                    if isinstance(error, Rejected):
                        observed[case.row] = classify_refusal(error.step, error.reason, case.by)
                        observed[accept] = Observation(
                            "not-applicable", refusal_reason(error.step)
                        )
                    else:
                        errors.append(f"{case.row.name}: error: {error}")
                    continue
                recording = recordings[key]
                right_port = (case.unit / "port.rs").read_text(encoding="utf-8")
                gated = reaches_gate(case, recording)
                if key not in rights and gated and not case.no_right:
                    rights[key] = pool.submit(
                        engine.gate, case.row.lang, recording.base, right_port
                    )
                if not gated:
                    kept = [recording.kept[n] for n in function_names(case.functions)
                            if n in recording.kept]
                    observed[case.row] = classify_refusal("bridge", " / ".join(kept), case.by)
                    observed[accept] = Observation(
                        "not-applicable", "bridge가 함수를 원본에 남겨 이식이 없다"
                    )
                    continue
                wrong_port = replace_functions(right_port, case.functions)
                future = pool.submit(
                    engine.gate, case.row.lang, recording.base, wrong_port, edit=case.edit
                )
                wrongs.append((case, accept, right_port, wrong_port, future))
            for case, accept, right_port, wrong_port, future in wrongs:
                row = case.row
                recording = recordings[recording_of(case)]
                try:
                    if case.no_right:
                        observed[accept] = Observation("not-applicable", case.no_right)
                    else:
                        observed[accept] = classify_right(rights[recording_of(case)].result()[1])
                    observed[row] = classify_wrong(
                        future.result()[1], case.by, case.told, recording.output
                    )
                    for closed in case.closed:
                        why = closure_holds(
                            engine, root, case, closed, recordings, right_port, wrong_port
                        )
                        if why:
                            errors.append(f"{row.name}: not closed: {why}")
                except GapError as error:
                    kind = "invalid" if isinstance(error, Invalid) else "error"
                    errors.append(f"{row.name}: {kind}: {error}")
            errors += sweep(engine, pool, root, ports, futures)
    return observed, errors


def unclosed(wanted, table, skill):
    """Rows that are missed or a false alarm and are not closed."""
    problems = []
    for line in table:
        row = row_of(line)
        if row not in wanted or line["observed"] not in ("missed", "false-alarm", "invalid"):
            continue
        if line["observed"] == "invalid":
            problems.append(f"{row.name}: invalid: {line['by']}")
            continue
        closed = line.get("closed")
        if not closed:
            problems.append(f"{row.name}: {line['observed']} and not closed")
        elif closed.get("how") not in ("procedure", "check", "limit"):
            problems.append(f"{row.name}: unknown `how` in closed")
        elif not closed.get("why") or not (skill / closed.get("where", "").split("#")[0]).is_file():
            problems.append(f"{row.name}: closed needs `why` and a file of the skill in `where`")
    return problems


def run_methods(row, table):
    """The procedures and checks that close the wrong or the right row of a case."""
    accept = Row(row.id, row.lang, row.variant, "accept")
    return [
        line["closed"]
        for line in table
        if row_of(line) in (row, accept)
        and line.get("closed")
        and line["closed"].get("how") in ("procedure", "check")
    ]


def merged_table(planned, table, observed):
    """The table with the observations written in; `closed` stays as it is."""
    rows = {row_of(line): line for line in table}
    for row, seen in observed.items():
        source = next(
            line
            for line in planned
            if (line["id"], line["lang"], line.get("variant", "")) == (row.id, row.lang, row.variant)
        )
        rows[row] = {
            "id": row.id,
            "lang": row.lang,
            "variant": row.variant,
            "what": source["what"],
            "expect": row.expect,
            "observed": seen.observed,
            "by": seen.by,
            "closed": rows.get(row, {}).get("closed"),
        }
    order = {(line["id"], line["lang"], line.get("variant", "")): n for n, line in enumerate(planned)}
    return sorted(
        rows.values(),
        key=lambda line: (
            order.get((line["id"], line["lang"], line["variant"]), len(order)),
            line["expect"] == "accept",
        ),
    )


def differences(observed, table):
    rows = {row_of(line): line for line in table}
    problems = []
    for row, seen in sorted(observed.items(), key=lambda item: item[0].name):
        expected = rows.get(row, {}).get("observed")
        if expected != seen.observed:
            problems.append(f"{row.name}: table says {expected}, observed {seen.observed}: {seen.by}")
    return problems


def parse(argv):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    for flag in ("--closed", "--update", "--list", "--all"):
        parser.add_argument(flag, action="store_true")
    parser.add_argument("--ids", type=lambda text: set(text.split(",")))
    parser.add_argument("--lang", choices=sorted(UNIT_IDS))
    args = parser.parse_args(argv)
    if args.list and bool(args.all) == bool(args.ids):
        parser.error("--list takes --all or --ids")
    return args


def run(args, root, observer):
    planned = read_json(root / "planned.json", [])
    table_path = root / "table.json"
    table = read_json(table_path, [])
    wanted = [
        row_of(line)
        for line in planned
        if (not args.ids or line["id"] in args.ids) and (not args.lang or line["lang"] == args.lang)
    ]
    unknown = (args.ids or set()) - {line["id"] for line in planned}
    if unknown or not wanted:
        raise GapError(f"planned.json has no line for {sorted(unknown) or 'that selection'}")
    cases = load_cases(root, planned)
    tested, links = set(cases), [row for row in wanted if row.expect == "connect"]
    if links:
        import connect

        tested |= connect.rows(sys.modules[__name__], root)
    if args.list:
        problems = missing_rows(wanted, tested, table)
        return problems, f"GAPS LIST OK: {len(wanted)} planned lines"
    selected = [cases[row] for row in wanted if row in cases]
    for case in selected:
        case.closed = run_methods(case.row, table) if args.closed else []
    ports = []
    if args.closed:
        spoken = None
        if any(line["expect"] == "connect" for line in table):
            import connect

            spoken = connect.spoken_of(sys.modules[__name__], root, table)
        ports = right_ports(root, cases, args.lang, spoken, refusals(cases, table))
    observed, errors = observer(selected, root, ports)
    links = [row for row in links if row in tested]
    if links:
        seen, failed = connect.observe_rows(
            sys.modules[__name__], links, root, table, args.closed
        )
        observed.update(seen)
        errors += failed
    if args.update:
        with locked(root):
            table = merged_table(planned, read_json(table_path, []), observed)
            write_table(table_path, table)
    problems = errors + differences(observed, table) + missing_rows(wanted, tested, table)
    if args.closed:
        expected = {*wanted, *(Row(r.id, r.lang, r.variant, "accept") for r in wanted)}
        problems += unclosed(expected, table, root.parents[1])
    verdict = "GAPS CLOSED" if args.closed else "GAPS TABLE OK"
    return problems, verdict


def main(argv=None, root=HERE, observer=observe):
    args = parse(argv)
    try:
        problems, verdict = run(args, root, observer)
    except GapError as error:
        problems, verdict = [str(error)], ""
    for problem in problems:
        print(problem)
    if problems:
        print(f"GAPS FAILED: {len(problems)}")
        return 1
    print(verdict)
    return 0


if __name__ == "__main__":
    sys.exit(main())
