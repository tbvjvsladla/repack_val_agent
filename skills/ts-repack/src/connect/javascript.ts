// The blocks for a JavaScript original, and why one cannot be connected (references/engine.md section 10).
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, sep } from 'node:path';
import ts from 'typescript';
import { Sources } from '../lang/javascript/sources.ts';
import { functionOf, isAccessOf, isWrapper, isWritten, memberAssignment, propertyName } from '../lang/javascript/syntax.ts';
import { errorClasses } from './error-classes.ts';
import type { ThrownClass } from '../schema.ts';

/**
 * How one target gets the port: by assigning a local name, or through an export of `module.exports` (`key` null
 * is `module.exports` itself). `after` is the statement the block follows; without one it goes in front of the
 * first statement, since a function declaration has its value from there on.
 */
type Binding = { target: string; after?: ts.Statement } & (
  | { local: ts.Identifier; declaration: ts.Node }
  | { key: string | null }
  | { member: ts.PropertyAccessExpression; holder: ts.Identifier }
);

/** A block and the number of lines in front of it. */
export interface Block {
  line: number;
  body: string;
}

export type Plan = { problems: string[] } | { problems: []; blocks: Block[] };

/** `.mjs` and `.cjs` say what they are; a `.js` file does by its syntax, else by its `package.json`. */
function isModule(path: string, source: ts.SourceFile): boolean {
  if (extname(path) !== '.js') {
    return extname(path) === '.mjs';
  }
  const syntax = source.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) ||
      ts.isExportDeclaration(statement) ||
      ts.isExportAssignment(statement) ||
      (ts.canHaveModifiers(statement) &&
        ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true),
  );
  if (syntax) {
    return true;
  }
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    const manifest = join(folder, 'package.json');
    if (existsSync(manifest)) {
      return (JSON.parse(readFileSync(manifest, 'utf8')) as { type?: unknown }).type === 'module';
    }
    if (folder === dirname(folder)) {
      return false;
    }
  }
}

const statementOf = (node: ts.Node): ts.Statement =>
  ts.findAncestor(node, (inside) => ts.isSourceFile(inside.parent)) as ts.Statement;

function bindingOf(sources: Sources, source: ts.SourceFile, target: string, esm: boolean): Binding | string {
  const node = sources.target(source, target);
  if (node === undefined || ts.isSourceFile(node) || node.getSourceFile() !== source) {
    return `${target} is not declared in the file it is exported from`;
  }
  if (ts.isFunctionDeclaration(node)) {
    return node.name === undefined
      ? `${target} has no name that could be assigned`
      : { target, local: node.name, declaration: node };
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    const scope = ts.getCombinedNodeFlags(node) & ts.NodeFlags.BlockScoped;
    return scope === ts.NodeFlags.Let || scope === 0
      ? { target, local: node.name, declaration: node, after: statementOf(node) }
      : `${target} is a const, which cannot be assigned`;
  }
  const put = memberAssignment(node);
  if (put !== undefined) {
    return { target, member: put.left, holder: put.holder, after: put.statement };
  }
  if (!esm && functionOf(node) !== undefined) {
    if (!isPutOnExports(node)) {
      return `${target} is written into an object that the block could not replace it in: declare it as a function and list it by name`;
    }
    return { target, key: sources.exports(source).has(target) ? target : null, after: statementOf(node) };
  }
  return `${target} is exported as a value that is fixed when the file is loaded`;
}

/**
 * Whether the statement that writes a function inline also puts it on the exports, so that the block
 * after the statement finds it there: an object that is filled first and exported by name, or frozen,
 * would keep the original.
 */
function isPutOnExports(node: ts.Node): boolean {
  const property = ts.isPropertyAssignment(node.parent) ? node.parent : node;
  let written: ts.Node = ts.isObjectLiteralExpression(property.parent) ? property.parent : node;
  while (isWrapper(written.parent)) {
    written = written.parent;
  }
  const holder = written.parent;
  if (ts.isCallExpression(holder)) {
    const [first] = holder.arguments;
    return holder.expression.getText() === 'Object.assign' && first !== undefined && /^(module\.)?exports$/.test(first.getText());
  }
  return ts.isBinaryExpression(holder) && /^(module\.)?exports\b/.test(holder.left.getText());
}

