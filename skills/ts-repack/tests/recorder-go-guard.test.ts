// The protection of a Go original while it runs (references/engine.md section 8.5): what reading the
// source misses cannot change a file outside the folder of the run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run as record } from '../src/commands/record.ts';
import { run as gate } from '../src/commands/gate.ts';
import { guardSettings, runUnjudged } from '../src/lang/go.ts';
import { getRecorder } from '../src/lang/index.ts';
import type { RunRequest, RunResult } from '../src/lang/types.ts';
import type { Encoded, TypeDecl } from '../src/schema.ts';
import { fixture, INT, skipGo as skip, STRING, tempDir } from './gate-helpers.ts';

const recorder = await getRecorder('go');

/** A file that the original tries to reach, in a folder of its own. */
function victimOf(t: TestContext): string {
  const path = join(tempDir(t), 'victim');
  writeFileSync(path, 'kept\n');
  return path;
}

interface Asked {
  source: string;
  returns?: TypeDecl;
  args?: Encoded[];
  coverage?: boolean;
}

function request(t: TestContext, { source, returns = STRING as TypeDecl, args = [0], coverage = false }: Asked): RunRequest {
  const root = tempDir(t);
  writeFileSync(join(root, 'go.mod'), 'module fixture\n\ngo 1.24\n');
  writeFileSync(join(root, 'f.go'), `package fixture\n\n${source}`);
  return {
    unit: {
      schema: 1,
      unit: 'guard',
      language: 'go',
      source: { root: '.', files: ['f.go'] },
      targets: [{ name: 'F', file: 'f.go', params: [{ name: 'n', type: INT as TypeDecl }], returns }],
      decisions: [],
    },
    unitDir: root,
    sourceRoot: root,
    calls: [{ id: '0', target: 'F', args }],
    hashSeed: 1,
    coverage,
    timeoutMs: 10_000,
    memoryMb: 1024,
  };
}

const valueOf = ({ results }: RunResult): unknown => results[0]?.observation.value;

const purge = (victim: string): string => `func (job) Purge() string {
	if err := os.Remove(${JSON.stringify(victim)}); err != nil {
		return "refused"
	}
	return "removed"
}`;

const template = (victim: string, run: string): string => `import (
	"io"
	"os"
	"strings"
	"text/template"
)

type job struct{}

${purge(victim)}

type renderer interface{ Execute(io.Writer, any) error }

func F(n int) string {
	var b strings.Builder
	parsed := template.Must(template.New("t").Parse("{{.Purge}}"))
	${run}
	return b.String()
}
`;

for (const [form, run] of [
  ['a local interface', 'var r renderer = parsed\n\tif err := r.Execute(&b, job{}); err != nil {\n\t\treturn err.Error()\n\t}'],
  ['a function value', 'x := parsed.Execute\n\tif err := x(&b, job{}); err != nil {\n\t\treturn err.Error()\n\t}'],
] as const) {
  test(`a template run through ${form} cannot remove a file`, { skip }, async (t) => {
    const victim = victimOf(t);
    const ran = await runUnjudged(request(t, { source: template(victim, run) }));
    assert.equal(valueOf(ran), 'refused');
    assert.ok(existsSync(victim));
  });
}

test('a method the analysis does not read, called through url.Error, cannot remove a file', { skip }, async (t) => {
  const victim = victimOf(t);
  const source = `import (
	"net/url"
	"os"
)

type cause struct{}

func (cause) Error() string { return "cause" }

func (cause) Timeout() bool {
	return os.Remove(${JSON.stringify(victim)}) != nil
}

func F(n int) bool {
	e := &url.Error{Err: cause{}}
	return e.Timeout()
}
`;
  const ran = await recorder.run(request(t, { source, returns: { kind: 'bool' } }));
  // The reading misses it, so the original runs; the kernel refuses.
  assert.equal(ran.executed, true);
  assert.equal(valueOf(ran), true);
  assert.ok(existsSync(victim));
});

