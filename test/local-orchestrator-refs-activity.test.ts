import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createConciergeTerminalHub } from "../src/local-orchestrator/concierge-terminal.ts";
import {
  draftToConcierge,
  operatorAction,
  readOperatorGoal,
} from "../src/local-orchestrator/operator-api.ts";
import {
  operatorActivity,
  operatorActivityRevision,
  operatorGoal,
  operatorGoalList,
  operatorInbox,
  operatorProblems,
  operatorTask,
  operatorTaskList,
} from "../src/local-orchestrator/operator-read.ts";
import { projectInbox } from "../src/local-orchestrator/inbox.ts";
import { goalBranch } from "../src/local-orchestrator/model.ts";
import { readGoalBranchHead } from "../src/local-orchestrator/tasks.ts";
import {
  recentSuccessfulExecutionsSql,
  type OrchestratorStore,
} from "../src/local-orchestrator/store.ts";
import type { TerminalExit } from "../src/sandbox-runtime.ts";
import {
  openTestStore,
  orchestratorFixture,
} from "./local-orchestrator-fixture.ts";

const { Database } = createRequire(import.meta.url)("bun:sqlite");

const operator = { kind: "operator" } as const;
const host = { kind: "host" } as const;
const budgets = { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 };
const goalContent = {
  title: "Draft release notes",
  description: "",
  acceptance: ["Pass"],
  scope: {
    paths: ["docs/"],
    actors: ["Executor"],
    profiles: ["base"],
    maxTasks: 20,
    budgets,
  },
};
const taskContent = {
  title: "Collect changes",
  description: "",
  acceptance: ["Pass"],
  actor: "Executor",
  profile: "base",
  paths: ["docs/changes.md"],
  budgets,
  dependsOn: [],
};

