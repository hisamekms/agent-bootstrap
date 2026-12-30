import { storedObject } from "./stored-json.ts";
import type { InboxItem } from "./inbox.ts";
import { escapeTerminalControls } from "./display-text.ts";
import { failureGuide, taskStopHold } from "./operator-attention.ts";
import { latestRepair, readRepairs } from "./repair-store.ts";
import type { OrchestratorStore } from "./store.ts";
import { readStalls } from "./stall-detection.ts";
import { storedV2RecoverySnapshot } from "./workflow-store.ts";

const dayMs = 86_400_000;
const goalLimit = 200;
const taskLimit = 1_500;
const historyLimit = 100;
const historyDays = 90;
const paceLimit = 2_000;

type Connection = Parameters<
  Parameters<OrchestratorStore["workflowRead"]>[0]
>[0];

function recoveryAttempts(db: Connection, taskId: string): unknown {
  try {
    return storedObject(storedV2RecoverySnapshot(db, taskId))?.attempts;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // A broken Task recovery record cannot supply a retry count for Now.
    return undefined;
  }
}

type TaskRow = {
  id: string;
  ref: string;
  status: string;
  stage: string | null;
  hold: string | null;
  stageAt: string;
  started: number;
  legacyStage: string;
  retries: number;
  prNumber: number | null;
  queued: number;
  dependencyPending: number;
  hostCheckRunning: number;
};

function elapsed(since: string, now: number) {
  return Math.max(0, now - Date.parse(since));
}

function currentTask(
  row: TaskRow,
  human: InboxItem["kind"] | undefined,
  waiting: boolean,
  stall: { lastProgressAt: string | null } | undefined,
  outage: boolean,
  repair: "repairing" | "investigating" | undefined,
  aiHold: boolean,
  now: number,
) {
  const { id, ref, status, stage, hold, stageAt, started, legacyStage } = row;
  const subject = { id, ref };
  if (stage === "withdrawn" || status === "cancelled")
    return { ...subject, state: "cancelled" as const };
  if (stage === "done" || status === "succeeded")
    return {
      ...subject,
      state: "done" as const,
      note: row.prNumber ? "マージ" : "コミットのみ",
    };
  if (human)
    return {
      ...subject,
      state: "human" as const,
      ...(human === "task-v2-merge" && { note: "マージ待ち" }),
      ...(hold === "merged-unbound" && { note: "マージ結果の確認" }),
      ...(hold && taskStopHold(hold) && { note: failureGuide(hold).summary }),
    };
  const running = () => ({
    ...subject,
    state: "running" as const,
    stage: stage ?? legacyStage,
    stageElapsedMs: elapsed(stageAt, now),
  });
  if (row.hostCheckRunning) return running();
  if (hold === "repair-failed")
    return { ...subject, state: "failed" as const, note: "修理を諦めた" };
  if (repair || aiHold)
    return {
      ...running(),
      note:
        hold === "scope-replan"
          ? "計画し直し中"
          : repair === "repairing" || hold === "investigator-replan"
            ? "修理中"
            : repair === "investigating"
              ? "調査中"
              : hold === "transient-stage-retry"
                ? "再試行を待機中"
                : "自動回復中",
    };
  if (
    !waiting &&
    !outage &&
    (stall || status === "stalled" || hold === "stalled")
  )
    return {
      ...subject,
      state: "stalled" as const,
      inactiveMs: elapsed(stall?.lastProgressAt ?? stageAt, now) || 0,
    };
  if (status === "failed" || (hold && taskStopHold(hold) && !outage))
    return {
      ...subject,
      state: "failed" as const,
      note: hold ? failureGuide(hold).summary : "失敗",
    };
  if (
    waiting ||
    row.dependencyPending ||
    row.queued ||
    hold === "host-check-required" ||
    (!stage && status !== "running") ||
    ((stage === "plan" || stage === "implement") && !started && !hold)
  )
    return { ...subject, state: "pending" as const };
  return {
    ...running(),
    ...(row.retries > 0 && { note: `再試行 ${row.retries}回目` }),
  };
}

