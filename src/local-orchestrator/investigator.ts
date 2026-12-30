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
import {
  checkInvestigatorCause,
  checkInvestigatorRoutingCounts,
  checkRouteDiagnosisInvestigatorRoutingRequires,
  diagnosisReplanLimit,
  investigatorCauseMatches,
  investigatorClassMatches,
  investigatorHardStop,
  investigatorReplacementMatches,
  investigatorRouteReason,
  investigatorStageRetryLimit,
  isRepairAction,
  makeInvestigatorRoutingId,
  nextDiagnosisReplanCount,
  nextInvestigatorStageRetryCount,
  nextTaskRoundTrip,
  type InvestigatorAnswer,
  type InvestigatorStop,
  type RepairAction as ModelRepairAction,
  type RouteDiagnosisInvestigatorRoutingParams,
} from "../generated/domain/Workflow.ts";
import { safeTime } from "./stop-reasons.ts";
import type { RecoveryCause, StopReason } from "./stop-reasons.ts";

// 修復クラスを追加するときは model/workflow/repair.dt の hostRepairCause も更新する。
export const repairClasses = [
  "environment",
  "flaky",
  "infrastructure",
] as const;
export type RepairClass = (typeof repairClasses)[number];
export const repairActionNames = {
  RetryStage: "retry-stage",
  ResumeTask: "resume-task",
  RestartTaskVm: "restart-task-vm",
  ReleaseSlot: "release-slot",
  RestartWorkplaceComponent: "restart-workplace-component",
} as const satisfies Record<ModelRepairAction, string>;
export type RepairAction = (typeof repairActionNames)[ModelRepairAction];
export const repairActionKinds = Object.fromEntries(
  Object.entries(repairActionNames).map(([action, name]) => [name, action]),
) as Record<RepairAction, ModelRepairAction>;
export const repairActions = Object.keys(repairActionKinds) as RepairAction[];

export function isRepairActionName(value: unknown): value is RepairAction {
  if (typeof value !== "string" || !Object.hasOwn(repairActionKinds, value))
    return false;
  return isRepairAction(repairActionKinds[value as RepairAction]);
}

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
  readonly stop?:
    | StopReason
    | Pick<Extract<StopReason, { kind: "recoverable" }>, "kind" | "code">;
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
        | "investigator-routing-record"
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
  return nextDiagnosisReplanCount(count, event === "merged");
}

function routingStop(stop: DiagnosisState["stop"]): InvestigatorStop {
  switch (stop?.kind) {
    case "boundary-violation":
      return { kind: "Boundary" };
    case "human-only":
      return { kind: "HumanOnly", diagnosable: stop.diagnosable === true };
    case "budget-exhausted":
      return { kind: "Exhausted" };
    case "recoverable":
      return { kind: "Recoverable" };
    default:
      return { kind: "Open" };
  }
}

function routingAnswer(result: DiagnosisResult | "failed"): InvestigatorAnswer {
  if (result === "failed") return { kind: "Failed" };
  if (!result.ok)
    return {
      kind: "Invalid",
      credentialLeak: result.error === "credential-leak",
    };
  return {
    kind: "Diagnosed",
    classification: result.diagnosis.class ?? undefined,
    recommended: result.diagnosis.recommended,
  };
}

export function validInvestigatorCause(value: unknown): value is RecoveryCause {
  if (!value || typeof value !== "object") return false;
  const { stage, target, evidence } = value as Record<string, unknown>;
  return (
    typeof stage === "string" &&
    typeof target === "string" &&
    typeof evidence === "string" &&
    !checkInvestigatorCause({ stage, target, evidence }).length
  );
}

// 診断の振り分けは永続化しない。モデルのコマンドには判定専用の ID を渡す。
const routingId = makeInvestigatorRoutingId("investigator-routing");
if (!routingId.ok) throw new Error("invalid-investigator-routing-id");
const pendingRouting = { id: routingId.value, state: "Pending" } as const;