function goal(store: OrchestratorStore) {
  const { id, digest } = store.proposeGoal(goalContent, operator);
  const receipt = store.decide(id, {
    digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  return receipt.goalId!;
}

function task(store: OrchestratorStore, goalId: string) {
  const receipt = store.proposeTask({ ...taskContent, goalId }, host);
  assert.equal(receipt.status, "registered");
  return receipt.taskId;
}

test("v6 migration backfills by timestamp then rowid and allocates after migration", () => {
  using state = orchestratorFixture("refs-migration-");
  const { store, filename } = state;
  const first = goal(store);
  const second = goal(store);
  const third = goal(store);
  const earlier = task(store, second);
  const later = task(store, second);
  const tied = task(store, second);
  const separate = task(store, first);
  store.close();

  const db = new Database(filename);
  db.exec(`
    DROP TRIGGER goals_ref_required;
    DROP TRIGGER goals_ref_immutable;
    DROP TRIGGER tasks_ref_required;
    DROP TRIGGER tasks_ref_immutable;
    DROP INDEX goals_ref;
    DROP INDEX tasks_ref;
    ALTER TABLE goals DROP COLUMN ref;
    ALTER TABLE tasks DROP COLUMN ref;
    UPDATE goals SET created_at = '2026-01-02T00:00:00.000Z';
    UPDATE tasks SET created_at = '2026-01-02T00:00:00.000Z';
    DROP TABLE goal_publish_audit;
    DROP TABLE task_retry_notes; DROP TABLE goal_decompositions;
    PRAGMA user_version=6;
  `);
  db.query(
    "UPDATE goals SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?",
  ).run(second);
  db.query(
    "UPDATE tasks SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?",
  ).run(later);
  db.close();

  using migrated = openTestStore(filename);
  const reopened = migrated.store;
  assert.equal(reopened.getGoal("g1")?.id, second);
  assert.equal(reopened.getGoal("G2")?.id, first);
  assert.equal(reopened.getGoal("G3")?.id, third);
  assert.equal(reopened.getTask("g1-1")?.id, later);
  assert.equal(reopened.getTask("G1-2")?.id, earlier);
  assert.equal(reopened.getTask("G1-3")?.id, tied);
  assert.equal(reopened.getTask("G2-1")?.id, separate);
  assert.equal(reopened.getGoal(goal(reopened))?.ref, "G4");
  assert.equal(reopened.getTask(task(reopened, second))?.ref, "G1-4");
});

test("separate simultaneous writers allocate unique goal and task sequences", async () => {
  using state = orchestratorFixture("refs-concurrent-");
  const parent = goal(state.store);
  const module = pathToFileURL(
    `${process.cwd()}/src/local-orchestrator/store.ts`,
  ).href;
  const script = `
    import { OrchestratorStore } from ${JSON.stringify(module)};
    const store = OrchestratorStore.open(process.argv[1], null);
    try {
      const proposal = store.proposeGoal(${JSON.stringify(goalContent)}, { kind: "operator" });
      store.decide(proposal.id, { digest: proposal.digest, decision: "approve", answerer: { kind: "human" } });
      store.proposeTask(${JSON.stringify({ ...taskContent, goalId: parent })}, { kind: "host" });
    } finally {
      store.close();
    }
  `;
  const execute = promisify(execFile);
  const children = await Promise.allSettled(
    Array.from({ length: 5 }, () =>
      execute(process.execPath, ["-e", script, state.filename]),
    ),
  );
  assert.deepEqual(
    children.map(({ status }) => status),
    Array(5).fill("fulfilled"),
  );
  assert.deepEqual(
    state.store.listGoals().map(({ ref }) => ref),
    ["G1", "G2", "G3", "G4", "G5", "G6"],
  );
  assert.deepEqual(
    state.store.listTasks(parent).map(({ ref }) => ref),
    ["G1-1", "G1-2", "G1-3", "G1-4", "G1-5"],
  );
});

test("mixed aliases for a dependency are rejected without quarantining the writer", () => {
  using state = orchestratorFixture("refs-dependencies-");
  const { store } = state;
  const parent = goal(store);
  const dependency = task(store, parent);
  assert.throws(
    () =>
      store.proposeTask(
        {
          ...taskContent,
          goalId: "g1",
          dependsOn: [dependency, "g1-1"],
        },
        host,
      ),
    { code: "task-constraints" },
  );
  const receipt = store.proposeTask(
    { ...taskContent, goalId: "g1", dependsOn: ["g1-1"] },
    host,
  );
  assert.equal(receipt.status, "registered");
  assert.deepEqual(store.getTask(receipt.taskId)?.content.dependsOn, [
    dependency,
  ]);
  assert.partialDeepStrictEqual(store.getProposalDetails(receipt.id), {
    ref: "G1",
    goalRef: "G1",
    taskRef: "G1-2",
  });
  const queued = store.activityRows().find(({ taskRef }) => taskRef === "G1-2");
  assert.deepEqual(queued?.waitingFor, ["G1-1"]);
  assert.equal(queued?.queuedAt, store.getTask(receipt.taskId)?.createdAt);
});

test("automatic decomposition gives the operator a turn when retry is available", async () => {
  using state = orchestratorFixture("refs-decomposition-");
  const { store, root } = state;
  const id = goal(store);
  const source = { store, target: root };
  const assertAction = (owner: "ai" | "human", kind: string) => {
    for (const goal of [operatorGoalList(store)[0], operatorGoal(store, id)]) {
      assert.ok(goal?.decomposition);
      assert.deepEqual(goal.turn, { owner, reason: { kind } });
      assert.deepEqual(goal.nextAction, { kind });
    }
    assert.equal(operatorActivity(source).yourTurn, owner === "human" ? 1 : 0);
  };
  const retry = async () => {
    const revision = store.activityRevision();
    assert.deepEqual(
      await operatorAction(store, root, "goal.retryDecomposition", { id }),
      { result: { id } },
    );
    assert.ok(store.activityRevision() > revision);
    assertAction("ai", "decomposing");
  };

  assertAction("ai", "decomposing");
  using db = new Database(state.filename);
  db.exec(`
    CREATE TRIGGER reject_decomposition_enqueue BEFORE INSERT ON events
    WHEN NEW.kind = 'execution.queued'
    BEGIN SELECT RAISE(ABORT, 'test audit failure'); END;
  `);
  const revision = store.activityRevision();
  assert.equal(store.enqueueGoalDecomposition(id), null);
  assert.ok(store.activityRevision() > revision);
  assertAction("human", "retry-decomposition");
  db.exec("DROP TRIGGER reject_decomposition_enqueue");
  const pending = store.proposeTask(
    { ...taskContent, goalId: id, paths: ["outside"] },
    operator,
  );
  assert.equal(pending.status, "pending");
  assertAction("human", "retry-decomposition");
  store.decide(pending.id, {
    digest: pending.digest,
    decision: "reject",
    answerer: { kind: "human" },
  });
  await retry();

  for (const outcome of ["failed", "timed-out", "interrupted"] as const) {
    const executionId = store.enqueueGoalDecomposition(id);
    assert.ok(executionId);
    assertAction("ai", "decomposing");
    store.startExecution(executionId);
    assertAction("ai", "decomposing");
    if (outcome === "interrupted")
      store.reconcile(store.reconciliationPreview());
    else store.finishExecution(executionId, outcome);
    assertAction("human", "retry-decomposition");
    await retry();
  }
});

test("successful automatic decomposition with all proposed Tasks rejected becomes the operator's turn", () => {
  using state = orchestratorFixture("refs-decomposition-empty-");
  const { store, root } = state;
  const id = goal(store);
  const source = { store, target: root };
  const executionId = store.enqueueGoalDecomposition(id);
  assert.ok(executionId);
  store.startExecution(executionId);
  const pending = store.proposeTask(
    { ...taskContent, goalId: id, paths: ["outside"] },
    operator,
  );
  assert.equal(pending.status, "pending");
  store.finishExecution(executionId, "succeeded");
  assert.deepEqual(operatorGoal(store, id)?.nextAction, {
    kind: "approvals",
    count: 1,
  });
  store.decide(pending.id, {
    digest: pending.digest,
    decision: "reject",
    answerer: { kind: "human" },
  });
  for (const goal of [operatorGoalList(store)[0], operatorGoal(store, id)]) {
    assert.equal(goal?.decomposition?.status, "succeeded");
    assert.equal(goal?.progress.total, 0);
    assert.deepEqual(goal?.turn, {
      owner: "human",
      reason: { kind: "empty-decomposition" },
    });
    assert.deepEqual(goal?.nextAction, { kind: "empty-decomposition" });
  }
  assert.equal(operatorActivity(source).yourTurn, 1);
});

test("successful decomposition with an agent-delegated pending Task proposal stays the AI's turn", () => {
  using state = orchestratorFixture("refs-decomposition-agent-");
  const { store, root } = state;
  const id = goal(store);
  const source = { store, target: root };
  store.setProjectDefaults({ "task-registration": "agent" }, operator);
  const executionId = store.enqueueGoalDecomposition(id);
  assert.ok(executionId);
  store.startExecution(executionId);
  const pending = store.proposeTask({ ...taskContent, goalId: id }, operator);
  assert.equal(pending.status, "pending");
  store.finishExecution(executionId, "succeeded");
  for (const goal of [operatorGoalList(store)[0], operatorGoal(store, id)]) {
    assert.equal(goal?.progress.total, 0);
    assert.deepEqual(goal?.turn, { owner: "ai", reason: { kind: "queued" } });
    assert.notDeepEqual(goal?.nextAction, { kind: "empty-decomposition" });
  }
  assert.equal(operatorActivity(source).yourTurn, 0);
});

test("activity lists parallel executions and waiting tasks, and derives goal turns", async () => {
  using state = orchestratorFixture("refs-turn-");
  const { store, root } = state;
  const id = goal(store);
  const other = goal(store);
  // Simulate Goals approved before automatic decomposition was introduced.
  {
    using db = new Database(state.filename);
    db.exec("DELETE FROM goal_decompositions");
  }
  const turn = () => operatorGoal(store, "g1")!.turn;
  const activity = () => operatorActivity({ store, target: root });
  const execution = () =>
    store.createExecution({
      actor: "Planner",
      mode: "task-decomposition",
      goalId: id,
      requestedBy: host,
    }).id;
  const revision = store.activityRevision();
  assert.deepEqual(turn(), { owner: "idle", reason: { kind: "not-planned" } });
  const next = () =>
    operatorGoalList(store).find((goal) => goal.id === id)?.nextAction;
  assert.deepEqual(next(), { kind: "not-planned" });
  const first = execution();
  const second = execution();
  assert.ok(store.activityRevision() > revision);
  assert.deepEqual(turn(), { owner: "ai", reason: { kind: "queued" } });
  assert.deepEqual(
    activity().queued.map(({ id }) => id),
    [first, second],
  );
  store.startExecution(first);
  store.startExecution(second);
  assert.deepEqual(turn(), { owner: "ai", reason: { kind: "planning" } });
  assert.deepEqual(
    activity().running.map(({ id, goalRef, taskRef }) => [
      id,
      goalRef,
      taskRef,
    ]),
    [
      [first, "G1", null],
      [second, "G1", null],
    ],
  );
  store.finishExecution(first, "succeeded", {});
  store.finishExecution(second, "failed", {});
  assert.deepEqual(turn(), {
    owner: "human",
    reason: { kind: "empty-decomposition" },
  });
  assert.deepEqual(next(), { kind: "empty-decomposition" });
  const taskId = task(store, "g1");
  task(store, other);
  assert.equal(activity().queuedCount, 2);
  assert.deepEqual(
    activity().queued.map(({ taskRef }) => taskRef),
    ["G1-1", "G2-1"],
  );
  assert.equal(operatorTaskList(store, "g1")?.[0]?.id, taskId);
  assert.equal(operatorTask(store, "g1-1")?.ref, "G1-1");
  assert.equal(operatorTask(store, "g2-9"), null);
  assert.equal(operatorGoal(store, "g9"), null);
  assert.equal(store.claimTask("g1-1")?.id, taskId);
  const work = store.createExecution({
    taskId: "g1-1",
    goalId: "g1",
    actor: "Executor",
    mode: "task",
    requestedBy: host,
  }).id;
  const enqueued = store.activityRows().find(({ id }) => id === work);
  assert.ok(
    enqueued?.queuedAt && Number.isFinite(Date.parse(enqueued.queuedAt)),
  );
  store.startExecution(work);
  assert.deepEqual(turn(), {
    owner: "ai",
    reason: { kind: "running", taskRef: "G1-1", actor: "Executor" },
  });
  store.finishExecution(work, "failed", {});
  store.failTask("g1-1", "example-failure");
  assert.equal(store.getTask(taskId)?.status, "failed");
  assert.equal(
    store.listEvents({ subjectId: taskId, limit: 1 })[0]?.subjectId,
    taskId,
  );
  const parallel = task(store, "g1");
  assert.equal(store.claimTask("g1-2")?.id, parallel);
  assert.deepEqual(turn(), {
    owner: "stopped",
    reason: { kind: "failed", taskRef: "G1-1", code: "example-failure" },
  });
  assert.deepEqual(next(), {
    kind: "failed",
    taskRef: "G1-1",
    code: "example-failure",
    task: {
      id: taskId,
      title: taskContent.title,
      retry: 0,
      status: "failed",
      canSupersede: true,
      canWithdraw: true,
      failedAt: store.taskFailedAt(taskId),
    },
  });
  const proposal = store.proposeTask(
    { ...taskContent, goalId: id, paths: ["outside"] },
    operator,
  );
  assert.equal(proposal.status, "pending");
  assert.deepEqual(turn(), {
    owner: "human",
    reason: { kind: "approvals", count: 1 },
  });
  assert.deepEqual(
    operatorGoalList(store).find((goal) => goal.id === id)?.turn,
    turn(),
  );
  assert.deepEqual(next(), { kind: "approvals", count: 1 });
  store.markInboxSeen([`task-registration:${proposal.id}`]);
  assert.equal(activity().yourTurn, 1);
  assert.equal(store.getProposalDetails(proposal.id)?.ref, "G1");
  assert.deepEqual(
    await operatorAction(store, root, "goal.discard", {
      id: "g2",
      confirm: "G2",
      expectedHead: null,
      withoutPr: true,
    }),
    {
      result: { id: other, ref: "G2", status: "cancelled" },
    },
  );
  assert.deepEqual(operatorGoal(store, other)?.turn, {
    owner: "stopped",
    reason: { kind: "cancelled" },
  });
  assert.equal(operatorGoal(store, other)?.progress.cancelled, 1);
  assert.equal(operatorGoal(store, other)?.nextAction, undefined);
  assert.deepEqual(operatorGoal(store, other)?.lastTask, {
    ref: "G2-1",
    status: "cancelled",
  });

  store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "reject",
    answerer: { kind: "human" },
  });
  assert.deepEqual(
    operatorGoal(store, "g1")!.timeline.map(({ kind, ref, proposalKind }) => [
      kind,
      ref,
      proposalKind,
    ]),
    [
      ["rejected", null, "task"],
      ["approved", "G1", "goal"],
    ],
  );
  assert.deepEqual(
    operatorGoal(store, "g2")!.timeline.map(({ kind, ref }) => [kind, ref]),
    [["approved", "G2"]],
  );
  store.recordGoalCommit("g1", "a".repeat(40), "base");
  assert.equal(store.getGoal(id)?.baseCommit, "a".repeat(40));
  const db = new Database(state.filename);
  db.query("UPDATE tasks SET status = 'succeeded' WHERE goal_id = ?").run(id);
  db.close();
  assert.deepEqual(turn(), { owner: "done", reason: { kind: "exportable" } });
});

