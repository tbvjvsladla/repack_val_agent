/**
 * @fileoverview Shared domain types and adapter interfaces for worker-agent-control v2.2.0.
 * Uses erasable TypeScript syntax only so Node 24+ runs .ts files directly with zero dependencies.
 */

export type ProviderKind = 'claude' | 'codex' | 'agy' | 'hermes';

export type TaskGrade = 'S' | 'L0' | 'L1' | 'L2' | 'L3' | 'L4';

export type ControlPattern = 'handshake' | 'bounded' | 'background_watch' | 'relay_hitl';

export type AgyEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type CodexPermissions = 'read-only' | 'inherit';

export type PromptTransport = 'stdin' | 'argv';

export type BudgetMode = 'bounded' | 'unlimited';

export type FailurePlane = 'runner' | 'request' | 'permission' | 'task' | 'none';

/** Normalized failure-plane classification for outer-harness rotation decisions. */
export interface RunnerFailureClassification {
  readonly plane: FailurePlane;
  readonly rotatable: boolean;
  readonly reason: string;
  readonly http_status: number | null;
}

/** Per-grade baseline budget knobs passed to a ProviderAdapter for allocation. */
export interface GradeSpec {
  readonly controlPattern: ControlPattern;
  readonly claudeTurns: number;
  readonly claudeTimeoutSeconds: number;
  readonly codexTimeoutSeconds: number;
  readonly agyPrintTimeoutSeconds: number;
}

/** Snapshot of current effective numeric budgets used to compute scale-up recommendations. */
export interface CurrentBudgetSnapshot {
  readonly maxTurns: number | null;
  readonly printTimeoutSeconds: number | null;
  readonly attemptTimeoutSeconds: number | null;
  readonly backoffSeconds: number;
  readonly burstSeconds: number | null;
}

/** Start-attempt budget values passed to an adapter when rendering initial argv flags. */
export interface StartBudgetValues {
  readonly mode: BudgetMode;
  readonly maxTurns: number | null;
  readonly printTimeoutSeconds: number | null;
}

/** Static capability flags honestly declared by each inner-harness adapter. */
export interface ProviderCapabilities {
  readonly turnBudget: boolean;
  readonly nativeTimeoutFlag: boolean;
  readonly capacityAutoRetry: boolean;
  readonly reportsPermissionDenials: boolean;
  readonly promptTransport: PromptTransport;
  readonly supportsSchemaEnforcement: boolean;
}

/** Provider-aware budget allocation produced from a difficulty grade. */
export interface BudgetAllocation {
  readonly provider: ProviderKind;
  readonly grade: TaskGrade;
  readonly controlPattern: ControlPattern;
  readonly maxTurns: number | null;
  readonly printTimeoutSeconds: number | null;
  readonly attemptTimeoutSeconds: number;
  readonly burstSeconds: number;
  readonly additionalCapacityAttempts: number;
  readonly backoffSeconds: number;
  readonly softResumeLimit: number;
  readonly unsupportedKnobs: readonly string[];
}

/** Explicit budget adjustment supplied on resume without triggering changed_input. */
export interface BudgetOverride {
  readonly max_turns?: number;
  readonly print_timeout_seconds?: number;
  readonly attempt_timeout_seconds?: number;
  readonly burst_seconds?: number;
  readonly additional_capacity_attempts?: number;
  readonly backoff_seconds?: number;
  readonly soft_resume_limit?: number;
  readonly reason?: string;
}

/** Immutable audit entry recorded whenever resume adjusts budget parameters. */
export interface BudgetAdjustmentRecord {
  readonly at_utc: string;
  readonly attempt_next: number;
  readonly previous: Record<string, number | null>;
  readonly override: BudgetOverride;
  readonly reason: string | null;
}

export type ContinuationReason =
  | 'budget_exhausted'
  | 'capacity_deferred'
  | 'input_required'
  | 'timeout_checkpoint'
  | 'completed'
  | 'terminal_failure';

/** Non-blocking continuation & infinite-loop guardrail guidance returned to the orchestrator. */
export interface ContinuationGuidance {
  readonly needsReinvocation: boolean;
  readonly reason: ContinuationReason;
  readonly resumeCount: number;
  readonly softGuardrailLimit: number;
  readonly guardrailTriggered: boolean;
  readonly advisory: string;
  readonly recommendedBudget: BudgetOverride | null;
}

