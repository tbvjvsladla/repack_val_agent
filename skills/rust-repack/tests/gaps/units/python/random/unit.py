import secrets


def ticket(name: str) -> str:
    return f"{name}#{secrets.randbelow(1_000_000)}"
