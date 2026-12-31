// The input generator of references/engine.md section 6 (`src/inputs.ts`).
// The source language of a target follows from the extension of `target.file`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { generateInputs, inputKey, isExhaustible, portShare, requireConforming } from "../src/inputs.ts";
import { MAX_RELATED } from "../src/related.ts";
import type { Target, TypeDecl } from "../src/schema.ts";

const int: TypeDecl = { kind: "int" };
const float: TypeDecl = { kind: "float" };
const string: TypeDecl = { kind: "string" };
const bool: TypeDecl = { kind: "bool" };
const nothing: TypeDecl = { kind: "null" };

function target(types: TypeDecl[], file = "m.js"): Target {
  return { name: "f", file, params: types.map((type, index) => ({ name: `p${index}`, type })), returns: nothing };
}

type Options = Parameters<typeof generateInputs>[1];

function generate(of: Target, options: Partial<Options> = {}) {
  return generateInputs(of, { seed: 1, count: 500, constants: [], exclude: new Set<string>(), ...options });
}

/** The values the generator gave to the only parameter of a function of this type. */
function values(type: TypeDecl, options: Partial<Options> = {}, file = "m.js"): unknown[] {
  return generate(target([type], file), options).map((input): unknown => input.args[0]);
}

function keys(of: Target, inputs: ReturnType<typeof generate>): string[] {
  return inputs.map((input) => inputKey(of.name, input.args));
}

/** The content of a tagged value such as `{"$float":"1"}`, or undefined when the tag is not there. */
function tagged(value: unknown, tag: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[tag] : undefined;
}

/** A number in either of its two encodings. */
function toNumber(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  const text = tagged(value, "$float");
  return typeof text === "string" ? Number(text) : undefined;
}

function list(value: unknown): unknown[] {
  assert.ok(Array.isArray(value), `not an array: ${JSON.stringify(value)}`);
  return value;
}

function assertIncludes(actual: unknown[], expected: unknown[]): void {
  const seen = new Set(actual.map((value) => JSON.stringify(value)));
  const missing = expected.map((value) => JSON.stringify(value)).filter((value) => !seen.has(value));
  assert.deepEqual(missing, [], "values that were not generated");
}

test("the same seed gives the same inputs in the same order without Math.random", (t) => {
  t.mock.method(Math, "random", () => {
    throw new Error("Math.random must not be used");
  });
  const of = target([int, string, { kind: "list", items: float }]);
  const first = generate(of, { seed: 42, constants: [7, "k"] });
  assert.equal(first.filter((input) => !input.extra).length, 500);
  assert.deepEqual(generate(of, { seed: 42, constants: [7, "k"] }), first);
  assert.equal(new Set(keys(of, first)).size, first.length, "an input was generated twice");
});

test("a different seed gives different random inputs", () => {
  const of = target([int, string]);
  const random = (seed: number) => keys(of, generate(of, { seed }).filter((input) => input.origin === "random"));
  const first = random(1);
  assert.ok(first.length > 0, "no random inputs");
  assert.notDeepEqual(random(2), first);
});

test("int and bigint include their boundaries and stay inside min and max", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const plain = values(int);
  assertIncludes(plain, [0, 1, -1, 2, 3, 7, 10, 100, -100, 2147483647, -2147483648, max, -max]);
  assert.ok(plain.every((value) => Number.isSafeInteger(value)), "an int that is not a safe integer");

  const bounded = values({ kind: "int", min: -5, max: 40 }, { constants: [40, -5, 1000] });
  assertIncludes(bounded, [-5, -4, 0, 39, 40]);
  assert.ok(bounded.every((value) => typeof value === "number" && value >= -5 && value <= 40));

  const big = (text: string) => ({ $bigint: text });
  assertIncludes(
    values({ kind: "bigint" }),
    ["0", "1", "-1", String(2n ** 53n), String(-(2n ** 53n)), String(2n ** 64n), String(10n ** 30n)].map(big),
  );
  const boundedBig = values({ kind: "bigint", min: "10", max: "20" });
  assertIncludes(boundedBig, ["10", "11", "19", "20"].map(big));
  assert.ok(
    boundedBig.every((value) => {
      const number = BigInt(String(tagged(value, "$bigint")));
      return number >= 10n && number <= 20n;
    }),
  );
});