/** Structured permission refusal observed from a native worker run. */
export interface PermissionDenial {
  readonly tool: string | null;
  readonly parameters: unknown;
  readonly message: string;
}

/** Structured blocking or non-blocking question emitted by a headless worker. */
export interface WorkerQuestion {
  readonly id: string;
  readonly prompt: string;
  readonly blocking: boolean;
}

/** Optional difficulty scoping fields piggybacked onto read-only discovery. */
export interface DiscoveryScoping {
  readonly grade_recommended: TaskGrade;
  readonly planned_steps: readonly string[];
  readonly needs_hitl: boolean;
  readonly rationale: string;
}

/** Validated identity returned by read-only worker discovery. */
export interface DiscoveryIdentity {
  readonly workspace_root: string;
  readonly provider: ProviderKind;
  readonly branch: string;
  readonly context_files_read: readonly string[];
  readonly project_purpose: string;
  readonly key_rules: readonly string[];
  readonly grade_recommended?: TaskGrade;
  readonly planned_steps?: readonly string[];
  readonly needs_hitl?: boolean;
  readonly rationale?: string;
}

/** Subprocess spawn specification produced by a ProviderAdapter. */
export interface SpawnSpec {
  readonly executable: string;
  readonly argv: readonly string[];
  readonly stdinText: string | null;
}

export type NativeOutcome =
  | 'native_success'
  | 'capacity'
  | 'budget_exhausted'
  | 'permission_denied'
  | 'native_error'
  | 'native_failure'
  | 'invalid_events'
  | 'session_unresolved'
  | 'inflight_items'
  | 'timeout'
  | 'canceled';

/** Normalized native execution observation produced by a ProviderAdapter. */
export interface NativeObservation {
  readonly outcome: NativeOutcome;
  readonly sessionId: string | null;
  readonly primaryModels: readonly string[];
  readonly usageModels: readonly string[];
  readonly childModels: readonly string[];
  readonly permissionDenials: readonly PermissionDenial[] | null;
  readonly softDenyNotices: readonly string[];
  readonly errors: readonly string[];
  readonly finalText: string | null;
  readonly finishedReason: string | null;
  readonly rawUsage: unknown;
  readonly runnerFailure?: RunnerFailureClassification;
}

/** Resolved named worker profile recorded on job.json and receipt.json for auditability. */
export interface AppliedWorkerProfile {
  readonly name: string;
  readonly config_path: string;
  readonly workspace: string;
  readonly provider: ProviderKind;
  readonly model: string | null;
  readonly effort: string | null;
  readonly settings: string | null;
}

/** Raw job request conforming to task-executor-request/2 (with optional v2 fields). */
export interface ExecutorRequest {
  readonly schema: string;
  readonly request_identity: unknown;
  readonly comparison_key: string;
  readonly executor_id: string;
  readonly evidence_mode: 'observed' | 'fixture';
  readonly workspace: string;
  readonly prompt_file: string;
  readonly provider: {
    readonly kind: ProviderKind;
    readonly executable: string;
    readonly start_argv?: readonly string[];
    readonly resume_argv?: readonly string[];
  };
  readonly profile: {
    readonly main_profile_id: string;
    readonly sub_profile_id: string;
    readonly cli: string;
    readonly model: string | null;
    readonly effort: string | null;
    readonly expected_primary_models: readonly string[] | null;
  };
  readonly budget: {
    readonly mode?: BudgetMode;
    readonly attempt_timeout_seconds?: number | null;
    readonly additional_capacity_attempts: number;
    readonly backoff_seconds: number;
    readonly burst_seconds?: number | null;
    readonly max_turns?: number;
    readonly print_timeout_seconds?: number;
    readonly soft_resume_limit?: number;
  };
  readonly write_boundary?: readonly string[];
}

/** Discovery invocation context passed into a ProviderAdapter. */
export interface DiscoveryInvocationContext {
  readonly binary: string;
  readonly workspace: string;
  readonly outputDir: string;
  readonly prompt: string;
  readonly schema: Record<string, unknown>;
  readonly claudeMaxTurns: number | null;
  readonly codexPermissions: CodexPermissions;
  readonly model: string | null;
  readonly effort: AgyEffort | null;
  readonly hermesProfile: string | null;
  readonly hermesMaxTurns: number | null;
}

