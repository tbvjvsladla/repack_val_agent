// `bridge <source-root> --out <dir> --unit <name> --file <rel>...`: the folder of a new unit with
// `unit.json`, `package.json`, a port stub and an editor's `tsconfig.json` (references/engine.md section 12).
import { existsSync, readFileSync } from 'node:fs';
import { join, normalize, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isAsyncTarget } from '../checks/async.ts';
import type { AnalyzedFunction } from '../lang/types.ts';
import { parseUnit, tsTypeOf, type Language, type TypeDecl, type Unit } from '../schema.ts';
import { checkSourcePaths, PreconditionError, writeAtomic } from '../unit.ts';
import { analyzeFiles, languageOf } from './analyze.ts';
import { command, onlyArgument } from './shared.ts';

const USAGE =
  'bridge <source-root> --out <dir> --unit <name> --file <rel>... [--target <name>]... [--language <language>]';

/** Names a TypeScript module cannot declare as they are. */
const RESERVED = new Set(
  (
    'arguments await break case catch class const continue debugger default delete do else enum eval export ' +
    'extends false finally for function if implements import in instanceof interface let new null package ' +
    'private protected public return static super switch this throw true try typeof var void while with yield'
  ).split(' '),
);

const written = (decl: TypeDecl | null): string => (decl === null ? 'unknown' : tsTypeOf(decl));

/** A function of the stub that fails until it is ported; `source` rejects it as a stub. */
function stub(found: AnalyzedFunction, async: boolean): string {
  const params = found.params.map(({ name, type, optional }) => {
    const local = RESERVED.has(name) ? `${name}_` : name;
    return `${local}: ${written(type)}${optional ? ' | undefined' : ''}`;
  });
  const value = found.returns?.kind === 'undefined' ? 'void' : written(found.returns);
  const returns = async ? `Promise<${value}>` : value;
  const reserved = RESERVED.has(found.name);
  const local = reserved ? `${found.name}_` : found.name;
  const declaration = `function ${local}(${params.join(', ')}): ${returns} {\n  throw new Error('not implemented');\n}\n`;
  return reserved ? `${declaration}export { ${local} as ${found.name} };\n` : `export ${declaration}`;
}

function chosen(functions: AnalyzedFunction[], wanted: string[] | undefined): AnalyzedFunction[] {
  const found = (wanted ?? []).map((name) => {
    const target = functions.find((entry) => entry.name === name && entry.unsupported === null);
    if (target === undefined) {
      const why = functions.find((entry) => entry.name === name)?.unsupported ?? 'no such function';
      throw new PreconditionError(`cannot port ${name}: ${why}`);
    }
    return target;
  });
  const targets = wanted === undefined ? functions.filter((entry) => entry.unsupported === null) : found;
  if (targets.length === 0) {
    throw new PreconditionError('there is no function that can be ported');
  }
  const names = targets.map((entry) => entry.name);
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) {
    throw new PreconditionError(`two targets are named ${repeated}; make one unit for each file`);
  }
  return targets;
}

function languageFor(files: string[], asked: string | undefined): Language {
  const languages = [...new Set(files.map(languageOf))];
  const [language] = languages;
  if (language === undefined || languages.length > 1) {
    throw new PreconditionError('a unit takes source files of exactly one language');
  }
  if (asked !== undefined && asked !== language) {
    throw new PreconditionError(`--language ${asked} does not fit the ${language} files`);
  }
  return language;
}

/** The `tsconfig.json` of a new unit, for editors only. */
function editorConfig(): string {
  const config = {
    compilerOptions: {
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      noEmit: true,
      target: 'esnext',
      module: 'nodenext',
      allowImportingTsExtensions: true,
      erasableSyntaxOnly: true,
      verbatimModuleSyntax: true,
    },
    include: ['src/**/*.ts'],
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

export async function run(argv: string[]): Promise<number> {
  return command(async () => {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        out: { type: 'string' },
        unit: { type: 'string' },
        file: { type: 'string', multiple: true },
        target: { type: 'string', multiple: true },
        language: { type: 'string' },
      },
    });
    const root = resolve(onlyArgument(positionals, USAGE));
    const { out, unit: name } = values;
    const files = values.file?.map((file) => normalize(file));
    if (out === undefined || name === undefined || files === undefined) {
      throw new PreconditionError(`usage: ts-repack ${USAGE}`);
    }
    checkSourcePaths(files);
    const language = languageFor(files, values.language);
    const dir = resolve(out, name);
    if (existsSync(join(dir, 'unit.json'))) {
      throw new PreconditionError(`${join(dir, 'unit.json')} exists; it is not overwritten`);
    }
    const tsconfig = join(dir, 'tsconfig.json');
    const config = editorConfig();
    if (existsSync(tsconfig) && readFileSync(tsconfig, 'utf8') !== config) {
      throw new PreconditionError(`${tsconfig} exists with other content; it is not overwritten`);
    }
    const targets = chosen(await analyzeFiles(root, files), values.target);
    const content: Unit = {
      schema: 1,
      unit: name,
      language,
      source: { root: relative(dir, root) || '.', files },
      targets: targets.map(({ name: target, file, params, returns }) => ({ name: target, file, params, returns })),
      decisions: [],
    };
    // Refuses a bad unit name or file list before anything is written.
    parseUnit(JSON.parse(JSON.stringify(content)));

    writeAtomic(join(dir, 'unit.json'), `${JSON.stringify(content, null, 2)}\n`);
    if (!existsSync(join(dir, 'package.json'))) {
      writeAtomic(join(dir, 'package.json'), '{"private":true,"type":"module"}\n');
    }
    const port = join(dir, 'src', 'port.ts');
    if (!existsSync(port)) {
      const stubs = targets.map((found) =>
        stub(found, language === 'javascript' && isAsyncTarget(join(root, found.file), found.name)),
      );
      writeAtomic(port, stubs.join('\n'));
    }
    writeAtomic(tsconfig, config);
    process.stdout.write(`${dir}: ${targets.map((found) => found.name).join(', ')}\n`);
    return 0;
  });
}
