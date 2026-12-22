import {
  decisionAskCardMismatch,
  decisionAskCardSchema,
  type DecisionAskCard,
} from "./decision-ask-card.ts";
import {
  arrayField,
  enumField,
  explainMismatch,
  matchesAnswer,
  objectField,
  stringField,
  toTransportSchema,
  type AnswerValue,
} from "./policy-answer-schema.ts";

export const QUESTION_MAX_BYTES = 2048;
export const QUESTION_ANSWER_MAX_BYTES = 2048;

export const plannerQuestionBases = [
  "repo-doc",
  "existing-behavior",
  "acceptance-criteria",
  "implementation-means",
  "goal-note",
] as const;
export type PlannerQuestionBasis = (typeof plannerQuestionBases)[number];
export const plannerQuestionGroundingFields = {
  basis: enumField(...plannerQuestionBases),
  citations: arrayField(stringField(512), 8, 1),
} as const;

const executorQuestionFields = {
  kind: enumField(
    "routine",
    "specification",
    "scope",
    "approval",
    "host-check",
    "secrets",
  ),
  basis: plannerQuestionGroundingFields.basis,
  target: stringField(256),
  evidence: stringField(1024),
  text: stringField(1024),
} as const;
const executorQuestionWithCard = {
  ...executorQuestionFields,
  card: decisionAskCardSchema,
};
const executorQuestionSchema = {
  ...objectField({ question: objectField(executorQuestionWithCard, "basis") }),
  maxJsonBytes: QUESTION_MAX_BYTES,
};
const storedExecutorQuestionSchema = {
  ...objectField({
    question: objectField(executorQuestionWithCard, "card", "basis"),
  }),
  maxJsonBytes: QUESTION_MAX_BYTES,
};

const plannerClarificationSchema = objectField({
  kind: enumField("answer"),
  text: stringField(QUESTION_ANSWER_MAX_BYTES),
});
export const plannerClarificationTransportSchema = toTransportSchema(
  plannerClarificationSchema,
);

const plannerGroundingSchema = objectField(plannerQuestionGroundingFields);
export type PlannerQuestionGrounding = AnswerValue<
  typeof plannerGroundingSchema
>;

const nullable = { type: "null" } as const;
const plannerQuestionSchema = objectField(
  {
    kind: enumField("answer", "escalate"),
    text: stringField(QUESTION_ANSWER_MAX_BYTES),
    basis: { anyOf: [plannerQuestionGroundingFields.basis, nullable] },
    citations: { anyOf: [plannerQuestionGroundingFields.citations, nullable] },
  },
  "basis",
  "citations",
);
export const plannerQuestionTransportSchema = toTransportSchema(
  plannerQuestionSchema,
);
export const plannerQuestionStrictTransportSchema = toTransportSchema(
  plannerQuestionSchema,
  "null",
);

export type ExecutorQuestion = AnswerValue<
  typeof storedExecutorQuestionSchema
>["question"];
type PlannerQuestionAnswer =
  | ({ kind: "answer"; text: string } & PlannerQuestionGrounding)
  | { kind: "escalate"; text: string };

const executorCardType = {
  routine: "executor-pick",
  specification: "spec-choice",
  scope: "scope-add",
  approval: "executor-pick",
  "host-check": "executor-pick",
  secrets: "executor-pick",
} satisfies Record<ExecutorQuestion["kind"], DecisionAskCard["type"]>;

export function parseExecutorQuestion(value: unknown) {
  const file = { question: value };
  return matchesAnswer(storedExecutorQuestionSchema, file) &&
    (!file.question.card ||
      !decisionAskCardMismatch(file.question.card, [
        executorCardType[file.question.kind],
      ]))
    ? file.question
    : undefined;
}

export type ExecutorQuestionRejection = { field: string; rule: string };

export function validateExecutorQuestion(
  value: { question: unknown },
  bytes: number,
):
  | { question: ExecutorQuestion; rejection?: undefined }
  | { question?: ExecutorQuestion; rejection: ExecutorQuestionRejection } {
  if (bytes > QUESTION_MAX_BYTES)
    return { rejection: { field: "question", rule: "too-large" } };
  const mismatch = explainMismatch(executorQuestionSchema, value);
  if (!mismatch) {
    const { question } = value as AnswerValue<typeof executorQuestionSchema>;
    const rejection = decisionAskCardMismatch(question.card, [
      executorCardType[question.kind],
    ]);
    return rejection
      ? {
          question: withoutCard(question),
          rejection: {
            ...rejection,
            field: `question.card.${rejection.field}`,
          },
        }
      : { question };
  }
  // A bounded, correctly framed question may still have usable prose.
  const question =
    Object.keys(value).length === 1 &&
    value.question &&
    typeof value.question === "object" &&
    !Array.isArray(value.question)
      ? parseExecutorQuestion(withoutCard(value.question))
      : undefined;
  return {
    ...(question && { question }),
    rejection: { field: mismatch.path || "question", rule: mismatch.rule },
  };
}

function withoutCard<T extends object>(question: T) {
  const { card: _card, ...legacy } = question as T & { card?: unknown };
  return legacy;
}

export function parsePlannerQuestionAnswer(
  value: unknown,
): PlannerQuestionAnswer | undefined {
  if (
    !matchesAnswer(plannerQuestionSchema, value) ||
    !validQuestionAnswerText(value.text)
  )
    return;
  const { kind, text, basis, citations } = value;
  // Preserve room for the host's metadata in the 4 KiB question event.
  if (Buffer.byteLength(JSON.stringify(text)) > 3072) return;
  if (kind === "escalate")
    return basis == null && citations == null ? { kind, text } : undefined;
  if (
    !basis ||
    !citations ||
    new Set(citations).size !== citations.length ||
    citations.some(
      (citation) =>
        citation !== citation.trim() ||
        Buffer.byteLength(citation) > 512 ||
        /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(citation),
    )
  )
    return;
  return { kind, text, basis, citations };
}

export function parsePlannerClarification(value: unknown) {
  return matchesAnswer(plannerClarificationSchema, value) &&
    validQuestionAnswerText(value.text)
    ? value.text
    : undefined;
}

export function validQuestionAnswerText(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.trim().length > 0 &&
    Buffer.byteLength(text) <= QUESTION_ANSWER_MAX_BYTES
  );
}
