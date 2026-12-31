// Contract tests for references/engine.md sections 2-5 and 7.5: schema, values, compare.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareObservations, intsInFloat, isResourceFailure, representationMix } from '../src/compare.ts';
import { isMutable, missingTypes, parseCase, parseType, parseUnit, SchemaError, tsTypeOf } from '../src/schema.ts';
import type { Decision, Encoded, Observation, Target, TypeDecl } from '../src/schema.ts';
import { canonical, decode, encode, UnsupportedValueError } from '../src/values.ts';
import { observe } from '../src/worker/observe.ts';

const int: TypeDecl = { kind: 'int' };
const float: TypeDecl = { kind: 'float' };
const str: TypeDecl = { kind: 'string' };
const bigint: TypeDecl = { kind: 'bigint' };
const nul: TypeDecl = { kind: 'null' };
const undef: TypeDecl = { kind: 'undefined' };
const intList: TypeDecl = { kind: 'list', items: int };

/** Asserts the exact encoding and that decoding it restores the value. */
function roundTrip(value: unknown, decl: TypeDecl, encoded: Encoded): void {
  const actual = encode(value, decl);
  assert.deepStrictEqual(actual, encoded);
  assert.deepStrictEqual(decode(actual), value);
}

function diff(expected: Observation, actual: Observation, returns: TypeDecl = float, decisions: Decision[] = []) {
  const target: Target = { name: 'f', file: 'f.py', params: [{ name: 'a', type: { kind: 'list', items: float } }], returns };
  return compareObservations(expected, actual, { target, decisions });
}

const returned = (value: Encoded): Observation => ({ ok: true, value });
const raised = (kind: string, message: string): Observation => ({ ok: false, error: { kind, message } });
const paths = (differences: { path: string }[]): string[] => differences.map((difference) => difference.path);

test('scalars round trip through their declared type', () => {
  roundTrip(null, nul, null);
  roundTrip(undefined, undef, { $undefined: true });
  roundTrip(true, { kind: 'bool' }, true);
  roundTrip(42, int, 42);
  roundTrip('a😀b', str, 'a😀b');
  roundTrip(1.5, float, 1.5);
  roundTrip('asc', { kind: 'literal', value: 'asc' }, 'asc');
});

test('negative zero, NaN and infinities keep their identity', () => {
  roundTrip(-0, float, { $float: '-0' });
  roundTrip(-0, int, { $float: '-0' });
  roundTrip(Number.NaN, float, { $float: 'NaN' });
  roundTrip(Infinity, float, { $float: 'Infinity' });
  roundTrip(-Infinity, float, { $float: '-Infinity' });
});

test('an integral value is marked only in a float position', () => {
  roundTrip(1, float, { $float: '1' });
  roundTrip(0, float, { $float: '0' });
  roundTrip(1, { kind: 'union', anyOf: [float, nul] }, { $float: '1' });
  roundTrip(1, { kind: 'union', anyOf: [int, float] }, 1);
  roundTrip(1, int, 1);
});

test('large integers are never rounded silently', () => {
  roundTrip(Number.MAX_SAFE_INTEGER, int, Number.MAX_SAFE_INTEGER);
  roundTrip(2 ** 53, float, { $float: '9007199254740992' });
  roundTrip(10n ** 30n, bigint, { $bigint: '1000000000000000000000000000000' });
  roundTrip(1n, bigint, { $bigint: '1' });
  assert.throws(() => encode(2 ** 53, int), UnsupportedValueError);
});

test('strings with unpaired surrogates are encoded as code units', () => {
  roundTrip('a\ud800', str, { $utf16: [97, 0xd800] });
  roundTrip('\udc00b', str, { $utf16: [0xdc00, 98] });
  roundTrip('\ud83d\ude00', str, '😀');
});

test('object and map keys keep the order the value has', () => {
  const values: TypeDecl = { kind: 'object', values: int };
  roundTrip({ b: 1, 10: 2, 2: 3 }, values, { $object: [['2', 3], ['10', 2], ['b', 1]] });
  const dict: TypeDecl = { kind: 'dict', keys: str, values: int, ordered: true };
  roundTrip(new Map([['b', 1], ['10', 2], ['2', 3]]), dict, { $dict: [['b', 1], ['10', 2], ['2', 3]] });
  const record: TypeDecl = {
    kind: 'record',
    fields: [{ name: 'a', type: int }, { name: 'b', type: int }, { name: 'c', type: int, optional: true }],
  };
  roundTrip({ b: 2, a: 1 }, record, { $object: [['b', 2], ['a', 1]] });
  const proto = decode({ $object: [['__proto__', 1]] });
  assert.deepStrictEqual(Object.entries(proto as object), [['__proto__', 1]]);
  assert.equal(Object.getPrototypeOf(proto), Object.prototype);
});

