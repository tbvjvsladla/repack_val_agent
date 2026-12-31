"""The Python side of a connected original (engine.md section 10).

`<unit>/connect.py`, which `enable` writes, runs this file and calls `connect`.
"""

import ast
import base64
import builtins
import contextlib
import fcntl
import functools
import importlib
import inspect
import json
import math
import os
import resource
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import types
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

_SOURCES = Path(__file__).resolve().parent.parent


def _load(name: str, path: Path) -> types.ModuleType:
    """Runs a file of the engine as a module, without writing a cache beside it."""
    module = types.ModuleType(name)
    module.__file__ = str(path)
    sys.modules[name] = module
    exec(compile(path.read_bytes(), str(path), "exec"), module.__dict__)
    return module


# The declared types and the JSON form of values are those of the recorder's harness.
_harness = sys.modules.get("_ts_repack_harness") or _load(
    "_ts_repack_harness", _SOURCES / "lang" / "python" / "harness.py"
)
_OMITTED = {"$omitted": True}
_SEQUENCE_KINDS = frozenset({"list", "tuple"})


@contextlib.contextmanager
def _standard_descriptors() -> Iterator[None]:
    """Holds the closed ones of 0 to 2, so that no new pipe or file takes them."""
    held = []
    try:
        while (descriptor := os.open(os.devnull, os.O_RDWR)) <= 2:
            held.append(descriptor)
        os.close(descriptor)
        yield
    finally:
        for descriptor in held:
            os.close(descriptor)


def _without_dumps() -> list[str]:
    """The prefix that keeps a crash of node from being handed to a dump collector,
    which takes long (engine.md 7.5). A hard limit of 0 cannot be raised.
    """
    program = shutil.which("prlimit")
    if program is None or resource.getrlimit(resource.RLIMIT_CORE)[1] == 0:
        return []
    return [program, "--core=1", "--"]


class _Node:
    """One resident node process and the pipes to it."""

    def __init__(self, config: dict) -> None:
        replies, their_replies = os.pipe()
        # Nothing is written to the lifeline: when this process is gone, however it
        # ended, the kernel kills node, also while the port runs.
        their_lifeline, self._lifeline = os.pipe()
        # Lives as long as node does.
        self.log = tempfile.TemporaryFile()
        unit = config["unit"]
        command = [
            *_without_dumps(),
            config["node"],
            *config["flags"],
            str(_SOURCES / "connect" / "serve.ts"),
            unit,
            str(their_replies),
        ]
        env = {"PATH": os.environ.get("PATH", ""), "HOME": unit, "LANG": "C.UTF-8"}
        try:
            self.process = subprocess.Popen(
                command,
                stdin=subprocess.PIPE,
                stdout=self.log,
                stderr=self.log,
                cwd=unit,
                env=env,
                bufsize=0,
                pass_fds=(their_replies, their_lifeline),
                # The signals of a terminal are for the caller alone.
                process_group=0,
            )
            fcntl.fcntl(their_lifeline, fcntl.F_SETOWN, self.process.pid)
            fcntl.fcntl(their_lifeline, getattr(fcntl, "F_SETSIG", 10), signal.SIGKILL)
            flags = fcntl.fcntl(their_lifeline, fcntl.F_GETFL)
            fcntl.fcntl(their_lifeline, fcntl.F_SETFL, flags | os.O_ASYNC)
        except BaseException:
            os.close(replies)
            os.close(self._lifeline)
            raise
        finally:
            os.close(their_replies)
            os.close(their_lifeline)
        self._replies = replies
        self._pending = b""

    def send(self, message: dict) -> None:
        data = memoryview(json.dumps(message).encode("ascii") + b"\n")
        while data:
            data = data[self.process.stdin.write(data) :]

    def receive(self) -> dict | None:
        """The next reply, or None when node is gone."""
        while b"\n" not in self._pending:
            chunk = os.read(self._replies, 65536)
            if not chunk:
                return None
            self._pending += chunk
        line, _, self._pending = self._pending.partition(b"\n")
        return json.loads(line)

    def why(self) -> str:
        status = self.process.wait()
        self.log.seek(0)
        text = self.log.read()[-2000:].decode("utf-8", "replace").strip()
        return f"node ended with {status}" + (f": {text}" if text else "")

    def release(self) -> None:
        """Closes this process's ends of the pipes."""
        self.process.stdin.close()
        os.close(self._replies)
        os.close(self._lifeline)
        self.log.close()

    def stop(self) -> None:
        self.process.kill()
        self.process.wait()
        self.release()


