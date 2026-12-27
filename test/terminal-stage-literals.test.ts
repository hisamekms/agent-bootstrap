import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { terminalStageList } from "../src/local-orchestrator/terminal-stages.ts";

const legacy = "'done', 'withdrawn'";
const sites = [
  [
    "store.ts",
    "AND s.stage NOT IN (${terminalStageList})`,",
    "AND s.stage NOT IN ('done', 'withdrawn')`,",
  ],
  [
    "store.ts",
    "AND stage IN (${terminalStageList}) ORDER BY updated_at, task_id",
    "AND stage IN ('done', 'withdrawn') ORDER BY updated_at, task_id",
  ],
  [
    "store.ts",
    'AND s.stage NOT IN (${terminalStageList}) AND NOT ${v2AiHold("s")}) AS heldTasks,',
    "AND s.stage NOT IN ('done', 'withdrawn') AND NOT ${v2AiHold(\"s\")}) AS heldTasks,",
  ],
  [
    "store.ts",
    "WHERE s.stage NOT IN (${terminalStageList})`,",
    "WHERE s.stage NOT IN ('done', 'withdrawn')`,",
  ],
  [
    "store.ts",
    "AND s.stage NOT IN (${terminalStageList})\n            AND (${v2StageRecordRejected",
    "AND s.stage NOT IN ('done', 'withdrawn')\n            AND (${v2StageRecordRejected",
  ],
  [
    "goal-planning-store.ts",
    "WHERE t.goal_id = g.id AND (s.stage NOT IN (${terminalStageList})\n      OR",
    "WHERE t.goal_id = g.id AND (s.stage NOT IN ('done', 'withdrawn')\n      OR",
  ],
  [
    "goal-planning-store.ts",
    "json_extract(e.data, '$.to') IN (${terminalStageList})",
    "json_extract(e.data, '$.to') IN ('done', 'withdrawn')",
  ],
  [
    "goal-planning-store.ts",
    "s.stage IN (${terminalStageList})\n             AND e.subject_kind",
    "s.stage IN ('done', 'withdrawn')\n             AND e.subject_kind",
  ],
  [
    "decision-history.ts",
    "AND s.stage NOT IN (${terminalStageList})\n           AND NOT EXISTS",
    "AND s.stage NOT IN ('done', 'withdrawn')\n           AND NOT EXISTS",
  ],
  [
    "investigator-runtime.ts",
    "AND s.stage NOT IN (${terminalStageList}) ORDER BY s.updated_at, s.task_id",
    "AND s.stage NOT IN ('done', 'withdrawn') ORDER BY s.updated_at, s.task_id",
  ],
  [
    "operator-read.ts",
    "AND s.stage NOT IN (${terminalStageList})\n           AND s.hold_reason",
    "AND s.stage NOT IN ('done', 'withdrawn')\n           AND s.hold_reason",
  ],
  [
    "stall-detection.ts",
    "AND (s.stage NOT IN (${terminalStageList}) OR t.status IN",
    "AND (s.stage NOT IN ('done', 'withdrawn') OR t.status IN",
  ],
  [
    "workflow-store.ts",
    "SELECT 1 FROM task_stages s WHERE s.task_id = e.subject_id\n           AND s.stage NOT IN (${terminalStageList})",
    "SELECT 1 FROM task_stages s WHERE s.task_id = e.subject_id\n           AND s.stage NOT IN ('done', 'withdrawn')",
  ],
] as const;

test("each replaced SQL fragment matches its legacy terminal list", () => {
  assert.equal(terminalStageList, legacy);
  for (const [file, actual, expected] of sites) {
    const source = readFileSync(`src/local-orchestrator/${file}`, "utf8");
    assert.ok(source.includes(actual), `${file}: SQL context exists`);
    assert.equal(
      actual.replace("${terminalStageList}", terminalStageList),
      expected,
    );
  }
  assert.equal(sites.length, 13);
});