function activeGoals(
  store: OrchestratorStore,
  db: Connection,
  humanTasks: ReadonlyMap<string, InboxItem["kind"]>,
  stalls: ReturnType<typeof readStalls>,
  now: number,
) {
  const goals = store.listGoals(
    "active",
    goalLimit + 1,
    false,
    store.v2Runtime,
  );
  const selected = goals.slice(0, goalLimit);
  const ids = selected.map(({ id }) => id);
  const dependencies = store.goalDependenciesByGoal(ids);
  let remaining = taskLimit;
  let truncated = goals.length > goalLimit;
  const tasksForGoal = db.query<TaskRow>(`
    SELECT t.id, t.ref, coalesce((
      SELECT CASE WHEN json_extract(e.data, '$.status') = 'stalled' THEN 'stalled' END
      FROM events e WHERE e.subject_kind = 'task' AND e.subject_id = t.id
        AND e.kind = 'task.status' ORDER BY e.rowid DESC LIMIT 1
    ), t.status) AS status, s.stage, s.hold_reason AS hold, s.pr_number AS prNumber,
      (SELECT count(*) FROM events e WHERE e.subject_kind = 'task'
        AND e.subject_id = t.id AND e.kind = 'task.retried') AS retries,
      EXISTS (SELECT 1 FROM executions q
        WHERE q.task_id = t.id AND q.status = 'queued') AS queued,
      EXISTS (SELECT 1 FROM json_each(t.content_json, '$.dependsOn') d
        LEFT JOIN tasks prerequisite ON prerequisite.id = d.value
        WHERE prerequisite.status IS NOT 'succeeded') AS dependencyPending,
      EXISTS (SELECT 1 FROM check_runs c WHERE c.task_id = t.id
        AND c.location = 'host' AND c.status = 'running'
        AND c.commit_oid = s.candidate_commit)
        OR EXISTS (SELECT 1 FROM host_check_runs c
          WHERE c.task_id = t.id AND c.status = 'running') AS hostCheckRunning,
      coalesce((
        SELECT at FROM events e WHERE e.subject_kind = 'task' AND e.subject_id = t.id
          AND e.kind = 'task.stage-changed' AND json_extract(e.data, '$.to') = s.stage
          AND json_extract(e.data, '$.from') IS NOT s.stage ORDER BY e.rowid DESC LIMIT 1
      ), s.updated_at, x.started_at, e.at, t.created_at) AS stageAt,
      CASE
        WHEN t.status = 'awaiting-host-check' OR x.mode = 'verification' THEN 'check'
        WHEN x.mode = 'review' THEN 'review'
        WHEN t.status = 'awaiting-integration' OR json_extract(e.data, '$.code') IN
          ('integration-in-progress', 'integration-uncertain') THEN 'integration'
        ELSE 'implement'
      END AS legacyStage,
      EXISTS (SELECT 1 FROM events e WHERE e.subject_kind = 'task' AND e.subject_id = t.id
        AND e.kind = 'task.stage-started' AND json_extract(e.data, '$.stage') = s.stage) AS started
    FROM tasks t LEFT JOIN task_stages s ON s.task_id = t.id
    LEFT JOIN events e ON e.rowid = (
      SELECT rowid FROM events
      WHERE subject_kind = 'task' AND subject_id = t.id AND kind = 'task.status'
        AND json_extract(data, '$.status') = t.status ORDER BY rowid DESC LIMIT 1
    )
    LEFT JOIN executions x ON x.rowid = (
      SELECT rowid FROM executions WHERE task_id = t.id AND status = 'running'
      ORDER BY rowid LIMIT 1
    )
    WHERE t.goal_id = ? ORDER BY t.rowid LIMIT ?
  `);
  const planningSince = db.query<{ at: string }>(`
    SELECT at FROM events WHERE subject_kind = 'goal' AND subject_id = ?
      AND kind = 'goal.planner-authorized' ORDER BY rowid DESC LIMIT 1
  `);
  const entries = selected.map(({ id, ref, content, createdAt }) => {
    const prerequisites = dependencies.get(id) ?? [];
    const missingDependency = prerequisites.some(
      ({ status }) => status === "missing",
    );
    const waitingFor = prerequisites.flatMap((entry) =>
      "id" in entry &&
      entry.status !== "missing" &&
      entry.status !== "done" &&
      !entry.released
        ? [{ id: entry.id, ref: entry.ref }]
        : [],
    );
    const rows = tasksForGoal.all(id, remaining + 1);
    const omittedTasks = rows.length > remaining;
    if (omittedTasks) {
      truncated = true;
      rows.pop();
    }
    remaining -= rows.length;
    const tasks = rows.map((row) => {
      const repair = row.stage ? latestRepair(db, row.id) : undefined;
      const human = humanTasks.get(row.id);
      const attempts =
        row.stage && !human ? recoveryAttempts(db, row.id) : undefined;
      const entries: unknown[] = Array.isArray(attempts) ? attempts : [];
      const retries = entries.filter((entry) => {
        const attempt = storedObject(entry);
        const kind = attempt?.kind;
        return (
          storedObject(attempt?.cause)?.stage === row.stage &&
          (kind === "transient-stage-retry" ||
            kind === "investigator-stage-retry" ||
            kind === "flaky-check-retry" ||
            kind === "infrastructure-retry")
        );
      }).length;
      const task = currentTask(
        retries ? { ...row, retries } : row,
        human,
        missingDependency || waitingFor.length > 0,
        stalls.tasks.get(row.id),
        stalls.outage !== null,
        repair?.status === "repairing" || repair?.status === "investigating"
          ? repair.status
          : undefined,
        row.hold !== null && store.v2HoldOwnedByAi(row.id),
        now,
      );
      return missingDependency && task.state === "pending"
        ? { ...task, state: "human" as const }
        : task;
    });
    const runningTasks = tasks.flatMap((task) =>
      task.state === "running" ? [task] : [],
    );
    const decomposition = store.goalDecomposition(id);
    const planning =
      runningTasks.length === 0 &&
      (decomposition?.status === "queued" ||
        decomposition?.status === "running" ||
        (!omittedTasks &&
          rows.every(
            ({ stage }) => stage === "done" || stage === "withdrawn",
          )));
    return {
      id,
      ref,
      title: escapeTerminalControls(content.title),
      ...(missingDependency
        ? { state: "dependency-missing" as const }
        : waitingFor.length
          ? { state: "dependency-wait" as const, waitingFor }
          : planning
            ? {
                state: "planning" as const,
                planningElapsedMs: elapsed(
                  (decomposition?.executionId &&
                    store.getExecution(decomposition.executionId)?.startedAt) ||
                    rows.reduce(
                      (latest, task) =>
                        task.stageAt > latest ? task.stageAt : latest,
                      planningSince.get(id)?.at ?? createdAt,
                    ),
                  now,
                ),
              }
            : { state: "active" as const }),
      tasks,
      runningTasks,
    };
  });
  return { entries, truncated };
}

