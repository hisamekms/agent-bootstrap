import { terminalControlPattern } from "./display-text.ts";
import {
  arrayField,
  enumField,
  objectField,
  stringField,
  toTransportSchema,
} from "./policy-answer-schema.ts";

export const REVIEW_ANSWER_LIMIT_BYTES = 16 * 1024;
export const LEGACY_REVIEW_ANSWER_LIMIT_BYTES = 4096;
export const reviewCorrectionWindowDays = 7;
export const reviewAnswerRejections = [
  "missing-answer",
  "missing-structured-output",
  "structured-output-exhausted",
  "not-utf8",
  "not-json",
  "extra-keys",
  "bad-review",
  "bad-notes",
  "notes-too-long",
  "answer-too-long",
  "bad-criteria",
] as const;

export type ReviewAnswerRejection = (typeof reviewAnswerRejections)[number];
export type ReviewVerdict = "pass" | "revise";
export const reviewCorrectionRejections = [
  "verdict-changed",
  "unrecognized-verdict",
  "unmet-removed",
] as const;
export type ReviewAnswerEvidence =
  | {
      readonly attempt: 1 | 2;
      readonly result: "invalid";
      readonly reason: ReviewAnswerRejection;
      readonly answerBytes: number;
      readonly verdict?: ReviewVerdict;
    }
  | {
      readonly attempt: 2;
      readonly result: "unavailable";
      readonly retryRun?: string;
    }
  | {
      readonly attempt: 2;
      readonly result: "rejected";
      readonly reason: (typeof reviewCorrectionRejections)[number];
      readonly retryRun: string;
    }
  | {
      readonly attempt: 2;
      readonly result:
        "requested" | "accepted" | "accepted-unknown-verdict" | "failed";
      readonly retryRun: string;
    };

const criterionIdLimit = 40;
const criterionLimit = 32;
// The stored assessment adds the host's assignment flag to each item.
export const REVIEW_ASSESSMENT_LIMIT_BYTES =
  REVIEW_ANSWER_LIMIT_BYTES + criterionLimit * ',"assigned":false'.length;
const evidenceLimit = 300;
export const criterionIdPattern = /^criterion-[0-9]+(?:-[0-9]+)*$/;
const outcomes = ["met", "unmet", "unclear"] as const;

type Criterion = {
  id: string;
  outcome: (typeof outcomes)[number];
  evidence: string;
};
export type AssessedCriterion = Criterion & { assigned: boolean };

const reviewCriteriaSchema = arrayField(
  objectField({
    id: {
      ...stringField(criterionIdLimit, criterionIdPattern.source),
      description: `Use the Goal criterion ID, for example criterion-2 or criterion-2-1. Maximum: ${criterionIdLimit} characters.`,
    },
    outcome: enumField(...outcomes),
    evidence: {
      type: "string",
      minLength: 0,
      maxLength: evidenceLimit,
      pattern: "",
      description: `Short evidence, at most ${evidenceLimit} UTF-8 bytes (about 100 Japanese characters).`,
    },
  }),
  criterionLimit,
);

export const reviewCriteriaTransportSchema = toTransportSchema(
  objectField({ criteria: reviewCriteriaSchema }),
).properties.criteria!;

function normalizeCriterionId(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u2010-\u2015\u2212\uFE63\uFF0D]/gu, "-")
    .toLowerCase();
}

export function assignedReviewCriteria(
  criteria: readonly { id: string }[],
  acceptance: readonly string[],
): string[] {
  const text = normalizeCriterionId(
    acceptance.join("\n").replace(/\p{Cf}/gu, ""),
  );
  return criteria
    .map(({ id }) => id)
    .filter(
      (id) =>
        criterionIdPattern.test(id) &&
        new RegExp(
          `(?<![\\p{L}\\p{N}_-])${normalizeCriterionId(id)}(?![0-9]|-[0-9])`,
          "u",
        ).test(text),
    );
}

function validReviewCriterionId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length <= criterionIdLimit &&
    criterionIdPattern.test(id)
  );
}

