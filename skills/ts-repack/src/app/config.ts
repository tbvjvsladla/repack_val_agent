// `app.json` and the `cases.jsonl` of an application (references/engine.md sections 11.1 and 11.2).
import { existsSync, readFileSync } from 'node:fs';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { join, normalize } from 'node:path';
import { choice, decision, fail, fieldsOf, filled, isObject, listOf, matching, SchemaError, text, unique } from '../schema.ts';
import type { AppDecision } from '../schema.ts';
import { checkSourcePaths, jsonLines, PreconditionError } from '../unit.ts';

export type AppKind = 'cli' | 'http';

export interface Obligation {
  id: string;
  kind: 'command' | 'flag' | 'route';
  name: string;
}

export interface App {
  app: string;
  kind: AppKind;
  source: { root: string; files: string[]; command: string[] };
  port: { entry: string };
  obligations: Obligation[];
  decisions: AppDecision[];
}

export interface CliInput {
  argv: string[];
  stdin: string;
  env: Record<string, string>;
  files: Record<string, string>;
}

export interface HttpRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

export interface HttpInput {
  /** Added to the environment the server is started with. */
  env?: Record<string, string>;
  requests: HttpRequest[];
}

export type Input = CliInput | HttpInput;

export interface CliExpect {
  exit: number;
  stdout: string;
  stderr: string;
  files: Record<string, string>;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface HttpExpect {
  responses: HttpResponse[];
}

export type Expect = CliExpect | HttpExpect;

export interface AppCase {
  id: string;
  covers: string[];
  input: Input;
  /** Null until `app record` has run the original on the case. */
  expect: Expect | null;
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MASK_FIELD = /^(?:stdout|stderr|body|header:[^\s:]+|file:.+)$/;
const ENTRY = /^src\/.+\.[mc]?ts$/;

const bytes = (json: unknown, path: string): string => matching(json, path, BASE64);

/** An object whose names are free; each value is read by `item`. */
function mapOf(json: unknown, path: string, item: (json: unknown, path: string) => string): Record<string, string> {
  if (!isObject(json)) {
    fail(path, 'an object');
  }
  return Object.fromEntries(Object.entries(json).map(([name, value]) => [name, item(value, `${path}.${name}`)]));
}

function obligation(json: unknown, path: string): Obligation {
  const raw = fieldsOf(json, path, ['id', 'kind', 'name']);
  return {
    id: filled(raw['id'], `${path}.id`),
    kind: choice(raw['kind'], `${path}.kind`, ['command', 'flag', 'route'] as const),
    name: filled(raw['name'], `${path}.name`),
  };
}

function appDecision(json: unknown, path: string): AppDecision {
  if (isObject(json) && json['kind'] === 'dependency') {
    const parsed = decision(json, path);
    return parsed.kind === 'dependency' ? parsed : fail(path, 'a dependency');
  }
  const raw = fieldsOf(json, path, ['kind', 'target', 'field', 'pattern', 'reason']);
  const pattern = filled(raw['pattern'], `${path}.pattern`);
  try {
    new RegExp(pattern, 'gu');
  } catch (error: unknown) {
    throw new SchemaError(`${path}.pattern: not a regular expression`, { cause: error });
  }
  return {
    kind: choice(raw['kind'], `${path}.kind`, ['mask'] as const),
    target: filled(raw['target'], `${path}.target`),
    field: matching(raw['field'], `${path}.field`, MASK_FIELD),
    pattern,
    reason: filled(raw['reason'], `${path}.reason`),
  };
}

/** Reads `<dir>/app.json`. */
export function loadApp(dir: string): App {
  const path = join(dir, 'app.json');
  if (!existsSync(path)) {
    throw new PreconditionError(`no app.json in ${dir}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error: unknown) {
    throw new SchemaError(`${path}: not JSON`, { cause: error });
  }
  const raw = fieldsOf(json, 'app.json', ['schema', 'app', 'kind', 'source', 'port', 'obligations', 'decisions']);
  if (raw['schema'] !== 1) {
    fail('app.json.schema', '1');
  }
  const source = fieldsOf(raw['source'], 'app.json.source', ['root', 'files', 'command']);
  const files = listOf(source['files'], 'app.json.source.files', filled);
  checkSourcePaths(files);
  // Without a file there is nothing that `drift` could compare.
  if (files.length === 0) {
    fail('app.json.source.files', 'at least one file');
  }
  const command = listOf(source['command'], 'app.json.source.command', text);
  if (command[0] === undefined || command[0] === '') {
    fail('app.json.source.command', 'a program and its arguments');
  }
  const port = fieldsOf(raw['port'], 'app.json.port', ['entry']);
  const entry = matching(port['entry'], 'app.json.port.entry', ENTRY);
  if (normalize(entry) !== entry) {
    fail('app.json.port.entry', 'a plain path under src/');
  }
  const obligations = listOf(raw['obligations'], 'app.json.obligations', obligation);
  unique(
    obligations.map(({ id }) => id),
    'app.json.obligations',
  );
  return {
    app: filled(raw['app'], 'app.json.app'),
    kind: choice(raw['kind'], 'app.json.kind', ['cli', 'http'] as const),
    source: { root: filled(source['root'], 'app.json.source.root'), files, command },
    port: { entry },
    obligations,
    decisions: listOf(raw['decisions'], 'app.json.decisions', appDecision),
  };
}

/** A path of a file the engine writes into the working folder of a case. */
function checkWorkPath(file: string, path: string): void {
  const leaves = file.startsWith('/') || file === '..' || file.startsWith('../');
  if (file === '' || file === '.' || file.endsWith('/') || file.includes('\0') || leaves || normalize(file) !== file) {
    fail(path, 'a plain relative path to a file');
  }
}

function cliInput(raw: Record<string, unknown>, where: string): CliInput {
  const files = mapOf(raw['files'], `${where}.files`, bytes);
  Object.keys(files).forEach((file) => checkWorkPath(file, `${where}.files.${file}`));
  return {
    argv: listOf(raw['argv'], `${where}.argv`, text),
    stdin: bytes(raw['stdin'], `${where}.stdin`),
    env: mapOf(raw['env'], `${where}.env`, text),
    files,
  };
}

function httpRequest(json: unknown, where: string): HttpRequest {
  const raw = fieldsOf(json, where, ['method', 'path', 'headers', 'body']);
  const headers = mapOf(raw['headers'], `${where}.headers`, text);
  for (const [name, value] of Object.entries(headers)) {
    try {
      validateHeaderName(name);
      validateHeaderValue(name, value);
    } catch (error: unknown) {
      throw new SchemaError(`${where}.headers.${name}: not an HTTP header`, { cause: error });
    }
  }
  return {
    method: matching(raw['method'], `${where}.method`, /^[A-Z]+$/),
    path: matching(raw['path'], `${where}.path`, /^\/[!-~]*$/),
    headers,
    body: bytes(raw['body'], `${where}.body`),
  };
}

function httpInput(raw: Record<string, unknown>, where: string): HttpInput {
  const requests = listOf(raw['requests'], `${where}.requests`, httpRequest);
  if (requests.length === 0) {
    return fail(`${where}.requests`, 'at least one request');
  }
  return raw['env'] === undefined ? { requests } : { env: mapOf(raw['env'], `${where}.env`, text), requests };
}

function cliExpect(json: unknown, where: string): CliExpect {
  const raw = fieldsOf(json, where, ['exit', 'stdout', 'stderr', 'files']);
  const exit = raw['exit'];
  return {
    exit: typeof exit === 'number' && Number.isInteger(exit) ? exit : fail(`${where}.exit`, 'an exit code'),
    stdout: bytes(raw['stdout'], `${where}.stdout`),
    stderr: bytes(raw['stderr'], `${where}.stderr`),
    files: mapOf(raw['files'], `${where}.files`, bytes),
  };
}

function httpResponse(json: unknown, where: string): HttpResponse {
  const raw = fieldsOf(json, where, ['status', 'headers', 'body']);
  const status = raw['status'];
  return {
    status: typeof status === 'number' && Number.isInteger(status) ? status : fail(`${where}.status`, 'a status code'),
    headers: mapOf(raw['headers'], `${where}.headers`, text),
    body: bytes(raw['body'], `${where}.body`),
  };
}

function httpExpect(json: unknown, where: string): HttpExpect {
  const raw = fieldsOf(json, where, ['responses']);
  return { responses: listOf(raw['responses'], `${where}.responses`, httpResponse) };
}

/** Reads `<dir>/cases.jsonl`; a `mask` that names no case of it is a mistake. */
export function loadAppCases(dir: string, app: App): AppCase[] {
  const path = join(dir, 'cases.jsonl');
  if (!existsSync(path)) {
    throw new PreconditionError(`no cases.jsonl in ${dir}`);
  }
  const inputFields = app.kind === 'cli' ? ['argv', 'stdin', 'env', 'files'] : ['requests'];
  const cases = jsonLines(path).map(({ value, where }): AppCase => {
    const raw = fieldsOf(value, where, ['id', 'covers', ...inputFields], app.kind === 'cli' ? ['expect'] : ['env', 'expect']);
    const expected = raw['expect'];
    const readExpect = app.kind === 'cli' ? cliExpect : httpExpect;
    return {
      id: filled(raw['id'], `${where}.id`),
      covers: listOf(raw['covers'], `${where}.covers`, text),
      input: app.kind === 'cli' ? cliInput(raw, where) : httpInput(raw, where),
      expect: expected === undefined ? null : readExpect(expected, `${where}.expect`),
    };
  });
  const ids = cases.map(({ id }) => id);
  unique(ids, `${path}: id`);
  for (const [index, entry] of app.decisions.entries()) {
    if (entry.kind === 'mask' && entry.target !== '*' && !ids.includes(entry.target)) {
      fail(`app.json.decisions[${index}].target`, 'the id of a case or "*"');
    }
  }
  return cases;
}

/** One line of `cases.jsonl`. */
export function caseLine({ id, covers, input, expect }: AppCase): string {
  return `${JSON.stringify({ id, covers, ...input, ...(expect === null ? {} : { expect }) })}\n`;
}
