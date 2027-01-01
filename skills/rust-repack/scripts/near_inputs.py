#!/usr/bin/env python3
"""Print calls close to the recorded ones, for `rust-anything fuzz --generator`.

Usage: near_inputs.py <crate> [--left]. Each call is a recorded one with a single argument changed,
seeded by RUST_ANYTHING_SEED. It starts from the calls that returned, or from all where none did.
What an argument may hold is read from all recorded calls, since `record` draws them from the
declared type: see `Places`. The keys of an object or a map and the size of a set or a map stay as
recorded.
--left prints no calls. It measures those of this seed and names each place where they hold only
the values of the calls it starts from, as `Not varied: <function>.<argument><place>
(recorded: <values>)` lines or `Not varied: none`.
"""

import argparse
import contextlib
import dataclasses
import itertools
import json
import math
import os
import random
import re
import sys
from collections import Counter
from collections.abc import Callable, Iterable, Iterator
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
NUMBERS = ("$num", "$float", "$int")
HOLDERS = ("$tuple", "$set", "$object", "$dict", "$map")
WITHOUT_NEAR = ("$undefined", "$utf16", "$codepoints")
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
BASES_PER_PLACE = 6
BASES = 24
FIELDS = 24
# A type that lists its values shows as up to MANY values that come AGAIN times each. Where the
# type is open, `record` of 6.5.0 draws at least 10 numbers or texts. Go has no types that list.
MANY = 9
AGAIN = 3
WITH_LISTING_TYPES = ("ts", "python")
# `record` of 6.5.0 gives these to each argument that is no plain scalar or list, whatever its
# type. It gives nothing else to one whose type it does not know, as a `set` or a TypedDict.
STRAYS = ("null", "0", '"x"', "true", "[]", "{}", '["a", 1]', '{"a": "b"}', '{"a": {"b": "c"}}')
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


def kind_of(value: object) -> str:
    """Return the kind of a wire value without members: "blank" if empty, "" if it has members."""
    for kind, types in (("flag", bool), ("number", int | float), ("text", str)):
        if isinstance(value, types):
            return kind
    marker = next(iter(value)) if isinstance(value, dict) and len(value) == 1 else ""
    if not value or marker in WITHOUT_NEAR:
        return "blank"
    if marker in NUMBERS:
        return "number"
    return marker if marker.startswith("$") and marker not in HOLDERS else ""


def open_up(value: list | dict) -> tuple[list | dict, Callable[[list | dict], object]]:
    """Return the members of a wire value, and what puts changed members in their place."""
    marker = next(iter(value)) if isinstance(value, dict) else ""
    if "$object" in value and "attrs" in value:
        return value["attrs"], lambda members: {**value, "attrs": members}
    if marker in ("$dict", "$map"):
        keys = [key for key, _ in value[marker]]
        return [held for _, held in value[marker]], lambda members: {
            marker: [list(pair) for pair in zip(keys, members, strict=True)]
        }
    if marker in HOLDERS:
        return value[marker], lambda members: {marker: members}
    return value, lambda members: members


class Places:
    """The values of one argument by place: `.mode` of an object, `[]` of a list.

    `[0]` is the first item where all lists have one length, as the lists of a tuple type do.
    """

    def __init__(self, values: list[object], language: str, fixed: set[str] | None = None) -> None:
        self.lists = language in WITH_LISTING_TYPES
        self.fixed = set() if fixed is None else fixed
        self.learning = fixed is None
        self.found: dict[tuple[str, str], list[str]] = {}
        self._add("", values)

    def _add(self, place: str, values: list[object]) -> None:
        lengths = [len(value) for value in values if isinstance(value, list) and value]
        if lengths:
            self.found[f"{place}.length", "length"] = [str(length) for length in lengths]
            if self.learning and len(lengths) >= AGAIN and len({*lengths}) == 1:
                self.fixed.add(place)
        inside = {}
        for value in values:
            if kind := kind_of(value):
                self.found.setdefault((place, kind), []).append(json.dumps(value))
                continue
            members = open_up(value)[0]
            for key, where in self.inside(value, place):
                inside.setdefault(where, []).append(members[key])
        for where, held in inside.items():
            self._add(where, held)

    def inside(self, value: list | dict, place: str) -> list[tuple[int | str, str]]:
        """Return the key and the place of each member of the value at a place."""
        members = open_up(value)[0]
        if isinstance(members, dict):
            return [(key, f"{place}{spelled(key)}") for key in members]
        each = place in self.fixed or "$tuple" in value
        return [(i, f"{place}[{i}]" if each else f"{place}[]") for i in range(len(members))]

    def listed(self, place: str, kind: str) -> list[object]:
        """Return the values that the type lists at a place, or nothing where it is open."""
        texts = self.found.get((place, kind), [])
        known = dict.fromkeys(texts)
        few = len(known) <= MANY and len(texts) >= AGAIN * len(known)
        return [json.loads(text) for text in known] if self.lists and few else []


