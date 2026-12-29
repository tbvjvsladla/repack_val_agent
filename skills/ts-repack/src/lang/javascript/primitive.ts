// Which expressions of an original or a port are shown by their form to make a primitive, or an array
// of primitives (references/engine.md section 8). Declared types are not asked: `any` from a call
// such as `JSON.parse` passes as any of them.
import ts from 'typescript';
import type { Sources } from './sources.ts';
import { functionOf, isAccessOf, isAssignment, isWritten, propertyName, type FunctionNode } from './syntax.ts';

/** Methods of a primitive that give a primitive again. */
const PRIMITIVE_METHODS: ReadonlySet<string> = new Set(
  (
    'at charAt charCodeAt codePointAt concat endsWith includes indexOf lastIndexOf localeCompare normalize padEnd padStart ' +
    'repeat replace replaceAll slice startsWith substring toExponential toFixed toLowerCase toPrecision toString ' +
    'toUpperCase trim trimEnd trimStart'
  ).split(' '),
);
const PRIMITIVE_CALLS: ReadonlySet<string> = new Set(['BigInt', 'Boolean', 'Number', 'String', 'isFinite', 'isNaN', 'parseFloat', 'parseInt']);

/** An inline callback of `map` that is not given the array itself, so it cannot change it. */
function takesNoArray(callback: ts.Expression | undefined): callback is ts.Expression {
  if (callback === undefined || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
    return false;
  }
  const uses = (node: ts.Node): boolean =>
    (ts.isIdentifier(node) && node.text === 'arguments') || ts.forEachChild(node, (child) => uses(child) || undefined) === true;
  return callback.parameters.length <= 2 && callback.parameters.every((one) => one.dotDotDotToken === undefined) && !uses(callback);
}

/** What the parameters of the functions being read can hold. */
type Scope = ReadonlyMap<ts.Node, boolean>;

/** Whether the module-level array is only read after it is built; given by the use rules. */
export type Untouched = (declaration: ts.VariableDeclaration) => boolean;

export class Proof {
  readonly #sources: Sources;
  readonly #untouched: Untouched;
  /** Declarations and functions being judged; meeting one again adds no new way to get an object. */
  readonly #open = new Set<ts.Node>();

  constructor(sources: Sources, untouched: Untouched) {
    this.#sources = sources;
    this.#untouched = untouched;
  }

