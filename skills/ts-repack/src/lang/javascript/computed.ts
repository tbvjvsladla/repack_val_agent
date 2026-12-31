// The value of an expression of numbers, as JavaScript computes it (references/engine.md section 7.1),
// for the files of an original and of a port.
import ts from 'typescript';
import { isWrapper } from './syntax.ts';

/** The expression a name that is assigned once stands for. */
export type Lookup = (name: ts.Identifier) => ts.Expression | undefined;

type Value = number | bigint;

/** A `bigint` of more bits names no input. */
const MOST_BITS = 256;
/** A `bigint` of more bits on the way to a value takes long to compute. */
const MOST_BITS_ON_THE_WAY = 4096;
/** A larger exponent or shift of a `bigint` would take long to compute. */
const MOST_EXPONENT = 256n;

/** The number operators; a `bigint` takes the same ones, apart from `>>>`, which throws. */
const BINARY = new Map<ts.SyntaxKind, (left: never, right: never) => Value>([
  [ts.SyntaxKind.PlusToken, (left: number, right: number) => left + right],
  [ts.SyntaxKind.MinusToken, (left: number, right: number) => left - right],
  [ts.SyntaxKind.AsteriskToken, (left: number, right: number) => left * right],
  [ts.SyntaxKind.SlashToken, (left: number, right: number) => left / right],
  [ts.SyntaxKind.PercentToken, (left: number, right: number) => left % right],
  [ts.SyntaxKind.AsteriskAsteriskToken, (left: number, right: number) => left ** right],
  [ts.SyntaxKind.LessThanLessThanToken, (left: number, right: number) => left << right],
  [ts.SyntaxKind.GreaterThanGreaterThanToken, (left: number, right: number) => left >> right],
  [ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken, (left: number, right: number) => left >>> right],
  [ts.SyntaxKind.AmpersandToken, (left: number, right: number) => left & right],
  [ts.SyntaxKind.BarToken, (left: number, right: number) => left | right],
  [ts.SyntaxKind.CaretToken, (left: number, right: number) => left ^ right],
]);

const EXPONENTIAL = new Set([ts.SyntaxKind.AsteriskAsteriskToken, ts.SyntaxKind.LessThanLessThanToken]);

const UNARY = new Map<ts.SyntaxKind, (operand: never) => Value>([
  [ts.SyntaxKind.MinusToken, (operand: number) => -operand],
  [ts.SyntaxKind.PlusToken, (operand: number) => +operand],
  [ts.SyntaxKind.TildeToken, (operand: number) => ~operand],
]);

const MATH = new Map<string, (...operands: number[]) => number>(
  (['floor', 'ceil', 'trunc', 'round', 'abs', 'pow'] as const).map((name) => [`Math.${name}`, Math[name]]),
);

/** The operator and operands of an expression that computes a number from others. */
function operation(node: ts.Node): { apply: (...operands: never[]) => Value; operands: readonly ts.Expression[] } | undefined {
  if (ts.isBinaryExpression(node)) {
    const apply = BINARY.get(node.operatorToken.kind);
    return apply && { apply, operands: [node.left, node.right] };
  }
  if (ts.isPrefixUnaryExpression(node)) {
    const apply = UNARY.get(node.operator);
    return apply && { apply, operands: [node.operand] };
  }
  if (ts.isCallExpression(node)) {
    const apply = MATH.get(node.expression.getText());
    return apply && { apply, operands: node.arguments };
  }
  return undefined;
}

/** What the nodes looked at so far come to. A node that is being looked at has no value yet. */
type Known = Map<ts.Node, Value | undefined>;

/**
 * Each node is computed once: a line that uses the one before twice would otherwise double the work.
 * A name that leads back to itself meets a node that has no value yet, and so has none.
 */
function evaluate(node: ts.Node, lookup: Lookup, known: Known): Value | undefined {
  if (!known.has(node)) {
    known.set(node, undefined);
    known.set(node, valueOf(node, lookup, known));
  }
  return known.get(node);
}

function valueOf(node: ts.Node, lookup: Lookup, known: Known): Value | undefined {
  if (ts.isNumericLiteral(node)) {
    return Number(node.text);
  }
  if (ts.isBigIntLiteral(node)) {
    return BigInt(node.text.slice(0, -1).replaceAll('_', ''));
  }
  if (isWrapper(node)) {
    return evaluate((node as ts.ParenthesizedExpression).expression, lookup, known);
  }
  if (ts.isIdentifier(node)) {
    const value = lookup(node);
    return value === undefined ? undefined : evaluate(value, lookup, known);
  }
  const found = operation(node);
  if (found === undefined) {
    return undefined;
  }
  const operands = found.operands.map((operand) => evaluate(operand, lookup, known));
  if (operands.includes(undefined)) {
    return undefined;
  }
  const large = ts.isBinaryExpression(node) && EXPONENTIAL.has(node.operatorToken.kind);
  if (large && typeof operands[1] === 'bigint' && operands[1] > MOST_EXPONENT) {
    return undefined;
  }
  try {
    const value = (found.apply as (...values: Value[]) => Value)(...(operands as Value[]));
    return typeof value === 'bigint' && BigInt.asIntN(MOST_BITS_ON_THE_WAY, value) !== value ? undefined : value;
  } catch {
    // `bigint` mixed with `number`, a division of a `bigint` by zero and the like throw.
    return undefined;
  }
}

/**
 * The value to give for a node that computes a number: that of the outermost expression. Undefined for
 * any other node, for a part of a larger expression that has a value, and for a value that names no
 * input. A `bigint` is given as a decimal string.
 */
function outermost(node: ts.Node, lookup: Lookup, known: Known): number | string | undefined {
  if (operation(node) === undefined) {
    return undefined;
  }
  let holder = node.parent;
  while (isWrapper(holder)) {
    holder = holder.parent;
  }
  const value = evaluate(node, lookup, known);
  if (value === undefined || evaluate(holder, lookup, known) !== undefined) {
    return undefined;
  }
  if (typeof value === 'bigint') {
    const size = (value < 0n ? -value : value).toString(2).length;
    return size <= MOST_BITS ? String(value) : undefined;
  }
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? value : undefined;
}

/** What to give for each node of one reading, in which a name stands for the same expression everywhere. */
export function computedValues(lookup: Lookup): (node: ts.Node) => number | string | undefined {
  const known: Known = new Map();
  return (node) => outermost(node, lookup, known);
}
