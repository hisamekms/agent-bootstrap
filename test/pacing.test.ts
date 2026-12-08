import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { storeOptionsFromConfig } from "../src/local-orchestrator/store.ts";
import { openTestStore } from "./local-orchestrator-fixture.ts";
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
  const result = parsePlannerAnswer(
    {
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
            adoptedHandoffIds: [],
            rationale: "Keeps the example up to date",
          },
        ],
        remaining: [],
      },
    },
    { criterionIds: [], handoffs: { available: [], alreadyAdopted: [] } },
  );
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
  { maxReEvaluations: -1 },
  { vmSlots: { available: -1 } },
  { pending: [{ ...aWaits, waitingSinceMs: base.nowMs + 1 }] },
  { pending: [{ ...aWaits, reEvaluations: 0.5 }] },
]) {
  test("Pacing refuses invalid snapshot configuration", () => {
    assert.throws(() => arbitratePacing({ ...base, ...override }), RangeError);
  });
}

const stale = { ...aWaits, readNoteVersion: 1 };
const superseded = { ...aWaits, triggerEventId: "old-event" };
for (const proposal of ["planner-failed", "invalid-pacing"] as const) {
  for (const [label, override, expected] of [
    [
      "with capacity",
      { running: [b] },
      { action: "start", startReason: proposal },
    ],
    [
      "at the global cap",
      { globalConcurrencyLimit: 0 },
      { action: "at-capacity", startReason: proposal, reason: "global-limit" },
    ],
    [
      "at the Goal cap",
      { running: [{ ...a, taskId: "active-a" }] },
      { action: "at-capacity", startReason: proposal, reason: "goal-limit" },
    ],
    [
      "without a VM slot",
      { vmSlots: { available: 0 } },
      { action: "at-capacity", startReason: proposal, reason: "vm-slots" },
    ],
    [
      "after the Goal disappears",
      { goals: new Map() },
      { action: "drop", reason: "unknown-goal" },
    ],
  ] as const) {
    test(`Pacing falls back from stale and superseded ${proposal} ${label}`, () => {
      assert.partialDeepStrictEqual(
        arbitratePacing({
          ...base,
          ...override,
          pending: [
            { ...stale, triggerEventId: superseded.triggerEventId, proposal },
          ],
        }),
        { ...a, ...expected },
      );
    });
  }
}

for (const [label, config, expected] of [
  [
    "below the default limit",
    { pending: [{ ...stale, reEvaluations: 2 }] },
    { action: "re-evaluate", reason: "stale-note" },
  ],
  [
    "at the default limit",
    { pending: [{ ...stale, reEvaluations: 3 }], running: [b] },
    { action: "start", startReason: "re-evaluation-limit" },
  ],
  [
    "above the default limit with no VM slot",
    {
      pending: [{ ...superseded, reEvaluations: 4 }],
      vmSlots: { available: 0 },
    },
    {
      action: "at-capacity",
      startReason: "re-evaluation-limit",
      reason: "vm-slots",
    },
  ],
  [
    "at a configured limit with the default count",
    { pending: [superseded], maxReEvaluations: 0 },
    { action: "start", startReason: "re-evaluation-limit" },
  ],
  [
    "fresh candidate at the limit",
    { pending: [{ ...aWaits, reEvaluations: 3 }], running: [b] },
    { action: "wait", target: b },
  ],
  [
    "missing Goal with a fresh answer",
    { goals: new Map() },
    { action: "drop", reason: "unknown-goal" },
  ],
] as const) {
  test(`Pacing handles a candidate ${label}`, () => {
    assert.partialDeepStrictEqual(arbitratePacing({ ...base, ...config }), {
      ...a,
      ...expected,
    });
  });
}

test("pacing.goalConcurrency reaches the store through the shared options", () => {
  assert.deepEqual(storeOptionsFromConfig({}), { maxActiveTasksPerGoal: 1 });
  using temp = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "pacing-store-options-"),
  );
  using opened = openTestStore(
    join(temp.path, "state.db"),
    undefined,
    storeOptionsFromConfig({ pacing: { goalConcurrency: 2 } }),
  );
  assert.equal(opened.store.v2GoalConcurrency, 2);
});

test("every host path that opens the store passes config store options", () => {
  for (const file of [
    "../src/local-orchestrator/cli.ts",
    "../spike/local-orchestrator/concierge.ts",
  ]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    const calls = source.split("OrchestratorStore.open(").slice(1);
    assert.ok(calls.length > 0, file);
    for (const call of calls) {
      let depth = 1;
      let end = 0;
      while (depth > 0 && end < call.length) {
        if (call[end] === "(") depth++;
        else if (call[end] === ")") depth--;
        end++;
      }
      assert.match(call.slice(0, end), /storeOptionsFromConfig\(/, file);
    }
  }
});
