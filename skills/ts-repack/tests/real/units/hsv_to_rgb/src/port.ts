function fail(name: string, message: string): never {
  const error = new Error(message);
  error.name = name;
  throw error;
}

export function hsv_to_rgb(h: number, s: number, v: number): [number, number, number] {
  if (s === 0.0) return [v, v, v];
  const scaled = h * 6.0;
  if (Number.isNaN(scaled)) fail('ValueError', 'cannot convert float NaN to integer');
  if (!Number.isFinite(scaled)) fail('OverflowError', 'cannot convert float infinity to integer');
  const whole = Math.trunc(scaled) + 0;
  const f = scaled - whole;
  const p = v * (1.0 - s);
  const q = v * (1.0 - s * f);
  const t = v * (1.0 - s * (1.0 - f));
  const i = ((whole % 6) + 6) % 6;
  if (i === 0) return [v, t, p];
  if (i === 1) return [q, v, p];
  if (i === 2) return [p, v, t];
  if (i === 3) return [p, q, v];
  if (i === 4) return [t, p, v];
  return [v, p, q];
}
