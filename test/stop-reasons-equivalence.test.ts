import assert from "node:assert/strict";
import test from "node:test";
import * as fc from "fast-check";
import {
  classifyStop,
  isBoundaryStop,
} from "../src/local-orchestrator/stop-reasons.ts";

// D19 before the DomainTrail migration, including #402. Keep this oracle independent.
// A diagnosable hold has no verified resume condition. The Investigator
// may propose a recovery, subject to the same host checks and budgets.
const fixedStops = {
  "approval-inputs-unavailable": "human-only",
  "approval-stale": "human-only",
  "merge-blocked": "human-only",
  "merge-unconfirmed": "human-only",
  "merge-rejected": "human-only",
  "merge-method-not-allowed": "human-only",
  "remote-checks-failed": "human-only",
  "remote-merge-queue": "human-only",
  "pr-retargeted": "human-only",
  "auth-required": "human-only",
  "authentication-failed": "human-only",
  "auto-merge-enabled": "human-only",
  "check-config-invalid": "human-only",
  "codex-auth": "human-only",
  "config-invalid": "human-only",
  "credentials-detached": "human-only",
  "env-unconfigured": "human-only",
  "env-update-disabled": "human-only",
  "environment-resolve-config-changed": "human-only",
  "environment-resolve-interrupted": "human-only",
  "foreign-head": "human-only",
  "goal-dependency-invalid": "human-only",
  "goal-text-too-large": "human-only",
  "goal-waiting": "human-only",
  "host-check-env-missing": "human-only",
  "host-check-inputs-unavailable": "human-only",
  "host-check-required": "human-only",
  "host-check-fault": "human-only",
  "host-check-interrupted": "human-only",
  "executor-question": "human-only",
  "question-session-unavailable": "human-only",
  "human-review": "human-only",
  "human-review-diff-unavailable": "human-only",
  "human-review-required": "human-only",
  "instruction-layer-invalid": "human-only",
  "instruction-layer-too-large": "human-only",
  "instruction-layer-unreadable": "human-only",
  "merged-unbound": "human-only",
  "missing-goal-note": "human-only",
  "no-gates": "human-only",
  "gates-skipped": "human-only",
  "planner-input-too-large": "human-only",
  "planner-overturn-pending": "human-only",
  "pr-closed": "human-only",
  "publish-close-unconfirmed": "human-only",
  "publish-comment-unsupported": "human-only",
  "publish-disabled": "human-only",
  "publish-failed": "human-only",
  "publish-invalid-title": "human-only",
  "publish-not-ready": "human-only",
  "publish-poll-failed": "human-only",
  "publish-pr-failed": "human-only",
  "publish-push-failed": "human-only",
  "publish-remote-head-changed": "human-only",
  "publish-unavailable": "human-only",
  "recovery-deadline-passed": "human-only",
  "remote-head-mismatch": "human-only",
  "scope-change": "human-only",
  "secret-test-required": "human-only",
  "siwc-missing": "human-only",
  "siwc-rejected": "human-only",
  "siwc-unavailable": "human-only",
  specification: "human-only",
  "toolchain-profile": "human-only",
  "unexpected-pr-state": "human-only",
  "usage-limit": "human-only",
  "verification-config-changed": "human-only",
  "verification-unconfigured": "human-only",
  "withdraw-pending": "human-only",
  "worker-path-rules-too-large": "human-only",
  "workflow-v1-configured": "human-only",

  "actor-failed": "diagnosable",
  "actor-unavailable": "diagnosable",
  "attempt-open-failed": "diagnosable",
  "base-import-failed": "diagnosable",
  "base-unavailable": "diagnosable",
  "branch-collision": "diagnosable",
  "candidate-failed": "diagnosable",
  "check-command-not-found": "diagnosable",
  "conductor-error": "diagnosable",
  "context-mismatch": "diagnosable",
  "contract-violation": "diagnosable",
  "directory-path": "diagnosable",
  "env-build-failed": "diagnosable",
  "env-fetch-failed": "diagnosable",
  "env-missing": "diagnosable",
  "env-output-collision": "diagnosable",
  "env-update-out-of-scope": "diagnosable",
  "file-limits": "diagnosable",
  "goal-base-mismatch": "diagnosable",
  "host-check-verification-required": "diagnosable",
  "host-error": "diagnosable",
  "investigator-human": "human-only",
  "investigator-replan": "human-only",
  "scope-replan": "scope-recovery",
  "repair-failed": "human-only",
  stalled: "diagnosable",
  environment: "diagnosable",
  infrastructure: "diagnosable",
  flaky: "diagnosable",
  "integration-interrupted": "diagnosable",
  "integration-rejected": "diagnosable",
  interrupted: "diagnosable",
  "invalid-commit-subject": "diagnosable",
  "invalid-transition": "diagnosable",
  "mount-busy": "diagnosable",
  "needs-scope": "diagnosable",
  "no-changes": "diagnosable",
  "prompt-too-large": "diagnosable",
  "queue-full": "diagnosable",
  "read-failed": "diagnosable",
  "rebase-empty": "diagnosable",
  recycled: "diagnosable",
  "review-concern": "diagnosable",
  "scope-request-unrecorded": "diagnosable",
  "session-busy": "diagnosable",
  "session-ended": "diagnosable",
  "session-state-invalid": "diagnosable",
  "session-state-too-large": "diagnosable",
  "shell-disabled": "diagnosable",
  "stale-base": "diagnosable",
  "task-constraints": "diagnosable",
  "timed-out": "diagnosable",
  "verification-diff-unavailable": "diagnosable",
  "verification-failed": "diagnosable",
  "verification-infrastructure": "diagnosable",
  "verification-selection-changed": "diagnosable",
  "volume-detached": "diagnosable",
  "write-failed": "diagnosable",

  "audit-write-failed": "boundary-violation",
  "authority-escalation": "boundary-violation",
  "candidate-mismatch": "boundary-violation",
  "check-approval-required": "boundary-violation",
  "config-tampered": "boundary-violation",
  "host-check-tampered": "boundary-violation",
  "credential-leak": "boundary-violation",
  "env-lock-mismatch": "boundary-violation",
  "host-audit-unavailable": "boundary-violation",
  "integration-evidence": "boundary-violation",
  "integration-uncertain": "boundary-violation",
  "path-violation": "boundary-violation",
  "publish-audit-failed": "boundary-violation",
  "publish-destination-changed": "boundary-violation",
  "publish-screen-blocked": "boundary-violation",
  "publish-stale-head": "boundary-violation",
  "scan-incomplete": "boundary-violation",
  "unauthorized-external-effect": "boundary-violation",
  "unauthorized-network": "boundary-violation",
  "unsafe-input-symlink": "boundary-violation",
  "vm-boundary": "boundary-violation",
  "volume-quarantined": "boundary-violation",

  "budget-exceeded": "budget-exhausted",
  "checkpoint-limit": "budget-exhausted",
  "clean-rebase-limit": "budget-exhausted",
  "collision-limit": "budget-exhausted",
  "interrupted-limit": "budget-exhausted",
  "journal-attempt-limit": "budget-exhausted",
  "replan-limit": "budget-exhausted",
  "repeated-scope-request": "budget-exhausted",
  "replan-retry-limit": "budget-exhausted",
  "revision-limit": "budget-exhausted",
  "round-trip-limit": "budget-exhausted",
  "stage-retry-limit": "budget-exhausted",
  "task-budget": "budget-exhausted",
} as const;

