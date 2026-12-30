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

/** A non-empty array literal, directly or as a `const` of the file. */
function isFilled(node: ts.Expression, source: ts.SourceFile): boolean {
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.some((element) => !ts.isSpreadElement(element));
  }
  if (!ts.isIdentifier(node)) {
    return false;
  }
  return source.statements.some(
    (statement) =>
      ts.isVariableStatement(statement) &&
      (statement.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
      statement.declarationList.declarations.some(
        (declaration) =>
          declaration.name.getText() === node.text &&
          declaration.initializer !== undefined &&
          ts.isArrayLiteralExpression(declaration.initializer) &&
          declaration.initializer.elements.length > 0,
      ),
  );
}

/** A loop whose source already says it cannot run zero times. */
function runsAtLeastOnce(loop: Loop, source: ts.SourceFile): boolean {
  if (ts.isForOfStatement(loop) || ts.isForInStatement(loop)) {
    return isFilled(loop.expression, source);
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
    } else if (isLoop(node) && !runsAtLeastOnce(node, source)) {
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