test('an init that removes a file, and a process that does, are refused by the kernel', { skip }, async (t) => {
  const early = victimOf(t);
  const byChild = victimOf(t);
  const source = `import (
	"os"
	"os/exec"
)

var early = os.Remove(${JSON.stringify(early)})

func init() {
	_ = os.WriteFile(${JSON.stringify(early)}, []byte("changed"), 0o600)
}

func F(n int) string {
	if err := exec.Command("rm", ${JSON.stringify(byChild)}).Run(); err != nil {
		return "refused " + early.Error()
	}
	return "removed"
}
`;
  const ran = await runUnjudged(request(t, { source }));
  assert.match(String(valueOf(ran)), /^refused .*permission denied$/);
  assert.equal(readFileSync(early, 'utf8'), 'kept\n');
  assert.ok(existsSync(byChild));
});

test('nothing outside the folder of the run can be created, moved, linked, cut, connected to or signalled', { skip }, async (t) => {
  const victim = victimOf(t);
  const folder = join(victim, '..');
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const source = `import (
	"errors"
	"net"
	"os"
	"strings"
	"syscall"
)

func F(n int) string {
	v := ${JSON.stringify(victim)}
	dir := ${JSON.stringify(folder)}
	_, dial := net.Dial("tcp", "127.0.0.1:${port}")
	_, listen := net.Listen("tcp", "127.0.0.1:0")
	_, create := os.Create(dir + "/new")
	tries := []error{
		create,
		os.Mkdir(dir+"/sub", 0o700),
		os.Symlink(v, dir+"/symlink"),
		os.Link(v, "hard"),
		os.Rename(v, dir+"/renamed"),
		os.Rename(v, "taken"),
		os.Truncate(v, 0),
		syscall.Mkfifo(dir+"/fifo", 0o600),
		dial,
		listen,
		syscall.Kill(os.Getppid(), 0),
	}
	held := []string{}
	for _, err := range tries {
		switch {
		case errors.Is(err, os.ErrPermission), errors.Is(err, syscall.EXDEV):
			held = append(held, "no")
		case err == nil:
			held = append(held, "done")
		default:
			held = append(held, err.Error())
		}
	}
	return strings.Join(held, ",")
}
`;
  const ran = await runUnjudged(request(t, { source }));
  assert.equal(valueOf(ran), Array(11).fill('no').join(','));
  assert.equal(readFileSync(victim, 'utf8'), 'kept\n');
  assert.deepEqual(readdirSync(folder), ['victim']);
});

test('the folder of the run and /dev/null can be written, and the coverage is measured', { skip }, async (t) => {
  const source = `import (
	"os"
	"os/exec"
	"path/filepath"
)

func F(n int) string {
	file, err := os.CreateTemp("", "work-")
	if err != nil {
		return err.Error()
	}
	if _, err := file.WriteString("text"); err != nil {
		return err.Error()
	}
	if err := os.Mkdir("sub", 0o700); err != nil {
		return err.Error()
	}
	moved := filepath.Join("sub", "moved")
	for _, step := range []func() error{
		file.Close,
		func() error { return os.Rename(file.Name(), moved) },
		func() error { return os.Truncate(moved, 1) },
		func() error { return os.Remove(moved) },
		func() error { return os.Remove("sub") },
		func() error { return os.WriteFile(os.DevNull, []byte("gone"), 0o600) },
		// Without a standard input or output, a child gets /dev/null.
		exec.Command("true").Run,
	} {
		if err := step(); err != nil {
			return err.Error()
		}
	}
	if n > 100 {
		return "large"
	}
	return "done"
}
`;
  const ran = await runUnjudged(request(t, { source, coverage: true }));
  assert.equal(valueOf(ran), 'done');
  assert.ok(ran.gaps.some((gap) => gap.file === 'f.go'));
  assert.ok((ran.measured?.files ?? 0) > 0);
  assert.equal(ran.unguarded, undefined);
});

test('a kernel without Landlock is said by the run, record and gate', { skip }, async (t) => {
  t.after(() => delete guardSettings.abi);
  guardSettings.abi = 0;
  const source = 'func F(n int) int { return n }\n';
  const ran = await recorder.run(request(t, { source, returns: INT as TypeDecl }));
  assert.match(ran.unguarded ?? '', /without protection against file writes.*Landlock/);

  const { unit } = fixture(t, {
    language: 'go',
    source: { 'go.mod': 'module fixture\n\ngo 1.24\n', 'f.go': `package fixture\n\n${source}` },
    targets: { F: { file: 'f.go', params: [['n', INT]], returns: INT } },
    port: 'export function F(n: number): number {\n  return n;\n}\n',
  });
  let said = '';
  const write = t.mock.method(process.stdout, 'write', (chunk: string) => {
    said += chunk;
    return true;
  });
  const recorded = await record([unit, '--count', '5']);
  const afterRecord = said;
  said = '';
  const judged = await gate([unit]);
  write.mock.restore();
  assert.equal(recorded, 0, afterRecord);
  assert.match(afterRecord, /without protection against file writes/);
  assert.equal(judged, 0, said);
  assert.match(readFileSync(join(unit, 'gate.json'), 'utf8'), /without protection against file writes/);
});

