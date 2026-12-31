// The literals of an original in Python, JavaScript or Go, read as the values they stand for, so that
// `recorded-table` compares values and not the way they are written (references/engine.md section 9.1).
import ts from 'typescript';
import type { Unit } from '../schema.ts';

type Language = Unit['language'];

interface Token {
  /** `pattern` is a regular expression: no value, but the words in it are written there. */
  kind: 'string' | 'number' | 'word' | 'punct' | 'comment' | 'pattern';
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

/** Where the string that opens a replacement field or a format specification of a f-string ends. */
function afterField(text: string, start: number): number {
  let depth = 0;
  let at = start;
  while (at < text.length) {
    const character = text[at] as string;
    if (character === '"' || character === "'") {
      const prefix = /(?<![\w$])(?:[fF][rR]?|[rR][fF])$/.test(text.slice(Math.max(0, at - 3), at));
      at = afterString(text, at, prefix);
      continue;
    }
    if (character === '#') {
      const end = text.indexOf('\n', at);
      at = end < 0 ? text.length : end;
      continue;
    }
    if (depth === 0 && character === '}') {
      return at + 1;
    }
    // What follows the colon of a field is text, in which only braces count.
    if (depth === 0 && character === ':') {
      return afterSpecification(text, at + 1);
    }
    depth += '([{'.includes(character) ? 1 : ')]}'.includes(character) ? -1 : 0;
    at += 1;
  }
  return at;
}

function afterSpecification(text: string, start: number): number {
  let at = start;
  while (at < text.length && text[at] !== '}') {
    at = text[at] === '{' ? afterField(text, at + 1) : at + 1;
  }
  return at + 1;
}

/** Where a string of Python ends; in a f-string the braces may hold the same quotes again. */
function afterString(text: string, start: number, formatted: boolean): number {
  const quote = text[start] as string;
  const closer = text.startsWith(quote.repeat(3), start) ? quote.repeat(3) : quote;
  let at = start + closer.length;
  while (at < text.length && !text.startsWith(closer, at)) {
    if (text[at] === '\\') {
      at += 2;
    } else if (formatted && (text.startsWith('{{', at) || text.startsWith('}}', at))) {
      at += 2;
    } else if (formatted && text[at] === '{') {
      at = afterField(text, at + 1);
    } else if (closer.length === 1 && text[at] === '\n') {
      return at;
    } else {
      at += 1;
    }
  }
  return at + closer.length;
}

/** The tokens of a text as its characters tell them, for Python, Go and the text of a comment. */
function tokensOf(text: string, language: Language): Token[] {
  const formatted = language === 'python' ? '(?<![\\w$])(?:[fF][rR]?|[rR][fF])(?=["\'])' : '(?!)';
  const pattern = new RegExp(
    `(${COMMENT[language]})|(${formatted})|(${STRINGS[language]})|(?<![\\w$])(${NUMBER})|(${WORD})|(\\S)`,
    'g',
  );
  const found: Token[] = [];
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const [, comment, prefix, string, number, word, punct] = match;
    if (comment !== undefined) {
      found.push({ kind: 'comment', value: comment });
    } else if (prefix !== undefined) {
      const end = afterString(text, pattern.lastIndex, true);
      found.push({ kind: 'string', value: stringValue(text.slice(match.index, end), language) });
      pattern.lastIndex = end;
    } else if (string !== undefined) {
      found.push({ kind: 'string', value: stringValue(string, language) });
    } else if (number !== undefined) {
      found.push({ kind: 'number', value: numberValue(number) });
    } else if (word !== undefined) {
      found.push({ kind: 'word', value: WORDS.get(word) ?? word });
    } else {
      found.push({ kind: 'punct', value: punct as string });
    }
  }
  return found;
}

/** The token of a leaf of the syntax tree, written as `raw`. */
function leafToken(node: ts.Node, raw: string): Token {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return { kind: 'string', value: node.text };
  }
  if (ts.isTemplateExpression(node) || ts.isTemplateLiteralTypeNode(node)) {
    return { kind: 'string', value: stringValue(raw, 'javascript') };
  }
  if (ts.isNumericLiteral(node) || ts.isBigIntLiteral(node)) {
    return { kind: 'number', value: numberValue(raw) };
  }
  if (ts.isRegularExpressionLiteral(node)) {
    return { kind: 'pattern', value: raw };
  }
  return /^[A-Za-z_$]/.test(raw) ? { kind: 'word', value: WORDS.get(raw) ?? raw } : { kind: 'punct', value: raw };
}

