// The source check of references/engine.md section 9.1, on the TypeScript AST of the port.
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { moduleStateChanges } from '../lang/javascript.ts';
import { STATE_ADVICE } from '../lang/types.ts';
import type { Decision } from '../schema.ts';
import { portFiles } from './files.ts';
import { checkGlobals, checkProcessImport, isProcessModule, type GlobalContext } from './globals.ts';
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

const words = (text: string): ReadonlySet<string> => new Set(text.split(' '));

/** The built-in modules a port may import, by profile; a subpath goes with its module. */
const UNIT_MODULES = words('assert buffer crypto events path querystring string_decoder url util');
const CLI_MODULES = words(`${[...UNIT_MODULES].join(' ')} fs os readline stream timers tty zlib`);
const ALLOWED_MODULES: Record<Profile, ReadonlySet<string>> = {
  unit: UNIT_MODULES,
  'app-cli': CLI_MODULES,
  'app-http': words(`${[...CLI_MODULES].join(' ')} http https net`),
};
const SUPPRESSION = /@ts-ignore|@ts-expect-error|@ts-nocheck|eslint-disable|oxlint-disable|biome-ignore/g;
const UNFINISHED_COMMENT = /\b(?:TODO|FIXME)\b|\b(?:todo|fixme):/g;
const UNFINISHED_ERROR = /\b[Nn]ot[ _-]?(?:yet[ _-])?[Ii]mplemented|NotImplemented|\b[Uu]nimplemented|\bTODO\b/;

/** What one port file is checked against. */
interface Context extends GlobalContext {
  root: string;
  profile: Profile;
  dependencies: ReadonlySet<string>;
  evidence: Evidence | undefined;
}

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

const isRelativeOrLocated = (specifier: string): boolean => /^(?:\.|\/|(?!node:)[a-z][a-z0-9+.-]+:)/i.test(specifier);

const isBuiltinSpecifier = (specifier: string): boolean => specifier.startsWith('node:') || isBuiltin(specifier);

/** Whether the built-in module is outside what the profile allows; `process` has rules of its own. */
function isForbiddenModule(context: Context, specifier: string): boolean {
  const name = specifier.replace(/^node:/, '').replace(/\/.*$/, '');
  return !isProcessModule(specifier) && !ALLOWED_MODULES[context.profile].has(name);
}

function checkSpecifier(context: Context, node: ts.Node, specifier: string, typeOnly: boolean): void {
  const at = node.getStart(context.source);
  if (isRelativeOrLocated(specifier)) {
    if (leavesUnit(context, specifier)) {
      context.report('outside-unit', at, `'${specifier}' is not a TypeScript file under src/`);
    }
  } else if (isBuiltinSpecifier(specifier)) {
    if (!typeOnly && isForbiddenModule(context, specifier)) {
      context.report('forbidden-module', at, `module '${specifier}' is not allowed`);
    }
  } else if (!context.dependencies.has(packageOf(specifier))) {
    context.report('undeclared-dependency', at, `'${specifier}' has no dependency decision`);
  }
}

/** `import()` may only load the port's own files; anything else gets the finding that says most. */
function checkDynamicImport(context: Context, node: ts.CallExpression): void {
  const [argument] = node.arguments;
  const specifier = argument !== undefined && ts.isStringLiteralLike(argument) ? argument.text : undefined;
  const judged =
    specifier !== undefined &&
    (isRelativeOrLocated(specifier) || (isBuiltinSpecifier(specifier) && isForbiddenModule(context, specifier)));
  if (judged) {
    checkSpecifier(context, node, specifier, false);
  } else {
    context.report('forbidden-global', node.getStart(context.source), 'import() may only load a file under src/');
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
      if (isProcessModule(specifier.text)) {
        context.report('forbidden-global', node.getStart(context.source), 'import = of the process module');
      }
    }
  } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    if (ts.isStringLiteral(node.argument.literal)) {
      checkSpecifier(context, node, node.argument.literal.text, true);
    }
  } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    checkDynamicImport(context, node);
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

/**
 * The `module-state` rule: a unit port keeps nothing between calls. An original that changes module state
 * is already rejected by `effects`, so no port that can pass has a reason to.
 */
function moduleStateFindings(root: string, files: string[], found: ReadonlyMap<string, Finding>): Finding[] {
  const changes = moduleStateChanges(
    root,
    files.map((file) => relative(root, file)),
  );
  return changes.flatMap(({ file, line, detail }) => {
    const path = join('src', file);
    // A changed built-in is reported as such.
    const reported = found.has(`${path}\0${line}\0forbidden-global`);
    return reported ? [] : [{ rule: 'module-state', file: path, line, message: `module state: ${detail}; ${STATE_ADVICE}` }];
  });
}

/** Lists the rule violations in `<dir>/src`, one per rule and line. */
export function checkSource(options: {
  dir: string;
  profile: Profile;
  dependencies: Dependency[];
  /** Told the files that were looked at. */
  seen?: (files: string[]) => void;
}): Finding[] {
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
  options.seen?.(sources.map((source) => source.fileName));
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
      app: options.profile !== 'unit',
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
  // A file that does not parse cannot be followed; `types` rejects it.
  if (options.profile === 'unit' && program.getSyntacticDiagnostics().length === 0) {
    for (const finding of moduleStateFindings(resolve(dir, 'src'), files, found)) {
      found.set(`${finding.file}\0${finding.line}\0module-state`, finding);
    }
  }
  return [...found.values()].toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}
