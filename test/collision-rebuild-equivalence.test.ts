import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { stages } from "../src/local-orchestrator/conductor.ts";
import type { Connection } from "../src/local-orchestrator/store.ts";
import { v2CollisionRebuildPending } from "../src/local-orchestrator/workflow-store.ts";
import { v2CollisionRebuildPending as previousPending } from "./fixtures/collision-rebuild-2f651595/workflow-store.ts";

const journalAttempt = 2;
const taskId = "task";
const records = [
  ["task.operator-action", { action: "rebuild" }],
  ["task.collision-rebuild-carried", {}],
  ["task.base-updated", { rebuild: true }],
  ["task.stage-changed", { from: "check", to: "implement" }],
] as const;
const extraRecords = [
  ["task.operator-action", { action: "resume" }],
  ["task.base-updated", { rebuild: false }],
  ["task.base-updated", {}],
] as const;
const variants = [
  ...records.flatMap(([kind, data]) =>
    [
      journalAttempt,
      journalAttempt - 1,
      undefined,
      null,
      String(journalAttempt),
    ].map((attempt) => ({
      subjectKind: "task",
      subjectId: taskId,
      kind,
      data: JSON.stringify({ ...data, journalAttempt: attempt }),
    })),
  ),
  ...extraRecords.map(([kind, data]) => ({
    subjectKind: "task",
    subjectId: taskId,
    kind,
    data: JSON.stringify({ ...data, journalAttempt }),
  })),
  // JSON.stringify では 2.0 が 2 になるため、記録上の表記をそのまま渡す。
  ...["2.0", "2.5"].map((attempt) => ({
    subjectKind: "task",
    subjectId: taskId,
    kind: "task.operator-action",
    data: `{"action":"rebuild","journalAttempt":${attempt}}`,
  })),
  ...(
    [
      ["goal", taskId],
      ["task", "other-task"],
    ] as const
  ).map(([subjectKind, subjectId]) => ({
    subjectKind,
    subjectId,
    kind: "task.operator-action",
    data: JSON.stringify({ action: "rebuild", journalAttempt }),
  })),
];

type Event = (typeof variants)[number];

function* histories(
  remaining: number,
  history: readonly Event[] = [],
): Generator<readonly Event[]> {
  yield history;
  if (remaining === 0) return;
  for (const event of variants)
    yield* histories(remaining - 1, [...history, event]);
}

test(
  "作り直し未了の判定が全段階と長さ 0〜4 の記録で 2f651595 と一致する",
  // 約 440 万件の総当たりが CI で 60 秒を超えたため、120 秒まで許す。
  { timeout: 120_000 },
  () => {
    const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
      Database: new (path: string) => Connection;
    };
    const db = new Database(":memory:");
    try {
      db.exec(`CREATE TABLE events (
      subject_kind TEXT, subject_id TEXT, kind TEXT, data TEXT CHECK (json_valid(data))
    ) STRICT`);
      const clear = db.query("DELETE FROM events");
      const insert = db.query("INSERT INTO events VALUES (?, ?, ?, ?)");
      let comparisons = 0;
      let differences = 0;
      let firstDifference: unknown;
      db.transaction(() => {
        for (const history of histories(4)) {
          clear.run();
          for (const { subjectKind, subjectId, kind, data } of history)
            insert.run(subjectKind, subjectId, kind, data);
          for (const stage of stages) {
            const state = { taskId, stage, journalAttempt };
            const previous = previousPending(db, state);
            const current = v2CollisionRebuildPending(db, state);
            comparisons++;
            if (previous !== current) {
              differences++;
              firstDifference ??= { history, stage, previous, current };
            }
          }
        }
      }).deferred();
      console.log(
        `作り直し未了の比較 ${comparisons} 件、差分 ${differences} 件`,
      );
      assert.equal(comparisons, 4_415_048);
      assert.equal(differences, 0, JSON.stringify(firstDifference));
    } finally {
      db.close();
    }
  },
);
