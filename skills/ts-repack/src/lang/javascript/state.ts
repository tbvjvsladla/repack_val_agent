// Which uses of a module value are known to only read it (references/engine.md section 8).
import ts from 'typescript';
import { changedOnLoad, isExported } from './loading.ts';
import type { Sources } from './sources.ts';
import { globalName, isBuiltInReceiver, isGlobal, isReplaced, mayDefine, storesObject } from './trust.ts';
import { functionOf, isAccessOf, isAssignment, isInFunction, isWrapper, isWritten, nameText, propertyName, unwrapped, usesThis } from './syntax.ts';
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
  readonly #loading: boolean;
  readonly #bound = new Set<string>();
  /** Functions whose results are only read by the built-in that calls them. */
  readonly #consumed = new Set<ts.Node>();

  /** `loading` judges code that runs on import: there a name or an escape counts at module level too. */
  constructor(sources: Sources, report: Report, loading = false) {
    this.#sources = sources;
    this.#report = report;
    this.#loading = loading;
  }

  /** `declaration` is given when the expression names a module value itself, not a part of one. */
  use(expression: ts.Expression, value: Held, declaration?: ts.Node): void {
    const parent = expression.parent;
    if (isWritten(expression)) {
      this.#report('is changed');
    } else if (value.depth <= 0 || (this.#loading && isExported(expression))) {
      return;
    } else if (this.#loading && this.#collected(expression, value)) {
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
      if (this.#loading || isInFunction(parent)) {
        this.#bind(parent.name, value);
      }
    } else if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
      if (parent.expression === expression) {
        this.#report('is called, and what it does is unknown');
      } else {
        this.#argument(expression, parent, value);
      }
    } else if (!isHarmless(expression, parent) && (this.#loading || isInFunction(expression))) {
      if (!this.#isConsumed(expression)) {
        this.#report('leaves through an alias or a return');
      }
    }
  }

  /** A literal that takes the value or its parts is followed like the value itself, one level up. */
  #collected(expression: ts.Expression, value: Held): boolean {
    const parent = expression.parent;
    if (ts.isArrayLiteralExpression(parent)) {
      this.use(parent, held(value.depth + 1));
    } else if (ts.isShorthandPropertyAssignment(parent) || ts.isPropertyAssignment(parent)) {
      this.use(parent.parent, held(value.depth + 1));
    } else if (ts.isSpreadAssignment(parent) || (ts.isSpreadElement(parent) && ts.isArrayLiteralExpression(parent.parent))) {
      // A new literal that takes primitives shares nothing with the value, whatever is done to it.
      if (value.depth > 1) {
        this.use(parent.parent, value);
      }
    } else {
      return false;
    }
    return true;
  }

  #isConsumed(expression: ts.Expression): boolean {
    const parent = expression.parent;
    const owner = ts.findAncestor(parent, ts.isFunctionLike);
    const returned = ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === expression);
    return returned && owner !== undefined && this.#consumed.has(owner);
  }

  #member(access: ts.PropertyAccessExpression | ts.ElementAccessExpression, value: Held, declaration?: ts.Node): void {
    const name = propertyName(access);
    const call = access.parent;
    if (ts.isCallExpression(call) && call.expression === access) {
      const own = name !== undefined && declaration !== undefined && ownMethod(this.#sources, declaration, name);
      if (name === undefined || !own || isReplaced(this.#sources, name)) {
        this.#method(call, access, name, value);
      }
      return;
    }
    if ((name === 'length' || name === 'size') && !storesObject(this.#sources, name)) {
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

  #method(call: ts.CallExpression, access: ts.Expression, name: string | undefined, value: Held): void {
    const through = `is called through ${access.getText()}`;
    const sticky = value.kind === 'sticky' && (name === 'exec' || name === 'test');
    const unknown = name === undefined || isReplaced(this.#sources, name);
    if (unknown || sticky || value.kind === 'opaque' || MUTATORS.has(name) || !READERS.has(name)) {
      this.#report(through);
      return;
    }
    const map = value.kind === 'map';
    const element = value.depth - (map ? 2 : 1);
    const [callback] = call.arguments;
    if (ITERATORS.has(name)) {
      // A `Map` gives its callback the key and a `Set` the element again where an array gives the index.
      const second = value.kind === 'plain' ? held(0) : held(element);
      this.#callback(callback, [held(element), second, value]);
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
      if (PURE_CALLBACKS.has(callback.text) && isGlobal(this.#sources, callback)) {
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

  #argument(expression: ts.Expression, call: ts.CallExpression | ts.NewExpression, value: Held): void {
    const callee = globalName(this.#sources, call.expression);
    const [first, second] = call.arguments ?? [];
    if (callee === 'Object.freeze' && !this.#loading && isInFunction(call)) {
      this.#report('is frozen');
    } else if (callee !== undefined && (INSPECTS.has(callee) || callee.startsWith('Math.'))) {
      if (callee === 'JSON.stringify' && first === expression) {
        this.#replacer(second, value);
      }
    } else if (!this.#onlyCompares(expression, call) && !this.#copiesPrimitives(expression, call, value)) {
      if (callee === undefined || !COPIES.has(callee) || first !== expression) {
        this.#report(`is passed to ${call.expression.getText()}`);
        return;
      }
      if (callee === 'Array.from') {
        this.#callback(second, [held(value.depth - 1)]);
      }
      if (value.depth > 1) {
        this.use(call, held(callee === 'Object.entries' ? value.depth + 1 : value.depth));
      }
    }
  }

  /**
   * On import, a value of primitives copied by `Object.assign` onto a new literal or by a built-in `concat`.
   * In a function these calls stay refused.
   */
  #copiesPrimitives(expression: ts.Expression, call: ts.CallExpression | ts.NewExpression, value: Held): boolean {
    if (!this.#loading || value.depth > 1) {
      return false;
    }
    if (globalName(this.#sources, call.expression) === 'Object.assign') {
      const [first] = call.arguments ?? [];
      const target = first === undefined || first === expression ? undefined : unwrapped(first);
      return target !== undefined && (ts.isObjectLiteralExpression(target) || ts.isArrayLiteralExpression(target));
    }
    return (
      ts.isPropertyAccessExpression(call.expression) &&
      call.expression.name.text === 'concat' &&
      isBuiltInReceiver(this.#sources, call.expression.expression, 'concat')
    );
  }

  /** A built-in method that compares its argument, or a string method that takes a pattern. */
  #onlyCompares(expression: ts.Expression, call: ts.CallExpression | ts.NewExpression): boolean {
    if (!ts.isPropertyAccessExpression(call.expression)) {
      return false;
    }
    const { expression: receiver, name } = call.expression;
    const method = name.text;
    if (COMPARES.has(method) && isBuiltInReceiver(this.#sources, receiver, method)) {
      return true;
    }
    if (!PATTERN_USERS.has(method) || call.arguments?.[0] !== expression || !isPattern(this.#sources, expression)) {
      return false;
    }
    // A string from outside has the built-in method unless the original defines one of that name itself.
    return isBuiltInReceiver(this.#sources, receiver, method) || !mayDefine(this.#sources, method);
  }

  /** `JSON.stringify` calls a replacer function with every part of what it writes, held by `this`. */
  #replacer(replacer: ts.Expression | undefined, value: Held): void {
    if (replacer === undefined || replacer.kind === ts.SyntaxKind.NullKeyword || this.#isList(replacer)) {
      return;
    }
    const binding = ts.isIdentifier(replacer) ? this.#sources.binding(replacer) : undefined;
    const called = functionOf(binding?.kind === 'entity' ? binding.declaration : replacer);
    if (called !== undefined) {
      if (!ts.isArrowFunction(called) && usesThis(called)) {
        this.#report('hands the objects that hold its parts to a replacer');
      }
      this.#consumed.add(called);
    } else if (ts.isIdentifier(replacer) && replacer.text === 'undefined' && isGlobal(this.#sources, replacer)) {
      return;
    }
    this.#callback(replacer, [held(0), value]);
  }

  /** An array of property names in the replacer position. */
  #isList(replacer: ts.Expression): boolean {
    const binding = ts.isIdentifier(replacer) ? this.#sources.binding(replacer) : undefined;
    const declared = binding?.kind === 'entity' ? binding.declaration : undefined;
    const value = declared && ts.isVariableDeclaration(declared) ? declared.initializer : replacer;
    return value !== undefined && ts.isArrayLiteralExpression(value);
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
    ts.isRegularExpressionLiteral(binding.declaration.initializer) &&
    !changedOnLoad(sources).has(binding.declaration)
  );
}

/** A static field of a class by name, as the value it starts with. */
export function staticMember(sources: Sources, declaration: ts.Node, name: string | undefined): Held {
  if (name !== undefined && isReplaced(sources, name)) {
    return held(Infinity);
  }
  if (ts.isClassDeclaration(declaration) && name !== undefined) {
    const member = declaration.members.find((found) => nameText(found.name) === name && isStatic(found));
    if (member === undefined && (name === 'length' || name === 'name')) {
      return held(0);
    }
    if (member !== undefined && ts.isMethodDeclaration(member)) {
      return held(0);
    }
    if (member !== undefined && ts.isPropertyDeclaration(member) && member.initializer !== undefined) {
      const value = valueOf(sources, member.initializer);
      // A primitive static field can later hold anything only through a write, which is reported itself.
      return changedOnLoad(sources).has(member) ? held(Infinity, value.kind) : value;
    }
  }
  return name === 'length' || name === 'name' ? held(0) : held(Infinity);
}

export const isStatic = (node: ts.ClassElement): boolean =>
  ts.canHaveModifiers(node) &&
  (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword);
