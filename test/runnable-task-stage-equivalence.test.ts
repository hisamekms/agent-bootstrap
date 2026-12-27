import assert from "node:assert/strict";
import { test } from "node:test";
import { runnableTaskStage } from "../src/generated/domain/Workflow.ts";
import { stages } from "../src/local-orchestrator/conductor.ts";
import * as discard from "../src/local-orchestrator/goal-discard-store.ts";
import type { Connection } from "../src/local-orchestrator/store.ts";
import * as workflow from "../src/local-orchestrator/workflow-store.ts";
import * as previousDiscard from "./fixtures/runnable-task-stage-312c0c70/goal-discard-store.ts";
import * as previousWorkflow from "./fixtures/runnable-task-stage-312c0c70/workflow-store.ts";

test("開始段階の判定が 312c0c70 の一覧と一致する", () => {
  const previousStages = previousWorkflow.runnableStageList.split(", ");
  const inputs = [
    ...stages,
    "",
    "unknown",
    ...stages.flatMap((stage) => [stage.toUpperCase(), ` ${stage} `]),
  ];
  const differences = inputs.filter(
    (stage) =>
      runnableTaskStage(stage) !== previousStages.includes(`'${stage}'`),
  );
  assert.deepEqual(differences, []);
});

function captureSql(run: (db: Connection) => unknown) {
  const queries: string[] = [];
  const unused = () => assert.fail("unexpected database operation");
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
  return queries[0];
}

test("開始候補と Goal 破棄の SQL が 312c0c70 と一文字ずつ一致する", () => {
  const compare = (
    name: string,
    current: (db: Connection) => unknown,
    previous: (db: Connection) => unknown,
  ) => assert.equal(captureSql(current), captureSql(previous), name);
  compare(
    "startableV2TaskIds",
    (db) => workflow.startableV2TaskIds(db, 1),
    (db) => previousWorkflow.startableV2TaskIds(db, 1),
  );
  compare(
    "isStartableV2Task",
    (db) => workflow.isStartableV2Task(db, "task", 1),
    (db) => previousWorkflow.isStartableV2Task(db, "task", 1),
  );
  for (const name of [
    "v2GoalDiscardTasks",
    "runningTerminalTaskChecks",
  ] as const)
    compare(
      name,
      (db) => discard[name](db, "goal"),
      (db) => previousDiscard[name](db, "goal"),
    );
  for (const name of [
    "recoverableV2GoalDiscards",
    "deferredV2GoalWithdrawals",
  ] as const)
    compare(name, discard[name], previousDiscard[name]);
  assert.equal(discard.discardIdle, previousDiscard.discardIdle);
});
