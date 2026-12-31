"""What a module value is, and which uses of it are known to leave it as it was.

The rule is a list of reads that are known. A use that is not on the list is reported as
`module-state`, also when it happens to be harmless.
"""

import ast
from collections.abc import Callable, Iterable
from typing import NamedTuple


class Value(NamedTuple):
    """The family of a value and, for a container, what its parts are.

    Attributes:
        family: "scalar", "pattern", "callable", "tuple", "frozenset", "list", "dict",
            "defaultdict", "set", "bytearray", "mixed" (one of several containers)
            or "unknown".
        item: The value of the parts; None for a value without known parts.
    """

    family: str
    item: "Value | None" = None


SCALAR = Value("scalar")
PATTERN = Value("pattern")
CALLABLE = Value("callable")
UNKNOWN = Value("unknown")
# A class made by `collections.namedtuple`, whose `_make` only builds an instance.
NAMEDTUPLE = Value("namedtuple")

_ATOMS = frozenset({"scalar", "pattern", "callable", "namedtuple"})
_FIXED = frozenset({"tuple", "frozenset"})
_KEYED = frozenset({"dict", "defaultdict"})


def immutable(value: Value) -> bool:
    """Whether nothing reachable from the value can change."""
    if value.family in _ATOMS:
        return True
    return value.family in _FIXED and (value.item is None or immutable(value.item))


def flat(value: Value) -> bool:
    """Whether only the value itself can change, not its parts."""
    if value.family == "unknown":
        return False
    return value.item is None or immutable(value.item)


def join(values: Iterable[Value]) -> Value | None:
    """One value that stands for all of them; None for no values."""
    found = list(dict.fromkeys(values))
    if not found:
        return None
    if len(found) == 1:
        return found[0]
    if all(map(immutable, found)):
        return SCALAR
    families = {value.family for value in found}
    # Indexing a defaultdict changes it, so it cannot hide among other containers.
    if "unknown" in families or (len(families) > 1 and "defaultdict" in families):
        return UNKNOWN
    items = [value.item for value in found if value.item is not None]
    return Value(families.pop() if len(families) == 1 else "mixed", join(items))


def element(value: Value) -> Value:
    """What iterating over the value gives; a dictionary gives its keys."""
    if value.family == "scalar" or value.family in _KEYED:
        return SCALAR
    if value.family == "unknown":
        return UNKNOWN
    return value.item or SCALAR


# Methods that neither change their object nor keep hold of it.

_SET_READERS = frozenset(
    "union intersection difference symmetric_difference issubset issuperset "
    "isdisjoint copy".split()
)
_DICT_READERS = frozenset("get keys values items copy most_common total".split())
_PATTERN_READERS = frozenset(
    "match fullmatch search sub subn findall finditer split".split()
)
_READERS = {
    "dict": _DICT_READERS,
    "defaultdict": _DICT_READERS,
    "list": frozenset("index count copy".split()),
    "tuple": frozenset("index count".split()),
    "set": _SET_READERS,
    "frozenset": _SET_READERS,
    "bytearray": frozenset(
        "decode hex count index find split copy startswith endswith".split()
    ),
}


def _method_result(value: Value, name: str) -> Value:
    """What a reader method of a container with mutable parts returns."""
    part = value.item or SCALAR
    if name == "get":
        return part
    if name == "most_common":
        return Value("list", Value("tuple", SCALAR))
    if name == "values":
        return Value("list", part)
    if name == "items":
        return Value("list", Value("tuple", part))
    if name in ("keys", "index", "count", "total"):
        return SCALAR
    return value


# Methods that change their object. A call of one is a change, whatever else is known.
_MUTATORS = frozenset(
    "append extend insert remove pop popitem clear sort reverse add discard update "
    "setdefault difference_update intersection_update symmetric_difference_update "
    "appendleft popleft extendleft rotate subtract move_to_end write writelines".split()
)


# Calls that keep none of their arguments.

# These answer about a value without handing out its parts.
_INSPECTS = frozenset(
    "len any all str repr isinstance print hash bool int float format json.dumps".split()
)
# These hand out parts, which is harmless when no part can change.
_PART_READERS = frozenset(
    "sorted sum min max enumerate zip reversed iter map filter list tuple set dict "
    "frozenset bytes bytearray divmod abs round next copy.copy copy.deepcopy "
    "collections.Counter collections.deque collections.OrderedDict functools.reduce "
    "random.choice random.choices random.sample heapq.nlargest heapq.nsmallest".split()
)
_PART_MODULES = ("itertools.", "bisect.bisect", "statistics.")
# Methods of other objects that copy the parts of an argument.
_COPYING_METHODS = frozenset(
    "extend update join union intersection difference issubset issuperset isdisjoint "
    "symmetric_difference startswith endswith fromkeys writelines format format_map "
    "translate".split()
)


