import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { stages, type Stage } from "../src/local-orchestrator/conductor.ts";
import type { Connection } from "../src/local-orchestrator/store.ts";
import {
  lastV2StageReason,
  v2InterruptionLimitReached,
  v2StageRecoveryReasons,
} from "../src/local-orchestrator/workflow-store.ts";
import { PreviousInterruptionRules } from "./fixtures/interrupted-limit-fdac4f78/conductor-runtime.ts";

const task = { id: "task" };

test("段階の理由を読む SQL が fdac4f78 と一文字ずつ一致する", () => {
  const queries: string[] = [];
  const unused = () => assert.fail("unexpected database operation");
  const db: Connection = {
    query(sql) {
      queries.push(sql);
      return { get: () => null, all: unused, iterate: unused, run: unused };
    },
    exec: unused,
    close: unused,
    transaction: unused,
  };
  const previous = new PreviousInterruptionRules(db);
  for (const options of [undefined, { skipStageRetry: true }] as const) {
    previous.lastStageReason(task.id, options);
    lastV2StageReason(db, task.id, options);
    assert.equal(queries.length, 2);
    assert.equal(queries[1], queries[0]);
    queries.length = 0;
  }
});

type RecordData = {
  from: Stage;
  to: Stage;
  reason?: string;
  hold?: string | null;
  revision?: unknown;
};

function records(stage: Stage): RecordData[] {
  const same = { from: stage, to: stage };
  const otherStage = stage === "check" ? "implement" : "check";
  return [
    { ...same, reason: "interrupted" },
    { ...same, reason: "executor-prompt-changed" },
    { ...same, reason: "executor-vm-not-started" },
    { ...same, reason: "operator-resume" },
    { ...same, reason: "environment-resolution-resumed" },
    { ...same, reason: "candidate-rejected" },
    { ...same, reason: "unknown-reason" },
    { ...same, reason: "interrupted", hold: "interrupted-limit" },
    { ...same, reason: "executor-prompt-changed", hold: "" },
    { from: otherStage, to: stage, reason: "interrupted" },
    { from: stage, to: otherStage, reason: "check-passed" },
    { ...same, reason: "interrupted", revision: "not-an-integer" },
    { ...same, reason: "interrupted", revision: undefined },
    { ...same, reason: "operator-resume", revision: "3" },
    { ...same, reason: "operator-resume", revision: null },
    { ...same },
  ];
}

function* histories(
  variants: readonly RecordData[],
  remaining: number,
  history: readonly RecordData[] = [],
): Generator<readonly RecordData[]> {
  yield history;
  if (remaining === 0) return;
  for (const record of variants)
    yield* histories(variants, remaining - 1, [...history, record]);
}

test("全段階で回復の理由と中断上限が fdac4f78 と一致する", () => {
  const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
    Database: new (path: string) => Connection;
  };
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE events (
      subject_kind TEXT, subject_id TEXT, kind TEXT, data TEXT
    ) STRICT`);
    const insert = db.query("INSERT INTO events VALUES (?, ?, ?, ?)");
    const previous = new PreviousInterruptionRules(db);

    db.transaction(() => {
      for (const stage of stages) {
        const state = { stage, taskId: task.id };
        for (const history of histories(records(stage), 3)) {
          db.exec("DELETE FROM events");
          history.forEach((record, index) =>
            insert.run(
              "task",
              task.id,
              "task.stage-changed",
              JSON.stringify({ revision: index + 1, ...record }),
            ),
          );
          const unrelated = JSON.stringify({
            from: stage,
            to: stage,
            reason: "interrupted",
            revision: 99,
          });
          insert.run("goal", task.id, "task.stage-changed", unrelated);
          insert.run("task", "another-task", "task.stage-changed", unrelated);
          insert.run("task", task.id, "task.other", unrelated);

          const context = JSON.stringify({ stage, history });
          assert.deepEqual(
            v2StageRecoveryReasons(db, task.id),
            previous.recoveryReasons(task),
            context,
          );
          assert.equal(
            lastV2StageReason(db, task.id, { skipStageRetry: true }),
            previous.lastStageReason(task.id, { skipStageRetry: true }),
            context,
          );
          assert.equal(
            v2InterruptionLimitReached(db, task.id, state),
            previous.interruptionLimitReached(task, state),
            context,
          );
        }
      }
    }).immediate();
  } finally {
    db.close();
  }
});
