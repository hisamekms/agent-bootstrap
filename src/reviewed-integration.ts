import {
  assessReviewCriteria,
  criterionRevisionNotes,
  incompleteReviewAnswerFacts,
  LEGACY_REVIEW_ANSWER_LIMIT_BYTES,
  REVIEW_ANSWER_LIMIT_BYTES,
  REVIEW_ASSESSMENT_LIMIT_BYTES,
  reviewAnswerFacts,
  reviewCorrectionRejections,
  validReviewCriteria,
  type AssessedCriterion,
  type ReviewAnswerEvidence,
  type ReviewAnswerRejection,
} from "./local-orchestrator/review-criteria.ts";
import {
  stripDefaultIgnorable,
  visibleCommitMessageLine,
  isCommitMessageTrailer,
} from "./commit-convention.ts";
import type { CapturedQuestion } from "./local-orchestrator/executor-question.ts";
import { containsCredentialToken } from "./outbound-screen.ts";
import { stripVTControlCharacters } from "node:util";
import {
  validateExecutorQuestion,
  type ExecutorQuestionRejection,
} from "./local-orchestrator/question-schema.ts";
import {
  EXECUTOR_PROGRESS_PATH,
  frameExecutorProgress,
  feedbackDataStrings,
} from "./local-orchestrator/feedback-bundle.ts";
import { CredentialScanIncomplete } from "./local-orchestrator/credential-scan.ts";
import { candidateReviewFiles } from "./candidate-review-files.ts";
import { ClaudeRunError } from "./local-orchestrator/claude-errors.ts";
import { allowsPath } from "./local-orchestrator/model.ts";
import {
  scopeCollisions,
  scopeStop,
  scopeTreeTypeChanges,
  scopeViolations,
  type ScopeChange,
  type ScopeGrant,
} from "./local-orchestrator/scope-growth.ts";
import type { ActorFailure } from "./actor-failure.ts";
import { summarizePackageDiff, type PackageDiff } from "./environments/lock.ts";
import { EnvironmentError } from "./environments/adapter.ts";
import { containsRoot, foldedPath } from "./environments/archive.ts";
import { bunAdapter } from "./environments/bun.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  CommitMessageError,
  commitMessageRevisionNote,
  commitSubjectLimit,
  validCommitSubject,
  type CommitConvention,
} from "./commit-convention.ts";
import type { HostService } from "./egress-policy.ts";
import {
  CANDIDATE_COMMIT_MESSAGE_LIMIT,
  GitIntegrationError,
  type LocalGitIntegration,
  type PreparedWorkspace,
  type TreeChange,
} from "./git-integration.ts";
import {
  instructionLayerFiles,
  InstructionLayerError,
  instructionLayersRecord,
  readProjectInstructionLayer,
  type ProjectInstructionLayer,
  type InstructionLayersRecord,
  readInstructionLayers,
} from "./instruction-layers.ts";
import {
  EXECUTOR_PATHS_NOTE_LIMIT_BYTES,
  EXECUTOR_REPORT_LIMIT_BYTES,
  IntegrationJournal,
  IntegrationJournalWriteError,
  MAX_REVISIONS,
  NOTE_LIMIT_BYTES,
  VERIFICATION_NOTE_LIMIT_BYTES,
  type ExecutorFailureReason,
  type IntegrationEvent,
} from "./integration-journal.ts";
import type { ProfileName } from "./sandbox-profiles.ts";
import {
  VERIFICATION_LIFETIME_GRACE_MS,
  taskLifetimeMs,
  VERIFICATION_TAIL_LIMIT,
  WORKER_COMMIT_MESSAGE_BYTES,
  TASK_FIELDS_FILE,
  TASK_FIELDS_LIMIT,
  WORKER_HUMAN_PATH_RULES_LIMIT,
  WORKER_SCOPE_REQUEST_LIMIT,
  type SandboxCommand,
  type SandboxFile,
  type SandboxEnvironment,
  type SandboxSpec,
  REVIEW_NOTES_MAX_BYTES,
} from "./sandbox-runtime.ts";
import {
  builtInCredentialScanner,
  maskCredentials,
  credentialHoldReason,
} from "./local-orchestrator/credential-scan.ts";
import {
  validateScopeRequest,
  type ScopeRequestEvidence,
} from "./local-orchestrator/scope-request.ts";
import { terminalControlPattern } from "./local-orchestrator/display-text.ts";
import type { VerificationSelection } from "./local-orchestrator/model.ts";
import { strictSources } from "./local-orchestrator/proposal-screening.ts";
import {
  checkVerificationSelection,
  selectVerificationSteps,
  stepsIdentity,
  verificationStepCommand,
  verificationStepResults,
  type VerificationChanges,
  type VerificationStep,
} from "./local-orchestrator/verification-steps.ts";
import type {
  PathViolation,
  PathViolationReason,
} from "./local-orchestrator/path-violations.ts";
import {
  verificationExcerptFrame,
  verificationExcerptHeader,
  verificationGapMarker,
  verificationPlainFrame,
  verificationSectionTailBytes,
  verificationTailHeader,
} from "./verification-output.ts";
import {
  HostAuditError,
  type ReviewerPlan,
  type ReviewerRun,
  type TrustedHost,
  type TrustedHostRunOptions,
  type VerificationRun,
  type WorkerRun,
} from "./trusted-host.ts";
import {
  diffWorkspace,
  parseLsTree,
  workspaceFiles,
  WorkspaceSpecialFileError,
  isSafeSymlinkTarget,
  gitBlobOid,
} from "./workspace-tree.ts";

export class WorkerNoChangesError extends Error {
  readonly code: "no-changes" | "needs-scope" = "no-changes";

  constructor() {
    super("Worker did not produce an eligible change");
    this.name = "WorkerNoChangesError";
  }
}

export class WorkerNeedsScopeError extends WorkerNoChangesError {
  override readonly code = "needs-scope" as const;
  readonly scopeRequest: Readonly<ScopeRequestEvidence>;

  constructor({ paths, ...reason }: ScopeRequestEvidence) {
    super();
    this.name = "WorkerNeedsScopeError";
    this.scopeRequest = Object.freeze({
      paths: Object.freeze([...paths]),
      ...reason,
    });
  }
}

export class WorkerScopeViolationError extends Error {
  readonly code = "path-violation";

  readonly violations: PathViolation[];

  constructor(violations: PathViolation[]) {
    super("Worker candidate failed scope checks");
    this.violations = violations;
  }
}

function pathRejectionNote(paths: PathViolation[] = []) {
  return (
    "The host rejected the previous candidate for changes outside the Task or another path violation. Restore the rejected paths to the base. " +
    paths
      .map(({ path, reason }) => `${path} (${reason ?? "path-violation"})`)
      .join(", ")
  );
}

type Review = "pass" | "revise" | "concern";
type VerificationResult = {
  passed: boolean;
  failure?: "verification-infrastructure";
  actorFailure?: ActorFailure;
  selection?: VerificationSelection;
};
type Decision = "approve" | "reject";
export type DecisionOptions = {
  acknowledgeProtected?: readonly string[];
  humanReviewPaths?: readonly string[];
  approvalId?: string;
  answererKind?: "human" | "agent";
  delegated?: boolean;
};
type Event = Parameters<IntegrationJournal["append"]>[1];
type IntegrationGit = Pick<
  LocalGitIntegration,
  | "head"
  | "snapshot"
  | "createCandidate"
  | "diff"
  | "advance"
  | "targetId"
  | "prepareWorkspace"
  | "prepareReviewWorkspace"
  | "cleanupWorkspace"
  | "createCandidateTree"
  | "candidateMessage"
  | "candidateChanges"
  | "listTree"
  | "protectedPaths"
  | "instructionFile"
  | "hasInstructionCommit"
>;
type RunInstructions = Awaited<ReturnType<typeof readInstructionLayers>> & {
  readonly files: readonly SandboxFile[];
};

/** Extra sandbox inputs for model-driven roles. Verification gets none. */
type RoleSandbox = Pick<
  SandboxSpec,
  "tools" | "provider" | "hostTcpPort" | "profile" | "claude"
>;

export type Verification = {
  readonly command: SandboxCommand;
  readonly profile?: ProfileName;
  /** Host-pinned test files, delivered read-only under `suite/`. */
  readonly suite?: readonly SandboxFile[];
  readonly captureFailureTail?: true;
  /** Stable argv for pins created before the configured wrapper collected output. */
  readonly identityArgv?: readonly string[];
  readonly steps?: readonly VerificationStep[];
  readonly changes?: (pin: PinnedCandidate) => Promise<VerificationChanges>;
};

const SUITE_PREFIX = "suite/";
const SUITE_LIMIT = 32;
// Kept within the sandbox file limits, with room for the candidate files and
// review notes that share the same read-only mount.
const SUITE_FILE_BYTES = 256 * 1024;
const SUITE_TOTAL_BYTES = 512 * 1024;

/** Whole-repository mode. `scope` and `protectedPaths` use the workspace-tree
 * convention: a trailing `/` names a directory prefix, anything else one
 * exact file. Without `scope` the Worker may change any path. */
export type TreePlan = {
  readonly scope?: readonly string[];
  readonly protectedPaths?: readonly string[];
};

const SCOPE_LIMIT = 256;
const PROTECTED_LIMIT = 100;
const TREE_PATH_BYTES = 4096;

function workerMessageLines(proposal?: Uint8Array) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(proposal);
  } catch {
    return [];
  }
  return text
    .replace(/[^\P{Cc}\n\t]/gu, "")
    .replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .trim()
    .split("\n");
}

