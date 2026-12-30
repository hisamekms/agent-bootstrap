import type { TaskPullRequestCheck } from "../publish/pr-content.ts";
import {
  discardIdle,
  runningTerminalTaskChecks,
  v2GoalDiscardOrigin,
  v2GoalDiscardAuthorized,
} from "./goal-discard-store.ts";
import {
  activeGoalStatusSql,
  goalLifecycle,
  goalStatusRejected,
  readGoalStatus,
  restoreGoalLifecycle,
  storedGoalStatus,
  validateStoredGoalStatus,
} from "./goal-status.ts";
import type { ReviewAutoMerge, ReviewTier } from "./review-tier.ts";
import {
  isTaskMergeMethod,
  type BaseEnforcement,
  type PublishDestination,
  type TaskMergeMethod,
} from "../publish/port.ts";
import type { PacingCandidate } from "./pacing.ts";
import type { PacingAnswer, PlannerAnswer } from "./planner-answer.ts";
import {
  carrySourceUnverified,
  knownReviewTierReason,
  REVIEW_TIER_PATH_LIMIT,
  REVIEW_TIER_REASON_LIMIT,
  plainText,
  reviewTierReasonsInvalid,
} from "./review-reasons.ts";
import { appendTerminalTaskNotes } from "./goal-planning-store.ts";
import {
  EXECUTOR_PROGRESS_FRAME_MAX_BYTES,
  type FeedbackBundleInput,
} from "./feedback-bundle.ts";
import {
  approvalText,
  parseCheckApprovalBinding,
  readableCheckDefinitionDiff,
  validCheckApprovalBinding,
  type CheckApprovalBinding,
  type pinnedCheckConfiguration,
} from "./check-approval.ts";
import type { CheckApprovalComparison } from "./check-approval-comparison.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  approvalChecksCurrent,
  automaticMergeAuthorized,
  checkApprovalAnchorMatches,
  checkApprovalStep,
  checkBindMergeApprovalMergeApprovalGateRequires,
  checkBranchName,
  checkCommitId,
  checkDigest64,
  checkHoldCode,
  checkTaskId,
  checkTaskStageRecord,
  collisionRebuildPending,
  countsAheadOf,
  executorQuestionHold,
  goalSlotEligible,
  goalSlotIsReleased,
  goalSlotPosition,
  goalSlotRegistrationPosition,
  goalSlotReleasePosition,
  goalSlotTaskState,
  holdsGoalSlot,
  humanApprovalRecorded,
  humanReviewApprovalRecorded,
  interruptionLimitReached,
  interruptionRetryReason,
  investigatorReleaseSlotReason,
  journalAttemptLimitExceeded,
  journalAttemptLimitHold,
  makeMergeApprovalId,
  maxExecutorCheckpointsPerRound,
  maxJournalAttempt,
  maxStoredJournalAttempt,
  maxTaskCollisions,
  runnableTaskStage,
  stageRetryReason,
  terminalTaskStage,
  validCheckApprovalAnchor,
  validMergeApprovalTuple,
  validStageChangeReason,
  validStageCount,
  validStageText,
  type CollisionRebuildEvidence,
  type GoalSlot,
  type GoalSlotEvent,
  type MergeApprovalId,
  type MergeApprovalTuple,
} from "../generated/domain/Workflow.ts";
import {
  classifyConductorHold,
  decideStoredTaskFlowChange,
  executorPromptChanged,
  executorVmNotStarted,
  interruptedStageReason,
  stages,
  taskFlowFromAnyState,
  type Stage,
} from "./conductor.ts";
import { recordRejectedTaskHold } from "./task-hold-rejection.ts";
import { settleRepairOnTransition } from "./repair-store.ts";
import {
  CHECK_CONFIG_BYTES,
  CHECK_MODES,
  CHECK_WHEN,
  CHECK_WHERE,
  checksConfigJson,
  checksDigest,
  type CheckWhen,
  type CheckWhere,
  type ResolvedChecks,
} from "./checks.ts";
import {
  canonicalJson,
  contentDigest,
  ContractError,
  gitCommit,
  identifier,
  integer,
  oneOf,
  scopePath,
  string,
  verificationStepName,
} from "./model.ts";
import {
  accountRecoveryAttempt,
  EMPTY_RECOVERY_SNAPSHOT,
  parseRecoveryCause,
  sameRecoveryCause,
  safeTime,
  type RecoveryAttempt,
  type StopReason,
  type TaskRecoveryBudget,
} from "./stop-reasons.ts";
import {
  addStoredNumber,
  storedJsonObject,
  storedObject,
  storedStrings,
} from "./stored-json.ts";
import type { Connection } from "./store.ts";
import { terminalStageList, terminalStages } from "./terminal-stages.ts";

export const WORKFLOWS = ["v1", "v2"] as const;
export type Workflow = (typeof WORKFLOWS)[number];
const candidateStages: readonly Stage[] = [
  "human-review",
  "merge-queue",
  "done",
];
export type { Stage } from "./conductor.ts";
const stagesWithoutBase: readonly Stage[] = ["plan", "withdrawn"];
const runnableStageList = sqlList(stages.filter(runnableTaskStage));
const interruptionResetReasons = [
  "operator-resume",
  "environment-resolution-resumed",
] as const;
// モデルにやり直し理由を足すときは、この候補にも足す。
const stageRetryReasonCandidates = [
  interruptedStageReason,
  executorPromptChanged,
  executorVmNotStarted,
  ...interruptionResetReasons,
];
const stageRetryReasonList = sqlList(
  stageRetryReasonCandidates.filter(stageRetryReason),
);
const interruptionRetryReasonList = sqlList(
  stageRetryReasonCandidates.filter(interruptionRetryReason),
);
const footprintKinds = ["predicted", "actual"] as const;
const pacingActions = ["start", "wait", "start-with-caution"] as const;
const pacingRules = [
  "accepted",
  "no-planner",
  "fallback-invalid",
  "fallback-failed",
  "wait-target-idle",
  "wait-timeout",
] as const;
const overlaps = ["high", "mid", "low"] as const;
const finishedStatuses = [
  "passed",
  "failed",
  "timed-out",
  "error",
  "interrupted",
  "skipped",
] as const;
const maxPaths = 1024;
const maxPathListBytes = 256 * 1024;
const maxResultBytes = 4096;
const maxInteger = Number.MAX_SAFE_INTEGER;
const digestPattern = /^[0-9a-f]{64}$/;

function sqlList(values: readonly string[]) {
  return values.map((value) => `'${value}'`).join(", ");
}

function hexCheck(column: string, lengths: string) {
  return `length(${column}) IN (${lengths}) AND instr(${column}, char(0)) = 0 AND ${column} NOT GLOB '*[^0-9a-f]*'`;
}

function shortTextCheck(column: string) {
  return `length(${column}) BETWEEN 1 AND 200 AND instr(${column}, char(0)) = 0`;
}

function appendOnly(table: string, id: string, update = true, unique?: string) {
  return `
    ${
      update
        ? `CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
      BEGIN SELECT RAISE(ABORT, 'append-only'); END;`
        : ""
    }
    CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
      BEGIN SELECT RAISE(ABORT, 'append-only'); END;
    CREATE TRIGGER IF NOT EXISTS ${table}_no_replace BEFORE INSERT ON ${table}
      WHEN EXISTS (SELECT 1 FROM ${table} WHERE ${id} = NEW.${id} OR rowid = NEW.rowid${unique ? ` OR ${unique} = NEW.${unique}` : ""})
      BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  `;
}

export const terminalStageTrigger = `
  CREATE TRIGGER IF NOT EXISTS task_stages_no_terminal_update BEFORE UPDATE ON task_stages
    WHEN OLD.stage IN (${terminalStageList})
    BEGIN SELECT RAISE(ABORT, 'terminal stage'); END;
`;

export const workflowSchema = `
  CREATE TABLE IF NOT EXISTS goal_workflows (
    goal_id TEXT PRIMARY KEY REFERENCES goals(id),
    workflow TEXT NOT NULL CHECK (workflow IN (${sqlList(WORKFLOWS)})),
    at TEXT NOT NULL
  ) STRICT;
  ${appendOnly("goal_workflows", "goal_id")}

  CREATE TABLE IF NOT EXISTS task_stages (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id),
    goal_id TEXT NOT NULL REFERENCES goals(id),
    stage TEXT NOT NULL CHECK (stage IN (${sqlList(stages)})),
    hold_reason TEXT CHECK (hold_reason IS NULL OR
      (length(hold_reason) BETWEEN 1 AND 64 AND instr(hold_reason, char(0)) = 0
        AND hold_reason <> 'undefined' AND hold_reason NOT GLOB '*[^a-z0-9-]*')),
    branch TEXT UNIQUE CHECK (branch IS NULL OR
      (length(branch) = 16 AND instr(branch, char(0)) = 0 AND branch GLOB 'lo/task-${"[0-9a-f]".repeat(8)}')),
    base_main_commit TEXT CHECK (${hexCheck("base_main_commit", "40, 64")}),
    candidate_commit TEXT CHECK (${hexCheck("candidate_commit", "40, 64")}),
    candidate_digest TEXT CHECK (${shortTextCheck("candidate_digest")}),
    patch_id TEXT CHECK (${shortTextCheck("patch_id")}),
    journal_attempt INTEGER NOT NULL DEFAULT 0 CHECK (journal_attempt BETWEEN 0 AND ${maxStoredJournalAttempt()}),
    pr_number INTEGER CHECK (pr_number IS NULL OR pr_number > 0),
    round_trips INTEGER NOT NULL DEFAULT 0 CHECK (round_trips >= 0),
    collisions INTEGER NOT NULL DEFAULT 0 CHECK (collisions >= 0),
    work_session_id TEXT CHECK (${shortTextCheck("work_session_id")}),
    check_digest TEXT CHECK (${hexCheck("check_digest", "64")}),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    updated_at TEXT NOT NULL,
    CHECK (stage IN (${sqlList(stagesWithoutBase)}) OR base_main_commit IS NOT NULL),
    CHECK (stage NOT IN (${sqlList(candidateStages)}) OR candidate_commit IS NOT NULL)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS task_stages_goal_stage ON task_stages(goal_id, stage);
  ${appendOnly("task_stages", "task_id", false, "branch")}
  CREATE TRIGGER IF NOT EXISTS task_stages_revision_update BEFORE UPDATE ON task_stages
    WHEN NEW.revision <> OLD.revision + 1 OR NEW.task_id IS NOT OLD.task_id
      OR NEW.goal_id IS NOT OLD.goal_id OR NEW.rowid IS NOT OLD.rowid
    BEGIN SELECT RAISE(ABORT, 'invalid stage update'); END;
  CREATE TRIGGER IF NOT EXISTS task_stages_no_branch_replace BEFORE UPDATE ON task_stages
    WHEN NEW.branch IS NOT OLD.branch AND EXISTS (
      SELECT 1 FROM task_stages WHERE branch = NEW.branch AND rowid <> OLD.rowid
    )
    BEGIN SELECT RAISE(ABORT, 'append-only'); END;

  CREATE TABLE IF NOT EXISTS check_configs (
    digest TEXT PRIMARY KEY CHECK (${hexCheck("digest", "64")}),
    definitions_json TEXT NOT NULL CHECK (json_valid(definitions_json) AND
      length(CAST(definitions_json AS BLOB)) <= ${CHECK_CONFIG_BYTES}),
    sources_json TEXT NOT NULL CHECK (json_valid(sources_json)),
    approved_commit TEXT CHECK (${hexCheck("approved_commit", "40, 64")}),
    first_seen_at TEXT NOT NULL
  ) STRICT;
  ${appendOnly("check_configs", "digest")}

  CREATE TABLE IF NOT EXISTS footprints (
    id INTEGER PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(id),
    task_id TEXT REFERENCES tasks(id),
    kind TEXT NOT NULL CHECK (kind IN (${sqlList(footprintKinds)})),
    commit_oid TEXT CHECK (${hexCheck("commit_oid", "40, 64")}),
    paths_json TEXT NOT NULL CHECK (json_valid(paths_json) AND json_type(paths_json) = 'array'
      AND json_array_length(paths_json) <= ${maxPaths}
      AND length(CAST(paths_json AS BLOB)) <= ${maxPathListBytes}),
    paths_count INTEGER NOT NULL CHECK (paths_count >= json_array_length(paths_json)),
    truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
    at TEXT NOT NULL,
    CHECK (kind = 'predicted' OR (task_id IS NOT NULL AND commit_oid IS NOT NULL))
  ) STRICT;
  ${appendOnly("footprints", "id")}

  CREATE TABLE IF NOT EXISTS collisions (
    id INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    base_main_commit TEXT NOT NULL CHECK (${hexCheck("base_main_commit", "40, 64")}),
    onto_main_commit TEXT NOT NULL CHECK (${hexCheck("onto_main_commit", "40, 64")}),
    candidate_commit TEXT NOT NULL CHECK (${hexCheck("candidate_commit", "40, 64")}),
    files_json TEXT NOT NULL CHECK (json_valid(files_json) AND json_type(files_json) = 'array'
      AND json_array_length(files_json) <= ${maxPaths}
      AND length(CAST(files_json AS BLOB)) <= ${maxPathListBytes}),
    files_count INTEGER NOT NULL CHECK (files_count >= json_array_length(files_json)),
    truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
    extra_round_trips INTEGER NOT NULL DEFAULT 0 CHECK (extra_round_trips >= 0),
    at TEXT NOT NULL
  ) STRICT;
  ${appendOnly("collisions", "id")}

  CREATE TABLE IF NOT EXISTS pacing_decisions (
    id INTEGER PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(id),
    task_id TEXT REFERENCES tasks(id),
    planner_execution_id TEXT REFERENCES executions(id),
    proposed TEXT CHECK (proposed IN (${sqlList(pacingActions)})),
    wait_goal_id TEXT REFERENCES goals(id),
    overlap TEXT CHECK (overlap IN (${sqlList(overlaps)})),
    impact TEXT CHECK (impact IS NULL OR (length(impact) <= 2000 AND instr(impact, char(0)) = 0)),
    caution TEXT CHECK (caution IS NULL OR (length(caution) <= 2000 AND instr(caution, char(0)) = 0)),
    resolved TEXT NOT NULL CHECK (resolved IN (${sqlList(pacingActions)})),
    rule TEXT NOT NULL CHECK (rule IN (${sqlList(pacingRules)})),
    waited_ms INTEGER NOT NULL DEFAULT 0,
    at TEXT NOT NULL
  ) STRICT;
  ${appendOnly("pacing_decisions", "id")}

  CREATE TABLE IF NOT EXISTS check_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    check_name TEXT NOT NULL CHECK (length(check_name) BETWEEN 1 AND 64
      AND instr(check_name, char(0)) = 0 AND check_name GLOB '[a-z0-9]*'
      AND check_name NOT GLOB '*[^a-z0-9._-]*'),
    check_digest TEXT CHECK (${hexCheck("check_digest", "64")}),
    location TEXT NOT NULL CHECK (location IN (${sqlList(CHECK_WHERE)})),
    mode TEXT NOT NULL CHECK (mode IN (${sqlList(CHECK_MODES)})),
    point TEXT NOT NULL CHECK (point IN (${sqlList(CHECK_WHEN)})),
    commit_oid TEXT NOT NULL CHECK (${hexCheck("commit_oid", "40, 64")}),
    rerun INTEGER NOT NULL DEFAULT 0 CHECK (rerun IN (0, 1)),
    status TEXT NOT NULL CHECK (status IN (${sqlList(["running", ...finishedStatuses])})),
    execution_id TEXT REFERENCES executions(id),
    result_json TEXT CHECK (result_json IS NULL OR (json_valid(result_json) AND
      length(CAST(result_json AS BLOB)) <= ${maxResultBytes})),
    started_at TEXT NOT NULL,
    finished_at TEXT,
    CHECK ((finished_at IS NULL) = (status = 'running'))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS check_runs_task_name ON check_runs(task_id, check_name);
  ${appendOnly("check_runs", "id", false)}
  CREATE TRIGGER IF NOT EXISTS check_runs_finish_only BEFORE UPDATE ON check_runs
    WHEN OLD.status <> 'running' OR NEW.status = 'running'
      OR NEW.rowid IS NOT OLD.rowid OR NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id
      OR NEW.check_name IS NOT OLD.check_name OR NEW.check_digest IS NOT OLD.check_digest
      OR NEW.location IS NOT OLD.location OR NEW.mode IS NOT OLD.mode OR NEW.point IS NOT OLD.point
      OR NEW.commit_oid IS NOT OLD.commit_oid OR NEW.rerun IS NOT OLD.rerun
      OR NEW.started_at IS NOT OLD.started_at
    BEGIN SELECT RAISE(ABORT, 'finish-only'); END;
`;

