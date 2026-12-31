// The `forbidden-global` rule of references/engine.md section 9.1: how a port may use `process`, the global
// object and the built-ins. Reading is allowed only in the forms listed here.
import { isBuiltin } from 'node:module';
import ts from 'typescript';
import { isAccessOf, isWritten, propertyName, unwrapped } from '../lang/javascript/syntax.ts';

/** What the rule needs to know about the file being checked. */
export interface GlobalContext {
  source: ts.SourceFile;
  checker: ts.TypeChecker;
  /** The port's own files. */
  sources: ReadonlySet<ts.SourceFile>;
  /** An app talks to the outside through `process`; a unit only prints. */
  app: boolean;
  report: (rule: string, position: number, message: string) => void;
}

const words = (text: string): ReadonlySet<string> => new Set(text.split(' '));

const FORBIDDEN_GLOBALS = words('eval Function fetch WebSocket EventSource require');
const GLOBAL_OBJECTS = words('globalThis global');
/** Globals that are primitive values: nothing can be put on them. */
const PRIMITIVE_GLOBALS = words('undefined NaN Infinity');
const UNIT_MEMBERS = words('stdout stderr');
const APP_MEMBERS = words(
  'argv env exit exitCode stdin stdout stderr cwd on once off platform hrtime nextTick uptime memoryUsage',
);
/** These give back `process` itself and call their listener with it as `this`. */
const EMITTER_MEMBERS = words('on once off');
/** Every object leads to code generation or to its prototype through these. */
const REFLECTIVE_MEMBERS = words('constructor __proto__');
/** Functions of `Object` and `Reflect` that change their first argument. */
const MUTATORS = words('assign defineProperties defineProperty deleteProperty set setPrototypeOf');

export const isProcessModule = (specifier: string): boolean => specifier === 'process' || specifier === 'node:process';

const allowedMembers = (context: GlobalContext): ReadonlySet<string> => (context.app ? APP_MEMBERS : UNIT_MEMBERS);

/** The module and the imported name behind an import binding; the module as a whole is `default` or `*`. */
function importOf(declaration: ts.Declaration): { specifier: string; imported: string } | undefined {
  if (!(ts.isImportClause(declaration) || ts.isNamespaceImport(declaration) || ts.isImportSpecifier(declaration))) {
    return undefined;
  }
  const specifier = ts.findAncestor(declaration, ts.isImportDeclaration)?.moduleSpecifier;
  if (specifier === undefined || !ts.isStringLiteral(specifier)) {
    return undefined;
  }
  if (ts.isImportSpecifier(declaration)) {
    return { specifier: specifier.text, imported: (declaration.propertyName ?? declaration.name).text };
  }
  return { specifier: specifier.text, imported: ts.isImportClause(declaration) ? 'default' : '*' };
}

/** Reports imports and re-exports that would hand on `process` in a form the other checks cannot follow. */
export function checkProcessImport(context: GlobalContext, node: ts.ImportDeclaration | ts.ExportDeclaration): void {
  const report = (what: string): void =>
    context.report('forbidden-global', node.getStart(context.source), `${what} of the process module is not allowed`);
  if (ts.isExportDeclaration(node)) {
    if (!node.isTypeOnly) {
      report('a re-export');
    }
    return;
  }
  const clause = node.importClause;
  const bindings = clause?.namedBindings;
  if (clause === undefined || bindings === undefined || clause.phaseModifier === ts.SyntaxKind.TypeKeyword) {
    return;
  }
  if (ts.isNamespaceImport(bindings)) {
    report('a namespace import');
    return;
  }
  for (const element of bindings.elements) {
    const name = (element.propertyName ?? element.name).text;
    if (!element.isTypeOnly && name !== 'default' && !allowedMembers(context).has(name)) {
      report(`importing ${name}`);
    }
  }
}

function isAmbient(declaration: ts.Node): boolean {
  if (declaration.getSourceFile().isDeclarationFile) {
    return true;
  }
  for (let node = declaration; !ts.isSourceFile(node); node = node.parent) {
    if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) {
      return true;
    }
  }
  return false;
}

/** Whether the identifier reads a binding, as opposed to naming a member or a declaration. */
function isValueReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isShorthandPropertyAssignment(parent)) {
    return true;
  }
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isQualifiedName(parent)) {
    return false;
  }
  if (ts.isLabeledStatement(parent) || ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) {
    return false;
  }
  if (ts.isBindingElement(parent) && parent.propertyName === node) {
    return false;
  }
  return !('name' in parent && parent.name === node);
}

