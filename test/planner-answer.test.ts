import assert from "node:assert/strict";
import test from "node:test";
import { CODEX_REVIEW_SCHEMA } from "../src/codex-exec.ts";
import { CLAUDE_ANSWER_SCHEMAS } from "../src/claude-code.ts";
import {
  investigatorAnswerSchema,
  investigatorAnswerTransportSchema,
  parseDiagnosis,
} from "../src/local-orchestrator/investigator.ts";
import {
  parsePlannerAnswer,
  plannerAnswerSchema,
  plannerAnswerStrictTransportSchema,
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
  title: "検証を修正する",
  description: "検証用の依存関係を読み込む。",
  acceptance: ["既存の検証が通る", "失敗時の出力を記録する"],
  predictedPaths: ["src/example.ts"],
  pacing: { kind: "start" },
  overlap: "low",
  impact: "Limited impact",
  adoptedHandoffIds: ["memo-1"],
  rationale: "次のタスクで検証結果を使うため。",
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
  answer: "既存のヘルパーを再利用してください。",
};
const escalation = {
  kind: "escalate",
  questionId: "question-2",
  reason: "対象範囲について判断が必要です。",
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
        adoptedHandoffIds: ["memo-2"],
        pacing: {
          kind: "start-with-caution",
          note: "変更箇所の重複に注意する。",
        },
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
        answer: {
          ...context,
          ...decision,
        },
      },
    );
    assertTransportShape(plannerAnswerTransportSchema, envelope(decision));
  });
}

const askText = { kind: "propose-decision", text: "Choose a plan." } as const;
const ask = {
  question: "Which plan?",
  options: [
    { label: "A", text: "Keep the current plan." },
    { label: "B", text: "Change the plan." },
  ],
  recommended: { label: "A", reason: "Keep compatibility." },
  criterionIds: ["a"],
  card: {
    type: "spec-choice",
    question: "どの仕様にしますか？",
    options: [
      { label: "A", outcome: "変更 小" },
      { label: "B", outcome: "仕様 更新" },
    ],
    recommended: "A",
    points: ["互換性を保つか"],
  },
};

test("Planner accepts valid structured asks", () => {
  for (const structured of [
    ask,
    { ...ask, recommended: null, card: { ...ask.card, recommended: null } },
    { ...ask, card: { ...ask.card, options: ask.card.options.toReversed() } },
  ]) {
    const decision = { ...askText, ask: structured };
    assert.deepEqual(parsePlannerAnswer(envelope(decision), parseContext), {
      ok: true,
      answer: { ...context, ...decision },
    });
  }
});

const {
  recommended: _recommendation,
  card: { recommended: _cardRecommendation, ...cardWithoutRecommendation },
  ...askDetails
} = ask;
const withoutRecommendation = {
  ...askDetails,
  card: cardWithoutRecommendation,
};

test("Planner rejects inconsistent option labels and preserves four legacy options at fallback", () => {
  const { card, ...legacy } = ask;
  const fourOptions = {
    ...legacy,
    options: [
      ...legacy.options,
      { label: "C", text: "Defer the change." },
      { label: "D", text: "Ask for details." },
    ],
  };
  for (const [askFields, options, field, rule] of [
    [
      legacy,
      card.options.slice(0, 1),
      "card.options",
      "option-labels-mismatch",
    ],
    [
      legacy,
      [card.options[0]!, { label: "C", outcome: "延期" }],
      "card.options",
      "option-labels-mismatch",
    ],
    [fourOptions, card.options, "options", "too-many-items"],
  ] as const) {
    const result = parsePlannerAnswer(
      envelope({
        ...askText,
        ask: { ...askFields, card: { ...card, options } },
      }),
      parseContext,
    );
    assert.deepEqual(result, {
      ok: false,
      error: "invalid-answer",
      field,
      rule,
      fallback: { ...context, ...askText, ask: askFields },
    });
  }
});

test("Planner rejects different recommendations or a recommendation on only one part", () => {
  for (const structured of [
    { ...ask, card: { ...ask.card, recommended: "B" } },
    { ...ask, card: cardWithoutRecommendation },
    { ...withoutRecommendation, card: ask.card },
  ]) {
    assert.partialDeepStrictEqual(
      parsePlannerAnswer(
        envelope({ ...askText, ask: structured }),
        parseContext,
      ),
      {
        ok: false,
        error: "invalid-answer",
        field: "card.recommended",
        rule: "recommendation-mismatch",
      },
    );
  }
});

