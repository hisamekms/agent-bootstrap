import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import {
  canonicalJson,
  contentDigest,
  goalBranch,
  type IntegrationContent,
  validateTaskContent,
} from "../src/local-orchestrator/model.ts";
import {
  operatorGoal,
  operatorGoalList,
  operatorProblems,
  operatorTask,
  readOperatorProblems,
  readOperatorTask,
} from "../src/local-orchestrator/operator-read.ts";
import {
  conciergeInbox,
  projectInbox,
} from "../src/local-orchestrator/inbox.ts";
import { screenOperatorReadReply } from "../src/local-orchestrator/operator-api.ts";
import {
  answerFromPanel,
  answerManyFromPanel,
  parsePanelAnswer,
} from "../src/local-orchestrator/proposal-answer.ts";
import {
  type Answerer,
  type OrchestratorStore,
} from "../src/local-orchestrator/store.ts";
import { integrateApprovedProposal } from "../src/local-orchestrator/tasks.ts";
import { remoteGoalBranch } from "../src/publish/journal.ts";
import {
  openTestStore,
  orchestratorFixture,
} from "./local-orchestrator-fixture.ts";

const host = { kind: "host" } as const;
const operator = { kind: "operator" } as const;
const human = { kind: "human", channel: "operator-ui" } as const;
const delegate = {
  kind: "human",
  delegate: {
    agent: "claude-code",
    session: "fixture",
    authorization: "fixture",
  },
} as const;
const budgets = { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 };
const goalContent = {
  title: "Goal",
  description: "",
  acceptance: ["Pass"],
  scope: {
    paths: ["src/"],
    profiles: ["base"],
    actors: ["Executor"],
    maxTasks: 3,
    budgets,
  },
};
const taskContent = {
  title: "Task",
  description: "",
  acceptance: ["Pass"],
  actor: "Executor",
  profile: "base",
  paths: ["src/a.ts"],
  dependsOn: [],
  budgets,
};
const grant = { addedPaths: ["package.json"] };
const edit = { addedPaths: [], description: "Updated instructions" };
const base = "a".repeat(40);
type Store = OrchestratorStore;
type Proposal = { id: string; digest: string };
type Database = {
  exec(sql: string): void;
  query(sql: string): {
    all(): unknown[];
    get(...parameters: string[]): unknown;
    run(...parameters: string[]): void;
  };
  [Symbol.dispose](): void;
};
const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (filename: string) => Database;
};

function approve(store: Store, row: Proposal, answerer: Answerer = human) {
  return store.decide(row.id, {
    digest: row.digest,
    decision: "approve",
    answerer,
  });
}

function goal(store: Store) {
  return approve(store, store.proposeGoal(goalContent, operator)).goalId!;
}

function register(store: Store, goalId: string, overrides: object = {}) {
  const result = store.proposeTask(
    { ...taskContent, goalId, ...overrides },
    host,
  );
  if (result.status === "registered") return result.taskId;
  return approve(store, result).taskId!;
}

function fail(store: Store, id: string) {
  assert.ok(store.claimTask(id));
  store.failTask(id, "path-violation", [
    { path: "package.json", symlink: false },
  ]);
}

function withdraw(store: Store, id: string) {
  const { confirm, revision } = store.previewWithdrawTask(id);
  return store.withdrawTask(id, { confirm, revision }, "operator-ui");
}

function supersede(
  store: Store,
  id: string,
  input: Parameters<Store["previewSupersedeTask"]>[1] = edit,
) {
  const { confirm, revision } = store.previewSupersedeTask(id, input);
  return store.supersedeTask(
    id,
    { ...input, confirm, revision },
    "operator-ui",
  );
}

function integrateProposal(
  store: Store,
  taskId: string,
  changedPaths = ["src/a.ts"],
  evidence: Pick<IntegrationContent, "verified" | "symlinks"> = {
    verified: true,
    symlinks: [],
  },
) {
  const { goalId } = store.getTask(taskId)!;
  assert.ok(store.claimTask(taskId));
  const execution = store.createExecution({
    taskId,
    actor: "Reviewer",
    mode: "review",
    requestedBy: host,
  });
  store.startExecution(execution.id);
  const pin = {
    base: store.goalIntegrationHead(goalId) ?? base,
    candidate: "b" + randomUUID().replaceAll("-", "") + "0000000",
    digest: "c".repeat(64),
  };
  store.finishExecution(execution.id, "succeeded", { review: "pass", pin });
  return store.proposeIntegration(
    {
      taskId,
      goalId,
      branch: goalBranch(goalId),
      ...pin,
      changedPaths,
      ...evidence,
      review: { result: "pass" },
    },
    execution.id,
  );
}

function finishIntegration(store: Store, proposal: Proposal) {
  const { approvalId } = store.approvedIntegration(proposal.id);
  store.beginIntegration(proposal.id, proposal.digest, approvalId);
  store.assertIntegrationAuthorization(proposal.id, approvalId);
  store.finishIntegration(proposal.id, "completed", "fixture");
}

function runTask(store: Store, id: string) {
  const proposal = integrateProposal(store, id);
  approve(store, proposal);
  finishIntegration(store, proposal);
}

function counts(db: Database) {
  return db
    .query(
      `SELECT
    (SELECT count(*) FROM proposals) AS proposals,
    (SELECT count(*) FROM approvals) AS approvals,
    (SELECT count(*) FROM tasks) AS tasks,
    (SELECT count(*) FROM task_supersessions) AS supersessions,
    (SELECT count(*) FROM task_withdrawals) AS withdrawals,
    (SELECT count(*) FROM events) AS events`,
    )
    .get();
}

test("supersedes is optional canonical content, and ordinary proposals and answers reject it", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const goalId = goal(store);
  const ordinary = { ...taskContent, goalId };
  const existing = register(store, goalId);
  const extra = { ...ordinary, supersedes: existing };
  assert.equal(
    canonicalJson(validateTaskContent(ordinary)),
    canonicalJson(ordinary),
  );
  assert.equal(
    contentDigest(validateTaskContent(ordinary)),
    contentDigest(ordinary),
  );
  assert.deepEqual(validateTaskContent(extra), extra);
  assert.notEqual(contentDigest(extra), contentDigest(ordinary));
  for (const origin of [
    operator,
    host,
    ...(
      ["Planner", "Concierge", "Executor", "Reviewer", "Researcher"] as const
    ).map((actor) => ({ kind: "actor", actor }) as const),
  ]) {
    assert.throws(() => store.proposeTask(extra, origin), {
      code: "task-constraints",
    });
  }
  store.setGoalPolicy(goalId, "task-registration", "agent", "operator-ui");
  const pending = store.proposeTask(ordinary, operator);
  assert.equal(pending.status, "pending");
  using db = new Database(state.filename);
  db.query(
    "UPDATE proposals SET content_json = ?, digest = ? WHERE id = ?",
  ).run(canonicalJson(extra), contentDigest(extra), pending.id);
  assert.throws(
    () => approve(store, { id: pending.id, digest: contentDigest(extra) }),
    { code: "task-constraints" },
  );
  const answer = parsePanelAnswer({
    id: pending.id,
    digest: contentDigest(extra),
    decision: "approve",
    takeover: true,
  });
  assert.deepEqual(await answerFromPanel(store, state.root, answer), {
    id: pending.id,
    error: { code: "task-constraints" },
  });
  store.setGoalPolicy(goalId, "task-registration", "human", "operator-ui");
  assert.deepEqual(
    await answerManyFromPanel(store, state.root, {
      answers: [
        { id: pending.id, digest: contentDigest(extra), decision: "approve" },
      ],
    }),
    [{ id: pending.id, error: { code: "task-constraints" } }],
  );
  assert.equal(store.getProposal(pending.id)?.status, "pending");
  assert.equal(store.listTasks(goalId).length, 1);
});

