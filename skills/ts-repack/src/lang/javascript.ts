// The recorder of JavaScript originals: what the source says (functions, JSDoc types, constants,
// effects) and what running it shows (references/engine.md sections 2.2, 7 and 8).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { runSession, type Probes, type SessionOptions } from '../protocol.ts';
import { missingTypes, type TypeDecl } from '../schema.ts';
import { readScript } from '../script.ts';
import { withinTime } from './limits.ts';
import { watchedFile } from '../watch.ts';
import { namedFunctions } from './javascript/named.ts';
import { onlyAtLoad } from './javascript/loading.ts';
import { instrument } from './javascript/probes.ts';
import { declaredValue } from './javascript/values.ts';
import { calledThrough, Reach, type Deferred } from './javascript/reach.ts';
import { importEffects } from './javascript/filled.ts';
import { Flow, isFrozen, type Found } from './javascript/shared.ts';
import { runtimeName, Sources } from './javascript/sources.ts';
import { functionOf, nameText, usesThis, type FunctionNode } from './javascript/syntax.ts';
import {
  RunnerError,
  comparedNames, comparisonKey, uncompared,
  type AnalyzedFunction,
  type Comparison,
  type CoverageGap,
  type Effect,
  type Execution,
  type Ran,
  type SharedState,
} from './types.ts';
import type { Recorder, RunRequest, RunResult } from './types.ts';

const sameKey = (effect: Effect): string =>
  [effect.target, effect.kind, effect.detail, effect.file, effect.line, effect.via].join('\0');

/** The declared type a JSDoc type expression stands for, or null when it does not settle one. */
function declOf(node: ts.TypeNode | undefined): TypeDecl | null {
  if (node === undefined) {
    return null;
  }
  switch (node.kind) {
    case ts.SyntaxKind.BooleanKeyword:
      return { kind: 'bool' };
    case ts.SyntaxKind.StringKeyword:
      return { kind: 'string' };
    case ts.SyntaxKind.NumberKeyword:
      return { kind: 'float' };
    case ts.SyntaxKind.BigIntKeyword:
      return { kind: 'bigint' };
    case ts.SyntaxKind.UndefinedKeyword:
    case ts.SyntaxKind.VoidKeyword:
      return { kind: 'undefined' };
    default:
      break;
  }
  if (ts.isParenthesizedTypeNode(node) || ts.isJSDocNonNullableType(node) || ts.isJSDocOptionalType(node)) {
    return declOf(node.type);
  }
  if (ts.isJSDocNullableType(node)) {
    const inner = declOf(node.type);
    return inner && { kind: 'union', anyOf: [inner, { kind: 'null' }] };
  }
  if (ts.isLiteralTypeNode(node)) {
    const literal = node.literal;
    if (literal.kind === ts.SyntaxKind.NullKeyword) {
      return { kind: 'null' };
    }
    if (ts.isStringLiteral(literal)) {
      return { kind: 'literal', value: literal.text };
    }
    if (ts.isNumericLiteral(literal)) {
      return { kind: 'literal', value: Number(literal.text) };
    }
    if (ts.isPrefixUnaryExpression(literal) && ts.isNumericLiteral(literal.operand)) {
      return literal.operator === ts.SyntaxKind.MinusToken ? { kind: 'literal', value: -Number(literal.operand.text) } : null;
    }
    if (literal.kind === ts.SyntaxKind.TrueKeyword || literal.kind === ts.SyntaxKind.FalseKeyword) {
      return { kind: 'literal', value: literal.kind === ts.SyntaxKind.TrueKeyword };
    }
    // No declaration says exactly this; a person fills it in.
    return null;
  }
  if (ts.isArrayTypeNode(node)) {
    const items = declOf(node.elementType);
    return items && { kind: 'list', items };
  }
  if (ts.isTupleTypeNode(node)) {
    const items = node.elements.map(declOf);
    return items.every((item) => item !== null) ? { kind: 'tuple', items } : null;
  }
  if (ts.isUnionTypeNode(node)) {
    const anyOf = node.types.map(declOf);
    return anyOf.every((item) => item !== null) ? { kind: 'union', anyOf } : null;
  }
  if (ts.isTypeLiteralNode(node)) {
    const fields = node.members.map((member) => {
      const type = ts.isPropertySignature(member) ? declOf(member.type) : null;
      const name = nameText(member.name);
      return type && name !== undefined && { name, type, ...(member.questionToken ? { optional: true } : {}) };
    });
    return fields.every((field) => typeof field === 'object' && field !== null) ? { kind: 'record', fields } : null;
  }
  return ts.isTypeReferenceNode(node) || ts.isExpressionWithTypeArguments(node) ? referenceDecl(node) : null;
}

