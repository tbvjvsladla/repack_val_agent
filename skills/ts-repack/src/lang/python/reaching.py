"""The assignment of a local name that a use of it certainly sees
(engine.md section 10): the nearest one before it in its block or a block
around it, with no branch or loop between. Where there is none, every value the
name was ever given may be there.
"""

import ast
from typing import NamedTuple

_FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
_SCOPES = (*_FUNCTIONS, ast.Lambda, ast.ClassDef)
_BLOCKS = ("body", "orelse", "finalbody")
_LOOPS = (ast.For, ast.AsyncFor, ast.While, ast.Match)


class _Writes(NamedTuple):
    """The places where a function gives one name a value.

    Attributes:
        count: Their number.
        around: The ids of the writes and of every node around one.
        closure: Whether a nested function writes the name too.
        nodes: The writes.
    """

    count: int
    around: set[int]
    closure: bool
    nodes: list[ast.AST]


def _bound(node: ast.AST) -> list[str]:
    """The names the node itself gives a value."""
    if isinstance(node, ast.Name):
        return [] if isinstance(node.ctx, ast.Load) else [node.id]
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        return [a.asname or a.name.split(".")[0] for a in node.names]
    name = getattr(node, "name", None) or getattr(node, "rest", None)
    return [name] if isinstance(name, str) else []


def _augmented(node: ast.AST) -> bool:
    parent = getattr(node, "parent", None)
    return isinstance(parent, ast.AugAssign) and parent.target is node


def parameters(function: ast.AST) -> list[str]:
    """The names a function gets from its caller."""
    signature = getattr(function, "args", None)
    if signature is None:
        return []
    named = [*signature.posonlyargs, *signature.args, *signature.kwonlyargs]
    rest = [signature.vararg, signature.kwarg]
    return [argument.arg for argument in [*named, *rest] if argument]


def _default(function: ast.AST, name: str) -> ast.expr | None:
    signature = function.args
    positional = [*signature.posonlyargs, *signature.args]
    pairs = [
        *zip(positional[::-1], signature.defaults[::-1], strict=False),
        *zip(signature.kwonlyargs, signature.kw_defaults, strict=True),
    ]
    return next((value for argument, value in pairs if argument.arg == name), None)


def _writes(function: ast.AST) -> dict[str, _Writes]:
    """The writes of each name of the function, read in one pass."""
    found: dict[str, list] = {}
    closures: set[str] = set()
    body = function.body
    # The body of a lambda is one expression.
    body = body if isinstance(body, list) else [body]
    pending: list[tuple] = [(child, False) for child in body]
    while pending:
        node, nested = pending.pop()
        if isinstance(node, ast.Nonlocal):
            closures.update(node.names)
        # The names a comprehension loops with are its own.
        if isinstance(node, ast.comprehension):
            children = [node.iter, *node.ifs]
        else:
            children = list(ast.iter_child_nodes(node))
        # `+=` and the like keep the object the name holds.
        for name in [] if nested or _augmented(node) else _bound(node):
            count_around = found.setdefault(name, [0, set(), []])
            count_around[0] += 1
            count_around[2].append(node)
            at = node
            while at is not function and id(at) not in count_around[1]:
                count_around[1].add(id(at))
                at = at.parent
        inner = nested or isinstance(node, _SCOPES)
        pending.extend((child, inner) for child in children)
    # A parameter gets the caller's value at the head of the function.
    for name in parameters(function):
        if name in found:
            found[name][0] += 1
    return {
        name: _Writes(count, around, name in closures, nodes)
        for name, (count, around, nodes) in found.items()
    }


def _defined_by(statement: ast.AST, name: str) -> ast.Name | None:
    """The target of a statement of the form `name = value`."""
    if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
        target = statement.targets[0]
    elif isinstance(statement, ast.AnnAssign) and statement.value is not None:
        target = statement.target
    else:
        return None
    return target if isinstance(target, ast.Name) and target.id == name else None


def _looped(statement: ast.AST, name: str) -> ast.Name | None:
    """The target of a `for name in values` loop."""
    if not isinstance(statement, (ast.For, ast.AsyncFor)):
        return None
    target = statement.target
    return target if isinstance(target, ast.Name) and target.id == name else None


def _may_come_back(parent: ast.AST, field: str, around: set[int]) -> bool:
    """Whether a write inside `parent` can run between it and the use, which
    is in the block `field` of it.
    """
    if isinstance(parent, _LOOPS):
        return id(parent) in around
    if isinstance(parent, (ast.Try, ast.TryStar)):
        return field != "body" and id(parent) in around
    if isinstance(parent, ast.If):
        return id(parent.test) in around
    if isinstance(parent, (ast.With, ast.AsyncWith)):
        return any(id(item) in around for item in parent.items)
    # Code that runs later than where it stands.
    return isinstance(parent, (*_SCOPES, ast.GeneratorExp))


class Reaching:
    """Finds the definitions, reading each function and block once."""

    def __init__(self) -> None:
        self._writes: dict[int, dict[str, _Writes]] = {}
        self._found: dict[int, ast.Name | None] = {}
        self._places: dict[tuple, dict] = {}

    def definition(self, use: ast.Name, function: ast.AST) -> ast.Name | None:
        """The target of the one assignment that reaches the use, when only
        that one can.
        """
        if id(use) not in self._found:
            self._found[id(use)] = self._find(use, function)
        return self._found[id(use)]

    def only_value(self, name: str, scope: ast.AST) -> ast.expr | None:
        """The value of a name of a module or function that is given one in one
        place only; for a parameter that is its default.
        """
        writes = self._written_in(scope).get(name)
        if name in parameters(scope):
            return None if writes else _default(scope, name)
        if writes is None or writes.closure or writes.count != 1:
            return None
        statement = writes.nodes[0].parent
        return statement.value if _defined_by(statement, name) else None

    def _written_in(self, scope: ast.AST) -> dict[str, _Writes]:
        if id(scope) not in self._writes:
            self._writes[id(scope)] = _writes(scope)
        return self._writes[id(scope)]

    def _find(self, use: ast.Name, function: ast.AST) -> ast.Name | None:
        writes = self._written_in(function).get(use.id)
        # With one value there is nothing to choose.
        if writes is None or writes.closure or writes.count < 2:
            return None
        node: ast.AST = use
        own = True
        while node is not function:
            parent = node.parent
            field = self._block(parent, node)
            if isinstance(node, ast.stmt) and own:
                # A write in the statement of the use comes first unless it
                # takes what the use gives.
                if id(node) in writes.around and not _defined_by(node, use.id):
                    return None
                own = False
            if field:
                statements = getattr(parent, field)
                at = self._places[id(parent), field][id(node)]
                for statement in reversed(statements[:at]):
                    if id(statement) in writes.around:
                        return _defined_by(statement, use.id)
            # Each turn of a loop gives its target anew before the body runs.
            if field == "body" and (target := _looped(parent, use.id)):
                return target
            if parent is not function and _may_come_back(parent, field, writes.around):
                return None
            node = parent
        return None

    def _block(self, parent: ast.AST, node: ast.AST) -> str:
        """The block of `parent` that the statement stands in, or ""."""
        if not isinstance(node, ast.stmt):
            # An except handler or a case is not in a block of statements.
            return ""
        for field in _BLOCKS:
            statements = getattr(parent, field, None)
            if not isinstance(statements, list):
                continue
            places = self._places.get((id(parent), field))
            if places is None:
                places = {id(found): at for at, found in enumerate(statements)}
                self._places[id(parent), field] = places
            if id(node) in places:
                return field
        return ""