test("float includes its boundaries and marks integral values with $float", () => {
  const encoded = values(float);
  const numbers = encoded.map(toNumber);
  const boundaries = [0, -0, 0.5, -0.5, 1, -1, 0.1, 1.5, 2.5, 1e-10, 1e10, 1e308, NaN, Infinity, -Infinity];
  for (const boundary of boundaries) {
    assert.ok(numbers.some((number) => Object.is(number, boundary)), `missing ${Object.is(boundary, -0) ? "-0" : boundary}`);
  }
  for (const value of encoded) {
    if (typeof value === "number") assert.ok(Number.isFinite(value) && !Number.isInteger(value), `unmarked ${value}`);
  }
});

test("string and bytes include their boundaries", () => {
  const strings = values(string);
  assertIncludes(strings, [
    "", " ", "a", "A", "abc", "0", "-1", "a b", "\n", "é", "e\u0301", "İ", "ß", "한글", "😀", "a😀b",
  ]);
  assert.ok(strings.some((value) => typeof value === "string" && value.length === 256), "no string of length 256");

  const bytes = values({ kind: "bytes" }).map((value) => Buffer.from(String(tagged(value, "$bytes")), "base64"));
  assertIncludes(bytes.map((value) => value.toString("hex")), ["", "00", "ff"]);
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const isUtf8 = (value: Buffer) => {
    try {
      utf8.decode(value);
      return true;
    } catch {
      return false;
    }
  };
  assert.ok(bytes.some((value) => value.length > 1 && !isUtf8(value)), "no multi-byte sequence outside UTF-8");
  assert.ok(bytes.some((value) => value.length === 256), "no bytes of length 256");
});

test("list and set include the empty, single, duplicate, descending and long shapes", () => {
  const lists = values({ kind: "list", items: int }).map(list) as number[][];
  for (const length of [0, 1, 10]) {
    assert.ok(lists.some((items) => items.length === length), `no list of length ${length}`);
  }
  assert.ok(lists.some((items) => new Set(items).size < items.length), "no duplicate elements");
  assert.ok(
    lists.some((items) => items.length === 3 && items.every((item, i) => i === 0 || item < (items[i - 1] ?? item))),
    "no three descending elements",
  );

  const sets = values({ kind: "set", items: int }).map((value) => list(tagged(value, "$set")));
  for (const length of [0, 1, 10]) {
    assert.ok(sets.some((items) => items.length === length), `no set of length ${length}`);
  }
  for (const items of sets) {
    const texts = items.map((item) => JSON.stringify(item));
    assert.deepEqual(texts, [...new Set(texts)].sort(), "set elements are unique and in canonical order");
  }
});

test("string-keyed maps mix integer-like keys, and unordered maps come in canonical order", () => {
  const mixed = ["10", "2", "a", "__proto__"];
  const shapes: [TypeDecl, string][] = [
    [{ kind: "object", values: int }, "$object"],
    [{ kind: "dict", keys: string, values: int, ordered: true }, "$dict"],
  ];
  for (const [type, tag] of shapes) {
    const maps = values(type).map((value) => list(tagged(value, tag)).map((entry) => String(list(entry)[0])));
    assert.ok(maps.some((names) => names.length === 0), `${tag}: no empty map`);
    assert.ok(maps.some((names) => names.length === 1), `${tag}: no map with one entry`);
    assert.ok(maps.some((names) => names.length === 10), `${tag}: no map with ten entries`);
    assert.ok(maps.every((names) => new Set(names).size === names.length), `${tag}: a key appears twice`);
    // The insertion order must be one that a plain JavaScript object would not keep.
    assert.ok(
      maps.some(
        (names) =>
          mixed.every((name) => names.includes(name)) &&
          names.join() !== Object.keys(Object.fromEntries(names.map((name) => [name, 0]))).join(),
      ),
      `${tag}: no mixed insertion order`,
    );
  }

  const unordered = values({ kind: "dict", keys: string, values: int, ordered: false }, {}, "m.go");
  for (const value of unordered) {
    const names = list(tagged(value, "$dict")).map((entry) => JSON.stringify(list(entry)[0]));
    assert.deepEqual(names, [...names].sort());
  }
});

