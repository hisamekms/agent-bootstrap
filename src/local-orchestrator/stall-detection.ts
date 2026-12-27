import type { Connection } from "./store.ts";
import { automaticRetryAttempt } from "../generated/domain/Workflow.ts";
import { safeTime } from "./stop-reasons.ts";
import { terminalStageList } from "./terminal-stages.ts";
import { v2GoalDiscardAuthorized } from "./goal-discard-store.ts";
import { goalNoteBoundaryHold } from "./goal-planning-store.ts";
import {
  stallThresholdsMs,
  type StallSettings,
  type StallStage,
} from "./stall-settings.ts";
import {
  MAX_V2_JOURNAL_ATTEMPT,
  v2RecoveryWait,
  v2Task,
  waitingV2TaskIds,
  type WorkflowAudit,
} from "./workflow-store.ts";
import {
  latestHostOutageProbe,
  outageProbeQuestionPending,
} from "./host-outage-probe.ts";

export const stallPollMs = 15_000;
const faultWindowMs = 30 * 60_000;

type OutageCause = "host-network" | "model-overloaded";
type Outage = { cause: OutageCause; since: string };
type TaskStall = { stage: StallStage; lastProgressAt: string | null };
const invalidAdmissionTime = "invalid-admitted-at";
const rejectedStallEvent = "stall.record-rejected";
const stallEventKinds = `'task.stall-detected', 'task.stall-cleared',
  'project.stall-outage-detected', 'project.stall-outage-cleared'`;

export const stallAuditIndex = `
  CREATE INDEX IF NOT EXISTS events_stall_state_v1 ON events(subject_kind, subject_id)
  WHERE kind IN (${stallEventKinds})
`;

type Observation = {
  taskId: string;
  stage: string | null;
  admittedAt: string | null;
  progressAt: string | null;
  verificationAt: string | null;
  outageId: string | null;
  fault: OutageCause | null;
  faultSource: string | null;
};

