"""Where the module values of an original go, and what is done to them there
(engine.md section 10, "밖에서 바뀌는 상태").

This is not the purity judgement of a target (section 8.1), which asks whether
a target only reads a value. Here the question is whether the object of a module
changes, so a value is followed to every name, part, parameter and returned
value that receives it. Each place is one of three: it changes the object, it
may change it because the code that gets it is not read, or it only hands the
object out. All code is followed until nothing new arrives anywhere.
"""

import ast
import builtins
import re
from collections.abc import Callable
from typing import NamedTuple

import values
from reaching import Reaching

_FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
_SCOPES = (*_FUNCTIONS, ast.Lambda)
_COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
# A container in a container in itself has no deepest level.
_MOST_FRESH = 4


class Item(NamedTuple):
    """What a place may hold: a shared object, or a function of the original.

    Attributes:
        key: The module variable whose object it is, as file and name.
        value: What the object is.
        fresh: The number of new containers around it, which are not shared.
        function: The function, when the item is one; `key` is None then.
        literals: The displays the module body writes for the object, when it
            writes all of it, so that a part can be told to hold only constants.
        pair: Under one new container this is a (key, value) pair of a
            dictionary, whose key is never the object.
    """

    key: tuple[str, str] | None
    value: values.Value
    fresh: int = 0
    function: ast.AST | None = None
    literals: tuple[ast.expr, ...] | None = None
    pair: bool = False


# A part that no constant key names.
_ANY = object()


def _within(literals: tuple | None, key: object) -> tuple | None:
    """The displays of a part of what these write, or None when not written."""
    found = []
    for literal in literals or ():
        if isinstance(literal, ast.Dict) and all(
            isinstance(k, ast.Constant) for k in literal.keys
        ):
            pairs = zip(literal.keys, literal.values, strict=True)
            found += [v for k, v in pairs if key is _ANY or k.value == key]
        elif isinstance(literal, (ast.List, ast.Tuple)) and not any(
            isinstance(e, ast.Starred) for e in literal.elts
        ):
            found += literal.elts
        else:
            return None
    return tuple(found) or None


def _family(part: values.Value, written: tuple | None) -> values.Value:
    """A part of a mixed value that the source writes as one kind of display."""
    displays = {ast.List: "list", ast.Dict: "dict", ast.Set: "set"}
    families = {displays.get(type(node)) for node in written or ()}
    if part.family != "mixed" or len(families) != 1 or None in families:
        return part
    return values.Value(families.pop(), part.item)


def _shared(item: Item) -> bool:
    """Whether changing the object held here changes the module's."""
    return item.key is not None and item.fresh == 0


def _wrap(items: set[Item]) -> set[Item]:
    """What a new container of these holds."""
    return {i._replace(fresh=min(i.fresh + 1, _MOST_FRESH)) for i in items}


def _part(
    items: set[Item], iterated: bool = False, key: object = _ANY
) -> set[Item]:
    """What indexing gives, or iterating, where a dictionary gives its keys."""
    found = set()
    for item in items:
        if item.fresh:
            found.add(item._replace(fresh=item.fresh - 1))
        elif item.key is not None:
            value = item.value
            if value.family in ("unknown", "callable"):
                part = values.UNKNOWN
            elif iterated:
                part = values.element(value)
            else:
                part = value.item or values.SCALAR
            inside = _within(item.literals, key)
            constant = inside and all(isinstance(e, ast.Constant) for e in inside)
            if not (constant or values.immutable(part)):
                found.add(Item(item.key, _family(part, inside), literals=inside))
    return found


def _each(items: set[Item]) -> set[Item]:
    return _part(items, iterated=True)


# Calls of the standard library that change no argument. What they give back
# holds nothing of the arguments, or is named below.
_READS = frozenset(
    "len any all str repr ascii isinstance issubclass print hash id type callable "
    "bool int float complex format abs round divmod pow range slice open "
    "json.dumps json.dump pickle.dumps pickle.dump marshal.dumps copy.deepcopy "
    "pprint.pprint pprint.pformat bisect.bisect bisect.bisect_left "
    "bisect.bisect_right csv.writer logging.debug logging.info logging.warning "
    "logging.error logging.exception logging.critical logging.log warnings.warn "
    "sys.getsizeof".split()
)
_READING_MODULES = ("math.", "operator.index", "os.path.")
# These give one of the parts, or one of several arguments.
_PICKS = frozenset("min max next random.choice statistics.mode".split())
# These give a new container of the parts.
_LISTS = frozenset(
    "sorted list tuple set frozenset reversed iter bytes bytearray "
    "collections.deque collections.Counter random.choices random.sample "
    "heapq.nlargest heapq.nsmallest".split()
)
_MAPPINGS = frozenset(
    "dict collections.OrderedDict collections.defaultdict "
    "types.MappingProxyType".split()
)
_KEEPS_FUNCTION = frozenset(
    "staticmethod classmethod property functools.cached_property "
    "functools.lru_cache functools.cache functools.wraps abc.abstractmethod "
    "typing.overload dataclasses.dataclass contextlib.contextmanager "
    "enum.unique functools.total_ordering".split()
)
# Methods of built-in containers, strings and sets that change nothing.
_READING_METHODS = frozenset(
    "join format format_map startswith endswith translate issubset issuperset "
    "isdisjoint index count".split()
)
# Methods that give a new container of the parts of their object and argument.
_COMBINING = frozenset(
    "union intersection difference symmetric_difference fromkeys".split()
)
_ADDS = frozenset("append appendleft add insert setdefault".split())
_MERGES = frozenset("extend extendleft update".split())
# Functions outside the original that write an argument, and keep the others in it.
_WRITES_FIRST = frozenset(
    "heapq.heappush heapq.heappop heapq.heapify heapq.heapreplace "
    "heapq.heappushpop bisect.insort bisect.insort_left bisect.insort_right "
    "random.shuffle operator.setitem operator.delitem operator.iadd "
    "operator.iand operator.iconcat operator.ifloordiv operator.ilshift "
    "operator.imatmul operator.imod operator.imul operator.ior operator.ipow "
    "operator.irshift operator.isub operator.itruediv operator.ixor".split()
)
# Calls that make an object whose `shuffle` is the module's.
_GENERATORS = frozenset("random.Random random.SystemRandom".split())
_CLASS_METHOD = re.compile(
    r"(?:builtins\.)?(?:object|list|dict|set|bytearray|collections\."
    r"(?:deque|Counter|OrderedDict|defaultdict))\.(\w+)"
)
_DUNDER_WRITES = frozenset(
    "__setitem__ __delitem__ __setattr__ __delattr__ __iadd__ __imul__ __ior__ "
    "__iand__ __isub__ __ixor__".split()
)


# The other calls that `_library` judges by their name.
_HANDLED = frozenset(
    "map filter enumerate zip sum copy.copy setattr delattr functools.reduce "
    "functools.partial".split()
)


def _written(name: str) -> int | None:
    """The position of the argument a function outside the original writes."""
    if name in _WRITES_FIRST:
        return 0
    if name == "struct.pack_into":
        return 1
    found = _CLASS_METHOD.fullmatch(name)
    method = found[1] if found else ""
    return 0 if method in values._MUTATORS | _DUNDER_WRITES else None


