// Where the module values of an original go, and what is done to them there (references/engine.md
// section 10). This is not the purity judgement of a target (section 8.1), which asks whether a target
// only reads a value: here the question is whether the object of a module changes, so a value is
// followed to every name, part, parameter and returned value that receives it.
import ts from 'typescript';
import { Reaching } from './reaching.ts';
import type { Sources } from './sources.ts';
import { isStatic } from './state.ts';
import {
  functionOf,
  isAssignment,
  isReference,
  isWrapper,
  nameText,
  propertyName,
  type FunctionNode,
  unwrapped,
} from './syntax.ts';
import { declaredValue, held, isDereferenced, namesCount, valueOf, writtenMember, type Held } from './values.ts';

const words = (text: string): ReadonlySet<string> => new Set(text.split(' '));

const MUTATORS = words('add clear copyWithin delete fill pop push reverse set setTime shift sort splice unshift');
/** Methods of the built-in containers, strings, numbers, regular expressions and dates that change nothing. */
const READERS = words(
  'at charAt charCodeAt codePointAt concat endsWith entries every exec filter find findIndex findLast findLastIndex flat ' +
    'flatMap forEach get getDate getDay getFullYear getHours getMilliseconds getMinutes getMonth getSeconds getTime ' +
    'getUTCDate getUTCDay getUTCFullYear getUTCHours getUTCMonth has hasOwnProperty includes indexOf join keys lastIndexOf ' +
    'localeCompare map match matchAll padEnd padStart reduce reduceRight repeat replace replaceAll search slice some split ' +
    'startsWith substring test toFixed toISOString toLocaleString toLowerCase toReversed toSorted toString toUpperCase trim ' +
    'valueOf values',
);
/** Methods that call their argument with the elements of their object. */
const ITERATORS = words('every filter find findIndex findLast findLastIndex flatMap forEach map some reduce reduceRight sort toSorted');
/** Methods that put their argument into their object. */
const ADDS = words('add push set splice unshift fill');
/** Methods that only compare their argument with what their object holds, or give a primitive. */
const COMPARES = words('endsWith has includes indexOf join lastIndexOf localeCompare startsWith test exec');
const PATTERN_USERS = words('match matchAll replace replaceAll search split');
/** Functions outside the original that change none of their arguments and give back nothing of them. */
const READS = words(
  'Array.isArray Boolean JSON.stringify Number Number.isFinite Number.isInteger Number.isNaN Number.isSafeInteger ' +
    'Number.parseFloat Number.parseInt Object.hasOwn Object.is Object.isFrozen Object.keys Object.getOwnPropertyNames ' +
    'Object.prototype.hasOwnProperty.call String isFinite isNaN parseFloat parseInt structuredClone ' +
    'util.inspect util.format util.isDeepStrictEqual assert.strictEqual assert.deepStrictEqual',
);
const READING_PATHS = /^(?:Math|console)\.\w+$/;
/** Functions outside the original that write their first argument, and keep the others in it. */
const WRITES_FIRST = words(
  'Object.defineProperty Object.defineProperties Object.setPrototypeOf Reflect.set Reflect.deleteProperty ' +
    'Reflect.defineProperty Reflect.setPrototypeOf Atomics.add Atomics.and Atomics.compareExchange Atomics.exchange ' +
    'Atomics.or Atomics.store Atomics.sub Atomics.xor crypto.getRandomValues crypto.randomFillSync getRandomValues ' +
    'randomFillSync',
);
/** Functions that set what their first argument holds under a name, or under the names of the others. */
const SETS_MEMBER = words(
  'Object.assign Object.defineProperties Object.defineProperty Object.setPrototypeOf Reflect.defineProperty ' +
    'Reflect.deleteProperty Reflect.set Reflect.setPrototypeOf',
);
/** Those of them that take the one name as their second argument. */
const NAMES_MEMBER = words('Object.defineProperty Reflect.defineProperty Reflect.deleteProperty Reflect.set');
const PROTOTYPE_METHOD = /^(?:Array|Set|Map|WeakMap|WeakSet|Date|(?:Big)?(?:Uint|Int|Float)\d+(?:Clamped)?Array)\.prototype\.(\w+)$/;
const changesItsObject = (method: string): boolean => MUTATORS.has(method) || /^set[A-Z]/.test(method);
/** The other calls that `#library` and `#lent` judge by their name. */
const HANDLED = words(
  'Array.from Array.of Map Object.assign Object.entries Object.freeze Object.fromEntries Object.values Reflect.apply Set WeakMap WeakSet',
);
const withoutGlobal = (path: string): string => path.replace(/^(?:globalThis|global)\./, '');

/** Whether a call of the function outside the original is one that is judged. */
function isKnown(path: string): boolean {
  const name = withoutGlobal(path);
  const listed = [WRITES_FIRST, READS, HANDLED].some((names) => names.has(name)) || READS.has(`${name}.call`);
  return listed || READING_PATHS.test(name) || PROTOTYPE_METHOD.test(name);
}
/** A container in a container in itself has no deepest level. */
const MOST_FRESH = 4;

/** What a place may hold: a shared object, or a function of the original. */
interface Item {
  /** The module variable whose object it is. */
  key?: ts.Node;
  value: Held;
  /** The number of new containers around it, which are not shared. */
  fresh: number;
  function?: FunctionNode;
  /** The literals the file writes for the object, so that a part can be told to hold only primitives. */
  literals?: readonly ts.Expression[];
  /** Under one new container this is a pair of a key and a value, whose key is never the object. */
  pair?: boolean;
}

type Items = Map<string, Item>;

/** What an expression names without holding a value of its own. */
type Meaning =
  | { kind: 'source'; source: ts.SourceFile }
  | { kind: 'outside'; path: string }
  | { kind: 'function'; declaration: ts.Node }
  | { kind: 'value'; declaration: ts.Node }
  | undefined;

/** A place where a module value is changed, may be, or is handed out. */
export interface Found {
  declaration: ts.Node;
  file: string;
  line: number;
  how?: string;
}

const NONE: Items = new Map();

export class Flow {
  readonly changes = new Map<string, Found>();
  /** Where a change is, for the code that runs during the load. */
  readonly sites = new Map<string, { declaration: ts.Node; node: ts.Node; member?: string }>();
  /** The calls with arguments of each function of the original, during the load. */
  readonly callers = new Map<ts.Node, Set<ts.CallExpression | ts.NewExpression>>();
  /** Whether the code that counts is what runs while the files are loaded. */
  readonly #loading: boolean;
  readonly leaves = new Map<string, Found>();
  /** The places where code that is not read gets a value, outside the load. */
  readonly passes = new Map<string, Found>();
  readonly #sources: Sources;
  readonly #keys: ReadonlySet<ts.Node>;
  readonly #exported: ReadonlySet<ts.Node>;
  /** The functions code other than a target can run. */
  readonly #counted: Set<ts.Node>;
  readonly #held = new Map<unknown, Items>();
  readonly #returns = new Map<ts.Node, object>();
  readonly #methods = new Map<string, FunctionNode[]>();
  /** What each declaration was given: containers and instances of the original. */
  readonly #kinds = new Map<ts.Node, Set<string>>();
  readonly #ids = new Map<ts.Node, number>();
  #evaluated = new Map<ts.Node, Items>();
  #grown = true;
  readonly #reaching: Reaching;
  /** The known function outside the original that a name is, by its declaration. */
  readonly #aliases = new Map<ts.Node, string | undefined>();
  /** What containers of local names were given after their assignment. */
  readonly #added = new Map<ts.Node, object>();

