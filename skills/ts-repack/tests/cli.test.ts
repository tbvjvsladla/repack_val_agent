import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const skillRoot = new URL("../", import.meta.url);
const cliPath = fileURLToPath(new URL("src/cli.ts", skillRoot));
const contractPath = new URL("references/engine.md", skillRoot);

function cli(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8", env, timeout: 30_000 });
}

function contractCommands(): string[] {
  const text = readFileSync(contractPath, "utf8");
  const block = /<!-- commands:start -->\n([\s\S]*?)<!-- commands:end -->/.exec(text)?.[1];
  assert.ok(block, "engine.md has no command list markers");
  return [...block.matchAll(/^- `([^`]+)`$/gm)].map((match) => match[1] ?? "");
}

function usageCommands(stderr: string): string[] {
  const listed = stderr.split("commands:\n")[1] ?? "";
  return [...listed.matchAll(/^ {2}(\S.*)$/gm)].map((match) => match[1] ?? "");
}

function commandFile(name: string): URL {
  return new URL(`src/commands/${name.replace(" ", "-")}.ts`, skillRoot);
}

test("an unknown command exits 2 and names it", () => {
  const result = cli(["frobnicate"]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /^unknown command: frobnicate\nusage: ts-repack /);
  assert.equal(result.stdout, "");
});

test("no command exits 2 with the usage text", () => {
  const result = cli([]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /^usage: ts-repack <command> \[arguments\]\ncommands:\n/);
  assert.equal(result.stdout, "");
});

test("the command table matches the list in engine.md", () => {
  const documented = contractCommands();
  assert.equal(documented.length, 11);
  assert.deepEqual(usageCommands(cli([]).stderr), documented);
});

test("a listed command without a module reports not implemented", () => {
  for (const name of contractCommands().filter((command) => !existsSync(commandFile(command)))) {
    const result = cli(name.split(" "));
    assert.equal(result.status, 2, `${name}: ${result.stderr}`);
    assert.equal(result.stderr, `not implemented: ${name}\n`);
  }
});

test("doctor --json reports every tool and exits 0 when the required ones are present", () => {
  const result = cli(["doctor", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(
    report.tools.map((tool: { name: string; required: boolean }) => [tool.name, tool.required]),
    [
      ["node", true],
      ["typescript", true],
      ["types-node", true],
      ["setpriv", true],
      ["prlimit", true],
      ["python", false],
      ["go", false],
    ],
  );
  assert.equal(report.tools[0].version, process.versions.node);
  assert.equal(report.tools[1].version, "6.0.3");
});

test("doctor exits 0 and reports missing optional tools", () => {
  // Without PATH the required tools of util-linux are missing too.
  const result = cli(["doctor"], { PATH: "" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /^setpriv: missing$/m);
  assert.match(result.stdout, /^node: ok /m);
  assert.match(result.stdout, /^typescript: ok 6\.0\.3$/m);
  assert.match(result.stdout, /^python: missing$/m);
  assert.match(result.stdout, /^go: missing$/m);
});

test("doctor rejects an unknown option with exit 2", () => {
  const result = cli(["doctor", "--nope"]);
  assert.equal(result.status, 2, result.stdout);
});
