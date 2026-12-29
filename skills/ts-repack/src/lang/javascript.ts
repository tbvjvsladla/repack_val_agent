// The recorder of JavaScript originals: what the source says (functions, JSDoc types, constants,
// effects) and what running it shows (references/engine.md sections 2.2, 7 and 8).
import { realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { runSession, type SessionOptions } from '../protocol.ts';
import { missingTypes, type TypeDecl } from '../schema.ts';
import type { AnalyzedFunction, CoverageGap, Effect, Recorder, RunRequest, RunResult } from './types.ts';

type EffectKind = Effect['kind'];
type FunctionNode = ts.FunctionLikeDeclaration;
type Entity = ts.FunctionDeclaration | ts.ClassDeclaration | ts.VariableDeclaration | ts.BindingElement;

/** What a name in the source stands for. */
type Binding =
  | { kind: 'local' }
  | { kind: 'global' }
  | { kind: 'module'; specifier: string }
  | { kind: 'sibling'; source: ts.SourceFile }
  | { kind: 'entity'; declaration: Entity };

/** How much of a module variable a reader can change through what it reads. */
type Shape = 'primitive' | 'flat' | 'deep';

const words = (text: string): ReadonlySet<string> => new Set(text.split(' '));

const MODULE_KINDS = new Map<string, EffectKind>([
  ...[...words('fs fs/promises')].map((name) => [name, 'fs'] as const),
  ...[...words('net http https http2 tls dns dns/promises dgram')].map((name) => [name, 'net'] as const),
  ...[...words('child_process worker_threads cluster')].map((name) => [name, 'process'] as const),
  ['os', 'env'],
  ['process', 'env'],
]);
const PURE_MODULES = words(
  'assert assert/strict buffer crypto events path path/posix punycode querystring string_decoder url util util/types zlib',
);
const PURE_GLOBALS = words(
  'AbortController AbortSignal AggregateError Array ArrayBuffer Atomics BigInt BigInt64Array BigUint64Array Boolean Buffer ' +
    'DataView Date Error EvalError Float32Array Float64Array Infinity Int16Array Int32Array Int8Array Intl Iterator JSON Map Math ' +
    'NaN Number Object Promise Proxy RangeError ReferenceError Reflect RegExp Set String Symbol SyntaxError TextDecoder TextEncoder ' +
    'TypeError URIError URL URLSearchParams Uint16Array Uint32Array Uint8Array Uint8ClampedArray WeakMap WeakRef WeakSet ' +
    '__dirname __filename arguments atob btoa clearInterval clearTimeout console decodeURI decodeURIComponent encodeURI ' +
    'encodeURIComponent isFinite isNaN parseFloat parseInt queueMicrotask setImmediate setInterval setTimeout structuredClone undefined',
);
const NET_GLOBALS = words('EventSource WebSocket XMLHttpRequest fetch');
const PROCESS_PURE = words('arch emitWarning hrtime memoryUsage nextTick platform stderr stdout uptime version versions');
const PROCESS_CONTROL = words('abort chdir exit exitCode kill');
const MUTATORS = words('add clear copyWithin delete fill pop push reverse set setTime shift sort splice unshift');
const READERS = words(
  'at concat endsWith entries every exec filter find findIndex findLast flat flatMap forEach get has hasOwnProperty includes ' +
    'indexOf join keys lastIndexOf localeCompare map match reduce reduceRight slice some startsWith test toFixed toReversed ' +
    'toSorted toString values',
);
/** Calls that neither keep nor change their arguments; the second set hands out their elements. */
const INSPECTS = words(
  'Array.isArray Boolean JSON.stringify Number Object.hasOwn Object.keys String isFinite isNaN parseFloat parseInt',
);
const COPIES = words('Array.from Object.entries Object.values');

const sameKey = (effect: Effect): string =>
  [effect.target, effect.kind, effect.detail, effect.file, effect.line, effect.via].join('\0');

function propertyName(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text;
  }
  return ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
    ? node.argumentExpression.text
    : undefined;
}