function referenceDecl(node: ts.TypeReferenceNode | ts.ExpressionWithTypeArguments): TypeDecl | null {
  const name = (ts.isTypeReferenceNode(node) ? node.typeName : node.expression).getText().replace(/\.$/, '');
  const [first, second] = (node.typeArguments ?? []).map(declOf);
  const keys = first && ['string', 'int', 'bigint', 'bool', 'literal'].includes(first.kind);
  switch (name) {
    case 'Uint8Array':
      return { kind: 'bytes', mutable: true };
    case 'Array':
    case 'ReadonlyArray':
      return first ? { kind: 'list', items: first } : null;
    case 'Set':
      return first && keys ? { kind: 'set', items: first } : null;
    case 'Map':
      return first && second && keys ? { kind: 'dict', keys: first, values: second, ordered: true } : null;
    case 'Record':
    case 'Object':
      return first?.kind === 'string' && second ? { kind: 'object', values: second } : null;
    default:
      return null;
  }
}

function returnDecl(node: FunctionNode): TypeDecl | null {
  const type = ts.getJSDocReturnType(node);
  const promised = type && ts.isTypeReferenceNode(type) && type.typeName.getText() === 'Promise';
  return declOf(promised ? type.typeArguments?.[0] : type);
}

function unsupportedReason(node: FunctionNode, name: string, exported: boolean): string | null {
  if (!exported) {
    return 'not exported, so it cannot be called';
  }
  if (name === 'default') {
    return 'anonymous default export, which has no name for the port';
  }
  if (node.asteriskToken !== undefined) {
    return 'generator';
  }
  if (node.parameters.some((param) => param.dotDotDotToken !== undefined)) {
    return 'rest parameter';
  }
  if (node.parameters.some((param) => !ts.isIdentifier(param.name))) {
    return 'destructured parameter';
  }
  const inside = [...node.parameters, ...(node.body === undefined ? [] : [node.body])];
  return inside.some(usesThis) ? 'uses this or arguments' : null;
}

/** What the code that the function reaches writes as numbers and strings, and computes from numbers. */
function constantsOfFunction(sources: Sources, name: string, node: FunctionNode): Pick<AnalyzedFunction, 'constants' | 'computed'> {
  const { constants, computed } = new Reach(sources, name, [node]);
  return { constants: [...constants], computed: [...computed].filter((value) => !constants.has(value)) };
}

function describe(sources: Sources, name: string, node: FunctionNode, exported: boolean): AnalyzedFunction {
  return {
    name,
    file: sources.fileOf(node),
    line: sources.lineOf(node),
    params: node.parameters.map((param) => ({
      name: param.name.getText(),
      type: declOf(ts.getJSDocType(param)),
      ...(param.initializer === undefined ? {} : { optional: true as const }),
    })),
    returns: returnDecl(node),
    ...constantsOfFunction(sources, name, node),
    unsupported: unsupportedReason(node, name, exported),
  };
}

/** An entry for what may be a function and cannot be a target, so that the list leaves nothing out. */
const unlisted = (sources: Sources, name: string, node: ts.Node, unsupported: string): AnalyzedFunction => ({
  name,
  file: sources.fileOf(node),
  line: sources.lineOf(node),
  params: [],
  returns: null,
  constants: [],
  unsupported,
});

/** Whether an export may hold a function that its source does not write out. */
function isMade(declaration: ts.Node): boolean {
  if (ts.isVariableDeclaration(declaration) && !ts.isIdentifier(declaration.name)) {
    return false;
  }
  const value = ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
  if (value === undefined) {
    return false;
  }
  if (ts.isCallExpression(value)) {
    return !['Object.freeze', 'Symbol', 'Symbol.for'].includes(value.expression.getText());
  }
  return ts.isPropertyAccessExpression(value) || ts.isConditionalExpression(value) || ts.isIdentifier(value);
}

/** `module.exports` or `exports.x` assigned where reading does not follow it, as UMD wrappers do. */
function hiddenExport(source: ts.SourceFile): ts.Node | undefined {
  const visit = (node: ts.Node): ts.Node | undefined => {
    const assigns = ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    return assigns && /^(module\.exports|exports\.[\w$]+)$/.test(node.left.getText()) ? node : ts.forEachChild(node, visit);
  };
  return ts.forEachChild(source, visit);
}

