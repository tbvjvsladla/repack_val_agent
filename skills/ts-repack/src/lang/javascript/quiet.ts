// The statements of code that fills module values which cannot reach what it fills (references/engine.md
// section 8.1): they only speak, or only keep what is spoken.
import ts from 'typescript';
import type { Sources } from './sources.ts';
import { isAssignment, unwrapped } from './syntax.ts';

const words = (text: string): ReadonlySet<string> => new Set(text.split(' '));

/** The methods of the global `console`, which only write to the terminal or keep its own counts. */
const SPEAKS = words(
  'assert count countReset debug dir dirxml error group groupCollapsed groupEnd info log table time timeEnd timeLog trace warn',
);
/** Methods of built-in values that change nothing, whatever a message calls them on. */
const READS = words(
  'at charAt charCodeAt concat endsWith entries every filter find findIndex flat flatMap get getTime has includes indexOf ' +
    'join keys lastIndexOf map padEnd padStart reduce repeat replace replaceAll slice some split startsWith substring ' +
    'toFixed toISOString toLocaleString toLowerCase toSorted toString toUpperCase trim valueOf values',
);
/** Globals whose calls change nothing they are given. */
const PURE = words('Array Boolean Date JSON Math Number Object String performance');

/** The local a statement only gives a value, else undefined. */
function keptName(statement: ts.Statement): readonly ts.Identifier[] | undefined {
  if (ts.isVariableStatement(statement)) {
    const names = statement.declarationList.declarations.map(({ name }) => name);
    return names.every(ts.isIdentifier) ? names : undefined;
  }
  if (!ts.isExpressionStatement(statement)) {
    return undefined;
  }
  const { expression } = statement;
  if (ts.isBinaryExpression(expression) && isAssignment(expression.operatorToken.kind)) {
    return ts.isIdentifier(expression.left) ? [expression.left] : undefined;
  }
  const counted = ts.isPrefixUnaryExpression(expression) || ts.isPostfixUnaryExpression(expression);
  return counted && isStep(expression) && ts.isIdentifier(expression.operand) ? [expression.operand] : undefined;
}

const isStep = (node: ts.PrefixUnaryExpression | ts.PostfixUnaryExpression): boolean =>
  node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken;

/** The expressions whose working out a statement that fills nothing does. */
function workedOut(statement: ts.Statement): readonly ts.Expression[] {
  if (ts.isIfStatement(statement)) {
    return [statement.expression];
  }
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap(({ initializer }) => initializer ?? []);
  }
  if (!ts.isExpressionStatement(statement)) {
    return [];
  }
  const expression = unwrapped(statement.expression);
  if (ts.isCallExpression(expression)) {
    return expression.arguments;
  }
  if (ts.isBinaryExpression(expression) && isAssignment(expression.operatorToken.kind)) {
    // A compound assignment works the operator out too.
    return expression.operatorToken.kind === ts.SyntaxKind.EqualsToken ? [expression.right] : [expression];
  }
  return [];
}

/** Whether working it out can fail: anything but literals and names may. */
function canFail(expression: ts.Expression): boolean {
  if (ts.isIdentifier(expression) || ts.isLiteralExpression(expression)) {
    return false;
  }
  const { kind } = expression;
  if (kind === ts.SyntaxKind.TrueKeyword || kind === ts.SyntaxKind.FalseKeyword || kind === ts.SyntaxKind.NullKeyword) {
    return false;
  }
  if (ts.isTemplateExpression(expression)) {
    return expression.templateSpans.some((span) => canFail(span.expression));
  }
  return !ts.isArrayLiteralExpression(expression) || expression.elements.some(canFail);
}

/** Whether the node is the block of a `try` that has a `catch`, or a promise whose failure is taken. */
function isCatching(node: ts.Node): boolean {
  const { parent } = node;
  if (ts.isTryStatement(parent)) {
    return parent.tryBlock === node && parent.catchClause !== undefined;
  }
  return ts.isPropertyAccessExpression(parent) && parent.expression === node && ['catch', 'then'].includes(parent.name.text);
}