const isAccessOf = (parent: ts.Node, child: ts.Node): parent is ts.PropertyAccessExpression | ts.ElementAccessExpression =>
  (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === child;

/** Whether the expression is assigned, updated or deleted, also through destructuring. */
function isWritten(node: ts.Node): boolean {
  const parent = node.parent;
  if (ts.isBinaryExpression(parent)) {
    const operator = parent.operatorToken.kind;
    const assigns = operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment;
    return assigns && parent.left === node;
  }
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
    return parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken;
  }
  if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) {
    return parent.initializer === node;
  }
  if (ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent) || ts.isShorthandPropertyAssignment(parent)) {
    return isWritten(parent);
  }
  if (ts.isPropertyAssignment(parent)) {
    return parent.initializer === node && isWritten(parent.parent);
  }
  return ts.isDeleteExpression(parent);
}

/** Whether the identifier reads or writes a binding, rather than naming a property or a declaration. */
function isReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent)) {
    return parent.expression === node;
  }
  if (ts.isShorthandPropertyAssignment(parent)) {
    return true;
  }
  if (ts.isBindingElement(parent)) {
    return parent.initializer === node;
  }
  if (ts.isExportSpecifier(parent) || ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) {
    return false;
  }
  return (parent as ts.NamedDeclaration).name !== node;
}

const isModuleLevel = (node: ts.Node): boolean =>
  ts.findAncestor(node.parent, (parent) => ts.isFunctionLike(parent) || ts.isSourceFile(parent))?.kind ===
  ts.SyntaxKind.SourceFile;

function requiredSpecifier(node: ts.Expression | undefined): string | undefined {
  let expression = node;
  while (expression !== undefined && ts.isPropertyAccessExpression(expression)) {
    expression = expression.expression;
  }
  if (expression === undefined || !ts.isCallExpression(expression)) {
    return undefined;
  }
  const [argument] = expression.arguments;
  const called = ts.isIdentifier(expression.expression) && expression.expression.text === 'require';
  return called && argument !== undefined && ts.isStringLiteralLike(argument) ? argument.text : undefined;
}

/** The module an import or `require` declaration takes its name from. */
function importedFrom(declaration: ts.Declaration): string | undefined {
  if (ts.isImportSpecifier(declaration) || ts.isImportClause(declaration) || ts.isNamespaceImport(declaration)) {
    const statement = ts.findAncestor(declaration, ts.isImportDeclaration);
    return statement && (statement.moduleSpecifier as ts.StringLiteral).text;
  }
  if (ts.isVariableDeclaration(declaration)) {
    return requiredSpecifier(declaration.initializer);
  }
  if (ts.isBindingElement(declaration)) {
    const variable = ts.findAncestor(declaration, ts.isVariableDeclaration);
    return requiredSpecifier(variable?.initializer);
  }
  return undefined;
}

const functionOf = (declaration: ts.Node): FunctionNode | undefined => {
  if (ts.isFunctionDeclaration(declaration)) {
    return declaration;
  }
  const value = ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
  return value !== undefined &&
    (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isMethodDeclaration(value))
    ? value
    : undefined;
};

function isPrimitive(node: ts.Expression): boolean {
  if (ts.isPrefixUnaryExpression(node)) {
    return isPrimitive(node.operand);
  }
  if (ts.isBinaryExpression(node)) {
    return isPrimitive(node.left) && isPrimitive(node.right);
  }
  return (
    ts.isLiteralExpression(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(node) && (node.text === 'undefined' || node.text === 'Infinity' || node.text === 'NaN'))
  );
}

function shapeOf(node: ts.Expression | undefined): Shape {
  if (node === undefined) {
    return 'deep';
  }
  if (ts.isRegularExpressionLiteral(node)) {
    // `g` and `y` make `test` and `exec` move `lastIndex`.
    return /\/[a-fh-wz]*[gy][a-z]*$/.test(node.text) ? 'deep' : 'flat';
  }
  if (isPrimitive(node)) {
    return 'primitive';
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.every(isPrimitive) ? 'flat' : 'deep';
  }
  if (ts.isObjectLiteralExpression(node)) {
    const plain = (property: ts.ObjectLiteralElementLike): boolean =>
      ts.isMethodDeclaration(property) ||
      (ts.isPropertyAssignment(property) &&
        (isPrimitive(property.initializer) || functionOf(property.initializer) !== undefined));
    return node.properties.every(plain) ? 'flat' : 'deep';
  }
  if (ts.isCallExpression(node) && node.expression.getText() === 'Object.freeze') {
    return shapeOf(node.arguments[0]);
  }
  if (ts.isNewExpression(node) && /^(Set|Map)$/.test(node.expression.getText())) {
    const [items] = node.arguments ?? [];
    return items !== undefined && shapeOf(items) === 'flat' ? 'flat' : 'deep';
  }
  return 'deep';
}

