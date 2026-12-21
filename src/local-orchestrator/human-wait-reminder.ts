import type { InboxItem, InboxRow } from "./inbox.ts";
import { escapeTerminalControls } from "./display-text.ts";
import { aiPending, isPendingDecision } from "./operator-attention.ts";
import type { Connection, OrchestratorStore } from "./store.ts";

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

export function humanWaitSchedule<T>(
  read: (() => T | undefined) | undefined,
  warning: string,
) {
  let warned = false;
  return () => {
    try {
      const value = read?.();
      warned = false;
      return value;
    } catch {
      if (!warned) console.warn(warning);
      warned = true;
      return undefined;
    }
  };
}

export const humanWaitReminderEvent = "inbox.human-wait-reminded";
export const humanWaitDeliveryEvent = "inbox.human-wait-delivered";

type Wait = {
  key: string;
  since: string;
  kind: string;
  subject: "task" | "goal" | "project";
  subjectId: string;
  taskStartPosition?: number;
};

export type HumanWaitReminderObservation = {
  wait: Wait;
  waitedMs: number;
  thresholdMs: number;
};

export type HumanWaitReminder = {
  id: string;
  at: string;
  waitedMs: number;
  text: string;
};

const recoveryHolds = [
  "usage-limit",
  "rate-limited",
  "rate-limit",
  "host-network-outage",
  "transient-stage-retry",
];

// A Task can leave the inbox during rebase, Check, and AI review while
// the same unanswered decision is still outstanding. Reconstruct readiness
// from earlier authorizations and policy when older events lack awaitingHuman.
function taskWaitStart(db: Connection, taskId: string) {
  return db
    .query<{ id: string; at: string; position: number }>(
      `WITH task_events AS (
        SELECT rowid AS position, id, at, kind, data FROM events
        WHERE subject_id = ?1 AND subject_kind = 'task'
      ), stage_events AS (
        SELECT position, json_extract(data, '$.revision') AS revision,
          lead(json_extract(data, '$.reason')) OVER (ORDER BY position) AS next_reason
        FROM task_events WHERE kind = 'task.stage-changed'
      ), last_action AS (
        SELECT coalesce(max(position), 0) AS position FROM task_events
        WHERE kind = 'host-check.v2-decided'
          OR (kind = 'task.operator-action' AND json_extract(data, '$.carriedFrom') IS NULL
            AND json_extract(data, '$.answerer.carried') IS NOT 1)
          OR (kind = 'task.question-answered' AND json_extract(data, '$.writer') = 'human')
          OR (kind = 'task.merge-authorized'
            AND coalesce(json_extract(data, '$.trigger'), json_extract(data, '$.answerer.kind')) = 'human'
            AND json_extract(data, '$.carriedFrom') IS NULL)
      )
      SELECT e.id, e.at, e.position FROM task_events e
      WHERE e.position > (SELECT position FROM last_action) AND (
        (e.kind = 'task.merge-ready' AND coalesce(json_extract(e.data, '$.awaitingHuman'), (
          NOT EXISTS (
            SELECT 1 FROM task_events a
            WHERE a.kind = 'task.merge-authorized' AND a.position < e.position
              AND json_extract(a.data, '$.approvalId') = json_extract(e.data, '$.approvalId')
          ) AND coalesce((
            SELECT json_extract(g.data, '$.autoMerge') FROM events g
            WHERE g.subject_kind = 'goal' AND g.kind = 'goal.auto-merge-set'
              AND g.subject_id = (SELECT goal_id FROM task_stages WHERE task_id = ?1)
              AND json_extract(g.data, '$.workflow') = 'v2' AND g.rowid < e.position
            ORDER BY g.rowid DESC LIMIT 1
          ), 'off') = 'off'
        )))
        OR (e.kind = 'task.merge-precheck'
          AND json_extract(e.data, '$.reason') = 'remote-enforcement-unverified')
        OR (e.kind = 'task.publish-ready' AND coalesce(json_extract(e.data, '$.awaitingHuman'), (
          NOT EXISTS (
            SELECT 1 FROM task_events a
            WHERE a.kind = 'task.operator-action' AND a.position < e.position
              AND json_extract(a.data, '$.carriedFrom') IS NOT NULL
              AND json_extract(a.data, '$.head') IS json_extract(e.data, '$.head')
              AND json_extract(a.data, '$.base') IS json_extract(e.data, '$.base')
              AND json_extract(a.data, '$.journalAttempt') IS json_extract(e.data, '$.journalAttempt')
          ) AND (
          SELECT json_extract(t.data, '$.tier') FROM task_events t
          WHERE t.kind = 'task.review-tier' AND t.position < e.position
            AND json_extract(t.data, '$.head') IS json_extract(e.data, '$.head')
            AND json_extract(t.data, '$.base') IS json_extract(e.data, '$.base')
            AND json_extract(t.data, '$.journalAttempt') IS json_extract(e.data, '$.journalAttempt')
            AND json_extract(t.data, '$.checkVersion') IS json_extract(e.data, '$.checkVersion')
          ORDER BY t.position DESC LIMIT 1
        ) IS NOT 'ai')))
        OR (e.kind = 'task.stage-changed'
          AND json_extract(e.data, '$.hold') NOT IN (
            SELECT value FROM json_each(?2)
            UNION ALL SELECT 'withdraw-pending'
            UNION ALL SELECT 'investigator-replan'
          )
          AND json_extract(e.data, '$.stop.kind') IS NOT 'recoverable'
          AND json_extract(e.data, '$.recoveryWait') IS NULL
          AND NOT (json_extract(e.data, '$.to') = 'plan' AND json_extract(e.data, '$.hold') = 'base-unavailable')
          AND NOT EXISTS (
            SELECT 1 FROM stage_events s WHERE s.position = e.position AND (
              s.next_reason GLOB 'investigator-*' OR EXISTS (
                SELECT 1 FROM task_events i
                WHERE i.kind = 'task.investigator-started' AND i.position > s.position
                  AND json_extract(i.data, '$.revision') = s.revision
                  AND json_extract(i.data, '$.attachment') IS NOT 1
              )
            )
          ))
      ) ORDER BY e.position LIMIT 1`,
    )
    .get(taskId, JSON.stringify(recoveryHolds));
}

