// How much of a module value a reader can change through what it reads.
import ts from 'typescript';
import { changedOnLoad } from './loading.ts';
import type { Sources } from './sources.ts';
import { globalName, isBuiltInReceiver, isGlobal, mayDefine } from './trust.ts';
import { functionOf, nameText, unwrapped } from './syntax.ts';

/**
 * `depth` counts the levels of objects: 0 is a primitive, 1 an object of primitives, and infinity
 * something the source does not show. A `Map` counts as the array of its pairs.
 */
export interface Held {
  depth: number;
  /** `sticky` is a `g` or `y` regular expression; `opaque` an instance whose methods are unknown. */
  kind: 'plain' | 'map' | 'set' | 'sticky' | 'opaque';
}

const plain = (depth: number): Held => ({ depth, kind: 'plain' });
export const UNKNOWN: Held = plain(Infinity);
export const PRIMITIVE: Held = plain(0);

export function held(depth: number, kind: Held['kind'] = 'plain'): Held {
  return { depth, kind };
}

const deepest = (depths: number[]): number => (depths.length === 0 ? Infinity : Math.max(...depths));

export function isPrimitive(node: ts.Expression, sources?: Sources): boolean {
  if (ts.isPrefixUnaryExpression(node)) {
    return isPrimitive(node.operand, sources);
  }
  if (ts.isBinaryExpression(node)) {
    return isPrimitive(node.left, sources) && isPrimitive(node.right, sources);
  }
  return (
    (ts.isLiteralExpression(node) && !ts.isRegularExpressionLiteral(node)) ||
    ts.isTemplateExpression(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(node) &&
      (node.text === 'undefined' || node.text === 'Infinity' || node.text === 'NaN') &&
      (sources === undefined || isGlobal(sources, node)))
  );
}

function propertyDepth(sources: Sources, property: ts.ObjectLiteralElementLike, seen: Set<ts.Node>): number {
  if (ts.isMethodDeclaration(property)) {
    return 0;
  }
  if (ts.isPropertyAssignment(property)) {
    return functionOf(property.initializer) ? 0 : valueOf(sources, property.initializer, seen).depth;
  }
  if (ts.isShorthandPropertyAssignment(property)) {
    return valueOf(sources, property.name, seen).depth;
  }
  if (ts.isSpreadAssignment(property)) {
    return valueOf(sources, property.expression, seen).depth - 1;
  }
  return Infinity;
}

/** What an initializer creates. */
export function valueOf(sources: Sources, initializer: ts.Expression | undefined, seen = new Set<ts.Node>()): Held {
  if (initializer === undefined) {
    return UNKNOWN;
  }
  const node = unwrapped(initializer);
  const of = (inner: ts.Expression): Held => valueOf(sources, inner, seen);
  if (ts.isRegularExpressionLiteral(node)) {
    // `g` and `y` make `test` and `exec` move `lastIndex`.
    return /\/[a-z]*[gy][a-z]*$/.test(node.text) ? { depth: Infinity, kind: 'sticky' } : plain(1);
  }
  if (node.kind === ts.SyntaxKind.NullKeyword) {
    return PRIMITIVE;
  }
  if (isPrimitive(node, sources) || functionOf(node)) {
    return PRIMITIVE;
  }
  if (ts.isArrayLiteralExpression(node)) {
    const items = node.elements.map((item) => (ts.isSpreadElement(item) ? of(item.expression).depth - 1 : of(item).depth));
    return plain(1 + deepest(items));
  }
  if (ts.isObjectLiteralExpression(node)) {
    return plain(1 + deepest(node.properties.map((property) => propertyDepth(sources, property, seen))));
  }
  if (ts.isConditionalExpression(node)) {
    return plain(Math.max(of(node.whenTrue).depth, of(node.whenFalse).depth));
  }
  if (ts.isBinaryExpression(node)) {
    return plain(Math.max(of(node.left).depth, of(node.right).depth));
  }
  if (ts.isCallExpression(node)) {
    const callee = globalName(sources, node.expression);
    const [first] = node.arguments;
    if (callee === 'Object.freeze' && first !== undefined) {
      return of(first);
    }
    return callee === 'Object.keys' || splits(sources, node.expression) ? plain(1) : UNKNOWN;
  }
  if (ts.isNewExpression(node)) {
    const callee = globalName(sources, node.expression);
    const [items] = node.arguments ?? [];
    if (callee === 'Set' || callee === 'Map') {
      const inside = items === undefined ? Infinity : of(items).depth;
      return { depth: inside, kind: callee === 'Map' ? 'map' : 'set' };
    }
    return { depth: Infinity, kind: 'opaque' };
  }
  if (ts.isIdentifier(node)) {
    const binding = sources.binding(node);
    if (binding.kind !== 'entity' || seen.has(binding.declaration)) {
      return UNKNOWN;
    }
    seen.add(binding.declaration);
    return declaredValue(sources, binding.declaration, seen);
  }
  return UNKNOWN;
}

/** `string.split(...)`, taken for the built-in one unless the original has a `split` of its own. */
function splits(sources: Sources, callee: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'split') {
    return false;
  }
  return !mayDefine(sources, 'split') || isBuiltInReceiver(sources, callee.expression, 'split');
}

/** What a module variable or an exported expression holds, as far as loading leaves it. */
export function declaredValue(sources: Sources, declaration: ts.Node, seen = new Set<ts.Node>()): Held {
  const value = createdValue(sources, declaration, seen);
  return changedOnLoad(sources).has(declaration) ? held(Infinity, value.kind) : value;
}

function createdValue(sources: Sources, declaration: ts.Node, seen: Set<ts.Node>): Held {
  if (functionOf(declaration) || ts.isClassDeclaration(declaration)) {
    return PRIMITIVE;
  }
  if (ts.isVariableDeclaration(declaration)) {
    const { initializer } = declaration;
    const constant = (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0;
    // A variable that starts empty is filled later with something the declaration does not show.
    const empty = initializer === undefined || ['null', 'undefined'].includes(initializer.getText());
    return !constant && empty ? UNKNOWN : valueOf(sources, initializer, seen);
  }
  return ts.isExpression(declaration) ? valueOf(sources, declaration, seen) : UNKNOWN;
}

/** The function an object literal keeps under `name`, if it has one. */
export function ownMethod(sources: Sources, declaration: ts.Node, name: string): boolean {
  const value = ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
  if (value === undefined) {
    return false;
  }
  const frozen = ts.isCallExpression(value) && globalName(sources, value.expression) === 'Object.freeze';
  const literal = frozen ? value.arguments[0] : value;
  return (
    literal !== undefined &&
    ts.isObjectLiteralExpression(literal) &&
    literal.properties.some(
      (property) =>
        nameText(property.name) === name &&
        (ts.isMethodDeclaration(property) ||
          (ts.isPropertyAssignment(property) && functionOf(property.initializer) !== undefined)),
    )
  );
}
