import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  goalLifecycle,
  goalStatusRejected,
  restoreGoalLifecycle,
  validStoredGoalStatus,
} from "../src/local-orchestrator/goal-status.ts";
import { StaleConductorExecution } from "../src/local-orchestrator/conductor-execution.ts";
import {
  answerExecutorQuestion,
  executorQuestion,
  saveExecutorQuestion,
} from "../src/local-orchestrator/executor-question.ts";
import {
  deferredV2GoalWithdrawals,
  recoverableV2GoalDiscards,
  runningTerminalTaskChecks,
} from "../src/local-orchestrator/goal-discard-store.ts";
import { operatorProblems } from "../src/local-orchestrator/operator-read.ts";
import {
  OrchestratorStoreError,
  type OrchestratorStore,
} from "../src/local-orchestrator/store.ts";
import {
  finalizeV2GoalDiscard,
  transitionV2Task,
} from "../src/local-orchestrator/workflow-store.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

const main = "a".repeat(40);
const budgets = { maxExecutionMs: 1000, maxRetries: 4, maxTokens: 500 };
const origin = { kind: "host" } as const;
const statuses = [
  ["active", "active"],
  ["done", "done"],
  ["cancelled", "cancelled"],
  ["旧値", "paused"],
  ["空文字", ""],
  ["大文字", "Active"],
  ["空白付き", " active "],
  ["NULL", null],
  ["整数", 1],
  ["実数", 1.5],
  ["BLOB", new Uint8Array([97, 99, 116, 105, 118, 101])],
] as const;
const knownStatuses: ReadonlySet<unknown> = new Set([
  "active",
  "done",
  "cancelled",
]);

function registerGoal(store: OrchestratorStore, workflow: "v1" | "v2") {
  store.configureWorkflow(workflow);
  const proposal = store.proposeGoal(
    {
      title: "Goal status",
      description: "",
      acceptance: ["Keep the Goal status"],
      scope: {
        paths: ["docs/"],
        actors: ["Executor"],
        profiles: ["base"],
        maxTasks: 2,
        budgets,
      },
    },
    { kind: "operator" },
  );
  const receipt = store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  assert.ok(receipt.goalId);
  const goal = store.getGoal(receipt.goalId)!;
  assert.equal(goal.status, "active");
  return goal;
}

function registerTask(store: OrchestratorStore, goalId: string) {
  const receipt = store.proposeTask(
    {
      goalId,
      title: "Task",
      description: "",
      acceptance: ["Keep the status"],
      paths: ["docs/status.md"],
      actor: "Executor",
      profile: "base",
      dependsOn: [],
      budgets,
    },
    { kind: "operator" },
  );
  assert.equal(receipt.status, "registered");
  return receipt.taskId;
}

function beginTerminalTaskCheck(store: OrchestratorStore, goalId: string) {
  const taskId = registerTask(store, goalId);
  assert.ok(
    store.transitionV2Task(taskId, store.v2Task(taskId)!.revision, {
      stage: "withdrawn",
      reason: "goal-discard",
    }),
  );
  // 終端 Task に後処理待ちの Check 記録が残った状態を作る。
  return store.beginCheckRun({
    taskId,
    name: "verification",
    location: "verification-vm",
    point: "before-ai-review",
    mode: "gate",
    commit: main,
  });
}

function checkStatus(store: OrchestratorStore, runId: string) {
  return store.workflowRead(
    (db) =>
      db
        .query<{ status: string }>("SELECT status FROM check_runs WHERE id = ?")
        .get(runId)?.status,
  );
}