def _signature(original: Callable) -> inspect.Signature:
    """The signature of a function whose annotations may name what is defined later."""
    if sys.version_info < (3, 14):
        return inspect.signature(original)
    annotations = importlib.import_module("annotationlib")
    return inspect.signature(
        original, annotation_format=annotations.Format.FORWARDREF
    )


class _Connection:
    """The calls of one unit: one node at a time, one call at a time."""

    def __init__(self, config: dict) -> None:
        self._config = config
        self._targets = {target["name"]: target for target in config["targets"]}
        self._reset()
        # No fork while the pipes of a new node are not yet in `_node`: the child
        # would keep them open, and node would outlive the parent.
        os.register_at_fork(
            before=lambda: self._spawning.acquire(),
            after_in_parent=lambda: self._spawning.release(),
            after_in_child=self._forked,
        )

    def _reset(self) -> None:
        self._lock = threading.RLock()
        self._spawning = threading.RLock()
        self._busy = False
        self._node: _Node | None = None
        self._owner = os.getpid()
        self._calls = 0

    def _forked(self) -> None:
        """Lets go of the parent's node, which the parent goes on using."""
        node = self._node
        self._reset()
        if node is not None:
            # Not a child of this process, so there is nothing to wait for.
            node.process.returncode = 0
            node.release()

    def _load_port(self, node: _Node) -> None:
        node.send(
            {
                "op": "load",
                "nonce": "",
                "language": "python",
                "root": self._config["unit"],
                "files": ["src/port.ts"],
                "targets": self._config["targets"],
                "coverage": False,
            }
        )
        reply = node.receive()
        if reply is None or reply["op"] != "ready":
            why = node.why() if reply is None else reply.get("message", reply)
            raise RuntimeError(f"the port did not load: {why}")

    def exchange(self, name: str, encoded: list) -> dict:
        """Sends one call and returns its observation."""
        if os.getpid() != self._owner:
            # A fork that did not go through `os.fork`.
            self._forked()
        with self._lock:
            if self._busy:
                raise RuntimeError(f"{name}() was called again while a call is running")
            self._busy = True
            try:
                if self._node is not None and self._node.process.poll() is not None:
                    self._node.release()
                    self._node = None
                if self._node is None:
                    with self._spawning, _standard_descriptors():
                        self._node = _Node(self._config)
                    self._load_port(self._node)
                return self._ask(self._node, name, encoded)
            except BaseException:
                # Whatever cut the call off, its answer must not be read by the next.
                if self._node is not None:
                    self._node.stop()
                    self._node = None
                raise
            finally:
                self._busy = False

    def _ask(self, node: _Node, name: str, encoded: list) -> dict:
        self._calls += 1
        number = f"c-{self._calls}"
        try:
            node.send({"op": "call", "id": number, "target": name, "args": encoded})
            reply = node.receive()
        except BrokenPipeError:
            reply = None
        if reply is None:
            raise RuntimeError(f"the port process died during {name}(): {node.why()}")
        if reply["op"] == "ended":
            raise RuntimeError(f"the port ended its process in {name}(): {reply['reason']}")
        if reply["op"] != "result" or reply["id"] != number:
            raise RuntimeError(f"unexpected reply to {name}(): {reply}")
        return reply["observation"]

    def wrap(self, name: str, original: Callable) -> Callable:
        """The function that stands where `original` stood and runs the port."""
        target = self._targets[name]
        signature = _signature(original)
        scope = original.__globals__
        places = self._config["exceptions"].get(target["file"], {})

        @functools.wraps(original)
        def connected(*args: Any, **kwargs: Any) -> Any:
            given = signature.bind(*args, **kwargs).arguments
            values = [given.get(parameter) for parameter in signature.parameters]
            encoded = _encode_arguments(name, target, signature, given)
            held = _held(target, encoded, values)
            observation = self.exchange(name, encoded)
            return _apply(observation, target, encoded, values, held, places, scope)

        return connected


def _encode_arguments(
    name: str, target: dict, signature: inspect.Signature, given: dict
) -> list:
    encoded = []
    for parameter, declared in zip(signature.parameters, target["params"], strict=True):
        if parameter not in given:
            encoded.append(_OMITTED)
            continue
        try:
            encoded.append(_harness._encode(given[parameter], declared["type"]))
        except _harness.Unsupported as error:
            shown = json.dumps(declared["type"])
            raise TypeError(
                f"{name}(): argument '{parameter}{error.path}' is not of the declared "
                f"type {shown}: {error.reason}"
            ) from None
    return encoded


