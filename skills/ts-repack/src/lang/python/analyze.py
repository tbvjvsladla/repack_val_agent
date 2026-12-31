"""What the source of a Python original says (engine.md sections 2.2, 7.1 and 8).

Reads `{"root", "files", "targets"}` from stdin. Without targets it lists the
functions of the files; with targets it traces what each target reaches: the
functions for coverage and the effects the syntax shows. The source is parsed and
never executed.
"""

import ast
import builtins
import functools
import importlib
import json
import math
import os
import sys
import threading
from collections.abc import Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor
from typing import NamedTuple

# `-I` keeps the folder of the script off the path; the rule modules lie there.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import classes
import computed
import outside
import quiet
import required
import shared
import values

_SAFE_INTEGER = 2**53 - 1
_STREAMS = frozenset({"sys.stdout", "sys.stderr"})
_LOG_METHODS = frozenset(
    "critical debug error exception info log warn warning".split()
)
_FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
_Function = ast.FunctionDef | ast.AsyncFunctionDef
_COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
# What the interpreter puts on every module, or on a package, without a binding.
_MODULE_ATTRIBUTES = frozenset(
    "__annotations__ __builtins__ __cached__ __class__ __dict__ __doc__ __file__ "
    "__loader__ __name__ __package__ __path__ __spec__".split()
)

# Types from annotations.

_SIMPLE = {
    "bool": {"kind": "bool"},
    "int": {"kind": "int"},
    "float": {"kind": "float"},
    "str": {"kind": "string"},
    "bytes": {"kind": "bytes"},
    "bytearray": {"kind": "bytes", "mutable": True},
}
_KEY_KINDS = frozenset({"string", "int", "bigint", "bool", "literal"})
_OUTSIDE_KINDS = ("module", "member", "sibling")
# Calls that only compute with what they are given.
_DATA_CALLS = frozenset(
    "abs bool divmod enumerate float format int isinstance len max min pow range "
    "repr reversed round str sum zip".split()
)


def _last_name(node: ast.expr) -> str:
    """`list` for `list`, `List` for `typing.List`."""
    if isinstance(node, ast.Name):
        return node.id
    return node.attr if isinstance(node, ast.Attribute) else ""


def _is_key(decl: dict) -> bool:
    if decl["kind"] == "union":
        return all(map(_is_key, decl["anyOf"]))
    if decl["kind"] == "tuple":
        return all(map(_is_key, decl["items"]))
    return decl["kind"] in _KEY_KINDS


def _union(decls: list) -> dict | None:
    if not decls or None in decls:
        return None
    arms = []
    for decl in decls:
        for arm in decl["anyOf"] if decl["kind"] == "union" else [decl]:
            if arm not in arms:
                arms.append(arm)
    return arms[0] if len(arms) == 1 else {"kind": "union", "anyOf": arms}


def _declaration(node: ast.expr | None) -> dict | None:
    """The declared type an annotation stands for, or None when it settles none."""
    if node is None:
        return None
    if isinstance(node, ast.Constant):
        if node.value is None:
            return {"kind": "null"}
        if isinstance(node.value, str):
            try:
                return _declaration(ast.parse(node.value, mode="eval").body)
            except SyntaxError:
                return None
        return None
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
        return _union([_declaration(node.left), _declaration(node.right)])
    if isinstance(node, ast.Subscript):
        return _generic(_last_name(node.value), node.slice)
    return _SIMPLE.get(_last_name(node))


def _generic(name: str, argument: ast.expr) -> dict | None:
    arguments = argument.elts if isinstance(argument, ast.Tuple) else [argument]
    if name == "Literal":
        values = [a.value for a in arguments if isinstance(a, ast.Constant)]
        if len(values) != len(arguments) or not all(
            isinstance(v, (str, int, float)) for v in values
        ):
            return None
        return _union([{"kind": "literal", "value": v} for v in values])
    if name in ("tuple", "Tuple"):
        if (
            len(arguments) == 2
            and isinstance(arguments[1], ast.Constant)
            and arguments[1].value is Ellipsis
        ):
            items = _declaration(arguments[0])
            return items and {"kind": "list", "items": items, "tuple": True}
        items = [_declaration(a) for a in arguments]
        return None if None in items else {"kind": "tuple", "items": items}
    decls = [_declaration(a) for a in arguments]
    if None in decls:
        return None
    if name == "Optional":
        return _union([decls[0], {"kind": "null"}])
    if name == "Union":
        return _union(decls)
    if name in ("list", "List") and len(decls) == 1:
        return {"kind": "list", "items": decls[0]}
    if name in ("set", "Set", "frozenset", "FrozenSet") and len(decls) == 1:
        if not _is_key(decls[0]):
            return None
        frozen = {"frozen": True} if name in ("frozenset", "FrozenSet") else {}
        return {"kind": "set", "items": decls[0], **frozen}
    if name in ("dict", "Dict") and len(decls) == 2 and _is_key(decls[0]):
        return {"kind": "dict", "keys": decls[0], "values": decls[1], "ordered": True}
    return None


# Modules and their names.


class _Binding(NamedTuple):
    """What a module-level name stands for.

    Attributes:
        kind: "function", "class", "variable", "module" (outside the original),
            "sibling" (a whole source file) or "member" (a name of a source file).
        detail: The node, the module name, the file, or the file and name.
    """

    kind: str
    detail: object


