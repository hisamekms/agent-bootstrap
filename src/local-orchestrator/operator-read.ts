import type { CheckRun } from "./check-runner.ts";
import type { ConciergeRefusalReason } from "./concierge-refusals.ts";
import { goalBoundaryHoldRecord } from "./goal-planning-store.ts";
import { decisionAskBackProgress } from "./decision-ask-back.ts";
import {
  GUEST_OUTPUT_DISPLAY_LINES,
  guestOutputForOperator,
  parseGuestOutputRecord,
} from "../guest-output.ts";
import {
  readActorFailure,
  readActorFailures,
  type ActorFailure,
} from "../actor-failure.ts";
import { isInstructionLayerCode } from "../instruction-layers.ts";
import { createHash } from "node:crypto";
import { humanReviewDigest } from "./human-review-paths.ts";
import type { DecisionAskCard } from "./decision-ask-card.ts";
import { reviewerCaptureLimit } from "./reviewer-answer.ts";
import { hostCheckExposure } from "./host-checks.ts";
import {
  publishFailure,
  publishView,
  remoteGoalBranch,
} from "../publish/journal.ts";
import { codexFailureActions, isCodexFailureCode } from "../codex-exec.ts";
import {
  approvalFailureDisplay,
  criterionOverrideText,
  executionDisplay,
  instructionFailureDisplay,
} from "./execution-display.ts";
import { escapeTerminalControls } from "./analysis.ts";
import {
  builtInCredentialScanner,
  checkWorkplaceText,
  credentialScanClean,
  credentialScanCovered,
  maskCredentialSpans,
  maxCredentialMasks,
  proposalCredentialCheck,
  serializedTextSpan,
  type CredentialSpan,
  type CredentialScanner,
} from "./credential-scan.ts";
import {
  EXECUTOR_PATHS_NOTE_LIMIT_BYTES,
  EXECUTOR_REPORT_LIMIT_BYTES,
  MAX_REVISIONS,
  VERIFICATION_NOTE_LIMIT_BYTES,
  isExecutorFailureReason,
  type ExecutorFailure,
  type IntegrationEvent,
  type IntegrationJournal,
} from "../integration-journal.ts";
import { validScopeRequestPaths } from "./scope-request.ts";
import {
  VERIFICATION_TAIL_LIMIT,
  WORKER_SCOPE_REQUEST_LIMIT,
} from "../sandbox-runtime.ts";
import {
  inboxLimit,
  isAgentTaskProposalHold,
  projectInbox,
  type InboxItem,
  type InboxRow,
  type InboxSource,
  type InboxTaskMerge,
} from "./inbox.ts";
import type { EffectivePolicy, RuleGate } from "./delegation.ts";
import { allowsPath, GATES, goalBranch, type Policy } from "./model.ts";
import type { VerificationStepResult } from "./verification-steps.ts";
import {
  aiPending,
  countYourTurn,
  environmentMissingReason,
  environmentUpdateDisabledReason,
  environmentUpdateOutOfScopeNext,
  failureGuide,
  failureLabel,
  failureReason,
  isPendingDecision,
  legacyRecordsOnV2Message,
  researcherUnavailable,
  verificationInfrastructureReason,
  workerNoChangesReason,
  workerNeedsScopeReason,
} from "./operator-attention.ts";
import { v2GoalsWithLegacyRecords } from "./workflow-v1-diagnosis.ts";
import { readNow } from "./operator-now.ts";
import {
  goalEstimate,
  meanTaskWallTime,
  taskEstimate,
  taskStage,
  taskStageMeans,
  taskTimings,
} from "./operator-estimates.ts";
import {
  credentialMaskMarker,
  isWithheld,
  proposalField,
  proposalMaskableFields,
  proposalScreenedFields,
  strictSources,
  withheldField,
  type ProposalMaskableField,
  type ProposalScreenedField,
} from "./proposal-screening.ts";
import { ClaudeRunError } from "./claude-errors.ts";
import {
  failureHasPaths,
  readPathViolations,
  type PathViolation,
} from "./path-violations.ts";
import { scopeApprovalEvidence } from "./scope-approval.ts";
import {
  candidateDiffStat,
  taskCommandTimeoutMs,
  taskJournal,
} from "./tasks.ts";
import { slowExecution, type SlowExecution } from "./slow-execution.ts";
import {
  MAX_TASK_RETRIES,
  MAX_TASK_RETRY_OVERRIDES,
  OrchestratorStoreError,
  goalTasksComplete,
  permitsPanelAnswer,
  type GoalDiscardBinding,
  type GoalTimelineEvent,
  type OrchestratorStore,
  type ScopeOverlap,
  type TaskTimelineEvent,
} from "./store.ts";
import type { PackageDiffSummary } from "../environments/lock.ts";

type ProposalDetails = NonNullable<
  ReturnType<OrchestratorStore["getProposalDetails"]>
>;

function escapeMultilineText(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map(escapeTerminalControls)
    .join("\n");
}

function displayVerificationSteps<
  T extends { matchedPaths: readonly string[] },
>(steps: readonly T[]) {
  return steps.map((step) => ({
    ...step,
    matchedPaths: step.matchedPaths.map(escapeTerminalControls),
  }));
}

export type ReviewFindings =
  { text: string; masked: boolean } | typeof withheldField | null;

type ModelNoteSource = string | typeof withheldField | null;

function reviewEnvelopeNotes(answer: string): string | undefined {
  const candidate = answer.trim();
  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(candidate);
  try {
    const parsed: unknown = JSON.parse(fence?.[1] ?? candidate);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      Object.hasOwn(parsed, "notes") &&
      "notes" in parsed &&
      typeof parsed.notes === "string" &&
      parsed.notes.length
    )
      return parsed.notes;
  } catch {
    // An invalid envelope is still useful as plain findings.
  }
}

function normalizeModelNote(text: string) {
  return text.replaceAll("\r\n", "\n").toWellFormed().replaceAll("\t", "    ");
}

function maskModelNote(
  source: string,
  result: Parameters<typeof credentialScanClean>[0],
) {
  const matches = result?.[0];
  const mask = matches && maskCredentialSpans(source, matches);
  if (
    mask?.spans.length &&
    mask.spans.length <= maxCredentialMasks &&
    credentialScanCovered(
      [result?.[1] ?? null],
      mask.spans.map((span) => serializedTextSpan(source, 0, span)),
    )
  )
    return mask.text;
}

export async function screenReviewFindings(
  answer: string | undefined,
  scan?: CredentialScanner,
): Promise<ReviewFindings> {
  return (await screenModelNotes([answer], scan))[0] ?? null;
}

async function screenModelNotes(
  answers: readonly (ModelNoteSource | undefined)[],
  scan = builtInCredentialScanner,
  kind: "reviewFindings" | "workerNote" = "reviewFindings",
): Promise<ReviewFindings[]> {
  const shown: ReviewFindings[] = answers.map((answer) =>
    answer ? withheldField : null,
  );
  try {
    const sources = answers.flatMap((raw, index) => {
      if (typeof raw !== "string" || !raw) return [];
      const notes =
        kind === "reviewFindings" ? reviewEnvelopeNotes(raw) : undefined;
      const source = normalizeModelNote(notes ?? raw);
      return [{ index, raw, notes, source }];
    });
    if (!sources.length) return shown;
    const digest = createHash("sha256")
      .update(JSON.stringify([kind, sources.map(({ raw }) => raw)]))
      .digest("hex");
    const check = proposalCredentialCheck(scan, digest);
    const originals = await check(
      sources.map(({ source }) => [source, JSON.stringify(source)]),
    );
    // Screen the full envelope and preserve tabs and carriage returns in decoded notes.
    const raws = await check(
      sources.map(({ raw, notes }) => {
        const wellFormed = raw.toWellFormed();
        const decoded = notes?.toWellFormed();
        return [
          wellFormed,
          JSON.stringify(wellFormed),
          ...(decoded !== undefined ? [decoded, JSON.stringify(decoded)] : []),
        ];
      }),
    );
    const candidates = sources.flatMap(
      ({ source, raw, notes, index }, position) => {
        const original = originals[position] ?? null;
        const rawResult = raws[position] ?? null;
        if (
          truncatedCredential(
            raw,
            kind === "reviewFindings"
              ? reviewerCaptureLimit(raw)
              : EXECUTOR_REPORT_LIMIT_BYTES,
          )
        )
          return [];
        const value = credentialScanClean(original)
          ? source
          : maskModelNote(source, original);
        if (value === undefined) return [];
        if (!credentialScanClean(rawResult)) {
          if (notes !== undefined || value === source) return [];
          // The normalized mask must account for every match in the raw answer.
          const maskedRaw = maskModelNote(raw.toWellFormed(), rawResult);
          if (
            maskedRaw === undefined ||
            normalizeModelNote(maskedRaw) !== value
          )
            return [];
        }
        const text = escapeMultilineText(value);
        if (Buffer.byteLength(text) > 16 * 1024) return [];
        return [
          {
            index,
            value,
            text,
            masked:
              value !== source ||
              (kind === "workerNote" && text.includes(credentialMaskMarker)),
          },
        ];
      },
    );
    const rechecks = await check(
      candidates.map(({ value, text }) => [
        value,
        JSON.stringify(value),
        ...(text !== value ? [text, JSON.stringify(text)] : []),
      ]),
    );
    for (const [position, { index, text, masked }] of candidates.entries()) {
      if (credentialScanClean(rechecks[position] ?? null))
        shown[index] = { text, masked };
    }
  } catch {
    return answers.map((answer) => (answer ? withheldField : null));
  }
  return shown;
}

// The capture limit can cut a token below the scanner's minimum length.
function truncatedCredential(answer: string, limit: number) {
  return (
    Buffer.byteLength(answer) >= limit - 4 &&
    /(?:sk-ant-|bearer\s+)[a-z0-9_./+=-]*$/i.test(answer)
  );
}

function reviewFindingsSource(
  store: OrchestratorStore,
  taskId: string,
): ModelNoteSource {
  try {
    return store.latestReviewConcernAnswer(taskId) ?? null;
  } catch {
    return withheldField;
  }
}

export function readReviewFindings(
  store: OrchestratorStore,
  taskId: string,
  scan?: CredentialScanner,
): Promise<ReviewFindings> {
  const source = reviewFindingsSource(store, taskId);
  return typeof source === "string"
    ? screenReviewFindings(source, scan)
    : Promise.resolve(source);
}

async function workerNoteSource(
  journal: IntegrationJournal,
  events = journal.read(),
): Promise<ModelNoteSource> {
  let entries: IntegrationEvent[];
  try {
    entries = await events;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? null
      : withheldField;
  }
  const denial = entries.findLast(
    (event) => event.kind === "denied" && event.reason === "no-changes",
  );
  if (denial?.kind !== "denied" || !denial.notes) return null;
  try {
    const bytes = await journal.readNote(
      denial.notes,
      EXECUTOR_REPORT_LIMIT_BYTES,
    );
    return (
      new TextDecoder("utf-8", { fatal: true }).decode(bytes) || withheldField
    );
  } catch {
    return withheldField;
  }
}

export async function readWorkerNote(
  directory: string,
  { id, retries }: Pick<Task, "id" | "retries">,
  scan?: CredentialScanner,
): Promise<ReviewFindings> {
  const source = await workerNoteSource(taskJournal(directory, id, retries));
  return (await screenModelNotes([source], scan, "workerNote"))[0] ?? null;
}

export async function readScopeRequest(
  directory: string,
  task: Pick<Task, "id" | "retries"> & { failure?: { code: string } },
  scan = builtInCredentialScanner,
): Promise<
  | {
      paths: readonly string[];
      reason: ReviewFindings;
      observedPaths?: string[];
    }
  | undefined
> {
  if (task.failure?.code !== "needs-scope") return;
  const journal = taskJournal(directory, task.id, task.retries);
  const events = await journal.read().catch(() => []);
  const index = events.findLastIndex(
    (event) => event.kind === "scope.requested" && event.status === "valid",
  );
  const signal = events[index];
  if (
    !signal ||
    signal.kind !== "scope.requested" ||
    signal.status !== "valid" ||
    !validScopeRequestPaths(signal.paths)
  )
    return;
  try {
    await scan(
      ...signal.paths,
      JSON.stringify(signal.paths),
      ...signal.paths.map((path) => JSON.stringify(path)),
    );
  } catch {
    return;
  }
  let source: ModelNoteSource;
  try {
    // The content-addressed reader checks the note's SHA-256.
    const note = await journal.readNote(
      signal.reasonDigest,
      WORKER_SCOPE_REQUEST_LIMIT,
    );
    source =
      note.byteLength === signal.reasonBytes
        ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            note,
          )
        : withheldField;
  } catch {
    source = withheldField;
  }
  const [reason] = await screenModelNotes([source], scan, "workerNote");
  const earlier = events
    .slice(0, index)
    .findLast(
      (event) => event.kind === "denied" && event.reason === "path-violation",
    );
  let observedPaths: string[] | undefined;
  if (earlier?.kind === "denied") {
    const note = await readScreenedNote(
      journal,
      earlier.paths,
      scan,
      EXECUTOR_PATHS_NOTE_LIMIT_BYTES,
    );
    if (note) {
      try {
        const paths = await screenPathViolations(
          readPathViolations(JSON.parse(note)),
          scan,
        );
        observedPaths = paths?.map(({ path }) => path);
      } catch {
        // The earlier rejection can be omitted if its paths are unavailable.
      }
    }
  }
  return {
    paths: signal.paths,
    reason: reason ?? null,
    ...(observedPaths && { observedPaths }),
  };
}

function hostCheckPathPreview(
  paths: readonly string[],
  remainingBytes = 16 * 1024,
) {
  const shown: string[] = [];
  // Bound bytes as well as entries to accommodate long Git paths.
  for (const path of paths) {
    remainingBytes -= Buffer.byteLength(JSON.stringify(path)) + 1;
    if (shown.length === 500 || remainingBytes < 0) break;
    shown.push(path);
  }
  return { shown, omitted: paths.length - shown.length };
}

function proposalPolicy({
  gate,
  policy,
  source,
  ruleId,
  ruleName,
  invariant,
  loosening,
  humanApprovalRequired,
  humanAnswerRequired,
}: ProposalDetails) {
  return {
    gate,
    effectivePolicy: policy,
    policySource: source,
    ...(ruleId && { ruleId, ruleName }),
    ...(invariant && { invariant }),
    loosening,
    ...(humanApprovalRequired && { humanApprovalRequired }),
    ...(humanAnswerRequired && { humanAnswerRequired }),
  };
}

export function operatorStatus(store: OrchestratorStore) {
  const proposals = store.listProposals();
  const goals = store.listGoals();
  const pending = proposals
    .filter(
      (proposal) =>
        proposal.status === "pending" && store.isCurrentProposal(proposal),
    )
    .map((proposal) => ({
      id: proposal.id,
      kind: proposal.kind,
      ref: proposal.ref,
      goalRef: proposal.goalRef,
      taskRef: proposal.taskRef,
      ...(proposal.kind === "integration" || proposal.kind === "host-check"
        ? {
            goalId: proposal.content.goalId,
            taskId: proposal.content.taskId,
          }
        : { title: proposal.content.title }),
      ...proposalPolicy(store.getProposalDetails(proposal.id)!),
    }));
  const { recentExecutions, recentTasks } = store.getHostApiStatus();
  return {
    counts: {
      goals: goals.length,
      tasks: goals.reduce(
        (count, goal) => count + store.listTasks(goal.id).length,
        0,
      ),
      proposals: proposals.length,
      pending: pending.length,
    },
    pending,
    recentExecutions,
    recentTasks,
    publish: store.goalPublishConfig,
  };
}

export function projectOperatorInbox(
  source: InboxSource,
  options: Omit<
    NonNullable<Parameters<typeof projectInbox>[1]>,
    "taskMerges"
  > = {},
) {
  const taskMerges = new Map<string, InboxTaskMerge | null>();
  return operatorInbox(
    source.store,
    projectInbox(source, { ...options, taskMerges }),
    taskMerges,
  );
}

export function operatorInbox(
  store: OrchestratorStore,
  items: InboxItem[],
  taskMerges?: ReadonlyMap<string, InboxTaskMerge | null>,
) {
  return items.map((item) => {
    if (item.state !== "resolved") {
      const target =
        item.kind === "goal-v2-held" && item.subject.goalId
          ? store.decisionAskBackTarget("goal", item.subject.goalId)
          : item.kind === "task-v2-held" && item.subject.taskId
            ? store.decisionAskBackTarget("task", item.subject.taskId)
            : undefined;
      if (
        target &&
        (target.kind === "task" ||
          item.id === `goal-v2-held:${target.questionId}`)
      ) {
        return {
          ...item,
          askBack: store.workflowRead((db) =>
            decisionAskBackProgress(db, target),
          ),
        };
      }
    }
    if (
      item.kind === "task-v2-merge" &&
      item.state !== "resolved" &&
      item.subject.taskId
    ) {
      let taskMerge = taskMerges?.get(item.id);
      if (taskMerge === undefined) {
        const workflow = store.v2TaskOperatorView(item.subject.taskId, {
          includeMergeReview: false,
        });
        if (
          workflow?.merge?.actions &&
          item.id === `task-v2-merge:${workflow.taskId}:${workflow.revision}`
        )
          taskMerge = {
            revision: workflow.revision,
            actions: workflow.merge.actions,
          };
      }
      if (taskMerge) return { ...item, taskMerge };
    }
    if (item.kind === "pr-merge" || item.kind === "pr-auto-merge") {
      const goal = item.subject.goalId && store.getGoal(item.subject.goalId);
      const record = goal ? store.goalPublishRecord(goal.id) : null;
      if (goal && record?.pr?.state === "open") {
        const paths = store.goalReviewPathsIfAvailable(goal.id, record.pr);
        return {
          ...item,
          pullRequest: {
            publish: goalPublishView(store, goal, paths),
            actions: store.goalPrActions(goal.id, paths),
          },
        };
      }
    }
    const id = item.subject.proposalId;
    if (!id || item.weight !== "action" || item.state === "resolved")
      return item;
    const proposal = store.getProposalDetails(id);
    if (proposal?.status !== "pending") return item;
    const approve =
      proposal.kind !== "host-check" &&
      permitsPanelAnswer(proposal.origin, proposal, "approve");
    const reject = permitsPanelAnswer(proposal.origin, proposal, "reject");
    const takeover = proposal.policy === "agent" && (!approve || !reject);
    if (!approve && !reject && !takeover) return item;
    const agentFailed = takeover ? store.exhaustedAgentApproval(id) : null;
    const title =
      proposal.kind === "integration" || proposal.kind === "host-check"
        ? store.getTask(proposal.content.taskId)?.content.title
        : proposal.content.title;
    const policies =
      proposal.kind === "goal" || proposal.kind === "task"
        ? proposal.content.policies
        : undefined;
    return {
      ...item,
      answer: {
        id,
        kind: proposal.kind,
        digest: proposal.digest,
        title: title === undefined ? null : escapeTerminalControls(title),
        ...(proposal.humanReviewPaths?.length && {
          humanReviewRequired: true as const,
        }),
        agentGates: GATES.filter((gate) => policies?.[gate] === "agent"),
        approve,
        ...(proposal.kind === "host-check" && {
          approveReason: "host-check-detail-required" as const,
        }),
        reject,
        ...(takeover && { takeover: true as const }),
        ...(agentFailed && { agentFailed }),
      },
    };
  });
}