function declarationsOf(context: GlobalContext, node: ts.Identifier): ts.Declaration[] {
  const symbol = ts.isShorthandPropertyAssignment(node.parent)
    ? context.checker.getShorthandAssignmentValueSymbol(node.parent)
    : context.checker.getSymbolAtLocation(node);
  return symbol?.declarations ?? [];
}

/** The global the identifier reads, or `undefined` for a binding of the port's own. */
function globalName(context: GlobalContext, node: ts.Identifier): string | undefined {
  const declarations = declarationsOf(context, node);
  for (const declaration of declarations) {
    const from = importOf(declaration);
    if (from !== undefined && isProcessModule(from.specifier)) {
      // A named import is that member of `process`.
      return from.imported === 'default' || from.imported === '*' ? 'process' : `process.${from.imported}`;
    }
  }
  const own = declarations.some((d) => context.sources.has(d.getSourceFile()) && !isAmbient(d));
  return own ? undefined : node.text;
}

/** `stdout` and `stderr` of a unit: only `write`. */
function checkStream(context: GlobalContext, node: ts.Expression, name: string): void {
  const parent = node.parent;
  if (!ts.isTypeOfExpression(parent) && !(isAccessOf(parent, node) && propertyName(parent) === 'write')) {
    context.report('forbidden-global', node.getStart(context.source), `only ${name}.write is allowed`);
  }
}

/** An arrow function, or a `const` that holds one: it cannot reach the emitter through `this`. */
function isArrow(context: GlobalContext, node: ts.Expression): boolean {
  if (ts.isArrowFunction(node)) {
    return true;
  }
  return (
    ts.isIdentifier(node) &&
    declarationsOf(context, node).some(
      (d) =>
        ts.isVariableDeclaration(d) &&
        (ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const) !== 0 &&
        d.initializer !== undefined &&
        ts.isArrowFunction(d.initializer),
    )
  );
}

function checkEmitter(context: GlobalContext, access: ts.Expression, member: string): void {
  const call = access.parent;
  const unused = ts.isCallExpression(call) && call.expression === access && ts.isExpressionStatement(call.parent);
  const listener = unused ? call.arguments[1] : undefined;
  if (!unused || (member !== 'off' && (listener === undefined || !isArrow(context, listener)))) {
    const message = `process.${member} takes an arrow function, and its result may not be used`;
    context.report('forbidden-global', access.getStart(context.source), message);
  }
}

/** Checks how `process` or the global object is used, so that neither can be passed around. */
function checkHolder(context: GlobalContext, node: ts.Expression, name: string): void {
  const parent = node.parent;
  if (ts.isTypeOfExpression(parent)) {
    return;
  }
  const member = isAccessOf(parent, node) ? propertyName(parent) : undefined;
  const at = node.getStart(context.source);
  if (member === undefined) {
    context.report('forbidden-global', at, `${name} may only be used through a named member`);
    return;
  }
  const access = parent as ts.Expression;
  if (name !== 'process') {
    if (FORBIDDEN_GLOBALS.has(member)) {
      context.report('forbidden-global', at, `${name}.${member} is not allowed`);
    } else if (member === 'process' || GLOBAL_OBJECTS.has(member)) {
      checkHolder(context, access, member);
    }
  } else if (!allowedMembers(context).has(member)) {
    context.report('forbidden-global', at, `process.${member} is not allowed`);
  } else if (!context.app) {
    checkStream(context, access, `process.${member}`);
  } else if (EMITTER_MEMBERS.has(member)) {
    checkEmitter(context, access, member);
  }
}

function checkReference(context: GlobalContext, node: ts.Identifier): void {
  if (!isValueReference(node)) {
    return;
  }
  const name = globalName(context, node);
  if (name === undefined) {
    return;
  }
  if (FORBIDDEN_GLOBALS.has(name)) {
    context.report('forbidden-global', node.getStart(context.source), `${name} is not allowed`);
  } else if (name === 'process' || GLOBAL_OBJECTS.has(name)) {
    checkHolder(context, node, name);
  } else if (!context.app && name.startsWith('process.')) {
    checkStream(context, node, name);
  }
}

/** `export { p }` of an imported `process` would pass it to another file as an ordinary name. */
function checkExportedName(context: GlobalContext, node: ts.ExportSpecifier): void {
  const declaration = node.parent.parent;
  if (declaration.moduleSpecifier !== undefined || declaration.isTypeOnly || node.isTypeOnly) {
    return;
  }
  const symbol = context.checker.getExportSpecifierLocalTargetSymbol(node);
  const passed = symbol?.declarations?.some((d) => {
    const from = importOf(d);
    return from !== undefined && isProcessModule(from.specifier);
  });
  if (passed === true) {
    context.report('forbidden-global', node.getStart(context.source), 'process may not be exported');
  }
}

