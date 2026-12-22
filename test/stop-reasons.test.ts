import assert from "node:assert/strict";
import test from "node:test";
import {
  stopCodesByKind,
  stopKindOfCode,
  type StopCode,
} from "../src/generated/domain/stop-codes.ts";
import type { StopKind } from "../src/generated/domain/Workflow.ts";
import {
  accountRecoveryAttempt,
  assessRecoveryBudget,
  classifyStop,
  evaluateResume,
  isBoundaryStop,
  sameRecoveryCause,
  stopCodeToWire,
} from "../src/local-orchestrator/stop-reasons.ts";
import type {
  RecoveryAttemptKind,
  StopInput,
} from "../src/local-orchestrator/stop-reasons.ts";

// The expected D19 assignments are recorded independently of the domain model.
const expectedStops = {
  HumanOnly: [
    "approval-inputs-unavailable",
    "approval-stale",
    "merge-blocked",
    "merge-unconfirmed",
    "merge-rejected",
    "merge-method-not-allowed",
    "remote-checks-failed",
    "remote-merge-queue",
    "pr-retargeted",
    "auth-required",
    "authentication-failed",
    "auto-merge-enabled",
    "check-config-invalid",
    "codex-auth",
    "config-invalid",
    "credentials-detached",
    "env-unconfigured",
    "env-update-disabled",
    "environment-resolve-config-changed",
    "environment-resolve-interrupted",
    "foreign-head",
    "goal-dependency-invalid",
    "goal-text-too-large",
    "goal-waiting",
    "host-check-env-missing",
    "host-check-inputs-unavailable",
    "host-check-required",
    "host-check-fault",
    "host-check-interrupted",
    "executor-question",
    "question-session-unavailable",
    "human-review",
    "human-review-diff-unavailable",
    "human-review-required",
    "instruction-layer-invalid",
    "instruction-layer-too-large",
    "instruction-layer-unreadable",
    "merged-unbound",
    "missing-goal-note",
    "no-gates",
    "gates-skipped",
    "planner-input-too-large",
    "planner-overturn-pending",
    "pr-closed",
    "publish-close-unconfirmed",
    "publish-comment-unsupported",
    "publish-disabled",
    "publish-failed",
    "publish-invalid-title",
    "publish-not-ready",
    "publish-poll-failed",
    "publish-pr-failed",
    "publish-push-failed",
    "publish-remote-head-changed",
    "publish-unavailable",
    "recovery-deadline-passed",
    "remote-head-mismatch",
    "scope-change",
    "secret-test-required",
    "siwc-missing",
    "siwc-rejected",
    "siwc-unavailable",
    "specification",
    "toolchain-profile",
    "unexpected-pr-state",
    "usage-limit",
    "verification-config-changed",
    "verification-unconfigured",
    "withdraw-pending",
    "worker-path-rules-too-large",
    "workflow-v1-configured",
    "investigator-human",
    "investigator-replan",
    "repair-failed",
  ],
  Diagnosable: [
    "actor-failed",
    "actor-unavailable",
    "attempt-open-failed",
    "base-import-failed",
    "base-unavailable",
    "branch-collision",
    "candidate-failed",
    "check-command-not-found",
    "conductor-error",
    "context-mismatch",
    "contract-violation",
    "directory-path",
    "env-build-failed",
    "env-fetch-failed",
    "env-missing",
    "env-output-collision",
    "env-update-out-of-scope",
    "file-limits",
    "goal-base-mismatch",
    "host-check-verification-required",
    "host-error",
    "stalled",
    "environment",
    "infrastructure",
    "flaky",
    "integration-interrupted",
    "integration-rejected",
    "interrupted",
    "invalid-commit-subject",
    "invalid-transition",
    "mount-busy",
    "needs-scope",
    "no-changes",
    "prompt-too-large",
    "queue-full",
    "read-failed",
    "rebase-empty",
    "recycled",
    "review-concern",
    "scope-request-unrecorded",
    "session-busy",
    "session-ended",
    "session-state-invalid",
    "session-state-too-large",
    "shell-disabled",
    "stale-base",
    "task-constraints",
    "timed-out",
    "verification-diff-unavailable",
    "verification-failed",
    "verification-infrastructure",
    "verification-selection-changed",
    "volume-detached",
    "write-failed",
  ],
  ScopeRecovery: ["scope-replan"],
  BoundaryViolation: [
    "audit-write-failed",
    "authority-escalation",
    "candidate-mismatch",
    "check-approval-required",
    "config-tampered",
    "host-check-tampered",
    "credential-leak",
    "env-lock-mismatch",
    "host-audit-unavailable",
    "integration-evidence",
    "integration-uncertain",
    "path-violation",
    "publish-audit-failed",
    "publish-destination-changed",
    "publish-screen-blocked",
    "publish-stale-head",
    "scan-incomplete",
    "unauthorized-external-effect",
    "unauthorized-network",
    "unsafe-input-symlink",
    "vm-boundary",
    "volume-quarantined",
  ],
  BudgetExhausted: [
    "budget-exceeded",
    "checkpoint-limit",
    "clean-rebase-limit",
    "collision-limit",
    "interrupted-limit",
    "journal-attempt-limit",
    "replan-limit",
    "repeated-scope-request",
    "replan-retry-limit",
    "revision-limit",
    "round-trip-limit",
    "stage-retry-limit",
    "task-budget",
  ],
} as const satisfies Record<StopKind, readonly string[]>;

