// What a function of the original refers to, and what running or loading it would do outside itself.
import ts from 'typescript';
import type { Comparison, Effect } from '../types.ts';
import { quietStatements } from './quiet.ts';
import { comparableName, readName } from './compared.ts';
import type { Sources } from './sources.ts';
import { isStatic, staticMember, Uses } from './state.ts';
import {
  functionOf,
  isAccessOf,
  isInFunction,
  isReference,
  isWrapper,
  isWritten,
  memberAssignment,
  propertyName,
  required,
  type FunctionNode,
} from './syntax.ts';
import { computedValues } from './computed.ts';
import { declaredValue, held, valueOf } from './values.ts';

type EffectKind = Effect['kind'];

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
/** Members of `RegExp` that hold nothing of earlier matches. */
const REGEXP_MEMBERS = words('escape length name prototype');
const PROCESS_PURE = words('arch emitWarning memoryUsage nextTick platform stderr stdout version versions');
const PROCESS_CONTROL = words('abort chdir exit exitCode kill');
const PROCESS_CLOCK = words('hrtime uptime');
/** What `import.meta` gives that reading leaves as it was. */
const META_MEMBERS = words('url dirname filename main');

/** A refusal or a request from a function that only the load of the files is meant to run. */
export interface Deferred {
  holder: FunctionNode;
  effect?: Effect;
  compare?: Comparison;
}

/** A private static value, which only code written in its class can fill and nothing outside sees. */
const isPrivateStatic = (member: ts.ClassElement): boolean =>
  !ts.isMethodDeclaration(member) && member.name !== undefined && ts.isPrivateIdentifier(member.name) && isStatic(member);

/** Whether a call of the function leaves code behind that runs later without being called again. */
const suspends = (node: FunctionNode): boolean =>
  node.asteriskToken !== undefined || (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Async) !== 0;

/** Whether a class is used as more than what holds members, or makes or tells its instances. */
function handsOn(name: ts.Identifier): boolean {
  const { parent } = name;
  if (isAccessOf(parent, name) || ts.isNewExpression(parent) || ts.isExpressionWithTypeArguments(parent)) {
    return false;
  }
  return !(ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword);
}

/** What one function and everything of the original it reaches refer to. */
export class Reach {
  readonly functions = new Set<ts.Node>();
  /** Everything that was read: the code a call of the target may run. */
  readonly read: ReadonlySet<ts.Node>;
  readonly constants = new Set<string | number>();
  /** The values of the expressions of numbers that were read. */
  readonly computed = new Set<string | number>();
  readonly effects: Effect[] = [];
  /** The module-level declarations the read code names, with a name for each. */
  readonly reads = new Map<ts.Node, string>();
  /** The property names the read code reads. */
  readonly named = new Set<string>();
  /** Set when the read code may read any member of a class. */
  anyMember = false;
  /** The module variables the worker has to see and compare, when the reach may ask for that. */
  readonly compare = new Map<string, Comparison>();
  /** What the run brings back when the function it comes from runs during a call. */
  readonly deferred: Deferred[] = [];
  readonly #comparing: boolean;
  readonly #only: ReadonlySet<ts.Node>;
  readonly #sources: Sources;
  readonly #target: string;
  readonly #queue: ts.Node[] = [];
  readonly #seen = new Set<ts.Node>();
  readonly #added = new Set<ts.Node>();
  readonly #changes: ReadonlySet<ts.Node> | undefined;
  /** The statements of the code that fills module values which fill nothing. */
  readonly #quiet = new Set<ts.Node>();

  /**
   * `comparing` is set for an original, whose run can settle what reading it does not. `only` holds
   * the functions that only the load is meant to run (`onlyAtLoad`). `changes` is given for the
   * code of the load that fills module values, and holds the places that change one.
   */
  constructor(
    sources: Sources,
    target: string,
    starts: ts.Node[],
    comparing = false,
    only: ReadonlySet<ts.Node> = new Set(),
    changes?: ReadonlySet<ts.Node>,
  ) {
    this.#changes = changes;
    this.#comparing = comparing;
    this.#only = only;
    this.#sources = sources;
    this.#target = target;
    this.read = this.#seen;
    for (const start of starts) {
      this.#follow(start);
    }
    this.#drain();
  }

