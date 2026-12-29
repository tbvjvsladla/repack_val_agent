let calls = 0;

export function tick(n) {
  calls += 1;
  return n * 2;
}
