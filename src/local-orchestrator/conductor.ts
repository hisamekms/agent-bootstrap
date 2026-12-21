import { MAX_REVISIONS } from "../integration-journal.ts";
import { classifyStop } from "./stop-reasons.ts";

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

export function classifyConductorHold(
  hold: string | null,
  stage: Stage,
  from: Stage | null,
  now: number,
) {
  if (hold) return classifyStop({ code: hold }, now);
  if (stage === "human-review" && from !== stage)
    return classifyStop({ code: "human-review" }, now);
  return null;
}

export type ConductorEvent =
  | {
      type:
        | "started"
        | "base-retry"
        | "checkpoint-saved"
        | "candidate-pinned"
        | "candidate-rejected"
        | "check-approved"
        | "check-retry"
        | "check-passed"
        | "check-failed"
        | "check-infra"
        | "review-pass"
        | "review-revise"
        | "review-concern"
        | "rule-approve"
        | "approval-void"
        | "operator-approve"
        | "operator-revise"
        | "operator-withdraw"
        | "operator-resume"
        | "pr-opened"
        | "pr-merged"
        | "pr-closed";
    }
  | { type: "actor-failed"; code: string }
  | {
      type: "interrupted";
      restartImplementation?: boolean;
      limitReached?: boolean;
    };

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
    "checkpoint-saved": { stage: "implement" },
    "candidate-pinned": { stage: "check" },
    "candidate-rejected": { stage: "implement", roundTripDelta: 1 },
  },
  check: {
    "check-approved": { stage: "check" },
    "check-retry": { stage: "check" },
    "check-passed": { stage: "ai-review" },
    "check-failed": { stage: "implement", roundTripDelta: 1 },
    "check-infra": { stage: "check", hold: "verification-infrastructure" },
  },
  "ai-review": {
    "rule-approve": { stage: "merge-queue" },
    "review-pass": { stage: "human-review" },
    "review-revise": { stage: "implement", roundTripDelta: 1 },
    "review-concern": {
      stage: "ai-review",
      hold: "review-concern",
      roundTripDelta: 1,
    },
  },
  "human-review": {
    "pr-opened": { stage: "human-review" },
    "operator-approve": { stage: "merge-queue" },
    "rule-approve": { stage: "merge-queue" },
    "operator-revise": { stage: "implement", roundTripDelta: 1 },
  },
  "merge-queue": {
    "approval-void": { stage: "human-review" },
    "operator-revise": { stage: "implement", roundTripDelta: 1 },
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
  if (type === "interrupted") {
    if (holdReason)
      return { stage, hold: holdReason, reason: type, roundTripDelta: 0 };
    if (stage === "human-review" || stage === "merge-queue") throw invalid();
    if (event.restartImplementation && stage === "plan") throw invalid();
    if (event.limitReached)
      return {
        stage,
        hold: "interrupted-limit",
        reason: type,
        roundTripDelta: 0,
      };
    return {
      stage: event.restartImplementation ? "implement" : stage,
      reason: type,
      roundTripDelta: 0,
    };
  }
  if (holdReason) throw invalid();
  const limit = Math.min(limits.maxRetries, MAX_REVISIONS);
  if (type === "actor-failed") {
    if (stage === "human-review" || stage === "merge-queue") throw invalid();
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