test("slow execution reads reuse the baseline and leave Goal turns and audit unchanged", () => {
  using state = orchestratorFixture("refs-slow-");
  const { store, root } = state;
  const goalId = goal(store);
  const taskId = task(store, goalId);
  const reviewTaskId = task(store, goalId);
  const verificationTaskId = task(store, goalId);
  assert.ok(store.claimTask(taskId));
  assert.ok(store.claimTask(reviewTaskId));
  assert.ok(store.claimTask(verificationTaskId));
  const now = Date.now();
  const minute = 60_000;
  const iso = (time: number) => new Date(time).toISOString();
  using db = new Database(state.filename);
  db.exec("DELETE FROM goal_decompositions");
  const insert = db.query(
    `INSERT INTO executions (id, actor, mode, requested_by_json, status, started_at, finished_at)
     VALUES (?, ?, ?, '{"kind":"host"}', ?, ?, ?)`,
  );
  const finished = now - minute;
  const historic = (
    actor: string,
    mode: string,
    status: string,
    duration: number,
    end = finished,
  ) =>
    insert.run(
      crypto.randomUUID(),
      actor,
      mode,
      status,
      iso(end - duration),
      iso(end),
    );
  // Older rows: other actors, modes and statuses, and samples the window
  // rejects. The newest 20 successes are the valid ones below.
  for (let i = 0; i < 20; i++) {
    historic("Planner", "goal-design", "failed", 0);
    historic("Reviewer", "goal-design", "succeeded", 0);
    historic("Planner", "task-decomposition", "succeeded", 0);
    historic("Planner", "goal-design", "succeeded", 0, now - 31 * 86_400_000);
    historic("Planner", "goal-design", "succeeded", -1);
  }
  insert.run(
    crypto.randomUUID(),
    "Planner",
    "goal-design",
    "succeeded",
    "invalid",
    iso(finished),
  );
  for (let i = 0; i < 23; i++)
    historic("Planner", "goal-design", "succeeded", i < 3 ? 0 : minute);
  assert.deepEqual(
    store.recentSuccessfulExecutions("Planner", "goal-design"),
    Array.from({ length: 20 }, () => ({
      startedAt: iso(finished - minute),
      finishedAt: iso(finished),
    })),
  );
  function start(
    actor: "Planner" | "Executor" | "Reviewer",
    mode: string,
    elapsed: number,
    taskId?: string,
  ) {
    const { id } = store.createExecution({
      actor,
      mode,
      goalId,
      ...(taskId && { taskId }),
      requestedBy: host,
    });
    store.startExecution(id);
    db.query("UPDATE executions SET started_at = ? WHERE id = ?").run(
      iso(now - elapsed),
      id,
    );
    return id;
  }
  const laterPlanner = start("Planner", "goal-design", 11 * minute);
  const firstPlanner = start("Planner", "goal-design", 11 * minute + 1);
  const work = start("Executor", "task", 801, taskId);
  const review = start("Reviewer", "review", 800, reviewTaskId);
  const verify = start("Reviewer", "verification", 801, verificationTaskId);
  // The command limit starts after environment preparation.
  const preparedTaskId = task(store, goalId);
  const preparingTaskId = task(store, goalId);
  assert.ok(store.claimTask(preparedTaskId));
  assert.ok(store.claimTask(preparingTaskId));
  const prepared = start("Executor", "task", 801, preparedTaskId);
  const preparing = start("Executor", "task", 801, preparingTaskId);
  const environment = db.query(
    `INSERT INTO events (id, at, kind, subject_kind, subject_id, execution_id, data)
     VALUES (?, ?, ?, 'execution', ?, ?, '{}')`,
  );
  for (const [execution, kind, at] of [
    [prepared, "environment.started", now - 801],
    [prepared, "environment.finished", now - 100],
    [preparing, "environment.finished", now - 801],
    [preparing, "environment.started", now - 790],
  ] as const)
    environment.run(crypto.randomUUID(), iso(at), kind, execution, execution);
  const revision = store.activityRevision();
  const earlier = now - minute;
  const before = operatorGoal(store, goalId, earlier)!;
  assert.equal(before.slow, null);
  assert.equal(before.slowCount, 0);
  assert.equal(operatorTask(store, taskId, earlier)?.slow, null);
  assert.equal(operatorTaskList(store, goalId, earlier)?.[0]?.slow, null);
  const earlierActivity = operatorActivity({ store, target: root }, earlier);
  assert.ok(earlierActivity.running.every(({ slow }) => slow === null));
  const baselineReads: string[] = [];
  const readBaseline = store.recentSuccessfulExecutions.bind(store);
  store.recentSuccessfulExecutions = (actor, mode) => {
    baselineReads.push(`${actor}/${mode}`);
    return readBaseline(actor, mode);
  };
  const activity = operatorActivity({ store, target: root }, now);
  assert.deepEqual(baselineReads.sort(), [
    "Executor/task",
    "Planner/goal-design",
    "Reviewer/review",
    "Reviewer/verification",
  ]);
  const slowFor = (id: string) =>
    activity.running.find((row) => row.id === id)?.slow;
  const usual = {
    elapsedMs: 11 * minute + 1,
    typicalMs: minute,
    reason: "longer-than-usual",
  };
  const timeout = { elapsedMs: 801, typicalMs: null, reason: "near-timeout" };
  assert.deepEqual(slowFor(firstPlanner), usual);
  assert.equal(slowFor(laterPlanner), null);
  assert.deepEqual(slowFor(work), timeout);
  assert.equal(slowFor(review), null);
  assert.equal(slowFor(verify), null);
  assert.equal(slowFor(prepared), null);
  assert.equal(slowFor(preparing), null);
  assert.deepEqual(operatorTask(store, preparedTaskId, now + 701)?.slow, {
    elapsedMs: 1502,
    typicalMs: null,
    reason: "near-timeout",
  });
  assert.equal(operatorTask(store, preparingTaskId, now + 701)?.slow, null);
  for (const goal of [
    operatorGoal(store, goalId, now)!,
    operatorGoalList(store, undefined, now).find(({ id }) => id === goalId)!,
  ]) {
    assert.deepEqual(goal.slow, {
      ...usual,
      executionId: firstPlanner,
      taskRef: null,
      taskId: null,
    });
    assert.equal(goal.slowCount, 2);
    assert.deepEqual(goal.turn, before.turn);
    assert.deepEqual(goal.nextAction, before.nextAction);
  }
  assert.deepEqual(operatorTask(store, taskId, now)?.slow, timeout);
  assert.deepEqual(operatorGoal(store, goalId, now)?.tasks[0]?.slow, timeout);
  assert.deepEqual(operatorTaskList(store, goalId, now)?.[0]?.slow, timeout);
  assert.equal(operatorTask(store, reviewTaskId, now)?.slow, null);
  assert.deepEqual(operatorTask(store, reviewTaskId, now + 1)?.slow, timeout);
  assert.equal(operatorTask(store, verificationTaskId, now + 1)?.slow, null);
  assert.equal(activity.yourTurn, earlierActivity.yourTurn);
  assert.equal(store.activityRevision(), revision);
  store.finishExecution(firstPlanner, "succeeded", {});
  assert.deepEqual(operatorGoal(store, goalId, now)?.slow, {
    ...timeout,
    executionId: work,
    taskRef: "G1-1",
    taskId,
  });
});

