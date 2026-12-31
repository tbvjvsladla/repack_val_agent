"""The resident worker that runs a Python original (engine.md sections 2.3, 4, 7 and 8).

Requests arrive as JSON lines on stdin and replies leave on fd 3, as for the other
workers. The process limits its own memory before it imports the original.
"""

import _posixsubprocess
import ast
import base64
import builtins
import collections
import contextlib
import dataclasses
import datetime
import dis
import enum
import functools
import gc
import importlib
import importlib.util
import inspect
import json
import math
import operator
import os
import posix
import re
import resource
import struct
import sys
import sysconfig
import tempfile
import typing
from collections.abc import Callable, Iterator
from decimal import Decimal
from fractions import Fraction
from pathlib import Path
from types import (
    BuiltinFunctionType,
    CodeType,
    FrameType,
    FunctionType,
    GetSetDescriptorType,
    MappingProxyType,
    MemberDescriptorType,
    ModuleType,
)
from typing import Any



def _rules(name: str) -> ModuleType:
    """A rule module beside this file, without its folder on the path: the
    original may have a module of the same name."""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), f"{name}.py")
    spec = importlib.util.spec_from_file_location(f"_ts_repack_{name}", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


shapes = _rules("shapes")

_SAFE_INTEGER = 2**53 - 1
_OMITTED = {"$omitted": True}
_MUTABLE_KINDS = frozenset({"record", "object", "dict"})


class Unsupported(Exception):
    """A value that the declaration cannot express."""

    def __init__(self, path: str, reason: str) -> None:
        super().__init__(f"{path}: {reason}")
        self.path = path
        self.reason = reason


# Text forms that have to match those of JavaScript.


def _js_number(value: float) -> str:
    """Writes a number as JavaScript's `String` does."""
    if math.isnan(value):
        return "NaN"
    if math.isinf(value):
        return "Infinity" if value > 0 else "-Infinity"
    if value == 0:
        return "0"
    if 1e-6 <= abs(value) < 1e21:
        text = format(Decimal(repr(value)), "f")
        return text.removesuffix(".0")
    mantissa, _, exponent = repr(value).partition("e")
    return f"{mantissa.removesuffix('.0')}e{int(exponent):+d}"


def _canonical(encoded: Any) -> str:
    """The same text as `JSON.stringify` gives for an encoded value."""
    if isinstance(encoded, dict):
        items = (f"{_canonical(k)}:{_canonical(v)}" for k, v in encoded.items())
        return "{" + ",".join(items) + "}"
    if isinstance(encoded, list):
        return "[" + ",".join(map(_canonical, encoded)) + "]"
    if isinstance(encoded, float):
        return _js_number(encoded)
    return json.dumps(encoded, ensure_ascii=False)


def _sort_key(encoded: Any) -> bytes:
    """Orders canonical texts by UTF-16 code units, as JavaScript compares strings."""
    return _canonical(encoded).encode("utf-16-be", "surrogatepass")


# Decoding: an encoded argument becomes a value of the original's type.


def _decode_int(encoded: Any, decl: dict) -> int:
    if decl["kind"] == "bigint":
        if not (isinstance(encoded, dict) and "$bigint" in encoded):
            raise Unsupported("", "not a bigint")
        value = int(encoded["$bigint"])
    elif type(encoded) is int:
        value = encoded
    else:
        raise Unsupported("", "not an integer")
    _check_range(value, decl, "")
    return value


def _check_range(value: int, decl: dict, path: str) -> None:
    low, high = decl.get("min"), decl.get("max")
    if (low is not None and value < int(low)) or (
        high is not None and value > int(high)
    ):
        raise Unsupported(path, "integer outside the declared min and max")


def _decode_string(encoded: Any) -> str:
    if isinstance(encoded, str):
        return encoded
    if isinstance(encoded, dict) and "$utf16" in encoded:
        units = b"".join(unit.to_bytes(2, "little") for unit in encoded["$utf16"])
        return units.decode("utf-16-le", "surrogatepass")
    raise Unsupported("", "not a string")


def _tagged(encoded: Any, tag: str) -> Any:
    if isinstance(encoded, dict) and tag in encoded:
        return encoded[tag]
    raise Unsupported("", f"not a {tag} value")


def _array(encoded: Any) -> list:
    if isinstance(encoded, list):
        return encoded
    raise Unsupported("", "not an array")


def _decode_union(encoded: Any, decl: dict) -> Any:
    failures = []
    for arm in decl["anyOf"]:
        try:
            return _decode(encoded, arm)
        except Unsupported as e:
            failures.append(e)
    deepest = max(failures, key=lambda failure: len(failure.path))
    raise Unsupported(deepest.path, f"no union member matches ({deepest.reason})")


def _decode(encoded: Any, decl: dict) -> Any:
    kind = decl["kind"]
    if kind == "union":
        return _decode_union(encoded, decl)
    if kind in ("int", "bigint"):
        return _decode_int(encoded, decl)
    if kind == "string":
        return _decode_string(encoded)
    if kind == "bool" and isinstance(encoded, bool):
        return encoded
    if kind == "null" and encoded is None:
        return None
    if kind == "undefined":
        _tagged(encoded, "$undefined")
        return None
    if kind == "float":
        if type(encoded) in (int, float):
            return encoded
        return float(_tagged(encoded, "$float"))
    if kind == "literal":
        value = _decode_string(encoded) if isinstance(decl["value"], str) else encoded
        if isinstance(value, dict):
            value = float(_tagged(value, "$float"))
        if value != decl["value"] or isinstance(value, bool) != isinstance(
            decl["value"], bool
        ):
            raise Unsupported("", "not the literal")
        return value
    if kind == "bytes":
        data = base64.b64decode(_tagged(encoded, "$bytes"))
        return bytearray(data) if decl.get("mutable") else data
    return _decode_container(encoded, decl)


def _decode_container(encoded: Any, decl: dict) -> Any:
    kind = decl["kind"]
    if kind == "list":
        if decl.get("tuple"):
            return tuple(
                _decode(item, decl["items"]) for item in _tagged(encoded, "$tuple")
            )
        return [_decode(item, decl["items"]) for item in _array(encoded)]
    if kind == "tuple":
        items = _tagged(encoded, "$tuple")
        if len(items) != len(decl["items"]):
            raise Unsupported("", "tuple of another length")
        return tuple(map(_decode, items, decl["items"]))
    if kind == "record":
        types = {field["name"]: field["type"] for field in decl["fields"]}
        return {
            name: _decode(item, types[name])
            for name, item in _tagged(encoded, "$object")
        }
    if kind == "object":
        return {
            name: _decode(item, decl["values"])
            for name, item in _tagged(encoded, "$object")
        }
    if kind == "dict":
        return {
            _decode(key, decl["keys"]): _decode(item, decl["values"])
            for key, item in _tagged(encoded, "$dict")
        }
    if kind == "set":
        items = (_decode(item, decl["items"]) for item in _tagged(encoded, "$set"))
        return frozenset(items) if decl.get("frozen") else set(items)
    raise Unsupported("", f"unknown kind {kind}")


# Encoding follows the runtime type and accepts only what the declaration covers.


def _encode_string(value: str) -> Any:
    units = value.encode("utf-16-le", "surrogatepass")
    try:
        return units.decode("utf-16-le")
    except UnicodeDecodeError:
        return {
            "$utf16": [
                int.from_bytes(units[i : i + 2], "little")
                for i in range(0, len(units), 2)
            ]
        }


def _encode_number(value: float, in_float_position: bool) -> Any:
    """Encodes a Python int or float; an integral float is always tagged."""
    if type(value) is int:
        if abs(value) > _SAFE_INTEGER:
            raise Unsupported("", "integer outside the safe range; declare bigint")
        return value
    if math.isfinite(value) and not value.is_integer():
        return value
    if value == 0 and math.copysign(1, value) < 0:
        return {"$float": "-0"}
    if not in_float_position and math.isfinite(value) and value == 0:
        return {"$float": "0"}
    return {"$float": _js_number(value)}


def _require(condition: bool, path: str, reason: str) -> None:
    if not condition:
        raise Unsupported(path, reason)


def _encode(
    value: Any,
    decl: dict,
    path: str = "",
    ancestors: tuple = (),
    ranged: bool = True,
) -> Any:
    """Encodes along the declaration. `ranged` is false for an argument as a call
    left it: the declared `min` and `max` are those of the inputs."""
    kind = decl["kind"]
    actual = type(value)
    if kind == "union":
        return _encode_union(value, decl, path, ancestors, ranged)
    if kind in ("null", "undefined"):
        _require(value is None, path, "not None")
        return None if kind == "null" else {"$undefined": True}
    if kind == "bool":
        _require(actual is bool, path, "not a bool")
        return value
    if kind == "int":
        if actual not in (int, bool) and issubclass(actual, int):
            raise Unsupported(
                path,
                f"a {actual.__qualname__}, a subclass of int as an IntEnum member is, "
                "which no declared type takes",
            )
        _require(actual is int, path, "not an integer")
        _require(
            abs(value) <= _SAFE_INTEGER,
            path,
            "integer outside the safe range; declare bigint",
        )
        if ranged:
            _check_range(value, decl, path)
        return value
    if kind == "float":
        _require(actual in (int, float), path, "not a number")
        _require(
            actual is float or abs(value) <= _SAFE_INTEGER,
            path,
            "integer outside the safe range in a float position",
        )
        return _encode_number(value, True)
    if kind == "bigint":
        _require(actual is int, path, "not an integer")
        if ranged:
            _check_range(value, decl, path)
        return {"$bigint": str(value)}
    if kind == "string":
        _require(actual is str, path, "not a str")
        return _encode_string(value)
    if kind == "bytes":
        expected = bytearray if decl.get("mutable") else bytes
        _require(actual is expected, path, f"not {expected.__name__}")
        return {"$bytes": base64.b64encode(value).decode("ascii")}
    if kind == "literal":
        _require(
            actual is type(decl["value"]) and value == decl["value"],
            path,
            "not the literal",
        )
        if actual is str:
            return _encode_string(value)
        return value if actual is bool else _encode_number(value, False)
    _require(id(value) not in ancestors, path, "circular reference")
    return _encode_container(value, decl, path, (*ancestors, id(value)), ranged)


def _encode_union(
    value: Any, decl: dict, path: str, ancestors: tuple, ranged: bool
) -> Any:
    if not ranged:
        # An arm that takes the value within its range comes first, so a value the
        # call did not change is written as it was before.
        with contextlib.suppress(Unsupported):
            return _encode_union(value, decl, path, ancestors, True)
    arms = _arms(decl)
    if type(value) in (int, float):
        # An `int` arm claims the integers it accepts, then a `float` arm.
        rank = {"int": 0, "float": 1}
        arms = sorted(arms, key=lambda arm: rank.get(arm["kind"], 2))
    failures = []
    for arm in arms:
        try:
            return _encode(value, arm, path, ancestors, ranged)
        except Unsupported as e:
            failures.append(e)
    deepest = max(failures, key=lambda failure: len(failure.path))
    raise Unsupported(deepest.path, f"no union member matches ({deepest.reason})")


def _arms(decl: dict) -> list:
    if decl["kind"] != "union":
        return [decl]
    return [leaf for arm in decl["anyOf"] for leaf in _arms(arm)]


def _encode_container(
    value: Any, decl: dict, path: str, ancestors: tuple, ranged: bool
) -> Any:
    kind = decl["kind"]
    actual = type(value)

    def item(element: Any, element_decl: dict, step: str) -> Any:
        return _encode(element, element_decl, f"{path}{step}", ancestors, ranged)

    if kind == "list":
        expected = tuple if decl.get("tuple") else list
        _require(actual is expected, path, f"not a {expected.__name__}")
        items = [item(v, decl["items"], f"[{i}]") for i, v in enumerate(value)]
        return {"$tuple": items} if decl.get("tuple") else items
    if kind == "tuple":
        _require(actual is tuple, path, "not a tuple")
        _require(len(value) == len(decl["items"]), path, "tuple of another length")
        return {
            "$tuple": [
                item(v, d, f"[{i}]")
                for i, (v, d) in enumerate(zip(value, decl["items"], strict=True))
            ]
        }
    if kind == "set":
        expected = frozenset if decl.get("frozen") else set
        _require(actual is expected, path, f"not a {expected.__name__}")
        items = [item(v, decl["items"], f"[{i}]") for i, v in enumerate(value)]
        return {"$set": sorted(items, key=_sort_key)}
    _require(actual is dict, path, "not a dict")
    if kind == "dict":
        entries = [
            [
                item(k, decl["keys"], f"[key {i}]"),
                item(v, decl["values"], f"[value {i}]"),
            ]
            for i, (k, v) in enumerate(value.items())
        ]
        if not decl["ordered"]:
            entries.sort(key=lambda entry: _sort_key(entry[0]))
        return {"$dict": entries}
    _require(all(type(k) is str for k in value), path, "a key is not a str")
    if kind == "object":
        return {
            "$object": [
                [_encode_string(k), item(v, decl["values"], f".{k}")]
                for k, v in value.items()
            ]
        }
    types = {field["name"]: field["type"] for field in decl["fields"]}
    for field in decl["fields"]:
        _require(
            field.get("optional", False) or field["name"] in value,
            f"{path}.{field['name']}",
            "missing field",
        )
    for name in value:
        _require(name in types, f"{path}.{name}", "field not in the declaration")
    return {"$object": [[k, item(v, types[k], f".{k}")] for k, v in value.items()]}


# Object identity.


def _arm_of(value: Any, decl: dict) -> dict:
    """The union member that can express the value, within its range first."""
    if decl["kind"] != "union":
        return decl
    # What a call left in an argument may be outside the range of every member.
    for ranged in (True, False):
        for arm in decl["anyOf"]:
            try:
                _encode(value, arm, ranged=ranged)
            except Unsupported:
                continue
            return _arm_of(value, arm)
    return decl


def _is_mutable(value: Any, decl: dict) -> bool:
    kind = decl["kind"]
    if kind in _MUTABLE_KINDS:
        return True
    if kind == "list":
        return not decl.get("tuple")
    if kind == "set":
        return not decl.get("frozen")
    return kind == "bytes" and bool(decl.get("mutable"))


def _walk(
    value: Any, declared: dict, path: list, visit: Callable[[Any, list], None]
) -> None:
    """Visits every changeable object reachable from a value, in encoding order."""
    decl = _arm_of(value, declared)
    if _is_mutable(value, decl):
        visit(value, path)
    kind = decl["kind"]
    if kind == "list":
        steps = [(v, decl["items"], i) for i, v in enumerate(value)]
    elif kind == "tuple":
        steps = [
            (v, d, i) for i, (v, d) in enumerate(zip(value, decl["items"], strict=True))
        ]
    elif kind == "object":
        steps = [(v, decl["values"], k) for k, v in value.items()]
    elif kind == "record":
        types = {field["name"]: field["type"] for field in decl["fields"]}
        steps = [(v, types[k], k) for k, v in value.items() if k in types]
    elif kind == "dict":
        steps = [
            (v, decl["values"], _canonical(_encode(k, decl["keys"], ranged=False)))
            for k, v in value.items()
        ]
    else:
        return
    for item, item_decl, step in steps:
        _walk(item, item_decl, [*path, step], visit)


def _walk_args(
    target: dict,
    encoded: list,
    values: list,
    visit: Callable[[Any, list], None],
) -> None:
    for index, param in enumerate(target["params"]):
        if encoded[index] != _OMITTED:
            _walk(values[index], param["type"], ["args", index], visit)


def _identity(
    target: dict,
    encoded: list,
    values: list,
    before: dict,
    returned: list,
) -> list:
    """Which objects reachable after the call were at which place before it.

    Args:
        target: The target's declaration.
        encoded: The encoded arguments of the call.
        values: The decoded arguments, after the call.
        before: `id` of each object to the object and its path before the call.
        returned: Empty when the call raised, else the returned value alone.
    """
    found = []
    at = {_canonical(path): item for item, path in before.values()}

    def in_args(item: Any, path: list) -> None:
        if at.get(_canonical(path)) is not item:
            origin = before.get(id(item))
            found.append([path, origin[1] if origin else None])

    def in_value(item: Any, path: list) -> None:
        origin = before.get(id(item))
        if origin:
            found.append([path, origin[1]])

    _walk_args(target, encoded, values, in_args)
    for value in returned:
        _walk(value, target["returns"], ["value"], in_value)
    return sorted(found, key=lambda entry: _sort_key(entry[0]))


# Module state: a structural picture of the variables of the source modules.


# The one walk over the values of the source modules (engine.md 8). It gives the picture
# that is compared, and tells the first value whose state that picture does not hold.
# No code of the original runs while it walks.

_ATOMS = frozenset(
    (type(None), bool, int, float, complex, str, bytes, bytearray, range, re.Pattern)
    + (type(...), type(NotImplemented))
    + (Decimal, Fraction, datetime.date, datetime.timedelta)
)
_SEQUENCES = (list, tuple, set, frozenset, collections.deque)
_MAPPINGS = frozenset(
    (dict, collections.OrderedDict, collections.defaultdict, collections.Counter)
)
# Descriptors written in C that only reach into their object.
_SLOTS = frozenset(
    ("member_descriptor", "getset_descriptor", "_tuplegetter", "_abc_data")
)
_METHODS_OF_TYPES = frozenset(
    ("wrapper_descriptor", "method_descriptor", "classmethod_descriptor")
)
# Names of a class body that hold no state of the class: what names and describes it, and
# caches that the interpreter and the standard library fill when the class is used.
_NOT_STATE = frozenset(
    "__module__ __dict__ __weakref__ __doc__ __qualname__ __name__ __firstlineno__ "
    "__static_attributes__ __annotations__ __annotate__ __annotate_func__ "
    "__annotations_cache__ __slots__ __slotnames__ __match_args__ __orig_bases__ "
    "__parameters__ __type_params__ __dataclass_params__ __abstractmethods__ "
    "_abc_impl".split()
)
_IMMUTABLE_TYPE = 1 << 8
# What an instance could carry to run code of its own when it is asked for its parts.
_REDUCERS = frozenset(
    "__reduce__ __reduce_ex__ __getstate__ __getnewargs__ __getnewargs_ex__".split()
)
# The names the interpreter itself keeps in a module.
_OF_A_MODULE = frozenset(
    "__name__ __doc__ __package__ __loader__ __spec__ __path__ __file__ __cached__ "
    "__builtins__ __annotations__ __warningregistry__".split()
)
# Callables of `operator` whose arguments are all of their state, which `__reduce__` gives.
_PICKERS = (operator.itemgetter, operator.attrgetter, operator.methodcaller)
# What the functions `dataclasses` builds take as defaults to say that there is none.
_SENTINELS = (dataclasses.MISSING, dataclasses._HAS_DEFAULT_FACTORY)
# The built-in types whose content the walk can read from an instance of a subclass.
_CONTENTS: tuple[tuple[type, Callable], ...] = (
    (dict, lambda value: [part for pair in dict.items(value) for part in pair]),
    (list, lambda value: list(list.__iter__(value))),
    (tuple, lambda value: list(tuple.__iter__(value))),
    (set, lambda value: list(set.__iter__(value))),
    (frozenset, lambda value: list(frozenset.__iter__(value))),
    (collections.deque, lambda value: list(collections.deque.__iter__(value))),
    (int, lambda value: [int.__int__(value)]),
    (float, lambda value: [float.__float__(value)]),
    (complex, lambda value: [complex.__complex__(value)]),
    (str, lambda value: [str.__str__(value)]),
    (bytes, lambda value: [bytes.__getitem__(value, slice(None))]),
    (bytearray, lambda value: [bytes(bytearray.__getitem__(value, slice(None)))]),
    (BaseException, lambda value: [vars(BaseException)["args"].__get__(value)]),
)


def _is_flag(value: type) -> bool:
    return type(value) is enum.EnumType and enum.Flag in value.__mro__


def _is_composite(flag: type, key: Any, member: Any) -> bool:
    """Whether an entry is what `Flag` caches when members are combined, and nothing
    was done to it since.
    """
    if type(key) is not int or type(member) is not flag:
        return False
    held = vars(member)
    if set(held) != {"_value_", "_name_"} or held["_value_"] != key:
        return False
    named = list(vars(flag)["_member_map_"].values())
    if any(member is found for found in named):
        return False
    parts = [
        found._name_
        for found in named
        if found._value_.bit_count() == 1 and found._value_ & key
    ]
    name = held["_name_"]
    return type(name) is str and sorted(name.split("|")) == sorted(set(parts))


def _from_standard_library(kind: type) -> bool:
    """Whether a class belongs to the interpreter or to its standard library."""
    module = str(kind.__dict__.get("__module__", "builtins"))
    return module.partition(".")[0] in sys.stdlib_module_names


class _State:
    """Takes comparable pictures of everything the source modules hold."""

    def __init__(self, modules: list[ModuleType], files: set[str]) -> None:
        self._modules = modules
        self._files = files
        self._names = {module.__name__ for module in modules}
        self._hidden: str | None = None
        # Values that only the walk holds, so that no other one takes their id.
        self._kept: list = []

    def picture(self) -> list:
        seen: set[int] = set()
        self._kept = []
        return [
            (module.__name__, name, self._of(value, seen))
            for module in self._modules
            for name, value in list(vars(module).items())
            if name not in _OF_A_MODULE
        ]

    def unseen(self, value: Any) -> str | None:
        """The first type reachable from a value whose state no picture holds, or None."""
        self._hidden = None
        self._kept = []
        self._of(value, set())
        return self._hidden

    def _hide(self, value: Any) -> None:
        if self._hidden is None:
            kind = type(value)
            self._hidden = f"a value of type {kind.__module__}.{kind.__qualname__}"

    def _of(self, value: Any, seen: set[int]) -> Any:
        kind = type(value)
        if value is None or kind in (bool, int, float, complex, str, bytes):
            return (kind.__name__, repr(value))
        if id(value) in seen:
            return ("seen", id(value))
        seen.add(id(value))
        return (kind.__name__, id(value), self._parts(value, seen))

    def _all(self, items: list, seen: set[int]) -> tuple:
        self._kept.append(items)
        return tuple(self._of(item, seen) for item in items)

    def _parts(self, value: Any, seen: set[int]) -> Any:
        kind = type(value)
        if isinstance(value, ModuleType):
            self._hide(value)
            return None
        if kind is bytearray:
            return bytes(value)
        if kind in _ATOMS:
            return repr(value)
        if kind in (datetime.datetime, datetime.time):
            return (repr(value), self._of(value.tzinfo, seen))
        if kind in _SEQUENCES:
            items = self._all(list(value), seen)
            # Without `repr` of the elements, which is code of the original.
            is_set = kind in (set, frozenset)
            return tuple(sorted(items, key=repr)) if is_set else items
        if kind in _MAPPINGS:
            held = [part for pair in list(value.items()) for part in pair]
            if kind is collections.defaultdict:
                held.append(value.default_factory)
            elif kind is not dict:
                held.append(vars(value))
            return self._all(held, seen)
        if isinstance(value, type):
            return self._class(value, seen)
        if kind is FunctionType:
            return self._function(value, seen)
        if kind in (property, staticmethod, classmethod, functools.cached_property):
            return self._wrapper(value, seen)
        if kind is BuiltinFunctionType or kind.__name__ == "method-wrapper":
            owner = value.__self__
            if owner is None or isinstance(owner, ModuleType):
                return None
            # All that a built-in method can change is in what it is bound to.
            return self._of(owner, seen)
        if kind.__name__ in _SLOTS or any(value is found for found in _SENTINELS):
            return None
        if kind is dataclasses.Field:
            return self._field(value, seen)
        if kind is typing.NewType:
            return self._of(vars(value), seen)
        if kind in _PICKERS:
            return self._picker(value, seen)
        if kind.__module__ not in self._names:
            parts = self._reduced(value, seen)
            if parts is not None:
                return parts
        if type(kind) is enum.EnumType:
            return self._instance(value, seen, enumerated=True)
        if kind.__module__ in self._names:
            return self._instance(value, seen)
        self._hide(value)
        # What can still be told of a value outside the list.
        if kind.__name__ == "_lru_cache_wrapper":
            return (tuple(value.cache_info()), self._of(vars(value), seen))
        if any(issubclass(kind, base) for base, _ in _CONTENTS):
            return self._contents(value, seen)
        return repr(value)

    def _genuine(self, base: type) -> bool:
        """Whether a class is one of the interpreter or of its standard library."""
        if base.__flags__ & _IMMUTABLE_TYPE:
            return True
        module = base.__dict__.get("__module__")
        if (
            type(module) is not str
            or module in self._names
            or module.partition(".")[0] not in sys.stdlib_module_names
        ):
            return False
        found = sys.modules.get(module)
        for part in base.__qualname__.split("."):
            found = getattr(found, part, None)
        return found is base

    def _reduced(self, value: Any, seen: set[int]) -> Any:
        """What a value of a standard class is made of, as its pickling says, or None.

        Only the code of the standard library runs: a class of the original among its
        bases, or a reducer put on the instance, leaves the value unread.
        """
        kind = type(value)
        if (
            # The bases of a class found by its name are what the library made them
            # of, such as a `namedtuple` of the same name.
            not self._genuine(kind)
            or any(base.__module__ in self._names for base in kind.__mro__)
            # What is taken from an iterator is gone, and an exception holds more.
            or hasattr(kind, "__next__")
            or issubclass(kind, BaseException)
        ):
            return None
        # Neither can be pickled; all they hold is at hand.
        if kind is MappingProxyType:
            return self._all(gc.get_referents(value), seen)
        if kind is struct.Struct:
            return value.format
        attributes = None
        if any("__dict__" in vars(base) for base in kind.__mro__):
            attributes = object.__getattribute__(value, "__dict__")
            if not _REDUCERS.isdisjoint(attributes):
                return None
        try:
            reduced = kind.__reduce_ex__(value, 4)
            if type(reduced) is not tuple:
                # A name of a module stands for the value, which says nothing of it.
                return None
            maker, *rest = reduced
            # The fourth and fifth parts are iterators over the content.
            rest = [*rest[:2], *(None if part is None else list(part) for part in rest[2:4])]
        except Exception:  # noqa: BLE001 - a value that cannot be taken apart.
            return None
        self._kept.append((reduced, rest))
        return (
            getattr(maker, "__qualname__", None),
            self._built(rest, seen, set()),
            self._of(attributes, seen),
        )

    def _built(self, part: Any, seen: set[int], inside: set[int]) -> Any:
        """A part a reducer gives. Its containers may be built anew each time, so only
        their content counts.
        """
        kind = type(part)
        if kind in _ATOMS:
            return (kind.__name__, repr(part))
        if kind not in (tuple, list, dict, set, frozenset):
            return self._of(part, seen)
        if id(part) in inside:
            return "itself"
        inside = {*inside, id(part)}
        held = part.items() if kind is dict else part
        found = tuple(self._built(item, seen, inside) for item in held)
        return tuple(sorted(found, key=repr)) if kind in (set, frozenset) else found

    def _picker(self, value: Any, seen: set[int]) -> Any:
        made, given = value.__reduce__()[:2]
        held = list(given)
        # `methodcaller` with keywords comes back as a `partial` that holds them.
        if type(made) is functools.partial:
            held += [*made.args, *(part for pair in made.keywords.items() for part in pair)]
        # The tuple and the `partial` are built anew each time: only what they hold.
        return self._all(held, seen)

    def _contents(self, value: Any, seen: set[int]) -> tuple:
        return tuple(
            self._all(read(value), seen)
            for base, read in _CONTENTS
            if issubclass(type(value), base)
        )

    def _instance(self, value: Any, seen: set[int], enumerated: bool = False) -> Any:
        """An instance of a class of the original: its attributes, slots, content and class."""
        kind = type(value)
        for base in kind.__mro__:
            known = (
                base is object
                or base.__module__ in self._names
                or any(base is read for read, _ in _CONTENTS)
                or base in _MAPPINGS
                or base.__module__ in ("enum", "abc", "typing")
            )
            if not known:
                self._hide(value)
        # An exception also holds its cause, context and traceback, outside what is read here.
        if issubclass(kind, BaseException):
            self._hide(value)
        attributes = None
        if any("__dict__" in vars(base) for base in kind.__mro__):
            attributes = object.__getattribute__(value, "__dict__")
        slots = []
        for base in kind.__mro__:
            if base.__module__ not in self._names:
                continue
            names = vars(base).get("__slots__", ())
            for name in [names] if isinstance(names, str) else names:
                if name.startswith("__") and not name.endswith("__"):
                    name = f"_{base.__name__.lstrip('_')}{name}"
                member = vars(base).get(name)
                if type(member).__name__ != "member_descriptor":
                    continue
                try:
                    slots.append((name, member.__get__(value)))
                except AttributeError:
                    slots.append((name, _OMITTED_SLOT))
        content = self._contents(value, seen)
        if isinstance(value, collections.defaultdict):
            content += (self._of(value.default_factory, seen),)
        return (
            self._of(attributes, seen),
            tuple((name, self._of(item, seen)) for name, item in slots),
            content,
            self._of(kind, seen),
        )

    def _class(self, value: type, seen: set[int]) -> Any:
        if value.__module__ not in self._names:
            # A built-in type cannot change, and the others are compared as permanent.
            if not (
                value.__flags__ & _IMMUTABLE_TYPE or _from_standard_library(value)
            ):
                self._hide(value)
            return None
        members = []
        for name, member in list(vars(value).items()):
            if name in _NOT_STATE:
                continue
            if name == "_value2member_map_" and _is_flag(value):
                held = [
                    part
                    for key, found in list(member.items())
                    if not _is_composite(value, key, found)
                    for part in (key, found)
                ]
                members.append((name, self._all(held, seen)))
            else:
                members.append((name, self._member(member, seen)))
        return (
            self._of(type(value), seen),
            self._all(list(value.__bases__), seen),
            tuple(members),
        )

    def _member(self, member: Any, seen: set[int]) -> Any:
        """A value of a class body, where the standard library also puts its own."""
        kind = type(member)
        if kind.__name__ in _METHODS_OF_TYPES:
            return ("of a type", id(member))
        if kind is BuiltinFunctionType and isinstance(member.__self__, type):
            return ("of a type", id(member.__self__), member.__name__)
        if isinstance(type(kind), type) and type(kind) is enum.EnumType:
            if kind.__module__ not in self._names:
                return ("standard", id(member))
        return self._of(member, seen)

    def _function(self, value: FunctionType, seen: set[int]) -> Any:
        code = value.__code__
        generated = _generated(code, value.__globals__)
        if not (
            code.co_filename in self._files or generated or _from_library(code)
        ) or code.co_filename.startswith(_ENGINE):
            self._hide(value)
        cells = []
        # The cells of a generated method hold the annotations of its class.
        for cell in () if generated else value.__closure__ or ():
            try:
                cells.append(cell.cell_contents)
            except ValueError:
                cells.append(_OMITTED_SLOT)
        return (
            self._of(value.__defaults__, seen),
            self._of(value.__kwdefaults__, seen),
            self._of(value.__dict__, seen),
            self._all(cells, seen),
        )

    def _wrapper(self, value: Any, seen: set[int]) -> Any:
        if type(value) is property:
            held = [value.fget, value.fset, value.fdel]
        elif type(value) is functools.cached_property:
            held = [value.func]
        else:
            held = [value.__func__, vars(value)]
        return self._all(held, seen)

    def _field(self, value: dataclasses.Field, seen: set[int]) -> Any:
        held = [
            item
            for item in (value.default, value.default_factory)
            if item is not dataclasses.MISSING
        ]
        if value.metadata:
            held.append(dict(value.metadata))
        return self._all(held, seen)


_OMITTED_SLOT = "an empty slot or cell"

_GONE = object()


def _imported_modules(root: str, files: list[str]) -> list[str]:
    """The standard library modules that the files import, and `builtins`."""
    own = {part for file in files for part in file.removesuffix(".py").split("/")}
    found = {"builtins"}
    for file in files:
        with open(os.path.join(root, file), "rb") as source:
            tree = ast.parse(source.read(), file)
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                found.update(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and not node.level and node.module:
                found.add(node.module)
                # A name imported from a package may be a module of it.
                found.update(f"{node.module}.{alias.name}" for alias in node.names)
    return sorted(
        name
        for name in found
        if name.partition(".")[0] in sys.stdlib_module_names
        and name.partition(".")[0] not in own
    )


def _rebound_globals(module: ModuleType) -> set[str]:
    """The names a function of the module rebinds with `global`."""
    namespace = vars(module)
    pending = [
        value.__code__
        for value in list(namespace.values())
        if type(value) is FunctionType and value.__globals__ is namespace
    ]
    names: set[str] = set()
    while pending:
        code = pending.pop()
        names.update(
            instruction.argval
            for instruction in dis.get_instructions(code)
            if instruction.opname == "STORE_GLOBAL"
        )
        pending.extend(part for part in code.co_consts if type(part) is CodeType)
    return names


def _members(holder: Any) -> dict:
    """The names a module or a class holds, but the cache that pickling leaves."""
    return {name: value for name, value in vars(holder).items() if name != "__slotnames__"}


class _Permanent:
    """The names of the imported standard modules, their classes and their functions,
    which a call can reach under another name; only what each name stands for is
    compared."""

    def __init__(self, names: list[str], written: str) -> None:
        """`written` is the text of the source files."""
        holders: dict[int, tuple[str, Any]] = {}
        filled: dict[int, set[str]] = {}
        for name in names:
            if name not in sys.modules:
                try:
                    importlib.import_module(name)
                except (ImportError, OSError):
                    # No module, such as a name of `from m import x`, or one that the
                    # worker refuses to load.
                    continue
            module = sys.modules[name]
            holders[id(module)] = (name, module)
            # A cache of the library, which the sources have no name for.
            filled[id(module)] = {
                found for found in _rebound_globals(module) if found not in written
            }
            for member, value in list(vars(module).items()):
                # A class and a function keep what is put on them under any name.
                kept = type(value) is FunctionType or (
                    isinstance(value, type) and not value.__flags__ & _IMMUTABLE_TYPE
                )
                if kept:
                    holders.setdefault(id(value), (f"{name}.{member}", value))
        self._holders = list(holders.values())
        self._filled = [filled.get(key, set()) for key in holders]
        self._names = [_members(holder) for _, holder in self._holders]

    def changed(self) -> list[str]:
        """What differs from the last time, taking the new state."""
        found = []
        for index, (label, holder) in enumerate(self._holders):
            before, now = self._names[index], _members(holder)
            # Such a cache is empty until it is first filled, and then stays.
            caches = self._filled[index]
            if len(now) != len(before) or any(
                now.get(name, _GONE) is not value
                and not (value is None and name in caches)
                for name, value in before.items()
            ):
                found.append(f"{label} of the standard library changed")
            self._names[index] = now
        return found


def _unseen(root: Any, files: set[str]) -> str | None:
    """`_State.unseen` for the modules loaded from the files."""
    modules = [
        module
        for module in list(sys.modules.values())
        if getattr(module, "__file__", None) in files
    ]
    state = _State(modules, files)
    # A file that is no module, such as a script given with `-c`, is `__main__`.
    state._names.add("__main__")
    return state.unseen(root)


# Runtime effects seen by the audit hook, and what the worker refuses to let happen.

_PROCESS_EVENTS = frozenset(
    "os.system os.exec os.spawn os.posix_spawn os.fork os.forkpty os.kill os.killpg "
    "os.chdir subprocess.Popen signal.pthread_kill signal.pidfd_send_signal "
    "resource.prlimit pty.spawn".split()
)
_FILE_EVENTS = frozenset(
    "open os.listdir os.scandir os.mkdir os.rmdir os.remove os.rename os.link "
    "os.symlink os.chmod os.chown os.truncate os.utime os.walk os.fwalk "
    "os.setxattr os.removexattr os.chflags sqlite3.connect mmap.__new__".split()
)
_FILE_PREFIXES = ("shutil.", "tempfile.", "glob.", "pathlib.", "fcntl.", "sqlite3.")
_NET_PREFIXES = (
    "socket.",
    "urllib.",
    "http.",
    "ftplib.",
    "smtplib.",
    "imaplib.",
    "poplib.",
)
# The paths a file event changes: for each, the argument and that of its `dir_fd`.
_CHANGES = {
    "os.mkdir": ((0, 2),),
    "os.rmdir": ((0, 1),),
    "os.remove": ((0, 1),),
    "os.rename": ((0, 2), (1, 3)),
    # A second name for a file outside would let it be written from inside.
    "os.link": ((0, 2), (1, 3)),
    "os.symlink": ((1, 2),),
    "os.chmod": ((0, 2),),
    "os.chown": ((0, 3),),
    "os.utime": ((0, 3),),
    "os.truncate": ((0, None),),
    "os.setxattr": ((0, None),),
    "os.removexattr": ((0, None),),
    "os.chflags": ((0, None),),
}
_WRITE_FLAGS = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND


def _kind_of_event(event: str) -> str | None:
    if event in _PROCESS_EVENTS:
        return "process"
    if event in _FILE_EVENTS or event.startswith(_FILE_PREFIXES):
        return "fs"
    if event.startswith(_NET_PREFIXES):
        return "net"
    if event in ("os.putenv", "os.unsetenv"):
        return "env"
    return "external" if event.startswith("ctypes.") else None


class _Audit:
    """Refuses what reaches outside the working folder and collects the effects.

    It is on from before the original is imported until the process ends.
    """

    def __init__(self, scratch: str, files: set[str]) -> None:
        self._scratch = scratch
        self._files = files
        # Bound now, so that the original cannot swap them underneath the hook.
        self._realpath = os.path.realpath
        self._readlink = os.readlink
        self.at_load: list[tuple[str, str]] = []
        self.seen: list[tuple[str, str]] | None = None

    def hook(self, event: str, args: tuple) -> None:
        kind = _kind_of_event(event)
        if kind is None:
            return
        subject = args[0] if args else ""
        detail = f"{event}: {subject!r}"[:300]
        if self._refused(kind, event, args):
            record = self.at_load if self.seen is None else self.seen
            record.append((kind, detail))
            raise PermissionError(f"ts-repack: the original may not do this: {detail}")
        if self.seen is None:
            return
        if kind == "fs" and self._by_interpreter(sys._getframe(1)):
            return
        if event == "open" and not isinstance(subject, (str, bytes, os.PathLike)):
            return
        self.seen.append((kind, detail))

    def _refused(self, kind: str, event: str, args: tuple) -> bool:
        if kind in ("process", "net", "external"):
            return True
        if event == "open":
            return self._opens_outside(*args[:3])
        if event == "sqlite3.connect":
            return args[0] != ":memory:" and not self._inside(args[0], None)
        if event.startswith("sqlite3."):
            return "extension" in event
        return any(
            not self._inside(args[path], None if fd is None else args[fd])
            for path, fd in _CHANGES.get(event, ())
        )

    def _opens_outside(self, path: Any, mode: str | None, flags: int) -> bool:
        if not flags & _WRITE_FLAGS or isinstance(path, int) or path == os.devnull:
            return False
        # `os.open` has no mode and does not tell its `dir_fd`: a relative path
        # could then lie anywhere.
        if mode is None and not os.path.isabs(os.fsdecode(path)):
            return True
        return not self._inside(path, None)

    def _inside(self, path: Any, dir_fd: int | None) -> bool:
        """Whether the path, and what it links to, lie in the working folder."""
        try:
            if isinstance(path, int):
                path = self._readlink(f"/proc/self/fd/{path}")
            name = os.fsdecode(path)
            if dir_fd is not None and dir_fd >= 0 and not os.path.isabs(name):
                folder = self._readlink(f"/proc/self/fd/{dir_fd}")
                if not os.path.isabs(folder):
                    return False
                name = os.path.join(folder, name)
            parent, base = os.path.split(name.rstrip(os.sep) or os.sep)
            entry = os.path.join(self._realpath(parent or "."), base)
            resolved = (self._realpath(name), self._realpath(entry))
        except (OSError, TypeError, ValueError):
            return False
        inside = self._scratch + os.sep
        return all(p == self._scratch or p.startswith(inside) for p in resolved)

    def _by_interpreter(self, frame: FrameType | None) -> bool:
        """Whether the import system or a traceback reader opened the file."""
        while frame is not None:
            name = frame.f_code.co_filename
            if name in self._files:
                return False
            if name.startswith("<frozen importlib") or name.endswith("linecache.py"):
                return True
            frame = frame.f_back
        return False


def _refuse(*args: object, **kwargs: object) -> None:
    raise PermissionError("ts-repack: the original may not do this")


def _close_unaudited() -> None:
    """Replaces the calls that change the outside without an audit event."""
    for module, name in (
        (os, "mkfifo"),
        (os, "mknod"),
        (posix, "mkfifo"),
        (posix, "mknod"),
        (_posixsubprocess, "fork_exec"),
    ):
        setattr(module, name, _refuse)


# Coverage with `sys.monitoring`.

_JUMPS_IF_TRUE = frozenset({"POP_JUMP_IF_TRUE", "POP_JUMP_IF_NOT_NONE"})
_JUMPS = _JUMPS_IF_TRUE | {"POP_JUMP_IF_FALSE", "POP_JUMP_IF_NONE", "FOR_ITER"}
# Instructions the compiler adds for cleanup; no source line has to reach them.
_PLUMBING = frozenset(
    "RESUME RERAISE COPY POP_EXCEPT END_FOR MAKE_CELL COPY_FREE_VARS "
    "RETURN_GENERATOR".split()
)
# A jump after one of these belongs to exception handling, not to a condition.
_HANDLER_TESTS = frozenset({"CHECK_EXC_MATCH", "CHECK_EG_MATCH", "WITH_EXCEPT_START"})


def _is_assertion(instruction: dis.Instruction) -> bool:
    """Whether the instruction begins the failing side of an `assert`."""
    return instruction.opname == "LOAD_ASSERTION_ERROR" or (
        instruction.opname == "LOAD_COMMON_CONSTANT"
        and instruction.argval is AssertionError
    )


def _fails_assertion(instructions: list[dis.Instruction], index: int) -> bool:
    """Whether one side of the jump leads straight to a failing `assert`."""
    after = index + 1
    while instructions[after].opname in ("NOT_TAKEN", "CACHE"):
        after += 1
    return _is_assertion(instructions[after]) or any(
        other.offset == instructions[index].argval and _is_assertion(other)
        for other in instructions
    )


def _without_assertions(code: CodeType) -> Iterator[dis.Instruction]:
    """The instructions but those that only a failing `assert` runs."""
    failing = False
    for instruction in dis.get_instructions(code):
        failing = failing or _is_assertion(instruction)
        if not failing:
            yield instruction
        elif instruction.opname == "RAISE_VARARGS":
            failing = False


def _code_key(code: CodeType) -> tuple:
    return (code.co_filename, code.co_qualname, code.co_firstlineno)


def _function_codes(code: CodeType) -> list[CodeType]:
    """The code objects inside a module that run when something is called."""
    found = []
    for constant in code.co_consts:
        if isinstance(constant, CodeType):
            # A class body runs at import time; its methods do not.
            if constant.co_flags & inspect.CO_OPTIMIZED:
                found.append(constant)
            found.extend(_function_codes(constant))
    return found


_OVERLOAD_MODULES = ("typing", "typing_extensions")


def _overload_names(tree: ast.Module) -> tuple[set[str], set[str]]:
    """The names that stand for `overload` and for a module that has it, and for
    nothing else anywhere in the file."""
    functions: set[str] = set()
    modules: set[str] = set()
    other: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            typed = node.level == 0 and node.module in _OVERLOAD_MODULES
            for alias in node.names:
                bound = alias.asname or alias.name
                (functions if typed and alias.name == "overload" else other).add(bound)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                bound = alias.asname or alias.name.partition(".")[0]
                (modules if alias.name in _OVERLOAD_MODULES else other).add(bound)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            other.add(node.name)
        elif isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
            other.add(node.id)
        elif isinstance(node, ast.arg):
            other.add(node.arg)
    return functions - other, modules - other


def _overload_bodies(source: bytes) -> list[tuple[str, int, int]]:
    """The declarations that `overload` of `typing` decorates, whose body never
    runs: the name, the first line of the definition and its last line."""
    tree = ast.parse(source)
    functions, modules = _overload_names(tree)

    def overloads(decorator: ast.expr) -> bool:
        if isinstance(decorator, ast.Name):
            return decorator.id in functions
        return (
            isinstance(decorator, ast.Attribute)
            and decorator.attr == "overload"
            and isinstance(decorator.value, ast.Name)
            and decorator.value.id in modules
        )

    return [
        (node.name, node.decorator_list[0].lineno, node.end_lineno or node.lineno)
        for node in ast.walk(tree)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        and any(map(overloads, node.decorator_list))
    ]


def _called_codes(module: CodeType, source: bytes) -> list[CodeType]:
    """The code objects `coverage` asks for."""
    declared = _overload_bodies(source)
    return [
        code
        for code in _function_codes(module)
        if not any(
            (code.co_name == name and code.co_firstlineno == first)
            or first < code.co_firstlineno <= last
            for name, first, last in declared
        )
    ]


class _Coverage:
    """Records the lines and jump directions that the calls reach."""

    def __init__(self, files: dict[str, str], targets: list[dict]) -> None:
        """Watches the source files, given as absolute path to relative name."""
        self._files = files
        self._targets = targets
        self._lines: set[tuple[str, int]] = set()
        self._jumps: set[tuple[tuple, int, int]] = set()
        self._at_import: set[tuple[str, int]] = set()
        self._jumps_at_import: set[tuple[tuple, int, int]] = set()
        monitoring = sys.monitoring
        tool = monitoring.COVERAGE_ID
        monitoring.use_tool_id(tool, "ts-repack")
        monitoring.register_callback(tool, monitoring.events.LINE, self._line)
        monitoring.register_callback(tool, monitoring.events.BRANCH, self._branch)
        monitoring.set_events(tool, monitoring.events.LINE | monitoring.events.BRANCH)

    def _line(self, code: CodeType, line: int) -> object:
        if code.co_filename in self._files:
            self._lines.add((code.co_filename, line))
        return sys.monitoring.DISABLE

    def _branch(self, code: CodeType, offset: int, destination: int) -> object:
        if code.co_filename not in self._files:
            return sys.monitoring.DISABLE
        self._jumps.add((_code_key(code), offset, destination))
        return None

    def imported(self) -> None:
        """Sets what the import ran apart from what the calls run."""
        self._at_import, self._lines = self._lines, set()
        self._jumps_at_import, self._jumps = self._jumps, set()
        sys.monitoring.restart_events()

    def measured_files(self) -> int:
        """How many source files are watched for the lines and jumps that run."""
        return len(self._files)

    def gaps(self) -> list[dict]:
        found: dict[tuple, dict] = {}
        texts = {}
        for path, file in self._files.items():
            with open(path, "rb") as source:
                texts[file] = source.read()
        trees = {file: ast.parse(text) for file, text in texts.items()}
        certain = shapes.certain_patterns(trees, self._targets)
        for path, file in self._files.items():
            text = texts[file]
            module = compile(text, path, "exec", dont_inherit=True)
            codes = _called_codes(module, text)
            unrun, ran = self._ran_functions(path, codes)
            one_sided = {
                line
                for line, _, _ in self._missed_branches(
                    path, codes, self._at_import, self._jumps_at_import, certain[file]
                )
            }
            for line in self._missed_lines(path, codes):
                found[file, line] = {
                    "target": "",
                    "file": file,
                    "line": line,
                    "what": "line",
                }
                if line in unrun:
                    found[file, line]["unrun"] = unrun[line]
                # The import has to have taken both sides of every condition there.
                if (path, line) in self._at_import and line not in ran | one_sided:
                    found[file, line]["atImport"] = True
            for line, column, side in self._missed_branches(
                path, codes, self._lines, self._jumps, certain[file]
            ):
                gap = {"target": "", "file": file, "line": line, "what": "branch"}
                gap["column"] = column
                if side is not None:
                    gap["side"] = side
                found[file, line, column, side] = gap
        return list(found.values())

    def _ran_functions(
        self, path: str, codes: list[CodeType]
    ) -> tuple[dict[int, dict], set[int]]:
        """The lines of the functions no call ran and the lines of those one did."""
        unrun: dict[int, dict] = {}
        ran: set[int] = set()
        # The innermost function comes last and names its lines.
        for code in codes:
            instructions = list(_without_assertions(code))
            lines = {
                instruction.positions.lineno
                for instruction in instructions
                if instruction.opname not in _PLUMBING
                and instruction.positions.lineno is not None
            }
            if any((path, line) in self._lines for line in lines):
                ran |= lines
            elif lines:
                named = {
                    "name": code.co_qualname,
                    "from": code.co_firstlineno,
                    "to": max(lines),
                }
                unrun.update(dict.fromkeys(lines, named))
        return unrun, ran

    def _missed_lines(self, path: str, codes: list[CodeType]) -> set[int]:
        expected = {
            instruction.positions.lineno
            for code in codes
            for instruction in _without_assertions(code)
            if instruction.opname not in _PLUMBING
            and instruction.positions.lineno is not None
        }
        return {line for line in expected if (path, line) not in self._lines}

    def _missed_branches(
        self,
        path: str,
        codes: list[CodeType],
        lines: set[tuple[str, int]],
        jumps: set[tuple[tuple, int, int]],
        certain: set[tuple],
    ) -> list[tuple[int, int, bool | None]]:
        """Conditions that have not been both true and false, with the side missed.
        Those at `certain` positions cannot be false and are asked for true only.
        """
        outcomes: dict[tuple, set[bool]] = collections.defaultdict(set)
        for code in codes:
            key = _code_key(code)
            instructions = list(dis.get_instructions(code))
            for index, jump in enumerate(instructions[:-1]):
                before = instructions[index - 1].opname if index else ""
                if jump.opname not in _JUMPS or before in _HANDLER_TESTS:
                    continue
                if _fails_assertion(instructions, index):
                    continue
                # A loop may test one condition twice; the source position joins them.
                seen = outcomes[key, jump.positions]
                fallthrough = instructions[index + 1].offset
                for other, offset, destination in jumps:
                    if other == key and offset == jump.offset:
                        jumped = destination != fallthrough
                        seen.add(jumped == (jump.opname in _JUMPS_IF_TRUE))
        found = []
        for (_, positions), seen in outcomes.items():
            wanted = {True} if tuple(positions) in certain else {True, False}
            if wanted - seen and (path, positions.lineno) in lines:
                side = next(iter(wanted - seen)) if seen else None
                found.append(
                    (positions.lineno, (positions.col_offset or 0) + 1, side)
                )
        return found


# Which code the calls run.

_STDLIB = sysconfig.get_paths()["stdlib"] + os.sep
_ENGINE = os.path.dirname(os.path.abspath(__file__)) + os.sep
_LEAVE_OUT = "leave this target out of the unit"


# The finders of the interpreter's own set-up, taken before the original is loaded.
# Every import asks them, also one that the standard library makes during a call.
_FINDERS = frozenset(
    spec.__code__.co_filename
    for spec in (getattr(finder, "find_spec", None) for finder in sys.meta_path)
    if hasattr(spec, "__code__")
)


def _from_library(code: CodeType) -> bool:
    name = code.co_filename
    if name in _FINDERS:
        return True
    if name.startswith(_STDLIB):
        parts = name[len(_STDLIB) :].split(os.sep)
        return not {"site-packages", "dist-packages"}.intersection(parts)
    return name.startswith(("<frozen ", _ENGINE))


def _generated(code: CodeType, namespace: dict) -> bool:
    """Whether `dataclasses` or `namedtuple` built the function."""
    return code.co_filename == "<string>" and (
        code.co_qualname.startswith("__create_fn__")
        or str(namespace.get("__name__", "")).startswith("namedtuple_")
    )


def _named(value: Any) -> str:
    code = getattr(value, "__code__", None)
    if isinstance(code, CodeType):
        return f"{code.co_qualname} at {code.co_filename}:{code.co_firstlineno}"
    module = getattr(value, "__module__", None) or getattr(value, "__self__", None)
    name = getattr(value, "__qualname__", type(value).__name__)
    compiled = " (compiled code, not Python)" if inspect.isbuiltin(value) else ""
    return f"{getattr(module, '__name__', module)}.{name}{compiled}"


class _Ran:
    """Watches which code objects start during the calls (engine.md 8)."""

    def __init__(self, root: str, paths: dict[str, str], traced: list[dict]) -> None:
        """`paths` maps the source files to their names, `traced` is per target."""
        self._root = root + os.sep
        self._paths = paths
        self._traced = {target["name"]: target for target in traced}
        self._target: str | None = None
        self._entry: tuple[str, int] = ("", 0)
        self._entered = False
        self._found: list[str] = []
        # The code of the source files that started during some call.
        self.started: set[tuple[str, int]] = set()
        self._on = False
        self._tool = sys.monitoring.PROFILER_ID
        sys.monitoring.use_tool_id(self._tool, "ts-repack-ran")
        sys.monitoring.register_callback(
            self._tool, sys.monitoring.events.PY_START, self._start
        )

    def _start(self, code: CodeType, offset: int) -> object:
        file = self._paths.get(code.co_filename)
        if file is not None:
            self.started.add((file, code.co_firstlineno))
        if (file, code.co_firstlineno) == self._entry and code.co_name != "<module>":
            # The target itself is watched in every call.
            self._entered = True
            return None
        if file is not None:
            read = self._traced[self._target]["read"]
            line = code.co_firstlineno
            if code.co_name == "<module>" or not any(
                source == file and first <= line <= last for source, first, last in read
            ):
                self._found.append(f"{file}:{line}")
        elif not _from_library(code) and not _generated(
            code, sys._getframe(1).f_globals
        ):
            place = f"{code.co_filename}:{code.co_firstlineno}"
            if code.co_filename.startswith(self._root):
                place += " (a file that source.files does not list)"
            self._found.append(place)
        return sys.monitoring.DISABLE

    def begin(self, name: str) -> None:
        if name != self._target:
            # What was seen for another target counts again for this one.
            sys.monitoring.restart_events()
            self._target = name
        traced = self._traced[name]
        self._entry = (traced["file"], traced["from"])
        self._entered = False
        self._found = []
        sys.monitoring.set_events(self._tool, sys.monitoring.events.PY_START)

    def end(self) -> None:
        sys.monitoring.set_events(self._tool, 0)

    def report(self, callee: Callable, returned: bool) -> list[str]:
        """What the last call did that reading the source does not cover."""
        details = [
            f"the call ran code that reading the source did not: {place}; {_LEAVE_OUT}"
            for place in self._found
        ]
        if returned and not self._entered:
            file, line = self._entry
            details.append(
                f"the body of the target at {file}:{line} did not run; in its place "
                f"is {_named(callee)}; {_LEAVE_OUT}"
            )
        return details

    def rebound(self, name: str, modules: dict[str, ModuleType]) -> list[str]:
        """The read functions that are no longer what their names stand for."""
        details = []
        paths = {file: path for path, file in self._paths.items()}
        for file, names, lines in self._traced[name]["defs"]:
            holder: Any = modules[file]
            for part in names[:-1]:
                holder = holder.__dict__.get(part)
            if not isinstance(holder, (ModuleType, type)):
                continue
            value = holder.__dict__.get(names[-1])
            if isinstance(value, (staticmethod, classmethod)):
                value = value.__func__
            code = getattr(value, "__code__", None)
            if value is None or (
                isinstance(value, FunctionType)
                and code.co_filename == paths[file]
                and code.co_firstlineno in lines
            ):
                continue
            details.append(
                f"{'.'.join(names)} is not the function defined at {file}:{lines[-1]}; "
                f"it is {_named(value)}; {_LEAVE_OUT}"
            )
        return details


# Loading and calling.


def _load_module(root: str, file: str) -> ModuleType:
    """Imports a source file under the name its path gives it."""
    path = os.path.join(root, file)
    parts = file.removesuffix(".py").split("/")
    if parts[-1] == "__init__" and len(parts) > 1:
        parts.pop()
    if all(part.isidentifier() for part in parts):
        module = importlib.import_module(".".join(parts))
        if os.path.realpath(getattr(module, "__file__", "") or "") == path:
            return module
    # The name is taken by another module or is no module name.
    name = f"_tsrepack_source_{'_'.join(parts)}"
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {file}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class _Capture:
    """Sends fd 1 and fd 2 to temporary files for the length of a block."""

    def __init__(self, folder: str) -> None:
        self._folder = folder

    def __enter__(self) -> "_Capture":
        self._streams = (sys.stdout, sys.stderr)
        self._saved = (os.dup(1), os.dup(2))
        self._files = (
            tempfile.TemporaryFile(dir=self._folder),
            tempfile.TemporaryFile(dir=self._folder),
        )
        for fd, file in enumerate(self._files, start=1):
            os.dup2(file.fileno(), fd)
        self.output = [b"", b""]
        return self

    def __exit__(self, *exc_info: object) -> None:
        for stream in (sys.stdout, sys.stderr, *self._streams):
            try:
                stream.flush()
            except (AttributeError, OSError, ValueError):
                # The original closed or replaced the stream.
                pass
        sys.stdout, sys.stderr = self._streams
        for fd, (saved, file) in enumerate(
            zip(self._saved, self._files, strict=True), start=1
        ):
            os.dup2(saved, fd)
            os.close(saved)
            with file:
                file.seek(0)
                self.output[fd - 1] = file.read()


class _Harness:
    """The loaded original and everything that watches it."""

    def __init__(self, request: dict) -> None:
        root = os.path.realpath(request["root"])
        sys.path.insert(0, root)
        paths = {os.path.join(root, file): file for file in request["files"]}
        self._sources = paths
        # The working folder is the only place the original may write to.
        self._scratch = os.path.realpath(os.getcwd())
        self._audit = _Audit(self._scratch, set(paths))
        _close_unaudited()
        sys.addaudithook(self._audit.hook)
        self._coverage = _Coverage(paths, request["targets"]) if request["coverage"] else None
        with _Capture(self._scratch):
            refused = len(self._audit.at_load)
            written = "".join(
                Path(path).read_text("utf-8", "replace") for path in paths
            )
            self._permanent = _Permanent(
                _imported_modules(root, request["files"]), written
            )
            # What those imports were refused counts when the original makes them.
            del self._audit.at_load[refused:]
            modules = {file: _load_module(root, file) for file in request["files"]}
        changed_by_load = self._permanent.changed()
        if self._coverage:
            self._coverage.imported()
        self._targets = {}
        for target in request["targets"]:
            callee = getattr(modules[target["file"]], target["name"], None)
            if not callable(callee):
                raise LookupError(
                    f"{target['file']} has no function named {target['name']}"
                )
            self._targets[target["name"]] = (target, callee, modules[target["file"]])
        self._state = _State(list(modules.values()), set(paths))
        self._modules = modules
        # Looked through right after the import: a later change shows in the pictures.
        self.judged: list[str] = []
        self.hidden: list[dict] = []
        self.compared = 0
        for asked in request.get("compare", []):
            self._look(asked, set(paths))
        for target in request["targets"]:
            for change in changed_by_load:
                self.hidden.append(
                    {
                        "target": target["name"],
                        "kind": "module-state",
                        "detail": f"loading the files: {change}",
                        "file": target["file"],
                        "line": 1,
                        "via": "runtime",
                    }
                )
        # Absent only when the worker is driven without the analysis.
        traced = request.get("traced")
        self._ran = None if traced is None else _Ran(root, paths, traced)
        self._paths = set(paths)

    def _look(self, asked: dict, files: set[str]) -> None:
        target, file, name = asked["target"], asked["file"], asked["name"]
        members = vars(self._modules[file]) if file in self._modules else {}
        what = (
            self._state.unseen(members[name])
            if name in members
            else "a value that cannot be read"
        )
        self.judged.append(f"{target} {file} {name}")
        if what is not None:
            detail = f"{name} holds {what}, whose state cannot be seen"
            self.hidden.append(
                {
                    "target": target,
                    "kind": "module-state",
                    "detail": detail,
                    "file": file,
                    "line": asked["line"],
                    "via": "runtime",
                }
            )

    def gaps(self) -> list[dict]:
        return self._coverage.gaps() if self._coverage else []

    def measured_files(self) -> int:
        return self._coverage.measured_files() if self._coverage else 0

    def watching(self) -> bool:
        return self._ran is not None

    def started(self) -> list[str] | None:
        """Where the code that ran during the calls starts, when it was watched."""
        if self._ran is None:
            return None
        return sorted(f"{file}:{line}" for file, line in self._ran.started)

    def call(self, name: str, encoded: list) -> tuple[dict, list[dict]]:
        """Calls a target; returns the observation and the runtime effects."""
        target, callee, module = self._targets[name]
        values: list = []
        for index, (param, argument) in enumerate(
            zip(target["params"], encoded, strict=True)
        ):
            try:
                values.append(
                    None if argument == _OMITTED else _decode(argument, param["type"])
                )
            except Unsupported as e:
                return _unsupported(f"args[{index}]", e), []
        try:
            return self._observe(target, callee, module, encoded, values)
        except MemoryError:
            return _failure("MemoryError", "") | {"limit": True}, []
        except RecursionError as e:
            return _failure("RecursionError", str(e)) | {"limit": True}, []

    def _observe(
        self,
        target: dict,
        callee: Callable,
        module: ModuleType,
        encoded: list,
        values: list,
    ) -> tuple[dict, list[dict]]:
        objects: dict[int, tuple[Any, list]] = {}
        # A value the declared type cannot carry is found before the original is called.
        try:
            before_args = _encode_args(target, encoded, values)
            _walk_args(
                target,
                encoded,
                values,
                lambda item, path: objects.setdefault(id(item), (item, path)),
            )
        except Unsupported as e:
            return _unsupported("args", e), []
        positional, named = _arguments(
            callee,
            encoded,
            values,
            lambda: _source_names(module.__file__ or "", target["name"]),
        )
        before_state = self._state.picture()
        returned: list = []
        raised: BaseException | None = None
        capture = _Capture(self._scratch)
        with capture:
            self._audit.seen = []
            if self._ran:
                self._ran.begin(target["name"])
            try:
                returned.append(callee(*positional, **named))
            except BaseException as e:  # noqa: BLE001 - whatever it raises is observed.
                raised = e
            finally:
                if self._ran:
                    self._ran.end()
                events, self._audit.seen = self._audit.seen, None
        effects = [
            {"target": target["name"], "kind": kind, "detail": detail}
            for kind, detail in [*self._audit.at_load, *events]
        ]
        self.compared += 1
        if self._state.picture() != before_state:
            effects.append(
                {
                    "target": target["name"],
                    "kind": "module-state",
                    "detail": f"a variable of {module.__name__} changed",
                }
            )
        effects += [
            {"target": target["name"], "kind": "module-state", "detail": change}
            for change in self._permanent.changed()
        ]
        name = target["name"]
        unread = []
        if self._ran:
            unread = self._ran.report(callee, raised is None)
            unread += self._ran.rebound(name, self._modules)
        effects += [
            {"target": name, "kind": "external", "detail": detail} for detail in unread
        ]
        for effect in effects:
            effect.update(file=target["file"], line=1, via="runtime")

        observation: dict = {"ok": raised is None}
        where = "value"
        try:
            if raised is None:
                observation["value"] = _encode(returned[0], target["returns"])
            else:
                observation["error"] = _error_of(raised, self._sources)
                if _from_limit(raised, self._paths):
                    observation["limit"] = True
            where = "args"
            after_args = _encode_args(target, encoded, values, ranged=False)
            identity = _identity(target, encoded, values, objects, returned)
        except Unsupported as e:
            return _unsupported(where, e), effects
        if _canonical(after_args) != _canonical(before_args):
            observation["argsAfter"] = after_args
        if identity:
            observation["identity"] = identity
        for stream, data in zip(("stdout", "stderr"), capture.output, strict=True):
            if data:
                observation[stream] = base64.b64encode(data).decode("ascii")
        return observation, effects


def _encode_args(
    target: dict, encoded: list, values: list, ranged: bool = True
) -> list:
    result = []
    for index, (param, argument) in enumerate(
        zip(target["params"], encoded, strict=True)
    ):
        if argument == _OMITTED:
            result.append(argument)
        else:
            result.append(
                _encode(values[index], param["type"], f"[{index}]", ranged=ranged)
            )
    return result


def _source_names(file: str, name: str) -> list[str]:
    """The positional parameters of the last `def` of the name outside functions and
    classes, as the source writes them.
    """
    with open(file, "rb") as source:
        pending: list[ast.AST] = [ast.parse(source.read(), file)]
    found: ast.FunctionDef | None = None
    while pending:
        node = pending.pop(0)
        if isinstance(node, ast.FunctionDef) and node.name == name:
            found = node
        elif not isinstance(node, (ast.FunctionDef, ast.ClassDef)):
            pending[:0] = ast.iter_child_nodes(node)
    if found is None:
        raise LookupError(f"{file} has no def of {name} to take parameter names from")
    return [a.arg for a in (*found.args.posonlyargs, *found.args.args)]


def _arguments(
    callee: Callable, encoded: list, values: list, written: Callable[[], list[str]]
) -> tuple[list, dict]:
    """Passes what follows the first omitted argument by name."""
    first = next(
        (i for i, argument in enumerate(encoded) if argument == _OMITTED), None
    )
    if first is None:
        return values, {}
    parameters = inspect.signature(callee).parameters.values()
    # A decorator that takes `*args` hands the names on to the function it wraps.
    if any(found.kind is found.VAR_POSITIONAL for found in parameters):
        names = written()
    else:
        names = [found.name for found in parameters]
    named = {
        names[i]: values[i]
        for i in range(first + 1, len(values))
        if encoded[i] != _OMITTED
    }
    return values[:first], named


def _from_limit(error: BaseException, paths: set[str]) -> bool:
    """Whether the interpreter ran out, rather than the original raising this."""
    if type(error) not in (MemoryError, RecursionError):
        return False
    last = error.__traceback__
    while last is not None and last.tb_next is not None:
        last = last.tb_next
    if last is None or last.tb_frame.f_code.co_filename not in paths:
        return True
    return not any(
        instruction.offset == last.tb_lasti and instruction.opname == "RAISE_VARARGS"
        for instruction in dis.get_instructions(last.tb_frame.f_code)
    )


def _rebuild(found: type, message: str) -> BaseException | None:
    """An exception of exactly the class `found` whose `str` is `message`, or None.
    `connect.py` raises with it what the recorder found it could make.
    """

    def bare() -> BaseException:
        # A constructor that asks for more than the message (`json.JSONDecodeError`).
        error = found.__new__(found)
        error.args = (message,)
        return error

    for make in (lambda: found(message), lambda: found(ast.literal_eval(message)), bare):
        try:
            error = make()
            if type(error) is found and str(error) == message:
                return error
        except Exception:
            # Whatever the class raises for these arguments, the next way is tried.
            continue
    return None


# What a class written in C or with `__slots__` keeps an attribute in.
_SLOT_TYPES = (GetSetDescriptorType, MemberDescriptorType)


def _file_of(module: ModuleType | None) -> str:
    path = getattr(module, "__file__", None)
    return os.path.realpath(path) if path else ""


def _attributes(error: BaseException) -> dict[str, Any]:
    """What an exception holds besides `args` and the chain it was raised in: the
    slots of its classes, the built-in ones included, and its `__dict__`.
    """
    found: dict[str, Any] = {}
    for base in type(error).__mro__:
        if base is BaseException or base is object:
            continue
        for name, slot in vars(base).items():
            if type(slot) in _SLOT_TYPES and not name.startswith("__"):
                with contextlib.suppress(AttributeError):
                    found[name] = slot.__get__(error)
    found.update(object.__getattribute__(error, "__dict__"))
    return found


def _alike(first: Any, second: Any) -> bool:
    """Whether a caller cannot tell two attributes apart. Objects are only themselves."""
    if first is second:
        return True
    kind = type(first)
    if kind is not type(second):
        return False
    if kind is tuple:
        return len(first) == len(second) and all(map(_alike, first, second))
    return kind in (bool, int, float, str, bytes) and repr(first) == repr(second)


def _lost(error: BaseException, made: BaseException) -> list[str]:
    """The names of the attributes that `made` does not have as `error` does."""
    before, after = _attributes(error), _attributes(made)
    return [
        name
        for name in {**before, **after}
        if name not in before
        or name not in after
        or not _alike(before[name], after[name])
    ]


def _class_of(error: BaseException, message: str, sources: dict[str, str]) -> dict:
    """Where `connect.py` can take the class of a raised exception from, and what an
    instance it makes there does not have.
    """
    cls = type(error)
    name = cls.__qualname__
    record: dict = {"name": name}
    if getattr(builtins, cls.__name__, None) is cls:
        record = {"name": cls.__name__, "module": "builtins"}
    else:
        module = sys.modules.get(str(cls.__module__))
        found: Any = module
        for step in name.split("."):
            found = getattr(found, step, None)
        path = _file_of(module)
        if found is cls and path in sources:
            record["file"] = sources[path]
        elif found is cls:
            record["module"] = cls.__module__
        else:
            record["hidden"] = True
    # `enable` refuses a class of the original with a constructor of its own, which is
    # not run here for that.
    own = any(
        ("__init__" in vars(base) or "__new__" in vars(base))
        and _file_of(sys.modules.get(str(base.__module__))) in sources
        for base in cls.__mro__
    )
    record["lost"] = []
    if not own:
        made = _rebuild(cls, message)
        if made is None:
            record["lossy"] = True
        else:
            record["lost"] = _lost(error, made)
    return record


def _error_of(error: BaseException, sources: dict[str, str]) -> dict:
    try:
        message = str(error)
    except Exception as e:  # noqa: BLE001 - the original's own `__str__` failed.
        message = f"<str() raised {type(e).__name__}>"
    return {
        "kind": type(error).__name__,
        "message": message,
        "class": _class_of(error, message, sources),
    }


def _failure(kind: str, message: str) -> dict:
    return {"ok": False, "error": {"kind": kind, "message": message}}


def _unsupported(where: str, error: Unsupported) -> dict:
    return {"ok": False, "unsupported": f"{where}{error.path}: {error.reason}"}


def main() -> None:
    """Answers requests until `end`; the only argument is the memory limit in MiB."""
    if sys.version_info < (3, 12):
        sys.exit("ts-repack needs python3 3.12 or newer")
    limit = int(sys.argv[1]) * 1024 * 1024
    requests = os.fdopen(os.dup(0), "rb")
    # The original must not read the requests.
    with open(os.devnull, "rb") as empty:
        os.dup2(empty.fileno(), 0)
    resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
    replies = os.fdopen(3, "wb")
    nonce = ""
    harness: _Harness | None = None

    def reply(body: dict) -> None:
        replies.write(json.dumps({"nonce": nonce, **body}).encode("ascii") + b"\n")
        replies.flush()

    for line in requests:
        request = json.loads(line)
        if request["op"] == "load":
            nonce = request["nonce"]
            try:
                harness = _Harness(request)
            except BaseException as e:  # noqa: BLE001 - reported to the engine.
                reply({"op": "error", "message": f"{type(e).__name__}: {e}"})
                continue
            reply({"op": "ready", "watching": harness.watching()})
        elif harness is None:
            raise RuntimeError(f"{request['op']!r} before a successful load")
        elif request["op"] == "call":
            try:
                observation, effects = harness.call(request["target"], request["args"])
            except Exception as e:  # noqa: BLE001 - a fault of the harness, not a result.
                reply({"op": "error", "message": f"{type(e).__name__}: {e}"})
                continue
            reply(
                {
                    "op": "result",
                    "id": request["id"],
                    "observation": observation,
                    "effects": effects,
                }
            )
        else:
            reply(
                {
                    "op": "done",
                    "gaps": harness.gaps(),
                    "files": harness.measured_files(),
                    "effects": harness.hidden,
                    "started": harness.started(),
                    "comparison": {
                        "judged": harness.judged,
                        "compared": harness.compared,
                    },
                }
            )
            break
    # Threads or exit handlers of the original must not keep the process alive.
    os._exit(0)


if __name__ == "__main__":
    main()
