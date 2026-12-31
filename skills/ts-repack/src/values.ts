// The encoding of values as JSON (references/engine.md section 2.3).
import type { Encoded, TypeDecl } from './schema.ts';

/** A value that the declaration cannot express. */
export class UnsupportedValueError extends Error {
  override name = 'UnsupportedValueError';
  /** Position inside the value, such as `[0].name`; empty for the value itself. */
  readonly path: string;
  readonly reason: string;

  constructor(path: string, reason: string) {
    super(path === '' ? reason : `${path}: ${reason}`);
    this.path = path;
    this.reason = reason;
  }
}

/** The text that identifies an encoded value. */
export function canonical(encoded: Encoded): string {
  return JSON.stringify(encoded);
}

/** Orders two encoded values by their canonical text. */
function byCanonical(left: Encoded, right: Encoded): number {
  const a = canonical(left);
  const b = canonical(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Builds the value an encoding stands for. */
export function decode(encoded: Encoded): unknown {
  if (encoded === null || typeof encoded !== 'object') {
    return encoded;
  }
  if (Array.isArray(encoded)) {
    return encoded.map(decode);
  }
  if ('$utf16' in encoded) {
    return encoded.$utf16.map((unit) => String.fromCharCode(unit)).join('');
  }
  if ('$float' in encoded) {
    return Number(encoded.$float);
  }
  if ('$bigint' in encoded) {
    return BigInt(encoded.$bigint);
  }
  if ('$bytes' in encoded) {
    return new Uint8Array(Buffer.from(encoded.$bytes, 'base64'));
  }
  if ('$tuple' in encoded) {
    return encoded.$tuple.map(decode);
  }
  if ('$object' in encoded) {
    // `fromEntries` defines own properties, so a `__proto__` key stays a key.
    return Object.fromEntries(encoded.$object.map(([name, value]) => [name, decode(value)]));
  }
  if ('$dict' in encoded) {
    return new Map(encoded.$dict.map(([key, value]) => [decode(key), decode(value)]));
  }
  if ('$set' in encoded) {
    return new Set(encoded.$set.map(decode));
  }
  return undefined;
}

/** Encodes a value along its declaration, rejecting anything the declaration does not cover. */
export function encode(value: unknown, decl: TypeDecl): Encoded {
  return encodeAt(value, decl, '', new Set(), true);
}

/**
 * Encodes an argument as a call left it. The declared `min` and `max` are those of the inputs, so they do
 * not hold here. In a union, an arm that takes the value within its range still comes first: a value the
 * call did not change is then written as it was before the call.
 */
export function encodeAfter(value: unknown, decl: TypeDecl): Encoded {
  return encodeAt(value, decl, '', new Set(), false);
}

function reject(path: string, reason: string): never {
  throw new UnsupportedValueError(path, reason);
}

function encodeString(value: string): Encoded {
  if (value.isWellFormed()) {
    return value;
  }
  return { $utf16: Array.from({ length: value.length }, (_, index) => value.charCodeAt(index)) };
}

/** A number that JSON cannot carry exactly is tagged, as is every integral value in a float position. */
function encodeNumber(value: number, inFloatPosition: boolean): Encoded {
  if (Object.is(value, -0)) {
    return { $float: '-0' };
  }
  const plain = Number.isSafeInteger(value)
    ? !inFloatPosition
    : Number.isFinite(value) && !Number.isInteger(value);
  return plain ? value : { $float: String(value) };
}

function encodeInt(value: unknown, decl: TypeDecl & { kind: 'int' }, path: string, ranged: boolean): Encoded {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    reject(path, 'not an integer');
  }
  if (!Number.isSafeInteger(value)) {
    reject(path, 'integer outside the safe range; declare bigint');
  }
  if (ranged && ((decl.min !== undefined && value < decl.min) || (decl.max !== undefined && value > decl.max))) {
    reject(path, 'integer outside the declared min and max');
  }
  return encodeNumber(value, false);
}

function encodeBigint(value: unknown, decl: TypeDecl & { kind: 'bigint' }, path: string, ranged: boolean): Encoded {
  if (typeof value !== 'bigint') {
    reject(path, 'not a bigint');
  }
  if (
    ranged &&
    ((decl.min !== undefined && value < BigInt(decl.min)) || (decl.max !== undefined && value > BigInt(decl.max)))
  ) {
    reject(path, 'bigint outside the declared min and max');
  }
  return { $bigint: value.toString() };
}

function unionArms(decl: TypeDecl): TypeDecl[] {
  return decl.kind === 'union' ? decl.anyOf.flatMap(unionArms) : [decl];
}

function encodeUnion(value: unknown, decl: TypeDecl, path: string, ancestors: Set<object>, ranged: boolean): Encoded {
  if (!ranged) {
    try {
      return encodeUnion(value, decl, path, ancestors, true);
    } catch (error: unknown) {
      if (!(error instanceof UnsupportedValueError)) {
        throw error;
      }
    }
  }
  let arms = unionArms(decl);
  if (typeof value === 'number') {
    // An `int` arm claims the integers it accepts; only then does the encoding say which arm it was.
    const rank = (arm: TypeDecl): number => (arm.kind === 'int' ? 0 : arm.kind === 'float' ? 1 : 2);
    arms = arms.toSorted((left, right) => rank(left) - rank(right));
  }
  let deepest: UnsupportedValueError | undefined;
  for (const arm of arms) {
    try {
      return encodeAt(value, arm, path, ancestors, ranged);
    } catch (error: unknown) {
      if (!(error instanceof UnsupportedValueError)) {
        throw error;
      }
      if (deepest === undefined || error.path.length > deepest.path.length) {
        deepest = error;
      }
    }
  }
  reject(deepest?.path ?? path, `no union member matches (${deepest?.reason ?? 'empty union'})`);
}

function denseArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    reject(path, 'not an array');
  }
  const keys = Object.keys(value);
  if (keys.length !== value.length || keys.some((key, index) => key !== String(index))) {
    reject(path, 'array with holes or extra properties');
  }
  return value;
}

