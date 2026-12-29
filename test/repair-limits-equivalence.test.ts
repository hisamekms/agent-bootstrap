import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import {
  maxTaskRepairs,
  repairStageProgressed,
} from "../src/generated/domain/Workflow.ts";
import { stages, type Stage } from "../src/local-orchestrator/conductor.ts";
import { repairActions } from "../src/local-orchestrator/investigator.ts";
import {
  isRepairableStage,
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
    const repairs = [
      undefined,
      "{",
      "null",
      JSON.stringify({ ...seed, status: "fixed" }),
      JSON.stringify({ ...seed, status: "failed" }),
      JSON.stringify({ ...seed, status: "unknown" }),
      JSON.stringify({ ...seed, status: "repairing", action: "constructor" }),
      JSON.stringify({ ...seed, status: "repairing" }),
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
      settle: typeof settleRepairOnTransition,
      previous: V2Task,
      next: V2Task,
      reason: string,
      stop: StopReason | undefined,
    ) {
      const appended: Parameters<WorkflowAudit["append"]>[] = [];
      settle(
        db,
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
    for (const [index, repair] of repairs.entries()) {
      const taskId = `task-${index}`;
      if (repair !== undefined) insert.run(taskId, repair);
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
        assert.deepEqual(
          events(settleRepairOnTransition, previous, next, reason, stop),
          events(previousSettlement, previous, next, reason, stop),
          JSON.stringify({ repair, ...transition }),
        );
      }
    }
    for (const stage of stageInputs)
      assert.equal(repairStageProgressed(stage, "done"), true, stage);
    console.log(
      `修復の決着の旧新比較 ${repairs.length * transitions.length} 件、差分 0 件`,
    );
  } finally {
    db.close();
  }
});
