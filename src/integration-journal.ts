import { environmentPath } from "./environments/bun.ts";
import { maxRevisions } from "./generated/domain/Workflow.ts";
import {
  reviewAnswerRejections,
  reviewCorrectionRejections,
  validReviewCriterionIds,
  type ReviewAnswerEvidence,
} from "./local-orchestrator/review-criteria.ts";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  validInstructionLayersRecord,
  type InstructionLayersRecord,
} from "./instruction-layers.ts";
import {
  scopeRequestInvalidCauses,
  validScopeRequestPaths,
  type ScopeRequestEvidence,
  type ScopeRequestInvalidCause,
} from "./local-orchestrator/scope-request.ts";
import type { PathViolation } from "./local-orchestrator/path-violations.ts";
import {
  array,
  checkVerificationStepMatches,
  fields as objectFields,
  integer,
  oneOf,
  VERIFICATION_STEP_LIMIT,
  verificationStepMatch,
} from "./local-orchestrator/model.ts";
import type { VerificationStepResult } from "./local-orchestrator/verification-steps.ts";
import {
  NOTE_LIMIT_BYTES,
  VERIFICATION_TIMEOUT_LIMIT_MS,
  WORKER_MESSAGE_LIMIT,
  WORKER_SCOPE_REQUEST_LIMIT,
} from "./sandbox-runtime.ts";
import {
  PrivateJournal,
  checkPrivateDirectory,
  publishPrivateFile,
  uuidPattern,
} from "./private-journal.ts";

export {
  EXECUTOR_PATHS_NOTE_LIMIT_BYTES,
  NOTE_LIMIT_BYTES,
  VERIFICATION_NOTE_LIMIT_BYTES,
} from "./sandbox-runtime.ts";

export const EXECUTOR_REPORT_LIMIT_BYTES = 8 * 1024;
export const executorFailureReasons = [
  "no-changes",
  "path-violation",
  "executor-failed",
  "executor-timeout",
  "collection-failed",
] as const;
export type ExecutorFailureReason = (typeof executorFailureReasons)[number];
export type ExecutorFailure = {
  reason: ExecutorFailureReason;
  report?: string;
  rejectedPaths?: PathViolation[];
};

export function isExecutorFailureReason(
  value: unknown,
): value is ExecutorFailureReason {
  return executorFailureReasons.some((reason) => reason === value);
}
/** Revised candidates allowed after the first one. */
export const MAX_REVISIONS = maxRevisions();
const sha256 = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex");

const fields = {
  grant: uuidPattern,
  target: /^[a-f0-9]{64}$/,
  base: /^[a-f0-9]{40}$/,
  candidate: /^[a-f0-9]{40}$/,
  digest: /^[a-f0-9]{64}$/,
  run: uuidPattern,
  review: /^(pass|revise|concern)$/,
  cleanup: /^(complete|unknown)$/,
  decision: /^(approve|reject)$/,
  reason: new RegExp(
    `^(worker|no-approval|stale-base|evidence|verification|verification-selection-changed|human-review-required|${executorFailureReasons.join("|")})$`,
  ),
  round: /^[1-9][0-9]?$/,
  from: /^[a-f0-9]{64}$/,
  notes: /^[a-f0-9]{64}$/,
} as const;

const eventFields = {
  requested: ["target", "base"],
  "environment.outputs-excluded": ["run"],
  "environment.updated": ["candidate"],
  "environment.executor-base": ["candidate"],
  "environment.resolve-authorized": ["run", "digest"],
  "candidate.authorized": ["run", "digest"],
  "candidate.created": ["candidate", "digest"],
  "scope.granted": ["base", "candidate", "digest", "grant"],
  "candidate.failed": ["cleanup"],
  "candidate.rejected": ["digest", "notes"],
  "candidate.message-rejected": ["candidate", "digest", "notes"],
  "candidate.preflight-rejected": ["candidate", "digest", "notes"],
  "review.authorized": ["base", "candidate", "digest"],
  "review.answer": ["run", "digest"],
  "review.noted": ["run", "notes"],
  "review.submitted": ["run", "digest", "review"],
  "revision.requested": ["round", "from", "notes"],
  "human.decided": ["base", "candidate", "digest", "decision"],
  "verification.authorized": ["base", "candidate", "digest"],
  "verification.finished": ["run", "digest", "review"],
  "integration.authorized": ["base", "candidate", "digest"],
  "integration.completed": ["candidate"],
  "integration.uncertain": ["candidate"],
  denied: ["reason"],
} as const;