class _Module:
    """One parsed source file and its top-level names."""

    def __init__(self, file: str, tree: ast.Module, files: list[str]) -> None:
        self.file = file
        self.tree = tree
        self.names: dict[str, _Binding] = {}
        # Every expression a variable is bound to, and every one that is put into it.
        self.values: dict[str, list[ast.expr | None]] = {}
        self.added: dict[str, list[ast.expr]] = {}
        # Loop variables of the module body, with what they run over.
        self.loops: dict[str, ast.expr] = {}
        self.stars: list[str] = []
        # The other outside things a `global` function may give a name, and the
        # functions that give it what cannot be told.
        self.others: dict[str, list[_Binding]] = {}
        self.unknown: dict[str, list[ast.AST]] = {}
        # The names the module body gives more than `None`.
        self.of_body: frozenset = frozenset()
        # Every `def` and `class` of a name, also one a later binding replaces.
        self.defs: dict[str, list[_Function | ast.ClassDef]] = {}
        # The expressions that are unpacked: a name gets one of their parts.
        self.unpacked: set[int] = set()
        self._files = files
        for statement in _top_level(tree.body):
            self._bind(statement)
        self._bind_elsewhere()
        self._bind_globals()

    def _bind_elsewhere(self) -> None:
        """The bindings that are not a statement of their own or name no import."""
        for node in _own_nodes(self.tree):
            if isinstance(node, ast.NamedExpr):
                self._bind_part(node.target, node.value)
            elif isinstance(node, ast.withitem) and node.optional_vars:
                # What it gets is made from the context, or is the context.
                self.unpacked.add(id(node.context_expr))
                self._bind_part(node.optional_vars, node.context_expr)
            elif isinstance(node, ast.ExceptHandler) and node.name:
                self._name_as(node.name, _Binding("variable", node))
            elif type(node).__name__ == "TypeAlias":
                self._name_as(node.name.id, _Binding("variable", node.name))

    def _bind_part(self, target: ast.expr, value: ast.expr) -> None:
        """Binds a target to an expression that may only mean something where it
        is written, as one that names the variable of a comprehension.
        """
        self._assign_to(target, value if self._means_here(value) else None)

    def _means_here(self, expression: ast.expr) -> bool:
        """Whether every name the expression reads is one of the module body."""
        return all(
            node.id in self.names or node.id in self.loops or hasattr(builtins, node.id)
            for node in ast.walk(expression)
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load)
        )

    def _bind_globals(self) -> None:
        """What a function or class body binds in the module through `global`."""
        # What the module body binds itself keeps the values it is given there.
        of_body = frozenset(self.names)
        self.of_body = frozenset(
            name for name in of_body if not self._placeholder(name)
        )
        for scope in ast.walk(self.tree):
            if not isinstance(scope, (*_FUNCTIONS, ast.ClassDef)):
                continue
            own = list(_own_nodes(scope))
            declared = {
                name
                for node in own
                if isinstance(node, ast.Global)
                for name in node.names
            }
            if declared:
                local = self._local_values(scope, own, declared)
                for node in own:
                    self._bind_global(node, declared, of_body, scope, local)

    def _placeholder(self, name: str) -> bool:
        """Whether the name has nothing but `None` from the module body."""
        binding = self.names.get(name)
        if binding is None:
            return True
        return binding.kind == "variable" and all(
            isinstance(value, ast.Constant) and value.value is None
            for value in self.values.get(name, [])
        )

    def _also(self, name: str, binding: _Binding) -> None:
        """Binds what a `global` function gives a name, hiding nothing it has."""
        current = self.names.get(name)
        outside_of = current is not None and current.kind in _OUTSIDE_KINDS
        if current is None or (not outside_of and self._placeholder(name)):
            self.names[name] = binding
        elif _told(current) != _told(binding):
            others = self.others.setdefault(name, [])
            if all(_told(other) != _told(binding) for other in others):
                others.append(binding)

    def _local_values(
        self, scope: ast.AST, own: list[ast.AST], declared: set[str]
    ) -> dict[str, list]:
        """What each local of a function or class body is given: an import binding,
        an expression, or None for what cannot be told.
        """
        given: dict[str, list] = {}

        def give(name: str, value: object) -> None:
            if name not in declared:
                given.setdefault(name, []).append(value)

        if isinstance(scope, _FUNCTIONS):
            for argument in ast.walk(scope.args):
                if isinstance(argument, ast.arg):
                    give(argument.arg, None)
        for node in own:
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                for name, binding in self.imported(node):
                    give(name, binding)
            elif isinstance(node, (ast.Name, ast.ExceptHandler)) or _captured(node):
                if isinstance(node, ast.Name):
                    if isinstance(node.ctx, ast.Store):
                        if not isinstance(node.parent, ast.AugAssign):
                            give(node.id, _value_given(node))
                elif isinstance(node, ast.ExceptHandler):
                    if node.name:
                        give(node.name, None)
                else:
                    give(_captured(node), None)
        return given

    def _stands_for(
        self, value: ast.expr | None, local: dict, seen: set
    ) -> list[_Binding] | None:
        """The outside things or source files an expression of a function may be,
        or None when that cannot be told. What a call or an operation makes is
        followed where it is written, so it names none.
        """
        if value is None:
            return None
        if isinstance(value, ast.Name):
            return self._name_stands_for(value.id, local, seen)
        if isinstance(value, ast.Attribute):
            base = self._stands_for(value.value, local, seen)
            return base and [self._attribute_of(found, value.attr) for found in base]
        if isinstance(value, ast.Subscript):
            return None if self._stands_for(value.value, local, seen) != [] else []
        if isinstance(value, ast.NamedExpr):
            return self._stands_for(value.value, local, seen)
        if isinstance(value, ast.IfExp):
            parts = [value.body, value.orelse]
        elif isinstance(value, ast.BoolOp):
            parts = value.values
        elif isinstance(value, (ast.Tuple, ast.List, ast.Set)):
            parts = value.elts
        elif isinstance(value, ast.Dict):
            parts = value.values
        else:
            return []
        found = [self._stands_for(part, local, seen) for part in parts]
        if None in found:
            return None
        return [binding for part in found for binding in part]

    def _name_stands_for(
        self, name: str, local: dict, seen: set
    ) -> list[_Binding] | None:
        if name not in local:
            binding = self.names.get(name)
            return [binding] if binding and binding.kind in _OUTSIDE_KINDS else []
        if name in seen:
            return []
        found: list[_Binding] = []
        for value in local[name]:
            if isinstance(value, _Binding):
                found.append(value)
                continue
            part = self._stands_for(value, local, {*seen, name})
            if part is None:
                return None
            found += part
        return found

    def _attribute_of(self, base: _Binding, name: str) -> _Binding:
        if base.kind == "module":
            return _Binding("module", f"{base.detail}.{name}")
        if base.kind == "sibling":
            return _Binding("member", (str(base.detail), name))
        return base

    def _bind_global(
        self,
        node: ast.AST,
        declared: set[str],
        of_body: frozenset,
        scope: ast.AST,
        local: dict,
    ) -> None:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            for name, binding in self.imported(node):
                if name in declared:
                    self._also(name, binding)
            return
        if isinstance(node, (*_FUNCTIONS, ast.ClassDef)):
            if node.name in declared:
                self.defs.setdefault(node.name, []).append(node)
                kind = "class" if isinstance(node, ast.ClassDef) else "function"
                self._name_as(node.name, _Binding(kind, node))
            return
        if isinstance(node, ast.Name):
            name = None if isinstance(node.ctx, ast.Load) else node.id
        elif isinstance(node, ast.ExceptHandler):
            name = node.name
        else:
            name = _captured(node)
        if name not in declared:
            return
        stored = isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store)
        if stored and not isinstance(node.parent, ast.AugAssign):
            self._given(name, node, _value_given(node), of_body, scope, local)
        elif isinstance(node, ast.ExceptHandler) or _captured(node):
            self.unknown.setdefault(name, []).append(scope)
        if name not in self.names:
            self.names[name] = _Binding("variable", node)

    def _given(
        self,
        name: str,
        target: ast.Name,
        value: ast.expr | None,
        of_body: frozenset,
        scope: ast.AST,
        local: dict,
    ) -> None:
        """One place where a function gives a `global` name a value."""
        found = self._stands_for(value, local, set())
        if found is None:
            self.unknown.setdefault(name, []).append(scope)
            return
        for binding in found:
            self._also(name, binding)
        direct = isinstance(target.parent, (ast.Assign, ast.AnnAssign, ast.NamedExpr))
        if direct and name not in of_body and self._means_here(value):
            self._name_as(name, _Binding("variable", target))
            self.values.setdefault(name, []).append(value)

    def _bind(self, statement: ast.stmt) -> None:
        if isinstance(statement, (*_FUNCTIONS, ast.ClassDef)):
            self.defs.setdefault(statement.name, []).append(statement)
        if isinstance(statement, _Function):
            self._name_as(statement.name, _Binding("function", statement))
        elif isinstance(statement, ast.ClassDef):
            self._name_as(statement.name, _Binding("class", statement))
            self._global_members(statement)
        elif isinstance(statement, (ast.Import, ast.ImportFrom)):
            for name, binding in self.imported(statement):
                if name == "*":
                    self.stars.append(str(binding.detail))
                else:
                    self.names[name] = binding
        elif isinstance(statement, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            self._assign(statement)
        elif isinstance(statement, ast.For):
            for node in ast.walk(statement.target):
                if isinstance(node, ast.Name):
                    self.loops[node.id] = statement.iter
        elif isinstance(statement, ast.Match):
            for case in statement.cases:
                for node in ast.walk(case.pattern):
                    if name := _captured(node):
                        # What it gets is a part of the subject, or the subject.
                        self.unpacked.add(id(statement.subject))
                        self._name_as(name, _Binding("variable", node))
                        self.values.setdefault(name, []).append(statement.subject)
        elif isinstance(statement, ast.Expr):
            self._add(statement.value)

    def _global_members(self, definition: ast.ClassDef) -> None:
        """`enum.global_enum` puts the members of a class among the module's names."""
        for decorator in definition.decorator_list:
            head, _, rest = _dotted(decorator).partition(".")
            binding = self.names.get(head)
            if binding is None or binding.kind != "module":
                continue
            imported = str(binding.detail).replace(":", ".")
            if ".".join(filter(None, (imported, rest))) != "enum.global_enum":
                continue
            for node in definition.body:
                targets = node.targets if isinstance(node, ast.Assign) else []
                for target in targets:
                    if isinstance(target, ast.Name) and not target.id.startswith("_"):
                        # A use of the member is a use of its class.
                        of_class = (self.file, definition.name)
                        self._name_as(target.id, _Binding("member", of_class))

    def _name_as(self, name: str, binding: _Binding) -> None:
        """Binds a definition or variable, which never hides an import of the name.

        Which of the two a run sees depends on the machine, as with a fallback in
        `except ImportError`, so the outside name is the one to analyse.
        """
        current = self.names.get(name)
        if current is None or current.kind not in ("module", "member", "sibling"):
            self.names[name] = binding

    def _assign(self, statement: ast.Assign | ast.AnnAssign | ast.AugAssign) -> None:
        targets = (
            statement.targets
            if isinstance(statement, ast.Assign)
            else [statement.target]
        )
        # A bare annotation binds nothing.
        if statement.value is None:
            return
        for target in targets:
            if isinstance(target, ast.Subscript) and isinstance(target.value, ast.Name):
                self.added.setdefault(target.value.id, []).append(statement.value)
                continue
            self._assign_to(target, statement.value)

    def _assign_to(self, target: ast.expr, value: ast.expr | None) -> None:
        if isinstance(target, ast.Name):
            self._name_as(target.id, _Binding("variable", target))
            if value is not None:
                self.values.setdefault(target.id, []).append(value)
        elif isinstance(target, (ast.Tuple, ast.List)):
            paired = (
                isinstance(value, (ast.Tuple, ast.List))
                and len(value.elts) == len(target.elts)
                and not any(isinstance(part, ast.Starred) for part in value.elts)
            )
            if not paired and value is not None:
                self.unpacked.add(id(value))
            parts = value.elts if paired else [value] * len(target.elts)
            for name, part in zip(target.elts, parts, strict=True):
                self._assign_to(name, part)
        elif isinstance(target, ast.Starred):
            self._assign_to(target.value, value)

    def _add(self, call: ast.expr) -> None:
        """`TABLE.append(x)` and the like in the module body."""
        if (
            isinstance(call, ast.Call)
            and isinstance(call.func, ast.Attribute)
            and isinstance(call.func.value, ast.Name)
            and call.func.attr in ("append", "add", "insert", "setdefault")
            and call.args
        ):
            name = call.func.value.id
            self.added.setdefault(name, []).append(call.args[-1])

    def imported(
        self, statement: ast.Import | ast.ImportFrom
    ) -> Iterator[tuple[str, _Binding]]:
        """The names an import statement in this file binds."""
        if isinstance(statement, ast.Import):
            for alias in statement.names:
                name = alias.asname or alias.name.partition(".")[0]
                module = alias.name if alias.asname else name
                sibling = self._sibling(module.split("."))
                if sibling:
                    yield name, _Binding("sibling", sibling)
                else:
                    yield name, _Binding("module", alias.name)
            return
        base = statement.module.split(".") if statement.module else []
        if statement.level:
            folder = self.file.split("/")[:-1]
            base = folder[: len(folder) - statement.level + 1] + base
        for alias in statement.names:
            name = alias.asname or alias.name
            if alias.name == "*":
                source = self._sibling(base)
                module = "." * statement.level + (statement.module or "")
                yield "*", _Binding("sibling" if source else "module", source or module)
                continue
            submodule = self._sibling([*base, alias.name])
            source = self._sibling(base)
            if submodule:
                yield name, _Binding("sibling", submodule)
            elif source:
                yield name, _Binding("member", (source, alias.name))
            else:
                module = "." * statement.level + (statement.module or "")
                yield name, _Binding("module", f"{module}:{alias.name}")

    def _sibling(self, parts: list[str]) -> str | None:
        path = "/".join(parts)
        candidates = (f"{path}.py", f"{path}/__init__.py" if path else "__init__.py")
        found = next((c for c in candidates if c in self._files), None)
        if found or not path or parts[0] in sys.stdlib_module_names:
            return found
        # A folder of source files without `__init__.py` is a package of its own.
        folder = f"{path}/"
        inside = any(file.startswith(folder) for file in self._files)
        return folder if inside else None

    def _folder(self) -> str | None:
        """The folder of the modules of a package, or None for any other file."""
        if self.file.endswith("/"):
            return self.file
        head, _, last = self.file.rpartition("/")
        if last != "__init__.py":
            return None
        return f"{head}/" if head else ""

    def submodule(self, name: str) -> str | None:
        """The source file of a module of this package."""
        folder = self._folder()
        if folder is None:
            return None
        return self._sibling([*folder.split("/")[:-1], name])

    def submodules(self) -> list[str]:
        """The names of the modules of this package among the source files."""
        folder = self._folder()
        if folder is None:
            return []
        inside = (f.removeprefix(folder) for f in self._files if f.startswith(folder))
        names = {path.partition("/")[0].removesuffix(".py") for path in inside}
        return sorted(names - {"__init__"})

    def lookup(self, name: str) -> "_Binding | None":
        """What another file gets for a name of this module."""
        binding = self.names.get(name)
        if binding is None and (found := self.submodule(name)):
            return _Binding("sibling", found)
        return binding


def _told(binding: _Binding) -> tuple:
    """What tells two bindings apart."""
    detail = binding.detail
    return binding.kind, id(detail) if isinstance(detail, ast.AST) else detail


def _value_given(target: ast.Name) -> ast.expr | None:
    """What an assignment puts in the name, or None for any other binding and for
    a part of a value that cannot be told apart.
    """
    node: ast.AST = target
    path: list[tuple[int, int]] = []
    while isinstance(node.parent, (ast.Tuple, ast.List, ast.Starred)):
        outer = node.parent
        if not isinstance(outer, ast.Starred):
            position = next(i for i, part in enumerate(outer.elts) if part is node)
            path.append((position, len(outer.elts)))
        node = outer
    owner = node.parent
    if isinstance(owner, ast.NamedExpr):
        return owner.value
    if not isinstance(owner, (ast.Assign, ast.AnnAssign)) or owner.value is None:
        return None
    value = owner.value
    for position, size in reversed(path):
        paired = isinstance(value, (ast.Tuple, ast.List)) and len(value.elts) == size
        if not paired:
            # What a call makes is followed where it is written.
            return value if isinstance(value, ast.Call) else None
        value = value.elts[position]
    return value


def _captured(node: ast.AST) -> str | None:
    """The name a pattern of `match` binds, if the node is one that binds a name."""
    if isinstance(node, (ast.MatchAs, ast.MatchStar)):
        return node.name
    return node.rest if isinstance(node, ast.MatchMapping) else None


def _own_nodes(scope: ast.AST) -> Iterator[ast.AST]:
    """The nodes a module, function or class body runs as its own scope."""
    pending = list(ast.iter_child_nodes(scope))
    while pending:
        node = pending.pop()
        yield node
        if _is_main_guard(node):
            pending.extend([node.test, *node.orelse])
        elif isinstance(node, (*_FUNCTIONS, ast.ClassDef, ast.Lambda)):
            # Decorators, defaults and bases run outside the body.
            for field, value in ast.iter_fields(node):
                if field != "body":
                    items = value if isinstance(value, list) else [value]
                    pending.extend(i for i in items if isinstance(i, ast.AST))
        else:
            pending.extend(ast.iter_child_nodes(node))


def _top_level(body: list[ast.stmt]) -> Iterator[ast.stmt]:
    """The statements that bind module names, also inside `if`, `try` and loops."""
    for statement in body:
        yield statement
        compound = (ast.If, ast.Try, ast.TryStar, ast.With, ast.For, ast.While)
        if _is_main_guard(statement):
            # Importing the file does not run it.
            yield from _top_level(statement.orelse)
        elif isinstance(statement, compound):
            for field in ("body", "orelse", "finalbody"):
                yield from _top_level(getattr(statement, field, []))
            for handler in getattr(statement, "handlers", []):
                yield from _top_level(handler.body)
        elif isinstance(statement, ast.Match):
            for case in statement.cases:
                yield from _top_level(case.body)


def _parse(root: str, files: list[str]) -> dict[str, _Module]:
    modules = {}
    for file in files:
        with open(os.path.join(root, file), "rb") as source:
            tree = ast.parse(source.read(), filename=file)
        for parent in ast.walk(tree):
            for child in ast.iter_child_nodes(parent):
                child.parent = parent
        modules[file] = _Module(file, tree, files)
    for file in files:
        parts = file.split("/")[:-1]
        for depth in range(1, len(parts) + 1):
            folder = "/".join(parts[:depth])
            if f"{folder}/__init__.py" not in files:
                empty = ast.Module(body=[], type_ignores=[])
                modules[f"{folder}/"] = _Module(f"{folder}/", empty, files)
    for module in modules.values():
        _expand_stars(modules, module, set())
    return modules


def _expand_stars(modules: dict[str, _Module], module: _Module, seen: set) -> None:
    """Gives the module the names its star imports bring in."""
    if module.file in seen:
        return
    seen.add(module.file)
    for star in module.stars:
        if star in modules:
            source = modules[star]
            _expand_stars(modules, source, seen)
            listed = _listed(source)
            for name in [*source.names, *source.loops]:
                if name in listed or not name.startswith("_"):
                    module.names.setdefault(name, _Binding("member", (star, name)))
        elif star in outside.STAR_MODULES:
            imported = importlib.import_module(star)
            public = [n for n in dir(imported) if not n.startswith("_")]
            for name in getattr(imported, "__all__", public):
                module.names.setdefault(name, _Binding("module", f"{star}:{name}"))


def _listed(module: _Module) -> set[str]:
    """The names `__all__` spells out, which a star import takes whatever they are."""
    return {
        node.value
        for expression in module.values.get("__all__", [])
        if expression is not None
        for node in ast.walk(expression)
        if isinstance(node, ast.Constant) and isinstance(node.value, str)
    }


def _resolve(module: _Module, expression: ast.expr) -> str:
    """The outside or builtin name an expression stands for, else an empty string."""
    dotted = _dotted(expression)
    root, _, rest = dotted.partition(".")
    binding = module.names.get(root)
    if binding is None:
        builtin = root and hasattr(builtins, root)
        return dotted if builtin else ""
    if binding.kind != "module":
        return ""
    base = str(binding.detail).replace(":", ".")
    return f"{base}.{rest}" if rest else base


def _enum(definition: ast.ClassDef) -> bool:
    return any(_last_name(base).endswith(("Enum", "Flag")) for base in definition.bases)


def _class_variables(definition: ast.ClassDef) -> dict[str, ast.expr]:
    found = {}
    for statement in definition.body:
        if isinstance(statement, (ast.Assign, ast.AnnAssign)) and statement.value:
            targets = getattr(statement, "targets", None) or [statement.target]
            for target in targets:
                if isinstance(target, ast.Name):
                    found[target.id] = statement.value
    return found


class _Values:
    """The values of the module variables, as far as the source tells."""

    def __init__(self, modules: dict[str, _Module]) -> None:
        self._modules = modules
        self._known: dict[tuple[str, str], values.Value] = {}
        self._loaded: set[int] | None = None
        self._set: set[str] | None = None
        self._constants: dict[tuple[int, str], values.Value] = {}

    def loaded(self) -> set[int]:
        """The functions that run while the files are imported."""
        if self._loaded is None:
            self._loaded = self.flow(set()).counted
        return self._loaded

    def flow(self, keys: set[tuple[str, str]]) -> shared.Flow:
        """Where the values of these module variables go during the import."""
        flow = shared.Flow(
            self._modules,
            keys,
            self.of,
            self.made,
            _scope_bindings,
            skips=_is_main_guard,
            speaks=lambda module, call: _speaks(self._modules, module, call),
        )
        flow.run([])
        return flow

    def of_attribute(
        self, module: _Module, definition: ast.ClassDef, name: str
    ) -> values.Value:
        """What a class attribute holds. A constant made of other constants is
        followed through the names of the body and the attributes of other classes.
        """
        made = self.made(module, _class_variables(definition).get(name))
        if values.immutable(made):
            return made
        constant = self._constant_of(module, definition, name)
        return constant if values.immutable(constant) else made

    def _constant_of(
        self, module: _Module, definition: ast.ClassDef, name: str
    ) -> values.Value:
        """The value of an attribute that its body binds once and nothing sets
        anew, else unknown.
        """
        key = id(definition), name
        if key not in self._constants:
            # Classes that take each other's constants stay unknown.
            self._constants[key] = values.UNKNOWN
            self._constants[key] = self._resolve_constant(module, definition, name)
        return self._constants[key]

    def _resolve_constant(
        self, module: _Module, definition: ast.ClassDef, name: str
    ) -> values.Value:
        found = None
        if name not in self._set_attributes():
            found = classes.only_binding(definition, name)
        if found is None:
            return values.UNKNOWN
        expression, bound = found

        def named(other: str) -> values.Value:
            if bound(other):
                return self._constant_of(module, definition, other)
            return self.of(module, other)

        maker = values.Maker(
            named,
            lambda callee: _resolve(module, callee),
            lambda node: self._of_class(module, node),
        )
        return maker.value(expression, {})

    def _of_class(self, module: _Module, node: ast.Attribute) -> values.Value | None:
        """`Base.RAW`, where `Base` is a class of the original; None otherwise."""
        if not isinstance(node.value, ast.Name):
            return None
        source, name = module, node.value.id
        binding = source.names.get(name)
        while binding and binding.kind == "member":
            file, name = binding.detail
            source = self._modules[file]
            binding = source.names.get(name)
        # A member of an `Enum` is not the value it was made with.
        if not binding or binding.kind != "class" or _enum(binding.detail):
            return None
        return self._constant_of(source, binding.detail, node.attr)

    def _set_attributes(self) -> set[str]:
        """The attribute names that code of the files assigns or deletes, apart
        from those it puts on an instance through `self`.
        """
        if self._set is None:
            self._set = {
                node.attr
                for module in self._modules.values()
                for node in ast.walk(module.tree)
                if isinstance(node, ast.Attribute)
                and not isinstance(node.ctx, ast.Load)
                and _dotted(node.value) != "self"
            }
        return self._set

    def of(self, module: _Module, name: str) -> values.Value:
        """What the module name stands for."""
        key = module.file, name
        if key not in self._known:
            # A value that refers to itself stays unknown.
            self._known[key] = values.UNKNOWN
            self._known[key] = self._find(module, name)
        return self._known[key]

    def made(self, module: _Module, node: ast.expr | None) -> values.Value:
        """The value an expression of the module makes."""
        maker = values.Maker(
            lambda name: self.of(module, name),
            lambda expression: _resolve(module, expression),
        )
        return maker.value(node, {})

    def _find(self, module: _Module, name: str) -> values.Value:
        binding = module.names.get(name)
        if binding is None:
            if name in module.loops:
                made = values.element(self.made(module, module.loops[name]))
                return made if values.immutable(made) else values.UNKNOWN
            return values.CALLABLE if hasattr(builtins, name) else values.UNKNOWN
        if binding.kind in ("function", "class"):
            return values.CALLABLE
        if binding.kind == "member":
            file, original = binding.detail
            return self.of(self._modules[file], original)
        if binding.kind != "variable":
            return values.UNKNOWN
        found = values.join(
            values.element(self.made(module, node))
            if id(node) in module.unpacked
            else self.made(module, node)
            for node in module.values.get(name, [None])
        )
        added = [self.made(module, node) for node in module.added.get(name, [])]
        if added and found.family != "unknown":
            items = added if found.item is None else [found.item, *added]
            found = values.Value(found.family, values.join(items))
        return found


def _dotted(node: ast.expr) -> str:
    """`a.b.c` for an attribute chain on a name, else an empty string."""
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = _dotted(node.value)
        return base and f"{base}.{node.attr}"
    return ""


@functools.cache
def _scope_bindings(
    function: _Function | ast.Lambda, module: _Module
) -> tuple[dict[str, _Binding], set[str]]:
    """The names local to a function, and those it declares global."""
    names: dict[str, _Binding] = {}
    declared: set[str] = set()
    arguments = function.args
    for argument in ast.walk(arguments):
        if isinstance(argument, ast.arg):
            names[argument.arg] = _Binding("local", argument)
    body = function.body if isinstance(function.body, list) else [function.body]
    pending: list[ast.AST] = list(body)
    while pending:
        node = pending.pop()
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            names.update(module.imported(node))
        elif isinstance(node, ast.Global):
            declared.update(node.names)
        elif isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
            names[node.id] = _Binding("local", node)
        elif isinstance(node, ast.ExceptHandler) and node.name:
            names[node.name] = _Binding("local", node)
        elif captured := _captured(node):
            names[captured] = _Binding("local", node)
        if isinstance(node, (*_FUNCTIONS, ast.ClassDef)):
            names[node.name] = _Binding("local", node)
        elif not isinstance(node, ast.Lambda):
            pending.extend(ast.iter_child_nodes(node))
    for name in declared:
        names.pop(name, None)
    return names, declared


def _is_logger(module: _Module, value: ast.expr | None) -> bool:
    """Whether the expression makes a logger, which only speaks."""
    return (
        isinstance(value, ast.Call)
        and _resolve(module, value.func) == "logging.getLogger"
    )


def _speaks(modules: dict[str, _Module], module: _Module, call: ast.Call) -> bool:
    """Whether the call is `print` to the terminal, or a method of `logging` or of
    one of its loggers.
    """
    if _logs(modules, module, call.func):
        return True
    if not isinstance(call.func, ast.Name) or call.func.id != "print":
        return False
    # A local of a function around it may be what is called.
    scope: ast.AST = call
    while not isinstance(scope, ast.Module):
        scope = scope.parent
        if isinstance(scope, _FUNCTIONS) and "print" in _scope_bindings(scope, module)[0]:
            return False
    return _resolve(module, call.func) == "print" and all(
        keyword.arg != "file" or _resolve(module, keyword.value) in _STREAMS
        for keyword in call.keywords
    )


def _logs(modules: dict[str, _Module], module: _Module, method: ast.expr) -> bool:
    """Whether the callee is a method of `logging` or of one of its loggers."""
    if not isinstance(method, ast.Attribute) or method.attr not in _LOG_METHODS:
        return False
    receiver = method.value
    if _resolve(module, receiver) == "logging" or _is_logger(module, receiver):
        return True
    if isinstance(receiver, ast.Attribute):
        return _class_logger(module, receiver)
    if not isinstance(receiver, ast.Name):
        return False
    # A local shadows the module name from its function on.
    scope: ast.AST = receiver
    while not isinstance(scope, ast.Module):
        scope = scope.parent
        if isinstance(scope, _FUNCTIONS):
            given = [
                node.parent.value
                for node in ast.walk(scope)
                if isinstance(node, ast.Name)
                and node.id == receiver.id
                and isinstance(node.ctx, ast.Store)
                and isinstance(node.parent, ast.Assign)
            ]
            if given:
                return all(_is_logger(module, value) for value in given)
            if any(
                isinstance(node, ast.arg) and node.arg == receiver.id
                for node in ast.walk(scope.args)
            ):
                return False
    source, name = module, receiver.id
    binding = source.names.get(name)
    while binding and binding.kind == "member":
        file, name = binding.detail
        source = modules[file]
        binding = source.names.get(name)
    values_of = source.values.get(name, [])
    return bool(values_of) and all(
        _is_logger(source, value) for value in values_of
    )

def _class_logger(module: _Module, receiver: ast.Attribute) -> bool:
    """`self.log`, where the class body makes a logger of `log`."""
    if _dotted(receiver).partition(".")[0] not in ("self", "cls"):
        return False
    owner: ast.AST = receiver
    while not isinstance(owner, (ast.ClassDef, ast.Module)):
        owner = owner.parent
    if isinstance(owner, ast.Module):
        return False
    return _is_logger(module, _class_variables(owner).get(receiver.attr))


def _keeps_logger(module: _Module, statement: ast.stmt) -> bool:
    assigns = isinstance(statement, (ast.Assign, ast.AnnAssign))
    return assigns and _is_logger(module, statement.value)


def _body_bindings(
    module: _Module, statement: ast.stmt, bound: set[str]
) -> dict[str, _Binding]:
    """The names a statement of a class body finds in that body."""
    names = {name: _Binding("local", statement) for name in bound}
    for node in ast.walk(statement):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            names.update(module.imported(node))
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            if node.id not in module.names and not hasattr(builtins, node.id):
                names[node.id] = _Binding("local", node)
    return names


def _around(module: _Module, node: ast.AST) -> list:
    """The locals and `global` names of the functions that hold the node."""
    scopes = []
    while not isinstance(node, ast.Module):
        node = node.parent
        if isinstance(node, (*_FUNCTIONS, ast.Lambda)):
            scopes.insert(0, _scope_bindings(node, module))
    return scopes


def _outer_local(module: _Module, function: _Function, default: ast.expr) -> bool:
    """Whether the default of a nested function names a local of the one around it."""
    if not isinstance(default, ast.Name):
        return False
    outer: ast.AST = function.parent
    while not isinstance(outer, (*_FUNCTIONS, ast.ClassDef, ast.Module)):
        outer = outer.parent
    if not isinstance(outer, _FUNCTIONS):
        return False
    binding = _scope_bindings(outer, module)[0].get(default.id)
    return binding is not None and binding.kind == "local"


# Attributes that lead from a value to the interpreter or to other modules.
_ESCAPES = frozenset(
    "__base__ __bases__ __builtins__ __closure__ __code__ __dict__ __getattribute__ "
    "__globals__ __mro__ __setattr__ __subclasses__ f_back f_builtins f_globals "
    "gi_frame tb_frame __traceback__".split()
)


def _constant_int(node: ast.AST) -> int | None:
    """The value of an expression of small integer literals, or None."""
    if isinstance(node, ast.Constant):
        value = node.value
        return value if type(value) is int and abs(value) <= _SAFE_INTEGER else None
    if not isinstance(node, ast.BinOp):
        return None
    left, right = _constant_int(node.left), _constant_int(node.right)
    if left is None or right is None:
        return None
    if isinstance(node.op, ast.Add):
        return left + right
    if isinstance(node.op, ast.Sub):
        return left - right
    if isinstance(node.op, ast.Mult):
        return left * right
    # A large exponent would take long to compute and names no input.
    if isinstance(node.op, (ast.Pow, ast.LShift)) and 0 <= right <= 64:
        return left**right if isinstance(node.op, ast.Pow) else left << right
    return None


class _Reach:
    """What one function and everything of the original it reaches refer to."""

    def __init__(
        self,
        modules: dict[str, _Module],
        known: _Values,
        target: str,
        file: str,
        start: _Function,
        only: set[int] | frozenset = frozenset(),
    ) -> None:
        """`only` holds the functions that only the import is meant to run."""
        self._prepare(modules, known, target, only)
        self._follow(modules[file], start)
        self._judge(modules[file], start.name, start)
        self._definitions(modules[file], start.name)
        self._drain()

    def _prepare(
        self,
        modules: dict[str, _Module],
        known: _Values,
        target: str,
        only: set[int] | frozenset,
    ) -> None:
        self._only = only
        # Set for the code of the import that fills module values, of which only
        # what it reads outside is said.
        self._filling = False
        # The module names the read code uses, by file and name.
        self.reads: set[tuple[str, str]] = set()
        # Refusals and requests from such functions, which the run brings back when
        # one of them runs during a call.
        self.deferred: list[tuple[ast.AST, str, dict]] = []
        self.functions: list[tuple[str, ast.AST]] = []
        # Everything that was read: the code a call of the target may run.
        self.read: list[tuple[str, ast.AST]] = []
        self.constants: dict[tuple, str | int | float] = {}
        self.effects: dict[tuple, dict] = {}
        # The values of the expressions of numbers that were read.
        self.computed: dict[tuple, int | float] = {}
        # The module variables the worker has to see and compare.
        self.compare: dict[tuple[str, str], dict] = {}
        self._modules = modules
        self._values = known
        self._target = target
        self._seen: set[int] = set()
        # The modules whose every name is being followed, which may hand each other on.
        self._whole: set[str] = set()
        self._pending: list[tuple[_Module, ast.AST]] = []
        # The names of the attributes the read code reads, the classes it reached,
        # and those of which it may read any attribute.
        self.attributes: set[str] = set()
        self._classes: dict[int, tuple[_Module, ast.ClassDef]] = {}
        self.whole: set[int] = set()
        # The module variables it used in another way than reading a part by name.
        self.loose = False
        # The statements of class bodies to read, with the names bound for them.
        self._bodies: dict[int, set[str]] = {}
        # The places that change a module value, given for the code that fills
        # them, and the statements of that code which fill nothing.
        self._changes: set[int] | None = None
        self._caught: frozenset[int] = frozenset()
        self._quiet: set[int] = set()
        # Set while the initializer of a module variable is read; it ran at import.
        self._initializer = False

    @classmethod
    def of_import(
        cls,
        modules: dict[str, _Module],
        known: _Values,
        target: str,
        units: list[tuple[_Module, ast.AST]],
        of_calls: "_Reach",
        changes: set[int],
        caught: frozenset[int],
    ) -> "_Reach":
        """What code of the import that fills module values reads, for a target
        whose calls read `of_calls`.
        """
        reach = cls.__new__(cls)
        reach._prepare(modules, known, target, frozenset())
        reach._filling = True
        reach._changes = changes
        reach._caught = caught
        reach.attributes |= of_calls.attributes
        reach.whole |= of_calls.whole
        reach.loose = of_calls.loose
        for module, node in units:
            reach._follow(module, node)
        reach._drain()
        return reach

    def _drain(self) -> None:
        filling = self._filling
        while self._pending or self._read_bodies():
            module, node = self._pending.pop()
            self._initializer = not isinstance(node, _Function)
            bound = self._bodies.get(id(node))
            # A class body runs at import, so its writes are not those of a call.
            self._filling = filling or bound is not None
            if bound is not None:
                scopes = [(_body_bindings(module, node, bound), set())]
            elif filling:
                scopes = _around(module, node)
            else:
                scopes = []
            self._visit(module, node, scopes)
        self._filling = filling

    def _read_bodies(self) -> bool:
        """Queues what class bodies make the attributes read so far from."""
        queued = list(self._classes.values())
        # A nested class that is read joins the queue while it is gone through.
        for source, definition in queued:
            whole = self.loose and self._filling or id(definition) in self.whole
            if whole:
                self.whole.add(id(definition))
                for base in definition.bases:
                    self.whole.update(map(id, self._named_classes(source, base)))
            wanted = None if whole else self.attributes
            for statement, bound in classes.made_from(definition, wanted):
                if isinstance(statement, ast.ClassDef):
                    if whole:
                        self.whole.add(id(statement))
                    if id(statement) not in self._seen:
                        queued.append((source, statement))
                    self._class(source, statement)
                elif _keeps_logger(source, statement):
                    continue
                elif id(statement) not in self._bodies:
                    self._bodies[id(statement)] = bound
                    self._pending.append((source, statement))
        return bool(self._pending)

    def _named_classes(
        self, module: _Module, expression: ast.AST
    ) -> Iterator[ast.ClassDef]:
        """The classes of the original an expression names, not to read a part."""
        for node in ast.walk(expression):
            if not isinstance(node, ast.Name) or isinstance(node.parent, ast.Attribute):
                continue
            source, name = module, node.id
            binding = source.names.get(name)
            while binding and binding.kind == "member":
                file, name = binding.detail
                source = self._modules[file]
                binding = source.names.get(name)
            if binding and binding.kind == "class":
                yield binding.detail

    def _own_instance(self, node: ast.Name, names: dict) -> None:
        """`self` and `cls` of a method, used as more than what holds attributes."""
        method = names[node.id].detail.parent.parent
        if not isinstance(method, _FUNCTIONS):
            return
        owner = method.parent
        if isinstance(owner, ast.ClassDef) and classes.escapes(node, False):
            self.whole.add(id(owner))

    def _follow(self, module: _Module, node: ast.AST) -> None:
        if id(node) not in self._seen:
            self._seen.add(id(node))
            self.read.append((module.file, node))
            self._pending.append((module, node))
            if isinstance(node, _Function):
                self.functions.append((module.file, node))

    def _definitions(self, module: _Module, name: str) -> None:
        """Follows every definition of a name: which one a run sees may vary."""
        for definition in module.defs.get(name, []):
            if isinstance(definition, ast.ClassDef):
                self._class(module, definition)
            else:
                self._follow(module, definition)

    def _report(self, module: _Module, node: ast.AST, kind: str, detail: str) -> None:
        if self._filling and kind == "module-state":
            return
        line = getattr(node, "lineno", 1)
        self.effects[module.file, line, kind, detail] = _effect(
            self._target, module.file, line, kind, detail
        )

    def _runs(self, node: ast.AST) -> ast.AST | None:
        """The function that holds the code at a node when only the import is meant
        to run it, the module when no function holds it, or None for a call.
        """
        if isinstance(node, _FUNCTIONS):
            return None
        child = node
        while not isinstance(child, ast.Module):
            owner = child.parent
            body = (
                isinstance(owner, _FUNCTIONS)
                and child in owner.body
                or isinstance(owner, ast.Lambda)
                and child is owner.body
                or isinstance(owner, ast.GeneratorExp)
            )
            if body:
                later = isinstance(owner, ast.AsyncFunctionDef) or (
                    isinstance(owner, ast.FunctionDef) and _is_generator(owner)
                )
                return owner if id(owner) in self._only and not later else None
            child = owner
        return child

    def _refuse(self, module: _Module, node: ast.AST, detail: str) -> None:
        """A refusal for what a use of a module value does, which code of the import
        alone does not do to calls.
        """
        holder = self._runs(node)
        if holder is None:
            self._report(module, node, "module-state", detail)
        elif not isinstance(holder, ast.Module):
            line = getattr(node, "lineno", 1)
            effect = _effect(
                self._target, module.file, line, "module-state", detail
            )
            self.deferred.append((holder, module.file, {"effect": effect}))

    def _constant(self, node: ast.Constant) -> None:
        value = node.value
        parent = node.parent
        if type(value) is bytes:
            # The characters of a byte string are characters inputs should hold.
            value = value.decode("latin-1")
        if isinstance(parent, ast.Expr) or type(value) not in (int, float, str):
            return
        if isinstance(parent, ast.UnaryOp) and isinstance(parent.op, ast.USub):
            if isinstance(value, str):
                return
            value = -value
        if isinstance(value, str):
            if not value:
                return
        elif not math.isfinite(value) or abs(value) > _SAFE_INTEGER:
            return
        self.constants[type(value).__name__, value] = value

    def _hush(self, module: _Module, root: ast.AST) -> None:
        """Leaves out the statements under the node that fill nothing."""
        found = quiet.quiet_statements(
            root,
            self._changes,
            lambda expression: _resolve(module, expression),
            lambda call: _speaks(self._modules, module, call),
            id(root) in self._caught,
        )
        self._quiet.update(map(id, found))

    def _visit(self, module: _Module, node: ast.AST, scopes: list) -> None:
        if id(node) in self._quiet:
            return
        if self._changes is not None and (
            isinstance(node, _FUNCTIONS)
            or isinstance(getattr(node, "parent", None), ast.Module)
        ):
            self._hush(module, node)
        if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Pow, ast.LShift)):
            folded = _constant_int(node)
            if folded is not None and abs(folded) <= _SAFE_INTEGER:
                self.constants["int", folded] = folded
        value = computed.written(self._modules, module, node)
        if value is not None:
            self.computed[type(value).__name__, value] = value
        if isinstance(node, ast.Constant):
            self._constant(node)
        elif isinstance(node, ast.Name):
            self._name(module, node, scopes)
        elif isinstance(node, ast.Attribute):
            self._attribute(module, node)
        elif isinstance(node, ast.MatchClass):
            self.attributes.update(node.kwd_attrs)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            return
        elif captured := _captured(node):
            if any(captured in declared for _, declared in scopes):
                self._report(module, node, "module-state", f"{captured} is assigned")
        if isinstance(node, _COMPREHENSIONS):
            # Inside a function they are locals already; a module body has no other scope.
            bound = {
                name.id: _Binding("local", name)
                for generator in node.generators
                for name in ast.walk(generator.target)
                if isinstance(name, ast.Name)
            }
            scopes = [*scopes, (bound, set())]
        initializer = self._initializer
        if isinstance(node, (*_FUNCTIONS, ast.Lambda)):
            # Its body runs when called, also when an initializer made the function.
            self._initializer = False
            names, declared = _scope_bindings(node, module)
            scopes = [*scopes, (names, declared)]
            if not isinstance(node, ast.Lambda):
                self._decorators(module, node)
                self._mutable_defaults(module, node)
        for name, child in ast.iter_fields(node):
            # Annotations are not run by a call.
            if name in ("annotation", "returns"):
                continue
            for item in child if isinstance(child, list) else [child]:
                if self._filling and self._initializer and isinstance(item, _FUNCTIONS):
                    # A statement that defines a function does not run its body.
                    for run in (*item.decorator_list, item.args):
                        self._visit(module, run, scopes)
                elif isinstance(item, ast.AST):
                    self._visit(module, item, scopes)
        self._initializer = initializer

    def _attribute(self, module: _Module, node: ast.Attribute) -> None:
        if not isinstance(node.ctx, ast.Store) or isinstance(node.parent, ast.AugAssign):
            self.attributes.add(node.attr)
        if node.attr == "__class__" and values.written(node):
            self._report(module, node, "module-state", "a class is changed")
        elif node.attr in _ESCAPES:
            self._report(module, node, "external", node.attr)
        elif isinstance(node.value, ast.Name) and node.value.id in ("self", "cls"):
            self._own_class_variable(module, node)

    def _own_class_variable(self, module: _Module, node: ast.Attribute) -> None:
        """`self.items`, where `items` lives on the class and is shared."""
        owner: ast.AST = node
        while not isinstance(owner, (ast.ClassDef, ast.Module)):
            owner = owner.parent
        if isinstance(owner, ast.Module):
            return
        value = _class_variables(owner).get(node.attr)
        rebound = any(
            isinstance(other, ast.Attribute)
            and other.attr == node.attr
            and isinstance(other.ctx, ast.Store)
            and _dotted(other).startswith("self.")
            for other in ast.walk(owner)
        )
        if value is not None and not rebound:
            made = self._values.of_attribute(module, owner, node.attr)
            self._state_use(module, node, made, f"{owner.name}.{node.attr}")

    def _decorators(self, module: _Module, function: _Function) -> None:
        for decorator in function.decorator_list:
            call = decorator.func if isinstance(decorator, ast.Call) else decorator
            if _last_name(call) in ("lru_cache", "cache"):
                self._report(
                    module, function, "module-state", f"{function.name} is cached"
                )

    def _mutable_defaults(self, module: _Module, function: _Function) -> None:
        """A mutable default is state that calls share."""
        arguments = function.args
        positional = [*arguments.posonlyargs, *arguments.args]
        pairs = [
            *zip(positional[::-1], arguments.defaults[::-1], strict=False),
            *zip(arguments.kwonlyargs, arguments.kw_defaults, strict=True),
        ]
        for argument, default in pairs:
            # A nested function takes a local of the function around it anew each time.
            if default is None or _outer_local(module, function, default):
                continue
            value = self._values.made(module, default)
            if values.immutable(value):
                continue
            for node in ast.walk(function):
                if isinstance(node, ast.Name) and node.id == argument.arg:
                    self._state_use(module, node, value, f"default of {node.id}")

    def _name(self, module: _Module, node: ast.Name, scopes: list) -> None:
        name = node.id
        declared_global = False
        for names, declared in reversed(scopes):
            if name in declared:
                declared_global = True
                break
            if name in names:
                binding = names[name]
                if name in ("self", "cls") and isinstance(binding.detail, ast.arg):
                    self._own_instance(node, names)
                if binding.kind != "local":
                    self._use(module, node, binding)
                return
        if declared_global and not isinstance(node.ctx, ast.Load):
            self._report(module, node, "module-state", f"{name} is assigned")
            return
        if name in module.names:
            self._unknown(module, node, module, name)
            for binding in (module.names[name], *module.others.get(name, [])):
                self._use(module, node, binding)
        elif not isinstance(node.ctx, ast.Load):
            return
        elif name in module.loops:
            self._loop(module, node, module, name)
        elif name in outside.BUILTIN_EFFECTS:
            self._report(module, node, outside.BUILTIN_EFFECTS[name], name)
        elif name in ("getattr", "setattr", "delattr"):
            self._attribute_builtin(module, node, scopes)
        elif name == "type" and values.written(node.parent):
            self._report(module, node, "module-state", "a class is changed")
        elif name not in outside.PURE_BUILTINS:
            stars = [star for star in module.stars if star not in self._modules]
            self._report(module, node, "external", " ".join([name, *stars]))

    def _unknown(
        self, module: _Module, node: ast.expr, source: _Module, name: str
    ) -> None:
        """A name a function gives what cannot be told, used to reach something."""
        holders = source.unknown.get(name)
        if not holders or not _reaches_through(node):
            return
        if name in source.of_body and not any(
            isinstance(holder, ast.ClassDef) or id(holder) in self._values.loaded()
            for holder in holders
        ):
            return
        self._report(module, node, "external", name)

    def _loop(
        self, module: _Module, node: ast.expr, source: _Module, name: str
    ) -> None:
        """A use of the variable a loop of a module body leaves behind."""
        self._follow(source, source.loops[name])
        made = self._values.of(source, name)
        self._state_use(module, node, made, name, (source, name))

    def _attribute_builtin(self, module: _Module, node: ast.Name, scopes: list) -> None:
        call = node.parent
        if not (isinstance(call, ast.Call) and call.func is node and call.args):
            self._report(module, node, "external", node.id)
            return
        subject = call.args[0]
        root = _dotted(subject).partition(".")[0]
        local = any(root in names for names, _ in scopes)
        if not local and (root in module.names or hasattr(builtins, root or "_")):
            kind = "external" if node.id == "getattr" else "module-state"
            self._report(module, node, kind, f"{node.id} on {root}")

    def _use(self, module: _Module, node: ast.Name, binding: _Binding) -> None:
        if binding.kind == "module":
            self._outside(module, node, str(binding.detail))
        elif binding.kind == "sibling":
            self._sibling(module, node, str(binding.detail))
        elif binding.kind == "member":
            file, name = binding.detail
            self._member(module, node, self._modules[file], name)
        else:
            self._own(module, node, module, node.id, binding)

    def _outside(self, module: _Module, node: ast.Name, imported: str) -> None:
        dotted = imported.replace(":", ".")
        expression: ast.expr = node
        while isinstance(expression.parent, ast.Attribute):
            expression = expression.parent
            dotted = f"{dotted}.{expression.attr}"
        if imported.startswith("."):
            self._report(module, node, "external", f"import of {imported}")
            return
        stored = isinstance(expression.parent, ast.Subscript) and not isinstance(
            expression.parent.ctx, ast.Load
        )
        if values.written(expression) and not (self._filling and stored):
            kind = "env" if dotted.startswith("os.environ") else "module-state"
            self._report(module, node, kind, f"{dotted} is changed")
            return
        if dotted in outside.CLOCK_CLASSES and not _names_a_class(expression):
            # Under another name its clock methods could not be told apart.
            self._report(module, node, "external", "clock")
            return
        if dotted == "os.path.abspath" and _of_own_file(expression):
            return
        found = outside.effect_of(dotted)
        if found:
            self._report(module, node, *found)

    def _sibling(self, module: _Module, node: ast.Name, file: str) -> None:
        self._through(module, node, self._modules[file])

    def _through(self, module: _Module, node: ast.expr, source: _Module) -> None:
        """A use of another file of the original as a module."""
        parent = node.parent
        if isinstance(parent, ast.Attribute):
            if values.written(parent):
                self._report(
                    module, node, "module-state", f"{_dotted(parent)} is changed"
                )
            self._member(module, parent, source, parent.attr)
            return
        if source.file not in self._whole:
            self._whole.add(source.file)
            every = [*source.names, *source.loops, *source.submodules()]
            for name in dict.fromkeys(every):
                self._member(module, node, source, name)
            self._whole.discard(source.file)

    def _member(
        self, module: _Module, node: ast.expr, source: _Module, name: str
    ) -> None:
        binding = source.lookup(name)
        if binding is None:
            if name in source.loops:
                self._loop(module, node, source, name)
            elif name not in _MODULE_ATTRIBUTES:
                self._unbound(module, node, source, name)
            return
        if binding.kind == "variable" and (inner := source.submodule(name)):
            # Which of the two the name holds depends on the order of the imports.
            self._through(module, node, self._modules[inner])
        self._unknown(module, node, source, name)
        for found in (binding, *source.others.get(name, [])):
            self._bound(module, node, source, name, found)

    def _bound(
        self,
        module: _Module,
        node: ast.expr,
        source: _Module,
        name: str,
        binding: _Binding,
    ) -> None:
        """One thing a name of another file stands for."""
        if binding.kind == "member":
            file, original = binding.detail
            self._member(module, node, self._modules[file], original)
        elif binding.kind == "module":
            # Judged as if this file had imported it itself.
            self._outside(module, node, str(binding.detail))
        elif binding.kind == "sibling":
            self._through(module, node, self._modules[str(binding.detail)])
        elif binding.kind in ("function", "class", "variable"):
            self._own(module, node, source, name, binding)

    def _unbound(
        self, module: _Module, node: ast.expr, source: _Module, name: str
    ) -> None:
        """A name the file may get in a way the reading cannot follow."""
        stars = [star for star in source.stars if star not in self._modules]
        detail = f"{source.file} does not bind {name}"
        self._report(module, node, "external", " ".join([detail, *stars]))

    def _own(
        self,
        module: _Module,
        node: ast.expr,
        source: _Module,
        name: str,
        binding: _Binding,
    ) -> None:
        """A use of a function, class or variable of the original."""
        self._judge(source, name, node)
        if binding.kind == "variable":
            # A function that an assignment wraps or rebinds may still run.
            self._definitions(source, name)
            for value in source.values.get(name, []):
                if value is not None:
                    self._follow(source, value)
            for value in source.added.get(name, []):
                self._follow(source, value)
            made = self._values.of(source, name)
            self._state_use(module, node, made, name, (source, name))
            if classes.escapes(node, False):
                self.loose = True
                given = [*source.values.get(name, []), *source.added.get(name, [])]
                for value in filter(None, given):
                    self.whole.update(map(id, self._named_classes(source, value)))
            return
        if values.written(node):
            self._refuse(module, node, f"{name} is changed")
        attribute = node.parent if isinstance(node.parent, ast.Attribute) else None
        if binding.kind == "function":
            self._definitions(source, name)
            if attribute and attribute.attr not in ("__name__", "__doc__"):
                self._refuse(module, node, f"{name}.{attribute.attr} is used")
            return
        definition = binding.detail
        self._definitions(source, name)
        if classes.escapes(node, _enum(definition)):
            self.whole.add(id(definition))
        if attribute and not _enum(definition):
            value = _class_variables(definition).get(attribute.attr)
            if value is not None:
                made = self._values.of_attribute(source, definition, attribute.attr)
                label = f"{name}.{attribute.attr}"
                self._state_use(module, attribute, made, label)

    def _class(self, source: _Module, definition: ast.ClassDef) -> None:
        """Follows the methods, and keeps the class for what its body makes.

        What a call may reach through the rest of the body, a base class or a
        decorator is followed too.
        """
        if id(definition) in self._seen:
            return
        self._seen.add(id(definition))
        self.read.append((source.file, definition))
        self._classes[id(definition)] = source, definition
        keywords = [keyword.value for keyword in definition.keywords]
        for node in (*definition.bases, *keywords, *definition.decorator_list):
            self._reachable(source, node)
        for statement in definition.body:
            if isinstance(statement, _FUNCTIONS):
                self._follow(source, statement)
                continue
            self._reachable(source, statement)
            for node in ast.walk(statement):
                if isinstance(node, ast.Constant):
                    self._constant(node)

    def _reachable(self, module: _Module, expression: ast.AST) -> None:
        """Follows the lambdas and the original's functions and classes in it."""
        for node in ast.walk(expression):
            if isinstance(node, ast.Lambda):
                self._follow(module, node)
            elif isinstance(node, ast.Name):
                source, name = module, node.id
                binding = source.names.get(name)
                while binding and binding.kind == "member":
                    file, name = binding.detail
                    source = self._modules[file]
                    binding = source.names.get(name)
                if binding and binding.kind in ("function", "class"):
                    self._judge(source, name, node)
                    self._definitions(source, name)

    def _judge(self, source: _Module, name: str, node: ast.AST) -> None:
        """Has the worker look through a value of a module and compare it.

        Every module-level name that the read code reaches is handed over, whatever
        it holds and however it is used.
        """
        self.reads.add((source.file, name))
        compare = {
            "target": self._target,
            "file": source.file,
            "name": name,
            "line": getattr(node, "lineno", 1),
        }
        holder = self._runs(node)
        if holder is None:
            self.compare.setdefault((source.file, name), compare)
        elif not isinstance(holder, ast.Module):
            # The file that holds the function is the one the node is in.
            file = self._file_of(holder)
            self.deferred.append((holder, file, {"compare": compare}))

    def _file_of(self, node: ast.AST) -> str:
        while not isinstance(node, ast.Module):
            node = node.parent
        return next(
            module.file for module in self._modules.values() if module.tree is node
        )

    def _state_use(
        self,
        module: _Module,
        node: ast.expr,
        value: values.Value,
        name: str,
        variable: tuple[_Module, str] | None = None,
    ) -> None:
        """Reports a shared value that is used in a way not known to be a read.

        A module variable, given as `variable`, is handed to the worker instead
        where comparing it around the calls can settle the use.
        """
        if self._initializer:
            return

        def ask(how: str = "") -> None:
            self._judge(*variable, node)

        def refuse(how: str) -> None:
            self._refuse(module, node, f"{name} {how}")

        values.Use(
            lambda callee: _resolve(module, callee),
            refuse,
            ask if variable else None,
        ).check(node, value)


