// cbf701d0 の tickInvestigator から対象選定を抜き出した比較用の写し。
import { approvalText } from "../../../src/local-orchestrator/check-approval.ts";
import { storedObject } from "../../../src/local-orchestrator/stored-json.ts";
import { investigatorCauseMatches } from "../../../src/generated/domain/Workflow.ts";
import { terminalStageList } from "../../../src/local-orchestrator/terminal-stages.ts";
import { goalNoteBoundaryHold } from "../../../src/local-orchestrator/goal-planning-store.ts";
import { v2GoalDiscardAuthorized } from "../../../src/local-orchestrator/goal-discard-store.ts";
import type { InvestigatorOptions } from "../../../src/local-orchestrator/investigator-runtime.ts";
import { validInvestigatorCause } from "../../../src/local-orchestrator/investigator.ts";
import {
  diagnosisOrigin,
  heldDiagnosisContext,
  investigatorAttachmentExhausted,
  investigatorRecoverySnapshot,
  plannerCreatedTask,
  scopeRoute,
  v2InvestigatorRun,
  v2PriorReviewConcern,
  v2ReviewConcernEvidence,
} from "../../../src/local-orchestrator/investigator-store.ts";
import { reviewConcernSources } from "../../../src/local-orchestrator/reviewer-answer.ts";
import {
  hostRepairCause,
  isRepairableStage,
  latestRepair,
  repairClass,
} from "../../../src/local-orchestrator/repair-store.ts";
import {
  assessRecoveryBudget,
  reviewConcernRecoveryPending,
  type TaskRecoveryBudget,
} from "../../../src/local-orchestrator/stop-reasons.ts";
import type { OrchestratorStore } from "../../../src/local-orchestrator/store.ts";
import {
  knownV2Task,
  validStoredV2TaskStage,
  v2HoldCommandRejected,
  v2RecoveryWait,
  type V2Task,
} from "../../../src/local-orchestrator/workflow-store.ts";

function replanHold(code: string | null) {
  return code === "investigator-replan" || code === "scope-replan";
}

// These normally describe unheld transitions. Leave their
// recovery to the host even if a recorded Task carries one as a hold.
const hostRetryReasons = new Set([
  "check-retry",
  "goal-note-scan-retry",
  "host-recovery-resumed",
  "recovery-resumed",
]);

function goalWaiting(store: OrchestratorStore, goalId: string) {
  return store
    .goalDependencies(goalId)
    .some(({ status, released }) => status !== "done" && !released);
}

