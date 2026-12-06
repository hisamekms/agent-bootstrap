import {
  MODEL_COMMAND_TIMEOUT_MS,
  VERIFICATION_LIFETIME_GRACE_MS,
  type SandboxCommand,
  type SandboxRuntime,
  type SandboxSpec,
} from "../sandbox-runtime.ts";
import { ROLE_PROFILES, type ProfileName } from "../sandbox-profiles.ts";
import { gradingInputDigest, validateCheckCommitId } from "./check-inputs.ts";
import type { CheckWhen, ResolvedChecks } from "./checks.ts";
import { ClaudeRunError } from "./claude-errors.ts";
import {
  builtInCredentialScanner,
  CredentialScanIncomplete,
} from "./credential-scan.ts";
import { escapeTerminalControls } from "./display-text.ts";
import type { HostCheckRunner } from "./host-check-run.ts";
import { contentDigest } from "./model.ts";

type Check = ResolvedChecks["definitions"][number];

interface CheckPin {
  readonly name: string;
  readonly mode: Check["mode"];
  readonly commit: string;
  readonly point: Exclude<CheckWhen, "implement">;
  readonly digest: string;
}

interface PlannedVerification extends Pick<
  Check,
  "slots" | "flaky" | "timeoutMs"
> {
  readonly pin: CheckPin;
  readonly argv: readonly string[];
  readonly inputs: readonly string[];
}

export interface HostCheckRequest extends CheckPin {
  readonly location: "host";
  /** Resolve through the private host-check declarations and approval flow. */
  readonly hostCheck: Parameters<HostCheckRunner["run"]>[0]["check"]["name"];
}

export function planChecks(
  checks: Pick<ResolvedChecks, "definitions">,
  point: CheckWhen,
  commit: string,
) {
  validateCheckCommitId(commit);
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
        ...(check.timeoutMs !== undefined && { timeoutMs: check.timeoutMs }),
      });
    } else if (check.where === "host") {
      hostRequests.push({
        ...pin,
        location: "host",
        hostCheck: check.hostCheck,
      });
    }
  }
  return { verification, hostRequests };
}

export interface VerificationCheckRequest {
  readonly commit: string;
  readonly sandbox: Pick<SandboxSpec, "maxLifetimeMs"> & {
    readonly profile: ProfileName;
    readonly verification: true;
  };
  readonly command: SandboxCommand & { readonly signal: AbortSignal };
}

export interface VerificationCheckRunner {
  /**
   * Prepare a fresh checkout of commit and use the offline Verification
   * sandbox port. The trusted host owns preparation and audit authorization.
   * Observe command.signal during startup and execution, and settle after
   * releasing resources so the next Check can use the slot.
   */
  run(request: VerificationCheckRequest): ReturnType<SandboxRuntime["exec"]>;
}

export class VerificationCheckError extends Error {
  readonly code: "vm-start-failed" | "command-not-found" | "runner-timeout";

  constructor(code: VerificationCheckError["code"]) {
    super(code);
    this.code = code;
  }
}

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
      code: "vm-start-failed" | "command-not-found" | "runner-error";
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

function boundResult(summary: CheckResultSummary) {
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
  }: {
    taskId: string;
    gitDir: string;
    checks: Pick<ResolvedChecks, "definitions" | "profile">;
    commit: string;
    point: CheckWhen;
  }): Promise<CheckBatchResult> {
    const { verification, hostRequests } = planChecks(checks, point, commit);
    const profile = checks.profile ?? "base";
    if (verification.length && !ROLE_PROFILES.Verification.includes(profile))
      throw new Error("Check profile is outside the Verification allowlist");
    // Establish all grading evidence before sending any command to a runner.
    const prepared = [];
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
    let hardStop = false;
    const groups = (
      await Promise.all(
        prepared.map(
          async ({
            check,
            inputDigest,
          }): Promise<[CheckRun, ...CheckRun[]] | undefined> => {
            const run = (rerun: boolean) =>
              this.#slots.run(check.slots, async () => {
                if (hardStop) return;
                const attempt = await this.#attempt(
                  check,
                  taskId,
                  profile,
                  inputDigest,
                  rerun,
                );
                // Mark the batch before releasing the slot so queued work can stop.
                hardStop ||= attempt.classification === "boundary-violation";
                return attempt;
              });
            const first = await run(false);
            if (!first) return;
            const retry =
              check.flaky === "retry-once" &&
              first.classification === "check" &&
              first.status !== "passed";
            const second = retry ? await run(true) : undefined;
            return second ? [first, second] : [first];
          },
        ),
      )
    ).filter((runs) => runs !== undefined);
    const gateRuns = groups.filter(([run]) => run.mode === "gate");
    const advisoryRuns = groups.filter(([run]) => run.mode === "advisory");
    const status =
      hardStop || gateRuns.some((runs) => runs.at(-1)!.status !== "passed")
        ? "fail"
        : hostRequests.some(({ mode }) => mode === "gate")
          ? "pending-host"
          : gateRuns.length
            ? "pass"
            : "no-gates";
    return {
      status,
      hardStop,
      gateRuns: gateRuns.flat(),
      advisoryRuns: advisoryRuns.flat(),
      hostRequests,
    };
  }

  async #attempt(
    check: PlannedVerification,
    taskId: string,
    profile: ProfileName,
    inputDigest: string,
    rerun: boolean,
  ): Promise<CheckRun> {
    const startedAt = new Date().toISOString();
    const { pin } = check;
    const started = performance.now();
    const timeoutMs = check.timeoutMs ?? MODEL_COMMAND_TIMEOUT_MS;
    const maxLifetimeMs = timeoutMs + VERIFICATION_LIFETIME_GRACE_MS;
    const signal = AbortSignal.timeout(maxLifetimeMs);
    let outcome: Outcome;
    let resultReceived = false;
    let exitCode: number | null = null;
    let lastLines: string[] = [];
    try {
      const result = await this.#runner.run({
        commit: pin.commit,
        sandbox: { profile, verification: true, maxLifetimeMs },
        command: { argv: [...check.argv], timeoutMs, signal },
      });
      resultReceived = true;
      outcome = signal.aborted ? runnerTimeout : runnerOutcome(result);
      exitCode = result.exitCode;
      try {
        const { stdout, stderr } = result;
        await builtInCredentialScanner(stdout, stderr);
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
    } catch (error) {
      const code =
        error instanceof VerificationCheckError ? error.code : "runner-error";
      outcome =
        code === "runner-timeout" || (!resultReceived && signal.aborted)
          ? runnerTimeout
          : { classification: "infrastructure", status: "error", code };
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
        gradingInputDigest: inputDigest,
      }),
    };
  }
}