def written(node: ast.expr) -> bool:
    """Whether the expression, or a part of it, is assigned or deleted."""
    while True:
        assignable = isinstance(node, (ast.Attribute, ast.Subscript, ast.Name))
        if assignable and not isinstance(node.ctx, ast.Load):
            return True
        parent = node.parent
        if isinstance(parent, ast.AugAssign) and parent.target is node:
            return True
        if not (
            isinstance(parent, (ast.Attribute, ast.Subscript)) and parent.value is node
        ):
            return False
        node = parent


class Use:
    """One use of a shared value, followed until it is known to be a read."""

    def __init__(
        self,
        resolve: Callable[[ast.expr], str],
        state: Callable[[str], None],
        compare: Callable[[str], None] | None = None,
    ) -> None:
        """Takes the name a callee stands for and where to report to.

        `state` takes a sure change. `compare` takes a use that may only read,
        which comparing the value around the calls can settle; without it such a
        use is reported as a change.
        """
        self._resolve = resolve
        self._state = state
        self._unsure = compare or state

    def check(self, expression: ast.expr, value: Value) -> None:
        """Reports the use unless it is a read."""
        if written(expression):
            self._state("is changed")
            return
        while not immutable(value):
            parent = expression.parent
            if isinstance(parent, ast.Subscript) and parent.value is expression:
                if value.family in ("defaultdict", "unknown"):
                    self._unsure("is indexed, which may insert a default")
                    return
                if not isinstance(parent.slice, ast.Slice):
                    known = value.family != "callable"
                    value = (value.item or SCALAR) if known else UNKNOWN
                expression = parent
            elif isinstance(parent, ast.Attribute) and parent.value is expression:
                call = parent.parent
                reader = parent.attr in _READERS.get(value.family, ())
                if isinstance(call, ast.Call) and call.func is parent:
                    if not reader:
                        sure = parent.attr in _MUTATORS
                        report = self._state if sure else self._unsure
                        report(f"is called through .{parent.attr}()")
                        return
                    if flat(value):
                        return
                    value, expression = _method_result(value, parent.attr), call
                elif reader and flat(value) and self._is_argument(parent):
                    # A bound reader such as `key=RANK.get`.
                    return
                else:
                    sure = parent.attr.startswith("__")
                    report = self._state if sure else self._unsure
                    report(f"hands out .{parent.attr}")
                    return
            else:
                self._escape(expression, value)
                return
        parent = expression.parent
        if value.family in ("callable", "namedtuple") and isinstance(
            parent, ast.Attribute
        ):
            call = parent.parent
            made = isinstance(call, ast.Call) and call.func is parent
            if not (value.family == "namedtuple" and parent.attr == "_make" and made):
                self._unsure(f"is used through .{parent.attr}")

    def _is_argument(self, node: ast.expr) -> bool:
        parent = node.parent
        return isinstance(parent, ast.keyword) or (
            isinstance(parent, ast.Call) and parent.func is not node
        )

    def _escape(self, expression: ast.expr, value: Value) -> None:
        """Follows a value that can change to whatever receives it."""
        parent = expression.parent
        if isinstance(parent, ast.Call) and parent.func is expression:
            if value.family != "callable":
                self._unsure("is called")
        elif isinstance(parent, (ast.Compare, ast.UnaryOp, ast.FormattedValue)):
            return
        elif isinstance(parent, (ast.Expr, ast.Slice, ast.Subscript, ast.Assert)):
            return
        elif isinstance(parent, (ast.If, ast.While, ast.IfExp)) and (
            parent.test is expression
        ):
            return
        elif isinstance(parent, (ast.BoolOp, ast.IfExp)):
            self.check(parent, value)
        elif isinstance(parent, ast.BinOp):
            if not flat(value):
                self.check(parent, value)
        elif isinstance(parent, (ast.For, ast.comprehension, ast.Starred)):
            if not (flat(value) or value.family in _KEYED):
                self._unsure("hands out its elements")
        elif isinstance(parent, ast.Dict) and self._is_unpacked(parent, expression):
            if not flat(value):
                self._unsure("hands out its elements")
        elif isinstance(parent, ast.Call):
            self._passed(parent, value)
        elif isinstance(parent, ast.Assign) and self._unpacks(parent, value):
            return
        elif isinstance(parent, ast.keyword):
            if isinstance(parent.parent, ast.Call):
                self._passed(parent.parent, value)
        else:
            self._unsure("leaves through an alias or a return")

    def _unpacks(self, assignment: ast.Assign, value: Value) -> bool:
        """`low, high = BOUNDS`, which only takes parts that cannot change."""
        return flat(value) and all(
            isinstance(target, (ast.Tuple, ast.List)) for target in assignment.targets
        )

    def _is_unpacked(self, display: ast.Dict, expression: ast.expr) -> bool:
        return any(
            key is None and item is expression
            for key, item in zip(display.keys, display.values, strict=True)
        )

    def _passed(self, call: ast.Call, value: Value) -> None:
        callee = self._resolve(call.func)
        if callee in _INSPECTS or callee.startswith("math."):
            return
        # The keys of a dictionary are immutable, whatever its values are.
        keys_only = value.family in _KEYED and callee in (
            "sorted",
            "list",
            "set",
            "tuple",
            "frozenset",
            "iter",
            "reversed",
        )
        copies = callee in _PART_READERS or callee.startswith(_PART_MODULES)
        if not copies and isinstance(call.func, ast.Attribute):
            copies = call.func.attr in _COPYING_METHODS
        if not (keys_only or (copies and flat(value))):
            self._unsure(f"is passed to {callee or 'a call'}")