/** The parsed source files of one original. */
class Sources {
  readonly #root: string;
  readonly #checker: ts.TypeChecker;
  readonly files = new Map<string, ts.SourceFile>();
  /** Per file, what each export name stands for. */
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
      },
    });
    this.#checker = program.getTypeChecker();
    files.forEach((file, index) => {
      const source = program.getSourceFile(paths[index] as string);
      if (source === undefined) {
        throw new Error(`cannot read the source file ${file}`);
      }
      const [problem] = program.getSyntacticDiagnostics(source);
      if (problem !== undefined) {
        throw new Error(`${file}: ${ts.flattenDiagnosticMessageText(problem.messageText, '\n')}`);
      }
      this.files.set(file, source);
    });
    for (const source of this.files.values()) {
      this.#exports.set(source, this.#exportsOf(source));
    }
  }

  fileOf(node: ts.Node): string {
    return relative(this.#root, node.getSourceFile().fileName);
  }

  lineOf(node: ts.Node, position = node.getStart()): number {
    return node.getSourceFile().getLineAndCharacterOfPosition(position).line + 1;
  }

  exports(source: ts.SourceFile): Map<string, ts.Node> {
    return this.#exports.get(source) ?? new Map();
  }

  #declarationOf(name: ts.Identifier): ts.Declaration | undefined {
    const symbol = ts.isShorthandPropertyAssignment(name.parent)
      ? this.#checker.getShorthandAssignmentValueSymbol(name.parent)
      : this.#checker.getSymbolAtLocation(name);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  }

  /** The source file of this original that a relative specifier names. */
  #sibling(from: ts.SourceFile, specifier: string): ts.SourceFile | undefined {
    const base = resolve(dirname(from.fileName), specifier);
    const candidates = ['', '.js', '.mjs', '.cjs', '/index.js'].map((suffix) => relative(this.#root, base + suffix));
    return candidates.map((file) => this.files.get(file)).find((source) => source !== undefined);
  }

  binding(name: ts.Identifier): Binding {
    const declaration = this.#declarationOf(name);
    if (declaration === undefined || ts.isSourceFile(declaration)) {
      return { kind: 'global' };
    }
    const specifier = importedFrom(declaration);
    if (specifier !== undefined) {
      const sibling = specifier.startsWith('.') ? this.#sibling(name.getSourceFile(), specifier) : undefined;
      if (sibling === undefined) {
        return { kind: 'module', specifier };
      }
      const imported = ts.isImportSpecifier(declaration)
        ? (declaration.propertyName ?? declaration.name).text
        : ts.isImportClause(declaration)
          ? 'default'
          : name.text;
      const found = this.exports(sibling).get(imported);
      // A namespace import, or a `require` of the whole file: the member decides.
      return found === undefined ? { kind: 'sibling', source: sibling } : { kind: 'entity', declaration: found as Entity };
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

  #exportsOf(source: ts.SourceFile): Map<string, ts.Node> {
    const found = new Map<string, ts.Node>();
    const local = new Map<string, ts.Node>();
    for (const statement of source.statements) {
      const exported = ts.canHaveModifiers(statement)
        ? (ts.getModifiers(statement) ?? []).map((modifier) => modifier.kind)
        : [];
      const isDefault = exported.includes(ts.SyntaxKind.DefaultKeyword);
      const declarations: Entity[] = ts.isVariableStatement(statement)
        ? [...statement.declarationList.declarations]
        : ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
          ? [statement]
          : [];
      for (const declaration of declarations) {
        const name = declaration.name?.getText() ?? 'default';
        local.set(name, declaration);
        if (exported.includes(ts.SyntaxKind.ExportKeyword)) {
          found.set(isDefault && name === 'default' ? 'default' : name, declaration);
        }
      }
    }
    const named = (value: ts.Expression): ts.Node => (ts.isIdentifier(value) ? (local.get(value.text) ?? value) : value);
    for (const statement of source.statements) {
      if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          const declaration = local.get((element.propertyName ?? element.name).text);
          if (declaration !== undefined) {
            found.set(element.name.text, declaration);
          }
        }
      } else if (ts.isExportAssignment(statement)) {
        found.set('default', named(statement.expression));
      } else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)) {
        this.#commonJsExport(statement.expression, named, found);
      }
    }
    return found;
  }

  /** `module.exports = ...`, `module.exports.x = ...` and `exports.x = ...`. */
  #commonJsExport(
    assignment: ts.BinaryExpression,
    named: (value: ts.Expression) => ts.Node,
    found: Map<string, ts.Node>,
  ): void {
    const { left, right } = assignment;
    const target = left.getText();
    if (target === 'module.exports') {
      if (ts.isObjectLiteralExpression(right)) {
        for (const property of right.properties) {
          if (ts.isShorthandPropertyAssignment(property)) {
            found.set(property.name.text, named(property.name));
          } else if (ts.isPropertyAssignment(property)) {
            found.set(property.name.getText(), named(property.initializer));
          } else if (ts.isMethodDeclaration(property)) {
            found.set(property.name.getText(), property);
          }
        }
      } else {
        const value = named(right);
        found.set((value as ts.FunctionDeclaration).name?.getText() ?? 'default', value);
      }
    } else if (/^(module\.)?exports\.[\w$]+$/.test(target)) {
      found.set((left as ts.PropertyAccessExpression).name.text, named(right));
    }
  }
}

