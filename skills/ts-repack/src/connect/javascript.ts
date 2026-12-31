// The block for a JavaScript original, and why one cannot be connected (references/engine.md section 10).
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, sep } from 'node:path';
import ts from 'typescript';
import { Sources } from '../lang/javascript/sources.ts';
import { functionOf, isAccessOf, isReference, isWrapper, propertyName } from '../lang/javascript/syntax.ts';

/** How one target gets the port: by assigning a local name, or a property of `module.exports`. */
type Binding = { target: string; local: string } | { target: string; property: string | null };

export type Plan = { problems: string[] } | { problems: []; body: string };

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

function bindingOf(sources: Sources, source: ts.SourceFile, target: string, esm: boolean): Binding | string {
  const node = sources.target(source, target);
  if (node === undefined || ts.isSourceFile(node) || node.getSourceFile() !== source) {
    return `${target} is not declared in the file it is exported from`;
  }
  if (ts.isFunctionDeclaration(node)) {
    return node.name === undefined
      ? `${target} has no name that could be assigned`
      : { target, local: node.name.text };
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    return (ts.getCombinedNodeFlags(node) & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Let ||
      (ts.getCombinedNodeFlags(node) & ts.NodeFlags.BlockScoped) === 0
      ? { target, local: node.name.text }
      : `${target} is a const, which cannot be assigned`;
  }
  if (!esm && functionOf(node) !== undefined) {
    return { target, property: sources.exports(source).has(target) ? target : null };
  }
  return `${target} is exported as a value that is fixed when the file is loaded`;
}

/** `exports.x` or `module.exports.x` as `x`. */
function exportedKey(node: ts.Node): string | undefined {
  return (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
    isAccessOf(node, node.expression) &&
    /^(module\.)?exports$/.test(node.expression.getText())
    ? propertyName(node)
    : undefined;
}

/**
 * Whether a CommonJS statement only puts the value on `module.exports`, which the block puts right
 * afterwards: `exports.x = f`, `module.exports = f` or `module.exports = { x: f }`.
 */
function onlyExports(node: ts.Identifier): boolean {
  let value: ts.Node = node;
  const holder = value.parent;
  if (
    (ts.isShorthandPropertyAssignment(holder) || (ts.isPropertyAssignment(holder) && holder.initializer === value)) &&
    ts.isObjectLiteralExpression(holder.parent)
  ) {
    value = holder.parent;
  }
  const assignment = value.parent;
  if (
    !ts.isBinaryExpression(assignment) ||
    assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
    assignment.right !== value ||
    !ts.isExpressionStatement(assignment.parent) ||
    !ts.isSourceFile(assignment.parent.parent)
  ) {
    return false;
  }
  const to = assignment.left.getText();
  return to === 'module.exports' || (value === node && exportedKey(assignment.left) !== undefined);
}

/** Whether a function is only kept by the code around it, so that the load does not run it. */
function isStored(node: ts.Node): boolean {
  if (ts.findAncestor(node.parent, (parent) => ts.isCallExpression(parent) || ts.isNewExpression(parent))) {
    return false;
  }
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isAccessor(node) || ts.isConstructorDeclaration(node)) {
    return true;
  }
  let outer = node;
  while (isWrapper(outer.parent)) {
    outer = outer.parent;
  }
  return !ts.isCallExpression(outer.parent) && !ts.isNewExpression(outer.parent);
}

const isExports = (node: ts.Node): boolean =>
  (ts.isIdentifier(node) && node.text === 'exports' && isReference(node)) ||
  (ts.isPropertyAccessExpression(node) && node.getText() === 'module.exports');

/** Whether the exports object goes somewhere that could call a function on it before the block. */
function handsOut(node: ts.Node): boolean {
  const { parent } = node;
  if (isAccessOf(parent, node as ts.Expression) || (ts.isBinaryExpression(parent) && parent.left === node)) {
    return false;
  }
  // What compiled ES modules do to mark themselves.
  return !(ts.isCallExpression(parent) && parent.expression.getText() === 'Object.defineProperty');
}

/** The top-level uses through which the load gets to a target before the block has run. */
function reached(sources: Sources, source: ts.SourceFile, bindings: Binding[]): string[] {
  const targets = new Set<ts.Node>();
  const keys = new Set<string>(bindings.map((binding) => binding.target));
  for (const binding of bindings) {
    const node = sources.target(source, binding.target) as ts.Node;
    targets.add(node);
  }
  const tainted = new Set(targets);
  const uses = (node: ts.Node): boolean =>
    (ts.isIdentifier(node) && isReference(node) && tainted.has(sources.declarationOf(node) as ts.Node)) ||
    keys.has(exportedKey(node) ?? '') ||
    ts.forEachChild(node, (child) => uses(child) || undefined) === true;

  // A declaration that uses a tainted name is one itself, and so is a name something tainted is put into.
  const spread = (node: ts.Node): void => {
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isVariableDeclaration(node)) && !tainted.has(node)) {
      if (uses(node)) {
        tainted.add(node);
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && uses(node.right)) {
      const key = exportedKey(node.left);
      if (key !== undefined) {
        keys.add(key);
      }
      let root: ts.Node = node.left;
      while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) {
        root = root.expression;
      }
      const declaration = ts.isIdentifier(root) ? sources.declarationOf(root) : undefined;
      if (root !== node.left && declaration?.getSourceFile() === source && !/^(module|exports)$/.test(root.getText())) {
        tainted.add(declaration);
      }
    }
    ts.forEachChild(node, spread);
  };
  for (let size = -1; size !== tainted.size + keys.size; ) {
    size = tainted.size + keys.size;
    spread(source);
  }

  const problems: string[] = [];
  const report = (node: ts.Node, what: string): void => {
    problems.push(`line ${sources.lineOf(node)}: top-level code ${what}`);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) && 'body' in node && isStored(node)) {
      return;
    }
    const key = exportedKey(node);
    const written = node.parent !== undefined && ts.isBinaryExpression(node.parent) && node.parent.left === node;
    if (key !== undefined && keys.has(key) && !written) {
      report(node, `reads ${node.getText()}, which would be the original function`);
    } else if (ts.isIdentifier(node) && isReference(node)) {
      const declaration = sources.declarationOf(node) as ts.Node;
      const isTarget = targets.has(declaration);
      const exporting = ts.isExportAssignment(node.parent) ? !isTarget : onlyExports(node);
      const own = (declaration as ts.NamedDeclaration | undefined)?.name === node;
      if (tainted.has(declaration) && !exporting && !own) {
        report(node, `uses ${node.text}, whose value would be the original function`);
      } else if ((node.text === 'eval' || node.text === 'Function') && declaration?.getSourceFile() !== source) {
        report(node, `uses ${node.text}`);
      }
    }
    if (isExports(node) && handsOut(node)) {
      report(node, 'hands out its exports as a whole');
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return problems;
}

