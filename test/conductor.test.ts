import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_REVISIONS } from "../src/integration-journal.ts";
import { decide } from "../src/local-orchestrator/conductor.ts";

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
