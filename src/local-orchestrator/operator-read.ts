import { guestOutputForOperator } from "../guest-output.ts";
import {
  readActorFailure,
  readActorFailures,
  type ActorFailure,
} from "../actor-failure.ts";
import { isInstructionLayerCode } from "../instruction-layers.ts";
import { createHash } from "node:crypto";
import { humanReviewDigest } from "./human-review-paths.ts";
import { rawAnswerLimit } from "./reviewer-answer.ts";
import { hostCheckExposure } from "./host-checks.ts";
import {
  publishFailure,
  publishView,
  remoteGoalBranch,
} from "../publish/journal.ts";
import { codexFailureActions, isCodexFailureCode } from "../codex-exec.ts";
import {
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
  projectInbox,
  type InboxItem,
  type InboxRow,
  type InboxSource,
} from "./inbox.ts";
import type { EffectivePolicy, RuleGate } from "./delegation.ts";
import { GATES, goalBranch, type Policy } from "./model.ts";
import type { VerificationStepResult } from "./verification-steps.ts";
import {
  countYourTurn,
  environmentMissingReason,
  environmentUpdateDisabledReason,
  environmentUpdateOutOfScopeNext,
  failureGuide,
  failureLabel,
  researcherUnavailable,
  verificationInfrastructureReason,
  workerNoChangesReason,
  workerNeedsScopeReason,
} from "./operator-attention.ts";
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
  type OrchestratorStore,
  type ScopeOverlap,
} from "./store.ts";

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
              ? rawAnswerLimit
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
    .filter(({ status }) => status === "pending")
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

