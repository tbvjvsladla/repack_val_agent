// enable and disable put a file back and never leave it half written: references/engine.md sections 10 and 12.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { replaceOriginal, readOriginal } from "../src/connect/replace.ts";
import { appendMarker, hasMarker, lineOffset, stripMarker } from "../src/marker.ts";
import { cliPath, INT, WIDE, lines, fn, write, cli, gated, gate, enable, disable, refused, editPort, call, JS_MATH, JS_MATH_PORT, jsUnit, PY_MATH, pyUnit, JS_CALLER, PY_CALLER, TRIPLE } from "./connect-helpers.ts";

test("disable restores the bytes, whatever the line endings, and a second enable is refused", (t) => {
  const variants = [
    { make: jsUnit, file: "m.mjs", source: JS_MATH, caller: JS_CALLER, name: "c.mjs" },
    { make: pyUnit, file: "m.py", source: PY_MATH, caller: PY_CALLER, name: "c.py" },
  ];
  for (const variant of variants) {
    const texts = [
      variant.source,
      variant.source.slice(0, -1),
      variant.source.replaceAll("\n", "\r\n"),
      variant.source.replaceAll("\n", "\r\n").slice(0, -2),
    ];
    for (const text of texts) {
      const unit = variant.make(t, text);
      const path = join(unit.root, variant.file);
      enable(unit, variant.file);
      const enabled = readFileSync(path, "utf8");
      assert.equal(Buffer.from(stripMarker(Buffer.from(enabled))).toString(), text, "only blocks are added");
      assert.notEqual(enabled, text);
      assert.deepEqual(call(unit, variant.name, variant.caller), [10, 20]);
      refused(unit, "enable", variant.file);
      disable(unit, variant.file);
      assert.equal(readFileSync(path, "utf8"), text);
    }
  }
});

test("disable refuses a block or a file that was edited by hand, and a file without a block", (t) => {
  for (const [make, file] of [[jsUnit, "m.mjs"], [pyUnit, "m.py"]] as const) {
    const unit = make(t);
    const path = join(unit.root, file);
    refused(unit, "disable", file);
    const original = readFileSync(path, "utf8");
    enable(unit, file);
    const enabled = readFileSync(path, "utf8");
    const marker = file.endsWith(".py") ? "#" : "//";

    assert.notEqual(enabled, original);
    const block = enabled.split("\n");
    const end = block.findLastIndex((line) => line.includes("<<< ts-repack u"));
    assert.ok(end > 0, "the block ends with its marker line");
    block.splice(end, 0, `${marker} edited by hand`);
    writeFileSync(path, block.join("\n"));
    refused(unit, "disable", file);

    writeFileSync(path, `${enabled}${marker} added after the block\n`);
    refused(unit, "disable", file);
  }
});

test("enable refuses a gate that did not pass", (t) => {
  for (const [make, file] of [[jsUnit, "m.mjs"], [pyUnit, "m.py"]] as const) {
    const unit = make(t);
    editPort(unit, "return x * 2;", "return x * 3;");
    assert.equal(cli(["gate", unit.dir, "--seed", "2"]).status, 1);
    refused(unit, "enable", file);

    rmSync(join(unit.dir, "gate.json"));
    editPort(unit, "return x * 3;", "return x * 2;");
    refused(unit, "enable", file);
  }
});

test("enable refuses a stale gate and a file outside the unit", (t) => {
  const unit = pyUnit(t);
  write(join(unit.root, "other.py"), PY_MATH);
  refused(unit, "enable", "other.py");

  for (const name of ["src/port.ts", "cases.jsonl", "unit.json", "package.json"]) {
    const path = join(unit.dir, name);
    const text = readFileSync(path, "utf8");
    writeFileSync(path, `${text}\n`);
    refused(unit, "enable", "m.py");
    writeFileSync(path, text);
  }

  write(join(unit.dir, "src", "extra.ts"), "export const extra = 1;\n");
  refused(unit, "enable", "m.py");
  rmSync(join(unit.dir, "src", "extra.ts"));

  writeFileSync(join(unit.root, "m.py"), `${PY_MATH}# changed after the gate\n`);
  refused(unit, "enable", "m.py");
});

