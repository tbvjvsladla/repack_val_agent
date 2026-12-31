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
