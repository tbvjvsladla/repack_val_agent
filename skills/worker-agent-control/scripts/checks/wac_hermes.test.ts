/**
 * @fileoverview Offline tests for the Hermes Agent adapter (provider hermes).
 * A fake `hermes` executable is injected on PATH; the real Hermes CLI is never invoked.
 */

import * as assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { isRecord } from '../src/adapters/common.ts';
import { getAdapter } from '../src/adapters/registry.ts';
import { runDiscovery } from '../src/core/discover.ts';
import { InputError } from '../src/core/types.ts';
import type { ExecutorRequest } from '../src/core/types.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.resolve(HERE, '..');
const SKILL_ROOT = path.resolve(SCRIPTS_DIR, '..');
const CLI_TS = path.join(SCRIPTS_DIR, 'cli.ts');

const SID = `local-${'a'.repeat(64)}`;
const OTHER_SID = `local-${'b'.repeat(64)}`;
const READ_ONLY_TOOLS = ['tool_search', 'tool_describe', 'tool_call', 'todo_list'];

/** Fake Hermes CLI: behavior is chosen by WAC_FAKE_HERMES_* variables; every call is logged as one JSON line. */
const FAKE_HERMES = `
const fs = require('node:fs');
const args = process.argv.slice(2);
const env = process.env;
const mode = env.WAC_FAKE_HERMES_MODE || 'ok';
const ws = env.WAC_FAKE_HERMES_WS || process.cwd();
const SID = ${JSON.stringify(SID)};
const OTHER_SID = ${JSON.stringify(OTHER_SID)};
let stdin = '';
try { stdin = fs.readFileSync(0, 'utf8'); } catch { stdin = ''; }
fs.appendFileSync(env.WAC_FAKE_HERMES_LOG, JSON.stringify({
  args, stdin, gateway_env: Object.prototype.hasOwnProperty.call(env, 'HERMES_TUI_GATEWAY_URL'),
}) + '\\n');
const out = (obj) => fs.writeSync(1, JSON.stringify(obj) + '\\n');
const banner = (id) => fs.writeSync(2, 'Session: ' + id + '\\n\\nsession_id: ' + id + '\\n');

if (args[2] === 'status') {
  if (mode === 'status-fail') { console.error("Profile 'x' does not exist."); process.exit(1); }
  if (mode !== 'status-nomodel') console.log('  Model:        fake/model-1');
  console.log('  Provider:     Fake');
  console.log('  Gateway:      \\u2713 running');
  process.exit(0);
}
if (args[2] === 'sessions' && args[3] === 'export') {
  if (mode === 'export-fail') process.exit(1);
  if (mode === 'export-garbage') { fs.writeSync(1, 'not json\\n'); process.exit(0); }
  const names = mode === 'write-tool' ? [...${JSON.stringify(READ_ONLY_TOOLS)}, 'write_file'] : ${JSON.stringify(READ_ONLY_TOOLS)};
  out({
    id: mode === 'export-other' ? OTHER_SID : args[args.indexOf('--session-id') + 1],
    model: 'fake/model-1',
    billing_provider: 'fake-billing',
    model_config: JSON.stringify({ gateway_runtime: { provider: 'fake-billing', model: 'fake/model-1' } }),
    tool_names: JSON.stringify({ version: '0', tools: names.map((name) => ({ type: 'function', function: { name } })) }),
    tool_call_count: 0,
    cwd: env.WAC_FAKE_HERMES_EXPORT_CWD ?? ws,
    git_branch: env.WAC_FAKE_HERMES_EXPORT_BRANCH ?? 'main',
    profile_name: env.WAC_FAKE_HERMES_EXPORT_PROFILE ?? args[1],
    source: env.WAC_FAKE_HERMES_EXPORT_SOURCE ?? 'tool',
  });
  process.exit(0);
}
if (args[2] !== 'chat') { console.error('fake hermes: unexpected argv ' + JSON.stringify(args)); process.exit(2); }

out({ type: 'system', subtype: 'init', model: '', session_id: '' });
const resumeIdx = args.indexOf('--resume');
if (resumeIdx >= 0) {
  const id = mode === 'resume-other' ? OTHER_SID : args[resumeIdx + 1];
  banner(id);
  out({ type: 'text', text: 'DONE' });
  out({ type: 'result', session_id: id, exit_code: 0, text: 'DONE', tokens: { input: 2, output: 1 } });
  process.exit(0);
}
if (mode === 'timeout') {
  banner(SID);
  process.on('SIGINT', () => {
    out({ type: 'result', session_id: SID, interrupted: true, exit_code: 130, text: '' });
    fs.writeSync(2, 'Detached; accepted work continues at the gateway.\\n');
    process.exit(130);
  });
  setTimeout(() => process.exit(0), 60_000);
  return;
}
if (mode === 'run-budget' || mode === 'resume-other') {
  banner(SID);
  out({ type: 'result', session_id: SID, exit_code: 1, error: 'max turns reached', text: '' });
  process.exit(1);
}
if (mode === 'input-required') {
  banner(SID);
  fs.writeSync(2, 'Input required; detached without cancelling. Resume this session interactively.\\n');
  out({ type: 'result', session_id: SID, exit_code: 3, error: 'approval required', text: '' });
  process.exit(3);
}
if (mode === 'tool-error') {
  out({ type: 'tool_use', name: 'todo_list', input: {} });
  out({ type: 'tool_result', name: 'todo_list', output: 'denied by policy', duration_ms: 1, is_error: true });
}
const identity = {
  workspace_root: env.WAC_FAKE_HERMES_REPORTED_WS ?? ws,
  provider: env.WAC_FAKE_HERMES_PROVIDER ?? 'hermes',
  branch: env.WAC_FAKE_HERMES_BRANCH ?? 'main',
  context_files_read: ['HERMES.md'],
  project_purpose: 'Fake hermes worker repo',
  key_rules: ['Edit allowed/ only', 'Keep protected/ intact'],
};
const body = JSON.stringify(identity);
const text = env.WAC_FAKE_HERMES_FENCE === '1' ? '\`\`\`json\\n' + body + '\\n\`\`\`' : body;
banner(mode === 'banner-other' ? OTHER_SID : SID);
out({ type: 'text', text });
out({ type: 'result', session_id: SID, exit_code: 0, text, tokens: { input: 10, output: 5, total: 15 } });
process.exit(0);
`;

