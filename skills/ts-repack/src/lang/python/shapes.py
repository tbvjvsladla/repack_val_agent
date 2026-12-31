"""The checks of `match` patterns that cannot fail (engine.md 7.1, coverage).

The compiler jumps when a subject is no sequence, has another length, lacks a key or
is of another class. Where the declared type of a parameter or the written subject
settles such a check, no input takes its false side.
"""

import ast
import builtins
from collections.abc import Iterator
from typing import NamedTuple

_FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
# The built-in classes whose pattern takes the subject itself as its one argument.
_SELF_MATCHING = frozenset(
    "bool bytearray bytes dict float frozenset int list set str tuple".split()
)
_NO_NONE = type(None)


class _Shape(NamedTuple):
    """One of the forms a value may take.

    Attributes:
        classes: The classes the value may be an instance of exactly.
        items: The shapes of the items of a sequence of a known length.
        each: The shapes of the items of a sequence of any length.
        fields: The shapes under the keys a mapping is sure to have.
    """

    classes: tuple[type, ...]
    items: tuple | None = None
    each: tuple | None = None
    fields: dict | None = None


# A value is one of the shapes of a tuple of them; an empty tuple says nothing.
_Shapes = tuple[_Shape, ...]
_Position = tuple[int, int, int, int]

_PLAIN = {
    "int": int,
    "bigint": int,
    "string": str,
    "bool": bool,
    "null": _NO_NONE,
    "undefined": _NO_NONE,
}


def _declared(decl: dict) -> _Shapes:
    """The shapes of the values the worker makes of a declared type."""
    kind = decl["kind"]
    if kind in _PLAIN:
        return (_Shape((_PLAIN[kind],)),)
    if kind == "bytes":
        return (_Shape((bytearray if decl.get("mutable") else bytes,)),)
    if kind == "literal" and type(decl["value"]) in (str, bool):
        return (_Shape((type(decl["value"]),)),)
    if kind == "list":
        made = tuple if decl.get("tuple") else list
        return (_Shape((made,), each=_declared(decl["items"])),)
    if kind == "tuple":
        return (_Shape((tuple,), items=tuple(map(_declared, decl["items"]))),)
    if kind == "record":
        required = {
            field["name"]: _declared(field["type"])
            for field in decl["fields"]
            if not field.get("optional")
        }
        return (_Shape((dict,), fields=required),)
    if kind in ("object", "dict"):
        return (_Shape((dict,), fields={}),)
    if kind == "set":
        return (_Shape((frozenset if decl.get("frozen") else set,)),)
    if kind == "union":
        arms = [_declared(arm) for arm in decl["anyOf"]]
        return tuple(s for arm in arms for s in arm) if all(arms) else ()
    # A `float` may be handed an `int`.
    return ()


def _holds_fields(shapes: _Shapes) -> bool:
    """Whether a record with required fields is among the shapes or in them."""
    return any(
        bool(shape.fields)
        or any(map(_holds_fields, shape.items or ()))
        or _holds_fields(shape.each or ())
        for shape in shapes
    )


def _written(node: ast.expr, params: dict[str, _Shapes]) -> _Shapes:
    """The shapes of an expression of a subject, as far as it is written out."""
    if isinstance(node, (ast.Tuple, ast.List)):
        if any(isinstance(item, ast.Starred) for item in node.elts):
            return ()
        items = tuple(_written(item, params) for item in node.elts)
        return (_Shape((tuple if isinstance(node, ast.Tuple) else list,), items),)
    if isinstance(node, ast.Dict):
        if not all(isinstance(key, ast.Constant) for key in node.keys):
            return ()
        pairs = zip(node.keys, node.values, strict=True)
        fields = {key.value: _written(value, params) for key, value in pairs}
        return (_Shape((dict,), fields=fields),)
    if isinstance(node, ast.Constant):
        return (_Shape((type(node.value),)),)
    if isinstance(node, ast.Name):
        return params.get(node.id, ())
    return ()


