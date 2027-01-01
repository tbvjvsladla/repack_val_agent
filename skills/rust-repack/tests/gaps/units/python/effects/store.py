table: dict[str, int] = {}


def append_line(line: str) -> None:
    with open("gaps.log", "a", encoding="utf-8") as handle:
        handle.write(line)