  constructor(sources: Sources, keys: ReadonlySet<ts.Node>, outsiders: ts.Node[], exported: ReadonlySet<ts.Node>, loading = false) {
    this.#loading = loading;
    this.#sources = sources;
    this.#reaching = new Reaching(sources);
    this.#keys = keys;
    this.#exported = exported;
    this.#counted = new Set(outsiders);
    const collect = (node: ts.Node): void => {
      if (ts.isMethodDeclaration(node) && ts.isClassLike(node.parent)) {
        const name = this.#memberName(node.name) ?? '';
        this.#methods.set(name, [...(this.#methods.get(name) ?? []), node]);
      }
      ts.forEachChild(node, collect);
    };
    sources.files.forEach(collect);
    while (this.#grown) {
      this.#grown = false;
      this.#evaluated = new Map();
      sources.files.forEach((source) => this.#walk(source));
    }
    this.#exports();
  }

  /** The name of a member, also of a private one, under which an access finds it. */
  #memberName(name: ts.PropertyName | undefined): string | undefined {
    // During the load private members stay unnamed, as the filled values were judged.
    return !this.#loading && name !== undefined && ts.isPrivateIdentifier(name) ? name.text : nameText(name);
  }

  // Items.

  #id(node: ts.Node): number {
    let id = this.#ids.get(node);
    if (id === undefined) {
      id = this.#ids.size;
      this.#ids.set(node, id);
    }
    return id;
  }

  #of(items: Item[]): Items {
    const found: Items = new Map();
    for (const item of items) {
      const key = item.key === undefined ? '' : this.#id(item.key);
      const made = item.function === undefined ? '' : this.#id(item.function);
      const written = (item.literals ?? []).map((literal) => this.#id(literal)).join();
      found.set(`${key}|${made}|${item.value.depth}|${item.value.kind}|${item.fresh}|${written}|${item.pair ?? false}`, item);
    }
    return found;
  }

  #join(...all: Items[]): Items {
    return new Map(all.flatMap((items) => [...items]));
  }

  /** What a new container of these holds. */
  #wrap(items: Items): Items {
    return this.#of([...items.values()].map((item) => ({ ...item, fresh: Math.min(item.fresh + 1, MOST_FRESH) })));
  }

  /** The `[key, value]` pairs of the entries of a container. */
  #pairs(items: Items): Items {
    return this.#of([...this.#wrap(this.#wrap(items)).values()].map((item) => ({ ...item, pair: item.fresh === 2 })));
  }

  /** What a property or an element of these gives. */
  #part(items: Items, name?: string): Items {
    return this.#of(
      [...items.values()].flatMap((item): Item[] => {
        if (item.fresh > 0) {
          return [{ ...item, fresh: item.fresh - 1 }];
        }
        const value = held(item.value.depth - 1);
        const literals = within(item.literals, name);
        const primitive = literals?.every((literal) => valueOf(this.#sources, literal).depth === 0) ?? false;
        return item.key !== undefined && value.depth > 0 && !primitive ? [{ key: item.key, value, fresh: 0, ...(literals && { literals }) }] : [];
      }),
    );
  }

  #function(node: FunctionNode): Items {
    return this.#of([{ value: held(0), fresh: 0, function: node }]);
  }

  // Places.

  #bind(place: unknown, items: Items): void {
    let found = this.#held.get(place);
    if (found === undefined) {
      found = new Map();
      this.#held.set(place, found);
    }
    for (const [key, item] of items) {
      if (!found.has(key)) {
        found.set(key, item);
        this.#grown = true;
      }
    }
  }

  #get(place: unknown): Items {
    return new Map(this.#held.get(place) ?? NONE);
  }

  #returned(node: ts.Node): object {
    let place = this.#returns.get(node);
    if (place === undefined) {
      place = {};
      this.#returns.set(node, place);
    }
    return place;
  }

  #addedTo(declaration: ts.Node): object {
    let place = this.#added.get(declaration);
    if (place === undefined) {
      place = {};
      this.#added.set(declaration, place);
    }
    return place;
  }

  /** What a module-level declaration stands for. */
  #declared(declaration: ts.Node): Items {
    const made = functionOf(declaration);
    const items = this.#get(declaration);
    if (made !== undefined) {
      return this.#join(items, this.#function(made));
    }
    if (!this.#keys.has(declaration) || ts.isClassDeclaration(declaration)) {
      return items;
    }
    const value = declaredValue(this.#sources, declaration);
    // Nobody can give a frozen `const` another content.
    const initializer = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
    const fixed =
      initializer !== undefined && (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0 && isFrozen(initializer);
    if (value.depth <= 0 || fixed) {
      return items;
    }
    // What another value is put into is judged by that write, which is a change of its own.
    const literals = initializer === undefined ? undefined : [initializer];
    return this.#join(items, this.#of([{ key: declaration, value, fresh: 0, ...(literals && { literals }) }]));
  }

  // Which code counts.

  #counts(node: ts.Node): boolean {
    for (let at = node; !ts.isSourceFile(at); at = at.parent) {
      if (this.#loading && ts.isFunctionLike(at) && 'body' in at) {
        // During the load only the function itself is one that runs.
        return this.#counted.has(at);
      }
      if (this.#loading && isUnderMainGuard(at)) {
        return false;
      }
      if (this.#counted.has(at)) {
        return true;
      }
    }
    return this.#loading;
  }

  /** A function that is only named, which the load does not run by that. */
  #mention(made: ts.Node, at: ts.Node): void {
    if (!this.#loading) {
      this.#count(made, at);
    }
  }

  #count(made: ts.Node, at: ts.Node): void {
    if (!this.#counted.has(made) && this.#counts(at)) {
      this.#counted.add(made);
      this.#grown = true;
    }
  }

  // What is found.

  #add(into: Map<string, Found>, declaration: ts.Node, at: ts.Node, how?: string): void {
    const file = this.#sources.fileOf(at);
    const line = this.#sources.lineOf(at);
    into.set(`${this.#id(declaration)} ${file}:${line} ${how ?? ''}`, { declaration, file, line, ...(how && { how }) });
  }

  /** `member` is given when only what `declaration` holds under that name is set. */
  #change(declaration: ts.Node, at: ts.Node, how?: string, member?: string): void {
    if (this.#keys.has(declaration) && this.#counts(at)) {
      this.#add(this.changes, declaration, at, how);
      this.sites.set(`${this.#id(declaration)} ${this.#id(at)}`, { declaration, node: at, ...(member !== undefined && { member }) });
    }
  }

  #mutate(items: Items, at: ts.Node, how?: string): void {
    for (const item of items.values()) {
      if (item.key !== undefined && item.fresh === 0) {
        this.#change(item.key, at, how);
      }
    }
  }

  /** Code that is not read gets the items. During the load it may fill them, so it counts as a change. */
  #pass(items: Items, to: string, at: ts.Node, seen = new Set<ts.Node>()): void {
    for (const item of items.values()) {
      if (item.function !== undefined) {
        if (!seen.has(item.function)) {
          seen.add(item.function);
          this.#count(item.function, at);
          this.#pass(this.#get(this.#returned(item.function)), to, at, seen);
        }
      } else if (item.key === undefined || item.value.kind === 'builtin') {
        continue;
      } else if (this.#loading && this.#counts(at)) {
        this.#change(item.key, at, `is passed to ${to}, which may change it`);
      } else {
        this.#add(this.passes, item.key, at, `is passed to ${to}`);
      }
    }
  }

  #leave(items: Items, how: string, at: ts.Node, seen = new Set<ts.Node>()): void {
    for (const item of items.values()) {
      if (item.function !== undefined) {
        if (!seen.has(item.function)) {
          seen.add(item.function);
          this.#leave(this.#get(this.#returned(item.function)), how, at, seen);
        }
      } else if (item.key !== undefined && item.value.kind !== 'builtin') {
        this.#add(this.leaves, item.key, at, how);
      }
    }
  }

  #exports(): void {
    for (const source of this.#sources.files.values()) {
      for (const declaration of this.#sources.exports(source).values()) {
        if (!ts.isSourceFile(declaration) && !ts.isExportDeclaration(declaration) && functionOf(declaration) === undefined) {
          const items = ts.isExpression(declaration) ? this.#join(this.#eval(declaration), this.#declared(declaration)) : this.#declared(declaration);
          this.#leave(items, 'is exported', declaration);
        }
      }
    }
  }

  // The code.

  #walk(node: ts.Node): void {
    if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      return;
    }
    if (ts.isVariableDeclaration(node)) {
      if (node.initializer !== undefined) {
        this.#assigned(node, node.initializer);
        this.#pattern(node.name, this.#eval(node.initializer));
        if (ts.isIdentifier(node.name)) {
          this.#bind(node.name, this.#eval(node.initializer));
        }
      }
    } else if (ts.isParameter(node)) {
      if (node.initializer !== undefined) {
        this.#pattern(node.name, this.#eval(node.initializer));
      }
    } else if (ts.isForOfStatement(node)) {
      const element = this.#part(this.#eval(node.expression));
      if (ts.isVariableDeclarationList(node.initializer)) {
        node.initializer.declarations.forEach((declaration) => this.#pattern(declaration.name, element));
      } else {
        this.#store(node.initializer, element);
      }
    } else if (ts.isThrowStatement(node)) {
      this.#bind('thrown', this.#eval(node.expression));
    } else if (ts.isCatchClause(node) && node.variableDeclaration !== undefined) {
      this.#pattern(node.variableDeclaration.name, this.#get('thrown'));
    } else if (ts.isReturnStatement(node)) {
      const owner = ts.findAncestor(node.parent, ts.isFunctionLike) as FunctionNode | undefined;
      if (node.expression !== undefined && owner !== undefined) {
        this.#return(this.#eval(node.expression), owner, node);
      }
    } else if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
      this.#return(this.#eval(node.body), node, node.body);
    } else if (ts.isPropertyDeclaration(node)) {
      this.#field(node);
    } else if (ts.isGetAccessorDeclaration(node)) {
      this.#bind(`.${this.#memberName(node.name)}`, this.#get(this.#returned(node)));
    } else if (ts.isExpression(node) && !ts.isIdentifier(node)) {
      this.#eval(node);
    }
    ts.forEachChild(node, (child) => this.#walk(child));
  }

  #return(items: Items, owner: FunctionNode, at: ts.Node): void {
    const made = 'asteriskToken' in owner && owner.asteriskToken !== undefined ? this.#wrap(items) : items;
    this.#bind(this.#returned(owner), made);
    if (this.#exported.has(owner)) {
      const holder = owner.name ?? (ts.isVariableDeclaration(owner.parent) ? owner.parent.name : undefined);
      this.#leave(made, `is returned by ${holder?.getText() ?? 'a function'}`, at);
    }
  }

  #field(node: ts.PropertyDeclaration): void {
    if (node.initializer === undefined) {
      return;
    }
    let items = this.#eval(node.initializer);
    const owner = node.parent;
    const isStatic = (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Static) !== 0;
    if (isStatic && ts.isClassDeclaration(owner) && this.#keys.has(owner)) {
      const value = valueOf(this.#sources, node.initializer);
      if (value.depth > 0) {
        items = this.#join(items, this.#of([{ key: owner, value, fresh: 0 }]));
      }
    }
    this.#bind(`.${this.#memberName(node.name)}`, items);
  }

  /** Remembers what kind of thing a declaration was given. */
  #assigned(declaration: ts.Node, value: ts.Expression): void {
    let kind = 'other';
    if (ts.isArrayLiteralExpression(value) || ts.isObjectLiteralExpression(value) || ts.isStringLiteralLike(value)) {
      kind = 'container';
    } else if (ts.isNewExpression(value)) {
      const made = value.expression.getText();
      if (made === 'Set' || made === 'Map' || made === 'Array') {
        kind = 'container';
      } else if (ts.isIdentifier(value.expression) && this.#meaning(value.expression)?.kind === 'function') {
        kind = 'instance';
      }
    }
    const found = this.#kinds.get(declaration) ?? new Set<string>();
    this.#kinds.set(declaration, found.add(kind));
  }

  #pattern(name: ts.BindingName, items: Items): void {
    if (ts.isIdentifier(name)) {
      this.#bind(name.parent, items);
      return;
    }
    const pairs = ts.isArrayBindingPattern(name) ? [...items.values()].filter((item) => item.pair && item.fresh === 1) : [];
    const others = this.#of([...items.values()].filter((item) => !pairs.includes(item)));
    for (const [at, element] of name.elements.entries()) {
      if (ts.isBindingElement(element)) {
        const value = at === 1 ? this.#of(pairs.map((item) => ({ ...item, fresh: 0, pair: false }))) : NONE;
        const part = this.#join(this.#part(others), value);
        const given = element.initializer === undefined ? part : this.#join(part, this.#eval(element.initializer));
        this.#pattern(element.name, element.dotDotDotToken ? this.#wrap(part) : given);
      }
    }
  }

  // Names.

  #meaning(node: ts.Expression): Meaning {
    if (ts.isIdentifier(node)) {
      const binding = this.#sources.binding(node);
      if (binding.kind === 'sibling') {
        return { kind: 'source', source: binding.source };
      }
      if (binding.kind === 'module') {
        return { kind: 'outside', path: node.text };
      }
      if (binding.kind === 'global') {
        if (node.text === 'exports') {
          return { kind: 'source', source: node.getSourceFile() };
        }
        return node.text === 'undefined' || node.text === 'arguments' ? undefined : { kind: 'outside', path: node.text };
      }
      const declaration = binding.kind === 'entity' ? binding.declaration : this.#sources.declarationOf(node);
      return declaration === undefined ? undefined : this.#meant(declaration);
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (node.getText() === 'module.exports') {
        return { kind: 'source', source: node.getSourceFile() };
      }
      const owner = this.#meaning(node.expression);
      if (owner?.kind === 'outside') {
        return { kind: 'outside', path: `${owner.path}.${node.name.text}` };
      }
      if (owner?.kind === 'source') {
        const found = this.#sources.exports(owner.source).get(node.name.text);
        if (found === undefined) {
          return undefined;
        }
        if (ts.isSourceFile(found)) {
          return { kind: 'source', source: found };
        }
        return ts.isExportDeclaration(found) ? { kind: 'outside', path: node.getText() } : this.#meant(found);
      }
    }
    return undefined;
  }

  #meant(declaration: ts.Node): Meaning {
    const callable = functionOf(declaration) !== undefined || ts.isClassDeclaration(declaration);
    // A value that other code puts under the name is another one than it was declared with.
    const given = this.#held.get(declaration)?.size ?? 0;
    const path = callable || this.#loading || given > 0 ? undefined : this.#alias(declaration);
    return path === undefined ? { kind: callable ? 'function' : 'value', declaration } : { kind: 'outside', path };
  }

  /** The known function that a name given one value is, as `const put = Reflect.set`. */
  #alias(declaration: ts.Node): string | undefined {
    if (!this.#aliases.has(declaration)) {
      // A name that leads back to itself stands for nothing.
      this.#aliases.set(declaration, undefined);
      const path = this.#aliasedPath(declaration);
      if (path !== undefined && isKnown(path) && this.#sources.isFixed(declaration)) {
        this.#aliases.set(declaration, path);
      }
    }
    return this.#aliases.get(declaration);
  }

  /** The path outside the original that the declaration takes its value from. */
  #aliasedPath(declaration: ts.Node): string | undefined {
    const outside = (node: ts.Expression | undefined): string | undefined => {
      const meaning = node && this.#meaning(unwrapped(node));
      return meaning?.kind === 'outside' ? meaning.path : undefined;
    };
    // Not a parameter: its callers give it values besides its default.
    if (ts.isVariableDeclaration(declaration)) {
      return ts.isIdentifier(declaration.name) ? outside(declaration.initializer) : undefined;
    }
    // `const { assign } = Object`
    if (!ts.isBindingElement(declaration) || declaration.dotDotDotToken || !ts.isObjectBindingPattern(declaration.parent)) {
      return undefined;
    }
    const pattern = declaration.parent.parent;
    const owner = ts.isVariableDeclaration(pattern) ? outside(pattern.initializer) : undefined;
    const taken = nameText(declaration.propertyName ?? (declaration.name as ts.Identifier));
    return owner === undefined || taken === undefined ? undefined : `${owner}.${taken}`;
  }

  // Expressions.

  #eval(node: ts.Expression): Items {
    let found = this.#evaluated.get(node);
    if (found === undefined) {
      // Stored before it is read, so an expression that leads back to itself ends here.
      this.#evaluated.set(node, NONE);
      found = this.#evaluate(node);
      this.#evaluated.set(node, found);
    }
    return found;
  }

  #evaluate(node: ts.Expression): Items {
    if (isWrapper(node as ts.Node)) {
      return this.#eval((node as ts.ParenthesizedExpression).expression);
    }
    if (ts.isIdentifier(node)) {
      return this.#identifier(node);
    }
    if (node.kind === ts.SyntaxKind.ThisKeyword) {
      return this.#this(node);
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      return this.#access(node);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      return this.#call(node);
    }
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      this.#mention(node, node.parent);
      return this.#function(node);
    }
    if (ts.isArrayLiteralExpression(node)) {
      return this.#join(
        ...node.elements.map((element) =>
          ts.isSpreadElement(element) ? this.#wrap(this.#part(this.#eval(element.expression))) : this.#wrap(this.#eval(element)),
        ),
      );
    }
    if (ts.isObjectLiteralExpression(node)) {
      return this.#literal(node);
    }
    if (ts.isBinaryExpression(node)) {
      return this.#binary(node);
    }
    if (ts.isConditionalExpression(node)) {
      return this.#join(this.#eval(node.whenTrue), this.#eval(node.whenFalse));
    }
    if (ts.isDeleteExpression(node)) {
      this.#store(node.expression, NONE);
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      this.#store(node.operand, NONE);
    } else if (ts.isYieldExpression(node) && node.expression !== undefined) {
      const owner = ts.findAncestor(node.parent, ts.isFunctionLike) as FunctionNode;
      const items = this.#eval(node.expression);
      this.#return(node.asteriskToken ? this.#part(items) : items, owner, node);
    } else if (ts.isTaggedTemplateExpression(node) && ts.isTemplateExpression(node.template)) {
      for (const span of node.template.templateSpans) {
        this.#pass(this.#eval(span.expression), node.tag.getText(), node);
      }
    }
    return NONE;
  }

  #identifier(node: ts.Identifier): Items {
    if (!isReference(node)) {
      return NONE;
    }
    if (node.text === 'arguments') {
      const owner = ts.findAncestor(node.parent, (at) => ts.isFunctionLike(at) && !ts.isArrowFunction(at));
      return owner === undefined ? NONE : this.#get(`arguments ${this.#id(owner)}`);
    }
    const binding = this.#sources.binding(node);
    if (binding.kind === 'entity') {
      return this.#named(binding.declaration, node);
    }
    const declaration = binding.kind === 'local' ? this.#sources.declarationOf(node) : undefined;
    if (declaration === undefined) {
      return NONE;
    }
    const definition = this.#loading ? undefined : this.#reaching.definition(node, declaration);
    if (definition === undefined) {
      return this.#named(declaration, node);
    }
    return this.#join(this.#get(definition), this.#get(this.#addedTo(declaration)));
  }

  #named(declaration: ts.Node, at: ts.Node): Items {
    const items = this.#declared(declaration);
    for (const item of items.values()) {
      if (item.function !== undefined) {
        this.#mention(item.function, at);
      }
    }
    return items;
  }

  /** `this` of a static method is its class, and of a method of a module-level object that object. */
  #this(node: ts.Node): Items {
    const owner = ts.findAncestor(node.parent, (at) => ts.isFunctionLike(at) && !ts.isArrowFunction(at));
    if (owner === undefined) {
      return NONE;
    }
    const isStatic = (ts.getCombinedModifierFlags(owner as ts.MethodDeclaration) & ts.ModifierFlags.Static) !== 0;
    if (ts.isClassDeclaration(owner.parent) && isStatic) {
      return this.#of([{ key: owner.parent, value: held(Infinity), fresh: 0 }]);
    }
    const literal = ts.isPropertyAssignment(owner.parent) ? owner.parent.parent : owner.parent;
    if (ts.isObjectLiteralExpression(literal) && ts.isVariableDeclaration(literal.parent)) {
      return this.#declared(literal.parent);
    }
    return NONE;
  }

  #access(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): Items {
    if (ts.isElementAccessExpression(node)) {
      this.#eval(node.argumentExpression);
    }
    const meaning = this.#meaning(node);
    if (meaning?.kind === 'function' || meaning?.kind === 'value') {
      return this.#named(meaning.declaration, node);
    }
    if (meaning !== undefined) {
      return NONE;
    }
    const name = propertyName(node);
    const owner = this.#meaning(node.expression);
    let found = name === undefined ? NONE : this.#get(`.${name}`);
    for (const method of this.#methods.get(name ?? '') ?? []) {
      this.#mention(method, node);
      if (!isCalled(node)) {
        found = this.#join(found, this.#function(method));
      }
    }
    if (owner?.kind === 'outside' || owner?.kind === 'source') {
      return found;
    }
    if (owner?.kind === 'function') {
      return this.#join(found, this.#member(owner.declaration, name));
    }
    const base = this.#eval(node.expression);
    if (name === undefined) {
      return this.#join(found, this.#part(base));
    }
    const shared = [...base.values()].filter((item) => item.key !== undefined && item.fresh === 0);
    for (const item of shared) {
      if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
        this.#change(item.key as ts.Node, node, `hands out its ${name}, which may change it`);
      } else if (MUTATORS.has(name) && item.value.depth === 1 && item.value.kind !== 'opaque' && !isCalled(node)) {
        this.#change(item.key as ts.Node, node, `hands out .${name}, which may change it`);
      }
    }
    const counts = namesCount(name) && writtenMember(this.#sources, node.expression, name) === undefined && !isDereferenced(node);
    return counts ? found : this.#join(found, this.#part(base, name));
  }

  /** A property of a function or class that a target reads. */
  #member(declaration: ts.Node, name: string | undefined): Items {
    if (name === 'name' || name === 'length' || !this.#keys.has(declaration)) {
      return NONE;
    }
    if (ts.isClassDeclaration(declaration) && declaration.members.some((member) => this.#memberName(member.name) === name)) {
      return NONE;
    }
    return this.#of([{ key: declaration, value: held(Infinity), fresh: 0 }]);
  }

  #literal(node: ts.ObjectLiteralExpression): Items {
    return this.#join(
      ...node.properties.map((property) => {
        if (ts.isSpreadAssignment(property)) {
          return this.#wrap(this.#part(this.#eval(property.expression)));
        }
        let items: Items;
        if (ts.isShorthandPropertyAssignment(property)) {
          items = this.#identifier(property.name);
        } else if (ts.isPropertyAssignment(property)) {
          items = this.#eval(property.initializer);
        } else if (ts.isGetAccessorDeclaration(property)) {
          items = this.#get(this.#returned(property));
        } else {
          this.#mention(property, node);
          items = this.#function(property as FunctionNode);
        }
        const name = nameText(property.name);
        if (name !== undefined) {
          this.#bind(`.${name}`, items);
        }
        return this.#wrap(items);
      }),
    );
  }

  #binary(node: ts.BinaryExpression): Items {
    const operator = node.operatorToken.kind;
    const right = this.#eval(node.right);
    if (isAssignment(operator)) {
      this.#store(node.left, right);
      if (operator === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
        this.#bind(node.left, right);
      }
      // `||=` and `??=` also give what was there.
      const kept = operator === ts.SyntaxKind.BarBarEqualsToken || operator === ts.SyntaxKind.QuestionQuestionEqualsToken;
      return kept && !this.#loading ? this.#join(this.#eval(node.left), right) : right;
    }
    const left = this.#eval(node.left);
    if (operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken) {
      return this.#join(left, right);
    }
    const second = operator === ts.SyntaxKind.AmpersandAmpersandToken || operator === ts.SyntaxKind.CommaToken;
    return second ? right : NONE;
  }

  /** A write to a name, a property or an element, or its removal. */
  #store(target: ts.Expression, items: Items): void {
    if (isWrapper(target as ts.Node)) {
      this.#store((target as ts.ParenthesizedExpression).expression, items);
    } else if (ts.isIdentifier(target)) {
      const binding = this.#sources.binding(target);
      const declaration = binding.kind === 'entity' ? binding.declaration : this.#sources.declarationOf(target);
      if (declaration !== undefined) {
        if (binding.kind === 'entity') {
          this.#change(declaration, target);
        }
        this.#bind(declaration, items);
      }
    } else if (ts.isArrayLiteralExpression(target)) {
      target.elements.forEach((element) => this.#store(element, this.#part(items)));
    } else if (ts.isObjectLiteralExpression(target)) {
      for (const property of target.properties) {
        if (ts.isPropertyAssignment(property)) {
          this.#store(property.initializer, this.#part(items));
        } else if (ts.isShorthandPropertyAssignment(property)) {
          this.#store(property.name, this.#part(items));
        }
      }
    } else if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) {
      this.#fill(target);
      this.#write(target, items);
    }
  }

  /**
   * A write during the load into what a variable holds, also into what reading the variable's first
   * value does not show, as `config = {}; config.base = x` after `let config = null`.
   */
  #fill(target: ts.PropertyAccessExpression | ts.ElementAccessExpression): void {
    let root: ts.Expression = target;
    while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) {
      root = root.expression;
    }
    if (!this.#loading || !ts.isIdentifier(root) || this.#sources.binding(root).kind !== 'entity') {
      return;
    }
    const declaration = this.#sources.declarationOf(root);
    if (declaration !== undefined) {
      this.#change(declaration, target);
    }
  }

  #write(target: ts.PropertyAccessExpression | ts.ElementAccessExpression, items: Items): void {
    const name = propertyName(target);
    const owner = this.#meaning(target.expression);
    if (owner?.kind === 'source') {
      const found = this.#sources.exports(owner.source).get(name ?? '');
      if (found !== undefined) {
        this.#change(found, target);
        this.#bind(found, items);
      }
      this.#leave(items, 'is exported', target);
      return;
    }
    // A write into what a function or class that a target reads holds.
    for (let at: ts.Expression = target.expression; ; at = at.expression) {
      const meaning = this.#meaning(at);
      if (meaning?.kind === 'function') {
        this.#change(meaning.declaration, target);
      }
      if (!ts.isPropertyAccessExpression(at) && !ts.isElementAccessExpression(at)) {
        break;
      }
    }
    this.#mutate(this.#eval(target.expression), target);
    if (name !== undefined) {
      this.#bind(`.${name}`, items);
      this.#leave(items, `is kept in .${name}`, target);
    }
    if (items.size > 0) {
      this.#absorb(target.expression, this.#wrap(items), target);
    }
  }

  /** The name a container is a part of: `out` of `out[k]`, `(out[k] ??= [])` and `out.get(k)`. */
  #root(container: ts.Expression): ts.Identifier | undefined {
    if (isWrapper(container as ts.Node)) {
      return this.#root((container as ts.ParenthesizedExpression).expression);
    }
    if (ts.isIdentifier(container)) {
      return container;
    }
    if (ts.isElementAccessExpression(container) || ts.isPropertyAccessExpression(container)) {
      return this.#root(container.expression);
    }
    if (ts.isBinaryExpression(container)) {
      return this.#root(container.left);
    }
    const got = gotFrom(container);
    return got === undefined ? undefined : this.#root(got);
  }

  /** Whether the name was given only containers that the original makes. */
  #isContainer(name: ts.Identifier | undefined): boolean {
    const declaration = name && this.#sources.declarationOf(name);
    const kinds = declaration && this.#kinds.get(declaration);
    return kinds?.size === 1 && kinds.has('container');
  }

  /** A container that now holds the items. */
  #absorb(container: ts.Expression, items: Items, at: ts.Node): void {
    if (!this.#loading) {
      if (ts.isParenthesizedExpression(container) || ts.isNonNullExpression(container)) {
        this.#absorb(container.expression, items, at);
        return;
      }
      if (ts.isBinaryExpression(container)) {
        this.#absorb(container.left, items, at);
        return;
      }
      const got = gotFrom(container);
      if (got !== undefined && this.#isContainer(this.#root(got))) {
        this.#absorb(got, this.#wrap(items), at);
        return;
      }
    }
    if (ts.isElementAccessExpression(container)) {
      this.#absorb(container.expression, this.#wrap(items), at);
    } else if (ts.isPropertyAccessExpression(container)) {
      this.#bind(`.${container.name.text}`, items);
      this.#leave(items, `is kept in ${container.getText()}`, at);
    } else if (ts.isIdentifier(container)) {
      const declaration = this.#sources.declarationOf(container);
      if (declaration !== undefined) {
        this.#bind(declaration, items);
        this.#bind(this.#addedTo(declaration), items);
        if (this.#sources.binding(container).kind === 'entity') {
          this.#leave(items, `is kept in ${container.text}`, at);
        }
      }
    } else if (container.kind !== ts.SyntaxKind.ThisKeyword) {
      this.#pass(items, container.getText(), at);
    }
  }

  // Calls.

  #call(node: ts.CallExpression | ts.NewExpression): Items {
    let callee: ts.Expression = node.expression;
    while (isWrapper(callee as ts.Node)) {
      callee = (callee as ts.ParenthesizedExpression).expression;
    }
    const given = node.arguments ?? ts.factory.createNodeArray<ts.Expression>();
    const args = [...given].map((argument) =>
      ts.isSpreadElement(argument)
        ? { spread: true, items: this.#part(this.#eval(argument.expression)) }
        : { spread: false, items: this.#eval(argument) },
    );
    if (callee.kind === ts.SyntaxKind.ImportKeyword || callee.kind === ts.SyntaxKind.SuperKeyword) {
      return NONE;
    }
    const meaning = this.#meaning(callee);
    const lent = this.#loading ? undefined : this.#lent(callee, args, node);
    if (lent !== undefined) {
      return lent;
    }
    if (meaning?.kind === 'outside') {
      return this.#library(meaning.path, node, args.map(({ items }) => items));
    }
    if (meaning?.kind === 'function') {
      return this.#construct(meaning.declaration, node, args);
    }
    // `x['push']()` is `x.push()`. During the load it stays a call of a value.
    const written =
      ts.isPropertyAccessExpression(callee) || (!this.#loading && ts.isElementAccessExpression(callee)) ? callee : undefined;
    const name = written && propertyName(written);
    if (written !== undefined && name !== undefined && meaning === undefined && this.#meaning(written.expression)?.kind !== 'source') {
      return this.#method(node, written, name, args);
    }
    // A value that is called: the functions it may hold, and whatever else.
    const called = this.#eval(callee);
    let found: Items = NONE;
    for (const item of called.values()) {
      if (item.function !== undefined) {
        found = this.#join(found, this.#enter(item.function, args, node));
      }
    }
    for (const { items } of args) {
      this.#pass(items, callee.getText(), node);
    }
    if (!this.#loading && ts.isElementAccessExpression(callee) && ![...called.values()].some((item) => item.function)) {
      this.#calledThrough(this.#eval(callee.expression), `[${callee.argumentExpression.getText()}]`, node);
    }
    return found;
  }

  /** A method of a shared object that the text does not name, so what it does is not known. */
  #calledThrough(items: Items, how: string, at: ts.Node): void {
    for (const item of items.values()) {
      if (item.key !== undefined && item.fresh === 0 && item.value.kind !== 'builtin') {
        this.#add(this.passes, item.key, at, `is called through ${how}`);
      }
    }
  }

  /** The built-in method an expression names, as `Array.prototype.push` or `[].push`. */
  #builtin(node: ts.Expression): string | undefined {
    if (ts.isPropertyAccessExpression(node) && ts.isArrayLiteralExpression(node.expression)) {
      return node.name.text;
    }
    const meaning = this.#meaning(node);
    return meaning?.kind === 'outside' ? PROTOTYPE_METHOD.exec(meaning.path)?.[1] : undefined;
  }

  /**
   * A call that lends a function its object or arguments, as `Array.prototype.push.call(x, y)`,
   * `Reflect.apply(method, x, values)` or `made.bind(null, x)`; undefined for any other call.
   */
  #lent(callee: ts.Expression, args: Argument[], node: ts.CallExpression | ts.NewExpression): Items | undefined {
    const given = node.arguments ?? ts.factory.createNodeArray<ts.Expression>();
    const spread = (argument: Argument | undefined): Argument[] =>
      argument === undefined ? [] : [{ spread: true, items: this.#part(argument.items) }];
    const reflected = this.#meaning(callee);
    if (reflected?.kind === 'outside' && reflected.path === 'Reflect.apply') {
      const [written] = given;
      const method = written && this.#builtin(written);
      return method === undefined ? undefined : this.#lend(method, args.slice(1, 2), spread(args[2]), given[1], node, callee.getText());
    }
    if (!ts.isPropertyAccessExpression(callee) || !['call', 'apply', 'bind'].includes(callee.name.text)) {
      return undefined;
    }
    const how = callee.name.text;
    const [first, ...rest] = args;
    const values = how === 'apply' ? spread(rest[0]) : rest;
    const method = this.#builtin(callee.expression);
    if (method !== undefined) {
      return this.#lend(method, args.slice(0, 1), values, given[0], node, callee.getText());
    }
    const functions = [...this.#eval(callee.expression).values()].flatMap((item) => (item.function === undefined ? [] : [item]));
    if (functions.length === 0) {
      return undefined;
    }
    // What the function does with `this` is not followed.
    this.#pass(first?.items ?? NONE, callee.getText(), node);
    const results = functions.map((item) => this.#enter(item.function as FunctionNode, values, node));
    return how === 'bind' ? this.#of(functions) : this.#join(...results);
  }

  /** A built-in method run on an object that is given to it. */
  #lend(
    method: string,
    object: Argument[],
    values: Argument[],
    written: ts.Expression | undefined,
    node: ts.CallExpression | ts.NewExpression,
    to: string,
  ): Items {
    const items = this.#join(...object.map((argument) => argument.items));
    const added = this.#join(...values.map((argument) => argument.items));
    if (changesItsObject(method)) {
      this.#mutate(items, node, `is passed to ${to}, which may change it`);
      if (written !== undefined && added.size > 0) {
        this.#absorb(written, this.#wrap(added), node);
      }
      return this.#join(items, added);
    }
    if (ITERATORS.has(method)) {
      return this.#iterate(method, node, items, values, undefined);
    }
    this.#pass(this.#join(items, added), to, node);
    return this.#join(items, added);
  }

  #construct(declaration: ts.Node, node: ts.Node, args: Argument[]): Items {
    const made = functionOf(declaration);
    if (made !== undefined) {
      this.#count(made, node);
      const result = this.#enter(made, args, node);
      return ts.isNewExpression(node) ? this.#join(result, ...args.map(({ items }) => this.#wrap(items))) : result;
    }
    const constructor = ts.isClassDeclaration(declaration) ? declaration.members.find(ts.isConstructorDeclaration) : undefined;
    if (constructor !== undefined) {
      this.#enter(constructor, args, node);
    }
    return this.#join(...args.map(({ items }) => this.#wrap(items)));
  }

  /** A call of a function of the original. */
  #enter(made: FunctionNode, args: Argument[], at: ts.Node): Items {
    this.#count(made, at);
    if (this.#loading && args.length > 0 && this.#counts(at) && (ts.isCallExpression(at) || ts.isNewExpression(at))) {
      this.callers.set(made, (this.callers.get(made) ?? new Set()).add(at));
    }
    const params = made.parameters.filter((param) => param.name.getText() !== 'this');
    args.forEach(({ spread, items }, index) => {
      this.#bind(`arguments ${this.#id(made)}`, this.#wrap(items));
      for (const param of spread ? params.slice(index) : params.slice(index, index + 1)) {
        this.#pattern(param.name, param.dotDotDotToken ? this.#wrap(items) : items);
      }
      const rest = params.at(-1);
      if (rest?.dotDotDotToken && index >= params.length) {
        this.#pattern(rest.name, this.#wrap(items));
      }
    });
    return this.#get(this.#returned(made));
  }

  #method(
    node: ts.CallExpression | ts.NewExpression,
    access: ts.PropertyAccessExpression | ts.ElementAccessExpression,
    name: string,
    args: Argument[],
  ): Items {
    const receiver = access.expression;
    const owner = this.#meaning(receiver);
    const base = owner?.kind === 'function' ? this.#member(owner.declaration, name) : this.#eval(receiver);
    const methods = this.#methods.get(name) ?? [];
    let found: Items = NONE;
    // A method of this name of the original may be the one called.
    for (const method of methods) {
      found = this.#join(found, this.#enter(method, args, node));
    }
    const put = this.#get(`.${name}`);
    for (const item of put.values()) {
      if (item.function !== undefined) {
        found = this.#join(found, this.#enter(item.function, args, node));
      }
    }
    const data = this.#of([...base.values()].filter((item) => item.key !== undefined));
    const iterates = ITERATORS.has(name);
    if (iterates) {
      found = this.#join(found, this.#iterate(name, node, data, args, node.arguments?.[0]));
    }
    const shared = [...data.values()].filter((item) => item.fresh === 0);
    for (const item of shared) {
      const key = item.key as ts.Node;
      const through = `is called through .${name}(), which may change it`;
      if (item.value.kind === 'builtin') {
        continue;
      }
      if (MUTATORS.has(name) && item.value.kind !== 'opaque') {
        this.#change(key, node);
      } else if (!READERS.has(name) || item.value.kind === 'opaque' || (item.value.kind === 'sticky' && COMPARES.has(name))) {
        // A method the object was given under this name is the function that was followed above.
        if (put.size === 0) {
          this.#change(key, node, through);
        }
      }
    }
    if (data.size > 0) {
      if (shared.length === 0 && ADDS.has(name)) {
        this.#grow(receiver, name, args, node);
      }
      return this.#join(found, this.#result(name, data));
    }
    const given = this.#join(...args.map(({ items }) => items));
    if (given.size === 0 || iterates || COMPARES.has(name)) {
      return found;
    }
    const declaration = ts.isIdentifier(receiver) ? this.#sources.declarationOf(receiver) : undefined;
    const kinds = declaration && this.#kinds.get(declaration);
    const only = (kind: string): boolean => kinds?.size === 1 && kinds.has(kind);
    const own = receiver.kind === ts.SyntaxKind.ThisKeyword || only('instance') || owner?.kind === 'function';
    if (own && (methods.length > 0 || put.size > 0)) {
      return found;
    }
    // Also a part of a local container, as the groups of `(out[k] ??= []).push(row)`.
    const part = !this.#loading && !ts.isIdentifier(receiver) && this.#isContainer(this.#root(receiver));
    const container = only('container') || ts.isPropertyAccessExpression(receiver) || part;
    // What is added to a name stays in it, also when what the name holds is not known.
    if (ADDS.has(name) && !container && !this.#loading && ts.isIdentifier(receiver)) {
      this.#grow(receiver, name, args, node);
    }
    if (ADDS.has(name) && container) {
      this.#grow(receiver, name, args, node);
    } else if (name === 'concat') {
      // An array that is given adds its elements, and anything else itself.
      const arrays = (item: Item): boolean => item.literals?.every(ts.isArrayLiteralExpression) ?? false;
      const whole = this.#of([...given.values()].filter((item) => !arrays(item)));
      found = this.#join(found, this.#wrap(whole), this.#wrap(this.#part(given)));
    } else if (!(PATTERN_USERS.has(name) && put.size === 0 && node.arguments?.[0] && isPattern(this.#sources, node.arguments[0]))) {
      for (const { items } of args) {
        this.#pass(items, access.getText(), node);
      }
    }
    return found;
  }

  #grow(receiver: ts.Expression, name: string, args: Argument[], at: ts.Node): void {
    // `set` takes a key first, and `splice` two numbers.
    const skipped = name === 'splice' ? 2 : 0;
    for (const { items } of args.slice(skipped)) {
      if (items.size > 0) {
        this.#absorb(receiver, this.#wrap(items), at);
      }
    }
  }

  /** What a method that only reads gives back of its object. */
  #result(name: string, items: Items): Items {
    const element = (): Items => this.#part(items);
    if (name === 'get') {
      // A map holds its pairs.
      const maps = [...items.values()].some((item) => item.value.kind === 'map');
      return maps ? this.#part(element()) : element();
    }
    if (name === 'at' || name === 'find' || name === 'findLast' || name === 'pop' || name === 'shift') {
      return element();
    }
    if (name === 'filter' || name === 'slice' || name === 'concat' || name === 'flat' || name.startsWith('to') || name === 'splice') {
      return this.#wrap(element());
    }
    if (name === 'values' || name === 'entries') {
      return this.#join(this.#wrap(element()), this.#wrap(this.#wrap(element())));
    }
    return name === 'sort' || name === 'reverse' || name === 'fill' ? items : NONE;
  }

  #iterate(
    name: string,
    node: ts.CallExpression | ts.NewExpression,
    data: Items,
    args: Argument[],
    written: ts.Expression | undefined,
  ): Items {
    const [callback] = args;
    if (callback === undefined) {
      return NONE;
    }
    const element = this.#part(data);
    const one = (items: Items): Argument => ({ spread: false, items });
    let params = [one(element), one(NONE), one(data)];
    if (name === 'sort' || name === 'toSorted') {
      params = [one(element), one(element)];
    }
    let found: Items = NONE;
    if (name === 'reduce' || name === 'reduceRight') {
      // With a start the accumulator is that value and what the callback returns, not an element.
      // During the load it stays both, as the filled values were judged.
      const start = args[1]?.items;
      const seed = start === undefined ? element : this.#loading ? this.#join(element, start) : start;
      params = [one(seed), one(element), one(NONE), one(data)];
      found = seed;
      const [, initial] = node.arguments ?? [];
      if (!this.#loading && initial !== undefined) {
        for (const item of callback.items.values()) {
          const accumulator = item.function?.parameters[0];
          if (accumulator !== undefined) {
            this.#assigned(accumulator, initial);
          }
        }
      }
    }
    for (const item of callback.items.values()) {
      if (item.function !== undefined) {
        const result = this.#enter(item.function, params, node);
        if (name === 'reduce' || name === 'reduceRight') {
          this.#enter(item.function, [one(result), one(element)], node);
          found = this.#join(found, result);
        } else if (name === 'map' || name === 'flatMap') {
          found = this.#join(found, this.#wrap(result));
        }
      }
    }
    if (written !== undefined && ![...callback.items.values()].some((item) => item.function !== undefined)) {
      const meaning = this.#meaning(written);
      if (!this.#loading && meaning?.kind === 'outside' && WRITES_FIRST.has(meaning.path)) {
        this.#mutate(element, node, `is passed to ${meaning.path}, which may change it`);
      } else if (meaning?.kind !== 'outside' || !(READS.has(meaning.path) || READING_PATHS.test(meaning.path))) {
        this.#pass(element, written.getText(), node);
      }
    }
    return found;
  }

  /** A call of a function outside the original. */
  #library(path: string, node: ts.CallExpression | ts.NewExpression, args: Items[]): Items {
    const [first = NONE, ...rest] = args;
    const name = withoutGlobal(path);
    const element = (): Items => this.#part(first);
    if (name === 'JSON.stringify' && args[1] !== undefined) {
      this.#apply(args[1], [this.#join(first, element(), this.#part(element()))], node);
    }
    if (name === 'Object.values') {
      return this.#wrap(element());
    }
    if (name === 'Object.entries') {
      return this.#pairs(element());
    }
    if (name === 'Object.fromEntries') {
      return this.#wrap(this.#part(element()));
    }
    if (name === 'Object.freeze') {
      return first;
    }
    if (name === 'Set' || name === 'Map' || name === 'WeakMap' || name === 'WeakSet') {
      return this.#wrap(element());
    }
    if (name === 'Array.of') {
      return this.#join(...args.map((items) => this.#wrap(items)));
    }
    if (name === 'Array.from') {
      const [mapped] = rest;
      return this.#wrap(mapped === undefined ? element() : this.#apply(mapped, [element()], node));
    }
    if (this.#loading && SETS_MEMBER.has(name)) {
      this.#setOnClass(name, node);
    }
    if (name === 'Object.assign') {
      // The first argument is written to; the others are only read.
      this.#mutate(first, node, 'is passed to Object.assign, which may change it');
      const added = this.#join(...rest.map((items) => this.#wrap(this.#part(items))));
      const [target] = node.arguments ?? [];
      if (target !== undefined && added.size > 0 && !ts.isObjectLiteralExpression(target)) {
        this.#absorb(target, added, node);
      }
      return this.#join(first, added);
    }
    if (!this.#loading && WRITES_FIRST.has(name)) {
      this.#mutate(first, node, `is passed to ${name}, which may change it`);
      const added = this.#join(...rest);
      const [target] = node.arguments ?? [];
      if (target !== undefined && added.size > 0) {
        this.#absorb(target, this.#wrap(added), node);
      }
      return this.#join(first, added);
    }
    if (READS.has(name) || READING_PATHS.test(name)) {
      return NONE;
    }
    for (const items of args) {
      this.#pass(items, name, node);
    }
    return this.#join(...args);
  }

  /**
   * A class holds state as an object of a module does: setting what it holds during the load
   * changes it.
   */
  #setOnClass(path: string, node: ts.CallExpression | ts.NewExpression): void {
    const [target, key] = node.arguments ?? [];
    if (target === undefined) {
      return;
    }
    const member = NAMES_MEMBER.has(path) && key !== undefined && ts.isStringLiteralLike(key) ? key.text : undefined;
    for (const declaration of this.#classesNamed(target, new Set())) {
      this.#change(declaration, node, undefined, member);
    }
  }

  /**
   * The classes of the original an expression may name: by name or another name for it, as `this` of
   * a static method, or as what a caller gives the parameter that it is.
   */
  #classesNamed(expression: ts.Expression, seen: Set<ts.Node>): ts.Node[] {
    const node = unwrapped(expression);
    if (node.kind === ts.SyntaxKind.ThisKeyword) {
      const holder = ts.findAncestor(node, (at) => ts.isClassElement(at) && ts.isClassDeclaration(at.parent));
      return holder !== undefined && isStatic(holder as ts.ClassElement) ? [holder.parent] : [];
    }
    if (!ts.isIdentifier(node)) {
      return [];
    }
    const binding = this.#sources.binding(node);
    const declaration = binding.kind === 'entity' ? binding.declaration : this.#sources.declarationOf(node);
    if (declaration === undefined || seen.has(declaration)) {
      return [];
    }
    seen.add(declaration);
    if (ts.isClassDeclaration(declaration)) {
      return [declaration];
    }
    if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined) {
      const value = unwrapped(declaration.initializer);
      return ts.isClassExpression(value) ? [declaration] : this.#classesNamed(value, seen);
    }
    if (!ts.isParameter(declaration)) {
      return [];
    }
    const made = declaration.parent;
    const at = made.parameters.indexOf(declaration);
    return [...(this.callers.get(made) ?? [])].flatMap((call) => {
      const given = call.arguments?.[at];
      return given === undefined ? [] : this.#classesNamed(given, seen);
    });
  }

  /** What a function that code outside the original calls gives back. */
  #apply(callback: Items, params: Items[], at: ts.Node): Items {
    const args = params.map((items) => ({ spread: false, items }));
    return this.#join(
      ...[...callback.values()].map((item) => (item.function === undefined ? NONE : this.#enter(item.function, args, at))),
    );
  }
}

