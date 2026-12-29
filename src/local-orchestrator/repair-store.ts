import {
  maxTaskRepairs,
  repairActionLimit as modelRepairActionLimit,
  repairableTaskStage,
} from "../generated/domain/Workflow.ts";
import {
  repairClasses,
  repairActions,
  repairActionKinds,
  type RepairAction,
  type RepairClass,
  type RepairDraft,
} from "./investigator.ts";
import type { CredentialScanner } from "./credential-scan.ts";
import { currentV2Diagnosis } from "./investigator-store.ts";
import type { Connection } from "./store.ts";
import { classifyStop, type StopReason } from "./stop-reasons.ts";
import type { V2Task, WorkflowAudit } from "./workflow-store.ts";

// 保存値は repairAction() で検証してから渡す。未宣言値では生成された match が例外を投げる。
export function repairActionLimit(action: RepairAction) {
  return modelRepairActionLimit(repairActionKinds[action]);
}

const repairActionLabels: Record<RepairAction, string> = {
  "retry-stage": "段階のやり直し",
  "resume-task": "Task の再開",
  "restart-task-vm": "Task の VM の再起動",
  "release-slot": "枠の返却",
  "restart-workplace-component": "Workplace の再起動",
};

export function repairAction(value: unknown) {
  return repairActions.find((action) => action === value);
}

export function repairActionUsage(
  db: Connection,
  taskId: string,
  action: RepairAction,
) {
  return db
    .query<{ attempts: number; failures: number }>(
      `SELECT count(*) FILTER (WHERE kind = 'task.repair-action-authorized') AS attempts,
         count(*) FILTER (WHERE kind = 'task.repair-action-finished'
           AND json_extract(data, '$.status') = 'failed') AS failures
       FROM events WHERE subject_kind = 'task'
         AND (?1 IS NULL OR subject_id = ?1)
         AND kind IN ('task.repair-action-authorized', 'task.repair-action-finished')
         AND json_extract(data, '$.action') = ?2
         AND (?1 IS NOT NULL OR rowid > coalesce((
           SELECT max(rowid) FROM events WHERE kind = 'concierge.on-demand-ready'
             AND subject_kind = 'project'
         ), 0))`,
    )
    .get(action === "restart-workplace-component" ? null : taskId, action)!;
}

export function recordRepairActionOutcome(
  audit: WorkflowAudit,
  taskId: string,
  executionId: string,
  action: RepairAction,
  status: "failed" | "fixed" | "superseded",
) {
  audit.append("task.repair-action-finished", "task", taskId, {
    executionId,
    action,
    status,
  });
}
export function isRepairableStage(stage: unknown) {
  return typeof stage === "string" && repairableTaskStage(stage);
}

export type RepairCause = RepairClass | "stalled" | "ab-code";

const repairCauses: readonly RepairCause[] = [
  ...repairClasses,
  "stalled",
  "ab-code",
];

function isRepairCause(value: unknown): value is RepairCause {
  return repairCauses.some((entry) => entry === value);
}

export function repairClass(value: string | null): RepairClass | undefined {
  return repairClasses.find((entry) => entry === value);
}

const knownRepairCauses = new Map<string, RepairCause>([
  ["stalled", "stalled"],
  ["check-command-not-found", "environment"],
  ["env-build-failed", "environment"],
  ["env-fetch-failed", "environment"],
  ["env-missing", "environment"],
  ["actor-unavailable", "infrastructure"],
  ["attempt-open-failed", "infrastructure"],
  ["base-import-failed", "infrastructure"],
  ["host-error", "infrastructure"],
  ["mount-busy", "infrastructure"],
  ["timed-out", "infrastructure"],
  ["verification-infrastructure", "infrastructure"],
]);

export function hostRepairCause(hold: string | null) {
  return hold ? (knownRepairCauses.get(hold) ?? repairClass(hold)) : undefined;
}

const repairStatuses = Object.keys({
  investigating: true,
  repairing: true,
  fixed: true,
  failed: true,
} satisfies Record<RepairState["status"], true>);

