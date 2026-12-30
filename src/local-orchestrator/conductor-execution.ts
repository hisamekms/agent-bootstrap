import { v2GoalDiscardAuthorized } from "./goal-discard-store.ts";
import { pendingDecisionAskBack } from "./decision-ask-back-store.ts";
import { randomUUID } from "node:crypto";
import type { Connection, OrchestratorStore } from "./store.ts";
import { planningTrigger } from "./goal-planning-store.ts";
import {
  v2Task,
  type ReadV2Task,
  type WorkflowAudit,
} from "./workflow-store.ts";
import { isBoundaryStop, type StopReason } from "./stop-reasons.ts";
import { ContractError } from "./model.ts";
import type { HostOutageProbe } from "./host-outage-probe.ts";
import type {
  VmJobObservation,
  VmJobSnapshot,
  VmJobWaitReason,
} from "./vm-job.ts";

export type ConductorWork =
  | "stage"
  | "advisory-check"
  | "plan"
  | "question"
  | "decision-ask-back"
  | "investigate"
  | "replan";

export type ConductorTarget = {
  work: ConductorWork;
  task?: ReadV2Task;
  goalId?: string;
  triggerEventId?: string;
  triggerKind?: string;
  attempt?: number;
  readyAt?: number;
  readyEventId?: string;
};

export type ConductorReadyOrder = {
  at: number;
  eventOrder: number;
  id: string;
};

export function compareConductorReady(
  a: ConductorReadyOrder,
  b: ConductorReadyOrder,
) {
  return a.at - b.at || a.eventOrder - b.eventOrder || a.id.localeCompare(b.id);
}

export type VerifyConductorOwner = (
  pid: number,
  launcherStopped?: true,
  msbHomeDigest?: string | null,
) => Promise<boolean>;

export function validateConductorMsbHomeDigest(
  digest: string | undefined,
  required: boolean,
) {
  if (!required && digest === undefined) return;
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/i.test(digest))
    throw new ContractError();
  return digest.toLowerCase();
}

export class ConductorRecoveryError extends Error {
  readonly code = "conductor-previous-resources-active";
  readonly pid: number;
  readonly ownershipProblem?: "missing-pid" | "missing-home" | "different-home";
  readonly resources:
    | {
        reservations: readonly { vm: string; path: string }[];
        volumes: readonly string[];
      }
    | undefined;

  constructor(
    pid: number,
    resources?: ConductorRecoveryError["resources"],
    ownershipProblem?: ConductorRecoveryError["ownershipProblem"],
  ) {
    super("conductor-previous-resources-active");
    this.pid = pid;
    this.resources = resources;
    if (ownershipProblem) this.ownershipProblem = ownershipProblem;
  }
}

function taskVersion(task: ReadV2Task) {
  return {
    stage: "storedStage" in task ? task.storedStage : task.stage,
    revision: task.revision,
    attempt: task.journalAttempt,
    base: task.baseMainCommit,
    head: task.candidateCommit,
  };
}

