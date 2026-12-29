function fail(message: string): never {
  const error = new Error(message);
  error.name = 'ValueError';
  throw error;
}

export function ratio(a: number, b: number): number {
  if (b === 0) {
    fail('b must not be zero');
  }
  return a === 0 ? 0 : a / b;
}