test("enable and disable keep permissions and write through a symbolic link", (t) => {
  const variants = [
    { language: "python", source: PY_MATH, link: "m.py", real: "lib/real.py", caller: PY_CALLER, name: "c.py" },
    { language: "javascript", source: JS_MATH, link: "m.mjs", real: "lib/real.mjs", caller: JS_CALLER, name: "c.mjs" },
  ] as const;
  for (const variant of variants) {
    const unit = gated(t, {
      language: variant.language,
      sources: { [variant.real]: variant.source },
      links: { [variant.link]: variant.real },
      files: [variant.link],
      targets: [fn(variant.link, "twice", [["x", INT]], WIDE), fn(variant.link, "quad", [["x", INT]], WIDE)],
      port: JS_MATH_PORT,
    });
    const link = join(unit.root, variant.link);
    const real = join(unit.root, variant.real);
    chmodSync(real, 0o751);
    enable(unit, variant.link);
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(statSync(real).mode & 0o7777, 0o751);
    assert.notEqual(readFileSync(real, "utf8"), variant.source);
    assert.deepEqual(call(unit, variant.name, variant.caller), [10, 20]);
    disable(unit, variant.link);
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(statSync(real).mode & 0o7777, 0o751);
    assert.equal(readFileSync(real, "utf8"), variant.source);
  }
});

test("enable writes nothing when the original cannot be replaced as it is", (t) => {
  const unit = pyUnit(t);
  chmodSync(unit.root, 0o555);
  try {
    refused(unit, "enable", "m.py");
  } finally {
    // The folder is removed after the test.
    chmodSync(unit.root, 0o755);
  }
  linkSync(join(unit.root, "m.py"), join(unit.base, "second-name.py"));
  refused(unit, "enable", "m.py");
});

test("blocks inside a file come out byte for byte, and record, gate and drift still see the original", (t) => {
  const python = lines("def twice(x):", "    return x * 2", "", "", "AFTER = 1", "", "", "def quad(x):", "    return twice(twice(x))");
  const javascript = lines("export let twice = (x) => x * 2;", "export function quad(x) {", "  return twice(twice(x));", "}");
  const bom = "\ufeff";
  const variants: ["python" | "javascript", Buffer][] = [
    ["python", Buffer.from(python)],
    ["python", Buffer.from(bom + python.replaceAll("\n", "\r\n"))],
    ["python", Buffer.from(python.replaceAll("\n", "\r").slice(0, -1))],
    ["python", Buffer.from(`# -*- coding: latin-1 -*-\n# caf\u00e9\n${python}`, "latin1")],
    // `record` does not take a JavaScript file with a byte order mark.
    ["javascript", Buffer.from(javascript.replaceAll("\n", "\r\n"))],
    ["javascript", Buffer.from(javascript.replaceAll("\n", "\r").slice(0, -1))],
    ["javascript", Buffer.from(`#!/usr/bin/env node\n"use strict";\n${javascript}`)],
    ["javascript", Buffer.from("export function twice(x) { return x * 2; }\nexport let quad = (x) => twice(twice(x))")],
  ];
  for (const [language, bytes] of variants) {
    const file = language === "python" ? "m.py" : "m.mjs";
    const unit = gated(t, {
      language,
      sources: { [file]: "" },
      files: [file],
      targets: [fn(file, "twice", [["x", INT]], WIDE), fn(file, "quad", [["x", INT]], WIDE)],
      port: JS_MATH_PORT,
      bytes: { [file]: bytes },
    });
    const path = join(unit.root, file);
    assert.deepEqual(readFileSync(path), bytes);
    enable(unit, file);
    const caller = language === "python" ? PY_CALLER : JS_CALLER;
    assert.deepEqual(call(unit, language === "python" ? "c.py" : "c.mjs", caller), [10, 20], bytes.toString());
    gate(unit.dir);
    assert.equal(cli(["drift", unit.dir]).status, 0);
    editPort(unit, ...TRIPLE);
    assert.equal(cli(["gate", unit.dir, "--seed", "2"]).status, 1);
    disable(unit, file);
    assert.deepEqual(readFileSync(path), bytes);
  }
});

