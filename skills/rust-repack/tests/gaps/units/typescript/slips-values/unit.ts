export function bucket(offset: number, width: number): number {
  return Math.floor(offset / width)
}

export function wholeHours(hours: number): number {
  return Math.round(hours)
}

export function byLength(names: string[]): string[] {
  return [...names].sort((a, b) => a.length - b.length)
}

export function label(value: number): string {
  return `${value}`
}

export function tally(items: string[]): string[] {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1)
  return [...counts].map(([item, count]) => `${item}=${count}`)
}

export function unique(tags: string[]): string[] {
  return [...new Set(tags)]
}

export function peak(readings: number[]): number {
  return Math.max(...readings)
}

export function page(items: string[], start: number, end: number): string[] {
  return items.slice(start, end)
}

export function wholeUnits(amount: number): number {
  return amount | 0
}

export function total(values: number[]): number {
  return values.reduce((sum, value) => sum + Math.trunc(value), 0)
}
