class ParseError(ValueError):
    pass


class FieldError(ValueError):
    def __init__(self, field: str, reason: str) -> None:
        super().__init__(f"{field}: {reason}")
        self.field = field


def first(text: str) -> str:
    if text == "":
        raise ParseError("empty input")
    return text.split(",")[0]


def check_name(name: str) -> str:
    if name == "":
        raise FieldError("name", "empty")
    return name
