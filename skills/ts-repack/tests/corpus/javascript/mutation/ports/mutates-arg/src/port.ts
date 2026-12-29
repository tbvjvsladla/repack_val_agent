export function append(items: number[], x: number): number[] {
  items.push(x);
  return items;
}

export function largest(items: number[]): number {
  items.sort((a, b) => b - a);
  return items[0] ?? 0;
}
