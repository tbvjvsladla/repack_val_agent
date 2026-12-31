// `enable <unit-dir> --file <rel> [--target <name>]...` (references/engine.md section 10).
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { connectModule, planJavaScript, syntaxProblems } from '../connect/javascript.ts';
import { analyzePython, connectModule as pythonConnectModule, pythonBlocks, pythonSyntaxProblems } from '../connect/python.ts';
import { readOriginal, replaceOriginal, type Original } from '../connect/replace.ts';
import { appendMarker, hasMarker, lineOffset, stripMarker } from '../marker.ts';
import { analyzeOriginal, changedState, leftState, sharedStateOf, undeclaredDefaults, unkeptProperties } from '../original.ts';
import type { Target, ThrownClass, Unit } from '../schema.ts';
import { changedSources, loadCases, loadUnit, matchesGated, PreconditionError, requireDependencies, requireModulePackage, sourceRootOf, writeAtomic } from '../unit.ts';
import { command, onlyArgument } from './shared.ts';

const USAGE = 'enable <unit-dir> --file <rel> [--target <name>]...';

function requirePassedGate(dir: string, unit: Unit): void {
  const path = join(dir, 'gate.json');
  if (!existsSync(path)) {
    throw new PreconditionError(`no gate.json in ${dir}; run gate first`);
  }
  let report: { passed?: unknown; kind?: unknown; name?: unknown };
  try {
    report = JSON.parse(readFileSync(path, 'utf8')) as typeof report;
  } catch (error: unknown) {
    throw new PreconditionError(`${path}: not JSON`, { cause: error });
  }
  if (report?.passed !== true || report.kind !== 'unit' || report.name !== unit.unit) {
    throw new PreconditionError(`${path}: the unit did not pass its gate`);
  }
  if (!matchesGated(dir)) {
    throw new PreconditionError('the unit is not what the gate passed (gated/ differs); run gate again');
  }
  const changed = changedSources(dir, unit);
  if (changed.length > 0) {
    throw new PreconditionError(`the original changed since record: ${changed.join(', ')}`);
  }
}

function chosenTargets(unit: Unit, file: string, names: string[]): Target[] {
  const inFile = unit.targets.filter((target) => target.file === file);
  const unknown = names.filter((name) => !inFile.some((target) => target.name === name));
  if (unknown.length > 0) {
    throw new PreconditionError(`not a target of ${file}: ${unknown.join(', ')}`);
  }
  const chosen = names.length === 0 ? inFile : inFile.filter((target) => names.includes(target.name));
  if (chosen.length === 0) {
    throw new PreconditionError(`${file} has no target`);
  }
  return chosen;
}

const refuse = (problems: string[]): void => {
  if (problems.length > 0) {
    throw new PreconditionError(`cannot connect:\n${problems.join('\n')}`);
  }
};

/** The file with the blocks, which `disable` can take out again byte for byte. */
function withBlocks(original: Original, comment: '#' | '//', unit: string, blocks: { line: number; body: string }[]): Buffer {
  let bytes = original.bytes;
  // From the last block to the first, so that the earlier positions stay valid.
  for (const { line, body } of blocks.toSorted((a, b) => b.line - a.line)) {
    bytes = appendMarker(bytes, comment, unit, body, lineOffset(original.bytes, line));
  }
  if (!original.bytes.equals(stripMarker(bytes))) {
    throw new PreconditionError(`${original.path}: the blocks could not be taken out again`);
  }
  return bytes;
}

/**
 * The classes of the errors `record` saw, by file with targets and by the name the errors carry.
 *
 * @throws PreconditionError for a record that does not say them.
 */
function recordedClasses(dir: string, unit: Unit): Record<string, Record<string, ThrownClass[]>> {
  const files = new Map(unit.targets.map((target) => [target.name, target.file]));
  const found = new Map([...files.values()].map((file) => [file, new Map<string, Map<string, ThrownClass>>()]));
  for (const { target, expect } of loadCases(dir)) {
    const { kind, class: thrown, own } = expect.error ?? {};
    if (typeof kind !== 'string') {
      continue;
    }
    if (thrown === undefined || (unit.language === 'python' ? thrown.lost : own) === undefined) {
      throw new PreconditionError(
        'cases.jsonl does not say the classes and properties of the errors, as a record of an earlier engine; run record and gate again',
      );
    }
    const kinds = found.get(files.get(target) as string);
    const classes = kinds?.get(kind) ?? new Map<string, ThrownClass>();
    kinds?.set(kind, classes.set(JSON.stringify(thrown), thrown));
  }
  return Object.fromEntries(
    [...found].map(([file, kinds]) => [
      file,
      Object.fromEntries([...kinds].map(([kind, classes]) => [kind, [...classes.values()]])),
    ]),
  );
}

