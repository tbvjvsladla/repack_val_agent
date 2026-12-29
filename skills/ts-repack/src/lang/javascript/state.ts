// Which uses of a module value are known to only read it (references/engine.md section 8).
import ts from 'typescript';
import { fixedFunction, isPartRead } from './primitive.ts';
import type { Sources } from './sources.ts';
import { functionOf, isAccessOf, isAssignment, isInFunction, isReference, isWrapper, isWritten, nameText, propertyName, type FunctionNode } from './syntax.ts';
import { held, ownMethod, valueOf, type Held } from './values.ts';

const words = (text: string): ReadonlySet<string> => new Set(text.split(' '));

const MUTATORS = words('add clear copyWithin delete fill pop push reverse set setTime shift sort splice unshift');
/** Methods of the built-in containers, strings, numbers, regular expressions and dates that change nothing. */
const READERS = words(
  'at charAt charCodeAt codePointAt concat endsWith entries every exec filter find findIndex findLast findLastIndex flat ' +
    'flatMap forEach get getDate getDay getFullYear getHours getMilliseconds getMinutes getMonth getSeconds getTime ' +
    'getUTCDate getUTCDay getUTCFullYear getUTCHours getUTCMonth has hasOwnProperty includes indexOf join keys lastIndexOf ' +
    'localeCompare map match matchAll padEnd padStart reduce reduceRight repeat replace replaceAll search slice some split ' +
    'startsWith substring test toFixed toISOString toLocaleString toLowerCase toReversed toSorted toString toUpperCase trim ' +
    'valueOf values',
);
/** Readers that call their first argument with each element. */
const ITERATORS = words('every filter find findIndex findLast findLastIndex flatMap forEach map some');
const ELEMENT_RESULTS = words('at find findLast get');
const COPY_RESULTS = words('concat filter flat slice toReversed toSorted');
/** Calls that neither keep nor change their arguments. */
const INSPECTS = words(
  'Array.isArray Boolean JSON.stringify Number Object.hasOwn Object.keys String isFinite isNaN parseFloat parseInt structuredClone',
);
const COPIES = words('Array.from Object.entries Object.values Object.freeze Set Map');
/** Methods that only compare their argument with what they hold. */
const COMPARES = words('endsWith has includes indexOf lastIndexOf startsWith');
const PATTERN_USERS = words('match matchAll replace replaceAll search split');
const PURE_CALLBACKS = words('Boolean Number String isFinite isNaN parseFloat parseInt');

type Report = (detail: string) => void;

/** Follows a module value through the expressions and local names that receive it. */
export class Uses {
  readonly #sources: Sources;
  readonly #report: Report;
  readonly #bound = new Set<string>();

  constructor(sources: Sources, report: Report) {
    this.#sources = sources;
    this.#report = report;
  }

