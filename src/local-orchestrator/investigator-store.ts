import type { CheckWhere } from "./checks.ts";
import { normalizeStopCode } from "../generated/domain/Workflow.ts";
import { contentDigest } from "./model.ts";
import {
  assessRecoveryBudget,
  classifyStop,
  EMPTY_RECOVERY_SNAPSHOT,
  isRecoverableHold,
  recoveryAttemptKinds,
  safeTime,
  type RecoveryCause,
  type TaskRecoveryBudget,
  type TaskRecoverySnapshot,
} from "./stop-reasons.ts";
import {
  investigatorAnswerSchema,
  validInvestigatorCause,
  type Diagnosis,
  type DiagnosisDecision,
  type InvestigatorStopFacts,
} from "./investigator.ts";
import { matchesAnswer } from "./policy-answer-schema.ts";
import type { RepairCause } from "./repair-store.ts";
import type { Connection } from "./store.ts";
import { storedV2RecoverySnapshot, type V2Task } from "./workflow-store.ts";
import { isReviewerDiagnosticNote } from "../reviewed-integration.ts";
import { reviewConcernText } from "./reviewer-answer.ts";
import type { ScopeRequestEvidence } from "./scope-request.ts";

export function scopeRequestForExecution(
  db: Connection,
  taskId: string,
  executionId: string,
) {
  const row = db
    .query<{ data: string }>(
      `SELECT data FROM events WHERE subject_kind = 'task' AND subject_id = ?
      AND kind = 'task.scope-requested' AND execution_id = ?
      ORDER BY rowid DESC LIMIT 1`,
    )
    .get(taskId, executionId);
  return row ? (JSON.parse(row.data) as ScopeRequestEvidence) : undefined;
}

export function scopeRoute(db: Connection, state: V2Task) {
  const row = db
    .query<{ data: string }>(
      `SELECT data FROM events WHERE subject_kind = 'task' AND subject_id = ?
      AND kind = 'task.scope-routed' AND json_extract(data, '$.revision') = ?
      ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId, state.revision);
  return row
    ? (JSON.parse(row.data) as {
        executionId: string;
        action: "reply" | "replan" | "human";
      })
    : undefined;
}

export function repeatsReplacedScopeRequest(
  db: Connection,
  taskId: string,
  paths: readonly string[],
) {
  // Bind the request to the exact Planner turn that superseded the Task.
  return !!db
    .query(
      `SELECT 1 FROM task_supersessions s
       JOIN events w ON w.subject_id = s.task_id AND w.subject_kind = 'task'
         AND w.kind = 'task.diagnosis-withdraw-authorized'
         AND json_extract(w.data, '$.replacementTaskId') = s.replacement_task_id
       JOIN events a ON a.subject_id = s.task_id AND a.subject_kind = 'task'
         AND a.kind = 'task.diagnosis-replan-authorized'
         AND json_extract(a.data, '$.executionId') = json_extract(w.data, '$.executionId')
       JOIN events r ON r.subject_id = s.task_id AND r.subject_kind = 'task' AND r.kind = 'task.scope-routed'
         AND json_extract(r.data, '$.action') = 'replan'
         AND json_extract(r.data, '$.revision') = json_extract(a.data, '$.revision')
       JOIN events e ON e.subject_id = s.task_id AND e.subject_kind = 'task' AND e.kind = 'task.scope-requested'
         AND e.execution_id = json_extract(r.data, '$.executionId')
       JOIN json_each(e.data, '$.paths') AS previous
       JOIN json_each(?2) AS requested ON requested.value = previous.value
       WHERE s.replacement_task_id = ?1 LIMIT 1`,
    )
    .get(taskId, JSON.stringify(paths));
}

export function replanHold(code: string | null) {
  return code === "investigator-replan" || code === "scope-replan";
}

export type InvestigatorRun = {
  at: string;
  revision: number;
  executionId: string;
  cause: RecoveryCause;
  attachment: boolean;
  repair?: RepairCause;
};

type RecordedDiagnosis = Omit<
  InvestigatorRun,
  "at" | "attachment" | "executionId"
> & {
  executionId: string | null;
  diagnosis?: Diagnosis;
  decision: { action: DiagnosisDecision["action"]; reason: string };
};

function recordedDiagnoses(db: Connection, taskId: string) {
  return db
    .query<{ data: string; diagnosis: string | null }>(
      `SELECT e.data, d.data AS diagnosis FROM events e
      LEFT JOIN v2_diagnoses d ON d.task_id = e.subject_id
         AND d.execution_id = json_extract(e.data, '$.executionId')
      WHERE e.subject_kind = 'task' AND e.subject_id = ?
      AND e.kind = 'task.investigator-finished' ORDER BY e.rowid DESC`,
    )
    .all(taskId)
    .map(({ data, diagnosis }) => ({
      ...(JSON.parse(data) as RecordedDiagnosis),
      ...(diagnosis && { diagnosis: JSON.parse(diagnosis) as Diagnosis }),
    }));
}

export function v2Diagnosis(db: Connection, taskId: string) {
  return recordedDiagnoses(db, taskId)[0];
}

export function v2DiagnosisForReplan(db: Connection, taskId: string) {
  // 原因がない旧記録も閲覧時の証拠になるが、自動再計画の根拠には使わない。
  const record = v2Diagnosis(db, taskId);
  return record && validRecordedDiagnosis(record) ? record : undefined;
}

function validRecordedDiagnosis(record: RecordedDiagnosis) {
  return (
    safeTime(record.revision) !== undefined &&
    record.revision >= 0 &&
    (record.executionId === null ||
      (typeof record.executionId === "string" && record.executionId !== "")) &&
    validInvestigatorCause(record.cause) &&
    typeof record.decision?.reason === "string" &&
    typeof record.decision?.action === "string" &&
    (record.diagnosis === undefined ||
      matchesAnswer(investigatorAnswerSchema, record.diagnosis))
  );
}

export function currentV2Diagnosis(db: Connection, state: V2Task) {
  if (!state.holdReason) return undefined;
  // Use journal order because a diagnosis and a transition may share a timestamp.
  const latest = db
    .query<{ kind: string }>(
      `SELECT kind FROM events
       WHERE subject_kind = 'task' AND subject_id = ?
         AND (kind = 'task.investigator-finished' OR
           (kind = 'task.stage-changed' AND json_extract(data, '$.hold') IS NULL))
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId);
  if (latest?.kind === "task.investigator-finished")
    return v2Diagnosis(db, state.taskId);
}