test("Planner returns free text for omitted asks and preserves legacy details for a missing card", () => {
  const { card: _card, ...legacy } = ask;
  for (const [structured, field, rule, fallback] of [
    [null, "ask", "not-object", null],
    [legacy, "card", "missing-field", legacy],
  ] as const) {
    assert.deepEqual(
      parsePlannerAnswer(
        envelope({ ...askText, ask: structured }),
        parseContext,
      ),
      {
        ok: false,
        error: "invalid-answer",
        field,
        rule,
        fallback: { ...context, ...askText, ask: fallback },
      },
    );
  }
});

for (const [change, field, rule] of [
  [{ type: "executor-pick" }, "type", "question-type-mismatch"],
  [{ question: "字".repeat(31) }, "question", "too-long"],
  [{ question: "どれに\nしますか？" }, "question", "not-single-line"],
  [{ options: [] }, "options", "too-few-items"],
  [
    { options: Array(4).fill(ask.card.options[0]) },
    "options",
    "too-many-items",
  ],
  [
    { options: [{ label: "字".repeat(21), outcome: "変更 小" }] },
    "options[0].label",
    "too-long",
  ],
  [
    { options: [{ label: "A", outcome: "字".repeat(31) }] },
    "options[0].outcome",
    "too-long",
  ],
  [
    { options: [{ label: "A", outcome: "変更\n小" }] },
    "options[0].outcome",
    "not-single-line",
  ],
  [{ options: [{ label: "A" }] }, "options[0].outcome", "missing-field"],
  [{ points: Array(4).fill("互換性") }, "points", "too-many-items"],
  [{ points: ["変更\u2028小"] }, "points[0]", "not-single-line"],
  [{ points: ["字".repeat(61)] }, "points[0]", "too-long"],
  [{ recommended: "Unknown" }, "recommended", "recommended-not-an-option"],
  [{ type: "scope-add" }, "paths", "scope-paths-required"],
  [{ type: "scope-add", paths: [] }, "paths", "too-few-items"],
  [
    { type: "scope-add", paths: ["src/\nfile.ts"] },
    "paths[0]",
    "not-single-line",
  ],
] as const) {
  test(`Planner returns card.${field} (${rule}) for repair`, () => {
    const result = parsePlannerAnswer(
      envelope({
        ...askText,
        ask: { ...ask, card: { ...ask.card, ...change } },
      }),
      parseContext,
    );
    assert.partialDeepStrictEqual(result, {
      ok: false,
      field: `card.${field}`,
      rule,
    });
  });
}

test("Planner accepts the card's character boundary and scope paths", () => {
  const result = parsePlannerAnswer(
    envelope({
      ...askText,
      ask: {
        ...ask,
        card: {
          ...ask.card,
          type: "scope-add",
          question: "𠮷".repeat(30),
          paths: ["src/new.ts"],
        },
      },
    }),
    parseContext,
  );
  assert.equal(result.ok, true);
});

test("Planner accepts criterion tokens named by the ask and rejects foreign tokens", () => {
  const listed = {
    ...ask,
    criterionIds: ["criterion-2"],
    options: [
      { ...ask.options[0]!, text: "Keep criterion-2." },
      ask.options[1]!,
    ],
  };
  const hostContext = {
    ...parseContext,
    criterionIds: ["criterion-2", "criterion-9"],
  };
  assert.deepEqual(
    parsePlannerAnswer(envelope({ ...askText, ask: listed }), hostContext),
    { ok: true, answer: { ...context, ...askText, ask: listed } },
  );
  for (const [field, structured] of [
    [
      "options[0].text",
      {
        ...listed,
        options: [
          { ...listed.options[0]!, text: "See criterion-9." },
          listed.options[1],
        ],
      },
    ],
    [
      "options[0].label",
      {
        ...listed,
        options: [
          { ...listed.options[0]!, label: "criterion-9" },
          listed.options[1],
        ],
      },
    ],
    ["question", { ...listed, question: "Change criterion-9?" }],
    [
      "recommended.reason",
      {
        ...listed,
        recommended: { ...listed.recommended, reason: "See criterion-9." },
      },
    ],
    [
      "recommended.label",
      {
        ...listed,
        recommended: { ...listed.recommended, label: "criterion-9" },
      },
    ],
  ] as const) {
    assert.deepEqual(
      parsePlannerAnswer(
        envelope({ ...askText, ask: structured }),
        hostContext,
      ),
      {
        ok: false,
        error: "invalid-answer",
        field,
        rule: "foreign-criterion",
        fallback: { ...context, ...askText, ask: null },
      },
    );
  }
});

