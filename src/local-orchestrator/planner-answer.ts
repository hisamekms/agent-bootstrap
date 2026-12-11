import { criterionIdPattern } from "./review-criteria.ts";
import {
  decisionAskCardMismatch,
  decisionAskCardSchema,
} from "./decision-ask-card.ts";
import {
  arrayField,
  containsCredential,
  enumField,
  explainMismatch,
  matchesAnswer,
  objectField,
  stringField,
  toTransportSchema,
} from "./policy-answer-schema.ts";
import type { AnswerValue } from "./policy-answer-schema.ts";

export const PLANNER_ANSWER_LIMITS = {
  rawBytes: 1024 * 1024,
  idCharacters: 256,
  titleCharacters: 256,
  textCharacters: 4096,
  tasks: 16,
  remaining: 64,
  acceptance: 32,
  ask: {
    questionCharacters: 1024,
    labelCharacters: 64,
    optionTextCharacters: 512,
    reasonCharacters: 1024,
    minOptions: 2,
    maxOptions: decisionAskCardSchema.properties.options.maxItems,
    criterionIds: 32,
    jsonBytes: 65536,
  },
} as const;

const id = stringField(PLANNER_ANSWER_LIMITS.idCharacters);
const text = stringField(PLANNER_ANSWER_LIMITS.textCharacters);
const title = stringField(PLANNER_ANSWER_LIMITS.titleCharacters);
const acceptance = arrayField(text, PLANNER_ANSWER_LIMITS.acceptance, 1);
const contextFields = {
  readNoteVersion: {
    type: "integer",
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
  },
  triggerEventId: id,
} as const;

const pacing = {
  anyOf: [
    objectField({ kind: enumField("start") }),
    objectField({ kind: enumField("wait"), goalId: id, taskId: id }),
    objectField({ kind: enumField("start-with-caution"), note: text }),
  ],
} as const;

const task = objectField({
  title,
  description: text,
  acceptance,
  predictedPaths: arrayField(stringField(1024), 128),
  pacing,
  overlap: enumField("high", "mid", "low"),
  impact: text,
  adoptedHandoffIds: arrayField(id, 32),
  rationale: text,
});

const evidence = objectField({
  criterionId: id,
  refs: arrayField(
    objectField({
      kind: enumField("merged-pr", "check-run", "human-decision"),
      id,
    }),
    32,
    1,
  ),
});

const nullable = { type: "null" } as const;
const askLimits = PLANNER_ANSWER_LIMITS.ask;
const optionLabel = stringField(askLimits.labelCharacters);
const plannerAskFields = {
  question: stringField(askLimits.questionCharacters),
  options: arrayField(
    objectField({
      label: optionLabel,
      text: stringField(askLimits.optionTextCharacters),
    }),
    askLimits.maxOptions,
    askLimits.minOptions,
  ),
  recommended: {
    anyOf: [
      objectField({
        label: optionLabel,
        reason: stringField(askLimits.reasonCharacters),
      }),
      nullable,
    ],
  },
  criterionIds: arrayField(id, askLimits.criterionIds),
} as const;
const plannerAskWithCard = {
  ...plannerAskFields,
  card: decisionAskCardSchema,
};
// Stored asks could have four options before the card was introduced.
export const plannerStructuredAskSchema = {
  ...objectField(
    {
      ...plannerAskWithCard,
      options: { ...plannerAskFields.options, maxItems: 4 },
    },
    "card",
  ),
  maxJsonBytes: askLimits.jsonBytes,
} as const;
const livePlannerAskSchema = {
  ...objectField(plannerAskWithCard),
  maxJsonBytes: askLimits.jsonBytes,
} as const;
export type PlannerStructuredAsk = AnswerValue<
  typeof plannerStructuredAskSchema
>;

type AskMismatch = { field?: string; rule: string };

export function decisionTokens(text: string) {
  return new Set(text.split(/[^a-zA-Z0-9_-]+/));
}

