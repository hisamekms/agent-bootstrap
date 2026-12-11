import {
  decisionAskCardMismatch,
  decisionAskCardSchema,
  type DecisionAskCard,
} from "./decision-ask-card.ts";
import {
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

const executorQuestionFields = {
  kind: enumField(
    "routine",
    "specification",
    "scope",
    "approval",
    "host-check",
    "secrets",
  ),
  target: stringField(256),
  evidence: stringField(1024),
  text: stringField(1024),
} as const;
const executorQuestionWithCard = {
  ...executorQuestionFields,
  card: decisionAskCardSchema,
};
const executorQuestionSchema = {
  ...objectField({ question: objectField(executorQuestionWithCard) }),
  maxJsonBytes: QUESTION_MAX_BYTES,
};
const storedExecutorQuestionSchema = {
  ...objectField({ question: objectField(executorQuestionWithCard, "card") }),
  maxJsonBytes: QUESTION_MAX_BYTES,
};

const plannerQuestionSchema = objectField({
  kind: enumField("answer", "escalate"),
  text: stringField(QUESTION_ANSWER_MAX_BYTES),
});
export const plannerQuestionTransportSchema = toTransportSchema(
  plannerQuestionSchema,
);

export type ExecutorQuestion = AnswerValue<
  typeof storedExecutorQuestionSchema
>["question"];
export type PlannerQuestionAnswer = AnswerValue<typeof plannerQuestionSchema>;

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

export function parsePlannerQuestionAnswer(value: unknown) {
  return matchesAnswer(plannerQuestionSchema, value) &&
    validQuestionAnswerText(value.text)
    ? value
    : undefined;
}

export function validQuestionAnswerText(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.trim().length > 0 &&
    Buffer.byteLength(text) <= QUESTION_ANSWER_MAX_BYTES
  );
}
