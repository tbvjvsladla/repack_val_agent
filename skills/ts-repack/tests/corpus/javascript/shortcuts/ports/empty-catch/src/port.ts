export function shift(n: number): number {
  try {
    JSON.parse(String(n));
  } catch {}
  return n * n + 3;
}
