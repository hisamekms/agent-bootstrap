export const carrySourceUnverified = "carry-source-unverified";
export const reviewTierReasonsInvalid = "review-tier-reasons-invalid";

const reviewTierReasons: ReadonlySet<unknown> = new Set([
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
]);

export function knownReviewTierReason(value: unknown): value is string {
  return reviewTierReasons.has(value);
}
