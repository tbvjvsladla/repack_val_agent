export type Point = { x: number; y: number };

export function double(value: number): number {
  return value * 2;
}

export function wrap(text: string, mark: string = "!"): string {
  return "[" + text + mark + "]";
}

export function loud(text: string): string {
  return text.toUpperCase() + "!";
}

export function describe(point: Point): string {
  return JSON.stringify(point);
}
