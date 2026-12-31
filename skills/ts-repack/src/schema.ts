// File formats of references/engine.md sections 2 to 4: types and strict parsers.

/** A declared type of a parameter or a return value (engine.md 2.1). */
export type TypeDecl =
  | { kind: 'null' | 'undefined' | 'bool' | 'float' | 'string' }
  | { kind: 'int'; min?: number; max?: number }
  | { kind: 'bigint'; min?: string; max?: string }
  | { kind: 'bytes'; mutable?: true }
  | { kind: 'list'; items: TypeDecl; tuple?: true }
  | { kind: 'tuple'; items: TypeDecl[] }
  | { kind: 'record'; fields: RecordField[] }
  | { kind: 'object'; values: TypeDecl }
  | { kind: 'dict'; keys: TypeDecl; values: TypeDecl; ordered: boolean }
  | { kind: 'set'; items: TypeDecl; frozen?: true }
  | { kind: 'literal'; value: string | number | boolean }
  | { kind: 'union'; anyOf: TypeDecl[] };

/** One field of a `record`. */
export interface RecordField {
  name: string;
  type: TypeDecl;
  optional?: boolean;
}

/** One parameter of a target. */
export interface Param {
  name: string;
  /** `null` until somebody fills it in. */
  type: TypeDecl | null;
  optional?: true;
}

/** A function of the original that the port replaces. */
export interface Target {
  name: string;
  file: string;
  params: Param[];
  returns: TypeDecl | null;
}

/** The language of the original. */
export type Language = 'python' | 'javascript' | 'go';

/** The part of an observation a mask applies to. */
export type MaskField = 'message' | 'stdout' | 'stderr' | 'value';

/** A value that loosens the verdict; each one carries its reason (engine.md 3.2). */
export type Decision =
  | { kind: 'coverage-exclude'; target: string; file: string; lines: number[]; reason: string }
  | { kind: 'unrepresentable-exclude'; target: string; reason: string }
  | { kind: 'float-tolerance'; target: string; relative: number; reason: string }
  | { kind: 'mask'; target: string; field: MaskField; pattern: string; reason: string }
  | { kind: 'dependency'; name: string; version: string; reason: string };

/** The content of `unit.json` (engine.md 3.1). */
export interface Unit {
  schema: 1;
  unit: string;
  language: Language;
  source: { root: string; files: string[] };
  targets: Target[];
  decisions: Decision[];
}

/** The JSON form of a value (engine.md 2.3). */
export type Encoded =
  | null
  | boolean
  | number
  | string
  | Encoded[]
  | { $utf16: number[] }
  | { $float: string }
  | { $bigint: string }
  | { $undefined: true }
  | { $bytes: string }
  | { $tuple: Encoded[] }
  | { $object: [string, Encoded][] }
  | { $dict: [Encoded, Encoded][] }
  | { $set: Encoded[] }
  | { $omitted: true };

/** A position in the arguments or in the returned value. */
export type ValuePath = (string | number)[];

/**
 * The class of what a Python or JavaScript original threw (engine.md 4). `enable` reads it; no comparison does.
 */
export interface ThrownClass {
  name: string;
  /** `builtins`, or for Python the module the class is taken from. */
  module?: string;
  /** The source file that writes the class. */
  file?: string;
  /** Where the text of a JavaScript class ends in that file. */
  end?: number;
  /** No connected file can name the class. */
  hidden?: true;
  /** Python: no instance with the recorded `str` can be made from the message. */
  lossy?: true;
  /** Python: the attributes that the instance made from the message does not have as they were. */
  lost?: string[];
}

/** One own property of a thrown JavaScript `Error` (engine.md 4). */
export interface OwnProperty {
  name: string;
  /** Absent for an `opaque` one. */
  value?: Encoded;
  /** Not enumerable. */
  hidden?: true;
  /** The value cannot be written down, so nothing compares it. */
  opaque?: true;
}

/** What a call raised. */
export interface ObservedError {
  kind: string | null;
  message: string;
  thrown?: Encoded;
  partial?: Encoded;
  class?: ThrownClass;
  /** The own properties of a JavaScript `Error`, besides `name`, `message`, `stack` and `cause`. */
  own?: OwnProperty[];
}

