import re


def initials(name: str) -> str:
    return name[:3]


def shout(text: str) -> str:
    return text.upper()


def clean(text: str) -> str:
    return text.strip()


def fields(line: str) -> list[str]:
    return line.split(" ")


def read_count(text: str) -> int:
    try:
        return int(text)
    except ValueError:
        return -1


def read_ratio(text: str) -> float:
    try:
        return float(text)
    except ValueError:
        return 0.0


def digit_count(text: str) -> int:
    total = 0
    for ch in text:
        if ch.isdigit():
            total += 1
    return total


def letter_count(text: str) -> int:
    total = 0
    for ch in text:
        if ch.isalpha():
            total += 1
    return total


def assign(line: str) -> str:
    return line.replace(":", "=", 1)


def extension(name: str) -> str:
    return name.rpartition(".")[2]


def words(text: str) -> list[str]:
    return re.findall(r"\w+", text)


def rows(text: str) -> list[str]:
    return text.splitlines()
