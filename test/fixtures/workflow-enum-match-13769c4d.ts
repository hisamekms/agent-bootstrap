// main (13769c4d) の Workflow.ts から判定とその依存を抜粋。
import type {
  AiReviewTaskFlow,
  CheckTaskFlow,
  GoalStatus,
  HostCheckBlock,
  HumanReviewTaskFlow,
  ImplementTaskFlow,
  MergeQueueTaskFlow,
  OperatorOverturnPlannerTaskFlowParams,
  RecoverableStopDecision,
  RecoveryCodeFamily,
  RecoveryDeadline,
  RestartMergeReviewTaskFlowParams,
  TaskAction,
  TaskActionHold,
  TaskActionResult,
  TaskActionState,
} from "../../src/generated/domain/Workflow.ts";

export function goalAllowsExecutionCreation(status: GoalStatus): boolean {
  return goalIsActive(status) || status === "Done";
}

export function goalAllowsDiscardRequest(
  status: GoalStatus,
  authorized: boolean,
): boolean {
  return !(status === "Unknown") && (authorized || goalIsActive(status));
}

export function checkOperatorOverturnPlannerTaskFlowRequires(
  taskFlow:
    | ImplementTaskFlow
    | CheckTaskFlow
    | AiReviewTaskFlow
    | HumanReviewTaskFlow
    | MergeQueueTaskFlow,
  params: OperatorOverturnPlannerTaskFlowParams,
): "authorizedSource" | undefined {
  if (
    !(params.source === "Immediate"
      ? !taskIsHeld(taskFlow.hold)
      : params.source === "Pending"
        ? taskFlow.hold === plannerOverturnPendingHold()
        : params.source === "Boundary" &&
          operatorResumeHoldAllowed(taskFlow.hold, false, true) &&
          !(taskFlow.hold === "check-approval-required"))
  )
    return "authorizedSource";
  return undefined;
}

export function checkRestartMergeReviewTaskFlowRequires(
  taskFlow: MergeQueueTaskFlow,
  params: RestartMergeReviewTaskFlowParams,
): "restartableHold" | undefined {
  if (
    !(params.source === "OperatorResume"
      ? taskFlow.hold === "approval-stale"
      : params.source === "ApprovalInvalidated" && !taskIsHeld(taskFlow.hold))
  )
    return "restartableHold";
  return undefined;
}

export function blockedHostCheckHold(block: HostCheckBlock): string {
  return block === "Interrupted"
    ? "host-check-interrupted"
    : block === "Tampered"
      ? "host-check-tampered"
      : "host-check-fault";
}

export function recoverableStopDecision(
  code: string,
  family: RecoveryCodeFamily,
  nowMs: number | undefined,
  deadline: RecoveryDeadline,
  hasHostResponse: boolean,
  retryAtMs: number | undefined,
  hasOutageEvent: boolean,
): RecoverableStopDecision {
  return deadline.kind === "Missing"
    ? "UnverifiedResume"
    : deadline.kind === "At"
      ? recoveryDeadlinePassed(nowMs, deadline.deadlineMs)
        ? "DeadlineExpired"
        : family === "Timed" &&
            hasHostResponse &&
            retryAtMs !== undefined &&
            (code === "transient-stage-retry" ||
              (nowMs !== undefined &&
                nowMs < retryAtMs &&
                retryAtMs < deadline.deadlineMs))
          ? "Recoverable"
          : family === "Outage" && hasOutageEvent
            ? "Recoverable"
            : "UnverifiedResume"
      : "DeadlineExpired";
}

export function taskActionBlockedByGoalDiscard(action: TaskAction): boolean {
  return (
    !(action === "Withdraw") &&
    !(action === "Resume") &&
    !(action === "AcceptMerged") &&
    !(action === "CloseAsWithdrawn")
  );
}

export function taskActionStateDecision(
  action: TaskAction,
  state: TaskActionState,
  revisionMatches: boolean,
  goalDiscarding: boolean,
  hostCheckPresent: boolean,
): TaskActionResult {
  return goalDiscarding && taskActionBlockedByGoalDiscard(action)
    ? "GoalDiscarding"
    : !validTaskActionState(state) ||
        !revisionMatches ||
        state.stage === "Done" ||
        state.stage === "Withdrawn" ||
        (action === "Rebuild" &&
          (!taskActionHoldMatches(state.hold, "collision-limit") ||
            state.stage === "Plan")) ||
        taskActionHoldMatches(state.hold, "withdraw-pending") ||
        (taskActionHoldMatches(state.hold, "planner-overturn-pending") &&
          !(action === "Withdraw")) ||
        hostCheckPresent
      ? "InvalidTransition"
      : "Allowed";
}

