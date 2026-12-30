import {
  legacyOperatorMethods,
  retiredWorkflowReply,
  workflowV1Removed,
} from "./workflow-runtime.ts";
import { screenGoalNoteWrite } from "./goal-planning-store.ts";
import {
  DecisionAskBackError,
  queueDecisionAskBack,
} from "./decision-ask-back.ts";
import { OUTPUT_LANGUAGES } from "../output-language.ts";
import {
  plannerQuestionBases,
  validQuestionAnswerText,
} from "./question-schema.ts";
import {
  validDecisionDestination,
  type DecisionStreak,
} from "./decision-history.ts";
import { decisionAskCardSchema } from "./decision-ask-card.ts";
import type {
  ConciergeLifecycleStatus,
  RestartError,
} from "./concierge-recycle.ts";
import {
  memoryEntrySources,
  memoryKey,
  screenMemorySources,
  type HandoffDue,
} from "./memory.ts";
import {
  validateProjectInstructionText,
  InstructionLayerError,
  instructionLayerFiles,
  ROLE_INSTRUCTION_PATHS,
  type InstructionLayerRole,
} from "../instruction-layers.ts";
import { autoMergeMethods, type PublishFailure } from "../publish/port.ts";
import {
  GOAL_POLICIES,
  RULE_GATES,
  validateDelegationRules,
} from "./delegation.ts";
import {
  SCOPE_GROWTH_MODES,
  scopeGrowthBinding,
} from "./scope-growth-settings.ts";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { connect, createServer, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import { privatePath } from "../config/layers.ts";
import { isTerminalSize } from "../sandbox-runtime.ts";

import { escapeTerminalControls } from "./analysis.ts";
import { ClaudeRunError } from "./claude-errors.ts";
import { readTargetInstructionLayers } from "./concierge.ts";
import type { ConciergeTerminalHub } from "./concierge-terminal.ts";
import {
  builtInCredentialScanner,
  credentialHoldReason,
  checkWorkplaceText,
  type CredentialScanner,
} from "./credential-scan.ts";
import { humanWaitSchedule } from "./human-wait-reminder.ts";
import {
  changedInboxIds,
  countHumanWaits,
  inboxLimit,
  inboxSnapshot,
  remindHumanWaits,
  pendingHumanWaitReminders,
  type InboxSource,
} from "./inbox.ts";
import {
  validateHostCheckCarryOverDiff,
  type HostCheckCarryOverDiff,
} from "./host-checks.ts";
import {
  ContractError,
  fields,
  GATES,
  identifier,
  integer,
  unique,
  string,
  oneOf,
} from "./model.ts";
import {
  goalDiscardBinding,
  goalStatuses,
  operatorActivity,
  operatorActivityRevision,
  operatorGoal,
  operatorGoalList,
  type operatorInbox,
  operatorNow,
  projectOperatorInbox,
  operatorProposal,
  operatorStatus,
  operatorTaskList,
  readGoalTimeline,
  type GoalTimeline,
  type PlannerAsk,
  readOperatorProblems,
  readOperatorRecentGoalEvents,
  readOperatorTask,
  screenPlannerAsk,
  readReviewFindings,
  readWorkerNote,
  type ReviewFindings,
} from "./operator-read.ts";
import {
  proposalFileContent,
  proposalFileDiff,
  proposalFiles,
} from "./proposal-files.ts";
import { strictSources, withheldField } from "./proposal-screening.ts";
import {
  answerFromPanel,
  answerManyFromPanel,
  parsePanelAnswer,
} from "./proposal-answer.ts";
import {
  OperatorApprovalRejected,
  OrchestratorStoreError,
  validateRetryNote,
  type GoalDiscardBinding,
  type OrchestratorStore,
  type StoreErrorCode,
} from "./store.ts";
import type { ApprovalRejectionReason } from "./task-hold-rejection.ts";
import { localMainCommit, readGoalBranchHead } from "./tasks.ts";
import {
  WorkplaceEnvironmentError,
  type WorkplaceEnvironment,
} from "./workplace-environment.ts";
import type { createWorkplaceUpdateControl } from "./workplace-update-control.ts";
import type { V2HostCheckRequest } from "./v2-host-check-store.ts";

export const operatorTaskReviewActions = [
  "approve",
  "revise",
  "rebuild",
  "withdraw",
  "resume",
  "accept-merged",
  "close-as-withdrawn",
  "approve-checks",
  "reject-checks",
] as const;

export interface InboxReminderObservation {
  ids: ReadonlySet<string>;
  readCurrentInbox: () => ReturnType<typeof operatorInbox>;
  markDelivered?: (ids: readonly string[]) => void;
}

interface OperatorApiOptions extends InboxSource {
  stateDirectory: string;
  /** The target's private local.json, fingerprinted when actions stop. */
  localConfigFile?: string;
  tryHostCheckRecoverySlot?: () => (() => void) | undefined;
  refreshV2HostCheckRequest?: (
    taskId: string,
  ) => Promise<V2HostCheckRequest | null | undefined>;
  wakeV2HostCheck?: () => void;
  wakeDecisionAskBack?: () => void;
  repository?: { project: string; repositoryPath: string };
  scan?: CredentialScanner;
  maxLineBytes?: number;
  pollMs?: number;
  observeInbox?: (
    items: ReturnType<typeof operatorInbox>,
    reminders?: InboxReminderObservation,
  ) => void;
  observeInboxActive?: () => boolean;
  humanWaitReminderStages?: () => readonly number[] | undefined;
  terminal?: ConciergeTerminalHub;
  workplaceUpdate?: ReturnType<typeof createWorkplaceUpdateControl>;
  workplace?: { signal: AbortSignal; stop(): void; requestHandoff?(): void };
  conciergeLifecycle?: () => ConciergeLifecycleStatus | undefined;
  restartConcierge?: () => RestartError | undefined;
  newConciergeSession?: () => RestartError | undefined;
  memoryLifetimeHandoffDue?: () => HandoffDue | undefined;
  environment?: WorkplaceEnvironment;
  taskPublisher?: { wake(): void };
}

type RequestId = string | number;
type ExportBlockReason = "branch-checked-out" | "non-fast-forward";
type OperatorGoal = NonNullable<ReturnType<typeof operatorGoal>>;
type GoalNextAction = NonNullable<OperatorGoal["nextAction"]>;
type FailedGoalAction = Extract<GoalNextAction, { kind: "failed" }>;
type GoalBaseBlockReason =
  | "goal-inactive"
  | "branch-not-owned"
  | "task-in-progress"
  | "task-succeeded"
  | "integration-proposal"
  | "integration-history"
  | "base-already-updated"
  | "no-pinned-base"
  | "goal-waiting"
  | "tasks-pending"
  | "pr-open"
  | "stale-head"
  | "unavailable";

type OperatorGoalDetail = Omit<OperatorGoal, "nextAction"> & {
  record: GoalTimeline;
  goalBoundaryHeld?: true;
  goalBoundaryHoldReason?: ReturnType<
    OrchestratorStore["goalBoundaryHoldReason"]
  >;
  plannerAsk?: PlannerAsk;
  goalNote?: NonNullable<ReturnType<OrchestratorStore["getGoalNote"]>>;
  completionEvidence?: NonNullable<
    ReturnType<OrchestratorStore["getGoalCompletionEvidence"]>
  >;
  nextAction?:
    | Exclude<GoalNextAction, FailedGoalAction>
    | (Omit<FailedGoalAction, "task"> & {
        task:
          | (NonNullable<FailedGoalAction["task"]> & {
              reviewFindings?: ReviewFindings;
              workerNote?: ReviewFindings;
            })
          | null;
      });
  head: string | null;
  headAvailable: boolean;
  discardBinding?: GoalDiscardBinding;
  // Keep the read response compatible with clients that understand legacy previews.
  exportPreview: {
    branch: string;
    from: string | null;
    to: string;
    target: string;
  } | null;
  exportBlockReason: ExportBlockReason | null;
  baseUpdatePreview?: { from: string; to: string };
  baseUpdateBlocked?: { reason: GoalBaseBlockReason };
  planningCommit?: string;
};
type ErrorCode =
  | StoreErrorCode
  | PublishFailure
  | "invalid-request"
  | "invalid-params"
  | "goal-text-too-large"
  | "unknown-method"
  | "terminal-idle"
  | "terminal-unavailable"
  | "terminal-restarting"
  | RestartError
  | "terminal-exited"
  | "terminal-read-only"
  | "export-unavailable"
  | ExportBlockReason
  | "already-exported"
  | "credential-leak"
  | "scan-incomplete"
  | "ask-back-limit"
  | "ask-back-pending"
  | "workplace-stop-unconfirmed"
  | "workplace-busy"
  | "workplace-publishing"
  | "workplace-vm-jobs-busy"
  | "workplace-drain-ended"
  | "workplace-unavailable"
  | WorkplaceEnvironmentError["code"]
  | "stale-base";
type Reply =
  | { result: unknown }
  | {
      error: {
        code: ErrorCode;
        message?: string;
        reason?: ApprovalRejectionReason;
      };
    };

function withoutPlannerAsk(
  note: NonNullable<OperatorGoalDetail["goalNote"]>,
  text: string,
) {
  const rationale = note.sections["plan-rationale"].filter(
    (entry) => entry.text !== text,
  );
  return {
    ...note,
    sections: { ...note.sections, "plan-rationale": rationale },
  };
}

function replyHasPlannerAskText(result: unknown) {
  return (
    Array.isArray(result) &&
    result.some((problem) => typeof problem?.plannerAsk?.text === "string")
  );
}

function replyHasModelNoteText(result: unknown) {
  return (
    Array.isArray(result) &&
    result.some((problem) =>
      [problem?.reviewFindings, problem?.workerNote].some(
        (note) => note && typeof note === "object" && "text" in note,
      ),
    )
  );
}

function withholdReplyModelNotes(method: string, result: unknown) {
  const withhold = (slot?: {
    reviewFindings?: ReviewFindings;
    workerNote?: ReviewFindings;
    plannerAsk?: PlannerAsk;
    scopeRequest?: { reason: ReviewFindings };
  }) => {
    let changed = false;
    for (const field of [
      "reviewFindings",
      "workerNote",
      "plannerAsk",
    ] as const) {
      const note = slot?.[field];
      if (slot && note && "text" in note) {
        slot[field] = withheldField;
        changed = true;
      }
    }
    if (slot?.scopeRequest?.reason && "text" in slot.scopeRequest.reason) {
      slot.scopeRequest.reason = withheldField;
      changed = true;
    }
    return changed;
  };
  const withholdReason = (entry: {
    reason?: string;
    reasonWithheld?: true;
  }) => {
    if (entry.reason === undefined) return false;
    delete entry.reason;
    entry.reasonWithheld = true;
    return true;
  };
  switch (method) {
    case "goal.get": {
      const goal = result as OperatorGoalDetail;
      const { nextAction, record, plannerAsk, goalNote } = goal;
      let changed = withhold(goal);
      if (goalNote && plannerAsk && "text" in plannerAsk)
        goal.goalNote = withoutPlannerAsk(goalNote, plannerAsk.text);
      if (
        nextAction?.kind === "failed" &&
        withhold(nextAction.task ?? undefined)
      )
        changed = true;
      for (const entry of record?.entries ?? [])
        if (withholdReason(entry)) changed = true;
      return changed;
    }
    case "task.get": {
      const task = result as NonNullable<
        Awaited<ReturnType<typeof readOperatorTask>>
      >;
      let changed = withhold(task.failure);
      if (task.workflow?.diagnosis?.diagnosis) {
        delete task.workflow.diagnosis.diagnosis;
        changed = true;
      }
      if (task.workflow?.plannerAnswers) {
        delete task.workflow.plannerAnswers;
        changed = true;
      }
      if (task.failure?.guestOutput && "tail" in task.failure.guestOutput) {
        const { tail: _tail, ...output } = task.failure.guestOutput;
        task.failure.guestOutput = { ...output, withheld: true };
        changed = true;
      }
      for (const { events } of task.timeline?.attempts ?? [])
        for (const entry of events) {
          if (withholdReason(entry)) changed = true;
          if (entry.output?.tail !== undefined) {
            const { tail: _tail, ...output } = entry.output;
            entry.output = { ...output, withheld: true };
            changed = true;
          }
        }
      return changed;
    }
    case "problem.list": {
      let changed = false;
      for (const problem of result as Awaited<
        ReturnType<typeof readOperatorProblems>
      >) {
        if ("code" in problem && withhold(problem)) changed = true;
      }
      return changed;
    }
    default:
      return false;
  }
}

function withholdGoalRecordNotes({ record }: OperatorGoalDetail) {
  let changed = false;
  for (const entry of record?.entries ?? []) {
    if (entry.note === undefined) continue;
    delete entry.note;
    changed = true;
  }
  return changed;
}

export async function screenOperatorReadReply(
  method: string,
  result: unknown,
  serialized: string,
  scan?: CredentialScanner,
): Promise<void> {
  // These read paths screen the original source before constructing the reply.
  if (
    method === "settings.getProjectInstructions" ||
    method === "settings.setProjectInstructions" ||
    method === "memory.search" ||
    method === "memory.get"
  )
    return;
  const hasPlannerAsk =
    method === "problem.list" && replyHasPlannerAskText(result);
  const check =
    method === "goal.get" ||
    method === "task.get" ||
    method === "workplace.now" ||
    (method === "problem.list" &&
      (hasPlannerAsk || replyHasModelNoteText(result)))
      ? (scan ?? builtInCredentialScanner)
      : scan;
  try {
    await check?.(serialized);
  } catch (error) {
    if (method === "inbox.list") {
      const items = result as ReturnType<typeof operatorInbox>;
      let withheld = false;
      for (const item of items) {
        if (
          !("askBack" in item) ||
          item.askBack.state !== "finished" ||
          !("answer" in item.askBack)
        )
          continue;
        const { answer: _answer, ...progress } = item.askBack;
        item.askBack = { ...progress, failure: credentialHoldReason(error) };
        withheld = true;
      }
      if (!withheld) throw error;
      await check?.(JSON.stringify(items));
      return;
    }
    // A credential pattern can span model text and adjacent response fields.
    if (method === "goal.get") {
      if (withholdReplyModelNotes(method, result)) {
        try {
          await check?.(JSON.stringify(result));
          return;
        } catch {
          // Goal record notes may still match in the serialized reply.
        }
      }
      if (withholdGoalRecordNotes(result as OperatorGoalDetail)) {
        try {
          await check?.(JSON.stringify(result));
          return;
        } catch {
          throw error;
        }
      }
      throw error;
    }
    const recheck = method === "problem.list" && !hasPlannerAsk ? scan : check;
    if (!withholdReplyModelNotes(method, result)) throw error;
    await recheck?.(JSON.stringify(result));
  }
}

type Client = {
  subscribedSnapshot?: Map<string, string>;
  activityRevision?: string;
  send: Parameters<ConciergeTerminalHub["attach"]>[0];
  pendingBytes: number;
};

const failure = (code: ErrorCode): Reply => ({ error: { code } });
const maxClients = 8;
const maxPendingBytes = 1024 * 1024;
const maxTerminalInputBytes = 16 * 1024;
const maxDraftCharacters = 2000;
const shutdownBlockedMethods = new Set([
  "task.review",
  "task.merge",
  "task.answerQuestion",
  "decision.overturnPlannerAnswer",
  "settings.setPlannerQuestionRouting",
  "decision.askBack",
  "task.answerHostCheck",
  "hostCheck.clearInterrupted",
  "goal.discard",
  "goal.setAutoMerge",
  "goal.releaseDependency",
  "proposal.answer",
  "proposal.answerMany",
  "environment.build",
  "workplace.stop",
  "workplace.updateStop",
  "workplace.updateBegin",
  "workplace.updateCancel",
  "concierge.restart",
  "concierge.newSession",
  "inbox.markSeen",
  "inbox.acknowledgeAdvisoryNotice",
  "inbox.returnSample",
  "goal.setPolicy",
  "goal.editNote",
  "decision.declineScope",
  "decision.reviewCandidate",
  "decision.markReviewCorrectionsSeen",
  "decision.removeRule",
  "goal.clearBoundaryHold",
  "policy.setDefault",
  "policy.setRules",
  "policy.setScopeGrowth",
  "settings.setProjectInstructions",
  "settings.setOutputLanguage",
  "memory.put",
  "memory.delete",
  "memory.markSeen",
  "concierge.draft",
  "concierge.input",
  "concierge.resize",
]);

export function isShutdownBlockedMethod(method: string) {
  return shutdownBlockedMethods.has(method);
}

export function draftToConcierge(
  store: OrchestratorStore,
  terminal: ConciergeTerminalHub | undefined,
  client: Parameters<ConciergeTerminalHub["attach"]>[0],
  params: unknown,
): Reply {
  if (!terminal) return failure("terminal-unavailable");
  if (!terminal.acceptsDraft)
    return failure(
      terminal.status === "terminal-exited"
        ? terminal.status
        : "terminal-unavailable",
    );
  if (!terminal.ownsInput(client)) return failure("terminal-read-only");
  try {
    const { text } = fields(params, ["text"]);
    if (typeof text !== "string") throw new ContractError();
    const characters = Array.from(
      text.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ""),
    ).slice(0, maxDraftCharacters);
    if (!characters.length) throw new ContractError();
    const sanitized = characters.join("");
    const sha256 = createHash("sha256").update(sanitized).digest("hex");
    store.recordConciergeDraft(characters.length, sha256);
    const queued = terminal.queueDraft(sanitized, {
      onQueued: (status, waitMs) =>
        store.recordConciergeDraftQueued(
          sha256,
          characters.length,
          status,
          waitMs,
        ),
      onDelivered: (waitedMs) =>
        store.recordConciergeDraftDelivered(sha256, waitedMs),
      onFailed: (reason, waitedMs) =>
        store.recordConciergeDraftFailed(sha256, reason, waitedMs),
    });
    return {
      result: { characters: characters.length, ...(queued && { queued }) },
    };
  } catch (error) {
    return failure(
      error instanceof ContractError ? "invalid-params" : "write-failed",
    );
  }
}

