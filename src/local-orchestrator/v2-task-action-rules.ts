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
import type {
  V2CheckApprovalRequest,
  V2Task,
  v2LatestReviewDecision,
} from "./workflow-store.ts";

export const taskActionNames = {
  Approve: "approve",
  Revise: "revise",
  Rebuild: "rebuild",
  Withdraw: "withdraw",
  Resume: "resume",
  AcceptMerged: "accept-merged",
  CloseAsWithdrawn: "close-as-withdrawn",
  ApproveChecks: "approve-checks",
  RejectChecks: "reject-checks",
} as const satisfies Record<TaskAction, string>;

export type V2TaskAction = (typeof taskActionNames)[TaskAction];
const modelActions = Object.fromEntries(
  Object.entries(taskActionNames).map(([action, name]) => [name, action]),
) as Record<V2TaskAction, TaskAction>;
export const v2TaskReviewActions = Object.values(taskActionNames).filter(
  (action) => action !== "resume",
) as Exclude<V2TaskAction, "resume">[];

export function modelTaskAction(action: unknown): TaskAction | undefined {
  if (typeof action !== "string" || !Object.hasOwn(modelActions, action))
    return undefined;
  const value = modelActions[action as V2TaskAction];
  return isTaskAction(value) ? value : undefined;
}

export function isV2TaskAction(value: unknown): value is V2TaskAction {
  return modelTaskAction(value) !== undefined;
}

export const taskStageNames = {
  Plan: "plan",
  Implement: "implement",
  Check: "check",
  AiReview: "ai-review",
  HumanReview: "human-review",
  MergeQueue: "merge-queue",
  Done: "done",
  Withdrawn: "withdrawn",
  Unknown: "unknown",
} as const satisfies Record<TaskActionStage, string>;
const modelStages = Object.fromEntries(
  Object.entries(taskStageNames).map(([stage, name]) => [name, stage]),
) as Record<string, TaskActionStage>;

type Assert<T extends true> = T;
type EveryV2StageHasModelValue = Assert<
  Exclude<
    V2Task["stage"],
    (typeof taskStageNames)[TaskActionStage]
  > extends never
    ? true
    : false
>;
const everyV2StageHasModelValue: EveryV2StageHasModelValue = true;
void everyV2StageHasModelValue;

export function modelTaskStage(stage: unknown): TaskActionStage | undefined {
  if (typeof stage !== "string" || !Object.hasOwn(modelStages, stage))
    return undefined;
  const value = modelStages[stage];
  return isTaskActionStage(value) ? value : undefined;
}

function taskStage(stage: V2Task["stage"] | undefined): TaskActionStage {
  return modelTaskStage(stage) ?? "Unknown";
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
    stage: taskStage(state?.stage),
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
  goalStatus: "active" | "done" | "cancelled" | undefined;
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
      facts.goalStatus ?? "",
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
    taskStage(state.stage),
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