type FixedStop = keyof typeof fixedStops;
type FixedStopOf<Kind extends (typeof fixedStops)[FixedStop]> = {
  [Code in FixedStop]: (typeof fixedStops)[Code] extends Kind ? Code : never;
}[FixedStop];

type BoundaryStop = FixedStopOf<"boundary-violation">;

function legacyIsBoundaryStop(code: string): code is BoundaryStop {
  return (
    Object.hasOwn(fixedStops, code) &&
    fixedStops[code as FixedStop] === "boundary-violation"
  );
}

type TimedRecoveryCode =
  // "rate-limit" remains readable in audit records written before the rename.
  "rate-limited" | "rate-limit" | "transient-stage-retry";

type RecoverableCode = TimedRecoveryCode | "host-network-outage";

type ResumeCondition =
  | {
      readonly kind: "time";
      readonly retryAtMs: number;
      readonly hostResponseId: string;
    }
  | { readonly kind: "condition"; readonly outageEventId: string };

type StopReason =
  | { readonly kind: "boundary-violation"; readonly code: BoundaryStop }
  | {
      readonly kind: "boundary-violation";
      readonly code: "unknown-stop";
      readonly originalCode?: string;
    }
  | {
      readonly kind: "human-only";
      readonly code: FixedStopOf<"human-only">;
      readonly diagnosable?: never;
    }
  | {
      readonly kind: "human-only";
      readonly code: FixedStopOf<"diagnosable">;
      readonly diagnosable: true;
    }
  | {
      readonly kind: "scope-recovery";
      readonly code: "needs-scope" | FixedStopOf<"scope-recovery">;
    }
  | {
      readonly kind: "budget-exhausted";
      readonly code: FixedStopOf<"budget-exhausted">;
    }
  | {
      readonly kind: "human-only";
      readonly code: RecoverableCode;
      readonly diagnosable?: never;
      readonly reason: "deadline-expired" | "unverified-resume";
    }
  | {
      readonly kind: "recoverable";
      readonly code: RecoverableCode;
      readonly condition: ResumeCondition;
      readonly deadlineMs: number;
    };

const DEFAULT_MAX_STOP_DEADLINE_MS = 24 * 60 * 60 * 1000;

function stopField(input: unknown, key: string): unknown {
  if (input === null || typeof input !== "object") return undefined;
  return Object.getOwnPropertyDescriptor(input, key)?.value;
}

