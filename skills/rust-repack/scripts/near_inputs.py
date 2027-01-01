#!/usr/bin/env python3
"""Print calls close to the recorded ones, for `rust-anything fuzz --generator`.

Usage: near_inputs.py <crate> [--left]. Each call is a recorded one with a single argument changed
within its declared type (`rust-anything explain values`), seeded by RUST_ANYTHING_SEED.
--left prints no calls. It names the arguments that none of them changes, as
`Not varied: <function>.<argument> (<why>)` lines or `Not varied: none`.
"""

import argparse
import contextlib
import dataclasses
import json
import math
import os
import random
import re
import sys
from collections.abc import Iterable, Iterator
from datetime import date, datetime, timedelta
from pathlib import Path

SPACES = "\t\n\v\f\r\x1c\x1d\x1e\x1f\x85\xa0\u1680\u2003\u2028\u2029\u202f\u3000\ufeff\u200b"
# Letters with a special case mapping and digits that are not ASCII. Letters that Unicode added
# lately are left out: the original answers differently from one runtime version to the next.
LETTERS = "ßŉǰΐİıſKςΣ²½Ⅷ٣３ªʰ\u0301"  # noqa: RUF001
NUMBER_TEXTS = (  # noqa: SIM905 - one item per line would bury the rest
    "|0|-0|+1| 1 |1_000|1__0|_1|1_000.5|007|1.|.5|1e3|1E+3|0x10|0b1|1,000|1 000|nan|NaN|inf|"
    "-inf|Infinity|infinity|１２|٣|12px|1.0|-1|1e400"  # noqa: RUF001
).split("|")
SAFE_INTEGER = 2**53
STEPS = (*range(1, 9), 10, 16, 100)
DATES = ("1970-01-01T00:00:00.000Z", "2024-02-29T00:00:00.000Z", "2023-12-31T23:59:59.999Z")
BYTES = (0, 127, 128, 255)
EMPTY = ("", [], {}, None)  # these do not show what they may hold
# The values at the edges of each typed array, as the record codec writes them.
TYPED = {
    f"{name}Array": (low, high, 0, 1)
    for name, low, high in (
        ("Int8", -(2**7), 2**7 - 1),
        ("Uint8Clamped", 0, 2**8 - 1),
        ("Int16", -(2**15), 2**15 - 1),
        ("Uint16", 0, 2**16 - 1),
        ("Int32", -(2**31), 2**31 - 1),
        ("Uint32", 0, 2**32 - 1),
    )
}
TYPED |= {
    name: tuple({"$bigint": str(n)} for n in (low, high, 0, 1))
    for name, low, high in (
        ("BigInt64Array", -(2**63), 2**63 - 1),
        ("BigUint64Array", 0, 2**64 - 1),
    )
}
FLOATS = (0, -1.5, 0.1, 2**24 + 1, *({"$num": n} for n in ("-0", "NaN", "Infinity", "-Infinity")))
TYPED |= {"Float32Array": FLOATS, "Float64Array": FLOATS}
PER_CALL = 250
CALLS_PER_KIND = 6
GO_BOUNDS = {f"int{n}": (-(2 ** (n - 1)), 2 ** (n - 1) - 1) for n in (8, 16, 32)}
GO_BOUNDS |= {f"uint{n}": (0, min(2**n - 1, SAFE_INTEGER)) for n in (8, 16, 32, 64)}
GO_BOUNDS |= {"byte": GO_BOUNDS["uint8"], "rune": GO_BOUNDS["int32"], "uint": GO_BOUNDS["uint64"]}


@dataclasses.dataclass(frozen=True)
class Numbers:
    """The numbers that the declared type of one argument can hold."""

    whole: bool
    as_float: bool
    low: int = -SAFE_INTEGER
    high: int = SAFE_INTEGER

    def encode(self, number: float) -> object:
        """Return `number` as the record codec writes it, or None where the type cannot."""
        if self.whole:
            fits = math.isfinite(number) and number == int(number)
            return int(number) if fits and self.low <= number <= self.high else None
        if not math.isfinite(number):
            name = "NaN" if math.isnan(number) else "Infinity" if number > 0 else "-Infinity"
            return {"$num": name}
        if number == 0 and math.copysign(1, number) < 0:
            return {"$num": "-0"}
        if abs(number) > SAFE_INTEGER:
            return None
        return float(number) if self.as_float else number


