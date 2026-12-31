// Correctly rounded quotient of two integers, b positive.
function quotient(a: bigint, b: bigint): number {
  if (a === 0n) return 0;
  const negative = a < 0n;
  let top = negative ? -a : a;
  let scale = 0;
  while (top / b < 1n << 60n) {
    top <<= 1n;
    scale += 1;
  }
  let q = top / b;
  if (top % b !== 0n) q |= 1n;
  const value = Number(q) / 2 ** scale;
  return negative ? -value : value;
}

export function mean(data: number[]): number {
  const n = data.length;
  if (n < 1) {
    const error = new Error('mean requires at least one data point');
    error.name = 'StatisticsError';
    throw error;
  }
  let total = 0n;
  for (const x of data) total += BigInt(x);
  return quotient(total, BigInt(n));
}