function observations(db: Connection, now: number, currentOnly: boolean) {
  // Admission is separate from stage entry. VM and host-check queues can
  // leave a Task in the same stage long before its work actually begins.
  return db
    .query<Observation>(
      `
    WITH work AS MATERIALIZED (
      SELECT t.id AS taskId, t.status, s.stage, s.hold_reason AS hold,
        CASE WHEN s.hold_reason = 'host-network-outage' AND detected.id IS NULL
          THEN json_extract(change.data, '$.recoveryWait.stop.condition.outageEventId') END AS outageId,
        detected.id IS NOT NULL AS waitingForDetectedOutage,
        (SELECT e.at FROM events e
          WHERE e.subject_id = t.id AND e.subject_kind = 'task' AND e.kind = 'task.stage-started'
            AND (json_extract(e.data, '$.revision') = s.revision OR (
              json_extract(change.data, '$.reason') = 'base-pinned'
                AND json_extract(e.data, '$.revision') = s.revision - 1))
            AND json_extract(e.data, '$.stage') = s.stage
          ORDER BY json_extract(e.data, '$.revision') DESC, e.rowid LIMIT 1) AS stageStart,
        (SELECT c.started_at FROM check_runs c WHERE c.task_id = t.id
          AND c.location = 'host' AND c.status = 'running' AND c.commit_oid = s.candidate_commit
          ORDER BY c.rowid LIMIT 1) AS hostCheckStart,
        (SELECT c.started_at FROM events e JOIN check_runs c ON c.id = json_extract(e.data, '$.runId')
          WHERE e.subject_id = t.id AND e.subject_kind = 'task' AND e.kind = 'check.run-started'
            AND e.rowid > change.rowid AND c.task_id = t.id AND c.status = 'running'
            AND c.mode = 'gate' AND c.rerun = 1 AND c.commit_oid = s.candidate_commit
          ORDER BY e.rowid DESC LIMIT 1) AS checkRetryStart,
        EXISTS (SELECT 1 FROM events e WHERE e.subject_id = t.id AND e.kind = 'task.publish-ready'
          AND json_extract(e.data, '$.head') = s.candidate_commit
          AND json_extract(e.data, '$.base') = s.base_main_commit
          AND json_extract(e.data, '$.number') = s.pr_number
          AND json_extract(e.data, '$.journalAttempt') = s.journal_attempt
          AND json_extract(e.data, '$.checkVersion') IS s.check_digest) AS publishReady,
        (SELECT a.at FROM events a
          WHERE a.subject_id = t.id AND a.subject_kind = 'task' AND a.kind = 'task.publish-authorized'
            AND json_extract(a.data, '$.revision') = s.revision
            AND json_extract(a.data, '$.step') IN ('export', 'push', 'create-pr', 'update-pr', 'rebase', 'merge')
            AND NOT EXISTS (SELECT 1 FROM events r WHERE r.subject_id = a.subject_id
              AND r.kind IN ('task.publish-result', 'task.publish-failed') AND r.rowid > a.rowid
              AND json_extract(r.data, '$.operationId') = json_extract(a.data, '$.operationId'))
          ORDER BY a.rowid DESC LIMIT 1) AS publishStart,
        legacy.at AS legacyStart, json_extract(legacy.data, '$.code') AS legacyCode,
        running.started_at AS executionStart, running.mode AS executionMode,
        (SELECT e.at FROM events e WHERE e.subject_id = t.id AND e.subject_kind = 'task'
          AND (e.kind IN ('task.candidate-created', 'task.checkpoint-saved', 'task.base-updated', 'host-check.finished', 'host-check.v2-finished')
            OR (e.kind = 'check.run-finished' AND json_extract(e.data, '$.mode') IS NOT 'advisory')
            OR (e.kind = 'task.stage-changed'
              AND json_extract(e.data, '$.from') IS NOT json_extract(e.data, '$.to')))
          ORDER BY unixepoch(e.at, 'subsec') DESC, e.rowid DESC LIMIT 1) AS progressAt,
        (SELECT x.finished_at FROM executions x WHERE x.task_id = t.id
          AND x.mode = 'verification' AND x.status IN ('succeeded', 'failed', 'timed-out')
          ORDER BY unixepoch(x.finished_at, 'subsec') DESC, x.rowid DESC LIMIT 1) AS verificationAt,
        fault.finished_at AS faultAt,
        CASE WHEN fault.status = 'failed' AND (
            json_extract(fault.result_json, '$.networkTransient.evidence.servfail') > 0
            OR json_extract(fault.result_json, '$.networkTransient.evidence.connectFailed') > 0)
            THEN 'host-network'
          WHEN fault.status = 'failed' AND json_extract(fault.result_json, '$.failure.class') = 'overloaded'
            THEN 'model-overloaded' END AS fault,
        (SELECT json_array(json_extract(e.data, '$.harness'), json_extract(e.data, '$.model'))
          FROM events e WHERE e.subject_id = fault.id AND e.subject_kind = 'execution'
            AND e.kind = 'execution.started' AND json_extract(e.data, '$.harness') IN ('claude', 'codex')
            AND json_type(e.data, '$.model') = 'text' LIMIT 1) AS modelSource
      FROM tasks t JOIN goals g ON g.id = t.goal_id
      LEFT JOIN task_stages s ON s.task_id = t.id
      LEFT JOIN events change ON change.rowid = (
        SELECT rowid FROM events e WHERE e.subject_id = t.id AND e.subject_kind = 'task'
          AND e.kind = 'task.stage-changed' ORDER BY rowid DESC LIMIT 1)
      LEFT JOIN events detected ON s.hold_reason = 'host-network-outage'
        AND detected.id = json_extract(change.data, '$.recoveryWait.stop.condition.outageEventId')
        AND detected.subject_kind = 'project' AND detected.subject_id = 'project'
        AND detected.kind = 'project.stall-outage-detected'
        AND CASE WHEN json_valid(detected.data)
          THEN json_extract(detected.data, '$.cause') IS NOT 'model-overloaded'
          ELSE 1 END
      LEFT JOIN events legacy ON s.task_id IS NULL AND legacy.rowid = (
        SELECT rowid FROM events e WHERE e.subject_id = t.id AND e.subject_kind = 'task'
          AND e.kind = 'task.status' AND json_extract(e.data, '$.status') = t.status
          ORDER BY rowid DESC LIMIT 1)
      LEFT JOIN executions running ON s.task_id IS NULL AND running.rowid = (
        SELECT rowid FROM executions x WHERE x.task_id = t.id AND x.status = 'running'
          AND x.mode IN ('task', 'review', 'verification') ORDER BY rowid DESC LIMIT 1)
      LEFT JOIN executions fault ON fault.rowid = (
        SELECT rowid FROM executions x WHERE x.task_id = t.id AND x.status IN ('succeeded', 'failed', 'timed-out')
          AND x.mode IN ('task', 'review', 'verification') ORDER BY rowid DESC LIMIT 1)
      WHERE g.status = 'active' AND (NOT ?3 OR EXISTS (
        SELECT 1 FROM goal_workflows w WHERE w.goal_id = g.id AND w.workflow = 'v2'
      )) AND NOT ${v2GoalDiscardAuthorized("g.id")}
        AND (s.stage NOT IN (${terminalStageList}) OR t.status IN ('running', 'awaiting-host-check', 'failed'))
        AND NOT EXISTS (SELECT 1 FROM events start
          WHERE start.subject_id = t.id AND start.subject_kind = 'task'
            AND start.kind = 'task.investigator-started' AND json_extract(start.data, '$.revision') = s.revision
            AND NOT EXISTS (SELECT 1 FROM events finish WHERE finish.subject_id = t.id
              AND finish.subject_kind = 'task' AND finish.kind = 'task.investigator-finished'
              AND json_extract(finish.data, '$.revision') = s.revision))
    ), admitted AS MATERIALIZED (
      SELECT *, CASE
        WHEN stage = 'check' AND hold IS 'host-check-required' THEN hostCheckStart
        WHEN hold IS NOT NULL THEN NULL
        WHEN stage = 'human-review' AND publishReady THEN NULL
        WHEN stage = 'check' AND checkRetryStart IS NOT NULL THEN checkRetryStart
        WHEN stage IS NOT NULL THEN coalesce(stageStart, hostCheckStart, publishStart)
        WHEN status = 'running' AND legacyCode IS NOT 'integration-uncertain' THEN
          CASE WHEN executionMode IS NOT NULL OR NOT EXISTS (
            SELECT 1 FROM executions x WHERE x.task_id = taskId AND x.status = 'queued')
          THEN coalesce(executionStart, legacyStart) END
        WHEN status = 'awaiting-host-check' THEN (
          SELECT e.at FROM host_check_runs r JOIN events e ON e.subject_id = r.task_id
          WHERE r.task_id = taskId AND r.status = 'running' AND e.subject_kind = 'task'
            AND e.kind = 'host-check.started' AND json_extract(e.data, '$.proposalId') = r.proposal_id
          ORDER BY e.rowid DESC LIMIT 1)
      END AS admittedAt, CASE WHEN unixepoch(faultAt, 'subsec') BETWEEN ?1 AND ?2
        AND unixepoch(faultAt, 'subsec') >= coalesce(unixepoch(progressAt, 'subsec'), ?1)
        AND (fault IS NOT 'host-network' OR unixepoch(faultAt, 'subsec') > coalesce((
          SELECT unixepoch(at, 'subsec') FROM events
          WHERE subject_kind = 'project' AND subject_id = 'project'
            AND kind = 'project.stall-outage-cleared'
            AND CASE WHEN json_valid(data) THEN
              json_extract(data, '$.cause') = 'host-network'
              AND json_extract(data, '$.reason') IN ('probe-succeeded', 'probe-stage-failed')
              AND (json_type(data, '$.observedAt') IS NULL OR (
                json_type(data, '$.observedAt') = 'text'
                AND unixepoch(json_extract(data, '$.observedAt'), 'subsec') IS NOT NULL))
              AND unixepoch(at, 'subsec') IS NOT NULL
            END
          ORDER BY rowid DESC LIMIT 1
        ), ?1 - 1))
        AND (waitingForDetectedOutage OR hold IS NULL OR
          hold IN ('transient-stage-retry', 'host-error', 'actor-failed', 'conductor-error'))
        THEN fault END AS currentFault
      FROM work
    )
    SELECT taskId, coalesce(stage, CASE
      WHEN status = 'awaiting-host-check' OR executionMode = 'verification' THEN 'check'
      WHEN executionMode = 'review' THEN 'review'
      WHEN legacyCode = 'integration-in-progress' THEN 'integration'
      ELSE 'implement' END) AS stage,
      admittedAt, progressAt, verificationAt,
      outageId, currentFault AS fault,
      CASE currentFault WHEN 'host-network' THEN currentFault ELSE modelSource END AS faultSource
    FROM admitted
    WHERE admittedAt IS NOT NULL OR outageId IS NOT NULL OR currentFault IS NOT NULL
  `,
    )
    .all((now - faultWindowMs) / 1_000, now / 1_000, Number(currentOnly));
}

