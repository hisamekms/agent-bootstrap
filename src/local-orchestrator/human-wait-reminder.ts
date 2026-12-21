import type { InboxItem, InboxRow } from "./inbox.ts";
import { escapeTerminalControls } from "./display-text.ts";
import { isPendingDecision } from "./operator-attention.ts";
import type { Connection, OrchestratorStore } from "./store.ts";
import { v2LatestReviewDecision } from "./workflow-store.ts";

export const hourMs = 60 * 60_000;
export const defaultHumanWaitReminderStagesMs = [
  hourMs,
  4 * hourMs,
  12 * hourMs,
];
export const defaultHumanWaitDigestTimes = ["09:00", "21:00"];
export const humanWaitDigestEvent = "inbox.human-wait-digest";
export function legacyHumanWaitReminderStages(ms: number | undefined) {
  if (!ms) return undefined;
  const last = Math.max(3, ms);
  return [
    Math.min(hourMs, Math.floor(last / 3)),
    Math.min(4 * hourMs, last - Math.ceil(last / 3)),
    last,
  ];
}

export const humanWaitReminderEvent = "inbox.human-wait-reminded";

type Wait = {
  key: string;
  since: string;
  kind: string;
  subject: "task" | "goal" | "project";
  subjectId: string;
};

export type HumanWaitReminderObservation = {
  wait: Wait;
  waitedMs: number;
  stage: number;
};

export type HumanWaitReminder = {
  id: string;
  at: string;
  waitedMs: number;
  text: string;
};

function taskHoldStart(db: Connection, taskId: string) {
  // Use the beginning of a continuous hold, even when the Task revision changes.
  // A new approval request or escalation can replace a hold of the same kind.
  return db
    .query<{ id: string; at: string }>(
      `WITH stage_events AS (
      SELECT rowid, id, at, json_extract(data, '$.to') AS stage,
        json_extract(data, '$.hold') AS hold,
        json_extract(data, '$.attempt') AS attempt,
        json_extract(data, '$.candidate') AS candidate,
        json_extract(data, '$.base') AS base
      FROM events WHERE subject_id = ?1 AND subject_kind = 'task'
        AND kind = 'task.stage-changed'
    ), current AS (
      SELECT * FROM stage_events ORDER BY rowid DESC LIMIT 1
    ), beginning AS (
      SELECT e.rowid, e.id, e.at, e.hold FROM stage_events e, current c
      WHERE c.hold IS NOT NULL AND e.rowid > coalesce((
        SELECT max(rowid) FROM stage_events
        WHERE stage IS NOT c.stage OR hold IS NOT c.hold OR attempt IS NOT c.attempt
          OR candidate IS NOT c.candidate OR base IS NOT c.base
      ), 0) ORDER BY e.rowid LIMIT 1
    )
    SELECT id, at FROM (
      SELECT id, at, rowid FROM beginning
      UNION ALL
      SELECT e.id, e.at, e.rowid FROM events e, beginning b
      WHERE e.subject_id = ?1 AND e.subject_kind = 'task' AND e.rowid > coalesce((
        SELECT max(rowid) FROM stage_events WHERE rowid < b.rowid
      ), 0)
        AND e.kind = CASE b.hold
          WHEN 'host-check-required' THEN 'host-check.v2-requested'
          WHEN 'check-approval-required' THEN 'task.check-approval-required'
          WHEN 'executor-question' THEN 'task.question-escalated'
        END
    ) ORDER BY rowid DESC LIMIT 1`,
    )
    .get(taskId);
}

export function isHumanWait(store: OrchestratorStore, item: InboxItem) {
  if (
    !isPendingDecision(item) ||
    item.kind === "auth-renewal" ||
    (item.kind === "workplace-update" && item.id.endsWith(":unknown"))
  )
    return false;
  // Inbox rows already exclude Task holds with a next automatic action.
  const { proposalId } = item.subject;
  return !proposalId || !store.proposalAwaitsAgentApproval(proposalId);
}

