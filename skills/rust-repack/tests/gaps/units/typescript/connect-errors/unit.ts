export class ParseError extends Error {}

export class FieldError extends Error {
  field: string;

  constructor(field: string, reason: string) {
    super(`${field}: ${reason}`);
    this.field = field;
  }
}

export function first(text: string): string {
  if (text === "") {
    throw new ParseError("empty input");
  }
  return text.split(",")[0];
}

export function checkName(name: string): string {
  if (name === "") {
    throw new FieldError("name", "empty");
  }
  return name;
}