test('unordered maps and sets are sorted by canonical text', () => {
  const dict: TypeDecl = { kind: 'dict', keys: str, values: int, ordered: false };
  assert.deepStrictEqual(encode(new Map([['b', 1], ['a', 2]]), dict), { $dict: [['a', 2], ['b', 1]] });
  assert.deepStrictEqual(encode(new Set([3, 2, 10, 1]), { kind: 'set', items: int }), { $set: [1, 10, 2, 3] });
  assert.deepStrictEqual(decode({ $set: [1, 2] }), new Set([1, 2]));
  assert.equal(canonical({ $object: [['a', [1, 2]]] }), '{"$object":[["a",[1,2]]]}');
});

test('tuples and lists are encoded differently', () => {
  roundTrip([1, 2], intList, [1, 2]);
  roundTrip([1, 'a'], { kind: 'tuple', items: [int, str] }, { $tuple: [1, 'a'] });
  roundTrip([1, 2], { kind: 'list', items: int, tuple: true }, { $tuple: [1, 2] });
  roundTrip(new Uint8Array([0, 255]), { kind: 'bytes' }, { $bytes: 'AP8=' });
});

test('null, undefined and an omitted argument stay distinct', () => {
  const either: TypeDecl = { kind: 'union', anyOf: [nul, undef] };
  roundTrip(null, either, null);
  roundTrip(undefined, either, { $undefined: true });
  assert.equal(decode({ $omitted: true }), undefined);
  assert.throws(() => encode(undefined, nul), UnsupportedValueError);
  assert.throws(() => encode(null, undef), UnsupportedValueError);
});

test('a value that does not match its declaration is rejected', () => {
  const record: TypeDecl = { kind: 'record', fields: [{ name: 'a', type: int }] };
  const cycle: unknown[] = [];
  cycle.push(cycle);
  const holes: number[] = [1];
  holes[2] = 3;
  class Point {
    a = 1;
  }
  const mismatches: [unknown, TypeDecl][] = [
    ['1', int],
    [1.5, int],
    [1, str],
    [1, bigint],
    [1n, int],
    [1n, float],
    ['desc', { kind: 'literal', value: 'asc' }],
    [[1], { kind: 'tuple', items: [int, int] }],
    [[1, 'a'], intList],
    [{}, record],
    [{ a: 1, extra: 2 }, record],
    [new Point(), record],
    [{ a: 1 }, { kind: 'dict', keys: str, values: int, ordered: true }],
    [cycle, { kind: 'list', items: intList }],
    [holes, intList],
    [() => 1, int],
  ];
  for (const [index, [value, decl]] of mismatches.entries()) {
    assert.throws(() => encode(value, decl), UnsupportedValueError, `mismatch ${index}`);
  }
});

test('equal observations have no differences', () => {
  const observation: Observation = {
    ok: true,
    value: { $object: [['x', { $float: 'NaN' }]] },
    argsAfter: [[{ $float: '-0' }]],
    identity: [[['value'], ['args', 0]]],
    stdout: 'aGkK',
  };
  assert.deepStrictEqual(diff(observation, structuredClone(observation)), []);
  assert.deepStrictEqual(diff(returned({ $float: '1' }), returned(1)), []);
  assert.deepStrictEqual(diff(raised('ValueError', 'x'), raised('ValueError', 'x')), []);
});

test('one ULP, a signed zero or a type change is a difference', () => {
  const [difference, ...rest] = diff(returned(0.3), returned(0.1 + 0.2));
  assert.equal(rest.length, 0);
  assert.equal(difference?.path, 'value');
  assert.notEqual(difference?.expected, difference?.actual);
  assert.ok(difference?.reason);
  assert.deepStrictEqual(paths(diff(returned({ $float: '-0' }), returned({ $float: '0' }))), ['value']);
  assert.deepStrictEqual(paths(diff(returned({ $bigint: '1' }), returned(1))), ['value']);
  assert.deepStrictEqual(paths(diff(returned(null), returned({ $undefined: true }))), ['value']);
  assert.deepStrictEqual(paths(diff(returned('é'), returned('e\u0301'))), ['value']);
  const nested = (last: number): Observation => returned({ $object: [['items', [1, 2, last]]] });
  const record: TypeDecl = { kind: 'record', fields: [{ name: 'items', type: intList }] };
  assert.deepStrictEqual(paths(diff(nested(3), nested(4), record)), ['value.items[2]']);
});