function validRepairRecord(data: string) {
  const value = (field: string) => `json_extract(${data}, '$.${field}')`;
  const type = (field: string) => `json_type(${data}, '$.${field}')`;
  const oneOf = (field: string, values: readonly string[]) =>
    `${value(field)} IN (${values.map((entry) => `'${entry}'`).join(", ")})`;
  // Match the JavaScript safe-integer range, including integral JSON reals.
  // Reject duplicate keys so SQLite and JSON.parse read the same fields.
  // Legacy failed records could omit the cause.
  // SQLite can accept the JSON prefix before a raw NUL.
  return `CASE WHEN instr(CAST(${data} AS BLOB), x'00') = 0 AND json_valid(${data}) THEN coalesce((
    json_type(${data}) = 'object'
    AND NOT EXISTS (SELECT 1 FROM json_each(${data}) GROUP BY key HAVING count(*) > 1)
    AND ${type("revision")} IN ('integer', 'real')
    AND ${value("revision")} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
    AND ${value("revision")} = CAST(${value("revision")} AS INTEGER)
    AND ${oneOf("status", repairStatuses)}
    AND (coalesce(${oneOf("cause", repairCauses)}, 0)
      OR (${value("status")} = 'failed' AND ${type("cause")} IS NULL))
    AND (coalesce(${oneOf("action", repairActions)}, 0)
      OR (${value("status")} <> 'repairing' AND ${type("action")} IS NULL))
    AND (${type("reason")} IS 'text'
      OR (${value("status")} <> 'failed' AND ${type("reason")} IS NULL))
    AND (${type("executionId")} IS NULL OR ${type("executionId")} IS 'text')
  ), 0) ELSE 0 END`;
}

const malformedPriorRepair = `EXISTS (
  SELECT 1 FROM events prior WHERE prior.subject_kind = 'task'
    AND prior.subject_id = e.subject_id AND prior.kind = 'task.repair-state'
    AND prior.rowid < e.rowid AND NOT (${validRepairRecord("prior.data")})
)`;

export function repairInProgress(s: string) {
  return `coalesce((
    SELECT CASE WHEN (${validRepairRecord("e.data")}) AND NOT ${malformedPriorRepair} THEN
      json_extract(e.data, '$.revision') = ${s}.revision
      AND (json_extract(e.data, '$.status') = 'investigating'
        OR (json_extract(e.data, '$.status') = 'repairing'
          AND json_extract(e.data, '$.action') = 'restart-workplace-component'))
      END
    FROM events e WHERE e.subject_kind = 'task'
      AND e.subject_id = ${s}.task_id AND e.kind = 'task.repair-state'
    ORDER BY e.rowid DESC LIMIT 1
  ), 0)`;
}

export function repairHoldRejected(s: string) {
  return `EXISTS (
    SELECT 1 FROM events rejected WHERE rejected.subject_kind = 'task'
      AND rejected.subject_id = ${s}.task_id AND rejected.kind = 'task.hold-command-rejected'
      AND json_extract(rejected.data, '$.revision') = ${s}.revision
      AND json_extract(rejected.data, '$.request.route') = 'repair-action-record'
  )`;
}

export const repairOwnsHold = (s: string) =>
  `((${s}.hold_reason = 'repair-failed' OR ${repairInProgress(s)})
    AND NOT ${repairHoldRejected(s)})`;

// These are host-observed codes, never a model's explanation or recommendation.
export function humanRepairPrerequisite(code: string) {
  if (
    [
      "auth-required",
      "authentication-failed",
      "codex-auth",
      "siwc-missing",
      "siwc-rejected",
    ].includes(code)
  )
    return "auth-required";
  if (["usage-limit", "rate-limited"].includes(code)) return "usage-limit";
}

type StoredRepairDraft = RepairDraft & {
  suggestedIntegration: "pr-only" | "auto-merge";
};

type RepairState =
  | { status: "investigating" }
  | { status: "repairing"; action: RepairAction }
  | { status: "fixed" }
  | {
      status: "failed";
      reason: string;
      action?: RepairAction;
      draft?: StoredRepairDraft;
    };

type RepairRecord = {
  revision: number;
  executionId?: string;
} & (
  | (Exclude<RepairState, { status: "failed" }> & { cause: RepairCause })
  | (Extract<RepairState, { status: "failed" }> & { cause?: RepairCause })
);

export interface RepairDraftQuery {
  since?: { id: string } | { at: string };
  limit: number;
}

type RepairDraftEvent = {
  id: string;
  at: string;
  goalId: string;
  taskId: string;
};

type RepairDraftBody = { draft: StoredRepairDraft; reason: string };

export function scanRepairDraftMetadata(
  scan: CredentialScanner,
  { id, at, goalId, taskId }: RepairDraftEvent,
) {
  return scan(id, at, goalId, taskId);
}