test("operator retry and discard enforce current state and store the operator audit", async () => {
  using state = orchestratorFixture("refs-actions-");
  const { store, root } = state;
  const goalId = goal(store);
  const taskId = task(store, goalId);
  const call = (method: "task.retry" | "goal.discard", params: object) =>
    operatorAction(store, root, method, params);
  assert.deepEqual(
    await call("task.retry", { id: taskId, expectedRetries: 0 }),
    { error: { code: "invalid-transition" } },
  );
  assert.deepEqual(
    await call("goal.discard", {
      id: goalId,
      confirm: "g1",
      expectedHead: null,
      withoutPr: true,
    }),
    {
      error: { code: "confirmation-mismatch" },
    },
  );
  assert.ok(store.claimTask(taskId));
  assert.deepEqual(
    await call("goal.discard", {
      id: goalId,
      confirm: "G1",
      expectedHead: null,
      withoutPr: true,
    }),
    {
      error: { code: "goal-busy" },
    },
  );
  store.failTask(taskId, "test-failed");
  assert.partialDeepStrictEqual(operatorProblems(store)[0], {
    ref: "G1-1",
    goalRef: "G1",
    expectedRetries: 0,
    goalDiscardable: true,
  });
  assert.deepEqual(
    await call("task.retry", { id: "g1-1", expectedRetries: 0 }),
    { result: { id: taskId, ref: "G1-1", status: "registered", retries: 1 } },
  );
  assert.deepEqual(
    await call("task.retry", { id: "g1-1", expectedRetries: 0 }),
    { error: { code: "task-retry-changed" } },
  );
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: "g1-1", limit: 1 })[0],
    {
      kind: "task.retried",
      data: {
        origin: { kind: "operator", channel: "operator-ui" },
        budgetReset: true,
      },
    },
  );
  assert.deepEqual(
    await call("goal.discard", {
      id: "g1",
      confirm: "G1",
      expectedHead: null,
      withoutPr: true,
    }),
    {
      result: { id: goalId, ref: "G1", status: "cancelled" },
    },
  );
  assert.deepEqual(
    await call("goal.discard", {
      id: goalId,
      confirm: "G1",
      expectedHead: null,
      withoutPr: true,
    }),
    {
      error: { code: "goal-inactive" },
    },
  );
  assert.equal(store.getTask(taskId)?.status, "cancelled");
  assert.equal(store.getGoal(goal(store))?.ref, "G2");
  assert.deepEqual(
    store.listEvents({ subjectId: "G1", limit: 2 }).map(({ kind }) => kind),
    ["goal.status", "goal.discard-authorized"],
  );
});

