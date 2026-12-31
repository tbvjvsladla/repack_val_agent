// Which class a thrown error of a JavaScript original is an instance of (references/engine.md section 4).
import { Session } from 'node:inspector';
import type { Probes } from '../protocol.ts';
import type { ThrownClass } from '../schema.ts';

/** One source file of the original as it is loaded. */
export interface Loaded {
  file: string;
  text: string;
  probes: Probes | undefined;
}

// All taken before the original is loaded, which may replace any of them.
const ERRORS = new Map<unknown, string>(
  Object.getOwnPropertyNames(globalThis)
    .filter((name) => /(?:Error|Exception)$/.test(name))
    .map((name) => [Reflect.get(globalThis, name), name]),
);
const functionText = Function.prototype.toString;
const { getOwnPropertyDescriptor, getPrototypeOf } = Object;

/** A message of the debugger, whose reply comes before `post` returns. */
function ask<T>(session: Session, method: string, params: object = {}): T {
  let reply: { error: Error | null; result: unknown } | undefined;
  session.post(method, params, (error, result) => {
    reply = { error, result };
  });
  if (reply === undefined || reply.error !== null) {
    throw new Error(`the inspector did not answer ${method}`, { cause: reply?.error });
  }
  return reply.result as T;
}

/**
 * The debugger, with an object it can read that holds the function it is asked about. The object is made when
 * this module is loaded: code evaluated during a call would count as code the call ran.
 */
function debug(): { session: Session; holder: { made?: Function }; objectId: string; scripts: Map<string, string> } {
  const session = new Session();
  session.connect();
  const scripts = new Map<string, string>();
  session.on('Debugger.scriptParsed', ({ params }) => scripts.set(params.scriptId, params.url));
  const holder: { made?: Function } = {};
  Reflect.set(globalThis, '__tsrepack_class', holder);
  const { result } = ask<{ result: { objectId: string } }>(session, 'Runtime.evaluate', { expression: '__tsrepack_class' });
  Reflect.deleteProperty(globalThis, '__tsrepack_class');
  return { session, holder, objectId: result.objectId, scripts };
}

const inspector = debug();

interface Location {
  scriptId: string;
  lineNumber: number;
  columnNumber: number;
}

type Properties = {
  result: { name: string; value?: { objectId?: string } }[];
  internalProperties?: { name: string; value: { value: Location } }[];
};

/** Where the runtime says a function is written, with the URL of its script. */
function placeOf(made: Function): (Location & { url: string }) | undefined {
  const { session, holder, objectId, scripts } = inspector;
  holder.made = made;
  try {
    const properties = ask<Properties>(session, 'Runtime.getProperties', { objectId, ownProperties: true });
    const shown = properties.result.find(({ name }) => name === 'made')?.value?.objectId;
    const { internalProperties } = ask<Properties>(session, 'Runtime.getProperties', { objectId: shown });
    const at = internalProperties?.find(({ name }) => name === '[[FunctionLocation]]')?.value.value;
    if (at === undefined) {
      return undefined;
    }
    if (!scripts.has(at.scriptId)) {
      // Enabling names every script there is; nothing stays enabled during the calls.
      ask(session, 'Debugger.enable');
      ask(session, 'Debugger.disable');
    }
    const url = scripts.get(at.scriptId);
    return url === undefined ? undefined : { ...at, url };
  } finally {
    delete holder.made;
  }
}

/** The offset of a line and column as the runtime counts them. */
function offsetOf(text: string, line: number, column: number): number {
  const breaks = /\r\n|[\n\r\u2028\u2029]/g;
  for (let passed = 0; passed < line; passed += 1) {
    breaks.exec(text);
  }
  return breaks.lastIndex + column;
}

/** The offset in the text as written of an offset in the loaded text, or null inside added text. */
export function written(source: Loaded, offset: number): number | null {
  let added = 0;
  for (const [from, to] of source.probes?.inserted ?? []) {
    if (offset >= from && offset < to) {
      return null;
    }
    added += to <= offset ? to - from : 0;
  }
  return offset - added;
}

/**
 * The built-in class of an error Node makes: it has a prototype of its own under that class's, which gives the
 * class as its constructor, and the error an `ERR_` code.
 */
function classOfNode(thrown: Error, prototype: object): string | undefined {
  const parent = getPrototypeOf(prototype) as object | null;
  const made = getOwnPropertyDescriptor(prototype, 'constructor');
  const above: unknown = parent === null ? undefined : getOwnPropertyDescriptor(parent, 'constructor')?.value;
  const code: unknown = getOwnPropertyDescriptor(thrown, 'code')?.value;
  const given = made !== undefined && (made.get !== undefined || made.value === above);
  return given && typeof code === 'string' && code.startsWith('ERR_') ? ERRORS.get(above) : undefined;
}

/**
 * The class an error is an instance of: a built-in one, the place in a source file that writes it, or else only
 * its name. `files` are the loaded sources by the URL and the path of their scripts.
 */
export function classOf(thrown: Error, files: Map<string, Loaded>): ThrownClass {
  const prototype = getPrototypeOf(thrown) as object | null;
  if (prototype === null) {
    return { name: '', hidden: true };
  }
  const own: unknown = getOwnPropertyDescriptor(prototype, 'constructor')?.value;
  const builtin = ERRORS.get(own);
  const known = builtin !== undefined && (own as ErrorConstructor).prototype === prototype ? builtin : classOfNode(thrown, prototype);
  if (known !== undefined) {
    return { name: known, module: 'builtins' };
  }
  if (typeof own !== 'function' || own.prototype !== prototype) {
    return { name: '', hidden: true };
  }
  const name = String(own.name);
  const text: string = functionText.call(own);
  const place = placeOf(own);
  if (place === undefined) {
    return { name, hidden: true };
  }
  const source = files.get(place.url);
  if (source === undefined) {
    return { name };
  }
  // The runtime places a function inside its text, so the text that holds the place is its declaration.
  const at = offsetOf(source.text, place.lineNumber, place.columnNumber);
  const start = source.text.lastIndexOf(text, at);
  const last = start < 0 || at >= start + text.length ? null : written(source, start + text.length - 1);
  return last === null ? { name, hidden: true } : { name, file: source.file, end: last + 1 };
}
