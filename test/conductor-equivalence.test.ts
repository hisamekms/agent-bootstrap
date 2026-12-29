import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_REVISIONS } from "../src/integration-journal.ts";
import {
  decide,
  stages,
  type ConductorDecision,
  type ConductorEvent,
  type Stage,
} from "../src/local-orchestrator/conductor.ts";

// モデルの正しさを押さえる恒久の基準。仕様を変えるときは、この写しと期待表を同じ PR で意図して直す。
type Rule = Pick<ConductorDecision, "stage"> &
  Partial<Pick<ConductorDecision, "hold" | "roundTripDelta">>;

const rules: Partial<
  Record<Stage, Partial<Record<ConductorEvent["type"], Rule>>>
> = {
  plan: { started: { stage: "implement" } },
  implement: {
    "planner-overturned": { stage: "implement", roundTripDelta: 1 },
    "checkpoint-saved": { stage: "implement" },
    "candidate-pinned": { stage: "check" },
    "candidate-rejected": { stage: "implement", roundTripDelta: 1 },
  },
  check: {
    "planner-overturned": { stage: "implement", roundTripDelta: 1 },
    "check-approved": { stage: "check" },
    "check-retry": { stage: "check" },
    "check-passed": { stage: "ai-review" },
    "check-failed": { stage: "implement", roundTripDelta: 1 },
    "check-infra": { stage: "check", hold: "verification-infrastructure" },
  },
  "ai-review": {
    "planner-overturned": { stage: "implement", roundTripDelta: 1 },
    "rule-approve": { stage: "merge-queue" },
    "review-pass": { stage: "human-review" },
    "review-revise": { stage: "implement", roundTripDelta: 1 },
    "review-concern": { stage: "ai-review", hold: "review-concern" },
  },
  "human-review": {
    "planner-overturned": { stage: "implement", roundTripDelta: 1 },
    "pr-opened": { stage: "human-review" },
    "operator-approve": { stage: "merge-queue" },
    "rule-approve": { stage: "merge-queue" },
    "operator-revise": { stage: "implement", roundTripDelta: 1 },
  },
  "merge-queue": {
    "planner-overturned": { stage: "implement", roundTripDelta: 1 },
    "approval-void": { stage: "human-review" },
    "operator-revise": { stage: "implement", roundTripDelta: 1 },
    "pr-merged": { stage: "done" },
    "pr-closed": { stage: "merge-queue", hold: "pr-closed" },
  },
};

function decideBeforeMigration(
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
  if (type === "scope-requested") {
    if (stage !== "implement") throw invalid();
    if (
      event.requestedBefore ||
      event.excluded ||
      !event.hasJournalRoom ||
      roundTrips + 1 >= limit
    )
      return {
        stage,
        reason: type,
        roundTripDelta: 0,
        hold: event.replanLimitReached ? "replan-limit" : "scope-replan",
      };
    return { stage, reason: type, roundTripDelta: 1 };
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

const events = {
  started: { type: "started" },
  "base-retry": { type: "base-retry" },
  "checkpoint-saved": { type: "checkpoint-saved" },
  "candidate-pinned": { type: "candidate-pinned" },
  "candidate-rejected": { type: "candidate-rejected" },
  "scope-requested": {
    type: "scope-requested",
    requestedBefore: false,
    excluded: false,
    hasJournalRoom: true,
    replanLimitReached: false,
  },
  "check-approved": { type: "check-approved" },
  "check-retry": { type: "check-retry" },
  "check-passed": { type: "check-passed" },
  "check-failed": { type: "check-failed" },
  "check-infra": { type: "check-infra" },
  "review-pass": { type: "review-pass" },
  "review-revise": { type: "review-revise" },
  "review-concern": { type: "review-concern" },
  "rule-approve": { type: "rule-approve" },
  "approval-void": { type: "approval-void" },
  "operator-approve": { type: "operator-approve" },
  "operator-revise": { type: "operator-revise" },
  "planner-overturned": { type: "planner-overturned" },
  "operator-withdraw": { type: "operator-withdraw" },
  "operator-resume": { type: "operator-resume" },
  "pr-opened": { type: "pr-opened" },
  "pr-merged": { type: "pr-merged" },
  "pr-closed": { type: "pr-closed" },
  "actor-failed": { type: "actor-failed", code: "path-violation" },
  interrupted: { type: "interrupted" },
} as const satisfies {
  [Type in ConductorEvent["type"]]: ConductorEvent & { type: Type };
};

const holdReasons = [
  undefined,
  null,
  "",
  "base-unavailable",
  "verification-infrastructure",
  "review-concern",
  "round-trip-limit",
] as const;

const scenarios: ConductorEvent[] = [
  ...Object.values(events),
  { ...events["scope-requested"], requestedBefore: true },
  { ...events["scope-requested"], excluded: true },
  { ...events["scope-requested"], hasJournalRoom: false },
  {
    ...events["scope-requested"],
    requestedBefore: true,
    replanLimitReached: true,
  },
  { type: "actor-failed", code: "unknown failure code" },
  { type: "actor-failed", code: "" },
];
const flags = [undefined, false, true] as const;
for (const restartImplementation of flags) {
  for (const limitReached of flags) {
    if (restartImplementation === undefined && limitReached === undefined)
      continue;
    scenarios.push({
      type: "interrupted",
      ...(restartImplementation !== undefined && { restartImplementation }),
      ...(limitReached !== undefined && { limitReached }),
    });
  }
}

function resultOf(
  decision: typeof decideBeforeMigration,
  ...input: Parameters<typeof decideBeforeMigration>
) {
  try {
    return { returned: decision(...input) };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { threw: { type: error.constructor, message: error.message } };
  }
}

test("TaskFlow preserves Conductor decisions and errors across the transition matrix", () => {
  for (const stage of stages) {
    for (const scenario of scenarios) {
      const event = Object.freeze(scenario);
      for (const holdReason of holdReasons) {
        for (let roundTrips = 0; roundTrips <= 7; roundTrips++) {
          for (let maxRetries = 0; maxRetries <= 7; maxRetries++) {
            const state = Object.freeze({
              stage,
              roundTrips,
              ...(holdReason !== undefined && { holdReason }),
            });
            const limits = Object.freeze({ maxRetries });
            const input = [state, event, limits] as const;
            const expected = resultOf(decideBeforeMigration, ...input);
            const actual = resultOf(decide, ...input);
            assert.deepEqual(actual, expected, JSON.stringify(input));
          }
        }
      }
    }
  }
});