  #isGlobal(node: ts.Expression, name: string): boolean {
    return ts.isIdentifier(node) && node.text === name && this.#sources.binding(node).kind === 'global';
  }

  /** `Array.from(..)`, `.map(..)` and `.fill(..)` that build an array of primitives. */
  builds(call: ts.CallExpression, scope: Scope = new Map()): boolean {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee)) {
      return false;
    }
    const method = callee.name.text;
    const owner = callee.expression;
    const [first, second] = call.arguments;
    if (method === 'from' && this.#isGlobal(owner, 'Array')) {
      if (first === undefined || call.arguments.length > 2) {
        return false;
      }
      // `{ length }` alone gives `undefined` elements; anything else array-like gives what it holds.
      const sized =
        ts.isObjectLiteralExpression(first) &&
        first.properties.length === 1 &&
        ts.isPropertyAssignment(first.properties[0] as ts.ObjectLiteralElementLike) &&
        first.properties[0]?.name?.getText() === 'length';
      const elements = sized || this.array(first, scope);
      return second === undefined ? elements : this.#returns(second, [elements, true], scope);
    }
    if (method === 'map') {
      return call.arguments.length === 1 && takesNoArray(first) && this.array(owner, scope) && this.#returns(first, [true, true], scope);
    }
    if (method === 'fill') {
      return first !== undefined && this.primitive(first, scope) && (this.#isEmptyArray(owner) || this.array(owner, scope));
    }
    return false;
  }

  /** `new Array(n)` and `Array(n)`, which hold nothing yet. */
  #isEmptyArray(node: ts.Expression): boolean {
    if (!(ts.isNewExpression(node) || ts.isCallExpression(node)) || !this.#isGlobal(node.expression, 'Array')) {
      return false;
    }
    const [length, ...rest] = node.arguments ?? [];
    return rest.length === 0 && (length === undefined || (!ts.isSpreadElement(length) && this.primitive(length, new Map())));
  }

  /** Whether the expression is an array whose elements are all primitives. */
  array(node: ts.Expression, scope: Scope = new Map()): boolean {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
      return this.array(node.expression, scope);
    }
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.every((item) =>
        ts.isSpreadElement(item) ? this.array(item.expression, scope) : this.primitive(item, scope),
      );
    }
    if (ts.isCallExpression(node)) {
      if (this.#isEmptyArray(node) || this.builds(node, scope)) {
        return true;
      }
      const callee = node.expression;
      if (!ts.isPropertyAccessExpression(callee)) {
        return false;
      }
      if (callee.name.text === 'split') {
        return this.primitive(callee.expression, scope);
      }
      return callee.name.text === 'keys' && this.#isGlobal(callee.expression, 'Object');
    }
    if (ts.isNewExpression(node)) {
      return this.#isEmptyArray(node);
    }
    if (!ts.isIdentifier(node)) {
      return false;
    }
    const binding = this.#sources.binding(node);
    if (binding.kind !== 'entity' || !isConstant(binding.declaration)) {
      return false;
    }
    const { declaration } = binding;
    return this.#once(declaration, () => {
      const { initializer } = declaration;
      return initializer !== undefined && this.array(initializer, new Map()) && this.#untouched(declaration);
    });
  }

  /** Whether the expression can only be a primitive. */
  primitive(node: ts.Expression, scope: Scope): boolean {
    const is = (inner: ts.Expression): boolean => this.primitive(inner, scope);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node)
    ) {
      return is(node.expression);
    }
    if (ts.isLiteralExpression(node)) {
      return !ts.isRegularExpressionLiteral(node);
    }
    if (
      ts.isTemplateExpression(node) ||
      ts.isPrefixUnaryExpression(node) ||
      ts.isPostfixUnaryExpression(node) ||
      ts.isTypeOfExpression(node) ||
      ts.isVoidExpression(node) ||
      ts.isDeleteExpression(node) ||
      node.kind === ts.SyntaxKind.TrueKeyword ||
      node.kind === ts.SyntaxKind.FalseKeyword ||
      node.kind === ts.SyntaxKind.NullKeyword
    ) {
      return true;
    }
    if (ts.isConditionalExpression(node)) {
      return is(node.whenTrue) && is(node.whenFalse);
    }
    if (ts.isBinaryExpression(node)) {
      return this.#binary(node, scope);
    }
    if (ts.isPropertyAccessExpression(node)) {
      // `Math.constructor` and the like are objects that every object has.
      if (this.#isGlobal(node.expression, 'Math') && !(node.name.text in Object.prototype)) {
        return true;
      }
      return node.name.text === 'length' && (is(node.expression) || this.array(node.expression, scope));
    }
    if (ts.isElementAccessExpression(node)) {
      // Only a number: a name as the index could reach a method or `constructor`.
      return isNumber(node.argumentExpression) && (this.array(node.expression, scope) || is(node.expression));
    }
    if (ts.isCallExpression(node)) {
      return this.#call(node, scope);
    }
    return ts.isIdentifier(node) && this.#name(node, scope);
  }

  #binary(node: ts.BinaryExpression, scope: Scope): boolean {
    const operator = node.operatorToken.kind;
    const right = (): boolean => this.primitive(node.right, scope);
    const both = (): boolean => this.primitive(node.left, scope) && right();
    switch (operator) {
      case ts.SyntaxKind.AmpersandAmpersandToken:
      case ts.SyntaxKind.BarBarToken:
      case ts.SyntaxKind.QuestionQuestionToken:
      case ts.SyntaxKind.AmpersandAmpersandEqualsToken:
      case ts.SyntaxKind.BarBarEqualsToken:
      case ts.SyntaxKind.QuestionQuestionEqualsToken:
        return both();
      case ts.SyntaxKind.EqualsToken:
      case ts.SyntaxKind.CommaToken:
        return right();
      default:
        // Arithmetic, comparisons, `in` and `instanceof`.
        return true;
    }
  }

  #call(call: ts.CallExpression, scope: Scope): boolean {
    const callee = call.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      const owner = callee.expression;
      const method = callee.name.text;
      // `Math.valueOf()` is `Math` itself.
      const math = this.#isGlobal(owner, 'Math') && !(method in Object.prototype);
      if (math || (this.#isGlobal(owner, 'String') && method.startsWith('from'))) {
        return true;
      }
      if (method === 'join') {
        return this.array(owner, scope);
      }
      return PRIMITIVE_METHODS.has(method) && this.primitive(owner, scope);
    }
    if (!ts.isIdentifier(callee)) {
      return false;
    }
    if (this.#sources.binding(callee).kind === 'global') {
      return PRIMITIVE_CALLS.has(callee.text);
    }
    return this.#returns(callee, [], scope);
  }

  /** Whether a function, given inline or by name, only returns primitives. */
  #returns(expression: ts.Expression, params: boolean[], outer: Scope): boolean {
    let called: FunctionNode | undefined;
    if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)) {
      called = expression;
    } else if (ts.isIdentifier(expression)) {
      const binding = this.#sources.binding(expression);
      if (binding.kind === 'global') {
        return PRIMITIVE_CALLS.has(expression.text);
      }
      if (binding.kind === 'entity') {
        called = fixedFunction(this.#sources, binding.declaration);
      }
    }
    if (called?.body === undefined || called.asteriskToken !== undefined || isAsync(called)) {
      return false;
    }
    const { body, parameters } = called;
    const scope = new Map(outer);
    parameters.forEach((parameter, index) => {
      scope.set(parameter, parameter.dotDotDotToken === undefined && parameter.initializer === undefined && params[index] === true);
    });
    return this.#once(called, () => {
      if (!ts.isBlock(body)) {
        return this.primitive(body, scope);
      }
      const returned = (node: ts.Node): boolean => {
        if (ts.isFunctionLike(node)) {
          return true;
        }
        if (ts.isReturnStatement(node)) {
          return node.expression === undefined || this.primitive(node.expression, scope);
        }
        return ts.forEachChild(node, (child) => (returned(child) ? undefined : true)) !== true;
      };
      return returned(body);
    });
  }

  #name(node: ts.Identifier, scope: Scope): boolean {
    if (this.#sources.binding(node).kind === 'global') {
      return node.text === 'undefined' || node.text === 'Infinity' || node.text === 'NaN';
    }
    const declaration = this.#sources.declarationOf(node);
    if (declaration === undefined) {
      return false;
    }
    if (ts.isParameter(declaration)) {
      return scope.get(declaration) === true && this.#assigned(declaration, scope);
    }
    if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) {
      return false;
    }
    const list = declaration.parent;
    if (!ts.isVariableDeclarationList(list)) {
      return false;
    }
    const inFunction = ts.findAncestor(declaration, ts.isFunctionLike) !== undefined;
    if (!inFunction && !isConstant(declaration)) {
      return false;
    }
    return this.#once(declaration, () => {
      const loop = list.parent;
      if (ts.isForInStatement(loop)) {
        return this.#assigned(declaration, scope);
      }
      if (ts.isForOfStatement(loop)) {
        const items = loop.expression;
        return (this.array(items, scope) || this.primitive(items, scope)) && this.#assigned(declaration, scope);
      }
      const { initializer } = declaration;
      // Without a value only a local is `undefined`; a module-level one is declared elsewhere.
      const starts = initializer === undefined ? inFunction : this.primitive(initializer, scope);
      return starts && this.#assigned(declaration, scope);
    });
  }

  /** Whether everything assigned to the name later is a primitive too. */
  #assigned(declaration: ts.VariableDeclaration | ts.ParameterDeclaration, scope: Scope): boolean {
    let primitive = true;
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node !== declaration.name && isWritten(node)) {
        if (this.#sources.declarationOf(node) === declaration) {
          const { parent } = node;
          if (ts.isBinaryExpression(parent) && parent.left === node && isAssignment(parent.operatorToken.kind)) {
            primitive &&= this.#binary(parent, scope);
          } else if (!(ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent))) {
            primitive = false;
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(declaration.getSourceFile());
    return primitive;
  }

  #once(node: ts.Node, judge: () => boolean): boolean {
    if (this.#open.has(node)) {
      return true;
    }
    this.#open.add(node);
    try {
      return judge();
    } finally {
      this.#open.delete(node);
    }
  }
}

