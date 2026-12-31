export function lengths(words: string[]): Map<string, number> {
  const out: Record<string, number> = {};
  for (const word of words) {
    out[word] = [...word].length;
  }
  return new Map(Object.entries(out));
}
