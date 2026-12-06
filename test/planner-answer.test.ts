import assert from "node:assert/strict";
import test from "node:test";
import { investigatorAnswerSchema } from "../src/local-orchestrator/investigator.ts";
import {
  parsePlannerAnswer,
  plannerAnswerSchema,
} from "../src/local-orchestrator/planner-answer.ts";

const context = { readNoteVersion: 2, triggerEventId: "event-1" };
const envelope = (decision: object) => ({ ...context, decision });
const task = {
  title: "Try it",
  description: "Implement it",
  acceptance: ["Checks pass"],
  predictedPaths: ["src/example.ts"],
  pacing: { kind: "start" },
  overlap: "low",
  impact: "Limited impact",
};
const next = { kind: "next", tasks: [task], remaining: [] };
const complete = {
  kind: "complete",
  evidence: [
    {
      criterionId: "a",
      refs: [
        { kind: "merged-pr", id: "owner/repo#1" },
        { kind: "check-run", id: "check-1" },
        { kind: "human-decision", id: "decision-1" },
      ],
    },
  ],
};

for (const decision of [
  next,
  { ...next, tasks: [] },
  {
    ...next,
    tasks: [
      { ...task, pacing: { kind: "wait", goalId: "goal-2", taskId: "task-2" } },
      {
        ...task,
        pacing: { kind: "start-with-caution", note: "Watch for overlap" },
      },
    ],
  },
  complete,
  { kind: "answer", answer: "Reuse the helper" },
  { kind: "escalate", reason: "Scope decision" },
  { ...next, kind: "withdraw-and-next", taskId: "old-task" },
] as const) {
  const taskCount =
    "tasks" in decision ? ` with ${decision.tasks.length} tasks` : "";
  test(`Planner accepts ${decision.kind}${taskCount}`, () => {
    assert.deepEqual(parsePlannerAnswer(JSON.stringify(envelope(decision))), {
      ok: true,
      answer: { ...context, ...decision },
    });
  });
}

const bad = [
  ["broken JSON", "{", "invalid-json"],
  ["missing trigger", { readNoteVersion: 2, decision: next }],
  ["nonpositive version", { ...envelope(next), readNoteVersion: 0 }],
  ["unknown root field", { ...envelope(next), unexpected: true }],
  ["missing decision", context],
  ["flat answer", { ...context, ...next }],
  ["context inside decision", envelope({ ...next, ...context })],
  ["unknown decision field", envelope({ ...next, unexpected: true })],
  ["too many Tasks", envelope({ ...next, tasks: Array(17).fill(task) })],
  [
    "empty acceptance",
    envelope({ ...next, tasks: [{ ...task, acceptance: [] }] }),
  ],
  ["blank text", envelope({ ...next, tasks: [{ ...task, title: "  " }] })],
  [
    "overflowing title",
    envelope({ ...next, tasks: [{ ...task, title: "😀".repeat(257) }] }),
  ],
  [
    "invalid overlap",
    envelope({ ...next, tasks: [{ ...task, overlap: "medium" }] }),
  ],
  [
    "missing wait Task",
    envelope({
      ...next,
      tasks: [{ ...task, pacing: { kind: "wait", goalId: "goal-2" } }],
    }),
  ],
  [
    "closed nested pacing object",
    envelope({
      ...next,
      tasks: [{ ...task, pacing: { kind: "start", note: "extra" } }],
    }),
  ],
  ["empty evidence", envelope({ ...complete, evidence: [] })],
  [
    "empty references",
    envelope({ ...complete, evidence: [{ criterionId: "a", refs: [] }] }),
  ],
  [
    "duplicate criteria",
    envelope({
      ...complete,
      evidence: [...complete.evidence, ...complete.evidence],
    }),
    "duplicate-criterion",
  ],
  [
    "withdrawal without replacement",
    envelope({
      ...next,
      kind: "withdraw-and-next",
      taskId: "old-task",
      tasks: [],
    }),
  ],
] as const;

for (const [name, input, error = "invalid-answer"] of bad) {
  test(`Planner rejects ${name}`, () => {
    assert.deepEqual(parsePlannerAnswer(input), { ok: false, error });
  });
}

test("Planner and Investigator schemas serialize as object-root schemas for the model CLI", () => {
  for (const schema of [plannerAnswerSchema, investigatorAnswerSchema]) {
    assert.equal(schema.type, "object");
    assert.deepEqual(JSON.parse(JSON.stringify(schema)), schema);
  }
  assert.deepEqual(plannerAnswerSchema.required, [
    "readNoteVersion",
    "triggerEventId",
    "decision",
  ]);
  assert.equal(plannerAnswerSchema.additionalProperties, false);
  const { anyOf } = plannerAnswerSchema.properties.decision;
  assert.equal(anyOf.length, 5);
  for (const variant of anyOf) {
    assert.equal(variant.additionalProperties, false);
    assert.equal(Object.hasOwn(variant.properties, "readNoteVersion"), false);
    assert.equal(Object.hasOwn(variant.properties, "triggerEventId"), false);
  }
});

test("Planner rejects non-JSON object properties without invoking getters", () => {
  const extra = Object.defineProperty(envelope(next), "extra", { value: true });
  const getter = Object.defineProperty(envelope(next), "decision", {
    get() {
      throw new Error("Getter must stay inert");
    },
  });
  const nestedGetter = Object.defineProperty({ ...next }, "tasks", {
    get() {
      throw new Error("Getter must stay inert");
    },
  });
  for (const input of [
    extra,
    getter,
    envelope(nestedGetter),
    { ...envelope(next), [Symbol("extra")]: true },
  ]) {
    assert.deepEqual(parsePlannerAnswer(input), {
      ok: false,
      error: "invalid-answer",
    });
  }
});

for (const [criteria, accepted] of [
  [["a"], true],
  [["a", "b"], false],
  [["b"], false],
] as const) {
  test(`Planner checks evidence coverage for ${criteria.join(",")}`, () => {
    assert.deepEqual(
      parsePlannerAnswer(envelope(complete), criteria),
      accepted
        ? { ok: true, answer: { ...context, ...complete } }
        : { ok: false, error: "criterion-coverage" },
    );
  });
}
