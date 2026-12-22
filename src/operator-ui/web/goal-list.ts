import type { GoalSummary, Methods, PanelInboxItem } from "./protocol.ts";

export const goalFilters = {
  all: "全部",
  running: "実行中",
  waiting: "待ち",
  done: "完了",
} as const;

export type GoalFilter = keyof typeof goalFilters;
export type GoalNow = Methods["workplace.now"]["result"];
export type GoalRepair =
  "修理中" | "調査中" | "計画し直し中" | "同じ範囲の依頼が続いたので止めました";
export type GoalListStatus = {
  label: "あなたの番" | "実行中" | "順番待ち" | "停止中" | "完了" | "取り消し";
  mark: "yours" | "ai" | "waiting" | "failed" | "done" | "cancelled";
  filter: Exclude<GoalFilter, "all">;
  note?: string;
};

export function goalStatus(
  goal: GoalSummary,
  { human = false, stopped = false, running = false } = {},
): GoalListStatus {
  const { owner, reason } = goal.turn;
  const next = goal.nextAction?.kind;
  const { publish, progress } = goal;
  if (reason.kind === "v1-history") {
    const note = "v1 の履歴";
    if (goal.status === "cancelled")
      return { label: "取り消し", mark: "cancelled", filter: "done", note };
    if (goal.status === "done")
      return { label: "完了", mark: "done", filter: "done", note };
    return { label: "停止中", mark: "waiting", filter: "waiting", note };
  }
  if (goal.status === "cancelled")
    return { label: "取り消し", mark: "cancelled", filter: "done" };
  if (
    human ||
    (owner === "human" &&
      ![
        "failed",
        "task-held",
        "retry-decomposition",
        "decomposition-input-too-large",
      ].includes(reason.kind)) ||
    next === "approvals" ||
    next === "host-check" ||
    next === "pr-review" ||
    next === "not-planned" ||
    next === "empty-decomposition" ||
    next === "discard-task-held" ||
    (goal.nextAction?.kind === "merged" && goal.nextAction.completion)
  )
    return { label: "あなたの番", mark: "yours", filter: "waiting" };
  if (
    stopped ||
    publish.state === "failed" ||
    publish.state === "closed" ||
    next === "publish-failed" ||
    next === "pr-closed" ||
    next === "retry-decomposition" ||
    next === "decomposition-input-too-large" ||
    publish.state === "merged-stale" ||
    (!running &&
      (reason.kind === "failed" ||
        reason.kind === "task-held" ||
        next === "idle"))
  )
    return { label: "停止中", mark: "failed", filter: "waiting" };
  if (running || (owner === "ai" && reason.kind !== "queued"))
    return { label: "実行中", mark: "ai", filter: "running" };
  const merged =
    publish.state === "merged" ||
    (publish.taskPullRequests && goal.status === "done" && publish.enabled);
  if (
    publish.state !== "pr-open" &&
    progress.done + (progress.cancelled ?? 0) === progress.total &&
    (goal.status === "done" ||
      (progress.total > 0 && owner === "done") ||
      merged)
  )
    return {
      label: "完了",
      mark: "done",
      filter: "done",
      note: merged ? "マージ" : "コミットのみ",
    };
  if (
    reason.kind === "idle" ||
    (owner === "stopped" && next !== "waiting-for-pr")
  )
    return { label: "停止中", mark: "failed", filter: "waiting" };
  return { label: "順番待ち", mark: "waiting", filter: "waiting" };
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
