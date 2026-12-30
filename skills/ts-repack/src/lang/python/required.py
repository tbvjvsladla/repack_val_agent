"""Which of the functions and lines read for a target `coverage` does not ask for.

It only takes away (references/engine.md section 9), and takes nothing where it
cannot tell which function is called.
"""

import ast
import re
from collections.abc import Iterable, Iterator

_FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)

# Names that reach a function without saying which one.
_REFLECTIVE = frozenset(
    "vars dir eval exec globals locals __dict__ __getattribute__ "
    "methodcaller attrgetter".split()
)
# Methods the standard library calls on an object that stands in for a file or a map.
_DUCK = frozenset(
    "read readline readlines write writelines flush close seek tell fileno keys".split()
)
# Decorators that leave a method to be called by its name.
_PLAIN = frozenset({"staticmethod", "classmethod", "property", "setter", "deleter"})
# An attribute that a format string reads, as in `"{0.name}".format(x)`.
_IN_FORMAT = re.compile(r"\.([A-Za-z_]\w*)")


def _simple_name(node: ast.AST) -> str:
    if isinstance(node, ast.Name):
        return node.id
    return node.attr if isinstance(node, ast.Attribute) else ""


def _owner(node: ast.AST) -> ast.AST:
    """The function, class or module a definition is a part of."""
    owner = node.parent
    while not isinstance(owner, (*_FUNCTIONS, ast.ClassDef, ast.Module)):
        owner = owner.parent
    return owner


def _classes(trees: Iterable[ast.Module]) -> dict[str, list[ast.ClassDef]]:
    found: dict[str, list[ast.ClassDef]] = {}
    for tree in trees:
        for node in ast.walk(tree):
            if isinstance(node, ast.ClassDef):
                found.setdefault(node.name, []).append(node)
    return found


def _own_bases(
    node: ast.ClassDef, classes: dict[str, list[ast.ClassDef]], seen: set[int]
) -> bool:
    """Whether no base outside the unit can call a method by a name of its own."""
    seen.add(id(node))
    if node.keywords:
        return False
    for base in node.bases:
        name = _simple_name(base)
        if name == "object":
            continue
        defined = classes.get(name, [])
        if not defined or any(
            id(other) not in seen and not _own_bases(other, classes, seen)
            for other in defined
        ):
            return False
    return True


def _picked_by_name(
    function: ast.AST, classes: dict[str, list[ast.ClassDef]]
) -> bool:
    """Whether only a use of its name can call the function."""
    owner = _owner(function)
    decorators = {_simple_name(d) for d in function.decorator_list}
    if isinstance(owner, ast.Module):
        return not decorators
    if not isinstance(owner, ast.ClassDef) or decorators - _PLAIN:
        return False
    name = function.name
    # The language calls `__x__`, and `enum` calls `_x_`, without the source.
    if name in _DUCK or (name.startswith("_") and name.endswith("_")):
        return False
    return _own_bases(owner, classes, set())


def _names_in(node: ast.AST) -> tuple[set[str], bool]:
    """The names the code uses, and whether it may use one it does not say."""
    names: set[str] = set()
    unknown = False
    for part in ast.walk(node):
        if isinstance(part, (ast.Name, ast.Attribute)):
            name = _simple_name(part)
            unknown |= name in _REFLECTIVE
            names.add(name)
        elif isinstance(part, ast.MatchClass):
            names.update(part.kwd_attrs)
        elif isinstance(part, ast.Constant) and isinstance(part.value, str):
            if "{" in part.value:
                names.update(_IN_FORMAT.findall(part.value))
        elif isinstance(part, ast.Call):
            unknown |= isinstance(part.func, ast.Subscript)
            if _simple_name(part.func) == "getattr":
                asked = part.args[1] if len(part.args) > 1 else None
                if isinstance(asked, ast.Constant) and isinstance(asked.value, str):
                    names.add(asked.value)
                else:
                    unknown = True
    return names, unknown


def _outside_functions(body: list[ast.stmt]) -> Iterator[ast.stmt]:
    """The statements of a module or class body that are not definitions."""
    for statement in body:
        if isinstance(statement, ast.ClassDef):
            yield from _outside_functions(statement.body)
        elif not isinstance(statement, (*_FUNCTIONS, ast.Import, ast.ImportFrom)):
            yield statement


