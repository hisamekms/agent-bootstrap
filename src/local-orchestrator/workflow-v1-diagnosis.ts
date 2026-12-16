import { legacyRecordsOnV2Message } from "./operator-attention.ts";
import type { Connection } from "./store.ts";
import type { Workflow } from "./workflow-store.ts";

type GoalRow = {
  id: string;
  ref: string | null;
  status: "active" | "done" | "cancelled";
  workflow: Workflow | null;
};
type TaskRow = {
  id: string;
  ref: string | null;
  goalId: string;
  status:
    | "registered"
    | "running"
    | "awaiting-integration"
    | "awaiting-host-check"
    | "succeeded"
    | "failed"
    | "cancelled";
};
type ProposalRow = {
  id: string;
  goalId: string | null;
  kind: "goal" | "task" | "integration" | "host-check";
  status: "pending" | "approved" | "rejected" | "registered" | "lapsed";
};
type PublishRow = {
  goalId: string;
  repository: string | null;
  prNumber: number | null;
  prState: unknown;
  autoMerge: unknown;
  prPresent: number;
  pendingMutation: unknown;
  incomplete: number;
  closeDiscard: number;
  actionUnknown: number;
  queue: number;
  autoMergeUncertain: number;
};
type Issue = {
  code: string;
  goal: string;
  task?: string;
  proposalId?: string;
  repository?: string;
  prNumber?: number;
  dependency?: string;
  message?: string;
};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function reference(row: { ref: string | null; id: string }) {
  if (row.ref && /^G[1-9][0-9]*(?:-[1-9][0-9]*)?$/.test(row.ref))
    return row.ref;
  return recordId(row.id);
}

function recordId(id: string) {
  if (!uuid.test(id)) throw new Error("invalid-record-id");
  return id;
}

function pullRequest(row: PublishRow) {
  const { prNumber, prState, autoMerge } = row;
  if (prNumber === null) return;
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0)
    throw new Error("invalid-pr-number");
  return {
    number: prNumber,
    state:
      prState === "open" || prState === "closed" || prState === "merged"
        ? prState
        : ("unknown" as const),
    autoMerge:
      autoMerge === "off" ||
      autoMerge === "squash" ||
      autoMerge === "merge" ||
      autoMerge === "rebase"
        ? autoMerge
        : ("unknown" as const),
  };
}

const goalPublishRecordEvent = `e.subject_kind = 'goal' AND e.kind LIKE 'publish.%'
  AND json_type(e.data, '$.record') = 'object'`;

function terminalPr(state: unknown) {
  return state === "merged" || state === "closed";
}

export function v2GoalsWithLegacyRecords(
  db: Connection,
  openProblemsOnly = false,
) {
  const rows = db
    .query<{
      id: string;
      ref: string;
      at: string;
      goalPublish: 0 | 1;
      autoMerge: 0 | 1;
    }>(
      `
    WITH legacy_publish AS (
      SELECT e.subject_id, e.rowid,
        json_extract(e.data, '$.record.destination.repository') AS repo,
        json_extract(e.data, '$.record.pr.number') AS number,
        json_extract(e.data, '$.record.pr.state') AS state
      FROM events e WHERE e.subject_kind = 'goal' AND e.kind LIKE 'publish.%'
        AND CASE WHEN json_valid(e.data) THEN json_type(e.data, '$.record') = 'object' END
    ), latest_pr AS (
      SELECT subject_id, state, row_number() OVER (
        PARTITION BY subject_id, repo, number ORDER BY rowid DESC
      ) AS observation
      FROM legacy_publish WHERE number IS NOT NULL
    ), v2_records AS (
      SELECT g.id, g.ref, g.status, g.created_at AS at, g.rowid AS position,
        EXISTS (SELECT 1 FROM proposals WHERE kind = 'integration' AND
          CASE WHEN json_valid(content_json) THEN json_extract(content_json, '$.goalId') END = g.id
        ) AS integration,
        EXISTS (SELECT 1 FROM legacy_publish e WHERE e.subject_id = g.id) AS goalPublish,
        EXISTS (SELECT 1 FROM events e WHERE e.subject_id = g.id AND e.subject_kind = 'goal' AND
          CASE WHEN json_valid(e.data) THEN (
            (e.kind = 'goal.auto-merge-set' AND json_extract(e.data, '$.workflow') IS NOT 'v2')
            OR (e.kind = 'goal.registered' AND json_extract(e.data, '$.autoMerge') IN ('merge', 'squash', 'rebase'))
          ) END
        ) AS autoMerge
      FROM goal_workflows w JOIN goals g ON g.id = w.goal_id WHERE w.workflow = 'v2'
    )
    SELECT id, ref, at, goalPublish, autoMerge FROM v2_records r
    WHERE (integration OR goalPublish OR autoMerge) AND (
      NOT ? OR status NOT IN ('done', 'cancelled') OR EXISTS (
        SELECT 1 FROM latest_pr p WHERE p.subject_id = r.id AND p.observation = 1
          AND p.state IS NOT 'closed' AND p.state IS NOT 'merged'
      )
    ) ORDER BY position
  `,
    )
    .all(Number(openProblemsOnly));
  if (!openProblemsOnly) return { rows, dropped: 0 };
  const valid = rows.filter(
    ({ ref, at }) =>
      typeof ref === "string" &&
      /^G[1-9][0-9]*$/.test(ref) &&
      typeof at === "string" &&
      Number.isFinite(Date.parse(at)),
  );
  const malformed = db
    .query<{ count: number }>(
      `
    SELECT (SELECT count(*) FROM proposals WHERE kind = 'integration' AND NOT json_valid(content_json))
      + (SELECT count(*) FROM events e JOIN goal_workflows w ON w.goal_id = e.subject_id
        WHERE w.workflow = 'v2' AND e.subject_kind = 'goal' AND NOT json_valid(e.data)
          AND (e.kind LIKE 'publish.%' OR e.kind IN ('goal.auto-merge-set', 'goal.registered'))) AS count
  `,
    )
    .get()!.count;
  return { rows: valid, dropped: malformed + rows.length - valid.length };
}

