function fail(message: string): never {
  const error = new Error(message);
  error.name = 'error';
  throw error;
}

export function Ratio(a: number, b: number): number {
  if (b === 0) {
    fail('b must not be zer0');
  }
  return a / b;
}
