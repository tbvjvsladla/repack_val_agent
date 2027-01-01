from typing import Optional

SUFFIX = "?"


def greet(name: str, mark: str = "!") -> str:
    return f"hello {name}{mark}"


def ask(name: str, suffix: str = SUFFIX) -> str:
    return name + suffix


def pad(name: str, fill: Optional[str] = None) -> str:
    if fill is None:
        return name
    return name + fill