/** The statements that give the targets the port, to be appended to the file at `path`. */
function body(esm: boolean, specifier: string, bindings: Binding[]): string {
  if (esm) {
    // Node reads the specifier of an import as a URL.
    const url = specifier.split('/').map(encodeURIComponent).join('/');
    const lines = bindings.flatMap((binding) => ('local' in binding ? [`${binding.local} = __tsrepack.${binding.target};`] : []));
    return `;\nimport * as __tsrepack from ${JSON.stringify(url)};\n${lines.join('\n')}\n`;
  }
  const lines = bindings.map((binding) => {
    const port = `__tsrepack.${binding.target}`;
    if ('local' in binding) {
      return `__tsrepackSwap(${binding.local}, (${binding.local} = ${port}));`;
    }
    return binding.property === null
      ? `module.exports = ${port};`
      : `__tsrepackSwap(module.exports[${JSON.stringify(binding.property)}], ${port});`;
  });
  return `;{
const __tsrepack = require(${JSON.stringify(specifier)});
// Every export that holds the old function gets the new one, or loading fails.
const __tsrepackSwap = (before, after) => {
  if (module.exports === before) {
    module.exports = after;
    return;
  }
  const exported = Object(module.exports);
  for (const key of Reflect.ownKeys(exported)) {
    if (Reflect.get(exported, key) !== before) continue;
    if (!Reflect.set(exported, key, after) || Reflect.get(exported, key) !== after) {
      throw new Error("ts-repack cannot replace the export " + String(key));
    }
  }
};
${lines.join('\n')}
}
`;
}

/** `path` is the real file that gets the block, `port` the real `port.ts`. */
export function planJavaScript(
  root: string,
  files: string[],
  file: string,
  targets: string[],
  path: string,
  port: string,
): Plan {
  const sources = new Sources(root, files);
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
    } else if ('local' in found && bindings.some((other) => 'local' in other && other.local === found.local)) {
      problems.push(`two targets are the one function ${found.local}`);
    } else {
      bindings.push(found);
    }
  }
  if (problems.length === 0) {
    problems.push(...reached(sources, source, bindings));
  }
  if (problems.length > 0) {
    return { problems };
  }
  const to = relative(dirname(path), port).split(sep).join('/');
  return { problems: [], body: body(esm, to.startsWith('.') ? to : `./${to}`, bindings) };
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
