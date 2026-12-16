import type { DecisionAskBackTarget } from "./decision-ask-back.ts";
import { planStallEvents, stallAuditIndex } from "./stall-detection.ts";
import type { StallSettings } from "./stall-settings.ts";
import {
  deferredV2GoalWithdrawals,
  goalExecution,
  interruptedV2GoalChecks,
  recoverableV2GoalDiscards,
  v2GoalDiscardAuthorized,
  v2GoalDiscardOrigin,
  v2GoalDiscardTasks,
} from "./goal-discard-store.ts";
import {
  defaultReviewAutoMerge,
  reviewDiff,
  type ReviewAutoMerge,
  type ReviewTier,
} from "./review-tier.ts";
import {
  consecutiveDiagnosisReplans,
  plannerCreatedTask,
  investigatorOriginalHold,
  replanAuthorized,
  currentV2Diagnosis,
  v2InvestigatorRun,
} from "./investigator-store.ts";
import {
  listRepairDrafts,
  repairOwnsHold,
  type RepairDraftQuery,
} from "./repair-store.ts";
import { DIAGNOSIS_REPLAN_LIMIT, type Diagnosis } from "./investigator.ts";
import { plannerWorkSessionId, WorkSessionStore } from "../work-session.ts";
import {
  answerExecutorQuestion,
  escalateQuestion,
  executorQuestion,
} from "./executor-question.ts";
import { validQuestionAnswerText } from "./question-schema.ts";
import {
  adoptedDecisionRules,
  classifyDecision,
  decisionHistoryIndex,
  decisionSnapshot,
  markReviewCorrectionsSeen,
  recordHumanDecision,
  reviewDecisionCandidate,
  validDecisionDestination,
  type ScopeDecisionTarget,
} from "./decision-history.ts";
import {
  adoptHandoff,
  classifyPlannerDecision,
  handoffSource,
  type GoalNoteProvenance,
} from "./goal-note.ts";
import {
  appendTerminalTaskNotes,
  goalNoteBoundaryHold,
  goalBoundaryHoldRecord,
  goalPlanningSchema,
  goalNoteArchiveSchema,
  GOAL_NOTE_SCAN_LIMIT,
  holdForIncompletePlannerScan,
  idlePlanningGoals,
  latestPlannerInvocation,
  namedDecisionCriteria,
  plannerScanFailures,
  planningState,
  plannerRationale,
  plannerRationaleBlocks,
  plannerRemaining,
  planningTrigger,
  readCompletionEvidence,
  readGoalNote,
  seedGoalNote,
  goalSeedText,
  goalPlannerAskSchema,
  screenGoalNoteWrite,
  writeGoalNote,
  type GoalCompletionEvidence,
} from "./goal-planning-store.ts";
import {
  plannerStructuredAskMismatch,
  plannerStructuredAskSchema,
  type PlannerAnswer,
} from "./planner-answer.ts";
import { matchesAnswer } from "./policy-answer-schema.ts";
import type { Config } from "../config/layers.ts";
import {
  CandidateCheckDeclarationError,
  matchesCheckApprovalBinding,
  type CheckApprovalBinding,
  pinnedCheckConfiguration,
  type CheckConfiguration,
} from "./check-approval.ts";
import { containsCredentialToken } from "../outbound-screen.ts";
import { decide } from "./conductor.ts";
import { BASE_PROTECTED_PATHS, type ResolvedChecks } from "./checks.ts";
import type { NextTaskSource } from "./next-task.ts";
import {
  beginCheckRun,
  deferV2GoalWithdrawal,
  finalizeV2GoalDiscard,
  requestV2TaskWithdrawal,
  saveV2CheckEvidence,
  beginV2Stage,
  finishCheckRun,
  finishV2RecoveryWait,
  resetV2RecoveryBudget,
  v2RecoveryWait,
  v2RecordedRecoveryUsage,
  waitingV2TaskIds,
  goalWorkflow,
  initV2Task,
  isStartableV2Task,
  recordCheckConfiguration,
  recordFootprint,
  recordGoalWorkflow,
  retryableV2PlanIds,
  startableV2TaskIds,
  terminalStageTrigger,
  checkEvidenceSchema,
  taskPacingProposalSchema,
  recordTaskPacingProposal,
  transitionV2Task,
  v2Task,
  v2ChecksCurrent,
  v2CheckGateEvidence,
  v2CheckApprovalRequest,
  type V2Task,
  v2HeldMerge,
  v2LegacyVerificationReviewRules,
  v2MergeApproval,
  v2LatestReviewDecision,
  v2RebaseApprovalSource,
  v2ReviewTierEvidence,
  v2MergeAuthorization,
  v2MergeTuple,
  v2MergeWait,
  v2MergeCommitPending,
  v2AlreadyApplied,
  v2MergePrecheck,
  v2RejectedMergeMethod,
  v2UnresolvedMergeIntents,
  v2PublishReady,
  v2PublishEvidence,
  workflowSchema,
  type V2TaskChange,
  type Workflow,
  type WorkflowAudit,
  v2CheckFeedback,
  MAX_V2_JOURNAL_ATTEMPT,
} from "./workflow-store.ts";
import { buildV2TaskOperatorView } from "./v2-task-operator-view.ts";
import { workflowV1Removed } from "./workflow-runtime.ts";
import { projectWorkflowV1 } from "./workflow-v1-diagnosis.ts";
import {
  runningV2HostCheckError,
  v2TaskActionBlockedByGoalDiscard,
  v2TaskActionDecision,
  v2TaskActionStateError,
  v2TaskCheckRequestMatches,
  type V2TaskAction,
} from "./v2-task-action-rules.ts";
import {
  classifyScopeGrowth,
  scopeStop,
  scopeGrowthReasons,
  type ScopeChange,
  type ScopeGrant,
  type ScopeGrowthFacts,
} from "./scope-growth.ts";
import {
  parseGuestOutputRecord,
  type GuestOutputRecord,
} from "../guest-output-record.ts";
import { matchesTreePaths } from "../workspace-tree.ts";
import {
  isOutputLanguage,
  OUTPUT_LANGUAGES,
  type OutputLanguage,
} from "../output-language.ts";
import { effectTitleIssues } from "./effect-title.ts";
import {
  SIGNAL_ABORT_REASONS,
  TASK_FAILURE_WAIT_REASONS,
  type RecycleReason,
  type SignalAbortReason,
  type TaskFailureSignalBlockReason,
} from "./concierge-recycle.ts";
import {
  SIGNAL_BLOCK_REASONS,
  type ConciergeDraftFailureReason,
  type SignalBlockReason,
} from "./concierge-terminal.ts";
import {
  SCREEN_UNTRUSTED_REASONS,
  type ScreenUntrustedReason,
} from "./terminal-screen.ts";
import {
  MEMORY_CAP,
  MEMORY_SESSION_WRITES,
  MEMORY_STARTUP_BYTES,
  escapeMemoryControls,
  isLifecycleSignalId,
  memoryEntrySources,
  memoryKey,
  memoryLike,
  memoryMatch,
  memoryOrigin,
  memoryPut,
  memorySourcesClean,
  memorySnippet,
  memoryStartupText,
  memoryWriteKey,
  normalizeMemoryText,
  parseMemoryQuery,
  screenMemoryEntries,
  screenMemorySources,
  withheldMemory,
  type MemoryDeletion,
  type MemoryEntry,
  type MemoryOrigin,
  type MemoryReceipt,
  type MemorySearchResult,
  type MemoryStartup,
  type MemoryWithheld,
} from "./memory.ts";
import { ClaudeRunError } from "./claude-errors.ts";
import {
  operatorDeviceSchema,
  type OperatorDeviceEvent,
} from "../operator-ui/push/schema.ts";
import {
  INSTRUCTION_LAYER_CODES,
  INSTRUCTION_LAYER_MAX_BYTES,
  InstructionLayerError,
  validateProjectInstructionText,
  instructionLayersRecord,
  isInstructionLayerCode,
  validInstructionLayersRecord,
  type InstructionLayersRecord,
  type InstructionLayerCode,
} from "../instruction-layers.ts";
import { WORKER_SCOPE_REQUEST_LIMIT } from "../sandbox-runtime.ts";
import {
  validScopeRequestPaths,
  type ScopeRequestEvidence,
} from "./scope-request.ts";
import { localGoalChangedPaths, treePath } from "../git-integration.ts";
import { MAX_REVISIONS } from "../integration-journal.ts";
import { strictSources } from "./proposal-screening.ts";
import {
  CONCIERGE_ACTIONS,
  parseLocalConfigFingerprint,
  type ConciergeActionsLaunch,
  type LocalConfigFingerprint,
  operatorOnlyFailure,
  isConciergeActionGroup,
  normalizeConciergeActionGroups,
  type ConciergeAction,
  type ConciergeActionBasis,
  type ConciergeActionGroup,
} from "./concierge-actions.ts";
import {
  isConciergeRefusalReason,
  type ConciergeRefusalReason,
} from "./concierge-refusals.ts";
import { findSupersedeContradictions } from "./supersede-contradictions.ts";
import type { CheckRunStart } from "./check-runner.ts";
import { matchesHostCheckCarryOver } from "./host-check-carry-over.ts";
import {
  clearV2HostCheck,
  finishV2HostCheck,
  interruptV2HostCheck,
  lapseV2HostChecks,
  matchesV2HostCheckState,
  readV2HostCheckJob,
  readV2HostCheckRequest,
  recordV2HostCheckDecision,
  startV2HostCheck,
  v2HostCheckAuthorization,
  v2HostCheckCarryOverSource,
  type V2HostCheckAnswer,
  type V2HostCheckFinish,
  type V2HostCheckStart,
} from "./v2-host-check-store.ts";
import type { HostCheckOutcome } from "./host-check-run.ts";
import {
  humanReviewDiffUnavailable,
  humanReviewDigest,
  humanReviewMatcher,
  humanReviewReason,
  DEFAULT_HUMAN_REVIEW_PATHS,
  matchDefaultHumanReviewPaths,
  isRepositoryControlPath,
  supersedePathNeedsCaution,
  type HumanReviewReader,
} from "./human-review-paths.ts";
import {
  SCOPE_GROWTH_MODES,
  migrateScopeGrowthSettings,
  scopeGrowthBinding,
  type ScopeGrowthMode,
} from "./scope-growth-settings.ts";
import {
  carryOverPathsLimit,
  validateHostCheckCarryOverDiff,
  validateHostCheckContent,
  type HostCheckContent,
} from "./host-checks.ts";
import {
  githubPullRequestUrl,
  publishDefaults,
  autoMergeMethods,
  isTaskMergeMethod,
  type TaskMergeMethod,
  type AutoMerge,
  type PublishConfig,
  type PublishPullRequest,
} from "../publish/port.ts";
import type {
  GoalPublishRecord,
  PublishAuthorization,
  PublishEventKind,
} from "../publish/journal.ts";
import { mergedHeadDiffers, remoteGoalBranch } from "../publish/journal.ts";
import {
  goalMergeCompletionConfirmation,
  goalPrConfirmation,
  type GoalPrActions,
  type GoalAutoMergeConfirmations,
} from "../publish/protocol.ts";
import {
  summarizePackageDiff,
  type PackageDiff,
  type PackageDiffSummary,
} from "../environments/lock.ts";
import {
  digestPattern,
  type EnvironmentFailure,
} from "../environments/adapter.ts";
import type { Harness } from "../actors.ts";
import { codexFailureActions } from "../codex-exec.ts";
import {
  builtInCredentialMatch,
  builtInCredentialScanner,
  type CredentialScanner,
} from "./credential-scan.ts";
import { environmentDestination, MAX_VM_JOB_SLOTS } from "../config/layers.ts";
import {
  GOAL_POLICIES,
  TASK_POLICIES,
  RULE_GATES,
  POLICY_INVARIANTS,
  resolveDelegation,
  validateDelegationRules,
  type DelegationRule,
  type DiffSize,
  type EffectivePolicy,
  type GoalPolicy,
  type PolicyInvariant,
  type RuleFacts,
  type RuleGate,
  type TaskPolicy,
} from "./delegation.ts";
import type { InboxRow, InboxTaskMerge } from "./inbox.ts";
import {
  operatorInstructionDigest,
  operatorInstructionFile,
} from "../operator-instruction.ts";
import { slowSampleLimit } from "./slow-execution.ts";
import {
  failureHasPaths,
  readPathViolations,
  type PathViolation,
} from "./path-violations.ts";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import {
  targetToolchainProfile,
  type BunProfileName,
  type ProfileName,
} from "../sandbox-profiles.ts";
import {
  ACTOR_KINDS,
  GATES,
  ContractError,
  allowsPath,
  canonicalJson,
  contentDigest,
  fields,
  fitsScope,
  freeze,
  gitCommit,
  goalBranch,
  GoalTextTooLargeError,
  identifier,
  integer,
  mismatchesToolchain,
  oneOf,
  requestedLoosening,
  resolvePolicy,
  scopePath,
  string,
  taskLimitReasons,
  unique,
  validateGoalContent,
  assertGoalTextSize,
  parseStoredGoalContent,
  validateIntegrationContent,
  validatePolicies,
  validateResearchQuestion,
  validateResearchReport,
  validateTaskContent,
  type ActorKind,
  type Gate,
  type PolicyGate,
  type GoalContent,
  type IntegrationContent,
  type Policy,
  type PolicyLayers,
  type PolicySet,
  type ResearchCaller,
  type ResearchReport,
  type TaskContent,
} from "./model.ts";
import { taskContentTooLarge, taskSizeRecord } from "./task-fields.ts";
import {
  goalDependencyCycle,
  pathsOverlap,
  reachableGoals,
} from "./goal-overlap.ts";

import {
  compareTokenBudget,
  emptyTokenUsage,
  readTokenReport,
} from "./token-usage.ts";

export type Operator = { kind: "operator" };
export type Origin =
  | Operator
  | { kind: "host" }
  | {
      kind: "actor";
      actor: ActorKind;
      sessionId?: string;
      executionId?: string;
    };
type HumanDelegate = {
  // "concierge" is written only by the host for an action the operator
  // delegated in local.json (ADR 0004). Callers cannot submit it.
  agent: "claude-code" | "concierge";
  session: string;
  authorization: string;
};
export type Answerer =
  | { kind: "human"; delegate?: HumanDelegate; channel?: never }
  | { kind: "human"; channel: "operator-ui"; delegate?: never }
  | { kind: "agent"; executionId: string; model: string };

type Binding = string | number | null;
export interface Connection {
  exec(sql: string): unknown;
  query<T>(sql: string): {
    get(...values: Binding[]): T | null;
    all(...values: Binding[]): T[];
    iterate(...values: Binding[]): IterableIterator<T>;
    run(...values: Binding[]): { changes: number };
  };
  transaction<T>(work: () => T): { immediate(): T; deferred(): T };
  close(): void;
}
// Bun provides SQLite at runtime. The project has no downloaded Bun types.
const { Database, constants } = createRequire(import.meta.url)(
  "bun:sqlite",
) as {
  Database: new (
    filename: string,
    options: number | { create?: boolean; strict: boolean; readonly?: boolean },
  ) => Connection;
  constants: { SQLITE_OPEN_READONLY: number; SQLITE_OPEN_URI: number };
};

export type StoreErrorCode =
  | "goal-discarding"
  | InstructionLayerCode
  | "unexpected-pacing-decision"
  | "open-failed"
  | "closed"
  | "stale-task-stage"
  | "write-failed"
  | "read-failed"
  | "not-found"
  | "stale-digest"
  | "stale-policy"
  | "project-instructions-stale"
  | "memory-stale"
  | "memory-capacity"
  | "memory-rate-limited"
  | "audit-unavailable"
  | "invalid-params"
  | "invalid-transition"
  | "merge-method-unsupported"
  | "merge-in-flight"
  | "approval-inputs-unavailable"
  | "replacement-requires-human"
  | "task-retry-limit"
  | "task-retry-changed"
  | "task-retry-available"
  | "task-retry-override-limit"
  | "retry-override-channel"
  | "confirmation-mismatch"
  | "retry-note-invalid"
  | "retry-note-credential"
  | "task-change-channel"
  | "concierge-actions-disabled"
  | "concierge-action-unauthorized"
  | "concierge-action-refused"
  | "task-has-dependents"
  | "task-supersede-unchanged"
  | "supersede-source-invalid"
  | "scope-grant-directory"
  | "scope-grant-invalid"
  | "scope-grant-credential"
  | "approval-forbidden"
  | "human-review-required"
  | "human-review-diff-unavailable"
  | "goal-inactive"
  | "goal-dependency-invalid"
  | "goal-waiting"
  | "goal-head-unavailable"
  | "goal-busy"
  | "goal-discard-record-failed"
  | "goal-base-ineligible"
  | "goal-base-tasks-pending"
  | "goal-base-stale"
  | "goal-base-record-failed"
  | "goal-export-record-failed"
  | "export-head-mismatch"
  | "task-constraints"
  | "workflow-v1-removed"
  | "workflow-v2"
  | "actor-unavailable"
  | "toolchain-profile"
  | "context-mismatch"
  | "local-main-unavailable"
  | "session-busy"
  | "session-inactive"
  | "host-check-blocked"
  | "reconcile-changed"
  | "stale-confirmation"
  | "integration-uncertain"
  | "goal-pr-open"
  | "goal-pr-state-unavailable"
  | "publish-busy"
  | "publish-disabled";

function readTaskEnvironment(
  json: string,
): { key: string; cacheHit: boolean; failure?: "env-missing" } | undefined {
  const { key, cacheHit, failure } = JSON.parse(json);
  if (
    typeof key === "string" &&
    digestPattern.test(key) &&
    (cacheHit === 0 || cacheHit === 1)
  )
    return {
      key,
      cacheHit: cacheHit === 1,
      ...(failure === "env-missing" && { failure }),
    };
}

export type TaskSupersedeSource =
  "operator" | "concierge-draft" | "worker-signal";

export function taskSupersedeSource(value: unknown): TaskSupersedeSource {
  if (value === undefined) return "operator";
  if (
    value === "operator" ||
    value === "concierge-draft" ||
    value === "worker-signal"
  )
    return value;
  throw new ContractError();
}

type TaskScopeRequest = ScopeRequestEvidence & {
  attempt: number;
  executionId: string;
  humanReviewPaths?: readonly string[];
};

export type SessionSnapshotSource =
  { source: "local-main" } | { source: "remote"; remote: string; base: string };

export const SESSION_BASE_FAILURE_CODES = [
  "base-unavailable",
  "base-fetch-failed",
  "base-authorization-failed",
  "snapshot-failed",
  "snapshot-too-large",
  "unsafe-snapshot-git-entry",
  "snapshot-record-failed",
  ...INSTRUCTION_LAYER_CODES,
] as const;

export type SessionBaseFailureCode =
  (typeof SESSION_BASE_FAILURE_CODES)[number];

export const SESSION_BASE_TREE_REMOVAL_REASONS = [
  "retired",
  "over-cap",
  "previous-run",
] as const;
export const snapshotDirectoryId =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export {
  CONCIERGE_REFUSAL_REASONS,
  type ConciergeRefusalReason,
} from "./concierge-refusals.ts";

export class OrchestratorStoreError extends Error {
  readonly code: StoreErrorCode;
  constructor(code: StoreErrorCode, message?: string) {
    super(
      message ??
        (code === "session-busy"
          ? "Local orchestrator is busy. If the launcher stopped, use the operator CLI reconcile command."
          : `Local orchestrator store: ${code}`),
    );
    this.name = "OrchestratorStoreError";
    this.code = code;
  }
}

export class GoalBranchChangeInProgressError extends OrchestratorStoreError {
  constructor() {
    super("write-failed");
  }
}

const conciergeRefusalMessages: Record<ConciergeRefusalReason, string> = {
  "operator-only-failure": "Only the operator can handle this failure.",
  "human-task":
    "Only the operator can replace a Task a human registered or replaced.",
  "replacement-limit":
    "Only the operator can confirm a third consecutive Concierge replacement.",
  "policy-loosening":
    "Only the operator can confirm a replacement that loosens policy.",
  "human-review-path":
    "The replacement includes a path that requires human review.",
  "excluded-file": "The replacement text appears to exclude a file it adds.",
  "outside-goal-scope": "The replacement needs paths outside the Goal scope.",
  "retry-note-or-beyond-limit":
    "Only the operator can retry with a note or beyond the limit.",
  "withdraw-not-cleanup":
    "The Concierge can withdraw only failed Tasks while other Tasks remain in the Goal.",
  "not-current-draft":
    "The Concierge can confirm only the current replacement draft.",
};

export class ConciergeActionRefused extends OrchestratorStoreError {
  readonly reason: ConciergeRefusalReason;
  constructor(reason: ConciergeRefusalReason) {
    super("concierge-action-refused", conciergeRefusalMessages[reason]);
    this.name = "ConciergeActionRefused";
    this.reason = reason;
  }
}

export const MAX_CONCIERGE_CONSECUTIVE_SUPERSEDES = 2;

export function assertAvailableProposalActor(
  content: GoalContent | TaskContent,
) {
  if (
    "scope" in content
      ? content.scope.actors.includes("Researcher")
      : content.actor === "Researcher"
  )
    throw new OrchestratorStoreError("actor-unavailable");
}

export type GoalBaseIneligibleReason =
  | "goal-inactive"
  | "branch-not-owned"
  | "task-in-progress"
  | "task-succeeded"
  | "integration-proposal"
  | "integration-history"
  | "base-already-updated"
  | "no-pinned-base";

export class GoalBaseIneligibleError extends OrchestratorStoreError {
  readonly reason: GoalBaseIneligibleReason;

  constructor(reason: GoalBaseIneligibleReason) {
    super("goal-base-ineligible");
    this.reason = reason;
  }
}

export const proposalStatuses = Object.freeze([
  "pending",
  "approved",
  "rejected",
  "registered",
  "lapsed",
] as const);
type ProposalStatus = (typeof proposalStatuses)[number];
const finalExecutionStatuses = [
  "succeeded",
  "failed",
  "timed-out",
  "cancelled",
] as const;
type FinalExecutionStatus = (typeof finalExecutionStatuses)[number];
type ExecutionStatus = "queued" | "running" | FinalExecutionStatus;
type Decision = "approve" | "reject";
type HostCheckLapseReason =
  "stale-base" | "candidate-changed" | "approval-inputs-changed";
type ApprovalPolicy = EffectivePolicy;
export interface PlannerAskReference {
  invocationId: string;
  holdEventId: string;
  noteVersion: number;
}

type SettingsOrigin = "cli" | "operator-ui";
/** A Concierge Task action the host authorized and recorded first (ADR 0004). */
export type ConciergeActionChannel = {
  readonly kind: "concierge";
  readonly sessionId: string;
  /** ID of the `concierge.action-authorized` event. */
  readonly authorization: string;
};
type TaskChangeChannel = SettingsOrigin | ConciergeActionChannel;
type ConciergeActionOrigin = {
  readonly kind: "actor";
  readonly actor: "Concierge";
  readonly sessionId: string;
  readonly authorization: string;
};
export type ConciergeActionsState = {
  readonly enabled: boolean;
  readonly groups: readonly ConciergeActionGroup[];
  readonly source: "local" | "workplace" | null;
  readonly at: string | null;
  readonly stoppedGroups?: readonly ConciergeActionGroup[];
};

type OutputLanguageConfig = {
  language: OutputLanguage;
  source: "user" | "approved" | "local";
};
export type OutputLanguageChoice = {
  language: OutputLanguage;
  source: OutputLanguageConfig["source"] | "workplace";
};

function outputLanguageRecord({
  language,
  source,
}: OutputLanguageChoice): OutputLanguageChoice {
  return {
    language: oneOf(language, OUTPUT_LANGUAGES),
    source: oneOf(source, ["workplace", "user", "approved", "local"]),
  };
}

export interface ProjectInstructions {
  readonly version: number;
  readonly text: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly createdAt: string;
  readonly origin: SettingsOrigin;
}
export type GoalDiscardBinding =
  | {
      readonly expectedClosedPrNumber: number;
      readonly withoutPr?: never;
      readonly closeDiscard?: true;
    }
  | { readonly withoutPr: true; readonly expectedClosedPrNumber?: never };
export type ClosedGoalPrObservation = {
  readonly number: number;
  readonly state: "closed";
  readonly head: string;
};
export type GoalDiscardPublisherAttestation = {
  readonly locked: true;
  readonly observedPr?: ClosedGoalPrObservation;
};
type TaskRetryReceipt = {
  readonly id: string;
  readonly ref: string;
  readonly status: "registered";
  readonly retries: number;
};

type SupersedeTaskInput = {
  addedPaths: readonly string[];
  description?: string;
  acceptance?: readonly string[];
};

type TaskSupersedeDraft = {
  readonly description?: string;
  readonly acceptance?: readonly string[];
  readonly addedFiles: readonly string[];
};

type TaskScopeDelta = {
  addedPaths: readonly string[];
  outsideGoalScope: readonly string[];
};

type ConciergeSupersedePreview = {
  content: TaskContent;
  scopeDelta: TaskScopeDelta;
};

export function supersedeDraftRequest(
  draft: TaskSupersedeDraft,
): SupersedeTaskInput {
  return {
    addedPaths: draft.addedFiles,
    ...(draft.description !== undefined && { description: draft.description }),
    ...(draft.acceptance !== undefined && { acceptance: draft.acceptance }),
  };
}

export function goalTasksComplete(progress: {
  total: number;
  done: number;
  retired?: number;
}) {
  return (
    progress.done > 0 &&
    progress.done + (progress.retired ?? 0) === progress.total
  );
}

export function goalWithdrawalOutcome(
  progress: Parameters<typeof goalTasksComplete>[0],
  hasDependents: boolean,
): "complete" | "others-remain" | "no-success" {
  const after = { ...progress, retired: (progress.retired ?? 0) + 1 };
  if (hasDependents || after.done + after.retired !== after.total)
    return "others-remain";
  return after.done > 0 ? "complete" : "no-success";
}

export function validateRetryNote(value: unknown): string | undefined {
  if (value === undefined) return;
  if (
    typeof value !== "string" ||
    !value.isWellFormed() ||
    !value.trim() ||
    Array.from(value).length > 2000 ||
    // oxlint-disable-next-line eslint/no-control-regex -- Reject control characters except tab and newline.
    /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(value) ||
    // Invisible format, separator and private-use characters could carry text
    // the operator never saw into a prompt framed as the operator's words.
    /[\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Default_Ignorable_Code_Point}]/u.test(value)
  )
    throw new OrchestratorStoreError("retry-note-invalid");
  return value;
}

const applicationId = 0x4c4f5231;
const schemaVersion = 28;
const researchCallsTable = (
  table: "research_calls" | "next_research_calls",
  questionChecks: string,
) => `
  CREATE TABLE IF NOT EXISTS ${table} (
    id TEXT PRIMARY KEY,
    caller_execution_id TEXT NOT NULL,
    caller_actor TEXT NOT NULL CHECK (caller_actor IN ('Planner', 'Executor', 'Reviewer', 'Concierge')),
    goal_id TEXT,
    task_id TEXT,
    question TEXT,
    question_sha256 TEXT,
    status TEXT NOT NULL CHECK (status IN ('requested', 'running', 'succeeded', 'failed', 'refused')),
    failure_code TEXT,
    report_json TEXT CHECK (json_valid(report_json)),
    report_sha256 TEXT,
    researcher_execution_id TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    ${questionChecks},
    CHECK ((failure_code IS NOT NULL) = (status IN ('failed', 'refused'))),
    CHECK ((report_json IS NOT NULL) = (status = 'succeeded')),
    CHECK ((report_sha256 IS NOT NULL) = (status = 'succeeded'))
  ) STRICT;
`;
const researchCallsIndexes = `
  CREATE INDEX IF NOT EXISTS research_calls_caller ON research_calls(caller_execution_id, status);
  CREATE INDEX IF NOT EXISTS research_calls_researcher ON research_calls(researcher_execution_id);
`;
export interface ResearchLimits {
  readonly maxCalls?: number;
  readonly maxConcurrent?: number;
}
export interface StoreOptions {
  readonly researchLimits?: ResearchLimits;
  readonly maxActiveTasksPerGoal?: number;
}
/** Store options from loaded config. Every host path that opens the store uses this. */
export function storeOptionsFromConfig(
  config: Pick<Config, "pacing">,
): StoreOptions {
  return { maxActiveTasksPerGoal: config.pacing?.goalConcurrency ?? 1 };
}
const defaultResearchLimits = { maxCalls: 32, maxConcurrent: 1 } as const;
const processStartedAt = new Date(performance.timeOrigin).toISOString();

export interface ResearchRequest {
  readonly callerExecutionId: string;
  readonly callerActor: ResearchCaller;
  readonly goalId?: string;
  readonly taskId?: string;
  readonly question: string;
}
export type ResearchLimitRefusal = {
  readonly status: "refused";
  readonly code: "research-limit";
};
type ResearchAdmissionRefusal =
  | ResearchLimitRefusal
  | {
      readonly status: "refused";
      readonly code: "goal-discarding";
    };
interface ResearchScreening {
  readonly suspiciousRule?: string;
  readonly skippedKnownSecrets?: number;
  readonly unavailableCredentials?: number;
}
export interface ResearchCall {
  readonly id: string;
  readonly callerExecutionId: string;
  readonly callerActor: ResearchCaller;
  readonly goalId: string | null;
  readonly taskId: string | null;
  readonly question: string | null;
  readonly questionSha256: string | null;
  readonly status: "requested" | "running" | "succeeded" | "failed" | "refused";
  readonly failureCode: string | null;
  readonly report: ResearchReport | null;
  readonly reportSha256: string | null;
  readonly researcherExecutionId: string | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
}
type ResearchCallRow = Omit<ResearchCall, "report"> & {
  reportJson: string | null;
};
const researchCallColumns = `
  id, caller_execution_id AS callerExecutionId, caller_actor AS callerActor,
  goal_id AS goalId, task_id AS taskId, question, question_sha256 AS questionSha256,
  status, failure_code AS failureCode, report_json AS reportJson,
  report_sha256 AS reportSha256, researcher_execution_id AS researcherExecutionId,
  created_at AS createdAt, started_at AS startedAt,
  finished_at AS finishedAt
`;
function researchCallRecord({
  reportJson,
  ...row
}: ResearchCallRow): ResearchCall {
  return {
    ...row,
    report:
      reportJson === null
        ? null
        : validateResearchReport(JSON.parse(reportJson)),
  };
}
const scopeGrantsSchema = `
  CREATE TABLE IF NOT EXISTS task_scope_grants (
    grant_id TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    retries INTEGER NOT NULL,
    base TEXT NOT NULL,
    candidate TEXT NOT NULL,
    digest TEXT NOT NULL,
    path TEXT NOT NULL,
    categories TEXT NOT NULL CHECK (json_valid(categories)),
    journaled INTEGER NOT NULL DEFAULT 0 CHECK (journaled IN (0, 1)),
    revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
    PRIMARY KEY (grant_id, path)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS task_scope_grants_candidate
    ON task_scope_grants(task_id, retries, digest, candidate);
  CREATE UNIQUE INDEX IF NOT EXISTS task_scope_grants_live
    ON task_scope_grants(task_id, retries, base, candidate, digest, path)
    WHERE journaled = 1 AND revoked = 0;
`;
type ScopeGrantPin = Pick<IntegrationContent, "base" | "candidate" | "digest">;
type ScopeIntegrationEvidence = {
  changes: readonly ScopeChange[];
  facts: ScopeGrowthFacts;
  journaled: ReadonlySet<string>;
  diffSize?: DiffSize | undefined;
};
const environmentBuildAuthorization = "environment.build-authorized";
const eventDataLimit = 4096;
const memorySearchEventLimit = 8192;
// Each scope path can contain 4096 UTF-16 code units. Allow for UTF-8 and audit metadata.
const hostCheckCarryOverEventLimit =
  carryOverPathsLimit * (4096 * 3 + 3) + 8192;
const maxSupersessionDepth = 1024;
const taskAncestorsSql = `
  WITH RECURSIVE ancestors(id, depth) AS (
    SELECT ?1, 0
    UNION ALL
    SELECT s.task_id, a.depth + 1 FROM ancestors a
    JOIN task_supersessions s ON s.replacement_task_id = a.id
    WHERE a.depth < ${maxSupersessionDepth}
  )`;
const hostCheckSkipLimit = 16 * 1024;
const environmentAuthorizationLimit = 64 * 1024;
const eventDataLimits = new Map([
  [environmentBuildAuthorization, environmentAuthorizationLimit],
  ["host-check.carried-over", hostCheckCarryOverEventLimit],
  ["host-check.skipped", hostCheckSkipLimit],
  ["task.scope-granted", 16 * 1024],
  ["task.scope-grant-revoked", 16 * 1024],
  ["policy.gray-allowed", 16 * 1024],
  // A report can name 32 distinct hosts from up to 2048 bytes of URL each.
  ["research.recorded", 128 * 1024],
  ["memory.search", memorySearchEventLimit],
  ["session.memory", MEMORY_STARTUP_BYTES],
  // A reason holds up to 500 characters of model text.
  ["concierge.action-authorized", 8192],
  ["concierge.action-refused", 8192],
]);
const refsMigration = `
  ALTER TABLE goals ADD COLUMN ref TEXT NOT NULL DEFAULT '';
  ALTER TABLE tasks ADD COLUMN ref TEXT NOT NULL DEFAULT '';
  WITH numbered AS MATERIALIZED (
    SELECT id, 'G' || row_number() OVER (ORDER BY created_at, rowid) AS ref FROM goals
  )
  UPDATE goals SET ref = (SELECT ref FROM numbered WHERE numbered.id = goals.id);
  WITH numbered AS MATERIALIZED (
    SELECT t.id, g.ref || '-' ||
      row_number() OVER (PARTITION BY t.goal_id ORDER BY t.created_at, t.rowid) AS ref
    FROM tasks t JOIN goals g ON g.id = t.goal_id
  )
  UPDATE tasks SET ref = (SELECT ref FROM numbered WHERE numbered.id = tasks.id);
  CREATE UNIQUE INDEX goals_ref ON goals(ref COLLATE NOCASE);
  CREATE UNIQUE INDEX tasks_ref ON tasks(ref COLLATE NOCASE);
  ${["goals", "tasks"]
    .map(
      (table) => `
    CREATE TRIGGER ${table}_ref_required BEFORE INSERT ON ${table}
      WHEN NEW.ref = '' BEGIN SELECT RAISE(ABORT, 'ref required'); END;
    CREATE TRIGGER ${table}_ref_immutable BEFORE UPDATE OF ref ON ${table}
      WHEN NEW.ref <> OLD.ref BEGIN SELECT RAISE(ABORT, 'immutable ref'); END;
  `,
    )
    .join("")}
`;
const inboxSeenSchema = "CREATE TABLE inbox_seen (id TEXT PRIMARY KEY) STRICT;";
export const MAX_TASK_RETRIES = 6;
export const MAX_TASK_RETRY_OVERRIDES = 6;
type TaskRetryOverride = { confirm: string };

// Shared by the inbox and the Planner ask lookup. An uncleared boundary hold wins.
const openV2GoalHoldSql = `
  FROM events e JOIN goals g ON g.id = e.subject_id
  JOIN goal_workflows w ON w.goal_id = g.id AND w.workflow = 'v2'
  WHERE e.kind = 'goal.v2-held' AND e.subject_kind = 'goal'
    AND g.status = 'active'
    AND e.rowid = coalesce(
      (SELECT max(h.rowid) FROM events h WHERE h.subject_id = g.id AND h.subject_kind = 'goal'
        AND h.kind = 'goal.v2-held' AND json_extract(h.data, '$.reason') IN ('credential-leak', 'scan-incomplete')
        AND NOT EXISTS (SELECT 1 FROM events cleared WHERE cleared.subject_kind = 'goal'
          AND cleared.subject_id = g.id AND cleared.kind = 'goal.boundary-hold-cleared' AND cleared.rowid > h.rowid)),
      (SELECT max(newer.rowid) FROM events newer WHERE newer.subject_id = g.id
        AND newer.subject_kind = 'goal'
        AND newer.kind IN ('goal.v2-held', 'goal.planner-settled', 'goal.note-human-edited', 'goal.boundary-hold-cleared'))
    )
`;

const proposalColumnsSql = `
    id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('goal', 'task', 'integration', 'host-check')),
    content_json TEXT NOT NULL, digest TEXT NOT NULL, source_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'registered', 'lapsed')),
    created_at TEXT NOT NULL, decided_at TEXT
  `;
const taskColumnsSql = `
    id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id),
    proposal_id TEXT NOT NULL UNIQUE REFERENCES proposals(id),
    content_json TEXT NOT NULL, digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('registered', 'running', 'awaiting-integration', 'awaiting-host-check', 'succeeded', 'failed', 'cancelled')),
    attempts INTEGER NOT NULL CHECK (attempts >= 0), created_at TEXT NOT NULL
  `;
const approvalRunColumnsSql = `
    proposal_id TEXT NOT NULL REFERENCES proposals(id),
    execution_id TEXT NOT NULL UNIQUE REFERENCES executions(id),
    PRIMARY KEY (proposal_id, execution_id)
  `;
const approvalColumnsSql = `
    id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL UNIQUE REFERENCES proposals(id),
    gate TEXT NOT NULL CHECK (gate IN ('goal-registration', 'task-registration', 'integration', 'host-check')),
    digest TEXT NOT NULL, policy TEXT NOT NULL CHECK (policy IN ('human', 'agent')),
    policy_source TEXT NOT NULL CHECK (policy_source IN ('default', 'request', 'goal', 'task', 'invariant', 'operator-task', 'operator-goal', 'rule')),
    answerer_kind TEXT NOT NULL CHECK (answerer_kind IN ('human', 'agent')), answerer_json TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject')), at TEXT NOT NULL,
    policy_details_json TEXT, reasons_json TEXT
  `;
const hostCheckApprovalColumnsSql = `
  ${approvalColumnsSql},
  host_check_digest TEXT,
  integrate_on_pass INTEGER CHECK (integrate_on_pass IN (0, 1)),
  CHECK (
    (gate <> 'host-check' AND host_check_digest IS NULL AND integrate_on_pass IS NULL)
    OR (gate = 'host-check' AND policy = 'human' AND policy_source = 'invariant'
      AND answerer_kind = 'human' AND json_extract(answerer_json, '$.kind') IS 'human'
      AND json_extract(answerer_json, '$.channel') IS 'operator-ui'
      AND json_type(answerer_json, '$.delegate') IS NULL
      AND host_check_digest IS NOT NULL AND length(host_check_digest) = 64
      AND host_check_digest NOT GLOB '*[^0-9a-f]*'
      AND integrate_on_pass IS NOT NULL AND (integrate_on_pass = 0 OR decision = 'approve')
    )
  )
`;
const hostCheckInputsSchema = `
  CREATE TABLE IF NOT EXISTS host_check_inputs (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id),
    execution_id TEXT NOT NULL REFERENCES executions(id),
    content_json TEXT NOT NULL CHECK (json_valid(content_json))
  ) STRICT;
`;
const projectInstructionsSchema = `
  CREATE TABLE IF NOT EXISTS project_instruction_versions (
    version INTEGER PRIMARY KEY,
    text TEXT NOT NULL,
    bytes INTEGER NOT NULL CHECK (bytes BETWEEN 0 AND ${INSTRUCTION_LAYER_MAX_BYTES} AND bytes = length(CAST(text AS BLOB))),
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
    created_at TEXT NOT NULL,
    origin TEXT NOT NULL CHECK (origin IN ('cli', 'operator-ui'))
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS project_instruction_no_update BEFORE UPDATE ON project_instruction_versions
    BEGIN SELECT RAISE(ABORT, 'Project instruction versions are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS project_instruction_no_delete BEFORE DELETE ON project_instruction_versions
    BEGIN SELECT RAISE(ABORT, 'Project instruction versions are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS project_instruction_sequence BEFORE INSERT ON project_instruction_versions
    WHEN NEW.version <> (SELECT COALESCE(MAX(version), 0) + 1 FROM project_instruction_versions)
    BEGIN SELECT RAISE(ABORT, 'Expected the next project instruction version'); END;
`;

const memorySchema = `
  CREATE TABLE IF NOT EXISTS memory_versions (
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL,
    version INTEGER NOT NULL,
    summary TEXT,
    tags TEXT CHECK (json_valid(tags)),
    body TEXT,
    author TEXT NOT NULL CHECK (author IN ('concierge', 'human')),
    updated_at TEXT NOT NULL,
    UNIQUE (key, version),
    CHECK ((summary IS NULL AND tags IS NULL AND body IS NULL)
        OR (summary IS NOT NULL AND tags IS NOT NULL AND body IS NOT NULL))
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS memory_version_no_update BEFORE UPDATE ON memory_versions
    BEGIN SELECT RAISE(ABORT, 'Memory versions are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS memory_version_no_delete BEFORE DELETE ON memory_versions
    BEGIN SELECT RAISE(ABORT, 'Memory versions are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS memory_version_sequence BEFORE INSERT ON memory_versions
    WHEN NEW.version <> (SELECT COALESCE(MAX(version), 0) + 1 FROM memory_versions WHERE key = NEW.key)
      OR EXISTS (SELECT 1 FROM memory_versions WHERE id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'Expected the next memory version'); END;
  CREATE TABLE IF NOT EXISTS memory_current (
    key TEXT PRIMARY KEY,
    version_id INTEGER NOT NULL UNIQUE REFERENCES memory_versions(id),
    seen INTEGER NOT NULL DEFAULT 0 CHECK (seen IN (0, 1))
  ) STRICT;
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(key, summary, body, tokenize='trigram');
`;

const memorySessionWritesIndex = `
  CREATE INDEX IF NOT EXISTS memory_session_writes ON events(session_id)
    WHERE kind IN ('memory.put', 'memory.delete');
`;
const memoryReviewSchema = `
  ${memorySessionWritesIndex}
  CREATE TABLE IF NOT EXISTS memory_unseen_deletions (
    version_id INTEGER PRIMARY KEY REFERENCES memory_versions(id)
  ) STRICT;
  INSERT OR IGNORE INTO memory_unseen_deletions (version_id)
    SELECT v.id FROM memory_versions v
    JOIN memory_versions previous ON previous.key = v.key AND previous.version = v.version - 1
    WHERE v.body IS NULL AND v.author = 'concierge' AND previous.author = 'human'
      AND previous.body IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM events e WHERE e.subject_id = v.key AND e.kind = 'memory.seen'
          AND json_extract(e.data, '$.version') = v.version
      );
`;

type MemoryRow = Omit<MemoryEntry, "tags"> & { tags: string };
const memoryColumns =
  "v.key, v.summary, v.tags, v.body, v.author, v.updated_at AS updatedAt, v.version";
function memoryEntry(row: MemoryRow): MemoryEntry {
  return { ...row, tags: JSON.parse(row.tags) as string[] };
}

const delegationSchema = `
  CREATE TABLE delegation_rules (id INTEGER PRIMARY KEY CHECK (id = 1), rules_json TEXT NOT NULL) STRICT;
  INSERT INTO delegation_rules VALUES (1, '[]');
  CREATE TABLE goal_policy (
    goal_id TEXT NOT NULL REFERENCES goals(id), gate TEXT NOT NULL, value TEXT NOT NULL,
    PRIMARY KEY (goal_id, gate)
  ) STRICT;
  CREATE TABLE task_policy (task_id TEXT PRIMARY KEY REFERENCES tasks(id), value TEXT NOT NULL) STRICT;
  CREATE TABLE integration_policy_facts (
    proposal_id TEXT PRIMARY KEY REFERENCES proposals(id),
    changed_files INTEGER NOT NULL, changed_lines INTEGER
  ) STRICT;
`;
const hostCheckRunColumns = `
    proposal_id TEXT PRIMARY KEY REFERENCES proposals(id),
    task_id TEXT NOT NULL REFERENCES tasks(id),
    retries INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'interrupted', 'tampered', 'host-fault', 'cleared', 'passed', 'failed', 'lapsed')),
    check_name TEXT NOT NULL, msb_home TEXT, pid INTEGER NOT NULL,
    integration_proposal_id TEXT REFERENCES proposals(id)
`;
const activeHostCheckRun =
  "status IN ('running', 'interrupted', 'tampered', 'host-fault')";
// Slow-run baselines read the newest successes per actor and mode. The
// sample window is applied by the caller, so the index bounds the scan.
export const recentSuccessfulExecutionsSql = `
  SELECT started_at AS startedAt, finished_at AS finishedAt FROM executions
  WHERE status = 'succeeded' AND actor = ?1 AND mode = ?2
  ORDER BY rowid DESC LIMIT ?3`;
const executionBaselineSchema = `
  CREATE INDEX IF NOT EXISTS executions_succeeded_actor_mode
    ON executions(actor, mode) WHERE status = 'succeeded';
`;
const executionTaskIndexSchema = `
  CREATE INDEX IF NOT EXISTS executions_task ON executions(task_id);
`;
const hostCheckRunsSchema = `
  CREATE TABLE IF NOT EXISTS host_check_runs (${hostCheckRunColumns}) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS host_check_job ON host_check_runs ((1))
    WHERE ${activeHostCheckRun};
  CREATE TABLE IF NOT EXISTS host_check_results (
    proposal_id TEXT NOT NULL REFERENCES host_check_runs(proposal_id),
    check_name TEXT NOT NULL, result TEXT NOT NULL CHECK (json_valid(result)),
    PRIMARY KEY (proposal_id, check_name)
  ) STRICT;
`;
const hostCheckCarryOversSchema = `
  CREATE TABLE IF NOT EXISTS host_check_carry_overs (
    proposal_id TEXT PRIMARY KEY REFERENCES proposals(id),
    source_proposal_id TEXT NOT NULL REFERENCES proposals(id),
    source_approval_id TEXT NOT NULL REFERENCES approvals(id),
    host_check_digest TEXT NOT NULL CHECK (
      length(host_check_digest) = 64
      AND length(CAST(host_check_digest AS BLOB)) = 64
      AND host_check_digest NOT GLOB '*[^0-9a-f]*'
    ),
    at TEXT NOT NULL
  ) STRICT;
`;

type HostCheckProposal = Extract<
  ReturnType<typeof proposalRecord>,
  { kind: "host-check" }
>;
type HostCheckCarryOverProvenance = {
  sourceProposalId: string;
  sourceApprovalId: string;
  approvedAt: string;
  approver: { kind: "human"; channel: "operator-ui" };
};

function parseHostCheckCarryOverEvent(json: string) {
  const { proposalId, digest, checks, changedPaths, truncated, ...provenance } =
    fields(JSON.parse(json), [
      "proposalId",
      "digest",
      "checks",
      "changedPaths",
      "truncated",
      "sourceProposalId",
      "sourceApprovalId",
      "approvedAt",
      "approver",
    ]);
  const hash = (value: unknown) =>
    typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  if (
    !hash(digest) ||
    !Array.isArray(checks) ||
    checks.length < 1 ||
    checks.length > 8 ||
    !checks.every((check: unknown) => {
      const data = fields(check, [
        "name",
        "pathsDigest",
        "executableSha256",
        "declarationDigest",
      ]);
      return (
        typeof data.name === "string" &&
        data.name.length >= 1 &&
        data.name.length <= 32 &&
        hash(data.pathsDigest) &&
        hash(data.executableSha256) &&
        hash(data.declarationDigest)
      );
    })
  )
    throw new ContractError();
  const { approvedAt } = provenance;
  const approver = parseAnswerer(provenance.approver);
  if (
    typeof approvedAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(approvedAt) ||
    !Number.isFinite(Date.parse(approvedAt)) ||
    approver.kind !== "human" ||
    approver.channel !== "operator-ui"
  )
    throw new ContractError();
  const original: HostCheckCarryOverProvenance = {
    sourceProposalId: identifier(provenance.sourceProposalId),
    sourceApprovalId: identifier(provenance.sourceApprovalId),
    approvedAt,
    approver: { kind: approver.kind, channel: approver.channel },
  };
  return {
    proposalId: identifier(proposalId),
    ...original,
    ...validateHostCheckCarryOverDiff({
      changedPaths,
      ...(truncated !== undefined && { truncated }),
    }),
  };
}

type HostCheckRunRow = {
  proposalId: string;
  taskId: string;
  retries: number;
  status: "running" | "interrupted" | "tampered" | "host-fault";
  name: string;
  msbHome: string | null;
  pid: number;
  fault: NonNullable<HostCheckOutcome["failure"]> | "cleanup" | null;
};

function hostCheckCanRevise(result: HostCheckOutcome & { tampered: boolean }) {
  return (
    !result.failure &&
    !result.cleanupFailed &&
    !result.tampered &&
    (result.timedOut ||
      !!result.signal ||
      (result.exitStatus !== null && result.exitStatus !== 0))
  );
}

const eventDefinition = `
  id TEXT PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL, session_id TEXT, execution_id TEXT,
  data TEXT NOT NULL CHECK (
    length(CAST(data AS BLOB)) <= CASE kind
      ${Array.from(eventDataLimits, ([kind, limit]) => `WHEN '${kind}' THEN ${limit}`).join("\n      ")}
      ELSE ${eventDataLimit} END
    AND json_valid(data)
  )
`;
const eventGuards = `
  CREATE INDEX events_subject ON events(subject_id);
  CREATE INDEX events_decisions_at ON events(at) WHERE kind = 'proposal.decided';
  CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER events_no_replace BEFORE INSERT ON events
    WHEN EXISTS (SELECT 1 FROM events WHERE id = NEW.id OR rowid = NEW.rowid)
    BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`;
// Activity revisions and event ordering use the original rowids.
const rebuildEvents = `
  CREATE TABLE next_events (${eventDefinition}) STRICT;
  INSERT INTO next_events (rowid, id, at, kind, subject_kind, subject_id, session_id, execution_id, data)
    SELECT rowid, id, at, kind, subject_kind, subject_id, session_id, execution_id, data FROM events;
  DROP TABLE events;
  ALTER TABLE next_events RENAME TO events;
  ${eventGuards}
`;
const publishAuditSchema = `
  CREATE TABLE goal_publish_audit (
    event_id TEXT PRIMARY KEY REFERENCES events(id),
    goal_id TEXT NOT NULL REFERENCES goals(id),
    kind TEXT NOT NULL,
    at TEXT NOT NULL,
    data TEXT NOT NULL CHECK (json_valid(data))
  ) STRICT;
  CREATE TRIGGER goal_publish_audit_no_update BEFORE UPDATE ON goal_publish_audit
    BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER goal_publish_audit_no_delete BEFORE DELETE ON goal_publish_audit
    BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER goal_publish_audit_no_replace BEFORE INSERT ON goal_publish_audit
    WHEN EXISTS (SELECT 1 FROM goal_publish_audit WHERE event_id = NEW.event_id)
    BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`;
const goalDependencyReleaseSchema = `
  CREATE TABLE IF NOT EXISTS goal_dependency_releases (
    goal_id TEXT NOT NULL REFERENCES goals(id),
    dependency_goal_id TEXT NOT NULL REFERENCES goals(id),
    at TEXT NOT NULL,
    PRIMARY KEY (goal_id, dependency_goal_id)
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS goal_dependency_releases_no_update
    BEFORE UPDATE ON goal_dependency_releases
    BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER IF NOT EXISTS goal_dependency_releases_no_delete
    BEFORE DELETE ON goal_dependency_releases
    BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER IF NOT EXISTS goal_dependency_releases_no_replace
    BEFORE INSERT ON goal_dependency_releases
    WHEN EXISTS (SELECT 1 FROM goal_dependency_releases
      WHERE (goal_id = NEW.goal_id AND dependency_goal_id = NEW.dependency_goal_id)
        OR rowid = NEW.rowid)
    BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`;
const goalDependencyJoins = `
  JOIN json_each(g.content_json, '$.dependsOn') AS declared
  JOIN goals AS dependency ON dependency.id = declared.value
  LEFT JOIN goal_dependency_releases AS release
    ON release.goal_id = g.id AND release.dependency_goal_id = dependency.id
`;
const unsatisfiedGoalDependency = `
  dependency.status <> 'done' AND release.goal_id IS NULL
`;
const proposalGoalId = "json_extract(proposals.content_json, '$.goalId')";
const waitingGoal = (id: "?" | "d.goal_id" | typeof proposalGoalId) => `EXISTS (
  SELECT 1 FROM goals AS g ${goalDependencyJoins}
  WHERE g.id = ${id} AND g.status = 'active' AND ${unsatisfiedGoalDependency}
)`;
const schema = `
  ${inboxSeenSchema}
  CREATE TABLE project_policy (
    id INTEGER PRIMARY KEY CHECK (id = 1), policies_json TEXT NOT NULL,
    explicit_json TEXT NOT NULL DEFAULT '[]'
  ) STRICT;
  INSERT INTO project_policy (id, policies_json) VALUES (1, '{"goal-registration":"human","task-registration":"human","integration":"human"}');
  CREATE TABLE proposals (${proposalColumnsSql}) STRICT;
  CREATE TABLE goals (
    id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL UNIQUE REFERENCES proposals(id),
    content_json TEXT NOT NULL, digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'done', 'cancelled')), created_at TEXT NOT NULL,
    planning_commit TEXT, base_commit TEXT
  ) STRICT;
  CREATE TABLE tasks (${taskColumnsSql}) STRICT;
  CREATE INDEX tasks_goal ON tasks(goal_id);
  CREATE TABLE approvals (${hostCheckApprovalColumnsSql}) STRICT;
  ${hostCheckCarryOversSchema}
  CREATE TABLE executions (
    id TEXT PRIMARY KEY, actor TEXT NOT NULL, mode TEXT NOT NULL, requested_by_json TEXT NOT NULL,
    goal_id TEXT REFERENCES goals(id), task_id TEXT REFERENCES tasks(id),
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'timed-out', 'cancelled')),
    result_json TEXT, started_at TEXT, finished_at TEXT
  ) STRICT;
  CREATE TABLE proposal_approval_runs (${approvalRunColumnsSql}) STRICT;
  CREATE TABLE actor_sessions (
    id TEXT PRIMARY KEY, actor TEXT NOT NULL, runtime_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'ended')), started_at TEXT NOT NULL, ended_at TEXT,
    snapshot_commit TEXT
  ) STRICT;
  CREATE TABLE events (${eventDefinition}) STRICT;
  ${eventGuards}
  ${delegationSchema}
  ${projectInstructionsSchema}
`;

/** Refuse Task text that the built-in check reads as a credential. */
function assertNoBuiltInCredential(value: unknown) {
  if (builtInCredentialMatch(...strictSources(value)))
    throw new ClaudeRunError("credential-leak");
}

function required<T>(row: T | null): T {
  if (row === null) throw new OrchestratorStoreError("not-found");
  return row;
}

function parseOrigin(value: unknown): Origin {
  const input = fields(value, ["kind", "actor", "sessionId", "executionId"]);
  if (input.kind === "operator" || input.kind === "host") {
    fields(input, ["kind"]);
    return { kind: input.kind };
  }
  return {
    kind: oneOf(input.kind, ["actor"]),
    actor: oneOf(input.actor, ACTOR_KINDS),
    ...(Object.hasOwn(input, "sessionId")
      ? { sessionId: identifier(input.sessionId) }
      : {}),
    ...(Object.hasOwn(input, "executionId")
      ? { executionId: identifier(input.executionId) }
      : {}),
  };
}

export function parseHumanDelegate(value: unknown): HumanDelegate {
  const { agent, session, authorization } = fields(value, [
    "agent",
    "session",
    "authorization",
  ]);
  if (
    typeof authorization !== "string" ||
    authorization.length < 1 ||
    authorization.length > 500 ||
    /\p{Cc}/u.test(authorization)
  )
    throw new ContractError();
  return {
    agent: oneOf(agent, ["claude-code", "concierge"]),
    session: identifier(session),
    authorization,
  };
}

function parseAnswerer(value: unknown): Answerer {
  const input = fields(value, [
    "kind",
    "delegate",
    "channel",
    "executionId",
    "model",
  ]);
  if (input.kind === "human") {
    fields(input, ["kind", "delegate", "channel"]);
    if (Object.hasOwn(input, "channel")) {
      fields(input, ["kind", "channel"]);
      return { kind: "human", channel: oneOf(input.channel, ["operator-ui"]) };
    }
    return {
      kind: "human",
      ...(Object.hasOwn(input, "delegate") && {
        delegate: parseHumanDelegate(input.delegate),
      }),
    };
  }
  fields(input, ["kind", "executionId", "model"]);
  return {
    kind: oneOf(input.kind, ["agent"]),
    executionId: identifier(input.executionId),
    model: identifier(input.model),
  };
}

const hostCheckPolicy = {
  policy: "human",
  source: "invariant",
  invariant: "host-check",
} as const;

type ProposalRow = {
  id: string;
  kind: "goal" | "task" | "integration" | "host-check";
  contentJson: string;
  digest: string;
  sourceJson: string;
  status: ProposalStatus;
  createdAt: string;
  decidedAt: string | null;
};
type RegisteredRow = {
  id: string;
  proposalId: string;
  ref: string;
  contentJson: string;
  digest: string;
  createdAt: string;
};
type GoalRow = RegisteredRow & {
  status: "active" | "done" | "cancelled";
  planningCommit: string | null;
  baseCommit: string | null;
};
export type GoalDependency = Readonly<{
  id: string;
  ref: string;
  title: string;
  status: GoalRow["status"];
  released: boolean;
}>;
export type ScopeOverlap = Readonly<{
  goalId: string;
  goalRef: string;
  goalTitle: string;
  paths: readonly string[];
  omitted: number;
}>;
type ScopeProposal =
  | { id: string; kind: "goal"; content: GoalContent }
  | { id: string; kind: "task"; content: TaskContent };
type TaskRow = RegisteredRow & {
  goalId: string;
  status:
    | "registered"
    | "running"
    | "awaiting-host-check"
    | "awaiting-integration"
    | "succeeded"
    | "failed"
    | "cancelled";
  attempts: number;
  retries: number;
};
type ExecutionAgent = { harness: Harness; model: string };

type ExecutionRow = {
  id: string;
  actor: ActorKind;
  mode: string;
  requestedByJson: string;
  goalId: string | null;
  taskId: string | null;
  status: ExecutionStatus;
  resultJson: string | null;
  startedAt: string | null;
  finishedAt: string | null;
};
type EventRow = {
  id: string;
  at: string;
  kind: string;
  subjectKind: string;
  subjectId: string;
  sessionId: string | null;
  executionId: string | null;
  data: string;
};

const proposalColumns =
  "id, kind, content_json AS contentJson, digest, source_json AS sourceJson, status, created_at AS createdAt, decided_at AS decidedAt";
type RegistrationApprovalRow = ProposalRow & { previouslyReviewed: number };
const registrationApprovalColumns = `${proposalColumns},
  EXISTS (SELECT 1 FROM proposal_approval_runs WHERE proposal_id = proposals.id) AS previouslyReviewed`;
const registrationApprovalRetryBlocked = `EXISTS (
  SELECT 1 FROM proposal_approval_runs a
  JOIN executions e ON e.id = a.execution_id
  WHERE a.proposal_id = proposals.id
  GROUP BY a.proposal_id
  HAVING count(*) > 1 OR max(coalesce(json_extract(e.result_json, '$.code'), ''))
    NOT IN ('human-approval-required', 'approval-forbidden')
)`;
const registeredColumns =
  "ref, id, proposal_id AS proposalId, content_json AS contentJson, digest, status, created_at AS createdAt";
const goalColumns = `${registeredColumns}, planning_commit AS planningCommit, base_commit AS baseCommit`;
const taskColumns = `${registeredColumns}, goal_id AS goalId, attempts,
  (SELECT count(*) FROM events WHERE subject_id = tasks.id AND subject_kind = 'task'
    AND kind = 'task.retried') AS retries`;
const executionColumns =
  "id, actor, mode, requested_by_json AS requestedByJson, goal_id AS goalId, task_id AS taskId, status, result_json AS resultJson, started_at AS startedAt, finished_at AS finishedAt";
const interruptedExecution = `status IN ('queued', 'running')
  AND (status = 'running' OR NOT EXISTS (
    SELECT 1 FROM goal_decompositions WHERE execution_id = executions.id
  ))`;
const executionGoal =
  "coalesce((SELECT goal_id FROM tasks t WHERE t.id = executions.task_id), executions.goal_id)";
const currentGoalSql = (id: string) =>
  `EXISTS (SELECT 1 FROM goal_workflows w WHERE w.goal_id = ${id} AND w.workflow = 'v2')`;
const currentExecutionSql = `(${executionGoal} IS NULL OR ${currentGoalSql(executionGoal)})`;
const interruptedV2Execution = `status IN ('queued', 'running')
  AND task_id IN (
    SELECT s.task_id FROM task_stages s
    JOIN goal_workflows w ON w.goal_id = s.goal_id AND w.workflow = 'v2'
  )`;
const executionAgentColumns = ["harness", "model"]
  .map(
    (field) => `(SELECT json_extract(data, '$.${field}') FROM events
    WHERE subject_id = executions.id AND subject_kind = 'execution'
      AND kind = 'execution.started' LIMIT 1) AS ${field}`,
  )
  .join(", ");
const eventColumns =
  "id, at, kind, subject_kind AS subjectKind, subject_id AS subjectId, session_id AS sessionId, execution_id AS executionId, data";

// A v2 hold the host or the Investigator is still working on: a replan, a
// recovery wait with an automatic retry, or an unattached Investigator run.
const v2AiHold = (s: string) => `(${s}.hold_reason = 'investigator-replan'
  OR ${repairOwnsHold(s)}
  OR coalesce((SELECT json_type(e.data, '$.recoveryWait') FROM events e
      WHERE e.subject_kind = 'task' AND e.subject_id = ${s}.task_id
        AND e.kind = 'task.stage-changed' ORDER BY e.rowid DESC LIMIT 1), 'null') = 'object'
  OR EXISTS (SELECT 1 FROM events started
      WHERE started.subject_kind = 'task' AND started.subject_id = ${s}.task_id
        AND started.kind = 'task.investigator-started'
        AND json_extract(started.data, '$.revision') = ${s}.revision
        AND NOT coalesce(json_extract(started.data, '$.attachment'), 0)
        AND NOT EXISTS (SELECT 1 FROM events finished
          WHERE finished.subject_kind = 'task' AND finished.subject_id = ${s}.task_id
            AND finished.kind = 'task.investigator-finished'
            AND json_extract(finished.data, '$.revision') = ${s}.revision)))`;

// The action count and inbox share the same resolution and budget predicates.
const laterTaskStatus = `EXISTS (
  SELECT 1 FROM events AS later
  WHERE later.subject_id = t.id AND later.subject_kind = 'task'
    AND later.kind = 'task.status' AND later.rowid > e.rowid
    AND json_extract(later.data, '$.status') IN (
      'running', 'awaiting-integration', 'awaiting-host-check', 'failed', 'succeeded', 'cancelled'
    )
)`;
const taskBudgetResolved = `t.status IN ('succeeded', 'cancelled') OR EXISTS (
  SELECT 1 FROM events AS retry
  WHERE retry.subject_id = t.id AND retry.kind = 'task.retried'
    AND retry.rowid > (
      SELECT queued.rowid FROM events AS queued
      WHERE queued.subject_id = x.id AND queued.subject_kind = 'execution'
        AND queued.kind = 'execution.queued' LIMIT 1
    )
)`;
const executionOverBudget = `json_extract(x.result_json, '$.code') IS NOT 'approval-superseded' AND (
  (json_type(x.result_json, '$.tokens') = 'integer'
    AND json_extract(x.result_json, '$.tokens') <= 9007199254740991
    AND json_extract(x.result_json, '$.tokens') > coalesce(
      json_extract(t.content_json, '$.budgets.maxTokens'),
      json_extract(g.content_json, '$.scope.budgets.maxTokens')
    ))
  OR EXISTS (
    SELECT 1 FROM events AS budget
    WHERE budget.subject_id = t.id AND budget.kind = 'task.budget-exceeded'
      AND budget.execution_id = x.id
  )
)`;

function proposalRecord({
  contentJson,
  sourceJson,
  kind,
  ...row
}: ProposalRow) {
  const raw: unknown = JSON.parse(contentJson);
  const source = parseOrigin(JSON.parse(sourceJson));
  switch (kind) {
    case "goal":
      return freeze({
        ...row,
        kind,
        source,
        content: parseStoredGoalContent(raw),
      });
    case "task":
      return freeze({
        ...row,
        kind,
        source,
        content: validateTaskContent(raw),
      });
    case "host-check":
      return freeze({
        ...row,
        kind,
        source,
        content: validateHostCheckContent(raw),
      });
    case "integration":
      return freeze({
        ...row,
        kind,
        source,
        content: validateIntegrationContent(raw),
      });
  }
}

function integrationInvariant(
  proposal: ReturnType<typeof proposalRecord>,
): PolicyInvariant | undefined {
  if (proposal.kind !== "integration") return;
  if (proposal.content.verified !== true) return "integration-verification";
  if (proposal.content.symlinks?.length !== 0) return "integration-symlinks";
}

function proposalAnswerRequirements(
  proposal: ReturnType<typeof proposalRecord>,
  policy: ApprovalPolicy["policy"] | null,
  loosening: readonly Gate[],
  source?: ApprovalPolicy["source"] | null,
) {
  const humanAnswerRequired =
    source === "invariant" ||
    (policy === "agent" &&
      source === "goal" &&
      proposal.kind === "task" &&
      proposal.content.policies?.["task-registration"] === "human") ||
    integrationInvariant(proposal) !== undefined;
  return {
    ...(policy === "agent" &&
      loosening.length > 0 && { humanApprovalRequired: true }),
    ...(humanAnswerRequired && { humanAnswerRequired: true }),
  };
}

function permitsAgentAnswer(
  origin: Origin,
  {
    policy,
    humanApprovalRequired,
    humanAnswerRequired,
  }: ReturnType<typeof proposalAnswerRequirements> & {
    policy: ApprovalPolicy["policy"] | null;
  },
  decision: Decision,
): boolean {
  return (
    policy === "agent" &&
    !humanAnswerRequired &&
    !(decision === "approve" && humanApprovalRequired) &&
    !(origin.kind === "actor" && origin.actor === "Concierge")
  );
}

export function permitsPanelAnswer(
  origin: Origin,
  requirements: Parameters<typeof permitsAgentAnswer>[1],
  decision: Decision,
  takeover = false,
): boolean {
  // A human can explicitly take over a delegated decision, just as in the CLI.
  if (requirements.policy === null) return false;
  return permitsAgentAnswer(origin, requirements, decision) === takeover;
}

function goalRecord({ contentJson, ...row }: GoalRow) {
  return freeze({
    ...row,
    content: parseStoredGoalContent(JSON.parse(contentJson)),
  });
}

function storedGoalTextTooLarge(contentJson: string | null) {
  if (contentJson === null) return false;
  try {
    assertGoalTextSize(parseStoredGoalContent(JSON.parse(contentJson)));
    return false;
  } catch (error) {
    if (error instanceof GoalTextTooLargeError) return true;
    // Older content that no longer parses keeps its retry; the retry itself
    // reports the real problem instead of this read throwing.
    return false;
  }
}

function taskRecord({ contentJson, ...row }: TaskRow) {
  return freeze({
    ...row,
    content: validateTaskContent(JSON.parse(contentJson)),
  });
}

type ProposalReceipt = Readonly<{
  id: string;
  digest: string;
  loosening: readonly Gate[];
}>;
type PendingReceipt = ProposalReceipt &
  ApprovalPolicy &
  Readonly<{
    status: "pending";
    gate: "task-registration";
    reasons: readonly string[];
  }>;
type DecisionReceipt = Readonly<{
  status: "approved" | "rejected";
  goalId?: string;
  taskId?: string;
  ref?: string;
}>;
type GoalReceipt = ProposalReceipt &
  ApprovalPolicy &
  Readonly<{ gate: "goal-registration" }>;
type RegisteredReceipt = Omit<ProposalReceipt, "loosening"> &
  Readonly<{
    status: "registered";
    taskId: string;
    ref: string;
    autoRegistered: true;
    reason: "in-scope" | "goal-paths-advisory";
  }>;

type Reconciliation = {
  sessions: string[];
  executions: { id: string; status: "queued" | "running" }[];
  tasks: string[];
  checkRuns?: string[];
};

type GoalBaseUpdateKind = "branch" | "legacy" | "branchless";
type LocalMainReader = (() => Promise<string>) | null;
type ProposalAnswer = {
  digest: string;
  operatorInstructionDigest?: string;
  approvalDigest?: string;
  acknowledgeExposure?: true;
  decision: Decision;
  answerer: Answerer;
  reasons?: readonly string[];
  takeover?: true;
  acknowledgeProtected?: string;
  integrateOnPass?: { acknowledgeProtected: readonly string[] };
};
type ExpectedDecisionRule = {
  ruleId: string | undefined;
  ruleName: string | undefined;
};
type HumanReviewTarget = Pick<IntegrationContent, "goalId" | "candidate"> & {
  base?: string;
  remoteBase?: string | null;
};
type PrReviewTarget = { goalId: string; pr: PublishPullRequest | undefined };

const taskTimelineTaskKinds = [
  "task.registered",
  "task.auto-registered",
  "task.retried",
  "task.status",
  "task.superseded",
  "task.withdrawn",
  "task.integrated",
  "task.approval-carried",
  "task.budget-exceeded",
  "task.scope-requested",
  "task.review-feedback",
  "host-check.started",
  "host-check.finished",
  "host-check.passed",
  "host-check.skipped",
] as const;
const taskTimelineExecutionKinds = [
  "execution.started",
  "execution.finished",
  "environment.started",
  "environment.finished",
  "environment.package-diff",
] as const;
// Older events fall off a long record; the latest attempts stay complete.
const taskTimelineEventLimit = 600;

function sqlList(values: readonly string[]) {
  return values.map((value) => `'${value}'`).join(", ");
}

/** One stored event in a Task's record. `data` is the event's own JSON. */
export type TaskTimelineEvent = {
  readonly id: string;
  readonly position: number;
  readonly at: string;
  readonly kind: string;
  readonly subjectId: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly sessionId: string | null;
  readonly executionId: string | null;
  readonly actor: string | null;
  readonly mode: string | null;
};

export type GoalTimelineEvent = Pick<
  TaskTimelineEvent,
  "id" | "position" | "at" | "kind" | "data"
> & {
  readonly taskRef?: string;
  readonly replacementRef?: string;
  readonly authorization?: { id: string; reason: string };
};

export type RecentGoalEvent = GoalTimelineEvent & { readonly goalRef: string };

type GoalEventRow = Pick<
  GoalTimelineEvent,
  "id" | "position" | "at" | "kind"
> & {
  data: string;
};

const goalTimelineRawLimit = 200;
const goalEventColumns = "e.id, e.rowid AS position, e.at, e.kind, e.data";
const goalTaskStatuses = [
  "running",
  "failed",
  "succeeded",
  "cancelled",
  "awaiting-integration",
  "awaiting-host-check",
];
const recentTaskStatuses = [
  "failed",
  "succeeded",
  "awaiting-integration",
  "awaiting-host-check",
];
const goalTaskMilestones = `subject_kind = 'task' AND (
  kind IN ('task.registered', 'task.auto-registered', 'task.retried',
    'task.superseded', 'task.withdrawn', 'task.integrated',
    'host-check.finished', 'host-check.passed', 'host-check.skipped')
  OR (kind = 'task.status' AND json_extract(data, '$.status') IN (${sqlList(goalTaskStatuses)}))
)`;
const observedPrState = `kind = 'publish.polled' AND
  json_extract(data, '$.record.pr.state') IN ('merged', 'closed')`;
const goalMilestones = `subject_kind = 'goal' AND (
  kind IN ('goal.registered', 'goal.proposed', 'goal.planning-pinned',
    'goal.status', 'goal.auto-merge-set', 'goal.exported', 'publish.pr-opened',
    'publish.pr-merged', 'publish.pr-closed', 'publish.auto-merge-set',
    'publish.auto-merge-unavailable', 'publish.completed-manually', 'publish.failed')
  OR kind GLOB 'goal.decomposition-*' OR kind GLOB 'goal.discard-*'
  OR (${observedPrState})
)`;
const goalProposalMilestones =
  "subject_kind = 'proposal' AND kind IN ('goal.proposed', 'proposal.decided')";
const goalRecordMilestones = `((${goalMilestones}) OR (${goalProposalMilestones}) OR (${goalTaskMilestones}))`;
const recentGoalMilestones = `(
  (subject_kind = 'task' AND (
    kind = 'task.scope-requested'
    OR (kind = 'task.status' AND json_extract(data, '$.status') IN (${sqlList(recentTaskStatuses)}))
  ))
  OR (subject_kind = 'goal' AND (
    kind IN ('publish.pr-opened', 'publish.pr-merged')
    OR (kind = 'goal.status' AND json_extract(data, '$.status') = 'done')
    OR (kind = 'publish.polled' AND json_extract(data, '$.record.pr.state') = 'merged')
  ))
)`;
const prEventNumber = `coalesce(json_extract(data, '$.record.pr.number'),
  json_extract(data, '$.prNumber'))`;
const prEventsWithState = `subject_kind = 'goal' AND kind GLOB 'publish.*' AND (
  json_type(data, '$.record.pr.state') = 'text'
  OR kind IN ('publish.pr-opened', 'publish.pr-merged', 'publish.pr-closed')
)`;
// Each index bounds the journal walk to the corresponding milestone source.
// The PR lookup uses Goal and PR number to seek directly to the prior state.
// Use a new index name when its definition changes.
const goalTimelineIndexSchema = `
  CREATE INDEX IF NOT EXISTS events_goal_record_milestones_v1 ON events(subject_id)
    WHERE ${goalRecordMilestones};
  CREATE INDEX IF NOT EXISTS events_recent_goal_milestones_v1 ON events(subject_kind)
    WHERE ${recentGoalMilestones};
  CREATE INDEX IF NOT EXISTS events_goal_pr_state_v1 ON events(subject_id, ${prEventNumber})
    WHERE ${prEventsWithState};
  CREATE INDEX IF NOT EXISTS executions_goal_decomposition_v1 ON executions(goal_id)
    WHERE actor = 'Planner' AND mode = 'task-decomposition'
      AND status IN ('succeeded', 'failed', 'timed-out');
`;

const taskPublishIndexSchema = `
  -- Remove development indexes superseded by the versioned indexes.
  DROP INDEX IF EXISTS events_task_publish_close_results;
  DROP INDEX IF EXISTS events_task_publish_branch_outcomes;
  CREATE INDEX IF NOT EXISTS events_task_publish_close_results_v1
    ON events(subject_id)
    WHERE kind = 'task.publish-result'
      AND json_extract(data, '$.step') = 'close-pr'
      AND json_extract(data, '$.state') = 'closed';
  CREATE INDEX IF NOT EXISTS events_task_publish_branch_outcomes_v1
    ON events(subject_id, kind)
    WHERE kind IN ('task.publish-authorized','task.publish-result','task.publish-failed')
      AND json_extract(data, '$.step') = 'delete-branch';
`;

// A poll can record later changes to an already merged or closed PR. Only
// the first observation of the new state (for that PR number) is a milestone.
const prStateChanged = `(
  e.kind <> 'publish.polled' OR json_extract(e.data, '$.record.pr.state') IS NOT (
    SELECT coalesce(
      json_extract(prior.data, '$.record.pr.state'),
      CASE prior.kind WHEN 'publish.pr-opened' THEN 'open'
        WHEN 'publish.pr-merged' THEN 'merged' WHEN 'publish.pr-closed' THEN 'closed' END
    )
    FROM events prior INDEXED BY events_goal_pr_state_v1
    WHERE prior.subject_id = e.subject_id AND prior.rowid < e.rowid
      AND ${prEventsWithState}
      AND ${prEventNumber} = json_extract(e.data, '$.record.pr.number')
    ORDER BY prior.rowid DESC LIMIT 1
  )
)`;

export const goalTimelineSql = {
  own: `SELECT ${goalEventColumns}
    FROM events e INDEXED BY events_goal_record_milestones_v1
    WHERE e.subject_id = ?1 AND ${goalRecordMilestones} AND (${goalMilestones})
      AND ${prStateChanged}
    ORDER BY e.rowid DESC LIMIT ?2`,
  proposal: `SELECT ${goalEventColumns} FROM goals g
    CROSS JOIN events e INDEXED BY events_goal_record_milestones_v1 ON e.subject_id = g.proposal_id
    WHERE g.id = ?1 AND ${goalRecordMilestones} AND (${goalProposalMilestones})
    ORDER BY e.rowid DESC LIMIT ?2`,
  // Attempts can finish in a different order than they were queued.
  plan: `SELECT e.id, e.rowid AS position, e.at, 'goal.decomposition-finished' AS kind,
      json_object('status', x.status, 'taskCount', json_array_length(x.result_json, '$.proposals')) AS data
    FROM executions x INDEXED BY executions_goal_decomposition_v1
    CROSS JOIN events e ON e.rowid = (
      SELECT rowid FROM events INDEXED BY events_subject
      WHERE subject_id = x.id AND subject_kind = 'execution' AND kind = 'execution.finished'
      ORDER BY rowid DESC LIMIT 1
    )
    WHERE x.goal_id = ?1 AND x.actor = 'Planner' AND x.mode = 'task-decomposition'
      AND x.status IN ('succeeded', 'failed', 'timed-out')
    ORDER BY e.rowid DESC LIMIT ?2`,
  tasks: `WITH milestones AS MATERIALIZED (
      SELECT ${goalEventColumns}, t.ref AS taskRef, t.id AS taskId
      FROM tasks t INDEXED BY tasks_goal
      CROSS JOIN events e ON e.rowid IN (
        SELECT rowid FROM events INDEXED BY events_goal_record_milestones_v1
        WHERE subject_id = t.id AND ${goalRecordMilestones} AND (${goalTaskMilestones})
        ORDER BY rowid DESC LIMIT ?2
      )
      WHERE t.goal_id = ?1
      ORDER BY e.rowid DESC LIMIT ?2
    )
    SELECT m.id, m.position, m.at, m.kind, m.data, m.taskRef, r.ref AS replacementRef,
      a.id AS authorizationId, json_extract(a.data, '$.reason') AS reason
    FROM milestones m
    LEFT JOIN tasks r ON m.kind = 'task.superseded'
    AND r.id = json_extract(m.data, '$.replacementTaskId') AND r.goal_id = ?1
    LEFT JOIN events a ON m.kind IN ('task.retried', 'task.withdrawn', 'task.superseded')
      AND json_extract(m.data, '$.origin.kind') = 'actor'
      AND a.id = json_extract(m.data, '$.origin.authorization')
      AND a.kind = 'concierge.action-authorized' AND a.subject_kind = 'actor'
      AND a.subject_id = 'Concierge' AND json_extract(a.data, '$.taskId') = m.taskId
    ORDER BY m.position DESC LIMIT ?2`,
};

// Drop repeated PR observations before the ceiling and cancelled Goals after it.
const recentGoalCandidates = (kind: "goal" | "task") => `
  WITH candidates AS MATERIALIZED (
    SELECT ${goalEventColumns}, e.subject_id AS subjectId
    FROM events e INDEXED BY events_recent_goal_milestones_v1
    WHERE e.subject_kind = '${kind}' AND ${recentGoalMilestones}
      ${kind === "goal" ? `AND ${prStateChanged}` : ""}
    ORDER BY e.rowid DESC LIMIT ?2
  )`;

export const recentGoalEventsSql = {
  goals: `${recentGoalCandidates("goal")}
    SELECT c.id, c.position, c.at, c.kind, c.data, g.ref AS goalRef
    FROM candidates c JOIN goals g ON g.id = c.subjectId
    WHERE g.status <> 'cancelled'
    ORDER BY c.position DESC LIMIT ?1`,
  tasks: `${recentGoalCandidates("task")}
    SELECT c.id, c.position, c.at, c.kind, c.data, g.ref AS goalRef, t.ref AS taskRef
    FROM candidates c JOIN tasks t ON t.id = c.subjectId
    JOIN goals g ON g.id = t.goal_id
    WHERE g.status <> 'cancelled'
    ORDER BY c.position DESC LIMIT ?1`,
};

function parseGoalEvent<Row extends GoalEventRow>({ data, ...row }: Row) {
  return { ...row, data: JSON.parse(data) as GoalTimelineEvent["data"] };
}

interface InboxMergeInputs {
  goals: Map<string, ReturnType<OrchestratorStore["goalAutoMerge"]>>;
  tierRule?: ReviewAutoMerge;
  humanReviewPaths?: ReturnType<OrchestratorStore["humanReviewPathRules"]>;
  reviewRulesVersion?: string;
  legacyChecks?: { checkVersion: string | null; verificationVersion?: string };
  checks?: CheckConfiguration;
}

export class OrchestratorStore {
  readonly #db: Connection;
  readonly #readLocalMain: LocalMainReader;
  readonly #toolchainProfile: BunProfileName;
  readonly #researchLimits: Required<ResearchLimits>;
  readonly #maxActiveTasksPerGoal: number;
  #closed = false;
  #writeFailed = false;
  #changingGoalBranch = false;
  #goalBranchWriteDone: Promise<void> | undefined;
  #readV2CheckVersions?: () => {
    checkVersion: string | null;
    verificationVersion?: string;
  };
  #v2CheckConfiguration?: CheckConfiguration;
  #readV2AutoMergeRule?: () => ReviewAutoMerge | undefined;
  #readHumanReviewPaths?: HumanReviewReader;
  #readIntegrationProtectedPaths?: () => readonly string[];
  #reviewSnapshot:
    | {
        paths: Map<string, readonly string[] | null>;
        enabled: Map<string, boolean>;
      }
    | undefined;
  #publishConfig: PublishConfig = publishDefaults;
  #workflow: Workflow = "v1";
  #v2Runtime = false;
  #nextTaskSource: NextTaskSource | undefined;
  #outputLanguageConfig: OutputLanguageConfig | null = null;

  private constructor(
    db: Connection,
    readLocalMain: LocalMainReader,
    verificationProfile?: ProfileName,
    options?: StoreOptions,
  ) {
    const { maxActiveTasksPerGoal = 1, researchLimits } = options ?? {};
    this.#db = db;
    this.#readLocalMain = readLocalMain;
    this.#toolchainProfile = targetToolchainProfile(verificationProfile);
    this.#maxActiveTasksPerGoal = integer(
      maxActiveTasksPerGoal,
      1,
      MAX_VM_JOB_SLOTS,
    );
    this.#researchLimits = {
      maxCalls: integer(
        researchLimits?.maxCalls ?? defaultResearchLimits.maxCalls,
        0,
        Number.MAX_SAFE_INTEGER,
      ),
      maxConcurrent: integer(
        researchLimits?.maxConcurrent ?? defaultResearchLimits.maxConcurrent,
        0,
        Number.MAX_SAFE_INTEGER,
      ),
    };
  }

  static open(
    filename: string,
    readLocalMain: LocalMainReader,
    verificationProfile?: ProfileName,
    options?: StoreOptions,
  ): OrchestratorStore {
    let db: Connection | undefined;
    try {
      if (
        (readLocalMain !== null && typeof readLocalMain !== "function") ||
        typeof filename !== "string" ||
        filename === "" ||
        filename === ":memory:" ||
        filename.startsWith("file:") ||
        filename.includes("\0")
      )
        throw new Error();
      try {
        closeSync(openSync(filename, "wx", 0o600));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const file = lstatSync(filename);
      if (!file.isFile() || (file.mode & 0o077) !== 0) throw new Error();
      const connection = new Database(filename, {
        create: false,
        strict: true,
      });
      db = connection;
      connection.exec(
        "PRAGMA busy_timeout=1000; PRAGMA foreign_keys=OFF; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON",
      );
      connection
        .transaction(() => {
          const id = connection
            .query<{ application_id: number }>("PRAGMA application_id")
            .get()?.application_id;
          let version = 0;
          if (
            id === 0 &&
            !connection.query("SELECT name FROM sqlite_schema LIMIT 1").get()
          ) {
            connection.exec(
              `${schema} ${refsMigration} ${publishAuditSchema} PRAGMA application_id=${applicationId};`,
            );
          } else if (id !== applicationId) {
            throw new Error();
          } else {
            version = connection
              .query<{ user_version: number }>("PRAGMA user_version")
              .get()!.user_version;
            if (version === 0) {
              // SQLite requires rebuilding tables to extend CHECK constraints.
              for (const [table, definition] of [
                ["proposals", proposalColumnsSql],
                ["tasks", taskColumnsSql],
              ]) {
                connection.exec(`
                  CREATE TABLE next_${table} (${definition}) STRICT;
                  INSERT INTO next_${table} SELECT * FROM ${table};
                  DROP TABLE ${table};
                  ALTER TABLE next_${table} RENAME TO ${table};
                `);
              }
              connection.exec(`
                CREATE INDEX tasks_goal ON tasks(goal_id);
                CREATE TABLE integration_approval_runs (${approvalRunColumnsSql}) STRICT;
              `);
              if (connection.query("PRAGMA foreign_key_check").get())
                throw new Error();
            } else if (version === 2) {
              connection.exec(`
                CREATE TABLE next_integration_approval_runs (${approvalRunColumnsSql}) STRICT;
                INSERT INTO next_integration_approval_runs SELECT * FROM integration_approval_runs;
                DROP TABLE integration_approval_runs;
                ALTER TABLE next_integration_approval_runs RENAME TO integration_approval_runs;
              `);
              if (connection.query("PRAGMA foreign_key_check").get())
                throw new Error();
            } else if (
              version !== 3 &&
              version !== 4 &&
              version !== 5 &&
              version !== 6 &&
              version !== 7 &&
              version !== 8 &&
              version !== 9 &&
              version !== 10 &&
              version !== 11 &&
              version !== 12 &&
              version !== 13 &&
              version !== 14 &&
              version !== 15 &&
              version !== 16 &&
              version !== 17 &&
              version !== 18 &&
              version !== 19 &&
              version !== 20 &&
              version !== 21 &&
              version !== 22 &&
              version !== 23 &&
              version !== 24 &&
              version !== 25 &&
              version !== 26 &&
              version !== 27 &&
              version !== schemaVersion
            ) {
              throw new Error();
            }
            if (version === 0 || version === 2 || version === 3) {
              connection.exec(`
                ALTER TABLE actor_sessions ADD COLUMN snapshot_commit TEXT;
                ALTER TABLE goals ADD COLUMN planning_commit TEXT;
                ALTER TABLE goals ADD COLUMN base_commit TEXT;
              `);
            }
            if (version < 6) {
              if (version !== 5) connection.exec(inboxSeenSchema);
              // Legacy defaults keep their precedence until explicitly set again.
              connection.exec(`
                ${delegationSchema}
                ALTER TABLE project_policy ADD COLUMN explicit_json TEXT NOT NULL DEFAULT '[]';
                ALTER TABLE integration_approval_runs RENAME TO proposal_approval_runs;
                CREATE TABLE next_approvals (${approvalColumnsSql}) STRICT;
                INSERT INTO next_approvals SELECT id, proposal_id, gate, digest,
                  policy, policy_source, answerer_kind, answerer_json, decision,
                  at, NULL, NULL FROM approvals;
                DROP TABLE approvals;
                ALTER TABLE next_approvals RENAME TO approvals;
              `);
              if (connection.query("PRAGMA foreign_key_check").get())
                throw new Error();
            }
            if (version < 7) connection.exec(refsMigration);
            if (
              version < 23 &&
              (version < 10 ||
                !connection
                  .query(
                    "SELECT 1 FROM sqlite_schema WHERE name = 'events' AND instr(sql, ?) > 0",
                  )
                  .get("WHEN 'research.recorded' THEN"))
            ) {
              connection.exec(rebuildEvents);
              if (version >= 20) connection.exec(memorySessionWritesIndex);
            }
            if (version < 9) connection.exec(publishAuditSchema);
            if (version < 10) {
              for (const [table, definition] of [
                ["proposals", proposalColumnsSql],
                ["tasks", taskColumnsSql + ", ref TEXT NOT NULL DEFAULT ''"],
              ]) {
                connection.exec(`
                  CREATE TABLE next_${table} (${definition}) STRICT;
                  INSERT INTO next_${table} SELECT * FROM ${table} ORDER BY rowid;
                  DROP TABLE ${table};
                  ALTER TABLE next_${table} RENAME TO ${table};
                `);
              }
              connection.exec(`
                CREATE TABLE next_approvals (${hostCheckApprovalColumnsSql}) STRICT;
                INSERT INTO next_approvals SELECT id, proposal_id, gate, digest, policy,
                  policy_source, answerer_kind, answerer_json, decision, at,
                  policy_details_json, reasons_json, NULL, NULL FROM approvals ORDER BY rowid;
                DROP TABLE approvals;
                ALTER TABLE next_approvals RENAME TO approvals;
                CREATE INDEX tasks_goal ON tasks(goal_id);
                CREATE UNIQUE INDEX tasks_ref ON tasks(ref COLLATE NOCASE);
                CREATE TRIGGER tasks_ref_required BEFORE INSERT ON tasks
                  WHEN NEW.ref = '' BEGIN SELECT RAISE(ABORT, 'ref required'); END;
                CREATE TRIGGER tasks_ref_immutable BEFORE UPDATE OF ref ON tasks
                  WHEN NEW.ref <> OLD.ref BEGIN SELECT RAISE(ABORT, 'immutable ref'); END;
              `);
              if (connection.query("PRAGMA foreign_key_check").get())
                throw new Error();
            }
            if (
              version < 12 &&
              connection
                .query(
                  "SELECT 1 FROM sqlite_schema WHERE name = 'host_check_runs'",
                )
                .get()
            ) {
              connection.exec(`
                CREATE TABLE next_host_check_runs (${hostCheckRunColumns}) STRICT;
                INSERT INTO next_host_check_runs (rowid, proposal_id, task_id, retries,
                  status, check_name, msb_home, pid, integration_proposal_id)
                  SELECT rowid, * FROM host_check_runs;
                DROP TABLE host_check_runs;
                ALTER TABLE next_host_check_runs RENAME TO host_check_runs;
              `);
              if (connection.query("PRAGMA foreign_key_check").get())
                throw new Error();
            }
          }
          connection.exec(hostCheckInputsSchema);
          connection.exec(hostCheckRunsSchema);
          connection.exec(executionBaselineSchema);
          connection.exec(executionTaskIndexSchema);
          connection.exec(goalTimelineIndexSchema);
          connection.exec(taskPublishIndexSchema);
          connection.exec(stallAuditIndex);
          connection.exec(operatorDeviceSchema);
          // Version 13: durable automatic Goal decomposition.
          if (version < 13) {
            connection.exec(`
              CREATE TABLE goal_decompositions (
                goal_id TEXT PRIMARY KEY REFERENCES goals(id),
                reserved_id TEXT NOT NULL UNIQUE,
                execution_id TEXT UNIQUE REFERENCES executions(id),
                blocked_reason TEXT CHECK (blocked_reason = 'enqueue-failed'),
                CHECK (execution_id IS NULL OR (execution_id = reserved_id AND blocked_reason IS NULL))
              ) STRICT;
            `);
          }
          // Version 14: private instructions keyed by retry attempt.
          if (version < 14) {
            connection.exec(`
              CREATE TABLE task_retry_notes (
                task_id TEXT NOT NULL REFERENCES tasks(id),
                attempt INTEGER NOT NULL,
                note TEXT NOT NULL,
                PRIMARY KEY (task_id, attempt)
              ) STRICT;
            `);
          }
          // Version 15: replay the operator's Task retirement events.
          if (version < 15) {
            connection.exec(`
              CREATE TABLE IF NOT EXISTS task_supersessions (
                task_id TEXT PRIMARY KEY REFERENCES tasks(id),
                replacement_task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
                proposal_id TEXT NOT NULL REFERENCES proposals(id),
                at TEXT NOT NULL
              ) STRICT;
              CREATE TABLE IF NOT EXISTS task_withdrawals (
                task_id TEXT PRIMARY KEY REFERENCES tasks(id),
                at TEXT NOT NULL
              ) STRICT;
              INSERT INTO task_supersessions
                SELECT subject_id, json_extract(data, '$.replacementTaskId'),
                  json_extract(data, '$.proposalId'), at
                FROM events WHERE subject_kind = 'task' AND kind = 'task.superseded';
              INSERT INTO task_withdrawals
                SELECT subject_id, at FROM events
                WHERE subject_kind = 'task' AND kind = 'task.withdrawn';
            `);
            if (connection.query("PRAGMA foreign_key_check").get())
              throw new Error();
          }
          // Version 16: one pending Concierge supersede draft per Task. Drafts
          // are not proposals, because every proposal kind can be answered or
          // approved, and a draft only prefills the operator's form.
          if (version < 16) {
            connection.exec(`
              CREATE TABLE IF NOT EXISTS task_supersede_drafts (
                task_id TEXT PRIMARY KEY REFERENCES tasks(id),
                session_id TEXT NOT NULL,
                content_json TEXT NOT NULL CHECK (json_valid(content_json)),
                digest TEXT NOT NULL,
                revision TEXT NOT NULL,
                at TEXT NOT NULL
              ) STRICT;
            `);
          }
          if (version < 17) connection.exec(hostCheckCarryOversSchema);
          if (version < 18) connection.exec(projectInstructionsSchema);
          if (version < 19) connection.exec(memorySchema);
          if (version < 20) connection.exec(memoryReviewSchema);
          if (version < 21) connection.exec(goalDependencyReleaseSchema);
          if (version < 22) {
            connection.exec(scopeGrantsSchema);
            migrateScopeGrowthSettings(connection, id === applicationId);
          }
          if (version < 23)
            connection.exec(`
              ${researchCallsTable(
                "research_calls",
                `CHECK ((question IS NULL) = (status = 'refused')),
                 CHECK ((question_sha256 IS NULL) = (status = 'refused'))`,
              )}
              ${researchCallsIndexes}
            `);
          // Version 24: a credential hit at launch scrubs the question and digest.
          // Version 25: recovery can also scrub interrupted requests that never started.
          if (version < 25)
            connection.exec(`
              ${researchCallsTable(
                "next_research_calls",
                `CHECK ((question IS NULL) = (question_sha256 IS NULL)),
                 CHECK (CASE
                   WHEN status = 'refused' THEN question IS NULL
                   WHEN status = 'failed' AND failure_code = 'credential-leak' THEN 1
                   WHEN status = 'failed' AND failure_code = 'interrupted' AND started_at IS NULL THEN 1
                   ELSE question IS NOT NULL
                 END)`,
              )}
              INSERT INTO next_research_calls (rowid, id, caller_execution_id, caller_actor,
                goal_id, task_id, question, question_sha256, status, failure_code, report_json,
                report_sha256, researcher_execution_id, created_at, started_at, finished_at)
                SELECT rowid, * FROM research_calls ORDER BY rowid;
              DROP TABLE research_calls;
              ALTER TABLE next_research_calls RENAME TO research_calls;
              ${researchCallsIndexes}
            `);
          if (version < 26) connection.exec(workflowSchema);
          if (version < 27) connection.exec(goalPlanningSchema);
          connection.exec(goalNoteArchiveSchema);
          if (version < 27) {
            const at = new Date().toISOString();
            const audit: WorkflowAudit = {
              at,
              append: (kind, subject, id, data) => {
                const eventId = randomUUID();
                connection
                  .query(
                    "INSERT INTO events VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)",
                  )
                  .run(
                    eventId,
                    at,
                    kind,
                    subject,
                    id,
                    canonicalJson(data, eventDataLimit),
                  );
                return eventId;
              },
            };
            const goals = connection
              .query<GoalRow>(
                `
              SELECT g.id, g.proposal_id AS proposalId, g.ref, g.created_at AS createdAt,
                g.content_json AS contentJson, g.digest, g.status, g.planning_commit AS planningCommit,
                g.base_commit AS baseCommit FROM goals g JOIN goal_workflows w ON w.goal_id = g.id
              WHERE w.workflow = 'v2' ORDER BY g.rowid
            `,
              )
              .iterate();
            for (const row of goals)
              seedGoalNote(connection, audit, goalRecord(row));
          }
          connection.exec(checkEvidenceSchema);
          connection.exec(goalPlannerAskSchema);
          connection.exec(decisionHistoryIndex);
          connection.exec(
            "CREATE INDEX IF NOT EXISTS check_runs_host ON check_runs(location) WHERE location = 'host' AND status <> 'skipped'",
          );
          connection.exec(taskPacingProposalSchema);
          // This constraint also applies to workflow rows created by the
          // original v26 schema. Install it under the schema write lock.
          connection.exec(terminalStageTrigger);
          if (
            version < 28 &&
            !connection
              .query(
                "SELECT 1 FROM pragma_table_info('actor_sessions') WHERE name = 'session_kind'",
              )
              .get()
          )
            connection.exec(`
              ALTER TABLE actor_sessions ADD COLUMN session_kind TEXT NOT NULL
                DEFAULT 'resident' CHECK (session_kind IN ('resident', 'interactive', 'scheduler'));
            `);
          if (version < schemaVersion)
            connection.exec(`PRAGMA user_version=${schemaVersion}`);
        })
        .immediate();
      connection.exec("PRAGMA foreign_keys=ON");
      if (
        connection
          .query<{ journal_mode: string }>("PRAGMA journal_mode=WAL")
          .get()?.journal_mode !== "wal"
      )
        throw new Error();
      return new OrchestratorStore(
        connection,
        readLocalMain,
        verificationProfile,
        options,
      );
    } catch {
      try {
        db?.close();
      } catch {
        /* Keep SQLite diagnostics private. */
      }
      throw new OrchestratorStoreError("open-failed");
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#db.close();
    } catch {
      throw new OrchestratorStoreError("closed");
    }
  }

  operatorDeviceRead<T>(read: (db: Connection) => T): T {
    return this.#read(() => read(this.#db));
  }

  /** Device mutations and their audit events share the journal transaction. */
  operatorDeviceWrite<T>(
    write: (
      db: Connection,
      audit: (kind: OperatorDeviceEvent, id: string, data: object) => void,
    ) => T,
  ): T {
    return this.#write((at) =>
      write(this.#db, (kind, id, data) => {
        this.#event(at, kind, "operator-device", id, data);
      }),
    );
  }

  workflowRead<T>(read: (db: Connection) => T): T {
    return this.#read(() => read(this.#db));
  }

  /** Workflow records and their audit events share the journal transaction. */
  workflowWrite<T>(write: (db: Connection, audit: WorkflowAudit) => T): T {
    return this.#workflowWrite(write);
  }

  observeTaskStalls(settings: StallSettings = {}, clock = Date.now): void {
    const dataVersion = () =>
      this.#db.query<{ data_version: number }>("PRAGMA data_version").get()!
        .data_version;
    const { version, events } = this.workflowRead((db) => {
      const version = dataVersion();
      const events = db
        .transaction(() => {
          const waitingGoals = new Map<string, boolean>();
          return planStallEvents(
            db,
            settings,
            clock(),
            (taskId) => {
              const task = taskRecord(required(this.#task(taskId)));
              if (!waitingGoals.has(task.goalId))
                waitingGoals.set(task.goalId, this.#goalWaiting(task.goalId));
              return (
                waitingGoals.get(task.goalId) === true ||
                task.content.dependsOn.some(
                  (id) =>
                    this.#taskDependency(task.goalId, id)?.status !==
                    "succeeded",
                )
              );
            },
            this.#v2Runtime,
          );
        })
        .deferred();
      return { version, events };
    });
    if (!events.length) return;
    this.#workflowWrite((_db, audit) => {
      try {
        // Discard stale observations if another connection committed meanwhile.
        if (dataVersion() !== version) return;
        for (const event of events) audit.append(...event);
      } catch {
        // A failed diagnostic append rolls back without quarantining the writer.
        throw new OrchestratorStoreError("write-failed");
      }
    }, true);
  }

  recordTaskCandidateCreated(taskId: string, commit: string): void {
    const id = identifier(taskId);
    const candidate = gitCommit(commit);
    this.#workflowWrite((db, audit) => {
      const recorded = db
        .query(
          `SELECT 1 FROM events
        WHERE subject_kind = 'task' AND subject_id = ? AND kind = 'task.candidate-created'
          AND json_extract(data, '$.commit') = ? LIMIT 1`,
        )
        .get(id, candidate);
      if (!recorded)
        audit.append("task.candidate-created", "task", id, {
          commit: candidate,
        });
    }, true);
  }

  #workflowAudit(at: string): WorkflowAudit {
    return {
      at,
      append: (kind, subject, id, data) =>
        this.#event(at, kind, subject, id, data),
    };
  }

  #workflowWrite<T>(
    write: (db: Connection, audit: WorkflowAudit) => T,
    allowBusyAtStart = false,
  ): T {
    return this.#write((at) => {
      try {
        return write(this.#db, this.#workflowAudit(at));
      } catch (error) {
        if (error instanceof ContractError)
          throw new OrchestratorStoreError("invalid-params");
        throw error;
      }
    }, allowBusyAtStart);
  }

  configureWorkflow(mode: Workflow): void {
    if (this.#v2Runtime && mode !== "v2")
      throw new OrchestratorStoreError(workflowV1Removed);
    this.#workflow = mode;
  }

  enableV2Runtime(): void {
    this.#workflow = "v2";
    this.#v2Runtime = true;
    this.#publishConfig = { ...this.#publishConfig, autoMerge: "off" };
  }

  get v2Runtime(): boolean {
    return this.#v2Runtime;
  }

  assertWorkflowV2Startup(): void {
    let report: ReturnType<typeof projectWorkflowV1>;
    try {
      report = this.workflowRead((db) =>
        db.transaction(() => projectWorkflowV1(db)).deferred(),
      );
    } catch {
      throw new Error(
        "workflow-v1-read-failed. Run agent-bootstrap doctor --workflow-v1.",
      );
    }
    if (report.sideEffects.length) {
      const evidence = report.sideEffects
        .slice(0, 20)
        .map(({ code, goal, task, prNumber, proposalId }) =>
          [
            code,
            goal,
            task,
            prNumber === undefined ? undefined : `PR #${prNumber}`,
            proposalId,
          ]
            .filter(Boolean)
            .join(" "),
        );
      throw new Error(
        `workflow-v1-cutover-blocked (${report.sideEffects.length}). ${evidence.join(", ")}. Run agent-bootstrap doctor --workflow-v1.`,
      );
    }
  }

  #existingGoalWorkflow(id: string): Workflow | undefined {
    return this.workflowRead((db) => {
      const goal = this.#goal(id);
      if (goal) return goalWorkflow(db, goal.id);
    });
  }

  isLegacyGoal(id: string): boolean {
    return this.#v2Runtime && this.#existingGoalWorkflow(id) === "v1";
  }

  assertCurrentGoal(id: string): void {
    if (!this.#v2Runtime) return;
    const workflow = this.#existingGoalWorkflow(id);
    if (workflow === undefined) throw new OrchestratorStoreError("not-found");
    if (workflow === "v1") throw new OrchestratorStoreError(workflowV1Removed);
  }

  isCurrentProposal(proposal: ReturnType<typeof proposalRecord>): boolean {
    if (!this.#v2Runtime) return true;
    return (
      proposal.kind === "goal" ||
      (proposal.kind === "task" &&
        this.#existingGoalWorkflow(proposal.content.goalId) === "v2")
    );
  }

  assertCurrentProposal(id: string): void {
    if (!this.#v2Runtime) return;
    this.#read(() => {
      if (
        !this.isCurrentProposal(
          proposalRecord(required(this.#proposal(identifier(id)))),
        )
      )
        throw new OrchestratorStoreError(workflowV1Removed);
    });
  }

  configureNextTaskSource(source: NextTaskSource): void {
    this.#nextTaskSource = source;
  }

  get configuredWorkflow(): Workflow {
    return this.#workflow;
  }

  configureV2MergeVersions(
    readCheckVersions: () => {
      checkVersion: string | null;
      verificationVersion?: string;
    },
    readAutoMergeRule: () => ReviewAutoMerge | undefined,
  ) {
    this.#readV2CheckVersions = readCheckVersions;
    this.#readV2AutoMergeRule = readAutoMergeRule;
  }

  configureV2Checks(configuration: CheckConfiguration) {
    this.#v2CheckConfiguration = configuration;
  }

  v2ReviewRulesVersion(_goalId: string) {
    return this.#v2ReviewRulesVersion();
  }

  v2ReviewAutoMerge() {
    return this.#readV2AutoMergeRule?.() ?? defaultReviewAutoMerge;
  }

  v2PinnedCheckConfiguration(
    state: V2Task,
    configuration = this.#v2CheckConfiguration,
  ) {
    if (configuration && state.baseMainCommit && state.candidateCommit)
      return pinnedCheckConfiguration(
        configuration,
        state.baseMainCommit,
        state.candidateCommit,
      );
  }

  v2MergeVersions(state: V2Task) {
    return this.#v2MergeVersions(state);
  }

  #v2MergeVersions(
    state: V2Task,
    inbox?: InboxMergeInputs,
  ): {
    checkVersion: string | null;
    verificationVersion?: string;
    reviewRulesVersion: string;
    tierRule: ReviewAutoMerge;
    goalAutoMerge: ReturnType<OrchestratorStore["goalAutoMerge"]>;
    inputsUnavailable?: true;
    privateHumanPaths: readonly string[];
    humanPathPolicyUnavailable: boolean;
    pinnedChecks?: ReturnType<typeof pinnedCheckConfiguration>;
  } {
    let reviewRulesVersion = "";
    let tierRule = defaultReviewAutoMerge;
    // A custom matcher without a versioned pattern source cannot attest its
    // policy for an automatic approval.
    const humanPathPolicyUnavailable =
      !!this.#readHumanReviewPaths?.matchPaths &&
      !this.#readHumanReviewPaths.privatePatterns;
    let privateHumanPaths: readonly string[] = [];
    const goalAutoMerge =
      inbox?.goals.get(state.goalId) ?? this.goalAutoMerge(state.goalId);
    inbox?.goals.set(state.goalId, goalAutoMerge);
    try {
      tierRule = inbox
        ? (inbox.tierRule ??= this.v2ReviewAutoMerge())
        : this.v2ReviewAutoMerge();
      const humanReviewPaths = inbox
        ? (inbox.humanReviewPaths ??= this.humanReviewPathRules())
        : this.humanReviewPathRules();
      privateHumanPaths = humanReviewPaths.privatePatterns;
      reviewRulesVersion = inbox
        ? (inbox.reviewRulesVersion ??= this.#v2ReviewRulesVersion(
            tierRule,
            humanReviewPaths,
          ))
        : this.#v2ReviewRulesVersion(tierRule, humanReviewPaths);
      const configuration = inbox ? inbox.checks : this.#v2CheckConfiguration;
      if (configuration && state.baseMainCommit && state.candidateCommit) {
        const evidence = this.workflowRead((db) =>
          v2CheckGateEvidence(db, state),
        );
        const current = this.v2PinnedCheckConfiguration(state, configuration)!;
        if (
          evidence ||
          current.baseChecks ||
          current.candidateChecks ||
          current.definitionChanged
        ) {
          const checkVersion =
            evidence?.gates.length &&
            evidence.configVersion === current.configVersion &&
            evidence.reviewRuleVersion === reviewRulesVersion
              ? state.checkDigest
              : null;
          // The legacy verification suite is not used by configured Checks.
          return {
            checkVersion,
            reviewRulesVersion,
            tierRule,
            goalAutoMerge,
            privateHumanPaths,
            humanPathPolicyUnavailable,
            pinnedChecks: current,
          };
        }
      }
      const readLegacy = () =>
        this.#readV2CheckVersions?.() ?? { checkVersion: null };
      const legacy = inbox
        ? (inbox.legacyChecks ??= readLegacy())
        : readLegacy();
      const checkedUnder = this.workflowRead((db) =>
        v2LegacyVerificationReviewRules(db, state),
      );
      return {
        ...legacy,
        ...(checkedUnder &&
          checkedUnder !== reviewRulesVersion && { checkVersion: null }),
        reviewRulesVersion,
        tierRule,
        goalAutoMerge,
        privateHumanPaths,
        humanPathPolicyUnavailable,
      };
    } catch (error) {
      // A parsed but invalid candidate declaration is evidence of a change.
      if (error instanceof CandidateCheckDeclarationError)
        return {
          checkVersion: null,
          reviewRulesVersion,
          tierRule,
          goalAutoMerge,
          privateHumanPaths,
          humanPathPolicyUnavailable,
        };
      return {
        checkVersion: null,
        reviewRulesVersion,
        tierRule,
        goalAutoMerge,
        privateHumanPaths,
        humanPathPolicyUnavailable,
        inputsUnavailable: true,
      };
    }
  }

  #v2ReviewRulesVersion(
    tier = this.v2ReviewAutoMerge(),
    humanReviewPaths = this.humanReviewPathRules(),
  ) {
    return contentDigest({
      humanReviewPaths,
      repositoryControlPathsVersion: 3,
      tier: {
        mode: tier.mode,
        ...(tier.mode === "ai-tier" && {
          ...(tier.maxChangedFiles !== undefined && {
            maxChangedFiles: tier.maxChangedFiles,
          }),
          ...(tier.maxChangedLines !== undefined && {
            maxChangedLines: tier.maxChangedLines,
          }),
        }),
      },
    });
  }

  v2ReviewRun(db: Connection, state: V2Task) {
    return db
      .query<{ run: string }>(
        `SELECT json_extract(data, '$.run') AS run
      FROM events WHERE subject_id = ? AND kind = 'task.ai-review-passed'
        AND json_extract(data, '$.head') = ? AND json_extract(data, '$.base') = ?
        AND json_extract(data, '$.journalAttempt') = ? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(
        state.taskId,
        state.candidateCommit,
        state.baseMainCommit,
        state.journalAttempt,
      )?.run;
  }

  #v2ApprovalVoided(db: Connection, state: V2Task) {
    const latest = v2LatestReviewDecision(db, state.taskId)?.data;
    return (
      latest?.changed?.includes("goalAutoMergeRevision") &&
      latest.tuple?.journalAttempt === state.journalAttempt &&
      latest.tuple?.head === state.candidateCommit &&
      latest.tuple?.base === state.baseMainCommit
    );
  }

  async evaluateV2ReviewTier(
    state: V2Task,
    gitDir: string | undefined,
    versions: ReturnType<OrchestratorStore["v2MergeVersions"]>,
    reviewRun: string | undefined,
  ): Promise<ReviewTier> {
    const { tierRule, goalAutoMerge } = versions;
    const { approvedCheck, voided, predicted, checksCurrent } =
      this.workflowRead((db) => ({
        checksCurrent: v2ChecksCurrent(db, state, versions),
        approvedCheck: !!db
          .query(
            `SELECT 1 FROM events e WHERE e.subject_id = ?1
        AND e.kind = 'task.operator-action' AND json_extract(e.data, '$.action') = 'approve-checks'
        AND (
          json_extract(e.data, '$.journalAttempt') = ?2 OR
          (json_extract(e.data, '$.journalAttempt') IS NULL AND EXISTS (
            SELECT 1 FROM events stage WHERE stage.subject_id = e.subject_id
              AND stage.kind = 'task.stage-changed'
              AND json_extract(stage.data, '$.revision') = json_extract(e.data, '$.revision')
              AND json_extract(stage.data, '$.attempt') = ?2
          ))
        ) LIMIT 1`,
          )
          .get(state.taskId, state.journalAttempt),
        voided: this.#v2ApprovalVoided(db, state),
        predicted: db
          .query<{ paths: string }>(
            `SELECT paths_json AS paths FROM footprints
        WHERE task_id = ? AND kind = 'predicted' ORDER BY rowid DESC LIMIT 1`,
          )
          .get(state.taskId)?.paths,
      }));
    const reasons: string[] = [];
    if (tierRule.mode === "human-only") reasons.push("project-human-only");
    if (!isTaskMergeMethod(goalAutoMerge.method))
      reasons.push("goal-auto-merge-off");
    if (approvedCheck) reasons.push("check-approval");
    if (voided) reasons.push("rule-approval-void");
    if (!reviewRun) reasons.push("ai-review-unavailable");
    if (!checksCurrent) reasons.push("check-evidence-unavailable");
    try {
      const { baseMainCommit: base, candidateCommit: head } = state;
      if (
        !base ||
        !head ||
        !gitDir ||
        versions.inputsUnavailable ||
        versions.humanPathPolicyUnavailable
      )
        throw new ContractError();
      const diff = await reviewDiff(gitDir, base, head);
      const human = this.matchHumanReviewPaths(
        diff.paths,
        versions.privateHumanPaths,
      );
      const checks = versions.pinnedChecks;
      const checkRules = [checks?.baseChecks, checks?.candidateChecks].flatMap(
        (config) =>
          config
            ? [
                ...config.protectedPaths,
                ...config.definitions.flatMap(({ inputs }) => inputs ?? []),
              ]
            : [],
      );
      const protectedPaths = humanReviewMatcher([
        ...BASE_PROTECTED_PATHS,
        ...new Set(checkRules),
      ])(diff.paths);
      const controlPaths = diff.paths.filter(isRepositoryControlPath);
      const paths = [
        ...new Set([...human, ...protectedPaths, ...controlPaths]),
      ].sort();
      const footprint = predicted ? (JSON.parse(predicted) as string[]) : [];
      const outsidePredicted = diff.paths.filter(
        (path) => !allowsPath(footprint, path),
      );
      if (human.length) reasons.push("human-review-paths");
      if (protectedPaths.length) reasons.push("protected-paths");
      if (controlPaths.length) reasons.push("repository-control-paths");
      if (
        tierRule.mode === "ai-tier" &&
        ((tierRule.maxChangedFiles !== undefined &&
          diff.paths.length > tierRule.maxChangedFiles) ||
          (tierRule.maxChangedLines !== undefined &&
            (diff.binary || diff.lines > tierRule.maxChangedLines)))
      )
        reasons.push("size-limit");
      if (tierRule.mode === "ai-tier" && !checks)
        reasons.push("diff-unavailable");
      return {
        tier: reasons.length ? "human" : "ai",
        reasons,
        paths: this.#v2TierPathPreview(paths, 2048),
        changedFiles: diff.paths.length,
        ...(diff.binary ? {} : { changedLines: diff.lines }),
        outsidePredicted: outsidePredicted.length,
        outsidePredictedPaths: this.#v2TierPathPreview(outsidePredicted, 768),
      };
    } catch {
      return {
        tier: "human",
        reasons: [...reasons, "diff-unavailable"],
        paths: [],
        outsidePredicted: 0,
        outsidePredictedPaths: [],
      };
    }
  }

  #v2TierPathPreview(paths: readonly string[], byteLimit: number) {
    const preview: string[] = [];
    let pathBytes = 0;
    for (const path of paths) {
      if (builtInCredentialMatch(path) || containsCredentialToken(path))
        continue;
      if (path.length > 256) continue;
      pathBytes += Buffer.byteLength(JSON.stringify(path)) + 1;
      if (preview.length === 32 || pathBytes > byteLimit) break;
      preview.push(path);
    }
    return preview;
  }

  v2CarryApproval(
    db: Connection,
    state: V2Task,
    versions: ReturnType<OrchestratorStore["v2MergeVersions"]>,
  ) {
    const source = v2RebaseApprovalSource(db, state);
    if (
      source?.kind !== "rule" ||
      !source.data.aiReviewRunId ||
      source.data.patchId !== state.patchId ||
      source.data.checkVersion !== state.checkDigest ||
      source.data.reviewRulesVersion !== versions.reviewRulesVersion ||
      source.data.goalAutoMergeRevision !== versions.goalAutoMerge.revision ||
      !isTaskMergeMethod(versions.goalAutoMerge.method) ||
      versions.tierRule.mode !== "ai-tier" ||
      !versions.pinnedChecks ||
      versions.humanPathPolicyUnavailable ||
      !v2ChecksCurrent(db, state, versions)
    )
      return null;
    return source;
  }

  /** True defers the review actor to the publisher or to the next tick. */
  async prepareV2CarriedReview(state: V2Task) {
    const carry = this.workflowRead((db) =>
      this.#v2CarriedReviewState(db, state),
    );
    if (carry) return carry === "carry-review-pending";
    const versions = this.v2MergeVersions(state);
    const source = this.workflowRead((db) =>
      this.v2CarryApproval(db, state, versions),
    );
    if (!source) return false;
    const tier = await this.evaluateV2ReviewTier(
      state,
      this.#v2CheckConfiguration?.gitDir,
      versions,
      source.data.aiReviewRunId,
    );
    if (tier.tier !== "ai") return false;
    this.workflowWrite((db, audit) => {
      if (
        v2Task(db, state.taskId)?.revision !== state.revision ||
        this.#hostCheckJob() ||
        goalNoteBoundaryHold(db, state.goalId) ||
        this.#goal(state.goalId)?.status !== "active" ||
        this.v2CarryApproval(db, state, this.v2MergeVersions(state))?.id !==
          source.id
      )
        return null;
      return transitionV2Task(db, audit, state.taskId, state.revision, {
        stage: "ai-review",
        reason: "carry-review-pending",
      });
    });
    // A stale write leaves the carry decision to the next conductor tick.
    return true;
  }

  #v2CarriedReviewState(db: Connection, state: V2Task) {
    if (state.stage !== "ai-review") return undefined;
    return db
      .query<{ reason: string }>(
        `SELECT json_extract(data, '$.reason') AS reason FROM events
      WHERE subject_id = ? AND kind = 'task.stage-changed'
        AND json_extract(data, '$.attempt') = ?
        AND json_extract(data, '$.reason') IN ('carry-review-pending', 'carry-review-unavailable')
      ORDER BY rowid DESC LIMIT 1`,
      )
      .get(state.taskId, state.journalAttempt)?.reason;
  }

  v2CarriedReviewPending(db: Connection, state: V2Task) {
    return this.#v2CarriedReviewState(db, state) === "carry-review-pending";
  }

  holdSuspendedV2Tasks(
    reason:
      | "publish-disabled"
      | "verification-unconfigured"
      | "workflow-v1-configured",
  ) {
    if (!this.hasV2Work()) return;
    this.workflowWrite((db, audit) => {
      for (const state of db
        .query<{
          taskId: string;
          stage: V2TaskChange["stage"];
          revision: number;
        }>(
          `SELECT s.task_id AS taskId, s.stage, s.revision FROM task_stages s
         JOIN goals g ON g.id = s.goal_id WHERE g.status = 'active'
          AND s.stage NOT IN ('done', 'withdrawn')
          AND (s.hold_reason IS NULL OR (? = 'workflow-v1-configured'
            AND s.hold_reason IN ('publish-disabled', 'verification-unconfigured')))`,
        )
        .all(reason)) {
        transitionV2Task(db, audit, state.taskId, state.revision, {
          stage: state.stage,
          reason,
          holdReason: reason,
        });
      }
    });
  }

  hasV2Workflow(): boolean {
    return (
      this.#workflow === "v2" ||
      this.#read(
        () =>
          this.#db
            .query(
              `SELECT 1 FROM goal_workflows w JOIN goals g ON g.id = w.goal_id
               WHERE w.workflow = 'v2' AND g.status = 'active' LIMIT 1`,
            )
            .get() !== null,
      )
    );
  }

  goalWorkflow(id: string): Workflow {
    return this.workflowRead((db) => goalWorkflow(db, this.#goalId(id)));
  }

  v2Task(taskId: string) {
    return this.workflowRead((db) =>
      v2Task(db, this.#taskId(identifier(taskId))),
    );
  }

  v2TaskOperatorView(taskId: string, { includeMergeReview = true } = {}) {
    return this.#v2TaskOperatorView(taskId, includeMergeReview);
  }

  #v2TaskOperatorView(
    taskId: string,
    includeMergeReview: boolean,
    inbox?: InboxMergeInputs,
  ) {
    return this.workflowRead((db) => {
      const state = v2Task(db, this.#taskId(identifier(taskId)));
      if (!state || goalWorkflow(db, state.goalId) !== "v2") return null;
      const mergedObservation = v2HeldMerge(db, state);
      const carryPending = this.v2CarriedReviewPending(db, state);
      const checkApproval = v2CheckApprovalRequest(db, state);
      const recoveryWait = v2RecoveryWait(db, state);
      const recoveryUsage = v2RecordedRecoveryUsage(db, state.taskId);
      const question = executorQuestion(db, state);
      const investigator = v2InvestigatorRun(db, state);
      const diagnosis = currentV2Diagnosis(db, state);
      const versions =
        state.stage === "merge-queue" || state.stage === "human-review"
          ? this.#v2MergeVersions(state, inbox)
          : null;
      const mergeVersions = state.stage === "merge-queue" ? versions : null;
      const approval =
        mergeVersions && v2MergeApproval(db, state, mergeVersions);
      const authorization =
        mergeVersions &&
        v2MergeAuthorization(db, state, mergeVersions, approval);
      const mergeMethodRejected =
        !!authorization &&
        v2RejectedMergeMethod(db, state.taskId, authorization.id);
      const precheck =
        state.stage === "merge-queue"
          ? v2MergePrecheck(db, state.taskId)
          : null;
      const authorizationPrecheckReason =
        authorization && authorization.trigger !== "human"
          ? v2MergePrecheck(db, state.taskId, {
              revision: state.revision,
              authorizationId: authorization.id,
            })?.reason
          : undefined;
      const recordedMergeWait =
        authorization && !state.holdReason ? v2MergeWait(db, state) : null;
      const mergeCommitPending =
        state.stage !== "done" && state.stage !== "withdrawn"
          ? v2MergeCommitPending(db, state.taskId, state.prNumber)
          : undefined;
      const reviewTierEvidence =
        state.stage === "human-review" && versions
          ? v2ReviewTierEvidence(db, state, versions)
          : null;
      const publishReady =
        state.stage === "human-review" &&
        !state.holdReason &&
        v2PublishReady(db, state);
      const pullRequestUrl = (
        mergeCommitPending ? mergeCommitPending.prUrl == null : !!approval
      )
        ? this.#v2TaskPullRequestUrl(db, state)
        : undefined;
      const originalHoldReason = investigatorOriginalHold(db, state, diagnosis);
      const lastStageProgressAt =
        !mergeCommitPending &&
        (!investigator || investigator.attachment) &&
        !question?.pending &&
        (state.holdReason ||
          carryPending ||
          state.stage === "human-review" ||
          state.stage === "merge-queue")
          ? db
              .query<{ at: string }>(
                `SELECT at FROM events WHERE subject_kind = 'task' AND subject_id = ?
               AND kind = 'task.stage-changed' AND json_extract(data, '$.hold') IS NULL
               ORDER BY rowid DESC LIMIT 1`,
              )
              .get(state.taskId)?.at
          : undefined;
      const unresolvedMerge =
        !!approval &&
        !state.holdReason &&
        v2UnresolvedMergeIntents(db, state.taskId).length > 0;
      const {
        view: { merge, reviewTier, ...view },
        needsMergeReview,
      } = buildV2TaskOperatorView({
        state,
        includeMergeReview,
        configuredMergeMethod: this.#publishConfig.mergeMethod,
        goalMergeMethod: versions?.goalAutoMerge.method,
        mergedObservation,
        checkApproval,
        recoveryWait,
        recoveryUsage,
        question,
        investigator,
        diagnosis,
        originalHoldReason,
        carryPending,
        publishReady,
        approval,
        authorization,
        mergeMethodRejected,
        authorizationPrecheckReason,
        precheck,
        recordedMergeWait,
        mergeCommitPending,
        unresolvedMerge,
        reviewTierEvidence,
        pullRequestUrl,
        lastStageProgressAt,
      });
      return {
        ...view,
        ...(merge && {
          merge: {
            ...merge,
            ...(needsMergeReview && this.#v2MergeReview(state, true)),
          },
        }),
        ...(reviewTier && { reviewTier }),
      };
    });
  }

  /** Whether the current v2 hold is still the host's or Investigator's to resolve. */
  v2HoldOwnedByAi(taskId: string) {
    return this.workflowRead(
      (db) =>
        !!db
          .query(
            `SELECT 1 FROM task_stages s WHERE s.task_id = ?
               AND s.hold_reason IS NOT NULL AND ${v2AiHold("s")}`,
          )
          .get(taskId),
    );
  }

  #v2TaskPullRequestUrl(db: Connection, state: V2Task) {
    if (!state.prNumber) return undefined;
    const record = db
      .query<{ repository: string }>(
        `SELECT json_extract(data, '$.destination.repository') AS repository
         FROM events WHERE subject_kind = 'task' AND subject_id = ?
           AND kind = 'task.publish-result' AND json_extract(data, '$.number') = ?
           AND json_extract(data, '$.step') IN ('create-pr', 'update-pr')
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(state.taskId, state.prNumber);
    return githubPullRequestUrl(record?.repository, state.prNumber);
  }

  transitionV2Task(taskId: string, revision: number, change: V2TaskChange) {
    return this.workflowWrite((db, audit) =>
      transitionV2Task(db, audit, taskId, revision, change),
    );
  }

  v2OperatorNote(taskId: string) {
    return this.workflowRead(
      (db) =>
        db
          .query<{ note: string }>(
            `SELECT n.note FROM task_retry_notes n JOIN task_stages s
             ON s.task_id = n.task_id AND s.journal_attempt = n.attempt
             WHERE n.task_id = ?`,
          )
          .get(taskId)?.note,
    );
  }

  operatorAnswerExecutorQuestion(
    taskId: string,
    revision: number,
    questionId: string,
    text: string,
    origin: "cli" | "operator-ui",
    credentialHit = false,
    selectedLabel?: string | null,
  ) {
    oneOf(origin, ["cli", "operator-ui"]);
    if (!credentialHit && !validQuestionAnswerText(text))
      throw new ContractError();
    return this.workflowWrite((db, audit) => {
      this.#assertNoRunningV2HostCheck();
      const state = v2Task(db, this.#taskId(identifier(taskId)));
      const question = state && executorQuestion(db, state);
      if (
        !state ||
        state.revision !== revision ||
        this.#hostCheckJob() ||
        !question?.pending ||
        question.id !== questionId ||
        (state.holdReason !== "executor-question" &&
          state.holdReason !== "task-budget")
      )
        throw new OrchestratorStoreError("invalid-transition");
      if (
        credentialHit ||
        builtInCredentialMatch(text) ||
        containsCredentialToken(text)
      ) {
        transitionV2Task(db, audit, state.taskId, revision, {
          stage: state.stage,
          holdReason: "credential-leak",
          reason: "credential-leak",
        });
        return null;
      }
      const result = answerExecutorQuestion(db, audit, state, question, text, {
        writer: "human",
        origin,
      });
      if (!result.ok) throw new OrchestratorStoreError("invalid-transition");
      const card = question.question?.card;
      if (card)
        recordHumanDecision(
          db,
          audit,
          { kind: "task", id: state.taskId, questionId, origin },
          card.type,
          classifyDecision(card, text, undefined, selectedLabel),
        );
      return result.next;
    });
  }

  #v2MergeReview(state: V2Task, display = false) {
    const { candidateCommit: head, baseMainCommit: base } = state;
    try {
      if (!head || !base) throw new ContractError();
      const protectedRules = this.#readIntegrationProtectedPaths?.() ?? [];
      const gitDir = this.#v2CheckConfiguration?.gitDir;
      const checks = this.v2PinnedCheckConfiguration(state);
      const checkRules = [
        ...new Set([
          ...BASE_PROTECTED_PATHS,
          ...(checks?.baseChecks?.protectedPaths ?? []),
          ...(checks?.candidateChecks?.protectedPaths ?? []),
        ]),
      ].sort();
      const paths = gitDir ? localGoalChangedPaths(gitDir, base, head) : [];
      const checkPaths = new Set(humanReviewMatcher(checkRules)(paths));
      const protectedPaths = paths
        .filter(
          (path) =>
            checkPaths.has(path) || matchesTreePaths(path, protectedRules),
        )
        .sort();
      const humanReviewPaths = [
        ...new Set([
          ...(this.#readHumanReviewPaths?.(base, head) ?? []),
          ...paths.filter(isRepositoryControlPath),
        ]),
      ];
      return {
        humanReviewPaths,
        protectedPaths,
        reviewDigest: contentDigest({
          head,
          base,
          humanReviewPaths,
          protectedPaths,
          protectedRules,
          checkRules,
        }),
      };
    } catch {
      if (!display)
        throw new OrchestratorStoreError(humanReviewDiffUnavailable);
      return undefined;
    }
  }

  #recordV2MergeAuthorization(
    audit: WorkflowAudit,
    state: V2Task,
    channel: "cli" | "operator-ui",
    method: TaskMergeMethod,
    approvalId: string,
    reviewRulesVersion: string,
    confirmation?: string,
  ) {
    const review = this.#v2MergeReview(state)!;
    if (confirmation === undefined || confirmation !== review.reviewDigest)
      throw new OrchestratorStoreError("confirmation-mismatch");
    audit.append("task.merge-authorized", "task", state.taskId, {
      answerer: { kind: "human" },
      origin: channel,
      method,
      tuple: v2MergeTuple(state, reviewRulesVersion),
      approvalId,
      reviewDigest: review.reviewDigest,
    });
  }

  operatorV2TaskMerge(
    taskId: string,
    revision: number,
    method: unknown,
    channel: unknown,
    reviewDigest?: string,
  ) {
    if (channel !== "cli" && channel !== "operator-ui")
      throw new OrchestratorStoreError("approval-forbidden");
    if (!isTaskMergeMethod(method))
      throw new OrchestratorStoreError("merge-method-unsupported");
    return this.workflowWrite((db, audit) => {
      this.#assertNoRunningV2HostCheck();
      const state = v2Task(db, this.#taskId(identifier(taskId)));
      if (state) this.#assertGoalNotDiscarding(state.goalId);
      if (
        !state ||
        state.revision !== revision ||
        state.stage !== "merge-queue" ||
        this.#hostCheckJob() ||
        this.#goal(state.goalId)?.status !== "active"
      )
        throw new OrchestratorStoreError("invalid-transition");
      const versions = this.v2MergeVersions(state);
      const approval = v2MergeApproval(db, state, versions);
      if (!approval) throw new OrchestratorStoreError("invalid-transition");
      const authorization = v2MergeAuthorization(
        db,
        state,
        versions,
        approval,
        true,
      );
      const alreadyAuthorized =
        authorization?.trigger === "human" && authorization.method === method;
      if (
        !alreadyAuthorized &&
        v2UnresolvedMergeIntents(db, state.taskId).length
      )
        throw new OrchestratorStoreError("merge-in-flight");
      if (state.holdReason)
        throw new OrchestratorStoreError("invalid-transition");
      if (alreadyAuthorized) {
        if (
          reviewDigest !== undefined &&
          reviewDigest !== this.#v2MergeReview(state)!.reviewDigest
        )
          throw new OrchestratorStoreError("confirmation-mismatch");
        return { queued: true as const, revision: state.revision };
      }
      this.#recordV2MergeAuthorization(
        audit,
        state,
        channel,
        method,
        approval.id,
        versions.reviewRulesVersion,
        reviewDigest,
      );
      const updated = transitionV2Task(db, audit, state.taskId, revision, {
        stage: state.stage,
        reason: "merge-authorized",
      })!;
      return { queued: true as const, revision: updated.revision };
    });
  }

  operatorV2TaskAction(
    taskId: string,
    revision: number,
    action: V2TaskAction,
    channel: unknown,
    note?: string,
    merge?: TaskMergeMethod,
    reviewDigest?: string,
  ) {
    if (channel !== "cli" && channel !== "operator-ui")
      throw new OrchestratorStoreError("approval-forbidden");
    if (merge !== undefined && !isTaskMergeMethod(merge))
      throw new OrchestratorStoreError("merge-method-unsupported");
    if (merge !== undefined && action !== "approve") throw new ContractError();
    oneOf(action, [
      "approve",
      "revise",
      "withdraw",
      "resume",
      "accept-merged",
      "close-as-withdrawn",
      "approve-checks",
      "reject-checks",
    ] as const);
    if (action === "revise") {
      const instruction = validateRetryNote(note);
      if (!instruction) throw new OrchestratorStoreError("retry-note-invalid");
      if (
        builtInCredentialMatch(instruction) ||
        containsCredentialToken(instruction)
      )
        throw new OrchestratorStoreError("retry-note-credential");
    } else if (note !== undefined) throw new ContractError();
    return this.workflowWrite((db, audit) => {
      // A running v2 host Check takes precedence over Task lookup errors.
      const hostCheck = this.#hostCheckJob();
      const hostCheckError = runningV2HostCheckError(hostCheck);
      if (hostCheckError) throw new OrchestratorStoreError(hostCheckError);
      const task = taskRecord(required(this.#task(identifier(taskId))));
      const state = v2Task(db, task.id);
      const stateError = v2TaskActionStateError(action, {
        state,
        revision,
        goalDiscarding:
          v2TaskActionBlockedByGoalDiscard(action) &&
          Boolean(v2GoalDiscardOrigin(db, task.goalId)),
        hostCheckPresent: hostCheck !== null,
      });
      if (stateError || !state)
        throw new OrchestratorStoreError(stateError ?? "invalid-transition");
      const reviewable =
        (action === "approve" || action === "revise") &&
        !state.holdReason &&
        !!state.prNumber;
      const publishReady =
        reviewable &&
        state.stage === "human-review" &&
        v2PublishReady(db, state);
      const latestReviewKind =
        reviewable && action === "revise" && state.stage === "merge-queue"
          ? v2LatestReviewDecision(db, state.taskId)?.kind
          : undefined;
      const unresolvedMerge =
        latestReviewKind === "rule" &&
        v2UnresolvedMergeIntents(db, state.taskId).length > 0;
      const decidingChecks =
        action === "approve-checks" || action === "reject-checks";
      const checkApproval = decidingChecks
        ? v2CheckApprovalRequest(db, state)
        : null;
      const checkConfiguration = this.#v2CheckConfiguration;
      const checkRequestMatches = v2TaskCheckRequestMatches(
        state,
        checkApproval,
        Boolean(checkConfiguration),
      );
      let checkConfigurationCurrent = false;
      if (
        action === "approve-checks" &&
        checkRequestMatches &&
        checkApproval &&
        checkConfiguration
      ) {
        try {
          checkConfigurationCurrent =
            checkApproval.reviewRuleVersion === this.#v2ReviewRulesVersion() &&
            pinnedCheckConfiguration(
              checkConfiguration,
              checkApproval.base,
              checkApproval.head,
            ).configVersion === checkApproval.configVersion;
        } catch {
          // A changed or unreadable configuration makes the displayed request stale.
        }
      }
      const resolvingMerge =
        action === "accept-merged" || action === "close-as-withdrawn";
      const observed = resolvingMerge ? v2HeldMerge(db, state) : null;
      const decisionError = v2TaskActionDecision(action, {
        state,
        publishReady,
        latestReviewKind,
        unresolvedMerge,
        checkRequestMatches,
        checkConfigurationCurrent,
        heldMergeObserved: Boolean(observed),
      });
      if (decisionError) throw new OrchestratorStoreError(decisionError);
      const approvalVersions =
        action === "approve" ? this.v2MergeVersions(state) : undefined;
      const approvalTier = approvalVersions
        ? v2ReviewTierEvidence(db, state, approvalVersions)
        : null;
      const approvalPatchId = approvalVersions
        ? v2PublishEvidence(db, state)?.patchId
        : undefined;
      const approvalId = this.#event(
        audit.at,
        "task.operator-action",
        "task",
        task.id,
        {
          action,
          answerer: { kind: "human" },
          origin: channel,
          revision,
          head: state.candidateCommit,
          base: state.baseMainCommit,
          prNumber: state.prNumber,
          ...(approvalVersions && {
            journalAttempt: state.journalAttempt,
            checkVersion: state.checkDigest,
            reviewRulesVersion: approvalVersions.reviewRulesVersion,
            ...(approvalPatchId && { patchId: approvalPatchId }),
            ...(approvalTier && { humanReasons: approvalTier.reasons }),
          }),
          ...(checkApproval && {
            journalAttempt: state.journalAttempt,
            checkApproval: {
              base: checkApproval.base,
              head: checkApproval.head,
              checkDefinitionVersion: checkApproval.checkDefinitionVersion,
              reviewRuleVersion: checkApproval.reviewRuleVersion,
            },
            ...(action === "approve-checks" &&
              checkApproval.inputPatchOmitted && {
                inputPatchDisplayed: false,
              }),
            ...(action === "approve-checks" &&
              checkApproval.definitionDiffOmitted && {
                definitionDiffDisplayed: false,
              }),
          }),
          ...observed,
          ...(note !== undefined && { instructionDigest: contentDigest(note) }),
        },
      );
      if (note !== undefined && state.journalAttempt < MAX_V2_JOURNAL_ATTEMPT)
        db.query(
          "INSERT INTO task_retry_notes (task_id, attempt, note) VALUES (?, ?, ?)",
        ).run(task.id, state.journalAttempt + 1, note);
      if (observed)
        return transitionV2Task(db, audit, task.id, revision, {
          stage: action === "accept-merged" ? "done" : "withdrawn",
          reason: action,
          holdReason: null,
          ...(action === "accept-merged" && {
            candidateCommit: observed.head,
            ...(state.candidateCommit !== observed.head && {
              candidateDigest: null,
              patchId: null,
              checkDigest: null,
            }),
          }),
        });
      if (action === "resume") return this.#resumeV2Task(db, audit, state);
      if (decidingChecks) {
        const result = decide(
          { ...state, holdReason: null },
          {
            type:
              action === "reject-checks" ? "check-failed" : "check-approved",
          },
          task.content.budgets,
        );
        return transitionV2Task(db, audit, task.id, revision, {
          stage: result.stage,
          reason: action,
          holdReason: result.hold ?? null,
          roundTrips: state.roundTrips + result.roundTripDelta,
        });
      }
      if (action === "withdraw")
        return requestV2TaskWithdrawal(db, audit, state, "operator-withdraw");
      const result = decide(
        state,
        { type: action === "approve" ? "operator-approve" : "operator-revise" },
        task.content.budgets,
      );
      const changed = transitionV2Task(db, audit, task.id, revision, {
        stage: result.stage,
        reason: result.reason,
        holdReason: result.hold ?? null,
        roundTrips: state.roundTrips + result.roundTripDelta,
        ...(action === "revise" && {
          journalAttempt: state.journalAttempt + 1,
          candidateCommit: null,
          candidateDigest: null,
          patchId: null,
        }),
      });
      if (merge !== undefined) {
        if (
          !changed ||
          changed.holdReason ||
          this.#goal(state.goalId)?.status !== "active"
        )
          throw new OrchestratorStoreError("invalid-transition");
        const versions = this.v2MergeVersions(changed);
        if (v2MergeApproval(db, changed, versions)?.id !== approvalId)
          throw new OrchestratorStoreError("invalid-transition");
        this.#recordV2MergeAuthorization(
          audit,
          changed,
          channel,
          merge,
          approvalId,
          versions.reviewRulesVersion,
          reviewDigest,
        );
      }
      return changed;
    });
  }

  resumeV2Task(taskId: string, revision: number, channel: unknown) {
    return this.operatorV2TaskAction(taskId, revision, "resume", channel);
  }

  v2RuleRevisionChanged(
    db: Connection,
    state: V2Task,
    goalRevision = this.goalAutoMerge(state.goalId).revision,
  ) {
    const latest = v2LatestReviewDecision(db, state.taskId);
    return (
      latest?.kind === "rule" &&
      latest.data.goalAutoMergeRevision !== goalRevision
    );
  }

  restartV2MergeApproval(state: V2Task) {
    return this.workflowWrite((db, audit) => {
      if (
        v2Task(db, state.taskId)?.revision !== state.revision ||
        this.#hostCheckJob() ||
        goalNoteBoundaryHold(db, state.goalId)
      )
        return null;
      const versions = this.v2MergeVersions(state);
      if (
        this.v2RuleRevisionChanged(db, state, versions.goalAutoMerge.revision)
      ) {
        const tuple = v2MergeTuple(state, versions.reviewRulesVersion);
        audit.append("task.approval-invalidated", "task", state.taskId, {
          changed: ["goalAutoMergeRevision"],
          tuple,
        });
        const decision = decide(
          state,
          { type: "approval-void" },
          { maxRetries: 0 },
        );
        return transitionV2Task(db, audit, state.taskId, state.revision, {
          stage: decision.stage,
          reason: decision.reason,
        });
      }
      if (versions.inputsUnavailable) {
        return transitionV2Task(db, audit, state.taskId, state.revision, {
          stage: state.stage,
          reason: "approval-inputs-unavailable",
          holdReason: "approval-inputs-unavailable",
        });
      }
      if (v2MergeApproval(db, state, versions)) return null;
      return this.#restartV2MergeReview(
        db,
        audit,
        state,
        versions,
        "approval-invalidated",
      );
    });
  }

  #restartV2MergeReview(
    db: Connection,
    audit: WorkflowAudit,
    state: V2Task,
    versions: ReturnType<OrchestratorStore["v2MergeVersions"]>,
    reason: "approval-invalidated" | "operator-resume",
  ) {
    if (versions.inputsUnavailable)
      throw new OrchestratorStoreError("approval-inputs-unavailable");
    const { taskId, revision } = state;
    const approved = v2LatestReviewDecision(db, taskId);
    const tuple = v2MergeTuple(state, versions.reviewRulesVersion);
    const old = approved?.data;
    const changed = Object.keys(tuple).filter(
      (key) =>
        tuple[key as keyof typeof tuple] !== old?.[key as keyof typeof tuple],
    );
    const checksCurrent = v2ChecksCurrent(db, state, versions);
    const recheck = !checksCurrent || changed.includes("reviewRulesVersion");
    if (reason === "approval-invalidated") {
      if (!checksCurrent && !changed.includes("checkVersion"))
        changed.push("checkVersion");
      audit.append("task.approval-invalidated", "task", taskId, {
        changed: changed.length ? changed : ["decision"],
        tuple,
      });
    }
    if (recheck) {
      const legacy = this.#readV2CheckVersions?.();
      audit.append("task.verification-pinned", "task", taskId, {
        verificationDigest:
          legacy?.verificationVersion ??
          legacy?.checkVersion ??
          contentDigest(null),
      });
    }
    return transitionV2Task(db, audit, taskId, revision, {
      stage: recheck ? "check" : "ai-review",
      reason,
      holdReason: null,
      journalAttempt: state.journalAttempt + 1,
      ...(recheck && { checkDigest: null, patchId: null }),
    });
  }

  #resumeV2Task(
    db: Connection,
    audit: WorkflowAudit,
    current: NonNullable<ReturnType<typeof v2Task>>,
  ) {
    const { stage, taskId, revision } = current;
    const discarding = v2GoalDiscardOrigin(db, current.goalId);
    if (
      discarding ||
      v2AlreadyApplied(db, taskId) ||
      db
        .query(
          `SELECT 1 FROM events WHERE subject_id = ? AND kind = 'task.operator-action'
       AND json_extract(data, '$.action') = 'withdraw'`,
        )
        .get(taskId)
    )
      return transitionV2Task(db, audit, taskId, revision, {
        stage,
        reason: "operator-resume",
        holdReason:
          discarding && v2UnresolvedMergeIntents(db, taskId).length
            ? null
            : "withdraw-pending",
      });
    if (stage === "merge-queue" && current.holdReason === "approval-stale")
      return this.#restartV2MergeReview(
        db,
        audit,
        current,
        this.v2MergeVersions(current),
        "operator-resume",
      );
    if (
      stage === "merge-queue" &&
      current.holdReason === "merge-method-not-allowed"
    ) {
      const resumed = transitionV2Task(db, audit, taskId, revision, {
        stage,
        reason: "operator-resume",
        holdReason: null,
      })!;
      const approval = v2MergeApproval(
        db,
        resumed,
        this.v2MergeVersions(resumed),
      );
      if (approval?.ready)
        audit.append("task.merge-ready", "task", taskId, {
          approvalId: approval.id,
          number: resumed.prNumber,
          head: resumed.candidateCommit,
          base: resumed.baseMainCommit,
        });
      return resumed;
    }
    const wait = v2RecoveryWait(db, current);
    if (wait) {
      const now = Date.parse(audit.at);
      finishV2RecoveryWait(
        db,
        audit,
        taskId,
        wait,
        now,
        now < wait.stop.deadlineMs ? "operator-cancelled" : "operator-resumed",
      );
    }
    if (
      current.holdReason === "task-budget" ||
      current.holdReason === "stage-retry-limit"
    )
      resetV2RecoveryBudget(db, audit, taskId, current.holdReason);
    if (current.holdReason === "task-budget") {
      const question = executorQuestion(db, current);
      if (question?.pending) {
        if (question.started)
          return escalateQuestion(
            db,
            audit,
            current,
            question.id,
            "planner-task-budget",
          );
        return transitionV2Task(db, audit, taskId, revision, {
          stage,
          reason: "operator-resume",
          holdReason: null,
        });
      }
    }
    const resetSession =
      stage === "implement" &&
      (current.holdReason === "credential-leak" ||
        current.holdReason === "scan-incomplete");
    const feedback =
      stage === "implement" ? v2CheckFeedback(db, current) : undefined;
    if (resetSession && current.journalAttempt < MAX_V2_JOURNAL_ATTEMPT)
      audit.append("task.work-session-reset-requested", "task", taskId, {
        revision: revision + 1,
        reason: current.holdReason,
        decision: "operator-resume",
      });
    const rerun =
      stage === "implement" || stage === "check" || stage === "ai-review";
    return transitionV2Task(db, audit, taskId, revision, {
      stage,
      reason: "operator-resume",
      holdReason: null,
      ...(rerun && { journalAttempt: current.journalAttempt + 1 }),
      ...(stage === "implement" &&
        !feedback && {
          candidateCommit: null,
          candidateDigest: null,
          patchId: null,
        }),
    });
  }

  get v2GoalConcurrency(): number {
    return this.#maxActiveTasksPerGoal;
  }

  nextStartableV2Task(skip?: ReadonlySet<string>) {
    return this.workflowRead((db) => {
      // A recorded host check pauses the target, including host-only stages.
      if (this.#hostCheckJob()) return null;
      return this.#firstV2Task(
        startableV2TaskIds(db, this.#maxActiveTasksPerGoal),
        skip,
      );
    });
  }

  waitingV2Tasks() {
    return this.workflowRead((db) =>
      waitingV2TaskIds(db).flatMap(({ taskId }) => {
        const state = v2Task(db, taskId);
        const wait = state && v2RecoveryWait(db, state);
        return state && wait ? [{ state, wait }] : [];
      }),
    );
  }

  nextRetryableV2Plan(before: string) {
    return this.workflowRead((db) => {
      if (this.#hostCheckJob()) return null;
      return this.#firstV2Task(
        retryableV2PlanIds(db, before, this.#maxActiveTasksPerGoal),
      );
    });
  }

  #firstV2Task(
    rows: readonly { taskId: string }[],
    skip?: ReadonlySet<string>,
  ) {
    for (const { taskId } of rows) {
      if (skip?.has(taskId)) continue;
      const task = v2Task(this.#db, taskId);
      if (
        task &&
        !this.#goalWaiting(task.goalId) &&
        !goalNoteBoundaryHold(this.#db, task.goalId)
      )
        return task;
    }
    return null;
  }

  hasV2Work(): boolean {
    return this.#read(
      () =>
        this.#db
          .query(
            `SELECT 1 FROM goals AS g
        JOIN goal_workflows AS w ON w.goal_id = g.id
        WHERE g.status = 'active' AND w.workflow = 'v2'
        LIMIT 1`,
          )
          .get() !== null,
    );
  }

  beginV2Stage(taskId: string, revision: number): boolean {
    return this.workflowWrite((db, audit) => {
      const task = v2Task(db, taskId);
      if (
        !task ||
        this.#hostCheckJob() ||
        this.#goalWaiting(task.goalId) ||
        goalNoteBoundaryHold(db, task.goalId)
      )
        return false;
      if (
        !beginV2Stage(db, audit, taskId, revision, this.#maxActiveTasksPerGoal)
      )
        return false;
      if (task.stage === "implement") {
        const project = this.#scopeGrowthProject().scopeGrowth;
        const goal = this.#scopeGrowthGoal(task.goalId);
        if (project === "off" || goal === "off")
          this.#event(
            audit.at,
            "task.scope-growth-overridden",
            "task",
            taskId,
            {
              workflow: "v2",
              project,
              goal,
              effective: "on",
            },
          );
      }
      return true;
    });
  }

  beginCheckRun(input: Parameters<typeof beginCheckRun>[2]) {
    return this.workflowWrite((db, audit) => beginCheckRun(db, audit, input));
  }

  getGoalNote(goalId: string) {
    return this.#read(() => readGoalNote(this.#db, this.#goalId(goalId)));
  }

  v2GoalPlannerAsk(goalKey: string) {
    return this.#read(() => this.#v2GoalPlannerAsk(this.#goalId(goalKey)));
  }

  humanDecisionSnapshot() {
    return this.workflowRead(decisionSnapshot);
  }

  markReviewCorrectionsSeen(through: string) {
    return this.workflowWrite((db, audit) =>
      markReviewCorrectionsSeen(db, audit, through),
    );
  }

  adoptedDecisionRules() {
    return this.workflowRead(adoptedDecisionRules);
  }

  reviewHumanDecisionCandidate(
    id: string,
    decision: "adopt" | "reject" | "remove",
  ) {
    return this.workflowWrite((db, audit) =>
      reviewDecisionCandidate(db, audit, id, decision),
    );
  }

  recordScopeDecline(target: ScopeDecisionTarget, destination: string) {
    if (!validDecisionDestination(destination)) throw new ContractError();
    assertNoBuiltInCredential(destination);
    return this.workflowWrite((db, audit) => {
      let id;
      let questionId;
      if (target.kind === "goal") {
        id = this.#goalId(target.id);
        const ask = this.#v2GoalPlannerAsk(id);
        if (
          ask?.status !== "available" ||
          ask.structured?.card?.type !== "scope-add" ||
          ask.invocationId !== target.invocationId ||
          ask.holdEventId !== target.holdEventId ||
          ask.noteVersion !== target.noteVersion
        )
          throw new OrchestratorStoreError("invalid-transition");
        questionId = ask.holdEventId;
      } else {
        id = this.#taskId(target.id);
        const state = v2Task(db, id);
        const question = state && executorQuestion(db, state);
        if (
          !state ||
          state.revision !== target.revision ||
          !question?.pending ||
          question.id !== target.questionId ||
          question.question?.card?.type !== "scope-add" ||
          (state.holdReason !== "executor-question" &&
            state.holdReason !== "task-budget")
        )
          throw new OrchestratorStoreError("invalid-transition");
        questionId = question.id;
      }
      recordHumanDecision(
        db,
        audit,
        { kind: target.kind, id, questionId, origin: "operator-ui" },
        "scope-add",
        { kind: "N", destination },
      );
    });
  }

  decisionAskBackTarget(
    kind: "goal" | "task",
    id: string,
  ): DecisionAskBackTarget | undefined {
    return this.workflowRead((db) => {
      if (kind === "goal") {
        const ask = this.#v2GoalPlannerAsk(id);
        if (ask?.status !== "available") return;
        const authorized = db
          .query<{ main: string }>(
            `SELECT json_extract(a.data, '$.main') AS main
           FROM events h JOIN events a ON a.subject_kind = 'goal'
             AND a.subject_id = h.subject_id AND a.kind = 'goal.planner-authorized'
             AND json_extract(a.data, '$.executionId') = json_extract(h.data, '$.executionId')
           WHERE h.id = ? ORDER BY a.rowid DESC LIMIT 1`,
          )
          .get(ask.holdEventId);
        return {
          kind,
          id,
          questionId: ask.holdEventId,
          main: authorized?.main ?? this.#goal(id)?.baseCommit ?? null,
          question: { text: ask.text, ask: ask.structured ?? null },
        };
      }
      const state = v2Task(db, id);
      if (
        !state ||
        (state.holdReason !== "executor-question" &&
          state.holdReason !== "task-budget") ||
        this.#goal(state.goalId)?.status !== "active" ||
        v2GoalDiscardOrigin(db, state.goalId) ||
        goalNoteBoundaryHold(db, state.goalId)
      )
        return;
      const pending = executorQuestion(db, state);
      if (!pending?.pending || !pending.question) return;
      return {
        kind,
        id,
        questionId: pending.id,
        main: state.baseMainCommit,
        question: pending.question,
      };
    });
  }

  #v2GoalPlannerAsk(goalId: string) {
    const hold = this.#db
      .query<{
        holdEventId: string;
        invocationId: unknown;
        noteVersion: unknown;
      }>(
        `SELECT e.id AS holdEventId, json_extract(e.data, '$.invocationId') AS invocationId,
                json_extract(e.data, '$.noteVersion') AS noteVersion
         ${openV2GoalHoldSql}
         AND g.id = ? AND json_extract(e.data, '$.reason') = 'needs-human'
         AND NOT ${v2GoalDiscardAuthorized("g.id")}`,
      )
      .get(goalId);
    if (!hold) return null;
    const { holdEventId, invocationId, noteVersion } = hold;
    const unavailable = { status: "unavailable", holdEventId } as const;
    if (
      typeof invocationId !== "string" ||
      !invocationId ||
      typeof noteVersion !== "number" ||
      !Number.isSafeInteger(noteVersion) ||
      noteVersion < 1
    )
      return unavailable;
    const note = readGoalNote(this.#db, goalId, noteVersion);
    const entry = note?.sections["plan-rationale"].find(
      ({ provenance }) =>
        provenance.writer === "planner" &&
        provenance.sourceRecordId === invocationId,
    );
    if (!note || !entry) return unavailable;
    const row = this.#db
      .query<{ json: string }>(
        `SELECT ask_json AS json FROM goal_planner_asks
         WHERE invocation_id = ? AND goal_id = ? AND note_version = ?`,
      )
      .get(invocationId, goalId, noteVersion);
    let structured: unknown;
    try {
      structured = row ? JSON.parse(row.json) : undefined;
    } catch {
      // A malformed stored ask shows as free text and links no criterion.
    }
    return {
      status: "available" as const,
      text: entry.text,
      invocationId,
      noteVersion,
      holdEventId,
      ...(row &&
        matchesAnswer(plannerStructuredAskSchema, structured) &&
        !plannerStructuredAskMismatch(structured) && {
          structured,
          criteria: note.sections["purpose-acceptance"][0]!.acceptance.filter(
            ({ id }) => structured.criterionIds.includes(id),
          ),
          structuredAskDigest: createHash("sha256")
            .update(row.json)
            .digest("hex"),
        }),
    };
  }

  getGoalCompletionEvidence(goalId: string) {
    return this.#read(() =>
      readCompletionEvidence(this.#db, this.#goalId(goalId)),
    );
  }

  editHumanGoalNote(
    goalKey: string,
    version: number,
    edit:
      | { purpose: string; acceptance: readonly string[] }
      | { text: string; change: "implementation" | "specification" | "scope" },
    channel: SettingsOrigin,
    refusal?: "credential-leak" | "scan-incomplete",
    answeredAsk?: PlannerAskReference,
    selectedLabel?: string | null,
  ) {
    oneOf(channel, ["cli", "operator-ui"]);
    if (answeredAsk && !("text" in edit)) throw new ContractError();
    return this.workflowWrite((db, audit) => {
      this.#assertNoRunningV2HostCheck();
      const id = this.#goalId(goalKey);
      this.#assertGoalNotDiscarding(id);
      const goal = this.#goal(id);
      if (!goal || goal.status !== "active")
        throw new OrchestratorStoreError("invalid-transition");
      if (goalWorkflow(db, id) !== "v2" || this.#hostCheckJob())
        throw new OrchestratorStoreError("invalid-transition");
      const note = readGoalNote(db, id);
      if (!note) return "goal-note-unavailable";
      const openAsk = answeredAsk ? this.#v2GoalPlannerAsk(id) : null;
      const ask =
        answeredAsk &&
        openAsk?.status === "available" &&
        openAsk.structured &&
        openAsk.invocationId === answeredAsk.invocationId &&
        openAsk.holdEventId === answeredAsk.holdEventId &&
        openAsk.noteVersion === answeredAsk.noteVersion
          ? openAsk
          : undefined;
      if (answeredAsk && !ask) return "stale-planner-ask";
      if (note.version !== version) return "stale-goal-note";
      if (refusal) {
        audit.append("goal.note-withheld", "goal", id, {
          reason: refusal,
          channel,
        });
        return refusal;
      }
      const sourceRecordId = randomUUID();
      const provenance: GoalNoteProvenance = {
        writer: "human",
        trust: "canonical",
        sourceRecordId,
        taskId: null,
        executionId: null,
        timestampMs: Date.parse(audit.at),
      };
      const result = writeGoalNote(
        db,
        audit,
        id,
        "purpose" in edit
          ? {
              ...note.sections,
              "purpose-acceptance": [
                {
                  provenance,
                  purpose: edit.purpose,
                  acceptance: edit.acceptance.map((text, index) => ({
                    id:
                      note.sections["purpose-acceptance"][0]?.acceptance.find(
                        (criterion) => criterion.text === text,
                      )?.id ?? `criterion-${version + 1}-${index + 1}`,
                    text,
                  })),
                },
              ],
            }
          : {
              ...note.sections,
              decisions: [
                ...note.sections.decisions,
                { ...edit, provenance, sources: [] },
              ],
            },
        provenance,
      );
      if (!result.ok) return result.error;
      let evidence;
      if ("text" in edit) {
        const named = namedDecisionCriteria(note, edit.text);
        const inherited =
          ask?.structured?.criterionIds.filter((criterionId) =>
            note.sections["purpose-acceptance"][0]!.acceptance.some(
              ({ id }) => id === criterionId,
            ),
          ) ?? [];
        evidence = {
          criterionIds: named.length ? named : inherited,
          criterionSource: named.length
            ? "text"
            : inherited.length
              ? "ask"
              : "none",
          ...(ask && {
            answeredAsk: {
              invocationId: ask.invocationId,
              holdEventId: ask.holdEventId,
              noteVersion: ask.noteVersion,
              structuredAskDigest: ask.structuredAskDigest,
            },
          }),
        };
      }
      audit.append("goal.note-human-edited", "goal", id, {
        version: result.note.version,
        channel,
        sourceRecordId,
        ...evidence,
      });
      const card = ask?.structured?.card;
      if (ask && card && "text" in edit)
        recordHumanDecision(
          db,
          audit,
          { kind: "goal", id, questionId: ask.holdEventId, origin: channel },
          card.type,
          card.type === "scope-add" && edit.change !== "scope"
            ? { kind: "other" }
            : classifyDecision(
                card,
                edit.text,
                ask.structured?.options,
                selectedLabel,
              ),
        );
      return null;
    });
  }

  goalBoundaryHeld(goalKey: string): boolean {
    return Boolean(this.goalBoundaryHoldReason(goalKey));
  }

  goalBoundaryHoldReason(goalKey: string) {
    return this.#read(
      () => goalNoteBoundaryHold(this.#db, this.#goalId(goalKey)) ?? undefined,
    );
  }

  goalPlannerSessionId(goalId: string): string {
    return this.#read(() => {
      const reset = this.#db
        .query<{ id: string }>(
          `
        SELECT id FROM events WHERE subject_kind = 'goal' AND subject_id = ?
          AND kind = 'goal.boundary-hold-cleared' ORDER BY rowid DESC LIMIT 1
      `,
        )
        .get(goalId);
      // A concurrent or interrupted clear can only discard the old owner's snapshot.
      return plannerWorkSessionId(reset ? `${goalId}:${reset.id}` : goalId);
    });
  }

  async clearGoalBoundaryHold(
    goalKey: string,
    channel: SettingsOrigin,
    directory: string,
  ) {
    oneOf(channel, ["cli", "operator-ui"]);
    const authorization = this.workflowWrite((db, audit) => {
      this.#assertNoRunningV2HostCheck();
      const id = this.#goalId(goalKey);
      this.#assertGoalNotDiscarding(id);
      const hold = goalBoundaryHoldRecord(db, id);
      if (
        this.#goal(id)?.status !== "active" ||
        goalWorkflow(db, id) !== "v2" ||
        this.#hostCheckJob() ||
        !hold?.reason
      )
        throw new OrchestratorStoreError("invalid-transition");
      const sessionId = this.goalPlannerSessionId(id);
      audit.append("goal.boundary-hold-clear-authorized", "goal", id, {
        sessionId,
        holdId: hold.id,
        reason: hold.reason,
        channel,
      });
      return { id, holdId: hold.id, sessionId };
    });
    const { id, holdId, sessionId } = authorization;
    await new WorkSessionStore(directory).discard(sessionId);
    this.workflowWrite((db, audit) => {
      this.#assertNoRunningV2HostCheck();
      if (
        goalBoundaryHoldRecord(db, id)?.id !== holdId ||
        this.#goal(id)?.status !== "active" ||
        this.#hostCheckJob()
      )
        throw new OrchestratorStoreError("invalid-transition");
      audit.append("goal.boundary-hold-cleared", "goal", id, {
        holdId,
        channel,
      });
    });
  }

  nextGoalPlanningTurn(now = Date.now()) {
    if (this.#hostCheckJob()) return;
    for (const { id } of this.#read(() => idlePlanningGoals(this.#db))) {
      if (this.#read(() => this.#goalWaiting(id))) continue;
      const turn = this.#read(() => {
        const event = planningTrigger(this.#db, id);
        return (
          event && {
            event,
            ...planningState(this.#db, id, event),
            scan: plannerScanFailures(this.#db, id),
          }
        );
      });
      if (!turn || turn.settled || turn.blocked) continue;
      const { scan, ...planning } = turn;
      if (scan.length >= GOAL_NOTE_SCAN_LIMIT) {
        // A store may already have reached the cap before the upgrade.
        this.workflowWrite((db, audit) =>
          holdForIncompletePlannerScan(db, audit, id, turn.event),
        );
        continue;
      }
      if (scan[0] && now < Date.parse(scan[0].at) + 30_000 * scan.length)
        continue;
      const goal = this.getGoal(id);
      if (!goal) continue;
      const note =
        this.getGoalNote(id) ??
        this.workflowWrite((db, audit) => {
          const refused = db
            .query(
              `SELECT 1 FROM events e WHERE e.subject_kind = 'goal' AND e.subject_id = ?
               AND e.kind = 'goal.note-withheld'
               AND NOT EXISTS (SELECT 1 FROM events c WHERE c.subject_kind = 'goal'
                 AND c.subject_id = e.subject_id AND c.kind = 'goal.boundary-hold-cleared'
                 AND c.rowid > e.rowid)`,
            )
            .get(id);
          return refused ? null : seedGoalNote(db, audit, goal);
        });
      if (!note) continue;
      return { goal, note, ...planning, scanFailures: scan.length };
    }
  }

  prepareGoalHandoffs(goalId: string) {
    return this.workflowWrite((db, audit) => {
      if (v2GoalDiscardOrigin(db, goalId)) return false;
      const tasks = db
        .query<{ id: string }>(
          "SELECT task_id AS id FROM task_stages WHERE goal_id = ? AND stage IN ('done', 'withdrawn') ORDER BY updated_at, task_id",
        )
        .all(goalId);
      for (const { id } of tasks)
        if (!appendTerminalTaskNotes(db, audit, goalId, id)) return false;
      return true;
    });
  }

  selectedGoalHandoffs(taskId: string): readonly string[] {
    return this.#read(() => {
      const row = this.#db
        .query<{ ids: string }>(
          "SELECT h.source_ids_json AS ids FROM tasks t JOIN goal_task_handoffs h ON h.proposal_id = t.proposal_id WHERE t.id = ?",
        )
        .get(taskId);
      return row ? JSON.parse(row.ids) : [];
    });
  }

  // The Conductor calls this only after it verifies every reference against main.
  completeV2Goal(goalId: string, evidence: GoalCompletionEvidence): boolean {
    return this.workflowWrite((db, audit) => {
      if (v2GoalDiscardOrigin(db, goalId)) return false;
      if (
        goalWorkflow(db, goalId) !== "v2" ||
        planningTrigger(db, goalId) !== evidence.triggerEventId ||
        latestPlannerInvocation(db, goalId, evidence.triggerEventId) !==
          evidence.executionId ||
        readGoalNote(db, goalId)?.version !== evidence.noteVersion ||
        this.#goalWaiting(goalId) ||
        this.#hostCheckJob() ||
        goalNoteBoundaryHold(db, goalId)
      )
        return false;
      const { evidence: refs, ...metadata } = evidence;
      audit.append("goal.v2-completed", "goal", goalId, {
        ...metadata,
        criteria: refs.length,
        evidenceDigest: contentDigest(refs),
      });
      db.query("INSERT INTO goal_completion_evidence VALUES (?, ?)").run(
        goalId,
        JSON.stringify(evidence),
      );
      db.query("UPDATE goals SET status = 'done' WHERE id = ?").run(goalId);
      audit.append("goal.planner-settled", "goal", goalId, {
        triggerEventId: evidence.triggerEventId,
        executionId: evidence.executionId,
      });
      return true;
    });
  }

  recordPlannerDecisionRequest(
    goalId: string,
    executionId: string,
    invocationId: string,
    answer: Extract<PlannerAnswer, { kind: "propose-decision" }>,
    rejection?: { field?: string; rule?: string },
  ) {
    return this.workflowWrite((db, audit) => {
      if (v2GoalDiscardOrigin(db, goalId)) return "goal-discarding";
      const note = readGoalNote(db, goalId);
      if (
        !note ||
        note.version !== answer.readNoteVersion ||
        planningTrigger(db, goalId) !== answer.triggerEventId ||
        latestPlannerInvocation(db, goalId, answer.triggerEventId) !==
          executionId ||
        this.#goalWaiting(goalId) ||
        this.#hostCheckJob() ||
        goalNoteBoundaryHold(db, goalId)
      )
        return "stale-planner-answer";
      const provenance: GoalNoteProvenance = {
        writer: "planner",
        trust: "ai-judgment",
        sourceRecordId: invocationId,
        taskId: null,
        executionId: invocationId,
        timestampMs: Date.parse(audit.at),
      };
      const result = writeGoalNote(
        db,
        audit,
        goalId,
        {
          ...note.sections,
          "plan-rationale": [
            ...note.sections["plan-rationale"],
            {
              provenance,
              text: answer.text,
              sources: [],
            },
          ],
        },
        provenance,
      );
      if (!result.ok) return result.error;
      const reason = classifyPlannerDecision();
      const askJson = answer.ask && canonicalJson(answer.ask, 65536);
      if (askJson)
        db.query("INSERT INTO goal_planner_asks VALUES (?, ?, ?, ?)").run(
          invocationId,
          goalId,
          result.note.version,
          askJson,
        );
      if (rejection)
        audit.append("goal.planner-rejected", "goal", goalId, {
          triggerEventId: answer.triggerEventId,
          executionId,
          invocationId,
          reason: "invalid-answer",
          ...(rejection.field !== undefined && { field: rejection.field }),
          ...(rejection.rule !== undefined && { rule: rejection.rule }),
        });
      const event = {
        triggerEventId: answer.triggerEventId,
        executionId,
        invocationId,
        reason,
        noteVersion: result.note.version,
        structuredAsk: Boolean(answer.ask),
        ...(askJson && {
          structuredAskDigest: createHash("sha256")
            .update(askJson)
            .digest("hex"),
        }),
      };
      audit.append("goal.planner-settled", "goal", goalId, event);
      audit.append("goal.v2-held", "goal", goalId, event);
      return null;
    });
  }

  recordPlannerTask(
    goalId: string,
    executionId: string,
    invocationId: string,
    answer: Extract<PlannerAnswer, { kind: "next" }>,
    tasks: readonly TaskContent[],
    replacement?: { taskId: string; revision: number; diagnosis: Diagnosis },
  ) {
    const limit = replacement ? 1 : this.v2GoalConcurrency;
    if (
      tasks.length !== answer.tasks.length ||
      tasks.length < 1 ||
      tasks.length > limit
    )
      throw new OrchestratorStoreError("task-constraints");
    const validated = tasks.map((task) => this.#validateTaskProposal(task));
    if (validated.some((task) => task.goalId !== goalId))
      throw new OrchestratorStoreError("context-mismatch");
    return this.workflowWrite((db, audit) => {
      if (v2GoalDiscardOrigin(db, goalId)) return "goal-discarding";
      const note = readGoalNote(db, goalId);
      if (
        !note ||
        note.version !== answer.readNoteVersion ||
        (replacement
          ? !replanAuthorized(
              db,
              replacement.taskId,
              replacement.revision,
              executionId,
            )
          : planningTrigger(db, goalId) !== answer.triggerEventId ||
            latestPlannerInvocation(db, goalId, answer.triggerEventId) !==
              executionId) ||
        this.#goalWaiting(goalId) ||
        this.#hostCheckJob() ||
        goalNoteBoundaryHold(db, goalId)
      )
        return "stale-planner-answer";
      const old = replacement && v2Task(db, replacement.taskId);
      if (
        replacement &&
        (!old ||
          old.goalId !== goalId ||
          old.prNumber !== null ||
          old.stage === "human-review" ||
          old.stage === "merge-queue" ||
          !plannerCreatedTask(db, old.taskId) ||
          consecutiveDiagnosisReplans(db, goalId) >= DIAGNOSIS_REPLAN_LIMIT ||
          !fitsScope(
            this.#activeGoal(goalId),
            validated[0]!,
            this.#taskCount(goalId) - 1,
            { pathsAreAdvisory: true },
          ).ok)
      )
        return "replacement-requires-human";
      const provenance: GoalNoteProvenance = {
        writer: "planner",
        trust: "ai-judgment",
        sourceRecordId: invocationId,
        taskId: null,
        executionId: invocationId,
        timestampMs: Date.parse(audit.at),
      };
      const adopted = new Set(
        answer.tasks.flatMap(({ adoptedHandoffIds }) => adoptedHandoffIds),
      );
      const handoffs = note.sections["findings-handoff"].map((entry) =>
        adopted.has(entry.provenance.sourceRecordId)
          ? adoptHandoff(entry, provenance)
          : entry,
      );
      const sourcesFor = (ids: ReadonlySet<string>) =>
        handoffs
          .filter((entry) => ids.has(entry.provenance.sourceRecordId))
          .map(handoffSource);
      const rationale = plannerRationale(answer);
      const sources = sourcesFor(adopted);
      const rationaleEntries =
        tasks.length === 1 ||
        (Array.from(rationale).length <= 8192 && sources.length <= 32)
          ? [{ provenance, text: rationale, sources }]
          : [
              ...plannerRationaleBlocks(answer),
              plannerRemaining(answer),
            ].flatMap((block, index) =>
              (block.match(/[\s\S]{1,8192}/gu) ?? [])
                .filter((text) => /\S/u.test(text))
                .map((text, part) => ({
                  provenance,
                  text,
                  sources:
                    part === 0 && index < tasks.length
                      ? sourcesFor(
                          new Set(answer.tasks[index]!.adoptedHandoffIds),
                        )
                      : [],
                })),
            );
      const result = writeGoalNote(
        db,
        audit,
        goalId,
        {
          ...note.sections,
          "findings-handoff": handoffs,
          "plan-rationale": [
            ...note.sections["plan-rationale"],
            ...rationaleEntries,
          ],
        },
        provenance,
      );
      if (!result.ok) return result.error;
      const receipts = validated.map((task, index) => {
        const proposed = answer.tasks[index]!;
        const receipt = this.#proposeTask(
          audit.at,
          task,
          { kind: "host" },
          {
            plannerInvocationId: invocationId,
            diagnosisReplacement: !!replacement,
          },
        );
        recordTaskPacingProposal(
          db,
          audit,
          receipt.id,
          goalId,
          executionId,
          proposed,
        );
        if (proposed.adoptedHandoffIds.length)
          db.query("INSERT INTO goal_task_handoffs VALUES (?, ?)").run(
            receipt.id,
            JSON.stringify(proposed.adoptedHandoffIds),
          );
        return receipt;
      });
      const receipt = receipts[0]!;
      if (old && replacement) {
        if (receipt.status !== "registered")
          throw new OrchestratorStoreError("replacement-requires-human");
        audit.append("task.diagnosis-withdraw-authorized", "task", old.taskId, {
          replacementTaskId: receipt.taskId,
          executionId,
          diagnosisClass: replacement.diagnosis.class,
        });
        transitionV2Task(db, audit, old.taskId, old.revision, {
          stage: "withdrawn",
          reason: "diagnosis-replan",
          holdReason: null,
        });
        this.#run(
          "INSERT INTO task_withdrawals VALUES (?, ?)",
          old.taskId,
          audit.at,
        );
        this.#run(
          "INSERT INTO task_supersessions VALUES (?, ?, ?, ?)",
          old.taskId,
          receipt.taskId,
          receipt.id,
          audit.at,
        );
        if (this.#taskPolicyOverride(old.taskId) === "human")
          this.#writeTaskIntegrationPolicy(
            receipt.taskId,
            "rule",
            "human",
            { kind: "host", taskId: old.taskId },
            audit.at,
          );
      }
      let predictedOverlaps = 0;
      for (const [index, task] of answer.tasks.entries()) {
        for (const other of answer.tasks.slice(index + 1)) {
          if (
            task.predictedPaths.some((path) =>
              other.predictedPaths.some((candidate) =>
                pathsOverlap(path, candidate),
              ),
            )
          )
            predictedOverlaps++;
        }
      }
      const pending = receipts.filter(({ status }) => status === "pending");
      audit.append("goal.planner-settled", "goal", goalId, {
        triggerEventId: answer.triggerEventId,
        executionId,
        invocationId,
        proposalId: receipt.id,
        ...(receipts.length > 1 && {
          proposalIds: receipts.map(({ id }) => id),
        }),
        ...(receipts.filter(({ status }) => status === "registered").length >
          1 && {
          grayZone: "parallel-merge-combination",
        }),
        readNoteVersion: answer.readNoteVersion,
        taskCount: receipts.length,
        goalConcurrency: this.v2GoalConcurrency,
        predictedOverlaps,
        ...(pending.length > 0 && {
          reason: pending.some(
            ({ id }) => !this.proposalAwaitsAgentApproval(id),
          )
            ? "needs-human"
            : "awaiting-agent-approval",
        }),
      });
      return null;
    });
  }

  v2TaskOwnsBranch(taskId: string): boolean {
    return this.#read(
      () =>
        this.#db
          .query<{ id: string }>(
            `
        SELECT t.id FROM tasks AS t JOIN goal_workflows AS w ON w.goal_id = t.goal_id
        WHERE w.workflow = 'v2' AND substr(t.id, 1, 8) = substr(?, 1, 8)
        ORDER BY t.rowid LIMIT 1
      `,
          )
          .get(identifier(taskId))?.id === taskId,
    );
  }

  recoverInterruptedV2Executions(): number {
    const needed = this.#read(() =>
      this.#db
        .query(
          `SELECT 1 FROM executions WHERE ${interruptedV2Execution} LIMIT 1`,
        )
        .get(),
    );
    if (!needed) return 0;
    return this.#write((at) => {
      // The launcher opens this store before it acquires the exclusive
      // session. Another launcher may still own live executions.
      // Stale sessions follow the regular operator reconciliation path.
      if (
        this.#db
          .query(
            `
        SELECT 1 FROM actor_sessions WHERE actor = 'Concierge' AND status = 'active'
          AND session_kind <> 'interactive'
      `,
          )
          .get()
      )
        return 0;
      const executions = this.#db
        .query<{ id: string }>(
          `
        UPDATE executions SET status = 'failed', finished_at = ?,
          result_json = '{"code":"interrupted"}'
        WHERE ${interruptedV2Execution}
        RETURNING id
      `,
        )
        .all(at);
      for (const { id } of executions)
        this.#event(
          at,
          "execution.finished",
          "execution",
          id,
          {
            status: "failed",
            code: "interrupted",
            origin: "host",
          },
          { executionId: id },
        );
      return executions.length;
    });
  }

  recordGoalWorkflow(id: string): boolean {
    return this.workflowWrite((db, audit) => {
      const recorded = recordGoalWorkflow(db, audit, id, this.#workflow);
      if (recorded && this.#workflow === "v2")
        seedGoalNote(db, audit, goalRecord(required(this.#goal(id))));
      return recorded;
    });
  }

  recordCheckConfiguration(
    checks: ResolvedChecks,
    approvedCommit?: string,
  ): boolean {
    return this.#workflowWrite((db, audit) => {
      try {
        return recordCheckConfiguration(db, audit, checks, approvedCommit);
      } catch (error) {
        if (
          error instanceof ContractError ||
          error instanceof OrchestratorStoreError
        )
          throw error;
        // This optional startup record can fail after rollback. Errors during
        // commit or rollback still reach the writer's quarantine handling.
        throw new OrchestratorStoreError("write-failed");
      }
    }, true);
  }

  #read<T>(read: () => T): T {
    if (this.#closed) throw new OrchestratorStoreError("closed");
    try {
      return read();
    } catch (error) {
      if (error instanceof OrchestratorStoreError) throw error;
      throw new OrchestratorStoreError("read-failed");
    }
  }

  // allowBusyAtStart is only for record-only writes. Never pass it for a
  // privileged write or for an audit write that a side effect depends on.
  #write<T>(
    write: (at: string) => T,
    allowBusyAtStart = false,
    settlingHostCheck = false,
  ): T {
    if (this.#closed) throw new OrchestratorStoreError("closed");
    if (this.#writeFailed && !settlingHostCheck)
      throw new OrchestratorStoreError("write-failed");
    if (this.#changingGoalBranch) throw new GoalBranchChangeInProgressError();
    let started = false;
    try {
      return this.#db
        .transaction(() => {
          started = true;
          return write(new Date().toISOString());
        })
        .immediate();
    } catch (error) {
      if (
        error instanceof OrchestratorStoreError ||
        error instanceof GoalTextTooLargeError
      )
        throw error;
      // SQLite rolls back callback failures. Quarantine the writer if a commit failed ambiguously.
      if (!(
        allowBusyAtStart &&
        !started &&
        (error as { code?: string } | null)?.code === "SQLITE_BUSY"
      ))
        this.#writeFailed = true;
      throw new OrchestratorStoreError("write-failed");
    }
  }

  #writeWithReview<T>(
    targets: readonly (HumanReviewTarget | PrReviewTarget)[],
    write: (at: string) => T,
  ): T {
    return this.#withHumanReview(targets, () => this.#write(write));
  }

  #run(sql: string, ...values: Binding[]): void {
    if (this.#db.query(sql).run(...values).changes !== 1) throw new Error();
  }

  #event(
    at: string,
    kind: string,
    subjectKind: string,
    subjectId: string,
    data: object,
    correlation: { sessionId?: string; executionId?: string } = {},
  ): string {
    const id = randomUUID();
    this.#run(
      "INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      at,
      kind,
      subjectKind,
      subjectId,
      correlation.sessionId ?? null,
      correlation.executionId ?? null,
      canonicalJson(data, eventDataLimits.get(kind) ?? eventDataLimit),
    );
    return id;
  }

  #humanReviewEvidence(
    at: string,
    kind: "proposal" | "goal",
    id: string,
    paths: readonly string[],
  ) {
    const json = JSON.stringify(paths);
    if (Buffer.byteLength(json) <= 512) return { humanReviewPaths: paths };
    // Keep the existing event size limit, even for long paths or a large diff.
    const humanReviewEvidence = randomUUID();
    for (let offset = 0; offset < json.length;) {
      let end = Math.min(offset + 512, json.length);
      const last = json.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
      this.#event(at, "human-review.paths", kind, id, {
        humanReviewEvidence,
        chunk: json.slice(offset, end),
      });
      offset = end;
    }
    return { humanReviewEvidence };
  }

  recordApiCall(
    sessionId: string,
    event:
      | { kind: "connected" | "disconnected"; durationMs: number }
      | { kind: "authorized"; callId: string; tool: string; durationMs: number }
      | {
          kind: "call";
          callId: string;
          tool: string;
          outcome: "ok" | "denied" | "error";
          code: string;
          reason?: string;
          durationMs: number;
          executionId?: string;
          /** A guest output tail handed to Concierge: references only. */
          guestOutput?: {
            id: string;
            logSha256: string;
            tailSha256: string;
            tailBytes: number;
          };
        },
  ): void {
    const id = identifier(sessionId);
    const { kind, ...data } = event;
    const executionId = event.kind === "call" ? event.executionId : undefined;
    if ("executionId" in data) delete data.executionId;
    this.#write((at) => {
      this.#event(at, `host-api.${kind}`, "session", id, data, {
        sessionId: id,
        ...(executionId === undefined ? {} : { executionId }),
      });
    });
  }

  recordConciergeDraft(characters: number, sha256: string): void {
    this.#write((at) => {
      this.#event(at, "concierge.draft-authorized", "actor", "Concierge", {
        origin: { kind: "operator", channel: "operator-ui" },
        characters,
        sha256,
      });
    });
  }

  recordConciergeDraftQueued(
    sha256: string,
    characters: number,
    status: "ready" | "terminal-idle",
    waitMs: number,
  ): void {
    this.#write((at) => {
      this.#event(at, "concierge.draft-queued", "actor", "Concierge", {
        origin: { kind: "operator", channel: "operator-ui" },
        sha256,
        characters,
        status,
        waitMs,
      });
    });
  }

  recordConciergeDraftDelivered(sha256: string, waitedMs: number): void {
    this.#write((at) => {
      this.#event(at, "concierge.draft-delivered", "actor", "Concierge", {
        origin: { kind: "operator", channel: "operator-ui" },
        sha256,
        waitedMs,
      });
    });
  }

  recordConciergeDraftFailed(
    sha256: string,
    reason: ConciergeDraftFailureReason,
    waitedMs: number,
  ): void {
    this.#write((at) => {
      this.#event(at, "concierge.draft-failed", "actor", "Concierge", {
        origin: { kind: "operator", channel: "operator-ui" },
        sha256,
        reason,
        waitedMs,
      });
    });
  }

  isActiveConciergeSession(sessionId: string): boolean {
    const id = identifier(sessionId);
    return this.#read(() => this.#activeConciergeSession(id));
  }

  #defaults(): PolicySet {
    const row = required(
      this.#db
        .query<{ policies_json: string }>(
          "SELECT policies_json FROM project_policy WHERE id = 1",
        )
        .get(),
    );
    return validatePolicies(JSON.parse(row.policies_json));
  }

  #explicitDefaults(): Gate[] {
    return JSON.parse(
      required(
        this.#db
          .query<{ json: string }>(
            "SELECT explicit_json AS json FROM project_policy WHERE id = 1",
          )
          .get(),
      ).json,
    ) as Gate[];
  }

  async searchMemory<Human extends boolean = false>(
    query: unknown,
    human?: Human,
    scan?: CredentialScanner,
  ): Promise<MemorySearchResult<Human>>;
  async searchMemory(
    query: unknown,
    human = false,
    scan?: CredentialScanner,
  ): Promise<MemorySearchResult<boolean>> {
    const {
      key,
      tags,
      author,
      updatedAfter,
      updatedBefore,
      terms,
      sort,
      limit,
    } = parseMemoryQuery(query);
    const predicates: string[] = [];
    const values: Binding[] = [];
    const filter = (sql: string, ...bindings: Binding[]) => {
      predicates.push(sql);
      values.push(...bindings);
    };
    const longTerms: string[] = [];
    const shortTerms: string[] = [];
    for (const term of terms) {
      if ([...term].length >= 3) longTerms.push(term);
      else {
        shortTerms.push(term);
        const pattern = `%${memoryLike(term)}%`;
        filter(
          "(memory_fts.key LIKE ? ESCAPE '\\' OR memory_fts.summary LIKE ? ESCAPE '\\' OR memory_fts.body LIKE ? ESCAPE '\\')",
          pattern,
          pattern,
          pattern,
        );
      }
    }
    if (longTerms.length) filter("memory_fts MATCH ?", memoryMatch(longTerms));
    if (key?.endsWith("/"))
      filter("v.key LIKE ? ESCAPE '\\'", memoryLike(key) + "%");
    else if (key) filter("v.key = ?", key);
    for (const tag of tags.all ?? [])
      filter("EXISTS (SELECT 1 FROM json_each(v.tags) WHERE value = ?)", tag);
    if (tags.any) {
      filter(
        tags.any.length
          ? `EXISTS (SELECT 1 FROM json_each(v.tags) WHERE value IN (${tags.any.map(() => "?").join(",")}))`
          : "0",
        ...tags.any,
      );
    }
    for (const tag of tags.none ?? [])
      filter(
        "NOT EXISTS (SELECT 1 FROM json_each(v.tags) WHERE value = ?)",
        tag,
      );
    if (author) filter("v.author = ?", author);
    if (updatedAfter) filter("v.updated_at > ?", updatedAfter);
    if (updatedBefore) filter("v.updated_at < ?", updatedBefore);
    const order: string[] = [];
    if (sort === "relevance") {
      // FTS5 relevance uses corpus statistics that include withheld rows.
      if (human && longTerms.length) order.push("bm25(memory_fts)");
      const rankedTerms = human ? shortTerms : terms;
      if (rankedTerms.length) {
        const hits = rankedTerms.flatMap((term) =>
          ["key", "summary", "body"].map((column) => {
            values.push(term);
            return `(length(memory_fts.${column}) - length(replace(memory_fts.${column}, ?, '')))`;
          }),
        );
        order.push(`(${hits.join(" + ")}) DESC`);
      }
    }
    order.push("v.updated_at DESC", "v.id DESC");
    const where = predicates.length ? `WHERE ${predicates.join(" AND ")}` : "";
    const rows = this.#read(() =>
      this.#db
        .query<MemoryRow & { seen: number }>(
          `
        SELECT ${memoryColumns}, c.seen
        FROM memory_current c
        JOIN memory_versions v ON v.id = c.version_id
        ${terms.length ? "JOIN memory_fts ON memory_fts.rowid = c.version_id" : ""}
        ${where} ORDER BY ${order.join(", ")} LIMIT ?
      `,
        )
        .all(...values, human ? limit + 1 : MEMORY_CAP),
    );
    const candidates = (human ? rows.slice(0, limit) : rows).map(
      ({ seen, ...row }) => {
        const entry = memoryEntry(row);
        const snippet = terms.length ? memorySnippet(entry, terms) : undefined;
        const { body: _body, ...metadata } = entry;
        const item = {
          ...metadata,
          summary: human ? entry.summary : escapeMemoryControls(entry.summary),
          ...(snippet === undefined
            ? {}
            : { snippet: human ? snippet : escapeMemoryControls(snippet) }),
          ...(human ? { unseen: !seen && entry.author === "concierge" } : {}),
        };
        return {
          item,
          sources: [...memoryEntrySources(entry), JSON.stringify(item)],
        };
      },
    );
    const clean = await screenMemoryEntries(
      candidates.map(({ sources }) => sources),
      scan,
    );
    if (human) {
      const withheld = ({
        key,
        version,
        author,
        updatedAt,
      }: (typeof candidates)[number]["item"]) => ({
        key,
        version,
        author,
        updatedAt,
        withheld: "credential-screening" as const,
      });
      const result = {
        items: candidates.map(({ item }, i) =>
          clean[i] ? item : withheld(item),
        ),
        truncated: rows.length > limit,
      };
      if (
        clean.some(Boolean) &&
        !(await memorySourcesClean([JSON.stringify(result)], scan))
      )
        result.items = candidates.map(({ item }) => withheld(item));
      const deletions = this.#read(() =>
        this.#db
          .query<MemoryDeletion>(
            `
        SELECT v.key, v.version, v.updated_at AS updatedAt
        FROM memory_unseen_deletions d JOIN memory_versions v ON v.id = d.version_id
        ORDER BY d.version_id DESC LIMIT 10
      `,
          )
          .all(),
      );
      return { ...result, ...(deletions.length && { deletions }) };
    }

    const cleanCount = clean.filter(Boolean).length;
    const contentFilter =
      terms.length > 0 ||
      Boolean(tags.all?.length || tags.any || tags.none?.length);
    const items: MemorySearchResult<false>["items"] = [];
    let withheldUnnamed = 0;
    // Markers can fill spare slots without displacing clean entries.
    let markerSlots = limit - cleanCount;
    const keyChecks = contentFilter
      ? []
      : await screenMemoryEntries(
          candidates.flatMap(({ item }, i) => (clean[i] ? [] : [[item.key]])),
          scan,
        );
    let keyIndex = 0;
    for (const [i, { item }] of candidates.entries()) {
      if (clean[i]) {
        if (items.length < limit) items.push(item);
      } else if (!contentFilter) {
        if (!keyChecks[keyIndex++]) withheldUnnamed++;
        else if (markerSlots > 0) {
          items.push(withheldMemory(item));
          markerSlots--;
        }
      }
    }
    const result: MemorySearchResult<false> = {
      items,
      truncated: cleanCount > limit,
      ...(withheldUnnamed && { withheldUnnamed }),
    };
    if (!(await memorySourcesClean([JSON.stringify(result)], scan)))
      throw new ClaudeRunError("credential-leak");
    return result;
  }

  async searchConciergeMemory(
    query: unknown,
    sessionId: string,
    scan?: CredentialScanner,
  ) {
    const queryHash = createHash("sha256")
      .update(JSON.stringify(parseMemoryQuery(query)))
      .digest("hex");
    const result = await this.searchMemory(query, false, scan);
    this.#auditMemoryRead(sessionId, "memory.search", {
      queryHash,
      resultCount: result.items.length,
      truncated: result.truncated,
      returned: result.items.map(({ key, version }) => [key, version]),
      ...(result.withheldUnnamed && {
        withheldUnnamed: result.withheldUnnamed,
      }),
    });
    return result;
  }

  getMemory(value: unknown): MemoryEntry | null {
    const key = memoryKey(value);
    return this.#read(() => {
      const row = this.#db
        .query<MemoryRow>(
          `
        SELECT ${memoryColumns} FROM memory_current c
        JOIN memory_versions v ON v.id = c.version_id WHERE c.key = ?
      `,
        )
        .get(key);
      return row && memoryEntry(row);
    });
  }

  memoryHandoff(): { updatedAt: string; version: number } | null {
    return this.#read(() =>
      this.#db
        .query<{ updatedAt: string; version: number }>(
          `
      SELECT v.updated_at AS updatedAt, v.version FROM memory_current c
      JOIN memory_versions v ON v.id = c.version_id WHERE c.key = 'handoff'
    `,
        )
        .get(),
    );
  }

  async putMemory(
    value: unknown,
    origin: MemoryOrigin,
    scan?: CredentialScanner,
  ): Promise<MemoryReceipt> {
    const { key, summary, tags, body, expectedVersion } = memoryPut(value);
    const entry = { key, summary, tags, body };
    await screenMemorySources(memoryEntrySources(entry), scan);
    return this.#writeMemory(key, expectedVersion, origin, entry);
  }

  deleteMemory(value: unknown, origin: MemoryOrigin): MemoryReceipt {
    const { key, expectedVersion } = memoryWriteKey(value, true);
    return this.#writeMemory(key, expectedVersion, origin);
  }

  #writeMemory(
    key: string,
    expectedVersion: number,
    origin: MemoryOrigin,
    entry?: Pick<MemoryEntry, "summary" | "tags" | "body">,
  ): MemoryReceipt {
    const source = memoryOrigin(origin);
    return this.#write((updatedAt) => {
      const sessionId =
        source.channel === "concierge" ? source.sessionId : undefined;
      if (sessionId !== undefined && !this.isActiveConciergeSession(sessionId))
        throw new OrchestratorStoreError("session-inactive");
      if (
        sessionId !== undefined &&
        required(
          this.#db
            .query<{ count: number }>(
              `
          SELECT count(*) AS count FROM events
          WHERE session_id = ? AND kind IN ('memory.put', 'memory.delete')
        `,
            )
            .get(sessionId),
        ).count >= MEMORY_SESSION_WRITES
      )
        throw new OrchestratorStoreError("memory-rate-limited");
      const author = sessionId === undefined ? "human" : "concierge";
      const previous = this.#db
        .query<{ id: number; version: number; live: number; author: string }>(
          `
        SELECT id, version, author, body IS NOT NULL AS live FROM memory_versions
        WHERE key = ? ORDER BY version DESC LIMIT 1
      `,
        )
        .get(key);
      if (expectedVersion !== (previous?.live ? previous.version : 0))
        throw new OrchestratorStoreError("memory-stale");
      const version = (previous?.version ?? 0) + 1;
      if (
        entry &&
        !previous?.live &&
        required(
          this.#db
            .query<{ count: number }>(
              "SELECT count(*) AS count FROM memory_current",
            )
            .get(),
        ).count >= MEMORY_CAP
      )
        throw new OrchestratorStoreError("memory-capacity");
      const tags = entry ? JSON.stringify(entry.tags) : null;
      const { id } = required(
        this.#db
          .query<{ id: number }>(
            `
        INSERT INTO memory_versions (key, version, summary, tags, body, author, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id
      `,
          )
          .get(
            key,
            version,
            entry?.summary ?? null,
            tags,
            entry?.body ?? null,
            author,
            updatedAt,
          ),
      );
      if (previous?.live) {
        this.#run("DELETE FROM memory_current WHERE key = ?", key);
        this.#run("DELETE FROM memory_fts WHERE rowid = ?", previous.id);
      }
      if (entry) {
        this.#run(
          "INSERT INTO memory_current (key, version_id) VALUES (?, ?)",
          key,
          id,
        );
        this.#run(
          "INSERT INTO memory_fts (rowid, key, summary, body) VALUES (?, ?, ?, ?)",
          id,
          key,
          normalizeMemoryText(entry.summary),
          normalizeMemoryText(entry.body),
        );
      } else if (author === "concierge" && previous?.author === "human") {
        this.#run(
          "INSERT INTO memory_unseen_deletions (version_id) VALUES (?)",
          id,
        );
      }
      this.#event(
        updatedAt,
        entry ? "memory.put" : "memory.delete",
        "memory",
        key,
        {
          key,
          version,
          previousVersion: previous?.version ?? 0,
          author,
          origin: source.channel,
          summaryBytes: Buffer.byteLength(entry?.summary ?? ""),
          tagsBytes: Buffer.byteLength(tags ?? ""),
          bodyBytes: Buffer.byteLength(entry?.body ?? ""),
          sha256: createHash("sha256")
            .update(JSON.stringify(entry ?? null))
            .digest("hex"),
        },
        sessionId === undefined ? {} : { sessionId },
      );
      return { key, version, updatedAt };
    });
  }

  markMemorySeen(value: unknown, origin: "operator-ui" | "cli"): { ok: true } {
    const { deleted, ...input } = fields(value, [
      "key",
      "expectedVersion",
      "deleted",
    ]);
    if (deleted !== undefined && deleted !== true)
      throw new OrchestratorStoreError("invalid-params");
    const { key, expectedVersion } = memoryWriteKey(input, true);
    oneOf(origin, ["operator-ui", "cli"]);
    return this.#write((at) => {
      if (deleted) {
        const row = this.#db
          .query<{ id: number }>(
            `
          SELECT d.version_id AS id FROM memory_unseen_deletions d
          JOIN memory_versions v ON v.id = d.version_id WHERE v.key = ? AND v.version = ?
        `,
          )
          .get(key, expectedVersion);
        if (row) {
          this.#run(
            "DELETE FROM memory_unseen_deletions WHERE version_id = ?",
            row.id,
          );
          this.#event(at, "memory.seen", "memory", key, {
            key,
            version: expectedVersion,
            origin,
            deleted,
          });
        }
        return { ok: true };
      }
      const row = this.#db
        .query<{ version: number; author: string; seen: number }>(
          `
        SELECT v.version, v.author, c.seen FROM memory_current c
        JOIN memory_versions v ON v.id = c.version_id WHERE c.key = ?
      `,
        )
        .get(key);
      if (row?.version !== expectedVersion)
        throw new OrchestratorStoreError("memory-stale");
      if (row.author === "concierge" && !row.seen) {
        this.#run("UPDATE memory_current SET seen = 1 WHERE key = ?", key);
        this.#event(at, "memory.seen", "memory", key, {
          key,
          version: expectedVersion,
          origin,
        });
      }
      return { ok: true };
    });
  }

  #auditMemoryRead(
    sessionId: string,
    kind: "memory.get" | "memory.search" | "session.memory",
    data: object,
  ) {
    try {
      this.#write((at) => {
        if (!this.isActiveConciergeSession(sessionId))
          throw new OrchestratorStoreError("session-inactive");
        this.#event(at, kind, "session", sessionId, data, { sessionId });
      });
    } catch (error) {
      if (
        error instanceof OrchestratorStoreError &&
        error.code === "session-inactive"
      )
        throw error;
      throw new OrchestratorStoreError("audit-unavailable");
    }
  }

  async readConciergeMemory(
    value: unknown,
    sessionId: string,
    scan?: CredentialScanner,
  ) {
    const key = memoryKey(value);
    const entry = this.getMemory(key);
    const body = escapeMemoryControls(entry?.body ?? "");
    if (!entry) await screenMemorySources([key], scan);
    const withheld =
      entry &&
      !(await memorySourcesClean(
        [
          ...memoryEntrySources(entry),
          JSON.stringify({
            body,
            updatedAt: entry.updatedAt,
            version: entry.version,
          }),
        ],
        scan,
      ))
        ? withheldMemory(entry)
        : null;
    this.#auditMemoryRead(sessionId, "memory.get", {
      key,
      version: entry?.version ?? null,
      bodyBytes: Buffer.byteLength(entry?.body ?? ""),
      sha256: entry
        ? createHash("sha256").update(entry.body).digest("hex")
        : null,
      ...(withheld && { withheld }),
    });
    return withheld ?? (entry && { ...entry, body });
  }

  async conciergeMemoryStartup(
    sessionId: string,
    scan?: CredentialScanner,
  ): Promise<string> {
    const { handoff, pinned } = this.#read(() =>
      this.#db
        .transaction(() => ({
          handoff: this.getMemory("handoff"),
          pinned: this.#db
            .query<MemoryRow>(
              `
          SELECT ${memoryColumns} FROM memory_current c
          JOIN memory_versions v ON v.id = c.version_id
          WHERE EXISTS (SELECT 1 FROM json_each(v.tags) WHERE value = 'pinned')
          ORDER BY v.updated_at DESC, v.id DESC
        `,
            )
            .all()
            .map(memoryEntry),
        }))
        .deferred(),
    );
    const entries = [
      ...(handoff ? [handoff] : []),
      ...pinned.filter(({ key }) => key !== handoff?.key),
    ];
    const clean = await screenMemoryEntries(
      entries.map(memoryEntrySources),
      scan,
    );
    const screened = new Set(
      entries.filter((_, i) => clean[i]).map(({ key }) => key),
    );
    const buildMemory = async (): Promise<MemoryStartup> => {
      const memory: MemoryStartup = {
        handoff: null,
        pinned: [],
        pinnedTruncated: false,
      };
      const withheld: MemoryWithheld[] = [];
      const blocked = entries.filter(({ key }) => !screened.has(key));
      const keyChecks = await screenMemoryEntries(
        blocked.map(({ key }) => [key]),
        scan,
      );
      const safeKeys = new Set(
        blocked.filter((_, i) => keyChecks[i]).map(({ key }) => key),
      );
      const withheldUnnamed = blocked.length - safeKeys.size;
      if (handoff) {
        if (screened.has(handoff.key)) {
          const { body, updatedAt, version } = handoff;
          memory.handoff = {
            body: escapeMemoryControls(body),
            updatedAt,
            version,
          };
        } else if (safeKeys.has(handoff.key))
          withheld.push(withheldMemory(handoff));
      }
      let bytes =
        Buffer.byteLength(JSON.stringify(memory)) +
        Buffer.byteLength(JSON.stringify(withheld)) +
        16;
      for (const { key, summary, updatedAt, version } of pinned) {
        const visible = screened.has(key);
        if (!visible && (key === handoff?.key || !safeKeys.has(key))) continue;
        const item = visible
          ? { key, summary: escapeMemoryControls(summary), updatedAt }
          : withheldMemory({ key, version });
        bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
        if (bytes > MEMORY_STARTUP_BYTES - 512) {
          memory.pinnedTruncated = true;
          break;
        }
        if ("reason" in item) withheld.push(item);
        else memory.pinned.push(item);
      }
      if (withheld.length) memory.withheld = withheld;
      if (withheldUnnamed) memory.withheldUnnamed = withheldUnnamed;
      return memory;
    };
    let memory = await buildMemory();
    let text = memoryStartupText(memory);
    if (!(await memorySourcesClean([text], scan))) {
      if (!memory.handoff && !memory.pinned.length)
        throw new ClaudeRunError("credential-leak");
      // A combined prompt can match a pattern that did not match any individual entry.
      screened.clear();
      memory = await buildMemory();
      text = memoryStartupText(memory);
      if (!(await memorySourcesClean([text], scan)))
        throw new ClaudeRunError("credential-leak");
    }
    if (Buffer.byteLength(text) > MEMORY_STARTUP_BYTES)
      throw new OrchestratorStoreError("read-failed");
    this.#auditMemoryRead(sessionId, "session.memory", {
      handoffVersion: memory.handoff?.version ?? null,
      pinnedCount: memory.pinned.length,
      pinnedTruncated: memory.pinnedTruncated,
      ...(memory.withheld && { withheld: memory.withheld }),
      ...(memory.withheldUnnamed && {
        withheldUnnamed: memory.withheldUnnamed,
      }),
      bytes: Buffer.byteLength(text),
      sha256: createHash("sha256").update(text).digest("hex"),
    });
    return text;
  }

  getProjectInstructions(): ProjectInstructions | null {
    return this.#read(() =>
      this.#db
        .query<ProjectInstructions>(
          "SELECT version, text, bytes, sha256, created_at AS createdAt, origin FROM project_instruction_versions ORDER BY version DESC LIMIT 1",
        )
        .get(),
    );
  }

  setProjectInstructions(
    text: unknown,
    origin: SettingsOrigin,
    expectedVersion: number,
  ): ProjectInstructions {
    oneOf(origin, ["cli", "operator-ui"]);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
      throw new ContractError();
    try {
      validateProjectInstructionText(text);
    } catch (error) {
      if (error instanceof InstructionLayerError)
        throw new OrchestratorStoreError(error.code, error.next);
      throw error;
    }
    const bytes = Buffer.byteLength(text);
    const sha256 = createHash("sha256").update(text).digest("hex");
    return this.#write((createdAt) => {
      if (this.#hostCheckJob())
        throw new OrchestratorStoreError("host-check-blocked");
      const current = this.getProjectInstructions();
      const previousVersion = current?.version ?? 0;
      if (expectedVersion !== previousVersion)
        throw new OrchestratorStoreError("project-instructions-stale");
      const version = previousVersion + 1;
      this.#run(
        "INSERT INTO project_instruction_versions VALUES (?, ?, ?, ?, ?, ?)",
        version,
        text,
        bytes,
        sha256,
        createdAt,
        origin,
      );
      this.#event(createdAt, "project.instructions-set", "project", "project", {
        version,
        previousVersion,
        bytes,
        beforeSha256: current?.sha256 ?? null,
        sha256,
        origin,
      });
      return { version, text, bytes, sha256, createdAt, origin };
    });
  }

  setProjectDefaults(
    policies: PolicySet,
    by: Operator,
    origin: SettingsOrigin = "cli",
    bindsScopeGrowth?: boolean,
  ): void {
    oneOf(origin, ["cli", "operator-ui"]);
    const requested = validatePolicies(policies);
    const binding = scopeGrowthBinding(bindsScopeGrowth);
    if (binding !== undefined && requested["task-registration"] === undefined)
      throw new ContractError();
    if (parseOrigin(by).kind !== "operator") throw new ContractError();
    this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      const before = this.#defaults();
      const beforeBindsScopeGrowth =
        this.#scopeGrowthProject().bindsScopeGrowth;
      const defaults = { ...before, ...requested };
      const beforeExplicit = this.#explicitDefaults();
      const afterExplicit = GATES.filter(
        (gate) =>
          beforeExplicit.includes(gate) || Object.hasOwn(requested, gate),
      );
      this.#run(
        "UPDATE project_policy SET policies_json = ?, explicit_json = ? WHERE id = 1",
        canonicalJson(defaults),
        canonicalJson(afterExplicit),
      );
      if (binding !== undefined)
        this.#run(
          "UPDATE scope_growth_project SET binds_scope_growth = ? WHERE id = 1",
          Number(binding),
        );
      this.#event(at, "project.defaults-set", "project", "project", {
        defaults,
        before,
        after: defaults,
        beforeExplicit,
        afterExplicit,
        origin,
        ...(binding !== undefined && {
          beforeBindsScopeGrowth,
          bindsScopeGrowth: binding,
        }),
      });
    });
  }

  #scopeGrowthProject() {
    const { scopeGrowth, bindsScopeGrowth } = required(
      this.#db
        .query<{
          scopeGrowth: ScopeGrowthMode;
          bindsScopeGrowth: number;
        }>(
          "SELECT scope_growth AS scopeGrowth, binds_scope_growth AS bindsScopeGrowth FROM scope_growth_project WHERE id = 1",
        )
        .get(),
    );
    return { scopeGrowth, bindsScopeGrowth: bindsScopeGrowth === 1 };
  }

  #scopeGrowthGoal(goalId: string): ScopeGrowthMode {
    return (
      this.#db
        .query<{ scopeGrowth: ScopeGrowthMode }>(
          "SELECT scope_growth AS scopeGrowth FROM scope_growth_goals WHERE goal_id = ?",
        )
        .get(goalId)?.scopeGrowth ?? "on"
    );
  }

  #scopeGrowthGoalBinding(goalId: string, gate: RuleGate): boolean {
    return (
      this.#db
        .query(
          "SELECT 1 FROM scope_growth_goal_bindings WHERE goal_id = ? AND gate = ?",
        )
        .get(goalId, gate) !== null
    );
  }

  configureOutputLanguage(config: OutputLanguageConfig | undefined): void {
    this.#outputLanguageConfig = config ? { ...config } : null;
  }

  #latestOutputLanguage(): OutputLanguage | null {
    // Recorded events are trusted, but read only the closed set into prompts.
    const latest = this.#db
      .query<{ language: unknown }>(
        `SELECT json_extract(data, '$.language') AS language FROM events
           WHERE subject_kind = 'project' AND subject_id = 'project'
             AND kind = 'project.output-language-set'
           ORDER BY rowid DESC LIMIT 1`,
      )
      .get()?.language;
    return isOutputLanguage(latest) ? latest : null;
  }

  // Only Workplace sets the language. There is no CLI command for it.
  setOutputLanguage(language: OutputLanguage | null, origin: "operator-ui") {
    if (language !== null) oneOf(language, OUTPUT_LANGUAGES);
    oneOf(origin, ["operator-ui"]);
    this.#write((at) => {
      const before = this.#latestOutputLanguage();
      this.#event(at, "project.output-language-set", "project", "project", {
        before,
        language,
        origin,
      });
    });
  }

  outputLanguageSettings() {
    return this.#read(() => {
      const workplace = this.#latestOutputLanguage();
      const config = this.#outputLanguageConfig;
      return {
        workplace,
        config: config && { ...config },
        effective: workplace ?? config?.language ?? null,
      };
    });
  }

  outputLanguage(): OutputLanguage | undefined {
    return this.outputLanguageSettings().effective ?? undefined;
  }

  /** The effective language and where it came from, for execution audit. */
  outputLanguageChoice(): OutputLanguageChoice | undefined {
    const { workplace, config } = this.outputLanguageSettings();
    if (workplace) return { language: workplace, source: "workplace" };
    return config ?? undefined;
  }

  setScopeGrowth(
    scopeGrowth: ScopeGrowthMode,
    origin: SettingsOrigin,
    goalId?: string,
  ): void {
    oneOf(scopeGrowth, SCOPE_GROWTH_MODES);
    oneOf(origin, ["cli", "operator-ui"]);
    this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      if (goalId === undefined) {
        const before = this.#scopeGrowthProject().scopeGrowth;
        this.#run(
          "UPDATE scope_growth_project SET scope_growth = ? WHERE id = 1",
          scopeGrowth,
        );
        this.#event(at, "project.scope-growth-set", "project", "project", {
          before,
          scopeGrowth,
          origin,
        });
        return;
      }
      const { id } = required(this.#goal(identifier(goalId)));
      this.assertCurrentGoal(id);
      const before = this.#scopeGrowthGoal(id);
      this.#run(
        "INSERT INTO scope_growth_goals VALUES (?, ?) ON CONFLICT (goal_id) DO UPDATE SET scope_growth = excluded.scope_growth",
        id,
        scopeGrowth,
      );
      this.#event(at, "goal.scope-growth-set", "goal", id, {
        before,
        scopeGrowth,
        origin,
      });
    });
  }

  scopeGrowthSettings(goalId?: string) {
    return this.#read(() => {
      const project = this.#scopeGrowthProject();
      if (goalId === undefined) return { project };
      const { id } = required(this.#goal(identifier(goalId)));
      return {
        project,
        goal: {
          scopeGrowth: this.#scopeGrowthGoal(id),
          bindsScopeGrowth: {
            "task-registration": this.#scopeGrowthGoalBinding(
              id,
              "task-registration",
            ),
            integration: this.#scopeGrowthGoalBinding(id, "integration"),
          },
        },
      };
    });
  }

  #rules(): DelegationRule[] {
    return JSON.parse(
      required(
        this.#db
          .query<{ json: string }>(
            "SELECT rules_json AS json FROM delegation_rules WHERE id = 1",
          )
          .get(),
      ).json,
    ) as DelegationRule[];
  }

  #goalPolicyOverride(goalId: string, gate: RuleGate): GoalPolicy {
    return (
      this.#db
        .query<{ value: GoalPolicy }>(
          "SELECT value FROM goal_policy WHERE goal_id = ? AND gate = ?",
        )
        .get(goalId, gate)?.value ?? "inherit"
    );
  }

  #taskPolicyOverride(taskId: string): TaskPolicy {
    return (
      this.#db
        .query<{ value: TaskPolicy }>(
          "SELECT value FROM task_policy WHERE task_id = ?",
        )
        .get(taskId)?.value ?? "rule"
    );
  }

  goalPolicyOverrides(goalId: string) {
    return this.#read(() => {
      const id = this.#goalId(identifier(goalId));
      return {
        "task-registration": this.#goalPolicyOverride(id, "task-registration"),
        integration: this.#goalPolicyOverride(id, "integration"),
      };
    });
  }

  taskPolicyOverride(taskId: string): TaskPolicy {
    return this.#read(() =>
      this.#taskPolicyOverride(this.#taskId(identifier(taskId))),
    );
  }

  policySettings() {
    return this.#read(() =>
      this.#db
        .transaction(() => {
          const hits = this.#db
            .query<{ ruleId: string; hits: number }>(
              `
        SELECT json_extract(data, '$.ruleId') AS ruleId, count(*) AS hits FROM events
        WHERE kind = 'proposal.decided' AND at >= ? AND json_extract(data, '$.source') = 'rule'
        GROUP BY ruleId
      `,
            )
            .all(new Date(Date.now() - 7 * 86_400_000).toISOString());
          const counts = new Map(
            hits.map(({ ruleId, hits }) => [ruleId, hits]),
          );
          const rules = this.#rules();
          return freeze({
            defaults: this.#defaults(),
            explicitDefaults: this.#explicitDefaults(),
            ...this.#scopeGrowthProject(),
            rulesRevision: contentDigest(rules),
            rules: rules.map((rule) => ({
              ...rule,
              hitsLast7Days: counts.get(rule.id) ?? 0,
            })),
            invariants: POLICY_INVARIANTS,
          });
        })
        .deferred(),
    );
  }

  policyOverrides() {
    return this.#read(() => ({
      goals: this.#db
        .query<{ goalId: string; gate: RuleGate; value: GoalPolicy }>(
          "SELECT goal_id AS goalId, gate, value FROM goal_policy WHERE value <> 'inherit' ORDER BY goal_id, gate",
        )
        .all(),
      tasks: this.#db
        .query<{ taskId: string; value: TaskPolicy }>(
          "SELECT task_id AS taskId, value FROM task_policy WHERE value <> 'rule' ORDER BY task_id",
        )
        .all(),
    }));
  }

  setRules(
    rules: unknown,
    origin: SettingsOrigin,
    expectedRevision?: string,
  ): void {
    const after = validateDelegationRules(rules);
    oneOf(origin, ["cli", "operator-ui"]);
    this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      const current = this.#rules();
      if (
        expectedRevision !== undefined &&
        contentDigest(current) !== expectedRevision
      )
        throw new OrchestratorStoreError("stale-policy");
      const before = new Map(current.map((rule) => [rule.id, rule]));
      const next = new Map(after.map((rule) => [rule.id, rule]));
      this.#run(
        "UPDATE delegation_rules SET rules_json = ? WHERE id = 1",
        canonicalJson(after),
      );
      for (const id of new Set([...before.keys(), ...next.keys()])) {
        const prior = before.get(id) ?? null;
        const rule = next.get(id) ?? null;
        if (canonicalJson(prior) !== canonicalJson(rule))
          this.#event(at, "project.rule-set", "project", "project", {
            ruleId: id,
            origin,
            before: prior,
            after: rule,
          });
      }
    });
  }

  setGoalPolicy(
    goalId: string,
    gate: RuleGate,
    value: GoalPolicy,
    origin: SettingsOrigin,
    expected?: GoalPolicy,
    bindsScopeGrowth?: boolean,
  ): void {
    oneOf(gate, RULE_GATES);
    oneOf(value, GOAL_POLICIES);
    oneOf(origin, ["cli", "operator-ui"]);
    const binding = scopeGrowthBinding(bindsScopeGrowth);
    this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      const { id } = required(this.#goal(identifier(goalId)));
      const before = this.#goalPolicyOverride(id, gate);
      const beforeBindsScopeGrowth = this.#scopeGrowthGoalBinding(id, gate);
      if (expected !== undefined && expected !== before)
        throw new OrchestratorStoreError("stale-policy");
      this.#run(
        "INSERT INTO goal_policy VALUES (?, ?, ?) ON CONFLICT (goal_id, gate) DO UPDATE SET value = excluded.value",
        id,
        gate,
        value,
      );
      if (binding === true)
        this.#run(
          "INSERT OR IGNORE INTO scope_growth_goal_bindings VALUES (?, ?)",
          id,
          gate,
        );
      else if (binding === false)
        this.#run(
          "DELETE FROM scope_growth_goal_bindings WHERE goal_id = ? AND gate = ?",
          id,
          gate,
        );
      this.#event(at, "goal.policy-set", "goal", id, {
        gate,
        origin,
        before,
        after: value,
        ...(binding !== undefined && {
          beforeBindsScopeGrowth,
          bindsScopeGrowth: binding,
        }),
      });
    });
  }

  setTaskIntegrationPolicy(
    taskId: string,
    value: TaskPolicy,
    origin: SettingsOrigin,
    expected?: TaskPolicy,
  ): void {
    oneOf(value, TASK_POLICIES);
    oneOf(origin, ["cli", "operator-ui"]);
    this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      const { id, goalId } = required(this.#task(identifier(taskId)));
      if (goalWorkflow(this.#db, goalId) === "v2")
        throw new OrchestratorStoreError("workflow-v2");
      const before = this.#taskPolicyOverride(id);
      if (expected !== undefined && expected !== before)
        throw new OrchestratorStoreError("stale-policy");
      this.#writeTaskIntegrationPolicy(id, before, value, origin, at);
    });
  }

  #writeTaskIntegrationPolicy(
    id: string,
    before: TaskPolicy,
    value: TaskPolicy,
    origin:
      SettingsOrigin | ConciergeActionOrigin | { kind: "host"; taskId: string },
    at: string,
  ) {
    this.#run(
      "INSERT INTO task_policy VALUES (?, ?) ON CONFLICT (task_id) DO UPDATE SET value = excluded.value",
      id,
      value,
    );
    this.#event(at, "task.policy-set", "task", id, {
      origin,
      before,
      after: value,
    });
  }

  changeVerification(digest: string | null, apply: () => boolean): boolean {
    if (digest !== null && !/^[a-f0-9]{64}$/.test(digest))
      throw new ContractError();
    const data = { changeId: randomUUID(), digest };
    this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      this.#event(
        at,
        "project.verification-change-authorized",
        "project",
        "project",
        data,
      );
    });
    // Commit authorization first, then serialize the comparison, file update
    // and completion event with other CLI processes using this database.
    return this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      if (!apply()) return false;
      this.#event(
        at,
        digest === null
          ? "project.verification-cleared"
          : "project.verification-set",
        "project",
        "project",
        data,
      );
      return true;
    });
  }

  #newProposal(
    kind: ProposalRow["kind"],
    content: GoalContent | TaskContent | IntegrationContent | HostCheckContent,
    source: Origin,
    status: ProposalStatus,
    at: string,
  ): ProposalRow {
    const row: ProposalRow = {
      id: randomUUID(),
      kind,
      contentJson: canonicalJson(content),
      digest: contentDigest(content),
      sourceJson: canonicalJson(source),
      status,
      createdAt: at,
      decidedAt: status === "registered" ? at : null,
    };
    this.#run(
      "INSERT INTO proposals VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      row.id,
      kind,
      row.contentJson,
      row.digest,
      row.sourceJson,
      status,
      at,
      row.decidedAt,
    );
    return row;
  }

  #goalPolicy(content: GoalContent, origin: Origin) {
    const gate = "goal-registration";
    const layers = { defaults: this.#defaults() };
    const request = content.policies ?? {};
    const loosening = requestedLoosening(layers, request);
    return {
      gate,
      loosening,
      ...this.#resolveGate(
        gate,
        loosening.includes(gate) ? layers : { ...layers, request },
        { invariant: this.#proposalInvariant(origin) },
      ),
    } as const;
  }

  #goalLayers(goal: GoalContent): PolicyLayers {
    return { defaults: this.#defaults(), goal: goal.policies ?? {} };
  }

  #proposalInvariant(origin: Origin): PolicyInvariant | undefined {
    if (origin.kind === "actor" && origin.actor === "Concierge")
      return "concierge-proposal";
  }

  #resolveGate(
    gate: PolicyGate,
    layers: PolicyLayers,
    context: {
      goalId?: string;
      taskId?: string;
      invariant?: PolicyInvariant | undefined;
      facts?: RuleFacts | undefined;
    } = {},
  ) {
    return resolveDelegation(gate, {
      fallback: resolvePolicy(
        gate,
        this.#explicitDefaults().includes(gate)
          ? { defaults: layers.defaults }
          : layers,
      ),
      invariant: context.invariant,
      task:
        gate === "integration" && context.taskId
          ? this.#taskPolicyOverride(context.taskId)
          : undefined,
      goal:
        gate !== "goal-registration" && context.goalId
          ? this.#goalPolicyOverride(context.goalId, gate)
          : undefined,
      rules: context.facts ? this.#rules() : [],
      facts: context.facts,
    });
  }

  scopeGrowthPolicy(
    task: ReturnType<typeof taskRecord>,
    path: string,
    diffSize?: DiffSize,
    options?: { v2: true },
  ) {
    return this.#read(() =>
      this.#scopeGrowthPolicy(task, path, diffSize, options),
    );
  }

  scopeGrowthRules(
    task: ReturnType<typeof taskRecord>,
    options?: { v2: true },
  ) {
    return this.#read(() => {
      const { rules, ...policy } = this.#scopeGrowthRules(task, options);
      return {
        ...policy,
        rules: rules.map(({ gate, action, conditions, bindsScopeGrowth }) => ({
          gate,
          action,
          conditions,
          bindsScopeGrowth,
        })),
      };
    });
  }

  #scopeGrowthRules(
    task: ReturnType<typeof taskRecord>,
    options?: { v2: true },
  ) {
    const project = this.#scopeGrowthProject();
    const scopeGrowthOff =
      !(options?.v2 && goalWorkflow(this.#db, task.goalId) === "v2") &&
      (project.scopeGrowth === "off" ||
        this.#scopeGrowthGoal(task.goalId) === "off");
    const taskRegistrationHuman =
      task.content.policies?.["task-registration"] === "human";
    const maxTokens = task.content.budgets.maxTokens;
    if (scopeGrowthOff || taskRegistrationHuman)
      return {
        scopeGrowthOff,
        taskRegistrationHuman,
        maxTokens,
        gates: [],
        rules: [],
      };

    const goal = goalRecord(required(this.#goal(task.goalId)));
    const layers = this.#goalLayers(goal.content);
    const explicit = this.#explicitDefaults();
    const taskOverride = this.#taskPolicyOverride(task.id);
    const gates = RULE_GATES.map((gate) => {
      const fallback = resolvePolicy(
        gate,
        explicit.includes(gate) ? { defaults: layers.defaults } : layers,
      );
      return {
        gate,
        fallback,
        task: gate === "integration" ? taskOverride : ("rule" as const),
        goal: this.#goalPolicyOverride(task.goalId, gate),
        goalBindsScopeGrowth: this.#scopeGrowthGoalBinding(task.goalId, gate),
        defaultBindsScopeGrowth:
          gate === "task-registration" &&
          fallback.source === "default" &&
          project.bindsScopeGrowth,
      };
    });
    return {
      scopeGrowthOff,
      taskRegistrationHuman,
      maxTokens,
      category: this.#plannerCategory(task),
      gates,
      rules: this.#rules().filter(({ enabled }) => enabled),
    };
  }

  #scopeGrowthPolicy(
    task: ReturnType<typeof taskRecord>,
    path: string,
    diffSize?: DiffSize,
    options?: { v2: true },
  ) {
    const {
      scopeGrowthOff: disabled,
      taskRegistrationHuman,
      maxTokens,
      category,
      gates,
      rules,
    } = this.#scopeGrowthRules(task, options);
    if (disabled || taskRegistrationHuman)
      return { disabled, humanRule: !disabled, unmarkedUniformGate: false };
    const facts: RuleFacts = {
      paths: [path],
      maxTokens,
      category,
      ...(diffSize && { diffSize }),
    };
    let humanRule = false;
    let unmarkedUniformGate = false;
    for (const { gate, ...settings } of gates) {
      const setting = resolveDelegation(gate, { ...settings, rules, facts });
      if (setting.policy !== "human") continue;
      const rule = rules.find(({ id }) => id === setting.ruleId);
      if (
        setting.source === "operator-task" ||
        rule?.conditions.pathsWithin ||
        rule?.conditions.pathsExclude
      ) {
        humanRule = true;
      } else if (
        rule ||
        setting.source === "operator-goal" ||
        gate === "task-registration"
      ) {
        const binds = rule
          ? rule.bindsScopeGrowth
          : setting.source === "operator-goal"
            ? settings.goalBindsScopeGrowth
            : settings.defaultBindsScopeGrowth;
        humanRule ||= !!binds;
        unmarkedUniformGate ||= !binds;
      }
    }
    return { disabled, humanRule, unmarkedUniformGate };
  }

  #taskPolicy(
    task: TaskContent,
    goal: GoalContent,
    origin: Origin,
    inScope: boolean,
  ) {
    const gate = "task-registration";
    const layers = this.#goalLayers(goal);
    const facts = {
      paths: task.paths,
      maxTokens: task.budgets.maxTokens,
      category:
        origin.kind === "actor" && origin.actor === "Planner"
          ? task.category
          : undefined,
    };
    const answer = this.#resolveGate(gate, layers, {
      goalId: task.goalId,
      facts,
      invariant: inScope ? this.#proposalInvariant(origin) : "scope-exception",
    });
    const loosening = requestedLoosening(layers, task.policies ?? {});
    for (const requested of GATES) {
      if (
        task.policies?.[requested] !== "agent" ||
        loosening.includes(requested)
      )
        continue;
      const prior =
        requested === gate
          ? answer
          : this.#resolveGate(requested, layers, { goalId: task.goalId });
      if (prior.policy === "human") loosening.push(requested);
    }
    return { gate, loosening, ...answer } as const;
  }

  get toolchainProfile(): BunProfileName {
    return this.#toolchainProfile;
  }

  assertToolchainProfile(profile: ProfileName): void {
    if (mismatchesToolchain(profile, this.toolchainProfile))
      throw new OrchestratorStoreError(
        "toolchain-profile",
        `Use ${this.toolchainProfile} for Bun work on this target. The proposed profile is ${profile}.`,
      );
  }

  #proposalToolchainMismatch(
    proposal:
      | { kind: "goal"; content: GoalContent }
      | { kind: "task"; content: TaskContent }
      | { kind: "integration" | "host-check" },
  ) {
    if (proposal.kind === "goal")
      return proposal.content.scope.profiles.find((profile) =>
        mismatchesToolchain(profile, this.toolchainProfile),
      );
    if (
      proposal.kind === "task" &&
      mismatchesToolchain(proposal.content.profile, this.toolchainProfile)
    )
      return proposal.content.profile;
  }

  proposeGoal(
    content: unknown,
    origin: Origin,
    snapshotCommit?: string | null,
  ): GoalReceipt {
    const parsed = validateGoalContent(content, this.toolchainProfile);
    assertAvailableProposalActor(parsed);
    for (const profile of parsed.scope.profiles)
      this.assertToolchainProfile(profile);
    const source = parseOrigin(origin);
    return this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      const goal = this.#resolveGoalDependencies(parsed);
      const policy = this.#goalPolicy(goal, source);
      const row = this.#newProposal("goal", goal, source, "pending", at);
      const titleIssues =
        source.kind === "actor" &&
        (source.actor === "Planner" || source.actor === "Concierge")
          ? effectTitleIssues(goal.title, this.outputLanguage())
          : [];
      const commit =
        snapshotCommit === undefined
          ? source.kind === "actor" && source.sessionId
            ? this.#sessionSnapshotCommit(source.sessionId)
            : null
          : snapshotCommit === null
            ? null
            : gitCommit(snapshotCommit);
      this.#event(
        at,
        "goal.proposed",
        "proposal",
        row.id,
        {
          digest: row.digest,
          ...policy,
          ...(titleIssues.length > 0 && { titleIssues }),
          ...(commit && { snapshotCommit: commit }),
        },
        source.kind === "actor" ? source : {},
      );
      return freeze({
        id: row.id,
        digest: row.digest,
        ...policy,
      });
    });
  }

  #goalId(key: string): string {
    if (!/^g[0-9]+$/i.test(key)) return key;
    return (
      this.#db
        .query<{ id: string }>(
          "SELECT id FROM goals WHERE ref = ? COLLATE NOCASE",
        )
        .get(key)?.id ?? key
    );
  }

  #resolveGoalDependencies(goal: GoalContent): GoalContent {
    if (!goal.dependsOn) return goal;
    const dependsOn = goal.dependsOn.map((key) => {
      const dependency = this.#goal(key);
      if (!dependency || dependency.status === "cancelled")
        throw new OrchestratorStoreError("goal-dependency-invalid");
      return dependency.id;
    });
    const graph = this.#goalDependencyGraph(false);
    // Registered Goals cannot point at a proposal that has yet to be approved.
    const candidate = randomUUID();
    graph.set(candidate, dependsOn);
    if (
      new Set(dependsOn).size !== dependsOn.length ||
      goalDependencyCycle(graph, candidate)
    )
      throw new OrchestratorStoreError("goal-dependency-invalid");
    return { ...goal, dependsOn };
  }

  #goalDependencyGraph(unreleasedOnly: boolean): Map<string, string[]> {
    const graph = new Map<string, string[]>();
    for (const { goalId, dependencyId } of this.#db
      .query<{ goalId: string; dependencyId: string }>(
        `SELECT g.id AS goalId, dependency.id AS dependencyId
           FROM goals AS g ${goalDependencyJoins}
           WHERE NOT ? OR release.goal_id IS NULL`,
      )
      .all(Number(unreleasedOnly))) {
      const edges = graph.get(goalId) ?? [];
      edges.push(dependencyId);
      graph.set(goalId, edges);
    }
    return graph;
  }

  #goalWaiting(id: string): boolean {
    return (
      this.#db.query(`SELECT 1 WHERE ${waitingGoal("?")}`).get(id) !== null
    );
  }

  assertGoalPlanningReady(goalKey: string): void {
    this.#read(() => {
      const goalId = this.#goalId(identifier(goalKey));
      this.#assertGoalNotDiscarding(goalId);
      if (this.#goalWaiting(goalId))
        throw new OrchestratorStoreError("goal-waiting");
    });
  }

  goalDependenciesByGoal(goalIds?: readonly string[]) {
    return this.#read(() => {
      const result = new Map<string, GoalDependency[]>();
      const ids = goalIds?.map((id) => this.#goalId(identifier(id)));
      for (const { goalId, released, ...dependency } of this.#db
        .query<
          Omit<GoalDependency, "released"> & { goalId: string; released: 0 | 1 }
        >(
          `SELECT g.id AS goalId, dependency.id, dependency.ref, dependency.status,
             json_extract(dependency.content_json, '$.title') AS title,
             release.goal_id IS NOT NULL AS released
           FROM goals AS g ${goalDependencyJoins}
           WHERE ?1 IS NULL OR g.id IN (SELECT value FROM json_each(?1))
           ORDER BY g.rowid, declared.key`,
        )
        .all(ids === undefined ? null : JSON.stringify(ids))) {
        const entries = result.get(goalId) ?? [];
        entries.push({ ...dependency, released: released === 1 });
        result.set(goalId, entries);
      }
      return result;
    });
  }

  goalDependencies(goalKey: string): readonly GoalDependency[] {
    return this.#read(() => {
      const id = this.#goalId(identifier(goalKey));
      return this.goalDependenciesByGoal([id]).get(id) ?? [];
    });
  }

  goalProposalDependencies(
    content: GoalContent,
  ): readonly Omit<GoalDependency, "released">[] {
    if (!content.dependsOn) return [];
    return this.#read(() =>
      this.#db
        .query<Omit<GoalDependency, "released">>(
          `SELECT g.id, g.ref, json_extract(g.content_json, '$.title') AS title, g.status
           FROM json_each(?) AS declared JOIN goals AS g ON g.id = declared.value
           ORDER BY declared.key`,
        )
        .all(JSON.stringify(content.dependsOn)),
    );
  }

  releaseGoalDependency(goalKey: string, dependencyKey: string): void {
    const key = identifier(goalKey);
    const dependency = identifier(dependencyKey);
    this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      const goal = this.#goal(key);
      if (goal) this.assertCurrentGoal(goal.id);
      const dependencyId = this.#goalId(dependency);
      const entry =
        goal?.status === "active" &&
        this.goalDependencies(goal.id).find(({ id }) => id === dependencyId);
      if (!goal || !entry || entry.released || entry.status === "done")
        throw new OrchestratorStoreError("invalid-transition");
      this.#run(
        "INSERT INTO goal_dependency_releases VALUES (?, ?, ?)",
        goal.id,
        entry.id,
        at,
      );
      this.#event(at, "goal.dependency-released", "goal", goal.id, {
        dependencyGoalId: entry.id,
        dependencyRef: entry.ref,
        dependencyStatus: entry.status,
        origin: "operator-ui",
      });
    });
  }

  #taskId(key: string): string {
    if (!/^g[0-9]+-[0-9]+$/i.test(key)) return key;
    return (
      this.#db
        .query<{ id: string }>(
          "SELECT id FROM tasks WHERE ref = ? COLLATE NOCASE",
        )
        .get(key)?.id ?? key
    );
  }

  #goal(id: string) {
    return this.#db
      .query<GoalRow>(`SELECT ${goalColumns} FROM goals WHERE id = ?`)
      .get(this.#goalId(id));
  }

  #task(id: string) {
    return this.#db
      .query<TaskRow>(`SELECT ${taskColumns} FROM tasks WHERE id = ?`)
      .get(this.#taskId(id));
  }

  #activeGoal(id: string): GoalContent {
    const row = required(this.#goal(id));
    if (row.status !== "active")
      throw new OrchestratorStoreError("goal-inactive");
    return goalRecord(row).content;
  }

  #taskCount(goalId: string): number {
    return required(
      this.#db
        .query<{ count: number }>(
          `SELECT count(*) AS count FROM tasks t WHERE goal_id = ?
           AND NOT EXISTS (SELECT 1 FROM task_supersessions s WHERE s.task_id = t.id)`,
        )
        .get(goalId),
    ).count;
  }

  #taskDependency(goalId: string, id: string) {
    // A Planner batch pins a proposal ID when an earlier Task needs approval.
    return this.#db
      .query<{ ref: string; status: TaskRow["status"] }>(
        `WITH RECURSIVE chain(id, ref, status, depth) AS (
           SELECT id, ref, status, 0 FROM tasks WHERE goal_id = ?1 AND (id = ?2 OR proposal_id = ?2)
           UNION ALL
           SELECT t.id, t.ref, t.status, c.depth + 1 FROM chain c
           JOIN task_supersessions s ON s.task_id = c.id
           JOIN tasks t ON t.id = s.replacement_task_id AND t.goal_id = ?1
           WHERE c.depth < ${maxSupersessionDepth}
         )
         SELECT ref, status FROM chain c
         WHERE NOT EXISTS (SELECT 1 FROM task_supersessions s WHERE s.task_id = c.id)`,
      )
      .get(goalId, id);
  }

  #hasDependencies(task: TaskContent): boolean {
    return task.dependsOn.every((id) => {
      const dependency = this.#taskDependency(task.goalId, id);
      return dependency !== null && dependency.status !== "cancelled";
    });
  }

  taskDependency(goalId: string, id: string) {
    return this.#read(() =>
      this.#taskDependency(this.#goalId(identifier(goalId)), identifier(id)),
    );
  }

  #taskApprovalError(task: TaskContent, goal: ReturnType<typeof goalRecord>) {
    if (v2GoalDiscardOrigin(this.#db, goal.id)) return "goal-discarding";
    if (this.#goalWaiting(goal.id)) return "goal-waiting";
    const publishing = this.goalPublishRecord(goal.id);
    if (
      publishing?.closeDiscard ||
      this.#goalPrBlocksChanges(goal.id, publishing)
    )
      return "goal-pr-open";
    if (goal.status !== "active") return "goal-inactive";
    if (
      task.supersedes !== undefined ||
      (goalWorkflow(this.#db, goal.id) === "v2" &&
        (task.actor !== "Executor" || task.dependsOn.length > 0)) ||
      taskLimitReasons(goal.content, task, this.#taskCount(task.goalId))
        .length !== 0 ||
      !this.#hasDependencies(task)
    )
      return "task-constraints";
  }

  #registerTask(row: ProposalRow, task: TaskContent, at: string): string {
    assertAvailableProposalActor(task);
    this.#assertGoalNotClosing(task.goalId);
    const id = randomUUID();
    const goalRef = required(this.#goal(task.goalId)).ref;
    const sequence = this.#db
      .query<{ next: number }>(
        "SELECT coalesce(max(CAST(substr(ref, ?1) AS INTEGER)), 0) + 1 AS next FROM tasks WHERE goal_id = ?2",
      )
      .get(goalRef.length + 2, task.goalId)!.next;
    this.#run(
      "INSERT INTO tasks (id, goal_id, proposal_id, content_json, digest, status, attempts, created_at, ref) VALUES (?, ?, ?, ?, ?, 'registered', 0, ?, ?)",
      id,
      task.goalId,
      row.id,
      row.contentJson,
      row.digest,
      at,
      `${goalRef}-${sequence}`,
    );
    if (goalWorkflow(this.#db, task.goalId) === "v2") {
      const audit = this.#workflowAudit(at);
      initV2Task(this.#db, audit, id, task.goalId);
      recordFootprint(this.#db, audit, {
        goalId: task.goalId,
        taskId: id,
        kind: "predicted",
        paths: task.paths,
      });
    }
    return id;
  }

  proposeTask(
    content: unknown,
    origin: Origin,
    expectedPlanningCommit?: string,
  ): PendingReceipt | RegisteredReceipt {
    const input = this.#validateTaskProposal(content);
    const source = parseOrigin(origin);
    return this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      return this.#proposeTask(at, input, source, { expectedPlanningCommit });
    });
  }

  #validateTaskProposal(content: unknown): TaskContent {
    const input = validateTaskContent(content);
    this.assertCurrentGoal(input.goalId);
    if (
      input.actor === "Researcher" &&
      this.goalWorkflow(input.goalId) === "v2"
    )
      throw new OrchestratorStoreError("task-constraints");
    assertAvailableProposalActor(input);
    if (input.supersedes !== undefined || taskContentTooLarge(input))
      throw new OrchestratorStoreError("task-constraints");
    // Every Task draft passes the built-in check, whatever scanner is
    // configured, so registration never stores text that looks like a
    // credential. The code names the refusal without the value.
    assertNoBuiltInCredential(input);
    return input;
  }

  #proposeTask(
    at: string,
    input: TaskContent,
    source: Origin,
    options: {
      expectedPlanningCommit?: string | undefined;
      initialV2Task?: boolean;
      diagnosisReplacement?: boolean;
      plannerInvocationId?: string;
    },
  ): PendingReceipt | RegisteredReceipt {
    const {
      id: goalId,
      baseCommit,
      planningCommit,
    } = required(this.#goal(input.goalId));
    const v2 = goalWorkflow(this.#db, goalId) === "v2";
    if (v2 && (input.actor !== "Executor" || input.dependsOn.length > 0))
      throw new OrchestratorStoreError("task-constraints");
    if (!options.initialV2Task && this.#goalWaiting(goalId))
      throw new OrchestratorStoreError("goal-waiting");
    this.assertToolchainProfile(input.profile);
    if (
      options.expectedPlanningCommit !== undefined &&
      (baseCommit ?? planningCommit) !== options.expectedPlanningCommit
    )
      throw new OrchestratorStoreError("context-mismatch");
    this.#assertGoalPrAllowsChanges(goalId);
    this.#assertGoalNotClosing(goalId);
    const dependsOn = input.dependsOn.map((id) => this.#task(id)?.id ?? id);
    if (new Set(dependsOn).size !== dependsOn.length)
      throw new OrchestratorStoreError("task-constraints");
    const task = { ...input, goalId, dependsOn };
    const titleIssues =
      options.plannerInvocationId ||
      (source.kind === "actor" && source.actor === "Planner")
        ? effectTitleIssues(task.title, this.outputLanguage())
        : [];
    // Preserve the title and record only the advisory reasons with the receipt.
    const titleAudit = titleIssues.length
      ? {
          titleIssues,
          ...(options.plannerInvocationId && {
            plannerInvocationId: options.plannerInvocationId,
          }),
        }
      : {};
    const goal = this.#activeGoal(goalId);
    const scope = fitsScope(
      goal,
      task,
      this.#taskCount(task.goalId) - Number(!!options.diagnosisReplacement),
      { pathsAreAdvisory: v2 },
    );
    const outsideGoalPaths = v2
      ? task.paths.filter((path) => !allowsPath(goal.scope.paths, path))
      : [];
    const { gate, loosening, ...policy } = this.#taskPolicy(
      task,
      goal,
      source,
      scope.ok,
    );
    const reasons = scope.ok ? [] : scope.reasons;
    if (this.#proposalInvariant(source) === "concierge-proposal")
      reasons.push("concierge-proposal");
    if (!this.#hasDependencies(task)) reasons.push("dependsOn");
    if (loosening.length !== 0) reasons.push("policy-loosening");
    if (
      reasons.length === 0 &&
      (policy.source === "operator-goal" ||
        this.#explicitDefaults().includes(gate) ||
        this.#rules().some((rule) => rule.enabled && rule.gate === gate))
    )
      reasons.push("operator-delegation");
    if (reasons.length === 0) {
      const row = this.#newProposal("task", task, source, "registered", at);
      const taskId = this.#registerTask(row, task, at);
      this.#event(
        at,
        "task.auto-registered",
        "task",
        taskId,
        {
          proposalId: row.id,
          goalId: task.goalId,
          digest: row.digest,
          size: taskSizeRecord(task),
          ...titleAudit,
          ...(outsideGoalPaths.length > 0 && { outsideGoalPaths }),
        },
        source.kind === "actor" ? source : {},
      );
      return freeze({
        id: row.id,
        digest: row.digest,
        status: "registered",
        taskId,
        ref: required(this.#task(taskId)).ref,
        autoRegistered: true,
        reason: outsideGoalPaths.length ? "goal-paths-advisory" : "in-scope",
      });
    }
    const row = this.#newProposal("task", task, source, "pending", at);
    this.#event(
      at,
      "task.proposed",
      "proposal",
      row.id,
      {
        digest: row.digest,
        gate,
        ...policy,
        loosening,
        reasons,
        ...titleAudit,
        ...(outsideGoalPaths.length > 0 && { outsideGoalPaths }),
      },
      source.kind === "actor" ? source : {},
    );
    return freeze({
      id: row.id,
      digest: row.digest,
      status: "pending",
      gate,
      ...policy,
      loosening,
      reasons,
    });
  }

  /** Synchronous decisions for Tasks and fixtures that opt out of reading Git. */
  decide(
    proposalId: string,
    answer: ProposalAnswer,
    expectedRule?: ExpectedDecisionRule,
  ): DecisionReceipt {
    return this.#decide(proposalId, answer, expectedRule, undefined);
  }

  async decideAsync(
    proposalId: string,
    answer: ProposalAnswer,
    expectedRule?: ExpectedDecisionRule,
    scan?: CredentialScanner,
  ): Promise<DecisionReceipt> {
    this.assertCurrentProposal(proposalId);
    let localMain: string | undefined;
    if (answer.decision === "approve") {
      const proposal = this.#read(() => {
        const row = this.#proposal(identifier(proposalId));
        if (
          row?.kind === "goal" &&
          row.status === "pending" &&
          row.digest === answer.digest
        )
          return proposalRecord(row);
      });
      if (proposal?.kind === "goal") {
        if (this.#workflow === "v2") {
          await screenGoalNoteWrite(scan, goalSeedText(proposal.content));
        } else if (this.#readLocalMain && !proposal.content.dependsOn) {
          try {
            localMain = gitCommit(await this.#readLocalMain());
          } catch {
            // The decision requires this read only when the proposal has no snapshot.
          }
        }
      }
    }
    return this.#decide(proposalId, answer, expectedRule, localMain);
  }

  #goalProposalSnapshotCommit(id: string): string | null {
    return (
      this.#db
        .query<{ commit: string | null }>(
          `SELECT json_extract(data, '$.snapshotCommit') AS "commit" FROM events
           WHERE subject_kind = 'proposal' AND subject_id = ? AND kind = 'goal.proposed'
           ORDER BY rowid DESC LIMIT 1`,
        )
        .get(id)?.commit ?? null
    );
  }

  #decide(
    proposalId: string,
    answer: ProposalAnswer,
    expectedRule: ExpectedDecisionRule | undefined,
    localMain: string | undefined,
  ): DecisionReceipt {
    const id = identifier(proposalId);
    const input = fields(answer, [
      "digest",
      "operatorInstructionDigest",
      "approvalDigest",
      "acknowledgeExposure",
      "decision",
      "answerer",
      "reasons",
      "takeover",
      "integrateOnPass",
      "acknowledgeProtected",
    ]);
    if (typeof input.digest !== "string") throw new ContractError();
    const decision = oneOf(input.decision, ["approve", "reject"]);
    if (
      Object.hasOwn(input, "acknowledgeExposure") &&
      (input.acknowledgeExposure !== true || decision !== "approve")
    )
      throw new ContractError();
    const answerer = parseAnswerer(input.answerer);
    // Only the host records a Concierge delegate, for its own Task actions.
    if (answerer.kind === "human" && answerer.delegate?.agent === "concierge")
      throw new ContractError();
    const instructionDigest = input.operatorInstructionDigest;
    if (
      Object.hasOwn(input, "operatorInstructionDigest") &&
      (answerer.kind !== "agent" ||
        typeof instructionDigest !== "string" ||
        !digestPattern.test(instructionDigest))
    )
      throw new ContractError();
    const takeover = input.takeover;
    if (
      Object.hasOwn(input, "takeover") &&
      (takeover !== true ||
        answerer.kind !== "human" ||
        answerer.channel !== "operator-ui")
    )
      throw new ContractError();
    const reasons = input.reasons;
    if (
      reasons !== undefined &&
      (answerer.kind !== "agent" ||
        !Array.isArray(reasons) ||
        reasons.length > 16 ||
        reasons.some(
          (reason) => typeof reason !== "string" || reason.length > 500,
        ))
    )
      throw new ContractError();
    let acknowledgeProtected: readonly string[] | undefined;
    if (Object.hasOwn(input, "integrateOnPass")) {
      const combined = fields(input.integrateOnPass, ["acknowledgeProtected"]);
      const paths = combined.acknowledgeProtected;
      if (
        decision !== "approve" ||
        !Array.isArray(paths) ||
        paths.length > 10_000 ||
        paths.some((path) => typeof path !== "string")
      )
        throw new ContractError();
      acknowledgeProtected = paths;
    }
    const integrationAcknowledgement = input.acknowledgeProtected;
    if (
      integrationAcknowledgement !== undefined &&
      (decision !== "approve" ||
        typeof integrationAcknowledgement !== "string" ||
        !digestPattern.test(integrationAcknowledgement))
    )
      throw new ContractError();
    const reasonsJson = reasons === undefined ? null : canonicalJson(reasons);
    const targets = this.#proposalReviewTargets(
      id,
      acknowledgeProtected !== undefined,
    );
    return this.#writeWithReview(targets, (at) => {
      if (answerer.kind === "human") this.#assertNoRunningV2HostCheck();
      const hostCheck = this.#hostCheckJob();
      if (
        (answerer.kind === "agent" || answerer.delegate !== undefined) &&
        hostCheck &&
        hostCheck.status !== "running"
      )
        throw new OrchestratorStoreError("session-busy");
      const row = required(this.#proposal(id));
      if (row.digest !== input.digest)
        throw new OrchestratorStoreError("stale-digest");
      if (row.status !== "pending")
        throw new OrchestratorStoreError("invalid-transition");
      const proposal = proposalRecord(row);
      if (!this.isCurrentProposal(proposal))
        throw new OrchestratorStoreError(workflowV1Removed);
      if (contentDigest(proposal.content) !== row.digest)
        throw new OrchestratorStoreError("stale-digest");
      if (proposal.kind === "task" && proposal.content.supersedes !== undefined)
        throw new OrchestratorStoreError("task-constraints");
      const goal =
        proposal.kind === "task"
          ? goalRecord(required(this.#goal(proposal.content.goalId)))
          : undefined;
      const { gate, policy, source, loosening, ...details } =
        this.#proposalGate(proposal, "authorization");
      if (
        expectedRule &&
        (details.ruleId !== expectedRule.ruleId ||
          details.ruleName !== expectedRule.ruleName)
      )
        throw new OrchestratorStoreError("stale-policy");
      if (gate === null || policy === null || source === null)
        throw new OrchestratorStoreError("invalid-transition");
      if (proposal.kind === "host-check") {
        if (
          answerer.kind !== "human" ||
          answerer.channel !== "operator-ui" ||
          answerer.delegate !== undefined ||
          proposal.source.kind !== "host" ||
          takeover !== undefined
        )
          throw new OrchestratorStoreError("approval-forbidden");
        const task = required(this.#task(proposal.content.taskId));
        this.#activeGoal(task.goalId);
        if (
          task.status !== "awaiting-host-check" ||
          this.#latestOpenHostCheckId(task.id) !== id ||
          task.goalId !== proposal.content.goalId
        )
          throw new OrchestratorStoreError("invalid-transition");
        const base =
          this.goalIntegrationHead(task.goalId) ??
          this.#goal(task.goalId)?.baseCommit;
        if (base && proposal.content.base !== base)
          throw new OrchestratorStoreError("stale-digest");
        if (
          decision === "approve" &&
          input.approvalDigest !== proposal.content.hostCheck.digest
        )
          throw new OrchestratorStoreError("stale-digest");
        if (decision === "approve" && input.acknowledgeExposure !== true)
          throw new OrchestratorStoreError("approval-forbidden");
        if (acknowledgeProtected !== undefined) {
          if (this.#reviewPathsForHead(proposal.content).length)
            throw new OrchestratorStoreError("human-review-required");
          this.#assertGoalPrAllowsChanges(task.goalId);
          this.#checkHostCheckIntegrationAnswer(
            proposal.content,
            acknowledgeProtected,
          );
        }
      } else if (
        acknowledgeProtected !== undefined ||
        input.approvalDigest !== undefined ||
        input.acknowledgeExposure !== undefined
      ) {
        throw new OrchestratorStoreError("approval-forbidden");
      }
      const integration =
        proposal.kind === "integration" ? proposal.content : null;
      if (integration) {
        if (decision === "approve")
          this.#assertGoalPrAllowsChanges(integration.goalId);
        this.#checkIntegrationTask(integration, id);
        if (
          answerer.kind === "human" &&
          answerer.delegate !== undefined &&
          this.#hasOutsideGoalProtectedPaths(
            integration,
            this.#activeGoal(integration.goalId),
            id,
          )
        )
          throw new OrchestratorStoreError("approval-forbidden");
      }
      const reviewPaths = details.humanReviewPaths;
      if (reviewPaths?.length) {
        if (
          answerer.kind !== "human" ||
          answerer.channel !== "operator-ui" ||
          answerer.delegate !== undefined ||
          takeover !== undefined
        )
          throw new OrchestratorStoreError("approval-forbidden");
        if (
          decision === "approve" &&
          integrationAcknowledgement !==
            humanReviewDigest([
              ...new Set([...reviewPaths, ...(integration?.symlinks ?? [])]),
            ])
        )
          throw new OrchestratorStoreError("approval-forbidden");
      } else if (integrationAcknowledgement !== undefined) {
        throw new OrchestratorStoreError("approval-forbidden");
      }
      const task = proposal.kind === "task" ? proposal.content : undefined;
      const origin = proposal.source;
      const requirements = {
        policy,
        ...proposalAnswerRequirements(proposal, policy, loosening, source),
      };
      const setting: EffectivePolicy =
        source !== "invariant" && loosening.length > 0 && decision === "approve"
          ? {
              policy: "human",
              source: "invariant",
              invariant: "policy-loosening",
            }
          : requirements.humanAnswerRequired && policy === "agent"
            ? { policy: "human", source: "request" }
            : { policy, source, ...details };
      if (
        answerer.kind === "human" &&
        answerer.channel === "operator-ui" &&
        !permitsPanelAnswer(origin, requirements, decision, takeover === true)
      )
        throw new OrchestratorStoreError("approval-forbidden");
      if (answerer.kind === "agent") {
        const execution = this.#execution(answerer.executionId);
        const binding = this.#db
          .query<{ proposalId: string }>(
            "SELECT proposal_id AS proposalId FROM proposal_approval_runs WHERE execution_id = ?",
          )
          .get(answerer.executionId);
        // Legacy registration callers can still supply an unbound host Reviewer.
        // Scheduled runs and newly delegated gates always use a pinned proposal.
        const requiresBinding =
          integration !== null ||
          source === "rule" ||
          source === "operator-goal";
        if (
          !permitsAgentAnswer(origin, requirements, decision) ||
          (origin.kind === "actor" &&
            origin.executionId === answerer.executionId) ||
          execution?.actor !== "Reviewer" ||
          execution.mode !== "approval" ||
          execution.status !== "running" ||
          parseOrigin(JSON.parse(execution.requestedByJson)).kind !== "host" ||
          (task && execution.goalId !== task.goalId) ||
          (integration && execution.taskId !== integration.taskId) ||
          ((requiresBinding || binding !== null) && binding?.proposalId !== id)
        )
          throw new OrchestratorStoreError("approval-forbidden");
        const note = integration
          ? this.#integrationProposalRetryNote(id, integration.taskId)?.note
          : undefined;
        const expected =
          note === undefined
            ? undefined
            : operatorInstructionDigest(operatorInstructionFile(note));
        if (instructionDigest !== expected)
          throw new OrchestratorStoreError("context-mismatch");
      }

      if (decision === "approve") {
        if (proposal.kind === "goal" || proposal.kind === "task")
          assertAvailableProposalActor(proposal.content);
        if (proposal.kind === "goal") {
          assertGoalTextSize(proposal.content);
          for (const id of proposal.content.dependsOn ?? []) {
            const dependency = this.#goal(id);
            if (!dependency || dependency.status === "cancelled")
              throw new OrchestratorStoreError("goal-dependency-invalid");
          }
        }
        const mismatch = this.#proposalToolchainMismatch(proposal);
        if (mismatch) this.assertToolchainProfile(mismatch);
        if (task) {
          if (
            details.invariant === "scope-exception" &&
            answerer.kind === "human" &&
            answerer.delegate !== undefined
          )
            throw new OrchestratorStoreError("approval-forbidden");
          const error = this.#taskApprovalError(task, goal!);
          if (error) throw new OrchestratorStoreError(error);
        }
      }
      const dependsOn =
        proposal.kind === "goal" ? proposal.content.dependsOn : undefined;
      const conciergeCommit =
        decision === "approve" && proposal.kind === "goal"
          ? this.#goalProposalSnapshotCommit(id)
          : null;
      if (
        decision === "approve" &&
        proposal.kind === "goal" &&
        this.#workflow === "v1" &&
        !dependsOn &&
        this.#readLocalMain !== null &&
        conciergeCommit === null &&
        localMain === undefined
      )
        throw new OrchestratorStoreError("local-main-unavailable");
      const status = decision === "approve" ? "approved" : "rejected";
      const approvalId = randomUUID();
      this.#run(
        "UPDATE proposals SET status = ?, decided_at = ? WHERE id = ?",
        status,
        at,
        id,
      );
      this.#run(
        "INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        approvalId,
        id,
        gate,
        row.digest,
        setting.policy,
        setting.source,
        answerer.kind,
        canonicalJson(answerer),
        decision,
        at,
        canonicalJson(setting),
        reasonsJson,
        proposal.kind === "host-check"
          ? proposal.content.hostCheck.digest
          : null,
        proposal.kind === "host-check"
          ? Number(acknowledgeProtected !== undefined)
          : null,
      );
      const { humanReviewPaths: _paths, ...decisionPolicy } = setting;
      const correlation = {
        ...(origin.kind === "actor" && origin.sessionId !== undefined
          ? { sessionId: origin.sessionId }
          : {}),
        ...(answerer.kind === "agent"
          ? { executionId: answerer.executionId }
          : origin.kind === "actor" && origin.executionId !== undefined
            ? { executionId: origin.executionId }
            : {}),
      };
      this.#event(
        at,
        "proposal.decided",
        "proposal",
        id,
        {
          approvalId,
          digest: row.digest,
          ...(typeof instructionDigest === "string" && {
            operatorInstructionDigest: instructionDigest,
          }),
          gate,
          ...decisionPolicy,
          ...(reviewPaths?.length && {
            reason: humanReviewReason,
            ...this.#humanReviewEvidence(at, "proposal", id, reviewPaths),
          }),
          decision,
          answererKind: answerer.kind,
          ...(takeover === true && { takeover }),
          ...(answerer.kind === "human" &&
            answerer.channel && {
              origin: { kind: "operator", channel: answerer.channel },
            }),
          ...(answerer.kind === "human" &&
            answerer.delegate && {
              delegated: true,
              agent: answerer.delegate.agent,
              session: answerer.delegate.session,
            }),
        },
        correlation,
      );
      if (takeover === true) {
        const queued = this.#db
          .query<{ id: string }>(
            `UPDATE executions SET status = 'cancelled', finished_at = ?,
               result_json = '{"code":"approval-superseded"}'
             WHERE status = 'queued' AND id IN (
               SELECT execution_id FROM proposal_approval_runs WHERE proposal_id = ?
             ) RETURNING id`,
          )
          .all(at, id);
        for (const { id: executionId } of queued)
          this.#event(
            at,
            "execution.finished",
            "execution",
            executionId,
            {
              status: "cancelled",
            },
            { executionId },
          );
      }
      if (proposal.kind === "host-check") {
        const { taskId, hostCheck } = proposal.content;
        this.#event(at, "host-check.answered", "task", taskId, {
          proposalId: id,
          approvalId,
          digest: hostCheck.digest,
          decision,
          ...(input.acknowledgeExposure === true && {
            acknowledgeExposure: true,
          }),
          ...(acknowledgeProtected !== undefined && {
            integrationDecision: "approve-on-pass",
          }),
        });
        this.#setTaskStatus(
          taskId,
          decision === "approve" ? "awaiting-host-check" : "failed",
          decision === "approve"
            ? "host-check-approved-pending-run"
            : "host-check-rejected",
          at,
        );
        return freeze({ status });
      }
      if (integration) {
        if (decision === "reject")
          this.#setTaskStatus(
            integration.taskId,
            "failed",
            "integration-rejected",
            at,
          );
        return freeze({ status });
      }
      if (decision === "reject") return freeze({ status });
      if (task) {
        const taskId = this.#registerTask(row, task, at);
        this.#event(
          at,
          "task.registered",
          "task",
          taskId,
          { proposalId: id, goalId: task.goalId, size: taskSizeRecord(task) },
          correlation,
        );
        return freeze({
          status,
          taskId,
          ref: required(this.#task(taskId)).ref,
        });
      }
      const planningCommit = dependsOn
        ? null
        : (conciergeCommit ??
          localMain ??
          (origin.kind === "actor" && origin.sessionId
            ? this.#sessionSnapshotCommit(origin.sessionId)
            : null));
      const goalId = randomUUID();
      this.#run(
        `INSERT INTO goals (id, proposal_id, content_json, digest, status, created_at, planning_commit, ref)
         VALUES (?, ?, ?, ?, 'active', ?, ?, (
           SELECT 'G' || (coalesce(max(CAST(substr(ref, 2) AS INTEGER)), 0) + 1) FROM goals
         ))`,
        goalId,
        id,
        row.contentJson,
        row.digest,
        at,
        planningCommit,
      );
      this.#event(
        at,
        "goal.registered",
        "goal",
        goalId,
        {
          proposalId: id,
          autoMerge:
            this.#workflow === "v2" ? "off" : this.#publishConfig.autoMerge,
          planningCommit,
          ...(dependsOn && { dependsOn, planningDeferred: true }),
          ...(conciergeCommit && { conciergeCommit }),
          ...(localMain && { baseAtApproval: localMain }),
        },
        correlation,
      );
      if (this.#workflow === "v2") {
        const goal = goalRecord(required(this.#goal(goalId)));
        const audit = this.#workflowAudit(at);
        recordGoalWorkflow(this.#db, audit, goalId, "v2");
        recordFootprint(this.#db, audit, {
          goalId,
          kind: "predicted",
          paths: goal.content.scope.paths,
        });
        const note = seedGoalNote(this.#db, audit, goal);
        const task = note && this.#nextTaskSource?.next(goal);
        if (!task)
          return freeze({
            status,
            goalId,
            ref: goal.ref,
          });
        if (task.profile === undefined) {
          this.#event(at, "goal.v2-held", "goal", goalId, {
            reason: "task-constraints",
          });
        } else if (taskContentTooLarge(task) || task.acceptance.length > 32) {
          this.#event(at, "goal.v2-held", "goal", goalId, {
            reason: "task-too-large",
          });
        } else {
          if (task.goalId !== goalId)
            throw new OrchestratorStoreError("context-mismatch");
          this.#proposeTask(
            at,
            this.#validateTaskProposal(task),
            { kind: "host" },
            { initialV2Task: true },
          );
        }
      } else {
        const executionId = randomUUID();
        this.#run(
          "INSERT INTO goal_decompositions (goal_id, reserved_id) VALUES (?, ?)",
          goalId,
          executionId,
        );
        this.#event(at, "goal.decomposition-requested", "goal", goalId, {
          origin: "host",
          executionId,
        });
      }
      return freeze({
        status,
        goalId,
        ref: required(this.#goal(goalId)).ref,
      });
    });
  }

  #ready(
    task: ReturnType<typeof taskRecord>,
    waitingGoals?: ReadonlySet<string>,
    waitingForBase?: ReadonlySet<string>,
  ): boolean {
    const goal = this.#goal(task.goalId);
    return (
      task.status === "registered" &&
      task.content.actor === "Executor" &&
      goal?.status === "active" &&
      goalWorkflow(this.#db, task.goalId) !== "v2" &&
      (goal.planningCommit !== null ||
        goal.baseCommit !== null ||
        !waitingForBase?.has(task.goalId)) &&
      !(waitingGoals?.has(task.goalId) ?? this.#goalWaiting(task.goalId)) &&
      !this.goalPublishRecord(task.goalId)?.closeDiscard &&
      !this.#goalIntegrationInProgress(task.goalId) &&
      task.content.dependsOn.every(
        (id) => this.#taskDependency(task.goalId, id)?.status === "succeeded",
      )
    );
  }

  readyTasks(
    limit: number,
    excluding: readonly string[],
    waitingForBase?: ReadonlySet<string>,
  ) {
    return this.#read(() => {
      const ready: ReturnType<typeof taskRecord>[] = [];
      if (!limit || this.#hostCheckJob()) return ready;
      const waitingGoals = new Set(
        this.#db
          .query<{ id: string }>(
            `SELECT DISTINCT g.id FROM goals AS g ${goalDependencyJoins}
             WHERE g.status = 'active' AND ${unsatisfiedGoalDependency}`,
          )
          .all()
          .map(({ id }) => id),
      );
      for (const row of this.#db
        .query<TaskRow>(
          `SELECT ${taskColumns} FROM tasks WHERE status = 'registered' ORDER BY rowid`,
        )
        .all()) {
        if (excluding.includes(row.id)) continue;
        const task = taskRecord(row);
        if (this.#ready(task, waitingGoals, waitingForBase)) ready.push(task);
        if (ready.length === limit) break;
      }
      return ready;
    });
  }

  #setTaskStatus(
    id: string,
    status: TaskRow["status"],
    code: string | null,
    at: string,
    proposalId?: string,
    rejectedPaths?: readonly PathViolation[],
    missingEnvironmentRole?: InboxRow["missingEnvironmentRole"],
    failureExecutionId?: string,
  ) {
    const task = required(this.#task(id));
    this.#assertV1Task(task);
    if (
      status !== "awaiting-host-check" &&
      task.status === "awaiting-host-check"
    ) {
      const lapsed = this.#db
        .query<{ id: string; digest: string }>(
          `UPDATE proposals SET status = 'lapsed', decided_at = coalesce(decided_at, ?)
         WHERE kind = 'host-check' AND status IN ('pending', 'approved')
         AND json_extract(content_json, '$.taskId') = ?
         RETURNING id, json_extract(content_json, '$.hostCheck.digest') AS digest`,
        )
        .all(at, id);
      for (const { id: proposalId, digest } of lapsed)
        this.#event(at, "host-check.lapsed", "task", id, {
          proposalId,
          digest,
          reason: code ?? "task-status-changed",
        });
      this.#db.query("DELETE FROM host_check_inputs WHERE task_id = ?").run(id);
    }
    this.#db
      .query("DELETE FROM task_supersede_drafts WHERE task_id = ?")
      .run(id);
    this.#run("UPDATE tasks SET status = ? WHERE id = ?", status, id);
    this.#event(
      at,
      "task.status",
      "task",
      id,
      {
        status,
        code,
        ...(proposalId && { proposalId }),
        ...(rejectedPaths && { rejectedPaths }),
        ...(missingEnvironmentRole && { missingEnvironmentRole }),
      },
      failureExecutionId ? { executionId: failureExecutionId } : undefined,
    );
  }

  claimTask(taskId: string) {
    return this.#write((at) => {
      if (this.#hostCheckJob()) return null;
      const task = taskRecord(required(this.#task(identifier(taskId))));
      const { id } = task;
      if (!this.#ready(task)) return null;
      if (mismatchesToolchain(task.content.profile, this.toolchainProfile)) {
        this.#setTaskStatus(id, "failed", "toolchain-profile", at);
        return null;
      }
      const revision = this.#hostCheckRevisionResult(id);
      if (revision && !hostCheckCanRevise(revision.result)) {
        this.#blockHostCheck(revision.proposalId, id, "host-fault", at);
        return null;
      }
      if (!this.#ownsGoalBranch(task.goalId)) {
        this.#setTaskStatus(id, "failed", "branch-collision", at);
        return null;
      }
      this.#setTaskStatus(id, "running", null, at);
      return task;
    });
  }

  #researchCall(id: string) {
    return this.#db
      .query<ResearchCallRow>(
        `SELECT ${researchCallColumns} FROM research_calls WHERE id = ?`,
      )
      .get(id);
  }

  #researchCounts(callerExecutionId: string) {
    return this.#db
      .query<{ calls: number; active: number; running: number }>(
        `SELECT count(*) AS calls,
           count(*) FILTER (WHERE status IN ('requested', 'running')) AS active,
           count(*) FILTER (WHERE status = 'running') AS running
         FROM research_calls
         WHERE caller_execution_id = ? AND status IN ('requested', 'running', 'succeeded', 'failed')`,
      )
      .get(callerExecutionId)!;
  }

  #isResearcherExecution(id: string): boolean {
    return (
      this.#db
        .query("SELECT 1 FROM research_calls WHERE researcher_execution_id = ?")
        .get(id) !== null
    );
  }

  // The host supplies authenticated caller metadata and screens the question
  // before calling this method. Screening failures go directly to refuseResearch.
  requestResearch(
    request: ResearchRequest,
    screening?: ResearchScreening,
  ): { status: "requested"; id: string } | ResearchAdmissionRefusal {
    return this.#recordResearchRequest(request, "requested", null, screening);
  }

  #recordResearchRequest(
    request: ResearchRequest,
    status: "requested",
    failureCode: null,
    screening?: ResearchScreening,
  ): { status: "requested"; id: string } | ResearchAdmissionRefusal;
  #recordResearchRequest(
    request: ResearchRequest,
    status: "refused",
    failureCode: string,
    screening?: ResearchScreening,
  ): { status: "refused"; id: string };
  #recordResearchRequest(
    request: ResearchRequest,
    status: "requested" | "refused",
    failureCode: string | null,
    screening?: ResearchScreening,
  ):
    { status: "requested" | "refused"; id: string } | ResearchAdmissionRefusal {
    const callerExecutionId = identifier(request.callerExecutionId);
    const question = validateResearchQuestion(request.question);
    return this.#write((at) => {
      const caller = this.#execution(callerExecutionId);
      const callerActor = caller?.actor ?? request.callerActor;
      if (
        this.#isResearcherExecution(callerExecutionId) ||
        callerActor === "Researcher" ||
        caller?.mode === "verification" ||
        (!caller &&
          (callerActor !== "Concierge" ||
            request.goalId !== undefined ||
            request.taskId !== undefined))
      )
        throw new OrchestratorStoreError("context-mismatch");
      const goalId = caller?.goalId ?? null;
      const taskId = caller?.taskId ?? null;
      if (status === "requested") {
        if (goalId && v2GoalDiscardOrigin(this.#db, goalId))
          return { status: "refused", code: "goal-discarding" };
        const { calls, active } = this.#researchCounts(callerExecutionId);
        if (
          calls >= this.#researchLimits.maxCalls ||
          active >= this.#researchLimits.maxConcurrent
        )
          return { status: "refused", code: "research-limit" };
      }
      // A refused question may hold a secret, so keep no digest of it.
      const digest =
        status === "refused"
          ? null
          : createHash("sha256").update(question).digest("hex");
      const bytes = Buffer.byteLength(question);
      const id = randomUUID();
      const skipped = screening?.skippedKnownSecrets;
      const unavailable = screening?.unavailableCredentials;
      const screeningDetail = {
        ...(skipped ? { skippedKnownSecrets: skipped } : {}),
        ...(unavailable ? { unavailableCredentials: unavailable } : {}),
      };
      this.#run(
        `INSERT INTO research_calls
         (id, caller_execution_id, caller_actor, goal_id, task_id, question,
          question_sha256, status, failure_code, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        callerExecutionId,
        callerActor,
        goalId,
        taskId,
        status === "requested" ? question : null,
        digest,
        status,
        failureCode,
        at,
        status === "refused" ? at : null,
      );
      if (status === "refused") {
        this.#event(
          at,
          "research.refused",
          "research-call",
          id,
          {
            code: failureCode,
            bytes,
            callerActor,
            goalId,
            taskId,
            ...screeningDetail,
          },
          { executionId: callerExecutionId },
        );
        return { status, id };
      }
      this.#event(
        at,
        "policy.gray-allowed",
        "research-call",
        id,
        {
          category: "research-disclosure",
          reason: "The question may be disclosed to a research provider.",
          subject: { kind: "research-call", id },
          bytes,
          callerExecutionId,
          callerActor,
          goalId,
          taskId,
          ...screeningDetail,
        },
        { executionId: callerExecutionId },
      );
      if (screening?.suspiciousRule)
        this.#event(
          at,
          "policy.gray-allowed",
          "research-call",
          id,
          {
            category: "research-suspicious",
            reason: "The outbound screen flagged the question for review.",
            subject: { kind: "research-call", id },
            rule: identifier(screening.suspiciousRule),
          },
          { executionId: callerExecutionId },
        );
      return { status, id };
    });
  }

  refuseResearch(
    request: ResearchRequest,
    code: string,
    screening?: ResearchScreening,
  ): { status: "refused"; id: string } {
    return this.#recordResearchRequest(
      request,
      "refused",
      identifier(code),
      screening,
    );
  }

  startResearch(
    id: string,
    researcherExecutionId: string,
    queueWaitMs = 0,
  ): { status: "running" } | ResearchAdmissionRefusal {
    const callId = identifier(id);
    const runId = identifier(researcherExecutionId);
    return this.#write((at) => {
      const call = required(this.#researchCall(callId));
      if (call.status !== "requested")
        throw new OrchestratorStoreError("invalid-transition");
      if (call.goalId && v2GoalDiscardOrigin(this.#db, call.goalId))
        return { status: "refused", code: "goal-discarding" };
      if (
        runId === call.callerExecutionId ||
        this.#isResearcherExecution(runId) ||
        this.#isResearcherExecution(call.callerExecutionId) ||
        this.#db
          .query(
            "SELECT 1 FROM research_calls WHERE caller_execution_id = ? LIMIT 1",
          )
          .get(runId) !== null
      )
        throw new OrchestratorStoreError("context-mismatch");
      if (
        this.#researchCounts(call.callerExecutionId).running >=
        this.#researchLimits.maxConcurrent
      )
        return { status: "refused", code: "research-limit" };
      this.#run(
        `UPDATE research_calls
         SET status = 'running', researcher_execution_id = ?, started_at = ? WHERE id = ?`,
        runId,
        at,
        call.id,
      );
      this.#event(
        at,
        "research.started",
        "research-call",
        call.id,
        { researcherExecutionId: runId, queueWaitMs },
        { executionId: call.callerExecutionId },
      );
      return { status: "running" };
    });
  }

  async completeResearch(
    id: string,
    researcherExecutionId: string,
    value: unknown,
    scan: CredentialScanner = builtInCredentialScanner,
  ): Promise<
    | { status: "succeeded"; report: ResearchReport }
    | { status: "failed"; code: "credential-leak" }
  > {
    const callId = identifier(id);
    const runId = identifier(researcherExecutionId);
    this.#read(() => this.#runningResearch(callId, runId));
    let report: ResearchReport;
    try {
      report = validateResearchReport(value);
    } catch (error) {
      if (error instanceof ContractError)
        this.#failResearch(callId, "research-report-invalid");
      throw error;
    }
    const sourceHosts = [
      ...new Set(report.sources.map(({ url }) => new URL(url).hostname)),
    ];
    const json = canonicalJson(report);
    try {
      await scan(
        json,
        report.report,
        ...report.sources.flatMap(({ url, title }) => [url, title]),
        ...sourceHosts,
      );
    } catch {
      this.#failResearch(callId, "credential-leak");
      return { status: "failed", code: "credential-leak" };
    }
    const digest = createHash("sha256").update(json).digest("hex");
    this.#write((at) => {
      const call = this.#runningResearch(callId, runId);
      this.#run(
        `UPDATE research_calls
         SET status = 'succeeded', report_json = ?, report_sha256 = ?, finished_at = ?
         WHERE id = ?`,
        json,
        digest,
        at,
        call.id,
      );
      const correlation = { executionId: call.callerExecutionId };
      this.#event(
        at,
        "research.recorded",
        "research-call",
        call.id,
        { digest, bytes: Buffer.byteLength(json), sourceHosts },
        correlation,
      );
      for (const hostname of sourceHosts)
        this.#event(
          at,
          "policy.gray-allowed",
          "research-call",
          call.id,
          {
            category: "research-public-fetch",
            reason: "A report cites a public HTTPS source.",
            subject: { kind: "research-call", id: call.id },
            hostname,
          },
          correlation,
        );
    });
    return { status: "succeeded", report };
  }

  #runningResearch(id: string, researcherExecutionId: string) {
    const call = required(this.#researchCall(id));
    if (call.status !== "running")
      throw new OrchestratorStoreError("invalid-transition");
    if (call.researcherExecutionId !== researcherExecutionId)
      throw new OrchestratorStoreError("context-mismatch");
    return call;
  }

  #failResearch(
    id: string,
    code: string,
    detail?: string,
    scrubQuestion = false,
    queueWaitMs?: number,
  ): void {
    // Check the transition before writing so a disallowed scrub cannot trip
    // the schema CHECK and stop every later store write.
    const current = this.#read(() => required(this.#researchCall(id)));
    if (current.status !== "requested" && current.status !== "running")
      throw new OrchestratorStoreError("invalid-transition");
    // A question that never launched was never disclosed: keep none of it.
    const scrub =
      scrubQuestion ||
      (current.status === "requested" && code === "interrupted");
    // Mirror the schema CHECK on a NULL question exactly.
    if (
      scrub &&
      code !== "credential-leak" &&
      !(code === "interrupted" && current.status === "requested")
    )
      throw new OrchestratorStoreError("invalid-transition");
    this.#write((at) => {
      const call = required(this.#researchCall(id));
      if (call.status !== current.status)
        throw new OrchestratorStoreError("invalid-transition");
      this.#recordResearchFailure(call, at, code, detail, scrub, queueWaitMs);
    });
    if (scrub) this.#checkpointResearchScrub();
  }

  #checkpointResearchScrub(): void {
    // Best effort and never blocking: a reader's snapshot must not stall the
    // event loop for the busy timeout.
    try {
      const { timeout } = this.#db
        .query<{ timeout: number }>("PRAGMA busy_timeout")
        .get()!;
      try {
        this.#db.exec("PRAGMA busy_timeout=0");
        this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        this.#db.exec(`PRAGMA busy_timeout=${Number(timeout)}`);
      }
    } catch {
      // The scrub is committed even if the WAL cannot be truncated.
    }
  }

  #recordResearchFailure(
    call: Pick<ResearchCallRow, "id" | "callerExecutionId">,
    at: string,
    code: string,
    detail?: string,
    scrubQuestion = false,
    queueWaitMs?: number,
  ): void {
    this.#run(
      `UPDATE research_calls SET status = 'failed', failure_code = ?, finished_at = ?
       ${scrubQuestion ? ", question = NULL, question_sha256 = NULL" : ""}
       WHERE id = ?`,
      code,
      at,
      call.id,
    );
    this.#event(
      at,
      "research.failed",
      "research-call",
      call.id,
      {
        code,
        ...(detail !== undefined && { detail }),
        ...(queueWaitMs !== undefined && { queueWaitMs }),
      },
      { executionId: call.callerExecutionId },
    );
  }

  async failResearch(
    id: string,
    code: string,
    detailOrOptions?:
      | string
      | { scrubQuestion: boolean; queueWaitMs?: number; detail?: string },
    scan: CredentialScanner = builtInCredentialScanner,
  ): Promise<void> {
    const callId = identifier(id);
    const failureCode = identifier(code);
    let detail =
      typeof detailOrOptions === "string"
        ? detailOrOptions
        : detailOrOptions?.detail;
    if (detail !== undefined) {
      detail = string(detail, 0, 512);
      try {
        await scan(detail);
      } catch {
        detail = undefined;
      }
    }
    this.#failResearch(
      callId,
      failureCode,
      detail,
      typeof detailOrOptions === "object" && detailOrOptions.scrubQuestion,
      typeof detailOrOptions === "object"
        ? detailOrOptions.queueWaitMs
        : undefined,
    );
  }

  recoverInterruptedResearch(): void {
    const scrubbed = this.#write((at) => this.#recoverInterruptedResearch(at));
    if (scrubbed) this.#checkpointResearchScrub();
  }

  #recoverInterruptedResearch(at: string): boolean {
    const calls = this.#db
      .query<Pick<ResearchCallRow, "id" | "callerExecutionId" | "status">>(
        `SELECT id, caller_execution_id AS callerExecutionId, status FROM research_calls
         WHERE status IN ('requested', 'running') AND created_at < ?
         ORDER BY created_at, rowid`,
      )
      .all(processStartedAt);
    let scrubbed = false;
    for (const call of calls) {
      const scrubQuestion = call.status === "requested";
      this.#recordResearchFailure(
        call,
        at,
        "interrupted",
        undefined,
        scrubQuestion,
      );
      scrubbed ||= scrubQuestion;
    }
    return scrubbed;
  }

  researchCall(id: string): ResearchCall | null {
    const callId = identifier(id);
    return this.#read(() => {
      const call = this.#researchCall(callId);
      return call === null ? null : researchCallRecord(call);
    });
  }

  researchCallsForExecution(callerExecutionId: string): ResearchCall[] {
    const runId = identifier(callerExecutionId);
    return this.#read(() =>
      this.#db
        .query<ResearchCallRow>(
          `SELECT ${researchCallColumns} FROM research_calls
           WHERE caller_execution_id = ? ORDER BY rowid`,
        )
        .all(runId)
        .map(researchCallRecord),
    );
  }

  failTask(
    taskId: string,
    code: string,
    rejectedPaths?: readonly PathViolation[],
    missingEnvironmentRole: NonNullable<
      InboxRow["missingEnvironmentRole"]
    > = "Executor",
    failureExecutionId?: string,
  ) {
    const reason = identifier(code);
    this.#write((at) => {
      const { id, status } = required(this.#task(identifier(taskId)));
      if (status !== "running")
        throw new OrchestratorStoreError("invalid-transition");
      this.#setTaskStatus(
        id,
        "failed",
        reason,
        at,
        undefined,
        rejectedPaths,
        reason === "env-missing" ? missingEnvironmentRole : undefined,
        failureExecutionId,
      );
    });
  }

  retryTask(
    taskId: string,
    expectedRetries: number,
    channel?: TaskChangeChannel,
    note?: undefined,
  ): TaskRetryReceipt;
  retryTask(
    taskId: string,
    expectedRetries: number,
    channel: TaskChangeChannel,
    note: string | undefined,
    scan?: CredentialScanner,
    override?: TaskRetryOverride,
  ): TaskRetryReceipt | Promise<TaskRetryReceipt>;
  retryTask(
    taskId: string,
    expectedRetries: number,
    channel: TaskChangeChannel = "cli",
    note?: string,
    scan: CredentialScanner = builtInCredentialScanner,
    override?: TaskRetryOverride,
  ) {
    const beyondLimit = override !== undefined;
    if (typeof channel !== "string" && (beyondLimit || note !== undefined))
      throw new ConciergeActionRefused("retry-note-or-beyond-limit");
    if (beyondLimit) {
      if (channel !== "operator-ui")
        throw new OrchestratorStoreError("retry-override-channel");
      taskId = this.#read(() => required(this.#task(identifier(taskId))).id);
      if (
        override.confirm !== `retry-beyond-limit ${taskId} ${expectedRetries}`
      )
        throw new OrchestratorStoreError("confirmation-mismatch");
    }
    const instruction = validateRetryNote(note);
    // Only the human operator's Workplace channel may attach an instruction.
    if (instruction !== undefined && channel !== "operator-ui")
      throw new OrchestratorStoreError("retry-note-invalid");
    if (instruction === undefined)
      return this.#retryTask(
        taskId,
        expectedRetries,
        channel,
        undefined,
        beyondLimit,
      );
    return this.#retryWithNote(
      taskId,
      expectedRetries,
      channel,
      instruction,
      scan,
      beyondLimit,
    );
  }

  async #retryWithNote(
    taskId: string,
    expectedRetries: number,
    channel: TaskChangeChannel,
    note: string,
    scan: CredentialScanner,
    beyondLimit: boolean,
  ) {
    try {
      await scan(note);
    } catch {
      throw new OrchestratorStoreError("retry-note-credential");
    }
    return this.#retryTask(taskId, expectedRetries, channel, note, beyondLimit);
  }

  #retryTask(
    taskId: string,
    expectedRetries: number,
    channel: TaskChangeChannel,
    note: string | undefined,
    beyondLimit: boolean,
  ): TaskRetryReceipt {
    const key = identifier(taskId);
    return this.#write((at) => {
      if (typeof channel === "string") this.#assertNoRunningV2HostCheck();
      const task = required(this.#task(key));
      this.#assertV1Task(task);
      const { id, ref } = task;
      const origin = this.#taskChangeOrigin(channel, "task.retry", id);
      if (origin.kind === "actor") this.#assertConciergeMayHandle(task);
      if (task.retries !== expectedRetries)
        throw new OrchestratorStoreError("task-retry-changed");
      const job = this.#hostCheckJob();
      if (job && job.status !== "running")
        throw new OrchestratorStoreError("host-check-blocked");
      if (job?.taskId === id) throw new OrchestratorStoreError("session-busy");
      if (task.status !== "failed")
        throw new OrchestratorStoreError("invalid-transition");
      if (required(this.#goal(task.goalId)).status === "cancelled")
        throw new OrchestratorStoreError("goal-inactive");
      let overrides: number | undefined;
      if (beyondLimit) {
        if (task.retries < MAX_TASK_RETRIES)
          throw new OrchestratorStoreError("task-retry-available");
        overrides = this.#taskRetryOverrideCount(id);
        if (
          overrides >= MAX_TASK_RETRY_OVERRIDES ||
          task.retries >= MAX_TASK_RETRIES + MAX_TASK_RETRY_OVERRIDES
        )
          throw new OrchestratorStoreError("task-retry-override-limit");
      } else if (task.retries >= MAX_TASK_RETRIES)
        throw new OrchestratorStoreError("task-retry-limit");
      const status = "registered";
      const retries = task.retries + 1;
      this.#setTaskStatus(id, status, null, at);
      if (note !== undefined)
        this.#run(
          "INSERT INTO task_retry_notes (task_id, attempt, note) VALUES (?, ?, ?)",
          id,
          retries,
          note,
        );
      this.#event(at, "task.retried", "task", id, {
        retries,
        origin,
        budgetReset: true,
        ...(overrides !== undefined && {
          beyondLimit: true,
          limit: MAX_TASK_RETRIES,
          overrides: overrides + 1,
          overrideLimit: MAX_TASK_RETRY_OVERRIDES,
        }),
        ...(note !== undefined && {
          note: {
            sha256: createHash("sha256").update(note).digest("hex"),
            length: Array.from(note).length,
          },
        }),
      });
      return { id, ref, status, retries } as const;
    });
  }

  taskRetirement(taskId: string) {
    return this.#read(() => {
      const id = this.#taskId(identifier(taskId));
      const replacement = this.#db
        .query<{ id: string; ref: string }>(
          `SELECT t.id, t.ref FROM task_supersessions s
           JOIN tasks t ON t.id = s.replacement_task_id WHERE s.task_id = ?`,
        )
        .get(id);
      if (replacement) return { kind: "superseded", replacement } as const;
      if (
        this.#db
          .query("SELECT 1 FROM task_withdrawals WHERE task_id = ?")
          .get(id)
      )
        return { kind: "withdrawn" } as const;
    });
  }

  #taskChangeSource(taskId: string) {
    const task = required(this.#task(identifier(taskId)));
    this.#assertV1Task(task);
    const goal = this.#activeGoal(task.goalId);
    this.#assertGoalPrAllowsChanges(task.goalId);
    if (task.status !== "registered" && task.status !== "failed")
      throw new OrchestratorStoreError("invalid-transition");
    const job = this.#hostCheckJob();
    if (job && job.status !== "running")
      throw new OrchestratorStoreError("host-check-blocked");
    if (
      job?.taskId === task.id ||
      this.#db
        .query(
          `
        SELECT 1 FROM executions
        WHERE task_id = ? AND status IN ('queued', 'running') LIMIT 1
      `,
        )
        .get(task.id)
    )
      throw new OrchestratorStoreError("session-busy");
    return { task, goal };
  }

  #taskDependents(task: TaskRow) {
    return this.#db
      .query<{
        id: string;
        ref: string | null;
        title: string;
        status: TaskRow["status"] | "pending";
      }>(
        `
      ${taskAncestorsSql}, dependencies(id) AS (
        SELECT t.id FROM ancestors a JOIN tasks t ON t.id = a.id AND t.goal_id = ?2
        UNION ALL
        SELECT t.proposal_id FROM ancestors a JOIN tasks t ON t.id = a.id AND t.goal_id = ?2
      )
      SELECT t.id, t.ref, json_extract(t.content_json, '$.title') AS title, t.status
      FROM tasks t WHERE t.goal_id = ?2 AND t.status <> 'cancelled'
        AND EXISTS (
          SELECT 1 FROM json_each(t.content_json, '$.dependsOn') d JOIN dependencies dep ON dep.id = d.value
        )
      UNION ALL
      SELECT p.id, NULL, json_extract(p.content_json, '$.title'), p.status
      FROM proposals p WHERE p.kind = 'task' AND p.status = 'pending'
        AND json_extract(p.content_json, '$.goalId') = ?2 AND EXISTS (
          SELECT 1 FROM json_each(p.content_json, '$.dependsOn') d JOIN dependencies dep ON dep.id = d.value
        )
    `,
      )
      .all(task.id, task.goalId);
  }

  previewWithdrawTask(taskId: string) {
    return this.#read(() =>
      this.#db
        .transaction(() => {
          const { task } = this.#taskChangeSource(taskId);
          const { confirm, revision, progress, dependents } =
            this.#withdrawalConfirmation(task);
          return freeze({
            id: task.id,
            ref: task.ref,
            confirm,
            revision,
            dependents,
            goalOutcome: goalWithdrawalOutcome(progress, dependents.length > 0),
          });
        })
        .deferred(),
    );
  }

  withdrawTask(
    taskId: string,
    input: { confirm: string; revision: string },
    channel: TaskChangeChannel,
  ) {
    if (typeof channel === "string" && channel !== "operator-ui")
      throw new OrchestratorStoreError("task-change-channel");
    const { confirm, revision } = fields(input, ["confirm", "revision"]);
    const receipt = this.#write((at) => {
      if (channel === "operator-ui") this.#assertNoRunningV2HostCheck();
      const { task } = this.#taskChangeSource(taskId);
      const origin = this.#taskChangeOrigin(channel, "task.withdraw", task.id);
      const current = this.#withdrawalConfirmation(task);
      if (confirm !== current.confirm || revision !== current.revision)
        throw new OrchestratorStoreError("confirmation-mismatch");
      if (current.dependents.length)
        throw new OrchestratorStoreError("task-has-dependents");
      // A withdrawal that ends the Goal (complete or with no success) can
      // lead to publication, so it stays with the operator.
      // The Concierge cleans up failures only, so it cannot retire a Goal's
      // remaining Tasks one by one.
      if (
        origin.kind === "actor" &&
        (task.status !== "failed" ||
          goalWithdrawalOutcome(current.progress, false) !== "others-remain")
      )
        throw new ConciergeActionRefused("withdraw-not-cleanup");
      if (origin.kind === "actor") this.#assertConciergeMayWithdraw(task);
      this.#setTaskStatus(task.id, "cancelled", "withdrawn", at);
      this.#run("INSERT INTO task_withdrawals VALUES (?, ?)", task.id, at);
      this.#event(at, "task.withdrawn", "task", task.id, { origin });
      return freeze({
        id: task.id,
        ref: task.ref,
        status: "cancelled" as const,
      });
    });
    return receipt;
  }

  #withdrawalConfirmation(task: TaskRow) {
    const dependents = this.#taskDependents(task);
    const { progress } = this.#goalTurnFacts([task.goalId], true).get(
      task.goalId,
    )!;
    return {
      confirm: `withdraw-task ${task.ref} ${task.retries}`,
      // Pin only what the preview showed, so unrelated Task progress in the
      // Goal does not invalidate the confirmation.
      revision: contentDigest({
        task: this.#taskChangeRevision(task),
        goalOutcome: goalWithdrawalOutcome(progress, dependents.length > 0),
        hasDependents: dependents.length > 0,
      }),
      progress,
      dependents,
    };
  }

  #taskChangeRevision(task: TaskRow) {
    const { revision } = this.#db
      .query<{ revision: number }>(
        `
      SELECT max(
        coalesce((SELECT max(rowid) FROM events WHERE subject_kind = 'task' AND subject_id = ?1), 0),
        coalesce((
          SELECT max(e.rowid) FROM executions x JOIN events e ON e.subject_id = x.id
          WHERE x.task_id = ?1 AND e.subject_kind = 'execution'
        ), 0)
      ) AS revision
    `,
      )
      .get(task.id)!;
    return contentDigest({ task, revision });
  }

  #supersedeContent(
    task: TaskRow,
    goal: GoalContent,
    input: SupersedeTaskInput,
  ) {
    const old = taskRecord(task).content;
    const oldDigest = contentDigest(old);
    if (oldDigest !== task.digest)
      throw new OrchestratorStoreError("stale-digest");
    let addedPaths: string[];
    try {
      addedPaths = unique(
        input.addedPaths,
        0,
        64 - old.paths.length,
        (value) => {
          const path = scopePath(value);
          if (path.includes(":") || path.trim() !== path)
            throw new ContractError();
          return path;
        },
      );
    } catch {
      throw new OrchestratorStoreError("scope-grant-invalid");
    }
    // Legacy Researcher Tasks need an explicit file grant to run as Executor.
    if (old.actor === "Researcher" && addedPaths.length === 0)
      throw new OrchestratorStoreError("scope-grant-invalid");
    const paths = [...old.paths, ...addedPaths];
    const outsideGoalScope = paths.filter(
      (path) => !allowsPath(goal.scope.paths, path),
    );
    if ([...addedPaths, ...outsideGoalScope].some((path) => path.endsWith("/")))
      throw new OrchestratorStoreError("scope-grant-directory");
    if (outsideGoalScope.length > 8 || new Set(paths).size !== paths.length)
      throw new OrchestratorStoreError("scope-grant-invalid");
    try {
      // Existing in-scope directory grants may be inherited by a replacement.
      for (const path of paths) treePath(path.replace(/\/$/, ""));
    } catch {
      throw new OrchestratorStoreError("scope-grant-invalid");
    }
    const scopeDelta: TaskScopeDelta = { addedPaths, outsideGoalScope };
    const { description, acceptance } = input;
    let content: TaskContent;
    try {
      content = validateTaskContent({
        ...old,
        actor: "Executor",
        ...(old.actor === "Researcher" && { profile: "base" }),
        ...(description !== undefined && { description }),
        ...(acceptance !== undefined && { acceptance }),
        paths,
      });
    } catch {
      throw new OrchestratorStoreError("task-constraints");
    }
    if (taskContentTooLarge(content))
      throw new OrchestratorStoreError("task-constraints");
    if (contentDigest(content) === oldDigest)
      throw new OrchestratorStoreError("task-supersede-unchanged");
    return { content: { ...content, supersedes: task.id }, scopeDelta };
  }

  #supersedeDetails(
    task: TaskRow,
    goal: GoalContent,
    input: SupersedeTaskInput,
  ) {
    const { content, scopeDelta } = this.#supersedeContent(task, goal, input);
    this.#assertSupersedeConstraints(task, goal, content);
    this.assertToolchainProfile(content.profile);
    const digest = contentDigest(content);
    const confirm = `supersede-task ${task.ref} ${digest.slice(0, 12)}`;
    try {
      // Event IDs are UUIDs. Measure the serialized event using their exact size.
      canonicalJson(
        {
          ...this.#supersedeEvent(task.id, task.proposalId, digest, scopeDelta),
          source: "concierge-draft",
        },
        eventDataLimit,
      );
    } catch {
      throw new OrchestratorStoreError("scope-grant-invalid");
    }
    return freeze({
      id: task.id,
      ref: task.ref,
      confirm,
      content,
      digest,
      scopeDelta,
    });
  }

  #assertSupersedeConstraints(
    task: TaskRow,
    goal: GoalContent,
    content: TaskContent,
  ) {
    const count = this.#taskCount(task.goalId) - 1;
    if (
      taskLimitReasons(goal, content, count).length ||
      !this.#hasDependencies(content) ||
      this.#db
        .query(
          `${taskAncestorsSql} SELECT 1 FROM ancestors WHERE depth = ${maxSupersessionDepth}`,
        )
        .get(task.id)
    )
      throw new OrchestratorStoreError("task-constraints");
    return count;
  }

  #supersedeEvent(
    replacementTaskId: string,
    proposalId: string,
    digest: string,
    scopeDelta: TaskScopeDelta,
  ) {
    return {
      origin: { kind: "operator", channel: "operator-ui" },
      replacementTaskId,
      proposalId,
      digest,
      scopeDelta,
    };
  }

  previewSupersedeTask(taskId: string, input: SupersedeTaskInput) {
    const validated = fields(input, [
      "addedPaths",
      "description",
      "acceptance",
    ]) as SupersedeTaskInput;
    return this.#read(() =>
      this.#db
        .transaction(() => {
          const { task, goal } = this.#taskChangeSource(taskId);
          // The confirmation text covers only the replacement content. The
          // revision pins the source Task, so a retry or other activity
          // between preview and confirm needs a fresh preview.
          return freeze({
            ...this.#supersedeDetails(task, goal, validated),
            revision: this.#taskChangeRevision(task),
          });
        })
        .deferred(),
    );
  }

  draftTaskSupersede(
    taskId: string,
    input: SupersedeTaskInput,
    sessionId: string,
    expectedRevision?: string,
  ) {
    const id = identifier(sessionId);
    // The supplied fields are the new text; the host API also screens the
    // whole preview. Check before the write, which a throw would quarantine.
    assertNoBuiltInCredential(input);
    return this.#write((at) => {
      const { task, goal } = this.#taskChangeSource(taskId);
      if (task.status !== "failed")
        throw new OrchestratorStoreError("invalid-transition");
      const revision = this.#taskChangeRevision(task);
      if (expectedRevision !== undefined && revision !== expectedRevision)
        throw new OrchestratorStoreError("stale-digest");
      if (input.addedPaths.length > 8)
        throw new OrchestratorStoreError("scope-grant-invalid");
      const { content, digest, scopeDelta } = this.#supersedeDetails(
        task,
        goal,
        input,
      );
      if (!this.isActiveConciergeSession(id))
        throw new OrchestratorStoreError("session-inactive");
      const draft: TaskSupersedeDraft = {
        ...(input.description !== undefined && {
          description: content.description,
        }),
        ...(input.acceptance !== undefined && {
          acceptance: content.acceptance,
        }),
        addedFiles: scopeDelta.addedPaths,
      };
      this.#run(
        "INSERT OR REPLACE INTO task_supersede_drafts VALUES (?, ?, ?, ?, ?, ?)",
        task.id,
        id,
        JSON.stringify(draft),
        digest,
        revision,
        at,
      );
      this.#event(
        at,
        "concierge.supersede-drafted",
        "actor",
        "Concierge",
        {
          origin: { kind: "actor", actor: "Concierge", sessionId: id },
          taskId: task.id,
          digest,
          addedFiles: draft.addedFiles.length,
        },
        { sessionId: id },
      );
      return freeze({
        taskId: task.id,
        ref: task.ref,
        status: "pending" as const,
        digest,
        scopeDelta,
      });
    });
  }

  taskSupersedeDraft(taskId: string) {
    return this.#read(() =>
      this.#db
        .transaction(() => {
          const task = this.#task(identifier(taskId));
          if (task?.status !== "failed") return;
          const draft = this.#db
            .query<{ content_json: string; revision: string; at: string }>(
              "SELECT content_json, revision, at FROM task_supersede_drafts WHERE task_id = ?",
            )
            .get(task.id);
          if (draft?.revision !== this.#taskChangeRevision(task)) return;
          return freeze({
            ...(JSON.parse(draft.content_json) as TaskSupersedeDraft),
            at: draft.at,
          });
        })
        .deferred(),
    );
  }

  conciergeDraftRefusal(taskId: string): ConciergeRefusalReason | undefined {
    const draft = this.taskSupersedeDraft(taskId);
    if (!draft) return;
    let preview: ConciergeSupersedePreview;
    try {
      preview = this.previewSupersedeTask(taskId, supersedeDraftRequest(draft));
    } catch {
      return;
    }
    return this.conciergeSupersedeRefusal(taskId, preview);
  }

  recordTaskScopeRequest(
    taskId: string,
    {
      attempt,
      executionId,
      paths,
      reasonDigest,
      reasonBytes,
      humanReviewPaths,
    }: TaskScopeRequest,
  ): boolean {
    return this.#write((at) => {
      const task = required(this.#task(identifier(taskId)));
      const execution = required(this.#execution(identifier(executionId)));
      if (
        !this.#taskImplementing(task) ||
        task.retries !== attempt ||
        execution.taskId !== task.id ||
        execution.actor !== "Executor" ||
        execution.mode !== "task" ||
        execution.status !== "running"
      )
        throw new OrchestratorStoreError("invalid-transition");
      if (
        !validScopeRequestPaths(paths) ||
        reasonDigest.length !== 64 ||
        !/^[a-f0-9]{64}$/.test(reasonDigest) ||
        !Number.isSafeInteger(reasonBytes) ||
        reasonBytes < 0 ||
        reasonBytes > WORKER_SCOPE_REQUEST_LIMIT ||
        (humanReviewPaths !== undefined &&
          (humanReviewPaths.length > paths.length ||
            !humanReviewPaths.every((path) => paths.includes(path))))
      )
        throw new ContractError();
      try {
        this.#db
          .transaction(() => {
            this.#event(
              at,
              "task.scope-requested",
              "task",
              task.id,
              {
                attempt,
                executionId,
                paths,
                reasonDigest,
                reasonBytes,
                ...(humanReviewPaths !== undefined && { humanReviewPaths }),
              },
              { executionId },
            );
          })
          .deferred();
        return true;
      } catch {
        // A rejected evidence write rolls back independently. The caller
        // can still record the failure as no-changes.
        return false;
      }
    });
  }

  #taskScopeRequest(task: TaskRow): TaskScopeRequest | undefined {
    if (task.status !== "failed") return;
    const row = this.#db
      .query<{ data: string }>(
        `
      SELECT request.data FROM events request
      WHERE request.subject_kind = 'task' AND request.subject_id = ?
        AND request.kind = 'task.scope-requested'
        AND json_extract(request.data, '$.attempt') = ?
        AND (
          SELECT json_extract(status.data, '$.code') FROM events status
          WHERE status.subject_kind = 'task' AND status.subject_id = request.subject_id
            AND status.kind = 'task.status'
          ORDER BY status.rowid DESC LIMIT 1
        ) = 'needs-scope'
      ORDER BY request.rowid DESC LIMIT 1
    `,
      )
      .get(task.id, task.retries);
    if (row) return JSON.parse(row.data) as TaskScopeRequest;
  }

  taskScopeRequest(taskId: string) {
    return this.#read(() => {
      const task = this.#task(identifier(taskId));
      return task && this.#taskScopeRequest(task);
    });
  }

  async supersedeTask(
    taskId: string,
    input: SupersedeTaskInput & {
      confirm: string;
      revision: string;
      source?: TaskSupersedeSource;
    },
    channel: TaskChangeChannel,
    scan: CredentialScanner = builtInCredentialScanner,
  ) {
    if (typeof channel === "string" && channel !== "operator-ui")
      throw new OrchestratorStoreError("task-change-channel");
    const {
      confirm,
      revision: expectedRevision,
      source: requestedSource,
      ...request
    } = fields(input, [
      "addedPaths",
      "description",
      "acceptance",
      "confirm",
      "revision",
      "source",
    ]) as typeof input;
    const source = taskSupersedeSource(requestedSource);
    // The Concierge confirms only the current Concierge draft.
    if (typeof channel !== "string" && source !== "concierge-draft")
      throw new ConciergeActionRefused("not-current-draft");
    const { preview, revision } = this.#read(() =>
      this.#db
        .transaction(() => {
          const { task, goal } = this.#taskChangeSource(taskId);
          const preview = this.#supersedeDetails(task, goal, request);
          const revision = this.#taskChangeRevision(task);
          if (confirm !== preview.confirm || expectedRevision !== revision)
            throw new OrchestratorStoreError("confirmation-mismatch");
          return { preview, revision };
        })
        .deferred(),
    );
    try {
      const sources = [
        ...strictSources(preview.content),
        ...strictSources(preview.scopeDelta),
      ];
      // A configured scanner adds patterns; the built-in check always runs.
      if (builtInCredentialMatch(...sources)) throw new Error();
      await scan(...sources);
    } catch {
      throw new OrchestratorStoreError("scope-grant-credential");
    }
    const receipt = this.#write((at) => {
      if (channel === "operator-ui") this.#assertNoRunningV2HostCheck();
      const { task, goal } = this.#taskChangeSource(preview.id);
      const origin = this.#taskChangeOrigin(channel, "task.supersede", task.id);
      if (this.#taskChangeRevision(task) !== revision)
        throw new OrchestratorStoreError("confirmation-mismatch");
      if (origin.kind === "actor") {
        if (
          !this.#db
            .query(
              "SELECT 1 FROM task_supersede_drafts WHERE task_id = ? AND revision = ? AND digest = ?",
            )
            .get(task.id, revision, preview.digest)
        )
          throw new OrchestratorStoreError("supersede-source-invalid");
        const refusal = this.#conciergeSupersedeRefusal(task, preview);
        if (refusal) throw new ConciergeActionRefused(refusal);
      }
      if (
        (source === "concierge-draft" &&
          (task.status !== "failed" ||
            !this.#db
              .query(
                "SELECT 1 FROM task_supersede_drafts WHERE task_id = ? AND revision = ?",
              )
              .get(task.id, revision))) ||
        (source === "worker-signal" && !this.#taskScopeRequest(task))
      )
        throw new OrchestratorStoreError("supersede-source-invalid");
      const { content, scopeDelta, digest } = preview;
      const count = this.#assertSupersedeConstraints(task, goal, content);
      // Defense in depth: #registerTask does not check the toolchain, so the
      // write transaction repeats the check the read phase already made.
      this.assertToolchainProfile(content.profile);
      const proposer: Origin =
        origin.kind === "actor"
          ? { kind: "actor", actor: "Concierge", sessionId: origin.sessionId }
          : { kind: "operator" };
      const scope = fitsScope(goal, content, count);
      const { gate, loosening, ...policy } = this.#taskPolicy(
        content,
        goal,
        proposer,
        scope.ok,
      );
      // Defense in depth: the Concierge cannot approve its own loosening.
      if (origin.kind === "actor" && loosening.length)
        throw new ConciergeActionRefused("policy-loosening");
      const setting: EffectivePolicy =
        policy.source === "invariant"
          ? policy
          : loosening.length
            ? {
                policy: "human",
                source: "invariant",
                invariant: "policy-loosening",
              }
            : policy.policy === "human"
              ? policy
              : { policy: "human", source: "request" };
      const row = this.#newProposal("task", content, proposer, "pending", at);
      this.#event(at, "task.proposed", "proposal", row.id, {
        digest,
        gate,
        ...policy,
        loosening,
        reasons: scope.ok ? [] : scope.reasons,
      });
      const approvalId = randomUUID();
      this.#run(
        "UPDATE proposals SET status = 'approved', decided_at = ? WHERE id = ?",
        at,
        row.id,
      );
      this.#run(
        "INSERT INTO approvals VALUES (?, ?, ?, ?, 'human', ?, 'human', ?, 'approve', ?, ?, NULL, NULL, NULL)",
        approvalId,
        row.id,
        gate,
        digest,
        setting.source,
        canonicalJson(
          origin.kind === "actor"
            ? {
                kind: "human",
                delegate: {
                  agent: "concierge",
                  session: origin.sessionId,
                  authorization: `concierge-action:${origin.authorization}`,
                },
              }
            : { kind: "human", channel: origin.channel },
        ),
        at,
        canonicalJson(setting),
      );
      this.#event(
        at,
        "proposal.decided",
        "proposal",
        row.id,
        {
          approvalId,
          digest,
          gate,
          ...setting,
          decision: "approve",
          answererKind: "human",
          origin,
          ...(origin.kind === "actor" && {
            delegated: true,
            agent: "concierge",
            session: origin.sessionId,
          }),
        },
        origin.kind === "actor" ? { sessionId: origin.sessionId } : {},
      );
      const replacementTaskId = this.#registerTask(row, content, at);
      this.#event(at, "task.registered", "task", replacementTaskId, {
        proposalId: row.id,
        goalId: task.goalId,
        size: taskSizeRecord(content),
      });
      if (this.#taskPolicyOverride(task.id) === "human")
        this.#writeTaskIntegrationPolicy(
          replacementTaskId,
          "rule",
          "human",
          origin.kind === "actor" ? origin : origin.channel,
          at,
        );
      this.#setTaskStatus(task.id, "cancelled", "superseded", at);
      this.#run(
        "INSERT INTO task_supersessions VALUES (?, ?, ?, ?)",
        task.id,
        replacementTaskId,
        row.id,
        at,
      );
      this.#event(at, "task.superseded", "task", task.id, {
        ...this.#supersedeEvent(replacementTaskId, row.id, digest, scopeDelta),
        ...(origin.kind === "actor" && { origin }),
        source,
      });
      return freeze({
        id: task.id,
        ref: task.ref,
        status: "cancelled" as const,
        replacementTaskId,
        replacementRef: required(this.#task(replacementTaskId)).ref,
        proposalId: row.id,
        digest,
        scopeDelta,
      });
    });
    return receipt;
  }

  #taskRetryOverrideCount(taskId: string) {
    return this.#db
      .query<{ count: number }>(
        `SELECT count(*) AS count FROM events
         WHERE subject_kind = 'task' AND subject_id = ? AND kind = 'task.retried'
           AND json_extract(data, '$.beyondLimit') = 1`,
      )
      .get(taskId)!.count;
  }

  taskRetryOverrideCount(taskId: string) {
    return this.#read(() => this.#taskRetryOverrideCount(taskId));
  }

  taskRetryNote(taskId: string, attempt: number): string | undefined {
    return this.#read(
      () =>
        this.#db
          .query<{ note: string }>(
            "SELECT note FROM task_retry_notes WHERE task_id = ? AND attempt = ?",
          )
          .get(taskId, attempt)?.note,
    );
  }

  integrationProposalRetryNote(proposalId: string) {
    const id = identifier(proposalId);
    return this.#read(() => {
      const proposal = this.#proposal(id);
      if (proposal?.kind !== "integration") return;
      const { taskId } = validateIntegrationContent(
        JSON.parse(proposal.contentJson),
      );
      return this.#integrationProposalRetryNote(id, taskId);
    });
  }

  #integrationProposalRetryNote(id: string, taskId: string) {
    // A retry after the proposal was created belongs to another candidate.
    const row = this.#db
      .query<{ attempt: number; note: string | null }>(
        `SELECT coalesce(json_extract(retry.data, '$.retries'), 0) AS attempt, n.note
          FROM events created
          LEFT JOIN events retry ON retry.rowid = (
            SELECT rowid FROM events
            WHERE subject_kind = 'task' AND subject_id = ?1 AND kind = 'task.retried'
              AND rowid < created.rowid
            ORDER BY rowid DESC LIMIT 1
          )
          LEFT JOIN task_retry_notes n ON n.task_id = ?1
            AND n.attempt = json_extract(retry.data, '$.retries')
          WHERE created.subject_kind = 'proposal' AND created.subject_id = ?2
            AND created.kind = 'proposal.created'`,
      )
      .get(taskId, id);
    if (row) return { attempt: row.attempt, note: row.note ?? undefined };
  }

  taskRetryHistory(taskId: string) {
    return this.#read(() =>
      this.#db
        .query<{ attempt: number; at: string; note: string | null }>(
          `SELECT json_extract(e.data, '$.retries') AS attempt, e.at, n.note
          FROM events e
          LEFT JOIN task_retry_notes n ON n.task_id = e.subject_id
            AND n.attempt = json_extract(e.data, '$.retries')
          WHERE e.subject_kind = 'task' AND e.subject_id = ? AND e.kind = 'task.retried'
          ORDER BY e.rowid`,
        )
        .all(taskId),
    );
  }

  #scopeGrants(taskId: string, retries: number, pin?: ScopeGrantPin) {
    return this.#db
      .query<{
        path: string;
        categories: string;
        grantId: string;
      }>(
        `SELECT path, categories, grant_id AS grantId FROM task_scope_grants
       WHERE task_id = ?1 AND retries = ?2 AND journaled = 1 AND revoked = 0
         AND (?3 IS NULL OR (base = ?3 AND candidate = ?4 AND digest = ?5))
       ORDER BY rowid`,
      )
      .all(
        taskId,
        retries,
        pin?.base ?? null,
        pin?.candidate ?? null,
        pin?.digest ?? null,
      );
  }

  taskScopeGrants(taskId: string, pin?: ScopeGrantPin): ScopeGrant[] {
    return this.#read(() => {
      const task = required(this.#task(taskId));
      const projection =
        pin === undefined && task.status !== "running"
          ? this.#db
              .query<{ content: string }>(
                `SELECT content_json AS content FROM proposals WHERE kind IN ('host-check', 'integration')
             AND json_extract(content_json, '$.taskId') = ? AND status <> 'lapsed'
             ORDER BY rowid DESC LIMIT 1`,
              )
              .get(taskId)
          : undefined;
      const current =
        pin ??
        (projection
          ? (JSON.parse(projection.content) as ScopeGrantPin)
          : this.#db
              .query<ScopeGrantPin>(
                `SELECT base, candidate, digest FROM task_scope_grants
             WHERE task_id = ? AND retries = ? AND journaled = 1 AND revoked = 0
             ORDER BY rowid DESC LIMIT 1`,
              )
              .get(taskId, task.retries));
      return current
        ? this.#scopeGrants(task.id, task.retries, current).map(
            ({ path, categories }) => ({
              path,
              categories: JSON.parse(categories),
            }),
          )
        : [];
    });
  }

  #classifyScopeCandidate(
    task: ReturnType<typeof taskRecord>,
    pin: ScopeGrantPin,
    changes: readonly ScopeChange[],
    facts: ScopeGrowthFacts,
    diffSize?: DiffSize,
    options?: { v2: true },
  ) {
    const outside = changes.filter(
      ({ path }) => !allowsPath(task.content.paths, path),
    );
    const goal = this.#activeGoal(task.goalId);
    const classified = options?.v2 ? changes : outside;
    const review = new Set(
      this.matchHumanReviewPaths(classified.map(({ path }) => path)),
    );
    const { count } = required(
      this.#db
        .query<{ count: number }>(
          `SELECT count(*) AS count FROM task_scope_grants
       WHERE task_id = ? AND journaled = 1 AND revoked = 0
         AND NOT (retries = ? AND base = ? AND candidate = ? AND digest = ?)`,
        )
        .get(task.id, task.retries, pin.base, pin.candidate, pin.digest),
    );
    const result = classifyScopeGrowth(
      classified,
      goal.scope.paths,
      facts,
      review,
      count,
      (path) => this.#scopeGrowthPolicy(task, path, diffSize, options),
      options,
    );
    if (options?.v2)
      return {
        denied: result.denied,
        grants: result.grants.filter(
          ({ path, categories }) =>
            !allowsPath(task.content.paths, path) ||
            categories.includes("human-review") ||
            categories.includes("protected"),
        ),
      };
    for (const change of changes) {
      if (
        allowsPath(task.content.paths, change.path) &&
        !allowsPath(goal.scope.paths, change.path)
      ) {
        const reason = scopeStop(change, facts);
        if (reason) result.denied.push({ path: change.path, reason });
      }
    }
    return result;
  }

  recordScopeGrants(
    taskId: string,
    pin: ScopeGrantPin,
    changes: readonly ScopeChange[],
    facts: ScopeGrowthFacts,
    diffSize?: DiffSize,
    options?: { v2: true; rebased?: true },
  ) {
    return this.#write((at) => {
      const task = taskRecord(required(this.#task(taskId)));
      const state = options?.rebased ? v2Task(this.#db, task.id) : null;
      const checkingRebase =
        state?.stage === "check" &&
        !state.holdReason &&
        state.baseMainCommit === pin.base &&
        state.candidateCommit === pin.candidate &&
        state.candidateDigest === pin.digest &&
        this.#goal(task.goalId)?.status === "active" &&
        this.#db
          .query(
            `SELECT 1 FROM events WHERE subject_id = ? AND kind = 'task.base-updated'
          AND json_extract(data, '$.base') = ? AND json_extract(data, '$.head') = ?`,
          )
          .get(task.id, pin.base, pin.candidate) !== null;
      if (!checkingRebase && !this.#taskImplementing(task, options))
        throw new OrchestratorStoreError("invalid-transition");
      const { grants, denied } = this.#classifyScopeCandidate(
        task,
        pin,
        changes,
        facts,
        diffSize,
        options,
      );
      if (denied.length || !grants.length) return { grants: [], denied };
      const existing = this.#scopeGrants(task.id, task.retries, pin);
      if (existing.length) {
        const recorded = new Map(
          existing.map(({ path, categories }) => [path, categories]),
        );
        if (
          recorded.size !== grants.length ||
          grants.some(
            ({ path, categories }) =>
              recorded.get(path) !== canonicalJson(categories),
          )
        )
          throw new OrchestratorStoreError("invalid-transition");
        return { grants, denied };
      }
      const grantId = randomUUID();
      for (const { path, categories } of grants) {
        this.#run(
          `INSERT INTO task_scope_grants
           (grant_id, task_id, retries, base, candidate, digest, path, categories)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          grantId,
          taskId,
          task.retries,
          pin.base,
          pin.candidate,
          pin.digest,
          path,
          canonicalJson(categories),
        );
        this.#event(at, "task.scope-granted", "task", taskId, {
          grantId,
          ...pin,
          path,
          categories,
        });
        for (const category of categories)
          this.#event(at, "policy.gray-allowed", "task", taskId, {
            grantId,
            category,
            reason: scopeGrowthReasons[category],
            subject: { kind: "task", id: taskId },
            paths: [path],
            digest: pin.digest,
          });
      }
      return { grantId, grants, denied };
    });
  }

  finishScopeGrant(taskId: string, grantId: string, journaled: boolean) {
    this.#write((at) => {
      const task = required(this.#task(taskId));
      const { changes } = this.#db
        .query(
          `UPDATE task_scope_grants SET journaled = ?, revoked = ?
         WHERE task_id = ? AND retries = ? AND grant_id = ? AND journaled = 0 AND revoked = 0`,
        )
        .run(
          Number(journaled),
          Number(!journaled),
          taskId,
          task.retries,
          grantId,
        );
      if (!changes) throw new OrchestratorStoreError("invalid-transition");
      if (!journaled)
        this.#event(at, "task.scope-grant-revoked", "task", taskId, {
          grantId,
          reason: "journal-failed",
        });
    });
  }

  #taskImplementing(
    task: Pick<TaskRow, "id" | "status" | "goalId">,
    options?: { v2: true },
  ) {
    if (!options?.v2) return task.status === "running";
    const stage = v2Task(this.#db, task.id);
    return (
      task.status === "registered" &&
      stage?.stage === "implement" &&
      stage.holdReason === null &&
      goalWorkflow(this.#db, task.goalId) === "v2" &&
      this.#goal(task.goalId)?.status === "active"
    );
  }

  #assertIntegrationProposal(
    task: ReturnType<typeof taskRecord>,
    content: IntegrationContent,
    evidence?: ScopeIntegrationEvidence,
  ) {
    if (goalWorkflow(this.#db, task.goalId) === "v2")
      throw new OrchestratorStoreError("workflow-v2");
    const changedPaths =
      evidence?.changes.map(({ path }) => path) ?? content.changedPaths;
    if (
      changedPaths.length !== content.changedPaths.length ||
      changedPaths.some((path, index) => path !== content.changedPaths[index])
    )
      throw new OrchestratorStoreError("invalid-transition");
    const grantedPaths = changedPaths.filter(
      (path) => !allowsPath(task.content.paths, path),
    );
    if (!grantedPaths.length && !evidence) return grantedPaths;
    const grants = new Map(
      this.#scopeGrants(task.id, task.retries, content)
        .filter(({ grantId }) => !evidence || evidence.journaled.has(grantId))
        .map((row) => [row.path, row]),
    );
    if (grantedPaths.some((path) => !grants.has(path)))
      throw new OrchestratorStoreError("invalid-transition");
    if (evidence) {
      const current = this.#classifyScopeCandidate(
        task,
        content,
        evidence.changes,
        evidence.facts,
        evidence.diffSize,
      );
      if (
        current.denied.length ||
        current.grants.some(({ path, categories }) =>
          categories.some(
            (category) =>
              !(JSON.parse(grants.get(path)!.categories) as string[]).includes(
                category,
              ),
          ),
        )
      )
        throw new OrchestratorStoreError("approval-forbidden");
    }
    return grantedPaths;
  }

  #withScopePaths<T extends IntegrationContent>(
    task: ReturnType<typeof taskRecord>,
    input: T,
  ): T {
    const grantedPaths = this.#assertIntegrationProposal(task, input);
    const content = { ...input };
    if (grantedPaths.length) return { ...content, grantedPaths };
    delete (content as { grantedPaths?: readonly string[] }).grantedPaths;
    return content;
  }

  #checkReviewedCandidate(
    task: ReturnType<typeof taskRecord>,
    content: IntegrationContent,
    executionId: string,
  ) {
    const execution = required(this.#execution(executionId));
    this.#activeGoal(task.goalId);
    const result = execution.resultJson
      ? JSON.parse(execution.resultJson)
      : null;
    if (
      task.status !== "running" ||
      task.goalId !== content.goalId ||
      execution.taskId !== task.id ||
      execution.actor !== "Reviewer" ||
      execution.mode !== "review" ||
      execution.status !== "succeeded" ||
      result?.review !== "pass" ||
      result.pin?.base !== content.base ||
      result.pin?.candidate !== content.candidate ||
      result.pin?.digest !== content.digest
    )
      throw new OrchestratorStoreError("invalid-transition");
  }

  #checkHostCheckIntegrationAnswer(
    content: HostCheckContent,
    acknowledgeProtected: readonly string[],
  ) {
    const paths = content.hostCheck.protectedPaths;
    if (
      content.verified !== true ||
      content.symlinks === undefined ||
      content.symlinks.some((path) => !paths.includes(path))
    )
      throw new OrchestratorStoreError("approval-forbidden");
    this.#assertProtectedAcknowledgement(paths, acknowledgeProtected);
  }

  #assertProtectedAcknowledgement(
    paths: readonly string[],
    acknowledgement: readonly string[],
  ) {
    const covered = new Set(acknowledgement);
    if (
      acknowledgement.length !== paths.length ||
      covered.size !== paths.length ||
      paths.some((path) => !covered.has(path))
    )
      throw new OrchestratorStoreError("approval-forbidden");
  }

  #openHostCheck(at: string, content: HostCheckContent, executionId: string) {
    const row = this.#newProposal(
      "host-check",
      content,
      { kind: "host" },
      "pending",
      at,
    );
    const { taskId, goalId, hostCheck } = content;
    this.#event(
      at,
      "proposal.created",
      "proposal",
      row.id,
      {
        kind: "host-check",
        gate: "host-check",
        ...hostCheckPolicy,
        digest: row.digest,
        taskId,
        goalId,
      },
      { executionId },
    );
    this.#event(
      at,
      "host-check.opened",
      "task",
      taskId,
      {
        proposalId: row.id,
        digest: hostCheck.digest,
      },
      { executionId },
    );
    this.#setTaskStatus(
      taskId,
      "awaiting-host-check",
      "host-check-awaiting-approval",
      at,
    );
    this.#carryOverHostCheck(at, row.id, content);
    return row.id;
  }

  hostCheckCarryOverSource(taskId: string, base: string) {
    return this.#read(() => this.#hostCheckCarryOverSource(taskId, base));
  }

  #hostCheckCarryOverSource(taskId: string, base: string) {
    // Worker revisions leave task.retried untouched. A clear also requires
    // a new human answer, even if a later refresh replaces the pending gate.
    const candidates = this.#db
      .query<{ id: string }>(
        `
      SELECT p.id FROM proposals p
      JOIN tasks t ON t.id = json_extract(p.content_json, '$.taskId')
      JOIN approvals a ON a.proposal_id = p.id
      WHERE p.kind = 'host-check' AND t.id = ?1
        AND json_extract(p.content_json, '$.goalId') = t.goal_id
        AND json_extract(p.content_json, '$.base') = ?2
        AND a.gate = 'host-check' AND a.decision = 'approve'
        AND NOT EXISTS (SELECT 1 FROM host_check_carry_overs c WHERE c.proposal_id = p.id)
        AND NOT EXISTS (
          SELECT 1 FROM events granted
          WHERE granted.subject_kind = 'task' AND granted.subject_id = t.id
            AND granted.kind = 'task.scope-granted'
            AND granted.rowid > coalesce((
              SELECT answered.rowid FROM events answered
              WHERE answered.subject_kind = 'task' AND answered.subject_id = t.id
                AND answered.kind = 'host-check.answered'
                AND json_extract(answered.data, '$.approvalId') = a.id
            ), 0)
        )
        AND EXISTS (
          SELECT 1 FROM events opened
          WHERE opened.subject_kind = 'task' AND opened.subject_id = t.id
            AND opened.kind = 'host-check.opened'
            AND json_extract(opened.data, '$.proposalId') = p.id
            AND opened.rowid > coalesce((
              SELECT max(boundary.rowid) FROM events boundary
              WHERE boundary.subject_kind = 'task' AND boundary.subject_id = t.id
                AND boundary.kind IN ('task.retried', 'host-check.cleared')
            ), 0)
        )
        AND NOT EXISTS (
          SELECT 1 FROM host_check_runs r WHERE r.proposal_id = p.id
            AND r.status IN ('tampered', 'host-fault', 'interrupted', 'cleared')
        )
        AND NOT EXISTS (
          SELECT 1 FROM host_check_carry_overs c
          JOIN host_check_runs r ON r.proposal_id = c.proposal_id
          WHERE c.source_proposal_id = p.id
            AND r.status IN ('tampered', 'host-fault', 'interrupted', 'cleared')
        )
      ORDER BY p.rowid DESC
    `,
      )
      .all(taskId, base);
    for (const { id } of candidates) {
      const proposal = this.#hostCheckSourceProposal(id);
      if (!proposal) continue;
      const direct = this.#directHostCheckApproval(proposal);
      if (!direct) continue;
      return {
        proposalId: id,
        approvalId: direct.approval.id,
        approvedAt: direct.approval.at,
        approver: direct.approver,
        candidate: proposal.content.candidate,
        checks: proposal.content.hostCheck.checks,
      };
    }
  }

  #carryOverHostCheck(at: string, id: string, content: HostCheckContent) {
    const { taskId, goalId, base, hostCheck } = content;
    const task = this.#task(taskId);
    if (
      task?.status !== "awaiting-host-check" ||
      task.goalId !== goalId ||
      this.#goal(goalId)?.status !== "active" ||
      !hostCheck.carryOverDiff
    )
      return;
    const source = this.#hostCheckCarryOverSource(taskId, base);
    if (!source || !matchesHostCheckCarryOver(hostCheck, source)) return;
    const checks = hostCheck.checks.map(
      ({ name, declarationDigest, carryOver }) => ({
        name,
        declarationDigest,
        pathsDigest: carryOver!.pathsDigest,
        executableSha256: carryOver!.executableSha256,
      }),
    );
    this.#event(at, "host-check.carried-over", "task", taskId, {
      proposalId: id,
      sourceProposalId: source.proposalId,
      sourceApprovalId: source.approvalId,
      approvedAt: source.approvedAt,
      approver: source.approver,
      digest: hostCheck.digest,
      checks,
      ...hostCheck.carryOverDiff,
    });
    this.#run(
      "INSERT INTO host_check_carry_overs VALUES (?, ?, ?, ?, ?)",
      id,
      source.proposalId,
      source.approvalId,
      hostCheck.digest,
      at,
    );
    this.#run(
      "UPDATE proposals SET status = 'approved', decided_at = ? WHERE id = ?",
      at,
      id,
    );
    this.#setTaskStatus(
      taskId,
      "awaiting-host-check",
      "host-check-approved-pending-run",
      at,
    );
  }

  hostCheckCarryOverEvents(taskId: string) {
    return this.#read(() =>
      this.#db
        .query<{ data: string }>(
          `
      SELECT data FROM events WHERE subject_kind = 'task' AND subject_id = ?
        AND kind = 'host-check.carried-over' ORDER BY rowid DESC
    `,
        )
        .all(taskId)
        .flatMap(({ data }) => {
          try {
            return [parseHostCheckCarryOverEvent(data)];
          } catch {
            return [];
          }
        }),
    );
  }

  #hostCheckVerification(
    taskId: string,
    pin: Pick<IntegrationContent, "base" | "candidate" | "digest">,
  ) {
    return this.#db
      .query<{ archive: string | null }>(
        `
      SELECT json_extract(result_json, '$.environmentArchiveDigest') AS archive
      FROM executions WHERE task_id = ? AND mode = 'verification'
        AND status = 'succeeded' AND json_extract(result_json, '$.pin.base') = ?
        AND json_extract(result_json, '$.pin.candidate') = ?
        AND json_extract(result_json, '$.pin.digest') = ?
      ORDER BY rowid DESC LIMIT 1
    `,
      )
      .get(taskId, pin.base, pin.candidate, pin.digest);
  }

  hostCheckVerificationArchive(
    taskId: string,
    pin: Pick<IntegrationContent, "base" | "candidate" | "digest">,
  ) {
    return this.#read(() => this.#hostCheckVerification(taskId, pin)?.archive);
  }

  #checkVerifiedHostCheckCandidate(
    task: ReturnType<typeof taskRecord>,
    content: IntegrationContent,
    executionId: string,
  ) {
    this.#checkReviewedCandidate(task, content, executionId);
    if (
      content.verified !== true ||
      !this.#hostCheckVerification(task.id, content)
    )
      throw new OrchestratorStoreError("invalid-transition");
  }

  proposeHostCheck(value: HostCheckContent, reviewedBy: string) {
    const input = validateHostCheckContent(value);
    const executionId = identifier(reviewedBy);
    return this.#write((at) => {
      const task = taskRecord(required(this.#task(input.taskId)));
      const content = this.#withScopePaths(task, { ...input, taskId: task.id });
      this.#checkVerifiedHostCheckCandidate(task, content, executionId);
      return this.#openHostCheck(at, content, executionId);
    });
  }

  waitForHostCheckInputs(value: IntegrationContent, reviewedBy: string) {
    const input = validateIntegrationContent(value);
    const executionId = identifier(reviewedBy);
    this.#write((at) => {
      const task = taskRecord(required(this.#task(input.taskId)));
      const content = this.#withScopePaths(task, { ...input, taskId: task.id });
      this.#checkVerifiedHostCheckCandidate(task, content, executionId);
      this.#run(
        "INSERT INTO host_check_inputs VALUES (?, ?, ?)",
        task.id,
        executionId,
        canonicalJson(content),
      );
      this.#setTaskStatus(
        task.id,
        "awaiting-host-check",
        "approval-inputs-unavailable",
        at,
      );
      this.#noteUnavailableHostCheckInputs(at, task.id);
    });
  }

  waitingHostCheckInputs() {
    return this.#read(() =>
      this.#db
        .query<{ executionId: string; contentJson: string }>(
          `
        SELECT h.execution_id AS executionId, h.content_json AS contentJson
        FROM host_check_inputs h JOIN tasks t ON h.task_id = t.id JOIN goals g ON t.goal_id = g.id
        WHERE t.status = 'awaiting-host-check' AND g.status = 'active' ORDER BY h.rowid
      `,
        )
        .all()
        .map(({ executionId, contentJson }) => ({
          executionId,
          content: validateIntegrationContent(JSON.parse(contentJson)),
        })),
    );
  }

  resolveHostCheckInputs(
    taskId: string,
    executionId: string,
    outcome: HostCheckContent["hostCheck"] | HostCheckLapseReason,
  ) {
    this.#write((at) => {
      const waiting = this.#db
        .query<{ contentJson: string }>(
          `
        SELECT content_json AS contentJson FROM host_check_inputs WHERE task_id = ? AND execution_id = ?
      `,
        )
        .get(taskId, executionId);
      if (!waiting) return;
      const task = required(this.#task(taskId));
      if (
        task.status !== "awaiting-host-check" ||
        this.#goal(task.goalId)?.status !== "active"
      )
        return;
      if (typeof outcome === "string") {
        if (!this.#requeueTask(task, at))
          this.#setTaskStatus(taskId, "failed", outcome, at);
      } else {
        const content = validateHostCheckContent({
          ...JSON.parse(waiting.contentJson),
          hostCheck: outcome,
        });
        this.#run("DELETE FROM host_check_inputs WHERE task_id = ?", taskId);
        this.#openHostCheck(at, content, executionId);
      }
    });
  }

  recordHostCheckSkip(
    taskId: string,
    checks: string[],
    changedPaths: readonly string[],
  ) {
    this.#write((at) => {
      const data = { checks, reason: "no-trigger" };
      let paths: string[] = [];
      let bytes = Buffer.byteLength(
        canonicalJson({ ...data, changedPaths: [] }),
      );
      const overhead = bytes;
      for (const path of changedPaths) {
        const size = Buffer.byteLength(JSON.stringify(path)) + 1;
        if (bytes + size > hostCheckSkipLimit && paths.length) {
          this.#event(at, "host-check.skipped", "task", taskId, {
            ...data,
            changedPaths: paths,
          });
          paths = [];
          bytes = overhead;
        }
        paths.push(path);
        bytes += size;
      }
      this.#event(at, "host-check.skipped", "task", taskId, {
        ...data,
        changedPaths: paths,
      });
    });
  }

  activeHostCheckGates() {
    return this.#read(() =>
      this.#db
        .query<ProposalRow>(
          `
        SELECT ${proposalColumns} FROM proposals WHERE kind = 'host-check'
          AND status IN ('pending', 'approved') AND EXISTS (
            SELECT 1 FROM tasks t JOIN goals g ON g.id = t.goal_id
            WHERE t.id = json_extract(proposals.content_json, '$.taskId')
              AND t.status = 'awaiting-host-check' AND g.status = 'active'
          ) ORDER BY rowid
      `,
        )
        .all()
        .map(proposalRecord)
        .filter(
          (
            row,
          ): row is Extract<
            ReturnType<typeof proposalRecord>,
            { kind: "host-check" }
          > =>
            row.kind === "host-check" &&
            this.#latestOpenHostCheckId(row.content.taskId) === row.id,
        ),
    );
  }

  hasApprovedHostCheck() {
    return this.#read(
      () =>
        !!this.#db
          .query(
            `
      SELECT 1 FROM proposals p JOIN tasks t ON t.id = json_extract(p.content_json, '$.taskId')
      JOIN goals g ON t.goal_id = g.id WHERE p.kind = 'host-check' AND p.status = 'approved'
        AND t.status = 'awaiting-host-check' AND g.status = 'active' LIMIT 1
    `,
          )
          .get(),
    );
  }

  #latestOpenHostCheckId(taskId: string) {
    return this.#db
      .query<{ id: string }>(
        `
      SELECT id FROM proposals WHERE kind = 'host-check' AND status IN ('pending', 'approved')
        AND json_extract(content_json, '$.taskId') = ? ORDER BY rowid DESC LIMIT 1
    `,
      )
      .get(taskId)?.id;
  }

  #noteUnavailableHostCheckInputs(
    at: string,
    taskId: string,
    proposalId?: string,
  ) {
    this.#event(at, "host-check.inputs-unavailable", "task", taskId, {
      reason: "approval-inputs-unavailable",
      ...(proposalId && { proposalId }),
    });
  }

  noteUnavailableHostCheckInputs(
    taskId: string,
    reference: { id: string } | { executionId: string },
  ) {
    this.#write((at) => {
      if (this.#task(taskId)?.status !== "awaiting-host-check") return;
      if ("id" in reference) {
        if (this.#latestOpenHostCheckId(taskId) === reference.id)
          this.#noteUnavailableHostCheckInputs(at, taskId, reference.id);
      } else if (
        this.#db
          .query(
            "SELECT 1 FROM host_check_inputs WHERE task_id = ? AND execution_id = ?",
          )
          .get(taskId, reference.executionId)
      ) {
        this.#noteUnavailableHostCheckInputs(at, taskId);
      }
    });
  }

  lapseHostCheck(
    id: string,
    reason: HostCheckLapseReason,
    replacement?: HostCheckContent["hostCheck"],
  ) {
    return this.#write((at) => {
      const row = this.#proposal(id);
      if (!row || (row.status !== "pending" && row.status !== "approved"))
        return;
      const proposal = proposalRecord(row);
      if (proposal.kind !== "host-check") return;
      const { content } = proposal;
      const task = required(this.#task(content.taskId));
      if (
        task.status !== "awaiting-host-check" ||
        this.#goal(task.goalId)?.status !== "active" ||
        this.#latestOpenHostCheckId(task.id) !== id
      )
        return;
      this.#run(
        "UPDATE proposals SET status = 'lapsed', decided_at = coalesce(decided_at, ?) WHERE id = ?",
        at,
        id,
      );
      this.#db
        .query(
          "UPDATE host_check_runs SET status = 'lapsed' WHERE proposal_id = ? AND status = 'running'",
        )
        .run(id);
      this.#event(at, "host-check.lapsed", "task", task.id, {
        proposalId: id,
        digest: content.hostCheck.digest,
        reason,
      });
      if (replacement) {
        const { executionId } = required(this.#integrationReview(id));
        this.#openHostCheck(
          at,
          validateHostCheckContent({ ...content, hostCheck: replacement }),
          executionId,
        );
      } else if (!this.#requeueTask(task, at)) {
        this.#setTaskStatus(task.id, "failed", reason, at);
      }
    });
  }

  proposeIntegration(
    value: IntegrationContent,
    reviewedBy: string,
    diffSize?: DiffSize,
  ) {
    const input = validateIntegrationContent(value);
    const executionId = identifier(reviewedBy);
    if (diffSize !== undefined) {
      integer(
        diffSize.changedFiles,
        input.changedPaths.length,
        input.changedPaths.length,
      );
      if (diffSize.changedLines !== null)
        integer(diffSize.changedLines, 0, Number.MAX_SAFE_INTEGER);
    }
    return this.#writeWithReview([input], (at) => {
      const task = taskRecord(required(this.#task(input.taskId)));
      const content = this.#withScopePaths(task, { ...input, taskId: task.id });
      this.#checkReviewedCandidate(task, content, executionId);
      return this.#openIntegration(at, content, executionId, diffSize);
    });
  }

  #openIntegration(
    at: string,
    content: IntegrationContent,
    executionId: string,
    diffSize?: DiffSize,
    hostCheck?: HostCheckContent["hostCheck"],
  ) {
    const task = required(this.#task(content.taskId));
    const row = this.#newProposal(
      "integration",
      content,
      { kind: "host" },
      "pending",
      at,
    );
    this.#run(
      "INSERT INTO integration_policy_facts VALUES (?, ?, ?)",
      row.id,
      content.changedPaths.length,
      diffSize?.changedLines ?? null,
    );
    const protectedPaths = this.#readIntegrationProtectedPaths?.() ?? [];
    const checkedPaths = new Set(hostCheck?.protectedPaths);
    const goal = this.#activeGoal(task.goalId);
    const protectedOutside = content.changedPaths.filter(
      (path) =>
        !allowsPath(goal.scope.paths, path) &&
        (checkedPaths.has(path) || matchesTreePaths(path, protectedPaths)),
    );
    if (protectedOutside.length)
      this.#event(at, "proposal.integration-protected", "proposal", row.id, {
        paths: protectedOutside,
        digest: row.digest,
      });
    const {
      gate,
      loosening: _loosening,
      humanReviewPaths,
      ...policy
    } = this.#proposalGate(proposalRecord(row), "authorization");
    this.#event(
      at,
      "proposal.created",
      "proposal",
      row.id,
      {
        kind: "integration",
        gate,
        ...policy,
        ...(humanReviewPaths?.length && {
          reason: humanReviewReason,
          ...this.#humanReviewEvidence(
            at,
            "proposal",
            row.id,
            humanReviewPaths,
          ),
        }),
        digest: row.digest,
        taskId: task.id,
        goalId: task.goalId,
        ...(hostCheck && { hostCheckDigest: hostCheck.digest }),
      },
      { executionId },
    );
    this.#setTaskStatus(task.id, "awaiting-integration", null, at);
    return this.getProposalDetails(row.id)!;
  }

  v2HostCheckRequest(taskId: string) {
    return this.workflowRead((db) => {
      const state = v2Task(db, this.#taskId(identifier(taskId)));
      return state ? readV2HostCheckRequest(db, state) : null;
    });
  }

  answerV2HostCheck(
    taskId: string,
    revision: number,
    input: V2HostCheckAnswer,
  ) {
    if (input.origin !== "operator-ui")
      throw new OrchestratorStoreError("approval-forbidden");
    if (
      (input.decision !== "approve" && input.decision !== "reject") ||
      typeof input.acknowledgeExposure !== "boolean" ||
      (input.decision === "approve" && input.acknowledgeExposure !== true)
    )
      throw new OrchestratorStoreError("invalid-params");
    return this.workflowWrite((db, audit) => {
      this.#assertNoRunningV2HostCheck();
      const task = taskRecord(
        required(this.#task(this.#taskId(identifier(taskId)))),
      );
      this.#assertGoalNotDiscarding(task.goalId);
      const state = v2Task(db, task.id);
      if (
        !state ||
        state.revision !== revision ||
        this.#hostCheckJob() ||
        this.#goal(state.goalId)?.status !== "active"
      )
        throw new OrchestratorStoreError("invalid-transition");
      const request = readV2HostCheckRequest(db, state);
      if (
        !request ||
        (input.decision === "approve" && request.previousPinUnavailable) ||
        !matchesCheckApprovalBinding(request.binding, input.binding) ||
        this.#v2ReviewRulesVersion() !== request.binding.reviewRuleVersion ||
        input.digest !== request.pin.digest ||
        input.pin.digest !== request.pin.digest
      )
        throw new OrchestratorStoreError("stale-digest");
      const { revision: _revision, ...evidence } = request;
      recordV2HostCheckDecision(
        audit,
        state,
        evidence,
        input.decision,
        input.acknowledgeExposure === true,
      );
      const result = decide(
        { ...state, holdReason: null },
        {
          type:
            input.decision === "approve" ? "check-approved" : "check-failed",
        },
        task.content.budgets,
      );
      if (input.decision === "reject")
        saveV2CheckEvidence(db, state.taskId, state.revision + 1, "feedback", {
          candidate: state.candidateCommit,
          digest: state.candidateDigest,
          notes: "The operator rejected host Check approval.",
        });
      return transitionV2Task(db, audit, state.taskId, state.revision, {
        stage: result.stage,
        holdReason: result.hold ?? null,
        reason:
          input.decision === "approve"
            ? "approve-host-check"
            : "reject-host-check",
        roundTrips: state.roundTrips + result.roundTripDelta,
      });
    });
  }

  v2HostCheckAuthorization(
    state: V2Task,
    binding: CheckApprovalBinding,
    pin: HostCheckContent["hostCheck"],
  ) {
    return this.workflowRead((db) =>
      matchesV2HostCheckState(v2Task(db, state.taskId), state) &&
      !this.#hostCheckJob() &&
      this.#goal(state.goalId)?.status === "active" &&
      this.#v2ReviewRulesVersion() === binding.reviewRuleVersion
        ? v2HostCheckAuthorization(db, state, binding, pin)
        : undefined,
    );
  }

  v2HostCheckCarryOverSource(state: V2Task, binding: CheckApprovalBinding) {
    return this.workflowRead((db) =>
      v2HostCheckCarryOverSource(db, state, binding),
    );
  }

  beginV2HostCheck(
    state: V2Task,
    binding: CheckApprovalBinding,
    pin: HostCheckContent["hostCheck"],
    run: CheckRunStart,
    options: V2HostCheckStart,
  ) {
    return this.workflowWrite((db, audit) => {
      this.#assertGoalNotDiscarding(state.goalId);
      if (
        !matchesV2HostCheckState(v2Task(db, state.taskId), state) ||
        this.#goal(state.goalId)?.status !== "active" ||
        this.#v2ReviewRulesVersion() !== binding.reviewRuleVersion
      )
        throw new OrchestratorStoreError("stale-task-stage");
      const current = this.#hostCheckJob();
      if (current && options.index === 0)
        throw new OrchestratorStoreError("session-busy");
      const runId = startV2HostCheck(
        db,
        audit,
        state,
        binding,
        pin,
        run,
        options,
        current && "workflow" in current ? current : undefined,
      );
      if (!runId) throw new OrchestratorStoreError("approval-forbidden");
      return runId;
    });
  }

  finishV2HostCheck(
    state: V2Task,
    runId: string,
    outcome: HostCheckOutcome,
    tampered: boolean,
    options: V2HostCheckFinish,
  ) {
    return this.workflowWrite((db, audit) => {
      const current = this.#hostCheckJob();
      if (
        !current ||
        !("workflow" in current) ||
        current.status !== "running" ||
        current.runId !== runId ||
        current.taskId !== state.taskId ||
        current.revision !== state.revision ||
        current.pid !== process.pid
      )
        throw new OrchestratorStoreError("invalid-transition");
      const result = finishV2HostCheck(
        db,
        audit,
        current,
        outcome,
        tampered,
        options,
      );
      if (!result) throw new OrchestratorStoreError("invalid-transition");
      return result.blockedReason;
    });
  }

  lapseV2HostChecks(state: V2Task, batchId: string) {
    return this.workflowWrite((db, audit) => {
      const current = this.#hostCheckJob();
      if (
        !current ||
        !("workflow" in current) ||
        current.status !== "running" ||
        current.proposalId !== batchId ||
        current.taskId !== state.taskId ||
        current.revision !== state.revision ||
        current.pid !== process.pid ||
        !lapseV2HostChecks(db, audit, current)
      )
        throw new OrchestratorStoreError("invalid-transition");
    });
  }

  interruptV2HostChecks(state: V2Task, batchId: string) {
    // A finish audit failure quarantines normal writes. Allow this one
    // transaction to record the interruption without lifting quarantine.
    return this.#write(
      (at) => {
        const job = this.#hostCheckJob();
        if (
          job &&
          "workflow" in job &&
          job.status === "running" &&
          job.proposalId === batchId &&
          job.taskId === state.taskId &&
          job.pid === process.pid
        )
          interruptV2HostCheck(this.#db, this.#workflowAudit(at), job);
      },
      false,
      true,
    );
  }

  v2HostCheckTamperDigest(taskId: string) {
    return this.workflowRead((db) =>
      db
        .transaction(() =>
          contentDigest([
            this.#v2ReviewRulesVersion(),
            db.query("SELECT * FROM delegation_rules ORDER BY id").all(),
            db
              .query(
                "SELECT * FROM project_instruction_versions ORDER BY version",
              )
              .all(),
            db.query("SELECT * FROM project_policy ORDER BY id").all(),
            db.query("SELECT * FROM task_policy ORDER BY task_id").all(),
            db.query("SELECT * FROM goal_policy ORDER BY goal_id, gate").all(),
            db.query("SELECT * FROM scope_growth_project ORDER BY id").all(),
            db.query("SELECT * FROM scope_growth_goals ORDER BY goal_id").all(),
            db
              .query(
                "SELECT * FROM scope_growth_goal_bindings ORDER BY goal_id, gate",
              )
              .all(),
            db
              .query(
                "SELECT * FROM integration_policy_facts ORDER BY proposal_id",
              )
              .all(),
            db
              .query("SELECT * FROM host_check_runs ORDER BY proposal_id")
              .all(),
            db
              .query(
                "SELECT * FROM host_check_carry_overs ORDER BY proposal_id",
              )
              .all(),
            db.query("SELECT * FROM goals ORDER BY id").all(),
            db.query("SELECT * FROM tasks ORDER BY id").all(),
            db.query("SELECT * FROM goal_workflows ORDER BY goal_id").all(),
            db
              .query(
                "SELECT * FROM goal_dependency_releases ORDER BY goal_id, dependency_goal_id",
              )
              .all(),
            db.query("SELECT * FROM task_supersessions ORDER BY task_id").all(),
            db.query("SELECT * FROM task_withdrawals ORDER BY task_id").all(),
            db
              .query("SELECT * FROM task_scope_grants ORDER BY grant_id, path")
              .all(),
            db.query("SELECT * FROM proposals ORDER BY id").all(),
            db.query("SELECT * FROM approvals ORDER BY id").all(),
            db
              .query(
                "SELECT * FROM v2_check_evidence ORDER BY task_id, revision, kind",
              )
              .all(),
            db
              .query(
                "SELECT * FROM task_stages WHERE task_id <> ? ORDER BY task_id",
              )
              .all(taskId),
            db
              .query(
                `SELECT base_main_commit, candidate_commit, candidate_digest,
                   patch_id, journal_attempt, pr_number, check_digest
                 FROM task_stages WHERE task_id = ?`,
              )
              .get(taskId),
            // The batch records start before the snapshot pair and finish
            // after it. Both remain part of the authority evidence.
            db
              .query(
                `SELECT rowid, * FROM events
               WHERE kind IN ('task.status', 'task.integrated', 'task.superseded', 'task.withdrawn',
                 'task.retried', 'task.scope-granted', 'task.operator-action', 'task.checks-passed',
                 'task.ai-review-passed', 'task.rule-approval', 'task.approval-carried',
                 'task.approval-invalidated', 'task.verification-pinned', 'task.check-approval-required',
                 'task.base-updated', 'task.already-applied', 'task.already-applied-invalidated',
                 'task.scope-grant-revoked', 'check.vm-authorized',
                 'goal.registered', 'goal.status', 'goal.auto-merge-set', 'goal.dependency-released',
                 'goal.discard-authorized', 'goal.v2-held', 'proposal.created', 'human-review.paths')
                 OR kind LIKE 'goal.base-%' OR kind LIKE 'goal.boundary-hold-%' OR kind LIKE 'publish.%'
                 OR kind LIKE 'task.review-%' OR kind LIKE 'task.merge-%'
                 OR kind LIKE 'task.publish-%' OR kind LIKE 'host-check.%'
                 OR (kind = 'task.stage-changed' AND subject_id <> ?)
               ORDER BY rowid`,
              )
              .all(taskId),
            db.query("SELECT * FROM check_runs ORDER BY rowid").all(),
          ]),
        )
        .deferred(),
    );
  }

  static inspectHostCheckJob(filename: string) {
    try {
      if (!lstatSync(filename).isFile()) return null;
      const db = new Database(filename, { readonly: true, strict: true });
      try {
        if (
          !db
            .query("SELECT 1 FROM sqlite_master WHERE name = 'host_check_runs'")
            .get()
        )
          return null;
        const hasV2 = !!db
          .query("SELECT 1 FROM sqlite_master WHERE name = 'check_runs'")
          .get();
        return OrchestratorStore.#readHostCheckJob(db, hasV2);
      } finally {
        db.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new OrchestratorStoreError("read-failed");
    }
  }

  #hostCheckJob() {
    return OrchestratorStore.#readHostCheckJob(this.#db);
  }

  #assertNoRunningV2HostCheck() {
    const job = this.#hostCheckJob();
    if (job?.status === "running" && "workflow" in job)
      throw new OrchestratorStoreError("host-check-blocked");
  }

  static #readHostCheckJob(db: Connection, hasV2 = true) {
    const row = db
      .query<HostCheckRunRow & { signal: NodeJS.Signals | null }>(
        `
      SELECT h.proposal_id AS proposalId, task_id AS taskId, retries, status,
        h.check_name AS name, msb_home AS msbHome, pid,
        CASE WHEN json_extract(r.result, '$.cleanupFailed') THEN 'cleanup'
             WHEN r.result IS NOT NULL THEN coalesce(json_extract(r.result, '$.failure'), 'no-exit-status')
        END AS fault,
        json_extract(r.result, '$.signal') AS signal
      FROM host_check_runs h
      LEFT JOIN host_check_results r ON h.status = 'host-fault'
        AND r.proposal_id = h.proposal_id AND r.check_name = h.check_name
      WHERE ${activeHostCheckRun}
    `,
      )
      .get();
    if (!row) return hasV2 ? (readV2HostCheckJob(db) ?? null) : null;
    const { signal, ...job } = row;
    return { ...job, ...(signal && { signal }) };
  }

  hostCheckJob() {
    return this.#read(() => this.#hostCheckJob());
  }

  blockedHostCheck() {
    const job = this.hostCheckJob();
    if (!job || job.status === "running") return;
    const { proposalId, taskId, status, name, msbHome, fault, signal } = job;
    return {
      proposalId,
      taskId,
      status,
      name,
      msbHome,
      ...(fault && { fault }),
      ...(signal && { signal }),
    };
  }

  runningHostCheck(taskId: string) {
    return this.#read(() => {
      const job = this.#hostCheckJob();
      if (job?.status !== "running" || job.taskId !== taskId) return;
      const start = this.#db
        .query<{ at: string }>(
          `SELECT at FROM events WHERE subject_kind = 'task' AND subject_id = ?
           AND kind IN ('host-check.started', 'host-check.v2-started')
           AND json_extract(data, '$.proposalId') = ? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(taskId, job.proposalId);
      return { name: job.name, startedAt: start?.at ?? null };
    });
  }

  recoverHostCheck(tryRecoverySlot?: () => (() => void) | undefined) {
    const job = this.hostCheckJob();
    if (job?.status !== "running" || (this.#v2Runtime && !("workflow" in job)))
      return;
    const release = tryRecoverySlot?.();
    if (tryRecoverySlot && !release) return;
    try {
      const v2 = "workflow" in job;
      if (!release) {
        try {
          process.kill(job.pid, 0);
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (v2 && code === "EPERM") return;
          if (code !== "ESRCH") throw error;
        }
      }
      this.#write((at) => {
        const current = this.#hostCheckJob();
        if (
          current?.proposalId !== job.proposalId ||
          current.status !== "running"
        )
          return;
        if ("workflow" in current) {
          if (v2 && current.runId === job.runId && current.pid === job.pid)
            interruptV2HostCheck(this.#db, this.#workflowAudit(at), current);
        } else if (!v2) this.#interruptHostCheck(current, at);
      });
    } finally {
      release?.();
    }
  }

  #interruptHostCheck(job: HostCheckRunRow, at: string) {
    this.#run(
      "UPDATE host_check_runs SET status = 'interrupted' WHERE proposal_id = ?",
      job.proposalId,
    );
    this.#event(at, "host-check.finished", "task", job.taskId, {
      proposalId: job.proposalId,
      name: job.name,
      role: "host-check",
      interrupted: true,
      exitStatus: null,
      durationMs: null,
      stdoutDigest: null,
      stderrDigest: null,
    });
    if (this.#task(job.taskId)?.status === "awaiting-host-check")
      this.#setTaskStatus(job.taskId, "failed", "host-check-interrupted", at);
  }

  clearInterruptedHostCheck(id: string, origin: unknown) {
    if (origin !== "operator-ui")
      throw new OrchestratorStoreError("approval-forbidden");
    return this.#write((at) => {
      const current = this.#hostCheckJob();
      if (
        current?.proposalId !== identifier(id) ||
        current.status === "running"
      )
        throw new OrchestratorStoreError("invalid-transition");
      if (this.#v2Runtime && !("workflow" in current))
        throw new OrchestratorStoreError(workflowV1Removed);
      if ("workflow" in current) {
        clearV2HostCheck(this.#workflowAudit(at), current);
        return { id };
      }
      this.#run(
        "UPDATE host_check_runs SET status = 'cleared' WHERE proposal_id = ?",
        current.proposalId,
      );
      this.#event(at, "host-check.cleared", "task", current.taskId, {
        proposalId: id,
        origin,
        status: current.status,
        ...(current.fault && { fault: current.fault }),
      });
      if (current.status === "host-fault") {
        const task = required(this.#task(current.taskId));
        if (
          task.status === "failed" &&
          this.#goal(task.goalId)?.status === "active"
        ) {
          const proposal = proposalRecord(required(this.#proposal(id)));
          if (proposal.kind !== "host-check")
            throw new OrchestratorStoreError("invalid-transition");
          const { executionId } = required(this.#integrationReview(id));
          const {
            carryOverDiff: _diff,
            checks,
            ...hostCheck
          } = proposal.content.hostCheck;
          const reopened = validateHostCheckContent({
            ...proposal.content,
            hostCheck: {
              ...hostCheck,
              checks: checks.map(({ carryOver, ...check }) => {
                if (!carryOver) return check;
                const { since: _since, ...inputs } = carryOver;
                return { ...check, carryOver: inputs };
              }),
            },
          });
          this.#openHostCheck(at, reopened, executionId);
        }
      }
      return { id };
    });
  }

  #approvedHostCheck(id: string) {
    const proposal = proposalRecord(required(this.#proposal(id)));
    if (
      proposal.kind !== "host-check" ||
      proposal.status !== "approved" ||
      proposal.source.kind !== "host" ||
      contentDigest(proposal.content) !== proposal.digest
    )
      throw new OrchestratorStoreError("invalid-transition");
    const task = required(this.#task(proposal.content.taskId));
    if (
      task.status !== "awaiting-host-check" ||
      task.goalId !== proposal.content.goalId ||
      this.#latestOpenHostCheckId(task.id) !== id
    )
      throw new OrchestratorStoreError("invalid-transition");
    this.#activeGoal(task.goalId);
    const direct = this.#directHostCheckApproval(proposal);
    if (direct) return { proposal, task, ...direct };
    const carried = this.#hostCheckCarryOverRecord(proposal);
    const source =
      carried && this.#hostCheckCarryOverSource(task.id, proposal.content.base);
    if (
      !carried ||
      !source ||
      source.proposalId !== carried.sourceProposalId ||
      source.approvalId !== carried.sourceApprovalId ||
      !matchesHostCheckCarryOver(proposal.content.hostCheck, source)
    )
      throw new OrchestratorStoreError("invalid-transition");
    return {
      proposal,
      task,
      approval: { id: source.approvalId, combined: 0 },
      approver: source.approver,
      carriedOver: true as const,
      sourceProposalId: source.proposalId,
    };
  }

  #hostCheckCarryOverRecord(proposal: HostCheckProposal) {
    return this.#db
      .query<{ sourceProposalId: string; sourceApprovalId: string }>(
        `
      SELECT source_proposal_id AS sourceProposalId, source_approval_id AS sourceApprovalId
      FROM host_check_carry_overs WHERE proposal_id = ? AND host_check_digest = ?
    `,
      )
      .get(proposal.id, proposal.content.hostCheck.digest);
  }

  #hostCheckCarryOverProvenance(
    proposal: HostCheckProposal,
  ): HostCheckCarryOverProvenance | undefined {
    const carried = this.#hostCheckCarryOverRecord(proposal);
    if (!carried) return;
    const source = this.#hostCheckSourceProposal(carried.sourceProposalId);
    const original = source && this.#directHostCheckApproval(source);
    if (original?.approval.id === carried.sourceApprovalId)
      return {
        ...carried,
        approvedAt: original.approval.at,
        approver: original.approver,
      };
  }

  #hostCheckSourceProposal(id: string) {
    const row = this.#proposal(id);
    if (!row || row.kind !== "host-check") return;
    try {
      const proposal = proposalRecord(row);
      if (
        proposal.kind === "host-check" &&
        proposal.source.kind === "host" &&
        contentDigest(proposal.content) === proposal.digest
      )
        return proposal;
    } catch {
      // Unusable source evidence cannot authorize a carry-over.
    }
  }

  #directHostCheckApproval(proposal: HostCheckProposal) {
    const approval = this.#db
      .query<{
        id: string;
        answererJson: string;
        combined: number;
        at: string;
      }>(
        `SELECT id, answerer_json AS answererJson, integrate_on_pass AS combined, at
        FROM approvals WHERE proposal_id = ? AND digest = ?
          AND host_check_digest = ? AND decision = 'approve' AND gate = 'host-check'
          AND policy = 'human' AND policy_source = 'invariant' AND answerer_kind = 'human'
          AND NOT EXISTS (SELECT 1 FROM host_check_carry_overs WHERE proposal_id = approvals.proposal_id)`,
      )
      .get(proposal.id, proposal.digest, proposal.content.hostCheck.digest);
    if (!approval) return;
    try {
      const approver = parseAnswerer(JSON.parse(approval.answererJson));
      if (
        approver.kind === "human" &&
        approver.channel === "operator-ui" &&
        approver.delegate === undefined
      )
        return {
          approval,
          approver: { kind: approver.kind, channel: approver.channel },
        };
    } catch {
      // A malformed stored answer cannot authorize a host check.
    }
  }

  beginHostCheck(id: string, index: number, msbHome: string | null) {
    this.#write((at) => {
      const approved = this.#approvedHostCheck(id);
      const { proposal, task, approval, approver } = approved;
      const check = required(proposal.content.hostCheck.checks[index] ?? null);
      const job = this.#hostCheckJob();
      if (index === 0) {
        if (job) throw new OrchestratorStoreError("session-busy");
        this.#run(
          "INSERT INTO host_check_runs VALUES (?, ?, ?, 'running', ?, ?, ?, NULL)",
          id,
          task.id,
          task.retries,
          check.name,
          msbHome,
          process.pid,
        );
      } else {
        if (
          job?.proposalId !== id ||
          job.status !== "running" ||
          job.pid !== process.pid
        )
          throw new OrchestratorStoreError("invalid-transition");
        this.#run(
          "UPDATE host_check_runs SET check_name = ?, msb_home = ? WHERE proposal_id = ?",
          check.name,
          msbHome,
          id,
        );
      }
      this.#event(at, "host-check.started", "task", task.id, {
        proposalId: id,
        role: "host-check",
        approvalId: approval.id,
        digest: proposal.content.hostCheck.digest,
        name: check.name,
        approver,
        keychainServices: check.keychainServices,
        ...("carriedOver" in approved && {
          carriedOverFrom: approved.sourceProposalId,
        }),
      });
    });
  }

  hostCheckTamperDigest(proposalId: string, taskId: string) {
    return this.#read(() =>
      this.#db
        .transaction(() =>
          contentDigest([
            this.#db.query("SELECT * FROM delegation_rules ORDER BY id").all(),
            this.#db
              .query(
                "SELECT * FROM project_instruction_versions ORDER BY version",
              )
              .all(),
            this.#db.query("SELECT * FROM project_policy ORDER BY id").all(),
            this.#db.query("SELECT * FROM task_policy ORDER BY task_id").all(),
            this.#db
              .query("SELECT * FROM goal_policy ORDER BY goal_id, gate")
              .all(),
            this.#db
              .query(
                "SELECT * FROM integration_policy_facts ORDER BY proposal_id",
              )
              .all(),
            this.#db
              .query(
                "SELECT * FROM host_check_runs WHERE proposal_id <> ? ORDER BY proposal_id",
              )
              .all(proposalId),
            this.#db
              .query(
                `SELECT rowid, * FROM events
                WHERE kind IN ('task.integrated', 'task.superseded', 'task.withdrawn',
                  'goal.registered', 'goal.status', 'goal.auto-merge-set',
                  'goal.dependency-released',
                  'goal.base-pinned', 'goal.base-updated', 'proposal.created', 'human-review.paths')
                  OR kind LIKE 'publish.%'
                  OR (subject_kind = 'task' AND subject_id = ?1
                    AND kind IN ('host-check.carried-over', 'host-check.opened', 'host-check.cleared', 'task.retried'))
                  OR (kind IN ('host-check.passed', 'host-check.finished', 'host-check.failed')
                    AND (subject_kind <> 'task' OR subject_id <> ?1
                      OR json_extract(data, '$.proposalId') IS NOT ?2))
                ORDER BY rowid`,
              )
              .all(taskId, proposalId),
            this.#db
              .query(
                "SELECT id, planning_commit, base_commit, content_json, digest FROM goals ORDER BY id",
              )
              .all(),
            this.#db
              .query(
                "SELECT id, goal_id, proposal_id, content_json, digest FROM tasks ORDER BY id",
              )
              .all(),
            this.#db
              .query("SELECT * FROM task_supersessions ORDER BY task_id")
              .all(),
            this.#db
              .query("SELECT * FROM task_withdrawals ORDER BY task_id")
              .all(),
            this.#db
              .query(
                `SELECT * FROM proposals
                WHERE status IN ('pending', 'approved')
                  OR (kind = 'host-check' AND json_extract(content_json, '$.taskId') = ?)
                ORDER BY id`,
              )
              .all(taskId),
            this.#db
              .query(
                `SELECT a.* FROM approvals a JOIN proposals p ON p.id = a.proposal_id
        WHERE p.status IN ('pending', 'approved')
          OR (a.gate = 'host-check' AND json_extract(p.content_json, '$.taskId') = ?)
        ORDER BY a.id`,
              )
              .all(taskId),
            this.#db
              .query(
                `SELECT c.* FROM host_check_carry_overs c JOIN proposals p ON p.id = c.proposal_id
                WHERE json_extract(p.content_json, '$.taskId') = ? ORDER BY c.proposal_id`,
              )
              .all(taskId),
          ]),
        )
        .deferred(),
    );
  }

  #blockHostCheck(
    id: string,
    taskId: string,
    status: "tampered" | "host-fault",
    at: string,
  ) {
    this.#run(
      "UPDATE host_check_runs SET status = ? WHERE proposal_id = ?",
      status,
      id,
    );
    const taskStatus = this.#task(taskId)?.status;
    if (
      taskStatus === "awaiting-host-check" ||
      (status === "host-fault" && taskStatus === "registered")
    )
      this.#setTaskStatus(
        taskId,
        "failed",
        status === "tampered" ? "host-check-tampered" : "host-check-fault",
        at,
      );
  }

  recordHostCheck(
    id: string,
    outcome: HostCheckOutcome,
    tampered: boolean,
    approvalInputsChanged = false,
  ) {
    return this.#write((at) => {
      const job = required(this.#hostCheckJob());
      if (job.proposalId !== id || job.status !== "running")
        throw new OrchestratorStoreError("invalid-transition");
      const {
        exitStatus,
        signal,
        timedOut,
        durationMs,
        stdoutDigest,
        stderrDigest,
        cleanupFailed,
      } = outcome;
      const failure =
        outcome.failure ??
        (exitStatus === null && !signal && !timedOut
          ? "no-exit-status"
          : undefined);
      const hostFault =
        cleanupFailed ||
        (failure &&
          !(
            approvalInputsChanged &&
            (failure === "executable-changed" || failure === "archive-changed")
          ));
      this.#event(at, "host-check.finished", "task", job.taskId, {
        proposalId: id,
        name: job.name,
        role: "host-check",
        exitStatus,
        ...(signal && { signal }),
        timedOut,
        durationMs,
        stdoutDigest,
        stderrDigest,
        ...(failure && { failure }),
        ...(cleanupFailed && { cleanupFailed }),
        tampered,
        interrupted: false,
      });
      const result = canonicalJson(
        { ...outcome, ...(failure && { failure }), tampered },
        128 * 1024,
      );
      this.#run(
        "INSERT INTO host_check_results VALUES (?, ?, ?)",
        id,
        job.name,
        result,
      );
      if (tampered || hostFault) {
        this.#blockHostCheck(
          id,
          job.taskId,
          tampered ? "tampered" : "host-fault",
          at,
        );
        return true;
      }
      return false;
    });
  }

  finishHostChecks(
    id: string,
    failure?: "host-check-failed",
    diffSize?: DiffSize,
  ) {
    this.#writeWithReview(
      failure ? [] : this.#proposalReviewTargets(id, true),
      (at) => {
        const job = required(this.#hostCheckJob());
        if (job.proposalId !== id || job.status !== "running")
          throw new OrchestratorStoreError("invalid-transition");
        const results = this.hostCheckResults(job.taskId, id);
        if (failure) {
          const result = results.at(-1);
          if (!result || !hostCheckCanRevise(result))
            throw new OrchestratorStoreError("invalid-transition");
        }
        this.#run(
          "UPDATE host_check_runs SET status = ? WHERE proposal_id = ?",
          failure ? "failed" : "passed",
          id,
        );
        if (failure) {
          const task = this.#task(job.taskId);
          if (task?.status !== "awaiting-host-check") return;
          if (
            this.#taskWorkerAttempts(task.id) <=
            Math.min(MAX_REVISIONS, taskRecord(task).content.budgets.maxRetries)
          )
            this.#setTaskStatus(
              task.id,
              "registered",
              "host-check-revision",
              at,
            );
          else this.#setTaskStatus(task.id, "failed", failure, at);
          return;
        }
        const { proposal, task, approval, approver } =
          this.#approvedHostCheck(id);
        if (
          results.length !== proposal.content.hostCheck.checks.length ||
          results.some(
            ({
              exitStatus,
              signal,
              timedOut,
              failure,
              tampered,
              cleanupFailed,
            }) =>
              exitStatus !== 0 ||
              signal ||
              timedOut ||
              failure ||
              tampered ||
              cleanupFailed,
          )
        )
          throw new OrchestratorStoreError("invalid-transition");
        const { hostCheck, ...content } = proposal.content;
        this.#event(at, "host-check.passed", "task", task.id, {
          proposalId: id,
          digest: hostCheck.digest,
          base: content.base,
          candidate: content.candidate,
          pinDigest: content.digest,
        });
        const { executionId } = required(this.#integrationReview(id));
        const integration = this.#openIntegration(
          at,
          content,
          executionId,
          diffSize,
          hostCheck,
        );
        if (
          !approval.combined ||
          this.#goalPrBlocksChanges(task.goalId) ||
          integration.humanReviewPaths?.length
        )
          return;
        // Keep the protected-path acknowledgement for the integration gate.
        this.#run(
          "UPDATE host_check_runs SET integration_proposal_id = ? WHERE proposal_id = ?",
          integration.id,
          id,
        );
        if (
          this.#hasOutsideGoalProtectedPaths(
            content,
            this.#activeGoal(task.goalId),
            integration.id,
          )
        )
          return;
        const setting = {
          policy: "human",
          source: "invariant",
        };
        const approvalId = randomUUID();
        this.#run(
          "UPDATE proposals SET status = 'approved', decided_at = ? WHERE id = ?",
          at,
          integration.id,
        );
        this.#run(
          "INSERT INTO approvals VALUES (?, ?, 'integration', ?, 'human', 'invariant', 'human', ?, 'approve', ?, ?, ?, NULL, NULL)",
          approvalId,
          integration.id,
          integration.digest,
          canonicalJson(approver),
          at,
          canonicalJson(setting),
          canonicalJson([]),
        );
        this.#event(at, "proposal.decided", "proposal", integration.id, {
          approvalId,
          digest: integration.digest,
          gate: "integration",
          ...setting,
          decision: "approve",
          answererKind: "human",
          hostCheckApprovalId: approval.id,
        });
      },
    );
  }

  integrationHostCheckDigest(proposalId: string) {
    return this.#read(
      () =>
        this.#db
          .query<{ digest: string | null }>(
            `SELECT json_extract(data, '$.hostCheckDigest') AS digest FROM events
        WHERE kind = 'proposal.created' AND subject_kind = 'proposal' AND subject_id = ?`,
          )
          .get(proposalId)?.digest ?? null,
    );
  }

  combinedHostCheckProtectedPaths(integrationId: string) {
    return this.#read(() => {
      const row = this.#db
        .query<{ contentJson: string }>(
          `
        SELECT p.content_json AS contentJson FROM host_check_runs h JOIN proposals p ON p.id = h.proposal_id
        WHERE h.integration_proposal_id = ? AND h.status = 'passed'
      `,
        )
        .get(integrationId);
      return row
        ? validateHostCheckContent(JSON.parse(row.contentJson)).hostCheck
            .protectedPaths
        : undefined;
    });
  }

  hostCheckResults(taskId: string, proposalId?: string) {
    return this.#read(() =>
      this.#db
        .query<{ name: string; result: string }>(
          `
      SELECT check_name AS name, result FROM host_check_results
      WHERE proposal_id = coalesce(?, (SELECT proposal_id FROM host_check_runs
        WHERE task_id = ? ORDER BY rowid DESC LIMIT 1)) ORDER BY rowid
    `,
        )
        .all(proposalId ?? null, taskId)
        .map(({ name, result }) => ({
          name,
          ...(JSON.parse(result) as HostCheckOutcome & { tampered: boolean }),
        })),
    );
  }

  hasPassedHostChecks(
    taskId: string,
    content: IntegrationContent,
    digest?: string,
  ) {
    return this.#read(
      () =>
        !!this.#db
          .query(
            `
      SELECT 1 FROM events passed JOIN host_check_runs h
        ON h.proposal_id = json_extract(passed.data, '$.proposalId')
      JOIN tasks t ON t.id = h.task_id
      WHERE passed.kind = 'host-check.passed' AND passed.subject_kind = 'task'
        AND passed.subject_id = ? AND h.task_id = passed.subject_id AND h.status = 'passed'
        AND h.retries = coalesce((SELECT json_extract(data, '$.retries') FROM events
          WHERE subject_id = t.id AND kind = 'task.retried' ORDER BY rowid DESC LIMIT 1), 0)
        AND json_extract(passed.data, '$.base') = ? AND json_extract(passed.data, '$.candidate') = ?
        AND json_extract(passed.data, '$.pinDigest') = ?
        AND (? IS NULL OR json_extract(passed.data, '$.digest') = ?)
    `,
          )
          .get(
            taskId,
            content.base,
            content.candidate,
            content.digest,
            digest ?? null,
            digest ?? null,
          ),
    );
  }

  #taskWorkerAttempts(taskId: string): number {
    const latest = (kind: string) =>
      this.#db
        .query<{ row: number }>(
          "SELECT rowid AS row FROM events WHERE subject_id = ? AND kind = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(taskId, kind)?.row ?? 0;
    return required(
      this.#db
        .query<{ attempts: number }>(
          `
      SELECT count(*) AS attempts FROM events q JOIN executions e ON e.id = q.execution_id
      WHERE e.task_id = ? AND e.mode = 'task' AND e.actor = 'Executor'
        AND q.kind = 'execution.queued' AND q.rowid > ?
    `,
        )
        .get(taskId, latest("task.retried")),
    ).attempts;
  }

  #hostCheckRevisionResult(taskId: string) {
    if (this.#integrationProgress(taskId)?.code !== "host-check-revision")
      return;
    const row = this.#db
      .query<{ proposalId: string; contentJson: string }>(
        `
        SELECT h.proposal_id AS proposalId, p.content_json AS contentJson FROM host_check_runs h JOIN proposals p ON p.id = h.proposal_id
        WHERE h.task_id = ? AND h.status = 'failed' ORDER BY h.rowid DESC LIMIT 1
      `,
      )
      .get(taskId);
    const result = row && this.hostCheckResults(taskId, row.proposalId).at(-1);
    if (!row || !result) throw new OrchestratorStoreError("invalid-transition");
    return { ...row, result };
  }

  hostCheckRevision(taskId: string) {
    return this.#read(() => {
      const revision = this.#hostCheckRevisionResult(taskId);
      if (!revision || !hostCheckCanRevise(revision.result)) return;
      const { result, contentJson } = revision;
      const reason =
        result.signal && !result.timedOut
          ? `terminated by ${result.signal}`
          : "failed";
      return {
        pin: validateHostCheckContent(JSON.parse(contentJson)),
        notes: `Host check "${result.name}" ${reason}.
${result.tail}`,
        attempts: this.#taskWorkerAttempts(taskId),
      };
    });
  }

  #integrationProgress(taskId: string) {
    return this.#db
      .query<{ proposalId: string | null; code: string | null }>(
        `SELECT json_extract(data, '$.proposalId') AS proposalId, json_extract(data, '$.code') AS code
         FROM events WHERE subject_kind = 'task' AND subject_id = ? AND kind = 'task.status'
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(taskId);
  }

  #goalIntegrationInProgress(goalId: string) {
    return this.#db
      .query<{ id: string }>(
        "SELECT id FROM tasks WHERE goal_id = ? AND status = 'running'",
      )
      .all(goalId)
      .some(({ id }) => this.#integrationProgress(id)?.proposalId);
  }

  #latestIntegrationProposalId(taskId: string) {
    return this.#db
      .query<{ id: string }>(
        `SELECT id FROM proposals WHERE kind = 'integration'
       AND json_extract(content_json, '$.taskId') = ? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(taskId)?.id;
  }

  assertGoalScheduling(
    goalId: string,
    work: "schedule" | "withdraw" = "schedule",
  ) {
    this.#read(() => {
      const id = this.#goalId(identifier(goalId));
      if (work === "schedule") this.#assertGoalNotDiscarding(id);
      if (this.#goalIntegrationInProgress(id))
        throw new OrchestratorStoreError("integration-uncertain");
    });
  }

  nextApprovedIntegration(excluded?: ReadonlySet<string>) {
    return this.#read(() => {
      const rows = this.#db
        .query<{ id: string; goalId: string; taskId: string }>(
          `SELECT proposals.id, tasks.id AS taskId, tasks.goal_id AS goalId FROM proposals
         JOIN tasks ON tasks.id = json_extract(proposals.content_json, '$.taskId')
         JOIN goals ON goals.id = tasks.goal_id
         WHERE proposals.kind = 'integration' AND proposals.status = 'approved'
           AND tasks.status = 'awaiting-integration' AND goals.status = 'active'
         ORDER BY proposals.rowid`,
        )
        .all();
      return rows.find(
        ({ goalId, taskId, id }) =>
          !excluded?.has(id) &&
          !this.#goalPrBlocksChanges(goalId) &&
          this.#latestIntegrationProposalId(taskId) === id &&
          !this.#goalIntegrationInProgress(goalId),
      )?.id;
    });
  }

  #approvedIntegration(id: string) {
    if (this.#hostCheckJob()) throw new OrchestratorStoreError("session-busy");
    const proposal = proposalRecord(required(this.#proposal(id)));
    if (proposal.kind !== "integration" || proposal.status !== "approved")
      throw new OrchestratorStoreError("invalid-transition");
    this.#assertGoalPrAllowsChanges(proposal.content.goalId);
    this.#checkIntegrationTask(proposal.content, proposal.id);
    this.assertGoalScheduling(proposal.content.goalId);
    const { approval, answerer, humanReviewPaths } =
      this.#integrationApproval(proposal);
    const task = taskRecord(required(this.#task(proposal.content.taskId)));
    if (!this.#ownsGoalBranch(task.goalId))
      throw new OrchestratorStoreError("context-mismatch");
    return {
      proposal,
      task,
      approvalId: approval.id,
      answerer,
      humanReviewPaths,
    };
  }

  #integrationApproval(
    proposal: Extract<
      ReturnType<typeof proposalRecord>,
      { kind: "integration" }
    >,
  ) {
    const approval = this.#db
      .query<{
        id: string;
        digest: string;
        answererJson: string;
        answererKind: Answerer["kind"];
        policy: ApprovalPolicy["policy"];
        decision: Decision;
        gate: Gate;
        detailsJson: string | null;
      }>(
        "SELECT id, digest, policy_details_json AS detailsJson, answerer_json AS answererJson, answerer_kind AS answererKind, policy, decision, gate FROM approvals WHERE proposal_id = ?",
      )
      .get(proposal.id);
    if (
      approval?.decision !== "approve" ||
      approval.gate !== "integration" ||
      approval.digest !== proposal.digest ||
      contentDigest(proposal.content) !== proposal.digest
    )
      throw new OrchestratorStoreError("stale-digest");
    const answerer = parseAnswerer(JSON.parse(approval.answererJson));
    if (
      answerer.kind !== approval.answererKind ||
      ((answerer.kind !== "human" || answerer.delegate !== undefined) &&
        this.#hasOutsideGoalProtectedPaths(
          proposal.content,
          this.#activeGoal(proposal.content.goalId),
          proposal.id,
        )) ||
      (answerer.kind === "agent" &&
        (approval.policy !== "agent" ||
          proposalAnswerRequirements(proposal, "agent", [])
            .humanAnswerRequired))
    )
      throw new OrchestratorStoreError("approval-forbidden");
    const humanReviewPaths = this.#proposalHumanReviewPaths(proposal, true);
    if (humanReviewPaths.length) {
      if (
        answerer.kind !== "human" ||
        answerer.channel !== "operator-ui" ||
        answerer.delegate !== undefined
      )
        throw new OrchestratorStoreError("human-review-required");
      const approvedPaths = approval.detailsJson
        ? (JSON.parse(approval.detailsJson) as EffectivePolicy).humanReviewPaths
        : undefined;
      const covered = new Set(approvedPaths);
      if (humanReviewPaths.some((path) => !covered.has(path)))
        throw new OrchestratorStoreError("human-review-required");
    }
    return { approval, answerer, humanReviewPaths };
  }

  assertIntegrationAuthorization(
    id: string,
    approvalId: string,
    evidence?: ScopeIntegrationEvidence,
  ) {
    this.#read(() =>
      this.#withHumanReview(this.#proposalReviewTargets(id), () =>
        this.#db
          .transaction(() => {
            if (this.#hostCheckJob())
              throw new OrchestratorStoreError("session-busy");
            const proposal = proposalRecord(required(this.#proposal(id)));
            if (
              proposal.kind !== "integration" ||
              proposal.status !== "approved"
            )
              throw new OrchestratorStoreError("invalid-transition");
            const task = required(this.#task(proposal.content.taskId));
            if (
              task.status !== "running" ||
              this.#integrationProgress(task.id)?.proposalId !== id
            )
              throw new OrchestratorStoreError("invalid-transition");
            this.#activeGoal(task.goalId);
            this.#assertGoalPrAllowsChanges(task.goalId);
            const grantedPaths = this.#assertIntegrationProposal(
              taskRecord(task),
              proposal.content,
              evidence,
            );
            if (grantedPaths.length && !evidence)
              throw new OrchestratorStoreError("invalid-transition");
            if (this.#integrationApproval(proposal).approval.id !== approvalId)
              throw new OrchestratorStoreError("stale-digest");
          })
          .deferred(),
      ),
    );
  }

  approvedIntegration(id: string) {
    return this.#read(() =>
      this.#withHumanReview(this.#proposalReviewTargets(id), () =>
        this.#db.transaction(() => this.#approvedIntegration(id)).deferred(),
      ),
    );
  }

  requireHostCheckForIntegration(
    id: string,
    replacement?: HostCheckContent["hostCheck"],
  ) {
    this.#writeWithReview(this.#proposalReviewTargets(id), (at) => {
      const { proposal } = this.#approvedIntegration(id);
      const task = required(this.#task(proposal.content.taskId));
      const reason = "host-check-required";
      this.#run("UPDATE proposals SET status = 'lapsed' WHERE id = ?", id);
      this.#event(at, "proposal.lapsed", "proposal", id, {
        reason,
        taskId: task.id,
      });
      if (
        replacement &&
        this.#hostCheckVerification(task.id, proposal.content)
      ) {
        const { executionId } = required(this.#integrationReview(id));
        this.#openHostCheck(
          at,
          validateHostCheckContent({
            ...proposal.content,
            hostCheck: replacement,
          }),
          executionId,
        );
        return;
      }
      // Legacy proposals and Tasks configured before this change need a fresh,
      // candidate-pinned Verification and Review before opening a host gate.
      if (!this.#requeueTask(task, at))
        this.#setTaskStatus(task.id, "failed", reason, at);
    });
  }

  #lapseVerificationApproval(id: string, task: TaskRow, at: string) {
    const reason = "verification-selection-changed";
    if (this.#latestIntegrationProposalId(task.id) !== id)
      throw new OrchestratorStoreError("invalid-transition");
    this.#run(
      "UPDATE proposals SET status = 'lapsed', decided_at = coalesce(decided_at, ?) WHERE id = ?",
      at,
      id,
    );
    this.#event(at, "proposal.lapsed", "proposal", id, {
      reason,
      taskId: task.id,
    });
    if (!this.#requeueTask(task, at, undefined, reason))
      this.#setTaskStatus(task.id, "failed", reason, at);
  }

  lapseIntegrationVerification(id: string) {
    this.#writeWithReview(this.#proposalReviewTargets(id), (at) => {
      const { proposal } = this.#approvedIntegration(id);
      const task = required(this.#task(proposal.content.taskId));
      this.#lapseVerificationApproval(id, task, at);
    });
  }

  deferIntegrationForVerificationDiff(id: string, started: boolean) {
    this.#write((at) => {
      const proposal = proposalRecord(required(this.#proposal(id)));
      if (proposal.kind !== "integration" || proposal.status !== "approved")
        throw new OrchestratorStoreError("invalid-transition");
      const task = required(this.#task(proposal.content.taskId));
      const progress = started ? this.#integrationProgress(task.id) : undefined;
      if (
        this.#latestIntegrationProposalId(task.id) !== id ||
        (started
          ? task.status !== "running" ||
            progress?.proposalId !== id ||
            progress.code !== "integration-in-progress"
          : task.status !== "awaiting-integration")
      )
        throw new OrchestratorStoreError("invalid-transition");
      this.#setTaskStatus(
        task.id,
        "awaiting-integration",
        "verification-diff-unavailable",
        at,
        id,
      );
    });
  }

  beginIntegration(
    id: string,
    digest: string,
    approvalId: string,
    evidence?: ScopeIntegrationEvidence,
  ) {
    this.#writeWithReview(this.#proposalReviewTargets(id), (at) => {
      const current = this.#approvedIntegration(id);
      if (
        current.proposal.digest !== digest ||
        current.approvalId !== approvalId
      )
        throw new OrchestratorStoreError("stale-digest");
      const grantedPaths = this.#assertIntegrationProposal(
        current.task,
        current.proposal.content,
        evidence,
      );
      if (grantedPaths.length && !evidence)
        throw new OrchestratorStoreError("invalid-transition");
      if (evidence) {
        const kept = new Set(grantedPaths);
        for (const { path, grantId } of this.#scopeGrants(
          current.task.id,
          current.task.retries,
          current.proposal.content,
        )) {
          if (kept.has(path)) continue;
          this.#run(
            "UPDATE task_scope_grants SET revoked = 1 WHERE grant_id = ? AND path = ?",
            grantId,
            path,
          );
          this.#event(at, "task.scope-grant-revoked", "task", current.task.id, {
            grantId,
            path,
            reason: "path-not-in-final-candidate",
          });
        }
      }
      this.#setTaskStatus(
        current.task.id,
        "running",
        "integration-in-progress",
        at,
        id,
      );
    });
  }

  failIntegrationApprovalForCredentialLeak(id: string) {
    this.#write((at) => {
      const row = this.#proposal(identifier(id));
      if (!row || row.kind !== "integration" || row.status !== "pending")
        return;
      const proposal = proposalRecord(row);
      if (proposal.kind !== "integration") return;
      const task = required(this.#task(proposal.content.taskId));
      if (
        task.status === "awaiting-integration" &&
        this.#latestIntegrationProposalId(task.id) === id
      ) {
        this.#run(
          "UPDATE proposals SET status = 'rejected', decided_at = ? WHERE id = ?",
          at,
          id,
        );
        this.#event(at, "proposal.blocked", "proposal", id, {
          code: "credential-leak",
          taskId: task.id,
        });
        this.#setTaskStatus(task.id, "failed", "credential-leak", at);
      }
    });
  }

  #requeueTask(
    task: TaskRow,
    at: string,
    lockConflictProposal?: string,
    reason?: string,
  ) {
    if (task.retries >= MAX_TASK_RETRIES) return false;
    this.#setTaskStatus(task.id, "registered", reason ?? null, at);
    this.#event(at, "task.retried", "task", task.id, {
      retries: task.retries + 1,
      origin: { kind: "host" },
      budgetReset: true,
      ...(lockConflictProposal && { lockConflictProposal }),
    });
    return true;
  }

  taskLockConflict(
    taskId: string,
    retries: number,
  ): (IntegrationContent & { grantedPaths: readonly string[] }) | undefined {
    return this.#read(() => {
      const row = this.#db
        .query<{ proposalId: string | null }>(
          `
        SELECT json_extract(data, '$.lockConflictProposal') AS proposalId FROM events
        WHERE subject_kind = 'task' AND subject_id = ? AND kind = 'task.retried'
          AND json_extract(data, '$.retries') = ?`,
        )
        .get(taskId, retries);
      if (!row?.proposalId) return;
      const proposal = proposalRecord(required(this.#proposal(row.proposalId)));
      if (
        proposal.kind !== "integration" ||
        proposal.status !== "approved" ||
        proposal.content.taskId !== taskId
      )
        throw new OrchestratorStoreError("invalid-transition");
      const grantedPaths = this.#scopeGrants(
        taskId,
        retries - 1,
        proposal.content,
      ).map(({ path }) => path);
      return { ...proposal.content, grantedPaths };
    });
  }

  rejectApprovedIntegration(
    id: string,
    code: string,
    resolveLockConflict = false,
  ) {
    this.#write((at) => {
      const proposal = proposalRecord(required(this.#proposal(id)));
      if (proposal.kind !== "integration" || proposal.status !== "approved")
        throw new OrchestratorStoreError("invalid-transition");
      const task = required(this.#task(proposal.content.taskId));
      if (
        task.status !== "awaiting-integration" ||
        this.#latestIntegrationProposalId(task.id) !== id
      )
        throw new OrchestratorStoreError("invalid-transition");
      if (
        code === "stale-base" &&
        resolveLockConflict &&
        this.#requeueTask(task, at, id)
      )
        return;
      this.#setTaskStatus(task.id, "failed", identifier(code), at);
    });
  }

  #integrationSucceeded(
    at: string,
    id: string,
    content: IntegrationContent,
    reconciled = false,
  ) {
    const { taskId, branch, base, candidate } = content;
    this.#setTaskStatus(taskId, "succeeded", null, at);
    this.#event(at, "task.integrated", "task", taskId, {
      proposalId: id,
      branch,
      base,
      head: candidate,
      ...(reconciled && { reconciled }),
    });
    this.#disarmGoalAutoMerge(content.goalId, at, () =>
      this.#reviewPathsForHead(content),
    );
  }

  finishIntegration(
    id: string,
    outcome: "completed" | "denied" | "uncertain",
    code: string,
    resolveLockConflict = false,
    failureExecutionId?: string,
  ) {
    const targets =
      outcome === "completed"
        ? this.#proposalReviewTargets(id).filter(
            ({ goalId }) => this.goalAutoMerge(goalId).method !== "off",
          )
        : [];
    this.#writeWithReview(targets, (at) => {
      const proposal = proposalRecord(required(this.#proposal(id)));
      if (proposal.kind !== "integration" || proposal.status !== "approved")
        throw new OrchestratorStoreError("invalid-transition");
      const { taskId } = proposal.content;
      const task = required(this.#task(taskId));
      if (
        task.status !== "running" ||
        this.#integrationProgress(taskId)?.proposalId !== id
      )
        throw new OrchestratorStoreError("invalid-transition");
      if (outcome === "completed")
        this.#integrationSucceeded(at, id, proposal.content);
      else if (outcome === "uncertain")
        this.#setTaskStatus(taskId, "running", "integration-uncertain", at, id);
      else if (code === "verification-selection-changed")
        this.#lapseVerificationApproval(id, task, at);
      else if (!(
        code === "stale-base" &&
        resolveLockConflict &&
        this.#requeueTask(task, at, id)
      ))
        this.#setTaskStatus(
          taskId,
          "failed",
          identifier(code),
          at,
          undefined,
          undefined,
          code === "env-missing" ? "Verification" : undefined,
          failureExecutionId,
        );
    });
  }

  goalIntegrationHead(goalId: string) {
    return this.#read(
      () =>
        this.#db
          .query<{ head: string }>(
            `SELECT json_extract(events.data, '$.head') AS head FROM events
       JOIN tasks ON tasks.id = events.subject_id
       WHERE events.kind = 'task.integrated' AND events.subject_kind = 'task' AND tasks.goal_id = ?
       ORDER BY events.rowid DESC LIMIT 1`,
          )
          .get(this.#goalId(identifier(goalId)))?.head ?? null,
    );
  }

  goalIntegrationHeads(goalId: string) {
    return this.#read(() =>
      this.#db
        .query<{ head: string }>(
          `SELECT json_extract(events.data, '$.head') AS head FROM events
       JOIN tasks ON tasks.id = events.subject_id
       WHERE events.kind = 'task.integrated' AND events.subject_kind = 'task' AND tasks.goal_id = ?
       ORDER BY events.rowid ASC`,
        )
        .all(this.#goalId(identifier(goalId)))
        .map(({ head }) => head),
    );
  }

  goalIntegrationBase(goalId: string): string | null {
    return this.#read(
      () =>
        this.#db
          .query<{ base: string | null }>(
            `SELECT json_extract(events.data, '$.base') AS base FROM events
       JOIN tasks ON tasks.id = events.subject_id
       WHERE events.kind = 'task.integrated' AND events.subject_kind = 'task' AND tasks.goal_id = ?
       ORDER BY events.rowid ASC LIMIT 1`,
          )
          .get(this.#goalId(identifier(goalId)))?.base ?? null,
    );
  }

  configureIntegrationProtectedPaths(read: () => readonly string[]) {
    this.#readIntegrationProtectedPaths = read;
  }

  #hasOutsideGoalProtectedPaths(
    content: IntegrationContent,
    goal: GoalContent,
    proposalId: string,
  ) {
    const outside = content.changedPaths.filter(
      (path) => !allowsPath(goal.scope.paths, path),
    );
    if (!outside.length) return false;
    if (
      this.#db
        .query(
          "SELECT 1 FROM events WHERE subject_kind = 'proposal' AND subject_id = ? AND kind = 'proposal.integration-protected' LIMIT 1",
        )
        .get(proposalId)
    )
      return true;
    const protectedPaths = this.#readIntegrationProtectedPaths?.() ?? [];
    const combined = new Set(this.combinedHostCheckProtectedPaths(proposalId));
    return outside.some(
      (path) => combined.has(path) || matchesTreePaths(path, protectedPaths),
    );
  }

  configureHumanReview(reader: HumanReviewReader) {
    this.#readHumanReviewPaths = reader;
  }

  humanReviewPathRules() {
    return this.#read(() => ({
      defaults: DEFAULT_HUMAN_REVIEW_PATHS,
      privatePatterns: this.#readHumanReviewPaths?.privatePatterns?.() ?? [],
    }));
  }

  matchHumanReviewPaths(
    paths: readonly string[],
    privatePatterns?: readonly string[],
  ) {
    if (privatePatterns)
      return [
        ...matchDefaultHumanReviewPaths(paths),
        ...humanReviewMatcher(privatePatterns)(paths),
      ];
    return this.#read(
      () =>
        this.#readHumanReviewPaths?.matchPaths?.(paths) ??
        matchDefaultHumanReviewPaths(paths),
    );
  }

  goalBaseReviewEnabled(id: string) {
    const reader = this.#readHumanReviewPaths;
    if (!reader) return false;
    const args = this.#goalBaseReviewArgs(id);
    if (!this.#reviewSnapshot) return reader.enabled?.(...args) ?? true;
    const enabled = this.#reviewSnapshot.enabled.get(JSON.stringify(args));
    if (enabled === undefined)
      throw new OrchestratorStoreError(humanReviewDiffUnavailable);
    return enabled;
  }

  #goalBaseReviewArgs(id: string) {
    const goal = required(this.#goal(this.#goalId(identifier(id))));
    return [
      goal.baseCommit ?? this.goalIntegrationBase(goal.id),
      this.goalIntegrationHead(goal.id),
    ] as const;
  }

  #humanReviewKey({ goalId, candidate, base, remoteBase }: HumanReviewTarget) {
    const goal = required(this.#goal(goalId));
    const goalBase =
      goal.baseCommit ?? this.goalIntegrationBase(goal.id) ?? base ?? null;
    const candidateBase =
      remoteBase === undefined && base !== goalBase ? base : undefined;
    return {
      args: [goalBase, candidate, remoteBase, candidateBase] as const,
      key: JSON.stringify([
        goalBase,
        candidate,
        remoteBase === undefined ? "local" : remoteBase,
        candidateBase,
      ]),
    };
  }

  #withHumanReview<T>(
    targets: readonly (HumanReviewTarget | PrReviewTarget)[],
    run: () => T,
  ): T {
    const reader = this.#readHumanReviewPaths;
    if (!reader || this.#reviewSnapshot) return run();
    const paths = new Map<string, readonly string[] | null>();
    const enabled = new Map<string, boolean>();
    for (const requested of targets) {
      let target: HumanReviewTarget | undefined;
      if ("pr" in requested) {
        const { goalId, pr } = requested;
        const args = this.#goalBaseReviewArgs(goalId);
        const active = reader.enabled?.(...args) ?? true;
        enabled.set(JSON.stringify(args), active);
        if (active) target = this.#prReviewTarget(goalId, pr, args[1]);
      } else {
        target = requested;
      }
      if (!target) continue;
      const { args, key } = this.#humanReviewKey(target);
      try {
        paths.set(key, reader(...args));
      } catch {
        paths.set(key, null);
      }
    }
    // Authorization inside the transaction uses only the prepared commit pair.
    this.#reviewSnapshot = { paths, enabled };
    try {
      return run();
    } finally {
      this.#reviewSnapshot = undefined;
    }
  }

  #proposalReviewTargets(id: string, includeHostCheck = false) {
    if (!this.#readHumanReviewPaths) return [];
    const row = this.#proposal(id);
    if (!row) return [];
    const proposal = proposalRecord(row);
    return proposal.kind === "integration" ||
      (includeHostCheck && proposal.kind === "host-check")
      ? [proposal.content]
      : [];
  }

  #reviewPathsForHead(
    target: HumanReviewTarget,
    mode: "read" | "authorization" = "authorization",
  ) {
    if (!this.#readHumanReviewPaths) return [];
    const { args, key } = this.#humanReviewKey(target);
    try {
      const prepared = this.#reviewSnapshot?.paths.get(key);
      const paths =
        this.#reviewSnapshot &&
        (mode === "authorization" || prepared !== undefined)
          ? prepared
          : this.#readHumanReviewPaths(...args);
      if (paths) return paths;
    } catch {
      throw new OrchestratorStoreError(humanReviewDiffUnavailable);
    }
    throw new OrchestratorStoreError(humanReviewDiffUnavailable);
  }

  goalHumanReviewPaths(id: string) {
    const goalId = this.#goalId(identifier(id));
    const candidate = this.goalIntegrationHead(goalId);
    return candidate
      ? this.#reviewPathsForHead({ goalId, candidate }, "read")
      : [];
  }

  #prReviewTarget(
    goalId: string,
    pr: PublishPullRequest | undefined,
    candidate: string | null,
  ): HumanReviewTarget | undefined {
    if (pr?.state === "open")
      return { goalId, candidate: pr.head, remoteBase: pr.baseHead ?? null };
    if (candidate) return { goalId, candidate };
  }

  goalPrHumanReviewPaths(id: string, pr?: PublishPullRequest) {
    return this.#prHumanReviewPaths(id, pr, "authorization");
  }

  #prHumanReviewPaths(
    id: string,
    pr: PublishPullRequest | undefined,
    mode: "read" | "authorization",
  ) {
    const record = this.goalPublishRecord(id);
    if (pr === undefined) pr = record?.pr;
    const goalId = this.#goalId(identifier(id));
    if (!this.goalBaseReviewEnabled(goalId)) return [];
    const target = this.#prReviewTarget(
      goalId,
      pr,
      this.goalIntegrationHead(goalId),
    );
    if (!target) return [];
    if (
      pr?.state === "open" &&
      record?.reviewBaseUnavailable &&
      record.pr?.number === pr.number &&
      record.pr.baseHead === pr.baseHead
    )
      throw new OrchestratorStoreError(humanReviewDiffUnavailable);
    return this.#reviewPathsForHead(target, mode);
  }

  goalReviewPathsIfAvailable(id: string, pr?: PublishPullRequest) {
    try {
      return this.#prHumanReviewPaths(id, pr, "read");
    } catch (error) {
      if (
        error instanceof OrchestratorStoreError &&
        error.code === humanReviewDiffUnavailable
      )
        return null;
      throw error;
    }
  }

  #disarmGoalAutoMerge(
    id: string,
    at: string,
    readPaths: () => readonly string[],
  ) {
    if (this.goalAutoMerge(id).method === "off") return;
    let paths: readonly string[];
    try {
      paths = readPaths();
    } catch {
      this.#event(at, "goal.auto-merge-set", "goal", id, {
        autoMerge: "off",
        reason: humanReviewDiffUnavailable,
      });
      return;
    }
    if (!paths.length) return;
    this.#event(at, "goal.auto-merge-set", "goal", id, {
      autoMerge: "off",
      reason: humanReviewReason,
      ...this.#humanReviewEvidence(at, "goal", id, paths),
    });
  }

  disarmGoalAutoMergeForReview(
    id: string,
    pr = this.goalPublishRecord(id)?.pr,
  ) {
    if (!this.#readHumanReviewPaths || this.goalAutoMerge(id).method === "off")
      return;
    const goalId = this.#goalId(identifier(id));
    this.#withHumanReview([{ goalId, pr }], () => {
      if (!this.goalBaseReviewEnabled(goalId)) return;
      this.#write((at) =>
        this.#disarmGoalAutoMerge(goalId, at, () =>
          this.goalPrHumanReviewPaths(goalId, pr),
        ),
      );
    });
  }

  configureGoalPublishing(config: Partial<PublishConfig> | undefined) {
    this.#publishConfig = {
      ...publishDefaults,
      ...config,
      ...(this.#v2Runtime && { autoMerge: "off" as const }),
    };
  }

  hasOnDemandConciergeHistory() {
    return this.#read(
      () =>
        this.#db
          .query<{ kind: string }>(
            `SELECT kind FROM events
              WHERE kind IN ('concierge.on-demand-ready', 'concierge.new-session')
              ORDER BY rowid DESC LIMIT 1`,
          )
          .get()?.kind === "concierge.on-demand-ready",
    );
  }

  #latestConciergeActionsGrant() {
    if (this.#workflow === "v2") return;
    const row = this.#db
      .query<{
        id: string;
        rowid: number;
        kind: string;
        at: string;
        data: string;
      }>(
        `SELECT id, rowid, kind, at, data FROM events
           WHERE subject_kind = 'project' AND subject_id = 'project'
             AND kind IN ('concierge.actions-enabled', 'concierge.actions-disabled')
           ORDER BY rowid DESC LIMIT 1`,
      )
      .get();
    if (!row) return;
    const data = JSON.parse(row.data) as {
      groups?: unknown;
      source?: unknown;
      file?: unknown;
    };
    const groups = Array.isArray(data.groups)
      ? normalizeConciergeActionGroups(
          data.groups.filter(isConciergeActionGroup),
        )
      : [];
    return {
      id: row.id,
      rowid: row.rowid,
      at: row.at,
      enabled: row.kind === "concierge.actions-enabled" && groups.length > 0,
      groups,
      source: data.source === "workplace" ? "workplace" : "local",
      // local.json as it was when the operator pressed stop, if known.
      file: parseLocalConfigFingerprint(data.file),
    } as const;
  }

  #conciergeActionsState(): ConciergeActionsState {
    const grant = this.#latestConciergeActionsGrant();
    if (!grant)
      return freeze({ enabled: false, groups: [], source: null, at: null });
    return freeze({
      enabled: grant.enabled,
      groups: grant.enabled ? grant.groups : [],
      source: grant.source,
      at: grant.at,
      ...(!grant.enabled &&
        grant.source === "workplace" && { stoppedGroups: grant.groups }),
    });
  }

  conciergeActionsState(): ConciergeActionsState {
    return this.#read(() => this.#conciergeActionsState());
  }

  conciergeActionsEnabled(group: ConciergeActionGroup): boolean {
    return this.#read(() => {
      const grant = this.#latestConciergeActionsGrant();
      return grant?.enabled === true && grant.groups.includes(group);
    });
  }

  /**
   * Record the private local.json grant when a Concierge session starts.
   * A Workplace stop stays in force until the value changes, or until the
   * operator starts the Concierge after rewriting local.json. A rewrite means
   * the file's inode, size or change time differs from the stop, and its
   * change time lies between the stop and now.
   */
  recordConciergeActionsSetting(
    groups: readonly ConciergeActionGroup[],
    launch?: ConciergeActionsLaunch,
  ) {
    if (
      !groups.every(isConciergeActionGroup) ||
      (launch !== undefined &&
        (typeof launch.operatorStarted !== "boolean" ||
          parseLocalConfigFingerprint(launch.file) === undefined))
    )
      throw new ContractError();
    if (this.#v2Runtime) return this.conciergeActionsState();
    const wanted = normalizeConciergeActionGroups(groups);
    return this.#write((at) => {
      const current = this.#latestConciergeActionsGrant();
      const same =
        current?.groups.length === wanted.length &&
        current.groups.every((group, index) => group === wanted[index]);
      if (!wanted.length) {
        // Also clear a Workplace stop, so the next value turns the grant on.
        if (current && (current.enabled || current.source === "workplace"))
          this.#event(at, "concierge.actions-disabled", "project", "project", {
            source: "local",
            groups: [],
          });
      } else if (
        !(current?.enabled && same) &&
        !(
          current &&
          !current.enabled &&
          current.source === "workplace" &&
          same &&
          !this.#localConfigRewritten(current, launch, at)
        )
      )
        this.#event(at, "concierge.actions-enabled", "project", "project", {
          source: "local",
          groups: wanted,
        });
      return this.#conciergeActionsState();
    });
  }

  #localConfigRewritten(
    stop: { at: string; file: LocalConfigFingerprint | undefined },
    launch: ConciergeActionsLaunch | undefined,
    at: string,
  ) {
    if (!launch?.operatorStarted || !launch.file || stop.file === undefined)
      return false;
    const { file } = launch;
    const changed =
      stop.file === null ||
      file.ino !== stop.file.ino ||
      file.size !== stop.file.size ||
      file.ctimeMs !== stop.file.ctimeMs;
    // A change time ahead of the clock or before the stop is not a rewrite.
    return (
      changed &&
      file.ctimeMs > Date.parse(stop.at) &&
      file.ctimeMs <= Date.parse(at)
    );
  }

  /**
   * Human-only: turn every Concierge action off. `file` is local.json as it
   * is now, so only a later rewrite can lift the stop.
   */
  stopConciergeActions(channel: SettingsOrigin, file?: LocalConfigFingerprint) {
    const recorded =
      file === undefined ? undefined : parseLocalConfigFingerprint(file);
    if (file !== undefined && recorded === undefined) throw new ContractError();
    return this.#write((at) => {
      const current = this.#latestConciergeActionsGrant();
      if (!current?.enabled) return freeze({ stopped: false });
      this.#event(at, "concierge.actions-disabled", "project", "project", {
        source: "workplace",
        groups: current.groups,
        origin: { kind: "operator", channel },
        ...(recorded !== undefined && { file: recorded }),
      });
      return freeze({ stopped: true });
    });
  }

  #activeConciergeSession(sessionId: string, includeScheduler = false) {
    return (
      this.#db
        .query(
          `SELECT id FROM actor_sessions WHERE id = ? AND actor = 'Concierge' AND status = 'active'
            AND (? OR session_kind <> 'scheduler')`,
        )
        .get(sessionId, Number(includeScheduler)) !== null
    );
  }

  /**
   * Record a Concierge action before its side effect. The returned channel is
   * accepted once, while the same grant is in force and the session is active.
   */
  authorizeConciergeAction(input: {
    sessionId: string;
    callId: string;
    action: ConciergeAction;
    taskId: string;
    binding: Readonly<Record<string, string | number>>;
    reason: string;
    basis: ConciergeActionBasis;
  }): ConciergeActionChannel {
    const sessionId = identifier(input.sessionId);
    const callId = identifier(input.callId);
    const taskKey = identifier(input.taskId);
    const { action, binding, reason, basis } = input;
    const group = CONCIERGE_ACTIONS[action];
    if (!group) throw new ContractError();
    return this.#write((at) => {
      if (!this.#activeConciergeSession(sessionId))
        throw new OrchestratorStoreError("session-inactive");
      const grant = this.#latestConciergeActionsGrant();
      if (!grant?.enabled || !grant.groups.includes(group))
        throw new OrchestratorStoreError("concierge-actions-disabled");
      const task = required(this.#task(taskKey));
      const authorization = this.#event(
        at,
        "concierge.action-authorized",
        "actor",
        "Concierge",
        {
          origin: { kind: "actor", actor: "Concierge", sessionId },
          action,
          group,
          taskId: task.id,
          goalId: task.goalId,
          callId,
          grant: grant.id,
          binding,
          basis,
          reason,
          reasonSha256: createHash("sha256").update(reason).digest("hex"),
          reasonLength: Array.from(reason).length,
        },
        { sessionId },
      );
      return freeze({ kind: "concierge", sessionId, authorization });
    });
  }

  /**
   * Record a Concierge action the host refused before authorizing it, so
   * Workplace can show why it stays with the operator. A refusal after the
   * authorization is already on the authorization's Host API result.
   */
  recordConciergeActionRefused(input: {
    sessionId: string;
    callId: string;
    action: ConciergeAction;
    taskId: string;
    reason: string;
    basis: ConciergeActionBasis;
    refusal: ConciergeRefusalReason;
  }) {
    const sessionId = identifier(input.sessionId);
    const callId = identifier(input.callId);
    const taskKey = identifier(input.taskId);
    const { action, reason, basis, refusal } = input;
    if (!CONCIERGE_ACTIONS[action] || !isConciergeRefusalReason(refusal))
      throw new ContractError();
    this.#write((at) => {
      const task = this.#task(taskKey);
      // Only an active Concierge session's refusals reach Workplace.
      if (
        !task ||
        !this.#activeConciergeSession(sessionId) ||
        this.#db
          .query(
            `SELECT 1 FROM events WHERE kind = 'concierge.action-authorized'
               AND session_id = ? AND json_extract(data, '$.callId') = ? LIMIT 1`,
          )
          .get(sessionId, callId)
      )
        return;
      this.#event(
        at,
        "concierge.action-refused",
        "actor",
        "Concierge",
        {
          origin: { kind: "actor", actor: "Concierge", sessionId },
          action,
          group: CONCIERGE_ACTIONS[action],
          taskId: task.id,
          goalId: task.goalId,
          callId,
          refusal,
          basis,
          reason,
          reasonSha256: createHash("sha256").update(reason).digest("hex"),
          reasonLength: Array.from(reason).length,
        },
        { sessionId },
      );
    });
  }

  /** Resolve the event origin for a Task change and check a Concierge grant. */
  #taskChangeOrigin(
    channel: TaskChangeChannel,
    action: ConciergeAction,
    taskId: string,
  ): { kind: "operator"; channel: SettingsOrigin } | ConciergeActionOrigin {
    if (typeof channel === "string") return { kind: "operator", channel };
    const { sessionId, authorization } = channel;
    const row = this.#db
      .query<{ kind: string; sessionId: string | null; data: string }>(
        "SELECT kind, session_id AS sessionId, data FROM events WHERE id = ?",
      )
      .get(authorization);
    const data = row
      ? (JSON.parse(row.data) as Record<string, unknown>)
      : undefined;
    if (
      row?.kind !== "concierge.action-authorized" ||
      row.sessionId !== sessionId ||
      data?.action !== action ||
      data.taskId !== taskId ||
      // Each authorization allows one side effect.
      this.#db
        .query(
          `SELECT 1 FROM events WHERE kind IN ('task.retried', 'task.withdrawn', 'task.superseded')
             AND json_extract(data, '$.origin.authorization') = ? LIMIT 1`,
        )
        .get(authorization)
    )
      throw new OrchestratorStoreError("concierge-action-unauthorized");
    if (!this.#activeConciergeSession(sessionId))
      throw new OrchestratorStoreError("session-inactive");
    // A Workplace stop or a new grant after the authorization revokes it.
    const grant = this.#latestConciergeActionsGrant();
    if (
      !grant?.enabled ||
      grant.id !== data.grant ||
      !grant.groups.includes(CONCIERGE_ACTIONS[action])
    )
      throw new OrchestratorStoreError("concierge-actions-disabled");
    return { kind: "actor", actor: "Concierge", sessionId, authorization };
  }

  /** Refuse a Concierge replacement that the operator must confirm. */
  assertConciergeSupersede(taskId: string, preview: ConciergeSupersedePreview) {
    const refusal = this.conciergeSupersedeRefusal(taskId, preview);
    if (refusal) throw new ConciergeActionRefused(refusal);
  }

  conciergeSupersedeRefusal(
    taskId: string,
    preview?: ConciergeSupersedePreview,
  ): ConciergeRefusalReason | undefined {
    const key = identifier(taskId);
    return this.#read(() =>
      this.#db
        .transaction(() =>
          this.#conciergeSupersedeRefusal(required(this.#task(key)), preview),
        )
        .deferred(),
    );
  }

  /** Refuse a failed Task that only the operator may retry or retire. */
  assertConciergeMayHandle(taskId: string) {
    const key = identifier(taskId);
    this.#read(() => this.#assertConciergeMayHandle(required(this.#task(key))));
  }

  /** Refuse a withdrawal that only the operator may make. */
  assertConciergeMayWithdraw(taskId: string) {
    const key = identifier(taskId);
    this.#read(() =>
      this.#assertConciergeMayWithdraw(required(this.#task(key))),
    );
  }

  #assertConciergeMayWithdraw(task: TaskRow) {
    this.#assertConciergeMayHandle(task);
    // A Task a human registered or replaced stays with the operator.
    if (this.#humanTask(task)) throw new ConciergeActionRefused("human-task");
  }

  #humanTask(task: TaskRow) {
    const proposal = required(this.#proposal(task.proposalId));
    return (JSON.parse(proposal.sourceJson) as Origin).kind === "operator";
  }

  #assertConciergeMayHandle(task: TaskRow) {
    this.#assertV1Task(task);
    if (this.#operatorOnlyTaskFailure(task))
      throw new ConciergeActionRefused("operator-only-failure");
  }

  #assertV1Task(task: TaskRow) {
    if (this.#v2Runtime) throw new OrchestratorStoreError(workflowV1Removed);
    if (goalWorkflow(this.#db, task.goalId) === "v2")
      throw new OrchestratorStoreError("workflow-v2");
  }

  #operatorOnlyTaskFailure(task: TaskRow) {
    const status = this.#db
      .query<{ code: string | null }>(
        `SELECT json_extract(data, '$.code') AS code FROM events
           WHERE subject_kind = 'task' AND subject_id = ? AND kind = 'task.status'
           ORDER BY rowid DESC LIMIT 1`,
      )
      .get(task.id);
    return operatorOnlyFailure(status?.code);
  }

  #conciergeSupersedeRefusal(
    task: TaskRow,
    preview?: ConciergeSupersedePreview,
  ): ConciergeRefusalReason | undefined {
    if (this.#operatorOnlyTaskFailure(task)) return "operator-only-failure";
    if (this.#humanTask(task)) return "human-task";
    // Follow only consecutive Concierge edges, up to the refusal threshold.
    if (
      this.#db
        .query(
          `WITH RECURSIVE concierge_ancestors(id, depth) AS (
             SELECT ?1, 0
             UNION ALL
             SELECT s.task_id, a.depth + 1 FROM concierge_ancestors a
             JOIN task_supersessions s ON s.replacement_task_id = a.id
             JOIN proposals p ON p.id = s.proposal_id
             WHERE a.depth < ${MAX_CONCIERGE_CONSECUTIVE_SUPERSEDES}
               AND json_extract(p.source_json, '$.kind') = 'actor'
               AND json_extract(p.source_json, '$.actor') = 'Concierge'
           )
           SELECT 1 FROM concierge_ancestors WHERE depth = ${MAX_CONCIERGE_CONSECUTIVE_SUPERSEDES}`,
        )
        .get(task.id)
    )
      return "replacement-limit";
    if (!preview) return;

    const {
      content,
      scopeDelta: { addedPaths, outsideGoalScope },
    } = preview;
    const goal = this.#activeGoal(task.goalId);
    const scope = fitsScope(goal, content, this.#taskCount(task.goalId) - 1);
    // Include loosening of resolved delegation rules as well as policy layers.
    const { loosening } = this.#taskPolicy(
      content,
      goal,
      { kind: "actor", actor: "Concierge" },
      scope.ok,
    );
    if (loosening.length) return "policy-loosening";
    // Include every path of the replacement, also those carried over.
    const paths = [
      ...new Set([...content.paths, ...addedPaths, ...outsideGoalScope]),
    ];
    if (
      addedPaths.some(supersedePathNeedsCaution) ||
      (
        this.#readHumanReviewPaths?.matchPaths?.(paths) ??
        matchDefaultHumanReviewPaths(paths)
      ).length
    )
      return "human-review-path";
    if (findSupersedeContradictions(content, addedPaths).length)
      return "excluded-file";
    // Paths, profile or actor outside the Goal scope grow the scope. Count
    // limits stay with #assertSupersedeConstraints.
    if (
      outsideGoalScope.length ||
      (!scope.ok &&
        scope.reasons.some((reason) =>
          ["paths", "profile", "actor"].includes(reason),
        ))
    )
      return "outside-goal-scope";
  }

  /**
   * The event row after which a Task failure is new to the Concierge. Only
   * failures after the recovery grant and the last counted signal qualify.
   */
  #taskFailureSignalFloor() {
    const grant = this.#latestConciergeActionsGrant();
    if (!grant?.enabled || !grant.groups.includes("recovery")) return;
    const last = this.#db
      .query<{ watermark: number | null }>(
        `SELECT max(json_extract(data, '$.watermark')) AS watermark FROM events
           WHERE kind = 'concierge.task-failure-signal'
             AND rowid > ?
             AND (json_extract(data, '$.outcome') = 'delivered'
               OR (json_extract(data, '$.outcome') = 'submitted'
                 AND coalesce(json_extract(data, '$.delivery'), 'paste') = 'paste'))`,
      )
      .get(grant.rowid);
    return Math.max(grant.rowid, last?.watermark ?? 0);
  }

  #newTaskFailures(after: number) {
    return this.#db
      .query<{ id: string; ref: string; rowid: number }>(
        `SELECT t.id, t.ref, max(e.rowid) AS rowid FROM tasks t
           JOIN events e ON e.subject_kind = 'task' AND e.subject_id = t.id
             AND e.kind = 'task.status'
             AND json_extract(e.data, '$.status') = 'failed'
         WHERE t.status = 'failed'
         GROUP BY t.id HAVING max(e.rowid) > ?
         ORDER BY max(e.rowid)`,
      )
      .all(after);
  }

  /** Whether a Task failed since the last task-failure signal, with recovery on. */
  conciergeTaskFailureSignalDue(): boolean {
    return this.#read(() => {
      const floor = this.#taskFailureSignalFloor();
      return floor !== undefined && this.#newTaskFailures(floor).length > 0;
    });
  }

  /**
   * Record a task-failure signal. The pending event precedes delivery and
   * covers every new failure, so several failures share one signal.
   */
  recordConciergeTaskFailureSignal(
    sessionId: string,
    signalId: string,
    outcome: "pending" | "submitted" | "aborted",
    reason?: SignalAbortReason,
    delivery?: "paste" | "monitor",
  ): readonly string[] {
    const id = identifier(sessionId);
    if (
      !isLifecycleSignalId(signalId) ||
      (delivery !== undefined &&
        delivery !== "paste" &&
        delivery !== "monitor") ||
      (reason !== undefined &&
        (outcome !== "aborted" || !SIGNAL_ABORT_REASONS.includes(reason)))
    )
      throw new ContractError();
    const refs = this.#write((at) => {
      if (!this.#activeConciergeSession(id))
        throw new OrchestratorStoreError("session-inactive");
      let data: object;
      let refs: readonly string[] = [];
      if (outcome === "pending") {
        const floor = this.#taskFailureSignalFloor();
        if (floor === undefined)
          throw new OrchestratorStoreError("concierge-actions-disabled");
        const failures = this.#newTaskFailures(floor);
        if (!failures.length)
          throw new OrchestratorStoreError("invalid-transition");
        const listed = failures.slice(0, 20);
        refs = listed.map(({ ref }) => ref);
        data = {
          delivery: delivery ?? "paste",
          watermark: failures.at(-1)!.rowid,
          tasks: failures.length,
          // Keep the event small. The inbox reads the current failures.
          taskIds: listed.map(({ id }) => id),
        };
      } else {
        const pending = this.#db
          .query<{ data: string }>(
            `SELECT data FROM events WHERE kind = 'concierge.task-failure-signal'
               AND session_id = ? AND json_extract(data, '$.signalId') = ?
               AND json_extract(data, '$.outcome') = 'pending'
             ORDER BY rowid DESC LIMIT 1`,
          )
          .get(id, signalId);
        if (!pending) throw new OrchestratorStoreError("not-found");
        const {
          watermark,
          tasks,
          taskIds,
          delivery: pendingDelivery,
        } = JSON.parse(pending.data);
        // Reject outside the write callback so invalid input leaves the writer available.
        if (delivery !== undefined && delivery !== (pendingDelivery ?? "paste"))
          return;
        data = {
          watermark,
          ...(pendingDelivery !== undefined && { delivery: pendingDelivery }),
          tasks,
          taskIds,
          ...(reason !== undefined && { reason }),
        };
      }
      this.#event(
        at,
        "concierge.task-failure-signal",
        "session",
        id,
        { signalId, outcome, ...data },
        { sessionId: id },
      );
      return refs;
    });
    if (refs === undefined) throw new ContractError();
    return refs;
  }

  recordConciergeMonitor(
    sessionId: string,
    outcome: "armed" | "disarmed" | "disabled",
    detail: {
      armedUntil?: string;
      reason?: "undelivered" | "write-failed" | "rearm-limit" | "setup-failed";
    },
  ): void {
    const id = identifier(sessionId);
    const { armedUntil, reason } = fields(detail, ["armedUntil", "reason"]);
    if (
      outcome === "armed"
        ? typeof armedUntil !== "string" ||
          !Number.isFinite(Date.parse(armedUntil)) ||
          new Date(armedUntil).toISOString() !== armedUntil ||
          reason !== undefined
        : armedUntil !== undefined ||
          !(
            (outcome === "disarmed" &&
              (reason === "undelivered" || reason === "write-failed")) ||
            (outcome === "disabled" &&
              (reason === "rearm-limit" || reason === "setup-failed"))
          )
    )
      throw new ContractError();
    this.#write((at) => {
      if (!this.#activeConciergeSession(id))
        throw new OrchestratorStoreError("session-inactive");
      this.#event(
        at,
        "concierge.monitor",
        "session",
        id,
        {
          outcome,
          ...(armedUntil !== undefined && { armedUntil }),
          ...(reason !== undefined && { reason }),
        },
        { sessionId: id },
      );
    });
  }

  #taskFailureSignalDelivered(sessionId: string, signalId: string): boolean {
    return Boolean(
      this.#db
        .query(
          `SELECT 1 FROM events WHERE kind = 'concierge.task-failure-signal'
           AND session_id = ? AND json_extract(data, '$.signalId') = ?
           AND json_extract(data, '$.outcome') = 'delivered' LIMIT 1`,
        )
        .get(sessionId, signalId),
    );
  }

  conciergeTaskFailureSignalDelivered(
    sessionId: string,
    signalId: string,
  ): boolean {
    const id = identifier(sessionId);
    if (!isLifecycleSignalId(signalId)) throw new ContractError();
    return this.#read(() => this.#taskFailureSignalDelivered(id, signalId));
  }

  #taskFailureSignal(sessionId: string, signalId: string) {
    const row = this.#db
      .query<{ rowid: number; data: string }>(
        `SELECT rowid, data FROM events WHERE kind = 'concierge.task-failure-signal'
           AND session_id = ? AND json_extract(data, '$.signalId') = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(sessionId, signalId);
    if (!row) return;
    return {
      rowid: row.rowid,
      data: JSON.parse(row.data) as {
        outcome: "pending" | "submitted" | "aborted" | "delivered";
        taskIds: string[];
        watermark: number;
        delivery?: "paste" | "monitor";
      },
    };
  }

  #deliveredTaskFailureWatermark(after: number): number {
    return (
      this.#db
        .query<{ watermark: number | null }>(
          `SELECT max(json_extract(data, '$.watermark')) AS watermark FROM events
           WHERE kind = 'concierge.task-failure-signal' AND rowid > ?
             AND json_extract(data, '$.outcome') = 'delivered'`,
        )
        .get(after)?.watermark ?? 0
    );
  }

  conciergeTaskFailureSignalCovered(
    sessionId: string,
    signalId: string,
  ): boolean {
    const id = identifier(sessionId);
    if (!isLifecycleSignalId(signalId)) throw new ContractError();
    return this.#read(() => {
      const signal = this.#taskFailureSignal(id, signalId);
      if (!signal) return false;
      const { outcome, watermark } = signal.data;
      return (
        outcome === "aborted" ||
        outcome === "delivered" ||
        watermark <=
          this.#deliveredTaskFailureWatermark(
            this.#latestConciergeActionsGrant()?.rowid ?? 0,
          )
      );
    });
  }

  #taskFailureNotice(sessionId: string, signalId: string) {
    const grant = this.#latestConciergeActionsGrant();
    if (!grant?.enabled || !grant.groups.includes("recovery")) return;
    const signal = this.#taskFailureSignal(sessionId, signalId);
    if (!signal || signal.rowid <= grant.rowid) return;
    const { data } = signal;
    if (
      (data.outcome !== "pending" && data.outcome !== "submitted") ||
      data.watermark <= this.#deliveredTaskFailureWatermark(grant.rowid)
    )
      return;
    const tasks = data.taskIds.flatMap((taskId) => {
      const task = this.#task(taskId);
      if (task?.status !== "failed") return [];
      const status = this.#db
        .query<{ code: string | null }>(
          `SELECT json_extract(data, '$.code') AS code FROM events
             WHERE subject_kind = 'task' AND subject_id = ? AND kind = 'task.status'
             ORDER BY rowid DESC LIMIT 1`,
        )
        .get(task.id);
      return [{ id: task.id, ref: task.ref, code: status?.code ?? null }];
    });
    return {
      notice: freeze({ signalId, tasks }),
      watermark: data.watermark,
      delivery: data.delivery,
    };
  }

  /**
   * An unsettled task-failure signal in this session, with the Tasks it covers
   * that are still failed.
   */
  conciergeTaskFailureNotice(sessionId: string, signalId: string) {
    const id = identifier(sessionId);
    if (!isLifecycleSignalId(signalId)) throw new ContractError();
    return this.#read(() => this.#taskFailureNotice(id, signalId)?.notice);
  }

  /**
   * Return the unread notice once and record its delivery. The Concierge
   * matches its ID against the host signal before it acts.
   */
  takeConciergeTaskFailureNotice(sessionId: string, signalId: string) {
    const id = identifier(sessionId);
    if (!isLifecycleSignalId(signalId)) throw new ContractError();
    if (!this.#read(() => this.#taskFailureNotice(id, signalId))) return;
    return this.#write((at) => {
      const result = this.#taskFailureNotice(id, signalId);
      if (!result) return;
      const { notice, watermark, delivery } = result;
      this.#event(
        at,
        "concierge.task-failure-signal",
        "session",
        id,
        {
          signalId: notice.signalId,
          outcome: "delivered",
          tasks: notice.tasks.length,
          watermark,
          ...(delivery !== undefined && { delivery }),
        },
        { sessionId: id },
      );
      return { notice, delivery: delivery ?? "paste" };
    });
  }

  /** Concierge actions newest first, joined with their Host API results. */
  conciergeActionRecords(limit = 100) {
    const count = integer(limit, 1, 100);
    return this.#read(() =>
      this.#db
        .query<{
          id: string;
          at: string;
          kind: string;
          data: string;
          outcome: string | null;
          code: string | null;
          refusal: string | null;
          taskRef: string | null;
          goalRef: string | null;
          title: string | null;
        }>(
          `SELECT a.id, a.at, a.kind, a.data,
             json_extract(c.data, '$.outcome') AS outcome,
             json_extract(c.data, '$.code') AS code,
             coalesce(json_extract(a.data, '$.refusal'),
               json_extract(c.data, '$.reason')) AS refusal,
             t.ref AS taskRef, g.ref AS goalRef,
             json_extract(t.content_json, '$.title') AS title
           FROM events a
           LEFT JOIN events c ON c.kind = 'host-api.call'
             AND c.session_id = a.session_id
             AND json_extract(c.data, '$.callId') = json_extract(a.data, '$.callId')
           LEFT JOIN tasks t ON t.id = json_extract(a.data, '$.taskId')
           LEFT JOIN goals g ON g.id = t.goal_id
           WHERE a.kind IN ('concierge.action-authorized', 'concierge.action-refused')
           ORDER BY a.rowid DESC LIMIT ?`,
        )
        .all(count)
        .map((row) => {
          const data = JSON.parse(row.data) as Record<string, unknown>;
          // The host refused before authorization: no side effect ran, even
          // when the Host API result is missing.
          const refused = row.kind === "concierge.action-refused";
          const code = refused ? "concierge-action-refused" : row.code;
          return freeze({
            id: row.id,
            at: row.at,
            action: data.action as ConciergeAction,
            taskId: String(data.taskId),
            taskRef: row.taskRef || null,
            goalId: String(data.goalId),
            goalRef: row.goalRef || null,
            title: row.title ?? "",
            basis: data.basis as ConciergeActionBasis,
            reason: String(data.reason),
            outcome: (refused ? "denied" : (row.outcome ?? "pending")) as
              "ok" | "denied" | "error" | "pending",
            code: code === "ok" ? null : code,
            ...(code === "concierge-action-refused" &&
              isConciergeRefusalReason(row.refusal) && {
                refusal: row.refusal,
              }),
          });
        }),
    );
  }

  #latestPublishOptIn() {
    return this.#db
      .query<{ revision: number; kind: string }>(
        `SELECT rowid AS revision, kind FROM events
           WHERE subject_kind = 'project' AND subject_id = 'project'
             AND kind IN ('publish.enabled', 'publish.disabled')
           ORDER BY rowid DESC LIMIT 1`,
      )
      .get();
  }

  goalPublishOptIn(enabled = true) {
    const kind = enabled ? "publish.enabled" : "publish.disabled";
    const read = () => this.#latestPublishOptIn();
    const previous = this.#read(read);
    if (previous?.kind === kind || (!previous && !enabled))
      return enabled ? previous!.revision : null;
    return this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      const current = read();
      if (current?.kind === kind) return enabled ? current.revision : null;
      this.#event(at, kind, "project", "project", {});
      if (!enabled) return null;
      const revision = read()!.revision;
      // A Goal can have its final integration already journaled while an
      // execution or approval still blocks completion at the opt-in boundary.
      const awaiting = this.#db
        .query<{ id: string; status: GoalRow["status"] }>(
          `SELECT g.id, g.status FROM goals g WHERE g.status != 'cancelled'
           AND NOT EXISTS (
             SELECT 1 FROM goal_workflows w WHERE w.goal_id = g.id AND w.workflow = 'v2'
           )
           AND (g.status = 'done' OR EXISTS (
             SELECT 1 FROM tasks t JOIN events e ON e.subject_id = t.id
             WHERE t.goal_id = g.id AND e.subject_kind = 'task'
               AND e.kind = 'task.integrated'
           ))`,
        )
        .all();
      const facts = this.#goalTurnFacts(
        awaiting.map(({ id }) => id),
        true,
      );
      for (const goal of awaiting)
        if (!this.#goalPublishReady(goal.status, facts.get(goal.id)!))
          this.#event(at, "publish.awaiting-finish", "goal", goal.id, {});
      return revision;
    });
  }

  goalPublishOpenedAt(id: string) {
    return this.#read(
      () =>
        this.#db
          .query<{ at: string }>(
            `SELECT at FROM events WHERE subject_id = ? AND subject_kind = 'goal'
           AND kind = 'publish.pr-opened' ORDER BY rowid LIMIT 1`,
          )
          .get(id)?.at,
    );
  }

  goalFinishedAfter(id: string, revision: number) {
    return this.#read(
      () =>
        this.#db
          .query(
            `SELECT 1 FROM events
           WHERE rowid > ?1 AND (
             (kind = 'task.integrated' AND subject_kind = 'task'
               AND subject_id IN (SELECT id FROM tasks WHERE goal_id = ?2))
             OR (subject_kind = 'goal' AND subject_id = ?2 AND (
               (kind = 'goal.status' AND json_extract(data, '$.status') = 'done')
               OR kind IN ('goal.registered', 'publish.awaiting-finish')
             ))
           ) LIMIT 1`,
          )
          .get(revision, id) !== null,
    );
  }

  get goalPublishEnabled() {
    return this.#publishConfig.enabled;
  }

  get goalPublishConfig() {
    return { ...this.#publishConfig };
  }

  goalUsesAutomaticPublish(id: string) {
    if (!this.goalPublishEnabled) return false;
    const optIn = this.#read(() => this.#latestPublishOptIn());
    return (
      optIn?.kind === "publish.enabled" &&
      this.goalFinishedAfter(id, optIn.revision)
    );
  }

  goalAutoMerge(id: string) {
    return this.#read(() => {
      const row = this.#db
        .query<{ kind: string; method: AutoMerge | null; revision: number }>(
          `SELECT kind, json_extract(data, '$.autoMerge') AS method, rowid AS revision
         FROM events WHERE subject_id = ?1 AND subject_kind = 'goal'
         AND ((kind = 'goal.auto-merge-set' AND (?2 = 0 OR json_extract(data, '$.workflow') = 'v2'))
           OR (kind = 'goal.registered' AND ?2 = 0))
         ORDER BY rowid DESC LIMIT 1`,
        )
        .get(id, Number(goalWorkflow(this.#db, id) === "v2"));
      return {
        method: row?.method ?? "off",
        source:
          row?.kind === "goal.auto-merge-set"
            ? ("goal" as const)
            : ("project" as const),
        revision: row?.revision ?? 0,
      };
    });
  }

  goalAutoMergeConfirmations(id: string): GoalAutoMergeConfirmations {
    const current = this.goalAutoMerge(id);
    const v2 = this.goalWorkflow(id) === "v2";
    const head = v2
      ? undefined
      : (this.goalIntegrationHead(id) ?? this.getGoal(id)?.baseCommit);
    const pr = v2 ? undefined : this.goalPublishRecord(id)?.pr;
    return Object.fromEntries(
      autoMergeMethods.map((method) => [
        method,
        createHash("sha256")
          .update(
            JSON.stringify(
              v2
                ? [id, current.revision, method]
                : [id, current.revision, method, head, pr?.number, pr?.head],
            ),
          )
          .digest("hex"),
      ]),
    ) as GoalAutoMergeConfirmations;
  }

  setGoalAutoMerge(
    id: string,
    autoMerge: AutoMerge,
    confirm: string,
    origin: SettingsOrigin,
  ) {
    if (origin !== "operator-ui" && origin !== "cli")
      throw new OrchestratorStoreError("approval-forbidden");
    if (
      !autoMergeMethods.includes(autoMerge) ||
      !/^[a-f0-9]{64}$/.test(confirm)
    )
      throw new ContractError();
    const goalId = this.#goalId(identifier(id));
    if (this.goalWorkflow(goalId) === "v2")
      return this.setV2GoalAutoMerge(goalId, autoMerge, confirm, origin);
    const target =
      autoMerge === "off"
        ? undefined
        : { goalId, pr: this.goalPublishRecord(goalId)?.pr };
    return this.#writeWithReview(target ? [target] : [], (at) => {
      if (this.#hostCheckJob())
        throw new OrchestratorStoreError("host-check-blocked");
      const goal = required(this.#goal(identifier(id)));
      const record = this.goalPublishRecord(goal.id);
      if (record?.closeDiscard)
        throw new OrchestratorStoreError("publish-busy");
      const pr = record?.pr;
      if (
        autoMerge !== "off" &&
        this.goalPrHumanReviewPaths(goal.id, pr).length
      )
        throw new OrchestratorStoreError("human-review-required");
      if (
        origin === "operator-ui" &&
        !this.goalPublishEnabled &&
        !(pr && autoMerge === "off")
      )
        throw new OrchestratorStoreError("publish-disabled");
      if (goal.status === "cancelled" || (pr && pr.state !== "open"))
        throw new OrchestratorStoreError("invalid-transition");
      if (pr && autoMerge !== "off" && pr.head !== record?.pushedHead)
        throw new OrchestratorStoreError("export-head-mismatch");
      if (this.goalAutoMergeConfirmations(goal.id)[autoMerge] !== confirm)
        throw new OrchestratorStoreError("stale-confirmation");
      this.#event(at, "goal.auto-merge-set", "goal", goal.id, {
        autoMerge,
        origin,
      });
      return this.goalAutoMerge(goal.id);
    });
  }

  setV2GoalAutoMerge(
    id: string,
    method: AutoMerge,
    confirm: string,
    origin: SettingsOrigin,
  ) {
    if (origin !== "cli" && origin !== "operator-ui")
      throw new OrchestratorStoreError("approval-forbidden");
    if (method !== "off" && !isTaskMergeMethod(method))
      throw new OrchestratorStoreError("merge-method-unsupported");
    return this.#write((at) => {
      if (this.#hostCheckJob())
        throw new OrchestratorStoreError("host-check-blocked");
      const goal = required(this.#goal(identifier(id)));
      if (goalWorkflow(this.#db, goal.id) !== "v2" || goal.status !== "active")
        throw new OrchestratorStoreError("invalid-transition");
      if (this.goalAutoMergeConfirmations(goal.id)[method] !== confirm)
        throw new OrchestratorStoreError("stale-confirmation");
      this.#event(at, "goal.auto-merge-set", "goal", goal.id, {
        autoMerge: method,
        workflow: "v2",
        origin,
      });
      return this.goalAutoMerge(goal.id);
    });
  }

  goalPrActions(
    id: string,
    reviewPaths?: readonly string[] | null,
  ): GoalPrActions {
    const goal = this.getGoal(id);
    const record = this.goalPublishRecord(id);
    const pr = record?.pr;
    if (
      !goal ||
      goal.status === "cancelled" ||
      pr?.state !== "open" ||
      record?.closeDiscard ||
      record?.prActionOutcome === "unknown"
    )
      return {};
    if (reviewPaths === undefined)
      reviewPaths = this.goalReviewPathsIfAvailable(id, pr);
    const autoMerge = this.goalAutoMergeConfirmations(id);
    const reviewDigest = humanReviewDigest(reviewPaths ?? []);
    const integrationHead = this.goalIntegrationHead(id);
    if (
      pr.head !== record?.pushedHead ||
      pr.head !== (integrationHead ?? goal.baseCommit)
    )
      return pr.autoMerge !== "off" ? { autoMerge } : {};
    return {
      close: goalPrConfirmation(goal.ref, pr, "close"),
      ...(goal.status === "active" &&
        !record?.pendingMutation && {
          closeAndDiscard: goalPrConfirmation(goal.ref, pr, "close-discard"),
        }),
      ...(reviewPaths &&
        integrationHead === pr.head &&
        this.goalIsPublishReady(id) && {
          merge: {
            squash: goalPrConfirmation(goal.ref, pr, "squash", reviewDigest),
            merge: goalPrConfirmation(goal.ref, pr, "merge", reviewDigest),
            rebase: goalPrConfirmation(goal.ref, pr, "rebase", reviewDigest),
          },
        }),
      ...((reviewPaths && this.goalPublishEnabled) || pr.autoMerge !== "off"
        ? { autoMerge }
        : {}),
    };
  }

  goalIsPublishReady(id: string) {
    const goal = this.getGoal(id);
    if (
      !goal ||
      goal.status === "cancelled" ||
      this.goalWorkflow(goal.id) === "v2"
    )
      return false;
    return this.#goalPublishReady(
      goal.status,
      this.#goalTurnFacts([goal.id], true).get(goal.id)!,
    );
  }

  #goalPublishReady(
    status: GoalRow["status"],
    facts: NonNullable<
      ReturnType<ReturnType<OrchestratorStore["goalTurnFacts"]>["get"]>
    >,
  ) {
    return (
      !facts.approvals &&
      !facts.queued &&
      !facts.runningActor &&
      !facts.executionActor &&
      goalTasksComplete(facts.progress) &&
      (status === "done" || facts.exportable === 1)
    );
  }

  openGoalPullRequests() {
    return this.#read(() =>
      this.#db
        .query<{
          id: string;
          ref: string;
          title: string;
          number: number;
          autoMerge: AutoMerge;
          at: string | null;
        }>(
          `SELECT g.id, g.ref, json_extract(g.content_json, '$.title') AS title,
              json_extract(e.data, '$.record.pr.number') AS number,
              json_extract(e.data, '$.record.pr.autoMerge') AS autoMerge,
              coalesce(json_extract(e.data, '$.record.lastCheckedAt'),
                json_extract(e.data, '$.record.prOpenedAt')) AS at
            FROM goals g JOIN events e ON e.rowid = (
              SELECT rowid FROM events WHERE subject_id = g.id
              AND subject_kind = 'goal' AND kind LIKE 'publish.%'
              AND json_type(data, '$.record') = 'object' ORDER BY rowid DESC LIMIT 1
            )
            WHERE json_extract(e.data, '$.record.pr.state') = 'open'
            ORDER BY g.rowid`,
        )
        .all(),
    );
  }

  goalHasPublishActivity(id: string): boolean {
    return this.#read(() =>
      Boolean(
        this.#db
          .query(
            `SELECT 1 FROM events WHERE subject_kind = 'goal' AND subject_id = ?
             AND kind LIKE 'publish.%' AND kind != 'publish.awaiting-finish' LIMIT 1`,
          )
          .get(this.#goalId(identifier(id))),
      ),
    );
  }

  goalPublishRecord(id: string): GoalPublishRecord | null {
    return this.#read(() => {
      const row = this.#db
        .query<{ at: string; data: string }>(
          `SELECT at, data FROM events WHERE subject_id = ? AND subject_kind = 'goal'
          AND kind LIKE 'publish.%' AND json_type(data, '$.record') = 'object' ORDER BY rowid DESC LIMIT 1`,
        )
        .get(id);
      if (!row) return null;
      const { record } = JSON.parse(row.data) as { record: GoalPublishRecord };
      const discard = record.closeDiscard;
      // Resume a staged discard only with its matching operator authorization.
      if (
        discard &&
        !this.#db
          .query(
            `SELECT 1 FROM goal_publish_audit WHERE goal_id = ?
             AND kind = 'publish.authorized'
             AND json_extract(data, '$.step') = 'close-discard'
             AND json_extract(data, '$.origin') = 'operator-ui'
             AND json_extract(data, '$.prNumber') = ?
             AND json_extract(data, '$.head') = ?
             AND json_extract(data, '$.record.closeDiscard.authorizedAt') = ?
             LIMIT 1`,
          )
          .get(id, discard.prNumber, discard.head, discard.authorizedAt)
      )
        delete record.closeDiscard;
      const code = record.failure;
      // Older journal records stored PR action failures as publish failures.
      if (code === "publish-merge-failed" || code === "publish-close-failed") {
        delete record.failure;
        record.prActionFailure ??= { code, at: row.at };
      }
      return record;
    });
  }

  #goalPrBlocksChanges(id: string, record = this.goalPublishRecord(id)) {
    return (
      Boolean(record?.closeDiscard) ||
      record?.pr?.state === "open" ||
      record?.pr?.state === "merged" ||
      record?.pendingMutation?.step === "open-pr"
    );
  }

  #assertGoalPrAllowsChanges(id: string) {
    if (this.#goalPrBlocksChanges(id))
      throw new OrchestratorStoreError("goal-pr-open");
  }

  #assertGoalNotClosing(id: string) {
    this.#assertGoalNotDiscarding(id);
    if (this.goalPublishRecord(id)?.closeDiscard)
      throw new OrchestratorStoreError("goal-busy");
  }

  goalPreviousPushedHead(id: string) {
    return this.#read(
      () =>
        this.#db
          .query<{ head: string }>(
            `SELECT json_extract(data, '$.record.pushedHead') AS head
             FROM events WHERE subject_id = ? AND subject_kind = 'goal'
             AND kind = 'publish.pushed' ORDER BY rowid DESC LIMIT 1 OFFSET 1`,
          )
          .get(id)?.head,
    );
  }

  recordGoalPublish(
    id: string,
    kind: PublishEventKind,
    record: GoalPublishRecord | null,
    detail: { humanReviewPaths?: readonly string[] } & Record<
      string,
      unknown
    > = {},
    authorization?: PublishAuthorization,
  ) {
    if (this.#v2Runtime) throw new OrchestratorStoreError(workflowV1Removed);
    const reviewPr = authorization?.reviewPr;
    const target =
      authorization?.armAutoMerge || authorization?.mergeConfirmation
        ? {
            goalId: this.#goalId(identifier(id)),
            pr: reviewPr ?? this.goalPublishRecord(id)?.pr,
          }
        : undefined;
    this.#writeWithReview(target ? [target] : [], (at) => {
      this.#assertNoRunningV2HostCheck();
      if (kind === "publish.authorized" || kind === "publish.title-set") {
        const block = this.#hostCheckJob();
        const disarm =
          kind === "publish.authorized" &&
          record === null &&
          authorization === undefined &&
          detail.step === "auto-merge" &&
          detail.autoMerge === "off";
        if (block && (block.status === "running" || !disarm))
          throw new OrchestratorStoreError("host-check-blocked");
      }
      const goal = required(this.#goal(identifier(id)));
      if (record && record.destination.branch !== remoteGoalBranch(goal))
        throw new OrchestratorStoreError("context-mismatch");
      if (
        kind === "publish.authorized" &&
        (detail.step === "close-discard" || detail.step === "delete-branch")
      ) {
        if (
          detail.step === "close-discard" &&
          this.goalPublishRecord(id)?.pendingMutation
        )
          throw new OrchestratorStoreError("publish-busy");
        this.#assertGoalCloseDiscardPreflight(id, gitCommit(detail.head));
      }
      if (authorization) {
        const integrationHead = this.goalIntegrationHead(id);
        const head = gitCommit(authorization.head);
        if (authorization.prNumber !== undefined) {
          const latest = this.goalPublishRecord(id);
          if (
            goal.status === "cancelled" ||
            latest?.pr?.state !== "open" ||
            latest.pr.number !== authorization.prNumber ||
            latest.prActionOutcome === "unknown"
          )
            throw new OrchestratorStoreError("invalid-transition");
          if (
            latest.pr.head !== head ||
            latest.pushedHead !== head ||
            (authorization.requireFinished && integrationHead !== head)
          )
            throw new OrchestratorStoreError("export-head-mismatch");
        }
        if (
          goal.status === "cancelled" ||
          this.#goalIntegrationInProgress(id) ||
          (integrationHead ?? goal.baseCommit) !== head
        )
          throw new OrchestratorStoreError("export-head-mismatch");
        if (authorization.requireFinished && !this.goalIsPublishReady(id))
          throw new OrchestratorStoreError("invalid-transition");
        if (reviewPr && (reviewPr.head !== head || reviewPr.state !== "open"))
          throw new OrchestratorStoreError("export-head-mismatch");
        if (
          authorization.armAutoMerge &&
          this.goalPrHumanReviewPaths(id, reviewPr).length
        )
          throw new OrchestratorStoreError("human-review-required");
        if (authorization.mergeConfirmation) {
          const { origin, token, method } = authorization.mergeConfirmation;
          const paths = this.goalPrHumanReviewPaths(id, reviewPr);
          if (paths.length && origin !== "operator-ui")
            throw new OrchestratorStoreError("human-review-required");
          const pr = reviewPr ?? this.goalPublishRecord(id)?.pr;
          if (
            !pr ||
            token !==
              goalPrConfirmation(goal.ref, pr, method, humanReviewDigest(paths))
          )
            throw new OrchestratorStoreError("stale-confirmation");
        }
        if (
          authorization.autoMergeRevision !== undefined &&
          this.goalAutoMerge(id).revision !== authorization.autoMergeRevision
        )
          throw new OrchestratorStoreError("stale-confirmation");
      }
      const { humanReviewPaths, ...metadata } = detail;
      const data = {
        ...metadata,
        ...(humanReviewPaths?.length &&
          this.#humanReviewEvidence(at, "goal", goal.id, humanReviewPaths)),
        record:
          record &&
          Object.fromEntries(
            Object.entries(record).filter(([, value]) => value !== undefined),
          ),
      };
      this.#publishAudit(at, kind, goal.id, data);
      if (record?.pr?.state === "merged")
        this.#completeMergedGoal(goal, record, at);
    });
  }

  #publishAudit(at: string, kind: PublishEventKind, id: string, data: object) {
    const event = this.#event(at, kind, "goal", id, data);
    this.#run(
      "INSERT INTO goal_publish_audit VALUES (?, ?, ?, ?, ?)",
      event,
      id,
      kind,
      at,
      canonicalJson(data, eventDataLimit),
    );
  }

  goalMergeCompletion(key: string) {
    return this.#read(() => {
      const goal = this.#goal(identifier(key));
      if (goal?.status !== "active") return null;
      const { id, ref, baseCommit } = goal;
      const record = this.goalPublishRecord(id);
      // Queued or running work for the Goal must finish first.
      if (
        !record ||
        record.pr?.state !== "merged" ||
        this.#canCompleteMergedGoal(goal, record) ||
        this.#goalHasActiveWork(id)
      )
        return null;
      const { number, head } = record.pr;
      return {
        prNumber: number,
        mergedHead: head,
        goalHead: this.goalIntegrationHead(id) ?? baseCommit,
        confirm: goalMergeCompletionConfirmation(ref, number, head),
      };
    });
  }

  completeGoalAfterMerge(
    key: string,
    confirm: string,
    origin: "cli" | "operator-ui",
  ) {
    if (this.#v2Runtime) throw new OrchestratorStoreError(workflowV1Removed);
    return this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      const { id, ref } = required(this.#goal(identifier(key)));
      const preview = this.goalMergeCompletion(id);
      if (!preview || preview.confirm !== confirm)
        throw new OrchestratorStoreError("stale-confirmation");
      this.assertGoalScheduling(id);
      const { prNumber, mergedHead: head, goalHead } = preview;
      const data = { prNumber, head, goalHead, origin, manual: true };
      this.#publishAudit(at, "publish.completed-manually", id, data);
      this.#markGoalMerged(id, at, data);
      return { id, ref, status: "done" as const };
    });
  }

  #goalHasActiveWork(goalId: string) {
    return (
      this.#db
        .query<{ found: number }>(
          `SELECT 1 AS found FROM executions
           WHERE status IN ('queued', 'running') AND (goal_id = ?1 OR task_id IN
             (SELECT id FROM tasks WHERE goal_id = ?2))
           LIMIT 1`,
        )
        .get(goalId, goalId) !== null
    );
  }

  #canCompleteMergedGoal(goal: GoalRow, record: GoalPublishRecord) {
    const pr = record.pr;
    return (
      goal.status === "active" &&
      pr?.state === "merged" &&
      !mergedHeadDiffers(
        record,
        this.goalIntegrationHead(goal.id) ?? goal.baseCommit,
      ) &&
      this.goalIsPublishReady(goal.id)
    );
  }

  #completeMergedGoal(goal: GoalRow, record: GoalPublishRecord, at: string) {
    if (!this.#canCompleteMergedGoal(goal, record)) return;
    this.#markGoalMerged(goal.id, at, {
      prNumber: record.pr!.number,
      head: record.pr!.head,
    });
  }

  #markGoalMerged(id: string, at: string, detail: object) {
    this.#run("UPDATE goals SET status = 'done' WHERE id = ?", id);
    this.#event(at, "goal.status", "goal", id, { ...detail, status: "done" });
  }

  // Reconcile merged records written before the Goal status transition existed.
  reconcileMergedGoal(id: string) {
    const ready = this.#read(() => {
      const goal = this.#goal(id);
      const record = this.goalPublishRecord(id);
      return goal && record && this.#canCompleteMergedGoal(goal, record);
    });
    if (!ready) return;
    this.#write((at) => {
      const goal = this.#goal(id);
      const record = this.goalPublishRecord(id);
      if (goal && record) this.#completeMergedGoal(goal, record, at);
    });
  }

  goalExported(id: string) {
    return this.#read(() =>
      this.#db
        .query<{ branch: string; head: string }>(
          `SELECT json_extract(data, '$.branch') AS branch, json_extract(data, '$.to') AS head
       FROM events WHERE subject_id = ? AND subject_kind = 'goal' AND kind = 'goal.exported'
       ORDER BY rowid DESC LIMIT 1`,
        )
        .get(id),
    );
  }

  goalPublishEvidence(id: string) {
    return this.#read(() => {
      // Each candidate begins with an Executor run. Prefer the integration
      // verification when it follows the candidate's initial verification.
      // A v2 Check execution only records the VM run; its verdict lives in
      // check_runs, so it never counts as verification evidence here.
      const rows = this.#db
        .query<{
          id: string;
          verification: 0 | 1 | null;
          review: 0 | 1 | null;
          revisions: number;
        }>(
          `WITH task_attempts AS (
             SELECT t.id,
               coalesce(max(x.rowid), 0) AS finalAttempt,
               count(*) FILTER (WHERE json_extract(x.result_json, '$.revision') = 1) AS revisions
             FROM tasks t LEFT JOIN executions x ON x.task_id = t.id
               AND x.actor = 'Executor' AND x.mode = 'task'
             WHERE t.goal_id = ? GROUP BY t.id
           )
           SELECT a.id, a.revisions,
             (SELECT x.status = 'succeeded' FROM executions x
              WHERE x.task_id = a.id AND x.mode = 'verification' AND x.rowid > a.finalAttempt
                AND json_extract(x.result_json, '$.phase') IS NOT 'check'
                AND x.finished_at IS NOT NULL ORDER BY x.rowid DESC LIMIT 1) AS verification,
             (SELECT x.status = 'succeeded' AND json_extract(x.result_json, '$.review') IS 'pass'
              FROM executions x WHERE x.task_id = a.id AND x.mode = 'review'
                AND x.rowid > a.finalAttempt AND x.finished_at IS NOT NULL
              ORDER BY x.rowid DESC LIMIT 1) AS review
           FROM task_attempts a`,
        )
        .all(id);
      return new Map(
        rows.map(({ id, verification, review, revisions }) => [
          id,
          {
            verification: verification === null ? null : verification === 1,
            review: review === null ? null : review === 1,
            revisions,
          },
        ]),
      );
    });
  }

  auditGoalExport(
    goalId: string,
    branch: string,
    from: string | null,
    to: string,
    completed: boolean,
  ) {
    this.#write((at) => {
      const goal = required(this.#goal(identifier(goalId)));
      const { id } = goal;
      if (!this.#ownsGoalBranch(id) || branch !== goalBranch(id))
        throw new OrchestratorStoreError("context-mismatch");
      if (!completed) {
        if (goal.status === "cancelled")
          throw new OrchestratorStoreError("goal-inactive");
        if (this.#goalIntegrationInProgress(id))
          throw new OrchestratorStoreError("integration-uncertain");
        if ((this.goalIntegrationHead(id) ?? goal.baseCommit) !== to)
          throw new OrchestratorStoreError("export-head-mismatch");
      }
      this.#event(
        at,
        completed ? "goal.exported" : "goal.export-authorized",
        "goal",
        id,
        {
          branch,
          from: from === null ? null : gitCommit(from),
          to: gitCommit(to),
        },
      );
    });
  }

  pendingIntegrations(goalId?: string) {
    const id = goalId === undefined ? undefined : identifier(goalId);
    return this.#read(() =>
      this.#db
        .query<ProposalRow>(
          `SELECT ${proposalColumns} FROM proposals WHERE kind = 'integration' AND status = 'pending'
       AND (? IS NULL OR json_extract(content_json, '$.goalId') = ?) ORDER BY rowid`,
        )
        .all(id ?? null, id === undefined ? null : this.#goalId(id))
        .map((row) => {
          const proposal = proposalRecord(row);
          const gate = this.#proposalGate(proposal);
          return freeze({
            ...proposal,
            ...this.#proposalRefs(proposal),
            ...gate,
            ...proposalAnswerRequirements(
              proposal,
              gate.policy,
              gate.loosening,
              gate.source,
            ),
          });
        }),
    );
  }

  #permitsRegistrationAgentAnswer(row: RegistrationApprovalRow) {
    const proposal = proposalRecord(row);
    if (!this.isCurrentProposal(proposal)) return false;
    const { policy, source, loosening } = this.#proposalGate(proposal);
    return permitsAgentAnswer(
      proposal.source,
      {
        policy,
        ...proposalAnswerRequirements(proposal, policy, loosening, source),
      },
      row.previouslyReviewed ? "approve" : "reject",
    );
  }

  proposalAwaitsAgentApproval(proposalId: string): boolean {
    return this.#read(() => {
      const row = this.#db
        .query<RegistrationApprovalRow>(
          `SELECT ${registrationApprovalColumns} FROM proposals
         WHERE id = ? AND status = 'pending' AND kind IN ('goal', 'task')`,
        )
        .get(identifier(proposalId));
      return (
        row !== null &&
        this.#permitsRegistrationAgentAnswer(row) &&
        !this.exhaustedAgentApproval(proposalId)
      );
    });
  }

  pendingRegistrationApprovals(cursor: number, limit: number) {
    integer(cursor, 0, Number.MAX_SAFE_INTEGER);
    integer(limit, 1, 100);
    return this.#read(() => {
      const rows = this.#db
        .query<RegistrationApprovalRow & { cursor: number }>(
          `SELECT ${registrationApprovalColumns}, rowid AS cursor
         FROM proposals
         WHERE rowid > ? AND status = 'pending' AND kind IN ('goal', 'task')
           AND NOT ${registrationApprovalRetryBlocked}
           AND (kind <> 'task' OR NOT ${waitingGoal(proposalGoalId)})
         ORDER BY rowid LIMIT ?`,
        )
        .all(cursor, limit);
      const ids = rows.flatMap((row) =>
        this.#permitsRegistrationAgentAnswer(row) ? [row.id] : [],
      );
      return { ids, cursor: rows.length < limit ? 0 : rows.at(-1)!.cursor };
    });
  }

  latestProposalApprovalResult(proposalId: string): unknown {
    return this.#read(() => {
      const row = this.#db
        .query<{ resultJson: string | null }>(
          `
        SELECT e.result_json AS resultJson
        FROM proposal_approval_runs AS a
        JOIN executions AS e ON e.id = a.execution_id
        WHERE a.proposal_id = ?
        ORDER BY e.rowid DESC LIMIT 1
      `,
        )
        .get(identifier(proposalId));
      return row?.resultJson ? JSON.parse(row.resultJson) : null;
    });
  }

  canRequestIntegrationApproval(proposalId: string) {
    return this.#read(() => {
      const runs = this.#db
        .query<{ status: ExecutionStatus; code: string | null }>(
          `
          SELECT executions.status, json_extract(executions.result_json, '$.code') AS code FROM proposal_approval_runs
          JOIN executions ON executions.id = execution_id WHERE proposal_id = ?
        `,
        )
        .all(identifier(proposalId));
      const [first] = runs;
      if (!first) return true;
      return (
        runs.length === 1 &&
        (first.status === "failed" || first.status === "timed-out") &&
        first.code !== "interrupted" &&
        !isInstructionLayerCode(first.code)
      );
    });
  }

  exhaustedAgentApproval(proposalId: string): { code: string } | null {
    return this.#read(() => {
      const id = identifier(proposalId);
      const runs = this.#db
        .query<{
          kind: ProposalRow["kind"];
          status: ExecutionStatus;
          code: unknown;
        }>(
          `
          SELECT proposals.kind, e.status, json_extract(e.result_json, '$.code') AS code
          FROM proposals
          JOIN proposal_approval_runs AS a ON a.proposal_id = proposals.id
          JOIN executions AS e ON e.id = a.execution_id
          WHERE proposals.id = ? AND proposals.status = 'pending'
            AND (proposals.kind = 'integration' OR (
              proposals.kind IN ('goal', 'task') AND ${registrationApprovalRetryBlocked}
            ))
          ORDER BY e.rowid DESC
        `,
        )
        .all(id);
      const [latest] = runs;
      if (
        !latest ||
        (latest.status !== "failed" && latest.status !== "timed-out") ||
        runs.some(
          ({ status }) => status === "queued" || status === "running",
        ) ||
        (latest.kind === "integration" &&
          this.canRequestIntegrationApproval(id))
      )
        return null;
      return {
        code:
          typeof latest.code === "string" && latest.code
            ? latest.code
            : latest.status === "timed-out"
              ? latest.status
              : "actor-failed",
      };
    });
  }

  #approvalSuperseded(executionId: string) {
    return (
      this.#db
        .query(
          `SELECT 1 FROM events WHERE subject_id = (
           SELECT proposal_id FROM proposal_approval_runs WHERE execution_id = ?
         ) AND kind = 'proposal.decided' AND json_extract(data, '$.takeover') = 1`,
        )
        .get(executionId) !== null
    );
  }

  approvalSuperseded(executionId: string) {
    return this.#read(() => this.#approvalSuperseded(identifier(executionId)));
  }

  createExecution(request: {
    actor: ActorKind;
    mode: string;
    requestedBy: Origin;
    goalId?: string;
    taskId?: string;
    approvalProposalId?: string;
  }) {
    const input = fields(request, [
      "actor",
      "mode",
      "requestedBy",
      "goalId",
      "taskId",
      "approvalProposalId",
    ]);
    const actor = oneOf(input.actor, ACTOR_KINDS);
    const mode = identifier(input.mode);
    const origin = parseOrigin(input.requestedBy);
    if (
      mode === "approval" &&
      origin.kind !== "host" &&
      (actor === "Reviewer" || origin.kind === "actor")
    )
      throw new OrchestratorStoreError("approval-forbidden");
    const requestedTaskId = Object.hasOwn(input, "taskId")
      ? identifier(input.taskId)
      : null;
    const requestedGoalId = Object.hasOwn(input, "goalId")
      ? identifier(input.goalId)
      : null;
    const approvalProposalId =
      input.approvalProposalId === undefined
        ? null
        : identifier(input.approvalProposalId);
    const targets = approvalProposalId
      ? this.#proposalReviewTargets(approvalProposalId)
      : [];
    return this.#writeWithReview(targets, (at) => {
      const task =
        requestedTaskId === null ? null : required(this.#task(requestedTaskId));
      const taskId = task?.id ?? null;
      const suppliedGoalId =
        requestedGoalId === null ? null : this.#goalId(requestedGoalId);
      if (task && suppliedGoalId !== null && suppliedGoalId !== task.goalId)
        throw new OrchestratorStoreError("context-mismatch");
      const goalId = task?.goalId ?? suppliedGoalId;
      if (goalId !== null) {
        this.assertCurrentGoal(goalId);
        this.#assertGoalNotDiscarding(goalId);
      }
      if (approvalProposalId !== null)
        this.assertCurrentProposal(approvalProposalId);
      if (
        goalId !== null &&
        required(this.#goal(goalId)).status === "cancelled"
      )
        throw new OrchestratorStoreError("goal-inactive");
      if (approvalProposalId !== null) {
        const proposal = this.getProposalForAgentApproval(approvalProposalId, {
          allowRejectOnly: true,
        });
        if (
          actor !== "Reviewer" ||
          mode !== "approval" ||
          origin.kind !== "host" ||
          goalId !==
            (proposal.kind === "goal" ? null : proposal.content.goalId) ||
          taskId !==
            (proposal.kind === "integration" ? proposal.content.taskId : null)
        )
          throw new OrchestratorStoreError("context-mismatch");
        if (
          proposal.kind === "integration" &&
          !this.canRequestIntegrationApproval(approvalProposalId)
        )
          throw new OrchestratorStoreError("invalid-transition");
        if (
          proposal.kind !== "integration" &&
          this.#db
            .query(
              `SELECT 1 FROM proposal_approval_runs a JOIN executions e ON e.id = a.execution_id
           WHERE a.proposal_id = ? AND e.status IN ('queued', 'running')`,
            )
            .get(approvalProposalId)
        )
          throw new OrchestratorStoreError("invalid-transition");
      }
      const v2 = task && goalWorkflow(this.#db, task.goalId) === "v2";
      if (v2) {
        const stage =
          actor === "Executor" && mode === "task"
            ? "implement"
            : actor === "Reviewer" && mode === "verification"
              ? "check"
              : actor === "Reviewer" && mode === "review"
                ? "ai-review"
                : null;
        if (!stage || origin.kind !== "host")
          throw new OrchestratorStoreError("workflow-v2");
        this.assertToolchainProfile(taskRecord(task).content.profile);
        if (
          this.#hostCheckJob() ||
          this.#goalWaiting(task.goalId) ||
          !isStartableV2Task(this.#db, task.id, this.#maxActiveTasksPerGoal) ||
          v2Task(this.#db, task.id)?.stage !== stage
        )
          throw new OrchestratorStoreError("invalid-transition");
      } else if (
        (actor === "Executor" && mode === "task") ||
        mode === "verification"
      ) {
        if (mode === "verification" && actor !== "Reviewer")
          throw new OrchestratorStoreError("context-mismatch");
        if (task?.status !== "running" || origin.kind !== "host")
          throw new OrchestratorStoreError("invalid-transition");
      }
      if (actor === "Executor" && mode === "task") {
        this.#run(
          "UPDATE tasks SET attempts = attempts + 1 WHERE id = ?",
          task!.id,
        );
      }
      return this.#queueExecution(
        at,
        actor,
        mode,
        origin,
        goalId,
        taskId,
        approvalProposalId,
      );
    });
  }

  #queueExecution(
    at: string,
    actor: ActorKind,
    mode: string,
    origin: Origin,
    goalId: string | null,
    taskId: string | null,
    approvalProposalId: string | null = null,
    id: string = randomUUID(),
  ) {
    if (goalId !== null) {
      if (
        actor === "Planner" &&
        mode !== "goal-design" &&
        goalWorkflow(this.#db, goalId) === "v2"
      )
        throw new OrchestratorStoreError("workflow-v2");
      if (
        actor === "Planner" &&
        mode !== "goal-design" &&
        this.#goalWaiting(goalId)
      )
        throw new OrchestratorStoreError("goal-waiting");
      this.#assertGoalNotClosing(goalId);
    }
    this.#run(
      "INSERT INTO executions VALUES (?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, NULL)",
      id,
      actor,
      mode,
      canonicalJson(origin),
      goalId,
      taskId,
    );
    if (approvalProposalId !== null)
      this.#run(
        "INSERT INTO proposal_approval_runs VALUES (?, ?)",
        approvalProposalId,
        id,
      );
    this.#event(
      at,
      "execution.queued",
      "execution",
      id,
      { actor, goalId, taskId },
      { ...origin, executionId: id },
    );
    return freeze({ id, status: "queued" as const });
  }

  goalDecomposition(goalId: string) {
    const id = identifier(goalId);
    return this.#read(() => {
      const row = this.#db
        .query<{
          executionId: string | null;
          blockedReason: "enqueue-failed" | null;
          status: ExecutionStatus | null;
          retryable: 0 | 1;
          sizeFailureContent: string | null;
        }>(
          `
      SELECT d.execution_id AS executionId, d.blocked_reason AS blockedReason, e.status,
        CASE WHEN json_extract(e.result_json, '$.code') = 'planner-input-too-large'
          THEN g.content_json END AS sizeFailureContent,
        CASE WHEN g.status = 'active'
          AND (d.blocked_reason IS NOT NULL OR e.status IN ('failed', 'timed-out'))
          AND NOT EXISTS (SELECT 1 FROM tasks WHERE goal_id = d.goal_id)
          AND NOT EXISTS (
            SELECT 1 FROM executions AS x WHERE x.goal_id = d.goal_id
              AND x.actor = 'Planner' AND x.mode = 'task-decomposition' AND x.status = 'succeeded'
          )
        THEN 1 ELSE 0 END AS retryable
      FROM goal_decompositions d
      JOIN goals g ON g.id = d.goal_id
      LEFT JOIN executions e ON e.id = d.execution_id
      WHERE d.goal_id = ?
    `,
        )
        .get(id);
      if (!row) return null;
      const { sizeFailureContent, retryable, ...decomposition } = row;
      const tooLarge = storedGoalTextTooLarge(sizeFailureContent);
      return {
        ...decomposition,
        retryable: retryable === 1 && !tooLarge,
        ...(tooLarge && { failureCode: "planner-input-too-large" as const }),
      };
    });
  }

  schedulableGoalDecompositions() {
    return this.#read(() => {
      if (this.#hostCheckJob()) return [];
      return this.#db
        .query<{
          goalId: string;
          executionId: string | null;
        }>(
          `
      SELECT d.goal_id AS goalId, d.execution_id AS executionId
      FROM goal_decompositions d
      JOIN goals g ON g.id = d.goal_id
      LEFT JOIN executions e ON e.id = d.execution_id
      WHERE g.status = 'active' AND d.blocked_reason IS NULL
        AND NOT ${waitingGoal("d.goal_id")}
        AND (d.execution_id IS NULL OR e.status = 'queued')
      ORDER BY d.execution_id IS NULL, d.rowid
    `,
        )
        .all();
    });
  }

  unresolvedGoalDecompositionExecution(goalId: string) {
    const id = identifier(goalId);
    return this.#read(() => {
      const intent = this.#db
        .query<{
          id: string;
          blockedReason: string | null;
          pending: 0 | 1;
          sizeFailureContent: string | null;
        }>(
          `SELECT d.reserved_id AS id, d.blocked_reason AS blockedReason,
             CASE WHEN d.execution_id IS NULL OR e.status IN ('queued', 'running')
               THEN 1 ELSE 0 END AS pending,
             CASE WHEN json_extract(e.result_json, '$.code') = 'planner-input-too-large'
               THEN g.content_json END AS sizeFailureContent
           FROM goal_decompositions d JOIN goals g ON g.id = d.goal_id
           LEFT JOIN executions e ON e.id = d.execution_id
           WHERE d.goal_id = ?`,
        )
        .get(id);
      if (
        !intent ||
        (!intent.pending && !storedGoalTextTooLarge(intent.sizeFailureContent))
      )
        return null;
      if (intent.blockedReason)
        throw new OrchestratorStoreError("invalid-transition");
      return intent.id;
    });
  }

  pendingGoalDecompositionExecution(executionId: string) {
    const id = identifier(executionId);
    return this.#read(() => {
      const pending = this.#db
        .query<{
          goalRef: string;
          goalStatus: GoalRow["status"];
          blockedReason: string | null;
        }>(
          `SELECT g.ref AS goalRef, g.status AS goalStatus, d.blocked_reason AS blockedReason
           FROM goal_decompositions d JOIN goals g ON g.id = d.goal_id
           WHERE d.reserved_id = ? AND d.execution_id IS NULL`,
        )
        .get(id);
      if (!pending) return null;
      const { goalRef, goalStatus, blockedReason } = pending;
      return {
        id,
        ref: goalRef,
        goalRef,
        status:
          goalStatus === "active"
            ? blockedReason
              ? "failed"
              : "queued"
            : "cancelled",
        result:
          blockedReason && goalStatus === "active"
            ? { code: blockedReason }
            : null,
      } as const;
    });
  }

  enqueueGoalDecomposition(goalId: string): string | null {
    const key = identifier(goalId);
    return this.#write((at) => {
      const id = this.#goalId(key);
      if (
        this.#hostCheckJob() ||
        this.#goal(id)?.status !== "active" ||
        this.#goalWaiting(id) ||
        this.goalPublishRecord(id)?.closeDiscard
      )
        return null;
      const intent = this.#db
        .query<{
          reservedId: string;
          executionId: string | null;
          status: ExecutionStatus | null;
        }>(
          `SELECT d.reserved_id AS reservedId, d.execution_id AS executionId, e.status
           FROM goal_decompositions d LEFT JOIN executions e ON e.id = d.execution_id
           WHERE d.goal_id = ? AND d.blocked_reason IS NULL`,
        )
        .get(id);
      if (!intent) return null;
      if (intent.executionId)
        return intent.status === "queued" ? intent.executionId : null;
      try {
        return this.#db
          .transaction(() => {
            const { id: executionId } = this.#queueExecution(
              at,
              "Planner",
              "task-decomposition",
              { kind: "host" },
              id,
              null,
              null,
              intent.reservedId,
            );
            this.#run(
              "UPDATE goal_decompositions SET execution_id = ? WHERE goal_id = ?",
              executionId,
              id,
            );
            return executionId;
          })
          .deferred();
      } catch {
        // The savepoint rolls back admission, including any queued execution.
        const reason = "enqueue-failed";
        this.#run(
          "UPDATE goal_decompositions SET blocked_reason = ? WHERE goal_id = ?",
          reason,
          id,
        );
        this.#event(at, "goal.decomposition-blocked", "goal", id, { reason });
        return null;
      }
    });
  }

  retryGoalDecomposition(goalId: string) {
    const key = identifier(goalId);
    return this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      const id = this.#goalId(key);
      this.#activeGoal(id);
      this.#assertGoalNotClosing(id);
      const intent = this.goalDecomposition(id);
      if (!intent) throw new OrchestratorStoreError("not-found");
      if (!intent.retryable)
        throw new OrchestratorStoreError("invalid-transition");
      this.#run(
        `UPDATE goal_decompositions SET execution_id = NULL, blocked_reason = NULL,
           reserved_id = CASE WHEN execution_id IS NULL THEN reserved_id ELSE ? END
         WHERE goal_id = ?`,
        randomUUID(),
        id,
      );
      this.#event(at, "goal.decomposition-retried", "goal", id, {
        origin: "operator-ui",
        previousReason: intent.blockedReason ?? intent.status,
        ...(intent.executionId && { previousExecutionId: intent.executionId }),
      });
      return { id };
    });
  }

  #execution(id: string) {
    return this.#db
      .query<ExecutionRow>(
        `SELECT ${executionColumns} FROM executions WHERE id = ?`,
      )
      .get(id);
  }

  startExecution(executionId: string, agent?: ExecutionAgent): void {
    const id = identifier(executionId);
    this.#write((at) => {
      const row = required(this.#execution(id));
      const goalId = row.taskId ? this.#task(row.taskId)?.goalId : row.goalId;
      if (goalId) this.assertCurrentGoal(goalId);
      if (row.status !== "queued")
        throw new OrchestratorStoreError("invalid-transition");
      this.#run(
        "UPDATE executions SET status = 'running', started_at = ? WHERE id = ?",
        at,
        id,
      );
      this.#event(
        at,
        "execution.started",
        "execution",
        id,
        agent
          ? {
              harness: oneOf(agent.harness, ["claude", "codex"] as const),
              model: identifier(agent.model),
            }
          : {},
        { ...parseOrigin(JSON.parse(row.requestedByJson)), executionId: id },
      );
    });
  }

  recordExecutionInstructionLayers(
    executionId: string,
    invocationId: string,
    instructionLayers: InstructionLayersRecord,
    outputLanguage?: OutputLanguageChoice,
  ): void {
    const id = identifier(executionId);
    const invocation = identifier(invocationId);
    if (!validInstructionLayersRecord(instructionLayers))
      throw new ContractError();
    const language = outputLanguage && outputLanguageRecord(outputLanguage);
    this.#write((at) => {
      const row = required(this.#execution(id));
      if (
        row.status !== "running" ||
        row.actor === "Concierge" ||
        row.actor === "Researcher" ||
        row.mode === "verification" ||
        !validInstructionLayersRecord(
          instructionLayers,
          row.actor === "Executor" ? "Worker" : row.actor,
        )
      )
        throw new OrchestratorStoreError("invalid-transition");
      this.#event(
        at,
        "execution.instruction-layers",
        "execution",
        id,
        {
          invocationId: invocation,
          instructionLayers,
          ...(language && { outputLanguage: language }),
        },
        { ...parseOrigin(JSON.parse(row.requestedByJson)), executionId: id },
      );
    });
  }

  #executionMaxTokens(row: ExecutionRow): number | null {
    if (row.taskId !== null)
      return taskRecord(required(this.#task(row.taskId))).content.budgets
        .maxTokens;
    if (row.goalId !== null)
      return goalRecord(required(this.#goal(row.goalId))).content.scope.budgets
        .maxTokens;
    return null;
  }

  #executionUsage(row: ExecutionRow, result: unknown) {
    const finished = row.startedAt !== null && row.finishedAt !== null;
    return compareTokenBudget(
      readTokenReport(result, finished),
      this.#executionMaxTokens(row),
    );
  }

  finishExecution(
    executionId: string,
    status: FinalExecutionStatus,
    result?: unknown,
  ): void {
    this.#finishExecution(executionId, status, result);
  }

  async failExecutionAfterGoalBranchChange(
    executionId: string,
    result: Record<string, unknown>,
  ) {
    // The open branch transaction owns SQLite's writer. Finish as soon as it
    // settles, without taking a Goal branch lock or retrying the original result.
    while (this.#goalBranchWriteDone) await this.#goalBranchWriteDone;
    this.#finishExecution(executionId, "failed", result);
  }

  #finishExecution(
    executionId: string,
    status: FinalExecutionStatus,
    result?: unknown,
  ): void {
    const id = identifier(executionId);
    const requested = oneOf(status, finalExecutionStatuses);
    if (
      result &&
      typeof result === "object" &&
      Object.hasOwn(result, "instructionLayers")
    )
      throw new ContractError();
    const resultJson =
      result === undefined ? null : canonicalJson(result, 256 * 1024);
    this.#write((at) => {
      const row = required(this.#execution(id));
      const superseded =
        row.mode === "approval" && this.#approvalSuperseded(id);
      const goalId =
        row.goalId ?? (row.taskId && this.#task(row.taskId)?.goalId);
      const discarded = goalId && v2GoalDiscardOrigin(this.#db, goalId);
      const next = superseded || discarded ? "cancelled" : requested;
      if (
        row.status !== "running" &&
        !(row.status === "queued" && next === "cancelled")
      )
        throw new OrchestratorStoreError("invalid-transition");
      let recorded: unknown =
        resultJson === null ? null : JSON.parse(resultJson);
      const layerEvent = this.#db
        .query<{ data: string }>(
          `
        SELECT data FROM events
        WHERE subject_kind = 'execution' AND subject_id = ?
          AND kind = 'execution.instruction-layers'
        ORDER BY rowid DESC LIMIT 1
      `,
        )
        .get(id);
      if (layerEvent) {
        const { instructionLayers } = JSON.parse(layerEvent.data);
        if (!validInstructionLayersRecord(instructionLayers))
          throw new ContractError();
        if (
          !recorded ||
          typeof recorded !== "object" ||
          Array.isArray(recorded)
        )
          throw new ContractError();
        recorded = { ...recorded, instructionLayers };
      }
      if (superseded) {
        const original =
          recorded && typeof recorded === "object"
            ? (recorded as { code?: unknown })
            : {};
        // Keep the Reviewer's own failure, such as credential-leak, visible.
        recorded = {
          ...original,
          code: "approval-superseded",
          ...(typeof original.code === "string" &&
          original.code !== "approval-superseded"
            ? { supersededCode: original.code }
            : {}),
        };
      }
      const report = this.#executionUsage(row, recorded);
      const taskId = row.taskId;
      const maxTokens = report.maxTokens;
      const previousTokens =
        taskId !== null &&
        maxTokens !== null &&
        report.tokens !== null &&
        report.tokens > 0
          ? this.#taskWindowUsage(taskId, maxTokens, id).tokens
          : null;
      const usageResult =
        recorded &&
        typeof recorded === "object" &&
        Object.hasOwn(recorded, "usage")
          ? canonicalJson({ ...recorded, ...report }, 256 * 1024)
          : superseded || layerEvent
            ? canonicalJson(recorded, 256 * 1024)
            : resultJson;
      this.#run(
        "UPDATE executions SET status = ?, result_json = ?, finished_at = ? WHERE id = ?",
        next,
        usageResult,
        at,
        id,
      );
      const correlation = {
        ...parseOrigin(JSON.parse(row.requestedByJson)),
        executionId: id,
      };
      this.#event(
        at,
        "execution.finished",
        "execution",
        id,
        { status: next, ...(discarded && { code: "goal-discarding" }) },
        correlation,
      );
      if (discarded && goalId)
        finalizeV2GoalDiscard(this.#db, this.#workflowAudit(at), goalId);

      if (
        taskId !== null &&
        maxTokens !== null &&
        report.tokens !== null &&
        previousTokens !== null &&
        previousTokens <= maxTokens &&
        previousTokens + report.tokens > maxTokens
      ) {
        const window = this.#taskWindowUsage(taskId, maxTokens, id);
        if (window.overBudget)
          this.#event(
            at,
            "task.budget-exceeded",
            "task",
            taskId,
            window,
            correlation,
          );
      }
    });
  }

  startSession(
    actor: ActorKind,
    runtimeId: string,
    exclusive: boolean | "interactive" | "scheduler" = false,
  ) {
    const kind = oneOf(actor, ACTOR_KINDS);
    const runtime = identifier(runtimeId);
    const sessionKind = typeof exclusive === "boolean" ? "resident" : exclusive;
    if (sessionKind !== "resident" && kind !== "Concierge")
      throw new ContractError();
    const ownsWork = exclusive === true || exclusive === "scheduler";
    const { id, scrubbed } = this.#write((at) => {
      if (
        exclusive &&
        this.#db
          .query(
            `
        SELECT 1 WHERE EXISTS (
          SELECT 1 FROM actor_sessions WHERE actor = ?1 AND status = 'active'
            AND (session_kind = 'resident' OR ?2 = 'resident' OR session_kind = ?2)
          ) OR (?3 AND (
          EXISTS (SELECT 1 FROM executions WHERE (${interruptedExecution})
            AND (NOT ?4 OR ${currentExecutionSql}))
          OR EXISTS (SELECT 1 FROM tasks WHERE status = 'running'
            AND (NOT ?4 OR ${currentGoalSql("tasks.goal_id")}))
        ))
      `,
          )
          .get(kind, sessionKind, Number(ownsWork), Number(this.#v2Runtime))
      )
        throw new OrchestratorStoreError("session-busy");
      const scrubbed =
        ownsWork &&
        kind === "Concierge" &&
        this.#recoverInterruptedResearch(at);
      const id = randomUUID();
      this.#run(
        `INSERT INTO actor_sessions (id, actor, runtime_id, status, started_at, session_kind)
          VALUES (?, ?, ?, 'active', ?, ?)`,
        id,
        kind,
        runtime,
        at,
        sessionKind,
      );
      this.#event(
        at,
        "session.started",
        "session",
        id,
        { actor: kind, ...(sessionKind !== "resident" && { sessionKind }) },
        { sessionId: id },
      );
      return { id, scrubbed };
    });
    if (scrubbed) this.#checkpointResearchScrub();
    return freeze({ id, status: "active" as const });
  }

  #sessionSnapshotCommit(id: string): string | null {
    return (
      this.#db
        .query<{ snapshotCommit: string | null }>(
          "SELECT snapshot_commit AS snapshotCommit FROM actor_sessions WHERE id = ?",
        )
        .get(id)?.snapshotCommit ?? null
    );
  }

  sessionSnapshotCommit(sessionId: string): string | null {
    return this.#read(() => this.#sessionSnapshotCommit(identifier(sessionId)));
  }

  activeConciergeSnapshotCommit(): string | null {
    return this.#read(
      () =>
        this.#db
          .query<{ snapshotCommit: string }>(
            `SELECT snapshot_commit AS snapshotCommit FROM actor_sessions
         WHERE actor = 'Concierge' AND status = 'active' AND snapshot_commit IS NOT NULL
         ORDER BY rowid DESC LIMIT 1`,
          )
          .get()?.snapshotCommit ?? null,
    );
  }

  pendingGoalSnapshotCommits(sessionId: string): string[] {
    const id = identifier(sessionId);
    return this.#read(() =>
      this.#db
        .query<{ commit: string }>(
          `SELECT DISTINCT json_extract(e.data, '$.snapshotCommit') AS "commit"
         FROM events e JOIN proposals p ON e.subject_id = p.id
         WHERE e.subject_kind = 'proposal' AND e.kind = 'goal.proposed'
           AND e.session_id = ? AND p.kind = 'goal' AND p.status = 'pending'
           AND json_type(e.data, '$.snapshotCommit') = 'text'`,
        )
        .all(id)
        .map(({ commit }) => commit),
    );
  }

  recordSessionBaseEvent(
    sessionId: string,
    event:
      | {
          kind: "base-authorized";
          step: "fetch-base" | "pin-base";
          remote: string;
          base: string;
          commit: string;
        }
      | {
          kind: "base-refresh-failed";
          source: SessionSnapshotSource["source"];
          code: SessionBaseFailureCode;
        }
      | {
          kind: "base-tree-removed";
          reason: "retired" | "over-cap";
          commit: string;
          bytes: number;
        }
      | {
          kind: "base-tree-removed";
          reason: "previous-run";
          entry: string;
        },
  ): void {
    const id = identifier(sessionId);
    const { kind, ...fields } = event;
    let data = fields;
    if (kind === "base-tree-removed") {
      if (
        !("reason" in fields) ||
        !SESSION_BASE_TREE_REMOVAL_REASONS.includes(fields.reason)
      )
        throw new ContractError();
      if (fields.reason === "previous-run") {
        if (
          typeof fields.entry !== "string" ||
          !snapshotDirectoryId.test(fields.entry) ||
          "commit" in fields ||
          "bytes" in fields
        )
          throw new ContractError();
        data = { reason: fields.reason, entry: fields.entry };
      } else {
        const { reason, bytes } = fields;
        const commit = gitCommit(fields.commit);
        if (!Number.isSafeInteger(bytes) || bytes < 0 || "entry" in fields)
          throw new ContractError();
        data = { reason, commit, bytes };
      }
    }
    this.#write((at) => {
      if (kind === "base-authorized" && this.#hostCheckJob())
        throw new OrchestratorStoreError("host-check-blocked");
      if (kind !== "base-refresh-failed" && !this.isActiveConciergeSession(id))
        throw new OrchestratorStoreError("session-inactive");
      this.#event(at, `session.${kind}`, "session", id, data, {
        sessionId: id,
      });
    });
  }

  recordSessionInstructionLayers(
    sessionId: string,
    layers: InstructionLayersRecord,
    outputLanguage?: OutputLanguageChoice,
  ): void {
    const id = identifier(sessionId);
    const record = instructionLayersRecord(layers);
    if (
      record.base === null ||
      !validInstructionLayersRecord(record, "Concierge")
    )
      throw new ContractError();
    const language = outputLanguage && outputLanguageRecord(outputLanguage);
    this.#write((at) => {
      if (!this.isActiveConciergeSession(id))
        throw new OrchestratorStoreError("session-inactive");
      this.#event(
        at,
        "session.instruction-layers",
        "session",
        id,
        {
          instructionLayers: record,
          ...(language && { outputLanguage: language }),
        },
        { sessionId: id },
      );
    });
  }

  recordSessionSnapshot(
    sessionId: string,
    commit: string,
    source: SessionSnapshotSource = { source: "local-main" },
  ): void {
    const id = identifier(sessionId);
    const snapshotCommit = gitCommit(commit);
    this.#write((at) => {
      const { changes } = this.#db
        .query(
          "UPDATE actor_sessions SET snapshot_commit = ? WHERE id = ? AND actor = 'Concierge' AND status = 'active'",
        )
        .run(snapshotCommit, id);
      if (changes !== 1) throw new OrchestratorStoreError("session-inactive");
      this.#event(
        at,
        "session.snapshot",
        "session",
        id,
        { snapshotCommit, ...source },
        { sessionId: id },
      );
    });
  }

  recordGoalCommit(
    goalId: string,
    commit: string,
    kind: "planning" | "base",
    { activeOnly = false } = {},
  ): boolean {
    const key = identifier(goalId);
    const value = gitCommit(commit);
    return this.#write((at) => {
      const { id, status, planningCommit, baseCommit } = required(
        this.#goal(key),
      );
      if (activeOnly && status !== "active") return false;
      const pinned = baseCommit ?? planningCommit;
      if (pinned !== null && pinned !== value) {
        if (activeOnly) return true;
        throw new OrchestratorStoreError("context-mismatch");
      }
      if (kind === "planning" ? pinned !== null : baseCommit !== null)
        return true;
      if (kind === "planning") {
        this.#run(
          "UPDATE goals SET planning_commit = ? WHERE id = ?",
          value,
          id,
        );
        this.#event(at, "goal.planning-pinned", "goal", id, {
          planningCommit: value,
        });
      } else {
        this.#run("UPDATE goals SET base_commit = ? WHERE id = ?", value, id);
        this.#event(at, "goal.base-pinned", "goal", id, { baseCommit: value });
      }
      return true;
    });
  }

  recordGoalPlanningPinDeferred(
    goalId: string,
    code: StoreErrorCode | "base-unavailable" | "unexpected",
  ): void {
    const id = identifier(goalId);
    this.#write((at) =>
      this.#event(at, "goal.planning-pin-deferred", "goal", id, { code }),
    );
  }

  #ownsGoalBranch(id: string): boolean {
    return (
      this.#db
        .query<{ id: string }>(
          "SELECT id FROM goals WHERE substr(id, 1, 8) = substr(?, 1, 8) ORDER BY rowid LIMIT 1",
        )
        .get(id)?.id === id
    );
  }

  goalOwnsBranch(id: string): boolean {
    return this.#read(() => this.#ownsGoalBranch(this.#goalId(identifier(id))));
  }

  #eligibleGoalBase(id: string, branchless: boolean): string | null {
    if (goalWorkflow(this.#db, id) === "v2")
      throw new OrchestratorStoreError("workflow-v2");
    const goal = this.#goal(id);
    if (goal && this.#goalWaiting(goal.id))
      throw new OrchestratorStoreError("goal-waiting");
    this.#assertGoalPrAllowsChanges(id);
    this.#assertGoalNotClosing(id);
    if (goal?.status === "cancelled")
      throw new OrchestratorStoreError("goal-inactive");
    if (
      goal?.status === "active" &&
      branchless &&
      this.#db
        .query(
          "SELECT 1 FROM tasks WHERE goal_id = ? AND status IN ('registered', 'running', 'awaiting-integration', 'awaiting-host-check') LIMIT 1",
        )
        .get(id)
    )
      throw new OrchestratorStoreError("goal-base-tasks-pending");
    if (goal?.status !== "active")
      throw new GoalBaseIneligibleError("goal-inactive");
    if (!this.#ownsGoalBranch(id))
      throw new GoalBaseIneligibleError("branch-not-owned");
    if (
      this.#db
        .query(
          "SELECT 1 FROM tasks WHERE goal_id = ? AND status IN ('running', 'awaiting-integration', 'awaiting-host-check') LIMIT 1",
        )
        .get(id)
    )
      throw new GoalBaseIneligibleError("task-in-progress");
    if (
      this.#db
        .query(
          "SELECT 1 FROM tasks WHERE goal_id = ? AND status = 'succeeded' LIMIT 1",
        )
        .get(id)
    )
      throw new GoalBaseIneligibleError("task-succeeded");
    if (
      this.#db
        .query(
          "SELECT 1 FROM proposals WHERE kind IN ('integration', 'host-check') AND (status = 'pending' OR ? IS NULL) AND json_extract(content_json, '$.goalId') = ? LIMIT 1",
        )
        .get(branchless ? null : goal.baseCommit, id)
    )
      throw new GoalBaseIneligibleError("integration-proposal");
    if (!branchless && goal.baseCommit !== null)
      return gitCommit(goal.baseCommit);
    if (
      this.#db
        .query(
          `SELECT 1 FROM tasks JOIN events ON events.subject_id = tasks.id
          WHERE tasks.goal_id = ? AND events.subject_kind = 'task'
            AND events.kind = 'task.status'
            AND json_extract(events.data, '$.status') IN ('awaiting-integration', 'awaiting-host-check', 'succeeded')
          LIMIT 1`,
        )
        .get(id)
    )
      throw new GoalBaseIneligibleError("integration-history");
    if (
      this.#db
        .query(
          `SELECT 1 FROM events WHERE subject_id = ? AND subject_kind = 'goal'
             AND kind = 'goal.base-updated' AND json_extract(data, '$.branchless') IS NOT 1
           LIMIT 1`,
        )
        .get(id)
    )
      throw new GoalBaseIneligibleError("base-already-updated");
    const pinned = branchless ? (goal.baseCommit ?? goal.planningCommit) : null;
    if (branchless && pinned === null)
      throw new GoalBaseIneligibleError("no-pinned-base");
    return pinned === null ? null : gitCommit(pinned);
  }

  goalBaseForUpdate(goalId: string, branchless = false): string | null {
    return this.#read(() =>
      this.#eligibleGoalBase(this.#goalId(identifier(goalId)), branchless),
    );
  }

  authorizeGoalBaseUpdate(
    goalId: string,
    from: string,
    to: string,
    kind: GoalBaseUpdateKind,
  ) {
    const id = identifier(goalId);
    this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      if (
        this.#eligibleGoalBase(id, kind === "branchless") !==
        (kind === "legacy" ? null : from)
      )
        throw new OrchestratorStoreError("goal-base-stale");
      this.#event(at, "goal.base-update-authorized", "goal", id, {
        from: gitCommit(from),
        to: gitCommit(to),
        origin: "operator-ui",
      });
    });
  }

  async updateGoalBase(
    goalId: string,
    from: string,
    to: string,
    moveRef: () => Promise<void>,
    kind: Exclude<GoalBaseUpdateKind, "branchless"> = "branch",
    channel: "cli" | "operator-ui" = "cli",
  ) {
    const id = this.#read(() => this.#goalId(identifier(goalId)));
    gitCommit(from);
    gitCommit(to);
    await this.#changeGoalBranch(
      () => {
        this.#assertNoRunningV2HostCheck();
        if (
          this.#eligibleGoalBase(id, false) !==
          (kind === "legacy" ? null : from)
        )
          throw new OrchestratorStoreError("goal-base-stale");
      },
      moveRef,
      (at) => {
        this.#run("UPDATE goals SET base_commit = ? WHERE id = ?", to, id);
        this.#event(at, "goal.base-updated", "goal", id, {
          from,
          to,
          ...(kind === "legacy" && { legacyBase: true }),
          ...(channel === "operator-ui" && { origin: channel }),
        });
      },
      "goal-base-record-failed",
    );
  }

  repinBranchlessGoal(
    goalId: string,
    from: string,
    to: string,
    recordedBase: string | null,
    channel: "cli" | "operator-ui",
  ) {
    const id = identifier(goalId);
    gitCommit(from);
    gitCommit(to);
    this.#write((at) => {
      this.#assertNoRunningV2HostCheck();
      if (
        this.#eligibleGoalBase(id, true) !== from ||
        this.#goal(id)?.baseCommit !== recordedBase
      )
        throw new OrchestratorStoreError("goal-base-stale");
      // The first Task will import the new pin and create the Goal ref.
      this.#run(
        "UPDATE goals SET planning_commit = ?, base_commit = NULL WHERE id = ?",
        to,
        id,
      );
      if (from !== to) this.#lapseGoalTaskProposals(id, at);
      this.#event(at, "goal.base-updated", "goal", id, {
        from,
        to,
        branchless: true,
        ...(channel === "operator-ui" && { origin: channel }),
      });
    });
  }

  #lapseGoalTaskProposals(
    goalId: string,
    at: string,
    reason = "goal-base-updated",
  ) {
    const lapsed = this.#db
      .query<{ id: string }>(
        `UPDATE proposals SET status = 'lapsed', decided_at = ?
         WHERE kind = 'task' AND status = 'pending'
           AND json_extract(content_json, '$.goalId') = ?
         RETURNING id`,
      )
      .all(at, goalId);
    for (const { id } of lapsed)
      this.#event(at, "proposal.lapsed", "proposal", id, {
        goalId,
        reason,
      });
  }

  v2GoalDiscardRequested(goalId: string): boolean {
    return this.#read(() => Boolean(v2GoalDiscardOrigin(this.#db, goalId)));
  }

  #assertGoalNotDiscarding(goalId: string) {
    if (v2GoalDiscardOrigin(this.#db, goalId))
      throw new OrchestratorStoreError("goal-discarding");
  }

  v2GoalDiscardTaskCount(goalId: string): number {
    return this.#read(
      () =>
        v2GoalDiscardTasks(this.#db, goalId).filter(({ id }) => {
          const state = v2Task(this.#db, id)!;
          return (
            state.holdReason !== "withdraw-pending" &&
            !deferV2GoalWithdrawal(this.#db, state)
          );
        }).length,
    );
  }

  discardV2Goal(goalKey: string, confirm: string, channel: unknown) {
    if (channel !== "operator-ui" && channel !== "cli")
      throw new OrchestratorStoreError("approval-forbidden");
    return this.workflowWrite((db, audit) => {
      this.#assertNoRunningV2HostCheck();
      const { id, ref, status } = required(this.#goal(identifier(goalKey)));
      if (goalWorkflow(db, id) !== "v2")
        throw new OrchestratorStoreError("invalid-params");
      if (confirm !== ref)
        throw new OrchestratorStoreError("confirmation-mismatch");
      if (!v2GoalDiscardOrigin(db, id)) {
        if (status !== "active")
          throw new OrchestratorStoreError("goal-inactive");
        const tasks: string[] = [];
        const deferred: string[] = [];
        for (const { id: taskId } of v2GoalDiscardTasks(db, id)) {
          const state = v2Task(db, taskId)!;
          if (deferV2GoalWithdrawal(db, state)) deferred.push(taskId);
          else if (state.holdReason !== "withdraw-pending") tasks.push(taskId);
        }
        // Leave room in the 4 KiB event for the origin and the other list's digest.
        const maxInlineIds = 96;
        audit.append("goal.discard-authorized", "goal", id, {
          workflow: "v2",
          origin: { kind: "operator", channel },
          ...(tasks.length + deferred.length > maxInlineIds
            ? {
                taskCount: tasks.length,
                taskDigest: contentDigest(tasks.toSorted()),
              }
            : { tasks }),
          ...(deferred.length > maxInlineIds
            ? {
                deferredCount: deferred.length,
                deferredDigest: contentDigest(deferred.toSorted()),
              }
            : { deferred }),
        });
        for (const taskId of tasks)
          requestV2TaskWithdrawal(
            db,
            audit,
            v2Task(db, taskId)!,
            "goal-discard",
          );

        const executions = db
          .query<{ id: string }>(
            `UPDATE executions SET status = 'cancelled', finished_at = ?2
              WHERE status = 'queued' AND ${goalExecution("?1")} RETURNING id`,
          )
          .all(id, audit.at);
        for (const { id: executionId } of executions)
          this.#event(
            audit.at,
            "execution.finished",
            "execution",
            executionId,
            {
              status: "cancelled",
            },
            { executionId },
          );
        this.#lapseGoalTaskProposals(id, audit.at, "goal-discard");
        const legacyTasks = db
          .query<{ id: string }>(
            `SELECT id FROM tasks WHERE goal_id = ? AND status = 'registered'
              AND NOT EXISTS (SELECT 1 FROM task_stages WHERE task_id = tasks.id)
              ORDER BY rowid`,
          )
          .all(id);
        for (const task of legacyTasks)
          this.#setTaskStatus(task.id, "cancelled", null, audit.at);
      }
      finalizeV2GoalDiscard(db, audit, id);
      return {
        id,
        ref,
        status:
          this.#goal(id)?.status === "cancelled"
            ? ("cancelled" as const)
            : ("discarding" as const),
      };
    });
  }

  recoverV2GoalDiscards() {
    if (
      this.#read(
        () =>
          recoverableV2GoalDiscards(this.#db).length ||
          this.#readyDeferredV2Withdrawals().length,
      )
    )
      this.#write((at) => this.#finalizeReadyV2GoalDiscards(at));
  }

  #readyDeferredV2Withdrawals() {
    return deferredV2GoalWithdrawals(this.#db)
      .map(({ id }) => v2Task(this.#db, id)!)
      .filter((state) => !deferV2GoalWithdrawal(this.#db, state));
  }

  #finalizeReadyV2GoalDiscards(at: string) {
    const audit = this.#workflowAudit(at);
    for (const state of this.#readyDeferredV2Withdrawals())
      requestV2TaskWithdrawal(this.#db, audit, state, "goal-discard");
    for (const { id } of recoverableV2GoalDiscards(this.#db))
      finalizeV2GoalDiscard(this.#db, audit, id);
  }

  #eligibleGoalDiscard(
    id: string,
    binding: GoalDiscardBinding | undefined,
    channel: SettingsOrigin,
    publisher?: GoalDiscardPublisherAttestation | null,
  ): void {
    this.#assertNoRunningV2HostCheck();
    if (goalWorkflow(this.#db, id) === "v2")
      throw new OrchestratorStoreError("workflow-v2");
    const { expectedClosedPrNumber, withoutPr } = binding ?? {};
    const record = this.goalPublishRecord(id);
    const pending = record?.closeDiscard;
    const closeDiscard =
      binding && "closeDiscard" in binding && binding.closeDiscard;
    if (pending && !closeDiscard) throw new OrchestratorStoreError("goal-busy");
    if (closeDiscard) {
      if (
        pending?.stage !== "discard" ||
        pending.prNumber !== expectedClosedPrNumber ||
        pending.head !== record?.pr?.head ||
        pending.head !== record.pushedHead ||
        channel !== "operator-ui"
      )
        throw new OrchestratorStoreError("stale-confirmation");
      if (this.#hostCheckJob())
        throw new OrchestratorStoreError("host-check-blocked");
      this.#assertGoalCloseDiscardPreflight(id, pending.head);
    }
    if (
      ((channel === "operator-ui" || binding !== undefined) &&
        withoutPr === undefined &&
        expectedClosedPrNumber === undefined) ||
      (withoutPr !== undefined &&
        (withoutPr !== true || expectedClosedPrNumber !== undefined))
    )
      throw new OrchestratorStoreError("invalid-params");
    if (expectedClosedPrNumber !== undefined) {
      // Preview omits the attestation. A write passes null if it is missing.
      const observedPr = publisher?.observedPr;
      if (publisher !== undefined && (!publisher?.locked || !observedPr))
        throw new OrchestratorStoreError("goal-pr-state-unavailable");
      const pr = record?.pr;
      if (pr?.state !== "closed" || pr.number !== expectedClosedPrNumber)
        throw new OrchestratorStoreError("stale-confirmation");
      if (
        observedPr &&
        (observedPr.state !== "closed" ||
          observedPr.number !== expectedClosedPrNumber ||
          observedPr.head !== pr.head)
      )
        throw new OrchestratorStoreError("stale-confirmation");
      // The PR was observed closed under the publisher lock, so a leftover
      // auto-merge marker is settled. Other leftover steps are not expected.
      const step = record?.pendingMutation?.step;
      if (publisher !== undefined && step && step !== "auto-merge")
        throw new OrchestratorStoreError("goal-busy");
    } else if (binding === undefined) {
      if (this.#goalPrBlocksChanges(id, record))
        throw new OrchestratorStoreError("goal-pr-open");
      if (record?.pr) throw new OrchestratorStoreError("stale-confirmation");
      if (
        publisher !== undefined &&
        !publisher?.locked &&
        record?.pendingMutation
      )
        throw new OrchestratorStoreError("goal-busy");
    }
    if (!closeDiscard) {
      this.#activeGoal(id);
      if (withoutPr && this.goalHasPublishActivity(id))
        throw new OrchestratorStoreError("stale-confirmation");
      this.#assertGoalDiscardWorkIdle(
        id,
        Boolean(withoutPr && channel === "operator-ui"),
      );
    }
  }

  assertGoalCloseDiscardPreflight(id: string, expectedHead: string): void {
    this.#read(() => this.#assertGoalCloseDiscardPreflight(id, expectedHead));
  }

  #assertGoalCloseDiscardPreflight(id: string, expectedHead: string): void {
    this.#assertGoalDiscardWorkIdle(id, true);
    if (
      (this.goalIntegrationHead(id) ?? this.#goal(id)?.baseCommit) !==
      expectedHead
    )
      throw new OrchestratorStoreError("stale-confirmation");
  }

  #assertGoalDiscardWorkIdle(
    id: string,
    blockQueuedDecomposition: boolean,
  ): void {
    this.#activeGoal(id);
    if (!this.#ownsGoalBranch(id))
      throw new OrchestratorStoreError("context-mismatch");
    // Pending host-check proposals are opened and lapsed with the task's
    // awaiting-host-check state. Workplace no-PR discard treats queued
    // decomposition as busy, as does close-and-discard. CLI and plain
    // closed-PR discard can cancel it.
    if (
      this.#db
        .query(
          `SELECT 1 WHERE EXISTS (
            SELECT 1 FROM tasks WHERE goal_id = ?1 AND status IN ('running', 'awaiting-integration', 'awaiting-host-check')
          ) OR EXISTS (
            SELECT 1 FROM executions AS x LEFT JOIN tasks AS t ON x.task_id = t.id
            WHERE (x.goal_id = ?1 OR t.goal_id = ?1) AND x.status IN ('queued', 'running')
              AND (?2 OR x.status = 'running' OR NOT EXISTS (
                SELECT 1 FROM goal_decompositions WHERE goal_id = ?1 AND execution_id = x.id
              ))
          ) OR EXISTS (
            SELECT 1 FROM proposals WHERE kind = 'integration' AND status = 'pending'
              AND json_extract(content_json, '$.goalId') = ?1
          )`,
        )
        .get(id, blockQueuedDecomposition ? 1 : 0)
    )
      throw new OrchestratorStoreError("goal-busy");
  }

  assertGoalDiscardable(
    goalId: string,
    binding: GoalDiscardBinding | undefined,
    channel: SettingsOrigin,
  ): void {
    this.#read(() =>
      this.#eligibleGoalDiscard(
        this.#goalId(identifier(goalId)),
        binding,
        channel,
      ),
    );
  }

  async discardGoal(
    goalId: string,
    expectedHead: string | null,
    deleteRef: (head: string | null) => Promise<void>,
    channel: SettingsOrigin = "cli",
    binding?: GoalDiscardBinding,
    publisher?: GoalDiscardPublisherAttestation,
  ): Promise<void> {
    const key = identifier(goalId);
    const head = expectedHead === null ? null : gitCommit(expectedHead);
    const origin = { kind: "operator", channel };
    const { expectedClosedPrNumber, withoutPr } = binding ?? {};
    const id = this.#write((at) => {
      const id = this.#goalId(key);
      this.#eligibleGoalDiscard(id, binding, channel, publisher ?? null);
      const observedPr = publisher?.observedPr;
      if (
        binding &&
        "closeDiscard" in binding &&
        binding.closeDiscard &&
        head !== null &&
        head !== observedPr?.head
      )
        throw new OrchestratorStoreError("stale-confirmation");
      const pendingMutation =
        withoutPr === undefined
          ? this.goalPublishRecord(id)?.pendingMutation?.step
          : undefined;
      this.#event(at, "goal.discard-authorized", "goal", id, {
        head,
        origin,
        ...(expectedClosedPrNumber !== undefined && { expectedClosedPrNumber }),
        ...(expectedClosedPrNumber !== undefined &&
          observedPr && {
            observedPr: {
              number: observedPr.number,
              state: observedPr.state,
              head: observedPr.head,
            },
          }),
        ...(withoutPr && { withoutPr }),
        ...(pendingMutation && { pendingMutation }),
      });
      return id;
    });
    let recheckFailed = false;
    try {
      await this.#changeGoalBranch(
        (at) => {
          try {
            this.#eligibleGoalDiscard(id, binding, channel, publisher ?? null);
          } catch (error) {
            recheckFailed = true;
            throw error;
          }
          const execution = this.goalDecomposition(id);
          if (execution?.status !== "queued" || !execution.executionId) return;
          const executionId = execution.executionId;
          try {
            this.#run(
              "UPDATE executions SET status = 'cancelled', finished_at = ? WHERE id = ?",
              at,
              executionId,
            );
            this.#event(
              at,
              "execution.finished",
              "execution",
              executionId,
              { status: "cancelled" },
              { executionId },
            );
          } catch {
            throw new OrchestratorStoreError("write-failed");
          }
        },
        () => deleteRef(head),
        (at) => {
          this.#run("UPDATE goals SET status = 'cancelled' WHERE id = ?", id);
          const registered = this.#db
            .query<{ id: string }>(
              "SELECT id FROM tasks WHERE goal_id = ? AND status = 'registered' ORDER BY rowid",
            )
            .all(id);
          for (const task of registered)
            this.#setTaskStatus(task.id, "cancelled", null, at);
          this.#event(at, "goal.status", "goal", id, {
            status: "cancelled",
            discardedHead: head,
            origin,
            ...(withoutPr && { withoutPr }),
          });
        },
        "goal-discard-record-failed",
      );
    } catch (error) {
      if (recheckFailed && error instanceof OrchestratorStoreError) {
        try {
          this.#write((at) =>
            this.#event(at, "goal.discard-refused", "goal", id, {
              code: error.code,
              origin,
            }),
          );
        } catch {
          // Preserve the eligibility error if the refusal cannot be recorded.
          // A failed audit write still quarantines the store (#writeFailed),
          // like every other audit write, so later writes fail closed.
        }
      }
      throw error;
    }
  }

  async #changeGoalBranch(
    check: (at: string) => void,
    changeRef: () => Promise<void>,
    record: (at: string) => void,
    recordError: "goal-base-record-failed" | "goal-discard-record-failed",
  ): Promise<void> {
    if (this.#closed) throw new OrchestratorStoreError("closed");
    if (this.#writeFailed) throw new OrchestratorStoreError("write-failed");
    if (this.#changingGoalBranch) throw new GoalBranchChangeInProgressError();

    // Hold the SQLite writer lock from the final eligibility check through
    // the Git CAS and audit commit. This prevents a concurrent Task claim.
    try {
      this.#db.exec("BEGIN IMMEDIATE");
    } catch {
      throw new OrchestratorStoreError("write-failed");
    }
    this.#changingGoalBranch = true;
    const settled = Promise.withResolvers<void>();
    this.#goalBranchWriteDone = settled.promise;
    let changed = false;
    try {
      check(new Date().toISOString());
      await changeRef();
      changed = true;
      record(new Date().toISOString());
      this.#db.exec("COMMIT");
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        this.#writeFailed = true;
      }
      if (changed) throw new OrchestratorStoreError(recordError);
      throw error;
    } finally {
      this.#changingGoalBranch = false;
      this.#goalBranchWriteDone = undefined;
      settled.resolve();
    }
  }

  recordConciergeDrainPending(sessionId: string): void {
    const id = identifier(sessionId);
    this.#write((at) => {
      if (!this.#activeConciergeSession(id, true))
        throw new OrchestratorStoreError("session-inactive");
      this.#event(
        at,
        "concierge.drain-pending",
        "session",
        id,
        { code: "concierge-drain-pending" },
        { sessionId: id },
      );
    });
  }

  endSession(
    sessionId: string,
    result?: {
      mode: string;
      status: "succeeded" | "failed" | "cancelled";
      exitCode: number | null;
      code?: string;
    },
  ): void {
    const id = identifier(sessionId);
    this.#write((at) => {
      const row = required(
        this.#db
          .query<{ status: string }>(
            "SELECT status FROM actor_sessions WHERE id = ?",
          )
          .get(id),
      );
      if (row.status !== "active")
        throw new OrchestratorStoreError("invalid-transition");
      this.#run(
        "UPDATE actor_sessions SET status = 'ended', ended_at = ? WHERE id = ?",
        at,
        id,
      );
      this.#event(at, "session.ended", "session", id, result ?? {}, {
        sessionId: id,
      });
    });
  }

  hasRunningConciergeExecution(sessionId: string): boolean {
    const id = identifier(sessionId);
    return this.#read(
      () =>
        !!this.#db
          .query(
            `SELECT 1 FROM executions WHERE status = 'running'
        AND json_extract(requested_by_json, '$.kind') = 'actor'
        AND json_extract(requested_by_json, '$.sessionId') = ? LIMIT 1`,
          )
          .get(id),
    );
  }

  hasRunningExecution(): boolean {
    return this.#read(
      () =>
        !!this.#db
          .query("SELECT 1 FROM executions WHERE status = 'running' LIMIT 1")
          .get(),
    );
  }

  hasQueuedOrRunningGoalExecution(): boolean {
    return this.#read(
      () =>
        !!this.#db
          .query(
            `SELECT 1 FROM executions AS x LEFT JOIN tasks AS t ON t.id = x.task_id
             WHERE x.status IN ('queued', 'running')
               AND coalesce(x.goal_id, t.goal_id) IS NOT NULL LIMIT 1`,
          )
          .get(),
    );
  }

  conciergeHandoffVersion(sessionId: string): number {
    const id = identifier(sessionId);
    return this.#read(
      () =>
        this.#db
          .query<{ version: number }>(
            `SELECT json_extract(data, '$.version') AS version FROM events
      WHERE session_id = ? AND kind = 'memory.put' AND subject_id = 'handoff'
      ORDER BY rowid DESC LIMIT 1`,
          )
          .get(id)?.version ?? 0,
    );
  }

  recordConciergeSignal(
    sessionId: string,
    signalId: string,
    phase: "paste" | "submitted" | "aborted" = "paste",
    abortReason?: SignalAbortReason,
    screenReason?: ScreenUntrustedReason,
  ): void {
    const id = identifier(sessionId);
    if (
      !isLifecycleSignalId(signalId) ||
      (abortReason !== undefined &&
        (phase !== "aborted" || !SIGNAL_ABORT_REASONS.includes(abortReason))) ||
      (screenReason !== undefined &&
        (abortReason !== "screen-untrusted" ||
          !SCREEN_UNTRUSTED_REASONS.includes(screenReason)))
    )
      throw new ContractError();
    this.#write((at) => {
      if (!this.isActiveConciergeSession(id))
        throw new OrchestratorStoreError("session-inactive");
      this.#event(
        at,
        phase === "paste"
          ? "concierge.host-signal"
          : `concierge.signal-${phase}`,
        "session",
        id,
        {
          signalId,
          reason: "recycle",
          ...(abortReason && { abortReason }),
          ...(screenReason && { screenReason }),
        },
        { sessionId: id },
      );
    });
  }

  /**
   * Record why a host signal waits. Recycle signals use the terminal's block
   * reasons; task-failure signals also wait for the operator, output and
   * Concierge executions, or a failed signal attempt.
   */
  recordConciergeSignalBlocked(
    sessionId: string,
    blockReason: TaskFailureSignalBlockReason,
    screenReason?: ScreenUntrustedReason,
    signal: "recycle" | "task-failure" = "recycle",
  ): void {
    const id = identifier(sessionId);
    if (
      (signal !== "recycle" && signal !== "task-failure") ||
      !(
        SIGNAL_BLOCK_REASONS.includes(blockReason as SignalBlockReason) ||
        (signal === "task-failure" &&
          TASK_FAILURE_WAIT_REASONS.includes(
            blockReason as (typeof TASK_FAILURE_WAIT_REASONS)[number],
          ))
      ) ||
      (screenReason !== undefined &&
        (blockReason !== "screen-untrusted" ||
          !SCREEN_UNTRUSTED_REASONS.includes(screenReason)))
    )
      throw new ContractError();
    this.#write((at) => {
      if (!this.isActiveConciergeSession(id))
        throw new OrchestratorStoreError("session-inactive");
      const floor =
        signal === "task-failure" ? this.#taskFailureSignalFloor() : undefined;
      const taskIds =
        floor === undefined
          ? []
          : this.#newTaskFailures(floor)
              .slice(0, 20)
              .map(({ id }) => id);
      this.#event(
        at,
        "concierge.signal-blocked",
        "session",
        id,
        {
          reason: signal,
          blockReason,
          ...(taskIds.length && { taskIds }),
          ...(screenReason && { screenReason }),
        },
        { sessionId: id },
      );
    });
  }

  recordConciergeLifecycle(
    phase: "begin" | "start" | "end",
    reason: RecycleReason,
    previousSessionId?: string,
    result?: { sessionId: string } | { errorCode: string },
  ): void {
    const id =
      previousSessionId === undefined
        ? undefined
        : identifier(previousSessionId);
    this.#write((at) => {
      this.#event(
        at,
        `concierge.recycle-${phase}`,
        id ? "session" : "policy",
        id ?? "workplace",
        { reason, ...result },
        id ? { sessionId: id } : {},
      );
    });
  }

  recordSessionAuditExport(sessionId: string, exported: boolean): void {
    const id = identifier(sessionId);
    this.#write((at) => {
      this.#event(
        at,
        "session.audit-export",
        "session",
        id,
        { exported },
        { sessionId: id },
      );
    });
  }

  #interrupted(): Reconciliation {
    const ids = (sql: string, ...params: number[]) =>
      this.#db
        .query<{ id: string }>(sql)
        .all(...params)
        .map(({ id }) => id);
    const checkRuns = interruptedV2GoalChecks(this.#db).map(({ id }) => id);
    return {
      sessions: ids(
        "SELECT id FROM actor_sessions WHERE status = 'active' ORDER BY id",
      ),
      executions: this.#db
        .query<Reconciliation["executions"][number]>(
          `SELECT id, status FROM executions WHERE (${interruptedExecution})
            AND (NOT ? OR ${currentExecutionSql}) ORDER BY id`,
        )
        .all(Number(this.#v2Runtime)),
      tasks: ids(
        `SELECT id FROM tasks WHERE status = 'running' AND (NOT ? OR EXISTS (
          SELECT 1 FROM goal_workflows w WHERE w.goal_id = tasks.goal_id AND w.workflow = 'v2'
        )) ORDER BY id`,
        Number(this.#v2Runtime),
      ),
      ...(checkRuns.length && { checkRuns }),
    };
  }

  reconciliationPreview() {
    return this.#read(() =>
      this.#db.transaction(() => this.#interrupted()).deferred(),
    );
  }

  #workplaceStopPreview() {
    const tasks = this.#db
      .query<{ id: string }>(
        "SELECT id FROM tasks WHERE status = 'running' ORDER BY id",
      )
      .all()
      .map(({ id }) => id);
    return {
      runningTasks: tasks.length,
      revision: createHash("sha256")
        .update(JSON.stringify(tasks))
        .digest("hex"),
    };
  }

  workplaceStopPreview() {
    return this.#read(() => this.#workplaceStopPreview());
  }

  recordWorkplaceStop(expected: string) {
    this.#write((at) => {
      const { runningTasks, revision } = this.#workplaceStopPreview();
      if (revision !== expected)
        throw new OrchestratorStoreError("stale-confirmation");
      this.#event(at, "workplace.stop-authorized", "policy", "workplace", {
        runningTasks,
        origin: "operator-ui",
      });
    });
  }

  recordWorkplaceEnvironmentBuild(input: {
    commit: string;
    key: string;
    destinations: readonly string[];
    noticeShown: boolean;
  }) {
    const commit = gitCommit(input.commit);
    if (
      !digestPattern.test(input.key) ||
      typeof input.noticeShown !== "boolean"
    )
      throw new ContractError();
    const destinations = input.destinations.map((value) => {
      const { hostname, port } = environmentDestination(value);
      return `${hostname}:${port}`;
    });
    this.#write((at) => {
      this.#event(at, environmentBuildAuthorization, "policy", "workplace", {
        commit,
        key: input.key,
        destinations,
        noticeShown: input.noticeShown,
        origin: "operator-ui",
      });
    });
  }

  interruptedIntegrations(taskIds: readonly string[]) {
    return this.#read(() =>
      taskIds.flatMap((taskId) => {
        const proposalId = this.#integrationProgress(taskId)?.proposalId;
        if (!proposalId) return [];
        const proposal = proposalRecord(required(this.#proposal(proposalId)));
        if (
          proposal.kind !== "integration" ||
          proposal.content.taskId !== taskId
        )
          throw new OrchestratorStoreError("context-mismatch");
        const task = taskRecord(required(this.#task(taskId)));
        return [
          { id: proposalId, content: proposal.content, retries: task.retries },
        ];
      }),
    );
  }

  reconcile(
    expected: Reconciliation,
    integrationHeads: ReadonlyMap<string, string> = new Map(),
    tryRecoverySlot?: () => (() => void) | undefined,
  ) {
    this.recoverHostCheck(tryRecoverySlot);
    const targets = this.interruptedIntegrations(expected.tasks)
      .filter(
        ({ id, content }) =>
          integrationHeads.get(id) === content.candidate &&
          this.goalAutoMerge(content.goalId).method !== "off",
      )
      .map(({ content }) => content);
    const { rows, scrubbed } = this.#writeWithReview(targets, (at) => {
      const rows = this.#interrupted();
      if (JSON.stringify(rows) !== JSON.stringify(expected))
        throw new OrchestratorStoreError("reconcile-changed");
      if (this.#hostCheckJob()?.status === "running")
        throw new OrchestratorStoreError("session-busy");
      const scrubbed = this.#recoverInterruptedResearch(at);
      for (const id of rows.sessions) {
        this.#run(
          "UPDATE actor_sessions SET status = 'ended', ended_at = ? WHERE id = ?",
          at,
          id,
        );
        this.#event(
          at,
          "session.ended",
          "session",
          id,
          { code: "interrupted", origin: "operator" },
          { sessionId: id },
        );
      }
      for (const { id } of rows.executions) {
        const superseded = this.#approvalSuperseded(id);
        const status = superseded ? "cancelled" : "failed";
        const code = superseded ? "approval-superseded" : "interrupted";
        this.#run(
          "UPDATE executions SET status = ?, result_json = ?, finished_at = ? WHERE id = ?",
          status,
          canonicalJson({ code }),
          at,
          id,
        );
        this.#event(
          at,
          "execution.finished",
          "execution",
          id,
          { status, code, origin: "operator" },
          { executionId: id },
        );
      }
      const audit = this.#workflowAudit(at);
      for (const runId of rows.checkRuns ?? [])
        finishCheckRun(this.#db, audit, {
          runId,
          status: "interrupted",
          result: { code: "goal-discarding" },
        });
      this.#finalizeReadyV2GoalDiscards(at);
      const integrating = this.interruptedIntegrations(rows.tasks);
      if (this.#v2Runtime && integrating.length)
        throw new OrchestratorStoreError(workflowV1Removed);
      for (const { id, content } of integrating) {
        const head = integrationHeads.get(id);
        if (head === content.candidate)
          this.#integrationSucceeded(at, id, content, true);
        else if (head === content.base)
          this.#setTaskStatus(
            content.taskId,
            "failed",
            "integration-interrupted",
            at,
          );
        else throw new OrchestratorStoreError("integration-uncertain");
      }
      const integrationTasks = new Set(
        integrating.map(({ content }) => content.taskId),
      );
      for (const id of rows.tasks)
        if (!integrationTasks.has(id))
          this.#setTaskStatus(id, "failed", "interrupted", at);
      return { rows, scrubbed };
    });
    if (scrubbed) this.#checkpointResearchScrub();
    return rows;
  }

  #proposal(id: string) {
    return this.#db
      .query<ProposalRow>(
        `SELECT ${proposalColumns} FROM proposals WHERE id = ?`,
      )
      .get(id);
  }

  getProposal(proposalId: string) {
    const id = identifier(proposalId);
    return this.#read(() => {
      const row = this.#proposal(id);
      return row === null ? null : proposalRecord(row);
    });
  }

  #proposalGate(
    proposal: ReturnType<typeof proposalRecord>,
    mode: "read" | "authorization" = "read",
  ): Omit<EffectivePolicy, "policy" | "source"> & {
    gate: Gate | null;
    policy: Policy | null;
    source: EffectivePolicy["source"] | null;
    loosening: Gate[];
  } {
    if (proposal.kind === "host-check")
      return { gate: "host-check", loosening: [], ...hostCheckPolicy };
    if (proposal.kind === "goal")
      return this.#goalPolicy(proposal.content, proposal.source);
    if (proposal.status === "registered")
      return { gate: null, policy: null, source: null, loosening: [] };
    const goal = goalRecord(required(this.#goal(proposal.content.goalId)));
    if (proposal.kind === "integration") {
      const task = taskRecord(required(this.#task(proposal.content.taskId)));
      if (task.goalId !== goal.id)
        throw new OrchestratorStoreError("context-mismatch");
      return {
        gate: "integration" as const,
        loosening: [],
        ...this.#integrationPolicy(task, goal.content, proposal, mode),
      };
    }
    // Resolve pending Tasks against current scope, including at decision time.
    const inScope =
      proposal.status !== "pending" ||
      fitsScope(goal.content, proposal.content, this.#taskCount(goal.id), {
        pathsAreAdvisory: goalWorkflow(this.#db, goal.id) === "v2",
      }).ok;
    return this.#taskPolicy(
      proposal.content,
      goal.content,
      proposal.source,
      inScope,
    );
  }

  #plannerCategory(task: ReturnType<typeof taskRecord>) {
    if (!task.content.category) return;
    const original =
      task.content.supersedes === undefined
        ? task
        : required(
            this.#db
              .query<{ proposalId: string }>(
                `
        ${taskAncestorsSql}
        SELECT t.proposal_id AS proposalId FROM ancestors a
        JOIN tasks t ON t.id = a.id AND t.goal_id = ?2
        ORDER BY a.depth DESC LIMIT 1
      `,
              )
              .get(task.id, task.goalId),
          );
    const proposal = proposalRecord(
      required(this.#proposal(original.proposalId)),
    );
    if (proposal.source.kind === "actor" && proposal.source.actor === "Planner")
      return task.content.category;
  }

  #proposalHumanReviewPaths(
    proposal: Extract<
      ReturnType<typeof proposalRecord>,
      { kind: "integration" }
    >,
    refresh: boolean,
    mode: "read" | "authorization" = "authorization",
  ) {
    const original = this.#db
      .query<{ paths: string | null; evidence: string | null }>(
        `SELECT json_extract(data, '$.humanReviewPaths') AS paths,
        json_extract(data, '$.humanReviewEvidence') AS evidence FROM events
       WHERE subject_kind = 'proposal' AND subject_id = ? AND kind = 'proposal.created'`,
      )
      .get(proposal.id);
    const json = original?.evidence
      ? this.#db
          .query<{ chunk: string }>(
            `SELECT json_extract(data, '$.chunk') AS chunk FROM events
            WHERE subject_kind = 'proposal' AND subject_id = ? AND kind = 'human-review.paths'
              AND json_extract(data, '$.humanReviewEvidence') = ? ORDER BY rowid`,
          )
          .all(proposal.id, original.evidence)
          .map(({ chunk }) => chunk)
          .join("")
      : original?.paths;
    const paths: readonly string[] = json ? JSON.parse(json) : [];
    if (!refresh) return paths;
    return [
      ...new Set([
        ...paths,
        ...this.#reviewPathsForHead(proposal.content, mode),
      ]),
    ].sort();
  }

  #integrationPolicy(
    task: ReturnType<typeof taskRecord>,
    goal: GoalContent,
    proposal?: Extract<
      ReturnType<typeof proposalRecord>,
      { kind: "integration" }
    >,
    mode: "read" | "authorization" = "read",
  ) {
    const humanReviewPaths =
      proposal &&
      this.#proposalHumanReviewPaths(
        proposal,
        proposal.status === "pending",
        mode,
      );
    if (humanReviewPaths?.length)
      return {
        policy: "human",
        source: "invariant",
        invariant: humanReviewReason,
        humanReviewPaths,
      } as const;
    const evidence = proposal && this.#integrationDiffSize(proposal.id);
    const invariant =
      proposal &&
      (integrationInvariant(proposal) ??
        (!evidence && proposal.status === "pending"
          ? "integration-symlink-evidence"
          : undefined) ??
        (this.#hasOutsideGoalProtectedPaths(proposal.content, goal, proposal.id)
          ? "integration-protected-paths"
          : undefined));
    return this.#resolveGate(
      "integration",
      {
        ...this.#goalLayers(goal),
        task: task.content.policies ?? {},
      },
      {
        taskId: task.id,
        goalId: task.goalId,
        invariant,
        facts: proposal && {
          paths: proposal.content.changedPaths,
          category: this.#plannerCategory(task),
          ...(evidence && { diffSize: evidence }),
        },
      },
    );
  }

  #integrationDiffSize(id: string) {
    return this.#db
      .query<DiffSize>(
        "SELECT changed_files AS changedFiles, changed_lines AS changedLines FROM integration_policy_facts WHERE proposal_id = ?",
      )
      .get(id);
  }

  #integrationReview(id: string) {
    // Only a succeeded, candidate-pinned review can create this event.
    // Terminal executions cannot be started, finished or reconciled again.
    return this.#db
      .query<{ executionId: string; verdict: "pass" }>(
        `SELECT e.id AS executionId, json_extract(e.result_json, '$.review') AS verdict
         FROM events p JOIN executions e ON e.id = p.execution_id
         WHERE p.subject_kind = 'proposal' AND p.subject_id = ?
           AND p.kind = 'proposal.created' AND e.actor = 'Reviewer'
           AND e.mode = 'review' AND e.status = 'succeeded'
           AND json_extract(e.result_json, '$.review') = 'pass'`,
      )
      .get(id);
  }

  #checkIntegrationTask(content: IntegrationContent, proposalId: string) {
    const task = required(this.#task(content.taskId));
    if (task.goalId !== content.goalId)
      throw new OrchestratorStoreError("context-mismatch");
    if (
      task.status !== "awaiting-integration" ||
      this.#latestIntegrationProposalId(task.id) !== proposalId
    )
      throw new OrchestratorStoreError("invalid-transition");
    this.#activeGoal(content.goalId);
  }

  #subjectRefs(goalId: string | null, taskId: string | null) {
    const goalRef = goalId === null ? null : (this.#goal(goalId)?.ref ?? null);
    const taskRef = taskId === null ? null : (this.#task(taskId)?.ref ?? null);
    return { ref: taskRef ?? goalRef, goalRef, taskRef };
  }

  #proposalRefs(proposal: ReturnType<typeof proposalRecord>) {
    if (proposal.kind === "goal") {
      const goal = this.#db
        .query<{ id: string }>("SELECT id FROM goals WHERE proposal_id = ?")
        .get(proposal.id);
      return this.#subjectRefs(goal?.id ?? null, null);
    }
    if (proposal.kind === "integration" || proposal.kind === "host-check")
      return this.#subjectRefs(
        proposal.content.goalId,
        proposal.content.taskId,
      );
    const task = this.#db
      .query<{ ref: string }>("SELECT ref FROM tasks WHERE proposal_id = ?")
      .get(proposal.id);
    return {
      ...this.#subjectRefs(proposal.content.goalId, null),
      taskRef: task?.ref ?? null,
    };
  }

  scopeOverlaps(
    proposal: ScopeProposal | { kind: "integration" | "host-check" },
  ): readonly ScopeOverlap[] {
    if (proposal.kind !== "goal" && proposal.kind !== "task") return [];
    return this.scopeOverlapsMany([proposal]).get(proposal.id) ?? [];
  }

  scopeOverlapsMany(
    proposals: readonly ScopeProposal[],
  ): ReadonlyMap<string, readonly ScopeOverlap[]> {
    if (proposals.length === 0) return new Map();
    return this.#read(() => {
      const graph = this.#goalDependencyGraph(true);
      const reversed = new Map<string, string[]>();
      for (const [id, dependencies] of graph)
        for (const dependency of dependencies) {
          const dependents = reversed.get(dependency) ?? [];
          dependents.push(id);
          reversed.set(dependency, dependents);
        }
      const goalProposalIds = proposals
        .filter(({ kind }) => kind === "goal")
        .map(({ id }) => id);
      const registeredGoals = new Map(
        this.#db
          .query<{ id: string; proposalId: string }>(
            `SELECT id, proposal_id AS proposalId FROM goals
             WHERE proposal_id IN (SELECT value FROM json_each(?))`,
          )
          .all(JSON.stringify(goalProposalIds))
          .map(({ id, proposalId }) => [proposalId, id]),
      );
      const footprints = this.#db
        .query<Omit<ScopeOverlap, "paths" | "omitted"> & { pathsJson: string }>(
          `WITH candidates AS MATERIALIZED (
             SELECT id, ref, content_json FROM goals WHERE status = 'active'
           ), registrations AS (
             SELECT g.id, t.content_json
             FROM candidates g JOIN tasks t ON t.goal_id = g.id
             WHERE t.status <> 'cancelled'
               AND NOT EXISTS (SELECT 1 FROM task_supersessions s WHERE s.task_id = t.id)
               AND NOT EXISTS (SELECT 1 FROM task_withdrawals w WHERE w.task_id = t.id)
             UNION ALL
             SELECT g.id, p.content_json
             FROM proposals p JOIN candidates g ON g.id = json_extract(p.content_json, '$.goalId')
             WHERE p.kind = 'task' AND p.status = 'pending'
           ), distinct_paths AS (
             SELECT DISTINCT r.id, path.value AS path
             FROM registrations r JOIN json_each(r.content_json, '$.paths') AS path
           ), ranked_paths AS (
             SELECT id, path, row_number() OVER (PARTITION BY id ORDER BY path) AS rank
             FROM distinct_paths
           )
           SELECT g.id AS goalId, g.ref AS goalRef,
             json_extract(g.content_json, '$.title') AS goalTitle,
             coalesce(nullif(p.paths, '[]'), json_extract(g.content_json, '$.scope.paths')) AS pathsJson
           FROM candidates g LEFT JOIN (
             SELECT id, json_group_array(path ORDER BY path) AS paths
             FROM ranked_paths WHERE rank <= 64
             GROUP BY id
           ) p ON p.id = g.id
           ORDER BY CAST(substr(g.ref, 2) AS INTEGER)`,
        )
        .all()
        .map(({ pathsJson, ...goal }) => ({
          goal,
          paths: JSON.parse(pathsJson) as string[],
        }));
      const results = new Map<string, ScopeOverlap[]>();
      for (const proposal of proposals) {
        const ownId =
          proposal.kind === "task"
            ? proposal.content.goalId
            : registeredGoals.get(proposal.id);
        const ordered = new Set<string>();
        if (ownId) {
          ordered.add(ownId);
          for (const id of reachableGoals(graph, ownId)) ordered.add(id);
          for (const id of reachableGoals(reversed, ownId)) ordered.add(id);
        } else if (proposal.kind === "goal") {
          for (const dependency of proposal.content.dependsOn ?? []) {
            ordered.add(dependency);
            for (const id of reachableGoals(graph, dependency)) ordered.add(id);
          }
        }
        const paths =
          proposal.kind === "task"
            ? proposal.content.paths
            : proposal.content.scope.paths;
        const overlaps: ScopeOverlap[] = [];
        for (const { goal, paths: footprint } of footprints) {
          if (ordered.has(goal.goalId)) continue;
          const matches = new Set<string>();
          for (const candidate of footprint)
            for (const path of paths) {
              if (!pathsOverlap(path, candidate)) continue;
              matches.add(path);
              matches.add(candidate);
            }
          if (matches.size === 0) continue;
          overlaps.push({
            ...goal,
            paths: [...matches].slice(0, 8),
            omitted: Math.max(0, matches.size - 8),
          });
          if (overlaps.length === 16) break;
        }
        results.set(proposal.id, overlaps);
      }
      return results;
    });
  }

  getProposalDetails(
    proposalId: string,
    {
      includeDelegation = false,
      includeEvidence = false,
      includeHostCheckReviewPaths = false,
    }: {
      includeDelegation?: boolean;
      includeEvidence?: boolean;
      includeHostCheckReviewPaths?: boolean;
    } = {},
  ) {
    const id = identifier(proposalId);
    return this.#read(() => {
      const row = this.#proposal(id);
      if (!row) return null;
      const proposal = proposalRecord(row);
      const decision = this.#db
        .query<{
          gate: Gate;
          policy: ApprovalPolicy["policy"];
          source: ApprovalPolicy["source"];
          answererJson: string;
          detailsJson: string | null;
        }>(
          "SELECT gate, policy, policy_source AS source, answerer_json AS answererJson, policy_details_json AS detailsJson FROM approvals WHERE proposal_id = ?",
        )
        .get(id);
      const { answererJson, detailsJson } = decision ?? {};
      const gate = this.#proposalGate(proposal);
      const policy = decision
        ? {
            gate: decision.gate,
            loosening: gate.loosening,
            ...(detailsJson
              ? (JSON.parse(detailsJson) as EffectivePolicy)
              : { policy: decision.policy, source: decision.source }),
          }
        : gate;
      const answerer =
        includeDelegation && answererJson
          ? parseAnswerer(JSON.parse(answererJson))
          : undefined;
      const carriedOver =
        proposal.kind === "host-check"
          ? this.#hostCheckCarryOverProvenance(proposal)
          : undefined;
      return freeze({
        ...proposal,
        ...this.#proposalRefs(proposal),
        ...policy,
        ...(proposal.status === "pending" &&
          this.#proposalToolchainMismatch(proposal) && {
            expectedToolchainProfile: this.toolchainProfile,
          }),
        ...proposalAnswerRequirements(
          proposal,
          policy.policy,
          policy.loosening,
          policy.source,
        ),
        origin: proposal.source,
        ...(carriedOver && { carriedOver }),
        ...(includeHostCheckReviewPaths &&
          proposal.kind === "host-check" && {
            hostCheckHumanReviewPaths: this.#reviewPathsForHead(
              proposal.content,
              "read",
            ),
          }),
        ...(includeEvidence &&
          proposal.kind === "integration" && {
            diffSize: this.#integrationDiffSize(id),
            pinnedReview: this.#integrationReview(id),
            ...(this.hasPassedHostChecks(
              proposal.content.taskId,
              proposal.content,
            ) && { hostChecksPassed: true as const }),
            budgets: taskRecord(required(this.#task(proposal.content.taskId)))
              .content.budgets,
          }),
        ...(includeEvidence &&
          proposal.kind === "task" && {
            ...(goalWorkflow(this.#db, proposal.content.goalId) === "v2" && {
              pathsAreAdvisory: true as const,
            }),
            pathViolations: proposal.content.paths.filter(
              (path) =>
                !allowsPath(
                  goalRecord(required(this.#goal(proposal.content.goalId)))
                    .content.scope.paths,
                  path,
                ),
            ),
          }),
        ...(answerer?.kind === "human" &&
          answerer.delegate && { approval: { delegated: true, answerer } }),
      });
    });
  }

  /** Read and check the same proposal snapshot before scheduling a Reviewer. */
  getProposalForAgentApproval(
    proposalId: string,
    { allowRejectOnly = false }: { allowRejectOnly?: boolean } = {},
  ) {
    const id = identifier(proposalId);
    return this.#read(() =>
      this.#withHumanReview(this.#proposalReviewTargets(id), () =>
        this.#db
          .transaction(() => {
            const proposal = required(this.getProposalDetails(id));
            if (proposal.status !== "pending")
              throw new OrchestratorStoreError("invalid-transition");
            if (contentDigest(proposal.content) !== proposal.digest)
              throw new OrchestratorStoreError("stale-digest");
            if (
              !permitsAgentAnswer(
                proposal.origin,
                proposal,
                allowRejectOnly ? "reject" : "approve",
              )
            )
              throw new OrchestratorStoreError("approval-forbidden");
            if (proposal.kind === "integration") {
              this.#checkIntegrationTask(proposal.content, proposal.id);
              this.assertGoalScheduling(proposal.content.goalId);
            }
            if (
              !allowRejectOnly &&
              (proposal.kind === "goal" || proposal.kind === "task")
            )
              assertAvailableProposalActor(proposal.content);
            const mismatch = this.#proposalToolchainMismatch(proposal);
            if (!allowRejectOnly && mismatch)
              this.assertToolchainProfile(mismatch);
            if (proposal.kind === "task") {
              const task = proposal.content;
              const goal = goalRecord(required(this.#goal(task.goalId)));
              this.assertGoalScheduling(goal.id);
              const error = this.#taskApprovalError(task, goal);
              if (error) throw new OrchestratorStoreError(error);
            }
            return proposal;
          })
          .deferred(),
      ),
    );
  }

  getHostApiStatus() {
    return this.#read(() =>
      this.#db
        .transaction(() => {
          const counts = (table: "goals" | "tasks" | "proposals") =>
            Object.fromEntries(
              this.#db
                .query<{ status: string; count: number }>(
                  `SELECT status, count(*) AS count FROM ${table}
                     ${
                       table === "proposals" && this.#v2Runtime
                         ? `WHERE status <> 'pending' OR kind = 'goal' OR (
                       kind = 'task' AND ${currentGoalSql("json_extract(content_json, '$.goalId')")}
                     )`
                         : ""
                     }
                   GROUP BY status`,
                )
                .all()
                .map(({ status, count }) => [status, count]),
            );
          const pendingProposals = this.#db
            .query<ProposalRow>(
              `SELECT ${proposalColumns} FROM proposals WHERE status = 'pending' AND (NOT ? OR kind = 'goal' OR (
                 kind = 'task' AND EXISTS (SELECT 1 FROM goal_workflows w
                   WHERE w.goal_id = json_extract(content_json, '$.goalId') AND w.workflow = 'v2')
               )) ORDER BY rowid DESC LIMIT 20`,
            )
            .all(Number(this.#v2Runtime))
            .map((row) => {
              const proposal = proposalRecord(row);
              const { gate, policy } = this.#proposalGate(proposal);
              return {
                id: proposal.id,
                kind: proposal.kind,
                ...this.#proposalRefs(proposal),
                ...(proposal.kind === "integration" ||
                proposal.kind === "host-check"
                  ? {
                      goalId: proposal.content.goalId,
                      taskId: proposal.content.taskId,
                    }
                  : { title: proposal.content.title }),
                gate,
                policy,
              };
            });
          const recentExecutions = this.#recentExecutions();
          const recentTasks = this.#db
            .query<TaskRow>(
              `SELECT ${taskColumns} FROM tasks ORDER BY rowid DESC LIMIT 20`,
            )
            .all()
            .map((row) => {
              const task = taskRecord(row);
              return {
                id: task.id,
                goalId: task.goalId,
                ...this.#subjectRefs(task.goalId, task.id),
                status: task.status,
                ...this.#runningIntegrationState(task),
                ...this.#taskWindowUsage(
                  task.id,
                  task.content.budgets.maxTokens,
                ),
              };
            });
          return freeze({
            goals: counts("goals"),
            tasks: counts("tasks"),
            proposals: counts("proposals"),
            pendingProposals,
            recentExecutions,
            recentTasks,
          });
        })
        .deferred(),
    );
  }

  listProposals(options: { status?: ProposalStatus } = {}) {
    const input = fields(options, ["status"]);
    const status = Object.hasOwn(input, "status")
      ? oneOf(input.status, proposalStatuses)
      : null;
    return this.#read(() =>
      freeze(
        this.#db
          .query<ProposalRow>(
            `SELECT ${proposalColumns} FROM proposals WHERE (? IS NULL OR status = ?) ORDER BY rowid`,
          )
          .all(status, status)
          .map((row) => {
            const proposal = proposalRecord(row);
            return { ...proposal, ...this.#proposalRefs(proposal) };
          }),
      ),
    );
  }

  getGoal(goalId: string) {
    const id = identifier(goalId);
    return this.#read(() => {
      const row = this.#goal(id);
      return row === null ? null : goalRecord(row);
    });
  }

  listGoals(
    status: GoalRow["status"] | "discarding" | null = null,
    limit = -1,
    operatorStatus = false,
    currentOnly = false,
  ) {
    return this.#read(() =>
      freeze(
        this.#db
          .query<GoalRow>(
            `SELECT ${goalColumns} FROM goals
             WHERE (?1 IS NULL OR (?1 = 'discarding' AND status = 'active'
                   AND ${v2GoalDiscardAuthorized("goals.id")})
               OR (status = ?1 AND (NOT ?2 OR ?1 <> 'active'
                   OR NOT ${v2GoalDiscardAuthorized("goals.id")})))
               AND (NOT ?5 OR EXISTS (
                 SELECT 1 FROM goal_workflows w WHERE w.goal_id = goals.id AND w.workflow = 'v2'
               ))
             ORDER BY CASE status WHEN 'active'  THEN 0 ELSE 1 END * ?3, rowid
             LIMIT ?4`,
          )
          .all(
            status,
            Number(operatorStatus),
            Number(limit > 0),
            limit,
            Number(currentOnly),
          )
          .map(goalRecord),
      ),
    );
  }

  #runningIntegrationState(task: Pick<TaskRow, "id" | "status">) {
    const code =
      task.status === "running"
        ? this.#integrationProgress(task.id)?.code
        : null;
    return code === "integration-in-progress" ||
      code === "integration-uncertain"
      ? { code }
      : {};
  }

  taskPathViolations(taskId: string) {
    return this.#read(() => {
      const latest = this.#db
        .query<{ data: string }>(
          `SELECT data FROM events WHERE subject_kind = 'task' AND subject_id = ? AND kind = 'task.status'
         ORDER BY rowid DESC LIMIT 1`,
        )
        .get(this.#taskId(identifier(taskId)));
      if (!latest) return;
      const data = JSON.parse(latest.data) as {
        code?: string;
        rejectedPaths?: unknown;
      };
      if (failureHasPaths(data?.code))
        return readPathViolations(data.rejectedPaths);
    });
  }

  getTask(taskId: string) {
    const id = identifier(taskId);
    return this.#read(() => {
      const row = this.#task(id);
      return row
        ? freeze({ ...taskRecord(row), ...this.#runningIntegrationState(row) })
        : null;
    });
  }

  taskTokens(taskId: string): number {
    return this.#read(
      () =>
        this.#db
          .query<{ tokens: number }>(
            "SELECT total(json_extract(result_json, '$.tokens')) AS tokens FROM executions WHERE task_id = ?",
          )
          .get(this.#taskId(identifier(taskId)))!.tokens,
    );
  }

  /** Queue order assigns each execution to a retry window, even if it finishes late. */
  #taskWindowUsage(
    taskId: string,
    maxTokens: number,
    executionId: string | null = null,
  ) {
    const rows = this.#db
      .query<Pick<ExecutionRow, "resultJson">>(
        `
      WITH anchor AS (
        SELECT CASE WHEN ?2 IS NULL THEN (SELECT max(rowid) FROM events) ELSE
          (SELECT rowid FROM events WHERE subject_id = ?2 AND subject_kind = 'execution' AND kind = 'execution.queued')
        END AS position
      ), bounds AS (
        SELECT coalesce(max(CASE WHEN events.rowid <= position THEN events.rowid END), -1) AS lower,
          min(CASE WHEN events.rowid > position THEN events.rowid END) AS upper
        FROM anchor JOIN events
          ON subject_id = ?1 AND subject_kind = 'task' AND kind = 'task.retried'
      )
      SELECT executions.result_json AS resultJson
      FROM executions CROSS JOIN bounds
      LEFT JOIN events AS queued ON queued.subject_id = executions.id
        AND queued.subject_kind = 'execution' AND queued.kind = 'execution.queued'
      WHERE executions.task_id = ?1 AND executions.started_at IS NOT NULL
        AND executions.finished_at IS NOT NULL
        AND coalesce(queued.rowid, 0) > lower AND (upper IS NULL OR queued.rowid < upper)
    `,
      )
      .all(taskId, executionId);
    let tokens = 0;
    let unavailable = false;
    const raw = { ...emptyTokenUsage };
    for (const { resultJson } of rows) {
      const report = readTokenReport(
        resultJson === null ? null : JSON.parse(resultJson),
        true,
      );
      tokens += report.tokens ?? 0;
      unavailable ||= report.usage === "unavailable";
      const usage = report.rawUsage ?? report.usage;
      if (usage && usage !== "unavailable" && !Array.isArray(usage)) {
        raw.input += usage.input;
        raw.output += usage.output;
        raw.cacheCreation += usage.cacheCreation;
        raw.cacheRead += usage.cacheRead;
      }
    }
    return compareTokenBudget(
      unavailable
        ? ({ tokens, usage: "unavailable", rawUsage: raw } as const)
        : { tokens, usage: raw },
      maxTokens,
    );
  }

  taskUsage(taskId: string) {
    const id = identifier(taskId);
    return this.#read(() => {
      const task = required(this.#task(id));
      return freeze(
        this.#taskWindowUsage(
          task.id,
          taskRecord(task).content.budgets.maxTokens,
        ),
      );
    });
  }

  taskBudgetTokens(taskId: string): number {
    return this.taskUsage(taskId).tokens;
  }

  #recentExecutions() {
    return this.#db
      .query<ExecutionRow>(
        `SELECT ${executionColumns} FROM executions ORDER BY rowid DESC LIMIT 20`,
      )
      .all()
      .map((row) => {
        const { id, actor, mode, status } = row;
        const result: unknown =
          row.resultJson === null ? null : JSON.parse(row.resultJson);
        return {
          id,
          actor,
          mode,
          status,
          ...this.#subjectRefs(row.goalId, row.taskId),
          ...this.#executionUsage(row, result),
        };
      });
  }

  listTasks(goalId: string, limit = -1) {
    const id = identifier(goalId);
    return this.#read(() =>
      freeze(
        this.#db
          .query<TaskRow>(
            `SELECT ${taskColumns} FROM tasks WHERE goal_id = ? ORDER BY rowid LIMIT ?`,
          )
          .all(this.#goalId(id), limit)
          .map((row) => ({
            ...taskRecord(row),
            ...this.#runningIntegrationState(row),
          })),
      ),
    );
  }

  succeededTaskWallTimes() {
    return this.#read(() =>
      this.#db
        .query<{ startedAt: string; finishedAt: string }>(
          `SELECT min(e.at) FILTER (WHERE json_extract(e.data, '$.status') = 'running'
                                      AND json_extract(e.data, '$.code') IS NULL) AS startedAt,
                  max(e.at) FILTER (WHERE json_extract(e.data, '$.status') = 'succeeded') AS finishedAt
           FROM tasks AS t JOIN events AS e ON e.subject_id = t.id
           WHERE t.status = 'succeeded'
             AND e.subject_kind = 'task' AND e.kind = 'task.status'
           GROUP BY t.id HAVING startedAt IS NOT NULL AND finishedAt IS NOT NULL
           ORDER BY finishedAt DESC LIMIT 200`,
        )
        .all(),
    );
  }

  goalTimelineEvents(goalId: string): {
    events: readonly GoalTimelineEvent[];
    earlierEventsOmitted: boolean;
  } {
    return this.#read(() => {
      const id = this.#goalId(identifier(goalId));
      const limit = goalTimelineRawLimit + 1;
      const own = this.#db
        .query<GoalEventRow>(goalTimelineSql.own)
        .all(id, limit);
      const proposal = this.#db
        .query<GoalEventRow>(goalTimelineSql.proposal)
        .all(id, limit);
      const plan = this.#db
        .query<GoalEventRow>(goalTimelineSql.plan)
        .all(id, limit);
      const tasks = this.#db
        .query<
          GoalEventRow & {
            taskRef: string;
            replacementRef: string | null;
            authorizationId: string | null;
            reason: string | null;
          }
        >(goalTimelineSql.tasks)
        .all(id, limit);
      let cutoff = -Infinity;
      // Every source is ordered newest first.
      for (const source of [own, proposal, plan, tasks]) {
        if (source.length === limit)
          cutoff = Math.max(cutoff, source[goalTimelineRawLimit - 1]!.position);
      }
      return {
        earlierEventsOmitted: cutoff !== -Infinity,
        events: [
          ...own.slice(0, goalTimelineRawLimit).map(parseGoalEvent),
          ...proposal.slice(0, goalTimelineRawLimit).map(parseGoalEvent),
          ...plan.slice(0, goalTimelineRawLimit).map(parseGoalEvent),
          ...tasks
            .slice(0, goalTimelineRawLimit)
            .map(({ replacementRef, authorizationId, reason, ...row }) => ({
              ...parseGoalEvent(row),
              ...(replacementRef && { replacementRef }),
              ...(authorizationId &&
                typeof reason === "string" && {
                  authorization: { id: authorizationId, reason },
                }),
            })),
        ]
          .filter(({ position }) => position >= cutoff)
          .sort((a, b) => b.position - a.position),
      };
    });
  }

  recentGoalEvents(limit: number): readonly RecentGoalEvent[] {
    const count = integer(limit, 0, 20);
    return this.#read(() => {
      const goals = this.#db
        .query<GoalEventRow & { goalRef: string }>(recentGoalEventsSql.goals)
        .all(count, goalTimelineRawLimit);
      const tasks = this.#db
        .query<GoalEventRow & { goalRef: string; taskRef: string }>(
          recentGoalEventsSql.tasks,
        )
        .all(count, goalTimelineRawLimit);
      return [...goals, ...tasks]
        .sort((a, b) => b.position - a.position)
        .slice(0, count)
        .map(parseGoalEvent);
    });
  }

  operatorGoalTimeline(goalId: string) {
    return this.#read(() =>
      this.#db
        .query<{
          kind: "approved" | "rejected" | "integrated" | "exported";
          at: string;
          ref: string | null;
          proposalKind: ProposalRow["kind"] | null;
        }>(
          `SELECT kind, at, ref, proposalKind FROM (
             SELECT CASE a.decision WHEN 'approve' THEN 'approved' ELSE 'rejected' END AS kind,
                    e.at, coalesce(t.ref, g.ref) AS ref, p.kind AS proposalKind, e.rowid AS position
             FROM approvals a JOIN proposals p ON p.id = a.proposal_id
               JOIN events e ON e.subject_kind = 'proposal' AND e.subject_id = p.id
                 AND e.kind = 'proposal.decided' AND json_extract(e.data, '$.approvalId') = a.id
               LEFT JOIN tasks t ON t.proposal_id = p.id OR t.id = json_extract(p.content_json, '$.taskId')
               LEFT JOIN goals g ON g.proposal_id = p.id
             WHERE coalesce(g.id, json_extract(p.content_json, '$.goalId')) = ?1
             UNION ALL
             SELECT 'integrated', e.at, t.ref, NULL, e.rowid
             FROM events e JOIN tasks t ON t.id = e.subject_id
             WHERE e.subject_kind = 'task' AND e.kind = 'task.integrated' AND t.goal_id = ?1
             UNION ALL
             SELECT 'exported', e.at, NULL, NULL, e.rowid FROM events e
             WHERE e.subject_kind = 'goal' AND e.kind = 'goal.exported' AND e.subject_id = ?1
           ) ORDER BY at DESC, position DESC LIMIT 20`,
        )
        .all(this.#goalId(identifier(goalId))),
    );
  }

  operatorTaskTimeline(goalId: string, taskId?: string) {
    return this.#read(() =>
      this.#db
        .query<{
          taskId: string;
          at: string;
          status: TaskRow["status"] | null;
          code: string | null;
          missingEnvironmentRole?: InboxRow["missingEnvironmentRole"];
          actor: ActorKind | null;
          mode: string | null;
          executionStatus: ExecutionStatus | null;
        }>(
          `WITH relevant AS (
             SELECT id, created_at FROM tasks
             WHERE status = 'succeeded' OR (goal_id = ?1 AND (?2 IS NULL OR id = ?2))
           )
           SELECT 0 AS position, id AS taskId, created_at AS at, 'registered' AS status,
                  NULL AS code, NULL AS missingEnvironmentRole, NULL AS actor,
                  NULL AS mode, NULL AS executionStatus
           FROM relevant
           UNION ALL
           SELECT e.rowid, t.id, e.at, json_extract(e.data, '$.status'),
                  json_extract(e.data, '$.code') AS code,
                  json_extract(e.data, '$.missingEnvironmentRole'),
                  NULL AS actor, NULL AS mode, NULL AS executionStatus
           FROM relevant AS t JOIN events AS e ON e.subject_id = t.id
           WHERE e.subject_kind = 'task' AND e.kind = 'task.status'
           UNION ALL
           SELECT e.rowid, x.task_id, e.at, NULL, NULL, NULL, x.actor, x.mode, x.status
           FROM executions AS x JOIN relevant AS t ON x.task_id = t.id
             JOIN events AS e ON e.subject_id = x.id
           WHERE e.subject_kind = 'execution' AND e.kind = 'execution.started'
           ORDER BY position`,
        )
        .all(
          this.#goalId(identifier(goalId)),
          taskId === undefined ? null : this.#taskId(identifier(taskId)),
        ),
    );
  }

  recordTaskEnvironment(
    executionId: string,
    event: {
      invocationId: string;
      key?: string;
      cacheHit: boolean;
      operation?: "build" | "resolve" | "update";
    } & (
      | { kind: "environment.started" }
      | {
          kind: "environment.finished";
          durationMs: number;
          size: number;
          failure?: EnvironmentFailure;
          packageDiff?: PackageDiff;
          guestOutput?: GuestOutputRecord;
        }
    ),
  ): void {
    const id = identifier(executionId);
    const { kind, packageDiff, ...detail } = {
      packageDiff: undefined,
      ...event,
    };
    if (event.kind === "environment.finished" && event.guestOutput) {
      // Only the reference and its digest; the log text stays in its file.
      if (!event.failure)
        throw new OrchestratorStoreError("invalid-transition");
      try {
        parseGuestOutputRecord(event.guestOutput);
      } catch {
        throw new OrchestratorStoreError("invalid-transition");
      }
    }
    this.#write((at) => {
      const row = required(this.#execution(id));
      if (
        row.status !== "running" ||
        !row.taskId ||
        (row.mode !== "task" && row.mode !== "verification") ||
        (detail.key === undefined
          ? detail.cacheHit ||
            (event.kind === "environment.finished" && !event.failure)
          : !digestPattern.test(detail.key))
      )
        throw new OrchestratorStoreError("invalid-transition");
      this.#event(
        at,
        kind,
        "execution",
        id,
        { operation: "build", ...detail },
        { executionId: id },
      );
      if (packageDiff) this.#recordPackageDiff(at, id, packageDiff);
    });
  }

  #recordPackageDiff(at: string, executionId: string, diff: PackageDiff) {
    const packageDiff = summarizePackageDiff(diff);
    const json = JSON.stringify(packageDiff);
    if (Buffer.byteLength(json) <= eventDataLimit - 32) {
      this.#event(
        at,
        "environment.package-diff",
        "execution",
        executionId,
        { packageDiff },
        { executionId },
      );
      return;
    }
    // Split the bounded summary to fit the existing per-event size limit.
    const snapshot = randomUUID();
    for (let offset = 0; offset < json.length; offset += 1500)
      this.#event(
        at,
        "environment.package-diff-part",
        "execution",
        executionId,
        { snapshot, text: json.slice(offset, offset + 1500) },
        { executionId },
      );
    this.#event(
      at,
      "environment.package-diff",
      "execution",
      executionId,
      { snapshot },
      { executionId },
    );
  }

  recordTaskPackageDiff(executionId: string, packageDiff: PackageDiff): void {
    const id = identifier(executionId);
    this.#write((at) => {
      const row = required(this.#execution(id));
      if (
        row.status !== "running" ||
        !row.taskId ||
        (row.mode !== "review" && row.mode !== "verification")
      )
        throw new OrchestratorStoreError("invalid-transition");
      this.#recordPackageDiff(at, id, packageDiff);
    });
  }

  taskPackageDiff(taskId: string): PackageDiffSummary | undefined {
    return this.#read(() => {
      const row = this.#db
        .query<{ executionId: string; data: string }>(
          `
        SELECT x.id AS executionId, e.data
        FROM events e JOIN executions x ON x.id = e.subject_id
        WHERE e.subject_kind = 'execution' AND x.task_id = ? AND e.kind = 'environment.package-diff'
        ORDER BY e.rowid DESC LIMIT 1`,
        )
        .get(this.#taskId(identifier(taskId)));
      if (!row) return;
      const evidence: {
        packageDiff?: PackageDiff | PackageDiffSummary;
        snapshot?: string;
      } = JSON.parse(row.data);
      let diff = evidence.packageDiff;
      if (evidence.snapshot) {
        const parts = this.#db
          .query<{ text: string }>(
            `
          SELECT json_extract(data, '$.text') AS text FROM events
          WHERE subject_kind = 'execution' AND subject_id = ? AND kind = 'environment.package-diff-part'
            AND json_extract(data, '$.snapshot') = ?
          ORDER BY rowid`,
          )
          .all(row.executionId, evidence.snapshot);
        diff = JSON.parse(parts.map(({ text }) => text).join(""));
      }
      if (
        diff &&
        (diff.added.length || diff.removed.length || diff.changed.length)
      )
        return summarizePackageDiff(diff);
    });
  }

  /**
   * The events a person reads in one Task's record, oldest first: the Task's
   * own events, its executions' run and environment events, the Concierge
   * actions authorized for it, and the Concierge task-failure signals (with
   * their wait reasons) that covered it. Package diffs are reassembled.
   */
  taskTimelineEvents(taskId: string): {
    events: readonly TaskTimelineEvent[];
    earlierAttemptsOmitted: boolean;
    attemptEventsOmitted: boolean;
  } {
    return this.#read(() => {
      const id = this.#taskId(identifier(taskId));
      type Row = {
        id: string;
        position: number;
        at: string;
        kind: string;
        subjectId: string;
        data: string;
        sessionId: string | null;
        executionId: string | null;
        actor: string | null;
        mode: string | null;
      };
      const columns = `e.id, e.rowid AS position, e.at, e.kind, e.subject_id AS subjectId, e.data,
        e.session_id AS sessionId, e.execution_id AS executionId`;
      const own = this.#db
        .query<Row>(
          `SELECT ${columns}, NULL AS actor, NULL AS mode FROM events e
           WHERE e.subject_id = ?1 AND e.subject_kind = 'task' AND e.kind IN (${sqlList(taskTimelineTaskKinds)})`,
        )
        .all(id);
      const runs = this.#db
        .query<Row>(
          `SELECT ${columns}, x.actor, x.mode FROM executions x
           JOIN events e ON e.subject_id = x.id AND e.subject_kind = 'execution'
           WHERE x.task_id = ?1 AND e.kind IN (${sqlList(taskTimelineExecutionKinds)})`,
        )
        .all(id);
      const actions = this.#db
        .query<Row>(
          `SELECT ${columns}, NULL AS actor, NULL AS mode FROM events e
           WHERE e.subject_id = 'Concierge' AND e.subject_kind = 'actor'
             AND e.kind = 'concierge.action-authorized'
             AND json_extract(e.data, '$.taskId') = ?1`,
        )
        .all(id);
      const parse = ({
        data,
        ...row
      }: Row | TaskTimelineEvent): TaskTimelineEvent => ({
        ...row,
        data: typeof data === "string" ? JSON.parse(data) : data,
      });
      const taskEvents = own.map(parse);
      const firstFailure = taskEvents.reduce(
        (first, row) =>
          row.kind === "task.status" && row.data.status === "failed"
            ? Math.min(first, row.position)
            : first,
        Infinity,
      );
      const related: TaskTimelineEvent[] = [];
      if (Number.isFinite(firstFailure)) {
        const sessionRows = this.#db
          .query<Row>(
            `SELECT ${columns}, NULL AS actor, NULL AS mode FROM events e
             WHERE e.rowid > ?1 AND e.subject_kind = 'session'
               AND e.subject_id IN (SELECT id FROM actor_sessions WHERE actor = 'Concierge')
               AND e.kind IN ('concierge.task-failure-signal', 'concierge.signal-blocked')
             ORDER BY e.rowid`,
          )
          .all(firstFailure);
        const signals = new Set<string>();
        for (const raw of sessionRows) {
          const row = parse(raw);
          const { data } = row;
          const namesTask =
            Array.isArray(data.taskIds) && data.taskIds.includes(id);
          if (row.kind === "concierge.signal-blocked") {
            // Older waits without task IDs have no reliable Task attribution.
            if (data.reason === "task-failure" && namesTask) related.push(row);
          } else if (typeof data.signalId === "string") {
            const key = `${row.subjectId}/${data.signalId}`;
            if (namesTask) signals.add(key);
            if (signals.has(key)) related.push(row);
          }
        }
      }
      const rows = [...taskEvents, ...runs, ...actions, ...related].sort(
        (a, b) => a.position - b.position,
      );
      const retries = rows.flatMap(({ kind }, index) =>
        kind === "task.retried" ? [index] : [],
      );
      const cutoff = Math.max(0, rows.length - taskTimelineEventLimit);
      const start =
        cutoff === 0
          ? 0
          : (retries.find((index) => index >= cutoff) ?? retries.at(-1) ?? 0);
      const attemptEventsOmitted = rows.length - start > taskTimelineEventLimit;
      let kept = rows.slice(start);
      if (attemptEventsOmitted) {
        // Keep the opening boundary and the latest outcome even if the tail
        // consists entirely of later events such as Concierge waits.
        const outcome = kept.findLastIndex(
          ({ kind, data }) =>
            kind === "task.withdrawn" ||
            kind === "task.superseded" ||
            (kind === "task.status" &&
              typeof data !== "string" &&
              ["failed", "succeeded", "cancelled"].includes(
                String(data.status),
              )),
        );
        const recent = kept.length - taskTimelineEventLimit + 1;
        kept =
          outcome > 0 && outcome < recent
            ? [kept[0]!, kept[outcome]!, ...kept.slice(recent + 1)]
            : [kept[0]!, ...kept.slice(recent)];
      }
      return freeze({
        earlierAttemptsOmitted: start > 0,
        attemptEventsOmitted,
        events: freeze(
          kept.map(parse).map((row) =>
            freeze(
              row.kind === "environment.package-diff"
                ? {
                    ...row,
                    data: {
                      packageDiff: this.#packageDiff(row.subjectId, row.data),
                    },
                  }
                : row,
            ),
          ),
        ),
      });
    });
  }

  #packageDiff(
    executionId: string,
    evidence: { packageDiff?: unknown; snapshot?: unknown },
  ): PackageDiffSummary | undefined {
    try {
      let diff = evidence.packageDiff as PackageDiff | undefined;
      if (typeof evidence.snapshot === "string") {
        const parts = this.#db
          .query<{ text: string }>(
            `SELECT json_extract(data, '$.text') AS text FROM events
             WHERE subject_kind = 'execution' AND subject_id = ? AND kind = 'environment.package-diff-part'
               AND json_extract(data, '$.snapshot') = ?
             ORDER BY rowid`,
          )
          .all(executionId, evidence.snapshot);
        diff = JSON.parse(parts.map(({ text }) => text).join(""));
      }
      return diff && summarizePackageDiff(diff);
    } catch {
      // The record stays readable without an unreadable diff.
    }
  }

  latestReviewConcernAnswer(taskId: string): string | undefined {
    return this.#read(() => {
      const row = this.#db
        .query<{ answer: string | null }>(
          `SELECT CASE WHEN actor = 'Reviewer'
                    AND json_extract(result_json, '$.code') = 'review-concern'
                    AND json_type(result_json, '$.rawAnswer') = 'text'
                  THEN json_extract(result_json, '$.rawAnswer') END AS answer
           FROM executions WHERE task_id = ? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(this.#taskId(identifier(taskId)));
      return row?.answer ?? undefined;
    });
  }

  recentTaskExecutions(taskId: string) {
    return this.#read(() =>
      this.#db
        .query<
          ExecutionRow & {
            harness: Harness | null;
            model: string | null;
            environmentJson: string | null;
          }
        >(
          `SELECT ${executionColumns}, ${executionAgentColumns},
           (SELECT json_object('key', json_extract(e.data, '$.key'),
                    'cacheHit', json_extract(e.data, '$.cacheHit'),
                    'failure', json_extract(e.data, '$.failure'))
            FROM events e WHERE e.subject_id = executions.id AND e.subject_kind = 'execution'
              AND e.kind = 'environment.finished'
              AND json_extract(e.data, '$.key') IS NOT NULL
            ORDER BY e.rowid DESC LIMIT 1) AS environmentJson
           FROM executions WHERE task_id = ? ORDER BY rowid DESC LIMIT 10`,
        )
        .all(this.#taskId(identifier(taskId)))
        .map(
          ({
            id,
            actor,
            mode,
            status,
            startedAt,
            finishedAt,
            resultJson,
            environmentJson,
            harness,
            model,
          }) => {
            const result: unknown =
              resultJson === null ? null : JSON.parse(resultJson);
            return {
              id,
              actor,
              mode,
              status,
              startedAt,
              finishedAt,
              ...(harness && model ? { harness, model } : {}),
              ...(environmentJson
                ? { environment: readTaskEnvironment(environmentJson) }
                : {}),
              result,
              tokens: readTokenReport(
                result,
                startedAt !== null && finishedAt !== null,
              ).tokens,
            };
          },
        ),
    );
  }

  /**
   * The guest output log of the environment failure that ended the Task's
   * latest run, if the Provisioner stored one.
   */
  v2TaskGuestOutput(taskId: string): GuestOutputRecord | undefined {
    return this.workflowRead((db) => {
      const row = db
        .query<{ data: string }>(
          `SELECT e.data FROM events e JOIN executions x ON x.id = e.subject_id
         WHERE x.task_id = ?1 AND e.subject_kind = 'execution'
           AND e.kind = 'environment.finished'
           AND json_extract(e.data, '$.guestOutput') IS NOT NULL
           AND e.rowid > coalesce((SELECT max(s.rowid) FROM events s
             WHERE s.subject_id = ?1 AND s.subject_kind = 'task'
               AND s.kind = 'task.stage-started'), 0)
         ORDER BY e.rowid DESC LIMIT 1`,
        )
        .get(taskId);
      if (row) return parseGuestOutputRecord(JSON.parse(row.data).guestOutput);
    });
  }

  taskGuestOutput(taskId: string): GuestOutputRecord | undefined {
    return this.#read(() => {
      const id = this.#taskId(identifier(taskId));
      const row = this.#db
        .query<{ data: string }>(
          `WITH statuses AS (
             SELECT rowid AS position FROM events
             WHERE subject_kind = 'task' AND subject_id = ?1 AND kind = 'task.status'
             ORDER BY rowid DESC LIMIT 2
           )
           SELECT e.data FROM events AS e JOIN executions AS x ON x.id = e.subject_id
           WHERE e.subject_kind = 'execution' AND x.task_id = ?1
             AND e.kind = 'environment.finished'
             AND json_extract(e.data, '$.guestOutput') IS NOT NULL
             AND e.rowid < (SELECT max(position) FROM statuses)
             AND e.rowid > (SELECT CASE WHEN count(*) = 2 THEN min(position) ELSE 0 END FROM statuses)
           ORDER BY e.rowid DESC LIMIT 1`,
        )
        .get(id);
      if (!row) return;
      try {
        return parseGuestOutputRecord(
          (JSON.parse(row.data) as { guestOutput?: unknown }).guestOutput,
        );
      } catch {
        return;
      }
    });
  }

  taskFailureExecutionId(taskId: string): string | undefined {
    return this.#read(
      () =>
        this.#db
          .query<{ executionId: string | null }>(
            `SELECT execution_id AS executionId
           FROM events WHERE subject_kind = 'task' AND subject_id = ? AND kind = 'task.status'
           ORDER BY rowid DESC LIMIT 1`,
          )
          .get(identifier(taskId))?.executionId ?? undefined,
    );
  }

  taskFailedAt(taskId: string): string | undefined {
    return this.#read(
      () =>
        this.#db
          .query<{ at: string }>(
            `SELECT at
           FROM events WHERE subject_kind = 'task' AND subject_id = ? AND kind = 'task.status'
           ORDER BY rowid DESC LIMIT 1`,
          )
          .get(identifier(taskId))?.at,
    );
  }

  getExecution(executionId: string) {
    const id = identifier(executionId);
    return this.#read(() => {
      const row = this.#db
        .query<
          ExecutionRow & { harness: Harness | null; model: string | null }
        >(
          `SELECT ${executionColumns}, ${executionAgentColumns} FROM executions WHERE id = ?`,
        )
        .get(id);
      if (!row) return null;
      const { requestedByJson, resultJson, harness, model, ...execution } = row;
      const result: unknown =
        resultJson === null ? null : JSON.parse(resultJson);
      return freeze({
        ...execution,
        ...(harness && model ? { harness, model } : {}),
        ...this.#subjectRefs(row.goalId, row.taskId),
        requestedBy: parseOrigin(JSON.parse(requestedByJson)),
        tokenUsage: this.#executionUsage(row, result),
        result:
          result &&
          typeof result === "object" &&
          "code" in result &&
          result.code === "codex-auth"
            ? { ...result, next: codexFailureActions["codex-auth"] }
            : result,
      });
    });
  }

  runningExecutionRows(goalIds?: readonly string[], taskId?: string) {
    return this.#read(() =>
      this.#db
        .query<{
          id: string;
          actor: ActorKind;
          mode: string;
          goalId: string | null;
          taskId: string | null;
          taskRef: string | null;
          startedAt: string | null;
          taskBudgetMs: number | null;
          environmentKind: string | null;
          environmentAt: string | null;
        }>(
          `SELECT x.id, x.actor, x.mode, coalesce(x.goal_id, t.goal_id) AS goalId,
                  x.task_id AS taskId, t.ref AS taskRef, x.started_at AS startedAt,
                  json_extract(t.content_json, '$.budgets.maxExecutionMs') AS taskBudgetMs,
                  e.kind AS environmentKind, e.at AS environmentAt
           FROM executions x LEFT JOIN tasks t ON t.id = x.task_id
             LEFT JOIN events e ON e.rowid = (
               SELECT rowid FROM events WHERE subject_id = x.id AND subject_kind = 'execution'
                 AND kind IN ('environment.started', 'environment.finished')
               ORDER BY rowid DESC LIMIT 1)
           WHERE x.status = 'running'
             AND (?1 IS NULL OR coalesce(x.goal_id, t.goal_id) IN (SELECT value FROM json_each(?1)))
             AND (?2 IS NULL OR x.task_id = ?2)
           ORDER BY julianday(x.started_at), x.rowid`,
        )
        .all(goalIds ? JSON.stringify(goalIds) : null, taskId ?? null),
    );
  }

  recentSuccessfulExecutions(actor: ActorKind, mode: string) {
    return this.#read(() =>
      this.#db
        .query<{
          startedAt: string | null;
          finishedAt: string | null;
        }>(recentSuccessfulExecutionsSql)
        .all(actor, mode, slowSampleLimit),
    );
  }

  activityRows() {
    return this.#read(() => {
      const rows = this.#db
        .query<{
          id: string;
          actor: ActorKind;
          mode: string;
          status: "queued" | "running" | "registered";
          goalId: string | null;
          goalRef: string | null;
          goalTitle: string | null;
          taskId: string | null;
          taskRef: string | null;
          taskTitle: string | null;
          startedAt: string | null;
          queuedAt: string | null;
          dependsOn: string | null;
          preparingEnvironment: "build" | "resolve" | "update" | null;
        }>(
          `
        WITH active AS MATERIALIZED (
          SELECT rowid, id, actor, mode, status, goal_id, task_id, started_at
          FROM executions WHERE status IN ('queued', 'running')
        )
        SELECT id, actor, mode, status, goalId, goalRef, goalTitle, taskId, taskRef, taskTitle, startedAt,
          queuedAt, dependsOn, preparingEnvironment
        FROM (
          SELECT x.id, x.actor, x.mode, x.status, g.id AS goalId, g.ref AS goalRef,
            json_extract(g.content_json, '$.title') AS goalTitle, t.id AS taskId,
            t.ref AS taskRef, json_extract(t.content_json, '$.title') AS taskTitle,
            x.started_at AS startedAt,
            CASE WHEN x.status = 'queued' THEN (
              SELECT e.at FROM events e WHERE e.subject_id = x.id
                AND e.subject_kind = 'execution' AND e.kind = 'execution.queued' LIMIT 1
            ) END AS queuedAt,
            NULL AS dependsOn,
            (SELECT CASE WHEN e.kind = 'environment.started' AND json_extract(e.data, '$.cacheHit') = 0
              THEN json_extract(e.data, '$.operation') END
             FROM events e WHERE e.subject_id = x.id AND e.subject_kind = 'execution'
               AND e.kind IN ('environment.started', 'environment.finished')
             ORDER BY e.rowid DESC LIMIT 1) AS preparingEnvironment,
            0 AS sourceOrder, x.rowid AS position
          FROM active x LEFT JOIN tasks t ON t.id = x.task_id
            LEFT JOIN goals g ON g.id = coalesce(t.goal_id, x.goal_id)
          WHERE NOT ?1 OR g.id IS NULL OR EXISTS (
            SELECT 1 FROM goal_workflows w WHERE w.goal_id = g.id AND w.workflow = 'v2'
          )
          UNION ALL
          SELECT t.id, json_extract(t.content_json, '$.actor'), 'task', t.status, g.id,
            g.ref, json_extract(g.content_json, '$.title'), t.id,
            t.ref, json_extract(t.content_json, '$.title'), NULL,
            coalesce((SELECT e.at FROM events e WHERE e.subject_id = t.id
              AND e.subject_kind = 'task' AND e.kind = 'task.retried'
              ORDER BY e.rowid DESC LIMIT 1), t.created_at),
            json_extract(t.content_json, '$.dependsOn'),
            NULL, 1, t.rowid
          FROM tasks t JOIN goals g ON g.id = t.goal_id
          LEFT JOIN goal_workflows w ON w.goal_id = g.id
          LEFT JOIN task_stages s ON s.task_id = t.id AND w.workflow = 'v2'
          WHERE t.status = 'registered' AND g.status = 'active'
            AND (NOT ?1 OR w.workflow = 'v2')
            AND (w.workflow IS NOT 'v2' OR (
              s.stage IN ('plan', 'implement', 'check', 'ai-review') AND s.hold_reason IS NULL
            ))
            AND t.id NOT IN (SELECT task_id FROM active WHERE task_id IS NOT NULL)
        ) ORDER BY sourceOrder, position
      `,
        )
        .all(Number(this.#v2Runtime));
      const goalIds = new Set(
        rows.flatMap(({ status, goalId }) =>
          status === "registered" && goalId ? [goalId] : [],
        ),
      );
      const dependencies = this.goalDependenciesByGoal([...goalIds]);
      return rows.map(
        ({ preparingEnvironment, queuedAt, dependsOn, ...row }) => {
          const waitingForGoals =
            row.status === "registered" && row.goalId
              ? (dependencies.get(row.goalId) ?? [])
                  .filter(
                    ({ status, released }) => status !== "done" && !released,
                  )
                  .map(({ ref }) => ref)
              : [];
          const waitingFor =
            row.goalId && dependsOn
              ? (JSON.parse(dependsOn) as string[]).flatMap((id) => {
                  const dependency = this.#taskDependency(row.goalId!, id);
                  return dependency?.status === "succeeded"
                    ? []
                    : [dependency?.ref ?? null];
                })
              : [];
          return {
            ...row,
            ...(queuedAt && { queuedAt }),
            ...(waitingFor.length > 0 && { waitingFor }),
            ...(waitingForGoals.length > 0 && { waitingForGoals }),
            ...(preparingEnvironment && {
              preparingEnvironment: true as const,
            }),
            ...(preparingEnvironment === "resolve" ||
            preparingEnvironment === "update"
              ? { resolvingDependencies: true as const }
              : {}),
          };
        },
      );
    });
  }

  activityRevision() {
    return this.#read(
      () =>
        this.#db
          .query<{ revision: number }>(
            `
        SELECT coalesce(max(rowid), 0) AS revision FROM events
        WHERE kind IN ('execution.queued', 'execution.started', 'execution.finished',
          'environment.started', 'environment.finished',
          'goal.registered', 'goal.status', 'goal.base-pinned', 'goal.base-updated',
          'goal.decomposition-blocked', 'goal.decomposition-retried', 'goal.dependency-released',
          'goal.exported', 'goal.auto-merge-set', 'publish.pushed', 'publish.pr-opened',
          'publish.auto-merge-set', 'publish.auto-merge-unavailable', 'publish.failed', 'publish.polled',
          'publish.pr-merged', 'publish.pr-closed', 'publish.branch-deleted',
          'task.registered', 'task.auto-registered', 'task.status', 'task.integrated',
          'task.stall-detected', 'task.stall-cleared',
          'project.stall-outage-detected', 'project.stall-outage-cleared',
          'task.retried', 'task.scope-requested', 'task.scope-granted', 'task.scope-grant-revoked', 'task.budget-exceeded',
          'host-check.carried-over',
          'goal.proposed', 'task.proposed', 'proposal.created', 'proposal.blocked', 'proposal.decided',
          'project.defaults-set', 'project.rule-set', 'goal.policy-set', 'task.policy-set',
          'project.scope-growth-set', 'goal.scope-growth-set', 'project.output-language-set',
          'decision.candidate-reviewed', 'decision.candidate-removed', 'decision.review-corrections-seen',
          'concierge.supersede-drafted')
          OR (kind = 'publish.authorized' AND json_extract(data, '$.step') = 'close-discard')
          OR (subject_kind = 'task'
            AND kind IN ('task.stage-changed', 'task.publish-ready', 'task.merge-ready')
            AND EXISTS (
              SELECT 1 FROM task_stages s JOIN goal_workflows w ON w.goal_id = s.goal_id
              WHERE s.task_id = events.subject_id AND w.workflow = 'v2'
            ))
          OR (subject_kind = 'goal' AND kind = 'goal.v2-completed' AND EXISTS (
              SELECT 1 FROM goal_workflows w WHERE w.goal_id = events.subject_id AND w.workflow = 'v2'
            ))
      `,
          )
          .get()!.revision,
    );
  }

  #panelActionCounts(goalIds: string, forPublish: boolean) {
    const rows = this.#db
      .query<ProposalRow & { goalId: string | null }>(
        `SELECT ${proposalColumns}, json_extract(content_json, '$.goalId') AS goalId
         FROM proposals WHERE status = 'pending'
           AND (SELECT status FROM goals WHERE id = goalId) IS NOT 'cancelled'
           AND (?1 IS NULL OR goalId IN (SELECT value FROM json_each(?1)))`,
      )
      .all(goalIds ?? null);
    let total = 0;
    const byGoal = new Map<string, number>();
    const hostCheckByGoal = new Map<string, { id: string; digest: string }>();
    const pendingTasksByGoal = new Map<string, number>();
    for (const { goalId, ...row } of rows) {
      const proposal = proposalRecord(row);
      if (
        !forPublish &&
        proposal.kind === "integration" &&
        goalId !== null &&
        goalWorkflow(this.#db, goalId) === "v2"
      )
        continue;
      if (
        !forPublish &&
        proposal.kind === "host-check" &&
        this.#latestOpenHostCheckId(proposal.content.taskId) !== proposal.id
      )
        continue;
      // An unfinished integration blocks publication regardless of its approval policy.
      const gate =
        forPublish && proposal.kind === "integration"
          ? null
          : this.#proposalGate(proposal);
      const requirements = gate && {
        ...gate,
        ...proposalAnswerRequirements(
          proposal,
          gate.policy,
          gate.loosening,
          gate.source,
        ),
      };
      const panelCannotAnswer =
        requirements &&
        !permitsPanelAnswer(proposal.source, requirements, "approve") &&
        !permitsPanelAnswer(proposal.source, requirements, "reject");
      const exhausted =
        !forPublish &&
        gate?.policy === "agent" &&
        (panelCannotAnswer || proposal.kind === "task") &&
        this.exhaustedAgentApproval(proposal.id);
      if (proposal.kind === "task" && goalId !== null && !exhausted)
        pendingTasksByGoal.set(
          goalId,
          (pendingTasksByGoal.get(goalId) ?? 0) + 1,
        );
      if (panelCannotAnswer && !exhausted) continue;
      total++;
      if (goalId !== null) {
        byGoal.set(goalId, (byGoal.get(goalId) ?? 0) + 1);
        if (proposal.kind === "host-check" && !hostCheckByGoal.has(goalId))
          hostCheckByGoal.set(goalId, {
            id: proposal.id,
            digest: proposal.digest,
          });
      }
    }
    return { total, byGoal, hostCheckByGoal, pendingTasksByGoal };
  }

  goalTurnFacts(goalIds: readonly string[]) {
    return this.#goalTurnFacts(goalIds, false);
  }

  #goalTurnFacts(goalIds: readonly string[], forPublish: boolean) {
    return this.#read(() => {
      const selected = JSON.stringify(
        goalIds.map((id) => this.#goalId(identifier(id))),
      );
      const {
        byGoal: approvals,
        hostCheckByGoal,
        pendingTasksByGoal,
      } = this.#panelActionCounts(selected, forPublish);
      const rows = this.#db
        .query<{
          goalId: string;
          total: number;
          done: number;
          retired: number;
          failed: number;
          cancelled: number;
          running: number;
          awaitingIntegration: number;
          heldTasks: number;
          unavailableTaskRef: string | null;
          failedRef: string | null;
          failedCode: string;
          lastTaskRef: string | null;
          lastTaskStatus: TaskRow["status"] | null;
          runningRef: string | null;
          runningActor: ActorKind | null;
          executionActor: ActorKind | null;
          executionTaskRef: string | null;
          queued: 0 | 1;
          planned: 0 | 1;
          exportable: 0 | 1;
        }>(
          `WITH selected AS MATERIALIZED (
             SELECT g.id, g.status, g.base_commit, w.workflow
             FROM json_each(?) AS keys JOIN goals g ON g.id = keys.value
             LEFT JOIN goal_workflows w ON w.goal_id = g.id AND NOT ?2
           ), task_facts AS (
             SELECT t.goal_id, count(*) AS total,
               count(*) FILTER (WHERE t.status = 'succeeded') AS done,
               count(*) FILTER (WHERE t.status = 'cancelled' AND (
                 EXISTS (SELECT 1 FROM task_supersessions s WHERE s.task_id = t.id)
                 OR EXISTS (SELECT 1 FROM task_withdrawals w WHERE w.task_id = t.id)
               )) AS retired,
               count(*) FILTER (WHERE t.status = 'failed') AS failed,
               count(*) FILTER (WHERE t.status = 'cancelled') AS cancelled,
               count(*) FILTER (WHERE CASE WHEN g.workflow = 'v2'
                 THEN s.stage IN ('plan', 'implement', 'check', 'ai-review') AND s.hold_reason IS NULL
                 ELSE t.status = 'running' END) AS running,
               count(*) FILTER (WHERE CASE WHEN g.workflow = 'v2'
                 THEN s.stage IN ('human-review', 'merge-queue') AND s.hold_reason IS NULL
                 ELSE t.status = 'awaiting-integration' END) AS awaitingIntegration,
               count(*) FILTER (WHERE s.hold_reason IS NOT NULL
                 AND s.stage NOT IN ('done', 'withdrawn') AND NOT ${v2AiHold("s")}) AS heldTasks,
               min(t.rowid) FILTER (WHERE t.status = 'registered'
                 AND json_extract(t.content_json, '$.actor') = 'Researcher') AS firstUnavailable,
               min(t.rowid) FILTER (WHERE t.status = 'failed') AS firstFailed,
               min(t.rowid) FILTER (WHERE t.status = 'running') AS firstRunning,
               max(t.status = 'registered' AND (g.workflow IS NOT 'v2' OR
                 (s.stage IN ('plan', 'implement', 'check', 'ai-review') AND s.hold_reason IS NULL))) AS registered
             FROM selected g JOIN tasks t ON t.goal_id = g.id
             LEFT JOIN task_stages s ON s.task_id = t.id AND g.workflow = 'v2'
             GROUP BY t.goal_id
           ), execution_facts AS (
             SELECT g.id,
               min(x.rowid) FILTER (WHERE x.status = 'running') AS firstRunning,
               max(x.status = 'queued') AS queued,
               max(x.actor = 'Planner' AND x.goal_id IS NOT NULL) AS planned
             FROM executions x
             LEFT JOIN tasks subject ON x.goal_id IS NULL AND subject.id = x.task_id
             JOIN selected g ON g.id = coalesce(x.goal_id, subject.goal_id)
             WHERE x.status IN ('queued', 'running')
               OR (x.actor = 'Planner' AND x.status = 'succeeded' AND x.goal_id IS NOT NULL)
             GROUP BY g.id
           )
           SELECT g.id AS goalId, coalesce(t.total, 0) AS total,
             coalesce(t.done, 0) AS done, coalesce(t.failed, 0) AS failed,
             coalesce(t.retired, 0) AS retired,
             coalesce(t.running, 0) AS running, coalesce(t.cancelled, 0) AS cancelled,
             coalesce(t.awaitingIntegration, 0) AS awaitingIntegration,
             coalesce(t.heldTasks, 0) AS heldTasks,
             unavailable.ref AS unavailableTaskRef,
             failed.ref AS failedRef, coalesce((
               SELECT json_extract(e.data, '$.code') FROM events e
               WHERE e.subject_id = failed.id AND e.subject_kind = 'task' AND e.kind = 'task.status'
               ORDER BY e.rowid DESC LIMIT 1
             ), 'unknown') AS failedCode,
             lastTask.ref AS lastTaskRef, lastTask.status AS lastTaskStatus,
             running.ref AS runningRef, json_extract(running.content_json, '$.actor') AS runningActor,
             x.actor AS executionActor, xt.ref AS executionTaskRef,
             (coalesce(e.queued, 0) OR (g.status = 'active' AND coalesce(t.registered, 0))) AS queued,
             coalesce(e.planned, 0) AS planned,
             (g.base_commit IS NOT NULL OR (
               (g.status = 'done' OR (t.done > 0 AND t.total = t.done + t.retired)) AND EXISTS (
                 SELECT 1 FROM tasks task JOIN events ev ON ev.subject_id = task.id
                 WHERE task.goal_id = g.id AND ev.subject_kind = 'task' AND ev.kind = 'task.integrated'
                   AND json_extract(ev.data, '$.head') IS NOT NULL
               )
             )) AS exportable
           FROM selected g LEFT JOIN task_facts t ON t.goal_id = g.id
           LEFT JOIN tasks unavailable ON unavailable.rowid = t.firstUnavailable
           LEFT JOIN tasks failed ON failed.rowid = t.firstFailed
           LEFT JOIN tasks running ON running.rowid = t.firstRunning
           LEFT JOIN tasks lastTask ON g.status = 'cancelled' AND lastTask.id = (
             SELECT task.id FROM tasks task
             LEFT JOIN events e ON e.rowid = (
               SELECT event.rowid FROM events event
               WHERE event.subject_id = task.id AND event.subject_kind = 'task'
                 AND event.kind = 'task.status'
               ORDER BY event.rowid DESC LIMIT 1
             )
             WHERE task.goal_id = g.id
             ORDER BY e.rowid DESC, task.rowid DESC LIMIT 1
           )
           LEFT JOIN execution_facts e ON e.id = g.id
           LEFT JOIN executions x ON x.rowid = e.firstRunning
           LEFT JOIN tasks xt ON xt.id = x.task_id`,
        )
        .all(selected, Number(forPublish));
      return new Map(
        rows.map(
          ({
            goalId,
            total,
            done,
            retired,
            failed,
            cancelled,
            running,
            awaitingIntegration,
            ...facts
          }) => [
            goalId,
            {
              ...facts,
              progress: {
                total,
                done,
                failed,
                running,
                awaitingIntegration,
                ...(cancelled > 0 && { cancelled }),
                ...(retired > 0 && { retired }),
              },
              approvals: approvals.get(goalId) ?? 0,
              hostCheck: hostCheckByGoal.get(goalId),
              pendingTaskProposals: pendingTasksByGoal.get(goalId) ?? 0,
            },
          ],
        ),
      );
    });
  }

  inboxRows(
    includeResolved: boolean,
    cutoff: string,
    problemsOnly = false,
    limit = 200,
    taskMerges?: Map<string, InboxTaskMerge | null>,
  ): InboxRow[] {
    return this.#read(() => {
      const inputs: InboxMergeInputs = { goals: new Map() };
      if (this.#v2CheckConfiguration) {
        const configuration = this.#v2CheckConfiguration;
        let local: ReturnType<CheckConfiguration["readLocal"]> | undefined;
        inputs.checks = {
          gitDir: configuration.gitDir,
          readLocal: () => (local ??= configuration.readLocal()),
        };
      }
      const waits = problemsOnly
        ? []
        : this.#db
            .query<{ taskId: string }>(
              `SELECT s.task_id AS taskId FROM task_stages s
               JOIN goals g ON g.id = s.goal_id AND g.status = 'active'
               JOIN goal_workflows w ON w.goal_id = g.id AND w.workflow = 'v2'
               WHERE s.hold_reason IS NULL AND s.pr_number IS NOT NULL
                 AND s.stage IN ('human-review', 'merge-queue')`,
            )
            .all()
            .flatMap(({ taskId }) => {
              try {
                const state = v2Task(this.#db, taskId);
                if (!state?.prNumber || state.holdReason) return [];
                const workflow = this.#v2TaskOperatorView(
                  taskId,
                  false,
                  inputs,
                );
                if (!workflow) return [];
                const { wait, merge, mergeReady } = workflow;
                const { revision } = state;
                const ready =
                  wait?.waitingFor === "human-review" ||
                  (mergeReady &&
                    (merge?.trigger !== "human" ||
                      wait?.waitingFor === "human-merge"));
                if (ready && workflow.stage === "merge-queue")
                  taskMerges?.set(
                    `task-v2-merge:${taskId}:${revision}`,
                    merge?.actions
                      ? { revision, actions: merge.actions }
                      : null,
                  );
                return ready
                  ? [
                      {
                        taskId,
                        revision,
                        prUrl: this.#v2TaskPullRequestUrl(this.#db, state),
                        approvalCarriedFrom: merge?.approvalCarriedFrom,
                        info:
                          wait?.nextAutomatic === "host-merge" &&
                          merge?.trigger !== "human"
                            ? 1
                            : 0,
                        action:
                          wait?.waitingFor === "human-merge" ||
                          wait?.waitingFor === "merge-authorization",
                        reason: wait && "reason" in wait ? wait.reason : null,
                      },
                    ]
                  : [];
              } catch {
                // A Task's display data must not take down the inbox.
                return [];
              }
            });
      return this.#db
        .query<InboxRow>(
          `
        WITH history(kind, version, at, goalId, taskId, proposalId, executionId,
                     modelText, wasResolved, code, rejectedCount, info, canRetry,
                     position, rejectedPathsJson) AS (
          SELECT CASE p.kind WHEN 'goal' THEN 'goal-registration'
                    WHEN 'task' THEN 'task-registration' ELSE p.kind END,
                 p.id, p.created_at, json_extract(p.content_json, '$.goalId'),
                 json_extract(p.content_json, '$.taskId'), p.id, NULL,
                 json_extract(p.content_json, '$.title'), p.status <> 'pending', NULL, NULL, 0, 0,
                 NULL, NULL
          FROM proposals AS p
          WHERE CASE WHEN json_valid(p.content_json) THEN p.status <> 'registered' END
          UNION ALL
          SELECT CASE json_extract(e.data, '$.status') WHEN 'failed' THEN 'task-failed'
                    WHEN 'succeeded' THEN 'task-succeeded' ELSE 'task-running' END,
                 e.id, e.at, t.goal_id, t.id, NULL,
                 e.execution_id, json_extract(t.content_json, '$.title'),
                 CASE WHEN json_extract(e.data, '$.status') = 'succeeded' THEN 0 ELSE
                   ${laterTaskStatus} END,
                 json_extract(e.data, '$.code'), json_array_length(e.data, '$.rejectedPaths'),
                 json_extract(e.data, '$.status') <> 'failed',
                 t.status = 'failed' AND (
                   SELECT count(*) FROM events AS retry
                   WHERE retry.subject_id = t.id AND retry.kind = 'task.retried'
                     AND retry.subject_kind = 'task'
                 ) < ${MAX_TASK_RETRIES}, e.rowid,
                 CASE WHEN ?3 AND json_type(e.data, '$.rejectedPaths') = 'array'
                      THEN json_extract(e.data, '$.rejectedPaths') END
          FROM events AS e JOIN tasks AS t ON e.subject_id = t.id
          WHERE e.kind = 'task.status' AND e.subject_kind = 'task'
            AND json_extract(e.data, '$.status') IN ('failed', 'succeeded', 'running')
            AND (json_extract(e.data, '$.status') <> 'running' OR json_extract(e.data, '$.code') IS NULL)
          UNION ALL
          SELECT 'task-failed', 'actor-unavailable', t.created_at, t.goal_id, t.id,
                 NULL, NULL, json_extract(t.content_json, '$.title'),
                 t.status <> 'registered' OR g.status <> 'active', 'actor-unavailable', NULL, 0, 0, NULL, NULL
          FROM tasks AS t JOIN goals AS g ON t.goal_id = g.id
          WHERE json_extract(t.content_json, '$.actor') = 'Researcher'
            AND (t.status = 'registered' OR (?1 AND t.status = 'cancelled'))
            AND (g.status = 'active' OR ?1)
          UNION ALL
          SELECT 'task-failed', x.id, x.finished_at, t.goal_id, t.id, NULL, x.id,
                 json_extract(t.content_json, '$.title'),
                 EXISTS (
                   SELECT 1 FROM executions AS newer
                   WHERE newer.task_id = t.id AND newer.actor = 'Executor' AND newer.mode = 'task'
                     AND newer.rowid > x.rowid
                 ) OR EXISTS (
                   SELECT 1 FROM events AS retry
                   WHERE retry.subject_id = t.id AND retry.subject_kind = 'task'
                     AND retry.kind = 'task.retried' AND retry.rowid > (
                       SELECT queued.rowid FROM events AS queued
                       WHERE queued.subject_id = x.id AND queued.subject_kind = 'execution'
                         AND queued.kind = 'execution.queued' LIMIT 1
                     )
                 ), 'path-violation', json_array_length(x.result_json, '$.rejectedPaths'), 0, 0,
                 (SELECT e.rowid FROM events AS e WHERE e.subject_id = x.id
                    AND e.subject_kind = 'execution' AND e.kind = 'execution.finished' LIMIT 1),
                 CASE WHEN json_type(x.result_json, '$.rejectedPaths') = 'array'
                      THEN json_extract(x.result_json, '$.rejectedPaths') END
          FROM executions AS x JOIN tasks AS t ON x.task_id = t.id
          WHERE ?3 AND x.actor = 'Executor' AND x.mode = 'task' AND x.status = 'failed'
            AND x.finished_at IS NOT NULL AND json_extract(x.result_json, '$.code') = 'path-violation'
          UNION ALL
          SELECT 'execution-over-budget', x.id, x.finished_at, coalesce(x.goal_id, t.goal_id),
                 x.task_id, NULL, x.id, CASE WHEN ?3 THEN coalesce(
                   json_extract(t.content_json, '$.title'), json_extract(g.content_json, '$.title')
                 ) END,
                 coalesce(${taskBudgetResolved}, 0),
                 NULL, NULL, 0, 0,
                 CASE WHEN ?3 THEN (SELECT e.rowid FROM events AS e WHERE e.subject_id = x.id
                    AND e.subject_kind = 'execution' AND e.kind = 'execution.finished' LIMIT 1) END,
                 NULL
          FROM executions AS x LEFT JOIN tasks AS t ON x.task_id = t.id
            LEFT JOIN goals AS g ON x.goal_id = g.id
          WHERE x.finished_at IS NOT NULL AND x.started_at IS NOT NULL
            AND ${executionOverBudget}
          UNION ALL
          SELECT 'task-v2-held', CAST(s.revision AS TEXT), s.updated_at, s.goal_id, s.task_id,
                 NULL, NULL, json_extract(t.content_json, '$.title'),
                 0, s.hold_reason, NULL, 0, 0, NULL, NULL
          FROM task_stages s JOIN tasks t ON t.id = s.task_id
          JOIN goal_workflows w ON w.goal_id = s.goal_id AND w.workflow = 'v2'
          WHERE s.hold_reason IS NOT NULL AND s.stage NOT IN ('done', 'withdrawn')
            AND NOT ${repairOwnsHold("s")}
            AND (s.hold_reason <> 'withdraw-pending' OR NOT ${v2GoalDiscardAuthorized("s.goal_id")})
          UNION ALL
          SELECT CASE s.stage WHEN 'human-review' THEN 'task-v2-review' ELSE 'task-v2-merge' END,
                 CAST(s.revision AS TEXT), s.updated_at, s.goal_id, s.task_id,
                 NULL, NULL, NULL, 0, json_extract(wait.value, '$.reason'), NULL,
                 coalesce(json_extract(wait.value, '$.info'), 0), 0, NULL, NULL
          FROM json_each(?5) AS wait
          JOIN task_stages s ON s.task_id = json_extract(wait.value, '$.taskId')
            AND s.revision = json_extract(wait.value, '$.revision')
          JOIN goals g ON g.id = s.goal_id AND g.status = 'active'
          UNION ALL
          SELECT 'task-v2-already-applied', e.id, e.at, t.goal_id, t.id,
                 NULL, NULL, NULL, 0, json_extract(e.data, '$.reason'), NULL, 1, 0, e.rowid, NULL
          FROM events e JOIN tasks t ON t.id = e.subject_id
          WHERE e.kind = 'task.stage-changed' AND e.at >= ?2
            AND json_extract(e.data, '$.to') = 'withdrawn'
            AND json_extract(e.data, '$.reason') IN ('already-applied', 'empty')
          UNION ALL
          SELECT 'task-v2-merge-queue-notice', e.id, e.at, t.goal_id, t.id,
                 NULL, NULL, NULL, 0, NULL, NULL, 1, 0, e.rowid, NULL
          FROM events e JOIN tasks t ON t.id = e.subject_id
          WHERE e.kind = 'task.merge-queue-notice' AND e.at >= ?2
          UNION ALL
          SELECT 'task-v2-auto-merge-sample', e.id, e.at, t.goal_id, t.id,
                 NULL, NULL, NULL, EXISTS (
                   SELECT 1 FROM events r WHERE r.subject_id = t.id
                     AND r.kind = 'task.auto-merge-sample-returned'
                     AND json_extract(r.data, '$.sampleEventId') = e.id
                 ), NULL, NULL, 1, 0, e.rowid, NULL
          FROM events e JOIN tasks t ON t.id = e.subject_id
          WHERE e.kind = 'task.auto-merge-sampled' AND json_extract(e.data, '$.sampled') = 1
            AND e.at >= ?2
          UNION ALL
          SELECT 'goal-v2-held', e.id, e.at, e.subject_id, NULL,
                 NULL, NULL, json_extract(g.content_json, '$.title'),
                 0, json_extract(e.data, '$.reason'), NULL, 0, 0, e.rowid, NULL
          ${openV2GoalHoldSql}
          UNION ALL
          SELECT 'goal-v2-held', p.id, p.created_at, g.id, NULL,
                 p.id, NULL, json_extract(g.content_json, '$.title'),
                 0, 'pending-task-proposal', NULL, 0, 0, NULL, NULL
          FROM proposals p JOIN goals g ON g.id = CASE WHEN json_valid(p.content_json) THEN json_extract(p.content_json, '$.goalId') END
          JOIN goal_workflows w ON w.goal_id = g.id AND w.workflow = 'v2'
          WHERE p.kind = 'task' AND p.status = 'pending' AND g.status = 'active'
          UNION ALL
          SELECT 'goal-completed', g.id, coalesce((
                   SELECT e.at FROM events AS e WHERE e.subject_id = g.id
                     AND e.subject_kind = 'goal' AND (
                       (e.kind = 'goal.status' AND json_extract(e.data, '$.status') = 'done')
                       OR (e.kind = 'goal.v2-completed' AND EXISTS (
                         SELECT 1 FROM goal_workflows w WHERE w.goal_id = g.id AND w.workflow = 'v2'
                       ))
                     ) ORDER BY e.rowid DESC LIMIT 1
                 ), g.created_at),
                 g.id, NULL, NULL, NULL, json_extract(g.content_json, '$.title'), 0, NULL, NULL, 1, 0,
                 NULL, NULL
          FROM goals AS g WHERE g.status = 'done'
          UNION ALL
          SELECT 'goal-dependency-cancelled', g.id || ':' || dependency.id, coalesce((
                   SELECT e.at FROM events AS e WHERE e.subject_id = dependency.id
                     AND e.subject_kind = 'goal' AND e.kind = 'goal.status'
                     AND json_extract(e.data, '$.status') = 'cancelled' ORDER BY e.rowid DESC LIMIT 1
                 ), dependency.created_at),
                 g.id, NULL, NULL, NULL, dependency.ref,
                 g.status <> 'active' OR release.goal_id IS NOT NULL, NULL, NULL, 0, 0, NULL, NULL
          FROM goals AS g ${goalDependencyJoins}
          WHERE NOT ?3 AND dependency.status = 'cancelled'
        ), items AS (
          SELECT history.*, w.workflow, CASE WHEN kind IN ('task-v2-already-applied', 'task-v2-merge-queue-notice') THEN 0
            WHEN kind IN ('task-v2-held', 'goal-v2-held') THEN g.status <> 'active'
            WHEN NOT ?3 THEN wasResolved OR coalesce(g.status = 'cancelled', 0)
            WHEN (history.goalId IS NOT NULL AND g.status IS NOT 'active')
              OR t.status IN ('succeeded', 'cancelled') THEN 1
            WHEN kind = 'execution-over-budget' OR code = 'actor-unavailable' THEN wasResolved
            WHEN executionId IS NOT NULL THEN wasResolved
            ELSE wasResolved OR t.status IS NOT 'failed'
          END AS resolved
          FROM history LEFT JOIN goals AS g ON history.goalId = g.id
            LEFT JOIN goal_workflows AS w ON w.goal_id = g.id
            LEFT JOIN tasks AS t ON ?3 AND history.taskId = t.id
          -- Budget findings currently come from a Goal or a Task, which always has a Goal.
          -- Keep Goal-less findings visible if a future execution has its own budget.
          WHERE (NOT ?6 OR w.workflow = 'v2'
            OR (history.goalId IS NULL AND kind IN ('goal-registration', 'execution-over-budget')))
            AND (NOT ?3 OR kind IN ('task-failed', 'execution-over-budget', 'task-v2-held', 'goal-v2-held'))
        ), ranked AS (
          SELECT *, ${
            problemsOnly
              ? `row_number() OVER (
                  PARTITION BY kind, (code IS 'path-violation'), (code IS 'actor-unavailable'), taskId,
                               CASE WHEN taskId IS NULL THEN version END
                  ORDER BY at DESC, position DESC, version DESC
                )`
              : "1"
          } AS rank
          FROM items WHERE (?1 OR NOT resolved)
            AND (resolved OR kind <> 'integration' OR workflow IS NOT 'v2')
            AND (resolved OR kind = 'task-v2-held' OR NOT ${v2GoalDiscardAuthorized("items.goalId")})
            AND (?3 OR NOT info OR at >= ?2 OR (kind = 'task-running' AND NOT resolved))
        )
        SELECT kind || ':' || CASE WHEN kind IN ('task-failed', 'task-succeeded', 'task-running',
                                                 'task-v2-held', 'task-v2-review', 'task-v2-merge')
                                   THEN taskId || ':' ELSE '' END || version AS id,
               kind, at, goalId, taskId, proposalId, executionId, modelText, resolved, code, info,
               rejectedCount, canRetry, rejectedPathsJson, workflow,
               CASE WHEN kind IN ('task-v2-review', 'task-v2-merge') THEN (
                 SELECT pr_number FROM task_stages WHERE task_id = ranked.taskId
               ) WHEN kind = 'task-v2-already-applied' THEN (
                 SELECT pr_number FROM task_stages WHERE task_id = ranked.taskId
               ) WHEN kind IN ('task-v2-auto-merge-sample', 'task-v2-merge-queue-notice') THEN (SELECT json_extract(data, '$.number') FROM events WHERE id = ranked.version) END AS prNumber,
               CASE WHEN kind IN ('task-v2-review', 'task-v2-merge') THEN (
                 SELECT json_extract(value, '$.prUrl') FROM json_each(?5)
                 WHERE json_extract(value, '$.taskId') = ranked.taskId
               ) WHEN kind = 'task-v2-already-applied' THEN (
                 SELECT json_extract(data, '$.prUrl') FROM events
                 WHERE subject_id = ranked.taskId AND kind = 'task.publish-result'
                   AND json_extract(data, '$.step') = 'close-pr'
                 ORDER BY rowid DESC LIMIT 1
               ) WHEN kind IN ('task-v2-auto-merge-sample', 'task-v2-merge-queue-notice') THEN (SELECT json_extract(data, '$.prUrl') FROM events WHERE id = ranked.version) END AS prUrl,
               CASE WHEN kind = 'task-v2-merge' THEN (
                 SELECT json_extract(value, '$.approvalCarriedFrom') FROM json_each(?5)
                 WHERE json_extract(value, '$.taskId') = ranked.taskId
               ) END AS approvalCarriedFrom,
               CASE WHEN code = 'env-missing' THEN json_extract(
                 (SELECT data FROM events WHERE events.id = ranked.version), '$.missingEnvironmentRole'
               ) END AS missingEnvironmentRole,
               (SELECT ref FROM goals WHERE id = ranked.goalId OR proposal_id = ranked.proposalId) AS goalRef,
               (SELECT ref FROM tasks WHERE id = ranked.taskId OR proposal_id = ranked.proposalId) AS taskRef,
               (SELECT count(*) FROM events WHERE subject_id = ranked.taskId
                  AND subject_kind = 'task' AND kind = 'task.retried') AS retries
        FROM ranked WHERE rank = 1
        ORDER BY (NOT resolved AND NOT info) DESC, at DESC,
                 CASE WHEN ?3 THEN position END DESC, version DESC LIMIT ?4
      `,
        )
        .all(
          Number(includeResolved),
          cutoff,
          Number(problemsOnly),
          limit,
          JSON.stringify(waits),
          Number(this.#v2Runtime),
        );
    });
  }

  inboxSeen(ids: readonly string[]): ReadonlySet<string> {
    return this.#read(
      () =>
        new Set(
          this.#db
            .query<{ id: string }>(
              "SELECT id FROM inbox_seen WHERE id IN (SELECT value FROM json_each(?))",
            )
            .all(JSON.stringify(ids))
            .map(({ id }) => id),
        ),
    );
  }

  markInboxSeen(ids: readonly string[]): void {
    if (!ids.length) return;
    this.#write(() => {
      this.#db
        .query(
          "INSERT OR IGNORE INTO inbox_seen SELECT value FROM json_each(?)",
        )
        .run(JSON.stringify(ids));
    });
  }

  returnAutoMergeSample(sampleEventId: string) {
    return this.workflowWrite((db, audit) => {
      const sample = db
        .query<{ taskId: string; returned: number }>(
          `SELECT t.id AS taskId, EXISTS (
           SELECT 1 FROM events r WHERE r.subject_id = t.id
             AND r.kind = 'task.auto-merge-sample-returned'
             AND json_extract(r.data, '$.sampleEventId') = e.id
         ) AS returned
         FROM events e JOIN tasks t ON t.id = e.subject_id
         WHERE e.id = ? AND e.kind = 'task.auto-merge-sampled'
           AND json_extract(e.data, '$.sampled') = 1`,
        )
        .get(sampleEventId);
      if (!sample) return false;
      if (!sample.returned)
        audit.append("task.auto-merge-sample-returned", "task", sample.taskId, {
          sampleEventId,
          origin: "operator-ui",
        });
      return true;
    });
  }

  static inspectWorkflowV1(filename: string) {
    try {
      if (!lstatSync(filename, { throwIfNoEntry: false })) return null;
      return this.#inspectDatabase(filename, (db) => {
        const version = db
          .query<{ user_version: number }>("PRAGMA user_version")
          .get()!;
        if (version.user_version > schemaVersion)
          throw new OrchestratorStoreError("read-failed");
        return projectWorkflowV1(db);
      });
    } catch {
      throw new OrchestratorStoreError("read-failed");
    }
  }

  static readRepairDrafts(filename: string, options: RepairDraftQuery) {
    const drafts = this.#inspectDatabase(filename, (db) =>
      listRepairDrafts(db, options),
    );
    if (!drafts) throw new OrchestratorStoreError("not-found");
    return drafts;
  }

  static #inspectDatabase<T>(filename: string, read: (db: Connection) => T) {
    const file = lstatSync(filename, { bigint: true });
    if (!file.isFile() || (file.mode & 0o077n) !== 0n)
      throw new OrchestratorStoreError("open-failed");
    const walPath = `${filename}-wal`;
    const wal = lstatSync(walPath, { throwIfNoEntry: false });
    if (wal && !wal.isFile()) throw new OrchestratorStoreError("open-failed");
    // A clean WAL-mode database can have no sidecars. Immutable mode can
    // read that checkpoint without asking SQLite to create any sidecars.
    const checkpoint = !wal || wal.size === 0;
    if (
      !checkpoint &&
      !lstatSync(`${filename}-shm`, { throwIfNoEntry: false })?.isFile()
    )
      throw new OrchestratorStoreError("open-failed");
    // SQLite builds do not all recognize file: URIs by default.
    const db = checkpoint
      ? new Database(
          `${pathToFileURL(filename)}?immutable=1`,
          constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
        )
      : new Database(filename, { readonly: true, strict: true });
    try {
      db.exec("PRAGMA busy_timeout=1000; PRAGMA query_only=ON");
      if (
        db.query<{ application_id: number }>("PRAGMA application_id").get()
          ?.application_id !== applicationId
      )
        throw new OrchestratorStoreError("open-failed");
      const result = db.transaction(() => read(db)).deferred();
      if (checkpoint) {
        // Immutable mode takes no locks. Discard the result if a concurrent
        // writer committed to the WAL or checkpointed during the read.
        const currentWal = lstatSync(walPath, { throwIfNoEntry: false });
        const current = lstatSync(filename, { bigint: true });
        if (
          (currentWal && currentWal.size !== 0) ||
          current.dev !== file.dev ||
          current.ino !== file.ino ||
          current.size !== file.size ||
          current.mtimeNs !== file.mtimeNs ||
          current.ctimeNs !== file.ctimeNs
        )
          throw new OrchestratorStoreError("read-failed");
      }
      return result;
    } finally {
      db.close();
    }
  }

  listEvents(options: { subjectId?: string; limit: number }) {
    const input = fields(options, ["subjectId", "limit"]);
    const subjectId = Object.hasOwn(input, "subjectId")
      ? identifier(input.subjectId)
      : null;
    const limit = integer(input.limit, 1, 1000);
    return this.#read(() => {
      const resolvedSubject =
        subjectId === null ? null : this.#taskId(this.#goalId(subjectId));
      return freeze(
        this.#db
          .query<EventRow>(
            `SELECT ${eventColumns} FROM events ${resolvedSubject === null ? "" : "WHERE subject_id = ?"} ORDER BY rowid DESC LIMIT ?`,
          )
          .all(
            ...(resolvedSubject === null ? [limit] : [resolvedSubject, limit]),
          )
          .map(({ data, ...row }) => {
            const eventData: unknown = JSON.parse(data);
            return freeze({ ...row, data: eventData });
          }),
      );
    });
  }

  decisionHistory(limit = 20) {
    integer(limit, 1, 200);
    return this.#read(() => {
      const rows = this.#db
        .query<{
          id: string;
          proposalId: string;
          gate: Gate;
          result: Decision;
          at: string;
          policy: Policy;
          source: EffectivePolicy["source"];
          details: string | null;
          reasons: string | null;
          executionResult: string | null;
          operatorInstructionDigest: unknown;
          goalId: string | null;
          taskId: string | null;
        }>(
          `
        SELECT a.id, a.proposal_id AS proposalId, a.gate, a.decision AS result, a.at,
          a.policy, a.policy_source AS source, a.policy_details_json AS details,
          a.reasons_json AS reasons, e.result_json AS executionResult,
          json_extract(d.data, '$.operatorInstructionDigest') AS operatorInstructionDigest,
          coalesce(g.id, json_extract(p.content_json, '$.goalId')) AS goalId,
          coalesce(t.id, json_extract(p.content_json, '$.taskId')) AS taskId
        FROM approvals a JOIN proposals p ON p.id = a.proposal_id
        LEFT JOIN goals g ON g.proposal_id = p.id
        LEFT JOIN tasks t ON t.proposal_id = p.id
        LEFT JOIN executions e ON e.id = json_extract(a.answerer_json, '$.executionId')
        LEFT JOIN events d ON d.subject_kind = 'proposal' AND d.subject_id = p.id
          AND d.kind = 'proposal.decided' AND json_extract(d.data, '$.approvalId') = a.id
        WHERE a.answerer_kind = 'agent' ORDER BY a.rowid DESC LIMIT ?
      `,
        )
        .all(limit);
      let bytes = 0;
      const history = [];
      for (const {
        policy,
        source,
        details,
        reasons,
        executionResult,
        operatorInstructionDigest,
        ...row
      } of rows) {
        const entry = {
          ...row,
          ...this.#subjectRefs(row.goalId, row.taskId),
          setting: details
            ? (JSON.parse(details) as EffectivePolicy)
            : { policy, source },
          ...(typeof operatorInstructionDigest === "string" &&
            digestPattern.test(operatorInstructionDigest) && {
              operatorInstructionDigest,
            }),
          reasons: (() => {
            const modelReasons: unknown = reasons
              ? JSON.parse(reasons)
              : executionResult
                ? JSON.parse(executionResult)?.reasons
                : undefined;
            return Array.isArray(modelReasons)
              ? modelReasons.filter(
                  (reason): reason is string => typeof reason === "string",
                )
              : [];
          })(),
        };
        bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (bytes > 768 * 1024) break;
        history.push(entry);
      }
      return freeze(history);
    });
  }

  effectivePolicy(
    gate: Gate,
    context: { goalId?: string; taskId?: string } = {},
  ): ApprovalPolicy {
    const validGate = oneOf(gate, [...GATES, "host-check"]);
    const input = fields(context, ["goalId", "taskId"]);
    const goalId = Object.hasOwn(input, "goalId")
      ? identifier(input.goalId)
      : null;
    const taskId = Object.hasOwn(input, "taskId")
      ? identifier(input.taskId)
      : null;
    return this.#read(() =>
      this.#db
        .transaction(() => {
          const task =
            taskId === null ? null : taskRecord(required(this.#task(taskId)));
          const suppliedGoalId = goalId === null ? null : this.#goalId(goalId);
          if (task && suppliedGoalId !== null && task.goalId !== suppliedGoalId)
            throw new OrchestratorStoreError("context-mismatch");
          const id = task?.goalId ?? suppliedGoalId;
          if (validGate === "host-check") return freeze(hostCheckPolicy);
          const layers =
            id === null
              ? { defaults: this.#defaults() }
              : this.#goalLayers(goalRecord(required(this.#goal(id))).content);
          if (validGate === "integration" && task && id !== null) {
            const latest = this.#latestIntegrationProposalId(task.id);
            const row = latest && this.#proposal(latest);
            const proposal = row ? proposalRecord(row) : null;
            return freeze(
              this.#integrationPolicy(
                task,
                goalRecord(required(this.#goal(id))).content,
                proposal?.kind === "integration" &&
                  (task.status === "awaiting-integration" ||
                    task.status === "succeeded" ||
                    (task.status === "running" &&
                      this.#integrationProgress(task.id)?.proposalId ===
                        proposal.id))
                  ? proposal
                  : undefined,
              ),
            );
          }
          return freeze(
            this.#resolveGate(
              validGate,
              {
                ...layers,
                task: task?.content.policies ?? {},
              },
              id === null ? {} : { goalId: id },
            ),
          );
        })
        .deferred(),
    );
  }
}
