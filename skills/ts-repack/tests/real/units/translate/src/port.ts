const SPECIAL = '()[]{}?*+-|^$\\.&~# \t\n\r\u000b\f';

export function translate(pat: string): string {
  const chars = Array.from(pat);
  const res: (string | null)[] = [];
  const part = (from: number, to: number): string => chars.slice(from, to).join('');
  let i = 0;
  const n = chars.length;
  while (i < n) {
    const c = chars[i] ?? '';
    i = i + 1;
    if (c === '*') {
      if (res.length === 0 || res[res.length - 1] !== null) res.push(null);
    } else if (c === '?') {
      res.push('.');
    } else if (c === '[') {
      let j = i;
      if (j < n && chars[j] === '!') j = j + 1;
      if (j < n && chars[j] === ']') j = j + 1;
      while (j < n && chars[j] !== ']') j = j + 1;
      if (j >= n) {
        res.push('\\[');
      } else {
        let stuff = part(i, j);
        if (!stuff.includes('-')) {
          stuff = stuff.replaceAll('\\', '\\\\');
        } else {
          const chunks: string[][] = [];
          let k = chars[i] === '!' ? i + 2 : i + 1;
          while (true) {
            let found = -1;
            for (let at = k; at < j; at++) {
              if (chars[at] === '-') {
                found = at;
                break;
              }
            }
            k = found;
            if (k < 0) break;
            chunks.push(chars.slice(i, k));
            i = k + 1;
            k = k + 3;
          }
          const chunk = chars.slice(i, j);
          if (chunk.length > 0) chunks.push(chunk);
          else chunks[chunks.length - 1]?.push('-');
          for (let at = chunks.length - 1; at > 0; at--) {
            const left = chunks[at - 1] ?? [];
            const right = chunks[at] ?? [];
            if ((left[left.length - 1]?.codePointAt(0) ?? 0) > (right[0]?.codePointAt(0) ?? 0)) {
              chunks[at - 1] = [...left.slice(0, -1), ...right.slice(1)];
              chunks.splice(at, 1);
            }
          }
          stuff = chunks.map((s) => s.join('').replaceAll('\\', '\\\\').replaceAll('-', '\\-')).join('-');
        }
        stuff = stuff.replace(/([&~|])/g, '\\$1');
        i = j + 1;
        if (stuff === '') {
          res.push('(?!)');
        } else if (stuff === '!') {
          res.push('.');
        } else {
          if (stuff[0] === '!') stuff = '^' + stuff.slice(1);
          else if (stuff[0] === '^' || stuff[0] === '[') stuff = '\\' + stuff;
          res.push(`[${stuff}]`);
        }
      }
    } else {
      res.push(SPECIAL.includes(c) ? '\\' + c : c);
    }
  }
  const out: string[] = [];
  let at = 0;
  const size = res.length;
  while (at < size && res[at] !== null) {
    out.push(res[at] ?? '');
    at += 1;
  }
  while (at < size) {
    at += 1;
    if (at === size) {
      out.push('.*');
      break;
    }
    let fixed = '';
    while (at < size && res[at] !== null) {
      fixed += res[at] ?? '';
      at += 1;
    }
    if (at === size) {
      out.push('.*');
      out.push(fixed);
    } else {
      out.push(`(?>.*?${fixed})`);
    }
  }
  return `(?s:${out.join('')})\\Z`;
}
