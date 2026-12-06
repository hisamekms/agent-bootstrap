export interface RecoveryCause {
  readonly stage: string;
  readonly target: string;
  /** Fingerprint of the relevant evidence, computed or verified by the host. */
  readonly evidence: string;
}

export function sameRecoveryCause(a: RecoveryCause, b: RecoveryCause): boolean {
  return (
    a.stage === b.stage && a.target === b.target && a.evidence === b.evidence
  );
}

export type RecoveryAttemptKind =
  | "flaky-check-retry"
  | "transient-stage-retry"
  | "investigator-stage-retry"
  | "infrastructure-retry"
  | "investigator-call"
  | "planner-question"
  | "planner-reask"
  | "clean-rebase-rerun";

export interface RecoveryAttempt {
  readonly kind: RecoveryAttemptKind;
  readonly cause: RecoveryCause;
  readonly stageRun?: string;
  readonly waitMs?: number;
}

export interface TaskRecoveryBudget {
  readonly maxAttempts: number;
  readonly maxElapsedMs: number;
}

export const DEFAULT_TASK_RECOVERY_BUDGET: TaskRecoveryBudget = {
  maxAttempts: 24,
  maxElapsedMs: 6 * 60 * 60 * 1000,
};
export const DEFAULT_RECOVERY_DEADLINE_MS = 30 * 60 * 1000;
export const CHECK_INFRASTRUCTURE_RETRIES = 2;

export interface TaskRecoverySnapshot {
  /** Host timestamp when automatic recovery began for this Task. */
  readonly startedAtMs: number;
  /** Host-measured time spent in time- or condition-recoverable waits. */
  readonly pausedMs: number;
  readonly attempts: readonly RecoveryAttempt[];
}

export function assessRecoveryBudget(
  budget: TaskRecoveryBudget,
  snapshot: TaskRecoverySnapshot,
  nowMs: number,
) {
  const attempts = snapshot.attempts.length;
  const wallElapsedMs = nowMs - snapshot.startedAtMs;
  const { pausedMs } = snapshot;
  if (
    !Number.isSafeInteger(wallElapsedMs) ||
    wallElapsedMs < 0 ||
    !Number.isSafeInteger(pausedMs) ||
    pausedMs < 0 ||
    pausedMs > wallElapsedMs ||
    !Number.isSafeInteger(budget.maxAttempts) ||
    budget.maxAttempts < 0 ||
    !Number.isSafeInteger(budget.maxElapsedMs) ||
    budget.maxElapsedMs < 0
  ) {
    throw new RangeError("Invalid Task recovery budget or elapsed time");
  }
  const elapsedMs = wallElapsedMs - pausedMs;
  return {
    attempts,
    elapsedMs,
    exhaustion:
      attempts >= budget.maxAttempts
        ? "attempts"
        : elapsedMs >= budget.maxElapsedMs
          ? "elapsed-time"
          : null,
  } as const;
}

export function accountRecoveryAttempt(
  budget: TaskRecoveryBudget,
  snapshot: TaskRecoverySnapshot,
  attempt: RecoveryAttempt,
  nowMs: number,
) {
  const usage = assessRecoveryBudget(budget, snapshot, nowMs);
  if (usage.exhaustion !== null) return { ok: false, usage } as const;
  const next = { ...snapshot, attempts: [...snapshot.attempts, attempt] };
  return {
    ok: true,
    snapshot: next,
    usage: assessRecoveryBudget(budget, next, nowMs),
  } as const;
}

export type BoundaryStop =
  | "credential-leak"
  | "path-violation"
  | "unauthorized-network"
  | "scan-incomplete"
  | "vm-boundary"
  | "audit-write-failed"
  | "check-approval-required"
  | "unauthorized-external-effect"
  | "authority-escalation"
  | "unsafe-input-symlink"
  | "publish-screen-blocked"
  | "publish-audit-failed"
  | "host-audit-unavailable"
  | "publish-destination-changed"
  | "publish-stale-head";

type HumanStop =
  | "specification"
  | "scope-change"
  | "human-review"
  | "authentication-failed"
  | "secret-test-required"
  | "publish-disabled"
  | "unexpected-pr-state";

