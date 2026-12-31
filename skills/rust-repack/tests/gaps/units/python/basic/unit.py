def mark(items: list[str]) -> int:
    for index, item in enumerate(items):
        items[index] = item + "!"
    return len(items)


def longest(items: list[str]) -> int:
    best = 0
    for item in items:
        if len(item) > best:
            best = len(item)
    return best


def checked_div(num: float, den: float) -> float:
    if den == 0:
        raise ValueError("division by zero!")
    return num / den


def circle_area(radius: float) -> float:
    return radius * radius * 2.5


def negate(value: float) -> float:
    return -float(value)
