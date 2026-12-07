import assert from "node:assert/strict";
import test from "node:test";
import {
  nextConsecutiveReplans,
  parseDiagnosis,
  routeDiagnosis,
} from "../src/local-orchestrator/investigator.ts";
import type {
  DiagnosisDecision,
  DiagnosisResult,
  DiagnosisState,
} from "../src/local-orchestrator/investigator.ts";
import { classifyStop } from "../src/local-orchestrator/stop-reasons.ts";

const noHit = () => false;
const evidence = [{ kind: "check-run", ref: "check-1" }];
const valid = { class: "task-content", evidence, recommended: "executor-fix" };

for (const [name, input, expected] of [
  [
    "serialized diagnosis",
    JSON.stringify(valid),
    { ok: true, diagnosis: valid },
  ],
  ["decoded diagnosis", valid, { ok: true, diagnosis: valid }],
  ["bad JSON", "[", { ok: false, error: "invalid-json" }],
  [
    "unknown classification",
    { ...valid, class: "mystery" },
    { ok: false, error: "invalid-diagnosis" },
  ],
  [
    "missing evidence",
    { ...valid, evidence: [] },
    { ok: false, error: "invalid-diagnosis" },
  ],
  [
    "oversized evidence list",
    { ...valid, evidence: Array(33).fill(evidence[0]) },
    { ok: false, error: "invalid-diagnosis" },
  ],
  [
    "oversized reference",
    { ...valid, evidence: [{ kind: "trace", ref: "i".repeat(1025) }] },
    { ok: false, error: "invalid-diagnosis" },
  ],
  [
    "unknown nested field",
    { ...valid, evidence: [{ kind: "trace", ref: "x", extra: true }] },
    { ok: false, error: "invalid-diagnosis" },
  ],
] as const) {
  test(`Investigator parses ${name}`, () =>
    assert.deepEqual(parseDiagnosis(input, noHit), expected));
}

const cause = { stage: "check", target: "test", evidence: "sha256:a" };
const state: DiagnosisState = {
  taskBudgetExhausted: false,
  roundTrips: 1,
  roundTripLimit: 3,
  collisions: 0,
  collisionLimit: 3,
  stageRetries: 0,
  stageRetryLimit: 1,
  consecutiveReplans: 0,
  mayReplaceTask: true,
  holds: { policy: "pr5", previouslyDiagnosed: false },
};
const fix = parseDiagnosis(valid, noHit);
const replan = parseDiagnosis({ ...valid, recommended: "replan" }, noHit);
const retry = parseDiagnosis({ ...valid, recommended: "retry-stage" }, noHit);

test("Investigator can route a diagnosis for an actionable hold", () => {
  for (const code of [
    "actor-failed",
    "no-changes",
    "needs-scope",
    "verification-infrastructure",
    "verification-failed",
    "timed-out",
    "env-build-failed",
    "review-concern",
    "candidate-failed",
  ]) {
    const stop = classifyStop({ code }, 0);
    assert.deepEqual(stop, { kind: "human-only", code, diagnosable: true });
    assert.deepEqual(routeDiagnosis(fix, { ...state, stop }), {
      action: "executor-fix",
      reason: "recommended-executor-fix",
      roundTrips: 2,
    });
  }
});

test("Investigator uses the wait policy for a verified usage-limit reset", () => {
  const stop = classifyStop(
    {
      code: "rate-limited",
      deadlineMs: 300,
      hostResponse: { id: "response-1", retryAtMs: 120 },
    },
    0,
  );
  assert.deepEqual(routeDiagnosis(fix, { ...state, stop }), {
    action: "use-resume-policy",
    reason: "recoverable-stop",
  });
});

test("Investigator defers to the Operator for human decisions and protected boundaries", () => {
  for (const [code, reason] of [
    ["scope-change", "human-only-stop"],
    ["human-review-required", "human-only-stop"],
    ["siwc-rejected", "human-only-stop"],
    ["rate-limited", "human-only-stop"],
    ["publish-disabled", "human-only-stop"],
    ["recovery-deadline-passed", "human-only-stop"],
    ["config-tampered", "hard-stop"],
    ["integration-uncertain", "hard-stop"],
    ["revision-limit", "revision-limit"],
  ] as const) {
    assert.deepEqual(
      routeDiagnosis(fix, { ...state, stop: classifyStop({ code }, 0) }),
      { action: "human", reason },
      code,
    );
  }
});