def spelled(key: str) -> str:
    return f".{key}" if key.isidentifier() else f"[{json.dumps(key, ensure_ascii=False)}]"


def of_the_type(values: list[object]) -> list[bool]:
    """Tell the values of the declared type from the strays. All are, if they have one kind."""
    texts = [json.dumps(value) for value in values]
    own = {kind_of(v) for v, text in zip(values, texts, strict=True) if text not in STRAYS}
    own &= {"flag", "number", "text"}
    alone = len({kind_of(value) for value in values}) == 1
    return [
        alone or text not in STRAYS or kind_of(value) in own
        for value, text in zip(values, texts, strict=True)
    ]


def left_at(recorded: Places, printed: Places) -> list[str]:
    """Say for each place where only recorded values were printed what those are."""
    same = {}
    for (place, kind), texts in recorded.found.items():
        others = (at for at, other in recorded.found if other != "blank" and at.startswith(place))
        if kind == "flag" and len({*texts}) == 2:
            continue
        if kind == "blank" and any(at[len(place) :][:1] in ("", ".", "[") for at in others):
            continue
        if {*printed.found.get((place, kind), ())} <= {*texts}:
            same.setdefault(place, {}).update(dict.fromkeys(texts))
    return [f"{place} (recorded: {shortened(same[place])})" for place in sorted(same)]


def shortened(texts: Iterable[str]) -> str:
    each = [text if len(text) <= 40 else f"{text[:39]}…" for text in dict.fromkeys(texts)]
    return ", ".join(each[:4] + ["…"] * (len(each) > 4))


