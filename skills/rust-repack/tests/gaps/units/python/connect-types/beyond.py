import unit


def show(label, function, *args, **kwargs):
    try:
        print(f"{label}\t{function(*args, **kwargs)!r}")
    except Exception as error:
        print(f"{label}\terror:{type(error).__name__}")


show("argument", unit.twice, 2**70)
show("result", unit.twice, 2**62)