export async function operatorProposal(
  store: OrchestratorStore,
  stateDirectory: string,
  id: string,
  scan?: CredentialScanner,
  maxReplyBytes = Infinity,
) {
  const proposal = store.getProposalDetails(id, {
    includeEvidence: true,
    includeHostCheckReviewPaths: true,
  });
  if (!proposal) return null;
  const taskTitle =
    proposal.kind === "host-check"
      ? store.getTask(proposal.content.taskId)?.content.title
      : undefined;
  const displayed = await screenOperatorProposal(
    proposal,
    stateDirectory,
    scan,
    proposal.digest,
    taskTitle,
    proposal.kind === "goal"
      ? store.goalProposalDependencies(proposal.content)
      : undefined,
    proposal.kind === "host-check"
      ? store.taskScopeGrants(proposal.content.taskId, proposal.content)
      : undefined,
  );
  if (displayed.kind === "host-check") return displayed;
  const approvalFailure =
    proposal.status === "pending"
      ? approvalFailureDisplay(store.latestProposalApprovalResult(proposal.id))
      : undefined;
  const reply: typeof displayed & {
    approvalFailure?: NonNullable<typeof approvalFailure>;
    overlaps?: readonly ScopeOverlap[];
  } = { ...displayed, ...(approvalFailure && { approvalFailure }) };
  if (
    proposal.status !== "pending" ||
    (proposal.kind !== "goal" && proposal.kind !== "task")
  )
    return reply;
  const overlaps = store.scopeOverlaps(proposal);
  if (!overlaps.length) return reply;
  const withOverlaps = {
    ...reply,
    overlaps: overlaps.map(({ goalTitle, paths, ...overlap }) => ({
      ...overlap,
      goalTitle: escapeTerminalControls(goalTitle),
      paths: paths.map(escapeTerminalControls),
    })),
  };
  const serialized = JSON.stringify(withOverlaps);
  if (Buffer.byteLength(serialized) > maxReplyBytes) return reply;
  const check = proposalCredentialCheck(
    scan ?? builtInCredentialScanner,
    proposal.digest,
  );
  // Keep the registration card available if an overlap cannot be displayed.
  return (await check([strictSources(overlaps), [serialized]])).every(
    credentialScanClean,
  )
    ? withOverlaps
    : reply;
}

type RawField = {
  sources: readonly string[];
  list: boolean;
  multiline: boolean;
  masked?: CredentialSpan[][];
};

function serializeRawDisplay(
  fields: { modelText: Record<string, unknown> },
  rawFields: ReadonlyMap<string, RawField>,
) {
  const covered: CredentialSpan[] = [];
  let text = "";
  function record(values: Record<string, unknown>) {
    text += "{";
    let separator = "";
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) continue;
      text += separator + JSON.stringify(key) + ":";
      separator = ",";
      if (key === "modelText") {
        record(fields.modelText);
        continue;
      }
      const field = rawFields.get(key);
      if (!field) {
        text += JSON.stringify(value);
        continue;
      }
      const start = text.length;
      if (field.list) text += "[";
      for (const [index, source] of field.sources.entries()) {
        if (index) text += ",";
        for (const span of field.masked?.[index] ?? [])
          covered.push(serializedTextSpan(source, text.length, span));
        text += JSON.stringify(source);
      }
      if (field.list) text += "]";
      if (isWithheld(value)) covered.push([start, text.length]);
    }
    text += "}";
  }
  record(fields);
  return { text, covered };
}

function fieldSources(values: readonly string[], list: boolean) {
  return list ? [...values, JSON.stringify(values)] : values;
}

export async function screenOperatorProposal(
  input: ProposalDetails,
  stateDirectory: string,
  scan?: CredentialScanner,
  displayDigest?: string,
  taskTitle?: string,
  dependsOn?: ReturnType<OrchestratorStore["goalProposalDependencies"]>,
  grants?: ReturnType<OrchestratorStore["taskScopeGrants"]>,
) {
  const check = proposalCredentialCheck(
    scan ?? builtInCredentialScanner,
    displayDigest,
  );
  if (input.kind === "host-check") {
    const proposal = input;
    const { branch, base, candidate, digest, hostCheck } = proposal.content;
    const { digest: approvalDigest, protectedPaths, checks } = hostCheck;
    let patch = "";
    let patchTruncated = false;
    const diffStat = await candidateDiffStat(
      stateDirectory,
      proposal.content,
      async (diff, message) => {
        if (!(await check([[diff, message]])).every(credentialScanClean))
          throw new ClaudeRunError("credential-leak");
        const source =
          typeof diff === "string" ? diff : new TextDecoder().decode(diff);
        // Keep the detail response below the operator transport's size limit.
        patchTruncated = source.length > 32 * 1024;
        patch = escapeMultilineText(
          source
            .slice(0, 32 * 1024)
            .toWellFormed()
            .replaceAll("\t", "    "),
        );
      },
    );
    const humanReviewPaths = proposal.hostCheckHumanReviewPaths ?? [];
    const protectedPreview = hostCheckPathPreview(protectedPaths);
    const humanReviewPreview = hostCheckPathPreview(humanReviewPaths);
    const statLimit = 16 * 1024;
    const diffStatTruncated = diffStat.length > statLimit;
    const environmentPaths = (grants ?? [])
      .filter(({ categories }) => categories.includes("environment-key"))
      .map(({ path }) => path);
    const scopeApproval = environmentPaths.length
      ? await scopeApprovalEvidence(
          stateDirectory,
          proposal.content,
          environmentPaths,
        )
      : undefined;
    const response = {
      id: proposal.id,
      kind: proposal.kind,
      status: proposal.status,
      digest: proposal.digest,
      ref: proposal.ref,
      goalRef: proposal.goalRef,
      taskRef: proposal.taskRef,
      ...proposalPolicy(proposal),
      origin: { kind: "host" as const },
      ...(proposal.carriedOver && { carriedOver: proposal.carriedOver }),
      diff: { branch, base, candidate, digest },
      protectedPaths: protectedPreview.shown,
      protectedPathsOmitted: protectedPreview.omitted,
      humanReviewPaths: humanReviewPreview.shown,
      humanReviewPathsOmitted: humanReviewPreview.omitted,
      checks: checks.map(({ matchedPaths, carryOver, ...check }) => {
        const preview = hostCheckPathPreview(matchedPaths);
        const since = carryOver?.since;
        const deltaPreview = since && hostCheckPathPreview(since.changedPaths);
        return {
          ...check,
          matchedPaths: preview.shown,
          matchedPathsOmitted: preview.omitted,
          ...(carryOver && {
            carryOver: {
              ...carryOver,
              ...(since &&
                deltaPreview && {
                  since: {
                    ...since,
                    changedPaths: deltaPreview.shown,
                    ...((since.truncated || deltaPreview.omitted) && {
                      truncated: true as const,
                    }),
                  },
                }),
            },
          }),
        };
      }),
      ...(proposal.content.verificationSelection && {
        verificationSteps: displayVerificationSteps(
          proposal.content.verificationSelection.steps,
        ),
      }),
      approvalDigest,
      exposure: hostCheckExposure,
      ...(scopeApproval && { scopeGrowthEnvironment: scopeApproval.evidence }),
      diffStat: escapeMultilineText(
        diffStat.slice(0, statLimit).toWellFormed(),
      ),
      diffStatTruncated,
      patch,
      patchTruncated,
      maskedFields: undefined,
    };
    // The proposal digest is the answer token. The separate approval digest
    // pins the inputs that will be rechecked before a future run.
    if (
      !(
        await check([
          strictSources(response),
          strictSources({
            hostCheck,
            humanReviewPaths,
            diffStat,
            verificationSelection: proposal.content.verificationSelection,
          }),
          ...(scopeApproval ? [scopeApproval.sources] : []),
        ])
      ).every(credentialScanClean)
    )
      throw new ClaudeRunError("credential-leak");
    let title: string | undefined;
    if (taskTitle !== undefined) {
      const escaped = escapeTerminalControls(taskTitle);
      if (
        (
          await check([
            [
              taskTitle,
              escaped,
              JSON.stringify({ ...response, title: escaped }),
            ],
          ])
        ).every(credentialScanClean)
      )
        title = escaped;
    }
    return { ...response, ...(title !== undefined && { title }) };
  }
  const proposal = input;
  const rawFields = new Map<ProposalScreenedField, RawField>();
  function screen(
    field: ProposalScreenedField,
    text: string,
    multiline = false,
  ): string | typeof withheldField {
    rawFields.set(field, { sources: [text], list: false, multiline });
    return text;
  }
  function screenList(
    field: ProposalScreenedField,
    text: readonly string[],
    multiline = false,
  ): readonly string[] | typeof withheldField {
    if (text.length)
      rawFields.set(field, { sources: text, list: true, multiline });
    return text;
  }
  let candidateSources: readonly (string | Uint8Array)[] = [];
  let candidateError: { error: unknown } | undefined;
  async function screenedDisplay<
    T extends { modelText: Record<string, unknown> },
  >(fields: T): Promise<T & { maskedFields?: ProposalMaskableField[] }> {
    const modelText = { ...fields.modelText };
    const output = { ...fields, modelText };
    const top: Record<string, unknown> = output;
    const slots = [...rawFields];
    const { text: raw } = serializeRawDisplay(fields, rawFields);
    const strict = [
      ...Object.entries(top)
        .filter(
          ([field]) =>
            field !== "modelText" &&
            !rawFields.has(field as ProposalScreenedField),
        )
        .flatMap(([, value]) =>
          isWithheld(value) ? [] : strictSources(value),
        ),
      ...Object.entries(modelText)
        .filter(([field]) => !rawFields.has(field as ProposalScreenedField))
        .flatMap(([, value]) => strictSources(value)),
      ...strictSources(
        proposal.kind === "integration"
          ? proposal.content.symlinks
          : proposal.kind === "goal"
            ? { policies: proposal.content.policies, dependsOn }
            : {
                category: proposal.content.category,
                dependsOn: proposal.content.dependsOn,
                environment: proposal.content.environment,
                policies: proposal.content.policies,
              },
      ),
      ...(proposal.kind === "integration" &&
      proposal.content.verificationSelection
        ? strictSources(proposal.content.verificationSelection)
        : []),
    ];
    const [aggregate, metadata, candidate, ...originals] = await check([
      [raw],
      strict,
      candidateSources,
      ...slots.map(([, { sources, list }]) => fieldSources(sources, list)),
    ]);

    function set(field: ProposalScreenedField, value: unknown) {
      if (Object.hasOwn(modelText, field)) modelText[field] = value;
      else top[field] = value;
    }
    const maskedFields: ProposalMaskableField[] = [];
    const rechecks: (readonly string[])[] = [];
    for (const [index, [field, slot]] of slots.entries()) {
      if (
        field === "diffStat" &&
        (isWithheld(top.changedPaths) ||
          !credentialScanClean(candidate ?? null))
      ) {
        set(field, withheldField);
        continue;
      }
      const { sources, list, multiline } = slot;
      const result = originals[index] ?? null;
      const escape = multiline ? escapeMultilineText : escapeTerminalControls;
      let values = sources;
      if (!credentialScanClean(result)) {
        const maskable = proposalMaskableFields.find((name) => name === field);
        const masks =
          maskable &&
          sources.map((source, i) => {
            const matches = result?.[i];
            return matches && maskCredentialSpans(source, matches);
          });
        const covered: CredentialSpan[] = [];
        if (!masks || masks.some((mask) => !mask)) {
          set(field, withheldField);
          continue;
        }
        let itemStart = 1;
        for (const [i, source] of sources.entries()) {
          for (const span of masks[i]!.spans)
            covered.push(serializedTextSpan(source, itemStart, span));
          itemStart += JSON.stringify(source).length + 1;
        }
        if (
          !covered.length ||
          covered.length > maxCredentialMasks ||
          (list &&
            !credentialScanCovered([result?.[sources.length] ?? null], covered))
        ) {
          set(field, withheldField);
          continue;
        }
        values = masks.map((mask) => mask!.text);
        slot.masked = masks.map((mask) => mask!.spans);
        maskedFields.push(maskable!);
      }
      const escaped = values.map(escape);
      set(field, list ? escaped : escaped[0]);
      rechecks.push(fieldSources(values, list));
      if (escaped.some((value, i) => value !== values[i]))
        rechecks.push(fieldSources(escaped, list));
    }
    if (candidateError && !isWithheld(top.changedPaths))
      throw candidateError.error;

    const { covered } = serializeRawDisplay(output, rawFields);
    const display = maskedFields.length ? { ...output, maskedFields } : output;
    if (
      credentialScanClean(metadata ?? null) &&
      credentialScanCovered(aggregate ?? null, covered)
    ) {
      const checked = await check([[JSON.stringify(display)], ...rechecks]);
      if (checked.every(credentialScanClean)) return display;
    }

    // A match spanning fields cannot reliably be mapped back to the source.
    for (const field of proposalScreenedFields) {
      const value = proposalField(top, modelText, field);
      if (value != null && (!Array.isArray(value) || value.length))
        set(field, withheldField);
    }
    const checked = await check([strict, [JSON.stringify(output)]]);
    if (!checked.every(credentialScanClean))
      throw new ClaudeRunError("credential-leak");
    return output;
  }
  const { ruleId, ruleName, ...policy } = proposalPolicy(proposal);
  const common = {
    id: proposal.id,
    status: proposal.status,
    digest: proposal.digest,
    ref: proposal.ref,
    goalRef: proposal.goalRef,
    taskRef: proposal.taskRef,
    ...policy,
    ...(ruleId !== undefined && { ruleId: screen("ruleId", ruleId) }),
    ...(ruleName !== undefined && {
      ruleName: screen("ruleName", ruleName),
    }),
    origin:
      proposal.origin.kind === "actor"
        ? { kind: proposal.origin.kind, actor: proposal.origin.actor }
        : proposal.origin,
  };
  if (proposal.kind === "integration") {
    const changedPaths = screenList(
      "changedPaths",
      proposal.content.changedPaths,
    );
    // A diff stat can abbreviate paths. Screen the pinned candidate in the
    // same batch and withhold the stat if its paths or candidate are blocked.
    let diffStat: string | typeof withheldField = withheldField;
    try {
      const rawStat = await candidateDiffStat(
        stateDirectory,
        proposal.content,
        scan &&
          (async (...sources) => {
            candidateSources = sources;
          }),
      );
      if (!rawStat.includes("\ufffd"))
        diffStat = screen("diffStat", rawStat, true);
    } catch (error) {
      candidateError = { error };
    }
    const review = proposal.pinnedReview;
    if (!review || !proposal.budgets)
      throw new Error("Missing integration evidence");
    const { notes } = proposal.content.review;
    const findings =
      notes === undefined ? null : screen("findings", notes, true);
    const protectedPaths = proposal.humanReviewPaths?.length
      ? [
          ...new Set([
            ...proposal.humanReviewPaths,
            ...(proposal.content.symlinks ?? []),
          ]),
        ]
      : undefined;
    return screenedDisplay({
      ...common,
      kind: proposal.kind,
      diffStat,
      changedPaths,
      ...(proposal.content.verificationSelection && {
        verificationSteps: displayVerificationSteps(
          proposal.content.verificationSelection.steps,
        ),
      }),
      ...(protectedPaths && {
        humanReviewPaths: proposal.humanReviewPaths,
        protectedPaths,
        protectedDigest: humanReviewDigest(protectedPaths),
      }),
      changedFiles:
        proposal.diffSize?.changedFiles ?? proposal.content.changedPaths.length,
      changedLines: proposal.diffSize?.changedLines ?? null,
      budgets: proposal.budgets,
      pathViolations: [],
      reviewExecutionId: review.executionId,
      ...(proposal.hostChecksPassed && {
        hostChecksPassed: true as const,
        verified: proposal.content.verified,
      }),
      modelText: {
        verdict: review.verdict,
        findings,
      },
    });
  }
  const { content } = proposal;
  const modelText = {
    description: screen("description", content.description, true),
    acceptance: screenList("acceptance", content.acceptance, true),
  };
  const registration = {
    ...common,
    diffStat: null,
    modelText,
    ...(proposal.expectedToolchainProfile && {
      expectedToolchainProfile: proposal.expectedToolchainProfile,
    }),
  };
  if (proposal.kind === "goal") {
    const { paths, ...scope } = proposal.content.scope;
    const screenedPaths = screenList("paths", paths);
    return screenedDisplay({
      ...registration,
      kind: proposal.kind,
      ...scope,
      paths: screenedPaths,
      ...(dependsOn?.length && {
        dependsOn: dependsOn.map((entry) => ({
          ...entry,
          title: escapeTerminalControls(entry.title),
        })),
      }),
      pathViolations: [],
    });
  }
  const paths = screenList("paths", proposal.content.paths);
  const pathViolations = screenList(
    "pathViolations",
    proposal.pathViolations ?? [],
  );
  return screenedDisplay({
    ...registration,
    kind: proposal.kind,
    budgets: proposal.content.budgets,
    paths,
    pathViolations,
    ...(proposal.pathsAreAdvisory && { pathsAreAdvisory: true as const }),
    actor: proposal.content.actor,
    profile: proposal.content.profile,
  });
}