export function routeDiagnosis(
  result: DiagnosisResult | "failed",
  state: DiagnosisState,
): DiagnosisDecision {
  const { stop, holds } = state;
  const modeledStop = routingStop(stop);
  const answer = routingAnswer(result);
  if (investigatorHardStop(modeledStop, answer))
    return { action: "human", reason: "hard-stop" };

  const roundTrips = safeTime(state.roundTrips);
  const collisions = safeTime(state.collisions);
  const roundTripLimit = safeTime(state.roundTripLimit);
  const collisionLimit = safeTime(state.collisionLimit);
  const stageRetryLimit = safeTime(state.stageRetryLimit);
  const stageRetries = safeTime(state.stageRetries);
  const consecutiveReplans = safeTime(state.consecutiveReplans);
  const counts = {
    ...(roundTrips !== undefined && { roundTrips }),
    ...(collisions !== undefined && { collisions }),
  };
  const params: RouteDiagnosisInvestigatorRoutingParams = {
    limits: {
      ...(roundTripLimit !== undefined && { roundTrips: roundTripLimit }),
      ...(collisionLimit !== undefined && { collisions: collisionLimit }),
      ...(stageRetryLimit !== undefined && { stageRetries: stageRetryLimit }),
    },
    ...(stageRetries !== undefined && { stageRetries }),
    ...(consecutiveReplans !== undefined && { consecutiveReplans }),
  };
  if (
    checkInvestigatorRoutingCounts(counts).length ||
    checkRouteDiagnosisInvestigatorRoutingRequires(pendingRouting, params) ||
    (holds.policy === "pr6" &&
      (!validInvestigatorCause(holds.currentCause) ||
        !holds.previouslyDiagnosedCauses.every(validInvestigatorCause) ||
        (holds.replacedTaskDiagnosis &&
          !validInvestigatorCause(holds.replacedTaskDiagnosis.cause))))
  )
    return { action: "human", reason: "investigator-routing-record" };

  const repeatHold =
    holds.policy === "pr5"
      ? holds.previouslyDiagnosed
      : holds.previouslyDiagnosedCauses.some((cause) =>
          investigatorCauseMatches(cause, holds.currentCause),
        );
  const replaced =
    holds.policy === "pr6" ? holds.replacedTaskDiagnosis : undefined;
  const diagnosis =
    result !== "failed" && result.ok ? result.diagnosis : undefined;
  // pr5 の古い分類では null と未設定を別の値として照合する。
  const repeatedReplacement =
    !!diagnosis &&
    (holds.policy === "pr5"
      ? (holds.replacedTaskClass === null) === (diagnosis.class === null) &&
        investigatorClassMatches(holds.replacedTaskClass, diagnosis.class)
      : !!replaced &&
        diagnosis.class != null &&
        investigatorReplacementMatches(
          replaced.class,
          diagnosis.class,
          replaced.cause,
          holds.currentCause,
        ));
  const reason = investigatorRouteReason(
    modeledStop,
    answer,
    state.taskBudgetExhausted,
    counts,
    params.limits,
    repeatHold,
    repeatedReplacement,
    state.mayReplaceTask,
    stageRetries,
    consecutiveReplans,
  );
  switch (reason) {
    case "recorded-budget-stop":
      if (stop?.kind === "budget-exhausted")
        return { action: "human", reason: stop.code };
      return { action: "human", reason: "investigator-routing-record" };
    case "recoverable-stop":
      return { action: "use-resume-policy", reason };
    case "recommended-executor-fix":
      return {
        action: "executor-fix",
        reason,
        roundTrips: nextTaskRoundTrip(roundTrips!),
      };
    case "recommended-replan":
      return { action: "replan", reason };
    case "recommended-retry-stage":
      return {
        action: "retry-stage",
        reason,
        stageRetries: nextInvestigatorStageRetryCount(stageRetries!),
      };
    default:
      return {
        action: "human",
        reason: reason as Extract<
          DiagnosisDecision,
          { action: "human" }
        >["reason"],
      };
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

export const DIAGNOSIS_REPLAN_LIMIT = diagnosisReplanLimit();
export const INVESTIGATOR_STAGE_RETRY_LIMIT = investigatorStageRetryLimit();