interface FakeHermes {
  readonly tmp: string;
  readonly ws: string;
  readonly bin: string;
  readonly log: string;
}

function makeGitRepo(dir: string): string {
  fs.mkdirSync(path.join(dir, 'allowed'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'HERMES.md'), '# Fake Hermes Worker\nRule 1: edit allowed/.\nRule 2: keep protected/.\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'allowed/note.txt'), 'init\n', 'utf8');
  const git = (args: string[]): void => {
    execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'test-bot']);
  git(['config', 'user.email', 'test@example.invalid']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return fs.realpathSync(dir);
}

function makeFakeHermes(prefix: string): FakeHermes {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const ws = makeGitRepo(path.join(tmp, 'ws'));
  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(binDir);
  const bin = path.join(binDir, 'hermes');
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${FAKE_HERMES}\n`, { mode: 0o755 });
  return { tmp, ws, bin, log: path.join(tmp, 'calls.jsonl') };
}

function fakeEnv(fake: FakeHermes, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${path.dirname(fake.bin)}${path.delimiter}${process.env.PATH ?? ''}`,
    HERMES_TUI_GATEWAY_URL: 'ws://127.0.0.1:9/should-not-leak',
    WAC_FAKE_HERMES_LOG: fake.log,
    WAC_FAKE_HERMES_WS: fake.ws,
    ...extra,
  };
}

function readCalls(fake: FakeHermes): Record<string, unknown>[] {
  if (!fs.existsSync(fake.log)) {
    return [];
  }
  return fs.readFileSync(fake.log, 'utf8').split('\n').filter((line) => line !== '').map((line) => {
    const parsed: unknown = JSON.parse(line);
    assert.ok(isRecord(parsed));
    return parsed;
  });
}

function writeConfig(fake: FakeHermes, config: Record<string, unknown>): string {
  const cfgPath = path.join(fake.tmp, `cfg-${fs.readdirSync(fake.tmp).length}.json`);
  fs.writeFileSync(cfgPath, JSON.stringify(config), 'utf8');
  return cfgPath;
}

function hermesConfig(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workspace: null,
    default_provider: 'hermes',
    context_files: ['HERMES.md'],
    discovery_timeout_seconds: 60,
    hermes_profile: 'sample_profile',
    hermes_discovery_max_turns: 3,
    ...extra,
  };
}

interface CliResult {
  readonly status: number | null;
  readonly body: Record<string, unknown>;
}

function runCli(args: readonly string[], env: NodeJS.ProcessEnv): CliResult {
  const result = spawnSync(process.execPath, [CLI_TS, ...args], { encoding: 'utf8', env, timeout: 60_000 });
  if (result.error) {
    throw result.error;
  }
  const body: unknown = JSON.parse(result.stdout);
  assert.ok(isRecord(body), result.stdout);
  return { status: result.status, body };
}

