import { appendFileSync } from 'node:fs'

export const table: Record<string, number> = {}

export function appendLine(line: string): void {
  appendFileSync('gaps.log', line)
}
