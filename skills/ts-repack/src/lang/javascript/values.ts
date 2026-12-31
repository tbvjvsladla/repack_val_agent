// How much of a module value a reader can change through what it reads.
import ts from 'typescript';
import type { Sources } from './sources.ts';
import { functionOf, nameText, unwrapped, usesThis } from './syntax.ts';

/**
 * `depth` counts the levels of objects: 0 is a primitive, 1 an object of primitives, and infinity
 * something the source does not show. A `Map` counts as the array of its pairs.
 */
export interface Held {
  depth: number;
  /**
   * `sticky` is a `g` or `y` regular expression; `opaque` an instance whose methods are unknown;
   * `builtin` one of `BUILTINS` or a member of `Math`, under whatever name.
   */
  kind: 'plain' | 'map' | 'sticky' | 'opaque' | 'builtin';
}

/** Built-in functions that keep no state and hand out nothing that leads to it. */
const BUILTINS = new Set(
  (
    'Array.isArray JSON.parse JSON.stringify Number.isFinite Number.isInteger Number.isNaN Number.isSafeInteger ' +
    'Number.parseFloat Number.parseInt Object.entries Object.freeze Object.hasOwn Object.is Object.keys Object.values ' +
    'Object.prototype.hasOwnProperty Object.prototype.toString String.fromCharCode String.fromCodePoint ' +
    'decodeURIComponent encodeURIComponent isFinite isNaN parseFloat parseInt'
  ).split(' '),
);

const plain = (depth: number): Held => ({ depth, kind: 'plain' });
const BUILTIN: Held = { depth: Infinity, kind: 'builtin' };
export const UNKNOWN: Held = plain(Infinity);
export const PRIMITIVE: Held = plain(0);

export function held(depth: number): Held {
  return plain(depth);
}

const deepest = (depths: number[]): number => (depths.length === 0 ? Infinity : Math.max(...depths));

/** `a.b.c` of a global as that text. */
function globalPath(sources: Sources, node: ts.Expression): string | undefined {
  if (ts.isIdentifier(node)) {
    return sources.binding(node).kind === 'global' ? node.text : undefined;
  }
  if (!ts.isPropertyAccessExpression(node)) {
    return undefined;
  }
  const owner = globalPath(sources, node.expression);
  return owner === undefined ? undefined : `${owner}.${node.name.text}`;
}

const isBuiltinPath = (path: string | undefined): boolean =>
  path !== undefined && (BUILTINS.has(path) || path === 'Math' || /^Math\.[\w]+$/.test(path));

/** Whether an object literal entry names a function: a built-in, or one of the unit that has no `this`. */
function namesFunction(sources: Sources, value: ts.Expression): boolean {
  if (!ts.isIdentifier(value)) {
    const path = globalPath(sources, value);
    return path !== 'Math' && isBuiltinPath(path);
  }
  const binding = sources.binding(value);
  if (binding.kind !== 'entity' || !sources.isFixed(binding.declaration)) {
    return false;
  }
  const made = functionOf(binding.declaration);
  return made !== undefined && !usesThis(made.body ?? made);
}

/**
 * The flags of `RegExp(pattern, flags)` when the source writes them out, or the empty text when it
 * gives a pattern text alone, which cannot bring flags of its own.
 */
export function writtenFlags(sources: Sources, node: ts.Expression): string | undefined {
  if (!(ts.isNewExpression(node) || ts.isCallExpression(node)) || globalPath(sources, node.expression) !== 'RegExp') {
    return undefined;
  }
  const [pattern, flags] = node.arguments ?? [];
  if (flags !== undefined) {
    return ts.isStringLiteralLike(flags) ? flags.text : undefined;
  }
  return pattern !== undefined && ts.isStringLiteralLike(pattern) ? '' : undefined;
}

const regExpHeld = (flags: string): Held => (/[gy]/.test(flags) ? { depth: Infinity, kind: 'sticky' } : plain(1));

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

const CONVERSIONS = new Set(['Number', 'String', 'Boolean', 'BigInt', 'parseInt', 'parseFloat']);
/** The methods of a string whose result is an object. */
const SPLITTING = new Set(['split', 'match', 'matchAll', 'constructor']);
const SHORT_CIRCUITS = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.CommaToken,
]);

const isOperation = (node: ts.BinaryExpression): boolean => {
  const { kind } = node.operatorToken;
  return !SHORT_CIRCUITS.has(kind) && !(kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment);
};

/** A call of a method of a string that gives a primitive. */
function isStringMethod(sources: Sources, node: ts.Expression, seen: Set<ts.Node>): boolean {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) {
    return false;
  }
  const { name, expression } = node.expression;
  return !SPLITTING.has(name.text) && Object.hasOwn(String.prototype, name.text) && isString(sources, expression, seen);
}