test("tuple, record, union and literal cover their members", () => {
  const tuples = values({ kind: "tuple", items: [bool, string] }).map((value) => list(tagged(value, "$tuple")));
  assertIncludes(tuples.map((items) => items[0]), [true, false]);
  assertIncludes(tuples.map((items) => items[1]), ["", "😀"]);

  const records = values({
    kind: "record",
    fields: [
      { name: "id", type: int },
      { name: "note", type: string, optional: true },
    ],
  }).map((value) => list(tagged(value, "$object")).map(list));
  assert.ok(records.every((fields) => fields[0]?.[0] === "id"), "a required field is missing");
  assert.ok(records.some((fields) => fields.length === 1), "the optional field is never absent");
  assert.ok(records.some((fields) => fields[1]?.[0] === "note"), "the optional field is never present");

  assert.deepEqual(values({ kind: "literal", value: "asc" }), ["asc"]);
  assertIncludes(values({ kind: "union", anyOf: [string, nothing] }), ["", null]);
  assertIncludes(values({ kind: "union", anyOf: [int, float] }), [0, { $float: "0" }, 0.5]);
  assertIncludes(values({ kind: "undefined" }), [{ $undefined: true }]);
});

test("optional parameters are left out alone and together from the end", () => {
  const of: Target = {
    name: "f",
    file: "m.py",
    params: [
      { name: "a", type: int },
      { name: "b", type: int, optional: true },
      { name: "c", type: int, optional: true },
    ],
    returns: nothing,
  };
  const inputs = generate(of);
  assert.ok(inputs.every((input) => input.args.length === 3));
  const omitted = inputs.map((input) => input.args.map((arg) => (tagged(arg, "$omitted") === true ? "-" : "x")).join(""));
  assertIncludes(omitted, ["xxx", "x-x", "xx-", "x--"]);
  assert.ok(omitted.every((shape) => shape.startsWith("x")), "a required parameter was left out");
});

test("constants of the source and their neighbors are included", () => {
  const ints = values(int, { constants: [4242] });
  assertIncludes(ints, [4241, 4242, 4243]);

  const floats = values(float, { constants: [2.75] }).map(toNumber);
  for (const expected of [2.75, 1.75, 3.75, 2.749, 2.751]) {
    assert.ok(floats.some((number) => number !== undefined && Math.abs(number - expected) < 1e-9), `missing ${expected}`);
  }

  const inputs = generate(target([string]), { constants: ["xyzzy"] });
  const found = inputs.filter((input) => input.origin === "constant").map((input): unknown => input.args[0]);
  const strings = found.filter((value) => typeof value === "string");
  assert.ok(inputs.some((input): boolean => JSON.stringify(input.args) === '["xyzzy"]'), "the constant is missing");
  assert.ok(strings.some((value) => value.length === 6 && value.includes("xyzzy")), "no longer neighbor");
  assert.ok(strings.some((value) => value.length === 4 && "xyzzy".includes(value)), "no shorter neighbor");
});

test("recorded inputs are not generated again", () => {
  const of = target([int, string]);
  const recorded = new Set(keys(of, generate(of, { seed: 5, constants: [3] })));
  const fresh = generate(of, { seed: 5, constants: [3], exclude: recorded });
  assert.equal(fresh.length, 500);
  assert.deepEqual(keys(of, fresh).filter((key) => recorded.has(key)), []);
  assert.equal(inputKey("f", [1, "a"]), '["f",[1,"a"]]');
});

test("a finite domain is generated completely and a larger or open one is not exhaustible", () => {
  const order: TypeDecl = {
    kind: "union",
    anyOf: [
      { kind: "literal", value: "asc" },
      { kind: "literal", value: "desc" },
    ],
  };
  const of = target([bool, order, { kind: "union", anyOf: [bool, nothing] }]);
  assert.equal(isExhaustible(of), true);
  const all = generate(of, { count: 1 });
  assert.equal(new Set(keys(of, all)).size, 12);
  assert.equal(all.length, 12);
  assert.ok(all.every((input) => input.origin === "exhaustive"));
  assert.equal(generate(of, { exclude: new Set(keys(of, all).slice(0, 5)) }).length, 7);
  assert.deepEqual(generate(of, { exclude: new Set(keys(of, all)) }), []);

  const optional: Target = { ...of, params: [{ name: "a", type: bool, optional: true }] };
  assert.equal(generate(optional).length, 3);

  assert.equal(isExhaustible(target(Array<TypeDecl>(10).fill(bool))), true);
  assert.equal(isExhaustible(target(Array<TypeDecl>(11).fill(bool))), false);
  assert.equal(isExhaustible(target([bool, int])), false);
  assert.equal(isExhaustible(target([{ kind: "list", items: bool }])), false);
});

