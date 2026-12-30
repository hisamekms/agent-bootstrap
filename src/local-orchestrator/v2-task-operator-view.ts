import { isTaskMergeMethod, type PublishConfig } from "../publish/port.ts";
import { reviewConcernRecoveryPending } from "./stop-reasons.ts";
import type { executorQuestion } from "./executor-question.ts";
import type {
  currentV2Diagnosis,
  v2InvestigatorRunView,
} from "./investigator-store.ts";
import type {
  ReadV2Task,
  v2CheckApprovalRequest,
  v2HeldMerge,
  v2MergeApproval,
  v2MergeAuthorization,
  v2MergeCommitPending,
  v2MergePrecheck,
  v2MergeWait,
  v2RecordedRecoveryUsage,
  v2RecoveryWait,
  v2ReviewTierEvidence,
} from "./workflow-store.ts";
import { carrySourceUnverified } from "./workflow-store.ts";

type OperatorViewFacts<Hold extends string> = {
  state: ReadV2Task & { holdReason: Hold | null };
  includeMergeReview: boolean;
  configuredMergeMethod: PublishConfig["mergeMethod"];
  goalMergeMethod: unknown;
  mergedObservation: ReturnType<typeof v2HeldMerge>;
  checkApproval: ReturnType<typeof v2CheckApprovalRequest>;
  recoveryWait: ReturnType<typeof v2RecoveryWait>;
  repairInProgress?: boolean;
  recoveryUsage: ReturnType<typeof v2RecordedRecoveryUsage>;
  question: ReturnType<typeof executorQuestion>;
  investigator: ReturnType<typeof v2InvestigatorRunView>;
  diagnosis: ReturnType<typeof currentV2Diagnosis>;
  originalHoldReason: string | undefined;
  carryPending: boolean;
  publishReady: boolean;
  carrySourceRejected?: boolean;
  approval: {
    kind: NonNullable<ReturnType<typeof v2MergeApproval>>["kind"];
    ready: number;
    data: { carriedFrom?: unknown };
  } | null;
  authorization: Pick<
    NonNullable<ReturnType<typeof v2MergeAuthorization>>,
    "trigger" | "method"
  > | null;
  mergeMethodRejected: boolean;
  authorizationPrecheckReason: string | null | undefined;
  precheck: ReturnType<typeof v2MergePrecheck>;
  recordedMergeWait: ReturnType<typeof v2MergeWait>;
  mergeCommitPending: ReturnType<typeof v2MergeCommitPending> | undefined;
  unresolvedMerge: boolean;
  reviewTierEvidence: Pick<
    NonNullable<ReturnType<typeof v2ReviewTierEvidence>>,
    "tier" | "reasons" | "paths"
  > | null;
  pullRequestUrl: string | undefined;
  lastStageProgressAt: string | undefined;
};

