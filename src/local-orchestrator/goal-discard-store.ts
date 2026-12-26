import { terminalTaskStage } from "../generated/domain/Workflow.ts";
import { stages } from "./conductor.ts";
import type { Connection } from "./store.ts";

const terminalStageList = stages
  .filter(terminalTaskStage)
  .map((stage) => `'${stage}'`)
  .join(", ");

export const v2GoalDiscardAuthorized = (goalId: string) => `
  EXISTS (SELECT 1 FROM events discard
    WHERE discard.subject_id = ${goalId} AND discard.subject_kind = 'goal'
      AND discard.kind = 'goal.discard-authorized'
      AND json_extract(discard.data, '$.workflow') = 'v2')`;

export function v2GoalDiscardOrigin(db: Connection, goalId: string) {
  return db
    .query<{ origin: string }>(
      `SELECT json_extract(data, '$.origin') AS origin FROM events
       WHERE subject_id = ? AND subject_kind = 'goal'
         AND kind = 'goal.discard-authorized' AND json_extract(data, '$.workflow') = 'v2'
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(goalId)?.origin;
}

export const goalExecution = (goalId: string) => `(goal_id = ${goalId}
  OR task_id IN (SELECT id FROM tasks WHERE goal_id = ${goalId}))`;

export function v2GoalDiscardTasks(db: Connection, goalId: string) {
  return db
    .query<{ id: string }>(
      `SELECT task_id AS id FROM task_stages WHERE goal_id = ?
        AND stage NOT IN (${terminalStageList})
        ORDER BY rowid`,
    )
    .all(goalId);
}

// Reconciliation runs with the launcher stopped, so it can also interrupt
// orphaned checks on nonterminal Tasks without an execution row.
export function interruptedV2GoalChecks(db: Connection) {
  return db
    .query<{ id: string }>(
      `SELECT c.id FROM check_runs c JOIN tasks t ON t.id = c.task_id
       JOIN goals g ON g.id = t.goal_id WHERE g.status = 'active'
       AND ${v2GoalDiscardAuthorized("g.id")} AND c.status = 'running' ORDER BY c.id`,
    )
    .all();
}

const terminalTaskChecks = (goalId: string) => `
  SELECT c.id FROM check_runs c JOIN task_stages s ON s.task_id = c.task_id
    WHERE s.goal_id = ${goalId} AND s.stage IN (${terminalStageList}) AND c.status = 'running'`;

export function runningTerminalTaskChecks(db: Connection, goalId: string) {
  return db
    .query<{ id: string }>(`${terminalTaskChecks("?")} ORDER BY c.id`)
    .all(goalId);
}

export const discardIdle = `
  NOT EXISTS (SELECT 1 FROM task_stages WHERE goal_id = g.id AND stage NOT IN (${terminalStageList}))
  AND NOT EXISTS (SELECT 1 FROM executions WHERE ${goalExecution("g.id")}
    AND status IN ('queued', 'running'))
  AND NOT EXISTS (SELECT 1 FROM check_runs c JOIN tasks t ON t.id = c.task_id
    WHERE t.goal_id = g.id AND c.status = 'running')`;

export function recoverableV2GoalDiscards(db: Connection) {
  return db
    .query<{ id: string }>(
      `SELECT g.id FROM goals g WHERE g.status = 'active'
       AND ${v2GoalDiscardAuthorized("g.id")}
       AND (EXISTS (${terminalTaskChecks("g.id")}) OR (${discardIdle}))`,
    )
    .all();
}

// A Task already sent through withdrawal can acquire a human hold. Leave
// that hold in place until the operator resumes it.
export function deferredV2GoalWithdrawals(db: Connection) {
  return db
    .query<{ id: string }>(
      `SELECT s.task_id AS id FROM task_stages s JOIN goals g ON g.id = s.goal_id
       JOIN events discard ON discard.subject_id = g.id AND discard.subject_kind = 'goal'
         AND discard.kind = 'goal.discard-authorized'
         AND json_extract(discard.data, '$.workflow') = 'v2'
       WHERE g.status = 'active' AND s.stage NOT IN (${terminalStageList})
         AND s.hold_reason IS NOT 'merged-unbound' AND s.hold_reason IS NOT 'withdraw-pending'
         AND (s.hold_reason IS NULL OR NOT EXISTS (
           SELECT 1 FROM events e WHERE e.subject_id = s.task_id AND e.kind = 'task.stage-changed'
             AND json_extract(e.data, '$.hold') = 'withdraw-pending'
             AND (e.rowid > discard.rowid OR e.rowid = (
               SELECT max(prior.rowid) FROM events prior
                 WHERE prior.subject_id = s.task_id AND prior.kind = 'task.stage-changed'
                   AND prior.rowid < discard.rowid
             ))
         ))`,
    )
    .all();
}
