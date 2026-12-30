// Which functions among those read for a target `coverage` does not ask for (references/engine.md
// section 9): a method whose name the running code never uses, and a module function that only such
// methods refer to. It only takes away, and takes nothing where it cannot tell which member is called.
import ts from 'typescript';
import type { Sources } from './sources.ts';
import { functionOf, isAccessOf, isReference, isWrapper, nameText, propertyName } from './syntax.ts';

/** Methods the language or a built-in calls without the source naming them. */
const IMPLICIT = new Set(
  (
    'constructor toString toLocaleString valueOf toJSON then next return throw name message code cause errors ' +
    'stack length size has keys add set get join exec flags'
  ).split(' '),
);

/** Names that reach a member without saying which one. */
const REFLECTIVE = new Set(
  'Proxy Reflect prototype __proto__ getPrototypeOf getOwnPropertyNames getOwnPropertyDescriptor getOwnPropertyDescriptors defineProperty defineProperties'.split(
    ' ',
  ),
);

/** Operators that take a value as a scalar, so that a function it is cannot be called through it. */
const SCALAR_OPERATORS = new Set([
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.CaretToken,
  ts.SyntaxKind.LessThanLessThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
]);

/** Whether the value of an expression is only worked on as a scalar, so no function in it can be called. */
function isScalarUse(expression: ts.Expression): boolean {
  let whole = expression;
  while (isWrapper(whole.parent)) {
    whole = whole.parent as ts.Expression;
  }
  const parent = whole.parent;
  if (ts.isBinaryExpression(parent)) {
    return SCALAR_OPERATORS.has(parent.operatorToken.kind);
  }
  return ts.isPrefixUnaryExpression(parent) || ts.isTemplateSpan(parent) || ts.isPostfixUnaryExpression(parent);
}

/**
 * Whether a value, or a part of it, is handed on, so that any of its members may be called: `f(h)` and
 * `f(h.a)` are, `h.a.g(n)` calls the member it names.
 */
function handedOn(name: ts.Expression): boolean {
  let end: ts.Expression = name;
  while (isWrapper(end.parent) || isAccessOf(end.parent, end)) {
    end = end.parent as ts.Expression;
  }
  const parent = end.parent;
  const called = end !== name && ts.isCallExpression(parent) && parent.expression === end;
  return !called && !(end !== name && isScalarUse(end));
}

/** Whether `x[k]` with an unknown `k` may hand on a function that is then called. */
function mayBeCalled(access: ts.ElementAccessExpression): boolean {
  if (ts.isStringLiteralLike(access.argumentExpression) || ts.isNumericLiteral(access.argumentExpression)) {
    return false;
  }
  return !isScalarUse(access);
}

const insideFunction = (node: ts.Node): boolean => ts.findAncestor(node.parent, ts.isFunctionLike) !== undefined;

/** Whether every class a class extends is one of the unit; a built-in base calls methods by its own names. */
function extendsOnlyUnit(sources: Sources, declaration: ts.ClassLikeDeclaration, seen = new Set<ts.Node>()): boolean {
  seen.add(declaration);
  return (declaration.heritageClauses ?? [])
    .filter((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)
    .flatMap((clause) => clause.types)
    .every(({ expression }) => {
      const binding = ts.isIdentifier(expression) ? sources.binding(expression) : undefined;
      const base = binding?.kind === 'entity' ? binding.declaration : undefined;
      return base !== undefined && ts.isClassDeclaration(base) && !seen.has(base) && extendsOnlyUnit(sources, base, seen);
    });
}

/** The variable declared at module level whose object literal holds a member, however deeply. */
function holderOf(literal: ts.ObjectLiteralExpression): ts.VariableDeclaration | undefined {
  let at: ts.Node = literal;
  while (ts.isObjectLiteralExpression(at.parent) || ts.isPropertyAssignment(at.parent) || isWrapper(at.parent)) {
    at = at.parent;
  }
  const holder = at.parent;
  return ts.isVariableDeclaration(holder) && !insideFunction(holder) ? holder : undefined;
}

/** A module-level `X.name = …` or `X.prototype.name = …`, with the name it gives. */
function assignedName(node: ts.Node): string | undefined {
  const parent = node.parent;
  const isValue =
    ts.isBinaryExpression(parent) && parent.right === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
  if (!isValue || insideFunction(parent)) {
    return undefined;
  }
  const name = propertyName(parent.left);
  return name === 'exports' ? undefined : name;
}

interface Member {
  name: string;
  /** The variable of the object literal; a use of that value as a whole names all of its members. */
  holder?: ts.VariableDeclaration | undefined;
}

/** How a function is a member that only a call by its name can run, or undefined when it may not be. */
function memberOf(sources: Sources, node: ts.Node): Member | undefined {
  const parent = node.parent;
  if (ts.isMethodDeclaration(node) || ts.isAccessor(node)) {
    const name = nameText(node.name);
    if (name === undefined || IMPLICIT.has(name)) {
      return undefined;
    }
    if (ts.isClassLike(parent)) {
      return extendsOnlyUnit(sources, parent) ? { name } : undefined;
    }
    const holder = ts.isObjectLiteralExpression(parent) ? holderOf(parent) : undefined;
    return holder === undefined ? undefined : { name, holder };
  }
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) {
    return undefined;
  }
  if (ts.isPropertyAssignment(parent)) {
    const name = nameText(parent.name);
    const holder = holderOf(parent.parent);
    return name === undefined || IMPLICIT.has(name) || holder === undefined ? undefined : { name, holder };
  }
  const name = assignedName(node);
  return name === undefined || IMPLICIT.has(name) ? undefined : { name };
}