class _Patterns:
    """Collects the positions of the patterns whose checks cannot fail."""

    def __init__(self, rebound: set[str]) -> None:
        """`rebound` holds the names the file binds, which hide a built-in."""
        self.certain: set[_Position] = set()
        self._rebound = rebound

    def look(self, pattern: ast.pattern, shapes: _Shapes) -> None:
        """Judges a pattern that is tried on a value of one of the shapes."""
        if isinstance(pattern, ast.MatchAs):
            if pattern.pattern:
                self.look(pattern.pattern, shapes)
        elif isinstance(pattern, ast.MatchOr):
            for alternative in pattern.patterns:
                self.look(alternative, shapes)
        elif isinstance(pattern, ast.MatchSequence):
            self._sequence(pattern, shapes)
        elif isinstance(pattern, ast.MatchMapping):
            self._mapping(pattern, shapes)
        elif isinstance(pattern, ast.MatchClass):
            self._class(pattern, shapes)

    def _keep(self, pattern: ast.pattern, never_fails: bool) -> None:
        if never_fails:
            position = (
                pattern.lineno,
                pattern.end_lineno,
                pattern.col_offset,
                pattern.end_col_offset,
            )
            self.certain.add(position)

    def _sequence(self, pattern: ast.MatchSequence, shapes: _Shapes) -> None:
        parts = pattern.patterns
        stars = [i for i, p in enumerate(parts) if isinstance(p, ast.MatchStar)]
        least = len(parts) - len(stars)

        def fits(shape: _Shape) -> bool:
            if shape.items is None:
                return shape.each is not None
            length = len(shape.items)
            return length >= least if stars else length == least

        def surely(shape: _Shape) -> bool:
            # Of a sequence of any length only `[*name]` asks nothing of the length.
            return fits(shape) and (shape.items is not None or (stars and not least))

        self._keep(pattern, bool(shapes) and all(map(surely, shapes)))
        matching = [shape for shape in shapes if fits(shape)]
        for index, part in enumerate(parts):
            if isinstance(part, ast.MatchStar):
                continue
            # A position counts from the end once a star stands before it.
            behind = stars and index > stars[0]
            place = index - len(parts) if behind else index
            held: list[_Shapes] = [
                shape.each if shape.items is None else shape.items[place]
                for shape in matching
            ]
            known = shapes and all(held)
            self.look(part, tuple(s for one in held for s in one) if known else ())

    def _mapping(self, pattern: ast.MatchMapping, shapes: _Shapes) -> None:
        keys = [k.value for k in pattern.keys if isinstance(k, ast.Constant)]
        constant = len(keys) == len(pattern.keys)

        def surely(shape: _Shape) -> bool:
            return shape.fields is not None and all(k in shape.fields for k in keys)

        self._keep(pattern, constant and bool(shapes) and all(map(surely, shapes)))
        matching = [shape for shape in shapes if shape.fields is not None]
        for key, part in zip(pattern.keys, pattern.patterns, strict=True):
            name = key.value if isinstance(key, ast.Constant) else None
            held = [shape.fields.get(name, ()) for shape in matching]
            known = shapes and all(held)
            self.look(part, tuple(s for one in held for s in one) if known else ())

    def _class(self, pattern: ast.MatchClass, shapes: _Shapes) -> None:
        name = pattern.cls.id if isinstance(pattern.cls, ast.Name) else None
        plain = (
            name in _SELF_MATCHING
            and not self._rebound & {name, "*"}
            and len(pattern.patterns) <= 1
            and not pattern.kwd_patterns
        )
        if plain:
            wanted = getattr(builtins, name)
            sure = all(issubclass(c, wanted) for s in shapes for c in s.classes)
            self._keep(pattern, bool(shapes) and sure)
        for part in [*pattern.patterns, *pattern.kwd_patterns]:
            self.look(part, shapes if plain else ())


def _bound_names(node: ast.AST) -> Iterator[str]:
    """The names that the node or anything in it binds or deletes."""
    for child in ast.walk(node):
        if isinstance(child, ast.Name) and not isinstance(child.ctx, ast.Load):
            yield child.id
        elif isinstance(child, (*_FUNCTIONS, ast.ClassDef)):
            yield child.name
        elif isinstance(child, ast.arg):
            yield child.arg
        elif isinstance(child, ast.alias):
            yield child.asname or child.name.partition(".")[0]
        elif isinstance(child, (ast.ExceptHandler, ast.MatchAs, ast.MatchStar)):
            if child.name:
                yield child.name
        elif isinstance(child, ast.MatchMapping) and child.rest:
            yield child.rest
        elif isinstance(child, (ast.Global, ast.Nonlocal)):
            yield from child.names


def _of_all(node: ast.AST) -> ast.AST | None:
    """What a statement of `__all__` puts in it, which names no function to call."""
    if isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
        targets = getattr(node, "targets", None) or [node.target]
        return node.value if any(map(_is_all, targets)) else None
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
        adds = node.func.attr in ("append", "extend")
        return node if adds and _is_all(node.func.value) else None
    return None