/** The name a node gives to code, with that code. */
function named(node: ts.Node): readonly [string, ts.Node] | undefined {
  if (ts.isFunctionDeclaration(node) || ts.isClassLike(node) || ts.isMethodDeclaration(node) || ts.isAccessor(node)) {
    return node.name === undefined ? undefined : [node.name.getText(), node];
  }
  if (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) {
    return node.initializer === undefined ? undefined : [node.name.getText(), node.initializer];
  }
  if (ts.isImportSpecifier(node) && node.propertyName !== undefined) {
    return [node.name.text, node.propertyName];
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const { left, right } = node;
    const name = ts.isPropertyAccessExpression(left) ? left.name : left;
    return ts.isIdentifier(name) ? [name.text, right] : undefined;
  }
  return undefined;
}

const reached = new WeakMap<Sources, ReadonlySet<ts.Node>>();

/** The code that a `try` may run: that whose name is written there, and in turn in such code. */
function runInTry(sources: Sources): ReadonlySet<ts.Node> {
  const known = reached.get(sources);
  if (known !== undefined) {
    return known;
  }
  const byName = new Map<string, ts.Node[]>();
  const pending: ts.Node[] = [];
  const collect = (node: ts.Node): void => {
    const given = named(node);
    if (given !== undefined) {
      const [name, code] = given;
      const list = byName.get(name);
      if (list === undefined) {
        byName.set(name, [code]);
      } else {
        list.push(code);
      }
    }
    if (!ts.isSourceFile(node) && isCatching(node)) {
      pending.push(node);
    }
    ts.forEachChild(node, collect);
  };
  sources.files.forEach(collect);
  const found = new Set<ts.Node>();
  const seen = new Set<string>();
  const follow = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && !seen.has(node.text)) {
      seen.add(node.text);
      for (const code of byName.get(node.text) ?? []) {
        found.add(code);
        pending.push(code);
      }
    }
    ts.forEachChild(node, follow);
  };
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    follow(node);
  }
  reached.set(sources, found);
  return found;
}

/** Reads one function, or one statement at the top of a file. */
class Quiet {
  readonly #sources: Sources;
  readonly #root: ts.Node;
  readonly #changes: ReadonlySet<ts.Node>;
  /** The statements that keep a value in locals, with the declarations of those. */
  readonly #keeps = new Map<ts.Statement, ts.Node[]>();

  constructor(sources: Sources, root: ts.Node, changes: ReadonlySet<ts.Node>) {
    this.#sources = sources;
    this.#root = root;
    this.#changes = changes;
  }

  statements(): ReadonlySet<ts.Node> {
    this.#collectKeeps(this.#root);
    // A name that is used elsewhere keeps the statements that give it a value, and what they use.
    for (;;) {
      const quiet = new Set<ts.Node>();
      this.#find(this.#root, quiet);
      if (!this.#drop(this.#usedOutside(quiet))) {
        return quiet;
      }
    }
  }