type GoalSlowExecution = SlowExecution & {
  executionId: string;
  taskId: string | null;
  taskRef: string | null;
};
type GoalCaution = { first: GoalSlowExecution; count: number };

function executionCautions(
  store: OrchestratorStore,
  rows: ReturnType<OrchestratorStore["runningExecutionRows"]>,
  now: number,
) {
  const baselines = new Map<
    string,
    ReturnType<OrchestratorStore["recentSuccessfulExecutions"]>
  >();
  const byExecution = new Map<string, SlowExecution>();
  const byGoal = new Map<string, GoalCaution>();
  const byTask = new Map<string, SlowExecution | null>();
  for (const row of rows) {
    const { id, goalId, taskId, taskRef, actor, mode, taskBudgetMs } = row;
    const started = Date.parse(row.startedAt ?? "");
    if (!Number.isFinite(started)) continue;
    const key = JSON.stringify([actor, mode]);
    let samples = baselines.get(key);
    if (!samples) {
      samples = store.recentSuccessfulExecutions(actor, mode);
      baselines.set(key, samples);
    }
    // The command limit starts after environment preparation. While an
    // environment is being prepared, no command is running yet.
    const preparing = row.environmentKind === "environment.started";
    const prepared = Date.parse(row.environmentAt ?? "");
    const commandFrom =
      row.environmentKind === "environment.finished" &&
      Number.isFinite(prepared)
        ? Math.max(started, prepared)
        : started;
    const timeoutMs =
      !preparing &&
      taskBudgetMs !== null &&
      ((actor === "Executor" && mode === "task") ||
        (actor === "Reviewer" && mode === "review"))
        ? taskCommandTimeoutMs(taskBudgetMs)
        : null;
    const slow = slowExecution(
      samples,
      now - started,
      timeoutMs,
      now,
      now - commandFrom,
    );
    // A Task shows the first slow run by start time, else its latest run.
    if (taskId && !byTask.get(taskId)) byTask.set(taskId, slow);
    if (!slow) continue;
    byExecution.set(id, slow);
    if (goalId) {
      const goal = byGoal.get(goalId);
      if (goal) goal.count++;
      else
        byGoal.set(goalId, {
          first: { ...slow, executionId: id, taskId, taskRef },
          count: 1,
        });
    }
  }
  return { byExecution, byGoal, byTask };
}

export function operatorActivity(source: InboxSource, now = Date.now()) {
  const rows = source.store.activityRows();
  const { byExecution, byGoal } = executionCautions(
    source.store,
    source.store.runningExecutionRows(),
    now,
  );
  const running = rows
    .filter(({ status }) => status === "running")
    .map((row) => ({ ...row, slow: byExecution.get(row.id) ?? null }));
  const queued = rows.filter(({ status }) => status !== "running");
  const yourTurn = countYourTurn(
    goalList(source.store, undefined, now, byGoal),
    projectOperatorInbox(source),
    limitProblems(problemSummaries(source.store, false)),
  );
  return { running, queued, queuedCount: queued.length, yourTurn };
}

export function operatorNow(
  source: InboxSource,
  since?: number,
  now = Date.now(),
) {
  const inbox = projectOperatorInbox(source, { now, limit: inboxLimit + 1 });
  const items = inbox.slice(0, inboxLimit).filter((item) => {
    if (!isPendingDecision(item) || aiPending(item)) return false;
    if (item.kind !== "task-v2-held" || !item.subject.taskId) return true;
    const { taskId } = item.subject;
    return (
      source.store.v2Task(taskId)?.holdReason !== "stalled" &&
      !source.store.v2HoldOwnedByAi(taskId)
    );
  });
  const truncated =
    inbox.length > inboxLimit && inbox.at(-1)?.weight === "action";
  return readNow(source.store, items, truncated, since, now);
}

export function operatorActivityRevision(
  source: InboxSource,
  now = Date.now(),
) {
  const checks = source.secretTests?.() ?? [];
  const pendingChecks = checks.filter(({ passed }) => !passed).length;
  // The rolling inbox cutoff can expire visible history without a journal write.
  const visibleHistory = projectInbox(
    { ...source, secretTests: () => checks },
    { now },
  ).filter(({ weight }) => weight === "info").length;
  return `${source.store.activityRevision()}:${pendingChecks}:${visibleHistory}`;
}

export const goalStatuses = [
  "active",
  "done",
  "cancelled",
  "discarding",
] as const;
type GoalStatus = (typeof goalStatuses)[number];
type Goal = NonNullable<ReturnType<OrchestratorStore["getGoal"]>>;
type Task = NonNullable<ReturnType<OrchestratorStore["getTask"]>>;

function canRetryTask(task: Task) {
  return task.status === "failed" && task.retries < MAX_TASK_RETRIES;
}

function taskRetryOverride(
  store: OrchestratorStore,
  task: Pick<Task, "id" | "status" | "retries">,
  goal: Goal,
) {
  const { retries } = task;
  if (
    task.status !== "failed" ||
    goal.status === "cancelled" ||
    retries < MAX_TASK_RETRIES ||
    retries >= MAX_TASK_RETRIES + MAX_TASK_RETRY_OVERRIDES
  )
    return;
  const overrides = store.taskRetryOverrideCount(task.id);
  if (overrides >= MAX_TASK_RETRY_OVERRIDES) return;
  return {
    limit: MAX_TASK_RETRIES,
    retries,
    overrides,
    overrideLimit: MAX_TASK_RETRY_OVERRIDES,
  };
}

type GoalTurnFacts = NonNullable<
  ReturnType<ReturnType<OrchestratorStore["goalTurnFacts"]>["get"]>
>;
type GoalDependencies = ReturnType<OrchestratorStore["goalDependencies"]>;

function waitingGoalDependencies(goal: Goal, dependencies: GoalDependencies) {
  return goal.status === "active"
    ? dependencies.filter(
        ({ status, released }) => status !== "done" && !released,
      )
    : [];
}

export function operatorGoalTurn(
  store: OrchestratorStore,
  goal: Goal,
  facts = store.goalTurnFacts([goal.id]).get(goal.id)!,
  decomposition = store.goalDecomposition(goal.id),
  dependencies = store.goalDependencies(goal.id),
) {
  const {
    approvals,
    progress,
    unavailableTaskRef,
    failedRef,
    failedCode,
    runningRef,
    runningActor,
    executionActor,
    executionTaskRef,
    queued,
    planned,
    exportable,
    pendingTaskProposals,
    heldTasks,
  } = facts;
  if (store.isLegacyGoal(goal.id))
    return { owner: "stopped", reason: { kind: "v1-history" } } as const;
  const v2 = store.goalWorkflow(goal.id) === "v2";
  if (v2 && goal.status === "done")
    return { owner: "done", reason: { kind: "completed" } } as const;
  const record = v2 ? null : store.goalPublishRecord(goal.id);
  const pr = record?.pr;
  const failure = publishFailure(record);
  if (failure)
    return {
      owner: "stopped",
      reason: { kind: "publish-failed", code: failure },
    } as const;
  if (goal.status === "cancelled")
    return { owner: "stopped", reason: { kind: "cancelled" } } as const;
  if (v2 && store.v2GoalDiscardRequested(goal.id)) {
    const task = store.workflowRead((db) =>
      db
        .query<{ id: string; ref: string; holdReason: string }>(
          `SELECT t.id, t.ref, s.hold_reason AS holdReason FROM task_stages s
         JOIN tasks t ON t.id = s.task_id WHERE s.goal_id = ?
           AND s.stage NOT IN ('done', 'withdrawn')
           AND s.hold_reason <> 'withdraw-pending' ORDER BY s.rowid LIMIT 1`,
        )
        .get(goal.id),
    );
    return {
      owner: task ? ("human" as const) : ("ai" as const),
      reason: { kind: "discarding", ...(task && { task }) },
    } as const;
  }
  if (v2 && goal.status === "active" && heldTasks > 0)
    return {
      owner: "human",
      reason: { kind: "task-held", count: heldTasks },
    } as const;
  if (pr?.state === "merged")
    return {
      owner: goal.status === "done" ? "done" : "stopped",
      reason: { kind: "merged", prNumber: pr.number },
    } as const;
  if (pr?.state === "open") {
    const waiting =
      record?.prActionOutcome === "unknown" || pr.autoMerge !== "off";
    const canAct =
      !waiting && Object.keys(store.goalPrActions(goal.id)).length > 0;
    return {
      owner: waiting ? "ai" : canAct ? "human" : "stopped",
      reason: {
        kind: "pr-open",
        prNumber: pr.number,
        checks: pr.checks ?? null,
        autoMerge: pr.autoMerge,
      },
    } as const;
  }
  if (pr?.state === "closed")
    return {
      owner: "stopped",
      reason: { kind: "pr-closed", prNumber: pr.number },
    } as const;
  const waiting = waitingGoalDependencies(goal, dependencies);
  const cancelled = waiting.filter(({ status }) => status === "cancelled");
  if (cancelled.length)
    return {
      owner: "human",
      reason: {
        kind: "dependency-cancelled",
        goalRefs: cancelled.map(({ ref }) => ref),
      },
    } as const;
  if (waiting.length)
    return {
      owner: "idle",
      reason: {
        kind: "waiting-for-goals",
        goalRefs: waiting.map(({ ref }) => ref),
      },
    } as const;
  if (!v2 && decomposition?.retryable)
    return {
      owner: "human",
      reason: { kind: "retry-decomposition" },
    } as const;
  if (
    !v2 &&
    goal.status === "active" &&
    decomposition?.failureCode === "planner-input-too-large"
  )
    return {
      owner: "human",
      reason: { kind: "decomposition-input-too-large" },
    } as const;
  if (approvals > 0)
    return {
      owner: "human",
      reason: { kind: "approvals", count: approvals },
    } as const;
  if (goal.status === "active" && unavailableTaskRef)
    return {
      owner: "human",
      reason: {
        kind: "failed",
        taskRef: unavailableTaskRef,
        code: "actor-unavailable",
      },
    } as const;
  if (failedRef)
    return {
      owner: "stopped",
      reason: { kind: "failed", taskRef: failedRef, code: failedCode },
    } as const;

  if (!v2 && goal.status === "active" && decomposition) {
    if (
      (!decomposition.executionId &&
        !decomposition.blockedReason &&
        progress.total === 0) ||
      decomposition.status === "queued" ||
      decomposition.status === "running"
    )
      return { owner: "ai", reason: { kind: "decomposing" } } as const;
  }

  if (executionActor === "Planner")
    return { owner: "ai", reason: { kind: "planning" } } as const;
  if (executionActor || runningActor)
    return {
      owner: "ai",
      reason: {
        kind: "running",
        actor: executionActor ?? runningActor!,
        taskRef: executionActor ? executionTaskRef : runningRef,
      },
    } as const;
  // v2 Planner invocations are tracked in the journal, outside executions.
  // A completed Task leaves its active Goal with the Planner until it settles.
  if (
    v2 &&
    goal.status === "active" &&
    !pendingTaskProposals &&
    progress.total === progress.done + (progress.cancelled ?? 0) &&
    !v2GoalHeld(store, goal.id)
  )
    return { owner: "ai", reason: { kind: "planning" } } as const;
  if (queued || progress.awaitingIntegration > 0)
    return { owner: "ai", reason: { kind: "queued" } } as const;

  // Task proposals the panel cannot answer are still the AI's to decide.
  if (
    goal.status === "active" &&
    (v2 || progress.total === 0) &&
    pendingTaskProposals
  )
    return { owner: "ai", reason: { kind: "queued" } } as const;
  if (!v2 && goal.status === "active" && progress.total === 0 && planned)
    return {
      owner: "human",
      reason: { kind: "empty-decomposition" },
    } as const;
  if (
    !v2 &&
    goal.status === "active" &&
    !decomposition &&
    progress.total === 0 &&
    !planned
  )
    return { owner: "idle", reason: { kind: "not-planned" } } as const;
  if (!v2 && (goal.status === "done" || goalTasksComplete(progress))) {
    const head = store.goalIntegrationHead(goal.id) ?? goal.baseCommit;
    if (
      head &&
      ((record && store.goalPublishEnabled) ||
        store.goalUsesAutomaticPublish(goal.id))
    )
      return { owner: "ai", reason: { kind: "publishing" } } as const;
    const exported = store.goalExported(goal.id);
    return {
      owner: "done",
      reason:
        head && exported?.head === head
          ? ({ kind: "exported", branch: exported.branch } as const)
          : ({ kind: exportable ? "exportable" : "completed" } as const),
    } as const;
  }
  return { owner: "idle", reason: { kind: "idle" } } as const;
}

function goalPublishView(
  store: OrchestratorStore,
  goal: Goal,
  humanReviewPaths: readonly string[] | null = [],
): ReturnType<typeof publishView> & { taskPullRequests?: true } {
  const v2 = store.goalWorkflow(goal.id) === "v2";
  const view = publishView(
    store.goalPublishConfig,
    remoteGoalBranch(goal),
    v2 ? null : store.goalPublishRecord(goal.id),
    store.goalAutoMerge(goal.id),
    v2 ? null : (store.goalIntegrationHead(goal.id) ?? goal.baseCommit),
  );
  if (v2)
    return {
      ...view,
      ...(goal.status === "cancelled" && { state: "cancelled" as const }),
      taskPullRequests: true as const,
    };
  if (humanReviewPaths === null)
    return {
      ...view,
      autoMerge: "off" as const,
      humanReviewDiffUnavailable: true as const,
    };
  return humanReviewPaths.length
    ? { ...view, autoMerge: "off" as const, humanReviewPaths }
    : view;
}

function goalPublishPreview(
  store: OrchestratorStore,
  goal: Goal,
  publish: ReturnType<typeof goalPublishView>,
) {
  if (
    publish.taskPullRequests ||
    !publish.enabled ||
    publish.closeDiscard ||
    goal.status === "cancelled" ||
    publish.state === "merged" ||
    publish.state === "merged-stale" ||
    (publish.prNumber &&
      publish.state !== "closed" &&
      publish.state !== "failed") ||
    !store.goalIsPublishReady(goal.id)
  )
    return null;
  const expectedHead = store.goalIntegrationHead(goal.id) ?? goal.baseCommit;
  return expectedHead ? { expectedHead } : null;
}

export function goalDiscardable(
  store: OrchestratorStore,
  goalId: string,
  binding: GoalDiscardBinding,
) {
  try {
    store.assertGoalDiscardable(goalId, binding, "operator-ui");
    return true;
  } catch (error) {
    if (error instanceof OrchestratorStoreError) return false;
    throw error;
  }
}

export function goalDiscardBinding(
  store: OrchestratorStore,
  goalId: string,
): GoalDiscardBinding | undefined {
  const goal = store.getGoal(goalId);
  if (goal?.status !== "active" || store.goalWorkflow(goal.id) === "v2") return;
  const pr = store.goalPublishRecord(goal.id)?.pr;
  if (pr?.state === "closed") {
    const binding = { expectedClosedPrNumber: pr.number };
    if (goalDiscardable(store, goal.id, binding)) return binding;
  } else if (pr?.number === undefined) {
    const binding = { withoutPr: true } as const;
    if (goalDiscardable(store, goal.id, binding)) return binding;
  }
}

function taskInstructionFailureNext(
  store: OrchestratorStore,
  taskId: string,
  code: string,
) {
  return store
    .recentTaskExecutions(taskId)
    .map(({ result }) => executionDisplay(result))
    .find((execution) => execution.code === code)?.next;
}

function taskFailureNext(
  store: OrchestratorStore,
  taskId: string | null,
  code: string | null | undefined,
  missingEnvironmentRole: InboxRow["missingEnvironmentRole"] | undefined,
  executions?: readonly ReturnType<typeof executionDisplay>[],
) {
  switch (code) {
    case "no-changes":
      return workerNoChangesReason;
    case "needs-scope":
      return workerNeedsScopeReason;
    case "env-missing":
      return environmentMissingReason(
        missingEnvironmentRole === "Verification",
      );
    case "env-update-disabled":
      return environmentUpdateDisabledReason;
    case "env-update-out-of-scope":
      return taskId
        ? environmentUpdateOutOfScopeNext(store.taskPathViolations(taskId))
        : undefined;
    case "verification-infrastructure":
      return verificationInfrastructureReason;
  }
  if (isCodexFailureCode(code)) return codexFailureActions[code];
  if (
    taskId &&
    (isInstructionLayerCode(code) ||
      code === "env-build-failed" ||
      code === "invalid-commit-subject" ||
      code === "worker-path-rules-too-large" ||
      code === "secret-test-required")
  )
    return executions
      ? executions.find((execution) => execution.code === code)?.next
      : taskInstructionFailureNext(store, taskId, code);
}

