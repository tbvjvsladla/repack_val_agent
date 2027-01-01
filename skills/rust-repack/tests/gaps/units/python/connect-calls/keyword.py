import unit


def show(label, function, *args, **kwargs):
    try:
        print(f"{label}\t{function(*args, **kwargs)!r}")
    except Exception as error:
        print(f"{label}\terror:{type(error).__name__}")


show("both", unit.greet, mark="?", name="a")
show("one", unit.greet, "a", mark=".")
show("reordered", unit.ask, suffix="s", name="n")
show("fill", unit.pad, fill="-", name="n")
show("unknown", unit.greet, "a", bad="x")
show("twice", unit.greet, "a", name="b")
