/**
 * @fileoverview Harness-neutral difficulty grade engine delegating provider budget logic to ProviderAdapter.
 * Enforces the scope ⊥ budget invariant: never shrink budget on exhaustion; scale up within safe ceilings.
 */

import {
  DEFAULT_SOFT_RESUME_LIMIT,
  PROVIDER_BUDGET_FLOORS,
  PROVIDER_SCALE_CEILINGS,
} from '../adapters/common.ts';
import { getAdapter } from '../adapters/registry.ts';
import { InputError } from './types.ts';
import type {
  BudgetAllocation,
  BudgetOverride,
  CurrentBudgetSnapshot,
  GradeSpec,
  ProviderKind,
  TaskGrade,
} from './types.ts';

export { DEFAULT_SOFT_RESUME_LIMIT, PROVIDER_BUDGET_FLOORS, PROVIDER_SCALE_CEILINGS };
export type { CurrentBudgetSnapshot, GradeSpec };

/** Ordered list of supported difficulty grades. */
export const VALID_GRADES: readonly TaskGrade[] = ['S', 'L0', 'L1', 'L2', 'L3', 'L4'];

/** Baseline per-grade specifications delegated to each ProviderAdapter for allocation. */
export const GRADE_TABLE: Readonly<Record<TaskGrade, GradeSpec>> = {
  S: {
    controlPattern: 'handshake',
    claudeTurns: 10,
    claudeTimeoutSeconds: 180,
    codexTimeoutSeconds: 180,
    agyPrintTimeoutSeconds: 90,
  },
  L0: {
    controlPattern: 'bounded',
    claudeTurns: 8,
    claudeTimeoutSeconds: 180,
    codexTimeoutSeconds: 240,
    agyPrintTimeoutSeconds: 90,
  },
  L1: {
    controlPattern: 'bounded',
    claudeTurns: 16,
    claudeTimeoutSeconds: 300,
    codexTimeoutSeconds: 420,
    agyPrintTimeoutSeconds: 150,
  },
  L2: {
    controlPattern: 'bounded',
    claudeTurns: 26,
    claudeTimeoutSeconds: 600,
    codexTimeoutSeconds: 900,
    agyPrintTimeoutSeconds: 300,
  },
  L3: {
    controlPattern: 'background_watch',
    claudeTurns: 42,
    claudeTimeoutSeconds: 1200,
    codexTimeoutSeconds: 1500,
    agyPrintTimeoutSeconds: 600,
  },
  L4: {
    controlPattern: 'relay_hitl',
    claudeTurns: 64,
    claudeTimeoutSeconds: 1800,
    codexTimeoutSeconds: 1800,
    agyPrintTimeoutSeconds: 900,
  },
};

/** Checks whether an arbitrary value is a supported TaskGrade. */
export function isTaskGrade(value: unknown): value is TaskGrade {
  return typeof value === 'string' && (VALID_GRADES as readonly string[]).includes(value);
}

/** Allocates a provider-aware initial budget from a difficulty grade, honoring floors and honest unsupported knobs. */
export function allocateBudget(
  providerKind: ProviderKind,
  grade: TaskGrade,
  overrides: BudgetOverride = {},
): BudgetAllocation {
  if (!isTaskGrade(grade)) {
    throw new InputError(`unknown task grade: ${String(grade)}`);
  }
  const spec = GRADE_TABLE[grade];
  return getAdapter(providerKind).allocateBudget(grade, spec, overrides);
}

/**
 * Recommends a scaled-up budget after budget exhaustion or timeout.
 * Never shrinks budget (scope ⊥ budget); enforces cold-start floors and safe ceilings.
 */
export function scaleBudgetForReinvocation(
  providerKind: ProviderKind,
  current: CurrentBudgetSnapshot,
): BudgetOverride {
  return getAdapter(providerKind).scaleBudgetForReinvocation(current);
}
