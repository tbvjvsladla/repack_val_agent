// The error classes a JavaScript original throws, which the connected function gives back to the port's errors
// (references/engine.md section 10).
import ts from 'typescript';
import type { Sources } from '../lang/javascript/sources.ts';
import type { ThrownClass } from '../schema.ts';
import { isWrapper, unwrapped } from '../lang/javascript/syntax.ts';

/** The errors of the language, which an error of the port can be made one of by its prototype alone. */
const BUILT_IN = new Set(['Error', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError', 'AggregateError']);

/** A top-level name that stands for a class; `node` is absent when the class is in a package. */
interface Reachable {
  name: string;
  expression: string;
  node?: ts.ClassLikeDeclaration;
}

function classOf(declaration: ts.Node | undefined): ts.ClassLikeDeclaration | undefined {
  if (declaration === undefined) {
    return undefined;
  }
  if (ts.isClassLike(declaration)) {
    return declaration;
  }
  const value = ts.isVariableDeclaration(declaration) && declaration.initializer && unwrapped(declaration.initializer);
  return value && ts.isClassExpression(value) ? value : undefined;
}

function className(node: ts.ClassLikeDeclaration): string | undefined {
  return node.name?.text ?? (ts.isVariableDeclaration(node.parent) ? node.parent.name.getText() : undefined);
}

/** The class a CommonJS file puts on `module.exports` as a whole. */
function wholeClass(sources: Sources, source: ts.SourceFile): ts.ClassLikeDeclaration | undefined {
  for (const statement of source.statements) {
    if (
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.left.getText() === 'module.exports'
    ) {
      const value = unwrapped(statement.expression.right);
      return classOf(ts.isIdentifier(value) ? sources.declarationOf(value) : value);
    }
  }
  return undefined;
}

/** The classes a name stands for: itself, or those of the file it is the namespace of. */
function denoted(sources: Sources, name: ts.Identifier): Reachable[] {
  const found = (node: ts.Node | undefined, expression: string): Reachable[] => {
    const node_ = classOf(node);
    const called = node_ && className(node_);
    return node_ === undefined || called === undefined ? [] : [{ name: called, expression, node: node_ }];
  };
  const binding = sources.binding(name);
  if (binding.kind === 'entity') {
    return found(binding.declaration, name.text);
  }
  if (binding.kind === 'sibling') {
    const whole = wholeClass(sources, binding.source);
    return whole !== undefined
      ? found(whole, name.text)
      : [...sources.exports(binding.source)].flatMap(([key, node]) => found(node, `${name.text}.${key}`));
  }
  if (binding.kind === 'module') {
    const declaration = sources.declarationOf(name) as ts.Declaration;
    const imported =
      ts.isImportSpecifier(declaration) || ts.isBindingElement(declaration) ? declaration.propertyName?.getText() : undefined;
    return [{ name: imported ?? name.text, expression: name.text }];
  }
  return found(sources.declarationOf(name), name.text);
}

/** The identifiers the top level of a file declares. */
function topLevelNames(source: ts.SourceFile): ts.Identifier[] {
  const names: ts.Identifier[] = [];
  const add = (name: ts.BindingName | undefined): void => {
    if (name === undefined) {
      return;
    }
    if (ts.isIdentifier(name)) {
      names.push(name);
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) {
        add(element.name);
      }
    }
  };
  for (const statement of source.statements) {
    if (ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement)) {
      add(statement.name);
    } else if (ts.isVariableStatement(statement)) {
      statement.declarationList.declarations.forEach((declaration) => add(declaration.name));
    } else if (ts.isImportDeclaration(statement)) {
      add(statement.importClause?.name);
      const bindings = statement.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
        add(bindings.name);
      } else {
        bindings?.elements.forEach((element) => add(element.name));
      }
    }
  }
  return names;
}

const parentOf = (node: ts.ClassLikeDeclaration): ts.Expression | undefined =>
  node.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;

/** The class of the original that an expression names, directly or through a namespace. */
function classAt(sources: Sources, expression: ts.Expression): ts.ClassLikeDeclaration | undefined {
  const value = unwrapped(expression);
  if (ts.isIdentifier(value)) {
    const found = denoted(sources, value);
    return found.length === 1 ? found[0]?.node : undefined;
  }
  if (ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression)) {
    const binding = sources.binding(value.expression);
    return binding.kind === 'sibling' ? classOf(sources.exports(binding.source).get(value.name.text)) : undefined;
  }
  return undefined;
}

/** The call `<global>.<method>(this, …)` a statement is, with its second argument. */
function onThis(sources: Sources, statement: ts.Statement, callee: string): { second: ts.Expression | undefined } | undefined {
  const run = ts.isExpressionStatement(statement) ? statement.expression : undefined;
  if (run === undefined || !ts.isCallExpression(run) || !isGlobalMember(sources, run.expression, callee)) {
    return undefined;
  }
  const [first, second] = run.arguments;
  return first?.kind === ts.SyntaxKind.ThisKeyword ? { second } : undefined;
}

