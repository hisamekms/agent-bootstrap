// 旧判定は origin/main (2f651595) の workflow-store.ts からそのまま抜粋。
import type { Connection } from "../../../src/local-orchestrator/store.ts";
import type { V2Task as StoredTask } from "../../../src/local-orchestrator/workflow-store.ts";

type V2Task = Pick<StoredTask, "stage" | "taskId" | "journalAttempt">;

export function v2CollisionRebuildPending(db: Connection, state: V2Task) {
  if (state.stage !== "implement") return false;
  const event = db
    .query<{ kind: string }>(
      `SELECT kind FROM events WHERE subject_kind = 'task' AND subject_id = ?1
        AND json_extract(data, '$.journalAttempt') = ?2 AND (
          (kind = 'task.operator-action' AND json_extract(data, '$.action') = 'rebuild') OR
          kind = 'task.collision-rebuild-carried' OR
          (kind = 'task.base-updated' AND json_extract(data, '$.rebuild') = 1)
        )
        ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId, state.journalAttempt);
  return event !== null && event.kind !== "task.base-updated";
}
