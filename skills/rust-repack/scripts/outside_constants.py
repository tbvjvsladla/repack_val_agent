"""Find the module values that a ported function reads and that other code changes."""

import ast
import inspect
import sys
from collections import Counter
from collections.abc import Callable, Iterator
from pathlib import Path
from types import ModuleType

from outside_values import MISSING, SCALARS, Repo

MUTATORS = {
    *("add", "append", "appendleft", "clear", "discard", "extend"),
    *("extendleft", "insert", "move_to_end", "pop", "popitem", "popleft"),
    *("remove", "reverse", "setdefault", "sort", "subtract", "update"),
}
FUNCTION = ast.FunctionDef | ast.AsyncFunctionDef | ast.Lambda
NAMESPACE = ModuleType | type
Binding = tuple[int, str]  # the id of a module or class, and a name in it


def split(tree: ast.AST) -> tuple[list[ast.AST], list[ast.AST]]:
    """The outermost functions in `tree`, and the nodes outside of them."""
    functions, rest, todo = [], [], [tree]
    while todo:
        node = todo.pop()
        if isinstance(node, FUNCTION):
            functions.append(node)
        else:
            rest.append(node)
            todo.extend(reversed([*ast.iter_child_nodes(node)]))
    return functions, rest


def resolve(node: ast.AST, names: dict[str, object]) -> object:
    """The module, class or value that an expression reaches into, or MISSING."""
    if isinstance(node, ast.Subscript):
        return resolve(node.value, names)
    if not isinstance(node, ast.Name | ast.Attribute):
        return MISSING
    whole = ast.unparse(node)
    if whole in names or isinstance(node, ast.Name):  # `import pkg.mod` binds a dotted name
        return names.get(whole, MISSING)
    owner = resolve(node.value, names)
    if isinstance(owner, NAMESPACE):
        return inspect.getattr_static(owner, node.attr, MISSING)
    return owner


def changes(
    nodes: list[ast.AST], names: dict[str, object], module: ModuleType | None
) -> Iterator[tuple[Binding, object, int]]:
    """Yield the name that the code binds anew or the value it changes in place, with the line."""
    shared = {name for node in nodes if isinstance(node, ast.Global) for name in node.names}
    for node in nodes:
        if isinstance(getattr(node, "ctx", None), ast.Store | ast.Del):
            if isinstance(node, ast.Name) and node.id in shared:
                yield (id(module), node.id), MISSING, node.lineno
            elif isinstance(node, ast.Subscript | ast.Attribute):
                owner = resolve(node.value, names)
                yield (id(owner), getattr(node, "attr", "")), owner, node.lineno
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute | ast.Name):
            called = getattr(node.func, "attr", getattr(node.func, "id", ""))
            if called in MUTATORS and isinstance(node.func, ast.Attribute):
                yield (0, ""), resolve(node.func.value, names), node.lineno
            elif called in ("setattr", "delattr") and len(node.args) > 1:
                owner = resolve(node.args[0], names)
                yield (id(owner), getattr(node.args[1], "value", "")), owner, node.lineno


