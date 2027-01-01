"""Repeat recorded calls on an original and its port for outside_view.py, and compare the rest."""

import contextlib
import io
import itertools
import json
import operator
import os
import re
import stat
import sys
from collections.abc import Callable
from pathlib import Path
from types import FrameType, ModuleType

from outside_values import MISSING, Repo

NORMAL_CALLS = 40
CALLS_PER_ERROR = 8
# PyO3 names the argument that it cannot convert in a note; the code that `bridge` writes for a
# `str` names it at the start of the text.
BINDING_ARGUMENT = re.compile(r"argument '\w+': |while processing '\w+'$")
# Audit events that change files, each with the positions of the paths in its arguments.
WRITES = {"os.rename": (0, 1), "os.link": (1,), "os.symlink": (1,)}
WRITES |= dict.fromkeys(("open", "shutil.rmtree", "sqlite3.connect", "os.remove"), (0,))
WRITES |= dict.fromkeys(("os.rmdir", "os.mkdir", "os.truncate", "os.chmod", "os.utime"), (0,))
OPEN_TO_WRITE = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND
PROGRAMS = ("subprocess.", "os.system", "os.exec", "os.spawn", "os.posix_spawn", "os.fork")
NETWORK = ("socket.connect", "socket.bind", "socket.send", "socket.getaddrinfo", "socket.gethostby")


class Guard:
    """An audit hook that refuses writes outside `folder`, programs and the network."""

    def __init__(self, folder: Path) -> None:
        self.folder = folder  # a real path
        self.calling = False  # a module may start programs while it loads, as it did for `record`
        self.refused: list[str] = []

    def __call__(self, event: str, args: tuple) -> None:
        refused = ""
        if event in WRITES and not (event == "open" and not args[2] & OPEN_TO_WRITE):
            paths = [args[at] for at in WRITES[event] if not isinstance(args[at], int)]
            real = [os.path.realpath(os.fsdecode(path)) for path in paths if path != ":memory:"]
            outside = [path for path in real if not Path(path).is_relative_to(self.folder)]
            if outside and outside != [os.devnull]:
                refused = f"writes outside the current folder ({outside[0]})"
        elif self.calling and event.startswith(PROGRAMS + NETWORK):
            what = "starts a program" if event.startswith(PROGRAMS) else "uses the network"
            refused = f"{what} ({event})"
        if refused:
            self.refused.append(refused)
            message = f"outside_view stopped code that {refused}"
            raise PermissionError(message)


def error_class(recorded: object) -> str:
    """The class in a recorded error: `Type: message`, or a marker that holds more."""
    return recorded["$error"]["type"] if isinstance(recorded, dict) else recorded.split(":", 1)[0]


def select_calls(cases: list[dict]) -> list[tuple[int, dict]]:
    """Pick calls that cover every error class and as many different answers as fit."""
    answers: dict[str, list[tuple[int, dict]]] = {}
    for index, case in enumerate(cases):
        answer = json.dumps([case.get(key) for key in ("error", "ok", "args_after")])
        answers.setdefault(answer, []).append((index, case))
    left = {"": NORMAL_CALLS}
    chosen = []
    for picked in itertools.chain(*itertools.zip_longest(*answers.values())):
        if picked is not None:
            kind = error_class(picked[1]["error"]) if "error" in picked[1] else ""
            if left.setdefault(kind, CALLS_PER_ERROR):
                left[kind] -= 1
                chosen.append(picked)
    return sorted(chosen, key=operator.itemgetter(0))


def refused_by_binding(error: BaseException) -> bool:
    """Whether the binding raised `error` for an argument that it cannot take."""
    if type(error) not in (TypeError, OverflowError):
        return False
    return any(map(BINDING_ARGUMENT.match, [str(error), *getattr(error, "__notes__", ())]))


def contents(folder: Path) -> dict[str, tuple[int, bytes | str]]:
    """Everything below `folder`: its type and permissions, and what a file or link holds."""
    found: dict[str, tuple[int, bytes | str]] = {}
    for path in folder.rglob("*"):
        mode = path.lstat().st_mode
        held: bytes | str = ""
        if stat.S_ISLNK(mode):
            held = str(path.readlink())
        elif stat.S_ISREG(mode):
            held = path.read_bytes()
        found[str(path.relative_to(folder))] = mode, held
    return found


