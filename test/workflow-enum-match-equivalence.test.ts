// 一時的な比較テスト。match への置き換えを確かめる目的で置いている。
// 対象の 11 関数を意図して変更するときは、このテストを削除または更新してよい。
import assert from "node:assert/strict";
import { test } from "node:test";
import * as current from "../src/generated/domain/Workflow.ts";
import * as legacy from "./fixtures/workflow-enum-match-13769c4d.ts";

const bools = [false, true] as const;
const actions = [
  "Approve",
  "Revise",
  "Rebuild",
  "Withdraw",
  "Resume",
  "AcceptMerged",
  "CloseAsWithdrawn",
  "ApproveChecks",
  "RejectChecks",
] as const satisfies readonly current.TaskAction[];
const stages = [
  "Plan",
  "Implement",
  "Check",
  "AiReview",
  "HumanReview",
  "MergeQueue",
  "Done",
  "Withdrawn",
  "Unknown",
] as const satisfies readonly current.TaskActionStage[];
const holds = [
  { kind: "NoHold" },
  { kind: "Invalid" },
  ...[
    "",
    "collision-limit",
    "withdraw-pending",
    "planner-overturn-pending",
    "merged-unbound",
    "executor-question",
    "credential-leak",
    "scan-incomplete",
    "another-hold",
  ].map((code) => ({ kind: "Held" as const, code })),
] satisfies readonly current.TaskActionHold[];

function booleanRows<Key extends string>(keys: readonly Key[]) {
  return Array.from(
    { length: 2 ** keys.length },
    (_, bits) =>
      Object.fromEntries(
        keys.map((key, index) => [key, Boolean(bits & (1 << index))]),
      ) as Record<Key, boolean>,
  );
}

function agree<Args extends unknown[], Result>(
  after: (...args: Args) => Result,
  before: (...args: Args) => Result,
  ...args: Args
) {
  const actual = after(...args);
  const expected = before(...args);
  if (actual !== expected)
    assert.equal(actual, expected, `${after.name} ${JSON.stringify(args)}`);
}

test("Goal status decisions agree with 13769c4d", () => {
  for (const status of ["Active", "Done", "Cancelled", "Unknown"] as const) {
    agree(
      current.goalAllowsExecutionCreation,
      legacy.goalAllowsExecutionCreation,
      status,
    );
    for (const authorized of bools)
      agree(
        current.goalAllowsDiscardRequest,
        legacy.goalAllowsDiscardRequest,
        status,
        authorized,
      );
  }
});

const stateRows = booleanRows([
  "revisionMatches",
  "goalDiscarding",
  "hostCheckPresent",
]);
const decisionRows = booleanRows([
  "hasPr",
  "publishReady",
  "unresolvedMerge",
  "checkRequestMatches",
  "checkConfigurationCurrent",
  "heldMergeObserved",
  "plannerOverturnBoundaryHeld",
]);

test("Task action and stage combinations agree with 13769c4d", () => {
  for (const action of actions) {
    agree(
      current.taskActionBlockedByGoalDiscard,
      legacy.taskActionBlockedByGoalDiscard,
      action,
    );
    agree(
      current.taskActionResolvesMerge,
      legacy.taskActionResolvesMerge,
      action,
    );
    for (const stage of stages)
      for (const hold of holds) {
        const state = { stage, hold };
        for (const {
          revisionMatches,
          goalDiscarding,
          hostCheckPresent,
        } of stateRows)
          agree(
            current.taskActionStateDecision,
            legacy.taskActionStateDecision,
            action,
            state,
            revisionMatches,
            goalDiscarding,
            hostCheckPresent,
          );

        for (const latestReviewKind of ["rule", "human", ""])
          for (const row of decisionRows) {
            agree(
              current.taskActionReviewReady,
              legacy.taskActionReviewReady,
              action,
              state,
              row.hasPr,
              row.publishReady,
              latestReviewKind,
              row.unresolvedMerge,
            );
            agree(
              current.taskActionAllowed,
              legacy.taskActionAllowed,
              action,
              state,
              row.hasPr,
              row.publishReady,
              latestReviewKind,
              row.unresolvedMerge,
              row.checkRequestMatches,
              row.checkConfigurationCurrent,
              row.heldMergeObserved,
              row.plannerOverturnBoundaryHeld,
            );
          }
      }
  }
});

const flowId = current.makeTaskId("task");
assert.ok(flowId.ok);
const commonFlow = { id: flowId.value, roundTrips: 0 };

test("OperatorOverturnPlanner sources agree with 13769c4d", () => {
  for (const source of ["Immediate", "Pending", "Boundary"] as const)
    for (const stage of [
      "Implement",
      "Check",
      "AiReview",
      "HumanReview",
      "MergeQueue",
    ] as const)
      for (const hold of [
        "",
        "planner-overturn-pending",
        "withdraw-pending",
        "executor-question",
        "merged-unbound",
        "check-approval-required",
        "credential-leak",
        "scan-incomplete",
        "another-hold",
      ])
        agree(
          current.checkOperatorOverturnPlannerTaskFlowRequires,
          legacy.checkOperatorOverturnPlannerTaskFlowRequires,
          { ...commonFlow, state: stage, hold },
          { source, maxRetries: 2 },
        );
});

test("RestartMergeReview sources agree with 13769c4d", () => {
  for (const source of ["ApprovalInvalidated", "OperatorResume"] as const)
    for (const hold of ["", "approval-stale", "another-hold"])
      for (const checksCurrent of bools)
        for (const reviewRulesChanged of bools)
          agree(
            current.checkRestartMergeReviewTaskFlowRequires,
            legacy.checkRestartMergeReviewTaskFlowRequires,
            { ...commonFlow, state: "MergeQueue", hold },
            { source, checksCurrent, reviewRulesChanged },
          );
});

test("Host Check block reasons agree with 13769c4d", () => {
  for (const block of ["Interrupted", "Tampered", "Fault"] as const)
    agree(current.blockedHostCheckHold, legacy.blockedHostCheckHold, block);
});

test("Recovery families and deadline boundaries agree with 13769c4d", () => {
  const deadlines = [
    { kind: "Missing" },
    { kind: "Invalid" },
    { kind: "At", deadlineMs: 3 },
  ] as const satisfies readonly current.RecoveryDeadline[];
  const times = [undefined, 0, 1, 2, 3, 4];

  for (const family of ["Timed", "Outage", "Other"] as const)
    for (const deadline of deadlines)
      for (const code of [
        "transient-stage-retry",
        "rate-limited",
        "host-network-outage",
        "",
      ])
        for (const nowMs of times)
          for (const retryAtMs of times)
            for (const hasHostResponse of bools)
              for (const hasOutageEvent of bools)
                agree(
                  current.recoverableStopDecision,
                  legacy.recoverableStopDecision,
                  code,
                  family,
                  nowMs,
                  deadline,
                  hasHostResponse,
                  retryAtMs,
                  hasOutageEvent,
                );
});