function recordPlannerAnswer(store: OrchestratorStore, taskId: string) {
  store.workflowWrite((db, audit) => {
    const state = store.knownV2Task(taskId)!;
    const pinned = transitionV2Task(db, audit, taskId, state.revision, {
      stage: "implement",
      reason: "started",
      baseMainCommit: main,
    })!;
    saveExecutorQuestion(
      db,
      audit,
      pinned,
      {
        kind: "specification",
        basis: "repo-doc",
        target: "Status",
        evidence: "The example uses an active Goal.",
        text: "Which Goal status should the example use?",
      },
      "executor-fixture",
    );
    const answer = answerExecutorQuestion(
      db,
      audit,
      pinned,
      executorQuestion(db, pinned)!,
      "Use an active Goal.",
      {
        writer: "planner",
        executionId: "planner-fixture",
        grounding: { basis: "repo-doc", citations: ["docs/status.md:1"] },
      },
    );
    assert.ok(answer.ok && answer.next);
    assert.ok(
      transitionV2Task(db, audit, taskId, answer.next.revision, {
        stage: "done",
        reason: "pr-merged",
        candidateCommit: main,
      }),
    );
  });
  const entry = store.plannerAnswerHistory().entries[0];
  assert.ok(entry);
  return entry.answerEventId;
}

function statusValue(value: unknown) {
  return value instanceof Uint8Array ? [...value] : value;
}

function outcome<T>(action: () => T): T | { error: string } {
  try {
    return action();
  } catch (error) {
    if (!(error instanceof OrchestratorStoreError)) throw error;
    return { error: error.code };
  }
}

function corruptGoals(
  store: OrchestratorStore,
  ids: readonly string[],
  status: (typeof statuses)[number][1],
) {
  store.workflowWrite((db) => {
    // 読み出し時の型の幅を確認する。永続 DB の NOT NULL・CHECK は残す。
    db.exec(`CREATE TEMP TABLE goals AS
      SELECT id, proposal_id, content_json, digest, +status AS status, created_at,
             planning_commit, base_commit, ref FROM main.goals`);
    for (const id of ids) {
      if (status instanceof Uint8Array)
        db.query("UPDATE goals SET status = x'616374697665' WHERE id = ?").run(
          id,
        );
      else db.query("UPDATE goals SET status = ? WHERE id = ?").run(status, id);
    }
  });
}

