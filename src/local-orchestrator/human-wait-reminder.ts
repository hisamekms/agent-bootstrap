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
  legacyStartPosition?: number;
  legacyWaitId?: string;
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
    .query<{
      startId: string | null;
      actionId: string | null;
      at: string | null;
      position: number;
    }>(
      `WITH task_events AS (
        SELECT rowid AS position, id, at, kind, data FROM events
        WHERE subject_id = ?1 AND subject_kind = 'task'
      ), goal_merge_settings AS (
        SELECT rowid AS position, id, at, json_extract(data, '$.autoMerge') AS method
        FROM events WHERE subject_kind = 'goal' AND kind = 'goal.auto-merge-set'
          AND subject_id = (SELECT goal_id FROM task_stages WHERE task_id = ?1)
          AND json_extract(data, '$.workflow') = 'v2'
      ), stage_events AS (
        SELECT position, json_extract(data, '$.revision') AS revision,
          lead(json_extract(data, '$.reason')) OVER (ORDER BY position) AS next_reason
        FROM task_events WHERE kind = 'task.stage-changed'
      ), last_action AS (
        SELECT id, position FROM task_events
        WHERE kind = 'host-check.v2-decided'
          OR (kind = 'task.operator-action' AND json_extract(data, '$.carriedFrom') IS NULL
            AND json_extract(data, '$.answerer.carried') IS NOT 1)
          OR (kind = 'task.question-answered' AND json_extract(data, '$.writer') = 'human')
          OR (kind = 'task.merge-authorized'
            AND coalesce(json_extract(data, '$.trigger'), json_extract(data, '$.answerer.kind')) = 'human'
            AND json_extract(data, '$.carriedFrom') IS NULL)
        ORDER BY position DESC LIMIT 1
      ), published_reviews AS (
        SELECT e.position, e.data, coalesce(json_extract(e.data, '$.awaitingHuman'), (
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
          ) IS NOT 'ai'
        )) AS manual
        FROM task_events e WHERE e.kind = 'task.publish-ready'
      ), reclassified_reviews AS (
        -- Tier evaluation can change the decision without publishing the PR again.
        SELECT e.position, p.data
        FROM task_events e JOIN published_reviews p ON p.position < e.position
          AND json_extract(p.data, '$.head') = json_extract(e.data, '$.head')
          AND json_extract(p.data, '$.base') = json_extract(e.data, '$.base')
          AND json_extract(p.data, '$.journalAttempt') = json_extract(e.data, '$.journalAttempt')
          AND json_extract(p.data, '$.checkVersion') IS json_extract(e.data, '$.checkVersion')
          AND json_extract(p.data, '$.number') = json_extract(e.data, '$.prNumber')
        JOIN task_events s ON s.position = (
          SELECT position FROM stage_events WHERE position < e.position
          ORDER BY position DESC LIMIT 1
        )
        WHERE e.kind = 'task.review-tier' AND json_extract(e.data, '$.tier') = 'human'
          AND json_extract(s.data, '$.to') = 'human-review'
          AND json_extract(s.data, '$.hold') IS NULL
          AND json_extract(s.data, '$.candidate') = json_extract(e.data, '$.head')
          AND json_extract(s.data, '$.base') = json_extract(e.data, '$.base')
          AND json_extract(s.data, '$.attempt') = json_extract(e.data, '$.journalAttempt')
          AND json_extract(s.data, '$.checkDigest') IS json_extract(e.data, '$.checkVersion')
          AND json_extract(s.data, '$.prNumber') = json_extract(e.data, '$.prNumber')
      ), manual_reviews AS (
        SELECT position, data FROM published_reviews WHERE manual
        UNION ALL SELECT position, data FROM reclassified_reviews
      ), merge_ready AS (
        SELECT e.position, e.data, json_extract(e.data, '$.approvalId') AS approval_id
        FROM task_events e WHERE e.kind = 'task.merge-ready'
      ), reopened_reviews AS (
        -- A resume can reuse readiness for the same tuple without republishing.
        SELECT e.position FROM task_events e
        WHERE e.kind = 'task.stage-changed'
          AND json_extract(e.data, '$.hold') IS NULL
          AND json_extract(e.data, '$.to') = 'human-review'
          AND EXISTS (
            SELECT 1 FROM (
              SELECT position, data, 'operator-resume' AS reason FROM manual_reviews
              UNION ALL
              SELECT position, data, 'approval-void' AS reason FROM published_reviews
            ) r WHERE r.position < e.position
              AND r.reason = json_extract(e.data, '$.reason')
              AND json_extract(r.data, '$.head') = json_extract(e.data, '$.candidate')
              AND json_extract(r.data, '$.base') = json_extract(e.data, '$.base')
              AND json_extract(r.data, '$.journalAttempt') = json_extract(e.data, '$.attempt')
              AND json_extract(r.data, '$.checkVersion') IS json_extract(e.data, '$.checkDigest')
              AND json_extract(r.data, '$.number') = json_extract(e.data, '$.prNumber')
          )
      ), merge_decisions AS (
        SELECT e.position, e.id, e.at, e.data AS stage_data
        FROM task_events e
        WHERE e.kind = 'task.stage-changed'
          AND json_extract(e.data, '$.reason') = 'operator-resume'
          AND json_extract(e.data, '$.hold') IS NULL
          AND json_extract(e.data, '$.from') = 'merge-queue'
          AND json_extract(e.data, '$.to') = 'merge-queue'
        UNION ALL
        SELECT g.position, g.id, g.at, (
          SELECT e.data FROM task_events e
          WHERE e.kind = 'task.stage-changed' AND e.position < g.position
          ORDER BY e.position DESC LIMIT 1
        )
        FROM goal_merge_settings g
        WHERE g.method = 'off'
          AND (SELECT p.method FROM goal_merge_settings p WHERE p.position < g.position
            ORDER BY p.position DESC LIMIT 1) IN ('merge', 'squash')
      ), reopened_merges AS (
        SELECT e.id, e.at, e.position FROM merge_decisions e
        WHERE json_extract(e.stage_data, '$.to') = 'merge-queue'
          AND json_extract(e.stage_data, '$.hold') IS NULL
          AND coalesce((SELECT g.method FROM goal_merge_settings g WHERE g.position <= e.position
            ORDER BY g.position DESC LIMIT 1), 'off') = 'off'
          AND (SELECT NOT EXISTS (
              SELECT 1 FROM task_events a
              WHERE a.kind = 'task.merge-authorized' AND a.position < e.position
                AND json_extract(a.data, '$.approvalId') = r.approval_id
            )
            FROM merge_ready r JOIN task_events approval ON approval.id = r.approval_id
            WHERE r.position < e.position
              AND approval.kind = 'task.operator-action'
              AND json_extract(approval.data, '$.action') = 'approve'
              AND json_extract(r.data, '$.head') = json_extract(e.stage_data, '$.candidate')
              AND json_extract(r.data, '$.base') = json_extract(e.stage_data, '$.base')
              AND json_extract(r.data, '$.number') = json_extract(e.stage_data, '$.prNumber')
              AND json_extract(approval.data, '$.journalAttempt') = json_extract(e.stage_data, '$.attempt')
              AND approval.id = (
                SELECT a.id FROM task_events a WHERE a.position < e.position AND (
                  a.kind IN ('task.rule-approval', 'task.approval-invalidated')
                  OR (a.kind = 'task.operator-action' AND json_extract(a.data, '$.action')
                    IN ('approve', 'revise', 'withdraw'))
                ) ORDER BY a.position DESC LIMIT 1
              )
            ORDER BY r.position DESC LIMIT 1
          )
      ), human_wait_entries AS (
      SELECT e.id, e.at, e.position FROM task_events e
      WHERE (
        (e.kind = 'task.merge-ready' AND coalesce(json_extract(e.data, '$.awaitingHuman'), (
          NOT EXISTS (
            SELECT 1 FROM task_events a
            WHERE a.kind = 'task.merge-authorized' AND a.position < e.position
              AND json_extract(a.data, '$.approvalId') = json_extract(e.data, '$.approvalId')
          ) AND coalesce((SELECT g.method FROM goal_merge_settings g WHERE g.position < e.position
            ORDER BY g.position DESC LIMIT 1), 'off') = 'off'
        )))
        OR (e.kind = 'task.merge-precheck'
          AND json_extract(e.data, '$.reason') = 'remote-enforcement-unverified')
        OR e.position IN (SELECT position FROM manual_reviews)
        OR e.position IN (SELECT position FROM reopened_reviews)
        OR (e.kind = 'task.stage-changed'
          AND json_extract(e.data, '$.hold') NOT IN (
            SELECT value FROM json_each(?2)
            UNION ALL SELECT 'withdraw-pending'
            UNION ALL SELECT 'investigator-replan'
          )
          AND json_extract(e.data, '$.stop.kind') IS NOT 'recoverable'
          AND json_extract(e.data, '$.recoveryWait') IS NULL
          AND json_extract(e.data, '$.reason') IS NOT 'investigator-workplace-restart'
          AND (json_extract(e.data, '$.hold') = 'repair-failed'
            OR json_extract(e.data, '$.reason') NOT IN ('repair-action-fixed', 'repair-action-failed')
            OR json_extract(e.data, '$.reason') IS NULL)
          AND NOT (json_extract(e.data, '$.to') = 'plan' AND json_extract(e.data, '$.hold') = 'base-unavailable')
          AND NOT EXISTS (
            SELECT 1 FROM stage_events s WHERE s.position = e.position AND (
              s.next_reason GLOB 'investigator-*'
              OR s.next_reason IN ('repair-action-fixed', 'repair-action-failed')
              OR EXISTS (
                SELECT 1 FROM task_events i
                WHERE i.kind = 'task.investigator-started' AND i.position > s.position
                  AND json_extract(i.data, '$.revision') = s.revision
                  AND json_extract(i.data, '$.attachment') IS NOT 1
              )
            )
          ))
      )
      UNION ALL SELECT id, at, position FROM reopened_merges
      ), beginning AS (
        SELECT id, at, position FROM human_wait_entries
        WHERE position > coalesce((SELECT position FROM last_action), 0)
        ORDER BY position LIMIT 1
      )
      SELECT (SELECT id FROM beginning) AS startId, (SELECT id FROM last_action) AS actionId,
        (SELECT at FROM beginning) AS at,
        coalesce((SELECT position FROM beginning), (SELECT position FROM last_action), 0) AS position
      `,
    )
    .get(taskId, JSON.stringify(recoveryHolds))!;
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
  if (
    taskId &&
    ["task-v2-held", "task-v2-review", "task-v2-merge"].includes(item.kind)
  ) {
    const { startId, actionId, at, position } = taskWaitStart(db, taskId);
    return {
      key: `task-human-wait:${startId ?? actionId ?? taskId}`,
      since: at ?? item.at,
      legacyStartPosition: position,
      kind: row?.code ?? item.kind,
      subject: "task",
      subjectId: taskId,
    };
  }
  const returnedToHuman =
    proposalId && store.exhaustedAgentApproval(proposalId)
      ? db
          .query<{ id: string; at: string; finishedPosition: number | null }>(
            `SELECT e.id, e.finished_at AS at, (
            SELECT f.rowid FROM events f WHERE f.subject_kind = 'execution'
              AND f.subject_id = e.id AND f.kind = 'execution.finished'
            ORDER BY f.rowid DESC LIMIT 1
          ) AS finishedPosition FROM proposal_approval_runs a
         JOIN executions e ON e.id = a.execution_id
         WHERE a.proposal_id = ? AND e.finished_at IS NOT NULL
         ORDER BY e.rowid DESC LIMIT 1`,
          )
          .get(proposalId)
      : null;
  const kind =
    row?.code === "pending-task-proposal" ? "task-registration" : item.kind;
  return {
    key: returnedToHuman
      ? `${kind}:${returnedToHuman.id}`
      : kind === item.kind
        ? item.id
        : `${kind}:${proposalId}`,
    since: returnedToHuman?.at ?? item.at,
    ...(item.kind === "integration" &&
      returnedToHuman?.finishedPosition != null && {
        legacyStartPosition: returnedToHuman.finishedPosition,
        legacyWaitId: item.id,
      }),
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
          AND CASE WHEN ?8 IS NULL THEN json_extract(e.data, '$.waitId') GLOB 'task-v2-*'
            ELSE json_extract(e.data, '$.waitId') = ?8 END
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
      wait.legacyStartPosition ?? null,
      stage,
      thresholdMs,
      wait.legacyWaitId ?? null,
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