const goalMerge = `subject_kind = 'goal' AND (
  kind = 'publish.pr-merged' OR (kind = 'publish.polled' AND json_extract(data, '$.record.pr.state') = 'merged')
)`;
const taskMerge = `subject_kind = 'task' AND kind = 'task.publish-result'
  AND json_extract(data, '$.step') = 'observe-merge' AND json_extract(data, '$.state') = 'merged'`;
const prNumber = `coalesce(json_extract(data, '$.record.pr.number'), json_extract(data, '$.prNumber'), json_extract(data, '$.number'))`;

const historyKinds = [
  "goalsCompleted",
  "merges",
  "recoveries",
  "resumes",
  "goalsAdded",
] as const;
type HistoryKind = (typeof historyKinds)[number];
type HistoryEntry = { id: string; ref: string; title: string; at: string };

function history(
  db: Connection,
  since: number | undefined,
  now: number,
  currentOnly: boolean,
) {
  if (since === undefined) return null;
  const cutoff = Math.max(since, now - historyDays * dayMs);
  const grouped = Object.fromEntries(
    historyKinds.map((kind) => [
      kind,
      { count: 0, entries: [] as HistoryEntry[] },
    ]),
  ) as Record<HistoryKind, { count: number; entries: HistoryEntry[] }>;
  const rows = db
    .query<HistoryEntry & { category: HistoryKind; count: number }>(
      `
    WITH candidates AS (
      SELECT e.rowid AS position, e.at, e.subject_kind, e.subject_id, ${prNumber} AS pr,
        CASE
          WHEN subject_kind = 'goal' AND kind = 'goal.registered' THEN 'goalsAdded'
          WHEN subject_kind = 'goal' AND (kind = 'goal.v2-completed'
            OR (kind = 'goal.status' AND json_extract(data, '$.status') = 'done')) THEN 'goalsCompleted'
          WHEN (${goalMerge}) OR (${taskMerge}) THEN 'merges'
          WHEN subject_kind = 'task' AND (
            (kind = 'task.recovery-wait-finished' AND json_extract(data, '$.result') = 'resume')
            OR (kind = 'task.stage-changed' AND json_extract(data, '$.reason') IN
              ('investigator-stage-retry', 'investigator-executor-fix', 'check-retry',
                'investigator-resume-task', 'investigator-restart-task-vm',
                'investigator-release-slot'))
            OR (kind = 'task.retried' AND json_extract(data, '$.origin.kind') = 'actor')
          ) THEN 'recoveries'
          WHEN subject_kind = 'task' AND (
            (kind = 'task.stage-changed' AND json_extract(data, '$.reason') = 'operator-resume')
            OR (kind = 'task.retried' AND json_extract(data, '$.origin.kind') IS NOT 'actor')
          ) THEN 'resumes'
        END AS category
      FROM events e WHERE e.at > ?1 AND e.at <= ?2
    ), ranked AS (
      SELECT c.category, c.subject_id AS id, coalesce(t.ref, g.ref) AS ref,
        json_extract(coalesce(t.content_json, g.content_json), '$.title') AS title, c.at,
        count(*) OVER (PARTITION BY c.category) AS count,
        row_number() OVER (PARTITION BY c.category ORDER BY c.at DESC, c.position DESC) AS rank
      FROM candidates c
      LEFT JOIN goals g ON c.subject_kind = 'goal' AND g.id = c.subject_id
      LEFT JOIN tasks t ON c.subject_kind = 'task' AND t.id = c.subject_id
      WHERE c.category IS NOT NULL AND (g.id IS NOT NULL OR t.id IS NOT NULL)
        AND (NOT ?4 OR EXISTS (
          SELECT 1 FROM goal_workflows w WHERE w.goal_id = coalesce(t.goal_id, g.id) AND w.workflow = 'v2'
        ))
        AND (c.category <> 'merges' OR NOT EXISTS (
          SELECT 1 FROM events prior WHERE prior.subject_id = c.subject_id
            AND prior.subject_kind = c.subject_kind AND prior.rowid < c.position
            AND ((${goalMerge}) OR (${taskMerge})) AND (${prNumber}) IS c.pr
        ))
    )
    SELECT category, id, ref, title, at, count FROM ranked WHERE rank <= ?3 ORDER BY category, rank
  `,
    )
    .all(
      new Date(cutoff).toISOString(),
      new Date(now).toISOString(),
      historyLimit,
      Number(currentOnly),
    );
  for (const { category, count, title, ...entry } of rows) {
    grouped[category].count = count;
    grouped[category].entries.push({
      ...entry,
      title: escapeTerminalControls(title),
    });
  }
  return {
    since: new Date(since).toISOString(),
    from: new Date(cutoff).toISOString(),
    truncated: cutoff > since || rows.some(({ count }) => count > historyLimit),
    ...grouped,
  };
}