for (const source of ["registered", "failed"] as const) {
  test(`withdraw and supersede accept ${source} Tasks and close old problems`, async () => {
    using state = orchestratorFixture("lo-supersede-");
    const { store } = state;
    const id = goal(store);
    const old = register(store, id);
    const removed = register(store, id);
    if (source === "failed") {
      fail(store, old);
      fail(store, removed);
      assert.equal(store.inboxRows(false, "", true).length, 2);
    }
    const receipt = await supersede(store, old, grant);
    const replacement = store.getTask(receipt.replacementTaskId)!;
    assert.equal(replacement.status, "registered");
    assert.deepEqual(replacement.content, {
      ...store.getTask(old)!.content,
      paths: ["src/a.ts", "package.json"],
      supersedes: old,
    });
    using db = new Database(state.filename);
    assert.deepEqual(
      db
        .query(
          `
      SELECT answerer_json FROM approvals WHERE proposal_id = ?
    `,
        )
        .get(receipt.proposalId),
      { answerer_json: canonicalJson(human) },
    );
    assert.partialDeepStrictEqual(
      store.getProposalDetails(receipt.proposalId),
      {
        status: "approved",
        gate: "task-registration",
        origin: operator,
        digest: receipt.digest,
        policy: "human",
        invariant: "scope-exception",
      },
    );
    assert.deepEqual(receipt.scopeDelta, {
      addedPaths: ["package.json"],
      outsideGoalScope: ["package.json"],
    });
    assert.partialDeepStrictEqual(
      store.listEvents({ subjectId: old, limit: 2 }),
      [
        {
          kind: "task.superseded",
          data: {
            origin: { kind: "operator", channel: "operator-ui" },
            source: "operator",
            replacementTaskId: replacement.id,
            proposalId: receipt.proposalId,
            digest: receipt.digest,
            scopeDelta: receipt.scopeDelta,
          },
        },
        {
          kind: "task.status",
          data: { status: "cancelled", code: "superseded" },
        },
      ],
    );
    withdraw(store, removed);
    assert.partialDeepStrictEqual(
      store.listEvents({ subjectId: removed, limit: 2 }),
      [
        {
          kind: "task.withdrawn",
          data: { origin: { kind: "operator", channel: "operator-ui" } },
        },
        {
          kind: "task.status",
          data: { status: "cancelled", code: "withdrawn" },
        },
      ],
    );
    for (const retired of [old, removed]) {
      assert.equal(operatorTask(store, retired)?.canRetry, false);
      assert.throws(() => store.retryTask(retired, 0), {
        code: "invalid-transition",
      });
    }
    assert.deepEqual(store.inboxRows(false, "", true), []);
    assert.deepEqual(
      store.inboxRows(false, "").filter((row) => row.kind === "task-failed"),
      [],
    );
  });
}

test("both primitives decline every other source state and an inactive Goal", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const goalId = goal(store);
  const taskId = register(store, goalId);
  using db = new Database(state.filename);
  for (const status of [
    "running",
    "awaiting-integration",
    "awaiting-host-check",
    "succeeded",
    "cancelled",
  ]) {
    db.query("UPDATE tasks SET status = ? WHERE id = ?").run(status, taskId);
    assert.throws(
      () =>
        store.withdrawTask(
          taskId,
          { confirm: "", revision: "" },
          "operator-ui",
        ),
      { code: "invalid-transition" },
    );
    await assert.rejects(
      store.supersedeTask(
        taskId,
        { ...edit, confirm: "", revision: "" },
        "operator-ui",
      ),
      { code: "invalid-transition" },
    );
  }
  db.query("UPDATE goals SET status = 'cancelled' WHERE id = ?").run(goalId);
  assert.throws(() => store.previewWithdrawTask(taskId), {
    code: "goal-inactive",
  });
  assert.throws(() => store.previewSupersedeTask(taskId, edit), {
    code: "goal-inactive",
  });
});

test("channel and confirmation are required, and retry invalidates old confirmations", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = register(store, goal(store));
  fail(store, id);
  const { confirm, revision } = store.previewWithdrawTask(id);
  const withdrawal = { confirm, revision };
  const replacement = store.previewSupersedeTask(id, grant);
  assert.equal(withdrawal.confirm, "withdraw-task G1-1 0");
  assert.equal(
    replacement.confirm,
    `supersede-task G1-1 ${replacement.digest.slice(0, 12)}`,
  );
  assert.equal(replacement.digest, contentDigest(replacement.content));
  assert.throws(() => store.withdrawTask("not-found", withdrawal, "cli"), {
    code: "task-change-channel",
  });
  await assert.rejects(
    store.supersedeTask(
      "not-found",
      {
        ...grant,
        confirm: replacement.confirm,
        revision: replacement.revision,
      },
      "cli",
    ),
    { code: "task-change-channel" },
  );
  assert.throws(
    () =>
      store.withdrawTask(
        id,
        { ...withdrawal, confirm: withdrawal.confirm + " " },
        "operator-ui",
      ),
    { code: "confirmation-mismatch" },
  );
  await assert.rejects(
    store.supersedeTask(
      id,
      { ...grant, confirm: "wrong", revision: replacement.revision },
      "operator-ui",
    ),
    { code: "confirmation-mismatch" },
  );
  await assert.rejects(
    store.supersedeTask(
      id,
      {
        ...grant,
        description: "Different",
        confirm: replacement.confirm,
        revision: replacement.revision,
      },
      "operator-ui",
    ),
    { code: "confirmation-mismatch" },
  );
  store.retryTask(id, 0);
  assert.equal(store.previewWithdrawTask(id).confirm, "withdraw-task G1-1 1");
  assert.throws(() => store.withdrawTask(id, withdrawal, "operator-ui"), {
    code: "confirmation-mismatch",
  });
  await assert.rejects(
    store.supersedeTask(
      id,
      {
        ...grant,
        confirm: replacement.confirm,
        revision: replacement.revision,
      },
      "operator-ui",
    ),
    { code: "confirmation-mismatch" },
  );
  // The same grant can be previewed again; the fresh preview pins the new state.
  const updated = store.previewSupersedeTask(id, grant);
  assert.equal(updated.confirm, replacement.confirm);
  assert.notEqual(updated.revision, replacement.revision);
  const receipt = await store.supersedeTask(
    id,
    { ...grant, confirm: updated.confirm, revision: updated.revision },
    "operator-ui",
  );
  assert.ok(receipt.replacementTaskId);
});

