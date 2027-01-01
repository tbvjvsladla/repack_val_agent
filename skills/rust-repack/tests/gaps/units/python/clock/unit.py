import time


def stamp(name: str) -> str:
    return f"{name}@{time.monotonic_ns()}"
