import type { Connection } from "./store.ts";
import {
  finishV2RecoveryWait,
  transitionV2Task,
  v2Task,
  type RecoveryWait,
  type WorkflowAudit,
} from "./workflow-store.ts";

export type HostOutageProbe = {
  executionId: string;
  outageEventId: string;
  taskId: string;
  revision: number;
  journalAttempt: number;
  previousAttempt: number;
  wait: RecoveryWait;
  outageDeadlineMs: number;
  deadlineMs: number;
  ordinal: number;
};

export function latestHostOutageProbe(db: Connection) {
  const row = db
    .query<{
      start: string;
      retryAtMs: number | null;
      finished: number;
      ownerFinished: number;
    }>(
      `
      SELECT start.data AS start, json_extract(finish.data, '$.retryAtMs') AS retryAtMs,
        finish.id IS NOT NULL AS finished, EXISTS (
          SELECT 1 FROM events e
          WHERE e.subject_kind = 'task' AND e.subject_id = json_extract(start.data, '$.taskId')
            AND e.kind = 'conductor.execution-finished'
            AND json_extract(e.data, '$.executionId') = json_extract(start.data, '$.executionId')
        ) AS ownerFinished
      FROM events start LEFT JOIN events finish
        ON finish.subject_kind = 'project' AND finish.subject_id = 'project'
        AND finish.kind = 'project.stall-outage-probe-finished'
        AND json_extract(finish.data, '$.executionId') = json_extract(start.data, '$.executionId')
      WHERE start.subject_kind = 'project' AND start.subject_id = 'project'
        AND start.kind = 'project.stall-outage-probe-started'
      ORDER BY start.rowid DESC LIMIT 1
    `,
    )
    .get();
  return row && { ...row, probe: JSON.parse(row.start) as HostOutageProbe };
}

export function hostOutageProbeReady(
  previous: ReturnType<typeof latestHostOutageProbe>,
  outageEventId: string,
  taskId: string,
  retryAtMs: number,
  now: number,
) {
  if (!previous) return true;
  if (!previous.finished) return false;
  const { probe } = previous;
  return (
    probe.outageEventId !== outageEventId ||
    now >= (previous.retryAtMs ?? Infinity) ||
    // The second slot may use another Task's original retry time. Preserve
    // that opportunity when the initial failures were staggered.
    (probe.ordinal === 1 &&
      probe.taskId !== taskId &&
      probe.wait.stop.condition.kind === "time" &&
      retryAtMs > probe.wait.stop.condition.retryAtMs)
  );
}

export type CompletedProbeVerdict = {
  executionId: string;
  mode: "review" | "verification";
};

/** A validated stage verdict can establish recovery when its execution records an unfavorable result. */
export function completedProbeExecution(
  db: Connection,
  { executionId, taskId }: HostOutageProbe,
  verdict?: CompletedProbeVerdict,
) {
  return db
    .query<{ id: string }>(
      `
    SELECT x.id FROM executions x JOIN events q ON q.subject_id = x.id
    WHERE x.task_id = ?1
      AND x.mode IN ('task', 'verification', 'review')
      AND q.subject_kind = 'execution' AND q.kind = 'execution.queued'
      AND json_extract(q.data, '$.hostOutageProbeId') = ?2
      AND ((?3 IS NULL AND x.status = 'succeeded') OR (
        x.id = ?3 AND x.mode = ?4 AND x.status = 'failed'
        AND json_extract(x.result_json, '$.code') = CASE ?4
          WHEN 'review' THEN 'review-concern' ELSE 'verification-failed' END
        AND json_type(x.result_json, '$.networkTransient') IS NULL
      ))
    ORDER BY q.rowid DESC LIMIT 1
  `,
    )
    .get(
      taskId,
      executionId,
      verdict?.executionId ?? null,
      verdict?.mode ?? null,
    )?.id;
}

export function finishHostOutageProbe(
  db: Connection,
  audit: WorkflowAudit,
  probe: HostOutageProbe,
  now: number,
  result: "failed" | "interrupted" | "succeeded",
  successfulExecutionId?: string,
  retainJournal = result === "succeeded",
) {
  const delayMs =
    probe.ordinal === 1
      ? 120_000
      : Math.min(60_000 * 2 ** Math.min(probe.ordinal - 2, 4), 600_000);
  audit.append("project.stall-outage-probe-finished", "project", "project", {
    executionId: probe.executionId,
    outageEventId: probe.outageEventId,
    taskId: probe.taskId,
    journalAttempt: probe.journalAttempt,
    result,
    ...(retainJournal && { retainJournal }),
    ...(result !== "succeeded" && { retryAtMs: now + delayMs }),
    ...(successfulExecutionId && { successfulExecutionId }),
  });
  if (retainJournal) return;
  const state = v2Task(db, probe.taskId);
  if (state?.revision !== probe.revision) return;
  const expired = now >= probe.deadlineMs;
  if (expired)
    finishV2RecoveryWait(db, audit, state.taskId, probe.wait, now, "human");
  transitionV2Task(db, audit, state.taskId, state.revision, {
    stage: state.stage,
    reason: expired ? "recovery-deadline-passed" : "host-outage-probe-finished",
    holdReason: expired ? "recovery-deadline-passed" : "transient-stage-retry",
    journalAttempt: probe.previousAttempt,
    ...(!expired && { recoveryWait: probe.wait }),
  });
}

export function v2AttemptJournalName(
  db: Connection,
  taskId: string,
  attempt: number,
  activeProbeId?: string,
) {
  const probeId =
    activeProbeId ??
    db
      .query<{ id: string }>(
        `
    SELECT json_extract(data, '$.executionId') AS id FROM events
    WHERE subject_kind = 'project' AND subject_id = 'project'
      AND kind = 'project.stall-outage-probe-finished'
      AND json_extract(data, '$.retainJournal') = 1
      AND json_extract(data, '$.taskId') = ?
      AND json_extract(data, '$.journalAttempt') = ?
    ORDER BY rowid DESC LIMIT 1
  `,
      )
      .get(taskId, attempt)?.id;
  if (probeId && /^[0-9a-f-]{36}$/.test(probeId))
    return `v2-${attempt}-probe-${probeId}`;
  return `v2-${attempt}`;
}
