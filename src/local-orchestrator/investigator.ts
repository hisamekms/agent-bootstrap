import {
  arrayField,
  containsCredential,
  enumField,
  matchesAnswer,
  objectField,
  stringField,
  toTransportSchema,
} from "./policy-answer-schema.ts";
import type { AnswerValue } from "./policy-answer-schema.ts";
import type { GoalNote, GoalNoteCredentialScanner } from "./goal-note.ts";
import { sameRecoveryCause } from "./stop-reasons.ts";
import type { RecoveryCause, StopReason } from "./stop-reasons.ts";

export const repairClasses = [
  "environment",
  "flaky",
  "infrastructure",
] as const;
export type RepairClass = (typeof repairClasses)[number];
export const repairActions = [
  "retry-stage",
  "resume-task",
  "restart-task-vm",
  "release-slot",
  "restart-workplace-component",
] as const;
export type RepairAction = (typeof repairActions)[number];

const repairDraftSchema = {
  ...objectField({
    title: stringField(200),
    objective: stringField(2000),
    acceptance: arrayField(stringField(1000), 12, 1),
    trustBoundary: enumField("touches", "clear", "uncertain"),
  }),
  maxJsonBytes: 3000,
};
export type RepairDraft = AnswerValue<typeof repairDraftSchema>;

export const investigatorAnswerSchema = objectField(
  {
    class: enumField("task-content", ...repairClasses, "ab-code", "unknown"),
    evidence: arrayField(
      objectField({
        kind: enumField("check-run", "trace", "log"),
        ref: stringField(1024),
      }),
      32,
      1,
    ),
    recommended: enumField("executor-fix", "replan", ...repairActions, "human"),
    repairDraft: { anyOf: [repairDraftSchema, { type: "null" }] },
  },
  "repairDraft",
);

/** Pass this schema to `--json-schema`. The host parser always enforces the full bounds. */
export const investigatorAnswerTransportSchema = toTransportSchema(
  investigatorAnswerSchema,
);
export const codexInvestigatorAnswerTransportSchema = toTransportSchema(
  investigatorAnswerSchema,
  "null",
);

export type Diagnosis = AnswerValue<typeof investigatorAnswerSchema>;
export type DiagnosisResult =
  | { readonly ok: true; readonly diagnosis: Diagnosis }
  | {
      readonly ok: false;
      readonly error: "invalid-json" | "invalid-diagnosis" | "credential-leak";
    };

export function parseDiagnosis(
  input: unknown,
  scan: GoalNoteCredentialScanner,
): DiagnosisResult {
  let value = input;
  if (typeof input === "string") {
    // Screen the raw text first: oversized or unparseable text is still screened.
    if (scan(input)) return { ok: false, error: "credential-leak" };
    if (Buffer.byteLength(input) > 256 * 1024)
      return { ok: false, error: "invalid-diagnosis" };
    try {
      value = JSON.parse(input);
    } catch {
      return { ok: false, error: "invalid-json" };
    }
  }
  if (containsCredential(value, scan))
    return { ok: false, error: "credential-leak" };
  return matchesAnswer(investigatorAnswerSchema, value) &&
    (value.class === "ab-code"
      ? value.recommended === "human" && !!value.repairDraft
      : !value.repairDraft)
    ? { ok: true, diagnosis: value }
    : { ok: false, error: "invalid-diagnosis" };
}

type PriorHolds =
  | {
      readonly policy: "pr5";
      readonly previouslyDiagnosed: boolean;
      readonly replacedTaskClass?: Diagnosis["class"];
    }
  | {
      readonly policy: "pr6";
      readonly previouslyDiagnosedCauses: readonly RecoveryCause[];
      readonly currentCause: RecoveryCause;
      readonly replacedTaskDiagnosis?: {
        readonly class: Diagnosis["class"];
        readonly cause: RecoveryCause;
      };
    };

export interface DiagnosisState {
  readonly stop?: StopReason;
  readonly taskBudgetExhausted: boolean;
  readonly roundTrips: number;
  readonly roundTripLimit: number;
  readonly collisions: number;
  readonly collisionLimit: number;
  readonly stageRetries: number;
  readonly stageRetryLimit: number;
  readonly consecutiveReplans: number;
  /** Host eligibility includes Task origin and whether replacement stays within the Goal. */
  readonly mayReplaceTask: boolean;
  readonly holds: PriorHolds;
}