/** Projects recorded facts for display. The host still checks every action. */
export function buildV2TaskOperatorView<Hold extends string>({
  state,
  includeMergeReview,
  configuredMergeMethod,
  goalMergeMethod,
  mergedObservation,
  checkApproval,
  recoveryWait,
  repairInProgress,
  recoveryUsage,
  question,
  investigator,
  diagnosis,
  originalHoldReason,
  carryPending,
  publishReady,
  carrySourceRejected,
  approval,
  authorization,
  mergeMethodRejected,
  authorizationPrecheckReason,
  precheck,
  recordedMergeWait,
  mergeCommitPending,
  unresolvedMerge,
  reviewTierEvidence,
  pullRequestUrl,
  lastStageProgressAt,
}: OperatorViewFacts<Hold>) {
  const remoteEnforcementUnverified =
    !!authorization &&
    authorization.trigger !== "human" &&
    authorizationPrecheckReason === "remote-enforcement-unverified";
  const rejectedMethod = mergeMethodRejected
    ? authorization?.method
    : undefined;
  const hostAuthorized =
    authorization && !rejectedMethod && !remoteEnforcementUnverified;
  const remoteWait = hostAuthorized && !state.holdReason && recordedMergeWait;
  const mergeReady =
    approval?.ready === 1 && !state.holdReason && !mergeCommitPending;
  const reviewTier = reviewTierEvidence && {
    tier: reviewTierEvidence.tier,
    reasons: Array.isArray(reviewTierEvidence.reasons)
      ? reviewTierEvidence.reasons
      : [],
    paths: includeMergeReview ? reviewTierEvidence.paths : [],
  };
  const humanWait =
    state.stage === "human-review"
      ? !state.holdReason &&
        publishReady &&
        (carrySourceRejected || reviewTier?.tier !== "ai")
        ? "human-review"
        : undefined
      : mergeReady && !hostAuthorized
        ? remoteEnforcementUnverified
          ? "merge-authorization"
          : "human-merge"
        : undefined;
  const merge =
    state.stage === "human-review" || state.stage === "merge-queue"
      ? {
          authorized: !!authorization && !remoteEnforcementUnverified,
          ...(approval?.kind === "human" &&
            Boolean(approval.data.carriedFrom) && {
              approvalCarriedFrom: approval.data.carriedFrom,
            }),
          ...(authorization && {
            trigger: authorization.trigger,
            method: authorization.method,
          }),
          ...(mergeReady &&
            (!hostAuthorized || authorization.trigger === "human") &&
            !unresolvedMerge && {
              actions: rejectedMethod
                ? rejectedMethod === "squash"
                  ? { merge: true as const }
                  : { squash: true as const }
                : { squash: true as const, merge: true as const },
            }),
          defaultMethod: isTaskMergeMethod(goalMergeMethod)
            ? goalMergeMethod
            : isTaskMergeMethod(configuredMergeMethod)
              ? configuredMergeMethod
              : ("squash" as const),
          ...(precheck && {
            lastPrecheck: {
              at: precheck.at,
              matched: !!precheck.matched,
              ...(precheck.reason && { reason: precheck.reason }),
            },
            ...(precheck.remoteEnforcement && {
              remoteEnforcement: precheck.remoteEnforcement,
            }),
          }),
        }
      : null;
  const wait = (() => {
    const { stage, holdReason, updatedAt } = state;
    if (stage === "done" || stage === "withdrawn") return null;
    if (mergeCommitPending) {
      const { at, deadline, number, prUrl } = mergeCommitPending;
      const url = prUrl ?? pullRequestUrl;
      return {
        since: at,
        lastProgressAt: at,
        waitingFor: "merge-commit-pending",
        reason: "merge-commit-pending",
        deadline: new Date(deadline).toISOString(),
        nextAutomatic: "merge-queue-check",
        prNumber: number,
        ...(url && { prUrl: url }),
      } as const;
    }
    if (investigator && !investigator.attachment)
      return {
        since: investigator.at,
        lastProgressAt: investigator.at,
        waitingFor: "investigator",
        nextAutomatic: "investigator-result",
      } as const;
    if (
      stage === "ai-review" &&
      holdReason === "review-concern" &&
      reviewConcernRecoveryPending(updatedAt)
    )
      return {
        since: updatedAt,
        lastProgressAt: updatedAt,
        waitingFor: "review-concern",
        nextAutomatic: "review-concern-recovery",
      } as const;
    const planner = question && question.pending && !holdReason;
    const operator = holdReason === "executor-question";
    const publish =
      (stage === "human-review" || carryPending) &&
      !holdReason &&
      humanWait !== "human-review";
    if (
      !planner &&
      !holdReason &&
      !publish &&
      stage !== "human-review" &&
      stage !== "merge-queue"
    )
      return null;
    const recovery = recoveryWait?.stop.condition;
    const automaticHold =
      holdReason === "planner-overturn-pending"
        ? "apply-planner-overturn"
        : holdReason === "withdraw-pending"
          ? "withdraw-task-pr"
          : holdReason === "investigator-replan" ||
              holdReason === "scope-replan"
            ? holdReason
            : stage === "plan" && holdReason === "base-unavailable"
              ? "base-retry"
              : repairInProgress
                ? "repair-result"
                : null;
    return {
      since: operator
        ? (question?.lastProgressAt ?? updatedAt)
        : planner
          ? question.askedAt
          : recoveryWait
            ? new Date(recoveryWait.startedAtMs).toISOString()
            : remoteWait
              ? remoteWait.at
              : updatedAt,
      lastProgressAt: question?.pending
        ? question.lastProgressAt
        : (lastStageProgressAt ?? updatedAt),
      waitingFor:
        recovery?.kind === "time"
          ? "retry-time"
          : recovery
            ? "network-recovery"
            : planner
              ? "planner"
              : operator
                ? "operator-answer"
                : publish
                  ? "publisher"
                  : (holdReason ??
                    (remoteWait
                      ? remoteWait.reason === "merge-fence"
                        ? "merge-fence"
                        : "remote-checks"
                      : hostAuthorized
                        ? authorization.trigger === "human"
                          ? "host-merge"
                          : "merge-queue"
                        : humanWait) ??
                    "merge-queue"),
      ...(remoteWait && { deadline: remoteWait.deadline }),
      ...(remoteEnforcementUnverified && {
        reason: "remote-enforcement-unverified",
      }),
      ...(humanWait === "human-review" &&
        carrySourceRejected && { reason: carrySourceUnverified }),
      nextAutomatic: recoveryWait
        ? recovery?.kind === "time"
          ? new Date(recovery.retryAtMs).toISOString()
          : "host-network-check"
        : (automaticHold ??
          (planner
            ? question.started
              ? "planner-result"
              : "planner-turn"
            : publish
              ? "publish-task-pr"
              : !holdReason && hostAuthorized
                ? "host-merge"
                : stage === "merge-queue" && !holdReason && !mergeReady
                  ? "merge-queue-check"
                  : null)),
      ...(mergeReady &&
        state.prNumber && {
          prNumber: state.prNumber,
          ...(pullRequestUrl && { prUrl: pullRequestUrl }),
        }),
    } as const;
  })();
  let displayState: Omit<ReadV2Task, "stage"> & { stage: unknown } = state;
  if ("storedStage" in state) {
    const { storedStage, ...fields } = state;
    displayState = { ...fields, stage: storedStage };
  }
  return {
    needsMergeReview:
      includeMergeReview &&
      merge !== null &&
      (humanWait !== undefined || (!!authorization && !state.holdReason)),
    view: {
      ...displayState,
      ...(mergedObservation && { mergedObservation }),
      ...(originalHoldReason && { originalHoldReason }),
      ...(checkApproval && { checkApproval }),
      ...(recoveryWait && { recoveryWait }),
      ...(wait && { wait }),
      ...(investigator && {
        investigator: {
          since: investigator.at,
          ...(investigator.attachment !== undefined && {
            attachment: investigator.attachment,
          }),
        },
      }),
      ...(diagnosis && {
        diagnosis: {
          ...(diagnosis.diagnosis !== undefined && {
            diagnosis: diagnosis.diagnosis,
          }),
          ...(diagnosis.decision !== undefined && {
            decision: diagnosis.decision,
          }),
        },
      }),
      ...(question && {
        question: {
          id: question.id,
          text: question.question?.text ?? null,
          evidence: question.question?.evidence ?? null,
          ...(question.question?.card && { card: question.question.card }),
          escalation: question.escalation,
          reason: question.reason,
          response: question.response,
          writer: question.writer,
          pending: question.pending,
          canAnswer:
            question.pending &&
            (state.holdReason === "executor-question" ||
              state.holdReason === "task-budget"),
        },
      }),
      ...(recoveryUsage && { recoveryUsage }),
      ...(state.stage === "merge-queue" && { mergeReady }),
      ...(state.stage === "merge-queue" &&
        approval?.kind === "rule" &&
        !state.holdReason &&
        !unresolvedMerge && {
          canRevise: true as const,
        }),
      ...(merge && { merge }),
      ...(reviewTier && { reviewTier }),
    },
  };
}

// The journal can carry arbitrary hold codes. Instantiate the projection
// without them to retain the finite set of dedicated wait kinds.
export type V2TaskWaitKind = NonNullable<
  ReturnType<typeof buildV2TaskOperatorView<never>>["view"]["wait"]
>["waitingFor"];
