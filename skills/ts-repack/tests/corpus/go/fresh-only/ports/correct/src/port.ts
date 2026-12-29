export function Label(text: string): string {
  if (text === '') {
    return 'empty';
  }
  return `${text}!`;
}
