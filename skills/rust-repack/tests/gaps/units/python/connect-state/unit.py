NAMES = {"a": "alpha"}
LABELS = {"ko": "hangul"}
SEPARATOR = "-"


def lookup(key: str) -> str:
    return NAMES.get(key, "?")


def register(key: str, value: str) -> None:
    NAMES[key] = value


def label(code: str) -> str:
    return LABELS.get(code, "?")


def join(left: str, right: str) -> str:
    return left + SEPARATOR + right
