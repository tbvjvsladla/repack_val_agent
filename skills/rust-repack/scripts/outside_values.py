"""The modules of the original for outside_view.py: which are its own, and what they hold."""

import contextlib
import enum
import functools
import inspect
import itertools
import os
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from types import FrameType, MethodType, ModuleType

MISSING = object()
SCALARS = (str, bytes, int, float, complex, type(None))
INSTALLED = frozenset(("site-packages", "dist-packages", "node_modules", "__pycache__"))


class Repo:
    """The repository of the original, without the crate, installed packages and this tool."""

    def __init__(self, root: Path, crate: Path) -> None:
        self.root, self.crate = root.resolve(), crate.resolve()

    def owns(self, file: str | Path | None) -> bool:
        if not file:
            return False
        path = Path(os.path.realpath(file))
        return (
            path.is_relative_to(self.root)
            and not path.is_relative_to(self.crate)
            and path.parent != Path(__file__).resolve().parent
            and not INSTALLED.intersection(path.relative_to(self.root).parts)
        )

    def modules(self) -> dict[Path, ModuleType]:
        """The modules of the repository that are loaded now, by file."""
        files = [(getattr(module, "__file__", None), module) for module in [*sys.modules.values()]]
        return {Path(os.path.realpath(file)): module for file, module in files if self.owns(file)}

    def names(self) -> set[str]:
        """The names of the modules of the repository that are loaded now."""
        return {module.__name__ for module in self.modules().values()}

    def home(self, item: object) -> ModuleType | None:
        """The module that defines a function or class, when it is one of the repository."""
        module = sys.modules.get(getattr(item, "__module__", None) or "")
        return module if self.owns(getattr(module, "__file__", None)) else None

    def state(self) -> dict[str, list[object]]:
        """What each value of the loaded modules holds now, by `module.name`."""
        return {
            f"{module.__name__}.{name}": self.freeze(value)
            for module in self.modules().values()
            for name, value in [*vars(module).items()]
            if not name.startswith("__") and not inspect.ismodule(value)
        }

    def freeze(self, value: object) -> list[object]:
        """A description of `value` that compares unequal once anything in it has changed."""
        return [token for _, token in self.explore(value)]

    def explore(
        self, value: object, *, closures: bool = False
    ) -> Iterator[tuple[object, object]]:
        """Yield all that `value` holds, each with its part of the description.

        With `closures` also what its functions captured, which no user of a value can change.
        """
        seen: dict[int, tuple[int, object]] = {}
        todo = [value]
        while todo:
            item = todo.pop()
            if isinstance(item, SCALARS):
                yield item, (type(item).__name__, repr(item))
            elif id(item) in seen:
                yield item, seen[id(item)][0]
            else:
                seen[id(item)] = len(seen), item  # an id is free for reuse once its item is gone
                parts = self._parts(item)
                if closures and inspect.isfunction(item):
                    parts = [*parts, *captured(item)]
                yield item, (type(item).__name__, len(parts))
                todo.extend(reversed(parts))

    def _parts(self, item: object) -> list[object]:
        """What can change in `item` for its users, without caches that only it can see."""
        if isinstance(item, dict):
            return [*itertools.chain.from_iterable(item.items())]
        if isinstance(item, list | tuple | set | frozenset):
            return [*item]
        if isinstance(item, staticmethod | classmethod | MethodType):
            return [item.__func__, getattr(item, "__self__", None)]
        if inspect.isgenerator(item):
            frame = item.gi_frame
            return [frame.f_lasti, frame.f_locals, item.gi_yieldfrom] if frame else ["finished"]
        if isinstance(item, type):
            # A Flag class caches the combinations that were asked for.
            if isinstance(item, enum.EnumMeta) or self.home(item) is None:
                return []
            return [part for pair in vars(item).items() if pair[0][:2] != "__" for part in pair]
        if inspect.isroutine(item) or hasattr(item, "__wrapped__"):
            names = ("__dict__", "__defaults__", "__kwdefaults__")
            return [getattr(item, name, None) for name in names]
        return [] if is_installed(item) else take_apart(item)


def captured(function: Callable) -> list[object]:
    """What the closure of `function` holds."""
    held = []
    for cell in function.__closure__ or ():
        with contextlib.suppress(ValueError):  # a name that has no value yet
            held.append(cell.cell_contents)
    return held


def is_installed(item: object) -> bool:
    """Whether an installed package made `item`. It may keep caches of its own in there."""
    maker = getattr(sys.modules.get(type(item).__module__), "__file__", None) or ""
    return not INSTALLED.isdisjoint(Path(maker).parts)


def take_apart(item: object) -> list[object]:
    """The parts of an object as `copy` and `pickle` see them, without its cached properties."""
    try:
        reduced = item.__reduce_ex__(2)
    except Exception:  # noqa: BLE001 - this may run the code of any class
        return [repr(item)]
    if isinstance(reduced, str):
        return [reduced]
    make, args, state, *more = (*reduced, None)[:5]
    if isinstance(state, dict):
        held = [(key, inspect.getattr_static(type(item), key, None)) for key in state]
        cached = functools.cached_property
        # An object without attributes has no state at all.
        state = {key: state[key] for key, kind in held if not isinstance(kind, cached)} or None
    return [make, args, state, *(part for each in more for part in each or ())]


def stored_at_load(
    repo: Repo, load: Callable[[], object], source: Path, names: list[str]
) -> dict[str, list[str]]:
    """Load the module `source` and say where each function of `names` is stored by then.

    `enable` rebinds the names in a block at the end of the module. Whatever holds a function when
    the code of the module ends keeps the original; an import that runs later gets the port.
    """
    found: dict[str, list[str]] = {name: [] for name in names}

    def look(frame: FrameType, event: str, _: object) -> None:
        if event != "return" or frame.f_code.co_name != "<module>":
            return
        if os.path.realpath(frame.f_code.co_filename) != str(source):
            return
        sys.setprofile(None)
        own = frame.f_globals
        ours = {id(inspect.unwrap(own[name])): name for name in names if name in own}
        ours |= {id(own[name]): name for name in names if name in own}
        for module in repo.modules().values():
            for key, value in [*vars(module).items()]:
                if key.startswith("__") or (vars(module) is own and key in found):
                    continue
                inside = repo.explore(value, closures=True)
                held = {ours[id(item)] for item, _ in inside if id(item) in ours}
                for name in held:
                    found[name].append(f"{module.__name__}.{key}")

    sys.setprofile(look)
    try:
        load()
    finally:
        sys.setprofile(None)
    return found