type StallEvent = { id: string; kind: string; at: string; data: string };

function parseStallData(data: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(data);
    if (value && typeof value === "object" && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    // Invalid journal data is treated as an absent observation.
  }
  return undefined;
}

function timeMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function stallStage(value: unknown): value is StallStage {
  return typeof value === "string" && Object.hasOwn(stallThresholdsMs, value);
}

function taskStall(
  data: Record<string, unknown> | undefined,
): TaskStall | undefined {
  if (
    !data ||
    !stallStage(data.stage) ||
    typeof data.thresholdMs !== "number" ||
    !Number.isFinite(data.thresholdMs)
  )
    return undefined;
  const at = data.lastProgressAt;
  if (at === invalidAdmissionTime)
    return { stage: data.stage, lastProgressAt: null };
  if (typeof at === "string" && timeMs(at) !== undefined)
    return { stage: data.stage, lastProgressAt: at };
  return undefined;
}

function outageRecord(
  data: Record<string, unknown> | undefined,
  at: string,
): Outage | undefined {
  if (
    !data ||
    (data.cause !== "host-network" && data.cause !== "model-overloaded") ||
    (data.reason !== undefined && typeof data.reason !== "string")
  )
    return undefined;
  const since = data.observedAt === undefined ? at : data.observedAt;
  if (typeof since === "string" && timeMs(since) !== undefined)
    return { cause: data.cause, since };
  return undefined;
}