const routes: readonly [
  string,
  DiagnosisResult | "failed",
  Partial<DiagnosisState>,
  DiagnosisDecision,
][] = [
  [
    "counts Executor round trip with unrelated limits reached",
    fix,
    { consecutiveReplans: 2, stageRetries: 1 },
    {
      action: "executor-fix",
      reason: "recommended-executor-fix",
      roundTrips: 2,
    },
  ],
  [
    "accepts a second replan with unrelated limits reached",
    replan,
    { consecutiveReplans: 1, stageRetries: 1 },
    { action: "replan", reason: "recommended-replan" },
  ],
  [
    "bounds consecutive replans",
    replan,
    { consecutiveReplans: 2 },
    { action: "human", reason: "replan-limit" },
  ],
  [
    "preserves Operator withdrawal authority",
    replan,
    { mayReplaceTask: false },
    { action: "human", reason: "replacement-requires-human" },
  ],
  [
    "allows stage retry with unrelated limits reached",
    retry,
    { consecutiveReplans: 2 },
    {
      action: "retry-stage",
      reason: "recommended-retry-stage",
      stageRetries: 1,
    },
  ],
  [
    "bounds stage retries",
    retry,
    { stageRetries: 1 },
    { action: "human", reason: "stage-retry-limit" },
  ],
  [
    "checks hard stops ahead of limits",
    "failed",
    {
      taskBudgetExhausted: true,
      stop: { kind: "boundary-violation", code: "credential-leak" },
    },
    { action: "human", reason: "hard-stop" },
  ],
  [
    "checks human-only stops ahead of action limits",
    replan,
    {
      consecutiveReplans: 2,
      stop: { kind: "human-only", code: "scope-change" },
    },
    { action: "human", reason: "human-only-stop" },
  ],
  [
    "honors an existing budget-exhausted stop ahead of the recommendation",
    retry,
    { stop: { kind: "budget-exhausted", code: "round-trip-limit" } },
    { action: "human", reason: "round-trip-limit" },
  ],
  [
    "checks total budget before routing",
    fix,
    { taskBudgetExhausted: true },
    { action: "human", reason: "task-budget" },
  ],
  [
    "bounds Executor round trips",
    fix,
    { roundTrips: 3 },
    { action: "human", reason: "round-trip-limit" },
  ],
  [
    "sends a replan at the round-trip limit to the Operator",
    replan,
    { roundTrips: 3 },
    { action: "human", reason: "round-trip-limit" },
  ],
  [
    "sends a stage retry at the round-trip limit to the Operator",
    retry,
    { roundTrips: 3 },
    { action: "human", reason: "round-trip-limit" },
  ],
  [
    "sends a human recommendation at the round-trip limit as the limit",
    parseDiagnosis({ ...valid, recommended: "human" }, noHit),
    { roundTrips: 3 },
    { action: "human", reason: "round-trip-limit" },
  ],
  [
    "checks Collisions ahead of routing",
    fix,
    { collisions: 3 },
    { action: "human", reason: "collision-limit" },
  ],
  [
    "handles Investigator failure",
    "failed",
    {},
    { action: "human", reason: "investigator-failed" },
  ],
  [
    "handles invalid diagnosis",
    parseDiagnosis({}, noHit),
    {},
    { action: "human", reason: "invalid-diagnosis" },
  ],
  [
    "handles unknown class",
    parseDiagnosis({ ...valid, class: "unknown" }, noHit),
    {},
    { action: "human", reason: "unknown-class" },
  ],
  [
    "stops a repeated hold",
    fix,
    { holds: { policy: "pr5", previouslyDiagnosed: true } },
    { action: "human", reason: "repeat-hold" },
  ],
  [
    "stops same-class replacement in PR 5",
    fix,
    {
      holds: {
        policy: "pr5",
        previouslyDiagnosed: false,
        replacedTaskClass: "task-content",
      },
    },
    { action: "human", reason: "repeat-replacement-class" },
  ],
  [
    "stops same-cause hold in PR 6",
    fix,
    {
      holds: {
        policy: "pr6",
        currentCause: cause,
        previouslyDiagnosedCauses: [{ ...cause }],
      },
    },
    { action: "human", reason: "repeat-hold" },
  ],
  [
    "stops the same class and cause on a replacement Task in PR 6",
    fix,
    {
      holds: {
        policy: "pr6",
        currentCause: { ...cause },
        previouslyDiagnosedCauses: [],
        replacedTaskDiagnosis: { class: "task-content", cause },
      },
    },
    { action: "human", reason: "repeat-replacement-class" },
  ],
  [
    "allows the same class with changed evidence on a replacement Task in PR 6",
    fix,
    {
      holds: {
        policy: "pr6",
        currentCause: { ...cause, evidence: "sha256:b" },
        previouslyDiagnosedCauses: [],
        replacedTaskDiagnosis: { class: "task-content", cause },
      },
    },
    {
      action: "executor-fix",
      reason: "recommended-executor-fix",
      roundTrips: 2,
    },
  ],
  [
    "allows different class on replacement in PR 6",
    fix,
    {
      holds: {
        policy: "pr6",
        currentCause: cause,
        previouslyDiagnosedCauses: [],
        replacedTaskDiagnosis: { class: "flaky", cause },
      },
    },
    {
      action: "executor-fix",
      reason: "recommended-executor-fix",
      roundTrips: 2,
    },
  ],
  [
    "allows changed evidence on the same Task in PR 6",
    fix,
    {
      holds: {
        policy: "pr6",
        currentCause: { ...cause, evidence: "sha256:b" },
        previouslyDiagnosedCauses: [cause],
      },
    },
    {
      action: "executor-fix",
      reason: "recommended-executor-fix",
      roundTrips: 2,
    },
  ],
];