export function taskActionReviewReady(
  action: TaskAction,
  state: TaskActionState,
  hasPr: boolean,
  publishReady: boolean,
  latestReviewKind: string,
  unresolvedMerge: boolean,
): boolean {
  return (
    state.hold.kind === "NoHold" &&
    hasPr &&
    ((state.stage === "HumanReview" && publishReady) ||
      (action === "Revise" &&
        state.stage === "MergeQueue" &&
        latestReviewKind === "rule" &&
        !unresolvedMerge))
  );
}

export function taskActionResolvesMerge(action: TaskAction): boolean {
  return action === "AcceptMerged" || action === "CloseAsWithdrawn";
}

export function taskActionAllowed(
  action: TaskAction,
  state: TaskActionState,
  hasPr: boolean,
  publishReady: boolean,
  latestReviewKind: string,
  unresolvedMerge: boolean,
  checkRequestMatches: boolean,
  checkConfigurationCurrent: boolean,
  heldMergeObserved: boolean,
  plannerOverturnBoundaryHeld: boolean,
): boolean {
  return (
    validTaskActionState(state) &&
    (!(action === "Approve" || action === "Revise") ||
      taskActionReviewReady(
        action,
        state,
        hasPr,
        publishReady,
        latestReviewKind,
        unresolvedMerge,
      )) &&
    (!(action === "ApproveChecks" || action === "RejectChecks") ||
      (checkRequestMatches &&
        (!(action === "ApproveChecks") || checkConfigurationCurrent))) &&
    (!(action === "Resume") ||
      resumableTaskActionHold(state, plannerOverturnBoundaryHeld)) &&
    taskActionResolvesMerge(action) ===
      taskActionHoldMatches(state.hold, "merged-unbound") &&
    (!taskActionResolvesMerge(action) || heldMergeObserved)
  );
}

function goalIsActive(status: GoalStatus): boolean {
  return status === "Active";
}

function recoveryDeadlinePassed(
  nowMs: number | undefined,
  deadlineMs: number,
): boolean {
  return !(nowMs !== undefined) || nowMs >= deadlineMs;
}

function taskIsHeld(hold: string): boolean {
  return !(hold === "");
}

function taskActionHoldMatches(
  hold: TaskActionHold,
  expectedCode: string,
): boolean {
  return hold.kind === "Held"
    ? hold.code === expectedCode
    : hold.kind === "NoHold"
      ? false
      : false;
}

function validTaskActionState(state: TaskActionState): boolean {
  return !(state.stage === "Unknown") && !(state.hold.kind === "Invalid");
}

function resumableTaskActionHold(
  state: TaskActionState,
  plannerOverturnBoundaryHeld: boolean,
): boolean {
  return (
    validTaskActionState(state) &&
    (state.hold.kind === "Held"
      ? taskHoldAllowsOperatorResume(
          state.hold.code,
          state.stage === "Check",
          plannerOverturnBoundaryHeld,
        )
      : state.hold.kind === "NoHold"
        ? false
        : false)
  );
}

function taskHoldAllowsOperatorResume(
  code: string,
  checking: boolean,
  plannerOverturnBoundaryHeld: boolean,
): boolean {
  return (
    taskIsHeld(code) &&
    !(code === "executor-question") &&
    !(code === plannerOverturnPendingHold()) &&
    !(code === "merged-unbound") &&
    !(
      checking &&
      !plannerOverturnBoundaryHeld &&
      (code === questionAnswerCredentialHold() || code === "scan-incomplete")
    )
  );
}

function plannerOverturnPendingHold(): string {
  return "planner-overturn-pending";
}

function questionAnswerCredentialHold(): string {
  return "credential-leak";
}

function withdrawalPendingHold(): string {
  return "withdraw-pending";
}

function operatorResumeHoldAllowed(
  hold: string,
  checking: boolean,
  boundary: boolean,
): boolean {
  return (
    !(hold === withdrawalPendingHold()) &&
    taskHoldAllowsOperatorResume(hold, checking, boundary)
  );
}
