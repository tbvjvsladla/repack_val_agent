function floorDivide(a: bigint, b: bigint): bigint {
  const quotient = a / b;
  return a % b < 0n ? quotient - 1n : quotient;
}

export function leapdays(y1: number, y2: number): number {
  const a = BigInt(y1) - 1n;
  const b = BigInt(y2) - 1n;
  const by4 = floorDivide(b, 4n) - floorDivide(a, 4n);
  const by100 = floorDivide(b, 100n) - floorDivide(a, 100n);
  const by400 = floorDivide(b, 400n) - floorDivide(a, 400n);
  return Number(by4 - by100 + by400);
}