export function readHostNetworkRecovery(db: Connection) {
  const events = db
    .query<StallEvent>(
      `SELECT id, kind, at, data FROM events
      WHERE subject_kind = 'project' AND subject_id = 'project'
        AND kind IN ('project.stall-outage-detected', 'project.stall-outage-cleared')
      ORDER BY rowid`,
    )
    .all();
  let outage: { id: string; observedAtMs: number } | undefined;
  const recoveredOutageEventIds: string[] = [];
  for (const { id, kind, at, data } of events) {
    const payload = parseStallData(data);
    const record = outageRecord(payload, at);
    if (!record) {
      outage = undefined;
      continue;
    }
    if (record.cause !== "host-network") continue;
    if (kind === "project.stall-outage-detected") {
      outage = { id, observedAtMs: Date.parse(record.since) };
    } else if (outage) {
      if (payload?.reason !== "probe-deadline-passed")
        recoveredOutageEventIds.push(outage.id);
      outage = undefined;
    }
  }
  return { ...(outage && { outage }), recoveredOutageEventIds };
}

export type HostNetworkProbeEvidence =
  { executionId: string } | { stageFailure: string };

export function endHostNetworkOutageFromProbe(
  db: Connection,
  audit: WorkflowAudit,
  outageEventId: string,
  evidence: HostNetworkProbeEvidence,
  now: number,
) {
  if (readHostNetworkRecovery(db).outage?.id !== outageEventId) return;
  audit.append("project.stall-outage-cleared", "project", "project", {
    cause: "host-network",
    outageEventId,
    reason:
      "executionId" in evidence ? "probe-succeeded" : "probe-stage-failed",
    ...evidence,
    observedAt: new Date(now).toISOString(),
  });
}

