import { MAX_REVISIONS } from "../integration-journal.ts";

export const stages = [
  "plan",
  "implement",
  "check",
  "ai-review",
  "human-review",
  "merge-queue",
  "done",
  "withdrawn",
] as const;

export type Stage = (typeof stages)[number];

export type ConductorEvent =
  | {
      type:
        | "started"
        | "base-retry"
        | "candidate-pinned"
        | "candidate-rejected"
        | "check-passed"
        | "check-failed"
        | "check-infra"
        | "review-pass"
        | "review-revise"
        | "review-concern"
        | "operator-approve"
        | "operator-revise"
        | "operator-withdraw"
        | "operator-resume"
        | "pr-opened"
        | "pr-merged"
        | "pr-closed";
    }
  | { type: "actor-failed"; code: string; hardStop?: boolean }
  | { type: "interrupted"; restartImplementation?: boolean };

export interface ConductorDecision {
  stage: Stage;
  hold?: string;
  reason: string;
  roundTripDelta: 0 | 1;
}

type Rule = Pick<ConductorDecision, "stage"> &
  Partial<Pick<ConductorDecision, "hold" | "roundTripDelta">>;

const rules: Partial<
  Record<Stage, Partial<Record<ConductorEvent["type"], Rule>>>
> = {
  plan: { started: { stage: "implement" } },
  implement: {
    "candidate-pinned": { stage: "check" },
    "candidate-rejected": { stage: "implement", roundTripDelta: 1 },
  },
  check: {
    "check-passed": { stage: "ai-review" },
    "check-failed": { stage: "implement", roundTripDelta: 1 },
    "check-infra": { stage: "check", hold: "verification-infrastructure" },
  },
  "ai-review": {
    "review-pass": { stage: "human-review" },
    "review-revise": { stage: "implement", roundTripDelta: 1 },
    "review-concern": { stage: "ai-review", hold: "review-concern" },
  },
  "human-review": {
    "pr-opened": { stage: "human-review" },
    "operator-approve": { stage: "merge-queue" },
    "operator-revise": { stage: "implement", roundTripDelta: 1 },
  },
  "merge-queue": {
    "pr-merged": { stage: "done" },
    "pr-closed": { stage: "merge-queue", hold: "pr-closed" },
  },
};

export function decide(
  state: { stage: Stage; roundTrips: number; holdReason?: string | null },
  event: ConductorEvent,
  limits: { maxRetries: number },
): ConductorDecision {
  const { stage, roundTrips, holdReason } = state;
  const { type } = event;
  const invalid = () => new Error("invalid-transition");
  if (stage === "done" || stage === "withdrawn") throw invalid();
  if (type === "operator-withdraw")
    return { stage: "withdrawn", reason: type, roundTripDelta: 0 };
  if (type === "operator-resume") {
    if (!holdReason) throw invalid();
    return { stage, reason: type, roundTripDelta: 0 };
  }
  if (type === "base-retry") {
    if (stage !== "plan" || holdReason !== "base-unavailable") throw invalid();
    return { stage, reason: type, roundTripDelta: 0 };
  }
  if (holdReason) throw invalid();
  if (type === "interrupted") {
    if (stage === "human-review" || stage === "merge-queue") throw invalid();
    if (event.restartImplementation && stage === "plan") throw invalid();
    return {
      stage: event.restartImplementation ? "implement" : stage,
      reason: type,
      roundTripDelta: 0,
    };
  }
  const limit = Math.min(limits.maxRetries, MAX_REVISIONS);
  if (type === "actor-failed") {
    if (stage === "human-review" || stage === "merge-queue") throw invalid();
    if (
      !event.hardStop &&
      event.code === "path-violation" &&
      stage === "implement" &&
      roundTrips < limit
    )
      return decide(state, { type: "candidate-rejected" }, limits);
    return {
      stage,
      hold: event.code,
      reason: event.code,
      roundTripDelta: 0,
    };
  }
  const rule = rules[stage]?.[type];
  if (!rule) throw invalid();
  const roundTripDelta = rule.roundTripDelta ?? 0;
  const hold =
    roundTripDelta && roundTrips + roundTripDelta >= limit
      ? "round-trip-limit"
      : rule.hold;
  return {
    stage: rule.stage,
    reason: type,
    ...(hold && { hold }),
    roundTripDelta,
  };
}