# What a module-level expression makes.

_SCALAR_CALLS = frozenset(
    "abs bool bytes chr divmod float format hash hex int len oct ord pow range repr "
    "round str decimal.Decimal fractions.Fraction datetime.date datetime.datetime "
    "datetime.time datetime.timedelta datetime.timezone".split()
)
# A path is a string, or a pair of strings, so nothing in it can change.
_SCALAR_MODULES = ("math.", "os.path.", "posixpath.")
_CONTAINER_CALLS = {
    "list": "list",
    "sorted": "list",
    "tuple": "tuple",
    "set": "set",
    "frozenset": "frozenset",
    "collections.deque": "list",
    "bytearray": "bytearray",
}
_MAPPING_CALLS = frozenset({"dict", "collections.OrderedDict", "collections.Counter"})
# These make a class or a getter that keeps no state of its own.
MADE_CODE = frozenset(
    "collections.namedtuple typing.NamedTuple typing.NewType typing.TypeVar "
    "operator.itemgetter operator.attrgetter operator.methodcaller".split()
)
_SPLITS = frozenset({"split", "rsplit", "splitlines", "partition", "rpartition"})
_CONSTANTS = frozenset(
    "math.pi math.e math.tau math.inf math.nan sys.maxsize sys.maxunicode".split()
)
_FUNCTION_MODULES = ("math.", "operator.", "builtins.")

Lookup = Callable[[str], Value]


