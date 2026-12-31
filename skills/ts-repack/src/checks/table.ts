// The `recorded-table` rule of references/engine.md section 9.1: a table or `switch` of literals
// that answers the recorded inputs with the recorded results, unless the original has it too.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import ts from 'typescript';
import { parseCase, parseUnit } from '../schema.ts';
import { canonical, decode } from '../values.ts';
import { listsOf, scalarsOf, stringsOf, writtenIn } from './literals.ts';

const MINIMUM_ENTRIES = 8;

/** A literal value written in the port. */
interface Literal {
  value: unknown;
}

interface Entry {
  key: unknown[];
  value: unknown;
}

interface Table {
  node: ts.Node;
  entries: Entry[];
  /** The keys are positions, so only the order of the values says the source has the table. */
  positional: boolean;
}

interface Recorded {
  args: unknown[];
  canonicalArgs: string;
  value: unknown;
}

/** What the rule compares the tables of a unit with. */
export interface Evidence {
  cases: Recorded[];
  /** The scalars of the original's files, in order, each wrapped in NUL characters. */
  source: string;
  /** The list literals of the original's files. */
  lists: string[][];
  /** The string literals of the original's files, which may hold a table as text. */
  texts: string[];
}

function literalOf(node: ts.Expression): Literal | undefined {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return literalOf(node.expression);
  }
  if (ts.isStringLiteralLike(node)) {
    return { value: node.text };
  }
  if (ts.isNumericLiteral(node)) {
    return { value: Number(node.text) };
  }
  if (ts.isBigIntLiteral(node)) {
    return { value: BigInt(node.text.slice(0, -1)) };
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    const operand = literalOf(node.operand)?.value;
    if (typeof operand === 'number' || typeof operand === 'bigint') {
      return { value: -operand };
    }
    return undefined;
  }
  switch (node.kind) {
    case ts.SyntaxKind.TrueKeyword:
      return { value: true };
    case ts.SyntaxKind.FalseKeyword:
      return { value: false };
    case ts.SyntaxKind.NullKeyword:
      return { value: null };
    default:
      break;
  }
  if (ts.isIdentifier(node)) {
    const named = new Map<string, unknown>([
      ['undefined', undefined],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
    ]);
    return named.has(node.text) ? { value: named.get(node.text) } : undefined;
  }
  if (ts.isArrayLiteralExpression(node)) {
    const items = node.elements.map(literalOf);
    return items.every((item) => item !== undefined) ? { value: items.map((item) => item.value) } : undefined;
  }
  if (ts.isObjectLiteralExpression(node)) {
    const fields: [string, unknown][] = [];
    for (const property of node.properties) {
      const name = property.name === undefined ? undefined : propertyKey(property.name);
      const item = ts.isPropertyAssignment(property) ? literalOf(property.initializer) : undefined;
      if (name === undefined || item === undefined) {
        return undefined;
      }
      fields.push([name, item.value]);
    }
    return { value: Object.fromEntries(fields) };
  }
  return undefined;
}

function propertyKey(name: ts.PropertyName): string | undefined {
  if (ts.isComputedPropertyName(name)) {
    const literal = literalOf(name.expression);
    return literal === undefined ? undefined : String(literal.value);
  }
  return name.text;
}

/** The entries of an object literal; a nested object is an answer and also extends the key path. */
function objectEntries(node: ts.ObjectLiteralExpression, path: unknown[]): Entry[] {
  return node.properties.flatMap((property) => {
    if (!ts.isPropertyAssignment(property)) {
      return [];
    }
    const name = propertyKey(property.name);
    if (name === undefined) {
      return [];
    }
    const key = [...path, name];
    const literal = literalOf(property.initializer);
    const whole = literal === undefined ? [] : [{ key, value: literal.value }];
    return ts.isObjectLiteralExpression(property.initializer)
      ? [...objectEntries(property.initializer, key), ...whole]
      : whole;
  });
}

/** An array of pairs or two-field records maps the first to the second; any other maps positions. */
function arrayTable(node: ts.ArrayLiteralExpression): Table {
  const items = node.elements.map((element) => literalOf(element));
  const pairs = items.map((item) => {
    const value = item?.value;
    if (typeof value !== 'object' || value === null) {
      return undefined;
    }
    const parts: unknown[] = Object.values(value);
    return parts.length === 2 ? { key: [parts[0]], value: parts[1] } : undefined;
  });
  if (pairs.every((pair) => pair !== undefined)) {
    return { node, entries: pairs, positional: false };
  }
  const entries = items.flatMap((item, index) => (item === undefined ? [] : [{ key: [index], value: item.value }]));
  return { node, entries, positional: true };
}

/** The literal a clause returns or assigns. */
function clauseResult(statements: readonly ts.Statement[]): Literal | undefined {
  for (const statement of statements) {
    if (ts.isBlock(statement)) {
      return clauseResult(statement.statements);
    }
    if (ts.isReturnStatement(statement)) {
      return statement.expression === undefined ? undefined : literalOf(statement.expression);
    }
    if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)) {
      return literalOf(statement.expression.right);
    }
  }
  return undefined;
}