/** Whether the source shows that an expression is a string. */
function isString(sources: Sources, expression: ts.Expression, seen: Set<ts.Node>): boolean {
  const node = unwrapped(expression);
  if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || ts.isTypeOfExpression(node)) {
    return true;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isString(sources, node.left, seen) || isString(sources, node.right, seen);
  }
  if (ts.isCallExpression(node)) {
    return globalPath(sources, node.expression) === 'String' || isStringMethod(sources, node, seen);
  }
  if (!ts.isIdentifier(node)) {
    return false;
  }
  const binding = sources.binding(node);
  const declaration = binding.kind === 'entity' ? binding.declaration : undefined;
  if (declaration === undefined || !ts.isVariableDeclaration(declaration) || seen.has(declaration)) {
    return false;
  }
  const constant = (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0;
  seen.add(declaration);
  const found = constant && declaration.initializer !== undefined && isString(sources, declaration.initializer, seen);
  seen.delete(declaration);
  return found;
}

/** Methods of strings and arrays whose result has a `length` or `size` that counts. */
const COUNTED_RESULTS = new Set(
  'concat filter flat flatMap join map match repeat slice sort split toReversed toSorted toSpliced toString'.split(' '),
);
const COUNTED_CALLS = new Set('Array.from Array.of Object.entries Object.keys Object.values String'.split(' '));
const COUNTED_CLASSES = new Set('Array Map Set WeakMap WeakSet'.split(' '));
/** Methods of a number, the only ones a count is used through. */
const NUMBER_METHODS = new Set('toExponential toFixed toLocaleString toPrecision toString valueOf'.split(' '));

/** Whether the name of a property access is `length` or `size`. */
export const namesCount = (name: string | undefined): boolean => name === 'length' || name === 'size';

/** The initializer of the module variable a name stands for. */
function initializerOf(sources: Sources, name: ts.Identifier, seen: Set<ts.Node>): ts.Expression | undefined {
  const binding = sources.binding(name);
  const declaration = binding.kind === 'entity' ? binding.declaration : undefined;
  if (declaration === undefined || !ts.isVariableDeclaration(declaration) || seen.has(declaration)) {
    return undefined;
  }
  seen.add(declaration);
  return declaration.initializer;
}

/** What the source writes under `name` in the object literal that an expression stands for. */
export function writtenMember(
  sources: Sources,
  expression: ts.Expression,
  name: string,
  seen = new Set<ts.Node>(),
): ts.Expression | undefined {
  const node = unwrapped(expression);
  if (ts.isObjectLiteralExpression(node)) {
    for (const property of node.properties) {
      if (property.name !== undefined && nameText(property.name) === name) {
        if (ts.isPropertyAssignment(property)) {
          return property.initializer;
        }
        return ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
      }
    }
    return undefined;
  }
  let next: ts.Expression | undefined;
  if (ts.isIdentifier(node)) {
    next = initializerOf(sources, node, seen);
  } else if (ts.isPropertyAccessExpression(node)) {
    next = writtenMember(sources, node.expression, node.name.text, seen);
  } else if (ts.isCallExpression(node) && globalPath(sources, node.expression) === 'Object.freeze') {
    [next] = node.arguments;
  }
  return next === undefined ? undefined : writtenMember(sources, next, name, seen);
}

/**
 * Whether `length` or `size` of what an expression gives counts it: the source says it is a string, an
 * array, a `Map`, a `Set` or a function, or it is no name of a module.
 */
function isCounted(sources: Sources, expression: ts.Expression, seen: Set<ts.Node>): boolean {
  const node = unwrapped(expression);
  if (ts.isArrayLiteralExpression(node) || functionOf(node) || isString(sources, node, new Set())) {
    return true;
  }
  if (ts.isNewExpression(node)) {
    return COUNTED_CLASSES.has(globalPath(sources, node.expression) ?? '');
  }
  if (ts.isCallExpression(node)) {
    const path = globalPath(sources, node.expression);
    if (path === 'Object.freeze' && node.arguments[0] !== undefined) {
      return isCounted(sources, node.arguments[0], seen);
    }
    const method = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : '';
    return COUNTED_CALLS.has(path ?? '') || COUNTED_RESULTS.has(method);
  }
  if (!ts.isIdentifier(node)) {
    return false;
  }
  if (sources.binding(node).kind === 'local') {
    return true;
  }
  const value = initializerOf(sources, node, seen);
  return value !== undefined && isCounted(sources, value, seen);
}

/**
 * Whether what `length` or `size` gives is a count, which only the source can say: of the value
 * written under that name, or of the receiver.
 */
export function isCount(sources: Sources, access: ts.PropertyAccessExpression | ts.ElementAccessExpression, name: string): boolean {
  const member = writtenMember(sources, access.expression, name);
  return member === undefined ? isCounted(sources, access.expression, new Set()) : valueOf(sources, member).depth === 0;
}

/** Whether a value read is used further as an object, which a count is not. */
export function isDereferenced(access: ts.Expression): boolean {
  const { parent } = access;
  if (ts.isElementAccessExpression(parent)) {
    return parent.expression === access;
  }
  return ts.isPropertyAccessExpression(parent) && parent.expression === access && !NUMBER_METHODS.has(parent.name.text);
}