test("supersede rechecks the source after an asynchronous credential scan", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = register(store, goal(store));
  const { confirm, revision } = store.previewSupersedeTask(id, grant);
  await assert.rejects(
    store.supersedeTask(
      id,
      { ...grant, confirm, revision },
      "operator-ui",
      async () => {
        fail(store, id);
        store.retryTask(id, 0);
      },
    ),
    { code: "confirmation-mismatch" },
  );
  assert.equal(store.getTask(id)?.retries, 1);
  assert.equal(store.listTasks(store.getTask(id)!.goalId).length, 1);
});

test("a preview stays valid across a store reopen while the source is unchanged", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const taskId = register(state.store, goal(state.store));
  const { confirm, revision } = state.store.previewSupersedeTask(taskId, grant);
  state.store.close();
  using reopened = openTestStore(state.filename);
  assert.ok(
    (
      await reopened.store.supersedeTask(
        taskId,
        { ...grant, confirm, revision },
        "operator-ui",
      )
    ).replacementTaskId,
  );
});

test("a toolchain change between preview and confirm fails closed", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const goalId = approve(
    state.store,
    state.store.proposeGoal(
      {
        ...goalContent,
        scope: { ...goalContent.scope, profiles: ["bun"] },
      },
      operator,
    ),
  ).goalId!;
  const taskId = register(state.store, goalId, { profile: "bun" });
  const { confirm, revision } = state.store.previewSupersedeTask(taskId, edit);
  state.store.close();
  using reopened = openTestStore(state.filename, "bun-glibc");
  const before = (() => {
    using db = new Database(state.filename);
    return counts(db);
  })();
  assert.throws(() => reopened.store.previewSupersedeTask(taskId, edit), {
    code: "toolchain-profile",
  });
  await assert.rejects(
    reopened.store.supersedeTask(
      taskId,
      { ...edit, confirm, revision },
      "operator-ui",
    ),
    { code: "toolchain-profile" },
  );
  using db = new Database(state.filename);
  assert.deepEqual(counts(db), before);
  assert.equal(reopened.store.getTask(taskId)?.status, "registered");
});

test("a supersession audit failure rolls back all writes", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = register(store, goal(store));
  fail(store, id);
  const before = store.getTask(id);
  const { confirm, revision } = store.previewSupersedeTask(id, grant);
  using db = new Database(state.filename);
  db.exec(`CREATE TRIGGER abort_supersession BEFORE INSERT ON events
    WHEN NEW.kind = 'task.superseded'
    BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END`);
  const original = counts(db);
  await assert.rejects(
    store.supersedeTask(id, { ...grant, confirm, revision }, "operator-ui"),
    { code: "write-failed" },
  );
  assert.deepEqual(counts(db), original);
  assert.deepEqual(store.getTask(id), before);
});

test("Task and pending proposal dependents block withdraw by either ID", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = goal(store);
  const source = register(store, id);
  const proposalId = store.getTask(source)!.proposalId;
  const linked = register(store, id, {
    title: "Registered",
    dependsOn: [source],
  });
  const pending = store.proposeTask(
    {
      ...taskContent,
      goalId: id,
      title: "Pending",
      paths: ["other.ts"],
      dependsOn: [proposalId],
    },
    operator,
  );
  assert.equal(pending.status, "pending");
  const preview = store.previewWithdrawTask(source);
  const { confirm, revision } = preview;
  assert.deepEqual(preview.dependents, [
    { id: linked, ref: "G1-2", title: "Registered", status: "registered" },
    { id: pending.id, ref: null, title: "Pending", status: "pending" },
  ]);
  assert.throws(
    () => store.withdrawTask(source, { confirm, revision }, "operator-ui"),
    { code: "task-has-dependents" },
  );
  withdraw(store, linked);
  assert.throws(() => withdraw(store, source), { code: "task-has-dependents" });
  store.decide(pending.id, {
    digest: pending.digest,
    decision: "reject",
    answerer: human,
  });
  assert.equal(withdraw(store, source).status, "cancelled");
});

test("dependency readiness and operator hints follow two supersession links", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = goal(store);
  const old = register(store, id);
  const dependent = register(store, id, {
    dependsOn: [store.getTask(old)!.proposalId],
  });
  const first = await supersede(store, old);
  assert.deepEqual(
    store.readyTasks(10, []).map(({ id }) => id),
    [first.replacementTaskId],
  );
  assert.throws(() => withdraw(store, first.replacementTaskId), {
    code: "task-has-dependents",
  });
  const last = await supersede(store, first.replacementTaskId, {
    ...edit,
    description: "Second revision",
  });
  assert.deepEqual(
    store.readyTasks(10, []).map(({ id }) => id),
    [last.replacementTaskId],
  );
  assert.deepEqual(
    operatorGoal(store, id)?.tasks.find(({ id }) => id === dependent)
      ?.waitingFor,
    [last.replacementRef],
  );
  assert.deepEqual(
    store.activityRows().find(({ taskId }) => taskId === dependent)?.waitingFor,
    [last.replacementRef],
  );
  runTask(store, last.replacementTaskId);
  assert.deepEqual(
    store.readyTasks(10, []).map(({ id }) => id),
    [dependent],
  );
  assert.equal(
    operatorGoal(store, id)?.tasks.find(({ id }) => id === dependent)
      ?.waitingFor,
    undefined,
  );
  assert.equal(
    store.activityRows().find(({ taskId }) => taskId === dependent)?.waitingFor,
    undefined,
  );
});

