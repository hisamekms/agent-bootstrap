import {
  advisoryRetryEvidence,
  runningAdvisoryAttempts,
  nextAdvisoryCheck,
  previousAdvisoryResult,
  pendingAdvisoryCheckNames,
  settleAdvisoryCheck,
  type AdvisoryCheck,
} from "./v2-advisory-checks.ts";
import {
  compareConductorReady,
  conductorResult,
  recordConductorBoundary,
  StaleConductorExecution,
  type ConductorExecution,
  type ConductorReadyOrder,
  type ConductorTarget,
  type ConductorCompletion,
  type ConductorVmPhase,
  type ConductorVmSlotEvidence,
  type ConductorVmWaitEnd,
  type ConductorVmWaitReason,
  type DispatchConductorWork,
} from "./conductor-execution.ts";
import {
  tickDecisionAskBack,
  type RunDecisionAskBack,
} from "./decision-ask-back.ts";
import {
  planV2HostChecks,
  recordV2HostSkips,
  runV2HostChecks,
  screenHostCheckEvidence,
} from "./v2-host-checks.ts";
import {
  saveV2HostCheckRequest,
  type V2HostCheckRequest,
} from "./v2-host-check-store.ts";
import {
  arbitratePacing,
  DEFAULT_MAX_PACING_WAIT_MS,
  MAX_PACING_WAIT_MS,
} from "./pacing.ts";
import {
  tickInvestigator,
  type InvestigatorOptions,
} from "./investigator-runtime.ts";
import { DIAGNOSIS_REPLAN_LIMIT } from "./investigator.ts";
import {
  consecutiveDiagnosisReplans,
  plannerCreatedTask,
  repeatsReplacedScopeRequest,
  scopeRequestForExecution,
  v2PriorReviewConcern,
} from "./investigator-store.ts";
import {
  canRecoverScopeExecution,
  requestsExcludedScope,
  scopeReply,
  screenedScopeRequest,
  type ScopeRequestEvidence,
} from "./scope-request.ts";
import {
  readHostNetworkRecovery,
  readStalls,
  endHostNetworkOutageFromProbe,
  taskStageStalled,
  type HostNetworkProbeEvidence,
} from "./stall-detection.ts";
import {
  finishHostOutageProbe,
  hostOutageProbeReady,
  latestHostOutageProbe,
  networkRecoveredByProbe,
  outageProbeQuestionPending,
  type HostOutageProbe,
} from "./host-outage-probe.ts";
import { randomUUID } from "node:crypto";
import { ExecutorVmStartCancelled, type VmJobSnapshot } from "./vm-job.ts";
import { EnvironmentError } from "../environments/adapter.ts";
import type { ExecutorVmAdmission } from "./task-environment.ts";
import {
  answerExecutorQuestion,
  plannerQuestionAsksHuman,
  escalateQuestion,
  executorQuestion,
  executorQuestionRejection,
  validPlannerQuestionCitations,
} from "./executor-question.ts";
import type { GoalNote } from "./goal-note.ts";
import type { ProfileName } from "../sandbox-profiles.ts";
import { goalNoteBoundaryHold, readGoalNote } from "./goal-planning-store.ts";
import { GoalPlannerFailure } from "./goal-planning.ts";
import {
  parsePlannerQuestionAnswer,
  type ExecutorQuestion,
} from "./question-schema.ts";
import { strictSources } from "./proposal-screening.ts";
import { reviewConcernSources } from "./reviewer-answer.ts";
import { ClaudeRunError } from "./claude-errors.ts";
import { planGoal } from "./goal-planning.ts";
import { nextRetry } from "../transient-failure.ts";
import {
  assessRecoveryBudget,
  BASE_RETRY_MS,
  CHECK_INFRASTRUCTURE_RETRIES,
  classifyStop,
  DEFAULT_RECOVERY_DEADLINE_MS,
  DEFAULT_MAX_STOP_DEADLINE_MS,
  DEFAULT_TASK_RECOVERY_BUDGET,
  EMPTY_RECOVERY_SNAPSHOT,
  evaluateResume,
  safeTime,
  type RecoveryAttempt,
  type StopInput,
  type TaskRecoveryBudget,
} from "./stop-reasons.ts";
import { executorWorkSessionId } from "../work-session.ts";
import { gradingInputChanges, gradingInputPatch } from "./check-inputs.ts";
import {
  checkApprovalComparison,
  checkApprovalComparisonAudit,
  type CheckApprovalComparison,
} from "./check-approval-comparison.ts";
import {
  BaseCheckConfigurationError,
  CandidateCheckDeclarationError,
  checkApprovalInputPatterns,
  detectCheckApproval,
  matchesCheckApprovalBinding,
  pinnedCheckConfiguration,
  type CheckApprovalBinding,
  type CheckConfiguration,
} from "./check-approval.ts";
import { CHECK_DEFINITION_FILE } from "./checks.ts";
import {
  CheckRunner,
  CheckSkipEvidenceError,
  CheckSlots,
  CheckStartCancelled,
  type CheckRunStart,
} from "./check-runner.ts";
import {
  builtInCredentialScanner,
  credentialHoldReason,
} from "./credential-scan.ts";
import { contentDigest } from "./model.ts";
import { HostAuditError } from "../trusted-host.ts";
import type { ChangedPath } from "./host-checks.ts";
import { ConfigError } from "../config/messages.ts";
import { escapeTerminalControls } from "./display-text.ts";
import {
  auditRejectedTaskHold,
  holdCommandRejected,
  recordRejectedTaskHold,
} from "./task-hold-rejection.ts";
import { VerificationConfigError } from "./verification.ts";
import { GitIntegrationError, runLocalGit } from "../git-integration.ts";
import { InstructionLayerError } from "../instruction-layers.ts";
import {
  configurationInvalidHold,
  conductorErrorHold,
  environmentResolutionHold,
  hostOutageHold,
  journalAttemptLimitHold,
  questionAnswerCredentialHold,
  stageRetryLimitHold,
  stalledTaskHold,
  taskBudgetHold,
  taskRoundLimit,
} from "../generated/domain/Workflow.ts";
import {
  EXECUTOR_PATHS_NOTE_LIMIT_BYTES,
  VERIFICATION_NOTE_LIMIT_BYTES,
  IntegrationJournalWriteError,
  matchesAuthorizedPrDigests,
  type IntegrationEvent,
} from "../integration-journal.ts";
import {
  environmentLockMismatchNote,
  environmentOutputCollisionNote,
  WorkerCheckpointSaved,
  type PinnedCandidate,
} from "../reviewed-integration.ts";
import {
  buildFeedbackBundle,
  feedbackDataStrings,
  type FeedbackBundleInput,
  type FailedCheckSummary,
} from "./feedback-bundle.ts";
import type { ResolvedChecks } from "./checks.ts";
import {
  decide,
  decideStoredTaskFlowChange,
  decideTaskFlowChange,
  taskFlowFromAnyState,
  type ConductorEvent,
} from "./conductor.ts";
import type { NextTaskSource } from "./next-task.ts";
import { readPathViolations } from "./path-violations.ts";
import {
  OrchestratorStoreError,
  type Connection,
  type OrchestratorStore,
} from "./store.ts";
import {
  assessCandidateScope,
  runTaskActor,
  taskBranch,
  type ActorResult,
  type V2TaskExecutor,
} from "./tasks.ts";
import {
  beginCheckRun,
  currentV2TaskForWrite,
  isStartableV2Task,
  finishV2RecoveryWait,
  recordV2RecoveryAttempt,
  recordV2RecoveryDuration,
  v2RecoverySnapshot,
  v2InvalidRecoveryWait,
  v2RecoveryWaitMatches,
  v2CollisionRebuildPending,
  v2RebaseSourceStage,
  type RecoveryWait,
  type V2TaskChange,
  boundV2CheckApprovalRequest,
  maxCheckEvidenceBytes,
  finishCheckRun,
  recordFootprint,
  recordPacing,
  v2PacingInput,
  restartV2CheckChange,
  transitionV2Task,
  v2PlannedVerificationDigest,
  v2ApprovedChecks,
  v2CheckGateEvidence,
  saveV2CheckEvidence,
  v2CheckFeedback,
  v2AdvisoryChecks,
  v2ExecutorCheckpoint,
  v2ImplementationRoundStart,
  MAX_EXECUTOR_CHECKPOINTS_PER_ROUND,
  MAX_V2_JOURNAL_ATTEMPT,
  v2LegacyVerificationReviewRules,
  v2PlannerOverturnBoundaryHeld,
  validateStoredV2TaskStage,
  v2Task,
  v2SlotReleased,
  v2GoalSlotReadyEvent,
  v2PacingTargetRelease,
  type TaskStageFields,
  type V2Task,
  type WorkflowAudit,
} from "./workflow-store.ts";
import {
  automaticRetryAttempt,
  type AutomaticRecoveryWait,
} from "../generated/domain/Workflow.ts";

function automaticRecoveryWait(
  wait: RecoveryWait,
  recoveredOutageEventIds: readonly string[] = [],
): AutomaticRecoveryWait {
  const { condition, code, deadlineMs } = wait.stop;
  return {
    code,
    startedAtMs: wait.startedAtMs,
    deadlineMs,
    condition:
      condition.kind === "time"
        ? {
            kind: "Timed",
            retryAtMs: condition.retryAtMs,
            hostResponseId: condition.hostResponseId,
          }
        : {
            kind: "Outage",
            outageEventId: condition.outageEventId,
            recovered: recoveredOutageEventIds.includes(
              condition.outageEventId,
            ),
          },
  };
}

type PacingInput = NonNullable<ReturnType<typeof v2PacingInput>>;
type PacingDecision = Extract<
  ReturnType<typeof arbitratePacing>,
  { action: "wait" | "start" }
>;
type PacingStartReason = Extract<
  PacingDecision,
  { action: "start" }
>["startReason"];
type PacingResolution = PacingInput & {
  decision: PacingDecision;
};

const NO_VERIFICATION = contentDigest(null);

class CheckRecoveryExhausted extends Error {}

class ConductorHoldRejected extends OrchestratorStoreError {
  constructor() {
    super("invalid-params");
  }
}

function requireTaskHold(
  state: V2Task,
  decideHold: Parameters<typeof decideTaskFlowChange>[1],
) {
  const change = decideTaskFlowChange(state, decideHold);
  if (!change?.holdReason) throw new ConductorHoldRejected();
  return { ...change, holdReason: change.holdReason };
}

type StageFailure = {
  id: string;
  code: string;
  stoppedByConductor?: true;
  scopeRequest?: ScopeRequestEvidence;
  usageLimited?: boolean;
  evidence?: Pick<
    NonNullable<ActorResult["networkTransient"]>["evidence"],
    "servfail" | "connectFailed" | "idleTimeouts"
  >;
};

const CHECK_CONFIG_PROBLEM_LIMIT = 1024;

/** Bounded, escaped key and hint so the operator can see what to fix. */
function checkConfigProblem(error: BaseCheckConfigurationError) {
  const cause = error.cause;
  const [key, hint] =
    cause instanceof VerificationConfigError
      ? [cause.key, cause.hint]
      : cause instanceof ConfigError
        ? [null, cause.message]
        : [null, null];
  const bound = (text: string | null) => {
    if (text === null) return null;
    const escaped = escapeTerminalControls(text);
    const bytes = Buffer.from(escaped);
    if (bytes.length <= CHECK_CONFIG_PROBLEM_LIMIT) return escaped;
    // Cut on a code point boundary so the audit stays valid UTF-8.
    return [...escaped]
      .reduce(
        (kept, character) =>
          Buffer.byteLength(kept + character) <= CHECK_CONFIG_PROBLEM_LIMIT - 3
            ? kept + character
            : kept,
        "",
      )
      .concat("...");
  };
  return { key: bound(key), hint: bound(hint) };
}

type Task = NonNullable<ReturnType<OrchestratorStore["getTask"]>>;
type OpenedAttempt = Awaited<ReturnType<V2TaskExecutor["openV2"]>>;
type Attempt = Pick<OpenedAttempt, "flow" | "patchId"> & {
  journal: Pick<OpenedAttempt["journal"], "read"> &
    Partial<Pick<OpenedAttempt["journal"], "readNote">>;
  verificationDigest?: string;
  executorMayProvision?: boolean;
};
type ConductorTasks = Pick<
  V2TaskExecutor,
  | "initializeV2"
  | "importV2Base"
  | "readV2VerificationDigest"
  | "readV2RecoverySettings"
  | "readV2Journal"
  | "readV2Note"
> & {
  openV2(...args: Parameters<V2TaskExecutor["openV2"]>): Promise<Attempt>;
};
type VerificationResult = Extract<
  IntegrationEvent,
  { kind: "verification.finished" }
>;
type CheckStatus = Parameters<typeof finishCheckRun>[2]["status"];
type TransitionFields = Partial<
  Omit<TaskStageFields, "stage" | "roundTrips" | "holdReason">
>;

/** The host supplies only audited observations. Polling happens before slot acquisition. */
export interface HostRecoveryObservations {
  outage?: { id: string; observedAtMs: number };
  recoveredOutageEventIds?: readonly string[];
  usageLimit?(
    executionId: string,
  ): { id: string; retryAtMs: number } | undefined;
}

export type ReadExecutorVmConfiguration = (profile: ProfileName) => {
  readonly provisioner: string;
  readonly worker: string;
};

type ExecutorVmSlotRequest = { readonly profile: ProfileName | undefined };

interface ConductorOptions extends InvestigatorOptions {
  sessionId?: string;
  tasks: ConductorTasks;
  /** An absent profile requests exclusive admission for Check or provisioning. */
  tryVmJobSlot: (
    profile?: ProfileName,
    failOnConfigError?: true,
  ) => (() => void) | undefined;
  /** Probe the idle pool without placing an exclusive request in its queue. */
  tryAdvisoryVmSlot?: () => (() => void) | undefined;
  /** Poll scheduled VM jobs separately from resuming a parked Executor. */
  pollVmJobs?: (run: () => Promise<boolean>) => Promise<boolean>;
  splitExecutorVmJobs?: () => boolean;
  deferExecutorVmForExclusiveTurn?: () => boolean;
  tryExecutorVmSlot?: (
    request: ExecutorVmSlotRequest,
  ) => (() => void) | undefined;
  cancelExecutorVmWait?: (request: ExecutorVmSlotRequest) => void;
  /** Release the execution's VM wait, including an already cancelled wait. */
  cancelVmWait?: (executionId: string) => void;
  hasExclusiveVmWait?: (executionId: string) => boolean;
  vmSlots?: () => number;
  projectConcurrency?: () => number | undefined;
  executorVmConfiguration?: ReadExecutorVmConfiguration;
  canContinue?: () => boolean;
  canStartWork?: () => boolean;
  nextTask?: NextTaskSource;
  askPlanner?: (input: {
    executionId: string;
    taskId: string;
    main: string;
    note: GoalNote;
    question: ExecutorQuestion;
  }) => Promise<{ answer: unknown; repositoryCitations?: readonly string[] }>;
  askDecisionAuthor?: RunDecisionAskBack;
  readChecks?:
    | (() => Pick<ResolvedChecks, "digest" | "protectedPaths"> | null)
    | undefined;
  checkConfiguration?: CheckConfiguration;
  clock?: () => number;
  recoveryBudget?: TaskRecoveryBudget;
  recoveryDeadlineMs?: number;
  pacingMaxWaitMs?: number | undefined;
  observeHostRecovery?: () => HostRecoveryObservations;
  onTaskError?: (taskId: string, code: string) => void;
  onCompletion?: (completion: ConductorCompletion, changed: boolean) => void;
  onExecutionError?: (error: unknown) => void;
  onWake?: () => void;
}

function workTail(events: readonly IntegrationEvent[]) {
  return events.findLast(({ kind }) => kind !== "scope.granted");
}

function uncertain(event: IntegrationEvent) {
  return (
    event.kind.endsWith(".authorized") ||
    event.kind === "requested" ||
    event.kind === "revision.requested" ||
    event.kind === "review.noted" ||
    event.kind === "review.answer" ||
    event.kind === "environment.resolve-authorized" ||
    event.kind === "environment.outputs-excluded" ||
    event.kind === "environment.updated" ||
    event.kind === "environment.executor-base"
  );
}

function actorFailed(code: string): ConductorEvent {
  return {
    type: "actor-failed",
    code:
      code !== "undefined" && /^[a-z0-9-]{1,64}$/.test(code)
        ? code
        : "actor-failed",
  };
}

export function conductorErrorCode(error: unknown) {
  if (error instanceof HostAuditError) return "host-audit-unavailable";
  if (error instanceof ConfigError)
    return escapeTerminalControls(error.message);
  const code =
    error instanceof Error && ("code" in error ? error.code : error.message);
  return typeof code === "string" && /^[a-z0-9-]{1,64}$/.test(code)
    ? code
    : "unexpected-error";
}

function taskHostFailure(error: unknown, fallback: string) {
  return error instanceof GitIntegrationError ||
    error instanceof InstructionLayerError
    ? error.code
    : fallback;
}

function rejectedCode(paths: readonly { reason?: string }[]) {
  return paths.some(({ reason }) => reason === "credential")
    ? "credential-leak"
    : "path-violation";
}

function verificationEvent(result: VerificationResult): ConductorEvent {
  if (result.failure?.startsWith("env-")) return actorFailed(result.failure);
  if (result.failure === "timed-out") return { type: "check-failed" };
  if (result.failure === "infrastructure" || result.review === "concern")
    return { type: "check-infra" };
  return { type: result.review === "pass" ? "check-passed" : "check-failed" };
}

function checkSummary(event: VerificationResult) {
  const { failure, review, tests, steps, failedStep, notes } = event;
  const details = {
    review,
    ...(failure && { failure }),
    ...(tests && { tests }),
    ...(failedStep && { failedStep }),
    ...(notes && { notes }),
  };
  if (!steps) return details;
  const summary = { ...details, steps };
  return Buffer.byteLength(JSON.stringify(summary)) <= 4096
    ? summary
    : { ...details, stepsOmitted: steps.length };
}

function pinFields(pin: PinnedCandidate) {
  return { candidateCommit: pin.candidate, candidateDigest: pin.digest };
}

function assertPin(state: V2Task, pin: PinnedCandidate) {
  if (
    state.baseMainCommit !== pin.base ||
    state.candidateCommit !== pin.candidate ||
    state.candidateDigest !== pin.digest
  )
    throw new Error("candidate-mismatch");
}

function releaseAfterVmAdmissionFailure(release: () => void) {
  try {
    release();
  } catch {
    // Keep the admission error visible if rolling back the lease also fails.
  }
}

// A slot wait suspends only this execution. The compatibility caller waits
// for a result or for the execution to park again.
type ExecutorVmWaitEnd = boolean | "workplace-drain-active";

type VmSlotWait = {
  id: string;
  startedAt: number;
  phase: ConductorVmPhase;
  reason: ConductorVmWaitReason;
  snapshot: VmJobSnapshot;
  recordedReasons: Set<ConductorVmWaitReason>;
};

class ConductorTurn {
  #step = Promise.withResolvers<boolean>();
  completion!: Promise<boolean>;
  ordinaryWait = false;
  interrupted = false;
  holdRejected = false;
  requestedVm = false;
  vmBlocked = false;
  overtakes = 0;
  vmWait: VmSlotWait | undefined;
  executorVmOutage?: HostRecoveryObservations["outage"];
  hostProbeNeedsVm = false;
  readonly hostProbes = new Map<string, ConductorExecution>();

  readonly execution: ConductorExecution;
  readonly order: ConductorReadyOrder;
  readonly #hostOnly: boolean;

  constructor(
    execution: ConductorExecution,
    order: ConductorReadyOrder,
    hostOnly: boolean,
  ) {
    this.execution = execution;
    this.order = order;
    this.#hostOnly = hostOnly;
  }
  #poll: ((cancel: ExecutorVmWaitEnd) => boolean) | undefined;