/** What one function and everything of the original it reaches refer to. */
class Reach {
  readonly functions = new Set<ts.Node>();
  readonly constants = new Set<string | number>();
  readonly effects: Effect[] = [];
  readonly #sources: Sources;
  readonly #target: string;
  readonly #queue: ts.Node[] = [];
  readonly #seen = new Set<ts.Node>();

  constructor(sources: Sources, target: string, start: FunctionNode) {
    this.#sources = sources;
    this.#target = target;
    this.#follow(start);
    for (let node = this.#queue.pop(); node !== undefined; node = this.#queue.pop()) {
      this.#visit(node);
    }
  }

  #follow(node: ts.Node): void {
    if (!this.#seen.has(node)) {
      this.#seen.add(node);
      this.#queue.push(node);
      if (ts.isFunctionLike(node) || ts.isClassLike(node)) {
        this.functions.add(node);
      }
    }
  }

  #report(node: ts.Node, kind: EffectKind, detail: string): void {
    const file = this.#sources.fileOf(node);
    const line = this.#sources.lineOf(node);
    this.effects.push({ target: this.#target, kind, detail, file, line, via: 'ast' });
  }

  #visit(node: ts.Node): void {
    if (ts.isNumericLiteral(node)) {
      const negated = ts.isPrefixUnaryExpression(node.parent) && node.parent.operator === ts.SyntaxKind.MinusToken;
      this.constants.add(negated ? -Number(node.text) : Number(node.text));
    } else if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      const specifier = ts.isImportDeclaration(node.parent) || requiredSpecifier(node.parent as ts.Expression);
      if (!specifier && node.text !== '') {
        this.constants.add(node.text);
      }
    } else if (ts.isIdentifier(node) && isReference(node)) {
      this.#reference(node);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [specifier] = node.arguments;
      if (specifier !== undefined && ts.isStringLiteralLike(specifier)) {
        this.#module(node, specifier.text, 'import()');
      } else {
        this.#report(node, 'external', 'import() of a computed name');
      }
    }
    ts.forEachChild(node, (child) => this.#visit(child));
  }

  #module(node: ts.Node, specifier: string, used: string): void {
    const name = specifier.replace(/^node:/, '');
    const kind = MODULE_KINDS.get(name);
    if (kind !== undefined) {
      this.#report(node, kind, `${used} from ${specifier}`);
    } else if (!PURE_MODULES.has(name)) {
      // A relative specifier gets here only when it names none of the source files.
      this.#report(node, 'external', `${used} from ${specifier}`);
    }
  }

  #reference(name: ts.Identifier): void {
    const binding = this.#sources.binding(name);
    if (binding.kind === 'module') {
      const use = isAccessOf(name.parent, name) ? name.parent.getText() : name.text;
      this.#module(name, binding.specifier, use);
    } else if (binding.kind === 'global') {
      this.#global(name);
    } else if (binding.kind === 'entity') {
      this.#entity(name, binding.declaration);
    } else if (binding.kind === 'sibling') {
      this.#sibling(name, binding.source);
    }
  }

  /** A use of another source file as a whole: follows the member, or every export when it is not named. */
  #sibling(name: ts.Identifier, source: ts.SourceFile): void {
    const access = name.parent;
    const member = isAccessOf(access, name) ? propertyName(access) : undefined;
    if (isWritten(this.#chain(name))) {
      this.#report(name, 'module-state', `${this.#chain(name).getText()} is changed`);
    }
    const exports = this.#sources.exports(source);
    const found = member === undefined ? undefined : exports.get(member);
    for (const declaration of found === undefined ? exports.values() : [found]) {
      this.#follow(functionOf(declaration) ?? declaration);
    }
  }

  /** The outermost property access that starts at the node. */
  #chain(node: ts.Expression): ts.Expression {
    let expression = node;
    while (isAccessOf(expression.parent, expression) || ts.isParenthesizedExpression(expression.parent)) {
      expression = expression.parent as ts.Expression;
    }
    return expression;
  }

  #global(name: ts.Identifier): void {
    const whole = this.#chain(name);
    if (isWritten(whole)) {
      this.#report(name, 'module-state', `${whole.getText()} is changed`);
      return;
    }
    let text = name.text;
    let node: ts.Expression = name;
    if (text === 'globalThis' || text === 'global') {
      const access = name.parent;
      const member = isAccessOf(access, name) ? propertyName(access) : undefined;
      if (member === undefined) {
        this.#report(name, 'external', text);
        return;
      }
      text = member;
      node = access as ts.Expression;
    }
    if (text === 'process') {
      this.#process(node);
    } else if (text === 'require') {
      const specifier = requiredSpecifier(node.parent as ts.Expression);
      if (specifier === undefined) {
        this.#report(name, 'external', 'require of a computed name');
      } else if (!specifier.startsWith('.')) {
        this.#module(name, specifier, 'require');
      }
    } else if (text === 'module' || text === 'exports') {
      const member = propertyName(whole);
      const found = member === undefined ? undefined : this.#sources.exports(name.getSourceFile()).get(member);
      if (found !== undefined) {
        this.#follow(found);
      }
    } else if (NET_GLOBALS.has(text)) {
      this.#report(name, 'net', text);
    } else if (!PURE_GLOBALS.has(text)) {
      this.#report(name, 'external', text);
    }
  }

  #process(node: ts.Expression): void {
    const access = node.parent;
    const member = isAccessOf(access, node) ? propertyName(access) : undefined;
    const detail = member === undefined ? 'process' : `process.${member}`;
    if (member === undefined) {
      this.#report(node, 'external', detail);
    } else if (PROCESS_CONTROL.has(member)) {
      this.#report(node, 'process', detail);
    } else if (member === 'env' || member === 'argv' || member === 'cwd') {
      this.#report(node, 'env', detail);
    } else if (member !== 'execPath' && !PROCESS_PURE.has(member)) {
      this.#report(node, 'external', detail);
    }
  }

  #entity(name: ts.Identifier, declaration: ts.Node): void {
    const whole = this.#chain(name);
    const state = (detail: string): void => this.#report(name, 'module-state', `${name.text} ${detail}`);
    if (isWritten(whole)) {
      state('is changed');
    }
    if (functionOf(declaration) !== undefined || ts.isClassDeclaration(declaration)) {
      this.#follow(functionOf(declaration) ?? declaration);
      return;
    }
    if (!ts.isVariableDeclaration(declaration) && !ts.isBindingElement(declaration)) {
      // An exported expression of a sibling file.
      this.#follow(declaration);
      return;
    }
    const initializer = declaration.initializer;
    if (initializer !== undefined) {
      this.#follow(initializer);
    }
    const shape = shapeOf(initializer);
    if (shape === 'primitive' || isWritten(whole)) {
      return;
    }
    const call = whole.parent;
    if (ts.isCallExpression(call) && call.expression === whole) {
      const method = propertyName(whole);
      const ownMethod =
        shape === 'flat' &&
        initializer !== undefined &&
        ts.isObjectLiteralExpression(initializer) &&
        initializer.properties.some((property) => property.name?.getText() === method);
      if (ownMethod) {
        return;
      }
      if (method === undefined || MUTATORS.has(method) || !READERS.has(method)) {
        state(`is called through ${whole.getText()}`);
      } else if (shape === 'deep') {
        if (call.arguments.some((argument) => functionOf(argument) !== undefined)) {
          state(`hands its elements to a callback of ${method}`);
        } else {
          this.#escape(call, shape, state);
        }
      }
      return;
    }
    const member = propertyName(whole);
    // A part of a flat value is a primitive, and so are its sizes.
    if (member !== 'length' && member !== 'size' && (shape === 'deep' || whole === name)) {
      this.#escape(whole, shape, state);
    }
  }

  /** Reports a module object that reaches somewhere that could change or keep it. */
  #escape(expression: ts.Expression, shape: Shape, state: (detail: string) => void): void {
    const parent = expression.parent;
    if (ts.isBinaryExpression(parent)) {
      const operator = parent.operatorToken.kind;
      const passes =
        operator === ts.SyntaxKind.QuestionQuestionToken ||
        operator === ts.SyntaxKind.BarBarToken ||
        operator === ts.SyntaxKind.AmpersandAmpersandToken;
      if (passes) {
        this.#escape(parent, shape, state);
      } else if (parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        state('is assigned to another name');
      }
    } else if (
      ts.isParenthesizedExpression(parent) ||
      ts.isAwaitExpression(parent) ||
      (ts.isConditionalExpression(parent) && parent.condition !== expression)
    ) {
      this.#escape(parent, shape, state);
    } else if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
      const callee = parent.expression.getText();
      const safe = INSPECTS.has(callee) || callee.startsWith('Math.') || (shape === 'flat' && COPIES.has(callee));
      if (!safe) {
        state(`is passed to ${callee}`);
      }
    } else if (ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent) || ts.isForOfStatement(parent)) {
      if (shape === 'deep') {
        state('hands out its elements');
      }
    } else if (
      ts.isReturnStatement(parent) ||
      ts.isThrowStatement(parent) ||
      ts.isArrowFunction(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isShorthandPropertyAssignment(parent) ||
      ts.isArrayLiteralExpression(parent)
    ) {
      state('leaves through an alias or a return');
    }
  }
}

