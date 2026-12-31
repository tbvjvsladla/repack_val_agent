// `disable <unit-dir> --file <rel>` (references/engine.md section 10).
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { readOriginal, replaceOriginal } from '../connect/replace.ts';
import { stripMarker } from '../marker.ts';
import { loadUnit, PreconditionError, sourceRootOf } from '../unit.ts';
import { command, onlyArgument } from './shared.ts';

const USAGE = 'disable <unit-dir> --file <rel>';

function disable(dir: string, file: string): void {
  const unit = loadUnit(dir);
  if (!unit.source.files.includes(file)) {
    throw new PreconditionError(`${file} is not among source.files of the unit`);
  }
  const original = readOriginal(join(sourceRootOf(dir, unit), file));
  const stripped = Buffer.from(stripMarker(original.bytes));
  if (stripped.equals(original.bytes)) {
    throw new PreconditionError(`${file} has no ts-repack block`);
  }
  const connected = join(dir, 'connected', file);
  if (!existsSync(connected) || !readFileSync(connected).equals(original.bytes)) {
    throw new PreconditionError(`${file} is not as enable wrote it (${connected}); take the block out by hand`);
  }
  const recorded = join(dir, 'recorded', 'source', file);
  if (!existsSync(recorded) || !readFileSync(recorded).equals(stripped)) {
    throw new PreconditionError(`${file} without the block is not ${recorded}; take the block out by hand`);
  }
  replaceOriginal(original, stripped);
  rmSync(connected);
}

export async function run(argv: string[]): Promise<number> {
  return command(async () => {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { file: { type: 'string' } } });
    const dir = onlyArgument(positionals, USAGE);
    if (values.file === undefined) {
      throw new PreconditionError(`usage: ts-repack ${USAGE}`);
    }
    disable(dir, values.file);
    process.stdout.write(`disconnected ${values.file}\n`);
    return 0;
  });
}