class Maker:
    """Reads off an expression the value it makes, without running anything."""

    def __init__(
        self,
        lookup: Lookup,
        resolve: Callable[[ast.expr], str],
        attribute: Callable[[ast.Attribute], Value | None] | None = None,
    ) -> None:
        """Takes the value of a module name and the name a callee stands for, and
        may take the value of an attribute, or None to leave it to the reading.
        """
        self._lookup = lookup
        self._resolve = resolve
        self._told = attribute

    def value(self, node: ast.expr | None, local: dict[str, Value]) -> Value:
        """The value of the expression; `local` holds comprehension variables."""
        if node is None:
            return UNKNOWN
        if isinstance(node, (ast.Constant, ast.JoinedStr, ast.Compare, ast.UnaryOp)):
            return SCALAR
        if isinstance(node, ast.Lambda):
            return CALLABLE
        if isinstance(node, ast.Name):
            return local.get(node.id) or self._lookup(node.id)
        if isinstance(node, (ast.Tuple, ast.List, ast.Set)):
            families = {ast.Tuple: "tuple", ast.List: "list", ast.Set: "set"}
            parts = self._parts(node.elts, local)
            return Value(families[type(node)], join(parts))
        if isinstance(node, ast.Dict):
            return self._dict(node, local)
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp)):
            return self._comprehension(node, local)
        if isinstance(node, ast.BinOp):
            return self._operation(node, local)
        if isinstance(node, ast.IfExp):
            return join([self.value(node.body, local), self.value(node.orelse, local)])
        if isinstance(node, ast.Call):
            return self._call(node, local)
        if isinstance(node, ast.Subscript):
            source = self.value(node.value, local)
            return UNKNOWN if source.family == "unknown" else source.item or SCALAR
        if isinstance(node, ast.Attribute):
            return self._attribute(node)
        return UNKNOWN

    def _parts(self, nodes: list, local: dict[str, Value]) -> list[Value]:
        return [
            element(self.value(node.value, local))
            if isinstance(node, ast.Starred)
            else self.value(node, local)
            for node in nodes
        ]

    def _dict(self, node: ast.Dict, local: dict[str, Value]) -> Value:
        parts = []
        for key, item in zip(node.keys, node.values, strict=True):
            made = self.value(item, local)
            parts.append(made if key is not None else made.item or SCALAR)
        return Value("dict", join(parts))

    def _comprehension(
        self,
        node: ast.ListComp | ast.SetComp | ast.DictComp,
        local: dict[str, Value],
    ) -> Value:
        local = dict(local)
        for generator in node.generators:
            made = element(self.value(generator.iter, local))
            # Unpacking a tuple of immutable parts gives immutable names.
            part = SCALAR if immutable(made) else UNKNOWN
            for name in ast.walk(generator.target):
                if isinstance(name, ast.Name):
                    local[name.id] = part
        if isinstance(node, ast.DictComp):
            return Value("dict", self.value(node.value, local))
        family = "list" if isinstance(node, ast.ListComp) else "set"
        return Value(family, self.value(node.elt, local))

    def _operation(self, node: ast.BinOp, local: dict[str, Value]) -> Value:
        left = self.value(node.left, local)
        right = self.value(node.right, local)
        if left.family == right.family == "scalar":
            return SCALAR
        if "unknown" in (left.family, right.family):
            return UNKNOWN
        if isinstance(node.op, ast.Mult):
            return right if left.family == "scalar" else left
        if left.family == "scalar":
            return SCALAR
        items = [side.item for side in (left, right) if side.item is not None]
        return Value(left.family, join(items))

    def _attribute(self, node: ast.Attribute) -> Value:
        if self._told and (told := self._told(node)) is not None:
            return told
        dotted = self._resolve(node)
        if dotted in _CONSTANTS or dotted.startswith("string."):
            return SCALAR
        if dotted.startswith(_FUNCTION_MODULES) or dotted.startswith("str."):
            return CALLABLE
        source = self.value(node.value, {})
        if source.family == "pattern" and node.attr in _PATTERN_READERS:
            return CALLABLE
        return UNKNOWN

    def _call(self, node: ast.Call, local: dict[str, Value]) -> Value:
        callee = self._resolve(node.func)
        arguments = self._parts(node.args, local)
        if callee in _SCALAR_CALLS or callee.startswith(_SCALAR_MODULES):
            return SCALAR
        if callee == "re.compile":
            return PATTERN
        if callee == "str.maketrans":
            return Value("dict", SCALAR)
        if callee in ("bytes.maketrans", "bytearray.maketrans"):
            return SCALAR
        if callee == "collections.namedtuple":
            return NAMEDTUPLE
        if callee == "dict.fromkeys":
            return Value("dict", arguments[1] if len(arguments) > 1 else SCALAR)
        if callee in MADE_CODE:
            return CALLABLE
        if callee == "collections.defaultdict":
            return Value("defaultdict", UNKNOWN)
        if callee in ("enumerate", "zip"):
            parts = [element(argument) for argument in arguments]
            return Value("list", Value("tuple", join(parts)))
        if callee in _CONTAINER_CALLS:
            item = element(arguments[0]) if arguments else None
            return Value(_CONTAINER_CALLS[callee], item)
        if callee in _MAPPING_CALLS:
            return self._mapping(node, arguments, local)
        if callee in ("min", "max", "sum"):
            return join(map(element, arguments)) or SCALAR
        if isinstance(node.func, ast.Attribute):
            source = self.value(node.func.value, local)
            if source.family == "scalar":
                split = node.func.attr in _SPLITS
                return Value("list", SCALAR) if split else SCALAR
            if node.func.attr in _READERS.get(source.family, ()):
                return _method_result(source, node.func.attr)
        return UNKNOWN

    def _mapping(
        self, node: ast.Call, arguments: list[Value], local: dict[str, Value]
    ) -> Value:
        parts = [self.value(keyword.value, local) for keyword in node.keywords]
        if arguments:
            source = arguments[0]
            if source.family in _KEYED:
                parts.append(source.item or SCALAR)
            else:
                pair = element(source)
                if source.family != "scalar":
                    parts.append(pair.item or SCALAR)
        return Value("dict", join(parts))
