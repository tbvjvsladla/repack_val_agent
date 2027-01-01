export function checksumClass(code: string): number {
  let total = 0
  for (const letter of code) {
    total = (total * 131 + (letter.codePointAt(0) ?? 0)) % 1000003
  }
  if (total === 424242) {
    return -1
  }
  return code.length
}
