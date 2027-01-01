import sys


def positions(words: list[str]) -> dict[str, int]:
    found: dict[str, int] = {}
    for index, word in enumerate(words):
        found[word] = index
    return found


def text_length(text: str) -> int:
    return len(text)


def sort_in_place(items: list[int]) -> list[int]:
    items.sort()
    return items


def shipping(quantity: float) -> str:
    return "bulk" if quantity > 12345 else "unit"


def roots(words: list[str]) -> list[str]:
    return [word for word in words if not any(other != word and other in word for other in words)]


def distinct(rows: list[list[str]]) -> int:
    return len({tuple(row) for row in rows})


def shout(name: str) -> int:
    print(name.upper())
    return len(name)


def warn(name: str) -> int:
    print("warning:", name, file=sys.stderr)
    return len(name)


def upper(text: str) -> str:
    return text.upper()
