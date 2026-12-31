// The value of an expression of numbers, as JavaScript computes it (references/engine.md section 7.1),
// for the files of an original and of a port.
import ts from 'typescript';
import { isWrapper } from './syntax.ts';

/** The expression a name that is assigned once stands for. */
export type Lookup = (name: ts.Identifier) => ts.Expression | undefined;

type Value = number | bigint;

/** A `bigint` of more bits names no input. */
const MOST_BITS = 256;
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

function evaluate(node: ts.Node, lookup: Lookup, seen: ReadonlySet<ts.Node>): Value | undefined {
  if (ts.isNumericLiteral(node)) {
    return Number(node.text);
  }
  if (ts.isBigIntLiteral(node)) {
    return BigInt(node.text.slice(0, -1).replaceAll('_', ''));
  }
  if (isWrapper(node)) {
    return evaluate((node as ts.ParenthesizedExpression).expression, lookup, seen);
  }
  if (ts.isIdentifier(node)) {
    const value = lookup(node);
    return value === undefined || seen.has(value) ? undefined : evaluate(value, lookup, new Set([...seen, value]));
  }
  const found = operation(node);
  if (found === undefined) {
    return undefined;
  }
  const operands = found.operands.map((operand) => evaluate(operand, lookup, seen));
  if (operands.includes(undefined)) {
    return undefined;
  }
  const large = ts.isBinaryExpression(node) && EXPONENTIAL.has(node.operatorToken.kind);
  if (large && typeof operands[1] === 'bigint' && operands[1] > MOST_EXPONENT) {
    return undefined;
  }
  try {
    return (found.apply as (...values: Value[]) => Value)(...(operands as Value[]));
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
export function computedValue(node: ts.Node, lookup: Lookup): number | string | undefined {
  if (operation(node) === undefined) {
    return undefined;
  }
  let holder = node.parent;
  while (isWrapper(holder)) {
    holder = holder.parent;
  }
  const value = evaluate(node, lookup, new Set());
  if (value === undefined || evaluate(holder, lookup, new Set()) !== undefined) {
    return undefined;
  }
  if (typeof value === 'bigint') {
    const size = (value < 0n ? -value : value).toString(2).length;
    return size <= MOST_BITS ? String(value) : undefined;
  }
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? value : undefined;
}
