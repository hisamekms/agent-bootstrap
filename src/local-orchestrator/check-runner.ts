import type {
  EnvironmentError,
  EnvironmentFailure,
} from "../environments/adapter.ts";
import { HostAuditError } from "../trusted-host.ts";
import {
  MODEL_COMMAND_TIMEOUT_MS,
  VERIFICATION_LIFETIME_GRACE_MS,
  type SandboxCommand,
  type SandboxRuntime,
} from "../sandbox-runtime.ts";
import { ROLE_PROFILES, type ProfileName } from "../sandbox-profiles.ts";
import { gradingInputDigest, validateCheckCommitId } from "./check-inputs.ts";
import {
  requireV2CheckInputs,
  type CheckWhen,
  type ResolvedChecks,
} from "./checks.ts";
import { ClaudeRunError } from "./claude-errors.ts";
import {
  builtInCredentialScanner,
  credentialHoldReason,
  CredentialScanIncomplete,
  type CredentialScanner,
} from "./credential-scan.ts";
import { escapeTerminalControls } from "./display-text.ts";
import type { HostCheckRunner } from "./host-check-run.ts";
import {
  boundedChangedPaths,
  matchTriggers,
  type ChangedPath,
} from "./host-checks.ts";
import { humanReviewMatcher } from "./human-review-paths.ts";
import { contentDigest } from "./model.ts";

type Check = ResolvedChecks["definitions"][number];

export interface CheckPin {
  readonly name: string;
  readonly mode: Check["mode"];
  readonly commit: string;
  readonly point: Exclude<CheckWhen, "implement">;
  readonly digest: string;
}

interface PlannedVerification extends Pick<
  Check,
  "slots" | "flaky" | "timeoutMs" | "triggers"
> {
  readonly pin: CheckPin;
  readonly argv: readonly string[];
  readonly inputs: readonly string[];
}

export interface HostCheckRequest extends CheckPin {
  readonly location: "host";
  /** Resolve through the private host-check declarations and approval flow. */
  readonly inputs: readonly string[];
  readonly hostCheck: Parameters<HostCheckRunner["run"]>[0]["check"]["name"];
}

export function planChecks(
  checks: Pick<ResolvedChecks, "definitions">,
  point: CheckWhen,
  commit: string,
) {
  validateCheckCommitId(commit);
  requireV2CheckInputs(checks);
  const verification: PlannedVerification[] = [];
  const hostRequests: HostCheckRequest[] = [];
  if (point === "implement") return { verification, hostRequests };
  for (const check of checks.definitions) {
    if (check.where === "session-vm" || !check.when.includes(point)) continue;
    const pin = {
      name: check.name,
      mode: check.mode,
      commit,
      point,
      digest: contentDigest(check),
    };
    if (check.where === "verification-vm") {
      verification.push({
        pin,
        argv: [...check.argv],
        inputs: [...(check.inputs ?? [])],
        slots: check.slots,
        flaky: check.flaky,
        ...(check.triggers !== undefined && { triggers: check.triggers }),
        ...(check.timeoutMs !== undefined && { timeoutMs: check.timeoutMs }),
      });
    } else if (check.where === "host") {
      hostRequests.push({
        ...pin,
        location: "host",
        hostCheck: check.hostCheck,
        inputs: [...(check.inputs ?? [])],
      });
    }
  }
  return { verification, hostRequests };
}

export interface VerificationCheckRequest {
  readonly commit: string;
  readonly sandbox: {
    readonly maxLifetimeMs: number;
    readonly profile: ProfileName;
    readonly verification: true;
  };
  readonly command: SandboxCommand & { readonly signal: AbortSignal };
  /**
   * Run environment preparation outside the Check timeout, as the legacy
   * verification path does. The timeout restarts in full after it.
   */
  readonly outsideTimeout?: <T>(work: () => Promise<T>) => Promise<T>;
}

export interface VerificationCheckRunner {
  /**
   * Prepare a fresh checkout of commit and use the offline Verification
   * sandbox port. The trusted host owns preparation and audit authorization.
   * Observe command.signal during startup and execution, and settle after
   * releasing resources so the next Check can use the slot.
   */
  run(request: VerificationCheckRequest): Promise<VerificationCheckResult>;
}

/**
 * A runner result. environmentFailure marks a host-made failure for a
 * candidate whose dependency environment cannot be used; it is Executor
 * feedback, not the Check command's own exit.
 */