type WorkflowEvent =
  | "decision.human-answered"
  | "decision.review-corrections-seen"
  | "decision.planner-overturned"
  | "task.planner-correction-after-merge"
  | "project.planner-question-routing-set"
  | "goal.planner-correction-reopened"
  | "decision.candidate-reviewed"
  | "decision.candidate-removed"
  | "policy.gray-allowed"
  | "goal.workflow-set"
  | "goal.discard-authorized"
  | "goal.status"
  | typeof goalStatusRejected
  | "goal.v2-completed"
  | "goal.v2-held"
  | "goal.boundary-hold-clear-authorized"
  | "goal.boundary-hold-cleared"
  | "goal.note-archived"
  | "goal.planner-context-withheld"
  | "goal.note-written"
  | "goal.note-withheld"
  | "goal.note-human-edited"
  | "goal.note-delivered"
  | "goal.planner-authorized"
  | "goal.planner-session"
  | "goal.planner-rejected"
  | "goal.planner-settled"
  | "decision.ask-back-requested"
  | "decision.ask-back-started"
  | "decision.ask-back-authorized"
  | "decision.ask-back-finished"
  | "checks.configured"
  | "footprint.recorded"
  | "collision.recorded"
  | "pacing.resolved"
  | "check.run-started"
  | "check.run-finished"
  | "check.vm-authorized"
  | "check.advisory-queued"
  | "check.advisory-attempt"
  | "check.advisory-settled"
  | "check.advisory-notice"
  | "check.advisory-notice-acknowledged"
  | "host-check.v2-requested"
  | "host-check.v2-decided"
  | "host-check.v2-carried-over"
  | "host-check.v2-approval-lapsed"
  | "host-check.v2-started"
  | "host-check.v2-finished"
  | "host-check.v2-settled"
  | "host-check.v2-cleared"
  | "task.check-approval-required"
  | "task.check-approval-carried"
  | "task.check-approval-lapsed"
  | "task.check-config-invalid"
  | "task.check-feedback"
  | "task.feedback-authorized"
  | "task.feedback-withheld"
  | "task.feedback-carried"
  | "task.review-answer"
  | "task.review-feedback"
  | "task.checkpoint-authorized"
  | "task.checkpoint-saved"
  | "conductor.base"
  | "workplace.publish-reconciled"
  | "concierge.on-demand-start"
  | "concierge.on-demand-ready"
  | "concierge.on-demand-idle"
  | "concierge.new-session"
  | "task.question-asked"
  | "task.question-rejected"
  | "task.question-planner-started"
  | "task.question-escalated"
  | "task.question-answered"
  | "task.progress-authorized"
  | "task.progress-dropped"
  | "task.work-session-reset-requested"
  | "task.work-session-reset"
  | "task.progress-withheld"
  | "task.work-session-authorized"
  | "task.work-session-capture"
  | "task.work-session-restore-failed"
  | "task.work-session-withheld"
  | "task.checks-passed"
  | "task.verification-pinned"
  | "task.recovery-attempt"
  | "task.recovery-exhausted"
  | "task.recovery-wait-finished"
  | "task.hold-command-rejected"
  | "task.recovery-duration"
  | "task.recovery-budget-reset"
  | "task.stage-started"
  | "task.vm-phase-authorized"
  | "task.candidate-created"
  | "stall.record-rejected"
  | "task.stall-detected"
  | "task.stall-cleared"
  | "inbox.human-wait-reminded"
  | "inbox.human-wait-delivered"
  | "inbox.human-wait-digest"
  | "project.stall-outage-detected"
  | "project.stall-outage-cleared"
  | "project.stall-outage-probe-started"
  | "project.stall-outage-probe-finished"
  | "task.investigator-started"
  | "task.investigator-finished"
  | "task.scope-routed"
  | "task.scope-replan-finished"
  | "task.repair-state"
  | "task.repair-action-authorized"
  | "task.repair-action-started"
  | "task.repair-action-finished"
  | "task.repair-slot-acquired"
  | "task.diagnosis-replan-authorized"
  | "task.diagnosis-replan-retry-scheduled"
  | "task.diagnosis-withdraw-authorized"
  | "task.stage-changed"
  | "task.operator-action"
  | "task.publish-authorized"
  | "task.publish-result"
  | "task.publish-failed"
  | "task.publish-ready"
  | "task.merge-ready"
  | "task.merge-authorized"
  | "task.merge-precheck"
  | "task.merge-wait"
  | "task.merge-commit-pending"
  | "task.merge-queue-notice"
  | "task.already-applied"
  | "task.already-applied-invalidated"
  | "task.approval-invalidated"
  | "goal.auto-merge-set"
  | "task.pr-content-observed"
  | "task.pr-content-restored"
  | "task.ai-review-passed"
  | "task.review-tier"
  | "task.rule-approval"
  | "task.approval-carried"
  | "task.auto-merge-sampled"
  | "task.auto-merge-sample-returned"
  | "conductor.execution-started"
  | "conductor.vm-slot-waiting"
  | "conductor.vm-slot-acquired"
  | "conductor.vm-slot-overtaken"
  | "conductor.vm-slot-wait-ended"
  | "conductor.effect-authorized"
  | "conductor.result-applied"
  | "conductor.execution-finished"
  | "task.collision-rebuild-carried"
  | "task.base-updated";

export interface WorkflowAudit {
  at: string;
  rejectStageRecord?(taskId: string, record?: RejectedStageRecord): void;
  releaseProbeOnStageRollback?(
    executionId: string,
    release: (audit: WorkflowAudit) => void,
  ): void;
  append(
    kind: WorkflowEvent,
    subject: "goal" | "task" | "project",
    id: string,
    data: object,
  ): string;
}

export type RejectedStageRecord = { revision: number; recordRevision: string };

function digest64(value: string) {
  if (!digestPattern.test(value)) throw new ContractError();
  return value;
}

function count(value: number) {
  return integer(value, 0, maxInteger);
}

function requireTaskGoal(db: Connection, taskId: string, goalId: string) {
  if (
    !db
      .query("SELECT 1 FROM tasks WHERE id = ? AND goal_id = ?")
      .get(taskId, goalId)
  )
    throw new ContractError();
}

export function goalWorkflow(db: Connection, goalId: string): Workflow {
  return (
    db
      .query<{ workflow: Workflow }>(
        "SELECT workflow FROM goal_workflows WHERE goal_id = ?",
      )
      .get(goalId)?.workflow ?? "v1"
  );
}

export function recordGoalWorkflow(
  db: Connection,
  audit: WorkflowAudit,
  goalId: string,
  workflow: Workflow,
) {
  oneOf(workflow, WORKFLOWS);
  if (
    db
      .query("SELECT 1 FROM goal_workflows WHERE goal_id = ?")
      .get(identifier(goalId))
  )
    return false;
  db.query(
    "INSERT INTO goal_workflows (goal_id, workflow, at) VALUES (?, ?, ?)",
  ).run(goalId, workflow, audit.at);
  audit.append("goal.workflow-set", "goal", goalId, { workflow });
  return true;
}