/** The functions and class methods of one file, exported ones under the name a caller asks for. */
function functionsOf(sources: Sources, source: ts.SourceFile): AnalyzedFunction[] {
  const found: AnalyzedFunction[] = [];
  const listed = new Set<FunctionNode>();
  const exports = sources.exports(source);
  for (const [exported, declaration] of sources.callables(source)) {
    const node = functionOf(declaration);
    const name = exported === 'default' ? (runtimeName(declaration) ?? exported) : exported;
    if (node !== undefined && !listed.has(node)) {
      listed.add(node);
      found.push(describe(sources, name, node, true));
    } else if (node === undefined && !ts.isSourceFile(declaration) && isMade(declaration)) {
      const why = 'not written out as a function: what it holds is made when the file loads';
      found.push(unlisted(sources, exported, declaration, why));
    }
  }
  const hidden = exports.size === 0 ? hiddenExport(source) : undefined;
  if (hidden !== undefined) {
    found.push(unlisted(sources, 'module.exports', hidden, 'exported inside a function or a block, where reading does not follow it'));
  }
  for (const statement of source.statements) {
    const declarations = ts.isVariableStatement(statement) ? statement.declarationList.declarations : [statement];
    for (const declaration of declarations) {
      const node = functionOf(declaration);
      if (node !== undefined && !listed.has(node)) {
        const name = (declaration as ts.FunctionDeclaration).name?.getText() ?? 'default';
        found.push(describe(sources, name, node, false));
      }
      if (ts.isClassDeclaration(declaration)) {
        for (const method of declaration.members.filter(ts.isMethodDeclaration)) {
          const name = `${declaration.name?.getText() ?? 'default'}.${method.name.getText()}`;
          found.push({ ...describe(sources, name, method, false), unsupported: 'class method' });
        }
      }
    }
  }
  return found.sort((left, right) => left.line - right.line);
}

async function analyze(sourceRoot: string, files: string[]): Promise<AnalyzedFunction[]> {
  return withinTime('JavaScript', () => {
    const sources = new Sources(sourceRoot, files);
    return [...sources.files.values()].flatMap((source) => functionsOf(sources, source));
  });
}

/** A target together with everything its source says about it. */
interface Traced {
  name: string;
  line: number;
  node: FunctionNode;
  reach: Reach;
}

/** The place of an executed function, for a message. */
function placeOf(sources: Sources, ran: Ran): string {
  const source = ran.own ? sources.files.get(ran.file) : undefined;
  if (source !== undefined) {
    return `${ran.file}:${source.getLineAndCharacterOfPosition(ran.start).line + 1}`;
  }
  if (!ran.file.startsWith('file:')) {
    return ran.file === '' ? 'code built from a string' : ran.file;
  }
  const path = fileURLToPath(ran.file);
  return `${path}:${readScript(path).slice(0, ran.start).split('\n').length}`;
}

/**
 * Where the calls of a target ran code that reading it did not: a function outside what was read, or
 * another function in place of the declaration of the target (engine.md 8).
 */
function unread(sources: Sources, traced: Traced[], executions: Execution[]): Effect[] {
  return traced.flatMap(({ name, line, node, reach }): Effect[] => {
    const ran = executions.flatMap((execution) => execution.ran).filter((entry) => entry.target === name);
    const read = [...reach.read].map((found) => ({
      file: sources.fileOf(found),
      from: found.getStart(),
      to: found.getEnd(),
    }));
    const report = (detail: string): Effect => ({
      target: name,
      kind: 'external',
      detail: `${detail}; leave this target out of the unit`,
      file: sources.fileOf(node),
      line,
      via: 'runtime',
    });
    const others = ran.filter(
      (entry) =>
        !entry.own || !read.some(({ file, from, to }) => file === entry.file && from <= entry.start && entry.end <= to),
    );
    const found = others.map((entry) => report(`the call ran code that reading the source did not: ${placeOf(sources, entry)}`));
    const body = node.body?.getStart() ?? node.getEnd();
    const declared = ran
      .filter((entry) => entry.own && entry.file === sources.fileOf(node) && entry.end === node.getEnd())
      .filter((entry) => entry.start >= node.getStart() && entry.start <= body)
      .reduce((sum, entry) => sum + entry.count, 0);
    const calls = executions.reduce((sum, execution) => sum + (execution.invoked[name] ?? 0), 0);
    if (declared < calls) {
      const instead = others[0] === undefined ? 'another function or a built-in' : placeOf(sources, others[0]);
      found.push(report(`${calls} calls ran the declaration ${declared} times; ran instead: ${instead}`));
    }
    return found;
  });
}

/** A function `coverage` asks for, as offsets and lines of its file. */
interface Wanted {
  file: string;
  start: number;
  end: number;
  from: number;
  to: number;
}

