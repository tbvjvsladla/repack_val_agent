class ParseError(Exception):
    def __init__(self, message: str, position: int) -> None:
        super().__init__(message)
        self.position = position


def check_key(key: str) -> int:
    if not key:
        raise ValueError("empty key", 7)
    return len(key)


def check_text(text: str) -> int:
    if " " in text:
        raise ParseError("blank in text", text.index(" "))
    return len(text)