test("only succeeded and explicitly retired Tasks count toward completion", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = goal(store);
  const ran = register(store, id);
  const unused = register(store, id);
  const before = store.previewWithdrawTask(unused);
  assert.equal(before.goalOutcome, "others-remain");
  runTask(store, ran);
  const after = store.previewWithdrawTask(unused);
  assert.equal(after.confirm, before.confirm);
  assert.notEqual(after.revision, before.revision);
  const { confirm, revision } = before;
  assert.throws(
    () => store.withdrawTask(unused, { confirm, revision }, "operator-ui"),
    { code: "confirmation-mismatch" },
  );
  assert.equal(store.goalIsPublishReady(id), false);
  store.goalPublishOptIn();
  assert.equal(
    store.listEvents({ subjectId: id, limit: 1 })[0]?.kind,
    "publish.awaiting-finish",
  );
  assert.equal(after.goalOutcome, "complete");
  withdraw(store, unused);
  assert.equal(store.goalIsPublishReady(id), true);
  assert.partialDeepStrictEqual(
    operatorGoalList(store).find((row) => row.id === id),
    {
      progress: { total: 2, done: 1, retired: 1 },
      turn: { owner: "done" },
    },
  );

  const allWithdrawn = goal(store);
  const only = register(store, allWithdrawn);
  assert.equal(store.previewWithdrawTask(only).goalOutcome, "no-success");
  withdraw(store, only);
  assert.equal(store.goalIsPublishReady(allWithdrawn), false);

  const discarded = goal(store);
  const beforeDiscard = register(store, discarded);
  const ordinaryCancellation = register(store, discarded);
  runTask(store, beforeDiscard);
  await store.discardGoal(
    discarded,
    store.goalIntegrationHead(discarded),
    async () => {},
  );
  assert.equal(store.getTask(ordinaryCancellation)?.status, "cancelled");
  assert.equal(
    store.goalTurnFacts([discarded]).get(discarded)?.progress.retired,
    undefined,
  );
  assert.equal(store.goalIsPublishReady(discarded), false);
});

test("supersede at maxTasks replaces one slot and withdraw does not free a slot", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = goal(store);
  const old = register(store, id);
  const removed = register(store, id);
  register(store, id);
  await supersede(store, old);
  withdraw(store, removed);
  assert.equal(store.listTasks(id).length, 4);
  const extra = store.proposeTask({ ...taskContent, goalId: id }, operator);
  assert.partialDeepStrictEqual(extra, {
    status: "pending",
    reasons: ["maxTasks"],
  });
  assert.throws(() => approve(store, extra), { code: "task-constraints" });
});

test("rejecting a pending dependent invalidates a withdrawal preview", () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const goalId = goal(store);
  const finished = register(store, goalId);
  const source = register(store, goalId);
  runTask(store, finished);
  const dependent = store.proposeTask(
    { ...taskContent, goalId, paths: ["outside.ts"], dependsOn: [source] },
    operator,
  );
  assert.equal(dependent.status, "pending");
  const { confirm, revision, goalOutcome } = store.previewWithdrawTask(source);
  assert.equal(goalOutcome, "others-remain");
  store.decide(dependent.id, {
    digest: dependent.digest,
    decision: "reject",
    answerer: human,
  });
  assert.throws(
    () => store.withdrawTask(source, { confirm, revision }, "operator-ui"),
    { code: "confirmation-mismatch" },
  );
  assert.equal(store.previewWithdrawTask(source).goalOutcome, "complete");
});

test("supersede preview rejects missing dependencies and exceeded Goal limits", () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const goalId = goal(store);
  const dependency = register(store, goalId);
  const task = register(store, goalId, { dependsOn: [dependency] });
  assert.ok(store.previewSupersedeTask(task, edit).confirm);

  using db = new Database(state.filename);
  const updateStatus = db.query("UPDATE tasks SET status = ? WHERE id = ?");
  updateStatus.run("cancelled", dependency);
  assert.throws(() => store.previewSupersedeTask(task, edit), {
    code: "task-constraints",
  });
  updateStatus.run("registered", dependency);
  db.query(
    "UPDATE goals SET content_json = json_set(content_json, '$.scope.maxTasks', 1) WHERE id = ?",
  ).run(goalId);
  assert.throws(() => store.previewSupersedeTask(task, edit), {
    code: "task-constraints",
  });
});

test("file scopes reject directories, invalid paths, duplicates, too many files and oversized events", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = goal(store);
  const task = register(store, id);
  for (const path of ["src/new/", "outside/"]) {
    assert.throws(
      () => store.previewSupersedeTask(task, { addedPaths: [path] }),
      { code: "scope-grant-directory" },
    );
  }
  for (const paths of [
    [".git/config"],
    [".GIT/x"],
    ["a/.git/b"],
    [".git"],
    [".git./config"],
    ["dir/.git::$INDEX_ALLOCATION"],
    ["src/file.ts:stream"],
    [" src/file.ts"],
    ["src/file.ts "],
    ["src/fi\rle.ts"],
    ["dir/git~1/config"],
    [".g\u200cit/config"],
    ["../a"],
    ["src/a.ts"],
    ["same", "same"],
    Array.from({ length: 9 }, (_, i) => `file${i}`),
    ["x".repeat(3000)],
  ]) {
    assert.throws(
      () => store.previewSupersedeTask(task, { addedPaths: paths }),
      { code: "scope-grant-invalid" },
    );
  }
  assert.throws(
    () => store.previewSupersedeTask(task, { addedPaths: [], description: "" }),
    { code: "task-supersede-unchanged" },
  );
  const outsideDirectory = register(store, id, { paths: ["outside/"] });
  assert.throws(() => store.previewSupersedeTask(outsideDirectory, edit), {
    code: "scope-grant-directory",
  });
});

test("legacy Researcher Tasks surface for human withdrawal or replacement without changing state", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const goalId = goal(store);
  const researcher = register(store, goalId);
  const dependent = register(store, goalId, { dependsOn: [researcher] });
  const unneeded = register(store, goalId);
  {
    using db = new Database(state.filename);
    // Seed data as the previous host stored it, including the proposal digest.
    const goal = store.getGoal(goalId)!;
    const content = {
      ...goal.content,
      scope: { ...goal.content.scope, actors: ["Researcher"] },
    };
    for (const [table, id] of [
      ["goals", goal.id],
      ["proposals", goal.proposalId],
    ]) {
      db.query(
        `UPDATE ${table} SET content_json = ?, digest = ? WHERE id = ?`,
      ).run(canonicalJson(content), contentDigest(content), id!);
    }
    for (const id of [researcher, unneeded]) {
      const task = store.getTask(id)!;
      const content = validateTaskContent({
        ...task.content,
        actor: "Researcher",
        profile: "db",
        paths: [],
      });
      for (const [table, id] of [
        ["tasks", task.id],
        ["proposals", task.proposalId],
      ]) {
        db.query(
          `UPDATE ${table} SET content_json = ?, digest = ? WHERE id = ?`,
        ).run(canonicalJson(content), contentDigest(content), id!);
      }
    }
  }
  const source = { store, target: state.root };
  const label = "Researcher は未対応（取り下げるか置き換えてください）";
  for (const inbox of [projectInbox(source), await conciergeInbox(source)]) {
    assert.partialDeepStrictEqual(
      inbox.find((item) => item.subject.taskId === researcher),
      {
        title: label,
        state: "open",
        weight: "action",
      },
    );
  }
  assert.partialDeepStrictEqual(
    operatorProblems(store).find((row) => row.taskId === researcher),
    {
      code: "actor-unavailable",
      detail: label,
      canRetry: false,
      canWithdraw: true,
      canSupersede: true,
    },
  );
  assert.partialDeepStrictEqual(operatorTask(store, researcher), {
    status: "registered",
    attention: label,
    canRetry: false,
    canWithdraw: true,
    canSupersede: true,
  });
  assert.partialDeepStrictEqual(
    operatorGoalList(store).find((row) => row.id === goalId),
    {
      turn: { owner: "human" },
      progress: { failed: 0 },
    },
  );
  assert.equal(store.claimTask(researcher), null);
  assert.equal(store.claimTask(dependent), null);

  assert.deepEqual(
    store.previewWithdrawTask(researcher).dependents.map(({ id }) => id),
    [dependent],
  );
  assert.throws(() => withdraw(store, researcher), {
    code: "task-has-dependents",
  });
  assert.throws(() => store.previewSupersedeTask(researcher, edit), {
    code: "scope-grant-invalid",
  });
  assert.equal(withdraw(store, unneeded).status, "cancelled");
  const input = { addedPaths: ["src/a.ts"] };
  assert.partialDeepStrictEqual(
    store.previewSupersedeTask(researcher, input).content,
    {
      actor: "Executor",
      profile: "base",
      paths: ["src/a.ts"],
    },
  );
  const { replacementTaskId } = await supersede(store, researcher, input);
  assert.equal(store.getTask(researcher)?.status, "cancelled");
  assert.equal(store.getTask(replacementTaskId)?.content.actor, "Executor");
  assert.deepEqual(operatorProblems(store), []);
  assert.equal(
    projectInbox(source).some(
      (item) => item.state !== "resolved" && item.title === label,
    ),
    false,
  );
  assert.equal(store.claimTask(dependent), null);
  runTask(store, replacementTaskId);
  assert.ok(store.claimTask(dependent));
});