function snapshot(status: (typeof statuses)[number][1]) {
  using fixture = orchestratorFixture("goal-status-");
  const { store } = fixture;
  const v1 = registerGoal(store, "v1");
  const v1Task = registerTask(store, v1.id);
  const request = {
    actor: "Reviewer",
    mode: "observation",
    taskId: v1Task,
    requestedBy: origin,
  } as const;
  const queued = store.createExecution(request);
  const v2 = registerGoal(store, "v2");
  const v2Task = registerTask(store, v2.id);
  const state = store.knownV2Task(v2Task)!;
  const queuedTurn = store.reserveConductorExecution(
    "queued-before-status-change",
    {
      work: "stage",
      task: state,
    },
  );
  assert.ok(queuedTurn);
  const correction = registerGoal(store, "v2");
  const correctionTask = registerTask(store, correction.id);
  const answerEventId = recordPlannerAnswer(store, correctionTask);
  const complete = registerGoal(store, "v2");
  const candidate = store.nextGoalPlanningCandidate(
    Date.now(),
    (id) => id !== complete.id,
  );
  const turn = candidate && store.loadGoalPlanningTurn(candidate);
  assert.equal(turn?.goal.id, complete.id);
  assert.ok(turn);
  const discard = registerGoal(store, "v2");
  const authorized = registerGoal(store, "v2");
  const retiringCheck = beginTerminalTaskCheck(store, authorized.id);
  store.workflowWrite((_db, audit) => {
    audit.append("goal.planner-authorized", "goal", complete.id, {
      triggerEventId: turn.event,
      executionId: "planner-completion",
    });
    audit.append("goal.discard-authorized", "goal", authorized.id, {
      workflow: "v2",
      origin: { kind: "operator", channel: "cli" },
    });
  });
  const sibling = registerGoal(store, "v2");
  const siblingTask = registerTask(store, sibling.id);
  const ids = [
    v1.id,
    v2.id,
    correction.id,
    complete.id,
    discard.id,
    authorized.id,
  ];
  corruptGoals(store, ids, status);
  const getStatus = (id: string) =>
    store.workflowRead((db) =>
      statusValue(
        db
          .query<{ status: unknown }>("SELECT status FROM goals WHERE id = ?")
          .get(id)?.status,
      ),
    );
  const discardGoal = (goal: typeof discard) =>
    outcome(() => store.discardV2Goal(goal.id, goal.ref, "cli").status);
  const statusEvents = (id: string) =>
    store
      .listEvents({ subjectId: id, limit: 30 })
      .map(({ kind }) => kind)
      .filter((kind) =>
        [
          "goal.v2-completed",
          "goal.planner-settled",
          "goal.discard-authorized",
          "goal.status",
          "goal.planner-correction-reopened",
          "decision.planner-overturned",
        ].includes(kind),
      );
  const readyV1 = store.readyTasks(10, []).some(({ id }) => id === v1Task);
  const readyV2 = store
    .readyV2Tasks("9999", new Set())
    .some(({ taskId }) => taskId === v2Task);
  const begun = store.beginV2Stage(v2Task, state.revision);
  const authorize = store.runConductorExecution(queuedTurn, () => {
    try {
      store.authorizeConductorEffect();
      return true;
    } catch (error) {
      if (!(error instanceof StaleConductorExecution)) throw error;
      return false;
    }
  });
  store.settleConductorExecution(queuedTurn, {
    executionId: queuedTurn.id,
    outcome: "succeeded",
  });
  const reserve = store.reserveConductorExecution("goal-status-reservation", {
    work: "stage",
    task: state,
  });
  if (reserve)
    store.settleConductorExecution(reserve, {
      executionId: reserve.id,
      outcome: "succeeded",
    });
  const result = {
    initialV1: v1.status,
    initialV2: v2.status,
    readyV1,
    claim: Boolean(store.claimTask(v1Task)),
    pin: store.recordGoalCommit(v1.id, main, "planning", { activeOnly: true }),
    legacyDiscard: outcome(() => {
      store.assertGoalDiscardable(v1.id, { withoutPr: true });
      return "eligible";
    }),
    create: outcome(() => store.createExecution(request).status),
    start: outcome(() => {
      store.startExecution(queued.id);
      return store.getExecution(queued.id)?.status;
    }),
    readyV2,
    begin: begun,
    authorize,
    reserve: Boolean(reserve),
    complete: store.completeV2Goal(complete.id, {
      main,
      triggerEventId: turn.event,
      noteVersion: turn.note.version,
      executionId: "planner-completion",
      invocationId: "planner-completion",
      evidence: [],
    }),
    reopen: outcome(() =>
      store.overturnPlannerAnswer(
        correctionTask,
        answerEventId,
        "Use a done Goal.",
      ),
    ),
    discard: discardGoal(discard),
    discardAuthorized: discardGoal(authorized),
    discardCheck: checkStatus(store, retiringCheck),
    completionStatus: getStatus(complete.id),
    reopenedStatus: getStatus(correction.id),
    discardStatus: getStatus(discard.id),
    authorizedStatus: getStatus(authorized.id),
    completionEvents: statusEvents(complete.id),
    reopenEvents: statusEvents(correction.id),
    discardEvents: statusEvents(discard.id),
    authorizedEvents: statusEvents(authorized.id),
    listedGoals: outcome(() =>
      store
        .listGoals()
        .flatMap(({ id }) =>
          id === v2.id ? ["checked"] : id === sibling.id ? ["sibling"] : [],
        )
        .sort(),
    ),
    siblingStarts: store.beginV2Stage(
      siblingTask,
      store.v2Task(siblingTask)!.revision,
    ),
  };
  assert.equal(result.discardCheck, "interrupted");
  if (process.env.AB_GOAL_STATUS_REFERENCE !== "1") {
    store.auditInvalidGoalStatuses();
    store.auditInvalidGoalStatuses();
    const invalid = !knownStatuses.has(status);
    for (const id of ids) {
      const rejections = store
        .listEvents({ subjectId: id, limit: 30 })
        .filter(({ kind }) => kind === goalStatusRejected);
      assert.deepEqual(
        rejections.map(({ data }) => data),
        invalid ? [{ reason: "invalid-goal-status" }] : [],
      );
    }
    const problems = operatorProblems(store, false).filter(
      (problem) =>
        problem.kind === "goal-v2-held" &&
        problem.code === "invalid-goal-status",
    );
    assert.equal(problems.length, invalid ? ids.length : 0);
    assert.ok(result.siblingStarts);
  }
  return result;
}

