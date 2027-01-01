export function greet(name: string, mark: string = "!"): string {
  return `hello ${name}${mark}`;
}

export function pad(name: string, fill?: string): string {
  if (fill === undefined) {
    return name;
  }
  return name + fill;
}