test("supersession cannot inherit legacy paths into a Git control directory", () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = goal(store);
  for (const path of [".git/config", "src/.git./config", "src/git~1/"]) {
    const task = register(store, id, { paths: [path] });
    assert.throws(() => store.previewSupersedeTask(task, edit), {
      code: "scope-grant-invalid",
    });
  }
});

test("out-of-scope entries include inherited exact files", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = goal(store);
  const paths = Array.from({ length: 8 }, (_, i) => `file${i}`);
  const task = register(store, id, { paths });
  assert.throws(() => store.previewSupersedeTask(task, grant), {
    code: "scope-grant-invalid",
  });
  const receipt = await supersede(store, task);
  assert.deepEqual(receipt.scopeDelta, {
    addedPaths: [],
    outsideGoalScope: paths,
  });
  assert.equal(
    store.getProposalDetails(receipt.proposalId)?.invariant,
    "scope-exception",
  );
});

test("supersede credential-scans added paths and each supplied text field before writing", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const task = register(store, goal(store));
  const fakeToken = "sk-ant-" + "x".repeat(28);
  using db = new Database(state.filename);
  const before = counts(db);
  // A configured scanner adds patterns; it never replaces the built-in check.
  for (const scan of [undefined, async () => {}])
    for (const input of [
      { addedPaths: [`src/${fakeToken}.txt`] },
      { addedPaths: [], description: fakeToken },
      { addedPaths: [], acceptance: [fakeToken] },
    ]) {
      const { confirm, revision } = store.previewSupersedeTask(task, input);
      await assert.rejects(
        store.supersedeTask(
          task,
          { ...input, confirm, revision },
          "operator-ui",
          scan,
        ),
        { code: "scope-grant-credential" },
      );
    }
  assert.deepEqual(counts(db), before);
});

test("a Concierge supersede draft refuses credential-like text before writing", () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = register(store, goal(store));
  assert.ok(store.claimTask(id));
  store.failTask(id, "no-changes");
  const session = store.startSession("Concierge", "fixture").id;
  const fakeToken = "sk-ant-" + "x".repeat(28);
  for (const input of [
    { addedPaths: [`src/${fakeToken}.txt`] },
    { addedPaths: [], description: fakeToken },
    { addedPaths: [], acceptance: [fakeToken] },
  ])
    assert.throws(() => store.draftTaskSupersede(id, input, session), {
      code: "credential-leak",
    });
  assert.equal(store.taskSupersedeDraft(id), undefined);
});

test("v15 rebuilds Task retirements from events when reopening v14", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = goal(store);
  const old = register(store, id);
  const other = register(store, id);
  const receipt = await supersede(store, old);
  withdraw(store, other);
  store.close();
  const supersessions = "SELECT * FROM task_supersessions";
  const withdrawals = "SELECT * FROM task_withdrawals";
  const original = (() => {
    using db = new Database(state.filename);
    const rows = [db.query(supersessions).all(), db.query(withdrawals).all()];
    db.exec(
      "DROP TABLE task_supersessions; DROP TABLE task_withdrawals; PRAGMA user_version=14",
    );
    return rows;
  })();
  using reopened = openTestStore(state.filename);
  using db = new Database(state.filename);
  assert.deepEqual(
    [db.query(supersessions).all(), db.query(withdrawals).all()],
    original,
  );
  assert.deepEqual(db.query("PRAGMA user_version").get(), { user_version: 28 });
  assert.deepEqual(db.query("PRAGMA foreign_key_check").all(), []);
  assert.deepEqual(reopened.store.taskDependency(id, old), {
    ref: receipt.replacementRef,
    status: "registered",
  });
});