/** The result of one call, of the original or of the port (engine.md 4). */
export interface Observation {
  ok: boolean;
  value?: Encoded;
  error?: ObservedError;
  timeout?: true;
  /** The call was not run, because too many calls of its target had ended their process. It counts as a timeout. */
  skipped?: true;
  /** The process died without a word: the signal or exit code. Only the engine writes it. */
  crash?: string;
  /** The code ended its own process, by an exception outside the call or by an exit. */
  ended?: string;
  /** The `error` comes from a limit of the run, not from the code's own logic. */
  limit?: true;
  unsupported?: string;
  /** The call returned a thenable; `value` or `error` is what it settled to. */
  promise?: true;
  argsAfter?: Encoded[];
  identity?: [ValuePath, ValuePath | null][];
  stdout?: string;
  stderr?: string;
}

/** Where the input of a case came from. */
export type CaseOrigin = 'boundary' | 'constant' | 'random' | 'user' | 'exhaustive';

/** One recorded call (engine.md 3.3). */
export interface Case {
  id: string;
  target: string;
  args: Encoded[];
  origin: CaseOrigin;
  expect: Observation;
}

/** The result of one check of a gate. */
export interface Check {
  name: string;
  outcome: 'pass' | 'fail' | 'not_run' | 'warning';
  summary: string;
  details: string[];
  /** How many items the check had to judge and how many it judged; both 0 when it did not run. */
  expected: number;
  judged: number;
}

/** The verdict on one target. */
export interface TargetReport {
  name: string;
  status: 'PASS' | 'FAIL' | 'INCOMPLETE';
  cases: number;
  fresh: number;
  exhaustive: boolean;
}

/** The content of `gate.json` (engine.md 3.4). */
export interface GateReport {
  schema: 1;
  kind: 'unit' | 'app';
  name: string;
  passed: boolean;
  created: string;
  engine: { version: string; node: string };
  seed: number;
  checks: Check[];
  targets: TargetReport[];
  decisions: Decision[] | AppDecision[];
}

/** A decision of `app.json` (engine.md 3.2): a mask names a case and a field of its result. */
export type AppDecision =
  | { kind: 'mask'; target: string; field: string; pattern: string; reason: string }
  | Extract<Decision, { kind: 'dependency' }>;

/** A file or declaration that does not have the contracted form. */
export class SchemaError extends Error {
  override name = 'SchemaError';
}

const LANGUAGES: readonly Language[] = ['python', 'javascript', 'go'];
const MASK_FIELDS: readonly MaskField[] = ['message', 'stdout', 'stderr', 'value'];
const ORIGINS: readonly CaseOrigin[] = ['boundary', 'constant', 'random', 'user', 'exhaustive'];
const UNIT_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const DECIMAL_INTEGER = /^-?\d+$/;
const FLOAT_TEXT = /^(?:NaN|-?Infinity|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

export function fail(path: string, expected: string): never {
  throw new SchemaError(`${path}: expected ${expected}`);
}

export function isObject(json: unknown): json is Record<string, unknown> {
  return typeof json === 'object' && json !== null && !Array.isArray(json);
}

/** Returns the object, rejecting missing required fields and unknown ones. */
export function fieldsOf(json: unknown, path: string, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!isObject(json)) {
    fail(path, 'an object');
  }
  for (const name of required) {
    if (!Object.hasOwn(json, name)) {
      fail(`${path}.${name}`, 'a value');
    }
  }
  for (const name of Object.keys(json)) {
    if (!required.includes(name) && !optional.includes(name)) {
      throw new SchemaError(`${path}.${name}: unknown field`);
    }
  }
  return json;
}

export function text(json: unknown, path: string): string {
  return typeof json === 'string' ? json : fail(path, 'a string');
}

export function filled(json: unknown, path: string): string {
  const value = text(json, path);
  return value.trim() === '' ? fail(path, 'a non-empty string') : value;
}

export function matching(json: unknown, path: string, pattern: RegExp): string {
  const value = text(json, path);
  return pattern.test(value) ? value : fail(path, `a string matching ${pattern}`);
}

function finite(json: unknown, path: string): number {
  return typeof json === 'number' && Number.isFinite(json) ? json : fail(path, 'a finite number');
}

function flag(json: unknown, path: string): boolean {
  return typeof json === 'boolean' ? json : fail(path, 'true or false');
}

function onlyTrue(json: unknown, path: string): true {
  return json === true ? true : fail(path, 'true');
}

