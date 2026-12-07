import {
  enumField,
  matchesAnswer,
  objectField,
  stringField,
  toTransportSchema,
  type AnswerValue,
} from "./policy-answer-schema.ts";

export const QUESTION_MAX_BYTES = 2048;
export const QUESTION_ANSWER_MAX_BYTES = 2048;

const executorQuestionSchema = {
  ...objectField({
    question: objectField({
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
    }),
  }),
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
  typeof executorQuestionSchema
>["question"];
export type PlannerQuestionAnswer = AnswerValue<typeof plannerQuestionSchema>;

export function parseExecutorQuestion(value: unknown) {
  const file = { question: value };
  return matchesAnswer(executorQuestionSchema, file)
    ? file.question
    : undefined;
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