test("a lone surrogate reaches Python and JavaScript targets and never Go targets", () => {
  const nested: TypeDecl = { kind: "list", items: string };
  const hasSurrogate = (file: string, type: TypeDecl) =>
    values(type, { constants: ["q"] }, file).some((value) => JSON.stringify(value).includes('"$utf16"'));
  for (const file of ["m.js", "m.mjs", "m.cjs", "m.py"]) {
    assert.equal(hasSurrogate(file, string), true, file);
  }
  assert.equal(hasSurrogate("m.go", string), false);
  assert.equal(hasSurrogate("m.go", nested), false);
  // A lone surrogate is never written as a plain JSON string.
  for (const value of values(string)) {
    if (typeof value === "string") assert.ok(value.isWellFormed(), JSON.stringify(value));
  }
});

test("wide int and bigint ranges give random values of every size with free low bits", () => {
  const limit = 10n ** 40n;
  const ranges: TypeDecl[] = [int, { kind: "bigint" }, { kind: "bigint", min: String(-limit), max: String(limit) }];
  for (const type of ranges) {
    const sizes: bigint[] = [];
    for (let seed = 1; seed <= 5; seed++) {
      for (const input of generate(target([type]), { seed })) {
        if (input.origin !== "random") continue;
        const value = BigInt(String(type.kind === "int" ? input.args[0] : tagged(input.args[0], "$bigint")));
        sizes.push(value < 0n ? -value : value);
      }
    }
    const label = JSON.stringify(type);
    const share = (test: (size: bigint) => boolean) => sizes.filter(test).length / sizes.length;
    assert.ok(share((size) => size <= 100n) > 0.1, `${label}: few small values`);
    assert.ok(share((size) => size > 100n && size <= 10n ** 9n) > 0.15, `${label}: few middle values`);
    assert.ok(share((size) => size > 10n ** 9n) > 0.25, `${label}: few large values`);
    const residues = new Set(sizes.filter((size) => size > 10n ** 9n).map((size) => size % 2097152n));
    assert.ok(residues.size > 100, `${label}: low bits of large values are fixed`);
  }
});

test("random ints and bigints of a bounded range stay inside it and reach its whole width", () => {
  const ranges: [TypeDecl, bigint, bigint][] = [
    [{ kind: "int", min: 1000, max: 1000000 }, 1000n, 1000000n],
    [{ kind: "int", max: -5000000000 }, BigInt(-Number.MAX_SAFE_INTEGER), -5000000000n],
    [{ kind: "bigint", min: String(10n ** 35n) }, 10n ** 35n, 10n ** 70n],
    [{ kind: "bigint", max: String(-(10n ** 35n)) }, -(10n ** 70n), -(10n ** 35n)],
  ];
  for (const [type, low, high] of ranges) {
    const numbers = values(type).map((value) => BigInt(String(type.kind === "int" ? value : tagged(value, "$bigint"))));
    assert.ok(numbers.every((number) => number >= low && number <= high), JSON.stringify(type));
    assert.ok(new Set(numbers).size >= 400, `${JSON.stringify(type)}: too few different values`);
  }
  const wide = values(ranges[0]?.[0] ?? int) as number[];
  assert.ok(wide.filter((value) => value > 500000 && value < 999999).length > 20, "the upper half is rarely reached");
});

test("strings include the line separators that languages split differently", () => {
  assertIncludes(values(string), ["a\r\nb", "\u2028", "\u000b", "\u001c"]);
});

test("a bigint takes integer constants written as numbers or decimal strings, with their neighbors", () => {
  const constants = [7, "123456789012345678901", "-12", "1.5", "0x10", " 3", ""];
  const made = generate(target([{ kind: "bigint" }]), { constants })
    .filter((input) => input.origin === "constant")
    .map((input) => String(tagged(input.args[0], "$bigint")));
  assert.deepEqual(
    made.toSorted(),
    ["6", "7", "8", "123456789012345678900", "123456789012345678901", "123456789012345678902", "-13", "-12", "-11"].toSorted(),
  );
});

