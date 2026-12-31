// The literals of an original in Python, JavaScript or Go, read as the values they stand for, so that
// `recorded-table` compares values and not the way they are written (references/engine.md section 9.1).
import type { Unit } from '../schema.ts';

type Language = Unit['language'];

interface Token {
  kind: 'string' | 'number' | 'word' | 'punct' | 'comment';
  value: string;
}

const COMMENT: Record<Language, string> = {
  python: '#[^\\n]*',
  javascript: '//[^\\n]*|/\\*[\\s\\S]*?\\*/',
  go: '//[^\\n]*|/\\*[\\s\\S]*?\\*/',
};
const ONE_LINE = `"(?:\\\\[\\s\\S]|[^"\\\\\\n])*"|'(?:\\\\[\\s\\S]|[^'\\\\\\n])*'`;
const STRINGS: Record<Language, string> = {
  python: `(?:(?<![\\w$])[rRbBuUfF]{1,2})?(?:"""(?:\\\\[\\s\\S]|[^\\\\])*?"""|'''(?:\\\\[\\s\\S]|[^\\\\])*?'''|${ONE_LINE})`,
  javascript: `${ONE_LINE}|\`(?:\\\\[\\s\\S]|[^\`\\\\])*\``,
  go: `${ONE_LINE}|\`[^\`]*\``,
};
const NUMBER = '0[xXoObB][\\da-fA-F_]+n?|\\d[\\d_]*(?:\\.\\d*)?(?:[eE][+-]?\\d+)?n?';
const WORD = '[A-Za-z_$][\\w$]*';
const WORDS = new Map([
  ['True', 'true'],
  ['False', 'false'],
  ['None', 'null'],
  ['nil', 'null'],
]);
/** The words that are values where they stand in a list. */
const CONSTANTS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity']);