/** Parsed discovery observation returned by a ProviderAdapter. */
export interface DiscoveryParseResult {
  readonly identity: Record<string, unknown>;
  readonly nativeSessionId: string | null;
  readonly observedModel: string | null;
  readonly permissionDenials: readonly PermissionDenial[] | null;
  readonly softDenyNotices: readonly string[];
  /** Provider-specific evidence merged into the discovery receipt. */
  readonly receiptFields?: Readonly<Record<string, unknown>>;
}

/** Best-effort evidence salvaged from a failed discovery attempt; never throws. */
export interface DiscoveryExitInfo {
  readonly code: string;
  readonly nativeSessionId: string | null;
  readonly permissionDenials: readonly PermissionDenial[] | null;
  readonly receiptFields: Readonly<Record<string, unknown>>;
}

/** Parsed post-discovery audit (e.g. native session export). */
export interface DiscoveryAuditResult {
  /** Receipt fields recorded whether or not the audit passes. */
  readonly fields: Readonly<Record<string, unknown>>;
  /** Branch recorded by the native session, used only when the adapter allows a branch fallback. */
  readonly gitBranch: string | null;
  /** Non-null when the audit fails to prove a read-only, same-session, same-workspace run. */
  readonly failureCode: string | null;
  /**
   * True when the audit passed and the native session record itself proves that the expected harness and
   * profile ran this session in this workspace; used only when the adapter allows a provider fallback.
   */
  readonly providerConfirmed: boolean;
}

/** Discovery option inputs validated by the active ProviderAdapter before running discovery. */
export interface DiscoveryValidationInput {
  readonly config: Readonly<Record<string, unknown>>;
  readonly codexPermissions: CodexPermissions;
  readonly model: string | null;
  readonly effort: string | null;
}

/** Provider-resolved discovery context fields merged into DiscoveryInvocationContext. */
export interface ResolvedDiscoveryContext {
  readonly claudeMaxTurns: number | null;
  readonly hermesProfile: string | null;
  readonly hermesMaxTurns: number | null;
  readonly effort: AgyEffort | null;
}