export function scanRepairDraftBody(
  scan: CredentialScanner,
  { draft, reason }: RepairDraftBody,
) {
  // Screen the raw fields and their serialized representation.
  return scan(
    draft.title,
    draft.objective,
    ...draft.acceptance,
    draft.trustBoundary,
    draft.suggestedIntegration,
    reason,
    JSON.stringify({ draft, reason }),
  );
}

export function repairDraftForHold(
  db: Connection,
  state: V2Task,
  goalId: string,
) {
  const find = db.query<{ id: string; at: string; data: string }>(
    `SELECT id, at, data FROM events
       WHERE subject_kind = 'task' AND subject_id = ? AND kind = 'task.repair-state'
         AND CASE WHEN json_valid(data) THEN
           (json_extract(data, '$.revision') = ? OR json_extract(data, '$.executionId') = ?)
           AND json_extract(data, '$.status') = 'failed'
           AND json_type(data, '$.draft') IS NOT NULL ELSE 0 END
       ORDER BY rowid DESC LIMIT 1`,
  );
  let row = find.get(state.taskId, state.revision, null);
  if (!row && state.holdReason === "investigator-human") {
    // A repeat-hold carries the original diagnosis's execution, across resume.
    const diagnosis = currentV2Diagnosis(db, state);
    if (
      diagnosis?.decision.reason === "repeat-hold" &&
      diagnosis.revision === state.revision - 1 &&
      diagnosis.executionId
    )
      row = find.get(state.taskId, null, diagnosis.executionId);
  }
  if (!row) return;
  const { data, ...event } = row;
  return repairDraftRow({ ...event, goalId, taskId: state.taskId }, data);
}

function repairDraftRow(event: RepairDraftEvent, data: string) {
  const body = parseRepairDraft(data);
  return body
    ? { ...event, ...body }
    : { ...event, withheld: "invalid-draft" as const };
}

function parseRepairDraft(data: string): RepairDraftBody | undefined {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return;
  const { status, draft, reason } = value as Record<string, unknown>;
  if (
    status !== "failed" ||
    draft === null ||
    typeof draft !== "object" ||
    Array.isArray(draft)
  )
    return;
  const { title, objective, acceptance, trustBoundary, suggestedIntegration } =
    draft as Record<string, unknown>;
  if (
    typeof title !== "string" ||
    typeof objective !== "string" ||
    !Array.isArray(acceptance) ||
    !acceptance.every((entry): entry is string => typeof entry === "string") ||
    (trustBoundary !== "touches" &&
      trustBoundary !== "clear" &&
      trustBoundary !== "uncertain") ||
    (suggestedIntegration !== "auto-merge" &&
      suggestedIntegration !== "pr-only") ||
    typeof reason !== "string"
  )
    return;
  return {
    draft: {
      title,
      objective,
      acceptance,
      trustBoundary,
      suggestedIntegration,
    },
    reason,
  };
}

export function listRepairDrafts(
  db: Connection,
  { since, limit }: RepairDraftQuery,
) {
  const cursor =
    since && "id" in since
      ? db
          .query<{ position: number }>(
            "SELECT rowid AS position FROM events WHERE id = ?",
          )
          .get(since.id)
      : undefined;
  if (cursor === null) return;
  const at = since && "at" in since ? since.at : null;
  // Keep malformed repair events in cursor order without feeding their data
  // to SQLite's JSON extractors.
  return db
    .query<RepairDraftEvent & { data: string }>(
      `SELECT e.id, e.at, t.goal_id AS goalId, e.subject_id AS taskId, e.data
      FROM events e JOIN tasks t ON t.id = e.subject_id
      WHERE e.rowid > ?
        AND (? IS NULL OR e.at > ?)
        AND e.subject_kind = 'task' AND e.kind = 'task.repair-state'
        AND CASE WHEN json_valid(e.data) THEN
          json_extract(e.data, '$.status') = 'failed'
          AND json_type(e.data, '$.draft') IS NOT NULL
        ELSE 1 END
      ORDER BY e.rowid LIMIT ?`,
    )
    .all(cursor?.position ?? 0, at, at, limit)
    .map(({ data, ...event }) => repairDraftRow(event, data));
}

export function recordRepair(
  audit: WorkflowAudit,
  state: V2Task,
  cause: RepairCause,
  change: RepairState,
  executionId?: string,
) {
  audit.append("task.repair-state", "task", state.taskId, {
    revision: state.revision,
    cause,
    ...(executionId && { executionId }),
    ...change,
  });
}

