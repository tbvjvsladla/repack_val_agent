// `drift <unit-dir>`: names the source files that are no longer what `record` saw.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { changedSources, loadUnit, PreconditionError } from '../unit.ts';
import { command, onlyArgument } from './shared.ts';

export async function run(argv: string[]): Promise<number> {
  return command(async () => {
    const { positionals } = parseArgs({ args: argv, allowPositionals: true, options: {} });
    const dir = onlyArgument(positionals, 'drift <unit-dir>');
    const unit = loadUnit(dir);
    if (!existsSync(join(dir, 'recorded', 'source'))) {
      throw new PreconditionError(`no recorded source in ${dir}; run record first`);
    }
    const changed = changedSources(dir, unit);
    for (const file of changed) {
      process.stdout.write(`${file}\n`);
    }
    return changed.length === 0 ? 0 : 1;
  });
}