const expectedKinds = {
  HumanOnly: { kind: "human-only" },
  Diagnosable: { kind: "human-only", diagnosable: true },
  ScopeRecovery: { kind: "scope-recovery" },
  BoundaryViolation: { kind: "boundary-violation" },
  BudgetExhausted: { kind: "budget-exhausted" },
} as const satisfies Record<StopKind, object>;

const expectedCounts = {
  HumanOnly: 74,
  Diagnosable: 54,
  ScopeRecovery: 1,
  BoundaryViolation: 22,
  BudgetExhausted: 13,
} as const satisfies Record<StopKind, number>;

test("D19 fixes the full stop vocabulary and all five classifications", () => {
  const kinds = Object.keys(expectedStops) as StopKind[];
  const codes = Object.values(stopCodesByKind).flat();
  assert.equal(codes.length, 164);
  assert.equal(new Set(codes).size, 164);
  for (const kind of kinds) {
    const names = stopCodesByKind[kind];
    assert.equal(names.length, expectedCounts[kind], kind);
    assert.deepStrictEqual(
      names.map(stopCodeToWire).sort(),
      [...expectedStops[kind]].sort(),
      kind,
    );
    for (const code of expectedStops[kind]) {
      assert.deepStrictEqual(
        classifyStop({ code }, 100),
        { ...expectedKinds[kind], code },
        code,
      );
      assert.equal(isBoundaryStop(code), kind === "BoundaryViolation", code);
      const name = code.replace(
        /(^|-)([a-z])/g,
        (_, _separator, first: string) => first.toUpperCase(),
      ) as StopCode;
      assert.equal(stopCodeToWire(name), code);
      assert.equal(stopKindOfCode(name), kind, code);
    }
  }
});

test("isBoundaryStop rejects nonstring inputs without coercion", () => {
  for (const code of [
    undefined,
    null,
    0,
    false,
    Symbol("credential-leak"),
    ["credential-leak"],
    {
      [Symbol.toPrimitive]() {
        throw new Error("a nonstring code must not be coerced");
      },
    },
  ]) {
    assert.equal(Reflect.apply(isBoundaryStop, undefined, [code]), false);
  }
});

test("the generated classifier defaults to a boundary violation", () => {
  assert.equal(
    stopKindOfCode("UnregisteredStop" as StopCode),
    "BoundaryViolation",
  );
});

const cases: readonly [StopInput, string][] = [
  [{ code: "credential-leak" }, "boundary-violation"],
  [{ code: "path-violation" }, "boundary-violation"],
  [{ code: "unauthorized-network" }, "boundary-violation"],
  [{ code: "audit-write-failed" }, "boundary-violation"],
  [{ code: "check-approval-required" }, "boundary-violation"],
  [{ code: "authentication-failed" }, "human-only"],
  [{ code: "publish-disabled" }, "human-only"],
  [{ code: "scope-change" }, "human-only"],
  [{ code: "merge-blocked" }, "human-only"],
  [{ code: "merge-unconfirmed" }, "human-only"],
  [{ code: "merge-rejected" }, "human-only"],
  [{ code: "merge-method-not-allowed" }, "human-only"],
  [{ code: "remote-checks-failed" }, "human-only"],
  [{ code: "remote-merge-queue" }, "human-only"],
  [{ code: "rate-limited", deadlineMs: 200 }, "human-only"],
  [
    {
      code: "host-network-outage",
      deadlineMs: 100,
      networkEvent: { id: "outage-1" },
    },
    "human-only",
  ],
  [
    {
      code: "rate-limited",
      deadlineMs: 200,
      hostResponse: { id: "response-1", retryAtMs: 150 },
    },
    "recoverable",
  ],
  [
    {
      code: "host-network-outage",
      deadlineMs: 200,
      networkEvent: { id: "outage-1" },
    },
    "recoverable",
  ],
  [{ code: "task-budget" }, "budget-exhausted"],
  [{ code: "publish-comment-unsupported" }, "human-only"],
  [{ code: "replan-limit" }, "budget-exhausted"],
];

