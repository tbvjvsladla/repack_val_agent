export function lengths(words: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const word of words) {
    out.set(word, [...word].length);
  }
  return out;
}