/** `exports.x` or `module.exports.x` as `x`. */
function exportedKey(node: ts.Node): string | undefined {
  return (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
    isAccessOf(node, node.expression) &&
    /^(module\.)?exports$/.test(node.expression.getText())
    ? propertyName(node)
    : undefined;
}

/** Whether the node may give the member of a target another value. */
function givesMember(sources: Sources, node: ts.Node, binding: Extract<Binding, { member: unknown }>): boolean {
  const holder = sources.declarationOf(binding.holder);
  const isHolder = (name: ts.Node): boolean => ts.isIdentifier(name) && sources.declarationOf(name) === holder;
  if (ts.isCallExpression(node) && node.expression.getText() === 'Object.assign') {
    return node.arguments[0] !== undefined && isHolder(node.arguments[0]);
  }
  if (!(ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) || !isWritten(node) || !isHolder(node.expression)) {
    return false;
  }
  const name = propertyName(node);
  return name === undefined || name === binding.member.name.text;
}

/** The places that give the name of a target another value than the one the block replaces. */
function otherValues(sources: Sources, source: ts.SourceFile, binding: Binding): ts.Node[] {
  const found: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if ('local' in binding) {
      const same = ts.isIdentifier(node) && node.text === binding.local.text && sources.declarationOf(node) === binding.declaration;
      if (same && isWritten(node)) {
        found.push(node);
      }
      const declares =
        (ts.isVariableDeclaration(node) && node.initializer !== undefined) || ts.isClassDeclaration(node);
      if (declares && node !== binding.declaration && node.name && ts.isIdentifier(node.name)) {
        if (node.name.text === binding.local.text && ts.isSourceFile(statementOf(node).parent)) {
          const top = node.parent === source || node.parent.parent === statementOf(node);
          if (top) {
            found.push(node);
          }
        }
      }
    } else if ('member' in binding) {
      if (node !== binding.member && givesMember(sources, node, binding)) {
        found.push(node);
      }
    } else if (ts.isExpression(node) && (node.getText() === 'module.exports' || (binding.key !== null && exportedKey(node) === binding.key))) {
      const statement = binding.after as ts.Statement;
      // What an earlier top-level statement put there, the statement of the target replaces.
      const later = node.pos >= statement.end || (node.pos < statement.pos && ts.findAncestor(node, ts.isFunctionLike));
      if (later && isWritten(node)) {
        found.push(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const isInert = (node: ts.Expression): boolean =>
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  ts.isLiteralExpression(node) ||
  [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind);

/** Whether the rest of the declaring statement runs code, which could call the target before the block. */
function runsMore(binding: Binding): boolean {
  if (binding.after === undefined || !ts.isVariableStatement(binding.after)) {
    return false;
  }
  const { declarations } = binding.after.declarationList;
  const own = 'local' in binding ? declarations.indexOf(binding.declaration as ts.VariableDeclaration) : 0;
  return declarations.slice(own + 1).some((other) => other.initializer !== undefined && !isInert(other.initializer));
}

const lineEnds = (text: string): number => text.match(/\r\n|\r|\n/g)?.length ?? 0;

/** What may stand on a line besides a token. */
const TRIVIA = new Set([ts.SyntaxKind.WhitespaceTrivia, ts.SyntaxKind.SingleLineCommentTrivia, ts.SyntaxKind.MultiLineCommentTrivia]);

/**
 * The number of lines in front of the line that follows the position, when only spaces and comments are left on
 * the line of the position; `undefined` when something else follows there. A comment over several lines takes
 * the line it ends on with it.
 */
function linesThrough(text: string, position: number): number | undefined {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  scanner.resetTokenState(position);
  let token = scanner.scan();
  while (TRIVIA.has(token)) {
    token = scanner.scan();
  }
  if (token === ts.SyntaxKind.EndOfFileToken) {
    return lineEnds(text) + 1;
  }
  // U+2028 and U+2029 end a line of the language and not one of the file, so no block fits there.
  return token === ts.SyntaxKind.NewLineTrivia && /^[\r\n]/.test(scanner.getTokenText())
    ? lineEnds(text.slice(0, scanner.getTokenEnd()))
    : undefined;
}

/** The line in front of the first statement: after a `#!` line and the directives. */
function topLine(source: ts.SourceFile): number | undefined {
  let end = source.text.startsWith('#!') ? source.text.search(/[\r\n]|$/) : 0;
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) {
      break;
    }
    end = statement.end;
  }
  return end === 0 ? 0 : linesThrough(source.text, end);
}

/** The relative specifier from the file at `path` to another. Node reads the specifier of an import as a URL. */
function specifierOf(esm: boolean, path: string, to: string): string {
  const way = relative(dirname(path), to).split(sep).join('/');
  const from = way.startsWith('.') ? way : `./${way}`;
  return JSON.stringify(esm ? from.split('/').map(encodeURIComponent).join('/') : from);
}

function assignment(binding: Binding, classes: Map<string, string>): string {
  const listed = [...classes].map(([kind, expression]) => `${JSON.stringify(kind)}: ${expression}`);
  const given = listed.length === 0 ? '' : `, () => ({ ${listed.join(', ')} })`;
  const port = `__tsrepack.${binding.target}`;
  if ('member' in binding) {
    const member = binding.member.getText();
    return `${member} = __tsrepack_engine.wrap(${member}, ${port}${given});`;
  }
  return 'local' in binding
    ? `${binding.local.text} = __tsrepack_engine.wrap(${binding.local.text}, ${port}${given});`
    : `__tsrepack_engine.swap(module, ${JSON.stringify(binding.key)}, ${port}${given});`;
}

export interface Connection {
  root: string;
  files: string[];
  file: string;
  targets: string[];
  /** The classes of the errors `record` saw, by the name they carry. */
  kinds: Record<string, ThrownClass[]>;
  /** The lines `coverage` leaves out, by file. */
  excluded: Record<string, number[]>;
  /** The real file that gets the blocks, the real `port.ts` and the path of `<unit>/connect.ts`. */
  path: string;
  port: string;
  connect: string;
}

export function planJavaScript(connection: Connection): Plan {
  const { file, path, targets } = connection;
  const sources = new Sources(connection.root, connection.files);
  const source = sources.files.get(file) as ts.SourceFile;
  if (source.text.includes('__tsrepack')) {
    return { problems: ['the file already uses the name __tsrepack'] };
  }
  const esm = isModule(path, source);
  const bindings: Binding[] = [];
  const problems: string[] = [];
  for (const target of targets) {
    const found = bindingOf(sources, source, target, esm);
    if (typeof found === 'string') {
      problems.push(found);
      continue;
    }
    if ('local' in found && bindings.some((other) => 'local' in other && other.declaration === found.declaration)) {
      problems.push(`two targets are the one function ${found.local.text}`);
      continue;
    }
    for (const node of otherValues(sources, source, found)) {
      problems.push(`line ${sources.lineOf(node)}: ${target} is given another value here`);
    }
    if (runsMore(found)) {
      problems.push(`line ${sources.lineOf(found.after as ts.Node)}: the statement that declares ${target} goes on to run code`);
    }
    bindings.push(found);
  }
  const { classes, problems: unreachable } = errorClasses(sources, source, connection.kinds, connection.excluded);
  problems.push(...unreachable);

  const lines = new Map<number, string[]>();
  for (const binding of bindings) {
    const line = binding.after === undefined ? topLine(source) : linesThrough(source.text, binding.after.end);
    if (line === undefined) {
      const at = binding.after ?? source;
      problems.push(`line ${sources.lineOf(at, binding.after?.end ?? 0)}: a statement follows on the same line, so no block fits after ${binding.target}`);
      continue;
    }
    lines.set(line, [...(lines.get(line) ?? []), assignment(binding, classes)]);
  }
  if (problems.length > 0) {
    return { problems };
  }
  const port = specifierOf(esm, path, connection.port);
  const engine = specifierOf(esm, path, connection.connect);
  const load = esm
    ? `import * as __tsrepack from ${port};\nimport * as __tsrepack_engine from ${engine};`
    : `const __tsrepack = require(${port}), __tsrepack_engine = require(${engine});`;
  const blocks = [...lines]
    .toSorted(([a], [b]) => a - b)
    .map(([line, assignments], index) => ({
      line,
      // The `;` ends whatever statement stands in front without one.
      body: `;${index === 0 ? `${load}\n` : ''}${assignments.join('\n')}\n`,
    }));
  return { problems: [], blocks };
}

/** `<unit>/connect.ts`: what the blocks call, so that the connected files need nothing of the skill folder. */
export function connectModule(): string {
  const wrap = readFileSync(new URL('wrap.ts', import.meta.url), 'utf8');
  return `// Written by ts-repack enable. The original files of the unit import it from their marker blocks.\n${wrap}`;
}

/** The syntax errors of a text that is about to be written. */
export function syntaxProblems(path: string, text: string): string[] {
  const { diagnostics = [] } = ts.transpileModule(text, {
    fileName: path,
    reportDiagnostics: true,
    compilerOptions: { allowJs: true, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
  });
  return diagnostics.map((found) => `the file with the block does not parse: ${ts.flattenDiagnosticMessageText(found.messageText, '\n')}`);
}
