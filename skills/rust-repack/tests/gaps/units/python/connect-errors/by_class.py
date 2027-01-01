import unit

try:
    unit.first("")
except unit.ParseError as error:
    print(f"caught\t{type(error) is unit.ParseError} {isinstance(error, ValueError)} {error}")
except Exception as error:
    print(f"other\t{type(error).__name__} {error}")