export function choice<T extends string>(json: unknown, path: string, choices: readonly T[]): T {
  return choices.find((candidate) => candidate === json) ?? fail(path, `one of ${choices.join(', ')}`);
}

export function listOf<T>(json: unknown, path: string, item: (json: unknown, path: string) => T): T[] {
  if (!Array.isArray(json)) {
    fail(path, 'an array');
  }
  return json.map((element: unknown, index) => item(element, `${path}[${index}]`));
}

function pairOf<A, B>(
  json: unknown,
  path: string,
  first: (json: unknown, path: string) => A,
  second: (json: unknown, path: string) => B,
): [A, B] {
  if (!Array.isArray(json) || json.length !== 2) {
    fail(path, 'a pair');
  }
  return [first(json[0], `${path}[0]`), second(json[1], `${path}[1]`)];
}

export function unique(names: string[], path: string): void {
  if (new Set(names).size !== names.length) {
    fail(path, 'distinct names');
  }
}

/** Whether the type may be a `dict` key or a `set` element. */
function isKeyType(decl: TypeDecl): boolean {
  switch (decl.kind) {
    case 'string':
    case 'int':
    case 'bigint':
    case 'bool':
    case 'literal':
      return true;
    case 'tuple':
      return decl.items.every(isKeyType);
    case 'union':
      return decl.anyOf.every(isKeyType);
    default:
      return false;
  }
}

function keyType(json: unknown, path: string): TypeDecl {
  const decl = typeAt(json, path);
  return isKeyType(decl) ? decl : fail(path, 'a type that can be a key');
}

function recordField(json: unknown, path: string): RecordField {
  const raw = fieldsOf(json, path, ['name', 'type'], ['optional']);
  const field: RecordField = { name: text(raw['name'], `${path}.name`), type: typeAt(raw['type'], `${path}.type`) };
  if (raw['optional'] !== undefined) {
    field.optional = flag(raw['optional'], `${path}.optional`);
  }
  return field;
}

function typeAt(json: unknown, path: string): TypeDecl {
  if (!isObject(json)) {
    fail(path, 'a type declaration');
  }
  const kind = json['kind'];
  switch (kind) {
    case 'null':
    case 'undefined':
    case 'bool':
    case 'float':
    case 'string':
      fieldsOf(json, path, ['kind']);
      return { kind };
    case 'int': {
      const raw = fieldsOf(json, path, ['kind'], ['min', 'max']);
      const decl: TypeDecl = { kind };
      if (raw['min'] !== undefined) {
        decl.min = finite(raw['min'], `${path}.min`);
      }
      if (raw['max'] !== undefined) {
        decl.max = finite(raw['max'], `${path}.max`);
      }
      return decl.min !== undefined && decl.max !== undefined && decl.min > decl.max
        ? fail(`${path}.min`, 'at most max')
        : decl;
    }
    case 'bigint': {
      const raw = fieldsOf(json, path, ['kind'], ['min', 'max']);
      const decl: TypeDecl = { kind };
      if (raw['min'] !== undefined) {
        decl.min = matching(raw['min'], `${path}.min`, DECIMAL_INTEGER);
      }
      if (raw['max'] !== undefined) {
        decl.max = matching(raw['max'], `${path}.max`, DECIMAL_INTEGER);
      }
      return decl.min !== undefined && decl.max !== undefined && BigInt(decl.min) > BigInt(decl.max)
        ? fail(`${path}.min`, 'at most max')
        : decl;
    }
    case 'bytes': {
      const raw = fieldsOf(json, path, ['kind'], ['mutable']);
      return raw['mutable'] === undefined ? { kind } : { kind, mutable: onlyTrue(raw['mutable'], `${path}.mutable`) };
    }
    case 'list': {
      const raw = fieldsOf(json, path, ['kind', 'items'], ['tuple']);
      const decl: TypeDecl = { kind, items: typeAt(raw['items'], `${path}.items`) };
      if (raw['tuple'] !== undefined) {
        decl.tuple = onlyTrue(raw['tuple'], `${path}.tuple`);
      }
      return decl;
    }
    case 'tuple': {
      const raw = fieldsOf(json, path, ['kind', 'items']);
      return { kind, items: listOf(raw['items'], `${path}.items`, typeAt) };
    }
    case 'record': {
      const raw = fieldsOf(json, path, ['kind', 'fields']);
      const fields = listOf(raw['fields'], `${path}.fields`, recordField);
      unique(fields.map((field) => field.name), `${path}.fields`);
      return { kind, fields };
    }
    case 'object': {
      const raw = fieldsOf(json, path, ['kind', 'values']);
      return { kind, values: typeAt(raw['values'], `${path}.values`) };
    }
    case 'dict': {
      const raw = fieldsOf(json, path, ['kind', 'keys', 'values', 'ordered']);
      return {
        kind,
        keys: keyType(raw['keys'], `${path}.keys`),
        values: typeAt(raw['values'], `${path}.values`),
        ordered: flag(raw['ordered'], `${path}.ordered`),
      };
    }
    case 'set': {
      const raw = fieldsOf(json, path, ['kind', 'items'], ['frozen']);
      const decl: TypeDecl = { kind, items: keyType(raw['items'], `${path}.items`) };
      if (raw['frozen'] !== undefined) {
        decl.frozen = onlyTrue(raw['frozen'], `${path}.frozen`);
      }
      return decl;
    }
    case 'literal': {
      const value = fieldsOf(json, path, ['kind', 'value'])['value'];
      if (typeof value !== 'string' && typeof value !== 'boolean' && typeof value !== 'number') {
        fail(`${path}.value`, 'a string, number or boolean');
      }
      return { kind, value };
    }
    case 'union': {
      const raw = fieldsOf(json, path, ['kind', 'anyOf']);
      const anyOf = listOf(raw['anyOf'], `${path}.anyOf`, typeAt);
      return anyOf.length >= 2 ? { kind, anyOf } : fail(`${path}.anyOf`, 'at least two types');
    }
    default:
      return fail(`${path}.kind`, 'a known kind');
  }
}

