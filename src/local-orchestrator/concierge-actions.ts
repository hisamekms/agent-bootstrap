// Retired Workflow v1 settings and audit values.
export const CONCIERGE_ACTION_GROUPS = [
  "recovery",
  "planning",
  "answers",
] as const;
export type ConciergeActionGroup = (typeof CONCIERGE_ACTION_GROUPS)[number];

/** Operator method names recorded by the Workflow v1 Concierge. */
export const CONCIERGE_ACTION_NAMES = [
  "task.retry",
  "task.withdraw",
  "task.supersede",
] as const;

/** The Concierge's own claim about why it acted. Untrusted. */
export const CONCIERGE_ACTION_BASES = [
  "operator-request",
  "own-judgement",
] as const;

export function isConciergeActionGroup(
  value: unknown,
): value is ConciergeActionGroup {
  return (
    typeof value === "string" &&
    (CONCIERGE_ACTION_GROUPS as readonly string[]).includes(value)
  );
}

/** Sort and deduplicate groups so equal settings compare equal. */
export function normalizeConciergeActionGroups(
  groups: readonly ConciergeActionGroup[],
): ConciergeActionGroup[] {
  return CONCIERGE_ACTION_GROUPS.filter((group) => groups.includes(group));
}

/** Wait reasons persisted in v1 task-failure signal records. */
export const TASK_FAILURE_WAIT_REASONS = [
  "operator-active",
  "output-active",
  "concierge-executing",
  "signal-failed",
] as const;
