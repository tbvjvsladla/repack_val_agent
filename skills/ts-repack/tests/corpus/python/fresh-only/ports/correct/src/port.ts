export function label(text: string): string {
  if (text === '') {
    return 'empty';
  }
  return `${text}!`;
}