function goalNextAction(
  store: OrchestratorStore,
  goal: Goal,
  facts: GoalTurnFacts,
  turn: ReturnType<typeof operatorGoalTurn>,
  publish: ReturnType<typeof goalPublishView>,
  dependencies: GoalDependencies,
) {
  if (goal.status === "cancelled" || turn.reason.kind === "v1-history") return;
  if (turn.reason.kind === "discarding")
    return turn.reason.task
      ? { kind: "discard-task-held" as const, task: turn.reason.task }
      : undefined;
  if (facts.hostCheck)
    return { kind: "host-check" as const, proposal: facts.hostCheck };
  const { taskPullRequests } = publish;
  if (!taskPullRequests && publish.closeDiscard) return;
  if (
    !taskPullRequests &&
    (publish.state === "merged" || publish.state === "merged-stale")
  ) {
    if (goal.status !== "active") return;
    const completion = store.goalMergeCompletion(goal.id);
    if (completion) {
      try {
        store.assertGoalScheduling(goal.id);
      } catch (error) {
        if (
          !(error instanceof OrchestratorStoreError) ||
          error.code !== "integration-uncertain"
        )
          throw error;
        return { kind: "merged" as const, completion: null };
      }
    }
    return { kind: "merged" as const, completion };
  }
  const { reason } = turn;
  switch (reason.kind) {
    case "dependency-cancelled":
      return {
        kind: reason.kind,
        dependencies: dependencies
          .filter(({ status, released }) => status === "cancelled" && !released)
          .map(({ id, ref }) => ({ id, ref })),
        ...(!taskPullRequests && {
          discard: goalDiscardable(store, goal.id, { withoutPr: true }),
        }),
      };
    case "approvals":
      return reason;
    case "pr-open":
      if (facts.approvals && turn.owner !== "human")
        return { kind: "approvals" as const, count: facts.approvals };
      if (turn.owner === "ai") return;
      return {
        kind: turn.owner === "human" ? "pr-review" : "waiting-for-pr",
      } as const;
    case "pr-closed":
    case "publish-failed": {
      const republish = Boolean(goalPublishPreview(store, goal, publish));
      const pr = store.goalPublishRecord(goal.id)?.pr;
      const discard =
        pr?.state === "closed" &&
        goalDiscardable(store, goal.id, { expectedClosedPrNumber: pr.number });
      return { ...reason, republish, discard };
    }
    case "failed": {
      const task = store.getTask(reason.taskRef);
      const retryBeyondLimit =
        !taskPullRequests && task && taskRetryOverride(store, task, goal);
      const missingEnvironmentRole =
        task && reason.code === "env-missing"
          ? taskTimings(store.operatorTaskTimeline(goal.id, task.id)).get(
              task.id,
            )?.missingEnvironmentRole
          : undefined;
      const next = !taskPullRequests
        ? taskFailureNext(
            store,
            task?.id ?? null,
            reason.code,
            missingEnvironmentRole,
          )
        : undefined;
      const canChange =
        !taskPullRequests &&
        (task?.status === "failed" || task?.status === "registered") &&
        taskChangeAllowed(store, goal);
      const failedAt = task && store.taskFailedAt(task.id);
      return {
        ...reason,
        ...(next && { next }),
        task: task && {
          id: task.id,
          title: task.content.title,
          status: task.status,
          ...(!taskPullRequests && {
            retry: canRetryTask(task) ? task.retries : null,
            canWithdraw: canChange,
            canSupersede: canChange,
          }),
          ...(canChange &&
            task.status === "failed" &&
            store.taskSupersedeDraft(task.id) && {
              supersedeDraft: true as const,
            }),
          ...(failedAt && { failedAt }),
          ...(retryBeyondLimit && { retryBeyondLimit }),
        },
      };
    }
    case "not-planned":
    case "empty-decomposition":
    case "decomposing":
    case "decomposition-input-too-large":
    case "retry-decomposition":
      return reason;
    case "idle": {
      const tasks = store
        .listTasks(goal.id)
        .filter(
          ({ status }) => status !== "succeeded" && status !== "cancelled",
        )
        .map(({ id, ref }) => ({ id, ref }));
      return tasks.length
        ? { kind: "idle" as const, tasks }
        : { kind: "waiting-for-work" as const };
    }
  }
}

function goalSummary(
  store: OrchestratorStore,
  goal: Goal,
  wallTime: number | null,
  facts: GoalTurnFacts,
  caution: GoalCaution | undefined,
  dependencies: GoalDependencies,
) {
  const { id, ref, status, createdAt, content } = goal;
  const { progress } = facts;
  const publish = goalPublishView(store, goal);
  const decomposition = publish.taskPullRequests
    ? null
    : store.goalDecomposition(id);
  const decompositionResult =
    decomposition?.status === "failed" && decomposition.executionId
      ? store.getExecution(decomposition.executionId)?.result
      : undefined;
  const instructionFailure = instructionFailureDisplay(decompositionResult);
  const baseUnavailable =
    executionDisplay(decompositionResult).code === "base-unavailable";
  const turn = operatorGoalTurn(
    store,
    goal,
    facts,
    decomposition,
    dependencies,
  );
  const nextAction = goalNextAction(
    store,
    goal,
    facts,
    turn,
    publish,
    dependencies,
  );
  const discardWithoutPr =
    turn.reason.kind !== "v1-history" &&
    !publish.taskPullRequests &&
    status === "active" &&
    (turn.owner === "done" ||
      turn.reason.kind === "decomposition-input-too-large") &&
    publish.prNumber === undefined &&
    goalDiscardable(store, id, { withoutPr: true });
  const { lastTaskRef, lastTaskStatus } = facts;
  return {
    id,
    ref,
    title: content.title,
    status:
      turn.reason.kind === "discarding" ? ("discarding" as const) : status,
    ...(status === "cancelled" &&
      publish.taskPullRequests &&
      store.v2GoalDiscardRequested(id) && { discarded: true as const }),
    ...(status === "active" &&
      publish.taskPullRequests &&
      turn.reason.kind !== "discarding" && {
        v2Discard: { tasks: store.v2GoalDiscardTaskCount(id) },
      }),
    createdAt,
    decomposition: decomposition && {
      ...decomposition,
      ...(instructionFailure && { instructionFailure }),
      ...(baseUnavailable && { failureCode: "base-unavailable" as const }),
    },
    slow: caution?.first ?? null,
    slowCount: caution?.count ?? 0,
    turn,
    publish,
    ...(nextAction && { nextAction }),
    ...(discardWithoutPr && { discardWithoutPr: true as const }),
    ...(lastTaskRef &&
      lastTaskStatus && {
        lastTask: { ref: lastTaskRef, status: lastTaskStatus },
      }),
    progress,
    estimate:
      status === "active" && turn.reason.kind !== "v1-history"
        ? goalEstimate(
            progress.total - progress.done - (progress.retired ?? 0),
            wallTime,
          )
        : { remainingMs: null, basis: "current-plan" as const },
  };
}

export function operatorGoalList(
  store: OrchestratorStore,
  status?: GoalStatus,
  now = Date.now(),
) {
  return goalList(store, status, now);
}

function goalList(
  store: OrchestratorStore,
  status: GoalStatus | undefined,
  now: number,
  cautions?: ReadonlyMap<string, GoalCaution>,
) {
  const goals = store.listGoals(status, inboxLimit, true);
  if (!goals.length) return [];
  const ids = goals.map(({ id }) => id);
  const byGoal =
    cautions ??
    executionCautions(store, store.runningExecutionRows(ids), now).byGoal;
  const wallTime = meanTaskWallTime(store.succeededTaskWallTimes());
  const facts = store.goalTurnFacts(ids);
  const dependencies = store.goalDependenciesByGoal(ids);
  return goals.map((goal) =>
    goalSummary(
      store,
      goal,
      wallTime,
      facts.get(goal.id)!,
      byGoal.get(goal.id),
      dependencies.get(goal.id) ?? [],
    ),
  );
}

function taskContext(
  store: OrchestratorStore,
  goalId: string,
  now: number,
  slowByTask: ReadonlyMap<string, SlowExecution | null>,
  taskId?: string,
) {
  const timings = taskTimings(store.operatorTaskTimeline(goalId, taskId));
  const means = taskStageMeans(
    [...timings.values()]
      .filter(({ times }) => times.done !== undefined)
      .map(({ times }) => times),
  );
  return { timings, means, now, slowByTask };
}

function taskChangeAllowed(store: OrchestratorStore, goal: Goal) {
  if (store.isLegacyGoal(goal.id) || goal.status !== "active") return false;
  const publish = store.goalPublishRecord(goal.id);
  return (
    publish?.pr?.state !== "open" &&
    publish?.pr?.state !== "merged" &&
    publish?.pendingMutation?.step !== "open-pr"
  );
}

function taskSummary(
  store: OrchestratorStore,
  task: Task,
  { timings, means, now, slowByTask }: ReturnType<typeof taskContext>,
  dependencyFor?: (
    id: string,
  ) => ReturnType<OrchestratorStore["taskDependency"]>,
  waitingForGoals: readonly string[] = [],
  v2 = false,
  workflow?: ReturnType<OrchestratorStore["v2Task"]>,
) {
  const { id, ref, content, attempts, retries } = task;
  const workflowStage = workflow?.stage;
  const status = workflowStage ? v2TaskStatus[workflowStage] : task.status;
  const timing = timings.get(id);
  const stage =
    workflowStage === "check" || workflowStage === "ai-review"
      ? "review"
      : taskStage(
          status,
          workflowStage ? undefined : timing?.activeExecution,
          !workflowStage && "code" in task
            ? (task.code as string | undefined)
            : undefined,
        );
  const verification =
    (stage === "review" ||
      (((stage === "running" && !timing?.activeExecution) ||
        stage === "failed") &&
        timing?.lastStage === "review")) &&
    timing?.lastReviewMode === "verification";
  const failureStage =
    stage === "failed" ? (timing?.lastStage ?? "registered") : undefined;
  const started = timing?.times.running;
  const stageStarted =
    stage === "failed" ||
    stage === "cancelled" ||
    stage === "awaiting-host-check"
      ? undefined
      : timing?.times[stage];
  const waitingToStart = stage === "registered" || workflowStage === "plan";
  const waitingFor =
    waitingToStart && dependencyFor
      ? content.dependsOn.flatMap((id) => {
          const dependency = dependencyFor(id);
          return dependency?.status === "succeeded"
            ? []
            : [dependency?.ref ?? null];
        })
      : [];
  const retired = status === "cancelled" ? store.taskRetirement(id) : undefined;
  const supersedes = content.supersedes && store.getTask(content.supersedes);
  return {
    id,
    ref,
    title: content.title,
    status,
    stage,
    ...(v2 && { workflowVersion: "v2" as const }),
    ...(workflowStage && {
      workflowStage,
      workflowHoldReason: workflow.holdReason,
      ...(workflowStage === "ai-review" &&
        !workflow.holdReason &&
        store.workflowRead((db) =>
          store.v2CarriedReviewPending(db, workflow),
        ) && {
          workflowCarryPending: true as const,
        }),
      ...(workflow.holdReason &&
        store.v2HoldOwnedByAi(id) && { workflowHoldOwner: "ai" as const }),
    }),
    ...(retired && { retired }),
    ...(supersedes && {
      supersedes: { id: supersedes.id, ref: supersedes.ref },
    }),
    slow: slowByTask.get(id) ?? null,
    ...(verification && { verification: true as const }),
    ...(failureStage && { failureStage }),
    ...(status === "succeeded" && {
      completionNote: workflow?.prNumber
        ? ("マージ" as const)
        : ("コミットのみ" as const),
    }),
    retries,
    ...(waitingFor.length ? { waitingFor } : {}),
    ...(waitingToStart && waitingForGoals.length > 0 && { waitingForGoals }),
    attempt: {
      current: attempts,
      max:
        (retries + 1) *
        (Math.min(content.budgets.maxRetries, MAX_REVISIONS) + 1),
    },
    elapsedMs:
      started === undefined
        ? 0
        : Math.max(0, (timing?.endedAt ?? now) - started),
    estimate: taskEstimate(
      stage,
      stageStarted === undefined ? 0 : Math.max(0, now - stageStarted),
      means,
    ),
  };
}

const v2TaskStatus = {
  plan: "running",
  implement: "running",
  check: "running",
  "ai-review": "running",
  "human-review": "awaiting-integration",
  "merge-queue": "awaiting-integration",
  done: "succeeded",
  withdrawn: "cancelled",
} as const;

function taskSummaries(
  store: OrchestratorStore,
  goal: Goal,
  context: ReturnType<typeof taskContext>,
  dependencies = store.goalDependencies(goal.id),
) {
  const tasks = store.listTasks(goal.id, inboxLimit);
  const v2 = store.goalWorkflow(goal.id) === "v2";
  const waitingForGoals = waitingGoalDependencies(goal, dependencies).map(
    ({ ref }) => ref,
  );
  return tasks.map((task) =>
    taskSummary(
      store,
      task,
      context,
      (id) => store.taskDependency(goal.id, id),
      waitingForGoals,
      v2,
      v2 ? store.v2Task(task.id) : undefined,
    ),
  );
}

function lastPlannerRejection(store: OrchestratorStore, goalId: string) {
  return store.workflowRead((db) =>
    db
      .query<{
        at: string;
        reason: string;
        field: string | null;
        rule: string | null;
      }>(
        `SELECT at, json_extract(data, '$.reason') AS reason,
              json_extract(data, '$.field') AS field, json_extract(data, '$.rule') AS rule
       FROM events WHERE subject_kind = 'goal' AND subject_id = ?
         AND kind = 'goal.planner-rejected' ORDER BY rowid DESC LIMIT 1`,
      )
      .get(goalId),
  );
}

/** A v2 Goal hold waits for the Operator, so the Planner is not replanning. */
function v2GoalHeld(store: OrchestratorStore, goalId: string) {
  return store.workflowRead(
    (db) =>
      Boolean(goalBoundaryHoldRecord(db, goalId)?.reason) ||
      db
        .query<{ kind: string }>(
          `SELECT kind FROM events WHERE subject_kind = 'goal' AND subject_id = ?
             AND kind IN ('goal.v2-held', 'goal.planner-settled', 'goal.note-human-edited', 'goal.boundary-hold-cleared')
           ORDER BY rowid DESC LIMIT 1`,
        )
        .get(goalId)?.kind === "goal.v2-held",
  );
}

/**
 * The last rejection while it still explains the Goal: the Goal is held on
 * a schema rejection, or no planner turn has settled since the rejection.
 */
function currentPlannerRejection(store: OrchestratorStore, goalId: string) {
  const rejection = lastPlannerRejection(store, goalId);
  if (!rejection) return null;
  const current = store.workflowRead((db) =>
    db
      .query<{ current: 0 | 1 }>(
        `WITH rejected AS (
           SELECT max(rowid) AS rowid FROM events WHERE subject_kind = 'goal'
             AND subject_id = ?1 AND kind = 'goal.planner-rejected'
         ), latest AS (
           SELECT kind, json_extract(data, '$.reason') AS reason FROM events
           WHERE subject_kind = 'goal' AND subject_id = ?1
             AND kind IN ('goal.v2-held', 'goal.planner-settled', 'goal.note-human-edited', 'goal.boundary-hold-cleared')
           ORDER BY rowid DESC LIMIT 1
         )
         SELECT (
           EXISTS (SELECT 1 FROM latest WHERE kind = 'goal.v2-held'
             AND reason IN ('invalid-answer', 'invalid-json'))
           OR NOT EXISTS (SELECT 1 FROM events, rejected WHERE subject_kind = 'goal'
             AND subject_id = ?1 AND kind = 'goal.planner-settled'
             AND events.rowid > rejected.rowid)
         ) AS current`,
      )
      .get(goalId),
  );
  return current?.current ? rejection : null;
}

export function operatorGoal(
  store: OrchestratorStore,
  key: string,
  now = Date.now(),
) {
  const goal = store.getGoal(key);
  if (!goal) return null;
  const { id } = goal;
  const { byGoal, byTask } = executionCautions(
    store,
    store.runningExecutionRows([id]),
    now,
  );
  const { description, acceptance, policies, scope } = goal.content;
  const dependencies = store.goalDependencies(id);
  const summary = goalSummary(
    store,
    goal,
    meanTaskWallTime(store.succeededTaskWallTimes()),
    store.goalTurnFacts([id]).get(id)!,
    byGoal.get(id),
    dependencies,
  );
  const mergeCompletion =
    summary.nextAction?.kind === "merged"
      ? summary.nextAction.completion
      : null;
  const pr = summary.publish.taskPullRequests
    ? undefined
    : store.goalPublishRecord(id)?.pr;
  const paths = summary.publish.taskPullRequests
    ? []
    : store.goalReviewPathsIfAvailable(id, pr);
  const publishPreview = store.isLegacyGoal(id)
    ? undefined
    : goalPublishPreview(store, goal, summary.publish);
  function effectivePolicy(gate: RuleGate) {
    return policyDisplay(
      store.effectivePolicy(gate, { goalId: id }),
      policies?.[gate],
      "goal",
    );
  }
  const blocked = store.blockedHostCheck();
  const blockedTask = blocked && store.getTask(blocked.taskId);
  const rejection =
    summary.status === "active" && store.goalWorkflow(id) === "v2"
      ? currentPlannerRejection(store, id)
      : null;
  return {
    ...summary,
    publish: goalPublishView(store, goal, paths),
    ...(publishPreview && { publishPreview }),
    ...(pr && { prState: pr.state }),
    ...(pr?.state === "open" &&
      !store.isLegacyGoal(id) && { prActions: store.goalPrActions(id, paths) }),
    ...(mergeCompletion && { mergeCompletion }),
    description,
    acceptance,
    scope,
    ...(dependencies.length && {
      dependencies: dependencies.map((dependency) => ({
        ...dependency,
        title: escapeTerminalControls(dependency.title),
      })),
    }),
    budgets: scope.budgets,
    baseCommit: goal.baseCommit,
    branch: goalBranch(id),
    policyOverrides: store.goalPolicyOverrides(id),
    effectivePolicies: {
      "task-registration": effectivePolicy("task-registration"),
      integration: effectivePolicy("integration"),
    },
    autoMergeConfirmations: store.goalAutoMergeConfirmations(id),
    tasks: taskSummaries(
      store,
      goal,
      taskContext(store, id, now, byTask),
      dependencies,
    ),
    ...(blocked && blockedTask && blockedTask.goalId === id
      ? {
          hostCheckBlock: {
            taskId: blockedTask.id,
            taskRef: blockedTask.ref,
            status: blocked.status,
          },
        }
      : {}),
    ...(rejection && { lastPlannerRejection: rejection }),
    timeline: store.operatorGoalTimeline(id),
  };
}

