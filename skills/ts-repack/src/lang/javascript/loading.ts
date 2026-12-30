// Which functions of an original only the load of its files is meant to run, as far as their names
// tell. `coverage` judges such a function by what the load ran (references/engine.md section 9).
import ts from 'typescript';
import type { Sources } from './sources.ts';
import { isWrapper, type FunctionNode } from './syntax.ts';

/** The methods of arrays that call their argument before they return. */
const ITERATIONS = new Set(
  'every filter find findIndex findLast findLastIndex flatMap forEach map reduce reduceRight some sort toSorted'.split(' '),
);

interface Unit {
  /** Every identifier, with the file it is in. */
  names: ts.Identifier[];
  /** Names that something of the unit gives to a member, and the texts of its strings. */
  members: Set<string>;
  strings: Set<string>;
  functions: FunctionNode[];
}

function read(sources: Sources): Unit {
  const unit: Unit = { names: [], members: new Set(), strings: new Set(), functions: [] };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      unit.names.push(node);
    } else if (ts.isStringLiteralLike(node) && !ts.isImportDeclaration(node.parent) && !ts.isExportDeclaration(node.parent)) {
      unit.strings.add(node.text);
    }
    if (ts.isFunctionLike(node) && 'body' in node) {
      unit.functions.push(node as FunctionNode);
    }
    if (ts.isMethodDeclaration(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      unit.members.add(node.name.getText());
    } else if (ts.isPropertyDeclaration(node) || ts.isAccessor(node)) {
      unit.members.add(node.name.getText());
    } else if (ts.isBinaryExpression(node) && ts.isPropertyAccessExpression(node.left)) {
      unit.members.add(node.left.name.text);
    }
    ts.forEachChild(node, visit);
  };
  sources.files.forEach(visit);
  return unit;
}

/** The function whose own code holds the node; undefined for what a file runs itself. */
function owner(node: ts.Node): ts.Node | undefined {
  return ts.findAncestor(node.parent, (parent) => ts.isFunctionLike(parent) || ts.isClassLike(parent));
}

function wrapped(node: ts.Node): ts.Node {
  let outer = node;
  while (isWrapper(outer.parent)) {
    outer = outer.parent;
  }
  return outer;
}

/** The name a function can be called by, when it is declared at the top level of its file. */
function declaredName(node: FunctionNode): ts.Identifier | undefined {
  if (ts.isFunctionDeclaration(node)) {
    return ts.isSourceFile(node.parent) ? node.name : undefined;
  }
  const holder = node.parent;
  const top =
    ts.isVariableDeclaration(holder) &&
    ts.isVariableStatement(holder.parent.parent) &&
    ts.isSourceFile(holder.parent.parent.parent);
  return top && ts.isIdentifier(holder.name) ? holder.name : undefined;
}

/** A function written out as the argument of a built-in that calls it, or called where it is written. */
function calledWhereWritten(unit: Unit, sources: Sources, node: FunctionNode): boolean {
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) {
    return false;
  }
  const outer = wrapped(node);
  const call = outer.parent;
  if (!ts.isCallExpression(call)) {
    return false;
  }
  if (call.expression === outer) {
    return node.name === undefined;
  }
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee) || unit.members.has(callee.name.text)) {
    return false;
  }
  const from = callee.name.text === 'from' && ts.isIdentifier(callee.expression) && callee.expression.text === 'Array';
  if (from) {
    return sources.binding(callee.expression as ts.Identifier).kind === 'global';
  }
  return ITERATIONS.has(callee.name.text) && call.arguments[0] === outer;
}

/** Whether every use of the name is a call by the load, or by a function that only the load runs. */
function onlyCalledByLoad(unit: Unit, name: ts.Identifier, only: Set<ts.Node>): boolean {
  if (unit.members.has(name.text) || unit.strings.has(name.text)) {
    return false;
  }
  let called = false;
  for (const found of unit.names) {
    if (found.text !== name.text || found === name) {
      continue;
    }
    const parent = found.parent;
    // An import or an export under the same name.
    if ((ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && parent.propertyName === undefined) {
      continue;
    }
    const callee = wrapped(found);
    const by = owner(found);
    if (!ts.isCallExpression(callee.parent) || callee.parent.expression !== callee || (by !== undefined && !only.has(by))) {
      return false;
    }
    called = true;
  }
  return called;
}

export function onlyAtLoad(sources: Sources, targets: ReadonlySet<ts.Node>): Set<FunctionNode> {
  const unit = read(sources);
  const found = new Set(
    unit.functions.filter(
      (node) => !targets.has(node) && (declaredName(node) !== undefined || calledWhereWritten(unit, sources, node)),
    ),
  );
  // A function falls out when one that calls it does, until nothing changes.
  for (let size = -1; size !== found.size; ) {
    size = found.size;
    for (const node of found) {
      const name = declaredName(node);
      const by = owner(node);
      const holds = name === undefined ? by === undefined || found.has(by as FunctionNode) : onlyCalledByLoad(unit, name, found);
      if (!holds) {
        found.delete(node);
      }
    }
  }
  return found;
}
