import { MISSING_GOAL_DEPENDENCY } from "../../local-orchestrator/display-text.ts";
import { taskStages } from "../../local-orchestrator/operator-estimates.ts";
import type { Icon } from "./icons.ts";
import type { GoalSummary, SlowExecution, TaskSummary } from "./protocol.ts";

export type WorkState =
  "failed" | "yours" | "ai" | "waiting" | "done" | "cancelled";

const workStates = {
  yours: { label: "あなたの番", icon: "person", order: 0 },
  failed: { label: "停止中", icon: "failed", order: 1 },
  ai: { label: "実行中", icon: "sparkle", order: 2 },
  waiting: { label: "順番待ち", icon: null, order: 3 },
  done: { label: "完了", icon: "check", order: 4 },
  cancelled: { label: "取り消し", icon: null, order: 5 },
} as const satisfies Record<
  WorkState,
  { label: string; icon: Icon | null; order: number }
>;

export function workStateLabel(state: WorkState) {
  return workStates[state].label;
}

export function workStateIcon(state: WorkState) {
  return workStates[state].icon;
}

export function compareWorkStates(a: WorkState, b: WorkState) {
  return workStates[a].order - workStates[b].order;
}

function unhandled(value: never): never {
  throw new Error(`Unhandled work state: ${JSON.stringify(value)}`);
}

function nextActionState(
  next: NonNullable<GoalSummary["nextAction"]>,
): WorkState {
  switch (next.kind) {
    case "failed":
    case "publish-failed":
    case "pr-closed":
    case "retry-decomposition":
    case "decomposition-input-too-large":
    case "dependency-cancelled":
      return "failed";
    case "decomposing":
      return "ai";
    case "waiting-for-pr":
    case "waiting-for-work":
      return "waiting";
    case "approvals":
    case "pr-review":
    case "host-check":
    case "not-planned":
    case "empty-decomposition":
    case "merged":
    case "idle":
    case "discard-task-held":
      return "yours";
    default:
      return unhandled(next);
  }
}

export function goalWorkState({
  status,
  turn: { owner, reason },
  nextAction,
  publish,
}: Pick<GoalSummary, "status" | "turn" | "nextAction" | "publish">): WorkState {
  if (status === "cancelled") return "cancelled";
  // A next action takes precedence when the turn and action expose different work.
  if (nextAction) return nextActionState(nextAction);

  switch (reason.kind) {
    case "discarding":
      return "waiting";
    case "cancelled":
      return "cancelled";
    case "pr-open":
      if (owner === "ai" || publish.closeDiscard) return "waiting";
      break;
    case "decomposition-input-too-large":
    case "dependency-missing":
      return "failed";
    case "waiting-for-goals":
    case "dependency-cancelled":
    case "task-held":
    case "retry-decomposition":
    case "approvals":
    case "failed":
    case "decomposing":
    case "planning":
    case "running":
    case "queued":
    case "empty-decomposition":
    case "not-planned":
    case "publishing":
    case "exported":
    case "exportable":
    case "v1-history":
    case "completed":
    case "merged":
    case "pr-closed":
    case "publish-failed":
    case "idle":
      break;
    default:
      return unhandled(reason);
  }
  // A done Goal with a failed or closed publish keeps its next action above.
  if (status === "done") return "done";

  switch (owner) {
    case "done":
      return "done";
    case "human":
      return "yours";
    case "ai":
      return "ai";
    case "idle":
    case "stopped":
      return "waiting";
    default:
      return unhandled(owner);
  }
}

type TaskStateFacts = {
  needsDecision: boolean;
  blocked: boolean;
  running: boolean;
};

export function taskWorkState(
  {
    status,
    stage,
    workflowHoldReason,
    workflowHoldOwner,
    workflowStage,
    waitingFor,
    waitingForGoals,
    goalDependencyMissing,
  }: Pick<
    TaskSummary,
    | "status"
    | "stage"
    | "workflowHoldReason"
    | "workflowHoldOwner"
    | "workflowStage"
    | "waitingFor"
    | "waitingForGoals"
    | "goalDependencyMissing"
  >,
  { needsDecision, blocked, running }: TaskStateFacts,
): WorkState {
  if (status === "cancelled" || stage === "cancelled") return "cancelled";
  if (status === "succeeded" || stage === "done") return "done";
  if (workflowHoldReason === "repair-failed") return "failed";
  if (
    workflowHoldOwner === "ai" ||
    workflowHoldReason === "investigator-replan" ||
    workflowHoldReason === "scope-replan"
  )
    return "ai";
  if (blocked || status === "failed" || workflowHoldReason === "stalled")
    return "failed";
  if (workflowHoldReason === "host-check-required")
    return running ? "ai" : needsDecision ? "yours" : "waiting";
  if (workflowHoldReason != null) return "yours";
  if (goalDependencyMissing) return "yours";
  if (waitingFor?.length || waitingForGoals?.length) return "waiting";
  if (workflowStage === "plan" && !running) return "waiting";
  switch (stage) {
    case undefined:
      return "yours";
    case "failed":
      return "failed";
    case "running":
    case "review":
      return "ai";
    case "registered":
      return "waiting";
    case "awaiting-integration":
      return needsDecision ? "yours" : "waiting";
    case "awaiting-host-check":
      if (running) return "ai";
      return needsDecision ? "yours" : "waiting";
    default:
      return unhandled(stage);
  }
}

