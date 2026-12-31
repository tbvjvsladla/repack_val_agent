// A script of an original as Node runs it. The worker imports this under its read permission, so it
// imports nothing but `node:` modules.
import { readFileSync } from 'node:fs';

/** The text without the byte order mark it may start with, which Node drops: places count from after it. */
export function readScript(path: string): string {
  const text = readFileSync(path, 'utf8');
  return text.startsWith('\ufeff') ? text.slice(1) : text;
}