/**
 * The functions of a target that `coverage` asks for: those reading it followed, those it names, and
 * those of the unit that ran while it was called (engine.md 9).
 */
function wantedOf(sources: Sources, { name, reach }: Traced, executions: Execution[]): Wanted[] {
  const at = (file: string, start: number, end: number): Wanted => {
    const source = sources.files.get(file) as ts.SourceFile;
    return { file, start, end, from: sources.lineOf(source, start), to: sources.lineOf(source, end) };
  };
  const rangeOf = (found: ts.Node): Wanted => at(sources.fileOf(found), found.getStart(), found.getEnd());
  const read = [...reach.read].map(rangeOf);
  const inside = (ran: Ran) => (range: Wanted) => range.file === ran.file && range.start <= ran.start && ran.end <= range.end;
  // What ran and was not read is an effect already (`unread`).
  const ran = executions
    .flatMap((execution) => execution.ran)
    .filter((entry) => entry.target === name && entry.own && read.some(inside(entry)));
  return [
    ...[...namedFunctions(sources, reach.functions)].map(rangeOf),
    ...ran.map((entry) => at(entry.file, entry.start, entry.end)),
  ];
}

/** The name and lines of the function that begins at a block which no call ran. */
function unrunAt(sources: Sources, source: ts.SourceFile, at: number): CoverageGap['unrun'] {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (node.getStart() <= at && at < node.getEnd()) {
      found = ts.isFunctionLike(node) && 'body' in node ? node : found;
      ts.forEachChild(node, visit);
    }
  };
  ts.forEachChild(source, visit);
  if (found === undefined) {
    return undefined;
  }
  const holder = found.parent;
  const named = (found as ts.FunctionDeclaration).name ?? (ts.isBinaryExpression(holder) ? holder.left : undefined);
  const name = named ?? (holder as ts.PropertyAssignment | ts.VariableDeclaration).name;
  return {
    name: name?.getText() ?? (ts.isConstructorDeclaration(found) ? 'constructor' : 'a function without a name'),
    from: sources.lineOf(source, found.getStart()),
    to: sources.lineOf(source, found.getEnd()),
  };
}

/** The column of a gap, and the outcome of the condition whose block it is, when the text tells. */
function placeIn(source: ts.SourceFile, { at = 0, side }: CoverageGap): { column: number; side?: boolean } {
  const column = source.getLineAndCharacterOfPosition(at).character + 1;
  let found = side;
  const visit = (node: ts.Node): void => {
    const arms = ts.isIfStatement(node)
      ? [node.thenStatement, node.elseStatement]
      : ts.isConditionalExpression(node)
        ? [node.whenTrue, node.whenFalse]
        : [];
    const index = arms.findIndex((arm) => arm?.getStart() === at);
    if (index !== -1) {
      found = index === 0;
    }
    ts.forEachChild(node, visit);
  };
  if (found === undefined) {
    visit(source);
  }
  return found === undefined ? { column } : { column, side: found };
}

/** Whether a function ran during some call, whatever its name said about that. */
function ranInCalls(sources: Sources, node: ts.FunctionLikeDeclaration, executions: Execution[]): boolean {
  const body = node.body?.getStart() ?? node.getEnd();
  const file = sources.fileOf(node);
  return executions.some((execution) =>
    execution.ran.some(
      (entry) =>
        entry.own && entry.file === file && entry.end === node.getEnd() && entry.start >= node.getStart() && entry.start <= body,
    ),
  );
}

/** The innermost function of a file that holds the offset. */
function functionAt(source: ts.SourceFile, at: number): ts.FunctionLikeDeclaration | undefined {
  let found: ts.FunctionLikeDeclaration | undefined;
  const visit = (node: ts.Node): void => {
    if (node.getStart() <= at && at < node.getEnd()) {
      found = ts.isFunctionLike(node) && 'body' in node ? (node as ts.FunctionLikeDeclaration) : found;
      ts.forEachChild(node, visit);
    }
  };
  ts.forEachChild(source, visit);
  return found;
}

/**
 * Whether the offset is in a static field or block of a class that no function holds: such code runs
 * once, as the class is defined, so no call can reach it.
 */
function inStaticSetup(source: ts.SourceFile, at: number): boolean {
  let setup = false;
  let held = false;
  const visit = (node: ts.Node): void => {
    if (node.getStart() <= at && at < node.getEnd()) {
      held ||= ts.isFunctionLike(node);
      setup ||=
        ts.isClassStaticBlockDeclaration(node) ||
        (ts.isPropertyDeclaration(node) && (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Static) !== 0);
      ts.forEachChild(node, visit);
    }
  };
  ts.forEachChild(source, visit);
  return setup && !held;
}

