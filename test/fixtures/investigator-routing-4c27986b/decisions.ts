// Copied from origin/main at 4c27986bea2461387afaa46dc451bdb93b974cae.
import type {
  DiagnosisDecision,
  DiagnosisResult,
  DiagnosisState,
} from "../../../src/local-orchestrator/investigator.ts";
import type { RecoveryCause } from "../../../src/local-orchestrator/stop-reasons.ts";

export function sameRecoveryCause(a: RecoveryCause, b: RecoveryCause): boolean {
  return (
    a.stage === b.stage && a.target === b.target && a.evidence === b.evidence
  );
}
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
export const DIAGNOSIS_REPLAN_LIMIT = 2;
export const INVESTIGATOR_STAGE_RETRY_LIMIT = 1;
