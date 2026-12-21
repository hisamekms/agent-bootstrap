import { ok, Workflow } from "../generated/domain/index.ts";

const unchanged = { set: {}, events: {} };
const setHold = (hold: string) => ({ set: { hold }, events: {} });
const clearHold = setHold("");

function retry(
  { roundTrips }: Workflow.TaskFlow,
  { maxRetries }: Workflow.CheckFailedTaskFlowParams,
): ReturnType<Workflow.CheckFailedTaskFlowDecision["Check"]> {
  return ok({
    Implement: {
      set: {
        roundTrips: Workflow.nextTaskRoundTrip(roundTrips),
        hold: Workflow.taskRetryHold(roundTrips, maxRetries),
      },
      events: {},
    },
  });
}

const interruptionHold = (
  flow: Workflow.TaskFlow,
  params: Workflow.InterruptedTaskFlowParams,
) => setHold(Workflow.taskInterruptionHold(flow.hold, params.limitReached));

const interruptionChoice = Workflow.checkInterruptedTaskFlowChoice({});
const scopeRequestChoice = Workflow.checkScopeRequestedTaskFlowChoice({});

export const taskFlowCommands = {
  started: Workflow.decideStartedTaskFlow({
    Plan: () => ok({ Implement: unchanged }),
  }),
  baseRetry: Workflow.decideBaseRetryTaskFlow({
    Plan: () => ok({ Plan: clearHold }),
  }),
  checkpointSaved: Workflow.decideCheckpointSavedTaskFlow({
    Implement: () => ok({ Implement: unchanged }),
  }),
  candidatePinned: Workflow.decideCandidatePinnedTaskFlow({
    Implement: () => ok({ Check: unchanged }),
  }),
  candidateRejected: Workflow.decideCandidateRejectedTaskFlow({
    Implement: retry,
  }),
  scopeRequested: Workflow.decideScopeRequestedTaskFlow((flow, params) => {
    const choice = scopeRequestChoice(flow, params);
    if (choice.reply)
      return ok({
        reply: {
          set: { roundTrips: Workflow.nextTaskRoundTrip(flow.roundTrips) },
          events: {},
        },
      });
    if (choice.replan) return ok({ replan: setHold("scope-replan") });
    return ok({ exhausted: setHold("replan-limit") });
  }),
  checkApproved: Workflow.decideCheckApprovedTaskFlow({
    Check: () => ok({ Check: unchanged }),
  }),
  checkRetry: Workflow.decideCheckRetryTaskFlow({
    Check: () => ok({ Check: unchanged }),
  }),
  checkPassed: Workflow.decideCheckPassedTaskFlow({
    Check: () => ok({ AiReview: unchanged }),
  }),
  checkFailed: Workflow.decideCheckFailedTaskFlow({ Check: retry }),
  checkInfra: Workflow.decideCheckInfraTaskFlow({
    Check: () => ok({ Check: setHold("verification-infrastructure") }),
  }),
  reviewPass: Workflow.decideReviewPassTaskFlow({
    AiReview: () => ok({ HumanReview: unchanged }),
  }),
  reviewRevise: Workflow.decideReviewReviseTaskFlow({ AiReview: retry }),
  reviewConcern: Workflow.decideReviewConcernTaskFlow({
    AiReview: () => ok({ AiReview: setHold("review-concern") }),
  }),
  ruleApprove: Workflow.decideRuleApproveTaskFlow({
    AiReview: () => ok({ MergeQueue: unchanged }),
    HumanReview: () => ok({ MergeQueue: unchanged }),
  }),
  approvalVoid: Workflow.decideApprovalVoidTaskFlow({
    MergeQueue: () => ok({ HumanReview: unchanged }),
  }),
  operatorApprove: Workflow.decideOperatorApproveTaskFlow({
    HumanReview: () => ok({ MergeQueue: unchanged }),
  }),
  operatorRevise: Workflow.decideOperatorReviseTaskFlow({
    HumanReview: retry,
    MergeQueue: retry,
  }),
  operatorOverturnPlanner: Workflow.decideOperatorOverturnPlannerTaskFlow({
    Implement: retry,
    Check: retry,
    AiReview: retry,
    HumanReview: retry,
    MergeQueue: retry,
  }),
  operatorWithdraw: Workflow.decideOperatorWithdrawTaskFlow({
    Plan: () => ok({ Withdrawn: clearHold }),
    Implement: () => ok({ Withdrawn: clearHold }),
    Check: () => ok({ Withdrawn: clearHold }),
    AiReview: () => ok({ Withdrawn: clearHold }),
    HumanReview: () => ok({ Withdrawn: clearHold }),
    MergeQueue: () => ok({ Withdrawn: clearHold }),
  }),
  operatorResume: Workflow.decideOperatorResumeTaskFlow({
    Plan: () => ok({ Plan: clearHold }),
    Implement: () => ok({ Implement: clearHold }),
    Check: () => ok({ Check: clearHold }),
    AiReview: () => ok({ AiReview: clearHold }),
    HumanReview: () => ok({ HumanReview: clearHold }),
    MergeQueue: () => ok({ MergeQueue: clearHold }),
  }),
  prOpened: Workflow.decidePrOpenedTaskFlow({
    HumanReview: () => ok({ HumanReview: unchanged }),
  }),
  prMerged: Workflow.decidePrMergedTaskFlow({
    MergeQueue: () => ok({ Done: unchanged }),
  }),
  prClosed: Workflow.decidePrClosedTaskFlow({
    MergeQueue: () => ok({ MergeQueue: setHold("pr-closed") }),
  }),
  actorFailed: Workflow.decideActorFailedTaskFlow({
    Plan: (_, { code }) => ok({ Plan: setHold(code) }),
    Implement: (_, { code }) => ok({ Implement: setHold(code) }),
    Check: (_, { code }) => ok({ Check: setHold(code) }),
    AiReview: (_, { code }) => ok({ AiReview: setHold(code) }),
  }),
  interrupted: Workflow.decideInterruptedTaskFlow(
    // TypeScript does not narrow the generated conditional return type by state.
    interrupt as Workflow.InterruptedTaskFlowDecision,
  ),
} satisfies Workflow.TaskFlowCommands;

function interrupt(
  flow: Parameters<Workflow.InterruptedTaskFlowDecision>[0],
  params: Workflow.InterruptedTaskFlowParams,
): ReturnType<Workflow.InterruptedTaskFlowDecision> {
  switch (flow.state) {
    case "Plan":
      return {
        ok: true,
        value: { stayInPlan: interruptionHold(flow, params) },
      };
    case "Implement":
      return {
        ok: true,
        value: { stayInImplement: interruptionHold(flow, params) },
      };
    case "Check":
      return interruptionChoice(flow, params).restart
        ? { ok: true, value: { restart: unchanged } }
        : { ok: true, value: { stayInCheck: interruptionHold(flow, params) } };
    case "AiReview":
      return interruptionChoice(flow, params).restart
        ? { ok: true, value: { restart: unchanged } }
        : {
            ok: true,
            value: { stayInAiReview: interruptionHold(flow, params) },
          };
    case "HumanReview":
      return { ok: true, value: { stayInHumanReview: unchanged } };
    case "MergeQueue":
      return { ok: true, value: { stayInMergeQueue: unchanged } };
  }
}