interface Argument {
  spread: boolean;
  items: Items;
}

/** The body of `if (require.main === module)` or `if (import.meta.main)`, which a load does not run. */
function isUnderMainGuard(node: ts.Node): boolean {
  const statement = node.parent;
  if (!ts.isIfStatement(statement) || statement.thenStatement !== node) {
    return false;
  }
  const test = statement.expression.getText();
  return test === 'import.meta.main' || /^require\.main ===? module$/.test(test);
}

/** `X` of the call `X.get(key)`. */
function gotFrom(node: ts.Expression): ts.Expression | undefined {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) {
    return undefined;
  }
  return node.expression.name.text === 'get' ? node.expression.expression : undefined;
}

const isCalled = (node: ts.Expression): boolean => ts.isCallExpression(node.parent) && node.parent.expression === node;

/** `Object.freeze` of a literal that holds only literals and other such values. */
export function isFrozen(expression: ts.Expression): boolean {
  if (!ts.isCallExpression(expression) || expression.expression.getText() !== 'Object.freeze') {
    return false;
  }
  const [value] = expression.arguments;
  const holds = (node: ts.Expression): boolean => ts.isLiteralExpression(node) || isFrozen(node);
  if (value !== undefined && ts.isArrayLiteralExpression(value)) {
    return value.elements.every(holds);
  }
  return (
    value !== undefined &&
    ts.isObjectLiteralExpression(value) &&
    value.properties.every((property) => ts.isPropertyAssignment(property) && holds(property.initializer))
  );
}

/** The literals of a part of what these write, or undefined when they do not write it. */
function within(literals: readonly ts.Expression[] | undefined, name: string | undefined): ts.Expression[] | undefined {
  const found: ts.Expression[] = [];
  for (const literal of literals ?? []) {
    if (ts.isObjectLiteralExpression(literal) && literal.properties.every((property) => ts.isPropertyAssignment(property) && nameText(property.name) !== undefined)) {
      for (const property of literal.properties as ts.NodeArray<ts.PropertyAssignment>) {
        if (name === undefined || nameText(property.name) === name) {
          found.push(property.initializer);
        }
      }
    } else if (ts.isArrayLiteralExpression(literal) && !literal.elements.some(ts.isSpreadElement)) {
      found.push(...literal.elements);
    } else {
      return undefined;
    }
  }
  return found.length > 0 ? found : undefined;
}

function isPattern(sources: Sources, expression: ts.Expression): boolean {
  if (ts.isRegularExpressionLiteral(expression)) {
    return true;
  }
  const declaration = ts.isIdentifier(expression) ? sources.declarationOf(expression) : undefined;
  const value = declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  return value !== undefined && ts.isRegularExpressionLiteral(value);
}
