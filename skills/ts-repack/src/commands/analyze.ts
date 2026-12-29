// `analyze <source-root> [--file <rel>]... [--json]`: lists the functions of the original; writes nothing.
import { readdirSync } from 'node:fs';
import { extname, join, normalize, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { getRecorder } from '../lang/index.ts';
import type { AnalyzedFunction } from '../lang/types.ts';
import { asPrecondition } from '../original.ts';
import { tsTypeOf, type Language } from '../schema.ts';
import { PreconditionError, withCleanSource } from '../unit.ts';
import { command, onlyArgument } from './shared.ts';

const LANGUAGES = new Map<string, Language>([
  ['.py', 'python'],
  ['.js', 'javascript'],
  ['.mjs', 'javascript'],
  ['.cjs', 'javascript'],
  ['.go', 'go'],
]);

/** The language a source file is written in, told by its extension. */
export function languageOf(file: string): Language {
  const language = LANGUAGES.get(extname(file));
  if (language === undefined) {
    throw new PreconditionError(`${file}: only .py, .js, .mjs, .cjs and .go originals can be ported`);
  }
  return language;
}

/** Every original under the root that a recorder reads, without dependencies, hidden folders and Go tests. */
function sourceFiles(root: string): string[] {
  const walk = (folder: string): string[] =>
    readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
      const path = join(folder, entry.name);
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        return [];
      }
      if (entry.isDirectory()) {
        return walk(path);
      }
      const readable = entry.isFile() || entry.isSymbolicLink();
      const supported = LANGUAGES.has(extname(entry.name)) && !entry.name.endsWith('_test.go');
      return readable && supported ? [relative(root, path)] : [];
    });
  return walk(root).toSorted();
}

/** The functions of the files, each language through its recorder. */
export async function analyzeFiles(root: string, files: string[]): Promise<AnalyzedFunction[]> {
  const languages = [...new Set(files.map(languageOf))];
  const found: AnalyzedFunction[] = [];
  for (const language of languages) {
    const own = files.filter((file) => languageOf(file) === language);
    const functions = await asPrecondition(async () => {
      const recorder = await getRecorder(language);
      return withCleanSource(root, own, (clean) => recorder.analyze(clean, own));
    });
    found.push(...functions);
  }
  return found;
}

function line({ file, line: number, name, params, returns, unsupported }: AnalyzedFunction): string {
  const list = params.map((param) => `${param.name}: ${param.type === null ? '?' : tsTypeOf(param.type)}`);
  const signature = `${name}(${list.join(', ')}) => ${returns === null ? '?' : tsTypeOf(returns)}`;
  return `${file}:${number} ${signature}${unsupported === null ? '' : ` [unsupported: ${unsupported}]`}\n`;
}

export async function run(argv: string[]): Promise<number> {
  return command(async () => {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { file: { type: 'string', multiple: true }, json: { type: 'boolean' } },
    });
    const root = resolve(onlyArgument(positionals, 'analyze <source-root> [--file <rel>]... [--json]'));
    const functions = await analyzeFiles(root, values.file?.map((file) => normalize(file)) ?? sourceFiles(root));
    if (values.json === true) {
      process.stdout.write(`${JSON.stringify({ functions })}\n`);
    } else {
      process.stdout.write(functions.map(line).join(''));
    }
    return 0;
  });
}
