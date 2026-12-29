// Which names in the source of one original can be taken for what the language gives them: a global, or
// a method of a built-in value. Names are judged over all files, because a change made while loading one
// file holds for every other (references/engine.md section 8).
import ts from 'typescript';
import { changedOnLoad, isExported } from './loading.ts';
import type { Sources } from './sources.ts';
import { isStatic } from './state.ts';
import { functionOf, isAccessOf, isWrapper, isWritten, nameText, propertyName, unwrapped, usesThis } from './syntax.ts';

const words = (text: string): ReadonlySet<string> => new Set(text.split(' '));

/** Globals that hold functions under names; giving one away lets the receiver replace them. */
const NAMESPACES = words('Array JSON Math Object Reflect');
/** Calls that change the object given first. */
const MODIFIERS = words('assign defineProperties defineProperty deleteProperty set setPrototypeOf');
/** Global calls whose result is a primitive or a built-in value. */
const BUILT_IN_CALLS = words(
  'Array.from Array.of JSON.parse JSON.stringify Number Object.entries Object.keys Object.values String',
);
const BUILT_IN_CONSTRUCTORS = words('Array Map Set');
/** Methods of built-in values whose result is again a primitive or a built-in value. */
const BUILDERS = words(
  'charAt concat entries filter flat join keys map padEnd padStart repeat slice split substring toFixed ' +
    'toLowerCase toReversed toSorted toString toUpperCase trim trimEnd trimStart values',
);

/** What the whole original does to names. */
interface Names {
  /** Globals assigned another value. */
  rebound: Set<string>;
  /** Namespaces whose members are assigned, or that are given away. */
  patched: Set<string>;
  /** A prototype of a built-in is reachable for changes, or code is built from text. */
  distrusted: boolean;
  /** The original makes a `Proxy`, which answers to any name. */
  proxied: boolean;
  /** Names under which an object gets a function of its own. */
  defined: Set<string>;
  /** Names under which a function is put that the object's own source does not show as its method. */
  attached: Set<string>;
  /** A function is put under a name that is only known when the code runs. */
  anyName: boolean;
  /** `Object.assign` or `defineProperties` copies properties, so a defined method can end up elsewhere. */
  merged: boolean;
  /** Names under which an object keeps another object. */
  objects: Set<string>;
}

const cache = new WeakMap<Sources, Names>();

function namesOf(sources: Sources): Names {
  let names = cache.get(sources);
  if (names === undefined) {
    names = {
      rebound: new Set(),
      patched: new Set(),
      distrusted: false,
      proxied: false,
      defined: new Set(),
      attached: new Set(),
      anyName: false,
      merged: false,
      objects: new Set(),
    };
    // Stored before it is filled, so that resolving a value on the way cannot start over.
    cache.set(sources, names);
    for (const source of sources.files.values()) {
      scan(sources, source, names);
    }
  }
  return names;
}

function scan(sources: Sources, node: ts.Node, names: Names): void {
  if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) {
    return;
  }
  if (ts.isIdentifier(node) && sources.binding(node).kind === 'global') {
    scanGlobal(node, names);
  } else if (ts.isObjectLiteralElementLike(node) || ts.isClassElement(node)) {
    scanMember(sources, node, names);
  } else if (ts.isBinaryExpression(node)) {
    scanAssignment(sources, node, names);
  } else if (ts.isCallExpression(node)) {
    scanModifier(node, names);
  }
  ts.forEachChild(node, (child) => scan(sources, child, names));
}

function scanGlobal(name: ts.Identifier, names: Names): void {
  const parent = name.parent;
  const named = ts.isPropertyAccessExpression(parent) ? parent.name === name : (parent as ts.NamedDeclaration).name === name;
  if (named && !ts.isShorthandPropertyAssignment(parent)) {
    return;
  }
  let text = name.text;
  let whole: ts.Expression = name;
  if ((text === 'globalThis' || text === 'global') && isAccessOf(parent, name)) {
    text = propertyName(parent) ?? text;
    whole = parent;
  }
  const root = whole;
  let prototype = false;
  while (isAccessOf(whole.parent, whole) || isWrapper(whole.parent)) {
    prototype ||= isAccessOf(whole.parent, whole) && ['prototype', '__proto__'].includes(propertyName(whole.parent) ?? '');
    whole = whole.parent as ts.Expression;
  }
  const invoked = ts.isCallExpression(whole.parent) || ts.isNewExpression(whole.parent);
  names.proxied ||= text === 'Proxy' && invoked;
  names.distrusted ||= (text === 'eval' || text === 'Function') && invoked;
  if (isWritten(whole)) {
    if (prototype || text === 'globalThis' || text === 'global') {
      names.distrusted = true;
    } else if (whole === root) {
      names.rebound.add(text);
    } else {
      names.patched.add(text);
    }
    return;
  }
  if (!isGivenAway(whole)) {
    return;
  }
  // A method taken from a prototype changes nothing; the prototype itself can be changed by whoever gets it.
  const itself = isAccessOfPrototype(whole);
  if (itself || text === 'globalThis' || text === 'global') {
    names.distrusted = true;
  } else if (whole === root && NAMESPACES.has(text)) {
    names.patched.add(text);
  }
}