type Kind = keyof typeof eventFields;
type Base = {
  [K in Kind]: { readonly kind: K } & {
    readonly [F in (typeof eventFields)[K][number]]: string;
  };
}[Kind];
type EnvironmentPaths = {
  readonly changedPaths?: readonly string[];
  /**
   * Changed key files outside the Task paths, covered for the Provisioner's
   * update only. Executor edits to them still need ordinary scope growth.
   */
  readonly implicitPaths?: readonly string[];
};
type ReviewPullRequestDigests = {
  /** Digest of the Task PR title and body delivered to this Reviewer. */
  readonly prContentDigest?: string;
  readonly prDescriptionDigest?: string;
};

export function matchesAuthorizedPrDigests(
  authorized: ReviewPullRequestDigests,
  submitted: ReviewPullRequestDigests,
): boolean {
  // Older authorizations predate delivery digests.
  if (!authorized.prContentDigest && !authorized.prDescriptionDigest)
    return true;
  return (
    authorized.prContentDigest !== undefined &&
    authorized.prDescriptionDigest !== undefined &&
    authorized.prContentDigest === submitted.prContentDigest &&
    authorized.prDescriptionDigest === submitted.prDescriptionDigest
  );
}

type EventDetails = {
  requested: {
    readonly operatorInstructionDigest?: string;
    readonly instructionLayers?: { readonly worker: InstructionLayersRecord };
  };
  "revision.requested": {
    readonly instructionLayers?: { readonly worker: InstructionLayersRecord };
  };
  "review.authorized": ReviewPullRequestDigests & {
    readonly instructionLayers?: { readonly reviewer: InstructionLayersRecord };
  };
  "review.answer": { readonly evidence: ReviewAnswerEvidence };
  "review.submitted": ReviewPullRequestDigests & {
    /** Digest of the screened, content-addressed criterion assessment. */
    readonly criteriaDigest?: string;
    readonly override?: "criterion-unmet";
    readonly unmetCriterionIds?: readonly string[];
  };
  denied: {
    readonly notes?: string;
    readonly paths?: string;
  };
  "candidate.failed": {
    /** Why the host could not build the candidate, e.g. output-limit. */
    readonly runtimeCode?: string;
  };
  "environment.updated": EnvironmentPaths;
  "environment.executor-base": EnvironmentPaths;
  "environment.resolve-authorized": EnvironmentPaths & {
    readonly separateVmJob?: true;
  };
  "verification.finished": {
    readonly failure?:
      | "env-lock-mismatch"
      | "env-output-collision"
      | "env-missing"
      | "infrastructure"
      | "timed-out";
    readonly sandboxOutcome?: "failed" | "cancelled";
    readonly runtimeCode?: string;
    readonly tests?: { readonly passed: number; readonly failed: number };
    readonly tailDigest?: string;
    readonly notes?: string;
    readonly cleanupFailedSandboxId?: string;
    readonly steps?: readonly VerificationStepResult[];
    readonly failedStep?: string;
  };
  "candidate.created": {
    /** Tree mode only. The paths are recomputed from the pinned diff. */
    readonly protectedCount?: number;
    /** SHA-256 of the exact tree candidate commit message. */
    readonly messageDigest?: string;
    readonly resolved?: true;
    /** UTF-8 byte counts of the Worker text before and after the host cut it.
     * The candidate message then carries the host truncation marker. */
    readonly messageTruncated?: { readonly from: number; readonly to: number };
  };
  "human.decided": {
    /** Digest of the sorted protected paths the operator acknowledged. */
    readonly protectedDigest?: string;
    /** Joins the host decision to its authenticated approval record. */
    readonly approvalId?: string;
    readonly answererKind?: "human" | "agent";
    readonly delegated?: boolean;
    readonly humanReview?: {
      readonly reason: "human-review-paths";
      readonly pathsDigest: string;
    };
  };
};
type ScopeRequestEvent =
  | ({
      kind: "scope.requested";
      status: "valid";
      notes: string;
    } & ScopeRequestEvidence)
  | {
      kind: "scope.requested";
      status: "invalid";
      cause: ScopeRequestInvalidCause;
    };

