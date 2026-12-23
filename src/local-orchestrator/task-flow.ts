import { ok, Workflow } from "../generated/domain/index.ts";

const unchanged = { set: {}, events: {} };
const setHold = (hold: string) => ({ set: { hold }, events: {} });
const clearHold = setHold("");
const resumedWithdrawal = ({
  goalDiscarding,
  unresolvedMerge,
}: Workflow.ResumeWithdrawalTaskFlowParams) =>
  setHold(Workflow.resumedWithdrawalHold(goalDiscarding, unresolvedMerge));
const plannerOverturnPending = setHold(Workflow.plannerOverturnPendingHold());
const withdrawalPending = setHold(Workflow.withdrawalPendingHold());
const approvalInputsUnavailable = setHold(
  Workflow.approvalInputsUnavailableHold(),
);
const journalAttemptLimit = setHold(Workflow.journalAttemptLimitHold());
const acceptMerge = () => ok<{ Done: typeof clearHold }>({ Done: clearHold });
const withdraw = () =>
  ok<{ Withdrawn: typeof clearHold }>({ Withdrawn: clearHold });
const rebuild = () =>
  ok<{ Implement: typeof clearHold }>({ Implement: clearHold });
const discardedHold = (flow: Workflow.TaskFlow, exhausted: boolean) =>
  setHold(Workflow.discardedConductorAttemptHold(flow.hold, exhausted));
const advisoryBoundary = (
  flow: Workflow.TaskFlow,
  { code }: Workflow.HoldAdvisoryBoundaryTaskFlowParams,
): ReturnType<Workflow.HoldAdvisoryBoundaryTaskFlowDecision["Check"]> =>
  ok({ Check: setHold(Workflow.advisoryBoundaryHold(flow.hold, code)) });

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

