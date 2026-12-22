import type { V2HostCheckJob } from "../../src/local-orchestrator/v2-host-check-store.ts";
import type {
  V2CheckApprovalRequest,
  V2Task,
  v2LatestReviewDecision,
} from "../../src/local-orchestrator/workflow-store.ts";

export type V2TaskAction =
  | "approve"
  | "revise"
  | "rebuild"
  | "withdraw"
  | "resume"
  | "accept-merged"
  | "close-as-withdrawn"
  | "approve-checks"
  | "reject-checks";

export type TaskActionHostCheck =
  (Pick<V2HostCheckJob, "status"> & { workflow?: "v2" }) | null;

export function runningV2HostCheckError(job: TaskActionHostCheck) {
  return job?.status === "running" && "workflow" in job
    ? "host-check-blocked"
    : null;
}

type ActionState = Pick<V2Task, "stage" | "holdReason" | "revision">;

export function v2TaskActionBlockedByGoalDiscard(action: V2TaskAction) {
  return (
    action !== "withdraw" &&
    action !== "resume" &&
    action !== "accept-merged" &&
    action !== "close-as-withdrawn"
  );
}

export function v2TaskActionStateError(
  action: V2TaskAction,
  facts: {
    state: ActionState | null;
    revision: number;
    goalDiscarding: boolean;
    hostCheckPresent: boolean;
  },
) {
  if (facts.goalDiscarding && v2TaskActionBlockedByGoalDiscard(action))
    return "goal-discarding";
  const { state } = facts;
  if (
    !state ||
    state.revision !== facts.revision ||
    state.stage === "done" ||
    state.stage === "withdrawn" ||
    (action === "rebuild" &&
      (state.holdReason !== "collision-limit" || state.stage === "plan")) ||
    state.holdReason === "withdraw-pending" ||
    (state.holdReason === "planner-overturn-pending" &&
      action !== "withdraw") ||
    facts.hostCheckPresent
  )
    return "invalid-transition";
  return null;
}

export function plannerOverturnError(facts: {
  state: Pick<V2Task, "stage" | "holdReason"> | null;
  goalStatus: "active" | "done" | "cancelled" | undefined;
  hostCheck: TaskActionHostCheck;
  goalDiscarding: boolean;
  hasJournalRoom: boolean;
  unresolvedMerge: boolean;
  hasAnswer: boolean;
}) {
  const blocked = runningV2HostCheckError(facts.hostCheck);
  if (blocked) return blocked;
  const { state, goalStatus } = facts;
  if (
    !state ||
    facts.hostCheck ||
    (goalStatus !== "active" && goalStatus !== "done")
  )
    return "invalid-transition";
  if (facts.goalDiscarding) return "goal-discarding";
  if (state.stage !== "done") {
    if (
      goalStatus !== "active" ||
      state.stage === "plan" ||
      state.stage === "withdrawn" ||
      state.holdReason ||
      !facts.hasJournalRoom
    )
      return "invalid-transition";
    if (facts.unresolvedMerge) return "merge-in-flight";
  }
  return facts.hasAnswer ? null : "invalid-transition";
}

export function v2TaskCheckRequestMatches(
  state: Pick<V2Task, "stage" | "candidateCommit" | "baseMainCommit">,
  request: Pick<V2CheckApprovalRequest, "head" | "base"> | null,
  configured: boolean,
) {
  return (
    request !== null &&
    state.stage === "check" &&
    configured &&
    request.head === state.candidateCommit &&
    request.base === state.baseMainCommit
  );
}

type ActionFacts = {
  state: Pick<V2Task, "stage" | "holdReason" | "prNumber">;
  publishReady: boolean;
  latestReviewKind:
    NonNullable<ReturnType<typeof v2LatestReviewDecision>>["kind"] | undefined;
  unresolvedMerge: boolean;
  checkRequestMatches: boolean;
  checkConfigurationCurrent: boolean;
  heldMergeObserved: boolean;
  plannerOverturnBoundaryHeld: boolean;
};

export function resumableV2Hold(
  { stage, holdReason }: Pick<V2Task, "stage" | "holdReason">,
  plannerOverturnBoundaryHeld = false,
) {
  return (
    !!holdReason &&
    holdReason !== "executor-question" &&
    holdReason !== "planner-overturn-pending" &&
    holdReason !== "merged-unbound" &&
    !(
      stage === "check" &&
      !plannerOverturnBoundaryHeld &&
      (holdReason === "credential-leak" || holdReason === "scan-incomplete")
    )
  );
}

export function v2TaskActionDecision(action: V2TaskAction, facts: ActionFacts) {
  const { stage, holdReason, prNumber } = facts.state;
  if (
    (action === "approve" || action === "revise") &&
    (holdReason ||
      !prNumber ||
      !(
        (stage === "human-review" && facts.publishReady) ||
        (action === "revise" &&
          stage === "merge-queue" &&
          facts.latestReviewKind === "rule" &&
          !facts.unresolvedMerge)
      ))
  )
    return "invalid-transition";
  if (
    (action === "approve-checks" || action === "reject-checks") &&
    (!facts.checkRequestMatches ||
      (action === "approve-checks" && !facts.checkConfigurationCurrent))
  )
    return "invalid-transition";
  if (
    action === "resume" &&
    !resumableV2Hold(facts.state, facts.plannerOverturnBoundaryHeld)
  )
    return "invalid-transition";
  const resolvingMerge =
    action === "accept-merged" || action === "close-as-withdrawn";
  if (
    resolvingMerge !== (holdReason === "merged-unbound") ||
    (resolvingMerge && !facts.heldMergeObserved)
  )
    return "invalid-transition";
  return null;
}
