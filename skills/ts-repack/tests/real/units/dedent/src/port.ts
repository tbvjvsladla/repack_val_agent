export function dedent(text: string): string {
  const lines = text.split('\n').map((line) => (/^[ \t]+$/.test(line) ? '' : line));
  let margin: string | null = null;
  for (const line of lines) {
    const indent = /^([ \t]*)[^ \t\n]/.exec(line)?.[1];
    if (indent === undefined) continue;
    if (margin === null) {
      margin = indent;
    } else if (indent.startsWith(margin)) {
      continue;
    } else if (margin.startsWith(indent)) {
      margin = indent;
    } else {
      for (let i = 0; i < Math.min(margin.length, indent.length); i++) {
        if (margin[i] !== indent[i]) {
          margin = margin.slice(0, i);
          break;
        }
      }
    }
  }
  if (margin) {
    const prefix = margin;
    return lines.map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : line)).join('\n');
  }
  return lines.join('\n');
}
