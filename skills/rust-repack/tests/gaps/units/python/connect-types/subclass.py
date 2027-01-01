import unit


def show(label, function, *args, **kwargs):
    try:
        print(f"{label}\t{function(*args, **kwargs)!r}")
    except Exception as error:
        print(f"{label}\terror:{type(error).__name__}")


class Shout(str):
    def upper(self):
        return "OWN UPPER"


class Meters(float):
    def __mul__(self, other):
        return "own product"


show("str-subclass", unit.loud, Shout("abc"))
show("float-subclass", unit.double, Meters(1.5))
