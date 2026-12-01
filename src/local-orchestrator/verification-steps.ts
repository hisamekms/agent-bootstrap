import type { LocalGitIntegration } from "../git-integration.ts";
import type { SandboxCommand, SandboxFile } from "../sandbox-runtime.ts";
import {
  parseVerificationStepVerdict,
  verificationStepFilePrefix,
  verificationStepsCommandScript,
  verificationStepsRootCommandScript,
  verificationStepsVersion,
} from "../verification-output.ts";
import { matchTriggers } from "./host-checks.ts";
import {
  contentDigest,
  VERIFICATION_MATCHED_PATH_BYTES,
  type VerificationSelection,
  type VerificationStepMatch,
} from "./model.ts";

export type VerificationStep = {
  readonly name: string;
  readonly argv: readonly string[];
  readonly triggers?: readonly string[];
  readonly timeoutMs?: number;
};

export type VerificationChanges = Awaited<
  ReturnType<LocalGitIntegration["candidateChanges"]>
>;

export function stepsIdentity(
  steps: readonly VerificationStep[],
  label: string,
) {
  return [verificationStepsVersion, label, contentDigest(steps)];
}

export function selectVerificationSteps(
  steps: readonly VerificationStep[],
  changes: VerificationChanges | undefined,
  /** Profile, overall timeout and user label; a change lapses approval. */
  configIdentity?: unknown,
): VerificationSelection {
  let remaining = VERIFICATION_MATCHED_PATH_BYTES;
  const matchDigests: string[] = [];
  const selected: VerificationSelection["steps"] = steps.map(
    ({ name, triggers }) => {
      const matched =
        triggers && changes ? matchTriggers(triggers, changes).matched : [];
      matchDigests.push(contentDigest(matched));
      const matchedPaths: string[] = [];
      for (const path of matched) {
        const bytes = Buffer.byteLength(JSON.stringify(path)) + 1;
        if (bytes > remaining) continue;
        matchedPaths.push(path);
        remaining -= bytes;
      }
      if (triggers && changes && matched.length === 0)
        return { name, status: "skipped", reason: "no-trigger", matchedPaths };
      return {
        name,
        status: "ran",
        reason: !triggers ? "always" : changes ? "matched" : "diff-unavailable",
        matchedPaths,
        ...(matched.length > matchedPaths.length && {
          matchedPathsOmitted: matched.length - matchedPaths.length,
        }),
      };
    },
  );
  return {
    declarationDigest: contentDigest(
      configIdentity === undefined ? steps : [configIdentity, steps],
    ),
    matchesDigest: contentDigest(matchDigests),
    steps: selected,
  };
}

export function sameVerificationSelection(
  current: VerificationSelection | undefined,
  expected: VerificationSelection | undefined,
): boolean {
  if (current === undefined || expected === undefined)
    return current === expected;
  return contentDigest(current) === contentDigest(expected);
}

export class VerificationDiffUnavailableError extends Error {}

export function checkVerificationSelection(
  current: VerificationSelection | undefined,
  expected: VerificationSelection | undefined,
): boolean {
  if (
    expected &&
    current?.steps.some(({ reason }) => reason === "diff-unavailable") &&
    !expected.steps.some(({ reason }) => reason === "diff-unavailable")
  )
    throw new VerificationDiffUnavailableError("Verification diff unavailable");
  return sameVerificationSelection(current, expected);
}

export function verificationStepCommand(
  command: SandboxCommand,
  steps: readonly VerificationStep[],
  selection: VerificationSelection,
): { command: SandboxCommand; files: SandboxFile[] } {
  const root = command.argv[3] === "verify-root";
  const { timeoutMs } = command;
  // Reserve time for VM exec latency, FIFO drain, snapshot and excerpt generation.
  const budget = timeoutMs - Math.min(8000, Math.floor(timeoutMs / 4));
  const files = steps
    .filter((_, index) => selection.steps[index]?.status === "ran")
    .map((step, index) => ({
      path: verificationStepFilePrefix + index,
      bytes: Buffer.from(
        [
          String(step.timeoutMs ?? timeoutMs),
          ...step.argv.map((arg) => Buffer.from(arg).toString("base64")),
          "",
        ].join("\n"),
      ),
    }));
  return {
    command: {
      ...command,
      argv: [
        "/bin/sh",
        "-c",
        root
          ? verificationStepsRootCommandScript
          : verificationStepsCommandScript,
        root ? "verify-root" : "verify",
        String(budget),
        String(files.length),
      ],
    },
    files,
  };
}

export type VerificationStepResult = VerificationStepMatch &
  (
    | { readonly status: "skipped"; readonly reason: "no-trigger" }
    | {
        readonly status: "not-run";
        readonly reason: "always" | "matched" | "diff-unavailable";
      }
    | {
        readonly status: "timed-out";
        readonly reason: "always" | "matched" | "diff-unavailable";
        readonly exitCode?: never;
        readonly durationMs?: never;
      }
    | {
        readonly status: "passed" | "failed" | "timed-out";
        readonly reason: "always" | "matched" | "diff-unavailable";
        readonly exitCode: number;
        readonly durationMs: number;
      }
  );

export function verificationStepResults(
  selection: VerificationSelection,
  response?: Uint8Array,
  hostTimedOut = false,
): {
  steps: VerificationStepResult[];
  failedStep?: string;
  review: "pass" | "revise" | "concern";
} {
  const exits =
    response &&
    parseVerificationStepVerdict(
      response,
      selection.steps.filter(({ status }) => status === "ran").length,
      hostTimedOut,
    );
  let index = 0;
  let failedStep: string | undefined;
  const steps = selection.steps.map((step): VerificationStepResult => {
    if (step.status === "skipped") return step;
    const exit = exits?.[index++];
    if (exit === undefined) {
      if (hostTimedOut && exits && !failedStep) {
        failedStep = step.name;
        return { ...step, status: "timed-out" };
      }
      return { ...step, status: "not-run" };
    }
    const { exitCode, durationMs, timedOut } = exit;
    if (exitCode !== 0) failedStep = step.name;
    return {
      ...step,
      status: timedOut ? "timed-out" : exitCode === 0 ? "passed" : "failed",
      exitCode,
      durationMs,
    };
  });
  return {
    steps,
    ...(failedStep && { failedStep }),
    // A step timeout is a concern, like the host deadline and a single command.
    review:
      !exits ||
      hostTimedOut ||
      steps.some(({ status }) => status === "timed-out")
        ? "concern"
        : failedStep
          ? "revise"
          : "pass",
  };
}