/** The declared type a JSDoc type expression stands for, or null when it does not settle one. */
function declOf(node: ts.TypeNode | undefined): TypeDecl | null {
  if (node === undefined) {
    return null;
  }
  switch (node.kind) {
    case ts.SyntaxKind.BooleanKeyword:
      return { kind: 'bool' };
    case ts.SyntaxKind.StringKeyword:
      return { kind: 'string' };
    case ts.SyntaxKind.NumberKeyword:
      return { kind: 'float' };
    case ts.SyntaxKind.BigIntKeyword:
      return { kind: 'bigint' };
    case ts.SyntaxKind.UndefinedKeyword:
    case ts.SyntaxKind.VoidKeyword:
      return { kind: 'undefined' };
    default:
      break;
  }
  if (ts.isParenthesizedTypeNode(node) || ts.isJSDocNonNullableType(node) || ts.isJSDocOptionalType(node)) {
    return declOf(node.type);
  }
  if (ts.isJSDocNullableType(node)) {
    const inner = declOf(node.type);
    return inner && { kind: 'union', anyOf: [inner, { kind: 'null' }] };
  }
  if (ts.isLiteralTypeNode(node)) {
    const literal = node.literal;
    if (literal.kind === ts.SyntaxKind.NullKeyword) {
      return { kind: 'null' };
    }
    if (ts.isStringLiteral(literal)) {
      return { kind: 'literal', value: literal.text };
    }
    if (ts.isNumericLiteral(literal)) {
      return { kind: 'literal', value: Number(literal.text) };
    }
    return { kind: 'bool' };
  }
  if (ts.isArrayTypeNode(node)) {
    const items = declOf(node.elementType);
    return items && { kind: 'list', items };
  }
  if (ts.isTupleTypeNode(node)) {
    const items = node.elements.map(declOf);
    return items.every((item) => item !== null) ? { kind: 'tuple', items } : null;
  }
  if (ts.isUnionTypeNode(node)) {
    const anyOf = node.types.map(declOf);
    return anyOf.every((item) => item !== null) ? { kind: 'union', anyOf } : null;
  }
  if (ts.isTypeLiteralNode(node)) {
    const fields = node.members.map((member) => {
      const type = ts.isPropertySignature(member) ? declOf(member.type) : null;
      const name = member.name?.getText() ?? '';
      return type && { name, type, ...(member.questionToken ? { optional: true } : {}) };
    });
    return fields.every((field) => field !== null) ? { kind: 'record', fields } : null;
  }
  return ts.isTypeReferenceNode(node) || ts.isExpressionWithTypeArguments(node) ? referenceDecl(node) : null;
}