type Event =
  | ScopeRequestEvent
  | {
      [K in Kind]: Extract<Base, { kind: K }> &
        (K extends keyof EventDetails ? EventDetails[K] : unknown);
    }[Kind];

export type IntegrationEvent = Event & { readonly at: string };

const testCount = (value: unknown) =>
  Number.isSafeInteger(value) &&
  (value as number) >= 0 &&
  (value as number) <= 100_000;

function validTests(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const tests = value as Record<string, unknown>;
  return (
    Object.keys(tests).sort().join(",") === "failed,passed" &&
    testCount(tests.passed) &&
    testCount(tests.failed)
  );
}

// The bound follows the collection limit; never lower WORKER_MESSAGE_LIMIT
// without migrating journals that recorded a larger proposal.
function validMessageTruncation(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { from, to } = value as Record<string, unknown>;
  return (
    Object.keys(value).length === 2 &&
    Object.hasOwn(value, "from") &&
    Object.hasOwn(value, "to") &&
    typeof from === "number" &&
    typeof to === "number" &&
    Number.isSafeInteger(from) &&
    Number.isSafeInteger(to) &&
    0 <= to &&
    to < from &&
    from <= WORKER_MESSAGE_LIMIT
  );
}

function validIntegrationInstructions(kind: Kind, value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const role = kind === "review.authorized" ? "Reviewer" : "Worker";
  const key = role === "Reviewer" ? "reviewer" : "worker";
  const record = (value as Record<string, unknown>)[key];
  return (
    Object.keys(value).length === 1 &&
    Object.hasOwn(value, key) &&
    validInstructionLayersRecord(record, role) &&
    record.base !== null
  );
}

function validVerificationSteps(data: Record<string, unknown>): boolean {
  try {
    let failedStep: string | undefined;
    let stopped = false;
    let ran = false;
    let unknown = false;
    let always = false;
    let stepTimedOut = false;
    const steps = array(data.steps, 1, VERIFICATION_STEP_LIMIT, (step) => {
      const entry = objectFields(step, [
        "name",
        "status",
        "reason",
        "matchedPaths",
        "matchedPathsOmitted",
        "exitCode",
        "durationMs",
      ]);
      const detail = verificationStepMatch(entry);
      const status = oneOf(entry.status, [
        "passed",
        "failed",
        "timed-out",
        "skipped",
        "not-run",
      ]);
      const reason = oneOf(entry.reason, [
        "always",
        "matched",
        "diff-unavailable",
        "no-trigger",
      ]);
      const matched =
        detail.matchedPaths.length > 0 ||
        detail.matchedPathsOmitted !== undefined;
      if (reason === "always") always = true;
      if (
        matched !== (reason === "matched") ||
        (status === "skipped") !== (reason === "no-trigger")
      )
        throw new Error("Invalid verification step");
      if (status === "skipped" || status === "not-run") {
        if (
          Object.hasOwn(entry, "exitCode") ||
          Object.hasOwn(entry, "durationMs")
        )
          throw new Error("Invalid verification step");
        if (status === "not-run") {
          unknown = true;
          stopped = true;
        }
      } else {
        if (stopped) throw new Error("Invalid verification step");
        const unreported =
          data.failure === "timed-out" &&
          status === "timed-out" &&
          !Object.hasOwn(entry, "exitCode") &&
          !Object.hasOwn(entry, "durationMs");
        if (!unreported) {
          const exitCode = integer(entry.exitCode, 0, 255);
          integer(entry.durationMs, 0, VERIFICATION_TIMEOUT_LIMIT_MS);
          if (
            (status === "passed") !== (exitCode === 0) ||
            (status === "timed-out" && exitCode !== 137)
          )
            throw new Error("Invalid verification step");
        }
        ran = true;
        if (status === "timed-out") stepTimedOut = true;
        if (status !== "passed") {
          stopped = true;
          failedStep = detail.name;
        }
      }
      return detail;
    });
    checkVerificationStepMatches(steps);
    if (
      !always ||
      // A timed-out step is recorded as a timed-out run and a concern.
      (stepTimedOut && data.failure !== "timed-out") ||
      Object.hasOwn(data, "tests") ||
      Object.hasOwn(data, "failedStep") !== (failedStep !== undefined) ||
      data.failedStep !== failedStep ||
      (Object.hasOwn(data, "tailDigest") &&
        failedStep === undefined &&
        data.failure !== "timed-out")
    )
      return false;
    if (data.failure === "timed-out") return data.review === "concern";
    if (data.review === "pass") return ran && !stopped;
    if (data.review === "revise" && !Object.hasOwn(data, "failure"))
      return failedStep !== undefined;
    return unknown && !ran;
  } catch {
    return false;
  }
}

