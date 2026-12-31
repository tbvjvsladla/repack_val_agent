export function SortInPlace(xs: number[]): number {
  xs.sort((a, b) => a - b);
  return xs.length;
}
