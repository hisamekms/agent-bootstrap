import { HostAuditError } from "../trusted-host.ts";
import { ConfigError } from "../config/messages.ts";
import { GitIntegrationError } from "../git-integration.ts";
import { InstructionLayerError } from "../instruction-layers.ts";
import {
  EXECUTOR_PATHS_NOTE_LIMIT_BYTES,
  IntegrationJournalWriteError,
  type IntegrationEvent,
} from "../integration-journal.ts";
import type { PinnedCandidate } from "../reviewed-integration.ts";
import type { ResolvedChecks } from "./checks.ts";
import type { CredentialScanner } from "./credential-scan.ts";
import { decide, type ConductorEvent } from "./conductor.ts";
import type { ReadCurrentMain } from "./live-base.ts";
import type { NextTaskSource } from "./next-task.ts";
import { readPathViolations } from "./path-violations.ts";
import {
  GoalBranchChangeInProgressError,
  OrchestratorStoreError,
  type Connection,
  type OrchestratorStore,
} from "./store.ts";
import {
  assessCandidateScope,
  runTaskActor,
  taskBranch,
  type V2TaskExecutor,
} from "./tasks.ts";
import {
  beginCheckRun,
  finishCheckRun,
  recordFootprint,
  recordPacing,
  transitionV2Task,
  v2Task,
  type TaskStageFields,
  type V2Task,
  type WorkflowAudit,
} from "./workflow-store.ts";

const BASE_RETRY_MS = 15_000;

type Task = NonNullable<ReturnType<OrchestratorStore["getTask"]>>;
type OpenedAttempt = Awaited<ReturnType<V2TaskExecutor["openV2"]>>;
type Attempt = Pick<OpenedAttempt, "flow" | "patchId"> & {
  journal: Pick<OpenedAttempt["journal"], "read"> &
    Partial<Pick<OpenedAttempt["journal"], "readNote">>;
  verificationDigest?: string;
};
type ConductorTasks = Pick<
  V2TaskExecutor,
  "initializeV2" | "readV2VerificationDigest"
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

interface ConductorOptions {
  store: OrchestratorStore;
  tasks: ConductorTasks;
  currentMain: ReadCurrentMain;
  scan?: CredentialScanner | undefined;
  tryVmJobSlot: () => (() => void) | undefined;
  canContinue?: () => boolean;
  nextTask?: NextTaskSource;
  readChecks?:
    | (() => Pick<ResolvedChecks, "digest" | "protectedPaths"> | null)
    | undefined;
  clock?: () => number;
  onTaskError?: (taskId: string, code: string) => void;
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

export class Conductor {
  #pending: Promise<boolean> | undefined;

  readonly #options: ConductorOptions;

  constructor(options: ConductorOptions) {
    this.#options = options;
    const { store, tasks, nextTask } = options;
    if (store.hasV2Workflow() && !tasks.readV2VerificationDigest())
      throw new ConfigError(
        "verification",
        "Workflow v2 requires a verification suite.",
        "Configure verification before starting the v2 workflow.",
      );
    if (nextTask) store.configureNextTaskSource(nextTask);
  }

  tick(): Promise<boolean> {
    this.#pending ??= this.#tick()
      .catch((error: unknown) => {
        if (error instanceof GoalBranchChangeInProgressError) return false;
        throw error;
      })
      .finally(() => {
        this.#pending = undefined;
      });
    return this.#pending;
  }