export type VerificationCheckResult = Awaited<
  ReturnType<SandboxRuntime["exec"]>
> & {
  /** Digest of the environment bytes supplied to the VM, or null for no archive. */
  readonly environmentArchiveDigest?: string | null;
  readonly environmentFailure?: Extract<
    EnvironmentFailure,
    "env-lock-mismatch" | "env-output-collision"
  >;
};

type CheckOutput = { stdout: Uint8Array; stderr: Uint8Array };

export class VerificationCheckError extends Error {
  readonly code:
    | "vm-start-failed"
    | "command-not-found"
    | "runner-timeout"
    | "env-unavailable";
  readonly environmentFailure?: EnvironmentFailure;
  readonly networkTransient?: EnvironmentError["networkTransient"];
  readonly output?: CheckOutput;

  constructor(
    code: VerificationCheckError["code"],
    details: {
      environmentFailure?: EnvironmentFailure;
      networkTransient?: EnvironmentError["networkTransient"];
      output?: CheckOutput | undefined;
    } = {},
  ) {
    super(code);
    this.code = code;
    if (details.environmentFailure !== undefined)
      this.environmentFailure = details.environmentFailure;
    if (details.networkTransient !== undefined)
      this.networkTransient = details.networkTransient;
    if (details.output !== undefined) this.output = details.output;
  }
}

export type CheckRunStart = CheckPin & {
  readonly location: "verification-vm" | "host";
  readonly rerun: boolean;
  readonly retryOf?: Pick<CheckResultSummary, "code" | "exitCode">;
  readonly skipped?: true;
};

interface CheckRunRecorder {
  start(run: CheckRunStart): string;
  finish(
    id: string,
    status: CheckRun["status"] | "skipped",
    result: unknown,
  ): boolean | void;
}

export class CheckStartCancelled extends Error {}

type Outcome =
  | { classification: "check"; status: "passed"; code: "passed" }
  | { classification: "check"; status: "failed"; code: "check-failed" }
  | { classification: "check"; status: "timed-out"; code: "check-timeout" }
  | {
      classification: "infrastructure";
      status: "timed-out";
      code: "runner-timeout";
    }
  | {
      classification: "infrastructure";
      status: "interrupted";
      code: "runner-cancelled";
    }
  | {
      classification: "infrastructure";
      status: "error";
      code:
        | "vm-start-failed"
        | "command-not-found"
        | "runner-error"
        | "env-unavailable";
    }
  | {
      classification: "boundary-violation";
      status: "error";
      code: "credential-leak" | "scan-incomplete";
    };

type CheckResultSummary = {
  code: Outcome["code"];
  exitCode: number | null;
  durationMs: number;
  lastLines: string[];
  environmentArchiveDigest?: string | null;
  environmentFailure?: EnvironmentFailure;
  networkTransient?: EnvironmentError["networkTransient"];
  gradingInputDigest: string;
};

export interface CheckRun extends CheckPin {
  readonly taskId: string;
  readonly location: "verification-vm";
  readonly rerun: boolean;
  readonly classification: Outcome["classification"];
  readonly status: Outcome["status"];
  readonly startedAt: string;
  readonly finishedAt: string;
  /** Ready for workflow-store's bounded result field. */
  readonly result: Readonly<CheckResultSummary>;
}

export interface CheckBatchResult {
  readonly status: "pass" | "fail" | "pending-host" | "no-gates";
  readonly hardStop: boolean;
  readonly gateRuns: readonly CheckRun[];
  readonly advisoryRuns: readonly CheckRun[];
  readonly hostRequests: readonly HostCheckRequest[];
  readonly skippedRuns: readonly {
    name: string;
    mode: Check["mode"];
    code: "no-trigger" | "gate-not-passed";
  }[];
}

export class CheckSkipEvidenceError extends Error {
  readonly code: ReturnType<typeof credentialHoldReason>;

  constructor(cause: unknown) {
    const code = credentialHoldReason(cause);
    super(code, { cause });
    this.code = code;
  }
}

const maxResultBytes = 4096;
const maxLastLines = 10;
const runnerTimeout = {
  classification: "infrastructure",
  status: "timed-out",
  code: "runner-timeout",
} as const satisfies Outcome;

function outputLines(bytes: Uint8Array) {
  return new TextDecoder()
    .decode(bytes.subarray(-maxResultBytes))
    .split(/\r?\n/);
}

