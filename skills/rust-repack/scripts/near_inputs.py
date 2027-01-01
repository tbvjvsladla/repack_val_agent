#!/usr/bin/env python3
"""Print calls close to the recorded ones, for `rust-anything fuzz --generator`.

Usage: near_inputs.py <crate> [--left] [--open <place>... | --open @<file with a place per line>]

Each call is a recorded one with a single place in a single argument changed: the argument, a field
of it, an item, a length. It starts from the calls that returned, or from all where none did, and
RUST_ANYTHING_SEED seeds the choice.
A place gets new values only if they belong to the declared type. This script sees that type as
`bridge` wrote it down, so it opens an argument by itself only if words like `number`, `string[]` or
`{ a: number }` are all there is. A name, a literal or a tuple can forbid a value: those places keep
the recorded values until --open names them, with all that is below them. The keys of an object or a
map stay as recorded, and a set or a map never grows.
--left prints no calls. It measures those of this seed and names each place where they hold only
recorded values, as `Not varied: <function>.<argument><place> (recorded: <values>)` lines or
`Not varied: none`. A boolean recorded both ways is not named: it has no other value. Nor is a
place that only the calls that threw hold.
"""

import argparse
import contextlib
import dataclasses
import functools
import itertools
import json
import math
import operator
import os
import random
import re
import sys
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
PER_ARGUMENT = 1500
STARTS = 6
MOST_STARTS = 24
# What these words make up takes any value. A `dict` or a `Set` without `<...>` is not among them:
# that is how `bridge` writes `dict[Literal["a"], int]`, too.
TAKES_ANY = re.compile(
    r"[\w$]+\??\s*:|(?<=[\w)>}\]])\[\]|[\s{}<>()|,;]|\b(?:number|int|float|string|boolean|bigint"
    r"|null|undefined|unknown|any|object|readonly|Date|Buffer"
    r"|(?:Big)?(?:Int|Uint|Float)\d+(?:Clamped)?Array"
    r"|pybytes|pypath|datetime\.date(?:time)?)\b|\b(?:Array|ReadonlyArray|Record|Map|Set)(?=<)"
)
# The values that a type can list one by one. No type does so for a date, a path or bytes.
SCALARS = ("flag", "number", "text", "$bigint")
LITERALS = 100
# `record` of 6.5.0 gives these to each argument that is no plain scalar or list, whatever its
# type. It gives nothing else to one whose type it does not know, as a `set` or a TypedDict.
STRAYS = ("null", "0", '"x"', "true", "[]", "{}", '["a", 1]', '{"a": "b"}', '{"a": {"b": "c"}}')
# The keys that it gives to a map and that no object type has.
MAP_KEYS = {"ünï", "10", "2", "a.b", "😀"}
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
    if marker == "$set":  # a changed item can equal another one
        return value[marker], lambda members: {
            marker: [*{json.dumps(member): member for member in members}.values()]
        }
    if marker in HOLDERS:
        return value[marker], lambda members: {marker: members}
    return value, lambda members: members


@dataclasses.dataclass(frozen=True)
class Spot:
    """A value inside of an argument. `put` returns the argument with another one in its place."""

    place: str
    kind: str
    value: object
    put: Callable[[object], object]


