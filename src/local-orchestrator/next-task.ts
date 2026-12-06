import type { GoalContent, TaskContent } from "./model.ts";

export const RELEASABLE_MAIN =
  "Keep main releasable. Put unfinished work behind a flag or leave it unwired.";

interface GoalForNextTask {
  id: string;
  content: GoalContent;
}

export interface NextTaskSource {
  next(goal: GoalForNextTask): TaskContent;
}

export function goalAcceptanceTask(goal: GoalForNextTask): TaskContent {
  const { title, description, acceptance, scope } = goal.content;
  return {
    goalId: goal.id,
    title,
    description,
    acceptance: acceptance.includes(RELEASABLE_MAIN)
      ? acceptance
      : [...acceptance, RELEASABLE_MAIN],
    actor: "Executor",
    profile: scope.profiles[0]!,
    paths: scope.paths,
    dependsOn: [],
    budgets: scope.budgets,
  };
}
