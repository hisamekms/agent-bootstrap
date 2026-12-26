import assert from "node:assert/strict";
import { test } from "node:test";
import { formatCoverage, modelBased, pureAdapter } from "domaintrail/testing";
import * as fc from "fast-check";
import { taskFlowCommands } from "../src/local-orchestrator/task-flow.ts";
import { goalLifecycleCommands } from "../src/local-orchestrator/goal-status.ts";
import { Workflow } from "../src/generated/domain/index.ts";
import {
  register,
  Workflow as WorkflowTests,
} from "./generated/domain/index.ts";

const taskId = Workflow.makeTaskId("task-flow-test");
if (!taskId.ok) throw new Error("invalid-test-task-id");
const plan: Workflow.PlanTaskFlow = {
  id: taskId.value,
  state: "Plan",
  roundTrips: 0,
  hold: "",
};
const check: Workflow.CheckTaskFlow = { ...plan, state: "Check" };

register(
  WorkflowTests.contract(
    {
      GoalLifecycle: goalLifecycleCommands,
      TaskFlow: taskFlowCommands,
      make: {
        TaskId: Workflow.makeTaskId,
        GoalId: Workflow.makeGoalId,
        HoldCode: Workflow.makeHoldCode,
        BranchName: Workflow.makeBranchName,
        CommitId: Workflow.makeCommitId,
        Digest64: Workflow.makeDigest64,
        JournalAttempt: Workflow.makeJournalAttempt,
      },
    },
    {
      examples: {
        TaskFlow: {
          commands: {
            checkPassed: [[{ ...check, hold: "verification-infrastructure" }]],
            checkFailed: [
              [{ ...check, roundTrips: 2 }, { maxRetries: 3 }],
              [{ ...check, roundTrips: 5 }, { maxRetries: 7 }],
            ],
          },
        },
      },
    },
  ),
);

// The sequence runner needs a create step. Restore snapshots at the test
// boundary, including holds that the host can record outside TaskFlow.
const activeStages = [
  "Plan",
  "Implement",
  "Check",
  "AiReview",
  "HumanReview",
  "MergeQueue",
] as const satisfies readonly Workflow.TaskFlow["state"][];

function restoreSnapshot(snapshot: Workflow.TaskFlow) {
  return {
    ok: true,
    value: { [snapshot.state]: { aggregate: snapshot, events: {} } },
    snapshot,
  } as const;
}

type SnapshotRestored = {
  command: "restoreSnapshot";
  params: Workflow.TaskFlow;
  result: ReturnType<typeof restoreSnapshot>;
};

function isSnapshotRestored(value: unknown): value is SnapshotRestored {
  return (
    typeof value === "object" &&
    value !== null &&
    "command" in value &&
    value.command === "restoreSnapshot"
  );
}

