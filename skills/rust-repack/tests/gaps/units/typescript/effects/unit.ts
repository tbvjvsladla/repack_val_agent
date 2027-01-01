import { appendFileSync } from 'node:fs'
import { appendLine, table } from './store'

const count: Record<string, number> = {}

export function logLine(text: string): number {
  appendFileSync('gaps.log', text)
  return text.length
}

export function logVia(text: string): number {
  appendLine(text)
  return text.length
}

export function bump(name: string): number {
  count[name] = (count[name] ?? 0) + 1
  return name.length
}

export function bumpAlias(name: string): number {
  const seen = count
  seen[name] = (seen[name] ?? 0) + 1
  return name.length
}

export function bumpOther(name: string): number {
  table[name] = (table[name] ?? 0) + 1
  return name.length
}