/** The text a property name or an index stands for, also through a constant. */
function keyText(context: GlobalContext, node: ts.Node): string | undefined {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
    return node.text;
  }
  if (!ts.isComputedPropertyName(node)) {
    return undefined;
  }
  return indexText(context, node.expression);
}

function indexText(context: GlobalContext, node: ts.Expression): string | undefined {
  if (ts.isStringLiteralLike(node)) {
    return node.text;
  }
  const type = context.checker.getTypeAtLocation(node);
  return type.isStringLiteral() ? type.value : undefined;
}

/** The member name the node reads: by access, by index, by destructuring or through `Reflect.get`. */
function readMember(context: GlobalContext, node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text;
  }
  if (ts.isElementAccessExpression(node)) {
    return indexText(context, node.argumentExpression);
  }
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
    return keyText(context, node.propertyName ?? node.name);
  }
  const assigned = ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node);
  if (assigned && isWritten(node.parent)) {
    return keyText(context, node.name);
  }
  if (ts.isCallExpression(node) && node.expression.getText() === 'Reflect.get') {
    const [, key] = node.arguments;
    return key && indexText(context, key);
  }
  return undefined;
}

/** Whether the expression is a built-in, a member of one, or a local name for either. */
function isBuiltinObject(context: GlobalContext, node: ts.Expression, seen = new Set<ts.Node>()): boolean {
  const expression = unwrapped(node);
  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
    return isBuiltinObject(context, expression.expression, seen);
  }
  if (ts.isCallExpression(expression)) {
    return /^(?:Object|Reflect)\.getPrototypeOf$/.test(expression.expression.getText());
  }
  if (!ts.isIdentifier(expression)) {
    return false;
  }
  const global = globalName(context, expression);
  if (global !== undefined) {
    return !PRIMITIVE_GLOBALS.has(global);
  }
  return declarationsOf(context, expression).some((declaration) => {
    const from = importOf(declaration);
    if (from !== undefined) {
      return isBuiltin(from.specifier);
    }
    if (!ts.isVariableDeclaration(declaration) || seen.has(declaration)) {
      return false;
    }
    seen.add(declaration);
    const held = [declaration.initializer, ...assignedTo(context, declaration)];
    return held.some((value) => value !== undefined && isBuiltinObject(context, value, seen));
  });
}

/** The operators that put the value on their right into the name on their left. */
const HOLDING = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);

/** The values that are assigned to a variable after its declaration. */
function assignedTo(context: GlobalContext, declaration: ts.VariableDeclaration): ts.Expression[] {
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      HOLDING.has(node.operatorToken.kind) &&
      ts.isIdentifier(node.left) &&
      declarationsOf(context, node.left).includes(declaration)
    ) {
      found.push(node.right);
    }
    ts.forEachChild(node, visit);
  };
  visit(declaration.getSourceFile());
  return found;
}

/** An app sets its exit code and its environment. */
const isAppSetting = (context: GlobalContext, node: ts.Expression): boolean =>
  context.app && /^process\.(?:exitCode$|env\b)/.test(node.getText());

/** Reports assignments to built-ins and the calls that change them. */
function checkBuiltinWrite(context: GlobalContext, node: ts.Node): void {
  const report = (target: ts.Expression): void => {
    const message = `${target.getText()} is a built-in and may not be changed`;
    context.report('forbidden-global', target.getStart(context.source), message);
  };
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    if (isWritten(node) && !isAppSetting(context, node) && isBuiltinObject(context, node.expression)) {
      report(node);
    }
  } else if (ts.isIdentifier(node) && isValueReference(node) && isWritten(node)) {
    if (globalName(context, node) !== undefined) {
      report(node);
    }
  } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const { expression: owner, name } = node.expression;
    const [target] = node.arguments;
    const changes = ts.isIdentifier(owner) && /^(?:Object|Reflect)$/.test(owner.text) && MUTATORS.has(name.text);
    if (changes && target !== undefined && !/^process\.env\b/.test(target.getText())) {
      if (isBuiltinObject(context, target)) {
        report(target);
      }
    }
  }
}

/** Applies the rule to one node outside types. */
export function checkGlobals(context: GlobalContext, node: ts.Node): void {
  const member = readMember(context, node);
  if (member !== undefined && REFLECTIVE_MEMBERS.has(member)) {
    context.report('forbidden-global', node.getStart(context.source), `reading ${member} is not allowed`);
  }
  if (ts.isIdentifier(node)) {
    checkReference(context, node);
  } else if (ts.isExportSpecifier(node)) {
    checkExportedName(context, node);
  }
  checkBuiltinWrite(context, node);
}