def _holder(node: ast.AST) -> ast.AST:
    """The function whose call runs the node, else the statement of the module
    body, or of a class of it, that holds it.
    """
    child = node
    while not isinstance(child.parent, ast.Module):
        owner = child.parent
        if isinstance(owner, _FUNCTIONS) and child in owner.body:
            return owner
        if isinstance(owner, ast.Lambda) and child is owner.body:
            return owner
        if isinstance(owner, ast.ClassDef) and child in owner.body:
            if isinstance(owner.parent, ast.Module):
                return child
        child = owner
    return child


def _given_to(call: ast.AST) -> list[ast.expr]:
    """The expressions a call hands over: its arguments and its receiver."""
    if not isinstance(call, ast.Call):
        return []
    given = [*call.args, *(keyword.value for keyword in call.keywords)]
    if isinstance(call.func, ast.Attribute):
        given.append(call.func.value)
    return given


@functools.cache
def _assigned(function: ast.AST) -> dict[str, list[ast.expr]]:
    """What the function puts in each of its locals. One function may hold the
    calls that fill a table by the thousand, so it is read once.
    """
    assigned: dict[str, list[ast.expr]] = {}
    for node in _own_nodes(function):
        if isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign, ast.NamedExpr)):
            targets = getattr(node, "targets", None) or [node.target]
            value = node.value
        elif isinstance(node, (ast.For, ast.AsyncFor, ast.comprehension)):
            targets, value = [node.target], node.iter
        elif isinstance(node, ast.withitem) and node.optional_vars:
            targets, value = [node.optional_vars], node.context_expr
        else:
            continue
        for target in targets:
            for name in ast.walk(target):
                if value is not None and isinstance(name, ast.Name):
                    assigned.setdefault(name.id, []).append(value)
    return assigned


