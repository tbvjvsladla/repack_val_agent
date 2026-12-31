// The parsed files of one original and what their names stand for, across imports and re-exports.
import { realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { functionOf, isAccessOf, isModuleLevel, isReference, isWritten, nameText, propertyName, required, unwrapped } from './syntax.ts';
import { loadedText } from '../../watch.ts';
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

/** The `name` of the function a declaration holds, as running it gives it; undefined when it has none. */
export function runtimeName(declaration: ts.Node): string | undefined {
  const made = functionOf(declaration);
  if (made === undefined) {
    return undefined;
  }
  const own = ts.isArrowFunction(made) ? undefined : made.name;
  return (own ?? (ts.isVariableDeclaration(declaration) ? declaration.name : undefined))?.getText();
}

/** `a = b = value` as the targets it assigns, outermost first, and the value they all take. */
function assigned(expression: ts.Expression): { targets: ts.Expression[]; value: ts.Expression } {
  const targets: ts.Expression[] = [];
  let value = unwrapped(expression);
  while (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    targets.push(value.left);
    value = unwrapped(value.right);
  }
  return { targets, value };
}

/** The name of `exports.x` or `module.exports.x`. */
const ownExport = (expression: ts.Expression): string | undefined =>
  (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) &&
  isAccessOf(expression, expression.expression) &&
  /^(module\.)?exports$/.test(expression.expression.getText())
    ? propertyName(expression)
    : undefined;

/** `exports`, `module.exports` or a member of either, as the text of an expression. */
const isOwnExports = (expression: ts.Expression): boolean => /^(module\.)?exports$/.test(expression.getText());

/** `name(…)` for one of the functions of `Object` with these arguments, else undefined. */
const objectCall = (expression: ts.Node, name: string): readonly ts.Expression[] | undefined =>
  ts.isCallExpression(expression) && expression.expression.getText() === `Object.${name}` ? expression.arguments : undefined;

/** The expression, without the `Object.freeze` around it. */
function thawed(expression: ts.Expression): ts.Expression {
  const [frozen] = objectCall(unwrapped(expression), 'freeze') ?? [];
  return frozen === undefined ? unwrapped(expression) : thawed(frozen);
}

/** The statement `name.member = value` or `Object.assign(name, …)` that fills what a name holds. */
function filling(statement: ts.Statement): { holder: ts.Identifier; member?: string; values: readonly ts.Expression[] } | undefined {
  if (!ts.isExpressionStatement(statement)) {
    return undefined;
  }
  const { expression } = statement;
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const { left, right } = expression;
    const member = propertyName(left);
    const holder = member === undefined ? undefined : (left as ts.PropertyAccessExpression).expression;
    return holder !== undefined && member !== undefined && ts.isIdentifier(holder) ? { holder, member, values: [right] } : undefined;
  }
  const [holder, ...values] = objectCall(expression, 'assign') ?? [];
  return holder !== undefined && ts.isIdentifier(holder) ? { holder, values } : undefined;
}

/** Whether a use of an object's name leaves its members as they are, or hands the object out as an export. */
function keepsMembers(name: ts.Identifier): boolean {
  const parent = name.parent;
  if (isAccessOf(parent, name)) {
    return !isWritten(parent);
  }
  if (ts.isCallExpression(parent)) {
    const [first] = objectCall(parent, 'assign') ?? [];
    // What a function is called with may be changed by it; only the exports take the object as it is.
    return parent.expression === name || objectCall(parent, 'freeze') !== undefined || (first !== undefined && isOwnExports(first));
  }
  if (ts.isBinaryExpression(parent)) {
    const left = parent.left.getText();
    return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === name && /^(module\.)?exports(\.[\w$]+)?$/.test(left);
  }
  return ts.isExportAssignment(parent) || ts.isExportSpecifier(parent);
}

/** The parsed source files of one original, each as the text Node runs (`loadedText`). */
export class Sources {
  readonly #root: string;
  readonly #checker: ts.TypeChecker;
  readonly files = new Map<string, ts.SourceFile>();
  /** The files Node cannot load, with the reason. */
  readonly unloadable: string[] = [];
  /** Per file, what each export name stands for; a source file stands for its whole namespace. */
  readonly #exports = new Map<ts.SourceFile, Map<string, ts.Node>>();
  /** Per file, the members of the object that `export default` gives, which a caller reaches through it. */
  readonly #defaults = new Map<ts.SourceFile, Map<string, ts.Node>>();

