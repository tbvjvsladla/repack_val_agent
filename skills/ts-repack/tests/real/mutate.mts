// `node mutate.mts <engine dir> <port.ts> <limit>`: JSON of port texts, each changed in one place.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import type TS from 'typescript';

const [engine, port, limit] = process.argv.slice(2) as [string, string, string];
const ts = createRequire(join(resolve(engine), 'package.json'))('typescript') as typeof TS;
const text = readFileSync(port, 'utf8');

const SWAPPED = [
  ['<', '<='], ['>', '>='], ['===', '!=='], ['&&', '||'], ['+', '-'], ['*', '/'], ['%', '*'], ['??', '||'],
];
const METHODS = [
  ['startsWith', 'includes'], ['endsWith', 'includes'], ['toUpperCase', 'toLowerCase'], ['trimStart', 'trim'],
  ['trimEnd', 'trim'], ['indexOf', 'lastIndexOf'], ['min', 'max'], ['floor', 'ceil'], ['round', 'trunc'],
  ['every', 'some'], ['push', 'unshift'],
];
const other = (pairs: string[][], word: string): string | undefined => {
  const pair = pairs.find((entry) => entry.includes(word));
  return pair?.[0] === word ? pair[1] : pair?.[0];
};

interface Edit {
  start: number;
  end: number;
  to: string;
}
const edits: Edit[] = [];
const source = ts.createSourceFile(port, text, ts.ScriptTarget.Latest, true);
const replace = (node: TS.Node, to: string | undefined): void => {
  if (to !== undefined) {
    edits.push({ start: node.getStart(source), end: node.end, to });
  }
};
const visit = (node: TS.Node): void => {
  if (ts.isTypeNode(node) || ts.isImportDeclaration(node)) {
    return;
  }
  if (ts.isBinaryExpression(node)) {
    replace(node.operatorToken, other(SWAPPED, node.operatorToken.getText(source)));
  } else if (ts.isNumericLiteral(node)) {
    replace(node, String(Number(node.text) + 1));
    replace(node, String(Number(node.text) - 1));
  } else if (ts.isStringLiteral(node) && node.text !== '') {
    replace(node, JSON.stringify(node.text.slice(1)));
  } else if (ts.isPropertyAccessExpression(node)) {
    replace(node.name, other(METHODS, node.name.text));
  } else if (ts.isIfStatement(node)) {
    replace(node.expression, `!(${node.expression.getText(source)})`);
  } else if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
    replace(node, node.kind === ts.SyntaxKind.TrueKeyword ? 'false' : 'true');
  }
  ts.forEachChild(node, visit);
};
visit(source);

// Spread evenly over the file.
const wanted = Math.min(edits.length, Number(limit));
const picked = Array.from({ length: wanted }, (_, index) => edits[Math.floor((index * edits.length) / wanted)] as Edit);
console.log(
  JSON.stringify(
    picked.map(({ start, end, to }) => ({
      line: text.slice(0, start).split('\n').length,
      before: text.slice(start, end).slice(0, 60),
      after: to.slice(0, 60),
      text: text.slice(0, start) + to + text.slice(end),
    })),
  ),
);