function policyDisplay(
  effective: EffectivePolicy,
  policy: Policy | undefined,
  source: "goal" | "task",
) {
  return {
    ...effective,
    ...(policy !== undefined &&
      policy !== effective.policy && {
        supersededProposal: { source, policy },
      }),
  };
}

export function operatorTaskList(
  store: OrchestratorStore,
  goalId: string,
  now = Date.now(),
) {
  const goal = store.getGoal(goalId);
  if (!goal) return null;
  const { byTask } = executionCautions(
    store,
    store.runningExecutionRows([goal.id]),
    now,
  );
  return taskSummaries(store, goal, taskContext(store, goal.id, now, byTask));
}

export function operatorTask(
  store: OrchestratorStore,
  key: string,
  now = Date.now(),
) {
  const task = store.getTask(key);
  if (!task) return null;
  const {
    id,
    goalId,
    content: {
      description,
      acceptance,
      actor,
      paths,
      budgets,
      category,
      environment,
    },
  } = task;
  const { byTask } = executionCautions(
    store,
    store.runningExecutionRows([goalId], id),
    now,
  );
  const context = taskContext(store, goalId, now, byTask, id);
  const v2 = store.goalWorkflow(goalId) === "v2";
  const historical = store.isLegacyGoal(goalId);
  const timing = context.timings.get(id);
  const rejectedPaths = failureHasPaths(timing?.failureCode)
    ? store.taskPathViolations(id)
    : undefined;
  const usage = store.taskUsage(id);
  const packageDiff = store.taskPackageDiff(id);
  const executions = store
    .recentTaskExecutions(id)
    .map(({ result, ...execution }) => {
      const { next, ...display } = executionDisplay(result);
      const legacyGuidance =
        historical ||
        (v2 &&
          (display.code === "needs-scope" || display.code === "no-changes"));
      return {
        ...execution,
        ...display,
        ...(next !== undefined && !legacyGuidance && { next }),
      };
    });
  const failureNext =
    !v2 && !historical && task.status === "failed"
      ? taskFailureNext(
          store,
          id,
          timing?.failureCode,
          timing?.missingEnvironmentRole,
          executions,
        )
      : undefined;
  const origin = category
    ? store.getProposal(task.proposalId)?.source
    : undefined;
  const plannerCategory =
    origin?.kind === "actor" && origin.actor === "Planner"
      ? category
      : undefined;
  const goal = store.getGoal(goalId)!;
  const waitingForGoals =
    task.status === "registered"
      ? waitingGoalDependencies(goal, store.goalDependencies(goalId)).map(
          ({ ref }) => ref,
        )
      : [];
  const pr = v2 ? undefined : store.goalPublishRecord(goalId)?.pr;
  const taskIntegrationProposal = task.content.policies?.integration;
  const retryBeyondLimit =
    !v2 && !historical && taskRetryOverride(store, task, goal);
  const workflow = store.v2TaskOperatorView(id);
  const outsideGoalPaths = workflow
    ? paths
        .filter((path) => !allowsPath(goal.content.scope.paths, path))
        .map(escapeTerminalControls)
    : [];
  const canChange =
    !v2 &&
    (task.status === "registered" || task.status === "failed") &&
    taskChangeAllowed(store, goal);
  return {
    ...taskSummary(
      store,
      task,
      context,
      undefined,
      waitingForGoals,
      v2,
      workflow,
    ),
    goalId,
    goalRef: goal.ref,
    ...(workflow && { workflow }),
    ...(!v2 &&
      !historical && {
        canRetry: canRetryTask(task) && goal.status !== "cancelled",
        canWithdraw: canChange,
        canSupersede: canChange,
      }),
    ...(!historical &&
      actor === "Researcher" &&
      task.status === "registered" &&
      goal.status === "active" && { attention: researcherUnavailable }),
    ...(retryBeyondLimit && { retryBeyondLimit }),
    ...(pr && { pullRequest: { prNumber: pr.number, prUrl: pr.url } }),
    description,
    acceptance,
    actor,
    ...(plannerCategory && { category: plannerCategory }),
    ...(environment && { environment }),
    ...(packageDiff && { packageDiff }),
    paths,
    ...(outsideGoalPaths.length > 0 && { outsideGoalPaths }),
    budgets,
    integrationPolicy: store.taskPolicyOverride(id),
    effectiveIntegrationPolicy: policyDisplay(
      store.effectivePolicy("integration", { taskId: id }),
      taskIntegrationProposal ?? goal.content.policies?.integration,
      taskIntegrationProposal === undefined ? "goal" : "task",
    ),
    tokensUsed: usage.tokens,
    tokensIncomplete: usage.usage === "unavailable",
    executions,
    ...(task.status !== "failed" &&
      timing?.integrationNotice && {
        integrationNotice: timing.integrationNotice,
      }),
    ...(task.status === "failed" && {
      failure: {
        code: timing?.failureCode ?? "unknown",
        stage: timing?.lastStage ?? "registered",
        ...(failureNext && { next: failureNext }),
        ...(rejectedPaths && { rejectedPaths }),
      },
    }),
    events: store
      .listEvents({ subjectId: id, limit: 10 })
      .map(({ kind, at }) => ({ kind, at })),
  };
}

export type VerificationRound = {
  round: number;
  verdict: "pass" | "revise" | "concern";
  failure?: "infrastructure" | "no-result";
  runtimeCode?: string;
  timedOut?: true;
  totalDurationMs?: number;
  candidate?: string;
  note?: string;
  cleanupFailedSandboxId?: string;
  steps?: readonly VerificationStepResult[];
  failedStep?: string;
};

const verificationRoundLimit = 8;

async function readScreenedNote(
  journal: IntegrationJournal,
  digest: string | undefined,
  scan: CredentialScanner,
  noteLimit: number,
  displayLimit = noteLimit,
): Promise<string | undefined> {
  if (!digest) return;
  try {
    const bytes = await journal.readNote(digest, noteLimit);
    const note = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (bytes.length <= displayLimit) {
      await scan(note, JSON.stringify(note));
      return note;
    }
    // Keep the end of the tail and start on a UTF-8 boundary.
    let start = bytes.length - displayLimit;
    while ((bytes[start]! & 0xc0) === 0x80) start++;
    const tail = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(start),
    );
    // Truncation can introduce a match for an anchored credential pattern.
    await scan(note, JSON.stringify(note), tail, JSON.stringify(tail));
    return tail;
  } catch {
    // A missing or withheld diagnostic leaves the Task detail available.
  }
}

export async function screenPathViolations(
  paths: PathViolation[] | undefined,
  scan = builtInCredentialScanner,
): Promise<PathViolation[] | undefined> {
  if (!paths?.length) return;
  try {
    await scan(JSON.stringify(paths), ...paths.map(({ path }) => path));
    return paths;
  } catch {
    // Keep the failure reason visible when paths are withheld.
  }
}

export async function readTaskExecutorFailure(
  directory: string,
  { id, retries, status }: Pick<Task, "id" | "retries" | "status">,
  scan = builtInCredentialScanner,
): Promise<ExecutorFailure | undefined> {
  if (status !== "failed") return;
  const journal = taskJournal(directory, id, retries);
  const events = await journal.read().catch(() => []);
  const latest = events.findLast(
    (event) =>
      (event.kind === "denied" &&
        (isExecutorFailureReason(event.reason) || event.reason === "worker")) ||
      event.kind === "revision.requested" ||
      event.kind === "candidate.created" ||
      event.kind === "candidate.message-rejected" ||
      event.kind === "candidate.failed",
  );
  if (latest?.kind !== "denied" || !isExecutorFailureReason(latest.reason))
    return;
  const [report, paths] = await Promise.all([
    readScreenedNote(journal, latest.notes, scan, EXECUTOR_REPORT_LIMIT_BYTES),
    readScreenedNote(
      journal,
      latest.paths,
      scan,
      EXECUTOR_PATHS_NOTE_LIMIT_BYTES,
    ),
  ]);
  let rejectedPaths: ExecutorFailure["rejectedPaths"];
  if (paths) {
    try {
      rejectedPaths = await screenPathViolations(
        readPathViolations(JSON.parse(paths)),
        scan,
      );
    } catch {
      // The reason remains available without a usable paths note.
    }
  }
  return {
    reason: latest.reason,
    ...(report && { report }),
    ...(rejectedPaths && { rejectedPaths }),
  };
}

export async function readTaskVerificationNote(
  directory: string,
  { id, retries }: Pick<Task, "id" | "retries">,
  scan = builtInCredentialScanner,
): Promise<string | undefined> {
  const journal = taskJournal(directory, id, retries);
  try {
    const latest = (await journal.read()).findLast(
      (event) => event.kind === "verification.finished",
    );
    if (latest && latest.review !== "pass")
      return readScreenedNote(
        journal,
        latest.notes,
        scan,
        VERIFICATION_NOTE_LIMIT_BYTES,
      );
  } catch {
    // A missing or unreadable journal leaves the Task detail available.
  }
}

async function readVerificationHistory(
  directory: string,
  { id, retries }: Pick<Task, "id" | "retries">,
  scan = builtInCredentialScanner,
) {
  const results: {
    journal: IntegrationJournal;
    notes: string | undefined;
    steps: readonly VerificationStepResult[] | undefined;
    failedStep: string | undefined;
    retry: number;
    at: string;
    round: VerificationRound;
  }[] = [];
  for (let retry = 0; retry <= retries; retry++) {
    const journal = taskJournal(directory, id, retry);
    const events = await journal.read().catch(() => []);
    for (const [index, finished] of events.entries()) {
      if (finished.kind !== "verification.finished") continue;
      const authorized = events[index - 1];
      const pin =
        authorized?.kind === "verification.authorized" &&
        authorized.digest === finished.digest
          ? authorized
          : undefined;
      const totalDurationMs =
        pin && Date.parse(finished.at) - Date.parse(pin.at);
      results.push({
        journal,
        notes: finished.notes,
        steps: finished.steps,
        failedStep: finished.failedStep,
        retry,
        at: finished.at,
        round: {
          round: results.length + 1,
          verdict:
            finished.review === "pass" || finished.review === "revise"
              ? finished.review
              : "concern",
          ...(finished.failure === "timed-out" && { timedOut: true }),
          ...(finished.failure === "infrastructure"
            ? { failure: "infrastructure" as const }
            : finished.review === "concern" &&
                finished.failure === undefined &&
                !finished.failedStep
              ? { failure: "no-result" as const }
              : {}),
          ...(finished.runtimeCode && { runtimeCode: finished.runtimeCode }),
          ...(finished.cleanupFailedSandboxId && {
            cleanupFailedSandboxId: finished.cleanupFailedSandboxId,
          }),
          ...(pin && { candidate: pin.candidate.slice(0, 12) }),
          ...(totalDurationMs !== undefined &&
            totalDurationMs >= 0 && {
              totalDurationMs,
            }),
        },
      });
    }
  }
  const verificationRounds = await Promise.all(
    results
      .slice(-verificationRoundLimit)
      .reverse()
      .map(async ({ journal, notes, round, steps, failedStep }) => {
        const note = await readScreenedNote(
          journal,
          notes,
          scan,
          VERIFICATION_NOTE_LIMIT_BYTES,
          VERIFICATION_TAIL_LIMIT,
        );
        const displaySteps = steps && displayVerificationSteps(steps);
        const visible =
          displaySteps &&
          (
            await proposalCredentialCheck(scan)([
              strictSources({ steps, displaySteps, failedStep }),
            ])
          ).every(credentialScanClean);
        return {
          ...round,
          ...(note && { note }),
          ...(visible && {
            steps: displaySteps,
            ...(failedStep && { failedStep }),
          }),
        };
      }),
  );
  const latest = results.at(-1);
  const verificationNote =
    latest?.retry === retries && latest.round.verdict !== "pass"
      ? await readScreenedNote(
          latest.journal,
          latest.notes,
          scan,
          VERIFICATION_NOTE_LIMIT_BYTES,
        )
      : undefined;
  return {
    verificationRounds,
    ...(verificationNote && { verificationNote }),
    verificationTimeline: results
      .slice(-verificationRoundLimit)
      .map(({ retry, at, round }) => ({
        attempt: retry + 1,
        at,
        round: round.round,
      })),
  };
}

type ActorFailureDisplay = ActorFailure & { label: string };

const actorFailureLabels: Record<ActorFailure["class"], string> = {
  "usage-limit": "利用上限",
  "rate-limited": "リクエスト制限",
  overloaded: "混雑",
  auth: "認証",
  "prompt-too-long": "入力が長すぎる",
  "max-turns": "ターン数の上限",
  timeout: "時間切れ",
  "exit-nonzero": "異常終了",
  unknown: "原因不明",
};

function taskActorFailureExecution(
  store: OrchestratorStore,
  taskId: string,
  executionId: string | undefined,
) {
  const execution = executionId ? store.getExecution(executionId) : null;
  return execution?.taskId === taskId ? execution : undefined;
}

function actorFailureDisplay(
  execution: ReturnType<typeof taskActorFailureExecution>,
  failure?: ActorFailure,
): ActorFailureDisplay | undefined {
  if (!failure || !execution) return;
  const role =
    execution.mode === "verification" ? "Verification" : execution.actor;
  return {
    ...failure,
    label: `${role} の実行に失敗（${actorFailureLabels[failure.class]}）`,
  };
}

export async function screenTaskDiagnosis(
  diagnosis: NonNullable<
    ReturnType<OrchestratorStore["v2TaskOperatorView"]>
  >["diagnosis"],
  scan?: CredentialScanner,
) {
  if (!diagnosis?.diagnosis) return diagnosis;
  try {
    await checkWorkplaceText(scan, ...strictSources(diagnosis.diagnosis));
    return diagnosis;
  } catch {
    return { decision: diagnosis.decision };
  }
}

async function readHeldCheckRun(
  store: OrchestratorStore,
  taskId: string,
  commit: string | null,
  hold: string | null,
  stage: string | null,
  scan?: CredentialScanner,
) {
  if (
    !commit ||
    stage !== "check" ||
    !(
      hold === "check-command-not-found" ||
      hold === "stage-retry-limit" ||
      hold === "verification-infrastructure" ||
      hold?.startsWith("env-")
    )
  )
    return;
  const code =
    hold === "check-command-not-found"
      ? "command-not-found"
      : hold.startsWith("env-")
        ? "env-unavailable"
        : null;
  const row = store.workflowRead((db) =>
    db
      .query<{ name: string; result: string }>(
        `SELECT check_name AS name, result_json AS result FROM check_runs
       WHERE task_id = ? AND commit_oid = ? AND mode = 'gate'
         AND status IN ('error', 'interrupted', 'timed-out') AND result_json IS NOT NULL
         AND (?3 IS NULL OR json_extract(result_json, '$.code') = ?3)
       ORDER BY rowid DESC LIMIT 1`,
      )
      .get(taskId, commit, code),
  );
  if (!row) return;
  const {
    code: resultCode,
    exitCode,
    environmentFailure,
    lastLines,
  } = JSON.parse(row.result) as Partial<CheckRun["result"]>;
  const run = {
    name: row.name,
    ...(resultCode && { code: resultCode }),
    ...(exitCode !== undefined && { exitCode }),
    ...(environmentFailure && { environmentFailure }),
  };
  if (!lastLines?.length) return run;
  try {
    await checkWorkplaceText(scan, ...strictSources(lastLines));
    return { ...run, lastLines };
  } catch {
    return run;
  }
}

