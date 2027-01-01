export const NAMES = new Map([["a", "alpha"]]);
export const LABELS = new Map([["ko", "hangul"]]);
export const settings = { separator: "-" };

export function lookup(key: string): string {
  return NAMES.get(key) ?? "?";
}

export function register(key: string, value: string): void {
  NAMES.set(key, value);
}

export function label(code: string): string {
  return LABELS.get(code) ?? "?";
}

export function join(left: string, right: string): string {
  return left + settings.separator + right;
}