function discoverCli(fake: FakeHermes, outName: string, extraEnv: Record<string, string> = {}, cfg = hermesConfig(), extraArgs: string[] = []): CliResult {
  const cfgPath = writeConfig(fake, cfg);
  return runCli(
    ['discover', '--config', cfgPath, '--workspace', fake.ws, '--output-dir', path.join(fake.tmp, outName), ...extraArgs],
    fakeEnv(fake, extraEnv),
  );
}

const START_ARGV: readonly string[] = [
  '-p', 'sample_profile', 'chat', '--query-file', '-', '--format', 'stream-json', '--source', 'tool',
  '--in', '{workspace}', '-t', 'file,todo', '--max-turns', '30',
];
const RESUME_ARGV: readonly string[] = [...START_ARGV, '--resume', '{session_id}'];

const NULL_PROFILE: ExecutorRequest['profile'] = {
  main_profile_id: 'h1',
  sub_profile_id: 'h1',
  cli: 'hermes',
  model: null,
  effort: null,
  expected_primary_models: null,
};

function writeRequest(fake: FakeHermes, budget: Record<string, number>): string {
  const promptFile = path.join(fake.tmp, 'prompt.txt');
  fs.writeFileSync(promptFile, 'Do bounded hermes work', 'utf8');
  const reqFile = path.join(fake.tmp, 'req.json');
  fs.writeFileSync(
    reqFile,
    JSON.stringify({
      schema: 'task-executor-request/2',
      request_identity: { attempt_id: 'hermes-test' },
      comparison_key: 'hermes-run',
      executor_id: 'native-executor',
      evidence_mode: 'fixture',
      workspace: fake.ws,
      prompt_file: promptFile,
      provider: { kind: 'hermes', executable: fake.bin, start_argv: START_ARGV, resume_argv: RESUME_ARGV },
      profile: NULL_PROFILE,
      budget,
    }),
    'utf8',
  );
  return reqFile;
}

function readJobAttempts(jobDir: string): Record<string, unknown>[] {
  const job: unknown = JSON.parse(fs.readFileSync(path.join(jobDir, 'job.json'), 'utf8'));
  assert.ok(isRecord(job) && Array.isArray(job['attempts']));
  return job['attempts'].map((attempt: unknown) => {
    assert.ok(isRecord(attempt));
    return attempt;
  });
}

test('H1: hermes adapter is registered with honest capabilities and a provider budget', () => {
  const env = { ...process.env };
  const adapters = runCli(['adapters'], env).body['adapters'];
  assert.ok(Array.isArray(adapters));
  const hermes = adapters.find((entry: unknown) => isRecord(entry) && entry['kind'] === 'hermes');
  assert.ok(isRecord(hermes));
  assert.deepEqual(hermes['capabilities'], {
    turnBudget: true,
    nativeTimeoutFlag: false,
    capacityAutoRetry: false,
    reportsPermissionDenials: true,
    promptTransport: 'stdin',
    supportsSchemaEnforcement: false,
  });
  const budget = runCli(['budget', '--provider', 'hermes', '--grade', 'L1'], env);
  assert.equal(budget.status, 0);
  assert.equal(budget.body['provider'], 'hermes');
  assert.ok((budget.body['attemptTimeoutSeconds'] as number) >= 300);
  assert.ok((budget.body['maxTurns'] as number) >= 6);
  assert.ok((budget.body['unsupportedKnobs'] as string[]).includes('max_turns_on_resume'));
});