def _known(name: str) -> bool:
    """Whether the function outside the original is one a call of which is judged."""
    listed = (_READS, _PICKS, _LISTS, _MAPPINGS, _HANDLED)
    return (
        _written(name) is not None
        or any(name in names for names in listed)
        or name.startswith(_READING_MODULES)
    )


def _readers(family: str) -> frozenset:
    """The methods that only read; a mixed value is one of the containers."""
    if family == "mixed":
        return frozenset().union(*values._READERS.values())
    return values._READERS.get(family, frozenset())


class Flow:
    """The state of one reading of all the files.

    `bindings` gives the local and the `global` names of a function, `made` the
    value an expression of a module makes and `of` the value of a module name.
    With `skips`, which tells the statements an import does not run, the code
    that counts is what runs while the files are imported, and `speaks` tells the
    calls of it that only speak, which change nothing they are given.
    """

    def __init__(
        self,
        modules: dict,
        keys: set[tuple[str, str]],
        of: Callable,
        made: Callable,
        bindings: Callable,
        skips: Callable | None = None,
        speaks: Callable | None = None,
    ) -> None:
        self._modules = modules
        self._keys = keys
        self._of = of
        self._made = made
        self._bindings = bindings
        self._skips = skips
        self._speaks = speaks
        self._loading = skips is not None
        self._reaching = Reaching()
        # What each name that is given one value stands for, by scope and name.
        self._aliases: dict[tuple, tuple] = {}
        # The module names a function gives a value through `global`.
        self._rebound = {
            (module.file, name)
            for module in modules.values()
            for node in ast.walk(module.tree)
            if isinstance(node, ast.Global)
            for name in node.names
        }
        # The names code puts on an object, which may be another file's module.
        self._put_on = {
            node.attr
            for module in modules.values()
            for node in ast.walk(module.tree)
            if isinstance(node, ast.Attribute)
            and isinstance(node.ctx, ast.Store)
            and not (isinstance(node.value, ast.Name) and node.value.id == "self")
        }
        # Where a change is, for the code that runs during the import, and the
        # calls with arguments of each function of the original.
        self.sites: dict[tuple, tuple] = {}
        self.callers: dict[int, dict] = {}
        # The sites that set one attribute of a class, with its name and the class.
        self.named: dict[tuple, tuple[str, int]] = {}
        self._at: tuple = ()
        self._held: dict[tuple, set[Item]] = {}
        self._grown = False
        self._scopes: dict[int, tuple] = {}
        # The functions code other than a target can run.
        self.counted: set[int] = set()
        self.changes: dict[tuple, str | None] = {}
        self.leaves: dict[tuple, str] = {}
        # The places where code that is not read gets a value, outside the import.
        self.passes: dict[tuple, str] = {}
        # Of each function: its module, and whether code outside names it.
        self._functions: dict[int, tuple] = {}
        self._methods: dict[str, list[ast.AST]] = {}
        # What each place was assigned: containers and instances of the original.
        self._kinds: dict[tuple, set[str]] = {}
        for module in modules.values():
            self._collect(module, module.tree, public=True)

    def _collect(self, module, node: ast.AST, public: bool) -> None:
        for child in ast.iter_child_nodes(node):
            if isinstance(child, _SCOPES):
                named = not isinstance(child, ast.Lambda)
                visible = public and named and self._visible(child.name)
                self._functions[id(child)] = (module, visible, child)
                if named and isinstance(node, ast.ClassDef):
                    self._methods.setdefault(child.name, []).append(child)
                self._collect(module, child, public=False)
            else:
                self._collect(module, child, public)

    def _visible(self, name: str) -> bool:
        return not name.startswith("_") or name.endswith("__")

    def run(self, outsiders: list[ast.AST]) -> None:
        """Follows everything until no place receives anything new."""
        self.counted = {id(node) for node in outsiders}
        self._grown = True
        while self._grown:
            self._grown = False
            for module in self._modules.values():
                scope = _Scope(module, None, None, None, self._loading)
                for statement in module.tree.body:
                    self._statement(statement, scope)
            for module, _, node in list(self._functions.values()):
                self._function(module, node, self._counts(node))
        for module in self._modules.values():
            for name in module.names:
                if not self._visible(name):
                    continue
                held = self._held.get(("global", module.file, name), set())
                for item in held:
                    if item.function is not None:
                        how = f"is returned by what {name} holds"
                        line = item.function.lineno
                        self._leave(self._result(item.function), how, module.file, line)

    def _counts(self, node: ast.AST) -> bool:
        """Whether the function, or one around it, is one that counts. During an
        import only the function itself is one that runs.
        """
        if self._loading:
            return id(node) in self.counted
        while not isinstance(node, ast.Module):
            if id(node) in self.counted:
                return True
            node = node.parent
        return False

    # Places.

    def _bind(self, place: tuple, items: set[Item]) -> None:
        held = self._held.setdefault(place, set())
        if not items <= held:
            held |= items
            self._grown = True

    def _get(self, place: tuple) -> set[Item]:
        return self._held.get(place, set())

    def _result(self, function: ast.AST) -> set[Item]:
        return self._get(("return", id(function)))

    def _count(self, function: ast.AST, scope: "_Scope") -> None:
        if scope.counts and id(function) not in self.counted:
            self.counted.add(id(function))
            self._grown = True

    def _mention(self, function: ast.AST, scope: "_Scope") -> None:
        """A function that is only named, which the import does not run by that."""
        if not self._loading:
            self._count(function, scope)

    # What is found.

    def _change(self, key, scope, node: ast.AST, how: str | None = None) -> None:
        if scope.counts:
            self.changes[key, scope.module.file, node.lineno, how] = how
            self.sites[key, id(node)] = (scope.module, node)

    def _mutate(self, items, scope, node: ast.AST, how: str | None = None) -> None:
        for item in items:
            if _shared(item):
                self._change(item.key, scope, node, how)

    def _pass(self, items, to: str, scope, node: ast.AST, seen=None) -> None:
        """Code that is not read gets the items. During the import it may fill
        them, so it counts as a change.
        """
        seen = set() if seen is None else seen
        for item in items:
            if item.function is not None:
                if id(item.function) not in seen:
                    seen.add(id(item.function))
                    self._count(item.function, scope)
                    result = self._result(item.function)
                    self._pass(result, to, scope, node, seen)
            elif self._loading and scope.counts:
                how = f"is passed to {to}, which may change it"
                self._change(item.key, scope, node, how)
            else:
                place = item.key, scope.module.file, node.lineno
                self.passes[place] = f"is passed to {to}"

    def _leave(self, items, how: str, file: str, line: int, seen=None) -> None:
        seen = set() if seen is None else seen
        for item in items:
            if item.function is None:
                self.leaves[item.key, file, line] = how
            elif id(item.function) not in seen:
                seen.add(id(item.function))
                self._leave(self._result(item.function), how, file, line, seen)

    # Names.

    def _source(self, file: str, name: str) -> tuple:
        """The file and name a module name stands for, through imports of it."""
        seen = set()
        while (file, name) not in seen:
            seen.add((file, name))
            binding = self._modules[file].names.get(name)
            if binding is None or binding.kind != "member":
                break
            file, name = binding.detail
        return file, name

    def _global(self, file: str, name: str, scope) -> set[Item]:
        file, name = self._source(file, name)
        module = self._modules[file]
        items = set(self._get(("global", file, name)))
        binding = module.names.get(name)
        if binding is not None and binding.kind == "function":
            for node in module.defs.get(name, []):
                if isinstance(node, _FUNCTIONS):
                    self._mention(node, scope)
                    items.add(Item(None, values.CALLABLE, function=node))
        elif (file, name) in self._keys and (
            name in module.loops or binding and binding.kind == "variable"
        ):
            value = self._of(module, name)
            if not values.immutable(value):
                written = module.values.get(name, [])
                whole = len(written) == 1 and name not in module.added
                whole = whole and id(written[0]) not in module.unpacked
                literals = tuple(written) if whole else None
                items.add(Item((file, name), value, literals=literals))
        return items

    def _lookup(self, name: str, scope) -> tuple:
        """The place a name stands for, and its import when it is one."""
        current = scope
        while current is not None and current.node is not None:
            names, declared = current.names
            if name in declared:
                break
            if name in names:
                binding = names[name]
                if binding.kind == "local":
                    return ("local", id(current.node), name), None
                return None, binding
            current = current.outer
        binding = scope.module.names.get(name)
        return ("global", scope.module.file, name), binding

    def _meaning(self, node: ast.expr, scope) -> tuple:
        """What an expression names without holding a value: a source file, a name
        outside the original, a class or a function of the original, or a
        generator of `random`. Outside the import a name that is given one value
        stands for the known function that the value names.
        """
        if isinstance(node, ast.Name):
            place, binding = self._lookup(node.id, scope)
            if place and place[0] == "local":
                return self._local_alias(place, scope)
            file, name = scope.module.file, node.id
            if binding is not None and binding.kind == "member":
                file, name = self._source(*binding.detail)
                binding = self._modules[file].names.get(name)
                if binding is None:
                    found = self._modules[file].submodule(name)
                    return ("source", found) if found else (None, None)
            if binding is None:
                known = hasattr(builtins, node.id)
                return ("outside", node.id) if known else (None, None)
            if binding.kind == "sibling":
                return "source", str(binding.detail)
            if binding.kind == "module":
                return "outside", str(binding.detail).replace(":", ".")
            if binding.kind == "class":
                return "class", (file, binding.detail)
            if binding.kind == "function":
                return "function", (file, binding.detail.name)
            return self._module_alias(file, name)
        if isinstance(node, ast.Call) and not self._loading:
            made_by, name = self._meaning(node.func, scope)
            if made_by == "outside" and name in _GENERATORS:
                return "generator", None
        if isinstance(node, ast.Attribute):
            kind, found = self._meaning(node.value, scope)
            if kind == "generator" and node.attr == "shuffle":
                return "outside", "random.shuffle"
            if kind == "outside":
                return kind, f"{found}.{node.attr}"
            if kind == "source":
                file, name = self._source(found, node.attr)
                binding = self._modules[file].names.get(name)
                if binding is None:
                    inner = self._modules[file].submodule(name)
                    return ("source", inner) if inner else (None, None)
                if binding.kind == "sibling":
                    return "source", str(binding.detail)
                if binding.kind == "module":
                    return "outside", str(binding.detail).replace(":", ".")
                if binding.kind == "class":
                    return "class", (file, binding.detail)
                if binding.kind == "function":
                    return "function", (file, binding.detail.name)
                return self._module_alias(file, name)
        return None, None

    def _module_alias(self, file: str, name: str) -> tuple:
        module = self._modules[file]
        if self._loading or (file, name) in self._rebound or name in self._put_on:
            return None, None
        scope = _Scope(module, None, None, None, False)
        return self._alias(module.tree, name, scope)

    def _local_alias(self, place: tuple, scope) -> tuple:
        function = self._functions.get(place[1])
        # The names of a comprehension are given by its loops.
        if self._loading or function is None:
            return None, None
        module, _, node = function
        name = place[2]
        if self._reaching.only_value(name, node) is None:
            return None, None
        outer = self._outer(module, node) or _Scope(module, None, None, None, False)
        inside = _Scope(module, node, self._names(node, module), outer, False)
        return self._alias(node, name, inside)

    def _alias(self, holder: ast.AST, name: str, scope) -> tuple:
        """The known function, or the generator, that the one value of the name
        is.
        """
        key = id(holder), name
        if key not in self._aliases:
            # A name that leads back to itself stands for nothing.
            self._aliases[key] = None, None
            value = self._reaching.only_value(name, holder)
            if value is not None:
                kind, found = self._meaning(value, scope)
                if kind == "generator" or kind == "outside" and _known(found):
                    self._aliases[key] = kind, found
        return self._aliases[key]

    # Statements.

    def _names(self, node: ast.AST, module) -> tuple:
        """The local and the `global` names; a `nonlocal` one is of the outer."""
        names, declared = self._bindings(node, module)
        for child in ast.walk(node):
            if isinstance(child, ast.Nonlocal):
                for name in child.names:
                    names.pop(name, None)
        return names, declared

    def _function(self, module, node: ast.AST, counts: bool) -> None:
        outer = self._outer(module, node)
        scope = _Scope(module, node, self._names(node, module), outer, counts)
        arguments = node.args
        positional = [*arguments.posonlyargs, *arguments.args]
        defaults = [
            *zip(positional[::-1], arguments.defaults[::-1], strict=False),
            *zip(arguments.kwonlyargs, arguments.kw_defaults, strict=True),
        ]
        above = outer or _Scope(module, None, None, None, False)
        for argument, default in defaults:
            if default is not None:
                items = self._eval(default, above)
                self._bind(("local", id(node), argument.arg), items)
        if isinstance(node, ast.Lambda):
            self._return(self._eval(node.body, scope), node, scope, node.body)
            return
        for statement in node.body:
            self._statement(statement, scope)

    def _outer(self, module, node: ast.AST) -> "_Scope | None":
        parent = node.parent
        around = _SCOPES if self._loading else (*_SCOPES, *_COMPREHENSIONS)
        while not isinstance(parent, (*around, ast.Module)):
            parent = parent.parent
        if isinstance(parent, ast.Module):
            return None
        if isinstance(parent, _COMPREHENSIONS):
            above = self._outer(module, parent) or _Scope(
                module, None, None, None, False
            )
            return self._inside(parent, above)
        names = self._names(parent, module)
        counts = self._counts(parent)
        return _Scope(module, parent, names, self._outer(module, parent), counts)

    def _return(self, items, function, scope, node: ast.AST) -> None:
        if isinstance(function, _FUNCTIONS) and self._generates(function):
            items = _wrap(items)
        self._bind(("return", id(function)), items)
        if isinstance(function, _FUNCTIONS) and self._functions[id(function)][1]:
            how = f"is returned by {function.name}"
            self._leave(items, how, scope.module.file, node.lineno)

    def _generates(self, function: ast.AST) -> bool:
        """Whether what the function yields is reached by iterating its result."""
        decorators = [_name(d) for d in function.decorator_list]
        if "contextmanager" in decorators:
            return False
        pending = list(function.body)
        while pending:
            node = pending.pop()
            if isinstance(node, (ast.Yield, ast.YieldFrom)):
                return True
            if not isinstance(node, _SCOPES):
                pending.extend(ast.iter_child_nodes(node))
        return False

    def _statement(self, node: ast.stmt, scope) -> None:
        if isinstance(node, ast.Assign):
            items = self._eval(node.value, scope)
            for target in node.targets:
                self._assign(target, node.value, items, scope)
        elif isinstance(node, ast.AnnAssign):
            if node.value is not None:
                items = self._eval(node.value, scope)
                self._assign(node.target, node.value, items, scope)
        elif isinstance(node, ast.AugAssign):
            self._augment(node, scope)
        elif isinstance(node, ast.Delete):
            for target in node.targets:
                self._store(target, set(), scope)
        elif isinstance(node, ast.Return):
            if node.value is not None and scope.node is not None:
                items = self._eval(node.value, scope)
                self._return(items, scope.node, scope, node)
        elif isinstance(node, (ast.For, ast.AsyncFor)):
            items = _each(self._eval(node.iter, scope))
            if isinstance(node.target, ast.Name):
                self._bind(("definition", id(node.target)), items)
            self._store(node.target, items, scope)
            self._block(node, scope)
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items:
                items = self._eval(item.context_expr, scope)
                if item.optional_vars is not None:
                    self._store(item.optional_vars, items, scope)
            self._block(node, scope)
        elif isinstance(node, ast.Match):
            self._match(node, scope)
        elif isinstance(node, ast.ClassDef):
            self._class(node, scope)
        elif isinstance(node, _FUNCTIONS):
            # A nested function is called by the local name it has.
            if scope.node is not None and not self._loading:
                function = Item(None, values.CALLABLE, function=node)
                self._name(node.name, node, {function}, scope)
            self._decorate(node, scope)
        elif self._loading and self._skips(node):
            for statement in node.orelse:
                self._statement(statement, scope)
        else:
            self._block(node, scope)

    def _block(self, node: ast.AST, scope) -> None:
        for child in ast.iter_child_nodes(node):
            if isinstance(child, ast.stmt):
                self._statement(child, scope)
            elif isinstance(child, ast.expr):
                if not isinstance(getattr(child, "ctx", None), ast.Store):
                    self._eval(child, scope)
            elif isinstance(child, (ast.ExceptHandler, ast.match_case)):
                self._block(child, scope)

    def _match(self, node: ast.Match, scope) -> None:
        items = self._eval(node.subject, scope)
        parts = items | _part(items) | _part(_part(items))
        for case in node.cases:
            for child in ast.walk(case.pattern):
                name = getattr(child, "name", None) or getattr(child, "rest", None)
                if isinstance(name, str):
                    self._name(name, child, parts, scope)
            if case.guard is not None:
                self._eval(case.guard, scope)
            for statement in case.body:
                self._statement(statement, scope)

    def _class(self, node: ast.ClassDef, scope) -> None:
        for base in [*node.bases, *(k.value for k in node.keywords)]:
            self._eval(base, scope)
        key = scope.module.file, node.name
        rebound = {
            other.attr
            for other in ast.walk(node)
            if isinstance(other, ast.Attribute)
            and isinstance(other.ctx, ast.Store)
            and isinstance(other.value, ast.Name)
            and other.value.id == "self"
        }
        for statement in node.body:
            if isinstance(statement, (ast.Assign, ast.AnnAssign)) and statement.value:
                items = self._eval(statement.value, scope)
                targets = getattr(statement, "targets", None) or [statement.target]
                for target in targets:
                    if not isinstance(target, ast.Name):
                        continue
                    held = set(items)
                    value = self._made(scope.module, statement.value)
                    own = key in self._keys and target.id not in rebound
                    if own and not values.immutable(value):
                        held.add(Item(key, value))
                    self._bind(("attribute", target.id), held)
            else:
                self._statement(statement, scope)

    def _decorate(self, node: ast.AST, scope) -> None:
        function = Item(None, values.CALLABLE, function=node)
        for decorator in node.decorator_list:
            call = decorator.func if isinstance(decorator, ast.Call) else decorator
            name = _name(call)
            if name in ("property", "cached_property"):
                self._bind(("attribute", node.name), self._result(node))
                continue
            kind, outside = self._meaning(call, scope)
            if kind == "outside" and outside in _KEEPS_FUNCTION:
                continue
            held = self._eval(decorator, scope)
            ours = [item.function for item in held if item.function is not None]
            self._at = scope, decorator
            for inner in ours:
                self._enter(inner, [(None, {function})], scope, False)
            if not ours:
                self._pass({function}, ast.unparse(call), scope, decorator)

    # Assignments.

    def _assign(self, target, value, items, scope) -> None:
        if (
            isinstance(target, (ast.Tuple, ast.List))
            and isinstance(value, (ast.Tuple, ast.List))
            and len(value.elts) == len(target.elts)
            and not any(isinstance(e, ast.Starred) for e in value.elts)
        ):
            for name, part in zip(target.elts, value.elts, strict=True):
                self._assign(name, part, self._eval(part, scope), scope)
            return
        place = self._place(target, scope)
        if place is not None:
            self._kinds.setdefault(place, set()).add(self._kind(value, scope))
        if isinstance(target, ast.Name):
            self._bind(("definition", id(target)), items)
        self._store(target, items, scope)

    def _kind(self, value: ast.expr, scope) -> str:
        if isinstance(value, ast.Call):
            if self._meaning(value.func, scope)[0] == "class":
                return "instance"
        return "container" if self._container(value) else "other"

    def _container(self, value: ast.expr) -> bool:
        """Whether the expression makes a built-in container or string."""
        displays = (ast.List, ast.Dict, ast.Set, ast.Tuple, ast.JoinedStr)
        if isinstance(value, (*displays, *_COMPREHENSIONS[:3])):
            return True
        if isinstance(value, ast.Constant):
            return True
        if isinstance(value, ast.BinOp):
            return self._container(value.left) or self._container(value.right)
        return isinstance(value, ast.Call) and _name(value.func) in (
            "list dict set tuple deque defaultdict OrderedDict Counter sorted".split()
        )

    def _place(self, node: ast.expr, scope) -> tuple | None:
        if isinstance(node, ast.Name):
            place, _ = self._lookup(node.id, scope)
            return place
        if isinstance(node, ast.Attribute):
            return "attribute", node.attr
        return None

    def _name(self, name: str, node: ast.AST, items, scope) -> None:
        place, binding = self._lookup(name, scope)
        if place is None:
            return
        if place[0] == "global":
            if scope.node is not None or self._loading:
                file = scope.module.file
                for key in {(file, name), self._source(file, name)}:
                    if key in self._keys:
                        self._change(key, scope, node)
        self._bind(place, items)

    def _store(self, target: ast.expr, items: set[Item], scope) -> None:
        if isinstance(target, ast.Name):
            self._name(target.id, target, items, scope)
        elif isinstance(target, (ast.Tuple, ast.List)):
            pairs = set()
            if len(target.elts) == 2:
                pairs = {i for i in items if i.pair and i.fresh == 1}
            parts = _part(items - pairs, iterated=True)
            paired = {i._replace(fresh=0, pair=False) for i in pairs}
            for at, element in enumerate(target.elts):
                held = parts | paired if at == 1 else parts
                if isinstance(element, ast.Starred):
                    self._store(element.value, _wrap(held), scope)
                else:
                    self._store(element, held, scope)
        elif isinstance(target, ast.Attribute):
            self._store_attribute(target, items, scope)
        elif isinstance(target, ast.Subscript):
            self._eval(target.slice, scope)
            self._on_definition(target.value, scope, target)
            self._mutate(self._eval(target.value, scope), scope, target)
            if items:
                self._absorb(target.value, _wrap(items), scope, target)

    def _on_definition(self, node: ast.expr, scope, at: ast.AST) -> None:
        """A write into what a function or class that a target reads holds."""
        while isinstance(node, (ast.Attribute, ast.Subscript)):
            node = node.value
            kind, found = self._meaning(node, scope)
            if kind in ("class", "function"):
                file, name = found
                key = file, getattr(name, "name", name)
                if key in self._keys:
                    self._change(key, scope, at)

    def _store_attribute(self, target: ast.Attribute, items, scope) -> None:
        kind, found = self._meaning(target.value, scope)
        if kind == "source":
            key = self._source(found, target.attr)
            if key in self._keys:
                self._change(key, scope, target)
            self._bind(("global", *key), items)
            return
        if kind in ("class", "function"):
            file, name = found
            key = file, getattr(name, "name", name)
            if key in self._keys:
                self._change(key, scope, target)
        else:
            self._on_definition(target.value, scope, target)
            self._mutate(self._eval(target.value, scope), scope, target)
        self._bind(("attribute", target.attr), items)
        how = f"is kept in .{target.attr}"
        self._leave(items, how, scope.module.file, target.lineno)

    def _root(self, container: ast.expr) -> ast.Name | None:
        """The name a container is a part of: `out` of `out[k]`,
        `out.setdefault(k, [])` and `out.get(k)`.
        """
        while not isinstance(container, ast.Name):
            if isinstance(container, (ast.Subscript, ast.Attribute)):
                container = container.value
            elif isinstance(container, ast.BoolOp):
                container = container.values[0]
            elif (got := _got_from(container)) is not None:
                container = got
            else:
                return None
        return container

    def _is_container(self, name: ast.Name | None, scope) -> bool:
        """Whether the name was given only containers that the original makes."""
        place = self._place(name, scope) if name is not None else None
        return place is not None and self._kinds.get(place) == {"container"}

    def _absorb(self, container: ast.expr, items, scope, node: ast.AST) -> None:
        """A container that now holds the items."""
        if not self._loading:
            if isinstance(container, ast.BoolOp):
                self._absorb(container.values[0], items, scope, node)
                return
            got = _got_from(container)
            if got is not None and self._is_container(self._root(got), scope):
                self._absorb(got, _wrap(items), scope, node)
                return
        if isinstance(container, ast.Subscript):
            self._absorb(container.value, _wrap(items), scope, node)
            return
        place = self._place(container, scope)
        if place is None:
            self._pass(items, ast.unparse(container), scope, node)
            return
        self._bind(place, items)
        if place[0] == "local":
            self._bind(("added", *place), items)
        else:
            how = f"is kept in {ast.unparse(container)}"
            self._leave(items, how, scope.module.file, node.lineno)

    def _augment(self, node: ast.AugAssign, scope) -> None:
        items = self._eval(node.value, scope)
        target = node.target
        if isinstance(target, ast.Name):
            held = self._eval(target, scope)
            # A number adds nothing in place to a list or set, so a value that
            # may be a number or a container is a number here.
            number = isinstance(node.value, ast.Constant) and not isinstance(
                node.op, ast.Mult
            )
            if number and type(node.value.value) in (int, float):
                held = {i for i in held if i.value.family != "mixed"}
            self._mutate(held, scope, node)
            added = _wrap(_each(items))
            self._name(target.id, node, added, scope)
            place = self._place(target, scope)
            if place is not None and place[0] == "local":
                self._bind(("added", *place), added)
            return
        self._mutate(self._load(target, scope), scope, node)
        self._store(target, _wrap(_each(items)), scope)

    # Expressions.

    def _load(self, node: ast.expr, scope) -> set[Item]:
        """What an attribute or item that is also a target holds."""
        if isinstance(node, ast.Attribute):
            return self._attribute(node, scope)
        if isinstance(node, ast.Subscript):
            return _part(self._eval(node.value, scope))
        return set()

    def _eval(self, node: ast.expr | None, scope) -> set[Item]:
        if node is None or isinstance(node, ast.Constant):
            return set()
        if isinstance(node, ast.Name):
            place, binding = self._lookup(node.id, scope)
            if place and place[0] == "local":
                return self._local(node, place, scope)
            if binding is None:
                return self._global(scope.module.file, node.id, scope)
            if binding is not None and binding.kind in ("sibling", "module", "class"):
                return set()
            if binding is not None and binding.kind == "member":
                return self._global(*binding.detail, scope)
            return self._global(scope.module.file, node.id, scope)
        if isinstance(node, ast.Attribute):
            return self._attribute(node, scope)
        if isinstance(node, ast.Subscript):
            return self._subscript(node, scope)
        if isinstance(node, ast.Call):
            return self._call(node, scope)
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            found = set()
            for element in node.elts:
                if isinstance(element, ast.Starred):
                    found |= _wrap(_each(self._eval(element.value, scope)))
                else:
                    found |= _wrap(self._eval(element, scope))
            return found
        if isinstance(node, ast.Dict):
            found = set()
            for key, item in zip(node.keys, node.values, strict=True):
                if key is None:
                    found |= _wrap(_part(self._eval(item, scope)))
                else:
                    found |= _wrap(self._eval(key, scope) | self._eval(item, scope))
            return found
        if isinstance(node, _COMPREHENSIONS):
            return self._comprehension(node, scope)
        if isinstance(node, ast.Lambda):
            self._mention(node, scope)
            return {Item(None, values.CALLABLE, function=node)}
        if isinstance(node, ast.BoolOp):
            return set().union(*(self._eval(v, scope) for v in node.values))
        if isinstance(node, ast.IfExp):
            self._eval(node.test, scope)
            return self._eval(node.body, scope) | self._eval(node.orelse, scope)
        if isinstance(node, ast.NamedExpr):
            items = self._eval(node.value, scope)
            self._store(node.target, items, scope)
            return items
        if isinstance(node, ast.BinOp):
            left = self._eval(node.left, scope)
            right = self._eval(node.right, scope)
            both = left | right
            return _wrap(_each(both)) | _wrap(_part(both))
        if isinstance(node, (ast.Await, ast.Starred)):
            return self._eval(node.value, scope)
        if isinstance(node, (ast.Yield, ast.YieldFrom)):
            items = self._eval(node.value, scope)
            if isinstance(node, ast.YieldFrom):
                items = _each(items)
            if scope.node is not None:
                self._return(items, scope.node, scope, node)
            return set()
        for child in ast.iter_child_nodes(node):
            if isinstance(child, ast.expr):
                self._eval(child, scope)
        return set()

    def _inside(self, node: ast.expr, scope: "_Scope") -> "_Scope":
        """The scope of a comprehension, which holds the names it loops with."""
        names = {
            found.id: _Own("local")
            for generator in node.generators
            for found in ast.walk(generator.target)
            if isinstance(found, ast.Name) and isinstance(found.ctx, ast.Store)
        }
        return _Scope(scope.module, node, (names, set()), scope, scope.counts)

    def _comprehension(self, node: ast.expr, scope) -> set[Item]:
        # The names of a comprehension are its own. During the import they stay
        # one with those around it, as the filled values were judged.
        outer = scope
        if not self._loading:
            scope = self._inside(node, outer)
        for at, generator in enumerate(node.generators):
            items = _each(self._eval(generator.iter, scope if at else outer))
            self._store(generator.target, items, scope)
            for test in generator.ifs:
                self._eval(test, scope)
        if isinstance(node, ast.DictComp):
            return _wrap(self._eval(node.key, scope) | self._eval(node.value, scope))
        return _wrap(self._eval(node.elt, scope))

    def _local(self, node: ast.Name, place: tuple, scope) -> set[Item]:
        """What a local name holds where it is used."""
        function = scope.node
        if not self._loading and isinstance(function, _FUNCTIONS):
            if place[1] == id(function):
                target = self._reaching.definition(node, function)
                if target is not None:
                    added = self._get(("added", *place))
                    return self._get(("definition", id(target))) | added
        return set(self._get(place))

    def _attribute(self, node: ast.Attribute, scope) -> set[Item]:
        kind, found = self._meaning(node, scope)
        if kind == "function":
            return self._global(*found, scope)
        if kind is not None:
            return set()
        kind, found = self._meaning(node.value, scope)
        if kind == "source":
            return self._global(found, node.attr, scope)
        attribute = set(self._get(("attribute", node.attr)))
        for method in self._methods.get(node.attr, []):
            self._mention(method, scope)
            if kind == "class" or not self._is_called(node):
                attribute.add(Item(None, values.CALLABLE, function=method))
        if kind == "outside":
            return set()
        if kind in ("class", "function"):
            return attribute
        base = self._eval(node.value, scope)
        for item in base:
            if not _shared(item):
                continue
            if item.value.family == "unknown":
                attribute |= _part({item})
            elif node.attr not in _readers(item.value.family):
                if not self._is_called(node):
                    how = f"hands out .{node.attr}, which may change it"
                    self._change(item.key, scope, node, how)
        return attribute

    def _is_called(self, node: ast.expr) -> bool:
        parent = node.parent
        return isinstance(parent, ast.Call) and parent.func is node

    def _subscript(self, node: ast.Subscript, scope) -> set[Item]:
        self._eval(node.slice, scope)
        base = self._eval(node.value, scope)
        for item in base:
            if _shared(item) and item.value.family in ("defaultdict", "unknown"):
                how = "is indexed, which may insert a default"
                self._change(item.key, scope, node, how)
        found = set()
        for method in self._methods.get("__getitem__", []):
            found |= self._result(method)
        if isinstance(node.slice, ast.Slice):
            return found | _wrap(_part(base))
        constant = isinstance(node.slice, ast.Constant)
        return found | _part(base, key=node.slice.value if constant else _ANY)

    # Calls.

    def _call(self, node: ast.Call, scope) -> set[Item]:
        positional = []
        for argument in node.args:
            if isinstance(argument, ast.Starred):
                starred = _each(self._eval(argument.value, scope))
                positional.append(("*", starred))
            else:
                positional.append((None, self._eval(argument, scope)))
        keywords = []
        for keyword in node.keywords:
            items = self._eval(keyword.value, scope)
            if keyword.arg is None:
                items = _part(items)
            keywords.append((keyword.arg or "**", items))
        arguments = [*positional, *keywords]
        # The calls inside the arguments have been followed by now.
        self._at = scope, node
        if self._speaks is not None and self._speaks(scope.module, node):
            return set()
        kind, found = self._meaning(node.func, scope)
        if kind == "outside":
            return self._library(found, node, arguments, scope)
        if kind == "function":
            result = set()
            for item in self._global(*found, scope):
                if item.function is not None:
                    result |= self._enter(item.function, arguments, scope, False)
                else:
                    self._pass_all(arguments, ast.unparse(node.func), scope, node)
            return result
        if kind == "class":
            return self._construct(found, node, arguments, scope)
        if not self._loading and (got := _getattr_of(node.func)) is not None:
            receiver, attribute = got
            if isinstance(attribute, ast.Constant):
                access = ast.Attribute(receiver, str(attribute.value), ast.Load())
                access.parent, access.lineno = node, node.lineno
                return self._method(node, access, arguments, scope)
            for item in self._eval(receiver, scope):
                if _shared(item):
                    place = item.key, scope.module.file, node.lineno
                    self.passes[place] = "is called through getattr"
        if isinstance(node.func, ast.Attribute):
            if self._meaning(node.func.value, scope)[0] != "source":
                return self._method(node, node.func, arguments, scope)
        # A value that is called: the functions it may hold, and whatever else.
        result = set()
        for item in self._eval(node.func, scope):
            if item.function is not None:
                result |= self._enter(item.function, arguments, scope, False)
            else:
                if item.value.family != "callable":
                    self._mutate({item}, scope, node, "is called, which may change it")
        self._pass_all(arguments, ast.unparse(node.func), scope, node)
        return result

    def _pass_all(self, arguments, to: str, scope, node: ast.AST) -> None:
        for _, items in arguments:
            self._pass(items, to, scope, node)

    def _enter(self, function, arguments, scope, bound: bool) -> set[Item]:
        """A call of a function of the original; `bound` skips `self`."""
        self._count(function, scope)
        if self._loading and arguments:
            caller, call = self._at
            self.callers.setdefault(id(function), {})[id(call)] = (caller.module, call)
        signature = function.args
        ordered = [*signature.posonlyargs, *signature.args][1 if bound else 0 :]
        named = {a.arg for a in [*signature.args, *signature.kwonlyargs]}
        at = 0
        for name, items in arguments:
            if name is None:
                if at < len(ordered):
                    place = ordered[at].arg
                    self._bind(("local", id(function), place), items)
                elif signature.vararg:
                    place = signature.vararg.arg
                    self._bind(("local", id(function), place), _wrap(items))
                at += 1
            elif name in ("*", "**"):
                rest = ordered[at:] if name == "*" else [*ordered, *signature.kwonlyargs]
                for argument in rest:
                    self._bind(("local", id(function), argument.arg), items)
                for extra in (signature.vararg, signature.kwarg):
                    if extra:
                        self._bind(("local", id(function), extra.arg), _wrap(items))
            elif name in named:
                self._bind(("local", id(function), name), items)
            elif signature.kwarg:
                place = signature.kwarg.arg
                self._bind(("local", id(function), place), _wrap(items))
        return set(self._result(function))

    def _construct(self, found, node: ast.Call, arguments, scope) -> set[Item]:
        file, definition = found
        made = [
            statement
            for statement in definition.body
            if isinstance(statement, _FUNCTIONS)
            and statement.name in ("__init__", "__new__")
        ]
        result = set()
        for _, items in arguments:
            result |= _wrap(items)
        for method in made:
            self._enter(method, arguments, scope, True)
        if made:
            return result
        fields = [
            statement.target.id
            for statement in definition.body
            if isinstance(statement, ast.AnnAssign)
            and isinstance(statement.target, ast.Name)
        ]
        recorded = any(
            _name(d) == "dataclass" for d in definition.decorator_list
        ) or any(_name(base) == "NamedTuple" for base in definition.bases)
        if not recorded:
            self._pass_all(arguments, definition.name, scope, node)
            return result
        for at, (name, items) in enumerate(arguments):
            if name is None and at < len(fields):
                name = fields[at]
            if name and name not in ("*", "**"):
                self._bind(("attribute", name), items)
                how = f"is kept in .{name}"
                self._leave(items, how, scope.module.file, node.lineno)
        return result

    def _method(self, node: ast.Call, function, arguments, scope) -> set[Item]:
        name = function.attr
        receiver = function.value
        given = set().union(set(), *(items for _, items in arguments))
        kind = self._meaning(receiver, scope)[0]
        base = self._eval(receiver, scope)
        data = {item for item in base if item.key is not None}
        for keyword in node.keywords:
            if keyword.arg == "key":
                self._callback(keyword.value, [_each(base)] * 2, scope, node)
        methods = self._methods.get(name, [])
        result = set()
        # A method of this name of a class of the original may be the one called.
        for method in methods:
            decorators = [_name(d) for d in method.decorator_list]
            unbound = kind == "class" and "classmethod" not in decorators
            bound = not (unbound or "staticmethod" in decorators)
            result |= self._enter(method, arguments, scope, bound)
        for item in self._get(("attribute", name)):
            if item.function is not None:
                result |= self._enter(item.function, arguments, scope, False)
        own = isinstance(receiver, ast.Name) and receiver.id in ("self", "cls")
        if methods and own:
            return result
        shared = {item for item in data if _shared(item)}
        for item in shared:
            if name in values._MUTATORS:
                self._change(item.key, scope, node)
                result |= _part({item})
            elif name in _readers(item.value.family):
                result |= self._read_method({item}, name)
            else:
                how = f"is called through .{name}(), which may change it"
                self._change(item.key, scope, node, how)
                result |= _part({item})
        if shared:
            if name == "get":
                for _, items in arguments[1:]:
                    result |= items
            return result
        if data:
            if name in _ADDS or name in _MERGES:
                self._grow(receiver, name, arguments, scope, node)
                return result | _part(data)
            return result | self._read_method(data, name)
        if not given:
            return result
        place = self._place(receiver, scope)
        kinds = self._kinds.get(place, set()) if place else set()
        if methods and (kind == "class" or kinds == {"instance"}):
            return result
        adds = name in _ADDS or name in _MERGES
        # Also a part of a local container, as the groups of `out[k].append(row)`.
        part = (
            not self._loading
            and not isinstance(receiver, (ast.Name, ast.Attribute))
            and self._is_container(self._root(receiver), scope)
        )
        container = kinds == {"container"} or part
        # What is added to a name stays in it, also when what the name holds is
        # not known.
        if adds and not container and not self._loading:
            if isinstance(receiver, ast.Name):
                self._grow(receiver, name, arguments, scope, node)
        if adds and container:
            self._grow(receiver, name, arguments, scope, node)
        elif name in _COMBINING:
            result |= _wrap(_each(given))
        elif name not in _READING_METHODS:
            self._pass_all(arguments, ast.unparse(function), scope, node)
        return result

    def _callback(self, callback: ast.expr, items: list, scope, node) -> set[Item]:
        """What a function that code outside the original calls gives back."""
        functions = self._eval(callback, scope)
        result = set()
        for item in functions:
            if item.function is not None:
                called = [(None, value) for value in items]
                result |= self._enter(item.function, called, scope, False)
        kind, outside = self._meaning(callback, scope)
        if not self._loading and kind == "outside" and _written(outside) == 0:
            how = f"is passed to {outside}, which may change it"
            self._mutate(items[0] if items else set(), scope, node, how)
            return set().union(set(), *items)
        harmless = isinstance(callback, ast.Constant) or (
            isinstance(callback, ast.Attribute) and kind is None
        )
        if kind == "outside":
            harmless = outside in _READS | _LISTS | _MAPPINGS | _PICKS
            result |= set().union(set(), *items)
        if not harmless and not any(item.function for item in functions):
            to = ast.unparse(callback)
            for given in items:
                self._pass(given, to, scope, node)
        return result

    def _grow(self, receiver, name: str, arguments, scope, node: ast.AST) -> None:
        for at, (_, items) in enumerate(arguments):
            if name in _MERGES:
                added = _wrap(_each(items)) | _wrap(_part(items))
            elif name in ("insert", "setdefault") and at == 0:
                continue
            else:
                added = _wrap(items)
            if added:
                self._absorb(receiver, added, scope, node)

    def _read_method(self, items: set[Item], name: str) -> set[Item]:
        if name in ("get", "pop", "popleft"):
            return _part(items)
        if name in ("values", "copy"):
            return _wrap(_part(items))
        if name == "items":
            found = _wrap(_wrap(_part(items)))
            return {i._replace(pair=True) if i.fresh == 2 else i for i in found}
        if name == "most_common":
            return _wrap(_wrap(_part(items)))
        if name in _COMBINING:
            return _wrap(_each(items))
        return set()

    def _library(self, name: str, node: ast.Call, arguments, scope) -> set[Item]:
        """A call of a function outside the original."""
        given = [items for _, items in arguments]
        first = given[0] if given else set()
        every = set().union(set(), *given)
        keywords = dict(a for a in arguments if a[0] is not None)

        for keyword in node.keywords:
            if keyword.arg == "key":
                self._callback(keyword.value, [_each(first)] * 2, scope, node)
            elif keyword.arg == "default" and name.startswith("json."):
                parts = first | _part(first) | _part(_part(first))
                self._callback(keyword.value, [parts], scope, node)
        if name in ("map", "filter", "functools.reduce", "itertools.starmap"):
            if not node.args:
                return set()
            callback = node.args[0]
            elements = [_each(items) for items in given[1:]]
            if name == "functools.reduce":
                items = elements[0] if elements else set()
                # With a start the accumulator is that value and what the
                # callback returns; during the import it stays also an item.
                if not self._loading and len(node.args) > 2:
                    self._accumulates(callback, node.args[2], scope)
                seeds = set().union(set(), *given[2:])
                if self._loading or len(given) < 3:
                    seeds |= items
                result = self._callback(callback, [seeds, items], scope, node)
                again = [seeds | result, items]
                return seeds | result | self._callback(callback, again, scope, node)
            if name == "itertools.starmap":
                elements = [_part(elements[0])] * 2 if elements else []
            result = self._callback(callback, elements, scope, node)
            if name == "filter":
                return _wrap(elements[0] if elements else set())
            return _wrap(result)
        if not self._loading:
            at = _written(name)
            if at is not None and len(node.args) > at:
                return self._write_argument(name, at, node, given, scope)
            if name == "functools.partial" and any(i.function for i in first):
                return self._partial(arguments, scope)
        if name in ("setattr", "delattr"):
            return self._set_attribute(node, given, scope)
        if name == "getattr" and len(node.args) > 1:
            attribute = node.args[1]
            found = set().union(set(), *given[2:])
            if isinstance(attribute, ast.Constant):
                kind, source = self._meaning(node.args[0], scope)
                if kind == "source":
                    return found | self._global(source, str(attribute.value), scope)
                found |= self._get(("attribute", str(attribute.value)))
            return found | _part(first)
        if name in _PICKS:
            if len(node.args) > 1 and name in ("min", "max"):
                return every
            return _each(first) | set().union(set(), *given[1:])
        if name in _LISTS:
            found = set().union(set(), *(_each(items) for items in given))
            return _wrap(found)
        if name in ("enumerate", "zip"):
            found = set().union(set(), *(_each(items) for items in given))
            return _wrap(_wrap(found))
        if name == "sum":
            return _wrap(_each(_each(first)))
        if name in _MAPPINGS:
            found = _wrap(_part(first)) | _wrap(_each(_each(first)))
            for items in keywords.values():
                found |= _wrap(items)
            return found
        if name == "copy.copy":
            return _wrap(_part(first))
        if name.startswith(("itertools.", "statistics.")):
            found = set().union(set(), *(_each(items) for items in given))
            return found | _wrap(found) | _wrap(_wrap(_each(found)))
        if name in _READS or name.startswith(_READING_MODULES):
            return set()
        self._pass_all(arguments, name, scope, node)
        return every

    def _write_argument(
        self, name: str, at: int, node: ast.Call, given: list, scope
    ) -> set[Item]:
        """A call of a function that writes an argument and keeps the later ones."""
        how = f"is passed to {name}, which may change it"
        self._mutate(given[at], scope, node, how)
        added = set().union(set(), *given[at + 1 :])
        if added:
            kept = _wrap(added) | _wrap(_each(added))
            self._absorb(node.args[at], kept, scope, node)
        return set().union(set(), *given)

    def _partial(self, arguments, scope) -> set[Item]:
        """`functools.partial` of a function of the original gives it arguments."""
        functions = {item for item in arguments[0][1] if item.function is not None}
        for item in functions:
            self._enter(item.function, arguments[1:], scope, False)
        return functions

    def _accumulates(self, callback: ast.expr, start: ast.expr, scope) -> None:
        """The first parameter of a reducer is what the reduction starts with."""
        for item in self._eval(callback, scope):
            if item.function is None:
                continue
            signature = item.function.args
            ordered = [*signature.posonlyargs, *signature.args]
            if ordered:
                place = "local", id(item.function), ordered[0].arg
                self._kinds.setdefault(place, set()).add(self._kind(start, scope))

    def _set_attribute(self, node: ast.Call, given: list, scope) -> set[Item]:
        if not node.args:
            return set()
        attribute = node.args[1] if len(node.args) > 1 else None
        constant = str(attribute.value) if isinstance(attribute, ast.Constant) else None
        kind, source = self._meaning(node.args[0], scope)
        if kind == "source":
            for file, name in self._keys:
                if file == source and constant in (None, name):
                    self._change((file, name), scope, node)
            return set()
        if self._loading:
            self._set_on_class(node, constant, scope)
        self._mutate(given[0], scope, node)
        if constant and len(given) > 2:
            self._bind(("attribute", constant), given[2])
        return set()


    def _set_on_class(self, node: ast.Call, attribute: str | None, scope) -> None:
        """A class holds state as an object of a module does: setting one of its
        attributes during the import changes it.
        """
        for file, definition in self._classes_named(node.args[0], scope):
            key = file, definition.name
            if key in self._keys:
                self._change(key, scope, node)
                if attribute is not None:
                    self.named[key, id(node)] = attribute, id(definition)

    def _classes_named(self, node: ast.expr, scope) -> list[tuple]:
        """The classes of the original an expression may name, each with its file:
        by name or another name for it, as `cls` or `type(self)`, or as what a
        caller gives the parameter that it is.
        """
        kind, found = self._meaning(node, scope)
        if kind == "class":
            return [found]
        function = scope.node
        if isinstance(node, ast.Call) and _name(node) == "type" and node.args:
            return self._class_of(function)
        if isinstance(node, ast.Attribute) and node.attr == "__class__":
            return self._class_of(function)
        if not isinstance(node, ast.Name):
            return []
        place, binding = self._lookup(node.id, scope)
        if place and place[0] == "local" and isinstance(function, _FUNCTIONS):
            return self._given_classes(node.id, function, scope)
        if binding is None or binding.kind != "variable":
            return []
        module = _Scope(scope.module, None, None, None, scope.counts)
        return [
            found
            for value in scope.module.values.get(node.id, [])
            if isinstance(value, ast.Name) and value.id != node.id
            for found in self._classes_named(value, module)
        ]

    def _class_of(self, function: ast.AST | None) -> list[tuple]:
        """The class a method is written in."""
        owner = getattr(function, "parent", None)
        if not isinstance(owner, ast.ClassDef):
            return []
        module = self._functions[id(function)][0]
        return [(module.file, owner)]

    def _given_classes(self, name: str, function: ast.AST, scope) -> list[tuple]:
        ordered = [a.arg for a in [*function.args.posonlyargs, *function.args.args]]
        decorators = [_name(d) for d in function.decorator_list]
        if "classmethod" in decorators and ordered[:1] == [name]:
            return self._class_of(function)
        found = []
        for caller, call in self.callers.get(id(function), {}).values():
            given = [keyword.value for keyword in call.keywords if keyword.arg == name]
            at = ordered.index(name) if name in ordered else len(call.args)
            given += call.args[at : at + 1]
            module = _Scope(caller, None, None, None, scope.counts)
            for argument in given:
                kind, meant = self._meaning(argument, module)
                if kind == "class":
                    found.append(meant)
        return found


class _Own(NamedTuple):
    """The binding of a name that a comprehension loops with."""

    kind: str


class _Scope(NamedTuple):
    """Where code stands: its module, its function and whether it counts."""

    module: object
    node: ast.AST | None
    names: tuple | None
    outer: "_Scope | None"
    counts: bool


def _got_from(node: ast.expr) -> ast.expr | None:
    """`X` of the calls `X.get(key)` and `X.setdefault(key, value)`."""
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
        if node.func.attr in ("get", "setdefault"):
            return node.func.value
    return None


def _getattr_of(node: ast.expr) -> tuple[ast.expr, ast.expr] | None:
    """The object and the name of a call `getattr(object, name)`."""
    if isinstance(node, ast.Call) and len(node.args) == 2:
        if isinstance(node.func, ast.Name) and node.func.id == "getattr":
            return node.args[0], node.args[1]
    return None


def _name(node: ast.expr) -> str:
    """The last name of a callee or decorator."""
    if isinstance(node, ast.Call):
        node = node.func
    if isinstance(node, ast.Attribute):
        return node.attr
    return node.id if isinstance(node, ast.Name) else ""
