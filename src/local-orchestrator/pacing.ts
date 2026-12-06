import type { PacingAnswer, PlannerAnswer } from "./planner-answer.ts";

export const DEFAULT_MAX_PACING_WAIT_MS = 60 * 60 * 1000;

interface PacingTask {
  readonly taskId: string;
  readonly goalId: string;
}

export type PacingCandidate = PacingTask &
  Pick<PlannerAnswer, "readNoteVersion" | "triggerEventId"> & {
    readonly proposal: PacingAnswer | "planner-failed" | "invalid-pacing";
    /** Host time when this candidate first entered pacing wait. Preserve on re-evaluation. */
    readonly waitingSinceMs?: number;
  };

export interface PacingSnapshot {
  readonly nowMs: number;
  readonly maxWaitMs?: number;
  /** Host queue order. Apply each result before arbitrating the next candidate. */
  readonly pending: readonly PacingCandidate[];
  /** Tasks counted toward the per-Goal and global active-Task caps, including Tasks on hold. */
  readonly running: readonly PacingTask[];
  /** Host-provided VM availability for new starts, independent of the active-Task counts. */
  readonly vmSlots: { readonly available: number };
  readonly goals: ReadonlyMap<
    string,
    {
      readonly noteVersion: number;
      readonly currentTriggerEventId: string;
      readonly concurrencyLimit?: number;
    }
  >;
  readonly globalConcurrencyLimit: number;
}

type StartReason =
  | "requested-start"
  | "requested-caution"
  | "inactive-target"
  | "self-wait"
  | "wait-timeout"
  | "planner-failed"
  | "invalid-pacing";

interface StartIntent {
  readonly startReason: StartReason;
  readonly caution?: string;
}

export type PacingDecision =
  | { readonly action: "idle" }
  | (PacingTask & { readonly action: "already-running" })
  | (PacingTask & {
      readonly action: "re-evaluate";
      readonly reason: "stale-note" | "superseded-event" | "unknown-goal";
    })
  | (PacingTask & {
      readonly action: "wait";
      readonly target: PacingTask;
      readonly waitingSinceMs: number;
      readonly deadlineMs: number;
    })
  | (PacingTask & StartIntent & { readonly action: "start" })
  | (PacingTask &
      StartIntent & {
        readonly action: "at-capacity";
        readonly reason: "global-limit" | "goal-limit" | "vm-slots";
      });

export function arbitratePacing(snapshot: PacingSnapshot): PacingDecision {
  const candidate = snapshot.pending[0];
  if (!candidate) return { action: "idle" };

  const { goalId, taskId, proposal } = candidate;
  const maxWaitMs = snapshot.maxWaitMs ?? DEFAULT_MAX_PACING_WAIT_MS;
  const goal = snapshot.goals.get(goalId);
  const goalLimit = goal?.concurrencyLimit ?? 1;
  const waitingSinceMs = candidate.waitingSinceMs ?? snapshot.nowMs;
  const deadlineMs = waitingSinceMs + maxWaitMs;
  if (
    [
      snapshot.nowMs,
      maxWaitMs,
      snapshot.globalConcurrencyLimit,
      snapshot.vmSlots.available,
      goalLimit,
      waitingSinceMs,
      deadlineMs,
    ].some((value) => !Number.isSafeInteger(value) || value < 0) ||
    waitingSinceMs > snapshot.nowMs
  ) {
    throw new RangeError(
      "Invalid pacing time, concurrency limit, or VM availability",
    );
  }
  const task = { goalId, taskId };
  if (
    snapshot.running.some(
      (active) => active.goalId === goalId && active.taskId === taskId,
    )
  ) {
    return { ...task, action: "already-running" };
  }

  if (!goal) return { ...task, action: "re-evaluate", reason: "unknown-goal" };
  if (candidate.readNoteVersion !== goal.noteVersion)
    return { ...task, action: "re-evaluate", reason: "stale-note" };
  if (candidate.triggerEventId !== goal.currentTriggerEventId)
    return { ...task, action: "re-evaluate", reason: "superseded-event" };

  let intent: StartIntent;
  if (typeof proposal === "string") {
    intent = { startReason: proposal };
  } else {
    switch (proposal.kind) {
      case "start":
        intent = { startReason: "requested-start" };
        break;
      case "start-with-caution":
        intent = { startReason: "requested-caution", caution: proposal.note };
        break;
      case "wait": {
        if (snapshot.nowMs >= deadlineMs) {
          intent = { startReason: "wait-timeout" };
          break;
        }
        if (proposal.goalId === goalId && proposal.taskId === taskId) {
          intent = { startReason: "self-wait" };
          break;
        }
        const target = snapshot.running.find(
          (active) =>
            active.goalId === proposal.goalId &&
            active.taskId === proposal.taskId,
        );
        if (target)
          return {
            ...task,
            action: "wait",
            target,
            waitingSinceMs,
            deadlineMs,
          };
        intent = { startReason: "inactive-target" };
        break;
      }
    }
  }

  if (snapshot.running.length >= snapshot.globalConcurrencyLimit) {
    return {
      ...task,
      ...intent,
      action: "at-capacity",
      reason: "global-limit",
    };
  }
  const goalRunning = snapshot.running.filter(
    (active) => active.goalId === goalId,
  ).length;
  if (goalRunning >= goalLimit) {
    return { ...task, ...intent, action: "at-capacity", reason: "goal-limit" };
  }
  if (snapshot.vmSlots.available < 1) {
    return { ...task, ...intent, action: "at-capacity", reason: "vm-slots" };
  }
  return { ...task, ...intent, action: "start" };
}
