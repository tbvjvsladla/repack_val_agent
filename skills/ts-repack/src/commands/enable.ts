// `enable <unit-dir> --file <rel> [--target <name>]...` (references/engine.md section 10).
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { planJavaScript, syntaxProblems } from '../connect/javascript.ts';
import { connectModule, pythonBody, pythonProblems } from '../connect/python.ts';
import { readOriginal, replaceOriginal, type Original } from '../connect/replace.ts';
import { appendMarker, stripMarker } from '../marker.ts';
import type { Target, Unit } from '../schema.ts';
import { changedSources, loadUnit, matchesGated, PreconditionError, requireDependencies, requireModulePackage, sourceRootOf, writeAtomic } from '../unit.ts';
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

/** The file with the block, which `disable` can take out again byte for byte. */
function withBlock(original: Original, comment: '#' | '//', unit: string, body: string): Buffer {
  const bytes = Buffer.from(appendMarker(original.bytes, comment, unit, body));
  if (!original.bytes.equals(stripMarker(bytes))) {
    throw new PreconditionError(`${original.path}: the block could not be taken out again`);
  }
  return bytes;
}

function enable(dir: string, file: string, names: string[]): Target[] {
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
  if (!original.bytes.equals(stripMarker(original.bytes)) || /^(?:#|\/\/) >>> ts-repack /m.test(original.bytes.toString('latin1'))) {
    throw new PreconditionError(`${file} already has a ts-repack block; disable it first`);
  }

  let bytes: Buffer;
  if (unit.language === 'python') {
    bytes = withBlock(original, '#', unit.unit, pythonBody(dir, targets));
    if (original.bytes.includes('_ts_repack')) {
      refuse(['the file already uses a name that starts with _ts_repack']);
    }
    refuse(pythonProblems(realpathSync(root), unit.source.files, file, targets, bytes.toString('latin1')));
    writeAtomic(join(dir, 'connect.py'), connectModule(dir, unit));
  } else {
    const names = targets.map((target) => target.name);
    const port = realpathSync(join(dir, 'src', 'port.ts'));
    const plan = planJavaScript(root, unit.source.files, file, names, original.path, port);
    if (!('body' in plan)) {
      refuse(plan.problems);
      throw new Error('a plan without a body names its problems');
    }
    bytes = withBlock(original, '//', unit.unit, plan.body);
    refuse(syntaxProblems(original.path, bytes.toString('utf8')));
  }
  // The copy `disable` compares with comes first: an original with a block always has one.
  writeAtomic(join(dir, 'connected', file), bytes);
  replaceOriginal(original, bytes);
  return targets;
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
    const targets = enable(dir, values.file, values.target ?? []);
    process.stdout.write(`connected ${targets.map((target) => target.name).join(', ')} in ${values.file}\n`);
    return 0;
  });
}