test("open and merged Goal PRs forbid withdrawal and supersession", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = goal(store);
  const old = register(store, id);
  const { confirm: withdrawConfirm, revision: withdrawRevision } =
    store.previewWithdrawTask(old);
  const { confirm, revision } = store.previewSupersedeTask(old, grant);
  for (const state of ["open", "merged"] as const) {
    store.recordGoalPublish(id, "publish.polled", {
      destination: {
        remote: "origin",
        repository: "fixture/example",
        base: "main",
        branch: remoteGoalBranch(store.getGoal(id)!),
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
    assert.throws(
      () =>
        store.withdrawTask(
          old,
          { confirm: withdrawConfirm, revision: withdrawRevision },
          "operator-ui",
        ),
      { code: "goal-pr-open" },
    );
    await assert.rejects(
      store.supersedeTask(old, { ...grant, confirm, revision }, "operator-ui"),
      { code: "goal-pr-open" },
    );
  }
  assert.equal(store.getTask(old)?.status, "registered");
});

test("queued and running executions and blocked host checks prevent either change", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = goal(store);
  const source = register(store, id);
  const checkTask = register(store, id);
  const { confirm: withdrawConfirm, revision: withdrawRevision } =
    store.previewWithdrawTask(source);
  const { confirm, revision } = store.previewSupersedeTask(source, grant);
  async function rejectChanges(code: string) {
    assert.throws(
      () =>
        store.withdrawTask(
          source,
          { confirm: withdrawConfirm, revision: withdrawRevision },
          "operator-ui",
        ),
      { code },
    );
    await assert.rejects(
      store.supersedeTask(
        source,
        { ...grant, confirm, revision },
        "operator-ui",
      ),
      { code },
    );
  }
  const { id: executionId } = store.createExecution({
    taskId: source,
    actor: "Reviewer",
    mode: "review",
    requestedBy: host,
  });
  await rejectChanges("session-busy");
  store.startExecution(executionId);
  await rejectChanges("session-busy");
  store.finishExecution(executionId, "succeeded");
  using db = new Database(state.filename);
  const { proposalId } = store.getTask(checkTask)!;
  db.query(
    `INSERT INTO host_check_runs
    VALUES (?, ?, 0, 'interrupted', 'fixture', NULL, 123, NULL)`,
  ).run(proposalId, checkTask);
  await rejectChanges("host-check-blocked");
  db.query("UPDATE host_check_runs SET status = 'running', task_id = ?").run(
    source,
  );
  await rejectChanges("session-busy");
});

test("G15 can finish after a scope grant under its integration policy", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  for (let i = 0; i < 14; i++) goal(store);
  const id = goal(store);
  const originalGoal = store.getGoal(id);
  const first = register(store, id);
  const second = register(store, id);
  const third = register(store, id);
  assert.equal(store.getTask(third)?.ref, "G15-3");

  store.setGoalPolicy(id, "integration", "agent", "operator-ui");
  store.setRules(
    [
      {
        id: "delegated-paths",
        name: "Fixture paths",
        gate: "integration",
        action: "agent",
        enabled: true,
        order: 0,
        conditions: { pathsWithin: ["src/**", "package.json"] },
      },
    ],
    "operator-ui",
  );
  store.setTaskIntegrationPolicy(first, "agent", "operator-ui");
  const inScope = integrateProposal(store, first);
  assert.partialDeepStrictEqual(store.getProposalForAgentApproval(inScope.id), {
    policy: "agent",
    source: "operator-task",
  });
  const { id: reviewer } = store.createExecution({
    taskId: first,
    goalId: id,
    actor: "Reviewer",
    mode: "approval",
    requestedBy: host,
    approvalProposalId: inScope.id,
  });
  store.startExecution(reviewer);
  const answerer = {
    kind: "agent",
    executionId: reviewer,
    model: "fixture",
  } as const;
  approve(store, inScope, answerer);
  store.finishExecution(reviewer, "succeeded");
  finishIntegration(store, inScope);

  const secondProposal = integrateProposal(store, second);
  assert.partialDeepStrictEqual(
    store.getProposalForAgentApproval(secondProposal.id),
    { policy: "agent" },
  );
  approve(store, secondProposal, { kind: "human" });
  finishIntegration(store, secondProposal);

  fail(store, third);
  assert.equal(store.goalIsPublishReady(id), false);
  const receipt = await supersede(store, third, grant);
  assert.equal(receipt.replacementRef, "G15-4");
  assert.deepEqual(store.getGoal(id), originalGoal);
  store.setTaskIntegrationPolicy(
    receipt.replacementTaskId,
    "agent",
    "operator-ui",
  );
  const integration = integrateProposal(store, receipt.replacementTaskId, [
    "package.json",
  ]);
  assert.partialDeepStrictEqual(
    store.getProposalForAgentApproval(integration.id),
    {
      policy: "agent",
      source: "operator-task",
    },
  );
  const replacementReviewer = store.createExecution({
    taskId: receipt.replacementTaskId,
    goalId: id,
    actor: "Reviewer",
    mode: "approval",
    requestedBy: host,
    approvalProposalId: integration.id,
  });
  store.startExecution(replacementReviewer.id);
  approve(store, integration, {
    ...answerer,
    executionId: replacementReviewer.id,
  });
  store.finishExecution(replacementReviewer.id, "succeeded");
  assert.equal(store.goalIsPublishReady(id), false);
  finishIntegration(store, integration);
  assert.equal(store.goalIsPublishReady(id), true);
  assert.equal(store.goalUsesAutomaticPublish(id), false);
  assert.partialDeepStrictEqual(
    operatorGoalList(store).find((row) => row.id === id),
    {
      progress: { total: 4, done: 3, retired: 1 },
    },
  );
  const head = store.goalIntegrationHead(id)!;
  store.recordGoalPublish(id, "publish.pr-merged", {
    destination: {
      remote: "origin",
      repository: "fixture/example",
      base: "main",
      branch: remoteGoalBranch(store.getGoal(id)!),
    },
    head,
    pushedHead: head,
    phase: "complete",
    pr: {
      number: 2,
      url: "https://example.invalid/pr/2",
      state: "merged",
      head,
      autoMerge: "off",
    },
  });
  assert.equal(store.getGoal(id)?.status, "done");
});

const legacyAnswerers = [
  ["agent", { kind: "agent", executionId: randomUUID(), model: "fixture" }],
  ["delegate", delegate],
] as const;

async function legacyOutOfScopeFailure(
  state: ReturnType<typeof orchestratorFixture>,
  answerer: (typeof legacyAnswerers)[number][1],
) {
  const { store } = state;
  const id = goal(store);
  const pending = store.proposeTask(
    { ...taskContent, paths: ["package.json"], goalId: id },
    operator,
  );
  assert.throws(() => approve(store, pending, delegate), {
    code: "approval-forbidden",
  });
  const outsideTask = approve(store, pending).taskId!;
  const proposal = integrateProposal(store, outsideTask, ["package.json"]);
  approve(store, proposal);

  // Simulate a legacy row whose recorded identity disagrees with its answerer.
  {
    using db = new Database(state.filename);
    db.query(
      "UPDATE approvals SET answerer_kind = ?, answerer_json = ?, policy = ? WHERE proposal_id = ?",
    ).run(
      answerer.kind === "agent" ? "human" : "agent",
      canonicalJson(answerer),
      "agent",
      proposal.id,
    );
  }
  assert.throws(() => store.approvedIntegration(proposal.id), {
    code: "approval-forbidden",
  });
  assert.equal(store.nextApprovedIntegration(), proposal.id);
  // The refused approval is rejected, so the Task fails and the operator can
  // retry, supersede or withdraw it instead of leaving it stuck.
  await integrateApprovedProposal(store, state.root, proposal.id, true, () => {
    assert.fail("Refused approval reached integration");
  });
  assert.equal(store.getTask(outsideTask)?.status, "failed");
  assert.equal(
    operatorTask(store, outsideTask)?.failure?.code,
    "approval-forbidden",
  );
  assert.equal(store.getProposal(proposal.id)?.status, "approved");
  assert.equal(store.nextApprovedIntegration(), undefined);
  return { id, outsideTask, proposal };
}

for (const [label, answerer] of legacyAnswerers)
  test(`an out-of-Goal integration with mismatched ${label} identity fails as approval-forbidden`, async () => {
    using state = orchestratorFixture("lo-supersede-");
    await legacyOutOfScopeFailure(state, answerer);
  });