// Lines that could pass for the host marker, including near-copies with
// fullwidth or no brackets or another separator. Only the host writes the
// marker. Prose such as "(agent-bootstrap の設定)" has no separator and stays.
const MARKER_LIKE = /^\s*[[［(（]?\s*agent[-_\s]?bootstrap\s*[:;：；]/iu;

/** Keep whole lines while they fit. Cut the overflowing line at a code point
 * when it could never fit on its own or when only the subject and blank lines
 * were kept, so one long body paragraph is not dropped entirely. */
function truncateWorkerMessage(text: string, budget: number): string {
  let kept = "";
  let size = 0;
  let bodyKept = false;
  for (const [index, line] of text.split("\n").entries()) {
    const separator = index === 0 ? "" : "\n";
    const lineBytes = Buffer.byteLength(line);
    const remaining = budget - size - separator.length;
    if (lineBytes <= remaining) {
      kept += separator + line;
      size += separator.length + lineBytes;
      if (index > 0 && line.trim()) bodyKept = true;
      continue;
    }
    if ((lineBytes > budget || !bodyKept) && remaining > 0) {
      kept += separator;
      let available = remaining;
      for (const character of line) {
        available -= Buffer.byteLength(character);
        if (available < 0) break;
        kept += character;
      }
    }
    break;
  }
  return kept.trimEnd();
}

function truncationMarker(from: number, to: number): string {
  return `\n\n[agent-bootstrap: commit message truncated from ${from} to ${to} bytes]`;
}

export function workerCommitCandidateMessage(
  run: string,
  proposal?: Uint8Array,
  rules?: CommitConvention,
): { message: string; truncated?: { from: number; to: number } } | undefined {
  const trailer = `\n\nAgent-Bootstrap-Worker-Run: ${run}\n`;
  const defaultSubject = `Candidate from Worker run ${run}`;
  const [subject = "", ...body] = workerMessageLines(proposal);
  if (rules && !validCommitSubject(subject.trimEnd(), rules)) return undefined;
  const forgedSubject =
    !rules &&
    (isCommitMessageTrailer(subject) ||
      MARKER_LIKE.test(visibleCommitMessageLine(subject)));
  const lines = [
    ...(forgedSubject
      ? []
      : [
          rules
            ? subject.trimEnd()
            : [...subject].slice(0, commitSubjectLimit).join(""),
        ]),
    ...body.filter(
      (line) =>
        !isCommitMessageTrailer(line) &&
        !MARKER_LIKE.test(visibleCommitMessageLine(line)),
    ),
  ];
  const text = lines.join("\n").trimEnd();
  const from = Buffer.byteLength(text);
  // Keep the replacement subject outside the Worker byte counts.
  const prefix = forgedSubject && text ? `${defaultSubject}\n` : "";
  const available =
    CANDIDATE_COMMIT_MESSAGE_LIMIT - Buffer.byteLength(prefix + trailer);
  if (from <= Math.min(WORKER_COMMIT_MESSAGE_BYTES, available))
    return { message: `${prefix}${text || defaultSubject}${trailer}` };
  const budget = Math.min(
    WORKER_COMMIT_MESSAGE_BYTES,
    available - Buffer.byteLength(truncationMarker(from, from)),
  );
  const kept = truncateWorkerMessage(text, budget);
  const to = Buffer.byteLength(kept);
  const message = `${kept ? prefix + kept : defaultSubject}${truncationMarker(from, to)}${trailer}`;
  return { message, truncated: { from, to } };
}

/** Exported for unit tests; candidates use workerCommitCandidateMessage. */
export function workerCommitMessage(
  run: string,
  proposal?: Uint8Array,
  rules?: CommitConvention,
): string | undefined {
  return workerCommitCandidateMessage(run, proposal, rules)?.message;
}

function copyTreePaths(
  value: readonly string[] | undefined,
  limit: number,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > limit)
    throw new Error("Invalid tree plan");
  const seen = new Set<string>();
  return value.map((entry) => {
    const name = typeof entry === "string" ? entry.replace(/\/$/, "") : "";
    if (
      typeof entry !== "string" ||
      !name ||
      Buffer.byteLength(entry) > TREE_PATH_BYTES ||
      /[\0\\]/.test(entry) ||
      name.startsWith("/") ||
      name.split("/").some((part) => !part || part === "." || part === "..") ||
      seen.has(entry)
    )
      throw new Error("Invalid tree plan");
    seen.add(entry);
    return entry;
  });
}

function copyTree(input: TreePlan): TreePlan {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid tree plan");
  const scope = copyTreePaths(input.scope, SCOPE_LIMIT);
  const protectedPaths = copyTreePaths(input.protectedPaths, PROTECTED_LIMIT);
  return {
    ...(scope ? { scope } : {}),
    ...(protectedPaths ? { protectedPaths } : {}),
  };
}

export type EnsureTaskEnvironment = (input: {
  role: "Executor" | "Verification";
  commit: string;
  profile: ProfileName | undefined;
  executionId: string | undefined;
  signal?: AbortSignal;
}) => Promise<{ environment: SandboxEnvironment; release(): void } | undefined>;

export const environmentLockMismatchNote =
  "The dependency declarations and bun.lock disagree. Make them consistent before Verification runs again.";
export const environmentOutputCollisionNote =
  "Remove generated dependency directories from the change before Verification runs again.";

type EnvironmentCandidate = {
  candidate: string;
  changedPaths: readonly string[];
  /**
   * Changed key files outside the Task paths, covered for the Provisioner's
   * update only. Executor edits to them still need ordinary scope growth.
   */
  implicitPaths?: readonly string[];
};

export class WorkerCheckpointSaved extends Error {}

type Plan = {
  readonly executorCheckpoint?: {
    readonly previous: () => string | undefined;
    readonly authorize: (
      note: string | undefined,
      bytes: number,
      question: boolean,
    ) => void;
    readonly withhold: (reason: "credential-leak" | "scan-incomplete") => void;
    readonly save: (
      commit: string,
      note: string | undefined,
      question?: CapturedQuestion,
      rejection?: ExecutorQuestionRejection,
    ) => void;
  };
  readonly operatorInstruction?: Uint8Array;
  /** Host-framed Task fields for the Worker and Reviewer, as data. */
  readonly taskFields?: Uint8Array;
  /** The pinned Goal base can differ from the current integration head. */
  readonly instructionLayersBase?: string | null;
  readonly readProjectInstructions?: () => ProjectInstructionLayer | null;
  readonly recordInstructionLayers?: (
    role: "Worker" | "Reviewer",
    layers: InstructionLayersRecord,
  ) => void | Promise<void>;
  readonly instructionLayerHarnesses?: Readonly<
    Partial<Record<"Worker" | "Reviewer", "claude" | "codex">>
  >;
  readonly ensureEnvironment?: EnsureTaskEnvironment;
  readonly previousAttempt?: IntegrationJournal;
  readonly continuationEnvironment?: EnvironmentCandidate;
  readonly prepareEnvironmentUpdate?: (
    base: string,
    id: string,
    previous?: EnvironmentCandidate,
  ) => Promise<EnvironmentCandidate>;
  readonly resolveCandidate?: (
    pin: PinnedCandidate,
    executorBase: string,
    id: string,
    authorize: (paths?: readonly string[]) => Promise<void>,
  ) => Promise<{
    candidate: string;
    held?: Awaited<ReturnType<EnsureTaskEnvironment>>;
  }>;
  readonly packageDiff?: (
    pin: PinnedCandidate,
    id: string,
    record: boolean,
  ) => Promise<PackageDiff>;
  readonly rebaseEnvironment?: (
    base: string,
    id: string,
  ) => Promise<EnvironmentCandidate>;
  /** Single-file mode: one top-level file. Exclusive with `tree`. */
  readonly path?: string;
  /** Tree mode: the Worker edits a whole repository workspace. */
  readonly tree?: TreePlan;
  /** Task paths when the legacy caller checks scope on the candidate tree. */
  readonly scopeRequestPaths?: readonly string[];
  /** Report changes outside the Task plan and ignore legacy scope requests. */
  readonly advisoryTaskPaths?: readonly string[];
  readonly scopeRequestHumanPaths?: (
    paths: readonly string[],
  ) => readonly string[];
  readonly workerHumanPathRules?: () => {
    readonly humanReview: {
      readonly defaults: readonly string[];
      readonly privatePatterns: readonly string[];
    };
    readonly protectedPaths: readonly string[];
    readonly scopeGrowthOff: boolean;
  };
  readonly scopeGrowthGoalPaths?: readonly string[];
  readonly scopeGrants?: (pin: PinnedCandidate) => readonly ScopeGrant[];
  readonly commits?: CommitConvention;
  /** Live host policy for integration approval, independent of the reviewed tree. */
  readonly readProtectedPaths?: () => readonly string[];
  readonly worker: SandboxCommand;
  readonly reviewer: SandboxCommand;
  readonly verification?: Verification | undefined;
  readonly allowUnverified?: true;
  readonly workerSandbox?: RoleSandbox;
  readonly reviewerSandbox?: RoleSandbox;
  readonly reviewerFiles?: (
    id: string | undefined,
  ) => Promise<readonly SandboxFile[]>;
  readonly reviewerGoalContext?: (id: string | undefined) => Promise<{
    files: readonly SandboxFile[];
    assignedCriterionIds: readonly string[];
  }>;
  readonly reviewerPullRequest?: (
    pin: PinnedCandidate,
    message: Uint8Array,
  ) => Promise<{
    file: SandboxFile;
    digest: string;
    descriptionDigest: string;
  }>;
  readonly workerHostServices?: readonly HostService[];
  readonly scanCandidate?: (
    ...text: readonly (string | Uint8Array)[]
  ) => Promise<void>;
  readonly onWorkerStderr?: TrustedHostRunOptions["onWorkerStderr"];
  readonly workerReport?: () => Uint8Array | undefined;
  readonly reviewerHostServices?: readonly HostService[];
  readonly reviewerSession?: {
    start(runId: string): SandboxCommand;
    resume(
      run: ReviewerRun,
      prompt: string,
      timeoutMs: number,
    ): Promise<SandboxCommand | undefined>;
  };
  readonly recordReviewAnswer?: (
    event: Extract<Event, { kind: "review.answer" }>,
  ) => void;
  /** The harness rejected the transport envelope. Supply metadata only. */
  readonly rejectedReviewerOutput?: (
    response: Uint8Array,
    answerLimit: number,
    allowErrorCorrection: boolean,
  ) =>
    | (ReviewAnswerInvalid & {
        facts?: ReturnType<typeof reviewAnswerFacts>;
        recoverableError?: true;
      })
    | { executionFailed: true };
  /** Maps the Reviewer's raw stdout to the review JSON, for harnesses that
   * wrap their answer (for example a CLI result object). Verification output
   * is never transformed. */
  readonly reviewerOutput?: (
    response: Uint8Array | undefined,
  ) => Uint8Array | undefined;
};

const roleSandbox = (extra?: RoleSandbox): RoleSandbox => ({
  ...(extra?.tools ? { tools: extra.tools.map((tool) => ({ ...tool })) } : {}),
  ...(extra?.provider ? { provider: { ...extra.provider } } : {}),
  ...(extra?.claude ? { claude: true } : {}),
  ...(extra?.hostTcpPort !== undefined
    ? { hostTcpPort: extra.hostTcpPort }
    : {}),
  ...(extra?.profile !== undefined ? { profile: extra.profile } : {}),
});

function copyVerification(input: Verification): Verification {
  if (!input || typeof input !== "object" || !input.command)
    throw new Error("Invalid verification plan");
  const suite = input.suite ?? [];
  if (!Array.isArray(suite) || suite.length > SUITE_LIMIT)
    throw new Error("Invalid verification suite");
  const seen = new Set<string>();
  const files = suite.map((file) => {
    const path = file?.path;
    if (
      typeof path !== "string" ||
      !path ||
      path.startsWith("/") ||
      path.split("/").some((part) => !part || part === "." || part === "..") ||
      seen.has(path) ||
      !(file.bytes instanceof Uint8Array)
    )
      throw new Error("Invalid verification suite");
    seen.add(path);
    if (file.bytes.byteLength > SUITE_FILE_BYTES)
      throw new Error("Invalid verification suite");
    return { path, bytes: new Uint8Array(file.bytes) };
  });
  if (
    files.reduce((total, file) => total + file.bytes.byteLength, 0) >
    SUITE_TOTAL_BYTES
  )
    throw new Error("Invalid verification suite");
  return {
    command: { ...input.command, argv: [...input.command.argv] },
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
    ...(files.length ? { suite: files } : {}),
    ...(input.captureFailureTail ? { captureFailureTail: true } : {}),
    ...(input.steps
      ? {
          identityArgv: stepsIdentity(
            input.steps,
            input.command.argv[3] === "verify-root" ? "verify-root" : "verify",
          ),
        }
      : input.identityArgv
        ? { identityArgv: [...input.identityArgv] }
        : {}),
    ...(input.steps && {
      steps: input.steps.map((step) => ({
        ...step,
        argv: [...step.argv],
        ...(step.triggers && { triggers: [...step.triggers] }),
      })),
      ...(input.changes && { changes: input.changes }),
    }),
  };
}

export type PinnedCandidate = {
  readonly base: string;
  readonly candidate: string;
  readonly digest: string;
};

const sha256 = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex");

const NO_NOTES = sha256("");
const MISSING_ANSWER_NOTE = "Reviewer returned no answer.";
const INVALID_ANSWER_NOTE = "Reviewer answer was not valid review JSON.";
const WEAKENED_ANSWER_NOTE =
  "Reviewer correction weakened the original review.";
// Diagnostics for the operator. A revision does not forward them to the Worker.
const DIAGNOSTIC_NOTES = new Set(
  [MISSING_ANSWER_NOTE, INVALID_ANSWER_NOTE, WEAKENED_ANSWER_NOTE].map((note) =>
    sha256(note),
  ),
);
export function isReviewerDiagnosticNote(note: string) {
  return DIAGNOSTIC_NOTES.has(sha256(note));
}
const verificationOutputHeading = "Untrusted Verification output";
const verificationHeadings = new Set([
  verificationOutputHeading,
  verificationExcerptHeader.trimEnd(),
  verificationTailHeader.trimEnd(),
]);
const guestVerificationHeading = new RegExp(
  `^[ \\t]*(?:${[...verificationHeadings].join("|")})[ \\t]*$`,
  "gm",
);

async function screenDiagnostic(
  raw: Uint8Array,
  scan: Plan["scanCandidate"],
): Promise<string | undefined> {
  const text = new TextDecoder()
    .decode(raw)
    .replace(terminalControlPattern(), (char) =>
      char === "\n" || char === "\t" ? char : "",
    );
  const masked = await maskCredentials(text, [], scan);
  return masked?.text;
}

async function screenVerificationSection(
  raw: Uint8Array,
  scan: Plan["scanCandidate"],
) {
  return (await screenDiagnostic(raw, scan))?.replace(
    guestVerificationHeading,
    "> $&",
  );
}

function utf8Tail(text: string, limit: number) {
  const bytes = Buffer.from(text);
  let start = Math.max(0, bytes.length - limit);
  while ((bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start);
}

function boundVerificationTail(text: string, limit: number): string {
  const bytes = utf8Tail(text, limit);
  const bounded = bytes.toString("utf8");
  if (bytes.length < Buffer.byteLength(text)) {
    // The byte cap may have removed the quote from the new first line.
    const newline = bounded.indexOf("\n");
    const firstLine = newline === -1 ? bounded : bounded.slice(0, newline);
    if (verificationHeadings.has(firstLine.trim()))
      return newline === -1 ? "" : bounded.slice(newline + 1);
  }
  return bounded;
}

async function screenedVerificationTail(
  input: Uint8Array,
  scan: Plan["scanCandidate"],
  limit: number,
): Promise<string | undefined> {
  const raw = Buffer.from(input);
  const excerptStart = verificationExcerptFrame + verificationExcerptHeader;
  if (raw.indexOf(excerptStart) === 0) {
    const separator = raw.indexOf(
      "\n" + verificationTailHeader,
      excerptStart.length,
    );
    if (separator !== -1) {
      const excerpt = await screenVerificationSection(
        raw.subarray(excerptStart.length, separator + 1),
        scan,
      );
      const tail = await screenVerificationSection(
        raw.subarray(separator + 1 + verificationTailHeader.length),
        scan,
      );
      if (!excerpt?.trim() || tail === undefined) return;
      const excerptLimit =
        limit -
        verificationSectionTailBytes -
        verificationExcerptHeader.length -
        verificationTailHeader.length -
        1;
      const bytes = Buffer.from(excerpt);
      const omission = verificationGapMarker + "\n";
      let head = excerpt;
      if (bytes.length > excerptLimit) {
        const newline = bytes.lastIndexOf(
          0x0a,
          excerptLimit - Buffer.byteLength(omission) - 1,
        );
        head = bytes.subarray(0, newline + 1).toString("utf8") + omission;
      }
      return (
        verificationExcerptHeader +
        (head.endsWith("\n") ? head : head + "\n") +
        verificationTailHeader +
        boundVerificationTail(tail, verificationSectionTailBytes)
      );
    }
  }

  let start =
    raw.indexOf(verificationPlainFrame) === 0
      ? verificationPlainFrame.length
      : 0;
  // A full-sized plain tail may start partway through a credential.
  if (raw.length === VERIFICATION_TAIL_LIMIT) {
    const newline = raw.indexOf(0x0a, start);
    if (newline === -1) return;
    start = newline + 1;
  }
  const screened = await screenVerificationSection(raw.subarray(start), scan);
  return screened?.trim() ? boundVerificationTail(screened, limit) : undefined;
}

type Tests = { passed: number; failed: number };

function workerFailure(worker: WorkerRun): ExecutorFailureReason | undefined {
  if (worker.outcome === "timed-out") return "executor-timeout";
  if (worker.code) return "executor-failed";
  if (worker.collectionFailed) return "collection-failed";
  if (worker.outcome !== "ok") return "executor-failed";
}

/** The verdict and `tests` are self-reported by a VM that also runs the
 * candidate code, which can print a forged pass. Verification catches honest
 * failures; Reviewer and human approval remain the integration gate.
 *
 * Verification accepts exactly `{"review": "pass" | "revise"}` in at most
 * 128 bytes, or that plus a bounded `tests` summary in at most 4096 bytes.
 * Anything else, or a pass with failing tests, is a concern. */
export function verificationResult(run: VerificationRun): {
  review: Review;
  tests?: Tests;
  infrastructure?: NonNullable<VerificationRun["infrastructureFailure"]> & {
    sandboxOutcome: "failed" | "cancelled";
  };
} {
  const concern = { review: "concern" as Review };
  const { outcome } = run;
  if (
    run.infrastructureFailure &&
    (outcome === "failed" || outcome === "cancelled")
  )
    return {
      ...concern,
      infrastructure: { ...run.infrastructureFailure, sandboxOutcome: outcome },
    };
  const bytes = run.response;
  if (run.outcome !== "ok" || !bytes || bytes.length > 4096) return concern;
  try {
    const result = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (!result || Array.isArray(result) || typeof result !== "object")
      return concern;
    const keys = Object.keys(result);
    const review = result.review;
    if (review !== "pass" && review !== "revise") return concern;
    if (keys.length === 1) return bytes.length <= 128 ? { review } : concern;
    if (keys.length !== 2 || !Object.hasOwn(result, "tests")) return concern;
    const tests = result.tests;
    if (!tests || Array.isArray(tests) || typeof tests !== "object")
      return concern;
    const keyList = Object.keys(tests).sort().join(",");
    const { passed, failed, failures } = tests;
    const count = (value: unknown): value is number =>
      Number.isSafeInteger(value) &&
      (value as number) >= 0 &&
      (value as number) <= 100_000;
    if (
      keyList !== "failed,failures,passed" ||
      !count(passed) ||
      !count(failed) ||
      !Array.isArray(failures) ||
      failures.length > 20 ||
      failures.some(
        (failure) =>
          typeof failure !== "string" ||
          failure.length > 200 ||
          !/^[\x20-\x7e]*$/.test(failure),
      ) ||
      (review === "pass" && failed > 0)
    )
      return concern;
    return { review, tests: { passed, failed } };
  } catch {
    return concern;
  }
}

type ReviewAnswerInvalid = {
  reason: ReviewAnswerRejection;
  answerBytes: number;
};

type ParsedReview = {
  review: Review;
  executionFailed?: true;
  recoverableError?: true;
  notes?: string;
  criteria?: AssessedCriterion[];
  criterionEvidence?: string[];
  invalid?: ReviewAnswerInvalid;
  facts?: ReturnType<typeof reviewAnswerFacts>;
};

function reviewResult(
  bytes: Uint8Array | undefined,
  assignedCriterionIds: readonly string[] | undefined,
): ParsedReview {
  let result: unknown;
  let facts: ReturnType<typeof reviewAnswerFacts> | undefined;
  const invalid = (reason: ReviewAnswerRejection): ParsedReview => ({
    review: "concern",
    notes:
      reason === "missing-answer" ? MISSING_ANSWER_NOTE : INVALID_ANSWER_NOTE,
    invalid: { reason, answerBytes: bytes?.byteLength ?? 0 },
    facts: facts ?? reviewAnswerFacts(result),
  });
  if (!bytes?.length) return invalid("missing-answer");
  const oversized = bytes.length > REVIEW_ANSWER_LIMIT_BYTES;
  // The 64 KiB CLI envelope bounds metadata recovery even for oversized answers.
  if (bytes.length > 64 * 1024) return invalid("answer-too-long");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    if (oversized)
      facts = incompleteReviewAnswerFacts(new TextDecoder().decode(bytes));
    return invalid(oversized ? "answer-too-long" : "not-utf8");
  }
  try {
    result = JSON.parse(text);
  } catch {
    facts = incompleteReviewAnswerFacts(text);
    return invalid(oversized ? "answer-too-long" : "not-json");
  }
  if (oversized) return invalid("answer-too-long");
  if (!result || Array.isArray(result) || typeof result !== "object")
    return invalid("bad-review");
  const { review, notes, criteria, ...extra } = result as Record<
    string,
    unknown
  >;
  if (Object.keys(extra).length) return invalid("extra-keys");
  if (review !== "pass" && review !== "revise") return invalid("bad-review");
  if (notes !== undefined && typeof notes !== "string")
    return invalid("bad-notes");
  const nonblankNotes = notes?.trim() ? notes : undefined;
  if (nonblankNotes !== undefined) {
    if (nonblankNotes.includes("\0")) return invalid("bad-notes");
    if (Buffer.byteLength(nonblankNotes) > NOTE_LIMIT_BYTES)
      return invalid("notes-too-long");
  }
  if (
    !assignedCriterionIds &&
    (criteria === undefined
      ? bytes.length
      : Buffer.byteLength(JSON.stringify({ review, notes }))) >
      LEGACY_REVIEW_ANSWER_LIMIT_BYTES
  )
    return invalid("answer-too-long");
  const answer = {
    review,
    ...(nonblankNotes !== undefined && { notes: nonblankNotes }),
  } as const;
  if (!assignedCriterionIds || criteria === undefined)
    return { ...answer, facts: reviewAnswerFacts(result) };
  if (!validReviewCriteria(criteria)) return invalid("bad-criteria");
  const assessed = assessReviewCriteria(criteria, assignedCriterionIds);
  return {
    ...answer,
    facts: reviewAnswerFacts({ review, criteria: assessed }),
    criteria: assessed,
    criterionEvidence: criteria.map(({ evidence }) => evidence),
  };
}

function samePin(a: PinnedCandidate, b: PinnedCandidate): boolean {
  return (
    a.base === b.base && a.candidate === b.candidate && a.digest === b.digest
  );
}

/** The current candidate is the most recent one. Earlier candidates and any
 * decisions about them never qualify for review, approval or integration. */
function candidatePin(
  events: IntegrationEvent[],
  target: string,
): PinnedCandidate {
  const requested = events[0];
  const candidate = events.findLast(
    (event) => event.kind === "candidate.created",
  );
  if (
    !requested ||
    requested.kind !== "requested" ||
    requested.target !== target ||
    !candidate
  )
    throw new Error("Integration evidence is incomplete");
  return {
    base: requested.base,
    candidate: candidate.candidate,
    digest: candidate.digest,
  };
}

function preReviewVerification(
  events: IntegrationEvent[],
  pin: PinnedCandidate,
) {
  const phases = events.filter(({ kind }) => kind !== "scope.granted");
  const [before, authorized, finished] = phases.slice(-3);
  const created =
    before?.kind === "environment.resolve-authorized" &&
    before.digest === pin.digest
      ? phases.at(-4)
      : before;
  if (
    created?.kind === "candidate.created" &&
    created.candidate === pin.candidate &&
    created.digest === pin.digest &&
    authorized?.kind === "verification.authorized" &&
    samePin(authorized, pin) &&
    finished?.kind === "verification.finished" &&
    finished.digest === pin.digest
  )
    return finished;
  return undefined;
}

function latestPin(events: IntegrationEvent[], target: string) {
  const pin = candidatePin(events, target);
  const created = events.findLastIndex(
    (event) => event.kind === "candidate.created",
  );
  const index = events.findLastIndex(
    (event) => event.kind === "review.submitted",
  );
  const review = events[index];
  if (
    index < created ||
    review?.kind !== "review.submitted" ||
    review.digest !== pin.digest
  )
    throw new Error("Integration evidence is incomplete");
  return { pin, review: review.review, run: review.run };
}

export class WorkerPathRulesTooLargeError extends Error {
  readonly code = "worker-path-rules-too-large";

  constructor() {
    super("Worker human-path-rules.json exceeds 64 KiB");
  }
}

/** Host-only authority. Worker, Reviewer and verification get separate VMs.
 * The caller of decide must enforce the host approval policy. */
export class ReviewedIntegration {
  readonly #git: IntegrationGit;
  readonly #host: Pick<
    TrustedHost,
    "runWorker" | "runReviewer" | "runVerification"
  >;
  readonly #journal: IntegrationJournal;
  readonly #plan: Plan;

  constructor(
    git: IntegrationGit,
    host: Pick<TrustedHost, "runWorker" | "runReviewer" | "runVerification">,
    journal: IntegrationJournal,
    plan: Plan,
  ) {
    this.#git = git;
    this.#host = host;
    this.#journal = journal;
    const copy = (command: SandboxCommand) => ({
      ...command,
      argv: [...command.argv],
    });
    const verification =
      plan.verification && copyVerification(plan.verification);
    if (!verification && plan.allowUnverified !== true)
      throw new Error("Verification is required");
    if ((plan.path === undefined) === (plan.tree === undefined))
      throw new Error("A plan needs exactly one of path and tree");
    this.#plan = {
      ...(plan.instructionLayersBase !== undefined && {
        instructionLayersBase: plan.instructionLayersBase,
      }),
      ...(plan.readProjectInstructions && {
        readProjectInstructions: plan.readProjectInstructions,
      }),
      ...(plan.recordInstructionLayers && {
        recordInstructionLayers: plan.recordInstructionLayers,
      }),
      ...(plan.instructionLayerHarnesses && {
        instructionLayerHarnesses: { ...plan.instructionLayerHarnesses },
      }),
      ...(plan.operatorInstruction && {
        operatorInstruction: new Uint8Array(plan.operatorInstruction),
      }),
      ...(plan.taskFields && {
        taskFields: new Uint8Array(plan.taskFields),
      }),
      ...(plan.path !== undefined ? { path: plan.path } : {}),
      ...(plan.tree !== undefined ? { tree: copyTree(plan.tree) } : {}),
      ...(plan.scopeGrowthGoalPaths && {
        scopeGrowthGoalPaths: [...plan.scopeGrowthGoalPaths],
      }),
      ...(plan.scopeGrants && { scopeGrants: plan.scopeGrants }),
      ...(plan.scopeRequestHumanPaths && {
        scopeRequestHumanPaths: plan.scopeRequestHumanPaths,
      }),
      ...(plan.workerHumanPathRules && {
        workerHumanPathRules: plan.workerHumanPathRules,
      }),
      ...(plan.scopeRequestPaths && {
        scopeRequestPaths: [...plan.scopeRequestPaths],
      }),
      ...(plan.advisoryTaskPaths && {
        advisoryTaskPaths: [...plan.advisoryTaskPaths],
      }),
      ...(plan.commits && { commits: plan.commits }),
      ...(plan.readProtectedPaths && {
        readProtectedPaths: plan.readProtectedPaths,
      }),
      ...(plan.prepareEnvironmentUpdate && {
        prepareEnvironmentUpdate: plan.prepareEnvironmentUpdate,
        previousAttempt: plan.previousAttempt,
      }),
      ...(plan.resolveCandidate && { resolveCandidate: plan.resolveCandidate }),
      ...(plan.packageDiff && { packageDiff: plan.packageDiff }),
      ...(plan.rebaseEnvironment && {
        rebaseEnvironment: plan.rebaseEnvironment,
      }),
      ...(plan.ensureEnvironment
        ? { ensureEnvironment: plan.ensureEnvironment }
        : {}),
      worker: copy(plan.worker),
      ...(plan.continuationEnvironment && {
        continuationEnvironment: plan.continuationEnvironment,
      }),
      ...(plan.executorCheckpoint && {
        executorCheckpoint: plan.executorCheckpoint,
      }),
      reviewer: copy(plan.reviewer),
      verification,
      ...(plan.allowUnverified ? { allowUnverified: true } : {}),
      workerSandbox: roleSandbox(plan.workerSandbox),
      onWorkerStderr: plan.onWorkerStderr,
      ...(plan.workerReport && { workerReport: plan.workerReport }),
      ...(plan.scanCandidate ? { scanCandidate: plan.scanCandidate } : {}),
      reviewerSandbox: roleSandbox(plan.reviewerSandbox),
      ...(plan.reviewerFiles && { reviewerFiles: plan.reviewerFiles }),
      ...(plan.reviewerGoalContext && {
        reviewerGoalContext: plan.reviewerGoalContext,
      }),
      ...(plan.reviewerPullRequest && {
        reviewerPullRequest: plan.reviewerPullRequest,
      }),
      ...(plan.workerHostServices
        ? {
            workerHostServices: plan.workerHostServices.map((service) => ({
              ...service,
            })),
          }
        : {}),
      ...(plan.reviewerHostServices
        ? {
            reviewerHostServices: plan.reviewerHostServices.map((service) => ({
              ...service,
            })),
          }
        : {}),
      ...(plan.reviewerOutput && { reviewerOutput: plan.reviewerOutput }),
      ...(plan.rejectedReviewerOutput && {
        rejectedReviewerOutput: plan.rejectedReviewerOutput,
      }),
      ...(plan.reviewerSession && { reviewerSession: plan.reviewerSession }),
      ...(plan.recordReviewAnswer && {
        recordReviewAnswer: plan.recordReviewAnswer,
      }),
    };
  }

  #workerOptions(): TrustedHostRunOptions | undefined {
    const { workerHostServices, onWorkerStderr } = this.#plan;
    if (!workerHostServices && !onWorkerStderr) return undefined;
    return {
      ...(workerHostServices ? { hostServices: workerHostServices } : {}),
      ...(onWorkerStderr ? { onWorkerStderr } : {}),
    };
  }

  async #target() {
    const { path, tree, verification } = this.#plan;
    const sorted = (list?: readonly string[]) =>
      list ? [...list].sort() : null;
    return sha256(
      JSON.stringify([
        await this.#git.targetId(),
        path ?? null,
        tree ? "tree" : "file",
        sorted(tree?.scope),
        sorted(tree?.protectedPaths),
        // identityArgv is host-only and must never come from config. Deliberately
        // assign a new value if the wrapper's meaning changes.
        verification?.identityArgv ?? verification?.command.argv ?? null,
        verification?.command.timeoutMs ?? null,
        verification?.profile ?? "base",
        (verification?.suite ?? []).map((file) => [
          file.path,
          sha256(file.bytes),
        ]),
      ]),
    );
  }

  #writer(priorCount: number) {
    return async (event: Event) => {
      await this.#journal.append(priorCount, event);
      priorCount++;
    };
  }

  async #denyWorker(
    append: (event: Event) => Promise<void>,
    reason: ExecutorFailureReason,
    rejectedPaths?: PathViolation[],
  ) {
    const scan = this.#plan.scanCandidate ?? builtInCredentialScanner;
    const raw = this.#plan.workerReport?.();
    const screened = raw && (await screenDiagnostic(raw, scan));
    const bounded =
      screened &&
      utf8Tail(screened, EXECUTOR_REPORT_LIMIT_BYTES).toString("utf8");
    let notes: string | undefined;
    if (bounded?.trim()) {
      try {
        await scan(bounded, JSON.stringify(bounded));
        notes = await this.#journal.saveNote(
          bounded,
          EXECUTOR_REPORT_LIMIT_BYTES,
        );
      } catch {
        // A withheld or unavailable report must not suppress the denial.
      }
    }
    let paths: string | undefined;
    if (rejectedPaths?.length) {
      const text = JSON.stringify(rejectedPaths);
      try {
        await scan(text, ...rejectedPaths.map(({ path }) => path));
        paths = await this.#journal.saveNote(
          text,
          EXECUTOR_PATHS_NOTE_LIMIT_BYTES,
        );
      } catch {
        // Keep the rejection reason when paths cannot be recorded.
      }
    }
    await append({
      kind: "denied",
      reason,
      ...(notes && { notes }),
      ...(paths && { paths }),
    });
  }

  async #recordScopeRequest(
    append: (event: Event) => Promise<void>,
    base: string,
    artifacts: WorkerRun["artifacts"],
  ): Promise<WorkerNoChangesError> {
    if (!artifacts?.scopeRequest && !artifacts?.scopeRequestUnavailable)
      return new WorkerNoChangesError();
    try {
      const signal = artifacts.scopeRequest
        ? await validateScopeRequest(
            artifacts.scopeRequest,
            this.#plan.advisoryTaskPaths
              ? []
              : (this.#plan.scopeRequestPaths ?? this.#plan.tree?.scope),
            parseLsTree(await this.#git.listTree(base)).keys(),
            this.#plan.scanCandidate,
            this.#plan.scopeRequestHumanPaths,
          )
        : ({ status: "invalid", cause: "unavailable" } as const);
      if (signal.status === "invalid") {
        await append({ kind: "scope.requested", ...signal });
        return new WorkerNoChangesError();
      }
      const reasonDigest = await this.#journal.saveNote(
        signal.reason,
        WORKER_SCOPE_REQUEST_LIMIT,
        true,
      );
      const evidence = {
        paths: signal.paths,
        reasonDigest,
        reasonBytes: Buffer.byteLength(signal.reason),
      };
      await append({
        kind: "scope.requested",
        status: "valid",
        ...evidence,
        notes: reasonDigest,
      });
      return new WorkerNeedsScopeError(evidence);
    } catch (error) {
      if (this.#plan.advisoryTaskPaths) {
        if (error instanceof IntegrationJournalWriteError) throw error;
        throw new IntegrationJournalWriteError(error);
      }
      try {
        await append({
          kind: "scope.requested",
          status: "invalid",
          cause: "evidence-unavailable",
        });
      } catch {
        // Failure to record evidence leaves the existing denial in effect.
      }
      return new WorkerNoChangesError();
    }
  }

  async #readInstructions(role: "Worker" | "Reviewer") {
    const base = this.#plan.instructionLayersBase;
    if (base === undefined) return;
    if (base === null || !(await this.#git.hasInstructionCommit(base)))
      throw new InstructionLayerError(
        "instruction-layer-unreadable",
        null,
        "goal-base",
      );
    const repoLayers = await readInstructionLayers(
      this.#git,
      base,
      role,
      "goal-base",
    );
    const project = readProjectInstructionLayer(
      this.#plan.readProjectInstructions,
    );
    const instructions = project
      ? { ...repoLayers, ...repoLayers.reassemble(project) }
      : repoLayers;
    await (this.#plan.scanCandidate ?? builtInCredentialScanner)(
      instructions.bytes,
    );
    return {
      ...instructions,
      files: instructionLayerFiles(
        instructions,
        this.#plan.instructionLayerHarnesses?.[role],
        "goal-base",
      ),
    };
  }

  async #recordInstructionLayers(
    role: "Worker" | "Reviewer",
    instructions: RunInstructions | undefined,
  ) {
    if (!instructions) return;
    if (!this.#plan.recordInstructionLayers)
      throw new Error("Missing instruction layer audit hook");
    await this.#plan.recordInstructionLayers(
      role,
      instructionLayersRecord(instructions),
    );
  }

  async #review(
    pin: PinnedCandidate,
    diff: Uint8Array,
    instructions: RunInstructions | undefined,
    message: Uint8Array | undefined,
    prFile: SandboxFile | undefined,
    append: (event: Event) => Promise<void>,
    id?: string,
  ) {
    const tree = this.#plan.tree;
    const files = tree ? [] : await this.#candidateFiles(pin, diff);
    if (instructions) files.push(...instructions.files);
    const goalPaths = this.#plan.scopeGrowthGoalPaths;
    const taskPaths = this.#plan.advisoryTaskPaths;
    const changes =
      tree || goalPaths || taskPaths
        ? await this.#git.candidateChanges(pin.base, pin.candidate)
        : [];
    for (const [file, plannedPaths] of [
      ["outside-goal.json", goalPaths],
      ["outside-task.json", taskPaths],
    ] as const) {
      if (!plannedPaths) continue;
      const paths = changes
        .map(({ path }) => path)
        .filter((path) => !allowsPath(plannedPaths, path));
      const json = JSON.stringify(paths);
      await (this.#plan.scanCandidate ?? builtInCredentialScanner)(
        ...paths,
        json,
      );
      if (paths.length)
        files.push({
          path: file,
          bytes: Buffer.from(json),
        });
    }
    const grants = this.#plan.scopeGrants?.(pin);
    if (grants?.length)
      files.push({
        path: "scope-grants.json",
        bytes: Buffer.from(JSON.stringify(grants)),
      });
    files.push(...(await this.#taskFieldsFiles()), ...this.#operatorFiles());
    if (this.#plan.reviewerFiles)
      files.push(...(await this.#plan.reviewerFiles(id)));
    const goalContext = await this.#plan.reviewerGoalContext?.(id);
    if (goalContext) files.push(...goalContext.files);
    if (message) files.push({ path: "candidate.message", bytes: message });
    if (prFile) files.push(prFile);
    if (id && this.#plan.packageDiff) {
      const { added, removed, changed } = await this.#plan.packageDiff(
        pin,
        id,
        !this.#plan.verification,
      );
      if (added.length || removed.length || changed.length) {
        files.push({
          path: "candidate.packages.json",
          bytes: Buffer.from(
            JSON.stringify(summarizePackageDiff({ added, removed, changed })),
          ),
        });
      }
    }
    let omitted = 0;
    let undeterminable = 0;
    const prepared = tree
      ? await this.#git.prepareReviewWorkspace(pin.base, pin.candidate)
      : undefined;
    try {
      if (prepared) {
        const paths = changes.map(({ path }) => path);
        const review = candidateReviewFiles({
          ...pin,
          checkout: true,
          ...(prepared.baseTree && { baseCheckout: true }),
          ...(prepared.baseTreeFailure && {
            baseCheckoutUnavailable: prepared.baseTreeFailure,
          }),
          paths,
          diff,
          otherFiles: files,
        });
        await (this.#plan.scanCandidate ?? builtInCredentialScanner)(
          ...review.files.slice(0, 1).map(({ bytes }) => bytes),
          ...paths,
        );
        files.unshift(...review.files);
        omitted = review.omitted;
        // Without a base tree, a path with no delivered diff cannot be
        // compared, as in the approval path.
        if (!omitted && !prepared.baseTree && !review.completeDiff)
          undeterminable = paths.length;
      }
      await this.#recordInstructionLayers("Reviewer", instructions);
      const plan: ReviewerPlan = {
        sandbox: {
          ...this.#plan.reviewerSandbox,
          maxLifetimeMs: taskLifetimeMs(this.#plan.reviewer.timeoutMs),
          readOnlyFiles: files,
          ...(prepared
            ? {
                repository: {
                  gitDir: prepared.gitDir,
                  tree: prepared.tree,
                  ...(prepared.baseTree && { baseTree: prepared.baseTree }),
                },
              }
            : {}),
        },
        command: this.#plan.reviewer,
      };
      const session =
        !omitted && !undeterminable ? this.#plan.reviewerSession : undefined;
      const runId = id ?? randomUUID();
      const started = session?.start(runId) ?? plan.command;
      const assigned = goalContext?.assignedCriterionIds;
      const command = started.workSession
        ? {
            ...started,
            workSession: {
              ...started.workSession,
              captureWhen: (stdout: Uint8Array) =>
                this.#parseReviewAnswer(stdout, assigned).invalid !== undefined,
              captureOnNonzeroExit: (stdout: Uint8Array) =>
                this.#parseReviewAnswer(stdout, assigned).recoverableError ===
                true,
            },
          }
        : started;
      const options: TrustedHostRunOptions = {
        ...(this.#plan.reviewerHostServices && {
          hostServices: this.#plan.reviewerHostServices,
        }),
        ...(command.workSession && { reviewerAnswerSession: true }),
      };
      const deadline = performance.now() + command.timeoutMs;
      const run = await this.#host.runReviewer(
        { ...plan, command },
        runId,
        undefined,
        options,
      );
      if (omitted)
        return {
          run: run.id,
          answer: {
            review: "concern",
            notes: `Review evidence omitted ${omitted} changed paths.`,
          } satisfies ParsedReview,
        };
      if (undeterminable)
        return {
          run: run.id,
          answer: {
            review: "concern",
            notes:
              "Review evidence is incomplete: the base tree was unavailable and some changed paths had no delivered diff.",
          } satisfies ParsedReview,
        };
      return {
        run: run.id,
        answer: await this.#reviewAnswer(
          plan,
          run,
          deadline,
          assigned,
          options,
          pin.digest,
          append,
        ),
      };
    } finally {
      if (prepared)
        await this.#cleanup(prepared, () =>
          console.warn(
            "Task Reviewer checkout cleanup failed",
            id ?? this.#journal.id,
          ),
        );
    }
  }

  #parseReviewAnswer(
    response: Uint8Array | undefined,
    assigned: readonly string[] | undefined,
    allowErrorCorrection = true,
  ): ParsedReview {
    const bytes = this.#plan.reviewerOutput
      ? this.#plan.reviewerOutput(response)
      : response;
    const rejected =
      !bytes && response?.length
        ? this.#plan.rejectedReviewerOutput?.(
            response,
            assigned
              ? REVIEW_ANSWER_LIMIT_BYTES
              : LEGACY_REVIEW_ANSWER_LIMIT_BYTES,
            allowErrorCorrection,
          )
        : undefined;
    if (rejected && "executionFailed" in rejected)
      return { review: "concern", executionFailed: true };
    return rejected
      ? {
          review: "concern",
          notes: MISSING_ANSWER_NOTE,
          invalid: {
            reason: rejected.reason,
            answerBytes: rejected.answerBytes,
          },
          ...(rejected.facts && { facts: rejected.facts }),
          ...(rejected.recoverableError && { recoverableError: true }),
        }
      : reviewResult(bytes, assigned);
  }

  async #reviewAnswer(
    plan: ReviewerPlan,
    run: ReviewerRun,
    deadline: number,
    assigned: readonly string[] | undefined,
    options: TrustedHostRunOptions,
    digest: string,
    append: (event: Event) => Promise<void>,
  ): Promise<ParsedReview> {
    const answerLimit = assigned
      ? REVIEW_ANSWER_LIMIT_BYTES
      : LEGACY_REVIEW_ANSWER_LIMIT_BYTES;
    const record = async (evidence: ReviewAnswerEvidence) => {
      const event = {
        kind: "review.answer",
        run: run.id,
        digest,
        evidence,
      } as const;
      await append(event);
      this.#plan.recordReviewAnswer?.(event);
    };
    try {
      const answer =
        run.outcome === "ok"
          ? this.#parseReviewAnswer(run.response, assigned)
          : { review: "concern" as const };
      if (!answer.invalid) return answer;
      const verdict = answer.facts?.verdict;
      await record({
        attempt: 1,
        result: "invalid",
        ...answer.invalid,
        ...(verdict && { verdict }),
      });
      const prompt =
        `The host rejected your review answer (${answer.invalid.reason}, ${answer.invalid.answerBytes} bytes). ` +
        'Return one JSON object with no code fences or other text. Use only the keys review, notes, and criteria from the original review schema. Use "pass" or "revise" for review and a string without NUL characters for notes. ' +
        `Keep the answer within ${answerLimit} UTF-8 bytes and notes within ${NOTE_LIMIT_BYTES} UTF-8 bytes. ` +
        "Keep the original review verdict and every unmet or unclear criterion outcome unchanged. Shorten notes and evidence to fit their limits, keeping essential findings." +
        (assigned
          ? " Use at most 32 criteria with an exact id, an outcome of met, unmet or unclear, and at most 300 UTF-8 bytes of evidence per entry."
          : "");
      const remaining = () => Math.floor(deadline - performance.now());
      const resumeBudget = remaining();
      const retry =
        run.workSession && resumeBudget > 0
          ? await this.#plan.reviewerSession?.resume(run, prompt, resumeBudget)
          : undefined;
      const workSession = retry?.workSession;
      const restore = workSession?.restore;
      try {
        if (!retry || !workSession || !restore || remaining() < 1) {
          await record({ attempt: 2, result: "unavailable" });
          return answer;
        }
        const retryRun = randomUUID();
        await record({ attempt: 2, result: "requested", retryRun });
        const timeoutMs = remaining();
        if (timeoutMs < 1) {
          await record({ attempt: 2, result: "unavailable", retryRun });
          return answer;
        }
        const retried = await this.#host
          .runReviewer(
            {
              sandbox: plan.sandbox,
              command: {
                ...retry,
                timeoutMs,
                workSession: {
                  capture: workSession.capture,
                  restore,
                  captureWhen: () => false,
                },
              },
            },
            retryRun,
            { executionId: retryRun, retryOfExecutionId: run.id },
            options,
          )
          .catch(async (error: unknown) => {
            if (!(error instanceof HostAuditError))
              await record({ attempt: 2, result: "failed", retryRun });
            throw error;
          });
        retried.workSession?.fill(0);
        if (retried.id !== retryRun)
          throw new Error("Reviewer correction invocation mismatch");
        if (retried.outcome !== "ok") {
          await record({
            attempt: 2,
            result:
              retried.outcome === "timed-out" &&
              retried.code !== "credential-leak"
                ? "unavailable"
                : "failed",
            retryRun,
          });
          if (retried.code === "credential-leak")
            throw new ClaudeRunError("credential-leak");
          return answer;
        }
        const corrected = this.#parseReviewAnswer(
          retried.response,
          assigned,
          false,
        );
        if (corrected.executionFailed) {
          await record({ attempt: 2, result: "failed", retryRun });
          return answer;
        }
        if (corrected.invalid) {
          const verdict = corrected.facts?.verdict;
          await record({
            attempt: 2,
            result: "invalid",
            ...corrected.invalid,
            ...(verdict && { verdict }),
          });
          return corrected;
        }
        if (corrected.review === "pass") {
          let reason: (typeof reviewCorrectionRejections)[number] | undefined;
          if (verdict === "revise") reason = "verdict-changed";
          else if (answer.facts?.unrecognizedVerdict)
            reason = "unrecognized-verdict";
          else if (
            answer.facts?.findings.some(
              ({ id, outcome }) =>
                id === null ||
                !corrected.facts?.findings.some(
                  (finding) =>
                    finding.id === id &&
                    (finding.outcome === "unmet" ||
                      (outcome === "unclear" && finding.outcome === "unclear")),
                ),
            )
          )
            reason = "unmet-removed";
          if (reason) {
            await record({ attempt: 2, result: "rejected", reason, retryRun });
            return {
              review: "concern",
              notes: WEAKENED_ANSWER_NOTE,
            };
          }
        }
        await record({
          attempt: 2,
          result:
            corrected.review === "pass" && verdict === undefined
              ? "accepted-unknown-verdict"
              : "accepted",
          retryRun,
        });
        return corrected;
      } finally {
        restore?.fill(0);
      }
    } finally {
      run.workSession?.fill(0);
    }
  }

  async #candidateFiles(pin: PinnedCandidate, diff: Uint8Array) {
    const bytes = await this.#git.snapshot(pin.candidate, this.#plan.path!);
    return [
      { path: "candidate.diff", bytes: diff },
      { path: "candidate.source", bytes },
    ];
  }

  #fileExpectation() {
    const { path } = this.#plan;
    return path === undefined ? undefined : { path };
  }

  #suiteFiles(): SandboxFile[] {
    return (this.#plan.verification?.suite ?? []).map((file) => ({
      path: SUITE_PREFIX + file.path,
      bytes: new Uint8Array(file.bytes),
    }));
  }

  #operatorFiles(): SandboxFile[] {
    const instruction = this.#plan.operatorInstruction;
    return instruction
      ? [
          {
            path: "operator-instruction.txt",
            bytes: new Uint8Array(instruction),
          },
        ]
      : [];
  }

  async #taskFieldsFiles(): Promise<SandboxFile[]> {
    const fields = this.#plan.taskFields;
    if (!fields) return [];
    if (fields.byteLength > TASK_FIELDS_LIMIT)
      throw new Error("Task fields exceed the guest argument budget");
    // Screen the Task text like any other host-delivered input, both as
    // delivered and unescaped: JSON escapes can split a multi-line match.
    const text = Buffer.from(fields).toString();
    const strings: string[] = [];
    JSON.parse(text.slice(text.indexOf("\n") + 1), (_, value: unknown) => {
      if (typeof value === "string") strings.push(value);
      return value;
    });
    await (this.#plan.scanCandidate ?? builtInCredentialScanner)(
      fields,
      ...strings,
    );
    return [{ path: TASK_FIELDS_FILE, bytes: new Uint8Array(fields) }];
  }

  async #workerFiles(
    files: readonly SandboxFile[],
    instructions: RunInstructions | undefined,
  ): Promise<SandboxFile[]> {
    const rules = this.#plan.workerHumanPathRules?.();
    const filesWithRules = [...files];
    if (rules) {
      const json = JSON.stringify(rules);
      const bytes = Buffer.from(json);
      if (bytes.byteLength > WORKER_HUMAN_PATH_RULES_LIMIT)
        throw new WorkerPathRulesTooLargeError();
      await (this.#plan.scanCandidate ?? builtInCredentialScanner)(
        json,
        ...rules.humanReview.defaults,
        ...rules.humanReview.privatePatterns,
        ...rules.protectedPaths,
      );
      filesWithRules.push({
        path: "human-path-rules.json",
        bytes,
      });
    }
    return [
      ...(instructions?.files ?? []),
      ...filesWithRules,
      ...(await this.#taskFieldsFiles()),
      ...this.#operatorFiles(),
      ...this.#suiteFiles(),
    ];
  }

  async prepare(): Promise<PinnedCandidate & { review: Review }> {
    await this.prepareCandidate();
    return this.reviewCandidate();
  }

  async prepareCandidate(
    id?: string,
    diagnosis?: { notes: string; previous: string | undefined },
  ): Promise<PinnedCandidate> {
    if (diagnosis && !this.#plan.tree)
      throw new Error("Diagnosis feedback requires a Task tree");
    const feedback = diagnosis
      ? [{ path: "review-notes.txt", bytes: Buffer.from(diagnosis.notes) }]
      : [];
    if ((await this.#journal.read()).length)
      throw new Error("Integration already exists");
    const append = this.#writer(0);
    const base = await this.#git.head();
    const target = await this.#target();
    const instruction = this.#plan.operatorInstruction;
    const instructions = await this.#readInstructions("Worker");
    await append({
      kind: "requested",
      target,
      base,
      ...(instruction && { operatorInstructionDigest: sha256(instruction) }),
      ...(instructions && {
        instructionLayers: { worker: instructionLayersRecord(instructions) },
      }),
    });
    const continuation = this.#plan.continuationEnvironment;
    if (continuation) {
      await append({ kind: "environment.executor-base", ...continuation });
      return this.#produceTree(
        append,
        base,
        diagnosis?.previous,
        feedback,
        instructions,
        id,
        continuation.candidate,
      );
    }
    if (this.#plan.rebaseEnvironment || this.#plan.prepareEnvironmentUpdate) {
      if (!id) throw new EnvironmentError();
      if (this.#plan.rebaseEnvironment) {
        // Replay is host-managed. The Task Reviewer receives its own layers.
        const rebased = await this.#plan.rebaseEnvironment(base, id);
        const { candidate } = rebased;
        await append({ kind: "environment.executor-base", ...rebased });
        return this.#recordTreeCandidate(append, base, candidate);
      }
      const [requested, update] =
        (await this.#plan.previousAttempt?.read().catch(() => [])) ?? [];
      const previous =
        requested?.kind === "requested" &&
        requested.target === target &&
        requested.base === base &&
        update?.kind === "environment.updated" &&
        update.changedPaths !== undefined
          ? { candidate: update.candidate, changedPaths: update.changedPaths }
          : undefined;
      const updated = await this.#plan.prepareEnvironmentUpdate!(
        base,
        id,
        previous,
      );
      await append({ kind: "environment.updated", ...updated });
      return this.#produceTree(
        append,
        base,
        diagnosis?.previous,
        feedback,
        instructions,
        id,
        updated.candidate,
      );
    }
    if (this.#plan.tree)
      return this.#produceTree(
        append,
        base,
        diagnosis?.previous,
        feedback,
        instructions,
        id,
      );
    const source = await this.#git.snapshot(base, this.#plan.path!);
    return this.#produce(append, base, source, [], instructions, id);
  }

  /** Run Worker on `source`, then create and pin a single-parent candidate on
   * `base`. Each candidate has its own commit and diff digest. */
  async #produce(
    append: (event: Event) => Promise<void>,
    base: string,
    source: Uint8Array,
    readOnlyFiles: SandboxFile[],
    instructions: RunInstructions | undefined,
    id?: string,
  ): Promise<PinnedCandidate> {
    const path = this.#plan.path!;
    const profile =
      this.#plan.workerSandbox?.profile ?? this.#plan.verification?.profile;
    const allReadOnly = await this.#workerFiles(readOnlyFiles, instructions);
    await this.#recordInstructionLayers("Worker", instructions);
    const worker = await this.#host.runWorker(
      {
        sandbox: {
          ...this.#plan.workerSandbox,
          ...(profile !== undefined ? { profile } : {}),
          maxLifetimeMs: taskLifetimeMs(this.#plan.worker.timeoutMs, "Worker"),
          files: [{ path, bytes: source }],
          ...(allReadOnly.length ? { readOnlyFiles: allReadOnly } : {}),
        },
        command: this.#plan.worker,
        collectPaths: [path],
      },
      id,
      undefined,
      this.#workerOptions(),
    );
    const failure = workerFailure(worker);
    const changed = worker.artifacts?.files[0];
    if (
      failure ||
      changed?.path !== path ||
      worker.artifacts?.files.length !== 1 ||
      Buffer.from(changed.bytes).equals(source)
    ) {
      const reason =
        failure ??
        (changed?.path === path && worker.artifacts?.files.length === 1
          ? "no-changes"
          : "collection-failed");
      await this.#denyWorker(append, reason);
      if (reason === "no-changes") throw new WorkerNoChangesError();
      throw new Error("Worker did not produce an eligible change");
    }
    const workerBytes = new Uint8Array(changed.bytes);
    await append({
      kind: "candidate.authorized",
      run: worker.id,
      digest: sha256(workerBytes),
    });
    let candidate: string;
    let diff: Uint8Array;
    try {
      candidate = await this.#git.createCandidate(base, path, workerBytes);
      diff = await this.#git.diff(base, candidate, { path });
    } catch (error) {
      const cleanup = (error as { cleanupFailed?: boolean } | null)
        ?.cleanupFailed
        ? "unknown"
        : "complete";
      await append({ kind: "candidate.failed", cleanup });
      await this.#denyWorker(append, "collection-failed");
      throw new Error("Could not create a review candidate");
    }
    const pin = { base, candidate, digest: sha256(diff) };
    await append({ kind: "candidate.created", candidate, digest: pin.digest });
    return pin;
  }

  /** Tree mode: place the base (or the previous candidate) in a host-prepared
   * workspace, run Worker, then compute the changes against `base` from the
   * collected workspace tar and create the candidate commit on the host. The
   * candidate is always a single-parent commit on `base`. */
  async #produceTree(
    append: (event: Event) => Promise<void>,
    base: string,
    previous: string | undefined,
    readOnlyFiles: SandboxFile[],
    instructions: RunInstructions | undefined,
    id?: string,
    executorBase = base,
  ): Promise<PinnedCandidate> {
    const { scope, protectedPaths } = this.#plan.tree!;
    const profile =
      this.#plan.workerSandbox?.profile ?? this.#plan.verification?.profile;
    const allReadOnly = await this.#workerFiles(readOnlyFiles, instructions);
    const checkpoint = this.#plan.executorCheckpoint;
    // The round's checkpoint includes work after the feedback candidate.
    const startingCommit = checkpoint?.previous() ?? previous ?? executorBase;
    const prepared = await this.#git.prepareWorkspace({
      base,
      ...(startingCommit !== base ? { previous: startingCommit } : {}),
      ...(scope ? { sparsePaths: scope.map((p) => p.replace(/\/$/, "")) } : {}),
    });
    let held: Awaited<ReturnType<EnsureTaskEnvironment>> | undefined;
    const taskPaths =
      this.#plan.advisoryTaskPaths ?? this.#plan.scopeRequestPaths ?? [];
    const readChanges = async (tree: Uint8Array) => {
      const tarBlockBytes = 512;
      if (tree.byteLength < tarBlockBytes || tree.byteLength % tarBlockBytes)
        throw new Error("Incomplete workspace archive");
      const baseOutputs = held?.environment.outputs;
      let workspace;
      try {
        workspace = workspaceFiles(tree, baseOutputs);
      } catch (error) {
        if (
          !(error instanceof WorkspaceSpecialFileError) ||
          !this.#plan.scopeGrowthGoalPaths ||
          (allowsPath(taskPaths, error.path) &&
            allowsPath(this.#plan.scopeGrowthGoalPaths, error.path))
        )
          throw error;
        return {
          violations: await scopeViolations(
            [{ path: error.path, newMode: "special" }],
            new Map([[error.path, "non-regular"]]),
            this.#plan.scanCandidate ?? builtInCredentialScanner,
          ),
        };
      }
      const baseFiles = parseLsTree(await this.#git.listTree(base));
      // A repository may already use this name. Preserve its tracked file.
      const progress =
        checkpoint &&
        !baseFiles.has(EXECUTOR_PROGRESS_PATH) &&
        ![...baseFiles.keys()].some((path) =>
          path.startsWith(EXECUTOR_PROGRESS_PATH + "/"),
        )
          ? workspace.get(EXECUTOR_PROGRESS_PATH)
          : undefined;
      if (progress) workspace.delete(EXECUTOR_PROGRESS_PATH);
      if (baseOutputs) {
        // A revision must be able to unpack the same base environment over
        // the candidate, including on case-insensitive filesystems.
        const delivered = new Set(baseOutputs.map(foldedPath));
        for (const path of workspace.keys())
          if (containsRoot(delivered, foldedPath(path))) workspace.delete(path);
        // A candidate with unreadable declarations (broken package.json, a
        // symlinked manifest, an unsupported workspace pattern) keeps only
        // the base exclusion; Verification then reports the identify failure
        // instead of the change disappearing as "no eligible change".
        const layout = await bunAdapter
          .layout({
            paths: [...workspace.keys()],
            async read(path) {
              const file = workspace.get(path);
              if (file?.mode === "120000") throw new EnvironmentError();
              return file?.bytes;
            },
          })
          .catch((error: unknown) => {
            if (error instanceof EnvironmentError) return undefined;
            throw error;
          });
        // The delivered roots were excluded while reading the tar.
        const outputs = new Set(layout?.outputs ?? []);
        for (const path of workspace.keys()) {
          if (!containsRoot(outputs, path)) continue;
          workspace.delete(path);
          // Ignoring a generated path must not delete a tracked file that
          // was still present in the collected tree.
          baseFiles.delete(path);
        }
      }
      const goalPaths = this.#plan.scopeGrowthGoalPaths;
      if (goalPaths) {
        const changes: ScopeChange[] = [];
        for (const [path, file] of workspace) {
          const old = baseFiles.get(path);
          if (old?.mode !== file.mode || old.oid !== gitBlobOid(file.bytes))
            changes.push({
              path,
              newMode: file.mode,
              ...(old && { oldMode: old.mode }),
            });
        }
        for (const [path, entry] of baseFiles)
          if (!workspace.has(path))
            changes.push({ path, oldMode: entry.mode, newMode: "000000" });
        const collisions = scopeCollisions(
          baseFiles.keys(),
          changes
            .filter(({ oldMode }) => oldMode === undefined)
            .map(({ path }) => path),
        );
        const typeChanges = scopeTreeTypeChanges(
          new Set(baseFiles.keys()),
          changes,
        );
        const reasons = new Map<string, PathViolationReason>();
        const check = this.#plan.scanCandidate ?? builtInCredentialScanner;
        for (const change of changes) {
          const { path } = change;
          if (allowsPath(taskPaths, path) && allowsPath(goalPaths, path))
            continue;
          const stop = scopeStop(change, { collisions, typeChanges });
          // Keep ordinary path rejection on the pinned-candidate flow. Only
          // short-circuit changes Git or credential screening would reject.
          const bytes = workspace.get(path)?.bytes;
          if (
            stop === "invalid-path" ||
            stop === "type-change" ||
            stop === "case-collision" ||
            (stop === "git-control" && /(^|\/)\.git(\/|$)/i.test(path)) ||
            (change.newMode === "120000" &&
              bytes &&
              !isSafeSymlinkTarget(path, bytes))
          ) {
            reasons.set(path, stop ?? "symlink");
            continue;
          }
          try {
            await check(path, ...(bytes ? [bytes] : []));
          } catch (error) {
            if (
              !(error instanceof ClaudeRunError) ||
              error.code !== "credential-leak"
            )
              throw error;
            reasons.set(path, "credential");
          }
        }
        if (reasons.size)
          return { violations: await scopeViolations(changes, reasons, check) };
      }
      const result = diffWorkspace({
        base: baseFiles,
        workspace,
        ...(scope ? { scope } : {}),
        ...(protectedPaths ? { protectedPaths } : {}),
      });
      const changes: TreeChange[] = [
        ...result.changes,
        ...result.deletions.map((path) => ({ path, deleted: true as const })),
      ];
      return { changes, flagged: result.protected.length, progress };
    };
    const changeSources = (changes: TreeChange[]) =>
      changes.flatMap((change) =>
        "deleted" in change ? [change.path] : [change.path, change.bytes],
      );
    let inspected: Awaited<ReturnType<typeof readChanges>> | undefined;
    const readQuestion = (bytes: Uint8Array) => {
      try {
        const value: unknown = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
        if (
          value &&
          typeof value === "object" &&
          Object.hasOwn(value, "question")
        )
          return {
            value,
            ...validateExecutorQuestion(
              value as { question: unknown },
              bytes.byteLength,
            ),
          };
      } catch {}
    };
    let inspectionAuditError: unknown;
    const refuseInspection = (error: unknown): never => {
      if (!checkpoint || error instanceof HostAuditError) throw error;
      const reason = credentialHoldReason(error);
      try {
        checkpoint.withhold(reason);
      } catch (error) {
        // The host turns inspection exceptions into run results. Preserve a
        // workflow audit failure for the Conductor even through that boundary.
        inspectionAuditError = error;
        throw error;
      }
      throw new ClaudeRunError(reason);
    };
    const scan = this.#plan.scanCandidate;
    const options: TrustedHostRunOptions | undefined =
      scan || checkpoint
        ? {
            ...this.#workerOptions(),
            async inspectWorkerTree(tree, screenSecret) {
              const result = await readChanges(tree);
              if (result.changes) {
                try {
                  await (scan ?? builtInCredentialScanner)(
                    ...changeSources(result.changes),
                  );
                } catch (error) {
                  refuseInspection(error);
                }
              }
              if (screenSecret && result.progress) {
                const { bytes, mode } = result.progress;
                const question =
                  mode === "120000" ? undefined : readQuestion(bytes);
                const note = question
                  ? undefined
                  : frameExecutorProgress(bytes);
                try {
                  if (question)
                    await screenSecret(bytes, ...strictSources(question.value));
                  else if (note)
                    await screenSecret(note, ...feedbackDataStrings(note));
                } catch (error) {
                  refuseInspection(error);
                }
              }
              inspected = result;
            },
          }
        : this.#workerOptions();
    try {
      // Revisions keep the environment selected for the first Executor attempt.
      held = await this.#plan.ensureEnvironment?.({
        role: "Executor",
        commit: executorBase,
        profile,
        executionId: id,
      });
      await this.#recordInstructionLayers("Worker", instructions);
      const worker = await this.#host.runWorker(
        {
          sandbox: {
            ...this.#plan.workerSandbox,
            ...(profile !== undefined ? { profile } : {}),
            maxLifetimeMs: taskLifetimeMs(
              this.#plan.worker.timeoutMs,
              "Worker",
            ),
            repository: { gitDir: prepared.gitDir, tree: prepared.tree },
            ...(held ? { environment: held.environment } : {}),
            ...(allReadOnly.length ? { readOnlyFiles: allReadOnly } : {}),
          },
          command: this.#plan.worker,
          collectPaths: [],
          collectTree: true,
          ...(this.#plan.commits && { commitMessageFileOnly: true }),
        },
        id,
        undefined,
        options,
      );
      if (inspectionAuditError) throw inspectionAuditError;
      const failure = workerFailure(worker);
      let collected: Awaited<ReturnType<typeof readChanges>> | undefined;
      if (!failure && worker.artifacts?.tree) {
        if (held)
          await append({
            kind: "environment.outputs-excluded",
            run: worker.id,
          });
        try {
          collected = inspected ?? (await readChanges(worker.artifacts.tree));
        } catch {
          // A malformed tree cannot be used as a revision workspace.
        }
      }
      if (collected?.violations?.length) {
        const notes = await this.#journal.saveNote(
          pathRejectionNote(collected.violations),
          EXECUTOR_PATHS_NOTE_LIMIT_BYTES,
        );
        await this.#denyWorker(append, "path-violation", collected.violations);
        await append({
          kind: "candidate.preflight-rejected",
          candidate: previous ?? executorBase,
          digest: sha256(JSON.stringify(collected.violations)),
          notes,
        });
        throw new WorkerScopeViolationError(collected.violations);
      }
      if (checkpoint && collected?.changes && collected.progress) {
        const { bytes, mode } = collected.progress;
        const question = mode === "120000" ? undefined : readQuestion(bytes);
        const note =
          question || mode === "120000"
            ? undefined
            : frameExecutorProgress(bytes);
        let captured: CapturedQuestion | undefined =
          question && (question.question ?? "invalid-question");
        let rejection = question?.rejection;
        try {
          const fields = question
            ? strictSources(question.value)
            : feedbackDataStrings(note ?? "");
          await builtInCredentialScanner(bytes, note ?? "", ...fields);
          if (scan && scan !== builtInCredentialScanner)
            await scan(bytes, note ?? "", ...fields);
          if (!inspected && collected.changes.length)
            await (scan ?? builtInCredentialScanner)(
              ...changeSources(collected.changes),
            );
        } catch (error) {
          const reason = credentialHoldReason(error);
          if (!question || reason === "credential-leak") {
            checkpoint.withhold(reason);
            throw new ClaudeRunError(reason);
          }
          captured = "scan-incomplete";
          rejection = undefined;
        }
        const savedNote = captured === "scan-incomplete" ? undefined : note;
        checkpoint.authorize(
          savedNote,
          bytes.byteLength,
          captured !== undefined,
        );
        const commit = collected.changes.length
          ? await this.#git.createCandidateTree(
              base,
              collected.changes,
              "Executor checkpoint",
              base,
              "checkpoint",
            )
          : base;
        checkpoint.save(commit, savedNote, captured, rejection);
        throw new WorkerCheckpointSaved();
      }
      if (!collected?.changes?.length) {
        const reason =
          failure ?? (collected ? "no-changes" : "collection-failed");
        await this.#denyWorker(append, reason);
        // A successful Worker with zero changes can supply scope evidence.
        if (reason === "no-changes")
          throw await this.#recordScopeRequest(append, base, worker.artifacts);
        throw new Error("Worker did not produce an eligible change");
      }
      const { changes, flagged } = collected;
      const proposal = worker.artifacts?.message;
      const candidateMessage = workerCommitCandidateMessage(
        worker.id,
        proposal,
        this.#plan.commits,
      );
      // A rejected message never reaches review. Give its private revision
      // workspace a fixed subject so unvalidated text cannot become a commit.
      const workspaceMessage =
        candidateMessage?.message ??
        "Worker workspace for commit message revision";
      await this.#plan.scanCandidate?.(
        proposal ?? "",
        workspaceMessage,
        ...(inspected ? [] : changeSources(changes)),
      );
      const notes =
        candidateMessage === undefined
          ? await this.#journal.saveNote(commitMessageRevisionNote)
          : undefined;
      await append({
        kind: "candidate.authorized",
        run: worker.id,
        digest: sha256(
          JSON.stringify(
            changes.map((change) =>
              "deleted" in change
                ? [change.path, "deleted"]
                : [change.path, change.mode, sha256(change.bytes)],
            ),
          ),
        ),
      });
      let candidate: string;
      let diff: Uint8Array;
      try {
        candidate = await this.#git.createCandidateTree(
          base,
          changes,
          workspaceMessage,
        );
        diff = await this.#git.diff(base, candidate);
      } catch (error) {
        const cleanup = (error as { cleanupFailed?: boolean } | null)
          ?.cleanupFailed
          ? "unknown"
          : "complete";
        const runtimeCode =
          error instanceof GitIntegrationError &&
          /^[a-z][a-z0-9-]{0,47}$/.test(error.code)
            ? error.code
            : undefined;
        await append({
          kind: "candidate.failed",
          cleanup,
          ...(runtimeCode && { runtimeCode }),
        });
        await this.#denyWorker(append, "collection-failed");
        throw new Error(
          `Could not create a review candidate${runtimeCode ? ` (${runtimeCode})` : ""}`,
        );
      }
      await this.#plan.scanCandidate?.(diff);
      const pin = { base, candidate, digest: sha256(diff) };
      if (notes !== undefined) {
        await append({
          kind: "candidate.message-rejected",
          candidate,
          digest: pin.digest,
          notes,
        });
        throw new CommitMessageError();
      }
      await append({
        kind: "candidate.created",
        candidate,
        digest: pin.digest,
        protectedCount: flagged,
        messageDigest: sha256(workspaceMessage),
        ...(candidateMessage?.truncated && {
          messageTruncated: candidateMessage.truncated,
        }),
      });
      return pin;
    } finally {
      try {
        held?.release();
      } finally {
        await this.#cleanup(prepared);
      }
    }
  }

  async #cleanup(
    prepared: PreparedWorkspace,
    onFailure?: () => void,
  ): Promise<void> {
    try {
      await this.#git.cleanupWorkspace(prepared.directory);
    } catch {
      // A leftover private directory must not mask the run's own outcome.
      onFailure?.();
    }
  }

  /** Start a revised candidate after the current one was reviewed as
   * `revise` or `concern`. Worker gets the current candidate's file and the
   * review notes, read-only, in a new VM. The new candidate starts from the
   * original base, so it gets a new commit, diff and digest, and needs its own
   * review and human decision. */
  async revise(
    id?: string,
    hostCheck?: { pin: PinnedCandidate; notes: string },
    checkFeedback?: { pin: PinnedCandidate; notes: string },
  ): Promise<PinnedCandidate> {
    const events = await this.#journal.read();
    const target = await this.#target();
    const last = events.at(-1);
    const unavailableCandidate =
      last?.kind === "candidate.message-rejected" ||
      last?.kind === "candidate.preflight-rejected";
    const rejected =
      last?.kind === "candidate.rejected" || unavailableCandidate;
    const requested = events[0];
    const pin =
      unavailableCandidate &&
      requested?.kind === "requested" &&
      requested.target === target
        ? {
            base: requested.base,
            candidate: last.candidate,
            digest: last.digest,
          }
        : candidatePin(events, target);
    const verification = rejected
      ? undefined
      : preReviewVerification(events, pin);
    if (verification?.failure === "env-missing")
      throw new EnvironmentError("env-missing");
    // The candidate was not judged; a Worker revision cannot fix the VM.
    if (verification?.failure === "infrastructure")
      throw new Error(
        "An infrastructure verification failure is not revisable",
      );
    const verificationFailed =
      verification !== undefined && verification.review !== "pass";
    const review =
      rejected || verificationFailed || checkFeedback
        ? undefined
        : latestPin(events, target);
    if (rejected && last.digest !== pin.digest)
      throw new Error("Candidate evidence does not match its durable pin");
    const rounds = events.filter(
      (event) => event.kind === "revision.requested",
    ).length;
    const hostCheckFailed =
      hostCheck !== undefined &&
      last?.kind === "review.submitted" &&
      review?.review === "pass" &&
      hostCheck.pin.base === pin.base &&
      hostCheck.pin.candidate === pin.candidate &&
      hostCheck.pin.digest === pin.digest;
    if (hostCheck && !hostCheckFailed)
      throw new Error("Host check evidence does not match its durable pin");
    if (checkFeedback && !samePin(checkFeedback.pin, pin))
      throw new Error("Check evidence does not match its durable pin");
    if (
      !rejected &&
      !checkFeedback &&
      !hostCheckFailed &&
      !verificationFailed &&
      (last?.kind !== "review.submitted" || review?.review === "pass")
    )
      throw new Error(
        "Only a candidate reviewed as needing changes can be revised",
      );
    if (rounds >= MAX_REVISIONS) throw new Error("Revision limit reached");
    // Notes count only when recorded immediately before this review.
    const noted = events.at(-2);
    const checkNotes =
      checkFeedback?.notes ?? (hostCheckFailed ? hostCheck.notes : undefined);
    const notes =
      checkNotes !== undefined
        ? await this.#journal.saveNote(
            checkNotes,
            checkFeedback
              ? REVIEW_NOTES_MAX_BYTES
              : VERIFICATION_NOTE_LIMIT_BYTES,
          )
        : rejected
          ? last.notes
          : verificationFailed
            ? (verification.notes ??
              (await this.#journal.saveNote(
                verification.failure === "env-lock-mismatch"
                  ? environmentLockMismatchNote
                  : verification.failure === "env-output-collision"
                    ? environmentOutputCollisionNote
                    : "The host verification suite failed for the previous candidate. Revise the candidate before verification is run again.",
              )))
            : noted?.kind === "review.noted" &&
                noted.run === review?.run &&
                !(
                  review?.review === "concern" &&
                  DIAGNOSTIC_NOTES.has(noted.notes)
                )
              ? noted.notes
              : NO_NOTES;
    const append = this.#writer(events.length);
    const instructions = await this.#readInstructions("Worker");
    // This sequence CAS wins before any snapshot or Worker VM.
    await append({
      kind: "revision.requested",
      round: String(rounds + 1),
      from: pin.digest,
      notes,
      ...(instructions && {
        instructionLayers: { worker: instructionLayersRecord(instructions) },
      }),
    });
    const readOnly =
      notes === NO_NOTES
        ? []
        : [
            {
              path: "review-notes.txt",
              bytes: await this.#journal.readNote(
                notes,
                checkFeedback
                  ? REVIEW_NOTES_MAX_BYTES
                  : verificationFailed || checkNotes !== undefined
                    ? VERIFICATION_NOTE_LIMIT_BYTES
                    : rejected
                      ? EXECUTOR_PATHS_NOTE_LIMIT_BYTES
                      : NOTE_LIMIT_BYTES,
              ),
            },
          ];
    if (this.#plan.tree)
      return this.#produceTree(
        append,
        pin.base,
        unavailableCandidate && pin.candidate === pin.base
          ? undefined
          : pin.candidate,
        readOnly,
        instructions,
        id,
        this.#executorBase(events, pin.base),
      );
    const source = await this.#git.snapshot(pin.candidate, this.#plan.path!);
    return this.#produce(append, pin.base, source, readOnly, instructions, id);
  }

  /** Record a host path rejection before allowing another Worker attempt. */
  async rejectCandidate(
    candidate: PinnedCandidate,
    rejectedPaths?: PathViolation[],
  ): Promise<void> {
    const events = await this.#journal.read();
    const pin = candidatePin(events, await this.#target());
    const last = events.findLast(({ kind }) => kind !== "scope.granted");
    if (
      (last?.kind !== "candidate.created" &&
        !preReviewVerification(events, pin)) ||
      !samePin(candidate, pin)
    )
      throw new Error("Candidate cannot be rejected");
    const notes = await this.#journal.saveNote(
      pathRejectionNote(rejectedPaths),
      EXECUTOR_PATHS_NOTE_LIMIT_BYTES,
    );
    const append = this.#writer(events.length);
    await this.#denyWorker(append, "path-violation", rejectedPaths);
    await append({
      kind: "candidate.rejected",
      digest: pin.digest,
      notes,
    });
  }

  #executorBase(events: IntegrationEvent[], base: string) {
    return (
      events.find(
        (event) =>
          event.kind === "environment.updated" ||
          event.kind === "environment.executor-base",
      )?.candidate ?? base
    );
  }

  async currentCandidate() {
    return candidatePin(await this.#journal.read(), await this.#target());
  }

  /** Seed a fresh v2 journal with the Task's already-screened pinned candidate. */
  async restoreCandidateForResume(pin: PinnedCandidate): Promise<void> {
    const events = await this.#journal.read();
    if (events.some(({ kind }) => kind === "candidate.created")) return;
    const target = await this.#target();
    const requested = events[0];
    if (
      requested &&
      (requested.kind !== "requested" ||
        requested.target !== target ||
        requested.base !== pin.base)
    )
      throw new Error("candidate-mismatch");
    const diff = await this.#checkedDiff(pin, "candidate-mismatch");
    const message = await this.#git.candidateMessage(pin.candidate);
    await this.#plan.scanCandidate?.(diff, message);
    const append = this.#writer(events.length);
    if (!requested) await append({ kind: "requested", target, base: pin.base });
    const continuation = this.#plan.continuationEnvironment;
    if (
      continuation &&
      !events.some(({ kind }) => kind === "environment.executor-base")
    )
      await append({ kind: "environment.executor-base", ...continuation });
    await append({
      kind: "candidate.created",
      candidate: pin.candidate,
      digest: pin.digest,
      messageDigest: sha256(message),
    });
  }

  async #recordTreeCandidate(
    append: (event: Event) => Promise<void>,
    base: string,
    candidate: string,
    resolved?: true,
  ) {
    const diff = await this.#git.diff(base, candidate);
    const message = await this.#git.candidateMessage(candidate);
    await this.#plan.scanCandidate?.(diff, message);
    const pin = { base, candidate, digest: sha256(diff) };
    await append({
      kind: "candidate.created",
      candidate,
      digest: pin.digest,
      messageDigest: sha256(message),
      ...(resolved && { resolved }),
    });
    return pin;
  }

  async #resolve(
    pin: PinnedCandidate,
    events: IntegrationEvent[],
    append: (event: Event) => Promise<void>,
    id: string,
    recordCompletion?: true,
    admitBuildsSeparately?: true,
  ) {
    const resolved = await this.#plan.resolveCandidate!(
      pin,
      this.#executorBase(events, pin.base),
      id,
      (changedPaths) =>
        append({
          kind: "environment.resolve-authorized",
          run: id,
          digest: pin.digest,
          ...(changedPaths && { changedPaths }),
          ...(admitBuildsSeparately && { separateVmJob: true }),
        }),
    );
    try {
      return {
        pin:
          resolved.candidate === pin.candidate && !recordCompletion
            ? pin
            : await this.#recordTreeCandidate(
                append,
                pin.base,
                resolved.candidate,
                recordCompletion,
              ),
        held: resolved.held,
      };
    } catch (error) {
      resolved.held?.release();
      throw error;
    }
  }

  async resolveCandidate(
    id: string,
    recordCompletion?: true,
    admitBuildsSeparately?: true,
  ): Promise<void> {
    const events = await this.#journal.read();
    const pin = candidatePin(events, await this.#target());
    if (
      !this.#plan.resolveCandidate ||
      events.findLast(({ kind }) => kind !== "scope.granted")?.kind !==
        "candidate.created"
    )
      throw new Error("Candidate cannot be resolved");
    await this.#checkedDiff(pin);
    const append = this.#writer(events.length);
    if (recordCompletion && !admitBuildsSeparately)
      await append({
        kind: "environment.resolve-authorized",
        run: id,
        digest: pin.digest,
      });
    const resolved = await this.#resolve(
      pin,
      events,
      append,
      id,
      recordCompletion,
      admitBuildsSeparately,
    );
    resolved.held?.release();
  }

  /** Verify the pinned candidate. With a separate resolve stage, keep the
   * candidate immutable and let verification load its resolved environment. */
  async verifyCandidate(
    id?: string,
    options?: { resolved: true },
  ): Promise<VerificationResult> {
    if (!this.#plan.verification) return { passed: false };
    const events = await this.#journal.read();
    let pin = candidatePin(events, await this.#target());
    if (
      events.findLast(({ kind }) => kind !== "scope.granted")?.kind !==
      "candidate.created"
    )
      throw new Error("Candidate cannot be verified");
    const append = this.#writer(events.length);
    let diff = await this.#checkedDiff(pin);
    let held: Awaited<ReturnType<EnsureTaskEnvironment>> | undefined;
    try {
      if (id && this.#plan.resolveCandidate && !options?.resolved) {
        try {
          const original = pin.candidate;
          ({ pin, held } = await this.#resolve(pin, events, append, id));
          if (pin.candidate !== original) diff = await this.#checkedDiff(pin);
        } catch (error) {
          if (
            !(error instanceof EnvironmentError) ||
            (error.code !== "env-lock-mismatch" &&
              error.code !== "env-output-collision")
          )
            throw error;
          const selection = await this.verificationSelection(pin);
          await this.#screenVerificationSelection(selection);
          await append({ kind: "verification.authorized", ...pin });
          await append({
            kind: "verification.finished",
            run: id,
            digest: pin.digest,
            review: "revise",
            failure: error.code,
            ...(selection && {
              steps: verificationStepResults(selection).steps,
            }),
          });
          return { passed: false };
        }
      }
      if (id) await this.#plan.packageDiff?.(pin, id, true);
      return await this.#verify(pin, diff, append, id, held);
    } finally {
      held?.release();
    }
  }

  async #checkedDiff(
    pin: PinnedCandidate,
    mismatch = "Candidate evidence does not match its durable pin",
  ) {
    const diff = await this.#git.diff(
      pin.base,
      pin.candidate,
      this.#fileExpectation(),
    );
    if (sha256(diff) !== pin.digest) throw new Error(mismatch);
    return diff;
  }

  /** Return the latest reviewed candidate. When given a previously reviewed
   * pin, require its review evidence before treating a different pin as superseding it. */
  async reviewedPin(
    expected?: PinnedCandidate,
    options?: { forSelectionLapse: true },
  ): Promise<PinnedCandidate | null> {
    const events = await this.#journal.read();
    const requested = events[0];
    const target =
      expected && options?.forSelectionLapse && requested?.kind === "requested"
        ? requested.target
        : await this.#target();
    if (expected) {
      const authorized = events.findLastIndex(
        (event) =>
          event.kind === "review.authorized" && samePin(event, expected),
      );
      const submitted = events
        .slice(authorized + 1)
        .find(
          (event) =>
            event.kind === "review.submitted" ||
            event.kind === "review.authorized" ||
            event.kind === "candidate.created",
        );
      if (
        authorized < 0 ||
        submitted?.kind !== "review.submitted" ||
        submitted.digest !== expected.digest ||
        submitted.review !== "pass"
      )
        throw new Error("Prior review evidence is unavailable");
      if (requested?.kind === "requested" && requested.target !== target)
        return null;
      if (!samePin(candidatePin(events, target), expected)) return null;
      const { pin, review } = latestPin(events, target);
      if (review !== "pass")
        throw new Error("Current review evidence is unavailable");
      return pin;
    }
    try {
      const { pin, review } = latestPin(events, target);
      return review === "pass" ? pin : null;
    } catch {
      return null;
    }
  }

  async reviewCandidate(
    id?: string,
  ): Promise<PinnedCandidate & { review: Review }> {
    const events = await this.#journal.read();
    const pin = candidatePin(events, await this.#target());
    const last = events.findLast(({ kind }) => kind !== "scope.granted");
    if (
      last?.kind !== "candidate.created" &&
      preReviewVerification(events, pin)?.review !== "pass"
    )
      throw new Error("Candidate review has already been attempted");
    const diff = await this.#git.diff(
      pin.base,
      pin.candidate,
      this.#fileExpectation(),
    );
    if (sha256(diff) !== pin.digest)
      throw new Error("Candidate evidence does not match its durable pin");
    const append = this.#writer(events.length);
    const instructions = await this.#readInstructions("Reviewer");
    const message = this.#plan.tree
      ? await this.candidateMessage(pin)
      : undefined;
    const pr =
      message && (await this.#plan.reviewerPullRequest?.(pin, message));
    const prDigests = pr && {
      prContentDigest: pr.digest,
      prDescriptionDigest: pr.descriptionDigest,
    };
    // This sequence CAS wins before snapshot import or Reviewer VM creation.
    // An authorized review without a result remains uncertain after a crash.
    await append({
      kind: "review.authorized",
      ...pin,
      ...prDigests,
      ...(instructions && {
        instructionLayers: { reviewer: instructionLayersRecord(instructions) },
      }),
    });
    const { run, answer } = await this.#review(
      pin,
      diff,
      instructions,
      message,
      pr?.file,
      append,
      id,
    );
    const criteria = answer.criteria ?? [];
    const assessment = criteria.length ? JSON.stringify(criteria) : undefined;
    const unmet =
      answer.review === "pass"
        ? criteria.filter(
            ({ assigned, outcome }) => assigned && outcome === "unmet",
          )
        : [];
    const review = unmet.length ? "revise" : answer.review;
    const notes = unmet.length
      ? criterionRevisionNotes(unmet, answer.notes, NOTE_LIMIT_BYTES)
      : answer.notes;
    const scan = this.#plan.scanCandidate;
    const sources = [
      ...(answer.criterionEvidence ?? []),
      ...criteria.map(({ evidence }) => evidence),
      ...(assessment === undefined ? [] : [assessment]),
      ...(notes === undefined ? [] : [notes]),
      ...(unmet.length && answer.notes ? [answer.notes] : []),
    ].flatMap((source) => {
      const visible = stripDefaultIgnorable(source);
      return [
        ...new Set([
          source,
          stripVTControlCharacters(source),
          visible,
          stripVTControlCharacters(visible),
        ]),
      ];
    });
    if (sources.length) {
      try {
        if (sources.some(containsCredentialToken))
          throw new ClaudeRunError("credential-leak");
        await builtInCredentialScanner(...sources);
        if (scan && scan !== builtInCredentialScanner) await scan(...sources);
      } catch (error) {
        if (error instanceof ClaudeRunError && error.code === "credential-leak")
          throw error;
        throw new CredentialScanIncomplete();
      }
    }
    const criteriaDigest =
      assessment === undefined
        ? undefined
        : await this.#journal.saveNote(
            assessment,
            REVIEW_ASSESSMENT_LIMIT_BYTES,
          );
    if (notes !== undefined) {
      await append({
        kind: "review.noted",
        run,
        notes: await this.#journal.saveNote(notes),
      });
    }
    await append({
      kind: "review.submitted",
      run,
      digest: pin.digest,
      review,
      ...prDigests,
      ...(criteriaDigest && { criteriaDigest }),
      ...(unmet.length && {
        override: "criterion-unmet" as const,
        unmetCriterionIds: unmet.map(({ id }) => id),
      }),
    });
    return { ...pin, review };
  }

  #protectedPaths(pin: PinnedCandidate): Promise<string[]> {
    return this.#git.protectedPaths(pin.base, pin.candidate, [
      ...(this.#plan.tree?.protectedPaths ?? []),
      ...(this.#plan.readProtectedPaths?.() ?? []),
    ]);
  }

  /** Return the protected paths of the current pinned tree candidate. */
  async protectedPaths(pin: PinnedCandidate): Promise<string[]> {
    if (!this.#plan.tree) return [];
    const expected = candidatePin(
      await this.#journal.read(),
      await this.#target(),
    );
    if (!samePin(pin, expected))
      throw new Error("Candidate evidence does not match its durable pin");
    return this.#protectedPaths(expected);
  }

  /** Read the final message of the current pinned tree candidate. */
  async candidateMessage(pin: PinnedCandidate): Promise<Uint8Array> {
    const events = await this.#journal.read();
    const expected = candidatePin(events, await this.#target());
    if (!this.#plan.tree || !samePin(pin, expected))
      throw new Error("Candidate evidence does not match its durable pin");
    const message = await this.#git.candidateMessage(expected.candidate);
    const created = events.findLast(
      (event) => event.kind === "candidate.created",
    );
    if (
      created?.messageDigest !== undefined &&
      sha256(message) !== created.messageDigest
    )
      throw new Error("Candidate evidence does not match its durable pin");
    return message;
  }

  async decide(
    pin: PinnedCandidate,
    decision: Decision,
    options?: DecisionOptions,
  ): Promise<void> {
    const events = await this.#journal.read();
    const expected = latestPin(events, await this.#target());
    if (
      events.at(-1)?.kind !== "review.submitted" ||
      !samePin(pin, expected.pin) ||
      (decision !== "approve" && decision !== "reject") ||
      (decision === "approve" && expected.review !== "pass")
    )
      throw new Error("Human decision does not match an eligible review");
    let protectedDigest: string | undefined;
    if (decision === "approve" && this.#plan.tree) {
      const paths = await this.#protectedPaths(expected.pin);
      if (paths.length) {
        const acknowledged = options?.acknowledgeProtected;
        if (
          !Array.isArray(acknowledged) ||
          acknowledged.some((path) => typeof path !== "string")
        )
          throw new Error("Human decision does not match an eligible review");
        const sorted = [...new Set(acknowledged)].sort();
        if (
          sorted.length !== paths.length ||
          paths.some((path, i) => path !== sorted[i])
        )
          throw new Error("Human decision does not match an eligible review");
        protectedDigest = sha256(JSON.stringify(paths));
      }
    }
    const humanReview = options?.humanReviewPaths?.length
      ? await this.#journal.saveHumanReviewPaths(options.humanReviewPaths)
      : undefined;
    await this.#journal.append(events.length, {
      kind: "human.decided",
      ...expected.pin,
      ...(humanReview && { humanReview }),
      decision,
      answererKind: options?.answererKind ?? "human",
      delegated: options?.delegated ?? false,
      ...(protectedDigest ? { protectedDigest } : {}),
      ...(options?.approvalId ? { approvalId: options.approvalId } : {}),
    });
  }

  async integrate(
    id?: string,
    options?: {
      allowUnverified?: true;
      authorize?: () => void | Promise<void>;
      verificationSelection?: VerificationSelection;
      verificationConfigCurrent?: () => boolean;
      verificationObserver?: {
        begin(): string;
        finish(
          id: string,
          passed: boolean | null,
          failure?: "env-missing" | VerificationResult["failure"],
          actorFailure?: ActorFailure,
        ): void;
      };
    },
  ): Promise<"completed" | "denied" | "uncertain"> {
    const events = await this.#journal.read();
    const { pin, review } = latestPin(events, await this.#target());
    const last = events.at(-1);
    if (last?.kind !== "human.decided" && last?.kind !== "review.submitted")
      throw new Error("Integration has already been attempted");
    const append = this.#writer(events.length);
    if (
      last.kind !== "human.decided" ||
      last.decision !== "approve" ||
      review !== "pass" ||
      !samePin(last, pin)
    ) {
      await append({ kind: "denied", reason: "no-approval" });
      return "denied";
    }
    if ((await this.#git.head()) !== pin.base) {
      await append({ kind: "denied", reason: "stale-base" });
      return "denied";
    }
    if (this.#plan.tree) {
      const paths = await this.#protectedPaths(pin);
      if (
        paths.length &&
        last.protectedDigest !== sha256(JSON.stringify(paths))
      ) {
        await append({ kind: "denied", reason: "no-approval" });
        return "denied";
      }
    }
    const diff = await this.#git.diff(
      pin.base,
      pin.candidate,
      this.#fileExpectation(),
    );
    if (sha256(diff) !== pin.digest) {
      await append({ kind: "denied", reason: "evidence" });
      return "denied";
    }
    const skipVerification =
      !this.#plan.verification &&
      this.#plan.allowUnverified &&
      options?.allowUnverified;
    const selection = await this.verificationSelection(pin);
    if (
      !checkVerificationSelection(selection, options?.verificationSelection)
    ) {
      await append({
        kind: "denied",
        reason:
          (await this.#git.head()) === pin.base
            ? "verification-selection-changed"
            : "stale-base",
      });
      return "denied";
    }
    if (!skipVerification) {
      const observer = options?.verificationObserver;
      const verificationId = observer?.begin() ?? id;
      let result: VerificationResult | undefined;
      let missingEnvironment: EnvironmentError | undefined;
      try {
        result = await this.#verify(
          pin,
          diff,
          append,
          verificationId,
          undefined,
          selection,
        );
      } catch (error) {
        if (
          !verificationId ||
          !(error instanceof EnvironmentError) ||
          error.code !== "env-missing"
        )
          throw error;
        missingEnvironment = error;
      } finally {
        observer?.finish(
          verificationId!,
          result?.passed ?? null,
          missingEnvironment ? "env-missing" : result?.failure,
          result?.actorFailure,
        );
      }
      if (!result?.passed) {
        await append({ kind: "denied", reason: "verification" });
        if (missingEnvironment) throw missingEnvironment;
        return "denied";
      }
    }
    if (options?.verificationConfigCurrent?.() === false) {
      await append({
        kind: "denied",
        reason:
          (await this.#git.head()) === pin.base
            ? "verification-selection-changed"
            : "stale-base",
      });
      return "denied";
    }
    try {
      await options?.authorize?.();
    } catch (error) {
      await append({ kind: "denied", reason: "human-review-required" });
      throw error;
    }
    await append({ kind: "integration.authorized", ...pin });
    try {
      await this.#git.advance(pin.base, pin.candidate, this.#fileExpectation());
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "stale-base") {
        await append({ kind: "denied", reason: "stale-base" });
        return "denied";
      }
      await append({ kind: "integration.uncertain", candidate: pin.candidate });
      return "uncertain";
    }
    await append({ kind: "integration.completed", candidate: pin.candidate });
    return "completed";
  }

  async verificationSelection(
    pin: PinnedCandidate,
  ): Promise<VerificationSelection | undefined> {
    const plan = this.#plan.verification;
    if (!plan?.steps) return;
    let changes: VerificationChanges | undefined;
    try {
      changes = await plan.changes?.(pin);
    } catch {
      // Missing diff evidence requires every step.
    }
    return selectVerificationSteps(plan.steps, changes, [
      plan.profile ?? "base",
      plan.command.timeoutMs,
      plan.command.argv[3] === "verify-root" ? "verify-root" : "verify",
    ]);
  }

  async #screenVerificationSelection(
    selection: VerificationSelection | undefined,
  ) {
    if (!selection) return;
    const scan = this.#plan.scanCandidate ?? builtInCredentialScanner;
    await scan(...strictSources(selection.steps));
  }

  async #verify(
    pin: PinnedCandidate,
    diff: Uint8Array,
    append: (event: Event) => Promise<void>,
    id?: string,
    provisioned?: Awaited<ReturnType<EnsureTaskEnvironment>>,
    selection?: VerificationSelection,
  ): Promise<VerificationResult> {
    const plan = this.#plan.verification;
    if (!plan) throw new Error("Verification is not configured");
    selection ??= await this.verificationSelection(pin);
    await this.#screenVerificationSelection(selection);
    const selectedCommand =
      plan.steps && selection
        ? verificationStepCommand(plan.command, plan.steps, selection)
        : undefined;
    await append({ kind: "verification.authorized", ...pin });
    const { profile } = plan;
    const files = [
      ...(this.#plan.tree ? [] : await this.#candidateFiles(pin, diff)),
      ...this.#suiteFiles(),
      ...(selectedCommand?.files ?? []),
    ];
    // Tree mode: the whole candidate tree, not sparse, so tests see the repo.
    const prepared = this.#plan.tree
      ? await this.#git.prepareWorkspace({ base: pin.candidate })
      : undefined;
    let verification: VerificationRun;
    let held: Awaited<ReturnType<EnsureTaskEnvironment>> | undefined;
    try {
      held =
        provisioned ??
        (await this.#plan.ensureEnvironment?.({
          role: "Verification",
          commit: pin.candidate,
          profile,
          executionId: id,
        }));
      verification = await this.#host.runVerification(
        {
          sandbox: {
            maxLifetimeMs: Math.max(
              300_000,
              plan.command.timeoutMs + VERIFICATION_LIFETIME_GRACE_MS,
            ),
            readOnlyFiles: files,
            ...(profile !== undefined ? { profile } : {}),
            ...(held
              ? {
                  environment:
                    held.environment.layers &&
                    plan.command.argv[3] === "verify-root"
                      ? { ...held.environment, artifactHome: "root" as const }
                      : held.environment,
                }
              : {}),
            ...(prepared
              ? { repository: { gitDir: prepared.gitDir, tree: prepared.tree } }
              : {}),
          },
          command: selectedCommand?.command ?? plan.command,
          ...(plan.captureFailureTail ? { captureFailureTail: true } : {}),
        },
        id,
      );
    } catch (error) {
      if (
        !id ||
        !(error instanceof EnvironmentError) ||
        (error.code !== "env-lock-mismatch" &&
          error.code !== "env-output-collision" &&
          error.code !== "env-missing")
      )
        throw error;
      await append({
        kind: "verification.finished",
        run: id,
        digest: pin.digest,
        review: error.code === "env-missing" ? "failed" : "revise",
        failure: error.code,
        ...(selection && { steps: verificationStepResults(selection).steps }),
      });
      if (error.code === "env-missing") throw error;
      return { passed: false };
    } finally {
      try {
        if (!provisioned) held?.release();
      } finally {
        if (prepared) await this.#cleanup(prepared);
      }
    }
    const {
      review: legacyReview,
      tests,
      infrastructure,
    } = verificationResult(verification);
    const hostTimedOut = verification.outcome === "timed-out";
    const stepResults =
      selection &&
      verificationStepResults(
        selection,
        verification.outcome === "ok" || hostTimedOut
          ? verification.response
          : undefined,
        hostTimedOut,
      );
    const timedOut =
      hostTimedOut ||
      stepResults?.steps.some(({ status }) => status === "timed-out") === true;
    const verified = stepResults?.review ?? legacyReview;
    const timeoutNote = `Verification timed out after ${plan.command.timeoutMs / 1000} s.`;
    const infrastructureNote = infrastructure
      ? `Verification environment failed (sandbox outcome: ${infrastructure.sandboxOutcome}${infrastructure.code ? `, runtime: ${infrastructure.code}` : ""}). The candidate could not be verified.`
      : undefined;
    const rawTail = verification.failureTail;
    let tailDigest: string | undefined;
    const failingStep = stepResults?.steps.find(
      ({ name }) => name === stepResults.failedStep,
    );
    let note =
      failingStep?.status === "timed-out"
        ? `Verification step "${failingStep.name}" timed out.`
        : failingStep
          ? `Verification step "${failingStep.name}" exited unsuccessfully.`
          : timedOut
            ? timeoutNote
            : infrastructureNote;
    if (
      plan.captureFailureTail &&
      (verified === "revise" || timedOut || infrastructure) &&
      (!selection || failingStep || timedOut) &&
      rawTail &&
      rawTail.byteLength <= VERIFICATION_TAIL_LIMIT
    ) {
      tailDigest = sha256(rawTail);
      const prefix =
        (note ?? "Verification command exited unsuccessfully.") +
        `\n\n${verificationOutputHeading}\n`;
      const screened = await screenedVerificationTail(
        rawTail,
        this.#plan.scanCandidate,
        // Verification round history displays at most one tail's worth of bytes.
        VERIFICATION_TAIL_LIMIT - Buffer.byteLength(prefix),
      );
      if (screened) note = prefix + screened;
    }
    const runtimeCode = infrastructure?.code ?? verification.runtimeCode;
    if (
      !note &&
      verified === "concern" &&
      !infrastructure &&
      !timedOut &&
      !stepResults?.failedStep
    )
      note = `Verification produced no usable result${runtimeCode ? ` (runtime: ${runtimeCode})` : ""}.`;
    const notes = note
      ? await this.#journal.saveNote(note, VERIFICATION_NOTE_LIMIT_BYTES)
      : undefined;
    await append({
      kind: "verification.finished",
      run: verification.id,
      digest: pin.digest,
      review: verified,
      ...(timedOut ? { failure: "timed-out" as const } : {}),
      ...(infrastructure
        ? {
            failure: "infrastructure" as const,
            sandboxOutcome: infrastructure.sandboxOutcome,
          }
        : {}),
      ...(hostTimedOut && verification.cleanupFailedSandboxId
        ? { cleanupFailedSandboxId: verification.cleanupFailedSandboxId }
        : {}),
      ...(runtimeCode ? { runtimeCode } : {}),
      ...(tests && !selection ? { tests } : {}),
      ...(stepResults && {
        steps: stepResults.steps,
        ...(stepResults.failedStep && { failedStep: stepResults.failedStep }),
      }),
      ...(tailDigest ? { tailDigest } : {}),
      ...(notes ? { notes } : {}),
    });
    const actorFailure =
      verification.failure ??
      (timedOut
        ? { class: "timeout" as const }
        : verified === "concern"
          ? { class: "unknown" as const }
          : undefined);
    return {
      passed: verified === "pass",
      ...(actorFailure && { actorFailure }),
      ...(selection && { selection }),
      ...(infrastructure ? { failure: "verification-infrastructure" } : {}),
    };
  }
}
