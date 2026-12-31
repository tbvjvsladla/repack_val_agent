// The files of a unit folder (references/engine.md sections 1, 3 and 7.5): reading them strictly,
// writing them atomically, and the copies of the original and of a passed unit.
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import { renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { stripMarker } from './marker.ts';
import { parseCase, parseUnit, SchemaError, type AppDecision, type Case, type Encoded, type TypeDecl, type Unit } from './schema.ts';

/** The command cannot run as asked; it ends with exit code 2. */
export class PreconditionError extends Error {
  override name = 'PreconditionError';
}

/** What `record` threw away for one target (engine.md 7.5). */
export interface Discard {
  name: string;
  generated: number;
  discarded: number;
  /** Generated inputs whose result the engine cannot write down; absent when there were none. */
  unrepresentable?: number;
  example: Encoded[] | null;
}

const INTEGER_NAME = /^(?:0|[1-9]\d*)$/;

function parseJson(text: string, where: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error: unknown) {
    throw new SchemaError(`${where}: not JSON`, { cause: error });
  }
}

/** Writes through a temporary file in the same folder, so that a reader never sees half a file. */
export function writeAtomic(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, data);
  renameSync(temporary, path);
}

/**
 * JavaScript objects move integer-like keys to the front, so a Python or Go original would see
 * another order than the port does. Such declarations are refused for those languages.
 */
function checkKeyOrder(decl: TypeDecl, path: string): void {
  switch (decl.kind) {
    case 'object':
      throw new SchemaError(`${path}: "object" is only for JavaScript originals; declare "dict" (or "record")`);
    case 'record':
      for (const [index, field] of decl.fields.entries()) {
        const where = `${path}.fields[${index}]`;
        if (INTEGER_NAME.test(field.name)) {
          throw new SchemaError(`${where}: the integer-like name "${field.name}" loses its place; declare "dict"`);
        }
        checkKeyOrder(field.type, `${where}.type`);
      }
      break;
    case 'list':
    case 'set':
      checkKeyOrder(decl.items, `${path}.items`);
      break;
    case 'tuple':
      decl.items.forEach((item, index) => checkKeyOrder(item, `${path}.items[${index}]`));
      break;
    case 'dict':
      checkKeyOrder(decl.keys, `${path}.keys`);
      checkKeyOrder(decl.values, `${path}.values`);
      break;
    case 'union':
      decl.anyOf.forEach((arm, index) => checkKeyOrder(arm, `${path}.anyOf[${index}]`));
      break;
    default:
      break;
  }
}

/** Refuses a source file path that could lead out of the source root or out of `recorded/source/`. */
export function checkSourcePaths(files: string[]): void {
  for (const file of files) {
    if (isAbsolute(file) || normalize(file) !== file || file === '..' || file.startsWith(`..${sep}`)) {
      throw new SchemaError(`unit.source.files: "${file}" is not a plain path under source.root`);
    }
  }
}

/** Reads `<dir>/unit.json`. */
export function loadUnit(dir: string): Unit {
  const path = join(dir, 'unit.json');
  if (!existsSync(path)) {
    throw new PreconditionError(`no unit.json in ${dir}`);
  }
  const unit = parseUnit(parseJson(readFileSync(path, 'utf8'), path));
  const folder = basename(resolve(dir));
  if (unit.unit !== folder) {
    throw new SchemaError(`unit.unit: "${unit.unit}" is not the folder name "${folder}"`);
  }
  checkSourcePaths(unit.source.files);
  // A unit without targets would pass every check without comparing anything.
  if (unit.targets.length === 0) {
    throw new SchemaError('unit.targets: at least one target is needed');
  }
  if (unit.language !== 'javascript') {
    unit.targets.forEach((target, index) => {
      target.params.forEach((param, position) => {
        if (param.type !== null) {
          checkKeyOrder(param.type, `targets[${index}].params[${position}].type`);
        }
      });
      if (target.returns !== null) {
        checkKeyOrder(target.returns, `targets[${index}].returns`);
      }
    });
  }
  return unit;
}