  /** `declaration` is given when the expression names a module value itself, not a part of one. */
  use(expression: ts.Expression, value: Held, declaration?: ts.Node): void {
    const parent = expression.parent;
    if (isWritten(expression)) {
      this.#report('is changed');
    } else if (value.depth <= 0) {
      return;
    } else if (isWrapper(parent)) {
      this.use(parent, value, declaration);
    } else if (isAccessOf(parent, expression)) {
      this.#member(parent, value, declaration);
    } else if (ts.isElementAccessExpression(parent) || ts.isComputedPropertyName(parent)) {
      return;
    } else if (ts.isBinaryExpression(parent)) {
      this.#operand(expression, parent, value);
    } else if (ts.isConditionalExpression(parent)) {
      if (parent.condition !== expression) {
        this.use(parent, value);
      }
    } else if (ts.isForOfStatement(parent) && parent.expression === expression) {
      this.#loop(parent, value);
    } else if (ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent)) {
      if (value.depth > 1) {
        this.#report('hands out its elements');
      }
    } else if (ts.isVariableDeclaration(parent) || ts.isParameter(parent)) {
      // At module level a value built from another one is judged where it is used.
      if (isInFunction(parent)) {
        this.#bind(parent.name, value);
      }
    } else if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
      if (parent.expression === expression) {
        this.#report('is called, and what it does is unknown');
      } else {
        this.#argument(expression, parent, value);
      }
    } else if (!isHarmless(expression, parent) && isInFunction(expression)) {
      this.#report('leaves through an alias or a return');
    }
  }

  #member(access: ts.PropertyAccessExpression | ts.ElementAccessExpression, value: Held, declaration?: ts.Node): void {
    const name = propertyName(access);
    const call = access.parent;
    if (value.kind === 'stateless') {
      this.#stateless(access, name, value);
      return;
    }
    if (ts.isCallExpression(call) && call.expression === access) {
      if (name === undefined || !(declaration && ownMethod(declaration, name))) {
        this.#method(call, access, name, value);
      }
      return;
    }
    if (name === 'length' || name === 'size') {
      if (isWritten(access)) {
        this.#report('is changed');
      }
      return;
    }
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
      this.#report(`hands out its ${name}`);
    } else if (name !== undefined && (MUTATORS.has(name) || READERS.has(name)) && value.depth === 1) {
      this.#report(`hands out its method ${name}`);
    } else {
      this.use(access, held(value.depth - 1));
    }
  }

  /** A listed method is called, or a bound `compare` or `format` is handed to `sort` or `map`. */
  #stateless(access: ts.Expression, name: string | undefined, value: Held): void {
    const parent = access.parent;
    const listed = name !== undefined && value.methods?.has(name) === true;
    if (listed && ts.isCallExpression(parent) && parent.expression === access) {
      // With options `decode` keeps the bytes of a character for the next call.
      if (name === 'decode' && (parent.arguments.length > 1 || parent.arguments.some(ts.isSpreadElement))) {
        this.#report(`is called through ${access.getText()} with options`);
      }
      return;
    }
    const bound = listed && (name === 'compare' || name === 'format');
    // These only call it; another function could keep it and set a property on it.
    const calls =
      ts.isCallExpression(parent) &&
      ts.isPropertyAccessExpression(parent.expression) &&
      ['map', 'sort', 'toSorted'].includes(parent.expression.name.text) &&
      parent.arguments[0] === access;
    if (!(bound && calls)) {
      this.#report(`hands out ${access.getText()}`);
    }
  }

  #method(call: ts.CallExpression, access: ts.Expression, name: string | undefined, value: Held): void {
    const through = `is called through ${access.getText()}`;
    const sticky = value.kind === 'sticky' && (name === 'exec' || name === 'test');
    if (name === undefined || sticky || value.kind === 'opaque' || MUTATORS.has(name) || !READERS.has(name)) {
      this.#report(through);
      return;
    }
    const map = value.kind === 'map';
    const element = value.depth - (map ? 2 : 1);
    const [callback] = call.arguments;
    if (ITERATORS.has(name)) {
      this.#callback(callback, [held(element), held(0), value]);
    } else if (name === 'reduce' || name === 'reduceRight') {
      const first = call.arguments.length < 2 ? held(element) : held(0);
      this.#callback(callback, [first, held(element), held(0), value]);
    } else if (name === 'sort' || name === 'toSorted') {
      this.#callback(callback, [held(element), held(element)]);
    }
    if (ELEMENT_RESULTS.has(name)) {
      this.use(call, held(element));
    } else if (COPY_RESULTS.has(name) && value.depth > 1) {
      this.use(call, held(value.depth));
    } else if (name === 'values') {
      this.use(call, held(map ? value.depth - 1 : value.depth));
    } else if (name === 'entries') {
      this.use(call, held(map ? value.depth : value.depth + 1));
    }
  }

  /** What an inline or unit function does with the values it is called with. */
  #callback(callback: ts.Expression | undefined, params: Held[]): void {
    if (callback === undefined) {
      return;
    }
    let called: ts.SignatureDeclaration | undefined =
      ts.isArrowFunction(callback) || ts.isFunctionExpression(callback) ? callback : undefined;
    if (ts.isIdentifier(callback)) {
      const binding = this.#sources.binding(callback);
      if (binding.kind === 'global' && PURE_CALLBACKS.has(callback.text)) {
        return;
      }
      // A TypeScript overload or ambient signature has no body to read.
      const found = binding.kind === 'entity' ? functionOf(binding.declaration) : undefined;
      called = found?.body === undefined ? undefined : found;
    }
    if (called === undefined) {
      if (params.some((param) => param.depth > 0)) {
        this.#report(`hands its elements to ${callback.getText()}`);
      }
      return;
    }
    called.parameters.forEach((parameter, index) => {
      const value = params[index];
      if (value !== undefined) {
        this.#bind(parameter.name, value);
      }
    });
  }

  #operand(expression: ts.Expression, parent: ts.BinaryExpression, value: Held): void {
    const operator = parent.operatorToken.kind;
    const left = parent.left === expression;
    const either = operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken;
    if (either || (!left && operator === ts.SyntaxKind.AmpersandAmpersandToken)) {
      this.use(parent, value);
    } else if (!left && operator === ts.SyntaxKind.CommaToken) {
      this.use(parent, value);
    } else if (!left && isAssignment(operator) && keepsValue(operator)) {
      this.#report('is assigned to another name');
    }
  }

  #loop(loop: ts.ForOfStatement, value: Held): void {
    const [variable] = ts.isVariableDeclarationList(loop.initializer) ? loop.initializer.declarations : [];
    if (variable !== undefined) {
      this.#bind(variable.name, held(value.depth - 1));
    } else if (value.depth > 1) {
      this.#report('hands out its elements');
    }
  }

  /** The function of the original that a call certainly runs. */
  #helper(callee: ts.Expression): FunctionNode | undefined {
    if (!ts.isIdentifier(callee)) {
      return undefined;
    }
    const binding = this.#sources.binding(callee);
    if (binding.kind !== 'entity') {
      return undefined;
    }
    return fixedFunction(this.#sources, binding.declaration);
  }

  /** Judges the helper's parameter as another name of the value; false when which one is not certain. */
  #pass(helper: FunctionNode, call: ts.CallExpression, argument: ts.Expression, value: Held): boolean {
    const index = call.arguments.indexOf(argument);
    const parameter = helper.parameters[index];
    const shifted = call.arguments.slice(0, index).some(ts.isSpreadElement);
    const unclear = helper.parameters
      .slice(0, index + 1)
      .some((param) => param.dotDotDotToken !== undefined || param.name.getText() === 'this');
    if (parameter === undefined || shifted || unclear || helper.asteriskToken !== undefined || usesArguments(helper)) {
      return false;
    }
    this.#bind(parameter.name, value);
    return true;
  }

  #argument(expression: ts.Expression, call: ts.CallExpression | ts.NewExpression, value: Held): void {
    const callee = call.expression.getText();
    const helper = ts.isCallExpression(call) ? this.#helper(call.expression) : undefined;
    if (helper !== undefined && ts.isCallExpression(call)) {
      if (!this.#pass(helper, call, expression, value)) {
        this.#report(`is passed to ${callee}`);
      }
      return;
    }
    const method = ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : '';
    const pattern = PATTERN_USERS.has(method) && call.arguments?.[0] === expression && isPattern(this.#sources, expression);
    if (INSPECTS.has(callee) || callee.startsWith('Math.') || COMPARES.has(method) || pattern) {
      return;
    }
    if (!COPIES.has(callee) || call.arguments?.[0] !== expression) {
      this.#report(`is passed to ${callee}`);
      return;
    }
    if (callee === 'Array.from') {
      this.#callback(call.arguments[1], [held(value.depth - 1)]);
    }
    if (value.depth > 1) {
      this.use(call, held(callee === 'Object.entries' ? value.depth + 1 : value.depth));
    }
  }

  /** Every use of a local name that now stands for a part of the module value. */
  #bind(name: ts.BindingName, value: Held): void {
    if (value.depth <= 0) {
      return;
    }
    if (!ts.isIdentifier(name)) {
      for (const element of name.elements) {
        if (ts.isBindingElement(element)) {
          this.#bind(element.name, held(element.dotDotDotToken ? value.depth : value.depth - 1));
        }
      }
      return;
    }
    const declaration = name.parent;
    const key = `${declaration.getSourceFile().fileName}:${declaration.pos}:${value.depth}`;
    if (this.#bound.has(key)) {
      return;
    }
    this.#bound.add(key);
    const scope = ts.findAncestor(declaration.parent, (node) => ts.isFunctionLike(node) || ts.isSourceFile(node));
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node !== name && node.text === name.text) {
        if (this.#sources.declarationOf(node) === declaration && !isRebound(node)) {
          this.use(node, value);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(scope ?? declaration.getSourceFile());
  }
}