export async function readOperatorTask(
  store: OrchestratorStore,
  directory: string,
  key: string,
  scan?: CredentialScanner,
) {
  const task = operatorTask(store, key);
  if (!task) return null;
  const heldCheckRun = await readHeldCheckRun(
    store,
    task.id,
    task.workflow?.candidateCommit ?? null,
    task.workflow?.holdReason ?? null,
    task.workflow?.stage ?? null,
    scan,
  );
  const { failure, ...detail } = task;
  const question = detail.workflow?.question;
  const questionReviewPaths = scopeAskHumanReviewPaths(store, question?.card);
  const tier = detail.workflow?.reviewTier;
  if (tier) {
    try {
      await checkWorkplaceText(scan, ...tier.paths);
      tier.paths = tier.paths.map(escapeTerminalControls);
    } catch {
      tier.paths = [];
    }
  }
  const merge = detail.workflow?.merge;
  if (merge && detail.workflow) {
    const { humanReviewPaths, protectedPaths, reviewDigest, ...summary } =
      merge;
    try {
      await checkWorkplaceText(
        scan,
        ...strictSources({ humanReviewPaths, protectedPaths }),
      );
      detail.workflow.merge = {
        ...summary,
        ...(reviewDigest && { reviewDigest }),
        ...(humanReviewPaths && {
          humanReviewPaths: humanReviewPaths.map(escapeTerminalControls),
        }),
        ...(protectedPaths && {
          protectedPaths: protectedPaths.map(escapeTerminalControls),
        }),
      };
    } catch {
      detail.workflow.merge = summary;
    }
  }
  if (detail.workflow?.diagnosis) {
    const diagnosis = await screenTaskDiagnosis(
      detail.workflow.diagnosis,
      scan,
    );
    if (diagnosis) detail.workflow.diagnosis = diagnosis;
  }
  const failureExecution = failure
    ? taskActorFailureExecution(
        store,
        task.id,
        store.taskFailureExecutionId(task.id),
      )
    : undefined;
  const executorDiagnostic:
    ExecutorFailure | Promise<ExecutorFailure | undefined> =
    failure?.code === "no-changes" || failure?.code === "needs-scope"
      ? { reason: "no-changes" }
      : readTaskExecutorFailure(directory, task, scan);
  const [
    verification,
    executorFailure,
    reviewFindings,
    workerNote,
    scopeRequest,
    actorFailure,
  ] = await Promise.all([
    readVerificationHistory(directory, task, scan),
    executorDiagnostic,
    failure?.code === "review-concern"
      ? readReviewFindings(store, task.id, scan)
      : undefined,
    failure?.code === "no-changes"
      ? readWorkerNote(directory, task, scan)
      : undefined,
    readScopeRequest(directory, task, scan),
    readActorFailure(failureExecution?.result, scan, true).then((failure) =>
      actorFailureDisplay(failureExecution, failure),
    ),
  ]);
  let humanReviewPaths: readonly string[] | undefined;
  if (scopeRequest) {
    try {
      humanReviewPaths = store
        .taskScopeRequest(task.id)
        ?.humanReviewPaths?.filter((path) => scopeRequest.paths.includes(path));
    } catch {
      // Task detail remains available when audit context cannot be read.
    }
  }
  let guestOutput: Awaited<ReturnType<typeof guestOutputForOperator>>;
  if (failure?.code.startsWith("env-"))
    try {
      guestOutput = await guestOutputForOperator(
        directory,
        store.taskGuestOutput(task.id),
        scan,
      );
    } catch {
      // Task detail remains available without the log.
    }
  const rejectedPaths =
    executorFailure?.reason === "path-violation"
      ? executorFailure.rejectedPaths
      : await screenPathViolations(failure?.rejectedPaths, scan);
  if (failure) {
    delete failure.rejectedPaths;
    if (rejectedPaths) failure.rejectedPaths = rejectedPaths;
  }
  const hostChecks = store.hostCheckResults(task.id).map((check) => ({
    ...check,
    tail: escapeMultilineText(check.tail),
  }));
  // Leave room in the operator response for the rest of Task detail.
  let carryOverPathBytes = 512 * 1024;
  const hostCheckCarryOvers = store
    .hostCheckCarryOverEvents(task.id)
    .map((event) => {
      const { shown, omitted } = hostCheckPathPreview(
        event.changedPaths,
        carryOverPathBytes,
      );
      carryOverPathBytes -= Buffer.byteLength(JSON.stringify(shown));
      return {
        ...event,
        changedPaths: shown,
        ...(omitted > 0 && { truncated: true as const }),
      };
    });
  const runningHostCheck = store.runningHostCheck(task.id);
  const hostCheckJob = store.blockedHostCheck();
  const retryHistory = store
    .taskRetryHistory(task.id)
    .map(({ note, ...retry }) => ({
      ...retry,
      note:
        note === null
          ? null
          : escapeMultilineText(note.replaceAll("\t", "    ")),
    }));
  let supersedeDraft =
    detail.workflowVersion === "v2" || store.isLegacyGoal(task.goalId)
      ? undefined
      : store.taskSupersedeDraft(task.id);
  let conciergeRefusal: ConciergeRefusalReason | undefined;
  try {
    if (supersedeDraft && store.conciergeActionsEnabled("recovery"))
      conciergeRefusal = store.conciergeDraftRefusal(task.id);
  } catch {
    // The draft stays readable without the Concierge's view of it.
  }
  if (supersedeDraft) {
    try {
      await checkWorkplaceText(scan, ...strictSources(supersedeDraft));
    } catch {
      supersedeDraft = undefined;
    }
  }
  const { baseMainCommit, candidateCommit, candidateDigest } =
    detail.workflow ?? {};
  const rawGrants =
    detail.workflowVersion === "v2"
      ? baseMainCommit && candidateCommit && candidateDigest
        ? store.taskScopeGrants(task.id, {
            base: baseMainCommit,
            candidate: candidateCommit,
            digest: candidateDigest,
          })
        : []
      : store.taskScopeGrants(task.id);
  const { shown: shownGrantPaths, omitted: scopeGrantsOmitted } =
    hostCheckPathPreview(rawGrants.map(({ path }) => path));
  const scopeGrants = rawGrants
    .slice(0, shownGrantPaths.length)
    .map(({ path, categories }) => ({
      path: escapeTerminalControls(path),
      categories,
    }));
  if (scopeGrants.length) {
    try {
      await checkWorkplaceText(
        scan,
        ...strictSources(rawGrants.slice(0, shownGrantPaths.length)),
        ...strictSources(scopeGrants),
      );
    } catch {
      scopeGrants.length = 0;
    }
  }
  const outsideTask =
    detail.workflow &&
    hostCheckPathPreview(
      rawGrants
        .map(({ path }) => path)
        .filter((path) => !allowsPath(task.paths, path)),
    );
  let outsideTaskPaths: string[] | undefined;
  if (outsideTask && outsideTask.shown.length) {
    try {
      const paths = outsideTask.shown.map(escapeTerminalControls);
      await checkWorkplaceText(scan, ...outsideTask.shown, ...paths);
      outsideTaskPaths = paths;
    } catch {
      // Keep the Task readable without candidate paths that fail screening.
    }
  }
  const { verificationTimeline, ...verificationDetail } = verification;
  const timeline = await readTaskTimeline(store, directory, {
    id: task.id,
    status: task.status,
    ...(task.supersedes && { supersedesRef: task.supersedes.ref }),
    ...(task.retired?.kind === "superseded" && {
      replacementRef: task.retired.replacement.ref,
    }),
    ...(task.environment && {
      updatePackages: task.environment.update.packages,
    }),
    verification: verificationTimeline,
    retryNotes: new Set(
      retryHistory
        .filter(({ note }) => note !== null)
        .map(({ attempt }) => attempt),
    ),
    scan,
  });
  return {
    ...detail,
    ...(detail.workflow &&
      question &&
      questionReviewPaths && {
        workflow: {
          ...detail.workflow,
          question: { ...question, humanReviewPaths: questionReviewPaths },
        },
      }),
    ...(heldCheckRun && { heldCheckRun }),
    retryHistory,
    timeline,
    ...(scopeGrants.length && { scopeGrants, scopeGrantsOmitted }),
    ...(outsideTask &&
      outsideTaskPaths && {
        outsideTaskPaths,
        outsideTaskPathsOmitted: outsideTask.omitted,
      }),
    ...(supersedeDraft && {
      supersedeDraft: {
        ...supersedeDraft,
        ...(conciergeRefusal && { conciergeRefusal }),
      },
    }),
    ...(failure && {
      failure: {
        ...failure,
        ...(actorFailure && { actorFailure }),
        ...(reviewFindings !== undefined && { reviewFindings }),
        ...(workerNote !== undefined && { workerNote }),
        ...(guestOutput && { guestOutput }),
        ...(scopeRequest && {
          scopeRequest: {
            ...scopeRequest,
            ...(humanReviewPaths && { humanReviewPaths }),
          },
        }),
      },
    }),
    ...verificationDetail,
    ...(executorFailure && { executorFailure }),
    ...(hostChecks.length && { hostChecks }),
    ...(hostCheckCarryOvers.length && { hostCheckCarryOvers }),
    ...(runningHostCheck && { runningHostCheck }),
    ...(hostCheckJob && { hostCheckJob }),
  };
}

type StoredPlannerAsk = NonNullable<
  ReturnType<OrchestratorStore["v2GoalPlannerAsk"]>
>;
export type PlannerAsk =
  | (Pick<
      Extract<StoredPlannerAsk, { status: "available" }>,
      | "text"
      | "invocationId"
      | "holdEventId"
      | "noteVersion"
      | "structured"
      | "criteria"
    > & { humanReviewPaths?: readonly string[] })
  | typeof withheldField
  | { unavailable: true };

export async function screenPlannerAsk(
  store: OrchestratorStore,
  ask: StoredPlannerAsk,
  scan?: CredentialScanner,
): Promise<PlannerAsk> {
  if (ask.status === "unavailable") return { unavailable: true };
  const { text, invocationId, holdEventId, noteVersion, structured, criteria } =
    ask;
  const humanReviewPaths = scopeAskHumanReviewPaths(store, structured?.card);
  const field = {
    text,
    invocationId,
    holdEventId,
    noteVersion,
    ...(structured && { structured, criteria }),
    ...(humanReviewPaths && { humanReviewPaths }),
  };
  try {
    await checkWorkplaceText(scan, ...strictSources(field));
    return field;
  } catch {
    return withheldField;
  }
}

function scopeAskHumanReviewPaths(
  store: OrchestratorStore,
  card: DecisionAskCard | undefined,
) {
  if (card?.type !== "scope-add" || !card.paths) return;
  const paths = [...new Set(store.matchHumanReviewPaths(card.paths))];
  return paths.length ? paths : undefined;
}

function problemSummaries(store: OrchestratorStore, includeResolved: boolean) {
  return operatorProblemRows(store, includeResolved).map(
    ({ resolved: _resolved, ...problem }) => problem,
  );
}

type LegacyWorkflowProblem = {
  kind: "legacy-records-on-v2";
  workflowVersion: "v2";
  goalId: string;
  goalRef: string;
  ref: string;
  at: string;
  taskId: null;
  taskRef: null;
  title: "";
  detail: typeof legacyRecordsOnV2Message;
  executionId?: never;
  expectedRetries?: never;
  goalDiscardable?: never;
};

function legacyWorkflowProblems(
  store: OrchestratorStore,
): LegacyWorkflowProblem[] {
  let records: ReturnType<typeof v2GoalsWithLegacyRecords>;
  try {
    records = store.workflowRead((db) =>
      db.transaction(() => v2GoalsWithLegacyRecords(db, true)).deferred(),
    );
  } catch {
    console.warn("v2 の Goal の旧記録を読み取れませんでした。");
    return [];
  }
  if (records.dropped)
    console.warn(`形の合わない旧記録を ${records.dropped} 件省略しました。`);
  return records.rows.map(({ id, ref, at }) => ({
    kind: "legacy-records-on-v2",
    workflowVersion: "v2",
    goalId: id,
    goalRef: ref,
    ref,
    at,
    taskId: null,
    taskRef: null,
    title: "",
    detail: legacyRecordsOnV2Message,
  }));
}

export function operatorProblems(
  store: OrchestratorStore,
  includeResolved = false,
) {
  return limitProblems([
    ...problemSummaries(store, includeResolved),
    ...legacyWorkflowProblems(store),
  ]);
}

type ProblemSummary = ReturnType<typeof operatorProblems>[number];
type ProblemFailure = Extract<ProblemSummary, { code: string }>;
type OperatorProblem =
  | Exclude<ProblemSummary, ProblemFailure>
  | (ProblemFailure & {
      actorFailure?: ActorFailureDisplay;
      reviewFindings?: ReviewFindings;
      workerNote?: ReviewFindings;
      plannerAsk?: PlannerAsk;
      holdInboxId?: string;
      cleanupFailedSandboxIds?: string[];
    });

export function v2HoldGuidance(
  kind: "task-v2-held" | "goal-v2-held",
  code: string | null,
  stage?: string | null,
): string | undefined {
  if (kind === "goal-v2-held") {
    if (code === "invalid-answer" || code === "invalid-json")
      return "Planner の答えがスキーマに合いませんでした。goal.get と problem.list で理由（goal.planner-rejected の field と rule）を確かめ、計画し直すには Goal ノートを編集してください（goal.editNote。編集が次の計画のきっかけになります）。";
    return undefined;
  }
  switch (code) {
    case "check-command-not-found":
      return "Check のコマンドが VM で見つかりませんでした（終了コード 126/127）。Check の最後の出力（task.get の Check 実行）を見て、依存の環境（environment 設定、bun.lock）か Check の argv を直してから再開してください。同じ候補のままの再開は同じ失敗を繰り返します。";
    case "stage-retry-limit":
      return stage === "check"
        ? v2CheckInfrastructureGuidance
        : "この段階の自動の再試行を使い切りました。task.get の段階と失敗の理由（retryHistory と診断）を確かめ、原因を直してから再開してください。";
    case "verification-infrastructure":
      return v2CheckInfrastructureGuidance;
    case "env-missing":
    case "env-build-failed":
    case "env-fetch-failed":
      return "依存の環境を用意できませんでした。environment 設定（autoBuild、キャッシュ）を確かめてから再開してください。";
    case "env-update-disabled":
      return "依存の更新が設定で許されていません。依存を更新するなら、非公開の設定で environment.enabled と environment.autoBuild を有効にしてから再開してください。";
    case "env-update-out-of-scope":
      return "依存の更新が Task のパスの外のファイルを変えます。Task 詳細で対象のファイルと保留理由を確認してください。";
  }
  if (code?.startsWith("env-"))
    return `依存の環境の問題で停止しました（${code}）。environment 設定とキャッシュを確かめてから再開してください。`;
}

const v2CheckInfrastructureGuidance =
  "検証の基盤の失敗が続きました。Check 実行の結果（code と最後の出力）を確かめ、原因を直してから再開してください。";

function operatorProblemRows(
  store: OrchestratorStore,
  includeResolved: boolean,
) {
  const discardableByGoal = new Map<string, boolean>();
  const rows = store
    .inboxRows(includeResolved, "", true)
    .filter((row) => !isAgentTaskProposalHold(store, row));
  return rows.map((row) => {
    const { at, goalId, taskId, goalRef, taskRef, executionId, modelText } =
      row;
    const v2 = row.workflow === "v2";
    if (!v2 && goalId && !discardableByGoal.has(goalId))
      discardableByGoal.set(goalId, Boolean(goalDiscardBinding(store, goalId)));
    const problem = {
      at,
      goalId,
      taskId,
      ref: taskRef ?? goalRef,
      goalRef,
      taskRef,
      ...(taskId && { expectedRetries: row.retries }),
      title: modelText ?? "",
      resolved: row.resolved,
      ...(v2 && { workflowVersion: "v2" as const }),
      ...(executionId && { executionId }),
      ...(goalId &&
        discardableByGoal.get(goalId) && { goalDiscardable: true as const }),
    };
    if (row.kind === "task-v2-held" || row.kind === "goal-v2-held") {
      const guidance = v2HoldGuidance(
        row.kind,
        row.code,
        row.kind === "task-v2-held" && taskId
          ? store.v2Task(taskId)?.stage
          : null,
      );
      const rejection =
        row.kind === "goal-v2-held" &&
        goalId &&
        (row.code === "invalid-answer" || row.code === "invalid-json")
          ? lastPlannerRejection(store, goalId)
          : null;
      const hasQuestion =
        row.kind === "goal-v2-held"
          ? row.code === "needs-human"
          : !row.resolved &&
            taskId !== null &&
            (row.code === "executor-question" || row.code === "task-budget") &&
            store.decisionAskBackTarget("task", taskId) !== undefined;
      return {
        ...problem,
        kind: row.kind,
        code: row.code ?? "unknown",
        detail: `ワークフロー v2 の保留 (${row.code})`,
        ...(guidance && { guidance }),
        ...(hasQuestion && { holdInboxId: row.id }),
        ...(rejection &&
          rejection.reason === row.code && { lastPlannerRejection: rejection }),
      };
    }
    if (row.kind === "execution-over-budget") {
      return {
        ...problem,
        kind: row.kind,
        detail: "実行がトークン予算を超過しました。",
      };
    }
    const goal = !row.resolved && goalId ? store.getGoal(goalId) : null;
    const task = goal && taskId ? store.getTask(taskId) : null;
    const canChange = Boolean(
      !v2 &&
      goal &&
      (task?.status === "failed" ||
        (row.code === "actor-unavailable" && task?.status === "registered")) &&
      task.retries === row.retries &&
      taskChangeAllowed(store, goal),
    );
    const changeActions = !v2 && {
      canWithdraw: canChange,
      canSupersede: canChange,
      ...(canChange &&
        task &&
        store.taskSupersedeDraft(task.id) && { supersedeDraft: true as const }),
    };
    const rejectedPaths =
      failureHasPaths(row.code) && row.rejectedPathsJson !== null
        ? readPathViolations(JSON.parse(row.rejectedPathsJson))
        : undefined;
    if (executionId && row.code === "path-violation") {
      return {
        ...problem,
        kind: "path-violation" as const,
        ...changeActions,
        detail: "パス違反で実行が拒否されました。",
        ...(rejectedPaths && { rejectedPaths }),
      };
    }
    const code = row.code ?? "unknown";
    if (code === "actor-unavailable")
      return {
        ...problem,
        kind: "task-failed" as const,
        code,
        ...(!v2 && { canRetry: false }),
        ...changeActions,
        detail: researcherUnavailable,
      };
    const canRetry = Boolean(row.canRetry && !row.resolved);
    const retryBeyondLimit =
      !v2 &&
      !canRetry &&
      goal &&
      task &&
      task.retries === row.retries &&
      taskRetryOverride(store, task, goal);
    const kind = code === "path-violation" ? "path-violation" : "task-failed";
    const { fix, why } = failureGuide(code);
    const next = !v2
      ? taskFailureNext(store, taskId, code, row.missingEnvironmentRole)
      : undefined;
    const retryUnavailable =
      (fix === "retry" || fix === "retry-with-notes") &&
      !canRetry &&
      !retryBeyondLimit;
    return {
      ...problem,
      kind,
      code,
      ...(!v2 && { canRetry }),
      ...changeActions,
      ...(retryBeyondLimit && { retryBeyondLimit }),
      detail: v2
        ? failureGuide(code).summary
        : kind === "path-violation"
          ? `Task が${failureLabel(code)}で失敗しました。${canRetry ? "再試行できます。" : retryBeyondLimit ? "" : "再試行できません。"}`
          : `${next ?? why}${retryUnavailable ? "再試行できません。" : ""}`,
      ...(rejectedPaths && { rejectedPaths }),
    };
  });
}

