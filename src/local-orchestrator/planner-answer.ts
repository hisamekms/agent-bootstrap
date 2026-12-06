import {
  arrayField,
  enumField,
  matchesAnswer,
  objectField,
  stringField,
  toTransportSchema,
} from "./policy-answer-schema.ts";
import type { AnswerValue } from "./policy-answer-schema.ts";

const id = stringField(256);
const text = stringField(4096);
const title = stringField(256);
const acceptance = arrayField(text, 32, 1);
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

export const plannerAnswerSchema = objectField({
  ...contextFields,
  decision: {
    anyOf: [
      objectField({
        kind: enumField("next"),
        tasks: arrayField(task, 16),
        remaining: arrayField(title, 64),
      }),
      objectField({
        kind: enumField("complete"),
        evidence: arrayField(evidence, 64, 1),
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
        tasks: arrayField(task, 16, 1),
        remaining: arrayField(title, 64),
      }),
    ],
  },
});

/** Pass this schema to `--json-schema`. The host parser always enforces the full bounds. */
export const plannerAnswerTransportSchema =
  toTransportSchema(plannerAnswerSchema);

type PlannerAnswerEnvelope = AnswerValue<typeof plannerAnswerSchema>;
/** The validated decision with its context fields available directly to callers. */
export type PlannerAnswer = Omit<PlannerAnswerEnvelope, "decision"> &
  PlannerAnswerEnvelope["decision"];
export type PacingAnswer = AnswerValue<typeof pacing>;
export type PlannerAnswerError =
  | "invalid-json"
  | "invalid-answer"
  | "duplicate-criterion"
  | "criterion-coverage";

/** Pass the pinned Goal's criterion IDs to check complete answers before host evidence verification. */
export function parsePlannerAnswer(
  input: unknown,
  expectedCriterionIds?: readonly string[],
):
  | { readonly ok: true; readonly answer: PlannerAnswer }
  | { readonly ok: false; readonly error: PlannerAnswerError } {
  let value = input;
  if (typeof input === "string") {
    // Bound the raw transport independently of the decoded field limits.
    if (Buffer.byteLength(input) > 1024 * 1024)
      return { ok: false, error: "invalid-answer" };
    try {
      value = JSON.parse(input);
    } catch {
      return { ok: false, error: "invalid-json" };
    }
  }
  if (!matchesAnswer(plannerAnswerSchema, value))
    return { ok: false, error: "invalid-answer" };
  const { decision, ...context } = value;
  if (decision.kind === "complete") {
    const covered = new Set(
      decision.evidence.map(({ criterionId }) => criterionId),
    );
    if (covered.size !== decision.evidence.length)
      return { ok: false, error: "duplicate-criterion" };
    if (expectedCriterionIds) {
      const expected = new Set(expectedCriterionIds);
      if (
        covered.size !== expected.size ||
        [...covered].some((id) => !expected.has(id))
      ) {
        return { ok: false, error: "criterion-coverage" };
      }
    }
  }
  return { ok: true, answer: { ...context, ...decision } };
}
