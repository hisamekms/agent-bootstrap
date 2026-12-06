import assert from "node:assert/strict";
import test from "node:test";
import {
  arbitratePacing,
  DEFAULT_MAX_PACING_WAIT_MS,
} from "../src/local-orchestrator/pacing.ts";
import { parsePlannerAnswer } from "../src/local-orchestrator/planner-answer.ts";
import type {
  PacingCandidate,
  PacingSnapshot,
} from "../src/local-orchestrator/pacing.ts";

const a = { goalId: "a", taskId: "task-a" };
const b = { goalId: "b", taskId: "task-b" };
const metadata = { readNoteVersion: 2, triggerEventId: "event-1" };
const aWaits: PacingCandidate = {
  ...a,
  ...metadata,
  proposal: { kind: "wait", ...b },
};
const bWaits: PacingCandidate = {
  ...b,
  ...metadata,
  proposal: { kind: "wait", ...a },
};
const goals: PacingSnapshot["goals"] = new Map([
  ["a", { noteVersion: 2, currentTriggerEventId: "event-1" }],
  ["b", { noteVersion: 2, currentTriggerEventId: "event-1" }],
]);

const base: PacingSnapshot = {
  nowMs: 100,
  pending: [aWaits],
  running: [],
  vmSlots: { available: 1 },
  goals,
  globalConcurrencyLimit: 2,
};
const cases: readonly [string, Partial<PacingSnapshot>, object][] = [
  ["no candidates", { pending: [] }, { action: "idle" }],
  ["missing target", {}, { action: "start", startReason: "inactive-target" }],
  [
    "active target including a hold",
    { running: [b], vmSlots: { available: 0 } },
    {
      action: "wait",
      target: b,
      waitingSinceMs: 100,
      deadlineMs: 100 + DEFAULT_MAX_PACING_WAIT_MS,
    },
  ],
  [
    "specific target ended",
    { running: [{ ...b, taskId: "replacement" }] },
    { action: "start", startReason: "inactive-target" },
  ],
  [
    "no VM slots even with no active Tasks",
    { vmSlots: { available: 0 } },
    {
      action: "at-capacity",
      startReason: "inactive-target",
      reason: "vm-slots",
    },
  ],
  [
    "wait timeout at exact deadline",
    {
      pending: [{ ...aWaits, waitingSinceMs: 50 }],
      running: [b],
      maxWaitMs: 50,
    },
    { action: "start", startReason: "wait-timeout" },
  ],
  [
    "timeout still counts a held Task toward global capacity with a VM slot free",
    {
      pending: [{ ...aWaits, waitingSinceMs: 50 }],
      running: [b],
      maxWaitMs: 50,
      globalConcurrencyLimit: 1,
    },
    {
      action: "at-capacity",
      startReason: "wait-timeout",
      reason: "global-limit",
    },
  ],
  [
    "stale note",
    { pending: [{ ...aWaits, readNoteVersion: 1 }] },
    { action: "re-evaluate", reason: "stale-note" },
  ],
  [
    "superseded event",
    { pending: [{ ...aWaits, triggerEventId: "old-event" }] },
    { action: "re-evaluate", reason: "superseded-event" },
  ],
  [
    "Planner failure",
    { pending: [{ ...aWaits, proposal: "planner-failed" }] },
    { action: "start", startReason: "planner-failed" },
  ],
  [
    "invalid Pacing and a held Task at Goal capacity with a VM slot free",
    {
      pending: [{ ...aWaits, proposal: "invalid-pacing" }],
      running: [{ ...a, taskId: "active-a" }],
    },
    {
      action: "at-capacity",
      startReason: "invalid-pacing",
      reason: "goal-limit",
    },
  ],
  [
    "caution",
    {
      pending: [
        {
          ...aWaits,
          proposal: { kind: "start-with-caution", note: "Review overlap" },
        },
      ],
    },
    {
      action: "start",
      startReason: "requested-caution",
      caution: "Review overlap",
    },
  ],
  [
    "self wait",
    { pending: [{ ...aWaits, proposal: { kind: "wait", ...a } }] },
    { action: "start", startReason: "self-wait" },
  ],
  ["idempotent admission", { running: [a] }, { action: "already-running" }],
];

for (const [name, override, expected] of cases) {
  test(`Pacing handles ${name}`, () =>
    assert.partialDeepStrictEqual(
      arbitratePacing({ ...base, ...override }),
      expected,
    ));
}

test("Pacing uses the context and proposal from a parsed Planner answer", () => {
  const result = parsePlannerAnswer({
    ...metadata,
    decision: {
      kind: "next",
      tasks: [
        {
          title: "Update the example",
          description: "Refresh the example output",
          acceptance: ["The example matches the expected output"],
          predictedPaths: ["src/example.ts"],
          pacing: aWaits.proposal,
          overlap: "low",
          impact: "Example output",
        },
      ],
      remaining: [],
    },
  });
  assert.ok(result.ok);
  const { kind, readNoteVersion, triggerEventId } = result.answer;
  assert.equal(kind, "next");
  const [task] = result.answer.tasks;
  assert.ok(task);
  const candidate: PacingCandidate = {
    ...a,
    readNoteVersion,
    triggerEventId,
    proposal: task.pacing,
  };
  assert.partialDeepStrictEqual(
    arbitratePacing({ ...base, pending: [candidate], running: [b] }),
    { ...a, action: "wait", target: b },
  );
});

test("Pacing accepts one candidate at a time and pending candidates cannot form a cycle", () => {
  assert.partialDeepStrictEqual(
    arbitratePacing({ ...base, pending: [aWaits, bWaits] }),
    { ...a, action: "start" },
  );
  assert.partialDeepStrictEqual(
    arbitratePacing({ ...base, pending: [bWaits], running: [a] }),
    { ...b, action: "wait", target: a },
  );
  assert.partialDeepStrictEqual(
    arbitratePacing({ ...base, pending: [bWaits], running: [] }),
    { ...b, action: "start" },
  );
});

for (const override of [
  { globalConcurrencyLimit: NaN },
  { maxWaitMs: -1 },
  { vmSlots: { available: -1 } },
  { pending: [{ ...aWaits, waitingSinceMs: base.nowMs + 1 }] },
]) {
  test("Pacing refuses invalid snapshot configuration", () => {
    assert.throws(() => arbitratePacing({ ...base, ...override }), RangeError);
  });
}
