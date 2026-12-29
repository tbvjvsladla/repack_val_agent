import { existsSync } from 'node:fs';

// The command list of references/engine.md section 12.
const COMMANDS = [
  'doctor',
  'analyze',
  'bridge',
  'record',
  'diff',
  'gate',
  'drift',
  'enable',
  'disable',
  'app record',
  'app gate',
];

const USAGE = `usage: ts-repack <command> [arguments]\ncommands:\n${COMMANDS.map((name) => `  ${name}\n`).join('')}`;

interface CommandModule {
  run(argv: string[]): Promise<number>;
}

async function main(argv: string[]): Promise<number> {
  const [first, second] = argv;
  if (first === undefined) {
    process.stderr.write(USAGE);
    return 2;
  }
  const isApp = first === 'app' && second !== undefined;
  const name = isApp ? `app ${second}` : first;
  if (!COMMANDS.includes(name)) {
    process.stderr.write(`unknown command: ${name}\n${USAGE}`);
    return 2;
  }
  const file = new URL(`commands/${name.replace(' ', '-')}.ts`, import.meta.url);
  if (!existsSync(file)) {
    process.stderr.write(`not implemented: ${name}\n`);
    return 2;
  }
  // Section 12 requires every command module to export run(argv): Promise<number>.
  const command = (await import(file.href)) as CommandModule;
  return command.run(argv.slice(isApp ? 2 : 1));
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error: unknown) {
  process.stderr.write(`internal error: ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 3;
}
