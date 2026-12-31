// The values of the literals of an original in its own language (references/engine.md section 9.1).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listsOf, scalarsOf, writtenIn } from '../src/checks/literals.ts';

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

// A4-1: the parts were joined into one regular expression, which V8 cannot compile past a few thousand.
test('a table of twenty thousand values is looked for in a string, and soon', () => {
  const words = Array.from({ length: 20_000 }, (_, at) => `w${at.toString(36)}`);
  const started = process.cpuUsage();
  assert.equal(writtenIn([words.join(' ')], words), true);
  assert.equal(writtenIn([`x ${words.join(',\n ')} y`], words), true);
  assert.equal(writtenIn([words.join(' ')], [...words, 'missing']), false);
  assert.equal(writtenIn([words.toReversed().join(' ')], words), false);
  // Its own time, so that what else the machine runs does not count.
  const { user, system } = process.cpuUsage(started);
  assert.ok((user + system) / 1000 < 20_000);
});

test('the parts stand in their order with no letter or digit between them', () => {
  for (const [text, parts, expected] of [
    ['kr:82, us:1', ['kr', '82', 'us', '1'], true],
    ['kr:82 and us:1', ['kr', '82', 'us', '1'], false],
    ['a -5 b', ['a', '-5', 'b'], true],
    ['a (x) (y)', ['a', '(x)', '(y)'], true],
    ['a:-5', ['a', '5'], false],
    ['a:1.5', ['a', '1'], false],
    ['ab cd', ['a', 'cd'], false],
    ['abcd', ['ab', 'cd'], false],
    ['😀 😂', ['😀', '😂'], true],
    ['1 1 1 2', ['1', '1', '2'], true],
    ['α, β', ['α', 'β'], true],
  ] as const) {
    assert.equal(writtenIn([text], [...parts]), expected, `${text} ${parts.join(' ')}`);
  }
});