def _behind(function: ast.AST, given: list[ast.expr]) -> list[ast.expr]:
    """What the function puts in the locals that the expressions use."""
    assigned = _assigned(function)
    found: list[ast.expr] = []
    followed: set[str] = set()
    pending = list(given)
    while pending:
        for name in ast.walk(pending.pop()):
            if isinstance(name, ast.Name) and name.id not in followed:
                followed.add(name.id)
                values_of = assigned.get(name.id, [])
                found += values_of
                pending += values_of
    return found


def _filled_from(
    modules: dict[str, _Module],
    flow: shared.Flow,
    read: set[tuple[str, str]],
    unread: frozenset,
) -> list[tuple[_Module, ast.AST]]:
    """The code of the import that says what these module variables are filled
    with: what changes them, and what hands values to a function that does.
    """
    pending = [
        (module, _holder(node), True)
        for (key, place), (module, node) in flow.sites.items()
        if key in read and (key, place) not in unread
    ]
    units: dict[int, tuple[_Module, ast.AST]] = {}
    seen: set[tuple[int, bool]] = set()
    while pending:
        module, holder, whole = pending.pop()
        if (id(holder), whole) in seen:
            continue
        seen.add((id(holder), whole))
        if whole:
            units[id(holder)] = module, holder
        for caller, call in flow.callers.get(id(holder), {}).values():
            given = _given_to(call)
            outer = _holder(call)
            if isinstance(outer, (*_FUNCTIONS, ast.Lambda)):
                given += _behind(outer, given)
                pending.append((caller, outer, False))
            units.update((id(node), (caller, node)) for node in given)
    return list(units.values())


