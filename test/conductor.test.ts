import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_REVISIONS } from "../src/integration-journal.ts";
import {
  decide,
  stages,
  type ConductorEvent,
  type Stage,
} from "../src/local-orchestrator/conductor.ts";

test("Conductor holds at the smaller of the Task and journal round-trip limits", () => {
  for (const budget of [0, 1, 3, MAX_REVISIONS + 1]) {
    const roundTrips = Math.max(0, Math.min(budget, MAX_REVISIONS) - 1);
    assert.deepEqual(
      decide(
        { stage: "check", roundTrips },
        { type: "check-failed" },
        { maxRetries: budget },
      ),
      {
        stage: "implement",
        reason: "check-failed",
        hold: "round-trip-limit",
        roundTripDelta: 1,
      },
    );
  }
});

test("Conductor refuses to advance held work and only resumes held work", () => {
  const state = { stage: "check", roundTrips: 2 } as const;
  const limits = { maxRetries: 4 };
  assert.throws(
    () => decide(state, { type: "operator-resume" }, limits),
    /invalid-transition/,
  );
  const held = { ...state, holdReason: "verification-infrastructure" };
  assert.throws(
    () => decide(held, { type: "check-passed" }, limits),
    /invalid-transition/,
  );
  assert.equal(
    decide(held, { type: "operator-resume" }, limits).stage,
    "check",
  );
});

const interruptedCheck = { stage: "check", roundTrips: 2 } as const;
const interruptionLimits = { maxRetries: 4 };

test("Conductor keeps an interrupted check in Check without consuming a round trip", () => {
  assert.deepEqual(
    decide(interruptedCheck, { type: "interrupted" }, interruptionLimits),
    { stage: "check", reason: "interrupted", roundTripDelta: 0 },
  );
});

test("Conductor returns an interrupted check to Implement when restart is requested", () => {
  assert.deepEqual(
    decide(
      interruptedCheck,
      { type: "interrupted", restartImplementation: true },
      interruptionLimits,
    ),
    { stage: "implement", reason: "interrupted", roundTripDelta: 0 },
  );
});

test("Conductor preserves a held check and its hold when restart is requested", () => {
  assert.deepEqual(
    decide(
      { ...interruptedCheck, holdReason: "verification-infrastructure" },
      { type: "interrupted", restartImplementation: true },
      interruptionLimits,
    ),
    {
      stage: "check",
      hold: "verification-infrastructure",
      reason: "interrupted",
      roundTripDelta: 0,
    },
  );
});

type Expected = { stage: Stage; roundTripDelta?: 0 | 1; hold?: string };
const expectedTransitions: Partial<
  Record<Stage, Partial<Record<ConductorEvent["type"], Expected>>>
> = {
  plan: { started: { stage: "implement" }, interrupted: { stage: "plan" } },
  implement: {
    "planner-overturned": { stage: "implement", roundTripDelta: 1 },
    "checkpoint-saved": { stage: "implement" },
    "candidate-pinned": { stage: "check" },
    "candidate-rejected": { stage: "implement", roundTripDelta: 1 },
    "scope-requested": { stage: "implement", roundTripDelta: 1 },
    interrupted: { stage: "implement" },
  },
  check: {
    "planner-overturned": { stage: "implement", roundTripDelta: 1 },
    "check-approved": { stage: "check" },
    "check-retry": { stage: "check" },
    "check-passed": { stage: "ai-review" },
    "check-failed": { stage: "implement", roundTripDelta: 1 },
    "check-infra": { stage: "check", hold: "verification-infrastructure" },
    interrupted: { stage: "check" },
  },
  "ai-review": {
    "planner-overturned": { stage: "implement", roundTripDelta: 1 },
    "rule-approve": { stage: "merge-queue" },
    "review-pass": { stage: "human-review" },
    "review-revise": { stage: "implement", roundTripDelta: 1 },
    "review-concern": { stage: "ai-review", hold: "review-concern" },
    interrupted: { stage: "ai-review" },
  },
  "human-review": {
    "planner-overturned": { stage: "implement", roundTripDelta: 1 },
    "pr-opened": { stage: "human-review" },
    "operator-approve": { stage: "merge-queue" },
    "rule-approve": { stage: "merge-queue" },
    "operator-revise": { stage: "implement", roundTripDelta: 1 },
  },
  "merge-queue": {
    "planner-overturned": { stage: "implement", roundTripDelta: 1 },
    "approval-void": { stage: "human-review" },
    "operator-revise": { stage: "implement", roundTripDelta: 1 },
    "pr-merged": { stage: "done" },
    "pr-closed": { stage: "merge-queue", hold: "pr-closed" },
  },
};

