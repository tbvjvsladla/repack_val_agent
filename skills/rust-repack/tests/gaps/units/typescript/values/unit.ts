export function positions(words: string[]): Record<string, number> {
  const found: Record<string, number> = {}
  words.forEach((word, index) => {
    found[word] = index
  })
  return found
}

export function keyList(words: string[]): string[] {
  const seen: Record<string, number> = {}
  for (const word of words) seen[word] = 1
  return Object.keys(seen)
}

export function textLength(text: string): number {
  return text.length
}

export function sortInPlace(items: number[]): number[] {
  items.sort((a, b) => a - b)
  return items
}

export function shipping(quantity: number): string {
  return quantity > 12345 ? 'bulk' : 'unit'
}

export function roots(words: string[]): string[] {
  return words.filter((word) => !words.some((other) => other !== word && word.includes(other)))
}

export function distinct(rows: string[][]): number {
  return new Set(rows.map((row) => JSON.stringify(row))).size
}

export function shout(name: string): number {
  console.log(name)
  return name.length
}

export function warn(name: string): number {
  console.error('warning:', name)
  return name.length
}
