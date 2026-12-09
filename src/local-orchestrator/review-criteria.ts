import { terminalControlPattern } from "./display-text.ts";

export const REVIEW_ANSWER_LIMIT_BYTES = 16 * 1024;
export const LEGACY_REVIEW_ANSWER_LIMIT_BYTES = 4096;
const criterionIdLimit = 40;
const criterionLimit = 32;
// The stored assessment adds the host's assignment flag to each item.
export const REVIEW_ASSESSMENT_LIMIT_BYTES =
  REVIEW_ANSWER_LIMIT_BYTES + criterionLimit * ',"assigned":false'.length;
const evidenceLimit = 300;
const criterionIdPattern = /^criterion-[0-9]+(?:-[0-9]+)*$/;
const outcomes = ["met", "unmet", "unclear"] as const;

type Criterion = {
  id: string;
  outcome: (typeof outcomes)[number];
  evidence: string;
};
export type AssessedCriterion = Criterion & { assigned: boolean };

export const reviewCriteriaSchema = {
  type: "array",
  maxItems: criterionLimit,
  items: {
    type: "object",
    properties: {
      id: {
        type: "string",
        pattern: criterionIdPattern.source,
        maxLength: criterionIdLimit,
      },
      outcome: { type: "string", enum: outcomes },
      evidence: { type: "string", maxLength: evidenceLimit },
    },
    required: ["id", "outcome", "evidence"],
    additionalProperties: false,
  },
} as const;

export function assignedReviewCriteria(
  criteria: readonly { id: string }[],
  acceptance: readonly string[],
): string[] {
  const text = acceptance.join("\n").replace(/\p{Cf}/gu, "");
  return criteria
    .map(({ id }) => id)
    .filter(
      (id) =>
        criterionIdPattern.test(id) &&
        new RegExp(`(?<![\\p{L}\\p{N}_-])${id}(?![0-9]|-[0-9])`, "u").test(
          text,
        ),
    );
}

export function validReviewCriterionIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= criterionLimit &&
    new Set(value).size === value.length &&
    value.every(
      (id) =>
        typeof id === "string" &&
        id.length <= criterionIdLimit &&
        criterionIdPattern.test(id),
    )
  );
}

export function validReviewCriteria(value: unknown): value is Criterion[] {
  return (
    Array.isArray(value) &&
    value.length <= criterionLimit &&
    value.every(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        Object.keys(item).length === 3 &&
        outcomes.includes(item.outcome) &&
        typeof item.evidence === "string" &&
        item.evidence.isWellFormed() &&
        Buffer.byteLength(item.evidence) <= evidenceLimit,
    ) &&
    validReviewCriterionIds(value.map(({ id }) => id))
  );
}

export function cleanCriterionEvidence(evidence: string): string {
  return evidence
    .replace(terminalControlPattern(), (character) =>
      /[\t\r\n\v\f\u0085\p{Zl}\p{Zp}]/u.test(character) ? " " : "",
    )
    .trim();
}

function utf8Prefix(text: string, budget: number): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    Buffer.from(text).subarray(0, budget),
    { stream: true },
  );
}

export function criterionRevisionNotes(
  unmet: readonly AssessedCriterion[],
  notes: string | undefined,
  budget: number,
): string {
  const prefixes = unmet.map(({ id }) => `${id} unmet: `);
  // The ID and entry limits leave room for every prefix and some original notes.
  const available =
    budget - Buffer.byteLength(prefixes.join("\n")) - Number(!!notes);
  const reserved = notes ? Math.min(Buffer.byteLength(notes), 256) : 0;
  const perCriterion = Math.floor((available - reserved) / unmet.length);
  const findings = unmet
    .map(
      ({ evidence }, index) =>
        prefixes[index] + utf8Prefix(evidence, perCriterion),
    )
    .join("\n");
  return notes
    ? `${findings}\n${utf8Prefix(notes, budget - Buffer.byteLength(findings) - 1)}`
    : findings;
}
