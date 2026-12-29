import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import {
  maxTaskRepairs,
  repairStageProgressed,
} from "../src/generated/domain/Workflow.ts";
import { stages, type Stage } from "../src/local-orchestrator/conductor.ts";
import { repairActions } from "../src/local-orchestrator/investigator.ts";
import {
  isRepairableStage,
  latestRepair,
  repairAction,
  repairActionLimit,
  settleRepairOnTransition,
} from "../src/local-orchestrator/repair-store.ts";
import type { StopReason } from "../src/local-orchestrator/stop-reasons.ts";
import type { Connection } from "../src/local-orchestrator/store.ts";
import type {
  V2Task,
  WorkflowAudit,
} from "../src/local-orchestrator/workflow-store.ts";
import * as previous from "./fixtures/repair-limits-4ec3385e/repair-store.ts";
import { settleRepairOnTransition as previousSettlement } from "./fixtures/repair-settlement-f9dcd1aa/repair-store.ts";

// 壊れた保存済みの修復記録（action、cause、JSON）を人に渡し、
// 同じ tick のほかの Task を処理する振り分けは 4ec3385e との意図的な差で、比較対象外。
test("repair limits and stages match 4ec3385e", () => {
  const unknowns = ["", "unknown", null, undefined];
  const stageInputs = [
    ...stages,
    ...unknowns,
    ...stages.flatMap((stage) => [stage.toUpperCase(), ` ${stage} `]),
  ];
  const oldLimits = new Map<unknown, number>(
    Object.entries(previous.repairActionLimits),
  );
  const actions = Object.keys(previous.repairActionLimits);
  const oldStages: ReadonlySet<unknown> = previous.repairableStages;
  const actionInputs = [
    ...actions,
    ...unknowns,
    "constructor",
    "__proto__",
    ...actions.flatMap((action) => [action.toUpperCase(), ` ${action} `]),
  ];
  assert.deepEqual(repairActions, actions);
  assert.equal(maxTaskRepairs(), previous.MAX_TASK_REPAIRS);
  for (const stage of stageInputs) {
    assert.equal(
      isRepairableStage(stage),
      oldStages.has(stage),
      JSON.stringify(stage),
    );
  }
  for (const input of actionInputs) {
    const action = repairAction(input);
    const oldAction = actions.find((value) => value === input);
    assert.equal(action, oldAction, JSON.stringify(input));
    assert.equal(
      action && repairActionLimit(action),
      oldLimits.get(input),
      JSON.stringify(input),
    );
  }
  console.log(
    `修復上限の旧新比較 ${1 + stageInputs.length + actionInputs.length} 件、差分 0 件`,
  );
});

// 各入力のイベントは比較中に変わらない。実際の SQL で一度読んだ行を、
// その入力の新旧判定で共有する。
function snapshotForTask(db: Connection, taskId: string): Connection {
  const queries = new Map<string, ReturnType<Connection["query"]>>();
  return {
    exec: db.exec.bind(db),
    transaction: db.transaction.bind(db),
    close: db.close.bind(db),
    query<Row>(sql: string): ReturnType<typeof db.query<Row>> {
      if (!queries.has(sql)) {
        const statement = db.query(sql);
        const row = statement.get(taskId);
        queries.set(sql, {
          get(...values) {
            assert.deepEqual(values, [taskId]);
            return row;
          },
          all: statement.all.bind(statement),
          iterate: statement.iterate.bind(statement),
          run: statement.run.bind(statement),
        });
      }
      return queries.get(sql)! as ReturnType<typeof db.query<Row>>;
    },
  };
}

