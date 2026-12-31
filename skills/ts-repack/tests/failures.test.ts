// Every command against every cause of failure: the exit code and the files that are left
// (references/engine.md sections 1.3, 9 and 12).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const cli = (args: string[]) => spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', timeout: 120_000 });

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const INT = { kind: 'int', min: 0, max: 100000 };
const UNIT = {
  schema: 1,
  unit: 'unit',
  language: 'javascript',
  source: { root: '../source', files: ['m.js'] },
  targets: [{ name: 'f', file: 'm.js', params: [{ name: 'n', type: INT }], returns: { kind: 'int' } }],
  decisions: [],
};
const PORT = 'export function f(n: number): number {\n  return n + 1;\n}\n';

// A unit that was recorded and passed, which each row copies and breaks.
const base = mkdtempSync(join(tmpdir(), 'ts-repack-failures-'));
after(() => rmSync(base, { recursive: true, force: true }));
write(join(base, 'passed', 'source', 'm.js'), 'export function f(n) {\n  return n + 1;\n}\n');
write(join(base, 'passed', 'source', 'package.json'), '{"type":"module"}\n');
write(join(base, 'passed', 'unit', 'unit.json'), JSON.stringify(UNIT));
write(join(base, 'passed', 'unit', 'package.json'), '{"private":true,"type":"module"}\n');
write(join(base, 'passed', 'unit', 'src', 'port.ts'), PORT);
assert.equal(cli(['record', join(base, 'passed', 'unit'), '--seed', '1']).status, 0);
assert.equal(cli(['gate', join(base, 'passed', 'unit'), '--seed', '1']).status, 0);

/** What a command may leave: the verdict, the record and the passed copy. */
const FILES = ['gate.json', 'cases.jsonl', 'recorded/source/m.js', 'gated/src/port.ts'] as const;
/** `-` gone, `=` the bytes of the passed unit, `+` there with other bytes. */
type Left = [string, string, string, string];

interface Row {
  cause: string;
  command: string[];
  /** Changes the copy of the passed unit. */
  breaks?: (unit: string, source: string) => void;
  exit: number;
  left: Left;
  says?: RegExp;
}

const unitWith = (change: object) => (unit: string) => write(join(unit, 'unit.json'), JSON.stringify({ ...UNIT, ...change }));
const source = (text: string) => (_unit: string, folder: string) => write(join(folder, 'm.js'), text);
const port = (text: string) => (unit: string) => write(join(unit, 'src', 'port.ts'), text);
const remove = (path: string) => (unit: string) => rmSync(join(unit, path), { recursive: true });

const KEPT: Left = ['=', '=', '=', '='];
/** The verdict is gone, the record and the passed copy stay. */
const UNJUDGED: Left = ['-', '=', '=', '='];
const FAILED: Left = ['+', '=', '=', '='];

const CRASHES = 'export function f(n) {\n  if (n > 0) {\n    process.kill(process.pid, 9);\n  }\n  return n + 1;\n}\n';
const BROKEN = 'export function f(n) {\n  return n +\n';

