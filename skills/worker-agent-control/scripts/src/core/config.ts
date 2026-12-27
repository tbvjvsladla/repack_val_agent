/**
 * @fileoverview Worker configuration loader supporting single-target and named multi-worker profiles.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { getAdapter, getRegisteredAdapters, isProviderKind } from '../adapters/registry.ts';
import { DiscoveryError, InputError } from './types.ts';
import type { AppliedWorkerProfile, ProviderKind } from './types.ts';

/** Execution profile resolved from `workers.<name>` with optional CLI launch overrides. */
export interface ExecutionWorkerProfile extends AppliedWorkerProfile {
  readonly executable?: string;
  readonly start_argv?: readonly string[];
  readonly resume_argv?: readonly string[];
}

/** Validated worker configuration resolved for a single discovery run. */
export interface ResolvedWorkerConfig {
  readonly default_provider: ProviderKind;
  readonly workspace: string | null;
  readonly context_files: readonly string[];
  readonly discovery_timeout_seconds: number;
  readonly claude_discovery_max_turns?: number;
  readonly hermes_profile?: string;
  readonly hermes_discovery_max_turns?: number;
  readonly [key: string]: unknown;
}

/** Returns local config.json when present, otherwise the shipped config.example.json. */
export function defaultConfigPath(skillRoot: string): string {
  const localPath = path.join(skillRoot, 'config.json');
  return fs.existsSync(localPath) ? localPath : path.join(skillRoot, 'config.example.json');
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validates routing, context files, and discovery budgets before starting any native process. */
export function validateWorkerConfig(config: Record<string, unknown>): ResolvedWorkerConfig {
  const rawProvider = config['default_provider'];
  if (!isProviderKind(rawProvider)) {
    throw new DiscoveryError('CONFIG_PROVIDER_INVALID');
  }
  const activeAdapter = getAdapter(rawProvider);
  const workspace = config['workspace'];
  if (workspace !== null && workspace !== undefined) {
    if (typeof workspace !== 'string' || workspace.trim() === '') {
      throw new DiscoveryError('CONFIG_WORKSPACE_INVALID');
    }
  }
  const contexts = config['context_files'];
  if (!Array.isArray(contexts) || contexts.length === 0) {
    throw new DiscoveryError('CONFIG_CONTEXT_FILES_MISSING');
  }
  if (contexts.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    throw new DiscoveryError('CONFIG_CONTEXT_FILES_INVALID');
  }
  const timeout = config['discovery_timeout_seconds'];
  if (!isPositiveInteger(timeout)) {
    throw new DiscoveryError('CONFIG_POSITIVE_INTEGER_REQUIRED:discovery_timeout_seconds');
  }
  let claudeTurns: number | undefined;
  if ('claude_discovery_max_turns' in config && config['claude_discovery_max_turns'] !== undefined) {
    const rawTurns = config['claude_discovery_max_turns'];
    if (!isPositiveInteger(rawTurns)) {
      throw new DiscoveryError('CONFIG_POSITIVE_INTEGER_REQUIRED:claude_discovery_max_turns');
    }
    claudeTurns = rawTurns;
  }
  for (const candidate of getRegisteredAdapters()) {
    if (candidate === activeAdapter || candidate.exclusiveConfigKeys === undefined) {
      continue;
    }
    for (const key of candidate.exclusiveConfigKeys) {
      if (key in config && config[key] !== undefined) {
        const prefix = candidate.exclusiveConfigKeyErrorPrefix ?? 'CONFIG_EXCLUSIVE_KEY_FOR_OTHER_PROVIDER';
        throw new DiscoveryError(`${prefix}:${key}`);
      }
    }
  }
  const adapterFields = activeAdapter.validateWorkerConfig !== undefined
    ? activeAdapter.validateWorkerConfig(config)
    : {};
  const base: ResolvedWorkerConfig = {
    default_provider: rawProvider,
    workspace: typeof workspace === 'string' ? workspace : null,
    context_files: contexts as string[], // validated non-empty string array above
    discovery_timeout_seconds: timeout,
    ...(claudeTurns !== undefined ? { claude_discovery_max_turns: claudeTurns } : {}),
    ...adapterFields,
  };
  return base;
}

/** Loads a named worker profile from `workers`, or returns a single-target config directly. */
export function loadWorkerConfig(configPath: string, workerName: string | null): ResolvedWorkerConfig {
  const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!isPlainObject(parsed)) {
    throw new DiscoveryError('CONFIG_NOT_OBJECT');
  }
  const profiles = parsed['workers'];
  let merged: Record<string, unknown> = parsed;
  if (profiles !== undefined && profiles !== null) {
    if (!isPlainObject(profiles) || Object.keys(profiles).length === 0) {
      throw new DiscoveryError('WORKERS_NOT_NONEMPTY_OBJECT');
    }
    if (workerName === null) {
      throw new DiscoveryError(`WORKER_REQUIRED:${Object.keys(profiles).sort().join(',')}`);
    }
    const profile = profiles[workerName];
    if (!isPlainObject(profile)) {
      throw new DiscoveryError(`UNKNOWN_WORKER:${workerName}`);
    }
    merged = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key !== 'workers') {
        merged[key] = value;
      }
    }
    for (const [key, value] of Object.entries(profile)) {
      merged[key] = value;
    }
    const ws = merged['workspace'];
    if (typeof ws !== 'string' || ws.trim() === '') {
      throw new DiscoveryError(`CONFIG_WORKSPACE_MISSING:${workerName}`);
    }
  } else if (workerName !== null) {
    throw new DiscoveryError(`WORKER_NOT_CONFIGURED:${workerName}`);
  }
  return validateWorkerConfig(merged);
}