test('key order matters only where the declaration says so', () => {
  const forward: Encoded = { $dict: [['a', 1], ['b', 2]] };
  const backward: Encoded = { $dict: [['b', 2], ['a', 1]] };
  const dict = (ordered: boolean): TypeDecl => ({ kind: 'dict', keys: str, values: int, ordered });
  assert.notEqual(diff(returned(forward), returned(backward), dict(true)).length, 0);
  assert.deepStrictEqual(diff(returned(forward), returned(backward), dict(false)), []);
  assert.deepStrictEqual(diff(returned({ $set: [1, 2] }), returned({ $set: [2, 1] }), { kind: 'set', items: int }), []);
  const object = (entries: [string, number][]): Observation => returned({ $object: entries });
  assert.notEqual(diff(object([['a', 1], ['b', 2]]), object([['b', 2], ['a', 1]]), { kind: 'object', values: int }).length, 0);
});

test('a one-letter change in an error or in output is a difference', () => {
  const message = diff(raised('ValueError', 'rate out of range'), raised('ValueError', 'rate out of rang'));
  assert.deepStrictEqual(paths(message), ['error.message']);
  assert.deepStrictEqual(paths(diff(raised('ValueError', 'x'), raised('TypeError', 'x'))), ['error.kind']);
  assert.notEqual(diff(raised('ValueError', 'x'), returned(1)).length, 0);
  assert.deepStrictEqual(paths(diff({ ok: true, value: 1, stdout: 'aGkK' }, returned(1))), ['stdout']);
  assert.deepStrictEqual(paths(diff(returned(1), { ok: true, value: 1, stderr: 'aGkK' })), ['stderr']);
});

test('argument mutation and returned object identity are compared', () => {
  const mutated: Observation = { ok: true, value: 1, argsAfter: [[2, 1]] };
  const missing = diff(mutated, returned(1));
  assert.notEqual(missing.length, 0);
  assert.ok(paths(missing).every((path) => path.startsWith('args')));
  assert.notEqual(diff(returned(1), mutated).length, 0);
  const other = diff(mutated, { ok: true, value: 1, argsAfter: [[1, 2]] });
  assert.notEqual(other.length, 0);
  assert.ok(paths(other).every((path) => path.startsWith('args[0]')));
  const same: Observation = { ok: true, value: [1], identity: [[['value'], ['args', 0]]] };
  assert.deepStrictEqual(paths(diff(same, returned([1]), intList)), ['identity']);
  assert.deepStrictEqual(paths(diff(returned([1]), same, intList)), ['identity']);
});

test('a port timeout or an unsupported observation never matches', () => {
  const timeout: Observation = { ok: false, timeout: true };
  const unsupported: Observation = { ok: false, unsupported: 'value: out of range' };
  assert.notEqual(diff(timeout, timeout).length, 0);
  assert.notEqual(diff(returned(1), timeout).length, 0);
  assert.notEqual(diff(unsupported, structuredClone(unsupported)).length, 0);
});

test('a float tolerance passes only with a decision for that target', () => {
  const tolerance = (target: string): Decision[] => [{ kind: 'float-tolerance', target, relative: 1e-9, reason: 'libm' }];
  const near = [returned(1.5), returned(1.5 * (1 + 1e-10))] as const;
  assert.notEqual(diff(...near).length, 0);
  assert.notEqual(diff(...near, float, tolerance('g')).length, 0);
  assert.deepStrictEqual(diff(...near, float, tolerance('f')), []);
  const after = (x: number): Observation => ({ ok: true, value: 0.5, argsAfter: [[x]] });
  assert.deepStrictEqual(diff(after(1.5), after(1.5 * (1 + 1e-10)), float, tolerance('f')), []);
  assert.notEqual(diff(returned(1.5), returned(1.6), float, tolerance('f')).length, 0);
  assert.notEqual(diff(returned({ $float: '-0' }), returned({ $float: '0' }), float, tolerance('f')).length, 0);
  assert.notEqual(diff(returned(10 ** 12), returned(10 ** 12 + 1), int, tolerance('f')).length, 0);
});