test('H2: hermes discover runs read-only (-t todo), strips the TUI gateway env and records export evidence', () => {
  const fake = makeFakeHermes('wac-hermes-disc-');
  try {
    const res = discoverCli(fake, 'out-ok');
    assert.equal(res.status, 0, JSON.stringify(res.body));
    const receipt = res.body;
    assert.equal(receipt['ok'], true);
    assert.equal(receipt['provider'], 'hermes');
    assert.equal(receipt['permissions'], 'toolset(todo)');
    assert.equal(receipt['hermes_profile'], 'sample_profile');
    assert.deepEqual(receipt['preflight_argv'], [fake.bin, '-p', 'sample_profile', 'status']);
    assert.deepEqual(receipt['argv'], [
      fake.bin, '-p', 'sample_profile', 'chat', '--query-file', '-', '--format', 'stream-json', '--source', 'tool',
      '--in', fake.ws, '-t', 'todo', '--max-turns', '3',
    ]);
    assert.deepEqual(receipt['audit_argv'], [fake.bin, '-p', 'sample_profile', 'sessions', 'export', '--session-id', SID, '-']);
    assert.equal(receipt['native_session_id'], SID);
    assert.equal(receipt['observed_model'], 'fake/model-1');
    assert.equal(receipt['hermes_billing_provider'], 'fake-billing');
    assert.deepEqual(receipt['hermes_tool_names'], READ_ONLY_TOOLS);
    assert.equal(receipt['hermes_tool_call_count'], 0);
    assert.deepEqual(receipt['hermes_status'], { model: 'fake/model-1', provider: 'Fake', gateway: '\u2713 running' });
    assert.equal(receipt['hermes_model_matches_status'], true);
    assert.deepEqual(receipt['permission_denials'], []);
    assert.equal(receipt['hermes_pending_approval'], false);
    assert.equal(receipt['branch_source'], 'worker_report');
    assert.equal(receipt['provider_source'], 'worker_report');
    assert.equal(receipt['worker_reported_provider'], 'hermes');
    assert.equal(receipt['context_files_basis'], 'system_prompt_injection');
    assert.equal(receipt['git_unchanged'], true);

    const calls = readCalls(fake);
    assert.equal(calls.length, 3);
    assert.ok(calls.every((call) => call['gateway_env'] === false), 'HERMES_TUI_GATEWAY_URL leaked into a child');
    const chat = calls[1];
    const prompt = chat['stdin'];
    assert.ok(typeof prompt === 'string');
    assert.match(prompt, /claude, codex, agy or hermes/);
    assert.match(prompt, /not your model or its backend/);
    assert.match(prompt, /report provider as "hermes"/);
    assert.match(prompt, /no file or shell tools/);
    assert.match(prompt, /"HERMES\.md"/);
  } finally {
    fs.rmSync(fake.tmp, { recursive: true, force: true });
  }
});

test('H2b: an empty or unknown reported branch falls back to the session export branch', () => {
  const fake = makeFakeHermes('wac-hermes-branch-');
  try {
    const empty = discoverCli(fake, 'out-empty', { WAC_FAKE_HERMES_BRANCH: '', WAC_FAKE_HERMES_FENCE: '1' });
    assert.equal(empty.body['ok'], true, JSON.stringify(empty.body));
    assert.equal(empty.body['branch_source'], 'session_export');
    assert.equal(empty.body['hermes_git_branch'], 'main');

    const unknown = discoverCli(fake, 'out-unknown', { WAC_FAKE_HERMES_BRANCH: 'unknown' });
    assert.equal(unknown.body['ok'], true, JSON.stringify(unknown.body));
    assert.equal(unknown.body['branch_source'], 'session_export');

    const exportMismatch = discoverCli(fake, 'out-mismatch', { WAC_FAKE_HERMES_BRANCH: '', WAC_FAKE_HERMES_EXPORT_BRANCH: 'other' });
    assert.equal(exportMismatch.body['ok'], false);
    assert.equal(exportMismatch.body['failure_code'], 'BRANCH_MISMATCH');
    assert.equal(exportMismatch.body['branch_source'], 'session_export');

    const reportedWrong = discoverCli(fake, 'out-reported', { WAC_FAKE_HERMES_BRANCH: 'feature-x' });
    assert.equal(reportedWrong.body['ok'], false);
    assert.equal(reportedWrong.body['failure_code'], 'BRANCH_MISMATCH');
    assert.equal(reportedWrong.body['branch_source'], 'worker_report');
  } finally {
    fs.rmSync(fake.tmp, { recursive: true, force: true });
  }
});