def _held(target: dict, encoded: list, values: list) -> dict[str, Any]:
    """The changeable objects of the arguments by their path before the call."""
    held: dict[str, Any] = {}
    seen: set[int] = set()

    def hold(item: Any, path: list) -> None:
        if id(item) in seen:
            raise TypeError(
                f"{target['name']}(): one object is at two places of the arguments "
                f"({path}); the port would get two objects"
            )
        seen.add(id(item))
        held[_harness._canonical(path)] = item

    _harness._walk_args(target, encoded, values, hold)
    return held


def _same(old: Any, new: Any, exact: bool) -> bool:
    """Whether the old value can stay for one that cannot change.

    `exact` says that the declaration tells an int from a float.
    """
    if isinstance(old, float) or isinstance(new, float):
        numbers = type(old) in (int, float) and type(new) in (int, float)
        if not numbers or (exact and type(old) is not type(new)):
            return False
        if math.isnan(old) or math.isnan(new):
            return math.isnan(old) and math.isnan(new)
        return old == new and math.copysign(1, old) == math.copysign(1, new)
    return type(old) is type(new) and old == new


def _arm(encoded: Any, decl: dict) -> dict:
    """The union member an encoded value is of."""
    while decl["kind"] == "union":
        for arm in decl["anyOf"]:
            try:
                _harness._decode(encoded, arm)
            except _harness.Unsupported:
                continue
            decl = arm
            break
        else:
            raise RuntimeError(f"no union member takes {encoded!r}")
    return decl


def _unbounded(decl: Any) -> Any:
    """The declaration without its ranges, which are those of the inputs: what a
    call left in an argument may be outside them."""
    if isinstance(decl, list):
        return [_unbounded(item) for item in decl]
    if not isinstance(decl, dict):
        return decl
    bounded = decl.get("kind") in ("int", "bigint")
    return {
        key: _unbounded(value)
        for key, value in decl.items()
        if not (bounded and key in ("min", "max"))
    }


class _Rebuild:
    """Makes the state after a call out of the caller's own objects."""

    def __init__(self, held: dict[str, Any], identity: list) -> None:
        self._held = held
        self._moved = {
            _harness._canonical(path): origin for path, origin in identity
        }
        self._updated: dict[int, Any] = {}

    def value(self, encoded: Any, decl: dict, path: list, before: Any) -> Any:
        """The value at `path` after the call; `before` is what was there."""
        arms = _harness._arms(decl)
        exact = any(arm["kind"] in ("int", "bigint") for arm in arms)
        decl = _arm(encoded, decl)
        kind = decl["kind"]
        key = _harness._canonical(path)
        if key in self._moved:
            origin = self._moved[key]
            old = None if origin is None else self._held[_harness._canonical(origin)]
        else:
            old = self._held.get(key) if path[0] == "args" else None
        if old is None and path[0] == "args" and type(before) is tuple:
            old = before
        if kind in _SEQUENCE_KINDS:
            return self._sequence(encoded, decl, path, old)
        if kind in ("dict", "object", "record"):
            return self._mapping(encoded, decl, path, old)
        if kind == "set":
            return self._set(encoded, decl, old)
        new = _harness._decode(encoded, decl)
        if kind == "bytes" and decl.get("mutable"):
            if type(old) is bytearray:
                old[:] = new
                return old
            return new
        return before if _same(before, new, exact) else new

    def _sequence(self, encoded: Any, decl: dict, path: list, old: Any) -> Any:
        fixed = decl["kind"] == "tuple" or bool(decl.get("tuple"))
        items = encoded["$tuple"] if fixed else encoded
        decls = decl["items"] if decl["kind"] == "tuple" else [decl["items"]] * len(items)
        if id(old) in self._updated:
            return old
        kept = old if type(old) is (tuple if fixed else list) else None
        was = list(kept) if kept is not None else []
        if kept is not None and not fixed:
            self._updated[id(kept)] = kept
        made = [
            self.value(item, item_decl, [*path, index], was[index] if index < len(was) else None)
            for index, (item, item_decl) in enumerate(zip(items, decls, strict=True))
        ]
        if not fixed:
            if kept is None:
                return made
            kept[:] = made
            return kept
        unchanged = len(made) == len(was) and all(map(lambda a, b: a is b, made, was))
        return kept if unchanged else tuple(made)

    def _mapping(self, encoded: Any, decl: dict, path: list, old: Any) -> Any:
        if id(old) in self._updated:
            return old
        kept = old if type(old) is dict else None
        was = dict(kept) if kept is not None else {}
        if kept is not None:
            self._updated[id(kept)] = kept
        # A key that is equal to an old one stays the old object.
        keys = {key: key for key in was}
        made = {}
        if decl["kind"] == "dict":
            for coded, item in encoded["$dict"]:
                key = _harness._decode(coded, decl["keys"])
                key = keys.get(key, key)
                step = _harness._canonical(coded)
                made[key] = self.value(item, decl["values"], [*path, step], was.get(key))
        else:
            fields = {f["name"]: f["type"] for f in decl.get("fields", [])}
            for name, item in encoded["$object"]:
                item_decl = fields.get(name) or decl["values"]
                made[name] = self.value(item, item_decl, [*path, name], was.get(name))
        if kept is None:
            return made
        if not decl.get("ordered", True):
            # The order says nothing: the caller's keys stay where they were.
            made = {**{key: made[key] for key in was if key in made}, **made}
        kept.clear()
        kept.update(made)
        return kept

    def _set(self, encoded: Any, decl: dict, old: Any) -> Any:
        new = _harness._decode(encoded, decl)
        if type(old) is not type(new) or id(old) in self._updated:
            return old if id(old) in self._updated else new
        self._updated[id(old)] = old
        # `True` and `1` are equal, and yet a change from one to the other.
        if {(type(item), item) for item in old} == {(type(item), item) for item in new}:
            return old
        if type(old) is frozenset:
            return new
        old.clear()
        old.update(new)
        return old


