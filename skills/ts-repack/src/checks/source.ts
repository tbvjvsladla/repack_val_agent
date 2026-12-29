// The source check of references/engine.md section 9.1, on the TypeScript AST of the port.
import { isBuiltin } from 'node:module';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import type { Decision } from '../schema.ts';
import { portFiles } from './files.ts';
import { isRecordedTable, readEvidence, type Evidence } from './table.ts';

/** One violation of a rule. */
export interface Finding {
  rule: string;
  file: string;
  line: number;
  message: string;
}

/** What kind of port is checked; an app port may use the modules its interface needs. */
export type Profile = 'unit' | 'app-cli' | 'app-http';

/** A package the port may import. */
export type Dependency = Extract<Decision, { kind: 'dependency' }>;

const FORBIDDEN_MODULES: ReadonlySet<string> = new Set(
  'child_process worker_threads vm cluster net tls dns http https http2 dgram module inspector fs'.split(' '),
);
const ALLOWED_MODULES: Record<Profile, ReadonlySet<string>> = {
  unit: new Set(),
  'app-cli': new Set(['fs']),
  'app-http': new Set(['fs', 'http', 'https', 'net']),
};
const FORBIDDEN_GLOBALS: ReadonlySet<string> = new Set(['eval', 'Function', 'fetch', 'WebSocket', 'require']);
/** Members of `process` that load modules or reach into the runtime. */
const FORBIDDEN_MEMBERS: ReadonlySet<string> = new Set(['getBuiltinModule', 'binding', '_linkedBinding', 'mainModule']);
const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(['globalThis', 'global']);
const SUPPRESSION = /@ts-ignore|@ts-expect-error|@ts-nocheck|eslint-disable|oxlint-disable|biome-ignore/g;
const UNFINISHED_COMMENT = /\b(?:TODO|FIXME)\b|\b(?:todo|fixme):/g;
const UNFINISHED_ERROR = /\b[Nn]ot[ _-]?(?:yet[ _-])?[Ii]mplemented|NotImplemented|\b[Uu]nimplemented|\bTODO\b/;

/** What one port file is checked against. */
interface Context {
  source: ts.SourceFile;
  checker: ts.TypeChecker;
  sources: ReadonlySet<ts.SourceFile>;
  root: string;
  profile: Profile;
  dependencies: ReadonlySet<string>;
  evidence: Evidence | undefined;
  report: (rule: string, position: number, message: string) => void;
}

const isProcessModule = (specifier: string): boolean => specifier === 'process' || specifier === 'node:process';

function packageOf(specifier: string): string {
  return specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/');
}

/** Whether a relative, absolute or URL specifier names something else than a TypeScript file under `src`. */
function leavesUnit(context: Context, specifier: string): boolean {
  if (!specifier.startsWith('.') || /%2f|%5c/i.test(specifier)) {
    return true;
  }
  const path = fileURLToPath(new URL(specifier, pathToFileURL(context.source.fileName)));
  return !path.startsWith(context.root + sep) || !/\.[mc]?ts$/.test(path);
}

function checkSpecifier(context: Context, node: ts.Node, specifier: string, typeOnly: boolean): void {
  const at = node.getStart(context.source);
  if (/^(?:\.|\/|(?!node:)[a-z][a-z0-9+.-]+:)/i.test(specifier)) {
    if (leavesUnit(context, specifier)) {
      context.report('outside-unit', at, `'${specifier}' is not a TypeScript file under src/`);
    }
  } else if (specifier.startsWith('node:') || isBuiltin(specifier)) {
    const name = specifier.replace(/^node:/, '').replace(/\/.*$/, '');
    if (!typeOnly && FORBIDDEN_MODULES.has(name) && !ALLOWED_MODULES[context.profile].has(name)) {
      context.report('forbidden-module', at, `module '${specifier}' is not allowed`);
    }
  } else if (!context.dependencies.has(packageOf(specifier))) {
    context.report('undeclared-dependency', at, `'${specifier}' has no dependency decision`);
  }
}

/** Reports forbidden members taken from the `process` module by name. */
function checkProcessImport(context: Context, node: ts.ImportDeclaration | ts.ExportDeclaration): void {
  const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
  if (bindings === undefined || !(ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) {
    return;
  }
  for (const element of bindings.elements) {
    const name = (element.propertyName ?? element.name).text;
    if (FORBIDDEN_MEMBERS.has(name)) {
      context.report('forbidden-global', node.getStart(context.source), `process.${name} is not allowed`);
    }
  }
}

function checkImports(context: Context, node: ts.Node): void {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    const specifier = node.moduleSpecifier;
    if (specifier !== undefined && ts.isStringLiteral(specifier)) {
      const typeOnly = ts.isImportDeclaration(node)
        ? node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
        : node.isTypeOnly;
      checkSpecifier(context, node, specifier.text, typeOnly);
      if (isProcessModule(specifier.text)) {
        checkProcessImport(context, node);
      }
    }
  } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    const specifier = node.moduleReference.expression;
    if (ts.isStringLiteralLike(specifier)) {
      checkSpecifier(context, node, specifier.text, node.isTypeOnly);
    }
  } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    if (ts.isStringLiteral(node.argument.literal)) {
      checkSpecifier(context, node, node.argument.literal.text, true);
    }
  } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    const [specifier] = node.arguments;
    if (specifier !== undefined && ts.isStringLiteralLike(specifier)) {
      checkSpecifier(context, node, specifier.text, false);
    } else {
      context.report('forbidden-global', node.getStart(context.source), 'import() needs a literal specifier');
    }
  }
}

