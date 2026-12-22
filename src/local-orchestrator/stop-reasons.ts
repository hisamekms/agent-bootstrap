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
  | "investigator-repair-action"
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
export const REVIEW_CONCERN_RECOVERY_MS = 60 * 60 * 1000;

export function reviewConcernRecoveryPending(
  updatedAt: string,
  now = Date.now(),
) {
  return now < Date.parse(updatedAt) + REVIEW_CONCERN_RECOVERY_MS;
}

export const CHECK_INFRASTRUCTURE_RETRIES = 2;
export const BASE_RETRY_MS = 15_000;

export interface TaskRecoverySnapshot {
  /** Completed time spent executing automatic recovery work. */
  readonly elapsedMs: number;
  readonly attempts: readonly RecoveryAttempt[];
}

export const EMPTY_RECOVERY_SNAPSHOT: TaskRecoverySnapshot = {
  elapsedMs: 0,
  attempts: [],
};

export function assessRecoveryBudget(
  budget: TaskRecoveryBudget,
  snapshot: TaskRecoverySnapshot,
) {
  const attempts = snapshot.attempts.length;
  const { elapsedMs } = snapshot;
  if (
    !Number.isSafeInteger(elapsedMs) ||
    elapsedMs < 0 ||
    !Number.isSafeInteger(budget.maxAttempts) ||
    budget.maxAttempts < 0 ||
    !Number.isSafeInteger(budget.maxElapsedMs) ||
    budget.maxElapsedMs < 0
  ) {
    throw new RangeError("Invalid Task recovery budget or elapsed time");
  }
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
) {
  const usage = assessRecoveryBudget(budget, snapshot);
  if (usage.exhaustion !== null) return { ok: false, usage } as const;
  const next = { ...snapshot, attempts: [...snapshot.attempts, attempt] };
  return {
    ok: true,
    snapshot: next,
    usage: assessRecoveryBudget(budget, next),
  } as const;
}