export async function readOperatorGoal(
  store: OrchestratorStore,
  stateDirectory: string,
  id: string,
  destination?: Pick<OperatorApiOptions, "scan">,
): Promise<OperatorGoalDetail | null> {
  const summary = operatorGoal(store, id);
  if (!summary) return null;
  const { nextAction: next, ...detail } = summary;
  const findings =
    next?.kind === "failed" && next.code === "review-concern" && next.task
      ? readReviewFindings(store, next.task.id, destination?.scan)
      : undefined;
  const stoppedTask =
    next?.kind === "failed" && next.code === "no-changes" && next.task
      ? summary.tasks.find((task) => task.id === next.task?.id)
      : undefined;
  const note =
    stoppedTask?.status === "failed"
      ? readWorkerNote(stateDirectory, stoppedTask, destination?.scan)
      : undefined;
  const head = summary.publish.taskPullRequests
    ? { head: null, headAvailable: false }
    : await readGoalBranchHead(stateDirectory, summary.id).then(
        (head) => ({ head, headAvailable: true }),
        () => ({ head: null, headAvailable: false }),
      );
  const [reviewFindings, workerNote, record] = await Promise.all([
    findings,
    note,
    readGoalTimeline(store, summary.id, destination?.scan),
  ]);
  const nextAction =
    !head.headAvailable && next && "discard" in next && next.discard
      ? { ...next, discard: false }
      : next?.kind === "failed" &&
          next.task &&
          (reviewFindings !== undefined || workerNote !== undefined)
        ? {
            ...next,
            task: {
              ...next.task,
              ...(reviewFindings !== undefined && { reviewFindings }),
              ...(workerNote !== undefined && { workerNote }),
            },
          }
        : next;
  const discardBinding =
    head.headAvailable && summary.turn.reason.kind !== "v1-history"
      ? goalDiscardBinding(store, summary.id)
      : undefined;
  let goalNote = store.getGoalNote(summary.id);
  const completionEvidence = store.getGoalCompletionEvidence(summary.id);
  const ask = store.v2GoalPlannerAsk(summary.id);
  const plannerAsk =
    ask && (await screenPlannerAsk(store, ask, destination?.scan));
  if (
    goalNote &&
    ask?.status === "available" &&
    plannerAsk &&
    "withheld" in plannerAsk
  )
    goalNote = withoutPlannerAsk(goalNote, ask.text);
  if (goalNote) {
    try {
      await checkWorkplaceText(destination?.scan, ...strictSources(goalNote));
    } catch {
      goalNote = null;
    }
  }
  const goalBoundaryHoldReason =
    summary.status === "active"
      ? store.goalBoundaryHoldReason(summary.id)
      : undefined;
  const goal = {
    ...detail,
    record,
    ...(goalBoundaryHoldReason && {
      goalBoundaryHeld: true as const,
      goalBoundaryHoldReason,
    }),
    ...(goalNote && { goalNote }),
    ...(plannerAsk && { plannerAsk }),
    ...(completionEvidence && { completionEvidence }),
    ...(nextAction && { nextAction }),
    ...(discardBinding && { discardBinding }),
  };
  if (discardBinding?.withoutPr) goal.discardWithoutPr = true;
  else delete goal.discardWithoutPr;
  const planningCommit =
    head.headAvailable && head.head === null
      ? store.getGoal(goal.id)?.planningCommit
      : null;
  return {
    ...goal,
    ...head,
    ...(planningCommit && { planningCommit }),
    exportPreview: null,
    exportBlockReason: null,
  };
}

