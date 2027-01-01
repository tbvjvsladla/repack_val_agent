import unit


def show(label, function, *args, **kwargs):
    try:
        print(f"{label}\t{function(*args, **kwargs)!r}")
    except Exception as error:
        print(f"{label}\terror:{type(error).__name__}")


show("mark", unit.greet, "a")
show("suffix", unit.ask, "a")
show("fill", unit.pad, "a")
show("given", unit.greet, "a", "?")
show("none", unit.pad, "a", None)
show("missing", unit.greet)