test('a mask hides only the matched text of the named field', () => {
  const mask: Decision[] = [{ kind: 'mask', target: 'f', field: 'message', pattern: '0x[0-9a-f]+', reason: 'address' }];
  const before = raised('ValueError', 'bad object at 0x1f');
  const after = raised('ValueError', 'bad object at 0x2a');
  assert.notEqual(diff(before, after).length, 0);
  assert.deepStrictEqual(diff(before, after, float, mask), []);
  assert.notEqual(diff(before, raised('ValueError', 'bad thing at 0x2a'), float, mask).length, 0);
  assert.notEqual(diff(returned('0x1f'), returned('0x2a'), str, mask).length, 0);
});

test('resource failures are told apart from behaviour of the original', () => {
  const marked: Observation = { ok: false, error: { kind: 'MemoryError', message: '' }, limit: true };
  assert.equal(isResourceFailure({ ok: false, timeout: true }), true);
  assert.equal(isResourceFailure({ ok: false, crash: 'SIGKILL' }), true);
  assert.equal(isResourceFailure(marked), true);
  // Neither a name nor a message of an error makes it a limit: the original can write both.
  for (const [kind, message] of [['crash', 'SIGKILL'], ['MemoryError', ''], ['RangeError', 'Invalid string length']]) {
    assert.equal(isResourceFailure(raised(kind as string, message as string)), false);
  }
  assert.equal(isResourceFailure({ ok: false, ended: 'process.exit(1)' }), false);
  assert.equal(isResourceFailure(returned(1)), false);
});

test('mixed integral floats and integers are reported', () => {
  assert.notEqual(representationMix([returned({ $float: '1' }), returned(2)]).length, 0);
  assert.deepStrictEqual(representationMix([returned({ $float: '1' }), returned(1.5)]), []);
  assert.deepStrictEqual(representationMix([returned(1), returned(2)]), []);
  assert.deepStrictEqual(representationMix([returned({ $float: 'NaN' }), returned(2)]), []);
});

test('type declarations are validated, rendered and classified', () => {
  const invalid: unknown[] = [
    { kind: 'any' },
    { kind: 'int', extra: 1 },
    { kind: 'list' },
    { kind: 'union', anyOf: [{ kind: 'int' }] },
    { kind: 'dict', keys: { kind: 'float' }, values: { kind: 'int' }, ordered: true },
    { kind: 'set', items: { kind: 'float' } },
  ];
  for (const json of invalid) {
    assert.throws(() => parseType(json), SchemaError, JSON.stringify(json));
  }
  assert.deepStrictEqual(parseType({ kind: 'list', items: { kind: 'int' } }), intList);
  assert.equal(tsTypeOf(intList), 'number[]');
  assert.equal(tsTypeOf({ kind: 'tuple', items: [int, str] }), '[number, string]');
  assert.equal(tsTypeOf({ kind: 'dict', keys: str, values: int, ordered: true }), 'Map<string, number>');
  assert.equal(tsTypeOf({ kind: 'set', items: str }), 'Set<string>');
  assert.equal(tsTypeOf({ kind: 'bytes' }), 'Uint8Array');
  assert.equal(isMutable(intList), true);
  assert.equal(isMutable({ kind: 'list', items: int, tuple: true }), false);
  assert.equal(isMutable({ kind: 'bytes' }), false);
  assert.equal(isMutable({ kind: 'bytes', mutable: true }), true);
  assert.equal(isMutable({ kind: 'set', items: int, frozen: true }), false);
  assert.equal(isMutable({ kind: 'union', anyOf: [nul, intList] }), true);
});

test('unit and case files reject unknown fields and list missing types', () => {
  const unit = {
    schema: 1,
    unit: 'pricing',
    language: 'python',
    source: { root: '../..', files: ['shop/pricing.py'] },
    targets: [
      {
        name: 'apply_discount',
        file: 'shop/pricing.py',
        params: [{ name: 'items', type: intList }, { name: 'rate', type: null }],
        returns: null,
      },
    ],
    decisions: [],
  };
  assert.deepStrictEqual(missingTypes(parseUnit(unit)), ['targets[0].params[1].type', 'targets[0].returns']);
  assert.throws(() => parseUnit({ ...unit, extra: 1 }), SchemaError);
  const unreasoned = { kind: 'float-tolerance', target: 'apply_discount', relative: 1e-9, reason: '' };
  assert.throws(() => parseUnit({ ...unit, decisions: [unreasoned] }), SchemaError);
  const recorded = {
    id: 'apply_discount-0001',
    target: 'apply_discount',
    args: [[100, 200], 0.1],
    origin: 'boundary',
    expect: { ok: true, value: { $float: '270' } },
  };
  assert.deepStrictEqual(parseCase(recorded), recorded);
  assert.throws(() => parseCase({ ...recorded, extra: 1 }), SchemaError);
  assert.throws(() => parseCase({ ...recorded, origin: 'guess' }), SchemaError);
});

