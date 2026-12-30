// 66264ac9 の枠の再生処理。記録の読み方も当時のまま固定する。
import type { Connection } from "../../../src/local-orchestrator/store.ts";
import type { V2Task } from "../../../src/local-orchestrator/workflow-store.ts";

const releasedV2Slot = (taskId: string) => `(
  SELECT CASE WHEN kind = 'task.stage-changed' THEN rowid END
  FROM events WHERE subject_kind = 'task' AND subject_id = ${taskId}
    AND (kind = 'task.repair-slot-acquired' OR (kind = 'task.stage-changed'
      AND json_extract(data, '$.reason') = 'investigator-release-slot'))
  ORDER BY rowid DESC LIMIT 1
)`;

export function v2SlotReleased(db: Connection, taskId: string) {
  return (
    db
      .query<{ position: number | null }>(
        `SELECT ${releasedV2Slot("?")} AS position`,
      )
      .get(taskId)!.position !== null
  );
}

type SlotEvent = {
  taskId: string;
  at: string;
  eventOrder: number;
  stage: V2Task["stage"] | null;
  hold: string | null;
  base: string | null;
  reason: string | null;
};

function v2SlotEvents(db: Connection, goalId: string, taskId?: string) {
  return db
    .query<SlotEvent>(
      `SELECT e.subject_id AS taskId, e.at, e.rowid AS eventOrder,
      json_extract(e.data, '$.to') AS stage,
      json_extract(e.data, '$.hold') AS hold,
      json_extract(e.data, '$.base') AS base,
      json_extract(e.data, '$.reason') AS reason
    FROM tasks t JOIN events e ON e.subject_id = t.id AND e.subject_kind = 'task'
    WHERE t.goal_id = ? AND (? IS NULL OR t.id = ?)
      AND e.kind IN ('task.stage-changed', 'task.repair-slot-acquired')
    ORDER BY e.rowid`,
    )
    .all(goalId, taskId ?? null, taskId ?? null);
}

type GoalSlot = {
  registered: number;
  released: number | undefined;
  active: boolean;
  started: boolean;
  question: boolean;
};

function updateGoalSlot(event: SlotEvent, previous?: GoalSlot): GoalSlot {
  const registered = previous?.registered ?? event.eventOrder;
  if (!event.stage && previous) return { ...previous, released: undefined };
  return {
    registered,
    released:
      event.reason === "investigator-release-slot"
        ? event.eventOrder
        : previous?.released,
    active: event.stage !== "done" && event.stage !== "withdrawn",
    started: event.base !== null,
    question: event.hold === "executor-question",
  };
}

/** Find the last event that made an unstarted or released Task eligible. */
export function v2GoalSlotReadyEvent(
  db: Connection,
  task: V2Task,
  maxActiveTasksPerGoal: number,
) {
  if (task.baseMainCommit !== null && !v2SlotReleased(db, task.taskId)) return;
  const slots = new Map<string, GoalSlot>();
  let ready = false;
  let since: SlotEvent | undefined;
  for (const event of v2SlotEvents(db, task.goalId)) {
    slots.set(event.taskId, updateGoalSlot(event, slots.get(event.taskId)));
    const candidate = slots.get(task.taskId);
    if (!candidate) continue;
    const position = candidate.released ?? candidate.registered;
    const ahead = [...slots.entries()].filter(
      ([id, slot]) =>
        id !== task.taskId &&
        slot.active &&
        !slot.question &&
        ((slot.started && slot.released === undefined) ||
          (slot.released ?? slot.registered) < position),
    ).length;
    const eligible =
      (candidate.started && candidate.released === undefined) ||
      ahead < maxActiveTasksPerGoal;
    if (eligible && !ready) since = event;
    ready = eligible;
  }
  return ready ? since : undefined;
}

/** A Pacing target is running while it is started, nonterminal and owns a Goal slot. */
export function v2PacingTargetRelease(
  db: Connection,
  goalId: string,
  taskId: string,
) {
  let slot: GoalSlot | undefined;
  let release: SlotEvent | undefined;
  const running = (value: GoalSlot | undefined) =>
    value?.active && value.started && value.released === undefined;
  for (const event of v2SlotEvents(db, goalId, taskId)) {
    const updated = updateGoalSlot(event, slot);
    if (running(slot) && !running(updated)) release = event;
    slot = updated;
  }
  return running(slot) ? undefined : release;
}