export function readStalls(db: Connection, currentOnly = false) {
  const events = db
    .query<StallEvent & { subject: "task" | "project"; subjectId: string }>(
      `
    SELECT e.id, e.subject_kind AS subject, e.subject_id AS subjectId, e.kind, e.at, e.data
    FROM events e JOIN (
      SELECT max(rowid) AS latest FROM events
      WHERE kind IN (${stallEventKinds})
        AND ((subject_kind = 'task' AND kind IN ('task.stall-detected', 'task.stall-cleared'))
          OR (subject_kind = 'project' AND subject_id = 'project'
            AND kind IN ('project.stall-outage-detected', 'project.stall-outage-cleared')))
      GROUP BY subject_kind, subject_id
    ) state ON state.latest = e.rowid
    WHERE NOT ? OR e.subject_kind <> 'task' OR EXISTS (
      SELECT 1 FROM tasks t JOIN goal_workflows w ON w.goal_id = t.goal_id
      WHERE t.id = e.subject_id AND w.workflow = 'v2'
    )
  `,
    )
    .all(Number(currentOnly));
  const tasks = new Map<string, TaskStall>();
  const rejected: {
    id: string;
    subject: "task" | "project";
    subjectId: string;
    kind: string;
  }[] = [];
  let outage: Outage | null = null;
  let outageClearedAt: string | null = null;
  for (const event of events) {
    const { subjectId, kind, at, data } = event;
    const payload = parseStallData(data);
    if (kind === "task.stall-detected") {
      const stall = taskStall(payload);
      if (stall) {
        tasks.set(subjectId, stall);
        continue;
      }
    } else if (kind === "task.stall-cleared") {
      if (stallStage(payload?.stage) && typeof payload?.reason === "string")
        continue;
    } else {
      const record = outageRecord(payload, at);
      if (record) {
        if (kind === "project.stall-outage-detected") outage = record;
        else outageClearedAt = record.since;
        continue;
      }
    }
    rejected.push({ id: event.id, subject: event.subject, subjectId, kind });
  }
  return { tasks, outage, outageClearedAt, rejected };
}

/** A repair may only act on a stall that still belongs to this stage run. */
export function taskStageStalled(
  db: Connection,
  taskId: string,
  stage: string,
) {
  const event = db
    .query<{ data: string }>(
      `SELECT e.data FROM events e WHERE e.rowid = (
        SELECT max(rowid) FROM events WHERE subject_kind = 'task' AND subject_id = ?1
          AND kind IN ('task.stall-detected', 'task.stall-cleared')
      ) AND e.kind = 'task.stall-detected'
      AND NOT EXISTS (SELECT 1 FROM events later WHERE later.subject_kind = 'task'
        AND later.subject_id = ?1 AND later.rowid > e.rowid
        AND (later.kind IN ('task.stage-changed', 'task.stage-started', 'task.candidate-created',
          'task.checkpoint-saved', 'task.base-updated', 'host-check.finished', 'host-check.v2-finished')
        OR (later.kind IN ('check.run-finished', 'check.run-started')
          AND json_extract(later.data, '$.mode') IS NOT 'advisory')))
      AND NOT EXISTS (SELECT 1 FROM check_runs WHERE task_id = ?1 AND status = 'running' AND mode = 'gate')`,
    )
    .get(taskId);
  return (
    event !== null && taskStall(parseStallData(event.data))?.stage === stage
  );
}

function sharedOutage(rows: readonly Observation[]): OutageCause | null {
  // An independent host outage record already states its scope. A wait
  // created from our own detection only contributes its underlying fault.
  if (rows.some(({ outageId }) => outageId !== null)) return "host-network";
  const first = rows[0];
  if (!first?.fault || !first.faultSource || rows.length < 2) return null;
  return rows.every(
    ({ fault, faultSource }) =>
      fault === first.fault && faultSource === first.faultSource,
  )
    ? first.fault
    : null;
}

function hasOutageProbeCandidate(
  db: Connection,
  now: number,
  isWaitingForDependency: (taskId: string) => boolean,
) {
  return waitingV2TaskIds(db).some(({ taskId }) => {
    const state = v2Task(db, taskId);
    if (state?.holdReason !== "transient-stage-retry") return false;
    const wait = v2RecoveryWait(db, state);
    return (
      wait?.stop.code === "transient-stage-retry" &&
      wait.stop.condition.kind === "time" &&
      Math.max(now, wait.startedAtMs, wait.stop.condition.retryAtMs) <
        wait.stop.deadlineMs &&
      automaticRetryAttempt(
        safeTime(wait.retryFields?.journalAttempt),
        state.journalAttempt,
        true,
      ) <= MAX_V2_JOURNAL_ATTEMPT &&
      !goalNoteBoundaryHold(db, state.goalId) &&
      !outageProbeQuestionPending(db, state, wait) &&
      !isWaitingForDependency(taskId)
    );
  });
}

