/**
 * @fileoverview Shared template validation and duration helpers used across inner-harness adapters.
 */

import { InputError } from '../core/types.ts';
import type { CodexPermissions, ProviderKind, RunnerFailureClassification } from '../core/types.ts';

/** Default soft guardrail threshold for cumulative resume counts (non-blocking). */
export const DEFAULT_SOFT_RESUME_LIMIT = 5;

/** Provider minimum floors for recommended/auto-scaled allocations (never reject explicit test inputs). */
export const PROVIDER_BUDGET_FLOORS = {
  claudeMinTurns: 6,
  agyMinPrintTimeoutSeconds: 60,
  codexMinAttemptTimeoutSeconds: 120,
  hermesMinAttemptTimeoutSeconds: 300,
} as const;

/** Safe per-attempt scale-up ceilings to prevent runaway single-attempt allocations. */
export const PROVIDER_SCALE_CEILINGS = {
  claudeMaxTurns: 120,
  agyMaxPrintTimeoutSeconds: 1800,
  attemptTimeoutSeconds: 3600,
} as const;

const ROTATABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([
  401, 402, 403, 408, 429, 500, 502, 503, 504, 529,
]);

const REQUEST_HTTP_STATUSES: ReadonlySet<number> = new Set([400, 404, 413, 422]);

const HTTP_STATUS_PATTERNS: readonly RegExp[] = [
  /\b(?:http(?:\/\d(?:\.\d)?)?|api\s+error|status(?:_?code)?|http_?status)\s*[:= (]*(\d{3})\b/gi,
  /\b(?:resource_exhausted|rate_limit|error)\s*\(\s*code\s*[:=]?\s*(\d{3})\s*\)/gi,
  /"(?:status|status_?code|statusCode|http_?status|error_?code)"\s*:\s*(\d{3})\b/g,
  /\b(400|401|402|403|404|408|413|422|429|500|502|503|504|529)\s+(?:bad request|unauthorized|payment required|forbidden|not found|request timeout|payload too large|request entity too large|unprocessable|too many requests|internal server error|bad gateway|service unavailable|gateway time-?out|overloaded)/gi,
];

const CONNECTION_ERROR_PATTERN =
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE)\b|socket hang up|connection\s+(?:error|refused|reset|timed\s*out|closed)|network\s+error|fetch failed/i;

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ALLOWED_PLACEHOLDERS: ReadonlySet<string> = new Set([
  'model',
  'effort',
  'effort_json',
  'session_id',
  'final_file',
  'max_turns',
  'workspace',
  'prompt',
  'settings',
]);

export const COMMON_FORBIDDEN_TOKENS: ReadonlySet<string> = new Set([
  '--last',
  '--dangerously-skip-permissions',
  '--dangerously-bypass-approvals-and-sandbox',
  '--ignore-user-config',
  '--ignore-rules',
  '--yolo',
  'bypassPermissions',
]);

export const MODEL_FLAG_PATTERN = /^(-m|--model)(=|$)/;
export const EFFORT_FLAG_PATTERN = /^(--effort(=|$)|model_reasoning_effort=)/;

/** Extracts placeholder names such as `{session_id}` from an argv template and rejects unknown names. */
export function placeholdersIn(argv: readonly string[]): Set<string> {
  const found = new Set<string>();
  const pattern = /\{([a-z_]+)\}/g;
  for (const token of argv) {
    for (const match of token.matchAll(pattern)) {
      const name = match[1];
      if (!ALLOWED_PLACEHOLDERS.has(name)) {
        throw new InputError(`unknown argv placeholder: {${name}}`);
      }
      found.add(name);
    }
  }
  return found;
}

/** Rejects dangerous bypass/last flags across all providers. */
export function assertNoForbiddenTokens(argv: readonly string[]): void {
  for (const token of argv) {
    if (COMMON_FORBIDDEN_TOKENS.has(token) || /^--permission-mode=bypass/i.test(token)) {
      throw new InputError(`forbidden argv token: ${token}`);
    }
  }
}