  /** Gives up the statements that keep a used name, and those that keep what they use in turn. */
  #drop(used: Set<ts.Node>): boolean {
    const holders = new Map<ts.Node, ts.Statement[]>();
    for (const [statement, names] of this.#keeps) {
      for (const name of names) {
        holders.set(name, [...(holders.get(name) ?? []), statement]);
      }
    }
    let dropped = false;
    // A set also yields what is added to it while it is walked.
    for (const name of used) {
      for (const statement of holders.get(name) ?? []) {
        if (this.#keeps.delete(statement)) {
          dropped = true;
          this.#addUses(statement, used);
        }
      }
    }
    return dropped;
  }

  #collectKeeps(node: ts.Node): void {
    if (node !== this.#root && ts.isClassLike(node)) {
      return;
    }
    if (node !== this.#root && ts.isStatement(node)) {
      const names = keptName(node)?.map((name) => this.#local(name));
      const kept = ts.isExpressionStatement(node) ? node.expression : undefined;
      if (names?.every((name) => name !== undefined) && this.#isHarmless(node, kept) && !this.#failsIntoHandler(node)) {
        this.#keeps.set(node, names);
      }
    }
    ts.forEachChild(node, (child) => this.#collectKeeps(child));
  }

  /** The declaration of a name the root declares itself. */
  #local(name: ts.Identifier): ts.Node | undefined {
    const declaration = ts.isVariableDeclaration(name.parent) ? name.parent : this.#sources.declarationOf(name);
    for (let node: ts.Node | undefined = declaration; node !== undefined; node = node.parent) {
      if (node === this.#root) {
        return declaration;
      }
    }
    return undefined;
  }

  #find(node: ts.Node, quiet: Set<ts.Node>): void {
    if (node !== this.#root) {
      // What a class body runs writes what belongs to the class.
      if (ts.isClassLike(node)) {
        return;
      }
      if (ts.isStatement(node) && this.#isQuiet(node)) {
        quiet.add(node);
        return;
      }
    }
    ts.forEachChild(node, (child) => this.#find(child, quiet));
  }

  /**
   * Whether a failure while the statement is worked out may change what the code does next: it can
   * fail, and something may catch that.
   */
  #failsIntoHandler(statement: ts.Statement): boolean {
    return workedOut(statement).some(canFail) && this.#isCaught(statement);
  }

  /** Whether a `try` or a `.catch` around the node, or around a caller, may catch what fails there. */
  #isCaught(node: ts.Node): boolean {
    const functions = runInTry(this.#sources);
    return ts.findAncestor(node, (at) => !ts.isSourceFile(at) && (functions.has(at) || isCatching(at))) !== undefined;
  }

  #isQuiet(statement: ts.Statement): boolean {
    if (this.#failsIntoHandler(statement)) {
      return false;
    }
    if (this.#keeps.has(statement) || ts.isEmptyStatement(statement)) {
      return true;
    }
    if (ts.isBlock(statement)) {
      return statement.statements.every((inner) => this.#isQuiet(inner));
    }
    if (ts.isIfStatement(statement)) {
      const { expression, thenStatement, elseStatement } = statement;
      return (
        this.#isHarmless(expression) &&
        this.#isQuiet(thenStatement) &&
        (elseStatement === undefined || this.#isQuiet(elseStatement))
      );
    }
    return ts.isExpressionStatement(statement) && this.#speaks(statement.expression) && this.#isHarmless(statement);
  }

  #speaks(expression: ts.Expression): boolean {
    const call = unwrapped(expression);
    if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) {
      return false;
    }
    const { expression: receiver, name } = call.expression;
    const isConsole = ts.isIdentifier(receiver) && receiver.text === 'console' && this.#sources.binding(receiver).kind === 'global';
    return isConsole && SPEAKS.has(name.text);
  }

  /**
   * Whether running the node changes no module value and no local of the root. `kept` is the write of
   * the statement that only keeps a value, which is the one it may hold.
   */
  #isHarmless(node: ts.Node, kept?: ts.Node): boolean {
    if (this.#changes.has(node)) {
      return false;
    }
    const written =
      (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind)) ||
      ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && isStep(node)) ||
      ts.isDeleteExpression(node);
    if (written && node !== kept) {
      return false;
    }
    if (ts.isCallExpression(node) && !this.#speaks(node) && this.#mayChangeLocals(node)) {
      return false;
    }
    return ts.forEachChild(node, (child) => !this.#isHarmless(child, kept) || undefined) !== true;
  }

  #mayChangeLocals(call: ts.CallExpression): boolean {
    const callee = call.expression;
    let receiver: ts.Expression | undefined;
    if (ts.isPropertyAccessExpression(callee)) {
      if (READS.has(callee.name.text)) {
        return false;
      }
      receiver = callee.expression;
    }
    const root = ts.isIdentifier(callee) ? callee : receiver;
    if (root !== undefined && ts.isIdentifier(root) && PURE.has(root.text) && this.#sources.binding(root).kind === 'global') {
      return false;
    }
    const uses = (node: ts.Node): boolean =>
      (ts.isIdentifier(node) && this.#local(node) !== undefined) || ts.forEachChild(node, (child) => uses(child) || undefined) === true;
    return [...call.arguments, ...(receiver === undefined ? [] : [receiver])].some(uses);
  }

  /** The declarations of the root that code other than the quiet statements uses. */
  #usedOutside(quiet: ReadonlySet<ts.Node>): Set<ts.Node> {
    const used = new Set<ts.Node>();
    this.#addUses(this.#root, used, quiet);
    return used;
  }

  #addUses(node: ts.Node, used: Set<ts.Node>, skip?: ReadonlySet<ts.Node>): void {
    if (skip?.has(node) === true) {
      return;
    }
    if (ts.isIdentifier(node) && !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)) {
      const declaration = this.#sources.declarationOf(node);
      if (declaration !== undefined) {
        used.add(declaration);
      }
    }
    ts.forEachChild(node, (child) => this.#addUses(child, used, skip));
  }
}

/** The statements under a function, or under a statement at the top of a file, that fill nothing. */
export const quietStatements = (sources: Sources, root: ts.Node, changes: ReadonlySet<ts.Node>): ReadonlySet<ts.Node> =>
  new Quiet(sources, root, changes).statements();
