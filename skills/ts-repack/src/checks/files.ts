// The port files both checks look at (references/engine.md section 9).
import { readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Lists the TypeScript files under `<dir>/src`, following symbolic links, as absolute sorted paths. */
export function portFiles(dir: string): string[] {
  const walk = (folder: string): string[] =>
    readdirSync(folder).flatMap((name) => {
      const path = join(folder, name);
      if (statSync(path).isDirectory()) {
        return walk(path);
      }
      return /\.[mc]?ts$/.test(name) ? [path] : [];
    });
  return walk(resolve(dir, 'src')).toSorted();
}
