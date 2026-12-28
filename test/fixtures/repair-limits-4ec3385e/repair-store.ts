// origin/main 4ec3385e の修復上限と対象段階。比較用に固定する。
import type { RepairAction } from "../../../src/local-orchestrator/investigator.ts";
import type { V2Task } from "../../../src/local-orchestrator/workflow-store.ts";

export const MAX_TASK_REPAIRS = 4;
export const repairActionLimits: Record<RepairAction, number> = {
  "retry-stage": MAX_TASK_REPAIRS,
  "resume-task": 2,
  "restart-task-vm": 2,
  "release-slot": 2,
  "restart-workplace-component": 2,
};

export const repairableStages = new Set<V2Task["stage"]>([
  "plan",
  "implement",
  "check",
  "ai-review",
]);