// SQL validates the record before this projection. Pick the fields explicitly
// so additional stored keys cannot become part of a repair or its display.
function parseRepairRecord(data: string): RepairRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const { revision, status, cause, action, reason, executionId } =
    parsed as Record<string, unknown>;
  if (typeof revision !== "number") return null;
  const record = {
    revision,
    ...(typeof executionId === "string" && { executionId }),
  };
  if (status === "failed" && typeof reason === "string") {
    const draft = parseRepairDraft(data)?.draft;
    const knownAction = repairAction(action);
    return {
      ...record,
      status,
      reason,
      ...(isRepairCause(cause) && { cause }),
      ...(knownAction && { action: knownAction }),
      ...(draft && { draft }),
    };
  }
  if (!isRepairCause(cause)) return null;
  if (status === "investigating" || status === "fixed")
    return { ...record, cause, status };
  const knownAction = repairAction(action);
  if (status === "repairing" && knownAction)
    return { ...record, cause, status, action: knownAction };
  return null;
}

const readableRepairRecord = `(${validRepairRecord("e.data")}) AND NOT ${malformedPriorRepair}`;

// null marks an unreadable repair record. undefined means no repair was recorded.
export function latestRepair(
  db: Connection,
  taskId: string,
): RepairRecord | null | undefined {
  const row = db
    .query<{ data: string; readable: number }>(
      `SELECT e.data, ${readableRepairRecord} AS readable FROM events e
      WHERE e.subject_kind = 'task' AND e.subject_id = ?
      AND e.kind = 'task.repair-state' ORDER BY e.rowid DESC LIMIT 1`,
    )
    .get(taskId);
  if (!row) return;
  if (!row.readable) return null;
  return parseRepairRecord(row.data);
}

export function repairAttempts(db: Connection, taskId: string) {
  return db
    .query<{ count: number | null }>(
      `SELECT CASE WHEN min(${validRepairRecord("data")}) = 0 THEN NULL ELSE
        count(*) FILTER (WHERE CASE WHEN json_valid(data) THEN
          json_extract(data, '$.status') = 'investigating' END)
      END AS count FROM events WHERE subject_kind = 'task'
        AND subject_id = ? AND kind = 'task.repair-state'`,
    )
    .get(taskId)!.count;
}

export function hasRepairAttemptsRemaining(db: Connection, taskId: string) {
  const attempts = repairAttempts(db, taskId);
  return attempts !== null && attempts < maxTaskRepairs();
}

// A restart was authorized at the previous revision. Only actual Task
// progress confirms that it worked. Human gates keep their own authority.
export function settleRepairOnTransition(
  db: Connection,
  audit: WorkflowAudit,
  previous: V2Task,
  next: V2Task,
  reason: string,
  stop?: StopReason,
) {
  const repair = latestRepair(db, next.taskId);
  if (
    (repair?.status !== "repairing" && repair?.status !== "investigating") ||
    repair.revision > previous.revision
  )
    return;
  const hold = next.holdReason
    ? (stop ?? classifyStop({ code: next.holdReason }, Date.parse(audit.at)))
    : undefined;
  const staysWithConductor =
    hold?.kind === "recoverable" ||
    (hold?.kind === "human-only" && hold.diagnosable);
  let outcome: Extract<RepairState, { status: "fixed" | "failed" }> | undefined;
  if (
    reason === "operator-resume" ||
    next.stage === "withdrawn" ||
    next.holdReason === "withdraw-pending"
  ) {
    outcome = { status: "failed", reason: "repair-superseded" };
  } else if (
    repair.status === "repairing" &&
    repair.action !== "restart-workplace-component" &&
    hold?.kind === "human-only" &&
    hold.diagnosable
  ) {
    outcome = {
      status: "failed",
      action: repair.action,
      reason: "repair-action-failed",
    };
  } else if (
    repair.status === "repairing" &&
    next.stage !== previous.stage &&
    !next.holdReason
  ) {
    const progressed =
      (previous.stage === "plan" && next.stage === "implement") ||
      (previous.stage === "implement" && next.stage === "check") ||
      (previous.stage === "check" && next.stage === "ai-review") ||
      (previous.stage === "ai-review" &&
        ["human-review", "merge-queue"].includes(next.stage)) ||
      next.stage === "done";
    outcome = progressed
      ? { status: "fixed" }
      : { status: "failed", reason: "repair-superseded" };
  } else if (
    repair.status === "investigating" ||
    (hold && !staysWithConductor)
  ) {
    outcome = { status: "failed", reason: "repair-superseded" };
  }
  if (outcome) {
    if (
      repair.status === "repairing" &&
      repair.action !== "restart-workplace-component" &&
      repair.executionId
    )
      recordRepairActionOutcome(
        audit,
        next.taskId,
        repair.executionId,
        repair.action,
        outcome.status === "fixed"
          ? "fixed"
          : outcome.reason === "repair-action-failed"
            ? "failed"
            : "superseded",
      );
    recordRepair(audit, next, repair.cause, outcome, repair.executionId);
  }
}

