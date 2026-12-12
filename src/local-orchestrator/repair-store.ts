import {
  repairClasses,
  type RepairClass,
  type RepairDraft,
} from "./investigator.ts";
import type { Connection } from "./store.ts";
import { classifyStop, type StopReason } from "./stop-reasons.ts";
import type { V2Task, WorkflowAudit } from "./workflow-store.ts";

export const MAX_TASK_REPAIRS = 4;
export const repairableStages = new Set<V2Task["stage"]>([
  "plan",
  "implement",
  "check",
  "ai-review",
]);

export type RepairCause = RepairClass | "stalled" | "ab-code";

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

export const repairOwnsHold = (s: string) => `(
  ${s}.hold_reason = 'repair-failed'
  OR coalesce((
    SELECT json_extract(e.data, '$.revision') = ${s}.revision
      AND json_extract(e.data, '$.status') = 'investigating'
    FROM events e WHERE e.subject_kind = 'task'
      AND e.subject_id = ${s}.task_id AND e.kind = 'task.repair-state'
    ORDER BY e.rowid DESC LIMIT 1
  ), 0)
)`;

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

type RepairState =
  | { status: "investigating" }
  | { status: "repairing"; action: "retry-stage" }
  | { status: "fixed" }
  | {
      status: "failed";
      reason: string;
      draft?: RepairDraft & { suggestedIntegration: "pr-only" | "auto-merge" };
    };

type RepairRecord = RepairState & {
  revision: number;
  cause: RepairCause;
  executionId?: string;
};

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

function latestRepair(db: Connection, taskId: string) {
  const row = db
    .query<{ data: string }>(
      `SELECT data FROM events WHERE subject_kind = 'task' AND subject_id = ?
      AND kind = 'task.repair-state' ORDER BY rowid DESC LIMIT 1`,
    )
    .get(taskId);
  return row ? (JSON.parse(row.data) as RepairRecord) : undefined;
}

export function repairAttempts(db: Connection, taskId: string) {
  return db
    .query<{ count: number }>(
      `SELECT count(*) AS count FROM events WHERE subject_kind = 'task'
     AND subject_id = ? AND kind = 'task.repair-state'
     AND json_extract(data, '$.status') = 'investigating'`,
    )
    .get(taskId)!.count;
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
    !repair ||
    repair.revision > previous.revision ||
    (repair.status !== "repairing" && repair.status !== "investigating")
  )
    return;
  const hold = next.holdReason
    ? (stop ?? classifyStop({ code: next.holdReason }, Date.parse(audit.at)))
    : undefined;
  const staysWithConductor =
    hold?.kind === "recoverable" ||
    (hold?.kind === "human-only" && hold.diagnosable);
  let outcome: RepairState | undefined;
  if (
    reason === "operator-resume" ||
    next.stage === "withdrawn" ||
    next.holdReason === "withdraw-pending"
  ) {
    outcome = { status: "failed", reason: "repair-superseded" };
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
  if (outcome)
    recordRepair(audit, next, repair.cause, outcome, repair.executionId);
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
    .query<{ taskId: string; taskRef: string; at: string; data: string }>(
      `SELECT t.id AS taskId, t.ref AS taskRef, e.at, e.data ${latest}
     ORDER BY e.rowid DESC LIMIT 100`,
    )
    .all()
    .map(({ data, ...row }) => {
      const repair = JSON.parse(data) as RepairRecord;
      if (repair.status !== "failed") return { ...row, ...repair };
      const { draft, ...failure } = repair;
      return {
        ...row,
        ...failure,
        ...(draft && { draftRecorded: true as const }),
      };
    });
  const failures = db
    .query<{ reason: string; count: number }>(
      `SELECT json_extract(e.data, '$.reason') AS reason, count(*) AS count ${latest}
       AND g.status = 'active' AND s.hold_reason = 'repair-failed'
       AND json_extract(e.data, '$.revision') = s.revision
       AND json_extract(e.data, '$.status') = 'failed'
     GROUP BY reason ORDER BY count DESC, reason LIMIT 20`,
    )
    .all();
  const repairBanner = failures.length
    ? { kind: "repair-failed" as const, title: "修理役が直せない", failures }
    : null;
  return { repairCount, repairs, repairBanner };
}
