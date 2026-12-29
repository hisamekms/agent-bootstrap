import type { GoalDependency } from "./store.ts";

export function goalDependencySummary(
  dependencies: readonly GoalDependency[],
): { goalDependencyMissing?: true; waitingForGoals?: string[] } {
  if (dependencies.some(({ status }) => status === "missing"))
    return { goalDependencyMissing: true };
  const waitingForGoals = dependencies.flatMap((entry) =>
    "ref" in entry &&
    entry.status !== "missing" &&
    entry.status !== "done" &&
    !entry.released
      ? [entry.ref]
      : [],
  );
  return waitingForGoals.length ? { waitingForGoals } : {};
}
