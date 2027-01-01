def bucket(offset: float, width: float) -> float:
    if width == 0:
        return 0.0
    return float(offset) // float(width)


def wrap(position: float, period: float) -> float:
    if period == 0:
        return 0.0
    return float(position) % float(period)


def by_length(names: list[str]) -> list[str]:
    return sorted(names, key=len)


def label(value: float) -> str:
    return str(float(value))


def tally(items: list[str]) -> list[str]:
    counts: dict[str, int] = {}
    for item in items:
        counts[item] = counts.get(item, 0) + 1
    return [f"{item}={count}" for item, count in counts.items()]


def unique(tags: list[str]) -> list[str]:
    return list(dict.fromkeys(tags))