class Places:
    """The recorded values of one argument by place: `.mode` of an object, `[]` of a list.

    `[0]` is the first item where all lists have one length, as those of most tuple types do. The
    values of a map are `[]`, too.

    Attributes:
        name: What the places start with: `<function>.<argument>`.
        wide: Whether the declared type shows that each place takes any value.
        wide_lists: Whether it shows that each list takes any length.
        opened: The places that --open names.
    """

    def __init__(
        self,
        values: list[object],
        name: str,
        wide: bool,
        wide_lists: bool,
        opened: Iterable[str] = (),
        learned: tuple[set[str], set[str]] | None = None,
    ) -> None:
        self.name, self.wide, self.wide_lists = name, wide, wide_lists
        self.opened = tuple(opened)
        self.learning = learned is None
        self.by_index, self.maps = learned or (set(), set())
        self.found: dict[tuple[str, str], list[str]] = {}
        todo = {"": values}
        while todo:
            place, held = todo.popitem()
            for where, member in self._add(place, held):
                todo.setdefault(where, []).append(member)

    def again(self, values: list[object]) -> "Places":
        """Sort other values of the argument by the same places."""
        learned = self.by_index, self.maps
        return Places(values, self.name, self.wide, self.wide_lists, self.opened, learned)

    def _add(self, place: str, values: list[object]) -> Iterator[tuple[str, object]]:
        lengths = [str(len(items)) for value in values if (items := items_of(value))]
        if lengths:
            self.found[f"{place}.length", "length"] = lengths
            if self.learning and len({*lengths}) == 1:
                self.by_index.add(place)
        if self.learning and any(
            isinstance(value, dict) and MAP_KEYS & {*value} for value in values
        ):
            self.maps.add(place)
        for value in values:
            if kind := kind_of(value):
                self.found.setdefault((place, kind), []).append(json.dumps(value))
            else:
                members = open_up(value)[0]
                yield from ((where, members[key]) for key, where in self.inside(value, place))

    def inside(self, value: list | dict, place: str) -> list[tuple[int | str, str]]:
        """Return the key and the place of each member of the value at a place."""
        members = open_up(value)[0]
        if isinstance(members, dict):
            one = place in self.maps
            return [(key, f"{place}[]" if one else f"{place}{spelled(key)}") for key in members]
        each = place in self.by_index
        return [(i, f"{place}[{i}]" if each else f"{place}[]") for i in range(len(members))]

    def takes_new(self, place: str, kind: str) -> bool:
        """Whether a value that was not recorded for a place belongs to its type."""
        return self.wide or kind not in SCALARS or is_below(self.name + place, self.opened)

    def takes_length(self, place: str, value: list | dict) -> bool:
        """Whether the list at a place can be longer. A tuple can only if --open says so."""
        wide = self.wide_lists and isinstance(value, list)
        return wide or is_below(f"{self.name}{place}.length", self.opened)

    def others(self, place: str, kind: str) -> list[object]:
        """Return the recorded values for a place that takes no new one.

        None for a place inside of the argument: there, a value can depend on the others.
        """
        texts = [] if place else dict.fromkeys(self.found.get((place, kind), ()))
        return [json.loads(text) for text in texts]

    def spots(self, value: object, place: str = "") -> Iterator[Spot]:
        """Yield the value itself and all that it holds."""
        todo = [Spot(place, kind_of(value), value, lambda new: new)]
        while todo:
            spot = todo.pop()
            yield spot
            if not spot.kind:
                members, rebuild = open_up(spot.value)
                for key, where in self.inside(spot.value, spot.place):
                    put = functools.partial(put_member, members, key, rebuild, spot.put)
                    todo.append(Spot(where, kind_of(members[key]), members[key], put))


def items_of(value: object) -> list[object]:
    """Return the items of a list or a tuple, and nothing for another value."""
    if isinstance(value, dict):
        value = value.get("$tuple")
    return value if isinstance(value, list) else []


def is_below(place: str, opened: Iterable[str]) -> bool:
    """Whether a place is one of `opened` or inside of one."""
    return any(place == one or place.startswith((f"{one}.", f"{one}[")) for one in opened)


def put_member(
    members: list | dict,
    key: int | str,
    rebuild: Callable[[list | dict], object],
    put: Callable[[object], object],
    new: object,
) -> object:
    changed = members.copy()
    changed[key] = new
    return put(rebuild(changed))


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