type Completion = {
  id: string;
  createdAt: string;
  finishedAt: string;
  position: number;
};
type PaceEvent = {
  taskId: string;
  at: string;
  position: number;
  kind: string;
  stage: string | null;
  action: string | null;
  human: number | null;
  roundTrips: number | null;
  requestedAt: string | null;
};

function completedTasks(
  db: Connection,
  from: string,
  through: string,
  currentOnly: boolean,
) {
  return db
    .query<Completion>(
      `
    SELECT t.id, t.created_at AS createdAt, e.at AS finishedAt, e.rowid AS position
    FROM tasks t JOIN events e ON e.rowid = (
      SELECT rowid FROM events
      WHERE subject_kind = 'task' AND subject_id = t.id
        AND ((kind = 'task.status' AND json_extract(data, '$.status') = 'succeeded')
          OR (kind = 'task.stage-changed' AND json_extract(data, '$.to') = 'done'))
      ORDER BY rowid DESC LIMIT 1
    )
    WHERE t.status = 'succeeded' AND e.at >= ?1 AND e.at <= ?2
      AND (NOT ?4 OR EXISTS (
        SELECT 1 FROM goal_workflows w WHERE w.goal_id = t.goal_id AND w.workflow = 'v2'
      ))
    ORDER BY e.at DESC, e.rowid DESC LIMIT ?3
  `,
    )
    .all(from, through, paceLimit + 1, Number(currentOnly));
}