function referenceDecl(node: ts.TypeReferenceNode | ts.ExpressionWithTypeArguments): TypeDecl | null {
  const name = (ts.isTypeReferenceNode(node) ? node.typeName : node.expression).getText().replace(/\.$/, '');
  const [first, second] = (node.typeArguments ?? []).map(declOf);
  const keys = first && ['string', 'int', 'bigint', 'bool', 'literal'].includes(first.kind);
  switch (name) {
    case 'Uint8Array':
      return { kind: 'bytes', mutable: true };
    case 'Array':
    case 'ReadonlyArray':
      return first ? { kind: 'list', items: first } : null;
    case 'Set':
      return first && keys ? { kind: 'set', items: first } : null;
    case 'Map':
      return first && second && keys ? { kind: 'dict', keys: first, values: second, ordered: true } : null;
    case 'Record':
    case 'Object':
      return first?.kind === 'string' && second ? { kind: 'object', values: second } : null;
    default:
      return null;
  }
}

function returnDecl(node: FunctionNode): TypeDecl | null {
  const type = ts.getJSDocReturnType(node);
  const promised = type && ts.isTypeReferenceNode(type) && type.typeName.getText() === 'Promise';
  return declOf(promised ? type.typeArguments?.[0] : type);
}

function usesThis(node: ts.Node): boolean {
  if (node.kind === ts.SyntaxKind.ThisKeyword || (ts.isIdentifier(node) && node.text === 'arguments')) {
    return true;
  }
  const rebinds = ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isClassLike(node);
  return !rebinds && ts.forEachChild(node, (child) => usesThis(child) || undefined) === true;
}

