// Turns one call of a function into an observation (references/engine.md sections 2.3 and 4).
import type { Encoded, Observation, ObservedError, Target, ThrownClass, TypeDecl, ValuePath } from '../schema.ts';
import { isMutable } from '../schema.ts';
import { canonical, decode, encode, encodeAfter, UnsupportedValueError } from '../values.ts';
import { ownProperties } from './own.ts';

export type Callee = (...args: unknown[]) => unknown;

export interface Invocation {
  target: Target;
  callee: Callee;
  args: Encoded[];
  /** Leave out trailing omitted arguments, as a caller of the original would. */
  dropOmitted: boolean;
  /** Report the `partial` property of a thrown error. */
  partial: boolean;
  /** The class of a thrown `Error`, which only the recorder of an original asks for. */
  classOf?: (thrown: Error) => ThrownClass;
  /** Puts back the built-ins the code replaced and names them; the empty string when none were. */
  check?: () => string;
}

export interface Outcome {
  observation: Observation;
  /** The value the function threw, if it did. */
  thrown: { value: unknown } | null;
}

const isOmitted = (arg: Encoded): boolean => typeof arg === 'object' && arg !== null && '$omitted' in arg;

function unsupported(error: unknown, path: string): Observation {
  if (!(error instanceof UnsupportedValueError)) {
    throw error;
  }
  const inner = error.path === '' ? path : `${path}${error.path}`;
  return { ok: false, unsupported: `${inner}: ${error.reason}` };
}

/** Encodes every argument with `write`; on failure names the argument. */
function encodeArgs(
  invocation: Invocation,
  values: unknown[],
  write: (value: unknown, decl: TypeDecl, index: number) => Encoded,
): { encoded: Encoded[] } | { failure: Observation } {
  const encoded: Encoded[] = [];
  for (const [index, arg] of invocation.args.entries()) {
    const decl = invocation.target.params[index]?.type;
    if (isOmitted(arg)) {
      encoded.push(arg);
      continue;
    }
    try {
      encoded.push(write(values[index], decl as TypeDecl, index));
    } catch (error: unknown) {
      return { failure: unsupported(error, `args[${index}]`) };
    }
  }
  return { encoded };
}

/** The declaration a union value belongs to: the first member that can express it, within its range first. */
function armOf(value: unknown, decl: TypeDecl): TypeDecl {
  if (decl.kind !== 'union') {
    return decl;
  }
  // What a call left in an argument may be outside the range of every member.
  for (const write of [encode, encodeAfter]) {
    for (const member of decl.anyOf) {
      try {
        write(value, member);
      } catch (error: unknown) {
        if (error instanceof UnsupportedValueError) {
          continue;
        }
        throw error;
      }
      return armOf(value, member);
    }
  }
  return decl;
}

/** Visits every changeable object reachable from a value, in the order of its encoding. */
function walk(value: unknown, declared: TypeDecl, path: ValuePath, visit: (item: object, path: ValuePath) => void): void {
  const decl = armOf(value, declared);
  if (typeof value !== 'object' || value === null) {
    return;
  }
  if (isMutable(decl)) {
    visit(value, path);
  }
  const step = (item: unknown, type: TypeDecl, key: string | number): void => walk(item, type, [...path, key], visit);
  if (decl.kind === 'list') {
    (value as unknown[]).forEach((item, index) => step(item, decl.items, index));
  } else if (decl.kind === 'tuple') {
    decl.items.forEach((type, index) => step((value as unknown[])[index], type, index));
  } else if (decl.kind === 'object') {
    for (const [name, item] of Object.entries(value)) {
      step(item, decl.values, name);
    }
  } else if (decl.kind === 'record') {
    for (const [name, item] of Object.entries(value)) {
      const field = decl.fields.find((candidate) => candidate.name === name);
      if (field !== undefined) {
        step(item, field.type, name);
      }
    }
  } else if (decl.kind === 'dict') {
    for (const [key, item] of value as Map<unknown, unknown>) {
      step(item, decl.values, canonical(encodeAfter(key, decl.keys)));
    }
  }
}

function walkArgs(invocation: Invocation, values: unknown[], visit: (item: object, path: ValuePath) => void): void {
  invocation.target.params.forEach((param, index) => {
    if (param.type !== null && !isOmitted(invocation.args[index] as Encoded)) {
      walk(values[index], param.type, ['args', index], visit);
    }
  });
}

/** Which objects reachable after the call were at which place before it. */
function identityOf(
  invocation: Invocation,
  values: unknown[],
  before: Map<object, ValuePath>,
  returned: { value: unknown } | null,
): [ValuePath, ValuePath | null][] {
  const found: [ValuePath, ValuePath | null][] = [];
  const at = new Map<string, object>(Array.from(before, ([item, path]) => [JSON.stringify(path), item]));
  walkArgs(invocation, values, (item, path) => {
    if (at.get(JSON.stringify(path)) !== item) {
      found.push([path, before.get(item) ?? null]);
    }
  });
  if (returned !== null) {
    walk(returned.value, invocation.target.returns as TypeDecl, ['value'], (item, path) => {
      const origin = before.get(item);
      if (origin !== undefined) {
        found.push([path, origin]);
      }
    });
  }
  const key = ([path]: [ValuePath, ValuePath | null]): string => JSON.stringify(path);
  return found.sort((left, right) => (key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0));
}

