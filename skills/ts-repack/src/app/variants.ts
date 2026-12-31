// The new inputs of an application's `fresh` check (references/engine.md section 11.3). They are made
// from the recorded ones and only repeat, drop or reorder what a case already holds: the original is the
// user's program and is not isolated, so it is given no command, name, path or header that nobody wrote.
import type { AppCase, CliInput, HttpInput, Input } from './config.ts';

/** One new input, made from the case `from`. */
export interface Variant {
  id: string;
  from: string;
  name: string;
  input: Input;
}

type Change = <T>(items: T[]) => T[];

const CHANGES: [string, Change][] = [
  ['drop-last', (items) => items.slice(0, -1)],
  ['repeat-first', (items) => [...items.slice(0, 1), ...items]],
  ['reverse', (items) => items.toReversed()],
];

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The change applied to the lines of a text, or to the words of its only line. */
function changedText(text: string, change: Change): string {
  if (text === '') {
    return text;
  }
  const end = text.endsWith('\n') ? '\n' : '';
  const body = text.slice(0, text.length - end.length);
  const separator = body.includes('\n') ? '\n' : ' ';
  return `${change(body.split(separator)).join(separator)}${end}`;
}

/** The change applied to captured bytes; bytes that are not UTF-8 stay as they are. */
function changedBytes(base64: string, change: Change): string {
  let text: string;
  try {
    text = utf8.decode(Buffer.from(base64, 'base64'));
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      return base64;
    }
    throw error;
  }
  return Buffer.from(changedText(text, change)).toString('base64');
}

function cliVariants({ argv, stdin, env, files }: CliInput): [string, Input][] {
  return CHANGES.map(([name, change]) => {
    const changed = Object.entries(files).map(([file, content]) => [file, changedBytes(content, change)] as const);
    return [name, { argv, stdin: changedBytes(stdin, change), env, files: Object.fromEntries(changed) }];
  });
}

function httpVariants(input: HttpInput): [string, Input][] {
  const { requests } = input;
  const last = requests.slice(-1);
  const dropped: [string, Input][] = requests.length < 2 ? [] : [['drop-last-request', { ...input, requests: requests.slice(0, -1) }]];
  return [...dropped, ['repeat-last-request', { ...input, requests: [...requests, ...last] }]];
}

/** The same text for two inputs that run a program the same way. */
function keyOf(input: Input): string {
  return JSON.stringify(input, (_key, value: unknown) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return value;
    }
    return Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)));
  });
}

/** The variants of every case that are neither a recorded input nor an earlier variant. */
export function variantsOf(cases: AppCase[]): Variant[] {
  const seen = new Set(cases.map(({ input }) => keyOf(input)));
  return cases.flatMap(({ id: from, input }) => {
    const made = 'requests' in input ? httpVariants(input) : cliVariants(input);
    return made.flatMap(([name, changed]): Variant[] => {
      const key = keyOf(changed);
      if (seen.has(key)) {
        return [];
      }
      seen.add(key);
      return [{ id: `${from} ${name}`, from, name, input: changed }];
    });
  });
}