export async function readOperatorGoalList(
  store: OrchestratorStore,
  stateDirectory: string,
  status?: Parameters<typeof operatorGoalList>[1],
) {
  return Promise.all(
    operatorGoalList(store, status).map(async (goal) => {
      const next = goal.nextAction;
      const closedPrDiscard = next && "discard" in next && next.discard;
      if (!closedPrDiscard && !goal.discardWithoutPr) return goal;
      try {
        await readGoalBranchHead(stateDirectory, goal.id);
        return goal;
      } catch {
        const masked = {
          ...goal,
          ...(closedPrDiscard && { nextAction: { ...next, discard: false } }),
        };
        delete masked.discardWithoutPr;
        return masked;
      }
    }),
  );
}

export function operatorAction(
  store: OrchestratorStore,
  method: "goal.discard" | "goal.releaseDependency",
  params: unknown,
  taskPublisher?: OperatorApiOptions["taskPublisher"],
): Reply {
  try {
    if (method === "goal.releaseDependency") {
      const { id, dependencyId } = fields(params, ["id", "dependencyId"]);
      store.releaseGoalDependency(identifier(id), identifier(dependencyId));
      return { result: { ok: true } };
    }
    const input = fields(params, [
      "id",
      "confirm",
      "expectedHead",
      "expectedClosedPrNumber",
      "withoutPr",
    ]);
    const key = identifier(input.id);
    const goal = store.getGoal(key);
    if (!goal) return failure("not-found");
    if (store.goalWorkflow(goal.id) !== "v2") return retiredWorkflowReply();
    const { confirm } = fields(params, ["id", "confirm"]);
    if (typeof confirm !== "string") throw new ContractError();
    const result = store.discardV2Goal(goal.id, confirm, "operator-ui");
    taskPublisher?.wake();
    return { result };
  } catch (error) {
    if (error instanceof ContractError) return failure("invalid-params");
    if (error instanceof OrchestratorStoreError) return failure(error.code);
    return failure("write-failed");
  }
}

export async function taskQuestionAction(
  store: OrchestratorStore,
  params: unknown,
  channel: unknown,
  scan: CredentialScanner = builtInCredentialScanner,
): Promise<Reply> {
  if (channel !== "cli" && channel !== "operator-ui")
    return failure("approval-forbidden");
  try {
    const { id, revision, questionId, text, selectedLabel } = fields(params, [
      "id",
      "revision",
      "questionId",
      "text",
      "selectedLabel",
    ]);
    const taskId = identifier(id);
    const expected = integer(revision, 0, Number.MAX_SAFE_INTEGER);
    const pendingId = identifier(questionId);
    if (!validQuestionAnswerText(text)) throw new ContractError();
    const label = optionalDecisionLabel(selectedLabel);
    let hit = false;
    try {
      await builtInCredentialScanner(text);
      await scan(text);
    } catch (error) {
      hit = credentialHoldReason(error) === "credential-leak";
      if (!hit) return failure("scan-incomplete");
    }
    const result = store.operatorAnswerExecutorQuestion(
      taskId,
      expected,
      pendingId,
      hit ? "" : text,
      channel,
      hit,
      label,
    );
    return result ? { result } : failure("credential-leak");
  } catch (error) {
    if (error instanceof OrchestratorStoreError) return failure(error.code);
    return failure(
      error instanceof ContractError ? "invalid-params" : "write-failed",
    );
  }
}

function optionalDecisionLabel(value: unknown) {
  const max =
    decisionAskCardSchema.properties.options.items.properties.label.maxLength;
  return value === undefined || value === null
    ? value
    : string(value, 1, max * 2);
}

export async function decisionAskBackAction(
  store: OrchestratorStore,
  params: unknown,
  scan?: CredentialScanner,
): Promise<Reply> {
  try {
    const {
      kind,
      id,
      questionId,
      note = "",
    } = fields(params, ["kind", "id", "questionId", "note"]);
    const subject = {
      kind: oneOf(kind, ["goal", "task"] as const),
      id: identifier(id),
      questionId: identifier(questionId),
    };
    const error = await queueDecisionAskBack(store, subject, note, scan);
    return error ? failure(error) : { result: { queued: true } };
  } catch (error) {
    if (error instanceof ContractError) return failure("invalid-params");
    if (error instanceof DecisionAskBackError)
      return failure(
        error.code === "credential-leak" ? error.code : "scan-incomplete",
      );
    if (error instanceof OrchestratorStoreError) return failure(error.code);
    return failure("write-failed");
  }
}

export async function taskHostCheckAction(
  store: Pick<
    OrchestratorStore,
    "v2Task" | "v2HostCheckRequest" | "answerV2HostCheck"
  >,
  params: unknown,
  options: Pick<
    OperatorApiOptions,
    "refreshV2HostCheckRequest" | "wakeV2HostCheck" | "scan"
  >,
): Promise<Reply> {
  try {
    const { taskId, revision, decision, approvalDigest, acknowledgeExposure } =
      fields(params, [
        "taskId",
        "revision",
        "decision",
        "approvalDigest",
        "acknowledgeExposure",
      ]);
    const id = identifier(taskId);
    const expected = integer(revision, 0, Number.MAX_SAFE_INTEGER);
    const choice = oneOf(decision, ["approve", "reject"] as const);
    if (
      typeof acknowledgeExposure !== "boolean" ||
      (choice === "approve" && !acknowledgeExposure) ||
      typeof approvalDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(approvalDigest)
    )
      throw new ContractError();
    const request = store.v2HostCheckRequest(id);
    if (!request)
      return failure(store.v2Task(id) ? "invalid-transition" : "not-found");
    if (request.revision !== expected) return failure("stale-task-stage");
    if (request.pin.digest !== approvalDigest) return failure("stale-digest");
    if (choice === "approve" && request.previousPinUnavailable)
      return failure("approval-inputs-unavailable");
    const fresh = await options
      .refreshV2HostCheckRequest?.(id)
      .catch(() => null);
    if (!fresh) return failure("approval-inputs-unavailable");
    if (fresh.pin.digest !== approvalDigest) return failure("stale-digest");
    try {
      await checkWorkplaceText(options.scan, ...strictSources(fresh));
    } catch (error) {
      return failure(credentialHoldReason(error));
    }
    const result = store.answerV2HostCheck(id, expected, {
      origin: "operator-ui",
      decision: choice,
      digest: approvalDigest,
      acknowledgeExposure,
      binding: fresh.binding,
      pin: fresh.pin,
    });
    options.wakeV2HostCheck?.();
    return { result };
  } catch (error) {
    if (error instanceof OrchestratorStoreError) return failure(error.code);
    if (error instanceof ContractError) return failure("invalid-params");
    return failure("write-failed");
  }
}

function previewHostCheckCarryOverDiff(diff: HostCheckCarryOverDiff) {
  const { changedPaths, truncated } = validateHostCheckCarryOverDiff(diff);
  const shown: string[] = [];
  let remainingBytes = 16 * 1024 - 2;
  for (const path of changedPaths) {
    remainingBytes -= Buffer.byteLength(JSON.stringify(path)) + 1;
    if (remainingBytes < 0) break;
    shown.push(path);
  }
  return {
    changedPaths: shown,
    ...((truncated || shown.length < changedPaths.length) && {
      truncated: true as const,
    }),
  };
}

export async function hostCheckRequestDisplay(
  request: V2HostCheckRequest & { revision: number },
  scan?: CredentialScanner,
) {
  const {
    binding,
    pin,
    revision,
    exposure,
    carryOverNotice,
    previousPinUnavailable,
    rebaseComparison,
  } = request;
  const display = {
    revision,
    base: binding.base,
    candidate: binding.head,
    approvalDigest: pin.digest,
    protectedPaths: pin.protectedPaths,
    checks: pin.checks.map(
      ({
        name,
        argv,
        envNames,
        keychainServices,
        vmCount,
        timeoutMs,
        matchedPaths,
        carryOver,
      }) => {
        const since = carryOver?.since;
        return {
          name,
          argv,
          envNames,
          keychainServices,
          vmCount,
          timeoutMs,
          matchedPaths,
          ...(since && {
            carryOver: {
              since: {
                proposalId: since.proposalId,
                declarationChanged: since.declarationChanged,
                executableChanged: since.executableChanged,
                keychainChanged: since.keychainChanged,
                ...(since.environmentChanged !== undefined && {
                  environmentChanged: since.environmentChanged,
                }),
                ...(since.protectedPathsChanged !== undefined && {
                  protectedPathsChanged: since.protectedPathsChanged,
                }),
                ...previewHostCheckCarryOverDiff({
                  changedPaths: since.changedPaths,
                  ...(since.truncated && { truncated: true }),
                }),
              },
            },
          }),
        };
      },
    ),
    exposure,
    ...(carryOverNotice && { carryOverNotice }),
    ...(previousPinUnavailable && { previousPinUnavailable }),
    ...(rebaseComparison && { rebaseComparison }),
    ...(pin.carryOverDiff && {
      carryOverDiff: previewHostCheckCarryOverDiff(pin.carryOverDiff),
    }),
  };
  await checkWorkplaceText(
    scan,
    ...strictSources(display),
    ...strictSources(pin.carryOverDiff),
    ...pin.checks.flatMap(({ carryOver }) => strictSources(carryOver?.since)),
  );
  return display;
}

