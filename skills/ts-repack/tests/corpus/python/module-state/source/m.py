_calls = 0


def tick(n):
    global _calls
    _calls += 1
    return n * 2
