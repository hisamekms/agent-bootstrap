// 312c0c70 の開始候補クエリ。枠の SQL は同じ版の評価結果を固定する。
import { readFileSync } from "node:fs";
import type { Connection } from "../../../src/local-orchestrator/store.ts";

const slotsSql = readFileSync(
  new URL("./first-v2-tasks.sql", import.meta.url),
  "utf8",
);
const firstV2Tasks = () => slotsSql;

function sqlList(values: readonly string[]) {
  return values.map((value) => `'${value}'`).join(", ");
}

const runnableStageList = sqlList(["plan", "implement", "check", "ai-review"]);
export { runnableStageList };

const runnableV2Stage = `s.stage IN (${runnableStageList}) AND s.hold_reason IS NULL`;

export function startableV2TaskIds(
  db: Connection,
  maxActiveTasksPerGoal: number,
) {
  return db
    .query<{ taskId: string }>(
      `${firstV2Tasks()} AND ${runnableV2Stage}
        ORDER BY coalesce(s.released, s.registered), t.rowid`,
    )
    .all(maxActiveTasksPerGoal);
}

export function isStartableV2Task(
  db: Connection,
  taskId: string,
  maxActiveTasksPerGoal: number,
) {
  return (
    db
      .query(`${firstV2Tasks()} AND ${runnableV2Stage} AND s.task_id = ?`)
      .get(maxActiveTasksPerGoal, taskId) !== null
  );
}