test("discard rejects a moved Goal branch before authorizing deletion", async () => {
  using state = orchestratorFixture("refs-stale-discard-");
  const { root, store } = state;
  const id = goal(store);
  const repository = join(root, "repository.git");
  mkdirSync(repository, { mode: 0o700 });
  const git = (args: string[], input?: string) => {
    const result = spawnSync(
      "/usr/bin/git",
      [`--git-dir=${repository}`, ...args],
      {
        encoding: "utf8",
        input,
        env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(["init", "--bare", "--template="]);
  const tree = git(["mktree"], "");
  const commit = (message: string) =>
    git(
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      `tree ${tree}\nauthor Test <test@localhost> 1700000000 +0000\ncommitter Test <test@localhost> 1700000000 +0000\n\n${message}\n`,
    );
  const ref = `refs/heads/${goalBranch(id)}`;
  const base = commit("First");
  const next = commit("Second");
  git(["update-ref", ref, base]);
  const expectedHead = await readGoalBranchHead(root, id);
  assert.equal(expectedHead, base);
  git(["update-ref", ref, next]);
  const discard = (params: object) =>
    operatorAction(store, root, "goal.discard", {
      id: "g1",
      confirm: "G1",
      withoutPr: true,
      ...params,
    });
  assert.deepEqual(await discard({}), { error: { code: "invalid-params" } });
  for (const stale of [null, expectedHead]) {
    assert.deepEqual(await discard({ expectedHead: stale }), {
      error: { code: "stale-base" },
    });
  }
  assert.equal(await readGoalBranchHead(root, id), next);
  assert.equal(store.getGoal(id)?.status, "active");
  assert.ok(
    !store
      .listEvents({ subjectId: id, limit: 10 })
      .some(({ kind }) => kind === "goal.discard-authorized"),
  );
  assert.deepEqual(await discard({ expectedHead: next }), {
    result: { id, ref: "G1", status: "cancelled" },
  });
  assert.equal(await readGoalBranchHead(root, id), null);
});

test("an unreadable branch preserves Goal detail and blocks discard before audit", async () => {
  using state = orchestratorFixture("refs-unreadable-head-");
  const { root, store } = state;
  const id = goal(store);
  const available = await readOperatorGoal(store, root, "G1");
  assert.equal(available?.head, null);
  assert.equal(available?.headAvailable, true);

  const repository = join(root, "repository.git");
  const result = spawnSync(
    "/usr/bin/git",
    ["init", "--bare", "--template=", repository],
    {
      env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    },
  );
  assert.equal(result.status, 0);
  mkdirSync(join(repository, "refs", "heads", "lo"), { recursive: true });
  writeFileSync(
    join(repository, "refs", "heads", goalBranch(id)),
    "malformed-ref\n",
  );

  const detail = await readOperatorGoal(store, root, "g1");
  assert.equal(detail?.ref, "G1");
  assert.equal(detail?.title, goalContent.title);
  assert.equal(detail?.head, null);
  assert.equal(detail?.headAvailable, false);
  assert.deepEqual(
    await operatorAction(store, root, "goal.discard", {
      id: "G1",
      confirm: "G1",
      expectedHead: null,
      withoutPr: true,
    }),
    { error: { code: "goal-head-unavailable" } },
  );
  assert.equal(store.getGoal(id)?.status, "active");
  assert.ok(
    !store
      .listEvents({ subjectId: id, limit: 10 })
      .some(({ kind }) => kind === "goal.discard-authorized"),
  );
});

test("a cancelled Goal shows the Task with the latest status event", async () => {
  using state = orchestratorFixture("refs-cancelled-status-");
  const { store, root } = state;
  const goalId = goal(store);
  const first = task(store, goalId);
  const second = task(store, goalId);
  for (const taskId of [second, first]) {
    assert.ok(store.claimTask(taskId));
    store.failTask(taskId, "fixture-failed");
  }
  assert.equal(operatorActivity({ store, target: root }).yourTurn, 1);
  assert.deepEqual(
    await operatorAction(store, root, "goal.discard", {
      id: goalId,
      confirm: "G1",
      expectedHead: null,
      withoutPr: true,
    }),
    { result: { id: goalId, ref: "G1", status: "cancelled" } },
  );
  const expected = { ref: "G1-1", status: "failed" };
  assert.deepEqual(operatorGoal(store, goalId)?.lastTask, expected);
  assert.deepEqual(operatorGoalList(store, "cancelled")[0]?.lastTask, expected);
  assert.equal(operatorActivity({ store, target: root }).yourTurn, 0);
});

test("activity counts the same unresolved actions as the bounded inbox", () => {
  using state = orchestratorFixture("refs-inbox-alignment-");
  const { store } = state;
  const source = {
    store,
    target: "fixture",
    secretTests: () =>
      Array.from({ length: 201 }, (_, index) => ({
        variable: `FIXTURE_${index}`,
        version: "1",
        passed: false,
      })),
  };
  store.proposeGoal(goalContent, operator);
  const visibleActions = projectInbox(source).filter(
    ({ state, weight }) => weight === "action" && state !== "resolved",
  );
  assert.equal(visibleActions.length, 200);
  assert.equal(operatorActivity(source).yourTurn, visibleActions.length);
});

test("Goal turn counts only human decisions when the Goal also has AI-pending proposals", () => {
  using state = orchestratorFixture("refs-human-turn-");
  const { store, root } = state;
  const goalId = goal(store);
  store.setProjectDefaults({ "task-registration": "agent" }, operator);
  const delegated = store.proposeTask({ ...taskContent, goalId }, operator);
  const human = store.proposeTask(
    { ...taskContent, goalId, paths: ["outside"] },
    operator,
  );
  const rows = operatorInbox(store, projectInbox({ store, target: root }));
  const answer = (id: string) => {
    const row = rows.find(({ subject }) => subject.proposalId === id);
    assert.ok(row && "answer" in row);
    return row.answer;
  };
  assert.partialDeepStrictEqual(answer(delegated.id), {
    approve: false,
    reject: false,
    takeover: true,
  });
  assert.partialDeepStrictEqual(answer(human.id), {
    approve: true,
    reject: true,
  });
  assert.deepEqual(
    operatorGoalList(store).find(({ id }) => id === goalId)?.turn,
    {
      owner: "human",
      reason: { kind: "approvals", count: 1 },
    },
  );
});

test("activity counts decisions and groups a Task failure with its over-budget execution", () => {
  using state = orchestratorFixture("refs-activity-problems-");
  const { store } = state;
  const source = { store, target: "fixture" };
  const goalId = goal(store);
  const taskId = task(store, goalId);
  assert.ok(store.claimTask(taskId));
  const { id } = store.createExecution({
    taskId,
    goalId,
    actor: "Executor",
    mode: "task",
    requestedBy: host,
  });
  store.startExecution(id);
  store.finishExecution(id, "failed", { tokens: 501 });
  store.failTask(taskId, "budget-exceeded");
  for (let index = 0; index < 3; index++)
    store.proposeGoal(goalContent, operator);

  const problems = operatorProblems(store);
  assert.deepEqual(problems.map((row) => [row.taskId, row.kind]).sort(), [
    [taskId, "execution-over-budget"],
    [taskId, "task-failed"],
  ]);
  assert.match(
    problems.find((row) => row.kind === "task-failed")!.detail,
    /予算を使い切りました/,
  );
  assert.doesNotMatch(
    problems.find((row) => row.kind === "task-failed")!.detail,
    /budget-exceeded/,
  );
  assert.equal(operatorActivity(source).yourTurn, 4);
});

test("the activity revision changes when visible inbox history crosses the cutoff", () => {
  using state = orchestratorFixture("refs-activity-cutoff-");
  const { store } = state;
  const source = { store, target: "fixture" };
  const goalId = goal(store);
  const db = new Database(state.filename);
  try {
    db.query("UPDATE goals SET status = 'done' WHERE id = ?").run(goalId);
  } finally {
    db.close();
  }
  const completed = projectInbox(source).find(
    ({ kind }) => kind === "goal-completed",
  );
  assert.ok(completed?.at);
  const boundary = Date.parse(completed.at) + 7 * 86_400_000;
  assert.equal(
    operatorActivityRevision(source, boundary - 1),
    operatorActivityRevision(source, boundary),
  );
  assert.notEqual(
    operatorActivityRevision(source, boundary),
    operatorActivityRevision(source, boundary + 1),
  );
});

test("Goal base updates and discard write to canonical subjects when given refs", async () => {
  using state = orchestratorFixture("refs-store-writes-");
  const { store } = state;
  const id = goal(store);
  const base = "a".repeat(40);
  const next = "b".repeat(40);
  store.recordGoalCommit("g1", base, "base");
  await store.updateGoalBase("g1", base, next, async () => {});
  assert.equal(store.getGoal(id)?.baseCommit, next);
  await store.discardGoal("g1", next, async (head) => assert.equal(head, next));
  assert.equal(store.getGoal(id)?.status, "cancelled");
  assert.deepEqual(
    store
      .listEvents({ subjectId: id, limit: 4 })
      .map(({ kind, subjectId }) => [kind, subjectId]),
    [
      "goal.status",
      "goal.discard-authorized",
      "goal.base-updated",
      "goal.base-pinned",
    ].map((kind) => [kind, id]),
  );
});

test("draft sends capped bracketed paste through the owned terminal after durable audit", async () => {
  using state = orchestratorFixture("refs-draft-");
  const terminal = createConciergeTerminalHub();
  const owner = () => {};
  const stranger = () => {};
  const call = (text: string, client = owner) =>
    draftToConcierge(state.store, terminal, client, { text });
  assert.deepEqual(call("draft"), { error: { code: "terminal-unavailable" } });
  const written: Buffer[] = [];
  const { promise: finished, resolve } = Promise.withResolvers<TerminalExit>();
  terminal.start({
    finished,
    terminal: {
      write: (input) => {
        assert.equal(
          state.store.listEvents({ subjectId: "Concierge", limit: 1 })[0]?.kind,
          "concierge.draft-authorized",
        );
        written.push(Buffer.from(input));
      },
      resize: () => {},
    },
  });
  const { startup } = JSON.parse(
    readFileSync(
      new URL("./fixtures/claude-code-paste/idle-120x36.json", import.meta.url),
      "utf8",
    ),
  );
  terminal.data(Buffer.from(startup));
  terminal.attach(owner);
  assert.deepEqual(call("draft", stranger), {
    error: { code: "terminal-read-only" },
  });
  assert.deepEqual(call("\x1b\n\r"), { error: { code: "invalid-params" } });
  const controls =
    "\0\r\n\x1b[201~\x7f\x85\x9b\u202e\u2066\u200b\ufeff\u2028\u2029";
  assert.deepEqual(call("A" + controls + "日" + "🛠".repeat(2100)), {
    result: { characters: 2000 },
  });
  const sanitized = "A[201~日" + "🛠".repeat(1993);
  assert.deepEqual(written, [Buffer.from(`\x1b[200~${sanitized}\x1b[201~`)]);
  assert.ok(!written[0]!.some((byte) => byte === 13 || byte === 10));
  assert.equal(written[0]!.filter((byte) => byte === 27).length, 2);
  const data = state.store.listEvents({ subjectId: "Concierge", limit: 1 })[0]
    ?.data;
  assert.deepEqual(data, {
    origin: { kind: "operator", channel: "operator-ui" },
    characters: 2000,
    sha256: createHash("sha256").update(sanitized).digest("hex"),
  });
  resolve({ exitCode: 0 });
  await finished;
  assert.deepEqual(call("draft"), { error: { code: "terminal-exited" } });
});

test("audit write refusal prevents retry, discard, and terminal input", async () => {
  for (const method of [
    "task.retry",
    "goal.discard",
    "concierge.draft",
  ] as const) {
    using state = orchestratorFixture("refs-audit-");
    const { store, filename, root } = state;
    const goalId = goal(store);
    const taskId = task(store, goalId);
    store.claimTask(taskId);
    store.failTask(taskId, "tests");
    const db = new Database(filename);
    db.exec(`CREATE TRIGGER reject_operator_audit BEFORE INSERT ON events
      ${method === "task.retry" ? "WHEN NEW.kind = 'task.retried'" : ""}
      BEGIN SELECT RAISE(ABORT, 'test audit refusal'); END;`);
    db.close();
    if (method === "concierge.draft") {
      const terminal = createConciergeTerminalHub();
      const client = () => {};
      let writes = 0;
      terminal.start({
        finished: new Promise(() => {}),
        terminal: {
          write: () => {
            writes++;
          },
          resize: () => {},
        },
      });
      terminal.attach(client);
      assert.deepEqual(
        draftToConcierge(store, terminal, client, { text: "Draft" }),
        { error: { code: "write-failed" } },
      );
      assert.equal(writes, 0);
    } else {
      const params =
        method === "task.retry"
          ? { id: taskId, expectedRetries: 0, note: "Use the existing tests." }
          : { id: goalId, confirm: "G1", expectedHead: null, withoutPr: true };
      assert.deepEqual(await operatorAction(store, root, method, params), {
        error: { code: "write-failed" },
      });
      assert.equal(store.getGoal(goalId)?.status, "active");
      assert.equal(store.getTask(taskId)?.status, "failed");
      assert.equal(store.getTask(taskId)?.retries, 0);
      assert.equal(store.taskRetryNote(taskId, 1), undefined);
    }
  }
});

test("slow-run baselines use the succeeded actor and mode index, recreated on reopen", () => {
  using state = orchestratorFixture("slow-index-");
  state.store.close();
  const plan = (db: InstanceType<typeof Database>) => {
    const statement = db.prepare(
      `EXPLAIN QUERY PLAN ${recentSuccessfulExecutionsSql}`,
    );
    try {
      return statement
        .all("Executor", "task", 20)
        .map((row: { detail: string }) => row.detail)
        .join("\n");
    } finally {
      statement.finalize();
    }
  };
  const db = new Database(state.filename);
  assert.match(plan(db), /USING INDEX executions_succeeded_actor_mode/);
  assert.doesNotMatch(plan(db), /TEMP B-TREE/);
  db.exec("DROP INDEX executions_succeeded_actor_mode");
  db.close();

  openTestStore(state.filename).store.close();
  const reopened = new Database(state.filename);
  assert.match(plan(reopened), /USING INDEX executions_succeeded_actor_mode/);
  reopened.close();
});
