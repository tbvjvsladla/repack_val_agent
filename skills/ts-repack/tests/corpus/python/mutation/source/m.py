def push_sorted(items, x):
    items.append(x)
    items.sort()
    return len(items)


def smallest(items):
    return min(items) if items else 0