test("the other positions move on while one position takes its boundary values", () => {
  const of = target([string, float]);
  const others = generate(of)
    .filter((input) => input.origin === "boundary")
    .map((input) => input.args);
  const beside = new Set(others.filter(([, second]) => toNumber(second) === 1.5).map(([first]) => first));
  assert.ok(!beside.has("") || beside.size > 1, "1.5 is only tried beside the empty string");
  const firsts = new Set(others.map(([first]) => first));
  assert.ok(others.filter(([first]) => first === "").length < others.length / 4, "most inputs leave a position empty");
  assert.ok(firsts.size > 10);
});

test("random inputs keep their share when the boundary inputs fill the count", () => {
  const inputs = generate(target([float, float, float]), { count: 10 });
  assert.equal(inputs.filter((input) => input.origin === "random").length, 4);
  assert.ok(inputs.length > 10);
});

test("half of the random inputs are examples that were changed a little", () => {
  const example = "key=alpha;beta|gamma";
  const of = target([string, { kind: "int", min: 0, max: 100000 }]);
  const near = (inputs: ReturnType<typeof generate>): number =>
    inputs.filter((input) => {
      const [text] = input.args;
      return input.origin === "random" && typeof text === "string" && /alpha|beta|gamma/.test(text);
    }).length;
  assert.equal(near(generate(of, { count: 400 })), 0);
  const made = generate(of, { count: 400, examples: [[example, 77]] });
  assert.ok(near(made) > 40, `only ${near(made)} inputs come from the example`);
  assert.ok(
    made.every(({ args: [, number] }) => typeof number === "number" && number >= 0 && number <= 100000),
    "a changed number left its range",
  );
});

test("a changed example keeps the declared form", () => {
  const record: TypeDecl = {
    kind: "record",
    fields: [
      { name: "start", type: { kind: "int", min: 0, max: 50 } },
      { name: "end", type: { kind: "int", min: 0, max: 50 } },
    ],
  };
  const of = target([record, { kind: "list", items: { kind: "int" } }, { kind: "literal", value: "on" }]);
  const example = [{ $object: [["start", 3], ["end", 9]] }, [5, 6], "on"];
  const made = generate(of, { count: 300, examples: [example] as NonNullable<Options["examples"]> });
  for (const { args } of made) {
    const [range, numbers, flag] = args;
    assert.equal(flag, "on");
    assert.ok(list(numbers).every(Number.isSafeInteger));
    for (const [, value] of list(tagged(range, "$object")) as [string, number][]) {
      assert.ok(value >= 0 && value <= 50, `${value}`);
    }
  }
  assert.ok(made.some(({ args: [range] }) => JSON.stringify(range) === '{"$object":[["start",9],["end",9]]}'), "no equal fields");
});

test("strings hold the characters of the original, their neighbors and the edges of each encoded length", () => {
  // Constants of a byte comparison and of a table of units written as one text.
  const made = values(string, { constants: [0x2603, "min|max"] });
  assertIncludes(made, ["\u2603", "\u2602", "\u2604", "1min", "max1", "minmin", "\u007f", "\u0080", "\u0800", "\uffff"]);
  const random = generate(target([string]), { count: 2000 }).filter((input) => input.origin === "random");
  const seen = new Set(random.flatMap(({ args: [text] }) => (typeof text === "string" ? Array.from(text) : [])));
  for (const character of "!#$&()*+<=>?@[]^`{|}~\u00a0\u0661\u01c5") {
    assert.ok(seen.has(character), `no random string holds ${JSON.stringify(character)}`);
  }
});

test("a number constant is also a length", () => {
  const made = values(string, { constants: [100] });
  assertIncludes(made, ["1".repeat(99), "1".repeat(100), "1".repeat(101)]);
  const lengths = new Set(values({ kind: "list", items: bool }, { constants: [100] }).map((value) => list(value).length));
  assert.ok([99, 100, 101].every((length) => lengths.has(length)), [...lengths].join());
});

test("lists are also long, repeat their elements and mix 0, -0 and NaN", () => {
  const lists = values({ kind: "list", items: float }, { count: 600 }).map((value) => list(value).map(toNumber));
  assert.ok(lists.some((items) => items.length >= 129));
  assert.ok(
    lists.some(
      (items) =>
        items.length > 12 &&
        items.some((item) => Object.is(item, -0)) &&
        items.some((item) => Object.is(item, 0)) &&
        items.some(Number.isNaN),
    ),
    "no long list mixes 0, -0 and NaN",
  );
});

