"""Which lines of the unit only the import of its files is meant to run.

`coverage` asks for every line read for a target. A line is left out only for a
function that the source calls while the files are imported and nowhere else, and
only when the worker saw the import run it (references/engine.md section 9).
"""

import ast
from collections.abc import Iterator

_FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)


# Built-ins that run a lambda or a generator they are given before they return.
_CONSUMERS = frozenset(
    "all any frozenset list max min set sorted sum tuple".split()
)
_ANONYMOUS = (ast.Lambda, ast.GeneratorExp)


def _walk_own(node: ast.AST, only: set[int]) -> Iterator[ast.AST]:
    """The nodes the code of a module or function runs itself, and those of the
    anonymous functions in it that are known to run with it.
    """
    pending = list(ast.iter_child_nodes(node))
    while pending:
        child = pending.pop()
        if isinstance(child, (*_FUNCTIONS, ast.ClassDef)):
            continue
        if isinstance(child, _ANONYMOUS) and id(child) not in only:
            continue
        yield child
        pending.extend(ast.iter_child_nodes(child))


def _consumed(trees: dict[str, ast.Module]) -> set[int]:
    """The anonymous functions written as an argument of a built-in consumer."""
    defined = {
        node.name if isinstance(node, (*_FUNCTIONS, ast.ClassDef)) else node.id
        for tree in trees.values()
        for node in ast.walk(tree)
        if isinstance(node, (*_FUNCTIONS, ast.ClassDef))
        or (isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load))
    }
    calls = [
        node
        for tree in trees.values()
        for node in ast.walk(tree)
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id in _CONSUMERS - defined
    ]
    # Given two or more, `min` and `max` return one of them unused.
    generators = {
        id(call.args[0])
        for call in calls
        if len(call.args) == 1 and isinstance(call.args[0], ast.GeneratorExp)
    }
    keys = {
        id(keyword.value)
        for call in calls
        if call.func.id in ("max", "min", "sorted")
        for keyword in call.keywords
        if keyword.arg == "key" and isinstance(keyword.value, ast.Lambda)
    }
    return generators | keys


def _load_calls(tree: ast.Module, functions: set[int], only: set[int]) -> set[int]:
    """The name nodes that are a decorator of a top-level definition, or the
    function of a call made by a top-level statement or by one of `functions`.
    """
    allowed: set[int] = set()
    roots: list[ast.AST] = [tree]
    for statement in tree.body:
        if isinstance(statement, (*_FUNCTIONS, ast.ClassDef)):
            for decorator in statement.decorator_list:
                call = decorator if isinstance(decorator, ast.Call) else None
                allowed.add(id(call.func if call else decorator))
                if call:
                    roots.append(ast.Expression(call))
        if id(statement) in functions:
            roots.append(statement)
    for root in roots:
        allowed.update(
            id(node.func)
            for node in _walk_own(root, only)
            if isinstance(node, ast.Call)
        )
    return allowed


def _other_uses(trees: dict[str, ast.Module], allowed: set[int]) -> set[str]:
    """The names that are used in any other way."""
    used: set[str] = set()
    for tree in trees.values():
        for node in ast.walk(tree):
            if isinstance(node, ast.Name) and id(node) not in allowed:
                used.add(node.id)
            elif isinstance(node, ast.Attribute):
                used.add(node.attr)
            elif isinstance(node, ast.Constant) and isinstance(node.value, str):
                used.add(node.value)
            elif isinstance(node, ast.alias) and node.asname not in (None, node.name):
                used.add(node.name)
    return used


def _body_from(function: ast.FunctionDef | ast.AsyncFunctionDef) -> int:
    """The first line the function itself runs: a decorator of its first statement
    is above the line of that statement.
    """
    first = function.body[0]
    decorators = getattr(first, "decorator_list", [])
    return min([first.lineno, *(node.lineno for node in decorators)])


def _lines_of(function: ast.AST, only: set[int]) -> set[int]:
    """The lines of a function without those of what is written in it and may
    run later.
    """
    if isinstance(function, _FUNCTIONS):
        lines = set(range(_body_from(function), function.end_lineno + 1))
    else:
        lines = set(range(function.lineno, function.end_lineno + 1))
    for node in ast.walk(function):
        if node is function or id(node) in only:
            continue
        if isinstance(node, _FUNCTIONS):
            lines -= set(range(_body_from(node), node.end_lineno + 1))
        elif isinstance(node, _ANONYMOUS):
            lines -= set(range(node.lineno, node.end_lineno + 1))
    return lines


def load_only(trees: dict[str, ast.Module], target: str) -> list[tuple[str, int]]:
    """The lines of the functions that the source calls only during the import."""
    found = load_only_nodes(trees, target)
    anonymous = {
        id(node)
        for tree in trees.values()
        for node in ast.walk(tree)
        if isinstance(node, _ANONYMOUS) and id(node) in found
    }
    return [
        (file, line)
        for file, tree in trees.items()
        for node in ast.walk(tree)
        if id(node) in found
        for line in sorted(_lines_of(node, anonymous))
    ]


def load_only_nodes(trees: dict[str, ast.Module], target: str) -> set[int]:
    """The functions that the source calls only during the import."""
    # A decorator of its own would be handed the function as a value.
    named = {
        id(node): node
        for tree in trees.values()
        for node in tree.body
        if isinstance(node, _FUNCTIONS)
        and not node.decorator_list
        and node.name != target
    }
    consumed = _consumed(trees)
    functions, anonymous = set(named), set(consumed)
    while True:
        allowed = {
            node
            for tree in trees.values()
            for node in _load_calls(tree, functions, anonymous)
        }
        called = {
            node.id
            for tree in trees.values()
            for node in ast.walk(tree)
            if isinstance(node, ast.Name) and id(node) in allowed
        }
        used = _other_uses(trees, allowed)
        kept = {key for key in functions if named[key].name in called - used}
        # An anonymous function stays with the code it is written in.
        inner = {
            id(node)
            for tree in trees.values()
            for root in [tree, *(named[key] for key in kept if named[key] in tree.body)]
            for node in _walk_own(root, anonymous)
            if id(node) in consumed
        }
        if kept == functions and inner == anonymous:
            break
        functions, anonymous = kept, inner
    return functions | anonymous
