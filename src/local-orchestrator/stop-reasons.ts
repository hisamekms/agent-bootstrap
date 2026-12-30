import { storedObject } from "./stored-json.ts";
import {
  stopCodesByKind,
  stopKindOfCode,
  type StopCode,
} from "../generated/domain/stop-codes.ts";
import {
  capStopDeadline,
  checkInvestigatorCause,
  evaluateStopResume,
  normalizeStopCode,
  recoverableStopDecision,
  recoveryAttemptAllowed,
  recoveryCodeFamily,
  recoveryDeadlineStatus,
  recoveryExhaustion,
  stopDeadlineLimitMs,
  type RecoveryDeadline,
  type RecoveryExhaustion,
  type ResumeDecision,
  type StopKind,
} from "../generated/domain/Workflow.ts";

export interface RecoveryCause {
  readonly stage: string;
  readonly target: string;
  /** Fingerprint of the relevant evidence, computed or verified by the host. */
  readonly evidence: string;
}

export function parseRecoveryCause(value: unknown): RecoveryCause | undefined {
  const cause = storedObject(value);
  if (!cause) return;
  const { stage, target, evidence } = cause;
  if (
    typeof stage === "string" &&
    typeof target === "string" &&
    typeof evidence === "string"
  )
    return { ...cause, stage, target, evidence };
}

export function sameRecoveryCause(a: RecoveryCause, b: RecoveryCause): boolean {
  return (
    a.stage === b.stage && a.target === b.target && a.evidence === b.evidence
  );
}

export const recoveryAttemptKinds = [
  "flaky-check-retry",
  "transient-stage-retry",
  "investigator-stage-retry",
  "investigator-repair-action",
  "infrastructure-retry",
  "investigator-call",
  "planner-question",
  "planner-reask",
  "clean-rebase-rerun",
] as const;

export type RecoveryAttemptKind = (typeof recoveryAttemptKinds)[number];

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

export interface RecordedRecoveryAttempt {
  readonly kind?: unknown;
  readonly cause?: unknown;
  readonly stageRun?: unknown;
  readonly waitMs?: unknown;
}

export interface TaskRecoverySnapshot {
  /** Completed time spent executing automatic recovery work. */
  readonly elapsedMs: number;
  readonly attempts: readonly RecoveryAttempt[];
}

export const EMPTY_RECOVERY_SNAPSHOT: TaskRecoverySnapshot = {
  elapsedMs: 0,
  attempts: [],
};

export function parseRecoverySnapshot(
  value: Record<string, unknown> | null,
): { elapsedMs: number; attempts: readonly RecordedRecoveryAttempt[] } | null {
  if (!value) return null;
  // 旧記録の壁時計は能動回復時間として使えない。
  const elapsedMs =
    value.elapsedMs === undefined ? 0 : safeTime(value.elapsedMs);
  if (
    elapsedMs === undefined ||
    elapsedMs < 0 ||
    !Array.isArray(value.attempts)
  )
    return null;
  const entries: unknown[] = value.attempts;
  const attempts: RecordedRecoveryAttempt[] = [];
  for (const entry of entries) {
    const attempt = storedObject(entry);
    if (!attempt) return null;
    const { stageRun, waitMs, ...saved } = attempt;
    const kind = recoveryAttemptKinds.find((kind) => kind === attempt.kind);
    const cause = parseRecoveryCause(attempt.cause);
    if (!kind || !cause || checkInvestigatorCause(cause).length) return null;
    attempts.push({
      ...saved,
      kind,
      cause,
      ...(stageRun !== undefined && { stageRun }),
      ...(waitMs !== undefined && { waitMs }),
    });
  }
  return { attempts, elapsedMs };
}

const exhaustionNames = {
  None: null,
  Attempts: "attempts",
  ElapsedTime: "elapsed-time",
} as const satisfies Record<RecoveryExhaustion, string | null>;

export function assessRecoveryBudget(
  budget: TaskRecoveryBudget,
  snapshot: { attempts: unknown; elapsedMs: unknown },
) {
  const { attempts, elapsedMs } = snapshot;
  if (
    !Array.isArray(attempts) ||
    typeof elapsedMs !== "number" ||
    !Number.isSafeInteger(elapsedMs) ||
    elapsedMs < 0 ||
    !Number.isSafeInteger(budget.maxAttempts) ||
    budget.maxAttempts < 0 ||
    !Number.isSafeInteger(budget.maxElapsedMs) ||
    budget.maxElapsedMs < 0
  ) {
    throw new RangeError("Invalid Task recovery budget or elapsed time");
  }
  const attemptCount = attempts.length;
  return {
    attempts: attemptCount,
    elapsedMs,
    exhaustion:
      exhaustionNames[
        recoveryExhaustion(
          attemptCount,
          budget.maxAttempts,
          elapsedMs,
          budget.maxElapsedMs,
        )
      ],
  } as const;
}