function paceEvents(db: Connection, tasks: readonly Completion[]) {
  return db
    .query<PaceEvent>(
      `
    WITH selected AS (
      SELECT json_extract(value, '$.id') AS id,
        json_extract(value, '$.position') AS position, json_extract(value, '$.finishedAt') AS finished
      FROM json_each(?)
    ), proposal_decisions AS (
      SELECT coalesce(t.id, json_extract(p.content_json, '$.taskId')) AS taskId,
        a.at, a.decision, a.gate, p.created_at,
        a.answerer_kind = 'human' AND json_type(a.answerer_json, '$.delegate') IS NULL AS human
      FROM approvals a JOIN proposals p ON p.id = a.proposal_id
      LEFT JOIN tasks t ON a.gate = 'task-registration' AND t.proposal_id = p.id
      WHERE a.gate IN ('task-registration', 'integration', 'host-check')
    )
    SELECT s.id AS taskId, e.at, e.rowid AS position, kind,
      json_extract(data, '$.to') AS stage,
      CASE kind
        WHEN 'task.retried' THEN json_extract(data, '$.origin.kind')
        WHEN 'task.merge-authorized' THEN coalesce(json_extract(data, '$.trigger'),
          json_extract(data, '$.answerer.kind'))
        ELSE json_extract(data, '$.action')
      END AS action,
      CASE kind
        WHEN 'task.stage-changed' THEN json_extract(data, '$.hold') IS NOT NULL
          AND json_extract(data, '$.stop.kind') = 'human-only'
        WHEN 'task.question-answered' THEN json_extract(data, '$.writer') = 'human'
        WHEN 'task.operator-action' THEN 1
        WHEN 'host-check.v2-decided' THEN 1
        ELSE 0
      END AS human,
      json_extract(data, '$.roundTrips') AS roundTrips,
      NULL AS requestedAt
    FROM selected s CROSS JOIN events e ON e.subject_id = s.id
    WHERE e.subject_kind = 'task' AND e.rowid <= s.position AND (
      kind IN ('task.stage-changed', 'task.question-answered', 'task.operator-action',
        'task.publish-ready', 'task.merge-ready', 'task.merge-authorized', 'task.retried',
        'task.review-feedback', 'host-check.v2-decided')
      OR (kind = 'task.status' AND json_extract(data, '$.code') IN ('revision', 'host-check-revision'))
    )
    UNION ALL
    SELECT p.taskId, p.at, 0, 'proposal', NULL, p.decision, p.human, NULL, p.created_at
    FROM proposal_decisions p JOIN selected s ON s.id = p.taskId AND p.at <= s.finished
    WHERE p.human OR (p.gate = 'integration' AND p.decision = 'reject')
    UNION ALL
    SELECT s.id, x.finished_at, 0, 'review-revise', NULL, NULL, 0, NULL, NULL
    FROM selected s CROSS JOIN executions x ON x.task_id = s.id
    WHERE x.actor = 'Reviewer' AND x.mode = 'review' AND x.finished_at <= s.finished
      AND json_extract(x.result_json, '$.review') IN ('revise', 'concern')
    ORDER BY position
  `,
    )
    .all(JSON.stringify(tasks));
}

function taskPace(task: Completion, events: readonly PaceEvent[]) {
  const start = Date.parse(task.createdAt);
  const end = Math.max(start, Date.parse(task.finishedAt));
  const waits: [number, number][] = [];
  let humanHold: number | undefined;
  let stage: string | null = null;
  let stageAt = start;
  let readyAt: number | undefined;
  let straightThrough = true;
  // A proposal and a stage hold can describe the same wait.
  const wait = (from: number, to: number) => {
    waits.push([
      Math.max(start, Math.min(end, from)),
      Math.max(start, Math.min(end, to)),
    ]);
  };
  for (const event of events) {
    const at = Date.parse(event.at);
    if (
      (event.kind !== "task.stage-changed" && event.human) ||
      (event.roundTrips ?? 0) > 0 ||
      event.kind === "review-revise" ||
      event.kind === "task.review-feedback" ||
      event.kind === "task.status" ||
      (event.kind === "proposal" && event.action === "reject") ||
      (event.kind === "task.retried" && event.action !== "actor")
    )
      straightThrough = false;
    switch (event.kind) {
      case "task.stage-changed":
        if (event.human) humanHold ??= at;
        else if (humanHold !== undefined) {
          wait(humanHold, at);
          humanHold = undefined;
        }
        if (event.stage !== stage) {
          stage = event.stage;
          stageAt = at;
          readyAt = undefined;
        }
        break;
      case "task.publish-ready":
        if (stage === "human-review") readyAt ??= at;
        break;
      case "task.merge-ready":
        if (stage === "merge-queue") readyAt ??= at;
        break;
      case "task.operator-action":
        if (
          stage === "human-review" &&
          ["approve", "revise"].includes(event.action ?? "")
        )
          wait(readyAt ?? stageAt, at);
        break;
      case "task.merge-authorized":
        if (event.action === "human") {
          straightThrough = false;
          if (stage === "merge-queue") wait(readyAt ?? stageAt, at);
        }
        break;
      case "proposal":
        if (event.human && event.requestedAt)
          wait(Date.parse(event.requestedAt), at);
        break;
    }
  }
  if (humanHold !== undefined) wait(humanHold, end);
  let lastEnd = start;
  let humanWaitMs = 0;
  for (const [from, through] of waits.sort(([a], [b]) => a - b)) {
    humanWaitMs += Math.max(0, through - Math.max(lastEnd, from));
    lastEnd = Math.max(lastEnd, through);
  }
  return { straightThrough, durationMs: end - start, humanWaitMs };
}