const isAccessOfPrototype = (node: ts.Expression): boolean =>
  ['prototype', '__proto__'].includes(propertyName(node) ?? '');

/** Whether the value is kept or passed on, so that something else can change it. */
function isGivenAway(expression: ts.Expression): boolean {
  const parent = expression.parent;
  if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
    return parent.expression !== expression;
  }
  if (ts.isVariableDeclaration(parent)) {
    return parent.initializer === expression && ts.isIdentifier(parent.name);
  }
  if (ts.isBinaryExpression(parent)) {
    return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === expression;
  }
  return (
    ts.isPropertyAssignment(parent) ||
    ts.isShorthandPropertyAssignment(parent) ||
    ts.isArrayLiteralExpression(parent) ||
    ts.isReturnStatement(parent) ||
    ts.isArrowFunction(parent)
  );
}

/** Whether the value can be a function; `unsure` answers for what the source does not show. */
function canBeFunction(sources: Sources, value: ts.Expression, unsure: boolean, seen = new Set<ts.Node>()): boolean {
  const node = unwrapped(value);
  if (functionOf(node) || ts.isClassExpression(node)) {
    return true;
  }
  if (
    ts.isLiteralExpression(node) ||
    ts.isTemplateExpression(node) ||
    ts.isArrayLiteralExpression(node) ||
    ts.isObjectLiteralExpression(node) ||
    ts.isPrefixUnaryExpression(node) ||
    ts.isTypeOfExpression(node)
  ) {
    return false;
  }
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    const either =
      operator === ts.SyntaxKind.BarBarToken ||
      operator === ts.SyntaxKind.QuestionQuestionToken ||
      operator === ts.SyntaxKind.AmpersandAmpersandToken;
    return either && [node.left, node.right].some((side) => canBeFunction(sources, side, unsure, seen));
  }
  if (ts.isIdentifier(node)) {
    const declaration = sources.declarationOf(node);
    if (declaration !== undefined && !seen.has(declaration)) {
      seen.add(declaration);
      const binding = sources.binding(node);
      const found = binding.kind === 'entity' ? binding.declaration : declaration;
      if (functionOf(found) || ts.isClassDeclaration(found)) {
        return true;
      }
      if (ts.isVariableDeclaration(found) && found.initializer !== undefined) {
        return canBeFunction(sources, found.initializer, unsure, seen);
      }
    }
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'bind') {
    return true;
  }
  return unsure;
}

const isObject = (value: ts.Expression): boolean =>
  ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value) || ts.isNewExpression(value);

/** The name of a member; a computed name counts when it is written as a literal. */
function memberName(name: ts.PropertyName): string | undefined {
  if (!ts.isComputedPropertyName(name)) {
    return nameText(name);
  }
  return ts.isStringLiteralLike(name.expression) ? name.expression.text : undefined;
}

/** `Symbol.iterator` and the like name no method that is called by a string name. */
const isSymbolName = (name: ts.PropertyName): boolean =>
  ts.isComputedPropertyName(name) &&
  ts.isPropertyAccessExpression(name.expression) &&
  name.expression.expression.getText() === 'Symbol';

function scanMember(sources: Sources, member: ts.ObjectLiteralElementLike | ts.ClassElement, names: Names): void {
  if (member.name === undefined || isSymbolName(member.name)) {
    return;
  }
  const name = memberName(member.name);
  let value: ts.Expression | undefined;
  if (ts.isPropertyAssignment(member) || ts.isPropertyDeclaration(member)) {
    value = member.initializer;
  } else if (ts.isShorthandPropertyAssignment(member)) {
    value = member.name;
  }
  const method = ts.isMethodDeclaration(member) || ts.isAccessor(member);
  if (name === undefined) {
    names.anyName ||= method || (value !== undefined && canBeFunction(sources, value, false));
    return;
  }
  // What a module exports under a name is what its caller gets, not a method of a value inside it.
  const exported = ts.isObjectLiteralExpression(member.parent) && isExported(member.parent);
  if (!exported && (method || (value !== undefined && canBeFunction(sources, value, false)))) {
    names.defined.add(name);
  }
  if (value !== undefined && needsItsObject(sources, value)) {
    names.attached.add(name);
  }
  if (value !== undefined && isObject(unwrapped(value))) {
    names.objects.add(name);
  }
}