def uncalled(
    trees: list[ast.Module],
    functions: list[tuple[str, ast.AST]],
    start: ast.AST,
) -> list[tuple[str, ast.AST]]:
    """The read functions whose names the code from `start` never uses."""
    classes = _classes(trees)
    read = {id(node) for _, node in functions}
    pending = []
    candidates = []
    for file, node in functions:
        if node is not start and _picked_by_name(node, classes):
            candidates.append((file, node))
            continue
        owner = _owner(node)
        while not isinstance(owner, ast.Module) and id(owner) not in read:
            owner = _owner(owner)
        if isinstance(owner, ast.Module):
            pending.append(node)
    # Tables and other names bound outside functions keep what they refer to.
    for tree in trees:
        pending.extend(_outside_functions(tree.body))
    renamed = {
        alias.asname: alias.name
        for tree in trees
        for node in ast.walk(tree)
        if isinstance(node, (ast.Import, ast.ImportFrom))
        for alias in node.names
        if alias.asname
    }
    names: set[str] = set()
    while pending:
        for node in pending:
            used, unknown = _names_in(node)
            if unknown:
                return []
            names |= used
        names |= {renamed[name] for name in names & renamed.keys()}
        pending = [node for _, node in candidates if node.name in names]
        candidates = [entry for entry in candidates if entry[1].name not in names]
    return candidates


def first_line_run(function: ast.AST) -> int:
    """The line of the first statement that a call of the function runs."""
    for statement in function.body:
        docstring = isinstance(statement, ast.Expr) and isinstance(
            statement.value, ast.Constant
        )
        if not docstring and not isinstance(statement, (ast.Global, ast.Nonlocal)):
            return statement.lineno
    return function.body[-1].lineno


def _own_lines(function: ast.AST) -> set[int]:
    """The lines a function runs itself, without those of what is written in it."""
    lines = set(range(function.body[0].lineno, function.end_lineno + 1))
    for node in ast.walk(function):
        if node is function:
            continue
        if isinstance(node, _FUNCTIONS):
            lines -= set(range(node.body[0].lineno, node.end_lineno + 1))
        elif isinstance(node, (ast.Lambda, ast.GeneratorExp)):
            lines -= set(range(node.lineno, node.end_lineno + 1))
    return lines


def _uses(trees: dict[str, ast.Module]) -> tuple[dict[str, int], set[str]]:
    """The decorators of definitions that run at import, and every other use of names.

    The first gives how each name decorates: 0 as it is, 1 when it is called first.
    """
    decorators: dict[str, int] = {}
    in_decorator: set[int] = set()
    for tree in trees.values():
        for node in ast.walk(tree):
            if not isinstance(node, (*_FUNCTIONS, ast.ClassDef)):
                continue
            owner = _owner(node)
            if isinstance(owner, _FUNCTIONS):
                continue
            for decorator in node.decorator_list:
                called = isinstance(decorator, ast.Call)
                callee = decorator.func if called else decorator
                if isinstance(callee, ast.Name):
                    level = max(decorators.get(callee.id, 0), int(called))
                    decorators[callee.id] = level
                    in_decorator.add(id(callee))
    elsewhere = {
        _simple_name(node)
        for tree in trees.values()
        for node in ast.walk(tree)
        if isinstance(node, (ast.Name, ast.Attribute)) and id(node) not in in_decorator
    }
    return decorators, elsewhere


def load_only(trees: dict[str, ast.Module], target: str) -> list[tuple[str, int]]:
    """The lines of decorators that run while the files are imported and never later."""
    decorators, elsewhere = _uses(trees)
    found = []
    for file, tree in trees.items():
        for function in tree.body:
            if not isinstance(function, _FUNCTIONS):
                continue
            name = function.name
            if name == target or name not in decorators or name in elsewhere:
                continue
            lines = _own_lines(function)
            if decorators[name]:
                # The decorator that a factory returns runs at import as well.
                returned = [
                    node.value.id
                    for node in ast.walk(function)
                    if isinstance(node, ast.Return) and isinstance(node.value, ast.Name)
                ]
                for inner in function.body:
                    if not isinstance(inner, _FUNCTIONS) or inner.name not in returned:
                        continue
                    mentions = sum(
                        isinstance(node, ast.Name) and node.id == inner.name
                        for node in ast.walk(function)
                    )
                    if mentions == returned.count(inner.name):
                        lines |= _own_lines(inner)
            found.extend((file, line) for line in sorted(lines))
    return found