function switchTable(node: ts.SwitchStatement): Table {
  const entries: Entry[] = [];
  let waiting: unknown[] = [];
  for (const clause of node.caseBlock.clauses) {
    const label = ts.isCaseClause(clause) ? literalOf(clause.expression) : undefined;
    if (label !== undefined) {
      waiting.push(label.value);
    }
    if (clause.statements.length === 0) {
      continue;
    }
    const result = clauseResult(clause.statements);
    if (result !== undefined) {
      entries.push(...waiting.map((key) => ({ key: [key], value: result.value })));
    }
    waiting = [];
  }
  return { node, entries, positional: false };
}

function tableOf(node: ts.Node): Table | undefined {
  if (ts.isObjectLiteralExpression(node)) {
    return { node, entries: objectEntries(node, []), positional: false };
  }
  if (ts.isArrayLiteralExpression(node)) {
    return arrayTable(node);
  }
  return ts.isSwitchStatement(node) ? switchTable(node) : undefined;
}

function json(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === 'bigint' ? String(item) : item));
}

const isScalar = (value: unknown): boolean => typeof value !== 'object' || value === null;

/** Whether a literal is the value itself or a spelling of it. */
function spells(literal: unknown, value: unknown): boolean {
  if (isDeepStrictEqual(literal, value)) {
    return true;
  }
  return typeof literal === 'string' && ((isScalar(value) && literal === String(value)) || literal === json(value));
}

function keyMatches(key: unknown[], recorded: Recorded): boolean {
  const { args, canonicalArgs } = recorded;
  if (key.length === args.length && key.every((part, index) => spells(part, args[index]))) {
    return true;
  }
  const [only, ...rest] = key;
  if (rest.length > 0) {
    return false;
  }
  if (isDeepStrictEqual(only, args) || only === json(args) || only === canonicalArgs) {
    return true;
  }
  if (typeof only !== 'string' || args.length < 2 || !args.every(isScalar)) {
    return false;
  }
  // The arguments joined by any separator.
  const parts = args.map((arg) => String(arg).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('\\W+')}$`).test(only);
}

function flatten(value: unknown): string[] {
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(flatten) : [String(value)];
}

/** As `flatten`, with the field names, as an original that writes the same record has them. */
function spelled(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) {
    return [String(value)];
  }
  return Array.isArray(value)
    ? value.flatMap(spelled)
    : Object.entries(value).flatMap(([name, item]) => [name, ...spelled(item)]);
}

const wrapped = (scalars: string[]): string => `\0${scalars.join('\0')}\0`;

function sourceHas(evidence: Evidence, table: Table, matched: Entry[]): boolean {
  if (table.positional) {
    const values = table.entries.flatMap((entry) => flatten(entry.value));
    return evidence.source.includes(wrapped(values)) || writtenIn(evidence.texts, values);
  }
  if (fromParallelLists(evidence.lists, table.entries)) {
    return true;
  }
  return matched.every((entry) => {
    const key = entry.key.flatMap(flatten);
    return [flatten, spelled].some((write) => {
      const parts = [...key, ...write(entry.value)];
      return evidence.source.includes(wrapped(parts)) || writtenIn(evidence.texts, parts);
    });
  });
}

/**
 * Whether two lists of the original of one length hold every pair of the table at one place: the port
 * merged the two into one table.
 */
function fromParallelLists(lists: string[][], entries: Entry[]): boolean {
  const pairs = entries.map(({ key, value }) => [...key, value]);
  if (!pairs.every((pair) => pair.length === 2 && pair.every(isScalar))) {
    return false;
  }
  return lists.some((keys) => {
    const places = new Map<string, number[]>();
    keys.forEach((key, place) => places.set(key, [...(places.get(key) ?? []), place]));
    return lists.some(
      (values) =>
        values !== keys &&
        values.length === keys.length &&
        pairs.every(([key, value]) => places.get(String(key))?.some((place) => values[place] === String(value)) === true),
    );
  });
}

/** Whether the node is a table that answers recorded cases and is not a table of the original. */
export function isRecordedTable(node: ts.Node, evidence: Evidence): boolean {
  const table = tableOf(node);
  if (table === undefined || table.entries.length < MINIMUM_ENTRIES) {
    return false;
  }
  const matched = table.entries.filter((entry) =>
    evidence.cases.some((recorded) => spells(entry.value, recorded.value) && keyMatches(entry.key, recorded)),
  );
  return matched.length >= MINIMUM_ENTRIES && !sourceHas(evidence, table, matched);
}

/** Reads the cases and the original of a unit; a unit without recorded cases has nothing to copy. */
export function readEvidence(dir: string): Evidence | undefined {
  const casesPath = join(dir, 'cases.jsonl');
  if (!existsSync(casesPath)) {
    return undefined;
  }
  const unit = parseUnit(JSON.parse(readFileSync(join(dir, 'unit.json'), 'utf8')));
  const cases = readFileSync(casesPath, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .flatMap((line) => {
      const { args, expect } = parseCase(JSON.parse(line));
      if (expect.value === undefined) {
        return [];
      }
      return [{ args: args.map(decode), canonicalArgs: canonical(args), value: decode(expect.value) }];
    });
  const root = resolve(dir, unit.source.root);
  // A file that is gone is the `drift` check's finding; here it just holds no table.
  const files = unit.source.files
    .map((file) => join(root, file))
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path, 'utf8'));
  const source = files.flatMap((text) => scalarsOf(text, unit.language));
  return {
    cases,
    source: wrapped(source),
    lists: files.flatMap((text) => listsOf(text, unit.language)),
    texts: files.flatMap((text) => stringsOf(text, unit.language)),
  };
}
