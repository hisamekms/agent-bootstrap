import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decideTaskFlowChange,
  stages,
  taskFlowFromAnyState as commands,
} from "../src/local-orchestrator/conductor.ts";

type Stage = (typeof stages)[number];
type Command = Parameters<typeof decideTaskFlowChange>[1];
const reasons = [
  null,
  "withdraw-pending",
  "planner-overturn-pending",
  "merged-unbound",
  "credential-leak",
  "host-check-interrupted",
  "executor-question",
  "scan-incomplete",
  "check-approval-required",
  "fixture-legacy-actor-code",
  "transient-stage-retry",
  "task-budget",
  "approval-stale",
  "merge-method-not-allowed",
  "environment-resolve-interrupted",
  "environment-resolve-config-changed",
  "investigator-replan",
  "scope-replan",
];
const active = stages.slice(0, 6);
const implementationStages = active.slice(1);
const ordinaryHolds = reasons.filter(
  (reason) =>
    ![
      null,
      "withdraw-pending",
      "planner-overturn-pending",
      "merged-unbound",
      "executor-question",
    ].includes(reason),
);

function check(
  label: string,
  run: Command,
  expected: (
    stage: Stage,
    hold: string | null,
  ) => Partial<{
    stage: Stage;
    holdReason: string | null;
    roundTrips: number;
  }> | null,
) {
  test(label, () => {
    for (const stage of stages) {
      for (const holdReason of reasons) {
        const result = expected(stage, holdReason);
        assert.deepEqual(
          decideTaskFlowChange({ stage, holdReason, roundTrips: 1 }, run),
          result && { stage, holdReason: null, roundTrips: 1, ...result },
          `${stage} / ${holdReason}`,
        );
      }
    }
  });
}

function resumable(stage: Stage, hold: string | null, boundary = false) {
  return (
    active.includes(stage) &&
    ordinaryHolds.includes(hold) &&
    (boundary ||
      stage !== "check" ||
      (hold !== "credential-leak" && hold !== "scan-incomplete"))
  );
}

check("requires: ordinary resume", commands.resumeHeld, (stage, hold) =>
  resumable(stage, hold) &&
  !(
    stage === "implement" &&
    (hold === "environment-resolve-interrupted" ||
      hold === "environment-resolve-config-changed")
  ) &&
  !(
    stage === "merge-queue" &&
    (hold === "approval-stale" || hold === "merge-method-not-allowed")
  )
    ? {}
    : null,
);
for (const boundary of [false, true]) {
  for (const mergeInFlight of [false, true]) {
    check(
      `requires: withdrawal / boundary ${boundary} / merge ${mergeInFlight}`,
      (flow) =>
        commands.resumeWithdrawal(flow, {
          boundary,
          goalDiscarding: mergeInFlight,
          unresolvedMerge: mergeInFlight,
        }),
      (stage, hold) =>
        resumable(stage, hold, boundary)
          ? { holdReason: mergeInFlight ? null : "withdraw-pending" }
          : null,
    );
  }
}
check(
  "requires: collision rebuild resume",
  commands.resumeCollisionRebuild,
  (stage, hold) =>
    stage === "implement" && ordinaryHolds.includes(hold) ? {} : null,
);
check(
  "requires: environment resolution resume",
  commands.resumeEnvironmentResolution,
  (stage, hold) =>
    stage === "implement" &&
    (hold === "environment-resolve-interrupted" ||
      hold === "environment-resolve-config-changed")
      ? {}
      : null,
);
check(
  "requires: merge method resume",
  commands.resumeMergeMethod,
  (stage, hold) =>
    stage === "merge-queue" && hold === "merge-method-not-allowed" ? {} : null,
);
check("requires: outage wait", commands.resumeDuringOutage, (stage, hold) =>
  active.includes(stage) && hold === "transient-stage-retry"
    ? { holdReason: hold }
    : null,
);
check(
  "requires: unstarted Planner question",
  commands.resumePlannerQuestion,
  (stage, hold) =>
    stage === "implement" && hold === "task-budget" ? {} : null,
);
for (const source of ["ApprovalInvalidated", "OperatorResume"] as const) {
  for (const checksCurrent of [false, true]) {
    for (const reviewRulesChanged of [false, true]) {
      check(
        `requires: review restart / ${source} / current ${checksCurrent} / rules changed ${reviewRulesChanged}`,
        (flow) =>
          commands.restartMergeReview(flow, {
            source,
            checksCurrent,
            reviewRulesChanged,
          }),
        (stage, hold) =>
          stage === "merge-queue" &&
          hold === (source === "ApprovalInvalidated" ? null : "approval-stale")
            ? {
                stage:
                  checksCurrent && !reviewRulesChanged ? "ai-review" : "check",
              }
            : null,
      );
    }
  }
}
for (const source of ["Immediate", "Pending", "Boundary"] as const) {
  for (const maxRetries of [2, 3]) {
    check(
      `requires: Planner overturn / ${source} / limit ${maxRetries}`,
      (flow) => commands.operatorOverturnPlanner(flow, { source, maxRetries }),
      (stage, hold) =>
        implementationStages.includes(stage) &&
        (source === "Immediate"
          ? hold === null
          : source === "Pending"
            ? hold === "planner-overturn-pending"
            : ordinaryHolds.includes(hold) &&
              hold !== "check-approval-required")
          ? {
              stage: "implement",
              roundTrips: 2,
              holdReason: maxRetries === 2 ? "round-trip-limit" : null,
            }
          : null,
    );
  }
}
check(
  "requires: Planner replacement",
  commands.withdrawForPlannerReplacement,
  (stage, hold) =>
    active.slice(0, 4).includes(stage) &&
    (hold === "investigator-replan" ||
      (stage === "implement" && hold === "scope-replan"))
      ? { stage: "withdrawn" }
      : null,
);