export function projectWorkflowV1(db: Connection) {
  const tables = new Set(
    db
      .query<{ name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'table'",
      )
      .all()
      .map(({ name }) => name),
  );
  const columns = (table: "goals" | "tasks") =>
    db.query<{ name: string }>(`PRAGMA table_info(${table})`).all();
  const goals = db
    .query<GoalRow>(
      `
    SELECT g.id, ${columns("goals").some(({ name }) => name === "ref") ? "g.ref" : "NULL AS ref"},
      g.status, ${tables.has("goal_workflows") ? "w.workflow" : "NULL AS workflow"}
    FROM goals g ${tables.has("goal_workflows") ? "LEFT JOIN goal_workflows w ON w.goal_id = g.id" : ""}
    ORDER BY g.rowid`,
    )
    .all();
  const tasks = db
    .query<TaskRow>(
      `
    SELECT id, ${columns("tasks").some(({ name }) => name === "ref") ? "ref" : "NULL AS ref"},
      goal_id AS goalId, status FROM tasks ORDER BY rowid`,
    )
    .all();
  const proposals = db
    .query<ProposalRow>(
      `
    SELECT p.id, coalesce(g.id, json_extract(p.content_json, '$.goalId')) AS goalId,
      p.kind, p.status
    FROM proposals p LEFT JOIN goals g ON g.proposal_id = p.id ORDER BY p.rowid`,
    )
    .all();
  const goalById = new Map(goals.map((row) => [row.id, row]));
  const taskById = new Map(tasks.map((row) => [row.id, row]));
  const goal = (id: string) => {
    const row = goalById.get(id);
    if (!row) throw new Error("missing-goal");
    return row;
  };
  const isV2 = (id: string) => goal(id).workflow === "v2";
  const taskRef = (id: string) => reference(taskById.get(id)!);
  const issues: Issue[] = [];
  const sideEffects: Issue[] = [];
  const onGoal = (id: string, code: string) => ({
    goal: reference(goal(id)),
    code,
  });

  // Goal Publisher writes snapshots to events. Read all PR identities, but
  // judge each PR by its last observation and each journal by its latest record.
  const latestPublish = new Map<string, PublishRow>();
  const latestPr = new Map<string, PublishRow>();
  for (const row of db
    .query<PublishRow>(
      `
    SELECT e.subject_id AS goalId,
      json_extract(e.data, '$.record.destination.repository') AS repository,
      json_extract(e.data, '$.record.pr.number') AS prNumber,
      json_extract(e.data, '$.record.pr.state') AS prState,
      json_extract(e.data, '$.record.pr.autoMerge') AS autoMerge,
      coalesce(json_type(e.data, '$.record.pr') <> 'null', 0) AS prPresent,
      CASE WHEN json_type(e.data, '$.record.pendingMutation') <> 'null'
        THEN coalesce(json_extract(e.data, '$.record.pendingMutation.step'), '')
      END AS pendingMutation,
      json_extract(e.data, '$.record.phase') IN ('push', 'pr', 'auto-merge') AS incomplete,
      coalesce(json_type(e.data, '$.record.closeDiscard') <> 'null', 0) AS closeDiscard,
      json_extract(e.data, '$.record.prActionOutcome') IS 'unknown' AS actionUnknown,
      (json_extract(e.data, '$.record.pr.remoteMergeQueue') IS 1 OR
       json_extract(e.data, '$.record.pr.remoteMergeQueueUnknown') IS 1) AS queue,
      (json_type(e.data, '$.record.disarmFailure') IS 'text' OR
       json_type(e.data, '$.record.pollFailure') IS 'text') AS autoMergeUncertain
    FROM events e JOIN goals g ON g.id = e.subject_id
    WHERE ${goalPublishRecordEvent} ORDER BY e.rowid`,
    )
    .iterate()) {
    latestPublish.set(row.goalId, row);
    if (row.prNumber !== null)
      latestPr.set(
        JSON.stringify([row.goalId, row.repository, row.prNumber]),
        row,
      );
  }
  const goalsWithUnsettledPr = new Set(
    [...latestPr.values()]
      .filter(({ prState }) => !terminalPr(prState))
      .map(({ goalId }) => goalId),
  );
  for (const row of latestPublish.values()) {
    const { goalId, pendingMutation, closeDiscard, actionUnknown, prNumber } =
      row;
    const pr = prNumber === null ? {} : { prNumber: pullRequest(row)!.number };
    const unidentifiedPr = row.prPresent && prNumber === null;
    if (unidentifiedPr)
      sideEffects.push(onGoal(goalId, "goal-pr-state-unknown"));
    const { status } = goal(goalId);
    const settled =
      (status === "done" || status === "cancelled") &&
      !unidentifiedPr &&
      !goalsWithUnsettledPr.has(goalId);
    if (pendingMutation !== null)
      sideEffects.push({
        ...onGoal(
          goalId,
          pendingMutation === "push" ||
            pendingMutation === "open-pr" ||
            pendingMutation === "auto-merge"
            ? pendingMutation
            : "publish-mutation-unknown",
        ),
        ...pr,
      });
    else if (row.incomplete && !settled)
      sideEffects.push({ ...onGoal(goalId, "publish-incomplete"), ...pr });
    if (closeDiscard)
      sideEffects.push({ ...onGoal(goalId, "close-discard"), ...pr });
    if (actionUnknown)
      sideEffects.push({ ...onGoal(goalId, "pr-action-unknown"), ...pr });
  }

  const goalPullRequests = [...latestPr.values()].map((row) => {
    const pr = pullRequest(row)!;
    const subject = { goal: reference(goal(row.goalId)), prNumber: pr.number };
    // Auto-merge and queue observations have no effect on a terminal PR.
    if (pr.state === "open" || pr.state === "unknown") {
      sideEffects.push({
        ...subject,
        code: pr.state === "open" ? "goal-pr-open" : "goal-pr-state-unknown",
      });
      if (pr.autoMerge !== "off" || row.autoMergeUncertain)
        sideEffects.push({
          ...subject,
          code:
            row.autoMergeUncertain || pr.autoMerge === "unknown"
              ? "remote-auto-merge-unknown"
              : "remote-auto-merge-enabled",
        });
      if (row.queue)
        sideEffects.push({ ...subject, code: "remote-merge-queue" });
    }
    if (pr.state === "merged" && goal(row.goalId).status === "cancelled")
      issues.push({
        ...subject,
        code: "cancelled-goal-pr-merged",
        ...(typeof row.repository === "string" &&
          /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(
            row.repository,
          ) && { repository: row.repository }),
        message: "取り下げ済みの Goal にマージ済みの PR があります。",
      });
    return { goalId: row.goalId, goal: subject.goal, ...pr };
  });

  // Manual merge and close authorizations precede the provider call and
  // can be the last audit entry if the host stops before saving a result.
  for (const { goalId, prNumber } of db
    .query<{ goalId: string; prNumber: number }>(
      `
      SELECT subject_id AS goalId, json_extract(data, '$.prNumber') AS prNumber
      FROM events e
      WHERE subject_kind = 'goal' AND kind = 'publish.authorized'
        AND json_extract(data, '$.step') IN ('merge-pr', 'close-pr')
        AND NOT EXISTS (
          SELECT 1 FROM events later
          WHERE later.subject_kind = 'goal' AND later.subject_id = e.subject_id
            AND later.rowid > e.rowid AND later.kind LIKE 'publish.%'
            AND later.kind <> 'publish.authorized'
            AND (json_extract(later.data, '$.record.pr.number') = json_extract(e.data, '$.prNumber')
              OR (later.kind = 'publish.failed'
                AND json_extract(later.data, '$.prNumber') = json_extract(e.data, '$.prNumber')))
        ) ORDER BY rowid`,
    )
    .iterate()) {
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0)
      throw new Error("invalid-pr-number");
    sideEffects.push({
      ...onGoal(goalId, "pr-action-without-result"),
      prNumber,
    });
  }

  const legacyOnV2 = proposals.filter(
    ({ goalId, kind }) =>
      goalId !== null && isV2(goalId) && kind === "integration",
  );
  const mixedGoals = tables.has("goal_workflows")
    ? v2GoalsWithLegacyRecords(db).rows
    : [];
  for (const { id } of mixedGoals)
    issues.push({
      ...onGoal(id, "legacy-records-on-v2"),
      message: legacyRecordsOnV2Message,
    });

  for (const { taskId, proposalId, code } of db
    .query<{
      taskId: string;
      proposalId: string;
      code: string;
    }>(
      `
    SELECT t.id AS taskId, p.id AS proposalId,
      CASE WHEN json_extract(e.data, '$.code') = 'integration-uncertain'
        THEN 'integration-uncertain' ELSE 'integration-in-progress' END AS code
    FROM tasks t JOIN events e ON e.rowid = (
      SELECT rowid FROM events
      WHERE subject_kind = 'task' AND subject_id = t.id AND kind = 'task.status'
      ORDER BY rowid DESC LIMIT 1
    )
    JOIN proposals p ON p.id = json_extract(e.data, '$.proposalId') AND p.kind = 'integration'
    WHERE t.status = 'running' ORDER BY t.rowid`,
    )
    .iterate()) {
    sideEffects.push({
      ...onGoal(taskById.get(taskId)!.goalId, code),
      task: taskRef(taskId),
      proposalId: recordId(proposalId),
    });
  }
  if (tables.has("host_check_runs")) {
    for (const { taskId, proposalId, status } of db
      .query<{
        taskId: string;
        proposalId: string;
        status: string;
      }>(
        `
      SELECT task_id AS taskId, proposal_id AS proposalId, status FROM host_check_runs
      WHERE status IN ('running', 'interrupted', 'tampered', 'host-fault') ORDER BY rowid`,
      )
      .iterate()) {
      sideEffects.push({
        ...onGoal(taskById.get(taskId)!.goalId, `host-check-${status}`),
        task: taskRef(taskId),
        proposalId: recordId(proposalId),
      });
    }
  }
  for (const row of db
    .query<{ goalId: string; taskId: string | null }>(
      `
    SELECT coalesce(t.goal_id, x.goal_id) AS goalId, x.task_id AS taskId
    FROM executions x LEFT JOIN tasks t ON t.id = x.task_id
    WHERE x.status = 'running' AND coalesce(t.goal_id, x.goal_id) IS NOT NULL
    ORDER BY x.rowid`,
    )
    .iterate()) {
    if (!isV2(row.goalId))
      sideEffects.push({
        ...onGoal(row.goalId, "execution-running"),
        ...(row.taskId && { task: taskRef(row.taskId) }),
      });
  }
  for (const { goalId, kind } of db
    .query<{ goalId: string; kind: string }>(
      `
    SELECT g.id AS goalId, e.kind FROM goals g JOIN events e ON e.subject_id = g.id
    WHERE e.subject_kind = 'goal'
      AND e.kind IN ('goal.export-authorized', 'goal.base-update-authorized', 'goal.discard-authorized')
      AND json_extract(e.data, '$.workflow') IS NOT 'v2'
      AND e.rowid = (
        SELECT max(a.rowid) FROM events a WHERE a.subject_id = g.id
          AND a.subject_kind = 'goal' AND a.kind = e.kind
      )
      AND NOT EXISTS (
        SELECT 1 FROM events result WHERE result.subject_id = g.id
          AND result.subject_kind = 'goal' AND result.rowid > e.rowid
          AND (
            (e.kind = 'goal.export-authorized' AND result.kind = 'goal.exported')
            OR (e.kind = 'goal.base-update-authorized' AND result.kind = 'goal.base-updated')
            OR (e.kind = 'goal.discard-authorized' AND (result.kind = 'goal.discard-refused'
              OR (result.kind = 'goal.status' AND json_extract(result.data, '$.status') = 'cancelled')))
          )
      ) ORDER BY e.rowid`,
    )
    .iterate()) {
    if (!isV2(goalId))
      sideEffects.push(onGoal(goalId, `${kind}-without-result`));
  }
  for (const { goalId, dependencyId } of db
    .query<{ goalId: string; dependencyId: string }>(
      `
    SELECT g.id AS goalId, d.id AS dependencyId FROM goals g
    JOIN json_each(g.content_json, '$.dependsOn') requested
    JOIN goals d ON d.id = requested.value
    WHERE g.status = 'active' AND d.status <> 'done'
      ${
        tables.has("goal_dependency_releases")
          ? `AND NOT EXISTS (
        SELECT 1 FROM goal_dependency_releases r
        WHERE r.goal_id = g.id AND r.dependency_goal_id = d.id
      )`
          : ""
      }
    ORDER BY g.rowid, requested.key`,
    )
    .iterate()) {
    if (isV2(goalId) && !isV2(dependencyId))
      issues.push({
        ...onGoal(goalId, "legacy-dependency-unfulfilled"),
        dependency: reference(goal(dependencyId)),
      });
  }
  const stagedTasks = new Set<string>();
  if (tables.has("task_stages")) {
    for (const { goalId, taskId, holdReason } of db
      .query<{
        goalId: string;
        taskId: string;
        holdReason: string | null;
      }>(
        `
      SELECT goal_id AS goalId, task_id AS taskId, hold_reason AS holdReason
      FROM task_stages ORDER BY rowid`,
      )
      .iterate()) {
      stagedTasks.add(taskId);
      if (!isV2(goalId))
        issues.push({
          ...onGoal(goalId, "legacy-goal-has-v2-stage"),
          task: taskRef(taskId),
        });
      else if (holdReason === "workflow-v1-configured")
        issues.push({
          ...onGoal(goalId, "workflow-v1-configured"),
          task: taskRef(taskId),
        });
    }
  }
  for (const { id, goalId } of tasks)
    if (isV2(goalId) && !stagedTasks.has(id))
      issues.push({
        ...onGoal(goalId, "v2-task-stage-missing"),
        task: taskRef(id),
      });

  const displayProposal = ({ id, goalId, kind, status }: ProposalRow) => ({
    id: recordId(id),
    goal: reference(goal(goalId!)),
    kind,
    status,
  });
  const displayPr = ({
    goalId: _goalId,
    ...pr
  }: (typeof goalPullRequests)[number]) => pr;
  const history = {
    goals: goals
      .filter(({ id }) => !isV2(id))
      .map(({ workflow, status, ...row }) => ({
        ref: reference(row),
        status,
        stamp: workflow === null ? ("missing" as const) : ("v1" as const),
      })),
    tasks: tasks
      .filter(({ goalId }) => !isV2(goalId))
      .map(({ goalId, status, ...row }) => ({
        goal: reference(goal(goalId)),
        ref: reference(row),
        status,
      })),
    proposals: proposals
      .filter(({ goalId }) => goalId !== null && !isV2(goalId))
      .map(displayProposal),
    goalPullRequests: goalPullRequests
      .filter(({ goalId }) => !isV2(goalId))
      .map(displayPr),
  };
  const v2LegacyRecords = {
    integrationProposals: legacyOnV2.map(displayProposal),
    goalPullRequests: goalPullRequests
      .filter(({ goalId }) => isV2(goalId))
      .map(displayPr),
    goalPublishRecords: mixedGoals
      .filter(({ goalPublish }) => goalPublish)
      .map(reference),
    goalAutoMergeSettings: mixedGoals
      .filter(({ autoMerge }) => autoMerge)
      .map(reference),
  };
  return {
    counts: {
      goals: history.goals.length,
      tasks: history.tasks.length,
      unfinishedTasks: history.tasks.filter(
        ({ status }) => status !== "succeeded" && status !== "cancelled",
      ).length,
      proposals: history.proposals.length,
      pendingProposals: history.proposals.filter(
        ({ status }) => status === "pending",
      ).length,
      goalPullRequests: history.goalPullRequests.length,
      sideEffects: sideEffects.length,
      v2Goals: goals.length - history.goals.length,
      v2Tasks: tasks.length - history.tasks.length,
      unassignedPendingGoals: proposals.filter(
        ({ goalId, kind, status }) =>
          goalId === null && kind === "goal" && status === "pending",
      ).length,
    },
    legacyRecordsOnV2: {
      goals: mixedGoals.length,
      integrationProposals: v2LegacyRecords.integrationProposals.length,
      goalPublishRecords: v2LegacyRecords.goalPublishRecords.length,
      goalPullRequests: v2LegacyRecords.goalPullRequests.length,
      goalAutoMergeSettings: v2LegacyRecords.goalAutoMergeSettings.length,
    },
    history,
    v2LegacyRecords,
    sideEffects,
    issues,
  };
}
