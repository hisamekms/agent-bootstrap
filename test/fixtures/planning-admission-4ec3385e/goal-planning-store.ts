// 4ec3385e の判定を固定する。比較テストのために使用する。
import type { Connection } from "../../../src/local-orchestrator/store.ts";
import type { WorkflowAudit } from "../../../src/local-orchestrator/workflow-store.ts";

export function goalNoteBoundaryHold(db: Connection, goalId: string) {
  return goalBoundaryHoldRecord(db, goalId)?.reason;
}

export function goalBoundaryHoldRecord(db: Connection, goalId: string) {
  return db
    .query<{
      id: string;
      reason: "credential-leak" | "scan-incomplete" | null;
    }>(
      `
    SELECT id, CASE WHEN kind = 'goal.v2-held' THEN json_extract(data, '$.reason') END AS reason
    FROM events WHERE subject_kind = 'goal' AND subject_id = ?
      AND (kind = 'goal.boundary-hold-cleared' OR
        (kind = 'goal.v2-held' AND json_extract(data, '$.reason') IN ('credential-leak', 'scan-incomplete')))
    ORDER BY rowid DESC LIMIT 1
  `,
    )
    .get(goalId);
}

export const GOAL_NOTE_SCAN_LIMIT = 3;

export function plannerScanFailures(db: Connection, goalId: string) {
  const outcomes = db
    .query<{ at: string; incomplete: number }>(
      `SELECT at, kind = 'goal.planner-rejected'
          AND json_extract(data, '$.reason') = 'scan-incomplete' AS incomplete
        FROM events WHERE subject_kind = 'goal' AND subject_id = ?
          AND kind IN ('goal.planner-rejected', 'goal.planner-settled', 'goal.boundary-hold-cleared')
        ORDER BY rowid DESC LIMIT ?`,
    )
    .all(goalId, GOAL_NOTE_SCAN_LIMIT);
  const reset = outcomes.findIndex(({ incomplete }) => !incomplete);
  return reset < 0 ? outcomes : outcomes.slice(0, reset);
}

export function holdForIncompletePlannerScan(
  db: Connection,
  audit: WorkflowAudit,
  goalId: string,
  triggerEventId: string,
) {
  if (
    goalNoteBoundaryHold(db, goalId) ||
    plannerScanFailures(db, goalId).length < GOAL_NOTE_SCAN_LIMIT
  )
    return false;
  audit.append("goal.v2-held", "goal", goalId, {
    triggerEventId,
    reason: "scan-incomplete",
  });
  return true;
}

export function planningState(
  db: Connection,
  goalId: string,
  triggerEventId: string,
) {
  return db
    .query<{
      attempts: number;
      settled: number;
      blocked: number;
      reason: string | null;
      rejectionEvent: string | null;
    }>(
      `
    SELECT count(*) FILTER (WHERE kind = 'goal.planner-authorized' AND NOT EXISTS (
        SELECT 1 FROM events r WHERE r.subject_id = ?1 AND r.subject_kind = 'goal'
          AND r.kind = 'goal.planner-rejected'
          AND json_extract(r.data, '$.reason') = 'scan-incomplete'
          AND json_extract(r.data, '$.executionId') = json_extract(events.data, '$.executionId')
      )) AS attempts,
      count(*) FILTER (WHERE kind = 'goal.planner-settled') AS settled,
      coalesce((SELECT kind = 'goal.v2-held' FROM events b
        WHERE b.subject_kind = 'goal' AND b.subject_id = ?1
          AND (b.kind = 'goal.boundary-hold-cleared' OR
            (b.kind = 'goal.v2-held' AND json_extract(b.data, '$.reason') IN ('credential-leak', 'scan-incomplete')))
        ORDER BY b.rowid DESC LIMIT 1), 0) AS blocked,
      (SELECT json_extract(last.data, '$.reason') FROM events last
       WHERE last.subject_kind = 'goal' AND last.subject_id = ?1
         AND last.kind = 'goal.planner-rejected' AND json_extract(last.data, '$.triggerEventId') = ?2
       ORDER BY last.rowid DESC LIMIT 1) AS reason,
      (SELECT last.id FROM events last
       WHERE last.subject_kind = 'goal' AND last.subject_id = ?1
         AND last.kind = 'goal.planner-rejected' AND json_extract(last.data, '$.triggerEventId') = ?2
       ORDER BY last.rowid DESC LIMIT 1) AS rejectionEvent
    FROM events WHERE subject_kind = 'goal' AND subject_id = ?1
      AND (kind = 'goal.v2-held' OR json_extract(data, '$.triggerEventId') = ?2)
  `,
    )
    .get(goalId, triggerEventId)!;
}