def _run_in_try(modules: dict[str, _Module]) -> frozenset[int]:
    """The functions that code inside a `try` or a `with` may run: those whose
    name is written there, and in turn in such a function.
    """
    named: dict[str, list[ast.AST]] = {}
    pending: list[ast.AST] = []
    for module in modules.values():
        for node in ast.walk(module.tree):
            if isinstance(node, _FUNCTIONS):
                named.setdefault(node.name, []).append(node)
                owner = node.parent
                # Calling a class runs what makes its instances.
                if node.name in ("__init__", "__post_init__", "__new__"):
                    if isinstance(owner, ast.ClassDef):
                        named.setdefault(owner.name, []).append(node)
            elif isinstance(node, (ast.Try, ast.TryStar)) and node.handlers:
                pending += node.body
            elif isinstance(node, (ast.With, ast.AsyncWith)):
                pending += node.body
            elif isinstance(node, ast.alias) and node.asname:
                named.setdefault(node.asname, []).append(ast.Name(node.name))
            elif isinstance(node, (ast.Assign, ast.AnnAssign)) and node.value:
                for target in getattr(node, "targets", None) or [node.target]:
                    if name := _last_name(target):
                        named.setdefault(name, []).append(node.value)
    found: set[int] = set()
    seen: set[str] = set()
    while pending:
        for node in ast.walk(pending.pop()):
            name = _last_name(node)
            if name and name not in seen:
                seen.add(name)
                for function in named.get(name, []):
                    found.add(id(function))
                    pending.append(function)
    return frozenset(found)