const scopeRequest = {
  type: "scope-requested",
  requestedBefore: false,
  excluded: false,
  hasJournalRoom: true,
  replanLimitReached: false,
} as const;

const ordinaryEvents: ConductorEvent[] = [
  { type: "started" },
  { type: "checkpoint-saved" },
  { type: "candidate-pinned" },
  { type: "candidate-rejected" },
  scopeRequest,
  { type: "check-approved" },
  { type: "check-retry" },
  { type: "check-passed" },
  { type: "check-failed" },
  { type: "check-infra" },
  { type: "review-pass" },
  { type: "review-revise" },
  { type: "review-concern" },
  { type: "rule-approve" },
  { type: "approval-void" },
  { type: "operator-approve" },
  { type: "operator-revise" },
  { type: "planner-overturned" },
  { type: "pr-opened" },
  { type: "pr-merged" },
  { type: "pr-closed" },
];

for (const [name, overrides, roundTrips, hold] of [
  ["previous request", { requestedBefore: true }, 0, "scope-replan"],
  ["excluded path", { excluded: true }, 0, "scope-replan"],
  ["no journal room", { hasJournalRoom: false }, 0, "scope-replan"],
  ["round-trip limit", {}, 3, "scope-replan"],
  [
    "replan limit",
    { requestedBefore: true, replanLimitReached: true },
    0,
    "replan-limit",
  ],
] as const) {
  test(`Conductor routes a scope request with ${name}`, () => {
    assert.deepEqual(
      decide(
        { stage: "implement", roundTrips },
        { ...scopeRequest, ...overrides },
        { maxRetries: 4 },
      ),
      {
        stage: "implement",
        reason: "scope-requested",
        hold,
        roundTripDelta: 0,
      },
    );
  });
}

test("Conductor rejects an interruption requesting implementation restart in Plan", () => {
  assert.throws(
    () =>
      decide(
        { stage: "plan", roundTrips: 0 },
        { type: "interrupted", restartImplementation: true },
        interruptionLimits,
      ),
    /invalid-transition/,
  );
});

for (const [name, holdReason, hold] of [
  ["sets the interruption hold", null, "interrupted-limit"],
  [
    "preserves the existing hold",
    "verification-infrastructure",
    "verification-infrastructure",
  ],
] as const) {
  test(`Conductor ${name} when the interruption limit blocks restart`, () => {
    assert.deepEqual(
      decide(
        { ...interruptedCheck, holdReason },
        {
          type: "interrupted",
          restartImplementation: true,
          limitReached: true,
        },
        interruptionLimits,
      ),
      { stage: "check", reason: "interrupted", hold, roundTripDelta: 0 },
    );
  });
}

test("Conductor matches the independent typed event transition table and rejects every other pair", () => {
  for (const stage of stages) {
    for (const event of [
      ...ordinaryEvents,
      { type: "interrupted" },
    ] satisfies ConductorEvent[]) {
      const expected = expectedTransitions[stage]?.[event.type];
      if (expected) {
        assert.deepEqual(
          decide({ stage, roundTrips: 0 }, event, { maxRetries: 4 }),
          {
            stage: expected.stage,
            reason: event.type,
            roundTripDelta: expected.roundTripDelta ?? 0,
            ...(expected.hold && { hold: expected.hold }),
          },
          `${stage} + ${event.type}`,
        );
      } else {
        assert.throws(
          () => decide({ stage, roundTrips: 0 }, event, { maxRetries: 4 }),
          /invalid-transition/,
          `${stage} + ${event.type}`,
        );
      }
    }
  }
});