test(
  "Goal の状態を origin/main の判定と保存値の全ケースで比較する",
  { timeout: 45_000 },
  () => {
    const current = statuses.map(([, status]) => snapshot(status));
    const prefix = "GOAL_STATUS_SNAPSHOT ";
    if (process.env.AB_GOAL_STATUS_REFERENCE === "1") {
      console.log(prefix + JSON.stringify(current));
      return;
    }
    const legacy = spawnSync(
      process.execPath,
      [
        "test",
        "--preload",
        "./test/goal-status-reference.ts",
        "--test-name-pattern",
        "origin/main",
        "test/goal-status.test.ts",
      ],
      {
        env: { ...process.env, AB_GOAL_STATUS_REFERENCE: "1" },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    assert.ifError(legacy.error);
    assert.equal(legacy.status, 0, legacy.stdout + legacy.stderr);
    const output = legacy.stdout
      .split("\n")
      .find((line) => line.startsWith(prefix));
    assert.ok(output, legacy.stdout);
    const previous: typeof current = JSON.parse(output.slice(prefix.length));
    const denied = { error: "goal-inactive" };
    const expectedDifferences = {
      create: ["queued", denied],
      start: ["running", denied],
      authorize: [true, false],
      reserve: [true, false],
      discardAuthorized: ["discarding", denied],
    };
    const differences = current.map((row, index) => {
      const old = previous[index]!;
      return Object.fromEntries(
        Object.entries(row).flatMap(([key, value]) =>
          JSON.stringify(old[key as keyof typeof old]) === JSON.stringify(value)
            ? []
            : [[key, [old[key as keyof typeof old], value]]],
        ),
      );
    });
    assert.deepEqual(
      differences,
      statuses.map(([, status]) =>
        knownStatuses.has(status)
          ? {}
          : {
              ...expectedDifferences,
              listedGoals: [
                status instanceof Uint8Array
                  ? { error: "read-failed" }
                  : ["checked", "sibling"],
                ["sibling"],
              ],
            },
      ),
      JSON.stringify(
        statuses.map(([label], index) => ({
          label,
          differences: differences[index],
        })),
        null,
        2,
      ),
    );
  },
);

test("不正な Goal の拒否をその場で記録し、未選択行も監査する", () => {
  using fixture = orchestratorFixture("goal-status-audit-");
  const { store } = fixture;
  const launch = registerGoal(store, "v2");
  const taskId = registerTask(store, launch.id);
  const discard = registerGoal(store, "v2");
  const passive = registerGoal(store, "v2");
  store.workflowWrite((_db, audit) =>
    audit.append("goal.discard-authorized", "goal", discard.id, {
      workflow: "v2",
      origin: { kind: "operator", channel: "cli" },
    }),
  );
  corruptGoals(store, [launch.id, discard.id, passive.id], "paused");
  const rejected = (id: string) =>
    store
      .listEvents({ subjectId: id, limit: 30 })
      .filter(({ kind }) => kind === goalStatusRejected).length;
  assert.equal(
    store.beginV2Stage(taskId, store.v2Task(taskId)!.revision),
    false,
  );
  assert.equal(rejected(launch.id), 1);
  store.workflowWrite((db, audit) =>
    finalizeV2GoalDiscard(db, audit, discard.id),
  );
  assert.equal(store.getGoal(discard.id)?.status, "paused");
  assert.deepEqual(
    store.workflowRead((db) =>
      db.query("SELECT status FROM goals WHERE id = ?").get(discard.id),
    ),
    { status: "paused" },
  );
  assert.equal(rejected(discard.id), 1);
  assert.equal(rejected(passive.id), 0);
  store.auditInvalidGoalStatuses();
  store.auditInvalidGoalStatuses();
  assert.deepEqual(
    [launch.id, discard.id, passive.id].map(rejected),
    [1, 1, 1],
  );
});

test("Goal 破棄は取り下げ済み Task を飛ばし、残った Check は回収する", () => {
  using fixture = orchestratorFixture("goal-discard-terminal-");
  const { store } = fixture;
  const goal = registerGoal(store, "v2");
  const run = beginTerminalTaskCheck(store, goal.id);
  const pending = registerTask(store, goal.id);
  assert.equal(store.v2GoalDiscardTaskCount(goal.id), 1);
  store.workflowWrite((_db, audit) =>
    audit.append("goal.discard-authorized", "goal", goal.id, {
      workflow: "v2",
      origin: { kind: "operator", channel: "cli" },
    }),
  );
  store.workflowRead((db) => {
    assert.deepEqual(deferredV2GoalWithdrawals(db), [{ id: pending }]);
    assert.deepEqual(runningTerminalTaskChecks(db, goal.id), [{ id: run }]);
  });
});

test("Goal 破棄の再開は取り下げ済み Task だけの Goal を確定する", () => {
  using fixture = orchestratorFixture("goal-discard-idle-");
  const { store } = fixture;
  const goal = registerGoal(store, "v2");
  const task = registerTask(store, goal.id);
  assert.ok(
    store.transitionV2Task(task, store.v2Task(task)!.revision, {
      stage: "withdrawn",
      reason: "goal-discard",
    }),
  );
  store.workflowWrite((_db, audit) =>
    audit.append("goal.discard-authorized", "goal", goal.id, {
      workflow: "v2",
      origin: { kind: "operator", channel: "cli" },
    }),
  );
  assert.deepEqual(store.workflowRead(recoverableV2GoalDiscards), [
    { id: goal.id },
  ]);
  store.recoverV2GoalDiscards();
  assert.equal(store.getGoal(goal.id)?.status, "cancelled");
});

test("Goal モデルの保存形式とコマンドの前提を検査する", () => {
  for (const status of [undefined, null, "", 1, NaN, false, {}, ["active"]])
    assert.equal(validStoredGoalStatus(status), false);
  const active = restoreGoalLifecycle("goal", "active")!;
  const done = restoreGoalLifecycle("goal", "done")!;
  assert.equal(goalLifecycle.complete(active, { discarding: false }).ok, true);
  assert.equal(goalLifecycle.complete(active, { discarding: true }).ok, false);
  assert.equal(goalLifecycle.complete(done, { discarding: false }).ok, false);
  assert.equal(goalLifecycle.reopen(done, { merged: true }).ok, true);
  assert.equal(goalLifecycle.reopen(done, { merged: false }).ok, false);
  assert.equal(goalLifecycle.reopen(active, { merged: true }).ok, false);
  assert.equal(
    goalLifecycle.cancel(active, { authorized: true, idle: true }).ok,
    true,
  );
  assert.equal(
    goalLifecycle.cancel(active, { authorized: false, idle: true }).ok,
    false,
  );
  assert.equal(
    goalLifecycle.cancel(active, { authorized: true, idle: false }).ok,
    false,
  );
  assert.equal(
    goalLifecycle.cancel(done, { authorized: true, idle: true }).ok,
    false,
  );
});
