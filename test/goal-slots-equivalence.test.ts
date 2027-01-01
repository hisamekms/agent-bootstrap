import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { Connection } from "../src/local-orchestrator/store.ts";
import {
  isStartableV2Task,
  retryableV2PlanIds,
  startableV2TaskIds,
  v2GoalSlotReadyEvent,
  v2PacingTargetRelease,
  v2SlotReleased,
  type V2Task,
} from "../src/local-orchestrator/workflow-store.ts";
import * as previous from "./fixtures/goal-slots-450313d0/workflow-store.ts";

const goalId = "goal";
const taskIds = ["a", "b", "c"];
const base = "a".repeat(40);
const at = (eventOrder: number) =>
  new Date(Date.UTC(2026, 11, 31, 0, 0, 0, eventOrder)).toISOString();

function task(taskId: string, baseMainCommit: string | null = null): V2Task {
  return {
    taskId,
    goalId,
    stage: "plan",
    holdReason: null,
    branch: null,
    baseMainCommit,
    candidateCommit: null,
    candidateDigest: null,
    patchId: null,
    journalAttempt: 1,
    prNumber: null,
    roundTrips: 0,
    collisions: 0,
    workSessionId: null,
    checkDigest: null,
    revision: 1,
    updatedAt: at(1),
  };
}

const unused = () => assert.fail("unexpected database operation");

function captureSql(run: (db: Connection) => unknown) {
  const queries: string[] = [];
  run({
    query(sql) {
      queries.push(sql);
      return { all: () => [], get: () => null, iterate: unused, run: unused };
    },
    exec: unused,
    close: unused,
    transaction: unused,
  });
  assert.equal(queries.length, 1);
  return queries[0]!;
}