const generated = WorkflowTests.TaskFlowModelSpec;
const recoverableWait: Workflow.AutomaticRecoveryWait = {
  code: "transient-stage-retry",
  startedAtMs: 0,
  deadlineMs: 30,
  condition: { kind: "Timed", retryAtMs: 10, hostResponseId: "fixture" },
};
const sequenceSpec = {
  ...generated,
  commands: {
    ...generated.commands,
    restoreSnapshot: {
      create: true,
      params: fc.oneof(
        {
          weight: 1,
          arbitrary: fc.constant({
            ...plan,
            state: "AiReview" as const,
            hold: "review-concern",
          }),
        },
        {
          weight: 1,
          arbitrary: fc.constant({ ...plan, state: "Implement" as const }),
        },
        {
          weight: 2,
          arbitrary: fc.record({
            id: fc.constant(plan.id),
            roundTrips: fc.constant(0),
            hold: fc.constant("transient-stage-retry"),
            state: fc.constantFrom(...activeStages),
          }),
        },
        {
          weight: 1,
          arbitrary: fc.record({
            id: fc.constant(plan.id),
            state: fc.constant("MergeQueue" as const),
            roundTrips: fc.integer({ min: 0, max: 7 }),
            hold: fc.constantFrom("merge-method-not-allowed", "approval-stale"),
          }),
        },
        {
          weight: 7,
          arbitrary: fc.record({
            id: fc.constant(plan.id),
            state: fc.constantFrom(...activeStages),
            roundTrips: fc.integer({ min: 0, max: 7 }),
            hold: fc.oneof(
              { weight: 3, arbitrary: fc.constant("") },
              {
                weight: 3,
                arbitrary: fc.constantFrom(
                  "review-concern",
                  "host-check-interrupted",
                ),
              },
              {
                weight: 7,
                arbitrary: fc.constantFrom(
                  "base-unavailable",
                  "path-violation",
                  "executor-question",
                  "task-budget",
                  "planner-overturn-pending",
                  "merged-unbound",
                  "check-approval-required",
                  "collision-limit",
                  "publish-disabled",
                  "verification-unconfigured",
                  "rate-limit",
                  "transient-stage-retry",
                  "withdraw-pending",
                  "scope-replan",
                  "investigator-replan",
                  "actor-failed",
                ),
              },
            ),
          }),
        },
      ),
      idFromParams: (snapshot: Workflow.TaskFlow) => snapshot.id,
      available: () => true,
      outcomes: activeStages.map((stage) => ({
        name: stage,
        targetState: stage,
      })),
    },
    actorFailed: {
      ...generated.commands.actorFailed,
      params: fc.constantFrom(
        { code: "base-unavailable" },
        { code: "path-violation" },
      ),
    },
    holdPlannerOverturnBoundary: {
      ...generated.commands.holdPlannerOverturnBoundary,
      params: fc.constantFrom(
        { code: "path-violation" },
        { code: "" },
        { code: "check-approval-required" },
      ),
    },
    holdForWorkflowSuspension: {
      ...generated.commands.holdForWorkflowSuspension,
      params: fc.constantFrom(
        { reason: "publish-disabled" },
        { reason: "verification-unconfigured" },
        { reason: "workflow-v1-configured" },
        { reason: "" },
      ),
    },
    holdRecoveryLimit: {
      ...generated.commands.holdRecoveryLimit,
      params: fc.record({
        code: fc.constantFrom(
          "task-budget",
          "stage-retry-limit",
          "journal-attempt-limit",
          "",
        ),
      }),
    },
    resumeAutomaticRecovery: {
      ...generated.commands.resumeAutomaticRecovery,
      params: fc.record({
        wait: fc.constant(recoverableWait),
        nowMs: fc.constantFrom(0, 10),
        hostOutageActive: fc.boolean(),
      }),
    },
    startHostOutageProbe: {
      ...generated.commands.startHostOutageProbe,
      params: fc.record({
        wait: fc.constant(recoverableWait),
        selectedAtMs: fc.constantFrom(0, 10),
        launchedAtMs: fc.constantFrom(10, 40),
        outageDeadlineMs: fc.constant(40),
        journalRoom: fc.boolean(),
      }),
    },
    holdEnvironmentResolution: {
      ...generated.commands.holdEnvironmentResolution,
      params: fc.record({
        code: fc.constantFrom(
          "environment-resolve-config-changed",
          "environment-resolve-interrupted",
          "",
        ),
      }),
    },
    holdAdvisoryBoundary: {
      ...generated.commands.holdAdvisoryBoundary,
      params: fc.record({
        code: fc.constantFrom("credential-leak", "scan-incomplete", ""),
      }),
    },
    holdPlannerQuestion: {
      ...generated.commands.holdPlannerQuestion,
      params: fc.record({
        code: fc.constantFrom(
          "task-budget",
          "config-invalid",
          "credential-leak",
          "",
        ),
      }),
    },
    holdScopeHandoff: {
      ...generated.commands.holdScopeHandoff,
      params: fc.record({
        scopeHold: fc.constantFrom("scope-replan", "replan-limit", ""),
        canReplace: fc.boolean(),
        repeated: fc.boolean(),
      }),
    },
    holdReviewConcernHandoff: {
      ...generated.commands.holdReviewConcernHandoff,
      params: fc.record({
        code: fc.oneof(
          { weight: 1, arbitrary: fc.constant("investigator-human") },
          { weight: 3, arbitrary: fc.constant("") },
        ),
      }),
    },
    holdInvestigatorLimit: {
      ...generated.commands.holdInvestigatorLimit,
      params: fc.record({
        budgetExhausted: fc.boolean(),
        limit: fc.constantFrom("round-trip-limit", "collision-limit", ""),
      }),
    },
    holdInvestigatorFailure: {
      ...generated.commands.holdInvestigatorFailure,
      params: fc.record({
        code: fc.constantFrom("auth-required", "credential-leak", ""),
      }),
    },
  },
  isTransition(
    value: unknown,
  ): value is Workflow.TaskFlowTransition | SnapshotRestored {
    return isSnapshotRestored(value) || generated.isTransition(value);
  },
  validate(transition: Workflow.TaskFlowTransition | SnapshotRestored) {
    if (transition.command !== "restoreSnapshot")
      return generated.validate(transition);
    assert.deepEqual(transition.result.snapshot, transition.params);
    return { ok: true } as const;
  },
  aggregateOf(
    result: Workflow.TaskFlowTransition["result"] | SnapshotRestored["result"],
  ) {
    return "snapshot" in result
      ? result.snapshot
      : generated.aggregateOf(result);
  },
  eventsOf(
    result: Workflow.TaskFlowTransition["result"] | SnapshotRestored["result"],
  ) {
    return "snapshot" in result ? [] : generated.eventsOf(result);
  },
};

test(
  "TaskFlow covers reachable command sequences and requirement failures",
  // CI では 16,000 回の試行に 15 秒を超えることがある。
  { timeout: 60_000 },
  async () => {
    const adapter = pureAdapter(
      { ...taskFlowCommands, restoreSnapshot },
      sequenceSpec,
    );
    const report = await modelBased(sequenceSpec, adapter, {
      seed: 42,
      runs: 16_000,
      maxCommands: 24,
      weights: {
        holdReviewConcernHandoff: 4,
        holdEnvironmentResolution: 3,
        holdRecoveryLimit: 3,
        holdPlannerQuestion: 3,
        resumeAutomaticRecovery: 4,
        startHostOutageProbe: 4,
      },
    });
    assert.deepEqual(
      report.coverage
        .filter(({ status }) => status !== "verified")
        .map(({ id }) => id),
      [],
      formatCoverage(report),
    );
  },
);
