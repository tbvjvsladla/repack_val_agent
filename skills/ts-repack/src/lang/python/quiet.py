"""The statements of code that fills module values which cannot reach what it
fills (references/engine.md section 8.1): they only speak, or only keep what is
spoken.
"""

import ast
from collections.abc import Callable, Iterator

_FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
_ASSIGNS = (ast.Assign, ast.AnnAssign, ast.AugAssign)
# Methods of built-in values that change nothing, whatever a message calls them on.
_READS = frozenset(
    "count endswith format get index isEnabledFor isoformat items join keys lower "
    "replace split startswith strip rstrip lstrip title casefold upper values".split()
)
# Builtins that change nothing they are given.
_PURE_CALLS = frozenset(
    "abs all any bool dict divmod enumerate float format id int isinstance len list "
    "max min repr reversed round set sorted str sum tuple type zip".split()
)


def _names(target: ast.expr) -> list[str] | None:
    """The plain names a target binds, or None when it stores into something."""
    if isinstance(target, ast.Name):
        return [target.id]
    if isinstance(target, ast.Starred):
        return _names(target.value)
    if not isinstance(target, (ast.Tuple, ast.List)):
        return None
    parts = [_names(part) for part in target.elts]
    return None if None in parts else [name for part in parts for name in part]


def _walrus(node: ast.AST) -> set[str]:
    return {n.target.id for n in ast.walk(node) if isinstance(n, ast.NamedExpr)}


def _outside_classes(root: ast.AST) -> Iterator[ast.AST]:
    """The nodes under the root, without what the classes made there hold."""
    pending = [root]
    while pending:
        node = pending.pop()
        yield node
        if node is root or not isinstance(node, ast.ClassDef):
            pending.extend(ast.iter_child_nodes(node))


def _can_fail(expression: ast.expr) -> bool:
    """Whether working it out can fail: anything but literals and names may."""
    if isinstance(expression, (ast.Constant, ast.Name)):
        return False
    if isinstance(expression, (ast.Tuple, ast.List)):
        return any(map(_can_fail, expression.elts))
    if isinstance(expression, ast.JoinedStr):
        return any(map(_can_fail, expression.values))
    if isinstance(expression, ast.FormattedValue):
        spec = expression.format_spec
        return _can_fail(expression.value) or bool(spec and _can_fail(spec))
    return True


def _locals(root: ast.AST) -> set[str]:
    """The names a function has of its own."""
    if not isinstance(root, _FUNCTIONS):
        return set()
    found = {a.arg for a in ast.walk(root.args) if isinstance(a, ast.arg)}
    shared = set()
    for node in _outside_classes(root):
        if isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
            found.add(node.id)
        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            shared.update(node.names)
    return found - shared