/**
 * Whether a gap is in a function that only the load runs and the load ran it. No call can reach
 * the rest of such a function, and a loop of it that ran has no calls left to skip it.
 */
function leftToLoad(sources: Sources, only: Set<ts.Node>, executions: Execution[], gap: CoverageGap): boolean {
  if (gap.at === undefined || !(gap.atLoad === true || gap.loop === true)) {
    return false;
  }
  const source = sources.files.get(gap.file) as ts.SourceFile;
  if (gap.atLoad === true && inStaticSetup(source, gap.at)) {
    return true;
  }
  const holder = functionAt(source, gap.at);
  return holder !== undefined && only.has(holder) && !ranInCalls(sources, holder, executions);
}

/**
 * Whether the function may have run during a call. Looser than `ranInCalls`, which its use to
 * excuse a block needs: any function that starts before the body and ends inside counts.
 */
function mayHaveRun(sources: Sources, node: FunctionNode, executions: Execution[]): boolean {
  const body = node.body?.getStart() ?? node.getEnd();
  const file = sources.fileOf(node);
  return executions.some((execution) =>
    execution.ran.some(
      (entry) =>
        entry.own && entry.file === file && entry.start >= node.getStart() && entry.start <= body && entry.end <= node.getEnd(),
    ),
  );
}

/**
 * What the reading put off, settled by the run: the refusals of functions that ran during a call, and
 * the requests of those that did not, whose answers no longer count. An unmeasured run keeps all.
 */
function settle(sources: Sources, traced: Traced[], executions: Execution[] | null): { revived: Effect[]; quiet: Comparison[] } {
  const ran = ({ holder }: Deferred): boolean => executions === null || mayHaveRun(sources, holder, executions);
  const revived: Effect[] = [];
  const quiet: Comparison[] = [];
  for (const { reach } of traced) {
    const kept = new Set(reach.compare.keys());
    for (const entry of reach.deferred.filter(ran)) {
      if (entry.effect !== undefined) {
        revived.push(entry.effect);
      } else if (entry.compare !== undefined) {
        kept.add(comparisonKey(entry.compare));
      }
    }
    for (const { compare } of reach.deferred) {
      if (compare !== undefined && !kept.has(comparisonKey(compare)) && !kept.has(`${compare.file} ${compare.name}`)) {
        quiet.push(compare);
      }
    }
  }
  return { revived, quiet };
}

/** Whether an effect is what looking through the value of one of these requests found. */
const answers = (quiet: Comparison[], effect: Effect): boolean =>
  quiet.some(
    ({ target, file, name }) =>
      effect.target === target && effect.file === file && effect.via === 'runtime' && effect.detail.startsWith(`${name} holds `),
  );

/** Blocks that no process ran, given to the targets whose functions contain them. */
function gapsOf(sources: Sources, traced: Traced[], sessions: CoverageGap[][], executions: Execution[]): CoverageGap[] {
  const key = (gap: CoverageGap): string => `${gap.file}:${gap.line}:${gap.what}:${gap.at ?? ''}`;
  const [first, ...others] = sessions.map((gaps) => new Map(gaps.map((gap) => [key(gap), gap])));
  const never = first && [...first].filter(([id]) => others.every((gaps) => gaps.has(id))).map(([, gap]) => gap);
  const only = onlyAtLoad(sources, new Set(traced.map(({ node }) => node)));
  return traced.flatMap((target) => {
    const { name } = target;
    const found = new Map<string, CoverageGap>();
    for (const { file, start, end, from, to } of wantedOf(sources, target, executions)) {
      // No process lived to report its coverage.
      const inside: CoverageGap[] =
        never === undefined
          ? [{ target: name, file, line: from, what: 'line' }]
          : never.filter(
              (gap) =>
                gap.file === file &&
                // A neighbour on the same line is told apart by where the block starts.
                (gap.at === undefined ? gap.line >= from && gap.line <= to : gap.at >= start && gap.at < end),
            );
      for (const gap of inside.filter((entry) => !leftToLoad(sources, only, executions, entry))) {
        const { line, what, at } = gap;
        const source = sources.files.get(file) as ts.SourceFile;
        const place = at === undefined ? {} : placeIn(source, gap);
        // Only the range of a whole function is reported as a line.
        const unrun = at === undefined || what !== 'line' ? undefined : unrunAt(sources, source, at);
        found.set(`${file}:${line}:${what}:${at ?? ''}`, { target: name, file, line, what, ...place, ...(unrun && { unrun }) });
      }
    }
    return [...found.values()];
  });
}