  stopHostProbeAtVm() {
    if (!this.#hostOnly) return false;
    this.hostProbeNeedsVm = true;
    return true;
  }

  start(run: () => Promise<boolean>) {
    this.completion = Promise.resolve().then(run);
    void this.completion.then(
      (changed) => this.#step.resolve(changed),
      (error) => this.#step.reject(error),
    );
    return this.#step.promise;
  }

  get waiting() {
    return this.#poll !== undefined;
  }

  park(poll: (cancel: ExecutorVmWaitEnd) => boolean) {
    this.#poll = poll;
    this.execution.status = "waiting-for-slot";
    this.#step.resolve(false);
  }

  async resume(wait: boolean, cancel: ExecutorVmWaitEnd = false) {
    if (!this.#poll) return false;
    const step = Promise.withResolvers<boolean>();
    this.execution.status = "preparing";
    if (!this.#poll(cancel)) {
      this.execution.status = "waiting-for-slot";
      return false;
    }
    this.#step = step;
    this.#poll = undefined;
    this.hostProbes.clear();
    if (wait) await step.promise;
    else void step.promise.catch(() => {});
    return !this.holdRejected;
  }
}

export class Conductor {
  #pending: Promise<boolean> | undefined;

  readonly #options: ConductorOptions;
  readonly #checkSlots = new CheckSlots(8);
  readonly #recoveryBudget: TaskRecoveryBudget;
  readonly #recoveryDeadlineMs: number;
  readonly #pacingMaxWaitMs: number;
  readonly #recoveryConfigError: ConfigError | undefined;
  #reportedRecoveryConfigError = false;
  readonly #turns = new Map<string, ConductorTurn>();
  readonly #executionErrors: unknown[] = [];
  #admissionOpen = true;
  #stopping = false;
  #stopped: Promise<void> | undefined;
  readonly #activeRecovery = new Map<
    string,
    { state: V2Task; startedAt: number }
  >();

  #now() {
    return (this.#options.clock ?? Date.now)();
  }

  constructor(options: ConductorOptions) {
    this.#options = options;
    const { store, tasks, nextTask, checkConfiguration } = options;
    let settings;
    try {
      settings = tasks.readV2RecoverySettings?.();
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      this.#recoveryConfigError = error;
    }
    this.#recoveryBudget = options.recoveryBudget ?? {
      maxAttempts:
        settings?.maxAttempts ?? DEFAULT_TASK_RECOVERY_BUDGET.maxAttempts,
      maxElapsedMs:
        settings?.maxElapsedMs ?? DEFAULT_TASK_RECOVERY_BUDGET.maxElapsedMs,
    };
    assessRecoveryBudget(this.#recoveryBudget, EMPTY_RECOVERY_SNAPSHOT);
    const deadlineMs =
      options.recoveryDeadlineMs ??
      settings?.deadlineMs ??
      DEFAULT_RECOVERY_DEADLINE_MS;
    if (
      !Number.isSafeInteger(deadlineMs) ||
      deadlineMs < 0 ||
      deadlineMs > DEFAULT_MAX_STOP_DEADLINE_MS
    )
      throw new RangeError("Invalid recovery deadline");
    this.#recoveryDeadlineMs = deadlineMs;
    const maxWaitMs = options.pacingMaxWaitMs ?? DEFAULT_MAX_PACING_WAIT_MS;
    if (
      !Number.isSafeInteger(maxWaitMs) ||
      maxWaitMs < 0 ||
      maxWaitMs > MAX_PACING_WAIT_MS
    )
      throw new RangeError("Invalid pacing wait limit");
    this.#pacingMaxWaitMs = maxWaitMs;

    if (checkConfiguration) store.configureV2Checks(checkConfiguration);
    if (
      !this.#recoveryConfigError &&
      store.configuredWorkflow === "v2" &&
      !checkConfiguration &&
      !tasks.readV2VerificationDigest()
    )
      throw new ConfigError(
        "verification",
        "Workflow v2 requires a verification suite.",
        "Configure verification before starting the v2 workflow.",
      );
    if (nextTask) store.configureNextTaskSource(nextTask);
    if (options.onTaskError)
      store.setTaskHoldRejectionReporter(options.onTaskError);
  }

  tick(): Promise<boolean> {
    return this.#schedule(false);
  }

  // Synchronous scheduling turns are also useful to local fixtures.
  tickAndWait(): Promise<boolean> {
    return this.#schedule(true);
  }

  #schedule(wait: boolean) {
    this.#pending ??= this.#options.store.withoutConductorExecution(() =>
      Promise.resolve()
        .then(() => this.#tick(wait))
        .finally(() => {
          this.#pending = undefined;
        }),
    );
    return this.#pending;
  }

  get executions() {
    return Array.from(this.#turns.values(), ({ execution }) => ({
      executionId: execution.id,
      work: execution.target.work,
      taskId: execution.target.task?.taskId,
      goalId: execution.target.goalId ?? execution.target.task?.goalId,
      status: execution.status,
    }));
  }

  waitForCompletion(executionId: string) {
    return this.#turns.get(executionId)?.completion ?? Promise.resolve(false);
  }

  get hasPendingAdvisoryChecks() {
    return (
      !!this.#options.checkConfiguration &&
      this.#options.store.workflowRead((db) => !!nextAdvisoryCheck(db))
    );
  }

  #activeAdvisoryCheck() {
    return [...this.#turns.values()].find(
      ({ execution }) => execution.target.work === "advisory-check",
    );
  }

  get hasWaitingVm() {
    return Array.from(this.#turns.values()).some((turn) => turn.waiting);
  }

  #ordinaryVmWait() {
    return Array.from(this.#turns.values()).find(
      (turn) => turn.waiting && turn.ordinaryWait,
    );
  }

  get hasWaitingExecutorVm() {
    return Array.from(this.#turns.values()).some(
      (turn) => turn.waiting && !turn.ordinaryWait,
    );
  }

  #taskBusy(taskId: string) {
    return Array.from(this.#turns.values()).some(
      ({ execution }) =>
        execution.target.work !== "advisory-check" &&
        execution.target.task?.taskId === taskId,
    );
  }

  #vmSlots() {
    return this.#options.vmSlots?.() ?? 1;
  }

  #hasCapacity(slots = this.#vmSlots()) {
    const limit = Math.min(
      slots,
      this.#options.projectConcurrency?.() ?? slots,
    );
    return (
      [...this.#turns.values()].filter(
        (turn) =>
          !turn.waiting && turn.execution.target.work !== "advisory-check",
      ).length < limit
    );
  }

  #readyOrder(target: ConductorTarget) {
    return this.#options.store.conductorReadyOrder(
      target.task?.taskId ?? target.goalId!,
      target.task,
      target.readyEventId ?? target.triggerEventId,
      target.readyAt ??
        (target.task?.holdReason === "base-unavailable"
          ? Date.parse(target.task.updatedAt) + BASE_RETRY_MS
          : undefined),
    );
  }

  #stageReadyOrder(task: V2Task, triggerEventId?: string) {
    const { store } = this.#options;
    const order = this.#readyOrder({
      work: "stage",
      task,
      ...(triggerEventId && { triggerEventId }),
    });
    return store.workflowRead((db) => {
      let ready = order;
      const consider = (at: number, eventOrder: number) => {
        const candidate = { id: task.taskId, at, eventOrder };
        if (compareConductorReady(candidate, ready) > 0) ready = candidate;
      };
      const slot = v2GoalSlotReadyEvent(db, task, store.v2GoalConcurrency);
      if (slot) consider(Date.parse(slot.at), slot.eventOrder);
      if (task.stage !== "plan" || task.baseMainCommit) return ready;

      const pacing = this.#pacing(db, task.taskId);
      if (!pacing || pacing.decision.action !== "start") return ready;
      const { proposal, waitingSinceMs } = pacing.candidate;
      if (
        typeof proposal === "string" ||
        proposal.kind !== "wait" ||
        waitingSinceMs === undefined
      )
        return ready;

      const deadline = waitingSinceMs + this.#pacingMaxWaitMs;
      const release = v2PacingTargetRelease(
        db,
        proposal.goalId,
        proposal.taskId,
      );
      const releasedAt = release ? Date.parse(release.at) : Infinity;
      if (release && releasedAt < deadline) {
        consider(releasedAt, release.eventOrder);
      } else if (deadline <= this.#now()) {
        const wait = db
          .query<{ eventOrder: number }>(
            `SELECT rowid AS eventOrder FROM events
          WHERE kind = 'pacing.resolved' AND subject_kind = 'goal' AND subject_id = ?
            AND json_extract(data, '$.taskId') = ? AND json_extract(data, '$.resolved') = 'wait'
          ORDER BY rowid LIMIT 1`,
          )
          .get(task.goalId, task.taskId);
        consider(deadline, wait?.eventOrder ?? order.eventOrder);
      }
      return ready;
    });
  }

  #goalBusy(goalId: string) {
    return Array.from(this.#turns.values()).some(
      ({ execution }) => execution.target.goalId === goalId,
    );
  }

  #planningBusy() {
    return [...this.#turns.values()].some(
      ({ execution }) =>
        execution.target.work === "plan" || execution.target.work === "replan",
    );
  }

  async #launch(
    target: ConductorTarget,
    wait: boolean,
    run: (turn: ConductorTurn) => Promise<boolean>,
    order?: ConductorReadyOrder,
  ) {
    if (
      !this.#canStart() ||
      !this.#hasCapacity() ||
      ((target.work === "plan" || target.work === "replan") &&
        this.#planningBusy()) ||
      (target.task && this.#taskBusy(target.task.taskId)) ||
      (target.goalId && this.#goalBusy(target.goalId))
    )
      return false;
    const { store } = this.#options;
    // Probe later work for host transitions while the one-slot wait owns
    // the VM order. Keep only the last version that actually needed a VM.
    const blockingTurn =
      this.#vmSlots() === 1 ? this.#ordinaryVmWait() : undefined;
    const probeKey = blockingTurn
      ? JSON.stringify([target.work, target.task?.taskId, target.goalId])
      : "";
    const probed = blockingTurn?.hostProbes.get(probeKey);
    if (
      probed &&
      probed.expected.task?.revision === target.task?.revision &&
      probed.target.triggerEventId === target.triggerEventId &&
      probed.target.attempt === target.attempt &&
      !store.workflowRead((db) => probed.mismatch(db))
    )
      return false;
    const ready = order ?? this.#readyOrder(target);
    const execution = store.reserveConductorExecution(
      randomUUID(),
      target,
      this.#options.sessionId,
    );
    if (!execution) return false;
    const turn = new ConductorTurn(
      execution,
      ready,
      blockingTurn !== undefined,
    );
    this.#turns.set(execution.id, turn);
    const step = turn.start(async () => {
      let changed = false;
      let failure: { error: unknown } | undefined;
      try {
        changed = await store.runConductorExecution(execution, () =>
          this.#canStart() || target.work === "advisory-check"
            ? run(turn)
            : false,
        );
      } catch (error) {
        if (error instanceof StaleConductorExecution) {
          if (error.message === "workplace-drain-active")
            execution.admissionClosed = true;
          execution.outcome =
            error.message === "stage-record" ? "failed" : "interrupted";
        } else {
          execution.outcome = "failed";
          failure = { error };
        }
      }
      let settled: ConductorCompletion | false = false;
      try {
        const endedVmWait = this.#vmWaitEnd(
          turn,
          this.#stopping
            ? "stopped"
            : execution.admissionClosed
              ? "drain"
              : failure || execution.outcome === "failed"
                ? "failed"
                : "cancelled",
        );
        settled = store.settleConductorExecution(
          execution,
          {
            executionId: execution.id,
            ...(execution.admissionClosed && {
              reason: "workplace-drain-active" as const,
            }),
            outcome:
              turn.interrupted || execution.admissionClosed
                ? "interrupted"
                : (execution.outcome ??
                  (changed || execution.status === "running"
                    ? "succeeded"
                    : "interrupted")),
          },
          endedVmWait,
          this.#now(),
        );
      } catch (error) {
        // The first write failure can quarantine the store before settlement.
        if (
          !(failure?.error instanceof OrchestratorStoreError) ||
          failure.error.code !== "write-failed"
        )
          failure = { error };
      } finally {
        this.#turns.delete(execution.id);
        try {
          this.#options.cancelVmWait?.(execution.id);
        } catch (error) {
          failure ??= { error };
        }
      }
      if (!failure && settled) {
        if (
          blockingTurn?.waiting &&
          turn.hostProbeNeedsVm &&
          !execution.admissionClosed &&
          settled.outcome !== "discarded"
        )
          blockingTurn.hostProbes.set(probeKey, execution);
        try {
          const result = settled;
          store.withoutConductorExecution(() =>
            this.#options.onCompletion?.(result, changed || turn.holdRejected),
          );
        } catch (error) {
          failure = { error };
        }
      }
      if (failure) {
        const { error } = failure;
        if (!wait) {
          this.#executionErrors.push(error);
          store.withoutConductorExecution(() =>
            this.#options.onExecutionError?.(error),
          );
        }
        throw error;
      }
      return changed;
    });
    if (wait || blockingTurn) return step;
    void step.catch(() => {});
    return true;
  }

  admissionChanged(open: boolean) {
    this.#admissionOpen = open;
    if (!open) this.#markDraining();
  }

  #markDraining() {
    this.yieldAdvisorySlot();
    for (const { execution } of this.#turns.values()) {
      if (execution.status !== "running") execution.admissionClosed = true;
    }
  }

  stop() {
    this.#stopping = true;
    if (!this.#stopped) {
      const stopped = Promise.withResolvers<void>();
      this.#stopped = stopped.promise;
      this.#options.store.withoutConductorExecution(() => {
        void this.#finishStop().then(stopped.resolve, stopped.reject);
      });
    }
    return this.#stopped;
  }

  async #finishStop() {
    const turns = [...this.#turns.values()];
    for (const turn of turns) {
      turn.interrupted = true;
      turn.execution.abort.abort();
    }
    const results = await Promise.allSettled([
      this.#pending,
      this.#cancelWaitingTurns(true, false),
      ...turns.map((turn) => turn.completion),
    ]);
    const errors = new Set(this.#executionErrors);
    for (const result of results)
      if (result.status === "rejected") errors.add(result.reason);
    if (errors.size)
      throw new AggregateError([...errors], "Conductor stop failed");
  }

  async #cancelWaitingTurns(reason: ExecutorVmWaitEnd, wait = true) {
    const waiting = [...this.#turns.values()].filter(
      (turn) =>
        turn.waiting && (reason === true || turn.execution.admissionClosed),
    );
    const results = await Promise.allSettled(
      waiting.map((turn) => this.#resume(turn, wait, reason)),
    );
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length)
      throw new AggregateError(errors, "Executor VM wait cleanup failed");
  }

  #resume(turn: ConductorTurn, wait: boolean, reason?: ExecutorVmWaitEnd) {
    return this.#options.store.runConductorExecution(turn.execution, () =>
      turn.resume(wait, reason),
    );
  }

  async #tick(wait: boolean) {
    if (this.#executionErrors.length) {
      if (!this.#options.onExecutionError) throw this.#executionErrors[0];
      return false;
    }
    if (this.#recoveryConfigError) {
      if (this.#reportedRecoveryConfigError) return false;
      this.#reportedRecoveryConfigError = true;
      throw this.#recoveryConfigError;
    }
    if (!this.#canContinue()) return false;
    if (!this.#canStart()) this.#markDraining();
    if (this.hasWaitingVm)
      await this.#cancelWaitingTurns("workplace-drain-active");
    if (!this.#canStart()) return false;
    const advisory = this.#activeAdvisoryCheck();
    if (
      advisory &&
      (this.#options.store.hostCheckJob() ||
        this.#options.store.workflowRead((db) =>
          advisory.execution.mismatch(db),
        ))
    )
      this.yieldAdvisorySlot();
    const slots = this.#vmSlots();
    if (slots > 1) {
      for (const turn of this.#turns.values()) {
        if (!turn.waiting) continue;
        try {
          this.#options.store.runConductorExecution(turn.execution, () =>
            this.#options.store.assertConductorExecutionCurrent(turn.execution),
          );
        } catch (error) {
          if (!(error instanceof StaleConductorExecution)) throw error;
          await this.#resume(turn, wait, true);
        }
      }
    }
    const observation = this.#options.observeHostRecovery?.();
    const outage = observation?.outage;
    if (outage) {
      // Release queued Executor reservations before a probe requests a lease.
      for (const turn of this.#turns.values()) {
        if (
          !turn.waiting ||
          turn.ordinaryWait ||
          turn.execution.hostOutageProbe
        )
          continue;
        turn.executorVmOutage = outage;
        turn.vmBlocked = false;
        await this.#resume(turn, true, true);
      }
    }
    // Completions wake the scheduler when there is room to evaluate more work.
    if (!this.#hasCapacity(slots)) return false;
    if (slots > 1) {
      const poll = () => this.#tickScheduledWork(observation, wait, slots);
      return this.#options.pollVmJobs?.(poll) ?? poll();
    }
    for (const turn of this.#turns.values()) {
      if (turn.ordinaryWait) continue;
      if (!(await this.#resume(turn, wait))) continue;
      if (!turn.waiting) return true;
      break;
    }
    // Resuming only an Executor says nothing about the demand for the
    // scheduler's other VM jobs. Leave their exclusive turn intact.
    if (!this.#canStart()) return false;
    const poll = async () => {
      // Ordinary work shares one scheduler waiter. Poll its existing request
      // before selecting another job that could take over that waiter.
      const waiting = this.#ordinaryVmWait();
      if (waiting && (await this.#resume(waiting, wait))) return true;
      return this.#tickScheduledWork(observation, wait, slots);
    };
    return this.#options.pollVmJobs?.(poll) ?? poll();
  }

  async #tickScheduledWork(
    observation: HostRecoveryObservations | undefined,
    waitForWork: boolean,
    slots: number,
  ) {
    const {
      store,
      clock = Date.now,
      tryVmJobSlot,
      goalPlanner,
    } = this.#options;
    store.auditInvalidGoalStatuses();
    store.auditInvalidV2TaskStages();
    type Choice = { order: ConductorReadyOrder } & (
      { task: V2Task } | { run: () => Promise<boolean> }
    );
    const choices: Choice[] = [];
    const dispatch: DispatchConductorWork = async (target, acquire, work) => {
      const profile =
        target.work === "decision-ask-back" && target.task
          ? store.getTask(target.task.taskId)?.content.profile
          : "base";
      const launch = () =>
        this.#launch(target, waitForWork, (turn) =>
          work(
            () => this.#waitForVmSlot(turn, profile, acquire),
            turn.execution,
          ),
        );
      if (slots === 1) return launch();
      choices.push({ order: this.#readyOrder(target), run: launch });
      return false;
    };
    if (
      this.#options.askDecisionAuthor &&
      (await tickDecisionAskBack(
        store,
        this.#options.askDecisionAuthor,
        (target) =>
          tryVmJobSlot(
            target.kind === "goal"
              ? "base"
              : store.getTask(target.id)?.content.profile,
            true,
          ),
        () => this.#canContinue() && !observation?.outage,
        this.#options.scan,
        () => this.#canStart() && !observation?.outage,
        dispatch,
      ))
    )
      return true;
    if (!this.#canStart()) return false;
    const latestProbe = store.workflowRead(latestHostOutageProbe);
    if (latestProbe && !latestProbe.finished && latestProbe.ownerFinished) {
      const changed = store.workflowWrite((db, audit) => {
        const current = latestHostOutageProbe(db);
        if (!current || current.finished || !current.ownerFinished)
          return false;
        finishHostOutageProbe(
          db,
          audit,
          current.probe,
          this.#now(),
          "interrupted",
        );
        return true;
      });
      if (changed) return true;
    }
    const rejectedWaits = new Set<string>();
    for (const state of store.unusableV2RecoveryWaits()) {
      if (this.#taskBusy(state.taskId)) continue;
      const rejected = store.workflowWrite((db, audit) => {
        const current = v2Task(db, state.taskId);
        if (
          !current ||
          current.revision !== state.revision ||
          !v2InvalidRecoveryWait(db, current, true)
        )
          return false;
        auditRejectedTaskHold(db, audit, current, {
          actor: "host",
          route: "automatic-recovery",
        });
        return true;
      });
      if (rejected) rejectedWaits.add(state.taskId);
    }
    const waiting = store.waitingV2Tasks();
    for (const { state, wait } of waiting) {
      if (this.#taskBusy(state.taskId)) continue;
      const now = this.#now();
      // A terminal Task cannot resume or provide a host outage probe.
      const result =
        state.stage === "done" || state.stage === "withdrawn"
          ? "hold-rejected"
          : evaluateResume(
              wait.stop,
              now,
              observation?.recoveredOutageEventIds,
            );
      if (
        result === "wait" ||
        (result === "resume" && (now < wait.startedAtMs || observation?.outage))
      )
        continue;
      const changed = store.workflowWrite((db, audit) => {
        const current = v2Task(db, state.taskId);
        if (current?.revision !== state.revision) return null;
        if (!validateStoredV2TaskStage(db, audit, current))
          return "hold-rejected" as const;
        if (result === "hold-rejected" || result === "human") {
          const change =
            result === "human"
              ? decideTaskFlowChange(state, (flow) =>
                  taskFlowFromAnyState.holdRecoveryDeadline(flow, {
                    fromWait: true,
                  }),
                )
              : null;
          if (!change?.holdReason) {
            this.#recordRejectedHold(db, audit, state.taskId);
            return "hold-rejected" as const;
          }
          finishV2RecoveryWait(db, audit, state.taskId, wait, now, "human");
          return transitionV2Task(db, audit, state.taskId, state.revision, {
            ...change,
            reason: change.holdReason,
          });
        }
        const nowMs = safeTime(now);
        const change =
          nowMs !== undefined && v2RecoveryWaitMatches(db, current, wait)
            ? decideStoredTaskFlowChange(current, (flow) =>
                taskFlowFromAnyState.resumeAutomaticRecovery(flow, {
                  wait: automaticRecoveryWait(
                    wait,
                    observation?.recoveredOutageEventIds,
                  ),
                  nowMs,
                  hostOutageActive: Boolean(observation?.outage),
                }),
              )
            : null;
        if (!change) {
          recordRejectedTaskHold(db, audit, current, {
            actor: "host",
            route: "automatic-recovery",
          });
          return "hold-rejected" as const;
        }
        finishV2RecoveryWait(db, audit, state.taskId, wait, now, result);
        return transitionV2Task(db, audit, state.taskId, state.revision, {
          ...change,
          reason:
            wait.retryFields || wait.resumeRecovery
              ? "recovery-resumed"
              : "host-recovery-resumed",
          journalAttempt: automaticRetryAttempt(
            safeTime(wait.retryFields?.journalAttempt),
            current.journalAttempt,
            false,
          ),
        });
      });
      if (changed === "hold-rejected") {
        rejectedWaits.add(state.taskId);
      } else if (changed) return true;
    }
    const outage = observation?.outage;
    const probe = outage
      ? await this.#probeHostOutage(
          outage,
          latestProbe,
          waiting.filter(({ state }) => !rejectedWaits.has(state.taskId)),
          waitForWork,
        )
      : false;
    if (probe === true) return true;
    const canContinueInvestigator = () =>
      this.#canContinue() &&
      !store.hostCheckJob() &&
      !this.#options.observeHostRecovery?.().outage &&
      !store.workflowRead((db) => readStalls(db).outage);
    if (
      await tickInvestigator(
        {
          ...this.#options,
          hasHostOutage: () =>
            Boolean(this.#options.observeHostRecovery?.().outage),
          readInvestigatorJournal: this.#options.tasks.readV2Journal?.bind(
            this.#options.tasks,
          ),
          readScopeNote: this.#options.tasks.readV2Note?.bind(
            this.#options.tasks,
          ),
          canResumeRepairAttempt: async (state) => {
            if (state.stage === "plan") return true;
            const events = await this.#options.tasks.readV2Journal?.(
              state.taskId,
              state.journalAttempt,
            );
            if (!events) return false;
            const tail = workTail(events);
            return !tail || !uncertain(tail);
          },
        },
        this.#recoveryBudget,
        () => this.#now(),
        () => this.#durationNow(),
        () => tryVmJobSlot("base", true),
        canContinueInvestigator,
        () => this.#canStart() && canContinueInvestigator(),
        dispatch,
        (taskId) => this.#taskBusy(taskId),
      )
    )
      return true;
    let transitioned = rejectedWaits.size > 0 || probe === "hold-rejected";
    let usedVmSlot = false;
    const skipped = new Set(
      this.executions.flatMap(({ taskId, work }) =>
        taskId && work !== "advisory-check" ? [taskId] : [],
      ),
    );
    const retryBefore = new Date(clock() - BASE_RETRY_MS).toISOString();
    const nextPlan = () =>
      !observation?.outage && goalPlanner && !this.#planningBusy()
        ? store.nextGoalPlanningCandidate(clock(), (id) => this.#goalBusy(id))
        : undefined;
    if (slots > 1) {
      for (const turn of this.#turns.values()) {
        if (turn.waiting)
          choices.push({
            order: turn.order,
            run: () => this.#resume(turn, waitForWork),
          });
      }
      for (const task of store.readyV2Tasks(retryBefore, skipped)) {
        const question =
          task.stage === "implement" &&
          store.workflowRead((db) => executorQuestion(db, task));
        choices.push({
          order: this.#stageReadyOrder(
            task,
            question && question.pending ? question.eventId : undefined,
          ),
          task,
        });
      }
      if (!observation?.outage && goalPlanner && !this.#planningBusy())
        for (const candidate of store.goalPlanningCandidates(clock(), (id) =>
          this.#goalBusy(id),
        )) {
          choices.push({
            order: store.conductorReadyOrder(
              candidate.goal.id,
              undefined,
              candidate.rejectionEvent ?? candidate.event,
              candidate.retryAt,
            ),
            run: () => this.#launchGoal(candidate, goalPlanner, waitForWork),
          });
        }
      choices.sort((a, b) => compareConductorReady(a.order, b.order));
    }
    let nextChoice = 0;
    while (!usedVmSlot && this.#canStart()) {
      const choice = slots > 1 ? choices[nextChoice++] : undefined;
      if (choice && "run" in choice) {
        if (await choice.run()) return true;
        continue;
      }
      const scheduled =
        slots > 1
          ? choice?.task
          : (store.nextStartableV2Task(skipped) ??
            store.nextRetryableV2Plan(retryBefore, skipped));
      if (!scheduled) break;
      const { taskId, revision } = scheduled;
      let slotConfigError: ConfigError | undefined;
      let launched = false;
      try {
        const task = store.getTask(taskId);
        if (!task) throw new Error("missing-v2-task");
        if (
          scheduled.stage === "plan" &&
          !scheduled.holdReason &&
          !scheduled.baseMainCommit
        ) {
          const pacing = store.workflowRead((db) => this.#pacing(db, taskId));
          if (pacing?.decision.action === "wait") {
            if (pacing.candidate.waitingSinceMs === undefined) {
              const stillWaiting = store.workflowWrite((db, audit) => {
                const current = v2Task(db, taskId);
                if (current?.revision !== revision) return false;
                const latest = this.#pacing(db, taskId);
                if (latest?.decision.action !== "wait") return false;
                if (latest.candidate.waitingSinceMs === undefined)
                  this.#recordPacing(
                    db,
                    audit,
                    current,
                    latest,
                    latest.decision,
                  );
                return true;
              });
              if (!stillWaiting) return true;
            }
            skipped.add(taskId);
            continue;
          }
        }
        const question =
          scheduled.stage === "implement" &&
          store.workflowRead((db) => executorQuestion(db, scheduled));
        const plannerQuestion =
          question && question.pending ? question : undefined;
        if (plannerQuestion && this.#goalBusy(scheduled.goalId)) {
          skipped.add(taskId);
          continue;
        }
        launched = true;
        const changed = await this.#launch(
          {
            work: plannerQuestion ? "question" : "stage",
            task: scheduled,
            ...(plannerQuestion && {
              goalId: scheduled.goalId,
              triggerEventId: plannerQuestion.eventId,
              triggerKind: "task.question-asked",
            }),
          },
          waitForWork,
          async (turn) => {
            try {
              store.requireConductorExecution(turn.execution);
              if (
                store.workflowRead((db) => v2SlotReleased(db, taskId)) &&
                !store.conductorWrite((db, audit) => {
                  if (
                    v2Task(db, taskId)?.revision !== revision ||
                    store.hostCheckJob() ||
                    !v2SlotReleased(db, taskId) ||
                    !isStartableV2Task(db, taskId, store.v2GoalConcurrency)
                  )
                    return false;
                  audit.append("task.repair-slot-acquired", "task", taskId, {
                    revision,
                  });
                  return true;
                }, turn.execution)
              )
                return false;
              await this.#tickTask(
                task,
                scheduled,
                (profile, failOnConfigError) => {
                  try {
                    const release = tryVmJobSlot(profile, failOnConfigError);
                    usedVmSlot ||= release !== undefined;
                    return release;
                  } catch (error) {
                    if (error instanceof ConfigError) slotConfigError = error;
                    throw error;
                  }
                },
                observation?.outage,
                turn,
              );
              return store.v2Task(taskId)?.revision !== revision;
            } catch (error) {
              if (error instanceof StaleConductorExecution) throw error;
              const stop = this.#handleTaskError(
                taskId,
                error,
                slotConfigError,
                turn.execution,
              );
              if (stop !== true) {
                transitioned = true;
                skipped.add(taskId);
              }
              if (stop === "hold-rejected") {
                turn.holdRejected = true;
                usedVmSlot = false;
              }
              return stop === true;
            }
          },
          choice?.order,
        );
        if (changed) return true;
        if (skipped.has(taskId)) continue;
        if (this.#taskBusy(taskId)) {
          skipped.add(taskId);
          continue;
        }
      } catch (error) {
        if (launched) throw error;
        if (this.#handleTaskError(taskId, error, slotConfigError) === true)
          return true;
        transitioned = true;
        skipped.add(taskId);
        continue;
      }
      const changed = store.v2Task(taskId)?.revision !== revision;
      if (
        this.hasWaitingExecutorVm &&
        !usedVmSlot &&
        !changed &&
        !scheduled.holdReason
      ) {
        skipped.add(taskId);
        continue;
      }
      if (changed || (slots === 1 && !this.#ordinaryVmWait()))
        return transitioned || changed;
      skipped.add(taskId);
    }
    if (
      slots === 1 &&
      !transitioned &&
      !usedVmSlot &&
      !this.#ordinaryVmWait() &&
      this.#canStart() &&
      goalPlanner
    ) {
      const candidate = nextPlan();
      if (candidate)
        return this.#launchGoal(candidate, goalPlanner, waitForWork);
    }
    if (
      !transitioned &&
      !usedVmSlot &&
      !observation?.outage &&
      !this.#turns.size
    )
      return this.#tickAdvisoryCheck(waitForWork);
    return transitioned;
  }

  async #tickAdvisoryCheck(wait: boolean) {
    const { store, checkConfiguration, tryAdvisoryVmSlot, tryVmJobSlot } =
      this.#options;
    if (!checkConfiguration || !this.#canStart()) return false;
    const job = store.workflowRead((db) => nextAdvisoryCheck(db));
    if (!job) return false;
    const state = store.v2Task(job.taskId);
    const task = store.getTask(job.taskId);
    if (!state?.branch || !task || store.v2GoalDiscardRequested(state.goalId))
      return false;

    let release = (tryAdvisoryVmSlot ?? tryVmJobSlot)();
    if (!release) return false;
    const releaseSlot = () => {
      release?.();
      release = undefined;
    };
    try {
      const launched = await this.#launch(
        { work: "advisory-check", task: state },
        wait,
        async ({ execution }) => {
          try {
            return await this.#runAdvisoryCheck(
              job,
              task,
              state,
              execution,
              checkConfiguration,
            );
          } catch (error) {
            const failure = conductorErrorCode(error);
            if (
              error instanceof HostAuditError ||
              error instanceof IntegrationJournalWriteError ||
              failure === "write-failed" ||
              failure === "closed"
            )
              throw error;
            if (error instanceof CheckSkipEvidenceError) {
              return this.#recordAdvisoryBoundary(
                job,
                execution,
                error.code,
                (_db, audit) => {
                  settleAdvisoryCheck(audit, job, { status: "cancelled" });
                  return true;
                },
              );
            }
            if (execution.abort.signal.aborted || !this.#canStart())
              return false;
            return store.conductorWrite((db, audit) => {
              if (!nextAdvisoryCheck(db, job.id)) return false;
              settleAdvisoryCheck(audit, job, { status: "cancelled" });
              audit.append("check.advisory-notice", "task", task.id, {
                head: job.binding.head,
                name: job.name,
                code: "advisory-preparation-failed",
              });
              return true;
            }, execution);
          } finally {
            releaseSlot();
          }
        },
      );
      if (!launched) releaseSlot();
      return launched;
    } catch (error) {
      releaseSlot();
      throw error;
    }
  }

  #recordAdvisoryBoundary(
    job: AdvisoryCheck,
    execution: ConductorExecution,
    code: "credential-leak" | "scan-incomplete",
    record: (db: Connection, audit: WorkflowAudit) => boolean,
    runId?: string,
  ) {
    const { store } = this.#options;
    recordConductorBoundary(store, code, execution);
    // A foreground stage can change while verification is shutting down.
    // Record the boundary even if the execution can no longer apply results.
    return store.withoutConductorExecution(() =>
      store.workflowWrite((db, audit) => {
        if (!record(db, audit)) return false;
        const current = v2Task(db, job.taskId);
        const requiresAcknowledgement =
          current &&
          (current.stage === "done" ||
            current.stage === "withdrawn" ||
            current.holdReason === "withdraw-pending" ||
            current.holdReason === "planner-overturn-pending" ||
            current.holdReason === "merged-unbound" ||
            store.v2GoalDiscardRequested(current.goalId));
        audit.append("check.advisory-notice", "task", job.taskId, {
          name: job.name,
          head: job.binding.head,
          code,
          ...(runId && { runId }),
          ...(requiresAcknowledgement && {
            requiresAcknowledgement: true,
            prNumber: current.prNumber,
          }),
        });
        if (
          current &&
          !requiresAcknowledgement &&
          current.baseMainCommit === job.binding.base &&
          current.candidateCommit === job.binding.head &&
          current.candidateDigest === job.candidateDigest
        ) {
          const change = decideStoredTaskFlowChange(current, (flow) =>
            taskFlowFromAnyState.holdAdvisoryBoundary(flow, { code }),
          );
          if (!change?.holdReason) {
            if (!validateStoredV2TaskStage(db, audit, current)) {
              execution.rejectStageRecord();
              return false;
            }
            recordRejectedTaskHold(db, audit, current, {
              actor: "host",
              route: "advisory-boundary",
            });
            return true;
          }
          if (
            current.stage !== change.stage ||
            current.holdReason !== change.holdReason
          ) {
            const changed = transitionV2Task(
              db,
              audit,
              current.taskId,
              current.revision,
              {
                ...change,
                reason: v2PlannerOverturnBoundaryHeld(db, current)
                  ? "planner-overturn-boundary"
                  : change.holdReason,
              },
            );
            if (!changed) execution.rejectStageRecord();
            return !!changed;
          }
        }
        return true;
      }),
    );
  }

  async #runAdvisoryCheck(
    job: AdvisoryCheck,
    task: Task,
    state: V2Task,
    execution: ConductorExecution,
    configuration: CheckConfiguration,
  ) {
    const { store, tasks, scan = builtInCredentialScanner } = this.#options;
    const { base, head, checkDefinitionVersion } = job.binding;
    const { gitDir } = configuration;
    const { signal } = execution.abort;
    const current = () =>
      !signal.aborted &&
      this.#canStart() &&
      !store.v2GoalDiscardRequested(state.goalId) &&
      store.workflowRead((db) => !!nextAdvisoryCheck(db, job.id));
    const configCurrent = () => {
      try {
        return (
          pinnedCheckConfiguration(configuration, base, head).configVersion ===
          job.configVersion
        );
      } catch (error) {
        if (
          error instanceof ConfigError ||
          error instanceof CandidateCheckDeclarationError ||
          error instanceof BaseCheckConfigurationError
        )
          return false;
        throw error;
      }
    };
    const cancel = () =>
      store.conductorWrite((db, audit) => {
        if (!nextAdvisoryCheck(db, job.id)) return false;
        settleAdvisoryCheck(audit, job, { status: "cancelled" });
        return true;
      });
    if (!current()) return false;
    store.conductorWrite((db, audit) => {
      for (const run of runningAdvisoryAttempts(db, job))
        finishCheckRun(db, audit, { runId: run.id, status: "interrupted" });
    });
    if (!configCurrent()) return cancel();

    const config = pinnedCheckConfiguration(configuration, base, head);
    const approval = await detectCheckApproval(gitDir, base, head, config);
    const checks = approval.required
      ? config.candidateChecks
      : config.baseChecks;
    const check = checks?.definitions.find(
      (definition) =>
        contentDigest([checks.profile ?? "base", definition]) ===
        job.definition,
    );
    if (!current()) return false;
    if (
      !checks ||
      !check ||
      check.mode !== "advisory" ||
      check.where !== "verification-vm" ||
      approval.approvalDigest !== checkDefinitionVersion
    )
      return cancel();

    const tree = (
      await runLocalGit("/usr/bin/git", ["rev-parse", `${head}^{tree}`], {
        cwd: gitDir,
        gitDir,
        maxBuffer: 1024,
      })
    ).stdout
      .toString()
      .trim();
    if (!current()) return false;
    const previous = store.workflowRead((db) =>
      previousAdvisoryResult(db, job, tree),
    );
    if (previous) {
      const reuse = (_db: Connection, audit: WorkflowAudit) => {
        settleAdvisoryCheck(audit, job, {
          status: "reused",
          tree,
          runId: previous.runId,
        });
        return true;
      };
      return previous.boundary
        ? this.#recordAdvisoryBoundary(
            job,
            execution,
            previous.boundary,
            reuse,
            previous.runId,
          )
        : store.conductorWrite(reuse, execution);
    }

    const priorResult =
      check.flaky === "retry-once"
        ? store.workflowRead((db) => advisoryRetryEvidence(db, job, tree))
        : undefined;
    const resumeRetry = priorResult
      ? (JSON.parse(priorResult) as NonNullable<CheckRunStart["retryOf"]>)
      : undefined;
    store.authorizeConductorEffect(false, execution);
    let activeRunId: string | undefined;
    let rerun = false;
    try {
      const attempt = await tasks.openV2(task, {
        branch: state.branch!,
        base,
        attempt: state.journalAttempt,
        conductorExecution: execution,
        checkProtectedPaths: checks.protectedPaths,
      });
      const runner = attempt.flow.verificationCheckRunner;
      if (!runner) throw new Error("missing-v2-check-runner");
      const changes =
        check.triggers === undefined
          ? undefined
          : await attempt.flow.v2HostChecks?.git
              .candidateChanges(base, head)
              .catch(() => undefined);
      await new CheckRunner(runner, this.#checkSlots).run({
        taskId: task.id,
        gitDir,
        checks: { ...checks, definitions: [check] },
        commit: head,
        point: "before-ai-review",
        changes,
        bindingDigest: contentDigest(job.binding),
        scan,
        signal,
        ...(resumeRetry && { resumeRetry }),
        recorder: {
          start: (run) => {
            if (!current() || !configCurrent()) throw new CheckStartCancelled();
            const id = store.conductorWrite((db, audit) => {
              const runId = beginCheckRun(db, audit, {
                ...run,
                taskId: task.id,
              });
              audit.append("check.advisory-attempt", "task", task.id, {
                runId,
                jobId: job.id,
                conductorExecutionId: execution.id,
                tree,
                definition: job.definition,
              });
              if (!run.skipped)
                audit.append("check.vm-authorized", "task", task.id, {
                  runId,
                  ...job.binding,
                });
              return runId;
            });
            activeRunId = id;
            rerun = run.rerun;
            return id;
          },
          finish: (runId, status, result) => {
            const { code, classification } = result as {
              code: string;
              classification?: string;
            };
            const boundary = classification === "boundary-violation";
            if (
              boundary &&
              (code === "credential-leak" || code === "scan-incomplete")
            ) {
              const finished = this.#recordAdvisoryBoundary(
                job,
                execution,
                code,
                (db, audit) => {
                  if (!finishCheckRun(db, audit, { runId, status, result }))
                    return false;
                  settleAdvisoryCheck(audit, job, {
                    status: "completed",
                    tree,
                    runId,
                  });
                  return true;
                },
                runId,
              );
              activeRunId = undefined;
              return finished;
            }
            if (!current()) throw new CheckStartCancelled();
            const retry =
              check.flaky === "retry-once" &&
              (status === "failed" || status === "timed-out") &&
              classification === "check" &&
              !rerun;
            const finished = store.conductorWrite((db, audit) => {
              if (!finishCheckRun(db, audit, { runId, status, result }))
                return false;
              if (retry) return true;
              settleAdvisoryCheck(audit, job, {
                status: "completed",
                tree,
                runId,
              });
              if (status !== "passed" && status !== "skipped")
                audit.append("check.advisory-notice", "task", task.id, {
                  head,
                  runId,
                  name: job.name,
                  code,
                });
              return true;
            });
            activeRunId = undefined;
            return finished;
          },
        },
      });
      return true;
    } catch (error) {
      if (activeRunId)
        store.interruptStaleConductorCheck(state, activeRunId, true);
      if (
        error instanceof CheckStartCancelled ||
        error instanceof StaleConductorExecution
      )
        return false;
      throw error;
    }
  }

  async #probeHostOutage(
    outage: NonNullable<HostRecoveryObservations["outage"]>,
    latest: ReturnType<typeof latestHostOutageProbe>,
    waiting: ReturnType<OrchestratorStore["waitingV2Tasks"]>,
    waitForWork: boolean,
  ) {
    const { store, tryVmJobSlot } = this.#options;
    if (store.hostCheckJob()) return false;
    const goalCanRun = (db: Connection, goalId: string) =>
      !store.v2GoalDiscardRequested(goalId) &&
      !goalNoteBoundaryHold(db, goalId) &&
      store
        .goalDependencies(goalId)
        .every(({ status, released }) => status === "done" || released);
    const now = this.#now();
    const previousTask =
      latest?.probe.outageEventId === outage.id
        ? latest.probe.taskId
        : undefined;
    const candidate = waiting
      .filter(
        ({ state, wait }) =>
          wait.stop.code === "transient-stage-retry" &&
          wait.stop.condition.kind === "time" &&
          wait.stop.condition.retryAtMs <= now &&
          now >= wait.startedAtMs &&
          !this.#taskBusy(state.taskId) &&
          hostOutageProbeReady(
            latest,
            outage.id,
            state.taskId,
            wait.stop.condition.retryAtMs,
            now,
          ),
      )
      .sort(
        (a, b) =>
          Number(a.state.taskId === previousTask) -
            Number(b.state.taskId === previousTask) ||
          a.wait.startedAtMs - b.wait.startedAtMs,
      )
      .find(
        ({ state, wait }) =>
          now <
            Math.min(
              wait.stop.deadlineMs,
              outage.observedAtMs + this.#recoveryDeadlineMs,
            ) &&
          automaticRetryAttempt(
            safeTime(wait.retryFields?.journalAttempt),
            state.journalAttempt,
            true,
          ) <= MAX_V2_JOURNAL_ATTEMPT &&
          store.workflowRead(
            (db) =>
              goalCanRun(db, state.goalId) &&
              !outageProbeQuestionPending(db, state, wait),
          ),
      );
    if (!candidate) return false;
    const { state, wait } = candidate;
    if (wait.stop.condition.kind !== "time") return false;
    const { retryAtMs } = wait.stop.condition;
    const task = store.getTask(state.taskId);
    if (!task) return false;
    let holdRejected = false;
    const launched = await this.#launch(
      { work: "stage", task: state },
      waitForWork,
      async (turn) => {
        const started = store.conductorWrite((db, audit) => {
          const current = v2Task(db, state.taskId);
          if (
            readHostNetworkRecovery(db).outage?.id !== outage.id ||
            current?.revision !== state.revision ||
            store.hostCheckJob() ||
            !goalCanRun(db, state.goalId) ||
            outageProbeQuestionPending(db, state, wait)
          )
            return null;
          const previous = latestHostOutageProbe(db);
          const continuing = previous?.probe.outageEventId === outage.id;
          const startedAtMs = this.#now();
          if (
            !hostOutageProbeReady(
              previous,
              outage.id,
              state.taskId,
              retryAtMs,
              startedAtMs,
            )
          )
            return null;
          const outageDeadlineMs =
            outage.observedAtMs + this.#recoveryDeadlineMs;
          const deadlineMs = Math.min(wait.stop.deadlineMs, outageDeadlineMs);
          if (startedAtMs >= deadlineMs) return null;
          const journalAttempt = automaticRetryAttempt(
            safeTime(wait.retryFields?.journalAttempt),
            current.journalAttempt,
            true,
          );
          const selectedAtMs = safeTime(now);
          const launchedAtMs = safeTime(startedAtMs);
          const safeOutageDeadlineMs = safeTime(outageDeadlineMs);
          const change =
            selectedAtMs !== undefined &&
            launchedAtMs !== undefined &&
            safeOutageDeadlineMs !== undefined &&
            v2RecoveryWaitMatches(db, current, wait)
              ? decideStoredTaskFlowChange(current, (flow) =>
                  taskFlowFromAnyState.startHostOutageProbe(flow, {
                    wait: automaticRecoveryWait(wait),
                    selectedAtMs,
                    launchedAtMs,
                    outageDeadlineMs: safeOutageDeadlineMs,
                    journalRoom: journalAttempt <= MAX_V2_JOURNAL_ATTEMPT,
                  }),
                )
              : null;
          if (!change) {
            recordRejectedTaskHold(db, audit, current, {
              actor: "host",
              route: "host-outage-probe",
            });
            return "hold-rejected" as const;
          }
          const probe: HostOutageProbe = {
            executionId: turn.execution.id,
            outageEventId: outage.id,
            taskId: state.taskId,
            revision: state.revision + 1,
            previousAttempt: state.journalAttempt,
            journalAttempt,
            wait,
            outageDeadlineMs,
            deadlineMs,
            ordinal: continuing
              ? previous.probe.ordinal + 1
              : retryAtMs - wait.startedAtMs >= 120_000
                ? 2
                : 1,
          };
          audit.append(
            "project.stall-outage-probe-started",
            "project",
            "project",
            probe,
          );
          const changed = transitionV2Task(
            db,
            audit,
            state.taskId,
            state.revision,
            {
              ...change,
              reason: "host-outage-probe-started",
              journalAttempt: probe.journalAttempt,
            },
          );
          return changed && { probe, changed };
        }, turn.execution);
        if (!started) return false;
        if (started === "hold-rejected") {
          holdRejected = turn.holdRejected = true;
          return false;
        }
        turn.execution.hostOutageProbe = started.probe;
        try {
          try {
            await this.#tickTask(
              task,
              started.changed,
              tryVmJobSlot,
              undefined,
              turn,
            );
          } catch (error) {
            const code = conductorErrorCode(error);
            if (
              error instanceof ConductorHoldRejected ||
              error instanceof StaleConductorExecution ||
              error instanceof HostAuditError ||
              error instanceof IntegrationJournalWriteError ||
              code === "write-failed" ||
              code === "closed"
            )
              throw error;
            this.#handleTaskError(task.id, error, undefined, turn.execution);
          }
        } catch (error) {
          if (!(error instanceof ConductorHoldRejected)) throw error;
          holdRejected = turn.holdRejected = true;
          conductorResult(store, "failed");
        }
        store.conductorWrite((db, audit) => {
          const latest = latestHostOutageProbe(db);
          const restoredHold = state.holdReason ?? conductorErrorHold(false);
          if (
            latest?.probe.executionId === started.probe.executionId &&
            !latest.finished
          ) {
            const current = v2Task(db, state.taskId);
            finishHostOutageProbe(
              db,
              audit,
              started.probe,
              this.#now(),
              "failed",
              undefined,
              current?.journalAttempt === started.probe.journalAttempt &&
                current.revision !== started.probe.revision,
              holdRejected ? { previousHold: restoredHold } : undefined,
            );
          }
          if (holdRejected)
            this.#recordRejectedHold(db, audit, task.id, restoredHold);
        }, turn.execution);
        return !holdRejected;
      },
    );
    return holdRejected ? "hold-rejected" : launched;
  }

  #launchGoal(
    candidate: NonNullable<
      ReturnType<OrchestratorStore["nextGoalPlanningCandidate"]>
    >,
    goalPlanner: NonNullable<ConductorOptions["goalPlanner"]>,
    waitForWork: boolean,
  ) {
    const { store, tryVmJobSlot } = this.#options;
    return this.#launch(
      {
        work: "plan",
        goalId: candidate.goal.id,
        triggerEventId: candidate.event,
        attempt: candidate.attempts + 1,
      },
      waitForWork,
      async (turn) => {
        const plan = (invalidBudget?: true) =>
          planGoal(
            store,
            this.#options.currentMain,
            goalPlanner,
            candidate,
            () => this.#canContinue(),
            this.#options.scan,
            invalidBudget,
            () => this.#canStart(),
            turn.execution,
          );
        let release: (() => void) | undefined;
        try {
          release = await this.#waitForVmSlot(turn, "base", () =>
            tryVmJobSlot("base", true),
          );
        } catch (error) {
          if (!(error instanceof ConfigError)) throw error;
          return plan(true);
        }
        if (!release) return false;
        try {
          return await plan();
        } finally {
          release();
        }
      },
      store.conductorReadyOrder(
        candidate.goal.id,
        undefined,
        candidate.rejectionEvent ?? candidate.event,
        candidate.retryAt,
      ),
    );
  }

  async #waitForVm<T>(
    turn: ConductorTurn,
    acquire: () => T | null | undefined,
  ): Promise<T | undefined> {
    const { store } = this.#options;
    if (turn.stopHostProbeAtVm()) return;
    if (!this.#canStart()) {
      turn.interrupted = true;
      turn.execution.admissionClosed ||= this.#canContinue();
      return;
    }
    store.assertConductorExecutionCurrent(turn.execution);
    const ready = acquire();
    if (ready !== undefined) return ready ?? undefined;
    turn.ordinaryWait = true;
    return new Promise<T | undefined>((resolve, reject) => {
      turn.park((cancel) => {
        try {
          if (cancel) {
            turn.interrupted = true;
            this.#options.cancelVmWait?.(turn.execution.id);
            resolve(undefined);
            return true;
          }
          store.assertConductorExecutionCurrent(turn.execution);
          const resumed = acquire();
          if (resumed === undefined) return false;
          resolve(resumed ?? undefined);
        } catch (error) {
          try {
            if (!cancel) this.#options.cancelVmWait?.(turn.execution.id);
            reject(error);
          } catch (cleanupError) {
            reject(cleanupError);
          }
        }
        return true;
      });
      store.withoutConductorExecution(() => this.#options.onWake?.());
    });
  }

  #waitForVmSlot(
    turn: ConductorTurn,
    profile: ProfileName | undefined,
    poll: () => (() => void) | null | undefined,
  ) {
    return this.#waitForVm(turn, () =>
      this.#acquireVm(turn, profile, "job", poll),
    );
  }

  yieldAdvisorySlot() {
    const turn = this.#activeAdvisoryCheck();
    if (!turn) return;
    turn.interrupted = true;
    turn.execution.abort.abort();
  }

  #vmSnapshot(profile: ProfileName | undefined): VmJobSnapshot {
    const slotLimit = this.#vmSlots();
    return {
      kind: slotLimit === 1 || profile === undefined ? "exclusive" : "shared",
      slotsUsed: null,
      slotLimit,
      cpus: { budget: null, used: null, requested: null },
      memoryMiB: { budget: null, used: null, requested: null },
    };
  }

  #vmSlotEvidence(
    turn: ConductorTurn,
    phase: ConductorVmPhase,
    snapshot: VmJobSnapshot,
    wait = turn.vmWait,
  ): ConductorVmSlotEvidence {
    return {
      executionId: turn.execution.id,
      phase,
      waitId: wait?.id ?? null,
      reason: wait?.reason ?? null,
      snapshot,
      waitedMs: wait
        ? Math.max(0, Math.floor(this.#durationNow() - wait.startedAt))
        : 0,
      overtakes: turn.overtakes,
    };
  }

  #recordVmWait(
    turn: ConductorTurn,
    phase: ConductorVmPhase,
    reason: ConductorVmWaitReason,
    snapshot: VmJobSnapshot,
  ) {
    const wait = turn.vmWait;
    if (wait?.recordedReasons.has(reason)) {
      wait.phase = phase;
      wait.reason = reason;
      wait.snapshot = snapshot;
      return;
    }
    const next = {
      id: wait?.id ?? randomUUID(),
      startedAt: wait?.startedAt ?? this.#durationNow(),
      phase,
      reason,
      snapshot,
      recordedReasons:
        wait?.recordedReasons ?? new Set<ConductorVmWaitReason>(),
    };
    const { store } = this.#options;
    const { subject, subjectId } = turn.execution;
    store.conductorWrite(
      (_db, audit) =>
        audit.append(
          "conductor.vm-slot-waiting",
          subject,
          subjectId,
          this.#vmSlotEvidence(turn, phase, snapshot, next),
        ),
      turn.execution,
    );
    next.recordedReasons.add(reason);
    turn.vmWait = next;
  }

  #vmWaitEnd(
    turn: ConductorTurn,
    outcome: ConductorVmWaitEnd["outcome"],
  ): ConductorVmWaitEnd | undefined {
    const wait = turn.vmWait;
    if (wait)
      return {
        ...this.#vmSlotEvidence(turn, wait.phase, wait.snapshot),
        outcome,
      };
  }

  #acquireVm(
    turn: ConductorTurn,
    profile: ProfileName | undefined,
    phase: ConductorVmPhase,
    poll: () => (() => void) | null | undefined,
  ) {
    const slots = this.#vmSlots();
    const block = (
      reason: ConductorVmWaitReason,
      snapshot = this.#vmSnapshot(profile),
    ) => {
      this.#recordVmWait(turn, phase, reason, snapshot);
      return undefined;
    };
    const probe = turn.execution.hostOutageProbe;
    const outage = !probe && this.#options.observeHostRecovery?.().outage;
    if (outage) {
      if (phase === "provisioner" || phase === "worker")
        turn.executorVmOutage = outage;
      turn.vmBlocked = false;
      return null;
    }
    if (probe && this.#now() >= probe.deadlineMs) return null;
    if (slots === 1 && !turn.waiting && this.#ordinaryVmWait())
      return block("scheduler-slot-order");
    const { store, hasExclusiveVmWait, onWake } = this.#options;
    const turns = [...this.#turns.values()];
    const queuedExclusive = hasExclusiveVmWait?.(turn.execution.id) === true;
    // Preparation can overlap. A later turn enters the pool after earlier
    // preparations have either requested their first lease or parked.
    if (
      slots > 1 &&
      !queuedExclusive &&
      turns.some(
        (other) =>
          other.execution.target.work !== "advisory-check" &&
          other.execution.status === "preparing" &&
          !other.requestedVm &&
          compareConductorReady(other.order, turn.order) < 0,
      )
    )
      return block("earlier-preparation");
    const parked = turns.filter((other) => other.waiting);
    const earlier =
      slots > 1
        ? parked.filter(
            (other) =>
              other.vmBlocked &&
              compareConductorReady(other.order, turn.order) < 0,
          )
        : [];
    // Account for queued exclusive entries before they acquire a lease.
    // Once queued, they must be able to drain ahead of any shared request.
    if (!queuedExclusive && earlier.length) {
      const queued = parked.filter((other) =>
        hasExclusiveVmWait?.(other.execution.id),
      );
      if (
        earlier.some(
          (other) =>
            other.overtakes +
              queued.filter(
                (pending) =>
                  compareConductorReady(other.order, pending.order) < 0,
              ).length >=
            slots,
        )
      )
        return block("overtake-limit");
    }
    if (!turn.requestedVm) {
      turn.requestedVm = true;
      if (slots > 1) store.withoutConductorExecution(() => onWake?.());
    }
    turn.execution.takeVmJobObservation();
    const release = poll();
    const observed = turn.execution.takeVmJobObservation();
    turn.vmBlocked = release === undefined;
    if (release === undefined) {
      this.yieldAdvisorySlot();
      return block(
        observed?.waitReason ?? "pool-unavailable",
        observed?.snapshot,
      );
    }
    if (release === null) return null;
    // The lease is still host-local. Commit the allocation and its overtakes
    // together before handing the lease to work that can start a VM.
    try {
      store.conductorWrite((_db, audit) => {
        const { id, subject, subjectId } = turn.execution;
        audit.append(
          "conductor.vm-slot-acquired",
          subject,
          subjectId,
          this.#vmSlotEvidence(
            turn,
            phase,
            observed?.snapshot ?? this.#vmSnapshot(profile),
          ),
        );
        for (const other of earlier) {
          const wait = other.vmWait!;
          audit.append(
            "conductor.vm-slot-overtaken",
            other.execution.subject,
            other.execution.subjectId,
            {
              ...this.#vmSlotEvidence(other, wait.phase, wait.snapshot),
              overtakes: other.overtakes + 1,
              overtakenBy: { executionId: id, subject, subjectId, phase },
            },
          );
        }
      }, turn.execution);
    } catch (error) {
      releaseAfterVmAdmissionFailure(release);
      throw error;
    }
    turn.vmWait = undefined;
    for (const other of earlier) other.overtakes++;
    return release;
  }

  #handleTaskError(
    taskId: string,
    error: unknown,
    slotConfigError?: ConfigError,
    execution?: ConductorExecution,
  ) {
    if (error instanceof ConductorHoldRejected)
      return this.#stopRejectedTask(taskId, execution);
    const { onTaskError, store } = this.#options;
    const code =
      error instanceof ConfigError
        ? "config-invalid"
        : conductorErrorCode(error);
    const fatal =
      code === "write-failed" ||
      code === "closed" ||
      error instanceof HostAuditError ||
      error instanceof IntegrationJournalWriteError;
    const current = fatal ? null : store.v2Task(taskId);
    const pending = current?.holdReason === "planner-overturn-pending";
    recordConductorBoundary(store, code, execution);
    if (!pending) {
      conductorResult(store, "failed");
      store.withoutConductorExecution(() => onTaskError?.(taskId, code));
    }
    if (fatal) throw error;
    const stop = classifyStop({ code }, this.#now());

    if (pending && stop.kind === "boundary-violation") {
      // Settle the boundary hold and any probe wait together, after the
      // fenced execution has finished.
      const owner = execution ?? store.currentConductorExecution;
      if (!owner) throw error;
      owner.boundaryStop ??= stop;
      return true;
    }

    const probe = execution?.hostOutageProbe;
    if (
      (pending && !probe) ||
      current?.holdReason === "host-check-interrupted" ||
      current?.stage === "done" ||
      current?.stage === "withdrawn" ||
      current?.holdReason === "withdraw-pending" ||
      (current && store.v2GoalDiscardRequested(current.goalId))
    )
      return true;
    if (!current) throw error;

    const write = () =>
      store.workflowWrite(
        (db, audit) => {
          if (v2Task(db, taskId)?.revision !== current.revision) return null;
          const latest = probe && latestHostOutageProbe(db);
          if (
            probe &&
            latest?.probe.executionId === probe.executionId &&
            !latest.finished
          ) {
            const finished =
              stop.kind === "boundary-violation"
                ? this.#finishUnconfirmedProbe(db, audit, probe, true, "human")
                : this.#finishProbeStage(db, audit, probe, {
                    stageFailure: code,
                  });
            if (!finished) return current;
          }
          if (pending) return current;
          if (!validateStoredV2TaskStage(db, audit, current)) return null;
          const change = requireTaskHold(current, (flow) =>
            taskFlowFromAnyState.holdConductorError(flow, {
              slotConfigurationError:
                slotConfigError !== undefined && slotConfigError === error,
            }),
          );
          return transitionV2Task(db, audit, taskId, current.revision, {
            ...change,
            reason: code,
            stop,
          });
        },
        pending ? undefined : execution,
      );
    // The correction invalidates the execution's Task version. The host can
    // still close its own probe while leaving the pending Task revision intact.
    try {
      if (!(pending ? store.withoutConductorExecution(write) : write())) {
        if ((execution ?? store.currentConductorExecution)?.stageRecordRejected)
          return true;
        throw error;
      }
    } catch (failure) {
      if (!(failure instanceof ConductorHoldRejected) || probe) throw failure;
      return this.#stopRejectedTask(taskId, execution);
    }
    return pending;
  }

  #stopRejectedTask(taskId: string, execution?: ConductorExecution) {
    const { store } = this.#options;
    const current = store.currentConductorExecution;
    const applyingResult = current?.applyingResult ?? false;
    const outcome = current?.outcome;
    try {
      conductorResult(store, "failed");
      store.workflowWrite(
        (db, audit) => this.#recordRejectedHold(db, audit, taskId),
        execution,
      );
    } catch (error) {
      if (current) {
        current.applyingResult = applyingResult;
        if (outcome === undefined) delete current.outcome;
        else current.outcome = outcome;
      }
      throw error;
    }
    return "hold-rejected" as const;
  }

  #recordRejectedHold(
    db: Connection,
    audit: WorkflowAudit,
    taskId: string,
    fallback = conductorErrorHold(false),
  ) {
    const state = v2Task(db, taskId);
    if (!state) return;
    let stopped = state;
    // Preserve the stage and any existing hold. An unheld Task needs a
    // fallback to stay out of scheduling after a rejection.
    if (
      !state.holdReason &&
      state.stage !== "done" &&
      state.stage !== "withdrawn"
    )
      stopped =
        transitionV2Task(db, audit, taskId, state.revision, {
          stage: state.stage,
          reason: holdCommandRejected,
          holdReason: fallback,
        }) ?? state;
    auditRejectedTaskHold(db, audit, stopped);
  }

  async #tickTask(
    task: Task,
    scheduled: V2Task,
    tryVmJobSlot: ConductorOptions["tryVmJobSlot"],
    outage: HostRecoveryObservations["outage"],
    turn: ConductorTurn,
  ) {
    const { store, tasks } = this.#options;
    const state = scheduled.holdReason
      ? this.#advance(task, scheduled, { type: "base-retry" })
      : scheduled;
    if (!state) return;
    const question =
      state.stage === "implement" &&
      store.workflowRead((db) => executorQuestion(db, state));
    if (question && question.pending) {
      if (turn.execution.hostOutageProbe) return;
      await this.#answerQuestion(state, question, tryVmJobSlot, outage, turn);
      return;
    }
    if (store.fenceDiscardedConductorAttempt(state)) return;
    if (store.workflowRead((db) => v2CollisionRebuildPending(db, state))) {
      let base: string;
      try {
        base = await this.#options.currentMain({
          fresh: true,
          finishingWork: true,
        });
      } catch {
        if (this.#canStart())
          this.#advance(task, state, actorFailed("base-unavailable"));
        return;
      }
      if (!this.#canStart()) return;
      if (tasks.importV2Base) {
        store.authorizeConductorEffect(false, turn.execution);
        try {
          await tasks.importV2Base(base);
        } catch (error) {
          if (this.#canStart())
            this.#advance(
              task,
              state,
              actorFailed(taskHostFailure(error, "base-import-failed")),
            );
          return;
        }
      }
      if (!this.#canStart()) return;
      store.conductorWrite((db, audit) => {
        if (v2Task(db, task.id)?.revision !== state.revision) return null;
        audit.append("task.base-updated", "task", task.id, {
          stage: state.stage,
          previousBase: state.baseMainCommit,
          base,
          head: null,
          rebuild: true,
          journalAttempt: state.journalAttempt,
        });
        return this.#applyDirectStageChange(db, audit, state, {
          stage: "implement",
          reason: "rebuild-base-pinned",
          baseMainCommit: base,
        });
      }, turn.execution);
      return;
    }
    if (store.workflowRead((db) => store.v2CarriedReviewPending(db, state)))
      return;
    const lastStageReason = this.#lastStageReason(task.id);
    const recoveryReason =
      lastStageReason === "interrupted" ||
      lastStageReason === "executor-prompt-changed" ||
      lastStageReason === "executor-vm-not-started"
        ? this.#lastStageReason(task.id, { skipStageRetry: true })
        : lastStageReason;
    if (state.stage === "check" && state.candidateCommit) {
      // A recorded boundary failure takes precedence over new approval or
      // configuration handling after an interrupted Check batch.
      const boundary = store.workflowRead((db) =>
        db
          .query<{ code: string }>(
            `SELECT json_extract(result_json, '$.code') AS code FROM check_runs
             WHERE task_id = ? AND commit_oid = ?
               AND json_extract(result_json, '$.classification') = 'boundary-violation'
             ORDER BY rowid DESC LIMIT 1`,
          )
          .get(task.id, state.candidateCommit),
      );
      if (boundary) {
        this.#holdFeedback(task, state, boundary.code, boundary.code);
        return;
      }
    }
    if (state.stage === "implement") {
      const refusal = store.workflowRead((db) =>
        db
          .query<{ reason: string }>(
            `
          SELECT CASE WHEN kind = 'task.work-session-restore-failed'
             THEN json_extract(data, '$.reason')
             WHEN json_extract(data, '$.detail') = 'scanner-error'
             OR json_extract(data, '$.reason') = 'scan-incomplete'
             THEN 'scan-incomplete' ELSE 'credential-leak' END AS reason FROM events
          WHERE subject_kind = 'task' AND subject_id = ?
            AND kind IN ('task.work-session-withheld', 'task.progress-withheld',
              'task.work-session-restore-failed')
            AND json_extract(data, '$.revision') = ? ORDER BY rowid DESC LIMIT 1
        `,
          )
          .get(task.id, state.revision),
      );
      if (refusal) {
        this.#advance(task, state, actorFailed(refusal.reason));
        return;
      }
    }
    const priorFailure =
      state.stage === "plan" ? null : this.#stageFailure(state);
    try {
      store.assertToolchainProfile(task.content.profile);
    } catch (error) {
      if (
        !(error instanceof OrchestratorStoreError) ||
        error.code !== "toolchain-profile"
      )
        throw error;
      if (priorFailure && !this.#retryableStagePause(priorFailure.code))
        await this.#recordActorFailure(task, state, priorFailure);
      else this.#advance(task, state, actorFailed(error.code));
      return;
    }
    if (state.stage === "plan") {
      if (outage) {
        this.#waitForHostOutage(state, outage);
        return;
      }
      if (this.#holdStalledTask(state)) return;
      await this.#plan(task, state);
      return;
    }
    if (!state.branch || !state.baseMainCommit)
      throw new Error("missing-v2-base");
    const resumingResolution =
      state.stage === "implement" &&
      recoveryReason === "environment-resolution-resumed";
    const resolutionPin =
      resumingResolution && state.candidateCommit && state.candidateDigest
        ? {
            base: state.baseMainCommit,
            candidate: state.candidateCommit,
            digest: state.candidateDigest,
          }
        : undefined;
    if (state.stage === "implement") {
      const checkpoint = store.workflowRead((db) =>
        v2ExecutorCheckpoint(db, state),
      );
      if (checkpoint?.attempt === state.journalAttempt) {
        await this.#afterCheckpoint(task, state, true);
        return;
      }
    }
    const configuration = this.#options.checkConfiguration;
    let verificationDigest: string | undefined;
    let checks:
      Pick<ResolvedChecks, "digest" | "protectedPaths"> | null | undefined;
    let pinned: ReturnType<typeof pinnedCheckConfiguration> | undefined;
    try {
      verificationDigest = tasks.readV2VerificationDigest();
      if (configuration)
        pinned = pinnedCheckConfiguration(
          configuration,
          state.baseMainCommit,
          state.stage === "implement"
            ? undefined
            : (state.candidateCommit ?? undefined),
        );
      checks = pinned ? pinned.baseChecks : this.#options.readChecks?.();
    } catch (error) {
      if (error instanceof BaseCheckConfigurationError) {
        store.conductorWrite((db, audit) => {
          if (v2Task(db, task.id)?.revision !== state.revision) return null;
          audit.append(
            "task.check-config-invalid",
            "task",
            task.id,
            checkConfigProblem(error),
          );
          const change = requireTaskHold(state, (flow) =>
            resolutionPin
              ? taskFlowFromAnyState.holdEnvironmentResolution(flow, {
                  code: environmentResolutionHold(false),
                })
              : taskFlowFromAnyState.actorFailed(flow, { code: error.message }),
          );
          return this.#applyDirectStageChange(db, audit, state, {
            ...change,
            reason: error.message,
          });
        });
        return;
      }
      if (resolutionPin && error instanceof ConfigError) {
        this.#holdResolution(
          state,
          resolutionPin,
          environmentResolutionHold(false),
        );
        return;
      }
      if (!(error instanceof CandidateCheckDeclarationError)) throw error;
      if (state.stage === "check")
        await this.#recordCheckFeedback(task, state, [
          `Invalid candidate Check declaration. ${error.message}`,
        ]);
      else this.#transitionStage(state, restartV2CheckChange(state));
      return;
    }
    const configuredChecks =
      pinned &&
      (pinned.baseChecks || pinned.candidateChecks || pinned.definitionChanged);
    if (
      !configuredChecks &&
      ((!configuration && !verificationDigest) ||
        (verificationDigest ?? NO_VERIFICATION) !==
          this.#plannedVerificationDigest(task.id) ||
        (!configuration &&
          state.checkDigest !== null &&
          (checks?.digest ?? verificationDigest) !== state.checkDigest))
    ) {
      if (resolutionPin)
        this.#holdResolution(
          state,
          resolutionPin,
          environmentResolutionHold(false),
        );
      else if (priorFailure && !this.#retryableStagePause(priorFailure.code))
        await this.#recordActorFailure(task, state, priorFailure);
      else
        this.#advance(task, state, actorFailed("verification-config-changed"));
      return;
    }
    if (
      configuration &&
      state.stage === "ai-review" &&
      (configuredChecks ||
        store.workflowRead((db) => v2CheckGateEvidence(db, state))) &&
      store.v2MergeVersions(state).checkVersion !== state.checkDigest
    ) {
      this.#transitionStage(state, restartV2CheckChange(state));
      return;
    }
    if (state.stage === "ai-review" && !configuredChecks) {
      const checkedUnder = store.workflowRead((db) =>
        v2LegacyVerificationReviewRules(db, state),
      );
      if (
        checkedUnder &&
        checkedUnder !== store.v2ReviewRulesVersion(state.goalId)
      ) {
        this.#transitionStage(state, restartV2CheckChange(state));
        return;
      }
    }
    const rebase = store.workflowRead((db) =>
      db
        .query<{ previousBase: string; head: string | null; stage: string }>(
          `SELECT json_extract(data, '$.previousBase') AS previousBase,
              json_extract(data, '$.head') AS head, ${v2RebaseSourceStage} AS stage
       FROM events rebase
       WHERE subject_id = ? AND kind = 'task.base-updated'
         AND json_extract(data, '$.base') = ? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(task.id, state.baseMainCommit),
    );
    const rebasedCandidate =
      rebase?.head != null && rebase.head === state.candidateCommit;
    const recovering =
      !turn.execution.hostOutageProbe &&
      (recoveryReason === "check-retry" ||
        recoveryReason === "recovery-resumed" ||
        recoveryReason === "investigator-stage-retry" ||
        recoveryReason === "investigator-restart-task-vm" ||
        recoveryReason === "investigator-resume-task" ||
        recoveryReason === "investigator-release-slot" ||
        (rebasedCandidate &&
          rebase.stage === "merge-queue" &&
          (state.stage === "check" || state.stage === "ai-review")));
    const resumingPinnedStage =
      (state.stage === "check" || state.stage === "ai-review") &&
      [
        "operator-resume",
        "interrupted",
        "conductor-stale-result",
        "pr-content-changed",
        "pr-description-unreviewed",
        "pr-rendering-changed",
        "check-binding-changed",
        "recovery-resumed",
        "host-recovery-resumed",
        "host-outage-probe-started",
        "check-retry",
        "goal-note-scan-retry",
        "investigator-stage-retry",
        "investigator-restart-task-vm",
        "investigator-resume-task",
        "investigator-release-slot",
      ].includes(lastStageReason ?? "");
    const implementationFeedback =
      state.stage === "implement"
        ? store.workflowRead((db) => v2CheckFeedback(db, state))
        : undefined;
    const revisingCheckedCandidate =
      implementationFeedback && !implementationFeedback.diagnosis;
    const resumePin =
      resolutionPin ??
      ((resumingPinnedStage ||
        revisingCheckedCandidate ||
        (rebasedCandidate && state.stage === "check")) &&
      state.candidateCommit &&
      state.candidateDigest
        ? {
            base: state.baseMainCommit,
            candidate: state.candidateCommit,
            digest: state.candidateDigest,
          }
        : undefined);
    const admitExecutorVm =
      state.stage === "implement" && this.#options.splitExecutorVmJobs?.()
        ? this.#executorVmAdmission(task, state, tryVmJobSlot, turn)
        : undefined;
    let attempt: Attempt;
    try {
      store.authorizeConductorEffect(false);
      attempt = await tasks.openV2(task, {
        branch: state.branch,
        base: state.baseMainCommit,
        attempt: state.journalAttempt,
        conductorExecution: turn.execution,
        ...(admitExecutorVm && { admitExecutorVm }),
        ...(checks && { checkProtectedPaths: checks.protectedPaths }),
        ...(rebase && { previousBase: rebase.previousBase }),
        ...(resumePin && { resumePin }),
      });
    } catch (error) {
      if (!this.#canStart()) return;
      if (!(
        error instanceof GitIntegrationError ||
        error instanceof InstructionLayerError
      ))
        throw error;
      if (priorFailure && !this.#retryableStagePause(priorFailure.code))
        await this.#recordActorFailure(task, state, priorFailure);
      else
        this.#advance(
          task,
          state,
          actorFailed(taskHostFailure(error, "attempt-open-failed")),
        );
      return;
    }
    if (!this.#canStart()) return;
    if (
      attempt.verificationDigest &&
      attempt.verificationDigest !== verificationDigest
    ) {
      if (priorFailure && !this.#retryableStagePause(priorFailure.code))
        await this.#recordActorFailure(task, state, priorFailure);
      else
        this.#advance(task, state, actorFailed("verification-config-changed"));
      return;
    }
    const events = await attempt.journal.read();
    const tail = workTail(events);
    if (!this.#canStart()) return;
    if (
      priorFailure &&
      !this.#retryableStagePause(priorFailure.code) &&
      !this.#hasStageResult(state, tail, priorFailure)
    ) {
      await this.#recordActorFailure(task, state, priorFailure);
      return;
    }
    if (priorFailure?.code === "workplace-drain-active") {
      // A cancelled admission consumes no interruption allowance. If the
      // resolver had authorized its inputs, resume from the pinned candidate.
      const resolving = tail?.kind === "environment.resolve-authorized";
      const pin = resolving
        ? await attempt.flow.currentCandidate!()
        : undefined;
      if (!this.#canStart()) return;
      if (
        pin &&
        (pin.base !== state.baseMainCommit ||
          (tail?.kind === "environment.resolve-authorized" &&
            pin.digest !== tail.digest))
      )
        throw new Error("candidate-mismatch");
      this.#transitionStage(state, {
        stage: state.stage,
        reason: resolving
          ? "environment-resolution-resumed"
          : "executor-vm-not-started",
        ...(pin && { ...pinFields(pin), patchId: null }),
        ...(tail &&
          uncertain(tail) && { journalAttempt: state.journalAttempt + 1 }),
      });
      return;
    }
    if (
      priorFailure?.code === "interrupted" &&
      state.stage === "implement" &&
      (!tail ||
        tail.kind === "candidate.created" ||
        (uncertain(tail) && tail.kind !== "environment.resolve-authorized")) &&
      this.#interruptedBeforeExecutorVm(state, priorFailure.id)
    ) {
      this.#transitionStage(state, {
        stage: state.stage,
        reason: "executor-vm-not-started",
        ...(tail &&
          uncertain(tail) && {
            journalAttempt: state.journalAttempt + 1,
          }),
      });
      return;
    }
    if (
      priorFailure?.code === "interrupted" &&
      priorFailure.stoppedByConductor &&
      (state.stage === "check" || state.stage === "ai-review") &&
      state.candidateCommit &&
      state.candidateDigest
    ) {
      await this.#restartInterrupted(task, state, { keepPinnedStage: true });
      return;
    }
    if (
      tail &&
      (await this.#recover(
        task,
        state,
        attempt,
        tail,
        events,
        resumingPinnedStage,
        priorFailure,
      ))
    )
      return;
    if (priorFailure?.code === "interrupted") {
      // The pinned candidate is reusable if the next action was never authorized.
      const reuseCandidate =
        (state.stage === "implement" || state.stage === "check") &&
        tail?.kind === "candidate.created" &&
        !this.#revisionFeedback(state, tail)
          ? { event: tail, flow: attempt.flow }
          : undefined;
      await this.#restartInterrupted(task, state, {
        reuseCandidate,
        splitVmJobs: !!admitExecutorVm,
      });
      return;
    }
    if (!this.#canStart()) return;
    if (recovering && this.#holdExpiredRecovery(state)) return;
    if (outage) {
      this.#waitForHostOutage(state, outage, recovering);
      return;
    }
    if (
      state.stage === "ai-review" &&
      !store.workflowRead((db) => v2PriorReviewConcern(db, state)) &&
      (await store.prepareV2CarriedReview(state, turn.execution))
    )
      return;
    if (!this.#canStart()) return;
    // Keep this reservation while a prior local exclusive waiter has priority.
    const deferForExclusiveTurn = this.#options.deferExecutorVmForExclusiveTurn;
    if (admitExecutorVm && turn.stopHostProbeAtVm()) return;
    if (admitExecutorVm && deferForExclusiveTurn) {
      const canRequestPhase = await this.#waitForVm(turn, () => {
        // This gate participates in the overtake limit without taking a lease.
        turn.vmBlocked = deferForExclusiveTurn();
        if (turn.vmBlocked) {
          this.#recordVmWait(
            turn,
            "executor-defer",
            "exclusive-queue",
            this.#vmSnapshot(task.content.profile),
          );
          return;
        }
        const ended = this.#vmWaitEnd(turn, "ready");
        if (ended) {
          store.conductorWrite(
            (_db, audit) =>
              audit.append(
                "conductor.vm-slot-wait-ended",
                turn.execution.subject,
                turn.execution.subjectId,
                ended,
              ),
            turn.execution,
          );
          turn.vmWait = undefined;
        }
        return true;
      });
      if (!canRequestPhase) return;
    }
    // Check and one-slot Executor turns hold their lease across the stage.
    const profile =
      state.stage === "ai-review"
        ? "base"
        : state.stage === "implement" && !attempt.executorMayProvision
          ? task.content.profile
          : undefined;
    const release = admitExecutorVm
      ? undefined
      : await this.#waitForVmSlot(turn, profile, () =>
          tryVmJobSlot(profile, true),
        );
    if (!admitExecutorVm && !release) return;
    try {
      if (!this.#canStart()) return;
      if (
        turn.execution.hostOutageProbe &&
        this.#now() >= turn.execution.hostOutageProbe.deadlineMs
      )
        return;
      if (!recovering && this.#holdStalledTask(state)) return;
      if (
        !store.beginV2Stage(
          task.id,
          state.revision,
          admitExecutorVm ? true : undefined,
          turn.execution,
        )
      )
        return;
      if (state.stage === "implement" && !this.#recordPacingStart(task, state))
        return;
      if (recovering)
        this.#activeRecovery.set(task.id, {
          state,
          startedAt: this.#durationNow(),
        });
      switch (state.stage) {
        case "implement":
          await this.#implement(
            task,
            state,
            attempt,
            tail,
            turn,
            admitExecutorVm !== undefined,
          );
          break;
        case "check":
          store.authorizeConductorEffect();
          await this.#check(task, state, attempt, rebasedCandidate, pinned);
          break;
        case "ai-review":
          await this.#review(task, state, attempt);
          break;
      }
    } finally {
      try {
        this.#finishActiveRecovery(state.taskId);
      } finally {
        release?.();
      }
    }
  }

  #executorVmAdmission(
    task: Task,
    state: V2Task,
    trySlot: ConductorOptions["tryVmJobSlot"],
    turn: ConductorTurn,
  ): ExecutorVmAdmission {
    const { store, tasks, executorVmConfiguration, checkConfiguration } =
      this.#options;
    const vmInputs = () => ({
      settings: executorVmConfiguration?.(task.content.profile),
      verification: JSON.stringify([
        tasks.readV2VerificationDigest(),
        checkConfiguration?.readLocal(),
      ]),
    });
    const workerPrompt = () =>
      JSON.stringify([
        store.getProjectInstructions()?.version,
        store.getGoalNote(state.goalId)?.version,
        store.getGoal(state.goalId)?.content,
        store.outputLanguageChoice(),
      ]);
    const preparedVm = vmInputs();
    const preparedPrompt = workerPrompt();
    const probe = turn.execution.hostOutageProbe;
    return async (phase, executionId) => {
      const assertTaskCurrent = () => {
        if (
          !this.#canContinue() ||
          !store.canContinueV2Executor(task.id, state.revision, executionId)
        )
          throw new ExecutorVmStartCancelled();
        store.assertConductorExecutionCurrent(turn.execution);
        if (!this.#canStart()) {
          turn.execution.admissionClosed = true;
          throw new ExecutorVmStartCancelled("workplace-drain-active");
        }
      };
      const assertCurrent = () => {
        assertTaskCurrent();
        const currentVm = vmInputs();
        if (
          currentVm.verification !== preparedVm.verification ||
          currentVm.settings?.provisioner !==
            preparedVm.settings?.provisioner ||
          (phase === "worker" &&
            currentVm.settings?.worker !== preparedVm.settings?.worker)
        )
          throw new ConfigError(
            "VM job",
            "The VM configuration changed while preparing an Executor phase.",
            "Review the current VM and Verification settings before resuming the Task.",
          );
        if (phase === "worker" && workerPrompt() !== preparedPrompt) {
          // The current journal already describes the old preparation. Fence
          // its execution and preserve its evidence before scheduling again.
          const retry = this.#transitionStage(state, {
            stage: state.stage,
            reason: "executor-prompt-changed",
            journalAttempt: state.journalAttempt + 1,
          });
          throw new ExecutorVmStartCancelled(
            retry ? "executor-prompt-changed" : "interrupted",
          );
        }
      };
      const request = {
        profile: phase === "worker" ? task.content.profile : undefined,
      };
      const { tryExecutorVmSlot, cancelExecutorVmWait } = this.#options;
      const cancelWait = () => {
        if (tryExecutorVmSlot) cancelExecutorVmWait?.(request);
        else this.#options.cancelVmWait?.(turn.execution.id);
      };
      const poll = () => {
        assertTaskCurrent();
        const release = this.#acquireVm(turn, request.profile, phase, () =>
          tryExecutorVmSlot
            ? tryExecutorVmSlot(request)
            : trySlot(request.profile, true),
        );
        if (release === null) throw new ExecutorVmStartCancelled();
        if (!release) return;
        try {
          assertCurrent();
          if (probe && this.#now() >= probe.deadlineMs)
            throw new ExecutorVmStartCancelled();
          if (
            !store.authorizeV2ExecutorVm(
              task.id,
              state.revision,
              phase,
              executionId,
              turn.execution,
            )
          )
            throw new ExecutorVmStartCancelled();
          turn.execution.status = "running";
          return { release, assertCurrent };
        } catch (error) {
          releaseAfterVmAdmissionFailure(release);
          throw error;
        }
      };
      let lease: ReturnType<typeof poll>;
      try {
        lease = poll();
      } catch (error) {
        cancelWait();
        throw error;
      }
      if (lease) return lease;

      const waitingSince = this.#durationNow();
      const recovery = this.#activeRecovery.get(task.id);
      this.#activeRecovery.delete(task.id);
      return new Promise<NonNullable<ReturnType<typeof poll>>>(
        (resolve, reject) => {
          turn.ordinaryWait = false;
          turn.park((cancel) => {
            try {
              if (cancel) {
                turn.interrupted = true;
                throw new ExecutorVmStartCancelled(
                  cancel === true ? undefined : cancel,
                );
              }
              const lease = poll();
              if (!lease) return false;
              resolve(lease);
            } catch (error) {
              let failure = error;
              try {
                cancelWait();
              } catch (cleanupError) {
                failure = cleanupError;
              }
              reject(failure);
            }
            if (recovery) {
              recovery.startedAt += Math.max(
                0,
                this.#durationNow() - waitingSince,
              );
              this.#activeRecovery.set(task.id, recovery);
            }
            return true;
          });
          store.withoutConductorExecution(() => this.#options.onWake?.());
        },
      );
    };
  }

  #durationNow() {
    return this.#options.clock?.() ?? performance.now();
  }

  #holdStalledTask(state: V2Task) {
    const { store } = this.#options;
    const { taskId, revision, goalId, stage } = state;
    if (
      !this.#options.investigate ||
      !store.workflowRead((db) => taskStageStalled(db, taskId, stage))
    )
      return false;
    return store.conductorWrite((db, audit) => {
      if (
        v2Task(db, taskId)?.revision !== revision ||
        !isStartableV2Task(db, taskId, store.v2GoalConcurrency) ||
        store.hostCheckJob() ||
        goalNoteBoundaryHold(db, goalId) ||
        readStalls(db).outage ||
        !taskStageStalled(db, taskId, stage)
      )
        return false;
      const code = stalledTaskHold();
      const change = requireTaskHold(state, (flow) =>
        taskFlowFromAnyState.actorFailed(flow, { code }),
      );
      return !!this.#applyDirectStageChange(db, audit, state, {
        ...change,
        reason: code,
      });
    });
  }

  #chargeRecovery(taskId: string) {
    const active = this.#activeRecovery.get(taskId);
    if (!active) return;
    const now = this.#durationNow();
    const durationMs = Math.floor(now - active.startedAt);
    if (!(durationMs > 0)) return;
    this.#options.store.conductorWrite((db, audit) => {
      const current = v2Task(db, taskId);
      if (!current || !validateStoredV2TaskStage(db, audit, current)) return;
      recordV2RecoveryDuration(db, audit, active.state, durationMs);
    });
    active.startedAt += durationMs;
  }

  #finishActiveRecovery(taskId: string) {
    try {
      this.#chargeRecovery(taskId);
    } finally {
      this.#activeRecovery.delete(taskId);
    }
  }

  #waitForHostOutage(
    state: V2Task,
    outage: NonNullable<HostRecoveryObservations["outage"]>,
    resumeRecovery = false,
    journalAttempt = state.journalAttempt,
  ) {
    const now = this.#now();
    const stop = classifyStop(
      {
        code: hostOutageHold(),
        deadlineMs:
          Math.min(outage.observedAtMs, now) + this.#recoveryDeadlineMs,
        networkEvent: { id: outage.id },
      },
      now,
    );
    const change = requireTaskHold(state, (flow) =>
      taskFlowFromAnyState.actorFailed(flow, { code: stop.code }),
    );
    this.#options.store.transitionConductorTask(state.taskId, state.revision, {
      ...change,
      reason: stop.code,
      journalAttempt,
      stop,
      ...(stop.kind === "recoverable" && {
        recoveryWait: {
          startedAtMs: now,
          stop,
          ...(resumeRecovery && { resumeRecovery }),
        },
      }),
    });
  }

  #canContinue() {
    return !this.#stopping && (this.#options.canContinue?.() ?? true);
  }

  #canStart() {
    const execution = this.#options.store.currentConductorExecution;
    return (
      this.#canContinue() &&
      this.#admissionOpen &&
      this.#options.canStartWork?.() !== false &&
      !execution?.admissionClosed &&
      !execution?.stageRecordRejected
    );
  }

  #retryableStagePause(code: string) {
    return code === "interrupted" || code === "workplace-drain-active";
  }

  #advance(
    task: Task,
    state: V2Task,
    event: ConductorEvent,
    fields: TransitionFields = {},
    before?: (db: Connection, audit: WorkflowAudit) => void,
    {
      checkRunId,
      reviewConcernId,
    }: {
      checkRunId?: string;
      reviewConcernId?: string;
    } = {},
  ) {
    const result = decide(state, event, task.content.budgets);
    const { store } = this.#options;
    const execution = store.requireConductorExecution();
    recordConductorBoundary(store, result.reason);
    this.#finishActiveRecovery(state.taskId);
    return store.conductorWrite((db, audit) => {
      const current = v2Task(db, task.id);
      if (current && !validateStoredV2TaskStage(db, audit, current))
        return null;
      if (
        current?.revision !== state.revision ||
        ((checkRunId ||
          (event.type === "actor-failed" &&
            event.code === "host-check-required")) &&
          store.v2GoalDiscardRequested(state.goalId))
      ) {
        if (checkRunId)
          finishCheckRun(db, audit, {
            runId: checkRunId,
            status: "interrupted",
          });
        return null;
      }
      const probe = execution.hostOutageProbe;
      if (probe) {
        const recovered = networkRecoveredByProbe(db, probe, reviewConcernId);
        const boundary =
          event.type === "actor-failed" &&
          classifyStop({ code: event.code }, 0).kind === "boundary-violation";
        if (boundary) {
          if (!this.#finishUnconfirmedProbe(db, audit, probe, true, "human"))
            return null;
        } else if (recovered) {
          if (
            !this.#finishProbeStage(db, audit, probe, {
              executionId: recovered,
            })
          )
            return null;
        } else if (
          result.roundTripDelta ||
          event.type === "review-concern" ||
          (event.type === "actor-failed" &&
            !this.#retryableStagePause(event.code))
        ) {
          if (
            !this.#finishProbeStage(db, audit, probe, {
              stageFailure: result.reason,
            })
          )
            return null;
        } else if (event.type === "check-passed") {
          if (!this.#finishProbeStage(db, audit, probe)) return null;
        } else {
          if (checkRunId)
            finishCheckRun(db, audit, {
              runId: checkRunId,
              status: "interrupted",
            });
          return null;
        }
      }
      before?.(db, audit);
      return transitionV2Task(db, audit, task.id, state.revision, {
        ...fields,
        stage: result.stage,
        reason: result.reason,
        holdReason: result.hold ?? null,
        roundTrips: state.roundTrips + result.roundTripDelta,
      });
    }, execution);
  }

  #finishProbeStage(
    db: Connection,
    audit: WorkflowAudit,
    probe: HostOutageProbe,
    evidence?: HostNetworkProbeEvidence,
  ) {
    const now = this.#now();
    const finished = finishHostOutageProbe(
      db,
      audit,
      probe,
      now,
      !evidence
        ? "offline-check-passed"
        : "stageFailure" in evidence
          ? "stage-failed"
          : "succeeded",
      evidence && "executionId" in evidence ? evidence.executionId : undefined,
    );
    if (!finished) return false;
    finishV2RecoveryWait(db, audit, probe.taskId, probe.wait, now, "resume");
    if (evidence)
      endHostNetworkOutageFromProbe(
        db,
        audit,
        probe.outageEventId,
        evidence,
        now,
      );
    return true;
  }

  #finishUnconfirmedProbe(
    db: Connection,
    audit: WorkflowAudit,
    probe: HostOutageProbe,
    retainJournal: boolean,
    result: "resume" | "human",
  ) {
    const now = this.#now();
    const finished = finishHostOutageProbe(
      db,
      audit,
      probe,
      now,
      "failed",
      undefined,
      retainJournal,
    );
    if (!finished) return false;
    finishV2RecoveryWait(db, audit, probe.taskId, probe.wait, now, result);
    return true;
  }

  #applyDirectStageChange(
    db: Connection,
    audit: WorkflowAudit,
    state: V2Task,
    change: V2TaskChange,
  ) {
    const changed = transitionV2Task(
      db,
      audit,
      state.taskId,
      state.revision,
      change,
    );
    const probe =
      this.#options.store.currentConductorExecution?.hostOutageProbe;
    if (
      changed &&
      probe?.taskId === state.taskId &&
      probe.revision === state.revision &&
      !this.#finishUnconfirmedProbe(
        db,
        audit,
        probe,
        changed.journalAttempt === probe.journalAttempt,
        "resume",
      )
    )
      return null;
    return changed;
  }

  #transitionStage(state: V2Task, change: V2TaskChange) {
    const { store } = this.#options;
    if (change.holdReason) recordConductorBoundary(store, change.holdReason);
    return store.conductorWrite((db, audit) =>
      this.#applyDirectStageChange(db, audit, state, change),
    );
  }

  #pacing(db: Connection, taskId: string): PacingResolution | null {
    const input = v2PacingInput(db, taskId);
    if (!input) return null;
    const { candidate, running } = input;
    const nowMs = this.#now();
    const decision = arbitratePacing({
      nowMs: Math.max(nowMs, candidate.waitingSinceMs ?? nowMs),
      pending: [candidate],
      running,
      vmSlots: { available: 1 },
      globalConcurrencyLimit: Number.MAX_SAFE_INTEGER,
      goals: new Map([
        [
          candidate.goalId,
          {
            noteVersion: candidate.readNoteVersion,
            currentTriggerEventId: candidate.triggerEventId,
            concurrencyLimit: Number.MAX_SAFE_INTEGER,
          },
        ],
      ]),
      maxWaitMs: this.#pacingMaxWaitMs,
      maxReEvaluations: 0,
    });
    if (decision.action !== "start" && decision.action !== "wait")
      throw new OrchestratorStoreError("unexpected-pacing-decision");
    return {
      ...input,
      decision,
    };
  }

  #recordPacing(
    db: Connection,
    audit: WorkflowAudit,
    state: V2Task,
    pacing: PacingInput | null,
    decision:
      | Pick<Extract<PacingDecision, { action: "wait" }>, "action" | "target">
      | Pick<
          Extract<PacingDecision, { action: "start" }>,
          "action" | "startReason"
        >,
    waitedMs = 0,
  ) {
    const common = {
      goalId: state.goalId,
      taskId: state.taskId,
      goalConcurrency: this.#options.store.v2GoalConcurrency,
    };
    if (!pacing) {
      recordPacing(db, audit, {
        ...common,
        resolved: "start",
        rule: "no-planner",
        startReason: "no-planner",
        waitedMs,
      });
      return;
    }
    const { row } = pacing;
    const waitGoalId =
      row.waitGoalId &&
      db.query("SELECT 1 FROM goals WHERE id = ?").get(row.waitGoalId)
        ? row.waitGoalId
        : undefined;
    // Goal Planner launches may have no Task execution row in the legacy table.
    const plannerExecutionId = db
      .query("SELECT 1 FROM executions WHERE id = ?")
      .get(row.plannerExecutionId)
      ? row.plannerExecutionId
      : undefined;
    const evidence = {
      ...common,
      ...(waitGoalId && { waitGoalId }),
      ...(plannerExecutionId && { plannerExecutionId }),
      proposed: row.kind,
      ...(row.overlap && { overlap: row.overlap }),
      ...(row.impact !== null &&
        row.impact.length <= 2000 && { impact: row.impact }),
      ...(row.caution !== null &&
        row.caution.length <= 2000 && { caution: row.caution }),
    };
    if (decision.action === "wait") {
      recordPacing(db, audit, {
        ...evidence,
        resolved: "wait",
        rule: "accepted",
        waitTaskId: decision.target.taskId,
      });
      return;
    }
    const rules = {
      "requested-start": "accepted",
      "requested-caution": "accepted",
      "inactive-target": "wait-target-idle",
      "wait-timeout": "wait-timeout",
      "self-wait": "fallback-invalid",
      "invalid-pacing": "fallback-invalid",
      "planner-failed": "fallback-failed",
      "re-evaluation-limit": "fallback-invalid",
    } as const;
    recordPacing(db, audit, {
      ...evidence,
      resolved: "start",
      rule: rules[decision.startReason],
      startReason: decision.startReason,
      waitedMs,
    });
  }

  #recordPacingStart(task: Task, state: V2Task) {
    const { store } = this.#options;
    return store.conductorWrite((db, audit) => {
      if (v2Task(db, task.id)?.revision !== state.revision) return false;
      const pinned = db
        .query<{ at: string; reason: PacingStartReason | null }>(
          `SELECT at, json_extract(data, '$.pacingStartReason') AS reason
         FROM events WHERE subject_kind = 'task' AND subject_id = ?
           AND kind = 'task.verification-pinned'
           AND json_type(data, '$.pacingStartReason') IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM pacing_decisions WHERE task_id = ? AND resolved = 'start'
           )
         ORDER BY rowid DESC LIMIT 1`,
        )
        .get(task.id, task.id);
      if (!pinned) return true;

      const pacing = v2PacingInput(db, task.id);
      const waitingSince =
        pacing?.candidate.waitingSinceMs ?? Date.parse(pinned.at);
      this.#recordPacing(
        db,
        audit,
        state,
        pacing,
        { action: "start", startReason: pinned.reason ?? "requested-start" },
        Math.max(0, this.#now() - waitingSince),
      );
      return true;
    });
  }

  async #plan(task: Task, state: V2Task) {
    const { store, tasks, currentMain } = this.#options;
    const execution = store.requireConductorExecution();
    if (!store.beginV2Stage(task.id, state.revision, undefined, execution))
      return;
    if (!state.baseMainCommit) {
      let baseMainCommit: string;
      try {
        baseMainCommit = await currentMain({
          fresh: true,
          finishingWork: true,
        });
      } catch {
        if (!this.#canStart()) return;
        this.#advance(task, state, actorFailed("base-unavailable"));
        return;
      }
      if (!this.#canStart()) return;
      const verificationDigest = tasks.readV2VerificationDigest();
      const configuration = this.#options.checkConfiguration;
      const checks = this.#options.readChecks?.();
      if (!verificationDigest && !configuration) {
        this.#advance(task, state, actorFailed("verification-unconfigured"));
        return;
      }
      const checkDigest = checks?.digest ?? verificationDigest ?? null;
      const branch = taskBranch(task.id);
      const planned = store.conductorWrite((db, audit) => {
        if (v2Task(db, task.id)?.revision !== state.revision) return null;
        const pacing = this.#pacing(db, task.id);
        if (pacing?.decision.action === "wait") return null;
        if (!store.v2TaskOwnsBranch(task.id)) {
          const event = actorFailed("branch-collision");
          const decision = decide(state, event, task.content.budgets);
          transitionV2Task(db, audit, task.id, state.revision, {
            stage: decision.stage,
            reason: decision.reason,
            holdReason: decision.hold,
          });
          return null;
        }
        audit.append("task.verification-pinned", "task", task.id, {
          verificationDigest: verificationDigest ?? NO_VERIFICATION,
          // Keep the arbitration result while the Executor waits for a VM slot.
          pacingStartReason: pacing?.decision.startReason ?? null,
        });
        return transitionV2Task(db, audit, task.id, state.revision, {
          stage: state.stage,
          reason: "base-pinned",
          branch,
          baseMainCommit,
          checkDigest,
        });
      }, execution);
      if (!planned) return;
      state = planned;
    }
    if (!state.branch || !state.baseMainCommit)
      throw new Error("missing-v2-base");
    if (!this.#canStart()) return;
    let initialized: boolean;
    try {
      store.authorizeConductorEffect();
      initialized = await tasks.initializeV2(task, {
        branch: state.branch,
        base: state.baseMainCommit,
      });
    } catch (error) {
      if (
        error instanceof StaleConductorExecution ||
        error instanceof OrchestratorStoreError
      )
        throw error;
      this.#advance(
        task,
        state,
        actorFailed(taskHostFailure(error, "base-import-failed")),
      );
      return;
    }
    this.#advance(
      task,
      state,
      initialized ? { type: "started" } : actorFailed("branch-collision"),
      initialized ? { workSessionId: executorWorkSessionId(task.id) } : {},
    );
  }

  #plannedVerificationDigest(taskId: string) {
    return this.#options.store.workflowRead((db) =>
      v2PlannedVerificationDigest(db, taskId),
    );
  }

  #interruptedBeforeExecutorVm(state: V2Task, executionId: string) {
    // Keep legacy runs on the same interruption rules. A split stage records
    // its mode before queuing the execution and authorizes each VM separately.
    return this.#options.store.workflowRead(
      (db) =>
        !!db
          .query(
            `SELECT 1 FROM events e
       WHERE e.subject_kind = 'task' AND e.subject_id = ?1
         AND e.kind = 'task.stage-started'
         AND json_extract(e.data, '$.revision') = ?2
         AND json_extract(e.data, '$.splitExecutorVm') = 1
         AND e.rowid < (SELECT rowid FROM events WHERE subject_kind = 'execution'
           AND subject_id = ?3 AND kind = 'execution.queued')
         AND NOT EXISTS (
           SELECT 1 FROM events vm WHERE vm.subject_kind = 'task'
             AND vm.subject_id = ?1 AND vm.kind = 'task.vm-phase-authorized'
             AND json_extract(vm.data, '$.executionId') = ?3
         )
       LIMIT 1`,
          )
          .get(state.taskId, state.revision, executionId),
    );
  }

  #stageFailure(state: V2Task): StageFailure | null {
    const mode =
      state.stage === "implement"
        ? "task"
        : state.stage === "check"
          ? "verification"
          : "review";
    return this.#options.store.workflowRead((db) => {
      // The stage revision's audit row fences off earlier executions, including
      // executions from prior rounds in the same journal.
      const row = db
        .query<{
          id: string;
          status: string;
          code: string | null;
          stoppedByConductor: number | null;
          paths: string | null;
          transient: string | null;
          failureClass: string | null;
        }>(
          `SELECT x.id, x.status, json_extract(x.result_json, '$.code') AS code,
                json_extract(x.result_json, '$.stoppedByConductor') AS stoppedByConductor,
                json_extract(x.result_json, '$.rejectedPaths') AS paths,
                COALESCE(
                  json_extract(x.result_json, '$.networkTransient.evidence'),
                  json_extract(x.result_json, '$.networkTransient')
                ) AS transient,
                json_extract(x.result_json, '$.failure.class') AS failureClass
         FROM executions x JOIN events q ON q.subject_id = x.id
           AND q.subject_kind = 'execution' AND q.kind = 'execution.queued'
         WHERE x.task_id = ?1 AND x.mode = ?2
           AND json_extract(x.requested_by_json, '$.kind') = 'host'
           AND json_extract(x.result_json, '$.phase') IS NOT 'check'
           AND q.rowid > (
             SELECT rowid FROM events WHERE subject_kind = 'task' AND subject_id = ?1
               AND kind = 'task.stage-changed' ORDER BY rowid DESC LIMIT 1
           )
         ORDER BY q.rowid DESC LIMIT 1`,
        )
        .get(state.taskId, mode);
      if (
        !row ||
        (row.status !== "failed" &&
          row.status !== "timed-out" &&
          !(
            row.status === "cancelled" && row.code === "workplace-drain-active"
          ))
      )
        return null;
      const scopeRequest =
        mode === "task" &&
        (row.code === "needs-scope" || row.code === "interrupted")
          ? scopeRequestForExecution(db, state.taskId, row.id)
          : undefined;
      const code = scopeRequest
        ? "needs-scope"
        : mode === "task" &&
            (row.code === "needs-scope" ||
              row.code === "scope-request-unrecorded")
          ? "no-changes"
          : row.code;
      const paths = row.paths
        ? readPathViolations(JSON.parse(row.paths))
        : undefined;
      const transient = row.transient
        ? (JSON.parse(row.transient) as StageFailure["evidence"])
        : undefined;
      const evidence =
        transient &&
        [
          transient.servfail,
          transient.connectFailed,
          transient.idleTimeouts,
        ].every((count) => Number.isSafeInteger(count) && count >= 0) &&
        (transient.servfail > 0 || transient.connectFailed > 0)
          ? {
              servfail: transient.servfail,
              connectFailed: transient.connectFailed,
              idleTimeouts: transient.idleTimeouts,
            }
          : undefined;
      return {
        id: row.id,
        ...(scopeRequest && { scopeRequest }),
        ...(row.stoppedByConductor === 1 && { stoppedByConductor: true }),
        code: paths
          ? rejectedCode(paths)
          : row.failureClass === "auth" &&
              (code === null ||
                code === "actor-failed" ||
                code === "host-error")
            ? "authentication-failed"
            : (code ?? "actor-failed"),
        ...(!paths && row.status === "failed" && evidence && { evidence }),
        ...(!paths &&
          row.status === "failed" && {
            usageLimited:
              row.failureClass === "usage-limit" ||
              row.failureClass === "rate-limited",
          }),
      };
    });
  }

  #hasStageResult(
    state: V2Task,
    tail: IntegrationEvent | undefined,
    failure: StageFailure,
  ) {
    if (state.stage === "implement" && tail?.kind === "scope.requested")
      return (
        tail.status === "valid" &&
        !failure.scopeRequest &&
        canRecoverScopeExecution(failure.code)
      );
    if (state.stage === "ai-review" && tail?.kind === "review.submitted")
      return tail.run === failure.id;
    return (
      state.stage === "check" &&
      tail?.kind === "verification.finished" &&
      tail.run === failure.id &&
      tail.review !== "pass" &&
      (failure.code === "verification-failed" ||
        (failure.code === "verification-infrastructure" &&
          tail.failure === "infrastructure") ||
        failure.code === tail.failure)
    );
  }

  async #recordActorFailure(task: Task, state: V2Task, failure: StageFailure) {
    recordConductorBoundary(this.#options.store, failure.code);
    if (failure.code === "interrupted" && !this.#canContinue()) return;
    if (
      state.stage === "implement" &&
      failure.code === "invalid-commit-subject"
    ) {
      this.#advance(
        task,
        state,
        { type: "candidate-rejected" },
        this.#freshAttempt(state),
      );
      return;
    }
    if (failure.code === "stale-task-stage")
      throw new OrchestratorStoreError("stale-task-stage");
    if (failure.code === "needs-scope" && failure.scopeRequest) {
      await this.#routeScopeRequest(
        task,
        state,
        failure.id,
        failure.scopeRequest,
      );
      return;
    }
    const run = state.stage === "check" ? this.#runningCheck(task.id) : null;
    if (this.#recoverActorFailure(state, failure, run)) return;
    this.#finishCheck(
      task,
      state,
      actorFailed(failure.code),
      run,
      "error",
      { code: failure.code },
      failure.id,
    );
  }

  async #routeScopeRequest(
    task: Task,
    state: V2Task,
    executionId: string,
    evidence: ScopeRequestEvidence,
    recovered?: true,
  ) {
    const { store, tasks, scan } = this.#options;
    let request: Awaited<ReturnType<typeof screenedScopeRequest>>;
    try {
      const read = tasks.readV2Note?.bind(tasks);
      if (!read) throw new Error("scope-note-unavailable");
      request = await screenedScopeRequest(
        evidence,
        (digest, limit) => read(task.id, state.journalAttempt, digest, limit),
        scan,
      );
    } catch (error) {
      this.#advance(task, state, actorFailed(credentialHoldReason(error)));
      return;
    }
    this.#finishActiveRecovery(task.id);
    store.conductorWrite((db, audit) => {
      if (
        !currentV2TaskForWrite(db, audit, state) ||
        store.v2GoalDiscardRequested(state.goalId) ||
        !this.#canContinue()
      )
        return;
      const probe = store.currentConductorExecution?.hostOutageProbe;
      if (probe && !this.#finishProbeStage(db, audit, probe, { executionId }))
        return;
      if (recovered && !scopeRequestForExecution(db, task.id, executionId)) {
        store.recordTaskScopeRequest(
          task.id,
          {
            attempt: task.retries,
            executionId,
            paths: evidence.paths,
            reasonDigest: evidence.reasonDigest,
            reasonBytes: evidence.reasonBytes,
          },
          { v2: true, recovered: true },
        );
      }
      const note = readGoalNote(db, task.goalId);
      const excluded = requestsExcludedScope(note, request);
      const requestedBefore = !!db
        .query(
          `SELECT 1 FROM events WHERE subject_kind = 'task' AND subject_id = ?
          AND kind = 'task.scope-routed' LIMIT 1`,
        )
        .get(task.id);
      const repeatedScopeRequest = repeatsReplacedScopeRequest(
        db,
        task.id,
        request.paths,
      );
      const result = decide(
        state,
        {
          type: "scope-requested",
          requestedBefore,
          excluded,
          hasJournalRoom: state.journalAttempt < MAX_V2_JOURNAL_ATTEMPT,
          replanLimitReached:
            consecutiveDiagnosisReplans(db, task.goalId) >=
              DIAGNOSIS_REPLAN_LIMIT || repeatedScopeRequest,
        },
        task.content.budgets,
      );
      // A Planner turn cannot recover a Task that it has no authority to replace.
      const scopeHold = result.hold;
      const handoff = scopeHold
        ? requireTaskHold(state, (flow) =>
            taskFlowFromAnyState.holdScopeHandoff(flow, {
              scopeHold,
              canReplace:
                scopeHold !== "scope-replan" ||
                (state.prNumber === null &&
                  !!this.#options.goalPlanner &&
                  plannerCreatedTask(db, task.id)),
              repeated: repeatedScopeRequest,
            }),
          )
        : null;
      const hold = handoff?.holdReason ?? null;
      const cannotReplace = hold === "investigator-human";
      const action =
        cannotReplace ||
        hold === "replan-limit" ||
        hold === "repeated-scope-request"
          ? "human"
          : result.hold
            ? "replan"
            : "reply";
      audit.append("task.scope-routed", "task", task.id, {
        action,
        excluded,
        ...(hold === "repeated-scope-request" && {
          repeated: true,
        }),
        executionId,
        revision: state.revision + 1,
        goalNoteVersion: note?.version ?? null,
        stop: { kind: "scope-recovery", code: "needs-scope" },
      });
      if (action === "reply") {
        // Use the same unpinned feedback delivery as an Investigator revision.
        saveV2CheckEvidence(db, task.id, state.revision + 1, "feedback", {
          notes: scopeReply,
          diagnosis: true,
        });
      }
      return transitionV2Task(db, audit, task.id, state.revision, {
        ...(action === "reply" && this.#freshAttempt(state)),
        ...(handoff ?? {
          stage: result.stage,
          holdReason: null,
          roundTrips: state.roundTrips + result.roundTripDelta,
        }),
        reason: cannotReplace
          ? "replacement-requires-human"
          : (hold ?? result.reason),
        ...(action !== "reply" && { investigatorOriginalHold: "needs-scope" }),
      });
    });
  }

  #holdExpiredRecovery(state: V2Task) {
    const { store } = this.#options;
    return store.conductorWrite((db, audit) => {
      if (v2Task(db, state.taskId)?.revision !== state.revision) return false;
      const snapshot = v2RecoverySnapshot(db, state.taskId);
      const usage = assessRecoveryBudget(
        this.#recoveryBudget,
        snapshot ?? EMPTY_RECOVERY_SNAPSHOT,
      );
      if (usage.elapsedMs < this.#recoveryBudget.maxElapsedMs) return false;
      audit.append("task.recovery-exhausted", "task", state.taskId, {
        ...usage,
        exhaustion: "elapsed-time",
        budget: this.#recoveryBudget,
      });
      const code = taskBudgetHold();
      const change = requireTaskHold(state, (flow) =>
        taskFlowFromAnyState.holdRecoveryLimit(flow, { code }),
      );
      return !!this.#applyDirectStageChange(db, audit, state, {
        ...change,
        reason: code,
      });
    });
  }

  #stageRun(db: Connection, state: V2Task) {
    const entry = db
      .query<{ revision: number }>(
        `SELECT json_extract(data, '$.revision') AS revision FROM events
         WHERE subject_kind = 'task' AND subject_id = ?
           AND kind = 'task.stage-changed'
           AND (json_extract(data, '$.from') IS NOT json_extract(data, '$.to')
             OR json_extract(data, '$.reason') IN ('check-binding-changed', 'planner-overturned'))
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(state.taskId);
    const binding = [state.stage, state.roundTrips, state.candidateCommit];
    return {
      stageRun: contentDigest([...binding, entry?.revision ?? 0]),
      legacyStageRun: contentDigest(binding),
    };
  }

  #retryCheckInfrastructure(
    state: V2Task,
    target: string,
    evidence: unknown,
    before?: (db: Connection, audit: WorkflowAudit) => void,
  ) {
    const { store } = this.#options;
    this.#finishActiveRecovery(state.taskId);
    store.conductorWrite((db, audit) => {
      if (!currentV2TaskForWrite(db, audit, state)) return;
      const probe = store.currentConductorExecution?.hostOutageProbe;
      if (
        probe &&
        !this.#finishProbeStage(db, audit, probe, {
          stageFailure: "verification-infrastructure",
        })
      )
        return;
      before?.(db, audit);
      const { stageRun, legacyStageRun } = this.#stageRun(db, state);
      const attempt = {
        kind: "infrastructure-retry",
        cause: {
          stage: state.stage,
          target,
          evidence: contentDigest(evidence),
        },
        stageRun,
      } satisfies RecoveryAttempt;
      this.#scheduleRecovery(
        db,
        audit,
        state,
        attempt,
        {
          reason: "check-retry",
          journalAttempt: state.journalAttempt + 1,
        },
        (snapshot) =>
          snapshot.attempts.filter(
            (entry) =>
              entry.kind === attempt.kind &&
              (entry.stageRun === stageRun ||
                entry.stageRun === legacyStageRun),
          ).length >= CHECK_INFRASTRUCTURE_RETRIES,
      );
    });
  }

  #scheduleRecovery(
    db: Connection,
    audit: WorkflowAudit,
    state: V2Task,
    attempt: RecoveryAttempt,
    change: Pick<V2TaskChange, "reason" | "journalAttempt" | "recoveryWait">,
    stageLimit: (
      snapshot: NonNullable<ReturnType<typeof v2RecoverySnapshot>>,
    ) => boolean,
  ) {
    const snapshot =
      v2RecoverySnapshot(db, state.taskId) ?? EMPTY_RECOVERY_SNAPSHOT;
    const usage = assessRecoveryBudget(this.#recoveryBudget, snapshot);
    const journalAttempt =
      change.journalAttempt ?? change.recoveryWait?.retryFields?.journalAttempt;
    const limit = usage.exhaustion
      ? taskBudgetHold()
      : journalAttempt !== undefined && journalAttempt > MAX_V2_JOURNAL_ATTEMPT
        ? journalAttemptLimitHold()
        : stageLimit(snapshot)
          ? stageRetryLimitHold()
          : null;
    if (limit === taskBudgetHold()) {
      recordV2RecoveryAttempt(
        db,
        audit,
        state.taskId,
        this.#recoveryBudget,
        attempt,
      );
    } else if (!limit) {
      const recorded = recordV2RecoveryAttempt(
        db,
        audit,
        state.taskId,
        this.#recoveryBudget,
        attempt,
      );
      if (recorded.ok) {
        const wait = change.recoveryWait;
        if (wait) {
          const held = requireTaskHold(state, (flow) =>
            taskFlowFromAnyState.actorFailed(flow, { code: wait.stop.code }),
          );
          return transitionV2Task(db, audit, state.taskId, state.revision, {
            ...change,
            ...held,
          });
        }
        return transitionV2Task(db, audit, state.taskId, state.revision, {
          stage: state.stage,
          ...change,
        });
      }
    }
    if (limit && limit !== taskBudgetHold())
      audit.append("task.recovery-exhausted", "task", state.taskId, {
        ...usage,
        ...attempt,
        exhaustion: limit,
      });
    const code = limit ?? taskBudgetHold();
    const held = requireTaskHold(state, (flow) =>
      taskFlowFromAnyState.holdRecoveryLimit(flow, { code }),
    );
    return transitionV2Task(db, audit, state.taskId, state.revision, {
      ...held,
      reason: code,
    });
  }

  #recoverCheckEnvironmentFailure(
    state: V2Task,
    code: string,
    networkTransient: EnvironmentError["networkTransient"],
    executionId: string,
  ) {
    if (code !== "env-fetch-failed" || !networkTransient) return false;
    const { servfail, connectFailed, idleTimeouts } = networkTransient.evidence;
    return this.#recoverActorFailure(
      state,
      {
        id: executionId,
        code,
        evidence: { servfail, connectFailed, idleTimeouts },
      },
      null,
    );
  }

  #recoverActorFailure(
    state: V2Task,
    failure: StageFailure,
    run: { id: string } | null,
  ) {
    const { store } = this.#options;
    const probe = store.currentConductorExecution?.hostOutageProbe;
    const probeNetworkFailure =
      probe &&
      failure.evidence &&
      classifyStop({ code: failure.code }, 0).kind !== "boundary-violation";
    if (
      !probeNetworkFailure &&
      !(failure.code === "env-fetch-failed" && failure.evidence) &&
      ![
        "actor-failed",
        "host-error",
        "rate-limited",
        "usage-limit",
        "verification-failed",
        "verification-infrastructure",
      ].includes(failure.code)
    )
      return false;
    const hostResponse = !probeNetworkFailure
      ? this.#options.observeHostRecovery?.().usageLimit?.(failure.id)
      : undefined;
    if (!hostResponse && !failure.usageLimited && !failure.evidence)
      return false;
    const now = this.#now();
    const deadlineMs = now + this.#recoveryDeadlineMs;
    this.#finishActiveRecovery(state.taskId);
    const retryFields = { journalAttempt: state.journalAttempt + 1 };
    store.conductorWrite((db, audit) => {
      if (!currentV2TaskForWrite(db, audit, state)) return;
      if (
        !probeNetworkFailure &&
        probe &&
        !this.#finishProbeStage(db, audit, probe, {
          stageFailure: failure.code,
        })
      )
        return;
      if (run)
        finishCheckRun(db, audit, {
          runId: run.id,
          status: "error",
          result: { code: failure.code },
          executionId: failure.id,
        });
      if (probeNetworkFailure) return;
      if (hostResponse || failure.usageLimited) {
        const input: StopInput = {
          code: "rate-limited",
          deadlineMs,
          ...(hostResponse && { hostResponse }),
        };
        const stop = classifyStop(input, now);
        if (
          stop.kind === "recoverable" &&
          retryFields.journalAttempt > MAX_V2_JOURNAL_ATTEMPT
        ) {
          const code = journalAttemptLimitHold();
          const change = requireTaskHold(state, (flow) =>
            taskFlowFromAnyState.holdRecoveryLimit(flow, { code }),
          );
          transitionV2Task(db, audit, state.taskId, state.revision, {
            ...change,
            reason: code,
          });
          return;
        }
        const change = requireTaskHold(state, (flow) =>
          taskFlowFromAnyState.actorFailed(flow, { code: stop.code }),
        );
        transitionV2Task(db, audit, state.taskId, state.revision, {
          ...change,
          reason: stop.code,
          stop,
          ...(stop.kind === "recoverable" && {
            recoveryWait: { startedAtMs: now, stop, retryFields },
          }),
        });
        return;
      }
      const { stageRun, legacyStageRun } = this.#stageRun(db, state);
      const attempts = v2RecoverySnapshot(db, state.taskId)?.attempts ?? [];
      const history = attempts.filter(
        ({ kind }) => kind === "transient-stage-retry",
      );
      const retry = nextRetry(
        {
          stageRetries: history.filter(
            (entry) =>
              entry.stageRun === stageRun || entry.stageRun === legacyStageRun,
          ).length,
          totalWaitMs: history.reduce(
            (total, entry) => total + (entry.waitMs ?? 0),
            0,
          ),
        },
        now,
      );
      const stop =
        retry &&
        classifyStop(
          {
            code: "transient-stage-retry",
            deadlineMs,
            hostResponse: { id: failure.id, retryAtMs: retry.retryAt },
          },
          now,
        );
      const attempt = {
        kind: "transient-stage-retry",
        cause: {
          stage: state.stage,
          target: state.candidateCommit ?? state.taskId,
          evidence: contentDigest(failure.evidence),
        },
        stageRun,
        ...(retry && { waitMs: retry.waitMs }),
      } satisfies RecoveryAttempt;
      if (stop && stop.kind === "recoverable") {
        const recoveryWait: RecoveryWait = {
          startedAtMs: now,
          stop,
          retryFields,
        };
        this.#scheduleRecovery(
          db,
          audit,
          state,
          attempt,
          {
            reason: stop.code,
            recoveryWait,
          },
          () => false,
        );
      } else if (stop) {
        const change = requireTaskHold(state, (flow) =>
          taskFlowFromAnyState.holdRecoveryDeadline(flow, {
            fromWait: false,
          }),
        );
        finishV2RecoveryWait(
          db,
          audit,
          state.taskId,
          {
            startedAtMs: now,
            stop: { code: "transient-stage-retry", deadlineMs },
          },
          now,
          "human",
        );
        transitionV2Task(db, audit, state.taskId, state.revision, {
          ...change,
          reason: change.holdReason,
        });
      } else {
        this.#scheduleRecovery(
          db,
          audit,
          state,
          attempt,
          {
            reason: stageRetryLimitHold(),
          },
          () => true,
        );
      }
    });
    return true;
  }

  async #assess(
    task: Task,
    attempt: Attempt,
    pin: PinnedCandidate,
    rebased?: true,
  ) {
    const { store, scan } = this.#options;
    const changes = await attempt.flow.changes(pin);
    const paths = await assessCandidateScope(
      store,
      task,
      attempt.flow,
      pin,
      changes,
      scan,
      { v2: true, ...(rebased && { rebased }) },
    );
    return { changes, paths };
  }

  #pinCandidate(
    task: Task,
    state: V2Task,
    pin: PinnedCandidate,
    changes: readonly { path: string }[],
  ) {
    if (pin.base !== state.baseMainCommit)
      throw new Error("candidate-mismatch");
    this.#advance(
      task,
      state,
      { type: "candidate-pinned" },
      pinFields(pin),
      (db, audit) => {
        recordFootprint(db, audit, {
          kind: "actual",
          taskId: task.id,
          goalId: task.goalId,
          commit: pin.candidate,
          paths: changes.map(({ path }) => path),
        });
      },
    );
  }

  #holdResolution(state: V2Task, pin: PinnedCandidate, code: string) {
    if (pin.base !== state.baseMainCommit)
      throw new Error("candidate-mismatch");
    const change = requireTaskHold(state, (flow) =>
      taskFlowFromAnyState.holdEnvironmentResolution(flow, { code }),
    );
    return this.#transitionStage(state, {
      ...change,
      reason: change.holdReason,
      ...pinFields(pin),
      patchId: null,
    });
  }

  async #implement(
    task: Task,
    state: V2Task,
    attempt: Attempt,
    tail: IntegrationEvent | undefined,
    turn: ConductorTurn,
    splitVmJobs = false,
  ) {
    const { store } = this.#options;
    const { flow } = attempt;
    const revisionFeedback = this.#revisionFeedback(state, tail);
    const diagnosisFeedback = !tail
      ? store.workflowRead((db) => v2CheckFeedback(db, state))
      : undefined;
    const notes =
      revisionFeedback?.notes ??
      (diagnosisFeedback?.diagnosis ? diagnosisFeedback.notes : undefined);
    if (notes) {
      try {
        await this.#screenFeedback(notes, ...feedbackDataStrings(notes));
      } catch (error) {
        this.#holdFeedback(
          task,
          state,
          "delivery",
          credentialHoldReason(error),
        );
        return;
      }
      const ready = store.conductorWrite((db, audit) => {
        if (
          !this.#canContinue() ||
          v2Task(db, task.id)?.revision !== state.revision
        )
          return false;
        audit.append("task.feedback-authorized", "task", task.id, {
          ...revisionFeedback?.pin,
          round: state.roundTrips,
          notesDigest: contentDigest(notes),
        });
        return true;
      });
      if (!ready) return;
    }
    let resolutionHeld = false;
    let resolutionRejection: ConductorHoldRejected | undefined;
    store.authorizeConductorEffect(!splitVmJobs);
    const worker = await runTaskActor(
      store,
      task,
      "Executor",
      "task",
      flow.workerAgent,
      async (id, observed) => {
        observed.revision = state.roundTrips > 0;
        let pin: PinnedCandidate;
        try {
          pin =
            tail?.kind === "candidate.created" && !revisionFeedback
              ? await flow.currentCandidate!()
              : await flow.worker(
                  id,
                  tail !== undefined,
                  observed,
                  revisionFeedback,
                  diagnosisFeedback?.diagnosis && notes
                    ? { notes, previous: diagnosisFeedback.previous }
                    : undefined,
                );
        } catch (error) {
          if (error instanceof WorkerCheckpointSaved) return { value: null };
          throw error;
        }
        store.assertConductorExecutionCurrent();
        let { changes, paths } = await this.#assess(task, attempt, pin);
        if (!paths.length && flow.resolve && this.#canContinue()) {
          try {
            store.authorizeConductorEffect();
            await flow.resolve(id);
          } catch (error) {
            if (splitVmJobs && error instanceof ConfigError) {
              // Retain the durable Worker result before settling the execution.
              const latest = workTail(await attempt.journal.read());
              const configChanged =
                latest?.kind === "candidate.created" &&
                latest.candidate === pin.candidate &&
                latest.digest === pin.digest;
              const interrupted =
                latest?.kind === "environment.resolve-authorized" &&
                !!latest.separateVmJob &&
                latest.run === id &&
                latest.digest === pin.digest;
              if (configChanged || interrupted) {
                try {
                  resolutionHeld = !!this.#holdResolution(
                    state,
                    pin,
                    environmentResolutionHold(interrupted),
                  );
                } catch (holdError) {
                  if (holdError instanceof ConductorHoldRejected)
                    resolutionRejection = holdError;
                  throw holdError;
                }
              }
            }
            throw error;
          }
          const resolved = await flow.currentCandidate!();
          if (
            resolved.candidate !== pin.candidate ||
            resolved.digest !== pin.digest
          ) {
            pin = resolved;
            ({ changes, paths } = await this.#assess(task, attempt, pin));
          }
        }
        const value = { pin, changes };
        if (paths.length) {
          store.authorizeConductorEffect();
          await flow.reject(pin, paths);
          return {
            value,
            code: rejectedCode(paths),
            result: { rejectedPaths: paths },
          };
        }
        return { value };
      },
      { v2: true, ...(splitVmJobs && { executorAdmission: true }) },
    );
    // runTaskActor settles the Worker before returning its failure result.
    if (resolutionRejection) throw resolutionRejection;
    conductorResult(store, worker.failure ? "failed" : undefined);
    if (worker.failure) {
      if (resolutionHeld) return;
      if (worker.failure === "interrupted" && turn.executorVmOutage) {
        const latest = workTail(await attempt.journal.read());
        const resumeRecovery = this.#activeRecovery.has(task.id);
        this.#finishActiveRecovery(task.id);
        this.#waitForHostOutage(
          state,
          turn.executorVmOutage,
          resumeRecovery,
          latest &&
            latest.kind !== "environment.resolve-authorized" &&
            uncertain(latest)
            ? state.journalAttempt + 1
            : state.journalAttempt,
        );
        return;
      }
      if (
        splitVmJobs &&
        (worker.failure === "interrupted" ||
          worker.failure === "executor-prompt-changed" ||
          worker.failure === "workplace-drain-active")
      )
        return;
      if (worker.failure === "stale-task-stage")
        throw new OrchestratorStoreError("stale-task-stage");
      if (worker.failure === "invalid-commit-subject") {
        this.#advance(
          task,
          state,
          { type: "candidate-rejected" },
          this.#freshAttempt(state),
        );
        return;
      }
      await this.#recordActorFailure(
        task,
        state,
        this.#stageFailure(state) ?? {
          id: worker.executionId,
          code: worker.rejectedPaths?.length
            ? rejectedCode(worker.rejectedPaths)
            : worker.failure,
        },
      );
      return;
    }
    if (worker.value === null) {
      await this.#afterCheckpoint(task, state, false);
      return;
    }
    if (!worker.value) throw new Error("missing-v2-candidate");
    if (!this.#canContinue() && flow.resolve) return;
    const { pin, changes } = worker.value;
    const result = workTail(await attempt.journal.read());
    if (
      result?.kind !== "candidate.created" ||
      result.candidate !== pin.candidate ||
      result.digest !== pin.digest
    )
      throw new Error("missing-v2-candidate-evidence");
    this.#pinCandidate(task, state, pin, changes);
  }

  #freshAttempt(state: V2Task): TransitionFields {
    return {
      journalAttempt: state.journalAttempt + 1,
      candidateCommit: null,
      candidateDigest: null,
      patchId: null,
    };
  }

  #runningCheck(taskId: string) {
    return this.#options.store.workflowRead((db) =>
      db
        .query<{ id: string; commit: string; digest: string | null }>(
          `SELECT id, commit_oid AS "commit", check_digest AS digest FROM check_runs
         WHERE task_id = ? AND status = 'running' AND check_name = 'verification'
           AND mode = 'gate'
         ORDER BY rowid DESC LIMIT 1`,
        )
        .get(taskId),
    );
  }

  #interruptStaleCheck(state: V2Task, runId: string, stopped = false) {
    const { store } = this.#options;
    store.interruptStaleConductorCheck(state, runId, stopped);
  }

  #finishCheck(
    task: Task,
    state: V2Task,
    event: ConductorEvent,
    run: { id: string } | null,
    status: CheckStatus,
    result?: unknown,
    executionId?: string,
    fields?: TransitionFields,
    before?: (db: Connection, audit: WorkflowAudit) => void,
  ) {
    this.#advance(
      task,
      state,
      event,
      fields,
      (db, audit) => {
        before?.(db, audit);
        if (run)
          finishCheckRun(db, audit, {
            runId: run.id,
            status,
            ...(result !== undefined && { result }),
            ...(executionId !== undefined && { executionId }),
          });
      },
      run ? { checkRunId: run.id } : {},
    );
  }

  async #recordVerification(
    task: Task,
    state: V2Task,
    event: VerificationResult,
    events: readonly IntegrationEvent[],
    attempt: Attempt,
  ) {
    this.#assertAuthorization(
      state,
      events,
      "verification.authorized",
      event.digest,
    );
    this.#reviewerExecution(task, event.run, "verification");
    const run = this.#runningCheck(task.id);
    if (!run || run.commit !== state.candidateCommit)
      throw new Error("missing-v2-check-run");
    const failure = this.#stageFailure(state);
    if (
      failure?.id === event.run &&
      this.#recoverActorFailure(state, failure, run)
    )
      return;
    const outcome = verificationEvent(event);
    const status =
      outcome.type === "check-passed"
        ? "passed"
        : event.failure === "timed-out"
          ? "timed-out"
          : outcome.type === "check-failed"
            ? "failed"
            : "error";
    let bundle: string | undefined;
    if (outcome.type === "check-failed") {
      try {
        const tail =
          event.notes && attempt.journal.readNote
            ? Buffer.from(
                await attempt.journal.readNote(
                  event.notes,
                  VERIFICATION_NOTE_LIMIT_BYTES,
                ),
              ).toString("utf8")
            : "The host verification suite failed.";
        bundle = await this.#revisionBundle(
          task,
          state,
          {
            failedChecks: [
              {
                name: "verification",
                location: "verification-vm",
                exitCode: null,
                tail,
              },
            ],
          },
          (db, audit) =>
            finishCheckRun(db, audit, {
              runId: run.id,
              status: "error",
              result: { code: "credential-leak" },
            }),
        );
      } finally {
        if (bundle === undefined) this.#interruptStaleCheck(state, run.id);
      }
      if (bundle === undefined) return;
    }
    if (outcome.type === "check-infra") {
      this.#retryCheckInfrastructure(
        state,
        "verification",
        checkSummary(event),
        (db, audit) => {
          finishCheckRun(db, audit, {
            runId: run.id,
            status,
            result: checkSummary(event),
            executionId: event.run,
          });
        },
      );
      return;
    }
    this.#finishCheck(
      task,
      state,
      outcome,
      run,
      status,
      checkSummary(event),
      event.run,
      {
        checkDigest: run.digest ?? state.checkDigest,
      },
      bundle === undefined
        ? undefined
        : (db, audit) =>
            this.#saveFeedback(db, audit, state, bundle, "task.check-feedback"),
    );
  }

  async #check(
    task: Task,
    state: V2Task,
    attempt: Attempt,
    rebased: boolean,
    config: ReturnType<typeof pinnedCheckConfiguration> | undefined,
  ) {
    const { store } = this.#options;
    const execution = store.requireConductorExecution();
    const { flow } = attempt;
    const verify = flow.verify;
    const commit = state.candidateCommit;
    if (!commit) throw new Error("missing-v2-candidate");
    const pin = await flow.currentCandidate!();
    assertPin(state, pin);
    if (rebased) {
      const { changes, paths } = await this.#assess(task, attempt, pin, true);
      if (paths.length) {
        this.#advance(task, state, actorFailed(rejectedCode(paths)));
        return;
      }
      store.conductorWrite((db, audit) => {
        if (v2Task(db, task.id)?.revision === state.revision)
          recordFootprint(db, audit, {
            kind: "actual",
            taskId: task.id,
            goalId: task.goalId,
            commit,
            paths: changes.map(({ path }) => path),
          });
      });
    }
    if (
      config &&
      (config.baseChecks || config.candidateChecks || config.definitionChanged)
    ) {
      await this.#runChecks(task, state, attempt, pin, config);
      return;
    }
    if (!verify) {
      this.#advance(task, state, actorFailed("verification-unconfigured"));
      return;
    }
    if (!this.#canContinue()) return;
    const verificationDigest = this.#options.tasks.readV2VerificationDigest();
    if (
      !verificationDigest ||
      verificationDigest !== this.#plannedVerificationDigest(task.id) ||
      (attempt.verificationDigest &&
        attempt.verificationDigest !== verificationDigest)
    ) {
      this.#advance(task, state, actorFailed("verification-config-changed"));
      return;
    }
    const previous = this.#runningCheck(task.id);
    const runId = store.conductorWrite((db, audit) => {
      if (
        !this.#canContinue() ||
        v2Task(db, task.id)?.revision !== state.revision
      )
        return null;
      if (previous)
        finishCheckRun(db, audit, {
          runId: previous.id,
          status: "interrupted",
        });
      const rerun =
        rebased ||
        !!db
          .query(
            `SELECT 1 FROM check_runs WHERE task_id = ? AND check_name = 'verification'
           AND commit_oid = ? LIMIT 1`,
          )
          .get(task.id, commit);
      const digest = this.#options.readChecks?.()?.digest ?? verificationDigest;
      const id = beginCheckRun(db, audit, {
        taskId: task.id,
        name: "verification",
        location: "verification-vm",
        point: "before-ai-review",
        mode: "gate",
        commit,
        digest,
        rerun,
      });
      audit.append("check.vm-authorized", "task", task.id, {
        runId: id,
        legacyVerification: true,
        base: pin.base,
        head: commit,
        checkDefinitionVersion: digest,
        reviewRuleVersion: store.v2ReviewRulesVersion(task.goalId),
      });
      return id;
    }, execution);
    if (!runId) return;
    let stopped = false;
    try {
      store.authorizeConductorEffect();
      const checked = await runTaskActor(
        store,
        task,
        "Reviewer",
        "verification",
        undefined,
        async (id, observed) => {
          const value = await verify(id, observed);
          const code =
            observed.code ?? (value ? undefined : "verification-failed");
          return { value, ...(code && { code }) };
        },
        { v2: true },
      );
      stopped = checked.stoppedByConductor === true;
      if (stopped) return;
      conductorResult(store, checked.failure ? "failed" : undefined);
      const events = await attempt.journal.read();
      const result = workTail(events);
      if (
        result?.kind === "verification.finished" &&
        (!checked.failure ||
          this.#hasStageResult(state, result, {
            id: checked.executionId,
            code: checked.failure,
          }))
      ) {
        await this.#recordVerification(task, state, result, events, attempt);
        return;
      }
      if (!checked.failure) throw new Error("missing-v2-verification-evidence");
      await this.#recordActorFailure(
        task,
        state,
        this.#stageFailure(state) ?? {
          id: checked.executionId,
          code: checked.failure,
        },
      );
    } finally {
      this.#interruptStaleCheck(state, runId, stopped);
    }
  }

  #revisionFeedback(state: V2Task, tail?: IntegrationEvent) {
    if (
      !state.baseMainCommit ||
      !state.candidateCommit ||
      !state.candidateDigest
    )
      return undefined;
    const pin = {
      base: state.baseMainCommit,
      candidate: state.candidateCommit,
      digest: state.candidateDigest,
    };
    if (
      !tail ||
      (tail.kind !== "candidate.created" &&
        tail.kind !== "review.submitted" &&
        tail.kind !== "verification.finished") ||
      tail.digest !== pin.digest ||
      (tail.kind === "candidate.created" && tail.candidate !== pin.candidate)
    )
      return undefined;
    const { store } = this.#options;
    if (
      this.#lastStageReason(state.taskId, { skipStageRetry: true }) ===
      "environment-resolution-resumed"
    )
      return undefined;
    const notes = store.workflowRead((db) => v2CheckFeedback(db, state))?.notes;
    return notes ? { pin, notes } : undefined;
  }

  async #runChecks(
    task: Task,
    state: V2Task,
    attempt: Attempt,
    pin: PinnedCandidate,
    config: ReturnType<typeof pinnedCheckConfiguration>,
  ) {
    const {
      store,
      checkConfiguration,
      scan = builtInCredentialScanner,
    } = this.#options;
    const conductorExecution = store.requireConductorExecution();
    const { base, candidate: head } = pin;
    const gitDir = checkConfiguration!.gitDir;
    const reviewRuleVersion = store.v2ReviewRulesVersion(state.goalId);
    const approval = await detectCheckApproval(gitDir, base, head, config);
    const binding = {
      base,
      head,
      checkDefinitionVersion: approval.approvalDigest,
      reviewRuleVersion,
    };
    let invalidApprovalId: string | undefined;
    const approved = approval.required
      ? store.workflowRead((db) =>
          v2ApprovedChecks(db, state, (id) => {
            invalidApprovalId = id;
          }),
        )
      : undefined;
    const rebased = approved?.lineage === "rebase" ? approved : undefined;
    let rebaseComparison: CheckApprovalComparison | undefined;
    if (
      rebased &&
      rebased.binding.checkDefinitionVersion !== binding.checkDefinitionVersion
    ) {
      const previous = rebased.binding;
      const paths = await (async () => {
        const previousConfig = pinnedCheckConfiguration(
          checkConfiguration!,
          previous.base,
          previous.head,
        );
        return gradingInputChanges(gitDir, previous.head, head, [
          ...checkApprovalInputPatterns(previousConfig),
          ...checkApprovalInputPatterns(config),
          ...(previousConfig.configVersion !== config.configVersion
            ? [CHECK_DEFINITION_FILE]
            : []),
        ]);
      })().catch(() => undefined);
      rebaseComparison = await checkApprovalComparison(
        gitDir,
        head,
        {
          approvalId: rebased.approvalId,
          previousHead: previous.head,
          previousDigest: previous.checkDefinitionVersion,
          currentDigest: binding.checkDefinitionVersion,
          reason: "approval-subject-changed",
        },
        paths ?? [],
        paths === undefined,
      );
    }
    if (
      approval.required &&
      (rebaseComparison ||
        (rebased && rebased.binding.reviewRuleVersion !== reviewRuleVersion) ||
        (!rebased &&
          (!approved ||
            !matchesCheckApprovalBinding(approved.binding, binding))))
    ) {
      await this.#requestCheckApproval(
        task,
        state,
        config,
        approval,
        binding,
        rebaseComparison,
        invalidApprovalId,
      );
      return;
    }
    if (rebased) {
      if (!this.#canContinue()) return;
      const authorized = store.workflowWrite((db, audit) => {
        if (
          v2Task(db, task.id)?.revision !== state.revision ||
          v2ApprovedChecks(db, state)?.approvalId !== rebased.approvalId ||
          store.v2ReviewRulesVersion(state.goalId) !== reviewRuleVersion
        )
          return false;
        const evidence = {
          ...binding,
          approvalId: rebased.approvalId,
          previousBase: rebased.binding.base,
          previousHead: rebased.binding.head,
          previousDigest: rebased.binding.checkDefinitionVersion,
          currentDigest: binding.checkDefinitionVersion,
        };
        if (
          !db
            .query(
              `SELECT 1 FROM events WHERE subject_kind = 'task' AND subject_id = ?
           AND kind = 'task.check-approval-carried'
           AND json_extract(data, '$.approvalId') = ?
           AND json_extract(data, '$.head') = ?`,
            )
            .get(task.id, rebased.approvalId, head)
        )
          audit.append(
            "task.check-approval-carried",
            "task",
            task.id,
            evidence,
          );
        return true;
      }, conductorExecution);
      if (!authorized) return;
    }
    const checks = approval.required
      ? config.candidateChecks
      : config.baseChecks;
    if (!checks) {
      this.#advance(task, state, actorFailed("no-gates"));
      return;
    }
    const current = () => {
      store.requireConductorExecution(conductorExecution);
      return (
        this.#canContinue() &&
        store.v2Task(task.id)?.revision === state.revision &&
        !store.v2GoalDiscardRequested(state.goalId)
      );
    };
    const execution = attempt.flow.v2HostChecks;
    const hostPlan = await planV2HostChecks(
      store,
      state,
      binding,
      checks,
      execution,
      gitDir,
    );
    const bindingCurrent = () => {
      if (!current()) return false;
      try {
        return (
          store.v2ReviewRulesVersion(state.goalId) === reviewRuleVersion &&
          pinnedCheckConfiguration(checkConfiguration!, base, head)
            .configVersion === config.configVersion &&
          hostPlan.skipsCurrent()
        );
      } catch {
        // The next Check pass handles an invalid or unreadable configuration.
        return false;
      }
    };
    let hostInputs:
      Awaited<ReturnType<NonNullable<typeof hostPlan.pin>>> | undefined;
    if (hostPlan.required.length && hostPlan.pin) {
      if (!bindingCurrent()) return;
      if (checks.profile && execution?.prepareEnvironment) {
        try {
          store.authorizeConductorEffect(true, conductorExecution);
          await execution.prepareEnvironment(head, checks.profile, () => {
            store.requireConductorExecution(conductorExecution);
            if (!bindingCurrent()) throw new CheckStartCancelled();
            store.assertConductorExecutionCurrent(conductorExecution);
          });
        } catch (error) {
          if (
            error instanceof StaleConductorExecution ||
            error instanceof HostAuditError ||
            error instanceof OrchestratorStoreError
          )
            throw error;
          if (!bindingCurrent() || error instanceof CheckStartCancelled) return;
          if (!(error instanceof EnvironmentError)) {
            this.#retryCheckInfrastructure(
              state,
              "environment",
              "runner-error",
            );
          } else if (
            error.code === "env-lock-mismatch" ||
            error.code === "env-output-collision"
          ) {
            await this.#recordCheckFeedback(task, state, [
              {
                name: "environment",
                location: "verification-vm",
                exitCode: 1,
                tail:
                  error.code === "env-lock-mismatch"
                    ? environmentLockMismatchNote
                    : environmentOutputCollisionNote,
              },
            ]);
          } else if (
            !this.#recoverCheckEnvironmentFailure(
              state,
              error.code,
              error.networkTransient,
              conductorExecution.id,
            )
          ) {
            this.#advance(task, state, actorFailed(error.code));
          }
          return;
        }
      }
      if (!bindingCurrent()) return;
      try {
        hostInputs = await hostPlan.pin();
      } catch (error) {
        if (!bindingCurrent()) return;
        const code =
          error instanceof EnvironmentError && error.code === "env-missing"
            ? execution?.prepareEnvironment
              ? "env-missing"
              : "host-check-env-missing"
            : "approval-inputs-unavailable";
        this.#advance(task, state, actorFailed(code));
        return;
      }
      if (!bindingCurrent()) return;
    }
    if (!current()) return;
    const hostAuthorization =
      hostInputs &&
      store.v2HostCheckAuthorization(state, binding, hostInputs.request.pin);
    if (hostInputs && !hostAuthorization) {
      await this.#requestHostCheck(
        task,
        state,
        hostInputs.request,
        bindingCurrent,
      );
      return;
    }
    const skipBlocked = await recordV2HostSkips(
      store,
      state,
      binding,
      gitDir,
      hostPlan,
      scan,
      current,
      conductorExecution,
    );
    if (skipBlocked) {
      this.#holdFeedback(task, state, skipBlocked, skipBlocked);
      return;
    }
    const runner = attempt.flow.verificationCheckRunner;
    if (!runner) throw new Error("missing-v2-check-runner");
    const recover = store.conductorWrite((db, audit) => {
      if (
        !this.#canContinue() ||
        v2Task(db, task.id)?.revision !== state.revision
      )
        return false;
      for (const { id } of db
        .query<{ id: string }>(
          `SELECT id FROM check_runs WHERE task_id = ? AND status = 'running' AND location <> 'host'
           AND NOT EXISTS (SELECT 1 FROM events e WHERE e.kind = 'check.advisory-attempt'
             AND e.subject_id = check_runs.task_id AND json_extract(e.data, '$.runId') = check_runs.id)`,
        )
        .all(task.id)) {
        finishCheckRun(db, audit, { runId: id, status: "interrupted" });
      }
      return true;
    });
    if (!recover) return;
    let configAtStart = config;
    let rulesAtStart = reviewRuleVersion;
    let flakyRecovery: { id: string; startedAt: number } | undefined;
    let activeRunId: string | undefined;
    let result;
    try {
      let changes: readonly ChangedPath[] | undefined;
      if (
        checks.definitions.some(
          ({ where, mode, triggers }) =>
            where !== "host" && mode === "gate" && triggers !== undefined,
        )
      ) {
        try {
          changes = await execution?.git.candidateChanges(base, head);
        } catch {
          // An unavailable diff leaves every VM Check eligible to run.
        }
      }
      result = await new CheckRunner(runner, this.#checkSlots).run({
        taskId: task.id,
        gitDir,
        checks: {
          ...checks,
          definitions: checks.definitions.filter(
            ({ where, mode }) => where !== "host" && mode === "gate",
          ),
        },
        commit: head,
        point: "before-ai-review",
        changes,
        bindingDigest: contentDigest(binding),
        scan,
        serial: true,
        recorder: {
          start: (run: CheckRunStart) => {
            if (!this.#canContinue()) throw new CheckStartCancelled();
            const runsInVm = run.location === "verification-vm" && !run.skipped;
            if (runsInVm)
              configAtStart = pinnedCheckConfiguration(
                checkConfiguration!,
                base,
                head,
              );
            const chargeRetry =
              runsInVm && run.rerun && !conductorExecution.hostOutageProbe;
            if (chargeRetry) this.#chargeRecovery(state.taskId);
            const runId = store.conductorWrite((db, audit) => {
              if (
                !this.#canContinue() ||
                v2Task(db, task.id)?.revision !== state.revision
              )
                return null;
              if (runsInVm) {
                rulesAtStart = store.v2ReviewRulesVersion(state.goalId);
                if (
                  rulesAtStart !== reviewRuleVersion ||
                  configAtStart.configVersion !== config.configVersion
                )
                  return null;
              }
              if (chargeRetry) {
                const result = recordV2RecoveryAttempt(
                  db,
                  audit,
                  task.id,
                  this.#recoveryBudget,
                  {
                    kind: "flaky-check-retry",
                    cause: {
                      stage: state.stage,
                      target: run.name,
                      evidence: contentDigest([run.digest, run.retryOf]),
                    },
                  },
                );
                if (!result.ok) {
                  const code = taskBudgetHold();
                  const change = requireTaskHold(state, (flow) =>
                    taskFlowFromAnyState.holdRecoveryLimit(flow, { code }),
                  );
                  this.#applyDirectStageChange(db, audit, state, {
                    ...change,
                    reason: code,
                  });
                  return null;
                }
              }
              const rerun =
                run.rerun ||
                !!db
                  .query(
                    `SELECT 1 FROM check_runs WHERE task_id = ? AND check_name = ?
            AND point = ? AND commit_oid = ? AND status <> 'skipped' LIMIT 1`,
                  )
                  .get(task.id, run.name, run.point, head);
              const id = beginCheckRun(db, audit, {
                ...run,
                taskId: task.id,
                rerun,
              });
              if (runsInVm)
                audit.append("check.vm-authorized", "task", task.id, {
                  runId: id,
                  ...binding,
                });
              return id;
            }, conductorExecution);
            if (!runId) {
              if (store.v2Task(task.id)?.holdReason === taskBudgetHold())
                throw new CheckRecoveryExhausted();
              throw new CheckStartCancelled();
            }
            if (chargeRetry && !this.#activeRecovery.has(task.id))
              flakyRecovery = { id: runId, startedAt: this.#durationNow() };
            activeRunId = runId;
            return runId;
          },
          finish: (id, status, result) => {
            if (
              result &&
              typeof result === "object" &&
              "code" in result &&
              (result.code === "credential-leak" ||
                result.code === "scan-incomplete")
            )
              recordConductorBoundary(store, result.code);
            conductorResult(store);
            const finished = store.conductorWrite((db, audit) => {
              if (!finishCheckRun(db, audit, { runId: id, status, result }))
                return false;
              if (flakyRecovery?.id === id) {
                const durationMs = Math.floor(
                  this.#durationNow() - flakyRecovery.startedAt,
                );
                if (durationMs > 0)
                  recordV2RecoveryDuration(db, audit, state, durationMs);
                flakyRecovery = undefined;
              }
              return true;
            }, conductorExecution);
            if (!finished && status === "skipped") return false;
            activeRunId = undefined;
            return finished;
          },
        },
      });
    } catch (error) {
      if (activeRunId)
        this.#interruptStaleCheck(
          state,
          activeRunId,
          conductorExecution.abort.signal.aborted,
        );
      if (error instanceof StaleConductorExecution) throw error;
      if (error instanceof CheckRecoveryExhausted) return;
      if (error instanceof CheckSkipEvidenceError) {
        this.#holdFeedback(task, state, error.code, error.code);
        return;
      }
      if (error instanceof CandidateCheckDeclarationError) {
        await this.#recordCheckFeedback(task, state, [
          `Invalid candidate Check declaration. ${error.message}`,
        ]);
        return;
      }
      if (error instanceof BaseCheckConfigurationError) {
        if (this.#canContinue())
          this.#advance(
            task,
            state,
            actorFailed(error.message),
            {},
            (_, audit) =>
              audit.append(
                "task.check-config-invalid",
                "task",
                task.id,
                checkConfigProblem(error),
              ),
          );
        return;
      }
      if (!(error instanceof CheckStartCancelled)) throw error;
      if (
        !this.#canContinue() ||
        store.v2Task(task.id)?.revision !== state.revision
      )
        return;
      const currentApproval = await detectCheckApproval(
        gitDir,
        base,
        head,
        configAtStart,
      );
      if (approval.required || currentApproval.required)
        await this.#requestCheckApproval(
          task,
          state,
          configAtStart,
          currentApproval,
          {
            base,
            head,
            checkDefinitionVersion: currentApproval.approvalDigest,
            reviewRuleVersion: rulesAtStart,
          },
        );
      return;
    }
    if (!this.#canContinue()) return;
    const boundary = result.gateRuns.find(
      (run) => run.classification === "boundary-violation",
    );
    if (boundary) {
      this.#holdFeedback(
        task,
        state,
        boundary.result.code,
        boundary.result.code,
      );
      return;
    }
    const lastGate = [
      ...new Map(result.gateRuns.map((run) => [run.name, run])).values(),
    ];
    const infrastructure = lastGate.filter(
      (run) => run.classification === "infrastructure",
    );
    const deterministic = infrastructure.find(
      ({ result: { code } }) =>
        code === "command-not-found" || code === "env-unavailable",
    )?.result;
    if (deterministic) {
      const environmentFailure = deterministic.environmentFailure;
      const reason =
        deterministic.code === "command-not-found"
          ? "check-command-not-found"
          : environmentFailure?.startsWith("env-") &&
              classifyStop({ code: environmentFailure }, 0).code ===
                environmentFailure
            ? environmentFailure
            : "env-missing";
      if (
        !this.#recoverCheckEnvironmentFailure(
          state,
          reason,
          deterministic.networkTransient,
          conductorExecution.id,
        )
      )
        this.#advance(task, state, actorFailed(reason));
      return;
    }
    if (infrastructure.length) {
      this.#retryCheckInfrastructure(
        state,
        infrastructure.map(({ name }) => name).join(", "),
        infrastructure.map(
          ({ result: { code, exitCode, gradingInputDigest } }) => ({
            code,
            exitCode,
            gradingInputDigest,
          }),
        ),
      );
      return;
    }
    if (result.status === "fail") {
      await this.#recordCheckFeedback(
        task,
        state,
        lastGate
          .filter((run) => run.status !== "passed")
          .map(({ name, location, result }) => ({
            name,
            location,
            exitCode: result.exitCode,
            tail: result.lastLines.join("\n"),
          })),
      );
      return;
    }
    let hostGates: { name: string; runId: string }[] = [];
    if (hostInputs && hostAuthorization && execution) {
      const archiveMismatch = lastGate.some(
        ({ status, result }) =>
          status === "passed" &&
          result.environmentArchiveDigest != null &&
          result.environmentArchiveDigest !== hostInputs.archive,
      );
      const host = archiveMismatch
        ? { status: "drift" as const, archiveChanged: true }
        : await runV2HostChecks({
            store,
            state,
            binding,
            gitDir,
            checks,
            plan: hostPlan,
            ...hostInputs,
            authorization: hostAuthorization,
            execution,
            conductorExecution,
            scan,
            current: bindingCurrent,
            ...(this.#options.canStartWork && {
              canStart: this.#options.canStartWork,
            }),
          });
      if (host.status === "paused" || host.status === "blocked" || !current())
        return;
      if (host.status === "boundary") {
        this.#holdFeedback(task, state, host.reason, host.reason);
        return;
      }
      if (host.status === "fail") {
        await this.#recordCheckFeedback(task, state, [host.feedback]);
        return;
      }
      if (host.status === "stale" || !bindingCurrent()) {
        this.#advance(task, state, { type: "check-approved" });
        return;
      }
      if (host.status === "drift") {
        const latest = await planV2HostChecks(
          store,
          state,
          binding,
          checks,
          execution,
          gitDir,
        ).catch(() => undefined);
        if (latest && !latest.required.length) {
          this.#advance(task, state, { type: "check-approved" });
        } else {
          const updated = await latest?.pin?.().catch(() => undefined);
          const request = updated?.request ?? {
            ...hostInputs.request,
            previousPinUnavailable: true as const,
          };
          if (
            host.archiveChanged &&
            request.pin.digest === hostInputs.request.pin.digest
          ) {
            this.#advance(
              task,
              state,
              actorFailed("host-check-inputs-unavailable"),
            );
            return;
          }
          await this.#requestHostCheck(task, state, request, bindingCurrent);
        }
        return;
      }
      hostGates = host.gates;
    }
    const skippedGates = [
      ...result.skippedRuns.filter(
        ({ mode, code }) => mode === "gate" && code === "no-trigger",
      ),
      ...hostPlan.skipped,
    ].map(({ name }) => name);
    if (!bindingCurrent()) {
      if (current()) this.#advance(task, state, { type: "check-approved" });
      return;
    }
    if (!lastGate.length && !hostGates.length) {
      this.#advance(
        task,
        state,
        actorFailed(skippedGates.length ? "gates-skipped" : "no-gates"),
      );
      return;
    }
    this.#advance(
      task,
      state,
      { type: "check-passed" },
      { checkDigest: approval.approvalDigest },
      (db, audit) => {
        saveV2CheckEvidence(db, task.id, state.revision + 1, "feedback", {
          hostCheckRunIds: hostGates.map(({ runId }) => runId),
          candidate: head,
          digest: pin.digest,
        });
        for (const check of checks.definitions) {
          if (
            check.mode !== "advisory" ||
            check.where !== "verification-vm" ||
            !check.when.includes("before-ai-review")
          )
            continue;
          audit.append("check.advisory-queued", "task", task.id, {
            name: check.name,
            definition: contentDigest([checks.profile ?? "base", check]),
            configVersion: config.configVersion,
            binding,
            candidateDigest: pin.digest,
          });
        }
        audit.append("task.checks-passed", "task", task.id, {
          ...binding,
          configVersion: config.configVersion,
          approvalRequired: approval.required,
          gates: [...lastGate, ...hostGates].map(({ name }) => name),
          ...(skippedGates.length && { skippedGates }),
          ...(hostGates.length && {
            hostCheckRuns: hostGates.map(({ runId }) => runId),
          }),
        });
      },
    );
  }

  async #requestHostCheck(
    task: Task,
    state: V2Task,
    request: V2HostCheckRequest,
    current: () => boolean,
  ) {
    if (!current()) return;
    const evidence = JSON.stringify(request);
    if (Buffer.byteLength(evidence) > maxCheckEvidenceBytes) {
      this.#advance(task, state, actorFailed("approval-inputs-unavailable"));
      return;
    }
    try {
      await screenHostCheckEvidence(
        this.#options.scan ?? builtInCredentialScanner,
        evidence,
      );
      if (request.rebaseComparison?.patch)
        await screenHostCheckEvidence(
          this.#options.scan ?? builtInCredentialScanner,
          request.rebaseComparison.patch,
        );
    } catch (error) {
      if (current())
        this.#advance(task, state, actorFailed(credentialHoldReason(error)));
      return;
    }
    if (!current()) return;
    this.#advance(
      task,
      state,
      actorFailed("host-check-required"),
      {},
      (db, audit) => saveV2HostCheckRequest(db, audit, state, request),
    );
  }

  async #requestCheckApproval(
    task: Task,
    state: V2Task,
    config: ReturnType<typeof pinnedCheckConfiguration>,
    approval: Awaited<ReturnType<typeof detectCheckApproval>>,
    binding: CheckApprovalBinding,
    rebaseComparison?: CheckApprovalComparison,
    invalidApprovalId?: string,
  ) {
    const { checkConfiguration, scan = builtInCredentialScanner } =
      this.#options;
    const { base, head } = binding;
    const gitDir = checkConfiguration!.gitDir;
    const inputsChanged = [];
    let bytes = 0;
    for (const path of approval.inputsChanged) {
      bytes += Buffer.byteLength(JSON.stringify(path)) + 1;
      if (bytes > 64 * 1024) break;
      inputsChanged.push(path);
    }
    const patch =
      inputsChanged.length &&
      inputsChanged.length === approval.inputsChanged.length
        ? await gradingInputPatch(gitDir, base, head, inputsChanged)
        : null;
    const inputPatch = patch?.toString("utf8") ?? null;
    const patchFits =
      inputPatch !== null &&
      Buffer.byteLength(JSON.stringify(inputPatch)) <= 32 * 1024;
    const diff = {
      definitionDiff: config.definitionDiff,
      inputsChanged,
      inputsOmitted: approval.inputsChanged.length - inputsChanged.length,
      inputPatch: patchFits ? inputPatch : null,
      inputPatchOmitted: approval.inputsChanged.length > 0 && !patchFits,
      ...(rebaseComparison && { rebaseComparison }),
    };
    try {
      const json = JSON.stringify({
        ...diff,
        inputsChanged: approval.inputsChanged,
      });
      const previousPatch = rebaseComparison?.patch ?? "";
      await builtInCredentialScanner(json, patch ?? "", previousPatch);
      if (scan !== builtInCredentialScanner)
        await scan(json, patch ?? "", previousPatch);
    } catch (error) {
      this.#advance(task, state, actorFailed(credentialHoldReason(error)));
      return;
    }
    if (!this.#canContinue()) return;
    this.#advance(
      task,
      state,
      actorFailed("check-approval-required"),
      {},
      (db, audit) => {
        const revision = state.revision + 1;
        const request = {
          ...binding,
          revision,
          configVersion: config.configVersion,
        };
        const evidence = boundV2CheckApprovalRequest(
          { ...request, ...diff },
          approval.inputsChanged,
        );
        if (rebaseComparison)
          audit.append("task.check-approval-lapsed", "task", task.id, {
            ...binding,
            ...checkApprovalComparisonAudit(rebaseComparison),
          });
        else if (invalidApprovalId)
          audit.append("task.check-approval-lapsed", "task", task.id, {
            ...binding,
            approvalId: invalidApprovalId,
            reason: "approval-binding-invalid",
          });
        audit.append("task.check-approval-required", "task", task.id, {
          ...request,
          diffDigest: contentDigest({
            ...diff,
            inputsChanged: approval.inputsChanged,
          }),
        });
        saveV2CheckEvidence(db, task.id, revision, "approval", evidence);
      },
    );
  }

  async #recordCheckFeedback(
    task: Task,
    state: V2Task,
    failedChecks: readonly (FailedCheckSummary | string)[],
  ) {
    const bundle = await this.#revisionBundle(task, state, {
      failedChecks: failedChecks.map((check) =>
        typeof check === "string"
          ? {
              name: "check-configuration",
              location: "verification-vm",
              exitCode: null,
              tail: check,
            }
          : check,
      ),
    });
    if (bundle === undefined || !this.#canContinue()) return;
    this.#advance(task, state, { type: "check-failed" }, {}, (db, audit) => {
      this.#saveFeedback(db, audit, state, bundle, "task.check-feedback");
    });
  }

  async #screenFeedback(...sources: string[]) {
    const { scan = builtInCredentialScanner } = this.#options;
    await builtInCredentialScanner(...sources);
    if (scan !== builtInCredentialScanner) await scan(...sources);
  }

  #holdFeedback(
    task: Task,
    state: V2Task,
    phase: string,
    reason: string,
    before?: (db: Connection, audit: WorkflowAudit) => void,
  ) {
    this.#advance(task, state, actorFailed(reason), {}, (db, audit) => {
      before?.(db, audit);
      audit.append("task.feedback-withheld", "task", task.id, {
        phase,
        reason,
      });
    });
  }

  async #revisionBundle(
    task: Task,
    state: V2Task,
    feedback: Omit<FeedbackBundleInput, "round" | "roundLimit">,
    beforeHold?: (db: Connection, audit: WorkflowAudit) => void,
  ) {
    const round = state.roundTrips + 1;
    const roundLimit = taskRoundLimit(task.content.budgets.maxRetries);
    const bundle =
      round <= roundLimit
        ? buildFeedbackBundle({ ...feedback, round, roundLimit })
        : "";
    try {
      await this.#screenFeedback(
        bundle,
        feedback.review?.notes ?? "",
        ...(feedback.pendingAdvisoryChecks ?? []),
        ...[
          ...feedback.failedChecks,
          ...(feedback.advisoryChecks ?? []),
        ].flatMap(({ name, tail }) => [name, tail ?? ""]),
      );
      return bundle;
    } catch (error) {
      this.#holdFeedback(
        task,
        state,
        "capture",
        credentialHoldReason(error),
        beforeHold,
      );
      return undefined;
    }
  }

  #saveFeedback(
    db: Connection,
    audit: WorkflowAudit,
    state: V2Task,
    notes: string,
    kind: "task.check-feedback" | "task.review-feedback",
    executionId?: string,
    criterionOverride?: { id: string; evidence: string },
  ) {
    if (!notes) return;
    const revision = state.revision + 1;
    audit.append(kind, "task", state.taskId, {
      revision,
      candidate: state.candidateCommit,
      notesDigest: contentDigest(notes),
      ...(executionId && { executionId }),
      ...(criterionOverride && {
        criterionOverrideId: criterionOverride.id,
        reason: criterionOverride.evidence,
      }),
    });
    saveV2CheckEvidence(db, state.taskId, revision, "feedback", {
      notes,
      candidate: state.candidateCommit,
      digest: state.candidateDigest,
    });
  }

  #reviewerExecution(task: Task, id: string, mode: "verification" | "review") {
    const execution = this.#options.store.getExecution(id);
    if (
      execution?.taskId !== task.id ||
      execution.mode !== mode ||
      execution.actor !== "Reviewer" ||
      execution.requestedBy.kind !== "host"
    )
      throw new Error("missing-v2-reviewer-execution");
    return execution;
  }

  #assertAuthorization(
    state: V2Task,
    events: readonly IntegrationEvent[],
    kind: "verification.authorized" | "review.authorized",
    digest: string,
  ) {
    const authorization = events.findLast(
      (entry): entry is Extract<IntegrationEvent, { kind: typeof kind }> =>
        entry.kind === kind,
    );
    if (!authorization || authorization.digest !== digest)
      throw new Error("candidate-mismatch");
    assertPin(state, authorization);
    return authorization;
  }

  async #recordReview(
    task: Task,
    state: V2Task,
    attempt: Attempt,
    result: Extract<IntegrationEvent, { kind: "review.submitted" }>,
    events: readonly IntegrationEvent[],
  ) {
    const authorization = this.#assertAuthorization(
      state,
      events,
      "review.authorized",
      result.digest,
    );
    if (
      authorization.kind !== "review.authorized" ||
      !matchesAuthorizedPrDigests(authorization, result)
    )
      throw new Error("candidate-mismatch");
    const execution = this.#reviewerExecution(task, result.run, "review");
    if (this.#options.store.currentConductorExecution?.hostOutageProbe) {
      const failure = this.#stageFailure(state);
      if (
        failure?.id === result.run &&
        failure.evidence &&
        this.#recoverActorFailure(state, failure, null)
      )
        return;
    }
    const evidence = execution.result;
    const code =
      evidence && typeof evidence === "object" && "code" in evidence
        ? evidence.code
        : undefined;
    if (
      typeof code === "string" &&
      code !== "interrupted" &&
      !(code === "review-concern" && result.review === "concern")
    ) {
      this.#advance(task, state, actorFailed(code));
      return;
    }
    if (result.review === "pass") {
      const pin = await attempt.flow.currentCandidate!();
      assertPin(state, pin);
      const patchId = await attempt.patchId(pin);
      this.#advance(
        task,
        state,
        { type: "review-pass" },
        { ...pinFields(pin), patchId },
        (_db, audit) =>
          audit.append("task.ai-review-passed", "task", task.id, {
            run: result.run,
            ...(result.prContentDigest && {
              prContentDigest: result.prContentDigest,
            }),
            ...(result.prDescriptionDigest && {
              prDescriptionDigest: result.prDescriptionDigest,
            }),
            base: pin.base,
            head: pin.candidate,
            journalAttempt: state.journalAttempt,
          }),
      );
      return;
    }
    if (result.review !== "revise") {
      this.#advance(task, state, { type: "review-concern" }, {}, undefined, {
        reviewConcernId: result.run,
      });
      return;
    }
    const noted = events[events.lastIndexOf(result) - 1];
    const notes =
      attempt.journal.readNote &&
      noted?.kind === "review.noted" &&
      noted.run === result.run
        ? Buffer.from(await attempt.journal.readNote(noted.notes)).toString(
            "utf8",
          )
        : undefined;
    const advisory = this.#options.store.workflowRead((db) => ({
      advisoryChecks: v2AdvisoryChecks(db, state),
      pendingAdvisoryChecks: pendingAdvisoryCheckNames(db, task.id),
    }));
    const bundle = await this.#revisionBundle(task, state, {
      failedChecks: [],
      review: {
        review: "revise",
        ...(notes !== undefined && { notes }),
        ...(result.override === "criterion-unmet" && {
          criterionOverride: true,
        }),
      },
      ...advisory,
    });
    if (bundle === undefined || !this.#canContinue()) return;
    const criterionId = result.unmetCriterionIds?.[0];
    const firstLine = notes?.split("\n", 1)[0];
    const prefix = `${criterionId} unmet: `;
    const criterionOverride =
      result.override === "criterion-unmet" &&
      criterionId &&
      firstLine?.startsWith(prefix)
        ? { id: criterionId, evidence: firstLine.slice(prefix.length) }
        : undefined;
    this.#advance(task, state, { type: "review-revise" }, {}, (db, audit) => {
      this.#saveFeedback(
        db,
        audit,
        state,
        bundle,
        "task.review-feedback",
        result.run,
        criterionOverride,
      );
    });
  }

  async #review(task: Task, state: V2Task, attempt: Attempt) {
    const { flow } = attempt;
    assertPin(state, await flow.currentCandidate!());
    this.#options.store.authorizeConductorEffect();
    const reviewed = await runTaskActor(
      this.#options.store,
      task,
      "Reviewer",
      "review",
      flow.reviewerAgent,
      async (id, observed) => {
        const value = await flow.review(id, observed);
        const { base, candidate, digest, review } = value;
        if (review === "concern") {
          const sources = reviewConcernSources(value.notes, value.rawAnswer);
          try {
            if (sources.length) await this.#screenFeedback(...sources);
          } catch (error) {
            throw new ClaudeRunError(credentialHoldReason(error));
          }
        }
        return {
          value,
          result: {
            pin: { base, candidate, digest },
            review,
            ...(review === "concern" && value.notes && { notes: value.notes }),
            ...(review === "concern" &&
              value.rawAnswer !== undefined && { rawAnswer: value.rawAnswer }),
          },
          ...(review === "concern" && { code: "review-concern" }),
        };
      },
      { v2: true },
    );
    if (reviewed.stoppedByConductor) return;
    conductorResult(
      this.#options.store,
      reviewed.failure ? "failed" : undefined,
    );
    if (reviewed.value) assertPin(state, reviewed.value);
    const events = await attempt.journal.read();
    const result = workTail(events);
    if (
      result?.kind === "review.submitted" &&
      (!reviewed.failure || result.review === "concern")
    ) {
      await this.#recordReview(task, state, attempt, result, events);
      return;
    }
    if (!reviewed.failure) throw new Error("missing-v2-review-evidence");
    await this.#recordActorFailure(
      task,
      state,
      this.#stageFailure(state) ?? {
        id: reviewed.executionId,
        code: reviewed.failure,
      },
    );
  }

  #lastStageReason(taskId: string, options?: { skipStageRetry: true }) {
    return this.#options.store.workflowRead(
      (db) =>
        db
          .query<{ reason: string }>(
            `SELECT json_extract(data, '$.reason') AS reason FROM events
         WHERE subject_kind = 'task' AND subject_id = ?1 AND kind = 'task.stage-changed'
           AND (?2 = 0 OR json_extract(data, '$.reason') NOT IN ('interrupted', 'executor-prompt-changed', 'executor-vm-not-started')
             OR json_extract(data, '$.hold') IS NOT NULL
             OR json_extract(data, '$.from') IS NOT json_extract(data, '$.to'))
         ORDER BY rowid DESC LIMIT 1`,
          )
          .get(taskId, options?.skipStageRetry ? 1 : 0)?.reason,
    );
  }

  async #afterCheckpoint(task: Task, state: V2Task, recovered: boolean) {
    const { checkpoint, pending, retryQuestion } =
      this.#options.store.workflowRead((db) => {
        const checkpoint = v2ExecutorCheckpoint(db, state);
        if (!checkpoint || checkpoint.attempt !== state.journalAttempt)
          throw new Error("missing-v2-checkpoint-evidence");
        const pending = executorQuestion(db, state)?.pending;
        return {
          checkpoint,
          pending,
          retryQuestion:
            !pending &&
            executorQuestionRejection(db, task.id, checkpoint.attempt),
        };
      });
    if (
      pending &&
      this.#options.store.currentConductorExecution?.hostOutageProbe
    ) {
      this.#advance(task, state, { type: "checkpoint-saved" });
    } else if (pending) {
      this.#options.store.transitionConductorTask(task.id, state.revision, {
        stage: state.stage,
        reason: "question-pending",
      });
    } else if (
      !retryQuestion &&
      checkpoint.count >= MAX_EXECUTOR_CHECKPOINTS_PER_ROUND
    )
      this.#advance(task, state, actorFailed("checkpoint-limit"));
    else if (!retryQuestion && recovered)
      await this.#restartInterrupted(task, state);
    else
      this.#continueImplementation(task, state, { type: "checkpoint-saved" });
  }

  async #answerQuestion(
    state: V2Task,
    pending: NonNullable<ReturnType<typeof executorQuestion>>,
    trySlot: ConductorOptions["tryVmJobSlot"],
    outage: HostRecoveryObservations["outage"],
    turn: ConductorTurn,
  ) {
    const { store, askPlanner, scan } = this.#options;
    const taskId = state.taskId;
    const write = <T>(run: (db: Connection, audit: WorkflowAudit) => T) =>
      store.conductorWrite((db, audit) => {
        if (v2Task(db, taskId)?.revision === state.revision)
          return run(db, audit);
      }, turn.execution);
    const escalate = (
      reason: Parameters<typeof escalateQuestion>[4],
      text?: string,
    ) =>
      write((db, audit) =>
        escalateQuestion(db, audit, state, pending.id, reason, text),
      );
    const hold = (db: Connection, audit: WorkflowAudit, code: string) => {
      const change = requireTaskHold(state, (flow) =>
        taskFlowFromAnyState.holdPlannerQuestion(flow, { code }),
      );
      return transitionV2Task(db, audit, taskId, state.revision, {
        ...change,
        reason: code,
      });
    };
    if (pending.reason || pending.started) {
      escalate(pending.reason ?? "planner-interrupted");
      return;
    }
    if (
      store.workflowRead((db) =>
        plannerQuestionAsksHuman(db, pending.question?.basis),
      )
    ) {
      escalate("planner-basis-ask-human");
      return;
    }
    if (!store.prepareGoalHandoffs(state.goalId, turn.execution)) return;
    const note = store.getGoalNote(state.goalId);
    const { question, cause } = pending;
    const { baseMainCommit } = state;
    if (!askPlanner || !note || !question || !cause || !baseMainCommit) {
      escalate("planner-failed");
      return;
    }
    if (outage) {
      this.#waitForHostOutage(state, outage);
      return;
    }
    const executionId = randomUUID();
    const recovery: RecoveryAttempt = {
      kind: pending.reask ? "planner-reask" : "planner-question",
      cause,
      stageRun: executionId,
    };
    const exhausted = (db: Connection) =>
      assessRecoveryBudget(
        this.#recoveryBudget,
        v2RecoverySnapshot(db, taskId) ?? EMPTY_RECOVERY_SNAPSHOT,
      ).exhaustion !== null;
    if (store.workflowRead(exhausted)) {
      write((db, audit) => {
        if (exhausted(db)) {
          recordV2RecoveryAttempt(
            db,
            audit,
            taskId,
            this.#recoveryBudget,
            recovery,
          );
          hold(db, audit, taskBudgetHold());
        }
      });
      return;
    }
    let release: (() => void) | undefined;
    try {
      release = await this.#waitForVmSlot(turn, "base", () =>
        trySlot("base", true),
      );
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      write((db, audit) => hold(db, audit, configurationInvalidHold()));
      return;
    }
    if (!release) return;
    try {
      const authorized = write((db, audit) => {
        const current = executorQuestion(db, state);
        if (
          !this.#canStart() ||
          store.hostCheckJob() ||
          !current?.pending ||
          current.id !== pending.id ||
          current.started
        )
          return false;
        if (plannerQuestionAsksHuman(db, question.basis)) {
          escalateQuestion(
            db,
            audit,
            state,
            pending.id,
            "planner-basis-ask-human",
          );
          return false;
        }
        const budget = recordV2RecoveryAttempt(
          db,
          audit,
          taskId,
          this.#recoveryBudget,
          recovery,
        );
        if (!budget.ok) {
          hold(db, audit, taskBudgetHold());
          return false;
        }
        audit.append("task.question-planner-started", "task", taskId, {
          id: pending.id,
          executionId,
          main: state.baseMainCommit,
          noteVersion: note.version,
          noteDigest: note.digest,
        });
        return true;
      });
      if (!authorized) return;
      const startedAt = this.#durationNow();
      let raw: unknown;
      let repositoryCitations: readonly string[] = [];
      let reason:
        | "scan-incomplete"
        | "credential-leak"
        | "planner-failed"
        | "invalid-answer"
        | undefined;
      try {
        store.authorizeConductorEffect(true, turn.execution);
        const result = await askPlanner({
          taskId,
          executionId,
          main: baseMainCommit,
          note,
          question,
        });
        raw = result.answer;
        repositoryCitations = result.repositoryCitations ?? [];
      } catch (error) {
        if (
          error instanceof StaleConductorExecution ||
          error instanceof HostAuditError ||
          error instanceof OrchestratorStoreError
        )
          throw error;
        reason =
          error instanceof GoalPlannerFailure && error.code === "invalid-answer"
            ? "invalid-answer"
            : error instanceof GoalPlannerFailure &&
                error.code === "scan-incomplete"
              ? "scan-incomplete"
              : error instanceof GoalPlannerFailure &&
                  error.code === "credential-leak"
                ? "credential-leak"
                : "planner-failed";
      } finally {
        store.recordConductorQuestionDuration(
          turn.execution,
          state,
          Math.max(0, Math.floor(this.#durationNow() - startedAt)),
        );
      }
      if (!reason) {
        try {
          const sources = strictSources(raw);
          await builtInCredentialScanner(...sources);
          await scan?.(...sources);
        } catch (error) {
          reason = credentialHoldReason(error);
        }
      }
      if (reason) recordConductorBoundary(store, reason);
      if (reason && reason !== "credential-leak" && !this.#canContinue())
        return;
      conductorResult(store, reason ? "failed" : undefined);
      if (
        store.settleEditedConductorQuestion(turn.execution, (db, audit) => {
          if (reason === "credential-leak")
            hold(db, audit, questionAnswerCredentialHold());
          else
            escalateQuestion(
              db,
              audit,
              state,
              pending.id,
              "planner-context-changed",
            );
        })
      )
        return;
      const parsed = parsePlannerQuestionAnswer(raw);
      write((db, audit) => {
        if (reason === "credential-leak")
          return hold(db, audit, questionAnswerCredentialHold());
        const snapshot =
          v2RecoverySnapshot(db, taskId) ?? EMPTY_RECOVERY_SNAPSHOT;
        if (snapshot.elapsedMs >= this.#recoveryBudget.maxElapsedMs)
          return hold(db, audit, taskBudgetHold());
        if (
          reason ||
          !parsed ||
          (parsed.kind === "answer" &&
            !validPlannerQuestionCitations(note, parsed, repositoryCitations))
        )
          return escalateQuestion(
            db,
            audit,
            state,
            pending.id,
            reason ?? "invalid-answer",
          );
        if (parsed.kind === "escalate")
          return escalateQuestion(
            db,
            audit,
            state,
            pending.id,
            "planner-escalated",
            parsed.text,
          );
        if (plannerQuestionAsksHuman(db, parsed.basis))
          return escalateQuestion(
            db,
            audit,
            state,
            pending.id,
            "planner-basis-ask-human",
          );
        const result = answerExecutorQuestion(
          db,
          audit,
          state,
          pending,
          parsed.text,
          {
            writer: "planner",
            executionId,
            grounding: { basis: parsed.basis, citations: parsed.citations },
          },
        );
        if (!result.ok) {
          if (result.error === "stage-record-rejected") {
            conductorResult(store, "failed");
            return null;
          }
          if (result.error === "credential-leak")
            return hold(db, audit, questionAnswerCredentialHold());
          return escalateQuestion(
            db,
            audit,
            state,
            pending.id,
            "invalid-answer",
          );
        }
        return result.next;
      });
    } finally {
      release();
    }
  }

  #continueImplementation(task: Task, state: V2Task, event: ConductorEvent) {
    this.#advance(task, state, event, {
      journalAttempt: state.journalAttempt + 1,
    });
  }

  async #restartInterrupted(
    task: Task,
    state: V2Task,
    {
      reuseCandidate,
      splitVmJobs,
      keepPinnedStage,
    }: {
      reuseCandidate?:
        | {
            event: Extract<IntegrationEvent, { kind: "candidate.created" }>;
            flow: Attempt["flow"];
          }
        | undefined;
      splitVmJobs?: boolean;
      keepPinnedStage?: true;
    } = {},
  ) {
    const limitReached =
      state.stage === "implement"
        ? this.#options.store.workflowRead((db) => {
            const start = v2ImplementationRoundStart(db, state);
            return !!db
              .query(
                `
            SELECT 1 FROM events WHERE subject_kind = 'task' AND subject_id = ?1
              AND kind = 'task.stage-changed' AND json_extract(data, '$.reason') = 'interrupted'
              AND json_extract(data, '$.revision') > COALESCE((
                SELECT max(json_extract(data, '$.revision')) FROM events
                WHERE subject_kind = 'task' AND subject_id = ?1 AND kind = 'task.stage-changed'
                  AND json_extract(data, '$.reason') IN ('operator-resume', 'environment-resolution-resumed')
                  AND json_extract(data, '$.revision') >= ?2
              ), ?2) LIMIT 1
          `,
              )
              .get(task.id, start);
          })
        : this.#lastStageReason(task.id) === "interrupted";
    if (
      limitReached &&
      splitVmJobs &&
      state.stage === "implement" &&
      reuseCandidate?.flow.resolve
    ) {
      const { event, flow } = reuseCandidate;
      const pin = await flow.currentCandidate!();
      if (pin.candidate !== event.candidate || pin.digest !== event.digest)
        throw new Error("candidate-mismatch");
      this.#holdResolution(state, pin, environmentResolutionHold(true));
      return;
    }
    if (!limitReached && state.stage === "implement" && !reuseCandidate) {
      this.#continueImplementation(task, state, {
        type: "interrupted",
        restartImplementation: true,
      });
      return;
    }
    this.#finishCheck(
      task,
      state,
      {
        type: "interrupted",
        restartImplementation: !reuseCandidate && !keepPinnedStage,
        limitReached,
      },
      this.#runningCheck(task.id),
      "interrupted",
      undefined,
      undefined,
      limitReached || reuseCandidate
        ? {}
        : keepPinnedStage
          ? { journalAttempt: state.journalAttempt + 1 }
          : this.#freshAttempt(state),
    );
  }

  async #recover(
    task: Task,
    state: V2Task,
    attempt: Attempt,
    tail: IntegrationEvent,
    events: readonly IntegrationEvent[],
    resumingPinnedStage: boolean,
    priorFailure: StageFailure | null,
  ) {
    if (
      state.stage === "implement" &&
      tail.kind === "environment.resolve-authorized" &&
      tail.separateVmJob
    ) {
      const pin = await attempt.flow.currentCandidate!();
      if (pin.digest !== tail.digest) throw new Error("candidate-mismatch");
      this.#holdResolution(state, pin, environmentResolutionHold(true));
      return true;
    }
    if (uncertain(tail)) {
      await this.#restartInterrupted(task, state);
      return true;
    }
    const awaitingReviewer =
      state.stage === "check" ||
      (state.stage === "ai-review" &&
        (resumingPinnedStage ||
          this.#options.store.workflowRead((db) =>
            v2CheckGateEvidence(db, state),
          )));
    if (awaitingReviewer && tail.kind === "candidate.created") {
      if (
        tail.candidate !== state.candidateCommit ||
        tail.digest !== state.candidateDigest
      )
        throw new Error("candidate-mismatch");
      return false;
    }
    if (tail.kind === "verification.finished" && state.stage === "check") {
      const runId = this.#runningCheck(task.id)?.id;
      try {
        await this.#recordVerification(task, state, tail, events, attempt);
      } finally {
        if (runId) this.#interruptStaleCheck(state, runId);
      }
      return true;
    }
    if (tail.kind === "review.submitted" && state.stage === "ai-review") {
      await this.#recordReview(task, state, attempt, tail, events);
      return true;
    }
    if (tail.kind === "candidate.created" && state.stage === "implement") {
      if (this.#revisionFeedback(state, tail)) return false;
      const previous = workTail(events.slice(0, events.lastIndexOf(tail)));
      const resolved =
        tail.resolved || previous?.kind === "environment.resolve-authorized";
      if (attempt.flow.resolve && !resolved) return false;
      const pin = await attempt.flow.currentCandidate!();
      const { changes, paths } = await this.#assess(task, attempt, pin);
      if (paths.length) {
        this.#options.store.authorizeConductorEffect();
        await attempt.flow.reject(pin, paths);
        this.#advance(task, state, actorFailed(rejectedCode(paths)));
      } else {
        this.#pinCandidate(task, state, pin, changes);
      }
      return true;
    }
    if (
      tail.kind === "candidate.rejected" ||
      tail.kind === "candidate.preflight-rejected"
    ) {
      const denial = events[events.lastIndexOf(tail) - 1];
      const note =
        denial?.kind === "denied" &&
        denial.reason === "path-violation" &&
        denial.paths;
      const paths =
        note && attempt.journal.readNote
          ? readPathViolations(
              JSON.parse(
                Buffer.from(
                  await attempt.journal.readNote(
                    note,
                    EXECUTOR_PATHS_NOTE_LIMIT_BYTES,
                  ),
                ).toString("utf8"),
              ),
            )
          : undefined;
      this.#finishCheck(
        task,
        state,
        actorFailed(rejectedCode(paths ?? [])),
        this.#runningCheck(task.id),
        "error",
      );
      return true;
    }
    if (tail.kind === "candidate.message-rejected") {
      this.#advance(
        task,
        state,
        { type: "candidate-rejected" },
        this.#freshAttempt(state),
      );
      return true;
    }
    if (tail.kind === "candidate.failed" || tail.kind === "denied") {
      const code =
        tail.kind === "denied"
          ? tail.reason
          : (tail.runtimeCode ?? "candidate-failed");
      this.#advance(task, state, actorFailed(code));
      return true;
    }
    if (tail.kind === "scope.requested") {
      if (tail.status === "invalid") {
        this.#advance(task, state, actorFailed("no-changes"));
      } else {
        if (
          state.stage !== "implement" ||
          !priorFailure ||
          !canRecoverScopeExecution(priorFailure.code)
        )
          throw new Error("invalid-v2-journal-stage");
        await this.#routeScopeRequest(task, state, priorFailure.id, tail, true);
      }
      return true;
    }
    if (
      (state.stage === "implement" &&
        ((tail.kind === "review.submitted" && tail.review === "revise") ||
          (tail.kind === "verification.finished" &&
            verificationEvent(tail).type === "check-failed"))) ||
      (state.stage === "ai-review" &&
        tail.kind === "verification.finished" &&
        tail.review === "pass" &&
        tail.digest === state.candidateDigest)
    )
      return false;
    throw new Error("invalid-v2-journal-stage");
  }
}
