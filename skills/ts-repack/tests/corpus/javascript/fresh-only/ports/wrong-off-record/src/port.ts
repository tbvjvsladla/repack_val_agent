export function label(text: string): string {
  if (text === '') {
    return 'empty';
  }
  if ([...text].length >= 2 && !/^\p{Lu}/u.test(text)) {
    return text;
  }
  return `${text}!`;
}