class _Quiet:
    """Reads one function, or one statement of a module body."""

    def __init__(
        self,
        root: ast.AST,
        changes: set[int],
        resolve: Callable[[ast.expr], str],
        speaks: Callable[[ast.Call], bool],
        caught: bool,
    ) -> None:
        self._root = root
        self._caught = caught
        self._changes = changes
        self._resolve = resolve
        self._speaks = speaks
        self._locals = _locals(root)
        # The statements that keep a value in locals, with their names.
        self._keeps: dict[ast.stmt, list[str]] = {}

    def statements(self) -> list[ast.stmt]:
        for node in _outside_classes(self._root):
            if isinstance(node, _ASSIGNS) and node is not self._root:
                targets = getattr(node, "targets", None) or [node.target]
                bound = [_names(target) for target in targets]
                if None in bound:
                    continue
                names = [name for part in bound for name in part]
                value = node.value
                if (
                    set(names) <= self._locals
                    and (value is None or self._harmless(value))
                    and not self._fails_into_a_handler(node)
                ):
                    self._keeps[node] = [*names, *_walrus(node)]
        # A name that is used elsewhere keeps the statements that give it a value,
        # and what they use.
        while True:
            quiet: list[ast.stmt] = []
            self._find(self._root, quiet)
            used = self._used_outside(set(quiet))
            spoken = [s for s in quiet if s not in self._keeps and used & _walrus(s)]
            if not self._drop(used) and not spoken:
                return quiet
            self._changes = self._changes | {id(s) for s in spoken}

    def _drop(self, used: set[str]) -> bool:
        """Gives up the statements that keep a used name, and those that keep
        what they use in turn; whether there were any.
        """
        holders: dict[str, list[ast.stmt]] = {}
        for statement, names in self._keeps.items():
            for name in names:
                holders.setdefault(name, []).append(statement)
        pending, dropped = list(used), False
        while pending:
            for statement in holders.get(pending.pop(), []):
                if statement in self._keeps:
                    del self._keeps[statement]
                    dropped = True
                    for node in ast.walk(statement):
                        if isinstance(node, ast.Name) and node.id not in used:
                            if isinstance(node.ctx, ast.Load):
                                used.add(node.id)
                                pending.append(node.id)
        return dropped

    def _find(self, node: ast.AST, quiet: list[ast.stmt]) -> None:
        if node is not self._root:
            # What a class body binds are attributes of the class.
            if isinstance(node, ast.ClassDef):
                return
            if isinstance(node, ast.stmt) and self._is_quiet(node):
                quiet.append(node)
                return
        for child in ast.iter_child_nodes(node):
            self._find(child, quiet)

    def _fails_into_a_handler(self, statement: ast.stmt) -> bool:
        """Whether a failure while it is worked out may change what the code does
        next: the statement can fail, and something may catch that.
        """
        if isinstance(statement, ast.If):
            parts = [statement.test]
        elif isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call):
            call = statement.value
            parts = [*call.args]
            parts += [k.value for k in call.keywords if k.arg != "file"]
        elif isinstance(statement, ast.AugAssign):
            return self._is_caught(statement)
        elif isinstance(statement, (ast.Assign, ast.AnnAssign)):
            targets = getattr(statement, "targets", None) or [statement.target]
            parts = [statement.value] if statement.value else []
            parts += [t for t in targets if not isinstance(t, ast.Name)]
        else:
            return False
        return any(map(_can_fail, parts)) and self._is_caught(statement)

    def _is_caught(self, node: ast.AST) -> bool:
        """Whether a `try` or a `with` of the code around the node, or of a
        caller, may catch what fails there.
        """
        if self._caught:
            return True
        while not isinstance(node, ast.Module):
            owner = node.parent
            handles = isinstance(owner, (ast.Try, ast.TryStar)) and owner.handlers
            if handles or isinstance(owner, (ast.With, ast.AsyncWith)):
                if node in owner.body:
                    return True
            node = owner
        return False

    def _is_quiet(self, statement: ast.stmt) -> bool:
        if id(statement) in self._changes or self._fails_into_a_handler(statement):
            return False
        if statement in self._keeps or isinstance(statement, ast.Pass):
            return True
        if isinstance(statement, ast.If):
            branches = [*statement.body, *statement.orelse]
            return self._harmless(statement.test) and all(
                map(self._is_quiet, branches)
            )
        return (
            isinstance(statement, ast.Expr)
            and isinstance(statement.value, ast.Call)
            and self._speaks(statement.value)
            and self._harmless(statement.value)
        )

    def _harmless(self, expression: ast.expr) -> bool:
        """Whether running it changes no module value and no local."""
        for node in ast.walk(expression):
            if id(node) in self._changes:
                return False
            if isinstance(node, (ast.Yield, ast.YieldFrom, ast.Await)):
                return False
            if isinstance(node, ast.Call) and self._may_change_locals(node):
                return False
        return True

    def _may_change_locals(self, call: ast.Call) -> bool:
        given = [*call.args, *(keyword.value for keyword in call.keywords)]
        if self._speaks(call) or self._resolve(call.func).startswith("time."):
            return False
        if isinstance(call.func, ast.Attribute):
            if call.func.attr in _READS:
                return False
            given.append(call.func.value)
        elif isinstance(call.func, ast.Name) and call.func.id in _PURE_CALLS:
            return False
        return any(
            isinstance(node, ast.Name) and node.id in self._locals
            for part in given
            for node in ast.walk(part)
        )

    def _used_outside(self, quiet: set[ast.stmt]) -> set[str]:
        """The names that code other than the quiet statements uses."""
        used = set()
        pending: list[ast.AST] = [self._root]
        while pending:
            node = pending.pop()
            if node in quiet:
                continue
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
                used.add(node.id)
            pending.extend(ast.iter_child_nodes(node))
        return used


def quiet_statements(
    root: ast.AST,
    changes: set[int],
    resolve: Callable[[ast.expr], str],
    speaks: Callable[[ast.Call], bool],
    caught: bool,
) -> list[ast.stmt]:
    """The statements under a function, or under a statement of a module body,
    that fill nothing.

    `changes` holds the ids of the places that change a module value, `resolve`
    gives the outside or builtin name of an expression and `speaks` tells the
    calls that only speak. `caught` is set for a function that code inside a
    `try` may run.
    """
    return _Quiet(root, changes, resolve, speaks, caught).statements()