function validReviewAnswerEvidence(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { attempt, result, reason, answerBytes, retryRun, verdict } =
    value as Record<string, unknown>;
  const keys = Object.keys(value).length;
  if (result === "invalid")
    return (
      (Object.hasOwn(value, "verdict")
        ? keys === 5 && (verdict === "pass" || verdict === "revise")
        : keys === 4) &&
      (attempt === 1 || attempt === 2) &&
      reviewAnswerRejections.some((allowed) => allowed === reason) &&
      typeof answerBytes === "number" &&
      Number.isSafeInteger(answerBytes) &&
      answerBytes >= 0
    );
  if (attempt !== 2) return false;
  if (result === "unavailable" && keys === 2) return true;
  if (typeof retryRun !== "string" || !uuidPattern.test(retryRun)) return false;
  if (result === "rejected")
    return (
      keys === 4 &&
      reviewCorrectionRejections.some((allowed) => allowed === reason)
    );
  return (
    keys === 3 &&
    (result === "requested" ||
      result === "accepted" ||
      result === "accepted-unknown-verdict" ||
      result === "failed" ||
      result === "unavailable")
  );
}

function decode(value: unknown): IntegrationEvent {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid integration event");
  const data = value as Record<string, unknown>;
  const kind = data.kind;
  if (kind === "scope.requested") {
    const valid =
      data.status === "valid"
        ? Object.keys(data).length === 7 &&
          validScopeRequestPaths(data.paths) &&
          typeof data.reasonDigest === "string" &&
          data.reasonDigest.length === 64 &&
          fields.digest.test(data.reasonDigest) &&
          data.notes === data.reasonDigest &&
          testCount(data.reasonBytes) &&
          Number(data.reasonBytes) <= WORKER_SCOPE_REQUEST_LIMIT
        : data.status === "invalid" &&
          Object.keys(data).length === 4 &&
          scopeRequestInvalidCauses.some((cause) => cause === data.cause);
    if (
      !valid ||
      typeof data.at !== "string" ||
      new Date(data.at).toISOString() !== data.at
    )
      throw new Error("Invalid integration event fields");
    return value as IntegrationEvent;
  }
  if (typeof kind !== "string" || !Object.hasOwn(eventFields, kind))
    throw new Error("Invalid integration event kind");
  const expected = eventFields[kind as Kind];
  const hasReviewAnswer = kind === "review.answer";
  if (hasReviewAnswer && !validReviewAnswerEvidence(data.evidence))
    throw new Error("Invalid integration event fields");
  const hasInstructionLayers =
    (kind === "requested" ||
      kind === "revision.requested" ||
      kind === "review.authorized") &&
    Object.hasOwn(data, "instructionLayers");
  if (
    hasInstructionLayers &&
    !validIntegrationInstructions(kind, data.instructionLayers)
  )
    throw new Error("Invalid integration event fields");
  const hasOperatorInstructionDigest =
    kind === "requested" && Object.hasOwn(data, "operatorInstructionDigest");
  if (
    hasOperatorInstructionDigest &&
    (typeof data.operatorInstructionDigest !== "string" ||
      data.operatorInstructionDigest.length !== 64 ||
      !fields.digest.test(data.operatorInstructionDigest))
  )
    throw new Error("Invalid integration event fields");
  const hasFailure =
    kind === "verification.finished" && Object.hasOwn(data, "failure");
  const missingEnvironment = hasFailure && data.failure === "env-missing";
  const timedOut = hasFailure && data.failure === "timed-out";
  const infrastructure = hasFailure && data.failure === "infrastructure";
  const hasSandboxOutcome =
    kind === "verification.finished" && Object.hasOwn(data, "sandboxOutcome");
  if (
    missingEnvironment
      ? data.review !== "failed"
      : timedOut || infrastructure
        ? data.review !== "concern"
        : hasFailure &&
          (data.review !== "revise" ||
            (data.failure !== "env-lock-mismatch" &&
              data.failure !== "env-output-collision"))
  )
    throw new Error("Invalid integration event fields");
  const hasRuntimeCode =
    (kind === "verification.finished" || kind === "candidate.failed") &&
    Object.hasOwn(data, "runtimeCode");
  if (
    hasRuntimeCode &&
    (typeof data.runtimeCode !== "string" ||
      !/^[a-z][a-z0-9-]{0,47}$/.test(data.runtimeCode))
  )
    throw new Error("Invalid integration event fields");
  const hasTests =
    kind === "verification.finished" && Object.hasOwn(data, "tests");
  const hasTailDigest =
    kind === "verification.finished" && Object.hasOwn(data, "tailDigest");
  const hasVerificationNotes =
    kind === "verification.finished" && Object.hasOwn(data, "notes");
  const hasSteps =
    kind === "verification.finished" && Object.hasOwn(data, "steps");
  const hasFailedStep = hasSteps && Object.hasOwn(data, "failedStep");
  if (hasSteps && !validVerificationSteps(data))
    throw new Error("Invalid integration event fields");
  const hasExecutorNotes = kind === "denied" && Object.hasOwn(data, "notes");
  const hasExecutorPaths = kind === "denied" && Object.hasOwn(data, "paths");
  const hasCleanupFailedSandboxId =
    kind === "verification.finished" &&
    Object.hasOwn(data, "cleanupFailedSandboxId");
  if (
    infrastructure !== hasSandboxOutcome ||
    (hasSandboxOutcome &&
      data.sandboxOutcome !== "failed" &&
      data.sandboxOutcome !== "cancelled") ||
    (hasCleanupFailedSandboxId &&
      (!timedOut ||
        typeof data.cleanupFailedSandboxId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(data.cleanupFailedSandboxId))) ||
    (hasTailDigest &&
      ((!timedOut &&
        !infrastructure &&
        (hasFailure || data.review !== "revise")) ||
        typeof data.tailDigest !== "string" ||
        !fields.digest.test(data.tailDigest))) ||
    (hasVerificationNotes &&
      ((!hasTailDigest &&
        !timedOut &&
        !infrastructure &&
        !hasFailedStep &&
        data.review !== "concern") ||
        typeof data.notes !== "string" ||
        !fields.notes.test(data.notes))) ||
    (hasExecutorNotes &&
      (!isExecutorFailureReason(data.reason) ||
        typeof data.notes !== "string" ||
        !fields.notes.test(data.notes))) ||
    (hasExecutorPaths &&
      (data.reason !== "path-violation" ||
        typeof data.paths !== "string" ||
        !fields.notes.test(data.paths)))
  )
    throw new Error("Invalid integration event fields");
  const hasProtectedCount =
    kind === "candidate.created" && Object.hasOwn(data, "protectedCount");
  const hasMessageDigest =
    kind === "candidate.created" && Object.hasOwn(data, "messageDigest");
  let reviewFieldCount = 0;
  if (kind === "review.authorized" || kind === "review.submitted") {
    for (const field of [
      "prContentDigest",
      "prDescriptionDigest",
      ...(kind === "review.submitted" ? ["criteriaDigest"] : []),
    ]) {
      if (!Object.hasOwn(data, field)) continue;
      const digest = data[field];
      if (typeof digest !== "string" || !fields.digest.test(digest))
        throw new Error("Invalid integration event fields");
      reviewFieldCount++;
    }
  }
  if (
    kind === "review.submitted" &&
    (Object.hasOwn(data, "override") ||
      Object.hasOwn(data, "unmetCriterionIds"))
  ) {
    if (
      data.override !== "criterion-unmet" ||
      data.review !== "revise" ||
      !Object.hasOwn(data, "criteriaDigest") ||
      !validReviewCriterionIds(data.unmetCriterionIds) ||
      data.unmetCriterionIds.length === 0
    )
      throw new Error("Invalid integration event fields");
    reviewFieldCount += 2;
  }
  const hasResolved =
    kind === "candidate.created" && Object.hasOwn(data, "resolved");
  if (hasResolved && data.resolved !== true)
    throw new Error("Invalid integration event fields");
  const hasSeparateVmJob =
    kind === "environment.resolve-authorized" &&
    Object.hasOwn(data, "separateVmJob");
  if (hasSeparateVmJob && data.separateVmJob !== true)
    throw new Error("Invalid integration event fields");
  const hasMessageTruncated =
    kind === "candidate.created" && Object.hasOwn(data, "messageTruncated");
  const hasProtectedDigest =
    kind === "human.decided" && Object.hasOwn(data, "protectedDigest");
  const hasApprovalId =
    kind === "human.decided" && Object.hasOwn(data, "approvalId");
  const hasAnswererKind =
    kind === "human.decided" && Object.hasOwn(data, "answererKind");
  const hasDelegated =
    kind === "human.decided" && Object.hasOwn(data, "delegated");
  const hasHumanReview =
    kind === "human.decided" && Object.hasOwn(data, "humanReview");
  if (hasHumanReview) {
    const review = data.humanReview as Partial<
      EventDetails["human.decided"]["humanReview"]
    >;
    if (
      !review ||
      Object.keys(review).length !== 2 ||
      review.reason !== "human-review-paths" ||
      typeof review.pathsDigest !== "string" ||
      !fields.digest.test(review.pathsDigest) ||
      data.decision !== "approve" ||
      data.answererKind !== "human" ||
      data.delegated !== false
    )
      throw new Error("Invalid integration event fields");
  }
  if (
    (hasApprovalId &&
      (typeof data.approvalId !== "string" ||
        !uuidPattern.test(data.approvalId))) ||
    (hasAnswererKind &&
      data.answererKind !== "human" &&
      data.answererKind !== "agent") ||
    (hasDelegated && typeof data.delegated !== "boolean")
  )
    throw new Error("Invalid integration event fields");
  const hasChangedPaths =
    (kind === "environment.updated" ||
      kind === "environment.executor-base" ||
      kind === "environment.resolve-authorized") &&
    Object.hasOwn(data, "changedPaths");
  if (
    hasChangedPaths &&
    (!Array.isArray(data.changedPaths) ||
      data.changedPaths.some(
        (path) =>
          typeof path !== "string" ||
          !environmentPath(path) ||
          (path !== "bun.lock" &&
            path !== "package.json" &&
            !path.endsWith("/package.json")),
      ))
  )
    throw new Error("Invalid integration event fields");
  // Older records have no implicitPaths. A present list names changed paths.
  const hasImplicitPaths =
    hasChangedPaths &&
    (kind === "environment.updated" || kind === "environment.executor-base") &&
    Object.hasOwn(data, "implicitPaths");
  if (
    hasImplicitPaths &&
    (!Array.isArray(data.implicitPaths) ||
      data.implicitPaths.length === 0 ||
      data.implicitPaths.some(
        (path, index, all) =>
          typeof path !== "string" ||
          !(data.changedPaths as unknown[]).includes(path) ||
          all.indexOf(path) !== index,
      ))
  )
    throw new Error("Invalid integration event fields");
  const optional = [
    hasReviewAnswer,
    hasInstructionLayers,
    hasOperatorInstructionDigest,
    hasChangedPaths,
    hasSeparateVmJob,
    hasImplicitPaths,
    hasFailure,
    hasSandboxOutcome,
    hasRuntimeCode,
    hasTests,
    hasTailDigest,
    hasVerificationNotes,
    hasSteps,
    hasFailedStep,
    hasExecutorNotes,
    hasExecutorPaths,
    hasCleanupFailedSandboxId,
    hasProtectedCount,
    hasMessageDigest,
    hasResolved,
    hasMessageTruncated,
    hasProtectedDigest,
    hasApprovalId,
    hasAnswererKind,
    hasDelegated,
    hasHumanReview,
  ].filter(Boolean).length;
  if (
    hasProtectedCount &&
    !(
      Number.isSafeInteger(data.protectedCount) &&
      (data.protectedCount as number) >= 0 &&
      (data.protectedCount as number) <= 10_000
    )
  )
    throw new Error("Invalid integration event fields");
  if (
    hasMessageDigest &&
    (typeof data.messageDigest !== "string" ||
      !fields.digest.test(data.messageDigest))
  )
    throw new Error("Invalid integration event fields");
  if (
    hasMessageTruncated &&
    (!hasMessageDigest || !validMessageTruncation(data.messageTruncated))
  )
    throw new Error("Invalid integration event fields");
  if (
    hasTests &&
    (missingEnvironment ||
      infrastructure ||
      !validTests(data.tests) ||
      (data.review === "pass" && (data.tests as { failed: number }).failed > 0))
  )
    throw new Error("Invalid integration event fields");
  if (
    hasProtectedDigest &&
    (data.decision !== "approve" ||
      typeof data.protectedDigest !== "string" ||
      !fields.digest.test(data.protectedDigest))
  )
    throw new Error("Invalid integration event fields");
  if (
    Object.keys(data).length !==
      expected.length + 2 + optional + reviewFieldCount ||
    typeof data.at !== "string" ||
    new Date(data.at).toISOString() !== data.at ||
    expected.some((field) => {
      if (field === "review" && missingEnvironment) return false;
      const content = data[field];
      return typeof content !== "string" || !fields[field].test(content);
    })
  )
    throw new Error("Invalid integration event fields");
  return value as IntegrationEvent;
}

