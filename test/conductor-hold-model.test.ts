import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decideTaskFlowChange,
  stages,
  taskFlowFromAnyState as commands,
  type Stage,
} from "../src/local-orchestrator/conductor.ts";

const runnable = ["plan", "implement", "check", "ai-review"];
const active = [...runnable, "human-review", "merge-queue"];
const waitHolds = [
  "rate-limit",
  "rate-limited",
  "transient-stage-retry",
  "host-network-outage",
];
const errorProtectedHolds = [
  "withdraw-pending",
  "planner-overturn-pending",
  "host-check-interrupted",
];
const holds = [
  null,
  "credential-leak",
  "unknown-saved-hold",
  ...waitHolds,
  ...errorProtectedHolds,
];

function expectHold(
  stage: Stage,
  holdReason: string | null,
  run: Parameters<typeof decideTaskFlowChange>[1],
  expected: string | null,
  expectedStage = stage,
) {
  const roundTrips = 2;
  assert.deepEqual(
    decideTaskFlowChange({ stage, holdReason, roundTrips }, run),
    expected === null
      ? null
      : { stage: expectedStage, holdReason: expected, roundTrips },
    JSON.stringify({ stage, holdReason, expected }),
  );
}

test("Conductor hold model ActorFailed", () => {
  for (const stage of stages)
    for (const hold of holds)
      expectHold(
        stage,
        hold,
        (flow) => commands.actorFailed(flow, { code: "host-network-outage" }),
        runnable.includes(stage) && hold === null
          ? "host-network-outage"
          : null,
      );
});

test("Conductor hold model HoldRecoveryLimit", () => {
  const codes = ["task-budget", "stage-retry-limit", "journal-attempt-limit"];
  for (const stage of stages)
    for (const hold of holds)
      for (const code of [...codes, "", "credential-leak"])
        expectHold(
          stage,
          hold,
          (flow) => commands.holdRecoveryLimit(flow, { code }),
          runnable.includes(stage) && hold === null && codes.includes(code)
            ? code
            : null,
        );
});

test("Conductor hold model HoldRecoveryDeadline", () => {
  for (const stage of stages)
    for (const hold of holds)
      for (const fromWait of [true, false])
        expectHold(
          stage,
          hold,
          (flow) => commands.holdRecoveryDeadline(flow, { fromWait }),
          (
            fromWait
              ? active.includes(stage) && waitHolds.includes(hold ?? "")
              : runnable.includes(stage) && hold === null
          )
            ? "recovery-deadline-passed"
            : null,
        );
});

test("Conductor hold model HoldConductorError", () => {
  for (const stage of stages)
    for (const hold of holds)
      for (const slotConfigurationError of [true, false])
        expectHold(
          stage,
          hold,
          (flow) =>
            commands.holdConductorError(flow, { slotConfigurationError }),
          active.includes(stage) && !errorProtectedHolds.includes(hold ?? "")
            ? slotConfigurationError
              ? "config-invalid"
              : "conductor-error"
            : null,
        );
});

test("Conductor hold model HoldEnvironmentResolution", () => {
  const codes = [
    "environment-resolve-interrupted",
    "environment-resolve-config-changed",
  ];
  for (const stage of stages)
    for (const hold of holds)
      for (const code of [...codes, "", "unknown"])
        expectHold(
          stage,
          hold,
          (flow) => commands.holdEnvironmentResolution(flow, { code }),
          stage === "implement" && hold === null && codes.includes(code)
            ? code
            : null,
        );
});

test("Conductor hold model HoldPlannerQuestion", () => {
  const codes = ["task-budget", "config-invalid", "credential-leak"];
  for (const stage of stages)
    for (const hold of holds)
      for (const code of [...codes, "", "scan-incomplete"])
        expectHold(
          stage,
          hold,
          (flow) => commands.holdPlannerQuestion(flow, { code }),
          stage === "implement" && hold === null && codes.includes(code)
            ? code
            : null,
        );
});

test("Conductor hold model HoldAdvisoryBoundary", () => {
  const codes = ["credential-leak", "scan-incomplete"];
  const protectedHolds = [
    "withdraw-pending",
    "planner-overturn-pending",
    "merged-unbound",
  ];
  for (const stage of stages)
    for (const hold of [...holds, "merged-unbound", "scan-incomplete"])
      for (const code of [...codes, "", "config-invalid"])
        expectHold(
          stage,
          hold,
          (flow) => commands.holdAdvisoryBoundary(flow, { code }),
          active.includes(stage) &&
            !protectedHolds.includes(hold ?? "") &&
            codes.includes(code)
            ? hold === "credential-leak"
              ? hold
              : code
            : null,
          "check",
        );
});

test("Conductor hold model HoldScopeHandoff", () => {
  for (const stage of stages)
    for (const hold of holds)
      for (const [scopeHold, canReplace, repeated, result] of [
        ["scope-replan", true, false, "scope-replan"],
        ["scope-replan", true, true, "scope-replan"],
        ["scope-replan", false, false, "investigator-human"],
        ["scope-replan", false, true, "investigator-human"],
        ["replan-limit", true, false, "replan-limit"],
        ["replan-limit", false, false, "replan-limit"],
        ["replan-limit", true, true, "repeated-scope-request"],
        ["replan-limit", false, true, "repeated-scope-request"],
        ["", true, false, null],
        ["executor-question", false, true, null],
      ] as const)
        expectHold(
          stage,
          hold,
          (flow) =>
            commands.holdScopeHandoff(flow, {
              scopeHold,
              canReplace,
              repeated,
            }),
          stage === "implement" && hold === null ? result : null,
        );
});
