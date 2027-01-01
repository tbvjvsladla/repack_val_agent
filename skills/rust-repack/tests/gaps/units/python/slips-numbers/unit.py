def whole_hours(hours: float) -> int:
    return round(hours)


def peak(readings: list[float]) -> float:
    return float(max(readings, default=0.0))


def window(items: list[str], start: int, end: int) -> list[str]:
    return items[start:end]


def whole_units(amount: float) -> int:
    return int(amount)


def checksum(values: list[int]) -> int:
    return sum(values) % 1000003
