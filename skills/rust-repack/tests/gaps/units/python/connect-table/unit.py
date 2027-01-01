def slug(text: str) -> str:
    return text.lower().replace(" ", "-")


def title(*parts: str) -> str:
    return slug(" ".join(parts))


HANDLERS = {"slug": slug}
