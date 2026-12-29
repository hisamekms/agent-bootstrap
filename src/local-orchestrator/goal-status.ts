import { ok, Workflow } from "../generated/domain/index.ts";
import type { Connection } from "./store.ts";
import type { WorkflowAudit } from "./workflow-store.ts";

const storedStatuses = {
  Active: "active",
  Done: "done",
  Cancelled: "cancelled",
} as const satisfies {
  [State in Workflow.GoalLifecycle["state"]]: Lowercase<State>;
};

export type StoredGoalStatus =
  (typeof storedStatuses)[keyof typeof storedStatuses];

export function storedGoalStatus(state: Workflow.GoalLifecycle["state"]) {
  return storedStatuses[state];
}

export function modelGoalStatus(value: unknown) {
  return Workflow.storedGoalStatus(typeof value === "string" ? value : "");
}

export function goalIsActive(value: unknown) {
  return Workflow.goalIsActive(modelGoalStatus(value));
}

export function validStoredGoalStatus(value: unknown) {
  return !Workflow.checkGoalStatusRecord({ status: modelGoalStatus(value) })
    .length;
}

export function parseStoredGoalStatus(
  value: unknown,
): StoredGoalStatus | "Unknown" {
  const state = modelGoalStatus(value);
  return state === "Unknown" ? state : storedGoalStatus(state);
}

// SQL の候補選択にもモデルの判定を使う。列名はホストのクエリ定義から渡す。
function goalStatusSql(column: string, matches: (value: string) => boolean) {
  const values = Object.values(storedStatuses).filter(matches);
  return `coalesce(${column} COLLATE BINARY IN (${values.map((value) => `'${value}'`).join(", ")}), 0)`;
}

export const activeGoalStatusSql = (column: string) =>
  goalStatusSql(column, goalIsActive);
export const knownGoalStatusSql = (column: string) =>
  goalStatusSql(column, validStoredGoalStatus);

const unchanged = { set: {}, events: {} };
export const goalLifecycleCommands: Workflow.GoalLifecycleCommands = {
  complete: Workflow.decideCompleteGoalLifecycle({
    Active: () => ok({ Done: unchanged }),
  }),
  reopen: Workflow.decideReopenGoalLifecycle({
    Done: () => ok({ Active: unchanged }),
  }),
  cancel: Workflow.decideCancelGoalLifecycle({
    Active: () => ok({ Cancelled: unchanged }),
  }),
};
export const goalLifecycle = Workflow.anyStateGoalLifecycleCommands(
  goalLifecycleCommands,
);

export function restoreGoalLifecycle(id: string, value: unknown) {
  const state = modelGoalStatus(value);
  if (state === "Unknown") return null;
  return Workflow.restoreGoalLifecycle({ id: id as Workflow.GoalId, state });
}

export const goalStatusRejected = "goal.status-record-rejected";
export const invalidGoalStatus = "invalid-goal-status";

export function readGoalStatus(db: Connection, id: string) {
  const row = db
    .query<{ status: unknown }>("SELECT status FROM goals WHERE id = ?")
    .get(id);
  return row && { status: parseStoredGoalStatus(row.status) };
}

const goalStatusRejectedSql = (id: string) => `EXISTS (
  SELECT 1 FROM events e WHERE e.subject_kind = 'goal'
    AND e.subject_id = ${id} AND e.kind = '${goalStatusRejected}'
)`;

export function validateStoredGoalStatus(
  db: Connection,
  audit: WorkflowAudit,
  goalId: string,
  status: unknown,
) {
  if (validStoredGoalStatus(status)) return true;
  if (!db.query(`SELECT 1 WHERE ${goalStatusRejectedSql("?")}`).get(goalId))
    audit.append(goalStatusRejected, "goal", goalId, {
      reason: invalidGoalStatus,
    });
  return false;
}

export function invalidGoalStatuses(db: Connection) {
  return db
    .query<{ id: string }>(
      `SELECT g.id FROM goals g WHERE NOT ${knownGoalStatusSql("g.status")}
      AND NOT ${goalStatusRejectedSql("g.id")}`,
    )
    .all();
}