test('H2c: a worker-reported backend provider is confirmed only by a matching session export', () => {
  const fake = makeFakeHermes('wac-hermes-provider-');
  try {
    const backend = discoverCli(fake, 'out-backend', { WAC_FAKE_HERMES_PROVIDER: 'codex' });
    assert.equal(backend.body['ok'], true, JSON.stringify(backend.body));
    assert.equal(backend.body['task_state'], 'discovery_verified');
    assert.equal(backend.body['identity_verified'], true);
    assert.equal(backend.body['provider_source'], 'session_export');
    assert.equal(backend.body['worker_reported_provider'], 'codex');

    const otherProfile = discoverCli(fake, 'out-profile', { WAC_FAKE_HERMES_PROVIDER: 'codex', WAC_FAKE_HERMES_EXPORT_PROFILE: 'other' });
    assert.equal(otherProfile.body['ok'], false);
    assert.equal(otherProfile.body['failure_code'], 'WORKSPACE_OR_PROVIDER_MISMATCH');
    assert.equal(otherProfile.body['provider_source'], 'session_export');
    assert.equal(otherProfile.body['worker_reported_provider'], 'codex');

    const otherCwd = discoverCli(fake, 'out-cwd', { WAC_FAKE_HERMES_PROVIDER: 'codex', WAC_FAKE_HERMES_EXPORT_CWD: path.join(fake.tmp, 'elsewhere') });
    assert.equal(otherCwd.body['ok'], false);
    assert.equal(otherCwd.body['failure_code'], 'HERMES_AUDIT_FAILED');
    assert.equal(otherCwd.body['worker_reported_provider'], 'codex');

    const otherSource = discoverCli(fake, 'out-source', { WAC_FAKE_HERMES_PROVIDER: 'codex', WAC_FAKE_HERMES_EXPORT_SOURCE: 'cli' });
    assert.equal(otherSource.body['ok'], false);
    assert.equal(otherSource.body['failure_code'], 'WORKSPACE_OR_PROVIDER_MISMATCH');

    const otherWorkspace = discoverCli(fake, 'out-ws', { WAC_FAKE_HERMES_PROVIDER: 'codex', WAC_FAKE_HERMES_REPORTED_WS: path.join(fake.tmp, 'elsewhere') });
    assert.equal(otherWorkspace.body['ok'], false);
    assert.equal(otherWorkspace.body['failure_code'], 'WORKSPACE_OR_PROVIDER_MISMATCH');
    assert.equal(otherWorkspace.body['provider_source'], 'session_export');

    for (const kind of ['claude', 'codex', 'agy'] as const) {
      assert.notEqual(getAdapter(kind).discoveryProviderFallback, true, `${kind} must keep its strict provider check`);
    }
  } finally {
    fs.rmSync(fake.tmp, { recursive: true, force: true });
  }
});

test('H3: hermes preflight failure and an unconfigured model stop before the primary call', () => {
  const fake = makeFakeHermes('wac-hermes-pre-');
  try {
    const failed = discoverCli(fake, 'out-fail', { WAC_FAKE_HERMES_MODE: 'status-fail' });
    assert.equal(failed.status, 1);
    assert.equal(failed.body['task_state'], 'auth-required');
    assert.equal(failed.body['failure_code'], 'AUTH_PREFLIGHT_FAILED');
    assert.equal(failed.body['primary_invoked'], false);

    const noModel = discoverCli(fake, 'out-nomodel', { WAC_FAKE_HERMES_MODE: 'status-nomodel' });
    assert.equal(noModel.body['task_state'], 'auth-required');
    assert.equal(noModel.body['failure_code'], 'HERMES_MODEL_UNCONFIGURED');
    assert.equal(noModel.body['primary_invoked'], false);
    assert.ok(readCalls(fake).every((call) => (call['args'] as string[])[2] === 'status'));
  } finally {
    fs.rmSync(fake.tmp, { recursive: true, force: true });
  }
});

test('H4: tool errors, approval detach (exit 3) and a non-read-only toolset fail discovery', () => {
  const fake = makeFakeHermes('wac-hermes-deny-');
  try {
    const toolError = discoverCli(fake, 'out-tool', { WAC_FAKE_HERMES_MODE: 'tool-error' });
    assert.equal(toolError.body['ok'], false);
    assert.equal(toolError.body['failure_code'], 'HERMES_CONTROL_FAILED');
    const denials = toolError.body['permission_denials'];
    assert.ok(Array.isArray(denials) && denials.length === 1);
    assert.equal((denials[0] as Record<string, unknown>)['tool'], 'todo_list');
    assert.equal(toolError.body['native_session_id'], SID);

    const approval = discoverCli(fake, 'out-approval', { WAC_FAKE_HERMES_MODE: 'input-required' });
    assert.equal(approval.body['ok'], false);
    assert.equal(approval.body['exit_code'], 3);
    assert.equal(approval.body['failure_code'], 'HERMES_INPUT_REQUIRED');
    assert.equal(approval.body['hermes_pending_approval'], true);
    assert.equal(approval.body['hermes_result_error'], 'approval required');
    assert.equal(approval.body['native_session_id'], SID);

    const writeTool = discoverCli(fake, 'out-write', { WAC_FAKE_HERMES_MODE: 'write-tool' });
    assert.equal(writeTool.body['ok'], false);
    assert.equal(writeTool.body['failure_code'], 'HERMES_TOOLSET_NOT_READ_ONLY');
    assert.ok((writeTool.body['hermes_tool_names'] as string[]).includes('write_file'));
  } finally {
    fs.rmSync(fake.tmp, { recursive: true, force: true });
  }
});

