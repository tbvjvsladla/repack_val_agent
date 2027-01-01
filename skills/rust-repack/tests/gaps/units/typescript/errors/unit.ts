export function checkCode(text: string): number {
  if (text.includes(' ')) {
    const error = new Error('blank in text') as Error & { code: string }
    error.code = `E${text.indexOf(' ')}`
    throw error
  }
  return text.length
}

export function checkCause(text: string): number {
  if (text.includes(' ')) throw new Error('blank in text', { cause: text.indexOf(' ') })
  return text.length
}