export async function readOperatorProblems(
  store: OrchestratorStore,
  directory: string,
  includeResolved = false,
  scan?: CredentialScanner,
): Promise<OperatorProblem[]> {
  const rows = operatorProblemRows(store, includeResolved);
  const legacy = legacyWorkflowProblems(store);
  const journals = rows.map((row) => {
    const { taskId, expectedRetries } = row;
    if (
      row.kind !== "task-failed" ||
      row.code === "actor-unavailable" ||
      !taskId ||
      expectedRetries === undefined
    )
      return;
    const journal = taskJournal(directory, taskId, expectedRetries);
    const events = journal.read();
    const current =
      !row.resolved && store.getTask(taskId)?.retries === expectedRetries;
    return {
      events: events.catch(() => []),
      review:
        current && row.code === "review-concern"
          ? reviewFindingsSource(store, taskId)
          : undefined,
      worker:
        current && row.code === "no-changes"
          ? workerNoteSource(journal, events)
          : undefined,
    };
  });
  // Batch the configured pattern scans across the page.
  const findings = screenModelNotes(
    journals.map((entry) => entry?.review),
    scan,
  );
  const notes = Promise.all(journals.map((entry) => entry?.worker)).then(
    (sources) => screenModelNotes(sources, scan, "workerNote"),
  );
  const executions = rows.map((row) =>
    row.kind === "task-failed" && row.taskId && "executionId" in row
      ? taskActorFailureExecution(store, row.taskId, row.executionId)
      : undefined,
  );
  const actorFailures = readActorFailures(
    executions.map((execution) => execution?.result),
    scan,
    true,
  );
  const problems = await Promise.all(
    rows.map(
      async (
        { resolved: _resolved, ...problem },
        index,
      ): Promise<OperatorProblem> => {
        if (
          problem.kind === "goal-v2-held" &&
          "holdInboxId" in problem &&
          problem.goalId
        ) {
          const ask = store.v2GoalPlannerAsk(problem.goalId);
          if (ask && problem.holdInboxId === `goal-v2-held:${ask.holdEventId}`)
            return {
              ...problem,
              plannerAsk: await screenPlannerAsk(store, ask, scan),
            };
        }
        const journal = journals[index];
        if (!journal) return problem;
        const [events, reviewFindings, workerNote, actorFailure] =
          await Promise.all([
            journal.events,
            journal.review !== undefined
              ? findings.then((values) => values[index])
              : undefined,
            journal.worker !== undefined
              ? notes.then((values) => values[index])
              : undefined,
            actorFailures.then((values) =>
              actorFailureDisplay(executions[index], values[index]),
            ),
          ]);
        const cleanupFailedSandboxIds = events.flatMap((event) =>
          event.kind === "verification.finished" && event.cleanupFailedSandboxId
            ? [event.cleanupFailedSandboxId]
            : [],
        );
        return {
          ...problem,
          ...(actorFailure && { actorFailure }),
          ...(cleanupFailedSandboxIds.length && { cleanupFailedSandboxIds }),
          ...(reviewFindings !== undefined && { reviewFindings }),
          ...(workerNote !== undefined && { workerNote }),
        };
      },
    ),
  );
  return limitProblems([...problems, ...legacy]);
}

function limitProblems<T>(problems: T[]): T[] {
  // Rejected paths can make a full 200-item page larger than a socket reply.
  let bytes = 0;
  const limit = problems.findIndex((problem) => {
    bytes += Buffer.byteLength(JSON.stringify(problem)) + 1;
    return bytes > 768 * 1024;
  });
  return limit < 0 ? problems : problems.slice(0, limit);
}

/** A dot in the Task record: what kind of milestone it is. */
export type TimelineTone =
  "failed" | "success" | "waiting" | "concierge" | "neutral";

/** One human-relevant milestone. Every text is host-authored except `reason`. */
export type TaskTimelineEntry = {
  at: string;
  tone: TimelineTone;
  text: string;
  note?: string;
  /** The Concierge's own words for its action: screened, escaped model text. */
  reason?: string;
  reasonWithheld?: true;
  /** Screened guest output under an environment failure. */
  output?: {
    path: string;
    lines: number;
    tail?: string;
    withheld?: true;
    truncated?: true;
  };
  /** The round in `verificationRounds` whose result belongs here. */
  verificationRound?: number;
  /** The `retryHistory` attempt whose instruction belongs here. */
  retryNote?: number;
};

export type TaskTimelineAttempt = {
  attempt: number;
  startedAt: string;
  origin: "operator" | "concierge" | "host" | "supersede" | "plan";
  beyondLimit?: true;
  outcome: "failed" | "succeeded" | "cancelled" | "active" | "interrupted";
  summary: string;
  failureCode?: string;
  events: TaskTimelineEntry[];
};

export type TaskTimeline = {
  attempts: TaskTimelineAttempt[];
  earlierAttemptsOmitted?: true;
  attemptEventsOmitted?: true;
};

export type TaskTimelineInputs = {
  events: readonly TaskTimelineEvent[];
  earlierAttemptsOmitted?: boolean;
  attemptEventsOmitted?: boolean;
  status: Task["status"];
  supersedesRef?: string;
  replacementRef?: string;
  updatePackages?: readonly string[] | "all";
  verification?: readonly { attempt: number; at: string; round: number }[];
  retryNotes?: ReadonlySet<number>;
  /** Screened guest output by event id of the failed environment step. */
  outputs?: ReadonlyMap<string, NonNullable<TaskTimelineEntry["output"]>>;
  /** Screened Concierge reasons by authorization event id; null is withheld. */
  reasons?: ReadonlyMap<string, string | null>;
};

const timelineWaitReasons: Readonly<Record<string, string>> = {
  "monitor-undelivered": "Monitor で届けた知らせが読まれなかったため",
  "monitor-write-failed": "Monitor 用の知らせを書けなかったため",
  "signal-covered": "ほかの知らせで既に届いていたため",
  "operator-active": "あなたが 2 分以内に入力していたため",
  "output-active": "Concierge が出力中だったため",
  "concierge-executing": "Concierge の依頼した実行が動いていたため",
  "signal-failed": "知らせの準備に失敗したため",
  "operator-input": "あなたが入力していたため",
  "pending-draft": "未送信の下書きがあったため",
  "screen-untrusted": "端末の画面を確かめられなかったため",
  "dialog-visible": "端末にダイアログが出ていたため",
  "dialog-marker": "端末にダイアログが出ていたため",
  "input-not-empty": "入力欄に文字が残っていたため",
  "echo-unverified": "入力が反映されたか確かめられなかったため",
  "terminal-unavailable": "端末を使えなかったため",
  "handoff-unavailable": "handoff を使えなかったため",
  cutoff: "自動で頼める時刻を過ぎたため",
  "paste-failed": "端末に貼り付けられなかったため",
  "submit-failed": "端末から送信できなかったため",
  "session-ended": "端末のセッションが終了したため",
  synchronizing: "端末を同期していたため",
  "input-box-missing": "入力欄を見つけられなかったため",
  "cursor-outside-input": "カーソルが入力欄の外にあったため",
  "input-cursor-unverified": "入力欄のカーソルを確かめられなかったため",
};

const conciergeActionLabels: Readonly<Record<string, string>> = {
  "task.retry": "やり直し",
  "task.withdraw": "取り下げ",
  "task.supersede": "置き換え",
};

function timelineText(value: unknown, limit = 200) {
  if (typeof value !== "string") return "";
  const text = escapeTerminalControls(value).replace(/\s+/g, " ").trim();
  return Array.from(text).length > limit
    ? `${Array.from(text).slice(0, limit).join("")}…`
    : text;
}

function packageDiffNote(value: unknown) {
  if (!value || typeof value !== "object") return;
  const diff = value as PackageDiffSummary;
  if (!Array.isArray(diff.changed) || !diff.totals) return;
  const parts = [
    ...diff.changed.map(
      ({ name, from, to }) => `${name} ${from.join(", ")} → ${to.join(", ")}`,
    ),
    ...diff.added.map((name) => `追加 ${name}`),
    ...diff.removed.map((name) => `削除 ${name}`),
  ];
  const total = diff.totals.changed + diff.totals.added + diff.totals.removed;
  if (!total) return "依存の変更はない";
  const shown = parts.slice(0, 3).map((part) => timelineText(part, 120));
  return total > shown.length
    ? `${shown.join("、")}、ほか ${total - shown.length} 件`
    : shown.join("、");
}

function hostCheckOutcome(data: Readonly<Record<string, unknown>>) {
  if (data.interrupted === true) return "中断された";
  if (data.timedOut === true) return "時間切れ";
  if (data.tampered === true) return "改変を検出";
  if (typeof data.failure === "string") return timelineText(data.failure, 80);
  if (typeof data.signal === "string") return timelineText(data.signal, 40);
  if (typeof data.exitStatus === "number")
    return `終了コード ${data.exitStatus}`;
}

/** One Goal-level milestone. */
export type GoalTimelineEntry = {
  at: string;
  tone: TimelineTone;
  text: string;
  note?: string;
  taskRef?: string;
  reason?: string;
  reasonWithheld?: true;
};
export type GoalTimeline = {
  entries: GoalTimelineEntry[];
  earlierEventsOmitted?: true;
  unavailable?: true;
};
export type RecentGoalEvents = {
  entries: (Pick<GoalTimelineEntry, "at" | "tone" | "text" | "taskRef"> & {
    goalRef: string;
  })[];
};
export type GoalTimelineInputs = {
  events: readonly GoalTimelineEvent[];
  earlierEventsOmitted?: boolean;
  reasons?: ReadonlyMap<string, string | null>;
  hostCheckNames?: ReadonlyMap<string, string | null>;
};

function taskMilestone(
  status: unknown,
  code: unknown,
): Pick<GoalTimelineEntry, "tone" | "text"> | undefined {
  switch (status) {
    case "running":
      return code == null ? { tone: "neutral", text: "を始めた" } : undefined;
    case "failed":
      return { tone: "failed", text: "が失敗した" };
    case "succeeded":
      return { tone: "success", text: "が完了した" };
    case "cancelled":
      return { tone: "neutral", text: "を中止した" };
    case "awaiting-integration":
      return {
        tone: "waiting",
        text:
          code === "verification-diff-unavailable"
            ? "が検証の差分待ちになった"
            : "が統合の承認待ちになった",
      };
    case "awaiting-host-check":
      return {
        tone: "waiting",
        text:
          code === "host-check-approved-pending-run"
            ? "がホスト検査の実行待ちになった"
            : code === "approval-inputs-unavailable"
              ? "がホスト検査の準備待ちになった"
              : "がホスト検査の承認待ちになった",
      };
  }
}

function prLabel(data: GoalTimelineEvent["data"]) {
  const record = data.record as
    { pr?: { number?: unknown } } | null | undefined;
  const number = data.prNumber ?? record?.pr?.number;
  return typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0
    ? `PR #${number}`
    : "PR";
}

function publicationMilestone({
  kind,
  data,
}: GoalTimelineEvent): Pick<GoalTimelineEntry, "text" | "tone"> | undefined {
  const record = data.record as { pr?: { state?: unknown } } | null | undefined;
  const observed = kind === "publish.polled" || kind === "publish.pr-opened";
  if (
    kind === "publish.pr-merged" ||
    (observed && record?.pr?.state === "merged")
  )
    return { tone: "success", text: `${prLabel(data)} がマージされた` };
  if (
    kind === "publish.pr-closed" ||
    (observed && record?.pr?.state === "closed")
  )
    return { tone: "neutral", text: `${prLabel(data)} を閉じた` };
  if (kind === "publish.pr-opened")
    return { tone: "neutral", text: `${prLabel(data)} を作った` };
}

function goalMilestone(
  event: GoalTimelineEvent,
): Pick<GoalTimelineEntry, "text" | "tone"> | undefined {
  const { kind, data } = event;
  const neutral = (text: string) => ({ tone: "neutral" as const, text });
  switch (kind) {
    case "goal.proposed":
      return neutral("Goal を提案した");
    case "proposal.decided":
      if (data.decision === "approve") return neutral("Goal を承認した");
      if (data.decision === "reject") return neutral("Goal を却下した");
      return;
    case "goal.registered":
      return neutral("Goal を登録した");
    case "goal.decomposition-requested":
      return neutral("計画を依頼した");
    case "goal.decomposition-retried":
      return neutral("計画を依頼し直した");
    case "goal.decomposition-blocked":
      return { tone: "failed", text: "計画を始められなかった" };
    case "goal.decomposition-finished": {
      if (data.status === "failed" || data.status === "timed-out")
        return { tone: "failed", text: "計画を立てられなかった" };
      if (data.status !== "succeeded") return;
      const count = data.taskCount;
      return neutral(
        typeof count === "number" && Number.isSafeInteger(count) && count >= 0
          ? `計画を立てた（Task ${count} 件）`
          : "計画を立てた",
      );
    }
    case "goal.planning-pinned":
      return neutral("計画の基点を記録した");
    case "goal.status":
      if (data.status === "done")
        return { tone: "success", text: "Goal が完了した" };
      if (data.status === "cancelled") return neutral("Goal を取り下げた");
      return;
    case "goal.auto-merge-set":
      return neutral(
        data.autoMerge === "off"
          ? "自動マージの設定をオフにした"
          : "自動マージの設定を変えた",
      );
    case "publish.auto-merge-set":
      return neutral(
        data.method === "off"
          ? "自動マージを無効にした"
          : "自動マージを有効にした",
      );
    case "publish.auto-merge-unavailable":
      return { tone: "failed", text: "自動マージを有効にできなかった" };
    case "publish.failed":
      return { tone: "failed", text: "PR の公開や更新に失敗した" };
    case "publish.completed-manually":
      return neutral("マージ後に Goal の完了を確認した");
    case "goal.exported":
      return neutral("Goal のブランチを書き出した");
    case "goal.discard-authorized":
      return neutral("Goal の取り下げを承認した");
    case "goal.discard-refused":
      return { tone: "failed", text: "Goal を取り下げられなかった" };
    default:
      return publicationMilestone(event);
  }
}

function goalTaskMilestone(
  event: GoalTimelineEvent,
  { reasons, hostCheckNames }: GoalTimelineInputs,
): GoalTimelineEntry | undefined {
  const { at, kind, data, taskRef, replacementRef } = event;
  if (!taskRef) return;
  const entry = (
    text: string,
    tone: TimelineTone = "neutral",
  ): GoalTimelineEntry => ({ at, taskRef, text: `${taskRef} ${text}`, tone });
  switch (kind) {
    case "task.registered":
    case "task.auto-registered":
      return entry("を登録した");
    case "task.integrated":
      return entry("を統合した", "success");
    case "task.status": {
      const milestone = taskMilestone(data.status, data.code);
      if (!milestone) return;
      // Superseding or withdrawing has its own, more specific milestone.
      if (
        data.status === "cancelled" &&
        (data.code === "superseded" || data.code === "withdrawn")
      )
        return;
      const result = entry(milestone.text, milestone.tone);
      if (data.status === "failed") {
        const code = typeof data.code === "string" ? data.code : null;
        result.note = failureReason(failureLabel(code) ? code : null);
      }
      return result;
    }
    case "task.retried":
    case "task.withdrawn":
    case "task.superseded": {
      const source = data.origin as
        { kind?: unknown; authorization?: unknown } | undefined;
      const concierge = source?.kind === "actor";
      const action =
        kind === "task.retried"
          ? "をやり直した"
          : kind === "task.withdrawn"
            ? "を取り下げた"
            : `を ${replacementRef && replacementRef !== taskRef ? replacementRef : "新しい Task"} に置き換えた`;
      if (!concierge) return entry(action);
      return {
        at,
        taskRef,
        tone: "concierge",
        text: `Concierge が ${taskRef} ${action}`,
        ...timelineReasonFields(reasons, source.authorization),
      };
    }
    case "host-check.finished": {
      const passed = hostCheckPassed(data);
      const name = hostCheckNames
        ? hostCheckNames.get(event.id)
        : timelineText(data.name, 80);
      const label =
        name && !name.includes(taskRef)
          ? `ホスト検査「${name}」`
          : "ホスト検査";
      const result = entry(
        `が${label}${passed ? "を通った" : "で止まった"}`,
        passed ? "success" : "failed",
      );
      if (name && label === "ホスト検査") result.note = name;
      return result;
    }
    case "host-check.passed":
      return entry("がホスト検査を通った", "success");
    case "host-check.skipped":
      return entry("のホスト検査を省略した");
  }
}

/** The Goal's milestones, newest first, with repeated waits folded together. */
export function goalTimeline(inputs: GoalTimelineInputs): GoalTimeline {
  const entries: GoalTimelineEntry[] = [];
  const lastTaskEvents = new Map<string, string>();
  for (const event of [...inputs.events].sort(
    (a, b) => a.position - b.position,
  )) {
    const { at, kind, taskRef, data } = event;
    let entry: GoalTimelineEntry | undefined;
    if (taskRef) {
      const previous = lastTaskEvents.get(taskRef);
      if (
        kind === "task.status" &&
        previous === "task.retried" &&
        (data.status === "registered" || data.status === "running")
      ) {
        if (data.status === "running") lastTaskEvents.set(taskRef, kind);
        continue;
      }
      entry = goalTaskMilestone(event, inputs);
      if (entry) lastTaskEvents.set(taskRef, kind);
    } else {
      const milestone = goalMilestone(event);
      if (milestone) entry = { at, ...milestone };
    }
    if (!entry) continue;
    const previous = entries.at(-1);
    if (
      entry.tone === "waiting" &&
      previous?.tone === "waiting" &&
      previous.taskRef === entry.taskRef &&
      previous.text === entry.text
    )
      entries.pop();
    entries.push(entry);
  }
  const limit = 60;
  return {
    entries: entries.reverse().slice(0, limit),
    ...(inputs.earlierEventsOmitted || entries.length > limit
      ? { earlierEventsOmitted: true }
      : {}),
  };
}

