export function append(items: number[], x: number): number[] {
  return [...items, x];
}

export function largest(items: number[]): number {
  return items.length === 0 ? 0 : Math.max(...items);
}
