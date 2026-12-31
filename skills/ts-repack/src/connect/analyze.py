"""Why a Python original cannot be connected, and where (engine.md section 10).

Reads one request from stdin and prints one JSON object. `{"file", "compile"}`
asks for the syntax errors of a text. `{"root", "file", "files", "targets",
"kinds"}` asks for `problems` of `file`, the `lines` its blocks follow and where
the classes of the `exceptions` are. Nothing of the original is executed.
"""

import ast
import builtins
import importlib
import json
import os
import sys
from collections.abc import Iterator

_FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
_SCOPES = (*_FUNCTIONS, ast.ClassDef, ast.Lambda)
_COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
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


def _names(node: ast.AST) -> list[str]:
    """The names a node itself gives a value to or takes one from."""
    if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
        return [node.id]
    if isinstance(node, (*_FUNCTIONS, ast.ClassDef)):
        return [node.name]
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        return [alias.asname or alias.name.partition(".")[0] for alias in node.names]
    if isinstance(node, (ast.ExceptHandler, ast.MatchAs, ast.MatchStar)):
        return [node.name] if node.name else []
    if isinstance(node, ast.MatchMapping):
        return [node.rest] if node.rest else []
    return []


def _globals_of(scope: ast.AST) -> Iterator[str]:
    for child in ast.iter_child_nodes(scope):
        if isinstance(child, ast.Global):
            yield from child.names
        elif not isinstance(child, _SCOPES):
            yield from _globals_of(child)


def _bound(
    node: ast.AST, declared: frozenset | None = None
) -> Iterator[tuple[str, ast.AST]]:
    """The values module names get anywhere under a node.

    `declared` holds the `global` names of the scope of the node; None stands for
    the module scope itself.
    """
    for name in _names(node):
        if declared is None or name in declared:
            yield name, node
    if isinstance(node, ast.AnnAssign) and node.value is None:
        return
    body = []
    if isinstance(node, _SCOPES):
        body = node.body if isinstance(node.body, list) else [node.body]
        inside = frozenset(_globals_of(node))
        for child in body:
            yield from _bound(child, inside)
    for child in ast.iter_child_nodes(node):
        if child in body:
            continue
        if isinstance(node, _COMPREHENSIONS) and isinstance(child, ast.comprehension):
            for part in (child.iter, *child.ifs):
                yield from _bound(part, declared)
        else:
            yield from _bound(child, declared)


def _other_values(tree: ast.Module, targets: set[str]) -> list[str]:
    """The places that give a target's name another value than its `def`."""
    definitions = {s for s in tree.body if isinstance(s, ast.FunctionDef)}
    return [
        f"line {node.lineno}: {name} is given another value here"
        for name, node in _bound(tree)
        if name in targets and node not in definitions
    ]


def _signatures(tree: ast.Module, targets: list[dict]) -> tuple[list[str], dict]:
    problems = []
    lines = {}
    for target in targets:
        name = target["name"]
        found = [
            s for s in tree.body if isinstance(s, ast.FunctionDef) and s.name == name
        ]
        if not found:
            problems.append(f"{name} is not a def at the top level of the file")
            continue
        definition = found[-1]
        lines[name] = definition.end_lineno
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
    return problems, lines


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


def _module_path(file: str) -> list[str]:
    parts = file.removesuffix(".py").split("/")
    return parts[:-1] if parts[-1] == "__init__" else parts