export function taskMergeAction(
  store: OrchestratorStore,
  params: unknown,
  channel: unknown,
): Reply {
  try {
    if (channel !== "cli" && channel !== "operator-ui")
      return failure("approval-forbidden");
    const { id, revision, method, reviewDigest } = fields(params, [
      "id",
      "revision",
      "method",
      "reviewDigest",
    ]);
    if (method === "rebase") return failure("merge-method-unsupported");
    if (
      typeof reviewDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(reviewDigest)
    )
      throw new ContractError();
    return {
      result: store.operatorV2TaskMerge(
        identifier(id),
        integer(revision, 0, Number.MAX_SAFE_INTEGER),
        oneOf(method, ["squash", "merge"] as const),
        channel,
        reviewDigest,
      ),
    };
  } catch (error) {
    if (error instanceof OrchestratorStoreError) return failure(error.code);
    return failure(
      error instanceof ContractError ? "invalid-params" : "write-failed",
    );
  }
}

export async function taskReviewAction(
  store: OrchestratorStore,
  params: unknown,
  channel: unknown,
  scan: CredentialScanner = builtInCredentialScanner,
): Promise<Reply> {
  try {
    if (channel !== "cli" && channel !== "operator-ui")
      return failure("approval-forbidden");
    const { id, action, note, revision, merge, reviewDigest } = fields(params, [
      "id",
      "action",
      "note",
      "revision",
      "merge",
      "reviewDigest",
    ]);
    const choice = oneOf(action, operatorTaskReviewActions);
    if (note !== undefined && choice !== "revise") throw new ContractError();
    if (merge !== undefined && choice !== "approve") throw new ContractError();
    if (merge === "rebase") return failure("merge-method-unsupported");
    const mergeMethod =
      merge === undefined
        ? undefined
        : oneOf(merge, ["squash", "merge"] as const);
    if (
      mergeMethod
        ? typeof reviewDigest !== "string" ||
          !/^[a-f0-9]{64}$/.test(reviewDigest)
        : reviewDigest !== undefined
    )
      throw new ContractError();
    const instruction =
      choice === "revise" ? validateRetryNote(note) : undefined;
    if (choice === "revise" && !instruction) throw new ContractError();
    if (instruction !== undefined) await scan(instruction);
    return {
      result: store.operatorV2TaskAction(
        identifier(id),
        integer(revision, 0, Number.MAX_SAFE_INTEGER),
        choice,
        channel,
        instruction,
        mergeMethod,
        typeof reviewDigest === "string" ? reviewDigest : undefined,
      ),
    };
  } catch (error) {
    if (error instanceof OperatorApprovalRejected && error.reason)
      return { error: { code: error.code, reason: error.reason } };
    if (error instanceof OrchestratorStoreError) return failure(error.code);
    if (error instanceof ContractError) return failure("invalid-params");
    if (error instanceof ClaudeRunError && error.code === "credential-leak")
      return failure("credential-leak");
    return failure("write-failed");
  }
}

export function goalAutoMergeAction(
  store: OrchestratorStore,
  params: unknown,
): Reply {
  try {
    const input = fields(params, ["id", "method", "confirm"]);
    const id = identifier(input.id);
    const goal = store.getGoal(id);
    if (!goal) return failure("not-found");
    if (store.goalWorkflow(goal.id) !== "v2") return retiredWorkflowReply();
    const requested = oneOf(input.method, autoMergeMethods);
    if (
      typeof input.confirm !== "string" ||
      !/^[a-f0-9]{64}$/.test(input.confirm)
    )
      throw new ContractError();
    const { method: autoMerge, source: autoMergeSource } =
      store.setV2GoalAutoMerge(
        goal.id,
        requested,
        input.confirm,
        "operator-ui",
      );
    return { result: { autoMerge, autoMergeSource } };
  } catch (error) {
    if (error instanceof ContractError) return failure("invalid-params");
    if (error instanceof OrchestratorStoreError) return failure(error.code);
    return failure("write-failed");
  }
}

export async function workplaceUpdateAction(
  update: OperatorApiOptions["workplaceUpdate"],
  method:
    | "workplace.updateStatus"
    | "workplace.updateStop"
    | "workplace.updateBegin"
    | "workplace.updateCancel",
  params: unknown,
  pendingWrites: boolean,
): Promise<Reply> {
  if (method === "workplace.updateStatus") {
    fields(params, []);
    return update
      ? { result: await update.status() }
      : failure("workplace-unavailable");
  }
  if (!update) return failure("workplace-unavailable");
  if (method === "workplace.updateBegin") {
    const { instance, operation, owner } = fields(params, [
      "instance",
      "operation",
      "owner",
    ]);
    if (typeof instance !== "string") throw new ContractError();
    const blocked = update.begin(
      instance,
      operation,
      integer(owner, 1, 2 ** 31 - 1),
    );
    return blocked ? failure(blocked) : { result: { closed: true } };
  }
  if (method === "workplace.updateCancel") {
    const { instance, id, reason } = fields(params, [
      "instance",
      "id",
      "reason",
    ]);
    if (typeof instance !== "string" || typeof id !== "string")
      throw new ContractError();
    const blocked = update.cancel(
      instance,
      id,
      oneOf(reason, ["cancelled", "failed"] as const),
    );
    return blocked
      ? failure(blocked)
      : {
          result: { admission: update.admission(), warning: update.warning() },
        };
  }
  const { confirm, revision, instance, operation, drain } = fields(params, [
    "confirm",
    "revision",
    "instance",
    "operation",
    "drain",
  ]);
  if (confirm !== "Workplace を終える") return failure("confirmation-mismatch");
  if (
    typeof revision !== "string" ||
    !/^[a-f0-9]{64}$/.test(revision) ||
    typeof instance !== "string" ||
    (drain !== undefined && drain !== true)
  )
    throw new ContractError();
  if (pendingWrites) return failure("workplace-busy");
  const blocked = update.stop(revision, instance, operation, drain);
  return blocked ? failure(blocked) : { result: { stopping: true } };
}

export function workplaceStopAction(
  store: OrchestratorStore,
  workplace: OperatorApiOptions["workplace"],
  method: "workplace.stopPreview" | "workplace.stop",
  params: unknown,
): Reply {
  try {
    const input = fields(
      params,
      method === "workplace.stop" ? ["confirm", "revision"] : [],
    );
    if (!workplace) return failure("workplace-unavailable");
    if (workplace.signal.aborted) return failure("workplace-stopping");
    if (method === "workplace.stopPreview") {
      const result = store.workplaceStopPreview();
      workplace.requestHandoff?.();
      return { result };
    }
    if (
      typeof input.confirm !== "string" ||
      typeof input.revision !== "string" ||
      !/^[a-f0-9]{64}$/.test(input.revision)
    )
      throw new ContractError();
    if (input.confirm !== "Workplace を終える")
      return failure("confirmation-mismatch");
    try {
      store.recordWorkplaceStop(input.revision);
    } catch (error) {
      if (
        error instanceof OrchestratorStoreError &&
        error.code === "stale-confirmation"
      )
        return failure(error.code);
      return failure("write-failed");
    }
    workplace.stop();
    return { result: { stopping: true } };
  } catch (error) {
    return failure(
      error instanceof ContractError
        ? "invalid-params"
        : error instanceof OrchestratorStoreError
          ? error.code
          : "write-failed",
    );
  }
}

export function readWorkplaceNow(source: InboxSource, params: unknown) {
  const { since } = fields(params, ["since"]);
  if (since === undefined) return operatorNow(source);
  const value = string(since, 20, 24);
  const at = Date.parse(value);
  if (!Number.isFinite(at)) throw new ContractError();
  const canonical = new Date(at).toISOString();
  if (value !== canonical && value !== canonical.replace(".000Z", "Z"))
    throw new ContractError();
  return operatorNow(source, at);
}

export async function workplaceEnvironmentAction(
  environment: WorkplaceEnvironment | undefined,
  method:
    "environment.status" | "environment.buildPreview" | "environment.build",
  params: unknown,
): Promise<Reply> {
  try {
    const { confirmation } = fields(
      params,
      method === "environment.build" ? ["confirmation"] : [],
    );
    if (
      method === "environment.build" &&
      (typeof confirmation !== "string" || !/^[a-f0-9]{64}$/.test(confirmation))
    )
      throw new ContractError();
    if (!environment) return failure("environment-unavailable");
    if (method === "environment.status")
      return { result: await environment.status() };
    if (method === "environment.buildPreview")
      return { result: await environment.preview() };
    return { result: await environment.start(confirmation as string) };
  } catch (error) {
    return failure(
      error instanceof ContractError
        ? "invalid-params"
        : error instanceof WorkplaceEnvironmentError
          ? error.code
          : "write-failed",
    );
  }
}

function requestId(value: unknown): RequestId {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : identifier(value);
}

function write(socket: Socket, client: Client, message: object) {
  if (socket.destroyed) return Promise.resolve();
  const line = JSON.stringify(message) + "\n";
  const bytes = Buffer.byteLength(line);
  if (client.pendingBytes + bytes > maxPendingBytes) {
    socket.destroy();
    return Promise.resolve();
  }
  client.pendingBytes += bytes;
  return new Promise<void>((resolve, reject) => {
    socket.write(line, (error) => {
      client.pendingBytes -= bytes;
      if (error) reject(error);
      else resolve();
    });
  });
}

/** Remove a socket left by a launcher that exited without cleanup. A socket
 * that still accepts connections belongs to a running launcher. */
