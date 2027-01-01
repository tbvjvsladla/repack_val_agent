import unit

try:
    unit.check_name("")
except unit.FieldError as error:
    print(f"caught\t{error}")
    print(f"field\t{getattr(error, 'field', '<no attribute>')}")
except Exception as error:
    print(f"other\t{type(error).__name__} {error}")
