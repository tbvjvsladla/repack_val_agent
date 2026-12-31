// Counters for the branches V8 reports no range for: the missing side of an `if` and a loop that
// never runs zero times (references/engine.md section 7.4).
import ts from 'typescript';
import { HITS, type Probes } from '../../protocol.ts';

interface Insertion {
  at: number;
  text: string;
  closes: boolean;
  order: number;
}

type Loop = ts.ForStatement | ts.ForOfStatement | ts.ForInStatement | ts.WhileStatement;

const isLoop = (node: ts.Node): node is Loop =>
  ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isWhileStatement(node);

const binds = (name: ts.BindingName, text: string): boolean =>
  ts.isIdentifier(name)
    ? name.text === text
    : name.elements.some((element) => ts.isBindingElement(element) && binds(element.name, text));

/** The `var` of the name anywhere in a function or file, which the whole of it sees. */
function hoisted(node: ts.Node, text: string): ts.Node | undefined {
  return ts.forEachChild(node, (child) => {
    if (ts.isFunctionLike(child)) {
      return undefined;
    }
    const isVar = ts.isVariableDeclarationList(child) && (child.flags & ts.NodeFlags.BlockScoped) === 0;
    return (isVar ? child.declarations.find((declaration) => binds(declaration.name, text)) : undefined) ?? hoisted(child, text);
  });
}

const inList = (list: ts.VariableDeclarationList, text: string): ts.VariableDeclaration | undefined =>
  list.declarations.find((declaration) => binds(declaration.name, text));

function inStatement(statement: ts.Statement, text: string): ts.Node | undefined {
  if (ts.isVariableStatement(statement)) {
    return inList(statement.declarationList, text);
  }
  if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
    return statement.name?.text === text ? statement : undefined;
  }
  const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined;
  const bindings = clause?.namedBindings;
  const imported =
    clause?.name?.text === text ||
    (bindings !== undefined &&
      (ts.isNamespaceImport(bindings) ? bindings.name.text === text : bindings.elements.some((element) => element.name.text === text)));
  return imported ? statement : undefined;
}

/** What one scope declares the name as. */
function declaredIn(scope: ts.Node, text: string): ts.Node | undefined {
  const found = (statements: readonly ts.Statement[]): ts.Node | undefined =>
    statements.map((statement) => inStatement(statement, text)).find((node) => node !== undefined);
  if (ts.isFunctionLike(scope)) {
    const own = ts.isFunctionExpression(scope) && scope.name?.text === text ? scope : undefined;
    return scope.parameters.find((param) => binds(param.name, text)) ?? hoisted(scope, text) ?? own;
  }
  if (ts.isSourceFile(scope)) {
    return found(scope.statements) ?? hoisted(scope, text);
  }
  if (ts.isBlock(scope) || ts.isModuleBlock(scope)) {
    return found(scope.statements);
  }
  if (ts.isCaseBlock(scope)) {
    return found(scope.clauses.flatMap((clause) => [...clause.statements]));
  }
  if (ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) {
    const { initializer } = scope;
    return initializer !== undefined && ts.isVariableDeclarationList(initializer) ? inList(initializer, text) : undefined;
  }
  if (ts.isCatchClause(scope)) {
    const caught = scope.variableDeclaration;
    return caught !== undefined && binds(caught.name, text) ? caught : undefined;
  }
  return ts.isClassExpression(scope) && scope.name?.text === text ? scope : undefined;
}

/** A non-empty array literal, directly or as the `const` that the name means where it stands. */
function isFilled(node: ts.Expression): boolean {
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.some((element) => !ts.isSpreadElement(element));
  }
  if (!ts.isIdentifier(node)) {
    return false;
  }
  for (let scope: ts.Node | undefined = node.parent; scope !== undefined; scope = scope.parent) {
    const declared = declaredIn(scope, node.text);
    if (declared !== undefined) {
      return (
        ts.isVariableDeclaration(declared) &&
        ts.isIdentifier(declared.name) &&
        (ts.getCombinedNodeFlags(declared) & ts.NodeFlags.Const) !== 0 &&
        declared.initializer !== undefined &&
        ts.isArrayLiteralExpression(declared.initializer) &&
        declared.initializer.elements.length > 0
      );
    }
  }
  return false;
}

/** A loop whose source already says it cannot run zero times. */
function runsAtLeastOnce(loop: Loop): boolean {
  if (ts.isForOfStatement(loop) || ts.isForInStatement(loop)) {
    return isFilled(loop.expression);
  }
  const condition = ts.isWhileStatement(loop) ? loop.expression : loop.condition;
  if (condition === undefined || condition.kind === ts.SyntaxKind.TrueKeyword) {
    return true;
  }
  if (!ts.isForStatement(loop) || !ts.isBinaryExpression(condition) || loop.initializer === undefined) {
    return false;
  }
  const [counter] = ts.isVariableDeclarationList(loop.initializer) ? loop.initializer.declarations : [];
  const from = counter?.initializer;
  const to = condition.right;
  if (!from || !ts.isNumericLiteral(from) || !ts.isNumericLiteral(to) || condition.left.getText() !== counter.name.getText()) {
    return false;
  }
  const operator = condition.operatorToken.kind;
  return (
    (operator === ts.SyntaxKind.LessThanToken && Number(from.text) < Number(to.text)) ||
    (operator === ts.SyntaxKind.LessThanEqualsToken && Number(from.text) <= Number(to.text))
  );
}

/** A copy of one file that counts those branches. No line moves. */
export function instrument(file: string, text: string, index: number): { code: string; probes: Probes } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
  const insertions: Insertion[] = [];
  const lines: number[] = [];
  const at: number[] = [];
  const loops: number[] = [];
  const insert = (at: number, added: string, closes: boolean): void => {
    insertions.push({ at, text: added, closes, order: insertions.length });
  };
  const hit = (node: ts.Node): string => {
    lines.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    at.push(node.getStart());
    return `${HITS}.add("${index}:${lines.length - 1}")`;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIfStatement(node) && node.elseStatement === undefined) {
      insert(node.thenStatement.getStart(), '{', false);
      insert(node.thenStatement.end, `}else{${hit(node)}}`, true);
    } else if (isLoop(node) && !runsAtLeastOnce(node)) {
      let outer: ts.Statement = node;
      while (ts.isLabeledStatement(outer.parent)) {
        outer = outer.parent;
      }
      const ran = `__tsRepackRan${lines.length}`;
      loops.push(lines.length);
      const count = hit(node);
      insert(outer.getStart(), `{let ${ran}=0;`, false);
      insert(node.statement.getStart(), `{${ran}=1;`, false);
      insert(node.statement.end, `}if(${ran}===0){${count}}}`, true);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  // At one position the inner statement closes first, and everything closes before anything opens.
  insertions.sort(
    (a, b) => a.at - b.at || Number(b.closes) - Number(a.closes) || (a.closes ? b.order - a.order : a.order - b.order),
  );
  let code = '';
  let done = 0;
  const inserted: [number, number][] = [];
  for (const insertion of insertions) {
    code += text.slice(done, insertion.at);
    inserted.push([code.length, code.length + insertion.text.length]);
    code += insertion.text;
    done = insertion.at;
  }
  return { code: code + text.slice(done), probes: { file, lines, at, loops, inserted } };
}
