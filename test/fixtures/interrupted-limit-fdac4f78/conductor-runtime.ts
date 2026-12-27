// origin/main fdac4f785b50d98b43cd5b57d439090c19d64567 のイベント読み取りと判定。
// conductor-runtime.ts と workflow-store.ts から該当箇所を抽出し、テスト用に包む。
import type { Connection } from "../../../src/local-orchestrator/store.ts";
import type { Stage } from "../../../src/local-orchestrator/conductor.ts";

type Task = { id: string };
type V2Task = { taskId: string; stage: Stage };

export function v2ImplementationRoundStart(db: Connection, state: V2Task) {
  return (
    db
      .query<{ revision: number }>(
        `
    SELECT json_extract(data, '$.revision') AS revision FROM events
    WHERE kind = 'task.stage-changed' AND subject_kind = 'task' AND subject_id = ?
      AND json_extract(data, '$.to') = 'implement'
      AND (json_extract(data, '$.from') IS NOT 'implement'
        OR json_extract(data, '$.reason') IN ('candidate-rejected', 'investigator-executor-fix', 'operator-rebuild', 'scope-requested'))
    ORDER BY rowid DESC LIMIT 1
  `,
      )
      .get(state.taskId)?.revision ?? 0
  );
}

export class PreviousInterruptionRules {
  readonly #options: {
    store: { workflowRead: <T>(read: (db: Connection) => T) => T };
  };

  constructor(db: Connection) {
    this.#options = { store: { workflowRead: (read) => read(db) } };
  }

  lastStageReason(taskId: string, options?: { skipStageRetry: true }) {
    return this.#lastStageReason(taskId, options);
  }

  #lastStageReason(taskId: string, options?: { skipStageRetry: true }) {
    return this.#options.store.workflowRead(
      (db) =>
        db
          .query<{ reason: string }>(
            `SELECT json_extract(data, '$.reason') AS reason FROM events
         WHERE subject_kind = 'task' AND subject_id = ?1 AND kind = 'task.stage-changed'
           AND (?2 = 0 OR json_extract(data, '$.reason') NOT IN ('interrupted', 'executor-prompt-changed', 'executor-vm-not-started')
             OR json_extract(data, '$.hold') IS NOT NULL
             OR json_extract(data, '$.from') IS NOT json_extract(data, '$.to'))
         ORDER BY rowid DESC LIMIT 1`,
          )
          .get(taskId, options?.skipStageRetry ? 1 : 0)?.reason,
    );
  }

  recoveryReasons(task: Task) {
    const lastStageReason = this.#lastStageReason(task.id);
    const recoveryReason =
      lastStageReason === "interrupted" ||
      lastStageReason === "executor-prompt-changed" ||
      lastStageReason === "executor-vm-not-started"
        ? this.#lastStageReason(task.id, { skipStageRetry: true })
        : lastStageReason;
    return { lastStageReason, recoveryReason };
  }

  interruptionLimitReached(task: Task, state: V2Task) {
    const limitReached =
      state.stage === "implement"
        ? this.#options.store.workflowRead((db) => {
            const start = v2ImplementationRoundStart(db, state);
            return !!db
              .query(
                `
            SELECT 1 FROM events WHERE subject_kind = 'task' AND subject_id = ?1
              AND kind = 'task.stage-changed' AND json_extract(data, '$.reason') = 'interrupted'
              AND json_extract(data, '$.revision') > COALESCE((
                SELECT max(json_extract(data, '$.revision')) FROM events
                WHERE subject_kind = 'task' AND subject_id = ?1 AND kind = 'task.stage-changed'
                  AND json_extract(data, '$.reason') IN ('operator-resume', 'environment-resolution-resumed')
                  AND json_extract(data, '$.revision') >= ?2
              ), ?2) LIMIT 1
          `,
              )
              .get(task.id, start);
          })
        : this.#lastStageReason(task.id) === "interrupted";
    return limitReached;
  }
}
