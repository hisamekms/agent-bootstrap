import assert from "node:assert/strict";
import test from "node:test";
import * as fc from "fast-check";
import {
  accountRecoveryAttempt,
  assessRecoveryBudget,
  classifyStop,
  evaluateResume,
  isBoundaryStop,
  type RecoveryAttempt,
  type TaskRecoveryBudget,
  type TaskRecoverySnapshot,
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

function legacyEvaluateResume(
  stop: Extract<StopReason, { kind: "recoverable" }>,
  nowMs: number,
  recoveredOutageEventIds: readonly string[] = [],
): "wait" | "resume" | "human" {
  if (!Number.isSafeInteger(nowMs) || nowMs >= stop.deadlineMs) return "human";
  const { condition } = stop;
  const ready =
    condition.kind === "time"
      ? nowMs >= condition.retryAtMs
      : recoveredOutageEventIds.includes(condition.outageEventId);
  return ready ? "resume" : "wait";
}

function legacyAssessRecoveryBudget(
  budget: TaskRecoveryBudget,
  snapshot: TaskRecoverySnapshot,
) {
  const attempts = snapshot.attempts.length;
  const { elapsedMs } = snapshot;
  if (
    !Number.isSafeInteger(elapsedMs) ||
    elapsedMs < 0 ||
    !Number.isSafeInteger(budget.maxAttempts) ||
    budget.maxAttempts < 0 ||
    !Number.isSafeInteger(budget.maxElapsedMs) ||
    budget.maxElapsedMs < 0
  ) {
    throw new RangeError("Invalid Task recovery budget or elapsed time");
  }
  return {
    attempts,
    elapsedMs,
    exhaustion:
      attempts >= budget.maxAttempts
        ? "attempts"
        : elapsedMs >= budget.maxElapsedMs
          ? "elapsed-time"
          : null,
  } as const;
}

function legacyAccountRecoveryAttempt(
  budget: TaskRecoveryBudget,
  snapshot: TaskRecoverySnapshot,
  attempt: RecoveryAttempt,
) {
  const usage = legacyAssessRecoveryBudget(budget, snapshot);
  if (usage.exhaustion !== null) return { ok: false, usage } as const;
  const next = { ...snapshot, attempts: [...snapshot.attempts, attempt] };
  return {
    ok: true,
    snapshot: next,
    usage: legacyAssessRecoveryBudget(budget, next),
  } as const;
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

function outcome<T>(run: () => T) {
  try {
    return { value: run() };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { error: error.constructor, message: error.message };
  }
}

const dayMs = 86_400_000;
const sixHoursMs = 21_600_000;
const maxSafe = Number.MAX_SAFE_INTEGER;
const invalidNumbers = [-1, 1.5, NaN, maxSafe + 1];
const recoveryCodes = [
  "rate-limited",
  "rate-limit",
  "transient-stage-retry",
  "host-network-outage",
] as const;
const caps = [
  undefined,
  0,
  1,
  dayMs - 1,
  dayMs,
  dayMs + 1,
  maxSafe,
  -1,
  1.5,
  NaN,
];

const unverifiedRateLimit = {
  kind: "human-only",
  code: "rate-limited",
  reason: "unverified-resume",
} as const;

function assertSameRecoveryStop(input: unknown, nowMs: number, cap?: number) {
  const before = outcome(() => legacyClassifyStop(input, nowMs, cap));
  const after = outcome(() => classifyStop(input, nowMs, cap));
  const stop = before.value;
  // This PR adds the verified reset window rule that was absent from main.
  if (
    stop?.kind === "recoverable" &&
    stop.code === "rate-limited" &&
    stop.condition.kind === "time" &&
    stop.condition.retryAtMs <= nowMs
  ) {
    assert.deepStrictEqual(after, { value: unverifiedRateLimit });
    return;
  }
  assert.deepStrictEqual(after, before);
}

for (const [label, retryAtMs] of [
  ["before now", 99],
  ["at now", 100],
] as const) {
  test(`intentional difference: a rate-limit reset ${label} is unverified`, () => {
    const hostResponseId = "host-1";
    const input = {
      code: "rate-limited",
      deadlineMs: 300,
      hostResponse: { id: hostResponseId, retryAtMs },
    };
    assert.deepStrictEqual(legacyClassifyStop(input, 100), {
      kind: "recoverable",
      code: "rate-limited",
      deadlineMs: 300,
      condition: { kind: "time", hostResponseId, retryAtMs },
    });
    assert.deepStrictEqual(classifyStop(input, 100), unverifiedRateLimit);
  });
}

test("recoverable stop classification matches main and the reset window rule across deadline and evidence boundaries", () => {
  for (const code of recoveryCodes) {
    for (const nowMs of [0, 1000, maxSafe - 1, NaN, 1.5]) {
      const deadlines = [
        undefined,
        "1",
        NaN,
        1.5,
        Infinity,
        nowMs - 1,
        nowMs,
        nowMs + 1,
        nowMs + dayMs - 1,
        nowMs + dayMs,
        nowMs + dayMs + 1,
        maxSafe,
      ];
      for (const deadlineMs of deadlines) {
        const deadline = Number(deadlineMs);
        const hostResponses = [
          undefined,
          ...["", "  ", 1, "execution-1"].flatMap((id) =>
            ["1", 1.5, deadline - 1, deadline, deadline + 1, nowMs - 1].map(
              (retryAtMs) => ({ id, retryAtMs }),
            ),
          ),
        ];
        for (const cap of caps) {
          for (const hostResponse of hostResponses) {
            for (const networkEvent of [
              undefined,
              { id: "" },
              { id: "  " },
              { id: "outage-1" },
            ]) {
              assertSameRecoveryStop(
                { code, deadlineMs, hostResponse, networkEvent },
                nowMs,
                cap,
              );
            }
          }
        }
      }
    }
  }
});

test("fixed codes take precedence over an invalid maximum deadline", () => {
  for (const code of [
    "credential-leak",
    "authentication-failed",
    "task-budget",
  ]) {
    for (const cap of invalidNumbers) {
      assert.deepStrictEqual(
        classifyStop({ code }, 100, cap),
        legacyClassifyStop({ code }, 100, cap),
      );
    }
  }
});

const boundaryTime = fc.oneof(
  fc.constantFrom(
    -maxSafe,
    -maxSafe + 1,
    -1,
    -0,
    0,
    1,
    dayMs - 1,
    dayMs,
    dayMs + 1,
    maxSafe - 1,
    maxSafe,
  ),
  fc.integer({ min: -10, max: 10 }),
  fc.integer({ min: -maxSafe, max: maxSafe }),
);
const malformedTime = fc.constantFrom(
  undefined,
  "1",
  NaN,
  1.5,
  Infinity,
  maxSafe + 1,
);
const possiblyInvalidNow = fc.oneof(
  boundaryTime,
  fc.constantFrom(NaN, 1.5, Infinity, maxSafe + 1),
);
const offset = fc.constantFrom(-1, 0, 1, dayMs - 1, dayMs, dayMs + 1);
const observedId = fc.constantFrom("", "  ", 1, "host-1", " host-1 ");

test("recoverable stop classification matches main and the reset window rule for generated inputs", () => {
  const observation = possiblyInvalidNow.chain((nowMs) =>
    fc
      .oneof(
        boundaryTime,
        malformedTime,
        offset.map((delta) => nowMs + delta),
      )
      .chain((deadlineMs) =>
        fc.record({
          code: fc.constantFrom(...recoveryCodes),
          cap: fc.oneof(fc.constantFrom(...caps), boundaryTime),
          nowMs: fc.constant(nowMs),
          deadlineMs: fc.constant(deadlineMs),
          hostResponse: fc.option(
            fc.record({
              id: observedId,
              retryAtMs: fc.oneof(
                boundaryTime,
                malformedTime,
                offset.map((delta) => nowMs + delta),
                offset.map((delta) => Number(deadlineMs) + delta),
              ),
            }),
            { nil: undefined },
          ),
          networkEvent: fc.option(fc.record({ id: observedId }), {
            nil: undefined,
          }),
        }),
      ),
  );
  fc.assert(
    fc.property(observation, ({ nowMs, cap, ...input }) => {
      assertSameRecoveryStop(input, nowMs, cap);
    }),
    { numRuns: 10_000, seed: 20261223 },
  );
});

function assertSameResume(
  deadlineMs: number,
  condition: ResumeCondition,
  nowMs: number,
  recovered?: readonly string[],
) {
  const stop = {
    kind: "recoverable",
    code: condition.kind === "time" ? "rate-limited" : "host-network-outage",
    deadlineMs,
    condition,
  } as const;
  assert.deepStrictEqual(
    evaluateResume(stop, nowMs, recovered),
    legacyEvaluateResume(stop, nowMs, recovered),
  );
}

const outageId = "outage-1";
const outageLists = [undefined, [], [outageId], ["other"], ["other", outageId]];

test("resume decisions agree at the deadline, retry time and recovered outage boundaries", () => {
  const deadlineMs = 1000;
  for (const nowMs of [
    deadlineMs - 1,
    deadlineMs,
    deadlineMs + 1,
    NaN,
    1.5,
    Infinity,
    maxSafe + 1,
  ]) {
    for (const recovered of outageLists) {
      for (const retryAtMs of [nowMs - 1, nowMs, nowMs + 1]) {
        assertSameResume(
          deadlineMs,
          { kind: "time", retryAtMs, hostResponseId: "host-1" },
          nowMs,
          recovered,
        );
      }
      assertSameResume(
        deadlineMs,
        { kind: "condition", outageEventId: outageId },
        nowMs,
        recovered,
      );
    }
  }
});

test("resume decisions agree for generated times and outage lists", () => {
  const near = (time: number) =>
    fc.constantFrom(time - 1, time, time + 1).filter(Number.isSafeInteger);
  const times = boundaryTime.chain((deadlineMs) =>
    fc
      .oneof(possiblyInvalidNow, near(deadlineMs))
      .chain((nowMs) =>
        fc.tuple(
          fc.constant(deadlineMs),
          fc.constant(nowMs),
          fc.oneof(
            boundaryTime,
            near(Number.isSafeInteger(nowMs) ? nowMs : deadlineMs),
          ),
        ),
      ),
  );
  fc.assert(
    fc.property(
      times,
      fc.constantFrom(...outageLists),
      ([deadlineMs, nowMs, retryAtMs], recovered) => {
        assertSameResume(
          deadlineMs,
          { kind: "time", retryAtMs, hostResponseId: "host-1" },
          nowMs,
          recovered,
        );
        assertSameResume(
          deadlineMs,
          { kind: "condition", outageEventId: outageId },
          nowMs,
          recovered,
        );
      },
    ),
    { numRuns: 10_000, seed: 20261224 },
  );
});

// The 2026-12-22 decision changes how corrupt persisted waits are handled.
// Compare both implementations here, including cases where they still agree.
for (const [label, deadline, retry, nowMs, before, after] of [
  [
    "fractional deadline",
    { deadlineMs: 1.5 },
    { retryAtMs: 0 },
    1,
    "resume",
    "human",
  ],
  ["NaN deadline", { deadlineMs: NaN }, { retryAtMs: 0 }, 1, "resume", "human"],
  ["missing deadline", {}, { retryAtMs: 0 }, 1, "resume", "human"],
  [
    "null deadline",
    { deadlineMs: null },
    { retryAtMs: -2 },
    -1,
    "resume",
    "human",
  ],
  [
    "fractional retry",
    { deadlineMs: 100 },
    { retryAtMs: 1.5 },
    2,
    "resume",
    "wait",
  ],
  ["null retry", { deadlineMs: 100 }, { retryAtMs: null }, 2, "resume", "wait"],
  ["missing retry", { deadlineMs: 100 }, {}, 2, "wait", "wait"],
  [
    "invalid retry at deadline",
    { deadlineMs: 100 },
    { retryAtMs: null },
    100,
    "human",
    "human",
  ],
] as const) {
  test(`stored wait compatibility records the result for ${label}`, () => {
    const stop = {
      kind: "recoverable",
      code: "rate-limited",
      ...deadline,
      condition: { kind: "time", hostResponseId: "host-1", ...retry },
    } as unknown as Extract<StopReason, { kind: "recoverable" }>;
    assert.deepStrictEqual(
      [legacyEvaluateResume(stop, nowMs), evaluateResume(stop, nowMs)],
      [before, after],
    );
  });
}

for (const [label, fields, beforeDeadline] of [
  ["missing", {}, TypeError],
  ["null", { condition: null }, TypeError],
  ["numeric", { condition: 1 }, "wait"],
] as const) {
  test(`intentional difference: a stored wait with a ${label} condition goes to a human`, () => {
    const stop = {
      kind: "recoverable",
      code: "rate-limited",
      deadlineMs: 300,
      ...fields,
    } as unknown as Extract<StopReason, { kind: "recoverable" }>;
    for (const [nowMs, expected] of [
      [299, beforeDeadline],
      [300, "human"],
      [301, "human"],
    ] as const) {
      const before = outcome(() => legacyEvaluateResume(stop, nowMs));
      assert.equal(before.error ?? before.value, expected);
      assert.equal(evaluateResume(stop, nowMs), "human");
    }
  });
}

const attempt: RecoveryAttempt = {
  kind: "investigator-call",
  cause: { stage: "check", target: "test", evidence: "fixture" },
};

for (const [label, attempts, expected] of [
  [
    "object",
    {},
    { value: { attempts: undefined, elapsedMs: 0, exhaustion: null } },
  ],
  [
    "array-like object",
    { length: 1 },
    { value: { attempts: 1, elapsedMs: 0, exhaustion: "attempts" } },
  ],
  ["null", null, { error: TypeError }],
] as const) {
  test(`intentional difference: recovery budget assessment rejects ${label} attempts`, () => {
    const budget = { maxAttempts: 1, maxElapsedMs: 100 };
    const snapshot = {
      attempts,
      elapsedMs: 0,
    } as unknown as TaskRecoverySnapshot;
    const { error, value } = outcome(() =>
      legacyAssessRecoveryBudget(budget, snapshot),
    );
    assert.deepStrictEqual(error ? { error } : { value }, expected);
    assert.throws(() => assessRecoveryBudget(budget, snapshot), {
      name: "RangeError",
      message: "Invalid Task recovery budget or elapsed time",
    });
  });
}

function assertSameBudget(
  maxAttempts: number,
  count: number,
  maxElapsedMs: number,
  elapsedMs: number,
  invalid = false,
) {
  const budget = { maxAttempts, maxElapsedMs };
  const snapshot = {
    elapsedMs,
    attempts: Array<RecoveryAttempt>(count).fill(attempt),
  };
  for (const [current, legacy] of [
    [assessRecoveryBudget, legacyAssessRecoveryBudget],
    [accountRecoveryAttempt, legacyAccountRecoveryAttempt],
  ] as const) {
    const expected = outcome(() => legacy(budget, snapshot, attempt));
    assert.deepStrictEqual(
      outcome(() => current(budget, snapshot, attempt)),
      expected,
    );
    if (invalid) assert.equal(expected.error, RangeError);
  }
}

test("budget assessment and attempt accounting agree at every limit and for invalid inputs", () => {
  for (const maxAttempts of [0, 1, 24]) {
    for (let count = 0; count <= maxAttempts + 1; count++) {
      for (const maxElapsedMs of [0, 1, sixHoursMs]) {
        for (const elapsedMs of [
          0,
          maxElapsedMs - 1,
          maxElapsedMs,
          maxElapsedMs + 1,
        ]) {
          assertSameBudget(
            maxAttempts,
            count,
            maxElapsedMs,
            elapsedMs,
            elapsedMs < 0,
          );
        }
      }
    }
  }
  for (const invalid of invalidNumbers) {
    assertSameBudget(invalid, 0, sixHoursMs, 0, true);
    assertSameBudget(24, 0, invalid, 0, true);
    assertSameBudget(24, 0, sixHoursMs, invalid, true);
  }
});

test("budget assessment and attempt accounting agree for generated usage", () => {
  const attempts = fc
    .oneof(
      fc.constantFrom(...invalidNumbers, 0, 1, 24, maxSafe),
      fc.integer({ max: 30, min: 0 }),
    )
    .chain((limit) =>
      fc.tuple(
        fc.constant(limit),
        fc.oneof(
          fc.integer({ min: 0, max: 30 }),
          fc.constantFrom(
            0,
            ...[limit - 1, limit, limit + 1].filter(
              (count) =>
                Number.isSafeInteger(count) && count >= 0 && count <= 31,
            ),
          ),
        ),
      ),
    );
  const elapsed = fc
    .oneof(boundaryTime, fc.constantFrom(...invalidNumbers, sixHoursMs))
    .chain((limit) =>
      fc.tuple(
        fc.constant(limit),
        fc.oneof(
          boundaryTime,
          fc.constantFrom(...invalidNumbers, limit - 1, limit, limit + 1),
        ),
      ),
    );
  fc.assert(
    fc.property(attempts, elapsed, ([limit, count], [maxMs, ms]) => {
      assertSameBudget(limit, count, maxMs, ms);
    }),
    { numRuns: 10_000, seed: 20261225 },
  );
});
