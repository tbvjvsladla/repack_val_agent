"""What a class body keeps in its attributes (references/engine.md section 8.1).

A class body runs while its file is imported. Its statements count for the
attributes a target reads, and for all of them once the class or an instance of
it is used in another way than reading an attribute or calling it.
"""

import ast
from collections.abc import Iterator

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


def only_binding(
    definition: ast.ClassDef, name: str
) -> tuple[ast.expr, set[str]] | None:
    """The expression a class body gives the name, with the names the body has
    bound before; None unless one assignment of the body itself binds it, once.
    """
    found = None
    bound: set[str] = set()
    for statement in definition.body:
        stored = _stored(statement)
        if name in stored:
            if found or not isinstance(statement, (ast.Assign, ast.AnnAssign)):
                return None
            targets = getattr(statement, "targets", None) or [statement.target]
            plain = all(isinstance(target, ast.Name) for target in targets)
            if not plain or statement.value is None:
                return None
            found = statement.value, set(bound)
        bound |= stored
    return found


def made_from(
    definition: ast.ClassDef, attributes: set[str] | None
) -> list[tuple[ast.stmt, set[str]]]:
    """The statements of the class body that make these attributes, or all of them
    for None, each with the names the body has bound for it.

    Methods are read on their own.
    """
    body = [s for s in definition.body if not isinstance(s, _FUNCTIONS)]
    needed = attributes
    if needed is None:
        needed = set().union(*(_stored(s) for s in body))
    needed = set(needed)
    chosen: set[int] = set()
    grown = True
    while grown:
        grown = False
        for statement in body:
            if id(statement) not in chosen and needed & _sources_of(statement):
                chosen.add(id(statement))
                needed.update(_names_in(statement))
                grown = True
    found = []
    bound = {"__module__", "__qualname__"}
    for statement in definition.body:
        if id(statement) in chosen:
            # Only the names it mentions: a body may bind them by the thousand.
            found.append((statement, {n for n in _names_in(statement) if n in bound}))
        bound |= _stored(statement)
    return found


def escapes(node: ast.expr, is_enum: bool) -> bool:
    """Whether a class, or an instance of it, is used here in another way than
    reading an attribute of it or calling it.
    """
    parent = node.parent
    if isinstance(parent, (ast.Attribute, ast.Expr, ast.Raise, ast.ClassDef)):
        return False
    if isinstance(parent, ast.Call):
        if parent.func is node:
            # An `Enum` looks its members up by the value it is called with.
            return is_enum or escapes(parent, False)
        return _callee(parent) not in _ASKS_ONLY
    if isinstance(parent, ast.Tuple):
        outer = parent.parent
        if isinstance(outer, ast.ExceptHandler):
            return False
        return not (isinstance(outer, ast.Call) and _callee(outer) in _ASKS_ONLY)
    if isinstance(parent, ast.ExceptHandler):
        return False
    if isinstance(parent, ast.MatchClass):
        return bool(parent.patterns)
    if isinstance(parent, (ast.Assign, ast.AnnAssign, ast.NamedExpr)):
        return _kept_escapes(parent, is_enum)
    return True


def _kept_escapes(assignment: ast.stmt | ast.expr, is_enum: bool) -> bool:
    """For a value put in a name: whether a use of that name lets it escape."""
    targets = getattr(assignment, "targets", None) or [assignment.target]
    if not all(isinstance(target, ast.Name) for target in targets):
        return True
    scope: ast.AST = assignment
    while not isinstance(scope, (*_FUNCTIONS, ast.ClassDef, ast.Module)):
        scope = scope.parent
    if not isinstance(scope, _FUNCTIONS):
        # The uses of a module name are judged where they are read.
        return isinstance(scope, ast.ClassDef)
    names = {target.id for target in targets}
    return any(
        isinstance(use, ast.Name)
        and use.id in names
        and isinstance(use.ctx, ast.Load)
        and escapes(use, is_enum)
        for use in ast.walk(scope)
    )