/**
 * Whether a function put into a literal by reference can change the object that holds it: it uses
 * `this`, or it is made where the source does not show it. A function written in place is judged there,
 * and one referred to by name is followed like any other.
 */
function needsItsObject(sources: Sources, value: ts.Expression): boolean {
  const node = unwrapped(value);
  if (ts.isCallExpression(node)) {
    return canBeFunction(sources, node, false);
  }
  if (!ts.isIdentifier(node)) {
    return false;
  }
  const binding = sources.binding(node);
  const found = binding.kind === 'entity' ? functionOf(binding.declaration) : undefined;
  return found !== undefined && !ts.isArrowFunction(found) && usesThis(found);
}

/** `this.name = value` in a constructor or a method of a class writes to an instance. */
function writesInstance(left: ts.PropertyAccessExpression | ts.ElementAccessExpression): boolean {
  if (left.expression.kind !== ts.SyntaxKind.ThisKeyword) {
    return false;
  }
  const owner = ts.findAncestor(left.parent, (node) => ts.isFunctionLike(node) && !ts.isArrowFunction(node));
  return owner !== undefined && ts.isClassElement(owner) && !isStatic(owner);
}

function scanAssignment(sources: Sources, node: ts.BinaryExpression, names: Names): void {
  const { left, right, operatorToken } = node;
  const operator = operatorToken.kind;
  const keeps =
    operator === ts.SyntaxKind.EqualsToken ||
    operator === ts.SyntaxKind.BarBarEqualsToken ||
    operator === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
    operator === ts.SyntaxKind.QuestionQuestionEqualsToken;
  if (!keeps || !(ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left))) {
    return;
  }
  // An export is read by the caller of the module, not as a method of a value inside it.
  if (/^(module\.)?exports\b/.test(left.getText()) || writesInstance(left)) {
    return;
  }
  const name = propertyName(left);
  if (name === undefined) {
    names.anyName ||= canBeFunction(sources, right, false);
    return;
  }
  if (canBeFunction(sources, right, true)) {
    names.defined.add(name);
    names.attached.add(name);
  }
  if (isObject(unwrapped(right))) {
    names.objects.add(name);
  }
}

/** `Object.defineProperty`, `Reflect.set` and the like with the name as an argument. */
function scanModifier(call: ts.CallExpression, names: Names): void {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee) || !MODIFIERS.has(callee.name.text)) {
    return;
  }
  const owner = callee.expression.getText();
  const [, key] = call.arguments;
  if (owner !== 'Object' && owner !== 'Reflect') {
    return;
  }
  if (callee.name.text === 'assign' || callee.name.text === 'defineProperties') {
    names.merged = true;
  } else if (callee.name.text === 'defineProperty' || callee.name.text === 'set') {
    if (key !== undefined && ts.isStringLiteralLike(key)) {
      names.defined.add(key.text);
      names.attached.add(key.text);
      names.objects.add(key.text);
    } else {
      names.anyName = true;
    }
  }
}

/** Whether the identifier stands for the global of its name, which the original leaves as it is. */
export function isGlobal(sources: Sources, name: ts.Identifier): boolean {
  const names = namesOf(sources);
  return !names.distrusted && !names.rebound.has(name.text) && sources.binding(name).kind === 'global';
}

/** `Set` or `Math.max` when the expression names an untouched global or a member of one. */
export function globalName(sources: Sources, expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) {
    return isGlobal(sources, expression) ? expression.text : undefined;
  }
  if (!ts.isPropertyAccessExpression(expression) || !ts.isIdentifier(expression.expression)) {
    return undefined;
  }
  const root = expression.expression;
  const trusted = isGlobal(sources, root) && !namesOf(sources).patched.has(root.text);
  return trusted ? `${root.text}.${expression.name.text}` : undefined;
}

/** Whether the original may have put a function under `name` that a call by that name would reach unseen. */
export function isReplaced(sources: Sources, name: string): boolean {
  const names = namesOf(sources);
  const copied = names.merged && names.defined.has(name);
  return names.distrusted || names.anyName || copied || names.attached.has(name);
}

/** Whether any object of the original may have a method of its own called `name`. */
export function mayDefine(sources: Sources, name: string): boolean {
  const names = namesOf(sources);
  return names.distrusted || names.proxied || names.anyName || names.defined.has(name);
}