export function humanWait(
  db: Connection,
  store: OrchestratorStore,
  item: InboxItem,
  row?: InboxRow,
): Wait | undefined {
  if (!item.at || !isHumanWait(store, item)) return;
  const { taskId, goalId, proposalId } = item.subject;
  let start: { id: string; at: string } | null | undefined;
  if (
    proposalId &&
    (item.kind === "goal-registration" ||
      item.kind === "task-registration" ||
      row?.code === "pending-task-proposal")
  ) {
    if (store.exhaustedAgentApproval(proposalId))
      start = db
        .query<{ id: string; at: string }>(
          `SELECT e.id, e.finished_at AS at FROM proposal_approval_runs a
         JOIN executions e ON e.id = a.execution_id
         WHERE a.proposal_id = ? AND e.finished_at IS NOT NULL
         ORDER BY e.rowid DESC LIMIT 1`,
        )
        .get(proposalId);
  } else if (item.kind === "task-v2-held" && taskId) {
    start = taskHoldStart(db, taskId);
  } else if (item.kind === "task-v2-merge" && taskId) {
    const approval = v2LatestReviewDecision(db, taskId);
    if (approval?.ready)
      start = db
        .query<{ id: string; at: string }>(
          `SELECT id, at FROM events WHERE subject_id = ? AND kind = 'task.merge-ready'
         AND json_extract(data, '$.approvalId') = ? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(taskId, approval.id);
  }
  return {
    key: start ? `${item.kind}:${start.id}` : item.id,
    since:
      item.kind === "task-v2-merge" && start && item.at > start.at
        ? item.at
        : (start?.at ?? item.at),
    kind: row?.code ?? item.kind,
    subject: taskId ? "task" : goalId ? "goal" : "project",
    subjectId: taskId ?? goalId ?? "project",
  };
}

export function humanWaitReceipt(db: Connection, wait: Wait) {
  return db
    .query<Omit<HumanWaitReminder, "text"> & { stage: number | null }>(
      `SELECT id, at, json_extract(data, '$.waitedMs') AS waitedMs,
       json_extract(data, '$.stage') AS stage FROM events
     WHERE subject_id = ? AND subject_kind = ? AND kind = ?
       AND json_extract(data, '$.waitId') = ? ORDER BY rowid DESC LIMIT 1`,
    )
    .get(wait.subjectId, wait.subject, humanWaitReminderEvent, wait.key);
}

export function humanWaitText(
  db: Connection,
  item: InboxItem,
  kind: string,
  waitedMs: number,
) {
  const { goalId, taskId, goalRef, taskRef, proposalId } = item.subject;
  const { goalTitle, taskTitle, proposalTitle } = db
    .query<{
      goalTitle: string | null;
      taskTitle: string | null;
      proposalTitle: string | null;
    }>(
      `SELECT
      (SELECT json_extract(content_json, '$.title') FROM goals WHERE id = ?) AS goalTitle,
        (SELECT json_extract(content_json, '$.title') FROM tasks WHERE id = ?) AS taskTitle,
        (SELECT json_extract(content_json, '$.title') FROM proposals WHERE id = ?) AS proposalTitle`,
    )
    .get(goalId ?? null, taskId ?? null, proposalId ?? null)!;
  const subjects = [
    goalId && `Goal ${goalRef ?? goalId.slice(0, 8)}「${goalTitle ?? ""}」`,
    taskId && `Task ${taskRef ?? taskId.slice(0, 8)}「${taskTitle ?? ""}」`,
    !taskId && proposalTitle && `提案「${proposalTitle}」`,
  ]
    .filter(Boolean)
    .join(" / ");
  const hours = Math.floor(waitedMs / 3_600_000);
  const minutes = Math.floor(waitedMs / 60_000) % 60;
  const elapsed = hours
    ? `${hours} 時間${minutes ? ` ${minutes} 分` : ""}`
    : minutes
      ? `${minutes} 分`
      : "1 分未満";
  return escapeTerminalControls(
    `判断待ちの再通知（${elapsed}経過） ${subjects ? `${subjects} · ` : ""}${item.title} [${kind}]`,
  );
}