test("numbers include powers of two and ten with their neighbors, and equal values meet", () => {
  assertIncludes(values(int), [2 ** 20 - 1, 2 ** 20, 2 ** 40 + 1, 999999, 1000000]);
  const pairs = generate(target([int, int])).map((input) => input.args);
  assert.ok(pairs.filter(([left, right]) => left === right && left !== 0).length > 8);
});

test("a set and a map over finite types are finite domains", () => {
  const two: TypeDecl = { kind: "union", anyOf: [{ kind: "literal", value: "a" }, { kind: "literal", value: "b" }] };
  const all = (type: TypeDecl): number => {
    const made = generate(target([type]));
    assert.ok(made.every((input) => input.origin === "exhaustive"));
    return made.length;
  };
  assert.equal(all({ kind: "set", items: bool }), 4);
  assert.equal(all({ kind: "dict", keys: two, values: bool, ordered: false }), 9);
  // Insertion order counts: nothing, four single entries and both orders of the four pairs.
  assert.equal(all({ kind: "dict", keys: two, values: bool, ordered: true }), 13);
  assert.equal(isExhaustible(target([{ kind: "set", items: { kind: "int", min: 0, max: 10 } }])), false);
});

/** Whether an encoded value is of a type, written apart from the engine's own check. */
function isOfType(value: unknown, type: TypeDecl): boolean {
  const items = (tag: string): unknown[] | undefined => tagged(value, tag) as unknown[] | undefined;
  const pairs = (tag: string) => items(tag) as [unknown, unknown][] | undefined;
  const whole = (number: unknown, min: unknown, max: unknown, read: (of: unknown) => bigint | number): boolean =>
    (min === undefined || read(number) >= read(min)) && (max === undefined || read(number) <= read(max));
  switch (type.kind) {
    case "bool":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "undefined":
      return tagged(value, "$undefined") === true;
    case "literal":
      return typeof type.value === "number" ? toNumber(value) === type.value : value === type.value;
    case "int":
      return Number.isSafeInteger(value) && !Object.is(value, -0) && whole(value, type.min, type.max, Number);
    case "float":
      return typeof value === "number" ? Number.isFinite(value) && !Number.isInteger(value) : tagged(value, "$float") !== undefined;
    case "bigint": {
      const text = tagged(value, "$bigint");
      return typeof text === "string" && whole(text, type.min, type.max, (of) => BigInt(of as string));
    }
    case "string":
      return typeof value === "string" || items("$utf16") !== undefined;
    case "bytes":
      return typeof tagged(value, "$bytes") === "string";
    case "list": {
      const given = type.tuple ? items("$tuple") : (value as unknown[]);
      return Array.isArray(given) && given.every((item) => isOfType(item, type.items));
    }
    case "tuple": {
      const given = items("$tuple");
      return given?.length === type.items.length && type.items.every((item, index) => isOfType(given[index], item));
    }
    case "set": {
      const given = items("$set");
      return given !== undefined && given.every((item) => isOfType(item, type.items));
    }
    case "record": {
      const given = new Map(pairs("$object") as [string, unknown][] | undefined);
      return (
        items("$object") !== undefined &&
        [...given.keys()].every((name) => type.fields.some((field) => field.name === name)) &&
        type.fields.every((field) => (given.has(field.name) ? isOfType(given.get(field.name), field.type) : field.optional === true))
      );
    }
    case "object":
      return pairs("$object")?.every(([key, item]) => typeof key === "string" && isOfType(item, type.values)) === true;
    case "dict":
      return pairs("$dict")?.every(([key, item]) => isOfType(key, type.keys) && isOfType(item, type.values)) === true;
    case "union":
      return type.anyOf.some((arm) => isOfType(value, arm));
  }
}

const bigint: TypeDecl = { kind: "bigint" };
const listOf = (items: TypeDecl): TypeDecl => ({ kind: "list", items });
const either = (...anyOf: TypeDecl[]): TypeDecl => ({ kind: "union", anyOf });
const literal = (value: string | number): TypeDecl => ({ kind: "literal", value });
const fields = (...of: [string, TypeDecl][]): TypeDecl => ({
  kind: "record",
  fields: of.map(([name, type]) => ({ name, type })),
});