test("枠を判定する 3 つの SQL が 450313d0 と一文字ずつ一致する", () => {
  // 312c0c70 で保存したクエリ本体は 450313d0 でも同じ。
  const slots = readFileSync(
    new URL(
      "./fixtures/runnable-task-stage-312c0c70/first-v2-tasks.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const runnable =
    "s.stage IN ('plan', 'implement', 'check', 'ai-review') AND s.hold_reason IS NULL";
  assert.equal(
    captureSql((db) => startableV2TaskIds(db, 1)),
    `${slots} AND ${runnable}
        ORDER BY coalesce(s.released, s.registered), t.rowid`,
  );
  assert.equal(
    captureSql((db) => isStartableV2Task(db, "a", 1)),
    `${slots} AND ${runnable} AND s.task_id = ?`,
  );
  assert.equal(
    captureSql((db) => retryableV2PlanIds(db, at(1), 1)),
    `${slots}
    AND (s.stage = 'plan' AND s.hold_reason = 'base-unavailable') AND s.updated_at <= ?
    ORDER BY coalesce(s.released, s.registered), t.rowid`,
  );
});

type ReplayEvent = NonNullable<ReturnType<typeof v2PacingTargetRelease>>;
type SlotFields = Omit<ReplayEvent, "taskId" | "at" | "eventOrder">;
const stages = ["plan", "implement", "done", "withdrawn", "unknown"];
const holds = [null, "executor-question", "other"];
const reasons = [null, "other", "investigator-release-slot"];

function* slotUpdates(): Generator<SlotFields> {
  for (const stage of stages)
    for (const savedBase of [null, base])
      for (const hold of holds)
        for (const reason of reasons)
          yield { stage, base: savedBase, hold, reason };
  // task.repair-slot-acquired の読み取り結果。
  yield { stage: null, base: null, hold: null, reason: null };
}

function replayEvent(
  taskId: string,
  eventOrder: number,
  fields: SlotFields,
): ReplayEvent {
  return { taskId, eventOrder, at: at(eventOrder), ...fields };
}

test("枠の再生を 3 Task の記録の全順序で比較する", { timeout: 30_000 }, () => {
  const registration = taskIds.map((id, index) =>
    replayEvent(id, index + 1, {
      stage: "plan",
      base: null,
      hold: null,
      reason: null,
    }),
  );
  let history: ReplayEvent[] = registration;
  // この総当たりでは SQLite が返す行を渡し、実際の JSON 抽出と SQL の実行は下で確かめる。
  const db: Connection = {
    query<T>() {
      return {
        all: (goal, filter) => {
          assert.equal(goal, goalId);
          return (
            filter === null
              ? history
              : history.filter((event) => event.taskId === filter)
          ) as T[];
        },
        get: unused,
        iterate: unused,
        run: unused,
      };
    },
    exec: unused,
    close: unused,
    transaction: unused,
  };

  const variants = [...slotUpdates()];
  const updatesAt = (order: number) =>
    taskIds.flatMap((id) =>
      variants.map((fields) => replayEvent(id, order, fields)),
    );
  const tasks = taskIds.map((id) => task(id));
  let histories = 0;
  let comparisons = 0;

  function compareReplay(
    kind: string,
    id: string,
    expected: ReplayEvent | undefined,
    actual: ReplayEvent | undefined,
  ) {
    comparisons++;
    if (!isDeepStrictEqual(actual, expected))
      assert.deepEqual(actual, expected, JSON.stringify({ kind, id, history }));
  }

  function compareHistory(events: ReplayEvent[]) {
    history = events;
    histories++;
    for (const candidate of tasks) {
      for (const limit of [1, 2]) {
        compareReplay(
          `ready (${limit})`,
          candidate.taskId,
          previous.v2GoalSlotReadyEvent(db, candidate, limit),
          v2GoalSlotReadyEvent(db, candidate, limit),
        );
      }
      compareReplay(
        "pacing release",
        candidate.taskId,
        previous.v2PacingTargetRelease(db, goalId, candidate.taskId),
        v2PacingTargetRelease(db, goalId, candidate.taskId),
      );
    }
  }

  compareHistory(registration);
  const secondUpdates = updatesAt(5);
  for (const first of updatesAt(4)) {
    compareHistory([...registration, first]);
    for (const second of secondUpdates)
      compareHistory([...registration, first, second]);
  }

  // 3 Task がすべて更新されるときは、数え方が同じ段階と理由を代表値に絞る。
  const representative = variants.filter(
    ({ stage, reason }) =>
      (stage === "implement" || stage === "done" || stage === null) &&
      reason !== "other",
  );
  const representativeAt = (id: string, order: number) =>
    representative.map((fields) => replayEvent(id, order, fields));
  for (const firstId of taskIds) {
    for (const secondId of taskIds.filter((id) => id !== firstId)) {
      const thirdId = taskIds.find((id) => id !== firstId && id !== secondId)!;
      const secondEvents = representativeAt(secondId, 5);
      const thirdEvents = representativeAt(thirdId, 6);
      for (const first of representativeAt(firstId, 4))
        for (const second of secondEvents)
          for (const third of thirdEvents)
            compareHistory([...registration, first, second, third]);
    }
  }

  // A → B → A も調べる。質問待ちによる除外は上で比較済みなので、ここでは返却位置に絞る。
  const interleavedAt = (id: string, order: number) =>
    representativeAt(id, order).filter(({ hold }) => hold === null);
  for (const firstId of taskIds) {
    for (const secondId of taskIds.filter((id) => id !== firstId)) {
      const secondEvents = interleavedAt(secondId, 5);
      const thirdEvents = interleavedAt(firstId, 6);
      for (const first of interleavedAt(firstId, 4))
        for (const second of secondEvents)
          for (const third of thirdEvents)
            compareHistory([...registration, first, second, third]);
    }
  }
  assert.equal(histories, 172_927);
  assert.equal(comparisons, 1_556_343);
  console.log(`枠の再生 ${histories} 履歴、比較 ${comparisons} 件、差分 0 件`);
});

function slotDatabase() {
  const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
    Database: new (path: string) => Connection;
  };
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE events (subject_id TEXT, subject_kind TEXT, kind TEXT, data TEXT, at TEXT);
    CREATE TABLE tasks (id TEXT, goal_id TEXT, status TEXT);
    CREATE TABLE goals (id TEXT, status TEXT);
    CREATE TABLE goal_workflows (goal_id TEXT, workflow TEXT);
    CREATE TABLE task_stages (
      task_id TEXT, goal_id TEXT, stage TEXT, hold_reason TEXT, base_main_commit TEXT,
      updated_at TEXT, revision INTEGER
    );
    CREATE TABLE executions (task_id TEXT, status TEXT, mode TEXT);
    INSERT INTO goals VALUES ('goal', 'active');
    INSERT INTO goal_workflows VALUES ('goal', 'v2');
    INSERT INTO tasks VALUES ('a', 'goal', 'registered'), ('b', 'goal', 'registered');
  `);
  const insert = db.query("INSERT INTO events VALUES (?, 'task', ?, ?, ?)");
  return {
    db,
    record(
      id: string,
      order: number,
      data: object,
      kind = "task.stage-changed",
    ) {
      insert.run(id, kind, JSON.stringify(data), at(order));
    },
    [Symbol.dispose]: () => db.close(),
  };
}

test("拒否された段階記録による SQL と再生のずれが 450313d0 と一致する", () => {
  using fixture = slotDatabase();
  const { db, record } = fixture;
  const waiting = task("b");
  record("a", 1, { to: "plan" });
  record("b", 2, { to: "plan" });
  record("a", 3, { to: "implement", base });
  record(
    "a",
    4,
    { recordRevision: "2", request: { route: "stage-record" } },
    "task.hold-command-rejected",
  );
  db.exec(`
    INSERT INTO task_stages VALUES
      ('a', 'goal', 'implement', NULL, '${base}', '${at(3)}', 2),
      ('b', 'goal', 'plan', NULL, NULL, '${at(2)}', 1);
  `);
  assert.deepEqual(startableV2TaskIds(db, 1), [{ taskId: "b" }]);
  const ready = () => {
    const actual = v2GoalSlotReadyEvent(db, waiting, 1);
    assert.deepEqual(actual, previous.v2GoalSlotReadyEvent(db, waiting, 1));
    return actual;
  };
  // SQL は拒否された a を除く。再生は a の記録を読んで枠を数える。
  assert.equal(ready(), undefined);

  db.exec("INSERT INTO executions VALUES ('a', 'running', 'implement')");
  assert.deepEqual(startableV2TaskIds(db, 1), []);
  record("a", 5, { to: "done", base });
  // 実行が残る間は SQL が枠を数える。再生は段階記録の時刻で空いたとみなす。
  assert.deepEqual(startableV2TaskIds(db, 1), []);
  assert.equal(ready()?.at, at(5));

  db.exec("UPDATE executions SET status = 'finished'");
  assert.deepEqual(startableV2TaskIds(db, 1), [{ taskId: "b" }]);
  assert.equal(ready()?.at, at(5));
});

test("壊れた base と移動先の欠けた段階記録の扱いが 450313d0 と一致する", () => {
  using fixture = slotDatabase();
  const { db, record } = fixture;
  const release = () => {
    const actual = v2PacingTargetRelease(db, goalId, "a");
    assert.deepEqual(actual, previous.v2PacingTargetRelease(db, goalId, "a"));
    return actual;
  };
  for (const savedBase of [0, false, {}, [], "", null, undefined]) {
    db.exec("DELETE FROM events");
    record("a", 1, { to: "unknown", base: savedBase });
    record("a", 2, { to: "withdrawn" });
    assert.equal(release()?.eventOrder, savedBase == null ? undefined : 2);
  }
  for (const to of [undefined, null, "", 0, false]) {
    db.exec("DELETE FROM events");
    record("a", 1, { to, base });
    record("a", 2, {
      to: "implement",
      base,
      reason: "investigator-release-slot",
    });
    assert.equal(release()?.eventOrder, 2);
    // base・hold・reason を無視し、直前の状態から返却だけを取り消す。
    record("a", 3, {
      to,
      hold: "executor-question",
      reason: "investigator-release-slot",
    });
    assert.equal(release(), undefined);
    // SQL は返却理由を読み、取り直しの記録種別が来るまでは返却済みと判定する。
    assert.equal(v2SlotReleased(db, "a"), true);
    assert.equal(v2SlotReleased(db, "a"), previous.v2SlotReleased(db, "a"));
    const candidate = task("a", base);
    const actual = v2GoalSlotReadyEvent(db, candidate, 1);
    assert.deepEqual(actual, previous.v2GoalSlotReadyEvent(db, candidate, 1));
    assert.equal(actual?.eventOrder, 1);
    record("a", 4, { to: "done" });
    assert.equal(release()?.eventOrder, 4);
    record("a", 5, {}, "task.repair-slot-acquired");
    assert.equal(v2SlotReleased(db, "a"), false);
    assert.equal(v2SlotReleased(db, "a"), previous.v2SlotReleased(db, "a"));
  }
});

test("枠を返し直すと今回の返却位置で候補が開始可能になる", () => {
  using fixture = slotDatabase();
  const { db, record } = fixture;
  const candidate = task("b");
  const released = { to: "plan", reason: "investigator-release-slot" };
  const readyOrder = () => {
    const ready = v2GoalSlotReadyEvent(db, candidate, 1);
    assert.deepEqual(ready, previous.v2GoalSlotReadyEvent(db, candidate, 1));
    return ready?.eventOrder;
  };
  record("a", 1, { to: "plan" });
  record("b", 2, { to: "plan" });
  record("a", 3, released);
  assert.equal(readyOrder(), 3);
  record("b", 4, released);
  assert.equal(readyOrder(), undefined);
  record("a", 5, released);
  assert.equal(readyOrder(), 5);
});

test("移動先のない初回記録でも返却理由があれば返却済みで登録する", () => {
  using fixture = slotDatabase();
  const { db, record } = fixture;
  record("b", 1, { to: "plan" });
  record("a", 2, { base, reason: "investigator-release-slot" });
  const candidate = task("a");
  const ready = v2GoalSlotReadyEvent(db, candidate, 1);
  assert.deepEqual(ready, previous.v2GoalSlotReadyEvent(db, candidate, 1));
  // a は開始済みでも、返却したので先に並ぶ b が空けるまで待つ。
  assert.equal(ready, undefined);
});

test("返却位置の引き継ぎと取り直しによる Pacing の枠の復帰を 450313d0 と比較する", () => {
  using fixture = slotDatabase();
  const { db, record } = fixture;
  record("a", 1, { to: "implement", base });
  record("b", 2, { to: "plan" });
  record("a", 3, {
    to: "implement",
    base,
    reason: "investigator-release-slot",
  });
  assert.equal(v2PacingTargetRelease(db, goalId, "a")?.eventOrder, 3);
  record("b", 4, { to: "plan", reason: "investigator-release-slot" });
  record("a", 5, { to: "check", base });
  const candidate = task("a", base);
  const afterStage = v2GoalSlotReadyEvent(db, candidate, 1);
  assert.deepEqual(afterStage, previous.v2GoalSlotReadyEvent(db, candidate, 1));
  // a は 5 で並び直さず、b が返した 4 から開始できる。
  assert.equal(afterStage?.eventOrder, 4);

  record("a", 6, {}, "task.repair-slot-acquired");
  const ready = v2GoalSlotReadyEvent(db, candidate, 1);
  assert.equal(ready, previous.v2GoalSlotReadyEvent(db, candidate, 1));
  assert.equal(ready, undefined);
  const release = v2PacingTargetRelease(db, goalId, "a");
  assert.equal(release, previous.v2PacingTargetRelease(db, goalId, "a"));
  assert.equal(release, undefined);
});
