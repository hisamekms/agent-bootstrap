import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import {
  EXECUTOR_REPORT_LIMIT_BYTES,
  VERIFICATION_NOTE_LIMIT_BYTES,
} from "../src/integration-journal.ts";
import { createCredentialScanner } from "../src/local-orchestrator/credential-scan.ts";
import { readTaskFailure } from "../src/local-orchestrator/host-api.ts";
import {
  conciergeInbox,
  projectInbox,
} from "../src/local-orchestrator/inbox.ts";
import {
  operatorAction,
  readOperatorGoal,
  readOperatorGoalList,
  readWorkplaceNow,
  screenOperatorReadReply,
} from "../src/local-orchestrator/operator-api.ts";
import {
  goalBranch,
  type GoalContent,
} from "../src/local-orchestrator/model.ts";
import {
  countYourTurn,
  environmentMissingReason,
  failureLabel,
  goalListGroup,
  verificationInfrastructureReason,
  workerNoChangesReason,
} from "../src/local-orchestrator/operator-attention.ts";
import {
  MAX_TASK_RETRIES,
  MAX_TASK_RETRY_OVERRIDES,
  OrchestratorStore,
} from "../src/local-orchestrator/store.ts";
import { rawAnswerLimit } from "../src/local-orchestrator/reviewer-answer.ts";
import {
  operatorGoal,
  operatorGoalList,
  operatorActivity,
  operatorNow,
  operatorProblems,
  operatorProposal,
  operatorTask,
  operatorTaskList,
  readOperatorProblems,
  readOperatorTask,
  readTaskVerificationNote,
  screenReviewFindings,
  type ReviewFindings,
} from "../src/local-orchestrator/operator-read.ts";
import { taskJournal } from "../src/local-orchestrator/tasks.ts";
import type { StallSettings } from "../src/local-orchestrator/stall-settings.ts";
import {
  orchestratorFixture,
  seedLegacyTaskText,
} from "./local-orchestrator-fixture.ts";
import { expireFirstScanTimer } from "./scan-timer.ts";
import { remoteGoalBranch } from "../src/publish/journal.ts";
import {
  isProposal,
  validRetryOffers,
  validTaskChanges,
} from "../src/operator-ui/web/protocol.ts";

const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (filename: string) => {
    exec(sql: string): unknown;
    query(sql: string): { run(...params: (string | null)[]): unknown };
    [Symbol.dispose](): void;
    close(): void;
  };
};

test("retry override is offered on all Workplace reads only while an override remains", async () => {
  using state = orchestratorFixture("lo-retry-offer-");
  const { store } = state;
  const { goalId, task } = setup(store);
  const id = task("Failed Task");
  const limit = MAX_TASK_RETRIES;
  const overrideLimit = MAX_TASK_RETRY_OVERRIDES;
  const offers = () => {
    const detail = operatorTask(store, id)!;
    const problem = operatorProblems(store).find(
      (row) => row.taskId === id && "canRetry" in row,
    );
    const list = operatorGoalList(store).find((goal) => goal.id === goalId);
    const goal = operatorGoal(store, goalId);
    return [
      detail.retryBeyondLimit,
      problem && "retryBeyondLimit" in problem
        ? problem.retryBeyondLimit
        : undefined,
      ...[list, goal].map((entry) =>
        entry?.nextAction?.kind === "failed"
          ? entry.nextAction.task?.retryBeyondLimit
          : undefined,
      ),
    ];
  };
  const fail = () => {
    assert.ok(store.claimTask(id));
    store.failTask(id, "verification-failed");
  };
  fail();
  assert.equal(operatorTask(store, id)?.canRetry, true);
  assert.deepEqual(offers(), Array(4).fill(undefined));
  for (let retries = 0; retries < limit; retries++) {
    store.retryTask(id, retries);
    fail();
  }
  const db = new Database(state.filename);
  try {
    db.exec(`
      INSERT INTO host_check_runs (proposal_id, task_id, retries, status, check_name, pid)
        SELECT proposal_id, id, ${limit}, 'interrupted', 'fixture', 123 FROM tasks;
    `);
    assert.equal(store.blockedHostCheck()?.status, "interrupted");
    assert.deepEqual(
      offers(),
      Array(4).fill({ limit, retries: limit, overrides: 0, overrideLimit }),
    );
    assert.throws(
      () =>
        store.retryTask(id, limit, "operator-ui", undefined, undefined, {
          confirm: `retry-beyond-limit ${id} ${limit}`,
        }),
      { code: "host-check-blocked" },
    );
    db.exec("UPDATE host_check_runs SET status = 'cleared'");
  } finally {
    db.close();
  }
  for (let overrides = 0; overrides < overrideLimit; overrides++) {
    const retries = limit + overrides;
    assert.equal(operatorTask(store, id)?.canRetry, false);
    assert.deepEqual(
      offers(),
      Array(4).fill({ limit, retries, overrides, overrideLimit }),
    );
    await store.retryTask(id, retries, "operator-ui", undefined, undefined, {
      confirm: `retry-beyond-limit ${id} ${retries}`,
    });
    assert.deepEqual(offers(), Array(4).fill(undefined));
    fail();
  }
  assert.deepEqual(offers(), Array(4).fill(undefined));
});

const goal = {
  title: "A Goal",
  description: "",
  acceptance: ["Pass"],
  scope: {
    paths: ["src/"],
    profiles: ["base"],
    actors: ["Executor"],
    maxTasks: 4,
    budgets: { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 },
  },
} satisfies GoalContent;
const host = { kind: "host" } as const;
const base = "a".repeat(40);

function verificationFixture(directory: string, taskId: string, retry = 0) {
  const root = join(directory, "integrations", taskId);
  mkdirSync(retry === 0 ? root : join(root, `retry-${retry}`), {
    recursive: true,
    mode: 0o700,
  });
  const journal = taskJournal(directory, taskId, retry);
  let count = 0;
  return async (
    round: number,
    review: "pass" | "revise" | "concern",
    note?: string,
    timedOut?: true,
  ) => {
    const candidate = round.toString(16).repeat(40);
    const digest = "d".repeat(64);
    const notes =
      note && (await journal.saveNote(note, VERIFICATION_NOTE_LIMIT_BYTES));
    await journal.append(count++, {
      kind: "verification.authorized",
      base,
      candidate,
      digest,
    });
    await journal.append(count++, {
      kind: "verification.finished",
      run: randomUUID(),
      digest,
      review,
      ...(timedOut && { failure: "timed-out" }),
      ...(notes && { notes, tailDigest: "e".repeat(64) }),
    });
  };
}