/** Extract only the facts needed to prevent a correction from losing a finding. */
export function reviewAnswerFacts(value: unknown) {
  const answer = reviewObject(value) ?? {};
  const { review, criteria } = answer;
  const verdict: ReviewVerdict | undefined =
    review === "pass" || review === "revise" ? review : undefined;
  const findings: {
    id: string | null;
    outcome: "unmet" | "unclear" | "unknown";
  }[] = [];
  if (Object.hasOwn(answer, "criteria")) {
    const entries: unknown[] = Array.isArray(criteria) ? criteria : [null];
    for (const entry of entries) {
      const item = reviewObject(entry);
      if (!item) {
        findings.push({ id: null, outcome: "unknown" });
        continue;
      }
      if (item.outcome === "met") continue;
      const id =
        typeof item.id === "string" ? normalizeCriterionId(item.id) : null;
      const { outcome } = item;
      findings.push({
        id: validReviewCriterionId(id) ? id : null,
        outcome:
          outcome === "unmet" || outcome === "unclear" ? outcome : "unknown",
      });
    }
  }
  return {
    verdict,
    unrecognizedVerdict:
      hasUnrecognizedVerdict(value) ||
      readsAsRevise(value) ||
      (Array.isArray(value) && value.some(readsAsRevise)),
    findings,
  };
}

function reviewObject(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function hasUnrecognizedVerdict(value: unknown): boolean {
  // Walk parsed JSON iteratively so nesting cannot exhaust the call stack.
  const pending = [value];
  while (pending.length) {
    const entry = pending.pop();
    if (Array.isArray(entry)) {
      for (const item of entry) pending.push(item);
    } else {
      for (const [key, field] of Object.entries(reviewObject(entry) ?? {})) {
        const name = key.toLowerCase();
        if (
          (name === "review" || name === "verdict") &&
          field !== "pass" &&
          !(entry === value && key === "review" && field === "revise")
        )
          return true;
        if (field !== null && typeof field === "object") pending.push(field);
      }
    }
  }
  return false;
}

function readsAsRevise(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "revise";
}

/** Recover a negative first field from a clipped object, never infer a pass. */
export function incompleteReviewAnswerFacts(text: string) {
  const match =
    /^[ \t\r\n]*\{[ \t\r\n]*"review"[ \t\r\n]*:[ \t\r\n]*"revise"[ \t\r\n]*[,}]/.test(
      text,
    );
  return reviewAnswerFacts(match ? { review: "revise" } : undefined);
}

export function validReviewCriterionIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= criterionLimit &&
    new Set(value).size === value.length &&
    value.every(validReviewCriterionId)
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
        Object.hasOwn(item, "id") &&
        Object.hasOwn(item, "outcome") &&
        Object.hasOwn(item, "evidence") &&
        typeof item.id === "string" &&
        validReviewCriterionId(normalizeCriterionId(item.id)) &&
        outcomes.includes(item.outcome) &&
        typeof item.evidence === "string" &&
        item.evidence.isWellFormed(),
    )
  );
}

export function assessReviewCriteria(
  criteria: readonly Criterion[],
  assignedIds: readonly string[],
): AssessedCriterion[] {
  const assigned = new Map(
    assignedIds.map((id) => [normalizeCriterionId(id), id]),
  );
  const assessments = new Map<string, AssessedCriterion>();
  for (const { id, outcome, evidence } of criteria) {
    const normalized = normalizeCriterionId(id);
    const previous = assessments.get(normalized);
    if (!previous || (outcome === "unmet" && previous.outcome !== "unmet")) {
      assessments.set(normalized, {
        id: assigned.get(normalized) ?? normalized,
        outcome,
        evidence: utf8Prefix(cleanCriterionEvidence(evidence), evidenceLimit),
        assigned: assigned.has(normalized),
      });
    }
  }
  return [...assessments.values()];
}

function cleanCriterionEvidence(evidence: string): string {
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
