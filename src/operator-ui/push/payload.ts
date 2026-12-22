import type { PlannerAnswerDigestRow } from "../../local-orchestrator/planner-answer-digest.ts";

const views = {
  decision: "decisions",
  failure: "problems",
  completion: "goals",
  "auth-renewal": "decisions",
  test: "goals",
} as const;

export type PushKind = keyof typeof views;
export type NotificationKind = Exclude<PushKind, "test" | "auth-renewal">;
export type PushPayload = ReturnType<typeof pushPayload>;

export function pushPayload(
  kind: PushKind,
  count: number,
  badgeCount?: number,
  oldestHours?: number,
  digestWithoutAge?: true,
  plannerAnswers?: readonly PlannerAnswerDigestRow[],
) {
  return {
    v: 1 as const,
    k: kind,
    n: kind === "test" ? 1 : Math.min(999, Math.max(1, Math.trunc(count) || 1)),
    t: views[kind],
    ...(badgeCount !== undefined &&
      Number.isSafeInteger(badgeCount) &&
      badgeCount >= 0 && { b: badgeCount }),
    ...(kind === "decision" &&
      oldestHours !== undefined &&
      Number.isSafeInteger(oldestHours) &&
      oldestHours >= 0 && { h: oldestHours }),
    ...(kind === "decision" && digestWithoutAge && { d: true as const }),
    ...(kind === "decision" &&
      (oldestHours !== undefined || digestWithoutAge) &&
      plannerAnswers?.length && {
        p: plannerAnswers.map(({ basis, answered, overturned, askHuman }) => ({
          basis,
          answered,
          overturned,
          askHuman,
        })),
      }),
  };
}

export function pushTopic(kind: PushKind) {
  return kind;
}
