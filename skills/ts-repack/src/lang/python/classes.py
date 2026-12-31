"""What a class body keeps in its attributes (references/engine.md section 8.1).

A class body runs while its file is imported. Its statements count for the
attributes a target reads, and for all of them once the class or an instance of
it is used in another way than reading an attribute or calling it.
"""

import ast
import functools
from collections.abc import Callable, Iterator

_FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
# Calls that are given a class or an instance and read no attribute of it.
_ASKS_ONLY = frozenset({"isinstance", "issubclass"})


def _callee(call: ast.Call) -> str:
    return call.func.id if isinstance(call.func, ast.Name) else ""


def _names_in(node: ast.AST) -> Iterator[str]:
    for part in ast.walk(node):
        if isinstance(part, ast.Name):
            yield part.id


def _stored(statement: ast.stmt) -> set[str]:
    """The names the statement binds in the class body."""
    found = set()
    pending: list[ast.AST] = [statement]
    while pending:
        node = pending.pop()
        if isinstance(node, (*_FUNCTIONS, ast.ClassDef)):
            found.add(node.name)
            continue
        if isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
            found.add(node.id)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            found.update(a.asname or a.name.partition(".")[0] for a in node.names)
        pending.extend(ast.iter_child_nodes(node))
    return found


def _sources_of(statement: ast.stmt) -> set[str]:
    """The names whose value the statement may make or change."""
    if isinstance(statement, (ast.Assign, ast.AnnAssign)):
        targets = getattr(statement, "targets", None) or [statement.target]
        if all(isinstance(t, (ast.Name, ast.Tuple, ast.List)) for t in targets):
            changed = {
                node.func.value.id
                for node in ast.walk(statement)
                if isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and isinstance(node.func.value, ast.Name)
            }
            return _stored(statement) | changed
    if isinstance(statement, (ast.ClassDef, ast.Import, ast.ImportFrom)):
        return _stored(statement)
    # A block, a store into a part and a call may change whatever they mention.
    return _stored(statement) | set(_names_in(statement))


@functools.cache
def _bindings(
    definition: ast.ClassDef,
) -> tuple[dict[str, tuple[ast.expr, int] | None], dict[str, int]]:
    """For each name the body binds: its expression and place when one assignment
    of the body itself binds it, once, else None; and the place that binds it first.
    """
    sole: dict[str, tuple[ast.expr, int] | None] = {}
    first: dict[str, int] = {}
    for at, statement in enumerate(definition.body):
        value = None
        if isinstance(statement, (ast.Assign, ast.AnnAssign)):
            targets = getattr(statement, "targets", None) or [statement.target]
            if all(isinstance(target, ast.Name) for target in targets):
                value = statement.value
        for name in _stored(statement):
            once = name not in first and value is not None
            sole[name] = (value, at) if once else None
            first.setdefault(name, at)
    return sole, first


def only_binding(
    definition: ast.ClassDef, name: str
) -> tuple[ast.expr, Callable[[str], bool]] | None:
    """The expression a class body gives the name, with what tells the names the
    body has bound before; None unless one assignment of the body itself binds it,
    once.
    """
    sole, first = _bindings(definition)
    found = sole.get(name)
    if found is None:
        return None
    value, at = found
    return value, lambda other: first.get(other, at) < at


def made_from(
    definition: ast.ClassDef, attributes: set[str] | None
) -> list[tuple[ast.stmt, set[str]]]:
    """The statements of the class body that make these attributes, or all of them
    for None, each with the names the body has bound for it.

    Methods are read on their own.
    """
    body = [s for s in definition.body if not isinstance(s, _FUNCTIONS)]
    sources: dict[str, list[ast.stmt]] = {}
    for statement in body:
        for name in _sources_of(statement):
            sources.setdefault(name, []).append(statement)
    if attributes is None:
        attributes = set().union(*(_stored(s) for s in body))
    needed = set(attributes)
    pending = list(needed)
    chosen: set[int] = set()
    while pending:
        for statement in sources.get(pending.pop(), []):
            if id(statement) not in chosen:
                chosen.add(id(statement))
                new = set(_names_in(statement)) - needed
                needed |= new
                pending.extend(new)
    found = []
    bound = {"__module__", "__qualname__"}
    for statement in definition.body:
        if id(statement) in chosen:
            # Only the names it mentions: a body may bind them by the thousand.
            found.append((statement, {n for n in _names_in(statement) if n in bound}))
        bound |= _stored(statement)
    return found


@functools.cache
def _loads(scope: ast.AST) -> dict[str, list[ast.Name]]:
    """Where the code under the node reads each name."""
    found: dict[str, list[ast.Name]] = {}
    for node in ast.walk(scope):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            found.setdefault(node.id, []).append(node)
    return found


def escapes(node: ast.expr, is_enum: bool) -> bool:
    """Whether a class, or an instance of it, is used here in another way than
    reading an attribute of it or calling it.
    """
    pending = [(node, is_enum)]
    # Names are assigned to each other in circles, so each is followed once.
    followed: set[tuple[int, str, bool]] = set()
    while pending:
        node, is_enum = pending.pop()
        parent = node.parent
        if isinstance(parent, (ast.Attribute, ast.Expr, ast.Raise, ast.ClassDef)):
            continue
        if isinstance(parent, ast.Call):
            if parent.func is not node:
                if _callee(parent) not in _ASKS_ONLY:
                    return True
            # An `Enum` looks its members up by the value it is called with.
            elif is_enum:
                return True
            else:
                pending.append((parent, False))
        elif isinstance(parent, ast.Tuple):
            outer = parent.parent
            asked = isinstance(outer, ast.Call) and _callee(outer) in _ASKS_ONLY
            if not (asked or isinstance(outer, ast.ExceptHandler)):
                return True
        elif isinstance(parent, ast.MatchClass):
            if parent.patterns:
                return True
        elif isinstance(parent, (ast.Assign, ast.AnnAssign, ast.NamedExpr)):
            targets = getattr(parent, "targets", None) or [parent.target]
            if not all(isinstance(target, ast.Name) for target in targets):
                return True
            scope: ast.AST = parent
            while not isinstance(scope, (*_FUNCTIONS, ast.ClassDef, ast.Module)):
                scope = scope.parent
            if isinstance(scope, ast.ClassDef):
                return True
            # The uses of a module name are judged where they are read.
            if isinstance(scope, _FUNCTIONS):
                for target in targets:
                    key = id(scope), target.id, is_enum
                    if key not in followed:
                        followed.add(key)
                        uses = _loads(scope).get(target.id, [])
                        pending.extend((use, is_enum) for use in uses)
        elif not isinstance(parent, ast.ExceptHandler):
            return True
    return False