test('a mask applies to returned strings', () => {
  const mask: Decision[] = [{ kind: 'mask', target: 'f', field: 'value', pattern: '0x[0-9a-f]+', reason: 'address' }];
  assert.deepStrictEqual(diff(returned('at 0x1f'), returned('at 0x2a'), str, mask), []);
});

test('float-tolerance and unordered dictionaries apply inside a tuple', () => {
  const tolerance: Decision[] = [{ kind: 'float-tolerance', target: 'f', relative: 1e-9, reason: 'libm' }];
  const pair: TypeDecl = { kind: 'tuple', items: [float, { kind: 'dict', keys: str, values: int, ordered: false }] };
  const value = (number: string, keys: string[]): Encoded => ({
    $tuple: [{ $float: number }, { $dict: keys.map((key): [Encoded, Encoded] => [key, key.charCodeAt(0)]) }],
  });
  const same = diff(returned(value('1.5', ['a', 'b', 'c', 'd', 'e'])), returned(value('1.5000000001', ['d', 'b', 'e', 'a', 'c'])), pair, tolerance);
  assert.deepStrictEqual(same, []);
});

test('only the range of an argument after the call is not checked', async () => {
  const bounded: TypeDecl = { kind: 'int', min: 0, max: 10 };
  const params: [string, TypeDecl][] = [
    ['counts', { kind: 'dict', keys: bounded, values: bounded, ordered: true }],
    ['mixed', { kind: 'list', items: { kind: 'union', anyOf: [bounded, { kind: 'float' }] } }],
    ['big', { kind: 'list', items: { kind: 'bigint', max: '5' } }],
  ];
  const target: Target = { name: 'f', file: 'm.py', params: params.map(([name, type]) => ({ name, type })), returns: bounded };
  const args: Encoded[] = [{ $dict: [[10, 10]] }, [1, { $float: '50' }], [{ $bigint: '5' }]];
  const run = async (callee: (...values: never[]) => unknown) =>
    (await observe({ target, callee: callee as (...values: unknown[]) => unknown, args, dropOmitted: false, partial: false })).observation;
  const grown = await run((counts: Map<number, number>, mixed: number[], big: bigint[]) => {
    counts.set(11, (counts.get(10) as number) + 1);
    mixed.push(11);
    big[0] = 6n;
    return 10;
  });
  assert.deepStrictEqual(grown, {
    ok: true,
    value: 10,
    // The unchanged `50.0` stays the float it was passed as; the new 11 is an int, whatever the range.
    argsAfter: [{ $dict: [[10, 10], [11, 11]] }, [1, { $float: '50' }, 11], [{ $bigint: '6' }]],
  });
  // A returned value keeps the declared range.
  assert.match((await run((counts: Map<number, number>) => (counts.get(10) as number) + 1)).unsupported ?? '', /^value: .*min and max/);
  // And an argument still has to be a safe integer.
  const unsafe = await run((counts: Map<number, number>) => (counts.set(10, 2 ** 53), 0));
  assert.equal(unsafe.ok, false);
  assert.match(unsafe.unsupported ?? '', /safe/);
});

