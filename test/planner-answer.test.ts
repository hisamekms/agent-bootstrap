import assert from "node:assert/strict";
import test from "node:test";
import { CLAUDE_ANSWER_SCHEMAS } from "../src/claude-code.ts";
import {
  investigatorAnswerSchema,
  investigatorAnswerTransportSchema,
  parseDiagnosis,
} from "../src/local-orchestrator/investigator.ts";
import {
  parsePlannerAnswer,
  plannerAnswerSchema,
  plannerAnswerTransportSchema,
} from "../src/local-orchestrator/planner-answer.ts";
import {
  objectField,
  stringField,
  toTransportSchema,
} from "../src/local-orchestrator/policy-answer-schema.ts";

const context = { readNoteVersion: 2, triggerEventId: "event-1" };
const parseContext = {
  criterionIds: ["a"],
  handoffs: { available: ["memo-1", "memo-2"], alreadyAdopted: ["old-memo"] },
};
const envelope = (decision: object) => ({ ...context, decision });
const task = {
  title: "Try it",
  description: "Implement it",
  acceptance: ["Checks pass"],
  predictedPaths: ["src/example.ts"],
  pacing: { kind: "start" },
  overlap: "low",
  impact: "Limited impact",
  adoptedHandoffIds: [],
  rationale: "Unblocks the next Task",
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
const answer = {
  kind: "answer",
  questionId: "question-1",
  answer: "Reuse the helper",
};
const escalation = {
  kind: "escalate",
  questionId: "question-2",
  reason: "Scope decision",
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
  answer,
  escalation,
  { ...next, kind: "withdraw-and-next", taskId: "old-task" },
] as const) {
  const taskCount =
    "tasks" in decision ? ` with ${decision.tasks.length} tasks` : "";
  test(`Planner accepts ${decision.kind}${taskCount}`, () => {
    assert.deepEqual(
      parsePlannerAnswer(JSON.stringify(envelope(decision)), parseContext),
      {
        ok: true,
        answer: { ...context, ...decision },
      },
    );
    assertTransportShape(plannerAnswerTransportSchema, envelope(decision));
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
    "answer without question ID",
    envelope({ kind: "answer", answer: answer.answer }),
  ],
  [
    "escalation without question ID",
    envelope({ kind: "escalate", reason: escalation.reason }),
  ],
  [
    "answer with oversized question ID",
    envelope({ ...answer, questionId: "x".repeat(257) }),
  ],
  [
    "escalation with blank question ID",
    envelope({ ...escalation, questionId: " " }),
  ],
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
    assert.deepEqual(parsePlannerAnswer(input, parseContext), {
      ok: false,
      error,
    });
  });
}

test("Planner and Investigator full schemas retain their object roots and variant constraints", () => {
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
  assert.equal(anyOf.length, 6);
  for (const variant of anyOf) {
    assert.equal(variant.additionalProperties, false);
    assert.equal(Object.hasOwn(variant.properties, "readNoteVersion"), false);
    assert.equal(Object.hasOwn(variant.properties, "triggerEventId"), false);
  }
});

test("Planner limits raw answers to 1 MiB of UTF-8", () => {
  const decision = { ...answer, answer: "回答" };
  const json = JSON.stringify(envelope(decision));
  const limit = 1024 * 1024;
  const atLimit = json.padEnd(limit - Buffer.byteLength(json) + json.length);
  assert.equal(Buffer.byteLength(atLimit), limit);
  assert.deepEqual(parsePlannerAnswer(atLimit, parseContext), {
    ok: true,
    answer: { ...context, ...decision },
  });
  assert.deepEqual(parsePlannerAnswer(atLimit + " ", parseContext), {
    ok: false,
    error: "invalid-answer",
  });
});

function collectKeywords(schema: unknown, keywords: Set<string>): void {
  assert.ok(schema && typeof schema === "object");
  Object.keys(schema).forEach((key) => keywords.add(key));
  if ("properties" in schema) {
    assert.ok(schema.properties && typeof schema.properties === "object");
    for (const field of Object.values(schema.properties))
      collectKeywords(field, keywords);
  }
  if ("items" in schema) collectKeywords(schema.items, keywords);
}

type TransportSchema = ReturnType<
  typeof toTransportSchema
>["properties"][string];

function assertTransportShape(schema: TransportSchema, value: unknown): void {
  if (schema.type === "object") {
    assert.ok(value && typeof value === "object");
    for (const name of schema.required)
      assert.ok(Object.hasOwn(value, name), name);
    for (const [name, field] of Object.entries(value)) {
      const property = schema.properties[name];
      assert.ok(Object.hasOwn(schema.properties, name) && property, name);
      assertTransportShape(property, field);
    }
  } else if (schema.type === "array") {
    assert.ok(Array.isArray(value) && value.length <= schema.maxItems);
    for (const item of value) assertTransportShape(schema.items, item);
  } else if ("enum" in schema) {
    assert.ok(typeof value === "string" && schema.enum.includes(value));
  }
}