def _replay(stream: Any, data: str) -> None:
    """Writes what the port wrote to the stream the caller has now."""
    written = base64.b64decode(data)
    try:
        stream.write(written.decode("utf-8"))
    except UnicodeDecodeError:
        stream.flush()
        stream.buffer.write(written)


def _class(place: dict, scope: dict) -> Any:
    """The class at the place `enable` found for an exception name."""
    if place["module"] is None:
        return scope.get(place["name"])
    module = None
    if "file" in place:
        module = next(
            (
                loaded
                for loaded in list(sys.modules.values())
                if getattr(loaded, "__file__", None)
                and os.path.realpath(loaded.__file__) == place["file"]
            ),
            None,
        )
    if module is None:
        module = importlib.import_module(place["module"], scope.get("__package__"))
    found = module
    for step in place["name"].split("."):
        found = getattr(found, step)
    return found


def _exception(
    kind: str, message: str, places: dict, scope: dict
) -> BaseException:
    """An exception with the class of that name and that `str`."""
    if kind in places:
        found = _class(places[kind], scope)
    else:
        found = getattr(builtins, kind, None)
    if not (isinstance(found, type) and issubclass(found, BaseException)):
        return RuntimeError(f"{kind}: {message}")
    for arguments in (lambda: message, lambda: ast.literal_eval(message)):
        try:
            error = found(arguments())
            if str(error) == message:
                return error
        except Exception:
            # Whatever the class raises for these arguments, the next way is tried.
            continue
    namespace = {
        "__str__": lambda self: message,
        "__module__": found.__module__,
        "__qualname__": found.__qualname__,
    }
    try:
        fixed = type(found.__name__, (found,), namespace)
        return fixed.__new__(fixed)
    except TypeError:
        return RuntimeError(f"{kind}: {message}")


def _apply(
    observation: dict,
    target: dict,
    encoded: list,
    values: list,
    held: dict[str, Any],
    places: dict,
    scope: dict,
) -> Any:
    """Does to the caller what the observed call of the port did."""
    name = target["name"]
    if "unsupported" in observation:
        raise RuntimeError(
            f"the port of {name}() left the declared types: {observation['unsupported']}"
        )
    for stream in ("stdout", "stderr"):
        if stream in observation and getattr(sys, stream) is not None:
            _replay(getattr(sys, stream), observation[stream])
    identity = observation.get("identity", [])
    rebuild = _Rebuild(held, identity)
    after = observation.get("argsAfter", encoded)
    touched = {path[1] for path, _ in identity if path[0] == "args"}
    for index, (sent, now) in enumerate(zip(encoded, after, strict=True)):
        # `True`, `1` and `1.0` are equal as values and differ as encoded.
        changed = _harness._canonical(sent) != _harness._canonical(now)
        if sent != _OMITTED and (changed or index in touched):
            declared = _unbounded(target["params"][index]["type"])
            rebuild.value(now, declared, ["args", index], values[index])
    if not observation["ok"]:
        error = observation["error"]
        if error["kind"] is None:
            raise RuntimeError(f"the port of {name}() threw {error.get('thrown')!r}")
        raise _exception(error["kind"], error["message"], places, scope) from None
    return rebuild.value(observation["value"], target["returns"], ["value"], None)


def connect(config: dict) -> _Connection:
    """The connection of one unit, with the settings `enable` wrote."""
    return _Connection(config)
