"""The module values that a function reads, for the notice of outside_view.py."""

import dis
import gc
import inspect
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from types import CodeType, FunctionType, ModuleType

from outside_values import SCALARS, Repo, is_installed

HIDE_NAMES = frozenset(("eval", "exec", "getattr", "globals", "import_module", "vars"))
NOT_OURS = "code from outside of the repository"


def module_values(repo: Repo, function: Callable) -> tuple[set[str], set[str]]:
    """What `function` and the repository's code that it reaches read, each as `name (file)`.

    A name in the code counts whatever it stands for there, and each module that holds the value is
    listed: rather too much than too little. Also returns what may read more without a name.
    """
    spaces = {str(path.relative_to(repo.root)): vars(mod) for path, mod in repo.modules().items()}
    read, unseen, seen = set(), {NOT_OURS}, {}
    todo: list[object] = [function]
    while todo:
        item = todo.pop()
        foreign = isinstance(item, type) and repo.home(item) is None
        if foreign or id(item) in seen or isinstance(item, (*SCALARS, ModuleType)):
            continue
        seen[id(item)] = item
        if not isinstance(item, FunctionType):
            todo += [] if is_installed(item) else gc.get_referents(item)
            continue
        todo += [item.__closure__, item.__defaults__, item.__kwdefaults__, item.__dict__]
        own = item.__globals__
        if repo.owns(own.get("__file__")):
            # A file can be loaded twice, under two names: this is the one that the function has.
            spaces[str(Path(own["__file__"]).resolve().relative_to(repo.root))] = own
            names, hidden = names_in(item)
            unseen = unseen - {NOT_OURS} | hidden
            for file, name, value in looked_up(names, own, spaces):
                todo.append(value)
                if isinstance(value, ModuleType):
                    ours = repo.owns(getattr(value, "__file__", None))
                    whole = ours and names.isdisjoint(vars(value))
                    unseen |= {f"the module `{name}`"} if whole else set()
                else:
                    read |= holders(file, name, value, spaces)
    return read, unseen


def names_in(function: FunctionType) -> tuple[set[str], set[str]]:
    """The names of what a function reads, and what in its code may read without a name."""
    names = {function.__qualname__.split(".")[0]}  # a method reads its class through `self`
    kept = gc.get_referents(*(function.__closure__ or ()), function.__defaults__)
    kept += (function.__kwdefaults__ or {}).values()
    objects = {id(item) for item in kept if not isinstance(item, SCALARS)}
    names.update(name for name, value in function.__globals__.items() if id(value) in objects)
    imported, codes = set(), [function.__code__]
    while codes:
        code = codes.pop()
        codes.extend(item for item in code.co_consts if isinstance(item, CodeType))
        names.update(name for name in code.co_names if name[:2] != "__")
        steps = dis.get_instructions(code)
        imported.update(step.argval for step in steps if step.opname == "IMPORT_NAME")
    loaded = {tail(module) for module in sys.modules} | {""}
    missing = {f"import {name}" for name in imported if tail(name) not in loaded}
    return names, {f"`{code}`" for code in missing | names & HIDE_NAMES}


def tail(dotted: str) -> str:
    return dotted.rpartition(".")[2]


def looked_up(names: set[str], own: dict, spaces: dict) -> Iterator[tuple[str, str, object]]:
    """Yield what the names stand for in the function's module and in those it may import."""
    modules = {id(vars(own[name])) for name in names if isinstance(own.get(name), ModuleType)}
    tails = {tail(name) for name in names}
    for file, space in spaces.items():
        if space is own or id(space) in modules or tails & {tail(space["__name__"]), ""}:
            for name in names & space.keys():
                value = space[name]
                yield file, name, value
                for key in names if isinstance(value, type) else ():
                    yield file, f"{name}.{key}", inspect.getattr_static(value, key, type)


def holders(file: str, name: str, value: object, spaces: dict) -> set[str]:
    """Each module that holds a value, by that name or, for an object of its own, by any."""
    if isinstance(value, type) or hasattr(type(value), "__get__") or hasattr(value, "__wrapped__"):
        return set()  # a class, or a function or another part of one
    plain = isinstance(value, (*SCALARS, tuple, frozenset))
    return {f"{name} ({file})"} | {
        f"{key} ({other})"
        for other, space in spaces.items()
        for key, held in [*space.items()]
        if held is value and (key == name or not plain)
    }