function boundResult<T extends CheckResultSummary>(summary: T) {
  const { lastLines } = summary;
  while (Buffer.byteLength(JSON.stringify(summary)) > maxResultBytes) {
    if (lastLines.length > 1) lastLines.shift();
    else
      lastLines[0] = lastLines[0]!.slice(Math.ceil(lastLines[0]!.length / 2));
  }
  return summary;
}

function runnerOutcome(
  result: Awaited<ReturnType<VerificationCheckRunner["run"]>>,
): Outcome {
  if (result.status === "timed-out")
    return {
      classification: "check",
      status: "timed-out",
      code: "check-timeout",
    };
  if (result.status === "cancelled")
    return {
      classification: "infrastructure",
      status: "interrupted",
      code: "runner-cancelled",
    };
  if (result.exitCode === 0)
    return { classification: "check", status: "passed", code: "passed" };
  if (result.exitCode === null)
    return {
      classification: "infrastructure",
      status: "error",
      code: "runner-error",
    };
  return { classification: "check", status: "failed", code: "check-failed" };
}

/** Share one instance across CheckRunner invocations on the host. */
export class CheckSlots {
  readonly capacity: number;
  #available: number;
  #queue: { slots: number; ready: () => void }[] = [];

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1)
      throw new Error("Check slot capacity must be a positive integer");
    this.capacity = this.#available = capacity;
  }

  validate(slots: number) {
    if (!Number.isSafeInteger(slots) || slots < 1 || slots > this.capacity)
      throw new Error("Check exceeds the host slot capacity");
  }

  async run<T>(slots: number, action: () => Promise<T>): Promise<T> {
    this.validate(slots);
    const ready = Promise.withResolvers<void>();
    this.#queue.push({ slots, ready: ready.resolve });
    this.#schedule();
    await ready.promise;
    try {
      return await action();
    } finally {
      this.#available += slots;
      this.#schedule();
    }
  }

  #schedule() {
    let next = this.#queue[0];
    while (next && next.slots <= this.#available) {
      this.#available -= next.slots;
      this.#queue.shift();
      next.ready();
      next = this.#queue[0];
    }
  }
}

export class CheckRunner {
  readonly #runner: VerificationCheckRunner;
  readonly #slots: CheckSlots;

  constructor(runner: VerificationCheckRunner, slots: CheckSlots) {
    this.#runner = runner;
    this.#slots = slots;
  }