  /** What importing the files does, apart from building their own values. */
  static onLoad(sources: Sources, target: string): Effect[] {
    const reach = new Reach(sources, target, []);
    for (const source of sources.files.values()) {
      reach.#loading(source);
    }
    reach.#drain();
    return reach.effects.flatMap((effect): Effect[] => onImport(effect));
  }

  #drain(): void {
    for (let node = this.#queue.pop(); node !== undefined; node = this.#queue.pop()) {
      this.#visit(node);
    }
  }

  #follow(node: ts.Node): void {
    // A namespace stands for all of its exports.
    if (ts.isSourceFile(node)) {
      return;
    }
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

  /**
   * When the code at a node of an original runs: during a call, only while the files are loaded
   * because no function holds it, or in a function that only the load is meant to run.
   */
  #runs(at: ts.Node): 'call' | 'load' | FunctionNode {
    if (!this.#comparing) {
      return 'call';
    }
    for (let node = at; !ts.isSourceFile(node); node = node.parent) {
      if (ts.isFunctionLike(node) && 'body' in node) {
        const found = node as FunctionNode;
        return this.#only.has(found) && !suspends(found) ? found : 'call';
      }
      const holder = node.parent;
      // The initializer of an instance field runs for every instance.
      const field = ts.isPropertyDeclaration(holder) && holder.initializer === node && !isStatic(holder);
      if (field || (ts.isClassLike(node) && node.members.some(isPrivateStatic))) {
        return 'call';
      }
    }
    return 'load';
  }

  /** A refusal for what a use of a module value does, which code of the load alone does not do to calls. */
  #refuse(at: ts.Node, detail: string): void {
    const runs = this.#runs(at);
    if (runs === 'call') {
      this.#report(at, 'module-state', detail);
    } else if (runs !== 'load') {
      const file = this.#sources.fileOf(at);
      const line = this.#sources.lineOf(at);
      this.deferred.push({ holder: runs, effect: { target: this.#target, kind: 'module-state', detail, file, line, via: 'ast' } });
    }
  }

  #request(at: ts.Node, file: string, name: string): void {
    const runs = this.#runs(at);
    const compare = { target: this.#target, file, name, line: this.#sources.lineOf(at) };
    const key = `${file} ${name}`;
    if (runs === 'call') {
      if (!this.compare.has(key)) {
        this.compare.set(key, compare);
      }
    } else if (runs !== 'load') {
      this.deferred.push({ holder: runs, compare });
    }
  }

  #uses(at: ts.Node, name: string, declaration: ts.Node, ask?: () => void, note = ''): Uses {
    return new Uses(this.#sources, (detail, compare) => {
      if (compare === true && ask !== undefined) {
        ask();
      } else {
        this.#refuse(at, `${name} ${detail}${note}`);
      }
    });
  }

  /**
   * Asks the worker to look through a module value the read code names and to compare it around the
   * calls. A value the worker has no way to read is refused, unless it is a primitive written out.
   */
  judge(at: ts.Node, declaration: ts.Node): void {
    if (!this.#comparing) {
      return;
    }
    const file = this.#sources.fileOf(declaration);
    const name = readName(this.#sources, declaration);
    if (name === undefined) {
      // A function expression put on a declared function is read with it.
      const put = memberAssignment(declaration);
      const holder = put && this.#sources.declarationOf(put.holder);
      if (holder !== undefined && readName(this.#sources, holder) !== undefined) {
        this.judge(at, holder);
        return;
      }
      const value = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
      if (value === undefined || !isPrimitiveLiteral(value)) {
        this.#refuse(at, `${at.getText()} cannot be read from outside its block`);
      }
      return;
    }
    this.#request(at, file, name);
  }

  /**
   * How to leave to the comparison a use that reading cannot settle: only for a variable, so that no
   * other declaration is judged less strictly than by reading it.
   */
  #asking(at: ts.Node, declaration: ts.Node): (() => void) | undefined {
    const name = this.#comparing ? comparableName(declaration) : undefined;
    if (name === undefined) {
      return undefined;
    }
    const file = this.#sources.fileOf(declaration);
    return () => this.#request(at, file, name);
  }

  /** The statements that run on import; a function body runs only when something calls it. */
  #loading(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined)) {
      const specifier = (node.moduleSpecifier as ts.StringLiteral).text;
      const name = specifier.replace(/^node:/, '');
      if (!this.#sources.sibling(node.getSourceFile(), specifier) && !MODULE_KINDS.has(name) && !PURE_MODULES.has(name)) {
        this.#report(node, 'external', `import from ${specifier}`);
      }
      return;
    }
    if (ts.isFunctionLike(node)) {
      let outer: ts.Node = node;
      while (ts.isParenthesizedExpression(outer.parent)) {
        outer = outer.parent;
      }
      if (!(ts.isCallExpression(outer.parent) && outer.parent.expression === outer)) {
        return;
      }
    }
    if (ts.isIdentifier(node) && isReference(node)) {
      const binding = this.#sources.binding(node);
      const called = ts.isCallExpression(node.parent) || ts.isNewExpression(node.parent);
      if (binding.kind === 'global') {
        this.#global(node);
      } else if (binding.kind === 'entity' && called) {
        this.#follow(functionOf(binding.declaration) ?? binding.declaration);
      } else if (binding.kind === 'module') {
        this.#reference(node);
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      this.#dynamicImport(node);
    }
    ts.forEachChild(node, (child) => this.#loading(child));
  }

  readonly #computedValue = computedValues((name) => this.#fixedValue(name));

  #visit(node: ts.Node): void {
    if (this.#quiet.has(node)) {
      return;
    }
    if (this.#changes !== undefined && (ts.isFunctionLike(node) || ts.isSourceFile(node.parent))) {
      quietStatements(this.#sources, node, this.#changes).forEach((statement) => this.#quiet.add(statement));
    }
    const folded = powerOrShift(node);
    if (folded !== undefined) {
      this.constants.add(folded);
    }
    const computed = this.#computedValue(node);
    if (computed !== undefined) {
      this.computed.add(computed);
    }
    if (ts.isRegularExpressionLiteral(node)) {
      // The characters a pattern names are characters inputs should hold.
      this.constants.add(patternText(node.text));
    } else if (ts.isNumericLiteral(node)) {
      this.constants.add(isNegated(node) ? -Number(node.text) : Number(node.text));
    } else if (ts.isBigIntLiteral(node)) {
      const value = BigInt(node.text.slice(0, -1).replaceAll('_', ''));
      this.constants.add(String(isNegated(node) ? -value : value));
    } else if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      const specifier = ts.isImportDeclaration(node.parent) || required(node.parent as ts.Expression) !== undefined;
      if (!specifier && node.text !== '') {
        this.constants.add(node.text);
      }
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      this.#member(node);
    } else if (ts.isIdentifier(node) && isReference(node)) {
      this.#reference(node);
    } else if (node.kind === ts.SyntaxKind.ThisKeyword) {
      this.#this(node as ts.ThisExpression);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      this.#dynamicImport(node);
    } else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      this.#importMeta(node);
    }
    ts.forEachChild(node, (child) => this.#visit(child));
  }

  #member(access: ts.PropertyAccessExpression | ts.ElementAccessExpression): void {
    const name = propertyName(access);
    if (name !== undefined) {
      this.named.add(name);
    } else {
      const { expression } = access as ts.ElementAccessExpression;
      this.anyMember ||= expression.kind === ts.SyntaxKind.ThisKeyword || this.#namesClass(expression);
    }
    if (ts.isPropertyAccessExpression(access) && ts.isPrivateIdentifier(access.name)) {
      this.#privateStatic(access, access.name.text);
    }
  }

  #namesClass(expression: ts.Expression): boolean {
    if (!ts.isIdentifier(expression)) {
      return false;
    }
    const binding = this.#sources.binding(expression);
    return binding.kind === 'entity' && ts.isClassDeclaration(binding.declaration);
  }

  /** The value of a variable that keeps what it was declared with, for the name that reads it. */
  #fixedValue(name: ts.Identifier): ts.Expression | undefined {
    const binding = this.#sources.binding(name);
    let declaration: ts.Node | undefined;
    if (binding.kind === 'entity') {
      declaration = binding.declaration;
    } else if (binding.kind === 'local') {
      declaration = this.#sources.declarationOf(name);
    }
    return declaration !== undefined && ts.isVariableDeclaration(declaration) && this.#sources.isFixed(declaration)
      ? declaration.initializer
      : undefined;
  }

  /**
   * A private static name stands for one declaration, whoever receives it, and no one can read it
   * from outside: it may not change, and reading the source has to say all that it holds.
   */
  #privateStatic(access: ts.PropertyAccessExpression, name: string): void {
    let owner: ts.Node | undefined = access.parent;
    let member: ts.ClassElement | undefined;
    while (owner !== undefined && member === undefined) {
      member = ts.isClassLike(owner) ? owner.members.find((found) => found.name?.getText() === name) : undefined;
      owner = owner.parent;
    }
    if (member === undefined || !isStatic(member) || ts.isMethodDeclaration(member)) {
      return;
    }
    const holder = member.parent;
    const report = (detail: string): void => {
      this.#report(access, 'module-state', `${name} ${detail}`);
    };
    if (isWritten(access)) {
      report('is changed');
    } else if (!ts.isPropertyDeclaration(member)) {
      report('is a private accessor, whose state cannot be seen');
    } else if (member.initializer !== undefined) {
      const value = valueOf(this.#sources, member.initializer);
      if (value.depth === Infinity || value.kind === 'opaque') {
        report('holds a value that cannot be read and that the source does not show in full');
      } else {
        new Uses(this.#sources, report).use(access, value);
      }
    }
  }

  /** `import.meta` lasts as long as its module and takes any property, so only its own are read. */
  #importMeta(node: ts.MetaProperty): void {
    const access = node.parent;
    const member = isAccessOf(access, node) ? propertyName(access) : undefined;
    const call = access.parent;
    // `resolve` is a function, which keeps what is put on it: only calling it reads it.
    const resolved = member === 'resolve' && ts.isCallExpression(call) && call.expression === access;
    if (!resolved && !(member !== undefined && META_MEMBERS.has(member) && !isWritten(access as ts.Expression))) {
      this.#report(node, 'module-state', 'import.meta is used beyond reading its url, dirname, filename, main or resolve');
    }
  }

  #dynamicImport(node: ts.CallExpression): void {
    const [specifier] = node.arguments;
    if (specifier !== undefined && ts.isStringLiteralLike(specifier)) {
      this.#module(node, specifier.text, 'import()');
    } else {
      this.#report(node, 'external', 'import() of a computed name');
    }
  }

  #module(node: ts.Node, specifier: string, used: string, named = false): void {
    const name = specifier.replace(/^node:/, '');
    const kind = MODULE_KINDS.get(name);
    if (kind !== undefined) {
      this.#report(node, kind, `${used} from ${specifier}`);
    } else if (!PURE_MODULES.has(name)) {
      // A relative specifier gets here when it names none of the source files, or a name that reading
      // the file it names does not find.
      const unfound = named && this.#sources.sibling(node.getSourceFile(), specifier) !== undefined;
      const which = unfound ? ', a file of the unit where reading finds no export of that name' : '';
      this.#report(node, 'external', `${used} from ${specifier}${which}`);
    }
  }

  #reference(name: ts.Identifier): void {
    const binding = this.#sources.binding(name);
    if (binding.kind === 'module') {
      const use = isAccessOf(name.parent, name) ? name.parent.getText() : name.text;
      this.#module(name, binding.specifier, use, true);
    } else if (binding.kind === 'global') {
      this.#global(name);
    } else if (binding.kind === 'entity') {
      this.anyMember ||= ts.isClassDeclaration(binding.declaration) && handsOn(name);
      this.#entity(name, binding.declaration, name.text);
    } else if (binding.kind === 'sibling') {
      // A `require` declaration names the namespace; its uses are judged one by one.
      if (!ts.isVariableDeclaration(name.parent)) {
        this.#namespace(name, binding.source, name.text);
      }
    }
  }

  /** A use of another source file as a whole: follows the member, or every export when it is not named. */
  #namespace(expression: ts.Expression, source: ts.SourceFile, label: string): void {
    const access = expression.parent;
    const exports = this.#sources.exports(source);
    if (isWritten(expression) || (isAccessOf(access, expression) && isWritten(access))) {
      this.#report(expression, 'module-state', `${label} is changed`);
    }
    if (isAccessOf(access, expression)) {
      const member = propertyName(access);
      const found = member === undefined ? undefined : exports.get(member);
      if (found === undefined) {
        this.#report(expression, 'external', `${access.getText()}, which the file does not export`);
      } else if (ts.isSourceFile(found)) {
        this.#namespace(access, found, access.getText());
      } else if (ts.isExportDeclaration(found)) {
        this.#module(access, (found.moduleSpecifier as ts.StringLiteral).text, access.getText());
      } else {
        this.#entity(access, found, access.getText());
      }
      return;
    }
    for (const declaration of exports.values()) {
      this.#follow(functionOf(declaration) ?? declaration);
      if (!ts.isSourceFile(declaration) && !ts.isExportDeclaration(declaration)) {
        this.judge(expression, declaration);
      }
      const value = ts.isSourceFile(declaration) ? undefined : declaredValue(this.#sources, declaration);
      // A built-in function leads to no state of the file that hands it on.
      if (value !== undefined && value.depth > 0 && value.kind !== 'builtin' && isInFunction(expression)) {
        this.#report(expression, 'module-state', `${label} hands out the whole module`);
      }
    }
  }

  #global(name: ts.Identifier): void {
    let whole: ts.Expression = name;
    while (isAccessOf(whole.parent, whole) || isWrapper(whole.parent)) {
      whole = whole.parent as ts.Expression;
    }
    if (isWritten(whole) && !/^(module\.exports|exports\.)/.test(whole.getText())) {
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
      this.#require(node);
    } else if (text === 'module' || text === 'exports') {
      this.#commonJs(node, text);
    } else if (text === 'RegExp') {
      this.#regExp(node);
    } else if (text === 'Date') {
      this.#date(node);
    } else if (text === 'performance') {
      const member = isAccessOf(node.parent, node) ? propertyName(node.parent) : undefined;
      this.#report(name, 'external', member === 'now' || member === 'timeOrigin' ? 'clock' : text);
    } else if (NET_GLOBALS.has(text)) {
      this.#report(name, 'net', text);
    } else if (!PURE_GLOBALS.has(text)) {
      this.#report(name, 'external', text);
    }
  }

  /** The constructor holds what the last match of any pattern left, such as `RegExp.lastMatch`. */
  #regExp(node: ts.Expression): void {
    const parent = node.parent;
    const made = (ts.isNewExpression(parent) || ts.isCallExpression(parent)) && parent.expression === node;
    const compared =
      ts.isBinaryExpression(parent) &&
      (parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword ||
        parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken);
    const member = isAccessOf(parent, node) ? propertyName(parent) : undefined;
    if (!made && !compared && !(member !== undefined && REGEXP_MEMBERS.has(member))) {
      this.#report(node, 'module-state', 'RegExp is used where what earlier matches left in it can be read');
    }
  }

  /** `Date.now()`, `Date()` and `new Date()` without arguments read the clock. */
  #date(node: ts.Expression): void {
    const parent = node.parent;
    const now = isAccessOf(parent, node) && propertyName(parent) === 'now';
    const current =
      (ts.isNewExpression(parent) && parent.expression === node && (parent.arguments?.length ?? 0) === 0) ||
      (ts.isCallExpression(parent) && parent.expression === node);
    if (now || current) {
      this.#report(node, 'external', 'clock');
    }
  }

  #require(node: ts.Expression): void {
    const call = node.parent;
    const found = ts.isCallExpression(call) ? required(call) : undefined;
    if (found === undefined) {
      this.#report(node, 'external', 'require of a computed name');
      return;
    }
    const sibling = this.#sources.sibling(node.getSourceFile(), found.specifier);
    if (sibling === undefined) {
      this.#module(node, found.specifier, 'require');
    } else if (!ts.isVariableDeclaration(call.parent) && !isWholeExport(call.parent)) {
      // A declared name is followed where it is used.
      this.#namespace(call as ts.CallExpression, sibling, call.getText());
    }
  }

  /** `module.exports.x` and `exports.x` read inside the file. */
  #commonJs(node: ts.Expression, text: string): void {
    let access = node.parent;
    let expression: ts.Expression = node;
    if (text === 'module' && isAccessOf(access, node) && propertyName(access) === 'exports') {
      expression = access;
      access = access.parent;
    }
    const member = isAccessOf(access, expression) ? propertyName(access) : undefined;
    const found = member === undefined ? undefined : this.#sources.exports(node.getSourceFile()).get(member);
    if (isAccessOf(access, expression) && found !== undefined && !isWritten(access)) {
      this.#entity(access, found, access.getText());
    } else if (isInFunction(node)) {
      this.#report(node, 'module-state', `${text} is used as a value`);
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
    } else if (PROCESS_CLOCK.has(member)) {
      this.#report(node, 'external', 'clock');
    } else if (member === 'env' || member === 'argv' || member === 'cwd') {
      this.#report(node, 'env', detail);
    } else if (member !== 'execPath' && !PROCESS_PURE.has(member)) {
      this.#report(node, 'external', detail);
    }
  }

  /**
   * What top-level statements put on a declared name, as in `Name.prototype.method = function () {}`.
   * Only a value written out there is followed: one made inside a block may close over its state.
   */
  #additions(declaration: ts.Node): void {
    const name = (declaration as ts.VariableDeclaration).name;
    if (name === undefined || !ts.isIdentifier(name) || this.#added.has(declaration)) {
      return;
    }
    this.#added.add(declaration);
    const onName = (target: ts.Expression): boolean => {
      let at = target;
      while (ts.isPropertyAccessExpression(at) || ts.isElementAccessExpression(at)) {
        at = at.expression;
      }
      return ts.isIdentifier(at) && this.#sources.declarationOf(at) === declaration;
    };
    const add = (value: ts.Expression): void => {
      if (ts.isIdentifier(value)) {
        this.#reference(value);
      } else if (ts.isFunctionExpression(value) || ts.isArrowFunction(value) || ts.isClassExpression(value)) {
        this.#follow(value);
      } else if (ts.isObjectLiteralExpression(value)) {
        this.#follow(value);
      }
    };
    for (const statement of declaration.getSourceFile().statements) {
      const expression = ts.isExpressionStatement(statement) ? statement.expression : undefined;
      if (expression === undefined) {
        continue;
      }
      if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        if (!ts.isIdentifier(expression.left) && onName(expression.left)) {
          add(expression.right);
        }
      } else if (ts.isCallExpression(expression) && expression.expression.getText() === 'Object.assign') {
        const [first, ...rest] = expression.arguments;
        if (first !== undefined && onName(first)) {
          rest.forEach(add);
        }
      }
    }
  }

  /** A use of a module-level declaration, by its name or as a member of a namespace. */
  #entity(expression: ts.Expression, declaration: ts.Node, label: string): void {
    this.reads.set(declaration, label);
    this.#additions(declaration);
    const callable = functionOf(declaration);
    if (callable !== undefined || ts.isClassDeclaration(declaration)) {
      this.#follow(callable ?? declaration);
      this.judge(expression, declaration);
      this.#declared(expression, declaration, label);
      return;
    }
    if (ts.isVariableDeclaration(declaration)) {
      if (declaration.initializer !== undefined) {
        this.#follow(declaration.initializer);
      }
    } else if (!ts.isBindingElement(declaration)) {
      // An exported expression of a sibling file.
      this.#follow(declaration);
    }
    const ask = this.#asking(expression, declaration);
    this.judge(expression, declaration);
    const note = wrapsRequire(declaration)
      ? ' (it is made from a require, as compiled output is; a package that ships its sources as modules can be ported from those)'
      : '';
    this.#uses(expression, label, declaration, ask, note).use(expression, declaredValue(this.#sources, declaration), declaration);
  }

  /** A function or a class, whose properties and static fields are module state. */
  #declared(expression: ts.Expression, declaration: ts.Node, label: string): void {
    let whole = expression;
    while (isWrapper(whole.parent)) {
      whole = whole.parent as ts.Expression;
    }
    const parent = whole.parent;
    const state = (detail: string): void => {
      this.#refuse(expression, `${label} ${detail}`);
    };
    if (isWritten(whole)) {
      state('is changed');
    } else if (isAccessOf(parent, whole)) {
      const member = propertyName(parent);
      const call = parent.parent;
      const invoked = ts.isCallExpression(call) && call.expression === parent;
      const value = staticMember(this.#sources, declaration, member);
      if (invoked && (value.depth === 0 || member === 'call' || member === 'apply' || member === 'bind')) {
        return;
      }
      if (invoked) {
        state(`is called through ${parent.getText()}`);
      } else {
        this.#uses(expression, label, declaration).use(parent, value);
      }
    } else if (!(ts.isCallExpression(parent) || ts.isNewExpression(parent)) || parent.expression !== whole) {
      const compared = ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword;
      if (!compared && isInFunction(expression) && this.#keepsState(declaration)) {
        state('leaves with its static state');
      }
    }
  }

  #keepsState(declaration: ts.Node): boolean {
    if (ts.isClassDeclaration(declaration)) {
      return declaration.members.some(
        (member) =>
          ts.isPropertyDeclaration(member) && isStatic(member) && valueOf(this.#sources, member.initializer).depth > 0,
      );
    }
    const name = (declaration as ts.FunctionDeclaration).name?.getText();
    const source = declaration.getSourceFile();
    return (
      name !== undefined &&
      source.statements.some(
        (statement) => ts.isExpressionStatement(statement) && statement.expression.getText().startsWith(`${name}.`),
      )
    );
  }

  /** `this` in a static method or in a method of a module-level object is that module value. */
  #this(node: ts.ThisExpression): void {
    const owner = ts.findAncestor(
      node.parent,
      (parent) => (ts.isFunctionLike(parent) && !ts.isArrowFunction(parent)) || ts.isPropertyDeclaration(parent),
    );
    if (owner === undefined || ts.isConstructorDeclaration(owner) || ts.isPropertyDeclaration(owner)) {
      return;
    }
    if (ts.isClassLike(owner.parent)) {
      if (isStatic(owner as ts.ClassElement) && ts.isClassDeclaration(owner.parent)) {
        this.#declared(node, owner.parent, 'this');
      }
      return;
    }
    const literal = ts.isPropertyAssignment(owner.parent) ? owner.parent.parent : owner.parent;
    if (ts.isObjectLiteralExpression(literal) && !isInFunction(literal)) {
      const value = valueOf(this.#sources, literal);
      const holder = ts.findAncestor(literal, ts.isVariableDeclaration) ?? literal;
      this.#uses(node, 'this', holder).use(node, held(value.depth), literal);
    }
  }
}