/** Whether an expression is `<global>.<member>` as written, the global not being declared by the original. */
function isGlobalMember(sources: Sources, expression: ts.Expression, written: string): boolean {
  return (
    ts.isPropertyAccessExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.getText() === written &&
    sources.declarationOf(expression.expression) === undefined
  );
}

/** `Error.captureStackTrace` or a test that it is a function. */
function asksForCapture(sources: Sources, condition: ts.Expression): boolean {
  if (ts.isBinaryExpression(condition)) {
    const { left, operatorToken, right } = condition;
    return (
      operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
      ts.isTypeOfExpression(left) &&
      isGlobalMember(sources, left.expression, 'Error.captureStackTrace') &&
      ts.isStringLiteral(right) &&
      right.text === 'function'
    );
  }
  return isGlobalMember(sources, condition, 'Error.captureStackTrace');
}

/** Whether a statement only captures the stack, which leaves nothing the port's error does not have. */
function capturesStack(sources: Sources, statement: ts.Statement): boolean {
  if (ts.isBlock(statement)) {
    return statement.statements.every((inside) => capturesStack(sources, inside));
  }
  if (ts.isIfStatement(statement)) {
    return (
      statement.elseStatement === undefined &&
      asksForCapture(sources, statement.expression) &&
      capturesStack(sources, statement.thenStatement)
    );
  }
  return onThis(sources, statement, 'Error.captureStackTrace') !== undefined;
}

/** Why the constructor of a class or of its parents does more than what can be given back. */
function addsMore(sources: Sources, start: ts.ClassLikeDeclaration): string | undefined {
  const seen = new Set<ts.Node>();
  // Whether a constructor further down puts the prototype of the thrown class back after this one.
  let restored = false;
  for (let node: ts.ClassLikeDeclaration | undefined = start; node !== undefined && !seen.has(node); ) {
    seen.add(node);
    let restores = false;
    const harmless = (statement: ts.Statement): boolean => {
      const prototype = onThis(sources, statement, 'Object.setPrototypeOf')?.second?.getText();
      if (prototype !== undefined) {
        const own = prototype === 'new.target.prototype' || prototype === `${className(start)}.prototype`;
        restores ||= own;
        return own || (restored && prototype === `${className(node as ts.ClassLikeDeclaration)}.prototype`);
      }
      const run = ts.isExpressionStatement(statement) ? statement.expression : undefined;
      return (
        capturesStack(sources, statement) ||
        (run !== undefined && ts.isCallExpression(run) && run.expression.kind === ts.SyntaxKind.SuperKeyword) ||
        (run !== undefined && ts.isBinaryExpression(run) && run.left.getText() === 'this.name')
      );
    };
    for (const member of node.members) {
      const field =
        ts.isPropertyDeclaration(member) &&
        !ts.getModifiers(member)?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) &&
        member.name.getText() !== 'name';
      const busy = ts.isConstructorDeclaration(member) && !member.body?.statements.every(harmless);
      if (field || busy) {
        return `the class ${className(node)} gives its instances more than a name, which cannot be given back`;
      }
    }
    restored ||= restores;
    const parent: ts.Expression | undefined = parentOf(node);
    if (parent !== undefined && !ts.isIdentifier(parent) && !ts.isPropertyAccessExpression(parent) && !isWrapper(parent)) {
      return `the parent of the class ${className(node)} cannot be read`;
    }
    node = parent && classAt(sources, parent);
  }
  return undefined;
}

/** What a class or `<class>.prototype.name = ...` puts into `name`. */
function namesGiven(node: ts.ClassLikeDeclaration): ts.Expression[] {
  const given: ts.Expression[] = [];
  const visit = (inside: ts.Node): void => {
    if (ts.isBinaryExpression(inside) && inside.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const to = inside.left.getText();
      if (to === 'this.name' || to === `${className(node)}.prototype.name`) {
        given.push(inside.right);
      }
    }
    ts.forEachChild(inside, visit);
  };
  for (const member of node.members) {
    if (ts.isConstructorDeclaration(member)) {
      visit(member);
    } else if (ts.isPropertyDeclaration(member) && member.name.getText() === 'name' && member.initializer) {
      given.push(member.initializer);
    }
  }
  node.getSourceFile().statements.filter(ts.isExpressionStatement).forEach(visit);
  return given;
}