class Replay:
    """The recorded calls of one function, on the original and on the port."""

    def __init__(
        self, repo: Repo, driver: ModuleType, guard: Guard, work: Path, *, accepted: bool
    ) -> None:
        self.repo, self.driver, self.guard, self.work = repo, driver, guard, work
        self.accepted = accepted  # `gate` checks each call where one of the two alone raises
        self.found: dict[str, str] = {}
        self.ran: set[str] = set()

    def call(self, function: Callable, case: dict, side: str) -> tuple[list, object, object]:
        """Return the arguments after the call, the result and the error; one is MISSING."""
        driver = self.driver
        args = driver.call_args(case["args"], function)
        kwargs = {key: driver.dec(value) for key, value in case.get("kwargs", {}).items()}
        given = [*args, *kwargs.values()]
        if side == "port":
            kwargs = driver.call_kwargs(kwargs, driver.binding_name)
        self.guard.folder = self.work / side
        os.chdir(self.guard.folder)
        self.guard.calling = True
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                sys.setprofile(self.watch if side == "port" else None)
                return given, function(*args, **kwargs), MISSING
        except BaseException as error:  # noqa: BLE001 - SystemExit and a Rust panic are answers too
            return given, MISSING, error
        finally:
            sys.setprofile(None)
            self.guard.calling = False

    def watch(self, frame: FrameType | None, event: str, _: object) -> None:
        """Note the original's code that runs inside the port, unless it only builds an error."""
        if event != "call" or not self.repo.owns(frame.f_code.co_filename):
            return
        name = frame.f_code.co_name
        while frame is not None and self.repo.owns(frame.f_code.co_filename):
            code = frame.f_code
            first = frame.f_locals.get(code.co_varnames[0]) if code.co_argcount else None
            kind = first if isinstance(first, type) else type(first)
            dunder = code.co_name.startswith("__") and code.co_name.endswith("__")
            if code.co_name == "<module>" or (dunder and issubclass(kind, BaseException)):
                return
            frame = frame.f_back
        self.ran.add(name)

    def compare(self, original: Callable, port: Callable, case: dict) -> bool:
        """Call both and note what differs. Return whether the original did as it was recorded."""
        self.guard.refused.clear()
        given, result, error = self.call(original, case, "original")
        if self.guard.refused:
            self.found.setdefault("not compared", f"the original {self.guard.refused[0]}")
            return True  # nothing would stop the port from doing the same, so it is not called
        shown = f"called with {json.dumps(case['args'], ensure_ascii=False)[:80]}"
        port_given, port_result, port_error = self.call(port, case, "port")
        if self.guard.refused:  # the original did not try this
            self.found.setdefault("blocked", f"the port {self.guard.refused[0]}, {shown}")
        elif gap := self.error_gap(error, port_error):
            self.found.setdefault("error", f"{gap}, {shown}")
        ours = [item is result for item in given]
        # Nobody asks which one it has of equal values with a hash of their own, such as texts.
        shared = result is not None and type(result).__hash__ in (None, object.__hash__)
        if shared and any(ours) and ours != [item is port_result for item in port_given]:
            self.found.setdefault("identity", "the original returns its argument, not a copy")
        written, expected = contents(self.work / "port"), contents(self.work / "original")
        for name in sorted(written.keys() | expected.keys()):
            if written.get(name) != expected.get(name):
                self.found.setdefault("file", f"the port leaves another `{name}`, {shown}")
        recorded = error_class(case["error"]) if "error" in case else ""
        return recorded == ("" if error is MISSING else self.kind(error))

    def kind(self, error: BaseException) -> str:
        return error_class(self.driver.error_text(error))

    def error_gap(self, original: object, port: object) -> str:
        """Say what a caller that catches errors sees otherwise with the port, or "".

        Each argument is what a side raised, or MISSING.
        """
        if original is MISSING or port is MISSING:
            if original is port or self.accepted:
                return ""
            if original is MISSING:
                return f"the port raises {self.kind(port)}, the original returns"
            return f"the port returns, the original raises {self.kind(original)}"
        if refused_by_binding(port):
            return ""  # the original was handed the same wrong value, which `gate` allows
        if type(port) is not type(original):
            return f"the port raises {self.kind(port)}, the original {self.kind(original)}"
        if str(port) != str(original):
            return f"the port says {str(port)!r}, the original {str(original)!r}"
        for name in ("args", *vars(original), "__cause__"):
            have, want = getattr(port, name, MISSING), getattr(original, name)
            if have is MISSING or self.repo.freeze(have) != self.repo.freeze(want):
                return f"`{name}` of {self.kind(original)} is missing or differs in the port"
        return ""

    def run(self, original: Callable, port: Callable, cases: list[dict]) -> tuple[int, int]:
        """Replay the chosen calls. Return how many, and how many were not as recorded."""
        chosen, missed = select_calls(cases), 0
        before, known, loaded = self.repo.state(), self.repo.names(), len(sys.modules)
        for index, case in chosen:
            if self.driver.PIN_CASE:
                self.driver.PIN_CASE(index)
            missed += not self.compare(original, port, case)
            if len(sys.modules) != loaded:
                loaded, later = len(sys.modules), self.repo.names() - known
                # A module that the call imported counts from what it holds after that call.
                held = self.repo.state() if later else {}
                before |= {key: held[key] for key in held if key.rpartition(".")[0] in later}
                known |= later
        after = self.repo.state()
        new = [key for key in after if key not in before and key.rpartition(".")[0] in known]
        changed = [key for key in before if before[key] != after.get(key)] + new
        if changed:
            self.found["state"] = f"the original changes {', '.join(changed[:5])}"
        if self.ran:
            self.found["delegation"] = f"the port runs the original's {', '.join(sorted(self.ran))}"
        return len(chosen), missed