/** Parses a `TypeDecl`. */
export function parseType(json: unknown): TypeDecl {
  return typeAt(json, 'type');
}

function nullableType(json: unknown, path: string): TypeDecl | null {
  return json === null ? null : typeAt(json, path);
}

function param(json: unknown, path: string): Param {
  const raw = fieldsOf(json, path, ['name', 'type'], ['optional']);
  const result: Param = { name: filled(raw['name'], `${path}.name`), type: nullableType(raw['type'], `${path}.type`) };
  if (raw['optional'] !== undefined) {
    result.optional = onlyTrue(raw['optional'], `${path}.optional`);
  }
  return result;
}

function target(json: unknown, path: string): Target {
  const raw = fieldsOf(json, path, ['name', 'file', 'params', 'returns']);
  return {
    name: filled(raw['name'], `${path}.name`),
    file: filled(raw['file'], `${path}.file`),
    params: listOf(raw['params'], `${path}.params`, param),
    returns: nullableType(raw['returns'], `${path}.returns`),
  };
}

export function decision(json: unknown, path: string): Decision {
  if (!isObject(json)) {
    fail(path, 'a decision');
  }
  const kind = json['kind'];
  switch (kind) {
    case 'coverage-exclude': {
      const raw = fieldsOf(json, path, ['kind', 'target', 'file', 'lines', 'reason']);
      return {
        kind,
        target: filled(raw['target'], `${path}.target`),
        file: filled(raw['file'], `${path}.file`),
        lines: listOf(raw['lines'], `${path}.lines`, finite),
        reason: filled(raw['reason'], `${path}.reason`),
      };
    }
    case 'unrepresentable-exclude': {
      const raw = fieldsOf(json, path, ['kind', 'target', 'reason']);
      return { kind, target: filled(raw['target'], `${path}.target`), reason: filled(raw['reason'], `${path}.reason`) };
    }
    case 'float-tolerance': {
      const raw = fieldsOf(json, path, ['kind', 'target', 'relative', 'reason']);
      const relative = finite(raw['relative'], `${path}.relative`);
      return {
        kind,
        target: filled(raw['target'], `${path}.target`),
        relative: relative >= 0 ? relative : fail(`${path}.relative`, 'a number of at least 0'),
        reason: filled(raw['reason'], `${path}.reason`),
      };
    }
    case 'mask': {
      const raw = fieldsOf(json, path, ['kind', 'target', 'field', 'pattern', 'reason']);
      const pattern = filled(raw['pattern'], `${path}.pattern`);
      try {
        new RegExp(pattern, 'gu');
      } catch (error: unknown) {
        throw new SchemaError(`${path}.pattern: not a regular expression`, { cause: error });
      }
      return {
        kind,
        target: filled(raw['target'], `${path}.target`),
        field: choice(raw['field'], `${path}.field`, MASK_FIELDS),
        pattern,
        reason: filled(raw['reason'], `${path}.reason`),
      };
    }
    case 'dependency': {
      const raw = fieldsOf(json, path, ['kind', 'name', 'version', 'reason']);
      return {
        kind,
        name: filled(raw['name'], `${path}.name`),
        version: matching(raw['version'], `${path}.version`, EXACT_VERSION),
        reason: filled(raw['reason'], `${path}.reason`),
      };
    }
    default:
      return fail(`${path}.kind`, 'a known kind');
  }
}

