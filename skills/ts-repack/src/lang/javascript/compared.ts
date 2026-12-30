// Which module variables the worker can be asked to see and compare, and which of them the source
// says enough about that it need not (references/engine.md section 8).
import ts from 'typescript';
import type { Sources } from './sources.ts';
import { functionOf, isAccessOf, isInFunction, isWrapper, isWritten, propertyName, unwrapped } from './syntax.ts';

/** The name the worker reads the value by, when the declaration is one it takes (`watch.ts`). */
export function comparableName(declaration: ts.Node): string | undefined {
  if (!ts.isVariableDeclaration(declaration) && !ts.isBindingElement(declaration)) {
    return undefined;
  }
  const list = ts.findAncestor(declaration, ts.isVariableDeclarationList);
  const top = list !== undefined && ts.isVariableStatement(list.parent) && ts.isSourceFile(list.parent.parent);
  const hoisted = list !== undefined && (list.flags & ts.NodeFlags.BlockScoped) === 0;
  const watched = /\.[cm]?[jt]s$/.test(declaration.getSourceFile().fileName);
  return watched && (top || hoisted) && ts.isIdentifier(declaration.name) ? declaration.name.text : undefined;
}

/** What a literal holds besides data, or null when it is not written out as a whole. */
function written(sources: Sources, expression: ts.Expression, seen: Set<ts.Node>): { code: boolean } | null {
  const node = unwrapped(expression);
  const all = (parts: ({ code: boolean } | null)[]): { code: boolean } | null =>
    parts.every((part) => part !== null) ? { code: parts.some((part) => part.code) } : null;
  const of = (inner: ts.Expression): { code: boolean } | null => written(sources, inner, seen);
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    return { code: true };
  }
  if (ts.isLiteralExpression(node) || node.kind === ts.SyntaxKind.NullKeyword) {
    return { code: false };
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
    return { code: false };
  }
  if (ts.isPrefixUnaryExpression(node)) {
    return of(node.operand);
  }
  if (ts.isArrayLiteralExpression(node)) {
    return all(node.elements.map((element) => of(ts.isSpreadElement(element) ? element.expression : element)));
  }
  if (ts.isObjectLiteralExpression(node)) {
    return all(
      node.properties.map((property) => {
        if (ts.isMethodDeclaration(property)) {
          return { code: true };
        }
        if (ts.isPropertyAssignment(property)) {
          return property.name.getText() === '__proto__' ? null : of(property.initializer);
        }
        if (ts.isShorthandPropertyAssignment(property)) {
          return of(property.name);
        }
        // An accessor runs code when it is read.
        return ts.isSpreadAssignment(property) ? of(property.expression) : null;
      }),
    );
  }
  if (ts.isCallExpression(node) && node.expression.getText() === 'Object.freeze') {
    const [first] = node.arguments;
    return first === undefined ? null : of(first);
  }
  if (!ts.isIdentifier(node)) {
    return null;
  }
  const binding = sources.binding(node);
  if (binding.kind !== 'entity') {
    return null;
  }
  const { declaration } = binding;
  if (functionOf(declaration) !== undefined || ts.isClassDeclaration(declaration)) {
    return { code: true };
  }
  return asWritten(sources, declaration, seen);
}

/** Whether a use of the name leaves what the value holds as the declaration wrote it. */
function leaves(sources: Sources, name: ts.Identifier, seen: Set<ts.Node>): boolean {
  let whole: ts.Expression = name;
  while (isAccessOf(whole.parent, whole) || isWrapper(whole.parent)) {
    whole = whole.parent as ts.Expression;
  }
  const parent = whole.parent;
  if (isWritten(whole)) {
    return false;
  }
  if (ts.isExportSpecifier(parent) || ts.isExportAssignment(parent)) {
    return true;
  }
  const exported = ts.findAncestor(
    name,
    (node) =>
      ts.isBinaryExpression(node) && /^(module\.exports|exports\.)/.test(node.left.getText()) && !isInFunction(node),
  );
  if (exported !== undefined) {
    return true;
  }
  if (ts.isCallExpression(parent) && parent.expression === whole) {
    const method = ts.isPropertyAccessExpression(whole) ? propertyName(whole) : undefined;
    // A call of what the literal holds; a method of an array could add to it.
    return method === undefined || !/^(copyWithin|fill|pop|push|reverse|shift|sort|splice|unshift|set|add|delete|clear)$/.test(method);
  }
  if (isInFunction(name)) {
    return !ts.isCallExpression(parent) && !ts.isNewExpression(parent);
  }
  // At the top level only another literal may take the name, and that one has to stay as written too.
  const holder = ts.findAncestor(name, ts.isVariableDeclaration);
  return holder?.initializer !== undefined && asWritten(sources, holder, seen) !== null;
}

/** A variable that is a literal from its declaration on, with whether it holds functions or classes. */
function asWritten(sources: Sources, declaration: ts.Node, seen: Set<ts.Node>): { code: boolean } | null {
  if (!ts.isVariableDeclaration(declaration) || declaration.initializer === undefined || !ts.isIdentifier(declaration.name)) {
    return null;
  }
  if (seen.has(declaration)) {
    return { code: false };
  }
  seen.add(declaration);
  const name = declaration.name;
  let untouched = true;
  const visit = (node: ts.Node): void => {
    if (untouched && ts.isIdentifier(node) && node !== name && node.text === name.text) {
      const binding = sources.binding(node);
      if (binding.kind === 'entity' && binding.declaration === declaration) {
        untouched = leaves(sources, node, seen);
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const source of sources.files.values()) {
    visit(source);
  }
  return untouched ? written(sources, declaration.initializer, seen) : null;
}

/**
 * A literal that holds functions or classes and that nothing adds to: the worker could not see
 * their state, and the source says all of it, so a use that only reads it needs no comparison.
 */
export function saysItsCode(sources: Sources, declaration: ts.Node): boolean {
  return asWritten(sources, declaration, new Set())?.code === true;
}
