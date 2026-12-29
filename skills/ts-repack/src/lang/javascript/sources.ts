// The parsed files of one original and what their names stand for, across imports and re-exports.
import { realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { isModuleLevel, nameText, required } from './syntax.ts';
import { RunnerError } from '../types.ts';

/** What a name in the source stands for. */
export type Binding =
  | { kind: 'local' }
  | { kind: 'global' }
  | { kind: 'module'; specifier: string }
  | { kind: 'sibling'; source: ts.SourceFile }
  | { kind: 'entity'; declaration: ts.Node };

/** The name an import or `require` declaration takes from its module; `*` is the module as a whole. */
function importOf(declaration: ts.Declaration): { specifier: string; imported: string } | undefined {
  if (ts.isImportSpecifier(declaration) || ts.isImportClause(declaration) || ts.isNamespaceImport(declaration)) {
    const statement = ts.findAncestor(declaration, ts.isImportDeclaration);
    if (statement === undefined) {
      return undefined;
    }
    const specifier = (statement.moduleSpecifier as ts.StringLiteral).text;
    if (ts.isImportSpecifier(declaration)) {
      return { specifier, imported: (declaration.propertyName ?? declaration.name).text };
    }
    return { specifier, imported: ts.isImportClause(declaration) ? 'default' : '*' };
  }
  if (ts.isVariableDeclaration(declaration)) {
    const found = required(declaration.initializer);
    return found && { specifier: found.specifier, imported: found.member ?? '*' };
  }
  if (ts.isBindingElement(declaration)) {
    const found = required(ts.findAncestor(declaration, ts.isVariableDeclaration)?.initializer);
    const imported = declaration.dotDotDotToken ? '*' : (declaration.propertyName ?? declaration.name).getText();
    return found && { specifier: found.specifier, imported };
  }
  return undefined;
}

/** The parsed source files of one original. */
export class Sources {
  readonly #root: string;
  readonly #checker: ts.TypeChecker;
  readonly files = new Map<string, ts.SourceFile>();
  /** Per file, what each export name stands for; a source file stands for its whole namespace. */
  readonly #exports = new Map<ts.SourceFile, Map<string, ts.Node>>();

  constructor(sourceRoot: string, files: string[]) {
    this.#root = realpathSync(sourceRoot);
    const paths = files.map((file) => join(this.#root, file));
    const program = ts.createProgram({
      rootNames: paths,
      options: {
        allowJs: true,
        noLib: true,
        noEmit: true,
        types: [],
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        allowImportingTsExtensions: true,
      },
    });
    this.#checker = program.getTypeChecker();
    files.forEach((file, index) => {
      const source = program.getSourceFile(paths[index] as string);
      if (source === undefined) {
        throw new RunnerError(`cannot read the source file ${file}`);
      }
      const [problem] = program.getSyntacticDiagnostics(source);
      if (problem !== undefined) {
        throw new RunnerError(`${file}: ${ts.flattenDiagnosticMessageText(problem.messageText, '\n')}`);
      }
      this.files.set(file, source);
    });
  }

  fileOf(node: ts.Node): string {
    return relative(this.#root, node.getSourceFile().fileName);
  }

  lineOf(node: ts.Node, position = node.getStart()): number {
    return node.getSourceFile().getLineAndCharacterOfPosition(position).line + 1;
  }

  exports(source: ts.SourceFile): Map<string, ts.Node> {
    let found = this.#exports.get(source);
    if (found === undefined) {
      // Stored before it is filled, so a cycle of re-exports ends here.
      found = new Map();
      this.#exports.set(source, found);
      this.#collectExports(source, found);
    }
    return found;
  }

  declarationOf(name: ts.Identifier): ts.Declaration | undefined {
    const symbol = ts.isShorthandPropertyAssignment(name.parent)
      ? this.#checker.getShorthandAssignmentValueSymbol(name.parent)
      : this.#checker.getSymbolAtLocation(name);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  }

  /** The source file of this original that a relative specifier names. */
  sibling(from: ts.SourceFile, specifier: string): ts.SourceFile | undefined {
    if (!specifier.startsWith('.')) {
      return undefined;
    }
    const base = resolve(dirname(from.fileName), specifier);
    const candidates = ['', '.js', '.mjs', '.cjs', '/index.js'].map((suffix) => relative(this.#root, base + suffix));
    return candidates.map((file) => this.files.get(file)).find((source) => source !== undefined);
  }

  binding(name: ts.Identifier): Binding {
    const declaration = this.declarationOf(name);
    if (declaration === undefined || ts.isSourceFile(declaration)) {
      return { kind: 'global' };
    }
    const from = importOf(declaration);
    // A `require` the file declares itself loads nothing.
    if (from !== undefined && !this.#shadowsRequire(declaration)) {
      return this.#imported(name.getSourceFile(), from.specifier, from.imported);
    }
    const entity =
      ts.isFunctionDeclaration(declaration) ||
      ts.isClassDeclaration(declaration) ||
      ts.isVariableDeclaration(declaration) ||
      ts.isBindingElement(declaration);
    if (entity) {
      return isModuleLevel(declaration) ? { kind: 'entity', declaration } : { kind: 'local' };
    }
    const local = ts.isParameter(declaration) || ts.isFunctionExpression(declaration) || ts.isClassExpression(declaration);
    // `module`, `exports` and undeclared assignment targets have declarations of other forms.
    return local ? { kind: 'local' } : { kind: 'global' };
  }

  #shadowsRequire(declaration: ts.Declaration): boolean {
    const variable = ts.isBindingElement(declaration)
      ? ts.findAncestor(declaration, ts.isVariableDeclaration)
      : declaration;
    if (variable === undefined || !ts.isVariableDeclaration(variable)) {
      return false;
    }
    let call = variable.initializer;
    while (call !== undefined && ts.isPropertyAccessExpression(call)) {
      call = call.expression;
    }
    const callee = call !== undefined && ts.isCallExpression(call) ? call.expression : undefined;
    const own = callee && ts.isIdentifier(callee) ? this.declarationOf(callee) : undefined;
    return own !== undefined && this.files.has(this.fileOf(own));
  }

  /** A name that cannot be found in a file of the original is treated as coming from outside it. */
  #imported(from: ts.SourceFile, specifier: string, imported: string): Binding {
    const sibling = this.sibling(from, specifier);
    if (sibling === undefined) {
      return { kind: 'module', specifier };
    }
    if (imported === '*') {
      return { kind: 'sibling', source: sibling };
    }
    const found = this.exports(sibling).get(imported);
    if (found === undefined) {
      // The default import of a CommonJS file is all of `module.exports`.
      return imported === 'default' ? { kind: 'sibling', source: sibling } : { kind: 'module', specifier };
    }
    if (ts.isSourceFile(found)) {
      return { kind: 'sibling', source: found };
    }
    if (ts.isExportDeclaration(found)) {
      return { kind: 'module', specifier: (found.moduleSpecifier as ts.StringLiteral).text };
    }
    return { kind: 'entity', declaration: found };
  }

  #collectExports(source: ts.SourceFile, found: Map<string, ts.Node>): void {
    const local = new Map<string, ts.Node>();
    for (const statement of source.statements) {
      const modifiers = ts.canHaveModifiers(statement)
        ? (ts.getModifiers(statement) ?? []).map((modifier) => modifier.kind)
        : [];
      const isDefault = modifiers.includes(ts.SyntaxKind.DefaultKeyword);
      const declarations: (ts.VariableDeclaration | ts.FunctionDeclaration | ts.ClassDeclaration)[] =
        ts.isVariableStatement(statement)
          ? [...statement.declarationList.declarations]
          : ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
            ? [statement]
            : [];
      for (const declaration of declarations) {
        const name = declaration.name?.getText() ?? 'default';
        local.set(name, declaration);
        if (modifiers.includes(ts.SyntaxKind.ExportKeyword)) {
          found.set(isDefault ? 'default' : name, declaration);
        }
      }
      if (ts.isImportDeclaration(statement)) {
        this.#importedLocals(source, statement, local);
      }
    }
    const value = (expression: ts.Expression): ts.Node => {
      if (ts.isIdentifier(expression)) {
        return local.get(expression.text) ?? expression;
      }
      const from = required(expression);
      const sibling = from && this.sibling(source, from.specifier);
      if (sibling === undefined) {
        return expression;
      }
      return from?.member === undefined ? sibling : (this.exports(sibling).get(from.member) ?? expression);
    };
    const stars: ts.SourceFile[] = [];
    for (const statement of source.statements) {
      if (ts.isExportDeclaration(statement)) {
        this.#exportDeclaration(source, statement, local, found, stars);
      } else if (ts.isExportAssignment(statement)) {
        found.set('default', value(statement.expression));
      } else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)) {
        this.#commonJsExport(statement.expression, value, found, stars);
      }
    }
    for (const star of stars) {
      for (const [name, node] of this.exports(star)) {
        if (name !== 'default' && !found.has(name)) {
          found.set(name, node);
        }
      }
    }
  }

  /** The names an import statement brings in, so that `export { name }` can pass them on. */
  #importedLocals(source: ts.SourceFile, statement: ts.ImportDeclaration, local: Map<string, ts.Node>): void {
    const specifier = (statement.moduleSpecifier as ts.StringLiteral).text;
    const sibling = this.sibling(source, specifier);
    const clause = statement.importClause;
    if (sibling === undefined || clause === undefined) {
      return;
    }
    const add = (name: ts.Identifier, node: ts.Node | undefined): void => {
      if (node !== undefined) {
        local.set(name.text, node);
      }
    };
    if (clause.name !== undefined) {
      add(clause.name, this.exports(sibling).get('default'));
    }
    const bindings = clause.namedBindings;
    if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
      add(bindings.name, sibling);
    } else {
      for (const element of bindings?.elements ?? []) {
        add(element.name, this.exports(sibling).get((element.propertyName ?? element.name).text));
      }
    }
  }

  /** `export { a }`, `export { a } from`, `export * from` and `export * as ns from`. */
  #exportDeclaration(
    source: ts.SourceFile,
    statement: ts.ExportDeclaration,
    local: Map<string, ts.Node>,
    found: Map<string, ts.Node>,
    stars: ts.SourceFile[],
  ): void {
    const specifier = statement.moduleSpecifier as ts.StringLiteral | undefined;
    const sibling = specifier && this.sibling(source, specifier.text);
    const clause = statement.exportClause;
    if (clause === undefined) {
      // Names from outside the original stay unknown, so importing one is reported.
      if (sibling !== undefined) {
        stars.push(sibling);
      }
      return;
    }
    const outside = specifier !== undefined && sibling === undefined;
    if (ts.isNamespaceExport(clause)) {
      found.set(clause.name.text, sibling ?? statement);
      return;
    }
    for (const element of clause.elements) {
      const original = (element.propertyName ?? element.name).text;
      const table = sibling === undefined ? local : this.exports(sibling);
      const node = outside ? statement : table.get(original);
      if (node !== undefined) {
        found.set(element.name.text, node);
      }
    }
  }

  /** `module.exports = ...`, `module.exports.x = ...` and `exports.x = ...`. */
  #commonJsExport(
    assignment: ts.BinaryExpression,
    value: (expression: ts.Expression) => ts.Node,
    found: Map<string, ts.Node>,
    stars: ts.SourceFile[],
  ): void {
    const { left, right } = assignment;
    const target = left.getText();
    if (target === 'module.exports') {
      if (ts.isObjectLiteralExpression(right)) {
        for (const property of right.properties) {
          if (ts.isShorthandPropertyAssignment(property)) {
            found.set(property.name.text, value(property.name));
          } else if (ts.isPropertyAssignment(property)) {
            found.set(nameText(property.name) ?? property.name.getText(), value(property.initializer));
          } else if (ts.isMethodDeclaration(property)) {
            found.set(nameText(property.name) ?? property.name.getText(), property);
          } else if (ts.isSpreadAssignment(property)) {
            const spread = value(property.expression);
            if (ts.isSourceFile(spread)) {
              stars.push(spread);
            }
          }
        }
        return;
      }
      const whole = value(right);
      if (ts.isSourceFile(whole)) {
        stars.push(whole);
      } else {
        found.set((whole as ts.FunctionDeclaration).name?.getText() ?? 'default', whole);
      }
    } else if (/^(module\.)?exports\.[\w$]+$/.test(target)) {
      found.set((left as ts.PropertyAccessExpression).name.text, value(right));
    }
  }
}