test("already-applied is a withdrawal reason outside the stop registry", () => {
  assert.deepEqual(classifyStop({ code: "already-applied" }, 100), {
    kind: "boundary-violation",
    code: "unknown-stop",
    originalCode: "already-applied",
  });
});

for (const [input, kind] of cases) {
  test(`D19 classifies ${input.code} as ${kind}`, () => {
    assert.partialDeepStrictEqual(classifyStop(input, 100), {
      code: input.code,
      kind,
    });
  });
}

for (const [input, nowMs, recovered, expected] of [
  [
    {
      code: "rate-limited",
      deadlineMs: 200,
      hostResponse: { id: "host-1", retryAtMs: 150 },
    },
    149,
    [],
    "wait",
  ],
  [
    {
      code: "rate-limited",
      deadlineMs: 200,
      hostResponse: { id: "host-1", retryAtMs: 150 },
    },
    150,
    [],
    "resume",
  ],
  [
    {
      code: "rate-limited",
      deadlineMs: 200,
      hostResponse: { id: "host-1", retryAtMs: 150 },
    },
    200,
    [],
    "human",
  ],
  [
    {
      code: "host-network-outage",
      deadlineMs: 200,
      networkEvent: { id: "net-1" },
    },
    150,
    ["other"],
    "wait",
  ],
  [
    {
      code: "host-network-outage",
      deadlineMs: 200,
      networkEvent: { id: "net-1" },
    },
    150,
    ["net-1"],
    "resume",
  ],
] as const satisfies readonly (readonly [
  StopInput,
  number,
  readonly string[],
  string,
])[]) {
  test(`D19 evaluates ${input.code} at ${nowMs} with ${recovered.join(",")} as ${expected}`, () => {
    const stop = classifyStop(input, 100);
    if (stop.kind !== "recoverable")
      throw new Error("Expected recoverable stop");
    assert.equal(evaluateResume(stop, nowMs, recovered), expected);
  });
}

const cause = { stage: "check", target: "test", evidence: "sha256:a" };
for (const [other, expected] of [
  [{ ...cause }, true],
  [{ ...cause, stage: "review" }, false],
  [{ ...cause, target: "lint" }, false],
  [{ ...cause, evidence: "sha256:b" }, false],
] as const) {
  test(`D19 compares the cause ${JSON.stringify(other)}`, () => {
    assert.equal(sameRecoveryCause(cause, other), expected);
  });
}

test("all automatic recovery actions consume the same Task budget", () => {
  const kinds: RecoveryAttemptKind[] = [
    "flaky-check-retry",
    "transient-stage-retry",
    "investigator-stage-retry",
    "infrastructure-retry",
    "investigator-call",
    "planner-question",
    "planner-reask",
    "clean-rebase-rerun",
  ];
  const budget = { maxAttempts: kinds.length, maxElapsedMs: 100 };
  const initial = { elapsedMs: 10, attempts: [] };
  let snapshot: Parameters<typeof accountRecoveryAttempt>[1] = initial;
  for (const kind of kinds) {
    const result = accountRecoveryAttempt(budget, snapshot, { kind, cause });
    if (!result.ok) throw new Error("Recovery attempt unexpectedly refused");
    snapshot = result.snapshot;
  }
  assert.deepEqual(assessRecoveryBudget(budget, snapshot), {
    attempts: kinds.length,
    elapsedMs: 10,
    exhaustion: "attempts",
  });
  assert.equal(
    accountRecoveryAttempt(budget, snapshot, {
      kind: "investigator-call",
      cause: { ...cause, evidence: "new" },
    }).ok,
    false,
  );
  assert.deepEqual(
    assessRecoveryBudget(budget, { ...initial, elapsedMs: 100 }),
    {
      attempts: 0,
      elapsedMs: 100,
      exhaustion: "elapsed-time",
    },
  );
  assert.equal(initial.attempts.length, 0);
});

