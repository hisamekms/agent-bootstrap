import { decideTaskFlowChange, taskFlowFromAnyState } from "./conductor.ts";
import { canonicalJson } from "./model.ts";
import type { Connection } from "./store.ts";
import type { V2TaskAction } from "./v2-task-action-rules.ts";
import {
  transitionV2Task,
  v2HoldCommandRejected,
  type V2Task,
  type WorkflowAudit,
} from "./workflow-store.ts";

export const holdCommandRejected = "hold-command-rejected";

export type TaskHoldRejectionRequest =
  | {
      actor: "operator";
      origin: "cli" | "operator-ui";
      route:
        | V2TaskAction
        | "overturn-planner-answer"
        | "overturn-planner-answer-boundary"
        | "overturn-planner-answer-settlement";
    }
  | {
      actor: "planner";
      route: "task-replacement";
      executionId: string;
      invocationId: string;
    };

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
  request?: TaskHoldRejectionRequest,
) {
  // 同じ revision でも、別経路での拒否は記録する。
  if (
    request
      ? db
          .query(
            `SELECT 1 FROM events WHERE subject_kind = 'task' AND subject_id = ?
             AND kind = 'task.hold-command-rejected'
             AND json_extract(data, '$.revision') = ?
             AND json_extract(data, '$.request') = ?`,
          )
          .get(taskId, revision, canonicalJson(request))
      : hasRejectedTaskHold(db, taskId, revision)
  )
    return;
  audit.append("task.hold-command-rejected", "task", taskId, {
    revision,
    stage,
    holdReason,
    ...(request && { request }),
  });
}

export function recordRejectedTaskHold(
  db: Connection,
  audit: WorkflowAudit,
  state: V2Task,
  request?: TaskHoldRejectionRequest,
) {
  // 壊れた往復回数を含む段階遷移は保存できない。拒否の監査は残す。
  const fallback =
    Number.isSafeInteger(state.roundTrips) && state.roundTrips >= 0
      ? decideTaskFlowChange(
          state,
          taskFlowFromAnyState.holdAfterRejectedCommand,
        )
      : null;
  const stopped = fallback?.holdReason
    ? (transitionV2Task(db, audit, state.taskId, state.revision, {
        ...fallback,
        reason: holdCommandRejected,
      }) ?? state)
    : state;
  auditRejectedTaskHold(db, audit, stopped, request);
  return null;
}
