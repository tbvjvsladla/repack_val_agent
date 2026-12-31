// What a port's target has to return: a value, a promise, or either (references/engine.md section 9.2).
// The recorded cases say what the original did; without cases, its source does.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { parseCase, type Target, type Unit } from '../schema.ts';

export type ReturnShape = 'value' | 'promise' | 'mixed';

/** The local functions of a file by name, and the expression behind each exported name. */
interface Names {
  locals: Map<string, ts.Node>;
  exports: Map<string, ts.Node>;
}

function addObjectExports(names: Names, value: ts.ObjectLiteralExpression): void {
  for (const property of value.properties) {
    const name = property.name?.getText();
    if (name === undefined) {
      continue;
    }
    if (ts.isPropertyAssignment(property)) {
      names.exports.set(name, property.initializer);
    } else if (ts.isShorthandPropertyAssignment(property)) {
      names.exports.set(name, property.name);
    } else {
      names.exports.set(name, property);
    }
  }
}

/** `module.exports = ...`, `module.exports.x = ...` and `exports.x = ...`. */
function addCommonJsExport(names: Names, { left, right }: ts.BinaryExpression): void {
  const target = left.getText();
  if (target === 'module.exports') {
    if (ts.isObjectLiteralExpression(right)) {
      addObjectExports(names, right);
    } else if (ts.isIdentifier(right)) {
      names.exports.set(right.text, right);
    } else if (ts.isFunctionExpression(right) && right.name !== undefined) {
      names.exports.set(right.name.text, right);
    } else {
      names.exports.set('default', right);
    }
  } else if (ts.isPropertyAccessExpression(left) && /^(?:module\.)?exports\.[\w$]+$/.test(target)) {
    names.exports.set(left.name.text, right);
  }
}

function namesOf(source: ts.SourceFile): Names {
  const names: Names = { locals: new Map(), exports: new Map() };
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement)) {
      const name = statement.name?.text ?? 'default';
      names.locals.set(name, statement);
      if (statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
        names.exports.set('default', statement);
      }
    } else if (ts.isVariableStatement(statement)) {
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (initializer !== undefined) {
          names.locals.set(name.getText(), initializer);
        }
      }
    } else if (ts.isExportAssignment(statement)) {
      names.exports.set('default', statement.expression);
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) {
        names.exports.set(element.name.getText(), element.propertyName ?? element.name);
      }
    } else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)) {
      addCommonJsExport(names, statement.expression);
    }
  }
  return names;
}

/** Whether the function the file offers under `name` is `async` or documented to return a promise. */
export function isAsyncTarget(path: string, name: string): boolean {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.ESNext, true);
  const { locals, exports } = namesOf(source);
  let node = exports.get(name) ?? locals.get(name);
  const seen = new Set<ts.Node>();
  while (node !== undefined && ts.isIdentifier(node) && !seen.has(node)) {
    seen.add(node);
    node = locals.get(node.text);
  }
  if (node === undefined) {
    return false;
  }
  const returns = ts.getJSDocReturnType(node);
  if (returns !== undefined && ts.isTypeReferenceNode(returns) && returns.typeName.getText() === 'Promise') {
    return true;
  }
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) ?? false)
  );
}

/** Whether each recorded call of the target gave a promise; a call without a result says nothing. */
function recordedPromises(dir: string, target: string): boolean[] {
  const path = join(dir, 'cases.jsonl');
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => parseCase(JSON.parse(line)))
    .filter(({ target: of, expect }) => of === target && expect.timeout !== true && expect.unsupported === undefined)
    .map(({ expect }) => expect.promise === true);
}

export function returnShape(dir: string, unit: Unit, target: Target): ReturnShape {
  const promises = recordedPromises(dir, target.name);
  if (promises.length > 0) {
    if (!promises.includes(true)) {
      return 'value';
    }
    return promises.includes(false) ? 'mixed' : 'promise';
  }
  const path = join(resolve(dir, unit.source.root), target.file);
  return unit.language === 'javascript' && isAsyncTarget(path, target.name) ? 'promise' : 'value';
}
