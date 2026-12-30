"""Which lines of the unit only the import of its files is meant to run.

`coverage` asks for every line read for a target. A line is left out only for a
function that the source calls while the files are imported and nowhere else, and
only when the worker saw the import run it (references/engine.md section 9).
"""

import ast

_FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
# Code that is written here and runs later.
_DEFERRED = (*_FUNCTIONS, ast.Lambda, ast.GeneratorExp)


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


def _called_at_import(tree: ast.Module) -> set[int]:
    """The name nodes that are a decorator of a top-level definition, or the
    function of a call that a top-level statement makes itself.
    """
    allowed: set[int] = set()
    pending: list[ast.AST] = []
    for statement in tree.body:
        if isinstance(statement, (*_FUNCTIONS, ast.ClassDef)):
            for decorator in statement.decorator_list:
                call = decorator if isinstance(decorator, ast.Call) else None
                allowed.add(id(call.func if call else decorator))
                if call:
                    pending.append(call)
        else:
            pending.append(statement)
    while pending:
        node = pending.pop()
        if isinstance(node, (*_DEFERRED, ast.ClassDef)):
            continue
        if isinstance(node, ast.Call):
            allowed.add(id(node.func))
        pending.extend(ast.iter_child_nodes(node))
    return allowed


def _other_uses(trees: dict[str, ast.Module]) -> set[str]:
    """The names that are used in any other way."""
    used: set[str] = set()
    for tree in trees.values():
        allowed = _called_at_import(tree)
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


def load_only(trees: dict[str, ast.Module], target: str) -> list[tuple[str, int]]:
    """The lines of the functions that the source calls only during the import."""
    used = _other_uses(trees)
    called = {
        node.id
        for tree in trees.values()
        for allowed in [_called_at_import(tree)]
        for node in ast.walk(tree)
        if isinstance(node, ast.Name) and id(node) in allowed
    }
    return [
        (file, line)
        for file, tree in trees.items()
        for function in tree.body
        if isinstance(function, _FUNCTIONS)
        # A decorator of its own would be handed the function as a value.
        and not function.decorator_list
        and function.name != target
        and function.name in called - used
        for line in sorted(_own_lines(function))
    ]
