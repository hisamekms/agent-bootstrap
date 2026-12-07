import type { CheckWhere } from "./checks.ts";
import { contentDigest } from "./model.ts";
import {
  classifyStop,
  type RecoveryCause,
  type StopReason,
} from "./stop-reasons.ts";
import type { Diagnosis, DiagnosisDecision } from "./investigator.ts";
import type { Connection } from "./store.ts";
import type { V2Task } from "./workflow-store.ts";

export type InvestigatorRun = {
  at: string;
  revision: number;
  executionId: string;
  cause: RecoveryCause;
  attachment: boolean;
};

type RecordedDiagnosis = Omit<InvestigatorRun, "at" | "attachment"> & {
  diagnosis?: Diagnosis;
  decision: { action: DiagnosisDecision["action"]; reason: string };
};

function recordedDiagnoses(db: Connection, taskId: string) {
  return db
    .query<{ data: string; diagnosis: string | null }>(
      `SELECT e.data, d.data AS diagnosis FROM events e
      LEFT JOIN v2_diagnoses d ON d.task_id = e.subject_id
         AND d.execution_id = json_extract(e.data, '$.executionId')
      WHERE e.subject_kind = 'task' AND e.subject_id = ?
      AND e.kind = 'task.investigator-finished' ORDER BY e.rowid DESC`,
    )
    .all(taskId)
    .map(({ data, diagnosis }) => ({
      ...(JSON.parse(data) as RecordedDiagnosis),
      ...(diagnosis && { diagnosis: JSON.parse(diagnosis) as Diagnosis }),
    }));
}

export function v2Diagnosis(db: Connection, taskId: string) {
  const records = recordedDiagnoses(db, taskId);
  return records[0];
}

export function v2InvestigatorRun(
  db: Connection,
  state: V2Task,
): InvestigatorRun | undefined {
  const row = db
    .query<{ at: string; data: string }>(
      `SELECT at, data FROM events
      WHERE subject_kind = 'task' AND subject_id = ?1
      AND kind = 'task.investigator-started'
      AND json_extract(data, '$.revision') = ?2
      AND NOT EXISTS (SELECT 1 FROM events AS finished
        WHERE finished.subject_kind = 'task' AND finished.subject_id = ?1
        AND finished.kind = 'task.investigator-finished'
        AND json_extract(finished.data, '$.revision') = ?2)
      ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId, state.revision);
  if (row)
    return {
      ...(JSON.parse(row.data) as Omit<InvestigatorRun, "at">),
      at: row.at,
    };
}

export function consecutiveDiagnosisReplans(db: Connection, goalId: string) {
  return db
    .query<{ count: number }>(
      `SELECT count(*) AS count FROM events e JOIN task_stages s ON s.task_id = e.subject_id
       WHERE s.goal_id = ?1 AND e.subject_kind = 'task'
         AND e.kind = 'task.diagnosis-withdraw-authorized'
         AND e.rowid > coalesce((
           SELECT max(m.rowid) FROM events m JOIN task_stages t ON t.task_id = m.subject_id
           WHERE t.goal_id = ?1 AND m.subject_kind = 'task'
             AND m.kind = 'task.stage-changed' AND json_extract(m.data, '$.to') = 'done'
         ), 0)`,
    )
    .get(goalId)!.count;
}

export function diagnosisOrigin(db: Connection, state: V2Task) {
  const row = db
    .query<{ data: string }>(
      `SELECT e.data FROM task_supersessions s JOIN events e ON e.subject_id = s.task_id
      WHERE s.replacement_task_id = ? AND e.subject_kind = 'task'
        AND e.kind = 'task.diagnosis-withdraw-authorized' ORDER BY e.rowid DESC LIMIT 1`,
    )
    .get(state.taskId);
  return row
    ? (JSON.parse(row.data) as { diagnosisClass: Diagnosis["class"] })
        .diagnosisClass
    : undefined;
}

export function plannerCreatedTask(db: Connection, taskId: string) {
  return !!db
    .query(
      `SELECT 1 FROM tasks t JOIN proposals p ON p.id = t.proposal_id
      WHERE t.id = ? AND p.source_json = '{"kind":"host"}'
        AND EXISTS (SELECT 1 FROM events e
          WHERE e.subject_kind = 'goal' AND e.subject_id = t.goal_id AND e.kind = 'goal.planner-settled'
            AND json_extract(e.data, '$.proposalId') = t.proposal_id)
        AND NOT EXISTS (SELECT 1 FROM approvals a
          WHERE a.proposal_id = t.proposal_id AND a.answerer_kind = 'human')`,
    )
    .get(taskId);
}

export function heldDiagnosisContext(
  db: Connection,
  state: V2Task,
  now: number,
) {
  const row = db
    .query<{ data: string }>(
      `SELECT data FROM events WHERE subject_kind = 'task' AND subject_id = ?
      AND kind = 'task.stage-changed' AND json_extract(data, '$.revision') = ?
      ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId, state.revision);
  const stop =
    (row && (JSON.parse(row.data) as { stop?: StopReason }).stop) ??
    classifyStop({ code: state.holdReason }, now);
  const checks = db
    .query<{
      id: string;
      name: string;
      location: CheckWhere;
      status: string;
      result: string | null;
    }>(
      `SELECT id, check_name AS name, location, status, result_json AS result FROM check_runs
      WHERE task_id = ? AND commit_oid IS ?
      ORDER BY rowid DESC LIMIT 12`,
    )
    .all(state.taskId, state.candidateCommit);
  const failed =
    state.stage === "check"
      ? checks.find(({ status }) =>
          ["failed", "timed-out", "error", "interrupted"].includes(status),
        )
      : undefined;
  const actorEvidence = db
    .query<{ evidence: string | null }>(
      `SELECT json_extract(x.result_json, '$.failure') AS evidence
       FROM executions x WHERE x.task_id = ? AND mode = ?
       AND x.status IN ('failed', 'timed-out') ORDER BY x.rowid DESC LIMIT 1`,
    )
    .get(
      state.taskId,
      state.stage === "implement"
        ? "task"
        : state.stage === "ai-review"
          ? "review"
          : "verification",
    );

  const cause: RecoveryCause = {
    stage: state.stage,
    target: failed?.name ?? state.holdReason ?? stop.code,
    evidence: contentDigest([
      stop.code,
      state.baseMainCommit,
      state.candidateDigest,
      failed?.result ?? actorEvidence?.evidence ?? null,
    ]),
  };
  const prior = recordedDiagnoses(db, state.taskId);
  return { stop, cause, checks, prior };
}

export function replanAuthorized(
  db: Connection,
  taskId: string,
  revision: number,
  executionId: string,
) {
  return !!db
    .query(
      `SELECT 1 FROM task_stages s JOIN events e ON e.subject_id = s.task_id
      JOIN tasks t ON t.id = s.task_id JOIN goals g ON g.id = s.goal_id
      WHERE t.status = 'registered' AND g.status = 'active' AND s.task_id = ? AND s.revision = ? AND s.hold_reason = 'investigator-replan'
        AND e.kind = 'task.diagnosis-replan-authorized' AND e.subject_kind = 'task'
        AND json_extract(e.data, '$.revision') = s.revision
        AND json_extract(e.data, '$.executionId') = ?`,
    )
    .get(taskId, revision, executionId);
}