/** Whether what an expression does says that its result is a primitive, whatever it is made of. */
function givesPrimitive(sources: Sources, node: ts.Expression, seen: Set<ts.Node>): boolean {
  if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node) || ts.isTypeOfExpression(node) || ts.isVoidExpression(node)) {
    return true;
  }
  if (ts.isBinaryExpression(node)) {
    return isOperation(node);
  }
  if (ts.isCallExpression(node)) {
    const path = globalPath(sources, node.expression);
    const converts = path !== undefined && (CONVERSIONS.has(path) || /^(Math|Number)\.\w+$/.test(path));
    return converts || isStringMethod(sources, node, seen);
  }
  return false;
}

/** What a declaration holds, which no path through it changes once it is known. */
const declared = new WeakMap<ts.Node, Held>();

function propertyDepth(sources: Sources, property: ts.ObjectLiteralElementLike, seen: Set<ts.Node>): number {
  if (ts.isMethodDeclaration(property)) {
    return 0;
  }
  if (ts.isPropertyAssignment(property)) {
    const called = functionOf(property.initializer) || namesFunction(sources, property.initializer);
    return called ? 0 : valueOf(sources, property.initializer, seen).depth;
  }
  if (ts.isShorthandPropertyAssignment(property)) {
    return namesFunction(sources, property.name) ? 0 : valueOf(sources, property.name, seen).depth;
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
  // `g` and `y` make `test` and `exec` move `lastIndex`.
  if (ts.isRegularExpressionLiteral(node)) {
    return regExpHeld(node.text.slice(node.text.lastIndexOf('/')));
  }
  const flags = writtenFlags(sources, node);
  if (flags !== undefined) {
    return regExpHeld(flags);
  }
  if (ts.isPropertyAccessExpression(node) && isBuiltinPath(globalPath(sources, node))) {
    return BUILTIN;
  }
  if (node.kind === ts.SyntaxKind.NullKeyword) {
    return PRIMITIVE;
  }
  if (ts.isPropertyAccessExpression(node) && namesCount(node.name.text)) {
    const member = writtenMember(sources, node.expression, node.name.text);
    if (member !== undefined) {
      return of(member);
    }
    if (isCounted(sources, node.expression, new Set())) {
      return PRIMITIVE;
    }
  }
  if (isPrimitive(node) || functionOf(node) || givesPrimitive(sources, node, seen)) {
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
    return { depth: Infinity, kind: 'opaque' };
  }
  if (ts.isIdentifier(node)) {
    if (isBuiltinPath(globalPath(sources, node))) {
      return BUILTIN;
    }
    const binding = sources.binding(node);
    if (binding.kind !== 'entity' || seen.has(binding.declaration)) {
      return UNKNOWN;
    }
    const known = declared.get(binding.declaration);
    if (known !== undefined) {
      return known;
    }
    // Only the path being followed: reading one name twice is no circle.
    seen.add(binding.declaration);
    const value = declaredValue(sources, binding.declaration, seen);
    seen.delete(binding.declaration);
    declared.set(binding.declaration, value);
    return value;
  }
  return UNKNOWN;
}

/** What a module variable or an exported expression holds. */
export function declaredValue(sources: Sources, declaration: ts.Node, seen = new Set<ts.Node>()): Held {
  if (functionOf(declaration) || ts.isClassDeclaration(declaration)) {
    return PRIMITIVE;
  }
  if (ts.isVariableDeclaration(declaration)) {
    const { initializer } = declaration;
    const constant = (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0;
    const value = valueOf(sources, initializer, seen);
    if (value.kind === 'builtin') {
      return sources.isFixed(declaration) ? value : UNKNOWN;
    }
    // A variable that starts empty is filled later with something the declaration does not show.
    const empty = initializer === undefined || ['null', 'undefined'].includes(initializer.getText());
    return !constant && empty ? UNKNOWN : value;
  }
  if (ts.isBindingElement(declaration)) {
    return takenFromGlobal(sources, declaration) ? BUILTIN : UNKNOWN;
  }
  return ts.isExpression(declaration) ? valueOf(sources, declaration, seen) : UNKNOWN;
}

/** `const { abs } = Math`: a built-in under the name it has there, or another one. */
function takenFromGlobal(sources: Sources, element: ts.BindingElement): boolean {
  const pattern = element.parent;
  const holder = pattern.parent;
  if (!ts.isObjectBindingPattern(pattern) || !ts.isVariableDeclaration(holder) || holder.initializer === undefined) {
    return false;
  }
  if (element.dotDotDotToken !== undefined || element.initializer !== undefined || !sources.isFixed(element)) {
    return false;
  }
  const member = nameText(element.propertyName ?? (element.name as ts.PropertyName));
  const owner = globalPath(sources, holder.initializer);
  return member !== undefined && owner !== undefined && isBuiltinPath(`${owner}.${member}`);
}

/** The function an object literal keeps under `name`, if it has one. */
export function ownMethod(sources: Sources, declaration: ts.Node, name: string): boolean {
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
          (ts.isPropertyAssignment(property) &&
            (functionOf(property.initializer) !== undefined || namesFunction(sources, property.initializer))) ||
          (ts.isShorthandPropertyAssignment(property) && namesFunction(sources, property.name))),
    )
  );
}
