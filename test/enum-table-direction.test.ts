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
} from "../src/local-orchestrator/v2-task-action-rules.ts";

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
  for (const value of ["unknown", "", null]) {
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
  for (const value of ["unknown", "", null]) {
    assert.equal(modelTaskAction(value), undefined);
  }
});

test("task stage table covers every generated value", () => {
  for (const [stage, name] of Object.entries(taskStageNames)) {
    assert.equal(isTaskActionStage(stage), true);
    assert.equal(modelTaskStage(name), stage);
    assert.equal(taskStageNames[stage as keyof typeof taskStageNames], name);
  }
  for (const value of ["unknown-stage", "", null]) {
    assert.equal(isTaskActionStage(value), false);
    assert.equal(modelTaskStage(value), undefined);
  }
});