export function operatorInbox(store: OrchestratorStore, items: InboxItem[]) {
  return items.map((item) => {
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
      ? instructionFailureDisplay(
          store.latestProposalApprovalResult(proposal.id),
        )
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
    operatorInbox(source.store, projectInbox(source)),
    operatorProblems(source.store),
  );
  return { running, queued, queuedCount: queued.length, yourTurn };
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

export const goalStatuses = ["active", "done", "cancelled"] as const;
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
  } = facts;
  const record = store.goalPublishRecord(goal.id);
  const pr = record?.pr;
  const failure = publishFailure(record);
  if (failure)
    return {
      owner: "stopped",
      reason: { kind: "publish-failed", code: failure },
    } as const;
  if (goal.status === "cancelled")
    return { owner: "stopped", reason: { kind: "cancelled" } } as const;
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
  if (decomposition?.retryable)
    return {
      owner: "human",
      reason: { kind: "retry-decomposition" },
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

  if (goal.status === "active" && decomposition) {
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
  if (queued || progress.awaitingIntegration > 0)
    return { owner: "ai", reason: { kind: "queued" } } as const;

  // Task proposals the panel cannot answer are still the AI's to decide.
  if (goal.status === "active" && progress.total === 0 && pendingTaskProposals)
    return { owner: "ai", reason: { kind: "queued" } } as const;
  if (goal.status === "active" && progress.total === 0 && planned)
    return {
      owner: "human",
      reason: { kind: "empty-decomposition" },
    } as const;
  if (
    goal.status === "active" &&
    !decomposition &&
    progress.total === 0 &&
    !planned
  )
    return { owner: "idle", reason: { kind: "not-planned" } } as const;
  if (goal.status === "done" || goalTasksComplete(progress)) {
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
) {
  const view = publishView(
    store.goalPublishConfig,
    remoteGoalBranch(goal),
    store.goalPublishRecord(goal.id),
    store.goalAutoMerge(goal.id),
    store.goalIntegrationHead(goal.id) ?? goal.baseCommit,
  );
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
  if (goal?.status !== "active") return;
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
  if (goal.status === "cancelled") return;
  if (facts.hostCheck)
    return { kind: "host-check" as const, proposal: facts.hostCheck };
  if (publish.closeDiscard) return;
  if (publish.state === "merged" || publish.state === "merged-stale") {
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
        discard: goalDiscardable(store, goal.id, { withoutPr: true }),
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
      const retryBeyondLimit = task && taskRetryOverride(store, task, goal);
      const missingEnvironmentRole =
        task && reason.code === "env-missing"
          ? taskTimings(store.operatorTaskTimeline(goal.id, task.id)).get(
              task.id,
            )?.missingEnvironmentRole
          : undefined;
      const next = taskFailureNext(
        store,
        task?.id ?? null,
        reason.code,
        missingEnvironmentRole,
      );
      const canChange =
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
          retry: canRetryTask(task) ? task.retries : null,
          canWithdraw: canChange,
          canSupersede: canChange,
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
  const decomposition = store.goalDecomposition(id);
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
  const publish = goalPublishView(store, goal);
  const nextAction = goalNextAction(
    store,
    goal,
    facts,
    turn,
    publish,
    dependencies,
  );
  const discardWithoutPr =
    status === "active" &&
    turn.owner === "done" &&
    publish.prNumber === undefined &&
    goalDiscardable(store, id, { withoutPr: true });
  const { lastTaskRef, lastTaskStatus } = facts;
  return {
    id,
    ref,
    title: content.title,
    status,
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
      status === "active"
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
  const goals = store.listGoals(status, inboxLimit);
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
  if (goal.status !== "active") return false;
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
) {
  const { id, ref, content, status, attempts, retries } = task;
  const timing = timings.get(id);
  const stage = taskStage(
    status,
    timing?.activeExecution,
    "code" in task ? (task.code as string | undefined) : undefined,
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
  const waitingFor =
    stage === "registered" && dependencyFor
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
    ...(retired && { retired }),
    ...(supersedes && {
      supersedes: { id: supersedes.id, ref: supersedes.ref },
    }),
    slow: slowByTask.get(id) ?? null,
    ...(verification && { verification: true as const }),
    ...(failureStage && { failureStage }),
    retries,
    ...(waitingFor.length ? { waitingFor } : {}),
    ...(status === "registered" &&
      waitingForGoals.length > 0 && { waitingForGoals }),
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

function taskSummaries(
  store: OrchestratorStore,
  goal: Goal,
  context: ReturnType<typeof taskContext>,
  dependencies = store.goalDependencies(goal.id),
) {
  const tasks = store.listTasks(goal.id, inboxLimit);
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
    ),
  );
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
  const pr = store.goalPublishRecord(id)?.pr;
  const paths = store.goalReviewPathsIfAvailable(id, pr);
  const publishPreview = goalPublishPreview(store, goal, summary.publish);
  function effectivePolicy(gate: RuleGate) {
    return policyDisplay(
      store.effectivePolicy(gate, { goalId: id }),
      policies?.[gate],
      "goal",
    );
  }
  const blocked = store.blockedHostCheck();
  const blockedTask = blocked && store.getTask(blocked.taskId);
  return {
    ...summary,
    publish: goalPublishView(store, goal, paths),
    ...(publishPreview && { publishPreview }),
    ...(pr && { prState: pr.state }),
    ...(pr?.state === "open" && { prActions: store.goalPrActions(id, paths) }),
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
  const timing = context.timings.get(id);
  const rejectedPaths = failureHasPaths(timing?.failureCode)
    ? store.taskPathViolations(id)
    : undefined;
  const usage = store.taskUsage(id);
  const packageDiff = store.taskPackageDiff(id);
  const executions = store
    .recentTaskExecutions(id)
    .map(({ result, ...execution }) => ({
      ...execution,
      ...executionDisplay(result),
    }));
  const failureNext =
    task.status === "failed"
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
  const pr = store.goalPublishRecord(goalId)?.pr;
  const taskIntegrationProposal = task.content.policies?.integration;
  const retryBeyondLimit = taskRetryOverride(store, task, goal);
  const canChange =
    (task.status === "registered" || task.status === "failed") &&
    taskChangeAllowed(store, goal);
  return {
    ...taskSummary(store, task, context, undefined, waitingForGoals),
    goalId,
    goalRef: goal.ref,
    canRetry: canRetryTask(task) && goal.status !== "cancelled",
    canWithdraw: canChange,
    canSupersede: canChange,
    ...(actor === "Researcher" &&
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
        round: {
          round: results.length + 1,
          verdict:
            finished.review === "pass" || finished.review === "revise"
              ? finished.review
              : "concern",
          ...(finished.failure === "timed-out" && { timedOut: true }),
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
  return { verificationRounds, ...(verificationNote && { verificationNote }) };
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

export async function readOperatorTask(
  store: OrchestratorStore,
  directory: string,
  key: string,
  scan?: CredentialScanner,
) {
  const task = operatorTask(store, key);
  if (!task) return null;
  const { failure, ...detail } = task;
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
  let supersedeDraft = store.taskSupersedeDraft(task.id);
  if (supersedeDraft) {
    try {
      await checkWorkplaceText(scan, ...strictSources(supersedeDraft));
    } catch {
      supersedeDraft = undefined;
    }
  }
  const rawGrants = store.taskScopeGrants(task.id);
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
  return {
    ...detail,
    retryHistory,
    ...(scopeGrants.length && { scopeGrants, scopeGrantsOmitted }),
    ...(supersedeDraft && { supersedeDraft }),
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
    ...verification,
    ...(executorFailure && { executorFailure }),
    ...(hostChecks.length && { hostChecks }),
    ...(hostCheckCarryOvers.length && { hostCheckCarryOvers }),
    ...(runningHostCheck && { runningHostCheck }),
    ...(hostCheckJob && { hostCheckJob }),
  };
}

export function operatorProblems(
  store: OrchestratorStore,
  includeResolved = false,
) {
  return limitProblems(
    operatorProblemRows(store, includeResolved).map(
      ({ resolved: _resolved, ...problem }) => problem,
    ),
  );
}

type ProblemSummary = ReturnType<typeof operatorProblems>[number];
type ProblemFailure = Extract<ProblemSummary, { code: string }>;
type OperatorProblem =
  | Exclude<ProblemSummary, ProblemFailure>
  | (ProblemFailure & {
      actorFailure?: ActorFailureDisplay;
      reviewFindings?: ReviewFindings;
      workerNote?: ReviewFindings;
      cleanupFailedSandboxIds?: string[];
    });

function operatorProblemRows(
  store: OrchestratorStore,
  includeResolved: boolean,
) {
  const discardableByGoal = new Map<string, boolean>();
  return store.inboxRows(includeResolved, "", true).map((row) => {
    const { at, goalId, taskId, goalRef, taskRef, executionId, modelText } =
      row;
    if (goalId && !discardableByGoal.has(goalId))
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
      ...(executionId && { executionId }),
      ...(goalId &&
        discardableByGoal.get(goalId) && { goalDiscardable: true as const }),
    };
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
      goal &&
      (task?.status === "failed" ||
        (row.code === "actor-unavailable" && task?.status === "registered")) &&
      task.retries === row.retries &&
      taskChangeAllowed(store, goal),
    );
    const changeActions = {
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
        canRetry: false,
        ...changeActions,
        detail: researcherUnavailable,
      };
    const canRetry = Boolean(row.canRetry && !row.resolved);
    const retryBeyondLimit =
      !canRetry &&
      goal &&
      task &&
      task.retries === row.retries &&
      taskRetryOverride(store, task, goal);
    const kind = code === "path-violation" ? "path-violation" : "task-failed";
    const { fix, why } = failureGuide(code);
    const next = taskFailureNext(
      store,
      taskId,
      code,
      row.missingEnvironmentRole,
    );
    const retryUnavailable =
      (fix === "retry" || fix === "retry-with-notes") &&
      !canRetry &&
      !retryBeyondLimit;
    return {
      ...problem,
      kind,
      code,
      canRetry,
      ...changeActions,
      ...(retryBeyondLimit && { retryBeyondLimit }),
      detail:
        kind === "path-violation"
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
  return limitProblems(problems);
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