/** A function declared under a name of its own at module level. */
function isDeclared(node: ts.Node): boolean {
  if (ts.isFunctionDeclaration(node)) {
    return !insideFunction(node);
  }
  const parent = node.parent;
  return ts.isVariableDeclaration(parent) && functionOf(parent) === node && !insideFunction(parent);
}

/**
 * The functions in `read` that no call of `start` can be meant to run: members whose names the code
 * from `start` never uses, and module functions it never refers to.
 */
export function uncalled(sources: Sources, start: ts.Node, read: ReadonlySet<ts.Node>): ts.Node[] {
  const names = new Set<string>();
  const wholes = new Set<ts.Node>();
  const walked = new Set<ts.Node>();
  const deferred = new Map<ts.Node, Member>();
  const queue: ts.Node[] = [];
  let unknown = false;

  const enqueue = (node: ts.Node): void => {
    if (!walked.has(node)) {
      walked.add(node);
      queue.push(node);
    }
  };

  /** A function or a class is walked; so is what a module variable holds and what is put on it later. */
  const declared = (declaration: ts.Node): void => {
    if (ts.isSourceFile(declaration)) {
      for (const exported of sources.exports(declaration).values()) {
        declared(exported);
      }
      return;
    }
    enqueue(functionOf(declaration) ?? declaration);
    const source = declaration.getSourceFile();
    for (const statement of source.statements) {
      if (ts.isExpressionStatement(statement) && assignsTo(statement.expression, declaration)) {
        enqueue(statement);
      }
    }
  };

  /** Whether a top-level statement puts something on the declared name. */
  const assignsTo = (expression: ts.Expression, declaration: ts.Node): boolean => {
    const onName = (target: ts.Node | undefined): boolean => {
      let at = target;
      while (at !== undefined && (ts.isPropertyAccessExpression(at) || ts.isElementAccessExpression(at))) {
        at = at.expression;
      }
      return at !== undefined && ts.isIdentifier(at) && sources.declarationOf(at) === declaration;
    };
    if (ts.isBinaryExpression(expression)) {
      return onName(expression.left);
    }
    return ts.isCallExpression(expression) && onName(expression.arguments[0]);
  };

  const whole = (declaration: ts.Node): void => {
    wholes.add(declaration);
  };

  const reference = (name: ts.Identifier): void => {
    if (REFLECTIVE.has(name.text)) {
      unknown = true;
    }
    const binding = sources.binding(name);
    const usedAsWhole = handedOn(name);
    if (binding.kind === 'entity') {
      if (usedAsWhole) {
        whole(binding.declaration);
      }
      declared(binding.declaration);
    } else if (binding.kind === 'sibling') {
      // Which value of the file is handed on is not followed.
      unknown ||= usedAsWhole && !ts.isVariableDeclaration(name.parent);
      declared(binding.source);
    } else if (binding.kind === 'global' && (name.text === 'exports' || name.text === 'module')) {
      declared(name.getSourceFile());
    }
  };

  const walk = (node: ts.Node, inFunction: boolean): void => {
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) {
      return;
    }
    const member = memberOf(sources, node);
    if (member !== undefined && !walked.has(node)) {
      deferred.set(node, member);
      return;
    }
    if (ts.isIdentifier(node) && isReference(node)) {
      reference(node);
    } else if (ts.isPropertyAccessExpression(node)) {
      // A top-level statement that puts a member on a value does not use it.
      const put = !inFunction && ts.isBinaryExpression(node.parent) && node.parent.left === node;
      if (!put) {
        names.add(node.name.text);
      }
      unknown ||= inFunction && REFLECTIVE.has(node.name.text);
    } else if (ts.isElementAccessExpression(node)) {
      const name = propertyName(node) ?? (ts.isNumericLiteral(node.argumentExpression) ? node.argumentExpression.text : undefined);
      if (name !== undefined) {
        names.add(name);
      }
      unknown ||= mayBeCalled(node);
    } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const name = node.propertyName ?? node.name;
      const text = ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
      if (text === undefined) {
        unknown = true;
      } else {
        names.add(text);
      }
    } else if (node.kind === ts.SyntaxKind.ThisKeyword && handedOn(node as ts.ThisExpression)) {
      const literal = ts.findAncestor(node, ts.isObjectLiteralExpression);
      const holder = literal && holderOf(literal);
      if (holder !== undefined) {
        whole(holder);
      }
    }
    const within = inFunction || ts.isFunctionLike(node);
    ts.forEachChild(node, (child) => walk(child, within));
  };

  // What was read, without the functions that a name picks out, is walked as it is.
  const candidates = new Set<ts.Node>();
  const collect = (node: ts.Node): void => {
    if (memberOf(sources, node) !== undefined || isDeclared(node)) {
      candidates.add(node);
    }
    ts.forEachChild(node, collect);
  };
  const contained = (node: ts.Node): boolean => {
    for (let at = node.parent; at !== undefined; at = at.parent) {
      if (read.has(at)) {
        return true;
      }
    }
    return false;
  };
  for (const node of read) {
    collect(node);
  }
  enqueue(start);
  for (const node of read) {
    if (!candidates.has(node) && !ts.isClassLike(node) && !contained(node)) {
      enqueue(node);
    }
  }

  while (queue.length > 0 && !unknown) {
    for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
      walk(node, ts.findAncestor(node, ts.isFunctionLike) !== undefined);
    }
    for (const [node, member] of deferred) {
      if (names.has(member.name) || (member.holder !== undefined && wholes.has(member.holder))) {
        deferred.delete(node);
        enqueue(node);
      }
    }
  }
  return unknown ? [] : [...candidates].filter((node) => !walked.has(node));
}