function median(values: number[]) {
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return (values[middle]! + values[Math.floor((values.length - 1) / 2)]!) / 2;
}

function pace(db: Connection, now: number, currentOnly: boolean) {
  const today = Math.floor(now / dayMs) * dayMs;
  const currentStart = today - 6 * dayMs;
  const previousStart = currentStart - 7 * dayMs;
  const date = (ms: number) => new Date(ms).toISOString();
  const completions = completedTasks(
    db,
    date(previousStart),
    date(now),
    currentOnly,
  );
  const truncated = completions.length > paceLimit;
  if (truncated) completions.pop();
  const byTask = new Map<string, PaceEvent[]>();
  for (const event of paceEvents(db, completions)) {
    const existing = byTask.get(event.taskId);
    if (existing) existing.push(event);
    else byTask.set(event.taskId, [event]);
  }
  const daily = Array.from({ length: 7 }, (_, i) => ({
    day: date(currentStart + i * dayMs).slice(0, 10),
    completed: 0,
    straightThrough: 0,
  }));
  const previousWeek = { completed: 0, straightThrough: 0 };
  const durations: number[] = [];
  const waits: number[] = [];
  for (const task of completions) {
    const day = Math.floor(
      (Date.parse(task.finishedAt) - currentStart) / dayMs,
    );
    const stats = daily[day] ?? previousWeek;
    const sample = taskPace(task, byTask.get(task.id) ?? []);
    stats.completed++;
    if (sample.straightThrough) stats.straightThrough++;
    if (day >= 0) {
      durations.push(sample.durationMs);
      waits.push(sample.humanWaitMs);
    }
  }
  const withRate = <T extends typeof previousWeek>(stats: T) => ({
    ...stats,
    rate:
      stats.completed === 0 ? null : stats.straightThrough / stats.completed,
  });
  return {
    daily: daily.map(withRate),
    previousWeek: withRate(previousWeek),
    medianDurationMs: median(durations),
    medianHumanWaitMs: median(waits),
    truncated,
  };
}

export function readNow(
  store: OrchestratorStore,
  humanItems: readonly InboxItem[],
  inboxTruncated: boolean,
  since: number | undefined,
  now: number,
) {
  const humanTasks = new Map(
    humanItems.flatMap(({ kind, subject: { taskId } }) =>
      taskId ? [[taskId, kind] as const] : [],
    ),
  );
  let longestWaitMs = null;
  for (const { at } of humanItems) {
    if (at !== null)
      longestWaitMs = Math.max(longestWaitMs ?? 0, elapsed(at, now));
  }
  return store.workflowRead((db) => {
    const stalls = readStalls(db, store.v2Runtime);
    return {
      at: new Date(now).toISOString(),
      yourTurn: {
        count: humanItems.length,
        longestWaitMs,
        truncated: inboxTruncated,
      },
      goals: activeGoals(store, db, humanTasks, stalls, now),
      sinceLastVisit: history(db, since, now, store.v2Runtime),
      pace: pace(db, now, store.v2Runtime),
      ...readRepairs(db, stalls.tasks.keys()),
      ...(stalls.outage && { outage: stalls.outage, repairCount: 1 }),
    };
  });
}
