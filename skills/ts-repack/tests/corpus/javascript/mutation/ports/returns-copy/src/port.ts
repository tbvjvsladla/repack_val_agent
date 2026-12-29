export function append(items: number[], x: number): number[] {
  items.push(x);
  return [...items];
}

export function largest(items: number[]): number {
  return items.length === 0 ? 0 : Math.max(...items);
}
