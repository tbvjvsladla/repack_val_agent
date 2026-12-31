"""What is known about names outside the original (engine.md section 8).

A name is pure only when it is listed here; everything else is an effect. Modules that
keep process-wide settings are listed name by name.
"""

import builtins

PURE_BUILTINS = frozenset(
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
BUILTIN_EFFECTS = {"open": "fs", "exit": "process", "quit": "process"}

# Modules with no name that changes anything beyond its arguments.
_PURE_MODULES = frozenset(
    "__future__ abc array base64 binascii bisect cmath collections contextlib copy "
    "dataclasses difflib enum fractions functools hashlib heapq hmac html ipaddress "
    "itertools json math numbers operator pprint re reprlib secrets shlex statistics string "
    "struct textwrap types typing unicodedata zlib".split()
)
# Modules where only the listed names are pure; any other name changes a setting.
_SETTINGS_MODULES = {
    "decimal": frozenset(
        "BasicContext Clamped Context ConversionSyntax Decimal DecimalException "
        "DecimalTuple DivisionByZero DivisionImpossible DivisionUndefined "
        "ExtendedContext FloatOperation Inexact InvalidContext InvalidOperation "
        "Overflow ROUND_05UP ROUND_CEILING ROUND_DOWN ROUND_FLOOR ROUND_HALF_DOWN "
        "ROUND_HALF_EVEN ROUND_HALF_UP ROUND_UP Rounded Subnormal Underflow "
        "localcontext MAX_PREC MAX_EMAX MIN_EMIN".split()
    ),
    "random": frozenset(
        "Random SystemRandom betavariate binomialvariate choice choices expovariate "
        "gammavariate gauss getrandbits getstate lognormvariate normalvariate "
        "paretovariate randbytes randint random randrange sample shuffle triangular "
        "uniform vonmisesvariate weibullvariate".split()
    ),
    "warnings": frozenset("WarningMessage catch_warnings warn warn_explicit".split()),
}
_SETTERS = frozenset({"locale.setlocale", "contextlib.chdir"})
_CACHES = frozenset({"functools.lru_cache", "functools.cache"})
_UUID_PURE = frozenset(
    "UUID uuid3 uuid4 uuid5 NAMESPACE_DNS NAMESPACE_OID NAMESPACE_URL NAMESPACE_X500 "
    "SafeUUID".split()
)
# The paths of `pathlib` that only compute; its other names reach the file system.
_PURE_PATHS = frozenset("PurePath PurePosixPath PureWindowsPath".split())
# Classes whose instances are plain values but which can also read the clock.
CLOCK_CLASSES = frozenset({"datetime.date", "datetime.datetime"})
_CLOCK_METHODS = frozenset({"now", "today", "utcnow"})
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
# Attributes through which a pure module hands out another module.
_REEXPORTS = frozenset({"os", "sys", "builtins", "io", "subprocess"})

# Modules whose names a star import may be resolved against.
STAR_MODULES = frozenset(
    {*_PURE_MODULES, *_SETTINGS_MODULES, "datetime", "os", "sys", "time", "uuid"}
)


def _os_kind(rest: str) -> str | None:
    head, _, member = rest.partition(".")
    if head == "path":
        return _path_kind(member)
    if head in ("environ", "getenv", "putenv", "unsetenv", "getcwd", "getpid"):
        return "env"
    if head.startswith(_OS_PROCESS) or head == "popen":
        return "process"
    return None if head in _OS_PURE or head == "urandom" else "fs"


def _path_kind(member: str) -> str | None:
    if member in _PATH_FS:
        return "fs"
    return "env" if member in ("abspath", "expanduser", "expandvars") else None


def effect_of(dotted: str) -> tuple[str, str] | None:
    """The kind and detail of the effect behind an outside name; None when pure."""
    top, _, rest = dotted.partition(".")
    parts = rest.split(".") if rest else []
    if any(part.startswith("_") and not part.endswith("__") for part in parts):
        return "external", dotted
    # The one name of this package that only declares: it does what that of `typing` does.
    if dotted == "typing_extensions.overload":
        return None
    if top == "time":
        return None if rest == "struct_time" else ("external", "clock")
    if top == "datetime":
        clock = parts[-1:] and parts[-1] in _CLOCK_METHODS
        return ("external", "clock") if clock else None
    kind = _kind_of(dotted, top, rest, parts)
    return (kind, dotted) if kind else None


def _kind_of(dotted: str, top: str, rest: str, parts: list[str]) -> str | None:
    if top == "os":
        return _os_kind(rest)
    if top == "posixpath":
        return _path_kind(rest.partition(".")[0])
    if top == "sys":
        if parts and parts[0] in _SYS_PURE:
            return None
        if rest == "exit":
            return "process"
        return "module-state" if rest.startswith("set") else "external"
    if dotted.startswith("urllib.parse"):
        return None
    if top == "pathlib" and parts and parts[0] in _PURE_PATHS:
        return None
    if top == "io":
        return "fs" if rest.startswith(("open", "FileIO")) else None
    if dotted in _CACHES or dotted in _SETTERS:
        return "module-state"
    if top in _SETTINGS_MODULES:
        allowed = parts and parts[0] in _SETTINGS_MODULES[top]
        return None if allowed else "module-state"
    if top == "uuid":
        return None if parts and parts[0] in _UUID_PURE else "external"
    if top in _PURE_MODULES:
        return "external" if _REEXPORTS.intersection(parts) else None
    return _MODULE_KINDS.get(top, "external")


# What a module body may not do while it is imported.

_OS_WRITES = frozenset(
    "chmod chown lchown link makedirs mkdir mkfifo mknod open remove removedirs "
    "rename renames replace rmdir symlink truncate unlink utime write".split()
)
_SHUTIL_WRITES = ("rmtree", "copy", "move", "make_archive", "unpack_archive", "chown")
# Method names that write, whatever object they are called on.
WRITING_METHODS = frozenset(
    "write_text write_bytes unlink rmdir mkdir touch symlink_to hardlink_to chmod "
    "lchmod rmtree".split()
)


def import_effect(dotted: str) -> str | None:
    """The kind of effect of calling an outside name in a module body.

    Only writes, network use and processes count there: what the body merely reads
    or looks up happens on every import and is not caused by a call.
    """
    top, _, rest = dotted.partition(".")
    if dotted.startswith("urllib.parse"):
        return None
    if top == "os":
        if rest.startswith(_OS_PROCESS) or rest == "popen":
            return "process"
        return "fs" if rest in _OS_WRITES else None
    if top == "shutil":
        return "fs" if rest.startswith(_SHUTIL_WRITES) else None
    if top == "tempfile":
        return None if rest.startswith("gettemp") else "fs"
    kind = _MODULE_KINDS.get(top)
    return kind if kind in ("net", "process") else None
