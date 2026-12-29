// main 56e7082b の investigator-runtime.ts 686〜791 行。
// 候補に入るまでの条件式を写し、DB 読み出しを入力の事実に置き換えた。
export interface TargetFacts {
  validStage: boolean;
  stage: string;
  holdReason: string | null;
  currentRoute?: string;
  previousRoute?: string;
  investigate: boolean;
  reviewExpired: boolean;
  priorReviewConcern: boolean;
  goalBoundary: boolean;
  goalWaiting: boolean;
  recoveryWaiting: boolean;
  stop: { kind: string; diagnosable: boolean; code: string };
  revision: number;
  prior?: { revision: number; decision?: { reason: string | null } };
  sameCause: boolean;
  hasSnapshot: boolean;
  exhausted: boolean;
  fallbackExhausted: boolean;
  invalidRepair: boolean;
  invalidOrigin: boolean;
  malformed: boolean;
  run?: { validCause: boolean; executionId: unknown; attachment: unknown };
}

const hostRetryReasons = new Set([
  "check-retry",
  "goal-note-scan-retry",
  "host-recovery-resumed",
  "recovery-resumed",
]);

export function target(facts: TargetFacts) {
  const { stage, holdReason, run, revision, prior, stop } = facts;
  if (!facts.validStage) return "RejectStage";
  if (
    holdReason === "replan-retry-limit" ||
    holdReason === "repeated-scope-request" ||
    (holdReason === "replan-limit" &&
      (facts.currentRoute === "human" || facts.previousRoute === "replan"))
  )
    return "Excluded";

  const replanning =
    holdReason === "investigator-replan" || holdReason === "scope-replan";
  const reviewConcern =
    stage === "ai-review" && holdReason === "review-concern"
      ? { repeated: facts.priorReviewConcern }
      : undefined;
  const reviewConcernExpired = reviewConcern && !run && facts.reviewExpired;
  if (
    !run &&
    !reviewConcernExpired &&
    ((!facts.investigate && !replanning && !reviewConcern) ||
      facts.goalBoundary ||
      facts.goalWaiting ||
      facts.recoveryWaiting ||
      (stage === "plan" && holdReason === "base-unavailable") ||
      hostRetryReasons.has(holdReason!))
  )
    return "Excluded";

  const eligible = stop.kind === "human-only" && stop.diagnosable;
  const attachment =
    stop.kind === "budget-exhausted" && stop.code !== "task-budget";
  if (
    !replanning &&
    (prior?.revision === revision ||
      (!run &&
        !reviewConcernExpired &&
        !reviewConcern?.repeated &&
        !eligible &&
        !attachment))
  )
    return "Excluded";

  const exhausted = facts.hasSnapshot && facts.exhausted;
  const previous = facts.sameCause;
  if (
    !replanning &&
    !run &&
    !reviewConcernExpired &&
    !reviewConcern?.repeated &&
    attachment &&
    (exhausted ||
      (!facts.hasSnapshot && facts.fallbackExhausted) ||
      (prior?.revision === revision - 1 &&
        prior.decision?.reason === holdReason) ||
      (previous && !reviewConcern))
  )
    return "Excluded";

  if (facts.invalidRepair) return "RejectRepairRecord";
  if (
    facts.malformed ||
    facts.invalidOrigin ||
    !facts.hasSnapshot ||
    (run &&
      (!run.validCause ||
        typeof run.executionId !== "string" ||
        run.executionId === "" ||
        typeof run.attachment !== "boolean"))
  )
    return "RejectRoutingRecord";
  return "Target";
}
