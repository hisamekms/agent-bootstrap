import {
  stopCodesByKind,
  stopKindOfCode,
  type StopCode,
} from "../generated/domain/stop-codes.ts";
import type { StopKind } from "../generated/domain/Workflow.ts";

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

const stopKindNames = {
  HumanOnly: "human-only",
  Diagnosable: "diagnosable",
  ScopeRecovery: "scope-recovery",
  BoundaryViolation: "boundary-violation",
  BudgetExhausted: "budget-exhausted",
} as const satisfies Record<StopKind, string>;

type StopCodeWire<
  Name extends string,
  Separator extends string = "",
> = Name extends `${infer First}${infer Rest}`
  ? First extends Lowercase<First>
    ? `${First}${StopCodeWire<Rest, "-">}`
    : `${Separator}${Lowercase<First>}${StopCodeWire<Rest, "-">}`
  : Name;

export function stopCodeToWire<Code extends StopCode>(
  code: Code,
): StopCodeWire<Code> {
  return code.replace(/(?!^)[A-Z]/g, "-$&").toLowerCase() as StopCodeWire<Code>;
}

type FixedStop = StopCodeWire<StopCode>;
type FixedStopOf<Kind extends StopKind> = StopCodeWire<
  (typeof stopCodesByKind)[Kind][number]
>;

// Exact lookup against the canonical wire spelling enforces the round trip.
const stopCodeByWire = new Map<string, StopCode>(
  Object.values(stopCodesByKind)
    .flat()
    .map((code) => [stopCodeToWire(code), code] as const),
);

export type BoundaryStop = FixedStopOf<"BoundaryViolation">;

export function isBoundaryStop(code: string): code is BoundaryStop {
  const name = stopCodeByWire.get(code);
  return name !== undefined && stopKindOfCode(name) === "BoundaryViolation";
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
      readonly code: FixedStopOf<"HumanOnly">;
      readonly diagnosable?: never;
    }
  | {
      readonly kind: "human-only";
      readonly code: FixedStopOf<"Diagnosable">;
      readonly diagnosable: true;
    }
  | {
      readonly kind: "scope-recovery";
      readonly code: "needs-scope" | FixedStopOf<"ScopeRecovery">;
    }
  | {
      readonly kind: "budget-exhausted";
      readonly code: FixedStopOf<"BudgetExhausted">;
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
    const name =
      typeof code === "string" ? stopCodeByWire.get(code) : undefined;
    if (name !== undefined) {
      const knownCode = code as FixedStop;
      const kind = stopKindNames[stopKindOfCode(name)];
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