function plainEntries(value: unknown, path: string): [string, unknown][] {
  if (typeof value !== 'object' || value === null) {
    reject(path, 'not an object');
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    reject(path, 'not a plain object');
  }
  const entries = Object.entries(value);
  if (Reflect.ownKeys(value).length !== entries.length) {
    reject(path, 'object with symbol or hidden properties');
  }
  return entries;
}

function encodeRecord(
  value: unknown,
  decl: TypeDecl & { kind: 'record' },
  path: string,
  ancestors: Set<object>,
  ranged: boolean,
): Encoded {
  const entries = plainEntries(value, path);
  const types = new Map(decl.fields.map((field) => [field.name, field.type]));
  const present = new Set(entries.map(([name]) => name));
  for (const field of decl.fields) {
    if (!field.optional && !present.has(field.name)) {
      reject(`${path}.${field.name}`, 'missing field');
    }
  }
  return {
    $object: entries.map(([name, item]) => {
      const type = types.get(name) ?? reject(`${path}.${name}`, 'field not in the declaration');
      return [name, encodeAt(item, type, `${path}.${name}`, ancestors, ranged)];
    }),
  };
}

function encodeContainer(value: unknown, decl: TypeDecl, path: string, ancestors: Set<object>, ranged: boolean): Encoded {
  const item = (element: unknown, type: TypeDecl, step: string): Encoded =>
    encodeAt(element, type, `${path}${step}`, ancestors, ranged);
  switch (decl.kind) {
    case 'list': {
      const items = denseArray(value, path).map((element, index) => item(element, decl.items, `[${index}]`));
      return decl.tuple ? { $tuple: items } : items;
    }
    case 'tuple': {
      const elements = denseArray(value, path);
      if (elements.length !== decl.items.length) {
        reject(path, `tuple of length ${elements.length}, declared ${decl.items.length}`);
      }
      return { $tuple: decl.items.map((type, index) => item(elements[index], type, `[${index}]`)) };
    }
    case 'record':
      return encodeRecord(value, decl, path, ancestors, ranged);
    case 'object':
      return {
        $object: plainEntries(value, path).map(([name, element]) => [name, item(element, decl.values, `.${name}`)]),
      };
    case 'dict': {
      if (!(value instanceof Map) || Object.getPrototypeOf(value) !== Map.prototype) {
        reject(path, 'not a Map');
      }
      const entries = Array.from(value, ([key, element], index): [Encoded, Encoded] => [
        item(key, decl.keys, `[key ${index}]`),
        item(element, decl.values, `[value ${index}]`),
      ]);
      if (!decl.ordered) {
        entries.sort(([left], [right]) => byCanonical(left, right));
      }
      return { $dict: entries };
    }
    case 'set': {
      if (!(value instanceof Set) || Object.getPrototypeOf(value) !== Set.prototype) {
        reject(path, 'not a Set');
      }
      const elements = Array.from(value, (element, index) => item(element, decl.items, `[${index}]`));
      return { $set: elements.sort(byCanonical) };
    }
    default:
      return reject(path, `unknown kind ${decl.kind}`);
  }
}

function encodeAt(value: unknown, decl: TypeDecl, path: string, ancestors: Set<object>, ranged: boolean): Encoded {
  switch (decl.kind) {
    case 'null':
      return value === null ? null : reject(path, 'not null');
    case 'undefined':
      return value === undefined ? { $undefined: true } : reject(path, 'not undefined');
    case 'bool':
      return typeof value === 'boolean' ? value : reject(path, 'not a boolean');
    case 'int':
      return encodeInt(value, decl, path, ranged);
    case 'float':
      return typeof value === 'number' ? encodeNumber(value, true) : reject(path, 'not a number');
    case 'bigint':
      return encodeBigint(value, decl, path, ranged);
    case 'string':
      return typeof value === 'string' ? encodeString(value) : reject(path, 'not a string');
    case 'bytes':
      return value instanceof Uint8Array
        ? { $bytes: Buffer.from(value).toString('base64') }
        : reject(path, 'not a Uint8Array');
    case 'literal':
      if (value !== decl.value) {
        reject(path, `not the literal ${JSON.stringify(decl.value)}`);
      }
      return typeof value === 'string'
        ? encodeString(value)
        : typeof value === 'number'
          ? encodeNumber(value, false)
          : decl.value;
    case 'union':
      return encodeUnion(value, decl, path, ancestors, ranged);
    default: {
      if (typeof value !== 'object' || value === null) {
        reject(path, `not a ${decl.kind}`);
      }
      if (ancestors.has(value)) {
        reject(path, 'circular reference');
      }
      ancestors.add(value);
      try {
        return encodeContainer(value, decl, path, ancestors, ranged);
      } finally {
        ancestors.delete(value);
      }
    }
  }
}