export async function readGoalTimeline(
  store: OrchestratorStore,
  id: string,
  scan?: CredentialScanner,
): Promise<GoalTimeline> {
  let history: ReturnType<OrchestratorStore["goalTimelineEvents"]>;
  try {
    history = store.goalTimelineEvents(id);
  } catch {
    // Goal detail remains available without its record.
    return { entries: [], unavailable: true };
  }
  const reasons = new Map<string, string | null>();
  await Promise.all(
    history.events.flatMap(({ authorization }) =>
      authorization
        ? [
            screenTimelineReason(
              reasons,
              scan,
              authorization.id,
              authorization.reason,
            ),
          ]
        : [],
    ),
  );
  const hostCheckNames = new Map<string, string | null>();
  // Scan names in sequence so custom patterns can reuse the evaluator.
  for (const { id: eventId, kind, data } of history.events) {
    if (kind !== "host-check.finished" || typeof data.name !== "string")
      continue;
    const name = timelineText(data.name, 80);
    try {
      await checkWorkplaceText(scan, data.name, name);
      hostCheckNames.set(eventId, name);
    } catch {
      hostCheckNames.set(eventId, null);
    }
  }
  return goalTimeline({ ...history, reasons, hostCheckNames });
}

export function readOperatorRecentGoalEvents(
  store: OrchestratorStore,
): RecentGoalEvents {
  const entries: RecentGoalEvents["entries"] = [];
  for (const event of store.recentGoalEvents(10)) {
    const { at, kind, goalRef, taskRef, data } = event;
    const milestone = taskRef
      ? kind === "task.scope-requested"
        ? { tone: "waiting" as const, text: "が範囲の追加を求めた" }
        : taskMilestone(data.status, data.code)
      : kind === "goal.status"
        ? { tone: "success" as const, text: "が完了した" }
        : publicationMilestone(event);
    if (milestone) {
      entries.push({
        at,
        goalRef,
        ...(taskRef && { taskRef }),
        tone: milestone.tone,
        text:
          taskRef || kind === "goal.status"
            ? `${taskRef ?? goalRef} ${milestone.text}`
            : `${goalRef} で ${milestone.text}`,
      });
    }
  }
  return { entries };
}

function hostCheckPassed(data: TaskTimelineEvent["data"]) {
  return (
    data.exitStatus === 0 &&
    data.timedOut !== true &&
    data.tampered !== true &&
    data.interrupted !== true &&
    data.failure === undefined &&
    data.cleanupFailed === undefined &&
    data.signal === undefined
  );
}

function timelineReasonFields(
  reasons: ReadonlyMap<string, string | null> | undefined,
  authorization: unknown,
) {
  if (typeof authorization !== "string") return {};
  const reason = reasons?.get(authorization);
  if (reason === undefined) return {};
  return reason === null ? { reasonWithheld: true as const } : { reason };
}

async function screenTimelineReason(
  reasons: Map<string, string | null>,
  scan: CredentialScanner | undefined,
  eventId: string,
  value: unknown,
  reviewEvidence = false,
) {
  if (typeof value !== "string") return;
  const reason = reviewEvidence
    ? timelineText(value, 100)
    : escapeMultilineText(value.replaceAll("\t", "    "));
  try {
    await checkWorkplaceText(scan, value, reason);
    reasons.set(eventId, reason);
  } catch {
    reasons.set(eventId, null);
  }
}

type DraftAttempt = TaskTimelineAttempt & {
  entries: (TaskTimelineEntry & { order: number })[];
  output?: NonNullable<TaskTimelineEntry["output"]>;
  lastStatus?: { status: unknown; code: unknown };
  closed?: "withdrawn" | "superseded";
};

/**
 * One Task's record grouped by attempt: newest attempt first, events within
 * an attempt oldest first. Only milestones a person acts on are kept.
 */
export function taskTimeline(inputs: TaskTimelineInputs): TaskTimeline {
  const attempts: DraftAttempt[] = [];
  let order = 0;
  const merged = new Set<string>();
  for (const { kind, data } of inputs.events) {
    const origin = data.origin as { authorization?: unknown } | undefined;
    if (
      (kind === "task.retried" ||
        kind === "task.withdrawn" ||
        kind === "task.superseded") &&
      typeof origin?.authorization === "string"
    )
      merged.add(origin.authorization);
  }
  const start = (
    at: string,
    attempt: number,
    origin: TaskTimelineAttempt["origin"],
  ) => {
    const draft: DraftAttempt = {
      attempt,
      startedAt: at,
      origin,
      outcome: "active",
      summary: "",
      events: [],
      entries: [],
    };
    attempts.push(draft);
    return draft;
  };
  const current = (at: string) =>
    attempts.at(-1) ??
    start(at, 1, inputs.supersedesRef ? "supersede" : "plan");
  const add = (at: string, entry: Omit<TaskTimelineEntry, "at">) => {
    const target = current(at);
    const item = { at, ...entry, order: order++ };
    target.entries.push(item);
    return item;
  };
  const reasonFields = (authorization: unknown) =>
    timelineReasonFields(inputs.reasons, authorization);
  const packages =
    inputs.updatePackages === "all"
      ? "すべて"
      : inputs.updatePackages?.map((name) => timelineText(name, 80)).join(", ");
  for (const event of inputs.events) {
    const { at, kind, data } = event;
    switch (kind) {
      case "task.approval-carried":
        if (data.kind === "human" && typeof data.fromApprovalId === "string")
          add(at, {
            tone: "neutral",
            text: "人の承認を引き継いだ",
            note: `carried from ${timelineText(data.fromApprovalId)}`,
          });
        break;
      case "task.review-feedback": {
        const text = criterionOverrideText(
          data.criterionOverrideId,
          inputs.reasons?.get(event.id) ?? "",
        );
        if (text) add(at, { tone: "neutral", text });
        break;
      }
      case "task.registered":
      case "task.auto-registered": {
        const draft = attempts.length
          ? current(at)
          : start(at, 1, inputs.supersedesRef ? "supersede" : "plan");
        draft.startedAt = at;
        add(at, {
          tone: "neutral",
          text: inputs.supersedesRef
            ? `${inputs.supersedesRef} の置き換えとして登録した`
            : "計画から登録した",
        });
        break;
      }
      case "task.retried": {
        const retries =
          typeof data.retries === "number" && Number.isSafeInteger(data.retries)
            ? data.retries
            : attempts.length;
        const source = data.origin as
          { kind?: unknown; authorization?: unknown } | undefined;
        const by =
          source?.kind === "actor"
            ? "concierge"
            : source?.kind === "host"
              ? "host"
              : "operator";
        const draft = start(at, retries + 1, by);
        if (data.beyondLimit === true) draft.beyondLimit = true;
        add(at, {
          tone: by === "concierge" ? "concierge" : "neutral",
          text:
            by === "concierge"
              ? "Concierge がやり直しを始めた"
              : by === "host"
                ? "自動でやり直した"
                : "やり直しを始めた",
          ...(data.beyondLimit === true
            ? { note: "回数の上限を超えたやり直し。予算は戻した。" }
            : by === "host" && typeof data.lockConflictProposal === "string"
              ? { note: "統合の衝突のため、新しい main でやり直した" }
              : {}),
          ...(by === "concierge" && reasonFields(source?.authorization)),
          ...(inputs.retryNotes?.has(retries) && { retryNote: retries }),
        });
        break;
      }
      case "task.status": {
        const draft = current(at);
        // A retry first sets the Task back to registered; that ends nothing.
        if (
          data.status === "failed" ||
          data.status === "succeeded" ||
          data.status === "cancelled"
        )
          draft.lastStatus = { status: data.status, code: data.code };
        if (data.status === "failed") {
          const code = typeof data.code === "string" ? data.code : null;
          const output = draft.output;
          delete draft.output;
          add(at, {
            tone: "failed",
            text: failureReason(code),
            ...(output && { output }),
          });
        } else if (data.status === "succeeded")
          add(at, { tone: "success", text: "完了した" });
        else if (data.status === "awaiting-integration")
          add(at, { tone: "waiting", text: "統合の承認を待つ段に進んだ" });
        else if (data.status === "awaiting-host-check")
          add(at, {
            tone: "waiting",
            text: "ホスト検査の承認を待つ段に進んだ",
          });
        break;
      }
      case "task.superseded": {
        current(at).closed = "superseded";
        const source = data.origin as
          { kind?: unknown; authorization?: unknown } | undefined;
        const concierge = source?.kind === "actor";
        add(at, {
          tone: concierge ? "concierge" : "neutral",
          text: `${concierge ? "Concierge が" : ""}${inputs.replacementRef ?? "新しい Task"} に置き換えた`,
          ...(concierge && reasonFields(source?.authorization)),
        });
        break;
      }
      case "task.withdrawn": {
        current(at).closed = "withdrawn";
        const source = data.origin as
          { kind?: unknown; authorization?: unknown } | undefined;
        const concierge = source?.kind === "actor";
        add(at, {
          tone: concierge ? "concierge" : "neutral",
          text: concierge ? "Concierge が取り下げた" : "取り下げた",
          ...(concierge && reasonFields(source?.authorization)),
        });
        break;
      }
      case "task.integrated":
        add(at, { tone: "success", text: "Goal のブランチに統合した" });
        break;
      case "task.budget-exceeded":
        add(at, { tone: "neutral", text: "トークンの予算を超えた" });
        break;
      case "task.scope-requested": {
        const paths = Array.isArray(data.paths) ? data.paths.length : 0;
        add(at, {
          tone: "waiting",
          text: `範囲の追加を求めた${paths ? `（${paths} 件）` : ""}`,
        });
        break;
      }
      case "host-check.started":
        add(at, {
          tone: "neutral",
          text: `ホスト検査「${timelineText(data.name, 80)}」を始めた`,
        });
        break;
      case "host-check.finished": {
        const outcome = hostCheckOutcome(data);
        const passed = hostCheckPassed(data);
        add(at, {
          tone: passed ? "success" : "neutral",
          text: `ホスト検査「${timelineText(data.name, 80)}」${passed ? "を通った" : "で止まった"}`,
          ...(!passed && outcome && { note: outcome }),
        });
        break;
      }
      case "host-check.passed":
        add(at, { tone: "success", text: "ホストでの確認を通った" });
        break;
      case "host-check.skipped":
        add(at, {
          tone: "neutral",
          text: "ホスト検査を省いた",
          note: "前回の承認から検査の対象が変わっていない",
        });
        break;
      case "execution.started":
        if (event.actor === "Executor" && event.mode === "task")
          add(at, {
            tone: "neutral",
            text: `AI が実行を始めた${data.harness === "codex" ? "（Codex）" : ""}`,
            ...(typeof data.model === "string" && {
              note: timelineText(data.model, 80),
            }),
          });
        break;
      case "execution.finished":
        if (event.actor === "Executor" && event.mode === "task") {
          const status = data.status;
          if (status === "succeeded")
            add(at, { tone: "success", text: "AI の実行が終わった" });
          else
            add(at, {
              tone: "neutral",
              text:
                status === "timed-out"
                  ? "AI の実行が時間切れで終わった"
                  : status === "cancelled"
                    ? "AI の実行を止めた"
                    : "AI の実行が失敗で終わった",
            });
        }
        break;
      case "environment.started":
        if (data.cacheHit === true) break;
        add(at, {
          tone: "neutral",
          text:
            data.operation === "update"
              ? `依存の更新を始めた${packages ? `（${packages}）` : ""}`
              : "依存の環境を作り始めた",
        });
        break;
      case "environment.finished": {
        if (data.failure !== undefined) {
          const output = inputs.outputs?.get(event.id);
          if (output) current(at).output = output;
          break;
        }
        if (data.cacheHit === true) break;
        add(at, {
          tone: "success",
          text:
            data.operation === "update"
              ? "依存の更新が終わった"
              : "依存の環境を作った",
        });
        break;
      }
      case "environment.package-diff": {
        const note = packageDiffNote(data.packageDiff);
        if (!note) break;
        const draft = current(at);
        const last = draft.entries.findLast(
          ({ text }) =>
            text === "依存の更新が終わった" || text === "依存の環境を作った",
        );
        if (last && !last.note) last.note = note;
        else add(at, { tone: "neutral", text: "依存が変わった", note });
        break;
      }
      case "concierge.action-authorized": {
        if (merged.has(event.id)) break;
        const label =
          typeof data.action === "string"
            ? conciergeActionLabels[data.action]
            : undefined;
        add(at, {
          tone: "concierge",
          text: `Concierge が${label ?? "操作"}を決めた`,
          note: "まだ実行されていない、または実行できなかった",
          ...reasonFields(event.id),
        });
        break;
      }
      case "concierge.task-failure-signal":
        if (data.outcome === "delivered")
          add(at, {
            tone: "neutral",
            text:
              data.delivery === "monitor"
                ? "Concierge に失敗を知らせた（Monitor）"
                : "Concierge に失敗を知らせた",
          });
        else if (data.outcome === "aborted")
          add(at, {
            tone: "waiting",
            text: "Concierge への知らせを取りやめた",
            ...(typeof data.reason === "string" && {
              note: timelineWaitReasons[data.reason] ?? "端末の状態のため",
            }),
          });
        break;
      case "concierge.signal-blocked": {
        const note =
          typeof data.blockReason === "string"
            ? (timelineWaitReasons[data.blockReason] ?? "端末の状態のため")
            : "端末の状態のため";
        const last = current(at).entries.at(-1);
        if (
          last?.text === "Concierge への知らせを待たせた" &&
          last.note === note
        )
          break;
        add(at, {
          tone: "waiting",
          text: "Concierge への知らせを待たせた",
          note,
        });
        break;
      }
    }
  }
  for (const { attempt, at, round } of inputs.verification ?? []) {
    const draft = attempts.find((entry) => entry.attempt === attempt);
    if (!draft) continue;
    draft.entries.push({
      at,
      tone: "neutral",
      text: "検証とレビューの結果が出た",
      verificationRound: round,
      order: order++,
    });
  }
  const latest = attempts.at(-1);
  return {
    ...(inputs.earlierAttemptsOmitted && { earlierAttemptsOmitted: true }),
    ...(inputs.attemptEventsOmitted && { attemptEventsOmitted: true }),
    attempts: attempts
      .map((draft) => {
        const {
          entries,
          output: _output,
          lastStatus,
          closed,
          ...attempt
        } = draft;
        const status = lastStatus?.status;
        if (status === "failed") {
          const code =
            typeof lastStatus?.code === "string" ? lastStatus.code : null;
          attempt.outcome = "failed";
          attempt.summary = `${failureGuide(code).summary}${code ? `（${code}）` : ""}`;
          if (code) attempt.failureCode = code;
        } else if (status === "succeeded") {
          attempt.outcome = "succeeded";
          attempt.summary = "完了した";
        } else if (closed || status === "cancelled") {
          attempt.outcome = "cancelled";
          attempt.summary =
            closed === "superseded" ? "置き換えた" : "取り下げた";
        } else if (draft === latest && inputs.status !== "cancelled") {
          attempt.outcome = "active";
          attempt.summary =
            inputs.status === "registered" ? "順番を待っている" : "進行中";
        } else {
          attempt.outcome = "interrupted";
          attempt.summary = "途中でやり直しになった";
        }
        attempt.events = entries
          .sort((a, b) => a.at.localeCompare(b.at) || a.order - b.order)
          .map(({ order: _order, ...entry }) => entry);
        return attempt;
      })
      .reverse(),
  };
}

// Guest output is read for the latest few environment failures only.
const timelineOutputLimit = 3;

/** Read one Task's record, screening model text and guest output. */
export async function readTaskTimeline(
  store: OrchestratorStore,
  directory: string,
  input: Omit<
    TaskTimelineInputs,
    | "events"
    | "outputs"
    | "reasons"
    | "earlierAttemptsOmitted"
    | "attemptEventsOmitted"
  > & {
    id: string;
    scan?: CredentialScanner | undefined;
  },
): Promise<TaskTimeline> {
  const { id, scan, ...rest } = input;
  let history: ReturnType<OrchestratorStore["taskTimelineEvents"]>;
  try {
    history = store.taskTimelineEvents(id);
  } catch {
    // Task detail remains available without its record.
    return { attempts: [] };
  }
  const { events } = history;
  const reasons = new Map<string, string | null>();
  const outputs = new Map<string, NonNullable<TaskTimelineEntry["output"]>>();
  await Promise.all([
    ...events
      .filter(
        ({ kind }) =>
          kind === "concierge.action-authorized" ||
          kind === "task.review-feedback",
      )
      .map(({ kind, id: eventId, data }) =>
        screenTimelineReason(
          reasons,
          scan,
          eventId,
          data.reason,
          kind === "task.review-feedback",
        ),
      ),
    ...events
      .filter(
        ({ kind, data }) =>
          kind === "environment.finished" &&
          data.failure !== undefined &&
          data.guestOutput !== undefined,
      )
      .slice(-timelineOutputLimit)
      .map(async ({ id: eventId, data }) => {
        try {
          const output = await guestOutputForOperator(
            directory,
            parseGuestOutputRecord(data.guestOutput),
            scan,
          );
          if (!output) return;
          const lines =
            "tail" in output && output.tail
              ? output.tail.split("\n").length
              : 0;
          outputs.set(eventId, {
            path: output.path,
            lines: Math.min(lines, GUEST_OUTPUT_DISPLAY_LINES),
            ...("tail" in output && output.tail !== undefined
              ? { tail: output.tail }
              : { withheld: true as const }),
            ...("truncated" in output &&
              output.truncated && { truncated: true as const }),
          });
        } catch {
          // A missing log leaves the event without its output.
        }
      }),
  ]);
  return taskTimeline({ ...rest, ...history, outputs, reasons });
}