for (const [label, answerer] of legacyAnswerers)
  for (const action of ["retry", "supersede", "withdraw"] as const)
    test(`after ${action}, a refused legacy ${label} approval is never picked up again`, async () => {
      using state = orchestratorFixture("lo-supersede-");
      const { store } = state;
      const { outsideTask, proposal } = await legacyOutOfScopeFailure(
        state,
        answerer,
      );
      let next = outsideTask;
      if (action === "retry") store.retryTask(outsideTask, 0);
      else if (action === "supersede")
        next = (await supersede(store, outsideTask)).replacementTaskId;
      else withdraw(store, outsideTask);
      assert.equal(store.nextApprovedIntegration(), undefined);
      if (action === "withdraw") {
        assert.equal(store.getTask(outsideTask)?.status, "cancelled");
        return;
      }
      // A newer approved proposal for the same work runs instead of the old one.
      const fresh = integrateProposal(store, next, ["package.json"]);
      approve(store, fresh);
      assert.equal(store.nextApprovedIntegration(), fresh.id);
      assert.equal(
        store.nextApprovedIntegration(new Set([fresh.id])),
        undefined,
      );
      finishIntegration(store, fresh);
      assert.equal(store.nextApprovedIntegration(), undefined);
      assert.equal(store.getProposal(proposal.id)?.status, "approved");
    });

test("specific integration invariants still require a human answer outside the Goal", () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const goalId = goal(store);
  const path = "package.json";
  const proposal = (verified: boolean, symlinks: string[]) =>
    integrateProposal(
      store,
      register(store, goalId, { paths: [path] }),
      [path],
      { verified, symlinks },
    );
  const unverified = proposal(false, [path]);
  const symlink = proposal(true, [path]);
  const missingEvidence = proposal(true, []);
  using db = new Database(state.filename);
  db.query("DELETE FROM integration_policy_facts WHERE proposal_id = ?").run(
    missingEvidence.id,
  );
  for (const [proposal, invariant] of [
    [unverified, "integration-verification"],
    [symlink, "integration-symlinks"],
    [missingEvidence, "integration-symlink-evidence"],
  ] as const) {
    assert.partialDeepStrictEqual(store.getProposalDetails(proposal.id), {
      invariant,
      humanAnswerRequired: true,
    });
    assert.throws(() => store.getProposalForAgentApproval(proposal.id), {
      code: "approval-forbidden",
    });
  }
});

test("supersession retains an explicit human Task integration policy and Planner category rules", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = goal(store);
  store.setProjectDefaults({ integration: "agent" }, operator);
  const original = register(store, id);
  store.setTaskIntegrationPolicy(original, "human", "operator-ui");
  const changed = await supersede(store, original);
  const humanTask = integrateProposal(store, changed.replacementTaskId);
  assert.partialDeepStrictEqual(humanTask, {
    policy: "human",
    source: "operator-task",
  });
  approve(store, humanTask);
  finishIntegration(store, humanTask);

  const planner = store.proposeTask(
    { ...taskContent, goalId: id, category: "bugfix" },
    { kind: "actor", actor: "Planner" },
  );
  assert.equal(planner.status, "registered");
  if (planner.status !== "registered")
    throw new Error("Expected Task registration");
  store.setRules(
    [
      {
        id: "human-bugfix",
        name: "Human bugfix review",
        gate: "integration",
        action: "human",
        enabled: true,
        order: 0,
        conditions: { pathsWithin: ["src/**"], categories: ["bugfix"] },
      },
    ],
    "operator-ui",
  );
  const next = await supersede(store, planner.taskId);
  assert.partialDeepStrictEqual(
    integrateProposal(store, next.replacementTaskId),
    {
      policy: "human",
      source: "rule",
      ruleId: "human-bugfix",
    },
  );
});

test("out-of-Goal protected paths retain the direct-human route when reopened", () => {
  using state = orchestratorFixture("lo-protected-integration-");
  const { store } = state;
  const goalId = goal(store);
  store.setGoalPolicy(goalId, "integration", "agent", "operator-ui");
  store.configureIntegrationProtectedPaths(() => ["package.json"]);
  const taskId = register(store, goalId, { paths: ["package.json"] });
  const proposal = integrateProposal(store, taskId, ["package.json"]);
  using reopened = openTestStore(state.filename);
  assert.partialDeepStrictEqual(
    reopened.store.getProposalDetails(proposal.id),
    {
      policy: "human",
      invariant: "integration-protected-paths",
    },
  );
  assert.throws(() => approve(reopened.store, proposal, delegate), {
    code: "approval-forbidden",
  });
  approve(reopened.store, proposal);
});

test("host-check pass requires an independent integration decision unless the operator explicitly combines it", () => {
  for (const { combined, changedPath, approved } of [
    { combined: false, changedPath: "src/a.ts", approved: false },
    { combined: true, changedPath: "src/a.ts", approved: true },
    { combined: true, changedPath: "package.json", approved: false },
  ]) {
    using state = orchestratorFixture("lo-supersede-");
    const { store } = state;
    const goalId = goal(store);
    store.setGoalPolicy(goalId, "integration", "agent", "operator-ui");
    const taskId = register(store, goalId, { paths: [changedPath] });
    assert.ok(store.claimTask(taskId));
    const pin = { base, candidate: "b".repeat(40), digest: "c".repeat(64) };
    for (const mode of ["verification", "review"] as const) {
      const { id } = store.createExecution({
        taskId,
        actor: "Reviewer",
        mode,
        requestedBy: host,
      });
      store.startExecution(id);
      store.finishExecution(id, "succeeded", {
        pin,
        ...(mode === "review" && { review: "pass" }),
      });
    }
    const executionId = store
      .recentTaskExecutions(taskId)
      .find(({ mode }) => mode === "review")!.id;
    const hostCheck = {
      digest: "d".repeat(64),
      protectedPaths: changedPath === "package.json" ? [changedPath] : [],
      checks: [
        {
          name: "fixture",
          declarationDigest: "e".repeat(64),
          matchedPaths: [changedPath],
          argv: ["/fixture"],
          envNames: [],
          keychainServices: [],
          vmCount: 0,
        },
      ],
    };
    const hostProposalId = store.proposeHostCheck(
      {
        taskId,
        goalId,
        branch: goalBranch(goalId),
        ...pin,
        changedPaths: [changedPath],
        verified: true,
        symlinks: [],
        review: { result: "pass" },
        hostCheck,
      },
      executionId,
    );
    const { digest } = store.getProposal(hostProposalId)!;
    store.decide(hostProposalId, {
      digest,
      approvalDigest: hostCheck.digest,
      acknowledgeExposure: true,
      decision: "approve",
      answerer: human,
      ...(combined && {
        integrateOnPass: { acknowledgeProtected: hostCheck.protectedPaths },
      }),
    });
    store.beginHostCheck(hostProposalId, 0, null);
    assert.equal(
      store.recordHostCheck(
        hostProposalId,
        {
          exitStatus: 0,
          timedOut: false,
          durationMs: 1,
          stdoutDigest: "0".repeat(64),
          stderrDigest: "0".repeat(64),
          tail: "",
        },
        false,
      ),
      false,
    );
    store.finishHostChecks(hostProposalId);
    const integration = store
      .listProposals()
      .find(({ kind }) => kind === "integration")!;
    const details = store.getProposalDetails(integration.id);
    assert.equal(details?.status, approved ? "approved" : "pending");
    assert.deepEqual(
      store.combinedHostCheckProtectedPaths(integration.id),
      combined ? hostCheck.protectedPaths : undefined,
    );
    if (changedPath === "package.json") {
      assert.partialDeepStrictEqual(details, {
        policy: "human",
        source: "invariant",
        invariant: "integration-protected-paths",
        humanAnswerRequired: true,
      });
      assert.throws(() => store.getProposalForAgentApproval(integration.id), {
        code: "approval-forbidden",
      });
      assert.throws(() => approve(store, integration, delegate), {
        code: "approval-forbidden",
      });
    }
    if (!approved) {
      store.decide(integration.id, {
        digest: integration.digest,
        decision: "approve",
        answerer: human,
        ...(details?.policy === "agent" && { takeover: true }),
      });
    }
    finishIntegration(store, integration);
  }
});

