// Workplace imports this module into its browser bundle.
import {
  checkHoldCode,
  checkRequestCommitMatches,
  isTaskAction,
  isTaskActionStage,
  plannerOverturnDecision,
  resumableTaskActionHold,
  runningTaskActionHostCheck,
  taskActionAllowed,
  taskActionBlockedByGoalDiscard,
  taskActionStateDecision,
  taskCheckRequestMatches,
  type PlannerOverturnResult,
  type TaskAction,
  type TaskActionHold,
  type TaskActionStage,
  type TaskActionState,
} from "../generated/domain/Workflow.ts";
import type { V2HostCheckJob } from "./v2-host-check-store.ts";
import type { Stage } from "./conductor.ts";
import type {
  V2CheckApprovalRequest,
  V2Task,
  v2LatestReviewDecision,
} from "./workflow-store.ts";

const modelActions = {
  approve: "Approve",
  revise: "Revise",
  rebuild: "Rebuild",
  withdraw: "Withdraw",
  resume: "Resume",
  "accept-merged": "AcceptMerged",
  "close-as-withdrawn": "CloseAsWithdrawn",
  "approve-checks": "ApproveChecks",
  "reject-checks": "RejectChecks",
} as const satisfies Record<string, TaskAction>;

export type V2TaskAction = keyof typeof modelActions;

function modelTaskAction(action: V2TaskAction) {
  const value = typeof action === "string" ? modelActions[action] : undefined;
  return isTaskAction(value) ? value : undefined;
}

const modelStages: Readonly<Record<string, unknown>> = {
  plan: "Plan",
  implement: "Implement",
  check: "Check",
  "ai-review": "AiReview",
  "human-review": "HumanReview",
  "merge-queue": "MergeQueue",
  done: "Done",
  withdrawn: "Withdrawn",
} satisfies Record<Stage, TaskActionStage>;

function modelTaskStage(stage: unknown): TaskActionStage {
  const value =
    typeof stage === "string" && Object.hasOwn(modelStages, stage)
      ? modelStages[stage]
      : undefined;
  return isTaskActionStage(value) ? value : "Unknown";
}

type StageAndHold = Pick<V2Task, "stage" | "holdReason">;

function modelTaskHold(hold: unknown): TaskActionHold {
  // SQL の NULL は保留なし。欠損値や不正なコードとは区別する。
  if (hold === null) return { kind: "NoHold" };
  return typeof hold === "string" && checkHoldCode(hold).length === 0
    ? { kind: "Held", code: hold }
    : { kind: "Invalid" };
}

function modelTaskState(state: StageAndHold | null): TaskActionState {
  return {
    stage: modelTaskStage(state?.stage),
    hold: modelTaskHold(state?.holdReason),
  };
}

const actionErrors = {
  Allowed: null,
  InvalidTransition: "invalid-transition",
  GoalDiscarding: "goal-discarding",
  HostCheckBlocked: "host-check-blocked",
  MergeInFlight: "merge-in-flight",
} as const satisfies Record<PlannerOverturnResult, string | null>;

export type TaskActionHostCheck =
  (Pick<V2HostCheckJob, "status"> & { workflow?: "v2" }) | null;

function hostCheckFacts(job: TaskActionHostCheck) {
  return {
    present: Boolean(job),
    running: job?.status === "running",
    workflowPresent:
      typeof job === "object" && job !== null && "workflow" in job,
  };
}

export function runningV2HostCheckError(job: TaskActionHostCheck) {
  const { running, workflowPresent } = hostCheckFacts(job);
  return runningTaskActionHostCheck(running, workflowPresent)
    ? actionErrors.HostCheckBlocked
    : actionErrors.Allowed;
}

type ActionState = Pick<V2Task, "stage" | "holdReason" | "revision">;

export function v2TaskActionBlockedByGoalDiscard(action: V2TaskAction) {
  const modelAction = modelTaskAction(action);
  return (
    modelAction !== undefined && taskActionBlockedByGoalDiscard(modelAction)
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
  const modelAction = modelTaskAction(action);
  if (modelAction === undefined) return actionErrors.InvalidTransition;
  const { state, revision, goalDiscarding, hostCheckPresent } = facts;
  const revisionMatches =
    state != null &&
    Number.isSafeInteger(state.revision) &&
    state.revision >= 0 &&
    state.revision === revision;
  return actionErrors[
    taskActionStateDecision(
      modelAction,
      modelTaskState(state),
      revisionMatches,
      goalDiscarding,
      hostCheckPresent,
    )
  ];
}

export function plannerOverturnError(facts: {
  state: StageAndHold | null;
  goalStatus: unknown;
  hostCheck: TaskActionHostCheck;
  goalDiscarding: boolean;
  hasJournalRoom: boolean;
  unresolvedMerge: boolean;
  hasAnswer: boolean;
}) {
  const hostCheck = hostCheckFacts(facts.hostCheck);
  return actionErrors[
    plannerOverturnDecision(
      modelTaskState(facts.state),
      typeof facts.goalStatus === "string" ? facts.goalStatus : "",
      hostCheck.present,
      hostCheck.running,
      hostCheck.workflowPresent,
      facts.goalDiscarding,
      facts.hasJournalRoom,
      facts.unresolvedMerge,
      facts.hasAnswer,
    )
  ];
}

export function v2TaskCheckRequestMatches(
  state: Pick<V2Task, "stage" | "candidateCommit" | "baseMainCommit">,
  request: Pick<V2CheckApprovalRequest, "head" | "base"> | null,
  configured: boolean,
) {
  const head = request?.head;
  const base = request?.base;
  return taskCheckRequestMatches(
    modelTaskStage(state.stage),
    configured,
    checkRequestCommitMatches(
      typeof head === "string" ? head : undefined,
      state.candidateCommit ?? undefined,
    ),
    checkRequestCommitMatches(
      typeof base === "string" ? base : undefined,
      state.baseMainCommit ?? undefined,
    ),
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
  state: StageAndHold,
  plannerOverturnBoundaryHeld = false,
) {
  return resumableTaskActionHold(
    modelTaskState(state),
    plannerOverturnBoundaryHeld,
  );
}

export function v2TaskActionDecision(action: V2TaskAction, facts: ActionFacts) {
  const modelAction = modelTaskAction(action);
  if (modelAction === undefined) return actionErrors.InvalidTransition;
  const { prNumber } = facts.state;
  const hasPr =
    prNumber !== null && Number.isSafeInteger(prNumber) && prNumber > 0;
  return taskActionAllowed(
    modelAction,
    modelTaskState(facts.state),
    hasPr,
    facts.publishReady,
    facts.latestReviewKind ?? "",
    facts.unresolvedMerge,
    facts.checkRequestMatches,
    facts.checkConfigurationCurrent,
    facts.heldMergeObserved,
    facts.plannerOverturnBoundaryHeld,
  )
    ? actionErrors.Allowed
    : actionErrors.InvalidTransition;
}
