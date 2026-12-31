// Questions about the syntax of an original that need no knowledge of its other files.
import ts from 'typescript';

export type FunctionNode = ts.FunctionLikeDeclaration;

export function propertyName(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text;
  }
  return ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
    ? node.argumentExpression.text
    : undefined;
}

/** The text of a property or member name; a computed name has none. */
export function nameText(name: ts.PropertyName | undefined): string | undefined {
  return name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))
    ? name.text
    : undefined;
}

export const isAccessOf = (
  parent: ts.Node,
  child: ts.Node,
): parent is ts.PropertyAccessExpression | ts.ElementAccessExpression =>
  (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === child;

/** Wrappers that hand on the value of the expression inside them. */
export const isWrapper = (node: ts.Node): node is ts.Expression =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isTypeAssertionExpression(node) ||
  ts.isAwaitExpression(node);

export function unwrapped(node: ts.Expression): ts.Expression {
  let expression = node;
  while (isWrapper(expression)) {
    expression = (expression as ts.ParenthesizedExpression).expression;
  }
  return expression;
}

export const isAssignment = (kind: ts.SyntaxKind): boolean =>
  kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;

/** Whether the expression is assigned, updated or deleted, also through destructuring. */
export function isWritten(node: ts.Node): boolean {
  const parent = node.parent;
  if (ts.isBinaryExpression(parent)) {
    return isAssignment(parent.operatorToken.kind) && parent.left === node;
  }
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
    return parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken;
  }
  if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) {
    return parent.initializer === node;
  }
  if (ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent) || ts.isShorthandPropertyAssignment(parent)) {
    return isWritten(parent);
  }
  if (ts.isPropertyAssignment(parent)) {
    return parent.initializer === node && isWritten(parent.parent);
  }
  return ts.isDeleteExpression(parent) || (isWrapper(parent) && isWritten(parent));
}

/** Whether the identifier reads or writes a binding, rather than naming a property or a declaration. */
export function isReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent)) {
    return parent.expression === node;
  }
  if (ts.isShorthandPropertyAssignment(parent)) {
    return true;
  }
  if (ts.isBindingElement(parent)) {
    return parent.initializer === node;
  }
  if (ts.isExportSpecifier(parent) || ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) {
    return false;
  }
  return (parent as ts.NamedDeclaration).name !== node;
}

export const isInFunction = (node: ts.Node): boolean =>
  ts.findAncestor(node.parent, (parent) => ts.isFunctionLike(parent)) !== undefined;

export const isModuleLevel = (node: ts.Node): boolean =>
  ts.findAncestor(node.parent, (parent) => ts.isFunctionLike(parent) || ts.isSourceFile(parent))?.kind ===
  ts.SyntaxKind.SourceFile;

/** The specifier and, for `require('x').y`, the member of a `require` expression. */
export function required(node: ts.Expression | undefined): { specifier: string; member?: string } | undefined {
  let expression = node;
  let member: string | undefined;
  while (expression !== undefined && ts.isPropertyAccessExpression(expression)) {
    member = expression.name.text;
    expression = expression.expression;
  }
  if (expression === undefined || !ts.isCallExpression(expression)) {
    return undefined;
  }
  const [argument] = expression.arguments;
  const called = ts.isIdentifier(expression.expression) && expression.expression.text === 'require';
  if (!called || argument === undefined || !ts.isStringLiteralLike(argument)) {
    return undefined;
  }
  return member === undefined ? { specifier: argument.text } : { specifier: argument.text, member };
}

/** Whether the code, apart from what a nested function rebinds, reads `this` or `arguments`. */
export function usesThis(node: ts.Node): boolean {
  if (node.kind === ts.SyntaxKind.ThisKeyword || (ts.isIdentifier(node) && node.text === 'arguments')) {
    return true;
  }
  const rebinds = ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isClassLike(node);
  return !rebinds && ts.forEachChild(node, (child) => usesThis(child) || undefined) === true;
}

export function functionOf(declaration: ts.Node): FunctionNode | undefined {
  if (ts.isFunctionDeclaration(declaration)) {
    return declaration;
  }
  const value = ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
  return value !== undefined &&
    (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isMethodDeclaration(value))
    ? value
    : undefined;
}

/** The `name.member = …` statement at the top of a file that writes the function there and then. */
export function memberAssignment(
  node: ts.Node,
): { left: ts.PropertyAccessExpression; holder: ts.Identifier; statement: ts.ExpressionStatement } | undefined {
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) {
    return undefined;
  }
  let written: ts.Node = node;
  while (isWrapper(written.parent)) {
    written = written.parent;
  }
  const assignment = written.parent;
  if (!ts.isBinaryExpression(assignment) || assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken || assignment.right !== written) {
    return undefined;
  }
  const { left, parent: statement } = assignment;
  if (!ts.isExpressionStatement(statement) || !ts.isSourceFile(statement.parent) || !ts.isPropertyAccessExpression(left)) {
    return undefined;
  }
  const holder = left.expression;
  return ts.isIdentifier(holder) && !/^(module|exports)$/.test(holder.text) ? { left, holder, statement } : undefined;
}