export function recordCheckConfiguration(
  db: Connection,
  audit: WorkflowAudit,
  checks: ResolvedChecks,
  approvedCommit?: string,
) {
  const { digest, definitions } = checks;
  if (digest64(digest) !== checksDigest(checks)) throw new ContractError();
  if (db.query("SELECT 1 FROM check_configs WHERE digest = ?").get(digest))
    return false;
  const commit =
    approvedCommit === undefined ? null : gitCommit(approvedCommit);
  const sources = Object.fromEntries(
    definitions.map(({ name, source }) => [name, source]),
  );
  db.query(
    `INSERT INTO check_configs
    (digest, definitions_json, sources_json, approved_commit, first_seen_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(
    digest,
    checksConfigJson(checks),
    canonicalJson(sources),
    commit,
    audit.at,
  );
  audit.append("checks.configured", "project", "project", {
    digest,
    count: definitions.length,
    sources,
    ...(commit && { approvedCommit: commit }),
  });
  return true;
}

type FootprintInput = {
  goalId: string;
  paths: readonly string[];
} & (
  | { kind: "predicted"; taskId?: string; commit?: string }
  | { kind: "actual"; taskId: string; commit: string }
);

function boundedPathJson(paths: readonly string[]) {
  const encoded: string[] = [];
  let bytes = 2;
  for (const path of paths) {
    const json = JSON.stringify(path);
    bytes += Buffer.byteLength(json) + Number(encoded.length > 0);
    if (encoded.length === maxPaths || bytes > maxPathListBytes) break;
    encoded.push(json);
  }
  return {
    json: `[${encoded.join(",")}]`,
    truncated: encoded.length < paths.length,
  };
}

export function recordFootprint(
  db: Connection,
  audit: WorkflowAudit,
  input: FootprintInput,
) {
  const { kind, goalId, taskId, commit } = input;
  oneOf(kind, footprintKinds);
  identifier(goalId);
  if (taskId !== undefined) requireTaskGoal(db, identifier(taskId), goalId);
  if (commit !== undefined) gitCommit(commit);
  if (kind === "actual" && (taskId === undefined || commit === undefined))
    throw new ContractError();

  const paths = input.paths.map(scopePath);
  const { json, truncated } = boundedPathJson(paths);
  const { id } = db
    .query<{ id: number }>(
      `INSERT INTO footprints
    (goal_id, task_id, kind, commit_oid, paths_json, paths_count, truncated, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      goalId,
      taskId ?? null,
      kind,
      commit ?? null,
      json,
      paths.length,
      Number(truncated),
      audit.at,
    )!;
  audit.append(
    "footprint.recorded",
    taskId ? "task" : "goal",
    taskId ?? goalId,
    {
      kind,
      ...(taskId && { taskId }),
      ...(commit && { commit }),
      pathsDigest: contentDigest(paths),
      count: paths.length,
      truncated,
    },
  );
  return id;
}

function collisionPreview(files: readonly string[]) {
  const preview = files.slice(0, 8);
  if (Buffer.byteLength(JSON.stringify(preview)) <= 3072) return preview;
  return preview.map((path) => {
    if (Buffer.byteLength(JSON.stringify(path)) <= 380) return path;
    let prefix = "";
    let bytes = 5; // Quotes and the ellipsis.
    for (const character of path) {
      bytes += Buffer.byteLength(JSON.stringify(character)) - 2;
      if (bytes > 380) break;
      prefix += character;
    }
    return prefix + "…";
  });
}

type CollisionInput = {
  taskId: string;
  baseMainCommit: string;
  ontoMainCommit: string;
  candidateCommit: string;
  files: readonly string[];
  extraRoundTrips?: number;
};

export const collisionLimit = maxTaskCollisions();

export function recordCollision(
  db: Connection,
  audit: WorkflowAudit,
  input: CollisionInput,
) {
  const files = input.files.map(scopePath);
  const { json, truncated } = boundedPathJson(files);
  const extraRoundTrips = count(input.extraRoundTrips ?? 0);
  const { id } = db
    .query<{ id: number }>(
      `INSERT INTO collisions
    (task_id, base_main_commit, onto_main_commit, candidate_commit, files_json, files_count, truncated, extra_round_trips, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      identifier(input.taskId),
      gitCommit(input.baseMainCommit),
      gitCommit(input.ontoMainCommit),
      gitCommit(input.candidateCommit),
      json,
      files.length,
      Number(truncated),
      extraRoundTrips,
      audit.at,
    )!;
  audit.append("collision.recorded", "task", input.taskId, {
    id,
    filesDigest: contentDigest(files),
    files: collisionPreview(files),
    count: files.length,
    truncated,
    extraRoundTrips,
  });
  return id;
}

export const taskPacingProposalSchema = `
  CREATE TABLE IF NOT EXISTS task_pacing_proposals (
    proposal_id TEXT PRIMARY KEY REFERENCES proposals(id),
    goal_id TEXT NOT NULL REFERENCES goals(id),
    planner_execution_id TEXT NOT NULL CHECK (${shortTextCheck("planner_execution_id")}
      AND substr(planner_execution_id, 1, 1) GLOB '[A-Za-z0-9]'
      AND planner_execution_id NOT GLOB '*[^A-Za-z0-9._:/@+-]*'),
    kind TEXT NOT NULL CHECK (kind IN (${sqlList(pacingActions)})),
    wait_goal_id TEXT,
    wait_task_id TEXT,
    caution TEXT CHECK (length(caution) <= 4096 AND instr(caution, char(0)) = 0),
    overlap TEXT CHECK (overlap IN (${sqlList(overlaps)})),
    impact TEXT CHECK (length(impact) <= 4096 AND instr(impact, char(0)) = 0),
    at TEXT NOT NULL,
    CHECK ((kind = 'wait') = (wait_goal_id IS NOT NULL AND wait_task_id IS NOT NULL)),
    CHECK ((kind = 'start-with-caution') = (caution IS NOT NULL))
  ) STRICT;
  ${appendOnly("task_pacing_proposals", "proposal_id")}
`;

export function recordTaskPacingProposal(
  db: Connection,
  audit: WorkflowAudit,
  proposalId: string,
  goalId: string,
  executionId: string,
  {
    pacing,
    overlap,
    impact,
  }: Extract<PlannerAnswer, { kind: "next" }>["tasks"][number],
) {
  const caution = pacing.kind === "start-with-caution" ? pacing.note : null;
  if (impact.includes("\0") || caution?.includes("\0"))
    throw new ContractError();
  db.query(
    `INSERT INTO task_pacing_proposals
    (proposal_id, goal_id, planner_execution_id, kind, wait_goal_id, wait_task_id, caution, overlap, impact, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    proposalId,
    goalId,
    identifier(executionId),
    pacing.kind,
    pacing.kind === "wait" ? pacing.goalId : null,
    pacing.kind === "wait" ? pacing.taskId : null,
    caution,
    overlap,
    impact,
    audit.at,
  );
}

// 開始判定の SQL は task.repair-slot-acquired だけを取り直しとみなす。
// 再生は、既知の Task の段階記録で to が欠けていても取り直しとして読む。
const releasedV2Slot = (taskId: string) => `(
  SELECT CASE WHEN kind = 'task.stage-changed' THEN rowid END
  FROM events WHERE subject_kind = 'task' AND subject_id = ${taskId}
    AND (kind = 'task.repair-slot-acquired' OR (kind = 'task.stage-changed'
      AND json_extract(data, '$.reason') = 'investigator-release-slot'))
  ORDER BY rowid DESC LIMIT 1
)`;

export function v2SlotReleased(db: Connection, taskId: string) {
  return (
    db
      .query<{ position: number | null }>(
        `SELECT ${releasedV2Slot("?")} AS position`,
      )
      .get(taskId)!.position !== null
  );
}

const runningV2Tasks = `
  FROM task_stages s
  JOIN tasks t ON t.id = s.task_id
  JOIN goals g ON g.id = s.goal_id
  JOIN goal_workflows w ON w.goal_id = g.id AND w.workflow = 'v2'
  WHERE g.status = 'active' AND s.stage NOT IN (${terminalStageList})
    AND s.base_main_commit IS NOT NULL
    AND ${releasedV2Slot("s.task_id")} IS NULL
`;

export function plannerActiveTasks(db: Connection, goalId: string) {
  const rows = db
    .query<{
      taskId: string;
      goalId: string;
      title: string;
      stage: unknown;
      paths: string;
    }>(
      `SELECT s.task_id AS taskId, s.goal_id AS goalId, s.stage,
      json_extract(t.content_json, '$.title') AS title,
      (SELECT json_group_array(value) FROM (
        SELECT value FROM json_each(t.content_json, '$.paths') LIMIT 32
      )) AS paths
    ${runningV2Tasks} AND s.goal_id <> ? ORDER BY t.rowid LIMIT 33`,
    )
    .all(goalId);
  return {
    activeTasks: rows.slice(0, 32).map(({ paths, ...task }) => {
      const predictedPaths: unknown = JSON.parse(paths);
      if (!Array.isArray(predictedPaths)) throw new ContractError();
      const savedPaths: unknown[] = predictedPaths;
      return { ...task, predictedPaths: savedPaths };
    }),
    activeTasksTruncated: rows.length > 32,
  };
}

export function v2PacingInput(db: Connection, taskId: string) {
  const row = db
    .query<{
      goalId: string;
      plannerExecutionId: string;
      kind: PacingAnswer["kind"];
      waitGoalId: string | null;
      waitTaskId: string | null;
      caution: string | null;
      overlap: PacingInput["overlap"];
      impact: string | null;
      waitedAt: string | null;
    }>(
      `SELECT p.goal_id AS goalId, p.planner_execution_id AS plannerExecutionId,
      p.kind, p.wait_goal_id AS waitGoalId, p.wait_task_id AS waitTaskId,
      p.caution, p.overlap, p.impact,
      (SELECT at FROM pacing_decisions
        WHERE task_id = t.id AND resolved = 'wait' ORDER BY id LIMIT 1) AS waitedAt
    FROM tasks t JOIN task_pacing_proposals p ON p.proposal_id = t.proposal_id
    WHERE t.id = ?`,
    )
    .get(taskId);
  if (!row) return null;
  const proposal: PacingAnswer =
    row.kind === "wait"
      ? { kind: row.kind, goalId: row.waitGoalId!, taskId: row.waitTaskId! }
      : row.kind === "start-with-caution"
        ? { kind: row.kind, note: row.caution! }
        : { kind: "start" };
  const candidate: PacingCandidate = {
    taskId,
    goalId: row.goalId,
    proposal,
    // Re-evaluation is disabled (maxReEvaluations: 0).
    readNoteVersion: 0,
    triggerEventId: "",
    ...(row.waitedAt !== null && { waitingSinceMs: Date.parse(row.waitedAt) }),
  };
  const running = db
    .query<{ taskId: string; goalId: string }>(
      `SELECT s.task_id AS taskId, s.goal_id AS goalId ${runningV2Tasks} AND s.task_id <> ?`,
    )
    .all(taskId);
  return { row, candidate, running };
}

type PacingInput = {
  goalId: string;
  taskId?: string;
  plannerExecutionId?: string;
  proposed?: (typeof pacingActions)[number];
  waitGoalId?: string;
  waitTaskId?: string;
  startReason?: string;
  goalConcurrency?: number;
  overlap?: (typeof overlaps)[number];
  impact?: string;
  caution?: string;
  resolved: (typeof pacingActions)[number];
  rule: (typeof pacingRules)[number];
  waitedMs?: number;
};

export function recordPacing(
  db: Connection,
  audit: WorkflowAudit,
  input: PacingInput,
) {
  const {
    goalId,
    taskId,
    plannerExecutionId,
    proposed,
    waitGoalId,
    overlap,
    impact,
    caution,
    resolved,
    rule,
  } = input;
  identifier(goalId);
  if (taskId !== undefined) requireTaskGoal(db, identifier(taskId), goalId);
  if (plannerExecutionId !== undefined) identifier(plannerExecutionId);
  if (proposed !== undefined) oneOf(proposed, pacingActions);
  if (waitGoalId !== undefined) identifier(waitGoalId);
  if (overlap !== undefined) oneOf(overlap, overlaps);
  if (impact !== undefined) string(impact, 0, 2000);
  if (caution !== undefined) string(caution, 0, 2000);
  const waitedMs = count(input.waitedMs ?? 0);
  const { id } = db
    .query<{ id: number }>(
      `INSERT INTO pacing_decisions
    (goal_id, task_id, planner_execution_id, proposed, wait_goal_id, overlap, impact, caution, resolved, rule, waited_ms, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      goalId,
      taskId ?? null,
      plannerExecutionId ?? null,
      proposed ?? null,
      waitGoalId ?? null,
      overlap ?? null,
      impact ?? null,
      caution ?? null,
      oneOf(resolved, pacingActions),
      oneOf(rule, pacingRules),
      waitedMs,
      audit.at,
    )!;
  audit.append("pacing.resolved", "goal", goalId, {
    id,
    ...(taskId && { taskId }),
    ...(input.waitTaskId && { waitTaskId: input.waitTaskId }),
    ...(input.startReason && { startReason: input.startReason }),
    goalConcurrency: input.goalConcurrency ?? 1,
    goalActive: db
      .query<{ count: number }>(
        `SELECT count(*) AS count FROM task_stages
       WHERE goal_id = ? AND stage NOT IN (${terminalStageList})`,
      )
      .get(goalId)!.count,
    resolved,
    rule,
    ...(proposed && { proposed }),
    ...(waitGoalId && { waitGoalId }),
    ...(overlap && { overlap }),
    ...(impact !== undefined && {
      impactSha256: createHash("sha256").update(impact).digest("hex"),
    }),
    waitedMs,
  });
  return id;
}

type CheckRunInput = {
  taskId: string;
  name: string;
  digest?: string;
  location: CheckWhere;
  mode: (typeof CHECK_MODES)[number];
  point: CheckWhen;
  commit: string;
  rerun?: boolean;
  executionId?: string;
};

type CheckRunEvidence = {
  runId: string;
  name: string;
  location: CheckWhere;
  mode: CheckRunInput["mode"];
  point: CheckWhen;
  commit: string;
  rerun: number;
  digest: string | null;
};

function checkRunEvidence({ digest, rerun, ...run }: CheckRunEvidence) {
  return { ...run, rerun: Boolean(rerun), ...(digest !== null && { digest }) };
}

export function beginCheckRun(
  db: Connection,
  audit: WorkflowAudit,
  input: CheckRunInput,
) {
  const runId = randomUUID();
  const { taskId, name, location, mode, point, commit, digest, executionId } =
    input;
  const rerun = input.rerun ?? false;
  if (typeof rerun !== "boolean") throw new ContractError();
  if (executionId !== undefined) identifier(executionId);
  audit.append(
    "check.run-started",
    "task",
    taskId,
    checkRunEvidence({
      runId,
      name,
      location,
      mode,
      point,
      commit,
      rerun: Number(rerun),
      digest: digest ?? null,
    }),
  );
  db.query(
    `INSERT INTO check_runs
    (id, task_id, check_name, check_digest, location, mode, point, commit_oid, rerun, status, execution_id, started_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`,
  ).run(
    runId,
    identifier(taskId),
    verificationStepName(name),
    digest === undefined ? null : digest64(digest),
    oneOf(location, CHECK_WHERE),
    oneOf(mode, CHECK_MODES),
    oneOf(point, CHECK_WHEN),
    gitCommit(commit),
    Number(rerun),
    executionId ?? null,
    audit.at,
  );
  return runId;
}

type FinishCheckRunInput = {
  runId: string;
  status: (typeof finishedStatuses)[number];
  executionId?: string;
  result?: unknown;
};

export function finishCheckRun(
  db: Connection,
  audit: WorkflowAudit,
  input: FinishCheckRunInput,
) {
  const { status, runId, executionId, result } = input;
  const row = db
    .query<CheckRunEvidence & { taskId: string }>(
      `UPDATE check_runs
    SET status = ?, execution_id = coalesce(?, execution_id), result_json = ?, finished_at = ?
    WHERE id = ? AND status = 'running'
    RETURNING task_id AS taskId, id AS runId, check_name AS name, check_digest AS digest,
      location, mode, point, commit_oid AS "commit", rerun`,
    )
    .get(
      oneOf(status, finishedStatuses),
      executionId === undefined ? null : identifier(executionId),
      result === undefined ? null : canonicalJson(result, maxResultBytes),
      audit.at,
      identifier(runId),
    );
  if (!row) return false;
  const { taskId, ...run } = row;
  audit.append("check.run-finished", "task", taskId, {
    ...checkRunEvidence(run),
    status,
    ...(status === "skipped" &&
      result !== null &&
      typeof result === "object" &&
      "code" in result &&
      typeof result.code === "string" && { code: result.code }),
  });
  return true;
}

export interface TaskStageFields {
  stage: Stage;
  holdReason: string | null;
  branch: string | null;
  baseMainCommit: string | null;
  candidateCommit: string | null;
  candidateDigest: string | null;
  patchId: string | null;
  journalAttempt: number;
  prNumber: number | null;
  roundTrips: number;
  collisions: number;
  workSessionId: string | null;
  checkDigest: string | null;
}

export interface V2Task extends TaskStageFields {
  taskId: string;
  goalId: string;
  revision: number;
  updatedAt: string;
}

function validOptionalStageString(
  value: unknown,
  check: (text: string) => readonly string[],
): boolean {
  return value === null || (typeof value === "string" && !check(value).length);
}

function validStageRecordFields(
  fields: TaskStageFields,
  branchConflict = false,
): boolean {
  const {
    stage,
    holdReason,
    branch,
    baseMainCommit,
    candidateCommit,
    checkDigest,
    candidateDigest,
    patchId,
    workSessionId,
    journalAttempt,
    prNumber,
    roundTrips,
    collisions,
  } = fields;
  const safePrNumber = safeTime(prNumber);
  return (
    validOptionalStageString(holdReason, checkHoldCode) &&
    validOptionalStageString(branch, checkBranchName) &&
    validOptionalStageString(baseMainCommit, checkCommitId) &&
    validOptionalStageString(candidateCommit, checkCommitId) &&
    validOptionalStageString(checkDigest, checkDigest64) &&
    [candidateDigest, patchId].every(
      (value) =>
        value === null ||
        (typeof value === "string" &&
          validStageText(value.length, value.includes("\0"))),
    ) &&
    validOptionalStageString(workSessionId, checkTaskId) &&
    (prNumber === null || safePrNumber !== undefined) &&
    !checkTaskStageRecord({
      stage,
      hasBase: baseMainCommit !== null,
      hasCandidate: candidateCommit !== null,
      branchConflict,
      journalAttempt,
      ...(safePrNumber !== undefined && { prNumber: safePrNumber }),
      roundTrips,
      collisions,
    }).length
  );
}

export function validStoredV2TaskStage(task: ReadV2Task): boolean {
  return (
    task.stage !== undefined &&
    safeTime(task.revision) !== undefined &&
    validStageCount(task.revision) &&
    validStageRecordFields(task)
  );
}

export function validateStoredV2TaskStage(
  db: Connection,
  audit: WorkflowAudit,
  task: ReadV2Task,
): boolean {
  if (validStoredV2TaskStage(task)) return true;
  return rejectStoredV2TaskStage(db, audit, task);
}

function rejectStoredV2TaskStage(
  db: Connection,
  audit: WorkflowAudit,
  task: Pick<V2Task, "taskId" | "revision">,
): false {
  // Number で表せない revision でも SQLite の元の値で通知を一度に抑える。
  const rejected = db
    .query<{ revision: string }>(
      `SELECT CAST(s.revision AS TEXT) AS revision FROM task_stages s WHERE s.task_id = ?
      AND NOT ${v2StageRecordRejected("s.task_id", "s.revision")}`,
    )
    .get(task.taskId);
  const record = rejected && {
    revision: task.revision,
    recordRevision: rejected.revision,
  };
  if (audit.rejectStageRecord)
    audit.rejectStageRecord(task.taskId, record ?? undefined);
  else if (record) appendStageRecordRejection(audit, task.taskId, record);
  return false;
}

export function appendStageRecordRejection(
  audit: WorkflowAudit,
  taskId: string,
  record: RejectedStageRecord,
) {
  audit.append("task.hold-command-rejected", "task", taskId, {
    ...record,
    request: { actor: "host", route: "stage-record" },
  });
}

export type V2TaskChange = {
  [K in keyof TaskStageFields]?: TaskStageFields[K] | undefined;
} & {
  stage: Stage;
  reason: string;
  recoveryWait?: RecordedRecoveryWait;
  stop?: StopReason;
  investigatorOriginalHold?: string;
};

export type RecoveryWait = {
  readonly startedAtMs: number;
  readonly stop: Extract<StopReason, { kind: "recoverable" }>;
  readonly resumeRecovery?: true;
  readonly retryFields?: Pick<V2TaskChange, "journalAttempt">;
};

type RecoverableStop = RecoveryWait["stop"];

export type RecordedRecoveryWait = Omit<RecoveryWait, "stop"> & {
  readonly stop: Omit<RecoverableStop, "code"> & { readonly code: string };
};

export const v2HoldCommandRejected = (taskId: string, revision: string) =>
  `EXISTS (
    SELECT 1 FROM events e WHERE e.subject_kind = 'task' AND e.subject_id = ${taskId}
      AND e.kind = 'task.hold-command-rejected'
      AND (json_extract(e.data, '$.revision') = ${revision}
        OR json_extract(e.data, '$.recordRevision') = CAST(${revision} AS TEXT))
  )`;

export const v2StageRecordRejected = (taskId: string, revision: string) =>
  `EXISTS (
    SELECT 1 FROM events e WHERE e.subject_kind = 'task' AND e.subject_id = ${taskId}
      AND e.kind = 'task.hold-command-rejected'
      AND json_extract(e.data, '$.recordRevision') = CAST(${revision} AS TEXT)
      AND json_extract(e.data, '$.request.route') = 'stage-record'
  )`;

// Validate the persisted wait before using it as automatic work or hiding the hold.
export function v2RecoveryWaitRecorded(data: string) {
  const path = (field: string) => `'$.recoveryWait.${field}'`;
  const value = (field: string) => `json_extract(${data}, ${path(field)})`;
  const type = (field: string) => `json_type(${data}, ${path(field)})`;
  const time = (field: string) =>
    `(${type(field)} IS 'integer' AND ${value(field)} BETWEEN -8640000000000000 AND 8640000000000000)`;
  const evidence = (field: string) =>
    `(${type(field)} IS 'text' AND trim(${value(field)}) <> '')`;
  return `(${value("stop.kind")} IS 'recoverable'
    AND ${type("stop.code")} IS 'text'
    AND ${value("stop.code")} IS json_extract(${data}, '$.hold')
    AND ${time("startedAtMs")} AND ${time("stop.deadlineMs")}
    AND ((${value("stop.condition.kind")} IS 'time'
      AND ${time("stop.condition.retryAtMs")} AND ${evidence("stop.condition.hostResponseId")})
      OR (${value("stop.condition.kind")} IS 'condition'
      AND ${evidence("stop.condition.outageEventId")}))
    AND (${type("retryFields")} IS NULL OR (${type("retryFields")} IS 'object'
      AND NOT EXISTS (SELECT 1 FROM json_each(${data}, ${path("retryFields")})
        WHERE key <> 'journalAttempt' OR type <> 'integer'
          OR value NOT BETWEEN 0 AND ${MAX_V2_JOURNAL_ATTEMPT})))
    AND (${type("resumeRecovery")} IS NULL OR ${type("resumeRecovery")} IS 'true'))`;
}

export const v2CurrentRecoveryWait = (
  taskId: string,
  revision: string,
  hold: string,
) =>
  `(SELECT CASE WHEN json_extract(e.data, '$.revision') = ${revision}
       AND json_extract(e.data, '$.hold') IS ${hold}
       AND ${v2RecoveryWaitRecorded("e.data")} THEN json_extract(e.data, '$.recoveryWait') END
     FROM events e WHERE e.subject_kind = 'task' AND e.subject_id = ${taskId}
       AND e.kind = 'task.stage-changed' AND NOT ${v2HoldCommandRejected(taskId, revision)}
     ORDER BY e.rowid DESC LIMIT 1)`;

function parseRecoveryWait(value: unknown): RecordedRecoveryWait | null {
  const wait = storedObject(value);
  const stop = storedObject(wait?.stop);
  const condition = storedObject(stop?.condition);
  if (
    !wait ||
    !stop ||
    !condition ||
    stop.kind !== "recoverable" ||
    typeof stop.code !== "string" ||
    typeof stop.deadlineMs !== "number" ||
    typeof wait.startedAtMs !== "number"
  )
    return null;
  const resumeCondition: RecoveryWait["stop"]["condition"] | null =
    condition.kind === "time" &&
    typeof condition.retryAtMs === "number" &&
    typeof condition.hostResponseId === "string"
      ? {
          ...condition,
          kind: condition.kind,
          retryAtMs: condition.retryAtMs,
          hostResponseId: condition.hostResponseId,
        }
      : condition.kind === "condition" &&
          typeof condition.outageEventId === "string"
        ? {
            ...condition,
            kind: condition.kind,
            outageEventId: condition.outageEventId,
          }
        : null;
  if (!resumeCondition) return null;
  const { retryFields, resumeRecovery, ...saved } = wait;
  const retry = storedObject(retryFields);
  const journalAttempt = safeTime(retry?.journalAttempt);
  return {
    ...saved,
    startedAtMs: wait.startedAtMs,
    stop: {
      ...stop,
      kind: stop.kind,
      code: stop.code,
      deadlineMs: stop.deadlineMs,
      condition: resumeCondition,
    },
    ...(resumeRecovery === true && { resumeRecovery }),
    ...(retry && {
      retryFields: journalAttempt === undefined ? {} : { journalAttempt },
    }),
  };
}

export function v2RecoveryWait(
  db: Connection,
  task: ReadV2Task,
): RecordedRecoveryWait | null {
  if (!validStoredV2TaskStage(task)) return null;
  // A rejected wait needs operator attention for this version of the Task.
  const row = db
    .query<{ wait: string | null }>(
      `SELECT ${v2CurrentRecoveryWait("?1", "?2", "?3")} AS wait`,
    )
    .get(task.taskId, task.revision, task.holdReason);
  if (!row?.wait) return null;
  const value: unknown = JSON.parse(row.wait);
  return parseRecoveryWait(value);
}

export function v2RecoveryWaitMatches(
  db: Connection,
  state: ReadV2Task,
  expected: RecordedRecoveryWait,
) {
  const wait = v2RecoveryWait(db, state);
  if (!wait) return false;
  try {
    return canonicalJson(wait) === canonicalJson(expected);
  } catch (error) {
    if (error instanceof ContractError) return false;
    throw error;
  }
}

export function v2InvalidRecoveryWait(
  db: Connection,
  task: Pick<V2Task, "taskId" | "revision" | "holdReason">,
  includeStale = false,
): boolean {
  const latest = db
    .query<{ invalid: number }>(
      `SELECT json_type(data, '$.recoveryWait') IS NOT NULL AND (
         (?4 AND json_extract(data, '$.revision') IS NOT ?2)
         OR (json_extract(data, '$.revision') IS ?2
           AND (json_extract(data, '$.hold') IS NOT ?3 OR NOT ${v2RecoveryWaitRecorded("data")}))) AS invalid
       FROM events WHERE subject_kind = 'task' AND subject_id = ?1
         AND kind = 'task.stage-changed'
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(task.taskId, task.revision, task.holdReason, Number(includeStale));
  return latest?.invalid === 1;
}

export function storedV2RecoverySnapshot(
  db: Connection,
  taskId: string,
): unknown {
  const row = db
    .query<{ data: string }>("SELECT data FROM v2_recovery WHERE task_id = ?")
    .get(taskId);
  const saved: unknown = row ? JSON.parse(row.data) : undefined;
  return saved;
}

export function v2RecoverySnapshot(
  db: Connection,
  taskId: string,
): { attempts: unknown; elapsedMs: unknown } | null {
  const stored = storedV2RecoverySnapshot(db, taskId);
  if (stored === undefined) return null;
  if (stored === null) throw new TypeError("Missing Task recovery record");
  const snapshot = storedObject(stored);
  return { attempts: snapshot?.attempts, elapsedMs: snapshot?.elapsedMs ?? 0 };
}

function recordedAttemptCount(attempts: unknown) {
  if (attempts == null) throw new TypeError("Missing Task recovery attempts");
  if (Array.isArray(attempts) || typeof attempts === "string")
    return attempts.length;
  return storedObject(attempts)?.length;
}

export function v2RecordedRecoveryUsage(db: Connection, taskId: string) {
  const snapshot = v2RecoverySnapshot(db, taskId);
  return (
    snapshot && {
      attempts: recordedAttemptCount(snapshot.attempts),
      elapsedMs: snapshot.elapsedMs,
    }
  );
}

function saveRecovery(
  db: Connection,
  taskId: string,
  snapshot: NonNullable<ReturnType<typeof v2RecoverySnapshot>>,
) {
  db.query(
    `INSERT INTO v2_recovery (task_id, data) VALUES (?, ?)
    ON CONFLICT(task_id) DO UPDATE SET data = excluded.data`,
  ).run(taskId, canonicalJson(snapshot));
}

/** Call in the transaction that authorizes the recovery action. */
export function recordV2RecoveryAttempt(
  db: Connection,
  audit: WorkflowAudit,
  taskId: string,
  budget: TaskRecoveryBudget,
  attempt: RecoveryAttempt,
) {
  const snapshot = v2RecoverySnapshot(db, taskId) ?? EMPTY_RECOVERY_SNAPSHOT;
  if (!Array.isArray(snapshot.attempts))
    throw new TypeError("Invalid Task recovery attempts");
  const attempts: unknown[] = snapshot.attempts;
  const sameCause = attempts.some((entry) => {
    const cause = storedObject(entry)?.cause;
    if (cause == null) throw new TypeError("Missing Task recovery cause");
    const parsed = parseRecoveryCause(cause);
    return parsed !== undefined && sameRecoveryCause(parsed, attempt.cause);
  });
  const result = accountRecoveryAttempt(
    budget,
    { ...snapshot, attempts },
    attempt,
  );
  audit.append(
    result.ok ? "task.recovery-attempt" : "task.recovery-exhausted",
    "task",
    taskId,
    {
      ...attempt,
      ...result.usage,
      sameCause,
      budget,
    },
  );
  saveRecovery(db, taskId, result.ok ? result.snapshot : snapshot);
  return result;
}

export function recordV2RecoveryDuration(
  db: Connection,
  audit: WorkflowAudit,
  state: V2Task,
  durationMs: number,
) {
  const snapshot =
    v2RecoverySnapshot(db, state.taskId) ?? EMPTY_RECOVERY_SNAPSHOT;
  const elapsedMs = addStoredNumber(snapshot.elapsedMs, durationMs);
  audit.append("task.recovery-duration", "task", state.taskId, {
    revision: state.revision,
    stage: state.stage,
    durationMs,
    attempts: recordedAttemptCount(snapshot.attempts),
    elapsedMs,
  });
  saveRecovery(db, state.taskId, { ...snapshot, elapsedMs });
}

export function resetV2RecoveryBudget(
  db: Connection,
  audit: WorkflowAudit,
  taskId: string,
  reason: string,
) {
  const previous = v2RecoverySnapshot(db, taskId) ?? EMPTY_RECOVERY_SNAPSHOT;
  audit.append("task.recovery-budget-reset", "task", taskId, {
    reason,
    previous,
    previousUsage: {
      attempts: recordedAttemptCount(previous.attempts),
      elapsedMs: previous.elapsedMs,
    },
  });
  saveRecovery(db, taskId, EMPTY_RECOVERY_SNAPSHOT);
}

export function finishV2RecoveryWait(
  db: Connection,
  audit: WorkflowAudit,
  taskId: string,
  wait: Pick<RecordedRecoveryWait, "startedAtMs"> & {
    stop: Pick<RecordedRecoveryWait["stop"], "code" | "deadlineMs">;
  },
  now: number,
  result: "resume" | "human" | "operator-cancelled" | "operator-resumed",
) {
  audit.append("task.recovery-wait-finished", "task", taskId, {
    result,
    originalCode: wait.stop.code,
    deadlineMs: wait.stop.deadlineMs,
    pausedMs: Math.max(0, now - wait.startedAtMs),
    ...v2RecordedRecoveryUsage(db, taskId),
  });
}

export function waitingV2TaskIds(db: Connection) {
  return db
    .query<{ taskId: string }>(
      `SELECT s.task_id AS taskId FROM task_stages s
      JOIN goals g ON g.id = s.goal_id AND ${activeGoalStatusSql("g.status")}
      WHERE s.hold_reason IN ('transient-stage-retry', 'rate-limit', 'rate-limited', 'host-network-outage')
        AND NOT ${v2GoalDiscardAuthorized("g.id")}
      ORDER BY s.updated_at, s.task_id`,
    )
    .all();
}

const taskStageRows = `SELECT task_id AS taskId, goal_id AS goalId, stage, hold_reason AS holdReason,
    branch, base_main_commit AS baseMainCommit, candidate_commit AS candidateCommit, candidate_digest AS candidateDigest,
    patch_id AS patchId, journal_attempt AS journalAttempt, pr_number AS prNumber, round_trips AS roundTrips,
    collisions, work_session_id AS workSessionId, check_digest AS checkDigest, revision, updated_at AS updatedAt
    FROM task_stages s`;

type TaskStageRow = Omit<V2Task, "stage" | "holdReason"> & {
  stage: unknown;
  holdReason: unknown;
};

// 未知の段階も閲覧・監査には残し、TaskFlow には渡さない。
type UnrecognizedV2Task = Omit<V2Task, "stage"> & {
  stage: undefined;
  storedStage: unknown;
};

export type ReadV2Task = V2Task | UnrecognizedV2Task;

function parseTaskStageRow(row: TaskStageRow): ReadV2Task {
  const stage = stages.find((stage) => stage === row.stage);
  const { holdReason, ...rest } = row;
  if (
    stage !== undefined &&
    (holdReason === null || typeof holdReason === "string")
  )
    return { ...rest, stage, holdReason };
  return {
    ...rest,
    stage: undefined,
    holdReason: typeof holdReason === "string" ? holdReason : null,
    storedStage: row.stage,
  };
}

export function v2Task(db: Connection, taskId: string): ReadV2Task | null {
  const row = db
    .query<TaskStageRow>(`${taskStageRows} WHERE s.task_id = ?`)
    .get(taskId);
  return row && parseTaskStageRow(row);
}

export function knownV2Task(
  db: Connection,
  taskId: string,
  audit?: WorkflowAudit,
): V2Task | null {
  const task = v2Task(db, taskId);
  if (!task) return null;
  if (task.stage !== undefined) return task;
  if (audit) validateStoredV2TaskStage(db, audit, task);
  return null;
}

// 使用する書き込みトランザクション内で、段階に付随する記録より先に確認する。
export function currentV2TaskForWrite(
  db: Connection,
  audit: WorkflowAudit,
  expected: Pick<V2Task, "taskId" | "revision">,
): V2Task | null {
  const current = v2Task(db, expected.taskId);
  return current?.revision === expected.revision &&
    validateStoredV2TaskStage(db, audit, current) &&
    current.stage !== undefined
    ? current
    : null;
}

export function invalidV2TaskStages(db: Connection) {
  return db
    .query<TaskStageRow>(
      `${taskStageRows} WHERE EXISTS (
        SELECT 1 FROM goals g JOIN goal_workflows w ON w.goal_id = g.id
        WHERE g.id = s.goal_id AND g.status = 'active' AND w.workflow = 'v2'
      ) AND s.stage NOT IN (${terminalStageList})
        AND NOT ${v2StageRecordRejected("s.task_id", "s.revision")}`,
    )
    .all()
    .filter((row) => {
      const task = parseTaskStageRow(row);
      return !validStoredV2TaskStage(task);
    })
    .map(({ taskId }) => taskId);
}

export function v2PublishEvidence(db: Connection, state: V2Task) {
  return db
    .query<{ patchId: string | null }>(
      `SELECT json_extract(data, '$.patchId') AS patchId
     FROM events WHERE subject_id = ? AND kind = 'task.publish-ready'
     AND json_extract(data, '$.head') = ? AND json_extract(data, '$.base') = ?
     AND json_extract(data, '$.number') = ? AND json_extract(data, '$.journalAttempt') = ?
     AND json_extract(data, '$.checkVersion') IS ?
     ORDER BY rowid DESC LIMIT 1`,
    )
    .get(
      state.taskId,
      state.candidateCommit,
      state.baseMainCommit,
      state.prNumber,
      state.journalAttempt,
      state.checkDigest,
    );
}

export function v2PublishReady(db: Connection, state: V2Task): boolean {
  return !!v2PublishEvidence(db, state);
}

export function v2HeldMerge(
  db: Connection,
  state: Pick<V2Task, "taskId" | "revision" | "prNumber" | "holdReason">,
) {
  if (state.holdReason !== "merged-unbound") return null;
  return db
    .query<{
      number: number;
      head: string;
      mergeCommit: string | null;
      mergeBase: string | null;
      main: string | null;
      detail: string;
    }>(
      `SELECT json_extract(data, '$.number') AS number,
      json_extract(data, '$.head') AS head,
      json_extract(data, '$.mergeCommit') AS mergeCommit,
      json_extract(data, '$.mergeBase') AS mergeBase,
      json_extract(data, '$.main') AS main,
      json_extract(data, '$.detail') AS detail
    FROM events WHERE subject_id = ? AND kind = 'task.publish-result'
      AND json_extract(data, '$.step') = 'observe-merge'
      AND json_extract(data, '$.state') = 'merged'
      AND json_extract(data, '$.heldRevision') = ?
      AND json_extract(data, '$.number') = ?
    ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId, state.revision, state.prNumber);
}

export function v2PlannedVerificationDigest(db: Connection, taskId: string) {
  return db
    .query<{ digest: string }>(
      `SELECT json_extract(data, '$.verificationDigest') AS digest
     FROM events WHERE subject_kind = 'task' AND subject_id = ?
       AND kind = 'task.verification-pinned' ORDER BY rowid DESC LIMIT 1`,
    )
    .get(taskId)?.digest;
}

export type V2CheckApprovalRequest = CheckApprovalBinding & {
  configVersion: string;
  definitionDiff: ReturnType<typeof pinnedCheckConfiguration>["definitionDiff"];
  definitionDiffDigest?: string;
  definitionDiffOmitted?: boolean;
  inputsChanged: string[];
  inputsOmitted: number;
  inputsChangedDigest?: string;
  inputPatch: string | null;
  inputPatchOmitted: boolean;
  rebaseComparison?: CheckApprovalComparison;
  revision: number;
};

export const maxCheckEvidenceBytes = 256 * 1024;

export function boundV2CheckApprovalRequest(
  request: V2CheckApprovalRequest,
  allInputsChanged: readonly string[],
): V2CheckApprovalRequest {
  const fits = (evidence: V2CheckApprovalRequest) =>
    Buffer.byteLength(canonicalJson(evidence)) <= maxCheckEvidenceBytes;
  if (fits(request)) return request;
  const withoutPatch = {
    ...request,
    inputPatch: null,
    inputPatchOmitted: request.inputPatchOmitted || request.inputPatch !== null,
    ...(request.rebaseComparison && {
      rebaseComparison: {
        ...request.rebaseComparison,
        patch: null,
        omitted:
          request.rebaseComparison.omitted ||
          request.rebaseComparison.patch !== null,
      },
    }),
  };
  if (fits(withoutPatch)) return withoutPatch;
  const withoutPaths = {
    ...withoutPatch,
    inputsChanged: [],
    inputsOmitted: allInputsChanged.length,
    inputsChangedDigest: contentDigest(allInputsChanged),
  };
  if (fits(withoutPaths)) return withoutPaths;
  return {
    ...withoutPaths,
    definitionDiff: null,
    definitionDiffDigest: contentDigest(request.definitionDiff),
    definitionDiffOmitted: true,
  };
}

// Additive storage for recovery, diagnosis, approval displays and revise inputs.
export const checkEvidenceSchema = `
  CREATE TABLE IF NOT EXISTS v2_diagnoses (
    execution_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES task_stages(task_id),
    data TEXT NOT NULL CHECK(json_valid(data) AND length(CAST(data AS BLOB)) <= 262144)
  ) STRICT;
  ${appendOnly("v2_diagnoses", "execution_id")}
  CREATE TABLE IF NOT EXISTS v2_recovery (
    task_id TEXT PRIMARY KEY REFERENCES task_stages(task_id) ON DELETE CASCADE,
    data TEXT NOT NULL CHECK(json_valid(data))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_check_evidence (
    task_id TEXT NOT NULL REFERENCES task_stages(task_id),
    revision INTEGER NOT NULL CHECK (revision >= 0),
    kind TEXT NOT NULL CHECK (kind IN ('approval', 'feedback')),
    data TEXT NOT NULL CHECK (json_valid(data) AND length(CAST(data AS BLOB)) <= ${maxCheckEvidenceBytes}),
    PRIMARY KEY (task_id, revision, kind)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS v2_executor_checkpoints (
    task_id TEXT NOT NULL REFERENCES task_stages(task_id),
    attempt INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    base TEXT NOT NULL,
    commit_oid TEXT NOT NULL,
    note TEXT CHECK (length(CAST(note AS BLOB)) <= ${EXECUTOR_PROGRESS_FRAME_MAX_BYTES}),
    PRIMARY KEY (task_id, attempt)
  ) STRICT;
`;

export interface ExecutorCheckpoint {
  readonly attempt: number;
  readonly commit: string;
  readonly note: string | null;
}

export const MAX_EXECUTOR_CHECKPOINTS_PER_ROUND =
  maxExecutorCheckpointsPerRound();
export const MAX_V2_JOURNAL_ATTEMPT = maxJournalAttempt();

export function lastV2StageReason(
  db: Connection,
  taskId: string,
  options?: { skipStageRetry: true | "except-interrupted" },
) {
  const keepInterrupted = options?.skipStageRetry === "except-interrupted";
  const skippedReasons = keepInterrupted
    ? interruptionRetryReasonList
    : stageRetryReasonList;
  return db
    .query<{ reason: string | null }>(
      `SELECT json_extract(data, '$.reason') AS reason FROM events
         WHERE subject_kind = 'task' AND subject_id = ?1 AND kind = 'task.stage-changed'
           AND (?2 = 0 OR json_extract(data, '$.reason') NOT IN (${skippedReasons})
             OR json_extract(data, '$.hold') IS NOT NULL
             OR json_extract(data, '$.from') IS NOT json_extract(data, '$.to'))
         ORDER BY rowid DESC LIMIT 1`,
    )
    .get(taskId, options?.skipStageRetry ? 1 : 0)?.reason;
}

export function v2StageRecoveryReasons(db: Connection, taskId: string) {
  const lastStageReason = lastV2StageReason(db, taskId);
  const recoveryReason = stageRetryReason(lastStageReason ?? "")
    ? lastV2StageReason(db, taskId, { skipStageRetry: true })
    : lastStageReason;
  return { lastStageReason, recoveryReason };
}

export function v2InterruptionLimitReached(
  db: Connection,
  state: Pick<V2Task, "stage" | "taskId">,
) {
  const { taskId } = state;
  const implementing = state.stage === "implement";
  const interruptedInRound = implementing
    ? db
        .query<{ count: number }>(
          `
            SELECT count(*) AS count FROM events WHERE subject_kind = 'task' AND subject_id = ?1
              AND kind = 'task.stage-changed' AND json_extract(data, '$.reason') = '${interruptedStageReason}'
              AND (typeof(json_extract(data, '$.revision')) <> 'integer'
                OR json_extract(data, '$.revision') > COALESCE((
                  SELECT max(json_extract(data, '$.revision')) FROM events
                  WHERE subject_kind = 'task' AND subject_id = ?1 AND kind = 'task.stage-changed'
                    AND json_extract(data, '$.reason') IN (${sqlList(interruptionResetReasons)})
                    AND typeof(json_extract(data, '$.revision')) = 'integer'
                    AND json_extract(data, '$.revision') >= ?2
                ), ?2))
          `,
        )
        .get(
          taskId,
          v2ImplementationRoundStart(db, state, { integerRevisionOnly: true }),
        )!.count
    : 0;
  const lastReasonInterrupted =
    !implementing &&
    lastV2StageReason(db, taskId, { skipStageRetry: "except-interrupted" }) ===
      interruptedStageReason;
  return interruptionLimitReached(
    interruptedInRound,
    lastReasonInterrupted,
    implementing,
  );
}

export function v2ImplementationRoundStart(
  db: Connection,
  state: Pick<V2Task, "taskId">,
  // 中断上限は壊れた起点を 0 とし、チェックポイントとフィードバックは保存された起点を使う。
  options?: { integerRevisionOnly: true },
) {
  return (
    db
      .query<{ revision: number }>(
        `
    SELECT CASE WHEN ?2 = 0 OR (json_type(data, '$.revision') = 'integer'
      AND typeof(json_extract(data, '$.revision')) = 'integer')
      THEN json_extract(data, '$.revision') ELSE 0 END AS revision FROM events
    WHERE kind = 'task.stage-changed' AND subject_kind = 'task' AND subject_id = ?1
      AND json_extract(data, '$.to') = 'implement'
      AND (json_extract(data, '$.from') IS NOT 'implement'
        OR json_extract(data, '$.reason') IN ('candidate-rejected', 'investigator-executor-fix', 'operator-rebuild', 'scope-requested'))
    ORDER BY rowid DESC LIMIT 1
  `,
      )
      .get(state.taskId, options?.integerRevisionOnly ? 1 : 0)?.revision ?? 0
  );
}

export function v2ExecutorCheckpoint(db: Connection, state: V2Task) {
  if (state.stage !== "implement") return null;
  return db
    .query<ExecutorCheckpoint & { count: number }>(
      `SELECT c.attempt, c.commit_oid AS "commit", c.note,
         count(*) FILTER (WHERE NOT EXISTS (
           SELECT 1 FROM events q WHERE q.subject_kind = 'task' AND q.subject_id = c.task_id
             AND q.kind IN ('task.question-asked', 'task.question-rejected')
             AND json_extract(q.data, '$.attempt') = c.attempt
         )) OVER () AS count
       FROM v2_executor_checkpoints c
       WHERE c.task_id = ? AND c.base = ? AND c.revision BETWEEN ? AND ?
       ORDER BY c.attempt DESC LIMIT 1`,
    )
    .get(
      state.taskId,
      state.baseMainCommit,
      v2ImplementationRoundStart(db, state),
      state.revision,
    );
}

export function saveExecutorCheckpoint(
  db: Connection,
  audit: WorkflowAudit,
  state: V2Task,
  commit: string,
  note: string | null,
  executionId?: string,
) {
  audit.append("task.checkpoint-saved", "task", state.taskId, {
    attempt: state.journalAttempt,
    commit,
    noteBytes: note === null ? 0 : Buffer.byteLength(note),
    ...(executionId && { executionId }),
  });
  db.query("INSERT INTO v2_executor_checkpoints VALUES (?, ?, ?, ?, ?, ?)").run(
    state.taskId,
    state.journalAttempt,
    state.revision,
    state.baseMainCommit,
    commit,
    note,
  );
}

export function saveV2CheckEvidence(
  db: Connection,
  taskId: string,
  revision: number,
  kind: "approval" | "feedback",
  data: object,
) {
  db.query("INSERT INTO v2_check_evidence VALUES (?, ?, ?, ?)").run(
    taskId,
    revision,
    kind,
    canonicalJson(data, maxCheckEvidenceBytes),
  );
}

function v2CheckEvidence(
  db: Connection,
  state: Pick<V2Task, "taskId" | "revision">,
  kind: "approval" | "feedback",
) {
  const row = db
    .query<{ data: string }>(
      "SELECT data FROM v2_check_evidence WHERE task_id = ? AND revision = ? AND kind = ?",
    )
    .get(state.taskId, state.revision, kind);
  return row ? storedJsonObject(row.data) : null;
}

export function v2CheckFeedback(db: Connection, state: V2Task) {
  // Checkpoints, interrupts, and holds can advance the stage revision inside
  // the same implementation round. The original candidate still binds feedback.
  const latest =
    state.stage === "implement"
      ? db
          .query<{ revision: number }>(
            `
      SELECT revision FROM v2_check_evidence
      WHERE task_id = ? AND kind = 'feedback' AND revision BETWEEN ? AND ?
      ORDER BY revision DESC LIMIT 1
    `,
          )
          .get(
            state.taskId,
            v2ImplementationRoundStart(db, state),
            state.revision,
          )?.revision
      : undefined;
  const currentRevision = latest ?? state.revision;
  const current = v2CheckEvidence(
    db,
    { ...state, revision: currentRevision },
    "feedback",
  );
  const fromRevision = safeTime(current?.fromRevision);
  const revision =
    fromRevision !== undefined &&
    fromRevision >= 0 &&
    fromRevision < currentRevision
      ? fromRevision
      : currentRevision;
  const evidence =
    revision === currentRevision
      ? current
      : v2CheckEvidence(db, { ...state, revision }, "feedback");
  if (!evidence && state.stage === "implement" && state.candidateCommit) {
    const start = v2ImplementationRoundStart(db, state);
    const rejection = db
      .query(
        `
      SELECT 1 FROM events WHERE kind = 'task.stage-changed'
        AND subject_kind = 'task' AND subject_id = ?
        AND json_extract(data, '$.revision') = ?
        AND json_extract(data, '$.reason') = 'reject-checks'
        AND json_extract(data, '$.candidate') = ?
        AND json_extract(data, '$.candidateDigest') = ?
    `,
      )
      .get(state.taskId, start, state.candidateCommit, state.candidateDigest);
    if (rejection)
      return {
        notes:
          "The operator rejected changes to the Check definitions or grading inputs. Revise the candidate to address the rejection.",
        revision: start,
        diagnosis: false,
        previous: undefined,
      };
  }
  if (!evidence) return undefined;
  if (
    evidence.candidate !== undefined &&
    (evidence.candidate !== state.candidateCommit ||
      evidence.digest !== state.candidateDigest)
  )
    return undefined;
  return typeof evidence.notes === "string"
    ? {
        notes: evidence.notes,
        revision,
        diagnosis: evidence.diagnosis === true,
        previous:
          typeof evidence.previous === "string"
            ? gitCommit(evidence.previous)
            : undefined,
      }
    : undefined;
}

export function v2AdvisoryChecks(
  db: Connection,
  state: V2Task,
): NonNullable<FeedbackBundleInput["advisoryChecks"]> {
  const evidence = db
    .query<{ ids: string }>(
      `SELECT json_extract(data, '$.advisoryCheckRunIds') AS ids
       FROM v2_check_evidence
       WHERE task_id = ? AND revision <= ? AND kind = 'feedback'
         AND json_type(data, '$.advisoryCheckRunIds') = 'array'
         AND json_extract(data, '$.candidate') = ?
         AND json_extract(data, '$.digest') = ?
       ORDER BY revision DESC LIMIT 1`,
    )
    .get(
      state.taskId,
      state.revision,
      state.candidateCommit,
      state.candidateDigest,
    );
  return db
    .query<{
      name: string;
      location: "verification-vm" | "host" | "session-vm";
      status: string;
      result: string;
    }>(
      `SELECT check_name AS name, location, status, result_json AS result FROM check_runs
         WHERE task_id = ?1 AND mode = 'advisory' AND point = 'before-ai-review'
         AND status NOT IN ('running', 'skipped', 'interrupted')
         AND (
           (commit_oid = ?2 AND id IN (SELECT value FROM json_each(?3)))
           OR id IN (
             SELECT json_extract(f.data, '$.runId') FROM events f
             JOIN events q ON q.id = json_extract(f.data, '$.jobId')
             WHERE f.kind = 'check.advisory-settled' AND f.subject_kind = 'task'
               AND f.subject_id = ?1 AND json_extract(q.data, '$.binding.head') = ?2
               AND json_extract(q.data, '$.candidateDigest') = ?4
               AND json_extract(q.data, '$.binding.checkDefinitionVersion') = ?5
           )
         ) ORDER BY rowid`,
    )
    .all(
      state.taskId,
      state.candidateCommit,
      evidence?.ids ?? "[]",
      state.candidateDigest,
      state.checkDigest,
    )
    .map(({ result, ...run }) => {
      const value: unknown = JSON.parse(result ?? "{}");
      if (value === null) throw new ContractError();
      const { exitCode = null, lastLines = [] } = storedObject(value) ?? {};
      if (!Array.isArray(lastLines)) throw new ContractError();
      return {
        ...run,
        exitCode,
        tail: lastLines.join("\n"),
      };
    });
}

type UnreadableCheckEvidence =
  "inputPatch" | "inputsChanged" | "definitionDiff";

export function v2CheckApprovalRequest(
  db: Connection,
  state: Pick<V2Task, "taskId" | "revision" | "holdReason">,
):
  | (Partial<Record<keyof V2CheckApprovalRequest, unknown>> & {
      evidenceUnreadable?: true;
      unreadableEvidence?: UnreadableCheckEvidence[];
    })
  | null {
  if (state.holdReason !== "check-approval-required") return null;
  const request = storedV2CheckApprovalRequest(db, state);
  const { patch, paths, definition } = readV2CheckApprovalEvidence(request);
  const unreadableEvidence: UnreadableCheckEvidence[] = [];
  if (!patch) unreadableEvidence.push("inputPatch");
  if (!paths) unreadableEvidence.push("inputsChanged");
  if (!definition) unreadableEvidence.push("definitionDiff");
  if (!unreadableEvidence.length) return { ...request, ...patch, ...paths };

  const {
    inputPatch: _patch,
    inputPatchOmitted: _patchOmitted,
    inputsChanged: _paths,
    inputsOmitted: _pathsOmitted,
    definitionDiff: _definition,
    definitionDiffOmitted: _definitionOmitted,
    ...rest
  } = request ?? {};
  return {
    ...rest,
    ...patch,
    ...paths,
    ...definition,
    revision: state.revision,
    evidenceUnreadable: true,
    unreadableEvidence,
  };
}

export function storedV2CheckApprovalRequest(
  db: Connection,
  state: Pick<V2Task, "taskId" | "revision" | "holdReason">,
) {
  if (state.holdReason !== "check-approval-required") return null;
  try {
    return v2CheckEvidence(db, state, "approval");
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function readCheckInputPatch(value: unknown): string | null | undefined {
  if (value !== null && typeof value !== "string") return undefined;
  return value;
}

function readV2CheckApprovalEvidence(
  request: ReturnType<typeof storedV2CheckApprovalRequest>,
) {
  const {
    inputsChanged,
    definitionDiff,
    definitionDiffOmitted = false,
    inputPatchOmitted = false,
    inputsOmitted = 0,
  } = request ?? {};
  const inputPatch = readCheckInputPatch(request?.inputPatch);
  const countValid =
    typeof inputsOmitted === "number" &&
    Number.isSafeInteger(inputsOmitted) &&
    inputsOmitted >= 0;
  const paths =
    storedStrings(inputsChanged) && countValid
      ? { inputsChanged, inputsOmitted }
      : null;
  const patch: Pick<
    V2CheckApprovalRequest,
    "inputPatch" | "inputPatchOmitted"
  > | null =
    inputPatch !== undefined &&
    typeof inputPatchOmitted === "boolean" &&
    countValid &&
    !(inputPatchOmitted && inputPatch !== null) &&
    !(
      inputPatch === null &&
      ((paths?.inputsChanged.length ?? 0) > 0 || inputsOmitted > 0) &&
      !inputPatchOmitted
    )
      ? {
          // 古い記録では、一部のパスだけのパッチを保存していた。
          inputPatch: inputsOmitted ? null : inputPatch,
          inputPatchOmitted: inputPatchOmitted || inputsOmitted > 0,
        }
      : null;
  const definition =
    readableCheckDefinitionDiff(definitionDiff) &&
    typeof definitionDiffOmitted === "boolean" &&
    !(definitionDiffOmitted && definitionDiff !== null)
      ? { definitionDiff, definitionDiffOmitted }
      : null;
  return { patch, paths, definition };
}

export function readV2CheckApprovalInputs(
  request: ReturnType<typeof storedV2CheckApprovalRequest>,
) {
  const { patch, paths, definition } = readV2CheckApprovalEvidence(request);
  return patch && paths && definition
    ? { ...patch, ...paths, ...definition }
    : null;
}

function modelCheckApprovalAnchor(
  base: unknown,
  head: unknown,
  attempt: unknown,
) {
  const number = safeTime(attempt);
  return {
    base: approvalText(base) ?? "",
    head: approvalText(head) ?? "",
    ...(number !== undefined && { attempt: number }),
  };
}

// Retries can advance the journal attempt while keeping the pinned candidate.
// A new base or head must come from a clean rebase to keep this lineage.
export function v2CheckApprovalLineage(
  db: Connection,
  state: V2Task,
  approvalId: string,
  source: Pick<CheckApprovalBinding, "base" | "head">,
  sourceAttempt: number,
) {
  const transitions = db
    .query<{ data: string }>(
      `SELECT next.data FROM events approval JOIN events next
       ON next.subject_kind = 'task' AND next.subject_id = approval.subject_id
       AND next.rowid > approval.rowid AND next.kind = 'task.stage-changed'
     WHERE approval.id = ? AND approval.subject_id = ?
     ORDER BY next.rowid`,
    )
    .all(approvalId, state.taskId);
  let current = modelCheckApprovalAnchor(
    source.base,
    source.head,
    sourceAttempt,
  );
  let rebased = false;
  for (const { data } of transitions) {
    const event = storedJsonObject(data);
    const next = modelCheckApprovalAnchor(
      event?.base,
      event?.candidate,
      event?.attempt,
    );
    const step = checkApprovalStep(
      current,
      next,
      approvalText(event?.reason) ?? "",
      approvalText(event?.to) ?? "",
    );
    if (step === "Rejected") return;
    rebased ||= step === "Rebase";
    current = next;
  }
  if (
    checkApprovalAnchorMatches(
      current,
      modelCheckApprovalAnchor(
        state.baseMainCommit,
        state.candidateCommit,
        state.journalAttempt,
      ),
    )
  )
    return rebased ? "rebase" : "same";
}

export function v2ApprovedChecks(
  db: Connection,
  state: V2Task,
  onInvalid?: (approvalId: string) => void,
) {
  const row = db
    .query<{ id: string; data: string }>(
      `SELECT a.id, a.data FROM events a WHERE a.subject_kind = 'task'
      AND a.subject_id = ? AND a.kind = 'task.operator-action'
      AND json_extract(a.data, '$.action') IN ('approve-checks', 'reject-checks')
      AND NOT EXISTS (
        SELECT 1 FROM events later WHERE later.subject_kind = 'task'
        AND later.subject_id = a.subject_id AND later.rowid > a.rowid
        AND later.kind = 'task.check-approval-required'
      )
      ORDER BY a.rowid DESC LIMIT 1`,
    )
    .get(state.taskId);
  if (!row) return;
  const action = storedJsonObject(row.data);
  if (action?.action !== "approve-checks") return;
  const binding = parseCheckApprovalBinding(action.checkApproval);
  const attempt = safeTime(action.journalAttempt);
  const answerer = storedObject(action.answerer);
  if (
    !humanApprovalRecorded(
      approvalText(answerer?.kind) ?? "",
      approvalText(action.origin) ?? "",
    ) ||
    !binding ||
    !validCheckApprovalBinding(binding) ||
    attempt === undefined ||
    !validCheckApprovalAnchor(
      modelCheckApprovalAnchor(binding.base, binding.head, attempt),
    )
  ) {
    onInvalid?.(row.id);
    return;
  }
  const lineage = v2CheckApprovalLineage(db, state, row.id, binding, attempt);
  if (lineage) return { approvalId: row.id, binding, lineage };
}

export function v2CheckGateEvidence(
  db: Connection,
  state: V2Task,
): {
  configVersion?: unknown;
  reviewRuleVersion?: unknown;
  gates: string[];
  skippedGates: string[];
} | null {
  const row = db
    .query<{ data: string }>(
      `SELECT data FROM events WHERE subject_id = ? AND kind = 'task.checks-passed'
      AND json_extract(data, '$.head') = ? AND json_extract(data, '$.base') = ?
      AND json_extract(data, '$.checkDefinitionVersion') = ?
      ORDER BY rowid DESC LIMIT 1`,
    )
    .get(
      state.taskId,
      state.candidateCommit,
      state.baseMainCommit,
      state.checkDigest,
    );
  if (!row) return null;
  const evidence = storedJsonObject(row.data);
  const gates = evidence?.gates;
  const skipped = evidence?.skippedGates;
  const validSkipped = skipped == null || storedStrings(skipped);
  // Keep malformed evidence present to block legacy verification for merge.
  // The PR description can still display a historical verification result.
  return {
    ...evidence,
    gates: validSkipped && storedStrings(gates) ? gates : [],
    skippedGates: validSkipped ? (skipped ?? []) : [],
  };
}

export function v2TaskPullRequestCheck(
  db: Connection,
  state: V2Task,
): TaskPullRequestCheck | null {
  const evidence = v2CheckGateEvidence(db, state);
  if (evidence?.gates.length)
    return {
      status: "passed",
      result: [
        ...evidence.gates.map((name) => `- ${name}: passed`),
        ...(evidence.skippedGates ?? []).map(
          (name) => `- ${name}: skipped (no-trigger)`,
        ),
      ].join("\n"),
    };
  return db
    .query<TaskPullRequestCheck>(
      `SELECT status, result_json AS result FROM check_runs WHERE task_id = ? AND commit_oid = ?
       AND check_name = 'verification' AND status = 'passed' AND check_digest IS ?
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId, state.candidateCommit, state.checkDigest);
}

export function v2LegacyVerificationReviewRules(db: Connection, state: V2Task) {
  return db
    .query<{ version: string }>(
      `SELECT json_extract(data, '$.reviewRuleVersion') AS version
       FROM events WHERE subject_id = ? AND kind = 'check.vm-authorized'
         AND json_extract(data, '$.legacyVerification') = 1
         AND json_extract(data, '$.head') = ?
         AND json_extract(data, '$.base') = ?
         AND json_extract(data, '$.checkDefinitionVersion') = ?
         AND EXISTS (
           SELECT 1 FROM check_runs r
           WHERE r.id = json_extract(events.data, '$.runId') AND r.status = 'passed'
         )
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(
      state.taskId,
      state.candidateCommit,
      state.baseMainCommit,
      state.checkDigest,
    )?.version;
}

export function v2ChecksCurrent(
  db: Connection,
  state: V2Task,
  versions: { checkVersion: string | null; verificationVersion?: string },
) {
  return approvalChecksCurrent(
    approvalText(state.checkDigest),
    approvalText(versions.checkVersion),
    versions.verificationVersion === undefined
      ? undefined
      : v2PlannedVerificationDigest(db, state.taskId),
    versions.verificationVersion,
  );
}

type MergeVersions = {
  checkVersion: string | null;
  verificationVersion?: string;
  reviewRulesVersion: string;
  tierRule?: ReviewAutoMerge;
  humanPathPolicyUnavailable?: boolean;
  goalAutoMerge?: { method: unknown; revision: number };
};

type RecordedReviewDecision = Partial<
  Record<
    | keyof ReturnType<typeof v2MergeTuple>
    | "goalAutoMergeRevision"
    | "patchId"
    | "aiReviewRunId"
    | "humanReasons"
    | "sampleRate"
    | "carriedFrom"
    | "action"
    | "changed"
    | "tuple"
    | "origin"
    | "answerer",
    unknown
  >
>;

/** undefined は旧記録で参照なし、null は不正な参照。 */
export function readV2ApprovalReviewRun(value: unknown) {
  if (value === undefined) return undefined;
  const run = approvalText(value);
  return run?.trim() ? run : null;
}

function readV2CarriedFrom(value: unknown): MergeApprovalId | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const id = makeMergeApprovalId(value);
  return id.ok ? id.value : undefined;
}

function latestReviewDecisionRow(db: Connection, taskId: string) {
  return db
    .query<{
      id: string;
      kind: string;
      subjectKind: string;
      data: string;
      ready: number;
    }>(
      `SELECT a.id, a.kind, a.subject_kind AS subjectKind, a.data, EXISTS (
       SELECT 1 FROM events r WHERE r.subject_id = a.subject_id
         AND r.subject_kind = 'task' AND r.kind = 'task.merge-ready'
         AND json_extract(r.data, '$.approvalId') = a.id
     ) AS ready FROM events a
     WHERE a.subject_id = ? AND (
       a.kind = 'task.rule-approval' OR a.kind = 'task.approval-invalidated' OR
       (a.kind = 'task.operator-action' AND json_extract(a.data, '$.action') IN ('approve', 'revise', 'rebuild', 'withdraw'))
     ) ORDER BY a.rowid DESC LIMIT 1`,
    )
    .get(taskId);
}

export function v2LatestReviewDecision(db: Connection, taskId: string) {
  const row = latestReviewDecisionRow(db, taskId);
  if (!row) return null;
  const saved = storedJsonObject(row.data);
  // 別主体の判断は承認には使わず、失効の判定に必要な情報だけを残す。
  const data: RecordedReviewDecision =
    row.subjectKind === "task"
      ? (saved ?? {})
      : { changed: saved?.changed, tuple: saved?.tuple };
  if (row.kind === "task.approval-invalidated") delete data.action;
  return {
    id: row.id,
    ready: row.ready,
    kind:
      row.kind === "task.rule-approval"
        ? ("rule" as const)
        : ("human" as const),
    data,
  };
}

function modelMergeTuple(
  tuple: Partial<Record<keyof ReturnType<typeof v2MergeTuple>, unknown>>,
): MergeApprovalTuple {
  const prNumber = safeTime(tuple.prNumber);
  const journalAttempt = safeTime(tuple.journalAttempt);
  return {
    base: approvalText(tuple.base) ?? "",
    head: approvalText(tuple.head) ?? "",
    checkVersion: approvalText(tuple.checkVersion) ?? "",
    reviewRulesVersion: approvalText(tuple.reviewRulesVersion) ?? "",
    ...(prNumber !== undefined && { prNumber }),
    ...(journalAttempt !== undefined && { journalAttempt }),
  };
}

function v2ApprovalCarrySource(
  db: Connection,
  taskId: string,
  { id, data }: { id: string; data: RecordedReviewDecision },
  kind: "human" | "rule",
) {
  const sourceId = readV2CarriedFrom(data.carriedFrom);
  if (!sourceId) return null;
  const target = modelMergeTuple(data);
  if (!validMergeApprovalTuple(target) || target.journalAttempt === undefined)
    return null;
  const row = db
    .query<{ data: string }>(
      `SELECT source.data FROM events source JOIN events carried
       ON carried.subject_id = source.subject_id AND carried.subject_kind = 'task'
       AND carried.rowid > source.rowid
     WHERE source.id = ? AND carried.id = ? AND source.subject_id = ?
       AND source.subject_kind = 'task' AND source.kind = ?
       AND EXISTS (
         SELECT 1 FROM events rebase WHERE rebase.subject_kind = 'task'
           AND rebase.subject_id = source.subject_id AND rebase.kind = 'task.base-updated'
           AND rebase.rowid BETWEEN source.rowid + 1 AND carried.rowid - 1
           AND json_extract(rebase.data, '$.carryApprovalId') = source.id
           AND json_extract(rebase.data, '$.previousBase') = json_extract(source.data, '$.base')
           AND json_extract(rebase.data, '$.base') = ?
           AND json_extract(rebase.data, '$.head') = ?
           AND json_extract(rebase.data, '$.journalAttempt') = ?
       )`,
    )
    .get(
      sourceId,
      id,
      taskId,
      kind === "rule" ? "task.rule-approval" : "task.operator-action",
      target.base,
      target.head,
      target.journalAttempt,
    );
  const source = row && storedJsonObject(row.data);
  if (!source) return null;
  const tuple = modelMergeTuple(source);
  if (
    !validMergeApprovalTuple(tuple) ||
    typeof source.patchId !== "string" ||
    !source.patchId ||
    source.patchId !== data.patchId ||
    tuple.prNumber !== target.prNumber ||
    tuple.checkVersion !== target.checkVersion ||
    tuple.reviewRulesVersion !== target.reviewRulesVersion ||
    tuple.journalAttempt === undefined ||
    tuple.journalAttempt + 1 !== target.journalAttempt
  )
    return null;
  const answerer = storedObject(source.answerer);
  const validDecision =
    kind === "rule"
      ? answerer?.kind === "rule" &&
        answerer.rule === "ai-tier" &&
        readV2ApprovalReviewRun(source.aiReviewRunId) === data.aiReviewRunId &&
        source.goalAutoMergeRevision === data.goalAutoMergeRevision
      : humanReviewApprovalRecorded(
          approvalText(source.action) ?? "",
          approvalText(answerer?.kind) ?? "",
          approvalText(source.origin) ?? "",
        );
  return validDecision ? { id: sourceId, data: source, tuple } : null;
}

type ReviewDecision = NonNullable<ReturnType<typeof v2LatestReviewDecision>>;

function humanApprovalHasCarry(data: RecordedReviewDecision) {
  return (
    storedObject(data.answerer)?.carried !== undefined ||
    data.carriedFrom !== undefined
  );
}

function v2HumanApprovalCarryVerified(
  db: Connection,
  taskId: string,
  approval: ReviewDecision,
) {
  if (approval.kind !== "human") return true;
  let current: Pick<ReviewDecision, "id" | "data"> = approval;
  while (humanApprovalHasCarry(current.data)) {
    const marker = storedObject(current.data.answerer)?.carried;
    if (marker !== undefined && marker !== true) return false;
    const source = v2ApprovalCarrySource(db, taskId, current, "human");
    if (!source || source.data.origin !== current.data.origin) return false;
    // 承認だけを引き継ぐ場合もある。マージ許可の参照があれば、その記録も照合する。
    const carriedAuthorization = db
      .query<{ id: string }>(
        `SELECT id FROM events WHERE subject_id = ? AND subject_kind = 'task'
           AND kind = 'task.merge-authorized'
           AND json_extract(data, '$.approvalId') = ?
           AND json_extract(data, '$.carriedFrom') IS NOT NULL
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(taskId, current.id);
    if (
      carriedAuthorization &&
      !readV2HumanMergeAuthorization(db, taskId, current, carriedAuthorization)
    )
      return false;
    current = source;
  }
  return true;
}

export function v2UnverifiedHumanApprovalCarry(db: Connection, taskId: string) {
  const approval = v2LatestReviewDecision(db, taskId);
  return approval?.data.action === "approve" &&
    storedObject(approval.data.answerer)?.kind === "human" &&
    !v2HumanApprovalCarryVerified(db, taskId, approval)
    ? approval
    : null;
}

export { carrySourceUnverified } from "./review-reasons.ts";

export function v2CarrySourceRequiresHumanReview(
  db: Connection,
  state: V2Task,
) {
  // 無効化の記録はその組に結び付く。再承認の要求は候補が変わっても残す。
  return !!db
    .query(
      `SELECT 1 FROM events invalidated
       WHERE invalidated.subject_id = ?1 AND invalidated.subject_kind = 'task'
         AND invalidated.kind = 'task.approval-invalidated'
         AND json_extract(invalidated.data, '$.reason') = ?2
         AND NOT EXISTS (
           SELECT 1 FROM events approval JOIN events approved
             ON approved.subject_id = approval.subject_id
             AND approved.subject_kind = 'task' AND approved.kind = 'task.stage-changed'
             AND approved.rowid > approval.rowid
             AND json_extract(approved.data, '$.reason') = 'operator-approve'
             AND json_extract(approved.data, '$.to') = 'merge-queue'
             AND json_extract(approved.data, '$.revision') = json_extract(approval.data, '$.revision') + 1
             AND json_extract(approved.data, '$.base') = json_extract(approval.data, '$.base')
             AND json_extract(approved.data, '$.candidate') = json_extract(approval.data, '$.head')
             AND json_extract(approved.data, '$.prNumber') = json_extract(approval.data, '$.prNumber')
             AND json_extract(approved.data, '$.attempt') = json_extract(approval.data, '$.journalAttempt')
           WHERE approval.subject_id = invalidated.subject_id AND approval.subject_kind = 'task'
             AND approval.kind = 'task.operator-action' AND approval.rowid > invalidated.rowid
             AND json_extract(approval.data, '$.action') = 'approve'
             AND json_extract(approval.data, '$.answerer.kind') = 'human'
             AND json_extract(approval.data, '$.origin') IN ('cli', 'operator-ui')
             AND json_type(approval.data, '$.answerer.carried') IS NULL
             AND json_type(approval.data, '$.carriedFrom') IS NULL
         )
       LIMIT 1`,
    )
    .get(state.taskId, carrySourceUnverified);
}

// レビューは、引き継ぎ元をたどって最初に承認された候補に照合する。
export function v2CarriedRuleReviewTuple(
  db: Connection,
  taskId: string,
  approval: { id: string; data: RecordedReviewDecision },
) {
  let source = v2ApprovalCarrySource(db, taskId, approval, "rule");
  while (source) {
    if (source.data.carriedFrom === undefined) return source.tuple;
    source = v2ApprovalCarrySource(db, taskId, source, "rule");
  }
  return null;
}

export function v2MergeApproval(
  db: Connection,
  state: V2Task,
  versions: MergeVersions,
  observedRuleApprovalId?: string,
) {
  const approval = v2LatestReviewDecision(db, state.taskId);
  if (!approval) return null;
  if (v2CarrySourceRequiresHumanReview(db, state)) return null;
  if (!v2HumanApprovalCarryVerified(db, state.taskId, approval)) return null;
  const id = makeMergeApprovalId(approval.id);
  if (!id.ok) return null;
  const { data } = approval;
  const savedAnswerer = storedObject(data.answerer);
  const answerer = approvalText(savedAnswerer?.kind) ?? "";
  const approvedRevision = safeTime(data.goalAutoMergeRevision);
  const goalRevision = safeTime(versions.goalAutoMerge?.revision);
  const rejected = checkBindMergeApprovalMergeApprovalGateRequires(
    { id: id.value, state: "Pending" },
    {
      stage: state.stage,
      checksCurrent: v2ChecksCurrent(db, state, versions),
      approved: modelMergeTuple(data),
      current: modelMergeTuple(
        v2MergeTuple(state, versions.reviewRulesVersion),
      ),
      decision:
        approval.kind === "rule"
          ? {
              kind: "Rule",
              answerer,
              rule: approvalText(savedAnswerer?.rule) ?? "",
              approvalId: approval.id,
              aiReviewRunId: readV2ApprovalReviewRun(data.aiReviewRunId) ?? "",
              ...(approvedRevision !== undefined && {
                goalRevision: approvedRevision,
              }),
            }
          : {
              kind: "Human",
              answerer,
              action: approvalText(data.action) ?? "",
              origin: approvalText(data.origin) ?? "",
            },
      policy: {
        tier: versions.tierRule?.mode ?? "",
        humanPathPolicyUnavailable: Boolean(
          versions.humanPathPolicyUnavailable,
        ),
        hadCollisions: state.collisions > 0,
        goalMergeMethod: approvalText(versions.goalAutoMerge?.method) ?? "",
        ...(goalRevision !== undefined && { goalRevision }),
        ...(observedRuleApprovalId !== undefined && { observedRuleApprovalId }),
      },
    },
  );
  const {
    base,
    head,
    checkVersion,
    reviewRulesVersion,
    prNumber,
    journalAttempt,
  } = data;
  return rejected === undefined &&
    (base === null || typeof base === "string") &&
    (head === null || typeof head === "string") &&
    (checkVersion === null || typeof checkVersion === "string") &&
    typeof reviewRulesVersion === "string" &&
    (prNumber === null || typeof prNumber === "number") &&
    typeof journalAttempt === "number"
    ? {
        ...approval,
        data: {
          ...data,
          base,
          head,
          checkVersion,
          reviewRulesVersion,
          prNumber,
          journalAttempt,
        },
      }
    : null;
}

function reviewTierCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validReviewTierBinding(saved: Record<string, unknown>) {
  const {
    head,
    base,
    journalAttempt,
    reviewRulesVersion,
    goalAutoMergeRevision,
    checkConfigVersion,
    checkVersion,
    checksCurrent,
  } = saved;
  if (
    typeof head !== "string" ||
    typeof base !== "string" ||
    !reviewTierCount(journalAttempt) ||
    typeof reviewRulesVersion !== "string" ||
    !reviewTierCount(goalAutoMergeRevision) ||
    (checkConfigVersion !== null && typeof checkConfigVersion !== "string") ||
    (checkVersion !== null && typeof checkVersion !== "string") ||
    typeof checksCurrent !== "boolean"
  )
    return false;
  return true;
}

function malformedReviewTier(marked = false): {
  review: ReviewTier;
  malformed: true;
  marked?: true;
} {
  return {
    malformed: true,
    ...(marked && { marked: true }),
    review: {
      tier: "human",
      reasons: [reviewTierReasonsInvalid],
      paths: [],
      outsidePredicted: 0,
      outsidePredictedPaths: [],
    },
  };
}

export function v2ReviewTierEvidence(
  db: Connection,
  state: V2Task,
  versions: MergeVersions & { pinnedChecks?: { configVersion: string } },
): { review: ReviewTier; malformed: boolean; marked?: boolean } | null {
  const taskEvents = `FROM events WHERE subject_id = ?1 AND subject_kind = 'task'
    AND kind = 'task.review-tier'`;
  const matchesTuple = `json_extract(data, '$.head') = ?2
    AND json_extract(data, '$.base') = ?3 AND json_extract(data, '$.journalAttempt') = ?4
    AND json_extract(data, '$.reviewRulesVersion') = ?5
    AND json_extract(data, '$.goalAutoMergeRevision') = ?6
    AND json_extract(data, '$.checkConfigVersion') IS ?7
    AND json_extract(data, '$.checkVersion') IS ?8
    AND json_extract(data, '$.checksCurrent') = ?9`;
  const args = [
    state.taskId,
    state.candidateCommit,
    state.baseMainCommit,
    state.journalAttempt,
    versions.reviewRulesVersion,
    versions.goalAutoMerge?.revision ?? 0,
    versions.pinnedChecks?.configVersion ?? null,
    state.checkDigest,
    Number(v2ChecksCurrent(db, state, versions)),
  ] as const;
  const latest = db
    .query<{ data: string; matchesTuple: number | null }>(
      `SELECT data, (${matchesTuple}) AS matchesTuple
       ${taskEvents} ORDER BY rowid DESC LIMIT 1`,
    )
    .get(...args);
  if (!latest) return null;

  // A broken binding must not hide the newest record behind an older match.
  let saved = storedJsonObject(latest.data);
  // Preserve the marker when repairing the latest record's binding as well.
  if (!saved || !validReviewTierBinding(saved))
    return malformedReviewTier(saved?.malformedReasons === true);
  if (!latest.matchesTuple) {
    const matching = db
      .query<{ data: string }>(
        `SELECT data ${taskEvents} AND (${matchesTuple}) ORDER BY rowid DESC LIMIT 1`,
      )
      .get(...args);
    if (!matching) return null;
    saved = storedJsonObject(matching.data);
    if (!saved || !validReviewTierBinding(saved))
      return malformedReviewTier(saved?.malformedReasons === true);
  }
  const {
    tier,
    reasons,
    paths,
    outsidePredicted,
    outsidePredictedPaths,
    changedFiles,
    changedLines,
    prNumber,
    malformedReasons,
  } = saved;
  if (
    (tier !== "ai" && tier !== "human") ||
    !Array.isArray(reasons) ||
    reasons.length > REVIEW_TIER_REASON_LIMIT ||
    new Set(reasons).size !== reasons.length ||
    !reasons.every(knownReviewTierReason) ||
    !storedStrings(paths) ||
    paths.length > REVIEW_TIER_PATH_LIMIT ||
    !paths.every(plainText) ||
    !reviewTierCount(outsidePredicted) ||
    !storedStrings(outsidePredictedPaths) ||
    (changedFiles !== undefined && !reviewTierCount(changedFiles)) ||
    (changedLines !== undefined && !reviewTierCount(changedLines)) ||
    (prNumber !== null && !reviewTierCount(prNumber)) ||
    (malformedReasons !== undefined && typeof malformedReasons !== "boolean")
  )
    return malformedReviewTier(malformedReasons === true);
  return {
    malformed: false,
    review: {
      tier,
      reasons,
      paths,
      outsidePredicted,
      outsidePredictedPaths,
      ...(changedFiles !== undefined && { changedFiles }),
      ...(changedLines !== undefined && { changedLines }),
    },
  };
}

function v2RebaseApprovalEvidence(db: Connection, state: V2Task) {
  return db
    .query<{ approvalId: string | null; humanApproval: number | null }>(
      `SELECT json_extract(data, '$.carryApprovalId') AS approvalId,
        json_extract(data, '$.humanApproval') AS humanApproval
    FROM events WHERE subject_id = ? AND kind = 'task.base-updated'
      AND json_extract(data, '$.base') = ? AND json_extract(data, '$.head') = ?
      AND json_extract(data, '$.journalAttempt') = ?
    ORDER BY rowid DESC LIMIT 1`,
    )
    .get(
      state.taskId,
      state.baseMainCommit,
      state.candidateCommit,
      state.journalAttempt,
    );
}

export function v2RebaseRequiresHumanReview(db: Connection, state: V2Task) {
  return v2RebaseApprovalEvidence(db, state)?.humanApproval === 1;
}

export function v2RebaseMustKeepHumanReview(db: Connection, state: V2Task) {
  if (
    v2RebaseRequiresHumanReview(db, state) ||
    v2CarrySourceRequiresHumanReview(db, state)
  )
    return true;
  if (state.stage !== "merge-queue") return false;
  const row = latestReviewDecisionRow(db, state.taskId);
  if (!row || row.kind === "task.rule-approval") return false;
  // Read the saved decision before discarding fields that cannot bind an
  // approval. Even that evidence can require another human review.
  const saved = storedJsonObject(row.data);
  return (
    saved?.action === "approve" &&
    storedObject(saved.answerer)?.kind === "human" &&
    saved.base === state.baseMainCommit &&
    saved.head === state.candidateCommit &&
    saved.prNumber === state.prNumber &&
    saved.journalAttempt === state.journalAttempt
  );
}

export function v2RebaseApprovalSource(db: Connection, state: V2Task) {
  const row = v2RebaseApprovalEvidence(db, state);
  if (!row?.approvalId) return null;
  const approval = v2LatestReviewDecision(db, state.taskId);
  if (
    approval?.id !== row.approvalId ||
    !validMergeApprovalTuple(modelMergeTuple(approval.data))
  )
    return null;
  const { action, origin, humanReasons, patchId } = approval.data;
  const aiReviewRunId = readV2ApprovalReviewRun(approval.data.aiReviewRunId);
  if (
    aiReviewRunId === null ||
    (patchId !== undefined && typeof patchId !== "string")
  )
    return null;
  const data = { ...approval.data, aiReviewRunId, patchId };
  if (approval.kind === "rule")
    return { ...approval, kind: "rule" as const, data };
  if (!v2HumanApprovalCarryVerified(db, state.taskId, approval)) return null;
  const answerer = storedObject(data.answerer);
  return humanReviewApprovalRecorded(
    approvalText(action) ?? "",
    approvalText(answerer?.kind) ?? "",
    approvalText(origin) ?? "",
  ) && storedStrings(humanReasons)
    ? {
        ...approval,
        kind: "human" as const,
        data: { ...data, humanReasons },
      }
    : null;
}

export function v2MergeTuple(state: V2Task, reviewRulesVersion: string) {
  return {
    base: state.baseMainCommit,
    head: state.candidateCommit,
    checkVersion: state.checkDigest,
    reviewRulesVersion,
    prNumber: state.prNumber,
    journalAttempt: state.journalAttempt,
  };
}

export function v2HumanMergeAuthorization(
  db: Connection,
  taskId: string,
  approval: { id: string; data: RecordedReviewDecision },
) {
  return readV2HumanMergeAuthorization(db, taskId, approval);
}

type HumanMergeAuthorization = {
  id: string;
  method: "squash" | "merge";
  origin: "cli" | "operator-ui";
  reviewDigest: unknown;
  carriedFrom: MergeApprovalId | null;
};

function readV2HumanMergeAuthorization(
  db: Connection,
  taskId: string,
  approval: { id: string; data: RecordedReviewDecision },
  reference?: { id: string; before?: number },
): HumanMergeAuthorization | null {
  const { data: tuple } = approval;
  const {
    base,
    head,
    prNumber,
    journalAttempt,
    checkVersion,
    reviewRulesVersion,
  } = tuple;
  if (
    (base !== null && typeof base !== "string") ||
    (head !== null && typeof head !== "string") ||
    (prNumber !== null && typeof prNumber !== "number") ||
    typeof journalAttempt !== "number" ||
    (checkVersion !== null && typeof checkVersion !== "string") ||
    typeof reviewRulesVersion !== "string"
  )
    return null;
  const row = db
    .query<{
      id: string;
      position: number;
      method: unknown;
      reviewDigest: unknown;
      origin: unknown;
      carriedFrom: unknown;
    }>(
      `SELECT id, rowid AS position, json_extract(data, '$.method') AS method,
        json_extract(data, '$.origin') AS origin,
        json_extract(data, '$.reviewDigest') AS reviewDigest,
        json_extract(data, '$.carriedFrom') AS carriedFrom
      FROM events WHERE subject_id = ? AND subject_kind = 'task' AND kind = 'task.merge-authorized'
        AND json_extract(data, '$.answerer.kind') = 'human'
        AND json_extract(data, '$.origin') IN ('cli', 'operator-ui')
        AND json_extract(data, '$.approvalId') = ?
        AND json_extract(data, '$.method') IN ('squash', 'merge')
        AND json_extract(data, '$.tuple.base') = ?
        AND json_extract(data, '$.tuple.head') = ?
        AND json_extract(data, '$.tuple.prNumber') = ?
        AND json_extract(data, '$.tuple.journalAttempt') = ?
        AND json_extract(data, '$.tuple.checkVersion') = ?
        AND json_extract(data, '$.tuple.reviewRulesVersion') = ?
        AND (? IS NULL OR id = ?) AND (? IS NULL OR rowid < ?)
      ORDER BY rowid DESC LIMIT 1`,
    )
    .get(
      taskId,
      approval.id,
      base,
      head,
      prNumber,
      journalAttempt,
      checkVersion,
      reviewRulesVersion,
      reference?.id ?? null,
      reference?.id ?? null,
      reference?.before ?? null,
      reference?.before ?? null,
    );
  if (!row) return null;
  const { id, method, origin, reviewDigest } = row;
  const carriedFrom: HumanMergeAuthorization["carriedFrom"] | undefined =
    row.carriedFrom === null ? null : readV2CarriedFrom(row.carriedFrom);
  if (
    !isTaskMergeMethod(method) ||
    (origin !== "cli" && origin !== "operator-ui") ||
    carriedFrom === undefined
  )
    return null;
  if (carriedFrom !== null) {
    const source = v2ApprovalCarrySource(db, taskId, approval, "human");
    const authorization =
      source &&
      readV2HumanMergeAuthorization(db, taskId, source, {
        id: carriedFrom,
        before: row.position,
      });
    if (
      !authorization ||
      authorization.method !== method ||
      authorization.origin !== origin ||
      authorization.reviewDigest !== reviewDigest
    )
      return null;
  }
  return { id, method, origin, reviewDigest, carriedFrom };
}

export function v2MergeAuthorization(
  db: Connection,
  state: V2Task,
  versions: Parameters<typeof v2MergeApproval>[2],
  approval = v2MergeApproval(db, state, versions),
  humanOnly = false,
) {
  if (!approval) return null;
  if (v2CarrySourceRequiresHumanReview(db, state)) return null;
  if (!v2HumanApprovalCarryVerified(db, state.taskId, approval)) return null;
  const human = v2HumanMergeAuthorization(db, state.taskId, approval);
  if (human)
    return {
      ...human,
      trigger:
        human.carriedFrom === null
          ? ("human" as const)
          : ("carried-human" as const),
    };
  if (
    !automaticMergeAuthorized(
      humanOnly,
      approvalText(versions.goalAutoMerge?.method),
      safeTime(versions.goalAutoMerge?.revision),
    )
  )
    return null;
  const setting = versions.goalAutoMerge;
  if (!setting || !isTaskMergeMethod(setting.method)) return null;
  const { revision, method } = setting;
  const trigger =
    approval.kind === "rule" ? ("rule" as const) : ("goal-auto-merge" as const);
  return {
    id: `${trigger}:${approval.id}:${revision}`,
    method,
    trigger,
    goalAutoMergeRevision: revision,
  };
}

export function v2RejectedMergeMethod(
  db: Connection,
  taskId: string,
  authorizationId: string,
) {
  return !!db
    .query(
      `SELECT 1 FROM events WHERE subject_id = ?
    AND kind = 'task.publish-result' AND json_extract(data, '$.step') = 'merge'
    AND json_extract(data, '$.authorizationId') = ?
    AND json_extract(data, '$.reason') = 'publish-merge-method-not-allowed'`,
    )
    .get(taskId, authorizationId);
}

type V2MergeIntent = {
  operationId: string;
  destination: PublishDestination;
  head: string;
  base: string;
  number: number;
  method: TaskMergeMethod;
  approvalId?: string;
  goalAutoMergeRevision?: number;
};

// Both the publisher and the fence use the latest result for an operation.
// A success can arrive after an operator transition abandoned the local intent.
const latestMergeResult = `LEFT JOIN events r ON r.rowid = (
  SELECT max(result.rowid) FROM events result
  WHERE result.subject_id = e.subject_id AND result.kind = 'task.publish-result'
    AND result.rowid > e.rowid
    AND json_extract(result.data, '$.operationId') = json_extract(e.data, '$.operationId')
)`;
const unresolvedMergeResult = `(r.rowid IS NULL OR json_extract(r.data, '$.accepted') = 1)`;

export const hasV2UnresolvedMergeIntent = (taskId: string) => `EXISTS (
  SELECT 1 FROM events e ${latestMergeResult}
  WHERE e.subject_id = ${taskId} AND e.kind = 'task.publish-authorized'
    AND json_extract(e.data, '$.step') = 'merge' AND ${unresolvedMergeResult}
)`;

export function v2UnresolvedMergeIntents(db: Connection, taskId: string) {
  const rows = db
    .query<{ data: string; at: string; acceptedAt: string | null }>(
      `SELECT e.data, e.at, CASE WHEN json_extract(r.data, '$.accepted') = 1 THEN r.at END AS acceptedAt
       FROM events e ${latestMergeResult}
       WHERE e.subject_id = ? AND e.kind = 'task.publish-authorized'
         AND json_extract(e.data, '$.step') = 'merge' AND ${unresolvedMergeResult}
       ORDER BY e.rowid DESC`,
    )
    .all(taskId);
  const intents = new Map<
    unknown,
    StoredV2MergeIntent & { at: string; acceptedAt: string | null }
  >();
  for (const { data, at, acceptedAt } of rows) {
    const saved = storedJsonObject(data);
    if (!saved) throw new ContractError();
    const { operationId } = saved;
    if (!intents.has(operationId))
      intents.set(operationId, { ...saved, at, acceptedAt });
  }
  return [...intents.values()];
}

type StoredV2MergeIntent = Partial<Record<keyof V2MergeIntent, unknown>>;

export function recordV2MergeResult(
  audit: WorkflowAudit,
  taskId: string,
  intent: StoredV2MergeIntent,
  evidence: object,
) {
  const { operationId, destination, head, base, number, method } = intent;
  audit.append("task.publish-result", "task", taskId, {
    ...evidence,
    operationId,
    step: "merge",
    destination,
    head,
    base,
    number,
    method,
  });
}

export function v2BaseFenced(
  db: Connection,
  destination: PublishDestination,
  base: string,
  taskId?: string,
) {
  return !!db
    .query(
      `SELECT 1 FROM events e
     WHERE CASE WHEN e.kind = 'task.publish-result' THEN
       json_extract(e.data, '$.destination.repository') = ?1 COLLATE NOCASE
       AND json_extract(e.data, '$.destination.base') = ?2
       AND json_extract(e.data, '$.step') IN ('merge', 'observe-merge')
       AND json_extract(e.data, '$.mergeBase') = ?3 END
     UNION ALL
     SELECT 1 FROM events e ${latestMergeResult}
     WHERE CASE WHEN e.kind = 'task.publish-authorized' THEN
       json_extract(e.data, '$.destination.repository') = ?1 COLLATE NOCASE
       AND json_extract(e.data, '$.destination.base') = ?2
       AND json_extract(e.data, '$.step') = 'merge'
       AND json_extract(e.data, '$.base') = ?3 END
       AND e.subject_id IS NOT ?4
       AND ${unresolvedMergeResult}
       AND EXISTS (
         SELECT 1 FROM task_stages s WHERE s.task_id = e.subject_id
           AND s.stage NOT IN (${terminalStageList})
       )
     LIMIT 1`,
    )
    .get(destination.repository, destination.base, base, taskId ?? null);
}

export const cleanRebasePriorityThreshold = 3;

const collisionRebuildEvidence = new Map<string, CollisionRebuildEvidence>([
  ["task.operator-action", "Requested"],
  ["task.collision-rebuild-carried", "Carried"],
  ["task.base-updated", "BasePinned"],
]);

// Bind the request to its current attempt until the Conductor pins a fresh base.
export function v2CollisionRebuildPending(
  db: Connection,
  state: Pick<V2Task, "stage" | "taskId" | "journalAttempt">,
) {
  const event = db
    .query<{ kind: string }>(
      `SELECT kind FROM events WHERE subject_kind = 'task' AND subject_id = ?1
        AND CASE WHEN (
          (kind = 'task.operator-action' AND json_extract(data, '$.action') = 'rebuild') OR
          kind = 'task.collision-rebuild-carried' OR
          (kind = 'task.base-updated' AND json_extract(data, '$.rebuild') = 1)
        ) THEN json_extract(data, '$.journalAttempt') = ?2 END
        ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId, state.journalAttempt);
  const latest = (event && collisionRebuildEvidence.get(event.kind)) ?? "None";
  return collisionRebuildPending(state.stage === "implement", latest);
}

// Before base-updated included the source stage, the next stage transition
// (written in the same transaction) recorded it in "from".
export const v2RebaseSourceStage = `coalesce(json_extract(rebase.data, '$.stage'), (
  SELECT json_extract(transition.data, '$.from') FROM events transition
  WHERE transition.subject_id = rebase.subject_id AND transition.rowid > rebase.rowid
    AND transition.kind = 'task.stage-changed'
  ORDER BY transition.rowid LIMIT 1
))`;

export function v2CleanRebaseReruns(db: Connection, taskId: string) {
  return db
    .query<{ count: number }>(
      `SELECT count(*) AS count FROM events rebase WHERE subject_id = ?1 AND kind = 'task.base-updated'
        AND json_extract(data, '$.head') IS NOT NULL AND ${v2RebaseSourceStage} = 'merge-queue'
        AND rowid > coalesce((
          SELECT max(rowid) FROM events WHERE subject_id = ?1 AND (
            (kind = 'task.stage-changed' AND json_extract(data, '$.to') = 'implement')
            OR (kind = 'task.operator-action' AND json_extract(data, '$.action') = 'resume')
          )), 0)`,
    )
    .get(taskId)!.count;
}

export type V2AlreadyApplied = {
  id: string;
  onto: string;
  result: "empty" | "already-applied";
  legacy: boolean;
};

export function v2AlreadyApplied(
  db: Connection,
  taskId: string,
): V2AlreadyApplied | null {
  const row = db
    .query<{
      id: string;
      onto: string | null;
      result: V2AlreadyApplied["result"];
      legacy: number;
    }>(
      `SELECT id, json_extract(data, '$.onto') AS onto,
          json_type(data, '$.result') IS NULL AS legacy,
          coalesce(json_extract(data, '$.result'),
            CASE WHEN json_type(data, '$.patchIdBefore') = 'null' THEN 'empty' ELSE 'already-applied' END
          ) AS result
       FROM events WHERE subject_id = ?
         AND (kind IN ('task.already-applied', 'task.already-applied-invalidated')
           OR (kind = 'task.operator-action' AND json_extract(data, '$.action') = 'withdraw'))
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(taskId);
  return row?.onto
    ? { id: row.id, onto: row.onto, result: row.result, legacy: !!row.legacy }
    : null;
}

export function v2MergeCommitPending(
  db: Connection,
  taskId: string,
  number: number | null,
) {
  return db
    .query<{
      at: string;
      deadline: number;
      number: number;
      prUrl: string | null;
    }>(
      `SELECT at, json_extract(data, '$.deadline') AS deadline,
         json_extract(data, '$.number') AS number, json_extract(data, '$.prUrl') AS prUrl
       FROM events
       WHERE subject_id = ? AND kind = 'task.merge-commit-pending'
         AND (?2 IS NULL OR json_extract(data, '$.number') = ?2)
         AND NOT EXISTS (
           SELECT 1 FROM events r WHERE r.subject_id = events.subject_id
             AND r.kind = 'task.publish-result' AND r.rowid > events.rowid
             AND json_extract(r.data, '$.step') = 'observe-merge'
             AND json_extract(r.data, '$.number') = json_extract(events.data, '$.number')
         )
       ORDER BY rowid LIMIT 1`,
    )
    .get(taskId, number);
}

export function v2MergeWait(
  db: Connection,
  state: Pick<V2Task, "taskId" | "revision">,
  activeOnly = true,
) {
  return db
    .query<{ at: string; deadline: string; reason: string }>(
      `SELECT at, json_extract(data, '$.deadline') AS deadline,
        json_extract(data, '$.reason') AS reason FROM events e
      WHERE subject_id = ? AND kind = 'task.merge-wait'
        AND json_extract(data, '$.revision') = ?
        AND (? = 0 OR NOT EXISTS (SELECT 1 FROM events p WHERE p.subject_id = e.subject_id
          AND p.kind = 'task.merge-precheck' AND p.rowid > e.rowid
          AND json_extract(p.data, '$.matched') = 1))
      ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId, state.revision, Number(activeOnly));
}

export function recordV2FailedMergePrecheck(
  db: Connection,
  audit: WorkflowAudit,
  state: V2Task,
  reason: string,
) {
  const recorded = db
    .query(
      `SELECT 1 FROM events WHERE subject_id = ?
    AND kind = 'task.merge-precheck'
    AND json_extract(data, '$.revision') = ?
    AND json_extract(data, '$.reason') = ?
    AND json_extract(data, '$.matched') = 0`,
    )
    .get(state.taskId, state.revision, reason);
  if (!recorded)
    audit.append("task.merge-precheck", "task", state.taskId, {
      revision: state.revision,
      matched: false,
      reason,
    });
}

export function v2MergePrecheck(
  db: Connection,
  taskId: string,
  decisive?: { revision: number; authorizationId: string },
) {
  return db
    .query<{
      at: string;
      matched: number;
      reason: string | null;
      remoteEnforcement: BaseEnforcement | null;
      revision: number | null;
      authorizationId: string | null;
    }>(
      `SELECT at, json_extract(data, '$.matched') AS matched,
        json_extract(data, '$.revision') AS revision,
        json_extract(data, '$.authorizationId') AS authorizationId,
        json_extract(data, '$.reason') AS reason,
        json_extract(data, '$.remoteEnforcement') AS remoteEnforcement
      FROM events WHERE subject_id = ? AND kind = 'task.merge-precheck'
      AND (?2 IS NULL OR (
        json_extract(data, '$.revision') = ?2
        AND json_extract(data, '$.authorizationId') = ?3
      ))
      ORDER BY rowid DESC LIMIT 1`,
    )
    .get(taskId, decisive?.revision ?? null, decisive?.authorizationId ?? null);
}

// 拒否した段階記録は開始候補から外す。実行が残る間だけ別に枠を数える。
function firstV2Tasks() {
  return `
    WITH slots AS MATERIALIZED (
      SELECT task_id, goal_id, stage, hold_reason, base_main_commit, updated_at,
        ${releasedV2Slot("task_id")} AS released,
        (SELECT min(rowid) FROM events WHERE subject_kind = 'task'
          AND subject_id = task_id AND kind = 'task.stage-changed') AS registered
      FROM task_stages WHERE stage NOT IN (${terminalStageList})
        AND NOT ${v2StageRecordRejected("task_stages.task_id", "task_stages.revision")}
    )
    SELECT s.task_id AS taskId FROM slots AS s
    JOIN tasks AS t ON t.id = s.task_id
    JOIN goals AS g ON g.id = s.goal_id AND g.id = t.goal_id
    JOIN goal_workflows AS w ON w.goal_id = g.id AND w.workflow = 'v2'
    WHERE ${activeGoalStatusSql("g.status")} AND t.status = 'registered'
      AND NOT ${v2GoalDiscardAuthorized("g.id")}
      AND ((s.base_main_commit IS NOT NULL AND s.released IS NULL) OR ((
        SELECT COUNT(*) FROM slots AS sibling
        WHERE sibling.goal_id = s.goal_id
          AND sibling.hold_reason IS NOT 'executor-question'
          AND sibling.task_id <> s.task_id
          AND ((sibling.base_main_commit IS NOT NULL AND sibling.released IS NULL)
            OR coalesce(sibling.released, sibling.registered) <
               coalesce(s.released, s.registered))
      ) + (
        SELECT COUNT(*) FROM task_stages AS quarantined
        WHERE quarantined.goal_id = s.goal_id
          AND EXISTS (
            SELECT 1 FROM executions AS e WHERE e.task_id = quarantined.task_id
              AND e.status IN ('queued', 'running')
          )
          AND ${v2StageRecordRejected("quarantined.task_id", "quarantined.revision")}
      )) < ?)
      AND NOT EXISTS (
        SELECT 1 FROM executions AS e WHERE e.task_id = s.task_id
          AND e.status IN ('queued', 'running') AND e.mode <> 'advisory-check'
      )`;
}

const runnableV2Stage = `s.stage IN (${runnableStageList}) AND s.hold_reason IS NULL`;

export function startableV2TaskIds(
  db: Connection,
  maxActiveTasksPerGoal: number,
) {
  return db
    .query<{ taskId: string }>(
      `${firstV2Tasks()} AND ${runnableV2Stage}
        ORDER BY coalesce(s.released, s.registered), t.rowid`,
    )
    .all(maxActiveTasksPerGoal);
}

export function isStartableV2Task(
  db: Connection,
  taskId: string,
  maxActiveTasksPerGoal: number,
) {
  return (
    db
      .query(`${firstV2Tasks()} AND ${runnableV2Stage} AND s.task_id = ?`)
      .get(maxActiveTasksPerGoal, taskId) !== null
  );
}

type SlotEvent = {
  taskId: string;
  at: string;
  eventOrder: number;
  stage: string | number | null;
  hold: string | number | null;
  base: string | number | null;
  reason: string | number | null;
};

function v2SlotEvents(db: Connection, goalId: string, taskId?: string) {
  return db
    .query<SlotEvent>(
      `SELECT e.subject_id AS taskId, e.at, e.rowid AS eventOrder,
      json_extract(e.data, '$.to') AS stage,
      json_extract(e.data, '$.hold') AS hold,
      json_extract(e.data, '$.base') AS base,
      json_extract(e.data, '$.reason') AS reason
    FROM tasks t JOIN events e ON e.subject_id = t.id AND e.subject_kind = 'task'
    WHERE t.goal_id = ? AND (? IS NULL OR t.id = ?)
      AND e.kind IN ('task.stage-changed', 'task.repair-slot-acquired')
    ORDER BY e.rowid`,
    )
    .all(goalId, taskId ?? null, taskId ?? null);
}

function updateGoalSlot(event: SlotEvent, previous?: GoalSlot): GoalSlot {
  const stage = String(event.stage || "");
  const hasReleaseReason = event.reason === investigatorReleaseSlotReason();
  // 取り直しの記録と、既知の Task の移動先を欠く段階記録は同じ形で読む。
  // 初回は返却理由があれば返却、それ以外は通常の段階記録として読む。
  const change: GoalSlotEvent =
    stage === "" && previous !== undefined
      ? "Reacquired"
      : hasReleaseReason
        ? "Released"
        : "StageRecorded";
  const position = event.eventOrder;
  const releasePosition = goalSlotIsReleased(previous, change)
    ? goalSlotReleasePosition(previous, change, position)
    : undefined;
  return {
    registered: goalSlotRegistrationPosition(previous, position),
    ...(releasePosition !== undefined && { released: releasePosition }),
    taskState: goalSlotTaskState(
      change,
      {
        active: !terminalTaskStage(stage),
        started: event.base !== null,
        question: event.hold === executorQuestionHold(),
      },
      previous,
    ),
  };
}

/** Find the last event that made an unstarted or released Task eligible. */
export function v2GoalSlotReadyEvent(
  db: Connection,
  task: V2Task,
  maxActiveTasksPerGoal: number,
) {
  if (task.baseMainCommit !== null && !v2SlotReleased(db, task.taskId)) return;
  const slots = new Map<string, GoalSlot>();
  let ready = false;
  let since: SlotEvent | undefined;
  for (const event of v2SlotEvents(db, task.goalId)) {
    slots.set(event.taskId, updateGoalSlot(event, slots.get(event.taskId)));
    const candidate = slots.get(task.taskId);
    if (!candidate) continue;
    const position = goalSlotPosition(candidate);
    const ahead = [...slots.entries()].filter(
      ([id, slot]) => id !== task.taskId && countsAheadOf(slot, position),
    ).length;
    const eligible = goalSlotEligible(candidate, ahead, maxActiveTasksPerGoal);
    if (eligible && !ready) since = event;
    ready = eligible;
  }
  return ready ? since : undefined;
}

/** A Pacing target is running while it is started, nonterminal and owns a Goal slot. */
export function v2PacingTargetRelease(
  db: Connection,
  goalId: string,
  taskId: string,
) {
  let slot: GoalSlot | undefined;
  let release: SlotEvent | undefined;
  const running = (value: GoalSlot | undefined) =>
    value !== undefined && holdsGoalSlot(value);
  for (const event of v2SlotEvents(db, goalId, taskId)) {
    const updated = updateGoalSlot(event, slot);
    if (running(slot) && !running(updated)) release = event;
    slot = updated;
  }
  return running(slot) ? undefined : release;
}
export const v2PlanBaseHold = (s: string) =>
  `(${s}.stage = 'plan' AND ${s}.hold_reason = 'base-unavailable')`;

export function retryableV2PlanIds(
  db: Connection,
  before: string,
  maxActiveTasksPerGoal: number,
) {
  return db
    .query<{ taskId: string }>(
      `${firstV2Tasks()}
    AND ${v2PlanBaseHold("s")} AND s.updated_at <= ?
    ORDER BY coalesce(s.released, s.registered), t.rowid`,
    )
    .all(maxActiveTasksPerGoal, before);
}

export function beginV2Stage(
  db: Connection,
  audit: WorkflowAudit,
  taskId: string,
  revision: number,
  maxActiveTasksPerGoal: number,
  splitExecutorVm?: true,
) {
  const task = knownV2Task(db, identifier(taskId), audit);
  if (
    !task ||
    !validateStoredV2TaskStage(db, audit, task) ||
    task.revision !== count(revision)
  )
    return false;
  const goal = readGoalStatus(db, task.goalId);
  if (goal && !validateStoredGoalStatus(db, audit, task.goalId, goal.status))
    return false;
  if (!isStartableV2Task(db, taskId, maxActiveTasksPerGoal)) return false;
  audit.append("task.stage-started", "task", taskId, {
    stage: task.stage,
    revision,
    attempt: task.journalAttempt,
    ...(splitExecutorVm && { splitExecutorVm }),
  });
  return true;
}

function auditStage(
  audit: WorkflowAudit,
  from: Stage | null,
  task: V2Task,
  reason: string,
  recoveryWait?: RecordedRecoveryWait,
  stop?: StopReason,
  investigatorOriginalHold?: string,
) {
  const classified =
    stop ??
    recoveryWait?.stop ??
    classifyConductorHold(
      task.holdReason,
      task.stage,
      from,
      Date.parse(audit.at),
    );
  audit.append("task.stage-changed", "task", task.taskId, {
    from,
    to: task.stage,
    revision: task.revision,
    reason,
    ...(task.holdReason !== null && { hold: task.holdReason }),
    ...(classified && { stop: classified }),
    ...(investigatorOriginalHold && { investigatorOriginalHold }),
    ...(recoveryWait && { recoveryWait }),
    roundTrips: task.roundTrips,
    collisions: task.collisions,
    attempt: task.journalAttempt,
    ...(task.baseMainCommit !== null && { base: task.baseMainCommit }),
    ...(task.candidateCommit !== null && { candidate: task.candidateCommit }),
    ...(task.candidateDigest !== null && {
      candidateDigest: task.candidateDigest,
    }),
    ...(task.patchId !== null && { patchId: task.patchId }),
    ...(task.checkDigest !== null && {
      checkDigest: task.checkDigest,
      ...(task.branch !== null && { branch: task.branch }),
    }),
    ...(task.prNumber !== null && { prNumber: task.prNumber }),
  });
}

export function initV2Task(
  db: Connection,
  audit: WorkflowAudit,
  taskId: string,
  goalId: string,
) {
  requireTaskGoal(db, identifier(taskId), identifier(goalId));
  const existing = v2Task(db, taskId);
  if (existing) return existing;
  const task: V2Task = {
    taskId,
    goalId,
    stage: "plan",
    holdReason: null,
    branch: null,
    baseMainCommit: null,
    candidateCommit: null,
    candidateDigest: null,
    patchId: null,
    journalAttempt: 0,
    prNumber: null,
    roundTrips: 0,
    collisions: 0,
    workSessionId: null,
    checkDigest: null,
    revision: 0,
    updatedAt: audit.at,
  };
  if (!validStoredV2TaskStage(task)) throw new ContractError();
  auditStage(audit, null, task, "initialized");
  db.query(
    `INSERT INTO task_stages (task_id, goal_id, stage, updated_at)
       VALUES (?, ?, ?, ?)`,
  ).run(taskId, goalId, task.stage, audit.at);
  return task;
}

export function restartV2CheckChange(state: V2Task): V2TaskChange {
  return {
    stage: "check",
    reason: "check-binding-changed",
    journalAttempt: state.journalAttempt + 1,
    checkDigest: null,
  };
}

export function deferV2GoalWithdrawal(
  db: Connection,
  state: Pick<V2Task, "holdReason" | "taskId">,
) {
  return (
    state.holdReason === "merged-unbound" ||
    v2UnresolvedMergeIntents(db, state.taskId).length > 0
  );
}

export function finalizeV2GoalDiscard(
  db: Connection,
  audit: WorkflowAudit,
  goalId: string,
) {
  const origin = v2GoalDiscardOrigin(db, goalId);
  if (!origin) return;
  for (const { id: runId } of runningTerminalTaskChecks(db, goalId))
    finishCheckRun(db, audit, { runId, status: "interrupted" });
  const goal = readGoalStatus(db, goalId);
  if (goal && !validateStoredGoalStatus(db, audit, goalId, goal.status)) return;
  const lifecycle = goal && restoreGoalLifecycle(goalId, goal.status);
  if (!lifecycle) return;
  const idle = db
    .query(`SELECT 1 FROM goals g WHERE g.id = ? AND ${discardIdle}`)
    .get(goalId);
  const cancelled = goalLifecycle.cancel(lifecycle, {
    authorized: Boolean(origin),
    idle: idle !== null,
  });
  if (!cancelled.ok) return;
  const status = storedGoalStatus(cancelled.value.Cancelled.aggregate.state);
  const { changes } = db
    .query("UPDATE goals SET status = ? WHERE id = ?")
    .run(status, goalId);
  if (changes) {
    const savedOrigin: unknown = JSON.parse(origin);
    audit.append("goal.status", "goal", goalId, {
      status,
      workflow: "v2",
      discarded: true,
      origin: savedOrigin,
    });
  }
}

export function requestV2TaskWithdrawal(
  db: Connection,
  audit: WorkflowAudit,
  state: ReadV2Task,
  reason: "operator-withdraw" | "goal-discard",
) {
  const change = decideStoredTaskFlowChange(
    state,
    taskFlowFromAnyState.requestWithdrawal,
  );
  if (!change || state.stage === undefined) {
    if (v2Task(db, state.taskId)?.revision !== state.revision) return null;
    return recordRejectedTaskHold(db, audit, state, {
      actor: "host",
      route: reason,
    });
  }
  // Goal の一括処理では、書き込み対象から既に壊れた行を除いて兄弟 Task を進める。
  if (
    reason === "goal-discard" &&
    !validateStoredV2TaskStage(
      db,
      { at: audit.at, append: audit.append },
      state,
    )
  )
    return null;
  return transitionV2Task(db, audit, state.taskId, state.revision, {
    ...change,
    reason,
  });
}

export function v2PlannerOverturnBoundaryHeld(
  db: Connection,
  state: Pick<V2Task, "taskId" | "revision" | "holdReason">,
) {
  return (
    state.holdReason !== null &&
    db
      .query(
        `SELECT 1 FROM events WHERE subject_kind = 'task' AND subject_id = ?
         AND kind = 'task.stage-changed' AND json_extract(data, '$.revision') = ?
         AND json_extract(data, '$.reason') = 'planner-overturn-boundary'`,
      )
      .get(state.taskId, state.revision) !== null
  );
}

export function transitionV2Task(
  db: Connection,
  audit: WorkflowAudit,
  taskId: string,
  revision: number,
  change: V2TaskChange,
): V2Task | null {
  const current = knownV2Task(db, identifier(taskId), audit);
  if (
    !current ||
    !validateStoredV2TaskStage(db, audit, current) ||
    current.revision !== count(revision)
  )
    return null;
  // 旧ガードと同じく、上限の判定は変更値の型・範囲の検証に先行する。
  if (
    journalAttemptLimitExceeded(
      current.journalAttempt,
      change.journalAttempt ?? current.journalAttempt,
    )
  ) {
    const limit = decideStoredTaskFlowChange(
      current,
      taskFlowFromAnyState.holdJournalAttemptLimit,
    );
    if (!limit)
      return recordRejectedTaskHold(db, audit, current, {
        actor: "host",
        route: "journal-attempt-limit",
      });
    change = {
      ...limit,
      reason: journalAttemptLimitHold(),
    };
  }
  const {
    reason,
    stage,
    holdReason = current.holdReason,
    branch = current.branch,
    baseMainCommit = current.baseMainCommit,
    candidateCommit = current.candidateCommit,
    candidateDigest = current.candidateDigest,
    patchId = current.patchId,
    journalAttempt = current.journalAttempt,
    prNumber = current.prNumber,
    roundTrips = current.roundTrips,
    collisions = current.collisions,
    workSessionId = current.workSessionId,
    checkDigest = current.checkDigest,
  } = change;
  const task: V2Task = {
    ...current,
    stage,
    holdReason,
    branch,
    baseMainCommit,
    candidateCommit,
    candidateDigest,
    patchId,
    journalAttempt,
    prNumber,
    roundTrips,
    collisions,
    workSessionId,
    checkDigest,
    revision: revision + 1,
    updatedAt: audit.at,
  };
  if (
    terminalTaskStage(current.stage) ||
    typeof reason !== "string" ||
    !validStageChangeReason(reason.length, reason.includes("\0")) ||
    !validStageRecordFields(
      task,
      typeof branch === "string" &&
        !!db
          .query("SELECT 1 FROM task_stages WHERE branch = ? AND task_id <> ?")
          .get(branch, taskId),
    )
  )
    throw new ContractError();
  // A merge intent without a result may already have reached GitHub, and an
  // accepted one may still complete there. Neither is abandoned while the PR
  // can still merge: the publisher settles them from a terminal observation
  // or a fresh read (TaskPublisher #settleUnknownMerges). Once the PR is
  // closed or the Task is terminal, no outstanding request can merge it.
  if (
    (current.stage === "merge-queue" || current.holdReason === "pr-closed") &&
    (stage === "withdrawn" || stage === "done" || holdReason === "pr-closed")
  ) {
    for (const intent of v2UnresolvedMergeIntents(db, taskId)) {
      if (!intent.acceptedAt)
        recordV2MergeResult(audit, taskId, intent, {
          state: "abandoned",
          reason,
        });
    }
  }
  auditStage(
    audit,
    current.stage,
    task,
    reason,
    change.recoveryWait,
    change.stop,
    change.investigatorOriginalHold,
  );
  const { changes } = db
    .query(
      `UPDATE task_stages SET stage = ?, hold_reason = ?, branch = ?, base_main_commit = ?,
    candidate_commit = ?, candidate_digest = ?, patch_id = ?, journal_attempt = ?, pr_number = ?, round_trips = ?,
    collisions = ?, work_session_id = ?, check_digest = ?, revision = revision + 1, updated_at = ?
    WHERE task_id = ? AND revision = ?`,
    )
    .run(
      stage,
      holdReason,
      branch,
      baseMainCommit,
      candidateCommit,
      candidateDigest,
      patchId,
      journalAttempt,
      prNumber,
      roundTrips,
      collisions,
      workSessionId,
      checkDigest,
      audit.at,
      taskId,
      revision,
    );
  if (changes !== 1)
    throw new Error("Stage revision changed during transaction");
  settleRepairOnTransition(
    db,
    audit,
    current,
    task,
    reason,
    change.stop ?? change.recoveryWait?.stop,
  );
  if (goalWorkflow(db, task.goalId) === "v2") {
    const status =
      stage === "done"
        ? "succeeded"
        : stage === "withdrawn"
          ? "cancelled"
          : "registered";
    db.query("UPDATE tasks SET status = ? WHERE id = ? AND status <> ?").run(
      status,
      taskId,
      status,
    );
    if (terminalStages.includes(stage)) {
      appendTerminalTaskNotes(db, audit, task.goalId, taskId);
      finalizeV2GoalDiscard(db, audit, task.goalId);
    }
  }
  return task;
}