export function accountRecoveryAttempt<Attempt>(
  budget: TaskRecoveryBudget,
  snapshot: { attempts: readonly Attempt[]; elapsedMs: unknown },
  attempt: RecoveryAttempt,
) {
  const usage = assessRecoveryBudget(budget, snapshot);
  if (!recoveryAttemptAllowed(usage.exhaustion !== null))
    return { ok: false, usage } as const;
  const next = {
    elapsedMs: usage.elapsedMs,
    attempts: [...snapshot.attempts, attempt],
  };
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

const stopKindByReason = {
  [stopKindNames.HumanOnly]: "HumanOnly",
  [stopKindNames.Diagnosable]: "Diagnosable",
  [stopKindNames.ScopeRecovery]: "ScopeRecovery",
  [stopKindNames.BoundaryViolation]: "BoundaryViolation",
  [stopKindNames.BudgetExhausted]: "BudgetExhausted",
  recoverable: undefined,
} as const satisfies Record<
  StopReason["kind"] | typeof stopKindNames.Diagnosable,
  StopKind | undefined
>;

export function stopKindFromReason(stop: {
  readonly kind: StopReason["kind"];
  readonly diagnosable?: true;
}): StopKind | undefined {
  const kind =
    stop.kind === "human-only" && stop.diagnosable
      ? stopKindNames.Diagnosable
      : stop.kind;
  return stopKindByReason[kind];
}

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

export function isRecoverableCode(value: unknown): value is RecoverableCode {
  return typeof value === "string" && isRecoverableHold(value);
}

export function isRecoverableHold(hold: string | null): boolean {
  return (
    hold !== null && recoveryCodeFamily(normalizeStopCode(hold)) !== "Other"
  );
}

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

export const DEFAULT_MAX_STOP_DEADLINE_MS = stopDeadlineLimitMs();

function stopField(input: unknown, key: string): unknown {
  if (input === null || typeof input !== "object") return undefined;
  return Object.getOwnPropertyDescriptor(input, key)?.value;
}

// 外部の時刻は安全な整数に限り、不正な値と欠損を undefined にそろえる。
export function safeTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : undefined;
}

function observedRecoveryDeadline(value: unknown): RecoveryDeadline {
  if (value === undefined) return { kind: "Missing" };
  const deadlineMs = safeTime(value);
  return deadlineMs === undefined
    ? { kind: "Invalid" }
    : { kind: "At", deadlineMs };
}

function evidenceId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function classifyStop(
  input: unknown,
  nowMs: number,
  maxDeadlineMs = DEFAULT_MAX_STOP_DEADLINE_MS,
): StopReason {
  const observedCode = stopField(input, "code");
  const code =
    typeof observedCode === "string"
      ? normalizeStopCode(observedCode)
      : undefined;
  const family = recoveryCodeFamily(code ?? "");
  if (family === "Other") {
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
  const requestedDeadline = observedRecoveryDeadline(
    stopField(input, "deadlineMs"),
  );
  const now = safeTime(nowMs);
  const deadline =
    requestedDeadline.kind === "At" && now !== undefined
      ? {
          ...requestedDeadline,
          deadlineMs: capStopDeadline(
            requestedDeadline.deadlineMs,
            now,
            maxDeadlineMs,
          ),
        }
      : requestedDeadline;
  const deadlineStatus = recoveryDeadlineStatus(now, deadline);

  let hostResponseId: string | undefined;
  let retryAtMs: number | undefined;
  let outageEventId: string | undefined;
  if (deadlineStatus === "Open" && family === "Timed") {
    const response = stopField(input, "hostResponse");
    const responseId = stopField(response, "id");
    retryAtMs = safeTime(stopField(response, "retryAtMs"));
    hostResponseId = evidenceId(responseId);
  } else if (deadlineStatus === "Open" && family === "Outage") {
    outageEventId = evidenceId(
      stopField(stopField(input, "networkEvent"), "id"),
    );
  }

  // The model has classified the normalized code as a recovery code.
  const recoveryCode = code as RecoverableCode;
  const decision = recoverableStopDecision(
    recoveryCode,
    family,
    now,
    deadline,
    hostResponseId !== undefined,
    retryAtMs,
    outageEventId !== undefined,
  );
  if (decision === "Recoverable" && deadline.kind === "At") {
    return {
      kind: "recoverable",
      code: recoveryCode,
      deadlineMs: deadline.deadlineMs,
      // A recoverable decision requires the observations for its family.
      condition:
        family === "Timed"
          ? {
              kind: "time",
              retryAtMs: retryAtMs!,
              hostResponseId: hostResponseId!,
            }
          : { kind: "condition", outageEventId: outageEventId! },
    };
  }
  return {
    kind: "human-only",
    code: recoveryCode,
    reason:
      decision === "DeadlineExpired" ? "deadline-expired" : "unverified-resume",
  };
}

const resumeDecisionNames = {
  Wait: "wait",
  Resume: "resume",
  Human: "human",
} as const satisfies Record<ResumeDecision, string>;

/** Network recovery observations come from the host's network events. */
export function evaluateResume(
  stop: Pick<
    Extract<StopReason, { kind: "recoverable" }>,
    "condition" | "deadlineMs"
  >,
  nowMs: number,
  recoveredOutageEventIds: readonly string[] = [],
): "wait" | "resume" | "human" {
  const now = safeTime(nowMs);
  if (now === undefined) return "human";
  const deadline = observedRecoveryDeadline(stop.deadlineMs);
  const { condition } = stop;
  if (condition === null || typeof condition !== "object") return "human";
  const retryAtMs =
    condition.kind === "time" ? safeTime(condition.retryAtMs) : undefined;
  return resumeDecisionNames[
    evaluateStopResume(
      now,
      deadline,
      condition.kind === "time",
      retryAtMs,
      condition.kind === "condition" &&
        recoveredOutageEventIds.includes(condition.outageEventId),
    )
  ];
}