test("transport schemas use only Claude CLI keywords", () => {
  const supported = new Set<string>();
  for (const json of Object.values(CLAUDE_ANSWER_SCHEMAS)) {
    collectKeywords(JSON.parse(json), supported);
  }
  const used = new Set<string>();
  for (const schema of [
    plannerAnswerTransportSchema,
    investigatorAnswerTransportSchema,
  ]) {
    assert.equal(schema.type, "object");
    collectKeywords(JSON.parse(JSON.stringify(schema)), used);
  }
  assert.deepEqual(
    [...used].filter((keyword) => !supported.has(keyword)),
    [],
  );

  const decision = plannerAnswerTransportSchema.properties.decision;
  assert.ok(decision?.type === "object");
  assert.deepEqual(decision.required, ["kind"]);
  assert.equal(decision.additionalProperties, false);
  assert.deepEqual(decision.properties.kind, {
    type: "string",
    enum: [
      "next",
      "complete",
      "propose-decision",
      "answer",
      "escalate",
      "withdraw-and-next",
    ],
  });

  const diagnosis = {
    class: "flaky",
    evidence: [{ kind: "check-run", ref: "check-1" }],
    recommended: "retry-stage",
  };
  assert.equal(parseDiagnosis(diagnosis, () => false).ok, true);
  assertTransportShape(investigatorAnswerTransportSchema, diagnosis);
});

test("transport schema represents a nullable object alternative as an optional property", () => {
  assert.deepEqual(
    toTransportSchema(
      objectField({
        id: stringField(256),
        response: {
          anyOf: [objectField({ text: stringField(4096) }), { type: "null" }],
        },
      }),
    ),
    {
      type: "object",
      properties: {
        id: { type: "string" },
        response: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
  );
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
    assert.deepEqual(parsePlannerAnswer(input, parseContext), {
      ok: false,
      error: "invalid-answer",
    });
  }
});

for (const [criteria, accepted] of [
  [["a"], true],
  [["a", "b"], false],
  [["b"], false],
  [[], false],
] as const) {
  test(`Planner checks evidence coverage for ${criteria.join(",")}`, () => {
    assert.deepEqual(
      parsePlannerAnswer(envelope(complete), {
        ...parseContext,
        criterionIds: criteria,
      }),
      accepted
        ? { ok: true, answer: { ...context, ...complete } }
        : { ok: false, error: "criterion-coverage" },
    );
  });
}

for (const proposal of [
  next,
  { ...next, kind: "withdraw-and-next", taskId: "old-task" },
]) {
  const maxIds = Array.from({ length: 32 }, (_, index) => `memo-${index + 1}`);
  const { rationale, adoptedHandoffIds, ...otherFields } = task;
  for (const [label, tasks, error] of [
    ["no adoptions", [task], null],
    [
      "valid adoptions on two Tasks",
      [
        { ...task, adoptedHandoffIds: ["memo-1"] },
        { ...task, adoptedHandoffIds: ["memo-2"] },
      ],
      null,
    ],
    [
      "field limits",
      [{ ...task, adoptedHandoffIds: maxIds, rationale: "x".repeat(4096) }],
      null,
    ],
    [
      "unavailable handoff",
      [{ ...task, adoptedHandoffIds: ["missing"] }],
      "unavailable-handoff",
    ],
    [
      "previously adopted handoff",
      [{ ...task, adoptedHandoffIds: ["old-memo"] }],
      "already-adopted-handoff",
    ],
    [
      "duplicate within a Task",
      [{ ...task, adoptedHandoffIds: ["memo-1", "memo-1"] }],
      "duplicate-handoff",
    ],
    [
      "duplicate across Tasks",
      Array(2).fill({ ...task, adoptedHandoffIds: ["memo-1"] }),
      "duplicate-handoff",
    ],
    [
      "missing adoption list",
      [{ ...otherFields, rationale }],
      "invalid-answer",
    ],
    [
      "too many handoffs",
      [{ ...task, adoptedHandoffIds: [...maxIds, "memo-33"] }],
      "invalid-answer",
    ],
    [
      "oversized handoff ID",
      [{ ...task, adoptedHandoffIds: ["x".repeat(257)] }],
      "invalid-answer",
    ],
    [
      "missing rationale",
      [{ ...otherFields, adoptedHandoffIds }],
      "invalid-answer",
    ],
    ["blank rationale", [{ ...task, rationale: " " }], "invalid-answer"],
    [
      "oversized rationale",
      [{ ...task, rationale: "x".repeat(4097) }],
      "invalid-answer",
    ],
  ] as const) {
    test(`Planner ${proposal.kind} checks ${label}`, () => {
      const decision = { ...proposal, tasks };
      const hostContext = {
        ...parseContext,
        handoffs: {
          ...parseContext.handoffs,
          available: [...maxIds, "old-memo"],
        },
      };
      assert.deepEqual(
        parsePlannerAnswer(envelope(decision), hostContext),
        error
          ? { ok: false, error }
          : { ok: true, answer: { ...context, ...decision } },
      );
      if (!error)
        assertTransportShape(plannerAnswerTransportSchema, envelope(decision));
    });
  }
}

for (const [label, input] of [
  ["unparseable raw text", "CANARY {not json"],
  ["oversized raw text", "CANARY" + " ".repeat(1024 * 1024)],
  [
    "raw text of a valid answer",
    JSON.stringify(envelope({ ...answer, answer: "CANARY" })),
  ],
  ["decoded object value", envelope({ ...answer, answer: "CANARY" })],
  ["decoded property name", { ...envelope(next), CANARY: true }],
] as const) {
  test(`Planner screens ${label} for credentials before validation`, () => {
    const scan = (text: string) => text.includes("CANARY");
    assert.deepEqual(parsePlannerAnswer(input, { ...parseContext, scan }), {
      ok: false,
      error: "credential-leak",
    });
  });
}

test("Planner parses without a scanner and with a scanner that finds nothing", () => {
  const input = JSON.stringify(envelope(answer));
  const withScan = parsePlannerAnswer(input, {
    ...parseContext,
    scan: () => false,
  });
  assert.deepEqual(withScan, parsePlannerAnswer(input, parseContext));
  assert.equal(withScan.ok, true);
});