test("a block after a byte order mark comes out again", () => {
  const bytes = Buffer.from("\ufefflet a = 1;\r\nlet b = 2;");
  // The later block first, so that the position of the earlier one stays.
  const marked = appendMarker(appendMarker(bytes, "//", "u", "y\n", lineOffset(bytes, 2)), "//", "u", "x\n", lineOffset(bytes, 0));
  assert.equal(marked.toString(), "\ufeff// >>> ts-repack u\nx\n// <<< ts-repack u\nlet a = 1;\r\nlet b = 2;\n// >>> ts-repack u no-eol\ny\n// <<< ts-repack u\n");
  assert.ok(hasMarker(marked));
  assert.deepEqual(Buffer.from(stripMarker(marked)), bytes);
});

test("a replacement is refused when the file changed, and is flushed and renamed into place", (t) => {
  const base = mkdtempSync(join(tmpdir(), "ts-repack-replace-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const path = join(base, "f");
  writeFileSync(path, "old");
  const stale = readOriginal(path);
  writeFileSync(path, "changed by someone");
  assert.throws(() => replaceOriginal(stale, Buffer.from("new")), /changed/);
  assert.equal(readFileSync(path, "utf8"), "changed by someone");
  assert.deepEqual(readdirSync(base), ["f"]);

  // What a killed command left goes; what a running one is writing stays.
  writeFileSync(`${path}.ts-repack-tmp-999999999`, "left over");
  writeFileSync(`${path}.ts-repack-tmp-1`, "of a live process");
  const inode = statSync(path).ino;
  const flushed = t.mock.method(fs, "fsyncSync");
  syncBuiltinESMExports();
  replaceOriginal(readOriginal(path), Buffer.from("new"));
  flushed.mock.restore();
  syncBuiltinESMExports();
  assert.equal(flushed.mock.callCount(), 2, "the file and its folder");
  assert.equal(readFileSync(path, "utf8"), "new");
  assert.notEqual(statSync(path).ino, inode, "renamed, not written over");
  assert.deepEqual(readdirSync(base).sort(), ["f", "f.ts-repack-tmp-1"]);
});

test("enable and disable refuse an original that is not the recorded one", (t) => {
  const unit = pyUnit(t);
  const path = join(unit.root, "m.py");
  const recorded = join(unit.dir, "recorded", "source", "m.py");
  const kept = readFileSync(recorded, "utf8");
  writeFileSync(recorded, `${kept}# other\n`);
  refused(unit, "enable", "m.py");
  writeFileSync(recorded, kept);
  enable(unit, "m.py");
  writeFileSync(recorded, `${kept}# other\n`);
  refused(unit, "disable", "m.py");
  writeFileSync(recorded, kept);
  disable(unit, "m.py");
  assert.equal(readFileSync(path, "utf8"), PY_MATH);
});

test("a command killed at any moment leaves the old file or the new one", async (t) => {
  const unit = pyUnit(t);
  const path = join(unit.root, "m.py");
  chmodSync(path, 0o750);
  const old = readFileSync(path);
  const started = Date.now();
  enable(unit, "m.py");
  const whole = Date.now() - started;
  const next = readFileSync(path);
  disable(unit, "m.py");
  for (let step = 0; step < 10; step += 1) {
    const command = readFileSync(path).equals(old) ? "enable" : "disable";
    const child = spawn(process.execPath, [cliPath, command, unit.dir, "--file", "m.py"], { stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const timer = setTimeout(() => child.kill("SIGKILL"), whole * (0.6 + step / 20));
    await exited;
    clearTimeout(timer);
    const now = readFileSync(path);
    assert.ok(now.equals(old) || now.equals(next), `${command} left something else`);
    assert.equal(statSync(path).mode & 0o7777, 0o750);
  }
  if (readFileSync(path).equals(next)) {
    disable(unit, "m.py");
  }
  enable(unit, "m.py");
  assert.deepEqual(readFileSync(path), next);
  assert.deepEqual(readdirSync(unit.root), ["m.py"]);
});
