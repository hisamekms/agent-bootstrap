import assert from "node:assert/strict";
import { test } from "node:test";
import { isRepairAction } from "../src/generated/domain/Workflow.ts";
import {
  isRepairActionName,
  repairActionKinds,
  repairActionNames,
} from "../src/local-orchestrator/investigator.ts";
import { repairAction } from "../src/local-orchestrator/repair-store.ts";
import {
  isTaskAction,
  isTaskActionStage,
} from "../src/generated/domain/Workflow.ts";
import {
  modelTaskAction,
  modelTaskStage,
  taskActionNames,
  taskStageNames,
  v2TaskReviewActions,
} from "../src/local-orchestrator/v2-task-action-rules.ts";
import { operatorTaskReviewActions } from "../src/local-orchestrator/operator-api.ts";
import { storeTaskReviewActions } from "../src/local-orchestrator/store.ts";
import { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import { ContractError } from "../src/local-orchestrator/model.ts";
import { stages } from "../src/local-orchestrator/conductor.ts";

const expectedReviewActions = [
  "approve",
  "revise",
  "rebuild",
  "withdraw",
  "accept-merged",
  "close-as-withdrawn",
  "approve-checks",
  "reject-checks",
];
const expectedTaskActions = [
  "approve",
  "revise",
  "rebuild",
  "withdraw",
  "resume",
  "accept-merged",
  "close-as-withdrawn",
  "approve-checks",
  "reject-checks",
];

test("task review entry points keep their allowlists fixed", () => {
  assert.deepStrictEqual(v2TaskReviewActions, expectedReviewActions);
  assert.deepStrictEqual(operatorTaskReviewActions, expectedTaskActions);
  assert.deepStrictEqual(storeTaskReviewActions, expectedTaskActions);
  assert.deepStrictEqual(Object.values(taskActionNames), expectedTaskActions);
});

test("store rejects unknown actions before accessing task state", () => {
  const store = Object.create(OrchestratorStore.prototype) as OrchestratorStore;
  assert.throws(
    () =>
      store.operatorV2TaskAction(
        "T1",
        1,
        "not-an-action" as Parameters<
          OrchestratorStore["operatorV2TaskAction"]
        >[2],
        "cli",
      ),
    ContractError,
  );
});

test("repair action names round trip for every generated value", () => {
  for (const [action, name] of Object.entries(repairActionNames)) {
    assert.equal(isRepairAction(action), true);
    assert.equal(isRepairActionName(name), true);
    assert.equal(repairAction(name), name);
    assert.equal(
      repairActionKinds[name as keyof typeof repairActionKinds],
      action,
    );
    assert.equal(
      repairActionNames[action as keyof typeof repairActionNames],
      name,
    );
  }
  for (const value of [
    "unknown",
    "",
    null,
    "__proto__",
    "constructor",
    "toString",
  ]) {
    assert.equal(isRepairActionName(value), false);
    assert.equal(repairAction(value), undefined);
    assert.equal(isRepairAction(value), false);
  }
});

test("task action names round trip for every generated value", () => {
  for (const [action, name] of Object.entries(taskActionNames)) {
    assert.equal(isTaskAction(action), true);
    assert.equal(modelTaskAction(name), action);
    assert.equal(taskActionNames[action as keyof typeof taskActionNames], name);
  }
  for (const value of [
    "unknown",
    "",
    null,
    "__proto__",
    "constructor",
    "toString",
  ]) {
    assert.equal(modelTaskAction(value), undefined);
  }
});

test("task stage table covers every generated value", () => {
  assert.deepStrictEqual(
    Object.values(taskStageNames).toSorted(),
    stages.toSorted(),
  );
  for (const [stage, name] of Object.entries(taskStageNames)) {
    assert.equal(isTaskActionStage(stage), true);
    assert.equal(modelTaskStage(name), stage);
    assert.equal(taskStageNames[stage as keyof typeof taskStageNames], name);
  }
  assert.equal(modelTaskStage("unknown"), "Unknown");
  for (const value of [
    "unknown-stage",
    "",
    null,
    "__proto__",
    "constructor",
    "toString",
  ]) {
    assert.equal(isTaskActionStage(value), false);
    assert.equal(modelTaskStage(value), undefined);
  }
});
