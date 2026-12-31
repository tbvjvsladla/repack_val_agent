import { shift as original } from '../../source/m.mjs';

export function shift(n: number): number {
  return original(n) as number;
}
