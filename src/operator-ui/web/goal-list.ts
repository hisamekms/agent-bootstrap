import type { GoalSummary, Methods, PanelInboxItem } from "./protocol.ts";
import { goalWorkState } from "./work-state.ts";

export const goalFilters = {
  all: "全部",
  running: "実行中",
  waiting: "待ち",
  done: "完了",
} as const;

export type GoalFilter = keyof typeof goalFilters;
export type GoalNow = Methods["workplace.now"]["result"];
export type GoalRepair = "修理中" | "調査中";

export function goalStatus(
  goal: GoalSummary,
  stalled = false,
  repair?: GoalRepair,
) {
  const { reason } = goal.turn;
  const state = goalWorkState(goal);
  if (goal.status === "cancelled")
    return { label: "取り消し", mark: "waiting", filter: "done" } as const;
  if (goal.publish.state === "merged")
    return { label: "マージ", mark: "done", filter: "done" } as const;
  if (stalled)
    return { label: "止まり", mark: "failed", filter: "waiting" } as const;
  if (
    state === "failed" ||
    goal.progress.failed > 0 ||
    reason.kind === "failed"
  )
    return { label: "失敗", mark: "failed", filter: "waiting" } as const;
  if (goal.nextAction?.kind === "idle" || reason.kind === "task-held" || repair)
    return { label: "止まり", mark: "failed", filter: "waiting" } as const;
  if (state === "done")
    return { label: "完了", mark: "done", filter: "done" } as const;
  if (
    state === "ai" &&
    reason.kind !== "queued" &&
    reason.kind !== "waiting-for-goals"
  )
    return { label: "実行中", mark: "ai", filter: "running" } as const;
  return {
    label: "待ち",
    mark: state === "yours" ? "yours" : "waiting",
    filter: "waiting",
  } as const;
}

export function goalMatches(
  goal: Pick<GoalSummary, "ref" | "title">,
  prs: readonly number[],
  query: string,
) {
  const normalize = (value: string) =>
    value
      .normalize("NFKC")
      .toLowerCase()
      .replace(/\bpr\s*#?\s*(?=\d)/g, "#");
  const fields = normalize(`${goal.ref} ${goal.title}`);
  return normalize(query)
    .trim()
    .split(/\s+/)
    .every((word) =>
      word.startsWith("#")
        ? prs.includes(Number(word.slice(1)))
        : fields.includes(word) || prs.includes(Number(word)),
    );
}

export function goalPrNumbers(
  goal: Pick<GoalSummary, "id" | "ref" | "publish">,
  items: readonly PanelInboxItem[],
) {
  const numbers = new Set<number>();
  if (goal.publish.prNumber) numbers.add(goal.publish.prNumber);
  for (const item of items) {
    if (
      item.prNumber &&
      (item.subject.goalId === goal.id || item.subject.goalRef === goal.ref)
    )
      numbers.add(item.prNumber);
  }
  return [...numbers].sort((a, b) => a - b);
}

export function goalPrRange(numbers: readonly number[]) {
  const first = numbers[0];
  const last = numbers.at(-1);
  return first === undefined
    ? "—"
    : first === last
      ? `PR #${first}`
      : `PR #${first}–#${last}`;
}