test("Planner rejects an unlisted context criterion with a custom ID in ask text", () => {
  const structured = {
    ...ask,
    question: "Should we keep release-readiness?",
    criterionIds: ["acceptance"],
  };
  const decision = envelope({ ...askText, ask: structured });
  assert.deepEqual(
    parsePlannerAnswer(decision, {
      ...parseContext,
      criterionIds: ["acceptance", "release-readiness"],
    }),
    {
      ok: false,
      error: "invalid-answer",
      field: "question",
      rule: "foreign-criterion",
      fallback: { ...context, ...askText, ask: null },
    },
  );
  assert.deepEqual(
    parsePlannerAnswer(decision, {
      ...parseContext,
      criterionIds: ["acceptance"],
    }),
    {
      ok: true,
      answer: { ...context, ...askText, ask: structured },
    },
  );
});

test("Planner reads an omitted recommendation as null", () => {
  const decision = { ...askText, ask: withoutRecommendation };
  assert.deepEqual(parsePlannerAnswer(envelope(decision), parseContext), {
    ok: true,
    answer: {
      ...context,
      ...askText,
      ask: { ...withoutRecommendation, recommended: null },
    },
  });
});

for (const [structured, field, rule] of [
  [{ ...ask, criterionIds: ["another"] }, "criterionIds", "unknown-criterion"],
  [{ ...ask, criterionIds: ["a", "a"] }, "criterionIds", "duplicate-criterion"],
  [
    { ...ask, recommended: { ...ask.recommended, label: "C" } },
    "recommended.label",
    "recommended-not-an-option",
  ],
  [
    { ...ask, options: [ask.options[0], ask.options[0]] },
    "options",
    "duplicate-option-label",
  ],
  [{ ...ask, question: "x".repeat(1025) }, "question", "too-long"],
  [
    {
      ...ask,
      options: [{ label: "A\u202e", text: "x" }, ask.options[1]],
    },
    "options[0].label",
    "control-character",
  ],
  [{ ...ask, question: "Which\u0007?" }, "question", "control-character"],
] as const) {
  test(`Planner keeps the free text when a structured ask fails ${rule}`, () => {
    assert.deepEqual(
      parsePlannerAnswer(
        envelope({ ...askText, ask: structured }),
        parseContext,
      ),
      {
        ok: false,
        error: "invalid-answer",
        field,
        rule,
        fallback: { ...context, ...askText, ask: null },
      },
    );
  });
}

