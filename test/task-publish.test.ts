import { latestObservedPrText } from "../src/publish/observed-pr.ts";
import { reviewedPrDescription } from "../src/publish/review-evidence.ts";
import { parseConfig } from "../src/config/layers.ts";
import { mergeQueuePatchId } from "../src/local-orchestrator/merge-queue.ts";
import { parseChecksConfig } from "../src/local-orchestrator/checks.ts";
import { contentDigest } from "../src/local-orchestrator/model.ts";
import { pendingPlannerAnswerCorrections } from "../src/local-orchestrator/goal-planning-store.ts";
import { exportOrchestrator } from "../src/local-orchestrator/export.ts";
import { planGoal } from "../src/local-orchestrator/goal-planning.ts";
import { goalAcceptanceTask } from "../src/local-orchestrator/next-task.ts";
import {
  renderTaskPullRequest,
  pullRequestContentDigest,
} from "../src/publish/pr-content.ts";
import {
  stopCodeToWire,
  type StopInput,
  type TaskRecoveryBudget,
} from "../src/local-orchestrator/stop-reasons.ts";
import { stopCodesByKind } from "../src/generated/domain/stop-codes.ts";
import { stages } from "../src/local-orchestrator/conductor.ts";
import {
  answerExecutorQuestion,
  executorQuestion,
  plannerOverturnsSincePublish,
  saveExecutorQuestion,
} from "../src/local-orchestrator/executor-question.ts";
import type { V2TaskWaitKind } from "../src/local-orchestrator/v2-task-operator-view.ts";
import { WaitingConductor as Conductor } from "./local-orchestrator-fixture.ts";
import {
  checkDigest as conductorCheckVersion,
  fixture as conductorFixture,
  startAdvisoryEnvironment,
} from "./conductor-fixture.ts";
import {
  IntegrationJournal,
  type IntegrationEvent,
} from "../src/integration-journal.ts";
import assert from "node:assert/strict";
import { validReviewTier } from "../src/operator-ui/web/protocol.ts";
import {
  REVIEW_TIER_PATH_LIMIT,
  reviewTierReasonValues,
} from "../src/local-orchestrator/review-reasons.ts";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { LocalGitIntegration } from "../src/git-integration.ts";
import {
  dispatchPolicy,
  goalAutoMergeAction,
  taskMergeAction,
  taskReviewAction,
} from "../src/local-orchestrator/operator-api.ts";
import {
  conciergeInbox,
  projectInbox,
  remindHumanWaits,
} from "../src/local-orchestrator/inbox.ts";
import {
  aiPending,
  goalListGroup,
  isPendingDecision,
} from "../src/local-orchestrator/operator-attention.ts";
import {
  goalStatuses,
  operatorGoal,
  operatorGoalList,
  operatorInbox,
  operatorNow,
  operatorProblems,
  operatorTask,
  operatorTaskList,
  projectOperatorInbox,
  readTaskTimeline,
} from "../src/local-orchestrator/operator-read.ts";
import { OrchestratorStoreError } from "../src/local-orchestrator/store.ts";
import { lockPublisher } from "../src/publish/lock.ts";
import { classify } from "../src/operator-ui/push/notifier.ts";
import { taskWorkState } from "../src/operator-ui/web/work-state.ts";
import { runCli } from "../src/local-orchestrator/cli.ts";
import * as taskGit from "../src/local-orchestrator/tasks.ts";
import {
  ensurePrivateRepository,
  importGoalBase,
  localGit,
  taskBranch,
} from "../src/local-orchestrator/tasks.ts";
import {
  finishCheckRun,
  recordV2FailedMergePrecheck,
  saveV2CheckEvidence,
  v2BaseFenced,
  v2CarrySourceRequiresHumanReview,
  v2CleanRebaseReruns,
  v2LatestReviewDecision,
  v2MergeApproval,
  v2MergeTuple,
  v2ReviewTierEvidence,
  v2RecordedRecoveryUsage,
  v2TaskPullRequestCheck,
} from "../src/local-orchestrator/workflow-store.ts";
import {
  normalizePublishMergedAt,
  PublishError,
  type PublishDestination,
  type PublishProvider,
  type PublishPullRequest,
} from "../src/publish/port.ts";
import {
  requireV2Publish,
  TaskPublisher,
  taskPublishGit,
  type TaskPublishGit,
} from "../src/publish/tasks.ts";
import {
  appendLegacyFixtureEvent,
  corruptStageCollisions,
  corruptTaskStageName,
  savedTaskStage,
  orchestratorFixture,
  openTestStore,
  reopenAfterSchedulerStop,
  startTestScheduler,
} from "./local-orchestrator-fixture.ts";
import { v2MergeApproval as legacyMergeApproval } from "./fixtures/approvals-e2d8851e.ts";

const { spyOn } = createRequire(import.meta.url)("bun:test") as {
  spyOn(
    module: typeof taskGit,
    key: "localGit",
  ): {
    mockImplementation(implementation: typeof localGit): {
      mockRestore(): void;
    };
  };
};

const main = "a".repeat(40);
const candidate = "b".repeat(40);
const digest = "c".repeat(64);
const checkVersion = "f".repeat(64);
const mergedHead = "d".repeat(40);
const newMain = "e".repeat(40);
const subject = "feat(docs): Update the guide";
const prIdentity = {
  number: 7,
  url: "https://github.com/example/docs/pull/7",
  autoMerge: "off",
} as const;
const operator = { kind: "operator" } as const;
const human = { kind: "human" } as const;
const reviewChecks = parseChecksConfig(
  {
    definitions: [
      {
        name: "unit",
        argv: ["test"],
        mode: "gate",
        where: "verification-vm",
        when: ["before-ai-review"],
        inputs: ["test"],
      },
    ],
  },
  "local",
);

function fixture(sibling?: {
  db: ReturnType<typeof orchestratorFixture>;
  goalId?: string;
  taskId?: string;
}) {
  const db = sibling?.db ?? orchestratorFixture("task-publish-");
  const { store, root } = db;
  store.configureNextTaskSource({ next: goalAcceptanceTask });
  store.configureWorkflow("v2");
  const startGoal = () => {
    const proposal = store.proposeGoal(
      {
        title: "Update the guide",
        description: "Explain the configuration.",
        acceptance: ["Document the default."],
        scope: {
          paths: ["docs/"],
          profiles: ["base"],
          actors: ["Executor"],
          maxTasks: 3,
          budgets: { maxExecutionMs: 1000, maxRetries: 3, maxTokens: 500 },
        },
      },
      operator,
    );
    return store.decide(proposal.id, {
      decision: "approve",
      answerer: human,
      digest: proposal.digest,
    }).goalId;
  };
  const goalId = sibling?.goalId ?? startGoal();
  assert.ok(goalId);
  const task = sibling?.taskId
    ? store.getTask(sibling.taskId)
    : store.listTasks(goalId)[0];
  assert.ok(task);
  const taskId = task.id;
  const identity = sibling?.taskId
    ? {
        ...prIdentity,
        number: 8,
        url: "https://github.com/example/docs/pull/8",
      }
    : prIdentity;
  const stage = () => store.knownV2Task(taskId)!;
  let currentCheck = checkVersion;
  let autoMergeRule:
    | import("../src/local-orchestrator/review-tier.ts").ReviewAutoMerge
    | undefined;
  let verificationVersion: string | undefined;
  let now = Date.now();
  let wakes = 0;
  const configureVersions = (activeStore = store) =>
    activeStore.configureV2MergeVersions(
      () => ({
        checkVersion: currentCheck,
        ...(verificationVersion && { verificationVersion }),
      }),
      () => autoMergeRule,
    );
  configureVersions();
  let remoteMain = main;
  let remoteHead: string | null = null;
  let pull: PublishPullRequest | null = null;
  const replacedPulls = new Map<number, PublishPullRequest>();
  let crash:
    | { step: string; timing: "before" | "after"; interrupt: () => void }
    | undefined;
  const mutations: string[] = [];
  const branchDeletes: Array<{ branch: string; head: string }> = [];
  const closeComments: string[] = [];
  const mergeCalls: Array<{ number: number; method: string; head: string }> =
    [];
  const mergeMessages: { subject?: string; body: string }[] = [];
  const events = (s = store) =>
    s.listEvents({ subjectId: taskId, limit: 1000 });
  let auditStore = store;
  const expectedStep = (step: string) => {
    const last = auditStore.listEvents({ subjectId: taskId, limit: 1 })[0]!;
    assert.equal(last.kind, "task.publish-authorized");
    assert.ok(!Object.hasOwn(last.data as object, "filename"));
    assert.partialDeepStrictEqual(last.data, {
      step,
      destination: {
        branch: `ab/${task.ref.toLowerCase()}-${taskId.slice(0, 8)}`,
        base: "main",
      },
    });
    crashAt(step, "before");
    mutations.push(step);
  };
  const crashAt = (step: string, timing: "before" | "after") => {
    if (crash?.step !== step || crash.timing !== timing) return;
    const { interrupt } = crash;
    crash = undefined;
    interrupt();
  };
  const after = (step: string) => crashAt(step, "after");
  let text = { title: "", body: "" };
  const provider: PublishProvider = {
    async repository() {
      return "example/docs";
    },
    async remoteHead(dest) {
      return dest.branch === dest.base ? remoteMain : remoteHead;
    },
    async deleteBranch(destination, head) {
      expectedStep("delete-branch");
      assert.equal(auditStore.v2Task(taskId)?.stage, "withdrawn");
      assert.equal(pull?.state, "closed");
      branchDeletes.push({ branch: destination.branch, head });
      if (remoteHead === null) return "absent";
      if (remoteHead !== head)
        throw new PublishError("publish-remote-head-changed");
      remoteHead = null;
      return "deleted";
    },
    async push(_, head, previous, options) {
      expectedStep("push");
      assert.equal(remoteHead, previous);
      assert.equal(options?.taskLease, true);
      remoteHead = head;
      if (pull?.state === "open") pull = { ...pull, head };
      after("push");
    },
    async ensureReviewBase(_, _repo, oid, authorize) {
      assert.equal(oid, remoteMain);
      authorize(true);
      expectedStep("refresh-base");
    },
    async findPullRequest() {
      return pull;
    },
    async findOpenBranchPullRequest() {
      return pull?.state === "open" ? pull : null;
    },
    async readPullRequest(_, number) {
      const current =
        pull?.number === number ? pull : replacedPulls.get(number);
      assert.ok(current);
      return { ...current };
    },
    async openPullRequest(_, title, body) {
      expectedStep("create-pr");
      assert.ok(remoteHead);
      if (pull) {
        assert.equal(pull.state, "closed");
        replacedPulls.set(pull.number, pull);
      }
      text = { title, body };
      const number = pull ? pull.number + 1 : identity.number;
      pull = {
        ...identity,
        number,
        url: `https://github.com/example/docs/pull/${number}`,
        state: "open",
        head: remoteHead,
        baseHead: remoteMain,
        mergeable: "clean",
        contentDigest: pullRequestContentDigest(title, body),
      };
      after("create-pr");
    },
    async updatePullRequest(_, number, title, body) {
      expectedStep("update-pr");
      assert.ok(pull);
      assert.equal(pull.number, number);
      text = { title, body };
      pull = { ...pull, contentDigest: pullRequestContentDigest(title, body) };
      after("update-pr");
    },
    async mergePullRequest(_, number, method, head, mergeMessage) {
      expectedStep("merge");
      assert.equal(events(auditStore)[1]?.kind, "task.merge-precheck");
      assert.ok(pull);
      assert.equal(pull.number, number);
      assert.equal(pull.head, head);
      mergeCalls.push({ number, method, head });
      if (mergeMessage) mergeMessages.push(mergeMessage);
      after("merge-before-effect");
      if (method === "squash" || method === "merge")
        remoteMerge({ mergeBase: remoteMain, mergeMethod: method });
      after("merge");
    },
    async setAutoMerge() {
      throw new Error("v2 must never arm auto-merge");
    },
    async ensurePullRequestComment(_, number, comment, options) {
      expectedStep("comment-pr");
      assert.ok(pull);
      assert.equal(pull.number, number);
      assert.partialDeepStrictEqual(
        events(auditStore)[0]?.data,
        options?.onlyIfPresent
          ? { reason: "withdrawal-cancelled" }
          : { kind: "withdrawal" },
      );
      const superseded = closeComments.findLastIndex((body) =>
        options?.supersedes.includes(body),
      );
      const author = "fixture-user";
      if (options?.onlyIfPresent && superseded < 0)
        return { outcome: "skipped", author };
      if (
        closeComments
          .slice(superseded + 1)
          .some((body) => body === comment || body === options?.equivalentBody)
      )
        return { outcome: "existing", author };
      closeComments.push(comment);
      return { outcome: "posted", author };
    },
    async closePullRequest(_, number) {
      expectedStep("close-pr");
      assert.ok(pull);
      assert.equal(pull.number, number);
      pull = { ...pull, state: "closed" };
      after("close-pr");
    },
  };
  const git: TaskPublishGit = {
    async screen() {
      return subject;
    },
    async export(_, __, authorize) {
      authorize();
      expectedStep("export");
    },
    async repository() {
      return root;
    },
    async rebase(_, onto, authorize) {
      authorize();
      expectedStep("rebase");
      return {
        result: "clean",
        ontoMain: onto,
        sameIdentity: true,
        rebasedCommit: createHash("sha1").update(onto).digest("hex"),
        patchIdBefore: digest,
        patchIdAfter: digest,
        digest,
      };
    },
  };
  function checkPassed(head: string) {
    const runId = store.beginCheckRun({
      taskId,
      name: "verification",
      location: "verification-vm",
      mode: "gate",
      point: "before-ai-review",
      commit: head,
      digest: stage().checkDigest!,
    });
    store.workflowWrite((db, audit) =>
      finishCheckRun(db, audit, {
        runId,
        status: "passed",
        result: { tests: "All tests passed" },
      }),
    );
  }
  function ready(
    base = main,
    head = candidate,
    diff = digest,
    version = checkVersion,
    legacyCheck = true,
  ) {
    store.transitionV2Task(taskId, stage().revision, {
      stage: "human-review",
      reason: "review-pass",
      holdReason: null,
      branch: taskBranch(taskId),
      baseMainCommit: base,
      candidateCommit: head,
      candidateDigest: diff,
      checkDigest: version,
    });
    if (legacyCheck) checkPassed(head);
  }
  function remoteMerge(changes: Partial<PublishPullRequest> = {}) {
    assert.ok(pull);
    remoteMain = mergedHead;
    pull = {
      ...pull,
      state: "merged",
      mergeBase: main,
      mergeCommit: mergedHead,
      mergeMethod: "squash",
      mergedAt: new Date(Date.now() + 1000).toISOString(),
      ...changes,
    };
  }
  return {
    ...db,
    observeAuditFrom: (source: typeof store) => {
      auditStore = source;
    },
    provider,
    git,
    title: () => text.title,
    body: () => text.body,
    goalId,
    taskId,
    stage,
    events,
    mutations,
    mergeCalls,
    mergeMessages,
    branchDeletes,
    branchHead: () => remoteHead,
    closeComments,
    ready,
    checkPassed,
    crashAfter: (step: string) => {
      crash = {
        step,
        timing: "after",
        interrupt: () => {
          throw new Error("simulated crash after remote success");
        },
      };
    },
    crashBefore: (step: string, interrupt: () => never) => {
      crash = { step, timing: "before", interrupt };
    },
    main: (head: string) => {
      remoteMain = head;
      if (pull?.state === "open") pull = { ...pull, baseHead: head };
    },
    pr: () => pull,
    editPr: (title: string, body: string) => {
      assert.ok(pull);
      pull = {
        ...pull,
        title,
        body,
        contentDigest: pullRequestContentDigest(title, body),
      };
    },
    prState: (pr: Partial<PublishPullRequest>) => {
      assert.ok(pull);
      pull = { ...pull, ...pr };
    },
    merge: remoteMerge,
    action: (
      action: Parameters<typeof store.operatorV2TaskAction>[2],
      note?: string,
      merge?: "squash" | "merge",
    ) =>
      store.operatorV2TaskAction(
        taskId,
        stage().revision,
        action,
        "operator-ui",
        note,
        merge,
        merge && store.v2TaskOperatorView(taskId)?.merge?.reviewDigest,
      ),
    authorizeMerge: (
      method: "squash" | "merge" | "rebase" = "squash",
      revision = stage().revision,
    ) =>
      store.operatorV2TaskMerge(
        taskId,
        revision,
        method,
        "operator-ui",
        store.v2TaskOperatorView(taskId)?.merge?.reviewDigest,
      ),
    remote: (head: string | null) => {
      remoteHead = head;
    },
    advanceClock: (ms: number) => {
      now += ms;
    },
    checkVersion: (version: string) => {
      currentCheck = version;
    },
    verificationVersion: (version: string) => {
      verificationVersion = version;
    },
    changeAutoMergeRule: (rule: NonNullable<typeof autoMergeRule>) => {
      autoMergeRule = rule;
    },
    wakes: () => wakes,
    publisher: (
      activeStore = store,
      taskGit = git,
      enabled = true,
      recoveryDeadlineMs?: number,
      taskProvider = provider,
      recoveryBudget?: TaskRecoveryBudget,
      onError?: (error: unknown) => void,
    ) => {
      configureVersions(activeStore);
      return new TaskPublisher({
        store: activeStore,
        provider: taskProvider,
        git: taskGit,
        directory: root,
        config: { enabled, autoMerge: "squash" },
        clock: () => now,
        ...(recoveryBudget && { recoveryBudget }),
        ...(recoveryDeadlineMs !== undefined && { recoveryDeadlineMs }),
        ...(onError && { onError }),
        wakeConductor: () => {
          wakes++;
        },
      });
    },
  };
}

type InboxFixture = ReturnType<typeof fixture>;
type Wait = NonNullable<
  NonNullable<ReturnType<InboxFixture["store"]["v2TaskOperatorView"]>>["wait"]
>;

class CrashSweepInterrupted extends Error {}

function traceEventInserts(
  store: InboxFixture["store"],
  failAt = Number.POSITIVE_INFINITY,
) {
  const trace = { inserts: [] as string[], phase: "plan", interrupted: false };
  store.workflowRead((db) => {
    // Bun SQLite's function records attempted writes even when the transaction
    // rolls back. The TEMP trigger disappears when this connection closes.
    const sqlite = db as typeof db & {
      function(
        name: string,
        callback: (kind: string, data: string) => number,
      ): void;
    };
    sqlite.function("crash_sweep", (kind, data) => {
      // The interrupted writer stays unavailable until the current turn ends.
      if (trace.interrupted) return 1;
      const { step, to } = JSON.parse(data) as { step?: string; to?: string };
      const detail = step ?? to;
      trace.inserts.push(
        `${trace.phase}: ${kind}${detail ? `/${detail}` : ""}`,
      );
      trace.interrupted = trace.inserts.length === failAt;
      return Number(trace.interrupted);
    });
    db.exec(`
      CREATE TEMP TRIGGER crash_sweep_event BEFORE INSERT ON events
      WHEN crash_sweep(NEW.kind, NEW.data)
      BEGIN SELECT RAISE(ABORT, 'injected event write failure'); END;
    `);
  });
  return trace;
}

async function driveCrashSweep(
  local: ReturnType<typeof conductorFixture>,
  remote: InboxFixture,
  store: InboxFixture["store"],
  trace?: ReturnType<typeof traceEventInserts>,
) {
  const { taskId } = local;
  assert.equal(remote.taskId, taskId);
  remote.observeAuditFrom(store);
  const conductor = local.conductor(store);
  remote.checkVersion(conductorCheckVersion);
  remote.verificationVersion(conductorCheckVersion);
  const publisher = remote.publisher(store);
  try {
    for (let turn = 0; turn < 20; turn++) {
      const state = store.knownV2Task(taskId)!;
      if (state.stage === "done") break;
      if (trace) trace.phase = state.stage;
      const view = store.v2TaskOperatorView(taskId)!;
      const wait = view.wait?.waitingFor;
      try {
        if (wait === "human-review") {
          store.operatorV2TaskAction(
            taskId,
            state.revision,
            "approve",
            "operator-ui",
          );
        } else if (wait === "human-merge") {
          store.operatorV2TaskMerge(
            taskId,
            state.revision,
            "squash",
            "operator-ui",
            view.merge?.reviewDigest,
          );
        } else if (view.wait?.nextAutomatic === null) {
          break;
        } else if (
          state.stage === "human-review" ||
          state.stage === "merge-queue"
        ) {
          await publisher.tick();
        } else {
          await conductor.tick();
        }
      } catch (error) {
        // The PR transaction appends audit rows inside a workflowRead callback.
        const blockedWrite =
          error instanceof OrchestratorStoreError &&
          ["write-failed", "read-failed"].includes(error.code);
        if (
          !trace?.interrupted ||
          (!blockedWrite && !(error instanceof CrashSweepInterrupted))
        )
          throw error;
      }
      if (trace?.interrupted) return;
    }
    return store.knownV2Task(taskId)!;
  } finally {
    await conductor.stop();
  }
}

function assertCrashSweepAudit(
  remote: InboxFixture,
  store: InboxFixture["store"],
  interruptedStep?: string,
) {
  const events = remote.events(store).map(({ kind, data }) => ({
    kind,
    data: data as { step?: string; operationId?: string; state?: string },
  }));
  const pr = remote.pr();
  const merged = Number(pr?.state === "merged");
  const remoteCalls = (step: string) =>
    remote.mutations.filter((mutation) => mutation === step).length;
  for (const step of ["push", "create-pr", "merge"]) {
    assert.ok(remoteCalls(step) <= 1, `${step}: duplicate remote operation`);
  }
  assert.equal(Number(remote.branchHead() !== null), remoteCalls("push"));
  assert.equal(Number(pr !== null), remoteCalls("create-pr"));
  assert.equal(merged, remoteCalls("merge"));
  if (interruptedStep === "export") {
    assert.equal(remoteCalls("export"), 1);
    assert.equal(
      events.filter(
        ({ kind, data }) =>
          kind === "task.publish-authorized" && data.step === "export",
      ).length,
      2,
    );
  }
  const outcomes = [
    {
      step: "push",
      count: remoteCalls("push"),
      evidence: { remoteHead: remote.branchHead() },
    },
    {
      step: "create-pr",
      count: remoteCalls("create-pr"),
      evidence: { number: pr?.number, remoteHead: pr?.head, state: "open" },
    },
    {
      step: "merge",
      count: merged,
      evidence: {
        number: pr?.number,
        remoteHead: pr?.head,
        mergeCommit: pr?.mergeCommit,
        state: "merged",
        intentMatched: true,
      },
    },
    {
      step: "observe-merge",
      count: merged,
      evidence: {
        number: pr?.number,
        remoteHead: pr?.head,
        mergeCommit: pr?.mergeCommit,
        state: "merged",
      },
    },
  ];
  for (const { step, count, evidence } of outcomes) {
    const authorizations = events.filter(
      ({ kind, data }) =>
        kind === "task.publish-authorized" && data.step === step,
    );
    assert.equal(
      authorizations.length,
      count + Number(step === interruptedStep),
      `${step}: unexpected authorization count`,
    );
    assert.ok(
      !events.some(
        ({ kind, data }) =>
          kind === "task.publish-failed" && data.step === step,
      ),
    );
    const results = events.filter(
      (event) =>
        event.kind === "task.publish-result" && event.data.step === step,
    );
    // The merge command acknowledgement can be lost. Its reconciled result
    // still needs to match the same intent and remote merge.
    const acknowledgements =
      step === "merge"
        ? results.filter(({ data }) => data.state === "accepted")
        : [];
    assert.ok(acknowledgements.length <= remoteCalls("merge"));
    const unsentMerge = results.filter(
      ({ data }) => step === "merge" && data.state === "open",
    );
    assert.equal(
      unsentMerge.length,
      Number(step === "merge" && interruptedStep === step),
    );
    for (const result of unsentMerge) {
      assert.partialDeepStrictEqual(result.data, {
        operationId: authorizations.at(-1)?.data.operationId,
        accepted: false,
        reason: "not-merged",
        remoteHead: pr?.head,
      });
      assert.ok(
        events.indexOf(result) < events.indexOf(authorizations.at(-1)!),
      );
      assert.ok(events.indexOf(result) > events.indexOf(authorizations[0]!));
    }
    const settlements = results.filter(
      (result) =>
        !acknowledgements.includes(result) && !unsentMerge.includes(result),
    );
    assert.equal(
      settlements.length,
      count,
      `${step}: remote operation and audit disagree`,
    );
    for (const result of [...acknowledgements, ...settlements]) {
      assert.ok(result.data.operationId);
      assert.equal(
        result.data.operationId,
        authorizations[0]?.data.operationId,
        `${step}: mismatched authorization`,
      );
      assert.ok(events.indexOf(result) < events.indexOf(authorizations[0]!));
      assert.partialDeepStrictEqual(
        result.data,
        acknowledgements.includes(result)
          ? { number: pr?.number, head: pr?.head, accepted: true }
          : evidence,
      );
    }
  }
}

async function assertCrashSweepRecovery(
  local: ReturnType<typeof conductorFixture>,
  remote: InboxFixture,
  interruptedStep?: string,
) {
  using reopened = await reopenAfterSchedulerStop(local);
  const { store } = reopened;
  const state = await driveCrashSweep(local, remote, store);
  assert.equal(
    state?.stage,
    "done",
    `Task stalled at ${state?.stage} (hold: ${state?.holdReason})`,
  );
  assert.equal(store.getTask(local.taskId)?.status, "succeeded");
  assert.equal(remote.pr()?.state, "merged");
  assertCrashSweepAudit(remote, store, interruptedStep);

  const terminal = store
    .listEvents({ subjectId: local.taskId, limit: 40 })
    .find(
      ({ kind, data }) =>
        kind === "task.stage-changed" &&
        (data as { to?: string }).to === "done",
    );
  assert.ok(terminal);
  assert.deepEqual(store.getGoalNote(local.goalId)?.sections["host-records"], [
    {
      provenance: {
        writer: "conductor",
        trust: "host-record",
        sourceRecordId: terminal.id,
        taskId: local.taskId,
        executionId: null,
        timestampMs: Date.parse(terminal.at),
      },
      stage: "done",
    },
  ]);
}

test(
  "Task crash sweep from plan through merge",
  { timeout: 60_000 },
  async () => {
    using baseline = conductorFixture();
    const original = fixture({ db: baseline, goalId: baseline.goalId });
    startTestScheduler(baseline.store);
    const trace = traceEventInserts(baseline.store);
    const run = await driveCrashSweep(
      baseline,
      original,
      baseline.store,
      trace,
    );
    assert.equal(run?.stage, "done");
    assert.deepEqual(
      original.mutations.filter((step) => step !== "export"),
      ["push", "create-pr", "merge"],
    );
    assertCrashSweepAudit(original, baseline.store);

    assert.equal(trace.inserts.length, 70);
    assert.equal(
      trace.inserts.filter((event) => event.endsWith(": goal.note-written"))
        .length,
      1,
    );
    for (const [index, event] of trace.inserts.entries()) {
      const ordinal = index + 1;
      try {
        using local = conductorFixture();
        const remote = fixture({ db: local, goalId: local.goalId });
        startTestScheduler(local.store);
        const fault = traceEventInserts(local.store, ordinal);
        await driveCrashSweep(local, remote, local.store, fault);
        assert.ok(fault.interrupted, "the target INSERT was not reached");
        assert.deepEqual(fault.inserts, trace.inserts.slice(0, ordinal));
        await assertCrashSweepRecovery(local, remote);
      } catch (cause) {
        throw new Error(`INSERT #${ordinal} ${event}`, { cause });
      }
    }
  },
);

for (const step of ["export", "push", "create-pr", "merge"]) {
  test(`Task crash sweep: authorized ${step}, before the effect`, async () => {
    using local = conductorFixture();
    const remote = fixture({ db: local, goalId: local.goalId });
    startTestScheduler(local.store);
    const fault = traceEventInserts(local.store);
    remote.crashBefore(step, () => {
      fault.interrupted = true;
      throw new CrashSweepInterrupted();
    });
    await driveCrashSweep(local, remote, local.store, fault);
    assert.ok(fault.interrupted, "the target operation was not reached");
    assert.ok(!remote.mutations.includes(step));
    assert.partialDeepStrictEqual(remote.events()[0], {
      kind: "task.publish-authorized",
      data: { step },
    });
    await assertCrashSweepRecovery(local, remote, step);
  });
}

for (const [actor, observation] of [
  ["Executor", "workerObservation"],
  ["Check", "verifyObservation"],
  ["Reviewer", "reviewerObservation"],
] as const) {
  test(`Task crash sweep: while ${actor} is running`, async () => {
    let interruptedRun: string | undefined;
    using local = conductorFixture({
      [observation](run: string) {
        if (interruptedRun) return;
        assert.equal(local.store.getExecution(run)?.status, "running");
        interruptedRun = run;
        fault.interrupted = true;
        throw new CrashSweepInterrupted();
      },
    });
    const remote = fixture({ db: local, goalId: local.goalId });
    startTestScheduler(local.store);
    const fault = traceEventInserts(local.store);
    await driveCrashSweep(local, remote, local.store, fault);
    assert.ok(interruptedRun, "the target actor was not reached");
    assert.equal(local.store.getExecution(interruptedRun)?.status, "running");
    await assertCrashSweepRecovery(local, remote);
  });
}

async function assertTaskInbox(
  f: InboxFixture,
  wait: Wait | undefined,
  seen = false,
) {
  const source = { store: f.store, target: "test" };
  const matches = ({
    kind,
    subject,
  }: Pick<ReturnType<typeof projectInbox>[number], "kind" | "subject">) =>
    subject.taskId === f.taskId &&
    (kind === "task-v2-held" ||
      kind === "task-v2-review" ||
      kind === "task-v2-merge");
  const operator = projectOperatorInbox(source).filter(matches);
  const concierge = (await conciergeInbox(source)).filter(matches);
  const expectedCount = Number(wait?.nextAutomatic === null);
  assert.equal(operator.length, expectedCount);
  assert.deepEqual(
    concierge.map(({ id }) => id),
    operator.map(({ id }) => id),
  );
  for (const item of [...operator, ...concierge]) {
    assert.equal(item.weight, "action");
    assert.equal(item.state, seen ? "seen" : "open");
  }
  return operator[0];
}

test("Inbox follows the wait for every Conductor stage", async () => {
  for (const stage of stages) {
    using f = fixture();
    f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage,
      baseMainCommit: main,
      candidateCommit: candidate,
      reason: "fixture",
    });
    assert.equal(f.stage().stage, stage);
    await assertTaskInbox(f, f.store.v2TaskOperatorView(f.taskId)!.wait);
  }
});

const fixedHoldCodes = Object.values(stopCodesByKind)
  .flat()
  .map(stopCodeToWire);

const recoverableHoldCodes = {
  "rate-limited": true,
  "rate-limit": true,
  "transient-stage-retry": true,
  "host-network-outage": true,
} satisfies Record<
  Exclude<StopInput["code"], (typeof fixedHoldCodes)[number]>,
  true
>;

test(
  "Inbox follows all classified holds, legacy aliases and unknown codes",
  { timeout: 15_000 },
  async () => {
    using f = fixture();
    const automatic = new Map([
      ["investigator-replan", "investigator-replan"],
      ["scope-replan", "scope-replan"],
      ["withdraw-pending", "withdraw-task-pr"],
      ["planner-overturn-pending", "apply-planner-overturn"],
    ]);
    // The journal stores free-form reasons from actors and older releases.
    // Enumerate the classifier's vocabulary and exercise the open-ended fallback.
    for (const holdReason of [
      ...fixedHoldCodes,
      ...Object.keys(recoverableHoldCodes),
      "future-actor-error",
    ]) {
      f.store.transitionV2Task(f.taskId, f.stage().revision, {
        stage: holdReason === "check-approval-required" ? "check" : "implement",
        baseMainCommit: main,
        candidateCommit: candidate,
        reason: holdReason,
        holdReason,
      });
      const { wait } = f.store.v2TaskOperatorView(f.taskId)!;
      assert.ok(wait, holdReason);
      assert.equal(
        wait.nextAutomatic,
        automatic.get(holdReason) ?? null,
        holdReason,
      );
      await assertTaskInbox(f, wait);
    }
  },
);

test("Inbox treats base-unavailable as an automatic retry only during planning", async () => {
  using f = fixture();
  for (const stage of stages) {
    if (stage === "done" || stage === "withdrawn") continue;
    f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage,
      reason: "base-unavailable",
      holdReason: "base-unavailable",
      baseMainCommit: main,
      candidateCommit: candidate,
    });
    const { wait } = f.store.v2TaskOperatorView(f.taskId)!;
    assert.equal(wait?.waitingFor, "base-unavailable", stage);
    assert.equal(
      wait.nextAutomatic,
      stage === "plan" ? "base-retry" : null,
      stage,
    );
    assert.equal(
      f.store.goalTurnFacts([f.goalId]).get(f.goalId)?.heldTasks,
      stage === "plan" ? 0 : 1,
      stage,
    );
    await assertTaskInbox(f, wait);
  }
});

async function prepareMergeWait(f: InboxFixture) {
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  await publisher.tick();
}

const waitCases = {
  publisher: { human: false, setup: (f) => f.ready() },
  "human-review": {
    human: true,
    async setup(f) {
      f.ready();
      await f.publisher().tick();
    },
  },
  "human-merge": { human: true, setup: prepareMergeWait },
  "merge-authorization": {
    human: true,
    async setup(f) {
      goalSwitch(f, "squash");
      f.provider.baseEnforcement = async () => "unknown";
      await prepareMergeWait(f);
    },
  },
  "merge-queue": {
    human: false,
    setup(f) {
      f.store.transitionV2Task(f.taskId, f.stage().revision, {
        stage: "merge-queue",
        baseMainCommit: main,
        candidateCommit: candidate,
        reason: "fixture",
      });
    },
  },
  "host-merge": {
    human: false,
    async setup(f) {
      await prepareMergeWait(f);
      f.authorizeMerge();
    },
  },
  "remote-checks": {
    human: false,
    setup: (f) => recordInboxMergeWait(f, "checks-pending"),
  },
  "merge-fence": {
    human: false,
    setup: (f) => recordInboxMergeWait(f, "merge-fence"),
  },
  "merge-commit-pending": {
    human: false,
    setup(f) {
      f.store.workflowWrite((_db, audit) =>
        audit.append("task.merge-commit-pending", "task", f.taskId, {
          number: prIdentity.number,
          deadline: Date.now() + 60_000,
        }),
      );
    },
  },
  investigator: {
    human: false,
    setup(f) {
      f.store.transitionV2Task(f.taskId, f.stage().revision, {
        stage: "implement",
        baseMainCommit: main,
        reason: "no-changes",
        holdReason: "no-changes",
      });
      f.store.workflowWrite((_db, audit) =>
        audit.append("task.investigator-started", "task", f.taskId, {
          revision: f.stage().revision,
          executionId: "fixture",
          attachment: false,
        }),
      );
    },
  },
  "review-concern": {
    human: false,
    setup(f) {
      f.store.transitionV2Task(f.taskId, f.stage().revision, {
        stage: "ai-review",
        baseMainCommit: main,
        candidateCommit: candidate,
        reason: "review-concern",
        holdReason: "review-concern",
      });
    },
  },
  planner: { human: false, setup: (f) => recordInboxQuestion(f, false) },
  "operator-answer": {
    human: true,
    setup: (f) => recordInboxQuestion(f, true),
  },
  "retry-time": { human: false, setup: (f) => recordInboxRecovery(f, false) },
  "network-recovery": {
    human: false,
    setup: (f) => recordInboxRecovery(f, true),
  },
} satisfies Record<
  V2TaskWaitKind,
  { human: boolean; setup: (f: InboxFixture) => void | Promise<void> }
>;

async function recordInboxMergeWait(f: InboxFixture, reason: string) {
  await prepareMergeWait(f);
  f.authorizeMerge();
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.merge-wait", "task", f.taskId, {
      revision: f.stage().revision,
      deadline: new Date(Date.now() + 60_000).toISOString(),
      reason,
    }),
  );
}

function recordInboxQuestion(f: InboxFixture, human: boolean) {
  const state = f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "implement",
    baseMainCommit: main,
    reason: "fixture",
    holdReason: human ? "executor-question" : null,
  })!;
  f.store.workflowWrite((db, audit) =>
    saveExecutorQuestion(db, audit, state, {
      kind: human ? "specification" : "routine",
      text: "Which default should the guide document?",
      evidence: "Two defaults are documented.",
      target: "docs/guide.md",
    }),
  );
}

function recordInboxRecovery(f: InboxFixture, network: boolean) {
  const now = Date.now();
  const holdReason = network ? "host-network-outage" : "rate-limited";
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "implement",
    baseMainCommit: main,
    reason: holdReason,
    holdReason,
    recoveryWait: {
      startedAtMs: now,
      stop: {
        kind: "recoverable",
        code: holdReason,
        deadlineMs: now + 60_000,
        condition: network
          ? { kind: "condition", outageEventId: "fixture" }
          : {
              kind: "time",
              retryAtMs: now + 15_000,
              hostResponseId: "fixture",
            },
      },
    },
  });
}

for (const [kind, { human, setup }] of Object.entries(waitCases)) {
  test(`Inbox follows the ${kind} wait`, async () => {
    using f = fixture();
    await setup(f);
    const { wait } = f.store.v2TaskOperatorView(f.taskId)!;
    assert.equal(wait?.waitingFor, kind);
    assert.equal(wait?.nextAutomatic === null, human);
    const item = await assertTaskInbox(f, wait);
    if (item) {
      f.store.markInboxSeen([item.id]);
      await assertTaskInbox(f, wait, true);
    }
  });
}

test("Inbox removes a hold while a host repair is active and shows it when repair fails", async () => {
  using f = fixture();
  const held = f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "check",
    baseMainCommit: main,
    candidateCommit: candidate,
    reason: "verification-infrastructure",
    holdReason: "verification-infrastructure",
  })!;
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.repair-state", "task", f.taskId, {
      revision: held.revision,
      cause: "infrastructure",
      status: "investigating",
    }),
  );
  const wait = () => f.store.v2TaskOperatorView(f.taskId)!.wait;
  assert.equal(wait()?.nextAutomatic, "repair-result");
  await assertTaskInbox(f, wait());
  f.store.transitionV2Task(f.taskId, held.revision, {
    stage: "check",
    reason: "repair-failed",
    holdReason: "repair-failed",
  });
  assert.equal(wait()?.nextAutomatic, null);
  await assertTaskInbox(f, wait());
});

test("Goal inbox separates the active hold from automatic work and terminal states", async () => {
  // Goal has no v2 wait view. Its public status includes the derived
  // "discarding" state while the persisted status is still "active".
  for (const status of goalStatuses) {
    using f = fixture();
    const source = { store: f.store, target: "test" };
    const goalOnly = ({
      subject,
    }: Pick<ReturnType<typeof projectInbox>[number], "subject">) =>
      subject.goalId === f.goalId && !subject.taskId;
    const assertGoalInbox = async (human: boolean) => {
      for (const items of [
        projectOperatorInbox(source),
        await conciergeInbox(source),
      ]) {
        assert.equal(
          items.filter(goalOnly).some(({ weight }) => weight === "action"),
          human,
          status,
        );
      }
    };
    await assertGoalInbox(false);
    f.store.workflowWrite((_db, audit) =>
      audit.append("goal.v2-held", "goal", f.goalId, {
        reason: "invalid-answer",
      }),
    );
    await assertGoalInbox(true);
    if (status === "discarding") {
      f.ready();
      await f.publisher().tick();
      const goal = f.store.getGoal(f.goalId)!;
      f.store.discardV2Goal(goal.id, goal.ref, "operator-ui");
      await assertTaskInbox(f, f.store.v2TaskOperatorView(f.taskId)!.wait);
    } else if (status !== "active") {
      f.store.workflowWrite((db) =>
        db
          .query("UPDATE goals SET status = ? WHERE id = ?")
          .run(status, f.goalId),
      );
    }
    assert.equal(operatorGoal(f.store, f.goalId)?.status, status);
    await assertGoalInbox(status === "active");
  }
});

test("Task publication audits each mutation, includes review evidence, and completes the Goal after a human merge", async () => {
  using f = fixture();
  f.store.configureGoalPublishing({ enabled: true, autoMerge: "squash" });
  const source = { store: f.store, target: "test" };
  const taskWaits = () =>
    operatorInbox(f.store, projectInbox(source)).filter(
      ({ kind }) => kind === "task-v2-review" || kind === "task-v2-merge",
    );
  const goalRow = () =>
    operatorGoalList(f.store).find(({ id }) => id === f.goalId)!;
  assert.equal(goalRow().progress.running, 1);
  f.ready();
  assert.deepEqual(taskWaits(), []);
  assert.equal(
    f.store.v2TaskOperatorView(f.taskId)?.wait?.waitingFor,
    "publisher",
  );
  const publisher = f.publisher();
  await publisher.tick();
  assert.deepEqual(f.mutations, ["export", "push", "create-pr"]);
  assert.equal(f.title(), subject);
  assert.match(
    f.body(),
    /## Task.*Update the guide.*## Acceptance criteria.*Document the default.*## Verification.*All tests passed/s,
  );
  assert.equal(f.stage().prNumber, prIdentity.number);
  assert.equal(f.stage().stage, "human-review");
  const [review] = taskWaits();
  assert.ok(review);
  assert.partialDeepStrictEqual(review, {
    id: `task-v2-review:${f.taskId}:${f.stage().revision}`,
    kind: "task-v2-review",
    title: `Task ${review.subject.taskRef} のレビュー待ち (PR #${prIdentity.number})`,
    at: f.stage().updatedAt,
    prNumber: prIdentity.number,
    prUrl: prIdentity.url,
    weight: "action",
  });
  assert.ok(
    review.next.includes(
      `agent-bootstrap task-review ${review.subject.taskRef} approve`,
    ),
  );
  assert.ok(
    review.next.includes(
      `agent-bootstrap task-review ${review.subject.taskRef} revise --note-file <path>`,
    ),
  );
  assert.match(review.next, /API.*task\.review/);
  const taskSummary = {
    status: "awaiting-integration",
    stage: "awaiting-integration",
    workflowStage: "human-review",
    workflowHoldReason: null,
  };
  assert.partialDeepStrictEqual(operatorTask(f.store, f.taskId), taskSummary);
  assert.partialDeepStrictEqual(
    operatorTaskList(f.store, f.goalId)?.[0],
    taskSummary,
  );
  assert.partialDeepStrictEqual(
    operatorGoal(f.store, f.goalId)?.tasks[0],
    taskSummary,
  );
  assert.ok(!f.store.activityRows().some(({ taskId }) => taskId === f.taskId));
  assert.equal(f.store.getTask(f.taskId)?.status, "registered");
  assert.deepEqual(goalRow().progress, {
    total: 1,
    done: 0,
    failed: 0,
    running: 0,
    awaitingIntegration: 1,
  });
  assert.partialDeepStrictEqual(goalRow().publish, {
    autoMerge: "off",
    taskPullRequests: true,
  });
  assert.equal(f.store.goalAutoMerge(f.goalId).method, "off");
  assert.deepEqual(
    await taskReviewAction(
      f.store,
      {
        id: f.taskId,
        action: "approve",
        revision: f.stage().revision,
      },
      { kind: "actor", actor: "Executor" },
    ),
    { error: { code: "approval-forbidden" } },
  );
  for (const action of ["approve", "revise", "withdraw", "resume"] as const)
    assert.throws(
      () =>
        f.store.operatorV2TaskAction(f.taskId, f.stage().revision, action, {
          kind: "actor",
          actor: "Concierge",
        }),
      { code: "approval-forbidden" },
    );
  f.action("approve");
  assert.equal(f.stage().stage, "merge-queue");
  assert.deepEqual(taskWaits(), []);
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.mergeReady, false);
  assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId)?.wait, {
    waitingFor: "merge-queue",
    nextAutomatic: "merge-queue-check",
  });
  await publisher.tick();
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.mergeReady, true);
  assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId)?.wait, {
    waitingFor: "human-merge",
    nextAutomatic: null,
    prNumber: prIdentity.number,
    prUrl: prIdentity.url,
  });
  const [mergeWait] = taskWaits();
  assert.ok(mergeWait);
  assert.partialDeepStrictEqual(mergeWait, {
    id: `task-v2-merge:${f.taskId}:${f.stage().revision}`,
    kind: "task-v2-merge",
    at: f.stage().updatedAt,
    prNumber: prIdentity.number,
    prUrl: prIdentity.url,
    weight: "action",
  });
  assert.partialDeepStrictEqual(
    operatorNow(source)
      .goals.entries.find(({ id }) => id === f.goalId)
      ?.tasks.find(({ id }) => id === f.taskId),
    { state: "human", note: "マージ待ち" },
  );
  for (const item of [review, mergeWait]) {
    assert.equal(isPendingDecision(item), true);
    assert.equal(aiPending(item), false);
    assert.equal(classify(item), "decision");
  }
  assert.ok(
    (await conciergeInbox(source)).some(
      (item) =>
        item.id === mergeWait.id &&
        "prNumber" in item &&
        item.prNumber === prIdentity.number &&
        item.prUrl === prIdentity.url,
    ),
  );
  assert.ok(
    !operatorProblems(f.store).some(({ taskId }) => taskId === f.taskId),
  );
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.operator-action")?.data,
    {
      answerer: { kind: "human" },
      head: candidate,
      base: main,
    },
  );
  f.merge();
  await publisher.tick();
  assert.equal(f.stage().stage, "done");
  assert.equal(f.store.getTask(f.taskId)?.status, "succeeded");
  assert.equal(f.store.getGoal(f.goalId)?.status, "active");
  assert.deepEqual(taskWaits(), []);
  const goalDuringReplan = goalRow();
  assert.deepEqual(goalDuringReplan.turn, {
    owner: "ai",
    reason: { kind: "planning" },
  });
  assert.equal(goalDuringReplan.nextAction, undefined);
  assert.equal(goalListGroup(goalDuringReplan), "ai");
  const turn = f.store.nextGoalPlanningTurn()!;
  await planGoal(
    f.store,
    async () => mergedHead,
    {
      async run({ request, executionId }) {
        assert.deepEqual(goalRow().turn, {
          owner: "ai",
          reason: { kind: "planning" },
        });
        const merge = request.evidence.find(({ kind }) => kind === "merged-pr");
        assert.ok(merge, "the Publisher's own bound merge event is evidence");
        return {
          invocationId: executionId,
          answer: JSON.stringify({
            readNoteVersion: request.readNoteVersion,
            triggerEventId: request.triggerEventId,
            decision: {
              kind: "complete",
              evidence: [
                {
                  criterionId: "criterion-1",
                  refs: [{ kind: merge.kind, id: merge.id }],
                },
              ],
            },
          }),
        };
      },
      async contains() {
        return false;
      },
    },
    turn,
    () => true,
  );
  assert.equal(f.store.getGoal(f.goalId)?.status, "done");
  assert.deepEqual(goalRow().turn, {
    owner: "done",
    reason: { kind: "completed" },
  });
  const completed = projectInbox(source).find(
    ({ kind }) => kind === "goal-completed",
  );
  const completion = f.store
    .listEvents({ subjectId: f.goalId, limit: 50 })
    .find(({ kind }) => kind === "goal.v2-completed");
  assert.ok(completion);
  assert.equal(completed?.at, completion.at);
  assert.ok(
    f
      .events()
      .some(
        ({ kind, data }) =>
          kind === "task.publish-authorized" &&
          (data as { step?: string }).step === "observe-merge",
      ),
  );
});

for (const step of ["push", "create-pr", "update-pr", "close-pr"] as const)
  test(`restart reconciles a crash immediately after ${step} succeeds remotely`, async () => {
    using f = fixture();
    f.ready();
    if (step === "update-pr" || step === "close-pr") {
      await f.publisher().tick();
      if (step === "update-pr") {
        f.action("revise", "Add an example.");
        assert.equal(f.store.v2OperatorNote(f.taskId), "Add an example.");
        f.ready(main, "f".repeat(40));
      } else f.action("withdraw");
    }
    f.crashAfter(step);
    await assert.rejects(f.publisher().tick(), /simulated crash/);
    const operation = f
      .events()
      .find(
        ({ kind, data }) =>
          kind === "task.publish-authorized" &&
          (data as { step?: string }).step === step,
      );
    assert.ok(operation);
    const { operationId } = operation.data as { operationId: string };
    assert.ok(operationId);
    assert.ok(
      !f
        .events()
        .some(
          ({ kind, data }) =>
            kind === "task.publish-result" &&
            (data as { operationId?: string }).operationId === operationId,
        ),
    );
    using reopened = openTestStore(f.filename);
    await f.publisher(reopened.store).tick();
    const state = reopened.store.knownV2Task(f.taskId)!;
    assert.equal(state.prNumber, prIdentity.number);
    assert.equal(
      state.stage,
      step === "close-pr" ? "withdrawn" : "human-review",
    );
    assert.equal(f.mutations.filter((value) => value === step).length, 1);
    const audit = f
      .events(reopened.store)
      .filter(
        ({ kind, data }) =>
          kind.startsWith("task.publish-") &&
          (data as { step?: string }).step === step,
      );
    assert.equal(audit[0]?.kind, "task.publish-result");
    assert.equal(audit[1]?.kind, "task.publish-authorized");
    assert.equal(
      (audit[0]!.data as { operationId: string }).operationId,
      operationId,
    );
    assert.equal(audit[1]?.id, operation.id);
  });

for (const failure of [
  "closed",
  "stale-base",
  "wrong-head",
  "wrong-tip",
  "unapproved",
] as const)
  test(`holds a Task on ${failure} merge evidence`, async () => {
    using f = fixture();
    f.ready();
    await f.publisher().tick();
    if (failure !== "unapproved") {
      f.action("approve");
      await f.publisher().tick();
    }
    if (failure === "closed") f.prState({ state: "closed" });
    else
      f.merge({
        ...(failure === "stale-base" && { mergeBase: newMain }),
        ...(failure === "wrong-head" && { head: newMain }),
        ...(failure === "wrong-tip" && { mergeCommit: newMain }),
      });
    await f.publisher().tick();
    assert.equal(
      f.stage().holdReason,
      failure === "closed" ? "pr-closed" : "merged-unbound",
    );
    assert.equal(f.store.getGoal(f.goalId)?.status, "active");
  });

test("merge success before restart advances local state without a remote mutation", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.action("approve");
  await f.publisher().tick();
  f.merge({ mergeMethod: "merge" });
  const before = [...f.mutations];
  using reopened = openTestStore(f.filename);
  await f.publisher(reopened.store).tick();
  assert.equal(reopened.store.v2Task(f.taskId)?.stage, "done");
  assert.deepEqual(f.mutations, before);
});

test("a held v2 Goal between batches is not shown as planning", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.action("approve");
  await f.publisher().tick();
  f.merge();
  await f.publisher().tick();
  assert.equal(f.stage().stage, "done");
  const turn = () =>
    operatorGoalList(f.store).find(({ id }) => id === f.goalId)!.turn;
  assert.deepEqual(turn(), { owner: "ai", reason: { kind: "planning" } });
  f.store.workflowWrite((_db, audit) => {
    audit.append("goal.v2-held", "goal", f.goalId, {
      reason: "invalid-answer",
    });
  });
  assert.notDeepEqual(turn(), { owner: "ai", reason: { kind: "planning" } });
  assert.notEqual(turn().owner, "done");
  f.store.workflowWrite((_db, audit) => {
    audit.append("goal.v2-held", "goal", f.goalId, {
      reason: "credential-leak",
    });
  });
  assert.equal(
    f.store.editHumanGoalNote(
      f.goalId,
      f.store.getGoalNote(f.goalId)!.version,
      { text: "Add a concrete example.", change: "implementation" },
      "operator-ui",
    ),
    null,
  );
  assert.equal(f.store.goalBoundaryHoldReason(f.goalId), "credential-leak");
  assert.notDeepEqual(turn(), { owner: "ai", reason: { kind: "planning" } });
});

test("a v2 Task hold gives the Goal to the human in both implementation and review", () => {
  using f = fixture();
  f.ready();
  for (const stage of ["implement", "human-review"] as const) {
    f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage,
      reason: "fixture-hold",
      holdReason: "needs-scope",
    });
    const goal = operatorGoalList(f.store).find(({ id }) => id === f.goalId)!;
    assert.partialDeepStrictEqual(goal.progress, {
      total: 1,
      running: 0,
      awaitingIntegration: 0,
    });
    assert.deepEqual(goal.turn, {
      owner: "human",
      reason: { kind: "task-held", count: 1 },
    });
    assert.equal(goalListGroup(goal), "human");
  }
});

for (const hold of [
  "recovery wait",
  "investigator-replan",
  "active Investigator",
] as const)
  test(`a v2 ${hold} hold stays with the AI in the Goal turn and Task state`, () => {
    using f = fixture();
    f.ready();
    const now = Date.now();
    f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage: "implement",
      reason: "fixture-hold",
      holdReason:
        hold === "recovery wait"
          ? "rate-limited"
          : hold === "investigator-replan"
            ? "investigator-replan"
            : "needs-scope",
      ...(hold === "recovery wait" && {
        recoveryWait: {
          startedAtMs: now,
          stop: {
            kind: "recoverable",
            code: "rate-limited",
            deadlineMs: now + 3_600_000,
            condition: {
              kind: "time",
              retryAtMs: now + 60_000,
              hostResponseId: "fixture",
            },
          },
        } as const,
      }),
    });
    if (hold === "active Investigator")
      f.store.workflowWrite((_db, audit) => {
        audit.append("task.investigator-started", "task", f.taskId, {
          revision: f.stage().revision,
          attachment: false,
        });
      });
    assert.equal(f.store.v2HoldOwnedByAi(f.taskId), true);
    const goal = operatorGoalList(f.store).find(({ id }) => id === f.goalId)!;
    assert.notEqual(goal.turn.reason.kind, "task-held");
    const [task] = operatorGoal(f.store, f.goalId)!.tasks;
    assert.ok(task);
    assert.equal(
      taskWorkState(task, {
        blocked: false,
        needsDecision: false,
        running: false,
      }),
      "ai",
    );
  });

test("inbox merge waits drop only their own item when live versions fail", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  await publisher.tick();
  const other = f.store.proposeGoal(
    f.store.getGoal(f.goalId)!.content,
    operator,
  );
  const inbox = () => projectInbox({ store: f.store, target: "test" });
  const mergeWaitId = `task-v2-merge:${f.taskId}:${f.stage().revision}`;
  const otherId = `goal-registration:${other.id}`;
  assert.ok(inbox().some(({ id }) => id === mergeWaitId));
  f.store.configureV2MergeVersions(
    () => assert.fail("live merge check definitions are unavailable"),
    () => undefined,
  );
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.mergeReady, false);
  const items = inbox();
  assert.ok(items.every(({ id }) => id !== mergeWaitId));
  assert.ok(items.some(({ id }) => id === otherId));

  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "merge-queue",
    reason: "fixture-hold",
    holdReason: "publish-disabled",
  });
  assert.ok(inbox().some(({ kind }) => kind === "task-v2-held"));
  f.action("resume");
  const resumed = inbox();
  assert.ok(resumed.every(({ kind }) => kind !== "task-v2-merge"));
  assert.ok(resumed.some(({ id }) => id === otherId));
});

for (const change of ["review rules", "Check configuration"] as const)
  test(`the inbox merge item disappears after a ${change} change`, async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher();
    await publisher.tick();
    f.action("approve");
    await publisher.tick();
    const mergeWaitId = `task-v2-merge:${f.taskId}:${f.stage().revision}`;
    const inbox = () => projectInbox({ store: f.store, target: "test" });
    assert.ok(inbox().some(({ id }) => id === mergeWaitId));
    if (change === "review rules")
      f.changeAutoMergeRule({ mode: "ai-tier", sampleRate: 0 });
    else f.checkVersion("c".repeat(64));
    assert.equal(f.store.v2TaskOperatorView(f.taskId)?.mergeReady, false);
    assert.ok(inbox().every(({ kind }) => kind !== "task-v2-merge"));
  });

test("three clean rebases charge the recovery budget and the third produces an informational notice", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  for (const [index, onto] of [
    newMain,
    "1".repeat(40),
    "2".repeat(40),
  ].entries()) {
    await publisher.tick();
    f.action("approve");
    const old = f.stage();
    f.main(onto);
    await publisher.tick();
    const state = f.stage();
    assert.equal(state.stage, "check");
    assert.equal(state.holdReason, null);
    assert.equal(state.baseMainCommit, onto);
    assert.notEqual(state.candidateCommit, old.candidateCommit);
    assert.equal(state.roundTrips, 0);
    assert.equal(state.collisions, 0);
    assert.equal(state.journalAttempt, index + 1);
    assert.equal(f.store.nextStartableV2Task()?.stage, "check");
    assert.equal(
      f.store.workflowRead((db) => v2RecordedRecoveryUsage(db, f.taskId))
        ?.attempts,
      index + 1,
    );
    assert.partialDeepStrictEqual(
      f.events().find(({ kind }) => kind === "task.recovery-attempt")?.data,
      {
        kind: "clean-rebase-rerun",
        cause: {
          stage: "merge-queue",
          target: `${old.baseMainCommit}→${onto}`,
          evidence: digest,
        },
      },
    );
    const notices = projectInbox({ store: f.store, target: "test" }).filter(
      ({ kind }) => kind === "task-v2-merge-queue-notice",
    );
    assert.equal(notices.length, index === 2 ? 1 : 0);
    if (index === 2) {
      assert.partialDeepStrictEqual(notices[0], {
        weight: "info",
        prUrl: prIdentity.url,
      });
      assert.equal(
        f.events().filter(({ kind }) => kind === "task.merge-queue-notice")
          .length,
        1,
      );
    }
    if (index < 2) f.ready(onto, state.candidateCommit!);
  }
  assert.equal(f.mutations.filter((step) => step === "push").length, 3);
  assert.equal(f.mutations.filter((step) => step === "create-pr").length, 1);
  assert.equal(f.mutations.filter((step) => step === "update-pr").length, 2);
});

test("publish intent failure prevents the matching side effect", async () => {
  for (const step of [
    "export",
    "push",
    "create-pr",
    "update-pr",
    "close-pr",
    "observe-merge",
  ]) {
    using f = fixture();
    f.ready();
    if (
      step === "update-pr" ||
      step === "close-pr" ||
      step === "observe-merge"
    ) {
      await f.publisher().tick();
      if (step === "update-pr") {
        f.action("revise", "Add an example.");
        f.ready(main, "f".repeat(40));
      } else if (step === "close-pr") {
        f.action("withdraw");
      } else {
        f.action("approve");
        await f.publisher().tick();
        f.merge();
      }
    }
    f.store.workflowRead((db) =>
      db.exec(`
      CREATE TRIGGER refuse_publish BEFORE INSERT ON events
      WHEN NEW.kind = 'task.publish-authorized' AND json_extract(NEW.data, '$.step') = '${step}'
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
    `),
    );
    await assert.rejects(f.publisher().tick(), { code: "write-failed" });
    assert.ok(!f.mutations.includes(step));
    assert.notEqual(f.stage().stage, "done");
    assert.notEqual(f.stage().stage, "withdrawn");
  }
});

test("a pending Task proposal prevents Goal completion and shows operator attention", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.action("approve");
  await f.publisher().tick();
  f.store.setProjectDefaults({ "task-registration": "human" }, operator);
  const content = f.store.getTask(f.taskId)!.content;
  const next = f.store.proposeTask(
    { ...content, title: "Follow-up" },
    { kind: "host" },
  );
  assert.equal(next.status, "pending");
  f.merge();
  await f.publisher().tick();
  assert.equal(f.stage().stage, "done");
  assert.equal(f.store.getGoal(f.goalId)?.status, "active");
  assert.ok(
    f.store
      .inboxRows(false, "", true)
      .some(
        ({ goalId, code }) =>
          goalId === f.goalId && code === "pending-task-proposal",
      ),
  );
  f.store.decide(next.id, {
    decision: "reject",
    answerer: human,
    digest: next.digest,
  });
  await f.publisher().tick();
  assert.equal(f.store.getGoal(f.goalId)?.status, "active");
});

for (const finish of ["merge", "withdraw"] as const) {
  test(`mid-advisory Task publication can open a PR and ${finish}`, async () => {
    using f = fixture();
    f.ready();
    const reservation = f.store.reserveConductorExecution(randomUUID(), {
      work: "advisory-check",
      task: f.stage(),
    })!;
    const { runId, environment } = f.store.runConductorExecution(
      reservation,
      () => {
        const runId = f.store.beginCheckRun({
          taskId: f.taskId,
          name: "advice",
          location: "verification-vm",
          mode: "advisory",
          point: "before-ai-review",
          commit: candidate,
        });
        f.store.conductorWrite((_db, audit) =>
          audit.append("check.advisory-attempt", "task", f.taskId, {
            runId,
            conductorExecutionId: reservation.id,
          }),
        );
        return {
          runId,
          environment: startAdvisoryEnvironment(f.store, f.taskId),
        };
      },
    );
    try {
      const publisher = f.publisher();
      await publisher.tick();
      assert.deepEqual(f.mutations, ["export", "push", "create-pr"]);
      if (finish === "merge") {
        f.action("approve", undefined, "squash");
        await publisher.tick();
        assert.equal(f.stage().stage, "done");
        assert.equal(f.mergeCalls.length, 1);
      } else {
        f.action("withdraw");
        await publisher.tick();
        assert.equal(f.stage().stage, "withdrawn");
        assert.equal(f.pr()?.state, "closed");
        assert.equal(f.branchHead(), null);
      }
      assert.equal(f.store.getExecution(environment)?.status, "running");
    } finally {
      f.store.finishExecution(environment, "succeeded");
      f.store.workflowWrite((db, audit) =>
        finishCheckRun(db, audit, { runId, status: "interrupted" }),
      );
      f.store.settleConductorExecution(reservation, {
        executionId: reservation.id,
        outcome: "interrupted",
      });
    }
  });
}

test("withdrawal closes the PR and a withdrawn-only Goal returns to planning", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.action("withdraw");
  assert.equal(f.stage().holdReason, "withdraw-pending");
  await f.publisher().tick();
  assert.equal(f.pr()?.state, "closed");
  assert.equal(f.stage().stage, "withdrawn");
  assert.equal(f.branchHead(), null);
  assert.equal(f.store.getGoal(f.goalId)?.status, "active");
  assert.equal(f.store.nextGoalPlanningTurn()?.goal.id, f.goalId);
});

test("already-applied withdrawal audits the comment, close and leased branch deletion in order", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  f.main(newMain);
  f.git.rebase = async (_, ontoMain, authorize) => {
    authorize();
    return { result: "already-applied", ontoMain, patchIdBefore: digest };
  };
  await publisher.tick();
  await publisher.tick();

  const branch = `ab/${f.store.getTask(f.taskId)!.ref.toLowerCase()}-${f.taskId.slice(0, 8)}`;
  assert.deepEqual(f.branchDeletes, [{ branch, head: candidate }]);
  assert.equal(f.branchHead(), null);
  const events = [...f.events()].reverse();
  const relevant = events.flatMap(({ kind, data }) => {
    const { step } = data as { step?: string };
    return step && ["comment-pr", "close-pr", "delete-branch"].includes(step)
      ? [[kind, step]]
      : [];
  });
  assert.deepEqual(relevant, [
    ["task.publish-authorized", "comment-pr"],
    ["task.publish-result", "comment-pr"],
    ["task.publish-authorized", "close-pr"],
    ["task.publish-result", "close-pr"],
    ["task.publish-authorized", "delete-branch"],
    ["task.publish-result", "delete-branch"],
  ]);
  assert.partialDeepStrictEqual(commentResults(f)[0]?.data, {
    state: "reconciled",
    comment: "posted",
    author: "fixture-user",
  });
  assert.partialDeepStrictEqual(events.at(-1)?.data, {
    result: "deleted",
    head: candidate,
  });
  const mutations = [...f.mutations];
  await publisher.tick();
  assert.deepEqual(f.mutations, mutations);
  assert.deepEqual([...f.events()].reverse(), events);
});

function commentResults(f: ReturnType<typeof fixture>) {
  return f
    .events()
    .filter(
      ({ kind, data }) =>
        kind === "task.publish-result" &&
        (data as { step?: string }).step === "comment-pr",
    );
}

test("withdrawal resumes after a legacy comment result without outcome or author", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.main(newMain);
  f.git.rebase = async (_, ontoMain, authorize) => {
    authorize();
    return { result: "already-applied", ontoMain, patchIdBefore: digest };
  };
  await publisher.tick();
  f.crashAfter("close-pr");
  await assert.rejects(publisher.tick(), /simulated crash/);
  f.store.workflowRead((db) =>
    db.exec(`
      DROP TRIGGER events_no_update;
      UPDATE events SET data = json_remove(data, '$.comment', '$.author')
        WHERE kind = 'task.publish-result' AND json_extract(data, '$.step') = 'comment-pr';
    `),
  );
  const [result] = commentResults(f);
  assert.partialDeepStrictEqual(result?.data, { state: "reconciled" });
  assert.ok(!Object.hasOwn(result!.data as object, "comment"));
  assert.ok(!Object.hasOwn(result!.data as object, "author"));

  await f.publisher().tick();
  assert.equal(f.stage().stage, "withdrawn");
  assert.deepEqual(commentResults(f), [result]);
  assert.equal(f.mutations.filter((step) => step === "comment-pr").length, 1);
});

test("withdrawal cleanup records a terminal skip when the remote head moves after close", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("withdraw");
  const close = f.provider.closePullRequest;
  f.provider.closePullRequest = async (...args) => {
    await close(...args);
    f.remote(newMain);
  };
  await publisher.tick();

  assert.partialDeepStrictEqual(f.events()[0], {
    kind: "task.publish-result",
    data: {
      step: "delete-branch",
      result: "skipped",
      code: "publish-remote-head-changed",
    },
  });
  assert.equal(f.branchHead(), newMain);
  const withdrawn = f.stage();
  assert.equal(withdrawn.stage, "withdrawn");
  assert.equal(withdrawn.holdReason, null);
  f.advanceClock(60_000);
  await f.publisher().tick();
  assert.equal(f.branchDeletes.length, 1);
  assert.deepEqual(f.stage(), withdrawn);
});

test("a confirmed close at a head known only from push intent does not authorize deletion", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.action("revise", "Add an example.");
  const next = "f".repeat(40);
  f.ready(main, next);
  f.crashAfter("push");
  await assert.rejects(f.publisher().tick(), /simulated crash/);
  f.action("withdraw");
  await f.publisher().tick();

  assert.equal(f.stage().stage, "withdrawn");
  assert.equal(f.branchHead(), next);
  assert.deepEqual(f.branchDeletes, []);
  assert.partialDeepStrictEqual(f.events()[0], {
    kind: "task.publish-result",
    data: {
      step: "delete-branch",
      result: "skipped",
      code: "publish-branch-ownership-unconfirmed",
    },
  });
});

test("branch deletion failures back off across restart while the Task stays withdrawn", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("withdraw");
  const remove = f.provider.deleteBranch;
  let attempts = 0;
  f.provider.deleteBranch = async (...args) => {
    if (++attempts <= 2) throw new PublishError("publish-branch-delete-failed");
    return remove(...args);
  };
  await publisher.tick();
  const withdrawn = f.stage();
  assert.equal(withdrawn.stage, "withdrawn");
  assert.equal(withdrawn.holdReason, null);
  assert.partialDeepStrictEqual(f.events()[0], {
    kind: "task.publish-failed",
    data: {
      step: "delete-branch",
      code: "publish-branch-delete-failed",
      retryDelayMs: 15_000,
    },
  });

  const restarted = f.publisher();
  f.advanceClock(14_999);
  await restarted.tick();
  assert.equal(attempts, 1);
  f.advanceClock(1);
  await restarted.tick();
  assert.equal(attempts, 2);
  assert.partialDeepStrictEqual(f.events()[0], {
    kind: "task.publish-failed",
    data: { step: "delete-branch", retryDelayMs: 30_000 },
  });
  f.advanceClock(29_999);
  await restarted.tick();
  assert.equal(attempts, 2);
  f.advanceClock(1);
  await restarted.tick();
  assert.equal(attempts, 3);
  assert.equal(f.branchHead(), null);
  assert.partialDeepStrictEqual(f.events()[0], {
    kind: "task.publish-result",
    data: { step: "delete-branch", result: "deleted" },
  });
  assert.deepEqual(f.stage(), withdrawn);
});

test("restart retries a branch deletion missing its result and accepts an absent branch", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("withdraw");
  f.store.workflowRead((db) =>
    db.exec(`
      CREATE TRIGGER refuse_delete_result BEFORE INSERT ON events
      WHEN NEW.kind = 'task.publish-result' AND json_extract(NEW.data, '$.step') = 'delete-branch'
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
    `),
  );
  await publisher.tick();
  assert.equal(f.branchHead(), null);
  assert.equal(f.stage().stage, "withdrawn");
  const intent = f.events()[0]!;
  assert.partialDeepStrictEqual(intent, {
    kind: "task.publish-authorized",
    data: { step: "delete-branch", head: candidate },
  });
  f.store.workflowRead((db) => db.exec("DROP TRIGGER refuse_delete_result"));
  using reopened = openTestStore(f.filename);
  await f.publisher(reopened.store, undefined, false).tick();
  assert.equal(f.branchDeletes.length, 1);
  const restarted = f.publisher(reopened.store);
  await restarted.tick();
  assert.equal(f.branchDeletes.length, 2);
  assert.partialDeepStrictEqual(f.events(reopened.store)[0], {
    kind: "task.publish-result",
    data: {
      step: "delete-branch",
      result: "absent",
      operationId: (intent.data as { operationId: string }).operationId,
    },
  });
  await restarted.tick();
  assert.equal(f.branchDeletes.length, 2);
});

test("a failed branch deletion authorization leaves the withdrawn Task and branch intact", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("withdraw");
  f.store.workflowRead((db) =>
    db.exec(`
      CREATE TRIGGER refuse_delete_authorization BEFORE INSERT ON events
      WHEN NEW.kind = 'task.publish-authorized' AND json_extract(NEW.data, '$.step') = 'delete-branch'
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
    `),
  );
  await publisher.tick();
  assert.equal(f.stage().stage, "withdrawn");
  assert.equal(f.stage().holdReason, null);
  assert.deepEqual(f.branchDeletes, []);
  assert.equal(f.branchHead(), candidate);
});

async function closeWithCleanupDeferred(f: ReturnType<typeof fixture>) {
  f.ready();
  await f.publisher().tick();
  f.action("withdraw");
  const assertScheduling = f.store.assertGoalScheduling;
  f.store.assertGoalScheduling = (goalId) => {
    if (f.stage().stage === "withdrawn")
      throw new OrchestratorStoreError("integration-uncertain");
    assertScheduling.call(f.store, goalId);
  };
  try {
    await f.publisher().tick();
  } finally {
    f.store.assertGoalScheduling = assertScheduling;
  }
  assert.equal(f.stage().stage, "withdrawn");
  assert.equal(f.pr()?.state, "closed");
  assert.equal(f.branchHead(), candidate);
  assert.deepEqual(branchCleanupEvents(f), []);
}

function branchCleanupEvents(f: ReturnType<typeof fixture>) {
  return f
    .events()
    .filter(({ data }) => (data as { step?: string }).step === "delete-branch");
}

for (const [label, authorizationEdit] of [
  [
    "legacy close authorization without wasOpen",
    "json_remove(data, '$.wasOpen')",
  ],
  [
    "close authorization for another operation",
    "json_set(data, '$.operationId', 'other')",
  ],
] as const) {
  test(`withdrawal cleanup keeps the branch with ${label}`, async () => {
    using f = fixture();
    await closeWithCleanupDeferred(f);
    f.store.workflowRead((db) =>
      db.exec(`
      DROP TRIGGER events_no_update;
      UPDATE events SET data = ${authorizationEdit}
        WHERE kind = 'task.publish-authorized' AND json_extract(data, '$.step') = 'close-pr';
    `),
    );

    await f.publisher().tick();
    assert.deepEqual(branchCleanupEvents(f), []);
    assert.equal(f.branchHead(), candidate);
  });
}

test("withdrawal cleanup keeps the branch when a human closes after a failed host close", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("withdraw");
  f.provider.closePullRequest = async () => {
    throw new PublishError("publish-close-failed");
  };
  await publisher.tick();
  assert.equal(f.pr()?.state, "open");
  const authorization = f
    .events()
    .find(
      ({ kind, data }) =>
        kind === "task.publish-authorized" &&
        (data as { step?: string }).step === "close-pr",
    );
  assert.partialDeepStrictEqual(authorization?.data, { wasOpen: true });
  f.prState({ state: "closed" });
  f.advanceClock(60_000);
  await publisher.tick();
  const result = f
    .events()
    .find(
      ({ kind, data }) =>
        kind === "task.publish-result" &&
        (data as { step?: string }).step === "close-pr",
    );
  assert.partialDeepStrictEqual(result?.data, {
    state: "closed",
    operationId: (authorization!.data as { operationId: string }).operationId,
  });
  assert.equal(Object.hasOwn(result!.data as object, "closedBy"), false);
  assert.equal(f.stage().stage, "withdrawn");
  assert.deepEqual(branchCleanupEvents(f), []);
  assert.equal(f.branchHead(), candidate);
});

test("withdrawal cleanup keeps the branch when the provider cannot check for open PRs", async () => {
  using f = fixture();
  await closeWithCleanupDeferred(f);
  Reflect.deleteProperty(f.provider, "findOpenBranchPullRequest");

  await f.publisher().tick();

  assert.deepEqual(f.branchDeletes, []);
  assert.equal(f.branchHead(), candidate);
  const [result, ...rest] = branchCleanupEvents(f);
  assert.deepEqual(rest, []);
  assert.partialDeepStrictEqual(result, {
    kind: "task.publish-result",
    data: { result: "skipped", code: "publish-branch-in-use-unchecked" },
  });
});

for (const situation of ["reopened", "merged", "another open PR"] as const) {
  test(`withdrawal cleanup keeps the branch with ${situation}`, async () => {
    using f = fixture();
    await closeWithCleanupDeferred(f);
    if (situation === "another open PR") {
      const other = { ...f.pr()!, number: 8, state: "open" } as const;
      f.provider.findOpenBranchPullRequest = async (destination) => {
        assert.match(destination.branch, /^ab\//);
        return other;
      };
    } else {
      f.prState({ state: situation === "reopened" ? "open" : "merged" });
    }
    await f.publisher().tick();

    assert.equal(f.branchHead(), candidate);
    const [result, ...rest] = branchCleanupEvents(f);
    assert.deepEqual(rest, []);
    assert.partialDeepStrictEqual(result, {
      kind: "task.publish-result",
      data: {
        result: "skipped",
        code:
          situation === "another open PR"
            ? "publish-branch-in-use"
            : "publish-pr-not-closed",
      },
    });
  });
}

for (const read of ["readPullRequest", "findOpenBranchPullRequest"] as const) {
  test(`withdrawal cleanup backs off on ${read} failure`, async () => {
    using f = fixture();
    await closeWithCleanupDeferred(f);
    const original = f.provider[read];
    f.provider[read] = async () => {
      throw new PublishError("publish-pr-failed");
    };

    const publisher = f.publisher();
    await publisher.tick();
    assert.equal(f.branchHead(), candidate);
    const failures = branchCleanupEvents(f);
    assert.equal(failures.length, 1);
    assert.partialDeepStrictEqual(failures[0], {
      kind: "task.publish-failed",
      data: { code: "publish-pr-failed", retryDelayMs: 15_000 },
    });
    Object.assign(f.provider, { [read]: original });
    await publisher.tick();
    assert.deepEqual(branchCleanupEvents(f), failures);
    f.advanceClock(15_000);
    await publisher.tick();
    assert.equal(f.branchHead(), null);
  });
}

for (const code of [
  "publish-branch-delete-rejected",
  "publish-destination-changed",
] as const) {
  test(`withdrawal cleanup stops after ${code}`, async () => {
    using f = fixture();
    await closeWithCleanupDeferred(f);
    if (code === "publish-destination-changed") {
      f.provider.repository = async () => "example/new-repo";
    } else {
      f.provider.deleteBranch = async () => {
        throw new PublishError(code);
      };
    }
    const publisher = f.publisher();
    await publisher.tick();
    const events = branchCleanupEvents(f);
    assert.partialDeepStrictEqual(events[0], {
      kind: "task.publish-result",
      data: { result: "skipped", code },
    });
    assert.ok(events.every(({ kind }) => kind !== "task.publish-failed"));
    f.advanceClock(60_000);
    await publisher.tick();
    assert.deepEqual(branchCleanupEvents(f), events);
    assert.equal(f.branchHead(), candidate);
  });
}

test("withdrawal cleanup defers an integrating Goal without consuming a retry", async () => {
  using f = fixture();
  await closeWithCleanupDeferred(f);
  const assertScheduling = f.store.assertGoalScheduling;
  const findOpen = f.provider.findOpenBranchPullRequest;
  f.provider.findOpenBranchPullRequest = async (destination) => {
    f.store.assertGoalScheduling = () => {
      throw new OrchestratorStoreError("integration-uncertain");
    };
    return findOpen(destination);
  };
  const publisher = f.publisher();
  await publisher.tick();
  assert.deepEqual(branchCleanupEvents(f), []);
  assert.equal(f.branchHead(), candidate);
  f.store.assertGoalScheduling = assertScheduling;
  f.provider.findOpenBranchPullRequest = findOpen;
  await publisher.tick();
  assert.equal(f.branchHead(), null);
});

test("withdrawal cleanup stops after ten transient failures across publisher restarts", async () => {
  using f = fixture();
  await closeWithCleanupDeferred(f);
  let calls = 0;
  f.provider.deleteBranch = async () => {
    calls++;
    throw new PublishError("publish-branch-delete-failed");
  };
  for (let i = 0; i < 11; i++) {
    await f.publisher().tick();
    f.advanceClock(60_000);
  }
  const events = branchCleanupEvents(f);
  const failures = events.filter(({ kind }) => kind === "task.publish-failed");
  assert.equal(calls, 10);
  assert.equal(failures.length, 10);
  assert.partialDeepStrictEqual(events[0], {
    kind: "task.publish-result",
    data: {
      result: "skipped",
      code: "publish-branch-delete-retries-exhausted",
      operationId: (failures[0]!.data as { operationId: string }).operationId,
    },
  });
  assert.equal(f.branchHead(), candidate);
  assert.equal(f.stage().holdReason, null);
});

test("withdrawal cleanup preserves the retry cap when the terminal audit write fails", async () => {
  using f = fixture();
  await closeWithCleanupDeferred(f);
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER refuse_exhausted_result BEFORE INSERT ON events
    WHEN NEW.kind = 'task.publish-result'
      AND json_extract(NEW.data, '$.code') = 'publish-branch-delete-retries-exhausted'
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
  `),
  );
  let calls = 0;
  f.provider.deleteBranch = async () => {
    calls++;
    throw new PublishError("publish-branch-delete-failed");
  };
  const publisher = f.publisher();
  for (let i = 0; i < 10; i++) {
    await publisher.tick();
    f.advanceClock(60_000);
  }
  assert.equal(calls, 10);
  assert.equal(
    branchCleanupEvents(f).filter(({ kind }) => kind === "task.publish-failed")
      .length,
    10,
  );
  f.store.workflowRead((db) => db.exec("DROP TRIGGER refuse_exhausted_result"));
  using reopened = openTestStore(f.filename);
  await f.publisher(reopened.store).tick();
  assert.equal(calls, 10);
  assert.partialDeepStrictEqual(f.events(reopened.store)[0], {
    kind: "task.publish-result",
    data: {
      result: "skipped",
      code: "publish-branch-delete-retries-exhausted",
    },
  });
});

test("an idle Task publisher does not open the publisher lock", async () => {
  using f = fixture();
  await f.publisher().tick();
  assert.equal(existsSync(join(f.root, "publish.lock.db")), false);
});

test("reentering the publisher lock leaves it held against another process", () => {
  using f = fixture();
  const alias = join(f.root, "alias");
  symlinkSync(f.root, alias);
  const release = lockPublisher(f.root);
  try {
    assert.throws(() => lockPublisher(f.root), { code: "publish-busy" });
    for (const directory of [relative(process.cwd(), f.root), alias]) {
      assert.throws(
        () => lockPublisher(directory, () => assert.fail("opened lock file")),
        { code: "publish-busy" },
      );
    }
    execFileSync(process.execPath, [
      "--no-env-file",
      "-e",
      `import assert from "node:assert/strict";
       import { lockPublisher } from ${JSON.stringify(new URL("../src/publish/lock.ts", import.meta.url).href)};
       assert.throws(() => lockPublisher(process.argv[1]), { code: "publish-busy" });`,
      f.root,
    ]);
  } finally {
    release();
  }

  const releaseAgain = lockPublisher(alias);
  try {
    release();
    assert.throws(() => lockPublisher(f.root), { code: "publish-busy" });
  } finally {
    releaseAgain();
  }
});

test("the publisher rejects a lock path replaced after its file check", () => {
  using f = fixture();
  const path = join(f.root, "publish.lock.db");
  assert.throws(
    () =>
      lockPublisher(f.root, () => {
        const replacement = join(f.root, "replacement.db");
        writeFileSync(replacement, "", { mode: 0o600 });
        renameSync(replacement, path);
      }),
    { code: "publish-audit-failed" },
  );
  const release = lockPublisher(f.root);
  release();
});

for (const kind of ["directory", "symlink", "0644 file"] as const)
  test(`the Task publisher rejects a ${kind} at the lock path before any mutation`, async () => {
    using f = fixture();
    f.ready();
    const path = join(f.root, "publish.lock.db");
    if (kind === "directory") {
      mkdirSync(path, { mode: 0o700 });
    } else if (kind === "symlink") {
      const target = join(f.root, "lock-target");
      mkdirSync(target, { mode: 0o700 });
      lockPublisher(target)();
      symlinkSync(join(target, "publish.lock.db"), path);
    } else {
      lockPublisher(f.root)();
      chmodSync(path, 0o644);
    }
    await assert.rejects(f.publisher().tick(), {
      code: "publish-audit-failed",
    });
    assert.deepEqual(f.mutations, []);
  });

test("two Task publishers for one repository serialize audited publication", async () => {
  using f = fixture();
  f.ready();
  using reopened = openTestStore(f.filename);
  const first = f.publisher();
  const second = f.publisher(reopened.store);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const push = f.provider.push;
  f.provider.push = async (...args) => {
    entered.resolve();
    await release.promise;
    await push(...args);
  };

  const pending = first.tick();
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => assert.fail("the first publisher never reached push")),
    ]);
    assert.deepEqual(f.mutations, ["export"]);
    await assert.rejects(second.tick(), { code: "publish-busy" });
    assert.deepEqual(f.mutations, ["export"]);
    assert.equal(f.branchHead(), null);
  } finally {
    release.resolve();
    await pending;
  }

  await second.tick();
  assert.deepEqual(f.mutations, ["export", "push", "create-pr"]);
  assert.equal(f.stage().prNumber, prIdentity.number);
});

for (const [step, completed] of [
  ["export", []],
  ["push", ["export"]],
  ["create-pr", ["export", "push"]],
] as const) {
  test(`failure to authorize ${step} prevents its publication side effect`, async () => {
    using f = fixture();
    f.ready();
    f.store.workflowRead((db) =>
      db.exec(`
        CREATE TRIGGER refuse_publish BEFORE INSERT ON events
        WHEN NEW.kind = 'task.publish-authorized'
          AND json_extract(NEW.data, '$.step') = '${step}'
        BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
      `),
    );
    await assert.rejects(f.publisher().tick(), { code: "write-failed" });
    assert.deepEqual(f.mutations, completed);
    assert.equal(f.stage().prNumber, null);
  });
}

test("cleanup-only lock contention defers deletion until the publisher lock is free", async () => {
  using f = fixture();
  await closeWithCleanupDeferred(f);
  const release = lockPublisher(f.root);
  try {
    await f.publisher().tick();
    assert.deepEqual(branchCleanupEvents(f), []);
    assert.equal(f.branchHead(), candidate);
  } finally {
    release();
  }

  await f.publisher().tick();
  assert.equal(f.branchHead(), null);
});

for (const [label, pushEdit] of [
  ["missing", "json_remove(data, '$.destination')"],
  ["unparseable", "json_set(data, '$.destination', '{')"],
] as const) {
  test(`withdrawal cleanup skips a push result with ${label} destination`, async () => {
    using f = fixture();
    await closeWithCleanupDeferred(f);
    f.store.workflowRead((db) =>
      db.exec(`
      DROP TRIGGER events_no_update;
      UPDATE events SET data = ${pushEdit}
        WHERE kind = 'task.publish-result' AND json_extract(data, '$.step') = 'push';
    `),
    );
    await f.publisher().tick();

    assert.equal(f.branchHead(), candidate);
    assert.equal(branchCleanupEvents(f).length, 1);
    assert.partialDeepStrictEqual(branchCleanupEvents(f)[0], {
      kind: "task.publish-result",
      data: { result: "skipped", code: "publish-branch-ownership-unconfirmed" },
    });
  });
}

function registerHumanTask(f: ReturnType<typeof fixture>) {
  f.store.setProjectDefaults({ "task-registration": "human" }, operator);
  const proposal = f.store.proposeTask(
    { ...f.store.getTask(f.taskId)!.content, title: "Write another guide" },
    operator,
  );
  const registration = f.store.decide(proposal.id, {
    decision: "approve",
    answerer: human,
    digest: proposal.digest,
  });
  assert.ok(registration.taskId);
  return fixture({ db: f, goalId: f.goalId, taskId: registration.taskId });
}

test("direct merge rejects a malformed stage record and leaves the store writable", async () => {
  using f = fixture();
  await prepareMergeWait(f);
  const before = f.stage();
  assert.equal(before.stage, "merge-queue");
  const reviewDigest = f.store.v2TaskOperatorView(f.taskId)?.merge
    ?.reviewDigest;
  assert.ok(reviewDigest);
  corruptStageCollisions(f.store, f.taskId);
  const events = f.events();

  for (const revision of [before.revision, before.revision - 1])
    assert.throws(
      () =>
        f.store.operatorV2TaskMerge(
          f.taskId,
          revision,
          "squash",
          "operator-ui",
          reviewDigest,
        ),
      { code: "invalid-params" },
    );

  assert.deepEqual(f.stage(), { ...before, collisions: -1 });
  const [rejection, ...remaining] = f.events();
  assert.deepEqual(remaining, events);
  assert.partialDeepStrictEqual(rejection, {
    kind: "task.hold-command-rejected",
    data: {
      revision: before.revision,
      request: { actor: "operator", origin: "operator-ui", route: "merge" },
    },
  });
  const sibling = registerHumanTask(f);
  sibling.ready();
  assert.equal(sibling.stage().stage, "human-review");
});

test("a stage record made malformed by rebase leaves the already-applied decision unwritten", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  const before = f.stage();
  f.main(newMain);
  f.git.rebase = async (_, ontoMain, authorize) => {
    authorize();
    corruptStageCollisions(f.store, f.taskId);
    return { result: "already-applied", ontoMain, patchIdBefore: digest };
  };

  await publisher.tick();

  assert.deepEqual(f.stage(), { ...before, collisions: -1 });
  assert.ok(
    !f
      .events()
      .some(
        ({ kind, data }) =>
          kind === "task.already-applied" ||
          (kind === "task.publish-result" &&
            (data as { step?: string }).step === "rebase"),
      ),
  );
  assert.partialDeepStrictEqual(f.events()[0], {
    kind: "task.hold-command-rejected",
    data: { request: { actor: "host", route: "stage-record" } },
  });
  const sibling = registerHumanTask(f);
  sibling.ready();
  assert.equal(sibling.stage().stage, "human-review");
});

test("a malformed stage record is skipped while the same Goal publishes its sibling", async () => {
  using f = fixture();
  const sibling = registerHumanTask(f);
  f.ready();
  sibling.ready();
  corruptStageCollisions(f.store, f.taskId);
  const saved = f.stage();
  const lookUp = sibling.provider.findPullRequest;
  sibling.provider.findPullRequest = async (dest, ...args) => {
    assert.equal(
      dest.branch,
      `ab/${f.store.getTask(sibling.taskId)!.ref.toLowerCase()}-${sibling.taskId.slice(0, 8)}`,
    );
    return lookUp(dest, ...args);
  };
  const publisher = sibling.publisher();
  await publisher.tick();
  await publisher.tick();
  assert.deepEqual(sibling.mutations, ["export", "push", "create-pr"]);
  assert.ok(sibling.pr());
  assert.deepEqual(f.stage(), saved);
  assert.ok(!f.events().some(({ kind }) => kind === "task.publish-authorized"));
  assert.deepEqual(
    f
      .events()
      .filter(({ kind }) => kind === "task.hold-command-rejected")
      .map(({ data }) => data),
    [
      {
        revision: saved.revision,
        recordRevision: String(saved.revision),
        request: { actor: "host", route: "stage-record" },
      },
    ],
  );
});

test("a stage record that becomes malformed after export cannot authorize a push", async () => {
  using f = fixture();
  f.ready();
  const saved = f.stage();
  const git: TaskPublishGit = {
    ...f.git,
    async export(...args) {
      await f.git.export(...args);
      corruptStageCollisions(f.store, f.taskId);
    },
  };
  const publisher = f.publisher(f.store, git);
  await publisher.tick();
  await publisher.tick();
  assert.deepEqual(f.mutations, ["export"]);
  assert.equal(f.branchHead(), null);
  assert.equal(f.pr(), null);
  assert.deepEqual(f.stage(), { ...saved, collisions: -1 });
  assert.deepEqual(
    f
      .events()
      .filter(({ kind }) => kind === "task.publish-authorized")
      .map(({ data }) => (data as { step?: string }).step),
    ["export"],
  );
  assert.equal(
    f.events().filter(({ kind }) => kind === "task.hold-command-rejected")
      .length,
    1,
  );
});

test("a stage record that becomes malformed during polling cannot record a merge observation", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  await publisher.tick();
  f.merge();
  const saved = f.stage();
  const read = f.provider.readPullRequest;
  f.provider.readPullRequest = async (...args) => {
    const pr = await read(...args);
    corruptStageCollisions(f.store, f.taskId);
    return pr;
  };
  await publisher.tick();
  assert.deepEqual(f.stage(), { ...saved, collisions: -1 });
  assert.ok(
    !f
      .events()
      .some(
        ({ kind, data }) =>
          kind === "task.publish-authorized" &&
          (data as { step?: string }).step === "observe-merge",
      ),
  );
  assert.equal(
    f.events().filter(({ kind }) => kind === "task.hold-command-rejected")
      .length,
    1,
  );
});

for (const phase of ["after export", "before a publish hold"] as const) {
  test(`an unknown stage ${phase} rejects publishing and records the stage audit`, async () => {
    using f = fixture();
    f.ready();
    const before = savedTaskStage(f.store, f.taskId)!;
    const changes = { ...before, stage: "future-stage" };
    const git: TaskPublishGit = {
      ...f.git,
      async export(...args) {
        await f.git.export(...args);
        corruptTaskStageName(f.store, f.taskId);
      },
    };
    const publisher =
      phase === "after export" ? f.publisher(f.store, git) : f.publisher();
    if (phase === "before a publish hold") {
      f.provider.findPullRequest = async () => {
        corruptTaskStageName(f.store, f.taskId);
        throw new PublishError("pr-retargeted");
      };
    }
    await publisher.tick();

    assert.deepEqual(savedTaskStage(f.store, f.taskId), changes);
    assert.deepEqual(f.mutations, phase === "after export" ? ["export"] : []);
    assert.equal(f.branchHead(), null);
    assert.equal(f.pr(), null);
    assert.deepEqual(
      f
        .events()
        .filter(({ kind }) => kind === "task.hold-command-rejected")
        .map(({ data }) => data),
      [
        {
          revision: before.revision,
          recordRevision: String(before.revision),
          request: { actor: "host", route: "stage-record" },
        },
      ],
    );
  });
}

test("an audit failure for a malformed stage record stops publication before authorization", async () => {
  using f = fixture();
  f.ready();
  corruptStageCollisions(f.store, f.taskId);
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TEMP TRIGGER refuse_stage_record_audit BEFORE INSERT ON events
    WHEN NEW.kind = 'task.hold-command-rejected'
    BEGIN SELECT RAISE(ABORT, 'stage record audit unavailable'); END;
  `),
  );
  await assert.rejects(f.publisher().tick(), { code: "write-failed" });
  assert.deepEqual(f.mutations, []);
  assert.ok(
    !f
      .events()
      .some(
        ({ kind }) =>
          kind === "task.publish-authorized" ||
          kind === "task.hold-command-rejected",
      ),
  );
});

test("Goal discard waits for an invalid Task record and withdraws its valid sibling", async () => {
  using f = fixture();
  const sibling = registerHumanTask(f);
  corruptStageCollisions(f.store, f.taskId);
  const saved = f.stage();
  const { id, ref } = f.store.getGoal(f.goalId)!;
  assert.equal(
    f.store.discardV2Goal(id, ref, "operator-ui").status,
    "discarding",
  );
  const publisher = f.publisher();
  await publisher.tick();
  await publisher.tick();
  assert.equal(sibling.stage().stage, "withdrawn");
  assert.deepEqual(f.stage(), saved);
  assert.deepEqual(f.mutations, []);
  assert.equal(
    f.store.discardV2Goal(id, ref, "operator-ui").status,
    "discarding",
  );
  assert.equal(
    f.events().filter(({ kind }) => kind === "task.hold-command-rejected")
      .length,
    1,
  );
});

for (const origin of ["Planner", "human"] as const) {
  test(`an already-applied ${origin} Task closes its PR and gives the Goal a planning turn`, async () => {
    using f = fixture();
    if (origin === "human") {
      f.ready();
      const publisher = f.publisher();
      await publisher.tick();
      f.action("approve");
      await publisher.tick();
      f.merge();
      await publisher.tick();
      assert.equal(f.stage().stage, "done");
    }
    const target = origin === "human" ? registerHumanTask(f) : f;
    assert.ok(
      target
        .events()
        .some(
          ({ kind }) =>
            kind ===
            (origin === "human" ? "task.registered" : "task.auto-registered"),
        ),
    );
    target.ready();
    const publisher = target.publisher();
    await publisher.tick();
    target.action("approve", undefined, "squash");
    target.git.rebase = async (_, ontoMain, authorize) => {
      authorize();
      return { result: "already-applied", ontoMain, patchIdBefore: digest };
    };
    target.main(newMain);
    await publisher.tick();
    assert.equal(target.stage().holdReason, "withdraw-pending");
    assert.equal(target.pr()?.state, "open");
    assert.partialDeepStrictEqual(
      target.events().find(({ kind }) => kind === "task.already-applied")?.data,
      {
        base: main,
        onto: newMain,
        headBefore: candidate,
        patchIdBefore: digest,
        result: "already-applied",
        answerer: { kind: "rule", rule: "already-applied" },
      },
    );
    assert.equal(f.store.nextGoalPlanningTurn(), undefined);

    // Reconcile the same close after a crash between the remote effect and audit result.
    target.crashAfter("close-pr");
    await assert.rejects(target.publisher().tick(), /simulated crash/);
    assert.equal(target.pr()?.state, "closed");
    await target.publisher().tick();
    assert.equal(target.stage().stage, "withdrawn");
    assert.equal(target.stage().holdReason, null);
    assert.equal(target.closeComments.length, 1);
    assert.equal(
      target.mutations.filter((step) => step === "comment-pr").length,
      1,
    );
    assert.match(target.closeComments[0]!, /already on main/);
    assert.deepEqual(target.mergeCalls, []);
    assert.equal(
      target.events().filter(({ kind }) => kind === "task.already-applied")
        .length,
      1,
    );
    const info = () =>
      projectInbox({ store: f.store, target: "test" }).find(
        ({ kind }) => kind === "task-v2-already-applied",
      );
    assert.partialDeepStrictEqual(info(), {
      weight: "info",
      title: `Task ${target.store.getTask(target.taskId)?.ref} は変更が main にあるため取り下げました`,
      prUrl: target.pr()?.url,
    });
    assert.equal(f.store.getGoal(f.goalId)?.status, "active");
    const turn = f.store.nextGoalPlanningTurn();
    assert.equal(turn?.goal.id, f.goalId);
    if (origin === "human") {
      await planGoal(
        f.store,
        async () => newMain,
        {
          async run({ request, executionId }) {
            const merged = request.evidence.find(
              ({ kind }) => kind === "merged-pr",
            );
            assert.ok(merged);
            return {
              invocationId: executionId,
              answer: JSON.stringify({
                readNoteVersion: request.readNoteVersion,
                triggerEventId: request.triggerEventId,
                decision: {
                  kind: "complete",
                  evidence: [
                    {
                      criterionId: "criterion-1",
                      refs: [{ kind: merged.kind, id: merged.id }],
                    },
                  ],
                },
              }),
            };
          },
          async contains() {
            return true;
          },
        },
        turn!,
        () => true,
      );
      assert.equal(f.store.getGoal(f.goalId)?.status, "done");
      assert.equal(info()?.weight, "info");
    }
  });
}

test("a rule withdrawal explains a PR closed before the publisher sends the close", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  f.git.rebase = async (_, ontoMain, authorize) => {
    authorize();
    return { result: "already-applied", ontoMain, patchIdBefore: digest };
  };
  f.main(newMain);
  await publisher.tick();
  assert.equal(f.stage().holdReason, "withdraw-pending");
  f.prState({ state: "closed" });
  await publisher.tick();
  assert.equal(f.stage().stage, "withdrawn");
  assert.match(f.closeComments[0]!, /already on main/);
  assert.equal(f.closeComments.length, 1);
  assert.ok(!f.mutations.includes("close-pr"));
});

test("a PR a human closed on GitHub keeps its branch after withdrawal", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("withdraw");
  f.prState({ state: "closed" });
  await publisher.tick();
  f.advanceClock(60_000);
  await publisher.tick();

  assert.equal(f.stage().stage, "withdrawn");
  assert.ok(!f.mutations.includes("close-pr"));
  assert.deepEqual(f.branchDeletes, []);
  assert.equal(f.branchHead(), candidate);
  assert.ok(
    !f
      .events()
      .some(({ data }) => (data as { step?: string }).step === "delete-branch"),
  );
});

test("a host-closed withdrawal deletes the Task branch", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("withdraw");
  await publisher.tick();

  assert.equal(f.stage().stage, "withdrawn");
  assert.ok(f.mutations.includes("close-pr"));
  const branch = `ab/${f.store.getTask(f.taskId)!.ref.toLowerCase()}-${f.taskId.slice(0, 8)}`;
  assert.deepEqual(f.branchDeletes, [{ branch, head: candidate }]);
  assert.equal(f.branchHead(), null);
});

test("withdrawal comment authorization must persist before either the comment or close", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.main(newMain);
  f.git.rebase = async (_, ontoMain, authorize) => {
    authorize();
    return { result: "already-applied", ontoMain, patchIdBefore: digest };
  };
  await publisher.tick();
  f.store.workflowRead((db) =>
    db.exec(`
      CREATE TRIGGER refuse_withdrawal_comment BEFORE INSERT ON events
      WHEN NEW.kind = 'task.publish-authorized' AND json_extract(NEW.data, '$.step') = 'comment-pr'
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
    `),
  );
  await assert.rejects(publisher.tick(), { code: "write-failed" });
  assert.equal(f.stage().holdReason, "withdraw-pending");
  assert.equal(f.pr()?.state, "open");
  assert.deepEqual(f.closeComments, []);
  assert.ok(!f.mutations.includes("close-pr"));
});

test("an empty candidate on the current main is withdrawn before opening a PR", async () => {
  using f = fixture();
  f.ready(main, candidate, createHash("sha256").digest("hex"));
  f.git.rebase = async (_, onto, authorize) => {
    assert.equal(onto, main);
    authorize();
    return { result: "empty" };
  };
  const publisher = f.publisher();
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().stage, "withdrawn");
  assert.equal(f.pr(), null);
  assert.ok(!f.mutations.includes("create-pr"));
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.already-applied")?.data,
    {
      base: main,
      onto: main,
      patchIdBefore: null,
      result: "empty",
    },
  );
});

test("an empty candidate with a PR explains the empty diff in the comment and inbox", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.main(newMain);
  f.git.rebase = async (_, __, authorize) => {
    authorize();
    return { result: "empty" };
  };
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().stage, "withdrawn");
  assert.equal(f.pr()?.state, "closed");
  assert.deepEqual(f.closeComments, [
    "This Task was withdrawn because its candidate had no changes against its main base.",
  ]);
  assert.partialDeepStrictEqual(
    projectInbox({ store: f.store, target: "test" }).find(
      ({ kind }) => kind === "task-v2-already-applied",
    ),
    {
      title: `Task ${f.store.getTask(f.taskId)?.ref} は main との差分がないため取り下げました`,
      weight: "info",
      prUrl: f.pr()?.url,
    },
  );
});

test("a missing PR comment capability holds once without authorizing a close", async () => {
  using f = fixture();
  f.ready();
  delete f.provider.ensurePullRequestComment;
  const publisher = f.publisher();
  await publisher.tick();
  f.main(newMain);
  f.git.rebase = async (_, ontoMain, authorize) => {
    authorize();
    return { result: "already-applied", ontoMain, patchIdBefore: digest };
  };
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().holdReason, "publish-comment-unsupported");
  const events = f.events();
  f.advanceClock(60_000);
  await publisher.tick();
  await f.publisher().tick();
  assert.deepEqual(f.events(), events);
  assert.ok(
    !events.some(
      ({ kind, data }) =>
        kind === "task.publish-authorized" &&
        (data as { step?: string }).step === "close-pr",
    ),
  );
  assert.equal(f.pr()?.state, "open");
  assert.deepEqual(f.closeComments, []);
});

for (const result of ["empty", "already-applied"] as const) {
  test(`a posted ${result} comment gets one correction when main moves`, async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher();
    await publisher.tick();
    f.main(newMain);
    const rebased = f.git.rebase;
    f.git.rebase = async (state, ontoMain, authorize) => {
      if (ontoMain !== newMain) return rebased(state, ontoMain, authorize);
      authorize();
      return result === "empty"
        ? { result }
        : { result, ontoMain, patchIdBefore: digest };
    };
    await publisher.tick();
    const post = f.provider.ensurePullRequestComment!;
    const current = "1".repeat(40);
    f.provider.ensurePullRequestComment = async (...args) => {
      const outcome = await post(...args);
      if (!args[3]?.onlyIfPresent) {
        f.main(current);
      } else if (f.closeComments.length === 2) {
        f.provider.ensurePullRequestComment = post;
        throw new Error("simulated crash after correction");
      }
      return outcome;
    };
    await assert.rejects(publisher.tick(), /simulated crash after correction/);
    assert.equal(f.pr()?.state, "open");
    const restarted = f.publisher();
    await restarted.tick();
    await restarted.tick();
    assert.equal(f.stage().stage, "check");
    assert.equal(f.stage().baseMainCommit, current);
    assert.equal(f.pr()?.state, "open");
    assert.equal(f.closeComments.length, 2);
    assert.equal(
      f.closeComments[1],
      "The Task withdrawal was cancelled because main moved.",
    );
    assert.partialDeepStrictEqual(commentResults(f)[0]?.data, {
      reason: "withdrawal-cancelled",
      state: "reconciled",
      comment: "existing",
      author: "fixture-user",
    });
    assert.equal(
      f
        .events()
        .filter(({ kind }) => kind === "task.already-applied-invalidated")
        .length,
      1,
    );
    assert.ok(!f.mutations.includes("close-pr"));
  });
}

test("an already-applied audit failure leaves the Task, PR and inbox unchanged", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  const original = f.stage();
  f.main(newMain);
  f.git.rebase = async (_, ontoMain, authorize) => {
    authorize();
    return { result: "already-applied", ontoMain, patchIdBefore: digest };
  };
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER refuse_applied BEFORE INSERT ON events
    WHEN NEW.kind = 'task.already-applied'
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
  `),
  );
  await assert.rejects(publisher.tick(), { code: "write-failed" });
  assert.deepEqual(f.stage(), original);
  assert.equal(f.pr()?.state, "open");
  assert.deepEqual(f.closeComments, []);
  assert.ok(
    !projectInbox({ store: f.store, target: "test" }).some(
      ({ kind }) => kind === "task-v2-already-applied",
    ),
  );
});

test("an in-flight legacy empty withdrawal corrects its original PR comment", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.store.workflowWrite((_db, audit) => {
    audit.append("task.already-applied", "task", f.taskId, {
      base: main,
      onto: newMain,
      headBefore: candidate,
      patchIdBefore: null,
      answerer: { kind: "rule", rule: "already-applied" },
    });
  });
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: f.stage().stage,
    reason: "already-applied",
    holdReason: "withdraw-pending",
  });
  f.main(newMain);
  const post = f.provider.ensurePullRequestComment!;
  f.provider.ensurePullRequestComment = async (dest, number) => {
    await post(
      dest,
      number,
      "This Task was withdrawn because its change is already on main.",
    );
    throw new Error("simulated exit after the legacy comment");
  };
  await assert.rejects(publisher.tick(), /simulated exit/);
  f.provider.ensurePullRequestComment = post;
  f.main("1".repeat(40));
  await f.publisher().tick();
  assert.equal(f.stage().holdReason, null);
  assert.equal(f.pr()?.state, "open");
  assert.deepEqual(f.closeComments, [
    "This Task was withdrawn because its change is already on main.",
    "The Task withdrawal was cancelled because main moved.",
  ]);
});

for (const operatorWithdraws of [false, true]) {
  test(
    operatorWithdraws
      ? "an explicit withdrawal supersedes a held already-applied decision"
      : "an already-applied withdrawal rechecks main after a failed close",
    async () => {
      using f = fixture();
      f.ready();
      const publisher = f.publisher();
      await publisher.tick();
      f.action("approve");
      const rebase = f.git.rebase;
      f.git.rebase = async (state, ontoMain, authorize) => {
        if (ontoMain !== newMain) return rebase(state, ontoMain, authorize);
        authorize();
        return { result: "already-applied", ontoMain, patchIdBefore: digest };
      };
      f.main(newMain);
      await publisher.tick();
      assert.equal(f.stage().holdReason, "withdraw-pending");
      const comment = f.provider.ensurePullRequestComment!;
      f.provider.ensurePullRequestComment = async () => {
        throw new PublishError("publish-close-failed");
      };
      await publisher.tick();
      if (operatorWithdraws) {
        f.advanceClock(10 * 60_000 + 15_000);
        await publisher.tick();
        assert.equal(f.stage().holdReason, "withdraw-unconfirmed");
        f.action("withdraw");
      }
      const reverted = "1".repeat(40);
      f.main(reverted);
      f.provider.ensurePullRequestComment = comment;
      f.advanceClock(15_000);
      await publisher.tick();
      if (operatorWithdraws) {
        assert.equal(f.pr()?.state, "closed");
        assert.equal(f.stage().stage, "withdrawn");
        assert.deepEqual(f.closeComments, []);
        assert.ok(
          !f
            .events()
            .some(({ kind }) => kind === "task.already-applied-invalidated"),
        );
        assert.ok(
          !projectInbox({ store: f.store, target: "test" }).some(
            ({ kind }) => kind === "task-v2-already-applied",
          ),
        );
        return;
      }
      assert.equal(f.pr()?.state, "open");
      assert.equal(f.stage().holdReason, null);
      assert.partialDeepStrictEqual(commentResults(f)[0]?.data, {
        reason: "withdrawal-cancelled",
        state: "reconciled",
        comment: "skipped",
        author: "fixture-user",
      });
      assert.partialDeepStrictEqual(
        f
          .events()
          .find(({ kind }) => kind === "task.already-applied-invalidated")
          ?.data,
        { previousOnto: newMain, main: reverted },
      );
      await publisher.tick();
      assert.equal(f.stage().stage, "check");
      assert.equal(f.stage().baseMainCommit, reverted);
      assert.deepEqual(f.closeComments, []);
    },
  );
}

test("an empty diff refreshes main and rebases even with an exhausted recovery budget", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher(
    undefined,
    undefined,
    true,
    undefined,
    undefined,
    {
      maxAttempts: 0,
      maxElapsedMs: 60_000,
    },
  );
  await publisher.tick();
  f.action("approve");
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "merge-queue",
    reason: "empty-diff",
    candidateDigest: createHash("sha256").digest("hex"),
  });
  f.main(newMain);
  f.git.probeAlreadyApplied = async () => {
    throw new Error("main is not available locally yet");
  };
  const before = f.mutations.length;
  f.git.rebase = async (_, onto, authorize) => {
    assert.equal(onto, newMain);
    authorize();
    return { result: "empty" };
  };
  await publisher.tick();
  assert.deepEqual(f.mutations.slice(before), ["refresh-base"]);
  assert.equal(f.stage().holdReason, "withdraw-pending");
  assert.ok(!f.events().some(({ kind }) => kind === "task.recovery-attempt"));
  await publisher.tick();
  assert.equal(f.stage().stage, "withdrawn");
});

test("a local-only rebase observation does not bind the publish destination", async () => {
  using f = fixture();
  f.store.workflowWrite((_db, audit) => {
    audit.append("task.publish-authorized", "task", f.taskId, {
      step: "rebase",
      operationId: "local-probe",
      localOnly: true,
      destination: {
        repository: "example/old-repo",
        remote: "origin",
        base: "main",
        branch: "ab/old",
      },
    });
  });
  f.ready();
  await f.publisher().tick();
  assert.equal(f.pr()?.state, "open");
  assert.equal(f.stage().holdReason, null);
});

test("a clean rebase cannot start a rerun after the Task budget is exhausted", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher(
    undefined,
    undefined,
    true,
    undefined,
    undefined,
    {
      maxAttempts: 1,
      maxElapsedMs: 60_000,
    },
  );
  await publisher.tick();
  f.action("approve");
  f.main(newMain);
  await publisher.tick();
  f.ready(newMain, f.stage().candidateCommit!);
  await publisher.tick();
  f.action("approve");
  const onto = "1".repeat(40);
  f.main(onto);
  const mutations = [...f.mutations];
  const authorizations = f
    .events()
    .filter(({ kind }) => kind === "task.publish-authorized");
  const ensureReviewBase = f.provider.ensureReviewBase;
  f.provider.ensureReviewBase = async () =>
    assert.fail("unexpected base refresh");
  const rebase = f.git.rebase;
  f.git.rebase = async () => assert.fail("unexpected rebase");
  let probes = 0;
  f.git.probeAlreadyApplied = async (_, main) => {
    assert.equal(main, onto);
    probes++;
    return undefined;
  };
  await publisher.tick();
  assert.equal(probes, 1);
  assert.equal(f.stage().stage, "merge-queue");
  assert.equal(f.stage().holdReason, "task-budget");
  assert.equal(f.stage().baseMainCommit, newMain);
  assert.deepEqual(f.mutations, mutations);
  assert.deepEqual(
    f.events().filter(({ kind }) => kind === "task.publish-authorized"),
    authorizations,
  );
  assert.equal(
    f.events().filter(({ kind }) => kind === "task.recovery-attempt").length,
    1,
  );
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.recovery-exhausted")?.data,
    {
      kind: "clean-rebase-rerun",
      exhaustion: "attempts",
      cause: {
        stage: "merge-queue",
        target: `${newMain}→${onto}`,
        evidence: digest,
      },
    },
  );
  f.provider.ensureReviewBase = ensureReviewBase;
  f.git.rebase = rebase;
  f.action("resume");
  await publisher.tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.stage().holdReason, null);
  assert.equal(f.stage().baseMainCommit, onto);
});

test("a legacy rebase-empty hold resumes into the normal already-applied path", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "merge-queue",
    reason: "fixture-legacy-hold",
    holdReason: "rebase-empty",
  });
  f.main(newMain);
  f.git.rebase = async (_, ontoMain, authorize) => {
    authorize();
    return { result: "already-applied", ontoMain, patchIdBefore: digest };
  };
  await publisher.tick();
  assert.equal(f.stage().holdReason, "rebase-empty");
  f.action("resume");
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().stage, "withdrawn");
  assert.equal(f.closeComments.length, 1);
});

test("v2 startup requires both verification and publish opt-in", () => {
  assert.throws(
    () => requireV2Publish(true, undefined, { enabled: true }),
    /verification/,
  );
  assert.throws(
    () => requireV2Publish(true, {}, { enabled: false }),
    /publish.enabled/,
  );
  requireV2Publish(true, {}, { enabled: true });
  requireV2Publish(false, undefined);
});

test("Task operator commands refuse non-interactive CLI invocations", async () => {
  for (const argv of [
    ["task-review", "task-1", "approve"],
    ["task-review", "task-1", "approve-checks"],
    ["task-review", "task-1", "reject-checks"],
    ["task-resume", "task-1"],
  ]) {
    let diagnostic = "";
    const result = await runCli(argv, {
      stdin: process.stdin,
      stdout: { write() {} },
      stderr: {
        write(text) {
          diagnostic += text;
        },
      },
      isTTY: false,
      prompt() {
        throw new Error("unexpected prompt");
      },
    });
    assert.notEqual(result, 0);
    assert.match(diagnostic, /requires a terminal/);
  }
});

function gitCheckout(root: string) {
  const checkout = join(root, "checkout");
  mkdirSync(checkout);
  mkdirSync(join(root, "worktrees"));
  const git = (...args: string[]) =>
    execFileSync("/usr/bin/git", args, {
      cwd: checkout,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    }).trimEnd();
  git("init", "--quiet", "-b", "main", "--template=");
  const write = (file: string, data: string) =>
    writeFileSync(join(checkout, file), data);
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  return { checkout, git, write, commit };
}

for (const outcome of [
  "locally already applied",
  "local clean rerun",
  "local conflict",
  "local main missing",
] as const) {
  test(`exhausted Task recovery with ${outcome} skips the base refresh`, async () => {
    using f = fixture();
    const repo = gitCheckout(f.root);
    repo.write("guide", "old");
    const base = repo.commit("docs: Initialize");
    repo.git("switch", "--quiet", "-c", "work");
    repo.write("guide", "Document the default.");
    const head = repo.commit(subject);
    repo.git("switch", "--quiet", "main");
    if (outcome === "local clean rerun")
      repo.write("other", "An unrelated change.");
    else
      repo.write(
        "guide",
        outcome === "local conflict"
          ? "An incompatible change."
          : "Document the default.",
      );
    const onto = repo.commit("docs: Advance main");
    const repository = await ensurePrivateRepository(f.root);
    await importGoalBase(repo.checkout, repository, head);
    if (outcome !== "local main missing")
      await importGoalBase(repo.checkout, repository, onto);
    const adapter = taskPublishGit(f.root, repo.checkout);
    f.git.probeAlreadyApplied = adapter.probeAlreadyApplied!;
    f.ready(base, head);
    f.main(base);
    const publisher = f.publisher(
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      {
        maxAttempts: 0,
        maxElapsedMs: 60_000,
      },
    );
    await publisher.tick();
    f.action("approve");
    f.main(onto);
    f.provider.ensureReviewBase = async () =>
      assert.fail("unexpected base refresh");
    f.git.rebase = async () => assert.fail("unexpected rebase");
    const refreshes = () =>
      f
        .events()
        .filter(
          ({ data }) => (data as { step?: string }).step === "refresh-base",
        );
    const before = refreshes();

    await publisher.tick();
    if (outcome === "locally already applied") {
      assert.equal(f.stage().holdReason, "withdraw-pending");
      assert.partialDeepStrictEqual(
        f.events().find(({ kind }) => kind === "task.already-applied")?.data,
        { result: "already-applied", onto, headBefore: head },
      );
      assert.ok(
        f
          .events()
          .some(
            ({ kind, data }) =>
              kind === "task.publish-result" &&
              (data as { step?: string; localOnly?: boolean }).step ===
                "rebase" &&
              (data as { localOnly?: boolean }).localOnly === true,
          ),
      );
      assert.ok(
        !f.events().some(({ kind }) => kind === "task.recovery-exhausted"),
      );
      assert.equal(
        f.store.workflowRead((db) => v2CleanRebaseReruns(db, f.taskId)),
        0,
      );
      assert.equal(
        f.store.workflowRead(
          (db) => v2RecordedRecoveryUsage(db, f.taskId)?.attempts ?? 0,
        ),
        0,
      );
      await publisher.tick();
      assert.equal(f.stage().stage, "withdrawn");
      assert.equal(f.pr()?.state, "closed");
    } else {
      assert.equal(f.stage().stage, "merge-queue");
      assert.equal(f.stage().holdReason, "task-budget");
      assert.ok(
        !f.events().some(({ kind }) => kind === "task.already-applied"),
      );
    }
    assert.deepEqual(refreshes(), before);
    assert.ok(!f.events().some(({ kind }) => kind === "task.recovery-attempt"));
  });
}

test("a Goal with only an externally applied Task can complete via a human decision", async () => {
  using f = fixture();
  const repo = gitCheckout(f.root);
  repo.write("guide", "old");
  const base = repo.commit("docs: Initialize");
  repo.git("switch", "--quiet", "-c", "work");
  repo.write("guide", "Document the default.");
  const head = repo.commit(subject);
  repo.git("switch", "--quiet", "main");
  repo.write("guide", "Document the default.");
  const landed = repo.commit("docs: Document the default manually");
  assert.notEqual(landed, head);

  const repository = await ensurePrivateRepository(f.root);
  for (const commit of [head, landed])
    await importGoalBase(repo.checkout, repository, commit);
  const git = localGit(f.root, taskBranch(f.taskId));
  await git.initializePrivateBranch(base, f.taskId);
  await git.pinTaskCandidate(f.taskId, base, head);
  f.ready(
    base,
    head,
    createHash("sha256")
      .update(await git.diff(base, head))
      .digest("hex"),
  );
  f.main(base);
  const publisher = f.publisher(f.store, taskPublishGit(f.root, repo.checkout));
  await publisher.tick();
  f.action("approve");
  f.main(landed);
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().stage, "withdrawn");
  assert.equal(f.pr()?.state, "closed");
  assert.equal(f.store.listTasks(f.goalId).length, 1);

  const evaluate = async () => {
    const turn = f.store.nextGoalPlanningTurn();
    assert.equal(turn?.goal.id, f.goalId);
    assert.equal(
      await planGoal(
        f.store,
        async () => landed,
        {
          async run({ request, executionId }) {
            assert.deepEqual(request.tasks, [
              {
                id: f.taskId,
                title: f.store.getTask(f.taskId)?.content.title,
                status: "cancelled",
                withdrawalReason: "already-applied",
              },
            ]);
            const evidence = request.evidence[0];
            assert.equal(
              evidence?.kind,
              f.store.getGoalNote(f.goalId)?.sections.decisions.length
                ? "human-decision"
                : undefined,
            );
            return {
              invocationId: executionId,
              answer: JSON.stringify({
                readNoteVersion: request.readNoteVersion,
                triggerEventId: request.triggerEventId,
                decision: {
                  kind: "complete",
                  evidence: [
                    {
                      criterionId: "criterion-1",
                      refs: [
                        {
                          kind: "human-decision",
                          id: evidence?.id ?? executionId,
                        },
                      ],
                    },
                  ],
                },
              }),
            };
          },
          async contains() {
            assert.fail("this Goal has only human completion evidence");
          },
        },
        turn!,
        () => true,
      ),
      true,
    );
  };
  await evaluate();
  await evaluate();
  assert.equal(f.store.nextGoalPlanningTurn(), undefined);
  assert.ok(
    projectInbox({ store: f.store, target: "test" }).some(
      ({ kind, title }) =>
        kind === "goal-v2-held" &&
        title.includes("completion-evidence-invalid"),
    ),
  );
  assert.equal(
    f.store.editHumanGoalNote(
      f.goalId,
      f.store.getGoalNote(f.goalId)!.version,
      {
        text: "I verified criterion-1 on main after the manual commit.",
        change: "implementation",
      },
      "cli",
    ),
    null,
  );
  await evaluate();
  assert.equal(f.store.getGoal(f.goalId)?.status, "done");
  assert.equal(f.store.nextGoalPlanningTurn(), undefined);
});

for (const stage of ["human-review", "merge-queue"] as const)
  test(`an invalid candidate Check declaration restarts Check from ${stage}`, async () => {
    using f = fixture();
    const repo = gitCheckout(f.root);
    repo.write("README", "base");
    const base = repo.commit("docs: initialize");
    mkdirSync(join(repo.checkout, ".agent-bootstrap"));
    repo.write(
      ".agent-bootstrap/project.json",
      JSON.stringify({
        version: 1,
        checks: {
          definitions: [
            {
              name: "unit",
              argv: ["check"],
              mode: "gate",
              where: "verification-vm",
              when: ["before-ai-review"],
            },
          ],
        },
      }),
    );
    const head = repo.commit(subject);
    f.main(base);
    f.ready(base, head);
    const publisher = f.publisher();
    if (stage === "merge-queue") {
      await publisher.tick();
      f.action("approve");
    }
    assert.equal(f.stage().stage, stage);
    const previous = f.stage();
    const mutationCount = f.mutations.length;
    f.store.configureV2Checks({
      gitDir: join(repo.checkout, ".git"),
      readLocal: () => ({}),
    });
    await publisher.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "check",
      holdReason: null,
      journalAttempt: previous.journalAttempt + 1,
      checkDigest: null,
      candidateCommit: head,
    });
    assert.equal(f.mutations.length, mutationCount);
    assert.partialDeepStrictEqual(f.events()[0]?.data, {
      reason:
        stage === "merge-queue"
          ? "approval-invalidated"
          : "check-binding-changed",
    });
  });

const fakeCredential = ["ghp_", "1234567890".repeat(4)].join("");
test("publisher screening blocks a credential in the Executor PR description", async () => {
  using f = fixture();
  f.ready();
  let screenedCandidate: string | undefined;
  const publisher = f.publisher(f.store, {
    ...f.git,
    async screen(state) {
      screenedCandidate = state.candidateCommit;
      return `${subject}\n\nExecutor details: ${fakeCredential}`;
    },
  });
  await publisher.tick();
  assert.equal(screenedCandidate, candidate);
  assert.equal(f.stage().holdReason, "publish-screen-blocked");
  assert.deepEqual(f.mutations, []);
  assert.equal(f.pr(), null);
});

for (const location of ["commit message", "commit header", "diff"] as const)
  test(`credentials in the Git ${location} prevent Task push`, async () => {
    using f = fixture();
    const checkout = gitCheckout(f.root);
    checkout.write("guide", "old");
    const base = checkout.commit("docs: initialize");
    checkout.write("guide", location === "diff" ? fakeCredential : "new");
    checkout.git("add", "-A");
    checkout.git(
      ...(location === "commit header"
        ? ["-c", `user.email=${fakeCredential}@example.invalid`]
        : []),
      "commit",
      "--quiet",
      "-m",
      location === "commit message"
        ? `${subject}\n\n${fakeCredential}`
        : subject,
      ...(location === "commit header"
        ? ["--author", `Test <${fakeCredential}@example.invalid>`]
        : []),
    );
    const head = checkout.git("rev-parse", "HEAD");
    const branch = taskBranch(f.taskId);
    const repository = await ensurePrivateRepository(f.root);
    await importGoalBase(checkout.checkout, repository, head);
    const git = localGit(f.root, branch);
    await git.initializePrivateBranch(base, f.taskId);
    await git.pinTaskCandidate(f.taskId, base, head);
    const candidateDigest = createHash("sha256")
      .update(await git.diff(base, head))
      .digest("hex");
    f.ready(base, head, candidateDigest);
    f.main(base);
    await f
      .publisher(f.store, taskPublishGit(f.root, checkout.checkout))
      .tick();
    assert.equal(f.stage().holdReason, "publish-screen-blocked");
    assert.deepEqual(f.mutations, []);
  });

test("the local Git rebase pins a new candidate and exports it with an expected previous head", async () => {
  using f = fixture();
  const checkout = gitCheckout(f.root);
  checkout.write("guide", "old");
  const base = checkout.commit("docs: Initialize");
  checkout.git("switch", "--quiet", "-c", "work");
  checkout.write("guide", "new");
  const head = checkout.commit(subject);
  checkout.git("switch", "--quiet", "main");
  checkout.write("another", "upstream");
  const onto = checkout.commit("docs: Advance main");
  const branch = taskBranch(f.taskId);
  const repository = await ensurePrivateRepository(f.root);
  for (const commit of [head, onto])
    await importGoalBase(checkout.checkout, repository, commit);
  const git = localGit(f.root, branch);
  await git.initializePrivateBranch(base, f.taskId);
  await git.pinTaskCandidate(f.taskId, base, head);
  const candidateDigest = createHash("sha256")
    .update(await git.diff(base, head))
    .digest("hex");
  const adapter = taskPublishGit(f.root, checkout.checkout);
  f.ready(base, head, candidateDigest);
  const pin = () => {
    const state = f.stage();
    return {
      ...state,
      branch,
      baseMainCommit: state.baseMainCommit!,
      candidateCommit: state.candidateCommit!,
      candidateDigest: state.candidateDigest!,
    };
  };
  await adapter.export(pin(), [], () => {});
  assert.equal(checkout.git("rev-parse", branch), head);
  let authorization = 0;
  const rebased = await adapter.rebase(pin(), onto, () => {
    authorization++;
  });
  assert.equal(authorization, 1);
  assert.equal(rebased.result, "clean");
  assert.ok(rebased.digest);
  const newHead = rebased.rebasedCommit;
  await git.updateTaskBranchBase(f.taskId, base, onto);
  await git.updateTaskBranchBase(f.taskId, base, onto); // Recovery after the ref transaction committed.
  f.ready(onto, newHead, rebased.digest);
  await assert.rejects(
    adapter.export(pin(), [], () => assert.fail()),
    { code: "stale-base" },
  );
  await assert.rejects(
    adapter.export(pin(), [head], () => {
      checkout.git("switch", "--quiet", branch);
    }),
    { code: "branch-checked-out" },
  );
  assert.equal(checkout.git("rev-parse", branch), head);
  checkout.git("switch", "--quiet", "main");
  await adapter.export(pin(), [head], () => {
    authorization++;
  });
  assert.equal(authorization, 2);
  assert.equal(checkout.git("rev-parse", branch), newHead);
  assert.equal(checkout.git("rev-parse", `${branch}^`), onto);
  assert.equal(checkout.git("rev-parse", "main"), onto);
  assert.equal(checkout.git("show", `${branch}:guide`), "new");
});

test("Task export rejects a concurrent branch update before the Git ref transaction", async () => {
  using f = fixture();
  const checkout = gitCheckout(f.root);
  checkout.write("guide", "old");
  const base = checkout.commit("docs: Initialize");
  checkout.git("switch", "--quiet", "-c", "work");
  checkout.write("guide", "new");
  const head = checkout.commit(subject);
  checkout.git("switch", "--quiet", "main");
  checkout.write("other", "concurrent change");
  const racingHead = checkout.commit("docs: Concurrent change");
  const branch = taskBranch(f.taskId);
  const ref = `refs/heads/${branch}`;
  checkout.git("update-ref", ref, base);

  const repository = await ensurePrivateRepository(f.root);
  await importGoalBase(checkout.checkout, repository, head);
  const git = localGit(f.root, branch);
  await git.initializePrivateBranch(base, f.taskId);
  await git.pinTaskCandidate(f.taskId, base, head);
  const candidateDigest = createHash("sha256")
    .update(await git.diff(base, head))
    .digest("hex");
  f.ready(base, head, candidateDigest);

  const binary = join(f.root, "racing-git");
  writeFileSync(
    binary,
    `#!/bin/sh
if [ "$1" = "-C" ]; then
  case "$*" in
    *" update-ref --stdin")
      /usr/bin/git -C "$2" update-ref ${ref} ${racingHead} ${base} || exit 1
      ;;
  esac
fi
exec /usr/bin/git "$@"
`,
    { mode: 0o700 },
  );
  const original = taskGit.localGit;
  const localGitSpy = spyOn(taskGit, "localGit").mockImplementation(
    (directory, name) =>
      directory === f.root && name === branch
        ? new LocalGitIntegration({
            binary,
            repository,
            stagingRoot: join(directory, "worktrees"),
            branch,
          })
        : original(directory, name),
  );
  try {
    const adapter = taskPublishGit(f.root, checkout.checkout);
    let authorizations = 0;
    await assert.rejects(
      adapter.export(
        {
          ...f.stage(),
          branch,
          baseMainCommit: base,
          candidateCommit: head,
          candidateDigest,
        },
        [base],
        () => {
          authorizations++;
        },
      ),
      { code: "stale-base" },
    );
    assert.equal(authorizations, 1);
    assert.equal(checkout.git("rev-parse", ref), racingHead);
  } finally {
    localGitSpy.mockRestore();
  }
});

test("an interrupted merge observation records one authorization when it advances after reopening the store", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.action("approve");
  await f.publisher().tick();
  f.merge();
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TEMP TRIGGER fail_merge_ack BEFORE INSERT ON events
    WHEN NEW.kind = 'task.publish-result' AND json_extract(NEW.data, '$.step') = 'observe-merge'
    BEGIN SELECT RAISE(ABORT, 'observation interrupted'); END;
  `),
  );
  await assert.rejects(f.publisher().tick(), { code: "write-failed" });
  assert.equal(f.stage().stage, "merge-queue");
  using reopened = openTestStore(f.filename);
  await f.publisher(reopened.store).tick();
  assert.equal(reopened.store.v2Task(f.taskId)?.stage, "done");
  const observation = f
    .events(reopened.store)
    .filter(({ data }) => (data as { step?: string }).step === "observe-merge");
  assert.deepEqual(
    observation.map(({ kind }) => kind),
    ["task.publish-result", "task.publish-authorized"],
  );
  assert.equal(
    new Set(
      observation.map(
        ({ data }) => (data as { operationId: string }).operationId,
      ),
    ).size,
    1,
  );
});

test("an unreadable remote never resends push, and confirmed absence retries the same intent", async () => {
  using f = fixture();
  f.ready();
  const originalPush = f.provider.push;
  const pushes: string[] = [];
  f.provider.push = async (...args) => {
    const latest = f.events()[0]!;
    assert.equal(latest.kind, "task.publish-authorized");
    pushes.push((latest.data as { operationId: string }).operationId);
    if (pushes.length === 1) throw new PublishError("publish-push-failed");
    await originalPush(...args);
  };
  await f.publisher().tick();
  const originalRead = f.provider.remoteHead;
  f.provider.remoteHead = async (destination) => {
    if (destination.branch !== destination.base)
      throw new PublishError("publish-poll-failed");
    return originalRead(destination);
  };
  await f.publisher().tick();
  assert.equal(pushes.length, 1);
  f.provider.remoteHead = originalRead;
  await f.publisher().tick();
  assert.equal(pushes.length, 2);
  assert.equal(new Set(pushes).size, 1);
  assert.equal(f.stage().prNumber, prIdentity.number);
});

test("fresh main after a crash reconciles the existing PR before rebasing", async () => {
  using f = fixture();
  f.ready();
  f.crashAfter("create-pr");
  await assert.rejects(f.publisher().tick(), /simulated crash/);
  f.main(newMain);
  await f.publisher().tick();
  assert.equal(f.stage().prNumber, prIdentity.number);
  await f.publisher().tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.stage().baseMainCommit, newMain);
  assert.equal(f.mutations.filter((step) => step === "create-pr").length, 1);
});

test("disabling the publisher holds waiting Tasks before any remote mutation", async () => {
  using f = fixture();
  f.ready();
  await f.publisher(f.store, f.git, false).tick();
  assert.equal(f.stage().holdReason, "publish-disabled");
  assert.deepEqual(f.mutations, []);
});

test("TTY Task review and resume bind the operator response to the displayed revision", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  const run = async (args: string[], confirmation: string) => {
    let diagnostic = "";
    const result = await runCli(
      ["--db", f.filename, ...args],
      {
        stdin: process.stdin,
        stdout: { write() {} },
        stderr: {
          write(text) {
            diagnostic += text;
          },
        },
        isTTY: true,
        prompt: () => confirmation,
      },
      f.root,
    );
    assert.equal(result, 0, diagnostic);
  };
  await run(
    ["task-review", f.taskId, "approve"],
    `task-approve ${f.taskId} ${f.stage().revision}`,
  );
  f.prState({ state: "closed" });
  await f.publisher().tick();
  assert.equal(f.stage().holdReason, "pr-closed");
  await run(
    ["task-resume", f.taskId],
    `task-resume ${f.taskId} ${f.stage().revision}`,
  );
  assert.equal(f.stage().holdReason, null);
  assert.ok(
    f
      .events()
      .filter(({ kind }) => kind === "task.operator-action")
      .every(({ data }) => (data as { origin?: string }).origin === "cli"),
  );
});

function reviewConductor(
  f: ReturnType<typeof fixture>,
  runs: string[],
  base = main,
  head = candidate,
  gitDir?: string,
  rebasedReview: "pass" | "concern" = "pass",
  timing?: {
    clock: () => number;
    runStage: () => void;
    recoveryBudget: TaskRecoveryBudget;
  },
  prDescriptionDigest?: string,
) {
  const journals = new Map<number, IntegrationEvent[]>();
  const at = "2026-12-06T00:00:00.000Z";
  return new Conductor({
    store: f.store,
    ...(timing && {
      clock: timing.clock,
      recoveryBudget: timing.recoveryBudget,
    }),
    ...(gitDir && {
      checkConfiguration: {
        gitDir,
        readLocal: () => ({ checks: reviewChecks }),
      },
    }),
    currentMain: async () => base,
    tryVmJobSlot: () => () => {},
    tasks: {
      initializeV2: async () => true,
      readV2VerificationDigest: () => checkVersion,
      async openV2(_, target) {
        const { resumePin, attempt } = target;
        const pin = resumePin ?? {
          base: target.base,
          candidate: f.stage().candidateCommit ?? head,
          digest: f.stage().candidateDigest ?? digest,
        };
        const journal = journals.get(attempt) ?? [];
        journals.set(attempt, journal);
        const created = () =>
          journal.push({
            kind: "candidate.created",
            candidate: pin.candidate,
            digest: pin.digest,
            at,
          });
        if (resumePin && !journal.length) {
          assert.ok(target.previousBase);
          if (gitDir)
            await localGit(f.root, taskBranch(f.taskId)).updateTaskBranchBase(
              f.taskId,
              target.previousBase,
              target.base,
            );
          created();
        }
        return {
          patchId: async () => digest,
          journal: { read: async () => [...journal] },
          flow: {
            verificationCheckRunner: {
              async run() {
                timing?.runStage();
                runs.push("check");
                return {
                  status: "exited",
                  exitCode: 0,
                  stdout: new Uint8Array(),
                  stderr: new Uint8Array(),
                };
              },
            },
            async worker() {
              runs.push("Executor");
              created();
              return pin;
            },
            async verify(run) {
              timing?.runStage();
              runs.push("check");
              journal.push({ kind: "verification.authorized", ...pin, at });
              journal.push({
                kind: "verification.finished",
                run,
                digest: pin.digest,
                review: "pass",
                at,
              });
              return true;
            },
            async review(run) {
              timing?.runStage();
              runs.push("review");
              const review = target.previousBase ? rebasedReview : "pass";
              const prDigests = prDescriptionDigest && {
                prContentDigest: digest,
                prDescriptionDigest,
              };
              journal.push({
                kind: "review.authorized",
                ...pin,
                ...prDigests,
                at,
              });
              journal.push({
                kind: "review.submitted",
                ...prDigests,
                run,
                digest: pin.digest,
                review,
                at,
              });
              return { ...pin, review };
            },
            async changes() {
              return [{ path: "docs/guide.md", newMode: "100644" }];
            },
            async reject() {
              assert.fail("candidate unexpectedly rejected");
            },
            async currentCandidate() {
              return pin;
            },
            async journalScopeGrant(on, grant) {
              journal.push({ kind: "scope.granted", grant, ...on, at });
            },
          },
        };
      },
    },
  });
}

test("Conductor sends a rebased Task through verification and both reviews without a second Executor run", async () => {
  using f = fixture();
  const runs: string[] = [];
  const conductor = reviewConductor(f, runs);
  for (const stage of ["implement", "check", "ai-review", "human-review"]) {
    await conductor.tick();
    assert.equal(f.stage().stage, stage);
  }
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  f.main(newMain);
  await publisher.tick();
  assert.deepEqual(f.mergeCalls, []);
  assert.equal(f.stage().stage, "check");
  const updated = f.stage().candidateCommit;
  await conductor.tick();
  assert.equal(f.stage().stage, "ai-review");
  await conductor.tick();
  assert.equal(f.stage().stage, "human-review");
  assert.throws(() => f.action("approve"), { code: "invalid-transition" });
  await publisher.tick();
  assert.equal(f.pr()?.head, updated);
  assert.deepEqual(runs, ["Executor", "check", "review", "check", "review"]);
  f.action("approve", undefined, "squash");
  await publisher.tick();
  assert.deepEqual(f.mergeCalls, [
    { number: prIdentity.number, method: "squash", head: updated },
  ]);
  assert.equal(f.stage().stage, "done");
  assert.equal(f.store.getGoal(f.goalId)?.status, "active");
});

for (const maxElapsedMs of [100, 25]) {
  test(`rebased verification and review honor an elapsed budget of ${maxElapsedMs} ms`, async () => {
    using f = fixture();
    let now = Date.now();
    const recoveryBudget = { maxAttempts: 10, maxElapsedMs };
    const runs: string[] = [];
    const conductor = reviewConductor(
      f,
      runs,
      main,
      candidate,
      undefined,
      "pass",
      {
        clock: () => now,
        runStage: () => {
          now += 30;
        },
        recoveryBudget,
      },
    );
    const usage = () =>
      f.store.workflowRead((db) => v2RecordedRecoveryUsage(db, f.taskId));
    for (let i = 0; i < 4; i++) await conductor.tick();
    assert.equal(f.stage().stage, "human-review");
    assert.equal(usage(), null);
    const publisher = f.publisher(
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      recoveryBudget,
    );
    await publisher.tick();
    f.action("approve");
    f.main(newMain);
    await publisher.tick();
    await conductor.tick();
    assert.equal(f.stage().stage, "ai-review");
    assert.deepEqual(usage(), { attempts: 1, elapsedMs: 30 });
    await conductor.tick();
    if (maxElapsedMs > 30) {
      assert.equal(f.stage().stage, "human-review");
      assert.deepEqual(usage(), { attempts: 1, elapsedMs: 60 });
    } else {
      assert.equal(f.stage().holdReason, "task-budget");
      assert.deepEqual(usage(), { attempts: 1, elapsedMs: 30 });
      assert.deepEqual(runs, ["Executor", "check", "review", "check"]);
    }
  });
}

test("human-review rebases leave recovery time and priority unchanged until a merge-queue rerun", async () => {
  using f = fixture();
  let now = Date.now();
  const recoveryBudget = { maxAttempts: 1, maxElapsedMs: 25 };
  const runs: string[] = [];
  const conductor = reviewConductor(
    f,
    runs,
    main,
    candidate,
    undefined,
    "pass",
    {
      clock: () => now,
      runStage: () => {
        now += 30;
      },
      recoveryBudget,
    },
  );
  for (let i = 0; i < 4; i++) await conductor.tick();
  const publisher = f.publisher(
    undefined,
    undefined,
    true,
    undefined,
    undefined,
    recoveryBudget,
  );
  const usage = () =>
    f.store.workflowRead((db) => v2RecordedRecoveryUsage(db, f.taskId));
  const reruns = () =>
    f.store.workflowRead((db) => v2CleanRebaseReruns(db, f.taskId));
  for (const onto of [newMain, "1".repeat(40), "2".repeat(40)]) {
    assert.equal(f.stage().stage, "human-review");
    await publisher.tick();
    f.main(onto);
    await publisher.tick();
    assert.equal(f.stage().stage, "check");
    await conductor.tick();
    assert.equal(f.stage().stage, "ai-review");
    await conductor.tick();
    assert.equal(f.stage().stage, "human-review");
    assert.equal(f.stage().holdReason, null);
  }
  assert.equal(usage(), null);
  assert.equal(reruns(), 0);
  const rebaseEvents = f
    .events()
    .filter(({ kind }) => kind === "task.base-updated");
  assert.equal(rebaseEvents.length, 3);
  for (const event of rebaseEvents)
    assert.partialDeepStrictEqual(event.data, { stage: "human-review" });
  assert.ok(!f.events().some(({ kind }) => kind === "task.merge-queue-notice"));
  await publisher.tick();
  f.action("approve");
  f.main("3".repeat(40));
  await publisher.tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(reruns(), 1);
  assert.deepEqual(usage(), { attempts: 1, elapsedMs: 0 });
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.recovery-attempt")?.data,
    { kind: "clean-rebase-rerun", cause: { stage: "merge-queue" } },
  );
  assert.ok(!f.events().some(({ kind }) => kind === "task.merge-queue-notice"));
});

function goalSwitch(
  f: ReturnType<typeof fixture>,
  method: "off" | "squash" | "merge",
) {
  return f.store.setV2GoalAutoMerge(
    f.goalId,
    method,
    f.store.goalAutoMergeConfirmations(f.goalId)[method],
    "operator-ui",
  );
}

function recordReviewPass(
  f: ReturnType<typeof fixture>,
  prDescriptionDigest?: string,
  prContentDigest?: string,
) {
  const state = f.stage();
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.ai-review-passed", "task", f.taskId, {
      run: "review-run",
      ...(prDescriptionDigest && { prDescriptionDigest }),
      ...(prContentDigest && { prContentDigest }),
      head: state.candidateCommit,
      base: state.baseMainCommit,
      journalAttempt: state.journalAttempt,
    }),
  );
}

function recordCheckApproval(f: ReturnType<typeof fixture>) {
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.operator-action", "task", f.taskId, {
      action: "approve-checks",
      journalAttempt: f.stage().journalAttempt,
      answerer: human,
    }),
  );
}

function recordConfiguredCheck(f: ReturnType<typeof fixture>) {
  const state = f.stage();
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.checks-passed", "task", f.taskId, {
      head: state.candidateCommit,
      base: state.baseMainCommit,
      checkDefinitionVersion: state.checkDigest,
      reviewRuleVersion: f.store.v2ReviewRulesVersion(f.goalId),
      configVersion: f.store.v2PinnedCheckConfiguration(state)!.configVersion,
      gates: ["unit"],
    }),
  );
}

for (const scenario of [
  "project-human-only",
  "human-review-paths",
  "protected-paths",
  "grading-input",
  "check-approval",
  "size-files",
  "size-lines",
  "diff-unavailable",
  "many-protected-paths",
  ".github/workflows/ci.yml",
  ".github/CODEOWNERS",
  ".github/dependabot.yml",
  ".github/actions/ci/action.yml",
  ".github/a\tb.yml",
  ".gitmodules",
  ".gitattributes",
  "CODEOWNERS",
  "docs/CODEOWNERS",
  "AGENTS.md",
  "docs/deep/AGENTS.md",
  "AGENTS.override.md",
  "docs/deep/Agents.Override.MD",
  "docs/deep/CLAUDE.md",
  "GEMINI.md",
  "docs/deep/GeMiNi.md",
  ".claude/settings.json",
  "docs/deep/.Claude/settings.json",
  ".codex/config.toml",
  "docs/deep/.Codex/config.toml",
  "docs/deep/.CursorRules",
  "docs/deep/.Cursor/rules/project.mdc",
  "docs/deep/.Gemini/settings.json",
  "rename-into-github",
  "rename-out-of-github",
] as const) {
  test(`v2 review tier requires a human for ${scenario} and the Goal can merge after approval`, async () => {
    using f = fixture();
    const repo = gitCheckout(f.root);
    const path =
      scenario.includes("/") ||
      scenario.includes(".") ||
      scenario === "CODEOWNERS"
        ? scenario
        : null;
    const githubPath = ".github/workflows/source.yml";
    mkdirSync(join(repo.checkout, ".github/workflows"), { recursive: true });
    mkdirSync(join(repo.checkout, ".github/actions/ci"), { recursive: true });
    mkdirSync(join(repo.checkout, "docs/deep"), { recursive: true });
    repo.write(
      scenario === "rename-out-of-github" ? githubPath : "guide",
      "old\n",
    );
    const base = repo.commit("docs: initialize");
    if (scenario === "rename-into-github") repo.git("mv", "guide", githubPath);
    else if (scenario === "rename-out-of-github")
      repo.git("mv", githubPath, "guide");
    else if (scenario === "many-protected-paths") {
      for (let index = 0; index < 40; index++)
        repo.write(`.github/${index}.yml`, "new\n");
    } else {
      const changed =
        scenario === "human-review-paths" ? ".envrc" : (path ?? "guide");
      mkdirSync(dirname(join(repo.checkout, changed)), { recursive: true });
      repo.write(changed, "new\nmore\n");
    }
    if (scenario === "size-files") repo.write("second", "new\n");
    const head = repo.commit(subject);
    const repository = join(repo.checkout, ".git");
    if (scenario !== "diff-unavailable")
      f.git.repository = async () => repository;
    f.main(base);
    f.ready(base, head);
    recordReviewPass(f);
    if (scenario === "check-approval") recordCheckApproval(f);
    if (scenario === "protected-paths" || scenario === "grading-input") {
      const checks = parseChecksConfig(
        {
          protectedPaths: scenario === "protected-paths" ? ["guide"] : [],
          definitions: [
            {
              name: "unit",
              argv: ["test"],
              mode: "gate",
              where: "verification-vm",
              when: ["before-ai-review"],
              inputs: [scenario === "grading-input" ? "guide" : "test"],
            },
          ],
        },
        "local",
      );
      f.store.configureV2Checks({
        gitDir: repository,
        readLocal: () => ({ checks }),
      });
    } else
      f.store.configureV2Checks({
        gitDir: repository,
        readLocal: () => ({ checks: reviewChecks }),
      });
    if (scenario !== "project-human-only")
      f.changeAutoMergeRule({
        mode: "ai-tier",
        sampleRate: 0,
        ...(scenario === "size-files" && { maxChangedFiles: 1 }),
        ...(scenario === "size-lines" && { maxChangedLines: 1 }),
      });
    goalSwitch(f, "merge");
    recordConfiguredCheck(f);
    f.provider.baseEnforcement = async () => "strict";
    const publisher = f.publisher();
    await publisher.tick();
    await publisher.tick();
    const tier = f.store.v2TaskOperatorView(f.taskId)?.reviewTier;
    const code =
      path ||
      scenario.startsWith("rename-") ||
      scenario === "many-protected-paths"
        ? "repository-control-paths"
        : scenario.startsWith("size")
          ? "size-limit"
          : scenario === "grading-input"
            ? "protected-paths"
            : scenario;
    assert.equal(tier?.tier, "human");
    assert.ok(Array.isArray(tier.reasons));
    assert.ok(
      tier.reasons.some((reason) => reason === code),
      JSON.stringify(tier),
    );
    if ((path && !path.includes("\t")) || scenario.startsWith("rename-")) {
      assert.ok(Array.isArray(tier.paths));
      assert.ok(tier.paths.includes(path ?? githubPath));
    }
    assert.equal(
      f.events().filter(({ kind }) => kind === "task.review-tier").length,
      1,
    );
    if (scenario === "many-protected-paths") {
      assert.equal(tier.paths.length, 32);
      const state = f.store.knownV2Task(f.taskId)!;
      const versions = f.store.v2MergeVersions(state);
      const saved = f.store.workflowRead((db) =>
        v2ReviewTierEvidence(db, state, versions),
      );
      assert.equal(saved?.malformed, false);
      assert.equal(saved?.review.paths.length, 32);
      await publisher.tick();
      assert.equal(
        f.events().filter(({ kind }) => kind === "task.review-tier").length,
        1,
      );
    }
    assert.ok(!f.events().some(({ kind }) => kind === "task.rule-approval"));
    assert.deepEqual(f.mergeCalls, []);
    if (path?.includes("\t")) {
      const revision = f.stage().revision;
      await publisher.tick();
      assert.equal(f.stage().revision, revision);
      assert.equal(
        f.events().filter(({ kind }) => kind === "task.review-tier").length,
        1,
      );
      assert.ok(
        validReviewTier(f.store.v2TaskOperatorView(f.taskId)?.reviewTier),
      );
    }
    f.action("approve");
    await publisher.tick();
    assert.deepEqual(f.mergeCalls, [{ number: 7, method: "merge", head }]);
    assert.equal(f.stage().stage, "done");
    assert.partialDeepStrictEqual(
      f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
      {
        trigger: "goal-auto-merge",
        approvalKind: "human",
        remoteEnforcement: "strict",
      },
    );
  });
}

async function prepareAiTier(
  f: ReturnType<typeof fixture>,
  sampleRate = 0,
  configured = true,
) {
  const repo = gitCheckout(f.root);
  repo.write("guide", "old\n");
  const base = repo.commit("docs: initialize");
  repo.write("guide", "new\n");
  const head = repo.commit(subject);
  const gitDir = await ensurePrivateRepository(f.root);
  await importGoalBase(repo.checkout, gitDir, head);
  const configuration = { gitDir, readLocal: () => ({ checks: reviewChecks }) };
  f.git.repository = async () => gitDir;
  f.main(base);
  f.changeAutoMergeRule(
    parseConfig(
      {
        version: 1,
        review: {
          autoMerge: {
            mode: "ai-tier",
            ...(sampleRate !== undefined && { sampleRate }),
          },
        },
      },
      "local",
    ).review!.autoMerge!,
  );
  f.ready(base, head);
  if (configured) {
    f.store.configureV2Checks(configuration);
    recordConfiguredCheck(f);
  }
  recordReviewPass(f);
  f.provider.baseEnforcement = async () => "strict";
  return { repo, base, head, configuration };
}

test("merge approval rejects the automatic tier after a malformed invalidation", async () => {
  using f = fixture();
  await prepareAiTier(f);
  goalSwitch(f, "squash");
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.approval-invalidated", "task", f.taskId, {
      changed: { field: "goalAutoMergeRevision" },
    }),
  );
  const publisher = f.publisher();
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().stage, "human-review");
  const reasons = f.store.v2TaskOperatorView(f.taskId)?.reviewTier?.reasons;
  assert.ok(Array.isArray(reasons));
  assert.ok(reasons.includes("rule-approval-void"));
  assert.deepEqual(f.mergeCalls, []);
});

function damageSavedReviewTier(
  f: ReturnType<typeof fixture>,
  changes: Record<string, unknown>,
) {
  // listEvents は新しい順なので、.at(-1) は最初の AI 階層の記録を取る。
  const prior = f
    .events()
    .filter(({ kind }) => kind === "task.review-tier")
    .at(-1);
  assert.ok(prior);
  const damaged = Object.fromEntries(
    Object.entries({
      ...(prior.data as Record<string, unknown>),
      ...changes,
    }).filter(([, value]) => value !== undefined),
  );
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.review-tier", "task", f.taskId, damaged),
  );
}

function assertMalformedReviewTierRepaired(
  f: ReturnType<typeof fixture>,
  previousRevision: number,
) {
  assert.equal(f.stage().stage, "human-review");
  assert.equal(f.stage().revision, previousRevision + 1);
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.stage-changed")?.data,
    {
      from: "human-review",
      to: "human-review",
      reason: "review-tier-reasons-invalid",
      revision: previousRevision + 1,
    },
  );
  const tier = f.store.v2TaskOperatorView(f.taskId)?.reviewTier;
  assert.equal(tier?.tier, "human");
  assert.ok(tier.reasons.includes("review-tier-reasons-invalid"));
  assert.deepEqual(f.mergeCalls, []);
  assert.equal(
    f.events().filter(({ kind }) => kind === "task.rule-approval").length,
    0,
  );
}

test(`${reviewTierReasonValues.length} unique review reasons and ${REVIEW_TIER_PATH_LIMIT} paths do not trigger review tier repair`, async () => {
  using f = fixture();
  await prepareAiTier(f);
  const publisher = f.publisher();
  await publisher.tick();
  const before = f
    .events()
    .filter(({ kind }) => kind === "task.review-tier").length;
  damageSavedReviewTier(f, {
    reasons: [...reviewTierReasonValues],
    paths: Array.from(
      { length: REVIEW_TIER_PATH_LIMIT },
      (_, index) => `src/file-${index}.ts`,
    ),
  });

  const displayed = f.store.v2TaskOperatorView(f.taskId)?.reviewTier;
  assert.equal(displayed?.reasons.length, reviewTierReasonValues.length);
  assert.equal(displayed?.paths.length, REVIEW_TIER_PATH_LIMIT);
  assert.ok(validReviewTier(displayed));
  await publisher.tick();
  const afterRepair = f
    .events()
    .filter(({ kind }) => kind === "task.review-tier").length;
  assert.equal(afterRepair, before + 2);
  assert.equal(
    f
      .events()
      .some(
        ({ kind, data }) =>
          kind === "task.review-tier" &&
          (data as Record<string, unknown>).malformedReasons === true,
      ),
    false,
  );
  assert.equal(
    f
      .events()
      .some(
        ({ kind, data }) =>
          kind === "task.stage-changed" &&
          (data as Record<string, unknown>).reason ===
            "review-tier-reasons-invalid",
      ),
    false,
  );
  await publisher.tick();
  assert.equal(
    f.events().filter(({ kind }) => kind === "task.review-tier").length,
    afterRepair,
  );
});

test("host writes a maximum review tier that the Workplace accepts", async () => {
  using f = fixture();
  await prepareAiTier(f);
  const publisher = f.publisher();
  await publisher.tick();
  const state = f.stage();
  const versions = f.store.v2MergeVersions(state);
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.review-tier", "task", f.taskId, {
      ...v2MergeTuple(state, versions.reviewRulesVersion),
      tier: "ai",
      reasons: ["review-tier-reasons-invalid"],
      paths: [],
      outsidePredicted: 0,
      outsidePredictedPaths: [],
      goalAutoMergeRevision: versions.goalAutoMerge.revision,
      checksCurrent: true,
      checkConfigVersion: versions.pinnedChecks?.configVersion ?? null,
    }),
  );
  const allReasons = [...reviewTierReasonValues];
  const maximumReasons = allReasons.filter(
    (reason) => reason !== "review-tier-reasons-invalid",
  );
  f.store.evaluateV2ReviewTier = async (_state, _gitDir, _versions, _run) => ({
    tier: "human",
    reasons: maximumReasons,
    paths: Array.from(
      { length: REVIEW_TIER_PATH_LIMIT },
      (_, index) => `src/file-${index}.ts`,
    ),
    outsidePredicted: 0,
    outsidePredictedPaths: [],
  });

  await publisher.tick();

  const written = f
    .events()
    .find(
      ({ kind, data }) =>
        kind === "task.review-tier" &&
        Array.isArray((data as Record<string, unknown>).reasons) &&
        ((data as Record<string, unknown>).reasons as unknown[]).length ===
          allReasons.length,
    );
  assert.ok(written);
  const data = written.data as Record<string, unknown>;
  assert.equal((data.reasons as unknown[]).length, allReasons.length);
  assert.equal((data.paths as unknown[]).length, REVIEW_TIER_PATH_LIMIT);
  assert.ok(
    validReviewTier({
      tier: data.tier,
      reasons: data.reasons,
      paths: data.paths,
    }),
  );
  const current = f.store.knownV2Task(f.taskId)!;
  const currentVersions = f.store.v2MergeVersions(current);
  const saved = f.store.workflowRead((db) =>
    v2ReviewTierEvidence(db, current, currentVersions),
  );
  assert.equal(saved?.malformed, false);
  assert.equal(saved?.review.reasons.length, allReasons.length);
  assert.equal(saved?.review.paths.length, REVIEW_TIER_PATH_LIMIT);
  const eventCount = f
    .events()
    .filter(({ kind }) => kind === "task.review-tier").length;
  await publisher.tick();
  assert.equal(
    f.events().filter(({ kind }) => kind === "task.review-tier").length,
    eventCount,
  );
});

test("host writes evaluated review reasons without duplicates", async () => {
  using f = fixture();
  const repo = gitCheckout(f.root);
  repo.write("guide", "old\n");
  const base = repo.commit("docs: initialize");
  repo.write("guide", "new\n");
  repo.write(".envrc", "changed\n");
  mkdirSync(join(repo.checkout, ".github/workflows"), { recursive: true });
  repo.write(".github/workflows/ci.yml", "name: ci\n");
  const head = repo.commit(subject);
  const gitDir = await ensurePrivateRepository(f.root);
  await importGoalBase(repo.checkout, gitDir, head);
  f.git.repository = async () => gitDir;
  f.main(base);
  f.ready(base, head);
  f.changeAutoMergeRule({ mode: "human-only", sampleRate: 0 });
  recordCheckApproval(f);
  const checks = parseChecksConfig(
    {
      protectedPaths: ["guide"],
      definitions: [
        {
          name: "unit",
          argv: ["test"],
          mode: "gate",
          where: "verification-vm",
          when: ["before-ai-review"],
          inputs: ["test"],
        },
      ],
    },
    "local",
  );
  f.store.configureV2Checks({
    gitDir,
    readLocal: () => ({ checks }),
  });

  const publisher = f.publisher();
  await publisher.tick();

  const written = f
    .events()
    .find(
      ({ kind, data }) =>
        kind === "task.review-tier" &&
        Array.isArray((data as Record<string, unknown>).reasons) &&
        ((data as Record<string, unknown>).reasons as unknown[]).length > 1,
    );
  assert.ok(written);
  const data = written.data as Record<string, unknown>;
  assert.ok(
    validReviewTier({
      tier: data.tier,
      reasons: data.reasons,
      paths: data.paths,
    }),
  );
  const reasons = data.reasons as string[];
  assert.deepEqual(
    [...reasons].sort(),
    [
      "project-human-only",
      "goal-auto-merge-off",
      "check-approval",
      "human-review-paths",
      "protected-paths",
      "repository-control-paths",
      "ai-review-unavailable",
      "check-evidence-unavailable",
    ].sort(),
  );
  assert.equal(new Set(reasons).size, reasons.length);
  assert.ok((data.paths as unknown[]).length <= REVIEW_TIER_PATH_LIMIT);
});

for (const [label, changes] of [
  ["more than 32 paths", { paths: Array(33).fill("src/file.ts") }],
  ["control character path", { paths: ["src/\u0001file.ts"] }],
] as const) {
  test(`saved review tier ${label} is normalized for display and stays human`, async () => {
    using f = fixture();
    await prepareAiTier(f);
    const publisher = f.publisher();
    await publisher.tick();
    const { revision } = f.stage();
    damageSavedReviewTier(f, changes);

    const displayed = f.store.v2TaskOperatorView(f.taskId)?.reviewTier;
    assert.deepEqual(displayed, {
      tier: "human",
      reasons: ["review-tier-reasons-invalid"],
      paths: [],
    });
    assert.ok(validReviewTier(displayed));
    await publisher.tick();
    assertMalformedReviewTierRepaired(f, revision);
  });
}

test("a malformed marker on damaged saved evidence stays on the repaired record", async () => {
  using f = fixture();
  await prepareAiTier(f);
  const publisher = f.publisher();
  await publisher.tick();
  damageSavedReviewTier(f, { reasons: "broken", malformedReasons: true });

  await publisher.tick();

  const repaired = f.events().find(({ kind }) => kind === "task.review-tier");
  assert.ok(repaired);
  assert.equal(
    (repaired.data as Record<string, unknown>).malformedReasons,
    true,
  );
  assert.ok(
    ((repaired.data as Record<string, unknown>).reasons as string[]).includes(
      "review-tier-reasons-invalid",
    ),
  );
  assert.equal(f.stage().stage, "human-review");
  assert.deepEqual(f.mergeCalls, []);
});

test("PR recording preserves a malformed marker after recovering a created PR", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  f.crashAfter("create-pr");
  await assert.rejects(publisher.tick());
  assert.ok(f.pr());
  const state = f.stage();
  const versions = f.store.v2MergeVersions(state);
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.review-tier", "task", f.taskId, {
      ...v2MergeTuple(state, versions.reviewRulesVersion),
      tier: "human",
      reasons: "broken",
      malformedReasons: true,
      goalAutoMergeRevision: versions.goalAutoMerge.revision,
      checksCurrent: true,
      checkConfigVersion: versions.pinnedChecks?.configVersion ?? null,
    }),
  );

  await publisher.tick();

  const repaired = f.events().find(({ kind }) => kind === "task.review-tier");
  assert.ok(repaired);
  assert.equal(
    (repaired.data as Record<string, unknown>).malformedReasons,
    true,
  );
  assert.equal(f.stage().stage, "human-review");
  assert.deepEqual(f.mergeCalls, []);
});

test("a malformed binding preserves its saved marker during repair", async () => {
  using f = fixture();
  await prepareAiTier(f);
  const publisher = f.publisher();
  await publisher.tick();
  damageSavedReviewTier(f, { head: 7, malformedReasons: true });
  const revision = f.stage().revision;

  await publisher.tick();
  const repaired = f.events().find(({ kind }) => kind === "task.review-tier");
  assert.ok(repaired);
  assert.equal(
    (repaired.data as Record<string, unknown>).malformedReasons,
    true,
  );
  assert.equal(f.stage().revision, revision + 1);
  const repairRevision = f.stage().revision;

  await publisher.tick();
  assert.equal(f.stage().revision, repairRevision);
  assert.equal(
    f.events().filter(({ kind }) => kind === "task.review-tier").length,
    3,
  );
  assert.deepEqual(f.mergeCalls, []);
});

test(
  "multiple malformed saved review records for one Task are repaired and reported once",
  { timeout: 30_000 },
  async () => {
    using f = fixture();
    const { head } = await prepareAiTier(f);
    goalSwitch(f, "squash");
    const errors: unknown[] = [];
    const publisher = f.publisher(
      f.store,
      f.git,
      true,
      undefined,
      f.provider,
      undefined,
      (error) => errors.push(error),
    );
    await publisher.tick();
    assert.equal(f.store.v2TaskOperatorView(f.taskId)?.reviewTier?.tier, "ai");
    for (const changes of [
      { reasons: null, malformedReasons: 1 },
      { reasons: "broken-again" },
      { reasons: [7] },
      { reasons: [null] },
      { reasons: ["bogus"] },
      { tier: 7 },
      { paths: "x" },
      { tier: "human", reasons: [7] },
      { journalAttempt: "1" },
      { goalAutoMergeRevision: undefined },
      { checksCurrent: "true" },
      { head: 7 },
    ]) {
      const { revision } = f.stage();
      damageSavedReviewTier(f, changes);
      assert.deepEqual(f.store.v2TaskOperatorView(f.taskId)?.reviewTier, {
        tier: "human",
        reasons: ["review-tier-reasons-invalid"],
        paths: [],
      });
      await publisher.tick();
      assertMalformedReviewTierRepaired(f, revision);
    }

    const revisionAfterRepair = f.stage().revision;
    await publisher.tick();
    await publisher.tick();
    assert.equal(f.stage().revision, revisionAfterRepair);
    assert.equal(errors.length, 1);
    const [error] = errors;
    assert.ok(error instanceof Error);
    assert.equal(error.message, `review-tier-reasons-invalid task=${f.taskId}`);
    assert.equal(
      f
        .events()
        .filter(
          ({ kind, data }) =>
            kind === "task.review-tier" &&
            (data as Record<string, unknown>).malformedReasons === true,
        ).length,
      1,
    );
    f.action("approve");
    await publisher.tick();
    assert.deepEqual(f.mergeCalls, [{ number: 7, method: "squash", head }]);
    assert.equal(f.stage().stage, "done");
    assert.equal(
      f.events().filter(({ kind }) => kind === "task.rule-approval").length,
      0,
    );
  },
);

test("same-tuple malformed review reasons are repaired when the open PR is recorded again", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  const { revision } = f.stage();
  damageSavedReviewTier(f, { reasons: "broken" });

  await publisher.tick();

  assert.equal(f.stage().stage, "human-review");
  assert.equal(f.stage().revision, revision + 1);
  const invalidEvents = f
    .events()
    .filter(
      ({ kind, data }) =>
        kind === "task.review-tier" &&
        (data as Record<string, unknown>).malformedReasons === true,
    );
  assert.equal(invalidEvents.length, 1);
  assert.equal(
    f
      .events()
      .filter(
        ({ kind, data }) =>
          kind === "task.stage-changed" &&
          (data as Record<string, unknown>).reason ===
            "review-tier-reasons-invalid",
      ).length,
    1,
  );
});

test("malformed saved review reasons require human review after approval invalidation", async () => {
  using f = fixture();
  await prepareAiTier(f);
  goalSwitch(f, "squash");
  const publisher = f.publisher();
  await publisher.tick();
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.approval-invalidated", "task", f.taskId, {
      reason: "carry-source-unverified",
    }),
  );
  const { revision } = f.stage();
  damageSavedReviewTier(f, { reasons: undefined });
  await publisher.tick();
  assertMalformedReviewTierRepaired(f, revision);
  await publisher.tick();
  assert.equal(f.stage().revision, revision + 1);
});

test("malformed saved review reasons keep human review when the diff recovers", async () => {
  using f = fixture();
  await prepareAiTier(f);
  goalSwitch(f, "squash");
  const publisher = f.publisher();
  await publisher.tick();
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.reviewTier?.tier, "ai");

  const repository = f.git.repository;
  f.git.repository = async () => {
    throw new Error("fixture repository unavailable");
  };
  const { revision } = f.stage();
  damageSavedReviewTier(f, { reasons: {} });
  await publisher.tick();
  assertMalformedReviewTierRepaired(f, revision);
  assert.ok(
    f.store
      .v2TaskOperatorView(f.taskId)
      ?.reviewTier?.reasons.includes("diff-unavailable"),
  );

  f.git.repository = repository;
  for (let tick = 0; tick < 4; tick++) await publisher.tick();

  assert.equal(f.stage().stage, "human-review");
  const tier = f.store.v2TaskOperatorView(f.taskId)?.reviewTier;
  assert.equal(tier?.tier, "human");
  assert.ok(tier.reasons.includes("review-tier-reasons-invalid"));
  assert.ok(!tier.reasons.includes("diff-unavailable"));
  assert.deepEqual(f.mergeCalls, []);
});

for (const trigger of [
  "ai-tier",
  "human",
  "human with a restore between reads",
  "human after the host rendering changes",
] as const) {
  test(`a same-head PR body edit returns ${trigger} approval to AI review`, async () => {
    using f = fixture();
    const humanApproval = trigger !== "ai-tier";
    if (trigger === "ai-tier") {
      await prepareAiTier(f);
      goalSwitch(f, "squash");
    } else {
      f.ready();
      recordReviewPass(f, contentDigest([subject, ""]));
    }
    const publisher = f.publisher();
    await publisher.tick();
    if (humanApproval) f.action("approve", undefined, "squash");
    else await publisher.tick();
    assert.equal(f.stage().stage, "merge-queue");
    const { journalAttempt } = f.stage();

    const expectedPrContentDigest = f.pr()?.contentDigest;
    const hostTitle = f.title();
    const hostBody = f.body();
    const title = "docs: operator title";
    const body = hostBody + "\nOperator edit";
    if (humanApproval) {
      const read = f.provider.readPullRequest;
      let reads = 0;
      f.provider.readPullRequest = async (...args) => {
        if (++reads === 2) f.editPr(title, body);
        return read(...args);
      };
    } else {
      f.editPr(title, body);
    }
    const observedPrContentDigest = pullRequestContentDigest(title, body);
    const mutations = [...f.mutations];
    await publisher.tick();
    assert.deepEqual(f.mergeCalls, []);
    assert.deepEqual(f.mutations, mutations);
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "ai-review",
      holdReason: null,
      journalAttempt: journalAttempt + 1,
    });
    assert.partialDeepStrictEqual(
      f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
      {
        reason: "pr-content-changed",
        matched: false,
        expectedPrContentDigest,
        observedPrContentDigest,
      },
    );
    assert.partialDeepStrictEqual(
      f.events().find(({ kind }) => kind === "task.approval-invalidated")?.data,
      { changed: ["prContent"] },
    );
    assert.deepEqual(
      f.events().find(({ kind }) => kind === "task.pr-content-observed")?.data,
      {
        number: f.pr()!.number,
        head: f.pr()!.head,
        digest: observedPrContentDigest,
        title,
        body,
      },
    );

    const state = f.stage();
    recordReviewPass(f, contentDigest([subject, ""]), observedPrContentDigest);
    f.store.transitionV2Task(f.taskId, state.revision, {
      stage: "human-review",
      reason: "review-pass",
    });
    await publisher.tick();
    if (
      trigger === "human" ||
      trigger === "human after the host rendering changes"
    )
      f.editPr(hostTitle, hostBody);
    const rendererChanged =
      trigger === "human after the host rendering changes";
    if (rendererChanged)
      f.git.screen = async () => `${subject}\n\nNew host rendering`;
    if (trigger === "human with a restore between reads") {
      f.editPr(title, body + "\nAnother edit");
      const read = f.provider.readPullRequest;
      let reads = 0;
      f.provider.readPullRequest = async (...args) => {
        if (++reads === 2) f.editPr(hostTitle, hostBody);
        return read(...args);
      };
    }
    await publisher.tick();
    if (humanApproval) {
      const restored = f.stage();
      assert.partialDeepStrictEqual(restored, {
        stage: "ai-review",
        holdReason: null,
        journalAttempt: journalAttempt + 2,
      });
      assert.equal(
        f.store.workflowRead((db) => latestObservedPrText(db, restored)),
        null,
      );
      assert.deepEqual(f.mutations, mutations);
      if (rendererChanged) return;
      recordReviewPass(
        f,
        contentDigest([subject, ""]),
        expectedPrContentDigest,
      );
      f.store.transitionV2Task(f.taskId, restored.revision, {
        stage: "human-review",
        reason: "review-pass",
      });
      await publisher.tick();
      f.action("approve", undefined, "squash");
      await publisher.tick();
    } else await publisher.tick();
    assert.equal(f.stage().stage, "done");
    assert.deepEqual(f.mutations, [...mutations, "merge"]);
    assert.deepEqual(f.mergeMessages, [
      humanApproval
        ? { subject: `${hostTitle} (#${f.pr()!.number})`, body: hostBody }
        : { subject: `${title} (#${f.pr()!.number})`, body },
    ]);
    assert.partialDeepStrictEqual(
      f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
      {
        matched: true,
        prContentMatch: humanApproval ? "expected" : "reviewed",
        mergeMessagePinned: true,
      },
    );
  });
}

for (const malformedRepair of [false, true]) {
  test(`publisher replaces an older observed edit with a pre-normalization digest${malformedRepair ? " after a malformed repair-state" : ""}`, async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher();
    await publisher.tick();
    const title = "docs: edited title";
    const body = "First line\r\nSecond line";
    const legacyDigest = createHash("sha256")
      .update(JSON.stringify([title, body]))
      .digest("hex");
    f.store.workflowWrite((db, audit) => {
      audit.append("task.pr-content-observed", "task", f.taskId, {
        number: f.pr()!.number,
        head: f.pr()!.head,
        digest: legacyDigest,
        title,
        body,
      });
      if (malformedRepair) {
        db.exec("PRAGMA ignore_check_constraints = ON");
        try {
          db.query(
            `INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
             VALUES (?, ?, 'task.repair-state', 'task', ?, '{')`,
          ).run(randomUUID(), audit.at, f.taskId);
        } finally {
          db.exec("PRAGMA ignore_check_constraints = OFF");
        }
      }
    });
    f.editPr(title, body.replaceAll("\r\n", "\n"));
    f.ready(main, newMain);
    const previousMutations = f.mutations.length;
    await assert.doesNotReject(() => publisher.tick());
    assert.deepEqual(f.mutations.slice(previousMutations), [
      "export",
      "push",
      "update-pr",
    ]);
    assert.equal(f.stage().stage, "human-review");
    assert.equal(f.pr()?.head, newMain);
    assert.ok(f.body().includes(newMain));
    assert.equal(
      f.store
        .listTaskEventHeaders(f.taskId, 1000)
        .filter(({ kind }) => kind === "task.pr-content-observed").length,
      1,
    );
  });
}

test("publisher reassesses historical text edited onto an already reviewed head", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  const older = { title: f.title(), body: f.body() };
  const title = "docs: new operator edit";
  const body = "New text on the new head.";
  const push = f.provider.push;
  f.provider.push = async (...args) => {
    await push(...args);
    f.editPr(title, body);
  };
  f.ready(main, newMain);
  await publisher.tick();
  assert.equal(f.stage().stage, "ai-review");
  recordReviewPass(
    f,
    contentDigest([subject, ""]),
    pullRequestContentDigest(title, body),
  );
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "human-review",
    reason: "review-pass",
  });
  await publisher.tick();
  assert.ok(
    f
      .events()
      .some(
        ({ kind, data }) =>
          kind === "task.publish-ready" &&
          (data as { head?: string }).head === newMain,
      ),
  );
  const mutations = [...f.mutations];
  assert.ok(!mutations.includes("update-pr"));
  f.editPr(older.title, older.body);
  await publisher.tick();
  assert.equal(f.stage().stage, "ai-review");
  assert.deepEqual(f.mutations, mutations);
});

for (const recover of [false, true]) {
  test(`publisher ${recover ? "reassesses a changed create after restart" : "treats an immediate create mismatch as a write failure"}`, async () => {
    using f = fixture();
    f.ready();
    const body = "Edited before the create was confirmed.";
    const open = f.provider.openPullRequest;
    f.provider.openPullRequest = async (...args) => {
      await open(...args);
      f.editPr(f.title(), body);
      if (recover) throw new Error("create reply lost");
    };
    const publisher = f.publisher();
    if (recover) {
      await assert.rejects(publisher.tick(), /create reply lost/);
      assert.equal(f.stage().prNumber, null);
      await f.publisher().tick();
    } else {
      await publisher.tick();
      assert.equal(f.stage().stage, "human-review");
      assert.equal(f.stage().prNumber, null);
      assert.ok(
        !f.events().some(({ kind }) => kind === "task.pr-content-observed"),
      );
      assert.ok(
        !f
          .events()
          .some(
            ({ kind, data }) =>
              kind === "task.publish-result" &&
              (data as { step?: string }).step === "create-pr",
          ),
      );
      return;
    }
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "ai-review",
      holdReason: null,
      prNumber: prIdentity.number,
    });
    assert.equal(f.mutations.filter((step) => step === "create-pr").length, 1);
    assert.partialDeepStrictEqual(
      f.events().find(({ kind }) => kind === "task.pr-content-observed")?.data,
      { body, number: prIdentity.number },
    );
    assert.ok(!f.mutations.includes("update-pr"));
  });
}

test("publisher accepts normalized line endings and trailing whitespace after create and update", async () => {
  using f = fixture();
  f.ready();
  const normalize = () =>
    f.editPr(f.title(), f.body().replaceAll("\n", "\r\n") + "\r\n \t");
  const create = f.provider.openPullRequest;
  f.provider.openPullRequest = async (...args) => {
    await create(...args);
    normalize();
  };
  const update = f.provider.updatePullRequest!;
  f.provider.updatePullRequest = async (...args) => {
    await update(...args);
    normalize();
  };
  const publisher = f.publisher();
  await publisher.tick();
  assert.equal(f.stage().prNumber, prIdentity.number);
  f.git.screen = async () => `${subject}\n\nRevised rendering`;
  await publisher.tick();
  assert.equal(f.mutations.at(-1), "update-pr");
  assert.equal(f.stage().stage, "human-review");
  assert.ok(
    f
      .events()
      .some(
        ({ kind, data }) =>
          kind === "task.publish-result" &&
          (data as { step?: string }).step === "update-pr",
      ),
  );
  assert.ok(
    !f.events().some(({ kind }) => kind === "task.pr-content-observed"),
  );
});

test("publisher treats an immediate update mismatch as a write failure", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.git.screen = async () => `${subject}\n\nRevised rendering`;
  const update = f.provider.updatePullRequest!;
  f.provider.updatePullRequest = async (...args) => {
    await update(...args);
    f.editPr(f.title(), "Unconfirmed body");
  };
  await publisher.tick();
  assert.equal(f.mutations.at(-1), "update-pr");
  assert.equal(f.stage().stage, "human-review");
  assert.ok(
    !f
      .events()
      .some(
        ({ kind, data }) =>
          kind === "task.publish-result" &&
          (data as { step?: string }).step === "update-pr",
      ),
  );
  assert.ok(
    !f.events().some(({ kind }) => kind === "task.pr-content-observed"),
  );
});

test("a legacy PR edit hold becomes eligible for automatic reassessment", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  f.editPr(f.title(), "The edit is still on GitHub.");
  const queued = f.stage();
  f.store.transitionV2Task(f.taskId, queued.revision, {
    stage: "merge-queue",
    holdReason: "pr-content-changed",
    reason: "pr-content-changed",
  });
  await publisher.tick();
  await publisher.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "ai-review",
    holdReason: null,
  });
  assert.deepEqual(f.mergeCalls, []);
});

test("publisher updates a host-side rendering change while the old host text is still on GitHub", async () => {
  using f = fixture();
  f.ready();
  recordReviewPass(f, contentDigest([subject, ""]));
  const publisher = f.publisher();
  await publisher.tick();
  f.git.screen = async () => `${subject}\n\nNew host rendering`;
  await publisher.tick();
  assert.equal(f.stage().stage, "human-review");
  assert.equal(f.stage().holdReason, null);
  assert.match(f.body(), /New host rendering/);
  assert.equal(f.mutations.at(-1), "update-pr");
  assert.ok(
    !f.events().some(({ kind }) => kind === "task.pr-content-observed"),
  );
});

for (const stage of ["human-review", "merge-queue"] as const) {
  test(`publisher holds ${stage} without storing an edited PR body containing a credential`, async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher();
    await publisher.tick();
    if (stage === "merge-queue") f.action("approve", undefined, "squash");
    const token = ["gh", "p_", "abcdefghij".repeat(4)].join("\uFE0F");
    f.editPr(f.title(), token);
    const mutations = [...f.mutations];
    await publisher.tick();
    assert.equal(f.stage().stage, stage);
    assert.equal(f.stage().holdReason, "publish-screen-blocked");
    assert.deepEqual(f.mutations, mutations);
    assert.ok(
      !f.events().some(({ kind }) => kind === "task.pr-content-observed"),
    );
    assert.ok(!JSON.stringify(f.events()).includes(token));
    await publisher.tick();
    assert.deepEqual(f.mutations, mutations);
  });
}

test("publisher re-screens a previously reviewed edit before pinning it", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  const title = f.title();
  const body = ["gh", "p_", "abcdefghij".repeat(4)].join("\uFE0F");
  f.editPr(title, body);
  const { number, head, contentDigest: observedDigest } = f.pr()!;
  f.store.workflowWrite((_db, audit) => {
    audit.append("task.pr-content-observed", "task", f.taskId, {
      number,
      head,
      digest: observedDigest,
      title,
      body,
    });
  });
  recordReviewPass(f, contentDigest([subject, ""]), observedDigest);
  f.action("approve", undefined, "merge");
  await publisher.tick();
  assert.equal(f.stage().holdReason, "publish-screen-blocked");
  assert.deepEqual(f.mergeCalls, []);
  assert.equal(
    f.events().filter(({ kind }) => kind === "task.pr-content-observed").length,
    1,
  );
});

test("publisher pins the reviewed title and body when making a merge commit", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  const title = "docs: title edited on GitHub";
  const body = "Reviewed body.";
  f.editPr(title, body);
  await publisher.tick();
  assert.equal(f.stage().stage, "ai-review");
  recordReviewPass(
    f,
    contentDigest([subject, ""]),
    pullRequestContentDigest(title, body),
  );
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "human-review",
    reason: "review-pass",
  });
  await publisher.tick();
  f.action("approve", undefined, "merge");
  await publisher.tick();
  assert.deepEqual(f.mergeMessages, [
    {
      subject: `Merge pull request #${prIdentity.number} from example/ab/${f.store.getTask(f.taskId)!.ref.toLowerCase()}-${f.taskId.slice(0, 8)}`,
      body: `${title}\n\n${body}`,
    },
  ]);
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
    { matched: true, mergeMessagePinned: true, mergeSubjectPinned: true },
  );
});

test("a human approval over AI revise skips the description check", async () => {
  using f = fixture();
  f.ready();
  const root = join(
    f.root,
    "integrations",
    f.taskId,
    `v2-${f.stage().journalAttempt}`,
  );
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const journal = new IntegrationJournal(root, f.taskId);
  const prDescriptionDigest = contentDigest([subject, "Original description"]);
  await journal.append(0, {
    kind: "review.authorized",
    base: main,
    candidate,
    digest,
    prDescriptionDigest,
  });
  await journal.append(1, {
    kind: "review.submitted",
    run: randomUUID(),
    digest,
    review: "revise",
    prDescriptionDigest,
  });
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  await publisher.tick();
  assert.equal(f.stage().stage, "done");
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
    {
      matched: true,
      prDescriptionEvidence: "human-approved",
      mergeMessagePinned: true,
    },
  );
});

test("the PR description strips trailers with hidden default-ignorable characters", () => {
  const { description } = renderTaskPullRequest({
    taskRef: "T-1",
    taskTitle: "Update",
    taskDescription: "",
    acceptance: [],
    candidateCommit: candidate,
    checkDigest: null,
    check: { status: "passed", result: null },
    commitMessage: `${subject}\n\nKeep this.\n\u034FAgent-Bootstrap-Worker-Run: forged\nCo-\u115Fauthored-by: forged\n\u3164\u2800Signed-off-by: forged`,
  });
  assert.equal(description, "Keep this.");
});

test("the publisher includes the provisional Planner answer and its basis in the PR body", async () => {
  using f = fixture();
  const state = f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "implement",
    baseMainCommit: main,
    reason: "fixture",
  })!;
  f.store.workflowWrite((db, audit) => {
    saveExecutorQuestion(
      db,
      audit,
      state,
      {
        kind: "specification",
        text: "Which default should the guide document?",
        evidence: "The existing guide defines the order.",
        target: "docs/guide.md",
      },
      randomUUID(),
    );
    const pending = executorQuestion(db, state)!;
    assert.equal(pending.reason, null);
    const result = answerExecutorQuestion(
      db,
      audit,
      state,
      pending,
      "Use the existing default.",
      {
        writer: "planner",
        executionId: randomUUID(),
        grounding: { basis: "repo-doc", citations: ["docs/guide.md:4"] },
      },
    );
    assert.equal(result.ok, true);
  });
  f.ready();
  await f.publisher().tick();
  assert.ok(f.pr());
  assert.match(
    f.body(),
    /## Planner が答えた質問\n\n```text\n質問\nWhich default should the guide document\?\n\n回答（暫定）\nUse the existing default\.\n\n根拠（repo-doc）\ndocs\/guide\.md:4/,
  );
});

test("an unreviewed PR description returns to AI review with a fresh attempt", async () => {
  using f = fixture();
  f.ready();
  recordReviewPass(f, contentDigest([subject, "Original"]));
  const publisher = f.publisher();
  await publisher.tick();
  const attempt = f.stage().journalAttempt;
  f.action("approve", undefined, "squash");
  f.git.screen = async () => `${subject}\n\nNew description`;
  await publisher.tick();
  assert.deepEqual(f.mergeCalls, []);
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "ai-review",
    holdReason: null,
    journalAttempt: attempt + 1,
  });
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
    {
      reason: "pr-description-unreviewed",
      matched: false,
      expectedPrDescriptionDigest: contentDigest([subject, "New description"]),
      reviewedPrDescriptionDigest: contentDigest([subject, "Original"]),
    },
  );
});

test("human review approval ignores unreadable Check evidence from an earlier revision", async () => {
  using f = fixture();
  const held = f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "check",
    reason: "check-approval-required",
    holdReason: "check-approval-required",
    baseMainCommit: main,
    candidateCommit: candidate,
  })!;
  f.store.workflowWrite((db) =>
    saveV2CheckEvidence(db, f.taskId, held.revision, "approval", {
      inputPatch: 7,
      inputsChanged: false,
      definitionDiff: "unreadable",
    }),
  );
  f.ready();
  await f.publisher().tick();
  assert.equal(f.stage().stage, "human-review");
  assert.equal(f.action("approve")?.stage, "merge-queue");
});

test("merge precheck reads a pre-upgrade description digest from the review journal", async () => {
  using f = fixture();
  f.ready();
  const root = join(
    f.root,
    "integrations",
    f.taskId,
    `v2-${f.stage().journalAttempt}`,
  );
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const journal = new IntegrationJournal(root, f.taskId);
  await journal.append(0, {
    kind: "review.authorized",
    base: main,
    candidate,
    digest,
  });
  await journal.append(1, {
    kind: "review.submitted",
    run: randomUUID(),
    digest,
    review: "pass",
    prDescriptionDigest: contentDigest([subject, "Old description"]),
  });
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  await publisher.tick();
  assert.deepEqual(f.mergeCalls, []);
  assert.equal(f.stage().stage, "ai-review");
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
    {
      reason: "pr-description-unreviewed",
      matched: false,
      prDescriptionEvidence: "recorded",
    },
  );
});

for (const observedPass of [false, true])
  test(`a malformed saved AI review run cannot skip PR description review (observed pass: ${observedPass})`, () =>
    assertInvalidReviewRunRequiresReview(observedPass));

async function assertInvalidReviewRunRequiresReview(observedPass: boolean) {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  f.git.screen = async () => `${subject}\n\nCurrent description`;
  await publisher.tick();
  f.action("approve", undefined, "squash");
  const state = f.stage();
  const expected = contentDigest([subject, "Current description"]);
  recordReviewPass(f, contentDigest([subject, "Original"]));
  const versions = f.store.v2MergeVersions(state);
  const approval = f.store.workflowWrite((db, audit) => {
    const original = v2MergeApproval(db, state, versions);
    assert.ok(original);
    db.exec("DROP TRIGGER events_no_update");
    const pr = f.pr()!;
    assert.ok(pr.contentDigest);
    if (observedPass)
      audit.append("task.pr-content-observed", "task", f.taskId, {
        number: pr.number,
        head: pr.head,
        title: f.title(),
        body: f.body(),
        digest: pr.contentDigest,
      });
    audit.append("task.ai-review-passed", "task", f.taskId, {
      run: "unrelated-run",
      head: state.candidateCommit,
      base: state.baseMainCommit,
      journalAttempt: state.journalAttempt,
      prDescriptionDigest: expected,
      ...(observedPass && { prContentDigest: pr.contentDigest }),
    });
    return original;
  });
  assert.deepEqual(
    await reviewedPrDescription(f.store, f.root, state, approval),
    { digest: expected, reviewedObservedContent: observedPass },
  );
  for (const aiReviewRunId of [{ run: "review-run" }, null, 7]) {
    const invalidRun = f.store.workflowWrite((db) => {
      db.query(
        "UPDATE events SET data = json_set(data, '$.aiReviewRunId', json(?)) WHERE id = ?",
      ).run(JSON.stringify(aiReviewRunId), approval.id);
      return v2MergeApproval(db, state, versions);
    });
    assert.ok(invalidRun);
    assert.deepEqual(
      await reviewedPrDescription(f.store, f.root, state, invalidRun),
      { digest: null, invalidRunReference: true },
    );
  }
  await publisher.tick();
  assert.deepEqual(f.mergeCalls, []);
  assert.equal(f.stage().stage, "ai-review");
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
    {
      reason: "pr-description-unreviewed",
      matched: false,
      expectedPrDescriptionDigest: expected,
      prDescriptionEvidence: "unavailable",
    },
  );
}

test("a truthy malformed carry reference keeps AI review bound to the current tuple", async () => {
  using f = fixture();
  await prepareAiTier(f);
  goalSwitch(f, "squash");
  const publisher = f.publisher();
  await publisher.tick();
  await publisher.tick();
  const state = f.stage();
  const versions = f.store.v2MergeVersions(state);
  const current = contentDigest([subject, "Current tuple"]);
  const description = contentDigest([subject, "Older base"]);
  recordReviewPass(f, current);
  const approval = f.store.workflowWrite((db, audit) => {
    const original = v2MergeApproval(db, state, versions);
    assert.equal(original?.kind, "rule");
    assert.ok(original);
    for (const different of [
      { head: candidate },
      { base: main },
      { journalAttempt: state.journalAttempt + 1 },
    ])
      audit.append("task.ai-review-passed", "task", f.taskId, {
        run: original.data.aiReviewRunId,
        head: state.candidateCommit,
        base: state.baseMainCommit,
        journalAttempt: state.journalAttempt,
        prDescriptionDigest: description,
        ...different,
      });
    audit.append("task.rule-approval", "task", f.taskId, {
      ...original.data,
      carriedFrom: 7,
    });
    return v2MergeApproval(db, state, versions);
  });
  assert.ok(approval);
  assert.deepEqual(
    await reviewedPrDescription(f.store, f.root, state, approval),
    { digest: current, reviewedObservedContent: false },
  );
  for (const reference of ["missing-approval", approval.id]) {
    const carried = f.store.workflowWrite((db, audit) => {
      audit.append("task.rule-approval", "task", f.taskId, {
        ...approval.data,
        carriedFrom: reference,
      });
      return v2MergeApproval(db, state, versions);
    });
    assert.ok(carried);
    assert.deepEqual(
      await reviewedPrDescription(f.store, f.root, state, carried),
      { digest: current, reviewedObservedContent: false },
    );
  }

  for (const fields of [
    { aiReviewRunId: 7 },
    { answerer: { kind: "rule", rule: 7 } },
    { goalAutoMergeRevision: String(versions.goalAutoMerge.revision) },
  ]) {
    f.store.workflowWrite((db, audit) => {
      const data = { ...approval.data, ...fields };
      audit.append("task.rule-approval", "task", f.taskId, data);
      assert.deepEqual(v2LatestReviewDecision(db, f.taskId)?.data, data);
      assert.equal(v2MergeApproval(db, state, versions), null);
    });
  }
});

for (const rate of [0, 1, "0", -0.5, 1.5, NaN] as const) {
  const rateInvalid = typeof rate !== "number" || !(rate >= 0 && rate <= 1);
  const sampled = rateInvalid || rate === 1;
  test(`v2 ai-tier writes a rule approval and samples at saved rate ${JSON.stringify(rate)}`, async () => {
    using f = fixture();
    const { head } = await prepareAiTier(f, rateInvalid ? 0 : rate);
    goalSwitch(f, "squash");
    const publisher = f.publisher();
    await publisher.tick();
    assert.ok(
      !projectInbox({ store: f.store, target: "test" }).some(
        ({ kind }) => kind === "task-v2-review",
      ),
    );
    await publisher.tick();
    assert.equal(f.stage().stage, "merge-queue");
    const rule = f.events().find(({ kind }) => kind === "task.rule-approval");
    assert.partialDeepStrictEqual(rule?.data, {
      head,
      aiReviewRunId: "review-run",
      answerer: { kind: "rule", rule: "ai-tier" },
      goalAutoMergeRevision: f.store.goalAutoMerge(f.goalId).revision,
    });
    assert.ok(rule);
    if (rateInvalid) {
      f.store.workflowWrite((db, audit) =>
        audit.append("task.rule-approval", "task", f.taskId, {
          ...v2LatestReviewDecision(db, f.taskId)?.data,
          // JSON.stringify(NaN) は null を保存する。
          sampleRate: Number.isNaN(rate) ? null : rate,
        }),
      );
    }
    assert.ok((rule.data as { patchId?: string }).patchId);
    assert.partialDeepStrictEqual(
      f.events().find(({ kind }) => kind === "task.review-tier")?.data,
      {
        tier: "ai",
        reasons: [],
        outsidePredicted: 1,
        outsidePredictedPaths: ["guide"],
      },
    );
    await publisher.tick();
    assert.equal(f.stage().stage, "done");
    assert.partialDeepStrictEqual(
      f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
      { matched: true, prDescriptionEvidence: "legacy" },
    );
    const sampling = f
      .events()
      .find(({ kind }) => kind === "task.auto-merge-sampled")?.data;
    assert.partialDeepStrictEqual(sampling, {
      sampled,
      ...(rateInvalid ? { rateInvalid: true } : { rate }),
    });
    if (rateInvalid) assert.ok(!Object.hasOwn(sampling as object, "rate"));
    const sample = projectInbox({ store: f.store, target: "test" }).find(
      ({ kind }) => kind === "task-v2-auto-merge-sample",
    );
    if (sampled) {
      assert.ok(sample);
      assert.partialDeepStrictEqual(sample, {
        weight: "info",
        prUrl: prIdentity.url,
      });
      const params = { id: sample.id };
      for (let attempt = 0; attempt < 2; attempt++)
        assert.deepEqual(
          await dispatchPolicy(f.store, "inbox.returnSample", params),
          { result: {} },
        );
      const returned = f
        .events()
        .filter(({ kind }) => kind === "task.auto-merge-sample-returned");
      assert.equal(returned.length, 1);
      assert.deepEqual(returned[0]?.data, {
        sampleEventId: sample.id.slice("task-v2-auto-merge-sample:".length),
        origin: "operator-ui",
      });
      const source = { store: f.store, target: "test" };
      assert.ok(!projectInbox(source).some(({ id }) => id === sample.id));
      const archived = projectInbox(source, { includeResolved: true }).find(
        ({ id }) => id === sample.id,
      );
      assert.equal(archived?.state, "resolved");
      assert.match(archived!.title, /抜き取りを差し戻しました/);
    } else {
      assert.equal(sample, undefined);
      const event = f
        .events()
        .find(({ kind }) => kind === "task.auto-merge-sampled")!;
      assert.deepEqual(
        await dispatchPolicy(f.store, "inbox.returnSample", {
          id: `task-v2-auto-merge-sample:${event.id}`,
        }),
        { error: { code: "invalid-transition" } },
      );
    }
  });
}

for (const method of ["off", "merge", "squash"] as const) {
  test(`switching a rule-approved Goal to ${method} voids the approval and opens human review`, async () => {
    using f = fixture();
    const { repo, base, head, configuration } = await prepareAiTier(f);
    goalSwitch(f, "squash");
    const publisher = f.publisher();
    await publisher.tick();
    await publisher.tick();
    const version = f.store.v2ReviewRulesVersion(f.goalId);
    if (method === "squash") f.authorizeMerge("merge");
    goalSwitch(f, method);
    assert.equal(f.store.v2ReviewRulesVersion(f.goalId), version);
    await publisher.tick();
    await publisher.tick();
    assert.equal(f.stage().stage, "human-review");
    assert.deepEqual(f.mergeCalls, []);
    assert.partialDeepStrictEqual(
      f.events().find(({ kind }) => kind === "task.approval-invalidated")?.data,
      { changed: ["goalAutoMergeRevision"] },
    );
    assert.equal(
      f.events().filter(({ kind }) => kind === "task.rule-approval").length,
      1,
    );
    assert.equal(
      f.store.v2TaskOperatorView(f.taskId)?.reviewTier?.tier,
      "human",
    );
    if (method !== "off") return;

    const source = { store: f.store, target: f.root };
    const hour = 3_600_000;
    const waiting = f.stage();
    assert.equal(waiting.baseMainCommit, base);
    assert.equal(waiting.candidateCommit, head);
    assert.equal(
      f.events().filter(({ kind }) => kind === "task.publish-ready").length,
      1,
    );
    const start = Date.parse(waiting.updatedAt);
    const remind = (elapsed: number) =>
      remindHumanWaits(source, undefined, () => start + elapsed);
    assert.equal(remind(hour - 1).size, 0);
    const issued = remind(hour);
    assert.equal(issued.size, 1);

    repo.git("switch", "--quiet", "-c", "unrelated-main", base);
    repo.write("unrelated", "upstream\n");
    const onto = repo.commit("docs: advance main");
    await importGoalBase(repo.checkout, configuration.gitDir, onto);
    const local = localGit(f.root, taskBranch(f.taskId));
    await local.initializePrivateBranch(base, f.taskId);
    await local.pinTaskCandidate(f.taskId, base, head);
    f.git.rebase = taskPublishGit(f.root, repo.checkout).rebase;
    const conductor = reviewConductor(f, [], base, head, configuration.gitDir);
    f.main(onto);
    await publisher.tick();
    assert.equal(f.stage().stage, "check");
    await conductor.tick();
    await conductor.tick();
    await publisher.tick();

    assert.equal(f.stage().baseMainCommit, onto);
    assert.notEqual(f.stage().candidateCommit, head);
    const item = projectInbox(source).find(
      ({ kind }) => kind === "task-v2-review",
    );
    assert.ok(item?.reminder && issued.has(item.reminder.id));
    for (const threshold of [4 * hour, 12 * hour]) {
      assert.equal(remind(threshold - 1).size, 0);
      assert.equal(remind(threshold).size, 1);
      assert.equal(remind(threshold).size, 0);
    }
    const receipts = f
      .events()
      .filter(({ kind }) => kind === "inbox.human-wait-reminded");
    assert.equal(receipts.length, 3);
    for (const receipt of receipts)
      assert.partialDeepStrictEqual(receipt.data, { since: waiting.updatedAt });
  });
}

test("failure to audit a rule approval leaves the Task out of the merge queue", async () => {
  using f = fixture();
  const { configuration } = await prepareAiTier(f);
  goalSwitch(f, "squash");
  const publisher = f.publisher();
  await publisher.tick();
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TEMP TRIGGER fail_rule_approval BEFORE INSERT ON events
    WHEN NEW.kind = 'task.rule-approval'
    BEGIN SELECT RAISE(ABORT, 'approval audit interrupted'); END;
  `),
  );
  await assert.rejects(publisher.tick(), { code: "write-failed" });
  assert.equal(f.stage().stage, "human-review");
  assert.deepEqual(f.mergeCalls, []);
  assert.ok(!f.events().some(({ kind }) => kind === "task.rule-approval"));
  using reopened = openTestStore(f.filename);
  reopened.store.configureV2Checks(configuration);
  const restarted = f.publisher(reopened.store);
  await restarted.tick();
  await restarted.tick();
  assert.equal(reopened.store.v2Task(f.taskId)?.stage, "done");
});

test("changing an ai-tier limit invalidates a queued rule approval", async () => {
  using f = fixture();
  await prepareAiTier(f);
  goalSwitch(f, "squash");
  const publisher = f.publisher();
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().stage, "merge-queue");
  f.changeAutoMergeRule({ mode: "ai-tier", sampleRate: 0, maxChangedFiles: 1 });
  await publisher.tick();
  assert.equal(f.stage().stage, "check");
  assert.deepEqual(f.mergeCalls, []);
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.approval-invalidated")?.data,
    { changed: ["reviewRulesVersion"] },
  );
});

test("a custom path matcher without versioned patterns cannot grant a rule approval", async () => {
  using f = fixture();
  await prepareAiTier(f);
  goalSwitch(f, "squash");
  f.store.configureHumanReview(
    Object.assign(() => ["guide"], {
      matchPaths: (paths: readonly string[]) =>
        paths.filter((path) => path === "guide"),
    }),
  );
  const publisher = f.publisher();
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().stage, "human-review");
  assert.deepEqual(f.mergeCalls, []);
  assert.partialDeepStrictEqual(
    f.store.v2TaskOperatorView(f.taskId)?.reviewTier,
    { tier: "human", reasons: ["diff-unavailable"] },
  );
});

for (const channel of ["cli", "operator-ui"] as const) {
  for (const inFlight of [false, true]) {
    test(`rule-approved merge-queue revision via ${channel} ${inFlight ? "is refused while a merge intent is unresolved" : "returns to implementation"}`, async () => {
      using f = fixture();
      await prepareAiTier(f);
      goalSwitch(f, "squash");
      const publisher = f.publisher();
      await publisher.tick();
      await publisher.tick();
      assert.equal(f.stage().stage, "merge-queue");
      if (inFlight) {
        f.crashAfter("merge-before-effect");
        await assert.rejects(publisher.tick(), /simulated crash/);
      }
      assert.equal(
        f.store.v2TaskOperatorView(f.taskId)?.canRevise,
        inFlight ? undefined : true,
      );
      const note = "Use the revised guide format.";
      const revision = f.stage().revision;
      if (channel === "cli") {
        const noteFile = join(f.root, "revise.txt");
        writeFileSync(noteFile, note);
        let diagnostic = "";
        const exit = await runCli(
          [
            "--db",
            f.filename,
            "task-review",
            f.taskId,
            "revise",
            "--note-file",
            noteFile,
          ],
          {
            stdin: process.stdin,
            stdout: { write() {} },
            stderr: {
              write(line) {
                diagnostic += line;
              },
            },
            isTTY: true,
            prompt: () => `task-revise ${f.taskId} ${revision}`,
          },
          f.root,
        );
        if (inFlight) {
          assert.notEqual(exit, 0);
          assert.match(diagnostic, /invalid-transition/);
        } else assert.equal(exit, 0, diagnostic);
      } else {
        const reply = await taskReviewAction(
          f.store,
          { id: f.taskId, revision, action: "revise", note },
          channel,
        );
        if (inFlight)
          assert.deepEqual(reply, { error: { code: "invalid-transition" } });
        else assert.ok("result" in reply);
      }
      assert.equal(f.stage().stage, inFlight ? "merge-queue" : "implement");
      assert.equal(
        f.store.v2OperatorNote(f.taskId),
        inFlight ? undefined : note,
      );
      assert.equal(f.mergeCalls.length, Number(inFlight));
    });
  }
}

test("a bound GitHub merge is observed before a new Goal switch revision can void its rule approval", async () => {
  using f = fixture();
  const { base } = await prepareAiTier(f);
  goalSwitch(f, "squash");
  f.provider.baseEnforcement = async () => "unknown";
  const publisher = f.publisher();
  for (let i = 0; i < 3; i++) await publisher.tick();
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.mergeReady, true);
  f.merge({ mergeBase: base });
  goalSwitch(f, "off");
  await publisher.tick();
  assert.equal(f.stage().stage, "done");
  assert.deepEqual(f.mergeCalls, []);
  assert.ok(
    !f.events().some(({ kind }) => kind === "task.approval-invalidated"),
  );
});

for (const commitAppears of [false, true]) {
  test(
    commitAppears
      ? "a rule-approved merge binds when its merge commit appears on a later read"
      : "a rule-approved merge still missing its commit at the reconcile deadline holds and records sampled false once",
    async () => {
      using f = fixture();
      const { base } = await prepareAiTier(f, 1);
      goalSwitch(f, "squash");
      f.provider.baseEnforcement = async () => "unknown";
      const publisher = f.publisher();
      for (let i = 0; i < 3; i++) await publisher.tick();
      assert.equal(f.stage().stage, "merge-queue");
      f.merge({ mergeBase: base });
      const read = f.provider.readPullRequest;
      f.provider.readPullRequest = async (...args) => {
        const {
          mergeCommit: _sha,
          mergeBase: _base,
          mergeMethod: _method,
          ...pr
        } = await read(...args);
        return pr;
      };
      const samples = () =>
        f.events().filter(({ kind }) => kind === "task.auto-merge-sampled");
      const observations = () =>
        f
          .events()
          .filter(
            ({ kind, data }) =>
              kind === "task.publish-result" &&
              (data as { step: string }).step === "observe-merge",
          );
      await publisher.tick();
      const pending = f
        .events()
        .find(({ kind }) => kind === "task.merge-commit-pending");
      assert.ok(pending);
      const deadline = new Date(
        (pending.data as { deadline: number }).deadline,
      ).toISOString();
      const wait = () => operatorTask(f.store, f.taskId)?.workflow?.wait;
      assert.partialDeepStrictEqual(wait(), {
        waitingFor: "merge-commit-pending",
        reason: "merge-commit-pending",
        deadline,
        prUrl: prIdentity.url,
      });
      f.advanceClock(commitAppears ? 15_000 : 10 * 60_000 - 1);
      const restarted = f.publisher();
      await restarted.tick();
      assert.equal(f.stage().stage, "merge-queue");
      assert.equal(f.stage().holdReason, null);
      assert.deepEqual(samples(), []);
      assert.deepEqual(observations(), []);
      assert.partialDeepStrictEqual(wait(), {
        waitingFor: "merge-commit-pending",
        deadline,
      });
      if (commitAppears) {
        f.provider.readPullRequest = read;
        f.advanceClock(15_000);
      } else f.advanceClock(1);
      await restarted.tick();
      await restarted.tick();
      assert.equal(f.stage().stage, commitAppears ? "done" : "merge-queue");
      assert.equal(
        f.stage().holdReason,
        commitAppears ? null : "merged-unbound",
      );
      assert.deepEqual(f.mergeCalls, []);
      assert.notEqual(wait()?.waitingFor, "merge-commit-pending");
      assert.equal(observations().length, 1);
      assert.partialDeepStrictEqual(observations()[0]?.data, {
        detail: commitAppears ? null : "merge-commit-unavailable",
        mergeCommit: commitAppears ? mergedHead : null,
      });
      assert.equal(samples().length, 1);
      assert.partialDeepStrictEqual(samples()[0]?.data, {
        sampled: commitAppears,
        rate: 1,
        mergeCommit: commitAppears ? mergedHead : null,
      });
    },
  );
}

test("a held Task still projects the pending merge commit and its deadline", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "merge-queue",
    reason: "fixture-held",
    holdReason: "merge-blocked",
  });
  f.merge();
  const read = f.provider.readPullRequest;
  f.provider.readPullRequest = async (...args) => {
    const { mergeCommit: _commit, ...pr } = await read(...args);
    return pr;
  };
  await publisher.tick();
  assert.equal(f.stage().holdReason, "merge-blocked");
  const wait = operatorTask(f.store, f.taskId)?.workflow?.wait;
  assert.equal(wait?.waitingFor, "merge-commit-pending");
  assert.ok(wait && "deadline" in wait && wait.deadline);
  f.advanceClock(10 * 60_000);
  await publisher.tick();
  assert.equal(f.stage().holdReason, "merged-unbound");
  assert.notEqual(
    operatorTask(f.store, f.taskId)?.workflow?.wait?.waitingFor,
    "merge-commit-pending",
  );
});

test("the orchestrator export distinguishes carried approvals from fresh human decisions", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.action("approve");
  const fresh = f.events().find(({ kind }) => kind === "task.operator-action")!;
  const carried = f.store.workflowWrite((_db, audit) =>
    audit.append("task.operator-action", "task", f.taskId, {
      action: "approve",
      answerer: { ...human, carried: true },
      carriedFrom: fresh.id,
    }),
  );
  const destination = join(f.root, "analysis");
  exportOrchestrator(f.filename, destination);
  const directory = join(destination, "orchestrator", "events");
  const approvals = readdirSync(directory)
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) =>
      readFileSync(join(directory, name), "utf8").trimEnd().split("\n"),
    )
    .map((line) => JSON.parse(line))
    .filter(({ operator_action }) => operator_action === "approve");
  assert.deepEqual(
    approvals
      .filter(({ approval_carried }) => approval_carried === false)
      .map(({ id }) => id),
    [fresh.id],
  );
  assert.partialDeepStrictEqual(
    approvals.find(({ id }) => id === carried),
    {
      approval_carried: true,
      approval_carried_from: fresh.id,
    },
  );
});

test("a temporary review diff failure is retried and can recover to the AI tier", async () => {
  using f = fixture();
  await prepareAiTier(f);
  goalSwitch(f, "squash");
  const repository = f.git.repository;
  f.git.repository = async () => f.root;
  const publisher = f.publisher();
  await publisher.tick();
  assert.partialDeepStrictEqual(
    f.store.v2TaskOperatorView(f.taskId)?.reviewTier,
    {
      tier: "human",
      reasons: ["diff-unavailable"],
    },
  );
  f.git.repository = repository;
  await publisher.tick();
  assert.equal(f.stage().stage, "merge-queue");
  assert.ok(f.events().some(({ kind }) => kind === "task.rule-approval"));
});

test("legacy verification keeps an otherwise eligible candidate in human review", async () => {
  using f = fixture();
  await prepareAiTier(f, 0, false);
  goalSwitch(f, "squash");
  const publisher = f.publisher();
  await publisher.tick();
  await publisher.tick();
  assert.partialDeepStrictEqual(
    f.store.v2TaskOperatorView(f.taskId)?.reviewTier,
    {
      tier: "human",
      reasons: ["diff-unavailable"],
    },
  );
  assert.ok(!f.events().some(({ kind }) => kind === "task.rule-approval"));
});

test("legacy verification loses its Check version when review rules change", () => {
  using f = fixture();
  f.ready();
  const state = f.stage();
  const versions = () => f.store.v2MergeVersions(state);
  const { reviewRulesVersion } = versions();
  const finished = f.events().find(({ kind }) => kind === "check.run-finished");
  assert.ok(finished);
  const { runId } = finished.data as { runId: string };
  f.store.workflowWrite((_db, audit) =>
    audit.append("check.vm-authorized", "task", f.taskId, {
      runId,
      legacyVerification: true,
      base: state.baseMainCommit,
      head: state.candidateCommit,
      checkDefinitionVersion: state.checkDigest,
      reviewRuleVersion: reviewRulesVersion,
    }),
  );
  assert.equal(versions().pinnedChecks, undefined);
  assert.equal(versions().checkVersion, checkVersion);
  f.changeAutoMergeRule({ mode: "ai-tier", sampleRate: 0 });
  assert.notEqual(versions().reviewRulesVersion, reviewRulesVersion);
  assert.equal(versions().checkVersion, null);
});

test("review-rule versions ignore sampling and human-only limits, and bind AI limits and mode", () => {
  using f = fixture();
  const version = () => f.store.v2ReviewRulesVersion(f.goalId);
  const humanVersion = version();
  f.changeAutoMergeRule({
    mode: "human-only",
    sampleRate: 1,
    maxChangedFiles: 1,
    maxChangedLines: 2,
  });
  assert.equal(version(), humanVersion);
  f.changeAutoMergeRule({ mode: "ai-tier", sampleRate: 0 });
  const aiVersion = version();
  assert.notEqual(aiVersion, humanVersion);
  f.changeAutoMergeRule({ mode: "ai-tier", sampleRate: 1 });
  assert.equal(version(), aiVersion);
  f.changeAutoMergeRule({ mode: "ai-tier", sampleRate: 1, maxChangedLines: 2 });
  assert.notEqual(version(), aiVersion);
});

test("changing only the sample rate leaves a queued rule approval valid", async () => {
  using f = fixture();
  await prepareAiTier(f);
  goalSwitch(f, "squash");
  const publisher = f.publisher();
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().stage, "merge-queue");
  f.changeAutoMergeRule({ mode: "ai-tier", sampleRate: 1 });
  await publisher.tick();
  assert.equal(f.stage().stage, "done");
  assert.ok(
    !f.events().some(({ kind }) => kind === "task.approval-invalidated"),
  );
});

test("a pre-7b human approval in merge-queue is invalidated exactly once and restarts at Check", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.action("approve");
  const approval = f
    .events()
    .find(({ kind }) => kind === "task.operator-action");
  assert.ok(approval);
  const oldVersion = contentDigest({
    humanReviewPaths: f.store.humanReviewPathRules(),
    autoMerge: "off",
    goalAutoMerge: "off",
  });
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.operator-action", "task", f.taskId, {
      ...(approval.data as object),
      reviewRulesVersion: oldVersion,
    }),
  );
  const attempt = f.stage().journalAttempt;
  using reopened = openTestStore(f.filename);
  const publisher = f.publisher(reopened.store);
  await publisher.tick();
  await publisher.tick();
  assert.partialDeepStrictEqual(reopened.store.knownV2Task(f.taskId), {
    stage: "check",
    journalAttempt: attempt + 1,
    checkDigest: null,
  });
  const invalidations = f
    .events(reopened.store)
    .filter(({ kind }) => kind === "task.approval-invalidated");
  assert.equal(invalidations.length, 1);
  assert.partialDeepStrictEqual(invalidations[0]?.data, {
    changed: ["reviewRulesVersion"],
  });
});

test("queued rule approvals from before the expanded control paths restart at Check", async () => {
  using f = fixture();
  await prepareAiTier(f);
  goalSwitch(f, "squash");
  const publisher = f.publisher();
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().stage, "merge-queue");
  const approval = f.events().find(({ kind }) => kind === "task.rule-approval");
  assert.ok(approval);
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.rule-approval", "task", f.taskId, {
      ...(approval.data as object),
      reviewRulesVersion: contentDigest({
        humanReviewPaths: f.store.humanReviewPathRules(),
        tier: { mode: "ai-tier" },
        repositoryControlPathsVersion: 2,
      }),
    }),
  );
  await publisher.tick();
  assert.equal(f.stage().stage, "check");
  assert.deepEqual(f.mergeCalls, []);
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.approval-invalidated")?.data,
    { changed: ["reviewRulesVersion"] },
  );
});

test("a v2 Goal switch uses the operator's revision-bound confirmation and ignores legacy settings", async () => {
  using f = fixture();
  f.store.workflowWrite((_db, audit) => {
    // Pre-tier v2 clients could write this setting, but it did not authorize a merge.
    audit.append("goal.auto-merge-set", "goal", f.goalId, {
      autoMerge: "merge",
      origin: "cli",
    });
  });
  assert.deepEqual(f.store.goalAutoMerge(f.goalId), {
    method: "off",
    revision: 0,
    source: "project",
  });
  const { squash, rebase } = f.store.goalAutoMergeConfirmations(f.goalId);
  assert.equal(
    squash,
    createHash("sha256")
      .update(JSON.stringify([f.goalId, 0, "squash"]))
      .digest("hex"),
  );
  assert.throws(
    () =>
      f.store.setV2GoalAutoMerge(
        f.goalId,
        "squash",
        squash,
        "Concierge" as never,
      ),
    { code: "approval-forbidden" },
  );
  const request = (method: string, confirm: string) =>
    goalAutoMergeAction(f.store, {
      id: f.goalId,
      method,
      confirm,
    });
  assert.deepEqual(await request("rebase", rebase), {
    error: { code: "merge-method-unsupported" },
  });
  assert.deepEqual(await request("squash", squash), {
    result: { autoMerge: "squash", autoMergeSource: "goal" },
  });
  assert.deepEqual(await request("squash", squash), {
    error: { code: "stale-confirmation" },
  });
  assert.equal(operatorGoal(f.store, f.goalId)?.publish.autoMerge, "squash");
});

test("a resumed review wait keeps its deadline across a clean rebase", async () => {
  using f = fixture();
  const source = { store: f.store, target: f.root };
  const hour = 3_600_000;
  const conductor = reviewConductor(f, []);
  for (let i = 0; i < 4; i++) await conductor.tick();
  const publisher = f.publisher();
  await publisher.tick();
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "human-review",
    reason: "foreign-head",
    holdReason: "foreign-head",
  });
  assert.equal(f.stage().holdReason, "foreign-head");
  f.action("resume");
  const resumedAt = f.stage().updatedAt;
  const start = Date.parse(resumedAt);
  assert.ok(projectInbox(source).some(({ kind }) => kind === "task-v2-review"));
  const remind = (elapsed: number) =>
    remindHumanWaits(source, undefined, () => start + elapsed);
  assert.equal(remind(hour - 1).size, 0);
  const first = remind(hour);
  assert.equal(first.size, 1);

  f.main(newMain);
  await publisher.tick();
  assert.equal(f.stage().stage, "check");
  await conductor.tick();
  await conductor.tick();
  await publisher.tick();
  assert.equal(f.stage().baseMainCommit, newMain);
  const review = projectInbox(source).find(
    ({ kind }) => kind === "task-v2-review",
  );
  assert.ok(review?.reminder && first.has(review.reminder.id));
  assert.equal(remind(4 * hour - 1).size, 0);
  assert.equal(remind(4 * hour).size, 1);
  assert.equal(remind(12 * hour).size, 1);
  assert.partialDeepStrictEqual(f.events()[0]?.data, {
    since: resumedAt,
    thresholdMs: 12 * hour,
  });
});

test("an already published review can become human after resuming a hold", async () => {
  using f = fixture();
  await prepareAiTier(f);
  goalSwitch(f, "squash");
  const publisher = f.publisher();
  await publisher.tick();
  const ready = f.events().find(({ kind }) => kind === "task.publish-ready")!;
  assert.partialDeepStrictEqual(ready.data, { awaitingHuman: false });
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "human-review",
    reason: "foreign-head",
    holdReason: "foreign-head",
  });
  f.action("resume");
  goalSwitch(f, "off");
  await publisher.tick();

  const source = { store: f.store, target: f.root };
  assert.ok(projectInbox(source).some(({ kind }) => kind === "task-v2-review"));
  assert.equal(
    f.events().find(({ kind }) => kind === "task.publish-ready")?.id,
    ready.id,
  );
  const tier = f.events().find(({ kind }) => kind === "task.review-tier")!;
  assert.partialDeepStrictEqual(tier.data, { tier: "human" });
  const hour = 3_600_000;
  const start = Date.parse(tier.at);
  assert.equal(
    remindHumanWaits(source, undefined, () => start + hour - 1).size,
    0,
  );
  assert.equal(remindHumanWaits(source, undefined, () => start + hour).size, 1);
  const receipt = f
    .events()
    .find(({ kind }) => kind === "inbox.human-wait-reminded");
  assert.partialDeepStrictEqual(receipt?.data, {
    waitId: `task-human-wait:${tier.id}`,
    since: tier.at,
    thresholdMs: hour,
  });
});

test("a review wait excludes the Investigator's Workplace restart repair", async () => {
  using f = fixture();
  const source = { store: f.store, target: f.root };
  const hour = 3_600_000;
  const repairingAt = new Date(Date.now() - 5 * hour).toISOString();
  f.store.workflowWrite((db) => {
    const revision = f.stage().revision;
    for (const [index, reason] of [
      "host-error",
      "investigator-workplace-restart",
      "repair-action-fixed",
    ].entries()) {
      appendLegacyFixtureEvent(
        db,
        repairingAt,
        "task.stage-changed",
        "task",
        f.taskId,
        {
          to: "implement",
          hold: "host-error",
          revision: revision + index,
          reason,
        },
      );
    }
  });
  f.ready();
  await f.publisher().tick();
  const ready = f.events().find(({ kind }) => kind === "task.publish-ready")!;
  const start = Date.parse(ready.at);
  assert.equal(
    remindHumanWaits(source, undefined, () => start + hour - 1).size,
    0,
  );
  assert.equal(remindHumanWaits(source, undefined, () => start + hour).size, 1);
  assert.partialDeepStrictEqual(f.events()[0]?.data, {
    since: ready.at,
    thresholdMs: hour,
  });
});

test("a review wait starts after the Investigator solves an earlier hold", async () => {
  using f = fixture();
  const source = { store: f.store, target: f.root };
  const hour = 3_600_000;
  const old = new Date(Date.now() - 5 * hour).toISOString();
  f.store.workflowWrite((db) => {
    // Older histories can record the Investigator's transition without a start.
    appendLegacyFixtureEvent(db, old, "task.stage-changed", "task", f.taskId, {
      to: "implement",
      hold: "actor-failed",
      revision: f.stage().revision,
      stop: { kind: "human-only", diagnosable: true },
    });
    appendLegacyFixtureEvent(db, old, "task.stage-changed", "task", f.taskId, {
      to: "implement",
      reason: "investigator-stage-retry",
      revision: f.stage().revision + 1,
    });
  });
  f.ready();
  await f.publisher().tick();
  assert.ok(projectInbox(source).some(({ kind }) => kind === "task-v2-review"));
  const ready = f.events().find(({ kind }) => kind === "task.publish-ready")!;
  const start = Date.parse(ready.at);
  assert.equal(
    remindHumanWaits(source, undefined, () => start + hour - 1).size,
    0,
  );
  assert.equal(remindHumanWaits(source, undefined, () => start + hour).size, 1);
  assert.partialDeepStrictEqual(f.events()[0]?.data, {
    since: ready.at,
    thresholdMs: hour,
  });
});

for (const reason of [
  "remote-checks-failed",
  "remote-enforcement-unverified",
] as const) {
  test(`a Goal auto-merge starts a human wait at ${reason}`, async () => {
    using f = fixture();
    const source = { store: f.store, target: f.root };
    const hour = 3_600_000;
    const publisher = f.publisher(undefined, undefined, true, 6 * hour);
    f.provider.baseEnforcement = async () => "unknown";
    goalSwitch(f, "squash");
    f.ready();
    await publisher.tick();
    f.action("approve");
    if (reason === "remote-checks-failed") {
      const approval = f
        .events()
        .find(({ kind }) => kind === "task.operator-action")!;
      // Before awaitingHuman was recorded, the Goal setting identified automatic merges.
      f.store.workflowWrite((db) =>
        appendLegacyFixtureEvent(
          db,
          new Date(Date.now() - 5 * hour).toISOString(),
          "task.merge-ready",
          "task",
          f.taskId,
          {
            approvalId: approval.id,
            number: f.pr()!.number,
            head: f.pr()!.head,
            base: f.pr()!.baseHead,
          },
        ),
      );
    }
    f.prState({ mergeable: "blocked", checks: "pending" });
    await publisher.tick();
    const ready = f.events().find(({ kind }) => kind === "task.merge-ready")!;
    if (reason === "remote-enforcement-unverified")
      assert.partialDeepStrictEqual(ready.data, { awaitingHuman: false });
    assert.ok(
      !projectInbox(source).some(
        ({ kind }) => kind === "task-v2-merge" || kind === "task-v2-held",
      ),
    );
    f.advanceClock(4 * hour);
    f.prState(
      reason === "remote-checks-failed"
        ? { mergeable: "blocked", checks: "failed" }
        : { mergeable: "clean", checks: "passed" },
    );
    await publisher.tick();
    const wait = f
      .events()
      .find(
        ({ kind, data }) =>
          kind ===
            (reason === "remote-checks-failed"
              ? "task.stage-changed"
              : "task.merge-precheck") &&
          (data as { reason?: string }).reason === reason,
      )!;
    assert.ok(
      projectInbox(source).some(
        ({ kind }) =>
          kind ===
          (reason === "remote-checks-failed"
            ? "task-v2-held"
            : "task-v2-merge"),
      ),
    );
    const start = Date.parse(wait.at);
    assert.ok(start > Date.parse(ready.at));
    assert.equal(
      remindHumanWaits(source, undefined, () => start + hour - 1).size,
      0,
    );
    assert.equal(
      remindHumanWaits(source, undefined, () => start + hour).size,
      1,
    );
    assert.partialDeepStrictEqual(f.events()[0]?.data, {
      since: wait.at,
      thresholdMs: hour,
    });
  });
}

function recordUnverifiedCarry(f: ReturnType<typeof fixture>) {
  const state = f.stage();
  return f.store.workflowWrite((_db, audit) =>
    audit.append("task.operator-action", "task", f.taskId, {
      ...v2MergeTuple(state, f.store.v2MergeVersions(state).reviewRulesVersion),
      action: "approve",
      origin: "operator-ui",
      answerer: { ...human, carried: true },
      carriedFrom: "missing-approval",
    }),
  );
}

for (const defect of [
  "carriedFrom only",
  "different origin",
  "non-human answerer",
  "unpaired stage change",
] as const) {
  test(`unverified carry keeps human review after malformed reapproval: ${defect}`, async () => {
    using f = fixture();
    f.ready();
    goalSwitch(f, "squash");
    f.provider.baseEnforcement = async () => "strict";
    const publisher = f.publisher();
    await publisher.tick();
    f.action("approve");
    const state = f.stage();
    const tuple = v2MergeTuple(
      state,
      f.store.v2MergeVersions(state).reviewRulesVersion,
    );
    f.store.workflowWrite((db) => {
      const at = new Date().toISOString();
      appendLegacyFixtureEvent(
        db,
        at,
        "task.approval-invalidated",
        "task",
        f.taskId,
        {
          approvalId: "old-approval",
          reason: "carry-source-unverified",
          tuple,
        },
      );
      appendLegacyFixtureEvent(
        db,
        at,
        "task.operator-action",
        "task",
        f.taskId,
        {
          ...tuple,
          action: "approve",
          revision: state.revision,
          origin: defect === "different origin" ? "other" : "operator-ui",
          answerer: {
            kind: defect === "non-human answerer" ? "rule" : "human",
          },
          ...(defect === "carriedFrom only" && { carriedFrom: "old-approval" }),
        },
      );
      appendLegacyFixtureEvent(db, at, "task.stage-changed", "task", f.taskId, {
        reason:
          defect === "unpaired stage change"
            ? "other-action"
            : "operator-approve",
        to: "merge-queue",
        revision: state.revision + 1,
        base: tuple.base,
        candidate: tuple.head,
        prNumber: tuple.prNumber,
        attempt: tuple.journalAttempt,
      });
    });
    assert.equal(
      f.store.workflowRead((db) => v2CarrySourceRequiresHumanReview(db, state)),
      true,
    );
    await publisher.tick();
    await publisher.tick();
    assert.equal(f.stage().stage, "human-review");
    assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId)?.wait, {
      reason: "carry-source-unverified",
    });
    assert.deepEqual(f.mergeCalls, []);
  });
}

test("a matching human reapproval and stage change clears the carry review wait", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  const state = f.stage();
  const sourceApproval = f
    .events()
    .find(({ kind }) => kind === "task.operator-action");
  const sourceStage = f
    .events()
    .find(
      ({ kind, data }) =>
        kind === "task.stage-changed" &&
        (data as { reason?: string }).reason === "operator-approve",
    );
  assert.ok(sourceApproval);
  assert.ok(sourceStage);
  const tuple = v2MergeTuple(
    state,
    f.store.v2MergeVersions(state).reviewRulesVersion,
  );
  f.store.workflowWrite((db) => {
    const at = new Date().toISOString();
    appendLegacyFixtureEvent(
      db,
      at,
      "task.approval-invalidated",
      "task",
      f.taskId,
      {
        approvalId: "old-approval",
        reason: "carry-source-unverified",
        tuple,
      },
    );
    appendLegacyFixtureEvent(
      db,
      at,
      "task.operator-action",
      "task",
      f.taskId,
      sourceApproval.data as Record<string, unknown>,
    );
    appendLegacyFixtureEvent(
      db,
      at,
      "task.stage-changed",
      "task",
      f.taskId,
      sourceStage.data as Record<string, unknown>,
    );
  });
  const approvedState = f.stage();
  assert.equal(
    f.store.workflowRead((db) =>
      v2CarrySourceRequiresHumanReview(db, approvedState),
    ),
    false,
  );
});

test("Publisher replaces malformed saved review reasons with an array", async () => {
  using f = fixture();
  f.ready();
  goalSwitch(f, "squash");
  const publisher = f.publisher();
  await publisher.tick();
  recordUnverifiedCarry(f);
  await publisher.tick();
  const previous = f
    .events()
    .filter(({ kind }) => kind === "task.review-tier")
    .at(-1);
  assert.ok(previous);
  f.store.workflowWrite((db) =>
    appendLegacyFixtureEvent(
      db,
      new Date().toISOString(),
      "task.review-tier",
      "task",
      f.taskId,
      {
        ...(previous.data as Record<string, unknown>),
        tier: "human",
        reasons: "xy",
      },
    ),
  );
  await publisher.tick();
  const reasons = f.store.v2TaskOperatorView(f.taskId)?.reviewTier?.reasons;
  assert.ok(Array.isArray(reasons));
  assert.ok(reasons.includes("carry-source-unverified"));
  assert.ok(reasons.includes("review-tier-reasons-invalid"));
  assert.deepEqual(f.mergeCalls, []);
});

for (const [stage, action] of [
  ["merge-queue", "approve"],
  ["human-review", "approve"],
  ["human-review", "revise"],
] as const) {
  test(`Publisher waits for renewed human review after an unverified carry in ${stage} until ${action}`, async () => {
    using f = fixture();
    const aiTier = stage === "human-review" ? await prepareAiTier(f) : null;
    if (!aiTier) f.ready();
    goalSwitch(f, "squash");
    f.provider.baseEnforcement = async () => "strict";
    const publisher = f.publisher();
    await publisher.tick();
    if (stage === "merge-queue") f.action("approve");
    else
      assert.equal(
        f.store.v2TaskOperatorView(f.taskId)?.reviewTier?.tier,
        "ai",
      );
    const approvalId = recordUnverifiedCarry(f);
    await publisher.tick();
    await publisher.tick();
    assert.deepEqual(f.mergeCalls, []);
    assert.ok(!f.events().some(({ kind }) => kind === "task.rule-approval"));
    assert.equal(f.stage().stage, "human-review");
    assert.equal(f.pr()?.state, "open");
    const invalidations = f
      .events()
      .filter(({ kind }) => kind === "task.approval-invalidated");
    assert.equal(invalidations.length, 1);
    assert.partialDeepStrictEqual(invalidations[0]?.data, {
      approvalId,
      reason: "carry-source-unverified",
    });
    assert.match(
      projectInbox({ store: f.store, target: "test" }).find(
        ({ kind }) => kind === "task-v2-review",
      )?.title ?? "",
      /再承認待ち/,
    );
    if (action === "revise") {
      assert.ok(aiTier);
      const attempt = f.stage().journalAttempt;
      f.action("revise", "Add an example.");
      assert.equal(f.stage().journalAttempt, attempt + 1);
      aiTier.repo.write("guide", "new with an example\n");
      const head = aiTier.repo.commit(subject);
      await importGoalBase(
        aiTier.repo.checkout,
        aiTier.configuration.gitDir,
        head,
      );
      f.ready(aiTier.base, head);
      recordConfiguredCheck(f);
      recordReviewPass(f);
      await publisher.tick();
      // Check the tier recorded by PR publication before the next tier evaluation.
      assert.equal(f.pr()?.head, head);
      assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
        reviewTier: { tier: "human", reasons: ["carry-source-unverified"] },
        wait: { waitingFor: "human-review", reason: "carry-source-unverified" },
      });
      assert.partialDeepStrictEqual(
        f.events().find(({ kind }) => kind === "task.publish-ready")?.data,
        { awaitingHuman: true },
      );
      await publisher.tick();
      assert.ok(!f.events().some(({ kind }) => kind === "task.rule-approval"));
      assert.deepEqual(f.mergeCalls, []);
    }
    f.action("approve");
    f.authorizeMerge();
    await publisher.tick();
    assert.equal(f.mergeCalls.length, 1);
  });
}

for (const rebases of [1, 2]) {
  test(
    `clean rebase preserves renewed human review after an unverified carry (${rebases} rebases)`,
    { timeout: 30_000 },
    async () => {
      using f = fixture();
      const { repo, base, head, configuration } = await prepareAiTier(f);
      const local = localGit(f.root, taskBranch(f.taskId));
      await local.initializePrivateBranch(base, f.taskId);
      await local.pinTaskCandidate(f.taskId, base, head);
      f.git.rebase = taskPublishGit(f.root, repo.checkout).rebase;
      goalSwitch(f, "squash");
      const publisher = f.publisher();
      await publisher.tick();
      recordUnverifiedCarry(f);
      await publisher.tick();
      assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
        wait: { waitingFor: "human-review", reason: "carry-source-unverified" },
      });

      const conductor = reviewConductor(
        f,
        [],
        base,
        head,
        configuration.gitDir,
      );
      repo.git("switch", "--quiet", "-c", "advanced", base);
      for (let index = 0; index < rebases; index++) {
        repo.write("unrelated", `main update ${index}\n`);
        const onto = repo.commit("docs: update main");
        await importGoalBase(repo.checkout, configuration.gitDir, onto);
        f.main(onto);
        await publisher.tick();
        const rebased = f.stage();
        assert.partialDeepStrictEqual(rebased, {
          stage: "check",
          baseMainCommit: onto,
        });
        assert.partialDeepStrictEqual(
          f.events().find(({ kind }) => kind === "task.base-updated")?.data,
          {
            base: onto,
            humanApproval: true,
            journalAttempt: rebased.journalAttempt,
          },
        );
        await conductor.tick();
        await conductor.tick();
        await publisher.tick();
        await publisher.tick();
        assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
          stage: "human-review",
          reviewTier: { tier: "human", reasons: ["carry-source-unverified"] },
          wait: {
            waitingFor: "human-review",
            reason: "carry-source-unverified",
          },
        });
        assert.equal(f.pr()?.head, rebased.candidateCommit);
        assert.deepEqual(f.mergeCalls, []);
        assert.ok(
          !f.events().some(({ kind }) => kind === "task.rule-approval"),
        );
      }
      f.action("approve");
      await publisher.tick();
      assert.equal(
        f.stage().stage,
        "done",
        JSON.stringify(f.store.v2TaskOperatorView(f.taskId)?.wait),
      );
      assert.equal(f.mergeCalls.length, 1);
      assert.ok(!f.events().some(({ kind }) => kind === "task.rule-approval"));
    },
  );
}

test("Publisher reopens human review for a legacy rule approval queued after an unverified carry", async () => {
  using f = fixture();
  await prepareAiTier(f);
  goalSwitch(f, "squash");
  const publisher = f.publisher();
  await publisher.tick();
  await publisher.tick();
  const queued = f.stage();
  assert.equal(queued.stage, "merge-queue");
  const rule = f.store.workflowRead((db) =>
    v2LatestReviewDecision(db, f.taskId),
  );
  assert.equal(rule?.kind, "rule");
  f.store.workflowWrite((_db, audit) => {
    const approvalId = audit.append("task.operator-action", "task", f.taskId, {
      ...rule.data,
      action: "approve",
      origin: "operator-ui",
      answerer: { ...human, carried: true },
    });
    audit.append("task.approval-invalidated", "task", f.taskId, {
      approvalId,
      reason: "carry-source-unverified",
      tuple: v2MergeTuple(
        queued,
        f.store.v2MergeVersions(queued).reviewRulesVersion,
      ),
    });
    audit.append("task.rule-approval", "task", f.taskId, rule.data);
  });
  await publisher.tick();
  await publisher.tick();
  assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
    stage: "human-review",
    reviewTier: { tier: "human", reasons: ["carry-source-unverified"] },
    wait: { waitingFor: "human-review", reason: "carry-source-unverified" },
  });
  assert.deepEqual(f.mergeCalls, []);
});

for (const trigger of ["rule", "goal-auto-merge"] as const) {
  test(`unverified base protection waits for explicit authorization of a ${trigger} merge`, async () => {
    using f = fixture();
    await prepareAiTier(f);
    if (trigger === "goal-auto-merge") {
      f.changeAutoMergeRule({ mode: "human-only", sampleRate: 0 });
      recordConfiguredCheck(f);
    }
    goalSwitch(f, "squash");
    f.provider.baseEnforcement = async () => "unknown";
    const publisher = f.publisher();
    await publisher.tick();
    await publisher.tick();
    if (trigger === "goal-auto-merge") f.action("approve");
    await publisher.tick();
    assert.deepEqual(f.mergeCalls, []);
    assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
      wait: {
        waitingFor: "merge-authorization",
        reason: "remote-enforcement-unverified",
        nextAutomatic: null,
      },
      merge: {
        authorized: false,
        trigger,
        remoteEnforcement: "unknown",
        actions: { squash: true },
      },
    });
    assert.partialDeepStrictEqual(
      projectInbox({ store: f.store, target: "test" }).find(
        ({ kind }) => kind === "task-v2-merge",
      ),
      { weight: "action", prUrl: prIdentity.url },
    );
    f.authorizeMerge();
    if (trigger === "rule") {
      const send = f.provider.mergePullRequest;
      f.provider.mergePullRequest = async (...args) => {
        await send(...args);
        goalSwitch(f, "off");
      };
    }
    await publisher.tick();
    assert.equal(f.stage().stage, "done");
    assert.partialDeepStrictEqual(
      f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
      { trigger: "human", remoteEnforcement: "unknown", matched: true },
    );
  });
}

test("skip-only prechecks preserve the remote-enforcement wait and dedupe", async () => {
  using f = fixture();
  await prepareAiTier(f);
  goalSwitch(f, "squash");
  f.provider.baseEnforcement = async () => "unknown";
  const publisher = f.publisher();
  await publisher.tick();
  await publisher.tick();
  await publisher.tick();
  const source = { store: f.store, target: "test" };
  const mergeInboxItem = () =>
    projectOperatorInbox(source).find(({ kind }) => kind === "task-v2-merge");
  const before = mergeInboxItem();
  assert.partialDeepStrictEqual(before, {
    weight: "action",
    taskMerge: { actions: { squash: true, merge: true } },
  });
  const prechecks = () =>
    f.events().filter(({ kind }) => kind === "task.merge-precheck");
  const unverified = prechecks()[0]!.data as {
    revision: number;
    authorizationId: string;
    reason: string;
  };
  assert.equal(unverified.reason, "remote-enforcement-unverified");
  f.store.workflowWrite((db, audit) =>
    recordV2FailedMergePrecheck(
      db,
      audit,
      f.stage(),
      "destination-sent-this-cycle",
    ),
  );
  assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
    wait: { waitingFor: "merge-authorization" },
    merge: { lastPrecheck: { reason: "destination-sent-this-cycle" } },
  });
  assert.deepEqual(mergeInboxItem(), before);
  const afterSkip = prechecks();
  await publisher.tick();
  assert.deepEqual(prechecks(), afterSkip);

  f.store.workflowWrite((_db, audit) =>
    audit.append("task.merge-precheck", "task", f.taskId, {
      revision: unverified.revision,
      authorizationId: unverified.authorizationId,
      matched: true,
      remoteEnforcement: "strict",
    }),
  );
  assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
    wait: { waitingFor: "merge-queue" },
    merge: { authorized: true, lastPrecheck: { matched: true } },
  });
  assert.equal(mergeInboxItem(), undefined);
});

test("an ai-tier Goal with the switch off waits for human review and a separate merge authorization", async () => {
  using f = fixture();
  await prepareAiTier(f);
  const publisher = f.publisher();
  await publisher.tick();
  await publisher.tick();
  assert.partialDeepStrictEqual(
    f.store.v2TaskOperatorView(f.taskId)?.reviewTier,
    { tier: "human", reasons: ["goal-auto-merge-off"] },
  );
  f.action("approve");
  goalSwitch(f, "squash");
  goalSwitch(f, "off");
  await publisher.tick();
  assert.deepEqual(f.mergeCalls, []);
  assert.equal(
    f.store.v2TaskOperatorView(f.taskId)?.wait?.waitingFor,
    "human-merge",
  );
  assert.ok(
    !f.events().some(({ kind }) => kind === "task.approval-invalidated"),
  );
});

for (const outcome of [
  "carry",
  "carried-source-missing",
  "restart-while-carry-pending",
  "retry-carry-write-race",
  "carried-description-changed",
  "carried-body-edited",
  "main-moves-while-carry-pending",
  "changed-patch",
  "human-tier",
  "switch-off",
  "switch-during-publish",
  "human-approve-and-merge",
  "human-approve-and-merge-old-digest",
  "human-approve-and-merge-not-strict",
  "human-approve-and-merge-unknown",
  "human-approve-only",
  "human-approve-only-strict",
  "human-approve-only-switch-off",
  "human-malformed-reasons",
  "human-changed-patch",
  "human-review-concern",
  "human-newer-revise",
  "human-new-tier-reason",
  "human-review-rules-changed",
  "human-main-moves-again",
] as const) {
  const humanApproval =
    outcome.startsWith("human-") && outcome !== "human-tier";
  const humanMerge = outcome.startsWith("human-approve-and-merge");
  const oldMergeDigest = outcome === "human-approve-and-merge-old-digest";
  const approveOnly = outcome.startsWith("human-approve-only");
  const switchOffAfterApproval =
    outcome === "human-approve-only-switch-off" ||
    outcome === "human-approve-and-merge-not-strict";
  const enforcement =
    !humanApproval ||
    outcome === "human-approve-only-strict" ||
    outcome === "human-malformed-reasons" ||
    outcome === "human-approve-and-merge" ||
    oldMergeDigest
      ? "strict"
      : outcome === "human-approve-and-merge-unknown"
        ? "unknown"
        : "not-strict";
  const name = `clean sibling rebase uses the correct review path for ${outcome}`;
  test(name, { timeout: 15_000 }, async () => {
    using db = orchestratorFixture("task-publish-carry-");
    using active = openTestStore(db.filename, undefined, {
      maxActiveTasksPerGoal: 2,
    });
    const f = fixture({ db: { ...db, store: active.store } });
    f.store.setProjectDefaults({ "task-registration": "human" }, operator);
    const proposal = f.store.proposeTask(
      {
        ...f.store.getTask(f.taskId)!.content,
        title: "Change a second guide",
      },
      { kind: "host" },
    );
    f.store.decide(proposal.id, {
      decision: "approve",
      answerer: human,
      digest: proposal.digest,
    });
    const other = f.store
      .listTasks(f.goalId)
      .find(({ id }) => id !== f.taskId)!;
    const sibling = fixture({ db: f, goalId: f.goalId, taskId: other.id });

    const checkout = gitCheckout(f.root);
    mkdirSync(join(checkout.checkout, "docs"));
    checkout.write("docs/guide.md", "old\n");
    checkout.write("test", "stable check input\n");
    const base = checkout.commit("docs: initialize");
    checkout.git("switch", "--quiet", "-c", "work");
    checkout.write("docs/guide.md", "new\n");
    if (humanMerge && enforcement !== "strict")
      checkout.write("docs/CODEOWNERS", "* @example/team\n");
    const head = checkout.commit(subject);
    checkout.git("switch", "--quiet", "main");
    checkout.write("docs/another.md", "sibling\n");
    const onto = checkout.commit("docs: advance main with sibling");
    checkout.write("docs/extra.md", "later\n");
    const later = checkout.commit("docs: advance main again");
    checkout.git("switch", "--quiet", "-c", "different", onto);
    checkout.write("docs/guide.md", "different\n");
    const different = checkout.commit("docs: different patch");
    const repository = await ensurePrivateRepository(f.root);
    for (const commit of [head, onto, later, different])
      await importGoalBase(checkout.checkout, repository, commit);
    const local = localGit(f.root, taskBranch(f.taskId));
    await local.initializePrivateBranch(base, f.taskId);
    await local.pinTaskCandidate(f.taskId, base, head);
    const adapter = taskPublishGit(f.root, checkout.checkout);
    const configuration = {
      gitDir: repository,
      readLocal: () => ({ checks: reviewChecks }),
    };
    f.store.configureV2Checks(configuration);
    f.git.repository = async () => repository;
    f.git.rebase = async (state, target, authorize) => {
      const result = await adapter.rebase(state, target, authorize);
      assert.equal(result.result, "clean");
      if (outcome !== "changed-patch" && outcome !== "human-changed-patch")
        return result;
      return {
        ...result,
        rebasedCommit: different,
        sameIdentity: false,
        patchIdAfter: await mergeQueuePatchId(repository, onto, different),
      };
    };
    if (
      !humanApproval ||
      outcome === "human-changed-patch" ||
      outcome === "human-main-moves-again"
    )
      f.changeAutoMergeRule({ mode: "ai-tier", sampleRate: 0 });
    f.main(base);
    sibling.main(base);
    sibling.ready(base, onto);
    if (
      !humanApproval ||
      outcome === "human-review-rules-changed" ||
      switchOffAfterApproval
    )
      goalSwitch(f, "squash");
    let remoteMain = base;
    const siblingBranch = `ab/${other.ref.toLowerCase()}-${sibling.taskId.slice(0, 8)}`;
    const owner = (dest: PublishDestination) =>
      dest.branch === siblingBranch ? sibling : f;
    const provider: PublishProvider = {
      ...f.provider,
      async remoteHead(dest) {
        return dest.branch === dest.base
          ? remoteMain
          : owner(dest).provider.remoteHead(dest);
      },
      async findPullRequest(dest, ...args) {
        return owner(dest).provider.findPullRequest(dest, ...args);
      },
      async findOpenBranchPullRequest(dest) {
        return owner(dest).provider.findOpenBranchPullRequest(dest);
      },
      async readPullRequest(dest, ...args) {
        return owner(dest).provider.readPullRequest(dest, ...args);
      },
      async openPullRequest(dest, ...args) {
        return owner(dest).provider.openPullRequest(dest, ...args);
      },
      async push(dest, ...args) {
        return owner(dest).provider.push(dest, ...args);
      },
      async baseEnforcement() {
        return enforcement;
      },
      async mergePullRequest(dest, ...args) {
        await owner(dest).provider.mergePullRequest(dest, ...args);
        if (owner(dest) === sibling) {
          sibling.merge({ mergeBase: base, mergeCommit: onto });
          remoteMain = onto;
          f.main(onto);
        } else remoteMain = mergedHead;
      },
    };
    const taskGit: TaskPublishGit = {
      ...f.git,
      async screen(state, ...args) {
        return (state.taskId === f.taskId ? f.git : sibling.git).screen(
          state,
          ...args,
        );
      },
      async export(state, ...args) {
        return (state.taskId === f.taskId ? f.git : sibling.git).export(
          state,
          ...args,
        );
      },
    };
    let publisher = f.publisher(f.store, taskGit, true, undefined, provider);
    recordConfiguredCheck(sibling);
    const runs: string[] = [];
    const conductor = reviewConductor(
      f,
      runs,
      base,
      head,
      repository,
      outcome === "human-review-concern" ? "concern" : "pass",
      undefined,
      outcome === "carried-description-changed"
        ? contentDigest([subject, "Old description"])
        : outcome === "carry" || outcome === "carried-body-edited"
          ? contentDigest([subject, ""])
          : undefined,
    );
    for (const stage of ["implement", "check", "ai-review", "human-review"]) {
      await conductor.tick();
      assert.equal(f.stage().stage, stage);
    }
    const reminderSource = { store: f.store, target: f.root };
    const hour = 3_600_000;
    const reminderThresholds = () =>
      f
        .events()
        .filter(({ kind }) => kind === "inbox.human-wait-reminded")
        .map(({ data }) => (data as { thresholdMs: number }).thresholdMs);
    await publisher.tick();
    if (outcome === "human-approve-only") {
      assert.ok(
        projectInbox(reminderSource).some(
          ({ kind, subject }) =>
            kind === "task-v2-review" && subject.taskId === f.taskId,
        ),
      );
      const reviewAt = Date.parse(
        f.events().find(({ kind }) => kind === "task.publish-ready")!.at,
      );
      assert.equal(
        remindHumanWaits(reminderSource, undefined, () => reviewAt + hour - 1)
          .size,
        0,
      );
      assert.equal(
        remindHumanWaits(reminderSource, undefined, () => reviewAt + hour).size,
        1,
      );
      assert.deepEqual(reminderThresholds(), [hour]);
    }
    sibling.action("approve", undefined, "squash");
    sibling.prState({ mergeable: "blocked" });
    if (humanApproval)
      f.action("approve", undefined, approveOnly ? undefined : "squash");
    const originalHuman = f
      .events()
      .find(({ kind }) => kind === "task.operator-action");
    if (outcome === "human-malformed-reasons") {
      assert.ok(originalHuman);
      f.store.workflowWrite((db) => {
        db.exec("DROP TRIGGER events_no_update");
        db.query(
          "UPDATE events SET data = json_set(data, '$.humanReasons', json_array('review-tier-reasons-invalid')) WHERE id = ?",
        ).run(originalHuman.id);
      });
    }
    const originalAuthorization = f
      .events()
      .find(({ kind }) => kind === "task.merge-authorized");
    if (oldMergeDigest) {
      assert.ok(originalAuthorization);
      f.store.workflowWrite((db) => {
        db.exec("DROP TRIGGER events_no_update");
        db.query(
          "UPDATE events SET data = json_set(data, '$.reviewDigest', 7) WHERE id = ?",
        ).run(originalAuthorization.id);
      });
    }
    if (humanApproval) f.prState({ mergeable: "blocked" });
    await publisher.tick();
    assert.equal(f.stage().stage, "merge-queue");
    let mergeWaitAt = 0;
    if (outcome === "human-approve-only") {
      const ready = f.events().find(({ kind }) => kind === "task.merge-ready")!;
      f.store.transitionV2Task(f.taskId, f.stage().revision, {
        stage: "merge-queue",
        reason: "foreign-head",
        holdReason: "foreign-head",
      });
      f.action("resume");
      const resumedAt = f.stage().updatedAt;
      mergeWaitAt = Date.parse(resumedAt);
      assert.equal(
        f.events().find(({ kind }) => kind === "task.merge-ready")?.id,
        ready.id,
      );
      assert.ok(
        projectInbox(reminderSource).some(
          ({ kind, subject }) =>
            kind === "task-v2-merge" && subject.taskId === f.taskId,
        ),
      );
      assert.equal(
        remindHumanWaits(reminderSource, undefined, () => mergeWaitAt + hour)
          .size,
        1,
      );
      assert.deepEqual(reminderThresholds(), [hour, hour]);
    }
    sibling.prState({ mergeable: "clean" });
    f.advanceClock(61_000);
    await publisher.tick();
    assert.deepEqual(sibling.mergeCalls, [
      { number: 8, method: "squash", head: onto },
    ]);
    if (humanApproval) f.prState({ mergeable: "clean" });
    if (outcome === "human-review-rules-changed")
      f.changeAutoMergeRule({ mode: "ai-tier", sampleRate: 0 });
    await publisher.tick();
    assert.equal(f.stage().stage, "check");
    const newHead = f.stage().candidateCommit;
    const originalRule = f
      .events()
      .find(({ kind }) => kind === "task.rule-approval");
    if (!humanApproval) assert.ok(originalRule);
    assert.deepEqual(f.mergeCalls, []);
    if (outcome === "switch-off" || switchOffAfterApproval)
      goalSwitch(f, "off");
    if (outcome === "human-changed-patch") goalSwitch(f, "squash");
    await conductor.tick();
    assert.equal(f.stage().stage, "ai-review");
    if (outcome === "human-tier" || outcome === "human-new-tier-reason")
      recordCheckApproval(f);
    if (outcome === "human-newer-revise") {
      // Exercise the decision-history guard independently of stage/revision guards.
      f.store.workflowWrite((_db, audit) =>
        audit.append("task.operator-action", "task", f.taskId, {
          action: "revise",
          answerer: human,
          origin: "operator-ui",
        }),
      );
    }
    if (outcome === "retry-carry-write-race") {
      const revision = f.stage().revision;
      const prepare = f.store.prepareV2CarriedReview.bind(f.store);
      const write = f.store.workflowWrite;
      f.store.prepareV2CarriedReview = async (state) => {
        f.store.workflowWrite = () => null as never;
        try {
          return await prepare(state);
        } finally {
          f.store.workflowWrite = write;
        }
      };
      await conductor.tick();
      f.store.prepareV2CarriedReview = prepare;
      assert.equal(f.stage().revision, revision);
      assert.deepEqual(runs, ["Executor", "check", "review", "check"]);
    }
    await conductor.tick();

    if (outcome === "human-main-moves-again") {
      assert.equal(f.stage().stage, "human-review");
      goalSwitch(f, "squash");
      remoteMain = later;
      f.main(later);
      await publisher.tick();
      assert.partialDeepStrictEqual(f.stage(), {
        stage: "check",
        baseMainCommit: later,
      });
      await conductor.tick();
      await conductor.tick();
      await publisher.tick();
      await publisher.tick();
      assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
        stage: "human-review",
        wait: { waitingFor: "human-review" },
        reviewTier: { tier: "human", reasons: ["human-approval-not-carried"] },
      });
      assert.deepEqual(runs, [
        "Executor",
        "check",
        "review",
        "check",
        "review",
        "check",
        "review",
      ]);
      assert.ok(
        !f.events().some(({ kind }) => kind === "task.approval-carried"),
      );
      assert.deepEqual(f.mergeCalls, []);
      return;
    }

    if (outcome === "human-malformed-reasons") {
      assert.equal(f.stage().stage, "human-review");
      const before = f.events().length;
      const state = f.stage();
      const versions = f.store.v2MergeVersions(state);
      f.store.workflowWrite((_db, audit) =>
        audit.append("task.review-tier", "task", f.taskId, {
          ...v2MergeTuple(state, versions.reviewRulesVersion),
          tier: "human",
          reasons: "broken carry reasons",
          goalAutoMergeRevision: versions.goalAutoMerge.revision,
          checksCurrent: true,
          checkConfigVersion: versions.pinnedChecks?.configVersion ?? null,
        }),
      );
      const revision = f.stage().revision;
      await publisher.tick();
      const newEvents = f.events().slice(0, f.events().length - before);
      assert.equal(f.stage().stage, "human-review");
      assert.equal(f.stage().revision, revision + 1);
      assert.equal(
        f.events().filter(({ kind }) => kind === "task.approval-carried")
          .length,
        0,
      );
      assert.partialDeepStrictEqual(
        f.events().find(({ kind }) => kind === "task.stage-changed")?.data,
        {
          reason: "review-tier-reasons-invalid",
          from: "human-review",
          to: "human-review",
        },
      );
      assert.equal(
        newEvents.filter(
          ({ kind, data }) =>
            kind === "task.publish-ready" &&
            (data as Record<string, unknown>).awaitingHuman === true,
        ).length,
        1,
      );
      const normalized = newEvents.filter(
        ({ kind, data }) =>
          kind === "task.review-tier" &&
          (data as Record<string, unknown>).malformedReasons === true,
      );
      assert.equal(normalized.length, 1);
      assert.ok(
        !JSON.stringify(normalized[0]?.data).includes("broken carry reasons"),
      );
      assert.equal(
        f
          .events()
          .filter(
            ({ kind, data }) =>
              kind === "task.stage-changed" &&
              (data as Record<string, unknown>).reason ===
                "review-tier-reasons-invalid",
          ).length,
        1,
      );
      return;
    }

    if (outcome === "main-moves-while-carry-pending") {
      assert.ok(
        f.store.workflowRead((connection) =>
          f.store.v2CarriedReviewPending(connection, f.stage()),
        ),
      );
      await publisher.tick();
      assert.equal(f.pr()?.head, newHead);
      const readRepository = taskGit.repository;
      taskGit.repository = async (state) => {
        taskGit.repository = readRepository;
        remoteMain = later;
        f.main(later);
        return readRepository(state);
      };
      await publisher.tick();
      assert.partialDeepStrictEqual(f.stage(), {
        stage: "check",
        baseMainCommit: later,
      });
      await conductor.tick();
      await conductor.tick();
      assert.equal(f.stage().stage, "human-review");
      assert.deepEqual(runs, [
        "Executor",
        "check",
        "review",
        "check",
        "check",
        "review",
      ]);
      assert.ok(
        !f.events().some(({ kind }) => kind === "task.approval-carried"),
      );
      assert.deepEqual(f.mergeCalls, []);
      return;
    }
    using reopened =
      outcome === "restart-while-carry-pending"
        ? openTestStore(f.filename, undefined, {
            maxActiveTasksPerGoal: 2,
          })
        : undefined;
    if (reopened) {
      reopened.store.configureV2Checks(configuration);
      assert.ok(
        reopened.store.workflowRead((connection) =>
          reopened.store.v2CarriedReviewPending(
            connection,
            reopened.store.knownV2Task(f.taskId)!,
          ),
        ),
      );
      publisher = f.publisher(
        reopened.store,
        taskGit,
        true,
        undefined,
        provider,
      );
    }
    if (outcome === "switch-during-publish") {
      assert.equal(f.stage().stage, "ai-review");
      const mutations = [...f.mutations];
      f.git.screen = async () => {
        goalSwitch(f, "off");
        return subject;
      };
      await publisher.tick();
      assert.deepEqual(f.mutations, mutations);
      assert.equal(f.pr()?.head, head);
      await publisher.tick();
      f.git.screen = async () => subject;
      await conductor.tick();
    }
    if (outcome === "human-review-concern") {
      assert.partialDeepStrictEqual(f.stage(), {
        stage: "ai-review",
        holdReason: "review-concern",
      });
      await publisher.tick();
      assert.deepEqual(runs, [
        "Executor",
        "check",
        "review",
        "check",
        "review",
      ]);
      assert.equal(
        f.events().filter(({ kind }) => kind === "task.ai-review-passed")
          .length,
        1,
      );
      assert.ok(
        !f.events().some(({ kind }) => kind === "task.approval-carried"),
      );
      assert.deepEqual(f.mergeCalls, []);
    } else if (humanMerge || approveOnly) {
      // AI review passes before the updated PR is ready for the new approval.
      assert.equal(f.stage().stage, "human-review");
      assert.notEqual(
        f.store.v2TaskOperatorView(f.taskId)?.wait?.waitingFor,
        "human-review",
      );
      await publisher.tick();
      assert.equal(f.stage().stage, "merge-queue");
      assert.deepEqual(runs, [
        "Executor",
        "check",
        "review",
        "check",
        "review",
      ]);
      assert.equal(
        f.events().filter(({ kind }) => kind === "task.ai-review-passed")
          .length,
        2,
      );
      const patchId = await mergeQueuePatchId(repository, base, head);
      assert.ok(originalHuman);
      assert.partialDeepStrictEqual(originalHuman.data, {
        patchId,
        answerer: human,
      });
      assert.partialDeepStrictEqual(
        f.events().find(({ kind }) => kind === "task.approval-carried")?.data,
        {
          kind: "human",
          fromApprovalId: originalHuman?.id,
          patchId,
          fromBase: base,
          toBase: onto,
          fromHead: head,
          toHead: newHead,
        },
      );
      const rebound = f
        .events()
        .find(({ kind }) => kind === "task.operator-action");
      assert.partialDeepStrictEqual(rebound?.data, {
        carriedFrom: originalHuman?.id,
        action: "approve",
        answerer: { ...human, carried: true },
        origin: "operator-ui",
        base: onto,
        head: newHead,
        patchId,
      });
      const carriedFrom = `carried from ${originalHuman.id}`;
      assert.equal(
        f.store.v2TaskOperatorView(f.taskId)?.merge?.approvalCarriedFrom,
        originalHuman.id,
      );
      const timeline = await readTaskTimeline(f.store, f.root, {
        id: f.taskId,
        status: "registered",
      });
      assert.ok(
        timeline.attempts
          .flatMap(({ events }) => events)
          .some(({ note }) => note === carriedFrom),
      );
      if (humanMerge) {
        assert.partialDeepStrictEqual(
          f.events().find(({ kind }) => kind === "task.merge-authorized")?.data,
          {
            carriedFrom: originalAuthorization?.id,
            approvalId: rebound?.id,
            ...(oldMergeDigest && { reviewDigest: 7 }),
            answerer: human,
            method: "squash",
            tuple: { base: onto, head: newHead },
          },
        );
        if (enforcement !== "strict") {
          await publisher.tick();
          assert.deepEqual(f.mergeCalls, []);
          assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
            stage: "merge-queue",
            merge: {
              authorized: false,
              trigger: "carried-human",
              humanReviewPaths: ["docs/CODEOWNERS"],
            },
            wait: {
              waitingFor: "merge-authorization",
              reason: "remote-enforcement-unverified",
            },
          });
          assert.partialDeepStrictEqual(
            f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
            {
              trigger: "carried-human",
              remoteEnforcement: enforcement,
              reason: "remote-enforcement-unverified",
              matched: false,
            },
          );
          const item = projectInbox({ store: f.store, target: "test" }).find(
            ({ kind }) => kind === "task-v2-merge",
          );
          assert.partialDeepStrictEqual(item, {
            weight: "action",
            prUrl: prIdentity.url,
          });
          assert.ok(item?.title.includes(carriedFrom));
          assert.ok(item?.title.includes("remote-enforcement-unverified"));
          if (enforcement === "unknown") return;
          // A fresh authorization of the same method must supersede the carry.
          f.authorizeMerge();
          assert.equal(
            f.store.v2TaskOperatorView(f.taskId)?.merge?.trigger,
            "human",
          );
        } else {
          assert.equal(
            f.store.v2TaskOperatorView(f.taskId)?.merge?.trigger,
            "carried-human",
          );
        }
      } else {
        assert.ok(
          !f.events().some(({ kind }) => kind === "task.merge-authorized"),
        );
        if (outcome === "human-approve-only") {
          await publisher.tick();
          assert.equal(
            f.store.v2TaskOperatorView(f.taskId)?.wait?.waitingFor,
            "human-merge",
          );
          assert.equal(
            remindHumanWaits(
              reminderSource,
              undefined,
              () => mergeWaitAt + 4 * hour - 1,
            ).size,
            0,
          );
          assert.equal(
            remindHumanWaits(
              reminderSource,
              undefined,
              () => mergeWaitAt + 4 * hour,
            ).size,
            1,
          );
          assert.equal(
            remindHumanWaits(
              reminderSource,
              undefined,
              () => mergeWaitAt + 12 * hour,
            ).size,
            1,
          );
          const receipts = f
            .events()
            .filter(({ kind }) => kind === "inbox.human-wait-reminded");
          for (const receipt of receipts.slice(0, 3))
            assert.partialDeepStrictEqual(receipt.data, {
              since: new Date(mergeWaitAt).toISOString(),
            });
          assert.deepEqual(reminderThresholds(), [
            12 * hour,
            4 * hour,
            hour,
            hour,
          ]);
        }
        if (!switchOffAfterApproval) goalSwitch(f, "squash");
        if (outcome !== "human-approve-only-strict") {
          await publisher.tick();
          assert.deepEqual(f.mergeCalls, []);
          assert.equal(
            f.store.v2TaskOperatorView(f.taskId)?.wait?.waitingFor,
            switchOffAfterApproval ? "human-merge" : "merge-authorization",
          );
          assert.partialDeepStrictEqual(
            projectInbox({ store: f.store, target: "test" }).find(
              ({ kind }) => kind === "task-v2-merge",
            ),
            { weight: "action", prUrl: prIdentity.url },
          );
          f.authorizeMerge();
        }
      }
      await publisher.tick();
      assert.equal(f.stage().stage, "done");
      assert.deepEqual(f.mergeCalls, [
        { number: 7, method: "squash", head: newHead },
      ]);
      assert.partialDeepStrictEqual(
        f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
        {
          trigger:
            outcome === "human-approve-only-strict"
              ? "goal-auto-merge"
              : enforcement === "strict"
                ? "carried-human"
                : "human",
          remoteEnforcement: enforcement,
          matched: true,
        },
      );
    } else if (
      outcome === "carry" ||
      outcome === "carried-source-missing" ||
      outcome === "restart-while-carry-pending" ||
      outcome === "retry-carry-write-race" ||
      outcome === "carried-description-changed" ||
      outcome === "carried-body-edited"
    ) {
      assert.equal(f.stage().stage, "ai-review");
      await publisher.tick();
      await publisher.tick();
      assert.equal(f.stage().stage, "merge-queue");
      assert.deepEqual(runs, ["Executor", "check", "review", "check"]);
      assert.equal(
        f.events().filter(({ kind }) => kind === "task.ai-review-passed")
          .length,
        1,
      );
      const carried = f
        .events()
        .find(({ kind }) => kind === "task.approval-carried");
      assert.ok(originalRule);
      assert.partialDeepStrictEqual(carried?.data, {
        fromApprovalId: originalRule?.id,
        fromBase: base,
        toBase: onto,
        fromHead: head,
        toHead: newHead,
      });
      assert.partialDeepStrictEqual(
        f.events().find(({ kind }) => kind === "task.rule-approval")?.data,
        {
          carriedFrom: originalRule?.id,
          base: onto,
          head: newHead,
          checkVersion: (originalRule.data as { checkVersion: string })
            .checkVersion,
        },
      );
      if (outcome === "carried-source-missing") {
        const state = f.stage();
        const approval = f.store.workflowWrite((db, audit) => {
          const versions = f.store.v2MergeVersions(state);
          const bound = v2MergeApproval(db, state, versions);
          assert.ok(bound);
          audit.append("task.rule-approval", "task", f.taskId, {
            ...bound.data,
            carriedFrom: "missing-approval",
          });
          return v2MergeApproval(db, state, versions);
        });
        assert.ok(approval);
        assert.deepEqual(
          await reviewedPrDescription(f.store, f.root, state, approval),
          { digest: null },
        );
        await publisher.tick();
        assert.deepEqual(f.mergeCalls, []);
        assert.equal(f.stage().stage, "ai-review");
        return;
      }
      if (outcome === "carried-body-edited")
        f.editPr(f.title(), f.body() + "\nOperator edit");
      const mutations = [...f.mutations];
      await publisher.tick();
      if (
        outcome === "carried-description-changed" ||
        outcome === "carried-body-edited"
      ) {
        const reason =
          outcome === "carried-description-changed"
            ? "pr-description-unreviewed"
            : "pr-content-changed";
        assert.deepEqual(f.mergeCalls, []);
        assert.deepEqual(f.mutations, mutations);
        assert.partialDeepStrictEqual(
          f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
          { matched: false, reason, prDescriptionEvidence: "recorded" },
        );
        assert.equal(f.stage().stage, "ai-review");
        return;
      }
      assert.equal(f.stage().stage, "done");
      assert.deepEqual(f.mergeCalls, [
        { number: 7, method: "squash", head: newHead },
      ]);
    } else {
      assert.equal(f.stage().stage, "human-review");
      await publisher.tick();
      if (humanApproval) await publisher.tick();
      if (humanApproval)
        assert.equal(
          f.store.v2TaskOperatorView(f.taskId)?.wait?.waitingFor,
          "human-review",
        );
      if (
        outcome === "human-changed-patch" ||
        outcome === "human-review-rules-changed"
      )
        assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
          reviewTier: {
            tier: "human",
            reasons: ["human-approval-not-carried"],
          },
        });
      assert.deepEqual(runs, [
        "Executor",
        "check",
        "review",
        "check",
        "review",
      ]);
      assert.ok(
        !f.events().some(({ kind }) => kind === "task.approval-carried"),
      );
      assert.deepEqual(f.mergeCalls, []);
    }
  });
}

test("a merge before local approval is held even if the operator has since approved", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.merge({ mergedAt: "2000-01-01T00:00:00Z" });
  f.action("approve");
  await f.publisher().tick();
  assert.equal(f.stage().holdReason, "merged-unbound");
});

test("a v2 revise instruction containing a credential is neither saved nor mounted", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  assert.deepEqual(
    await taskReviewAction(
      f.store,
      {
        id: f.taskId,
        revision: f.stage().revision,
        action: "revise",
        note: fakeCredential,
      },
      "operator-ui",
    ),
    { error: { code: "retry-note-credential" } },
  );
  assert.equal(f.store.v2OperatorNote(f.taskId), undefined);
  assert.equal(f.stage().stage, "human-review");
});

test("withdrawal cannot close a PR whose head was changed outside the publisher", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.action("withdraw");
  f.prState({ head: newMain });
  f.remote(newMain);
  await f.publisher().tick();
  assert.equal(f.stage().holdReason, "foreign-head");
  assert.ok(!f.mutations.includes("close-pr"));
  f.action("resume");
  assert.equal(f.stage().holdReason, "withdraw-pending");
  f.prState({ head: candidate });
  f.remote(candidate);
  await f.publisher().tick();
  assert.equal(f.stage().stage, "withdrawn");
});

test("an update acknowledged remotely is recorded before restarting on fresh main", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.action("revise", "Add an example.");
  f.ready(main, "f".repeat(40));
  f.crashAfter("update-pr");
  await assert.rejects(f.publisher().tick(), /simulated crash/);
  f.main(newMain);
  await f.publisher().tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.mutations.filter((step) => step === "update-pr").length, 1);
  assert.ok(
    f
      .events()
      .some(
        ({ kind, data }) =>
          kind === "task.publish-result" &&
          (data as { step?: string }).step === "update-pr",
      ),
  );
});

test("a PR that changes head during metadata update receives no success acknowledgement", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.action("revise", "Add an example.");
  f.ready(main, "f".repeat(40));
  const update = f.provider.updatePullRequest!;
  f.provider.updatePullRequest = async (...args) => {
    await update(...args);
    f.prState({ head: newMain });
    f.remote(newMain);
  };
  await f.publisher().tick();
  assert.equal(f.stage().holdReason, "foreign-head");
  assert.ok(
    !f
      .events()
      .some(
        ({ kind, data }) =>
          kind === "task.publish-result" &&
          (data as { step?: string }).step === "update-pr",
      ),
  );
});

test("a PR that changes head during close receives no success acknowledgement", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.action("withdraw");
  const close = f.provider.closePullRequest;
  f.provider.closePullRequest = async (...args) => {
    await close(...args);
    f.prState({ head: newMain });
  };
  await f.publisher().tick();
  assert.equal(f.stage().holdReason, "foreign-head");
  assert.ok(
    !f
      .events()
      .some(
        ({ kind, data }) =>
          kind === "task.publish-result" &&
          (data as { step?: string }).step === "close-pr",
      ),
  );
});

function injectRebaseCollision(f: ReturnType<typeof fixture>) {
  f.git.rebase = async (_, onto, authorize) => {
    authorize();
    return {
      result: "conflict",
      ontoMain: onto,
      truncated: false,
      files: ["docs/guide.md"],
    };
  };
}

test("three stale-base collisions hold the Task before the Executor can run again", async () => {
  using f = fixture();
  injectRebaseCollision(f);
  const publisher = f.publisher();
  let base = main;
  for (const [index, onto] of [newMain, mergedHead, "1".repeat(40)].entries()) {
    const head = [candidate, "2".repeat(40), "3".repeat(40)][index]!;
    f.ready(base, head);
    await publisher.tick();
    f.action("approve");
    f.main(onto);
    if (index < 2) {
      await publisher.tick();
      assert.partialDeepStrictEqual(f.stage(), {
        stage: "implement",
        holdReason: null,
        baseMainCommit: onto,
        candidateCommit: null,
        collisions: index + 1,
        roundTrips: 0,
      });
    }
    base = onto;
  }

  const before = f.stage();
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TEMP TRIGGER refuse_collision_hold BEFORE INSERT ON events
    WHEN NEW.kind = 'task.stage-changed'
      AND json_extract(NEW.data, '$.hold') = 'collision-limit'
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
  `),
  );
  await assert.rejects(publisher.tick(), { code: "write-failed" });
  assert.deepEqual(f.stage(), before);
  assert.equal(
    f.events().filter(({ kind }) => kind === "collision.recorded").length,
    2,
  );
  using reopened = openTestStore(f.filename);
  const restarted = f.publisher(reopened.store);
  await restarted.tick();
  const held = f.stage();
  assert.deepEqual(held, {
    ...before,
    holdReason: "collision-limit",
    collisions: 3,
    revision: before.revision + 1,
    updatedAt: held.updatedAt,
  });
  const events = f.events();
  assert.partialDeepStrictEqual(events[0], {
    kind: "task.stage-changed",
    data: { from: "merge-queue", to: "merge-queue", hold: "collision-limit" },
  });
  const collisions = events.filter(({ kind }) => kind === "collision.recorded");
  assert.equal(collisions.length, 3);
  for (const { data } of collisions)
    assert.partialDeepStrictEqual(data, { files: ["docs/guide.md"] });
  assert.partialDeepStrictEqual(
    projectInbox({ store: f.store, target: "test" }).find(
      ({ kind }) => kind === "task-v2-held",
    ),
    { weight: "action", subject: { taskId: f.taskId } },
  );
  assert.equal(f.store.nextStartableV2Task(), null);
  const runs: string[] = [];
  await reviewConductor(f, runs).tick();
  await restarted.tick();
  assert.deepEqual(runs, []);
  assert.deepEqual(f.mergeCalls, []);
  assert.deepEqual(f.stage(), held);
});

for (const stage of ["human-review", "merge-queue"] as const) {
  test(`a ${stage} rebase counts toward the Task limit and another collision after resume holds it again`, async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher();
    await publisher.tick();
    if (stage === "merge-queue") f.action("approve");
    f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage,
      reason: "test-prior-collisions",
      collisions: 2,
    });
    f.main(newMain);
    injectRebaseCollision(f);
    await publisher.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage,
      holdReason: "collision-limit",
      collisions: 3,
      candidateCommit: candidate,
    });
    f.action("resume");
    assert.partialDeepStrictEqual(f.stage(), {
      stage,
      holdReason: null,
      collisions: 3,
      candidateCommit: candidate,
    });
    await publisher.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage,
      holdReason: "collision-limit",
      collisions: 4,
      candidateCommit: candidate,
    });
    assert.equal(
      f.events().filter(({ kind }) => kind === "collision.recorded").length,
      2,
    );
  });
}

test(
  "an Operator rebuilds a held Task on the latest main and gets fresh human review",
  { timeout: 15_000 },
  async () => {
    using f = fixture();
    const { repo, base, configuration } = await prepareAiTier(f);
    goalSwitch(f, "squash");
    const publisher = f.publisher();
    await publisher.tick();
    await publisher.tick();
    assert.equal(f.stage().stage, "merge-queue");
    f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage: "merge-queue",
      reason: "test-prior-collisions",
      collisions: 2,
    });
    repo.git("switch", "--quiet", "-c", "advanced", base);
    repo.write("guide", "main update\n");
    f.main(repo.commit("docs: update main"));
    injectRebaseCollision(f);
    await publisher.tick();
    const held = f.stage();
    assert.equal(held.holdReason, "collision-limit");
    const params = { id: f.taskId, revision: held.revision, action: "rebuild" };
    assert.deepEqual(await taskReviewAction(f.store, params, "concierge"), {
      error: { code: "approval-forbidden" },
    });
    assert.deepEqual(
      await taskReviewAction(
        f.store,
        { ...params, revision: held.revision - 1 },
        "operator-ui",
      ),
      { error: { code: "invalid-transition" } },
    );
    assert.ok(
      "result" in (await taskReviewAction(f.store, params, "operator-ui")),
    );
    assert.equal(
      f.store.workflowRead(
        (db) => v2LatestReviewDecision(db, f.taskId)?.data.action,
      ),
      "rebuild",
    );
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "implement",
      collisions: 3,
      roundTrips: held.roundTrips,
      candidateCommit: null,
      journalAttempt: held.journalAttempt + 1,
    });

    repo.write("guide", "latest main update\n");
    const latest = repo.commit("docs: update main again");
    repo.write("guide", "rebuilt Task\n");
    const head = repo.commit(subject);
    await importGoalBase(repo.checkout, configuration.gitDir, head);
    f.main(latest);
    const runs: string[] = [];
    const conductor = reviewConductor(
      f,
      runs,
      latest,
      head,
      configuration.gitDir,
    );
    await conductor.tick();
    assert.deepEqual(runs, []);
    assert.equal(f.stage().baseMainCommit, latest);
    for (const stage of ["check", "ai-review", "human-review"]) {
      await conductor.tick();
      assert.equal(f.stage().stage, stage);
    }
    await publisher.tick();
    await publisher.tick();
    assert.deepEqual(runs, ["Executor", "check", "review"]);
    assert.equal(f.pr()?.head, head);
    assert.equal(f.stage().collisions, 3);
    assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
      reviewTier: { tier: "human", reasons: ["rebase-collision"] },
      wait: { waitingFor: "human-review" },
    });
    assert.deepEqual(f.mergeCalls, []);
    f.action("approve", undefined, "squash");
    await publisher.tick();
    assert.deepEqual(f.mergeCalls, [
      { number: prIdentity.number, method: "squash", head },
    ]);
  },
);

test("a reopened database sends a queued rule approval with collision history to human review", async () => {
  using f = fixture();
  const { base, head, configuration } = await prepareAiTier(f);
  goalSwitch(f, "squash");
  const publisher = f.publisher();
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().stage, "merge-queue");
  // A running installation may already have recorded this approval.
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "merge-queue",
    reason: "test-legacy-collision-count",
    collisions: 1,
  });
  using reopened = openTestStore(f.filename);
  reopened.store.configureV2Checks(configuration);
  f.observeAuditFrom(reopened.store);
  const restarted = f.publisher(reopened.store);
  await restarted.tick();
  assert.notEqual(f.stage().stage, "merge-queue");
  assert.deepEqual(f.mergeCalls, []);
  const runs: string[] = [];
  const conductor = reviewConductor(f, runs, base, head, configuration.gitDir);
  await conductor.tick();
  assert.equal(f.stage().stage, "human-review");
  await restarted.tick();
  assert.partialDeepStrictEqual(reopened.store.v2TaskOperatorView(f.taskId), {
    reviewTier: { tier: "human", reasons: ["rebase-collision"] },
  });
  assert.deepEqual(f.mergeCalls, []);
});

test("an ai-tier replacement after a stale-base collision waits for human review", async () => {
  using f = fixture();
  const { repo, base, configuration } = await prepareAiTier(f);
  goalSwitch(f, "squash");
  const publisher = f.publisher();
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().stage, "merge-queue");
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.review-tier")?.data,
    { tier: "ai" },
  );

  repo.git("switch", "--quiet", "-c", "advanced", base);
  repo.write("guide", "main update\n");
  const onto = repo.commit("docs: update main");
  repo.write("guide", "resolved update\n");
  const head = repo.commit(subject);
  await importGoalBase(repo.checkout, configuration.gitDir, head);
  injectRebaseCollision(f);
  f.main(onto);
  await publisher.tick();
  assert.equal(f.stage().stage, "implement");

  f.ready(onto, head);
  recordConfiguredCheck(f);
  recordReviewPass(f);
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().stage, "human-review");
  assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
    reviewTier: { tier: "human", reasons: ["rebase-collision"] },
    wait: { waitingFor: "human-review" },
  });
  assert.equal(
    f.events().filter(({ kind }) => kind === "task.rule-approval").length,
    1,
  );
  assert.deepEqual(f.mergeCalls, []);
  f.action("approve");
  await publisher.tick();
  assert.deepEqual(f.mergeCalls, [
    { number: prIdentity.number, method: "squash", head },
  ]);
});

test("a Task without configured commit rules still gets a conventional PR title", async () => {
  using f = fixture();
  f.ready();
  f.git.screen = async () => "Updated the guide";
  await f.publisher().tick();
  assert.equal(f.title(), "chore: Update the guide");
});

for (const action of ["accept-merged", "close-as-withdrawn"] as const) {
  test(`${action} requires a human and a current revision, and preserves observed facts`, async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher();
    await publisher.tick();
    const beforeMerge = f.stage().revision;
    const observed = {
      number: prIdentity.number,
      head: newMain,
      mergeCommit: mergedHead,
      mergeBase: main,
      main: mergedHead,
    };
    f.merge({ head: newMain });
    await publisher.tick();
    assert.equal(f.stage().holdReason, "merged-unbound");
    assert.partialDeepStrictEqual(
      f.store.v2TaskOperatorView(f.taskId)?.mergedObservation,
      observed,
    );
    assert.partialDeepStrictEqual(
      f
        .events()
        .find(
          ({ kind }) =>
            kind === "task.publish-result" &&
            f.stage().holdReason === "merged-unbound",
        )?.data,
      observed,
    );
    const params = { id: f.taskId, revision: f.stage().revision, action };
    for (const channel of ["concierge", "agent", { kind: "human" }]) {
      assert.deepEqual(await taskReviewAction(f.store, params, channel), {
        error: { code: "approval-forbidden" },
      });
      assert.throws(
        () =>
          f.store.operatorV2TaskAction(
            f.taskId,
            params.revision,
            action,
            channel,
          ),
        { code: "approval-forbidden" },
      );
    }
    assert.deepEqual(
      await taskReviewAction(
        f.store,
        { ...params, revision: beforeMerge },
        "operator-ui",
      ),
      {
        error: { code: "invalid-transition" },
      },
    );
    const reply = await taskReviewAction(f.store, params, "operator-ui");
    assert.ok("result" in reply);
    const accepting = action === "accept-merged";
    assert.equal(f.stage().stage, accepting ? "done" : "withdrawn");
    assert.equal(f.store.getGoal(f.goalId)?.status, "active");
    assert.partialDeepStrictEqual(
      f.events().find(({ kind }) => kind === "task.operator-action")?.data,
      {
        ...observed,
        action,
        answerer: { kind: "human" },
        origin: "operator-ui",
      },
    );
    assert.deepEqual(f.mutations, ["export", "push", "create-pr"]);
  });
}

for (const stage of ["implement", "check", "ai-review"] as const) {
  for (const state of ["merged", "closed"] as const) {
    test(`an old PR going ${state} holds and wakes a Task in ${stage} even with a live execution`, async () => {
      using f = fixture();
      f.ready();
      const publisher = f.publisher();
      await publisher.tick();
      f.action("revise", "Add a concrete example.");
      if (stage !== "implement")
        f.store.transitionV2Task(f.taskId, f.stage().revision, {
          stage,
          reason: "test-rerun",
          candidateCommit: newMain,
          candidateDigest: digest,
        });
      const execution = f.store.createExecution({
        actor: stage === "implement" ? "Executor" : "Reviewer",
        mode:
          stage === "implement"
            ? "task"
            : stage === "check"
              ? "verification"
              : "review",
        taskId: f.taskId,
        requestedBy: { kind: "host" },
      });
      f.store.startExecution(execution.id);
      const before = f.wakes();
      if (state === "merged") f.merge();
      else f.prState({ state });
      await publisher.tick();
      assert.equal(f.stage().stage, stage);
      assert.equal(
        f.stage().holdReason,
        state === "merged" ? "merged-unbound" : "pr-closed",
      );
      assert.equal(f.wakes(), before + 1);
      await publisher.tick();
      assert.equal(f.wakes(), before + 1);
    });
  }
}

test("an old PR merged during check after a clean rebase is held as merged-unbound", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  await publisher.tick();
  f.main(newMain);
  await publisher.tick();
  assert.equal(f.stage().stage, "check");
  f.merge();
  await publisher.tick();
  assert.equal(f.stage().holdReason, "merged-unbound");
});

function recordPlannerAnswer(f: ReturnType<typeof fixture>) {
  f.store.workflowWrite((db, audit) => {
    const task = f.stage();
    saveExecutorQuestion(
      db,
      audit,
      task,
      {
        kind: "routine",
        target: "ordering",
        evidence: "The guide uses ascending order.",
        text: "Which order should the example use?",
      },
      "executor",
    );
    assert.ok(
      answerExecutorQuestion(
        db,
        audit,
        task,
        executorQuestion(db, task)!,
        "Use ascending order.",
        {
          writer: "planner",
          executionId: "planner",
          grounding: { basis: "repo-doc", citations: ["docs/guide.md:1"] },
        },
      ).ok,
    );
  });
}

for (const terminal of [
  "closed",
  "merged",
  "merged-without-publication",
] as const) {
  test(`a corrected Task republished to the same PR has no pending correction when it is ${terminal}`, async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher();
    await publisher.tick();
    const originalPr = f.pr()!;
    f.action("revise", "Add an example.");
    recordPlannerAnswer(f);
    const [answer] = f.store.plannerAnswerHistory().entries;
    assert.ok(answer?.canOverturn);
    assert.deepEqual(
      await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
        taskRef: answer.taskRef,
        answerEventId: answer.answerEventId,
        expectedRevision: answer.revision,
        text: "Use descending order.",
      }),
      { result: { delivery: "revision" } },
    );
    assert.equal(f.stage().stage, "implement");

    f.ready(main, newMain);
    await publisher.tick();
    assert.partialDeepStrictEqual(f.pr(), {
      number: originalPr.number,
      head: newMain,
    });
    assert.partialDeepStrictEqual(
      f.events().find(({ kind }) => kind === "task.publish-ready")?.data,
      { number: originalPr.number, head: newMain },
    );
    const mutations = [...f.mutations];
    if (terminal === "closed") {
      f.prState({ state: "closed" });
      await publisher.tick();
      assert.partialDeepStrictEqual(f.stage(), {
        holdReason: "pr-closed",
        prNumber: originalPr.number,
      });
    } else {
      f.merge(
        terminal === "merged-without-publication" ? { head: mergedHead } : {},
      );
      await publisher.tick();
      assert.equal(f.stage().holdReason, "merged-unbound");
      f.action("accept-merged");
      assert.equal(f.stage().stage, "done");
      assert.deepEqual(
        f.store.workflowRead((db) =>
          pendingPlannerAnswerCorrections(db, f.goalId),
        ),
        [],
      );
    }
    assert.deepEqual(f.mutations, mutations);
  });
}

test("accepting an unpublished merged head sends the pending correction to the Planner", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  const { number, head } = f.pr()!;
  assert.equal(head, candidate);
  f.action("revise", "Add an example.");
  recordPlannerAnswer(f);
  const [answer] = f.store.plannerAnswerHistory().entries;
  assert.ok(answer?.canOverturn);
  assert.deepEqual(
    await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
      taskRef: answer.taskRef,
      answerEventId: answer.answerEventId,
      expectedRevision: answer.revision,
      text: "Use descending order.",
    }),
    { result: { delivery: "revision" } },
  );
  const correctionId = f
    .events()
    .find(({ kind }) => kind === "decision.planner-overturned")!.id;

  f.remote(newMain);
  f.merge({ head: newMain });
  await publisher.tick();
  assert.equal(f.stage().holdReason, "merged-unbound");
  f.action("accept-merged");
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "done",
    candidateCommit: newMain,
  });
  assert.deepEqual(
    f
      .events()
      .find(({ kind }) => kind === "task.planner-correction-after-merge")?.data,
    { correctionId, number },
  );
  const corrections = f.store.workflowRead((db) =>
    pendingPlannerAnswerCorrections(db, f.goalId),
  );
  assert.deepEqual(
    corrections.map(({ id }) => id),
    [correctionId],
  );
  assert.equal(f.store.nextGoalPlanningTurn()?.goal.id, f.goalId);
});

test("publisher polling preserves a pending correction's boundary hold", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("revise", "Add an example.");
  recordPlannerAnswer(f);
  const run = f.store.reserveConductorExecution(randomUUID(), {
    work: "stage",
    task: f.stage(),
  });
  assert.ok(run);
  try {
    const [answer] = f.store.plannerAnswerHistory().entries;
    assert.ok(answer?.canOverturn);
    assert.deepEqual(
      await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
        taskRef: answer.taskRef,
        answerEventId: answer.answerEventId,
        expectedRevision: answer.revision,
        text: "Use descending order.",
      }),
      { result: { delivery: "pending" } },
    );
  } finally {
    run.boundaryStop = { kind: "boundary-violation", code: "credential-leak" };
    f.store.settleConductorExecution(run, {
      executionId: run.id,
      outcome: "failed",
    });
  }

  const held = f.stage();
  assert.equal(held.holdReason, "credential-leak");
  f.merge();
  await publisher.tick();
  assert.deepEqual(f.stage(), held);
  f.action("resume");
  await publisher.tick();
  assert.equal(f.stage().holdReason, "merged-unbound");
});

test("a correction made after merge is not a pre-merge correction missing from the PR", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("revise", "Add an example.");
  recordPlannerAnswer(f);
  f.ready(main, newMain);
  await publisher.tick();
  const { number, head } = f.pr()!;
  f.merge();
  await publisher.tick();
  assert.equal(f.stage().holdReason, "merged-unbound");
  f.action("accept-merged");
  const [answer] = f.store.plannerAnswerHistory().entries;
  assert.ok(answer?.canOverturn);
  assert.deepEqual(
    await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
      taskRef: answer.taskRef,
      answerEventId: answer.answerEventId,
      expectedRevision: answer.revision,
      text: "Use descending order.",
    }),
    { result: { delivery: "planning" } },
  );
  assert.equal(
    f.store.workflowRead((db) => pendingPlannerAnswerCorrections(db, f.goalId))
      .length,
    1,
  );
  assert.deepEqual(
    f.store.workflowRead((db) =>
      plannerOverturnsSincePublish(db, f.taskId, number, head),
    ),
    [],
  );
});

test("a closed PR with a foreign head holds before implementing the Planner correction", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  const { number, head } = f.pr()!;
  assert.notEqual(head, newMain);
  f.action("revise", "Add an example.");
  recordPlannerAnswer(f);
  const [answer] = f.store.plannerAnswerHistory().entries;
  assert.ok(answer?.canOverturn);
  assert.deepEqual(
    await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
      taskRef: answer.taskRef,
      answerEventId: answer.answerEventId,
      expectedRevision: answer.revision,
      text: "Use descending order.",
    }),
    { result: { delivery: "revision" } },
  );
  const revised = f.stage();
  f.remote(newMain);
  f.prState({ head: newMain, state: "closed" });
  await publisher.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "implement",
    holdReason: "pr-closed",
    prNumber: number,
    journalAttempt: revised.journalAttempt,
  });
  assert.equal(f.store.nextStartableV2Task(), null);
  assert.equal(f.mutations.filter((step) => step === "create-pr").length, 1);
});

for (const remoteState of ["closed", "merged"] as const) {
  test(`a PR going ${remoteState} during AiReview preserves the Planner correction`, async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher();
    await publisher.tick();
    const originalPr = f.pr()!.number;
    f.action("revise", "Add an example.");
    recordPlannerAnswer(f);
    const reviewing = f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage: "ai-review",
      reason: "check-passed",
      candidateCommit: newMain,
      candidateDigest: digest,
    })!;
    const run = f.store.reserveConductorExecution(randomUUID(), {
      work: "stage",
      task: reviewing,
    });
    assert.ok(run);
    try {
      const [answer] = f.store.plannerAnswerHistory().entries;
      assert.ok(answer?.canOverturn);
      assert.deepEqual(
        await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
          taskRef: answer.taskRef,
          answerEventId: answer.answerEventId,
          expectedRevision: answer.revision,
          text: "Use descending order.",
        }),
        { result: { delivery: "pending" } },
      );
      if (remoteState === "merged") f.merge();
      else f.prState({ state: "closed" });
      const pending = f.stage();
      await publisher.tick();
      assert.equal(pending.holdReason, "planner-overturn-pending");
      assert.deepEqual(f.stage(), pending);
    } finally {
      f.store.settleConductorExecution(run, {
        executionId: run.id,
        outcome: "succeeded",
      });
    }
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "implement",
      holdReason: null,
      prNumber: originalPr,
      journalAttempt: reviewing.journalAttempt + 1,
      roundTrips: reviewing.roundTrips + 1,
    });
    await publisher.tick();
    assert.match(f.store.v2OperatorNote(f.taskId)!, /Use descending order/);
    if (remoteState === "closed") {
      assert.partialDeepStrictEqual(f.stage(), {
        stage: "implement",
        holdReason: null,
      });
      f.ready(main, newMain);
      f.crashAfter("create-pr");
      await assert.rejects(publisher.tick(), /simulated crash/);
      assert.equal(f.stage().prNumber, originalPr);
      await f.publisher().tick();
      assert.partialDeepStrictEqual(f.stage(), {
        stage: "human-review",
        holdReason: null,
        prNumber: originalPr + 1,
      });
      assert.equal(
        f.mutations.filter((step) => step === "create-pr").length,
        2,
      );
    } else {
      const held = f.stage();
      assert.equal(held.holdReason, "merged-unbound");
      f.store.workflowWrite((db) =>
        db.exec(`
        CREATE TRIGGER reject_planner_correction_handoff BEFORE INSERT ON events
        WHEN NEW.kind = 'task.planner-correction-after-merge'
        BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END;
      `),
      );
      assert.throws(() => f.action("accept-merged"), { code: "write-failed" });
      using reopened = openTestStore(f.filename);
      const { store } = reopened;
      assert.deepEqual(store.knownV2Task(f.taskId), held);
      assert.deepEqual(
        store.workflowRead((db) =>
          pendingPlannerAnswerCorrections(db, f.goalId),
        ),
        [],
      );
      store.workflowWrite((db) =>
        db.exec("DROP TRIGGER reject_planner_correction_handoff"),
      );
      store.operatorV2TaskAction(
        f.taskId,
        held.revision,
        "accept-merged",
        "operator-ui",
      );
      assert.equal(store.v2Task(f.taskId)?.stage, "done");
      const [correction] = store.workflowRead((db) =>
        pendingPlannerAnswerCorrections(db, f.goalId),
      );
      assert.equal(
        correction?.id,
        f.events().find(({ kind }) => kind === "decision.planner-overturned")
          ?.id,
      );
      assert.equal(store.nextGoalPlanningTurn()?.goal.id, f.goalId);
    }
  });
}

for (const reason of [
  "foreign-head",
  "auto-merge-enabled",
  "remote-head-mismatch",
] as const) {
  test(`an open PR holds with ${reason}`, async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher();
    await publisher.tick();
    f.action("approve", undefined, "squash");
    if (reason === "auto-merge-enabled") {
      f.prState({ autoMerge: "squash" });
    } else {
      f.remote(newMain);
      if (reason === "foreign-head") f.prState({ head: newMain });
    }
    const before = [...f.mutations];
    await publisher.tick();
    if (reason === "remote-head-mismatch") {
      assert.equal(f.stage().holdReason, null);
      await publisher.tick();
      assert.equal(f.stage().holdReason, null);
      f.advanceClock(15_000);
      await publisher.tick();
    }
    assert.equal(f.stage().holdReason, reason);
    assert.deepEqual(f.mutations, before);
  });
}

test("a transient PR and remote head mismatch clears on the next poll", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  f.remote(newMain);
  await publisher.tick();
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.mergeReady, false);
  f.remote(candidate);
  f.advanceClock(15_000);
  await publisher.tick();
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.mergeReady, true);
});

for (const changed of [
  "check config",
  "recorded check",
  "verification suite",
  "human-review paths",
  "auto-merge rule",
] as const) {
  for (const merged of [false, true]) {
    test(`changing ${changed} invalidates the bound approval for an ${merged ? "already merged" : "open"} PR`, async () => {
      using f = fixture();
      const publisher = f.publisher();
      f.ready();
      await publisher.tick();
      f.action("approve");
      const approval = f
        .events()
        .find(({ kind }) => kind === "task.operator-action");
      assert.partialDeepStrictEqual(approval?.data, {
        checkVersion,
        reviewRulesVersion: f.store.v2ReviewRulesVersion(f.goalId),
      });
      await publisher.tick();
      assert.equal(f.store.v2TaskOperatorView(f.taskId)?.mergeReady, true);
      if (changed === "check config") f.checkVersion(digest);
      if (changed === "recorded check")
        f.store.transitionV2Task(f.taskId, f.stage().revision, {
          stage: "merge-queue",
          reason: "check-config-changed",
          checkDigest: digest,
        });
      if (changed === "verification suite") {
        f.store.workflowWrite((_db, audit) =>
          audit.append("task.verification-pinned", "task", f.taskId, {
            verificationDigest: checkVersion,
          }),
        );
        f.verificationVersion(digest);
      }
      if (changed === "human-review paths")
        f.store.configureHumanReview(
          Object.assign(() => [], { privatePatterns: () => ["docs/"] }),
        );
      if (changed === "auto-merge rule")
        f.changeAutoMergeRule({ mode: "ai-tier", sampleRate: 0 });
      assert.equal(f.store.v2TaskOperatorView(f.taskId)?.mergeReady, false);
      if (merged) f.merge();
      await publisher.tick();
      assert.equal(f.stage().holdReason, merged ? "merged-unbound" : null);
      if (!merged) {
        assert.ok(["check", "ai-review"].includes(f.stage().stage));
        const invalidated = f
          .events()
          .find(({ kind }) => kind === "task.approval-invalidated");
        const dimension = [
          "check config",
          "recorded check",
          "verification suite",
        ].includes(changed)
          ? "checkVersion"
          : "reviewRulesVersion";
        assert.ok(
          (
            invalidated?.data as { changed?: string[] } | undefined
          )?.changed?.includes(dimension),
        );
      }
    });
  }
}

test("a rebased commit chain lacks the approved squash parent", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  await publisher.tick();
  // The final tree matches the PR head, but its parent is another rebased
  // commit rather than the approved main commit.
  f.merge({ mergeBase: newMain });
  await publisher.tick();
  assert.equal(f.stage().holdReason, "merged-unbound");
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.publish-result")?.data,
    {
      detail: "merge-base-mismatch-or-rebase-merge",
    },
  );
});

test("no merge observation authorization is written on repeat polls", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  for (let i = 0; i < 3; i++) await publisher.tick();
  assert.equal(
    f.events().filter(({ kind }) => kind === "task.merge-ready").length,
    1,
  );
  assert.equal(
    f
      .events()
      .filter(
        ({ data }) => (data as { step?: string }).step === "observe-merge",
      ).length,
    0,
  );
  f.merge();
  await publisher.tick();
  await publisher.tick();
  assert.equal(
    f
      .events()
      .filter(
        ({ kind, data }) =>
          kind === "task.publish-authorized" &&
          (data as { step?: string }).step === "observe-merge",
      ).length,
    1,
  );
});

test("only a Task merge-ready event can mark its approval ready", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  const approval = f
    .events()
    .find(({ kind }) => kind === "task.operator-action");
  assert.ok(approval);
  f.store.workflowWrite((db, audit) =>
    appendLegacyFixtureEvent(
      db,
      audit.at,
      "task.merge-ready",
      "goal",
      f.taskId,
      {
        approvalId: approval.id,
      },
    ),
  );
  const decision = () =>
    f.store.workflowRead((db) => v2LatestReviewDecision(db, f.taskId));
  assert.partialDeepStrictEqual(decision(), { id: approval.id, ready: 0 });
  await publisher.tick();
  assert.partialDeepStrictEqual(decision(), { id: approval.id, ready: 1 });
});

for (const [kind, subjectKind] of [
  ["task.operator-action", "goal"],
  ["task.approval-invalidated", "task"],
] as const) {
  test(`clean rebase preserves human review after ${kind} on ${subjectKind}`, async () => {
    using f = fixture();
    const { repo, base, head, configuration } = await prepareAiTier(f);
    goalSwitch(f, "squash");
    const publisher = f.publisher();
    await publisher.tick();
    f.action("approve");
    const approval = f
      .events()
      .find(({ kind }) => kind === "task.operator-action");
    assert.ok(approval);
    f.store.workflowWrite((db, audit) =>
      appendLegacyFixtureEvent(db, audit.at, kind, subjectKind, f.taskId, {
        ...(approval.data as object),
      }),
    );
    const queued = f.stage();
    const versions = f.store.v2MergeVersions(queued);
    f.store.workflowRead((db) => {
      assert.equal(
        legacyMergeApproval(db, queued, {
          ...versions,
          goalAutoMerge: {
            ...versions.goalAutoMerge,
            method: String(versions.goalAutoMerge.method),
          },
        })?.kind,
        "human",
      );
      assert.equal(v2MergeApproval(db, queued, versions), null);
    });

    repo.git("switch", "--quiet", "-c", "advanced", base);
    repo.write("unrelated", "main update\n");
    const onto = repo.commit("docs: update main");
    await importGoalBase(repo.checkout, configuration.gitDir, onto);
    const local = localGit(f.root, taskBranch(f.taskId));
    await local.initializePrivateBranch(base, f.taskId);
    await local.pinTaskCandidate(f.taskId, base, head);
    f.git.rebase = taskPublishGit(f.root, repo.checkout).rebase;
    f.main(onto);
    await publisher.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "check",
      baseMainCommit: onto,
    });
    const updated = f.events().find(({ kind }) => kind === "task.base-updated");
    assert.ok(updated);
    assert.partialDeepStrictEqual(updated.data, {
      humanApproval: true,
      journalAttempt: f.stage().journalAttempt,
    });
    assert.ok(!Object.hasOwn(updated.data as object, "carryApprovalId"));

    const conductor = reviewConductor(f, [], base, head, configuration.gitDir);
    await conductor.tick();
    await conductor.tick();
    await publisher.tick();
    await publisher.tick();
    assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
      stage: "human-review",
      wait: { waitingFor: "human-review" },
      reviewTier: { tier: "human", reasons: ["human-approval-not-carried"] },
    });
    assert.ok(!f.events().some(({ kind }) => kind === "task.rule-approval"));
    assert.deepEqual(f.mergeCalls, []);
  });
}

test("a clean rebase after resuming starts a fresh rebase count", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  for (const [index, onto] of [
    newMain,
    "1".repeat(40),
    "2".repeat(40),
    "3".repeat(40),
  ].entries()) {
    await publisher.tick();
    f.action("approve");
    f.main(onto);
    await publisher.tick();
    if (index === 2) {
      f.store.transitionV2Task(f.taskId, f.stage().revision, {
        stage: "check",
        reason: "fixture-legacy-hold",
        holdReason: "clean-rebase-limit",
      });
      f.action("resume");
      assert.equal(f.stage().holdReason, null);
    } else assert.equal(f.stage().holdReason, null);
    if (index < 3) f.ready(onto, f.stage().candidateCommit!);
  }
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.base-updated")?.data,
    { consecutiveReruns: 1 },
  );
});

test("revise notes only apply to the attempt created by that operator decision", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  const reviewItems = () =>
    projectInbox({ store: f.store, target: "test" }).filter(
      ({ kind }) => kind === "task-v2-review",
    );
  await publisher.tick();
  assert.equal(reviewItems().length, 1);
  f.action("revise", "Only for attempt one");
  assert.deepEqual(reviewItems(), []);
  assert.equal(f.store.v2OperatorNote(f.taskId), "Only for attempt one");
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "implement",
    reason: "worker-failed",
    journalAttempt: f.stage().journalAttempt + 1,
  });
  assert.equal(f.store.v2OperatorNote(f.taskId), undefined);
  f.ready(main, "f".repeat(40));
  await publisher.tick();
  f.action("revise", "Only for attempt three");
  assert.equal(f.store.v2OperatorNote(f.taskId), "Only for attempt three");
});

test("a large verification result is screened and marked as truncated in the published body", async () => {
  using f = fixture();
  f.ready();
  // Simulate a stored result larger than the current check-run limit.
  const runId = f.store.beginCheckRun({
    taskId: f.taskId,
    name: "verification",
    location: "verification-vm",
    mode: "gate",
    point: "before-ai-review",
    commit: candidate,
    digest: f.stage().checkDigest!,
  });
  f.store.workflowWrite((db, audit) => {
    db.exec("PRAGMA ignore_check_constraints = ON");
    try {
      db.query(
        "UPDATE check_runs SET result_json = ?, status = 'passed', finished_at = ? WHERE id = ?",
      ).run(
        JSON.stringify({ tests: "😀".repeat(35_000) + " tail" }),
        audit.at,
        runId,
      );
    } finally {
      db.exec("PRAGMA ignore_check_constraints = OFF");
    }
  });
  await f.publisher().tick();
  assert.ok(f.body().length <= 60_000);
  assert.match(f.body(), /## Verification/);
  assert.ok(f.body().endsWith("[PR body truncated]"));
  assert.ok(!f.body().includes(" tail"));
  assert.ok(f.body().isWellFormed());
});

for (const action of ["accept-merged", "close-as-withdrawn"] as const) {
  test(`the CLI confirms ${action} and takes revise notes from a file`, async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher();
    await publisher.tick();
    const noteFile = join(f.root, "operator-note.txt");
    writeFileSync(noteFile, "Add a second example.\n");
    const run = async (args: string[], phrase: string) => {
      let diagnostic = "";
      const result = await runCli(
        ["--db", f.filename, "task-review", f.taskId, ...args],
        {
          stdin: process.stdin,
          stdout: { write() {} },
          stderr: {
            write: (line) => {
              diagnostic += line;
            },
          },
          isTTY: true,
          prompt: () => phrase,
        },
        f.root,
      );
      return { result, diagnostic };
    };
    const revise = `task-revise ${f.taskId} ${f.stage().revision}`;
    assert.notEqual((await run(["revise", "note in argv"], revise)).result, 0);
    assert.equal(f.store.v2OperatorNote(f.taskId), undefined);
    assert.deepEqual(await run(["revise", "--note-file", noteFile], revise), {
      result: 0,
      diagnostic: "",
    });
    assert.equal(f.store.v2OperatorNote(f.taskId), "Add a second example.\n");
    f.merge();
    await publisher.tick();
    const confirm = `task-${action} ${f.taskId} ${f.stage().revision}`;
    assert.notEqual((await run([action], "bad confirmation")).result, 0);
    assert.deepEqual(await run([action], confirm), {
      result: 0,
      diagnostic: "",
    });
    assert.equal(
      f.stage().stage,
      action === "accept-merged" ? "done" : "withdrawn",
    );
  });
}

test("the CLI displays the full Check approval patch or warns before confirmation", async () => {
  using f = fixture();
  const patch = `--- a/docs/check.ts\n+++ b/docs/check.ts\n+${"a".repeat(6000)}\n+tail \u202e\u001b\n`;
  for (const { inputPatch, inputsOmitted } of [
    { inputPatch: patch, inputsOmitted: 0 },
    { inputPatch: null, inputsOmitted: 0 },
    { inputPatch: null, inputsOmitted: 1 },
  ]) {
    const held = f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage: "check",
      reason: "check-approval-required",
      holdReason: "check-approval-required",
      baseMainCommit: main,
      candidateCommit: candidate,
    });
    assert.ok(held);
    const { revision } = held;
    f.store.workflowWrite((db) =>
      saveV2CheckEvidence(db, f.taskId, revision, "approval", {
        revision,
        base: main,
        head: candidate,
        configVersion: digest,
        checkDefinitionVersion: checkVersion,
        reviewRuleVersion: digest,
        definitionDiff: null,
        definitionDiffOmitted: inputPatch === null,
        inputsChanged: ["docs/check.ts"],
        inputsOmitted,
        inputPatch,
        inputPatchOmitted: inputPatch === null,
      }),
    );
    for (const json of [false, true]) {
      let stdout = "";
      let serialized = "";
      let prompted = false;
      const code = await runCli(
        ["--db", f.filename, "task-review", f.taskId, "approve-checks"],
        {
          stdin: process.stdin,
          stdout: { write: (line) => (stdout += line) },
          stderr: { write() {} },
          ...(json && { json: (value: string) => (serialized = value) }),
          isTTY: true,
          prompt() {
            prompted = true;
            return "cancel";
          },
        },
        f.root,
      );
      assert.equal(code, 1);
      assert.ok(prompted);
      if (json) {
        assert.equal(
          JSON.parse(serialized).checkApproval.inputPatch,
          inputPatch,
        );
        assert.ok(
          !serialized.includes("\u202e") && !serialized.includes("\u001b"),
        );
      }
      if (inputPatch === null) {
        assert.match(stdout, /grading input diff exceeds the display limit/);
        assert.ok(
          stdout.includes(
            `git diff ${main} ${candidate} --${inputsOmitted ? "" : " docs/check.ts"}\n`,
          ),
        );
        assert.match(stdout, /Check definition diff exceeds the display limit/);
        assert.ok(
          stdout.includes(
            `git diff ${main} ${candidate} -- .agent-bootstrap/project.json\n`,
          ),
        );
      } else if (!json) {
        assert.ok(
          stdout.includes(inputPatch.replace("\u202e\u001b", "\\u202e\\u001b")),
        );
        assert.ok(!stdout.includes("\u202e") && !stdout.includes("\u001b"));
      }
    }
  }
});

test("merge timestamps are normalized and invalid or oversized inputs are refused", () => {
  assert.equal(
    normalizePublishMergedAt("2026-12-07T09:30:00+09:00"),
    "2026-12-07T00:30:00.000Z",
  );
  for (const input of ["not a date", " ".repeat(64) + "2026-12-07", null]) {
    assert.throws(() => normalizePublishMergedAt(input), {
      code: "publish-pr-failed",
    });
  }
});

test("accepting a merged-unbound Task releases the next registered Task", async () => {
  using f = fixture();
  f.store.setProjectDefaults({ "task-registration": "human" }, operator);
  const proposal = f.store.proposeTask(
    { ...f.store.getTask(f.taskId)!.content, title: "Write the next guide" },
    { kind: "host" },
  );
  f.store.decide(proposal.id, {
    decision: "approve",
    answerer: human,
    digest: proposal.digest,
  });
  const next = f.store.listTasks(f.goalId).find(({ id }) => id !== f.taskId)!;
  assert.ok(next);
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.merge();
  await publisher.tick();
  f.action("accept-merged");
  assert.equal(f.store.getGoal(f.goalId)?.status, "active");
  assert.equal(f.store.nextStartableV2Task()?.taskId, next.id);
});

test("an old merge observation authorization does not start the reconciliation deadline", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.publish-authorized", "task", f.taskId, {
      revision: f.stage().revision,
      operationId: digest,
      step: "observe-merge",
    }),
  );
  f.advanceClock(11 * 60_000);
  f.provider.readPullRequest = async () => {
    throw new PublishError("publish-poll-failed");
  };
  await publisher.tick();
  assert.equal(f.stage().holdReason, null);
});

test("stale review rules return an open PR candidate to Check automatically", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  await publisher.tick();
  f.changeAutoMergeRule({ mode: "ai-tier", sampleRate: 0 });
  await publisher.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "check",
    candidateCommit: candidate,
    holdReason: null,
    checkDigest: null,
  });
  assert.throws(() => f.action("approve"), { code: "invalid-transition" });
});

test("a stale Check config keeps the candidate and reruns its Check stage automatically", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  await publisher.tick();
  const before = f.stage();
  f.checkVersion(digest);
  f.verificationVersion(digest);
  await publisher.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "check",
    holdReason: null,
    checkDigest: null,
    candidateCommit: candidate,
    candidateDigest: before.candidateDigest,
    journalAttempt: before.journalAttempt + 1,
  });
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.verification-pinned")?.data,
    {
      verificationDigest: digest,
    },
  );
  assert.equal(f.store.nextStartableV2Task()?.stage, "check");
  // Even if the new attempt happens to return the same head, the previous
  // attempt's publication cannot make it ready for approval.
  f.ready(main, candidate, digest, digest);
  assert.throws(() => f.action("approve"), { code: "invalid-transition" });
  await publisher.tick();
  assert.match(f.body(), new RegExp(`Check version: .${digest}`));
  f.action("approve");
  await publisher.tick();
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.mergeReady, true);
});

test("an operator can still resume a legacy approval-stale hold", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "merge-queue",
    reason: "approval-stale",
    holdReason: "approval-stale",
  });
  f.changeAutoMergeRule({ mode: "ai-tier", sampleRate: 0 });
  f.action("resume");
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "check",
    holdReason: null,
    candidateCommit: candidate,
  });
});

test("a candidate with unverified merge tree evidence is held even on the approved base", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  await publisher.tick();
  f.merge({ mergeMethod: "unverified" });
  await publisher.tick();
  assert.equal(f.stage().holdReason, "merged-unbound");
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.publish-result")?.data,
    {
      detail: "unsupported-merge-method",
    },
  );
});

test("publication binds the Check batch version and uses its passed gate names", async () => {
  using f = fixture();
  f.ready(main, candidate, digest, checkVersion, false);
  f.store.workflowWrite((_, audit) =>
    audit.append("task.checks-passed", "task", f.taskId, {
      base: main,
      head: candidate,
      checkDefinitionVersion: checkVersion,
      reviewRuleVersion: f.store.v2ReviewRulesVersion(f.goalId),
      configVersion: digest,
      approvalRequired: false,
      gates: ["unit", "acceptance"],
      skippedGates: ["lint-extra"],
    }),
  );
  const publisher = f.publisher();
  await publisher.tick();
  assert.match(f.body(), /unit: passed/);
  assert.match(f.body(), /lint-extra: skipped \(no-trigger\)/);
  assert.match(f.body(), new RegExp(`Check version: .${checkVersion}`));
  f.action("approve");
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.operator-action")?.data,
    {
      checkVersion,
      head: candidate,
      base: main,
    },
  );
});

test("a previous batch of only skipped gates provides no PR pass evidence", () => {
  using f = fixture();
  f.ready(main, candidate, digest, checkVersion, false);
  const state = f.stage();
  f.store.workflowWrite((_, audit) =>
    audit.append("task.checks-passed", "task", f.taskId, {
      base: main,
      head: candidate,
      checkDefinitionVersion: checkVersion,
      reviewRuleVersion: f.store.v2ReviewRulesVersion(f.goalId),
      configVersion: digest,
      approvalRequired: false,
      gates: [],
      skippedGates: ["lint-extra"],
    }),
  );
  assert.equal(
    f.store.workflowRead((db) => v2TaskPullRequestCheck(db, state)),
    null,
  );
});

function mergeAudit(
  events: ReturnType<ReturnType<typeof fixture>["events"]>,
  kind: "task.publish-authorized" | "task.publish-result",
) {
  return events
    .filter(
      (event) =>
        event.kind === kind &&
        (event.data as { step?: string }).step === "merge",
    )
    .map(
      ({ data }) =>
        data as { operationId: string; state?: string; reason?: string },
    );
}

test("approve with merge durably binds the human authorization before the host sends", async () => {
  using f = fixture();
  const publisher = f.publisher();
  f.ready();
  await publisher.tick();
  f.provider.baseEnforcement = async () => "not-strict";
  f.action("approve", undefined, "merge");
  assert.deepEqual(f.mergeCalls, []);
  assert.partialDeepStrictEqual(operatorTask(f.store, f.taskId), {
    workflow: {
      merge: { authorized: true, trigger: "human", method: "merge" },
      wait: { waitingFor: "host-merge", nextAutomatic: "host-merge" },
    },
  });
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().stage, "done");
  assert.deepEqual(f.mergeCalls, [
    { number: prIdentity.number, method: "merge", head: candidate },
  ]);
  const events = f.events();
  const approval = events.find(({ kind }) => kind === "task.operator-action");
  const authorization = events.find(
    ({ kind }) => kind === "task.merge-authorized",
  );
  assert.partialDeepStrictEqual(authorization?.data, {
    approvalId: approval?.id,
    answerer: human,
    method: "merge",
  });
  assert.partialDeepStrictEqual(
    events.find(({ kind }) => kind === "task.merge-precheck")?.data,
    {
      approvalId: approval?.id,
      authorizationId: authorization?.id,
      trigger: "human",
      method: "merge",
      main,
      remoteHead: candidate,
      remoteEnforcement: "not-strict",
      remoteMergeQueue: "absent",
      fenceChecked: true,
      matched: true,
    },
  );
  const [intent] = mergeAudit(events, "task.publish-authorized");
  assert.deepEqual(
    mergeAudit(events, "task.publish-result").map(
      ({ operationId }) => operationId,
    ),
    [intent?.operationId, intent?.operationId],
  );
});

test("approve alone offers a separate revision-bound human merge action", async () => {
  using f = fixture();
  const publisher = f.publisher();
  f.ready();
  await publisher.tick();
  f.action("approve");
  await publisher.tick();
  assert.deepEqual(f.mergeCalls, []);
  assert.partialDeepStrictEqual(operatorTask(f.store, f.taskId), {
    workflow: {
      merge: { authorized: false, actions: { squash: true, merge: true } },
      wait: { waitingFor: "human-merge", nextAutomatic: null },
    },
  });
  assert.throws(() => f.authorizeMerge("squash", f.stage().revision - 1), {
    code: "invalid-transition",
  });
  assert.throws(() => f.authorizeMerge("rebase"), {
    code: "merge-method-unsupported",
  });
  const authorization = f.authorizeMerge();
  assert.deepEqual(f.authorizeMerge(), authorization);
  assert.equal(
    f.events().filter(({ kind }) => kind === "task.merge-authorized").length,
    1,
  );
  await publisher.tick();
  assert.equal(f.stage().stage, "done");
  assert.equal(f.mergeCalls.length, 1);
});

for (const kind of [
  "task.merge-precheck",
  "task.publish-authorized",
] as const) {
  test(`a failed ${kind} write prevents the merge and rolls back the precheck transaction`, async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher();
    await publisher.tick();
    f.action("approve", undefined, "squash");
    f.store.workflowRead((db) =>
      db.exec(`
      CREATE TRIGGER refuse_merge BEFORE INSERT ON events
      WHEN NEW.kind = '${kind}' ${kind === "task.publish-authorized" ? "AND json_extract(NEW.data, '$.step') = 'merge'" : ""}
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
    `),
    );
    await assert.rejects(publisher.tick(), { code: "write-failed" });
    assert.deepEqual(f.mergeCalls, []);
    assert.ok(!f.events().some(({ kind }) => kind === "task.merge-precheck"));
    assert.deepEqual(mergeAudit(f.events(), "task.publish-authorized"), []);
  });
}

test("rebuild leaves a collision-held Task untouched while a merge intent is unresolved", async () => {
  using f = unknownOutcomeFixture();
  await crashWithForeignIntent(f);
  const held = f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "merge-queue",
    reason: "collision-limit",
    holdReason: "collision-limit",
    collisions: 3,
  });
  assert.ok(held);
  const events = f.events();
  assert.throws(
    () =>
      f.store.operatorV2TaskAction(f.taskId, held.revision, "rebuild", "cli"),
    { code: "merge-in-flight" },
  );
  assert.deepEqual(f.stage(), held);
  assert.deepEqual(f.events(), events);
});

for (const crashedAfterEffect of [true, false]) {
  test(`restart reconciles a merge intent with a ${crashedAfterEffect ? "merged" : "still-open"} PR`, async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher();
    await publisher.tick();
    f.action("approve", undefined, "squash");
    f.crashAfter(crashedAfterEffect ? "merge" : "merge-before-effect");
    await assert.rejects(publisher.tick(), /simulated crash/);
    const [intent] = mergeAudit(f.events(), "task.publish-authorized");
    assert.ok(intent);
    assert.deepEqual(mergeAudit(f.events(), "task.publish-result"), []);
    using reopened = openTestStore(f.filename);
    await f.publisher(reopened.store).tick();
    assert.equal(reopened.store.v2Task(f.taskId)?.stage, "done");
    const count = crashedAfterEffect ? 1 : 2;
    assert.equal(f.mergeCalls.length, count);
    const events = f.events(reopened.store);
    assert.deepEqual(
      mergeAudit(events, "task.publish-authorized").map(
        ({ operationId }) => operationId,
      ),
      Array(count).fill(intent.operationId),
    );
    const results = mergeAudit(events, "task.publish-result");
    // A still-open PR at the intent's head and base settles the first intent
    // as not merged before the host sends again.
    assert.deepEqual(
      results.map(({ operationId }) => operationId),
      Array(crashedAfterEffect ? 1 : 3).fill(intent.operationId),
    );
    if (!crashedAfterEffect)
      assert.partialDeepStrictEqual(
        results.find(({ state }) => state === "open"),
        {
          state: "open",
          accepted: false,
          reason: "not-merged",
        },
      );
  });
}

test("an unreadable PR with an unresolved merge intent is held after ten minutes and keeps fencing", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  f.crashAfter("merge-before-effect");
  await assert.rejects(publisher.tick(), /simulated crash/);
  const read = f.provider.readPullRequest;
  f.provider.readPullRequest = async () => {
    throw new PublishError("publish-poll-failed");
  };
  const restarted = f.publisher();
  await restarted.tick();
  assert.equal(f.stage().holdReason, null);
  f.advanceClock(11 * 60_000);
  await restarted.tick();
  assert.equal(f.stage().holdReason, "merge-unconfirmed");
  assert.equal(f.mergeCalls.length, 1);
  // The outcome is unknown, so the hold neither abandons nor settles it.
  assert.deepEqual(mergeAudit(f.events(), "task.publish-result"), []);
  const [intent] = mergeAudit(
    f.events(),
    "task.publish-authorized",
  ) as unknown as {
    destination: PublishDestination;
  }[];
  assert.ok(intent);
  assert.ok(
    f.store.workflowRead((db) => v2BaseFenced(db, intent.destination, main)),
  );
  // A fresh read with the PR open at the same head and base settles it.
  f.provider.readPullRequest = read;
  f.action("resume");
  await restarted.tick();
  assert.partialDeepStrictEqual(
    mergeAudit(f.events(), "task.publish-result").find(
      ({ state }) => state === "open",
    ),
    { state: "open", accepted: false, reason: "not-merged" },
  );
  assert.equal(f.stage().stage, "done");
  assert.equal(f.mergeCalls.length, 2);
});

for (const [evidence, pr, hold] of [
  [
    "pending checks",
    { mergeable: "blocked", checks: "pending" },
    "merge-blocked",
  ],
  ["inconsistent base reads", { baseHead: newMain }, "merge-blocked"],
  [
    "failed required checks",
    { mergeable: "blocked", checks: "failed" },
    "remote-checks-failed",
  ],
  ["a retargeted base", { baseChanged: true }, "pr-retargeted"],
  [
    "a remote merge queue entry",
    { remoteMergeQueue: true },
    "remote-merge-queue",
  ],
] as const) {
  test(`an authorized merge with ${evidence} never sends and eventually holds`, async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher(undefined, undefined, true, 60_000);
    await publisher.tick();
    f.action("approve", undefined, "squash");
    f.prState(pr);
    await publisher.tick();
    if (hold === "merge-blocked") {
      assert.equal(f.stage().holdReason, null);
      assert.partialDeepStrictEqual(
        f.store.v2TaskOperatorView(f.taskId)?.wait,
        { waitingFor: "remote-checks" },
      );
      f.advanceClock(60_001);
      await publisher.tick();
    }
    assert.equal(f.stage().holdReason, hold);
    assert.deepEqual(f.mergeCalls, []);
    if (hold !== "pr-retargeted") {
      f.prState({
        baseHead: main,
        mergeable: "clean",
        checks: "passed",
        remoteMergeQueue: false,
      });
      f.action("resume");
      assert.partialDeepStrictEqual(f.stage(), {
        stage: "merge-queue",
        holdReason: null,
      });
      await publisher.tick();
      assert.equal(f.stage().stage, "done");
      assert.equal(f.mergeCalls.length, 1);
    }
  });
}

test("resume gives a rejected stable merge operation three fresh attempts", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  let sends = 0;
  f.provider.mergePullRequest = async () => {
    sends++;
    throw new PublishError("publish-merge-failed");
  };
  for (let i = 0; i < 4; i++) {
    await publisher.tick();
    f.advanceClock(61_000);
  }
  assert.equal(sends, 3);
  assert.equal(f.stage().holdReason, "merge-rejected");
  const intents = mergeAudit(f.events(), "task.publish-authorized");
  assert.equal(intents.length, 3);
  assert.equal(new Set(intents.map(({ operationId }) => operationId)).size, 1);
  // Each failed send is settled by a fresh read of the open PR on the same base.
  assert.partialDeepStrictEqual(
    mergeAudit(f.events(), "task.publish-result")[0],
    {
      operationId: intents[0]?.operationId,
      state: "open",
      accepted: false,
      reason: "not-merged",
    },
  );
  f.action("resume");
  for (let i = 0; i < 4; i++) {
    await publisher.tick();
    f.advanceClock(61_000);
  }
  assert.equal(sends, 6);
  assert.equal(f.stage().holdReason, "merge-rejected");
  assert.ok(
    mergeAudit(f.events(), "task.publish-authorized").every(
      (intent) => intent.operationId === intents[0]?.operationId,
    ),
  );
});

for (const [earlierReruns, laterReruns, laterFirst] of [
  [2, 3, true],
  [3, 5, false],
  [0, 2, false],
  [0, 0, true],
  [3, 3, true],
] as const) {
  test(`merge order for FIFO entries with ${earlierReruns} and ${laterReruns} consecutive reruns`, async () => {
    using f = fixture();
    const later = registerHumanTask(f);
    const laterTask = f.store.getTask(later.taskId)!;
    const laterBranch = `ab/${laterTask.ref.toLowerCase()}-${later.taskId.slice(0, 8)}`;
    const owner = (dest: PublishDestination) =>
      dest.branch === laterBranch ? later : f;
    const provider: PublishProvider = {
      ...f.provider,
      async remoteHead(dest) {
        return owner(dest).provider.remoteHead(dest);
      },
      async findPullRequest(dest, ...args) {
        return owner(dest).provider.findPullRequest(dest, ...args);
      },
      async findOpenBranchPullRequest(dest) {
        return owner(dest).provider.findOpenBranchPullRequest(dest);
      },
      async readPullRequest(dest, ...args) {
        return owner(dest).provider.readPullRequest(dest, ...args);
      },
      async push(dest, ...args) {
        return owner(dest).provider.push(dest, ...args);
      },
      async ensureReviewBase(_dest, _repository, _oid, authorize) {
        authorize(true);
      },
      async openPullRequest(dest, ...args) {
        return owner(dest).provider.openPullRequest(dest, ...args);
      },
      async mergePullRequest(dest, ...args) {
        await owner(dest).provider.mergePullRequest(dest, ...args);
        f.main(mergedHead);
        later.main(mergedHead);
      },
    };
    const git: TaskPublishGit = {
      ...f.git,
      async rebase(state, ...args) {
        return (state.taskId === later.taskId ? later.git : f.git).rebase(
          state,
          ...args,
        );
      },
      async export(state, ...args) {
        return (state.taskId === later.taskId ? later.git : f.git).export(
          state,
          ...args,
        );
      },
    };
    const publisher = f.publisher(undefined, git, true, undefined, provider);
    f.ready();
    later.ready();
    await publisher.tick();
    const entries = [
      [f, earlierReruns],
      [later, laterReruns],
    ] as const;
    // Equal-priority Tasks enter the queue in reverse registration order.
    for (const [entry, reruns] of earlierReruns === laterReruns
      ? entries.toReversed()
      : entries) {
      f.store.workflowWrite((_db, audit) => {
        for (let i = 1; i <= reruns; i++)
          audit.append("task.base-updated", "task", entry.taskId, {
            previousBase: candidate,
            base: main,
            head: candidate,
            stage: "merge-queue",
            consecutiveReruns: i,
          });
      });
      entry.action("approve", undefined, "squash");
    }
    await publisher.tick();
    assert.equal(f.mergeCalls.length, Number(!laterFirst));
    assert.equal(later.mergeCalls.length, Number(laterFirst));
    assert.equal((laterFirst ? later : f).stage().stage, "done");
  });
}

test("the first queued sibling fences stale main until the second can rebase", async () => {
  using db = orchestratorFixture("task-publish-siblings-");
  using active = openTestStore(db.filename, undefined, {
    maxActiveTasksPerGoal: 2,
  });
  const a = fixture({ db: { ...db, store: active.store } });
  a.store.setProjectDefaults({ "task-registration": "human" }, operator);
  const proposal = a.store.proposeTask(
    { ...a.store.getTask(a.taskId)!.content, title: "Write another guide" },
    { kind: "host" },
  );
  a.store.decide(proposal.id, {
    decision: "approve",
    answerer: human,
    digest: proposal.digest,
  });
  const other = a.store.listTasks(a.goalId).find(({ id }) => id !== a.taskId);
  assert.ok(other);
  const b = fixture({ db: a, goalId: a.goalId, taskId: other.id });
  assert.equal(a.store.v2GoalConcurrency, 2);
  const bBranch = `ab/${other.ref.toLowerCase()}-${b.taskId.slice(0, 8)}`;
  const providerFor = (dest: PublishDestination) =>
    dest.branch === bBranch ? b.provider : a.provider;
  let observedMain = main;
  let bUnreadable = false;
  const provider: PublishProvider = {
    ...a.provider,
    async remoteHead(dest) {
      return dest.branch === dest.base
        ? observedMain
        : providerFor(dest).remoteHead(dest);
    },
    async findPullRequest(dest, ...args) {
      return providerFor(dest).findPullRequest(dest, ...args);
    },
    async findOpenBranchPullRequest(dest) {
      return providerFor(dest).findOpenBranchPullRequest(dest);
    },
    async readPullRequest(dest, ...args) {
      if (bUnreadable && providerFor(dest) === b.provider)
        throw new PublishError("publish-poll-failed");
      return providerFor(dest).readPullRequest(dest, ...args);
    },
    async openPullRequest(dest, ...args) {
      return providerFor(dest).openPullRequest(dest, ...args);
    },
    async push(dest, ...args) {
      return providerFor(dest).push(dest, ...args);
    },
    async mergePullRequest(dest, ...args) {
      await providerFor(dest).mergePullRequest(dest, ...args);
    },
  };
  const git: TaskPublishGit = {
    ...a.git,
    async export(state, ...args) {
      return (state.taskId === b.taskId ? b.git : a.git).export(state, ...args);
    },
    async rebase(state, ...args) {
      return (state.taskId === b.taskId ? b.git : a.git).rebase(state, ...args);
    },
  };
  a.ready();
  b.ready(main, newMain);
  const publisher = a.publisher(undefined, git, true, undefined, provider);
  await publisher.tick();
  b.action("approve", undefined, "squash");
  a.action("approve", undefined, "squash");
  b.crashAfter("merge-before-effect");
  await assert.rejects(publisher.tick(), /simulated crash/);
  bUnreadable = true;
  const restarted = a.publisher(undefined, git, true, undefined, provider);
  await restarted.tick();
  assert.equal(b.mergeCalls.length, 1);
  assert.deepEqual(a.mergeCalls, []);
  assert.equal(a.stage().stage, "merge-queue");
  a.advanceClock(15_000);
  bUnreadable = false;
  // Let B's terminal reread see its merge commit while A still sees stale main.
  provider.mergePullRequest = async (dest, ...args) => {
    await providerFor(dest).mergePullRequest(dest, ...args);
    observedMain = mergedHead;
  };
  const remoteHead = provider.remoteHead;
  provider.remoteHead = async (dest) => {
    const head = await remoteHead(dest);
    if (head === mergedHead && dest.branch === dest.base) {
      observedMain = main;
    }
    return head;
  };
  await restarted.tick();
  assert.equal(b.stage().stage, "done");
  assert.equal(b.mergeCalls.length, 2);
  assert.deepEqual(a.mergeCalls, []);
  await restarted.tick();
  assert.equal(a.stage().stage, "merge-queue");
  assert.deepEqual(a.mergeCalls, []);
  observedMain = mergedHead;
  a.main(mergedHead);
  a.advanceClock(61_000);
  await restarted.tick();
  assert.partialDeepStrictEqual(a.stage(), {
    stage: "check",
    baseMainCommit: mergedHead,
    holdReason: null,
  });
  assert.deepEqual(a.mergeCalls, []);
});

for (const failure of [
  "publish-merge-head-changed",
  "publish-merge-base-moved",
] as const) {
  test(`a ${failure} response prompts a fresh read before any resend`, async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher();
    await publisher.tick();
    f.action("approve", undefined, "squash");
    let attempts = 0;
    f.provider.mergePullRequest = async () => {
      attempts++;
      if (failure === "publish-merge-head-changed") {
        f.remote(newMain);
        f.prState({ head: newMain });
      } else {
        f.main(newMain);
      }
      throw new PublishError(failure);
    };
    await publisher.tick();
    assert.equal(attempts, 1);
    assert.equal(f.stage().holdReason, null);
    f.advanceClock(61_000);
    await publisher.tick();
    assert.equal(attempts, 1);
    if (failure === "publish-merge-head-changed")
      assert.equal(f.stage().holdReason, "foreign-head");
    else
      assert.partialDeepStrictEqual(f.stage(), {
        stage: "check",
        baseMainCommit: newMain,
        holdReason: null,
      });
  });
}

test("a successful send with an open PR is polled until the merge is observed", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  let sends = 0;
  f.provider.mergePullRequest = async () => {
    sends++;
  };
  await publisher.tick();
  assert.equal(f.stage().stage, "merge-queue");
  assert.partialDeepStrictEqual(
    mergeAudit(f.events(), "task.publish-result")[0],
    {
      state: "accepted",
      accepted: true,
    },
  );
  f.advanceClock(61_000);
  await publisher.tick();
  assert.equal(sends, 1);
  f.merge();
  f.advanceClock(61_000);
  await publisher.tick();
  assert.equal(f.stage().stage, "done");
  assert.equal(sends, 1);
});

test("host rechecks main if it advances during the remote enforcement lookup", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  f.provider.baseEnforcement = async () => {
    f.main(newMain);
    return "unknown";
  };
  await publisher.tick();
  assert.deepEqual(f.mergeCalls, []);
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "check",
    baseMainCommit: newMain,
  });
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
    { matched: false, reason: "base-moved" },
  );
});

test("reconciliation keeps the intent head separate from an unbound remote merge", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  f.crashAfter("merge-before-effect");
  await assert.rejects(publisher.tick(), /simulated crash/);
  const [intent] = mergeAudit(f.events(), "task.publish-authorized");
  f.merge({ head: newMain });
  using reopened = openTestStore(f.filename);
  await f.publisher(reopened.store).tick();
  assert.equal(reopened.store.v2Task(f.taskId)?.holdReason, "merged-unbound");
  assert.partialDeepStrictEqual(
    mergeAudit(f.events(reopened.store), "task.publish-result")[0],
    {
      operationId: intent?.operationId,
      head: candidate,
      remoteHead: newMain,
      intentMatched: false,
    },
  );
  assert.equal(
    reopened.store.v2TaskOperatorView(f.taskId)?.mergedObservation?.head,
    newMain,
  );
  assert.equal(f.mergeCalls.length, 1);
});

for (const accepted of [false, true]) {
  test(
    accepted
      ? "an accepted intent fences a sibling through a human hold and resume"
      : "a rejected sibling releases its fence so the next approved Task can merge",
    async () => {
      using db = orchestratorFixture("task-publish-siblings2-");
      using active = openTestStore(db.filename, undefined, {
        maxActiveTasksPerGoal: 2,
      });
      const a = fixture({ db: { ...db, store: active.store } });
      a.store.setProjectDefaults({ "task-registration": "human" }, operator);
      const proposal = a.store.proposeTask(
        { ...a.store.getTask(a.taskId)!.content, title: "Write another guide" },
        { kind: "host" },
      );
      a.store.decide(proposal.id, {
        decision: "approve",
        answerer: human,
        digest: proposal.digest,
      });
      const other = a.store
        .listTasks(a.goalId)
        .find(({ id }) => id !== a.taskId);
      assert.ok(other);
      const b = fixture({ db: a, goalId: a.goalId, taskId: other.id });
      const bBranch = `ab/${other.ref.toLowerCase()}-${b.taskId.slice(0, 8)}`;
      const providerFor = (dest: PublishDestination) =>
        dest.branch === bBranch ? b.provider : a.provider;
      let aSends = 0;
      let mainSeen = main;
      const provider: PublishProvider = {
        ...a.provider,
        async remoteHead(dest) {
          return dest.branch === dest.base
            ? mainSeen
            : providerFor(dest).remoteHead(dest);
        },
        async findPullRequest(dest, ...args) {
          return providerFor(dest).findPullRequest(dest, ...args);
        },
        async findOpenBranchPullRequest(dest) {
          return providerFor(dest).findOpenBranchPullRequest(dest);
        },
        async readPullRequest(dest, ...args) {
          return providerFor(dest).readPullRequest(dest, ...args);
        },
        async openPullRequest(dest, ...args) {
          return providerFor(dest).openPullRequest(dest, ...args);
        },
        async push(dest, ...args) {
          return providerFor(dest).push(dest, ...args);
        },
        async mergePullRequest(dest, ...args) {
          if (providerFor(dest) === a.provider) {
            aSends++;
            if (accepted) return;
            throw new PublishError("publish-merge-failed");
          }
          await providerFor(dest).mergePullRequest(dest, ...args);
          mainSeen = mergedHead;
        },
      };
      const git: TaskPublishGit = {
        ...a.git,
        async export(state, ...args) {
          return (state.taskId === b.taskId ? b.git : a.git).export(
            state,
            ...args,
          );
        },
        async rebase(state, ...args) {
          return (state.taskId === b.taskId ? b.git : a.git).rebase(
            state,
            ...args,
          );
        },
      };
      a.ready();
      b.ready(main, newMain);
      const publisher = a.publisher(
        undefined,
        git,
        true,
        20 * 60_000,
        provider,
      );
      await publisher.tick();
      a.action("approve", undefined, "squash");
      b.action("approve", undefined, "squash");
      await publisher.tick();
      const bView = () => b.store.v2TaskOperatorView(b.taskId);
      assert.partialDeepStrictEqual(bView()?.wait, {
        waitingFor: "merge-fence",
      });
      assert.ok(bView()?.wait && "deadline" in bView()!.wait!);
      assert.deepEqual(b.mergeCalls, []);

      if (accepted) {
        a.advanceClock(11 * 60_000);
        await publisher.tick();
        assert.equal(a.stage().holdReason, "merge-unconfirmed");
        assert.equal(aSends, 1);
        assert.deepEqual(b.mergeCalls, []);
        assert.equal(bView()?.wait?.waitingFor, "merge-fence");
        assert.throws(() => a.authorizeMerge("merge"), {
          code: "merge-in-flight",
        });
        a.action("resume");
        a.advanceClock(-11 * 60_000); // Align publisher time with the operator audit clock.
        await publisher.tick();
        assert.equal(a.stage().holdReason, null);
        assert.deepEqual(b.mergeCalls, []);
        a.advanceClock(21 * 60_000);
        await publisher.tick();
        assert.equal(b.stage().holdReason, "merge-blocked");
        assert.equal(aSends, 1);
        assert.ok(
          !mergeAudit(a.events(), "task.publish-result").some(
            ({ state }) => state === "abandoned",
          ),
        );
        a.action("withdraw");
        // Once GitHub confirms closure, the accepted intent can be resolved.
        a.prState({ state: "closed" });
        b.action("resume");
        await publisher.tick();
        assert.equal(a.stage().stage, "withdrawn");
        assert.equal(b.stage().stage, "done");
      } else {
        for (let i = 0; i < 4; i++) {
          a.advanceClock(61_000);
          await publisher.tick();
        }
        assert.equal(aSends, 3);
        assert.equal(a.stage().holdReason, "merge-rejected");
        assert.equal(b.stage().stage, "done");
        assert.partialDeepStrictEqual(
          mergeAudit(a.events(), "task.publish-result")[0],
          {
            state: "open",
            accepted: false,
            reason: "not-merged",
          },
        );
      }
      assert.equal(b.mergeCalls.length, 1);
      assert.equal(
        b
          .events()
          .filter(
            ({ kind, data }) =>
              kind === "task.merge-precheck" &&
              (data as { reason?: string }).reason === "merge-fence",
          ).length,
        1,
      );
    },
  );
}

function unknownOutcomeFixture() {
  const f = fixture();
  f.ready();
  return f;
}

async function crashWithForeignIntent(f: ReturnType<typeof fixture>) {
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  f.crashAfter("merge-before-effect");
  await assert.rejects(publisher.tick(), /simulated crash/);
  const prior = f
    .events()
    .find(
      ({ kind, data }) =>
        kind === "task.publish-authorized" &&
        (data as { step?: string }).step === "merge",
    )!.data as { destination: PublishDestination };
  // An intent from an earlier tuple whose outcome is unknown.
  f.store.workflowWrite((_db, audit) => {
    audit.append("task.publish-authorized", "task", f.taskId, {
      ...prior,
      operationId: digest,
      head: newMain,
      base: mergedHead,
    });
  });
  return { publisher, destination: prior.destination };
}

for (const reason of ["operator-withdraw", "pr-closed"] as const) {
  test(`${reason} atomically abandons unresolved intents from every tuple`, async () => {
    using f = unknownOutcomeFixture();
    const { publisher } = await crashWithForeignIntent(f);
    if (reason === "operator-withdraw") f.action("withdraw");
    else f.prState({ state: "closed" });
    await publisher.tick();
    const results = mergeAudit(f.events(), "task.publish-result");
    assert.equal(results.length, 2);
    for (const result of results)
      assert.partialDeepStrictEqual(result, { state: "abandoned", reason });
    assert.deepEqual(
      new Set(results.map(({ operationId }) => operationId)),
      new Set(
        mergeAudit(f.events(), "task.publish-authorized").map(
          ({ operationId }) => operationId,
        ),
      ),
    );
    assert.equal(f.mergeCalls.length, 1);
  });
}

test("Workplace admission holds new publication while a prior push is reconciled", async () => {
  using f = unknownOutcomeFixture();
  let open = true;
  const publisher = new TaskPublisher({
    store: f.store,
    provider: f.provider,
    git: f.git,
    directory: f.root,
    config: { enabled: true },
    canStart: () => open,
  });
  f.crashAfter("push");
  await assert.rejects(publisher.tick(), /simulated crash/);
  assert.equal(publisher.unresolvedForUpdate().length, 1);
  const changes = f.mutations.length;
  const task = f.stage();
  open = false;
  await publisher.tick();
  assert.equal(publisher.unresolvedForUpdate().length, 0);
  assert.equal(f.mutations.length, changes);
  assert.deepEqual(f.stage(), task);
  const event = f
    .events()
    .find(({ kind }) => kind === "workplace.publish-reconciled");
  assert.partialDeepStrictEqual(event?.data, { step: "push", reflected: true });
  open = true;
  await publisher.tick();
  assert.ok(f.pr());
});

test("Workplace shows the Task, publish operation, and reason an outcome cannot be read", async () => {
  using f = unknownOutcomeFixture();
  let open = true;
  let destinationChanged = false;
  const publisher = new TaskPublisher({
    store: f.store,
    git: f.git,
    directory: f.root,
    config: { enabled: true },
    canStart: () => open,
    provider: {
      ...f.provider,
      async repository(remote) {
        if (destinationChanged) return "fixture/different";
        if (!open) throw new Error("Private subprocess output");
        return f.provider.repository(remote);
      },
    },
  });
  f.crashAfter("push");
  await assert.rejects(publisher.tick(), /simulated crash/);
  const ref = f.store.getTask(f.taskId)!.ref;
  open = false;
  await publisher.tick();
  assert.deepEqual(publisher.unresolvedForUpdate(), [
    `Task ${ref} の push（公開先の状態を読み取れません）`,
  ]);
  destinationChanged = true;
  await publisher.tick();
  assert.deepEqual(publisher.unresolvedForUpdate(), [
    `Task ${ref} の push（公開先のリポジトリが変わっています）`,
  ]);
});

test("Workplace identifies the unresolved PR operation after its base changes", async () => {
  using f = unknownOutcomeFixture();
  let open = true;
  const publisher = new TaskPublisher({
    store: f.store,
    provider: f.provider,
    git: f.git,
    directory: f.root,
    config: { enabled: true },
    canStart: () => open,
  });
  f.crashAfter("create-pr");
  await assert.rejects(publisher.tick(), /simulated crash/);
  f.prState({ baseChanged: true });
  open = false;
  await publisher.tick();
  const ref = f.store.getTask(f.taskId)!.ref;
  assert.deepEqual(publisher.unresolvedForUpdate(), [
    `Task ${ref} の PR 作成（PR のマージ先が変わっています）`,
  ]);
});

test("closing admission during publication preparation fences the remote write", async () => {
  using f = unknownOutcomeFixture();
  let open = true;
  const publisher = new TaskPublisher({
    store: f.store,
    provider: f.provider,
    directory: f.root,
    config: { enabled: true },
    canStart: () => open,
    git: {
      ...f.git,
      async export(...args) {
        await f.git.export(...args);
        open = false;
      },
    },
  });
  const task = f.stage();
  await publisher.tick();
  assert.equal(f.branchHead(), null);
  assert.equal(f.pr(), null);
  assert.deepEqual(f.stage(), task);
  assert.equal(publisher.unresolvedForUpdate().length, 0);
});

test("an unknown merge outcome settles after the deadline when main moved externally, then rebases", async () => {
  using f = unknownOutcomeFixture();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  // The host crashes after the intent and before GitHub merges anything.
  f.crashAfter("merge-before-effect");
  await assert.rejects(publisher.tick(), /simulated crash/);
  const [intent] = mergeAudit(
    f.events(),
    "task.publish-authorized",
  ) as unknown as { destination: PublishDestination }[];
  assert.ok(intent);
  f.main(newMain);
  const restarted = f.publisher();
  for (let i = 0; i < 3; i++) {
    await restarted.tick();
    f.advanceClock(3 * 60_000);
  }
  // Before the deadline the outcome stays unknown: no rebase, base fenced.
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "merge-queue",
    holdReason: null,
    baseMainCommit: main,
  });
  assert.deepEqual(mergeAudit(f.events(), "task.publish-result"), []);
  assert.ok(
    f.store.workflowRead((db) => v2BaseFenced(db, intent.destination, main)),
  );
  f.advanceClock(2 * 60_000);
  await restarted.tick();
  assert.partialDeepStrictEqual(
    mergeAudit(f.events(), "task.publish-result")[0],
    {
      state: "open",
      accepted: false,
      reason: "not-merged-after-deadline",
      main: newMain,
    },
  );
  assert.ok(
    (mergeAudit(f.events(), "task.publish-result")[0] as { readAt?: string })
      .readAt,
  );
  assert.ok(
    !f.store.workflowRead((db) => v2BaseFenced(db, intent.destination, main)),
  );
  // The normal flow resumes: the candidate is rebased onto the moved main
  // and goes back through Check.
  assert.notEqual(f.stage().stage, "merge-queue");
  assert.equal(f.stage().baseMainCommit, newMain);
  assert.equal(f.mergeCalls.length, 1);
});

test("an unknown merge outcome is not settled by the deadline when merge queue membership is unknown", async () => {
  using f = unknownOutcomeFixture();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  f.crashAfter("merge-before-effect");
  await assert.rejects(publisher.tick(), /simulated crash/);
  f.main(newMain);
  f.prState({ remoteMergeQueueUnknown: true });
  const restarted = f.publisher();
  await restarted.tick();
  assert.equal(f.stage().holdReason, null);
  f.advanceClock(11 * 60_000);
  await restarted.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "merge-queue",
    holdReason: "merge-unconfirmed",
    baseMainCommit: main,
  });
  assert.deepEqual(mergeAudit(f.events(), "task.publish-result"), []);
  assert.equal(f.mergeCalls.length, 1);
});

test("an unknown merge outcome on a foreign PR head settles immediately as not merged", async () => {
  using f = unknownOutcomeFixture();
  await crashWithForeignIntent(f);
  await f.publisher().tick();
  const results = mergeAudit(f.events(), "task.publish-result");
  assert.ok(
    results.some(
      (result) =>
        result.operationId === digest &&
        result.state === "open" &&
        result.reason === "not-merged-head-changed",
    ),
  );
  assert.equal(f.stage().stage, "done");
  assert.equal(f.mergeCalls.length, 2);
});

test("a transient input read failure preserves the approval and tuple for resume", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  const before = f.stage();
  f.store.configureV2Checks({
    gitDir: f.root,
    readLocal: () => ({}),
  });
  await publisher.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: before.stage,
    journalAttempt: before.journalAttempt,
    checkDigest: before.checkDigest,
    holdReason: "approval-inputs-unavailable",
  });
  assert.ok(
    !f.events().some(({ kind }) => kind === "task.approval-invalidated"),
  );
  assert.deepEqual(f.mergeCalls, []);
  // Reopen with the original check-version reader once the transient failure clears.
  using reopened = openTestStore(f.filename);
  const recovered = f.publisher(reopened.store);
  reopened.store.resumeV2Task(
    f.taskId,
    reopened.store.v2Task(f.taskId)!.revision,
    "operator-ui",
  );
  await recovered.tick();
  assert.equal(reopened.store.v2Task(f.taskId)?.stage, "done");
});

for (const related of [false, true]) {
  test(
    `merge queue human decision survives Workplace restart and ${related ? "related" : "unrelated"} main movement`,
    { timeout: 15_000 },
    async () => {
      using f = fixture();
      const checkout = gitCheckout(f.root);
      mkdirSync(join(checkout.checkout, "docs"));
      checkout.write("docs/guide.md", "old\n");
      checkout.write("test", "original check input\n");
      const base = checkout.commit("docs: initialize");
      checkout.git("switch", "--quiet", "-c", "work");
      checkout.write("docs/guide.md", "new\n");
      const head = checkout.commit(subject);
      checkout.git("switch", "--quiet", "main");
      const repository = await ensurePrivateRepository(f.root);
      await importGoalBase(checkout.checkout, repository, head);
      const local = localGit(f.root, taskBranch(f.taskId));
      await local.initializePrivateBranch(base, f.taskId);
      await local.pinTaskCandidate(f.taskId, base, head);
      const adapter = taskPublishGit(f.root, checkout.checkout);
      f.git.repository = async () => repository;
      f.git.rebase = adapter.rebase;
      f.main(base);
      const runs: string[] = [];
      startTestScheduler(f.store);
      const conductor = reviewConductor(f, runs, base, head, repository);
      const publisher = f.publisher();
      for (const stage of ["implement", "check", "ai-review", "human-review"]) {
        await conductor.tick();
        assert.equal(f.stage().stage, stage);
      }
      await publisher.tick();
      f.action("approve");
      const approval = f
        .events()
        .find(({ kind }) => kind === "task.operator-action");
      assert.ok(approval);
      await publisher.tick();
      const before = f.stage();
      assert.equal(before.stage, "merge-queue");
      const pending = (store: typeof f.store) => {
        const source = { store, target: "test" };
        const item = operatorInbox(store, projectInbox(source)).find(
          ({ subject }) => subject.taskId === f.taskId,
        );
        assert.ok(item);
        assert.equal(operatorNow(source).yourTurn.count, 1);
        return item;
      };
      const decision = pending(f.store);
      assert.equal(decision.kind, "task-v2-merge");
      checkout.write(related ? "test" : "docs/another.md", "advanced main\n");
      const onto = checkout.commit("docs: advance main");
      await importGoalBase(checkout.checkout, repository, onto);
      f.main(onto);

      await conductor.stop();
      using reopened = await reopenAfterSchedulerStop(f);
      const { store } = reopened;
      const stage = () => store.knownV2Task(f.taskId)!;
      f.observeAuditFrom(store);
      const restarted = reviewConductor(
        { ...f, store, stage },
        runs,
        base,
        head,
        repository,
      );
      const restartedPublisher = f.publisher(store);
      assert.deepEqual(stage(), before);
      assert.deepEqual(pending(store), decision);
      await restartedPublisher.tick();
      assert.partialDeepStrictEqual(stage(), {
        stage: "check",
        baseMainCommit: onto,
        holdReason: null,
      });
      await restarted.tick();
      assert.partialDeepStrictEqual(stage(), {
        stage: "ai-review",
        holdReason: null,
      });
      await restarted.tick();
      await restartedPublisher.tick();
      await restartedPublisher.tick();
      assert.deepEqual(f.mergeCalls, []);
      const view = store.v2TaskOperatorView(f.taskId)!;
      const item = pending(store);
      assert.equal(item.kind, related ? "task-v2-review" : "task-v2-merge");
      if (related) {
        assert.equal(view.wait?.waitingFor, "human-review");
        assert.partialDeepStrictEqual(view.reviewTier, {
          tier: "human",
          reasons: [
            "project-human-only",
            "goal-auto-merge-off",
            "human-approval-not-carried",
          ],
        });
        assert.ok(
          !f.events(store).some(({ kind }) => kind === "task.approval-carried"),
        );
        const response = await taskReviewAction(
          store,
          {
            id: f.taskId,
            revision: view.revision,
            action: "approve",
          },
          "operator-ui",
        );
        assert.ok("result" in response, JSON.stringify(response));
        await restartedPublisher.tick();
      } else {
        assert.equal(view.merge?.approvalCarriedFrom, approval.id);
      }
      assert.equal(pending(store).kind, "task-v2-merge");
      const merge = store.v2TaskOperatorView(f.taskId)!;
      store.operatorV2TaskMerge(
        f.taskId,
        merge.revision,
        "squash",
        "operator-ui",
        merge.merge?.reviewDigest,
      );
      await restartedPublisher.tick();
      assert.equal(stage().stage, "done");
      assert.deepEqual(f.mergeCalls, [
        { number: 7, method: "squash", head: merge.candidateCommit },
      ]);
    },
  );
}

test("inbox merge actions skip the review paths read while task details include it", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve");
  await publisher.tick();
  let reviewReads = 0;
  f.store.configureHumanReview(() => {
    reviewReads++;
    return ["docs/guide.md"];
  });
  const inbox = operatorInbox(
    f.store,
    projectInbox({ store: f.store, target: "test" }),
  );
  assert.partialDeepStrictEqual(
    inbox.find(({ kind }) => kind === "task-v2-merge"),
    {
      taskMerge: { actions: { squash: true, merge: true } },
    },
  );
  assert.equal(reviewReads, 0);
  assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId)?.merge, {
    humanReviewPaths: ["docs/guide.md"],
  });
  assert.equal(reviewReads, 1);
});

test("operator inbox matches uncached Task views and reads shared merge inputs once per request", () => {
  using f = fixture();
  const other = fixture({ db: f });
  const tasks = [f, other, registerHumanTask(f), registerHumanTask(other)];
  for (const [index, task] of tasks.entries()) {
    task.ready();
    const number = index + 10;
    f.store.transitionV2Task(task.taskId, task.stage().revision, {
      stage: "human-review",
      reason: "publish-ready",
      prNumber: number,
    });
    f.store.workflowWrite((_db, audit) => {
      audit.append("task.publish-result", "task", task.taskId, {
        step: "create-pr",
        destination: { repository: "example/docs" },
        number,
      });
      audit.append("task.publish-ready", "task", task.taskId, {
        number,
        base: main,
        head: candidate,
        journalAttempt: task.stage().journalAttempt,
        checkVersion,
      });
    });
    if (index < 2) {
      task.action("approve");
      const approval = task
        .events()
        .find(({ kind }) => kind === "task.operator-action")!;
      f.store.workflowWrite((_db, audit) =>
        audit.append("task.merge-ready", "task", task.taskId, {
          approvalId: approval.id,
        }),
      );
    }
  }
  const source = { store: f.store, target: "test" };
  const uncached = operatorInbox(f.store, projectInbox(source));
  for (const [index, task] of tasks.entries()) {
    const view = f.store.v2TaskOperatorView(task.taskId, {
      includeMergeReview: false,
    })!;
    assert.equal(
      view.wait?.waitingFor,
      index < 2 ? "human-merge" : "human-review",
    );
    assert.partialDeepStrictEqual(
      uncached.find(({ subject }) => subject.taskId === task.taskId),
      {
        weight: "action",
        prUrl: `https://github.com/example/docs/pull/${10 + index}`,
        ...(index < 2 && {
          taskMerge: { revision: view.revision, actions: view.merge?.actions },
        }),
      },
    );
  }
  assert.equal(
    uncached.filter(({ kind }) => kind === "task-v2-review").length,
    2,
  );
  assert.equal(
    uncached.filter(({ kind }) => kind === "task-v2-merge").length,
    2,
  );

  const reads = { tier: 0, paths: 0, checks: 0 };
  let version = checkVersion;
  f.store.configureV2MergeVersions(
    () => {
      reads.checks++;
      return { checkVersion: version };
    },
    () => {
      reads.tier++;
      return undefined;
    },
  );
  f.store.configureHumanReview(
    Object.assign(() => [], {
      privatePatterns: () => {
        reads.paths++;
        return [];
      },
    }),
  );
  assert.equal(
    JSON.stringify(projectOperatorInbox(source)),
    JSON.stringify(uncached),
  );
  assert.deepEqual(reads, { tier: 1, paths: 1, checks: 1 });
  version = digest;
  assert.ok(
    projectOperatorInbox(source).every(({ kind }) => kind !== "task-v2-merge"),
  );
  assert.deepEqual(reads, { tier: 2, paths: 2, checks: 2 });
});

test("operator-ui merge actions require the review digest from the rendered Task", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  const { revision, merge } = f.store.v2TaskOperatorView(f.taskId)!;
  const reviewDigest = merge!.reviewDigest!;
  const approval = {
    id: f.taskId,
    revision,
    action: "approve",
    merge: "merge",
  };
  assert.partialDeepStrictEqual(
    await taskReviewAction(f.store, approval, "operator-ui"),
    {
      error: { code: "invalid-params" },
    },
  );
  assert.partialDeepStrictEqual(
    await taskReviewAction(
      f.store,
      { ...approval, reviewDigest: digest },
      "operator-ui",
    ),
    {
      error: { code: "confirmation-mismatch" },
    },
  );
  assert.equal(f.stage().revision, revision);
  assert.ok(
    "result" in
      (await taskReviewAction(
        f.store,
        { ...approval, reviewDigest },
        "operator-ui",
      )),
  );
  const params = {
    id: f.taskId,
    revision: f.stage().revision,
    method: "squash",
  };
  assert.partialDeepStrictEqual(
    taskMergeAction(f.store, { ...params, reviewDigest: "bad" }, "operator-ui"),
    {
      error: { code: "invalid-params" },
    },
  );
  assert.partialDeepStrictEqual(
    taskMergeAction(
      f.store,
      { ...params, reviewDigest: digest },
      "operator-ui",
    ),
    {
      error: { code: "confirmation-mismatch" },
    },
  );
  assert.ok(
    "result" in
      taskMergeAction(f.store, { ...params, reviewDigest }, "operator-ui"),
  );
  await publisher.tick();
  assert.deepEqual(
    f.mergeCalls.map(({ method }) => method),
    ["squash"],
  );
});

test("a latest approval from an untrusted origin cannot authorize a merge", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  const approval = f
    .events()
    .find(({ kind }) => kind === "task.operator-action");
  assert.ok(approval);
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.operator-action", "task", f.taskId, {
      ...(approval.data as object),
      origin: "concierge",
    }),
  );
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.merge?.authorized, false);
  await publisher.tick();
  assert.deepEqual(f.mergeCalls, []);
});

for (const [label, update, changed] of [
  ["base", "json_set(data, '$.base', printf('%040d', 9))", "base"],
  ["head", "json_set(data, '$.head', printf('%040d', 9))", "head"],
  [
    "Check version",
    "json_set(data, '$.checkVersion', 'stale')",
    "checkVersion",
  ],
  ["decision shape", "json_set(data, '$.answerer', json('[]'))", "decision"],
  ["missing approval", "json_remove(data, '$.action')", "base"],
] as const) {
  test(`merge approval rejects a saved ${label} and audits the affected Task`, async () => {
    using f = fixture();
    await prepareMergeWait(f);
    f.authorizeMerge();
    const approval = f
      .events()
      .find(({ kind }) => kind === "task.operator-action")!;
    f.store.workflowRead((db) => {
      db.exec("DROP TRIGGER events_no_update");
      db.query(`UPDATE events SET data = ${update} WHERE id = ?`).run(
        approval.id,
      );
    });
    const before = f.stage();
    assert.throws(
      () =>
        f.store.operatorV2TaskMerge(
          f.taskId,
          before.revision,
          "squash",
          "operator-ui",
        ),
      { code: "invalid-transition" },
    );
    assert.deepEqual(f.stage(), before);
    assert.partialDeepStrictEqual(
      f.events().find(({ kind }) => kind === "task.hold-command-rejected")
        ?.data,
      {
        revision: before.revision,
        request: { actor: "operator", route: "merge" },
      },
    );
    await f.publisher().tick();
    assert.deepEqual(f.mergeCalls, []);
    assert.notEqual(f.stage().stage, "merge-queue");
    const invalidated = f
      .events()
      .find(({ kind }) => kind === "task.approval-invalidated");
    assert.ok(
      (invalidated?.data as { changed: string[] })?.changed.includes(changed),
    );
    const sibling = registerHumanTask(f);
    sibling.ready();
    assert.equal(sibling.stage().stage, "human-review");
  });
}

for (const auditFails of [false, true]) {
  test(`merge approval rejects a corrupted binding during the final precheck (audit fails ${auditFails})`, async () => {
    using f = fixture();
    await prepareMergeWait(f);
    f.authorizeMerge();
    const approval = f
      .events()
      .find(({ kind }) => kind === "task.operator-action")!;
    f.provider.baseEnforcement = async () => {
      f.store.workflowRead((db) => {
        db.exec("DROP TRIGGER events_no_update");
        db.query(
          "UPDATE events SET data = json_remove(data, '$.head') WHERE id = ?",
        ).run(approval.id);
        if (auditFails)
          db.exec(`CREATE TEMP TRIGGER reject_precheck BEFORE INSERT ON events
            WHEN NEW.kind = 'task.merge-precheck'
            BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`);
      });
      return "strict";
    };
    const cycle = f.publisher().tick();
    if (auditFails) await assert.rejects(cycle, { code: "write-failed" });
    else {
      await cycle;
      assert.partialDeepStrictEqual(
        f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
        { matched: false, reason: "approval-or-authorization-changed" },
      );
    }
    assert.deepEqual(f.mergeCalls, []);
    assert.equal(f.stage().stage, "merge-queue");
    assert.ok(
      !f
        .events()
        .some(
          ({ kind, data }) =>
            kind === "task.publish-authorized" &&
            (data as { step: string }).step === "merge",
        ),
    );
  });
}

test("resume after a rejected method waits for a replacement authorization", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  const send = f.provider.mergePullRequest;
  f.provider.mergePullRequest = async () => {
    throw new PublishError("publish-merge-method-not-allowed");
  };
  await publisher.tick();
  assert.equal(f.stage().holdReason, "merge-method-not-allowed");
  assert.equal(
    mergeAudit(f.events(), "task.publish-result")[0]?.reason,
    "publish-merge-method-not-allowed",
  );
  f.action("resume");
  f.provider.mergePullRequest = send;
  await publisher.tick();
  assert.deepEqual(f.mergeCalls, []);
  assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
    merge: { actions: { merge: true } },
    wait: { waitingFor: "human-merge" },
  });
  f.authorizeMerge("merge");
  await publisher.tick();
  assert.equal(f.stage().stage, "done");
  assert.deepEqual(
    f.mergeCalls.map(({ method }) => method),
    ["merge"],
  );
});

test("the host records a revision change during its final precheck and sends only after a fresh cycle", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  f.provider.baseEnforcement = async () => {
    f.authorizeMerge("merge");
    return "strict";
  };
  await publisher.tick();
  assert.deepEqual(f.mergeCalls, []);
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.merge-precheck")?.data,
    { matched: false, reason: "task-or-host-state-changed" },
  );
  await publisher.tick();
  assert.deepEqual(
    f.mergeCalls.map(({ method }) => method),
    ["merge"],
  );
});

test(
  "wake calls during a running publisher cycle coalesce into one follow-up",
  { timeout: 5_000 },
  async () => {
    using f = fixture();
    f.ready();
    const publisher = f.publisher();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    let cycles = 0;
    const repository = f.provider.repository;
    f.provider.repository = async (...args) => {
      cycles++;
      if (cycles === 1) await first.promise;
      if (cycles === 2) second.resolve();
      return repository(...args);
    };
    publisher.start();
    try {
      assert.equal(cycles, 1);
      publisher.wake();
      publisher.wake();
      publisher.wake();
      first.resolve();
      await second.promise;
      await publisher.tick();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(cycles, 2);
    } finally {
      first.resolve();
      await publisher.stop();
    }
  },
);

test("a failed abandonment audit rolls back the merge-queue transition", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  f.crashAfter("merge-before-effect");
  await assert.rejects(publisher.tick(), /simulated crash/);
  const before = f.stage();
  f.store.workflowWrite((db) =>
    db
      .query(
        `
    CREATE TRIGGER refuse_abandonment BEFORE INSERT ON events
    WHEN NEW.kind = 'task.publish-result' AND json_extract(NEW.data, '$.state') = 'abandoned'
    BEGIN SELECT RAISE(ABORT, 'abandonment audit unavailable'); END
  `,
      )
      .run(),
  );
  f.prState({ state: "closed" });
  await assert.rejects(publisher.tick());
  assert.deepEqual(f.stage(), before);
  assert.deepEqual(mergeAudit(f.events(), "task.publish-result"), []);
});

test("GitHub acceptance is recorded even when the following detail read fails", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  f.action("approve", undefined, "squash");
  let sends = 0;
  let unreadable = false;
  const read = f.provider.readPullRequest;
  f.provider.mergePullRequest = async () => {
    sends++;
    unreadable = true;
  };
  f.provider.readPullRequest = async (...args) => {
    if (unreadable) throw new PublishError("publish-poll-failed");
    return read(...args);
  };
  await publisher.tick();
  assert.partialDeepStrictEqual(
    mergeAudit(f.events(), "task.publish-result")[0],
    {
      state: "accepted",
      accepted: true,
    },
  );
  unreadable = false;
  await f.publisher().tick();
  assert.equal(sends, 1);
  assert.equal(f.stage().stage, "merge-queue");
});

test("an unclassified send error after GitHub merged keeps the sibling fenced until the lagging PR read shows the merge", async () => {
  using db = orchestratorFixture("task-publish-unknown-outcome-");
  using active = openTestStore(db.filename, undefined, {
    maxActiveTasksPerGoal: 2,
  });
  const a = fixture({ db: { ...db, store: active.store } });
  a.store.setProjectDefaults({ "task-registration": "human" }, operator);
  const proposal = a.store.proposeTask(
    { ...a.store.getTask(a.taskId)!.content, title: "Write another guide" },
    { kind: "host" },
  );
  a.store.decide(proposal.id, {
    decision: "approve",
    answerer: human,
    digest: proposal.digest,
  });
  const other = a.store.listTasks(a.goalId).find(({ id }) => id !== a.taskId);
  assert.ok(other);
  const b = fixture({ db: a, goalId: a.goalId, taskId: other.id });
  const bBranch = `ab/${other.ref.toLowerCase()}-${b.taskId.slice(0, 8)}`;
  const providerFor = (dest: PublishDestination) =>
    dest.branch === bBranch ? b.provider : a.provider;
  let mainSeen = main;
  let lagging: PublishPullRequest | undefined;
  let aSends = 0;
  const provider: PublishProvider = {
    ...a.provider,
    async remoteHead(dest) {
      return dest.branch === dest.base
        ? mainSeen
        : providerFor(dest).remoteHead(dest);
    },
    async findPullRequest(dest, ...args) {
      return providerFor(dest).findPullRequest(dest, ...args);
    },
    async findOpenBranchPullRequest(dest) {
      return providerFor(dest).findOpenBranchPullRequest(dest);
    },
    async readPullRequest(dest, ...args) {
      if (providerFor(dest) === a.provider && lagging) return lagging;
      return providerFor(dest).readPullRequest(dest, ...args);
    },
    async openPullRequest(dest, ...args) {
      return providerFor(dest).openPullRequest(dest, ...args);
    },
    async push(dest, ...args) {
      return providerFor(dest).push(dest, ...args);
    },
    // Only B may rebase here; an A rebase would fail B's step check.
    async ensureReviewBase(dest, ...args) {
      return b.provider.ensureReviewBase(dest, ...args);
    },
    async mergePullRequest(dest, ...args) {
      if (providerFor(dest) === a.provider) {
        aSends++;
        // GitHub merges, but the command reports an unclassified failure and
        // later PR reads still show the old open state.
        lagging = a.pr() ?? undefined;
        a.merge();
        b.main(mergedHead);
        mainSeen = mergedHead;
        throw new PublishError("publish-merge-failed");
      }
      await providerFor(dest).mergePullRequest(dest, ...args);
    },
  };
  const git: TaskPublishGit = {
    ...a.git,
    async export(state, ...args) {
      return (state.taskId === b.taskId ? b.git : a.git).export(state, ...args);
    },
    async rebase(state, ...args) {
      return (state.taskId === b.taskId ? b.git : a.git).rebase(state, ...args);
    },
  };
  a.ready();
  b.ready(main, newMain);
  const publisher = a.publisher(undefined, git, true, 20 * 60_000, provider);
  await publisher.tick();
  a.action("approve", undefined, "squash");
  b.action("approve", undefined, "squash");
  for (let i = 0; i < 4; i++) {
    await publisher.tick();
    a.advanceClock(61_000);
  }
  assert.equal(aSends, 1);
  assert.deepEqual(b.mergeCalls, []);
  // A's outcome stays unknown: no settlement, no rebase, and the base stays fenced.
  assert.deepEqual(mergeAudit(a.events(), "task.publish-result"), []);
  assert.equal(a.stage().baseMainCommit, main);
  const [intent] = mergeAudit(
    a.events(),
    "task.publish-authorized",
  ) as unknown as {
    destination: PublishDestination;
  }[];
  assert.ok(intent);
  assert.ok(
    a.store.workflowRead((db) =>
      v2BaseFenced(db, intent.destination, main, b.taskId),
    ),
  );
  // The read catches up before the deadline: the merge is observed, never
  // settled as not merged.
  lagging = undefined;
  await publisher.tick();
  assert.equal(a.stage().stage, "done");
  assert.ok(
    !mergeAudit(a.events(), "task.publish-result").some(({ reason }) =>
      reason?.startsWith("not-merged"),
    ),
  );
  assert.partialDeepStrictEqual(
    mergeAudit(a.events(), "task.publish-result")[0],
    { state: "merged" },
  );
  assert.equal(aSends, 1);
  assert.deepEqual(b.mergeCalls, []);
});

for (const restart of [false, true]) {
  test(`v2 Goal discard closes and cleans up a Task PR${restart ? " after restart" : ""}`, async () => {
    using f = fixture();
    f.ready();
    await f.publisher().tick();
    assert.equal(f.pr()?.state, "open");
    const goal = f.store.getGoal(f.goalId)!;
    const other = f.store.proposeTask(
      { ...f.store.getTask(f.taskId)!.content, title: "Previously merged" },
      { kind: "host" },
    );
    assert.equal(other.status, "registered");
    const done = f.store.transitionV2Task(other.taskId, 0, {
      stage: "done",
      reason: "pr-merged",
      baseMainCommit: main,
      candidateCommit: candidate,
    });

    assert.equal(
      f.store.discardV2Goal(goal.id, goal.ref, "operator-ui").status,
      "discarding",
    );
    assert.equal(f.stage().holdReason, "withdraw-pending");
    assert.equal(operatorGoal(f.store, goal.id)?.status, "discarding");
    assert.equal(operatorGoalList(f.store, "discarding")[0]?.id, goal.id);
    assert.equal(operatorGoalList(f.store, "active").length, 0);
    assert.throws(() => f.authorizeMerge(), { code: "goal-discarding" });

    if (restart) f.store.close();
    using reopened = restart ? openTestStore(f.filename) : undefined;
    const store = reopened?.store ?? f.store;
    f.observeAuditFrom(store);
    assert.equal(
      store.discardV2Goal(goal.id, goal.ref, "operator-ui").status,
      "discarding",
    );
    await f.publisher(store).tick();
    assert.equal(f.pr()?.state, "closed");
    assert.equal(f.branchDeletes.length, 1);
    for (const kind of ["task.publish-authorized", "task.publish-result"])
      assert.ok(
        store
          .listEvents({ subjectId: f.taskId, limit: 100 })
          .some(
            (event) =>
              event.kind === kind &&
              (event.data as { step?: string }).step === "close-pr" &&
              (event.data as { reason?: string }).reason === "goal-discard",
          ),
      );
    assert.equal(store.v2Task(f.taskId)?.stage, "withdrawn");
    assert.deepEqual(store.knownV2Task(other.taskId), done);
    assert.equal(operatorGoal(store, goal.id)?.discarded, true);
    assert.equal(store.getGoal(goal.id)?.status, "cancelled");
    assert.equal(
      store.discardV2Goal(goal.id, goal.ref, "operator-ui").status,
      "cancelled",
    );
    const events = store.listEvents({ subjectId: goal.id, limit: 100 });
    assert.deepEqual(
      events
        .filter(
          ({ kind }) =>
            kind === "goal.discard-authorized" || kind === "goal.status",
        )
        .map(({ kind, data }) => ({ kind, data }))
        .reverse(),
      [
        {
          kind: "goal.discard-authorized",
          data: {
            workflow: "v2",
            origin: { kind: "operator", channel: "operator-ui" },
            tasks: [f.taskId],
            deferred: [],
          },
        },
        {
          kind: "goal.status",
          data: {
            workflow: "v2",
            origin: { kind: "operator", channel: "operator-ui" },
            status: "cancelled",
            discarded: true,
          },
        },
      ],
    );
  });
}

for (const recovery of [false, true]) {
  test(`v2 Goal discard interrupts a leaked Check on a withdrawn Task${recovery ? " on the publisher cycle" : ""}`, async () => {
    using f = fixture();
    const goal = f.store.getGoal(f.goalId)!;
    const runId = f.store.beginCheckRun({
      taskId: f.taskId,
      name: "verification",
      location: "verification-vm",
      mode: "gate",
      point: "before-ai-review",
      commit: candidate,
    });
    f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage: "withdrawn",
      reason: "operator-withdraw",
    });

    if (recovery) {
      // Simulate an older store with a discard stuck behind the leaked Check.
      f.store.workflowWrite((_db, audit) =>
        audit.append("goal.discard-authorized", "goal", goal.id, {
          workflow: "v2",
          origin: { kind: "operator", channel: "operator-ui" },
          tasks: [],
          deferred: [],
        }),
      );
      await f.publisher().tick();
    } else {
      assert.equal(
        f.store.discardV2Goal(goal.id, goal.ref, "operator-ui").status,
        "cancelled",
      );
    }
    assert.equal(f.store.getGoal(goal.id)?.status, "cancelled");
    assert.equal(
      f.store.workflowWrite((db, audit) =>
        finishCheckRun(db, audit, { runId, status: "passed" }),
      ),
      false,
    );
    assert.partialDeepStrictEqual(
      f.events().find(({ kind }) => kind === "check.run-finished")?.data,
      { runId, status: "interrupted" },
    );
  });
}

test("reconcile interrupts an orphan Check and v2 Goal discard finalizes", async () => {
  using f = fixture();
  f.ready();
  const goal = f.store.getGoal(f.goalId)!;
  const runId = f.store.beginCheckRun({
    taskId: f.taskId,
    name: "fixture-check",
    location: "verification-vm",
    mode: "gate",
    point: "before-ai-review",
    commit: candidate,
  });
  const discard = () => f.store.discardV2Goal(goal.id, goal.ref, "operator-ui");
  assert.equal(discard().status, "discarding");
  const publisher = f.publisher();
  await publisher.tick();
  assert.equal(f.stage().holdReason, "withdraw-pending");
  assert.equal(discard().status, "discarding");
  const preview = f.store.reconciliationPreview();
  assert.deepEqual(preview, {
    sessions: [],
    executions: [],
    tasks: [],
    checkRuns: [runId],
  });
  const code = await runCli(
    ["--db", f.filename, "reconcile"],
    {
      stdin: process.stdin,
      stdout: { write() {} },
      stderr: { write: (message) => assert.fail(message) },
      isTTY: true,
      prompt: (message) => {
        assert.match(message, /Stop the launcher first/);
        return "reconcile 1";
      },
    },
    f.root,
  );
  assert.equal(code, 0);
  const finished = f
    .events()
    .filter(({ kind }) => kind === "check.run-finished");
  assert.ok(
    finished.some(
      ({ data }) =>
        (data as { runId: string; status: string }).runId === runId &&
        (data as { status: string }).status === "interrupted",
    ),
  );
  assert.equal(
    f.store.workflowWrite((db, audit) =>
      finishCheckRun(db, audit, { runId, status: "passed" }),
    ),
    false,
  );
  await publisher.tick();
  assert.equal(f.stage().stage, "withdrawn");
  assert.partialDeepStrictEqual(
    f.events().find(({ kind }) => kind === "task.stage-changed")?.data,
    { to: "withdrawn", reason: "goal-discard" },
  );
  assert.equal(f.store.getGoal(goal.id)?.status, "cancelled");
});

test("v2 Goal discard waits for a live Check execution across restart until reconciliation", async () => {
  using f = fixture();
  f.ready();
  const goal = f.store.getGoal(f.goalId)!;
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "check",
    reason: "fixture-verification",
  });
  const execution = f.store.createExecution({
    actor: "Reviewer",
    mode: "verification",
    requestedBy: { kind: "host" },
    taskId: f.taskId,
  });
  f.store.startExecution(execution.id);
  const runId = f.store.beginCheckRun({
    taskId: f.taskId,
    name: "fixture-check",
    location: "verification-vm",
    mode: "gate",
    point: "before-ai-review",
    commit: candidate,
  });
  f.store.discardV2Goal(goal.id, goal.ref, "operator-ui");
  f.store.close();

  using reopened = openTestStore(f.filename);
  const { store } = reopened;
  f.observeAuditFrom(store);
  const publisher = f.publisher(store);
  const status = () =>
    store.workflowRead((db) =>
      db.query("SELECT status FROM check_runs WHERE id = ?").get(runId),
    );
  await publisher.tick();
  assert.equal(store.v2Task(f.taskId)?.holdReason, "withdraw-pending");
  assert.deepEqual(status(), { status: "running" });
  const preview = store.reconciliationPreview();
  assert.deepEqual(preview.executions, [
    { id: execution.id, status: "running" },
  ]);
  store.reconcile(preview);
  assert.deepEqual(status(), { status: "interrupted" });
  await publisher.tick();
  assert.equal(store.v2Task(f.taskId)?.stage, "withdrawn");
  assert.equal(store.getGoal(goal.id)?.status, "cancelled");
});

for (const outcome of ["open", "closed", "merged"] as const) {
  test(`v2 Goal discard settles an authorized merge when the PR is ${outcome}`, async () => {
    using f = fixture();
    f.ready();
    await f.publisher().tick();
    f.action("approve", undefined, "squash");
    f.provider.mergePullRequest = async () => {
      const goal = f.store.getGoal(f.goalId)!;
      assert.equal(
        f.store.discardV2Goal(goal.id, goal.ref, "operator-ui").status,
        "discarding",
      );
      assert.equal(f.stage().holdReason, null);
      if (outcome === "merged") f.merge();
      if (outcome === "closed") f.prState({ state: "closed" });
      throw new PublishError("publish-merge-failed");
    };
    await f.publisher().tick();
    assert.partialDeepStrictEqual(
      f.store
        .listEvents({ subjectId: f.goalId, limit: 10 })
        .find(({ kind }) => kind === "goal.discard-authorized")?.data,
      { tasks: [], deferred: [f.taskId] },
    );
    await f.publisher().tick();
    await f.publisher().tick();
    assert.equal(f.stage().stage, outcome === "merged" ? "done" : "withdrawn");
    assert.equal(f.pr()?.state, outcome === "merged" ? "merged" : "closed");
    assert.equal(f.store.getGoal(f.goalId)?.status, "cancelled");
  });
}

test("v2 Goal discard observes a previously accepted merge", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.action("approve", undefined, "squash");
  f.provider.mergePullRequest = async () => {};
  await f.publisher().tick();
  assert.partialDeepStrictEqual(
    mergeAudit(f.events(), "task.publish-result")[0],
    {
      state: "accepted",
      accepted: true,
    },
  );
  const goal = f.store.getGoal(f.goalId)!;
  f.store.discardV2Goal(goal.id, goal.ref, "operator-ui");
  assert.equal(f.stage().holdReason, null);
  f.merge();
  await f.publisher().tick();
  assert.equal(f.stage().stage, "done");
  assert.equal(f.store.getGoal(goal.id)?.status, "cancelled");
});

test("v2 Goal discard keeps an unresolved merge fenced while the PR is remotely queued", async () => {
  using f = fixture();
  f.ready();
  await f.publisher().tick();
  f.action("approve", undefined, "squash");
  const goal = f.store.getGoal(f.goalId)!;
  f.provider.mergePullRequest = async () => {
    f.store.discardV2Goal(goal.id, goal.ref, "operator-ui");
    f.prState({ remoteMergeQueue: true });
    throw new PublishError("publish-merge-failed");
  };
  await f.publisher().tick();
  const observer = f.publisher();
  await observer.tick();
  assert.deepEqual(mergeAudit(f.events(), "task.publish-result"), []);
  assert.equal(f.pr()?.state, "open");
  f.merge({ remoteMergeQueue: false });
  await observer.tick();
  assert.equal(f.stage().stage, "done");
  assert.equal(f.store.getGoal(goal.id)?.status, "cancelled");
});

for (const action of ["close-as-withdrawn", "accept-merged"] as const) {
  test(`v2 Goal discard preserves merged-unbound for operator ${action}`, async () => {
    using f = fixture();
    f.ready();
    await f.publisher().tick();
    f.merge();
    await f.publisher().tick();
    const held = f.stage();
    assert.equal(held.holdReason, "merged-unbound");
    const goal = f.store.getGoal(f.goalId)!;
    assert.equal(
      f.store.discardV2Goal(goal.id, goal.ref, "operator-ui").status,
      "discarding",
    );
    assert.deepEqual(f.stage(), held);
    await f.publisher().tick();
    assert.deepEqual(f.stage(), held);
    f.action(action);
    assert.equal(
      f.stage().stage,
      action === "accept-merged" ? "done" : "withdrawn",
    );
    assert.equal(f.store.getGoal(goal.id)?.status, "cancelled");
  });
}

test("v2 Goal discard surfaces a publisher hold and an operator resume retries withdrawal", async () => {
  using f = fixture();
  f.ready();
  const publisher = f.publisher();
  await publisher.tick();
  const goal = f.store.getGoal(f.goalId)!;
  f.store.discardV2Goal(goal.id, goal.ref, "operator-ui");
  const inbox = () => projectInbox({ store: f.store, target: f.root });
  assert.ok(!inbox().some(({ subject }) => subject.taskId === f.taskId));
  f.prState({ head: newMain });
  f.remote(newMain);
  await publisher.tick();
  await publisher.tick();
  assert.equal(f.stage().holdReason, "foreign-head");
  assert.ok(inbox().some(({ subject }) => subject.taskId === f.taskId));
  assert.partialDeepStrictEqual(operatorGoal(f.store, goal.id), {
    status: "discarding",
    turn: { owner: "human" },
    nextAction: {
      kind: "discard-task-held",
      task: { id: f.taskId, holdReason: "foreign-head" },
    },
  });
  f.prState({ head: candidate });
  f.remote(candidate);
  f.action("resume");
  assert.equal(f.stage().holdReason, "withdraw-pending");
  await publisher.tick();
  assert.equal(f.store.getGoal(goal.id)?.status, "cancelled");
});
