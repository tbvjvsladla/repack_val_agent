"""Records and gates real CPython functions with hand written ports; see README.md.

A right port must pass, the three of heapq must be refused, and ports changed in one place are counted.
"""

import argparse
import json
import shutil
import subprocess
import sys
import sysconfig
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
VERSION = (3, 12, 3)
REFUSED = {"heapify", "heappop", "heappush"}
GATE_SECONDS = 180


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("engine", type=Path)
    parser.add_argument("work", type=Path, help="a folder that does not exist yet")
    parser.add_argument("--changes", type=int, default=40, help="changed ports per function, 0 for none")
    parser.add_argument("--lib", type=Path, help="the Lib folder of CPython 3.12.3")
    args = parser.parse_args()
    if args.lib is None:
        if sys.version_info[:3] != VERSION:
            parser.error("python3 is not 3.12.3; give its Lib folder with --lib")
        args.lib = Path(sysconfig.get_path("stdlib"))
    return args


def copy_sources(lib: Path, source: Path) -> None:
    """Copies the files the units name from the standard library."""
    for unit in HERE.glob("units/*/unit.json"):
        for name in json.loads(unit.read_text(encoding="utf-8"))["source"]["files"]:
            (source / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(lib / name, source / name)


def cli(engine: Path, *args: str, timeout: float | None = None) -> int:
    command = ["node", str(engine / "src" / "cli.ts"), *args]
    return subprocess.run(command, capture_output=True, check=False, timeout=timeout).returncode


def failed_checks(unit: Path) -> list[str]:
    report = json.loads((unit / "gate.json").read_text(encoding="utf-8"))
    return [check["name"] for check in report["checks"] if check["outcome"] == "fail"]


def judge_right(engine: Path, work: Path, name: str) -> bool:
    unit = work / "units" / name
    shutil.copytree(HERE / "units" / name, unit)
    record = cli(engine, "record", str(unit), "--seed", "1", "--inputs", str(unit / "inputs.jsonl"))
    gate = cli(engine, "gate", str(unit), "--seed", "1")
    expected = (gate != 0) == (name in REFUSED)
    why = ",".join(failed_checks(unit)) if (unit / "gate.json").exists() else "no report"
    print("ok " if expected else "BAD", f"{name:18} record={record} gate={gate}", why, flush=True)
    return expected


def judge_changed(engine: Path, work: Path, name: str, index: int, change: dict) -> tuple[str, dict, str]:
    """Returns what became of one changed port."""
    root = work / "changed" / f"{name}-{index}"
    unit = root / "units" / name
    shutil.copytree(work / "units" / name, unit)
    (root / "source").symlink_to(work / "source")
    (unit / "gate.json").unlink()
    (unit / "src" / "port.ts").write_text(change["text"], encoding="utf-8")
    try:
        gate = cli(engine, "gate", str(unit), "--seed", "1", timeout=GATE_SECONDS)
    except subprocess.TimeoutExpired:
        # A changed loop that eats memory crashes call after call; it did not pass.
        return name, change, "unfinished"
    if not (unit / "gate.json").exists():
        sys.exit(f"{unit}: the gate did not run (exit {gate})")
    if gate != 0:
        # A port can only change the verdict of these; anything else says that the tool itself is wrong.
        if not set(failed_checks(unit)) & {"replay", "fresh", "source", "types"}:
            sys.exit(f"{unit}: refused for another reason than the port: {failed_checks(unit)}")
        return name, change, "caught"
    right = HERE / "units" / name
    command = ["node", str(HERE / "differ.mts"), str(right / "unit.json"), str(right / "src" / "port.ts")]
    searched = subprocess.run([*command, str(unit / "src" / "port.ts")], capture_output=True, text=True, check=False)
    if searched.returncode != 0:
        return name, change, f"other result: {searched.stderr[-200:]}"
    found = json.loads(searched.stdout)
    return name, change, "same on search" if found is None else f"other result: {found}"


def main() -> int:
    args = parse_arguments()
    engine, work = args.engine.resolve(), args.work.resolve()
    (work / "units").mkdir(parents=True)
    copy_sources(args.lib, work / "source")
    names = sorted(unit.name for unit in (HERE / "units").iterdir())
    with ThreadPoolExecutor() as pool:
        wrong = sum(not expected for expected in pool.map(lambda name: judge_right(engine, work, name), names))
        jobs = []
        for name in names:
            if name in REFUSED or args.changes == 0:
                continue
            port = HERE / "units" / name / "src" / "port.ts"
            command = ["node", str(HERE / "mutate.mts"), str(engine), str(port), str(args.changes)]
            made = subprocess.run(command, capture_output=True, text=True, check=True)
            jobs += [(name, index, change) for index, change in enumerate(json.loads(made.stdout))]
        results = list(pool.map(lambda job: judge_changed(engine, work, *job), jobs))
    for name in sorted({result[0] for result in results}):
        mine = [result for result in results if result[0] == name]
        counts = {kind: sum(result[2].startswith(kind) for result in mine) for kind in ("caught", "unfinished", "other result", "same on search")}
        print(f"{name:18} changed {len(mine)}", " ".join(f"{kind}: {count}," for kind, count in counts.items()))
        for _, change, outcome in mine:
            if outcome.startswith("other result"):
                print(f"    line {change['line']}: {change['before']!r} -> {change['after']!r} {outcome[14:]!r}")
    total = sum(result[2].startswith("other result") for result in results)
    print(f"wrong ports that passed: {total} of {len(results)}; right ports not as expected: {wrong}")
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main())