def _import_effects(
    modules: dict[str, _Module], known: _Values, reaches: dict[str, _Reach]
) -> dict[str, list[dict]]:
    """For each target, what the import reads into the module values it reads."""
    keys = set().union(*(reach.reads for reach in reaches.values()))
    caught = _run_in_try(modules)
    while True:
        flow = known.flow(keys)
        changes = {id(node) for _, node in flow.sites.values()}
        changed = {key for key, _ in flow.sites}
        # Targets that read the same values share one reading of what fills them.
        filled: dict[tuple, list] = {}
        readings: dict[tuple, _Reach] = {}
        found, wanted = {}, set(keys)
        for target, reach in reaches.items():
            read = set(reach.reads)
            attributes = set(reach.attributes)
            while True:
                sources = frozenset(read & changed)
                # A change of an attribute nothing reads is no source of a value.
                unread = frozenset(
                    site
                    for site, (name, owner) in flow.named.items()
                    if name not in attributes and owner not in reach.whole
                )
                if (sources, unread) not in filled:
                    filled[sources, unread] = _filled_from(
                        modules, flow, sources, unread
                    )
                units = filled[sources, unread]
                asked = (
                    sources,
                    unread,
                    frozenset(reach.attributes),
                    frozenset(reach.whole),
                    reach.loose,
                )
                if asked not in readings:
                    readings[asked] = _Reach.of_import(
                        modules, known, target, units, reach, changes, caught
                    )
                filling = readings[asked]
                if filling.reads <= read and filling.attributes <= attributes:
                    break
                read |= filling.reads
                attributes |= filling.attributes
            found[target] = [
                _effect(target, e["file"], e["line"], e["kind"], e["detail"])
                for e in filling.effects.values()
            ]
            wanted |= read
        if wanted <= keys:
            return found
        keys = wanted