export function plannerStructuredAskMismatch(
  ask: PlannerStructuredAsk,
  criterionIds?: readonly string[],
): AskMismatch | undefined {
  if (ask.card) {
    const mismatch = decisionAskCardMismatch(ask.card, [
      "scope-add",
      "spec-choice",
    ]);
    if (mismatch) return { ...mismatch, field: `card.${mismatch.field}` };
  }
  // Labels and IDs are single-line. Prose may break lines. Neither may carry
  // format or bidi controls that could disguise host-authored text.
  const singleLine = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
  const prose = /[\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|(?![\n\t])\p{Cc}/u;
  const fields: [string, string, RegExp][] = [
    ["question", ask.question, prose],
    ...ask.options.flatMap(({ label, text }, index) => [
      [`options[${index}].label`, label, singleLine] as [
        string,
        string,
        RegExp,
      ],
      [`options[${index}].text`, text, prose] as [string, string, RegExp],
    ]),
    ...(ask.recommended
      ? ([
          ["recommended.label", ask.recommended.label, singleLine],
          ["recommended.reason", ask.recommended.reason, prose],
        ] as [string, string, RegExp][])
      : []),
  ];
  for (const [field, value, forbidden] of fields)
    if (forbidden.test(value)) return { field, rule: "control-character" };
  const invalidId = ask.criterionIds.findIndex((id) => singleLine.test(id));
  if (invalidId !== -1)
    return { field: `criterionIds[${invalidId}]`, rule: "control-character" };
  const labels = new Set(ask.options.map(({ label }) => label));
  if (labels.size !== ask.options.length)
    return { field: "options", rule: "duplicate-option-label" };
  if (new Set(ask.criterionIds).size !== ask.criterionIds.length)
    return { field: "criterionIds", rule: "duplicate-criterion" };
  if (criterionIds && ask.criterionIds.some((id) => !criterionIds.includes(id)))
    return { field: "criterionIds", rule: "unknown-criterion" };
  for (const [field, value] of fields)
    for (const token of decisionTokens(value))
      if (
        (criterionIdPattern.test(token) || criterionIds?.includes(token)) &&
        !ask.criterionIds.includes(token)
      )
        return { field, rule: "foreign-criterion" };
  if (ask.recommended && !labels.has(ask.recommended.label))
    return { field: "recommended.label", rule: "recommended-not-an-option" };
  if (ask.card) {
    if (
      ask.card.options.length !== labels.size ||
      ask.card.options.some(({ label }) => !labels.has(label))
    )
      return { field: "card.options", rule: "option-labels-mismatch" };
    if ((ask.card.recommended ?? null) !== (ask.recommended?.label ?? null))
      return { field: "card.recommended", rule: "recommendation-mismatch" };
  }
}

export const plannerAnswerSchema = objectField({
  ...contextFields,
  decision: {
    anyOf: [
      objectField({
        kind: enumField("next"),
        tasks: arrayField(task, PLANNER_ANSWER_LIMITS.tasks),
        remaining: arrayField(title, PLANNER_ANSWER_LIMITS.remaining),
      }),
      objectField({
        kind: enumField("complete"),
        evidence: arrayField(evidence, 64, 1),
      }),
      objectField({
        kind: enumField("propose-decision"),
        text,
        ask: { anyOf: [livePlannerAskSchema, nullable] },
      }),
      objectField({ kind: enumField("answer"), questionId: id, answer: text }),
      objectField({
        kind: enumField("escalate"),
        questionId: id,
        reason: text,
      }),
      objectField({
        kind: enumField("withdraw-and-next"),
        taskId: id,
        tasks: arrayField(task, PLANNER_ANSWER_LIMITS.tasks, 1),
        remaining: arrayField(title, PLANNER_ANSWER_LIMITS.remaining),
      }),
    ],
  },
});

/** Pass this schema to `--json-schema`. The host parser always enforces the full bounds. */
export const plannerAnswerTransportSchema =
  toTransportSchema(plannerAnswerSchema);
/**
 * Pass this schema to strict output schemas such as Codex `--output-schema`,
 * which require every property. Nullable fields accept an explicit null.
 */
export const plannerAnswerStrictTransportSchema = toTransportSchema(
  plannerAnswerSchema,
  "null",
);

type PlannerAnswerEnvelope = AnswerValue<typeof plannerAnswerSchema>;
/** The validated decision with its context fields available directly to callers. */
export type PlannerAnswer = Omit<PlannerAnswerEnvelope, "decision"> &
  (
    | Exclude<PlannerAnswerEnvelope["decision"], { kind: "propose-decision" }>
    | {
        readonly kind: "propose-decision";
        readonly text: string;
        readonly ask: PlannerStructuredAsk | null;
      }
  );
export type PacingAnswer = AnswerValue<typeof pacing>;
export type PlannerAnswerError =
  | "invalid-json"
  | "invalid-answer"
  | "duplicate-criterion"
  | "criterion-coverage"
  | "unavailable-handoff"
  | "already-adopted-handoff"
  | "duplicate-handoff"
  | "credential-leak";

export interface PlannerAnswerContext {
  /**
   * Host credential screen (recommended). It runs on the raw text before the
   * size check and parse, then on every decoded string; a hit is reported as
   * `credential-leak` without the matching text.
   */
  readonly scan?: (text: string) => boolean;
  readonly criterionIds: readonly string[];
  readonly handoffs: {
    readonly available: readonly string[];
    readonly alreadyAdopted: readonly string[];
  };
}

/** Check the answer against the host's pinned Goal criteria and handoff state. */
export function parsePlannerAnswer(
  input: unknown,
  context: PlannerAnswerContext,
):
  | { readonly ok: true; readonly answer: PlannerAnswer }
  | {
      readonly ok: false;
      readonly error: PlannerAnswerError;
      readonly field?: string;
      readonly rule?: string;
      readonly fallback?: Extract<PlannerAnswer, { kind: "propose-decision" }>;
    } {
  const { scan } = context;
  let value = input;
  if (typeof input === "string") {
    if (scan?.(input)) return { ok: false, error: "credential-leak" };
    // Bound the raw transport independently of the decoded field limits.
    if (Buffer.byteLength(input) > PLANNER_ANSWER_LIMITS.rawBytes)
      return { ok: false, error: "invalid-answer" };
    try {
      value = JSON.parse(input);
    } catch {
      return { ok: false, error: "invalid-json" };
    }
  }
  if (scan && containsCredential(value, scan))
    return { ok: false, error: "credential-leak" };
  let ask: unknown = null;
  if (value && typeof value === "object") {
    const decision = Object.getOwnPropertyDescriptor(value, "decision");
    if (
      decision?.enumerable &&
      "value" in decision &&
      decision.value &&
      typeof decision.value === "object" &&
      !Array.isArray(decision.value) &&
      Object.getOwnPropertyDescriptor(decision.value, "kind")?.value ===
        "propose-decision"
    ) {
      // Keep unrelated properties intact so validation still rejects extras and
      // accessors. Model-supplied getters are never invoked.
      const descriptors = Object.getOwnPropertyDescriptors(decision.value);
      const askField = descriptors.ask;
      if (askField) ask = askField.enumerable ? askField.value : undefined;
      descriptors.ask = { value: null, enumerable: true };
      value = Object.create(Object.getPrototypeOf(value), {
        ...Object.getOwnPropertyDescriptors(value),
        decision: {
          ...decision,
          value: Object.create(
            Object.getPrototypeOf(decision.value),
            descriptors,
          ),
        },
      });
    }
  }
  const mismatch = explainMismatch(plannerAnswerSchema, value);
  if (mismatch)
    return {
      ok: false,
      error: "invalid-answer",
      field: mismatch.path,
      rule: mismatch.rule,
    };
  const { decision, ...metadata } = value as PlannerAnswerEnvelope;
  if (decision.kind === "propose-decision") {
    // Transport schemas express a nullable field by omission.
    if (
      ask &&
      typeof ask === "object" &&
      !Array.isArray(ask) &&
      !Object.hasOwn(ask, "recommended")
    )
      ask = Object.create(Object.getPrototypeOf(ask), {
        ...Object.getOwnPropertyDescriptors(ask),
        recommended: { value: null, enumerable: true },
      });
    const schemaMismatch = explainMismatch(livePlannerAskSchema, ask);
    const askRejection = schemaMismatch
      ? {
          field: schemaMismatch.path || "ask",
          rule: schemaMismatch.rule,
        }
      : plannerStructuredAskMismatch(
          ask as PlannerStructuredAsk,
          context.criterionIds,
        );
    if (askRejection) {
      let fallback: PlannerStructuredAsk | null = null;
      if (ask && typeof ask === "object" && !Array.isArray(ask)) {
        const descriptors = Object.getOwnPropertyDescriptors(ask);
        delete descriptors.card;
        const legacy: unknown = Object.create(
          Object.getPrototypeOf(ask),
          descriptors,
        );
        if (
          matchesAnswer(plannerStructuredAskSchema, legacy) &&
          !plannerStructuredAskMismatch(legacy, context.criterionIds)
        )
          fallback = legacy;
      }
      return {
        ok: false,
        error: "invalid-answer",
        ...askRejection,
        fallback: { ...metadata, ...decision, ask: fallback },
      };
    }
    return {
      ok: true,
      answer: { ...metadata, ...decision, ask: ask as PlannerStructuredAsk },
    };
  }
  if (decision.kind === "complete") {
    const covered = new Set(
      decision.evidence.map(({ criterionId }) => criterionId),
    );
    if (covered.size !== decision.evidence.length)
      return { ok: false, error: "duplicate-criterion" };
    const expected = new Set(context.criterionIds);
    if (
      covered.size !== expected.size ||
      [...covered].some((id) => !expected.has(id))
    ) {
      return { ok: false, error: "criterion-coverage" };
    }
  }
  if (decision.kind === "next" || decision.kind === "withdraw-and-next") {
    const available = new Set(context.handoffs.available);
    const alreadyAdopted = new Set(context.handoffs.alreadyAdopted);
    const adopted = new Set<string>();
    for (const { adoptedHandoffIds } of decision.tasks) {
      for (const id of adoptedHandoffIds) {
        if (alreadyAdopted.has(id))
          return { ok: false, error: "already-adopted-handoff" };
        if (!available.has(id))
          return { ok: false, error: "unavailable-handoff" };
        if (adopted.has(id)) return { ok: false, error: "duplicate-handoff" };
        adopted.add(id);
      }
    }
  }
  return { ok: true, answer: { ...metadata, ...decision } };
}