/** The `type` the nearest `package.json` gives the files of a folder. */
function moduleType(folder: string): string | undefined {
  for (let at = folder; ; at = dirname(at)) {
    const path = join(at, 'package.json');
    if (existsSync(path)) {
      try {
        return (JSON.parse(readFileSync(path, 'utf8')) as { type?: string }).type;
      } catch (error: unknown) {
        throw new RunnerError(`cannot read ${path}`, { cause: error });
      }
    }
    if (dirname(at) === at) {
      return undefined;
    }
  }
}

/** A temporary copy of the files with branch counters, removed after `use`. */
async function withProbes<T>(root: string, files: string[], use: (copy: string, probes: Probes[]) => Promise<T>): Promise<T> {
  const copy = realpathSync(mkdtempSync(join(tmpdir(), 'ts-repack-coverage-')));
  try {
    const probes = files.map((file, index) => {
      const instrumented = instrument(file, readScript(join(root, file)), index);
      mkdirSync(dirname(join(copy, file)), { recursive: true });
      writeFileSync(join(copy, file), instrumented.code);
      return instrumented.probes;
    });
    // A folder's `package.json` decides how its `.js` files load.
    for (const folder of new Set(files.map((file) => dirname(file)))) {
      const type = moduleType(join(root, folder));
      writeFileSync(join(copy, folder, 'package.json'), JSON.stringify(type === undefined ? {} : { type }));
    }
    return await use(copy, probes);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

async function record(request: RunRequest, root: string, asked: Comparison[], probes: Probes[] | undefined): Promise<{
  session: Awaited<ReturnType<typeof runSession>>;
  measured: Awaited<ReturnType<typeof runSession>>;
}> {
  const { unit, calls, coverage } = request;
  const options: SessionOptions = {
    worker: 'original',
    allowRead: [root],
    cwd: root,
    allowInspector: true,
    load: {
      language: unit.language,
      root,
      files: unit.source.files,
      targets: unit.targets,
      coverage,
      compare: asked,
      watch: unit.source.files.filter((file) => /\.[cm]?[jt]s$/.test(file)).map((file) => watchedFile(root, file)),
      ...(probes === undefined ? {} : { probes }),
    },
    calls,
    timeoutMs: request.timeoutMs,
    memoryMb: request.memoryMb,
  };
  const session = await runSession(options);
  if (session.loadFailure !== null) {
    throw new RunnerError(`cannot load the original: ${session.loadFailure}`);
  }
  // A call that ends its process takes the coverage of the calls before it along; measure without it.
  const fatal = new Set(
    session.results
      .filter(({ observation }) => observation.timeout || observation.crash !== undefined || observation.ended !== undefined)
      .map(({ id }) => id),
  );
  const measured =
    fatal.size > 0 ? await runSession({ ...options, calls: calls.filter((call) => !fatal.has(call.id)) }) : session;
  return { session, measured };
}

/** The messages of the `RangeError`s by which V8 reports its limits. */
const LIMIT_MESSAGES = new Set([
  'Array buffer allocation failed',
  'Invalid string length',
  'Maximum call stack size exceeded',
]);

const isRangeError = (node: ts.Expression): boolean => /(^|\.)RangeError$/.test(node.getText());

/** Whether an expression changes the `name` of something, which may be an error. */
function renames(node: ts.Node): boolean {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const { left } = node;
    return (
      (ts.isPropertyAccessExpression(left) && left.name.text === 'name') ||
      (ts.isElementAccessExpression(left) && /^['"`]name['"`]$/.test(left.argumentExpression.getText()))
    );
  }
  if (ts.isPropertyDeclaration(node)) {
    return nameText(node.name) === 'name';
  }
  return ts.isCallExpression(node) && /^Object\.(assign|definePropert)/.test(node.expression.getText()) && /\bname\b/.test(node.getText());
}

/** Whether the source can raise by itself what looks like a limit of V8 (engine.md 7.5). */
function raisesLimits(sources: Sources): boolean {
  const found = (node: ts.Node): boolean => {
    const made =
      ((ts.isNewExpression(node) || ts.isCallExpression(node)) && isRangeError(node.expression)) ||
      (ts.isExpressionWithTypeArguments(node) && isRangeError(node.expression));
    return made || renames(node) || ts.forEachChild(node, (child) => found(child) || undefined) === true;
  };
  return [...sources.files.values()].some(
    (source) => [...LIMIT_MESSAGES].some((message) => source.text.includes(message)) || found(source),
  );
}

/** The original runs only when reading its source finds no effect (engine.md 7.1). */
/** Reads the sources and follows each target through them; nothing of the original runs. */
function readTargets(root: string, unit: RunRequest['unit']): { sources: Sources; traced: Traced[] } {
  const sources = new Sources(root, unit.source.files);
  if (sources.unloadable.length > 0) {
    throw new RunnerError(`Node cannot load the original as it is: ${sources.unloadable.join('; ')}`);
  }
  const declared = unit.targets.map((target) => {
    const source = sources.files.get(target.file);
    const declaration = source && sources.target(source, target.name);
    const node = declaration && functionOf(declaration);
    if (node === undefined) {
      const listed = source && functionsOf(sources, source).find((entry) => entry.name === target.name);
      const why = listed?.unsupported ? ` (${listed.unsupported})` : '';
      throw new RunnerError(`${target.file} does not export a function named ${target.name}${why}`);
    }
    return { name: target.name, node, declaration: declaration as ts.Node };
  });
  const only = onlyAtLoad(sources, new Set(declared.map(({ node }) => node)));
  const traced = declared.map(({ name, node, declaration }): Traced => {
    const reach = new Reach(sources, name, [node], true, only);
    reach.judge(node, declaration);
    return { name, line: sources.lineOf(node), node, reach };
  });
  return { sources, traced };
}

/** The functions a caller reaches through the exports of the files. */
const exportedFunctions = (sources: Sources): Set<ts.Node> =>
  new Set(
    [...sources.files.values()].flatMap((source) =>
      [...sources.exports(source).values()].flatMap((declaration) => calledThrough(declaration) ?? []),
    ),
  );

/** The functions code other than a target can run, so what they change is changed behind its back. */
function outsiders(sources: Sources, traced: Traced[]): ts.Node[] {
  const targets = new Set<ts.Node>(traced.map(({ node }) => node));
  const only = onlyAtLoad(sources, targets as Set<FunctionNode>);
  const exported = exportedFunctions(sources);
  // What the load or a target alone runs: the load is over, and the run of a target is compared.
  const own = (node: ts.FunctionLikeDeclaration): boolean =>
    !exported.has(node) && (only.has(node as FunctionNode) || traced.some(({ reach }) => reach.functions.has(node)));
  const found: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if (targets.has(node)) {
      return;
    }
    if (ts.isFunctionLike(node) && 'body' in node && !own(node as ts.FunctionLikeDeclaration)) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  sources.files.forEach(visit);
  return found;
}

/**
 * The module values the targets read that other code of the files may change or hands out, and those
 * the port would keep its own copy of (references/engine.md section 10).
 */
export function sharedState(sourceRoot: string, unit: RunRequest['unit']): SharedState {
  return withinTime('JavaScript', () => {
    const { sources, traced } = readTargets(realpathSync(sourceRoot), unit);
    const keys = new Set(traced.flatMap(({ reach }) => [...reach.reads.keys()]));
    const flow = new Flow(sources, keys, outsiders(sources, traced), exportedFunctions(sources));
    // A sure change is said before one that only may be.
    const changes = [...flow.changes.values()].toSorted(
      (a, b) => Number(a.how !== undefined) - Number(b.how !== undefined) || byPlace(a, b),
    );
    // Said before a place that only hands the value out.
    const leaves: (Found & { may?: true })[] = [
      ...[...flow.passes.values()].toSorted(byPlace).map((found) => ({ ...found, may: true as const })),
      ...[...flow.leaves.values()].toSorted(byPlace),
    ];
    const changed = new Map<string, SharedState['changes'][number]>();
    const left = new Map<string, SharedState['leaves'][number]>();
    const kept: SharedState['kept'] = [];
    for (const { name: target, reach } of traced) {
      const named = (declaration: ts.Node): string => {
        const written = (declaration as ts.VariableDeclaration).name;
        const label = reach.reads.get(declaration) as string;
        return written !== undefined && ts.isIdentifier(written) ? written.text : label.slice(label.lastIndexOf('.') + 1);
      };
      for (const { declaration, file, line, how } of changes) {
        if (reach.reads.has(declaration)) {
          const name = named(declaration);
          const key = `${target} ${name}`;
          if (!changed.has(key)) {
            changed.set(key, { target, name, file, line, ...(how && { how }) });
          }
        }
      }
      for (const { declaration, file, line, how, may } of leaves) {
        if (reach.reads.has(declaration)) {
          const name = named(declaration);
          const key = `${target} ${name}`;
          if (!changed.has(key) && !left.has(key)) {
            left.set(key, { target, name, file, line, how: how as string, ...(may && { may }) });
          }
        }
      }
      for (const [declaration] of reach.reads) {
        if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) {
          continue;
        }
        // Nobody can give a `const` primitive or a frozen object another value.
        const constant = (declaration.parent.flags & ts.NodeFlags.Const) !== 0;
        const value = declaredValue(sources, declaration);
        const fixed = value.depth === 0 || (declaration.initializer !== undefined && isFrozen(declaration.initializer));
        if (functionOf(declaration) === undefined && !(constant && fixed)) {
          kept.push({ target, name: declaration.name.text, file: sources.fileOf(declaration) });
        }
      }
    }
    return { changes: [...changed.values()], leaves: [...left.values()], kept };
  });
}

const byPlace = (a: { file: string; line: number }, b: { file: string; line: number }): number =>
  a.file.localeCompare(b.file) || a.line - b.line;

async function run(request: RunRequest): Promise<RunResult> {
  const { unit, coverage } = request;
  const missing = missingTypes(unit);
  if (missing.length > 0) {
    throw new RunnerError(`types are missing: ${missing.join(', ')}`);
  }
  const root = realpathSync(request.sourceRoot);
  const { sources, traced } = withinTime('JavaScript', () => readTargets(root, unit));
  const unique = (effects: Effect[]): Effect[] => [...new Map(effects.map((effect) => [sameKey(effect), effect])).values()];
  const found = [
    ...traced.flatMap(({ name, reach }) => [...reach.effects, ...Reach.onLoad(sources, name)]),
    ...withinTime('JavaScript', () => importEffects(sources, traced)),
  ];
  if (found.length > 0) {
    return { results: [], effects: unique(found), gaps: [], executed: false };
  }
  // Also what was put off: the worker looks through a value only right after the load.
  const asked = traced.flatMap(({ reach }) => [
    ...new Map([
      ...reach.deferred.flatMap(({ compare }) => (compare ? [[comparisonKey(compare), compare] as const] : [])),
      ...[...reach.compare.values()].map((compare) => [comparisonKey(compare), compare] as const),
    ]).values(),
  ]);
  const { session, measured } = coverage
    ? await withProbes(root, unit.source.files, (copy, probes) => record(request, copy, asked, probes))
    : await record(request, root, asked, undefined);
  if (!raisesLimits(sources)) {
    for (const { observation } of session.results) {
      const { error } = observation;
      if (error?.kind === 'RangeError' && LIMIT_MESSAGES.has(error.message)) {
        observation.limit = true;
      }
    }
  }
  const lines = new Map(traced.map(({ name, line }) => [name, line]));
  // A call that ended its process is in no measure.
  const unmeasured = measured !== session || measured.executions.length === 0;
  const { revived, quiet } = settle(sources, traced, unmeasured ? null : measured.executions);
  const seen = [...session.effects, ...measured.effects].filter((effect) => !answers(quiet, effect));
  return {
    results: session.results,
    effects: unique([
      ...[...seen, ...revived, ...uncompared(asked, measured.comparisons, request.calls.length)].map((effect) => ({ ...effect, line: lines.get(effect.target) ?? effect.line })),
      ...unread(sources, traced, measured.executions),
    ]),
    gaps: coverage ? gapsOf(sources, traced, measured.gaps, measured.executions) : [],
    executed: true,
    compared: comparedNames(asked.filter((entry) => !quiet.some((found) => comparisonKey(found) === comparisonKey(entry)))),
    measured: {
      functions: traced.reduce((sum, { reach }) => sum + reach.functions.size, 0),
      files: coverage ? new Set(measured.executions.flatMap((execution) => execution.scripts)).size : 0,
      watching: session.watched !== null,
      watched: session.watched ?? [],
    },
  };
}

/**
 * The places where code reached from any export of the files changes, or cannot be shown not to
 * change, module state. An export built by a call keeps state the source does not show.
 */
export function moduleStateChanges(root: string, files: string[]): { file: string; line: number; detail: string }[] {
  const sources = new Sources(root, files);
  const found = new Map<string, { file: string; line: number; detail: string }>();
  const add = (file: string, line: number, detail: string): void => {
    found.set(`${file}:${line}:${detail}`, { file, line, detail });
  };
  for (const source of sources.files.values()) {
    for (const [name, declaration] of sources.exports(source)) {
      const called = calledThrough(declaration);
      const value = ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
      if (called === undefined && value !== undefined && (ts.isCallExpression(value) || ts.isNewExpression(value))) {
        add(sources.fileOf(value), sources.lineOf(value), `${name} is built by a call, so its state is unknown`);
        continue;
      }
      for (const effect of new Reach(sources, name, called ?? []).effects) {
        if (effect.kind === 'module-state') {
          add(effect.file, effect.line, effect.detail);
        }
      }
    }
  }
  return [...found.values()];
}

export const recorder: Recorder = { analyze, run };
