import {
  conductorResult,
  recordConductorBoundary,
  StaleConductorExecution,
  type ConductorExecution,
} from "./conductor-execution.ts";
import type { Diagnosis } from "./investigator.ts";
import { randomUUID } from "node:crypto";
import {
  builtInCredentialMatch,
  credentialHoldReason,
  type CredentialScanner,
} from "./credential-scan.ts";
import {
  goalEvidenceCandidates,
  plannerGoalTasks,
  pendingPlannerAnswerCorrections,
  holdForIncompletePlannerScan,
  latestPlannerInvocation,
  plannerScanFailures,
  planningState,
  plannerRationale,
  screenGoalNoteWrite,
  planningTrigger,
  readGoalNote,
  verifyGoalCompletion,
} from "./goal-planning-store.ts";
import { RELEASABLE_MAIN } from "./next-task.ts";
import { parsePlannerAnswer, type PlannerAnswer } from "./planner-answer.ts";
import { OrchestratorStoreError, type OrchestratorStore } from "./store.ts";
import { ContractError, type TaskContent } from "./model.ts";
import { HostAuditError } from "../trusted-host.ts";
import { plannerActiveTasks } from "./workflow-store.ts";
import type { ReadCurrentMain } from "./live-base.ts";
import {
  plannerAttemptLimit,
  planningAdmission,
} from "../generated/domain/Workflow.ts";

export type GoalPlannerInput = {
  goalId: string;
  executionId: string;
  conductorExecution?: ConductorExecution;
  main: string;
  replan?: {
    taskId: string;
    revision: number;
    diagnosis: Diagnosis;
    scopeRequest?: { paths: readonly string[]; reason: string };
  };
  note: NonNullable<ReturnType<OrchestratorStore["getGoalNote"]>>;
  request: ReturnType<typeof plannerActiveTasks> & {
    readNoteVersion: number;
    triggerEventId: string;
    main: string;
    goalScope: NonNullable<
      ReturnType<OrchestratorStore["getGoal"]>
    >["content"]["scope"];
    goalConcurrency: number;
    tasks: ReturnType<typeof plannerGoalTasks>;
    evidence: ReturnType<typeof goalEvidenceCandidates>;
    previousFailure?: string;
    plannerAnswerCorrections?: ReturnType<
      typeof pendingPlannerAnswerCorrections
    >;
  };
};

export interface GoalPlanner {
  run(
    input: GoalPlannerInput,
  ): Promise<{ answer: string; invocationId: string }>;
  validateTask?(task: TaskContent, main: string): Promise<void>;
  contains(commit: string, main: string): Promise<boolean>;
}