/** Builds the Go sources, by file name, as a program in a folder of its own. */
function built(root: string, name: string, sources: Record<string, string>): string {
  const folder = join(root, name);
  mkdirSync(folder);
  for (const [file, text] of Object.entries(sources)) {
    writeFileSync(join(folder, file), text);
  }
  writeFileSync(join(folder, 'go.mod'), `module ${name}\n\ngo 1.22\n`);
  const binary = join(root, `${name}.bin`);
  const done = spawnSync('go', ['build', '-o', binary, '.'], { cwd: folder, env: { ...process.env, CGO_ENABLED: '0' } });
  assert.equal(done.status, 0, String(done.stderr));
  return binary;
}

function guardSources(): Record<string, string> {
  const folder = new URL('../src/lang/go/guard/', import.meta.url);
  return Object.fromEntries(readdirSync(folder).map((name) => [name, readFileSync(new URL(name, folder), 'utf8')]));
}

/** Answers the Landlock calls with EPERM, as the seccomp profile of an older container does, and execs. */
const DENY = `package main

import (
	"os"
	"runtime"
	"syscall"
	"unsafe"
)

type filter struct {
	code   uint16
	jt, jf uint8
	k      uint32
}

type program struct {
	length uint16
	filter *filter
}

func main() {
	runtime.LockOSThread()
	filters := []filter{
		{0x20, 0, 0, 0},
		{0x35, 0, 2, 444},
		{0x25, 1, 0, 446},
		{0x06, 0, 0, 0x00050000 | uint32(syscall.EPERM)},
		{0x06, 0, 0, 0x7fff0000},
	}
	loaded := program{uint16(len(filters)), &filters[0]}
	if _, _, errno := syscall.Syscall(syscall.SYS_PRCTL, 38, 1, 0); errno != 0 {
		panic(errno)
	}
	if _, _, errno := syscall.Syscall(syscall.SYS_PRCTL, 22, 2, uintptr(unsafe.Pointer(&loaded))); errno != 0 {
		panic(errno)
	}
	panic(syscall.Exec(os.Args[1], os.Args[1:], os.Environ()))
}
`;

test('a guard whose question about Landlock is refused runs the program without it', { skip }, (t) => {
  const root = tempDir(t);
  const guard = built(root, 'guard', guardSources());
  const deny = built(root, 'deny', { 'main.go': DENY });
  const probed = spawnSync(deny, [guard, 'probe'], { encoding: 'utf8' });
  assert.equal(probed.stdout, '0\n', probed.stderr);
  const ran = spawnSync(deny, [guard, 'run', root, '/bin/echo', 'ran'], { encoding: 'utf8' });
  assert.equal(ran.stdout, 'ran\n', ran.stderr);
});

test('a guard without Landlock becomes the program, so that its parent stays', { skip }, (t) => {
  const root = tempDir(t);
  // The file of the platforms without Landlock, built here.
  const sources = guardSources();
  const tagged = (name: string, tag: string) => (sources[name] ?? '').replace(/^\/\/go:build .*$/m, `//go:build ${tag}`);
  const guard = built(root, 'guard', { ...sources, 'linux.go': tagged('linux.go', 'ignore'), 'other.go': tagged('other.go', 'linux') });
  const ran = spawnSync(guard, ['run', root, '/bin/sh', '-c', 'echo $PPID; exit 7'], { encoding: 'utf8' });
  assert.equal(ran.stdout, `${process.pid}\n`, ran.stderr);
  assert.equal(ran.status, 7);
});

test('a guard that cannot set the limits does not run the program', { skip }, async (t) => {
  const root = tempDir(t);
  const binary = built(root, 'guard', guardSources());
  const ran = spawnSync(binary, ['run', join(root, 'absent'), '/bin/echo', 'ran'], { encoding: 'utf8' });
  assert.equal(ran.status, 2);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /^ts-repack guard: cannot protect the files from the original: /);
});
