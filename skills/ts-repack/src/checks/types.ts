// The type check of references/engine.md section 9.2: the compiler on the port with the engine's
// options, the assignment of each export to the function type its declaration gives, and the replacement rule.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { parseUnit, tsTypeOf, type Target, type Unit } from '../schema.ts';
import { returnShape, type ReturnShape } from './async.ts';
import { portFiles } from './files.ts';
import { REPLACEMENT_MESSAGE, textReplacements } from './replacement.ts';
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
function functionType(target: Target, shape: ReturnShape): string | undefined {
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
  const returns = { value, promise: `Promise<${value}>`, mixed: `${value} | Promise<${value}>` }[shape];
  return `(${params.join(', ')}) => ${returns}`;
}

/** One line per target, so that a diagnostic's line says which target it is about. */
function assignments(shapes: ReturnShape[], unit: Unit): string {
  const lines = unit.targets.map((target, index) => {
    const type = functionType(target, shapes[index] as ReturnShape);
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

function exportOf(program: ts.Program, port: ts.SourceFile, name: string): ts.Symbol | undefined {
  const checker = program.getTypeChecker();
  const module = checker.getSymbolAtLocation(port);
  const exported = module === undefined ? [] : checker.getExportsOfModule(module);
  return exported.find((symbol) => symbol.name === name);
}

/** The line in `port.ts` that declares the export, or the first line if it has none. */
function exportLine(program: ts.Program, port: ts.SourceFile, name: string): number {
  const declaration = exportOf(program, port, name)?.declarations?.find((node) => node.getSourceFile() === port);
  return declaration === undefined ? 1 : port.getLineAndCharacterOfPosition(declaration.getStart()).line + 1;
}

/**
 * Whether the export can return a promise. Assignability does not show it: a function that returns a
 * promise is assignable to one that returns `void` or an empty record.
 */
function returnsThenable(program: ts.Program, port: ts.SourceFile, name: string): boolean {
  const checker = program.getTypeChecker();
  let symbol = exportOf(program, port, name);
  if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
    symbol = checker.getAliasedSymbol(symbol);
  }
  if (symbol === undefined) {
    return false;
  }
  const isThenable = (type: ts.Type): boolean => {
    const known = checker.getBaseConstraintOfType(type) ?? type;
    if (known.isUnion()) {
      return known.types.some(isThenable);
    }
    const then = checker.getPropertyOfType(known, 'then');
    return then !== undefined && checker.getTypeOfSymbolAtLocation(then, port).getCallSignatures().length > 0;
  };
  const signatures = checker.getTypeOfSymbolAtLocation(symbol, port).getCallSignatures();
  return signatures.some((signature) => isThenable(signature.getReturnType()));
}

/** Lists the type errors of the port in `<dir>/src`, against `<dir>/unit.json` when there is one. */
export function checkTypes(options: {
  dir: string;
  dependencies: Dependency[];
  /** Whether the port may replace by a text made at run time, as its original does. */
  replacesText?: boolean;
  /** Told the files that were looked at. */
  seen?: (files: string[]) => void;
}): Diagnostic[] {
  // Declared dependencies resolve from the unit's `node_modules`, as they do when the port runs.
  const dir = resolve(options.dir);
  const files = portFiles(dir);
  const unitPath = join(dir, 'unit.json');
  const unit = existsSync(unitPath) ? parseUnit(JSON.parse(readFileSync(unitPath, 'utf8'))) : undefined;
  const virtual = join(dir, 'src', ASSIGNMENTS);
  const config = compilerOptions();
  const shapes = unit === undefined ? [] : unit.targets.map((target) => returnShape(dir, unit, target));
  const text = unit === undefined ? undefined : assignments(shapes, unit);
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
  options.seen?.(files.filter((path) => program.getSourceFile(path) !== undefined));
  [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()].forEach(addInPlace);
  for (const path of files) {
    const source = program.getSourceFile(path);
    if (source !== undefined) {
      [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)].forEach(addInPlace);
      const calls = options.replacesText === true ? [] : textReplacements(program.getTypeChecker(), source);
      for (const call of calls) {
        const line = source.getLineAndCharacterOfPosition(call.getStart()).line + 1;
        found.push({ file: relative(dir, path), line, message: REPLACEMENT_MESSAGE });
      }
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
    // Line 0 is the import, so target `index` is on line `index + 1`.
    const own = program
      .getSemanticDiagnostics(check)
      .filter((diagnostic) => check.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line === index + 1);
    const line = exportLine(program, port, target.name);
    for (const diagnostic of own) {
      add(diagnostic, 'src/port.ts', line, `target ${target.name}: `);
    }
    if (own.length === 0 && shapes[index] === 'value' && returnsThenable(program, port, target.name)) {
      const message = `target ${target.name}: returns a promise, but the original does not`;
      found.push({ file: 'src/port.ts', line, message });
    }
  }
  return found;
}