const budget = { maxAttempts: 3, maxElapsedMs: 100 };
for (const [elapsedMs, exhaustion] of [
  [120, "elapsed-time"],
  [100, "elapsed-time"],
  [99, null],
  [0, null],
] as const) {
  test(`D19 applies the elapsed limit to ${elapsedMs} ms of recorded recovery work`, () => {
    const snapshot = { elapsedMs, attempts: [] };
    assert.deepEqual(assessRecoveryBudget(budget, snapshot), {
      attempts: 0,
      elapsedMs,
      exhaustion,
    });
    const result = accountRecoveryAttempt(budget, snapshot, {
      kind: "investigator-call",
      cause,
    });
    assert.equal(result.ok, exhaustion === null);
    if (result.ok) assert.equal(result.snapshot.elapsedMs, elapsedMs);
  });
}

for (const elapsedMs of [-1, 0.5, NaN]) {
  test(`D19 rejects invalid recovery duration ${elapsedMs}`, () => {
    assert.throws(
      () => assessRecoveryBudget(budget, { elapsedMs, attempts: [] }),
      RangeError,
    );
  });
}

for (const [label, input, originalCode] of [
  ["unrecognized string", { code: "unrecognized" }, "unrecognized"],
  ["prototype name", { code: "__proto__" }, "__proto__"],
  ["empty string", { code: "" }, ""],
  ["oversized code", { code: "x".repeat(257) }, "x".repeat(256)],
  ["nonstring code", { code: 10 }, undefined],
  ["missing record", null, undefined],
] as const) {
  test(`D19 fails closed for ${label}`, () => {
    assert.deepEqual(classifyStop(input, 100), {
      kind: "boundary-violation",
      code: "unknown-stop",
      ...(originalCode === undefined ? {} : { originalCode }),
    });
  });
}

const rateLimit = {
  code: "rate-limited",
  deadlineMs: 300,
  hostResponse: { id: "response-1", retryAtMs: 150 },
};

test("D19 normalizes the previous rate-limit code", () => {
  assert.deepEqual(
    classifyStop({ ...rateLimit, code: "rate-limit" }, 100),
    classifyStop(rateLimit, 100),
  );
  assert.deepEqual(classifyStop({ code: "rate-limited" }, 100), {
    kind: "human-only",
    code: "rate-limited",
    reason: "unverified-resume",
  });
});

test("D19 allows a transient stage wait to hit its configured deadline before retry", () => {
  const stop = classifyStop(
    {
      code: "transient-stage-retry",
      deadlineMs: 110,
      hostResponse: { id: "execution-1", retryAtMs: 200 },
    },
    100,
  );
  assert.ok(stop.kind === "recoverable");
  assert.equal(evaluateResume(stop, 109), "wait");
  assert.equal(evaluateResume(stop, 110), "human");
  assert.equal(evaluateResume(stop, 200), "human");
});

const outage = {
  code: "host-network-outage",
  deadlineMs: Number.MAX_SAFE_INTEGER,
  networkEvent: { id: "outage-1" },
};
for (const [label, input, maxDeadlineMs, expected] of [
  [
    "default 24-hour cap",
    outage,
    undefined,
    { kind: "recoverable", deadlineMs: 100 + 86_400_000 },
  ],
  [
    "configured outage cap",
    outage,
    70,
    { kind: "recoverable", deadlineMs: 170 },
  ],
  [
    "configured rate-limit cap",
    rateLimit,
    70,
    { kind: "recoverable", deadlineMs: 170 },
  ],
  [
    "earlier original deadline",
    rateLimit,
    201,
    { kind: "recoverable", deadlineMs: 300 },
  ],
  [
    "retry at the clamped deadline",
    rateLimit,
    50,
    { kind: "human-only", reason: "unverified-resume" },
  ],
  ["zero cap", outage, 0, { kind: "human-only", reason: "deadline-expired" }],
] as const) {
  test(`D19 caps recovery deadlines with ${label}`, () => {
    const stop = classifyStop(input, 100, maxDeadlineMs);
    assert.partialDeepStrictEqual(stop, { code: input.code, ...expected });
    if (stop.kind === "recoverable")
      assert.equal(
        evaluateResume(stop, stop.deadlineMs, ["outage-1"]),
        "human",
      );
  });
}

for (const maxDeadlineMs of [-1, 0.5, Infinity]) {
  test(`D19 rejects an invalid deadline cap of ${maxDeadlineMs}`, () => {
    assert.throws(() => classifyStop(outage, 100, maxDeadlineMs), RangeError);
  });
}
