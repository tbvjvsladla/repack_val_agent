// `app gate <app-dir> [--json]` (references/engine.md sections 11 and 12).
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { runAppGate } from '../app/gate.ts';
import { command, onlyArgument, reportText } from './shared.ts';

/** As `gate` does: no verdict outlives a command that fails on the folder it is about. */
function forgetVerdict(argv: string[]): void {
  const { positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: { json: { type: 'boolean' } },
  });
  for (const dir of positionals.filter((entry) => existsSync(join(entry, 'app.json')))) {
    rmSync(join(dir, 'gate.json'), { force: true });
  }
}

export async function run(argv: string[]): Promise<number> {
  return command(async () => {
    forgetVerdict(argv);
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { json: { type: 'boolean' } } });
    const report = await runAppGate(onlyArgument(positionals, 'app gate <app-dir> [--json]'));
    process.stdout.write(values.json === true ? `${JSON.stringify(report)}\n` : reportText(report));
    return report.passed ? 0 : 1;
  });
}
