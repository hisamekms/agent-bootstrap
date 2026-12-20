import assert from "node:assert/strict";
import { test } from "node:test";
import { buildV2TaskOperatorView } from "../src/local-orchestrator/v2-task-operator-view.ts";

type Facts = Parameters<typeof buildV2TaskOperatorView>[0];

const at = "2026-12-14T00:00:00.000Z";
const url = "https://github.com/example/project/pull/1";
const state: Facts["state"] = {
  taskId: "task",
  goalId: "goal",
  revision: 1,
  updatedAt: at,
  stage: "merge-queue",
  holdReason: null,
  branch: null,
  baseMainCommit: null,
  candidateCommit: null,
  candidateDigest: null,
  patchId: null,
  journalAttempt: 1,
  prNumber: 1,
  roundTrips: 0,
  collisions: 0,
  workSessionId: null,
  checkDigest: null,
};
const approved = { kind: "human", ready: 1, data: {} } as const;
const ruleApproved = { ...approved, kind: "rule" } as const;
const human = { trigger: "human", method: "squash" } as const;
const rule = { trigger: "rule", method: "squash" } as const;
const both = { squash: true, merge: true } as const;
const fence = {
  at,
  deadline: "2026-12-14T00:01:00.000Z",
  reason: "merge-fence",
};
const defaults: Facts = {
  state,
  includeMergeReview: true,
  configuredMergeMethod: "squash",
  goalMergeMethod: "off",
  mergedObservation: null,
  checkApproval: null,
  recoveryWait: null,
  recoveryUsage: null,
  question: null,
  investigator: undefined,
  diagnosis: undefined,
  originalHoldReason: undefined,
  carryPending: false,
  publishReady: false,
  approval: approved,
  authorization: null,
  mergeMethodRejected: false,
  authorizationPrecheckReason: undefined,
  precheck: null,
  recordedMergeWait: null,
  mergeCommitPending: null,
  unresolvedMerge: false,
  reviewTierEvidence: null,
  pullRequestUrl: url,
  lastStageProgressAt: undefined,
};

const mergeCases: {
  name: string;
  facts: Partial<Facts>;
  waitingFor: string;
  nextAutomatic: string | null;
  actions?: { squash?: true; merge?: true };
  ready: boolean;
  authorized: boolean;
  canRevise?: true;
}[] = [
  {
    name: "ready approval without authorization",
    facts: {},
    waitingFor: "human-merge",
    nextAutomatic: null,
    actions: both,
    ready: true,
    authorized: false,
  },
  {
    name: "approval has no merge-ready evidence",
    facts: { approval: { ...approved, ready: 0 } },
    waitingFor: "merge-queue",
    nextAutomatic: "merge-queue-check",
    ready: false,
    authorized: false,
  },
  {
    name: "approval is no longer current",
    facts: { approval: null },
    waitingFor: "merge-queue",
    nextAutomatic: "merge-queue-check",
    ready: false,
    authorized: false,
  },
  {
    name: "explicit authorization leaves both operations visible",
    facts: { authorization: human },
    waitingFor: "host-merge",
    nextAutomatic: "host-merge",
    actions: both,
    ready: true,
    authorized: true,
  },
  {
    name: "rejected squash leaves merge",
    facts: { authorization: human, mergeMethodRejected: true },
    waitingFor: "human-merge",
    nextAutomatic: null,
    actions: { merge: true },
    ready: true,
    authorized: true,
  },
  {
    name: "rejected merge leaves squash",
    facts: {
      authorization: { ...rule, method: "merge" },
      approval: ruleApproved,
      mergeMethodRejected: true,
    },
    waitingFor: "human-merge",
    nextAutomatic: null,
    actions: { squash: true },
    ready: true,
    authorized: true,
    canRevise: true,
  },
  {
    name: "rule authorization waits for the host queue",
    facts: { authorization: rule, approval: ruleApproved },
    waitingFor: "merge-queue",
    nextAutomatic: "host-merge",
    ready: true,
    authorized: true,
    canRevise: true,
  },
  {
    name: "automatic authorization with unverified enforcement waits for authorization",
    facts: {
      authorization: rule,
      approval: ruleApproved,
      authorizationPrecheckReason: "remote-enforcement-unverified",
      recordedMergeWait: fence,
    },
    waitingFor: "merge-authorization",
    nextAutomatic: null,
    actions: both,
    ready: true,
    authorized: false,
    canRevise: true,
  },
  {
    name: "human authorization with unverified enforcement can wait for remote checks",
    facts: {
      authorization: human,
      authorizationPrecheckReason: "remote-enforcement-unverified",
      recordedMergeWait: { ...fence, reason: "remote-checks" },
    },
    waitingFor: "remote-checks",
    nextAutomatic: "host-merge",
    actions: both,
    ready: true,
    authorized: true,
  },
  {
    name: "open merge intent hides operations and revision while waiting for the fence",
    facts: {
      authorization: rule,
      approval: ruleApproved,
      recordedMergeWait: fence,
      unresolvedMerge: true,
    },
    waitingFor: "merge-fence",
    nextAutomatic: "host-merge",
    ready: true,
    authorized: true,
  },
  {
    name: "open merge intent hides operations for an explicit authorization",
    facts: { authorization: human, unresolvedMerge: true },
    waitingFor: "host-merge",
    nextAutomatic: "host-merge",
    ready: true,
    authorized: true,
  },
  {
    name: "hold wins over a previously recorded remote wait",
    facts: {
      state: { ...state, holdReason: "task-budget" },
      authorization: rule,
      approval: ruleApproved,
      recordedMergeWait: fence,
    },
    waitingFor: "task-budget",
    nextAutomatic: null,
    ready: false,
    authorized: true,
  },
  {
    name: "pending merge commit wins over hold and authorization",
    facts: {
      state: { ...state, holdReason: "task-budget" },
      authorization: human,
      mergeCommitPending: {
        at,
        deadline: Date.parse(fence.deadline),
        number: 1,
        prUrl: null,
      },
    },
    waitingFor: "merge-commit-pending",
    nextAutomatic: "merge-queue-check",
    ready: false,
    authorized: true,
  },
];

