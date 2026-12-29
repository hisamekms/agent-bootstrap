import { outcome, Workflow, type Result } from "../generated/domain/index.ts";
import { classifyStop } from "./stop-reasons.ts";
import { taskFlowCommands } from "./task-flow.ts";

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

export const interruptedStageReason = "interrupted";
export const executorPromptChanged = "executor-prompt-changed";
export const executorVmNotStarted = "executor-vm-not-started";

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
        | "planner-overturned"
        | "operator-withdraw"
        | "operator-resume"
        | "pr-opened"
        | "pr-merged"
        | "pr-closed";
    }
  | { type: "actor-failed"; code: string }
  | {
      type: "scope-requested";
      requestedBefore: boolean;
      excluded: boolean;
      hasJournalRoom: boolean;
      replanLimitReached: boolean;
    }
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

const fromModelStage = {
  Plan: "plan",
  Implement: "implement",
  Check: "check",
  AiReview: "ai-review",
  HumanReview: "human-review",
  MergeQueue: "merge-queue",
  Done: "done",
  Withdrawn: "withdrawn",
} as const satisfies Record<Workflow.TaskFlow["state"], Stage>;

type Assert<T extends true> = T;
type EveryConductorStageHasModelValue = Assert<
  Exclude<
    Stage,
    (typeof fromModelStage)[Workflow.TaskFlow["state"]]
  > extends never
    ? true
    : false
>;
const everyConductorStageHasModelValue: EveryConductorStageHasModelValue = true;
void everyConductorStageHasModelValue;

const toModelStage = {
  plan: "Plan",
  implement: "Implement",
  check: "Check",
  "ai-review": "AiReview",
  "human-review": "HumanReview",
  "merge-queue": "MergeQueue",
  done: "Done",
  withdrawn: "Withdrawn",
} as const satisfies Record<Stage, Workflow.TaskFlow["state"]>;

const commands = Workflow.anyStateTaskFlowCommands(taskFlowCommands);
export { commands as taskFlowFromAnyState };
const eventCommands = {
  started: commands.started,
  "base-retry": commands.baseRetry,
  "checkpoint-saved": commands.checkpointSaved,
  "candidate-pinned": commands.candidatePinned,
  "candidate-rejected": commands.candidateRejected,
  "check-approved": commands.checkApproved,
  "check-retry": commands.checkRetry,
  "check-passed": commands.checkPassed,
  "check-failed": commands.checkFailed,
  "check-infra": commands.checkInfra,
  "review-pass": commands.reviewPass,
  "review-revise": commands.reviewRevise,
  "review-concern": commands.reviewConcern,
  "rule-approve": commands.ruleApprove,
  "approval-void": commands.approvalVoid,
  "operator-approve": commands.operatorApprove,
  "operator-revise": commands.operatorRevise,
  "planner-overturned": (
    flow: Workflow.TaskFlow,
    limits: { maxRetries: number },
  ) =>
    commands.operatorOverturnPlanner(flow, { ...limits, source: "Immediate" }),
  "operator-withdraw": commands.operatorWithdraw,
  "operator-resume": commands.resumeHeld,
  "pr-opened": commands.prOpened,
  "pr-merged": commands.prMerged,
  "pr-closed": commands.prClosed,
} satisfies Record<
  Exclude<
    ConductorEvent["type"],
    "actor-failed" | "interrupted" | "scope-requested"
  >,
  (flow: Workflow.TaskFlow, limits: { maxRetries: number }) => unknown
>;

// decide() receives a snapshot without the Task ID. No transition reads the ID.
const id = Workflow.makeTaskId("conductor");
if (!id.ok) throw new Error("invalid-conductor-id");
const decisionId = id.value;

function decideEvent(
  flow: Workflow.TaskFlow,
  event: ConductorEvent,
  limits: { maxRetries: number },
) {
  switch (event.type) {
    case "actor-failed":
      return commands.actorFailed(flow, event);
    case "scope-requested":
      return commands.scopeRequested(flow, { ...event, ...limits });
    case "interrupted":
      return commands.interrupted(flow, {
        restartImplementation: event.restartImplementation ?? false,
        limitReached: event.limitReached ?? false,
      });
    default: {
      const command = eventCommands[event.type];
      if (!command) throw new Error("invalid-transition");
      return command(flow, limits);
    }
  }
}

type TaskFlowSnapshot = {
  stage: Stage;
  roundTrips: number;
  holdReason?: string | null;
};

function restoreTaskDecisionFlow(state: TaskFlowSnapshot) {
  if (!stages.includes(state.stage)) return null;
  return Workflow.restoreTaskFlow({
    id: decisionId,
    state: toModelStage[state.stage],
    roundTrips: state.roundTrips,
    hold: state.holdReason ?? "",
  });
}

export function decideTaskFlowChange(
  state: TaskFlowSnapshot,
  run: (
    flow: Workflow.TaskFlow,
  ) => Result<
    Record<string, { aggregate: Workflow.TaskFlow; events: object }>,
    unknown
  >,
) {
  const flow = restoreTaskDecisionFlow(state);
  if (!flow) return null;
  const result = run(flow);
  if (!result.ok) return null;
  const { aggregate } = outcome(result.value);
  return {
    stage: fromModelStage[aggregate.state],
    holdReason: aggregate.hold || null,
    roundTrips: aggregate.roundTrips,
  };
}

export function decideStoredTaskFlowChange(
  state: TaskFlowSnapshot,
  run: Parameters<typeof decideTaskFlowChange>[1],
) {
  if (
    !Number.isSafeInteger(state.roundTrips) ||
    state.roundTrips < 0 ||
    (state.holdReason !== null &&
      (typeof state.holdReason !== "string" ||
        Workflow.checkHoldCode(state.holdReason).length > 0))
  )
    return null;
  return decideTaskFlowChange(state, run);
}

export function decide(
  state: TaskFlowSnapshot,
  event: ConductorEvent,
  limits: { maxRetries: number },
): ConductorDecision {
  const flow = restoreTaskDecisionFlow(state);
  if (!flow) throw new Error("invalid-transition");
  const result = decideEvent(flow, event, limits);
  if (!result.ok) throw new Error("invalid-transition");
  const { aggregate } = outcome(result.value);
  return {
    stage: fromModelStage[aggregate.state],
    reason: event.type === "actor-failed" ? event.code : event.type,
    ...(aggregate.hold || event.type === "actor-failed"
      ? { hold: aggregate.hold }
      : {}),
    roundTripDelta: aggregate.roundTrips === flow.roundTrips ? 0 : 1,
  };
}