const PROCESS_WRITE = /^(?:(?:globalThis|global)\.)?process\.(env|exitCode)\b.* is changed$/;

/**
 * What of an effect found while loading counts for every target (engine.md 8). Loading happens for
 * whoever uses the module and takes no generated input, so a call it cannot identify does not
 * count: only imports of unknown code, the file system, the network, processes and writes of the
 * environment do. A value a target reads is judged where it is used.
 */
function onImport(effect: Effect): Effect[] {
  // An import of code that is not among the files runs that code, so it stays.
  const imported = effect.kind === 'external' && effect.detail.startsWith('import from ');
  if (imported || effect.kind === 'fs' || effect.kind === 'net' || effect.kind === 'process') {
    return [effect];
  }
  const written = effect.kind === 'module-state' ? PROCESS_WRITE.exec(effect.detail)?.[1] : undefined;
  return written === undefined ? [] : [{ ...effect, kind: written === 'env' ? 'env' : 'process' }];
}

/** `module.exports = require(...)` passes a file on and uses nothing of it. */
const isWholeExport = (node: ts.Node): boolean =>
  ts.isBinaryExpression(node) && /^(module\.exports|exports\.)/.test(node.left.getText());

const isPrimitiveLiteral = (node: ts.Expression): boolean =>
  ts.isLiteralExpression(node)
    ? !ts.isRegularExpressionLiteral(node)
    : node.kind === ts.SyntaxKind.NullKeyword ||
      node.kind === ts.SyntaxKind.TrueKeyword ||
      node.kind === ts.SyntaxKind.FalseKeyword ||
      (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand));