const mergeReviewChoice = Workflow.checkRestartMergeReviewTaskFlowChoice({});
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
    Plan: withdraw,
    Implement: withdraw,
    Check: withdraw,
    AiReview: withdraw,
    HumanReview: withdraw,
    MergeQueue: withdraw,
  }),
  resumeHeld: Workflow.decideResumeHeldTaskFlow({
    Plan: () => ok({ Plan: clearHold }),
    Implement: () => ok({ Implement: clearHold }),
    Check: () => ok({ Check: clearHold }),
    AiReview: () => ok({ AiReview: clearHold }),
    HumanReview: () => ok({ HumanReview: clearHold }),
    MergeQueue: () => ok({ MergeQueue: clearHold }),
  }),
  resumeWithdrawal: Workflow.decideResumeWithdrawalTaskFlow({
    Plan: (_, params) => ok({ Plan: resumedWithdrawal(params) }),
    Implement: (_, params) => ok({ Implement: resumedWithdrawal(params) }),
    Check: (_, params) => ok({ Check: resumedWithdrawal(params) }),
    AiReview: (_, params) => ok({ AiReview: resumedWithdrawal(params) }),
    HumanReview: (_, params) => ok({ HumanReview: resumedWithdrawal(params) }),
    MergeQueue: (_, params) => ok({ MergeQueue: resumedWithdrawal(params) }),
  }),
  resumeAutomaticRecovery: Workflow.decideResumeAutomaticRecoveryTaskFlow({
    Plan: () => ok({ Plan: clearHold }),
    Implement: () => ok({ Implement: clearHold }),
    Check: () => ok({ Check: clearHold }),
    AiReview: () => ok({ AiReview: clearHold }),
    HumanReview: () => ok({ HumanReview: clearHold }),
    MergeQueue: () => ok({ MergeQueue: clearHold }),
  }),
  startHostOutageProbe: Workflow.decideStartHostOutageProbeTaskFlow({
    Plan: () => ok({ Plan: clearHold }),
    Implement: () => ok({ Implement: clearHold }),
    Check: () => ok({ Check: clearHold }),
    AiReview: () => ok({ AiReview: clearHold }),
    HumanReview: () => ok({ HumanReview: clearHold }),
    MergeQueue: () => ok({ MergeQueue: clearHold }),
  }),
  resumeCollisionRebuild: Workflow.decideResumeCollisionRebuildTaskFlow({
    Implement: rebuild,
  }),
  resumeEnvironmentResolution:
    Workflow.decideResumeEnvironmentResolutionTaskFlow({
      Implement: rebuild,
    }),
  resumeMergeMethod: Workflow.decideResumeMergeMethodTaskFlow({
    MergeQueue: () => ok({ MergeQueue: clearHold }),
  }),
  resumeDuringOutage: Workflow.decideResumeDuringOutageTaskFlow({
    Plan: () => ok({ Plan: unchanged }),
    Implement: () => ok({ Implement: unchanged }),
    Check: () => ok({ Check: unchanged }),
    AiReview: () => ok({ AiReview: unchanged }),
    HumanReview: () => ok({ HumanReview: unchanged }),
    MergeQueue: () => ok({ MergeQueue: unchanged }),
  }),
  resumePlannerQuestion: Workflow.decideResumePlannerQuestionTaskFlow({
    Implement: rebuild,
  }),
  restartMergeReview: Workflow.decideRestartMergeReviewTaskFlow(
    (flow, params) =>
      mergeReviewChoice(flow, params).recheck
        ? ok({ recheck: clearHold })
        : ok({ rereview: clearHold }),
  ),
  withdrawForPlannerReplacement:
    Workflow.decideWithdrawForPlannerReplacementTaskFlow({
      Plan: withdraw,
      Implement: withdraw,
      Check: withdraw,
      AiReview: withdraw,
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
  discardedConductorAttempt: Workflow.decideDiscardedConductorAttemptTaskFlow({
    Implement: (flow, { exhausted }) =>
      ok({ Implement: discardedHold(flow, exhausted) }),
    Check: (flow, { exhausted }) =>
      ok({ Check: discardedHold(flow, exhausted) }),
    AiReview: (flow, { exhausted }) =>
      ok({ AiReview: discardedHold(flow, exhausted) }),
    HumanReview: (flow, { exhausted }) =>
      ok({ HumanReview: discardedHold(flow, exhausted) }),
    MergeQueue: (flow, { exhausted }) =>
      ok({ MergeQueue: discardedHold(flow, exhausted) }),
  }),
  rejectCredentialQuestionAnswer:
    Workflow.decideRejectCredentialQuestionAnswerTaskFlow({
      Implement: () =>
        ok({ Implement: setHold(Workflow.questionAnswerCredentialHold()) }),
    }),
  queuePlannerOverturn: Workflow.decideQueuePlannerOverturnTaskFlow({
    Implement: () => ok({ Implement: plannerOverturnPending }),
    Check: () => ok({ Check: plannerOverturnPending }),
    AiReview: () => ok({ AiReview: plannerOverturnPending }),
    HumanReview: () => ok({ HumanReview: plannerOverturnPending }),
    MergeQueue: () => ok({ MergeQueue: plannerOverturnPending }),
  }),
  holdPlannerOverturnBoundary:
    Workflow.decideHoldPlannerOverturnBoundaryTaskFlow({
      Plan: (_, { code }) => ok({ Plan: setHold(code) }),
      Implement: (_, { code }) => ok({ Implement: setHold(code) }),
      Check: (_, { code }) => ok({ Check: setHold(code) }),
      AiReview: (_, { code }) => ok({ AiReview: setHold(code) }),
      HumanReview: (_, { code }) => ok({ HumanReview: setHold(code) }),
      MergeQueue: (_, { code }) => ok({ MergeQueue: setHold(code) }),
    }),
  acceptObservedMerge: Workflow.decideAcceptObservedMergeTaskFlow({
    Plan: acceptMerge,
    Implement: acceptMerge,
    Check: acceptMerge,
    AiReview: acceptMerge,
    HumanReview: acceptMerge,
    MergeQueue: acceptMerge,
  }),
  closeObservedMergeAsWithdrawn:
    Workflow.decideCloseObservedMergeAsWithdrawnTaskFlow({
      Plan: withdraw,
      Implement: withdraw,
      Check: withdraw,
      AiReview: withdraw,
      HumanReview: withdraw,
      MergeQueue: withdraw,
    }),
  approveHeldChecks: Workflow.decideApproveHeldChecksTaskFlow({
    Check: () => ok({ Check: clearHold }),
  }),
  rejectHeldChecks: Workflow.decideRejectHeldChecksTaskFlow({ Check: retry }),
  rebuildAfterCollision: Workflow.decideRebuildAfterCollisionTaskFlow({
    Implement: rebuild,
    Check: rebuild,
    AiReview: rebuild,
    HumanReview: rebuild,
    MergeQueue: rebuild,
  }),
  holdUnavailableApprovalInputs:
    Workflow.decideHoldUnavailableApprovalInputsTaskFlow({
      Plan: () => ok({ Plan: approvalInputsUnavailable }),
      Implement: () => ok({ Implement: approvalInputsUnavailable }),
      Check: () => ok({ Check: approvalInputsUnavailable }),
      AiReview: () => ok({ AiReview: approvalInputsUnavailable }),
      HumanReview: () => ok({ HumanReview: approvalInputsUnavailable }),
      MergeQueue: () => ok({ MergeQueue: approvalInputsUnavailable }),
    }),
  requestWithdrawal: Workflow.decideRequestWithdrawalTaskFlow({
    Plan: () => ok({ Plan: withdrawalPending }),
    Implement: () => ok({ Implement: withdrawalPending }),
    Check: () => ok({ Check: withdrawalPending }),
    AiReview: () => ok({ AiReview: withdrawalPending }),
    HumanReview: () => ok({ HumanReview: withdrawalPending }),
    MergeQueue: () => ok({ MergeQueue: withdrawalPending }),
  }),
  holdForWorkflowSuspension: Workflow.decideHoldForWorkflowSuspensionTaskFlow({
    Plan: (_, { reason }) => ok({ Plan: setHold(reason) }),
    Implement: (_, { reason }) => ok({ Implement: setHold(reason) }),
    Check: (_, { reason }) => ok({ Check: setHold(reason) }),
    AiReview: (_, { reason }) => ok({ AiReview: setHold(reason) }),
    HumanReview: (_, { reason }) => ok({ HumanReview: setHold(reason) }),
    MergeQueue: (_, { reason }) => ok({ MergeQueue: setHold(reason) }),
  }),
  holdJournalAttemptLimit: Workflow.decideHoldJournalAttemptLimitTaskFlow({
    Plan: () => ok({ Plan: journalAttemptLimit }),
    Implement: () => ok({ Implement: journalAttemptLimit }),
    Check: () => ok({ Check: journalAttemptLimit }),
    AiReview: () => ok({ AiReview: journalAttemptLimit }),
    HumanReview: () => ok({ HumanReview: journalAttemptLimit }),
    MergeQueue: () => ok({ MergeQueue: journalAttemptLimit }),
  }),
  holdRecoveryLimit: Workflow.decideHoldRecoveryLimitTaskFlow({
    Plan: (_, { code }) => ok({ Plan: setHold(code) }),
    Implement: (_, { code }) => ok({ Implement: setHold(code) }),
    Check: (_, { code }) => ok({ Check: setHold(code) }),
    AiReview: (_, { code }) => ok({ AiReview: setHold(code) }),
  }),
  holdRecoveryDeadline: Workflow.decideHoldRecoveryDeadlineTaskFlow({
    Plan: () => ok({ Plan: setHold(Workflow.recoveryDeadlinePassedHold()) }),
    Implement: () =>
      ok({ Implement: setHold(Workflow.recoveryDeadlinePassedHold()) }),
    Check: () => ok({ Check: setHold(Workflow.recoveryDeadlinePassedHold()) }),
    AiReview: () =>
      ok({ AiReview: setHold(Workflow.recoveryDeadlinePassedHold()) }),
    HumanReview: () =>
      ok({ HumanReview: setHold(Workflow.recoveryDeadlinePassedHold()) }),
    MergeQueue: () =>
      ok({ MergeQueue: setHold(Workflow.recoveryDeadlinePassedHold()) }),
  }),
  holdConductorError: Workflow.decideHoldConductorErrorTaskFlow({
    Plan: (_, params) =>
      ok({
        Plan: setHold(
          Workflow.conductorErrorHold(params.slotConfigurationError),
        ),
      }),
    Implement: (_, params) =>
      ok({
        Implement: setHold(
          Workflow.conductorErrorHold(params.slotConfigurationError),
        ),
      }),
    Check: (_, params) =>
      ok({
        Check: setHold(
          Workflow.conductorErrorHold(params.slotConfigurationError),
        ),
      }),
    AiReview: (_, params) =>
      ok({
        AiReview: setHold(
          Workflow.conductorErrorHold(params.slotConfigurationError),
        ),
      }),
    HumanReview: (_, params) =>
      ok({
        HumanReview: setHold(
          Workflow.conductorErrorHold(params.slotConfigurationError),
        ),
      }),
    MergeQueue: (_, params) =>
      ok({
        MergeQueue: setHold(
          Workflow.conductorErrorHold(params.slotConfigurationError),
        ),
      }),
  }),
  holdEnvironmentResolution: Workflow.decideHoldEnvironmentResolutionTaskFlow({
    Implement: (_, { code }) => ok({ Implement: setHold(code) }),
  }),
  holdAdvisoryBoundary: Workflow.decideHoldAdvisoryBoundaryTaskFlow({
    Plan: advisoryBoundary,
    Implement: advisoryBoundary,
    Check: advisoryBoundary,
    AiReview: advisoryBoundary,
    HumanReview: advisoryBoundary,
    MergeQueue: advisoryBoundary,
  }),
  holdPlannerQuestion: Workflow.decideHoldPlannerQuestionTaskFlow({
    Implement: (_, { code }) => ok({ Implement: setHold(code) }),
  }),
  holdScopeHandoff: Workflow.decideHoldScopeHandoffTaskFlow({
    Implement: (_, { scopeHold, canReplace, repeated }) =>
      ok({
        Implement: setHold(
          Workflow.scopeHandoffHold(scopeHold, canReplace, repeated),
        ),
      }),
  }),
  holdReviewConcernHandoff: Workflow.decideHoldReviewConcernHandoffTaskFlow({
    AiReview: (_, { code }) => ok({ AiReview: setHold(code) }),
  }),
  holdInvestigatorLimit: Workflow.decideHoldInvestigatorLimitTaskFlow({
    Plan: (_, { budgetExhausted, limit }) =>
      ok({
        Plan: setHold(Workflow.investigatorLimitHold(budgetExhausted, limit)),
      }),
    Implement: (_, { budgetExhausted, limit }) =>
      ok({
        Implement: setHold(
          Workflow.investigatorLimitHold(budgetExhausted, limit),
        ),
      }),
    Check: (_, { budgetExhausted, limit }) =>
      ok({
        Check: setHold(Workflow.investigatorLimitHold(budgetExhausted, limit)),
      }),
    AiReview: (_, { budgetExhausted, limit }) =>
      ok({
        AiReview: setHold(
          Workflow.investigatorLimitHold(budgetExhausted, limit),
        ),
      }),
    HumanReview: (_, { budgetExhausted, limit }) =>
      ok({
        HumanReview: setHold(
          Workflow.investigatorLimitHold(budgetExhausted, limit),
        ),
      }),
    MergeQueue: (_, { budgetExhausted, limit }) =>
      ok({
        MergeQueue: setHold(
          Workflow.investigatorLimitHold(budgetExhausted, limit),
        ),
      }),
  }),
  holdRepeatedInvestigatorCause:
    Workflow.decideHoldRepeatedInvestigatorCauseTaskFlow({
      Plan: () => ok({ Plan: setHold(Workflow.investigatorHumanHold()) }),
      Implement: () =>
        ok({ Implement: setHold(Workflow.investigatorHumanHold()) }),
      Check: () => ok({ Check: setHold(Workflow.investigatorHumanHold()) }),
      AiReview: () =>
        ok({ AiReview: setHold(Workflow.investigatorHumanHold()) }),
      HumanReview: () =>
        ok({ HumanReview: setHold(Workflow.investigatorHumanHold()) }),
      MergeQueue: () =>
        ok({ MergeQueue: setHold(Workflow.investigatorHumanHold()) }),
    }),
  holdInvestigatorConfiguration:
    Workflow.decideHoldInvestigatorConfigurationTaskFlow({
      Plan: () => ok({ Plan: setHold(Workflow.configurationInvalidHold()) }),
      Implement: () =>
        ok({ Implement: setHold(Workflow.configurationInvalidHold()) }),
      Check: () => ok({ Check: setHold(Workflow.configurationInvalidHold()) }),
      AiReview: () =>
        ok({ AiReview: setHold(Workflow.configurationInvalidHold()) }),
      HumanReview: () =>
        ok({ HumanReview: setHold(Workflow.configurationInvalidHold()) }),
      MergeQueue: () =>
        ok({ MergeQueue: setHold(Workflow.configurationInvalidHold()) }),
    }),
  holdInvestigatorFailure: Workflow.decideHoldInvestigatorFailureTaskFlow({
    Plan: (_, { code }) => ok({ Plan: setHold(code) }),
    Implement: (_, { code }) => ok({ Implement: setHold(code) }),
    Check: (_, { code }) => ok({ Check: setHold(code) }),
    AiReview: (_, { code }) => ok({ AiReview: setHold(code) }),
    HumanReview: (_, { code }) => ok({ HumanReview: setHold(code) }),
    MergeQueue: (_, { code }) => ok({ MergeQueue: setHold(code) }),
  }),
  holdInvestigatorRepairFailure:
    Workflow.decideHoldInvestigatorRepairFailureTaskFlow({
      Plan: (_, { reason }) =>
        ok({ Plan: setHold(Workflow.investigatorRepairFailureHold(reason)) }),
      Implement: (_, { reason }) =>
        ok({
          Implement: setHold(Workflow.investigatorRepairFailureHold(reason)),
        }),
      Check: (_, { reason }) =>
        ok({ Check: setHold(Workflow.investigatorRepairFailureHold(reason)) }),
      AiReview: (_, { reason }) =>
        ok({
          AiReview: setHold(Workflow.investigatorRepairFailureHold(reason)),
        }),
    }),
  holdInvestigatorDiagnosis: Workflow.decideHoldInvestigatorDiagnosisTaskFlow({
    Plan: (_, { replan, reason }) =>
      ok({ Plan: setHold(Workflow.investigatorDiagnosisHold(replan, reason)) }),
    Implement: (_, { replan, reason }) =>
      ok({
        Implement: setHold(Workflow.investigatorDiagnosisHold(replan, reason)),
      }),
    Check: (_, { replan, reason }) =>
      ok({
        Check: setHold(Workflow.investigatorDiagnosisHold(replan, reason)),
      }),
    AiReview: (_, { replan, reason }) =>
      ok({
        AiReview: setHold(Workflow.investigatorDiagnosisHold(replan, reason)),
      }),
    HumanReview: (_, { replan, reason }) =>
      ok({
        HumanReview: setHold(
          Workflow.investigatorDiagnosisHold(replan, reason),
        ),
      }),
    MergeQueue: (_, { replan, reason }) =>
      ok({
        MergeQueue: setHold(Workflow.investigatorDiagnosisHold(replan, reason)),
      }),
  }),
  holdInvestigatorReplanFailure:
    Workflow.decideHoldInvestigatorReplanFailureTaskFlow({
      Plan: (flow, { reason }) =>
        ok({
          Plan: setHold(
            Workflow.investigatorReplanFailureHold(flow.hold, reason),
          ),
        }),
      Implement: (flow, { reason }) =>
        ok({
          Implement: setHold(
            Workflow.investigatorReplanFailureHold(flow.hold, reason),
          ),
        }),
      Check: (flow, { reason }) =>
        ok({
          Check: setHold(
            Workflow.investigatorReplanFailureHold(flow.hold, reason),
          ),
        }),
      AiReview: (flow, { reason }) =>
        ok({
          AiReview: setHold(
            Workflow.investigatorReplanFailureHold(flow.hold, reason),
          ),
        }),
      HumanReview: (flow, { reason }) =>
        ok({
          HumanReview: setHold(
            Workflow.investigatorReplanFailureHold(flow.hold, reason),
          ),
        }),
      MergeQueue: (flow, { reason }) =>
        ok({
          MergeQueue: setHold(
            Workflow.investigatorReplanFailureHold(flow.hold, reason),
          ),
        }),
    }),
  escalateExecutorQuestion: Workflow.decideEscalateExecutorQuestionTaskFlow({
    Implement: () =>
      ok({ Implement: setHold(Workflow.executorQuestionHold()) }),
  }),
  holdBlockedHostCheck: Workflow.decideHoldBlockedHostCheckTaskFlow({
    Check: (_, { block }) =>
      ok({ Check: setHold(Workflow.blockedHostCheckHold(block)) }),
  }),
  holdAfterRejectedCommand: Workflow.decideHoldAfterRejectedCommandTaskFlow({
    Plan: () => ok({ Plan: setHold(Workflow.conductorErrorHold(false)) }),
    Implement: () =>
      ok({ Implement: setHold(Workflow.conductorErrorHold(false)) }),
    Check: () => ok({ Check: setHold(Workflow.conductorErrorHold(false)) }),
    AiReview: () =>
      ok({ AiReview: setHold(Workflow.conductorErrorHold(false)) }),
    HumanReview: () =>
      ok({ HumanReview: setHold(Workflow.conductorErrorHold(false)) }),
    MergeQueue: () =>
      ok({ MergeQueue: setHold(Workflow.conductorErrorHold(false)) }),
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