/** Parses the content of `unit.json`. */
export function parseUnit(json: unknown): Unit {
  const raw = fieldsOf(json, 'unit', ['schema', 'unit', 'language', 'source', 'targets', 'decisions']);
  if (raw['schema'] !== 1) {
    fail('unit.schema', '1');
  }
  const source = fieldsOf(raw['source'], 'unit.source', ['root', 'files']);
  const files = listOf(source['files'], 'unit.source.files', filled);
  const targets = listOf(raw['targets'], 'unit.targets', target);
  unique(targets.map((entry) => entry.name), 'unit.targets');
  for (const entry of targets) {
    if (!files.includes(entry.file)) {
      fail(`unit.targets: ${entry.name}.file`, 'one of source.files');
    }
  }
  const decisions = listOf(raw['decisions'], 'unit.decisions', decision);
  // A decision about no target would be copied into the verdict and do nothing.
  const names = new Set(targets.map((entry) => entry.name));
  for (const [index, entry] of decisions.entries()) {
    if ('target' in entry && !names.has(entry.target)) {
      fail(`unit.decisions[${index}].target`, 'the name of a target');
    }
  }
  return {
    schema: 1,
    unit: matching(raw['unit'], 'unit.unit', UNIT_NAME),
    language: choice(raw['language'], 'unit.language', LANGUAGES),
    source: { root: filled(source['root'], 'unit.source.root'), files },
    targets,
    decisions,
  };
}

function codeUnit(json: unknown, path: string): number {
  return typeof json === 'number' && Number.isInteger(json) && json >= 0 && json <= 0xffff
    ? json
    : fail(path, 'a UTF-16 code unit');
}

function encodedAt(json: unknown, path: string): Encoded {
  if (json === null || typeof json === 'boolean' || typeof json === 'string') {
    return json;
  }
  if (typeof json === 'number') {
    return finite(json, path);
  }
  if (Array.isArray(json)) {
    return listOf(json, path, encodedAt);
  }
  if (!isObject(json)) {
    fail(path, 'an encoded value');
  }
  const [tag, ...rest] = Object.keys(json);
  if (tag === undefined || rest.length > 0) {
    fail(path, 'exactly one tag');
  }
  const body = json[tag];
  const at = `${path}.${tag}`;
  switch (tag) {
    case '$utf16':
      return { $utf16: listOf(body, at, codeUnit) };
    case '$float':
      return { $float: matching(body, at, FLOAT_TEXT) };
    case '$bigint':
      return { $bigint: matching(body, at, DECIMAL_INTEGER) };
    case '$undefined':
      return { $undefined: onlyTrue(body, at) };
    case '$bytes':
      return { $bytes: matching(body, at, BASE64) };
    case '$tuple':
      return { $tuple: listOf(body, at, encodedAt) };
    case '$object':
      return { $object: listOf(body, at, (entry, where) => pairOf(entry, where, text, encodedAt)) };
    case '$dict':
      return { $dict: listOf(body, at, (entry, where) => pairOf(entry, where, encodedAt, encodedAt)) };
    case '$set':
      return { $set: listOf(body, at, encodedAt) };
    default:
      return fail(path, 'a known tag');
  }
}

/** An argument slot: the only place where an omitted argument may appear. */
function argument(json: unknown, path: string): Encoded {
  if (isObject(json) && Object.hasOwn(json, '$omitted')) {
    return { $omitted: onlyTrue(fieldsOf(json, path, ['$omitted'])['$omitted'], `${path}.$omitted`) };
  }
  return encodedAt(json, path);
}

function step(json: unknown, path: string): string | number {
  return typeof json === 'string' || typeof json === 'number' ? json : fail(path, 'a name or an index');
}

function valuePath(json: unknown, path: string): ValuePath {
  return listOf(json, path, step);
}