def _is_all(node: ast.expr) -> bool:
    return isinstance(node, ast.Name) and node.id == "__all__"


def _written_names(tree: ast.Module) -> Iterator[str]:
    """Every place a function could be referred to by."""
    listed = {
        id(part)
        for node in ast.walk(tree)
        if (put := _of_all(node)) is not None
        for part in ast.walk(put)
        if isinstance(part, ast.Constant)
    }
    for node in ast.walk(tree):
        if id(node) in listed:
            continue
        if isinstance(node, ast.Name):
            yield node.id
        elif isinstance(node, ast.Attribute):
            yield node.attr
        elif isinstance(node, ast.alias):
            yield node.name
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            yield node.value


def _only_read(function: ast.AST, name: str) -> bool:
    """Whether nothing can take a key out of a record the parameter holds: it is
    only matched on and read by subscript, and so is what the patterns take.
    """
    names = {name}
    subjects: set[int] = set()
    for node in ast.walk(function):
        if isinstance(node, ast.Match) and getattr(node.subject, "id", None) == name:
            subjects.add(id(node.subject))
            names.update(n for case in node.cases for n in _bound_names(case.pattern))
    # What is compared, computed with or given back stays as it is.
    read = {
        id(child)
        for node in ast.walk(function)
        if isinstance(node, (ast.Compare, ast.BinOp, ast.Return))
        for child in ast.iter_child_nodes(node)
    }
    keyed = {
        id(node.value)
        for node in ast.walk(function)
        if isinstance(node, ast.Subscript) and id(node) in read
    }
    return all(
        id(node) in subjects | keyed or (node.id != name and id(node) in read)
        for node in ast.walk(function)
        if isinstance(node, ast.Name) and node.id in names
    )


def _parameters(
    function: ast.FunctionDef, target: dict, referred: set[str]
) -> dict[str, _Shapes]:
    """The shapes the declared types give to the parameters of a target."""
    if function.decorator_list or function.name in referred:
        return {}
    arguments = function.args
    positional = [*arguments.posonlyargs, *arguments.args]
    required = positional[: len(positional) - len(arguments.defaults)]
    rebound = {name for part in function.body for name in _bound_names(part)}
    found = {}
    for argument, param in zip(required, target["params"], strict=False):
        if param.get("optional") or argument.arg in rebound:
            continue
        shapes = _declared(param["type"])
        if not _holds_fields(shapes) or _only_read(function, argument.arg):
            found[argument.arg] = shapes
    return found


def _may_change(match: ast.Match) -> bool:
    """Whether a guard may change the subject before a later pattern is tried."""
    return any(
        isinstance(node, (ast.Call, ast.NamedExpr))
        for case in match.cases
        if case.guard
        for node in ast.walk(case.guard)
    )


def _mutable(shapes: _Shapes) -> bool:
    return any(
        list in shape.classes
        or dict in shape.classes
        or any(map(_mutable, shape.items or ()))
        for shape in shapes
    )


def certain_patterns(
    trees: dict[str, ast.Module], targets: list[dict]
) -> dict[str, set[_Position]]:
    """For each file, where the patterns stand whose checks no input can fail."""
    # The names of the definitions themselves are no reference.
    referred = {name for tree in trees.values() for name in _written_names(tree)}
    found = {}
    for file, tree in trees.items():
        patterns = _Patterns({name for name in _bound_names(tree)})
        of_file = {t["name"]: t for t in targets if t["file"] == file}
        params: dict[int, dict[str, _Shapes]] = {}
        for statement in tree.body:
            target = of_file.get(getattr(statement, "name", None))
            if target and isinstance(statement, ast.FunctionDef):
                given = _parameters(statement, target, referred)
                # A nested function has parameters and locals of its own.
                pending: list[ast.AST] = list(statement.body)
                while pending:
                    node = pending.pop()
                    if isinstance(node, ast.Match):
                        params[id(node)] = given
                    if not isinstance(node, (*_FUNCTIONS, ast.ClassDef, ast.Lambda)):
                        pending.extend(ast.iter_child_nodes(node))
        for node in ast.walk(tree):
            if not isinstance(node, ast.Match):
                continue
            shapes = _written(node.subject, params.get(id(node), {}))
            if _may_change(node) and _mutable(shapes):
                continue
            for case in node.cases:
                patterns.look(case.pattern, shapes)
        found[file] = patterns.certain
    return found
