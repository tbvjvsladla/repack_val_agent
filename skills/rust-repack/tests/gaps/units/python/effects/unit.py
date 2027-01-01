from store import append_line, table

_count: dict[str, int] = {}


def log_line(text: str) -> int:
    with open("gaps.log", "a", encoding="utf-8") as handle:
        handle.write(text)
    return len(text)


def log_via(text: str) -> int:
    append_line(text)
    return len(text)


def bump(name: str) -> int:
    _count[name] = _count.get(name, 0) + 1
    return len(name)


def bump_alias(name: str) -> int:
    seen = _count
    seen[name] = seen.get(name, 0) + 1
    return len(name)


def bump_other(name: str) -> int:
    table[name] = table.get(name, 0) + 1
    return len(name)