const ROWS: Row[] = [
  { cause: 'a misspelled option', command: ['gate', '{unit}', '--sed', '1'], exit: 2, left: UNJUDGED },
  { cause: 'a seed that is no number', command: ['gate', '{unit}', '--seed', 'x'], exit: 2, left: UNJUDGED },
  { cause: 'no package.json', command: ['gate', '{unit}'], breaks: remove('package.json'), exit: 2, left: UNJUDGED, says: /package\.json/ },
  { cause: 'no src folder', command: ['gate', '{unit}'], breaks: remove('src'), exit: 2, left: UNJUDGED, says: /src does not exist/ },
  { cause: 'no record', command: ['gate', '{unit}'], breaks: (unit) => ['cases.jsonl', 'recorded'].forEach((path) => rmSync(join(unit, path), { recursive: true })), exit: 2, left: ['-', '-', '-', '='] },
  { cause: 'a null type', command: ['gate', '{unit}'], breaks: unitWith({ targets: [{ ...UNIT.targets[0], returns: null }] }), exit: 2, left: UNJUDGED, says: /returns/ },
  { cause: 'a decision for no target', command: ['gate', '{unit}'], breaks: unitWith({ decisions: [{ kind: 'float-tolerance', target: 'g', relative: 1, reason: 'r' }] }), exit: 2, left: UNJUDGED, says: /name of a target/ },
  { cause: 'min above max', command: ['record', '{unit}'], breaks: unitWith({ targets: [{ ...UNIT.targets[0], params: [{ name: 'n', type: { kind: 'int', min: 2, max: 1 } }] }] }), exit: 2, left: KEPT, says: /at most max/ },
  { cause: 'a source file that is a folder', command: ['record', '{unit}'], breaks: (_unit, folder) => { rmSync(join(folder, 'm.js')); mkdirSync(join(folder, 'm.js')); }, exit: 2, left: UNJUDGED },
  // `record` removes the verdict once it has read the unit; the old record stays whole.
  { cause: 'the original does not load', command: ['record', '{unit}'], breaks: source(BROKEN), exit: 2, left: UNJUDGED },
  { cause: 'the original does not load', command: ['gate', '{unit}'], breaks: source(BROKEN), exit: 1, left: FAILED },
  { cause: 'the original kills its process', command: ['gate', '{unit}'], breaks: source(CRASHES), exit: 1, left: FAILED },
  { cause: 'no src/port.ts', command: ['gate', '{unit}'], breaks: remove('src/port.ts'), exit: 1, left: FAILED },
  { cause: 'a port that does not parse', command: ['gate', '{unit}'], breaks: port(BROKEN), exit: 1, left: FAILED },
  { cause: 'a wrong port', command: ['gate', '{unit}'], breaks: port(PORT.replace('+ 1', '+ 2')), exit: 1, left: FAILED },
  { cause: 'a port that does not parse', command: ['diff', '{unit}'], breaks: port(BROKEN), exit: 1, left: KEPT },
  { cause: 'no package.json', command: ['diff', '{unit}'], breaks: remove('package.json'), exit: 2, left: KEPT, says: /package\.json/ },
  { cause: 'no cases', command: ['diff', '{unit}'], breaks: remove('cases.jsonl'), exit: 2, left: ['=', '-', '=', '='] },
  { cause: 'a changed source', command: ['drift', '{unit}'], breaks: source('export function f(n) {\n  return n;\n}\n'), exit: 1, left: KEPT },
  { cause: 'a unit that is not there', command: ['drift', '{unit}/none'], exit: 2, left: KEPT },
  { cause: 'a file for the source folder', command: ['analyze', '{source}/m.js'], exit: 2, left: KEPT },
  { cause: 'a file for the output folder', command: ['bridge', '{source}', '--out', '{source}/m.js', '--unit', 'u', '--file', 'm.js'], exit: 2, left: KEPT },
  { cause: 'a unit that exists', command: ['bridge', '{source}', '--out', '{root}', '--unit', 'unit', '--file', 'm.js'], exit: 2, left: KEPT },
];

for (const [index, row] of ROWS.entries()) {
  test(`${row.command[0]}: ${row.cause}`, () => {
    const root = join(base, `row-${index}`);
    cpSync(join(base, 'passed'), root, { recursive: true });
    const unit = join(root, 'unit');
    const folder = join(root, 'source');
    row.breaks?.(unit, folder);
    const args = row.command.map((arg) => arg.replace('{unit}', unit).replace('{source}', folder).replace('{root}', root));
    const result = cli(args);
    assert.equal(result.status, row.exit, `${result.stdout}${result.stderr}`);
    if (row.says !== undefined) {
      assert.match(result.stderr, row.says);
    }
    const left = FILES.map((path) => {
      if (!existsSync(join(unit, path))) {
        return '-';
      }
      return readFileSync(join(unit, path)).equals(readFileSync(join(base, 'passed', 'unit', path))) ? '=' : '+';
    });
    assert.deepEqual(left, row.left);
  });
}