/** `var d = helper(require('x'))`, the form compilers give an import. */
function wrapsRequire(declaration: ts.Node): boolean {
  const value = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  return value !== undefined && ts.isCallExpression(value) && value.arguments.some((argument) => required(argument) !== undefined);
}

const isNegated = (node: ts.Node): boolean =>
  ts.isPrefixUnaryExpression(node.parent) && node.parent.operator === ts.SyntaxKind.MinusToken;

/** The value of an expression of number literals, or undefined for any other. */
function constantNumber(node: ts.Node): number | undefined {
  if (ts.isNumericLiteral(node)) {
    return Number(node.text);
  }
  if (ts.isParenthesizedExpression(node)) {
    return constantNumber(node.expression);
  }
  if (!ts.isBinaryExpression(node)) {
    return undefined;
  }
  const left = constantNumber(node.left);
  const right = constantNumber(node.right);
  const operator = OPERATORS.get(node.operatorToken.kind);
  return left === undefined || right === undefined ? undefined : operator?.(left, right);
}

const OPERATORS = new Map<ts.SyntaxKind, (left: number, right: number) => number>([
  [ts.SyntaxKind.PlusToken, (left, right) => left + right],
  [ts.SyntaxKind.MinusToken, (left, right) => left - right],
  [ts.SyntaxKind.AsteriskToken, (left, right) => left * right],
  [ts.SyntaxKind.AsteriskAsteriskToken, (left, right) => left ** right],
  // Not the 32-bit shift of the language: the size the source means.
  [ts.SyntaxKind.LessThanLessThanToken, (left, right) => left * 2 ** right],
]);