test("Conductor refuses ordinary transitions while any stage is held", () => {
  for (const stage of stages) {
    for (const event of [
      ...ordinaryEvents,
      { type: "actor-failed", code: "path-violation" },
      { type: "base-retry" },
    ] satisfies ConductorEvent[]) {
      assert.throws(
        () =>
          decide(
            { stage, roundTrips: 0, holdReason: "verification-infrastructure" },
            event,
            { maxRetries: 4 },
          ),
        /invalid-transition/,
        `${stage} + ${event.type}`,
      );
    }
  }
});

test("Conductor does not accept interruptions at human stages", () => {
  for (const stage of ["human-review", "merge-queue"] as const) {
    assert.throws(
      () =>
        decide(
          { stage, roundTrips: 0 },
          { type: "interrupted" },
          { maxRetries: 4 },
        ),
      /invalid-transition/,
    );
    assert.deepEqual(
      decide(
        { stage, roundTrips: 2, holdReason: "review-concern" },
        { type: "interrupted" },
        { maxRetries: 4 },
      ),
      {
        stage,
        hold: "review-concern",
        reason: "interrupted",
        roundTripDelta: 0,
      },
    );
  }
});

test("base-retry only clears a base-unavailable hold in Plan", () => {
  assert.deepEqual(
    decide(
      { stage: "plan", roundTrips: 0, holdReason: "base-unavailable" },
      { type: "base-retry" },
      { maxRetries: 4 },
    ),
    { stage: "plan", reason: "base-retry", roundTripDelta: 0 },
  );
  assert.throws(
    () =>
      decide(
        { stage: "plan", roundTrips: 0 },
        { type: "base-retry" },
        { maxRetries: 4 },
      ),
    /invalid-transition/,
  );
  for (const stage of stages) {
    if (stage === "plan") continue;
    assert.throws(
      () =>
        decide(
          { stage, roundTrips: 0, holdReason: "base-unavailable" },
          { type: "base-retry" },
          { maxRetries: 4 },
        ),
      /invalid-transition/,
    );
  }
  assert.throws(
    () =>
      decide(
        { stage: "plan", roundTrips: 0, holdReason: "review-concern" },
        { type: "base-retry" },
        { maxRetries: 4 },
      ),
    /invalid-transition/,
  );
});

test("operator-withdraw reaches Withdrawn from every active stage", () => {
  for (const stage of stages) {
    if (stage === "done" || stage === "withdrawn") {
      assert.throws(
        () =>
          decide(
            { stage, roundTrips: 0 },
            { type: "operator-withdraw" },
            { maxRetries: 4 },
          ),
        /invalid-transition/,
      );
    } else {
      assert.deepEqual(
        decide(
          { stage, roundTrips: 0 },
          { type: "operator-withdraw" },
          { maxRetries: 4 },
        ),
        { stage: "withdrawn", reason: "operator-withdraw", roundTripDelta: 0 },
      );
    }
  }
});

test("actor-failed holds only the four automated stages", () => {
  for (const stage of stages) {
    if (["plan", "implement", "check", "ai-review"].includes(stage)) {
      assert.deepEqual(
        decide(
          { stage, roundTrips: 0 },
          { type: "actor-failed", code: "path-violation" },
          { maxRetries: 4 },
        ),
        {
          stage,
          hold: "path-violation",
          reason: "path-violation",
          roundTripDelta: 0,
        },
      );
    } else {
      assert.throws(
        () =>
          decide(
            { stage, roundTrips: 0 },
            { type: "actor-failed", code: "path-violation" },
            { maxRetries: 4 },
          ),
        /invalid-transition/,
      );
    }
  }
});

test("operator approval is unavailable in AiReview and Done persists as done", () => {
  assert.throws(
    () =>
      decide(
        { stage: "ai-review", roundTrips: 0 },
        { type: "operator-approve" },
        { maxRetries: 4 },
      ),
    /invalid-transition/,
  );
  assert.equal(
    decide(
      { stage: "merge-queue", roundTrips: 0 },
      { type: "pr-merged" },
      { maxRetries: 4 },
    ).stage,
    "done",
  );
});

test("unknown event types fail with invalid-transition", () => {
  assert.throws(
    () =>
      decide(
        { stage: "plan", roundTrips: 0 },
        { type: "unknown" } as unknown as ConductorEvent,
        { maxRetries: 4 },
      ),
    (error: unknown) =>
      error instanceof Error && error.message === "invalid-transition",
  );
});
