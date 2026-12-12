const minute = 60_000;

export const stallThresholdsMs = {
  plan: 30 * minute,
  implement: 120 * minute,
  check: 90 * minute,
  "ai-review": 60 * minute,
  "human-review": 60 * minute,
  "merge-queue": 120 * minute,
  review: 60 * minute,
  integration: 120 * minute,
} as const;

export type StallStage = keyof typeof stallThresholdsMs;
export type StallSettings = Partial<Record<StallStage, number>>;