export function isHumanWait(
  store: OrchestratorStore,
  item: InboxItem,
  row?: InboxRow,
) {
  if (
    !isPendingDecision(item) ||
    item.kind === "auth-renewal" ||
    (item.kind === "workplace-update" && item.id.endsWith(":unknown")) ||
    ((item.kind === "task-v2-held" || item.kind === "goal-v2-held") &&
      recoveryHolds.includes(row?.code ?? ""))
  )
    return false;
  const { proposalId } = item.subject;
  if (!proposalId) return true;
  const proposal = store.getProposalDetails(proposalId);
  return !(
    store.proposalAwaitsAgentApproval(proposalId) ||
    (proposal &&
      aiPending({ ...item, answer: store.proposalPanelAnswer(proposal) }))
  );
}

export function humanWait(
  db: Connection,
  store: OrchestratorStore,
  item: InboxItem,
  row?: InboxRow,
): Wait | undefined {
  if (!item.at || !isHumanWait(store, item, row)) return;
  const { taskId, goalId, proposalId } = item.subject;
  const taskStart =
    taskId &&
    ["task-v2-held", "task-v2-review", "task-v2-merge"].includes(item.kind)
      ? taskWaitStart(db, taskId)
      : null;
  const returnedToHuman =
    proposalId && store.exhaustedAgentApproval(proposalId)
      ? db
          .query<{ id: string; at: string }>(
            `SELECT e.id, e.finished_at AS at FROM proposal_approval_runs a
         JOIN executions e ON e.id = a.execution_id
         WHERE a.proposal_id = ? AND e.finished_at IS NOT NULL
         ORDER BY e.rowid DESC LIMIT 1`,
          )
          .get(proposalId)
      : null;
  const kind =
    row?.code === "pending-task-proposal" ? "task-registration" : item.kind;
  return {
    key: taskStart
      ? `task-human-wait:${taskStart.id}`
      : returnedToHuman
        ? `${kind}:${returnedToHuman.id}`
        : kind === item.kind
          ? item.id
          : `${kind}:${proposalId}`,
    since: taskStart?.at ?? returnedToHuman?.at ?? item.at,
    ...(taskStart && { taskStartPosition: taskStart.position }),
    kind: row?.code ?? item.kind,
    subject: taskId ? "task" : goalId ? "goal" : "project",
    subjectId: taskId ?? goalId ?? "project",
  };
}

export function humanWaitReceipt(
  db: Connection,
  wait: Wait,
  stage = 0,
  thresholdMs = 0,
) {
  return db
    .query<Omit<HumanWaitReminder, "text"> & { pendingDelivery: number }>(
      `SELECT e.id, e.at, json_extract(e.data, '$.waitedMs') AS waitedMs,
        json_extract(e.data, '$.thresholdMs') IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM events d WHERE d.subject_id = e.id AND d.kind = '${humanWaitDeliveryEvent}'
        ) AS pendingDelivery
      FROM events e
      WHERE e.subject_id = ?1 AND e.subject_kind = ?2 AND e.kind = ?3
        AND (json_extract(e.data, '$.waitId') = ?4 OR (
          e.rowid > ?5 AND json_extract(e.data, '$.thresholdMs') IS NULL
          AND json_extract(e.data, '$.waitId') GLOB 'task-v2-*'
        ))
        AND CASE WHEN json_extract(e.data, '$.thresholdMs') IS NOT NULL
          THEN json_extract(e.data, '$.thresholdMs') >= ?7
          ELSE coalesce(json_extract(e.data, '$.stage'), 2) >= ?6
        END
      ORDER BY e.rowid DESC LIMIT 1`,
    )
    .get(
      wait.subjectId,
      wait.subject,
      humanWaitReminderEvent,
      wait.key,
      wait.taskStartPosition ?? null,
      stage,
      thresholdMs,
    );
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