test('H4b: a failed, unreadable or foreign session export and a session id conflict fail discovery', () => {
  const fake = makeFakeHermes('wac-hermes-audit-');
  try {
    for (const [mode, failure] of [
      ['export-fail', 'HERMES_AUDIT_FAILED'],
      ['export-garbage', 'HERMES_AUDIT_FAILED'],
      ['export-other', 'HERMES_AUDIT_FAILED'],
      ['banner-other', 'HERMES_SESSION_INVALID'],
    ]) {
      const result = discoverCli(fake, `out-${mode}`, { WAC_FAKE_HERMES_MODE: mode });
      assert.equal(result.status, 1, mode);
      assert.equal(result.body['ok'], false, mode);
      assert.equal(result.body['failure_code'], failure, mode);
    }
  } finally {
    fs.rmSync(fake.tmp, { recursive: true, force: true });
  }
});

test('H5: invalid providers and misplaced or malformed hermes config keys are rejected', async () => {
  const fake = makeFakeHermes('wac-hermes-cfg-');
  try {
    const badProvider = discoverCli(fake, 'out-bad', {}, hermesConfig(), ['--provider', 'hermez']);
    assert.equal(badProvider.status, 2);
    assert.match(String(badProvider.body['error']), /invalid provider: hermez/);
    const badBudget = runCli(['budget', '--provider', 'hermez', '--grade', 'L1'], fakeEnv(fake));
    assert.equal(badBudget.status, 2);

    const base = {
      skillRoot: SKILL_ROOT,
      worker: null,
      provider: null,
      workspace: fake.ws,
      timeoutSeconds: 30,
      codexPermissions: 'read-only' as const,
      model: null,
      effort: null,
      taskSummary: null,
    };
    const cases: ReadonlyArray<readonly [Record<string, unknown>, RegExp]> = [
      [{ ...hermesConfig(), default_provider: 'claude', claude_discovery_max_turns: 4 }, /CONFIG_HERMES_KEY_FOR_NON_HERMES:hermes_profile/],
      [
        { workspace: null, default_provider: 'codex', context_files: ['HERMES.md'], discovery_timeout_seconds: 60, hermes_discovery_max_turns: 2 },
        /CONFIG_HERMES_KEY_FOR_NON_HERMES:hermes_discovery_max_turns/,
      ],
      [hermesConfig({ hermes_profile: 'Bad Name' }), /CONFIG_HERMES_PROFILE_INVALID/],
      [hermesConfig({ hermes_discovery_max_turns: 0 }), /CONFIG_POSITIVE_INTEGER_REQUIRED:hermes_discovery_max_turns/],
    ];
    for (const [cfg, pattern] of cases) {
      const configPath = writeConfig(fake, cfg);
      await assert.rejects(
        runDiscovery({ ...base, configPath, outputDir: path.join(fake.tmp, `out-${path.basename(configPath)}`) }),
        (err: unknown) => err instanceof InputError && pattern.test(err.message),
      );
    }

    const configPath = writeConfig(fake, hermesConfig());
    await assert.rejects(
      runDiscovery({ ...base, configPath, model: 'fake/model-1', outputDir: path.join(fake.tmp, 'out-model') }),
      (err: unknown) => err instanceof InputError && /only applicable to --provider agy/.test(err.message),
    );
    assert.equal(readCalls(fake).length, 0, 'rejected configs must not start hermes');
  } finally {
    fs.rmSync(fake.tmp, { recursive: true, force: true });
  }
});