@dataclasses.dataclass
class Variations:
    """Values close to one value, built from the literals of the code."""

    numbers: list[float]
    texts: list[str]
    rng: random.Random
    takes: Numbers
    places: Places

    def some(self, values: Iterable[object], count: int) -> list[object]:
        values = list(values)
        return values if len(values) <= count else self.rng.sample(values, count)

    def near(self, value: object, place: str = "") -> Iterator[object]:
        """Yield wire values close to the one at a place, of the same shape."""
        kind = kind_of(value)
        if kind in ("flag", "number", "text") and (listed := self.places.listed(place, kind)):
            yield from listed
        elif kind == "flag":
            yield not value
        elif kind == "number":
            marker = next(iter(value)) if isinstance(value, dict) else ""
            decode = int if marker == "$int" else float
            yield from self._near_number(decode(value[marker]) if marker else value)
        elif kind == "text":
            yield from self._near_text(value)
        elif kind.startswith("$"):
            yield from self._near_marked(kind, value)
        elif kind == "blank":
            return
        elif isinstance(value, list) and place not in self.places.fixed:
            yield from self._near_list(value, place)
        else:
            yield from self._one_changed(value, place)

    def _near_number(self, value: float) -> Iterator[object]:
        # NaN has no neighbors, and those of a number past the safe range cannot be written.
        own = [value] if abs(value) <= SAFE_INTEGER else []
        near = []
        for base in [*self.numbers, *own]:
            near += [base, -base, base * 2, *(base + s for s in STEPS), *(base - s for s in STEPS)]
            if self.takes.whole:
                near.append(int(base) // 2)
            else:
                near += [base / 2, base + 0.5, base - 0.5, base * 1.0000001]
        if not self.takes.whole:
            near += [n + 0.5 for n in range(-4, 5)]
        yield from (wire for number in near if (wire := self.takes.encode(number)) is not None)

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

    def _near_list(self, items: list[object], place: str) -> Iterator[list[object]]:
        inside = f"{place}[]"
        yield from (items + items, items[::-1], [items[0]] * 3)
        for index, item in enumerate(items[:4]):
            for other in self.some(self.near(item, inside), 6):
                yield [*items, other]
                yield [*items[:index], other, *items[index:]]
                yield [item, other, item]
        open_texts = not self.places.listed(inside, "text")
        if open_texts and all(isinstance(item, str) for item in items):
            first = next((item for item in items if item), "ab")
            yield [first, first + "c", "c" + first, "c" + first + "d", first[:1]]
            yield ["abcdefg"[: 1 + i * 7 % 5] + str(i) for i in range(40)]
            yield [*items, *(f"{first}{i}" for i in range(40))]
        pool = [*items, *self.some(self.near(items[0], inside), 40)]
        yield [self.rng.choice(pool) for _ in range(40)]

    def _near_marked(self, marker: str, value: dict) -> Iterator[dict]:
        held = value[marker]
        if marker == "$bigint":
            yield from self._near_bigint(int(held))
        elif marker in ("$bytes", "$buffer"):
            yield from ({marker: items} for items in near_array(held, BYTES))
        elif marker == "$typed":
            for other in near_array(held["values"], TYPED.get(held["kind"], ())):
                yield {marker: {"kind": held["kind"], "values": other}}
        elif marker in ("$date", "$datetime"):
            yield from ({marker: text} for text in near_date(held))
        elif marker == "$path" and isinstance(held, str):
            yield from ({marker: path} for path in near_path(held))

    def _one_changed(self, value: list | dict, place: str) -> Iterator[object]:
        members, rebuild = open_up(value)
        for key, where in self.some(self.places.inside(value, place), FIELDS):
            for other in self.some(self.near(members[key], where), 8):
                changed = members.copy()
                changed[key] = other
                yield rebuild(changed)
        if members is value and isinstance(value, dict):
            yield dict(reversed(value.items()))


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
    if path:  # "/x" is not close to ""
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


def numbers_of(param: dict, recorded: list[object], language: str) -> Numbers:
    """Say which numbers the argument declared by `param` and recorded as `recorded` takes."""
    native = str(param.get("native_type", ""))
    declared = f"{param.get('ts_type', '')} {native}"
    floats = any(map(holds_float, recorded))
    integral = re.search(r"\bu?int(?:8|16|32|64)?\b|\bbigint\b|\brune\b|\bbyte\b", declared)
    whole = bool(integral) or ("number" not in declared and not floats)
    # Python tells 5.0 from 5, so a parameter recorded with floats keeps receiving floats.
    as_float = language == "python" and floats
    return Numbers(whole, as_float, *GO_BOUNDS.get(native.lstrip("[]"), ()))


def slot_of(case: dict, index: int, name: str) -> tuple[str, int | str] | None:
    """Where a recorded call holds the parameter, if it passes it at all."""
    if name in case.get("kwargs", {}):
        return "kwargs", name
    return ("args", index) if index < len(case["args"]) else None


def call_of(case: dict) -> dict:
    return {key: case[key] for key in ("fn", "args", "kwargs") if key in case}


def vary(
    cases: list[dict], index: int, param: dict, language: str, variations: Variations
) -> tuple[list[str], list[str]]:
    """Return the lines of the calls that change one parameter of a function, and what is left."""
    passed = [
        (case, slot, case[slot[0]][slot[1]])
        for case in cases
        if (slot := slot_of(case, index, param.get("name")))
    ]
    if not passed:
        return [], [" (no recorded call passes it)"]
    typed = [*itertools.compress(passed, of_the_type([value for *_, value in passed]))]
    if not typed:
        return [], [f" (recorded: {shortened(json.dumps(value) for *_, value in passed)})"]
    recorded = [value for *_, value in typed]
    places = Places(recorded, language)
    variations.takes, variations.places = numbers_of(param, recorded, language), places
    good = [found for found in typed if "ok" in found[0]] or typed
    lines, printed, bases, used = [], [], 0, Counter()
    for case, (part, key), base in variations.rng.sample(good, len(good)):
        held = Places([base], language, places.fixed).found.keys()
        if bases == BASES or all(used[spot] >= BASES_PER_PLACE for spot in held):
            continue
        bases += 1
        used.update(held)
        for value in variations.some(variations.near(base), PER_CALL):
            if json.dumps(value) != json.dumps(base):
                changed = case[part].copy()
                changed[key] = value
                printed.append(value)
                lines.append(json.dumps({**call_of(case), part: changed}, ensure_ascii=False))
    good = [value for *_, value in good]
    return lines, left_at(*(Places(some, language, places.fixed) for some in (good, printed)))


def generate(crate: Path, seed: int) -> tuple[Iterable[str], list[str]]:
    """Read the crate that `bridge` made and `record` filled.

    Returns:
        The JSON lines of the calls, and a line for each place that none of them changes.
    """
    meta = json.loads((crate / "rust-anything.json").read_text("utf-8"))
    recorded = json.loads((crate / "recorded-from.json").read_text("utf-8"))
    root = (crate / meta["root"]).resolve()
    names = {e["file"] for e in meta["exports"] if e.get("file")} | set(recorded["file_sha256"])
    sources = [*sorted(root / name for name in names), crate / "src" / "port.rs"]
    numbers, texts = literals(file for file in sources if file.is_file())
    rng = random.Random(seed)  # noqa: S311 - a repeatable choice of inputs
    anything, nowhere = Numbers(whole=False, as_float=False), Places([], "")
    variations = Variations(numbers, texts, rng, anything, nowhere)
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
            found, same = vary(cases, index, param, meta["language"], variations)
            lines |= dict.fromkeys(found)
            name = f"{export['name']}.{param.get('name', index)}"
            left += [f"Not varied: {name}{place}" for place in same]
    return lines, left


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("crate", type=Path)
    parser.add_argument("--left", action="store_true", help="name the places never changed")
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