// Reserve space for the initial candidate, a host update or rebase, and
// integration, plus a possible lock write-back in each revision. A malformed
// review can add three answer records per candidate.
const eventLimit = 27 + 17 * MAX_REVISIONS;

export class IntegrationJournalWriteError extends Error {
  readonly code = "journal-write-failed";

  constructor(cause: unknown) {
    super("Integration journal write failed", { cause });
    this.name = "IntegrationJournalWriteError";
  }
}

export class IntegrationJournal {
  readonly #journal: PrivateJournal<IntegrationEvent>;
  readonly #root: string;
  readonly #requireAudit: boolean;
  readonly id: string;

  constructor(root: string, id: string, options?: { requireAudit: true }) {
    this.#journal = new PrivateJournal(root, id, decode, eventLimit);
    this.#root = root;
    this.#requireAudit = options?.requireAudit ?? false;
    this.id = id;
  }

  async saveHumanReviewPaths(paths: readonly string[]) {
    return {
      reason: "human-review-paths" as const,
      pathsDigest: await this.saveNote(JSON.stringify(paths), 64 * 1024 * 1024),
    };
  }

  /** Store review notes as a private, content-addressed file. */
  async saveNote(
    text: string,
    limit = NOTE_LIMIT_BYTES,
    allowEmpty = false,
  ): Promise<string> {
    const bytes = Buffer.from(text, "utf8");
    if (
      (!allowEmpty && !bytes.length) ||
      bytes.length > limit ||
      text.includes("\0")
    )
      throw new Error("Invalid review notes");
    await checkPrivateDirectory(this.#root);
    const hash = sha256(bytes);
    try {
      await publishPrivateFile(this.#root, `note-${hash}`, bytes);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        sha256(await this.readNote(hash, limit)) !== hash
      )
        throw new Error("Review notes could not be stored");
    }
    return hash;
  }

  async readNote(hash: string, limit = NOTE_LIMIT_BYTES): Promise<Uint8Array> {
    if (!fields.notes.test(hash)) throw new Error("Invalid notes digest");
    const path = join(this.#root, `note-${hash}`);
    const info = await lstat(path);
    if (!info.isFile() || info.size > limit)
      throw new Error("Review notes integrity check failed");
    const data = await readFile(path);
    if (data.length > limit || sha256(data) !== hash)
      throw new Error("Review notes integrity check failed");
    return data;
  }

  read(): Promise<IntegrationEvent[]> {
    return this.#journal.read();
  }

  append(priorCount: number, event: Event): Promise<void> {
    const write = this.#journal.append(priorCount, {
      ...event,
      at: new Date().toISOString(),
    });
    return this.#requireAudit
      ? write.catch((cause: unknown) => {
          throw new IntegrationJournalWriteError(cause);
        })
      : write;
  }
}