function optionalNonEmptyStringField(obj: Readonly<Record<string, unknown>>, key: string, workerName: string): string | null {
  if (!(key in obj) || obj[key] === undefined || obj[key] === null) {
    return null;
  }
  const value = obj[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new InputError(`worker profile "${workerName}" field "${key}" must be a non-empty string or null`);
  }
  return value;
}

function optionalStringArrayField(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  workerName: string,
): readonly string[] | undefined {
  if (!(key in obj) || obj[key] === undefined) {
    return undefined;
  }
  const value = obj[key];
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== 'string' || item === '')) {
    throw new InputError(`worker profile "${workerName}" field "${key}" must be a non-empty array of non-empty strings`);
  }
  return value as readonly string[]; // validated above
}

/** Strips optional launch overrides down to the auditable AppliedWorkerProfile fields. */
export function toAppliedWorkerProfile(profile: ExecutionWorkerProfile): AppliedWorkerProfile {
  return {
    name: profile.name,
    config_path: profile.config_path,
    workspace: profile.workspace,
    provider: profile.provider,
    model: profile.model,
    effort: profile.effort,
    settings: profile.settings,
  };
}

/** Returns true when `workers.<name>` in configPath declares execution profile fields (workspace or default_provider). */
export function hasExecutionProfileFields(configPath: string, workerName: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    return false;
  }
  if (!isPlainObject(parsed)) {
    return false;
  }
  const profiles = parsed['workers'];
  if (!isPlainObject(profiles) || !Object.hasOwn(profiles, workerName)) {
    return false;
  }
  const profile = profiles[workerName];
  if (!isPlainObject(profile)) {
    return false;
  }
  return (
    profile['workspace'] !== undefined ||
    profile['default_provider'] !== undefined ||
    parsed['workspace'] !== undefined ||
    parsed['default_provider'] !== undefined
  );
}

/** Resolves a named execution profile from `workers.<name>` for `run`, `resume`, and SSH jobs. */
export function resolveExecutionProfile(configPath: string, workerName: string): ExecutionWorkerProfile {
  const resolvedConfigPath = path.resolve(configPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(resolvedConfigPath, 'utf8'));
  } catch (err: unknown) {
    throw new InputError(
      `cannot read worker config (${resolvedConfigPath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new InputError(`worker config must be a JSON object (${resolvedConfigPath})`);
  }
  const profiles = parsed['workers'];
  if (!isPlainObject(profiles) || Object.keys(profiles).length === 0) {
    throw new InputError(`worker config does not declare a non-empty "workers" map (${resolvedConfigPath})`);
  }
  if (!Object.hasOwn(profiles, workerName)) {
    throw new InputError(`unknown worker profile "${workerName}" in ${resolvedConfigPath}`);
  }
  const rawProfile = profiles[workerName];
  if (!isPlainObject(rawProfile)) {
    throw new InputError(`worker profile "${workerName}" must be a JSON object`);
  }

  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key !== 'workers') {
      merged[key] = value;
    }
  }
  for (const [key, value] of Object.entries(rawProfile)) {
    merged[key] = value;
  }

  const rawProvider = merged['default_provider'];
  if (!isProviderKind(rawProvider)) {
    throw new InputError(`worker profile "${workerName}" has invalid or missing default_provider`);
  }
  const rawWorkspace = merged['workspace'];
  if (typeof rawWorkspace !== 'string' || rawWorkspace.trim() === '' || !path.isAbsolute(rawWorkspace)) {
    throw new InputError(`worker profile "${workerName}" requires an absolute workspace path`);
  }
  let normalizedWorkspace = path.resolve(rawWorkspace);
  try {
    if (fs.statSync(normalizedWorkspace).isDirectory()) {
      normalizedWorkspace = fs.realpathSync(normalizedWorkspace);
    }
  } catch {
    // Keep path.resolve() for remote worker paths that do not exist locally on the controller.
  }

  const model = optionalNonEmptyStringField(merged, 'model', workerName);
  const effort = optionalNonEmptyStringField(merged, 'effort', workerName);
  const rawSettings = optionalNonEmptyStringField(merged, 'settings', workerName);
  const settings = rawSettings !== null
    ? (path.isAbsolute(rawSettings) ? path.resolve(rawSettings) : path.resolve(path.dirname(resolvedConfigPath), rawSettings))
    : null;

  let executable: string | undefined;
  if ('executable' in merged && merged['executable'] !== undefined) {
    const rawExec = merged['executable'];
    if (typeof rawExec !== 'string' || rawExec.trim() === '' || !path.isAbsolute(rawExec)) {
      throw new InputError(`worker profile "${workerName}" field "executable" must be an absolute path`);
    }
    executable = path.resolve(rawExec);
  }
  const startArgv = optionalStringArrayField(merged, 'start_argv', workerName);
  const resumeArgv = optionalStringArrayField(merged, 'resume_argv', workerName);

  return {
    name: workerName,
    config_path: resolvedConfigPath,
    workspace: normalizedWorkspace,
    provider: rawProvider,
    model,
    effort,
    settings,
    ...(executable !== undefined ? { executable } : {}),
    ...(startArgv !== undefined ? { start_argv: startArgv } : {}),
    ...(resumeArgv !== undefined ? { resume_argv: resumeArgv } : {}),
  };
}
