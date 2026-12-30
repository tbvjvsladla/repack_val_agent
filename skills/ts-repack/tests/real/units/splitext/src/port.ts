export function splitext(p: string): [string, string] {
  const sepIndex = p.lastIndexOf('/');
  const dotIndex = p.lastIndexOf('.');
  if (dotIndex > sepIndex) {
    let index = sepIndex + 1;
    while (index < dotIndex) {
      if (p.slice(index, index + 1) !== '.') return [p.slice(0, dotIndex), p.slice(dotIndex)];
      index += 1;
    }
  }
  return [p, ''];
}
