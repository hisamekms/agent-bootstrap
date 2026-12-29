import type { CheckWhere } from "./checks.ts";
import { normalizeStopCode } from "../generated/domain/Workflow.ts";
import { contentDigest } from "./model.ts";
import {
  assessRecoveryBudget,
  classifyStop,
  EMPTY_RECOVERY_SNAPSHOT,
  isRecoverableCode,
  parseRecoverySnapshot,
  safeTime,
  type RecoveryCause,
  type StopReason,
  type TaskRecoveryBudget,
  type TaskRecoverySnapshot,
} from "./stop-reasons.ts";
import {
  investigatorAnswerSchema,
  validInvestigatorCause,
  isRepairActionName,
  type DiagnosisDecision,
} from "./investigator.ts";
import { matchesAnswer } from "./policy-answer-schema.ts";
import { isRepairCause, type RepairCause } from "./repair-store.ts";
import type { Connection } from "./store.ts";
import { storedV2RecoverySnapshot, type V2Task } from "./workflow-store.ts";
import { isReviewerDiagnosticNote } from "../reviewed-integration.ts";
import { reviewConcernText } from "./reviewer-answer.ts";
import {
  storedJsonObject,
  storedObject,
  storedStrings,
} from "./stored-json.ts";
import type { ScopeRequestEvidence } from "./scope-request.ts";

export function scopeRequestForExecution(
  db: Connection,
  taskId: string,
  executionId: string,
): ScopeRequestEvidence | undefined {
  const row = db
    .query<{ data: string }>(
      `SELECT data FROM events WHERE subject_kind = 'task' AND subject_id = ?
      AND kind = 'task.scope-requested' AND execution_id = ?
      ORDER BY rowid DESC LIMIT 1`,
    )
    .get(taskId, executionId);
  const saved = row && storedJsonObject(row.data);
  if (!saved) return;
  const { paths, reasonDigest, reasonBytes } = saved;
  if (
    storedStrings(paths) &&
    typeof reasonDigest === "string" &&
    typeof reasonBytes === "number"
  )
    return { ...saved, paths, reasonDigest, reasonBytes };
}

