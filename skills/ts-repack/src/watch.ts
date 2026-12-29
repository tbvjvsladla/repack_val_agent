// What a worker needs to watch the module state of a file: its top-level names and the place where
// the code that hands them over goes. No line moves and the file itself stays as it is.
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

export interface Watched {
  /** Relative to the root of the load request. */
  file: string;
  /** The real path Node loads the file from. */
  path: string;
  /** Where the code goes, as an offset into the text of the file. */
  at: number;
  /** What has to end the statement before it. */
  separator: string;
  names: string[];
}

/** The names that live as long as the module: its top-level declarations and every `var` outside functions. */
function namesOf(source: ts.SourceFile): string[] {
  const names = new Set<string>();
  const bind = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) {
      names.add(name.text);
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) {
        bind(element.name);
      }
    }
  };
  const declared = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some(({ kind }) => kind === ts.SyntaxKind.DeclareKeyword);
  const visit = (node: ts.Node, top: boolean): void => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) {
      if (top && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name && !declared(node)) {
        // An overload signature binds nothing of its own.
        if (!ts.isFunctionDeclaration(node) || node.body !== undefined) {
          names.add(node.name.text);
        }
      }
      return;
    }
    if (ts.isVariableStatement(node) && declared(node)) {
      return;
    }
    if (ts.isVariableDeclarationList(node)) {
      if (top || (node.flags & ts.NodeFlags.BlockScoped) === 0) {
        node.declarations.forEach((declaration) => bind(declaration.name));
      }
      return;
    }
    ts.forEachChild(node, (child) => visit(child, top && ts.isVariableStatement(node)));
  };
  source.statements.forEach((statement) => visit(statement, true));
  return [...names];
}

const isDirective = (statement: ts.Statement): boolean =>
  ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression);

export function watchedFile(root: string, file: string): Watched {
  const path = realpathSync(join(root, file));
  const text = readFileSync(path, 'utf8');
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  // A directive such as 'use strict' only counts before every other statement.
  const first = source.statements.findIndex((statement) => !isDirective(statement));
  const next = source.statements[first];
  const last = source.statements.at(-1);
  const shebang = /^#!.*\n?/.exec(text)?.[0].length ?? 0;
  const at = next?.getStart() ?? last?.end ?? shebang;
  return { file, path, at, separator: next === undefined && last !== undefined ? ';' : '', names: namesOf(source) };
}