function thrownClass(json: unknown, path: string): ThrownClass {
  const raw = fieldsOf(json, path, ['name'], ['module', 'file', 'end', 'hidden', 'lossy', 'lost']);
  const found: ThrownClass = { name: text(raw['name'], `${path}.name`) };
  if (raw['module'] !== undefined) {
    found.module = text(raw['module'], `${path}.module`);
  }
  if (raw['file'] !== undefined) {
    found.file = text(raw['file'], `${path}.file`);
  }
  if (raw['end'] !== undefined) {
    const end = raw['end'];
    found.end = typeof end === 'number' && Number.isSafeInteger(end) ? end : fail(`${path}.end`, 'a position');
  }
  if (raw['hidden'] !== undefined) {
    found.hidden = onlyTrue(raw['hidden'], `${path}.hidden`);
  }
  if (raw['lossy'] !== undefined) {
    found.lossy = onlyTrue(raw['lossy'], `${path}.lossy`);
  }
  if (raw['lost'] !== undefined) {
    found.lost = listOf(raw['lost'], `${path}.lost`, text);
  }
  return found;
}

function ownProperty(json: unknown, path: string): OwnProperty {
  const raw = fieldsOf(json, path, ['name'], ['value', 'hidden', 'opaque']);
  const found: OwnProperty = { name: text(raw['name'], `${path}.name`) };
  if (raw['value'] !== undefined) {
    found.value = encodedAt(raw['value'], `${path}.value`);
  }
  if (raw['hidden'] !== undefined) {
    found.hidden = onlyTrue(raw['hidden'], `${path}.hidden`);
  }
  if (raw['opaque'] !== undefined) {
    found.opaque = onlyTrue(raw['opaque'], `${path}.opaque`);
  }
  return found;
}

function observedError(json: unknown, path: string): ObservedError {
  const raw = fieldsOf(json, path, ['kind', 'message'], ['thrown', 'partial', 'class', 'own']);
  const error: ObservedError = {
    kind: raw['kind'] === null ? null : text(raw['kind'], `${path}.kind`),
    message: text(raw['message'], `${path}.message`),
  };
  if (raw['thrown'] !== undefined) {
    error.thrown = encodedAt(raw['thrown'], `${path}.thrown`);
  }
  if (raw['partial'] !== undefined) {
    error.partial = encodedAt(raw['partial'], `${path}.partial`);
  }
  if (raw['class'] !== undefined) {
    error.class = thrownClass(raw['class'], `${path}.class`);
  }
  if (raw['own'] !== undefined) {
    error.own = listOf(raw['own'], `${path}.own`, ownProperty);
  }
  return error;
}

function observation(json: unknown, path: string): Observation {
  if (!isObject(json)) {
    fail(path, 'an observation');
  }
  const ok = flag(json['ok'], `${path}.ok`);
  if (Object.hasOwn(json, 'unsupported')) {
    const raw = fieldsOf(json, path, ['ok', 'unsupported']);
    return ok ? fail(`${path}.ok`, 'false') : { ok, unsupported: text(raw['unsupported'], `${path}.unsupported`) };
  }
  const stopped = (['timeout', 'crash', 'ended'] as const).find((key) => Object.hasOwn(json, key));
  const outcome = ok ? 'value' : (stopped ?? 'error');
  const extra = outcome === 'error' ? ['limit'] : outcome === 'timeout' ? ['skipped'] : [];
  const optional = ['argsAfter', 'identity', 'stdout', 'stderr', 'promise', ...extra];
  const raw = fieldsOf(json, path, ['ok', outcome], optional);
  const result: Observation = { ok };
  if (outcome === 'value') {
    result.value = encodedAt(raw['value'], `${path}.value`);
  } else if (outcome === 'timeout') {
    result.timeout = onlyTrue(raw['timeout'], `${path}.timeout`);
  } else if (outcome === 'crash' || outcome === 'ended') {
    result[outcome] = text(raw[outcome], `${path}.${outcome}`);
  } else {
    result.error = observedError(raw['error'], `${path}.error`);
  }
  if (raw['skipped'] !== undefined) {
    result.skipped = onlyTrue(raw['skipped'], `${path}.skipped`);
  }
  if (raw['limit'] !== undefined) {
    result.limit = onlyTrue(raw['limit'], `${path}.limit`);
  }
  if (raw['promise'] !== undefined) {
    result.promise = onlyTrue(raw['promise'], `${path}.promise`);
  }
  if (raw['argsAfter'] !== undefined) {
    result.argsAfter = listOf(raw['argsAfter'], `${path}.argsAfter`, argument);
  }
  if (raw['identity'] !== undefined) {
    result.identity = listOf(raw['identity'], `${path}.identity`, (entry, where) =>
      pairOf(entry, where, valuePath, (from, at) => (from === null ? null : valuePath(from, at))),
    );
  }
  if (raw['stdout'] !== undefined) {
    result.stdout = matching(raw['stdout'], `${path}.stdout`, BASE64);
  }
  if (raw['stderr'] !== undefined) {
    result.stderr = matching(raw['stderr'], `${path}.stderr`, BASE64);
  }
  return result;
}