/** The port runs as ES modules only when the unit's own `package.json` says so (engine.md 1.4). */
export function requireModulePackage(dir: string): void {
  const path = join(dir, 'package.json');
  if (!existsSync(path)) {
    throw new PreconditionError(`no package.json in ${dir}; it has to hold {"private":true,"type":"module"}`);
  }
  const manifest = parseJson(readFileSync(path, 'utf8'), path);
  if (typeof manifest !== 'object' || manifest === null || !('type' in manifest) || manifest.type !== 'module') {
    throw new PreconditionError(`${path}: "type" has to be "module"`);
  }
}

/**
 * A port is judged with the packages `gate.json` names, so what is installed has to be exactly
 * what the `dependency` decisions say (engine.md 3.2).
 */
export function requireDependencies(dir: string, unit: { decisions: (Unit['decisions'][number] | AppDecision)[] }): void {
  for (const decision of unit.decisions) {
    if (decision.kind !== 'dependency') {
      continue;
    }
    const { name, version } = decision;
    const path = join(dir, 'node_modules', name, 'package.json');
    if (!existsSync(path)) {
      throw new PreconditionError(`the dependency ${name} ${version} is not installed: no ${path}`);
    }
    const installed = (parseJson(readFileSync(path, 'utf8'), path) as { version?: unknown } | null)?.version;
    if (installed !== version) {
      throw new PreconditionError(`the dependency ${name} is installed as ${String(installed)}, not as ${version}`);
    }
  }
}

/** Refuses arguments whose number or omissions do not fit the target's parameters. */
export function checkArguments(unit: Unit, targetName: string, args: Encoded[], where: string): void {
  const target = unit.targets.find((entry) => entry.name === targetName);
  if (target === undefined) {
    throw new SchemaError(`${where}: "${targetName}" is not a target of the unit`);
  }
  if (args.length !== target.params.length) {
    throw new SchemaError(`${where}: ${args.length} arguments for ${target.params.length} parameters`);
  }
  for (const [index, value] of args.entries()) {
    const omitted = typeof value === 'object' && value !== null && '$omitted' in value;
    if (omitted && target.params[index]?.optional !== true) {
      throw new SchemaError(`${where}: argument ${index} is omitted but the parameter is not optional`);
    }
  }
}

/** The lines of a JSONL text, each parsed, with its place for messages. */
export function jsonLines(path: string): { value: unknown; where: string }[] {
  const lines = readFileSync(path, 'utf8').split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  }
  return lines.map((line, index) => {
    const where = `${path}:${index + 1}`;
    return { value: parseJson(line, where), where };
  });
}

/** Reads `<dir>/cases.jsonl` against the targets of the unit. */
export function loadCases(dir: string): Case[] {
  const path = join(dir, 'cases.jsonl');
  if (!existsSync(path)) {
    throw new PreconditionError(`no cases.jsonl in ${dir}; run record first`);
  }
  const unit = loadUnit(dir);
  const ids = new Set<string>();
  return jsonLines(path).map(({ value, where }) => {
    const found = parseCase(value);
    checkArguments(unit, found.target, found.args, where);
    if (ids.has(found.id)) {
      throw new SchemaError(`${where}: the id ${found.id} appears twice`);
    }
    ids.add(found.id);
    return found;
  });
}