def _outermost(tree: ast.AST) -> Iterator[ast.AST]:
    """The functions no other function holds."""
    for node in ast.iter_child_nodes(tree):
        if isinstance(node, (*_FUNCTIONS, ast.Lambda)):
            yield node
        else:
            yield from _outermost(node)


def _shared(
    modules: dict[str, _Module], known: _Values, targets: list[dict]
) -> dict:
    """The module values the targets read that other code of the files may change
    or hands out, and the variables a port would keep its own copy of.
    """
    trees = {module.file: module.tree for module in modules.values()}
    reaches, starts, nodes = [], {}, set()
    for target in targets:
        name, file = target["name"], target["file"]
        binding = modules[file].names.get(name) if file in modules else None
        if binding is None or binding.kind != "function":
            raise LookupError(f"{file} does not define a function named {name}")
        only = required.load_only_nodes(trees, name)
        reach = _Reach(modules, known, name, file, binding.detail, only)
        reaches.append((name, reach, only))
        nodes.add(id(binding.detail))
    for module in modules.values():
        for node in _outermost(module.tree):
            # Code outside cannot name these, so only what runs them counts.
            private = isinstance(node, ast.Lambda) or (
                node.name.startswith("_") and not node.name.endswith("__")
            )
            run = any(
                id(node) in only or any(node is found for _, found in reach.functions)
                for _, reach, only in reaches
            )
            if id(node) not in nodes and not (private and run):
                starts[id(node)] = (module, node)
    reads = {}
    for target, reach, _ in reaches:
        reads[target] = {
            *reach.compare,
            *(
                (entry["compare"]["file"], entry["compare"]["name"])
                for _, _, entry in reach.deferred
                if "compare" in entry
            ),
        }
    flow = shared.Flow(
        modules, set().union(*reads.values()), known.of, known.made, _scope_bindings
    )
    flow.run([node for _, node in starts.values()])
    changes: dict[tuple[str, str], dict] = {}
    leaves: dict[tuple[str, str], dict] = {}
    kept = []
    # A sure change is said before one that only may be.
    ordered = sorted(flow.changes, key=lambda c: (c[3] is not None, c[1], c[2]))
    # Said before a place that only hands the value out.
    handed = [
        (place, how, may)
        for found, may in ((flow.passes, True), (flow.leaves, False))
        for place, how in sorted(found.items(), key=lambda entry: entry[0][1:])
    ]
    for target, read in reads.items():
        for key, file, line, how in ordered:
            if key in read:
                change = {"target": target, "name": key[1], "file": file, "line": line}
                if how:
                    change["how"] = how
                changes.setdefault((target, key[1]), change)
        for (key, file, line), how, may in handed:
            if key in read and (target, key[1]) not in changes:
                leave = {"target": target, "name": key[1], "file": file, "line": line}
                leave |= {"how": how, "may": True} if may else {"how": how}
                leaves.setdefault((target, key[1]), leave)
        for file, name in sorted(read):
            binding = modules[file].names.get(name)
            if binding is not None and binding.kind == "variable":
                kept.append({"target": target, "name": name, "file": file})
    return {
        "changes": list(changes.values()),
        "leaves": list(leaves.values()),
        "kept": kept,
    }


def _reaches_through(node: ast.expr) -> bool:
    """Whether the use can read something of what the name holds: a call of it, an
    attribute or element of it, or handing it to code that may call it.
    """
    parent = node.parent
    if isinstance(parent, ast.Call):
        if parent.func is node:
            return True
        return _dotted(parent.func) not in _DATA_CALLS
    if isinstance(parent, ast.keyword):
        return True
    return isinstance(parent, (ast.Attribute, ast.Subscript)) and parent.value is node


def _names_a_class(expression: ast.expr) -> bool:
    """Whether the class is only called or asked about, not kept."""
    parent = expression.parent
    if isinstance(parent, ast.Call):
        return parent.func is expression or _dotted(parent.func) == "isinstance"
    return isinstance(parent, (ast.BinOp, ast.Tuple)) and isinstance(
        parent.parent, ast.Call
    )


def _of_own_file(expression: ast.expr) -> bool:
    """`os.path.abspath(__file__)`, which does not depend on where it is run."""
    call = expression.parent
    return (
        isinstance(call, ast.Call)
        and len(call.args) == 1
        and _dotted(call.args[0]) == "__file__"
    )


def _effect(target: str, file: str, line: int, kind: str, detail: str) -> dict:
    return {
        "target": target,
        "kind": kind,
        "detail": detail,
        "file": file,
        "line": line,
        "via": "ast",
    }


