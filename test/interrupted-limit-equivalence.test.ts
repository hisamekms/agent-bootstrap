import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import {
  interruptionRetryReason,
  stageRetryReason,
} from "../src/generated/domain/Workflow.ts";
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
    ...(stage === "implement"
      ? ([
          { from: otherStage, to: stage, revision: "not-an-integer" },
          { from: otherStage, to: stage, revision: null },
        ] as const)
      : []),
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

function stageEventDatabase() {
  const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
    Database: new (path: string) => Connection;
  };
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE events (
      subject_kind TEXT, subject_id TEXT, kind TEXT, data TEXT
    ) STRICT`);
  return db;
}

test("モデルの既知のやり直し理由を SQL の候補が網羅する", () => {
  const model = readFileSync(
    new URL("../model/workflow/task-flow.dt", import.meta.url),
    "utf8",
  );
  const reasons = new Set([
    ...Array.from(model.matchAll(/"([a-z][a-z0-9-]*)"/g), (match) => match[1]!),
    ...records("check").flatMap(({ reason }) => (reason ? [reason] : [])),
  ]);
  const db = stageEventDatabase();
  try {
    const insert = db.query(
      "INSERT INTO events VALUES ('task', ?, 'task.stage-changed', ?)",
    );
    const state = { taskId: task.id, stage: "check" } as const;
    const record = (reason: string) =>
      JSON.stringify({ from: "check", to: "check", reason });
    for (const reason of reasons) {
      db.exec("DELETE FROM events");
      insert.run(task.id, record("interrupted"));
      insert.run(task.id, record(reason));
      assert.equal(
        lastV2StageReason(db, task.id, { skipStageRetry: true }),
        stageRetryReason(reason) ? undefined : reason,
        reason,
      );
      assert.equal(
        v2InterruptionLimitReached(db, state),
        reason === "interrupted" || interruptionRetryReason(reason),
        reason,
      );
    }
  } finally {
    db.close();
  }
});

test("回復の理由は fdac4f78 と一致し、中断上限は意図した並びだけが変わる", () => {
  const db = stageEventDatabase();
  try {
    const insert = db.query("INSERT INTO events VALUES (?, ?, ?, ?)");
    const previous = new PreviousInterruptionRules(db);
    let compared = 0;
    let changed = 0;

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
          // 壊れた revision の数え方が変わる implement は個別テストで確かめる。
          if (
            stage === "implement" &&
            history.some((record) => Object.hasOwn(record, "revision"))
          )
            continue;
          const lastRelevant = history.findLastIndex(
            ({ from, to, reason, hold }) =>
              from !== to ||
              hold != null ||
              (reason !== undefined &&
                reason !== "executor-vm-not-started" &&
                reason !== "executor-prompt-changed"),
          );
          const expectedChange =
            stage !== "implement" &&
            history[lastRelevant]?.reason === "interrupted" &&
            lastRelevant < history.length - 1;
          const before = previous.interruptionLimitReached(task, state);
          const after = v2InterruptionLimitReached(db, state);
          if (expectedChange) {
            assert.equal(before, false, context);
            assert.equal(after, true, context);
            changed++;
          } else {
            assert.equal(after, before, context);
            compared++;
          }
        }
      }
    }).immediate();
    assert.equal(compared, 30_368);
    assert.equal(changed, 2_100);
  } finally {
    db.close();
  }
});

test("保留・段階の変更は中断上限の検索を止める", () => {
  const db = stageEventDatabase();
  try {
    const insert = db.query("INSERT INTO events VALUES (?, ?, ?, ?)");
    for (const record of [
      {
        from: "check",
        to: "check",
        reason: "executor-vm-not-started",
        hold: "host-error",
      },
      { from: "implement", to: "check", reason: "executor-prompt-changed" },
    ]) {
      db.exec("DELETE FROM events");
      insert.run(
        "task",
        task.id,
        "task.stage-changed",
        JSON.stringify({
          from: "check",
          to: "check",
          reason: "interrupted",
          revision: 1,
        }),
      );
      insert.run(
        "task",
        task.id,
        "task.stage-changed",
        JSON.stringify({
          ...record,
          revision: 2,
        }),
      );
      assert.equal(
        v2InterruptionLimitReached(db, {
          taskId: task.id,
          stage: "check",
        }),
        false,
        JSON.stringify(record),
      );
    }
  } finally {
    db.close();
  }
});

test("壊れた中断と再開の記録はその Task の中断上限だけに影響する", () => {
  const db = stageEventDatabase();
  try {
    const record = db.query(
      "INSERT INTO events VALUES ('task', ?, 'task.stage-changed', ?)",
    );
    const reached = (taskId: string) =>
      v2InterruptionLimitReached(db, { taskId, stage: "implement" });
    for (const taskId of ["broken", "fresh", "interrupted"]) {
      record.run(
        taskId,
        JSON.stringify({
          from: "plan",
          to: "implement",
          reason: "planned",
          revision: 1,
        }),
      );
    }
    record.run(
      "interrupted",
      JSON.stringify({
        from: "implement",
        to: "implement",
        reason: "interrupted",
        revision: 2,
      }),
    );
    assert.deepEqual([reached("fresh"), reached("interrupted")], [false, true]);
    record.run(
      "fresh",
      JSON.stringify({
        from: "implement",
        to: "implement",
        reason: "operator-resume",
        revision: 3,
      }),
    );
    assert.equal(reached("interrupted"), true);
    record.run(
      "broken",
      JSON.stringify({
        from: "implement",
        to: "implement",
        reason: "operator-resume",
        revision: "999",
      }),
    );
    record.run(
      "broken",
      JSON.stringify({
        from: "implement",
        to: "implement",
        reason: "interrupted",
        revision: null,
      }),
    );
    assert.deepEqual([reached("fresh"), reached("interrupted")], [false, true]);
    assert.equal(reached("broken"), true);
  } finally {
    db.close();
  }
});