/** The tokens of JavaScript as the parser reads it, which knows where a regular expression is. */
function parsedTokens(text: string): Token[] {
  const file = ts.createSourceFile('original.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: Token[] = [];
  const comments = new RegExp(COMMENT.javascript, 'g');
  let done = 0;
  const visit = (node: ts.Node): void => {
    const documentation = node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode;
    if (documentation || node.pos === node.end) {
      return;
    }
    const whole = ts.isTemplateExpression(node) || ts.isTemplateLiteralTypeNode(node);
    const children = whole ? [] : node.getChildren(file);
    if (children.length > 0) {
      children.forEach(visit);
      return;
    }
    const start = node.getStart(file);
    // Between two tokens stand only spaces and comments.
    for (const [comment] of text.slice(done, start).matchAll(comments)) {
      found.push({ kind: 'comment', value: comment });
    }
    done = node.end;
    if (node.end > start) {
      found.push(leafToken(node, text.slice(start, node.end)));
    }
  };
  visit(file);
  return found;
}

/** The tokens of a file of the original. */
const codeTokens = (text: string, language: Language): Token[] =>
  language === 'javascript' ? parsedTokens(text) : tokensOf(text, language);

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

function scalars(tokens: Token[], language: Language): string[] {
  return signed(tokens).flatMap((token) => {
    if (token.kind === 'comment' || token.kind === 'pattern') {
      const inside =
        token.kind === 'pattern'
          ? token.value.slice(1, token.value.lastIndexOf('/'))
          : token.value.replace(/^(?:#|\/\/|\/\*)|\*\/$/g, '');
      return scalars(tokensOf(inside, language), language);
    }
    const skipped = token.kind === 'punct' || (token.kind === 'word' && (token.value === 'return' || token.value === 'case'));
    return skipped ? [] : [token.value];
  });
}

/** The strings, numbers and words of a text, comments included, without punctuation. */
export function scalarsOf(text: string, language: Language): string[] {
  return scalars(codeTokens(text, language), language);
}

/** The texts of the string literals, each as one. */
export function stringsOf(text: string, language: Language): string[] {
  return codeTokens(text, language).flatMap((token) => (token.kind === 'string' ? [token.value] : []));
}

const LETTER = '[\\p{L}\\p{N}_]';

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

/** The sticky pattern of each part where it may stand. */
function standings(parts: string[]): RegExp[] {
  const made = new Map<string, RegExp>();
  return parts.map((part) => {
    let found = made.get(part);
    if (found === undefined) {
      found = new RegExp(standing(part), 'yu');
      made.set(part, found);
    }
    return found;
  });
}

const NEXT_LETTER = new RegExp(LETTER, 'gu');

/** The places in the text where each part after the first may stand after `end`. */
function followers(text: string, part: RegExp, end: number): number[] {
  NEXT_LETTER.lastIndex = end;
  const last = NEXT_LETTER.exec(text)?.index ?? text.length;
  const found: number[] = [];
  // At least one character stands between two parts, none of them a letter or digit.
  for (let at = end + 1; at <= last; at += 1) {
    part.lastIndex = at;
    // A pattern does not start inside a surrogate pair.
    if (!/[\uDC00-\uDFFF]/.test(text.charAt(at)) && part.test(text)) {
      found.push(part.lastIndex);
    }
  }
  return found;
}

/**
 * Whether the text holds the parts one after another. The parts are looked for one at a time: one
 * regular expression of all of them cannot be compiled for a large table.
 */
function holds(text: string, parts: RegExp[]): boolean {
  const [first, ...rest] = parts as [RegExp, ...RegExp[]];
  const starts = new RegExp(first.source, 'gu');
  // Where the search has been, by the number of parts found and where they end.
  const seen = new Set<string>();
  for (let start = starts.exec(text); start !== null; start = starts.exec(text)) {
    const pending: [number, number][] = [[0, starts.lastIndex]];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const [count, end] = next;
      const part = rest[count];
      if (part === undefined) {
        return true;
      }
      for (const after of followers(text, part, end)) {
        const key = `${count} ${after}`;
        if (!seen.has(key)) {
          seen.add(key);
          pending.push([count + 1, after]);
        }
      }
    }
    starts.lastIndex = start.index + 1;
  }
  return false;
}

/** Whether one of the texts holds the parts in this order with no letter or digit between them. */
export function writtenIn(texts: string[], parts: string[]): boolean {
  if (parts.length < 2 || parts.includes('')) {
    return false;
  }
  const patterns = standings(parts);
  return texts.some((text) => holds(text, patterns));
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
  const tokens = signed(codeTokens(text, language).filter((token) => token.kind !== 'comment'));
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
