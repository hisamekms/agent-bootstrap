import { approvalText } from "./check-approval.ts";
import { storedObject } from "./stored-json.ts";
import {
  conductorResult,
  recordConductorBoundary,
  type ConductorExecution,
  StaleConductorExecution,
  type DispatchConductorWork,
} from "./conductor-execution.ts";
import { decideTaskFlowChange, taskFlowFromAnyState } from "./conductor.ts";
import { ConfigError } from "../config/messages.ts";
import { v2GoalDiscardAuthorized } from "./goal-discard-store.ts";
import { containsCredential } from "./policy-answer-schema.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { HostAuditError } from "../trusted-host.ts";
import {
  collisionLimitHold,
  investigatorAppliesNewDiagnosisConditions,
  investigatorAttachmentBlocked,
  investigatorAttachmentStop,
  investigatorBoundary,
  investigatorCauseMatches,
  investigatorDiagnosableStop,
  investigatorDiagnosisExcluded,
  investigatorHasDiagnosisRoute,
  investigatorHoldKind,
  investigatorHoldReplaceable,
  investigatorHumanHold,
  investigatorNeedsNewAttachment,
  investigatorNewDiagnosisDeferred,
  investigatorReplanSource,
  investigatorReviewConcernHold,
  investigatorTargetRecordDecision,
  journalAttemptLimitHold,
  reviewConcernCanExpire,
  roundTripLimitHold,
  scopeReplanLimitNeedsOperator,
  taskBudgetHold,
  taskRoundLimit,
  type InterruptedInvestigation,
} from "../generated/domain/Workflow.ts";
import type { IntegrationEvent } from "../integration-journal.ts";
import {
  builtInCredentialMatch,
  builtInCredentialScanner,
  credentialHoldReason,
  type CredentialScanner,
} from "./credential-scan.ts";
import { buildFeedbackBundle } from "./feedback-bundle.ts";
import { terminalStageList } from "./terminal-stages.ts";
import {
  goalEvidenceCandidates,
  plannerGoalTasks,
  goalNoteBoundaryHold,
  screenGoalNoteWrite,
  plannerRationale,
} from "./goal-planning-store.ts";
import {
  GoalPlannerFailure,
  plannerTask,
  type GoalPlanner,
} from "./goal-planning.ts";
import {
  DIAGNOSIS_REPLAN_LIMIT,
  INVESTIGATOR_STAGE_RETRY_LIMIT,
  type Diagnosis,
  parseDiagnosis,
  routeDiagnosis,
  validInvestigatorCause,
  type DiagnosisDecision,
  type DiagnosisResult,
  type DiagnosisState,
  type InvestigatorInput,
} from "./investigator.ts";
import {
  consecutiveDiagnosisReplans,
  diagnosisOrigin,
  heldDiagnosisContext,
  investigatorAttachmentExhausted,
  investigatorOriginalHold,
  investigatorOriginalHoldDetails,
  investigatorRecoverySnapshot,
  plannerCreatedTask,
  replanAuthorized,
  replanAttemptCount,
  replanHold,
  replanRetry,
  scopeRequestForExecution,
  scopeRoute,
  v2DiagnosisForReplan,
  v2InvestigatorRun,
  v2PriorReviewConcern,
  v2ReviewConcernEvidence,
  type InvestigatorRun,
} from "./investigator-store.ts";
import { reviewConcernSources } from "./reviewer-answer.ts";
import {
  screenedScopeRequest,
  type ScopeRequestReader,
} from "./scope-request.ts";
import type { ReadCurrentMain } from "./live-base.ts";
import { contentDigest, ContractError, type TaskContent } from "./model.ts";
import { parsePlannerAnswer } from "./planner-answer.ts";
import { strictSources } from "./proposal-screening.ts";
import { executorQuestion } from "./executor-question.ts";
import {
  hasRepairAttemptsRemaining,
  hostRepairCause,
  humanRepairPrerequisite,
  isRepairableStage,
  latestRepair,
  recordRepair,
  recordRepairActionOutcome,
  repairAction,
  repairActionLimit,
  repairActionUsage,
  repairClass,
} from "./repair-store.ts";
import {
  assessRecoveryBudget,
  BASE_RETRY_MS,
  reviewConcernRecoveryPending,
  stopKindFromReason,
  type RecoveryCause,
  type TaskRecoveryBudget,
} from "./stop-reasons.ts";
import { OrchestratorStoreError, type OrchestratorStore } from "./store.ts";
import type { Connection } from "./store.ts";
import {
  hasRejectedTaskHold,
  holdCommandRejected,
  recordRejectedTaskHold,
} from "./task-hold-rejection.ts";
import {
  collisionLimit,
  currentV2TaskForWrite,
  plannerActiveTasks,
  MAX_V2_JOURNAL_ATTEMPT,
  transitionV2Task,
  recordV2RecoveryAttempt,
  recordV2RecoveryDuration,
  saveV2CheckEvidence,
  validateStoredV2TaskStage,
  validStoredV2TaskStage,
  v2RecoveryWait,
  v2ExecutorCheckpoint,
  v2HoldCommandRejected,
  knownV2Task,
  v2Task,
  v2SlotReleased,
  type V2Task,
  type WorkflowAudit,
} from "./workflow-store.ts";

export interface InvestigatorOptions {
  store: OrchestratorStore;
  currentMain: ReadCurrentMain;
  scan?: CredentialScanner | undefined;
  investigate?: (input: InvestigatorInput) => Promise<unknown>;
  readInvestigatorGuestOutput?: (taskId: string) => Promise<string | null>;
  readInvestigatorHostTrace?: (executionId: string) => unknown;
  readInvestigatorJournal?:
    | ((
        taskId: string,
        attempt: number,
      ) => Promise<readonly IntegrationEvent[]>)
    | undefined;
  readScopeNote?: ScopeRequestReader | undefined;
  goalPlanner?: GoalPlanner;
  hasHostOutage?: () => boolean;
  canResumeRepairAttempt?: (state: V2Task) => Promise<boolean>;
  workplaceRepair?: {
    available(): boolean;
    restart(executionId: string): Promise<boolean>;
  };
}

const REPLAN_ATTEMPT_LIMIT = 2;

function goalWaiting(store: OrchestratorStore, goalId: string) {
  return store
    .goalDependencies(goalId)
    .some(({ status, released }) => status !== "done" && !released);
}