type BudgetStop =
  | "stage-retry-limit"
  | "task-budget"
  | "round-trip-limit"
  | "collision-limit"
  | "replan-limit"
  | "checkpoint-limit"
  | "journal-attempt-limit"
  | "interrupted-limit"
  | "clean-rebase-limit";

// Existing workflow codes retain their UI and operator action semantics.
const existingHumanStops = [
  "actor-failed",
  "auth-required",
  "rate-limited",
  "config-invalid",
  "instruction-layer-unreadable",
  "instruction-layer-too-large",
  "volume-quarantined",
  "publish-poll-failed",
  "publish-push-failed",
  "publish-pr-failed",
  "publish-invalid-title",
  "publish-close-unconfirmed",
  "approval-stale",
  "attempt-open-failed",
  "base-import-failed",
  "base-unavailable",
  "branch-collision",
  "candidate-failed",
  "check-config-invalid",
  "conductor-error",
  "no-changes",
  "needs-scope",
  "scope-request-unrecorded",
  "host-error",
  "verification-infrastructure",
  "verification-failed",
  "verification-unconfigured",
  "verification-config-changed",
  "host-check-required",
  "timed-out",
  "review-concern",
  "no-gates",
  "toolchain-profile",
  "stale-base",
  "mount-busy",
  "volume-detached",
  "env-missing",
  "env-build-failed",
  "env-update-disabled",
  "env-output-collision",
  "env-unconfigured",
  "pr-closed",
  "merged-unbound",
  "publish-not-ready",
  "rebase-empty",
  "remote-head-mismatch",
  "publish-remote-head-changed",
  "foreign-head",
  "auto-merge-enabled",
  "withdraw-pending",
  "workflow-v1-configured",
  "codex-auth",
  "publish-unavailable",
  "publish-failed",
] as const;
type ExistingHumanStop = (typeof existingHumanStops)[number];

const fixedStops = {
  "credential-leak": "boundary-violation",
  "path-violation": "boundary-violation",
  "unauthorized-network": "boundary-violation",
  "scan-incomplete": "boundary-violation",
  "vm-boundary": "boundary-violation",
  "audit-write-failed": "boundary-violation",
  "check-approval-required": "boundary-violation",
  "unauthorized-external-effect": "boundary-violation",
  "unsafe-input-symlink": "boundary-violation",
  "publish-screen-blocked": "boundary-violation",
  "publish-audit-failed": "boundary-violation",
  "host-audit-unavailable": "boundary-violation",
  "publish-destination-changed": "boundary-violation",
  "publish-stale-head": "boundary-violation",
  "authority-escalation": "boundary-violation",
  specification: "human-only",
  "scope-change": "human-only",
  "human-review": "human-only",
  "authentication-failed": "human-only",
  "secret-test-required": "human-only",
  "publish-disabled": "human-only",
  "unexpected-pr-state": "human-only",
  "stage-retry-limit": "budget-exhausted",
  "task-budget": "budget-exhausted",
  "round-trip-limit": "budget-exhausted",
  "collision-limit": "budget-exhausted",
  "replan-limit": "budget-exhausted",
  "checkpoint-limit": "budget-exhausted",
  "journal-attempt-limit": "budget-exhausted",
  "interrupted-limit": "budget-exhausted",
  "clean-rebase-limit": "budget-exhausted",
} as const satisfies Record<BoundaryStop | HumanStop | BudgetStop, string>;

type RecoverableCode =
  "rate-limit" | "host-network-outage" | "transient-stage-retry";

export type ResumeCondition =
  | {
      readonly kind: "time";
      readonly retryAtMs: number;
      readonly hostResponseId: string;
    }
  | { readonly kind: "condition"; readonly outageEventId: string };

export type StopInput =
  | { readonly code: keyof typeof fixedStops }
  | {
      readonly code: "rate-limit" | "transient-stage-retry";
      readonly deadlineMs: number;
      readonly hostResponse?: {
        readonly id: string;
        readonly retryAtMs: number;
      };
    }
  | {
      readonly code: "host-network-outage";
      readonly deadlineMs: number;
      readonly networkEvent?: { readonly id: string };
    };