export function scopeRoute(db: Connection, state: V2Task) {
  const row = db
    .query<{ data: string }>(
      `SELECT data FROM events WHERE subject_kind = 'task' AND subject_id = ?
      AND kind = 'task.scope-routed' AND json_extract(data, '$.revision') = ?
      ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId, state.revision);
  const saved = row && storedJsonObject(row.data);
  if (!saved) return;
  const { executionId, action } = saved;
  if (action === "reply" || action === "replan" || action === "human")
    return {
      ...saved,
      executionId: typeof executionId === "string" ? executionId : undefined,
      action,
    };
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

function diagnosisAction(
  value: unknown,
): DiagnosisDecision["action"] | undefined {
  if (
    value === "human" ||
    value === "executor-fix" ||
    value === "replan" ||
    value === "use-resume-policy" ||
    isRepairActionName(value)
  )
    return value;
}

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
    .map(({ data, diagnosis }) => {
      const saved = storedJsonObject(data);
      const decision = storedObject(saved?.decision);
      const action = diagnosisAction(decision?.action);
      const reason =
        typeof decision?.reason === "string" ? decision.reason : undefined;
      const answer: unknown = diagnosis
        ? JSON.parse(diagnosis)
        : saved?.diagnosis;
      const revision = safeTime(saved?.revision);
      const executionId = saved?.executionId;
      const cause = validInvestigatorCause(saved?.cause)
        ? saved.cause
        : undefined;
      const repair = isRepairCause(saved?.repair) ? saved.repair : undefined;
      const parsedDiagnosis = matchesAnswer(investigatorAnswerSchema, answer)
        ? answer
        : undefined;
      const record = {
        revision,
        executionId:
          executionId === null || typeof executionId === "string"
            ? executionId
            : undefined,
        cause,
        repair,
        diagnosis: parsedDiagnosis,
        decision: { ...decision, action, reason },
      };
      return {
        record,
        valid:
          revision !== undefined &&
          revision >= 0 &&
          (executionId === null ||
            (typeof executionId === "string" && executionId !== "")) &&
          cause !== undefined &&
          action !== undefined &&
          reason !== undefined &&
          (answer === undefined || parsedDiagnosis !== undefined),
      };
    });
}

type RecordedDiagnosis = ReturnType<typeof recordedDiagnoses>[number]["record"];

export function v2Diagnosis(db: Connection, taskId: string) {
  const record = recordedDiagnoses(db, taskId)[0]?.record;
  if (!record) return;
  const { action, reason } = record.decision;
  if (action !== undefined && reason !== undefined)
    return { ...record, decision: { ...record.decision, action, reason } };
}

export function v2DiagnosisForReplan(db: Connection, taskId: string) {
  // 原因がない旧記録も閲覧時の証拠になるが、自動再計画の根拠には使わない。
  const latest = recordedDiagnoses(db, taskId)[0];
  if (!latest?.valid) return;
  const { record } = latest;
  const { cause, revision, executionId } = record;
  if (cause && revision !== undefined && executionId !== undefined)
    return { ...record, cause, revision, executionId };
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

function investigatorRunRow(db: Connection, state: V2Task) {
  return db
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
}

/** The display only needs the start time and attachment flag, including on old runs. */
export function v2InvestigatorRunView(db: Connection, state: V2Task) {
  const row = investigatorRunRow(db, state);
  if (!row) return;
  const saved = storedJsonObject(row.data);
  return { at: row.at, attachment: saved?.attachment === true };
}

export function v2InvestigatorRun(
  db: Connection,
  state: V2Task,
): InvestigatorRun | null | undefined {
  const row = investigatorRunRow(db, state);
  if (!row) return;
  const saved = storedJsonObject(row.data);
  if (!saved) return null;
  const { revision, executionId, cause, attachment, repair } = saved;
  if (
    typeof revision !== "number" ||
    typeof executionId !== "string" ||
    executionId === "" ||
    !validInvestigatorCause(cause) ||
    typeof attachment !== "boolean" ||
    (repair !== undefined && !isRepairCause(repair))
  )
    return null;
  return {
    at: row.at,
    revision,
    executionId,
    cause,
    attachment,
    ...(repair !== undefined && { repair }),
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
  const cause = storedJsonObject(row.history)?.cause;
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
  readDiagnosis: () => RecordedDiagnosis | undefined = () =>
    currentV2Diagnosis(db, state),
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
    diagnosis?.revision === undefined ||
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

type RecordedStop =
  | Pick<Extract<StopReason, { kind: "recoverable" }>, "kind" | "code">
  | StopReason;

function parseRecordedStop(
  value: unknown,
  hold: string | null,
  now: number,
): RecordedStop | null {
  const stop = storedObject(value);
  if (!stop) return null;
  const { code, kind, diagnosable } = stop;
  if (typeof code !== "string") return null;
  // 回復待ちの期限と証拠は専用のガードで扱う。
  if (kind === "recoverable")
    return isRecoverableCode(code) &&
      classifyStop({ code: hold }, now).code === normalizeStopCode(code)
      ? { kind, code }
      : null;
  if (kind === "scope-recovery") {
    if (code !== hold) return null;
    if (code === "needs-scope") return { kind, code };
  }
  // conductor-error などでは、保留コードと停止理由のコードが異なる。
  const observed = classifyStop({ code }, now);
  return kind === observed.kind &&
    observed.code === normalizeStopCode(code) &&
    (kind !== "human-only" ||
      (observed.kind === "human-only" &&
        (diagnosable === undefined || typeof diagnosable === "boolean") &&
        (diagnosable === true) === (observed.diagnosable === true)))
    ? observed
    : null;
}

export function investigatorRecoverySnapshot(
  db: Connection,
  taskId: string,
): TaskRecoverySnapshot | null {
  const stored = storedV2RecoverySnapshot(db, taskId);
  if (stored === undefined) return EMPTY_RECOVERY_SNAPSHOT;
  const snapshot = parseRecoverySnapshot(stored);
  return snapshot;
}

export function investigatorAttachmentExhausted(
  db: Connection,
  taskId: string,
  budget: TaskRecoveryBudget,
) {
  const stored = storedV2RecoverySnapshot(db, taskId);
  if (!stored) return false;
  const { attempts, elapsedMs } = stored;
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
  const savedStop = row ? storedJsonObject(row.data)?.stop : undefined;
  const parsedStop = parseRecordedStop(savedStop, state.holdReason, now);
  const malformedStop = savedStop !== undefined && parsedStop === null;
  // 壊れた stop は振り分け対象かどうかの判断にも使わない。
  const stop = parsedStop ?? classifyStop({ code: state.holdReason }, now);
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
  const history = recordedDiagnoses(db, state.taskId);
  const prior = history.map(({ record }) => record);
  const malformedRoutingRecord =
    malformedStop ||
    !validInvestigatorCause(cause) ||
    history.some(({ valid }) => !valid);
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