/** A number by its form: a literal or the result of an operator that only makes numbers. */
const isNumber = (node: ts.Expression): boolean =>
  ts.isNumericLiteral(node) ||
  (ts.isParenthesizedExpression(node) && isNumber(node.expression)) ||
  (ts.isBinaryExpression(node) &&
    [
      ts.SyntaxKind.MinusToken,
      ts.SyntaxKind.AsteriskToken,
      ts.SyntaxKind.SlashToken,
      ts.SyntaxKind.PercentToken,
      ts.SyntaxKind.AmpersandToken,
      ts.SyntaxKind.BarToken,
      ts.SyntaxKind.CaretToken,
      ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
    ].includes(node.operatorToken.kind));

const isConstant = (node: ts.Node): node is ts.VariableDeclaration =>
  ts.isVariableDeclaration(node) && (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) !== 0;

const isAsync = (node: FunctionNode): boolean =>
  ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) === true;

/**
 * The function a name certainly stands for: declared once with its body, by `function` or `const`,
 * and never assigned.
 */
export function fixedFunction(sources: Sources, declaration: ts.Node): FunctionNode | undefined {
  if (!(ts.isFunctionDeclaration(declaration) || isConstant(declaration))) {
    return undefined;
  }
  const name = declaration.name?.getText();
  const twice = declaration.getSourceFile().statements.filter((statement) =>
    ts.isVariableStatement(statement)
      ? statement.declarationList.declarations.some((one) => one.name.getText() === name)
      : ts.isFunctionDeclaration(statement) && statement.name?.getText() === name,
  );
  const called = functionOf(declaration);
  // A TypeScript overload or ambient signature has no body to read.
  return twice.length > 1 || called?.body === undefined || isReassigned(sources, declaration) ? undefined : called;
}

/** Whether some file assigns the name of a function after declaring it. */
function isReassigned(sources: Sources, declaration: ts.Node): boolean {
  const visit = (node: ts.Node): true | undefined => {
    if (ts.isIdentifier(node)) {
      const binding = isWritten(node) ? sources.binding(node) : undefined;
      if (binding?.kind === 'entity' && binding.declaration === declaration) {
        return true;
      }
    }
    return ts.forEachChild(node, visit);
  };
  return [...sources.files.values()].some((source) => visit(source) === true);
}

/** An element, the length or a `map` that cannot change the value: a read at module level. */
export function isPartRead(reference: ts.Expression): boolean {
  const parent = reference.parent;
  if (!isAccessOf(parent, reference) || isWritten(parent)) {
    return false;
  }
  const call = parent.parent;
  if (ts.isCallExpression(call) && call.expression === parent) {
    return propertyName(parent) === 'map' && takesNoArray(call.arguments[0]);
  }
  if (ts.isPropertyAccessExpression(parent)) {
    return propertyName(parent) === 'length';
  }
  return !ts.isStringLiteralLike(parent.argumentExpression);
}