class _Imports:
    """What the import statements of the source files name."""

    def __init__(self, trees: dict[str, ast.Module], target: str) -> None:
        self._files = list(trees)
        self._target = target
        # Per file, what each imported name stands for: (level, module, member).
        self.names: dict[str, dict[str, tuple]] = {file: {} for file in trees}
        self.members: list[tuple[str, int, str, str, str]] = []
        self.stdlib: set[str] = set()
        # Per source file, the specifier under which the original imports it.
        self.specifiers: dict[str, str] = {}
        # The statements of the target file come first.
        for file in sorted(trees, key=lambda name: name != target):
            for node in ast.walk(trees[file]):
                if isinstance(node, ast.Import):
                    self._import(file, node)
                elif isinstance(node, ast.ImportFrom):
                    self._import_from(file, node)

    def _import(self, file: str, node: ast.Import) -> None:
        for alias in node.names:
            top = alias.name.partition(".")[0]
            self.names[file][alias.asname or top] = (
                0,
                alias.name if alias.asname else top,
                "",
            )
            self._known(file, 0, alias.name)
            if self.in_stdlib(file, 0, alias.name):
                self.stdlib.add(alias.name)

    def _import_from(self, file: str, node: ast.ImportFrom) -> None:
        module = node.module or ""
        self._known(file, node.level, module)
        if self.in_stdlib(file, node.level, module):
            self.stdlib.add(module)
        for alias in node.names:
            local = alias.asname or alias.name
            self.names[file][local] = (node.level, module, alias.name)
            self.members.append((file, node.level, module, alias.name, local))
            self._known(file, node.level, f"{module}.{alias.name}".strip("."))

    def resolve(self, file: str, level: int, module: str) -> str | None:
        """The source file a module of an import statement is."""
        parts = module.split(".") if module else []
        here = file.split("/")[:-1]
        if level:
            wanted = [here[: len(here) - (level - 1)] + parts]
        else:
            wanted = [parts, here + parts]
        for path in wanted:
            for name in self._files:
                if _module_path(name) == path:
                    return name
        return None

    def specifier(self, file: str, level: int, module: str) -> str:
        """The specifier that names the module from the package of the target."""
        if not level:
            return module
        here = file.split("/")[:-1]
        wanted = here[: len(here) - (level - 1)]
        wanted += module.split(".") if module else []
        package = self._target.split("/")[:-1]
        common = 0
        while common < min(len(package), len(wanted)):
            if package[common] != wanted[common]:
                break
            common += 1
        return "." * (len(package) - common + 1) + ".".join(wanted[common:])

    def _known(self, file: str, level: int, module: str) -> None:
        found = self.resolve(file, level, module)
        if found is not None:
            self.specifiers.setdefault(found, self.specifier(file, level, module))

    def in_stdlib(self, file: str, level: int, module: str) -> bool:
        return (
            not level
            and module.partition(".")[0] in sys.stdlib_module_names
            and self.resolve(file, level, module) is None
        )


def _stdlib_exception(module: str, path: str) -> type | None:
    """The exception class at a dotted path in a module of the standard library."""
    try:
        found = importlib.import_module(module)
    except ImportError:
        return None
    for step in path.split("."):
        found = getattr(found, step, None)
    if isinstance(found, type) and issubclass(found, BaseException):
        return found
    return None


def _dotted(node: ast.AST) -> list[str] | None:
    steps = []
    while isinstance(node, ast.Attribute):
        steps.append(node.attr)
        node = node.value
    return [node.id, *reversed(steps)] if isinstance(node, ast.Name) else None


