import type { Connection } from "./store.ts";
import { executorQuestion } from "./executor-question.ts";
import { automaticRetryAttempt } from "../generated/domain/Workflow.ts";
import { safeTime } from "./stop-reasons.ts";
import {
  finishV2RecoveryWait,
  transitionV2Task,
  validateStoredV2TaskStage,
  v2Task,
  type RecordedRecoveryWait,
  type ReadV2Task,
  type WorkflowAudit,
} from "./workflow-store.ts";

export type HostOutageProbe = {
  executionId: string;
  outageEventId: string;
  taskId: string;
  revision: number;
  journalAttempt: number;
  previousAttempt: number;
  wait: RecordedRecoveryWait;
  outageDeadlineMs: number;
  deadlineMs: number;
  ordinal: number;
};

export function outageProbeQuestionPending(
  db: Connection,
  state: ReadV2Task,
  wait: RecordedRecoveryWait,
) {
  return (
    state.stage === "implement" &&
    executorQuestion(db, {
      ...state,
      journalAttempt: automaticRetryAttempt(
        safeTime(wait.retryFields?.journalAttempt),
        state.journalAttempt,
        true,
      ),
    })?.pending === true
  );
}

export function latestHostOutageProbe(db: Connection) {
  const row = db
    .query<{
      start: string;
      retryAtMs: number | null;
      finished: number;
      result: string | null;
      ownerFinished: number;
    }>(
      `
      SELECT start.data AS start, json_extract(finish.data, '$.retryAtMs') AS retryAtMs,
        finish.id IS NOT NULL AS finished,
        json_extract(finish.data, '$.result') AS result, EXISTS (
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

/** Only a completed Executor or Reviewer execution can confirm connectivity. */
export function networkRecoveredByProbe(
  db: Connection,
  { executionId, taskId }: HostOutageProbe,
  reviewConcernId?: string,
) {
  return db
    .query<{ id: string }>(
      `
    SELECT x.id FROM executions x JOIN events q ON q.subject_id = x.id
    WHERE x.task_id = ?1 AND x.mode IN ('task', 'review')
      AND q.subject_kind = 'execution' AND q.kind = 'execution.queued'
      AND json_extract(q.data, '$.hostOutageProbeId') = ?2
      AND (x.status = 'succeeded' OR (
        x.id = ?3 AND x.mode = 'review' AND x.status = 'failed'
        AND json_extract(x.result_json, '$.code') = 'review-concern'
        AND json_type(x.result_json, '$.networkTransient') IS NULL
      ))
    ORDER BY q.rowid DESC LIMIT 1
  `,
    )
    .get(taskId, executionId, reviewConcernId ?? null)?.id;
}

type ProbeResult =
  | "failed"
  | "interrupted"
  | "offline-check-passed"
  | "stage-failed"
  | "succeeded";

function appendProbeFinish(
  audit: WorkflowAudit,
  probe: HostOutageProbe,
  retryAtMs: number,
  result: ProbeResult,
  retainJournal: boolean,
  successfulExecutionId?: string,
) {
  audit.append("project.stall-outage-probe-finished", "project", "project", {
    executionId: probe.executionId,
    outageEventId: probe.outageEventId,
    taskId: probe.taskId,
    journalAttempt: probe.journalAttempt,
    result,
    ...(retainJournal && { retainJournal }),
    ...(result !== "succeeded" && result !== "stage-failed" && { retryAtMs }),
    ...(successfulExecutionId && { successfulExecutionId }),
  });
}

export function finishHostOutageProbe(
  db: Connection,
  audit: WorkflowAudit,
  probe: HostOutageProbe,
  now: number,
  result: ProbeResult,
  successfulExecutionId?: string,
  retainJournal = result === "succeeded" ||
    result === "stage-failed" ||
    result === "offline-check-passed",
  rejectedHold?: { previousHold: string },
) {
  const delayMs =
    probe.ordinal === 1
      ? 120_000
      : Math.min(60_000 * 2 ** Math.min(probe.ordinal - 2, 4), 600_000);
  const retryAtMs = now + delayMs;
  appendProbeFinish(
    audit,
    probe,
    retryAtMs,
    result,
    retainJournal,
    successfulExecutionId,
  );
  // 障害の解除も巻き戻る場合は、次のプローブに再試行時刻を残す。
  // 巻き戻し後の再生は別のトランザクションで行う。Task はプローブの試行番号に残るので、
  // その番号からプローブのジャーナルを引けるよう、failed でも retainJournal を引き継ぐ。
  audit.releaseProbeOnStageRollback?.(probe.executionId, (audit) =>
    appendProbeFinish(
      audit,
      probe,
      retryAtMs,
      result === "succeeded" || result === "stage-failed" ? "failed" : result,
      retainJournal,
    ),
  );
  // 無効な Task でも共有の試行枠は解放し、Task の待ちの記録は残す。
  const state = v2Task(db, probe.taskId);
  if (!state || !validateStoredV2TaskStage(db, audit, state)) return false;
  if (state.stage === undefined) return false;
  if (rejectedHold)
    finishV2RecoveryWait(db, audit, probe.taskId, probe.wait, now, "human");
  if (retainJournal || state.revision !== probe.revision) return true;
  const expired = now >= probe.deadlineMs;
  if (expired && !rejectedHold)
    finishV2RecoveryWait(db, audit, state.taskId, probe.wait, now, "human");
  return !!transitionV2Task(db, audit, state.taskId, state.revision, {
    stage: state.stage,
    reason: expired ? "recovery-deadline-passed" : "host-outage-probe-finished",
    holdReason: expired
      ? "recovery-deadline-passed"
      : (rejectedHold?.previousHold ?? "transient-stage-retry"),
    journalAttempt: probe.previousAttempt,
    ...(!expired && !rejectedHold && { recoveryWait: probe.wait }),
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
