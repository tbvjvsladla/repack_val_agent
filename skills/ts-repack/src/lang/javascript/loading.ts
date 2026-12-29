// The module values that code run on import may change: their declarations no longer say what they hold
// (references/engine.md section 8).
import ts from 'typescript';
import type { Sources } from './sources.ts';
import { Uses, staticMember, isStatic } from './state.ts';
import { functionOf, isAccessOf, isReference, isWrapper, propertyName, unwrapped } from './syntax.ts';
import { declaredValue, held, isPrimitive, type Held } from './values.ts';

const cache = new WeakMap<Sources, Set<ts.Node>>();

/** The declarations of module values and static fields that loading the files may change. */
export function changedOnLoad(sources: Sources): ReadonlySet<ts.Node> {
  let changed = cache.get(sources);
  if (changed === undefined) {
    // Empty while the search runs, so the search itself sees what the declarations say.
    cache.set(sources, new Set());
    changed = new Loading(sources).changed();
    cache.set(sources, changed);
  }
  return changed;
}

/** Walks the code that can run on import and judges every use of a module value in it. */
class Loading {
  readonly #sources: Sources;
  readonly #changed = new Set<ts.Node>();
  readonly #included = new Set<ts.Node>();
  readonly #queue: ts.Node[] = [];

  constructor(sources: Sources) {
    this.#sources = sources;
  }

  changed(): Set<ts.Node> {
    for (const source of this.#sources.files.values()) {
      this.#visit(source, false);
    }
    for (let node = this.#queue.pop(); node !== undefined; node = this.#queue.pop()) {
      this.#visit(node, true);
    }
    this.#spreadToAliased();
    return this.#changed;
  }

  /** `whole` is set inside a declaration that loading refers to: any function in it may then run. */
  #visit(node: ts.Node, whole: boolean): void {
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) {
      return;
    }
    if (!whole && isDeferred(node)) {
      // The initializers that run when a class is defined are part of loading.
      if (ts.isClassLike(node)) {
        for (const member of node.members) {
          if (ts.isClassStaticBlockDeclaration(member) || (ts.isPropertyDeclaration(member) && isStatic(member))) {
            this.#visit(member, false);
          }
        }
      }
      return;
    }
    if (ts.isIdentifier(node) && isReference(node)) {
      this.#reference(node);
    } else if (node.kind === ts.SyntaxKind.ThisKeyword) {
      this.#this(node as ts.ThisExpression);
    }
    ts.forEachChild(node, (child) => this.#visit(child, whole));
  }

  #include(declaration: ts.Node): void {
    if (!this.#included.has(declaration)) {
      this.#included.add(declaration);
      this.#queue.push(declaration);
    }
  }

  #reference(name: ts.Identifier): void {
    if (isExported(name)) {
      return;
    }
    const binding = this.#sources.binding(name);
    if (binding.kind === 'entity') {
      this.#use(name, binding.declaration);
    } else if (binding.kind === 'sibling') {
      this.#member(name, this.#sources.exports(binding.source));
    } else if (binding.kind === 'global' && (name.text === 'exports' || name.text === 'module')) {
      let expression: ts.Expression = name;
      if (name.text === 'module' && isAccessOf(name.parent, name) && propertyName(name.parent) === 'exports') {
        expression = name.parent;
      }
      this.#member(expression, this.#sources.exports(name.getSourceFile()));
    }
  }

  /** `ns.name` of a namespace of one of the files. */
  #member(namespace: ts.Expression, exports: Map<string, ts.Node>): void {
    const access = namespace.parent;
    const member = isAccessOf(access, namespace) ? propertyName(access) : undefined;
    const found = member === undefined ? undefined : exports.get(member);
    if (isAccessOf(access, namespace) && found !== undefined && !ts.isSourceFile(found)) {
      this.#use(access, found);
    }
  }

  #use(expression: ts.Expression, declaration: ts.Node): void {
    this.#include(declaration);
    if (ts.isClassDeclaration(declaration)) {
      this.#static(expression, declaration);
      return;
    }
    const value = declaredValue(this.#sources, declaration);
    if (functionOf(declaration)) {
      return;
    }
    if (value.depth === 0) {
      if (isGivenObject(expression)) {
        this.#changed.add(declaration);
      }
      return;
    }
    this.#judge(expression, value, declaration, declaration);
  }

  /** A use of a class: its static fields are module values too. */
  #static(expression: ts.Expression, declaration: ts.ClassDeclaration): void {
    let whole = expression;
    while (isWrapper(whole.parent)) {
      whole = whole.parent as ts.Expression;
    }
    const access = whole.parent;
    if (!isAccessOf(access, whole)) {
      return;
    }
    const name = propertyName(access);
    const member = declaration.members.find(
      (found) => ts.isPropertyDeclaration(found) && isStatic(found) && found.name.getText() === name,
    );
    if (member !== undefined) {
      this.#judge(access, staticMember(this.#sources, declaration, name), undefined, member);
    }
  }

  #judge(expression: ts.Expression, value: Held, declaration: ts.Node | undefined, key: ts.Node): void {
    const report = (): void => {
      this.#changed.add(key);
    };
    new Uses(this.#sources, report, true).use(expression, held(value.depth, value.kind), declaration);
  }

  /** `this` in a method or a static initializer is the object or the class that holds it. */
  #this(node: ts.ThisExpression): void {
    const owner = ts.findAncestor(
      node.parent,
      (parent) =>
        (ts.isFunctionLike(parent) && !ts.isArrowFunction(parent)) ||
        ts.isPropertyDeclaration(parent) ||
        ts.isClassStaticBlockDeclaration(parent),
    );
    if (owner === undefined) {
      return;
    }
    if (ts.isClassDeclaration(owner.parent)) {
      if (ts.isClassStaticBlockDeclaration(owner) || isStatic(owner as ts.ClassElement)) {
        this.#static(node, owner.parent);
      }
      return;
    }
    const literal = ts.isPropertyAssignment(owner.parent) ? owner.parent.parent : owner.parent;
    if (ts.isObjectLiteralExpression(literal) && ts.isVariableDeclaration(literal.parent)) {
      this.#use(node, literal.parent);
    }
  }

  /** A change of a value that another declaration only names is a change of that one too. */
  #spreadToAliased(): void {
    for (const declaration of this.#changed) {
      const value = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
      if (value !== undefined) {
        this.#named(value);
      }
    }
  }

  /** Adds what the expression names without copying it; a `Set` visits its new entries too. */
  #named(expression: ts.Expression): void {
    const node = unwrapped(expression);
    if (ts.isIdentifier(node)) {
      const binding = this.#sources.binding(node);
      if (binding.kind === 'entity' && declaredValue(this.#sources, binding.declaration).depth > 0) {
        this.#changed.add(binding.declaration);
      }
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      this.#named(node.expression);
    } else if (ts.isArrayLiteralExpression(node)) {
      node.elements.filter((element) => !ts.isSpreadElement(element)).forEach((element) => this.#named(element));
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isPropertyAssignment(property)) {
          this.#named(property.initializer);
        } else if (ts.isShorthandPropertyAssignment(property)) {
          this.#named(property.name);
        }
      }
    } else if (ts.isConditionalExpression(node)) {
      this.#named(node.whenTrue);
      this.#named(node.whenFalse);
    } else if (ts.isBinaryExpression(node)) {
      this.#named(node.left);
      this.#named(node.right);
    }
  }
}

