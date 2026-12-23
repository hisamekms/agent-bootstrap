import { decideTaskFlowChange, taskFlowFromAnyState } from "./conductor.ts";
import type { Connection } from "./store.ts";
import {
  transitionV2Task,
  v2HoldCommandRejected,
  type V2Task,
  type WorkflowAudit,
} from "./workflow-store.ts";

export const holdCommandRejected = "hold-command-rejected";

export function hasRejectedTaskHold(
  db: Connection,
  taskId: string,
  revision: number,
) {
  return !!db
    .query(`SELECT 1 WHERE ${v2HoldCommandRejected("?1", "?2")}`)
    .get(taskId, revision);
}

export function auditRejectedTaskHold(
  db: Connection,
  audit: WorkflowAudit,
  { taskId, revision, stage, holdReason }: V2Task,
) {
  if (hasRejectedTaskHold(db, taskId, revision)) return;
  audit.append("task.hold-command-rejected", "task", taskId, {
    revision,
    stage,
    holdReason,
  });
}

export function recordRejectedTaskHold(
  db: Connection,
  audit: WorkflowAudit,
  state: V2Task,
) {
  const fallback = decideTaskFlowChange(
    state,
    taskFlowFromAnyState.holdAfterRejectedCommand,
  );
  if (
    fallback?.holdReason &&
    hasRejectedTaskHold(db, state.taskId, state.revision)
  )
    return null;
  const stopped = fallback?.holdReason
    ? (transitionV2Task(db, audit, state.taskId, state.revision, {
        ...fallback,
        reason: holdCommandRejected,
      }) ?? state)
    : state;
  auditRejectedTaskHold(db, audit, stopped);
  return null;
}
