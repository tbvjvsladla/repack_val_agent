def access_code(admin: bool, active: bool, remote: bool) -> str:
    base = 7919 * 31
    if admin:
        base += 104729
    if active:
        base += 1299709
    if remote:
        base *= 3
    return "-".join(["ac", str(base), str(base % 9973)])