/**
 * The shape of an observation as it arrives from a runner.
 *
 * @throws SchemaError when it is not one.
 */
export function parseObservation(json: unknown): Observation {
  return observation(json, 'observation');
}

/** Parses one line of a unit's `cases.jsonl`. */
export function parseCase(json: unknown): Case {
  const raw = fieldsOf(json, 'case', ['id', 'target', 'args', 'origin', 'expect']);
  const name = filled(raw['target'], 'case.target');
  const id = text(raw['id'], 'case.id');
  if (!id.startsWith(`${name}-`) || !/^\d{4,}$/.test(id.slice(name.length + 1))) {
    fail('case.id', '<target>-<number of at least four digits>');
  }
  return {
    id,
    target: name,
    args: listOf(raw['args'], 'case.args', argument),
    origin: choice(raw['origin'], 'case.origin', ORIGINS),
    expect: observation(raw['expect'], 'case.expect'),
  };
}

/** Lists the places of a unit whose type is still `null`. */
export function missingTypes(unit: Unit): string[] {
  return unit.targets.flatMap((entry, index) => {
    const missing = entry.params.flatMap((item, position) =>
      item.type === null ? [`targets[${index}].params[${position}].type`] : [],
    );
    return entry.returns === null ? [...missing, `targets[${index}].returns`] : missing;
  });
}

/** An array element type, parenthesized where `[]` would otherwise bind too tightly. */
function elementType(decl: TypeDecl): string {
  const rendered = tsTypeOf(decl);
  return decl.kind === 'union' || (decl.kind === 'list' && decl.tuple) ? `(${rendered})` : rendered;
}

/** Renders the TypeScript type a port receives or returns for the declaration. */
export function tsTypeOf(decl: TypeDecl): string {
  switch (decl.kind) {
    case 'null':
    case 'undefined':
    case 'string':
    case 'bigint':
      return decl.kind;
    case 'bool':
      return 'boolean';
    case 'int':
    case 'float':
      return 'number';
    case 'bytes':
      return 'Uint8Array';
    case 'list':
      return `${decl.tuple ? 'readonly ' : ''}${elementType(decl.items)}[]`;
    case 'tuple':
      return `[${decl.items.map(tsTypeOf).join(', ')}]`;
    case 'record': {
      const fields = decl.fields.map((field) => {
        const name = /^[A-Za-z_$][\w$]*$/.test(field.name) ? field.name : JSON.stringify(field.name);
        return `${name}${field.optional ? '?' : ''}: ${tsTypeOf(field.type)}`;
      });
      return fields.length === 0 ? 'Record<string, never>' : `{ ${fields.join('; ')} }`;
    }
    case 'object':
      return `Record<string, ${tsTypeOf(decl.values)}>`;
    case 'dict':
      return `Map<${tsTypeOf(decl.keys)}, ${tsTypeOf(decl.values)}>`;
    case 'set':
      return `Set<${tsTypeOf(decl.items)}>`;
    case 'literal':
      return JSON.stringify(decl.value);
    case 'union':
      return decl.anyOf.map(tsTypeOf).join(' | ');
    default:
      return fail('type.kind', 'a known kind');
  }
}

/** Whether a value of the type can be changed in place, so that its identity matters. */
export function isMutable(decl: TypeDecl): boolean {
  switch (decl.kind) {
    case 'list':
      return !decl.tuple;
    case 'record':
    case 'object':
    case 'dict':
      return true;
    case 'set':
      return !decl.frozen;
    case 'bytes':
      return decl.mutable === true;
    case 'union':
      return decl.anyOf.some(isMutable);
    default:
      return false;
  }
}
