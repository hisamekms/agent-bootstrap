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

const stallMinutes: Partial<Record<V2Task["stage"], number>> = {
  plan: 30,
  implement: 90,
  check: 60,
  "ai-review": 45,
};

export function taskStageStalled(db: Connection, state: V2Task, now: number) {
  const minutes = stallMinutes[state.stage];
  if (minutes === undefined || state.holdReason) return false;
  const evidence = db
    .query<{ started: string | null; progress: string | null }>(
      `SELECT min(CASE WHEN kind = 'task.stage-started'
        AND json_extract(data, '$.revision') = ?2 THEN at END) AS started,
        max(CASE WHEN kind IN ('task.checkpoint-saved', 'check.run-finished') THEN at END) AS progress
     FROM events WHERE subject_kind = 'task' AND subject_id = ?1`,
    )
    .get(state.taskId, state.revision)!;
  const started = Date.parse(evidence.started ?? "");
  const progress = Math.max(
    started,
    Date.parse(evidence.progress ?? evidence.started ?? ""),
  );
  return (
    now - progress >= minutes * 60_000 &&
    !db
      .query(
        "SELECT 1 FROM check_runs WHERE task_id = ? AND status = 'running'",
      )
      .get(state.taskId)
  );
}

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

const repairHoldsSql = [
  ...knownRepairCauses.keys(),
  ...repairClasses,
  "repair-failed",
]
  .map((hold) => `'${hold}'`)
  .join(", ");

export const repairOwnsHold = (s: string) => `(
  ${s}.stage IN (${[...repairableStages].map((stage) => `'${stage}'`).join(", ")})
  AND ${s}.hold_reason IN (${repairHoldsSql})
  AND NOT EXISTS (SELECT 1 FROM events e WHERE e.subject_kind = 'task'
    AND e.subject_id = ${s}.task_id AND e.kind = 'task.stage-changed'
    AND json_extract(e.data, '$.revision') = ${s}.revision
    AND json_extract(e.data, '$.stop.kind') = 'boundary-violation')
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
export function readRepairs(db: Connection) {
  const latest = `FROM events e JOIN tasks t ON t.id = e.subject_id
    JOIN task_stages s ON s.task_id = t.id JOIN goals g ON g.id = s.goal_id
    WHERE e.subject_kind = 'task' AND e.kind = 'task.repair-state'
      AND e.rowid = (SELECT max(r.rowid) FROM events r
        WHERE r.subject_kind = 'task' AND r.subject_id = t.id
          AND r.kind = 'task.repair-state')`;
  const repairCount = db
    .query<{ count: number }>(`SELECT count(*) AS count ${latest}`)
    .get()!.count;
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