/** Encodes a thrown value, for which there is no declaration. */
function encodeThrown(value: unknown, ancestors = new Set<unknown>()): Encoded {
  if (ancestors.has(value)) {
    throw new UnsupportedValueError('', 'circular reference');
  }
  const inside = new Set([...ancestors, value]);
  const item = (element: unknown): Encoded => encodeThrown(element, inside);
  if (Array.isArray(value)) {
    return value.map(item);
  }
  if (value instanceof Map) {
    return { $dict: Array.from(value, ([key, element]): [Encoded, Encoded] => [item(key), item(element)]) };
  }
  if (value instanceof Set) {
    return { $set: Array.from(value, item).sort((a, b) => (canonical(a) < canonical(b) ? -1 : 1)) };
  }
  if (value instanceof Uint8Array) {
    return encode(value, { kind: 'bytes' });
  }
  switch (typeof value) {
    case 'string':
      return encode(value, { kind: 'string' });
    case 'boolean':
      return value;
    case 'number':
      return encode(value, { kind: Number.isSafeInteger(value) && !Object.is(value, -0) ? 'int' : 'float' });
    case 'bigint':
      return { $bigint: value.toString() };
    case 'undefined':
      return { $undefined: true };
    case 'object': {
      if (value === null) {
        return null;
      }
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype === Object.prototype || prototype === null) {
        return { $object: Object.entries(value).map(([name, element]) => [name, item(element)]) };
      }
      throw new UnsupportedValueError('', 'a class instance');
    }
    default:
      throw new UnsupportedValueError('', `a ${typeof value}`);
  }
}

function errorOf(invocation: Invocation, thrown: unknown): ObservedError {
  if (!(thrown instanceof Error)) {
    return { kind: null, message: '', thrown: encodeThrown(thrown) };
  }
  const error: ObservedError = { kind: String(thrown.name), message: String(thrown.message) };
  error.own = ownProperties(thrown, (value) => encodeThrown(value));
  if (invocation.classOf !== undefined) {
    error.class = invocation.classOf(thrown);
  }
  if (invocation.partial && 'partial' in thrown) {
    error.partial = encode(thrown.partial, invocation.target.returns as TypeDecl);
  }
  return error;
}

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === 'object' || typeof value === 'function') &&
  value !== null &&
  'then' in value &&
  typeof value.then === 'function';

/** Runs the function while collecting what it writes to stdout and stderr. */
async function captured(run: () => unknown): Promise<{
  result: { value: unknown } | null;
  thrown: { value: unknown } | null;
  /** The function returned a thenable, which was then awaited. */
  promise: boolean;
  stdout: Buffer;
  stderr: Buffer;
}> {
  const chunks: Buffer[][] = [[], []];
  const streams = [process.stdout, process.stderr];
  const writes = streams.map((stream) => stream.write);
  streams.forEach((stream, index) => {
    stream.write = (chunk: string | Uint8Array, encoding?: unknown, callback?: unknown): boolean => {
      const bytes =
        typeof chunk === 'string'
          ? Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8')
          : Buffer.from(chunk);
      chunks[index]?.push(bytes);
      const done = typeof encoding === 'function' ? encoding : callback;
      if (typeof done === 'function') {
        process.nextTick(done as () => void);
      }
      return true;
    };
  });
  let result: { value: unknown } | null = null;
  let thrown: { value: unknown } | null = null;
  let promise = false;
  try {
    const value = run();
    promise = isThenable(value);
    result = { value: promise ? await value : value };
  } catch (error: unknown) {
    thrown = { value: error };
  } finally {
    streams.forEach((stream, index) => {
      stream.write = writes[index] as typeof stream.write;
    });
  }
  const [stdout = [], stderr = []] = chunks;
  return { result, thrown, promise, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
}

/** Calls the function with freshly decoded arguments and describes everything it did to them. */
export async function observe(invocation: Invocation): Promise<Outcome> {
  const values = invocation.args.map(decode);
  const before = encodeArgs(invocation, values, encode);
  if ('failure' in before) {
    return { observation: before.failure, thrown: null };
  }
  const objects = new Map<object, ValuePath>();
  walkArgs(invocation, values, (item, path) => {
    if (!objects.has(item)) {
      objects.set(item, path);
    }
  });
  let count = values.length;
  while (invocation.dropOmitted && count > 0 && isOmitted(invocation.args[count - 1] as Encoded)) {
    count -= 1;
  }
  const passed = values.slice(0, count);
  const { result, thrown, promise, stdout, stderr } = await captured(() => invocation.callee(...passed));
  const tampered = (): Outcome | null => {
    const replaced = invocation.check?.() ?? '';
    if (replaced === '') {
      return null;
    }
    const error = { kind: 'ReplacedBuiltin', message: replaced };
    return { observation: { ok: false, error }, thrown };
  };
  // Before anything below runs on the built-ins, and again for what getters of the value may have done.
  const early = tampered();
  if (early !== null) {
    return early;
  }

  const observation: Observation = { ok: thrown === null };
  if (promise) {
    observation.promise = true;
  }
  let path = 'value';
  try {
    if (result !== null) {
      observation.value = encode(result.value, invocation.target.returns as TypeDecl);
    } else {
      path = 'error';
      observation.error = errorOf(invocation, thrown?.value);
    }
  } catch (error: unknown) {
    return { observation: unsupported(error, path), thrown };
  }
  const after = encodeArgs(invocation, values, (value, decl, index) => encodeAfter(value, decl, before.encoded[index]));
  if ('failure' in after) {
    return { observation: after.failure, thrown };
  }
  if (canonical(after.encoded) !== canonical(before.encoded)) {
    observation.argsAfter = after.encoded;
  }
  const identity = identityOf(invocation, values, objects, result);
  if (identity.length > 0) {
    observation.identity = identity;
  }
  if (stdout.length > 0) {
    observation.stdout = stdout.toString('base64');
  }
  if (stderr.length > 0) {
    observation.stderr = stderr.toString('base64');
  }
  return tampered() ?? { observation, thrown };
}
