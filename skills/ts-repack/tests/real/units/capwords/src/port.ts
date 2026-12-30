const SPACE = /[\t\n\u000b\f\r\u001c-\u001f \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u;
// Letters added after Unicode 15.0, which Python 3.12 has: to it they have no case.
const NEWER =
  /[\u1c89\u1c8a\ua7cb-\ua7cf\ua7d2\ua7d4\ua7da-\ua7dc\u{10d50}-\u{10d65}\u{10d70}-\u{10d85}\u{16ea0}-\u{16eb8}\u{16ebb}-\u{16ed3}]/u;
// Small letters it does have, whose capital was added later.
const NO_CAPITAL = new Set([0x19b, 0x264, 0xa7d3, 0xa7d5]);
const OLDER =
  /[^\u1c89\u1c8a\ua7cb-\ua7cf\ua7d2\ua7d4\ua7da-\ua7dc\u{10d50}-\u{10d65}\u{10d70}-\u{10d85}\u{16ea0}-\u{16eb8}\u{16ebb}-\u{16ed3}]+/gu;

function lower(text: string): string {
  return text.replace(OLDER, (part) => part.toLowerCase());
}

function title(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  if (code >= 0x1c4 && code <= 0x1cc) return String.fromCodePoint(Math.floor((code - 0x1c4) / 3) * 3 + 0x1c5);
  if (code >= 0x1f1 && code <= 0x1f3) return 'ǲ';
  if (code >= 0x10d0 && code <= 0x10ff) return char;
  if (code === 0x149) return '\u02bcN';
  if (NEWER.test(char) || NO_CAPITAL.has(code)) return char;
  // Greek letters with an iota below: the title case keeps it below, the upper case writes it out.
  if (code >= 0x1f80 && code <= 0x1faf) return String.fromCodePoint(code | 8);
  if ([0x1fb3, 0x1fbc, 0x1fc3, 0x1fcc, 0x1ff3, 0x1ffc].includes(code)) return String.fromCodePoint((code & 0xfff0) | 0xc);
  const upper = char.toUpperCase();
  const points = Array.from(upper);
  if (points.length > 1 && code >= 0x1fb2 && code <= 0x1ff7 && points.at(-1) === 'Ι') return `${points.slice(0, -1).join('')}\u0345`;
  return points.length > 1 ? (points[0] ?? '') + lower(points.slice(1).join('')) : upper;
}

function capitalize(word: string): string {
  const first = Array.from(word)[0];
  if (first === undefined) return '';
  return title(first) + lower(word).slice(lower(first).length);
}

export function capwords(s: string, sep: string | null | undefined): string {
  if (sep === '') {
    const error = new Error('empty separator');
    error.name = 'ValueError';
    throw error;
  }
  const words = sep === undefined || sep === null ? s.split(SPACE).filter((word) => word !== '') : s.split(sep);
  return words.map(capitalize).join(sep || ' ');
}