  constructor(sourceRoot: string, files: string[]) {
    this.#root = realpathSync(sourceRoot);
    const paths = files.map((file) => join(this.#root, file));
    const options: ts.CompilerOptions = {
      allowJs: true,
      noLib: true,
      noEmit: true,
      types: [],
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
    };
    const host = ts.createCompilerHost(options, true);
    const read = host.readFile.bind(host);
    const unit = new Set(paths);
    host.readFile = (path) => {
      const text = read(path);
      if (text === undefined || !unit.has(path)) {
        return text;
      }
      const loaded = loadedText(path, text);
      if (loaded.problem !== undefined) {
        this.unloadable.push(`${relative(this.#root, path)}: ${loaded.problem}`);
      }
      return loaded.text;
    };
    const program = ts.createProgram({ rootNames: paths, options, host });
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

  /** The exports of a file and what a caller reaches through the object it exports by default. */
  callables(source: ts.SourceFile): Map<string, ts.Node> {
    const exports = this.exports(source);
    return new Map([...(this.#defaults.get(source) ?? []), ...exports]);
  }

  /**
   * The export of a file that a caller asks for by a name, as the worker looks it up: by the name of
   * the export, the default export when its function has that name, or a member of the default object.
   */
  target(source: ts.SourceFile, name: string): ts.Node | undefined {
    const exports = this.exports(source);
    const fallback = exports.get('default');
    const named = fallback !== undefined && runtimeName(fallback) === name ? fallback : undefined;
    return exports.get(name) ?? named ?? this.#defaults.get(source)?.get(name);
  }

  declarationOf(name: ts.Identifier): ts.Declaration | undefined {
    const symbol = ts.isShorthandPropertyAssignment(name.parent)
      ? this.#checker.getShorthandAssignmentValueSymbol(name.parent)
      : this.#checker.getSymbolAtLocation(name);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  }

  /** Whether a declared name stands for what it was declared with for as long as the module lives. */
  isFixed(declaration: ts.Node): boolean {
    const name = (declaration as ts.VariableDeclaration).name;
    if (name === undefined || !ts.isIdentifier(name) || this.#checker.getSymbolAtLocation(name)?.declarations?.length !== 1) {
      return false;
    }
    if ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0) {
      return true;
    }
    // Another file cannot assign the name.
    const written = (node: ts.Node): boolean =>
      (ts.isIdentifier(node) && node.text === name.text && this.declarationOf(node) === declaration && isWritten(node)) ||
      ts.forEachChild(node, (child) => written(child) || undefined) === true;
    return !written(declaration.getSourceFile());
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
    if (from !== undefined) {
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
      // What was put on `exports` before can be read back from it.
      const own = ownExport(expression);
      const before = own === undefined ? undefined : found.get(own);
      if (before !== undefined) {
        return before;
      }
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
        this.#defaultByName(source, statement, local, value);
      } else if (ts.isFunctionDeclaration(statement) && found.get('default') === statement) {
        this.#defaults.set(source, this.#membersOf(statement, value));
      } else if (ts.isExportAssignment(statement)) {
        const given = value(statement.expression);
        found.set('default', given);
        const members = new Map<string, ts.Node>();
        const literal = thawed(statement.expression);
        if (ts.isObjectLiteralExpression(literal)) {
          this.#literalMembers(literal, value, members);
        } else {
          this.#membersOf(given, value).forEach((node, name) => members.set(name, node));
        }
        this.#defaults.set(source, members);
      } else if (ts.isExpressionStatement(statement)) {
        const [first, ...rest] = objectCall(statement.expression, 'assign') ?? [];
        if (first !== undefined && isOwnExports(first)) {
          rest.forEach((given) => this.#wholeExport(given, value, found, stars));
        } else {
          this.#commonJsExport(assigned(statement.expression), value, found, stars);
        }
      } else if (ts.isVariableStatement(statement)) {
        const constant = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
        for (const declaration of statement.declarationList.declarations) {
          if (declaration.initializer !== undefined) {
            // A constant holds what was put on `exports`, so the export is that constant.
            const holder = constant && ts.isIdentifier(declaration.name) ? declaration : undefined;
            this.#commonJsExport(assigned(declaration.initializer), value, found, stars, holder);
          }
        }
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

  /** `export { api as default }`, which gives a caller what `export default api` does. */
  #defaultByName(
    source: ts.SourceFile,
    statement: ts.ExportDeclaration,
    local: Map<string, ts.Node>,
    value: (expression: ts.Expression) => ts.Node,
  ): void {
    const clause = statement.exportClause;
    if (statement.moduleSpecifier !== undefined || clause === undefined || !ts.isNamedExports(clause)) {
      return;
    }
    for (const element of clause.elements) {
      const given = local.get((element.propertyName ?? element.name).text);
      // The names in an object of another file are those of that file.
      if (element.name.text === 'default' && given !== undefined && given.getSourceFile() === source) {
        this.#defaults.set(source, this.#membersOf(given, value));
      }
    }
  }

  /**
   * `module.exports = ...`, `module.exports.x = ...` and `exports.x = ...`, also chained. `holder` is
   * the constant that takes the same value.
   */
  #commonJsExport(
    { targets, value: right }: { targets: ts.Expression[]; value: ts.Expression },
    value: (expression: ts.Expression) => ts.Node,
    found: Map<string, ts.Node>,
    stars: ts.SourceFile[],
    holder?: ts.VariableDeclaration,
  ): void {
    // What a chain puts on `exports` while it also replaces `module.exports` is left behind.
    if (targets.some((target) => target.getText() === 'module.exports')) {
      this.#wholeExport(right, value, found, stars);
      return;
    }
    for (const target of targets) {
      const name = ownExport(target);
      if (name !== undefined) {
        found.set(name, holder ?? value(right));
      }
    }
  }

  #wholeExport(
    right: ts.Expression,
    value: (expression: ts.Expression) => ts.Node,
    found: Map<string, ts.Node>,
    stars: ts.SourceFile[],
  ): void {
    const literal = thawed(right);
    if (ts.isObjectLiteralExpression(literal)) {
      for (const property of literal.properties) {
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
      // A member expression has a `name` too, and it names no export.
      const name = ts.isPropertyAccessExpression(whole) ? undefined : (whole as ts.FunctionDeclaration).name;
      found.set(name?.getText() ?? 'default', whole);
      this.#membersOf(whole, value).forEach((node, member) => found.set(member, node));
    }
  }

  /** The named members that an object literal holds. False when it may hold ones that cannot be named. */
  #literalMembers(literal: ts.ObjectLiteralExpression, value: (expression: ts.Expression) => ts.Node, members: Map<string, ts.Node>): boolean {
    for (const property of literal.properties) {
      const name = property.name === undefined ? undefined : nameText(property.name);
      if (name === undefined) {
        return false;
      }
      if (ts.isShorthandPropertyAssignment(property)) {
        members.set(name, value(property.name));
      } else if (ts.isPropertyAssignment(property)) {
        members.set(name, value(property.initializer));
      } else if (ts.isMethodDeclaration(property)) {
        members.set(name, property);
      }
    }
    return true;
  }

  /**
   * The members of the function or object a name of the file holds: those of its literal and those
   * that top-level statements put on it. None when the object may also be changed in another way,
   * since reading could then follow a function that is not the one that runs.
   */
  #membersOf(declaration: ts.Node, value: (expression: ts.Expression) => ts.Node): Map<string, ts.Node> {
    const none = new Map<string, ts.Node>();
    const variable = ts.isVariableDeclaration(declaration);
    if (!(variable || ts.isFunctionDeclaration(declaration)) || declaration.name === undefined || !ts.isIdentifier(declaration.name)) {
      return none;
    }
    const own = declaration.name;
    const source = declaration.getSourceFile();
    const refersTo = (node: ts.Identifier): boolean => node.text === own.text && this.declarationOf(node) === declaration;
    const members = new Map<string, ts.Node>();
    if (variable) {
      const literal = declaration.initializer && thawed(declaration.initializer);
      if (literal === undefined || !(ts.isObjectLiteralExpression(literal) || functionOf(declaration))) {
        return none;
      }
      if (ts.isObjectLiteralExpression(literal) && !this.#literalMembers(literal, value, members)) {
        return none;
      }
    }
    const filled = new Set<ts.Node>();
    for (const statement of source.statements) {
      const found = filling(statement);
      if (found === undefined || !refersTo(found.holder)) {
        continue;
      }
      filled.add(found.holder);
      const [first] = found.values;
      if (found.member !== undefined && first !== undefined) {
        filled.add((first.parent as ts.BinaryExpression).left);
        members.set(found.member, value(first));
        continue;
      }
      for (const given of found.values) {
        const literal = thawed(given);
        if (!ts.isObjectLiteralExpression(literal) || !this.#literalMembers(literal, value, members)) {
          return none;
        }
      }
    }
    const changed = (node: ts.Node): boolean => {
      // The left side of a filling statement is read above.
      if (filled.has(node)) {
        return false;
      }
      if (ts.isIdentifier(node) && node !== own && isReference(node) && refersTo(node) && !keepsMembers(node)) {
        return true;
      }
      return ts.forEachChild(node, (child) => changed(child) || undefined) === true;
    };
    return changed(source) ? none : members;
  }
}