export function v2InvestigatorRun(
  db: Connection,
  state: V2Task,
): InvestigatorRun | undefined {
  const row = db
    .query<{ at: string; data: string }>(
      `SELECT at, data FROM events
      WHERE subject_kind = 'task' AND subject_id = ?1
      AND kind = 'task.investigator-started'
      AND json_extract(data, '$.revision') = ?2
      AND NOT EXISTS (SELECT 1 FROM events AS finished
        WHERE finished.subject_kind = 'task' AND finished.subject_id = ?1
        AND finished.kind = 'task.investigator-finished'
        AND json_extract(finished.data, '$.revision') = ?2)
      ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId, state.revision);
  if (row)
    return {
      ...(JSON.parse(row.data) as Omit<InvestigatorRun, "at">),
      at: row.at,
    };
}

export function consecutiveDiagnosisReplans(db: Connection, goalId: string) {
  return db
    .query<{ count: number }>(
      `SELECT count(*) AS count FROM events e JOIN task_stages s ON s.task_id = e.subject_id
       WHERE s.goal_id = ?1 AND e.subject_kind = 'task'
         AND e.kind = 'task.diagnosis-withdraw-authorized'
         AND e.rowid > coalesce((
           SELECT max(m.rowid) FROM events m JOIN task_stages t ON t.task_id = m.subject_id
           WHERE t.goal_id = ?1 AND m.subject_kind = 'task'
             AND m.kind = 'task.stage-changed' AND json_extract(m.data, '$.to') = 'done'
         ), 0)`,
    )
    .get(goalId)!.count;
}

export function diagnosisOrigin(db: Connection, state: V2Task) {
  const row = db
    .query<{ diagnosisClass: unknown; history: string }>(
      `SELECT
        json_extract(w.data, '$.diagnosisClass') AS diagnosisClass,
        e.data AS history
      FROM task_supersessions s JOIN events w ON w.subject_id = s.task_id
      JOIN events e ON e.subject_id = s.task_id
      WHERE s.replacement_task_id = ? AND w.subject_kind = 'task'
        AND w.kind = 'task.diagnosis-withdraw-authorized'
        AND json_extract(w.data, '$.replacementTaskId') = s.replacement_task_id
        AND e.subject_kind = 'task' AND e.kind = 'task.investigator-finished'
        AND json_extract(e.data, '$.decision.action') = 'replan'
        AND e.rowid < w.rowid ORDER BY e.rowid DESC LIMIT 1`,
    )
    .get(state.taskId);
  if (!row) return undefined;
  const { cause } = JSON.parse(row.history) as { cause?: unknown };
  if (
    !matchesAnswer(
      investigatorAnswerSchema.properties.class,
      row.diagnosisClass,
    ) ||
    !validInvestigatorCause(cause)
  )
    return null;
  return { class: row.diagnosisClass, cause };
}

export function plannerCreatedTask(db: Connection, taskId: string) {
  return !!db
    .query(
      `SELECT 1 FROM tasks t JOIN proposals p ON p.id = t.proposal_id
      WHERE t.id = ? AND p.source_json = '{"kind":"host"}'
        AND (
          EXISTS (SELECT 1 FROM task_pacing_proposals pacing WHERE pacing.proposal_id = t.proposal_id)
          OR EXISTS (SELECT 1 FROM events e
            WHERE e.subject_kind = 'goal' AND e.subject_id = t.goal_id AND e.kind = 'goal.planner-settled'
              AND json_extract(e.data, '$.proposalId') = t.proposal_id)
        )
        AND NOT EXISTS (SELECT 1 FROM approvals a
          WHERE a.proposal_id = t.proposal_id AND a.answerer_kind = 'human')`,
    )
    .get(taskId);
}

export function investigatorOriginalHold(
  db: Connection,
  state: V2Task,
  diagnosis?: RecordedDiagnosis,
) {
  return investigatorOriginalHoldDetails(db, state, () => diagnosis)?.code;
}

export function investigatorOriginalHoldDetails(
  db: Connection,
  state: V2Task,
  readDiagnosis = () => currentV2Diagnosis(db, state),
): { code: string; at?: string } | undefined {
  if (!state.holdReason) return undefined;
  const holdAt = db.query<{
    at: string;
    hold: string | null;
    original: string | null;
    reason: string;
  }>(
    `SELECT at, json_extract(data, '$.hold') AS hold,
       json_extract(data, '$.investigatorOriginalHold') AS original,
       json_extract(data, '$.reason') AS reason
     FROM events WHERE subject_kind = 'task' AND subject_id = ?
       AND kind = 'task.stage-changed' AND json_extract(data, '$.revision') = ?
     ORDER BY rowid DESC LIMIT 1`,
  );
  function original(code: string, revision: number) {
    // A replan can carry the same original code through another transition.
    for (let rev = revision; rev >= 0; rev--) {
      const prior = holdAt.get(state.taskId, rev);
      if (prior?.hold === code) return { code, at: prior.at };
      if (prior?.original !== code) break;
    }
    return { code };
  }

  const current = holdAt.get(state.taskId, state.revision);
  if (current?.original) return original(current.original, state.revision - 1);
  // Older records did not store the original hold on the transition.
  const diagnosis = readDiagnosis();
  if (
    !diagnosis ||
    diagnosis.revision !== state.revision - 1 ||
    current?.reason !== diagnosis.decision.reason
  )
    return undefined;
  const prior = holdAt.get(state.taskId, diagnosis.revision);
  if (prior?.hold === "investigator-replan") {
    if (prior.original) return original(prior.original, diagnosis.revision - 1);
    const beforeReplan = holdAt.get(state.taskId, diagnosis.revision - 1);
    if (beforeReplan?.hold)
      return { code: beforeReplan.hold, at: beforeReplan.at };
  } else if (prior?.hold && prior.hold !== state.holdReason) {
    return { code: prior.hold, at: prior.at };
  }
}

export function v2ReviewConcernEvidence(db: Connection, state: V2Task) {
  const row = db
    .query<{ notes: string | null; rawAnswer: string | null }>(
      `SELECT json_extract(result_json, '$.notes') AS notes,
            json_extract(result_json, '$.rawAnswer') AS rawAnswer
     FROM (SELECT result_json FROM executions WHERE task_id = ?1
           AND actor = 'Reviewer' AND mode = 'review' ORDER BY rowid DESC LIMIT 1)
     WHERE json_extract(result_json, '$.code') = 'review-concern'
       AND json_extract(result_json, '$.pin.base') = ?2
       AND json_extract(result_json, '$.pin.candidate') = ?3
       AND json_extract(result_json, '$.pin.digest') IS ?4`,
    )
    .get(
      state.taskId,
      state.baseMainCommit,
      state.candidateCommit,
      state.candidateDigest,
    );
  const notes = typeof row?.notes === "string" ? row.notes : undefined;
  const rawAnswer =
    typeof row?.rawAnswer === "string" ? row.rawAnswer : undefined;
  const reviewNotes =
    notes?.trim() && !isReviewerDiagnosticNote(notes) ? notes : undefined;
  const findings = reviewNotes ?? (rawAnswer && reviewConcernText(rawAnswer));
  return { notes, rawAnswer, findings: findings || undefined, reviewNotes };
}

export function v2PriorReviewConcern(db: Connection, state: V2Task) {
  // Reviewer attempts have separate journals. Other stage transitions can
  // advance the revision while preserving the same review result.
  return !!db
    .query(
      `SELECT 1 FROM events WHERE subject_kind = 'task' AND subject_id = ?1
       AND kind = 'task.stage-changed' AND json_extract(data, '$.hold') = 'review-concern'
       AND json_extract(data, '$.attempt') < ?2
       AND json_extract(data, '$.base') = ?3
       AND json_extract(data, '$.candidate') = ?4
       AND json_extract(data, '$.candidateDigest') IS ?5 LIMIT 1`,
    )
    .get(
      state.taskId,
      state.journalAttempt,
      state.baseMainCommit,
      state.candidateCommit,
      state.candidateDigest,
    );
}

function validRecordedStop(
  stop: unknown,
  hold: string | null,
  now: number,
): stop is InvestigatorStopFacts {
  if (!stop || typeof stop !== "object") return false;
  const { code, kind, diagnosable } = stop as Record<string, unknown>;
  if (typeof code !== "string") return false;
  // 回復待ちの期限と証拠は専用のガードで扱う。
  if (kind === "recoverable")
    return (
      isRecoverableHold(code) &&
      classifyStop({ code: hold }, now).code === normalizeStopCode(code)
    );
  if (kind === "scope-recovery") {
    if (code !== hold) return false;
    if (code === "needs-scope") return true;
  }
  // conductor-error などでは、保留コードと停止理由のコードが異なる。
  const observed = classifyStop({ code }, now);
  return (
    kind === observed.kind &&
    observed.code === normalizeStopCode(code) &&
    (kind !== "human-only" ||
      (observed.kind === "human-only" &&
        (diagnosable === undefined || typeof diagnosable === "boolean") &&
        (diagnosable === true) === (observed.diagnosable === true)))
  );
}

export function investigatorRecoverySnapshot(
  db: Connection,
  taskId: string,
): TaskRecoverySnapshot | null {
  const stored = storedV2RecoverySnapshot(db, taskId);
  if (stored === undefined) return EMPTY_RECOVERY_SNAPSHOT;
  if (!stored || typeof stored !== "object") return null;
  const snapshot = stored as Record<string, unknown>;
  // 壁時計を保存していた旧記録は、従来どおり能動回復時間を 0 として読む。
  const elapsedMs =
    snapshot.elapsedMs === undefined ? 0 : safeTime(snapshot.elapsedMs);
  const attempts = snapshot.attempts;
  if (
    elapsedMs === undefined ||
    elapsedMs < 0 ||
    !Array.isArray(attempts) ||
    !attempts.every((attempt: unknown) => {
      if (!attempt || typeof attempt !== "object") return false;
      const { kind, cause } = attempt as Record<string, unknown>;
      return (
        recoveryAttemptKinds.some((known) => known === kind) &&
        validInvestigatorCause(cause)
      );
    })
  )
    return null;
  return { attempts, elapsedMs };
}

export function investigatorAttachmentExhausted(
  db: Connection,
  taskId: string,
  budget: TaskRecoveryBudget,
) {
  const stored = storedV2RecoverySnapshot(db, taskId);
  if (!stored || typeof stored !== "object") return false;
  const { attempts, elapsedMs } = stored as Record<string, unknown>;
  if (!Array.isArray(attempts)) return false;
  // 添付の要否だけは、内訳が壊れていても保存された試行の件数で判定する。
  return !!assessRecoveryBudget(budget, {
    attempts,
    elapsedMs: Math.max(0, safeTime(elapsedMs) ?? 0),
  }).exhaustion;
}

export function heldDiagnosisContext(
  db: Connection,
  state: V2Task,
  now: number,
) {
  const row = db
    .query<{ data: string }>(
      `SELECT data FROM events WHERE subject_kind = 'task' AND subject_id = ?
      AND kind = 'task.stage-changed' AND json_extract(data, '$.revision') = ?
      ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId, state.revision);
  const savedStop = row
    ? (JSON.parse(row.data) as { stop?: unknown }).stop
    : undefined;
  const malformedStop =
    savedStop !== undefined &&
    !validRecordedStop(savedStop, state.holdReason, now);
  // 壊れた stop は振り分け対象かどうかの判断にも使わない。
  const stop =
    (malformedStop ? undefined : savedStop) ??
    classifyStop({ code: state.holdReason }, now);
  const checks = db
    .query<{
      id: string;
      name: string;
      location: CheckWhere;
      status: string;
      result: string | null;
    }>(
      `SELECT id, check_name AS name, location, status, result_json AS result FROM check_runs
      WHERE task_id = ? AND commit_oid IS ?
      ORDER BY rowid DESC LIMIT 12`,
    )
    .all(state.taskId, state.candidateCommit);
  const failed =
    state.stage === "check"
      ? checks.find(({ status }) =>
          ["failed", "timed-out", "error", "interrupted"].includes(status),
        )
      : undefined;
  const actorEvidence = db
    .query<{ evidence: string | null }>(
      `SELECT json_extract(x.result_json, '$.failure') AS evidence
       FROM executions x WHERE x.task_id = ? AND mode = ?
       AND x.status IN ('failed', 'timed-out') ORDER BY x.rowid DESC LIMIT 1`,
    )
    .get(
      state.taskId,
      state.stage === "implement"
        ? "task"
        : state.stage === "ai-review"
          ? "review"
          : "verification",
    );

  const cause: RecoveryCause = {
    stage: state.stage,
    target: failed?.name ?? state.holdReason ?? stop.code,
    evidence: contentDigest([
      stop.code,
      state.baseMainCommit,
      state.candidateDigest,
      failed?.result ?? actorEvidence?.evidence ?? null,
    ]),
  };
  const prior = recordedDiagnoses(db, state.taskId);
  const malformedRoutingRecord =
    malformedStop ||
    !validInvestigatorCause(cause) ||
    prior.some((record) => !validRecordedDiagnosis(record));
  return { stop, cause, checks, prior, malformedRoutingRecord };
}