/** The lines `coverage` leaves out, by file: what they throw is read from the source alone. */
function excludedLines(unit: Unit): Record<string, number[]> {
  const lines: Record<string, number[]> = {};
  for (const decision of unit.decisions) {
    if (decision.kind === 'coverage-exclude') {
      (lines[decision.file] ??= []).push(...decision.lines);
    }
  }
  return lines;
}

async function enable(dir: string, file: string, names: string[]): Promise<{ targets: Target[]; kept: string[]; left: string[] }> {
  const unit = loadUnit(dir);
  if (unit.language === 'go') {
    throw new PreconditionError('only JavaScript and Python originals can be connected');
  }
  requireModulePackage(dir);
  requireDependencies(dir, unit);
  requirePassedGate(dir, unit);
  if (!unit.source.files.includes(file)) {
    throw new PreconditionError(`${file} is not among source.files of the unit`);
  }
  const extensions = unit.language === 'python' ? /\.py$/ : /\.[cm]?js$/;
  const targets = chosenTargets(unit, file, names);
  const root = sourceRootOf(dir, unit);
  const original = readOriginal(join(root, file));
  if (!extensions.test(original.path)) {
    throw new PreconditionError(`${original.path}: not a ${unit.language} file that can be connected`);
  }
  if (hasMarker(original.bytes)) {
    throw new PreconditionError(`${file} already has a ts-repack block; disable it first`);
  }

  const analyzed = await analyzeOriginal(dir, unit);
  refuse(targets.flatMap((target) => undeclaredDefaults(analyzed, target)));

  const chosen = targets.map((target) => target.name);
  const kinds = recordedClasses(dir, unit);
  const expected = loadCases(dir);
  refuse(chosen.flatMap((name) => unkeptProperties(name, expected.filter((entry) => entry.target === name).map((entry) => entry.expect))));
  const state = await sharedStateOf(dir, unit);
  // Said with what else keeps the file from being connected, which may name the same place better.
  const shared = changedState(unit, state).filter(({ target }) => chosen.includes(target)).map(({ line }) => line);
  const excluded = excludedLines(unit);
  let bytes: Buffer;
  if (unit.language === 'python') {
    if (original.bytes.includes('_ts_repack')) {
      refuse(['the file already uses a name that starts with _ts_repack']);
    }
    const found = analyzePython(realpathSync(root), unit, file, chosen, kinds, excluded);
    refuse([...found.problems, ...shared]);
    bytes = withBlocks(original, '#', unit.unit, pythonBlocks(dir, found.lines));
    refuse(pythonSyntaxProblems(file, bytes.toString('latin1')));
    writeAtomic(join(dir, 'connect.py'), pythonConnectModule(dir, unit, found.exceptions));
  } else {
    const plan = planJavaScript({
      root,
      files: unit.source.files,
      file,
      targets: chosen,
      kinds: kinds[file] ?? {},
      excluded,
      path: original.path,
      port: realpathSync(join(dir, 'src', 'port.ts')),
      connect: join(realpathSync(dir), 'connect.ts'),
    });
    if (!('blocks' in plan)) {
      refuse([...plan.problems, ...shared]);
      throw new Error('a plan without blocks names its problems');
    }
    refuse(shared);
    bytes = withBlocks(original, '//', unit.unit, plan.blocks);
    refuse(syntaxProblems(original.path, bytes.toString('utf8')));
    writeAtomic(join(dir, 'connect.ts'), connectModule());
  }
  // The copy `disable` compares with comes first: an original with a block always has one.
  writeAtomic(join(dir, 'connected', file), bytes);
  replaceOriginal(original, bytes);
  const kept = state.kept.filter(({ target }) => chosen.includes(target)).map(({ name, file: of }) => `${name} (${of})`);
  const left = leftState(state).filter(({ target }) => chosen.includes(target)).map(({ line }) => line);
  return { targets, kept: [...new Set(kept)], left };
}

export async function run(argv: string[]): Promise<number> {
  return command(async () => {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { file: { type: 'string' }, target: { type: 'string', multiple: true } },
    });
    const dir = onlyArgument(positionals, USAGE);
    if (values.file === undefined) {
      throw new PreconditionError(`usage: ts-repack ${USAGE}`);
    }
    const { targets, kept, left } = await enable(dir, values.file, values.target ?? []);
    process.stdout.write(`connected ${targets.map((target) => target.name).join(', ')} in ${values.file}\n`);
    for (const line of left) {
      process.stdout.write(`${line}\n`);
    }
    if (kept.length > 0) {
      process.stdout.write(`the port keeps its own ${kept.join(', ')}: a change that other code makes does not reach it\n`);
    }
    return 0;
  });
}
