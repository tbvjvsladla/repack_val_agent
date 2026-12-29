// How much of a module value a reader can change through what it reads.
import ts from 'typescript';
import { Proof } from './primitive.ts';
import type { Sources } from './sources.ts';
import { isUntouched } from './state.ts';
import { functionOf, nameText, unwrapped } from './syntax.ts';

/**
 * `depth` counts the levels of objects: 0 is a primitive, 1 an object of primitives, and infinity
 * something the source does not show. A `Map` counts as the array of its pairs.
 */
export interface Held {
  depth: number;
  /** `sticky` is a `g` or `y` regular expression; `opaque` an instance whose methods are unknown. */
  kind: 'plain' | 'map' | 'sticky' | 'opaque' | 'stateless';
  /** For `stateless`: the methods that neither change the object nor what they are given. */
  methods?: ReadonlySet<string>;
}

/** Built-in objects that keep nothing between calls, with the methods known to be so. */
const STATELESS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['TextEncoder', new Set(['encode'])],
  ['TextDecoder', new Set(['decode'])],
  ['Intl.Collator', new Set(['compare'])],
  ['Intl.NumberFormat', new Set(['format', 'formatToParts'])],
]);

function stateless(sources: Sources, node: ts.NewExpression): Held | undefined {
  const methods = STATELESS.get(node.expression.getText());
  let root: ts.Expression = node.expression;
  while (ts.isPropertyAccessExpression(root)) {
    root = root.expression;
  }
  const builtin = ts.isIdentifier(root) && sources.binding(root).kind === 'global';
  return methods !== undefined && builtin ? { depth: 1, kind: 'stateless', methods } : undefined;
}

const plain = (depth: number): Held => ({ depth, kind: 'plain' });
export const UNKNOWN: Held = plain(Infinity);
export const PRIMITIVE: Held = plain(0);

export function held(depth: number): Held {
  return plain(depth);
}

const deepest = (depths: number[]): number => (depths.length === 0 ? Infinity : Math.max(...depths));

function isPrimitive(node: ts.Expression): boolean {
  if (ts.isPrefixUnaryExpression(node)) {
    return isPrimitive(node.operand);
  }
  if (ts.isBinaryExpression(node)) {
    return isPrimitive(node.left) && isPrimitive(node.right);
  }
  return (
    (ts.isLiteralExpression(node) && !ts.isRegularExpressionLiteral(node)) ||
    ts.isTemplateExpression(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(node) && (node.text === 'undefined' || node.text === 'Infinity' || node.text === 'NaN'))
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
  if (isPrimitive(node) || functionOf(node)) {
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
    if (new Proof(sources, (declaration) => isUntouched(sources, declaration)).builds(node)) {
      return plain(1);
    }
    const callee = node.expression.getText();
    const [first] = node.arguments;
    if (callee === 'Object.freeze' && first !== undefined) {
      return of(first);
    }
    const splits = ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'split';
    return callee === 'Object.keys' || splits ? plain(1) : UNKNOWN;
  }
  if (ts.isNewExpression(node)) {
    const callee = node.expression.getText();
    const [items] = node.arguments ?? [];
    if (callee === 'Set' || callee === 'Map') {
      const inside = items === undefined ? Infinity : of(items).depth;
      return { depth: inside, kind: callee === 'Map' ? 'map' : 'plain' };
    }
    return stateless(sources, node) ?? { depth: Infinity, kind: 'opaque' };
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

/** Whether building the value runs `Array.from`, `map` or `fill`. */
const hasCall = (node: ts.Node): boolean =>
  (ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ['from', 'map', 'fill'].includes(node.expression.name.text)) ||
  ts.forEachChild(node, (child) => hasCall(child) || undefined) === true;

/** What a module variable or an exported expression holds. */
export function declaredValue(sources: Sources, declaration: ts.Node, seen = new Set<ts.Node>()): Held {
  if (functionOf(declaration) || ts.isClassDeclaration(declaration)) {
    return PRIMITIVE;
  }
  if (ts.isVariableDeclaration(declaration)) {
    const { initializer } = declaration;
    const constant = (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0;
    // A variable that starts empty is filled later with something the declaration does not show.
    const empty = initializer === undefined || ['null', 'undefined'].includes(initializer.getText());
    if (!constant && empty) {
      return UNKNOWN;
    }
    // A table built by a call stays one of primitives only if nothing is put into it later.
    const computed = initializer !== undefined && hasCall(initializer);
    const value = valueOf(sources, initializer, seen);
    return computed && value.depth === 1 && value.kind !== 'stateless' && !isUntouched(sources, declaration) ? UNKNOWN : value;
  }
  return ts.isExpression(declaration) ? valueOf(sources, declaration, seen) : UNKNOWN;
}

/** The function an object literal keeps under `name`, if it has one. */
export function ownMethod(declaration: ts.Node, name: string): boolean {
  const value = ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
  if (value === undefined) {
    return false;
  }
  const literal = ts.isCallExpression(value) && value.expression.getText() === 'Object.freeze' ? value.arguments[0] : value;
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
