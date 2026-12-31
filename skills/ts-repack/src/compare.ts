// Comparison of observations (references/engine.md sections 5 and 7.5).
import type { Decision, Encoded, Language, MaskField, Observation, OwnProperty, Target, TypeDecl } from './schema.ts';
import { canonical, decode } from './values.ts';

/** One place where two observations disagree. */
export interface Difference {
  path: string;
  expected: string;
  actual: string;
  reason: string;
}

interface Rules {
  /** Rewrites a string before comparison; the identity unless a mask applies. */
  mask: (text: string) => string;
  /** Relative tolerance for finite reals, absent without a decision. */
  tolerance: number | undefined;
}

const ABSENT = 'absent';

function show(value: Encoded | undefined): string {
  return value === undefined ? ABSENT : canonical(value);
}

/** How much of a long value is shown, and how much of it before the place where two values part. */
const SHOWN = 120;
const BEFORE = 40;

/** The first place where two texts or two runs of bytes are not the same. */
export function partingAt(expected: ArrayLike<unknown>, actual: ArrayLike<unknown>): number {
  let at = 0;
  while (at < expected.length && expected[at] === actual[at]) {
    at += 1;
  }
  return at;
}

/** The part of a text around `at`, with `…` where something is left out. */
export function around(text: string, at: number): string {
  const start = Math.max(0, at - BEFORE);
  const end = start + SHOWN;
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

/** Two values as a short line shows them: long ones around the place where they part, which is named. */
export function apart(expected: string, actual: string): [string, string, string] {
  if (expected.length <= SHOWN && actual.length <= SHOWN) {
    return [expected, actual, ''];
  }
  const at = partingAt(expected, actual);
  return [around(expected, at), around(actual, at), ` (differing at character ${at})`];
}

function difference(path: string, expected: string, actual: string, reason: string): Difference {
  return { path, expected, actual, reason };
}

function maskFor(field: MaskField, targetName: string, decisions: Decision[]): Rules['mask'] {
  return maskOf(
    decisions.flatMap((decision) =>
      decision.kind === 'mask' && decision.target === targetName && decision.field === field ? [decision.pattern] : [],
    ),
  );
}

/** Replaces what the patterns of `mask` decisions match by `*`; the identity without patterns. */
export function maskOf(sources: string[]): Rules['mask'] {
  const patterns = sources.map((source) => new RegExp(source, 'gu'));
  return (text) => patterns.reduce((result, pattern) => result.replace(pattern, '*'), text);
}

type Shape =
  | { tag: 'atom'; text: string }
  | { tag: 'number'; value: number; real: boolean }
  | { tag: 'string'; value: string }
  | { tag: 'array' | 'tuple'; items: Encoded[] }
  | { tag: 'object'; entries: [string, Encoded][] }
  | { tag: 'dict'; entries: [Encoded, Encoded][] }
  | { tag: 'set'; items: Encoded[] };

function shapeOf(value: Encoded): Shape {
  if (typeof value === 'number') {
    return { tag: 'number', value, real: !Number.isInteger(value) };
  }
  if (typeof value === 'string') {
    return { tag: 'string', value };
  }
  if (Array.isArray(value)) {
    return { tag: 'array', items: value };
  }
  if (value !== null && typeof value === 'object') {
    if ('$float' in value) {
      return { tag: 'number', value: Number(value.$float), real: true };
    }
    if ('$utf16' in value) {
      return { tag: 'string', value: String(decode(value)) };
    }
    if ('$tuple' in value) {
      return { tag: 'tuple', items: value.$tuple };
    }
    if ('$object' in value) {
      return { tag: 'object', entries: value.$object };
    }
    if ('$dict' in value) {
      return { tag: 'dict', entries: value.$dict };
    }
    if ('$set' in value) {
      return { tag: 'set', items: value.$set };
    }
  }
  return { tag: 'atom', text: canonical(value) };
}

function arms(decl: TypeDecl | undefined): TypeDecl[] {
  if (decl === undefined) {
    return [];
  }
  return decl.kind === 'union' ? decl.anyOf.flatMap(arms) : [decl];
}

/** A dictionary is unordered only when the declaration says so for every `dict` it may be. */
function isUnorderedDict(decl: TypeDecl | undefined): boolean {
  const dicts = arms(decl).filter((arm) => arm.kind === 'dict');
  return dicts.length > 0 && dicts.every((arm) => !arm.ordered);
}

/** The declared types an element found at `step` of one arm may have. */
function armChild(arm: TypeDecl, tag: Shape['tag'], step: string | number): TypeDecl | undefined {
  if (tag === 'array' || tag === 'tuple') {
    if (arm.kind === 'list') {
      return arm.items;
    }
    return arm.kind === 'tuple' && typeof step === 'number' ? arm.items[step] : undefined;
  }
  if (tag === 'object') {
    if (arm.kind === 'record') {
      return arm.fields.find((field) => field.name === step)?.type;
    }
    return arm.kind === 'object' ? arm.values : undefined;
  }
  return tag === 'dict' && arm.kind === 'dict' ? arm.values : undefined;
}

/** The declared type of an element; several candidates stay a union, so none of them relaxes another. */
function childType(decl: TypeDecl | undefined, tag: Shape['tag'], step: string | number): TypeDecl | undefined {
  const found = arms(decl).flatMap((arm) => armChild(arm, tag, step) ?? []);
  return found.length > 1 ? { kind: 'union', anyOf: found } : found[0];
}

function nameStep(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`;
}

/** The canonical text of a value with every string in it masked. */
function maskedText(value: Encoded, rules: Rules): string {
  const shape = shapeOf(value);
  const each = (item: Encoded): string => maskedText(item, rules);
  switch (shape.tag) {
    case 'string':
      return JSON.stringify(rules.mask(shape.value));
    case 'array':
    case 'tuple':
      return `${shape.tag}[${shape.items.map(each).join(',')}]`;
    case 'object':
      return `object[${shape.entries.map(([name, item]) => `${JSON.stringify(rules.mask(name))}:${each(item)}`).join(',')}]`;
    case 'dict':
      return `dict[${shape.entries.map(([key, item]) => `${each(key)}:${each(item)}`).join(',')}]`;
    case 'set':
      return `set[${shape.items.map(each).sort().join(',')}]`;
    default:
      return canonical(value);
  }
}

function sameNumber(
  expected: Shape & { tag: 'number' },
  actual: Shape & { tag: 'number' },
  tolerance: number | undefined,
): boolean {
  const a = expected.value;
  const b = actual.value;
  if (Object.is(a, b)) {
    return true;
  }
  // Integers, NaN, infinities and signed zeros are always exact.
  return (
    tolerance !== undefined &&
    expected.real &&
    actual.real &&
    Number.isFinite(a) &&
    Number.isFinite(b) &&
    !Object.is(a, -0) &&
    !Object.is(b, -0) &&
    Math.abs(a - b) <= tolerance * Math.max(Math.abs(a), Math.abs(b))
  );
}

function compareValues(
  expected: Encoded,
  actual: Encoded,
  decl: TypeDecl | undefined,
  path: string,
  rules: Rules,
): Difference[] {
  const left = shapeOf(expected);
  const right = shapeOf(actual);
  const differs = (reason: string): Difference[] => [difference(path, show(expected), show(actual), reason)];
  const child = (a: Encoded, b: Encoded, step: string | number, label: string): Difference[] =>
    compareValues(a, b, childType(decl, left.tag, step), `${path}${label}`, rules);

  if (left.tag === 'atom' && right.tag === 'atom') {
    return left.text === right.text ? [] : differs('different value');
  }
  if (left.tag === 'number' && right.tag === 'number') {
    return sameNumber(left, right, rules.tolerance) ? [] : differs('different number');
  }
  if (left.tag === 'string' && right.tag === 'string') {
    return rules.mask(left.value) === rules.mask(right.value) ? [] : differs('different string');
  }
  if ((left.tag === 'array' && right.tag === 'array') || (left.tag === 'tuple' && right.tag === 'tuple')) {
    if (left.items.length !== right.items.length) {
      return differs('different length');
    }
    return left.items.flatMap((item, index) => child(item, right.items[index] ?? null, index, `[${index}]`));
  }
  if (left.tag === 'object' && right.tag === 'object') {
    const names = (entries: [string, Encoded][]): string => JSON.stringify(entries.map(([name]) => rules.mask(name)));
    if (names(left.entries) !== names(right.entries)) {
      return differs('different keys or key order');
    }
    return left.entries.flatMap(([name, item], index) =>
      child(item, right.entries[index]?.[1] ?? null, name, nameStep(name)),
    );
  }
  if (left.tag === 'dict' && right.tag === 'dict') {
    const unordered = isUnorderedDict(decl);
    const arranged = (entries: [Encoded, Encoded][]) => {
      const keyed = entries.map(([key, item]) => ({ key, item, text: maskedText(key, rules) }));
      return unordered ? keyed.sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0)) : keyed;
    };
    const before = arranged(left.entries);
    const after = arranged(right.entries);
    if (JSON.stringify(before.map((entry) => entry.text)) !== JSON.stringify(after.map((entry) => entry.text))) {
      return differs(unordered ? 'different keys' : 'different keys or key order');
    }
    return before.flatMap((entry, index) =>
      child(entry.item, after[index]?.item ?? null, index, `[${canonical(entry.key)}]`),
    );
  }
  if (left.tag === 'set' && right.tag === 'set') {
    return maskedText(expected, rules) === maskedText(actual, rules) ? [] : differs('different elements');
  }
  return differs('different type');
}

/** Compares two values that may each be missing. */
function compareOptional(
  expected: Encoded | undefined,
  actual: Encoded | undefined,
  decl: TypeDecl | undefined,
  path: string,
  rules: Rules,
): Difference[] {
  if (expected === undefined || actual === undefined) {
    return expected === actual ? [] : [difference(path, show(expected), show(actual), 'present on one side only')];
  }
  return compareValues(expected, actual, decl, path, rules);
}

function compareArgs(expected: Observation, actual: Observation, target: Target, rules: Rules): Difference[] {
  const before = expected.argsAfter;
  const after = actual.argsAfter;
  if (before === undefined || after === undefined || before.length !== after.length) {
    if (before === after) {
      return [];
    }
    const text = (args: Encoded[] | undefined): string => (args === undefined ? 'unchanged' : canonical(args));
    return [difference('args', text(before), text(after), 'arguments changed differently')];
  }
  return before.flatMap((item, index) =>
    compareValues(item, after[index] ?? null, target.params[index]?.type ?? undefined, `args[${index}]`, rules),
  );
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Masked text of captured output; bytes that are not UTF-8 are left as they are. */
export function maskedOutput(base64: string, mask: Rules['mask']): string {
  let text: string;
  try {
    text = utf8.decode(Buffer.from(base64, 'base64'));
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      return `bytes:${base64}`;
    }
    throw error;
  }
  return `text:${mask(text)}`;
}

/**
 * How the own properties of two thrown errors differ. A value that the original's record could not write down is
 * left out on both sides; `gate` says which, and `enable` refuses them.
 */
function compareOwn(expected: OwnProperty[], actual: OwnProperty[], rules: Rules): Difference[] {
  const unsaid = new Set(expected.filter((property) => property.opaque).map((property) => property.name));
  const [before, after] = [expected, actual].map((list) => list.filter((property) => !unsaid.has(property.name))) as [OwnProperty[], OwnProperty[]];
  const names = (list: OwnProperty[]): string =>
    JSON.stringify(list.map(({ name, hidden, opaque }) => [name, hidden ? 'hidden' : 'enumerable', ...(opaque ? ['opaque'] : [])]));
  if (names(before) !== names(after)) {
    return [difference('error.own', names(before), names(after), 'different properties of the error')];
  }
  return before.flatMap((property, index) =>
    compareOptional(property.value, after[index]?.value, undefined, `error.own${nameStep(property.name)}`, rules),
  );
}

/** Lists how `actual` differs from `expected`; an empty list means they match. */
export function compareObservations(
  expected: Observation,
  actual: Observation,
  ctx: { target: Target; decisions: Decision[] },
): Difference[] {
  const { target, decisions } = ctx;
  if (expected.unsupported !== undefined || actual.unsupported !== undefined) {
    const text = (observation: Observation): string => observation.unsupported ?? 'supported';
    return [difference('unsupported', text(expected), text(actual), 'the call could not be observed')];
  }
  if (actual.skipped) {
    return [difference('timeout', expected.timeout ? 'timeout' : 'finished', 'not run', 'the call was not run')];
  }
  if (expected.timeout || actual.timeout) {
    const text = (observation: Observation): string => (observation.timeout ? 'timeout' : 'finished');
    return [difference('timeout', text(expected), text(actual), 'a call timed out')];
  }
  const stop = (observation: Observation): string =>
    observation.crash !== undefined
      ? `the process died with ${observation.crash}`
      : (observation.ended ?? 'finished');
  if (stop(expected) !== 'finished' || stop(actual) !== 'finished') {
    return [difference('process', stop(expected), stop(actual), 'a call ended its process')];
  }

  const tolerance = decisions.find(
    (decision) => decision.kind === 'float-tolerance' && decision.target === target.name,
  );
  const inValue = maskFor('value', target.name, decisions);
  const values: Rules = {
    mask: inValue,
    tolerance: tolerance?.kind === 'float-tolerance' ? tolerance.relative : undefined,
  };
  const exactValues: Rules = { mask: inValue, tolerance: undefined };
  const differences: Difference[] = [];

  if (expected.ok !== actual.ok) {
    const text = (observation: Observation): string =>
      observation.ok ? `returned ${show(observation.value)}` : `raised ${JSON.stringify({ ...observation.error, class: undefined })}`;
    differences.push(difference('ok', text(expected), text(actual), 'one side returned and the other raised'));
  } else if (expected.ok) {
    differences.push(
      ...compareOptional(expected.value, actual.value, target.returns ?? undefined, 'value', values),
    );
  } else {
    const before = expected.error;
    const after = actual.error;
    if (before?.kind !== after?.kind) {
      differences.push(
        difference('error.kind', String(before?.kind), String(after?.kind), 'different error kind'),
      );
    }
    const inMessage = maskFor('message', target.name, decisions);
    if (inMessage(before?.message ?? '') !== inMessage(after?.message ?? '')) {
      differences.push(
        difference(
          'error.message',
          JSON.stringify(before?.message),
          JSON.stringify(after?.message),
          'different error message',
        ),
      );
    }
    differences.push(
      ...compareOptional(before?.thrown, after?.thrown, undefined, 'error.thrown', exactValues),
      ...compareOptional(before?.partial, after?.partial, target.returns ?? undefined, 'error.partial', exactValues),
    );
    // A record without them, and a Python or Go original, says nothing about them.
    if (before?.own !== undefined) {
      differences.push(...compareOwn(before.own, after?.own ?? [], { mask: (text) => text, tolerance: undefined }));
    }
  }

  if (expected.promise !== actual.promise) {
    const text = (observation: Observation): string => (observation.promise ? 'a promise' : 'a plain outcome');
    differences.push(difference('promise', text(expected), text(actual), 'one side returned a promise'));
  }

  differences.push(...compareArgs(expected, actual, target, values));

  const identity = (observation: Observation): string =>
    observation.identity === undefined ? ABSENT : JSON.stringify(observation.identity);
  if (identity(expected) !== identity(actual)) {
    differences.push(difference('identity', identity(expected), identity(actual), 'different object identity'));
  }

  for (const stream of ['stdout', 'stderr'] as const) {
    const before = expected[stream] ?? '';
    const after = actual[stream] ?? '';
    const mask = maskFor(stream, target.name, decisions);
    if (before !== after && maskedOutput(before, mask) !== maskedOutput(after, mask)) {
      differences.push(difference(stream, before, after, `different ${stream}`));
    }
  }
  return differences;
}

/** Whether the outcome comes from a limit of the run rather than from the code's own logic. */
export function isResourceFailure(observation: Observation): boolean {
  return observation.timeout === true || observation.crash !== undefined || observation.limit === true;
}

/** Records, for every position in a value, how the integral numbers found there were written. */
function collectNumbers(value: Encoded, path: string, seen: Map<string, Set<boolean>>): void {
  const shape = shapeOf(value);
  switch (shape.tag) {
    case 'number':
      if (Number.isInteger(shape.value) && !Object.is(shape.value, -0)) {
        const marks = seen.get(path) ?? new Set<boolean>();
        seen.set(path, marks.add(shape.real));
      }
      break;
    case 'array':
    case 'set':
      // Elements share one position: a port cannot tell them apart by index.
      for (const item of shape.items) {
        collectNumbers(item, `${path}[]`, seen);
      }
      break;
    case 'tuple':
      for (const [index, item] of shape.items.entries()) {
        collectNumbers(item, `${path}[${index}]`, seen);
      }
      break;
    case 'object':
      for (const [name, item] of shape.entries) {
        collectNumbers(item, `${path}${nameStep(name)}`, seen);
      }
      break;
    case 'dict':
      for (const [key, item] of shape.entries) {
        collectNumbers(key, `${path}{key}`, seen);
        collectNumbers(item, `${path}{}`, seen);
      }
      break;
    default:
      break;
  }
}

/** Positions where the original produced both integral floats and integers. */
export function representationMix(observations: Observation[]): string[] {
  const seen = new Map<string, Set<boolean>>();
  for (const observation of observations) {
    if (observation.value !== undefined) {
      collectNumbers(observation.value, 'value', seen);
    }
    for (const [index, item] of (observation.argsAfter ?? []).entries()) {
      collectNumbers(item, `args[${index}]`, seen);
    }
  }
  return Array.from(seen)
    .filter(([, marks]) => marks.size > 1)
    .map(([path]) => path);
}

/** The declarations of the parts of a value of the shape, with the step to each, among the members of a position. */
function partsAt(shape: Shape, decls: TypeDecl[]): { value: Encoded; decls: TypeDecl[]; step: string }[] {
  const of = <K extends TypeDecl['kind']>(kind: K): Extract<TypeDecl, { kind: K }>[] =>
    decls.filter((decl): decl is Extract<TypeDecl, { kind: K }> => decl.kind === kind);
  const part = (value: Encoded, types: (TypeDecl | undefined)[], step: string) => ({ value, decls: types.flatMap(arms), step });
  const items = of('list').map((decl) => decl.items);
  switch (shape.tag) {
    case 'array':
      return shape.items.map((item) => part(item, items, '[]'));
    case 'set':
      return shape.items.map((item) => part(item, of('set').map((decl) => decl.items), '[]'));
    case 'tuple':
      return shape.items.map((item, index) => part(item, [...items, ...of('tuple').map((decl) => decl.items[index])], `[${index}]`));
    case 'object':
      return shape.entries.map(([name, item]) => {
        const fields = of('record').map((decl) => decl.fields.find((field) => field.name === name)?.type);
        return part(item, [...fields, ...of('object').map((decl) => decl.values)], nameStep(name));
      });
    case 'dict':
      return shape.entries.flatMap(([key, item]) => [
        part(key, of('dict').map((decl) => decl.keys), '{key}'),
        part(item, of('dict').map((decl) => decl.values), '{}'),
      ]);
    default:
      return [];
  }
}

/** Whether an arm of an `int` takes the integer; `ranged` holds it to the `min` and `max` of the arm. */
const takesInt = (decl: TypeDecl, value: number, ranged: boolean): boolean =>
  decl.kind === 'int' &&
  (!ranged || ((decl.min === undefined || value >= decl.min) && (decl.max === undefined || value <= decl.max)));

/**
 * Adds the positions where an int stands, no `int` arm takes it and a `float` arm does the rest
 * (engine.md 2.3 and 5); `true` for a position that has an `int` arm, whose range leaves it out.
 */
function collectInts(value: Encoded, decls: TypeDecl[], path: string, ranged: boolean, found: Map<string, boolean>): void {
  // An int is the plain form there; a float of an original is tagged when it has no fraction.
  if (typeof value === 'number' && Number.isInteger(value)) {
    const kinds = decls.map((decl) => decl.kind);
    if (kinds.includes('float') && !decls.some((decl) => takesInt(decl, value, ranged))) {
      found.set(path, kinds.includes('int'));
    }
    return;
  }
  for (const part of partsAt(shapeOf(value), decls)) {
    collectInts(part.value, part.decls, `${path}${part.step}`, ranged, found);
  }
}

/**
 * Positions where the original gave an int that only a `float` takes, which a port cannot tell from a
 * float. The arguments after a call are not held to the ranges of their declarations (section 2.2).
 */
export function intsInFloat(observations: Observation[], target: Target): Map<string, boolean> {
  const found = new Map<string, boolean>();
  for (const observation of observations) {
    if (observation.value !== undefined) {
      collectInts(observation.value, arms(target.returns ?? undefined), 'value', true, found);
    }
    for (const [index, item] of (observation.argsAfter ?? []).entries()) {
      collectInts(item, arms(target.params[index]?.type ?? undefined), `args[${index}]`, false, found);
    }
  }
  return found;
}