function setup(
  store: ReturnType<typeof orchestratorFixture>["store"],
  policies?: GoalContent["policies"],
  content: GoalContent = goal,
) {
  const approve = ({ id, digest }: { id: string; digest: string }) =>
    store.decide(id, {
      digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
  const goalId = approve(
    store.proposeGoal(
      { ...content, ...(policies && { policies }) },
      { kind: "operator" },
    ),
  ).goalId!;
  store.recordGoalCommit(goalId, base, "base");
  const task = (
    title: string,
    paths = ["src/a.ts"],
    dependsOn: string[] = [],
  ) => {
    const receipt = store.proposeTask(
      {
        title,
        goalId,
        description: "",
        acceptance: ["Pass"],
        actor: "Executor",
        profile: "base",
        paths,
        budgets: goal.scope.budgets,
        dependsOn,
      },
      host,
    );
    assert.ok("taskId" in receipt);
    return receipt.taskId;
  };
  return { approve, goalId, task };
}

const nowFixtureTime = (day: number, minute = 0) =>
  new Date(Date.UTC(2026, 9, day, 12, minute)).toISOString();

test("Workplace offers legacy actions only for v1 tasks in a mixed store", async () => {
  using fixture = orchestratorFixture("lo-read-mixed-workflow-");
  const { store, filename, root: directory } = fixture;
  const v1 = setup(store, undefined, { ...goal, title: "Legacy goal" });
  const v2 = setup(store, undefined, { ...goal, title: "Current goal" });
  const stampedV1 = setup(store, undefined, {
    ...goal,
    title: "Stamped legacy goal",
  });
  const cleanV2 = setup(store, undefined, {
    ...goal,
    title: "Current goal with no legacy records",
    dependsOn: ["G1", "G3"],
  });
  const autoMergeV2 = setup(store, undefined, {
    ...goal,
    title: "Current goal with only a legacy auto-merge setting",
  });
  const legacy = v1.task("Legacy failed task");
  const missingView = v2.task("Task without a v2 stage");
  const held = v2.task("Task held for scope");
  for (const id of [legacy, missingView, held]) {
    assert.ok(store.claimTask(id));
    store.failTask(id, id === held ? "needs-scope" : "verification-failed");
  }
  const session = store.startSession("Concierge", "mixed-workflow");
  for (const id of [legacy, held])
    store.draftTaskSupersede(id, { addedPaths: ["docs/a.md"] }, session.id);
  const awaiting = v2.task("Task with a legacy integration proposal");
  assert.ok(store.claimTask(awaiting));
  const review = store.createExecution({
    taskId: awaiting,
    actor: "Reviewer",
    mode: "review",
    requestedBy: host,
  }).id;
  const pin = { base, candidate: "b".repeat(40), digest: "c".repeat(64) };
  store.startExecution(review);
  store.finishExecution(review, "succeeded", { review: "pass", pin });
  const integration = store.proposeIntegration(
    {
      taskId: awaiting,
      goalId: v2.goalId,
      branch: goalBranch(v2.goalId),
      ...pin,
      changedPaths: ["src/a.ts"],
      review: { result: "pass" },
    },
    review,
  );
  store.recordGoalPublish(v2.goalId, "publish.polled", {
    destination: {
      remote: "origin",
      repository: "fixture/example",
      base: "main",
      branch: remoteGoalBranch(store.getGoal(v2.goalId)!),
    },
    head: base,
    phase: "complete",
    pr: {
      number: 26,
      url: "https://example.invalid/pr/26",
      state: "open",
      head: base,
      autoMerge: "squash",
    },
  });
  using db = new Database(filename);
  db.query("INSERT INTO goal_workflows VALUES (?, 'v1', ?)").run(
    stampedV1.goalId,
    nowFixtureTime(20),
  );
  const event = nowFixtureEvent(db);
  for (const bundle of [v2, cleanV2, autoMergeV2])
    db.query("INSERT INTO goal_workflows VALUES (?, 'v2', ?)").run(
      bundle.goalId,
      nowFixtureTime(20),
    );
  store.releaseGoalDependency(cleanV2.goalId, stampedV1.goalId);
  event(
    nowFixtureTime(20),
    "goal.auto-merge-set",
    cleanV2.goalId,
    { autoMerge: "squash", workflow: "v2" },
    "goal",
  );
  for (const bundle of [v2, stampedV1])
    event(
      nowFixtureTime(20),
      "goal.auto-merge-set",
      bundle.goalId,
      { autoMerge: "squash" },
      "goal",
    );
  const oldFlags = [
    "canRetry",
    "canWithdraw",
    "canSupersede",
    "retryBeyondLimit",
  ];
  const checkReply = (
    method: "goal.get" | "goal.list" | "task.get" | "problem.list",
    result: unknown,
  ) => {
    assert.ok(validTaskChanges(method, result), method);
    assert.ok(validRetryOffers(method, result), method);
  };

  const list = await readOperatorGoalList(store, directory);
  checkReply("goal.list", list);
  for (const bundle of [v1, v2]) {
    const detail = (await readOperatorGoal(store, directory, bundle.goalId))!;
    checkReply("goal.get", detail);
    for (const entry of [
      detail,
      list.find(({ id }) => id === bundle.goalId)!,
    ]) {
      assert.equal(entry.nextAction?.kind, "failed");
      assert.ok(entry.nextAction?.task);
      if (bundle === v1)
        assert.partialDeepStrictEqual(entry.nextAction.task, {
          retry: 0,
          canWithdraw: true,
          canSupersede: true,
        });
      else {
        assert.equal(entry.publish.taskPullRequests, true);
        assert.equal(entry.publish.prNumber, undefined);
        assert.ok(!("retry" in entry.nextAction.task));
        for (const flag of oldFlags)
          assert.ok(!(flag in entry.nextAction.task));
      }
    }
  }

  db.query(
    `INSERT INTO task_stages (task_id, goal_id, stage, hold_reason, base_main_commit, updated_at)
     VALUES (?, ?, 'implement', 'needs-scope', ?, ?)`,
  ).run(held, v2.goalId, base, nowFixtureTime(20));
  const source = { store, target: "fixture" };
  const now = Date.parse(nowFixtureTime(20));
  const turn = operatorActivity(source, now).yourTurn;
  const nowTurn = operatorNow(source, undefined, now).yourTurn;
  event(
    nowFixtureTime(20),
    "goal.auto-merge-set",
    autoMergeV2.goalId,
    { autoMerge: "squash" },
    "goal",
  );
  assert.equal(operatorActivity(source, now).yourTurn, turn);
  assert.deepEqual(operatorNow(source, undefined, now).yourTurn, nowTurn);
  const before = store.listEvents({ limit: 1000 });
  const mainBeforeProblems = readFileSync(filename);
  const walBeforeProblems = readFileSync(`${filename}-wal`);
  assert.ok(store.taskSupersedeDraft(held));
  const v1Failure = (await readTaskFailure({ store }, legacy))!;
  assert.equal(v1Failure.canDraftSupersede, true);
  assert.match(v1Failure.failure!.workplace, /指摘で直す|指示して直す/);
  assert.ok(v1Failure.supersedeDraft);
  const legacyDetail = await readOperatorTask(store, directory, legacy);
  checkReply("task.get", legacyDetail);
  assert.partialDeepStrictEqual(legacyDetail, {
    canRetry: true,
    canWithdraw: true,
    canSupersede: true,
  });
  for (const id of [missingView, held]) {
    const detail = (await readOperatorTask(store, directory, id))!;
    checkReply("task.get", detail);
    assert.equal(detail.workflowVersion, "v2");
    assert.equal(
      detail.workflow?.holdReason,
      id === held ? "needs-scope" : undefined,
    );
    for (const flag of oldFlags) assert.ok(!(flag in detail));
    const failure = (await readTaskFailure({ store }, id))!;
    assert.equal(failure.canDraftSupersede, false);
    assert.ok(failure.failure);
    assert.match(failure.failure.workplace, /Task 詳細で失敗と保留理由/);
    assert.ok(!("replacementHint" in failure.failure));
    assert.ok(!("supersedeDraft" in failure));

    const confirmation = { confirm: "fixture", revision: "fixture" };
    for (const [method, params] of [
      ["task.retry", { expectedRetries: 0 }],
      ["task.withdrawPreview", {}],
      ["task.withdraw", confirmation],
      ["task.supersedePreview", { addedPaths: ["docs/a.md"] }],
      ["task.supersede", { addedPaths: ["docs/a.md"], ...confirmation }],
    ] as const) {
      assert.deepEqual(
        await operatorAction(store, directory, method, { id, ...params }),
        { error: { code: "workflow-v2" } },
        `${detail.ref}: ${method}`,
      );
    }
  }
  const problems = await readOperatorProblems(store, directory);
  checkReply("problem.list", problems);
  const legacyRows = [v2, autoMergeV2].map(({ goalId }) => {
    const { ref, createdAt } = store.getGoal(goalId)!;
    return {
      kind: "legacy-records-on-v2",
      workflowVersion: "v2",
      goalId,
      goalRef: ref,
      ref,
      at: createdAt,
      taskId: null,
      taskRef: null,
      title: "",
      detail: "v2 の Goal に旧い提案・PR の記録が残っている",
    };
  });
  for (const rows of [
    operatorProblems(store),
    problems,
    await readOperatorProblems(store, directory, true),
  ])
    assert.deepEqual(
      rows.filter(({ kind }) => kind === "legacy-records-on-v2"),
      legacyRows,
    );
  assert.partialDeepStrictEqual(
    problems.find((row) => row.taskId === legacy),
    {
      canRetry: true,
      canWithdraw: true,
      canSupersede: true,
    },
  );
  for (const id of [missingView, held]) {
    const rows = problems.filter((row) => row.taskId === id);
    assert.ok(rows.some(({ kind }) => kind === "task-failed"));
    for (const row of rows) {
      assert.equal(row.workflowVersion, "v2");
      for (const flag of oldFlags) assert.ok(!(flag in row));
      assert.doesNotMatch(row.detail, /再試行|置き換え/);
    }
  }
  const inbox = projectInbox(source);
  const failureItem = (id: string) =>
    inbox.find(
      (item) => item.subject.taskId === id && item.kind === "task-failed",
    )!;
  assert.match(failureItem(legacy).next, /retry-task/);
  assert.match(failureItem(missingView).next, / show /);
  assert.doesNotMatch(failureItem(missingView).workplace!, /やり直す|置き換え/);
  assert.equal(store.getProposal(integration.id)?.status, "pending");
  assert.ok(
    !inbox.some(({ subject }) => subject.proposalId === integration.id),
  );
  assert.ok(
    !inbox.some(({ kind }) => kind === "pr-merge" || kind === "pr-auto-merge"),
  );
  assert.deepEqual(readFileSync(filename), mainBeforeProblems);
  assert.deepEqual(readFileSync(`${filename}-wal`), walBeforeProblems);
  assert.deepEqual(store.listEvents({ limit: 1000 }), before);

  // Keep the operator reads above free of the target-wide host check block.
  const interrupted = stampedV1.task("Old in-flight integration");
  assert.ok(store.claimTask(interrupted));
  const interruptedReview = store.createExecution({
    taskId: interrupted,
    actor: "Reviewer",
    mode: "review",
    requestedBy: host,
  }).id;
  store.startExecution(interruptedReview);
  store.finishExecution(interruptedReview, "succeeded", {
    review: "pass",
    pin,
  });
  const interruptedIntegration = store.proposeIntegration(
    {
      taskId: interrupted,
      goalId: stampedV1.goalId,
      branch: goalBranch(stampedV1.goalId),
      ...pin,
      changedPaths: ["src/a.ts"],
      review: { result: "pass" },
    },
    interruptedReview,
  );
  stampedV1.approve(interruptedIntegration);
  const { approvalId } = store.approvedIntegration(interruptedIntegration.id);
  store.beginIntegration(
    interruptedIntegration.id,
    interruptedIntegration.digest,
    approvalId,
  );
  store.finishIntegration(interruptedIntegration.id, "uncertain", "fixture");
  store.recordGoalPublish(v1.goalId, "publish.polled", {
    destination: {
      remote: "origin",
      repository: "fixture/example",
      base: "main",
      branch: remoteGoalBranch(store.getGoal(v1.goalId)!),
    },
    head: base,
    phase: "complete",
    pr: {
      number: 17,
      url: "https://example.invalid/pr/17",
      state: "closed",
      head: base,
      autoMerge: "off",
    },
  });
  store.recordGoalPublish(stampedV1.goalId, "publish.authorized", {
    destination: {
      remote: "origin",
      repository: "fixture/example",
      base: "main",
      branch: remoteGoalBranch(store.getGoal(stampedV1.goalId)!),
    },
    head: base,
    phase: "pr",
    pendingMutation: { step: "open-pr" },
  });
  store.recordGoalPublish(v2.goalId, "publish.authorized", null, {
    step: "merge-pr",
    prNumber: 26,
  });
  db.query(
    `INSERT INTO host_check_runs (proposal_id, task_id, retries, status, check_name, pid)
    SELECT proposal_id, id, 0, 'interrupted', 'fixture', 123 FROM tasks WHERE id = ?`,
  ).run(legacy);
  const auditBefore = store.listEvents({ limit: 1000 });
  const mainBefore = readFileSync(filename);
  const walBefore = readFileSync(`${filename}-wal`);
  const diagnosis = OrchestratorStore.inspectWorkflowV1(filename)!;
  assert.partialDeepStrictEqual(diagnosis.counts, {
    goals: 2,
    tasks: 2,
    unfinishedTasks: 2,
    proposals: 5,
    goalPullRequests: 1,
    v2Goals: 3,
    v2Tasks: 3,
  });
  assert.deepEqual(diagnosis.history.goals, [
    { ref: "G1", status: "active", stamp: "missing" },
    { ref: "G3", status: "active", stamp: "v1" },
  ]);
  assert.deepEqual(diagnosis.history.goalPullRequests, [
    { goal: "G1", number: 17, state: "closed", autoMerge: "off" },
  ]);
  assert.deepEqual(diagnosis.legacyRecordsOnV2, {
    goals: 2,
    integrationProposals: 1,
    goalPublishRecords: 1,
    goalPullRequests: 1,
    goalAutoMergeSettings: 2,
  });
  assert.deepEqual(diagnosis.v2LegacyRecords.goalPullRequests, [
    { goal: "G2", number: 26, state: "open", autoMerge: "squash" },
  ]);
  assert.deepEqual(diagnosis.issues, [
    {
      code: "legacy-records-on-v2",
      goal: "G2",
      message: "v2 の Goal に旧い提案・PR の記録が残っている",
    },
    {
      code: "legacy-records-on-v2",
      goal: "G5",
      message: "v2 の Goal に旧い提案・PR の記録が残っている",
    },
    { code: "legacy-dependency-unfulfilled", goal: "G4", dependency: "G1" },
    { code: "v2-task-stage-missing", goal: "G2", task: "G2-1" },
    { code: "v2-task-stage-missing", goal: "G2", task: "G2-3" },
  ]);
  assert.deepEqual(diagnosis.sideEffects, [
    { goal: "G3", code: "open-pr" },
    { goal: "G2", prNumber: 26, code: "goal-pr-open" },
    { goal: "G2", prNumber: 26, code: "remote-auto-merge-enabled" },
    { goal: "G2", prNumber: 26, code: "pr-action-without-result" },
    {
      goal: "G3",
      task: "G3-1",
      code: "integration-uncertain",
      proposalId: interruptedIntegration.id,
    },
    {
      goal: "G1",
      task: "G1-1",
      code: "host-check-interrupted",
      proposalId: store.getTask(legacy)!.proposalId,
    },
  ]);
  assert.throws(
    () => store.assertWorkflowV2Startup(),
    (error: Error) => {
      for (const reason of [
        "open-pr G3",
        "remote-auto-merge-enabled G2 PR #26",
        "integration-uncertain G3 G3-1",
        "host-check-interrupted G1 G1-1",
      ])
        assert.ok(error.message.includes(reason), reason);
      return /workflow-v1-cutover-blocked/.test(error.message);
    },
  );
  assert.deepEqual(readFileSync(filename), mainBefore);
  assert.deepEqual(readFileSync(`${filename}-wal`), walBefore);
  assert.deepEqual(store.listEvents({ limit: 1000 }), auditBefore);
});

function nowFixtureEvent(db: InstanceType<typeof Database>) {
  const insert = db.query(
    "INSERT INTO events (id, at, kind, subject_kind, subject_id, data) VALUES (?, ?, ?, ?, ?, ?)",
  );
  return (
    at: string,
    kind: string,
    id: string,
    data: object = {},
    subject = "task",
  ) => insert.run(randomUUID(), at, kind, subject, id, JSON.stringify(data));
}

test("workplace.now projects Goal dependencies, Task stages and the oldest human wait", () => {
  using fixture = orchestratorFixture("lo-now-current-");
  const { store } = fixture;
  const { goalId, task, approve } = setup(store);
  const running = task("Running");
  const held = task("Human question");
  const pending = task("Pending");
  const stalled = task("Recorded stall");
  const register = (title: string, dependsOn?: string[]) =>
    approve(
      store.proposeGoal(
        { ...goal, title, ...(dependsOn && { dependsOn }) },
        { kind: "operator" },
      ),
    ).goalId!;
  const planning = register("Planning");
  const dependency = register("Waiting", [store.getGoal(goalId)!.ref]);
  using db = new Database(fixture.filename);
  const event = nowFixtureEvent(db);
  const at = nowFixtureTime(20);
  db.query("UPDATE goals SET created_at = ? WHERE id = ?").run(at, planning);
  db.query("INSERT INTO goal_workflows VALUES (?, 'v2', ?)").run(goalId, at);
  const stage = db.query(
    "INSERT INTO task_stages (task_id, goal_id, stage, hold_reason, base_main_commit, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  stage.run(running, goalId, "implement", null, base, nowFixtureTime(20, 8));
  stage.run(
    held,
    goalId,
    "implement",
    "executor-question",
    base,
    nowFixtureTime(20, 5),
  );
  stage.run(
    stalled,
    goalId,
    "implement",
    "stalled",
    base,
    nowFixtureTime(20, 9),
  );
  stage.run(pending, goalId, "plan", null, base, at);
  event(at, "task.stage-changed", running, { from: "plan", to: "implement" });
  event(at, "task.stage-started", running, { stage: "implement" });
  event(nowFixtureTime(20, 8), "task.stage-changed", running, {
    from: "implement",
    to: "implement",
  });
  const source = { store, target: "fixture" };
  const result = operatorNow(
    source,
    undefined,
    Date.parse(nowFixtureTime(20, 10)),
  );
  assert.deepEqual(result.yourTurn, {
    count: 1,
    longestWaitMs: 300_000,
    truncated: false,
  });
  const current = result.goals.entries.find(({ id }) => id === goalId)!;
  assert.equal(current.state, "active");
  assert.deepEqual(
    current.tasks.map(({ state }) => state),
    ["running", "human", "pending", "stalled"],
  );
  assert.deepEqual(
    current.runningTasks.map(({ id, stage, stageElapsedMs }) => ({
      id,
      stage,
      stageElapsedMs,
    })),
    [{ id: running, stage: "implement", stageElapsedMs: 600_000 }],
  );
  const plan = result.goals.entries.find(({ id }) => id === planning);
  assert.ok(plan?.state === "planning");
  assert.equal(plan.planningElapsedMs, 600_000);
  const waiting = result.goals.entries.find(({ id }) => id === dependency);
  assert.ok(waiting?.state === "dependency-wait");
  assert.deepEqual(waiting.waitingFor, [
    { id: goalId, ref: store.getGoal(goalId)!.ref },
  ]);
  assert.equal(result.sinceLastVisit, null);
  assert.equal(result.repairCount, 0);
  assert.equal(readWorkplaceNow(source, {}).sinceLastVisit, null);
  assert.equal(
    readWorkplaceNow(source, { since: "2026-10-20T12:10:00Z" }).sinceLastVisit
      ?.since,
    "2026-10-20T12:10:00.000Z",
  );
  assert.throws(() =>
    readWorkplaceNow(source, { since: "2026-02-31T00:00:00Z" }),
  );
  assert.throws(() => readWorkplaceNow(source, { since: 10 }));
  assert.throws(() => readWorkplaceNow(source, { extra: true }));
});

test("workplace.now keeps an active repair running and separates Task outcomes", () => {
  using f = stallFixture();
  const repairing = f.add("Repairing a stall", "implement", true, "stalled");
  const abandoned = f.add(
    "Repair abandoned",
    "implement",
    true,
    "repair-failed",
  );
  const cancelled = f.add("Withdrawn", "withdrawn", false);
  const committed = f.add("Committed", "done", false);
  const merged = f.task("Merged");
  f.db
    .query(
      `
    INSERT INTO task_stages (task_id, goal_id, stage, base_main_commit, candidate_commit, updated_at, pr_number)
    VALUES (?, ?, 'done', ?, ?, ?, 42)
  `,
    )
    .run(merged, f.goalId, base, "b".repeat(40), f.at);
  const queued = f.add("Waiting for a slot", "implement", false);
  f.event(f.at, "task.repair-state", repairing, {
    revision: 0,
    cause: "stall",
    status: "repairing",
    action: "retry-stage",
  });
  f.observe(25 * 60_000);
  const { tasks } = f.read().goals.entries.find(({ id }) => id === f.goalId)!;
  assert.deepEqual(
    tasks.map((task) => [
      task.id,
      task.state,
      "note" in task ? task.note : undefined,
    ]),
    [
      [repairing, "running", "修理中"],
      [abandoned, "failed", "修理を諦めた"],
      [cancelled, "cancelled", undefined],
      [committed, "done", "コミットのみ"],
      [merged, "done", "マージ"],
      [queued, "pending", undefined],
    ],
  );
});

function stallFixture() {
  const fixture = orchestratorFixture("lo-stalls-");
  const { store } = fixture;
  const { goalId, task } = setup(store, undefined, {
    ...goal,
    scope: { ...goal.scope, maxTasks: 20 },
  });
  const db = new Database(fixture.filename);
  const event = nowFixtureEvent(db);
  const at = nowFixtureTime(20);
  const begin = Date.parse(at);
  let now = begin;
  let configured = false;
  const stage = db.query(`
    INSERT INTO task_stages
      (task_id, goal_id, stage, hold_reason, base_main_commit, candidate_commit, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  return {
    store,
    task,
    goalId,
    db,
    at,
    begin,
    event,
    add(
      title: string,
      name: string,
      start = true,
      hold: string | null = null,
      reason = "fixture",
      dependsOn: string[] = [],
    ) {
      const id = task(title, ["src/a.ts"], dependsOn);
      stage.run(id, goalId, name, hold, base, "b".repeat(40), at);
      event(at, "task.stage-changed", id, {
        to: name,
        reason,
        revision: 0,
        hold,
      });
      if (start)
        event(at, "task.stage-started", id, { stage: name, revision: 0 });
      return id;
    },
    observe(after: number, thresholds: StallSettings = { implement: 1_000 }) {
      if (!configured) {
        db.query("INSERT INTO goal_workflows VALUES (?, 'v2', ?)").run(
          goalId,
          at,
        );
        configured = true;
      }
      now = begin + after;
      store.observeTaskStalls(thresholds, () => now);
    },
    read() {
      return operatorNow({ store, target: "fixture" }, undefined, now);
    },
    events(id?: string) {
      return store
        .listEvents({ ...(id && { subjectId: id }), limit: 100 })
        .filter(({ kind }) => kind.includes(".stall-"));
    },
    [Symbol.dispose]() {
      db.close();
      fixture[Symbol.dispose]();
    },
  };
}

for (const stage of [
  "plan",
  "implement",
  "check",
  "ai-review",
  "human-review",
  "merge-queue",
] as const) {
  test(`workplace.now detects and clears a stall in ${stage} from host evidence`, () => {
    using f = stallFixture();
    const publisher = stage === "human-review" || stage === "merge-queue";
    const id = f.add("Observed Task", stage, !publisher);
    if (publisher)
      f.event(f.at, "task.publish-authorized", id, {
        revision: 0,
        operationId: "test",
        step: stage === "merge-queue" ? "merge" : "push",
      });
    const settings = { [stage]: 1_000 };
    f.observe(1_000, settings);
    assert.deepEqual(f.events(id), []);
    f.event(new Date(f.begin + 1_005).toISOString(), "task.heartbeat", id, {});
    f.event(
      new Date(f.begin + 1_007).toISOString(),
      "task.progress-authorized",
      id,
      {},
    );
    const revision = f.store.activityRevision();
    f.observe(1_010, settings);
    assert.ok(f.store.activityRevision() > revision);
    f.observe(1_020, settings);
    const reading = f.read();
    assert.equal(reading.goals.entries[0]?.tasks[0]?.state, "stalled");
    assert.equal(reading.repairCount, 1);
    assert.equal(reading.yourTurn.count, 0);
    assert.deepEqual(
      f.events(id).map(({ kind }) => kind),
      ["task.stall-detected"],
    );

    const progressedAt = new Date(f.begin + 1_030).toISOString();
    if (stage === "implement") {
      f.event(progressedAt, "task.candidate-created", id, {
        commit: "b".repeat(40),
      });
    } else if (stage === "check") {
      f.event(progressedAt, "check.run-finished", id, { status: "passed" });
    } else {
      const next = stage === "merge-queue" ? "done" : "implement";
      f.db
        .query(
          "UPDATE task_stages SET stage = ?, revision = 1, updated_at = ? WHERE task_id = ?",
        )
        .run(next, progressedAt, id);
      f.event(progressedAt, "task.stage-changed", id, {
        from: stage,
        to: next,
        revision: 1,
      });
      if (next !== "done")
        f.event(progressedAt, "task.stage-started", id, {
          stage: next,
          revision: 1,
        });
      else
        f.db
          .query("UPDATE tasks SET status = 'succeeded' WHERE id = ?")
          .run(id);
    }
    f.observe(1_040, settings);
    assert.notEqual(f.read().goals.entries[0]?.tasks[0]?.state, "stalled");
    assert.equal(f.read().repairCount, 0);
    assert.deepEqual(
      f.events(id).map(({ kind }) => kind),
      ["task.stall-cleared", "task.stall-detected"],
    );
  });
}

test("stall observation excludes dependency, VM slot, operator, retry and Investigator waits", () => {
  using f = stallFixture();
  const queued = f.add("VM slot wait", "implement", false);
  f.add("Task dependency wait", "implement", true, null, "fixture", [queued]);
  f.add("Question for operator", "implement", true, "executor-question");
  f.add("Check approval wait", "check", true, "host-check-required");
  f.add("Human review wait", "human-review", false);
  const retry = f.add(
    "Active retry",
    "implement",
    true,
    "transient-stage-retry",
  );
  const investigating = f.add("Investigating", "implement");
  f.event(f.at, "task.investigator-started", investigating, { revision: 0 });
  const dependent = setup(f.store, undefined, {
    ...goal,
    title: "Dependency wait",
  });
  const busy = dependent.task("Task with blocked Goal dependency");
  f.db.query("UPDATE tasks SET status = 'running' WHERE id = ?").run(busy);
  f.event(f.at, "task.status", busy, { status: "running" });
  f.db
    .query(
      "UPDATE goals SET content_json = json_set(content_json, '$.dependsOn', json_array(?)) WHERE id = ?",
    )
    .run(f.goalId, dependent.goalId);
  f.observe(60_000, { implement: 1_000, check: 1_000, "human-review": 1_000 });
  assert.equal(f.read().repairCount, 0);
  assert.deepEqual(f.events(), []);

  const releasedAt = new Date(f.begin + 60_100).toISOString();
  f.db
    .query(
      "UPDATE task_stages SET hold_reason = NULL, revision = 1, updated_at = ? WHERE task_id = ?",
    )
    .run(releasedAt, retry);
  f.event(releasedAt, "task.stage-changed", retry, {
    from: "implement",
    to: "implement",
    reason: "recovery-resumed",
    revision: 1,
  });
  f.observe(70_000);
  assert.deepEqual(f.events(retry), []);

  const restartedAt = new Date(f.begin + 70_100).toISOString();
  f.event(restartedAt, "task.stage-started", retry, {
    stage: "implement",
    revision: 1,
  });
  f.observe(71_100);
  assert.equal(f.read().repairCount, 0);
  f.observe(71_101);
  const reading = f.read();
  assert.equal(reading.repairCount, 1);
  assert.equal(
    reading.goals.entries
      .find(({ id }) => id === f.goalId)
      ?.tasks.find(({ id }) => id === retry)?.state,
    "stalled",
  );
  assert.deepEqual(
    f.events(retry).map(({ kind, data }) => ({ kind, data })),
    [
      {
        kind: "task.stall-detected",
        data: {
          stage: "implement",
          lastProgressAt: restartedAt,
          thresholdMs: 1_000,
        },
      },
    ],
  );
});

test("a Check after rebase counts from its new stage start", () => {
  using f = stallFixture();
  const id = f.add("Rebased Task", "check", false, null, "clean-rebase");
  f.event(f.at, "task.base-updated", id, {
    stage: "merge-queue",
    base,
    head: "b".repeat(40),
  });
  const settings = { check: 1_000 };
  f.observe(10_000, settings);
  assert.deepEqual(f.events(id), []);
  const restartedAt = new Date(f.begin + 11_000).toISOString();
  f.event(restartedAt, "task.stage-started", id, {
    stage: "check",
    revision: 0,
  });
  f.observe(12_000, settings);
  assert.deepEqual(f.events(id), []);
  f.observe(12_001, settings);
  assert.deepEqual(
    f.events(id).map(({ data }) => data),
    [{ stage: "check", lastProgressAt: restartedAt, thresholdMs: 1_000 }],
  );
});

test("a Check rerun in the same stage restarts the stall clock at the run's start", () => {
  using f = stallFixture();
  const id = f.add("Rerunning Check", "check");
  f.event(new Date(f.begin + 500).toISOString(), "check.run-finished", id, {
    status: "failed",
  });
  const restartedAt = new Date(f.begin + 5_000).toISOString();
  const runId = randomUUID();
  f.db
    .query(
      `
    INSERT INTO check_runs (id, task_id, check_name, location, mode, point, commit_oid, rerun, status, started_at)
    VALUES (?, ?, 'unit', 'verification-vm', 'gate', 'before-ai-review', ?, 1, 'running', ?)
  `,
    )
    .run(runId, id, "b".repeat(40), restartedAt);
  f.event(restartedAt, "check.run-started", id, { runId, rerun: true });
  f.observe(6_000, { check: 1_000 });
  assert.deepEqual(f.events(id), []);
  f.observe(6_001, { check: 1_000 });
  assert.deepEqual(
    f.events(id).map(({ data }) => data),
    [{ stage: "check", lastProgressAt: restartedAt, thresholdMs: 1_000 }],
  );
});

test("a publisher retry counts from its new authorization", () => {
  using f = stallFixture();
  const id = f.add("Publishing again", "merge-queue", false);
  const operation = { revision: 0, operationId: "fixture", step: "merge" };
  f.event(f.at, "task.publish-authorized", id, operation);
  f.event(
    new Date(f.begin + 500).toISOString(),
    "task.publish-failed",
    id,
    operation,
  );
  const settings = { "merge-queue": 1_000 };
  f.observe(4_000, settings);
  assert.deepEqual(f.events(id), []);

  const restartedAt = new Date(f.begin + 5_000).toISOString();
  f.event(restartedAt, "task.publish-authorized", id, operation);
  f.observe(6_000, settings);
  assert.deepEqual(f.events(id), []);
  f.observe(6_001, settings);
  assert.deepEqual(
    f.events(id).map(({ data }) => data),
    [{ stage: "merge-queue", lastProgressAt: restartedAt, thresholdMs: 1_000 }],
  );
});

test("stall observation lets another connection write and discards a stale snapshot", () => {
  using f = stallFixture();
  const id = f.add("Progress during observation", "implement");
  const committedAt = new Date(f.begin + 990).toISOString();
  f.observe(1_010, {
    get implement() {
      f.event(committedAt, "task.candidate-created", id, {
        commit: "c".repeat(40),
      });
      return 1_000;
    },
  });
  assert.deepEqual(f.events(id), []);
  f.observe(1_020);
  assert.deepEqual(f.events(id), []);
  f.observe(1_991);
  assert.deepEqual(
    f.events(id).map(({ data }) => data),
    [{ stage: "implement", lastProgressAt: committedAt, thresholdMs: 1_000 }],
  );
});

test("an unexpected stall observation error leaves the store writable", () => {
  using f = stallFixture();
  const id = f.add("Unobservable Task", "implement");
  assert.throws(
    () =>
      f.observe(1_010, {
        get implement(): number {
          throw new Error("unexpected observation failure");
        },
      }),
    { code: "read-failed" },
  );
  assert.deepEqual(f.events(id), []);
  assert.ok(f.task("Task registered after observation failed"));
  f.observe(1_020);
  assert.equal(f.read().repairCount, 1);
});

test("a failed stall audit append rolls back without quarantining the store", () => {
  using f = stallFixture();
  const first = f.add("First stalled Task", "implement");
  const second = f.add("Second stalled Task", "implement");
  f.db.exec(`
    CREATE TRIGGER deny_second_stall BEFORE INSERT ON events
    WHEN NEW.kind = 'task.stall-detected'
      AND EXISTS (SELECT 1 FROM events WHERE kind = 'task.stall-detected')
    BEGIN SELECT RAISE(ABORT, 'fixture stall audit failure'); END;
  `);
  assert.throws(() => f.observe(1_010), { code: "write-failed" });
  assert.deepEqual(f.events(first), []);
  assert.deepEqual(f.events(second), []);
  assert.ok(f.task("Task registered after append failed"));
  f.db.exec("DROP TRIGGER deny_second_stall");
  f.observe(1_020);
  assert.equal(f.read().repairCount, 2);
});

test("shared overload is recorded once and clears when a Task completes a run", () => {
  using f = stallFixture();
  const first = f.add("First model call", "implement");
  const second = f.add("Second model call", "implement");
  const finish = (
    taskId: string,
    status: "failed" | "succeeded",
    after: number,
  ) => {
    const id = randomUUID();
    const finishedAt = new Date(f.begin + after).toISOString();
    f.db
      .query(
        `INSERT INTO executions
        (id, actor, mode, requested_by_json, goal_id, task_id, status, result_json, started_at, finished_at)
        VALUES (?, 'Executor', 'task', '{"kind":"host"}', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        f.goalId,
        taskId,
        status,
        JSON.stringify(
          status === "failed" ? { failure: { class: "overloaded" } } : {},
        ),
        f.at,
        finishedAt,
      );
    f.event(
      f.at,
      "execution.started",
      id,
      { harness: "claude", model: "fixture" },
      "execution",
    );
  };
  finish(first, "failed", 1_002);
  f.observe(1_010);
  assert.equal(f.read().repairCount, 2);
  finish(second, "failed", 1_015);
  f.observe(1_020);
  f.observe(1_021);
  const reading = f.read();
  assert.equal(reading.outage?.cause, "model-overloaded");
  assert.equal(reading.repairCount, 1);
  assert.equal(reading.yourTurn.count, 0);
  assert.ok(
    reading.goals.entries[0]?.tasks.every(({ state }) => state === "running"),
  );
  assert.deepEqual(
    f.events("project").map(({ kind }) => kind),
    ["project.stall-outage-detected"],
  );
  finish(first, "succeeded", 1_030);
  f.observe(1_040);
  assert.equal(f.read().outage, undefined);
  assert.equal(f.read().repairCount, 0);
  assert.deepEqual(
    f.events("project").map(({ kind }) => kind),
    ["project.stall-outage-cleared", "project.stall-outage-detected"],
  );
});

test("a recorded host outage suppresses individual stalls until recovery", () => {
  using f = stallFixture();
  const active = f.add("Admitted Task", "implement");
  const waiting = f.add(
    "Host network wait",
    "implement",
    false,
    "host-network-outage",
  );
  f.event(f.at, "task.stage-changed", waiting, {
    from: "implement",
    to: "implement",
    hold: "host-network-outage",
    revision: 0,
    recoveryWait: {
      stop: { condition: { outageEventId: "verified-network-fault" } },
    },
  });
  f.observe(10_000);
  assert.equal(f.read().outage?.cause, "host-network");
  assert.equal(f.read().repairCount, 1);
  assert.deepEqual(f.events(active), []);

  const resumed = new Date(f.begin + 11_000).toISOString();
  f.db
    .query(
      "UPDATE task_stages SET hold_reason = NULL, revision = 1, updated_at = ? WHERE task_id = ?",
    )
    .run(resumed, waiting);
  f.event(resumed, "task.stage-changed", waiting, {
    from: "implement",
    to: "implement",
    reason: "host-recovery-resumed",
    revision: 1,
  });
  f.observe(11_000);
  assert.equal(f.read().outage, undefined);
  assert.equal(f.read().repairCount, 0);
  f.observe(12_001);
  assert.equal(f.read().repairCount, 1);
  assert.deepEqual(
    f.events(active).map(({ kind }) => kind),
    ["task.stall-detected"],
  );
});

test("legacy Task review and integration use their own thresholds", () => {
  using f = stallFixture();
  const review = f.task("Legacy review");
  const integration = f.task("Legacy integration");
  f.db
    .query("UPDATE tasks SET status = 'running' WHERE id IN (?, ?)")
    .run(review, integration);
  f.event(f.at, "task.status", review, { status: "running" });
  f.event(f.at, "task.status", integration, {
    status: "running",
    code: "integration-in-progress",
  });
  f.db
    .query(
      `
    INSERT INTO executions (id, actor, mode, requested_by_json, goal_id, task_id, status, started_at)
    VALUES (?, 'Reviewer', 'review', '{"kind":"host"}', ?, ?, 'running', ?)
  `,
    )
    .run(randomUUID(), f.goalId, review, f.at);
  const settings = { review: 1_000, integration: 2_000 };
  f.store.observeTaskStalls(settings, () => f.begin + 1_001);
  assert.deepEqual(
    f.events(review).map(({ data }) => data),
    [{ stage: "review", lastProgressAt: f.at, thresholdMs: 1_000 }],
  );
  assert.deepEqual(f.events(integration), []);
  f.store.observeTaskStalls(settings, () => f.begin + 2_001);
  assert.deepEqual(
    f.events(integration).map(({ data }) => data),
    [{ stage: "integration", lastProgressAt: f.at, thresholdMs: 2_000 }],
  );
});

test("workplace.now aggregates fixed completion, recovery and human-wait audit events", () => {
  using fixture = orchestratorFixture("lo-now-history-");
  const { store } = fixture;
  const { goalId, task } = setup(store);
  const previous = task("Previous week");
  const direct = task("Direct");
  const answered = task("Human answer");
  const revised = task("AI review sent back");
  using db = new Database(fixture.filename);
  const event = nowFixtureEvent(db);
  const complete = (id: string, day: number, minutes: number, v2 = true) => {
    db.query(
      "UPDATE tasks SET status = 'succeeded', created_at = ? WHERE id = ?",
    ).run(nowFixtureTime(day), id);
    if (v2)
      event(nowFixtureTime(day, minutes), "task.stage-changed", id, {
        from: "merge-queue",
        to: "done",
      });
    else
      event(nowFixtureTime(day, minutes), "task.status", id, {
        status: "succeeded",
      });
  };
  const merge = { step: "observe-merge", number: 7, state: "merged" };
  event(nowFixtureTime(18, 10), "task.publish-result", direct, merge);
  event(nowFixtureTime(19), "task.publish-result", direct, merge);
  event(nowFixtureTime(18, 2), "task.recovery-wait-finished", direct, {
    result: "resume",
  });
  event(nowFixtureTime(18, 2), "task.stage-changed", direct, {
    from: "implement",
    to: "implement",
    reason: "recovery-resumed",
  });
  event(nowFixtureTime(18, 2), "task.stage-changed", answered, {
    from: "plan",
    to: "implement",
    hold: "executor-question",
    stop: { kind: "human-only" },
  });
  event(nowFixtureTime(18, 6), "task.question-answered", answered, {
    writer: "human",
  });
  event(nowFixtureTime(18, 6), "task.stage-changed", answered, {
    from: "implement",
    to: "implement",
  });
  event(nowFixtureTime(18, 8), "task.stage-changed", answered, {
    from: "check",
    to: "human-review",
  });
  event(nowFixtureTime(18, 12), "task.publish-ready", answered);
  event(nowFixtureTime(18, 18), "task.operator-action", answered, {
    action: "approve",
  });
  event(nowFixtureTime(18, 18), "task.stage-changed", answered, {
    from: "human-review",
    to: "merge-queue",
  });
  event(nowFixtureTime(18, 19), "task.stage-changed", answered, {
    from: "merge-queue",
    to: "merge-queue",
    reason: "operator-resume",
  });
  event(nowFixtureTime(20, 9), "task.stage-changed", revised, {
    from: "ai-review",
    to: "implement",
    roundTrips: 1,
  });
  complete(previous, 13, 5, false);
  complete(direct, 18, 10);
  complete(answered, 18, 20);
  complete(revised, 20, 30);
  event(nowFixtureTime(17), "goal.registered", goalId, {}, "goal");
  event(nowFixtureTime(20, 31), "goal.v2-completed", goalId, {}, "goal");
  db.query("UPDATE goals SET status = 'done' WHERE id = ?").run(goalId);
  const source = { store, target: "fixture" };
  const since = Date.parse(nowFixtureTime(16));
  const now = Date.parse(nowFixtureTime(20, 40));
  const before = store.activityRevision();
  const result = operatorNow(source, since, now);
  assert.deepEqual(result.goals.entries, []);
  const history = result.sinceLastVisit!;
  assert.deepEqual(history.goalsCompleted, {
    count: 1,
    entries: [
      {
        id: goalId,
        ref: store.getGoal(goalId)!.ref,
        title: "A Goal",
        at: nowFixtureTime(20, 31),
      },
    ],
  });
  assert.deepEqual(
    history.merges.entries.map(({ id, title, at }) => ({ id, title, at })),
    [{ id: direct, title: "Direct", at: nowFixtureTime(18, 10) }],
  );
  assert.equal(history.recoveries.count, 1);
  assert.equal(history.resumes.count, 1);
  assert.equal(history.goalsAdded.count, 1);
  assert.equal(
    operatorNow(source, Date.parse(nowFixtureTime(18, 10)), now).sinceLastVisit
      ?.merges.count,
    0,
  );
  assert.deepEqual(result.pace.previousWeek, {
    completed: 1,
    straightThrough: 1,
    rate: 1,
  });
  assert.deepEqual(
    result.pace.daily.map(({ rate }) => rate),
    [null, null, null, null, 0.5, null, 0],
  );
  assert.equal(result.pace.medianDurationMs, 1_200_000);
  assert.equal(result.pace.medianHumanWaitMs, 0);
  const firstTwo = operatorNow(
    source,
    since,
    Date.parse(nowFixtureTime(20, 21)),
  );
  assert.equal(firstTwo.pace.medianDurationMs, 900_000);
  assert.equal(firstTwo.pace.medianHumanWaitMs, 300_000);
  assert.equal(store.activityRevision(), before);
});

test("Goal waiting stays idle with a legacy pending Task and a cancelled dependency counts once", async () => {
  using fixture = orchestratorFixture("lo-goal-dependency-read-");
  const { store, root } = fixture;
  const origin = { kind: "operator" } as const;
  const register = (content: typeof goal & { dependsOn?: string[] }) => {
    const { id, digest } = store.proposeGoal(content, origin);
    const { goalId } = store.decide(id, {
      digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
    return store.getGoal(goalId!)!;
  };
  const first = register(goal);
  const second = register({ ...goal, dependsOn: [first.ref] });
  using db = new Database(fixture.filename);
  db.query("UPDATE goals SET status = 'done' WHERE id = ?").run(first.id);
  const task = store.proposeTask(
    {
      title: "Waiting Task",
      goalId: second.id,
      description: "",
      acceptance: ["Pass"],
      actor: "Executor",
      profile: "base",
      paths: ["src/a.ts"],
      budgets: goal.scope.budgets,
      dependsOn: [],
    },
    { kind: "actor", actor: "Concierge" },
  );
  db.query("UPDATE goals SET status = 'active' WHERE id = ?").run(first.id);
  assert.equal(task.status, "pending");
  const source = { store, target: root };
  const summary = () =>
    operatorGoalList(store).find(({ id }) => id === second.id)!;
  assert.deepEqual(summary().turn, {
    owner: "idle",
    reason: { kind: "waiting-for-goals", goalRefs: [first.ref] },
  });
  assert.equal(goalListGroup(summary()), "stopped");
  assert.ok(
    projectInbox(source).some(({ subject }) => subject.proposalId === task.id),
  );
  assert.equal(countYourTurn([summary()], projectInbox(source), []), 1);

  await store.discardGoal(first.id, null, async () => {});
  const cancelled = operatorGoal(store, second.id)!;
  assert.deepEqual(cancelled.turn, {
    owner: "human",
    reason: { kind: "dependency-cancelled", goalRefs: [first.ref] },
  });
  assert.deepEqual(cancelled.dependencies, [
    {
      id: first.id,
      ref: first.ref,
      title: goal.title,
      status: "cancelled",
      released: false,
    },
  ]);
  assert.deepEqual(cancelled.nextAction, {
    kind: "dependency-cancelled",
    dependencies: [{ id: first.id, ref: first.ref }],
    discard: true,
  });
  const detail = await readOperatorGoal(store, root, second.id);
  assert.equal(detail?.discardWithoutPr, true);
  assert.deepEqual(detail?.discardBinding, { withoutPr: true });
  const alert = (item: { kind: string }) =>
    item.kind === "goal-dependency-cancelled";
  const item = projectInbox(source).find(alert)!;
  assert.partialDeepStrictEqual(item, {
    title: `${second.ref} の依存先 ${first.ref} が取り消されました`,
    subject: { goalId: second.id, goalRef: second.ref },
    weight: "action",
    state: "open",
  });
  assert.equal((await conciergeInbox(source)).find(alert)?.id, item.id);
  assert.equal(countYourTurn([summary()], projectInbox(source), []), 1);

  store.releaseGoalDependency(second.id, first.id);
  assert.equal(summary().turn.reason.kind, "approvals");
  assert.equal((await conciergeInbox(source)).find(alert), undefined);
  assert.partialDeepStrictEqual(
    projectInbox(source, { includeResolved: true }).find(alert),
    { id: item.id, state: "resolved" },
  );
});

test("Goal registration details resolve, escape, and strictly screen dependencies", async () => {
  using fixture = orchestratorFixture("lo-goal-dependency-read-");
  const { store, root } = fixture;
  const origin = { kind: "operator" } as const;
  const title = "Dependency\u202e";
  const first = store.proposeGoal({ ...goal, title }, origin);
  const { goalId } = store.decide(first.id, {
    digest: first.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  const pending = store.proposeGoal({ ...goal, dependsOn: ["G1"] }, origin);
  const detail = await operatorProposal(store, root, pending.id);
  assert.ok(isProposal(detail));
  assert.partialDeepStrictEqual(detail, {
    digest: pending.digest,
    dependsOn: [
      { id: goalId, ref: "G1", title: "Dependency\\u202e", status: "active" },
    ],
  });
  await assert.rejects(
    operatorProposal(store, root, pending.id, async (...parts) => {
      if (parts.includes(title)) throw new Error();
    }),
    { code: "credential-leak" },
  );
});

test("registration details screen live overlap text without blocking the proposal", async () => {
  using fixture = orchestratorFixture("lo-goal-overlap-read-");
  const { store, root } = fixture;
  const origin = { kind: "operator" } as const;
  const privateTitle = "private-overlap-title";
  const first = store.proposeGoal({ ...goal, title: privateTitle }, origin);
  const { goalId } = store.decide(first.id, {
    digest: first.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  const other = store.getGoal(goalId!)!;
  const pending = store.proposeGoal(goal, origin);
  const detail = () => operatorProposal(store, root, pending.id);
  assert.partialDeepStrictEqual(await detail(), {
    overlaps: [
      { goalRef: other.ref, goalTitle: privateTitle, paths: ["src/"] },
    ],
  });
  assert.partialDeepStrictEqual(
    (await conciergeInbox({ store, target: root })).find(
      ({ subject }) => subject.proposalId === pending.id,
    ),
    { overlaps: [{ goalRef: other.ref, paths: ["src/"] }] },
  );
  const screened = await operatorProposal(
    store,
    root,
    pending.id,
    async (...parts) => {
      if (parts.some((part) => String(part).includes(privateTitle)))
        throw new Error();
    },
  );
  assert.ok(isProposal(screened));
  assert.equal(Object.hasOwn(screened!, "overlaps"), false);
  const bounded = await operatorProposal(
    store,
    root,
    pending.id,
    undefined,
    Buffer.byteLength(JSON.stringify(screened)),
  );
  assert.deepEqual(bounded, screened);

  const longPath = `src/${"界".repeat(2000)}`;
  const verbose = store.proposeGoal(
    { ...goal, scope: { ...goal.scope, paths: [longPath] } },
    origin,
  );
  assert.partialDeepStrictEqual(
    (await conciergeInbox({ store, target: root })).find(
      ({ subject }) => subject.proposalId === verbose.id,
    ),
    { overlaps: [{ goalRef: other.ref, paths: ["src/"], omitted: 1 }] },
  );
  await store.discardGoal(other.id, null, async () => {});
  assert.equal(Object.hasOwn((await detail())!, "overlaps"), false);
});

test("Workplace reads scope Reviewer findings to the current failed attempt", async (t) => {
  using state = orchestratorFixture("lo-review-findings-");
  const { store, root } = state;
  const { goalId, task } = setup(store);
  const id = task("Failed Task");
  const credential = "sk-ant-" + "a".repeat(32);
  const finish = (
    actor: "Reviewer" | "Executor",
    code: string,
    rawAnswer: unknown,
  ) => {
    const { id: executionId } = store.createExecution({
      actor,
      mode: actor === "Reviewer" ? "review" : "task",
      requestedBy: host,
      taskId: id,
    });
    store.startExecution(executionId);
    store.finishExecution(executionId, "failed", { code, rawAnswer });
  };
  const reads = async (scan?: Parameters<typeof readOperatorTask>[3]) => {
    const [goal, task, problems] = await Promise.all([
      readOperatorGoal(store, root, goalId, scan && { target: root, scan }),
      readOperatorTask(store, root, id, scan),
      readOperatorProblems(store, root, true, scan),
    ]);
    const failed = goal?.nextAction;
    const problem = problems.find((item) => item.kind === "task-failed");
    const taskAction = failed?.kind === "failed" ? failed.task : null;
    const slots = [taskAction, task?.failure, problem];
    assert.doesNotMatch(
      JSON.stringify({ goal, task, problems }),
      new RegExp(`rawAnswer|${credential}`),
    );
    return slots;
  };
  const expectFindings = async (
    expected: Awaited<ReturnType<typeof screenReviewFindings>>,
    scan?: Parameters<typeof readOperatorTask>[3],
  ) => {
    for (const slot of await reads(scan)) {
      assert.ok(slot && "reviewFindings" in slot);
      assert.deepEqual(slot.reviewFindings, expected);
    }
  };

  assert.ok(store.claimTask(id));
  finish("Reviewer", "review-concern", `1. 調べる\r\n\t${credential} \x1b`);
  store.failTask(id, "review-concern");
  await expectFindings({
    text: "1. 調べる\n    ［伏せ字］ \\u001b",
    masked: true,
  });
  const scan = async (...sources: readonly (string | Uint8Array)[]) => {
    if (sources.some((source) => String(source).includes("調べる")))
      throw new Error("fixture scanner failure");
  };
  await expectFindings({ withheld: true }, scan);
  assert.doesNotMatch(
    JSON.stringify(await readOperatorGoalList(store, root)),
    /reviewFindings/,
  );

  const inboxRows = store.inboxRows.bind(store);
  const stale = t.mock.method(
    store,
    "inboxRows",
    (...args: Parameters<typeof inboxRows>) =>
      inboxRows(...args).map((row) =>
        row.taskId === id && row.kind === "task-failed"
          ? { ...row, retries: row.retries + 1 }
          : row,
      ),
  );
  const [staleProblem] = await readOperatorProblems(store, root);
  assert.partialDeepStrictEqual(staleProblem, {
    taskId: id,
    expectedRetries: 1,
    canRetry: true,
  });
  assert.equal(Object.hasOwn(staleProblem!, "reviewFindings"), false);
  stale.mock.restore();

  const failingRead = t.mock.method(store, "latestReviewConcernAnswer", () => {
    throw new Error("fixture read failure");
  });
  await expectFindings({ withheld: true });
  failingRead.mock.restore();

  await store.retryTask(id, 0);
  const [resolved] = await readOperatorProblems(store, root, true);
  assert.equal(resolved?.kind, "task-failed");
  assert.equal(Object.hasOwn(resolved!, "reviewFindings"), false);

  assert.ok(store.claimTask(id));
  finish(
    "Executor",
    "review-concern",
    "Wrong actor and newer than the Reviewer",
  );
  store.failTask(id, "review-concern");
  await expectFindings(null);

  await store.retryTask(id, 1);
  assert.ok(store.claimTask(id));
  finish("Reviewer", "verification-failed", "Wrong code");
  store.failTask(id, "verification-failed");
  for (const slot of await reads())
    assert.ok(slot && !Object.hasOwn(slot, "reviewFindings"));
});

test("Worker notes are screened and scoped to the current unresolved failure", async (t) => {
  using state = orchestratorFixture("lo-worker-note-");
  const { store, root } = state;
  const { task, goalId } = setup(store);
  const id = task("Stopped Task");
  const rootJournal = join(root, "integrations", id);
  mkdirSync(rootJournal, { recursive: true, mode: 0o700 });
  const journal = taskJournal(root, id, 0);
  const credential = "sk-ant-" + "a".repeat(32);
  const assertNote = async (
    expected: ReviewFindings,
    scan?: Parameters<typeof readOperatorTask>[3],
  ) => {
    const [detail, rows, goal] = await Promise.all([
      readOperatorTask(store, root, id, scan),
      readOperatorProblems(store, root, true, scan),
      readOperatorGoal(store, root, goalId, scan && { target: root, scan }),
    ]);
    const problem = rows.find(
      (row) => row.taskId === id && "workerNote" in row,
    );
    assert.partialDeepStrictEqual(detail?.failure, {
      code: "no-changes",
      next: workerNoChangesReason,
      workerNote: expected,
    });
    assert.partialDeepStrictEqual(problem, {
      kind: "task-failed",
      detail: workerNoChangesReason,
      workerNote: expected,
    });
    assert.equal(detail?.executorFailure?.report, undefined);
    const next = goal?.nextAction;
    assert.equal(next?.kind, "failed");
    assert.deepEqual(next.task?.workerNote, expected);
    assert.ok(!JSON.stringify({ detail, rows, goal }).includes(credential));
  };

  const deny = (index: number, notes?: string) =>
    journal.append(index, {
      kind: "denied",
      reason: "no-changes",
      ...(notes && { notes }),
    });
  const clean = '{"notes":"This Worker report is plain text."}';
  assert.ok(store.claimTask(id));
  store.failTask(id, "no-changes");
  await deny(0, await journal.saveNote(clean, EXECUTOR_REPORT_LIMIT_BYTES));
  await assertNote({ text: clean, masked: false });
  await assertNote({ withheld: true }, async (...sources) => {
    if (sources.some((source) => String(source).includes("plain text")))
      throw new Error("scanner could not clear the note");
  });
  await deny(
    1,
    await journal.saveNote(
      `**Stopped** ${credential}`,
      EXECUTOR_REPORT_LIMIT_BYTES,
    ),
  );
  await assertNote({ text: "**Stopped** ［伏せ字］", masked: true });

  for (const [index, bytes] of [
    [2, Buffer.from([0xff])],
    [3, Buffer.alloc(EXECUTOR_REPORT_LIMIT_BYTES + 1, "x")],
  ] as const) {
    const digest = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(join(rootJournal, `note-${digest}`), bytes, { mode: 0o600 });
    await deny(index, digest);
    await assertNote({ withheld: true });
  }
  await deny(4, "a".repeat(64));
  await assertNote({ withheld: true });
  await deny(5);
  await assertNote(null);

  const inboxRows = store.inboxRows.bind(store);
  const stale = t.mock.method(
    store,
    "inboxRows",
    (...args: Parameters<typeof inboxRows>) =>
      inboxRows(...args).map((row) =>
        row.taskId === id && row.kind === "task-failed"
          ? { ...row, retries: row.retries + 1 }
          : row,
      ),
  );
  const [staleProblem] = await readOperatorProblems(store, root);
  assert.ok(staleProblem && !Object.hasOwn(staleProblem, "workerNote"));
  stale.mock.restore();

  await store.retryTask(id, 0);
  const [resolved] = await readOperatorProblems(store, root, true);
  assert.ok(resolved && !Object.hasOwn(resolved, "workerNote"));
  assert.equal(resolved.detail, workerNoChangesReason);
  assert.ok(store.claimTask(id));
  store.failTask(id, "no-changes");
  const retryJournal = join(rootJournal, "retry-1");
  mkdirSync(retryJournal, { mode: 0o700 });
  const current = taskJournal(root, id, 1);
  const note = "Report for the new attempt.";
  await current.append(0, {
    kind: "denied",
    reason: "no-changes",
    notes: await current.saveNote(note),
  });
  await assertNote({ text: note, masked: false });

  await store.retryTask(id, 1);
  assert.ok(store.claimTask(id));
  store.failTask(id, "candidate-failed");
  const detail = await readOperatorTask(store, root, id);
  const [other] = await readOperatorProblems(store, root);
  assert.ok(detail?.failure && !Object.hasOwn(detail.failure, "workerNote"));
  assert.ok(other && !Object.hasOwn(other, "workerNote"));
});

test("Worker notes are withheld when the whole response fails screening", async () => {
  const workerNote = {
    text: "Note that passes field screening.",
    masked: false,
  };
  const slot = { kind: "task-failed", code: "no-changes", workerNote };
  for (const [method, result] of [
    ["task.get", { failure: { ...slot } }],
    ["goal.get", { nextAction: { kind: "failed", task: { ...slot } } }],
    ["problem.list", [{ ...slot }]],
  ] as const) {
    const attempts: string[] = [];
    const scan = async (...sources: readonly (string | Uint8Array)[]) => {
      const serialized = String(sources[0]);
      attempts.push(serialized);
      if (serialized.includes('"workerNote":{"text":'))
        throw new Error("fixture rejects a note in the full reply");
    };
    await screenOperatorReadReply(method, result, JSON.stringify(result), scan);
    assert.equal(attempts.length, 2);
    assert.ok(!attempts[1]?.includes(workerNote.text));
    assert.ok(
      JSON.stringify(result).includes('"workerNote":{"withheld":true}'),
    );
  }

  const result = [{ ...slot }];
  let checked = 0;
  await assert.rejects(
    screenOperatorReadReply(
      "problem.list",
      result,
      JSON.stringify(result),
      async () => {
        checked++;
        throw new Error(
          "fixture rejects the full reply even after withholding",
        );
      },
    ),
    /even after withholding/,
  );
  assert.equal(checked, 2);
});

test("a combined Task reply scan withholds guest output in the failure and timeline", async () => {
  const guestOutput = { path: "/guest.log", tail: "first fragment" };
  const entry = {
    output: { path: "/older.log", tail: "second fragment", lines: 1 },
  };
  const result = {
    failure: { code: "env-build-failed", guestOutput },
    timeline: { attempts: [{ events: [entry] }] },
  };
  const scans: string[] = [];
  await screenOperatorReadReply(
    "task.get",
    result,
    JSON.stringify(result),
    async (source) => {
      const reply = String(source);
      scans.push(reply);
      if (reply.includes("first fragment") && reply.includes("second fragment"))
        throw new Error("fixture rejects the fragments when combined");
    },
  );
  assert.equal(scans.length, 2);
  assert.deepEqual(result.failure.guestOutput, {
    path: "/guest.log",
    withheld: true,
  });
  assert.deepEqual(entry.output, {
    path: "/older.log",
    lines: 1,
    withheld: true,
  });
});

test("Reviewer findings display JSON notes and still screen the envelope", async () => {
  const notes = "1. Check the output.\r\n\tAdd a test.";
  const envelope = JSON.stringify({ review: "invalid", notes });
  for (const answer of [
    envelope,
    "```\n" + envelope + "\n```",
    " ```json\r\n" + envelope + "\r\n```\n",
  ]) {
    assert.deepEqual(await screenReviewFindings(answer), {
      text: "1. Check the output.\n    Add a test.",
      masked: false,
    });
  }
  for (const answer of [
    '{"notes":"unfinished"',
    '{"notes":""}',
    '[{"notes":"inside an array"}]',
  ]) {
    assert.deepEqual(await screenReviewFindings(answer), {
      text: answer,
      masked: false,
    });
  }
  const credential = "sk-ant-" + "a".repeat(32);
  for (const text of [notes, credential]) {
    assert.deepEqual(
      await screenReviewFindings(
        JSON.stringify({ review: credential, notes: text }),
      ),
      { withheld: true },
    );
  }
});

test("Reviewer findings withhold raw-only matches and tokens cut at the capture limit", async () => {
  const raw = "check\r\n\tnext";
  for (const answer of [raw, JSON.stringify({ notes: raw })]) {
    assert.deepEqual(
      await screenReviewFindings(answer, async (...sources) => {
        if (sources.some((source) => String(source) === raw))
          throw new Error("fixture raw-only match");
      }),
      { withheld: true },
    );
  }
  using state = orchestratorFixture("lo-review-raw-scan-");
  const scan = createCredentialScanner(
    { leakPatterns: ["(?<=\\t)fixture-tab-only"] },
    state.root,
    () => {},
  );
  const credential = "sk-ant-" + "a".repeat(32);
  assert.deepEqual(
    await screenReviewFindings(`Check ${credential}\n\tfixture-tab-only`, scan),
    { withheld: true },
  );
  const end = " sk-ant-ab";
  assert.deepEqual(
    await screenReviewFindings("x".repeat(rawAnswerLimit - end.length) + end),
    { withheld: true },
  );
  assert.deepEqual(await screenReviewFindings("short" + end), {
    text: "short" + end,
    masked: false,
  });
  assert.deepEqual(await screenReviewFindings("\x1b".repeat(rawAnswerLimit)), {
    withheld: true,
  });
});

test("Reviewer findings normalize and fail closed when masking or rechecking fails", async () => {
  using state = orchestratorFixture("lo-review-screen-");
  const scan = createCredentialScanner(
    { leakPatterns: ["fixture-private-value"] },
    state.root,
    () => {},
  );
  assert.deepEqual(await screenReviewFindings("先\r\n\t次\ud800"), {
    text: "先\n    次�",
    masked: false,
  });
  assert.deepEqual(await screenReviewFindings(`Bearer ${"b".repeat(32)}`), {
    withheld: true,
  });
  assert.deepEqual(
    await screenReviewFindings("Check fixture-private-value here.", scan),
    { text: "Check ［伏せ字］ here.", masked: true },
  );
  assert.deepEqual(
    await screenReviewFindings("Check fixture-private-value here.", scan),
    { text: "Check ［伏せ字］ here.", masked: true },
  );
  assert.equal(
    readdirSync(state.root).filter((name) =>
      name.startsWith("credential-leak-"),
    ).length,
    1,
  );
  assert.deepEqual(
    await screenReviewFindings("fixture-private-value ".repeat(33), scan),
    { withheld: true },
  );
  assert.deepEqual(
    await screenReviewFindings("line\x1b", async (...sources) => {
      if (sources.some((source) => String(source).includes("\\u001b")))
        throw new Error("fixture scanner failure");
    }),
    { withheld: true },
  );
});

test("Goal and Task details distinguish an explicit default from a superseded proposal", () => {
  using state = orchestratorFixture("lo-read-");
  const { store } = state;
  const { goalId, task } = setup(store, { integration: "human" });
  const taskId = task("Integration policy");
  assert.deepEqual(operatorGoal(store, goalId)?.effectivePolicies.integration, {
    policy: "human",
    source: "goal",
  });
  store.setProjectDefaults({ integration: "agent" }, { kind: "operator" });
  const effective = {
    policy: "agent",
    source: "default",
    supersededProposal: { source: "goal", policy: "human" },
  };
  assert.deepEqual(
    operatorGoal(store, goalId)?.effectivePolicies.integration,
    effective,
  );
  assert.deepEqual(
    operatorTask(store, taskId)?.effectiveIntegrationPolicy,
    effective,
  );
});

test("Goal Task flow reads waiting prerequisites by Task ID and proposal ID", () => {
  using state = orchestratorFixture("lo-read-");
  const { store } = state;
  const { goalId, task } = setup(store);
  const first = task("Prepare source");
  const prerequisite = store.getTask(first)!;
  const second = task("Read source", undefined, [first]);
  const third = task("Check source", undefined, [prerequisite.proposalId]);
  const tasks = operatorTaskList(store, goalId)!;
  assert.deepEqual(
    tasks.map(({ id, waitingFor }) => [id, waitingFor]),
    [
      [first, undefined],
      [second, [prerequisite.ref]],
      [third, [prerequisite.ref]],
    ],
  );
});

test("Task detail shows the passing Verification and the preceding failures", async () => {
  using state = orchestratorFixture("lo-read-");
  const { root, store } = state;
  const id = setup(store).task("Verification history");
  const finish = verificationFixture(root, id);
  await finish(1, "revise", "first failure");
  await finish(2, "revise", "second failure");
  await finish(3, "concern", "timeout tail", true);
  assert.equal(
    (await readOperatorTask(store, root, id))?.verificationNote,
    "timeout tail",
  );
  await finish(4, "pass");

  const task = await readOperatorTask(store, root, id);
  assert.ok(task);
  assert.equal(task.verificationNote, undefined);
  assert.deepEqual(
    task.verificationRounds.map(({ totalDurationMs, ...round }) => {
      assert.ok(totalDurationMs !== undefined && totalDurationMs >= 0);
      return round;
    }),
    [
      { round: 4, verdict: "pass", candidate: "4".repeat(12) },
      {
        round: 3,
        verdict: "concern",
        timedOut: true,
        candidate: "3".repeat(12),
        note: "timeout tail",
      },
      {
        round: 2,
        verdict: "revise",
        candidate: "2".repeat(12),
        note: "second failure",
      },
      {
        round: 1,
        verdict: "revise",
        candidate: "1".repeat(12),
        note: "first failure",
      },
    ],
  );
});

test("legacy Worker denials still decode without inventing an Executor reason", async () => {
  using state = orchestratorFixture("lo-read-");
  const { root, store } = state;
  const id = setup(store).task("Legacy Worker denial");
  mkdirSync(join(root, "integrations", id), { recursive: true, mode: 0o700 });
  const journal = taskJournal(root, id, 0);
  await journal.append(0, { kind: "denied", reason: "worker" });
  assert.equal((await journal.read())[0]?.kind, "denied");
  assert.ok(store.claimTask(id));
  store.failTask(id, "candidate-failed");
  const task = await readOperatorTask(store, root, id);
  assert.equal(task?.status, "failed");
  assert.equal(task?.executorFailure, undefined);
});

test("Task detail withholds a credential hit while retaining other Verification results", async () => {
  using state = orchestratorFixture("lo-read-");
  const { root, store } = state;
  const id = setup(store).task("Screen Verification history");
  const finish = verificationFixture(root, id);
  const credential = "sk-ant-" + "x".repeat(24);
  await finish(1, "revise", "safe tail");
  await finish(2, "revise", credential + "\n" + "x".repeat(16 * 1024));

  const task = await readOperatorTask(store, root, id);
  assert.ok(task);
  assert.deepEqual(
    task.verificationRounds.map(({ note }) => note),
    [undefined, "safe tail"],
  );
  assert.equal(task.verificationRounds[0]?.verdict, "revise");
  assert.equal(task.verificationNote, undefined);
  assert.ok(!JSON.stringify(task).includes(credential));

  const projectToken = "fixture-project-token";
  await finish(3, "revise", "heading\n" + projectToken.padEnd(16 * 1024, "x"));
  const scan = createCredentialScanner(
    { leakPatterns: [`^${projectToken}`] },
    root,
    () => {},
  );
  const configured = await readOperatorTask(store, root, id, scan);
  assert.deepEqual(
    configured?.verificationRounds.map(({ note }) => note),
    [undefined, undefined, "safe tail"],
  );
  assert.equal(
    configured?.verificationNote,
    "heading\n" + projectToken.padEnd(16 * 1024, "x"),
  );
});

test("Task detail reads and returns at most eight Verification notes of at most 16 KiB each", async () => {
  using state = orchestratorFixture("lo-read-");
  const { root, store } = state;
  const id = setup(store).task("Bounded Verification history");
  const first = verificationFixture(root, id);
  for (let round = 1; round <= 5; round++)
    await first(round, "revise", `older ${round}`);
  store.claimTask(id);
  store.failTask(id, "host-error");
  store.retryTask(id, 0);
  const second = verificationFixture(root, id, 1);
  const longNote = "Verification timed out\n" + "検".repeat(5462) + "end";
  for (let round = 6; round <= 10; round++)
    await second(round, "revise", longNote + round);

  const scanned: string[] = [];
  const task = await readOperatorTask(
    store,
    root,
    id,
    async (note, serialized) => {
      assert.equal(serialized, JSON.stringify(note));
      assert.equal(typeof note, "string");
      scanned.push(note as string);
    },
  );
  assert.ok(task);
  assert.deepEqual(
    task.verificationRounds.map(({ round }) => round),
    [10, 9, 8, 7, 6, 5, 4, 3],
  );
  assert.equal(scanned.length, 9);
  assert.ok(!scanned.includes("older 1") && !scanned.includes("older 2"));
  for (const { note } of task.verificationRounds) {
    assert.ok(
      note && Buffer.byteLength(note) <= 16 * 1024 && !note.includes("�"),
    );
  }
  assert.ok(task.verificationRounds[0]?.note?.endsWith("end10"));
  assert.equal(task.verificationNote, longNote + "10");
  assert.equal(
    task.verificationNote,
    await readTaskVerificationNote(root, task),
  );
});

test("Verification history exposes infrastructure and no-result runtime codes", async () => {
  using state = orchestratorFixture("lo-read-");
  const { root, store } = state;
  const id = setup(store).task("Verification runtime codes");
  mkdirSync(join(root, "integrations", id), { recursive: true, mode: 0o700 });
  const journal = taskJournal(root, id, 0);
  const finished = {
    kind: "verification.finished",
    run: randomUUID(),
    digest: "d".repeat(64),
    review: "concern",
  } as const;
  for (const runtimeCode of ["Invalid-input", "unsafe code", "x".repeat(49)])
    await assert.rejects(
      journal.append(0, { ...finished, runtimeCode }),
      /Invalid integration event fields/,
    );
  await journal.append(0, { ...finished, runtimeCode: "output-limit" });
  await journal.append(1, {
    ...finished,
    failure: "infrastructure",
    sandboxOutcome: "failed",
    runtimeCode: "invalid-input",
  });
  const task = await readOperatorTask(store, root, id);
  assert.deepEqual(task?.verificationRounds, [
    {
      round: 2,
      verdict: "concern",
      failure: "infrastructure",
      runtimeCode: "invalid-input",
    },
    {
      round: 1,
      verdict: "concern",
      failure: "no-result",
      runtimeCode: "output-limit",
    },
  ]);
});

test("Verification journal decodes a timeout with evidence and requires concern", async () => {
  using state = orchestratorFixture("lo-read-");
  const { root, store } = state;
  const id = setup(store).task("Verification cleanup failed");
  const directory = join(root, "integrations", id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const journal = taskJournal(root, id, 0);
  const note = "Verification timed out with partial output";
  const event = {
    kind: "verification.finished",
    run: randomUUID(),
    digest: "d".repeat(64),
    failure: "timed-out",
    tailDigest: "e".repeat(64),
    notes: await journal.saveNote(note),
    cleanupFailedSandboxId: `bootstrap-${randomUUID()}`,
  } as const;
  await assert.rejects(
    journal.append(0, { ...event, review: "revise" }),
    /Invalid integration event fields/,
  );
  await journal.append(0, { ...event, review: "concern" });
  const [entry] = await journal.read();
  assert.ok(entry);
  const { at, ...decoded } = entry;
  assert.deepEqual(decoded, { ...event, review: "concern" });
  assert.ok(at);
  assert.partialDeepStrictEqual(
    (await readOperatorTask(store, root, id))?.verificationRounds[0],
    {
      verdict: "concern",
      timedOut: true,
      cleanupFailedSandboxId: event.cleanupFailedSandboxId,
      note,
    },
  );
  store.claimTask(id);
  store.failTask(id, "verification-failed");
  const [problem] = await readOperatorProblems(store, root);
  assert.partialDeepStrictEqual(problem, {
    taskId: id,
    cleanupFailedSandboxIds: [event.cleanupFailedSandboxId],
  });
});

test("Verification infrastructure evidence is decoded and exposed in Task detail", async () => {
  using state = orchestratorFixture("lo-read-");
  const { root, store } = state;
  const id = setup(store).task("Verification environment failed");
  mkdirSync(join(root, "integrations", id), { recursive: true, mode: 0o700 });
  const journal = taskJournal(root, id, 0);
  const legacy = {
    kind: "verification.finished",
    run: randomUUID(),
    digest: "d".repeat(64),
    review: "concern",
  } as const;
  const base = { ...legacy, run: randomUUID() };
  const note = "Verification environment failed (sandbox outcome: failed).";
  const infra = {
    ...base,
    failure: "infrastructure",
    sandboxOutcome: "failed",
    notes: await journal.saveNote(note),
  } as const;
  await journal.append(0, legacy);
  for (const invalid of [
    { ...base, sandboxOutcome: "failed" },
    { ...base, failure: "infrastructure" },
    { ...infra, review: "revise" },
    { ...infra, tests: { passed: 1, failed: 0 } },
    { ...infra, sandboxOutcome: "ok" as never },
    { ...infra, sandboxOutcome: "denied" as never },
    { ...infra, cleanupFailedSandboxId: "fixture" },
    { ...infra, tailDigest: "invalid" },
    { ...infra, extra: "field" },
  ] as const)
    await assert.rejects(
      journal.append(1, invalid),
      /Invalid integration event fields/,
    );
  await journal.append(1, infra);
  assert.deepEqual(
    (await journal.read()).map(({ at: _at, ...event }) => event),
    [legacy, infra],
  );

  assert.ok(store.claimTask(id));
  store.failTask(id, "verification-infrastructure");
  const detail = await readOperatorTask(store, root, id);
  assert.equal(failureLabel("verification-infrastructure"), "検証環境の失敗");
  assert.partialDeepStrictEqual(detail?.failure, {
    code: "verification-infrastructure",
    next: verificationInfrastructureReason,
  });
  assert.equal(detail?.verificationNote, note);
  assert.partialDeepStrictEqual(detail?.verificationRounds[0], {
    verdict: "concern",
    note,
  });
});

test("proposal detail returns checked scope and screens each model field before escape", async () => {
  using state = orchestratorFixture("lo-read-");
  const { store } = state;
  const description = "A <tag>\u202e description\r\nSecond line\nThird\rline";
  const acceptance = ["screen this criterion"];
  const proposed = store.proposeGoal(
    { ...goal, description, acceptance },
    { kind: "actor", actor: "Concierge" },
  );
  const details = await operatorProposal(
    store,
    state.root,
    proposed.id,
    async (...fields) => {
      if (fields.includes(acceptance[0]!)) throw new Error();
    },
  );
  assert.ok(isProposal(details));
  assert.partialDeepStrictEqual(details, {
    digest: proposed.digest,
    origin: { kind: "actor", actor: "Concierge" },
    effectivePolicy: "human",
    paths: goal.scope.paths,
    budgets: goal.scope.budgets,
    pathViolations: [],
    modelText: {
      description: "A <tag>\\u202e description\nSecond line\nThird\\u000dline",
      acceptance: { withheld: true },
    },
  });
  assert.ok(!JSON.stringify(details).includes(acceptance[0]!));

  const { goalId } = store.decide(proposed.id, {
    digest: proposed.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  const synthetic = "sk-ant-" + "x".repeat(24);
  const task = store.proposeTask(
    {
      title: "Task",
      goalId,
      description: "legacy-description",
      acceptance: ["First\r\nSecond\nThird\tline"],
      actor: "Executor",
      profile: "base",
      paths: ["outside/file.ts", "src/ok.ts"],
      budgets: goal.scope.budgets,
      dependsOn: [],
    },
    host,
  );
  seedLegacyTaskText(state.filename, "legacy-description", synthetic);
  const taskDetail = await operatorProposal(store, state.root, task.id);
  assert.ok(isProposal(taskDetail));
  assert.partialDeepStrictEqual(taskDetail, {
    digest: task.digest,
    maskedFields: ["description"],
    origin: host,
    pathViolations: ["outside/file.ts"],
    modelText: {
      description: "［伏せ字］",
      acceptance: ["First\nSecond\nThird\\u0009line"],
    },
  });
  assert.ok(!JSON.stringify(taskDetail).includes(synthetic));
  const scoped = await operatorProposal(
    store,
    state.root,
    task.id,
    createCredentialScanner(
      { leakPatterns: ["^outside/file\\.ts$"] },
      state.root,
      () => {},
    ),
  );
  assert.partialDeepStrictEqual(scoped, {
    paths: { withheld: true },
    pathViolations: { withheld: true },
    maskedFields: ["description"],
  });
});

test("configured proposal screening masks fields and withholds on failed re-scan, timeout or bounds", async () => {
  using state = orchestratorFixture("lo-mask-");
  const { root, store } = state;
  const token = "sk-ant-" + "x".repeat(30);
  const origin = { kind: "operator" } as const;
  const proposal = store.proposeGoal(
    {
      ...goal,
      description: `Use ${token} for the example.`,
      acceptance: ["Keep demo-12 private", "Keep demo-34 private"],
    },
    origin,
  );
  const scanner = (leakPatterns: string[]) =>
    createCredentialScanner({ leakPatterns }, root, () => {});
  const masked = await operatorProposal(
    store,
    root,
    proposal.id,
    scanner(["demo-\\d+"]),
  );
  assert.ok(isProposal(masked));
  assert.partialDeepStrictEqual(masked, {
    digest: proposal.digest,
    maskedFields: ["description", "acceptance"],
    modelText: {
      description: "Use ［伏せ字］ for the example.",
      acceptance: ["Keep ［伏せ字］ private", "Keep ［伏せ字］ private"],
    },
  });
  assert.doesNotMatch(JSON.stringify(masked), /sk-ant-|demo-/);
  const stored = store.getProposal(proposal.id);
  assert.ok(stored?.kind === "goal");
  assert.equal(stored.content.description, `Use ${token} for the example.`);

  const check = async (acceptance: string[], patterns: string[]) => {
    const { id } = store.proposeGoal({ ...goal, acceptance }, origin);
    return operatorProposal(store, root, id, scanner(patterns));
  };
  for (const display of [
    await check(["Keep demo-12 private"], ["demo-\\d+", "伏せ字"]),
    await expireFirstScanTimer(() =>
      check(["a".repeat(120) + "!"], ["^(a+)+$"]),
    ),
    await check(
      Array.from(
        { length: 11 },
        (_, index) => `${index} ${Array(3).fill(token).join(" ")}`,
      ),
      [],
    ),
    await check(["alpha", "beta"], ['"alpha","beta"']),
    await check(["alpha", "beta"], ['alpha","beta', "alpha"]),
  ]) {
    assert.ok(display?.kind === "goal");
    assert.deepEqual(display.modelText.acceptance, { withheld: true });
    assert.equal(display.maskedFields, undefined);
  }
});

test("display reads record credential evidence once per digest", async () => {
  using state = orchestratorFixture("lo-mask-");
  const { root, store } = state;
  const evidence = () =>
    readdirSync(root).filter((file) => file.startsWith("credential-leak-"));
  const token = "demo-" + "x".repeat(30);
  const scan = createCredentialScanner(
    { leakPatterns: ["demo-x{6}"] },
    root,
    () => {},
  );
  const create = (title: string) =>
    store.proposeGoal(
      {
        ...goal,
        title,
        description: `Use ${token} here`,
        acceptance: [`Keep password=${token} private`],
      },
      { kind: "operator" },
    );
  const first = create("First");
  const displays = await Promise.all(
    Array.from({ length: 3 }, () =>
      operatorProposal(store, root, first.id, scan),
    ),
  );
  for (const display of displays) {
    assert.partialDeepStrictEqual(display, {
      maskedFields: ["description", "acceptance"],
      modelText: {
        description: "Use ［伏せ字］ here",
        acceptance: ["Keep ［伏せ字］ private"],
      },
    });
  }
  assert.equal(evidence().length, 1);
  await operatorProposal(store, root, create("Second").id, scan);
  assert.equal(evidence().length, 2);
  await assert.rejects(scan(token), { code: "credential-leak" });
  await assert.rejects(scan(token), { code: "credential-leak" });
  assert.equal(evidence().length, 4);
});

test("the proposal read withholds distributed credentials and fails closed when evidence cannot be written", async () => {
  using state = orchestratorFixture("lo-mask-");
  const { root, filename, store } = state;
  const origin = { kind: "operator" } as const;
  const split = store.proposeGoal(
    {
      ...goal,
      description: '"accessToken":"demo-access"',
      acceptance: ['"refreshToken":"demo-refresh", "expiresAt":123'],
    },
    origin,
  );
  const splitDisplay = await operatorProposal(store, root, split.id);
  assert.ok(isProposal(splitDisplay) && splitDisplay.kind === "goal");
  assert.deepEqual(splitDisplay.modelText, {
    description: { withheld: true },
    acceptance: { withheld: true },
  });
  assert.doesNotMatch(JSON.stringify(splitDisplay), /demo-access|demo-refresh/);

  const crossField = store.proposeGoal(
    {
      ...goal,
      description: "demo-alpha",
      acceptance: ["keep demo-beta private"],
    },
    origin,
  );
  const crossFieldScan = createCredentialScanner(
    {
      leakPatterns: [
        "demo-alpha",
        String.raw`demo-alpha","acceptance":\["keep demo-beta`,
      ],
    },
    root,
    () => {},
  );
  const crossFieldDisplay = await operatorProposal(
    store,
    root,
    crossField.id,
    crossFieldScan,
  );
  assert.ok(isProposal(crossFieldDisplay) && crossFieldDisplay.kind === "goal");
  assert.deepEqual(crossFieldDisplay.modelText, {
    description: { withheld: true },
    acceptance: { withheld: true },
  });
  assert.doesNotMatch(
    JSON.stringify(crossFieldDisplay),
    /demo-alpha|demo-beta/,
  );

  const proposal = store.proposeGoal(
    { ...goal, description: "demo-project-key" },
    origin,
  );
  const scan = createCredentialScanner(
    { leakPatterns: ["demo-project-key"] },
    filename,
    () => {},
  );
  const display = await operatorProposal(store, root, proposal.id, scan);
  assert.ok(isProposal(display) && display.kind === "goal");
  assert.deepEqual(display.modelText.description, { withheld: true });
});

test("a credential in a changed path withholds both the paths and the Git stat", async () => {
  using state = orchestratorFixture("lo-mask-path-");
  const { store } = state;
  const { goalId, task } = setup(store);
  const taskId = task("T", ["src/"]);
  store.claimTask(taskId);
  const review = store.createExecution({
    taskId,
    actor: "Reviewer",
    mode: "review",
    requestedBy: host,
  }).id;
  store.startExecution(review);
  const pin = { base, candidate: "b".repeat(40), digest: "c".repeat(64) };
  store.finishExecution(review, "succeeded", { review: "pass", pin });
  const token = "sk-ant-" + "x".repeat(30);
  const proposal = store.proposeIntegration(
    {
      taskId,
      goalId,
      branch: goalBranch(goalId),
      ...pin,
      changedPaths: [`src/${token}@example.ts`],
      review: { result: "pass", notes: `Example: ${token}` },
    },
    review,
  );
  const display = await operatorProposal(store, state.root, proposal.id);
  assert.ok(isProposal(display));
  assert.partialDeepStrictEqual(display, {
    digest: proposal.digest,
    maskedFields: ["findings"],
    changedPaths: { withheld: true },
    diffStat: { withheld: true },
    modelText: { verdict: "pass", findings: "Example: ［伏せ字］" },
  });
  assert.ok(!JSON.stringify(display).includes(token));
});

test("an integrating Task reads as awaiting integration, not running", () => {
  using state = orchestratorFixture("lo-read-");
  const { store } = state;
  const { approve, goalId, task } = setup(store);
  const id = task("T");
  store.claimTask(id);
  const review = store.createExecution({
    taskId: id,
    actor: "Reviewer",
    mode: "review",
    requestedBy: host,
  }).id;
  store.startExecution(review);
  const pin = { base, candidate: "b".repeat(40), digest: "c".repeat(64) };
  store.finishExecution(review, "succeeded", { review: "pass", pin });
  const integration = store.proposeIntegration(
    {
      taskId: id,
      goalId,
      branch: goalBranch(goalId),
      ...pin,
      changedPaths: ["src/a.ts"],
      review: { result: "pass" },
    },
    review,
  );
  approve(integration);
  const { approvalId } = store.approvedIntegration(integration.id);
  store.beginIntegration(integration.id, integration.digest, approvalId);
  assert.equal(operatorTask(store, id)?.stage, "awaiting-integration");
  store.finishIntegration(integration.id, "uncertain", "x");
  assert.equal(operatorTask(store, id)?.stage, "awaiting-integration");
  assert.ok(operatorGoalList(store)[0]);
});

test("a budget overrun stops being a current problem after a retry", () => {
  using state = orchestratorFixture("lo-read-");
  const { store } = state;
  const { task } = setup(store);
  const id = task("F");
  store.claimTask(id);
  const run = store.createExecution({
    taskId: id,
    actor: "Executor",
    mode: "task",
    requestedBy: host,
  }).id;
  store.startExecution(run);
  store.finishExecution(run, "failed", { tokens: 900 });
  store.failTask(id, "budget-exceeded");
  assert.ok(
    operatorProblems(store).some(
      (problem) =>
        problem.taskId === id && problem.kind === "execution-over-budget",
    ),
  );
  store.retryTask(id, 0);
  store.claimTask(id);
  assert.deepEqual(
    operatorProblems(store).filter((problem) => problem.taskId === id),
    [],
  );
});

test("Task detail and journal bound package changes and retain totals", () => {
  using state = orchestratorFixture("lo-read-package-diff-");
  const { store } = state;
  const id = setup(store).task("Dependencies");
  assert.ok(store.claimTask(id));
  const review = store.createExecution({
    taskId: id,
    actor: "Reviewer",
    mode: "review",
    requestedBy: host,
  }).id;
  store.startExecution(review);
  const packageDiff = {
    added: Array.from(
      { length: 320 },
      (_, index) => `@scope/package-${index}@1.0.0`,
    ),
    removed: Array.from({ length: 80 }, (_, index) => `removed-${index}@2.0.0`),
    changed: Array.from({ length: 96 }, (_, index) => ({
      name: `changed-${index}`,
      from: ["1.0.0", "1.1.0", "1.2.0", "1.3.0", "1.4.0"],
      to: ["2.0.0", "3.0.0"],
    })),
  };
  store.recordTaskPackageDiff(review, packageDiff);
  const expected = {
    added: packageDiff.added.slice(0, 64),
    removed: packageDiff.removed.slice(0, 64),
    changed: packageDiff.changed
      .slice(0, 64)
      .map((row) => ({ ...row, from: row.from.slice(0, 4) })),
    totals: { added: 320, removed: 80, changed: 96 },
  };
  assert.deepEqual(store.taskPackageDiff(id), expected);
  assert.deepEqual(operatorTask(store, id)?.packageDiff, expected);
  const evidence = JSON.stringify(
    store.listEvents({ subjectId: review, limit: 100 }),
  );
  assert.ok(!evidence.includes("package-319"));
  assert.ok(!evidence.includes("removed-79"));
  assert.ok(!evidence.includes("changed-95"));
});

test("Workplace reads Task retirements, replacement links, and change availability", async () => {
  using fixture = orchestratorFixture("lo-read-retire-");
  const { store } = fixture;
  const { goalId, task } = setup(store);
  const failed = task("Failed");
  const dependent = task("Dependent", ["src/b.ts"], [failed]);
  const flags = { canWithdraw: true, canSupersede: true };
  const unavailable = { canWithdraw: false, canSupersede: false };
  assert.partialDeepStrictEqual(operatorTask(store, dependent), flags);
  assert.equal(operatorProblems(store).length, 0);
  assert.ok(store.claimTask(failed));
  assert.partialDeepStrictEqual(operatorTask(store, failed), unavailable);
  store.failTask(failed, "prompt-too-large");
  assert.partialDeepStrictEqual(operatorTask(store, failed), flags);
  assert.partialDeepStrictEqual(operatorProblems(store), [
    { taskId: failed, ...flags },
  ]);
  assert.doesNotMatch(operatorProblems(store)[0]!.detail, /再試行できます/);
  const statusEvent = store
    .listEvents({ subjectId: failed, limit: 10 })
    .find(({ kind }) => kind === "task.status");
  assert.ok(statusEvent);
  assert.partialDeepStrictEqual(statusEvent.data, { status: "failed" });
  for (const entry of [
    operatorGoal(store, goalId),
    operatorGoalList(store)[0],
  ]) {
    assert.partialDeepStrictEqual(entry?.nextAction, {
      kind: "failed",
      task: {
        id: failed,
        status: "failed",
        ...flags,
        failedAt: statusEvent.at,
      },
    });
  }

  const blocked = store.previewWithdrawTask(failed);
  assert.deepEqual(blocked.dependents, [
    { id: dependent, ref: "G1-2", title: "Dependent", status: "registered" },
  ]);
  const input = { addedPaths: ["package.json"] };
  const session = store.startSession("Concierge", "test-runtime");
  store.draftTaskSupersede(failed, input, session.id);
  assert.partialDeepStrictEqual(operatorGoal(store, goalId)?.nextAction, {
    kind: "failed",
    task: { id: failed, supersedeDraft: true },
  });
  const { confirm, revision } = store.previewSupersedeTask(failed, input);
  const { replacementTaskId, replacementRef } = await store.supersedeTask(
    failed,
    { ...input, confirm, revision },
    "operator-ui",
  );
  const replacement = { id: replacementTaskId, ref: replacementRef };
  const withdrawn = { kind: "withdrawn" };
  const superseded = { kind: "superseded", replacement };
  const source = { id: failed, ref: "G1-1" };
  const withdrawal = store.previewWithdrawTask(dependent);
  store.withdrawTask(
    dependent,
    {
      confirm: withdrawal.confirm,
      revision: withdrawal.revision,
    },
    "operator-ui",
  );
  assert.partialDeepStrictEqual(operatorGoal(store, goalId), {
    tasks: [
      { id: failed, retired: superseded },
      { id: dependent, retired: withdrawn },
      { ...replacement, supersedes: source },
    ],
    progress: { total: 3, done: 0, retired: 2 },
  });
  assert.partialDeepStrictEqual(operatorTask(store, failed), {
    retired: superseded,
    ...unavailable,
  });
  assert.partialDeepStrictEqual(operatorTask(store, dependent), {
    retired: withdrawn,
    ...unavailable,
  });
  assert.partialDeepStrictEqual(operatorTask(store, replacement.id), {
    supersedes: source,
    ...flags,
  });
  assert.deepEqual(operatorProblems(store), []);
  assert.partialDeepStrictEqual(operatorProblems(store, true), [
    { taskId: failed, ...unavailable },
  ]);
});

test("Workplace shows why a Concierge draft stays with the operator while recovery is enabled", async () => {
  using fixture = orchestratorFixture("lo-read-concierge-draft-");
  const { store, root } = fixture;
  const id = setup(store).task("Failed");
  assert.ok(store.claimTask(id));
  store.failTask(id, "no-changes");
  const session = store.startSession("Concierge", "test-runtime");
  store.draftTaskSupersede(id, { addedPaths: ["docs/a.md"] }, session.id);
  const off = (await readOperatorTask(store, root, id))?.supersedeDraft;
  assert.ok(off);
  assert.equal(Object.hasOwn(off, "conciergeRefusal"), false);
  store.recordConciergeActionsSetting(["recovery"]);
  assert.partialDeepStrictEqual(
    (await readOperatorTask(store, root, id))?.supersedeDraft,
    { conciergeRefusal: "outside-goal-scope", addedFiles: ["docs/a.md"] },
  );
});

test("Workplace reads the verification environment next step on every failure surface", () => {
  using fixture = orchestratorFixture("lo-read-failure-guide-");
  const { store } = fixture;
  const { goalId, task } = setup(store);
  const id = task("Missing verification environment");
  assert.ok(store.claimTask(id));
  store.failTask(id, "env-missing", undefined, "Verification");

  const next = environmentMissingReason(true);
  assert.equal(operatorTask(store, id)?.failure?.next, next);
  assert.equal(operatorProblems(store)[0]?.detail, next);
  for (const goal of [operatorGoal(store, goalId), operatorGoalList(store)[0]])
    assert.partialDeepStrictEqual(goal?.nextAction, { kind: "failed", next });
});

test("Task change availability closes when a Goal PR is open or merged", () => {
  using fixture = orchestratorFixture("lo-read-retire-pr-");
  const { store } = fixture;
  const { goalId, task } = setup(store);
  const failed = task("Failed");
  const registered = task("Registered");
  assert.ok(store.claimTask(failed));
  store.failTask(failed, "test-failed");

  for (const state of ["open", "merged"] as const) {
    store.recordGoalPublish(goalId, "publish.polled", {
      destination: {
        remote: "origin",
        repository: "fixture/example",
        base: "main",
        branch: remoteGoalBranch(store.getGoal(goalId)!),
      },
      head: base,
      phase: "complete",
      pr: {
        number: 1,
        url: "https://example.invalid/pr/1",
        state,
        head: base,
        autoMerge: "off",
      },
    });
    const flags = { canWithdraw: false, canSupersede: false };
    assert.partialDeepStrictEqual(operatorTask(store, failed), flags);
    assert.partialDeepStrictEqual(operatorTask(store, registered), flags);
    assert.partialDeepStrictEqual(operatorProblems(store, true), [
      { taskId: failed, ...flags },
    ]);
  }
});