test("repair settlement matches f9dcd1aa", () => {
  const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
    Database: new (path: string) => Connection;
  };
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE events (
      subject_kind TEXT, subject_id TEXT, kind TEXT, data TEXT
    ) STRICT`);
    const insert = db.query(
      "INSERT INTO events VALUES ('task', ?, 'task.repair-state', ?)",
    );
    const seed = { revision: 4, cause: "infrastructure", executionId: "run" };
    // latestRepair が null を返す 6 入力は、f9dcd1aa との意図的な差
    // （#499 で壊れた記録を決着させなくした）なので旧新の比較対象外。
    // この 6 入力で確かめるのは決着記録が 0 件であることだけ。
    // 旧新の等価比較は残る 23 入力・428,582 件で行う。
    const corruptRepairs = [
      "{",
      "null",
      JSON.stringify({ ...seed, status: "failed" }),
      JSON.stringify({ ...seed, status: "unknown" }),
      JSON.stringify({ ...seed, status: "repairing", action: "constructor" }),
      JSON.stringify({ ...seed, status: "repairing" }),
    ];
    const repairs = [
      undefined,
      ...corruptRepairs,
      JSON.stringify({ ...seed, status: "fixed" }),
      JSON.stringify({
        ...seed,
        status: "repairing",
        action: "release-slot",
        executionId: "slot-run",
      }),
      JSON.stringify({
        ...seed,
        status: "repairing",
        action: "restart-workplace-component",
        executionId: undefined,
      }),
      JSON.stringify({
        ...seed,
        status: "repairing",
        action: "retry-stage",
        executionId: undefined,
      }),
      ...[3, 4, 5].flatMap((revision) => [
        JSON.stringify({ ...seed, revision, status: "investigating" }),
        ...repairActions.map((action) =>
          JSON.stringify({ ...seed, revision, status: "repairing", action }),
        ),
      ]),
    ];
    const stageInputs: readonly Stage[] = [
      ...stages,
      // SQLite の型注釈を外れた値を決着処理に直接渡し、旧判定と比較する。
      "unknown-stage" as Stage,
      "constructor" as Stage,
      " PLAN " as Stage,
    ];
    const at = "2026-12-29T00:00:00.000Z";
    const state: V2Task = {
      taskId: "task",
      goalId: "goal",
      revision: seed.revision,
      updatedAt: at,
      stage: "plan",
      holdReason: null,
      branch: null,
      baseMainCommit: null,
      candidateCommit: null,
      candidateDigest: null,
      patchId: null,
      journalAttempt: 0,
      prNumber: null,
      roundTrips: 0,
      collisions: 0,
      workSessionId: null,
      checkDigest: null,
    };
    const holdReasons = [
      null,
      "",
      "host-error",
      "auth-required",
      "withdraw-pending",
      "credential-leak",
      "needs-scope",
      "scope-replan",
      "task-budget",
      "unknown-hold",
      "rate-limit",
    ];
    const stops: readonly (StopReason | undefined)[] = [
      undefined,
      {
        kind: "recoverable",
        code: "host-network-outage",
        condition: { kind: "condition", outageEventId: "outage" },
        deadlineMs: Date.parse(at) + 60_000,
      },
      { kind: "human-only", code: "host-error", diagnosable: true },
      { kind: "human-only", code: "auth-required" },
      { kind: "scope-recovery", code: "needs-scope" },
      { kind: "boundary-violation", code: "credential-leak" },
      { kind: "budget-exhausted", code: "task-budget" },
    ];
    const transitions = stageInputs.flatMap((previousStage) =>
      stageInputs.flatMap((nextStage) =>
        holdReasons.flatMap((holdReason) =>
          stops.flatMap((stop) =>
            ["operator-resume", "advance"].map((reason) => ({
              previousStage,
              nextStage,
              holdReason,
              stop,
              reason,
            })),
          ),
        ),
      ),
    );
    function events(
      snapshot: Connection,
      settle: typeof settleRepairOnTransition,
      previous: V2Task,
      next: V2Task,
      reason: string,
      stop: StopReason | undefined,
    ) {
      const appended: Parameters<WorkflowAudit["append"]>[] = [];
      settle(
        snapshot,
        {
          at,
          append(...event) {
            appended.push(event);
            return "event";
          },
        },
        previous,
        next,
        reason,
        stop,
      );
      return appended;
    }
    let unreadable = 0;
    let compared = 0;
    for (const [index, repair] of repairs.entries()) {
      const taskId = `task-${index}`;
      if (repair !== undefined) insert.run(taskId, repair);
      const snapshot = snapshotForTask(db, taskId);
      const corrupt = latestRepair(snapshot, taskId) === null;
      assert.equal(corrupt, corruptRepairs.includes(repair ?? ""));
      if (corrupt) unreadable++;
      for (const transition of transitions) {
        const { previousStage, nextStage, holdReason, reason, stop } =
          transition;
        const previous = { ...state, taskId, stage: previousStage };
        const next = {
          ...previous,
          stage: nextStage,
          holdReason,
          revision: previous.revision + 1,
        };
        const current = events(
          snapshot,
          settleRepairOnTransition,
          previous,
          next,
          reason,
          stop,
        );
        const expected = events(
          snapshot,
          previousSettlement,
          previous,
          next,
          reason,
          stop,
        );
        if (!corrupt) compared++;
        if (!isDeepStrictEqual(current, expected))
          assert.deepStrictEqual(
            current,
            expected,
            JSON.stringify({ repair, ...transition }),
          );
        if (corrupt) assert.equal(current.length, 0);
      }
    }
    assert.equal(unreadable, 6);
    assert.equal(compared, 428_582);
    for (const stage of stageInputs)
      assert.equal(repairStageProgressed(stage, "done"), true, stage);
    console.log(
      `修復の決着の旧新比較 ${compared} 件、差分 0 件（${repairs.length - unreadable} 入力）、null ${unreadable} 入力・${unreadable * transitions.length} 件は 0 件を確認`,
    );
  } finally {
    db.close();
  }
});