for (const [name, diagnosis, override, expected] of routes) {
  test(`Investigator routing ${name}`, () =>
    assert.deepEqual(
      routeDiagnosis(diagnosis, { ...state, ...override }),
      expected,
    ));
}

test("merging resets the Goal's consecutive replan count", () => {
  assert.equal(
    nextConsecutiveReplans(nextConsecutiveReplans(0, "replanned"), "replanned"),
    2,
  );
  assert.equal(nextConsecutiveReplans(2, "merged"), 0);
});

for (const [label, input] of [
  [
    "decoded evidence value",
    { ...valid, evidence: [{ kind: "trace", ref: "CANARY" }] },
  ],
  [
    "JSON escape in a property name",
    '{"evidence":[{"C\\u0041NARY":"unused"}]}',
  ],
  ["nested value in an invalid answer", { nested: [{ unused: "CANARY" }] }],
  ["key on a malformed array", Object.assign([], { CANARY: "unused" })],
] as const) {
  test(`Investigator screens ${label} before validation`, () => {
    const result = parseDiagnosis(input, (text) => text === "CANARY");
    assert.deepEqual(result, { ok: false, error: "credential-leak" });
    assert.deepEqual(
      routeDiagnosis(result, {
        ...state,
        taskBudgetExhausted: true,
        stop: { kind: "human-only", code: "scope-change" },
      }),
      { action: "human", reason: "hard-stop" },
    );
  });
}

for (const [label, currentCause, replaced, expected] of [
  [
    "different replacement stage",
    { ...cause, stage: "review", target: "replacement" },
    true,
    "recommended-executor-fix",
  ],
  [
    "different target on the same Task",
    { ...cause, target: "lint" },
    false,
    "recommended-executor-fix",
  ],
  [
    "different stage on the same Task",
    { ...cause, stage: "review" },
    false,
    "recommended-executor-fix",
  ],
] as const) {
  test(`Investigator allows ${label} in PR 6`, () => {
    assert.equal(
      routeDiagnosis(fix, {
        ...state,
        holds: {
          policy: "pr6",
          currentCause,
          previouslyDiagnosedCauses: replaced ? [] : [cause],
          ...(replaced
            ? { replacedTaskDiagnosis: { class: "task-content", cause } }
            : {}),
        },
      }).reason,
      expected,
    );
  });
}

for (const [label, input] of [
  ["unparseable raw text", "CANARY {not json"],
  ["oversized raw text", "CANARY" + " ".repeat(256 * 1024)],
] as const) {
  test(`Investigator screens ${label} before size and parse checks`, () => {
    const scan = (text: string) => text.includes("CANARY");
    const result = parseDiagnosis(input, scan);
    assert.deepEqual(result, { ok: false, error: "credential-leak" });
    assert.deepEqual(routeDiagnosis(result, state), {
      action: "human",
      reason: "hard-stop",
    });
  });
}
