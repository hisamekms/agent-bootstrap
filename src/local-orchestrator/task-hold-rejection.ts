import { decideTaskFlowChange, taskFlowFromAnyState } from "./conductor.ts";
import type { Connection } from "./store.ts";
import {
  transitionV2Task,
  type V2Task,
  type WorkflowAudit,
} from "./workflow-store.ts";

export function recordRejectedTaskHold(
  db: Connection,
  audit: WorkflowAudit,
  state: V2Task,
) {
  const reason = "hold-command-rejected";
  const fallback = decideTaskFlowChange(
    state,
    taskFlowFromAnyState.holdAfterRejectedCommand,
  );
  const stopped = fallback?.holdReason
    ? (transitionV2Task(db, audit, state.taskId, state.revision, {
        ...fallback,
        reason,
      }) ?? state)
    : state;
  audit.append("task.hold-command-rejected", "task", state.taskId, {
    revision: stopped.revision,
    stage: stopped.stage,
    holdReason: stopped.holdReason,
  });
  return null;
}
