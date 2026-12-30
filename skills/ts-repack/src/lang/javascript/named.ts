// Which functions of an original the source says a target calls by name (references/engine.md
// section 9, `coverage`). Reading for effects takes in a whole module value; this follows only the
// members that are named.
import ts from 'typescript';
import type { Sources } from './sources.ts';
import { functionOf, isAccessOf, isReference, isWrapper, nameText, propertyName, required, unwrapped } from './syntax.ts';

/**
 * `starts` and every function their code names: `h.g` names the `g` of `h` and not its neighbours.
 * A value used in a way that does not say which member is meant names every function it holds.
 */
export function namedFunctions(sources: Sources, starts: Iterable<ts.Node>): Set<ts.Node> {
  const found = new Set<ts.Node>(starts);
  const queue = [...found];
  const seen = new Map<ts.Node, Set<string>>();

  const require = (node: ts.Node): void => {
    if (!found.has(node)) {
      found.add(node);
      queue.push(node);
    }
  };

  /** The references in code that runs; a function written there is named only by what names it. */
  const walk = (node: ts.Node): void => {
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) {
      return;
    }
    if (ts.isIdentifier(node) && isReference(node)) {
      reference(node);
    } else if (node.kind === ts.SyntaxKind.ThisKeyword) {
      ownThis(node as ts.ThisExpression);
    } else if (ts.isCallExpression(node)) {
      const imported = required(node);
      const sibling = imported && sources.sibling(node.getSourceFile(), imported.specifier);
      if (sibling !== undefined && !ts.isVariableDeclaration(node.parent)) {
        namespace(node, sibling);
      }
    }
    ts.forEachChild(node, walk);
  };

  const reference = (name: ts.Identifier): void => {
    const binding = sources.binding(name);
    if (binding.kind === 'entity') {
      entity(name, binding.declaration);
    } else if (binding.kind === 'sibling' && !ts.isVariableDeclaration(name.parent)) {
      namespace(name, binding.source);
    } else if (binding.kind === 'global' && (name.text === 'exports' || name.text === 'module')) {
      commonJs(name);
    }
  };

  /** `exports.x` and `module.exports.x` inside a file. */
  const commonJs = (name: ts.Identifier): void => {
    let expression: ts.Expression = name;
    if (name.text === 'module' && isAccessOf(name.parent, name) && propertyName(name.parent) === 'exports') {
      expression = name.parent;
    }
    const access = expression.parent;
    const member = isAccessOf(access, expression) ? propertyName(access) : undefined;
    const declaration = member === undefined ? undefined : sources.exports(name.getSourceFile()).get(member);
    if (declaration !== undefined) {
      entity(access as ts.Expression, declaration);
    }
  };

  /** A use of another source file as a whole. */
  const namespace = (expression: ts.Expression, source: ts.SourceFile): void => {
    const exports = sources.exports(source);
    const access = expression.parent;
    const member = isAccessOf(access, expression) ? propertyName(access) : undefined;
    const named = member === undefined ? [...exports.values()] : [exports.get(member)];
    for (const declaration of named) {
      if (declaration === undefined || ts.isExportDeclaration(declaration)) {
        continue;
      }
      if (ts.isSourceFile(declaration)) {
        namespace(member === undefined ? expression : (access as ts.Expression), declaration);
      } else {
        entity(member === undefined ? expression : (access as ts.Expression), declaration);
      }
    }
  };

  /** A use of a module-level declaration. */
  const entity = (use: ts.Expression, declaration: ts.Node): void => {
    const callable = functionOf(declaration);
    if (callable !== undefined || ts.isClassDeclaration(declaration)) {
      require(callable ?? declaration);
      return;
    }
    const names = namesUsed(use);
    const key = names === undefined ? '*' : names.join('\0');
    const done = seen.get(declaration) ?? new Set<string>();
    if (done.has(key)) {
      return;
    }
    seen.set(declaration, done.add(key));
    if (ts.isVariableDeclaration(declaration)) {
      if (declaration.initializer !== undefined) {
        value(use, declaration.initializer);
      }
      additions(declaration);
    } else if (!ts.isBindingElement(declaration)) {
      value(use, declaration as ts.Expression);
    }
  };

  /** What a module value holds, as far as `use` can reach it; an absent `use` reaches all of it. */
  const value = (use: ts.Expression | undefined, initializer: ts.Expression): void => {
    const node = unwrapped(initializer);
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isClassExpression(node)) {
      require(node);
    } else if (ts.isObjectLiteralExpression(node)) {
      object(use, node);
    } else if (ts.isArrayLiteralExpression(node)) {
      node.elements.forEach((element) => value(undefined, ts.isSpreadElement(element) ? element.expression : element));
    } else if (ts.isConditionalExpression(node)) {
      value(use, node.whenTrue);
      value(use, node.whenFalse);
    } else if (ts.isBinaryExpression(node)) {
      value(use, node.left);
      value(use, node.right);
    } else if (ts.isCallExpression(node) && node.expression.getText() === 'Object.freeze' && node.arguments[0]) {
      value(use, node.arguments[0]);
    } else if (ts.isNewExpression(node) && /^(Set|Map)$/.test(node.expression.getText())) {
      node.arguments?.forEach((argument) => value(undefined, argument));
    } else if (use !== undefined && ts.isIdentifier(node) && sources.binding(node).kind === 'entity') {
      // Another name for a value: the member asked of this name is asked of that one.
      const binding = sources.binding(node) as { declaration: ts.Node };
      entity(use, binding.declaration);
    } else {
      walk(node);
    }
  };

  const object = (use: ts.Expression | undefined, literal: ts.ObjectLiteralExpression): void => {
    const names = use === undefined ? undefined : namesUsed(use);
    const spread = literal.properties.some(ts.isSpreadAssignment);
    const has = (name: string): boolean => literal.properties.some((property) => nameText(property.name) === name);
    const some = names !== undefined && !spread && names.every(has) ? names : undefined;
    for (const property of literal.properties) {
      const name = nameText(property.name);
      if (some !== undefined && !(name !== undefined && some.includes(name))) {
        continue;
      }
      // What is asked of the member itself, as in `h.a.g`.
      const member = some !== undefined && use !== undefined && isAccessOf(use.parent, use) ? use.parent : undefined;
      if (ts.isPropertyAssignment(property)) {
        value(member, property.initializer);
      } else if (ts.isShorthandPropertyAssignment(property)) {
        reference(property.name);
      } else if (ts.isSpreadAssignment(property)) {
        value(undefined, property.expression);
      } else {
        require(property);
      }
    }
  };

  /** Values that top-level statements put on a declared name; functions written there are already read. */
  const additions = (declaration: ts.VariableDeclaration): void => {
    const onName = (target: ts.Expression): boolean => {
      let at = target;
      while (ts.isPropertyAccessExpression(at) || ts.isElementAccessExpression(at)) {
        at = at.expression;
      }
      return ts.isIdentifier(at) && sources.declarationOf(at) === declaration;
    };
    for (const statement of declaration.getSourceFile().statements) {
      const expression = ts.isExpressionStatement(statement) ? statement.expression : undefined;
      if (expression === undefined) {
        continue;
      }
      if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        if (!ts.isIdentifier(expression.left) && onName(expression.left)) {
          value(undefined, expression.right);
        }
      } else if (ts.isCallExpression(expression) && expression.expression.getText() === 'Object.assign') {
        const [first, ...rest] = expression.arguments;
        if (first !== undefined && onName(first)) {
          rest.forEach((argument) => value(undefined, argument));
        }
      }
    }
  };

  /** `this` in a method of an object literal is that object. */
  const ownThis = (node: ts.ThisExpression): void => {
    const owner = ts.findAncestor(node.parent, (parent) => ts.isFunctionLike(parent) && !ts.isArrowFunction(parent));
    if (owner === undefined) {
      return;
    }
    const literal = ts.isPropertyAssignment(owner.parent) ? owner.parent.parent : owner.parent;
    if (ts.isObjectLiteralExpression(literal)) {
      object(node, literal);
    }
  };

  for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
    walk(node);
  }
  return found;
}

/** The members a use asks of its value, or undefined when it does not say. */
function namesUsed(use: ts.Expression): string[] | undefined {
  let whole = use;
  while (isWrapper(whole.parent)) {
    whole = whole.parent as ts.Expression;
  }
  const parent = whole.parent;
  if (isAccessOf(parent, whole)) {
    const name = propertyName(parent);
    return name === undefined ? undefined : [name];
  }
  if (ts.isVariableDeclaration(parent) && parent.initializer === whole && ts.isObjectBindingPattern(parent.name)) {
    const names = parent.name.elements.map((element) =>
      element.dotDotDotToken ? undefined : nameText(element.propertyName ?? (element.name as ts.PropertyName)),
    );
    return names.every((name) => name !== undefined) ? names : undefined;
  }
  return undefined;
}