test("Planner rejects credentials inside a structured ask even when it would be dropped", () => {
  const value = envelope({
    ...askText,
    ask: { ...ask, question: "CANARY", criterionIds: ["another"] },
  });
  for (const input of [value, JSON.stringify(value)]) {
    assert.deepEqual(
      parsePlannerAnswer(input, {
        ...parseContext,
        scan: (text) => text.includes("CANARY"),
      }),
      { ok: false, error: "credential-leak" },
    );
  }
});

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
    assert.partialDeepStrictEqual(parsePlannerAnswer(input, parseContext), {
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

for (const [decision, field, rule] of [
  [{ kind: "next", tasks: [task] }, "decision.remaining", "missing-field"],
  [
    {
      ...next,
      tasks: [{ ...task, pacing: { kind: "start", note: "回答の本文" } }],
    },
    "decision.tasks[0].pacing",
    "unexpected-field",
  ],
  [
    { ...next, tasks: [{ ...task, description: "検".repeat(4097) }] },
    "decision.tasks[0].description",
    "too-long",
  ],
  [{ kind: "未知の種類" }, "decision.kind", "not-allowed-value"],
  [{ ...next, 回答の本文: true }, "decision", "unexpected-field"],
] as const) {
  test(`Planner reports ${rule} at ${field} without answer content`, () => {
    assert.deepEqual(
      parsePlannerAnswer(JSON.stringify(envelope(decision)), parseContext),
      { ok: false, error: "invalid-answer", field, rule },
    );
  });
}

function collectKeywords(schema: unknown, keywords: Set<string>): void {
  assert.ok(schema && typeof schema === "object");
  Object.keys(schema).forEach((key) => keywords.add(key));
  if ("properties" in schema) {
    assert.ok(schema.properties && typeof schema.properties === "object");
    for (const field of Object.values(schema.properties))
      collectKeywords(field, keywords);
  }
  if ("items" in schema) collectKeywords(schema.items, keywords);
  if ("anyOf" in schema) {
    assert.ok(Array.isArray(schema.anyOf));
    for (const variant of schema.anyOf) collectKeywords(variant, keywords);
  }
}

type TransportSchema = ReturnType<
  typeof toTransportSchema
>["properties"][string];

function assertTransportShape(schema: TransportSchema, value: unknown): void {
  if ("anyOf" in schema) {
    assert.ok(value && typeof value === "object");
    const keys = Object.keys(value);
    const variants = schema.anyOf.filter(
      (variant) =>
        "type" in variant &&
        variant.type === "object" &&
        variant.required.every((key) => keys.includes(key)) &&
        keys.every((key) => Object.hasOwn(variant.properties, key)) &&
        (!("kind" in value) ||
          !variant.properties.kind ||
          ("enum" in variant.properties.kind &&
            variant.properties.kind.enum?.some((kind) => kind === value.kind))),
    );
    assert.equal(variants.length, 1);
    assertTransportShape(variants[0]!, value);
  } else if (schema.type === "object") {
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
  } else if (schema.type === "string") {
    assert.ok(typeof value === "string");
    if (schema.enum) assert.ok(schema.enum.includes(value));
  }
}

function assertClosedObjects(schema: TransportSchema): void {
  if ("anyOf" in schema) {
    assert.deepEqual(Object.keys(schema), ["anyOf"]);
    for (const variant of schema.anyOf) {
      assert.ok("type" in variant && variant.type === "object");
      assertClosedObjects(variant);
    }
  } else if (schema.type === "object") {
    assert.equal(schema.additionalProperties, false);
    const optional = Object.keys(schema.properties).filter(
      (name) => !schema.required.includes(name),
    );
    assert.ok(
      optional.every((name) => ["ask", "recommended", "paths"].includes(name)),
    );
    for (const field of Object.values(schema.properties))
      assertClosedObjects(field);
  } else if (schema.type === "array") {
    assertClosedObjects(schema.items);
  }
}

function assertStrictObjects(schema: TransportSchema): void {
  if ("anyOf" in schema) {
    for (const variant of schema.anyOf) assertStrictObjects(variant);
  } else if (schema.type === "object") {
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, Object.keys(schema.properties));
    for (const field of Object.values(schema.properties))
      assertStrictObjects(field);
  } else if (schema.type === "array") {
    assertStrictObjects(schema.items);
  }
}

test("the strict Planner transport keeps every field required for Codex", () => {
  assertStrictObjects(plannerAnswerStrictTransportSchema);
  const decision = plannerAnswerStrictTransportSchema.properties.decision;
  assert.ok(decision && "anyOf" in decision);
  const askVariant = decision.anyOf[2]!;
  assert.ok("type" in askVariant && askVariant.type === "object");
  const field = askVariant.properties.ask;
  assert.ok(field && "anyOf" in field);
  assert.deepEqual(field.anyOf[1], { type: "null" });
  const structured = field.anyOf[0]!;
  assert.ok("type" in structured && structured.type === "object");
  const recommended = structured.properties.recommended;
  assert.ok(recommended && "anyOf" in recommended);
  assert.deepEqual(recommended.anyOf[1], { type: "null" });
  // The Claude form is unchanged apart from the optional fields.
  assert.deepEqual(
    toTransportSchema(plannerAnswerSchema),
    plannerAnswerTransportSchema,
  );
});

test("transport schemas use only supported CLI keywords", () => {
  const supported = new Set([
    "type",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "maxItems",
    "enum",
    "anyOf",
    "description",
  ]);
  const used = new Set<string>();
  for (const json of Object.values(CLAUDE_ANSWER_SCHEMAS))
    collectKeywords(JSON.parse(json), used);
  for (const schema of [
    plannerAnswerTransportSchema,
    investigatorAnswerTransportSchema,
    JSON.parse(CODEX_REVIEW_SCHEMA),
  ])
    collectKeywords(schema, used);
  assert.deepEqual(
    [...used].filter((keyword) => !supported.has(keyword)),
    [],
  );

  assertClosedObjects(plannerAnswerTransportSchema);
  const decision = plannerAnswerTransportSchema.properties.decision;
  assert.ok(decision && "anyOf" in decision);
  assert.equal(decision.anyOf.length, 6);
  const askVariant = decision.anyOf[2]!;
  assert.ok("type" in askVariant && askVariant.type === "object");
  assert.deepEqual(askVariant.required, ["kind", "text"]);
  const transportAsk = askVariant.properties.ask;
  assert.ok(
    transportAsk && "type" in transportAsk && transportAsk.type === "object",
  );
  assert.deepEqual(transportAsk.required, [
    "question",
    "options",
    "criterionIds",
    "card",
  ]);
  assertTransportShape(
    plannerAnswerTransportSchema,
    envelope({
      ...askText,
      ask: withoutRecommendation,
    }),
  );
  const nextVariant = decision.anyOf[0]!;
  assert.ok("type" in nextVariant && nextVariant.type === "object");
  assert.deepEqual(nextVariant.properties.kind, {
    type: "string",
    enum: ["next"],
  });
  const tasks = nextVariant.properties.tasks;
  assert.ok(tasks && "type" in tasks && tasks.type === "array");
  assert.ok("type" in tasks.items && tasks.items.type === "object");
  const { pacing, title, acceptance } = tasks.items.properties;
  assert.ok(pacing && "anyOf" in pacing);
  assert.equal(pacing.anyOf.length, 3);
  assert.deepEqual(title, {
    type: "string",
    description: "1-256 characters, not blank.",
  });
  assert.ok(acceptance && "type" in acceptance && acceptance.type === "array");
  assert.equal(acceptance.description, "At least 1 item. Maximum: 32 items.");

  const diagnosis = {
    class: "flaky",
    evidence: [{ kind: "check-run", ref: "check-1" }],
    recommended: "retry-stage",
  };
  assert.equal(parseDiagnosis(diagnosis, () => false).ok, true);
  assertTransportShape(investigatorAnswerTransportSchema, diagnosis);
});

type AnswerField = Parameters<
  typeof toTransportSchema
>[0]["properties"][string];

function assertTransportLimits(full: AnswerField, transport: TransportSchema) {
  if ("anyOf" in full) {
    const variants = full.anyOf.filter(
      (field) => !("type" in field && field.type === "null"),
    );
    if (variants.length === 1) {
      assertTransportLimits(variants[0]!, transport);
      return;
    }
    assert.ok("anyOf" in transport);
    assert.equal(transport.anyOf.length, variants.length);
    for (const [index, field] of variants.entries())
      assertTransportLimits(field, transport.anyOf[index]!);
  } else if ("type" in full && full.type === "object") {
    assert.ok("type" in transport && transport.type === "object");
    for (const [name, field] of Object.entries(full.properties))
      assertTransportLimits(field, transport.properties[name]!);
  } else if ("type" in full && full.type === "array") {
    assert.ok("type" in transport && transport.type === "array");
    assert.equal(transport.maxItems, full.maxItems);
    assert.match(
      transport.description,
      new RegExp(`Maximum: ${full.maxItems} items?\\.$`),
    );
    if (full.minItems > 0)
      assert.match(
        transport.description,
        new RegExp(`^At least ${full.minItems} items?\\.`),
      );
    assertTransportLimits(full.items, transport.items);
  } else if ("type" in full && full.type === "string") {
    assert.ok("type" in transport && transport.type === "string");
    assert.equal(
      transport.description,
      `${full.minLength}-${full.maxLength} characters, not blank.`,
    );
  }
}

test("Planner transport exposes every string and array limit", () => {
  assertTransportLimits(plannerAnswerSchema, plannerAnswerTransportSchema);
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
        id: { type: "string", description: "1-256 characters, not blank." },
        response: {
          type: "object",
          properties: {
            text: {
              type: "string",
              description: "1-4096 characters, not blank.",
            },
          },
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
    assert.partialDeepStrictEqual(parsePlannerAnswer(input, parseContext), {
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
      const parsed = parsePlannerAnswer(envelope(decision), hostContext);
      if (error) assert.partialDeepStrictEqual(parsed, { ok: false, error });
      else
        assert.deepEqual(parsed, {
          ok: true,
          answer: { ...context, ...decision },
        });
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