export type DiagnosisDecision =
  | {
      readonly action: "human";
      readonly reason:
        | "hard-stop"
        | "human-only-stop"
        | Extract<StopReason, { kind: "budget-exhausted" }>["code"]
        | "repeat-hold"
        | "investigator-failed"
        | "review-concern-recovery-timeout"
        | "missing-goal-note"
        | "goal-handoff-unavailable"
        | "credential-leak"
        | "scan-incomplete"
        | "invalid-diagnosis"
        | "unknown-class"
        | "repeat-replacement-class"
        | "replacement-requires-human"
        | "executor-session-unavailable"
        | "stage-not-retryable"
        | "recommended-human"
        | "repair-action-rejected"
        | "repair-attempt-limit"
        | "repair-action-limit";
    }
  | {
      readonly action: "use-resume-policy";
      readonly reason: "recoverable-stop";
    }
  | {
      readonly action: "executor-fix";
      readonly reason: "recommended-executor-fix";
      readonly roundTrips: number;
    }
  | { readonly action: "replan"; readonly reason: "recommended-replan" }
  | {
      readonly action: "retry-stage";
      readonly reason: "recommended-retry-stage" | "unknown-review-concern";
      readonly stageRetries: number;
    }
  | {
      readonly action: Exclude<RepairAction, "retry-stage">;
      readonly reason: "recommended-repair-action";
    };

export function nextConsecutiveReplans(
  count: number,
  event: "merged" | "replanned",
): number {
  return event === "merged" ? 0 : count + 1;
}

export function routeDiagnosis(
  result: DiagnosisResult | "failed",
  state: DiagnosisState,
): DiagnosisDecision {
  const { stop, holds } = state;
  if (
    stop?.kind === "boundary-violation" ||
    (result !== "failed" && !result.ok && result.error === "credential-leak")
  )
    return { action: "human", reason: "hard-stop" };
  if (stop?.kind === "human-only" && !stop.diagnosable)
    return { action: "human", reason: "human-only-stop" };
  if (stop?.kind === "budget-exhausted")
    return { action: "human", reason: stop.code };
  if (state.taskBudgetExhausted)
    return { action: "human", reason: "task-budget" };
  // Round trips measure the Task's content quality: at the limit the Task
  // goes to the Operator whatever the diagnosis recommends.
  if (state.roundTrips >= state.roundTripLimit)
    return { action: "human", reason: "round-trip-limit" };
  if (state.collisions >= state.collisionLimit)
    return { action: "human", reason: "collision-limit" };
  if (stop?.kind === "recoverable")
    return { action: "use-resume-policy", reason: "recoverable-stop" };

  const repeatHold =
    holds.policy === "pr5"
      ? holds.previouslyDiagnosed
      : holds.previouslyDiagnosedCauses.some((cause) =>
          sameRecoveryCause(cause, holds.currentCause),
        );
  if (repeatHold) return { action: "human", reason: "repeat-hold" };
  if (result === "failed")
    return { action: "human", reason: "investigator-failed" };
  if (!result.ok) return { action: "human", reason: "invalid-diagnosis" };

  const diagnosis = result.diagnosis;
  if (diagnosis.class === "unknown")
    return { action: "human", reason: "unknown-class" };
  const repeatedReplacement =
    holds.policy === "pr5"
      ? holds.replacedTaskClass === diagnosis.class
      : holds.replacedTaskDiagnosis?.class === diagnosis.class &&
        holds.replacedTaskDiagnosis.cause.stage === holds.currentCause.stage &&
        holds.replacedTaskDiagnosis.cause.target === holds.currentCause.target;
  if (repeatedReplacement)
    return { action: "human", reason: "repeat-replacement-class" };

  switch (diagnosis.recommended) {
    case "executor-fix":
      return {
        action: "executor-fix",
        reason: "recommended-executor-fix",
        roundTrips: state.roundTrips + 1,
      };
    case "replan":
      if (state.consecutiveReplans >= DIAGNOSIS_REPLAN_LIMIT)
        return { action: "human", reason: "replan-limit" };
      return state.mayReplaceTask
        ? { action: "replan", reason: "recommended-replan" }
        : { action: "human", reason: "replacement-requires-human" };
    case "retry-stage":
      if (state.stageRetries >= state.stageRetryLimit)
        return { action: "human", reason: "stage-retry-limit" };
      return {
        action: "retry-stage",
        reason: "recommended-retry-stage",
        stageRetries: state.stageRetries + 1,
      };
    case "human":
      return { action: "human", reason: "recommended-human" };
    default:
      // These operations require the host's repair-specific preconditions.
      return { action: "human", reason: "repair-action-rejected" };
  }
}

export interface InvestigatorInput {
  executionId: string;
  taskId: string;
  note: GoalNote;
  trace: unknown;
  checks: unknown;
  reviewFindings?: string;
  guestOutput: string | null;
  repair?: "stalled" | RepairClass;
}

export const DIAGNOSIS_REPLAN_LIMIT = 2;
export const INVESTIGATOR_STAGE_RETRY_LIMIT = 1;