@dataclasses.dataclass
class Variations:
    """Values close to one value, built from the literals of the code."""

    numbers: list[float]
    texts: list[str]
    rng: random.Random
    kind: Numbers
    # The values that the declared type writes out, as JSON: they stay as recorded.
    written: frozenset[str] = frozenset()

    def some(self, values: Iterable[object], count: int) -> list[object]:
        values = list(values)
        return values if len(values) <= count else self.rng.sample(values, count)

    def near(self, value: object, depth: int = 0) -> Iterator[object]:
        """Yield wire values close to `value`, of the same shape."""
        if depth > 3 or value is None or self._is_written(value):
            return
        if isinstance(value, bool):
            yield not value
        elif isinstance(value, int | float):
            yield from self._near_number(value)
        elif isinstance(value, str):
            yield from self._near_text(value)
        elif isinstance(value, list):
            yield from self._near_list(value, depth)
        elif isinstance(value, dict):
            yield from self._near_dict(value, depth)

    def _is_written(self, value: object) -> bool:
        return isinstance(value, bool | int | float | str) and json.dumps(value) in self.written

    def _near_number(self, value: float) -> Iterator[object]:
        # NaN has no neighbors, and those of a number past the safe range cannot be written.
        own = [value] if abs(value) <= SAFE_INTEGER else []
        near = []
        for base in [*self.numbers, *own]:
            near += [base, -base, base * 2, *(base + s for s in STEPS), *(base - s for s in STEPS)]
            if self.kind.whole:
                near.append(int(base) // 2)
            else:
                near += [base / 2, base + 0.5, base - 0.5, base * 1.0000001]
        if not self.kind.whole:
            near += [n + 0.5 for n in range(-4, 5)]
        yield from (wire for number in near if (wire := self.kind.encode(number)) is not None)

    def _near_bigint(self, value: int) -> Iterator[object]:
        for base in [value, *(int(n) for n in self.numbers if n == int(n))]:
            steps = (n for s in STEPS for n in (base + s, base - s))
            for near in (base, -base, base * 2, base // 2, *steps):
                yield {"$bigint": str(near)}

    def _near_text(self, value: str) -> Iterator[str]:
        yield from NUMBER_TEXTS
        for char in SPACES + LETTERS:
            yield from (char, char + value, value + char, f"a{char}b", f"a{char}{char}b{char}")
        for text in self.texts:
            yield from (text, value + text + value, text + text, text[1:], text[:-1])
            yield from (text.upper(), f"a{text}b{text}c")
        yield from (value + value, value.swapcase(), value[::-1])

    def _near_list(self, items: list[object], depth: int) -> Iterator[list[object]]:
        if not items:
            return
        yield from (items + items, items[::-1], [items[0]] * 3)
        for index, item in enumerate(items[:4]):
            for other in self.some(self.near(item, depth + 1), 6):
                yield [*items, other]
                yield [*items[:index], other, *items[index:]]
                yield [item, other, item]
        if all(isinstance(item, str) and not self._is_written(item) for item in items):
            first = next((item for item in items if item), "ab")
            yield [first, first + "c", "c" + first, "c" + first + "d", first[:1]]
            yield ["abcdefg"[: 1 + i * 7 % 5] + str(i) for i in range(40)]
            yield [*items, *(f"{first}{i}" for i in range(40))]
        pool = [*items, *self.some(self.near(items[0], depth + 1), 40)]
        yield [self.rng.choice(pool) for _ in range(40)]

    def _near_dict(self, value: dict, depth: int) -> Iterator[object]:
        marker = next(iter(value), "") if len(value) == 1 else ""
        if marker == "$bigint":
            yield from self._near_bigint(int(value[marker]))
        elif marker in ("$bytes", "$buffer"):
            yield from ({marker: items} for items in near_array(value[marker], BYTES))
        elif marker == "$typed":
            kind, items = value[marker]["kind"], value[marker]["values"]
            for other in near_array(items, TYPED.get(kind, ())):
                yield {marker: {"kind": kind, "values": other}}
        elif marker in ("$date", "$datetime"):
            yield from ({marker: text} for text in near_date(value[marker]))
        elif marker == "$path" and isinstance(value[marker], str):
            yield from ({marker: path} for path in near_path(value[marker]))
        elif marker in ("$num", "$float", "$int"):
            decode = int if marker == "$int" else float
            yield from self._near_number(decode(value[marker]))
        elif marker in ("$tuple", "$set", "$object"):
            # One member changes: the length of a tuple is part of its type.
            yield from ({marker: members} for members in self._one_changed(value[marker], depth))
        elif marker in ("$dict", "$map"):
            keys, values = [k for k, _ in value[marker]], [v for _, v in value[marker]]
            for other in self._one_changed(values, depth):
                yield {marker: [list(pair) for pair in zip(keys, other, strict=True)]}
        elif "$object" in value:
            fields = value.get("attrs", {})
            yield from ({**value, "attrs": attrs} for attrs in self._one_changed(fields, depth))
        elif not marker.startswith("$"):
            yield from self._one_changed(value, depth)
            yield dict(reversed(value.items()))

    def _one_changed(self, members: list | dict, depth: int) -> Iterator[list | dict]:
        keys = range(len(members)) if isinstance(members, list) else list(members)
        for key in keys[:8]:
            for other in self.some(self.near(members[key], depth + 1), 8):
                changed = members.copy()
                changed[key] = other
                yield changed


def near_array(items: list[object], edges: tuple) -> Iterator[list[object]]:
    """Yield byte or typed array contents close to `items`; `edges` are values it can hold."""
    yield from ([], items + items, items[::-1])
    for edge in edges:
        yield from ([edge], [*items, edge], [edge, *items[1:]])


def near_date(text: str) -> Iterator[str]:
    """Yield dates close to `text`: a `Date` of JavaScript, a `date` or `datetime` of Python."""
    kind = date if re.fullmatch(r"\d{4}-\d\d-\d\d", text) else datetime
    at = None
    with contextlib.suppress(ValueError):  # "Invalid", or a year that Python does not have
        at = kind.fromisoformat(text)
    script = at is None or text.endswith("Z")
    near = []
    for fixed in map(datetime.fromisoformat, DATES):
        near.append(fixed if script else fixed.replace(tzinfo=getattr(at, "tzinfo", None)))
    if at:
        smallest = timedelta(milliseconds=1) if script else timedelta(microseconds=1)
        for step in (timedelta(days=1), smallest) if kind is datetime else (timedelta(days=1),):
            with contextlib.suppress(OverflowError):  # the first or the last day there is
                near += [at + step, at - step]
    for one in near:
        if script:
            yield one.isoformat(timespec="milliseconds").replace("+00:00", "Z")
        else:
            yield one.isoformat() if kind is datetime else one.isoformat()[:10]


def near_path(path: str) -> Iterator[str]:
    """Yield paths close to `path`. None leads out of its folder: the original may write there."""
    yield from (".", ".a", "a.", "a.tar.gz", "..a", " a", "é.txt")
    yield from (f"{path}/x", f"{path}.b", f"{path} ", f"{path}x")


def literals(files: Iterable[Path]) -> tuple[list[float], list[str]]:
    """Return the numbers and the short string literals written in `files`."""
    numbers, texts = set(), set()
    for file in files:
        source = file.read_text("utf-8", "replace")
        for found in re.finditer(r"(?<![\w.])\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?", source):
            number = float(found[0].replace("_", ""))
            if abs(number) < SAFE_INTEGER:
                numbers.add(int(number) if number.is_integer() else number)
        quoted = r"\"((?:[^\"\\\n]|\\.){1,40})\"|'((?:[^'\\\n]|\\.){1,40})'"
        texts.update(found[1] or found[2] for found in re.finditer(quoted, source))
    return sorted(numbers), sorted(texts)


def holds_float(value: object) -> bool:
    if isinstance(value, dict):
        return "$num" in value or "$float" in value or holds_float([*value.values()])
    return any(map(holds_float, value)) if isinstance(value, list) else isinstance(value, float)


def declared_type(param: dict) -> str:
    return f"{param.get('ts_type', '')} {param.get('native_type', '')}"


def numbers_of(param: dict, recorded: list[object], language: str) -> Numbers:
    """Say which numbers the argument declared by `param` and recorded as `recorded` takes."""
    native = str(param.get("native_type", ""))
    declared = declared_type(param)
    floats = any(map(holds_float, recorded))
    integral = re.search(r"\bu?int(?:8|16|32|64)?\b|\bbigint\b|\brune\b|\bbyte\b", declared)
    whole = bool(integral) or ("number" not in declared and not floats)
    # Python tells 5.0 from 5, so a parameter recorded with floats keeps receiving floats.
    as_float = language == "python" and floats
    return Numbers(whole, as_float, *GO_BOUNDS.get(native.lstrip("[]"), ()))


def written_in(declared: str) -> frozenset[str]:
    """Return the values that a declared type writes out, as JSON: such a value has no others."""
    quoted = re.compile(r"\"([^\"]*)\"|'([^']*)'")
    texts = [json.dumps(found[1] or found[2] or "") for found in quoted.finditer(declared)]
    bare = quoted.sub("", declared)
    return frozenset(texts + re.findall(r"(?<![\w$.])-?\d+(?:\.\d+)?|\btrue\b|\bfalse\b", bare))


def slot_of(case: dict, index: int, name: str) -> tuple[str, int | str] | None:
    """Where a recorded call holds the parameter, if it passes it at all."""
    if name in case.get("kwargs", {}):
        return "kwargs", name
    return ("args", index) if index < len(case["args"]) else None


def call_of(case: dict) -> dict:
    return {key: case[key] for key in ("fn", "args", "kwargs") if key in case}


def calls_for(
    cases: list[dict], index: int, param: dict, language: str, variations: Variations
) -> Iterator[str]:
    """Yield the lines of the calls that change one parameter of a function."""
    passed = [(case, slot) for case in cases if (slot := slot_of(case, index, param.get("name")))]
    recorded = [case[part][key] for case, (part, key) in passed]
    variations.kind = numbers_of(param, recorded, language)
    variations.written = written_in(declared_type(param))
    good = [found for found in passed if "ok" in found[0]] or passed
    shapes = {}
    for case, (part, key) in variations.rng.sample(good, len(good)):
        if case[part][key] not in EMPTY:
            shapes.setdefault(type(case[part][key]).__name__, []).append((case, part, key))
    for group in shapes.values():
        for case, part, key in group[:CALLS_PER_KIND]:
            before = json.dumps(case[part][key])
            for value in variations.some(variations.near(case[part][key]), PER_CALL):
                if json.dumps(value) == before:
                    continue
                changed = case[part].copy()
                changed[key] = value
                yield json.dumps({**call_of(case), part: changed}, ensure_ascii=False)


def why_left(cases: list[dict], index: int, param: dict) -> str:
    """Say why no call changes the parameter."""
    slots = [(case, slot_of(case, index, param.get("name"))) for case in cases]
    recorded = [case[slot[0]][slot[1]] for case, slot in slots if slot]
    if not recorded:
        return "no recorded call passes it"
    held = [value for value in recorded if value not in EMPTY]
    if not held:
        return "every recorded value is empty"
    if all(json.dumps(value) in written_in(declared_type(param)) for value in held):
        return "every recorded value is one that its type writes out"
    kinds = {next(iter(v)) if isinstance(v, dict) else type(v).__name__ for v in held}
    return f"no rule here changes a recorded {', '.join(sorted(kinds))}"


def generate(crate: Path, seed: int) -> tuple[Iterable[str], list[str]]:
    """Read the crate that `bridge` made and `record` filled.

    Returns:
        The JSON lines of the calls, and a line for each argument that none of them changes.
    """
    meta = json.loads((crate / "rust-anything.json").read_text("utf-8"))
    recorded = json.loads((crate / "recorded-from.json").read_text("utf-8"))
    root = (crate / meta["root"]).resolve()
    names = {e["file"] for e in meta["exports"] if e.get("file")} | set(recorded["file_sha256"])
    sources = [*sorted(root / name for name in names), crate / "src" / "port.rs"]
    numbers, texts = literals(file for file in sources if file.is_file())
    rng = random.Random(seed)  # noqa: S311 - a repeatable choice of inputs
    variations = Variations(numbers, texts, rng, Numbers(whole=False, as_float=False))
    by_function = {}
    # Not splitlines(): a recorded string may hold U+2028.
    for line in (crate / "cases.jsonl").read_text("utf-8").split("\n"):
        case = json.loads(line) if line.strip() else {}
        if "fn" in case and "args" in case:
            by_function.setdefault(case["fn"], []).append(case)
    lines, left = {}, []
    for export in meta["exports"]:
        cases = by_function.get(export["name"], [])
        for index, param in enumerate(export["params"]):
            found = dict.fromkeys(calls_for(cases, index, param, meta["language"], variations))
            lines |= found
            if not found:
                name = f"{export['name']}.{param.get('name', index)}"
                left.append(f"Not varied: {name} ({why_left(cases, index, param)})")
    return lines, left


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("crate", type=Path)
    parser.add_argument("--left", action="store_true", help="name the arguments never changed")
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace")
    lines, left = generate(args.crate, int(os.environ.get("RUST_ANYTHING_SEED", "1")))
    if args.left:
        print(*left or ["Not varied: none"], sep="\n")
    elif lines:
        print(*lines, sep="\n")
    else:
        sys.exit("\n".join(["no call to print", *left]))


if __name__ == "__main__":
    main()
