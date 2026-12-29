import assert from "node:assert/strict";
import { test } from "node:test";
import { maxTaskRepairs } from "../src/generated/domain/Workflow.ts";
import { stages } from "../src/local-orchestrator/conductor.ts";
import { repairActions } from "../src/local-orchestrator/investigator.ts";
import {
  isRepairableStage,
  repairAction,
  repairActionLimit,
} from "../src/local-orchestrator/repair-store.ts";
import * as previous from "./fixtures/repair-limits-4ec3385e/repair-store.ts";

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
