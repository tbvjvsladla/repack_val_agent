#!/usr/bin/env python3
"""Show what ported Python functions do beside their answer, which the gate does not compare.

Usage: python3 -B outside_view.py [--seconds N] <crate>, on a built crate. It repeats every recorded
call on the original and on the port, each in an empty folder of its own, and compares the files and
the errors. It also looks for what no port gives its callers: a change in a module of the
repository, the argument itself as the result, and a function that the original stored somewhere
while its module loaded.

Prints one line per finding, `function: kind: what`, then the module values that each function
reads, what it did not look at and a count. A port keeps the value that it was written with:
whether other code changes one of those is for the reader to find out, and no finding here.
Exit status: 0 nothing found, 1 findings, 2 something could not be looked at. Writes outside the
folder, programs and the network are blocked; an attempt is a finding, as it was not compared.

What it cannot see: the guard is in Python, so what the Rust code of a port does by itself
(`std::fs`, `std::process`, `std::net`) is not blocked, and only the files that it leaves in the
folder of the run are compared. A change that the first call makes in a module that this call
imports goes unnoticed.
"""

import argparse
import importlib.util
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from outside_reads import module_values
from outside_replay import Guard, Replay
from outside_values import Repo, stored_at_load


def records(file: Path) -> list[dict]:
    return [json.loads(line) for line in file.read_text(encoding="utf-8").split("\n") if line]


def work(crate: Path, meta: dict, job: str, name: str) -> dict:
    """Do one job of `main` in this process: a function's calls, or the load of a file."""
    spec = importlib.util.spec_from_file_location("driver", crate / ".rust-anything" / "driver.py")
    driver = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(driver)
    sys.addaudithook(guard := Guard(Path.cwd()))
    driver.pin_clock()
    repo = Repo(crate / meta["root"], crate)
    if job == "calls":
        port = driver.native(str(crate / "python"), meta["crate_name"].replace("-", "_"))
        source = next(export["file"] for export in meta["exports"] if export["name"] == name)
        original = getattr(driver.load(str(repo.root / source)), name)
        cases = [case for case in records(crate / "cases.jsonl") if case.get("fn") == name]
        known = crate / "known-diffs.jsonl"
        accepted = known.is_file() and any(line["fn"] == name for line in records(known))
        replay = Replay(repo, driver, guard, Path.cwd(), accepted=accepted)
        calls, missed = replay.run(original, getattr(port, name), cases)
        why = f"{missed} of {calls} calls end in another way than recorded" if missed else ""
        found = [[name, kind, text] for kind, text in replay.found.items()]
        read, unseen = map(sorted, module_values(repo, original))
        report = {"found": found, "calls": calls, "read": read, "unseen": unseen}
        return report | {"unchecked": why if calls else "no recorded calls"}
    source = (repo.root / name).resolve()
    names = [export["name"] for export in meta["exports"] if export["file"] == name]
    stored = stored_at_load(repo, lambda: driver.load(str(source)), source, names)
    text = "`{}` keeps the original after `enable`"
    found = [[name, "stored", text.format(place)] for name in names for place in stored[name]]
    return {"found": found, "calls": 0, "unchecked": ""}


def start(crate: Path, folder: str, deadline: float, job: tuple[str, str]) -> dict:
    """Run one job in a process of its own, so that it can hang or exit."""
    here = Path(tempfile.mkdtemp(dir=folder))
    for side in ("original", "port"):
        (here / side).mkdir()
    env = os.environ | {"RUST_ANYTHING_MODE": "old"}  # a unit that is on loads its port otherwise
    pinned = crate / "pinned.json"
    if pinned.is_file():
        clock = json.loads(pinned.read_text(encoding="utf-8"))
        env |= {f"RUST_ANYTHING_{key.upper()}": str(value) for key, value in clock.items()}
        env["TZ"] = "UTC"
    recorded = json.loads((crate / "recorded-from.json").read_text(encoding="utf-8"))
    python = shutil.which(recorded.get("runtime", {}).get("program", "")) or sys.executable
    command = [python, "-B", str(Path(__file__).resolve()), str(crate), "--job", *job]
    pipes = {"stdin": subprocess.DEVNULL, "stdout": subprocess.PIPE, "stderr": subprocess.PIPE}
    child = subprocess.Popen(command, cwd=here, env=env, start_new_session=True, **pipes)
    try:
        output, errors = child.communicate(timeout=max(0.1, deadline - time.monotonic()))
        return json.loads(output)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)  # with what it started, which holds the pipes open
        child.communicate()
        why = "not done within the time limit"
    except ValueError:
        lines = errors.decode(errors="replace").strip().split("\n")
        why = lines[-1] or f"ended with status {child.returncode}"
    return {"found": [], "calls": 0, "unchecked": why}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("crate", type=Path)
    parser.add_argument("--seconds", type=float, default=60, help="time limit of the whole run")
    parser.add_argument("--job", nargs=2, help=argparse.SUPPRESS)
    options = parser.parse_args()
    crate = options.crate.resolve()
    try:
        meta = json.loads((crate / "rust-anything.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        parser.error(f"not a crate made by `bridge`: {error}")
    if meta["language"] != "python":
        parser.error(f"{crate} ports {meta['language']} code, and this looks at Python")
    if options.job:
        with os.fdopen(os.dup(1), "w") as report:  # what the original prints goes elsewhere
            os.dup2(2, 1)
            json.dump(work(crate, meta, *options.job), report)
            report.flush()
            os._exit(0)  # a thread of the original could keep the process alive
    names = [export["name"] for export in meta["exports"]]
    jobs = [("code", file) for file in dict.fromkeys(export["file"] for export in meta["exports"])]
    jobs += [("calls", name) for name in names]
    deadline = time.monotonic() + options.seconds
    with tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(8) as pool:
        reports = [*pool.map(lambda job: start(crate, folder, deadline, job), jobs)]
    found = [line for report in reports for line in report["found"]]
    for line in found:
        print(": ".join(line))
    for (_, name), report in zip(jobs, reports, strict=True):
        if report.get("read"):
            print(f"Also read by `{name}`: {', '.join(report['read'])}")
        if report.get("unseen"):
            print(f"Maybe not all that `{name}` reads, because of {', '.join(report['unseen'])}")
    missed = set()
    for (_, name), report in zip(jobs, reports, strict=True):
        if report["unchecked"]:
            missed.add(name)
            print(f"Not looked at: {name} ({report['unchecked']})")
    left = [item["name"] for item in (*meta["classes"], *meta.get("js_only", ()))]
    print(f"Not looked at: classes and what stays in Python ({', '.join(left) or 'none here'});")
    calls = sum(report["calls"] for report in reports)
    seen = f"{len(set(names) - missed)} of {len(names)} functions in {calls} recorded calls"
    print(f"Looked at {seen}: {len(found)} findings")
    return 1 if found else 0 if names and not missed else 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:  # noqa: BLE001 - status 1 says that something was found
        traceback.print_exc()
        sys.exit(2)