const SHAPES: Record<string, TypeDecl> = {
  "list of int or of string": either(listOf(int), listOf(string)),
  "list of float or of string": either(listOf(float), listOf(string)),
  "records with a float or a string": either(fields(["kind", literal("a")], ["v", float]), fields(["kind", literal("b")], ["v", string])),
  "records with an int or a string": either(fields(["kind", literal("a")], ["v", int]), fields(["kind", literal("b")], ["v", string])),
  "a literal or an int": either(literal("auto"), int),
  "a literal or a string": either(literal(1), string),
  "int or float": either(int, float),
  "an int range or a string": either({ kind: "int", min: 0, max: 5000 }, string),
  "two int ranges": either({ kind: "int", min: 0, max: 2000 }, { kind: "int", min: 5000, max: 9000 }),
  "a list of literals and null": listOf(either(literal("a"), literal("b"), nothing)),
  "two tuples": either({ kind: "tuple", items: [int, string] }, { kind: "tuple", items: [string, int] }),
  "a list or a list that is a tuple": either(listOf(int), { kind: "list", items: int, tuple: true }),
  "an object or a record": either({ kind: "object", values: int }, fields(["a", string], ["b", float])),
  "a map of int to lists": { kind: "dict", keys: int, values: listOf(string), ordered: false },
  "an ordered map": { kind: "dict", keys: string, values: either(int, nothing), ordered: true },
  "a set of int or string": { kind: "set", items: either(int, string) },
  "a set of string or of int": either({ kind: "set", items: string }, { kind: "set", items: int }),
  "a bigint range": { kind: "bigint", min: "-5000", max: "70000" },
  "bigint or int": either(bigint, int),
  "bytes or a string": either({ kind: "bytes" }, string),
  "records in a list": listOf(fields(["p", { kind: "tuple", items: [int, int] }], ["q", either(string, nothing)])),
  "a string or undefined": either(string, { kind: "undefined" }),
  "maps with string or int keys": either(
    { kind: "dict", keys: string, values: string, ordered: false },
    { kind: "dict", keys: int, values: int, ordered: false },
  ),
  "objects of strings or of floats": either({ kind: "object", values: string }, { kind: "object", values: float }),
  "int with bounds that are not integers": { kind: "int", min: 1.5, max: 3000.5 },
};

/** Arguments of no type above, or of one only, as a person may write them. */
const WRONG_EXAMPLES: NonNullable<Options["examples"]> = [
  ["text"],
  [-0],
  [3.5],
  [[1, "a", null]],
  [{ $object: [["kind", "b"], ["v", 1]] }],
  [{ $tuple: [1] }],
  [{ $bigint: "999999999999" }],
  [{ $dict: [["a", true]] }],
];

for (const [name, type] of Object.entries(SHAPES)) {
  test(`every input has the declared type: ${name}`, () => {
    const of = target([type], "m.py");
    for (let seed = 1; seed <= 8; seed += 1) {
      const constants = ["ab", 7, "-", 300];
      const first = generate(of, { seed, count: 100, constants });
      const examples = [...first.map((input) => input.args), ...WRONG_EXAMPLES];
      const again = generate(of, { seed: seed + 999, count: 200, constants, examples, exclude: new Set(keys(of, first)) });
      for (const { args } of [...first, ...again]) {
        assert.ok(isOfType(args[0], type), `seed ${seed}: ${JSON.stringify(args[0])}`);
      }
    }
  });
}

test("an input that is not of the declared types is a defect of the engine", () => {
  const of = target([either(fields(["v", float]), fields(["w", string])), { kind: "int", min: 0, max: 5 }]);
  requireConforming(of, [{ $object: [["v", { $float: "1" }]] }, 5]);
  for (const args of [
    [{ $object: [["v", 1]] }, 5],
    [{ $object: [["w", { $float: "1" }]] }, 5],
    [{ $object: [["v", 0.5]] }, 6],
    [{ $object: [["v", 0.5]] }, -0],
    [{ $object: [["v", 0.5]] }],
    [{ $object: [["v", 0.5]] }, { $omitted: true }],
  ] as NonNullable<Options["examples"]>) {
    assert.throws(() => requireConforming(of, [...args]), /engine defect/, JSON.stringify(args));
  }
});