export function planStallEvents(
  db: Connection,
  settings: StallSettings,
  now: number,
  isWaitingForDependency: (taskId: string) => boolean,
  currentOnly = false,
) {
  const current = readStalls(db, currentOnly);
  const events: Parameters<WorkflowAudit["append"]>[] = [];
  // The observer commits diagnostics with the stall events under the same snapshot fence.
  if (current.rejected.length) {
    const recorded = db.query(
      `SELECT 1 FROM events WHERE subject_id = ? AND kind = '${rejectedStallEvent}'
        AND CASE WHEN json_valid(data) THEN json_extract(data, '$.eventId') = ? END
        LIMIT 1`,
    );
    for (const { id, subject, subjectId, kind } of current.rejected)
      if (!recorded.get(subjectId, id))
        events.push([
          rejectedStallEvent,
          subject,
          subjectId,
          { eventId: id, kind },
        ]);
  }
  const rows = observations(db, now, currentOnly).filter(
    ({ taskId, fault }) => {
      if (isWaitingForDependency(taskId)) return false;
      if (fault !== "host-network") return true;
      const state = v2Task(db, taskId);
      if (state?.holdReason !== "transient-stage-retry") return true;
      const wait = v2RecoveryWait(db, state);
      // A retry that would only wait for an answer cannot test connectivity.
      return !wait || !outageProbeQuestionPending(db, state, wait);
    },
  );
  const outage =
    current.outage?.cause === "host-network"
      ? readHostNetworkRecovery(db).outage
      : undefined;
  const latest = outage && latestHostOutageProbe(db);
  // While the probe cycle is live, lack of a recent fault is not evidence
  // of recovery. Once no retry can probe, use the ordinary stall evidence.
  const probeDeadlineMs =
    latest &&
    latest.probe.outageEventId === outage?.id &&
    (!latest.finished ||
      hasOutageProbeCandidate(db, now, isWaitingForDependency))
      ? latest.probe.outageDeadlineMs
      : undefined;
  const cause =
    probeDeadlineMs !== undefined && now < probeDeadlineMs
      ? "host-network"
      : sharedOutage(rows);
  const observedAt = new Date(now).toISOString();
  if (current.outage && current.outage.cause !== cause)
    events.push([
      "project.stall-outage-cleared",
      "project",
      "project",
      {
        cause: current.outage.cause,
        observedAt,
        ...(probeDeadlineMs !== undefined && {
          reason: "probe-deadline-passed",
        }),
      },
    ]);
  if (cause && current.outage?.cause !== cause)
    events.push([
      "project.stall-outage-detected",
      "project",
      "project",
      {
        cause,
        observedAt,
      },
    ]);
  const resumedAt =
    !cause && current.outage ? observedAt : current.outageClearedAt;
  for (const {
    taskId,
    stage,
    admittedAt,
    progressAt,
    verificationAt,
  } of rows) {
    if (cause || !stallStage(stage) || admittedAt === null) continue;
    let lastProgressAt = invalidAdmissionTime;
    let lastProgressMs = timeMs(admittedAt);
    if (lastProgressMs === undefined || lastProgressMs > now) {
      lastProgressMs = undefined;
    } else {
      lastProgressAt = admittedAt;
      for (const at of [progressAt, verificationAt, resumedAt]) {
        if (at === null) continue;
        const ms = timeMs(at);
        if (ms !== undefined && ms <= now && ms > lastProgressMs) {
          lastProgressAt = at;
          lastProgressMs = ms;
        }
      }
    }
    const thresholdMs = settings[stage] ?? stallThresholdsMs[stage];
    const previous = current.tasks.get(taskId);
    current.tasks.delete(taskId);
    const stalled =
      lastProgressMs === undefined || now - lastProgressMs > thresholdMs;
    const unchanged =
      previous?.stage === stage &&
      timeMs(previous.lastProgressAt) === lastProgressMs;
    if (previous && (!unchanged || !stalled))
      events.push([
        "task.stall-cleared",
        "task",
        taskId,
        {
          stage: previous.stage,
          reason:
            previous.stage !== stage
              ? "stage-changed"
              : unchanged
                ? "threshold"
                : "progress",
        },
      ]);
    if (stalled && !unchanged)
      events.push([
        "task.stall-detected",
        "task",
        taskId,
        {
          stage,
          lastProgressAt,
          thresholdMs,
        },
      ]);
  }
  for (const [taskId, { stage }] of current.tasks)
    events.push([
      "task.stall-cleared",
      "task",
      taskId,
      {
        stage,
        reason: cause ? "project-outage" : "inactive",
      },
    ]);
  return events;
}
