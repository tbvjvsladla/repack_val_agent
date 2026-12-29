// The type check of references/engine.md section 9.2: the compiler on the port with the engine's
// options, and the assignment of each export to the function type its declaration gives.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { parseUnit, tsTypeOf, type Target, type Unit } from '../schema.ts';
import { isAsyncTarget } from './async.ts';
import { portFiles } from './files.ts';
import type { Dependency } from './source.ts';

/** One error of the type check. */
export interface Diagnostic {
  file: string;
  line: number;
  message: string;
}

/** A file that exists only for the compiler; it assigns the exports to their declared types. */
const ASSIGNMENTS = '__ts_repack_assignments__.ts';

/** The fixed options; a unit's `tsconfig.json` is for editors and is not read. */
function compilerOptions(): ts.CompilerOptions {
  const nodeTypes = createRequire(import.meta.url).resolve('@types/node/package.json');
  return {
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    noEmit: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true,
    erasableSyntaxOnly: true,
    verbatimModuleSyntax: true,
    types: ['node'],
    typeRoots: [dirname(dirname(nodeTypes))],
  };
}

/** The function type a port's export must be assignable to, or `undefined` while a type is missing. */
function functionType(target: Target, async: boolean): string | undefined {
  const params: string[] = [];
  for (const [index, { type, optional }] of target.params.entries()) {
    if (type === null) {
      return undefined;
    }
    params.push(`a${index}: ${optional ? `(${tsTypeOf(type)}) | undefined` : tsTypeOf(type)}`);
  }
  if (target.returns === null) {
    return undefined;
  }
  const value = target.returns.kind === 'undefined' ? 'void' : tsTypeOf(target.returns);
  return `(${params.join(', ')}) => ${async ? `Promise<${value}>` : value}`;
}

/** One line per target, so that a diagnostic's line says which target it is about. */
function assignments(dir: string, unit: Unit): string {
  const lines = unit.targets.map((target, index) => {
    const async =
      unit.language === 'javascript' && isAsyncTarget(join(resolve(dir, unit.source.root), target.file), target.name);
    const type = functionType(target, async);
    return type === undefined ? '' : `export const t${index}: ${type} = port[${JSON.stringify(target.name)}];`;
  });
  return ["import * as port from './port.ts';", ...lines, ''].join('\n');
}

function hostWith(options: ts.CompilerOptions, path: string, text: string): ts.CompilerHost {
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (name) => name === path || fileExists.call(host, name);
  host.readFile = (name) => (name === path ? text : readFile.call(host, name));
  host.getSourceFile = (name, version, onError, create) =>
    name === path
      ? ts.createSourceFile(name, text, version, true)
      : getSourceFile.call(host, name, version, onError, create);
  return host;
}

/** The line in `port.ts` that declares the export, or the first line if it has none. */
function exportLine(program: ts.Program, port: ts.SourceFile, name: string): number {
  const checker = program.getTypeChecker();
  const module = checker.getSymbolAtLocation(port);
  const exported = module === undefined ? [] : checker.getExportsOfModule(module);
  const declaration = exported
    .find((symbol) => symbol.name === name)
    ?.declarations?.find((node) => node.getSourceFile() === port);
  return declaration === undefined ? 1 : port.getLineAndCharacterOfPosition(declaration.getStart()).line + 1;
}

/** Lists the type errors of the port in `<dir>/src`, against `<dir>/unit.json` when there is one. */
export function checkTypes(options: { dir: string; dependencies: Dependency[] }): Diagnostic[] {
  // Declared dependencies resolve from the unit's `node_modules`, as they do when the port runs.
  const dir = resolve(options.dir);
  const files = portFiles(dir);
  const unitPath = join(dir, 'unit.json');
  const unit = existsSync(unitPath) ? parseUnit(JSON.parse(readFileSync(unitPath, 'utf8'))) : undefined;
  const virtual = join(dir, 'src', ASSIGNMENTS);
  const config = compilerOptions();
  const text = unit === undefined ? undefined : assignments(dir, unit);
  const program = ts.createProgram(
    text === undefined ? files : [...files, virtual],
    config,
    text === undefined ? undefined : hostWith(config, virtual, text),
  );

  const found: Diagnostic[] = [];
  const add = (diagnostic: ts.Diagnostic, file: string, line: number, prefix = ''): void => {
    found.push({ file, line, message: prefix + ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n') });
  };
  const addInPlace = (diagnostic: ts.Diagnostic): void => {
    const { file, start } = diagnostic;
    if (file === undefined || start === undefined) {
      add(diagnostic, 'src', 1);
    } else {
      add(diagnostic, relative(dir, file.fileName), file.getLineAndCharacterOfPosition(start).line + 1);
    }
  };
  [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()].forEach(addInPlace);
  for (const path of files) {
    const source = program.getSourceFile(path);
    if (source !== undefined) {
      [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)].forEach(addInPlace);
    }
  }

  const check = unit === undefined ? undefined : program.getSourceFile(virtual);
  if (unit === undefined || check === undefined) {
    return found;
  }
  const port = program.getSourceFile(join(dir, 'src', 'port.ts'));
  if (port === undefined) {
    return [...found, { file: 'src/port.ts', line: 1, message: 'src/port.ts does not exist' }];
  }
  for (const [index, target] of unit.targets.entries()) {
    if (target.returns === null || target.params.some((param) => param.type === null)) {
      found.push({ file: 'unit.json', line: 1, message: `target ${target.name}: a type is not declared` });
      continue;
    }
    for (const diagnostic of program.getSemanticDiagnostics(check)) {
      // Line 0 is the import, so target `index` is on line `index + 1`.
      if (check.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line === index + 1) {
        add(diagnostic, 'src/port.ts', exportLine(program, port, target.name), `target ${target.name}: `);
      }
    }
  }
  return found;
}
