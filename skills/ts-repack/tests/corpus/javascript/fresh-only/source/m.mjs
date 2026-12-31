export function label(text) {
  if (text === '') {
    return 'empty';
  }
  return `${text}!`;
}