/** The number that `a ** b`, `a << b` or `Math.pow(a, b)` writes. */
function powerOrShift(node: ts.Node): number | undefined {
  let value: number | undefined;
  if (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.AsteriskAsteriskToken ||
      node.operatorToken.kind === ts.SyntaxKind.LessThanLessThanToken)
  ) {
    value = constantNumber(node);
  } else if (ts.isCallExpression(node) && node.expression.getText() === 'Math.pow') {
    const [base, exponent] = node.arguments.map(constantNumber);
    value = base === undefined || exponent === undefined ? undefined : base ** exponent;
  }
  return value !== undefined && Number.isSafeInteger(value) ? value : undefined;
}

/** The source of a regular expression with its `\x` and `\u` escapes read. */
function patternText(literal: string): string {
  const body = literal.slice(1, literal.lastIndexOf('/'));
  return body.replace(/\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})/g, (_, ...hex) => {
    const code = Number.parseInt((hex.slice(0, 3) as (string | undefined)[]).find((part) => part !== undefined) as string, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

/** The functions a module export gives a caller. */
export function calledThrough(declaration: ts.Node): FunctionNode[] | undefined {
  const single = functionOf(declaration);
  if (single !== undefined) {
    return [single];
  }
  const value = ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
  if (value !== undefined && ts.isObjectLiteralExpression(value)) {
    return value.properties.flatMap((property) => {
      const found = functionOf(ts.isPropertyAssignment(property) ? property.initializer : property);
      return found === undefined ? [] : [found];
    });
  }
  if (ts.isClassDeclaration(declaration)) {
    return declaration.members.filter(ts.isMethodDeclaration);
  }
  return undefined;
}
