import assert from "node:assert/strict";
import test from "node:test";
import {
  accountRecoveryAttempt,
  assessRecoveryBudget,
  classifyStop,
  evaluateResume,
  sameRecoveryCause,
} from "../src/local-orchestrator/stop-reasons.ts";
import type {
  RecoveryAttemptKind,
  StopInput,
} from "../src/local-orchestrator/stop-reasons.ts";

const cases: readonly [StopInput, string][] = [
  [{ code: "credential-leak" }, "boundary-violation"],
  [{ code: "path-violation" }, "boundary-violation"],
  [{ code: "unauthorized-network" }, "boundary-violation"],
  [{ code: "audit-write-failed" }, "boundary-violation"],
  [{ code: "check-approval-required" }, "boundary-violation"],
  [{ code: "authentication-failed" }, "human-only"],
  [{ code: "publish-disabled" }, "human-only"],
  [{ code: "scope-change" }, "human-only"],
  [{ code: "rate-limit", deadlineMs: 200 }, "human-only"],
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
      code: "rate-limit",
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
  [{ code: "replan-limit" }, "budget-exhausted"],
];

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
      code: "rate-limit",
      deadlineMs: 200,
      hostResponse: { id: "host-1", retryAtMs: 150 },
    },
    149,
    [],
    "wait",
  ],
  [
    {
      code: "rate-limit",
      deadlineMs: 200,
      hostResponse: { id: "host-1", retryAtMs: 150 },
    },
    150,
    [],
    "resume",
  ],
  [
    {
      code: "rate-limit",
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
  const initial = { startedAtMs: 100, pausedMs: 0, attempts: [] };
  let snapshot: Parameters<typeof accountRecoveryAttempt>[1] = initial;
  for (const kind of kinds) {
    const result = accountRecoveryAttempt(
      budget,
      snapshot,
      { kind, cause },
      110,
    );
    if (!result.ok) throw new Error("Recovery attempt unexpectedly refused");
    snapshot = result.snapshot;
  }
  assert.deepEqual(assessRecoveryBudget(budget, snapshot, 110), {
    attempts: kinds.length,
    elapsedMs: 10,
    exhaustion: "attempts",
  });
  assert.equal(
    accountRecoveryAttempt(
      budget,
      snapshot,
      { kind: "investigator-call", cause: { ...cause, evidence: "new" } },
      110,
    ).ok,
    false,
  );
  assert.deepEqual(assessRecoveryBudget(budget, initial, 200), {
    attempts: 0,
    elapsedMs: 100,
    exhaustion: "elapsed-time",
  });
  assert.equal(initial.attempts.length, 0);
});

const budget = { maxAttempts: 3, maxElapsedMs: 100 };
for (const [pausedMs, elapsedMs, exhaustion] of [
  [0, 120, "elapsed-time"],
  [20, 100, "elapsed-time"],
  [21, 99, null],
  [120, 0, null],
] as const) {
  test(`D19 excludes ${pausedMs} ms of paused time from the elapsed budget`, () => {
    const snapshot = { startedAtMs: 100, pausedMs, attempts: [] };
    assert.deepEqual(assessRecoveryBudget(budget, snapshot, 220), {
      attempts: 0,
      elapsedMs,
      exhaustion,
    });
    const result = accountRecoveryAttempt(
      budget,
      snapshot,
      { kind: "investigator-call", cause },
      220,
    );
    assert.equal(result.ok, exhaustion === null);
    if (result.ok) assert.equal(result.snapshot.pausedMs, pausedMs);
  });
}

for (const pausedMs of [-1, 121, 0.5, NaN]) {
  test(`D19 rejects invalid paused time ${pausedMs}`, () => {
    assert.throws(
      () =>
        assessRecoveryBudget(
          budget,
          {
            startedAtMs: 100,
            pausedMs,
            attempts: [],
          },
          220,
        ),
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
  code: "rate-limit",
  deadlineMs: 300,
  hostResponse: { id: "response-1", retryAtMs: 150 },
};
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