test("v17 migrates v15 and keeps one pending draft across store reopens", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = register(store, goal(store));
  assert.ok(store.claimTask(id));
  store.failTask(id, "no-changes");
  store.close();
  using db = new Database(state.filename);
  db.exec("DROP TABLE task_supersede_drafts; PRAGMA user_version=15");
  const existingPreview = (() => {
    using reopened = openTestStore(state.filename);
    const { store } = reopened;
    assert.equal(store.taskSupersedeDraft(id), undefined);
    const session = store.startSession("Concierge", "fixture").id;
    const preview = store.previewSupersedeTask(id, grant);
    store.draftTaskSupersede(id, edit, session);
    store.draftTaskSupersede(id, grant, session);
    assert.equal(
      store.previewSupersedeTask(id, grant).revision,
      preview.revision,
    );
    return preview;
  })();
  assert.deepEqual(db.query("PRAGMA user_version").get(), { user_version: 28 });
  assert.equal(db.query("SELECT * FROM task_supersede_drafts").all().length, 1);
  using reopened = openTestStore(state.filename);
  const draft = reopened.store.taskSupersedeDraft(id);
  assert.ok(draft);
  assert.deepEqual(draft, { addedFiles: grant.addedPaths, at: draft.at });

  const readTask = (scan?: Parameters<typeof readOperatorTask>[3]) =>
    readOperatorTask(reopened.store, state.root, id, scan);
  const task = await readTask();
  assert.ok(task);
  assert.deepEqual(task.supersedeDraft, draft);
  await screenOperatorReadReply(
    "task.get",
    task,
    JSON.stringify(task),
    async (...sources) => {
      if (
        sources.some(
          (source) =>
            typeof source === "string" &&
            source.includes('"goalId"') &&
            source.includes('"supersedeDraft"'),
        )
      )
        throw new Error("credential-leak");
    },
  );
  assert.equal(task.supersedeDraft, undefined);
  assert.equal(
    (
      await readTask(async () => {
        throw new Error("credential-leak");
      })
    )?.supersedeDraft,
    undefined,
  );
  assert.partialDeepStrictEqual(
    (await readOperatorProblems(reopened.store, state.root))[0],
    {
      taskId: id,
      supersedeDraft: true,
    },
  );

  const { confirm, revision } = existingPreview;
  await assert.rejects(
    reopened.store.supersedeTask(id, { ...grant, confirm, revision }, "cli"),
    { code: "task-change-channel" },
  );
  assert.deepEqual(reopened.store.taskSupersedeDraft(id), draft);
  await reopened.store.supersedeTask(
    id,
    { ...grant, confirm, revision },
    "operator-ui",
  );
  assert.equal(reopened.store.taskSupersedeDraft(id), undefined);
  assert.deepEqual(db.query("SELECT * FROM task_supersede_drafts").all(), []);
});

test("withdraw and retry delete the draft, and later Task activity hides it", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const goalId = goal(store);
  const session = store.startSession("Concierge", "fixture").id;
  using db = new Database(state.filename);
  const drafts = () =>
    db.query("SELECT task_id FROM task_supersede_drafts").all();
  for (const retire of [
    withdraw,
    (store: Store, id: string) => store.retryTask(id, 0),
  ]) {
    const id = register(store, goalId);
    fail(store, id);
    store.draftTaskSupersede(id, edit, session);
    retire(store, id);
    assert.equal(store.taskSupersedeDraft(id), undefined);
    assert.deepEqual(drafts(), []);
  }
  const id = register(store, goalId);
  fail(store, id);
  store.draftTaskSupersede(id, edit, session);
  const draft = store.taskSupersedeDraft(id);
  assert.ok(draft);
  store.setTaskIntegrationPolicy(id, "human", "operator-ui");
  assert.equal(store.taskSupersedeDraft(id), undefined);
  assert.deepEqual(drafts(), [{ task_id: id }]);
});

test("supersede provenance requires current evidence without changing confirmation", async () => {
  for (const source of [
    "operator",
    "concierge-draft",
    "worker-signal",
  ] as const) {
    using state = orchestratorFixture("lo-supersede-source-");
    const { store } = state;
    const id = register(store, goal(store));
    assert.ok(store.claimTask(id));
    if (source === "worker-signal") {
      const { id: executionId } = store.createExecution({
        taskId: id,
        actor: "Executor",
        mode: "task",
        requestedBy: host,
      });
      store.startExecution(executionId);
      store.recordTaskScopeRequest(id, {
        attempt: 0,
        executionId,
        paths: ["package.json"],
        reasonDigest: "a".repeat(64),
        reasonBytes: 10,
      });
      store.finishExecution(executionId, "failed", { code: "needs-scope" });
    }
    store.failTask(
      id,
      source === "worker-signal" ? "needs-scope" : "no-changes",
    );
    const { confirm, revision, digest } = store.previewSupersedeTask(id, grant);
    const submit = (claimed: typeof source) =>
      store.supersedeTask(
        id,
        { ...grant, confirm, revision, source: claimed },
        "operator-ui",
      );
    if (source !== "worker-signal")
      await assert.rejects(submit("worker-signal"), {
        code: "supersede-source-invalid",
      });
    await assert.rejects(submit("concierge-draft"), {
      code: "supersede-source-invalid",
    });
    if (source === "concierge-draft") {
      const session = store.startSession("Concierge", "fixture").id;
      store.draftTaskSupersede(id, grant, session);
    }
    const receipt = await submit(source);
    assert.equal(receipt.digest, digest);
    assert.partialDeepStrictEqual(
      store
        .listEvents({ subjectId: id, limit: 10 })
        .find(({ kind }) => kind === "task.superseded")?.data,
      { source, origin: { kind: "operator", channel: "operator-ui" } },
    );
  }
});