/** Whether `name` of an instance is the name of its class, so that `gate` sees which class was thrown. */
function namesItself(sources: Sources, start: ts.ClassLikeDeclaration): boolean {
  const own = className(start);
  const seen = new Set<ts.Node>();
  for (let node: ts.ClassLikeDeclaration | undefined = start; node !== undefined && !seen.has(node); ) {
    seen.add(node);
    const given = namesGiven(node);
    if (given.length > 0) {
      return given.every((value) =>
        ts.isStringLiteralLike(value)
          ? value.text === own
          : ['this.constructor.name', 'new.target.name'].includes(value.getText()),
      );
    }
    const parent = parentOf(node);
    node = parent && classAt(sources, parent);
  }
  return false;
}

const identity = ({ name, module, file, end }: ThrownClass): string => JSON.stringify([name, module, file, end]);

/** The class declaration of a source file whose text ends at `end`. */
function declarationAt(sources: Sources, file: string, end: number): ts.ClassLikeDeclaration | undefined {
  const find = (node: ts.Node): ts.ClassLikeDeclaration | undefined =>
    ts.isClassLike(node) && node.end === end ? node : ts.forEachChild(node, find);
  const source = sources.files.get(file);
  return source && find(source);
}

/**
 * What the source says about the `throw new X(…)` statements on lines that `coverage` leaves out, which no
 * record shows.
 */
function unrun(sources: Sources, kinds: Record<string, ThrownClass[]>, excluded: Record<string, number[]>): string[] {
  const recorded = Object.values(kinds).flat();
  const problems: string[] = [];
  for (const source of sources.files.values()) {
    const file = sources.fileOf(source);
    const visit = (node: ts.Node): void => {
      const thrown = ts.isThrowStatement(node) ? unwrapped(node.expression) : undefined;
      if (thrown !== undefined && ts.isNewExpression(thrown) && excluded[file]?.includes(sources.lineOf(node))) {
        const made = classAt(sources, thrown.expression);
        const known = made && recorded.some((other) => other.file === sources.fileOf(made) && other.end === made.end);
        if (made !== undefined && !known && parentOf(made) !== undefined) {
          const name = className(made) as string;
          if (!namesItself(sources, made)) {
            problems.push(`${file} line ${sources.lineOf(node)}: the class ${name} does not put its name into name`);
          } else if (Object.hasOwn(kinds, name)) {
            problems.push(`two classes are called ${name}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return problems;
}

/** The expression that names the recorded class at the top level of the file, or why there is none. */
function expressionOf(
  sources: Sources,
  reachable: Reachable[],
  kind: string,
  thrown: ThrownClass,
): { expression: string; node?: ts.ClassLikeDeclaration } | { problem: string } {
  const unreachable = { problem: `the class of the error ${kind} cannot be reached from the file` };
  if (thrown.hidden) {
    return unreachable;
  }
  if (thrown.module === 'builtins') {
    return BUILT_IN.has(thrown.name)
      ? { expression: `globalThis.${thrown.name}` }
      : { problem: `the error ${kind} is a ${thrown.name}, which an error of the port cannot be made` };
  }
  if (thrown.file !== undefined) {
    const node = declarationAt(sources, thrown.file, thrown.end as number);
    if (node === undefined) {
      return { problem: `the original throws ${kind}, and ${thrown.name} of ${thrown.file} is not a class` };
    }
    return reachable.find((candidate) => candidate.node === node) ?? unreachable;
  }
  // A class of a package is known by its name alone.
  const named = reachable.filter((candidate) => candidate.node === undefined && candidate.name === thrown.name);
  const [first] = named;
  if (new Set(named.map((candidate) => candidate.expression)).size > 1) {
    return { problem: `two classes are called ${thrown.name}` };
  }
  return first ?? unreachable;
}

/**
 * For each recorded error name, the expression that names the class that was thrown under it at the top level
 * of `source`; or why a class cannot be given back.
 */
export function errorClasses(
  sources: Sources,
  source: ts.SourceFile,
  kinds: Record<string, ThrownClass[]>,
  excluded: Record<string, number[]>,
): { classes: Map<string, string>; problems: string[] } {
  const reachable = topLevelNames(source).flatMap((name) => denoted(sources, name));
  const classes = new Map<string, string>();
  const problems = unrun(sources, kinds, excluded);
  for (const [kind, thrown] of Object.entries(kinds)) {
    const [first] = thrown;
    if (first === undefined) {
      continue;
    }
    if (new Set(thrown.map(identity)).size > 1) {
      problems.push(`two classes are called ${kind}`);
      continue;
    }
    const found = expressionOf(sources, reachable, kind, first);
    if ('problem' in found) {
      problems.push(found.problem);
      continue;
    }
    classes.set(kind, found.expression);
    const reason = found.node && addsMore(sources, found.node);
    if (reason !== undefined) {
      problems.push(reason);
    }
  }
  return { classes, problems };
}
