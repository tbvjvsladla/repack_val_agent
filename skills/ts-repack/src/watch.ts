// What a worker needs to watch the module state of a file: its top-level names and the place where
// the code that hands them over goes. No line moves and the file itself stays as it is.
import { readFileSync, realpathSync } from 'node:fs';
import { isBuiltin, stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import ts from 'typescript';
import { readScript } from './script.ts';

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
  /** The built-in modules the file names. */
  builtins: string[];
  texts: Texts;
}

/**
 * The functions and classes written in a file, each as `Function.prototype.toString` gives it
 * (references/engine.md section 8).
 */
export interface Texts {
  /** Written where only the names of the module are around them. */
  open: string[];
  /** Written where they can hold names that the worker cannot read. */
  closed: string[];
  /** Classes whose instances have private state. */
  hidden: string[];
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
  const visit = (node: ts.Node, top: boolean): void => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) {
      if (top && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) {
        names.add(node.name.text);
      }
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

/** Where the text `Function.prototype.toString` gives starts: after every modifier except `async`. */
function textStart(node: ts.Node, source: ts.SourceFile): number {
  const skipped = ts.canHaveModifiers(node)
    ? (ts.getModifiers(node) ?? []).filter(({ kind }) => kind !== ts.SyntaxKind.AsyncKeyword).at(-1)
    : undefined;
  if (skipped === undefined) {
    return node.getStart(source);
  }
  const space = /^(?:\s|\/\*[\s\S]*?\*\/|\/\/.*\n)*/.exec(source.text.slice(skipped.end));
  return skipped.end + (space?.[0].length ?? 0);
}

const bindsNames = (statements: ts.NodeArray<ts.Statement>): boolean =>
  statements.some(
    (statement) =>
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.BlockScoped) !== 0),
  );

/** Whether a node declares names that what is written inside it can hold. */
function encloses(node: ts.Node): boolean {
  if (ts.isFunctionLike(node) || ts.isClassStaticBlockDeclaration(node) || ts.isWithStatement(node)) {
    return true;
  }
  if (ts.isBlock(node)) {
    return bindsNames(node.statements);
  }
  if (ts.isCaseBlock(node)) {
    return node.clauses.some((clause) => bindsNames(clause.statements));
  }
  if (ts.isCatchClause(node)) {
    return node.variableDeclaration !== undefined;
  }
  if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
    const { initializer } = node;
    return (
      initializer !== undefined &&
      ts.isVariableDeclarationList(initializer) &&
      (initializer.flags & ts.NodeFlags.BlockScoped) !== 0
    );
  }
  return false;
}

/** Whether a member of a class is state of an instance that no property shows. */
const isHiddenState = (member: ts.ClassElement): boolean =>
  ts.isPropertyDeclaration(member) &&
  (ts.isPrivateIdentifier(member.name) || (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Accessor) !== 0) &&
  (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static) === 0;

/**
 * The text Node runs for a file: without the types of a TypeScript one, every other character in its
 * place, so that offsets and lines are those of the source. A file whose types Node cannot strip
 * keeps its text, and `problem` says why: loading it fails.
 */
export function loadedText(file: string, text: string): { text: string; problem?: string } {
  if (!/\.[cm]?ts$/.test(file)) {
    return { text };
  }
  // The warning that this is experimental is not about the unit.
  const { emitWarning } = process;
  process.emitWarning = () => {};
  try {
    return { text: stripTypeScriptTypes(text) };
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return { text, problem: error.message };
    }
    throw error;
  } finally {
    process.emitWarning = emitWarning;
  }
}

function textsOf(source: ts.SourceFile): Texts {
  const texts: Texts = { open: [], closed: [], hidden: [] };
  const visit = (node: ts.Node, closed: boolean, initial: boolean): void => {
    const isClass = ts.isClassLike(node);
    if (isClass || (ts.isFunctionLike(node) && 'body' in node)) {
      const text = source.text.slice(textStart(node, source), node.end);
      // An arrow function in a class field holds the `this` of the field.
      (closed || (initial && ts.isArrowFunction(node)) ? texts.closed : texts.open).push(text);
      if (isClass && node.members.some(isHiddenState)) {
        texts.hidden.push(text);
      }
    }
    const inside = closed || encloses(node);
    ts.forEachChild(node, (child) => {
      const field = ts.isPropertyDeclaration(node) && child === node.initializer;
      visit(child, inside, initial || field);
    });
  };
  visit(source, false, false);
  return texts;
}

/** The built-in modules that imports, re-exports, `require` and `import()` of a file name. */
function builtinsOf(source: ts.SourceFile): string[] {
  const found = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && isBuiltin(node.text)) {
      const { parent } = node;
      if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isCallExpression(parent)) {
        found.add(node.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...found];
}

const isDirective = (statement: ts.Statement): boolean =>
  ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression);

/**
 * Where code goes that runs before every other statement, in the text as it is written: a statement
 * starts there, also one whose first words are types, such as `abstract class`.
 */
function insertionOf(path: string, text: string): { at: number; separator: string } {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  // A directive such as 'use strict' only counts before every other statement.
  const first = source.statements.findIndex((statement) => !isDirective(statement));
  const next = source.statements[first];
  const last = source.statements.at(-1);
  const shebang = /^#!.*\n?/.exec(text)?.[0].length ?? 0;
  const at = next?.getStart() ?? last?.end ?? shebang;
  return { at, separator: next === undefined && last !== undefined ? ';' : '' };
}

export function watchedFile(root: string, file: string): Watched {
  const path = realpathSync(join(root, file));
  const text = readScript(path);
  const source = ts.createSourceFile(path, loadedText(file, text).text, ts.ScriptTarget.Latest, true);
  return { file, path, ...insertionOf(path, text), names: namesOf(source), builtins: builtinsOf(source), texts: textsOf(source) };
}
