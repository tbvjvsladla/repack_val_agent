import { randomInt } from 'node:crypto'

export function ticket(name: string): string {
  return `${name}#${randomInt(1_000_000)}`
}
