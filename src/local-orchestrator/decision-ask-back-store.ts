import type { Connection } from "./store.ts";
import type { WorkflowAudit } from "./workflow-store.ts";

export const decisionAskBackRequested = "decision.ask-back-requested";
export const decisionAskBackFinished = "decision.ask-back-finished";

type RequestKey = {
  kind: "goal" | "task";
  id: string;
  eventId: string;
};

export type DecisionAskBackFailure =
  | "config-invalid"
  | "timed-out"
  | "failed"
  | "session-unavailable"
  | "invalid-answer"
  | "credential-leak"
  | "scan-incomplete";

export type DecisionAskBackResult =
  { answer: string } | { failure: DecisionAskBackFailure };

export function pendingDecisionAskBack(db: Connection, key: RequestKey) {
  return db
    .query<{ questionId: string; executionId: string }>(
      `SELECT json_extract(r.data, '$.questionId') AS questionId,
              json_extract(r.data, '$.executionId') AS executionId
       FROM events r
       WHERE r.id = ? AND r.subject_kind = ? AND r.subject_id = ?
         AND r.kind = '${decisionAskBackRequested}'
         AND NOT EXISTS (
           SELECT 1 FROM events f
           WHERE f.subject_kind = r.subject_kind AND f.subject_id = r.subject_id
             AND f.kind = '${decisionAskBackFinished}'
             AND json_extract(f.data, '$.executionId') = json_extract(r.data, '$.executionId')
         )`,
    )
    .get(key.eventId, key.kind, key.id);
}

export function finishDecisionAskBack(
  db: Connection,
  audit: WorkflowAudit,
  key: RequestKey,
  result: DecisionAskBackResult,
) {
  const pending = pendingDecisionAskBack(db, key);
  if (!pending) return false;
  audit.append(decisionAskBackFinished, key.kind, key.id, {
    ...pending,
    ...("answer" in result ? { ...result, trust: "untrusted-data" } : result),
  });
  return true;
}
