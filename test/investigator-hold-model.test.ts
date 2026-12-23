import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decideTaskFlowChange,
  stages,
  taskFlowFromAnyState as commands,
  type Stage,
} from "../src/local-orchestrator/conductor.ts";

const held = [
  "actor-failed",
  "unknown-saved-hold",
  "transient-stage-retry",
  "review-concern",
  "task-budget",
  "executor-question",
  "scope-replan",
  "investigator-replan",
];
const protectedHolds = [
  "withdraw-pending",
  "planner-overturn-pending",
  "merged-unbound",
  "credential-leak",
  "host-check-interrupted",
];
const holds = [null, ...held, ...protectedHolds];
const active = stages.slice(0, 6);
const repairStages = ["plan", "implement", "check", "ai-review"];

type Command = Parameters<typeof decideTaskFlowChange>[1];
type ModelCase = {
  command: Command;
  permits: (stage: Stage, hold: string | null) => boolean;
  output: string | ((hold: string | null) => string);
};
const activeHeld = (stage: Stage, hold: string | null) =>
  active.includes(stage) && hold !== null && held.includes(hold);
const concern = (stage: Stage, hold: string | null) =>
  stage === "ai-review" && hold === "review-concern";
const never = () => false;

const matrix: Record<string, ModelCase[]> = {
  HoldReviewConcernHandoff: [
    ...[
      "investigator-human",
      "task-budget",
      "journal-attempt-limit",
      "credential-leak",
      "scan-incomplete",
    ].map((code) => ({
      command: (flow: Parameters<Command>[0]) =>
        commands.holdReviewConcernHandoff(flow, { code }),
      permits: concern,
      output: code,
    })),
    ...["", "executor-question", "withdraw-pending"].map((code) => ({
      command: (flow: Parameters<Command>[0]) =>
        commands.holdReviewConcernHandoff(flow, { code }),
      permits: never,
      output: "",
    })),
  ],
  HoldInvestigatorLimit: [true, false].flatMap((budgetExhausted) =>
    ["", "round-trip-limit", "collision-limit", "stage-retry-limit"].map(
      (limit) => ({
        command: (flow: Parameters<Command>[0]) =>
          commands.holdInvestigatorLimit(flow, { budgetExhausted, limit }),
        permits:
          budgetExhausted ||
          ["round-trip-limit", "collision-limit"].includes(limit)
            ? activeHeld
            : never,
        output: budgetExhausted ? "task-budget" : limit,
      }),
    ),
  ),
  HoldRepeatedInvestigatorCause: [
    {
      command: commands.holdRepeatedInvestigatorCause,
      permits: activeHeld,
      output: "investigator-human",
    },
  ],
  HoldInvestigatorConfiguration: [
    {
      command: commands.holdInvestigatorConfiguration,
      permits: activeHeld,
      output: "config-invalid",
    },
  ],
  HoldInvestigatorFailure: [
    "credential-leak",
    "scan-incomplete",
    "auth-required",
    "usage-limit",
    "",
    "path-violation",
  ].map((code) => ({
    command: (flow: Parameters<Command>[0]) =>
      commands.holdInvestigatorFailure(flow, { code }),
    permits: ["", "path-violation"].includes(code) ? never : activeHeld,
    output: code,
  })),
  HoldInvestigatorRepairFailure: [
    "task-budget",
    "round-trip-limit",
    "collision-limit",
    "journal-attempt-limit",
    "repair-action-limit",
    "",
    "recommended-human",
  ].map((reason) => ({
    command: (flow: Parameters<Command>[0]) =>
      commands.holdInvestigatorRepairFailure(flow, { reason }),
    permits: (stage: Stage, hold: string | null) =>
      repairStages.includes(stage) && activeHeld(stage, hold),
    output: [
      "task-budget",
      "round-trip-limit",
      "collision-limit",
      "journal-attempt-limit",
    ].includes(reason)
      ? reason
      : "repair-failed",
  })),
  HoldInvestigatorDiagnosis: [true, false].flatMap((replan) =>
    [
      "task-budget",
      "stage-retry-limit",
      "round-trip-limit",
      "replan-limit",
      "journal-attempt-limit",
      "",
      "collision-limit",
    ].map((reason) => ({
      command: (flow: Parameters<Command>[0]) =>
        commands.holdInvestigatorDiagnosis(flow, { replan, reason }),
      permits: activeHeld,
      output: replan
        ? "investigator-replan"
        : [
              "task-budget",
              "stage-retry-limit",
              "round-trip-limit",
              "replan-limit",
              "journal-attempt-limit",
            ].includes(reason)
          ? reason
          : "investigator-human",
    })),
  ),
  HoldInvestigatorReplanFailure: [
    "credential-leak",
    "scan-incomplete",
    "config-invalid",
    "replan-limit",
    "replan-retry-limit",
    "",
    "replacement-requires-human",
  ].map((reason) => ({
    command: (flow: Parameters<Command>[0]) =>
      commands.holdInvestigatorReplanFailure(flow, { reason }),
    permits: (stage: Stage, hold: string | null) =>
      (active.includes(stage) && hold === "investigator-replan") ||
      (stage === "implement" && hold === "scope-replan"),
    output: (hold: string | null) =>
      ["credential-leak", "scan-incomplete", "config-invalid"].includes(
        reason,
      ) ||
      (hold === "scope-replan" &&
        ["replan-limit", "replan-retry-limit"].includes(reason))
        ? reason
        : "investigator-human",
  })),
  EscalateExecutorQuestion: [
    {
      command: commands.escalateExecutorQuestion,
      permits: (stage, hold) =>
        stage === "implement" &&
        (hold === null ||
          hold === "executor-question" ||
          hold === "task-budget"),
      output: "executor-question",
    },
  ],
  HoldBlockedHostCheck: (
    [
      ["Interrupted", "host-check-interrupted"],
      ["Tampered", "host-check-tampered"],
      ["Fault", "host-check-fault"],
    ] as const
  ).map(([block, output]) => ({
    command: (flow: Parameters<Command>[0]) =>
      commands.holdBlockedHostCheck(flow, { block }),
    permits: (stage: Stage, hold: string | null) =>
      stage === "check" && (hold === null || !protectedHolds.includes(hold)),
    output,
  })),
  HoldAfterRejectedCommand: [
    {
      command: commands.holdAfterRejectedCommand,
      permits: (stage, hold) => active.includes(stage) && hold === null,
      output: "conductor-error",
    },
  ],
};

for (const [name, inputs] of Object.entries(matrix))
  test("investigator hold model " + name, () => {
    for (const stage of stages)
      for (const holdReason of holds)
        for (const { command, permits, output } of inputs) {
          const roundTrips = 2;
          assert.deepEqual(
            decideTaskFlowChange({ stage, holdReason, roundTrips }, command),
            permits(stage, holdReason)
              ? {
                  stage,
                  roundTrips,
                  holdReason:
                    typeof output === "function" ? output(holdReason) : output,
                }
              : null,
            JSON.stringify({ stage, holdReason, output }),
          );
        }
  });
