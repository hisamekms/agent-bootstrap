import { ConfigError } from "../config/messages.ts";
import type { Workflow } from "./workflow-store.ts";

export const workflowV1Removed = "workflow-v1-removed";

export function workflowConfigurationError(
  workflow: Workflow | undefined,
  project?: string,
) {
  if (workflow !== "v1") return;
  const target = project ?? "<name>";
  return new ConfigError(
    "workflow",
    `${workflowV1Removed}. Project ${target} uses Workflow v1 in private local.json.`,
    `Review the history and unresolved operations with agent-bootstrap doctor --workflow-v1, then run agent-bootstrap config edit --project ${target} and remove workflow or set it to "v2".`,
  );
}

export function requireWorkflowV2(
  workflow: Workflow | undefined,
  project?: string,
) {
  const error = workflowConfigurationError(workflow, project);
  if (error) throw error;
}

export const legacyOperatorMethods: ReadonlySet<string> = new Set([
  "concierge.stopActions",
  "goal.retryDecomposition",
  "goal.export",
  "goal.updateBase",
  "goal.publish",
  "goal.completeAfterMerge",
  "goal.merge",
  "goal.closePr",
  "goal.closePrAndDiscard",
  "task.retry",
  "task.withdrawPreview",
  "task.withdraw",
  "task.supersedePreview",
  "task.supersede",
  "task.setIntegrationPolicy",
]);