class _Classes:
    """Where the class of an exception name can be."""

    def __init__(self, root: str, trees: dict[str, ast.Module], target: str) -> None:
        self._root = root
        self._trees = trees
        self._target = target
        self.imports = _Imports(trees, target)

    def candidates(self, name: str) -> dict:
        """The different classes of that name: by identity, the place or None."""
        found: dict = {}
        for file, tree in self._trees.items():
            for node in _statements(tree.body):
                if isinstance(node, ast.ClassDef) and node.name == name:
                    found[("source", file)] = self._source(file, name)
        if name in _EXCEPTIONS:
            place = {"module": "builtins", "name": name}
            found[("object", id(getattr(builtins, name)))] = place
        for file, level, module, member, _ in self.imports.members:
            if member == name and not self._is_source(file, level, module, name):
                self._outside(found, file, level, module, name)
        for file, tree in self._trees.items():
            for node in ast.walk(tree):
                if isinstance(node, ast.Attribute) and node.attr == name:
                    self._attribute(found, file, _dotted(node))
        for module in sorted(self.imports.stdlib):
            value = _stdlib_exception(module, name)
            if value is not None:
                place = {"module": module, "name": name}
                found.setdefault(("object", id(value)), place)
        return found

    def _source(self, file: str, name: str) -> dict | None:
        if file == self._target:
            return {"module": None, "name": name}
        specifier = self.imports.specifiers.get(file)
        if specifier is None:
            return None
        path = os.path.realpath(os.path.join(self._root, file))
        return {"module": specifier, "name": name, "file": path}

    def _is_source(self, file: str, level: int, module: str, member: str) -> bool:
        """Whether the member is found among the source files."""
        whole = f"{module}.{member}".strip(".")
        return any(
            self.imports.resolve(file, level, path) is not None
            for path in (module, whole)
        )

    def _outside(
        self, found: dict, file: str, level: int, module: str, path: str
    ) -> None:
        """Adds the class at a dotted path in a module that is not a source file."""
        if self.imports.in_stdlib(file, level, module):
            value = _stdlib_exception(module, path)
            if value is None:
                return
            key = ("object", id(value))
        else:
            module = self.imports.specifier(file, level, module)
            key = ("import", module, path)
        found.setdefault(key, {"module": module, "name": path})

    def _attribute(self, found: dict, file: str, chain: list[str] | None) -> None:
        if chain is None or chain[0] not in self.imports.names[file]:
            return
        level, module, member = self.imports.names[file][chain[0]]
        steps = chain[1:-1]
        if member:
            if self._is_source(file, level, module, member):
                return
            path = ".".join([member, *steps, chain[-1]])
            self._outside(found, file, level, module, path)
            return
        prefix = ".".join([module, *steps])
        if self.imports.resolve(file, 0, prefix) is None:
            self._outside(found, file, 0, prefix, chain[-1])

    def raised(self) -> set[str]:
        """The class names the `raise` statements of the source files name."""
        names = set()
        for file, tree in self._trees.items():
            for node in ast.walk(tree):
                if not isinstance(node, ast.Raise) or node.exc is None:
                    continue
                thrown = node.exc
                if isinstance(thrown, ast.Call):
                    thrown = thrown.func
                if isinstance(thrown, ast.Attribute):
                    names.add(thrown.attr)
                elif isinstance(thrown, ast.Name):
                    imported = self.imports.names[file].get(thrown.id)
                    names.add(imported[2] if imported and imported[2] else thrown.id)
        return names


def _places(
    classes: _Classes, recorded: set[str]
) -> tuple[list[str], dict[str, dict]]:
    """Where each name is, and why a name has no one class."""
    problems = []
    places = {}
    for name in sorted(recorded | classes.raised()):
        found = classes.candidates(name)
        if len(found) > 1:
            where = ", ".join(
                key[1] if key[0] == "source" else str(place["module"] if place else "")
                for key, place in found.items()
            )
            problems.append(f"two classes are called {name} (in {where})")
        elif found and (place := next(iter(found.values()))) is not None:
            places[name] = place
        elif name in recorded:
            problems.append(f"no class found for the exception {name} of the original")
    return problems, places


def _answer(request: dict) -> dict:
    if "compile" in request:
        try:
            compile(request["compile"].encode("latin-1"), request["file"], "exec")
        except (SyntaxError, ValueError) as error:
            return {"problems": [f"the file with the block does not compile: {error}"]}
        return {"problems": []}
    root, file = request["root"], request["file"]
    trees = {name: _parse(os.path.join(root, name)) for name in request["files"]}
    problems, lines = _signatures(trees[file], request["targets"])
    problems += _other_values(trees[file], {t["name"] for t in request["targets"]})
    problems += _exception_classes(trees)
    exceptions = {}
    # The other files may be connected too: `connect.py` holds them all.
    for name, kinds in request["kinds"].items():
        found, exceptions[name] = _places(_Classes(root, trees, name), set(kinds))
        if name == file:
            problems += found
    return {"problems": problems, "lines": lines, "exceptions": exceptions}


def main() -> None:
    json.dump(_answer(json.load(sys.stdin)), sys.stdout)


if __name__ == "__main__":
    main()
