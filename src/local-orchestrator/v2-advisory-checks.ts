import { v2GoalDiscardAuthorized } from "./goal-discard-store.ts";
import type { Connection } from "./store.ts";
import { v2StageRecordRejected, type WorkflowAudit } from "./workflow-store.ts";
import type { CheckApprovalBinding } from "./check-approval.ts";

export type AdvisoryCheck = {
  id: string;
  taskId: string;
  name: string;
  definition: string;
  configVersion: string;
  binding: CheckApprovalBinding;
  candidateDigest: string;
};

const pending = `
  FROM task_stages s CROSS JOIN events q INDEXED BY events_subject ON q.subject_id = s.task_id
  WHERE q.kind = 'check.advisory-queued' AND q.subject_kind = 'task'
    AND NOT ${v2GoalDiscardAuthorized("s.goal_id")}
    AND NOT ${v2StageRecordRejected("s.task_id", "s.revision")}
    AND s.hold_reason IS NOT 'planner-overturn-pending'
    AND s.hold_reason IS NOT 'credential-leak' AND s.hold_reason IS NOT 'scan-incomplete'
    AND s.hold_reason IS NOT 'unknown-stop'
    AND s.stage IN ('ai-review', 'human-review', 'merge-queue', 'done')
    AND s.base_main_commit = json_extract(q.data, '$.binding.base')
    AND s.candidate_commit = json_extract(q.data, '$.binding.head')
    AND s.candidate_digest = json_extract(q.data, '$.candidateDigest')
    AND s.check_digest = json_extract(q.data, '$.binding.checkDefinitionVersion')
    AND NOT EXISTS (
      SELECT 1 FROM events f
      WHERE f.kind = 'check.advisory-settled' AND f.subject_id = q.subject_id
        AND json_extract(f.data, '$.jobId') = q.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM events newer
      WHERE newer.kind = q.kind AND newer.subject_id = q.subject_id
        AND newer.rowid > q.rowid
        AND json_extract(newer.data, '$.name') = json_extract(q.data, '$.name')
    )`;

export function nextAdvisoryCheck(db: Connection, id?: string) {
  const row = db
    .query<{ id: string; taskId: string; data: string }>(
      `SELECT q.id, q.subject_id AS taskId, q.data ${pending}
       AND (?1 IS NULL OR q.id = ?1) ORDER BY q.rowid LIMIT 1`,
    )
    .get(id ?? null);
  if (!row) return;
  const { data, ...job } = row;
  return { ...JSON.parse(data), ...job } as AdvisoryCheck;
}

export function pendingAdvisoryCheckNames(db: Connection, taskId: string) {
  return db
    .query<{ name: string }>(
      `SELECT json_extract(q.data, '$.name') AS name ${pending}
     AND q.subject_id = ? ORDER BY name`,
    )
    .all(taskId)
    .map(({ name }) => name);
}

export function settleAdvisoryCheck(
  audit: WorkflowAudit,
  { id, taskId, name, definition, binding: { head } }: AdvisoryCheck,
  result:
    | { status: "cancelled" }
    | { status: "reused"; tree: string; runId: string }
    | { status: "completed"; tree: string; runId: string },
) {
  audit.append("check.advisory-settled", "task", taskId, {
    jobId: id,
    name,
    definition,
    head,
    ...result,
  });
}

export function previousAdvisoryResult(
  db: Connection,
  job: AdvisoryCheck,
  tree: string,
) {
  return db
    .query<{
      runId: string;
      boundary: "credential-leak" | "scan-incomplete" | null;
    }>(
      `SELECT r.id AS runId, CASE
          WHEN json_extract(r.result_json, '$.classification') = 'boundary-violation'
          THEN json_extract(r.result_json, '$.code') END AS boundary FROM events e
       JOIN check_runs r ON r.id = json_extract(e.data, '$.runId')
       WHERE e.kind = 'check.advisory-settled' AND e.subject_id = ?
         AND json_extract(e.data, '$.definition') = ?
         AND json_extract(e.data, '$.tree') = ?
         AND json_extract(e.data, '$.status') = 'completed'
         AND r.status NOT IN ('skipped', 'interrupted')
       ORDER BY e.rowid DESC LIMIT 1`,
    )
    .get(job.taskId, job.definition, tree);
}

export function runningAdvisoryAttempts(db: Connection, job: AdvisoryCheck) {
  return db
    .query<{ id: string }>(
      `SELECT r.id FROM events e
       JOIN check_runs r ON r.id = json_extract(e.data, '$.runId')
       WHERE e.kind = 'check.advisory-attempt' AND e.subject_id = ?
         AND json_extract(e.data, '$.jobId') = ? AND r.status = 'running'`,
    )
    .all(job.taskId, job.id);
}

export function advisoryRetryEvidence(
  db: Connection,
  job: AdvisoryCheck,
  tree: string,
) {
  return db
    .query<{ result: string }>(
      `SELECT r.result_json AS result FROM events e
     JOIN check_runs r ON r.id = json_extract(e.data, '$.runId')
     WHERE e.kind = 'check.advisory-attempt' AND e.subject_id = ?
       AND json_extract(e.data, '$.definition') = ? AND json_extract(e.data, '$.tree') = ?
       AND r.status IN ('failed', 'timed-out') AND r.rerun = 0
       AND json_extract(r.result_json, '$.classification') = 'check'
     ORDER BY e.rowid DESC LIMIT 1`,
    )
    .get(job.taskId, job.definition, tree)?.result;
}
