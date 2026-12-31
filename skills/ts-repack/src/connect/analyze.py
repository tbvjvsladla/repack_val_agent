"""Why a Python original cannot be connected (engine.md section 10).

Reads `{"root", "file", "files", "targets", "text"}` from stdin and prints
`{"problems": [...]}`. `targets` holds the name and the parameter names of each
target to connect, `text` the file with the block appended. Nothing is executed.
"""

import ast
import builtins
import json
import os
import sys
from collections.abc import Iterator

_FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
_BY_TEXT = frozenset({"eval", "exec", "globals", "vars", "locals"})
_EXCEPTIONS = frozenset(
    name
    for name, value in vars(builtins).items()
    if isinstance(value, type) and issubclass(value, BaseException)
)


def _parse(path: str) -> ast.Module:
    with open(path, "rb") as source:
        return ast.parse(source.read(), filename=path)


def _statements(body: list) -> Iterator[ast.stmt]:
    """The statements of the module scope, also those inside blocks."""
    for statement in body:
        yield statement
        if not isinstance(statement, (*_FUNCTIONS, ast.ClassDef)):
            for child in ast.iter_child_nodes(statement):
                if isinstance(child, ast.stmt):
                    yield from _statements([child])
                elif isinstance(child, (ast.excepthandler, ast.match_case)):
                    yield from _statements(child.body)


def _defined(statement: ast.stmt) -> list[str]:
    """The module names a statement gives a value to."""
    if isinstance(statement, (*_FUNCTIONS, ast.ClassDef)):
        return [statement.name]
    if not isinstance(statement, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
        return []
    targets = statement.targets if isinstance(statement, ast.Assign) else [statement.target]
    return [
        node.id
        for target in targets
        for node in ast.walk(target)
        if isinstance(node, ast.Name)
    ]


def _tainted(tree: ast.Module, targets: set[str]) -> set[str]:
    """The names through which a use can get to a target."""
    tainted = set(targets)
    size = 0
    while size != len(tainted):
        size = len(tainted)
        for statement in _statements(tree.body):
            used = {n.id for n in ast.walk(statement) if isinstance(n, ast.Name)}
            if used & tainted:
                tainted.update(_defined(statement))
    return tainted


def _run_at_import(node: ast.AST, in_call: bool = False) -> Iterator[ast.AST]:
    """The nodes that are evaluated while the module body runs."""
    yield node
    if isinstance(node, _FUNCTIONS):
        arguments = node.args
        children = [*node.decorator_list, *arguments.defaults, *arguments.kw_defaults]
    elif isinstance(node, ast.Lambda) and not in_call:
        # A lambda that is only stored runs when something calls it.
        children = [*node.args.defaults, *node.args.kw_defaults]
    else:
        children = ast.iter_child_nodes(node)
    inside = in_call or isinstance(node, ast.Call)
    for child in children:
        if child is not None:
            yield from _run_at_import(child, inside)


def _reached(tree: ast.Module, targets: set[str]) -> list[str]:
    tainted = _tainted(tree, targets)
    problems = []
    for statement in tree.body:
        for node in _run_at_import(statement):
            line = getattr(node, "lineno", statement.lineno)
            if isinstance(node, ast.Name) and node.id in tainted:
                # Binding a name of its own does not reach anything.
                if isinstance(node.ctx, ast.Load) or node.id in targets:
                    problems.append(
                        f"line {line}: top-level code uses {node.id}, which would be "
                        "the original function"
                    )
            elif (
                isinstance(node, ast.Name)
                and isinstance(node.ctx, ast.Load)
                and node.id in _BY_TEXT
            ):
                problems.append(f"line {line}: top-level code calls {node.id}")
            elif isinstance(node, ast.Attribute) and ast.unparse(node) == "sys.modules":
                problems.append(f"line {line}: top-level code reads sys.modules")
    return problems


def _signatures(tree: ast.Module, targets: list[dict]) -> list[str]:
    problems = []
    for target in targets:
        name = target["name"]
        found = [
            s for s in tree.body if isinstance(s, ast.FunctionDef) and s.name == name
        ]
        if not found:
            problems.append(f"{name} is not a def at the top level of the file")
            continue
        definition = found[-1]
        arguments = definition.args
        positional = [a.arg for a in (*arguments.posonlyargs, *arguments.args)]
        if definition.decorator_list:
            problems.append(f"{name} is decorated: the decorator keeps the original")
        if (
            positional != target["params"]
            or arguments.vararg
            or arguments.kwarg
            or arguments.kwonlyargs
        ):
            problems.append(f"the parameters of {name} are not the declared ones")
    return problems


def _exception_classes(trees: dict[str, ast.Module]) -> list[str]:
    classes = [
        (file, node)
        for file, tree in trees.items()
        for node in ast.walk(tree)
        if isinstance(node, ast.ClassDef)
    ]
    found: set[str] = set()
    size = -1
    while size != len(found):
        size = len(found)
        for _, node in classes:
            for base in node.bases:
                name = ast.unparse(base).rpartition(".")[2]
                if name in _EXCEPTIONS | found or name.endswith(("Error", "Exception")):
                    found.add(node.name)
    return [
        f"{file}: the exception class {node.name} has a decorator, __init__ or __new__, "
        "whose attributes cannot be given back"
        for file, node in classes
        if node.name in found
        and (
            node.decorator_list
            or any(
                isinstance(s, _FUNCTIONS) and s.name in ("__init__", "__new__")
                for s in node.body
            )
        )
    ]


def main() -> None:
    request = json.load(sys.stdin)
    root, file = request["root"], request["file"]
    trees = {name: _parse(os.path.join(root, name)) for name in request["files"]}
    names = {target["name"] for target in request["targets"]}
    problems = [
        *_signatures(trees[file], request["targets"]),
        *_reached(trees[file], names),
        *_exception_classes(trees),
    ]
    try:
        compile(request["text"].encode("latin-1"), file, "exec")
    except (SyntaxError, ValueError) as error:
        problems.append(f"the file with the block does not compile: {error}")
    json.dump({"problems": problems}, sys.stdout)


if __name__ == "__main__":
    main()
