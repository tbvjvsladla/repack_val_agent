"""What the source of a Python original says (engine.md sections 2.2, 7.1 and 8).

Reads `{"root", "files", "targets"}` from stdin. Without targets it lists the
functions of the files; with targets it traces what each target reaches: the
functions for coverage and the effects the syntax shows. The source is parsed and
never executed.
"""

import ast
import builtins
import json
import math
import os
import sys
from collections.abc import Iterator
from typing import NamedTuple

_SAFE_INTEGER = 2**53 - 1
_FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
_Function = ast.FunctionDef | ast.AsyncFunctionDef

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
        self.values: dict[str, ast.expr | None] = {}
        self._files = files
        for statement in _top_level(tree.body):
            self._bind(statement)

    def _bind(self, statement: ast.stmt) -> None:
        if isinstance(statement, _Function):
            self.names[statement.name] = _Binding("function", statement)
        elif isinstance(statement, ast.ClassDef):
            self.names[statement.name] = _Binding("class", statement)
        elif isinstance(statement, (ast.Import, ast.ImportFrom)):
            self.names.update(self.imported(statement))
        elif isinstance(statement, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            targets = (
                statement.targets
                if isinstance(statement, ast.Assign)
                else [statement.target]
            )
            for target in targets:
                for node in ast.walk(target):
                    if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
                        self.names[node.id] = _Binding("variable", node)
                        self.values[node.id] = (
                            statement.value if node is target else None
                        )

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
        return next((c for c in candidates if c in self._files), None)


def _top_level(body: list[ast.stmt]) -> Iterator[ast.stmt]:
    """The statements that bind module names, also inside `if`, `try` and loops."""
    for statement in body:
        yield statement
        if isinstance(statement, (ast.If, ast.Try, ast.With, ast.For, ast.While)):
            for field in ("body", "orelse", "finalbody"):
                yield from _top_level(getattr(statement, field, []))
            for handler in getattr(statement, "handlers", []):
                yield from _top_level(handler.body)


def _parse(root: str, files: list[str]) -> dict[str, _Module]:
    modules = {}
    for file in files:
        with open(os.path.join(root, file), "rb") as source:
            tree = ast.parse(source.read(), filename=file)
        for parent in ast.walk(tree):
            for child in ast.iter_child_nodes(parent):
                child.parent = parent
        modules[file] = _Module(file, tree, files)
    return modules


# What is known about names outside the original.

_PURE_BUILTINS = frozenset(
    "abs aiter all anext any ascii bin bool bytearray bytes callable chr classmethod "
    "complex dict dir divmod enumerate filter float format frozenset hasattr hash hex "
    "id int isinstance issubclass iter len list map max memoryview min next object oct "
    "ord pow print property range repr reversed round set slice sorted staticmethod "
    "str sum super tuple type zip NotImplemented Ellipsis __name__ __file__ __doc__ "
    "__debug__ __build_class__".split()
) | frozenset(
    name
    for name, value in vars(builtins).items()
    if isinstance(value, type) and issubclass(value, BaseException)
)
_BUILTIN_EFFECTS = {"open": "fs", "exit": "process", "quit": "process"}
_PURE_MODULES = frozenset(
    "__future__ abc array base64 binascii bisect cmath collections contextlib copy "
    "dataclasses datetime decimal difflib enum fractions functools hashlib heapq hmac "
    "html itertools json math numbers operator posixpath pprint random re reprlib "
    "secrets shlex statistics string struct textwrap time types typing unicodedata "
    "uuid warnings zlib".split()
)
_MODULE_KINDS = {
    **dict.fromkeys(("shutil", "tempfile", "glob", "pathlib", "sqlite3"), "fs"),
    **dict.fromkeys(("fileinput", "zipfile", "tarfile", "mmap", "fcntl"), "fs"),
    **dict.fromkeys(("socket", "ssl", "http", "urllib", "ftplib", "smtplib"), "net"),
    **dict.fromkeys(("imaplib", "poplib", "requests", "socketserver"), "net"),
    **dict.fromkeys(("subprocess", "multiprocessing", "signal", "pty"), "process"),
}
_OS_PROCESS = ("system", "spawn", "exec", "fork", "kill", "_exit", "abort", "chdir")
_OS_PURE = frozenset(
    "sep linesep extsep altsep pathsep fspath fsencode fsdecode".split()
)
_PATH_FS = frozenset(
    "exists lexists isfile isdir islink ismount getsize getmtime getatime getctime "
    "realpath samefile".split()
)
_SYS_PURE = frozenset(
    "argv byteorder float_info getsizeof int_info maxsize maxunicode platform stderr "
    "stdout version version_info hash_info".split()
)


def _module_kind(dotted: str) -> str | None:
    """The kind of effect behind a use of an outside name; None when it is pure."""
    top, _, rest = dotted.partition(".")
    if top == "os":
        head, _, member = rest.partition(".")
        if head == "path":
            if member in _PATH_FS:
                return "fs"
            return "env" if member in ("abspath", "expanduser", "expandvars") else None
        if head in ("environ", "getenv", "putenv", "unsetenv", "getcwd", "getpid"):
            return "env"
        if head.startswith(_OS_PROCESS) or head == "popen":
            return "process"
        return None if head in _OS_PURE or head == "urandom" else "fs"
    if top == "sys":
        if rest.partition(".")[0] in _SYS_PURE:
            return None
        return "process" if rest == "exit" else "external"
    if dotted.startswith("urllib.parse"):
        return None
    if top == "io":
        return "fs" if rest.startswith(("open", "FileIO")) else None
    if dotted in ("functools.lru_cache", "functools.cache"):
        return "module-state"
    if top in _PURE_MODULES:
        return None
    return _MODULE_KINDS.get(top, "external")


# Mutable module values: how they are read and where they may go.

_READERS = frozenset(
    "get keys values items index count copy join split startswith endswith match "
    "fullmatch search sub subn findall finditer format lower upper strip lstrip "
    "rstrip replace union intersection difference symmetric_difference issubset "
    "issuperset isdisjoint most_common total encode decode hex".split()
)
_INSPECTS = frozenset(
    "len sorted sum min max any all enumerate zip reversed iter str repr isinstance "
    "print map filter range hash bool json.dumps".split()
)
_COPIES = frozenset("list tuple set dict frozenset copy.copy copy.deepcopy".split())


def _shape(node: ast.expr | None) -> str:
    """How much of a value a reader can change: nothing, itself or its parts."""
    if isinstance(node, (ast.Constant, ast.UnaryOp, ast.BinOp, ast.Compare)):
        return "immutable"
    if isinstance(node, ast.Tuple):
        parts = {_shape(item) for item in node.elts}
        return "immutable" if parts <= {"immutable"} else "deep"
    if isinstance(node, (ast.List, ast.Set, ast.Dict)):
        items = node.values if isinstance(node, ast.Dict) else node.elts
        flat = all(_shape(item) == "immutable" for item in items)
        return "flat" if flat else "deep"
    if isinstance(node, ast.Call):
        name = _last_name(node.func)
        if name in ("frozenset", "compile"):
            return "immutable" if name == "frozenset" else "flat"
    return "deep"


def _dotted(node: ast.expr) -> str:
    """`a.b.c` for an attribute chain on a name, else an empty string."""
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = _dotted(node.value)
        return base and f"{base}.{node.attr}"
    return ""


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
        if isinstance(node, (*_FUNCTIONS, ast.ClassDef)):
            names[node.name] = _Binding("local", node)
        elif not isinstance(node, ast.Lambda):
            pending.extend(ast.iter_child_nodes(node))
    for name in declared:
        names.pop(name, None)
    return names, declared


class _Reach:
    """What one function and everything of the original it reaches refer to."""

    def __init__(
        self, modules: dict[str, _Module], target: str, file: str, start: _Function
    ) -> None:
        self.functions: list[tuple[str, ast.AST]] = []
        self.constants: dict[tuple, str | int | float] = {}
        self.effects: dict[tuple, dict] = {}
        self._modules = modules
        self._target = target
        self._seen: set[int] = set()
        self._pending: list[tuple[_Module, ast.AST]] = []
        self._follow(modules[file], start)
        while self._pending:
            module, node = self._pending.pop()
            self._visit(module, node, [])

    def _follow(self, module: _Module, node: ast.AST) -> None:
        if id(node) not in self._seen:
            self._seen.add(id(node))
            self._pending.append((module, node))
            if isinstance(node, _Function):
                self.functions.append((module.file, node))

    def _report(self, module: _Module, node: ast.AST, kind: str, detail: str) -> None:
        line = getattr(node, "lineno", 1)
        self.effects[module.file, line, kind, detail] = {
            "target": self._target,
            "kind": kind,
            "detail": detail,
            "file": module.file,
            "line": line,
            "via": "ast",
        }

    def _constant(self, node: ast.Constant) -> None:
        value = node.value
        parent = node.parent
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

    def _visit(self, module: _Module, node: ast.AST, scopes: list) -> None:
        if isinstance(node, ast.Constant):
            self._constant(node)
        elif isinstance(node, ast.Name):
            self._name(module, node, scopes)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            return
        if isinstance(node, (*_FUNCTIONS, ast.Lambda)):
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
                if isinstance(item, ast.AST):
                    self._visit(module, item, scopes)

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
            shape = _shape(default)
            if default is None or shape == "immutable":
                continue
            for node in ast.walk(function):
                if isinstance(node, ast.Name) and node.id == argument.arg:
                    self._state_use(module, node, shape, f"default of {node.id}")

    def _name(self, module: _Module, node: ast.Name, scopes: list) -> None:
        name = node.id
        declared_global = False
        for names, declared in reversed(scopes):
            if name in declared:
                declared_global = True
                break
            if name in names:
                binding = names[name]
                if binding.kind != "local":
                    self._use(module, node, binding)
                return
        if declared_global and not isinstance(node.ctx, ast.Load):
            self._report(module, node, "module-state", f"{name} is assigned")
            return
        if name in module.names:
            self._use(module, node, module.names[name])
        elif name in _BUILTIN_EFFECTS:
            self._report(module, node, _BUILTIN_EFFECTS[name], name)
        elif name in ("getattr", "setattr", "delattr"):
            self._attribute_builtin(module, node, scopes)
        elif name not in _PURE_BUILTINS:
            self._report(module, node, "external", name)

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
        if _written(expression):
            kind = "env" if dotted.startswith("os.environ") else "module-state"
            self._report(module, node, kind, f"{dotted} is changed")
            return
        kind = _module_kind(dotted)
        if kind:
            self._report(module, node, kind, dotted)

    def _sibling(self, module: _Module, node: ast.Name, file: str) -> None:
        source = self._modules[file]
        parent = node.parent
        if isinstance(parent, ast.Attribute):
            if _written(parent):
                self._report(
                    module, node, "module-state", f"{_dotted(parent)} is changed"
                )
            self._member(module, parent, source, parent.attr)
            return
        for name in source.names:
            self._member(module, node, source, name)

    def _member(
        self, module: _Module, node: ast.expr, source: _Module, name: str
    ) -> None:
        binding = source.names.get(name)
        if binding is None:
            return
        if binding.kind == "member":
            file, original = binding.detail
            self._member(module, node, self._modules[file], original)
        elif binding.kind in ("function", "class", "variable"):
            self._own(module, node, source, name, binding)

    def _own(
        self,
        module: _Module,
        node: ast.expr,
        source: _Module,
        name: str,
        binding: _Binding,
    ) -> None:
        """A use of a function, class or variable of the original."""
        if binding.kind == "function":
            if _written(node):
                self._report(module, node, "module-state", f"{name} is changed")
            self._follow(source, binding.detail)
        elif binding.kind == "class":
            if _written(node):
                self._report(module, node, "module-state", f"{name} is changed")
            self._class(source, binding.detail)
        elif binding.kind == "variable":
            value = source.values.get(name)
            if value is not None:
                self._follow(source, value)
            self._state_use(module, node, _shape(value), name)

    def _class(self, source: _Module, definition: ast.ClassDef) -> None:
        """Follows the methods; the rest of a class body ran at import time."""
        for statement in definition.body:
            if isinstance(statement, _FUNCTIONS):
                self._follow(source, statement)
                continue
            for node in ast.walk(statement):
                if isinstance(node, ast.Constant):
                    self._constant(node)

    def _state_use(
        self, module: _Module, node: ast.expr, shape: str, name: str
    ) -> None:
        """Reports a shared value that is changed or gets somewhere that could."""

        def state(how: str) -> None:
            self._report(module, node, "module-state", f"{name} {how}")

        if _written(node):
            state("is changed")
            return
        if shape == "immutable":
            return
        expression: ast.expr = node
        while True:
            parent = expression.parent
            if isinstance(parent, ast.Attribute):
                call = parent.parent
                if isinstance(call, ast.Call) and call.func is parent:
                    if parent.attr not in _READERS:
                        state(f"is called through .{parent.attr}()")
                    elif shape == "deep":
                        self._escape(call, shape, state)
                    return
            elif not (isinstance(parent, ast.Subscript) and parent.value is expression):
                break
            # A part of a flat value is immutable.
            if shape == "flat" and isinstance(parent, ast.Subscript):
                return
            expression = parent
        self._escape(expression, shape, state)

    def _escape(self, expression: ast.expr, shape: str, state) -> None:
        parent = expression.parent
        if isinstance(parent, (ast.BoolOp, ast.NamedExpr, ast.Await)) or (
            isinstance(parent, ast.IfExp) and parent.test is not expression
        ):
            self._escape(parent, shape, state)
        elif isinstance(parent, ast.Call) and parent.func is not expression:
            callee = _dotted(parent.func)
            safe = callee in _INSPECTS or callee.startswith("math.")
            if not (safe or (shape == "flat" and callee in _COPIES)):
                state(f"is passed to {callee or 'a call'}")
        elif isinstance(parent, ast.keyword):
            state("is passed to a call")
        elif isinstance(parent, (ast.Starred, ast.For, ast.comprehension)):
            if shape == "deep":
                state("hands out its elements")
        elif isinstance(
            parent,
            (
                ast.Return,
                ast.Yield,
                ast.Raise,
                ast.Assign,
                ast.AnnAssign,
                ast.List,
                ast.Tuple,
                ast.Set,
                ast.Dict,
                ast.Lambda,
            ),
        ):
            state("leaves through an alias or a return")


def _written(node: ast.expr) -> bool:
    """Whether the expression, or a part of it, is assigned or deleted."""
    while True:
        assignable = isinstance(node, (ast.Attribute, ast.Subscript, ast.Name))
        if assignable and not isinstance(node.ctx, ast.Load):
            return True
        parent = node.parent
        if isinstance(parent, ast.AugAssign) and parent.target is node:
            return True
        if not (
            isinstance(parent, (ast.Attribute, ast.Subscript)) and parent.value is node
        ):
            return False
        node = parent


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
    modules: dict[str, _Module], file: str, name: str, function: _Function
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
    return {
        "name": name,
        "file": file,
        "line": function.lineno,
        "params": params,
        "returns": _declaration(function.returns),
        "constants": list(_Reach(modules, name, file, function).constants.values()),
        "unsupported": _unsupported_reason(function),
    }


def _functions(modules: dict[str, _Module]) -> list[dict]:
    found = []
    for file, module in modules.items():
        listed = []
        for statement in _top_level(module.tree.body):
            if isinstance(statement, _Function):
                listed.append(_describe(modules, file, statement.name, statement))
            elif isinstance(statement, ast.ClassDef):
                for method in statement.body:
                    if isinstance(method, _Function):
                        name = f"{statement.name}.{method.name}"
                        described = _describe(modules, file, name, method)
                        listed.append({**described, "unsupported": "class method"})
        found.extend(sorted(listed, key=lambda item: item["line"]))
    return found


def _trace(modules: dict[str, _Module], target: dict) -> dict:
    name, file = target["name"], target["file"]
    binding = modules[file].names.get(name) if file in modules else None
    if binding is None or binding.kind != "function":
        raise LookupError(f"{file} does not define a function named {name}")
    reach = _Reach(modules, name, file, binding.detail)
    return {
        "name": name,
        "line": binding.detail.lineno,
        "functions": [
            {
                "file": source,
                "from": min([node.lineno, *(d.lineno for d in node.decorator_list)]),
                "to": node.end_lineno,
            }
            for source, node in reach.functions
        ],
        "effects": list(reach.effects.values()),
    }


def main() -> None:
    """Answers one request from stdin on stdout."""
    request = json.load(sys.stdin)
    try:
        modules = _parse(request["root"], request["files"])
        targets = request.get("targets")
        if targets is None:
            answer = {"functions": _functions(modules)}
        else:
            answer = {"targets": [_trace(modules, target) for target in targets]}
    except (OSError, SyntaxError, LookupError) as e:
        sys.exit(f"{type(e).__name__}: {e}")
    json.dump(answer, sys.stdout)


if __name__ == "__main__":
    main()