// A diagnosable hold has no verified resume condition. The Investigator
// may propose a recovery, subject to the same host checks and budgets.
export const fixedStops = {
  "approval-inputs-unavailable": "human-only",
  "approval-stale": "human-only",
  "merge-blocked": "human-only",
  "merge-unconfirmed": "human-only",
  "merge-rejected": "human-only",
  "merge-method-not-allowed": "human-only",
  "remote-checks-failed": "human-only",
  "remote-merge-queue": "human-only",
  "pr-retargeted": "human-only",
  "auth-required": "human-only",
  "authentication-failed": "human-only",
  "auto-merge-enabled": "human-only",
  "check-config-invalid": "human-only",
  "codex-auth": "human-only",
  "config-invalid": "human-only",
  "credentials-detached": "human-only",
  "env-unconfigured": "human-only",
  "env-update-disabled": "human-only",
  "environment-resolve-config-changed": "human-only",
  "environment-resolve-interrupted": "human-only",
  "foreign-head": "human-only",
  "goal-dependency-invalid": "human-only",
  "goal-text-too-large": "human-only",
  "goal-waiting": "human-only",
  "host-check-env-missing": "human-only",
  "host-check-inputs-unavailable": "human-only",
  "host-check-required": "human-only",
  "host-check-fault": "human-only",
  "host-check-interrupted": "human-only",
  "executor-question": "human-only",
  "question-session-unavailable": "human-only",
  "human-review": "human-only",
  "human-review-diff-unavailable": "human-only",
  "human-review-required": "human-only",
  "instruction-layer-invalid": "human-only",
  "instruction-layer-too-large": "human-only",
  "instruction-layer-unreadable": "human-only",
  "merged-unbound": "human-only",
  "missing-goal-note": "human-only",
  "no-gates": "human-only",
  "gates-skipped": "human-only",
  "planner-input-too-large": "human-only",
  "planner-overturn-pending": "human-only",
  "pr-closed": "human-only",
  "publish-close-unconfirmed": "human-only",
  "publish-comment-unsupported": "human-only",
  "publish-disabled": "human-only",
  "publish-failed": "human-only",
  "publish-invalid-title": "human-only",
  "publish-not-ready": "human-only",
  "publish-poll-failed": "human-only",
  "publish-pr-failed": "human-only",
  "publish-push-failed": "human-only",
  "publish-remote-head-changed": "human-only",
  "publish-unavailable": "human-only",
  "recovery-deadline-passed": "human-only",
  "remote-head-mismatch": "human-only",
  "scope-change": "human-only",
  "secret-test-required": "human-only",
  "siwc-missing": "human-only",
  "siwc-rejected": "human-only",
  "siwc-unavailable": "human-only",
  specification: "human-only",
  "toolchain-profile": "human-only",
  "unexpected-pr-state": "human-only",
  "usage-limit": "human-only",
  "verification-config-changed": "human-only",
  "verification-unconfigured": "human-only",
  "withdraw-pending": "human-only",
  "worker-path-rules-too-large": "human-only",
  "workflow-v1-configured": "human-only",

  "actor-failed": "diagnosable",
  "actor-unavailable": "diagnosable",
  "attempt-open-failed": "diagnosable",
  "base-import-failed": "diagnosable",
  "base-unavailable": "diagnosable",
  "branch-collision": "diagnosable",
  "candidate-failed": "diagnosable",
  "check-command-not-found": "diagnosable",
  "conductor-error": "diagnosable",
  "context-mismatch": "diagnosable",
  "contract-violation": "diagnosable",
  "directory-path": "diagnosable",
  "env-build-failed": "diagnosable",
  "env-fetch-failed": "diagnosable",
  "env-missing": "diagnosable",
  "env-output-collision": "diagnosable",
  "env-update-out-of-scope": "diagnosable",
  "file-limits": "diagnosable",
  "goal-base-mismatch": "diagnosable",
  "host-check-verification-required": "diagnosable",
  "host-error": "diagnosable",
  "investigator-human": "human-only",
  "investigator-replan": "human-only",
  "scope-replan": "scope-recovery",
  "repair-failed": "human-only",
  stalled: "diagnosable",
  environment: "diagnosable",
  infrastructure: "diagnosable",
  flaky: "diagnosable",
  "integration-interrupted": "diagnosable",
  "integration-rejected": "diagnosable",
  interrupted: "diagnosable",
  "invalid-commit-subject": "diagnosable",
  "invalid-transition": "diagnosable",
  "mount-busy": "diagnosable",
  "needs-scope": "diagnosable",
  "no-changes": "diagnosable",
  "prompt-too-large": "diagnosable",
  "queue-full": "diagnosable",
  "read-failed": "diagnosable",
  "rebase-empty": "diagnosable",
  recycled: "diagnosable",
  "review-concern": "diagnosable",
  "scope-request-unrecorded": "diagnosable",
  "session-busy": "diagnosable",
  "session-ended": "diagnosable",
  "session-state-invalid": "diagnosable",
  "session-state-too-large": "diagnosable",
  "shell-disabled": "diagnosable",
  "stale-base": "diagnosable",
  "task-constraints": "diagnosable",
  "timed-out": "diagnosable",
  "verification-diff-unavailable": "diagnosable",
  "verification-failed": "diagnosable",
  "verification-infrastructure": "diagnosable",
  "verification-selection-changed": "diagnosable",
  "volume-detached": "diagnosable",
  "write-failed": "diagnosable",

  "audit-write-failed": "boundary-violation",
  "authority-escalation": "boundary-violation",
  "candidate-mismatch": "boundary-violation",
  "check-approval-required": "boundary-violation",
  "config-tampered": "boundary-violation",
  "host-check-tampered": "boundary-violation",
  "credential-leak": "boundary-violation",
  "env-lock-mismatch": "boundary-violation",
  "host-audit-unavailable": "boundary-violation",
  "integration-evidence": "boundary-violation",
  "integration-uncertain": "boundary-violation",
  "path-violation": "boundary-violation",
  "publish-audit-failed": "boundary-violation",
  "publish-destination-changed": "boundary-violation",
  "publish-screen-blocked": "boundary-violation",
  "publish-stale-head": "boundary-violation",
  "scan-incomplete": "boundary-violation",
  "unauthorized-external-effect": "boundary-violation",
  "unauthorized-network": "boundary-violation",
  "unsafe-input-symlink": "boundary-violation",
  "vm-boundary": "boundary-violation",
  "volume-quarantined": "boundary-violation",

  "budget-exceeded": "budget-exhausted",
  "checkpoint-limit": "budget-exhausted",
  "clean-rebase-limit": "budget-exhausted",
  "collision-limit": "budget-exhausted",
  "interrupted-limit": "budget-exhausted",
  "journal-attempt-limit": "budget-exhausted",
  "replan-limit": "budget-exhausted",
  "repeated-scope-request": "budget-exhausted",
  "replan-retry-limit": "budget-exhausted",
  "revision-limit": "budget-exhausted",
  "round-trip-limit": "budget-exhausted",
  "stage-retry-limit": "budget-exhausted",
  "task-budget": "budget-exhausted",
} as const;

