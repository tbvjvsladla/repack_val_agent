/**
 * @fileoverview Offline lifecycle, signal cancellation, PID liveness, --worker profile routing,
 * and SSH resume/cancel E2E tests for worker-agent-control v2.2.0.
 */

import * as assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { isRecord } from '../src/adapters/common.ts';
import { cancelJob, statusJob } from '../src/core/executor.ts';
import type { ExecutorRequest } from '../src/core/types.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.resolve(HERE, '..');
const CLI_TS = path.join(SCRIPTS_DIR, 'cli.ts');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeGitRepo(dir: string): string {
  fs.mkdirSync(path.join(dir, 'allowed'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Fixture Worker\n', 'utf8');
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

function writeExecutableScript(filePath: string, body: string): string {
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return filePath;
}

function readJsonRecord(filePath: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.ok(isRecord(parsed));
  return parsed;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] ?? '';
    return state !== 'Z' && state !== 'X' && state !== 'x';
  } catch {
    return true;
  }
}

async function waitForCondition(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (check()) {
      return;
    }
    await wait(25);
  }
  assert.fail(`timed out waiting for: ${label}`);
}

test('L1: statusJob reports real PID liveness while child runs and cancelJob terminates the detached process group', async () => {
  const tmp = makeTempDir('wac-l1-cancel-');
  const runnerChildren: Array<ReturnType<typeof spawn>> = [];
  try {
    const ws = makeGitRepo(path.join(tmp, 'ws'));
    const promptFile = path.join(tmp, 'prompt.txt');
    fs.writeFileSync(promptFile, 'Sleep until canceled', 'utf8');

    const sleeperWorker = writeExecutableScript(
      path.join(tmp, 'sleeper-claude'),
      `
      const { spawn } = require('node:child_process');
      // Spawn a grandchild inside the same detached process group to verify whole-group termination.
      const sub = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
      require('node:fs').writeFileSync(${JSON.stringify(path.join(tmp, 'grandchild.pid'))}, String(sub.pid));
      setTimeout(() => {}, 30000);
      `,
    );

    const reqFile = path.join(tmp, 'request.json');
    const request: ExecutorRequest = {
      schema: 'task-executor-request/2',
      request_identity: { attempt_id: 'l1-cancel' },
      comparison_key: 'l1-cancel',
      executor_id: 'native-executor',
      evidence_mode: 'fixture',
      workspace: ws,
      prompt_file: promptFile,
      provider: {
        kind: 'claude',
        executable: sleeperWorker,
        start_argv: ['-p', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
        resume_argv: ['-p', '--resume', '{session_id}', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
      },
      profile: {
        main_profile_id: 'cl',
        sub_profile_id: 'cl',
        cli: 'claude',
        model: null,
        effort: null,
        expected_primary_models: null,
      },
      budget: {
        attempt_timeout_seconds: 30,
        additional_capacity_attempts: 0,
        backoff_seconds: 0,
        burst_seconds: 60,
        max_turns: 6,
      },
    };
    fs.writeFileSync(reqFile, JSON.stringify(request), 'utf8');

    const jobDir = path.join(tmp, 'job');
    const runner = spawn(process.execPath, [CLI_TS, 'run', jobDir, '--request', reqFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    runnerChildren.push(runner);
    const runnerDone = new Promise<number | null>((resolve) => {
      runner.once('close', (code) => {
        resolve(code);
      });
    });

    const grandchildPidPath = path.join(tmp, 'grandchild.pid');
    await waitForCondition(
      () =>
        fs.existsSync(path.join(jobDir, 'job.json')) &&
        fs.existsSync(path.join(jobDir, 'attempts', 'attempt-0001', 'process.json')) &&
        fs.existsSync(grandchildPidPath),
      5_000,
      'sleeper worker and grandchild to start',
    );

    const liveStatus = statusJob(jobDir);
    assert.equal(liveStatus.code, 0);
    assert.equal(liveStatus.body['alive'], true);
    assert.equal(liveStatus.body['group_alive'], true);
    assert.equal(liveStatus.body['locked'], true);
    const childPid = liveStatus.body['pid'];
    assert.ok(typeof childPid === 'number' && childPid > 0);
    const grandchildPid = Number(fs.readFileSync(grandchildPidPath, 'utf8').trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    assert.equal(isPidAlive(grandchildPid), true);

    const cancelRes = await cancelJob(jobDir, 'operator requested stop');
    assert.equal(cancelRes.code, 0);
    assert.equal(cancelRes.body['ok'], true);
    assert.equal(cancelRes.body['state'], 'canceled');
    assert.equal(cancelRes.body['pid'], childPid);
    assert.equal(cancelRes.body['terminated'], true);
    assert.equal(cancelRes.body['alive'], false);
    assert.equal(cancelRes.body['group_alive'], false);
    assert.equal(isPidAlive(childPid), false);
    assert.equal(isPidAlive(grandchildPid), false);

    const runnerExit = await runnerDone;
    assert.equal(runnerExit, 1);

    const afterStatus = statusJob(jobDir);
    assert.equal(afterStatus.body['state'], 'canceled');
    assert.equal(afterStatus.body['alive'], false);
    assert.equal(afterStatus.body['group_alive'], false);
    assert.equal(afterStatus.body['receipt_exists'], true);

    const receipt = readJsonRecord(path.join(jobDir, 'receipt.json'));
    assert.equal(receipt['status'], 'NOT_RUN');
    assert.equal(receipt['state'], 'canceled');
    assert.equal(receipt['note'], 'operator requested stop');
  } finally {
    for (const child of runnerChildren) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited test runner.
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('L2: runJob handles SIGTERM on a running child, kills the process group, and persists canceled state', async () => {
  const tmp = makeTempDir('wac-l2-sigterm-');
  try {
    const ws = makeGitRepo(path.join(tmp, 'ws'));
    const promptFile = path.join(tmp, 'prompt.txt');
    fs.writeFileSync(promptFile, 'Wait for SIGTERM', 'utf8');

    const sleeperWorker = writeExecutableScript(
      path.join(tmp, 'sleeper-sigterm'),
      `
      setTimeout(() => {}, 30000);
      `,
    );

    const reqFile = path.join(tmp, 'request.json');
    fs.writeFileSync(
      reqFile,
      JSON.stringify({
        schema: 'task-executor-request/2',
        request_identity: { attempt_id: 'l2-sigterm' },
        comparison_key: 'l2-sigterm',
        executor_id: 'native-executor',
        evidence_mode: 'fixture',
        workspace: ws,
        prompt_file: promptFile,
        provider: {
          kind: 'claude',
          executable: sleeperWorker,
          start_argv: ['-p', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
          resume_argv: ['-p', '--resume', '{session_id}', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
        },
        profile: {
          main_profile_id: 'cl',
          sub_profile_id: 'cl',
          cli: 'claude',
          model: null,
          effort: null,
          expected_primary_models: null,
        },
        budget: {
          attempt_timeout_seconds: 30,
          additional_capacity_attempts: 0,
          backoff_seconds: 0,
          burst_seconds: 60,
          max_turns: 6,
        },
      } satisfies ExecutorRequest),
      'utf8',
    );

    const jobDir = path.join(tmp, 'job');
    let stdout = '';
    const runner = spawn(process.execPath, [CLI_TS, 'run', jobDir, '--request', reqFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    runner.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      runner.once('close', (code, signal) => {
        resolve({ code, signal });
      });
    });

    const procPath = path.join(jobDir, 'attempts', 'attempt-0001', 'process.json');
    await waitForCondition(() => fs.existsSync(procPath), 5_000, 'process.json creation');
    const procInfo = readJsonRecord(procPath);
    const childPid = procInfo['pid'];
    assert.ok(typeof childPid === 'number' && childPid > 0);
    assert.equal(isPidAlive(childPid), true);

    runner.kill('SIGTERM');
    const exitInfo = await closed;
    assert.equal(exitInfo.code, 1);
    assert.equal(isPidAlive(childPid), false);

    const parsedOut: unknown = JSON.parse(stdout);
    assert.ok(isRecord(parsedOut));
    assert.equal(parsedOut['ok'], false);
    assert.equal(parsedOut['state'], 'canceled');

    const exitJson = readJsonRecord(path.join(jobDir, 'attempts', 'attempt-0001', 'exit.json'));
    assert.equal(exitJson['canceled'], true);

    const job = readJsonRecord(path.join(jobDir, 'job.json'));
    assert.equal(job['state'], 'canceled');
    const receipt = readJsonRecord(path.join(jobDir, 'receipt.json'));
    assert.equal(receipt['status'], 'NOT_RUN');
    assert.equal(receipt['state'], 'canceled');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('L3: run --worker and resume --worker expand {settings}, persist profile audit fields, and reject mismatches fail-closed', () => {
  const tmp = makeTempDir('wac-l3-profile-');
  try {
    const wsA = makeGitRepo(path.join(tmp, 'ws-a'));
    const wsB = makeGitRepo(path.join(tmp, 'ws-b'));
    const settingsFile = path.join(tmp, 'agy-session.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ permissions: { deny: ['mcp(*)'] } }), 'utf8');

    const configPath = path.join(tmp, 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        discovery_timeout_seconds: 60,
        workers: {
          'agy-builder': {
            workspace: wsA,
            default_provider: 'agy',
            context_files: ['AGENTS.md'],
            model: 'gemini-4-neon-low',
            effort: 'low',
            settings: settingsFile,
          },
          'other-worker': {
            workspace: wsB,
            default_provider: 'agy',
            context_files: ['AGENTS.md'],
          },
          'claude-worker': {
            workspace: wsA,
            default_provider: 'claude',
            context_files: ['AGENTS.md'],
          },
        },
      }),
      'utf8',
    );

    const convId = '33333333-3333-4333-8333-333333333333';
    const argvLog = path.join(tmp, 'argv-log.jsonl');
    const fakeAgy = writeExecutableScript(
      path.join(tmp, 'fake-agy'),
      `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + '\\n');
      const isResume = args.includes('--conversation');
      console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convId)}, init: { model: 'gemini-4-neon-low' } }));
      if (!isResume) {
        const question = JSON.stringify({
          worker_status: 'input-required',
          question: { id: 'q-prof', prompt: 'Proceed with profile?', blocking: true },
        });
        console.log(JSON.stringify({
          event: 'result',
          result: { conversation_id: ${JSON.stringify(convId)}, status: 'SUCCESS', response: 'Need approval\\n' + question },
        }));
      } else {
        console.log(JSON.stringify({
          event: 'result',
          result: { conversation_id: ${JSON.stringify(convId)}, status: 'SUCCESS', response: 'PROFILE_RESUME_OK' },
        }));
      }
      `,
    );

    const promptFile = path.join(tmp, 'prompt.txt');
    fs.writeFileSync(promptFile, 'Run with named worker profile', 'utf8');
    const reqFile = path.join(tmp, 'request.json');
    fs.writeFileSync(
      reqFile,
      JSON.stringify({
        schema: 'task-executor-request/2',
        request_identity: { attempt_id: 'l3-profile' },
        comparison_key: 'l3-profile',
        executor_id: 'native-executor',
        evidence_mode: 'fixture',
        workspace: wsA,
        prompt_file: promptFile,
        provider: {
          kind: 'agy',
          executable: fakeAgy,
          start_argv: [
            '-p', '{prompt}', '--model', '{model}', '--effort', '{effort}',
            '--output-format', 'stream-json', '--settings', '{settings}',
          ],
          resume_argv: [
            '-p', '{prompt}', '--conversation', '{session_id}', '--model', '{model}', '--effort', '{effort}',
            '--output-format', 'stream-json', '--settings', '{settings}',
          ],
        },
        profile: {
          main_profile_id: 'agy-1',
          sub_profile_id: 'agy-1',
          cli: 'agy',
          model: 'gemini-4-neon-low',
          effort: 'low',
          expected_primary_models: ['gemini-4-neon-low'],
        },
        budget: {
          attempt_timeout_seconds: 15,
          additional_capacity_attempts: 0,
          backoff_seconds: 0,
          burst_seconds: 60,
        },
      } satisfies ExecutorRequest),
      'utf8',
    );

    const runCli = (args: string[]) => {
      const res = spawnSync(process.execPath, [CLI_TS, ...args], { encoding: 'utf8', timeout: 15_000 });
      if (res.error) throw res.error;
      const body: unknown = JSON.parse(res.stdout);
      assert.ok(isRecord(body));
      return { code: res.status, body };
    };

    // Mismatched workspace profile on run fails closed with exit 2 and creates no job dir.
    const badWsJob = path.join(tmp, 'job-bad-ws');
    const badWs = runCli(['run', badWsJob, '--request', reqFile, '--config', configPath, '--worker', 'other-worker']);
    assert.equal(badWs.code, 2);
    assert.equal(fs.existsSync(badWsJob), false);

    // Mismatched provider profile on run fails closed with exit 2.
    const badProvJob = path.join(tmp, 'job-bad-prov');
    const badProv = runCli(['run', badProvJob, '--request', reqFile, '--config', configPath, '--worker', 'claude-worker']);
    assert.equal(badProv.code, 2);
    assert.equal(fs.existsSync(badProvJob), false);

    // Matching profile starts and hits input_required checkpoint (exit 75).
    const jobDir = path.join(tmp, 'job-ok');
    const started = runCli(['run', jobDir, '--request', reqFile, '--config', configPath, '--worker', 'agy-builder']);
    assert.equal(started.code, 75);
    assert.equal(started.body['state'], 'input_required');

    const jobAfterRun = readJsonRecord(path.join(jobDir, 'job.json'));
    assert.equal(jobAfterRun['profile_applied_on_run'], true);
    assert.equal(jobAfterRun['profile_applied_on_resume'], false);
    assert.equal(jobAfterRun['resumed_with_worker_profile'], null);
    const savedProfile = jobAfterRun['worker_profile'];
    assert.ok(isRecord(savedProfile));
    assert.equal(savedProfile['name'], 'agy-builder');
    assert.equal(savedProfile['workspace'], wsA);
    assert.equal(savedProfile['provider'], 'agy');
    assert.equal(savedProfile['settings'], settingsFile);

    const ansFile = path.join(tmp, 'answer.json');
    fs.writeFileSync(
      ansFile,
      JSON.stringify({
        question_id: 'q-prof',
        question: 'Proceed with profile?',
        answer: 'Yes, proceed.',
        answered_utc: '2026-12-27T13:35:00Z',
        source: 'user',
      }),
      'utf8',
    );

    // Mismatched --worker on resume fails closed with exit 2.
    const badResume = runCli([
      'resume', jobDir, '--request', reqFile, '--config', configPath, '--worker', 'other-worker', '--answer', ansFile,
    ]);
    assert.equal(badResume.code, 2);

    // Matching --worker on resume completes with PASS and records profile on job.json and receipt.json.
    const resumed = runCli([
      'resume', jobDir, '--request', reqFile, '--config', configPath, '--worker', 'agy-builder', '--answer', ansFile,
    ]);
    assert.equal(resumed.code, 0);
    assert.equal(resumed.body['state'], 'returned');

    const jobAfterResume = readJsonRecord(path.join(jobDir, 'job.json'));
    assert.equal(jobAfterResume['profile_applied_on_run'], true);
    assert.equal(jobAfterResume['profile_applied_on_resume'], true);
    assert.equal(jobAfterResume['resumed_with_worker_profile'], 'agy-builder');

    const receipt = readJsonRecord(path.join(jobDir, 'receipt.json'));
    assert.equal(receipt['status'], 'PASS');
    assert.equal(receipt['profile_applied_on_run'], true);
    assert.equal(receipt['profile_applied_on_resume'], true);
    assert.equal(receipt['resumed_with_worker_profile'], 'agy-builder');
    assert.ok(isRecord(receipt['worker_profile']));
    assert.equal(receipt['worker_profile']['name'], 'agy-builder');

    // Verify {settings} was expanded on both start and resume invocations.
    const invocations = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
    assert.equal(invocations.length, 2);
    for (const argv of invocations) {
      assert.equal(argv[argv.indexOf('--settings') + 1], settingsFile);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('L4: ssh-submit -> input_required -> ssh-resume (--answer + --budget-override) resumes the same native_session_id with worker_profile', async () => {
  const tmp = makeTempDir('wac-l4-ssh-resume-');
  try {
    const ws = makeGitRepo(path.join(tmp, 'workspace'));
    const jobs = path.join(tmp, 'jobs');
    fs.mkdirSync(jobs);
    const intentDir = path.join(tmp, 'intent');
    const receiverConfig = path.join(tmp, 'receiver.json');
    const controllerConfig = path.join(tmp, 'controller.json');
    const promptFile = path.join(tmp, 'prompt.txt');
    const reqFile = path.join(tmp, 'request.json');
    const sessionId = '44444444-4444-4444-8444-444444444444';
    const argvLog = path.join(tmp, 'remote-argv.jsonl');

    const fakeClaude = writeExecutableScript(
      path.join(tmp, 'fake-claude-ssh'),
      `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const stdin = fs.readFileSync(0, 'utf8');
      fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ args, stdin }) + '\\n');
      const resumeIdx = args.indexOf('--resume');
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(sessionId)}, model: 'fixture-sonnet' }));
      if (resumeIdx === -1) {
        const q = JSON.stringify({
          worker_status: 'input-required',
          question: { id: 'q-ssh-1', prompt: 'Approve remote step?', blocking: true },
        });
        console.log(JSON.stringify({
          type: 'result', subtype: 'success', is_error: false, session_id: ${JSON.stringify(sessionId)},
          result: 'Waiting for user\\n' + q,
        }));
      } else {
        const resumedSid = args[resumeIdx + 1];
        if (resumedSid !== ${JSON.stringify(sessionId)}) {
          console.error('session id mismatch: ' + resumedSid);
          process.exit(1);
        }
        console.log(JSON.stringify({
          type: 'result', subtype: 'success', is_error: false, session_id: ${JSON.stringify(sessionId)},
          result: 'REMOTE_SSH_RESUME_DONE',
        }));
      }
      `,
    );

    // Local mock `ssh` binary forwarding the remote command over /bin/sh.
    writeExecutableScript(
      path.join(tmp, 'ssh'),
      `
      const fs = require('node:fs');
      const { spawnSync } = require('node:child_process');
      const remote = process.argv.at(-1);
      const child = spawnSync('/bin/sh', ['-c', remote], {
        input: fs.readFileSync(0),
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      if (child.error) throw child.error;
      if (child.status !== 0) {
        process.stderr.write(child.stderr || child.stdout);
        process.exit(child.status ?? 255);
      }
      process.stdout.write(child.stdout);
      `,
    );

    fs.writeFileSync(
      controllerConfig,
      JSON.stringify({
        workers: {
          'remote-claude': {
            workspace: ws,
            default_provider: 'claude',
            context_files: ['AGENTS.md'],
            ssh: {
              alias: 'local-fixture',
              node: process.execPath,
              cli: CLI_TS,
              config: receiverConfig,
            },
          },
          'other-remote': {
            workspace: ws,
            default_provider: 'claude',
            context_files: ['AGENTS.md'],
            ssh: {
              alias: 'local-fixture',
              node: process.execPath,
              cli: CLI_TS,
              config: receiverConfig,
            },
          },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      receiverConfig,
      JSON.stringify({
        ssh_receiver: {
          worker_id: 'remote-claude',
          job_root: jobs,
          workspace: ws,
          provider: 'claude',
          executable: fakeClaude,
        },
      }),
      'utf8',
    );
    fs.writeFileSync(promptFile, 'Ask one question then finish on resume', 'utf8');
    fs.writeFileSync(
      reqFile,
      JSON.stringify({
        schema: 'task-executor-request/2',
        request_identity: { attempt_id: 'l4-ssh-resume' },
        comparison_key: 'l4-ssh-resume',
        executor_id: 'native-executor',
        evidence_mode: 'fixture',
        workspace: ws,
        prompt_file: promptFile,
        provider: {
          kind: 'claude',
          executable: fakeClaude,
          start_argv: ['-p', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
          resume_argv: ['-p', '--resume', '{session_id}', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
        },
        profile: {
          main_profile_id: 'cl',
          sub_profile_id: 'cl',
          cli: 'claude',
          model: null,
          effort: null,
          expected_primary_models: ['fixture-sonnet'],
        },
        budget: {
          attempt_timeout_seconds: 15,
          additional_capacity_attempts: 0,
          backoff_seconds: 0,
          burst_seconds: 60,
          max_turns: 6,
        },
      } satisfies ExecutorRequest),
      'utf8',
    );

    const callSshCli = (args: string[]) => {
      const res = spawnSync(process.execPath, [CLI_TS, ...args, '--config', controllerConfig], {
        encoding: 'utf8',
        timeout: 20_000,
        env: { ...process.env, PATH: `${tmp}${path.delimiter}${process.env.PATH ?? ''}` },
      });
      if (res.error) throw res.error;
      const body: unknown = JSON.parse(res.stdout);
      assert.ok(isRecord(body));
      return { code: res.status, body };
    };

    const submit = callSshCli(['ssh-submit', intentDir, '--worker', 'remote-claude', '--request', reqFile]);
    assert.equal(submit.code, 0);
    const jobId = submit.body['job_id'];
    assert.ok(typeof jobId === 'string');

    let checkpoint = callSshCli(['ssh-lookup', intentDir]);
    const waitCheckpointDeadline = performance.now() + 8_000;
    while (checkpoint.body['status'] !== 'finished' && performance.now() < waitCheckpointDeadline) {
      await wait(25);
      checkpoint = callSshCli(['ssh-lookup', intentDir]);
    }
    assert.equal(checkpoint.body['status'], 'finished');
    const cpResult = checkpoint.body['result'];
    assert.ok(isRecord(cpResult) && isRecord(cpResult['body']));
    assert.equal(cpResult['code'], 75);
    assert.equal(cpResult['body']['state'], 'input_required');
    assert.equal(cpResult['body']['native_session_id'], sessionId);

    const ansFile = path.join(tmp, 'ssh-answer.json');
    fs.writeFileSync(
      ansFile,
      JSON.stringify({
        question_id: 'q-ssh-1',
        question: 'Approve remote step?',
        answer: 'Approved for fixture step.',
        answered_utc: '2026-12-27T13:40:00Z',
        source: 'user',
      }),
      'utf8',
    );

    // Mismatched --worker on ssh-resume fails closed with exit 2.
    const badWorker = callSshCli([
      'ssh-resume', intentDir, '--worker', 'other-remote', '--answer', ansFile,
    ]);
    assert.equal(badWorker.code, 2);

    // Resume over SSH with --worker, --answer, and --budget-override.
    const overrideJson = JSON.stringify({ max_turns: 14, reason: 'allow extra turns on remote resume' });
    const resumed = callSshCli([
      'ssh-resume', intentDir, '--worker', 'remote-claude', '--answer', ansFile, '--budget-override', overrideJson,
    ]);
    assert.equal(resumed.code, 0);
    assert.ok(['accepted', 'running', 'finished'].includes(String(resumed.body['status'])));

    let finalReply = resumed;
    const waitFinishDeadline = performance.now() + 8_000;
    while (finalReply.body['status'] !== 'finished' && performance.now() < waitFinishDeadline) {
      await wait(25);
      finalReply = callSshCli(['ssh-lookup', intentDir]);
    }
    assert.equal(finalReply.body['status'], 'finished');
    const finalResult = finalReply.body['result'];
    assert.ok(isRecord(finalResult) && isRecord(finalResult['body']));
    assert.equal(finalResult['code'], 0);
    assert.equal(finalResult['body']['state'], 'returned');
    const evidence = finalReply.body['evidence'];
    assert.ok(isRecord(evidence));
    assert.equal(evidence['answer'], 'REMOTE_SSH_RESUME_DONE');

    const remoteJob = readJsonRecord(path.join(jobs, jobId, 'executor', 'job.json'));
    assert.equal(remoteJob['native_session_id'], sessionId);
    assert.equal(remoteJob['profile_applied_on_run'], true);
    assert.equal(remoteJob['profile_applied_on_resume'], true);
    assert.equal(remoteJob['resumed_with_worker_profile'], 'remote-claude');
    const remoteReceipt = readJsonRecord(path.join(jobs, jobId, 'executor', 'receipt.json'));
    assert.equal(remoteReceipt['status'], 'PASS');
    assert.equal(remoteReceipt['native_session_id'], sessionId);
    assert.equal(remoteReceipt['answers_recorded'], 1);
    assert.equal(remoteReceipt['answers_delivered'], 1);
    assert.equal(remoteReceipt['profile_applied_on_run'], true);
    assert.equal(remoteReceipt['profile_applied_on_resume'], true);
    assert.equal(remoteReceipt['resumed_with_worker_profile'], 'remote-claude');
    assert.ok(isRecord(remoteReceipt['worker_profile']));
    assert.equal(remoteReceipt['worker_profile']['name'], 'remote-claude');

    const calls = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { args: string[]; stdin: string });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].args[calls[1].args.indexOf('--resume') + 1], sessionId);
    assert.equal(calls[1].args[calls[1].args.indexOf('--max-turns') + 1], '14');
    assert.match(calls[1].stdin, /Approved for fixture step\./);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('L5: ssh-submit long-running worker -> ssh-cancel terminates the remote child process group', async () => {
  const tmp = makeTempDir('wac-l5-ssh-cancel-');
  try {
    const ws = makeGitRepo(path.join(tmp, 'workspace'));
    const jobs = path.join(tmp, 'jobs');
    fs.mkdirSync(jobs);
    const intentDir = path.join(tmp, 'intent');
    const receiverConfig = path.join(tmp, 'receiver.json');
    const controllerConfig = path.join(tmp, 'controller.json');
    const promptFile = path.join(tmp, 'prompt.txt');
    const reqFile = path.join(tmp, 'request.json');

    const longRunningWorker = writeExecutableScript(
      path.join(tmp, 'fake-claude-long'),
      `
      setTimeout(() => {}, 30000);
      `,
    );

    writeExecutableScript(
      path.join(tmp, 'ssh'),
      `
      const fs = require('node:fs');
      const { spawnSync } = require('node:child_process');
      const remote = process.argv.at(-1);
      const child = spawnSync('/bin/sh', ['-c', remote], {
        input: fs.readFileSync(0),
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      if (child.error) throw child.error;
      if (child.status !== 0) {
        process.stderr.write(child.stderr || child.stdout);
        process.exit(child.status ?? 255);
      }
      process.stdout.write(child.stdout);
      `,
    );

    fs.writeFileSync(
      controllerConfig,
      JSON.stringify({
        workers: {
          'remote-cancel': {
            workspace: ws,
            default_provider: 'claude',
            context_files: ['AGENTS.md'],
            ssh: {
              alias: 'local-fixture',
              node: process.execPath,
              cli: CLI_TS,
              config: receiverConfig,
            },
          },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      receiverConfig,
      JSON.stringify({
        ssh_receiver: {
          worker_id: 'remote-cancel',
          job_root: jobs,
          workspace: ws,
          provider: 'claude',
          executable: longRunningWorker,
        },
      }),
      'utf8',
    );
    fs.writeFileSync(promptFile, 'Long running remote job', 'utf8');
    fs.writeFileSync(
      reqFile,
      JSON.stringify({
        schema: 'task-executor-request/2',
        request_identity: { attempt_id: 'l5-ssh-cancel' },
        comparison_key: 'l5-ssh-cancel',
        executor_id: 'native-executor',
        evidence_mode: 'fixture',
        workspace: ws,
        prompt_file: promptFile,
        provider: {
          kind: 'claude',
          executable: longRunningWorker,
          start_argv: ['-p', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
          resume_argv: ['-p', '--resume', '{session_id}', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
        },
        profile: {
          main_profile_id: 'cl',
          sub_profile_id: 'cl',
          cli: 'claude',
          model: null,
          effort: null,
          expected_primary_models: null,
        },
        budget: {
          attempt_timeout_seconds: 30,
          additional_capacity_attempts: 0,
          backoff_seconds: 0,
          burst_seconds: 60,
          max_turns: 6,
        },
      } satisfies ExecutorRequest),
      'utf8',
    );

    const callSshCli = (args: string[]) => {
      const res = spawnSync(process.execPath, [CLI_TS, ...args, '--config', controllerConfig], {
        encoding: 'utf8',
        timeout: 20_000,
        env: { ...process.env, PATH: `${tmp}${path.delimiter}${process.env.PATH ?? ''}` },
      });
      if (res.error) throw res.error;
      const body: unknown = JSON.parse(res.stdout);
      assert.ok(isRecord(body));
      return { code: res.status, body };
    };

    const submitted = callSshCli(['ssh-submit', intentDir, '--worker', 'remote-cancel', '--request', reqFile]);
    assert.equal(submitted.code, 0);
    const jobId = submitted.body['job_id'];
    assert.ok(typeof jobId === 'string');

    const remoteExecutorDir = path.join(jobs, jobId, 'executor');
    await waitForCondition(
      () =>
        fs.existsSync(path.join(remoteExecutorDir, 'job.json')) &&
        fs.existsSync(path.join(remoteExecutorDir, 'attempts', 'attempt-0001', 'process.json')),
      5_000,
      'remote long-running child to start',
    );

    const beforeStatus = statusJob(remoteExecutorDir);
    assert.equal(beforeStatus.body['alive'], true);
    const remotePid = beforeStatus.body['pid'];
    assert.ok(typeof remotePid === 'number' && remotePid > 0);

    const canceled = callSshCli(['ssh-cancel', intentDir, '--note', 'cancel remote fixture']);
    assert.equal(canceled.code, 0);
    assert.equal(canceled.body['ok'], true);
    assert.equal(canceled.body['schema'], 'worker-ssh-cancel/1');
    assert.equal(canceled.body['worker_id'], 'remote-cancel');
    assert.equal(canceled.body['job_id'], jobId);
    assert.equal(canceled.body['status'], 'canceled');
    assert.equal(canceled.body['pid'], remotePid);
    assert.equal(canceled.body['terminated'], true);
    assert.equal(canceled.body['alive'], false);
    assert.equal(canceled.body['group_alive'], false);
    assert.equal(isPidAlive(remotePid), false);

    const afterLookup = callSshCli(['ssh-lookup', intentDir]);
    assert.equal(afterLookup.code, 0);
    assert.equal(afterLookup.body['status'], 'finished');
    const lookupResult = afterLookup.body['result'];
    assert.ok(isRecord(lookupResult) && isRecord(lookupResult['body']));
    assert.equal(lookupResult['body']['state'], 'canceled');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('B1: cancelJob refuses already-terminal PASS jobs with exit 3 without modifying job.json or receipt.json, and is idempotent on canceled jobs', async () => {
  const tmp = makeTempDir('wac-b1-terminal-cancel-');
  try {
    const ws = makeGitRepo(path.join(tmp, 'ws'));
    const promptFile = path.join(tmp, 'prompt.txt');
    fs.writeFileSync(promptFile, 'Complete immediately', 'utf8');
    const sessionId = '55555555-5555-4555-8555-555555555555';

    const quickClaude = writeExecutableScript(
      path.join(tmp, 'quick-claude'),
      `
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(sessionId)}, model: 'fixture-sonnet' }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: ${JSON.stringify(sessionId)}, result: 'ALL_DONE' }));
      `,
    );

    const reqFile = path.join(tmp, 'request.json');
    fs.writeFileSync(
      reqFile,
      JSON.stringify({
        schema: 'task-executor-request/2',
        request_identity: { attempt_id: 'b1-pass' },
        comparison_key: 'b1-pass',
        executor_id: 'native-executor',
        evidence_mode: 'fixture',
        workspace: ws,
        prompt_file: promptFile,
        provider: {
          kind: 'claude',
          executable: quickClaude,
          start_argv: ['-p', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
          resume_argv: ['-p', '--resume', '{session_id}', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
        },
        profile: {
          main_profile_id: 'cl',
          sub_profile_id: 'cl',
          cli: 'claude',
          model: null,
          effort: null,
          expected_primary_models: ['fixture-sonnet'],
        },
        budget: {
          attempt_timeout_seconds: 15,
          additional_capacity_attempts: 0,
          backoff_seconds: 0,
          burst_seconds: 60,
          max_turns: 4,
        },
      } satisfies ExecutorRequest),
      'utf8',
    );

    const jobDir = path.join(tmp, 'job-pass');
    const runRes = spawnSync(process.execPath, [CLI_TS, 'run', jobDir, '--request', reqFile], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(runRes.status, 0);

    const jobBefore = fs.readFileSync(path.join(jobDir, 'job.json'), 'utf8');
    const receiptBefore = fs.readFileSync(path.join(jobDir, 'receipt.json'), 'utf8');

    const cancelCli = spawnSync(process.execPath, [CLI_TS, 'cancel', jobDir, '--note', 'late cancel'], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(cancelCli.status, 3);
    const cancelBody: unknown = JSON.parse(cancelCli.stdout);
    assert.ok(isRecord(cancelBody));
    assert.equal(cancelBody['ok'], false);
    assert.equal(cancelBody['state'], 'returned');
    assert.equal(cancelBody['reason'], 'cannot cancel an already-terminal job');
    assert.ok(isRecord(cancelBody['receipt']));
    assert.equal(cancelBody['receipt']['status'], 'PASS');

    // Exact byte-for-byte preservation of job.json and receipt.json.
    assert.equal(fs.readFileSync(path.join(jobDir, 'job.json'), 'utf8'), jobBefore);
    assert.equal(fs.readFileSync(path.join(jobDir, 'receipt.json'), 'utf8'), receiptBefore);
    assert.equal(fs.existsSync(path.join(jobDir, 'cancel-request.json')), false);

    // Also verify idempotent cancel on an already-canceled job returns exit 0 + already_terminal: true.
    const canceledDir = path.join(tmp, 'job-canceled');
    const questionClaude = writeExecutableScript(
      path.join(tmp, 'question-claude'),
      `
      const q = JSON.stringify({ worker_status: 'input-required', question: { id: 'q-b1', prompt: 'Wait?', blocking: true } });
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(sessionId)}, model: 'fixture-sonnet' }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: ${JSON.stringify(sessionId)}, result: 'Hold\\n' + q }));
      `,
    );
    const qReqFile = path.join(tmp, 'q-request.json');
    const parsedReq = readJsonRecord(reqFile);
    const prov = parsedReq['provider'];
    assert.ok(isRecord(prov));
    fs.writeFileSync(qReqFile, JSON.stringify({ ...parsedReq, provider: { ...prov, executable: questionClaude } }), 'utf8');
    const qRun = spawnSync(process.execPath, [CLI_TS, 'run', canceledDir, '--request', qReqFile], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(qRun.status, 75);

    const firstCancel = await cancelJob(canceledDir, 'initial stop');
    assert.equal(firstCancel.code, 0);
    assert.equal(firstCancel.body['state'], 'canceled');
    const canceledReceiptBefore = fs.readFileSync(path.join(canceledDir, 'receipt.json'), 'utf8');

    const secondCancel = await cancelJob(canceledDir, 'repeat stop');
    assert.equal(secondCancel.code, 0);
    assert.equal(secondCancel.body['ok'], true);
    assert.equal(secondCancel.body['state'], 'canceled');
    assert.equal(secondCancel.body['already_terminal'], true);
    assert.equal(secondCancel.body['terminated'], false);
    assert.equal(fs.readFileSync(path.join(canceledDir, 'receipt.json'), 'utf8'), canceledReceiptBefore);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('B2: ssh-cancel on an exit-75 checkpoint updates result.json for ssh-lookup, and refuses already-terminal PASS jobs without overwriting result.json', async () => {
  const tmp = makeTempDir('wac-b2-ssh-cancel-open-');
  try {
    const ws = makeGitRepo(path.join(tmp, 'workspace'));
    const jobs = path.join(tmp, 'jobs');
    fs.mkdirSync(jobs);
    const receiverConfig = path.join(tmp, 'receiver.json');
    const controllerConfig = path.join(tmp, 'controller.json');
    const promptFile = path.join(tmp, 'prompt.txt');
    const sessionId = '66666666-6666-4666-8666-666666666666';
    const modeFile = path.join(tmp, 'worker-mode.txt');
    fs.writeFileSync(modeFile, 'checkpoint', 'utf8');

    const switchableClaude = writeExecutableScript(
      path.join(tmp, 'switchable-claude'),
      `
      const fs = require('node:fs');
      const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(sessionId)}, model: 'fixture-sonnet' }));
      if (mode === 'checkpoint') {
        const q = JSON.stringify({ worker_status: 'input-required', question: { id: 'q-b2', prompt: 'Continue?', blocking: true } });
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: ${JSON.stringify(sessionId)}, result: 'Need input\\n' + q }));
      } else {
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: ${JSON.stringify(sessionId)}, result: 'TERMINAL_PASS' }));
      }
      `,
    );

    writeExecutableScript(
      path.join(tmp, 'ssh'),
      `
      const fs = require('node:fs');
      const { spawnSync } = require('node:child_process');
      const remote = process.argv.at(-1);
      const child = spawnSync('/bin/sh', ['-c', remote], {
        input: fs.readFileSync(0),
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      if (child.error) throw child.error;
      if (child.status !== 0) {
        process.stderr.write(child.stderr || child.stdout);
        process.exit(child.status ?? 255);
      }
      process.stdout.write(child.stdout);
      `,
    );

    fs.writeFileSync(
      controllerConfig,
      JSON.stringify({
        workers: {
          'remote-b2': {
            workspace: ws,
            default_provider: 'claude',
            context_files: ['AGENTS.md'],
            ssh: {
              alias: 'local-fixture',
              node: process.execPath,
              cli: CLI_TS,
              config: receiverConfig,
            },
          },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      receiverConfig,
      JSON.stringify({
        ssh_receiver: {
          worker_id: 'remote-b2',
          job_root: jobs,
          workspace: ws,
          provider: 'claude',
          executable: switchableClaude,
        },
      }),
      'utf8',
    );
    fs.writeFileSync(promptFile, 'Checkpoint then cancel', 'utf8');
    const reqFile = path.join(tmp, 'request.json');
    fs.writeFileSync(
      reqFile,
      JSON.stringify({
        schema: 'task-executor-request/2',
        request_identity: { attempt_id: 'b2-open' },
        comparison_key: 'b2-open',
        executor_id: 'native-executor',
        evidence_mode: 'fixture',
        workspace: ws,
        prompt_file: promptFile,
        provider: {
          kind: 'claude',
          executable: switchableClaude,
          start_argv: ['-p', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
          resume_argv: ['-p', '--resume', '{session_id}', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
        },
        profile: {
          main_profile_id: 'cl',
          sub_profile_id: 'cl',
          cli: 'claude',
          model: null,
          effort: null,
          expected_primary_models: ['fixture-sonnet'],
        },
        budget: {
          attempt_timeout_seconds: 15,
          additional_capacity_attempts: 0,
          backoff_seconds: 0,
          burst_seconds: 60,
          max_turns: 4,
        },
      } satisfies ExecutorRequest),
      'utf8',
    );

    const callSshCli = (args: string[]) => {
      const res = spawnSync(process.execPath, [CLI_TS, ...args, '--config', controllerConfig], {
        encoding: 'utf8',
        timeout: 20_000,
        env: { ...process.env, PATH: `${tmp}${path.delimiter}${process.env.PATH ?? ''}` },
      });
      if (res.error) throw res.error;
      const body: unknown = JSON.parse(res.stdout);
      assert.ok(isRecord(body));
      return { code: res.status, body };
    };

    // Part 1: Submit checkpoint job -> wait for exit-75 result.json -> ssh-cancel -> ssh-lookup sees canceled.
    const intentOpen = path.join(tmp, 'intent-open');
    const subOpen = callSshCli(['ssh-submit', intentOpen, '--worker', 'remote-b2', '--request', reqFile]);
    assert.equal(subOpen.code, 0);
    const openJobId = subOpen.body['job_id'];
    assert.ok(typeof openJobId === 'string');

    let cpLookup = callSshCli(['ssh-lookup', intentOpen]);
    const cpDeadline = performance.now() + 8_000;
    while (cpLookup.body['status'] !== 'finished' && performance.now() < cpDeadline) {
      await wait(25);
      cpLookup = callSshCli(['ssh-lookup', intentOpen]);
    }
    assert.equal(cpLookup.body['status'], 'finished');
    assert.ok(isRecord(cpLookup.body['result']));
    assert.equal(cpLookup.body['result']['code'], 75);

    const cancelOpen = callSshCli(['ssh-cancel', intentOpen, '--note', 'cancel open checkpoint']);
    assert.equal(cancelOpen.code, 0);
    assert.equal(cancelOpen.body['ok'], true);
    assert.equal(cancelOpen.body['status'], 'canceled');
    assert.equal(fs.existsSync(path.join(jobs, openJobId, 'result-prev-cancel.json')), true);

    const afterCancelLookup = callSshCli(['ssh-lookup', intentOpen]);
    assert.equal(afterCancelLookup.code, 0);
    assert.equal(afterCancelLookup.body['status'], 'finished');
    const canceledResult = afterCancelLookup.body['result'];
    assert.ok(isRecord(canceledResult) && isRecord(canceledResult['body']));
    assert.equal(canceledResult['code'], 1);
    assert.equal(canceledResult['body']['ok'], false);
    assert.equal(canceledResult['body']['state'], 'canceled');
    assert.ok(isRecord(canceledResult['body']['receipt']));
    assert.equal(canceledResult['body']['receipt']['status'], 'NOT_RUN');

    // Part 2: Submit PASS job -> wait for exit-0 result.json -> ssh-cancel returns exit 3 & status already_terminal.
    fs.writeFileSync(modeFile, 'pass', 'utf8');
    const intentPass = path.join(tmp, 'intent-pass');
    const subPass = callSshCli(['ssh-submit', intentPass, '--worker', 'remote-b2', '--request', reqFile]);
    assert.equal(subPass.code, 0);
    const passJobId = subPass.body['job_id'];
    assert.ok(typeof passJobId === 'string');

    let passLookup = callSshCli(['ssh-lookup', intentPass]);
    const passDeadline = performance.now() + 8_000;
    while (passLookup.body['status'] !== 'finished' && performance.now() < passDeadline) {
      await wait(25);
      passLookup = callSshCli(['ssh-lookup', intentPass]);
    }
    assert.equal(passLookup.body['status'], 'finished');
    const passResultPath = path.join(jobs, passJobId, 'result.json');
    const passResultBefore = fs.readFileSync(passResultPath, 'utf8');

    const cancelPass = callSshCli(['ssh-cancel', intentPass, '--note', 'cannot cancel pass']);
    assert.equal(cancelPass.code, 3);
    assert.equal(cancelPass.body['ok'], false);
    assert.equal(cancelPass.body['status'], 'already_terminal');
    assert.equal(cancelPass.body['state'], 'returned');
    assert.equal(fs.readFileSync(passResultPath, 'utf8'), passResultBefore);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('B3: cancelJob during 5s capacity backoff interrupts sleep promptly without spawning attempt 2 or lockless corruption', async () => {
  const tmp = makeTempDir('wac-b3-backoff-cancel-');
  const runnerChildren: Array<ReturnType<typeof spawn>> = [];
  try {
    const ws = makeGitRepo(path.join(tmp, 'ws'));
    const promptFile = path.join(tmp, 'prompt.txt');
    fs.writeFileSync(promptFile, 'Hit capacity on attempt 1 then sleep in backoff', 'utf8');
    const threadId = '77777777-7777-4777-8777-777777777777';
    const spawnCountFile = path.join(tmp, 'spawn-count.txt');
    fs.writeFileSync(spawnCountFile, '0', 'utf8');

    const capacityCodex = writeExecutableScript(
      path.join(tmp, 'fake-codex-capacity'),
      `
      const fs = require('node:fs');
      const count = Number(fs.readFileSync(${JSON.stringify(spawnCountFile)}, 'utf8').trim()) + 1;
      fs.writeFileSync(${JSON.stringify(spawnCountFile)}, String(count), 'utf8');
      console.log(JSON.stringify({ type: 'thread.started', thread_id: ${JSON.stringify(threadId)}, model: 'gpt-5-codex' }));
      console.log(JSON.stringify({
        type: 'turn.failed',
        error: { message: 'Selected model is at capacity. Please try a different model.' },
      }));
      process.exit(1);
      `,
    );

    const reqFile = path.join(tmp, 'request.json');
    fs.writeFileSync(
      reqFile,
      JSON.stringify({
        schema: 'task-executor-request/2',
        request_identity: { attempt_id: 'b3-backoff' },
        comparison_key: 'b3-backoff',
        executor_id: 'native-executor',
        evidence_mode: 'fixture',
        workspace: ws,
        prompt_file: promptFile,
        provider: {
          kind: 'codex',
          executable: capacityCodex,
          start_argv: ['exec', '--json', '-m', '{model}', '-c', 'model_reasoning_effort={effort_json}', '-o', '{final_file}', '-'],
          resume_argv: ['exec', 'resume', '{session_id}', '--json', '-m', '{model}', '-c', 'model_reasoning_effort={effort_json}', '-o', '{final_file}', '-'],
        },
        profile: {
          main_profile_id: 'cx',
          sub_profile_id: 'cx',
          cli: 'codex',
          model: 'gpt-5-codex',
          effort: 'medium',
          expected_primary_models: ['gpt-5-codex'],
        },
        budget: {
          attempt_timeout_seconds: 15,
          additional_capacity_attempts: 1,
          backoff_seconds: 5,
          burst_seconds: 60,
        },
      } satisfies ExecutorRequest),
      'utf8',
    );

    const jobDir = path.join(tmp, 'job-backoff');
    const runner = spawn(process.execPath, [CLI_TS, 'run', jobDir, '--request', reqFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    runnerChildren.push(runner);
    const runnerDone = new Promise<number | null>((resolve) => {
      runner.once('close', (code) => {
        resolve(code);
      });
    });

    // Wait until attempt 1 has exited (so runBurst is now inside the 5s capacity backoff sleep holding .lock).
    await waitForCondition(
      () =>
        fs.existsSync(path.join(jobDir, 'attempts', 'attempt-0001', 'exit.json')) &&
        fs.existsSync(path.join(jobDir, '.lock')),
      5_000,
      'attempt 1 exit and backoff start',
    );

    const cancelStarted = performance.now();
    const cancelRes = await cancelJob(jobDir, 'cancel during backoff');
    const elapsedMs = performance.now() - cancelStarted;

    assert.equal(cancelRes.code, 0);
    assert.equal(cancelRes.body['ok'], true);
    assert.equal(cancelRes.body['state'], 'canceled');
    assert.ok(elapsedMs < 3_000, `expected prompt backoff cancel (<3000ms), got ${Math.round(elapsedMs)}ms`);

    const runnerCode = await runnerDone;
    assert.equal(runnerCode, 1);

    // Attempt 2 must NEVER have been spawned.
    assert.equal(Number(fs.readFileSync(spawnCountFile, 'utf8').trim()), 1);
    assert.equal(fs.existsSync(path.join(jobDir, 'attempts', 'attempt-0002')), false);
    assert.equal(fs.existsSync(path.join(jobDir, '.lock')), false);

    const job = readJsonRecord(path.join(jobDir, 'job.json'));
    assert.equal(job['state'], 'canceled');
    assert.ok(Array.isArray(job['attempts']) && job['attempts'].length === 1);

    const receipt = readJsonRecord(path.join(jobDir, 'receipt.json'));
    assert.equal(receipt['status'], 'NOT_RUN');
    assert.equal(receipt['state'], 'canceled');
    assert.equal(receipt['note'], 'cancel during backoff');
  } finally {
    for (const child of runnerChildren) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited test runner.
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('B4: ssh-worker-resume pre-validation failure preserves original result.json and concurrent resume fails closed', async () => {
  const tmp = makeTempDir('wac-b4-ssh-resume-guards-');
  try {
    const ws = makeGitRepo(path.join(tmp, 'workspace'));
    const jobs = path.join(tmp, 'jobs');
    fs.mkdirSync(jobs);
    const receiverConfig = path.join(tmp, 'receiver.json');
    const settingsFile = path.join(tmp, 'agy-settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ permissions: { deny: ['mcp(*)'] } }), 'utf8');
    const convId = '88888888-8888-4888-8888-888888888888';

    const fakeAgy = writeExecutableScript(
      path.join(tmp, 'fake-agy-b4'),
      `
      console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convId)}, init: { model: 'gemini-4-neon-low' } }));
      const q = JSON.stringify({ worker_status: 'input-required', question: { id: 'q-b4', prompt: 'Approve?', blocking: true } });
      console.log(JSON.stringify({
        event: 'result',
        result: { conversation_id: ${JSON.stringify(convId)}, status: 'SUCCESS', response: 'Waiting\\n' + q },
      }));
      `,
    );

    fs.writeFileSync(
      receiverConfig,
      JSON.stringify({
        ssh_receiver: {
          worker_id: 'remote-agy-b4',
          job_root: jobs,
          workspace: ws,
          provider: 'agy',
          executable: fakeAgy,
        },
      }),
      'utf8',
    );

    const jobId = '99999999-9999-4999-8999-999999999999';
    const workerProfile = {
      name: 'remote-agy-b4',
      config_path: receiverConfig,
      workspace: ws,
      provider: 'agy',
      model: 'gemini-4-neon-low',
      effort: 'low',
      settings: settingsFile,
    };
    const submitPayload = {
      schema: 'worker-ssh-submit/1',
      worker_id: 'remote-agy-b4',
      job_id: jobId,
      worker_profile: workerProfile,
      prompt: 'Run and wait for resume',
      request: {
        schema: 'task-executor-request/2',
        request_identity: { attempt_id: 'b4-resume' },
        comparison_key: 'b4-resume',
        executor_id: 'native-executor',
        evidence_mode: 'fixture',
        workspace: ws,
        prompt_file: path.join(tmp, 'unused.txt'),
        provider: {
          kind: 'agy',
          executable: fakeAgy,
          start_argv: [
            '-p', '{prompt}', '--model', '{model}', '--effort', '{effort}',
            '--output-format', 'stream-json', '--settings', '{settings}',
          ],
          resume_argv: [
            '-p', '{prompt}', '--conversation', '{session_id}', '--model', '{model}', '--effort', '{effort}',
            '--output-format', 'stream-json', '--settings', '{settings}',
          ],
        },
        profile: {
          main_profile_id: 'agy-1',
          sub_profile_id: 'agy-1',
          cli: 'agy',
          model: 'gemini-4-neon-low',
          effort: 'low',
          expected_primary_models: ['gemini-4-neon-low'],
        },
        budget: {
          attempt_timeout_seconds: 15,
          additional_capacity_attempts: 0,
          backoff_seconds: 0,
          burst_seconds: 60,
        },
      },
    };

    const submitRes = spawnSync(process.execPath, [CLI_TS, 'ssh-worker-submit', jobId, '--config', receiverConfig], {
      input: `${JSON.stringify(submitPayload)}\n`,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(submitRes.status, 0);

    const remoteJobDir = path.join(jobs, jobId);
    const resultPath = path.join(remoteJobDir, 'result.json');
    await waitForCondition(() => fs.existsSync(resultPath), 8_000, 'initial exit-75 result.json');
    const originalResultRaw = fs.readFileSync(resultPath, 'utf8');
    const originalResult = readJsonRecord(resultPath);
    assert.equal(originalResult['code'], 75);

    // Part 1: Break settings validation before resume so runWorkerSshResume fails pre-checks.
    // Original result.json must stay completely intact and resume-in-progress.lock must be cleaned up.
    fs.writeFileSync(settingsFile, JSON.stringify({ permissions: { deny: ['command(rm *)'] } }), 'utf8');
    const resumePayload = {
      schema: 'worker-ssh-resume/1',
      worker_id: 'remote-agy-b4',
      job_id: jobId,
      resume_turn: 1,
      answer: {
        question_id: 'q-b4',
        question: 'Approve?',
        answer: 'Yes',
        answered_utc: '2026-12-27T14:00:00Z',
        source: 'user',
      },
      budget_override: null,
      worker_profile: workerProfile,
    };
    const failedResume = spawnSync(process.execPath, [CLI_TS, 'ssh-worker-resume', jobId, '--config', receiverConfig], {
      input: `${JSON.stringify(resumePayload)}\n`,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(failedResume.status, 2);
    const failedBody: unknown = JSON.parse(failedResume.stdout);
    assert.ok(isRecord(failedBody));
    assert.equal(failedBody['ok'], false);
    assert.match(String(failedBody['error']), /deprecated glob syntax/);

    assert.equal(fs.existsSync(resultPath), true);
    assert.equal(fs.readFileSync(resultPath, 'utf8'), originalResultRaw);
    assert.equal(fs.existsSync(path.join(remoteJobDir, 'result-prev-0001.json')), false);
    assert.equal(fs.existsSync(path.join(remoteJobDir, 'resume-0001-rejected.json')), true);
    assert.equal(fs.existsSync(path.join(remoteJobDir, 'resume-in-progress.lock')), false);

    // Part 2: Restore valid settings, hold resume-in-progress.lock, and verify concurrent ssh-worker-resume fails closed.
    fs.writeFileSync(settingsFile, JSON.stringify({ permissions: { deny: ['mcp(*)'] } }), 'utf8');
    const resumeLockPath = path.join(remoteJobDir, 'resume-in-progress.lock');
    fs.writeFileSync(resumeLockPath, `${JSON.stringify({ pid: process.pid, created_utc: '2026-12-27T14:01:00Z' })}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    try {
      const concurrentResume = spawnSync(
        process.execPath,
        [CLI_TS, 'ssh-worker-resume', jobId, '--config', receiverConfig],
        {
          input: `${JSON.stringify({ ...resumePayload, resume_turn: 2 })}\n`,
          encoding: 'utf8',
          timeout: 15_000,
        },
      );
      assert.equal(concurrentResume.status, 2);
      const concurrentBody: unknown = JSON.parse(concurrentResume.stdout);
      assert.ok(isRecord(concurrentBody));
      assert.equal(concurrentBody['ok'], false);
      assert.match(String(concurrentBody['error']), /SSH resume already in progress/);
      assert.equal(fs.readFileSync(resultPath, 'utf8'), originalResultRaw);
      assert.equal(fs.existsSync(path.join(remoteJobDir, 'resume-0002.json')), false);
    } finally {
      fs.unlinkSync(resumeLockPath);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('B5: {settings} without a defining profile or with invalid settings fails with exit 2 without creating jobDir (local and ssh-worker-submit)', () => {
  const tmp = makeTempDir('wac-b5-settings-failclosed-');
  try {
    const ws = makeGitRepo(path.join(tmp, 'ws'));
    const jobs = path.join(tmp, 'jobs');
    fs.mkdirSync(jobs);
    const promptFile = path.join(tmp, 'prompt.txt');
    fs.writeFileSync(promptFile, 'Settings required', 'utf8');
    const fakeAgy = writeExecutableScript(path.join(tmp, 'fake-agy-b5'), 'process.exit(0);');
    const badSettingsFile = path.join(tmp, 'bad-settings.json');
    fs.writeFileSync(badSettingsFile, JSON.stringify({ permissions: { deny: ['command(rm *)'] } }), 'utf8');

    const configPath = path.join(tmp, 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        discovery_timeout_seconds: 60,
        workers: {
          'agy-no-settings': {
            workspace: ws,
            default_provider: 'agy',
            context_files: ['AGENTS.md'],
          },
          'agy-bad-settings': {
            workspace: ws,
            default_provider: 'agy',
            context_files: ['AGENTS.md'],
            settings: badSettingsFile,
          },
        },
      }),
      'utf8',
    );

    const requestObj: ExecutorRequest = {
      schema: 'task-executor-request/2',
      request_identity: { attempt_id: 'b5-settings' },
      comparison_key: 'b5-settings',
      executor_id: 'native-executor',
      evidence_mode: 'fixture',
      workspace: ws,
      prompt_file: promptFile,
      provider: {
        kind: 'agy',
        executable: fakeAgy,
        start_argv: [
          '-p', '{prompt}', '--model', '{model}', '--effort', '{effort}',
          '--output-format', 'stream-json', '--settings', '{settings}',
        ],
        resume_argv: [
          '-p', '{prompt}', '--conversation', '{session_id}', '--model', '{model}', '--effort', '{effort}',
          '--output-format', 'stream-json', '--settings', '{settings}',
        ],
      },
      profile: {
        main_profile_id: 'agy-1',
        sub_profile_id: 'agy-1',
        cli: 'agy',
        model: 'gemini-4-neon-low',
        effort: 'low',
        expected_primary_models: ['gemini-4-neon-low'],
      },
      budget: {
        attempt_timeout_seconds: 15,
        additional_capacity_attempts: 0,
        backoff_seconds: 0,
        burst_seconds: 60,
      },
    };
    const reqFile = path.join(tmp, 'request.json');
    fs.writeFileSync(reqFile, JSON.stringify(requestObj), 'utf8');

    // 1) Local run without --worker fails with exit 2 and does NOT create jobDir.
    const noWorkerJob = path.join(tmp, 'job-no-worker');
    const noWorkerRes = spawnSync(process.execPath, [CLI_TS, 'run', noWorkerJob, '--request', reqFile], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(noWorkerRes.status, 2);
    const noWorkerBody: unknown = JSON.parse(noWorkerRes.stdout);
    assert.ok(isRecord(noWorkerBody));
    assert.match(String(noWorkerBody['error']), /templates carry \{settings\}/);
    assert.equal(fs.existsSync(noWorkerJob), false);

    // 2) Local run with --worker whose profile has no settings fails with exit 2 and does NOT create jobDir.
    const noSettingsJob = path.join(tmp, 'job-no-settings');
    const noSettingsRes = spawnSync(
      process.execPath,
      [CLI_TS, 'run', noSettingsJob, '--request', reqFile, '--config', configPath, '--worker', 'agy-no-settings'],
      { encoding: 'utf8', timeout: 15_000 },
    );
    assert.equal(noSettingsRes.status, 2);
    assert.equal(fs.existsSync(noSettingsJob), false);

    // 3) Local run with --worker pointing to an invalid settings file fails with exit 2 via validateResolvedArgv and does NOT create jobDir.
    const badSettingsJob = path.join(tmp, 'job-bad-settings');
    const badSettingsRes = spawnSync(
      process.execPath,
      [CLI_TS, 'run', badSettingsJob, '--request', reqFile, '--config', configPath, '--worker', 'agy-bad-settings'],
      { encoding: 'utf8', timeout: 15_000 },
    );
    assert.equal(badSettingsRes.status, 2);
    const badSettingsBody: unknown = JSON.parse(badSettingsRes.stdout);
    assert.ok(isRecord(badSettingsBody));
    assert.match(String(badSettingsBody['error']), /deprecated glob syntax/);
    assert.equal(fs.existsSync(badSettingsJob), false);

    // 4) ssh-worker-submit with {settings} and no worker_profile.settings fails closed with exit 2 and creates NO job dir.
    const receiverConfig = path.join(tmp, 'receiver.json');
    fs.writeFileSync(
      receiverConfig,
      JSON.stringify({
        ssh_receiver: {
          worker_id: 'remote-agy-b5',
          job_root: jobs,
          workspace: ws,
          provider: 'agy',
          executable: fakeAgy,
        },
      }),
      'utf8',
    );
    const sshJobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const sshSubmitRes = spawnSync(
      process.execPath,
      [CLI_TS, 'ssh-worker-submit', sshJobId, '--config', receiverConfig],
      {
        input: `${JSON.stringify({
          schema: 'worker-ssh-submit/1',
          worker_id: 'remote-agy-b5',
          job_id: sshJobId,
          prompt: 'Settings required over SSH',
          request: requestObj,
        })}\n`,
        encoding: 'utf8',
        timeout: 15_000,
      },
    );
    assert.equal(sshSubmitRes.status, 2);
    const sshBody: unknown = JSON.parse(sshSubmitRes.stdout);
    assert.ok(isRecord(sshBody));
    assert.match(String(sshBody['error']), /templates carry \{settings\}/);
    assert.equal(fs.existsSync(path.join(jobs, sshJobId)), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
