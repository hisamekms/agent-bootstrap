import {
  arrayField,
  enumField,
  objectField,
  stringField,
  type AnswerValue,
} from "./policy-answer-schema.ts";

const limits = {
  question: 30,
  options: 3,
  label: 20,
  outcome: 30,
  points: 3,
  point: 60,
  paths: 128,
  path: 1024,
};
const nullable = { type: "null" } as const;
const label = stringField(limits.label);
export const decisionAskCardSchema = objectField(
  {
    type: enumField("scope-add", "spec-choice", "executor-pick"),
    question: stringField(limits.question),
    options: arrayField(
      objectField({ label, outcome: stringField(limits.outcome) }),
      limits.options,
      1,
    ),
    recommended: { anyOf: [label, nullable] },
    points: arrayField(stringField(limits.point), limits.points),
    paths: {
      anyOf: [arrayField(stringField(limits.path), limits.paths, 1), nullable],
    },
  },
  "recommended",
  "paths",
);

export type DecisionAskCard = AnswerValue<typeof decisionAskCardSchema>;

export function decisionAskCardMismatch(
  card: DecisionAskCard,
  allowedTypes: readonly DecisionAskCard["type"][],
) {
  if (!allowedTypes.includes(card.type))
    return { field: "type", rule: "question-type-mismatch" };
  if (card.type === "scope-add" && !card.paths)
    return { field: "paths", rule: "scope-paths-required" };
  const singleLine = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
  const fields: [string, string][] = [
    ["question", card.question],
    ...card.options.flatMap<[string, string]>(({ label, outcome }, index) => [
      [`options[${index}].label`, label],
      [`options[${index}].outcome`, outcome],
    ]),
    ...card.points.map<[string, string]>((point, index) => [
      `points[${index}]`,
      point,
    ]),
    ...(card.paths ?? []).map<[string, string]>((path, index) => [
      `paths[${index}]`,
      path,
    ]),
  ];
  if (card.recommended != null) fields.push(["recommended", card.recommended]);
  for (const [field, value] of fields)
    if (singleLine.test(value)) return { field, rule: "not-single-line" };
  const labels = new Set(card.options.map(({ label }) => label));
  if (labels.size !== card.options.length)
    return { field: "options", rule: "duplicate-option-label" };
  if (card.recommended != null && !labels.has(card.recommended))
    return { field: "recommended", rule: "recommended-not-an-option" };
}

export const decisionAskCardPrompt = `Supply card with type, question, options, and points. Use a single line for question (up to ${limits.question} characters), and ask a yes/no or choice question. Give 1–${limits.options} options with distinct label (up to ${limits.label} characters) and outcome (what choosing it does, up to ${limits.outcome} characters). Include up to ${limits.points} deciding points (each up to ${limits.point} characters). Keep each label, outcome, and point on one line. Optional recommended must be an exact option label. For scope-add include paths, a nonempty list of up to ${limits.paths} paths to add (one path per item, up to ${limits.path} characters). Omit recommended and paths or use null when they do not apply.`;