// A turn's launch, rejection and settlement survive a process restart.
export async function planGoal(
  store: OrchestratorStore,
  currentMain: ReadCurrentMain,
  planner: GoalPlanner,
  turn: NonNullable<ReturnType<OrchestratorStore["nextGoalPlanningCandidate"]>>,
  canContinue: () => boolean,
  scan?: CredentialScanner,
  invalidBudget?: true,
  canStart = canContinue,
  conductorExecution?: ConductorExecution,
) {
  if (store.v2Runtime && !conductorExecution)
    throw new StaleConductorExecution("execution-context-missing");
  const { goal, event } = turn;
  if (store.v2GoalDiscardRequested(goal.id)) return true;
  const goalConcurrency = store.v2GoalConcurrency;
  const details = { triggerEventId: event };
  type RejectionDetails = { field?: string; rule?: string };
  const reject = (
    executionId: string | null,
    reason: string,
    last: boolean,
    { field, rule }: RejectionDetails = {},
  ) => {
    recordConductorBoundary(store, reason, conductorExecution);
    return store.workflowWrite((db, audit) => {
      conductorResult(store, "failed");
      const discarded = store.v2GoalDiscardRequested(goal.id);
      audit.append("goal.planner-rejected", "goal", goal.id, {
        ...details,
        executionId,
        reason: discarded ? "goal-discarding" : reason,
        ...(field !== undefined && { field }),
        ...(rule !== undefined && { rule }),
      });
      if (discarded) return true;
      if (reason === "scan-incomplete")
        return holdForIncompletePlannerScan(db, audit, goal.id, event);
      const boundary = reason === "credential-leak";
      if (
        boundary ||
        (last &&
          planningTrigger(db, goal.id) === event &&
          (executionId === null ||
            latestPlannerInvocation(db, goal.id, event) === executionId))
      ) {
        audit.append("goal.planner-settled", "goal", goal.id, {
          ...details,
          executionId,
          reason,
        });
        audit.append("goal.v2-held", "goal", goal.id, { ...details, reason });
      }
      return true;
    }, conductorExecution);
  };

  if (invalidBudget) return reject(null, "config-invalid", true);
  if (
    planningAdmission(
      Boolean(turn.settled),
      Boolean(turn.blocked),
      turn.attempts,
      turn.scanFailures,
      false,
    ) === "AttemptLimit"
  ) {
    reject(null, turn.reason ?? "planner-interrupted", true);
    return true;
  }
  if (!store.prepareGoalHandoffs(goal.id, conductorExecution)) {
    reject(null, "goal-note-handoff-withheld", true);
    return true;
  }
  const note = store.loadGoalPlanningTurn(turn, conductorExecution)?.note;
  if (!note) return false;
  let main: string;
  try {
    main = await currentMain({ fresh: true });
  } catch {
    return false;
  }
  if (!canStart()) return false;

  const executionId = randomUUID();
  const authorized = store.workflowWrite((db, audit) => {
    if (
      planningTrigger(db, goal.id) !== event ||
      readGoalNote(db, goal.id)?.version !== note.version
    )
      return false;
    const state = planningState(db, goal.id, event);
    if (
      state.attempts !== turn.attempts ||
      state.settled ||
      state.blocked ||
      plannerScanFailures(db, goal.id).length !== turn.scanFailures
    )
      return false;
    audit.append("goal.planner-authorized", "goal", goal.id, {
      ...details,
      executionId,
      main,
      noteVersion: note.version,
      noteDigest: note.digest,
      attempt: state.attempts + 1,
    });
    return true;
  }, conductorExecution);
  if (!authorized) return true;

  const candidates = store.workflowRead((db) =>
    goalEvidenceCandidates(db, note),
  );
  const tasks = store.workflowRead((db) => plannerGoalTasks(db, goal.id));
  const corrections = store.workflowRead((db) =>
    pendingPlannerAnswerCorrections(db, goal.id),
  );
  const handoffs = note.sections["findings-handoff"];
  const criteria = note.sections["purpose-acceptance"][0]!.acceptance;
  const fail = (reason: string, mismatch?: RejectionDetails) =>
    reject(
      executionId,
      reason,
      turn.attempts + 1 === plannerAttemptLimit(),
      mismatch,
    );
  let result: Awaited<ReturnType<GoalPlanner["run"]>>;
  try {
    if (store.v2Runtime || conductorExecution)
      store.authorizeConductorEffect(true, conductorExecution);
    result = await planner.run({
      goalId: goal.id,
      executionId,
      ...(conductorExecution && { conductorExecution }),
      main,
      note,
      request: {
        readNoteVersion: note.version,
        ...details,
        main,
        goalScope: goal.content.scope,
        goalConcurrency,
        ...store.workflowRead((db) => plannerActiveTasks(db, goal.id)),
        tasks,
        ...(corrections.length > 0 && {
          plannerAnswerCorrections: corrections,
        }),
        evidence: candidates.slice(0, 512),
        ...(turn.attempts > 0 && {
          previousFailure: turn.reason ?? "planner-interrupted",
        }),
      },
    });
  } catch (error) {
    if (error instanceof GoalPlannerFailure) {
      if (!error.requiresOperator) return fail(error.code);
      reject(executionId, error.code, true);
      return true;
    }
    if (
      error instanceof StaleConductorExecution ||
      error instanceof HostAuditError ||
      (error instanceof OrchestratorStoreError &&
        ["write-failed", "closed", "read-failed"].includes(error.code))
    )
      throw error;
    return fail("planner-actor-failed");
  }
  conductorResult(store);
  const parsed = parsePlannerAnswer(result.answer, {
    scan: builtInCredentialMatch,
    criterionIds: criteria.map(({ id }) => id),
    handoffs: {
      available: handoffs
        .filter(({ adoption }) => !adoption)
        .map(({ provenance }) => provenance.sourceRecordId),
      alreadyAdopted: handoffs
        .filter(({ adoption }) => adoption)
        .map(({ provenance }) => provenance.sourceRecordId),
    },
  });
  if (!parsed.ok && parsed.error === "credential-leak")
    return fail(parsed.error);
  if (store.v2GoalDiscardRequested(goal.id)) return fail("goal-discarding");
  if (!canContinue()) return false;
  if (
    store.workflowRead((db) => planningTrigger(db, goal.id)) !== event ||
    store.getGoalNote(goal.id)?.version !== note.version
  )
    return fail("stale-planner-answer");
  if (!parsed.ok && (!parsed.fallback || turn.attempts === 0))
    return fail(parsed.error, parsed);
  const answer = parsed.ok ? parsed.answer : parsed.fallback;
  if (
    !answer ||
    answer.readNoteVersion !== note.version ||
    answer.triggerEventId !== event
  )
    return fail("stale-planner-answer");

  if (answer.kind === "complete") {
    if (corrections.length > 0) return fail("planner-correction-needs-task");
    if (
      !(await verifyGoalCompletion(answer, candidates, main, planner.contains))
    )
      return fail("completion-evidence-invalid");
    let current: string;
    try {
      current = await currentMain({ fresh: true, finishingWork: true });
    } catch {
      return fail("completion-main-unavailable");
    }
    if (!canContinue()) return false;
    if (current !== main) return fail("completion-main-changed");
    if (conductorExecution)
      store.assertConductorExecutionCurrent(conductorExecution);
    return (
      store.completeV2Goal(goal.id, {
        main,
        ...details,
        noteVersion: note.version,
        executionId,
        invocationId: result.invocationId,
        evidence: answer.evidence,
      }) || fail("stale-planner-answer")
    );
  }

  if (answer.kind !== "propose-decision" && answer.kind !== "next")
    return fail("unsupported-planner-decision");
  if (answer.kind === "next") {
    if (goalConcurrency === 1 || answer.tasks.length === 0) {
      if (answer.tasks.length !== 1) return fail("expected-one-next-task");
    } else if (answer.tasks.length > goalConcurrency) {
      return fail("too-many-next-tasks");
    }
  }
  try {
    await screenGoalNoteWrite(
      scan,
      answer.kind === "next"
        ? plannerRationale(answer)
        : answer.ask
          ? [answer.text, answer.ask]
          : answer.text,
    );
  } catch (error) {
    return fail(credentialHoldReason(error));
  }
  if (!canContinue()) return false;
  if (answer.kind === "propose-decision") {
    if (conductorExecution)
      store.assertConductorExecutionCurrent(conductorExecution);
    const reason = store.recordPlannerDecisionRequest(
      goal.id,
      executionId,
      result.invocationId,
      answer,
      parsed.ok ? undefined : parsed,
    );
    return reason ? fail(reason) : true;
  }
  const profile = goal.content.scope.profiles[0];
  if (!profile) return fail("task-constraints");
  try {
    const planned = answer.tasks.map((next) =>
      plannerTask(goal, next, profile),
    );
    for (const task of planned) await planner.validateTask?.(task, main);
    if (!canContinue()) return false;
    if (conductorExecution)
      store.assertConductorExecutionCurrent(conductorExecution);
    const reason = store.recordPlannerTask(
      goal.id,
      executionId,
      result.invocationId,
      answer,
      planned,
    );
    return reason ? fail(reason) : true;
  } catch (error) {
    if (error instanceof GoalPlannerFailure) return fail(error.code);
    if (error instanceof ContractError) return fail("task-constraints");
    if (
      error instanceof OrchestratorStoreError &&
      !["write-failed", "read-failed", "closed"].includes(error.code)
    )
      return fail(error.code);
    throw error;
  }
}

export class GoalPlannerFailure extends Error {
  readonly code: string;

  readonly requiresOperator: boolean;

  constructor(code: string, requiresOperator = false) {
    super(code);
    this.code = code;
    this.requiresOperator = requiresOperator;
  }
}

export function plannerTask(
  goal: NonNullable<ReturnType<OrchestratorStore["getGoal"]>>,
  next: Extract<PlannerAnswer, { kind: "next" }>["tasks"][number],
  profile: TaskContent["profile"],
): TaskContent {
  return {
    goalId: goal.id,
    actor: "Executor",
    profile,
    dependsOn: [],
    title: next.title,
    description:
      next.pacing.kind === "start-with-caution"
        ? next.description + "\n\nPlanner caution (pacing): " + next.pacing.note
        : next.description,
    acceptance: next.acceptance.includes(RELEASABLE_MAIN)
      ? next.acceptance
      : [...next.acceptance, RELEASABLE_MAIN],
    paths: next.predictedPaths,
    budgets: goal.content.scope.budgets,
  };
}