function legacyClassifyStop(
  input: unknown,
  nowMs: number,
  maxDeadlineMs = DEFAULT_MAX_STOP_DEADLINE_MS,
): StopReason {
  const observedCode = stopField(input, "code");
  const code = observedCode === "rate-limit" ? "rate-limited" : observedCode;
  if (
    code !== "rate-limited" &&
    code !== "transient-stage-retry" &&
    code !== "host-network-outage"
  ) {
    if (typeof code === "string" && Object.hasOwn(fixedStops, code)) {
      const knownCode = code as FixedStop;
      const kind = fixedStops[knownCode];
      return (
        kind === "diagnosable"
          ? { kind: "human-only", code: knownCode, diagnosable: true }
          : { kind, code: knownCode }
      ) as StopReason;
    }
    return {
      kind: "boundary-violation",
      code: "unknown-stop",
      ...(typeof code === "string" ? { originalCode: code.slice(0, 256) } : {}),
    };
  }

  if (!Number.isSafeInteger(maxDeadlineMs) || maxDeadlineMs < 0)
    throw new RangeError("Invalid maximum stop deadline");
  const requestedDeadline = stopField(input, "deadlineMs");
  if (requestedDeadline === undefined)
    return { kind: "human-only", code, reason: "unverified-resume" };
  if (
    !Number.isSafeInteger(nowMs) ||
    typeof requestedDeadline !== "number" ||
    !Number.isSafeInteger(requestedDeadline)
  ) {
    return { kind: "human-only", code, reason: "deadline-expired" };
  }
  const deadlineMs = Math.min(
    requestedDeadline,
    nowMs + Math.min(maxDeadlineMs, DEFAULT_MAX_STOP_DEADLINE_MS),
  );
  if (nowMs >= deadlineMs)
    return { kind: "human-only", code, reason: "deadline-expired" };

  if (code !== "host-network-outage") {
    const response = stopField(input, "hostResponse");
    const hostResponseId = stopField(response, "id");
    const retryAtMs = stopField(response, "retryAtMs");
    if (
      typeof hostResponseId === "string" &&
      hostResponseId.trim() &&
      typeof retryAtMs === "number" &&
      Number.isSafeInteger(retryAtMs) &&
      (code === "transient-stage-retry" || retryAtMs < deadlineMs)
    ) {
      return {
        kind: "recoverable",
        code,
        deadlineMs,
        condition: {
          kind: "time",
          retryAtMs,
          hostResponseId,
        },
      };
    }
  } else {
    const outageEventId = stopField(stopField(input, "networkEvent"), "id");
    if (typeof outageEventId === "string" && outageEventId.trim()) {
      return {
        kind: "recoverable",
        code,
        deadlineMs,
        condition: { kind: "condition", outageEventId },
      };
    }
  }
  return { kind: "human-only", code, reason: "unverified-resume" };
}

const fixedCodes = Object.keys(fixedStops);
const stringInputs = [
  ...fixedCodes,
  "rate-limited",
  "rate-limit",
  "transient-stage-retry",
  "host-network-outage",
  ...fixedCodes.flatMap((code) => [
    `${code}x`,
    code.slice(0, -1),
    ` ${code}`,
    `${code} `,
    code.toUpperCase(),
    code.replace(/(^|-)([a-z])/g, (_, _separator, first: string) =>
      first.toUpperCase(),
    ),
  ]),
  "",
  "unknown-stop",
  "undefined",
  "constructor",
  "toString",
  "__proto__",
  "hasOwnProperty",
  "valueOf",
  "credential--leak",
  "-credential-leak",
  "future-actor-error",
  "x".repeat(257),
];

function assertSameInput(input: unknown) {
  assert.deepStrictEqual(
    classifyStop(input, 100),
    legacyClassifyStop(input, 100),
  );
}

function assertSameCode(code: string) {
  assert.deepStrictEqual(
    classifyStop({ code }, 100),
    legacyClassifyStop({ code }, 100),
    `classifyStop ${JSON.stringify(code)}`,
  );
  assert.deepStrictEqual(
    isBoundaryStop(code),
    legacyIsBoundaryStop(code),
    `isBoundaryStop ${JSON.stringify(code)}`,
  );
}

test("the DomainTrail stop classifier agrees with the legacy string vocabulary", () => {
  assert.equal(fixedCodes.length, 164);
  for (const code of stringInputs) assertSameCode(code);
});

test("the DomainTrail stop classifier agrees for nonstring codes and inputs", () => {
  for (const code of [undefined, null, 0, {}, ["credential-leak"]]) {
    assertSameInput({ code });
  }

  for (const input of [
    undefined,
    null,
    0,
    false,
    Symbol("credential-leak"),
    "credential-leak",
    [],
    {},
    Object.create({ code: "credential-leak" }),
    {
      get code() {
        throw new Error("the code getter must never run");
      },
    },
  ]) {
    assertSameInput(input);
  }
});

test("the DomainTrail stop classifier agrees for arbitrary strings", () => {
  const codeUnit = fc
    .integer({ min: 0, max: 0xffff })
    .map((unit) => String.fromCharCode(unit));
  fc.assert(fc.property(fc.string({ unit: codeUnit }), assertSameCode), {
    numRuns: 10_000,
    seed: 20261222,
  });
});
