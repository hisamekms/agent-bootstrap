import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decide,
  stages,
  type ConductorEvent,
  type Stage,
} from "../src/local-orchestrator/conductor.ts";
import { MAX_REVISIONS } from "../src/integration-journal.ts";

type Case = [Stage, ConductorEvent["type"], Stage, (0 | 1)?, string?];

const cases: Case[] = [
  ["plan", "started", "implement"],
  ["implement", "candidate-pinned", "check"],
  ["implement", "candidate-rejected", "implement", 1],
  ["check", "check-passed", "ai-review"],
  ["check", "check-failed", "implement", 1],
  ["check", "check-infra", "check", 0, "verification-infrastructure"],
  ["ai-review", "review-pass", "human-review"],
  ["ai-review", "rule-approve", "merge-queue"],
  ["ai-review", "review-revise", "implement", 1],
  ["ai-review", "review-concern", "ai-review", 0, "review-concern"],
  ["human-review", "pr-opened", "human-review"],
  ["human-review", "operator-approve", "merge-queue"],
  ["human-review", "rule-approve", "merge-queue"],
  ["human-review", "operator-revise", "implement", 1],
  ["merge-queue", "approval-void", "human-review"],
  ["merge-queue", "operator-revise", "implement", 1],
  ["merge-queue", "pr-merged", "done"],
  ["merge-queue", "pr-closed", "merge-queue", 0, "pr-closed"],
];
const limits = { maxRetries: 4 };

test("Conductor maps typed events deterministically and refuses every other table pair", () => {
  for (const stage of stages) {
    for (const type of new Set(cases.map(([, type]) => type))) {
      const state = Object.freeze({ stage, roundTrips: 0 });
      const event = Object.freeze({ type }) as ConductorEvent;
      const rule = cases.find(
        ([from, eventType]) => stage === from && type === eventType,
      );
      if (!rule) {
        assert.throws(() => decide(state, event, limits), /invalid-transition/);
        continue;
      }
      const [, , to, roundTripDelta = 0, hold] = rule;
      const expected = {
        stage: to,
        reason: type,
        roundTripDelta,
        ...(hold && { hold }),
      };
      assert.deepEqual(decide(state, event, limits), expected);
      assert.deepEqual(decide(state, event, limits), expected);
    }
  }
});

test("Conductor applies hard stops and the smaller of the Task and journal round-trip limits", () => {
  for (const code of [
    "path-violation",
    "credential-leak",
    "codex-auth",
    "codex-usage-limit",
    "no-changes",
    "needs-scope",
    "secret-test-required",
    "instruction-layer-read-failed",
    "env-missing",
  ]) {
    assert.deepEqual(
      decide(
        { stage: "implement", roundTrips: 0 },
        { type: "actor-failed", code },
        limits,
      ),
      { stage: "implement", hold: code, reason: code, roundTripDelta: 0 },
    );
  }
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
  assert.equal(
    decide(
      { stage: "implement", roundTrips: 4 },
      { type: "actor-failed", code: "path-violation" },
      limits,
    ).hold,
    "path-violation",
  );
});

test("Conductor restarts interrupted work without consuming a trip and only resumes held work", () => {
  const state = { stage: "check", roundTrips: 2 } as const;
  assert.deepEqual(decide(state, { type: "interrupted" }, limits), {
    stage: "check",
    reason: "interrupted",
    roundTripDelta: 0,
  });
  assert.deepEqual(
    decide(state, { type: "interrupted", restartImplementation: true }, limits),
    { stage: "implement", reason: "interrupted", roundTripDelta: 0 },
  );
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
  assert.deepEqual(
    decide(held, { type: "interrupted", restartImplementation: true }, limits),
    {
      stage: "check",
      hold: "verification-infrastructure",
      reason: "interrupted",
      roundTripDelta: 0,
    },
  );
  for (const stage of stages) {
    const withdraw = () =>
      decide({ stage, roundTrips: 0 }, { type: "operator-withdraw" }, limits);
    if (stage === "done" || stage === "withdrawn")
      assert.throws(withdraw, /invalid-transition/);
    else assert.equal(withdraw().stage, "withdrawn");
  }
});