def left_at(started: Places, printed: Places, recorded: Places) -> list[str]:
    """Say for each place of `started` where only recorded values were printed what those are."""
    same = {}
    for place, kind in started.found:
        texts = recorded.found[place, kind]
        others = (at for at, other in started.found if other != "blank" and at.startswith(place))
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
    param: dict
    language: str
    places: Places

    def some(self, values: Iterable[object], count: int) -> list[object]:
        values = list(values)
        return values if len(values) <= count else self.rng.sample(values, count)

    def near(self, spot: Spot) -> Iterator[object]:
        """Yield values for a spot, close to the one that it holds."""
        kind, value = spot.kind, spot.value
        if not self.places.takes_new(spot.place, kind):
            yield from self.places.others(spot.place, kind)
        elif kind == "flag":
            yield not value
        elif kind == "number":
            marker = next(iter(value)) if isinstance(value, dict) else ""
            decode = int if marker == "$int" else float
            held = decode(value[marker]) if marker else value
            recorded = self.places.found.get((spot.place, kind), [])
            yield from self._near_number(held, numbers_of(self.param, recorded, self.language))
        elif kind == "text":
            yield from self._near_text(value)
        elif kind.startswith("$"):
            yield from self._near_marked(kind, value)
        elif (items := items_of(value)) and self.places.takes_length(spot.place, value):
            yield from map(open_up(value)[1], self._near_list(items, f"{spot.place}[]"))

    def _near_number(self, value: float, takes: Numbers) -> Iterator[object]:
        # NaN has no neighbors, and those of a number past the safe range cannot be written.
        own = [value] if abs(value) <= SAFE_INTEGER else []
        near = []
        for base in [*self.some(self.numbers, LITERALS), *own]:
            near += [base, -base, base * 2, *(base + s for s in STEPS), *(base - s for s in STEPS)]
            if takes.whole:
                near.append(int(base) // 2)
            else:
                near += [base / 2, base + 0.5, base - 0.5, base * 1.0000001]
        if not takes.whole:
            near += [n + 0.5 for n in range(-4, 5)]
        yield from (wire for number in near if (wire := takes.encode(number)) is not None)

    def _near_bigint(self, value: int) -> Iterator[object]:
        literals = self.some((int(n) for n in self.numbers if n == int(n)), LITERALS)
        for base in [value, *literals]:
            steps = (n for s in STEPS for n in (base + s, base - s))
            for near in (base, -base, base * 2, base // 2, *steps):
                yield {"$bigint": str(near)}

    def _near_text(self, value: str) -> Iterator[str]:
        yield from NUMBER_TEXTS
        for char in SPACES + LETTERS:
            yield from (char, char + value, value + char, f"a{char}b", f"a{char}{char}b{char}")
        for text in self.some(self.texts, LITERALS):
            yield from (text, value + text + value, text + text, text[1:], text[:-1])
            yield from (text.upper(), f"a{text}b{text}c")
        yield from (value + value, value.swapcase(), value[::-1])

    def _near_list(self, items: list[object], place: str) -> Iterator[list[object]]:
        yield from (items + items, items[::-1], [items[0]] * 3)
        for index, item in enumerate(items[:4]):
            for other in self.some(self._near_item(item, place), 6):
                yield [*items, other]
                yield [*items[:index], other, *items[index:]]
                yield [item, other, item]
        if all(isinstance(item, str) for item in items) and self.places.takes_new(place, "text"):
            first = next((item for item in items if item), "ab")
            yield [first, first + "c", "c" + first, "c" + first + "d", first[:1]]
            yield ["abcdefg"[: 1 + i * 7 % 5] + str(i) for i in range(40)]
            yield [*items, *(f"{first}{i}" for i in range(40))]
        pool = [*items, *self.some(self._near_item(items[0], place), 40)]
        yield [self.rng.choice(pool) for _ in range(40)]

    def _near_item(self, item: object, place: str) -> Iterator[object]:
        """Yield the item with one value in it changed, but none of its lists made longer."""
        for spot in self.places.spots(item, place):
            if spot.kind:
                yield from map(spot.put, self.some(self.near(spot), 8))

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


def unescaped(text: str) -> str:
    """Return what a string literal stands for; escapes that are not in each language stay."""
    found = r"\\(?:u\{([\da-fA-F]{1,6})\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|([nrt\\\"']))"
    plain = re.sub(
        found,
        lambda m: (
            {"n": "\n", "r": "\r", "t": "\t"}.get(m[4], m[4])
            or chr(min(int(m[1] or m[2] or m[3], 16), sys.maxunicode))
        ),
        text,
    )
    # Joins the two halves of a character and drops a half that stands alone.
    return plain.encode("utf-16", "surrogatepass").decode("utf-16", "ignore")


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
        texts.update(unescaped(found[1] or found[2]) for found in re.finditer(quoted, source))
    return sorted(numbers), sorted(texts)


def takes_any(param: dict) -> bool:
    """Whether the declared type holds all values of its kinds: no literal, tuple or name."""
    return not TAKES_ANY.sub("", param.get("ts_type") or "?")


def widths(param: dict, language: str) -> tuple[bool, bool]:
    """Say whether the type of a parameter takes any value, and any length of a list.

    No type of Go lists its values, and only that of a whole parameter can fix a length.
    """
    if language == "go":
        return True, not re.match(r"\[\d", str(param.get("native_type", "")))
    return takes_any(param), takes_any(param)


def numbers_of(param: dict, recorded: list[str], language: str) -> Numbers:
    """Say which numbers a place takes, by the type of its argument and the JSON recorded there."""
    native = str(param.get("native_type", ""))
    declared = f"{param.get('ts_type', '')} {native}"
    floats = not all(re.fullmatch(r'-?\d+|\{"\$int".*', text) for text in recorded)
    integral = re.search(r"\bu?int(?:8|16|32|64)?\b|\bbigint\b|\brune\b|\bbyte\b", declared)
    if bool(integral) == ("number" in declared):  # a name, or fields of both types
        whole = language != "ts" and not floats
    else:
        whole = bool(integral)
    # Python tells 5.0 from 5, so a place recorded with floats keeps receiving floats.
    as_float = language == "python" and floats
    return Numbers(whole, as_float, *GO_BOUNDS.get(native.lstrip("[]"), ()))


def passed_to(cases: list[dict], index: int, name: str) -> list[tuple[dict, str, int | str]]:
    """Return the calls that pass a parameter, each with where it holds it."""
    by_name = [(case, "kwargs", name) for case in cases if name in case.get("kwargs", {})]
    by_place = [
        (case, "args", index)
        for case in cases
        if name not in case.get("kwargs", {}) and index < len(case["args"])
    ]
    return by_name + by_place


def call_of(case: dict) -> dict:
    return {key: case[key] for key in ("fn", "args", "kwargs") if key in case}


def same_as(call: dict) -> str:
    """Return a text that is equal for the calls that `fuzz` takes for one and the same."""
    return json.dumps(call, sort_keys=True)


def vary(
    starts: list[tuple[dict, str, int | str]],
    odd: set[int],
    recorded: set[str],
    variations: Variations,
) -> tuple[list[str], list[str]]:
    """Return the lines of the calls that change one argument of `starts`, and what is left.

    Args:
        starts: The calls to start from, each with where it holds the argument.
        odd: The `id` of each call with a stray in some argument, to use only for lack of others.
        recorded: `same_as` of each recorded call. `fuzz` skips those, so they are not printed.
        variations: What to put in, for this argument.
    """
    places, spots = variations.places, {}
    for case, part, key in starts:
        for spot in places.spots(case[part][key]):
            spots.setdefault((spot.place, spot.kind), []).append((case, part, key, spot))
    changing = sum(any(True for _ in variations.near(found[0][-1])) for found in spots.values())
    share = max(MOST_STARTS, PER_ARGUMENT // max(1, changing))
    lines, printed = {}, []
    for found in spots.values():
        full = len(lines) + share
        best = [start for start in found if id(start[0]) not in odd] or found
        for case, part, key, spot in variations.some(best, MOST_STARTS):
            for near in variations.some(variations.near(spot), -(-share // STARTS)):
                changed = case[part].copy()
                changed[key] = spot.put(near)
                call = {**call_of(case), part: changed}
                line = json.dumps(call, ensure_ascii=False)
                if len(lines) < full and line not in lines and same_as(call) not in recorded:
                    lines[line] = None
                    printed.append(changed[key])
    started = places.again([case[part][key] for case, part, key in starts])
    return [*lines], left_at(started, places.again(printed), places)


def generate_for(
    params: list[dict], cases: list[dict], make: Callable[[int, list[object]], Variations]
) -> Iterator[tuple[int, list[str], list[str]]]:
    """Yield the lines and what is left for each parameter of a function, by its index."""
    passed = [passed_to(cases, index, param.get("name")) for index, param in enumerate(params)]
    held = [[case[part][key] for case, part, key in calls] for calls in passed]
    own = [of_the_type(values) for values in held]
    odd = {
        id(case)
        for calls, typed in zip(passed, own, strict=True)
        for case, *_ in itertools.compress(calls, map(operator.not_, typed))
        if any(typed)
    }
    recorded = {same_as(call_of(case)) for case in cases}
    for index in range(len(params)):
        calls = [*itertools.compress(passed[index], own[index])]
        if not calls:
            shown = shortened(map(json.dumps, held[index]))
            yield index, [], [f" (recorded: {shown})" if shown else " (no recorded call passes it)"]
            continue
        variations = make(index, [*itertools.compress(held[index], own[index])])
        returned = [call for call in calls if "ok" in call[0]]
        yield index, *vary(returned or calls, odd, recorded, variations)


class NoSuchPlace(LookupError):
    """--open names a place that no recorded value has."""


def generate(crate: Path, seed: int, opened: Iterable[str] = ()) -> tuple[Iterable[str], list[str]]:
    """Read the crate that `bridge` made and `record` filled.

    Args:
        crate: The crate.
        seed: What the choice of the inputs starts from.
        opened: The places that take any value, as --left names them.

    Returns:
        The JSON lines of the calls, and a line for each place that none of them changes.

    Raises:
        NoSuchPlace: `opened` holds something else.
    """
    meta = json.loads((crate / "rust-anything.json").read_text("utf-8"))
    recorded = json.loads((crate / "recorded-from.json").read_text("utf-8"))
    root = (crate / meta["root"]).resolve()
    names = {e["file"] for e in meta["exports"] if e.get("file")} | set(recorded["file_sha256"])
    sources = [*sorted(root / name for name in names), crate / "src" / "port.rs"]
    numbers, texts = literals(file for file in sources if file.is_file())
    rng = random.Random(seed)  # noqa: S311 - a repeatable choice of inputs
    by_function = {}
    # Not splitlines(): a recorded string may hold U+2028.
    for line in (crate / "cases.jsonl").read_text("utf-8").split("\n"):
        case = json.loads(line) if line.strip() else {}
        if "fn" in case and "args" in case:
            by_function.setdefault(case["fn"], []).append(case)
    known = set()

    def name_of(export: dict, index: int) -> str:
        return f"{export['name']}.{export['params'][index].get('name', index)}"

    def make(export: dict, index: int, values: list[object]) -> Variations:
        param, language = export["params"][index], meta["language"]
        places = Places(values, name_of(export, index), *widths(param, language), opened)
        known.update(f"{places.name}{place}" for place, _ in places.found)
        return Variations(numbers, texts, rng, param, language, places)

    lines, left = {}, []
    for export in meta["exports"]:
        params, cases = export["params"], by_function.get(export["name"], [])
        known.update(name_of(export, index) for index in range(len(params)))
        for index, found, same in generate_for(params, cases, functools.partial(make, export)):
            lines |= dict.fromkeys(found)
            left += [f"Not varied: {name_of(export, index)}{place}" for place in same]
    for one in opened:
        if not any(is_below(place, [one]) for place in known):
            raise NoSuchPlace(one)
    return lines, left


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0], fromfile_prefix_chars="@")
    parser.add_argument("crate", type=Path)
    parser.add_argument("--left", action="store_true", help="name the places never changed")
    parser.add_argument(
        "--open",
        action="extend",
        nargs="*",
        default=[],
        metavar="PLACE",
        help="a place, as --left names it, whose declared type takes any value; or @<file>",
    )
    args = parser.parse_args()
    places = [place for place in args.open if place.strip()]  # a file may hold blank lines
    sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace")
    seed = int(os.environ.get("RUST_ANYTHING_SEED", "1"))
    try:
        lines, left = generate(args.crate, seed, places)
    except NoSuchPlace as error:
        parser.error(f"no such place: {error} (--left names them)")
    if args.left:
        print(*left or ["Not varied: none"], sep="\n")
    elif lines:
        print(*lines, sep="\n")
    else:
        sys.exit("\n".join(["no call to print", *left]))


if __name__ == "__main__":
    main()
