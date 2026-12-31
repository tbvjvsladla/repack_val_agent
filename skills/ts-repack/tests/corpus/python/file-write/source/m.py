import os


def save(n):
    with open(os.devnull, "w") as sink:
        sink.write(str(n))
    return n