function isAmbient(declaration: ts.Node): boolean {
  if (declaration.getSourceFile().isDeclarationFile) {
    return true;
  }
  for (let node = declaration; !ts.isSourceFile(node); node = node.parent) {
    if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) {
      return true;
    }
  }
  return false;
}

/** Whether the identifier reads a binding, as opposed to naming a member or a declaration. */
function isValueReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isShorthandPropertyAssignment(parent)) {
    return true;
  }
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isQualifiedName(parent)) {
    return false;
  }
  if (ts.isLabeledStatement(parent) || ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) {
    return false;
  }
  if (ts.isBindingElement(parent) && parent.propertyName === node) {
    return false;
  }
  return !('name' in parent && parent.name === node);
}

/** The global the identifier reads, or `undefined` for a binding of the port's own. */
function globalName(context: Context, node: ts.Identifier): string | undefined {
  const symbol = ts.isShorthandPropertyAssignment(node.parent)
    ? context.checker.getShorthandAssignmentValueSymbol(node.parent)
    : context.checker.getSymbolAtLocation(node);
  const declarations = symbol?.declarations ?? [];
  for (const declaration of declarations) {
    // `import process from 'node:process'` and `import * as p from 'node:process'`.
    const importing = ts.isImportClause(declaration)
      ? declaration.parent
      : ts.isNamespaceImport(declaration)
        ? declaration.parent.parent
        : undefined;
    const specifier = importing?.moduleSpecifier;
    if (specifier !== undefined && ts.isStringLiteral(specifier) && isProcessModule(specifier.text)) {
      return 'process';
    }
  }
  const own = declarations.some((d) => context.sources.has(d.getSourceFile()) && !isAmbient(d));
  return own ? undefined : node.text;
}

/**
 * Checks how `process` or the global object is used: only static members that are not forbidden
 * may be read, so neither can be passed around to reach them indirectly.
 */
function checkHolder(context: Context, node: ts.Expression, name: string): void {
  const parent = node.parent;
  if (ts.isTypeOfExpression(parent)) {
    return;
  }
  let member: string | undefined;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
    member = parent.name.text;
  } else if (ts.isElementAccessExpression(parent) && parent.expression === node) {
    member = ts.isStringLiteralLike(parent.argumentExpression) ? parent.argumentExpression.text : undefined;
  }
  const at = node.getStart(context.source);
  if (member === undefined) {
    context.report('forbidden-global', at, `${name} may only be used through a named member`);
  } else if (name === 'process' ? FORBIDDEN_MEMBERS.has(member) : FORBIDDEN_GLOBALS.has(member)) {
    context.report('forbidden-global', at, `${name}.${member} is not allowed`);
  } else if (name !== 'process' && (member === 'process' || GLOBAL_OBJECTS.has(member))) {
    checkHolder(context, parent as ts.Expression, member);
  }
}

function memberName(node: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text;
  }
  return ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
    ? node.argumentExpression.text
    : undefined;
}

function checkGlobals(context: Context, node: ts.Node): void {
  if (ts.isCallExpression(node) && memberName(node.expression) === 'constructor') {
    context.report('forbidden-global', node.getStart(context.source), 'calling .constructor generates code');
  }
  if (!ts.isIdentifier(node) || !isValueReference(node)) {
    return;
  }
  const name = globalName(context, node);
  if (name === undefined) {
    return;
  }
  if (FORBIDDEN_GLOBALS.has(name)) {
    context.report('forbidden-global', node.getStart(context.source), `${name} is not allowed`);
  } else if (name === 'process' || GLOBAL_OBJECTS.has(name)) {
    checkHolder(context, node, name);
  }
}

/** The type an `as` or angle-bracket assertion asserts, looking through parentheses. */
function assertedKind(node: ts.Expression): ts.SyntaxKind | undefined {
  if (ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) {
    return assertedKind(node.expression);
  }
  return ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ? node.type.kind : undefined;
}

function checkAssertion(context: Context, node: ts.Node): void {
  if (!ts.isAsExpression(node) && !ts.isTypeAssertionExpression(node)) {
    return;
  }
  const through = assertedKind(node.expression);
  const doubled = through === ts.SyntaxKind.UnknownKeyword || through === ts.SyntaxKind.NeverKeyword;
  // A lone `as never` fits any position, so it is a way through by itself.
  const lone =
    node.type.kind === ts.SyntaxKind.NeverKeyword &&
    !ts.isAsExpression(node.parent) &&
    !ts.isTypeAssertionExpression(node.parent);
  if (doubled || lone) {
    context.report('double-assertion', node.getStart(context.source), 'assertion through unknown or never');
  }
}