class Code:
    """The source of a repository, read against the modules that are loaded."""

    def __init__(self, repo: Repo) -> None:
        self.repo = repo
        self.loaded = repo.modules()
        self.trees: dict[Path, ast.Module] = {}

    def tree(self, path: Path) -> ast.Module:
        if path not in self.trees:
            try:
                self.trees[path] = ast.parse(path.read_bytes())
            except (SyntaxError, ValueError):  # not code that this Python can run
                self.trees[path] = ast.Module(body=[], type_ignores=[])
        return self.trees[path]

    def imported(self, importer: Path, dotted: str, level: int = 0) -> object:
        """The loaded module that `importer` means by a name, or MISSING."""
        roots = [*importer.parents, *map(Path, sys.path)]
        for folder in [importer.parents[level - 1]] if level else roots:
            inside = folder.is_relative_to(self.repo.root)
            if not inside or (not level and (folder / "__init__.py").is_file()):
                continue  # an absolute import starts outside of packages
            stem = folder.joinpath(*dotted.split(".")) if dotted else folder
            for file in (stem / "__init__.py", stem.with_name(f"{stem.name}.py")):
                if file.is_file():
                    return self.loaded.get(file.resolve(), MISSING)
        return MISSING

    def imports(self, path: Path, nodes: list[ast.AST]) -> dict[str, object]:
        """What the import statements among `nodes` bind, for modules that are loaded."""
        names: dict[str, object] = {}
        for node in nodes:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    names[alias.asname or alias.name] = self.imported(path, alias.name)
                    top = alias.name.split(".")[0]
                    names.setdefault(alias.asname or top, self.imported(path, top))
            elif isinstance(node, ast.ImportFrom):
                source = self.imported(path, node.module or "", node.level)
                for alias in node.names:
                    if alias.name == "*":
                        names.update(vars(source) if source is not MISSING else {})
                        continue
                    value = inspect.getattr_static(source, alias.name, MISSING)
                    if value is MISSING:
                        below = f"{node.module}.{alias.name}" if node.module else alias.name
                        value = self.imported(path, below, node.level)
                    names[alias.asname or alias.name] = value
        return {name: value for name, value in names.items() if value is not MISSING}

    def scope(
        self, path: Path, nodes: list[ast.AST], outer: dict[str, object]
    ) -> dict[str, object]:
        """What names mean to `nodes`: those of `outer` that they do not bind, and their own."""
        bound = Counter(node.arg for node in nodes if isinstance(node, ast.arg))
        stored = [node for node in nodes if isinstance(node, ast.Name)]
        bound.update(node.id for node in stored if isinstance(node.ctx, ast.Store))
        for name in {name for node in nodes if isinstance(node, ast.Global) for name in node.names}:
            del bound[name]
        names = {name: value for name, value in outer.items() if name not in bound}
        names |= self.imports(path, nodes)
        for node in nodes:
            if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name):
                alias, value = node.targets[0].id, resolve(node.value, names)
                if bound[alias] == 1 and value is not MISSING:
                    names[alias] = value
        return names

    def definition(self, item: object) -> tuple[ModuleType | None, list[ast.AST]]:
        """The functions in the code of a function or class, when it is one of the repository."""
        item = inspect.unwrap(item)
        module = self.repo.home(item)
        if module is None:
            return None, []
        node = self.tree(Path(module.__file__).resolve())
        for name in item.__qualname__.split("."):
            parts = [part for part in getattr(node, "body", []) if hasattr(part, "name")]
            node = next((part for part in reversed(parts) if part.name == name), None)
            if node is None:
                return None, []
        return module, split(node)[0]

    def constants(self, function: Callable) -> tuple[dict[Binding, object], list[ast.AST]]:
        """The module values that a function reads, and the functions that do its work."""
        found: dict[Binding, object] = {}
        used: list[ast.AST] = []
        todo: list[object] = [function]
        while todo:
            module, functions = self.definition(todo.pop())
            for one in functions:
                if one in used:
                    continue
                used.append(one)
                nodes = [*ast.walk(one)]
                names = self.scope(Path(module.__file__).resolve(), nodes, vars(module))
                for node in nodes:
                    value = resolve(node, names)
                    owner = resolve(node.value, names) if hasattr(node, "attr") else module
                    code = inspect.isroutine(value) or hasattr(value, "__wrapped__")
                    if code or isinstance(value, type):
                        todo.append(value)
                    elif isinstance(owner, NAMESPACE) and not isinstance(value, ModuleType):
                        found[id(owner), getattr(node, "attr", getattr(node, "id", ""))] = value
        return {key: value for key, value in found.items() if value is not MISSING}, used

    def changed_constants(self, functions: dict[str, Callable]) -> dict[str, dict[str, str]]:
        """For each function, the module values it reads and other code changes, with a place."""
        read = {name: self.constants(function) for name, function in functions.items()}
        everything = {key: value for found, _ in read.values() for key, value in found.items()}
        ids = {id(value) for value in everything.values() if not isinstance(value, SCALARS)}
        bound = [pair for module in self.loaded.values() for pair in vars(module).items()]
        words = {name for _, name in everything} | {name for name, v in bound if id(v) in ids}
        changed: dict[str, dict[str, str]] = {name: {} for name in functions}
        for path in self.repo.files():
            text = path.read_bytes()
            if not any(word.encode() in text for word in words):
                continue
            for block, binding, value, line in self._changes_in(path):
                for name, (found, used) in read.items():
                    held = {id(v): key for key, v in found.items() if not isinstance(v, SCALARS)}
                    key = binding if binding in found else held.get(id(value))
                    if key and block not in used:
                        place = f"{path.relative_to(self.repo.root)}:{line}"
                        changed[name].setdefault(key[1], place)
        return changed

    def _changes_in(self, path: Path) -> Iterator[tuple[ast.AST, Binding, object, int]]:
        """Yield the changes in a file, each with the function it is in."""
        module = self.loaded.get(path)
        functions, rest = split(self.tree(path))
        blocks = [[*ast.walk(one)] for one in functions]
        if module is None:  # the top level of a loaded module has run, before any call
            blocks.append(rest)
        outer = vars(module) if module else self.imports(path, rest)
        for nodes in blocks:
            for change in changes(nodes, self.scope(path, nodes, outer), module):
                yield nodes[0], *change
