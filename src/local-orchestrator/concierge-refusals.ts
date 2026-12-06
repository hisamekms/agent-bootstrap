export const CONCIERGE_REFUSAL_REASONS = [
  "operator-only-failure",
  "human-task",
  "replacement-limit",
  "policy-loosening",
  "human-review-path",
  "excluded-file",
  "outside-goal-scope",
  "retry-note-or-beyond-limit",
  "withdraw-not-cleanup",
  "not-own-draft",
] as const;

export type ConciergeRefusalReason = (typeof CONCIERGE_REFUSAL_REASONS)[number];
