export function extend(items: number[], extra: number): number[] {
  items.push(extra);
  return [...items];
}