type TaskTiming = Pick<TaskSummary, "elapsedMs" | "estimate">;

function estimatedTaskTotal({
  elapsedMs,
  estimate: { remainingMs },
}: TaskTiming) {
  if (
    remainingMs === null ||
    !Number.isFinite(remainingMs) ||
    !Number.isFinite(elapsedMs) ||
    remainingMs < 0 ||
    elapsedMs < 0
  )
    return;
  return elapsedMs + remainingMs;
}

function clampFraction(fraction: number) {
  return Math.min(1, Math.max(0, fraction));
}

export function goalProgressFraction(
  { progress }: Pick<GoalSummary, "progress">,
  tasks?: readonly (TaskTiming & Pick<TaskSummary, "status">)[],
): number {
  const total = progress.total - (progress.cancelled ?? 0);
  if (total <= 0) return 0;
  const byCount = clampFraction(progress.done / total);
  const activeTasks = tasks?.filter(({ status }) => status !== "cancelled");
  // Detail reads can truncate the Task list. Use counts if any Task is missing
  // or its estimate is unavailable, so the bar still describes the whole Goal.
  if (activeTasks?.length === total) {
    let elapsed = 0;
    let estimatedTotal = 0;
    for (const task of activeTasks) {
      const estimated = estimatedTaskTotal(task);
      if (estimated === undefined) return byCount;
      elapsed += task.elapsedMs;
      estimatedTotal += estimated;
    }
    if (estimatedTotal > 0) return clampFraction(elapsed / estimatedTotal);
  }
  return byCount;
}

export function taskProgressFraction(
  task: TaskTiming & Pick<TaskSummary, "status" | "stage" | "failureStage">,
): number {
  if (task.status === "succeeded" || task.status === "cancelled") return 1;
  if (task.status === "running") {
    const total = estimatedTaskTotal(task);
    if (total) return clampFraction(task.elapsedMs / total);
  }
  const stage = task.stage === "failed" ? task.failureStage : task.stage;
  // Host checks follow review and gate integration; place them with review.
  const progressStage = stage === "awaiting-host-check" ? "review" : stage;
  return clampFraction(
    taskStages.findIndex((step) => step === progressStage) /
      (taskStages.length - 1),
  );
}

type RemainingFacts = {
  state: WorkState;
  remainingMs?: number | null;
  externalWait?: boolean;
  dependencyRef?: string | null;
  goalDependencyMissing?: boolean;
  slow?: SlowExecution | null;
};

export function remainingWording({
  state,
  remainingMs,
  externalWait,
  dependencyRef,
  goalDependencyMissing,
  slow,
}: RemainingFacts): {
  text: string;
  tone: "danger" | "text" | "muted" | "slow";
} {
  // Completion and actions the operator can take outrank timing. Overruns
  // outrank wait details, which are more informative than a time estimate.
  if (state === "done" || state === "cancelled")
    return { text: workStateLabel(state), tone: "muted" };
  if (state === "failed")
    return { text: workStateLabel(state), tone: "danger" };
  if (goalDependencyMissing)
    return { text: MISSING_GOAL_DEPENDENCY, tone: "text" };
  if (state === "yours") return { text: workStateLabel(state), tone: "text" };
  if (slow) return { text: "長引いている", tone: "slow" };
  if (dependencyRef) return { text: `${dependencyRef} のあと`, tone: "muted" };
  if (externalWait) return { text: "あと少し", tone: "muted" };
  if (remainingMs == null || !Number.isFinite(remainingMs) || remainingMs < 0)
    return { text: "未定", tone: "muted" };

  // Pick the scale from the original estimate, then round to the nearest step.
  const minutes = remainingMs / 60_000;
  if (minutes >= 60)
    return { text: `あと約 ${Math.round(minutes / 60)} 時間`, tone: "text" };
  const rounded =
    minutes < 10
      ? Math.max(1, Math.round(minutes))
      : 5 * Math.round(minutes / 5);
  return { text: `あと ${rounded} 分`, tone: "text" };
}

// Primary buttons sit in a fixed 120px column. These short names fit it; the
// full label stays in the button's title and aria-label.
export const shortPrimaryLabels: Readonly<Record<string, string>> = {
  ホストで実行する手順を見る: "手順を見る",
  "Task の詳細を見る": "詳細を見る",
  ホスト検査の詳細を開く: "検査を開く",
  ホスト検査を開く: "検査を開く",
};

export const primaryLabelLimit = 7;

export function shortPrimaryLabel(label: string) {
  return shortPrimaryLabels[label] ?? label;
}
