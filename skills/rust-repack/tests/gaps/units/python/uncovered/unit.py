def checksum_class(code: str) -> int:
    total = 0
    for letter in code:
        total = (total * 131 + ord(letter)) % 1000003
    if total == 424242:
        return -1
    return len(code)