/** Provider-specific execution template validation and construction contract. */
export interface ProviderAdapter {
  readonly kind: ProviderKind;
  readonly capabilities: ProviderCapabilities;
  readonly defaultStartArgv: readonly string[] | null;
  readonly defaultResumeArgv: readonly string[] | null;
  /** Optional safe UTF-8 byte ceiling for argv-transported prompts. */
  readonly promptByteLimit?: number;
  /** When true, executor falls back to empty final-file path on post-boundary observation errors. */
  readonly supportsFinalFileFallback?: boolean;
  /** Config keys permitted only when this adapter is the active default_provider. */
  readonly exclusiveConfigKeys?: readonly string[];
  /** Error code prefix emitted when another provider carries one of exclusiveConfigKeys. */
  readonly exclusiveConfigKeyErrorPrefix?: string;
  readonly discoveryPermissionsLabel: (codexPermissions: CodexPermissions) => string;
  /** Signal sent first on timeout; defaults to SIGTERM. Hermes needs SIGINT to emit its result line. */
  readonly timeoutSignal?: 'SIGINT' | 'SIGTERM';
  /** Environment variable names removed from the native child environment. */
  readonly spawnEnvRemove?: readonly string[];
  /** Extra sentence appended to the discovery prompt before the schema sentence. */
  readonly discoveryPromptNote?: string;
  /** When true, an empty or unknown worker-reported branch is checked against the audit's gitBranch instead. */
  readonly discoveryBranchFallback?: boolean;
  /**
   * When true, a worker-reported provider other than this adapter's kind (e.g. the backend model's vendor) is
   * accepted only if the audit's providerConfirmed is true; recorded as receipt `provider_source`.
   */
  readonly discoveryProviderFallback?: boolean;
  /** How the worker sees its context files, recorded as receipt `context_files_basis`. */
  readonly discoveryContextFilesBasis?: string;
  /** Validates provider-specific worker config fields and returns normalized fields to merge. */
  validateWorkerConfig?(config: Readonly<Record<string, unknown>>): Record<string, unknown>;
  /** Validates discovery CLI options and config prerequisites for this adapter. */
  validateDiscoveryOptions(input: DiscoveryValidationInput): void;
  /** Resolves provider-specific discovery invocation fields from validated options and config. */
  resolveDiscoveryContext(input: DiscoveryValidationInput): ResolvedDiscoveryContext;
  /** Returns initial provider-specific fields merged into the discovery receipt before launch. */
  initialDiscoveryReceiptFields?(
    input: DiscoveryValidationInput,
    resolved: ResolvedDiscoveryContext,
  ): Record<string, unknown>;
  /** Validates a requested model against raw preflight stdout; throws DiscoveryError when unlisted. */
  validatePreflightModel?(authStdout: string, requestedModel: string | null): void;
  /** Copies provider-specific fields from a parsed discovery result onto the receipt. */
  applyDiscoveryParseToReceipt?(receipt: Record<string, unknown>, parsed: DiscoveryParseResult): void;
  /** Allocates an initial provider-aware budget from a difficulty grade specification. */
  allocateBudget(grade: TaskGrade, spec: GradeSpec, overrides: BudgetOverride): BudgetAllocation;
  /** Computes a non-shrinking scaled-up budget override after exhaustion or timeout. */
  scaleBudgetForReinvocation(current: CurrentBudgetSnapshot): BudgetOverride;
  /** Builds profile-aware default start/resume templates when a request omits explicit templates. */
  buildDefaultTemplates?(
    profile: ExecutorRequest['profile'],
  ): { readonly start: readonly string[]; readonly resume: readonly string[] };
  buildPreflightArgv(binary: string, hermesProfile: string | null): readonly string[];
  /** Parses preflight stdout into receipt fields; throws DiscoveryError when unusable. */
  parsePreflight?(stdout: string): Record<string, unknown>;
  /** Classifies a failed discovery attempt into a provider failure code and receipt evidence. */
  describeDiscoveryExit?(exitCode: number, stdout: string, stderr: string): DiscoveryExitInfo;
  /** Builds a read-only post-discovery audit command (e.g. session export) for a known native session. */
  buildDiscoveryAuditArgv?(binary: string, ctx: DiscoveryInvocationContext, sessionId: string): readonly string[];
  /** Parses the audit output into receipt fields and a read-only verdict. */
  parseDiscoveryAudit?(
    exitCode: number,
    stdout: string,
    expectedSessionId: string,
    workspace: string,
    preflightFields: Readonly<Record<string, unknown>> | null,
    ctx: DiscoveryInvocationContext,
  ): DiscoveryAuditResult;
  buildDiscoverySpawn(ctx: DiscoveryInvocationContext): SpawnSpec;
  parseDiscoveryOutput(stdout: string, stderr: string, outputDir: string, requestedModel: string | null): DiscoveryParseResult;
  validateTemplates(start: readonly string[], resume: readonly string[], profile: ExecutorRequest['profile']): void;
  /** Validates resolved argv tokens (e.g. on-disk --settings JSON files) before spawning. */
  validateResolvedArgv?(argv: readonly string[], workspace: string): void;
  /** Applies initial budget flags onto a start-attempt argv when explicitly configured. */
  applyStartBudgetToArgv?(argv: readonly string[], budget: StartBudgetValues): readonly string[];
  applyBudgetOverrideToArgv(argv: readonly string[], override: BudgetOverride): readonly string[];
  extractPrintTimeoutSeconds(argv: readonly string[]): number | null;
  observeAttempt(stdout: string, stderr: string, exitCode: number | null, finalFile: string, expectedSession: string | null): NativeObservation;
  /** Classifies a native attempt observation into failure plane and rotation eligibility. */
  classifyRunnerFailure(obs: NativeObservation, exitCode: number | null, stderr: string): RunnerFailureClassification;
}

/** Raised when caller input or request structure is invalid (exit code 2). */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputError';
  }
}

/** Raised when read-only discovery fails with a structured failure code. */
export class DiscoveryError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'DiscoveryError';
    this.code = code;
  }
}
