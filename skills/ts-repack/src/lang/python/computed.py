"""The value of an expression of numbers, as Python computes it (engine.md 7.1)."""

import ast
import functools
import math
import operator
from collections.abc import Callable, Iterator

# A number of more bits takes long to compute and names no input.
_MOST_BITS = 4096
_SAFE_INTEGER = 2**53 - 1
_BINARY: dict[type, Callable] = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod,
    ast.Pow: operator.pow,
    ast.LShift: operator.lshift,
    ast.RShift: operator.rshift,
    ast.BitOr: operator.or_,
    ast.BitAnd: operator.and_,
    ast.BitXor: operator.xor,
}
_UNARY: dict[type, Callable] = {
    ast.USub: operator.neg,
    ast.UAdd: operator.pos,
    ast.Invert: operator.invert,
}
_BUILTINS = {"int": int, "float": float, "round": round, "abs": abs}
_MATH = {"floor": math.floor, "ceil": math.ceil, "trunc": math.trunc, "pow": math.pow}
_SCOPES = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)


def written(modules: dict, module, node: ast.AST) -> int | float | None:
    """The value to give for an operator node: that of the outermost expression.

    None for any other node, for a part of a larger expression that has a value,
    and for a value that names no input.
    """
    if not isinstance(node, (ast.BinOp, ast.UnaryOp, ast.Call)):
        return None
    value = _value(modules, module, node)
    if value is None or _value(modules, module, node.parent) is not None:
        return None
    if isinstance(value, int):
        return value if abs(value) <= _SAFE_INTEGER else None
    return value if math.isfinite(value) else None


def _value(modules, module, node: ast.AST) -> int | float | None:
    """The value of a node, computed once and kept on it.

    A line that uses the one before twice would otherwise double the work. A name
    that leads back to itself meets a node that has no value yet, and so has none.
    """
    if not hasattr(node, "number"):
        node.number = None
        node.number = _evaluate(modules, module, node)
    return node.number


def _evaluate(modules, module, node: ast.AST) -> int | float | None:
    if isinstance(node, ast.Constant):
        return node.value if type(node.value) in (int, float) else None
    if isinstance(node, ast.Name):
        return _named(modules, module, node)
    if isinstance(node, ast.BinOp):
        operation = _BINARY.get(type(node.op))
        operands = [node.left, node.right]
    elif isinstance(node, ast.UnaryOp):
        operation = _UNARY.get(type(node.op))
        operands = [node.operand]
    elif isinstance(node, ast.Call) and not node.keywords:
        operation = _function(module, node.func)
        operands = node.args
    else:
        return None
    if operation is None:
        return None
    values = [_value(modules, module, operand) for operand in operands]
    if any(value is None for value in values):
        return None
    if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Pow, ast.LShift)):
        if abs(values[1]) > 64:
            return None
    try:
        result = operation(*values)
    except (ArithmeticError, TypeError, ValueError):
        return None
    if type(result) is int:
        return result if result.bit_length() <= _MOST_BITS else None
    return result if type(result) is float else None


def _function(module, func: ast.expr) -> Callable | None:
    """The function of numbers that a call names."""
    if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
        binding = module.names.get(func.value.id)
        if binding and binding.kind == "module" and binding.detail == "math":
            return _MATH.get(func.attr)
    if not isinstance(func, ast.Name):
        return None
    binding = module.names.get(func.id)
    if binding is None:
        return _BUILTINS.get(func.id)
    source, _, name = str(binding.detail).partition(":")
    return _MATH.get(name) if binding.kind == "module" and source == "math" else None


def _named(modules, module, node: ast.Name) -> int | float | None:
    """The value of a name that is assigned once, where the node reads it."""
    scope = node.parent
    while not isinstance(scope, ast.Module):
        if isinstance(scope, _SCOPES):
            if stores := _stored_in(scope).get(node.id):
                return _assigned(modules, module, stores)
        scope = scope.parent
    return _of_module(modules, module, node.id, frozenset())


def _of_module(modules, module, name: str, seen: frozenset) -> int | float | None:
    """`seen` holds the imports followed, which may lead around without a value."""
    if (module.file, name) in seen:
        return None
    seen = seen | {(module.file, name)}
    if name in _declared_global(module.tree):
        return None
    if stores := _stored_outside(module.tree).get(name):
        return _assigned(modules, module, stores)
    binding = module.names.get(name)
    if binding is None or binding.kind != "member":
        return None
    file, member = binding.detail
    return _of_module(modules, modules[file], member, seen)


def _outside_scopes(tree: ast.AST) -> Iterator[ast.AST]:
    """The nodes that bind names of the module itself."""
    pending = [tree]
    while pending:
        node = pending.pop()
        yield node
        if not isinstance(node, (*_SCOPES, ast.ClassDef)):
            pending.extend(ast.iter_child_nodes(node))


def _stores(nodes: Iterator[ast.AST]) -> dict[str, list[ast.AST]]:
    """The places among the nodes that bind each name."""
    found: dict[str, list[ast.AST]] = {}
    for node in nodes:
        if isinstance(node, ast.Name):
            if not isinstance(node.ctx, ast.Load):
                found.setdefault(node.id, []).append(node)
        elif isinstance(node, ast.arg):
            found.setdefault(node.arg, []).append(node)
    return found


# A file is walked once, not once for every name its expressions use.


@functools.cache
def _stored_in(scope: ast.AST) -> dict[str, list[ast.AST]]:
    return _stores(ast.walk(scope))


@functools.cache
def _stored_outside(tree: ast.AST) -> dict[str, list[ast.AST]]:
    return _stores(_outside_scopes(tree))


@functools.cache
def _declared_global(tree: ast.AST) -> frozenset[str]:
    return frozenset(
        name
        for node in ast.walk(tree)
        if isinstance(node, ast.Global)
        for name in node.names
    )


def _assigned(modules, module, stores: list) -> int | float | None:
    """The value of the only assignment of a name, when there is just that one."""
    if len(stores) != 1:
        return None
    [store] = stores
    statement = store.parent
    plain = (
        isinstance(statement, ast.Assign)
        and store in statement.targets
        or isinstance(statement, ast.AnnAssign)
        and statement.value is not None
    )
    if not plain:
        return None
    return _value(modules, module, statement.value)