export type StopReason =
  | { readonly kind: "boundary-violation"; readonly code: BoundaryStop }
  | {
      readonly kind: "boundary-violation";
      readonly code: "unknown-stop";
      readonly originalCode?: string;
    }
  | {
      readonly kind: "human-only";
      readonly code: HumanStop | ExistingHumanStop;
    }
  | { readonly kind: "budget-exhausted"; readonly code: BudgetStop }
  | {
      readonly kind: "human-only";
      readonly code: RecoverableCode;
      readonly reason: "deadline-expired" | "unverified-resume";
    }
  | {
      readonly kind: "recoverable";
      readonly code: RecoverableCode;
      readonly condition: ResumeCondition;
      readonly deadlineMs: number;
    };

export const DEFAULT_MAX_STOP_DEADLINE_MS = 24 * 60 * 60 * 1000;

function stopField(input: unknown, key: string): unknown {
  if (input === null || typeof input !== "object") return undefined;
  return Object.getOwnPropertyDescriptor(input, key)?.value;
}

export function classifyStop(
  input: unknown,
  nowMs: number,
  maxDeadlineMs = DEFAULT_MAX_STOP_DEADLINE_MS,
): StopReason {
  const code = stopField(input, "code");
  if (
    code !== "rate-limit" &&
    code !== "transient-stage-retry" &&
    code !== "host-network-outage"
  ) {
    if (typeof code === "string" && Object.hasOwn(fixedStops, code)) {
      const knownCode = code as keyof typeof fixedStops;
      return { kind: fixedStops[knownCode], code: knownCode } as StopReason;
    }
    const existing = existingHumanStops.find((entry) => entry === code);
    if (existing) return { kind: "human-only", code: existing };
    return {
      kind: "boundary-violation",
      code: "unknown-stop",
      ...(typeof code === "string" ? { originalCode: code.slice(0, 256) } : {}),
    };
  }

  if (!Number.isSafeInteger(maxDeadlineMs) || maxDeadlineMs < 0)
    throw new RangeError("Invalid maximum stop deadline");
  const requestedDeadline = stopField(input, "deadlineMs");
  if (
    !Number.isSafeInteger(nowMs) ||
    typeof requestedDeadline !== "number" ||
    !Number.isSafeInteger(requestedDeadline)
  ) {
    return { kind: "human-only", code, reason: "deadline-expired" };
  }
  const deadlineMs = Math.min(
    requestedDeadline,
    nowMs + Math.min(maxDeadlineMs, DEFAULT_MAX_STOP_DEADLINE_MS),
  );
  if (nowMs >= deadlineMs)
    return { kind: "human-only", code, reason: "deadline-expired" };

  if (code !== "host-network-outage") {
    const response = stopField(input, "hostResponse");
    const hostResponseId = stopField(response, "id");
    const retryAtMs = stopField(response, "retryAtMs");
    if (
      typeof hostResponseId === "string" &&
      hostResponseId.trim() &&
      typeof retryAtMs === "number" &&
      Number.isSafeInteger(retryAtMs) &&
      retryAtMs < deadlineMs
    ) {
      return {
        kind: "recoverable",
        code,
        deadlineMs,
        condition: {
          kind: "time",
          retryAtMs,
          hostResponseId,
        },
      };
    }
  } else {
    const outageEventId = stopField(stopField(input, "networkEvent"), "id");
    if (typeof outageEventId === "string" && outageEventId.trim()) {
      return {
        kind: "recoverable",
        code,
        deadlineMs,
        condition: { kind: "condition", outageEventId },
      };
    }
  }
  return { kind: "human-only", code, reason: "unverified-resume" };
}

/** Network recovery observations come from the host's network events. */
export function evaluateResume(
  stop: Extract<StopReason, { kind: "recoverable" }>,
  nowMs: number,
  recoveredOutageEventIds: readonly string[] = [],
): "wait" | "resume" | "human" {
  if (!Number.isSafeInteger(nowMs) || nowMs >= stop.deadlineMs) return "human";
  const { condition } = stop;
  const ready =
    condition.kind === "time"
      ? nowMs >= condition.retryAtMs
      : recoveredOutageEventIds.includes(condition.outageEventId);
  return ready ? "resume" : "wait";
}
