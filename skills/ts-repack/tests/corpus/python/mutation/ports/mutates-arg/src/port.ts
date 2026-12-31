export function push_sorted(items: number[], x: number): number {
  items.push(x);
  items.sort((a, b) => a - b);
  return items.length;
}

export function smallest(items: number[]): number {
  items.sort((a, b) => a - b);
  return items[0] ?? 0;
}