export function replanAttemptCount(db: Connection, state: V2Task) {
  return db
    .query<{ count: number }>(
      `SELECT count(*) AS count FROM events WHERE subject_id = ? AND subject_kind = 'task'
       AND kind = 'task.diagnosis-replan-authorized'
       AND json_extract(data, '$.revision') = ?`,
    )
    .get(state.taskId, state.revision)!.count;
}

export function replanRetry(db: Connection, state: V2Task) {
  return db
    .query<{ id: string; at: number }>(
      `SELECT id, json_extract(data, '$.retryAtMs') AS at FROM events
       WHERE subject_id = ? AND subject_kind = 'task'
         AND kind = 'task.diagnosis-replan-retry-scheduled'
         AND json_extract(data, '$.revision') = ?
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId, state.revision);
}

export function replanAuthorized(
  db: Connection,
  taskId: string,
  revision: number,
  executionId: string,
) {
  return !!db
    .query(
      `SELECT 1 FROM task_stages s JOIN events e ON e.subject_id = s.task_id
      JOIN tasks t ON t.id = s.task_id JOIN goals g ON g.id = s.goal_id
      WHERE t.status = 'registered' AND g.status = 'active' AND s.task_id = ? AND s.revision = ?
        AND s.hold_reason IN ('investigator-replan', 'scope-replan')
        AND e.kind = 'task.diagnosis-replan-authorized' AND e.subject_kind = 'task'
        AND json_extract(e.data, '$.revision') = s.revision
        AND json_extract(e.data, '$.executionId') = ?
        AND e.rowid = (
          SELECT max(a.rowid) FROM events a
          WHERE a.subject_kind = 'task' AND a.subject_id = s.task_id
            AND a.kind = 'task.diagnosis-replan-authorized'
            AND json_extract(a.data, '$.revision') = s.revision
        )`,
    )
    .get(taskId, revision, executionId);
}
