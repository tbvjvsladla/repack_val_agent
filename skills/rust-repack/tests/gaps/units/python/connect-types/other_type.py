import unit


def show(label, function, *args, **kwargs):
    try:
        print(f"{label}\t{function(*args, **kwargs)!r}")
    except Exception as error:
        print(f"{label}\terror:{type(error).__name__}")


show("int", unit.double, 3)
show("str", unit.double, "ab")
show("bool", unit.double, True)
show("none", unit.double, None)
show("number", unit.repeat, 3)
show("list", unit.repeat, [1])