export function saveCases(dir: string, cases: Case[]): void {
  writeAtomic(join(dir, 'cases.jsonl'), cases.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
}

/** Why the last `record` left no case, so that `diff` can say it. */
export function saveNotRun(dir: string, reasons: string[]): void {
  writeAtomic(join(dir, 'recorded', 'not-run.json'), `${JSON.stringify({ schema: 1, reasons })}\n`);
}

/** The reasons `record` gave when it did not run the original, or `null`. */
export function loadNotRun(dir: string): string[] | null {
  const path = join(dir, 'recorded', 'not-run.json');
  if (!existsSync(path)) {
    return null;
  }
  const { reasons } = JSON.parse(readFileSync(path, 'utf8')) as { reasons?: unknown };
  return Array.isArray(reasons) ? reasons.map(String) : null;
}

export function saveDiscards(dir: string, targets: Discard[]): void {
  writeAtomic(join(dir, 'recorded', 'discards.json'), `${JSON.stringify({ schema: 1, targets })}\n`);
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isDiscard(value: unknown): value is Discard {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { name, generated, discarded, example, unrepresentable = 0, ...rest } = value as Record<string, unknown>;
  return (
    typeof name === 'string' &&
    isCount(generated) &&
    isCount(discarded) &&
    isCount(unrepresentable) &&
    discarded <= generated &&
    (example === null || Array.isArray(example)) &&
    Object.keys(rest).length === 0
  );
}

/** Reads `recorded/discards.json`; `null` when it is missing or does not list every target. */
export function loadDiscards(dir: string, unit: Unit): Discard[] | null {
  const path = join(dir, 'recorded', 'discards.json');
  if (!existsSync(path)) {
    return null;
  }
  let content: unknown;
  try {
    content = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return null;
    }
    throw error;
  }
  const { schema, targets } = (content ?? {}) as { schema?: unknown; targets?: unknown };
  if (schema !== 1 || !Array.isArray(targets) || !targets.every(isDiscard)) {
    return null;
  }
  return unit.targets.every(({ name }) => targets.some((entry) => entry.name === name)) ? targets : null;
}

export function sourceRootOf(dir: string, unit: Pick<Unit, 'source'>): string {
  return resolve(dir, unit.source.root);
}

/** The bytes of an original file without its marker block, or `null` when the file is gone. */
function originalBytes(path: string): Uint8Array | null {
  return existsSync(path) ? stripMarker(readFileSync(path)) : null;
}

/** Writes the current original files to `recorded/source/` of `into`. */
export function snapshotSource(dir: string, unit: Pick<Unit, 'source'>, into: string): void {
  const root = sourceRootOf(dir, unit);
  const contents = unit.source.files.map((file) => {
    const bytes = originalBytes(join(root, file));
    if (bytes === null) {
      throw new PreconditionError(`the source file ${join(root, file)} does not exist`);
    }
    return { file, bytes };
  });
  const recorded = join(into, 'recorded', 'source');
  for (const { file, bytes } of contents) {
    writeAtomic(join(recorded, file), bytes);
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** What a `record` or `gate` of this unit writes beside an output before it puts it in place. */
const LEFTOVER = /^(?:\.record\.tmp-(\d+)-.*|(?:gated|gate\.json|cases\.jsonl)\.tmp-(\d+)|(recorded|cases\.jsonl|gated)\.old-(\d+))$/;

/**
 * Removes what commands that were killed left in the unit folder. An `.old-` copy stays while nothing
 * has taken its place: it may be the only one.
 */
export function removeLeftovers(dir: string): void {
  if (!existsSync(dir)) {
    return;
  }
  for (const name of readdirSync(dir)) {
    const [found, staging, temporary, replaced, old] = LEFTOVER.exec(name) ?? [];
    const pid = staging ?? temporary ?? old;
    const onlyCopy = replaced !== undefined && !existsSync(join(dir, replaced));
    if (found !== undefined && !isRunning(Number(pid)) && !onlyCopy) {
      rmSync(join(dir, name), { recursive: true, force: true });
    }
  }
}

/** Puts the folder or file at `from` in the place of `to`; a missing `from` leaves `to` absent. */
function replace(from: string, to: string): void {
  const old = `${to}.old-${process.pid}`;
  if (existsSync(to)) {
    renameSync(to, old);
  }
  if (existsSync(from)) {
    renameSync(from, to);
  }
  rmSync(old, { recursive: true, force: true });
}

/**
 * Gives `build` an empty folder to write `recorded/` and `cases.jsonl` to, and puts both in the
 * unit only when it has finished. A record that fails leaves the earlier one as it was.
 */
export async function publishRecord<T>(dir: string, build: (into: string) => Promise<T>): Promise<T> {
  removeLeftovers(dir);
  const staging = mkdtempSync(join(dir, `.record.tmp-${process.pid}-`));
  try {
    const result = await build(staging);
    for (const name of ['recorded', 'cases.jsonl']) {
      replace(join(staging, name), join(dir, name));
    }
    return result;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** The source files that are not byte for byte what `record` saw. */
export function changedSources(dir: string, unit: Pick<Unit, 'source'>): string[] {
  const root = sourceRootOf(dir, unit);
  return unit.source.files.filter((file) => {
    const now = originalBytes(join(root, file));
    const recorded = join(dir, 'recorded', 'source', file);
    return now === null || !existsSync(recorded) || !readFileSync(recorded).equals(now);
  });
}

/**
 * Gives `use` a source root without marker blocks (engine.md 7.1): the root itself when no file has
 * one, otherwise a temporary copy of it. Recorders and their harnesses know nothing about markers.
 */
export async function withCleanSource<T>(
  root: string,
  files: string[],
  use: (root: string) => Promise<T>,
  unitDir?: string,
): Promise<T> {
  const real = realpathSync(root);
  const marked = files.flatMap((file) => {
    const path = join(real, file);
    if (!existsSync(path)) {
      return [];
    }
    const bytes = readFileSync(path);
    const clean = stripMarker(bytes);
    return bytes.equals(clean) ? [] : [{ file, clean }];
  });
  if (marked.length === 0) {
    return use(real);
  }
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'ts-repack-source-')));
  try {
    const copy = join(temporary, 'source');
    // The unit folder often lies inside the source root; it is not part of the original.
    const unitFolder = unitDir === undefined ? null : realpathSync(unitDir);
    cpSync(real, copy, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (path) => {
        if (path === real) {
          return true;
        }
        if (basename(path) === '.git' || path === unitFolder) {
          return false;
        }
        // A FIFO, socket or device is no part of the original and cannot be copied.
        const entry = lstatSync(path);
        return entry.isFile() || entry.isDirectory() || entry.isSymbolicLink();
      },
    });
    for (const { file, clean } of marked) {
      const path = join(copy, file);
      // A linked folder could lead back into the original, which is never written to.
      if (!`${realpathSync(dirname(path))}${sep}`.startsWith(`${copy}${sep}`)) {
        throw new PreconditionError(`${file} is reached through a link that leaves the source root`);
      }
      rmSync(path);
      writeFileSync(path, clean);
    }
    return await use(copy);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

const UNIT_FILES = ['unit.json', 'package.json', 'cases.jsonl', 'src'];

/** The bytes of the files `gated/` holds, by their path in the unit or application folder. */
export function unitFiles(dir: string, names: readonly string[] = UNIT_FILES): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const add = (path: string): void => {
    const full = join(dir, path);
    if (!existsSync(full)) {
      return;
    }
    if (statSync(full).isDirectory()) {
      for (const name of readdirSync(full).toSorted()) {
        add(join(path, name));
      }
    } else {
      files.set(path, readFileSync(full));
    }
  };
  names.forEach(add);
  return files;
}

/** Replaces `gated/` with the given files, by default the current ones. */
export function snapshotGated(dir: string, files: Map<string, Buffer> = unitFiles(dir)): void {
  const gated = join(dir, 'gated');
  const staging = `${gated}.tmp-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  for (const [path, bytes] of files) {
    writeAtomic(join(staging, path), bytes);
  }
  replace(staging, gated);
}

export function sameFiles(left: Map<string, Buffer>, right: Map<string, Buffer>): boolean {
  return left.size === right.size && [...left].every(([path, bytes]) => right.get(path)?.equals(bytes) === true);
}

/** Whether the unit is still what the last passing gate saw. */
export function matchesGated(dir: string): boolean {
  const gated = join(dir, 'gated');
  return existsSync(gated) && sameFiles(unitFiles(dir), unitFiles(gated));
}