/** A function or class that only runs once something refers to it. */
function isDeferred(node: ts.Node): boolean {
  if (ts.isFunctionDeclaration(node) || ts.isClassLike(node) || ts.isAccessor(node) || ts.isMethodDeclaration(node)) {
    return true;
  }
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) {
    return false;
  }
  let outer: ts.Node = node;
  while (ts.isParenthesizedExpression(outer.parent)) {
    outer = outer.parent;
  }
  return ts.isVariableDeclaration(outer.parent) || ts.isPropertyAssignment(outer.parent);
}

/** A primitive variable that is given something else than a primitive. */
function isGivenObject(expression: ts.Expression): boolean {
  const parent = expression.parent;
  return (
    ts.isBinaryExpression(parent) &&
    parent.left === expression &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    !isPrimitive(parent.right)
  );
}

/** Whether the expression only hands the value to whoever imports the file. */
export function isExported(expression: ts.Node): boolean {
  let node = expression;
  for (;;) {
    const parent = node.parent;
    const inside =
      ts.isShorthandPropertyAssignment(parent) ||
      ts.isObjectLiteralExpression(parent) ||
      (ts.isPropertyAssignment(parent) && parent.initializer === node) ||
      isWrapper(parent);
    if (!inside) {
      break;
    }
    node = parent;
  }
  const parent = node.parent;
  if (ts.isExportAssignment(parent)) {
    return true;
  }
  return (
    ts.isBinaryExpression(parent) &&
    parent.right === node &&
    /^(module\.exports|exports)\b/.test(parent.left.getText()) &&
    ts.isExpressionStatement(parent.parent) &&
    ts.isSourceFile(parent.parent.parent)
  );
}