test('after the call a whole number is an int, unless the same float was there before', async () => {
  const small: TypeDecl = { kind: 'int', min: 0, max: 10 };
  const real: TypeDecl = { kind: 'float' };
  const either: TypeDecl = { kind: 'union', anyOf: [small, real] };
  const record = (type: TypeDecl): TypeDecl => ({ kind: 'record', fields: [{ name: 'x', type }] });
  const after = async (type: TypeDecl, arg: Encoded, change: (value: never) => void): Promise<Encoded | undefined> => {
    const target: Target = { name: 'f', file: 'm.py', params: [{ name: 'a', type }], returns: { kind: 'null' } };
    const callee = (value: unknown): null => {
      change(value as never);
      return null;
    };
    const { observation } = await observe({ target, callee, args: [arg], dropOmitted: false, partial: false });
    assert.equal(observation.ok, true, JSON.stringify(observation));
    return observation.argsAfter?.[0];
  };
  const double = (value: { n: number }): void => {
    value.n *= 2;
  };
  const cart: TypeDecl = { kind: 'record', fields: [{ name: 'n', type: either }, { name: 'price', type: either }] };
  // The 18.0 of another field says nothing about the new 18.
  assert.deepStrictEqual(await after(cart, { $object: [['n', 9], ['price', { $float: '18' }]] }, double), {
    $object: [['n', 18], ['price', { $float: '18' }]],
  });
  // Records that differ in the number they hold, in either order.
  for (const arms of [[record(small), record(real)], [record(real), record(small)]]) {
    const grown = await after({ kind: 'union', anyOf: arms }, { $object: [['x', 9]] }, (value: { x: number }) => {
      value.x = 18;
    });
    assert.deepStrictEqual(grown, { $object: [['x', 18]] });
  }
  // Floats that only moved stay floats.
  const reverse = (items: number[]): void => {
    items.reverse();
  };
  const list: TypeDecl = { kind: 'list', items: either };
  assert.deepStrictEqual(await after(list, [{ $float: '50' }, 1], reverse), [1, { $float: '50' }]);
  const rows: TypeDecl = { kind: 'list', items: record(either) };
  const row = (x: Encoded): Encoded => ({ $object: [['x', x]] });
  assert.deepStrictEqual(await after(rows, [row({ $float: '50' }), row(1)], reverse), [row(1), row({ $float: '50' })]);
  // Where no `float` is in question the member within range still comes first.
  const big: TypeDecl = { kind: 'union', anyOf: [small, { kind: 'bigint' }] };
  const wider: TypeDecl = { kind: 'union', anyOf: [small, { kind: 'int', min: 0, max: 100 }] };
  for (const type of [big, wider]) {
    const grown = await after({ kind: 'list', items: type }, [9], (items: number[]) => {
      items[0] = 18;
    });
    assert.deepStrictEqual(grown, [18]);
  }
});

test('an int that the original gave where a float is declared is reported, wherever it is', () => {
  const real: TypeDecl = { kind: 'float' };
  const target: Target = {
    name: 'f',
    file: 'm.py',
    params: [
      { name: 'sums', type: { kind: 'list', items: real } },
      { name: 'any', type: { kind: 'union', anyOf: [{ kind: 'int' }, real] } },
      { name: 'some', type: { kind: 'union', anyOf: [real, { kind: 'null' }] } },
    ],
    returns: {
      kind: 'record',
      fields: [
        { name: 'a', type: { kind: 'dict', keys: str, values: real, ordered: true } },
        { name: 'b', type: { kind: 'tuple', items: [int, real] } },
      ],
    },
  };
  const value: Encoded = { $object: [['a', { $dict: [['k', 2]] }], ['b', { $tuple: [3, 1.5] }]] };
  const seen: Observation = { ok: true, value, argsAfter: [[{ $float: '1' }, 4], 5, 6] };
  assert.deepStrictEqual([...intsInFloat([seen], target).keys()].toSorted(), ['args[0][]', 'args[2]', 'value.a{}']);
  const floats: Observation = { ok: true, value: { $object: [['a', { $dict: [['k', { $float: '2' }]] }]] } };
  assert.deepStrictEqual([...intsInFloat([floats], target)], []);
});

test('an int of a return that no int arm takes by its range stands where only the float does', () => {
  const narrow: TypeDecl = { kind: 'union', anyOf: [{ kind: 'int', min: 0, max: 10 }, { kind: 'float' }] };
  const of = (returns: TypeDecl, params: Target['params'] = []): Target => ({ name: 'f', file: 'm.py', params, returns });
  const seen = (value: Encoded): Observation => ({ ok: true, value });
  assert.deepStrictEqual([...intsInFloat([seen(0), seen(10), seen({ $float: '18' })], of(narrow))], []);
  assert.deepStrictEqual([...intsInFloat([seen(2), seen(18)], of(narrow))], [['value', true]]);
  assert.deepStrictEqual([...intsInFloat([seen([2, -2])], of({ kind: 'list', items: narrow }))], [['value[]', true]]);
  const wide: TypeDecl = { kind: 'union', anyOf: [narrow, { kind: 'int' }] };
  assert.deepStrictEqual([...intsInFloat([seen(18)], of(wide))], []);
  // What the arguments hold after a call is not held to their ranges.
  const after: Observation = { ok: true, value: null, argsAfter: [18] };
  assert.deepStrictEqual([...intsInFloat([after], of({ kind: 'null' }, [{ name: 'x', type: narrow }]))], []);
});