export function selectInvestigatorTargets(
  { store, investigate, goalPlanner }: InvestigatorOptions,
  budget: TaskRecoveryBudget,
  now: () => number,
  taskBusy?: (taskId: string) => boolean,
) {
  const rejected: {
    state: V2Task;
    invalidRepairRecord?: true;
    evidence?: Pick<
      ReturnType<typeof heldDiagnosisContext>,
      "cause" | "checks"
    > & {
      reviewSources: string[];
    };
  }[] = [];
  const unreadableStages: string[] = [];
  const candidates = store.workflowRead((db) =>
    db
      .query<{ taskId: string }>(
        `SELECT s.task_id AS taskId FROM task_stages s JOIN goals g ON g.id = s.goal_id
        JOIN tasks t ON t.id = s.task_id
        WHERE g.status = 'active' AND t.status = 'registered' AND s.hold_reason IS NOT NULL
          AND NOT ${v2GoalDiscardAuthorized("g.id")}
          AND NOT ${v2HoldCommandRejected("s.task_id", "s.revision")}
          AND s.stage NOT IN (${terminalStageList}) ORDER BY s.updated_at, s.task_id`,
      )
      .all()
      .flatMap(({ taskId }) => {
        if (taskBusy?.(taskId)) return [];
        const state = knownV2Task(db, taskId);
        if (!state) {
          unreadableStages.push(taskId);
          return [];
        }
        if (!validStoredV2TaskStage(state)) {
          rejected.push({ state });
          return [];
        }
        if (
          state.holdReason === "replan-retry-limit" ||
          state.holdReason === "repeated-scope-request" ||
          (state.holdReason === "replan-limit" &&
            (scopeRoute(db, state)?.action === "human" ||
              scopeRoute(db, { ...state, revision: state.revision - 1 })
                ?.action === "replan"))
        )
          return [];
        const replanning = replanHold(state.holdReason);
        const run = v2InvestigatorRun(db, state);
        const reviewConcern =
          state.stage === "ai-review" && state.holdReason === "review-concern"
            ? {
                ...v2ReviewConcernEvidence(db, state),
                repeated: v2PriorReviewConcern(db, state),
              }
            : undefined;
        const reviewConcernExpired =
          reviewConcern &&
          !run &&
          !reviewConcernRecoveryPending(state.updatedAt, now());
        const hostCause = hostRepairCause(state.holdReason);
        if (
          run === undefined &&
          !reviewConcernExpired &&
          ((!investigate && !replanning && !reviewConcern) ||
            goalNoteBoundaryHold(db, state.goalId) ||
            goalWaiting(store, state.goalId) ||
            v2RecoveryWait(db, state) ||
            (state.stage === "plan" &&
              state.holdReason === "base-unavailable") ||
            hostRetryReasons.has(state.holdReason!))
        )
          return [];
        const held = heldDiagnosisContext(db, state, now());
        const eligible =
          held.stop.kind === "human-only" && held.stop.diagnosable;
        const attachment =
          held.stop.kind === "budget-exhausted" &&
          held.stop.code !== "task-budget";
        if (
          !replanning &&
          (held.prior[0]?.revision === state.revision ||
            (run === undefined &&
              !reviewConcernExpired &&
              !reviewConcern?.repeated &&
              !eligible &&
              !attachment))
        )
          return [];
        const snapshot = investigatorRecoverySnapshot(db, taskId);
        const exhausted = !!(
          snapshot && assessRecoveryBudget(budget, snapshot).exhaustion
        );
        const previous = held.prior.find(
          (entry) =>
            validInvestigatorCause(entry.cause) &&
            investigatorCauseMatches(entry.cause, held.cause),
        );
        // 添付が不要な保留には、古い記録を理由にした振り分け拒否を残さない。
        if (
          !replanning &&
          run === undefined &&
          !reviewConcernExpired &&
          !reviewConcern?.repeated &&
          attachment &&
          (exhausted ||
            (!snapshot &&
              investigatorAttachmentExhausted(db, taskId, budget)) ||
            (held.prior[0]?.revision === state.revision - 1 &&
              storedObject(held.prior[0].decision)?.reason ===
                state.holdReason) ||
            (previous && !reviewConcern))
        )
          return [];
        // 証拠の読み出しはイベント本文を解析するため、修復記録を先に検証する。
        const lastRepair = latestRepair(db, taskId);
        if (lastRepair === null) {
          rejected.push({ state, invalidRepairRecord: true });
          return [];
        }
        const replacedTaskDiagnosis = diagnosisOrigin(db, state);
        if (
          held.malformedRoutingRecord ||
          replacedTaskDiagnosis === null ||
          !snapshot ||
          run === null
        ) {
          rejected.push({
            state,
            evidence: {
              cause: held.cause,
              checks: held.checks,
              reviewSources: reviewConcernSources(
                reviewConcern?.notes,
                reviewConcern?.rawAnswer,
              ),
            },
          });
          return [];
        }
        const failedRepair =
          lastRepair?.status === "failed" &&
          lastRepair.revision === state.revision
            ? lastRepair
            : undefined;
        const failedRepairAction = failedRepair?.action;
        const repair =
          !run && eligible && isRepairableStage(state.stage)
            ? (hostCause ??
              (failedRepairAction ? failedRepair?.cause : undefined) ??
              repairClass(
                approvalText(storedObject(previous?.diagnosis)?.class) ?? null,
              ))
            : undefined;
        return [
          {
            state,
            context: {
              stop: held.stop,
              cause: held.cause,
              checks: held.checks,
              eligible,
              attachment,
              run,
              reviewConcern,
              reviewConcernExpired,
              repair,
              failedRepairAction,
              previous,
              replacedTaskDiagnosis,
              mayReplaceTask:
                state.prNumber === null &&
                isRepairableStage(state.stage) &&
                !!goalPlanner &&
                plannerCreatedTask(db, state.taskId),
              stageRetries: reviewConcern
                ? 0
                : snapshot.attempts.filter(
                    ({ kind, cause }) =>
                      kind === "investigator-stage-retry" &&
                      validInvestigatorCause(cause) &&
                      cause.stage === state.stage &&
                      (cause.stage !== "ai-review" ||
                        cause.target !== "review-concern"),
                  ).length,
              exhausted,
            },
          },
        ];
      }),
  );
  return { candidates, rejected, unreadableStages };
}
