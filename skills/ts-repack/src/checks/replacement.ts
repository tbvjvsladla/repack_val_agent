// The replacement rule of the type check (references/engine.md section 9.2): `replace` and `replaceAll`
// of a string read `$&`, `$$` and other `$` forms in a replacement text. A port that hands them a text
// made at run time gets another result than it means as soon as that text holds such a form.
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import type { Unit } from '../schema.ts';
import { sourceRootOf } from '../unit.ts';

export const REPLACEMENT_MESSAGE =
  'a replacement given as a `string` is read for `$&`, `$$` and other `$` forms. For a text made at run time pass a function (`() => value`). ' +
  'For a text written in the code, whose `$1` forms are meant, write it at the call or add `as const` to where it is written';

/** Whether a value of the type can be a string; `any` can. */
function canBeText(checker: ts.TypeChecker, type: ts.Type): boolean {
  const known = checker.getBaseConstraintOfType(type) ?? type;
  if (known.isUnionOrIntersection()) {
    return known.types.some((part) => canBeText(checker, part));
  }
  return (known.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Any)) !== 0;
}

/** Whether every value of the type is a text that somebody wrote down. */
function isWrittenText(type: ts.Type): boolean {
  return type.isUnion() ? type.types.every(isWrittenText) : type.isStringLiteral();
}

/** The name of the method that the call names, with a dot or in brackets, and what it is called on. */
function methodCall(call: ts.CallExpression): { receiver: ts.Expression; name: string } | undefined {
  let callee: ts.Expression = call.expression;
  while (ts.isParenthesizedExpression(callee)) {
    callee = callee.expression;
  }
  if (ts.isPropertyAccessExpression(callee)) {
    return { receiver: callee.expression, name: callee.name.text };
  }
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
    return { receiver: callee.expression, name: callee.argumentExpression.text };
  }
  return undefined;
}

function replacesByText(checker: ts.TypeChecker, call: ts.CallExpression): boolean {
  const method = methodCall(call);
  if (method === undefined || (method.name !== 'replace' && method.name !== 'replaceAll')) {
    return false;
  }
  if (!canBeText(checker, checker.getTypeAtLocation(method.receiver))) {
    return false;
  }
  // A spread hides what the replacement is.
  if (call.arguments.slice(0, 2).some(ts.isSpreadElement)) {
    return true;
  }
  const replacement = call.arguments[1];
  if (replacement === undefined) {
    return false;
  }
  const type = checker.getTypeAtLocation(replacement);
  return canBeText(checker, type) && !isWrittenText(type);
}

/** The calls of the file that replace by a text made at run time. */
export function textReplacements(checker: ts.TypeChecker, source: ts.SourceFile): ts.CallExpression[] {
  const found: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && replacesByText(checker, node)) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/**
 * Where the original of the unit is JavaScript and makes such a call itself, as `file:line`. Its port then has
 * to read the replacement as the original does, so the rule does not apply to it.
 */
export function originalReplacements(dir: string, unit: Unit): string[] {
  if (unit.language !== 'javascript') {
    return [];
  }
  return scriptReplacements(sourceRootOf(dir, unit), unit.source.files);
}

/** The places where one of these JavaScript files, relative to `root`, makes such a call. */
export function scriptReplacements(root: string, files: string[]): string[] {
  const paths = files.map((file) => resolve(root, file));
  const nodeTypes = createRequire(import.meta.url).resolve('@types/node/package.json');
  const program = ts.createProgram(paths, {
    allowJs: true,
    noEmit: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true,
    types: ['node'],
    typeRoots: [dirname(dirname(nodeTypes))],
  });
  const checker = program.getTypeChecker();
  return paths.flatMap((path, index) => {
    const source = program.getSourceFile(path);
    return source === undefined
      ? []
      : textReplacements(checker, source).map(
          (call) => `${files[index]}:${source.getLineAndCharacterOfPosition(call.getStart()).line + 1}`,
        );
  });
}

/** What `types` says of an original that takes its port out of the rule. */
export function exemptionNote(places: string[]): string {
  return (
    'the replacement-text rule (engine.md 9.2) is not applied, since the original passes a text made at run time at ' +
    `${places.join(', ')}; only the inputs check how the port reads such a text`
  );
}