// Reporting is derived from the same audited state the scheduler uses.
export function readRepairs(db: Connection, stalledTaskIds: Iterable<string>) {
  const latest = `FROM events e JOIN tasks t ON t.id = e.subject_id
    JOIN task_stages s ON s.task_id = t.id JOIN goals g ON g.id = s.goal_id
    WHERE e.subject_kind = 'task' AND e.kind = 'task.repair-state'
      AND e.rowid = (SELECT max(r.rowid) FROM events r
        WHERE r.subject_kind = 'task' AND r.subject_id = t.id
          AND r.kind = 'task.repair-state')`;
  const repairCount = db
    .query<{ count: number }>(
      `SELECT count(*) AS count FROM (
        SELECT t.id ${latest}
        UNION SELECT value FROM json_each(?)
      )`,
    )
    .get(JSON.stringify([...stalledTaskIds]))!.count;
  const repairs = db
    .query<{
      taskId: string;
      taskRef: string;
      at: string;
      data: string;
      readable: number;
    }>(
      `SELECT t.id AS taskId, t.ref AS taskRef, e.at, e.data,
        ${readableRepairRecord} AS readable ${latest}
     ORDER BY e.rowid DESC LIMIT 100`,
    )
    .all()
    .map(({ data, readable, ...row }) => {
      const repair = readable ? parseRepairRecord(data) : null;
      if (repair === null) return { ...row, status: "withheld" as const };
      const { revision, status, cause, executionId } = repair;
      return {
        ...row,
        revision,
        status,
        ...(cause && { cause }),
        ...(executionId !== undefined && { executionId }),
        ...("action" in repair && repair.action && { action: repair.action }),
        ...(status === "failed" && {
          reason: repair.reason,
          ...(repair.draft && { draftRecorded: true as const }),
        }),
      };
    });
  const currentFailure = `CASE WHEN ${readableRepairRecord} THEN
    json_extract(e.data, '$.revision') = s.revision
    AND json_extract(e.data, '$.status') = 'failed' END`;
  const failures = db
    .query<{ reason: string; count: number }>(
      `SELECT json_extract(e.data, '$.reason') AS reason, count(*) AS count ${latest}
       AND g.status = 'active' AND s.hold_reason = 'repair-failed'
       AND ${currentFailure}
     GROUP BY reason ORDER BY count DESC, reason LIMIT 20`,
    )
    .all();
  const exhausted = db
    .query<{ taskId: string; action: RepairAction }>(
      `SELECT t.id AS taskId, json_extract(e.data, '$.action') AS action ${latest}
       AND g.status = 'active' AND s.hold_reason IS NOT NULL
       AND CASE WHEN ${currentFailure} THEN
         json_extract(e.data, '$.action') IS NOT NULL END`,
    )
    .all();
  const actionFailures = repairActions.flatMap((action) => {
    const taskIds =
      action === "restart-workplace-component"
        ? ["project"]
        : exhausted
            .filter((row) => row.action === action)
            .map(({ taskId }) => taskId);
    const count = taskIds.reduce((total, taskId) => {
      const { failures } = repairActionUsage(db, taskId, action);
      return total + (failures >= repairActionLimit(action) ? failures : 0);
    }, 0);
    return count ? [{ action, count, label: repairActionLabels[action] }] : [];
  });
  const title = "修理役が直せない";
  const first = actionFailures[0];
  const repairBanner =
    failures.length || first
      ? {
          kind: "repair-failed" as const,
          title,
          failures,
          ...(first && {
            actionFailures,
            message: `${title} · ${first.label}に失敗 ×${first.count}`,
          }),
        }
      : null;
  return { repairCount, repairs, repairBanner };
}