/** Whether `.name` may hand out an object the original stored there, not a number like `length`. */
export const storesObject = (sources: Sources, name: string): boolean => namesOf(sources).objects.has(name);

/** Whether the literal gives its object a property of that name, or can do so unseen. */
function hasOwn(literal: ts.ObjectLiteralExpression, name: string): boolean {
  return literal.properties.some((property) => {
    if (ts.isSpreadAssignment(property)) {
      return true;
    }
    if (isSymbolName(property.name)) {
      return false;
    }
    const own = memberName(property.name);
    return own === undefined || own === name || own === '__proto__';
  });
}

/**
 * Whether `name` called on the expression is the method the language gives: the expression shows that it
 * holds a literal, a constant built from literals or the result of a built-in. A parameter or anything
 * else from outside the expression does not show that.
 */
export function isBuiltInReceiver(sources: Sources, receiver: ts.Expression, name: string): boolean {
  return !isReplaced(sources, name) && isBuiltIn(sources, receiver, name, new Set());
}

function isBuiltIn(sources: Sources, expression: ts.Expression, name: string, seen: Set<ts.Node>): boolean {
  const node = unwrapped(expression);
  const of = (inner: ts.Expression): boolean => isBuiltIn(sources, inner, name, seen);
  if (
    ts.isLiteralExpression(node) ||
    ts.isTemplateExpression(node) ||
    ts.isArrayLiteralExpression(node) ||
    ts.isPrefixUnaryExpression(node) ||
    ts.isTypeOfExpression(node)
  ) {
    return true;
  }
  // A plain object has none of the methods asked about, so one that answers to them is the original's.
  if (ts.isObjectLiteralExpression(node)) {
    return false;
  }
  if (ts.isConditionalExpression(node)) {
    return of(node.whenTrue) && of(node.whenFalse);
  }
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (operator === ts.SyntaxKind.CommaToken || operator === ts.SyntaxKind.EqualsToken) {
      return of(node.right);
    }
    const either =
      operator === ts.SyntaxKind.BarBarToken ||
      operator === ts.SyntaxKind.QuestionQuestionToken ||
      operator === ts.SyntaxKind.AmpersandAmpersandToken;
    return !either || (of(node.left) && of(node.right));
  }
  if (ts.isNewExpression(node)) {
    return BUILT_IN_CONSTRUCTORS.has(globalName(sources, node.expression) ?? '');
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (BUILT_IN_CALLS.has(globalName(sources, callee) ?? '')) {
      return true;
    }
    return (
      ts.isPropertyAccessExpression(callee) &&
      BUILDERS.has(callee.name.text) &&
      !isReplaced(sources, callee.name.text) &&
      of(callee.expression)
    );
  }
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    // A part of a constant is built-in when everything the constant is built from is.
    let root: ts.Expression = node;
    while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) {
      root = unwrapped(root.expression);
    }
    const initializer = ts.isIdentifier(root) ? constantValue(sources, root) : undefined;
    return initializer !== undefined && isPlainData(sources, initializer, name, seen);
  }
  if (ts.isIdentifier(node)) {
    const initializer = constantValue(sources, node);
    if (initializer === undefined || seen.has(initializer)) {
      return false;
    }
    seen.add(initializer);
    return of(initializer);
  }
  return false;
}

/** What a `const` of a module or of a function was created with, unless loading changes it. */
function constantValue(sources: Sources, name: ts.Identifier): ts.Expression | undefined {
  const binding = sources.binding(name);
  const declaration = binding.kind === 'entity' ? binding.declaration : sources.declarationOf(name);
  const constant =
    declaration !== undefined &&
    ts.isVariableDeclaration(declaration) &&
    (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0;
  return constant && !changedOnLoad(sources).has(declaration) ? declaration.initializer : undefined;
}

/** Whether every object inside the value is a built-in one without a property called `name`. */
function isPlainData(sources: Sources, value: ts.Expression, name: string, seen: Set<ts.Node>): boolean {
  const node = unwrapped(value);
  const of = (inner: ts.Expression): boolean => isPlainData(sources, inner, name, seen);
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.every((element) => of(ts.isSpreadElement(element) ? element.expression : element));
  }
  if (ts.isObjectLiteralExpression(node)) {
    return (
      !hasOwn(node, name) &&
      node.properties.every((property) => !ts.isPropertyAssignment(property) || of(property.initializer))
    );
  }
  if (ts.isNewExpression(node)) {
    const built = BUILT_IN_CONSTRUCTORS.has(globalName(sources, node.expression) ?? '');
    return built && (node.arguments ?? []).every(of);
  }
  return isBuiltIn(sources, node, name, seen);
}
