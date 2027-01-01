export function stamp(name: string): string {
  return `${name}@${performance.now()}`
}