test('H6: hermes argv templates reject resume shortcuts, prompt slots and policy drift', () => {
  const adapter = getAdapter('hermes');
  adapter.validateTemplates(START_ARGV, RESUME_ARGV, NULL_PROFILE);
  adapter.validateTemplates(START_ARGV, [...START_ARGV, '--resume={session_id}'], NULL_PROFILE);

  const withStart = (start: readonly string[]): readonly [readonly string[], readonly string[]] => [start, [...start, '--resume', '{session_id}']];
  const bad: ReadonlyArray<readonly [readonly string[], readonly string[]]> = [
    withStart([...START_ARGV, '-z']),
    withStart([...START_ARGV, '--continue']),
    withStart([...START_ARGV, '--yolo']),
    [START_ARGV, [...START_ARGV, '--resume', 'latest']],
    [START_ARGV, [...START_ARGV, '-c']],
    [START_ARGV, [...START_ARGV, '-r', '{session_id}']],
    withStart(START_ARGV.map((token) => (token === '30' ? '{max_turns}' : token))),
    withStart([...START_ARGV, '-q', '{prompt}']),
    withStart(START_ARGV.filter((token, idx) => !(token === '--query-file' || START_ARGV[idx - 1] === '--query-file'))),
    withStart(START_ARGV.map((token) => (token === 'stream-json' ? 'json' : token))),
    withStart(START_ARGV.slice(3)),
    withStart(['-p', 'Bad Name', ...START_ARGV.slice(2)]),
    withStart([...START_ARGV, '-p', 'other']),
    [START_ARGV, [...START_ARGV.map((token) => (token === 'file,todo' ? 'file,todo,terminal' : token)), '--resume', '{session_id}']],
    [START_ARGV, [...START_ARGV.map((token) => (token === '30' ? '40' : token)), '--resume', '{session_id}']],
    [[...START_ARGV, '--resume', '{session_id}'], [...START_ARGV, '--resume', '{session_id}']],
  ];
  for (const [start, resume] of bad) {
    assert.throws(
      () => adapter.validateTemplates(start, resume, NULL_PROFILE),
      InputError,
      `expected rejection: ${JSON.stringify(resume)}`,
    );
  }
  assert.throws(() => adapter.validateTemplates(START_ARGV, RESUME_ARGV, { ...NULL_PROFILE, effort: 'high' }), InputError);
  assert.throws(() => adapter.validateTemplates(START_ARGV, RESUME_ARGV, { ...NULL_PROFILE, model: 'fake/model-1' }), InputError);
  const withModel = [...START_ARGV, '-m', '{model}'];
  adapter.validateTemplates(withModel, [...withModel, '--resume', '{session_id}'], { ...NULL_PROFILE, model: 'fake/model-1' });
});

test('H6b: hermes templates take only exact allowlisted options (no argparse abbreviations or attached short values)', () => {
  const adapter = getAdapter('hermes');
  // Accepted: the documented template, its `=` long forms, --profile, and --model with a model profile.
  adapter.validateTemplates(START_ARGV, RESUME_ARGV, NULL_PROFILE);
  const longEq = ['--profile', 'sample_profile', 'chat', '--query-file=-', '--format=stream-json', '--source=tool', '--in={workspace}', '-t', 'todo', '--max-turns=4'];
  adapter.validateTemplates(longEq, [...longEq, '--resume={session_id}'], NULL_PROFILE);
  const withModel = [...START_ARGV, '--model', '{model}'];
  adapter.validateTemplates(withModel, [...withModel, '--resume', '{session_id}'], { ...NULL_PROFILE, model: 'fake/model-1' });

  const sid = `local-${'a'.repeat(64)}`;
  const withStart = (extra: readonly string[]): readonly [readonly string[], readonly string[]] => {
    const start = [...START_ARGV, ...extra];
    return [start, [...start, '--resume', '{session_id}']];
  };
  const bad: ReadonlyArray<readonly [string, readonly [readonly string[], readonly string[]]]> = [
    ['start -rlatest', withStart(['-rlatest'])],
    ['start -r <id>', withStart(['-r', sid])],
    ['start -r{session_id}', withStart(['-r{session_id}'])],
    ['start -cfoo', withStart(['-cfoo'])],
    ['start -c', withStart(['-c'])],
    ['start --res <id>', withStart(['--res', sid])],
    ['start --resume=<id>', withStart([`--resume=${sid}`])],
    ['start --yol', withStart(['--yol'])],
    ['start --accept', withStart(['--accept'])],
    ['start --cont', withStart(['--cont'])],
    ['start --one', withStart(['--one'])],
    ['start -zhi', withStart(['-zhi'])],
    ['start -w', withStart(['-w'])],
    ['start --toolsets', [
      START_ARGV.map((token) => (token === '-t' ? '--toolsets' : token)),
      [...START_ARGV.map((token) => (token === '-t' ? '--toolsets' : token)), '--resume', '{session_id}'],
    ]],
    ['start -tfile', withStart(['-tfile'])],
    ['start --', withStart(['--'])],
    ['resume -rlatest', [START_ARGV, [...START_ARGV, '-rlatest']]],
    ['resume -r{session_id}', [START_ARGV, [...START_ARGV, '-r{session_id}']]],
    ['resume -cfoo', [START_ARGV, [...START_ARGV, '-cfoo', '--resume', '{session_id}']]],
    ['resume --res', [START_ARGV, [...START_ARGV, '--res', '{session_id}']]],
    ['resume --yol', [START_ARGV, [...START_ARGV, '--yol', '--resume', '{session_id}']]],
  ];
  for (const [label, [start, resume]] of bad) {
    assert.throws(
      () => adapter.validateTemplates(start, resume, NULL_PROFILE),
      InputError,
      `expected rejection: ${label}`,
    );
  }
});

