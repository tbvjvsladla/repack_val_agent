const SHARED: string[] = [];

export function push(item: string, seen: string[] = SHARED): string[] {
  seen.push(item);
  return seen;
}