  async #tick() {
    const {
      store,
      clock = Date.now,
      onTaskError,
      tryVmJobSlot,
    } = this.#options;
    let transitioned = false;
    let usedVmSlot = false;
    while (!usedVmSlot && this.#canContinue()) {
      const scheduled =
        store.nextStartableV2Task() ??
        store.nextRetryableV2Plan(
          new Date(clock() - BASE_RETRY_MS).toISOString(),
        );
      if (!scheduled) break;
      const { taskId, revision } = scheduled;
      try {
        const task = store.getTask(taskId);
        if (!task) throw new Error("missing-v2-task");
        await this.#tickTask(task, scheduled, () => {
          const release = tryVmJobSlot();
          usedVmSlot = release !== undefined;
          return release;
        });
      } catch (error) {
        if (error instanceof GoalBranchChangeInProgressError) throw error;
        const code = conductorErrorCode(error);
        onTaskError?.(taskId, code);
        if (
          code === "write-failed" ||
          code === "closed" ||
          error instanceof HostAuditError ||
          error instanceof IntegrationJournalWriteError
        )
          throw error;
        const current = store.v2Task(taskId);
        if (
          current?.stage === "withdrawn" ||
          current?.holdReason === "withdraw-pending"
        )
          return true;
        if (
          !current ||
          !store.transitionV2Task(taskId, current.revision, {
            stage: current.stage,
            reason: code,
            holdReason: "conductor-error",
          })
        )
          throw error;
        transitioned = true;
        continue;
      }
      return transitioned || store.v2Task(taskId)?.revision !== revision;
    }
    return transitioned;
  }

  async #tickTask(
    task: Task,
    scheduled: V2Task,
    tryVmJobSlot: ConductorOptions["tryVmJobSlot"],
  ) {
    const { store, tasks } = this.#options;
    const state = scheduled.holdReason
      ? this.#advance(task, scheduled, { type: "base-retry" })
      : scheduled;
    if (!state) return;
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
      if (priorFailure && priorFailure.code !== "interrupted")
        this.#recordActorFailure(task, state, priorFailure);
      else this.#advance(task, state, actorFailed(error.code));
      return;
    }
    if (state.stage === "plan") {
      await this.#plan(task, state);
      return;
    }
    if (!state.branch || !state.baseMainCommit)
      throw new Error("missing-v2-base");
    const verificationDigest = tasks.readV2VerificationDigest();
    const checks = this.#options.readChecks?.();
    if (
      !verificationDigest ||
      verificationDigest !== this.#plannedVerificationDigest(task.id) ||
      (checks?.digest ?? verificationDigest) !== state.checkDigest
    ) {
      if (priorFailure && priorFailure.code !== "interrupted")
        this.#recordActorFailure(task, state, priorFailure);
      else
        this.#advance(task, state, actorFailed("verification-config-changed"));
      return;
    }
    const rebase = store.workflowRead((db) =>
      db
        .query<{ previousBase: string; head: string | null }>(
          `SELECT json_extract(data, '$.previousBase') AS previousBase,
              json_extract(data, '$.head') AS head FROM events
       WHERE subject_id = ? AND kind = 'task.base-updated'
         AND json_extract(data, '$.base') = ? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(task.id, state.baseMainCommit),
    );
    const rebasedCandidate =
      rebase?.head != null && rebase.head === state.candidateCommit;
    const resumingPinnedStage =
      (state.stage === "check" || state.stage === "ai-review") &&
      this.#lastStageReason(task.id) === "operator-resume";
    let attempt: Attempt;
    try {
      attempt = await tasks.openV2(task, {
        branch: state.branch,
        base: state.baseMainCommit,
        attempt: state.journalAttempt,
        ...(checks && { checkProtectedPaths: checks.protectedPaths }),
        ...(rebase && { previousBase: rebase.previousBase }),
        ...((resumingPinnedStage ||
          (rebasedCandidate && state.stage === "check")) &&
          state.candidateCommit &&
          state.candidateDigest && {
            resumePin: {
              base: state.baseMainCommit,
              candidate: state.candidateCommit,
              digest: state.candidateDigest,
            },
          }),
      });
    } catch (error) {
      if (!(
        error instanceof GitIntegrationError ||
        error instanceof InstructionLayerError
      ))
        throw error;
      if (priorFailure && priorFailure.code !== "interrupted")
        this.#recordActorFailure(task, state, priorFailure);
      else
        this.#advance(
          task,
          state,
          actorFailed(taskHostFailure(error, "attempt-open-failed")),
        );
      return;
    }
    if (
      attempt.verificationDigest &&
      attempt.verificationDigest !== verificationDigest
    ) {
      if (priorFailure && priorFailure.code !== "interrupted")
        this.#recordActorFailure(task, state, priorFailure);
      else
        this.#advance(task, state, actorFailed("verification-config-changed"));
      return;
    }
    const events = await attempt.journal.read();
    const tail = workTail(events);
    if (!this.#canContinue()) return;
    if (
      priorFailure &&
      priorFailure.code !== "interrupted" &&
      !this.#hasStageResult(state, tail, priorFailure)
    ) {
      this.#recordActorFailure(task, state, priorFailure);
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
      ))
    )
      return;
    if (priorFailure?.code === "interrupted") {
      // The pinned candidate is reusable if the next action was never authorized.
      const reuseCandidate =
        (state.stage === "implement" || state.stage === "check") &&
        tail?.kind === "candidate.created";
      this.#restartInterrupted(task, state, reuseCandidate);
      return;
    }
    if (!this.#canContinue()) return;
    const release = tryVmJobSlot();
    if (!release) return;
    try {
      if (!store.beginV2Stage(task.id, state.revision)) return;
      switch (state.stage) {
        case "implement":
          await this.#implement(task, state, attempt, tail);
          break;
        case "check":
          await this.#check(task, state, attempt, rebasedCandidate);
          break;
        case "ai-review":
          await this.#review(task, state, attempt);
          break;
      }
    } finally {
      release();
    }
  }

  #canContinue() {
    return this.#options.canContinue?.() ?? true;
  }

  #advance(
    task: Task,
    state: V2Task,
    event: ConductorEvent,
    fields: TransitionFields = {},
    before?: (db: Connection, audit: WorkflowAudit) => void,
  ) {
    const result = decide(state, event, task.content.budgets);
    return this.#options.store.workflowWrite((db, audit) => {
      if (v2Task(db, task.id)?.revision !== state.revision) return null;
      before?.(db, audit);
      return transitionV2Task(db, audit, task.id, state.revision, {
        ...fields,
        stage: result.stage,
        reason: result.reason,
        holdReason: result.hold ?? null,
        roundTrips: state.roundTrips + result.roundTripDelta,
      });
    });
  }

  async #plan(task: Task, state: V2Task) {
    const { store, tasks, currentMain } = this.#options;
    if (!store.beginV2Stage(task.id, state.revision)) return;
    if (!state.baseMainCommit) {
      let baseMainCommit: string;
      try {
        baseMainCommit = await currentMain({ fresh: true });
      } catch {
        this.#advance(task, state, actorFailed("base-unavailable"));
        return;
      }
      if (!this.#canContinue()) return;
      const verificationDigest = tasks.readV2VerificationDigest();
      if (!verificationDigest) {
        this.#advance(task, state, actorFailed("verification-unconfigured"));
        return;
      }
      const checkDigest =
        this.#options.readChecks?.()?.digest ?? verificationDigest;
      const branch = taskBranch(task.id);
      const planned = store.workflowWrite((db, audit) => {
        if (v2Task(db, task.id)?.revision !== state.revision) return null;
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
        recordPacing(db, audit, {
          goalId: task.goalId,
          taskId: task.id,
          resolved: "start",
          rule: "no-planner",
        });
        audit.append("task.verification-pinned", "task", task.id, {
          verificationDigest,
        });
        return transitionV2Task(db, audit, task.id, state.revision, {
          stage: state.stage,
          reason: "base-pinned",
          branch,
          baseMainCommit,
          checkDigest,
        });
      });
      if (!planned) return;
      state = planned;
    }
    if (!state.branch || !state.baseMainCommit)
      throw new Error("missing-v2-base");
    if (!this.#canContinue()) return;
    let initialized: boolean;
    try {
      initialized = await tasks.initializeV2(task, {
        branch: state.branch,
        base: state.baseMainCommit,
      });
    } catch (error) {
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
    );
  }

  #plannedVerificationDigest(taskId: string) {
    return this.#options.store.workflowRead(
      (db) =>
        db
          .query<{ digest: string }>(
            `SELECT json_extract(data, '$.verificationDigest') AS digest
         FROM events WHERE subject_kind = 'task' AND subject_id = ?
           AND kind = 'task.verification-pinned' ORDER BY rowid DESC LIMIT 1`,
          )
          .get(taskId)?.digest,
    );
  }

  #stageFailure(state: V2Task): { id: string; code: string } | null {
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
          paths: string | null;
        }>(
          `SELECT x.id, x.status, json_extract(x.result_json, '$.code') AS code,
                json_extract(x.result_json, '$.rejectedPaths') AS paths
         FROM executions x JOIN events q ON q.subject_id = x.id
           AND q.subject_kind = 'execution' AND q.kind = 'execution.queued'
         WHERE x.task_id = ?1 AND x.mode = ?2
           AND json_extract(x.requested_by_json, '$.kind') = 'host'
           AND q.rowid > (
             SELECT rowid FROM events WHERE subject_kind = 'task' AND subject_id = ?1
               AND kind = 'task.stage-changed' ORDER BY rowid DESC LIMIT 1
           )
         ORDER BY q.rowid DESC LIMIT 1`,
        )
        .get(state.taskId, mode);
      if (!row || (row.status !== "failed" && row.status !== "timed-out"))
        return null;
      const paths = row.paths
        ? readPathViolations(JSON.parse(row.paths))
        : undefined;
      return {
        id: row.id,
        code: paths ? rejectedCode(paths) : (row.code ?? "actor-failed"),
      };
    });
  }

  #hasStageResult(
    state: V2Task,
    tail: IntegrationEvent | undefined,
    failure: { id: string; code: string },
  ) {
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

  #recordActorFailure(
    task: Task,
    state: V2Task,
    failure: { id: string; code: string },
  ) {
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
    const run = state.stage === "check" ? this.#runningCheck(task.id) : null;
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

  async #implement(
    task: Task,
    state: V2Task,
    attempt: Attempt,
    tail?: IntegrationEvent,
  ) {
    const { store } = this.#options;
    const { flow } = attempt;
    const worker = await runTaskActor(
      store,
      task,
      "Executor",
      "task",
      flow.workerAgent,
      async (id, observed) => {
        observed.revision = state.roundTrips > 0;
        let pin =
          tail?.kind === "candidate.created"
            ? await flow.currentCandidate!()
            : await flow.worker(id, tail !== undefined, observed);
        let { changes, paths } = await this.#assess(task, attempt, pin);
        if (!paths.length && flow.resolve && this.#canContinue()) {
          await flow.resolve(id);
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
          await flow.reject(pin, paths);
          return {
            value,
            code: rejectedCode(paths),
            result: { rejectedPaths: paths },
          };
        }
        return { value };
      },
      { v2: true },
    );
    if (worker.failure) {
      if (worker.failure === "invalid-commit-subject") {
        this.#advance(
          task,
          state,
          { type: "candidate-rejected" },
          this.#freshAttempt(state),
        );
        return;
      }
      this.#advance(
        task,
        state,
        actorFailed(
          worker.rejectedPaths?.length
            ? rejectedCode(worker.rejectedPaths)
            : worker.failure,
        ),
      );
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
        .query<{ id: string; commit: string }>(
          `SELECT id, commit_oid AS "commit" FROM check_runs
         WHERE task_id = ? AND status = 'running' AND check_name = 'verification'
         ORDER BY rowid DESC LIMIT 1`,
        )
        .get(taskId),
    );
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
  ) {
    this.#advance(task, state, event, fields, (db, audit) => {
      if (run)
        finishCheckRun(db, audit, {
          runId: run.id,
          status,
          ...(result !== undefined && { result }),
          ...(executionId !== undefined && { executionId }),
        });
    });
  }

  #recordVerification(
    task: Task,
    state: V2Task,
    event: VerificationResult,
    events: readonly IntegrationEvent[],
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
    const outcome = verificationEvent(event);
    const status =
      outcome.type === "check-passed"
        ? "passed"
        : event.failure === "timed-out"
          ? "timed-out"
          : outcome.type === "check-failed"
            ? "failed"
            : "error";
    this.#finishCheck(
      task,
      state,
      outcome,
      run,
      status,
      checkSummary(event),
      event.run,
    );
  }

  async #check(task: Task, state: V2Task, attempt: Attempt, rebased: boolean) {
    const { store } = this.#options;
    const { flow } = attempt;
    const verify = flow.verify;
    const commit = state.candidateCommit;
    if (!verify || !commit) throw new Error("missing-v2-verification");
    const pin = await flow.currentCandidate!();
    assertPin(state, pin);
    if (rebased) {
      const { changes, paths } = await this.#assess(task, attempt, pin, true);
      if (paths.length) {
        this.#advance(task, state, actorFailed(rejectedCode(paths)));
        return;
      }
      store.workflowWrite((db, audit) => {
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
    const previous = this.#runningCheck(task.id);
    const run = {
      id: store.workflowWrite((db, audit) => {
        if (v2Task(db, task.id)?.revision !== state.revision) return null;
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
        return beginCheckRun(db, audit, {
          taskId: task.id,
          name: "verification",
          location: "verification-vm",
          point: "before-ai-review",
          mode: "gate",
          commit,
          ...(state.checkDigest && { digest: state.checkDigest }),
          rerun,
        });
      }),
    };
    if (!run.id) return;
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
      this.#recordVerification(task, state, result, events);
      return;
    }
    if (!checked.failure) throw new Error("missing-v2-verification-evidence");
    this.#finishCheck(
      task,
      state,
      actorFailed(checked.failure),
      { id: run.id },
      "error",
      { code: checked.failure },
      checked.executionId,
    );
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
  }

  async #recordReview(
    task: Task,
    state: V2Task,
    attempt: Attempt,
    result: Extract<IntegrationEvent, { kind: "review.submitted" }>,
    events: readonly IntegrationEvent[],
  ) {
    this.#assertAuthorization(
      state,
      events,
      "review.authorized",
      result.digest,
    );
    const execution = this.#reviewerExecution(task, result.run, "review");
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
      );
      return;
    }
    this.#advance(task, state, {
      type: result.review === "revise" ? "review-revise" : "review-concern",
    });
  }

  async #review(task: Task, state: V2Task, attempt: Attempt) {
    const { flow } = attempt;
    assertPin(state, await flow.currentCandidate!());
    const reviewed = await runTaskActor(
      this.#options.store,
      task,
      "Reviewer",
      "review",
      flow.reviewerAgent,
      async (id, observed) => {
        const value = await flow.review(id, observed);
        const { base, candidate, digest, review } = value;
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
    this.#advance(task, state, actorFailed(reviewed.failure));
  }

  #lastStageReason(taskId: string) {
    return this.#options.store.workflowRead(
      (db) =>
        db
          .query<{ reason: string }>(
            `SELECT json_extract(data, '$.reason') AS reason FROM events
         WHERE subject_kind = 'task' AND subject_id = ? AND kind = 'task.stage-changed'
         ORDER BY rowid DESC LIMIT 1`,
          )
          .get(taskId)?.reason,
    );
  }

  #restartInterrupted(task: Task, state: V2Task, reuseCandidate = false) {
    const limitReached = this.#lastStageReason(task.id) === "interrupted";
    this.#finishCheck(
      task,
      state,
      {
        type: "interrupted",
        restartImplementation: !reuseCandidate,
        limitReached,
      },
      this.#runningCheck(task.id),
      "interrupted",
      undefined,
      undefined,
      limitReached || reuseCandidate ? {} : this.#freshAttempt(state),
    );
  }

  async #recover(
    task: Task,
    state: V2Task,
    attempt: Attempt,
    tail: IntegrationEvent,
    events: readonly IntegrationEvent[],
    resumingPinnedStage: boolean,
  ) {
    if (uncertain(tail)) {
      this.#restartInterrupted(task, state);
      return true;
    }
    const awaitingReviewer =
      state.stage === "check" ||
      (state.stage === "ai-review" && resumingPinnedStage);
    if (awaitingReviewer && tail.kind === "candidate.created") {
      if (
        tail.candidate !== state.candidateCommit ||
        tail.digest !== state.candidateDigest
      )
        throw new Error("candidate-mismatch");
      return false;
    }
    if (tail.kind === "verification.finished" && state.stage === "check") {
      this.#recordVerification(task, state, tail, events);
      return true;
    }
    if (tail.kind === "review.submitted" && state.stage === "ai-review") {
      await this.#recordReview(task, state, attempt, tail, events);
      return true;
    }
    if (tail.kind === "candidate.created" && state.stage === "implement") {
      const previous = workTail(events.slice(0, events.lastIndexOf(tail)));
      const resolved =
        tail.resolved || previous?.kind === "environment.resolve-authorized";
      if (attempt.flow.resolve && !resolved) return false;
      const pin = await attempt.flow.currentCandidate!();
      const { changes, paths } = await this.#assess(task, attempt, pin);
      if (paths.length) {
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
      this.#advance(
        task,
        state,
        actorFailed(tail.status === "valid" ? "needs-scope" : "no-changes"),
      );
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