function isUnfinished(statement: ts.Statement): boolean {
  if (!ts.isThrowStatement(statement)) {
    return false;
  }
  const thrown = statement.expression;
  if (!ts.isNewExpression(thrown) && !ts.isCallExpression(thrown)) {
    return false;
  }
  const texts = [thrown.expression, ...(thrown.arguments ?? [])].map((part) => part.getText());
  return texts.some((text) => UNFINISHED_ERROR.test(text));
}

function checkBodies(context: Context, node: ts.Node): void {
  const at = node.getStart(context.source);
  if (ts.isFunctionLike(node) && 'body' in node && node.body !== undefined && ts.isBlock(node.body)) {
    const [first, ...rest] = node.body.statements;
    if (first === undefined) {
      context.report('stub', at, 'empty function body');
    } else if (rest.length === 0 && isUnfinished(first)) {
      context.report('stub', at, 'the function only throws "not implemented"');
    }
  }
  if (ts.isCatchClause(node) && node.block.statements.length === 0) {
    context.report('empty-catch', at, 'catch without statements');
  }
}

function checkNode(context: Context, node: ts.Node): void {
  if (node.kind === ts.SyntaxKind.AnyKeyword) {
    context.report('any', node.getStart(context.source), 'the any type');
  }
  checkImports(context, node);
  checkAssertion(context, node);
  checkBodies(context, node);
  if (context.evidence !== undefined && isRecordedTable(node, context.evidence)) {
    context.report('recorded-table', node.getStart(context.source), 'a table of recorded answers');
  }
}

/** Walks the tree; globals are looked up only outside types, where a name is a value. */
function walk(context: Context, node: ts.Node, inType: boolean): void {
  checkNode(context, node);
  // `class A extends Function` reads a value although the clause is a type node.
  const isType = inType || (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node));
  if (!isType) {
    checkGlobals(context, node);
  }
  const typeOnly = ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node);
  ts.forEachChild(node, (child) => walk(context, child, isType || typeOnly));
}

/** Every comment of the file, each once, with its position. */
function commentsOf(source: ts.SourceFile): ts.CommentRange[] {
  const found = new Map<number, ts.CommentRange>();
  const visit = (node: ts.Node): void => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) {
      return;
    }
    const ranges = [
      ...(ts.getLeadingCommentRanges(source.text, node.pos) ?? []),
      ...(ts.getTrailingCommentRanges(source.text, node.end) ?? []),
    ];
    for (const range of ranges) {
      found.set(range.pos, range);
    }
    node.getChildren(source).forEach(visit);
  };
  visit(source);
  return [...found.values()];
}

function checkComments(context: Context): void {
  for (const { pos, end } of commentsOf(context.source)) {
    const text = context.source.text.slice(pos, end);
    for (const match of text.matchAll(SUPPRESSION)) {
      context.report('suppression', pos + match.index, `${match[0]} suppresses a check`);
    }
    for (const match of text.matchAll(UNFINISHED_COMMENT)) {
      context.report('stub', pos + match.index, `unfinished work: ${match[0]}`);
    }
  }
}

function checkReferencePaths(context: Context): void {
  for (const reference of context.source.referencedFiles) {
    const path = resolve(dirname(context.source.fileName), reference.fileName);
    if (!path.startsWith(context.root + sep)) {
      context.report('outside-unit', reference.pos, `reference to '${reference.fileName}' leaves src/`);
    }
  }
}

/** Lists the rule violations in `<dir>/src`, one per rule and line. */
export function checkSource(options: { dir: string; profile: Profile; dependencies: Dependency[] }): Finding[] {
  const dir = resolve(options.dir);
  const files = portFiles(dir);
  const program = ts.createProgram(files, {
    allowImportingTsExtensions: true,
    noEmit: true,
    noLib: true,
    noResolve: true,
    target: ts.ScriptTarget.ESNext,
    types: [],
  });
  const sources = files.flatMap((file) => program.getSourceFile(file) ?? []);
  // The recorded cases of an app are commands or requests, not arguments and results.
  const evidence = options.profile === 'unit' ? readEvidence(dir) : undefined;
  const found = new Map<string, Finding>();
  for (const source of sources) {
    const file = relative(dir, source.fileName);
    const context: Context = {
      source,
      checker: program.getTypeChecker(),
      sources: new Set(sources),
      root: resolve(dir, 'src'),
      profile: options.profile,
      dependencies: new Set(options.dependencies.map((dependency) => dependency.name)),
      evidence,
      report: (rule, position, message) => {
        const line = source.getLineAndCharacterOfPosition(position).line + 1;
        found.set(`${file}\0${line}\0${rule}`, { rule, file, line, message });
      },
    };
    walk(context, source, false);
    checkComments(context);
    checkReferencePaths(context);
  }
  return [...found.values()].toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}
