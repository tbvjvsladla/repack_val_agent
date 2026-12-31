export function median(data: number[]): number {
  const sorted = [...data].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) {
    const error = new Error('no median for empty data');
    error.name = 'StatisticsError';
    throw error;
  }
  const i = n >> 1;
  if (n % 2 === 1) return sorted[i] as number;
  return Number(BigInt(sorted[i - 1] as number) + BigInt(sorted[i] as number)) / 2;
}
