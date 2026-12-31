function divide(a: number, b: number): number {
  if (b === 0) {
    const error = new Error('float division by zero');
    error.name = 'ZeroDivisionError';
    throw error;
  }
  return a / b;
}

function unit(x: number): number {
  const rest = x % 1;
  if (rest === 0) return 0;
  return rest < 0 ? rest + 1 : rest;
}

export function rgb_to_hls(r: number, g: number, b: number): [number, number, number] {
  let maxc = r;
  if (g > maxc) maxc = g;
  if (b > maxc) maxc = b;
  let minc = r;
  if (g < minc) minc = g;
  if (b < minc) minc = b;
  const sumc = maxc + minc;
  const rangec = maxc - minc;
  const l = sumc / 2.0;
  if (minc === maxc) return [0.0, l, 0.0];
  const s = l <= 0.5 ? divide(rangec, sumc) : divide(rangec, 2.0 - maxc - minc);
  const rc = divide(maxc - r, rangec);
  const gc = divide(maxc - g, rangec);
  const bc = divide(maxc - b, rangec);
  let h: number;
  if (r === maxc) h = bc - gc;
  else if (g === maxc) h = 2.0 + rc - bc;
  else h = 4.0 + gc - rc;
  return [unit(h / 6.0), l, s];
}