function triggerVersion(db: Connection, target: ConductorTarget) {
  const id = target.task?.taskId ?? target.goalId;
  if (target.work === "decision-ask-back") {
    const eventId = target.triggerEventId;
    return id &&
      eventId &&
      pendingDecisionAskBack(db, {
        kind: target.task ? "task" : "goal",
        id,
        eventId,
      })
      ? eventId
      : null;
  }
  if (target.work === "plan" && target.goalId)
    return planningTrigger(db, target.goalId) ?? null;
  if (target.triggerKind && id)
    return (
      db
        .query<{ id: string }>(
          "SELECT id FROM events WHERE subject_id = ? AND kind = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(id, target.triggerKind)?.id ?? null
    );
  return target.triggerEventId ?? null;
}

function version(db: Connection, target: ConductorTarget) {
  const task = target.task && v2Task(db, target.task.taskId);
  return {
    task: task ? taskVersion(task) : null,
    note: target.goalId
      ? (db
          .query<{ version: number }>(
            "SELECT version FROM goal_note_versions WHERE goal_id = ? ORDER BY version DESC LIMIT 1",
          )
          .get(target.goalId)?.version ?? null)
      : null,
    trigger: triggerVersion(db, target),
  };
}

// A Workplace process owns the live execution objects. Reservations remain
// in the journal until completion or restart reconciliation.
export const conductorRuntimeId = randomUUID();
export const reservedConductorExecutions = new Set<string>();

export const conductorReservationIndexSchema = `
  CREATE INDEX IF NOT EXISTS events_conductor_task_started_v1
    ON events(subject_id)
    WHERE kind = 'conductor.execution-started' AND subject_kind = 'task';
  CREATE INDEX IF NOT EXISTS events_conductor_goal_started_v1
    ON events(json_extract(data, '$.reservedGoalId'))
    WHERE kind = 'conductor.execution-started';
  CREATE INDEX IF NOT EXISTS events_conductor_finished_v1
    ON events(subject_kind, subject_id, json_extract(data, '$.executionId'))
    WHERE kind = 'conductor.execution-finished';
`;

export function conductorExecutionFinished(
  db: Connection,
  subject: "task" | "goal",
  id: string,
  executionId: string,
) {
  return (
    db
      .query(
        `SELECT 1 FROM events WHERE subject_kind = ? AND subject_id = ?
      AND kind = 'conductor.execution-finished'
      AND json_extract(data, '$.executionId') = ?`,
      )
      .get(subject, id, executionId) !== null
  );
}

export function conductorReserved(
  db: Connection,
  {
    taskId,
    goalId,
    includeAdvisory = false,
  }: {
    taskId?: string | undefined;
    goalId?: string | undefined;
    includeAdvisory?: boolean;
  },
  except?: string,
) {
  if (!taskId && !goalId) return false;
  return (
    db
      .query(
        `SELECT 1 FROM (
          SELECT subject_kind, subject_id, json_extract(data, '$.executionId') AS reservation
          FROM events WHERE kind = 'conductor.execution-started'
            AND subject_kind = 'task' AND subject_id = ?1
            AND (?4 OR json_extract(data, '$.work') IS NOT 'advisory-check')
          UNION ALL
          SELECT subject_kind, subject_id, json_extract(data, '$.executionId') AS reservation
          FROM events WHERE kind = 'conductor.execution-started'
            AND json_extract(data, '$.reservedGoalId') = ?2
        ) s WHERE s.reservation IS NOT ?3 AND NOT EXISTS (
          SELECT 1 FROM events f WHERE f.kind = 'conductor.execution-finished'
            AND f.subject_kind = s.subject_kind AND f.subject_id = s.subject_id
            AND json_extract(f.data, '$.executionId') = s.reservation
        ) LIMIT 1`,
      )
      .get(
        taskId ?? null,
        goalId ?? null,
        except ?? null,
        Number(includeAdvisory),
      ) !== null
  );
}

export class StaleConductorExecution extends Error {}

export type ConductorOutcome = "succeeded" | "failed" | "interrupted";

export type ConductorCompletion =
  | {
      executionId: string;
      outcome: ConductorOutcome;
      reason?: "workplace-drain-active";
    }
  | { executionId: string; outcome: "discarded"; reason: string };

export type ConductorVmPhase =
  "job" | "executor-defer" | "provisioner" | "worker";
export type ConductorVmWaitReason =
  | VmJobWaitReason
  | "earlier-preparation"
  | "scheduler-slot-order"
  | "overtake-limit"
  | "pool-unavailable";

export type ConductorVmSlotEvidence = {
  executionId: string;
  phase: ConductorVmPhase;
  waitId: string | null;
  reason: ConductorVmWaitReason | null;
  snapshot: VmJobSnapshot;
  waitedMs: number;
  overtakes: number;
};

export type ConductorVmWaitEnd = ConductorVmSlotEvidence & {
  outcome:
    | "ready"
    | "succeeded"
    | "cancelled"
    | "drain"
    | "stopped"
    | "failed"
    | "runtime-restarted";
};

export function interruptConductorVmWait(
  db: Connection,
  audit: WorkflowAudit,
  subject: "task" | "goal",
  id: string,
  executionId: string,
) {
  const last = db
    .query<{ kind: string; data: string }>(
      `SELECT kind, json_remove(data, '$.overtakenBy') AS data FROM events
     WHERE subject_kind = ? AND subject_id = ?
       AND CASE WHEN kind IN ('conductor.vm-slot-waiting', 'conductor.vm-slot-overtaken',
                              'conductor.vm-slot-acquired', 'conductor.vm-slot-wait-ended')
         THEN json_extract(data, '$.executionId') = ? END
     ORDER BY rowid DESC LIMIT 1`,
    )
    .get(subject, id, executionId);
  if (
    last?.kind !== "conductor.vm-slot-waiting" &&
    last?.kind !== "conductor.vm-slot-overtaken"
  )
    return;
  // The crash time is unknown. Keep the last observed wait duration.
  audit.append("conductor.vm-slot-wait-ended", subject, id, {
    ...(JSON.parse(last.data) as ConductorVmSlotEvidence),
    outcome: "runtime-restarted",
  } satisfies ConductorVmWaitEnd);
}

export class ConductorExecution {
  expected: ReturnType<typeof version>;
  status: "preparing" | "running" | "waiting-for-slot" = "preparing";
  applyingResult = false;
  stageRecordRejected = false;
  outcome?: ConductorOutcome;
  discardReason?: string;
  boundaryStop?: Extract<StopReason, { kind: "boundary-violation" }>;
  hostOutageProbe?: HostOutageProbe;
  questionDurationMs?: number;
  admissionClosed = false;
  vmJobObservation: VmJobObservation | undefined;
  readonly abort = new AbortController();
  readonly subject: "task" | "goal";
  readonly subjectId: string;

  readonly id: string;
  readonly target: ConductorTarget;

  takeVmJobObservation() {
    const observation = this.vmJobObservation;
    this.vmJobObservation = undefined;
    return observation;
  }

  rejectStageRecord() {
    this.stageRecordRejected = true;
    this.applyingResult = false;
    this.outcome = "failed";
  }

  constructor(id: string, target: ConductorTarget, db: Connection) {
    this.id = id;
    this.target = target;
    this.subject = target.task ? "task" : "goal";
    this.subjectId = target.task?.taskId ?? target.goalId!;
    this.expected = version(db, target);
    if (
      (target.task &&
        !sameTask(this.expected.task, taskVersion(target.task))) ||
      (target.triggerEventId !== undefined &&
        this.expected.trigger !== target.triggerEventId)
    )
      this.discardReason = "selection-changed";
  }

  readVersion(db: Connection) {
    return version(db, this.target);
  }

  mismatch(db: Connection) {
    const current = this.readVersion(db);
    const advisory = this.target.work === "advisory-check";
    if (
      advisory
        ? !current.task ||
          typeof current.task.stage !== "string" ||
          !["ai-review", "human-review", "merge-queue", "done"].includes(
            current.task.stage,
          ) ||
          current.task.base !== this.expected.task?.base ||
          current.task.head !== this.expected.task?.head ||
          v2Task(db, this.target.task!.taskId)?.holdReason ===
            "planner-overturn-pending" ||
          !!db
            .query(`SELECT 1 WHERE ${v2GoalDiscardAuthorized("?")}`)
            .get(this.target.task!.goalId)
        : !sameTask(current.task, this.expected.task)
    )
      return "task-version-changed";
    if (current.trigger !== this.expected.trigger)
      return "goal-trigger-changed";
    if (current.note !== this.expected.note) return "goal-note-version-changed";
  }

  staleReason(db: Connection) {
    return (
      this.discardReason ??
      (reservedConductorExecutions.has(this.id)
        ? this.mismatch(db)
        : "execution-no-longer-active")
    );
  }

  assertCurrent(db: Connection) {
    const reason = this.staleReason(db);
    if (!reason) return;
    this.discardReason = reason;
    throw new StaleConductorExecution(reason);
  }
}

function sameTask(
  actual: ReturnType<typeof taskVersion> | null,
  expected: ReturnType<typeof taskVersion> | null,
) {
  return (
    actual?.stage === expected?.stage &&
    actual?.revision === expected?.revision &&
    actual?.attempt === expected?.attempt &&
    actual?.base === expected?.base &&
    actual?.head === expected?.head
  );
}

// The dispatch hooks leave candidate selection to the existing scheduler.
export type RequestConductorSlot = () => (() => void) | null | undefined;

export type DispatchConductorWork = (
  target: ConductorTarget,
  acquire: RequestConductorSlot,
  work: (
    trySlot: () => Promise<(() => void) | undefined>,
    execution: ConductorExecution,
  ) => Promise<boolean>,
) => Promise<boolean>;

export function conductorResult(
  store: OrchestratorStore,
  outcome?: ConductorOutcome,
) {
  const execution = store.currentConductorExecution;
  if (!execution) return;
  execution.applyingResult = true;
  if (outcome) execution.outcome = outcome;
}

export function recordConductorBoundary(
  store: OrchestratorStore,
  reason: string,
  expected?: ConductorExecution,
) {
  const execution = expected ?? store.currentConductorExecution;
  if (execution && !execution.boundaryStop && isBoundaryStop(reason))
    execution.boundaryStop = { kind: "boundary-violation", code: reason };
}
