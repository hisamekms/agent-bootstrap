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

/** Workplace labels for why the host left an action to the operator. */
export const CONCIERGE_REFUSAL_LABELS = {
  "operator-only-failure": "人が調べる失敗のため",
  "human-task": "人が登録・置き換えた Task のため",
  "replacement-limit": "Concierge がすでに 2 回続けて置き換えたため",
  "policy-loosening": "方針を緩めるため",
  "human-review-path": "人が確認するパスを含むため",
  "excluded-file": "説明が追加ファイルを除外しているように見えるため",
  "outside-goal-scope": "Goal の範囲の外のパスが要るため",
  "retry-note-or-beyond-limit": "指示付き、または上限を超える再試行のため",
  "withdraw-not-cleanup": "人の判断が必要な取り下げのため",
  "not-own-draft": "Concierge 自身の現在の案ではないため",
} as const satisfies Record<ConciergeRefusalReason, string>;

export function isConciergeRefusalReason(
  value: unknown,
): value is ConciergeRefusalReason {
  return CONCIERGE_REFUSAL_REASONS.some((reason) => reason === value);
}