  async run({
    taskId,
    gitDir,
    checks,
    commit,
    point,
    changes,
    bindingDigest,
    recorder,
    scan = builtInCredentialScanner,
    serial = false,
    signal,
    resumeRetry,
  }: {
    taskId: string;
    gitDir: string;
    checks: Pick<ResolvedChecks, "definitions" | "profile">;
    commit: string;
    point: CheckWhen;
    changes?: readonly ChangedPath[] | undefined;
    bindingDigest?: string;
    recorder?: CheckRunRecorder;
    scan?: CredentialScanner;
    serial?: boolean;
    signal?: AbortSignal;
    resumeRetry?: NonNullable<CheckRunStart["retryOf"]>;
  }): Promise<CheckBatchResult> {
    const { verification, hostRequests } = planChecks(checks, point, commit);
    verification.sort(
      (a, b) => Number(b.pin.mode === "gate") - Number(a.pin.mode === "gate"),
    );
    const profile = checks.profile ?? "base";
    if (verification.length && !ROLE_PROFILES.Verification.includes(profile))
      throw new Error("Check profile is outside the Verification allowlist");
    // Establish all grading evidence before sending any command to a runner.
    const prepared: { check: PlannedVerification; inputDigest: string }[] = [];
    for (const check of verification) {
      this.#slots.validate(check.slots);
      const inputDigest = await gradingInputDigest(
        gitDir,
        commit,
        check.inputs,
        check.pin.digest,
      );
      prepared.push({ check, inputDigest });
    }
    const hosts = await Promise.all(
      hostRequests.map(async (request) => ({
        ...request,
        digest: await gradingInputDigest(
          gitDir,
          commit,
          request.inputs,
          request.digest,
        ),
      })),
    );
    const changedPaths = changes?.map(({ path }) => path);
    const noTrigger = new Set(
      changes && changedPaths
        ? verification.filter(
            ({ triggers, inputs }) =>
              triggers !== undefined &&
              !matchTriggers(triggers, changes).required &&
              !humanReviewMatcher(inputs)(changedPaths).length,
          )
        : [],
    );
    const skipEvidence = {
      changedPaths: noTrigger.size
        ? boundedChangedPaths(changedPaths ?? [])
        : [],
      ...(bindingDigest !== undefined && { bindingDigest }),
    };
    if (recorder && skipEvidence.changedPaths.length) {
      try {
        const evidence = JSON.stringify(skipEvidence);
        await builtInCredentialScanner(evidence);
        if (scan !== builtInCredentialScanner) await scan(evidence);
      } catch (error) {
        throw new CheckSkipEvidenceError(error);
      }
    }
    const finishSkipped = (id: string, result: unknown) => {
      if (recorder?.finish(id, "skipped", result) === false)
        throw new CheckStartCancelled();
    };
    let hardStop = false;
    let failedGate = false;
    const skippedRuns: CheckBatchResult["skippedRuns"][number][] = [];
    const runCheck = async ({
      check,
      inputDigest,
    }: (typeof prepared)[number]): Promise<
      [CheckRun, ...CheckRun[]] | undefined
    > => {
      const { name, mode } = check.pin;
      const code = hardStop
        ? "hard-stop"
        : serial && failedGate && mode === "advisory"
          ? "gate-not-passed"
          : noTrigger.has(check)
            ? "no-trigger"
            : undefined;
      if (code) {
        if (recorder) {
          const id = recorder.start({
            ...check.pin,
            digest: inputDigest,
            location: "verification-vm",
            rerun: false,
            skipped: true,
          });
          finishSkipped(id, {
            code,
            ...(code !== "hard-stop" && { gradingInputDigest: inputDigest }),
            ...(code === "no-trigger" && skipEvidence),
          });
        }
        if (code !== "hard-stop") skippedRuns.push({ name, mode, code });
        return;
      }
      const run = (retryOf?: CheckRunStart["retryOf"]) =>
        this.#slots.run(check.slots, async () => {
          const pin = {
            ...check.pin,
            digest: inputDigest,
            location: "verification-vm" as const,
            rerun: retryOf !== undefined,
            ...(retryOf && {
              retryOf: {
                code: retryOf.code,
                exitCode: retryOf.exitCode,
              },
            }),
          };
          const id = recorder?.start(
            hardStop ? { ...pin, skipped: true } : pin,
          );
          if (hardStop) {
            if (id) finishSkipped(id, { code: "hard-stop" });
            return;
          }
          const attempt = await this.#attempt(
            check,
            taskId,
            profile,
            inputDigest,
            pin.rerun,
            scan,
            signal,
          );
          if (id)
            recorder!.finish(
              id,
              attempt.status,
              boundResult({
                ...attempt.result,
                classification: attempt.classification,
              }),
            );
          // Mark the batch before releasing the slot so queued work can stop.
          hardStop ||= attempt.classification === "boundary-violation";
          return attempt;
        });
      if (resumeRetry) {
        const retried = await run(resumeRetry);
        return retried && [retried];
      }
      const first = await run();
      if (!first) return;
      const retry =
        check.flaky === "retry-once" &&
        first.classification === "check" &&
        first.status !== "passed";
      const second = retry ? await run(first.result) : undefined;
      if (mode === "gate" && (second ?? first).status !== "passed")
        failedGate = true;
      return second ? [first, second] : [first];
    };
    const completed = [];
    if (serial) {
      for (const item of prepared) completed.push(await runCheck(item));
    } else {
      const results = await Promise.allSettled(prepared.map(runCheck));
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        completed.push(result.value);
      }
    }
    const groups = completed.filter((runs) => runs !== undefined);
    const gateRuns = groups.filter(([run]) => run.mode === "gate");
    const advisoryRuns = groups.filter(([run]) => run.mode === "advisory");
    for (const { inputs: _, hostCheck: __, ...pin } of hosts) {
      const id = recorder?.start({ ...pin, rerun: false, skipped: true });
      if (id)
        finishSkipped(id, {
          code: hardStop
            ? "hard-stop"
            : pin.mode === "advisory"
              ? "host-check-advisory"
              : "host-check-required",
        });
    }
    // Resolved configs require a trigger-free VM gate at each point with a
    // triggered VM gate. The Conductor also requires an executed gate to pass.
    const status =
      hardStop || failedGate
        ? "fail"
        : hostRequests.some(({ mode }) => mode === "gate")
          ? "pending-host"
          : gateRuns.length || skippedRuns.some(({ mode }) => mode === "gate")
            ? "pass"
            : "no-gates";
    return {
      status,
      hardStop,
      gateRuns: gateRuns.flat(),
      advisoryRuns: advisoryRuns.flat(),
      hostRequests: hardStop ? [] : hosts,
      skippedRuns,
    };
  }

  async #attempt(
    check: PlannedVerification,
    taskId: string,
    profile: ProfileName,
    inputDigest: string,
    rerun: boolean,
    scan: CredentialScanner,
    cancellation?: AbortSignal,
  ): Promise<CheckRun> {
    const startedAt = new Date().toISOString();
    const { pin } = check;
    const started = performance.now();
    const timeoutMs = check.timeoutMs ?? MODEL_COMMAND_TIMEOUT_MS;
    const maxLifetimeMs = timeoutMs + VERIFICATION_LIFETIME_GRACE_MS;
    const deadline = new AbortController();
    const signal = cancellation
      ? AbortSignal.any([cancellation, deadline.signal])
      : deadline.signal;
    let paused = false;
    let clock: AbortSignal | undefined;
    const startClock = () => {
      const current = AbortSignal.timeout(maxLifetimeMs);
      clock = current;
      const expire = () => {
        if (!paused && clock === current) deadline.abort(current.reason);
      };
      if (current.aborted) expire();
      else current.addEventListener("abort", expire, { once: true });
    };
    startClock();
    const outsideTimeout = async <T>(work: () => Promise<T>): Promise<T> => {
      if (signal.aborted) return work();
      paused = true;
      try {
        return await work();
      } finally {
        paused = false;
        if (!signal.aborted) startClock();
      }
    };
    let outcome: Outcome;
    let output: CheckOutput | undefined;
    let environmentArchiveDigest: string | null | undefined;
    let environmentFailure: EnvironmentFailure | undefined;
    let networkTransient: EnvironmentError["networkTransient"];
    let exitCode: number | null = null;
    let lastLines: string[] = [];
    try {
      const result = await this.#runner.run({
        commit: pin.commit,
        sandbox: { profile, verification: true, maxLifetimeMs },
        command: { argv: [...check.argv], timeoutMs, signal },
        outsideTimeout,
      });
      outcome = signal.aborted ? runnerTimeout : runnerOutcome(result);
      exitCode = result.exitCode;
      environmentArchiveDigest = result.environmentArchiveDigest;
      environmentFailure = result.environmentFailure;
      output = result;
    } catch (error) {
      if (error instanceof HostAuditError) throw error;
      const code =
        error instanceof VerificationCheckError ? error.code : "runner-error";
      if (error instanceof VerificationCheckError) {
        ({ output, environmentFailure, networkTransient } = error);
      }
      outcome =
        error instanceof ClaudeRunError && error.code === "credential-leak"
          ? {
              classification: "boundary-violation",
              status: "error",
              code:
                error instanceof CredentialScanIncomplete
                  ? "scan-incomplete"
                  : "credential-leak",
            }
          : code === "runner-timeout" ||
              (signal.aborted &&
                code !== "env-unavailable" &&
                code !== "command-not-found")
            ? runnerTimeout
            : { classification: "infrastructure", status: "error", code };
    }
    if (output) {
      try {
        const { stdout, stderr } = output;
        await builtInCredentialScanner(stdout, stderr);
        if (scan !== builtInCredentialScanner) await scan(stdout, stderr);
        lastLines = [...outputLines(stdout), ...outputLines(stderr)]
          .filter(Boolean)
          .slice(-maxLastLines)
          .map(escapeTerminalControls);
      } catch (error) {
        outcome = {
          classification: "boundary-violation",
          status: "error",
          code:
            error instanceof ClaudeRunError &&
            !(error instanceof CredentialScanIncomplete) &&
            error.code === "credential-leak"
              ? "credential-leak"
              : "scan-incomplete",
        };
      }
    }
    return {
      ...pin,
      taskId,
      location: "verification-vm",
      rerun,
      classification: outcome.classification,
      status: outcome.status,
      startedAt,
      finishedAt: new Date().toISOString(),
      result: boundResult({
        code: outcome.code,
        exitCode,
        durationMs: Math.round(performance.now() - started),
        lastLines,
        ...(environmentArchiveDigest !== undefined && {
          environmentArchiveDigest,
        }),
        ...(environmentFailure && { environmentFailure }),
        ...(outcome.code === "env-unavailable" &&
          environmentFailure === "env-fetch-failed" &&
          networkTransient && { networkTransient }),
        gradingInputDigest: inputDigest,
      }),
    };
  }
}
