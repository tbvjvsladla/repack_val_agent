// By which name the worker can be asked to see and compare a module value (references/engine.md
// section 8).
import ts from 'typescript';
import type { Sources } from './sources.ts';

/** The name the worker reads the value by, when the declaration is one it takes (`watch.ts`). */
export function comparableName(declaration: ts.Node): string | undefined {
  if (!ts.isVariableDeclaration(declaration) && !ts.isBindingElement(declaration)) {
    return undefined;
  }
  const list = ts.findAncestor(declaration, ts.isVariableDeclarationList);
  const top = list !== undefined && ts.isVariableStatement(list.parent) && ts.isSourceFile(list.parent.parent);
  const hoisted = list !== undefined && (list.flags & ts.NodeFlags.BlockScoped) === 0;
  const watched = /\.[cm]?[jt]s$/.test(declaration.getSourceFile().fileName);
  return watched && (top || hoisted) && ts.isIdentifier(declaration.name) ? declaration.name.text : undefined;
}

/**
 * The name the worker reads a module value by: its top-level name, or `export x` for a value that
 * only an export of its file holds. Undefined when it has no way to read it.
 */
export function readName(sources: Sources, declaration: ts.Node): string | undefined {
  const variable = comparableName(declaration);
  if (variable !== undefined) {
    return variable;
  }
  const source = declaration.getSourceFile();
  if (!/\.[cm]?[jt]s$/.test(source.fileName)) {
    return undefined;
  }
  if ((ts.isFunctionDeclaration(declaration) || ts.isClassDeclaration(declaration)) && ts.isSourceFile(declaration.parent)) {
    return declaration.name?.text ?? 'export default';
  }
  const exported = [...sources.exports(source)].find(([, node]) => node === declaration);
  return exported === undefined ? undefined : `export ${exported[0]}`;
}
