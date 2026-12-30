export const carrySourceUnverified = "carry-source-unverified";
export const reviewTierReasonsInvalid = "review-tier-reasons-invalid";

export const reviewTierReasonValues = [
  "project-human-only",
  "goal-auto-merge-off",
  "human-review-paths",
  "repository-control-paths",
  "protected-paths",
  "check-approval",
  "size-limit",
  "diff-unavailable",
  "rule-approval-void",
  "rebase-collision",
  "human-approval-not-carried",
  carrySourceUnverified,
  reviewTierReasonsInvalid,
  "ai-review-unavailable",
  "check-evidence-unavailable",
] as const;

export const REVIEW_TIER_REASON_LIMIT = reviewTierReasonValues.length;
export const REVIEW_TIER_PATH_LIMIT = 32;

export type ReviewTierReason = (typeof reviewTierReasonValues)[number];

const reviewTierReasons: ReadonlySet<unknown> = new Set(reviewTierReasonValues);

export function knownReviewTierReason(
  value: unknown,
): value is ReviewTierReason {
  return reviewTierReasons.has(value);
}

export function plainText(value: unknown): value is string {
  return (
    typeof value === "string" && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
  );
}