async function removeStaleSocket(path: string) {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (!existing) return;
  if (!existing.isSocket() || existing.uid !== process.getuid?.())
    throw new Error("Operator socket path already exists");
  const live = await new Promise<boolean>((resolve) => {
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
  if (live) throw new Error("Operator API already running");
  unlinkSync(path);
}

function ruleText({
  ruleId,
  ruleName,
}: {
  ruleId?: string | undefined;
  ruleName?: string | undefined;
}) {
  return [ruleId, ruleName].filter((value) => value !== undefined);
}

async function checkProjectInstructionFit(
  store: OrchestratorStore,
  text: string,
  target?: Pick<OperatorApiOptions, "stateDirectory" | "target">,
) {
  if (!target) return false;
  let base: string;
  try {
    base =
      store.activeConciergeSnapshotCommit() ??
      (await localMainCommit(target.target));
  } catch {
    return false;
  }
  let readable = true;
  for (const role of Object.keys(
    ROLE_INSTRUCTION_PATHS,
  ) as InstructionLayerRole[]) {
    let layers: Awaited<ReturnType<typeof readTargetInstructionLayers>>;
    try {
      // Reading also assembles without layer 2. Repository layers that are
      // already invalid or too large must not block clearing or shrinking it.
      layers = await readTargetInstructionLayers(
        target.stateDirectory,
        target.target,
        base,
        role,
        "planning",
      );
      instructionLayerFiles(layers.reassemble(null), "codex", "target");
    } catch {
      readable = false;
      continue;
    }
    // Reject only text that breaks layers that fit without it.
    instructionLayerFiles(
      layers.reassemble({ text, version: 1 }),
      "codex",
      "project-settings",
    );
  }
  return readable;
}

function decisionAnswerSources({ answer }: DecisionStreak) {
  return strictSources(answer);
}

async function screenDecisionRows<T>(
  rows: T[],
  sources: (row: T) => string[],
  scan?: CredentialScanner,
) {
  try {
    await checkWorkplaceText(scan, ...rows.flatMap(sources));
    return rows;
  } catch (error) {
    if (credentialHoldReason(error) !== "credential-leak") throw error;
  }
  const visible: T[] = [];
  for (const row of rows) {
    try {
      await checkWorkplaceText(scan, ...sources(row));
      visible.push(row);
    } catch (error) {
      if (credentialHoldReason(error) !== "credential-leak") throw error;
    }
  }
  return visible;
}

export async function dispatchPolicy(
  store: OrchestratorStore,
  method: string,
  params: unknown,
  scan?: CredentialScanner,
  target?: Pick<
    OperatorApiOptions,
    "stateDirectory" | "target" | "localConfigFile"
  >,
): Promise<Reply | undefined> {
  const origin = "operator-ui";
  if (legacyOperatorMethods.has(method)) return retiredWorkflowReply();
  try {
    switch (method) {
      case "memory.search":
        return { result: await store.searchMemory(params, true, scan) };
      case "memory.get": {
        const { key } = fields(params, ["key"]);
        const entry = store.getMemory(memoryKey(key));
        if (entry) await screenMemorySources(memoryEntrySources(entry), scan);
        return { result: entry };
      }
      case "memory.put":
        return {
          result: await store.putMemory(params, { channel: origin }, scan),
        };
      case "memory.delete":
        return { result: store.deleteMemory(params, { channel: origin }) };
      case "memory.markSeen":
        return { result: store.markMemorySeen(params, origin) };
      case "settings.getOutputLanguage":
        fields(params, []);
        return { result: store.outputLanguageSettings() };
      case "activity.workflow": {
        fields(params, []);
        const events = store.workflowRead((db) =>
          db
            .query<{ kind: string; at: string; ref: string | null }>(
              `SELECT e.kind, e.at, coalesce(t.ref, g.ref) AS ref FROM events e
               LEFT JOIN tasks t ON e.subject_kind = 'task' AND e.subject_id = t.id
               LEFT JOIN goals g ON e.subject_kind = 'goal' AND e.subject_id = g.id
               WHERE e.kind IN ('task.stage-changed', 'task.question-asked',
                 'task.question-planner-started', 'task.question-escalated',
                 'task.question-answered', 'goal.planner-authorized', 'goal.v2-completed')
               ORDER BY e.rowid DESC LIMIT 20`,
            )
            .all(),
        );
        return { result: events };
      }
      case "settings.setOutputLanguage": {
        const { language } = fields(params, ["language"]);
        store.setOutputLanguage(
          language === null ? null : oneOf(language, OUTPUT_LANGUAGES),
          origin,
        );
        break;
      }
      case "settings.getProjectInstructions": {
        fields(params, []);
        const current = store.getProjectInstructions();
        if (!current) return { result: null };
        const { text, ...metadata } = current;
        try {
          await checkWorkplaceText(scan, text);
        } catch {
          return { result: { ...metadata, withheld: true } };
        }
        return { result: current };
      }
      case "settings.setProjectInstructions": {
        const { text, expectedVersion } = fields(params, [
          "text",
          "expectedVersion",
        ]);
        const version = integer(expectedVersion, 0, Number.MAX_SAFE_INTEGER);
        validateProjectInstructionText(text);
        await checkWorkplaceText(scan, text);
        if (store.hostCheckJob()) return failure("host-check-blocked");
        const checked = await checkProjectInstructionFit(store, text, target);
        const saved = store.setProjectInstructions(text, origin, version);
        return {
          result: checked
            ? saved
            : {
                ...saved,
                warning:
                  "Project instructions were saved, but the target base could not be read or its repository layers are already invalid, so the combined size was not checked.",
              },
        };
      }
      case "policy.get": {
        fields(params, []);
        const settings = store.policySettings();
        await checkWorkplaceText(
          scan,
          ...settings.rules.flatMap(({ id, name }) => [id, name]),
        );
        return { result: settings };
      }
      case "decision.history": {
        const { limit } = fields(params, ["limit"]);
        const history = store.decisionHistory(
          limit === undefined ? undefined : integer(limit, 1, 200),
        );
        await checkWorkplaceText(
          scan,
          ...history.flatMap(({ setting }) => ruleText(setting)),
        );
        return { result: history };
      }
      case "decision.plannerAnswers": {
        const { before } = fields(params, ["before"]);
        const page = store.plannerAnswerHistory(
          before === undefined
            ? undefined
            : integer(before, 1, Number.MAX_SAFE_INTEGER),
        );
        const entries = await screenDecisionRows(
          page.entries,
          strictSources,
          scan,
        );
        return { result: { ...page, entries } };
      }
      case "settings.setPlannerQuestionRouting": {
        const { basis, askHuman } = fields(params, ["basis", "askHuman"]);
        if (typeof askHuman !== "boolean") throw new ContractError();
        store.setPlannerQuestionRouting(
          oneOf(basis, plannerQuestionBases),
          askHuman,
        );
        break;
      }
      case "decision.overturnPlannerAnswer": {
        const { taskRef, answerEventId, text, expectedRevision } = fields(
          params,
          ["taskRef", "answerEventId", "text", "expectedRevision"],
        );
        const task = identifier(taskRef);
        const answer = identifier(answerEventId);
        if (!validQuestionAnswerText(text)) throw new ContractError();
        try {
          await checkWorkplaceText(scan, text);
        } catch (error) {
          return failure(credentialHoldReason(error));
        }
        const revision =
          expectedRevision === undefined
            ? undefined
            : integer(expectedRevision, 0, Number.MAX_SAFE_INTEGER);
        const saved = store.overturnPlannerAnswer(task, answer, text, revision);
        return saved.ok
          ? { result: { delivery: saved.delivery } }
          : failure(
              saved.error === "credential-leak" ? saved.error : "write-failed",
            );
      }
      case "decision.humanHistory": {
        fields(params, []);
        const {
          previous,
          candidates,
          plannerQuestionCandidates,
          acceptedUnknownVerdictCount,
          acceptedUnknownVerdictTaskCount,
          acceptedUnknownVerdictUnlinkedEventCount,
          acceptedUnknownVerdictTaskRefs,
          acceptedUnknownVerdictThrough,
        } = store.humanDecisionSnapshot();
        const [visiblePrevious, visibleCandidates, visiblePlannerQuestions] =
          await Promise.all([
            screenDecisionRows(previous, decisionAnswerSources, scan),
            screenDecisionRows(candidates, decisionAnswerSources, scan),
            plannerQuestionCandidates &&
              screenDecisionRows(
                plannerQuestionCandidates,
                strictSources,
                scan,
              ),
          ]);
        return {
          result: {
            previous: visiblePrevious,
            candidates: visibleCandidates,
            ...(visiblePlannerQuestions && {
              plannerQuestionCandidates: visiblePlannerQuestions,
            }),
            ...(acceptedUnknownVerdictCount !== undefined && {
              acceptedUnknownVerdictCount,
              acceptedUnknownVerdictTaskCount,
              acceptedUnknownVerdictUnlinkedEventCount,
              acceptedUnknownVerdictTaskRefs,
              acceptedUnknownVerdictThrough,
            }),
          },
        };
      }
      case "decision.reviewCandidate": {
        const { id, decision } = fields(params, ["id", "decision"]);
        if (
          !store.reviewHumanDecisionCandidate(
            identifier(id),
            oneOf(decision, ["adopt", "reject"]),
          )
        )
          return failure("invalid-transition");
        return { result: {} };
      }
      case "decision.adoptedRules":
        fields(params, []);
        return {
          result: await screenDecisionRows(
            store.adoptedDecisionRules(),
            decisionAnswerSources,
            scan,
          ),
        };
      case "decision.removeRule": {
        const { id } = fields(params, ["id"]);
        return store.reviewHumanDecisionCandidate(identifier(id), "remove")
          ? { result: {} }
          : failure("invalid-transition");
      }
      case "inbox.acknowledgeAdvisoryNotice": {
        const { id } = fields(params, ["id"]);
        const itemId = identifier(id);
        const prefix = "task-v2-advisory-notice:";
        if (!itemId.startsWith(prefix)) throw new ContractError();
        return store.acknowledgeAdvisoryNotice(
          identifier(itemId.slice(prefix.length)),
        )
          ? { result: {} }
          : failure("invalid-transition");
      }
      case "inbox.returnSample": {
        const { id } = fields(params, ["id"]);
        const itemId = identifier(id);
        const prefix = "task-v2-auto-merge-sample:";
        if (!itemId.startsWith(prefix)) throw new ContractError();
        return store.returnAutoMergeSample(
          identifier(itemId.slice(prefix.length)),
        )
          ? { result: {} }
          : failure("invalid-transition");
      }
      case "decision.declineScope": {
        const { target, destination } = fields(params, [
          "target",
          "destination",
        ]);
        if (!validDecisionDestination(destination)) throw new ContractError();
        const reference = fields(target, [
          "kind",
          "id",
          "invocationId",
          "holdEventId",
          "noteVersion",
          "questionId",
          "revision",
        ]);
        const targetKind = oneOf(reference.kind, ["goal", "task"]);
        try {
          await checkWorkplaceText(scan, destination);
        } catch (error) {
          return failure(credentialHoldReason(error));
        }
        if (targetKind === "goal") {
          const { id, invocationId, holdEventId, noteVersion } = fields(
            reference,
            ["kind", "id", "invocationId", "holdEventId", "noteVersion"],
          );
          store.recordScopeDecline(
            {
              kind: targetKind,
              id: identifier(id),
              invocationId: identifier(invocationId),
              holdEventId: identifier(holdEventId),
              noteVersion: integer(noteVersion, 1, Number.MAX_SAFE_INTEGER),
            },
            destination,
          );
        } else {
          const { id, questionId, revision } = fields(reference, [
            "kind",
            "id",
            "questionId",
            "revision",
          ]);
          store.recordScopeDecline(
            {
              kind: targetKind,
              id: identifier(id),
              questionId: identifier(questionId),
              revision: integer(revision, 0, Number.MAX_SAFE_INTEGER),
            },
            destination,
          );
        }
        return { result: {} };
      }
      case "policy.setDefault": {
        const { gate, policy, bindsScopeGrowth } = fields(params, [
          "gate",
          "policy",
          "bindsScopeGrowth",
        ]);
        store.setProjectDefaults(
          { [oneOf(gate, GATES)]: oneOf(policy, ["human", "agent"]) },
          { kind: "operator" },
          origin,
          scopeGrowthBinding(bindsScopeGrowth),
        );
        break;
      }
      case "policy.getScopeGrowth": {
        const { goalId } = fields(params, ["goalId"]);
        return {
          result: store.scopeGrowthSettings(
            goalId === undefined ? undefined : identifier(goalId),
          ),
        };
      }
      case "policy.setScopeGrowth": {
        const { goalId, scopeGrowth } = fields(params, [
          "goalId",
          "scopeGrowth",
        ]);
        store.setScopeGrowth(
          oneOf(scopeGrowth, SCOPE_GROWTH_MODES),
          origin,
          goalId === undefined ? undefined : identifier(goalId),
        );
        break;
      }
      case "policy.setRules": {
        const { rules, expectedRevision } = fields(params, [
          "rules",
          "expectedRevision",
        ]);
        if (
          expectedRevision !== undefined &&
          (typeof expectedRevision !== "string" ||
            !/^[a-f0-9]{64}$/.test(expectedRevision))
        )
          throw new ContractError();
        const validated = validateDelegationRules(rules);
        await scan?.(JSON.stringify(validated));
        store.setRules(validated, origin, expectedRevision);
        break;
      }
      case "goal.editNote": {
        const { id, version, edit, answeredAsk, selectedLabel } = fields(
          params,
          ["id", "version", "edit", "answeredAsk", "selectedLabel"],
        );
        const goalId = identifier(id);
        store.assertCurrentGoal(goalId);
        const expected = integer(version, 1, Number.MAX_SAFE_INTEGER);
        const label = optionalDecisionLabel(selectedLabel);
        if (label !== undefined && answeredAsk === undefined)
          throw new ContractError();
        const body = fields(edit, ["purpose", "acceptance", "text", "change"]);
        const validated = Object.hasOwn(body, "purpose")
          ? {
              purpose: string(
                fields(body, ["purpose", "acceptance"]).purpose,
                1,
                20_202,
              ),
              acceptance: unique(body.acceptance, 1, 32, (text) =>
                string(text, 1, 20_000),
              ),
            }
          : {
              text: string(fields(body, ["text", "change"]).text, 1, 8192),
              change: oneOf(body.change, [
                "implementation",
                "specification",
                "scope",
              ]),
            };
        let askReference;
        if (answeredAsk !== undefined) {
          if (!("text" in validated)) throw new ContractError();
          const ask = fields(answeredAsk, [
            "invocationId",
            "holdEventId",
            "noteVersion",
          ]);
          askReference = {
            invocationId: identifier(ask.invocationId),
            holdEventId: identifier(ask.holdEventId),
            noteVersion: integer(ask.noteVersion, 1, Number.MAX_SAFE_INTEGER),
          };
        }
        let refusal: "credential-leak" | "scan-incomplete" | undefined;
        try {
          await screenGoalNoteWrite(scan, validated);
        } catch (error) {
          refusal = credentialHoldReason(error);
        }
        const reason = store.editHumanGoalNote(
          goalId,
          expected,
          validated,
          origin,
          refusal,
          askReference,
          label,
        );
        if (reason)
          return {
            error: {
              code: reason === "credential-leak" ? reason : "invalid-params",
              message: reason,
            },
          };
        break;
      }
      case "goal.clearBoundaryHold": {
        const { id } = fields(params, ["id"]);
        if (!target) throw new ContractError();
        await store.clearGoalBoundaryHold(
          identifier(id),
          origin,
          target.stateDirectory,
        );
        break;
      }
      case "goal.setPolicy": {
        const { goalId, gate, value, expected, bindsScopeGrowth } = fields(
          params,
          ["goalId", "gate", "value", "expected", "bindsScopeGrowth"],
        );
        store.assertCurrentGoal(identifier(goalId));
        store.setGoalPolicy(
          identifier(goalId),
          oneOf(gate, RULE_GATES),
          oneOf(value, GOAL_POLICIES),
          origin,
          expected === undefined ? undefined : oneOf(expected, GOAL_POLICIES),
          scopeGrowthBinding(bindsScopeGrowth),
        );
        break;
      }
      default:
        return undefined;
    }
    return { result: { ok: true } };
  } catch (error) {
    if (
      (method.startsWith("settings.") || method.startsWith("memory.")) &&
      error instanceof ClaudeRunError &&
      error.code === "credential-leak"
    )
      return failure("credential-leak");
    if (error instanceof InstructionLayerError) {
      if (error.code === "instruction-layer-too-large")
        return {
          error: {
            code: error.code,
            message:
              "Project instructions must fit within 32 KiB and, with the repository layers, within the 48 KiB prompt and 128 KiB Codex argument limits.",
          },
        };
      return failure(error.code);
    }
    if (error instanceof ContractError) return failure("invalid-params");
    if (error instanceof OrchestratorStoreError) return failure(error.code);
    return failure(
      method === "policy.get" ||
        method === "decision.history" ||
        method === "decision.humanHistory" ||
        method === "decision.plannerAnswers" ||
        method === "decision.adoptedRules" ||
        method === "activity.workflow" ||
        method === "settings.getProjectInstructions" ||
        method === "settings.getOutputLanguage" ||
        method === "memory.get" ||
        method === "memory.search"
        ? "read-failed"
        : "write-failed",
    );
  }
}

const proposalFileReads = {
  "proposal.files": proposalFiles,
  "proposal.fileDiff": proposalFileDiff,
  "proposal.fileContent": proposalFileContent,
} as const;

export async function dispatchOperatorProposalFiles(
  store: OrchestratorStore,
  stateDirectory: string,
  method: keyof typeof proposalFileReads,
  params: unknown,
  scan?: CredentialScanner,
): Promise<Reply> {
  try {
    const { id, path } = fields(
      params,
      method === "proposal.files" ? ["id"] : ["id", "path"],
    );
    const proposalId = identifier(id);
    const result =
      method === "proposal.files"
        ? await proposalFiles(store, stateDirectory, proposalId, scan)
        : await proposalFileReads[method](
            store,
            stateDirectory,
            proposalId,
            path,
            scan,
          );
    return result ? { result } : failure("not-found");
  } catch (error) {
    return failure(
      error instanceof ContractError ? "invalid-params" : "read-failed",
    );
  }
}

export function observeOperatorInbox(
  source: InboxSource,
  observe: NonNullable<OperatorApiOptions["observeInbox"]>,
  items: ReturnType<typeof operatorInbox>,
  reminders: Set<string>,
) {
  const readCurrentInbox = () => projectOperatorInbox(source, { limit: -1 });
  if (reminders.size && items.length === inboxLimit) {
    const visible = new Set(items.map(({ id }) => id));
    const additional = readCurrentInbox().filter(
      ({ id, reminder }) =>
        reminder && reminders.has(reminder.id) && !visible.has(id),
    );
    items = [...items, ...additional];
  }
  observe(
    items,
    reminders.size
      ? {
          ids: reminders,
          readCurrentInbox,
          markDelivered(ids) {
            source.store.recordHumanWaitDelivery(ids);
            for (const id of ids) reminders.delete(id);
          },
        }
      : undefined,
  );
}

export async function listenOperatorApi(options: OperatorApiOptions) {
  const { stateDirectory, store, scan, terminal } = options;
  const maxLine = integer(options.maxLineBytes ?? 64 * 1024, 1, 1024 * 1024);
  const pollMs = integer(options.pollMs ?? 1000, 1, 60_000);
  const directory = join(stateDirectory, "operator");
  const path = join(directory, "api.sock");
  if (
    !isAbsolute(path) ||
    path.includes("\0") ||
    Buffer.byteLength(path) >= (process.platform === "darwin" ? 104 : 108)
  )
    throw new Error("Invalid operator socket path");
  privatePath(stateDirectory, stateDirectory);
  privatePath(directory, stateDirectory, true);
  await removeStaleSocket(path);

  const clients = new Map<Socket, Client>();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const activityRevision = () =>
    `${operatorActivityRevision(options)}:${JSON.stringify(options.conciergeLifecycle?.() ?? null)}`;
  const project = (includeResolved = false) =>
    projectOperatorInbox(options, { includeResolved });

  // CLI merge authorization is written by a separate process.
  let mergeWatchCursor = options.taskPublisher
    ? store.workflowRead(
        (db) =>
          db
            .query<{ row: number }>(
              "SELECT coalesce(max(rowid), 0) AS row FROM events",
            )
            .get()!.row,
      )
    : 0;
  function wakeForCliMerge() {
    if (!options.taskPublisher || writesStopped) return;
    const receipt = store.workflowRead((db) =>
      db
        .query<{ row: number; authorized: number }>(
          `SELECT (SELECT coalesce(max(rowid), 0) FROM events) AS row,
                EXISTS(SELECT 1 FROM events WHERE rowid > ?
                  AND kind = 'task.merge-authorized'
                  AND json_extract(data, '$.carriedFrom') IS NULL
                  AND json_extract(data, '$.origin') = 'cli') AS authorized`,
        )
        .get(mergeWatchCursor)!,
    );
    mergeWatchCursor = receipt.row;
    if (receipt.authorized) options.taskPublisher.wake();
  }

  function terminalRequest(
    method: string,
    params: unknown,
    client: Client,
  ): Reply | undefined {
    if (method === "concierge.draft")
      return draftToConcierge(store, terminal, client.send, params);
    if (
      method !== "concierge.attach" &&
      method !== "concierge.input" &&
      method !== "concierge.resize"
    )
      return undefined;
    if (!terminal) return failure("terminal-unavailable");
    const status = terminal.status;
    try {
      if (
        method === "concierge.attach" &&
        (status === "ready" ||
          (terminal.managed && status !== "terminal-exited"))
      ) {
        fields(params, []);
        const draftQueue = terminal.draftQueue;
        return {
          result: {
            replay: terminal.attach(client.send),
            ...(status !== "ready" && { status }),
            ...((draftQueue.phase ||
              draftQueue.vmWait ||
              draftQueue.drafts.length) && {
              draftQueue,
            }),
          },
        };
      }
      if (status !== "ready" && status !== "terminal-idle")
        return failure(status);
      if (!terminal.ownsInput(client.send))
        return failure("terminal-read-only");
      if (method === "concierge.input") {
        const { data } = fields(params, ["data"]);
        if (
          typeof data !== "string" ||
          data.length > 4 * Math.ceil(maxTerminalInputBytes / 3)
        )
          throw new ContractError();
        const input = Buffer.from(data, "base64");
        if (
          input.length > maxTerminalInputBytes ||
          input.toString("base64") !== data
        )
          throw new ContractError();
        terminal.write(input);
      } else {
        const { cols, rows } = fields(params, ["cols", "rows"]);
        if (
          typeof cols !== "number" ||
          typeof rows !== "number" ||
          !isTerminalSize(cols, rows)
        )
          throw new ContractError();
        terminal.resize(cols, rows);
      }
      return { result: {} };
    } catch (error) {
      return failure(
        error instanceof ContractError ? "invalid-params" : "write-failed",
      );
    }
  }

  // Registered Goal and Task details repeat the original proposal text.
  // Check the individual fields as well, including anchored project patterns.
  async function checkRegisteredProposalText(
    {
      description,
      acceptance,
    }: { description: string; acceptance: readonly string[] },
    paths: readonly string[],
    ...extra: string[]
  ) {
    await checkWorkplaceText(
      scan,
      description,
      ...acceptance,
      JSON.stringify(acceptance),
      ...paths,
      JSON.stringify(paths),
      ...extra,
    );
  }

  async function dispatch(method: string, params: unknown): Promise<Reply> {
    if (legacyOperatorMethods.has(method)) return retiredWorkflowReply();
    try {
      switch (method) {
        case "hostCheck.clearInterrupted": {
          const { id, confirm } = fields(params, ["id", "confirm"]);
          const proposalId = identifier(id);
          if (confirm !== `clear-interrupted-host-check ${proposalId}`)
            return failure("confirmation-mismatch");
          const job = store.hostCheckJob();
          if (store.v2Runtime && job && !("workflow" in job))
            return failure(workflowV1Removed);
          store.recoverHostCheck(options.tryHostCheckRecoverySlot);
          return {
            result: store.clearInterruptedHostCheck(proposalId, "operator-ui"),
          };
        }
        case "goal.releaseDependency":
        case "goal.discard":
          return operatorAction(store, method, params, options.taskPublisher);
        case "decision.overturnPlannerAnswer": {
          const reply = (await dispatchPolicy(store, method, params, scan))!;
          if ("result" in reply) options.taskPublisher?.wake();
          return reply;
        }
        case "task.answerQuestion":
          return taskQuestionAction(store, params, "operator-ui", scan);
        case "decision.askBack": {
          const reply = await decisionAskBackAction(store, params, scan);
          if ("result" in reply) options.wakeDecisionAskBack?.();
          return reply;
        }
        case "task.answerHostCheck":
          return taskHostCheckAction(store, params, options);
        case "task.merge": {
          const reply = taskMergeAction(store, params, "operator-ui");
          if ("result" in reply) options.taskPublisher?.wake();
          return reply;
        }
        case "task.review": {
          const reply = await taskReviewAction(
            store,
            params,
            "operator-ui",
            scan,
          );
          if ("result" in reply) options.taskPublisher?.wake();
          return reply;
        }
        case "goal.setAutoMerge": {
          const reply = goalAutoMergeAction(store, params);
          if ("result" in reply) options.taskPublisher?.wake();
          return reply;
        }
        // Internal requests from the terminal update command. The bridge and
        // guest APIs do not route these methods.
        case "workplace.updateStatus":
        case "workplace.updateStop":
        case "workplace.updateBegin":
        case "workplace.updateCancel":
          return await workplaceUpdateAction(
            options.workplaceUpdate,
            method,
            params,
            pendingWrites.size > 0,
          );
        case "workplace.stopPreview":
        case "workplace.stop":
          return workplaceStopAction(store, options.workplace, method, params);
        case "concierge.restart": {
          fields(params, []);
          if (!options.restartConcierge) return failure("terminal-unavailable");
          const error = options.restartConcierge();
          return error ? failure(error) : { result: {} };
        }
        case "concierge.newSession": {
          fields(params, []);
          if (!options.newConciergeSession)
            return failure("concierge-new-session-unsupported");
          const error = options.newConciergeSession();
          return error ? failure(error) : { result: {} };
        }
        case "environment.status":
        case "environment.buildPreview":
        case "environment.build":
          return workplaceEnvironmentAction(
            options.environment,
            method,
            params,
          );
        case "workplace.now":
          return { result: readWorkplaceNow(options, params) };
        case "activity.get": {
          fields(params, []);
          const handoffDue = options.memoryLifetimeHandoffDue?.();
          const concierge = options.conciergeLifecycle?.();
          return {
            result: {
              ...operatorActivity(options),
              ...(handoffDue && { handoffDue }),
              ...(concierge && { concierge }),
            },
          };
        }
        case "activity.subscribe":
          fields(params, []);
          return { result: { subscribed: true } };
        case "inbox.humanWaitCount":
          fields(params, []);
          return { result: { count: countHumanWaits(options) } };
        case "inbox.list":
        case "problem.list": {
          const { includeResolved } = fields(params, ["includeResolved"]);
          if (
            includeResolved !== undefined &&
            typeof includeResolved !== "boolean"
          )
            throw new ContractError();
          return {
            result:
              method === "inbox.list"
                ? project(includeResolved)
                : await readOperatorProblems(
                    store,
                    stateDirectory,
                    includeResolved,
                    scan,
                  ),
          };
        }
        case "decision.markReviewCorrectionsSeen": {
          const { through } = fields(params, ["through"]);
          return store.markReviewCorrectionsSeen(identifier(through))
            ? { result: {} }
            : failure("invalid-transition");
        }
        case "inbox.markSeen": {
          const { ids } = fields(params, ["ids"]);
          if (!Array.isArray(ids) || ids.length > inboxLimit)
            throw new ContractError();
          const requested = new Set(ids.map(identifier));
          const known = project()
            .filter(
              ({ id, kind, weight }) =>
                requested.has(id) &&
                !(kind === "task-v2-advisory-notice" && weight === "action"),
            )
            .map(({ id }) => id);
          store.markInboxSeen(known);
          return { result: { marked: known.length } };
        }
        case "status": {
          fields(params, []);
          const status = operatorStatus(store);
          let { pending } = status;
          try {
            await checkWorkplaceText(scan, ...pending.flatMap(ruleText));
          } catch {
            // Keep repository connection metadata available to Workplace.
            pending = pending.map(
              ({ ruleId: _ruleId, ruleName: _ruleName, ...entry }) => entry,
            );
          }
          return {
            result: {
              ...status,
              pending,
              ...(options.repository && {
                project: options.repository.project,
                repositoryPath: escapeTerminalControls(
                  options.repository.repositoryPath,
                ),
              }),
            },
          };
        }
        case "goal.list": {
          const { status } = fields(params, ["status"]);
          return {
            result: await readOperatorGoalList(
              store,
              stateDirectory,
              status === undefined ? undefined : oneOf(status, goalStatuses),
            ),
          };
        }
        case "goal.recent":
          fields(params, []);
          return { result: readOperatorRecentGoalEvents(store) };
        case "goal.get": {
          const { id } = fields(params, ["id"]);
          const result = await readOperatorGoal(
            store,
            stateDirectory,
            identifier(id),
            options,
          );
          if (!result) return failure("not-found");
          await checkRegisteredProposalText(result, result.scope.paths);
          return { result };
        }
        case "task.get": {
          const { id } = fields(params, ["id"]);
          const result = await readOperatorTask(
            store,
            stateDirectory,
            identifier(id),
            scan,
          );
          if (!result) return failure("not-found");
          await checkRegisteredProposalText(
            result,
            result.paths,
            ...ruleText(result.effectiveIntegrationPolicy),
          );
          const hostCheckRequest =
            result.workflow?.holdReason === "host-check-required"
              ? store.v2HostCheckRequest(result.id)
              : undefined;
          if (
            hostCheckRequest &&
            hostCheckRequest.revision === result.workflow?.revision
          ) {
            try {
              const display = await hostCheckRequestDisplay(
                hostCheckRequest,
                scan,
              );
              return { result: { ...result, hostCheckRequest: display } };
            } catch {
              // Keep the Task readable without exposing an unscreened request.
            }
          }
          return { result };
        }
        case "task.list": {
          const { goalId } = fields(params, ["goalId"]);
          const result = operatorTaskList(store, identifier(goalId));
          return result ? { result } : failure("not-found");
        }
        case "proposal.get": {
          const { id } = fields(params, ["id"]);
          const proposal = await operatorProposal(
            store,
            stateDirectory,
            identifier(id),
            scan,
            maxPendingBytes - 1024,
          );
          return proposal ? { result: proposal } : failure("not-found");
        }
        case "proposal.files":
        case "proposal.fileDiff":
        case "proposal.fileContent":
          return dispatchOperatorProposalFiles(
            store,
            stateDirectory,
            method,
            params,
            scan,
          );
        case "proposal.answer": {
          const result = await answerFromPanel(
            store,
            stateDirectory,
            parsePanelAnswer(params),
            scan,
          );
          return "error" in result ? { error: result.error } : { result };
        }
        case "proposal.answerMany":
          return {
            result: await answerManyFromPanel(
              store,
              stateDirectory,
              params,
              scan,
            ),
          };
        case "inbox.subscribe":
          fields(params, []);
          return { result: { subscribed: true } };
        default:
          return (
            (await dispatchPolicy(store, method, params, scan, options)) ??
            failure("unknown-method")
          );
      }
    } catch (error) {
      if (error instanceof ContractError) return failure("invalid-params");
      if (
        method === "workplace.updateStop" ||
        method === "workplace.updateBegin" ||
        method === "workplace.updateCancel"
      )
        return failure(
          error instanceof OrchestratorStoreError ? error.code : "write-failed",
        );
      return failure(
        method === "inbox.markSeen" ||
          method === "inbox.acknowledgeAdvisoryNotice" ||
          method === "decision.markReviewCorrectionsSeen" ||
          method === "proposal.answerMany"
          ? "write-failed"
          : "read-failed",
      );
    }
  }

  let writesStopped = false;
  const pendingWrites = new Set<Promise<Reply>>();
  function dispatchRequest(method: string, params: unknown) {
    if (!isShutdownBlockedMethod(method)) return dispatch(method, params);
    const result = dispatch(method, params).finally(() =>
      pendingWrites.delete(result),
    );
    pendingWrites.add(result);
    return result;
  }

  async function stopWrites() {
    writesStopped = true;
    await Promise.all(pendingWrites);
  }

  async function serve(socket: Socket, client: Client) {
    const line = Buffer.allocUnsafe(maxLine);
    let length = 0;
    let invalid = 0;
    for await (const chunk of socket as AsyncIterable<Buffer>) {
      let offset = 0;
      while (offset < chunk.length && !socket.destroyed) {
        const newline = chunk.indexOf(0x0a, offset);
        const end = newline < 0 ? chunk.length : newline;
        if (length + end - offset > maxLine) return;
        length += chunk.copy(line, length, offset, end);
        if (newline < 0) break;
        offset = newline + 1;
        let id: RequestId | null = null;
        let reply: Reply;
        let subscribedSnapshot: Client["subscribedSnapshot"];
        let subscribedActivityRevision: Client["activityRevision"];
        try {
          const message = fields(
            JSON.parse(decoder.decode(line.subarray(0, length))),
            ["id", "method", "params"],
          );
          id = requestId(message.id);
          if (
            typeof message.method !== "string" ||
            !Object.hasOwn(message, "params")
          )
            throw new ContractError();
          const terminalReply =
            (writesStopped || options.workplace?.signal.aborted) &&
            isShutdownBlockedMethod(message.method)
              ? failure("workplace-stopping")
              : terminalRequest(message.method, message.params, client);
          if (terminalReply) {
            // Send the replay without yielding to live output first.
            reply = terminalReply;
          } else {
            reply = await dispatchRequest(message.method, message.params);
            if ("result" in reply) {
              try {
                if (message.method === "inbox.subscribe")
                  subscribedSnapshot = inboxSnapshot(project(true));
                else if (message.method === "activity.subscribe")
                  subscribedActivityRevision = activityRevision();
                // Screen decision inputs before writing. Operator action
                // receipts contain host-generated metadata or already-screened paths.
                else if (
                  message.method !== "inbox.markSeen" &&
                  message.method !== "inbox.acknowledgeAdvisoryNotice" &&
                  message.method !== "decision.markReviewCorrectionsSeen" &&
                  message.method !== "proposal.answer" &&
                  message.method !== "proposal.answerMany" &&
                  message.method !== "decision.askBack" &&
                  message.method !== "hostCheck.clearInterrupted" &&
                  message.method !== "goal.discard" &&
                  message.method !== "goal.releaseDependency" &&
                  message.method !== "workplace.stop" &&
                  message.method !== "workplace.updateStop" &&
                  message.method !== "workplace.updateBegin" &&
                  message.method !== "workplace.updateCancel" &&
                  message.method !== "concierge.restart" &&
                  message.method !== "concierge.newSession" &&
                  message.method !== "environment.build"
                ) {
                  const serialized = JSON.stringify(reply.result);
                  if (Buffer.byteLength(serialized) > maxPendingBytes - 1024)
                    reply = failure("read-failed");
                  else if (
                    message.method !== "proposal.get" &&
                    !Object.hasOwn(proposalFileReads, message.method)
                  )
                    await screenOperatorReadReply(
                      message.method,
                      reply.result,
                      serialized,
                      scan,
                    );
                }
              } catch {
                reply = failure("read-failed");
              }
            }
          }
        } catch {
          reply = failure("invalid-request");
          invalid++;
        }
        length = 0;
        await write(socket, client, { id, ...reply });
        if (subscribedSnapshot) client.subscribedSnapshot = subscribedSnapshot;
        if (subscribedActivityRevision !== undefined)
          client.activityRevision = subscribedActivityRevision;
        if (invalid >= 3) return;
      }
    }
  }

  const requests = new Set<Promise<void>>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => {});
    if (clients.size >= maxClients) {
      socket.destroy();
      return;
    }
    const client: Client = {
      pendingBytes: 0,
      send: (message) =>
        void write(socket, client, message).catch(() => socket.destroy()),
    };
    clients.set(socket, client);
    socket.once("close", () => {
      terminal?.detach(client.send);
      clients.delete(socket);
    });
    const serving = serve(socket, client)
      .catch(() => {})
      .finally(() => {
        requests.delete(serving);
        socket.destroy();
      });
    requests.add(serving);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const identity = lstatSync(path, { throwIfNoEntry: false });
  function removeSocket() {
    const current = lstatSync(path, { throwIfNoEntry: false });
    if (
      identity &&
      current?.isSocket() &&
      current.ino === identity.ino &&
      current.dev === identity.dev
    )
      unlinkSync(path);
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  let nextReminderPoll = 0;
  let nextDeliveryPoll = 0;
  const reminders = new Set<string>();
  const readReminderStages = humanWaitSchedule(
    options.humanWaitReminderStages,
    "local.json の判断待ち再通知設定を読み取れないため、既定の間隔を使います。",
  );
  let closing: Promise<void> | undefined;
  function close() {
    closing ??= new Promise<void>((resolve, reject) => {
      clearInterval(timer);
      for (const socket of clients.keys()) socket.destroy();
      server.close((error) => (error ? reject(error) : resolve()));
    })
      .then(async () => {
        await Promise.all(requests);
      })
      .finally(removeSocket);
    return closing;
  }
  server.on("error", () => void close().catch(() => {}));
  try {
    if (!identity?.isSocket()) throw new Error("Operator socket unavailable");
    chmodSync(path, 0o600);
    timer = setInterval(() => {
      try {
        wakeForCliMerge();
      } catch {
        // Retry the journal read on the next tick.
      }
      if (
        [...clients.values()].some(
          ({ activityRevision }) => activityRevision !== undefined,
        )
      ) {
        try {
          const revision = activityRevision();
          for (const [socket, client] of clients) {
            if (
              client.activityRevision === undefined ||
              client.activityRevision === revision
            )
              continue;
            client.activityRevision = revision;
            void write(socket, client, {
              method: "activity.changed",
              params: {},
            }).catch(() => socket.destroy());
          }
        } catch {
          // Allow another tick to read the journal.
        }
      }
      const subscribed = [...clients.values()].some(
        ({ subscribedSnapshot }) => subscribedSnapshot,
      );
      let observe = options.observeInbox;
      try {
        if (observe && options.observeInboxActive?.() === false)
          observe = undefined;
      } catch {
        observe = undefined;
      }
      const at = performance.now();
      if (
        options.humanWaitReminderStages &&
        !writesStopped &&
        !options.workplace?.signal.aborted &&
        at >= nextReminderPoll
      ) {
        nextReminderPoll = at + 60_000;
        try {
          for (const id of remindHumanWaits(options, readReminderStages()))
            reminders.add(id);
        } catch {
          // Retry a failed journal read or write on the next poll.
        }
      }
      if (!observe) {
        nextDeliveryPoll = 0;
      } else if (options.humanWaitReminderStages && at >= nextDeliveryPoll) {
        try {
          const pending = pendingHumanWaitReminders(options);
          reminders.clear();
          for (const id of pending) reminders.add(id);
          nextDeliveryPoll = at + 60_000;
        } catch {
          // Keep the previous observation and retry reading pending receipts.
        }
      }
      if (!subscribed && !observe) return;
      let items: ReturnType<typeof project>;
      try {
        items = project(true);
      } catch {
        return;
      }
      try {
        if (observe) observeOperatorInbox(options, observe, items, reminders);
      } catch {
        // The observer must not stop client notifications.
      }
      if (!subscribed) return;
      let current: Map<string, string>;
      try {
        current = inboxSnapshot(items);
      } catch {
        return;
      }
      for (const [socket, client] of clients) {
        if (!client.subscribedSnapshot) continue;
        const ids = changedInboxIds(client.subscribedSnapshot, current);
        client.subscribedSnapshot = current;
        if (!ids.length) continue;
        void write(socket, client, {
          method: "inbox.changed",
          params: { ids },
        }).catch(() => socket.destroy());
      }
    }, pollMs);
    timer.unref();
    return { path, close, stopWrites };
  } catch (error) {
    await close();
    throw error;
  }
}
