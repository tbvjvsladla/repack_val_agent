// The values of the literals of an original in its own language (references/engine.md section 9.1).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listsOf, scalarsOf } from '../src/checks/literals.ts';

test('the strings of each language are read as the values they stand for', () => {
  const python = 'a = ["\\u03b1", "\\U0001f600", "\\x41\\101", r"\\d\\u0041", """x"y""", b"z", -1_000]  # don\'t\n';
  assert.deepEqual(listsOf(python, 'python'), [['α', '😀', 'AA', '\\d\\u0041', 'x"y', 'z', '-1000']]);
  const javascript = "const a = ['\\u{1f600}', \"\\x41\", `b\\n`, 1000n, /* 2, */ 0x10, true, null];";
  assert.deepEqual(listsOf(javascript, 'javascript'), [['😀', 'A', 'b\n', '1000', '16', 'true', 'null']]);
  const go = 'var a = []string{"\\xce\\xb1", `\\d`, "\\u03b2", \'M\', // no\n}\n';
  assert.deepEqual(listsOf(go, 'go'), [['α', '\\d', 'β', 'M']]);
});

test('the lists are those of the literals, not of calls, and the flat values keep what comments say', () => {
  assert.deepEqual(listsOf('f(1, 2)\nx = (3, 4)\ny = [a, 5]\n', 'python'), [['3', '4']]);
  assert.deepEqual(scalarsOf('x = 1  # 2 three\n', 'python'), ['x', '1', '2', 'three']);
});

// A3-2: what stands in a regular expression or a f-string starts no string and no comment.
test('a regular expression of JavaScript does not open a string or a comment', () => {
  for (const pattern of ['/`/g', '/\\/*$/', "/'/", '/"/', '/\\/\\//', '/[/`]/']) {
    const source = `const ESC = ${pattern};\nconst A = [1, 2]; // 'three' [4, 5]\nconst B = ['a', 'b'];\nconst t = \`x\${A}\`;\n/* five */\n`;
    assert.deepEqual(listsOf(source, 'javascript'), [['1', '2'], ['a', 'b']], pattern);
    for (const value of ['1', '2', 'three', '4', '5', 'a', 'b', 'five']) {
      assert.ok(scalarsOf(source, 'javascript').includes(value), `${pattern} ${value}`);
    }
  }
  // A slash that divides opens no regular expression.
  assert.deepEqual(listsOf("x = a / 2; y = [3, 4]; z = b / 5; s = '/';", 'javascript'), [['3', '4']]);
  assert.deepEqual(listsOf('const r = [/a,b/, 1, 2];', 'javascript'), []);
});

test('quotes inside the braces of a Python f-string end nothing', () => {
  for (const text of [
    'f"{d["k"]}"',
    'f"{"\'"}"',
    "f'{d['#']}'",
    'rf"{x["\'"]!r:>{w}}"',
    'f"{x:\'<5}"',
    'f"""{d["""k"""]} \' """',
    'f"{{\'}}"',
    'f"{f"{"\'"}"}"',
    'f"{\'"""\'}"',
  ]) {
    const source = `name = ${text}; A = [1, 2]  # it's\nB = ['a', 'b']\n"""doc"""\n`;
    assert.deepEqual(listsOf(source, 'python'), [['1', '2'], ['a', 'b']], text);
  }
});