const usesArguments = (node: ts.Node): boolean =>
  (ts.isIdentifier(node) && node.text === 'arguments') ||
  ts.forEachChild(node, (child) => usesArguments(child) || undefined) === true;

/**
 * Whether every use of a module array leaves it an array of primitives: elements and the length are
 * read at module level, and inside functions every use is a known read.
 */
export function isUntouched(sources: Sources, declaration: ts.VariableDeclaration): boolean {
  if (checking.has(declaration)) {
    return true;
  }
  checking.add(declaration);
  let untouched = true;
  const uses = new Uses(sources, () => {
    untouched = false;
  });
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) {
      return;
    }
    if (ts.isIdentifier(node) && node !== declaration.name && isReference(node)) {
      const binding = sources.binding(node);
      if (binding.kind === 'entity' && binding.declaration === declaration) {
        if (isInFunction(node)) {
          uses.use(node, held(1), declaration);
        } else if (!ts.isExportAssignment(node.parent) && !isPartRead(node)) {
          untouched = false;
        }
      } else if (binding.kind === 'sibling') {
        // Through a namespace the array could be written without its name being bound here.
        const access = node.parent;
        if (isAccessOf(access, node) && propertyName(access) === declaration.name.getText()) {
          untouched = false;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  try {
    sources.files.forEach(visit);
  } finally {
    checking.delete(declaration);
  }
  return untouched;
}

/** The declarations `isUntouched` is looking at. */
const checking = new Set<ts.Node>();

/** `x = value` for a bare local name changes only the name. */
const isRebound = (node: ts.Identifier): boolean =>
  ts.isBinaryExpression(node.parent) && node.parent.left === node && isAssignment(node.parent.operatorToken.kind);

/** `=`, `||=`, `&&=` and `??=` keep the value itself; arithmetic assignments make a new primitive. */
const keepsValue = (operator: ts.SyntaxKind): boolean =>
  operator === ts.SyntaxKind.EqualsToken ||
  operator === ts.SyntaxKind.BarBarEqualsToken ||
  operator === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
  operator === ts.SyntaxKind.QuestionQuestionEqualsToken;

/** Positions that look at a value without keeping it. */
function isHarmless(expression: ts.Expression, parent: ts.Node): boolean {
  if (ts.isForStatement(parent)) {
    return parent.initializer !== expression;
  }
  return (
    ts.isPrefixUnaryExpression(parent) ||
    ts.isTypeOfExpression(parent) ||
    ts.isVoidExpression(parent) ||
    ts.isTemplateSpan(parent) ||
    ts.isIfStatement(parent) ||
    ts.isWhileStatement(parent) ||
    ts.isDoStatement(parent) ||
    ts.isSwitchStatement(parent) ||
    ts.isCaseClause(parent) ||
    ts.isExpressionStatement(parent) ||
    ts.isForInStatement(parent)
  );
}

function isPattern(sources: Sources, expression: ts.Expression): boolean {
  if (!ts.isIdentifier(expression)) {
    return false;
  }
  const binding = sources.binding(expression);
  return (
    binding.kind === 'entity' &&
    ts.isVariableDeclaration(binding.declaration) &&
    binding.declaration.initializer !== undefined &&
    ts.isRegularExpressionLiteral(binding.declaration.initializer)
  );
}

/** A static field of a class by name, as the value it starts with. */
export function staticMember(sources: Sources, declaration: ts.Node, name: string | undefined): Held {
  if (name === 'length' || name === 'name') {
    return held(0);
  }
  if (ts.isClassDeclaration(declaration) && name !== undefined) {
    const member = declaration.members.find((found) => nameText(found.name) === name && isStatic(found));
    if (member !== undefined && ts.isMethodDeclaration(member)) {
      return held(0);
    }
    if (member !== undefined && ts.isPropertyDeclaration(member) && member.initializer !== undefined) {
      const value = valueOf(sources, member.initializer);
      // A primitive static field can later hold anything only through a write, which is reported itself.
      return value;
    }
  }
  return held(Infinity);
}

export const isStatic = (node: ts.ClassElement): boolean =>
  ts.canHaveModifiers(node) &&
  (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword);