function unsupportedReason(node: FunctionNode, name: string, exported: boolean): string | null {
  if (!exported) {
    return 'not exported, so it cannot be called';
  }
  if (name === 'default') {
    return 'anonymous default export, which has no name for the port';
  }
  if (node.asteriskToken !== undefined) {
    return 'generator';
  }
  if (node.parameters.some((param) => param.dotDotDotToken !== undefined)) {
    return 'rest parameter';
  }
  if (node.parameters.some((param) => !ts.isIdentifier(param.name))) {
    return 'destructured parameter';
  }
  const inside = [...node.parameters, ...(node.body === undefined ? [] : [node.body])];
  return inside.some(usesThis) ? 'uses this or arguments' : null;
}

function describe(sources: Sources, name: string, node: FunctionNode, exported: boolean): AnalyzedFunction {
  return {
    name,
    file: sources.fileOf(node),
    line: sources.lineOf(node),
    params: node.parameters.map((param) => ({
      name: param.name.getText(),
      type: declOf(ts.getJSDocType(param)),
      ...(param.initializer === undefined ? {} : { optional: true as const }),
    })),
    returns: returnDecl(node),
    constants: [...new Reach(sources, name, node).constants],
    unsupported: unsupportedReason(node, name, exported),
  };
}

/** The functions and class methods of one file, exported ones under their export name. */
function functionsOf(sources: Sources, source: ts.SourceFile): AnalyzedFunction[] {
  const found: AnalyzedFunction[] = [];
  const listed = new Set<FunctionNode>();
  for (const [name, declaration] of sources.exports(source)) {
    const node = functionOf(declaration);
    if (node !== undefined) {
      listed.add(node);
      found.push(describe(sources, name, node, true));
    }
  }
  for (const statement of source.statements) {
    const declarations = ts.isVariableStatement(statement) ? statement.declarationList.declarations : [statement];
    for (const declaration of declarations) {
      const node = functionOf(declaration);
      if (node !== undefined && !listed.has(node)) {
        const name = (declaration as ts.FunctionDeclaration).name?.getText() ?? 'default';
        found.push(describe(sources, name, node, false));
      }
      if (ts.isClassDeclaration(declaration)) {
        for (const method of declaration.members.filter(ts.isMethodDeclaration)) {
          const name = `${declaration.name?.getText() ?? 'default'}.${method.name.getText()}`;
          found.push({ ...describe(sources, name, method, false), unsupported: 'class method' });
        }
      }
    }
  }
  return found.sort((left, right) => left.line - right.line);
}