/** Verifies that `resume` equals `start` in exact token order plus only the provider resume flag/verb and `{session_id}`. */
export function resumeIsStartPlusSession(
  start: readonly string[],
  resume: readonly string[],
  kind: ProviderKind,
): boolean {
  const stripped: string[] = [];
  let resumeMarks = 0;
  let sessionMarks = 0;
  for (let i = 0; i < resume.length; i += 1) {
    const token = resume[i];
    if (kind === 'codex' && token === 'resume' && i > 0 && resume[i - 1] === 'exec') {
      resumeMarks += 1;
      continue;
    }
    if (kind === 'codex' && token === '{session_id}') {
      sessionMarks += 1;
      continue;
    }
    if ((kind === 'claude' || kind === 'agy') && (token === '--resume' || token === '-r' || (kind === 'agy' && token === '--conversation'))) {
      if (i + 1 < resume.length && resume[i + 1] === '{session_id}') {
        resumeMarks += 1;
        sessionMarks += 1;
        i += 1;
        continue;
      }
      return false;
    }
    if (
      (kind === 'claude' || kind === 'agy') &&
      (token === '--resume={session_id}' || token === '-r={session_id}' || (kind === 'agy' && token === '--conversation={session_id}'))
    ) {
      resumeMarks += 1;
      sessionMarks += 1;
      continue;
    }
    // Hermes accepts only the long `--resume` form with an explicit session id (never `-r` or `latest`).
    if (kind === 'hermes' && token === '--resume') {
      if (i + 1 < resume.length && resume[i + 1] === '{session_id}') {
        resumeMarks += 1;
        sessionMarks += 1;
        i += 1;
        continue;
      }
      return false;
    }
    if (kind === 'hermes' && token === '--resume={session_id}') {
      resumeMarks += 1;
      sessionMarks += 1;
      continue;
    }
    stripped.push(token);
  }
  if (resumeMarks !== 1 || sessionMarks !== 1) {
    return false;
  }
  if (stripped.length !== start.length) {
    return false;
  }
  return stripped.every((token, idx) => token === start[idx]);
}

/** Parses a Go-style or integer second duration token (e.g. "90s", "2m", "120") into seconds, or null. */
export function parseDurationSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  const match = /^(\d+)(s|m|h)$/.exec(trimmed);
  if (match === null) {
    return null;
  }
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  switch (match[2]) {
    case 's':
      return amount;
    case 'm':
      return amount * 60;
    case 'h':
      return amount * 3600;
    default:
      return null;
  }
}

/** Replaces a flag value in an argv array (supports both `--flag val` and `--flag=val`). */
export function replaceFlagValue(argv: readonly string[], flag: string, newValue: string): readonly string[] {
  const out: string[] = [];
  let replaced = false;
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === flag && i + 1 < argv.length) {
      out.push(flag, newValue);
      i += 1;
      replaced = true;
    } else if (token.startsWith(prefix)) {
      out.push(`${prefix}${newValue}`);
      replaced = true;
    } else {
      out.push(token);
    }
  }
  if (!replaced) {
    out.push(flag, newValue);
  }
  return out;
}

/** Checks whether a string is a valid canonical UUID. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

/** Narrows an unknown JSON value to a plain record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Scales a numeric budget value up by 1.5x within floor and ceiling bounds. */
export function scaleUpBudgetValue(value: number, floor: number, ceiling: number): number {
  const grown = Math.ceil(value * 1.5);
  return Math.min(ceiling, Math.max(floor, grown));
}

/** Rejects non-default --codex-permissions on adapters other than codex. */
export function rejectNonCodexPermissions(codexPermissions: CodexPermissions): void {
  if (codexPermissions !== 'read-only') {
    throw new InputError('--codex-permissions is only applicable to --provider codex');
  }
}

/** Rejects discovery --model and --effort options on adapters other than agy. */
export function rejectNonAgyModelEffort(model: string | null, effort: string | null): void {
  if (model !== null || effort !== null) {
    throw new InputError('--model and --effort are only applicable to --provider agy');
  }
}

/** Maps an HTTP status code to a RunnerFailureClassification, or null when unrecognized. */
export function classifyHttpStatus(status: number, runnerReason = 'api_error'): RunnerFailureClassification | null {
  if (ROTATABLE_HTTP_STATUSES.has(status) || (status >= 500 && status <= 599)) {
    return { plane: 'runner', rotatable: true, reason: runnerReason, http_status: status };
  }
  if (REQUEST_HTTP_STATUSES.has(status)) {
    return { plane: 'request', rotatable: false, reason: 'request_rejected', http_status: status };
  }
  return null;
}

/** Extracts an HTTP error status code (400..599) from diagnostic text when clearly marked as HTTP/API status. */
export function extractHttpStatusFromText(text: string): number | null {
  for (const pattern of HTTP_STATUS_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const code = Number(match[1]);
      if (Number.isInteger(code) && code >= 400 && code <= 599) {
        return code;
      }
    }
  }
  return null;
}

/** Checks whether diagnostic text indicates a transient network or connection failure. */
export function isConnectionErrorText(text: string): boolean {
  return CONNECTION_ERROR_PATTERN.test(text);
}
