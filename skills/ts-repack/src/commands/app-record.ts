// `app record <app-dir>` (references/engine.md sections 11 and 12).
import { parseArgs } from 'node:util';
import { recordApp } from '../app/record.ts';
import { command, onlyArgument } from './shared.ts';

export async function run(argv: string[]): Promise<number> {
  return command(async () => {
    const { positionals } = parseArgs({ args: argv, allowPositionals: true, options: {} });
    const dir = onlyArgument(positionals, 'app record <app-dir>');
    const { cases, problems } = await recordApp(dir);
    process.stdout.write([`${cases} cases`, ...problems, ''].join('\n'));
    return problems.length === 0 ? 0 : 1;
  });
}
