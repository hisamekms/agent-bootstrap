import { decideTaskFlowChange, taskFlowFromAnyState } from "./conductor.ts";
import { canonicalJson } from "./model.ts";
import type { Connection } from "./store.ts";
import type { V2TaskAction } from "./v2-task-action-rules.ts";
import {
  transitionV2Task,
  v2HoldCommandRejected,
  type V2Task,
  type ReadV2Task,
  type WorkflowAudit,
} from "./workflow-store.ts";

export const holdCommandRejected = "hold-command-rejected";

export type ApprovalRejectionReason =
  "evidence-unreadable" | "binding-unreadable" | "stale-display";

export type TaskHoldRejectionRequest =
  | {
      actor: "host";
      route:
        | "automatic-recovery"
        | "host-outage-probe"
        | "advisory-boundary"
        | "journal-attempt-limit"
        | "investigator-routing"
        | "repair-action-record"
        | "operator-withdraw"
        | "goal-discard";
    }
  | {
      actor: "operator";
      origin: "cli" | "operator-ui";
      route:
        | V2TaskAction
        | "merge"
        | "answer-executor-question"
        | "approve-host-check"
        | "reject-host-check"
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
  {
    taskId,
    revision,
    stage,
    holdReason,
  }: Pick<V2Task, "taskId" | "revision"> & {
    stage?: unknown;
    holdReason?: string | null;
  },
  request?: TaskHoldRejectionRequest,
  reason?: ApprovalRejectionReason,
) {
  // 人と Planner の操作は経路ごとに記録する。ホストの自動処理は revision ごとに一度。
  if (
    request && request.actor !== "host"
      ? db
          .query(
            `SELECT 1 FROM events WHERE subject_kind = 'task' AND subject_id = ?
             AND kind = 'task.hold-command-rejected'
             AND json_extract(data, '$.revision') = ?
             AND json_extract(data, '$.request') = ?
             AND json_extract(data, '$.reason') IS ?`,
          )
          .get(taskId, revision, canonicalJson(request), reason ?? null)
      : hasRejectedTaskHold(db, taskId, revision)
  )
    return;
  audit.append("task.hold-command-rejected", "task", taskId, {
    revision,
    ...(stage !== undefined && { stage }),
    ...(holdReason !== undefined && { holdReason }),
    ...(request && { request }),
    ...(reason && { reason }),
  });
}

export function recordRejectedTaskHold(
  db: Connection,
  audit: WorkflowAudit,
  state: ReadV2Task,
  request?: TaskHoldRejectionRequest,
) {
  // 壊れた往復回数を含む段階遷移は保存できない。拒否の監査は残す。
  const fallback =
    state.holdReason === null &&
    Number.isSafeInteger(state.roundTrips) &&
    state.roundTrips >= 0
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
  auditRejectedTaskHold(
    db,
    audit,
    "storedStage" in stopped
      ? { ...stopped, stage: stopped.storedStage }
      : stopped,
    request,
  );
  return null;
}
