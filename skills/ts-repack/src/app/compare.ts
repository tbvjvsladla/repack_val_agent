// How two results of a case differ (references/engine.md sections 5 and 11.3): everything is compared
// exactly, after the `mask` decisions for the case and the field have been applied to both sides.
import { apart, around, maskedOutput, maskOf, partingAt } from '../compare.ts';
import type { AppDecision } from '../schema.ts';
import type { CliExpect, Expect, HttpExpect, HttpResponse } from './config.ts';

type Mask = (field: string) => (text: string) => string;

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The text of captured bytes, or null when they are not UTF-8. */
function textOf(bytes: Buffer): string | null {
  try {
    return utf8.decode(bytes);
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      return null;
    }
    throw error;
  }
}

/** Two values of a field as a line shows them, around the place where they part. */
function shown(expected: string | undefined, actual: string | undefined, rewrite: (text: string) => string): string {
  const bytesOf = (base64: string | undefined): Buffer | null => (base64 === undefined ? null : Buffer.from(base64, 'base64'));
  const [before, after] = [bytesOf(expected), bytesOf(actual)];
  const [left, right] = [before && textOf(before), after && textOf(after)];
  // Bytes that are not text would all look alike.
  if ((before !== null && left === null) || (after !== null && right === null)) {
    const at = before && after ? partingAt(before, after) : 0;
    const start = Math.max(0, at - 16);
    const hex = (bytes: Buffer | null): string =>
      bytes === null
        ? 'nothing'
        : `bytes ${start > 0 ? '…' : ''}${bytes.subarray(start, start + 48).toString('hex')}${start + 48 < bytes.length ? '…' : ''}`;
    return `expected ${hex(before)}, got ${hex(after)}${before && after ? ` (differing at byte ${at})` : ''}`;
  }
  if (left === null || right === null) {
    const one = (value: string | null): string => (value === null ? 'nothing' : JSON.stringify(around(value, 0)));
    return `expected ${one(left)}, got ${one(right)}`;
  }
  // What a mask hides says nothing about where the two part.
  const [first, second] = [rewrite(left), rewrite(right)];
  const [one, other, where] = apart(first, second);
  return `expected ${JSON.stringify(one)}, got ${JSON.stringify(other)}${where}`;
}

/** Captured bytes, compared as they are and, where a mask applies, as masked text. */
function bytes(path: string, field: string, expected: string, actual: string, mask: Mask): string[] {
  const rewrite = mask(field);
  return expected === actual || maskedOutput(expected, rewrite) === maskedOutput(actual, rewrite)
    ? []
    : [`${path}: ${shown(expected, actual, rewrite)}`];
}

function cli(expected: CliExpect, actual: CliExpect, mask: Mask): string[] {
  const names = [...new Set([...Object.keys(expected.files), ...Object.keys(actual.files)])].toSorted();
  const files = names.flatMap((name) => {
    const before = Object.hasOwn(expected.files, name) ? expected.files[name] : undefined;
    const after = Object.hasOwn(actual.files, name) ? actual.files[name] : undefined;
    return before === undefined || after === undefined
      ? [`file:${name}: ${shown(before, after, mask(`file:${name}`))}`]
      : bytes(`file:${name}`, `file:${name}`, before, after, mask);
  });
  return [
    ...(expected.exit === actual.exit ? [] : [`exit: expected ${expected.exit}, got ${actual.exit}`]),
    ...bytes('stdout', 'stdout', expected.stdout, actual.stdout, mask),
    ...bytes('stderr', 'stderr', expected.stderr, actual.stderr, mask),
    ...files,
  ];
}

function response(at: string, expected: HttpResponse, actual: HttpResponse, mask: Mask): string[] {
  const names = [...new Set([...Object.keys(expected.headers), ...Object.keys(actual.headers)])].toSorted();
  const headers = names.flatMap((name) => {
    const before = Object.hasOwn(expected.headers, name) ? expected.headers[name] : undefined;
    const after = Object.hasOwn(actual.headers, name) ? actual.headers[name] : undefined;
    const rewrite = mask(`header:${name}`);
    const same = before === undefined || after === undefined ? before === after : rewrite(before) === rewrite(after);
    if (same) {
      return [];
    }
    const [one, other, where] = apart(JSON.stringify(before) ?? 'nothing', JSON.stringify(after) ?? 'nothing');
    return [`${at}header:${name}: expected ${one}, got ${other}${where}`];
  });
  return [
    ...(expected.status === actual.status ? [] : [`${at}status: expected ${expected.status}, got ${actual.status}`]),
    ...headers,
    ...bytes(`${at}body`, 'body', expected.body, actual.body, mask),
  ];
}

function http(expected: HttpExpect, actual: HttpExpect, mask: Mask): string[] {
  if (expected.responses.length !== actual.responses.length) {
    return [`responses: expected ${expected.responses.length}, got ${actual.responses.length}`];
  }
  return expected.responses.flatMap((before, index) =>
    response(`responses[${index}].`, before, actual.responses[index] as HttpResponse, mask),
  );
}

/** Lists how `actual` differs from `expected` for the case `id`; an empty list means they match. */
export function compareExpect(expected: Expect, actual: Expect, id: string, decisions: AppDecision[]): string[] {
  const mask: Mask = (field) =>
    maskOf(
      decisions.flatMap((decision) => {
        if (decision.kind !== 'mask' || (decision.target !== '*' && decision.target !== id)) {
          return [];
        }
        // Header names are compared in lower case.
        const named = decision.field.startsWith('header:') ? decision.field.toLowerCase() : decision.field;
        return named === field ? [decision.pattern] : [];
      }),
    );
  if ('responses' in expected) {
    return 'responses' in actual ? http(expected, actual, mask) : ['responses: missing'];
  }
  return 'responses' in actual ? ['exit: missing'] : cli(expected, actual, mask);
}

export const describe = (differences: string[]): string => differences.join('; ').slice(0, 600);