for (const entry of mergeCases) {
  test(entry.name, () => {
    const { view } = buildV2TaskOperatorView({ ...defaults, ...entry.facts });
    assert.equal(view.wait?.waitingFor, entry.waitingFor);
    assert.equal(view.wait?.nextAutomatic, entry.nextAutomatic);
    assert.equal(view.mergeReady, entry.ready);
    assert.equal(view.merge?.authorized, entry.authorized);
    assert.deepEqual(view.merge?.actions, entry.actions);
    assert.equal(view.canRevise, entry.canRevise);
  });
}

const question: NonNullable<Facts["question"]> = {
  id: "question",
  eventId: "question-event",
  attempt: 1,
  executionId: null,
  question: null,
  cause: null,
  reask: false,
  reason: null,
  askedAt: at,
  lastProgressAt: at,
  escalation: null,
  started: false,
  plannerExecutionId: undefined,
  answered: false,
  response: null,
  writer: null,
  pending: true,
};

const otherCases: {
  name: string;
  facts: Partial<Facts>;
  waitingFor: string | undefined;
  nextAutomatic: string | null | undefined;
  needsMergeReview: boolean;
}[] = [
  {
    name: "unheld Check does not show a wait",
    facts: { state: { ...state, stage: "check" } },
    waitingFor: undefined,
    nextAutomatic: undefined,
    needsMergeReview: false,
  },
  {
    name: "Check approval hold displays the hold",
    facts: {
      state: {
        ...state,
        stage: "check",
        holdReason: "check-approval-required",
      },
    },
    waitingFor: "check-approval-required",
    nextAutomatic: null,
    needsMergeReview: false,
  },
  {
    name: "published human review requests review details",
    facts: { publishReady: true },
    waitingFor: "human-review",
    nextAutomatic: null,
    needsMergeReview: true,
  },
  {
    name: "inbox human review omits the review details",
    facts: { publishReady: true, includeMergeReview: false },
    waitingFor: "human-review",
    nextAutomatic: null,
    needsMergeReview: false,
  },
  {
    name: "unpublished review waits for publication",
    facts: {},
    waitingFor: "publisher",
    nextAutomatic: "publish-task-pr",
    needsMergeReview: false,
  },
  {
    name: "published AI tier stays on the publisher path",
    facts: {
      publishReady: true,
      reviewTierEvidence: { tier: "ai", reasons: [], paths: [] },
    },
    waitingFor: "publisher",
    nextAutomatic: "publish-task-pr",
    needsMergeReview: false,
  },
  {
    name: "open executor question waits for the Planner",
    facts: { state: { ...state, stage: "implement" }, question },
    waitingFor: "planner",
    nextAutomatic: "planner-turn",
    needsMergeReview: false,
  },
  {
    name: "escalated executor question waits for the operator",
    facts: {
      state: { ...state, stage: "implement", holdReason: "executor-question" },
      question,
    },
    waitingFor: "operator-answer",
    nextAutomatic: null,
    needsMergeReview: false,
  },
];

for (const entry of otherCases) {
  test(entry.name, () => {
    const { view, needsMergeReview } = buildV2TaskOperatorView({
      ...defaults,
      state: { ...state, stage: "human-review" },
      approval: null,
      ...entry.facts,
    });
    assert.equal(view.wait?.waitingFor, entry.waitingFor);
    assert.equal(view.wait?.nextAutomatic, entry.nextAutomatic);
    assert.equal(view.merge?.actions, undefined);
    assert.equal(needsMergeReview, entry.needsMergeReview);
  });
}
