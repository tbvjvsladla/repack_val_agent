export function initials(name: string): string {
  return name.slice(0, 3)
}

export function calm(text: string): string {
  return text.toLowerCase()
}

export function clean(text: string): string {
  return text.trim()
}

export function fields(line: string): string[] {
  return line.split(' ')
}

export function ordered(names: string[]): string[] {
  return [...names].sort()
}

export function readCount(text: string): number {
  const count = parseInt(text, 10)
  return Number.isNaN(count) ? -1 : count
}

export function readRatio(text: string): number {
  const ratio = Number(text)
  return Number.isNaN(ratio) ? 0 : ratio
}

export function digitCount(text: string): number {
  return (text.match(/\p{Nd}/gu) ?? []).length
}

export function letterCount(text: string): number {
  return (text.match(/\p{L}/gu) ?? []).length
}

export function assign(line: string): string {
  return line.replace(':', '=')
}

export function extension(name: string): string {
  return name.slice(name.lastIndexOf('.') + 1)
}

export function words(text: string): string[] {
  return text.match(/\w+/g) ?? []
}

export function rows(text: string): string[] {
  return text.split(/\r\n|\r|\n/).filter((row) => row !== '')
}