test("the constants of the port only add inputs, after those made without them", () => {
  const of = target([string, int]);
  const without = generate(of, { seed: 3, count: 100, constants: ["k"] });
  const made = generate(of, { seed: 3, count: 100, constants: ["k"], portConstants: ["k", "\u2603", 700] });
  assert.deepEqual(made.slice(0, without.length), without);
  const added = made.slice(without.length);
  assert.ok(added.length > 0 && added.every((input) => input.extra === true));
  assert.ok(added.some(({ args }) => String(args[0]).includes("\u2603")));
  assert.ok(added.some(({ args }) => args[1] === 700));
});

test("an integer constant gives strings its character and the neighbors, first and later", () => {
  const given = values(string, { constants: [0x2603] });
  for (const text of ["\u2603a", "a\u2603", "\u2602a", "a\u2604"]) {
    assert.ok(given.includes(text), JSON.stringify(text));
  }
});

test("0 and -0 meet in every choice for several float parameters", () => {
  const of = target([float, float, float]);
  const made = new Set(keys(of, generate(of, { count: 1 })));
  for (let bits = 0; bits < 8; bits += 1) {
    const args = [0, 1, 2].map((index) => ({ $float: (bits >> index) % 2 === 1 ? "-0" : "0" }));
    assert.ok(made.has(inputKey("f", args)), JSON.stringify(args));
  }
});

test("the seed chooses among many constants of the port", () => {
  const written = Array.from({ length: 500 }, (_, index) => `name${index}`);
  const share = (seed: number) => portShare({ seed, constants: ["name0"], portConstants: written });
  assert.equal(share(1).length, 64);
  assert.ok(!share(1).includes("name0"));
  assert.deepEqual(share(1), share(1));
  assert.notDeepEqual(share(1), share(2));
  assert.deepEqual(portShare({ seed: 1, constants: [], portConstants: ["a", 2] }), ["a", 2]);
});

test("related inputs reach every position, fill an absent optional field and stay within their limit", () => {
  const string: TypeDecl = { kind: "string" };
  const inner: TypeDecl = { kind: "record", fields: [{ name: "text", type: string }] };
  const outer: TypeDecl = { kind: "record", fields: [{ name: "inner", type: inner, optional: true }, { name: "other", type: string }] };
  const map: TypeDecl = { kind: "dict", keys: string, values: int, ordered: true };
  const of = target([outer, map, map, { kind: "list", items: string }, { kind: "bytes" }, { kind: "bytes" }]);
  const extra = generate(of, { count: 1, constants: ["k"] }).filter((input) => input.extra);
  const texts = extra.map((input) => JSON.stringify(input.args[0]));
  assert.ok(texts.some((text) => text.includes('"$&"') || text.includes("constructor")), "no text reached the record");
  assert.ok(extra.length <= MAX_RELATED + 1, `${extra.length} inputs were added`);
});

test("the values of the expressions add inputs after the others, which stay as they were", () => {
  const of = target([string, int]);
  const options = { seed: 3, count: 100, constants: ["k", 60], portConstants: ["p"] };
  const without = generate(of, options);
  const made = generate(of, { ...options, computed: [86400], portComputed: [3600] });
  assert.deepEqual(made.slice(0, without.length), without);
  const added = made.slice(without.length);
  assert.ok(added.every((input) => input.extra === true));
  for (const value of [86399, 86400, 86401, 3599, 3600, 3601]) {
    assert.ok(added.some(({ args }) => args[1] === value), String(value));
  }
});

test("a decimal constant gives an int its neighboring integers", () => {
  for (const source of [{ constants: [1234.5] }, { computed: [1234.5] }, { portConstants: [1234.5] }]) {
    const made = values(int, source);
    assertIncludes(made, [1233, 1234, 1235, 1236]);
  }
});

test("the seed chooses among many computed values of the port, which take no place of its constants", () => {
  const written = Array.from({ length: 64 }, (_, index) => `name${index}`);
  const computed = Array.from({ length: 200 }, (_, index) => 100_000 + index * 10);
  const made = values(int, { portConstants: [...written, 777_777], portComputed: computed });
  const chosen = computed.filter((value) => made.includes(value));
  assert.equal(chosen.length, 64);
});