const ESCAPE = /\\(?:x([\da-fA-F]{2})|u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|U([\da-fA-F]{8})|([0-7]{1,3})|(\r?\n)|([\s\S]))/g;
const CONTROLS = new Map([
  ['a', '\x07'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['v', '\v'],
]);

/** The text of a string between its quotes. In Go, `\x` and octal escapes name bytes of UTF-8. */
function unescaped(body: string, language: Language): string {
  let bytes: number[] = [];
  let text = '';
  let done = 0;
  const flush = (): void => {
    if (bytes.length > 0) {
      text += Buffer.from(bytes).toString('utf8');
      bytes = [];
    }
  };
  for (const match of body.matchAll(ESCAPE)) {
    const [whole, hex, braced, short, long, octal, newline, other] = match;
    const plain = body.slice(done, match.index);
    done = match.index + whole.length;
    if (plain !== '') {
      flush();
      text += plain;
    }
    const byte = hex ?? octal;
    const code = byte === undefined ? undefined : parseInt(byte, hex === undefined ? 8 : 16);
    if (code !== undefined && language === 'go') {
      bytes.push(code);
      continue;
    }
    flush();
    const point = code ?? parseInt(braced ?? short ?? long ?? '', 16);
    if (point <= 0x10ffff) {
      text += String.fromCodePoint(point);
    } else if (newline === undefined) {
      // An escape that names no control stands for its character; Python keeps the backslash too.
      text += CONTROLS.get(other ?? '') ?? (language === 'python' && !/["'\\]/.test(other ?? '') ? whole : (other ?? whole));
    }
  }
  flush();
  return text + body.slice(done);
}

function stringValue(literal: string, language: Language): string {
  const start = literal.search(/["'`]/);
  const prefix = literal.slice(0, start).toLowerCase();
  const quoted = literal.slice(start);
  const width = quoted.length >= 6 && (quoted.startsWith('"""') || quoted.startsWith("'''")) ? 3 : 1;
  const body = quoted.slice(width, -width);
  const raw = prefix.includes('r') || (language === 'go' && quoted.startsWith('`'));
  return raw ? body : unescaped(body, language);
}

function numberValue(literal: string): string {
  return String(Number(literal.replaceAll('_', '').replace(/n$/, '')));
}

function tokensOf(text: string, language: Language): Token[] {
  const pattern = new RegExp(`(${COMMENT[language]})|(${STRINGS[language]})|(?<![\\w$])(${NUMBER})|(${WORD})|(\\S)`, 'g');
  return Array.from(text.matchAll(pattern), ([, comment, string, number, word, punct]): Token => {
    if (comment !== undefined) {
      return { kind: 'comment', value: comment };
    }
    if (string !== undefined) {
      return { kind: 'string', value: stringValue(string, language) };
    }
    if (number !== undefined) {
      return { kind: 'number', value: numberValue(number) };
    }
    return word === undefined ? { kind: 'punct', value: punct as string } : { kind: 'word', value: WORDS.get(word) ?? word };
  });
}

/** Whether a `-` after this token subtracts, and so is no sign of the number that follows. */
const endsValue = (token: Token | undefined): boolean =>
  token !== undefined &&
  (token.kind === 'string' ||
    token.kind === 'number' ||
    (token.kind === 'word' && token.value !== 'return' && token.value !== 'case') ||
    token.value === ')' ||
    token.value === ']');

/** The tokens with the sign of a negative number as part of it. */
function signed(tokens: Token[]): Token[] {
  const found: Token[] = [];
  for (const token of tokens) {
    if (token.kind === 'number' && found.at(-1)?.value === '-' && !endsValue(found.at(-2))) {
      found.pop();
      found.push({ kind: 'number', value: String(-Number(token.value)) });
    } else {
      found.push(token);
    }
  }
  return found;
}

/** The strings, numbers and words of a text, comments included, without punctuation. */
export function scalarsOf(text: string, language: Language): string[] {
  return signed(tokensOf(text, language)).flatMap((token) => {
    if (token.kind === 'comment') {
      return scalarsOf(token.value.replace(/^(?:#|\/\/|\/\*)|\*\/$/g, ''), language);
    }
    const skipped = token.kind === 'punct' || (token.kind === 'word' && (token.value === 'return' || token.value === 'case'));
    return skipped ? [] : [token.value];
  });
}

/** The texts of the string literals, each as one. */
export function stringsOf(text: string, language: Language): string[] {
  return tokensOf(text, language).flatMap((token) => (token.kind === 'string' ? [token.value] : []));
}

const LETTER = '[\\p{L}\\p{N}_]';
const BETWEEN = '[^\\p{L}\\p{N}_]+';

/** A part as it may stand in a text: neither a piece of a longer word or number, nor a number
 * without its sign. */
function standing(part: string): string {
  const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!/^\d/.test(part)) {
    return `(?<!${LETTER})${escaped}(?!${LETTER})`;
  }
  // A dash that follows a word separates; any other is the sign of the number.
  return `(?<!${LETTER}|\\p{N}\\.|(?<!${LETTER})-)${escaped}(?!${LETTER}|\\.\\p{N})`;
}

/** Whether one of the texts holds the parts in this order with no letter or digit between them. */
export function writtenIn(texts: string[], parts: string[]): boolean {
  if (parts.length < 2 || parts.includes('')) {
    return false;
  }
  const pattern = new RegExp(parts.map(standing).join(BETWEEN), 'u');
  return texts.some((text) => pattern.test(text));
}

const CLOSERS = new Map([
  ['[', ']'],
  ['(', ')'],
  ['{', '}'],
]);

/** The values of a list of literals that are written between an opener and its closer, else undefined. */
function valuesOf(inside: Token[]): string[] | undefined {
  const values: string[] = [];
  for (const [index, token] of inside.entries()) {
    const scalar = token.kind === 'string' || token.kind === 'number' || (token.kind === 'word' && CONSTANTS.has(token.value));
    if (index % 2 === 0 ? !scalar : token.value !== ',' || token.kind !== 'punct') {
      return undefined;
    }
    if (index % 2 === 0) {
      values.push(token.value);
    }
  }
  return values.length > 1 ? values : undefined;
}

/** The list, tuple, set, array and slice literals of a text that hold two scalars or more. */
export function listsOf(text: string, language: Language): string[][] {
  const tokens = signed(tokensOf(text, language).filter((token) => token.kind !== 'comment'));
  const found: string[][] = [];
  const open: { at: number; closer: string; call: boolean }[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== 'punct') {
      continue;
    }
    const closer = CLOSERS.get(token.value);
    if (closer !== undefined) {
      // The parentheses of a call hold arguments.
      open.push({ at: index, closer, call: token.value === '(' && endsValue(tokens[index - 1]) });
    } else if (open.at(-1)?.closer === token.value) {
      const { at, call } = open.pop() as (typeof open)[number];
      const values = call ? undefined : valuesOf(tokens.slice(at + 1, index));
      if (values !== undefined) {
        found.push(values);
      }
    }
  }
  return found;
}