# What importing the files does.


def _is_main_guard(statement: ast.stmt) -> bool:
    return (
        isinstance(statement, ast.If)
        and isinstance(statement.test, ast.Compare)
        and isinstance(statement.test.ops[0], ast.Eq)
        and _dotted(statement.test.left) == "__name__"
        and getattr(statement.test.comparators[0], "value", None) == "__main__"
    )


def _run_at_import(node: ast.AST) -> Iterator[ast.Call]:
    """The calls that run when the statement does; function bodies wait to be called."""
    if isinstance(node, (*_FUNCTIONS, ast.Lambda)):
        children = [*getattr(node, "decorator_list", []), *node.args.defaults]
    elif _is_main_guard(node):
        children = node.orelse
    else:
        children = ast.iter_child_nodes(node)
        if isinstance(node, ast.Call):
            yield node
    for child in children:
        yield from _run_at_import(child)


def _writing_mode(call: ast.Call, position: int) -> bool:
    mode = next((k.value for k in call.keywords if k.arg == "mode"), None)
    if mode is None and len(call.args) > position:
        mode = call.args[position]
    if mode is None:
        return False
    if isinstance(mode, ast.Constant) and isinstance(mode.value, str):
        return bool(set("wax+") & set(mode.value))
    return True


class _Imports:
    """The writes, network use and processes of the module bodies."""

    def __init__(self, modules: dict[str, _Module]) -> None:
        self.found: dict[tuple, tuple[str, int, str, str]] = {}
        self._modules = modules
        self._entered: set[int] = set()
        for module in modules.values():
            self._statements(module, module.tree.body)

    def _statements(self, module: _Module, body: list[ast.stmt]) -> None:
        for statement in body:
            for call in _run_at_import(statement):
                self._call(module, call)

    def _call(self, module: _Module, call: ast.Call) -> None:
        kind, name = self._kind(module, call)
        if kind:
            line = call.lineno
            self.found[module.file, line, name] = module.file, line, kind, name
        self._enter(module, call.func)

    def _kind(self, module: _Module, call: ast.Call) -> tuple[str | None, str]:
        dotted = _resolve(module, call.func)
        if dotted in ("open", "io.open"):
            return ("fs" if _writing_mode(call, 1) else None), dotted
        if dotted and (kind := outside.import_effect(dotted)):
            return kind, dotted
        if not isinstance(call.func, ast.Attribute):
            return None, dotted
        method = call.func.attr
        on_path = "Path" in ast.unparse(call.func.value)
        if (
            method in outside.WRITING_METHODS
            or (method == "open" and _writing_mode(call, 0))
            or (on_path and method in ("rename", "replace"))
        ):
            return "fs", f".{method}"
        return None, dotted

    def _enter(self, module: _Module, callee: ast.expr) -> None:
        """Goes into a function of the original that the module body calls."""
        parts = _dotted(callee).split(".")
        binding = module.names.get(parts[0])
        while binding and binding.kind in ("member", "sibling"):
            if binding.kind == "member":
                file, name = binding.detail
            elif len(parts) > 1:
                file, name = str(binding.detail), parts.pop(1)
            else:
                return
            module, binding = self._modules[file], self._modules[file].lookup(name)
        if binding is None or binding.kind not in ("function", "class"):
            return
        definition = binding.detail
        if binding.kind == "function":
            bodies = [definition]
        else:
            called = {"__init__", "__post_init__", "__new__", *parts[1:2]}
            bodies = [
                statement
                for statement in definition.body
                if isinstance(statement, _FUNCTIONS) and statement.name in called
            ]
        for body in bodies:
            if id(body) not in self._entered:
                self._entered.add(id(body))
                self._statements(module, body.body)


# The two requests.


def _is_generator(function: _Function) -> bool:
    pending: list[ast.AST] = list(function.body)
    while pending:
        node = pending.pop()
        if isinstance(node, (ast.Yield, ast.YieldFrom)):
            return True
        if not isinstance(node, (*_FUNCTIONS, ast.Lambda)):
            pending.extend(ast.iter_child_nodes(node))
    return False


def _unsupported_reason(function: _Function) -> str | None:
    arguments = function.args
    if isinstance(function, ast.AsyncFunctionDef):
        return "async function"
    if _is_generator(function):
        return "generator"
    if arguments.vararg or arguments.kwarg:
        return "variadic parameter"
    if arguments.kwonlyargs:
        return "keyword-only parameter"
    positional = [*arguments.posonlyargs, *arguments.args]
    first_default = len(positional) - len(arguments.defaults)
    if first_default < len(arguments.posonlyargs):
        return "positional-only parameter with a default"
    return None


def _describe(
    modules: dict[str, _Module],
    known: _Values,
    file: str,
    name: str,
    function: _Function,
) -> dict:
    arguments = function.args
    positional = [*arguments.posonlyargs, *arguments.args]
    first_default = len(positional) - len(arguments.defaults)
    params = [
        {
            "name": argument.arg,
            "type": _declaration(argument.annotation),
            **({"optional": True} if index >= first_default else {}),
        }
        for index, argument in enumerate(positional)
    ]
    reach = _Reach(modules, known, name, file, function)
    return {
        "name": name,
        "file": file,
        "line": function.lineno,
        "params": params,
        "returns": _declaration(function.returns),
        "constants": list(reach.constants.values()),
        "computed": [
            value
            for key, value in reach.computed.items()
            if key not in reach.constants
        ],
        "unsupported": _unsupported_reason(function),
    }


def _functions(modules: dict[str, _Module]) -> list[dict]:
    found = []
    known = _Values(modules)
    for file, module in modules.items():
        listed = []
        for statement in _top_level(module.tree.body):
            if isinstance(statement, _Function):
                listed.append(
                    _describe(modules, known, file, statement.name, statement)
                )
            elif isinstance(statement, ast.ClassDef):
                for method in statement.body:
                    if isinstance(method, _Function):
                        name = f"{statement.name}.{method.name}"
                        described = _describe(modules, known, file, name, method)
                        listed.append({**described, "unsupported": "class method"})
        found.extend(sorted(listed, key=lambda item: item["line"]))
    return found


def _first_line(node: ast.AST) -> int:
    """The line a code object of the node starts at."""
    decorators = getattr(node, "decorator_list", [])
    return min([node.lineno, *(d.lineno for d in decorators)])


def _definitions(modules: dict[str, _Module], read: list) -> list[list]:
    """The names that have to be bound to the undecorated functions that were read.

    A name the module body also assigns may stand for anything, so it is left out.
    """
    found = []
    for file, node in read:
        module = modules[file]
        if isinstance(node, ast.ClassDef):
            owner, body = [node.name], node.body
        elif isinstance(node, _Function) and node in module.defs.get(node.name, []):
            owner, body = [], [node]
        else:
            continue
        for function in body:
            if not isinstance(function, _Function) or function.decorator_list:
                continue
            name = function.name
            if name.startswith("__") and not name.endswith("__"):
                continue
            rebound = module.values if not owner else _class_variables(node)
            if name in rebound:
                continue
            others = module.defs[name] if not owner else body
            lines = [
                _first_line(other)
                for other in others
                if isinstance(other, _FUNCTIONS) and other.name == name
            ]
            found.append([file, [*owner, name], lines])
    return found


def _target_reach(
    modules: dict[str, _Module], known: _Values, target: dict
) -> _Reach:
    name, file = target["name"], target["file"]
    binding = modules[file].names.get(name) if file in modules else None
    if binding is None or binding.kind != "function":
        raise LookupError(f"{file} does not define a function named {name}")
    trees = {module.file: module.tree for module in modules.values()}
    only = required.load_only_nodes(trees, name)
    return _Reach(modules, known, name, file, binding.detail, only)


def _merged(of_calls: Iterable[dict], of_filling: list[dict]) -> list[dict]:
    """The effects of both readings, each place said once."""
    said = {
        (e["file"], e["line"], e["kind"], e["detail"]): e
        for e in [*of_calls, *of_filling]
    }
    return list(said.values())


def _trace(
    modules: dict[str, _Module],
    imports: _Imports,
    target: dict,
    reach: _Reach,
    filling: list[dict],
) -> dict:
    name, file = target["name"], target["file"]
    binding = modules[file].names[name]
    trees = {module.file: module.tree for module in modules.values()}
    at_import = [_effect(name, *found) for found in imports.found.values()]
    return {
        "name": name,
        "line": binding.detail.lineno,
        "from": _first_line(binding.detail),
        "read": [
            [source, _first_line(node), node.end_lineno] for source, node in reach.read
        ],
        "defs": _definitions(modules, reach.read),
        "functions": [
            {
                "file": source,
                "from": _first_line(node),
                "to": node.end_lineno,
            }
            for source, node in reach.functions
        ],
        "effects": [*_merged(reach.effects.values(), filling), *at_import],
        "compare": list(reach.compare.values()),
        "deferred": [
            {"holder": [source, _first_line(holder)], **entry}
            for holder, source, entry in reach.deferred
        ],
        "loadOnly": [
            {"file": source, "line": line}
            for source, line in required.load_only(trees, name)
        ],
    }


# The reading recurses with the source, so it takes more than a thread has by default.
_STACK_BYTES = 256 * 1024 * 1024
_DEPTH = 100_000


def main() -> None:
    """Answers one request from stdin on stdout."""
    request = json.load(sys.stdin)
    sys.setrecursionlimit(_DEPTH)
    threading.stack_size(_STACK_BYTES)
    with ThreadPoolExecutor(max_workers=1) as readers:
        try:
            readers.submit(_answer, request).result()
        except RecursionError:
            sys.exit("an expression is nested too deeply to be read")


def _answer(request: dict) -> None:
    try:
        modules = _parse(request["root"], request["files"])
        targets = request.get("targets")
        if targets is None:
            answer = {"functions": _functions(modules)}
        elif request.get("shared"):
            answer = _shared(modules, _Values(modules), targets)
        else:
            known, imports = _Values(modules), _Imports(modules)
            reaches = {
                target["name"]: _target_reach(modules, known, target)
                for target in targets
            }
            filling = _import_effects(modules, known, reaches)
            traced = [
                _trace(
                    modules,
                    imports,
                    target,
                    reaches[target["name"]],
                    filling[target["name"]],
                )
                for target in targets
            ]
            answer = {"targets": traced}
    except (OSError, SyntaxError, LookupError) as e:
        sys.exit(f"{type(e).__name__}: {e}")
    json.dump(answer, sys.stdout)


if __name__ == "__main__":
    main()
