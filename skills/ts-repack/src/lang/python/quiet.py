"""The statements of code that fills module values which cannot reach what it
fills (references/engine.md section 8.1): they only speak, or only keep what is
spoken.
"""

import ast
from collections.abc import Callable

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
_STREAMS = frozenset({"sys.stdout", "sys.stderr"})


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


def _locals(root: ast.AST) -> set[str]:
    """The names a function has of its own."""
    if not isinstance(root, _FUNCTIONS):
        return set()
    found = {a.arg for a in ast.walk(root.args) if isinstance(a, ast.arg)}
    shared = set()
    for node in ast.walk(root):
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
        logs: Callable[[ast.expr], bool],
    ) -> None:
        self._root = root
        self._changes = changes
        self._resolve = resolve
        self._logs = logs
        self._locals = _locals(root)
        # The statements that keep a value in locals, with their names.
        self._keeps: dict[ast.stmt, list[str]] = {}

    def statements(self) -> list[ast.stmt]:
        for node in ast.walk(self._root):
            if isinstance(node, _ASSIGNS) and node is not self._root:
                targets = getattr(node, "targets", None) or [node.target]
                bound = [_names(target) for target in targets]
                if None in bound:
                    continue
                names = [name for part in bound for name in part]
                value = node.value
                if set(names) <= self._locals and (
                    value is None or self._harmless(value)
                ):
                    self._keeps[node] = [*names, *_walrus(node)]
        # A name that is used elsewhere keeps the statements that give it a value,
        # and what they use.
        while True:
            quiet: list[ast.stmt] = []
            self._find(self._root, False, quiet)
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

    def _find(self, node: ast.AST, guarded: bool, quiet: list[ast.stmt]) -> None:
        """`guarded` is set where a failing statement would skip others that a
        handler does not run.
        """
        if node is not self._root and isinstance(node, ast.stmt) and not guarded:
            if self._is_quiet(node):
                quiet.append(node)
                return
        catches = isinstance(node, (ast.Try, ast.TryStar)) and node.handlers
        if catches or isinstance(node, (ast.With, ast.AsyncWith)):
            # What follows in the body is skipped when a statement of it fails.
            later = bool(catches) and not all(map(self._is_quiet, node.orelse))
            for statement in reversed(node.body):
                self._find(statement, guarded or later, quiet)
                later = later or not self._is_quiet(statement)
            for child in ast.iter_child_nodes(node):
                if child not in node.body:
                    self._find(child, guarded, quiet)
            return
        # In a loop inside such a body, a failure also skips the rounds left.
        repeats = isinstance(node, (ast.For, ast.While)) and self._in_guard(node)
        for child in ast.iter_child_nodes(node):
            self._find(child, guarded or repeats, quiet)

    def _in_guard(self, node: ast.AST) -> bool:
        while node is not self._root:
            node = node.parent
            if isinstance(node, (ast.Try, ast.TryStar, ast.With)):
                return True
        return False

    def _is_quiet(self, statement: ast.stmt) -> bool:
        if id(statement) in self._changes:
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
            and self._speaks(statement.value)
            and self._harmless(statement.value)
        )

    def _speaks(self, call: ast.expr) -> bool:
        if not isinstance(call, ast.Call):
            return False
        if self._logs(call.func):
            return True
        printed = isinstance(call.func, ast.Name) and call.func.id == "print"
        if not printed or call.func.id in self._locals:
            return False
        return self._resolve(call.func) == "print" and all(
            keyword.arg != "file" or self._resolve(keyword.value) in _STREAMS
            for keyword in call.keywords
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
        if self._speaks_at_all(call):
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

    def _speaks_at_all(self, call: ast.Call) -> bool:
        name = self._resolve(call.func)
        return name.startswith("time.") or self._logs(call.func) or name == "print"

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
    logs: Callable[[ast.expr], bool],
) -> list[ast.stmt]:
    """The statements under a function, or under a statement of a module body,
    that fill nothing.

    `changes` holds the ids of the places that change a module value, `resolve`
    gives the outside or builtin name of an expression and `logs` tells the
    methods of `logging` and of its loggers.
    """
    return _Quiet(root, changes, resolve, logs).statements()