type FixedStop = keyof typeof fixedStops;
type FixedStopOf<Kind extends (typeof fixedStops)[FixedStop]> = {
  [Code in FixedStop]: (typeof fixedStops)[Code] extends Kind ? Code : never;
}[FixedStop];

export type BoundaryStop = FixedStopOf<"boundary-violation">;

export function isBoundaryStop(code: string): code is BoundaryStop {
  return (
    Object.hasOwn(fixedStops, code) &&
    fixedStops[code as FixedStop] === "boundary-violation"
  );
}

type TimedRecoveryCode =
  // "rate-limit" remains readable in audit records written before the rename.
  "rate-limited" | "rate-limit" | "transient-stage-retry";

type RecoverableCode = TimedRecoveryCode | "host-network-outage";

export type ResumeCondition =
  | {
      readonly kind: "time";
      readonly retryAtMs: number;
      readonly hostResponseId: string;
    }
  | { readonly kind: "condition"; readonly outageEventId: string };

export type StopInput =
  | { readonly code: FixedStop }
  | {
      readonly code: TimedRecoveryCode;
      readonly deadlineMs?: number;
      readonly hostResponse?: {
        readonly id: string;
        readonly retryAtMs: number;
      };
    }
  | {
      readonly code: "host-network-outage";
      readonly deadlineMs?: number;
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
      readonly code: FixedStopOf<"human-only">;
      readonly diagnosable?: never;
    }
  | {
      readonly kind: "human-only";
      readonly code: FixedStopOf<"diagnosable">;
      readonly diagnosable: true;
    }
  | {
      readonly kind: "scope-recovery";
      readonly code: "needs-scope" | FixedStopOf<"scope-recovery">;
    }
  | {
      readonly kind: "budget-exhausted";
      readonly code: FixedStopOf<"budget-exhausted">;
    }
  | {
      readonly kind: "human-only";
      readonly code: RecoverableCode;
      readonly diagnosable?: never;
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
  const observedCode = stopField(input, "code");
  const code = observedCode === "rate-limit" ? "rate-limited" : observedCode;
  if (
    code !== "rate-limited" &&
    code !== "transient-stage-retry" &&
    code !== "host-network-outage"
  ) {
    if (typeof code === "string" && Object.hasOwn(fixedStops, code)) {
      const knownCode = code as FixedStop;
      const kind = fixedStops[knownCode];
      return (
        kind === "diagnosable"
          ? { kind: "human-only", code: knownCode, diagnosable: true }
          : { kind, code: knownCode }
      ) as StopReason;
    }
    return {
      kind: "boundary-violation",
      code: "unknown-stop",
      ...(typeof code === "string" ? { originalCode: code.slice(0, 256) } : {}),
    };
  }

  if (!Number.isSafeInteger(maxDeadlineMs) || maxDeadlineMs < 0)
    throw new RangeError("Invalid maximum stop deadline");
  const requestedDeadline = stopField(input, "deadlineMs");
  if (requestedDeadline === undefined)
    return { kind: "human-only", code, reason: "unverified-resume" };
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
      (code === "transient-stage-retry" || retryAtMs < deadlineMs)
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
