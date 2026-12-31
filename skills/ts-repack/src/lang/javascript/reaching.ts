// The assignment of a local name that a use of it certainly sees (references/engine.md section 10):
// the nearest one before it in its block or a block around it, with no branch or loop between. Where
// there is none, every value the name was ever given may be there.
import ts from 'typescript';
import type { Sources } from './sources.ts';
import { isAssignment, isWrapper } from './syntax.ts';

interface Writes {
  count: number;
  /** The writes and every node around one, up to the function of the name. */
  around: Set<ts.Node>;
  /** A nested function writes the name, at a time that the text does not say. */
  closure: boolean;
}

/** The name a statement of the form `name = value` or `const name = value` gives a value. */
function definedBy(statement: ts.Node, sources: Sources, declaration: ts.Node): ts.Identifier | undefined {
  if (ts.isVariableStatement(statement)) {
    const own = statement.declarationList.declarations.find((made) => made === declaration);
    return own?.initializer !== undefined && ts.isIdentifier(own.name) ? own.name : undefined;
  }
  const expression = ts.isExpressionStatement(statement) ? statement.expression : undefined;
  return expression !== undefined &&
    ts.isBinaryExpression(expression) &&
    expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isIdentifier(expression.left) &&
    sources.declarationOf(expression.left) === declaration
    ? expression.left
    : undefined;
}

export class Reaching {
  readonly #sources: Sources;
  readonly #writes = new Map<ts.Node, Map<ts.Node, Writes>>();
  readonly #found = new Map<ts.Node, ts.Identifier | undefined>();
  readonly #places = new Map<ts.NodeArray<ts.Statement>, Map<ts.Node, number>>();

  constructor(sources: Sources) {
    this.#sources = sources;
  }

  /** The name in the one assignment that reaches the use, when only that one can. */
  definition(use: ts.Identifier, declaration: ts.Node): ts.Identifier | undefined {
    if (!this.#found.has(use)) {
      this.#found.set(use, this.#find(use, declaration));
    }
    return this.#found.get(use);
  }

  #find(use: ts.Identifier, declaration: ts.Node): ts.Identifier | undefined {
    const owner = ts.findAncestor(declaration.parent, ts.isFunctionLike);
    if (owner === undefined) {
      return undefined;
    }
    const writes = this.#writesIn(owner).get(declaration);
    // With one value there is nothing to choose.
    if (writes === undefined || writes.closure || writes.count < 2) {
      return undefined;
    }
    let own = true;
    for (let node: ts.Node = use; node !== owner; node = node.parent) {
      const parent: ts.Node = node.parent;
      if (ts.isStatement(node) && own) {
        // A write in the statement of the use comes first unless it takes what the use gives.
        if (writes.around.has(node) && definedBy(node, this.#sources, declaration) === undefined) {
          return undefined;
        }
        own = false;
      }
      if (ts.isStatement(node) && (ts.isBlock(parent) || ts.isCaseOrDefaultClause(parent))) {
        for (let at = this.#index(parent.statements, node) - 1; at >= 0; at--) {
          const statement = parent.statements[at] as ts.Statement;
          if (writes.around.has(statement)) {
            return definedBy(statement, this.#sources, declaration);
          }
        }
      }
      if ((parent !== owner && ts.isFunctionLike(parent)) || mayComeBack(parent, node, writes.around)) {
        return undefined;
      }
    }
    return undefined;
  }

  #index(statements: ts.NodeArray<ts.Statement>, statement: ts.Node): number {
    let places = this.#places.get(statements);
    if (places === undefined) {
      places = new Map(statements.map((found, at) => [found, at]));
      this.#places.set(statements, places);
    }
    return places.get(statement) as number;
  }

  /** The writes of each name declared in the function, read in one pass. */
  #writesIn(owner: ts.Node): Map<ts.Node, Writes> {
    let found = this.#writes.get(owner);
    if (found !== undefined) {
      return found;
    }
    found = new Map();
    const names = found;
    const visit = (node: ts.Node): void => {
      const declaration = ts.isIdentifier(node) && isWrite(node) ? this.#sources.declarationOf(node) : undefined;
      if (declaration !== undefined) {
        const writes = names.get(declaration) ?? { count: 0, around: new Set<ts.Node>(), closure: false };
        names.set(declaration, writes);
        writes.count++;
        writes.closure ||= ts.findAncestor(node.parent, ts.isFunctionLike) !== owner;
        for (let at: ts.Node = node; at !== owner && !writes.around.has(at); at = at.parent) {
          writes.around.add(at);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(owner);
    this.#writes.set(owner, found);
    return found;
  }
}

/** Whether a write inside `parent` can run between it and the use, which is inside `child`. */
function mayComeBack(parent: ts.Node, child: ts.Node, around: Set<ts.Node>): boolean {
  if (ts.isIterationStatement(parent, false) || ts.isSwitchStatement(parent)) {
    return around.has(parent);
  }
  if (ts.isTryStatement(parent)) {
    return child !== parent.tryBlock && around.has(parent);
  }
  return ts.isIfStatement(parent) && around.has(parent.expression);
}

/**
 * Whether the identifier is where a value is put into the name. A parameter is such a place: it gets
 * the caller's value at the head of the function.
 */
function isWrite(node: ts.Identifier): boolean {
  let at: ts.Node = node;
  for (;;) {
    const parent = at.parent;
    if (ts.isVariableDeclaration(parent) || ts.isParameter(parent)) {
      return parent.name === at;
    }
    if (ts.isBindingElement(parent)) {
      return parent.name === at;
    }
    if (ts.isBinaryExpression(parent)) {
      if (isAssignment(parent.operatorToken.kind) && parent.left === at) {
        return true;
      }
      return false;
    }
    if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
      return parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken;
    }
    if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) {
      return parent.initializer === at;
    }
    if (isWrapper(parent)) {
      at = parent;
      continue;
    }
    // A part of an array or object pattern that is assigned to.
    const inPattern =
      ts.isArrayLiteralExpression(parent) ||
      ts.isObjectLiteralExpression(parent) ||
      ts.isSpreadElement(parent) ||
      ts.isSpreadAssignment(parent) ||
      ts.isShorthandPropertyAssignment(parent) ||
      (ts.isPropertyAssignment(parent) && parent.initializer === at);
    if (!inPattern) {
      return false;
    }
    at = parent;
  }
}
