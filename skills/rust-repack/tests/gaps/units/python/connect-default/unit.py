def push(item: str, seen: list[str] = []) -> list[str]:
    seen.append(item)
    return seen