async function analyze(sourceRoot: string, files: string[]): Promise<AnalyzedFunction[]> {
  const sources = new Sources(sourceRoot, files);
  return [...sources.files.values()].flatMap((source) => functionsOf(sources, source));
}

/** A target together with everything its source says about it. */
interface Traced {
  name: string;
  line: number;
  reach: Reach;
}

/** Blocks that no process ran, given to the targets whose functions contain them. */
function gapsOf(sources: Sources, traced: Traced[], sessions: CoverageGap[][]): CoverageGap[] {
  const key = (gap: CoverageGap): string => `${gap.file}:${gap.line}:${gap.what}`;
  const [first, ...others] = sessions.map((gaps) => new Map(gaps.map((gap) => [key(gap), gap])));
  const never = first && [...first].filter(([id]) => others.every((gaps) => gaps.has(id))).map(([, gap]) => gap);
  return traced.flatMap(({ name, reach }) =>
    [...reach.functions].flatMap((node): CoverageGap[] => {
      const file = sources.fileOf(node);
      const from = sources.lineOf(node);
      if (never === undefined) {
        // No process lived to report its coverage.
        return [{ target: name, file, line: from, what: 'line' }];
      }
      const to = sources.lineOf(node, node.getEnd());
      return never
        .filter((gap) => gap.file === file && gap.line >= from && gap.line <= to)
        .map((gap) => ({ ...gap, target: name }));
    }),
  );
}

async function run(request: RunRequest): Promise<RunResult> {
  const { unit, calls, coverage } = request;
  const missing = missingTypes(unit);
  if (missing.length > 0) {
    throw new Error(`types are missing: ${missing.join(', ')}`);
  }
  const root = realpathSync(request.sourceRoot);
  const sources = new Sources(root, unit.source.files);
  const traced = unit.targets.map((target): Traced => {
    const source = sources.files.get(target.file);
    const declaration = source && sources.exports(source).get(target.name);
    const node = declaration && functionOf(declaration);
    if (node === undefined) {
      throw new Error(`${target.file} does not export a function named ${target.name}`);
    }
    return { name: target.name, line: sources.lineOf(node), reach: new Reach(sources, target.name, node) };
  });
  const options: SessionOptions = {
    worker: 'original',
    allowRead: [root],
    cwd: root,
    allowInspector: coverage,
    load: { language: unit.language, root, files: unit.source.files, targets: unit.targets, coverage },
    calls,
    timeoutMs: request.timeoutMs,
    memoryMb: request.memoryMb,
  };
  const session = await runSession(options);
  if (session.loadFailure !== null) {
    throw new Error(`cannot load the original: ${session.loadFailure}`);
  }
  let measured = session.gaps;
  // A call that ends its process takes the coverage of the calls before it along; measure without it.
  const fatal = new Set(
    session.results
      .filter(({ observation }) => observation.timeout || observation.error?.kind === 'crash')
      .map(({ id }) => id),
  );
  if (coverage && fatal.size > 0) {
    measured = (await runSession({ ...options, calls: calls.filter((call) => !fatal.has(call.id)) })).gaps;
  }
  const lines = new Map(traced.map(({ name, line }) => [name, line]));
  const effects = [
    ...traced.flatMap(({ reach }) => reach.effects),
    ...session.effects.map((effect) => ({ ...effect, line: lines.get(effect.target) ?? effect.line })),
  ];
  return {
    results: session.results,
    effects: [...new Map(effects.map((effect) => [sameKey(effect), effect])).values()],
    gaps: coverage ? gapsOf(sources, traced, measured) : [],
  };
}

export const recorder: Recorder = { analyze, run };