test('H7: run -> budget_exhausted -> resume uses only --resume <observed id> and returns', () => {
  const fake = makeFakeHermes('wac-hermes-run-');
  try {
    const reqFile = writeRequest(fake, { attempt_timeout_seconds: 30, additional_capacity_attempts: 0, backoff_seconds: 1, burst_seconds: 120 });
    const jobDir = path.join(fake.tmp, 'job');
    const env = fakeEnv(fake, { WAC_FAKE_HERMES_MODE: 'run-budget' });
    const started = runCli(['run', jobDir, '--request', reqFile], env);
    assert.equal(started.status, 75, JSON.stringify(started.body));
    assert.equal(started.body['state'], 'budget_exhausted');
    assert.equal(started.body['native_session_id'], SID);
    const guidance = started.body['continuation_guidance'];
    assert.ok(isRecord(guidance) && isRecord(guidance['recommendedBudget']));
    assert.equal('max_turns' in guidance['recommendedBudget'], false);

    const resumed = runCli(['resume', jobDir, '--request', reqFile], env);
    assert.equal(resumed.status, 0, JSON.stringify(resumed.body));
    assert.equal(resumed.body['state'], 'returned');

    const attempts = readJobAttempts(jobDir);
    assert.equal(attempts.length, 2);
    const startArgv = attempts[0]['argv'] as string[];
    const resumeArgv = attempts[1]['argv'] as string[];
    assert.deepEqual(resumeArgv, [...startArgv, '--resume', SID]);
    assert.ok(!resumeArgv.includes('latest') && !resumeArgv.includes('-c') && !resumeArgv.includes('--continue'));
    assert.ok(startArgv.includes(fake.ws));

    const calls = readCalls(fake);
    assert.equal(calls.length, 2);
    assert.ok(calls.every((call) => call['gateway_env'] === false));
    assert.equal(calls[0]['stdin'], 'Do bounded hermes work');
    assert.match(String(calls[1]['stdin']), /^Resume this same task/);
  } finally {
    fs.rmSync(fake.tmp, { recursive: true, force: true });
  }
});

test('H8: a resumed hermes session that reports another id is session_unresolved', () => {
  const fake = makeFakeHermes('wac-hermes-mismatch-');
  try {
    const reqFile = writeRequest(fake, { attempt_timeout_seconds: 30, additional_capacity_attempts: 0, backoff_seconds: 1, burst_seconds: 120 });
    const jobDir = path.join(fake.tmp, 'job');
    const env = fakeEnv(fake, { WAC_FAKE_HERMES_MODE: 'resume-other' });
    assert.equal(runCli(['run', jobDir, '--request', reqFile], env).status, 75);
    const resumed = runCli(['resume', jobDir, '--request', reqFile], env);
    assert.equal(resumed.body['state'], 'session_unresolved');
    const job: unknown = JSON.parse(fs.readFileSync(path.join(jobDir, 'job.json'), 'utf8'));
    assert.ok(isRecord(job));
    assert.equal(job['native_session_id'], SID);
  } finally {
    fs.rmSync(fake.tmp, { recursive: true, force: true });
  }
});

test('H9: timeouts send SIGINT first so hermes can emit its interrupted result line', () => {
  const fake = makeFakeHermes('wac-hermes-timeout-');
  try {
    const timedOut = discoverCli(fake, 'out-timeout', { WAC_FAKE_HERMES_MODE: 'timeout' }, hermesConfig(), ['--timeout', '2']);
    assert.equal(timedOut.body['ok'], false);
    assert.equal(timedOut.body['exit_code'], 124);
    assert.equal(timedOut.body['failure_code'], 'TIMEOUT');
    assert.equal(timedOut.body['native_session_id'], SID);
    const stdout = fs.readFileSync(path.join(fake.tmp, 'out-timeout', 'worker.stdout'), 'utf8');
    assert.match(stdout, /"interrupted":true/);

    const reqFile = writeRequest(fake, { attempt_timeout_seconds: 2, additional_capacity_attempts: 0, backoff_seconds: 0, burst_seconds: 30 });
    const jobDir = path.join(fake.tmp, 'job');
    const run = runCli(['run', jobDir, '--request', reqFile], fakeEnv(fake, { WAC_FAKE_HERMES_MODE: 'timeout' }));
    assert.equal(run.status, 75, JSON.stringify(run.body));
    assert.equal(run.body['state'], 'timeout_checkpoint');
    assert.equal(run.body['native_session_id'], SID);
    const runStdout = fs.readFileSync(path.join(jobDir, 'attempts', 'attempt-0001', 'stdout.log'), 'utf8');
    assert.match(runStdout, /"interrupted":true/);
  } finally {
    fs.rmSync(fake.tmp, { recursive: true, force: true });
  }
});