function hasLiveWork(db: Connection, taskId: string) {
  return !!db
    .query(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM executions
      WHERE task_id = ?1 AND status IN ('queued', 'running') AND mode <> 'advisory-check')
      OR EXISTS (SELECT 1 FROM check_runs WHERE task_id = ?1 AND status = 'running'
        AND mode <> 'advisory')`,
    )
    .get(taskId);
}

class InvestigatorHoldRejected extends OrchestratorStoreError {
  readonly routingRecord: boolean;

  constructor(routingRecord = false) {
    super("invalid-params");
    this.routingRecord = routingRecord;
  }
}

function requireInvestigatorRecoverySnapshot(db: Connection, taskId: string) {
  const snapshot = investigatorRecoverySnapshot(db, taskId);
  if (!snapshot) throw new InvestigatorHoldRejected(true);
  return snapshot;
}

function currentInvestigatorSource(db: Connection, state: V2Task) {
  const current = v2Task(db, state.taskId);
  if (
    current?.revision !== state.revision ||
    current.stage === undefined ||
    current.stage !== state.stage ||
    current.holdReason !== state.holdReason ||
    !investigatorHoldReplaceable(current.holdReason ?? "") ||
    hasRejectedTaskHold(db, current.taskId, current.revision)
  )
    throw new InvestigatorHoldRejected();
  return current;
}

function requireInvestigatorHold(
  db: Connection,
  state: V2Task,
  command: Parameters<typeof decideTaskFlowChange>[1],
) {
  currentInvestigatorSource(db, state);
  const change = decideTaskFlowChange(state, command);
  if (!change?.holdReason) throw new InvestigatorHoldRejected();
  return { ...change, holdReason: change.holdReason };
}

function investigatorOutcomeWriter(
  store: OrchestratorStore,
  state: Pick<V2Task, "taskId" | "revision">,
  expected?: ConductorExecution,
) {
  return <T>(write: (db: Connection, audit: WorkflowAudit) => T) => {
    try {
      return store.workflowWrite(write, expected);
    } catch (error) {
      if (!(error instanceof InvestigatorHoldRejected)) throw error;
      // Roll back the proposed outcome and fence that revision from another turn.
      const execution = store.currentConductorExecution;
      const applyingResult = execution?.applyingResult ?? false;
      const outcome = execution?.outcome;
      try {
        return store.workflowWrite((db, audit) => {
          const current = v2Task(db, state.taskId);
          if (current?.revision !== state.revision) return null;
          conductorResult(store, "failed");
          if (!validateStoredV2TaskStage(db, audit, current)) return null;
          recordRejectedTaskHold(
            db,
            audit,
            current,
            error.routingRecord
              ? { actor: "host", route: "investigator-routing" }
              : undefined,
          );
          return null;
        }, expected);
      } catch (recordError) {
        if (execution) {
          execution.applyingResult = applyingResult;
          if (outcome === undefined) delete execution.outcome;
          else execution.outcome = outcome;
        }
        throw recordError;
      }
    }
  };
}

function finishUnstartedReviewConcern(
  db: Connection,
  audit: WorkflowAudit,
  state: V2Task,
  cause: RecoveryCause,
  hold: string | null,
  reason: string,
  failure?: string,
) {
  const change = hold
    ? requireInvestigatorHold(db, state, (flow) =>
        taskFlowFromAnyState.holdReviewConcernHandoff(flow, { code: hold }),
      )
    : { stage: currentInvestigatorSource(db, state).stage, holdReason: null };
  audit.append("task.investigator-finished", "task", state.taskId, {
    revision: state.revision,
    executionId: null,
    cause,
    decision: hold
      ? { action: "human", reason }
      : {
          action: "retry-stage",
          reason: "unknown-review-concern",
          stageRetries: 1,
        },
    ...(failure && { failure }),
  });
  return !!transitionV2Task(db, audit, state.taskId, state.revision, {
    ...change,
    reason,
    ...(change.holdReason
      ? { investigatorOriginalHold: state.holdReason! }
      : { journalAttempt: state.journalAttempt + 1 }),
  });
}

function finishUnstartedInvestigatorBoundary(
  db: Connection,
  audit: WorkflowAudit,
  state: V2Task,
  cause: RecoveryCause,
  failure: string,
) {
  const change = requireInvestigatorHold(db, state, (flow) =>
    taskFlowFromAnyState.holdInvestigatorFailure(flow, { code: failure }),
  );
  audit.append("task.investigator-finished", "task", state.taskId, {
    revision: state.revision,
    executionId: null,
    cause,
    decision: { action: "human", reason: "hard-stop" },
    failure,
  });
  return !!transitionV2Task(db, audit, state.taskId, state.revision, {
    ...change,
    reason: failure,
    investigatorOriginalHold: state.holdReason!,
  });
}

const workplaceAction = "restart-workplace-component";

function finishWorkplaceRepair(
  store: OrchestratorStore,
  {
    taskId,
    revision,
    executionId,
  }: {
    taskId: string;
    revision: number;
    executionId: string;
  },
  fixed: boolean,
  expected?: ConductorExecution,
) {
  const writeOutcome = investigatorOutcomeWriter(
    store,
    { taskId, revision },
    expected,
  );
  return !!writeOutcome((db, audit) => {
    if (
      db
        .query(
          `SELECT 1 FROM events WHERE subject_kind = 'task' AND subject_id = ?
        AND kind = 'task.repair-action-finished'
        AND json_extract(data, '$.executionId') = ?`,
        )
        .get(taskId, executionId)
    )
      return false;
    const current = v2Task(db, taskId);
    if (
      current?.revision === revision &&
      !validateStoredV2TaskStage(db, audit, current)
    ) {
      conductorResult(store, "failed");
      return false;
    }
    const repair = latestRepair(db, taskId);
    recordRepairActionOutcome(
      audit,
      taskId,
      executionId,
      workplaceAction,
      fixed ? "fixed" : "failed",
    );
    if (
      current?.revision !== revision ||
      current.stage === undefined ||
      repair?.status !== "repairing" ||
      repair.action !== workplaceAction ||
      repair.executionId !== executionId
    )
      return true;
    const exhausted =
      !fixed &&
      repairActionUsage(db, taskId, workplaceAction).attempts >=
        repairActionLimit(workplaceAction);
    const change = exhausted
      ? requireInvestigatorHold(db, current, (flow) =>
          taskFlowFromAnyState.holdInvestigatorRepairFailure(flow, {
            reason: "repair-action-limit",
          }),
        )
      : { stage: currentInvestigatorSource(db, current).stage };
    const next = transitionV2Task(db, audit, taskId, current.revision, {
      ...change,
      reason: fixed ? "repair-action-fixed" : "repair-action-failed",
      ...(exhausted && { investigatorOriginalHold: current.holdReason! }),
    });
    if (!next) throw new InvestigatorHoldRejected();
    recordRepair(
      audit,
      next,
      repair.cause,
      fixed
        ? { status: "fixed" }
        : {
            status: "failed",
            reason: exhausted ? "repair-action-limit" : "repair-action-failed",
            action: workplaceAction,
          },
      executionId,
    );
    return true;
  });
}

function mustPropagate(error: unknown) {
  return (
    error instanceof StaleConductorExecution ||
    error instanceof HostAuditError ||
    (error instanceof OrchestratorStoreError &&
      ["write-failed", "read-failed", "closed"].includes(error.code))
  );
}

// Bound the evidence before command assembly. Keep complete records so field-level
// screening sees decoded text and truncation cannot turn a partial record into data.
function boundedRecords(values: readonly unknown[], maxBytes: number) {
  let remaining = maxBytes;
  return values.flatMap((value) => {
    const encoded = JSON.stringify(value);
    if (!encoded) return [];
    const bytes = Buffer.byteLength(encoded) + 1;
    if (bytes > remaining) return [];
    remaining -= bytes;
    return [value];
  });
}

async function readScreenedInvestigatorEvidence(
  options: InvestigatorOptions,
  state: V2Task,
  checkRecords: ReturnType<typeof heldDiagnosisContext>["checks"],
  reviewSources: string[],
) {
  const { store, scan } = options;
  const executionTrace = store.workflowRead((db) =>
    db
      .query<{ id: string; data: string }>(
        `SELECT x.id, (
          SELECT json_group_array(json_object('kind', recent.kind, 'data', json(recent.data)))
          FROM (SELECT kind, data FROM events e
            WHERE e.subject_kind = 'execution' AND e.subject_id = x.id
              AND length(e.data) <= 8192 ORDER BY e.rowid DESC LIMIT 12) recent
        ) AS data
        FROM (SELECT id FROM executions WHERE task_id = ? ORDER BY rowid DESC LIMIT 3) x`,
      )
      .all(state.taskId),
  );
  const journal = await options
    .readInvestigatorJournal?.(state.taskId, state.journalAttempt)
    .catch(() => undefined);
  const originalHold =
    store.workflowRead(
      (db) => investigatorOriginalHoldDetails(db, state)?.code,
    ) ?? state.holdReason;
  const scopeSignal =
    originalHold === "needs-scope"
      ? journal?.findLast(
          (event) =>
            event.kind === "scope.requested" && event.status === "valid",
        )
      : originalHold === "no-changes"
        ? journal?.at(-1)
        : undefined;
  let scopeRequest:
    Awaited<ReturnType<typeof screenedScopeRequest>> | undefined;
  if (
    scopeSignal?.kind === "scope.requested" &&
    scopeSignal.status === "valid" &&
    options.readScopeNote
  ) {
    const read = options.readScopeNote;
    try {
      scopeRequest = await screenedScopeRequest(
        scopeSignal,
        (digest, limit) =>
          read(state.taskId, state.journalAttempt, digest, limit),
        scan,
      );
    } catch (error) {
      if (credentialHoldReason(error) === "credential-leak")
        throw new GoalPlannerFailure("credential-leak");
    }
  }
  const trace = {
    ...(scopeRequest && { scopeRequest }),
    ...(options.workplaceRepair?.available() && {
      workplace: { restartableComponent: "Concierge" },
    }),
    task: boundedRecords(
      store
        .listEvents({ subjectId: state.taskId, limit: 32 })
        .filter(({ kind }) => kind !== "task.repair-state"),
      16 * 1024,
    ),
    journal: boundedRecords(journal?.slice(-32) ?? [], 8 * 1024),
    executions: boundedRecords(
      executionTrace.map(({ id, data }) => ({
        id,
        events: boundedRecords(JSON.parse(data) as unknown[], 4096),
      })),
      12 * 1024,
    ),
    host: boundedRecords(
      executionTrace.flatMap(({ id }) => {
        const invocation = options.readInvestigatorHostTrace?.(id);
        if (!invocation || typeof invocation !== "object") return [];
        return Object.entries(invocation).flatMap(([kind, entries]) =>
          Array.isArray(entries)
            ? entries.slice(-5).map((record: unknown) => ({ id, kind, record }))
            : [],
        );
      }),
      12 * 1024,
    ),
    reviewAnswers:
      journal
        ?.slice(
          journal.findLastIndex(({ kind }) => kind === "review.authorized") + 1,
        )
        .filter(({ kind }) => kind === "review.answer") ?? [],
  };
  const checks = boundedRecords(
    checkRecords.map(({ result, ...check }) => ({
      ...check,
      result: result && JSON.parse(result),
    })),
    20 * 1024,
  );
  const guestOutput =
    (await options.readInvestigatorGuestOutput?.(state.taskId)) ?? null;
  try {
    const sources = [
      ...strictSources({ trace, checks, guestOutput }),
      ...reviewSources,
    ];
    await builtInCredentialScanner(...sources);
    await scan?.(...sources);
  } catch (error) {
    throw new GoalPlannerFailure(credentialHoldReason(error));
  }
  return { trace, checks, guestOutput };
}

// 保留中の Task を選定する。拒否の監査と対象への処理は tick で行う。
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
        const hold = investigatorHoldKind(
          state.holdReason ?? undefined,
          state.stage === "plan",
        );
        if (hold === "OperatorOnly") return [];
        if (hold === "ScopeReplanLimit") {
          const currentRoutedToHuman =
            scopeRoute(db, state)?.action === "human";
          const previousRoutedToReplan =
            !currentRoutedToHuman &&
            scopeRoute(db, { ...state, revision: state.revision - 1 })
              ?.action === "replan";
          if (
            scopeReplanLimitNeedsOperator(
              currentRoutedToHuman,
              previousRoutedToReplan,
            )
          )
            return [];
        }
        const run = v2InvestigatorRun(db, state);
        const interrupted: InterruptedInvestigation =
          run === undefined ? "None" : run === null ? "Corrupt" : "Resumable";
        const reviewConcern = investigatorReviewConcernHold(
          state.holdReason ?? undefined,
          state.stage === "ai-review",
        )
          ? {
              ...v2ReviewConcernEvidence(db, state),
              repeated: v2PriorReviewConcern(db, state),
            }
          : undefined;
        const reviewConcernExpired =
          reviewConcern &&
          reviewConcernCanExpire(interrupted) &&
          !reviewConcernRecoveryPending(state.updatedAt, now());
        const newDiagnosis = investigatorAppliesNewDiagnosisConditions(
          interrupted,
          !!reviewConcernExpired,
        );
        const hostCause = hostRepairCause(state.holdReason);
        if (
          newDiagnosis &&
          (!investigatorHasDiagnosisRoute(
            hold,
            !!investigate,
            !!reviewConcern,
          ) ||
            investigatorNewDiagnosisDeferred(
              hold,
              !!(
                goalNoteBoundaryHold(db, state.goalId) ||
                goalWaiting(store, state.goalId) ||
                v2RecoveryWait(db, state)
              ),
            ))
        )
          return [];
        const held = heldDiagnosisContext(db, state, now());
        const stopKind = stopKindFromReason(held.stop);
        const diagnosable = investigatorDiagnosableStop(stopKind);
        const eligible =
          held.stop.kind === "human-only" ? diagnosable || undefined : false;
        const attachment = investigatorAttachmentStop(stopKind, held.stop.code);
        const repeatedReviewConcern = !!reviewConcern?.repeated;
        if (
          investigatorDiagnosisExcluded(
            hold,
            newDiagnosis,
            held.prior[0]?.revision === state.revision,
            repeatedReviewConcern,
            diagnosable,
            attachment,
          )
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
          investigatorNeedsNewAttachment(
            hold,
            newDiagnosis,
            repeatedReviewConcern,
            attachment,
          ) &&
          investigatorAttachmentBlocked(
            exhausted ||
              (!snapshot &&
                investigatorAttachmentExhausted(db, taskId, budget)),
            held.prior[0]?.revision === state.revision - 1 &&
              storedObject(held.prior[0].decision)?.reason === state.holdReason,
            !!previous,
            !!reviewConcern,
          )
        )
          return [];
        // 証拠の読み出しはイベント本文を解析するため、修復記録を先に検証する。
        const lastRepair = latestRepair(db, taskId);
        const replacedTaskDiagnosis =
          lastRepair === null ? undefined : diagnosisOrigin(db, state);
        // ホストが守るのは中断記録・置き換え元・回復記録の 3 条件だけ。
        // 壊れた保存履歴と修復記録はモデルの判定に頼る。
        const records = investigatorTargetRecordDecision(
          interrupted,
          lastRepair === null,
          held.malformedRoutingRecord,
          replacedTaskDiagnosis === null,
          !snapshot,
        );
        if (records === "RejectRepairRecord") {
          rejected.push({ state, invalidRepairRecord: true });
          return [];
        }
        if (records === "RejectRoutingRecord") {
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
        const targetRecords = assertInvestigatorTargetRecords(
          run,
          replacedTaskDiagnosis,
          snapshot,
        );
        const failedRepair =
          lastRepair?.status === "failed" &&
          lastRepair.revision === state.revision
            ? lastRepair
            : undefined;
        const failedRepairAction = failedRepair?.action;
        const repair =
          !targetRecords.run && eligible && isRepairableStage(state.stage)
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
              run: targetRecords.run,
              reviewConcern,
              reviewConcernExpired,
              repair,
              failedRepairAction,
              previous,
              replacedTaskDiagnosis: targetRecords.replacedTaskDiagnosis,
              mayReplaceTask:
                state.prNumber === null &&
                isRepairableStage(state.stage) &&
                !!goalPlanner &&
                plannerCreatedTask(db, state.taskId),
              stageRetries: reviewConcern
                ? 0
                : targetRecords.snapshot.attempts.filter(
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

export function assertInvestigatorTargetRecords(
  run: ReturnType<typeof v2InvestigatorRun>,
  replacedTaskDiagnosis: ReturnType<typeof diagnosisOrigin>,
  snapshot: ReturnType<typeof investigatorRecoverySnapshot>,
): {
  run: Exclude<ReturnType<typeof v2InvestigatorRun>, null>;
  replacedTaskDiagnosis: Exclude<ReturnType<typeof diagnosisOrigin>, null>;
  snapshot: NonNullable<ReturnType<typeof investigatorRecoverySnapshot>>;
} {
  assert(
    run !== null && replacedTaskDiagnosis !== null && snapshot !== null,
    "Investigator が対象に選んだ Task の保存記録が不正です",
  );
  return {
    run,
    replacedTaskDiagnosis,
    snapshot,
  };
}

export async function tickInvestigator(
  options: InvestigatorOptions,
  budget: TaskRecoveryBudget,
  now: () => number,
  durationNow: () => number,
  trySlot: () => (() => void) | undefined,
  canContinue: () => boolean,
  canStart: () => boolean,
  dispatch: DispatchConductorWork,
  taskBusy?: (taskId: string) => boolean,
) {
  const { store, investigate, scan } = options;
  if (store.hostCheckJob()) return false;
  // A queued authorization can survive a swap. Once a restart is sent,
  // reconcile it from audited readiness instead of replaying the request.
  const pendingRestart = store.workflowRead((db) =>
    db
      .query<{
        taskId: string;
        revision: number;
        executionId: string;
        ready: number;
        started: number;
      }>(
        `SELECT a.subject_id AS taskId, json_extract(a.data, '$.revision') AS revision,
          json_extract(a.data, '$.executionId') AS executionId,
          EXISTS (SELECT 1 FROM events r WHERE r.kind = 'concierge.on-demand-ready'
            AND r.subject_kind = 'project' AND r.rowid > a.rowid
            AND json_extract(r.data, '$.repairExecutionId') =
              json_extract(a.data, '$.executionId')) AS ready,
          (json_extract(a.data, '$.deferred') IS NOT 1 OR EXISTS (
            SELECT 1 FROM events s WHERE s.subject_kind = 'task' AND s.subject_id = a.subject_id
              AND s.kind = 'task.repair-action-started' AND s.rowid > a.rowid
              AND json_extract(s.data, '$.executionId') = json_extract(a.data, '$.executionId')
          )) AS started
        FROM events a WHERE a.subject_kind = 'task' AND a.kind = 'task.repair-action-authorized'
          AND json_extract(a.data, '$.action') = 'restart-workplace-component'
          AND NOT EXISTS (SELECT 1 FROM events f WHERE f.subject_id = a.subject_id
            AND f.subject_kind = 'task' AND f.kind = 'task.repair-action-finished'
            AND json_extract(f.data, '$.executionId') = json_extract(a.data, '$.executionId'))
          AND NOT ${v2HoldCommandRejected("a.subject_id", "json_extract(a.data, '$.revision')")}
        ORDER BY a.rowid LIMIT 1`,
      )
      .get(),
  );
  async function startWorkplaceRepair(
    restart: Parameters<typeof finishWorkplaceRepair>[1],
    execution: ConductorExecution,
  ) {
    if (!canStart()) return false;
    const repairWorkplace = options.workplaceRepair;
    if (!repairWorkplace?.available())
      return finishWorkplaceRepair(store, restart, false, execution);
    const writeOutcome = investigatorOutcomeWriter(store, restart, execution);
    const ready = writeOutcome((db, audit) => {
      const current = knownV2Task(db, restart.taskId);
      const repair = latestRepair(db, restart.taskId);
      if (
        !current ||
        current.revision !== restart.revision ||
        goalWaiting(store, current.goalId) ||
        goalNoteBoundaryHold(db, current.goalId) ||
        store.v2GoalDiscardRequested(current.goalId) ||
        hasLiveWork(db, restart.taskId) ||
        repair?.status !== "repairing" ||
        repair.executionId !== restart.executionId ||
        repair.action !== workplaceAction
      )
        return false;
      currentInvestigatorSource(db, current);
      audit.append("task.repair-action-started", "task", restart.taskId, {
        executionId: restart.executionId,
        revision: restart.revision,
        action: workplaceAction,
      });
      return true;
    });
    if (ready === null) return false;
    if (!ready) return finishWorkplaceRepair(store, restart, false, execution);
    let fixed = false;
    try {
      store.authorizeConductorEffect(true, execution);
      fixed = await repairWorkplace.restart(restart.executionId);
    } catch (error) {
      if (mustPropagate(error)) throw error;
    }
    conductorResult(store, fixed ? undefined : "failed");
    return finishWorkplaceRepair(store, restart, fixed, execution);
  }

  if (pendingRestart && !taskBusy?.(pendingRestart.taskId)) {
    if (pendingRestart.started || pendingRestart.ready) {
      if (finishWorkplaceRepair(store, pendingRestart, !!pendingRestart.ready))
        return true;
    } else {
      const state = store.knownV2Task(pendingRestart.taskId);
      if (
        state &&
        (await dispatch(
          { work: "investigate", task: state },
          trySlot,
          (_, execution) => startWorkplaceRepair(pendingRestart, execution),
        ))
      )
        return true;
    }
  }
  if (!canStart()) return false;
  const { candidates, rejected, unreadableStages } = selectInvestigatorTargets(
    options,
    budget,
    now,
    taskBusy,
  );
  if (unreadableStages.length)
    store.workflowWrite((db, audit) => {
      for (const taskId of unreadableStages) knownV2Task(db, taskId, audit);
    });
  let handedOff = false;
  for (const { state, evidence, invalidRepairRecord } of rejected) {
    let boundary: string | undefined;
    // 振り分けを拒否する前にも、ホストで証拠を走査して保護の保留を優先する。
    if (evidence) {
      try {
        await readScreenedInvestigatorEvidence(
          options,
          state,
          evidence.checks,
          evidence.reviewSources,
        );
      } catch (error) {
        if (mustPropagate(error)) throw error;
        if (
          error instanceof GoalPlannerFailure &&
          investigatorBoundary(error.code)
        )
          boundary = error.code;
      }
      if (!canStart()) return handedOff;
    }
    const writeOutcome = investigatorOutcomeWriter(store, state);
    const changed = writeOutcome((db, audit) => {
      const current = v2Task(db, state.taskId);
      if (current?.revision !== state.revision || taskBusy?.(state.taskId))
        return;
      if (!validateStoredV2TaskStage(db, audit, current)) return false;
      if (invalidRepairRecord)
        return recordRejectedTaskHold(db, audit, current, {
          actor: "host",
          route: "repair-action-record",
        });
      if (boundary && evidence) {
        if (
          store.hostCheckJob() ||
          store.v2GoalDiscardRequested(state.goalId) ||
          hasLiveWork(db, state.taskId) ||
          hasRejectedTaskHold(db, state.taskId, state.revision)
        )
          return false;
        return finishUnstartedInvestigatorBoundary(
          db,
          audit,
          state,
          evidence.cause,
          boundary,
        );
      }
      recordRejectedTaskHold(db, audit, current, {
        actor: "host",
        route: "investigator-routing",
      });
    });
    if (changed) handedOff = true;
  }
  const pending = candidates.flatMap(({ state, context }) => {
    if (replanHold(state.holdReason))
      return [{ state, context, roundLimit: 0, attachment: false }];
    const writeOutcome = investigatorOutcomeWriter(store, state);
    const { stop, cause, previous, run, reviewConcern, eligible } = context;
    const task = store.getTask(state.taskId);
    if (!task) return [];
    const roundLimit = taskRoundLimit(task.content.budgets.maxRetries);
    const limit =
      stop.kind === "budget-exhausted"
        ? stop.code
        : state.roundTrips >= roundLimit
          ? roundTripLimitHold()
          : state.collisions >= collisionLimit
            ? collisionLimitHold()
            : null;
    let { attachment } = context;
    if (!run) {
      if (context.reviewConcernExpired) {
        const changed = writeOutcome((db, audit) => {
          if (
            v2Task(db, state.taskId)?.revision !== state.revision ||
            store.v2GoalDiscardRequested(state.goalId) ||
            v2InvestigatorRun(db, state) !== undefined ||
            hasLiveWork(db, state.taskId)
          )
            return false;
          return finishUnstartedReviewConcern(
            db,
            audit,
            state,
            cause,
            investigatorHumanHold(),
            "review-concern-recovery-timeout",
          );
        });
        if (changed) handedOff = true;
        return [];
      }
      if (reviewConcern?.repeated)
        return [{ state, context, roundLimit, attachment }];
      if (eligible && (context.exhausted || limit)) {
        // Commit the Operator hold before asking for a slot on a later tick.
        const changed = writeOutcome((db, audit) => {
          const change = requireInvestigatorHold(db, state, (flow) =>
            taskFlowFromAnyState.holdInvestigatorLimit(flow, {
              budgetExhausted: context.exhausted,
              limit: limit ?? "",
            }),
          );
          return transitionV2Task(db, audit, state.taskId, state.revision, {
            ...change,
            reason: change.holdReason,
            investigatorOriginalHold: state.holdReason!,
          });
        });
        if (changed) handedOff = true;
        return [];
      }
      if (previous && !context.repair && !reviewConcern) {
        const changed = writeOutcome((db, audit) => {
          if (v2Task(db, state.taskId)?.revision !== state.revision) return;
          const change = requireInvestigatorHold(
            db,
            state,
            taskFlowFromAnyState.holdRepeatedInvestigatorCause,
          );
          audit.append("task.investigator-finished", "task", state.taskId, {
            revision: state.revision,
            executionId: previous.executionId,
            cause,
            decision: { action: "human", reason: "repeat-hold" },
          });
          return transitionV2Task(db, audit, state.taskId, state.revision, {
            ...change,
            reason: "repeat-hold",
            investigatorOriginalHold: state.holdReason!,
          });
        });
        if (changed) handedOff = true;
        return [];
      }
    } else {
      attachment = run.attachment;
    }

    return [{ state, context, roundLimit, attachment }];
  });
  if (handedOff) return true;

  async function runWork(
    { state, context, roundLimit, attachment }: (typeof pending)[number],
    acquire: () => Promise<(() => void) | undefined>,
    execution: ConductorExecution,
  ) {
    const writeOutcome = investigatorOutcomeWriter(store, state, execution);
    if (replanHold(state.holdReason))
      return replan(
        options,
        state,
        now,
        acquire,
        canContinue,
        canStart,
        execution,
      );
    const { stop, cause, run, reviewConcern } = context;
    const reviewSources = reviewConcernSources(
      reviewConcern?.notes,
      reviewConcern?.rawAnswer,
    );
    if (
      !run &&
      reviewConcern &&
      (reviewConcern.repeated || !reviewConcern.findings || !investigate)
    ) {
      if (!canStart()) return false;
      let boundary: string | undefined;
      try {
        if (reviewSources.length) {
          await builtInCredentialScanner(...reviewSources);
          if (scan && scan !== builtInCredentialScanner)
            await scan(...reviewSources);
        }
      } catch (error) {
        boundary = credentialHoldReason(error);
      }
      if (!canStart()) return false;
      if (boundary) recordConductorBoundary(store, boundary, execution);
      return !!writeOutcome((db, audit) => {
        if (
          v2Task(db, state.taskId)?.revision !== state.revision ||
          store.v2GoalDiscardRequested(state.goalId) ||
          goalWaiting(store, state.goalId) ||
          goalNoteBoundaryHold(db, state.goalId) ||
          hasLiveWork(db, state.taskId)
        )
          return false;
        let hold: string | null = boundary ?? null;
        if (!hold) {
          requireInvestigatorRecoverySnapshot(db, state.taskId);
          if (reviewConcern.repeated) hold = investigatorHumanHold();
          else if (state.journalAttempt >= MAX_V2_JOURNAL_ATTEMPT)
            hold = journalAttemptLimitHold();
          else if (
            !recordV2RecoveryAttempt(db, audit, state.taskId, budget, {
              kind: "investigator-stage-retry",
              cause,
            }).ok
          )
            hold = taskBudgetHold();
        }
        return finishUnstartedReviewConcern(
          db,
          audit,
          state,
          cause,
          hold,
          hold === investigatorHumanHold()
            ? "repeat-hold"
            : (hold ?? "investigator-stage-retry"),
          !reviewConcern.repeated && reviewConcern.findings && !investigate
            ? "investigator-unavailable"
            : undefined,
        );
      });
    }
    let workplaceRestart:
      Parameters<typeof finishWorkplaceRepair>[1] | undefined;
    const finish = (
      launch: Pick<InvestigatorRun, "executionId" | "cause"> & {
        repair?: unknown;
      },
      result: DiagnosisResult | "failed",
      elapsedMs: number,
      failure?: string,
      canResume = false,
    ) => {
      if (failure) recordConductorBoundary(store, failure);
      return !!writeOutcome((db, audit) => {
        if (
          !currentV2TaskForWrite(db, audit, state) ||
          v2InvestigatorRun(db, state)?.executionId !== launch.executionId ||
          store.v2GoalDiscardRequested(state.goalId)
        )
          return false;
        currentInvestigatorSource(db, state);
        const boundary =
          failure && investigatorBoundary(failure) ? failure : undefined;
        const hardStop = !!boundary || stop.kind === "boundary-violation";
        // 保護の保留と監査は回復予算の記録が壊れていても保存する。
        const previousSnapshot = hardStop
          ? investigatorRecoverySnapshot(db, state.taskId)
          : requireInvestigatorRecoverySnapshot(db, state.taskId);
        if (previousSnapshot && elapsedMs > 0)
          recordV2RecoveryDuration(db, audit, state, elapsedMs);
        const snapshot =
          !hardStop && elapsedMs > 0
            ? requireInvestigatorRecoverySnapshot(db, state.taskId)
            : previousSnapshot;
        const routing: DiagnosisState = {
          stop,
          taskBudgetExhausted: !!(
            !hardStop &&
            snapshot &&
            assessRecoveryBudget(budget, snapshot).exhaustion
          ),
          roundTrips: state.roundTrips,
          roundTripLimit: roundLimit,
          collisions: state.collisions,
          collisionLimit,
          stageRetries: context.stageRetries,
          stageRetryLimit: INVESTIGATOR_STAGE_RETRY_LIMIT,
          consecutiveReplans: consecutiveDiagnosisReplans(db, state.goalId),
          mayReplaceTask: context.mayReplaceTask,
          holds: {
            policy: "pr6",
            previouslyDiagnosedCauses: [],
            currentCause: cause,
            ...(context.replacedTaskDiagnosis && {
              replacedTaskDiagnosis: context.replacedTaskDiagnosis,
            }),
          },
        };
        const diagnosis =
          result !== "failed" && result.ok ? result.diagnosis : undefined;
        const draft = diagnosis?.repairDraft && {
          ...diagnosis.repairDraft,
          suggestedIntegration:
            diagnosis.repairDraft.trustBoundary === "clear"
              ? ("auto-merge" as const)
              : ("pr-only" as const),
        };
        const detectedRepair =
          diagnosis?.class === "ab-code"
            ? "ab-code"
            : repairClass(diagnosis?.class ?? null);
        let decision: DiagnosisDecision = boundary
          ? { action: "human", reason: "hard-stop" }
          : routeDiagnosis(result, routing);
        if (decision.reason === "investigator-routing-record")
          throw new InvestigatorHoldRejected(true);
        const firstReviewConcern = reviewConcern && !reviewConcern.repeated;
        // Raw Reviewer output is evidence for diagnosis. A fresh Reviewer
        // must produce actionable findings before a return to the Executor.
        const rawOnlyExecutorFix =
          decision.action === "executor-fix" &&
          firstReviewConcern &&
          reviewConcern.findings &&
          !reviewConcern.reviewNotes;
        const retryReviewFailure =
          firstReviewConcern &&
          (!failure || failure === "investigator-interrupted") &&
          [
            "unknown-class",
            "invalid-diagnosis",
            "investigator-failed",
          ].includes(decision.reason)
            ? decision.reason
            : undefined;
        const retryReview = retryReviewFailure || rawOnlyExecutorFix;
        const repair =
          investigate &&
          !attachment &&
          !boundary &&
          diagnosis?.class !== "task-content" &&
          !(reviewConcern && (retryReview || diagnosis?.class === "unknown")) &&
          isRepairableStage(state.stage)
            ? (launch.repair ?? detectedRepair)
            : undefined;
        if (retryReview)
          decision = {
            action: "retry-stage",
            reason: "unknown-review-concern",
            stageRetries: 1,
          };
        const prerequisite = failure && humanRepairPrerequisite(failure);
        const proposedRepair = repairAction(diagnosis?.recommended);
        const atRepairLimit =
          !!repair &&
          !launch.repair &&
          !hasRepairAttemptsRemaining(db, state.taskId);
        if (repair && !launch.repair && !atRepairLimit)
          recordRepair(
            audit,
            state,
            repair,
            { status: "investigating" },
            launch.executionId,
          );
        if (repair) {
          if (atRepairLimit)
            decision = { action: "human", reason: "repair-attempt-limit" };
          else if (
            diagnosis &&
            proposedRepair &&
            canContinue() &&
            !store.hostCheckJob() &&
            !goalWaiting(store, state.goalId) &&
            !goalNoteBoundaryHold(db, state.goalId) &&
            !hasLiveWork(db, state.taskId) &&
            !executorQuestion(db, state)?.pending &&
            stop.kind === "human-only" &&
            stop.diagnosable &&
            diagnosis.class !== "unknown" &&
            !routing.taskBudgetExhausted &&
            state.roundTrips < roundLimit &&
            state.collisions < collisionLimit
          ) {
            if (
              repairActionUsage(db, state.taskId, proposedRepair).attempts >=
              repairActionLimit(proposedRepair)
            )
              decision = { action: "human", reason: "repair-action-limit" };
            else if (
              (proposedRepair === "resume-task" && !canResume) ||
              (proposedRepair === "release-slot" &&
                (!canResume ||
                  !state.baseMainCommit ||
                  v2SlotReleased(db, state.taskId))) ||
              (proposedRepair === "restart-task-vm" &&
                state.stage === "plan") ||
              (proposedRepair === workplaceAction &&
                !options.workplaceRepair?.available())
            )
              decision = {
                action: "human",
                reason: "repair-action-rejected",
              };
            else
              decision =
                proposedRepair === "retry-stage"
                  ? {
                      action: proposedRepair,
                      reason: "recommended-retry-stage",
                      stageRetries: context.stageRetries + 1,
                    }
                  : {
                      action: proposedRepair,
                      reason: "recommended-repair-action",
                    };
          } else if (
            decision.action !== "human" ||
            diagnosis?.recommended === "replan" ||
            diagnosis?.recommended === "executor-fix"
          )
            decision = { action: "human", reason: "repair-action-rejected" };
        }
        if (
          decision.action === "executor-fix" &&
          (!state.workSessionId ||
            !state.baseMainCommit ||
            !isRepairableStage(state.stage))
        )
          decision = {
            action: "human",
            reason: "executor-session-unavailable",
          };
        if (
          decision.action === "retry-stage" &&
          !isRepairableStage(state.stage)
        )
          decision = { action: "human", reason: "stage-not-retryable" };
        if (
          (decision.action === "retry-stage" ||
            decision.action === "restart-task-vm" ||
            decision.action === "executor-fix") &&
          state.journalAttempt >= MAX_V2_JOURNAL_ATTEMPT
        )
          decision = { action: "human", reason: "journal-attempt-limit" };

        const roundTripLimitReached =
          decision.action === "executor-fix" &&
          decision.roundTrips >= roundLimit;
        if (roundTripLimitReached)
          decision = { action: "human", reason: "round-trip-limit" };
        const requestedAction = repairAction(decision.action);
        if (requestedAction) {
          const recorded = recordV2RecoveryAttempt(
            db,
            audit,
            state.taskId,
            budget,
            {
              kind:
                requestedAction === "retry-stage"
                  ? "investigator-stage-retry"
                  : "investigator-repair-action",
              cause,
            },
          );
          if (!recorded.ok)
            decision = { action: "human", reason: "task-budget" };
        }
        audit.append("task.investigator-finished", "task", state.taskId, {
          revision: state.revision,
          executionId: launch.executionId,
          cause: launch.cause,
          ...(diagnosis && {
            classification: diagnosis.class,
            recommended: diagnosis.recommended,
            evidenceDigest: contentDigest(diagnosis.evidence),
          }),
          decision,
          ...((failure ?? retryReviewFailure) && {
            failure: failure ?? retryReviewFailure,
          }),
        });
        if (diagnosis) {
          const { repairDraft: _draft, ...record } = diagnosis;
          db.query("INSERT INTO v2_diagnoses VALUES (?, ?, ?)").run(
            launch.executionId,
            state.taskId,
            JSON.stringify(record),
          );
        }
        const change = (fields: Parameters<typeof transitionV2Task>[4]) =>
          transitionV2Task(db, audit, state.taskId, state.revision, fields);
        if (launch.repair && !investigate) {
          recordRepair(
            audit,
            state,
            launch.repair,
            {
              status: "failed",
              reason: "investigator-interrupted",
            },
            launch.executionId,
          );
          if (!reviewConcern) return true;
        }
        if (prerequisite && !attachment) {
          if (repair)
            recordRepair(
              audit,
              { ...state, revision: state.revision + 1 },
              repair,
              { status: "failed", reason: prerequisite },
              launch.executionId,
            );
          return !!change({
            ...requireInvestigatorHold(db, state, (flow) =>
              taskFlowFromAnyState.holdInvestigatorFailure(flow, {
                code: prerequisite,
              }),
            ),
            reason: prerequisite,
          });
        }
        if (repair) {
          const next = { ...state, revision: state.revision + 1 };
          const action = repairAction(decision.action);
          if (action) {
            audit.append(
              "task.repair-action-authorized",
              "task",
              state.taskId,
              {
                action,
                executionId: launch.executionId,
                revision: next.revision,
                stage: state.stage,
                attempt: state.journalAttempt,
                ...(action === workplaceAction && {
                  component: "Concierge",
                  deferred: true,
                }),
              },
            );
            recordRepair(
              audit,
              next,
              repair,
              { status: "repairing", action },
              launch.executionId,
            );
            if (action === workplaceAction) {
              if (
                !change({
                  stage: state.stage,
                  reason: "investigator-workplace-restart",
                })
              )
                return false;
              workplaceRestart = {
                taskId: state.taskId,
                revision: next.revision,
                executionId: launch.executionId,
              };
              return true;
            }
          } else {
            const reason = failure ?? decision.reason;
            recordRepair(
              audit,
              next,
              repair,
              {
                status: "failed",
                reason,
                ...(reason === "repair-action-limit" &&
                  proposedRepair && { action: proposedRepair }),
                ...(draft && { draft }),
              },
              launch.executionId,
            );
            const held = requireInvestigatorHold(db, state, (flow) =>
              taskFlowFromAnyState.holdInvestigatorRepairFailure(flow, {
                reason: decision.reason,
              }),
            );
            return !!change({
              ...held,
              reason: held.holdReason,
              investigatorOriginalHold: state.holdReason!,
            });
          }
        }
        if (boundary)
          return !!change({
            ...requireInvestigatorHold(db, state, (flow) =>
              taskFlowFromAnyState.holdInvestigatorFailure(flow, {
                code: boundary,
              }),
            ),
            reason: boundary,
            investigatorOriginalHold: state.holdReason!,
          });
        if (attachment) {
          if (draft)
            recordRepair(
              audit,
              state,
              "ab-code",
              {
                status: "failed",
                reason: decision.reason,
                draft,
              },
              launch.executionId,
            );
          return true;
        }
        if (decision.action === "executor-fix") {
          const notes = buildFeedbackBundle({
            round: decision.roundTrips,
            roundLimit,
            failedChecks: context.checks
              .filter(({ status }) => status === "failed")
              .map(({ name, location, result }) => {
                const details = result
                  ? (JSON.parse(result) as {
                      exitCode?: number | null;
                      lastLines?: string[];
                    })
                  : {};
                return {
                  name,
                  location,
                  exitCode: details?.exitCode ?? null,
                  tail: Array.isArray(details?.lastLines)
                    ? details.lastLines.join("\n")
                    : "",
                };
              }),
            // A diagnosis can quote the raw Reviewer diagnostic in its references.
            ...(diagnosis && {
              diagnosis:
                reviewConcern?.findings && !reviewConcern.reviewNotes
                  ? { ...diagnosis, evidence: [] }
                  : diagnosis,
            }),
            ...(reviewConcern?.reviewNotes && {
              review: { review: "concern", notes: reviewConcern.reviewNotes },
            }),
          });
          saveV2CheckEvidence(
            db,
            state.taskId,
            state.revision + 1,
            "feedback",
            {
              notes,
              candidate: state.candidateCommit,
              digest: state.candidateDigest,
              diagnosis: true,
              previous:
                v2ExecutorCheckpoint(db, state)?.commit ??
                state.candidateCommit,
            },
          );
          return !!change({
            stage: "implement",
            reason: "investigator-executor-fix",
            holdReason: null,
            roundTrips: decision.roundTrips,
            journalAttempt: state.journalAttempt + 1,
          });
        }
        if (
          decision.action === "retry-stage" ||
          decision.action === "restart-task-vm"
        )
          return !!change({
            stage: state.stage,
            reason:
              decision.action === "retry-stage"
                ? "investigator-stage-retry"
                : "investigator-restart-task-vm",
            holdReason: null,
            journalAttempt: state.journalAttempt + 1,
          });
        if (
          decision.action === "resume-task" ||
          decision.action === "release-slot"
        )
          return !!change({
            stage: state.stage,
            reason:
              decision.action === "resume-task"
                ? "investigator-resume-task"
                : "investigator-release-slot",
            holdReason: null,
          });
        return !!change({
          ...requireInvestigatorHold(db, state, (flow) =>
            taskFlowFromAnyState.holdInvestigatorDiagnosis(flow, {
              replan: decision.action === "replan",
              reason: decision.reason,
            }),
          ),
          reason: decision.reason,
          investigatorOriginalHold: state.holdReason!,
          ...(roundTripLimitReached && { roundTrips: roundLimit }),
        });
      });
    };

    if (run) return finish(run, "failed", 0, "investigator-interrupted");
    if (!investigate || !canStart()) return false;
    const handOffReviewConcern = (reason: string) =>
      !!reviewConcern &&
      !!writeOutcome((db, audit) => {
        if (
          v2Task(db, state.taskId)?.revision !== state.revision ||
          v2InvestigatorRun(db, state) !== undefined ||
          store.v2GoalDiscardRequested(state.goalId) ||
          hasLiveWork(db, state.taskId)
        )
          return false;
        return finishUnstartedReviewConcern(
          db,
          audit,
          state,
          cause,
          investigatorHumanHold(),
          reason,
        );
      });
    if (reviewConcern && !store.getGoalNote(state.goalId))
      return handOffReviewConcern("missing-goal-note");
    if (!store.prepareGoalHandoffs(state.goalId, execution))
      return handOffReviewConcern("goal-handoff-unavailable");
    const preparedNote = store.getGoalNote(state.goalId);
    const action = context.failedRepairAction;
    const exhaustedAction =
      context.repair &&
      action &&
      action !== workplaceAction &&
      store.workflowRead(
        (db) =>
          repairActionUsage(db, state.taskId, action).attempts >=
          repairActionLimit(action),
      )
        ? action
        : undefined;
    const blockedRepair = !context.repair
      ? null
      : exhaustedAction && exhaustedAction !== "retry-stage"
        ? "repair-action-limit"
        : !preparedNote
          ? "missing-goal-note"
          : !store.workflowRead((db) =>
                hasRepairAttemptsRemaining(db, state.taskId),
              )
            ? "repair-attempt-limit"
            : null;
    if (context.repair && blockedRepair) {
      const repair = context.repair;
      return !!writeOutcome((db, audit) => {
        if (
          v2Task(db, state.taskId)?.revision !== state.revision ||
          v2InvestigatorRun(db, state) !== undefined ||
          store.hostCheckJob() ||
          goalWaiting(store, state.goalId) ||
          goalNoteBoundaryHold(db, state.goalId) ||
          store.v2GoalDiscardRequested(state.goalId) ||
          hasLiveWork(db, state.taskId)
        )
          return false;
        const reason = blockedRepair;
        recordRepair(
          audit,
          { ...state, revision: state.revision + 1 },
          repair,
          {
            status: "failed",
            reason,
            ...(exhaustedAction && { action: exhaustedAction }),
          },
        );
        return !!transitionV2Task(db, audit, state.taskId, state.revision, {
          ...requireInvestigatorHold(db, state, (flow) =>
            taskFlowFromAnyState.holdInvestigatorRepairFailure(flow, {
              reason,
            }),
          ),
          reason,
          investigatorOriginalHold: state.holdReason!,
        });
      });
    }
    if (!preparedNote) return handOffReviewConcern("missing-goal-note");
    let release: (() => void) | undefined;
    try {
      release = await acquire();
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      return !!writeOutcome((db, audit) => {
        const change = requireInvestigatorHold(
          db,
          state,
          taskFlowFromAnyState.holdInvestigatorConfiguration,
        );
        return transitionV2Task(db, audit, state.taskId, state.revision, {
          ...change,
          reason: change.holdReason,
          investigatorOriginalHold: state.holdReason!,
        });
      });
    }
    if (!release) return false;
    let transitioned: boolean;
    try {
      if (!canStart()) return false;
      const executionId = randomUUID();
      const launch = {
        revision: state.revision,
        executionId,
        cause,
        attachment,
        ...(context.repair && !attachment && { repair: context.repair }),
      };
      const recordStart = (boundary?: string) =>
        canStart() &&
        writeOutcome((db, audit) => {
          if (
            !currentV2TaskForWrite(db, audit, state) ||
            v2InvestigatorRun(db, state) !== undefined ||
            store.hostCheckJob() ||
            goalWaiting(store, state.goalId) ||
            goalNoteBoundaryHold(db, state.goalId) ||
            store.v2GoalDiscardRequested(state.goalId) ||
            hasLiveWork(db, state.taskId) ||
            (launch.repair && !hasRepairAttemptsRemaining(db, state.taskId))
          )
            return false;
          currentInvestigatorSource(db, state);
          if (!investigatorRecoverySnapshot(db, state.taskId)) {
            if (!boundary) throw new InvestigatorHoldRejected(true);
            return (
              finishUnstartedInvestigatorBoundary(
                db,
                audit,
                state,
                cause,
                boundary,
              ) && "held"
            );
          }
          const result = recordV2RecoveryAttempt(
            db,
            audit,
            state.taskId,
            budget,
            {
              kind: "investigator-call",
              cause,
            },
          );
          if (!result.ok) {
            if (reviewConcern)
              return (
                finishUnstartedReviewConcern(
                  db,
                  audit,
                  state,
                  cause,
                  boundary ?? taskBudgetHold(),
                  boundary ?? taskBudgetHold(),
                ) && "held"
              );
            return false;
          }
          audit.append(
            "task.investigator-started",
            "task",
            state.taskId,
            launch,
          );
          if (launch.repair)
            recordRepair(
              audit,
              state,
              launch.repair,
              { status: "investigating" },
              executionId,
            );
          return true;
        });
      const started = durationNow();
      let result: DiagnosisResult | "failed" = "failed";
      let failure: string | undefined;
      let recorded = false;
      try {
        const evidence = await readScreenedInvestigatorEvidence(
          options,
          state,
          context.checks,
          reviewSources,
        );
        const input = {
          executionId,
          taskId: state.taskId,
          note: preparedNote,
          ...evidence,
          ...(reviewConcern?.findings && {
            reviewFindings: reviewConcern.findings,
          }),
          ...(launch.repair &&
            launch.repair !== "ab-code" && { repair: launch.repair }),
        };
        // Evidence preparation can outlast a drain and reopening. Only
        // charge the attempt once this reservation can still launch.
        const admission = recordStart();
        if (admission !== true) return admission === "held";
        recorded = true;
        store.authorizeConductorEffect(true, execution);
        const answer = await investigate(input);
        try {
          const sources: string[] = typeof answer === "string" ? [answer] : [];
          let decoded: unknown = answer;
          if (
            typeof answer === "string" &&
            Buffer.byteLength(answer) <= 256 * 1024
          ) {
            try {
              decoded = JSON.parse(answer);
            } catch {
              // The schema parser reports invalid JSON after the raw screen.
            }
          }
          containsCredential(decoded, (source) => {
            sources.push(source);
            return false;
          });
          await builtInCredentialScanner(...sources);
          await scan?.(...sources);
        } catch (error) {
          throw new GoalPlannerFailure(credentialHoldReason(error));
        }
        result = parseDiagnosis(answer, builtInCredentialMatch);
        if (!result.ok && result.error === "credential-leak") {
          failure = result.error;
          recordConductorBoundary(store, failure, execution);
        }
      } catch (error) {
        if (mustPropagate(error)) throw error;
        if (
          error instanceof GoalPlannerFailure &&
          (["credential-leak", "scan-incomplete"].includes(error.code) ||
            humanRepairPrerequisite(error.code))
        )
          failure = error.code;
        if (failure) recordConductorBoundary(store, failure, execution);
        // A preparation failure still needs a durable outcome while
        // admission is open.
        if (!recorded) {
          const admission = recordStart(
            failure === "credential-leak" || failure === "scan-incomplete"
              ? failure
              : undefined,
          );
          if (admission !== true) return admission === "held";
        }
      }
      const recommended =
        result !== "failed" && result.ok && result.diagnosis.recommended;
      const canResume =
        (recommended === "resume-task" || recommended === "release-slot") &&
        (await options
          .canResumeRepairAttempt?.(state)
          .catch((error: unknown) => {
            if (mustPropagate(error)) throw error;
            return false;
          })) === true;
      conductorResult(store, result === "failed" ? "failed" : undefined);
      transitioned = finish(
        launch,
        result,
        Math.max(0, Math.floor(durationNow() - started)),
        failure,
        canResume,
      );
    } finally {
      release();
    }
    if (workplaceRestart && canStart())
      return startWorkplaceRepair(workplaceRestart, execution);
    return transitioned;
  }

  for (const candidate of pending) {
    const { state } = candidate;
    const replanning = replanHold(state.holdReason);
    const sourceKind =
      state.holdReason === "scope-replan"
        ? "task.scope-routed"
        : "task.investigator-finished";
    const replanningSource =
      replanning &&
      store.workflowRead((db) => ({
        attempt: replanAttemptCount(db, state) + 1,
        retry: replanRetry(db, state),
        source: db
          .query<{ id: string }>(
            `SELECT id FROM events WHERE subject_id = ?
        AND kind = ? ORDER BY rowid DESC LIMIT 1`,
          )
          .get(state.taskId, sourceKind),
      }));
    if (
      replanningSource &&
      replanningSource.attempt <= REPLAN_ATTEMPT_LIMIT &&
      replanningSource.retry &&
      now() < replanningSource.retry.at
    )
      continue;
    const changed = await dispatch(
      {
        work: replanning ? "replan" : "investigate",
        task: state,
        goalId: state.goalId,
        ...(replanningSource && {
          attempt: replanningSource.attempt,
          ...(replanningSource.retry && {
            readyAt: replanningSource.retry.at,
            readyEventId: replanningSource.retry.id,
          }),
          ...(replanningSource.source && {
            triggerEventId: replanningSource.source.id,
            triggerKind: sourceKind,
          }),
        }),
      },
      trySlot,
      (acquire, execution) => runWork(candidate, acquire, execution),
    );
    if (changed) return true;
  }
  return false;
}

async function replan(
  options: InvestigatorOptions,
  state: V2Task,
  now: () => number,
  trySlot: () => Promise<(() => void) | undefined>,
  canContinue: () => boolean,
  canStart: () => boolean,
  conductorExecution: ConductorExecution,
) {
  const { store, goalPlanner: planner, scan, currentMain } = options;
  const fromScope = state.holdReason === "scope-replan";
  const pending = store.workflowRead((db) => ({
    attempts: replanAttemptCount(db, state),
    retryAt: replanRetry(db, state)?.at ?? null,
    recorded: fromScope ? undefined : v2DiagnosisForReplan(db, state.taskId),
    scope: fromScope ? scopeRoute(db, state) : undefined,
  }));
  const diagnosis: Diagnosis | undefined =
    pending.scope?.action === "replan"
      ? {
          class: "task-content",
          recommended: "replan",
          evidence: [{ kind: "trace", ref: "Executor needs-scope" }],
        }
      : pending.recorded?.diagnosis;
  let authorizedExecution: string | undefined;
  const writeOutcome = investigatorOutcomeWriter(
    store,
    state,
    conductorExecution,
  );
  const fail = (reason: string, lastFailure?: string) => {
    recordConductorBoundary(store, reason);
    return !!writeOutcome((db, audit) => {
      if (
        !currentV2TaskForWrite(db, audit, state) ||
        (authorizedExecution &&
          !replanAuthorized(
            db,
            state.taskId,
            state.revision,
            authorizedExecution,
          ))
      )
        return false;
      audit.append(
        fromScope ? "task.scope-replan-finished" : "task.investigator-finished",
        "task",
        state.taskId,
        {
          executionId:
            pending.recorded?.executionId ??
            authorizedExecution ??
            pending.scope?.executionId ??
            null,
          cause: pending.recorded?.cause ?? null,
          revision: state.revision,
          decision: { action: "human", reason },
          ...(lastFailure && { lastFailure }),
        },
      );
      const originalHold = fromScope
        ? "needs-scope"
        : investigatorOriginalHold(db, state, pending.recorded);
      return !!transitionV2Task(db, audit, state.taskId, state.revision, {
        ...requireInvestigatorHold(db, state, (flow) =>
          taskFlowFromAnyState.holdInvestigatorReplanFailure(flow, {
            reason,
          }),
        ),
        reason,
        ...(originalHold && { investigatorOriginalHold: originalHold }),
      });
    });
  };
  const scopeLimitReached = () =>
    fromScope &&
    store.workflowRead(
      (db) =>
        consecutiveDiagnosisReplans(db, state.goalId) >= DIAGNOSIS_REPLAN_LIMIT,
    );
  const scheduleRetry = (executionId: string, reason?: string) =>
    store.workflowWrite((db, audit) => {
      if (
        !currentV2TaskForWrite(db, audit, state) ||
        !replanAuthorized(db, state.taskId, state.revision, executionId)
      )
        return false;
      audit.append(
        "task.diagnosis-replan-retry-scheduled",
        "task",
        state.taskId,
        {
          revision: state.revision,
          executionId,
          retryAtMs: now() + BASE_RETRY_MS,
          ...(reason && { reason }),
        },
      );
      return true;
    }, conductorExecution);
  const retryScopeReplan = (reason: string) => {
    if (!fromScope || !authorizedExecution) return fail(reason);
    conductorResult(store, "failed");
    if (scopeLimitReached()) return fail("replan-limit");
    if (pending.attempts + 1 >= REPLAN_ATTEMPT_LIMIT)
      return fail("replan-retry-limit", reason);
    return scheduleRetry(authorizedExecution, reason);
  };
  if (
    !investigatorReplanSource(
      state.holdReason ?? "",
      state.stage === "implement",
    )
  )
    return fail("replacement-requires-human");
  if (scopeLimitReached()) return fail("replan-limit");
  if (pending.attempts >= REPLAN_ATTEMPT_LIMIT)
    return fail("replan-retry-limit");
  if (!planner || !diagnosis) return fail("replacement-requires-human");
  if ((pending.retryAt !== null && now() < pending.retryAt) || !canStart())
    return false;
  let release: (() => void) | undefined;
  try {
    release = await trySlot();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return fail("config-invalid");
  }
  if (!release) return false;
  try {
    let scopeRequest:
      Awaited<ReturnType<typeof screenedScopeRequest>> | undefined;
    if (fromScope) {
      const scopeExecutionId = pending.scope?.executionId;
      const evidence =
        typeof scopeExecutionId === "string" &&
        store.workflowRead((db) =>
          scopeRequestForExecution(db, state.taskId, scopeExecutionId),
        );
      if (!evidence || !options.readScopeNote) return fail("scan-incomplete");
      const read = options.readScopeNote;
      try {
        scopeRequest = await screenedScopeRequest(
          evidence,
          (digest, limit) =>
            read(state.taskId, state.journalAttempt, digest, limit),
          scan,
        );
      } catch (error) {
        return fail(credentialHoldReason(error));
      }
    }
    if (!store.prepareGoalHandoffs(state.goalId, conductorExecution))
      return fail("goal-note-handoff-withheld");
    const goal = store.getGoal(state.goalId);
    const note = store.getGoalNote(state.goalId);
    if (!goal || !note) return fail("missing-goal-note");
    async function freshMain(finishingWork?: true) {
      try {
        return await currentMain({
          fresh: true,
          ...(finishingWork && { finishingWork }),
        });
      } catch (error) {
        if (mustPropagate(error)) throw error;
      }
    }
    const main = await freshMain();
    if (!canStart()) return false;
    if (scopeLimitReached()) return fail("replan-limit");
    const executionId = randomUUID();
    // The execution ID also binds the replacement answer to this one-shot turn.
    const authorized = writeOutcome((db, audit) => {
      const retryAt = replanRetry(db, state)?.at ?? null;
      if (
        !currentV2TaskForWrite(db, audit, state) ||
        goalNoteBoundaryHold(db, state.goalId) ||
        replanAttemptCount(db, state) !== pending.attempts ||
        (retryAt !== null && now() < retryAt) ||
        !canStart()
      )
        return false;
      currentInvestigatorSource(db, state);
      audit.append("task.diagnosis-replan-authorized", "task", state.taskId, {
        revision: state.revision,
        executionId,
      });
      return true;
    });
    if (!authorized) return false;
    authorizedExecution = executionId;
    function waitForMain() {
      if (fromScope) return retryScopeReplan("base-unavailable");
      if (
        !options.hasHostOutage?.() &&
        pending.attempts + 1 < REPLAN_ATTEMPT_LIMIT
      )
        scheduleRetry(executionId);
      return true;
    }
    if (!main) return waitForMain();
    const replacement = {
      taskId: state.taskId,
      revision: state.revision,
      diagnosis,
    };
    store.authorizeConductorEffect(true, conductorExecution);
    const result = await planner.run({
      goalId: state.goalId,
      executionId,
      conductorExecution,
      main,
      note,
      replan: { ...replacement, ...(scopeRequest && { scopeRequest }) },
      request: {
        readNoteVersion: note.version,
        triggerEventId: executionId,
        main,
        goalScope: goal.content.scope,
        goalConcurrency: store.v2GoalConcurrency,
        ...store.workflowRead((db) => plannerActiveTasks(db, goal.id)),
        tasks: store.workflowRead((db) => plannerGoalTasks(db, goal.id)),
        evidence: store
          .workflowRead((db) => goalEvidenceCandidates(db, note))
          .slice(0, 512),
      },
    });
    conductorResult(store);
    if (!canContinue()) return true;
    const handoffs = note.sections["findings-handoff"];
    const parsed = parsePlannerAnswer(result.answer, {
      scan: builtInCredentialMatch,
      criterionIds: [],
      handoffs: {
        available: handoffs
          .filter(({ adoption }) => !adoption)
          .map(({ provenance }) => provenance.sourceRecordId),
        alreadyAdopted: handoffs
          .filter(({ adoption }) => adoption)
          .map(({ provenance }) => provenance.sourceRecordId),
      },
    });
    if (!parsed.ok)
      return parsed.error === "credential-leak"
        ? fail(parsed.error)
        : retryScopeReplan(parsed.error);
    const { answer } = parsed;
    if (
      answer.kind !== "withdraw-and-next" ||
      answer.taskId !== state.taskId ||
      answer.tasks.length !== 1 ||
      answer.readNoteVersion !== note.version ||
      answer.triggerEventId !== executionId ||
      result.invocationId !== executionId
    )
      return fromScope
        ? retryScopeReplan("invalid-answer")
        : fail("replacement-requires-human");
    const profile = goal.content.scope.profiles[0];
    if (!profile) return fail("task-constraints");
    const nextAnswer = { ...answer, kind: "next" as const };
    const task: TaskContent = plannerTask(goal, answer.tasks[0]!, profile);
    try {
      await builtInCredentialScanner(result.answer, ...strictSources(answer));
      await scan?.(result.answer, ...strictSources(answer));
      await screenGoalNoteWrite(scan, plannerRationale(nextAnswer));
    } catch (error) {
      return fail(credentialHoldReason(error));
    }
    await planner.validateTask?.(task, main);
    const current = await freshMain(true);
    if (!canContinue()) return true;
    if (!current) return waitForMain();
    if (current !== main) return retryScopeReplan("stale-planner-answer");
    if (conductorExecution)
      store.assertConductorExecutionCurrent(conductorExecution);
    const reason = store.recordPlannerTask(
      goal.id,
      executionId,
      result.invocationId,
      nextAnswer,
      [task],
      replacement,
    );
    if (!reason || reason === holdCommandRejected) return true;
    if (reason === "stale-planner-answer") return retryScopeReplan(reason);
    return fail(scopeLimitReached() ? "replan-limit" : reason);
  } catch (error) {
    if (mustPropagate(error)) throw error;
    const reason =
      error instanceof GoalPlannerFailure ||
      error instanceof OrchestratorStoreError
        ? error.code
        : error instanceof ContractError
          ? "task-constraints"
          : "planner-actor-failed";
    if (
      reason !== "credential-leak" &&
      reason !== "scan-incomplete" &&
      !canContinue()
    )
      return true;
    if (
      !(error instanceof GoalPlannerFailure && error.requiresOperator) &&
      [
        "stale-planner-answer",
        "planner-actor-failed",
        "actor-failed",
        "timed-out",
        "invalid-answer",
        "invalid-json",
        "task-constraints",
        "directory-path",
      ].includes(reason)
    )
      return retryScopeReplan(reason);
    return fail(reason);
  } finally {
    release();
  }
}
