import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { conductorReserved } from "../src/local-orchestrator/conductor-execution.ts";
import { contentDigest, goalBranch } from "../src/local-orchestrator/model.ts";
import {
  goalAcceptanceTask,
  RELEASABLE_MAIN,
} from "../src/local-orchestrator/next-task.ts";
import { screenOperatorReadReply } from "../src/local-orchestrator/operator-api.ts";
import { plannerQuestionCandidateCategory } from "../src/local-orchestrator/executor-question.ts";
import { conciergeInbox } from "../src/local-orchestrator/inbox.ts";
import {
  operatorProblems,
  projectOperatorInbox,
  readOperatorTask,
  v2HoldGuidance,
} from "../src/local-orchestrator/operator-read.ts";
import {
  boundV2CheckApprovalRequest,
  MAX_V2_JOURNAL_ATTEMPT,
  saveV2CheckEvidence,
  v2BaseFenced,
  v2CheckApprovalRequest,
} from "../src/local-orchestrator/workflow-store.ts";
import {
  openTestStore,
  orchestratorFixture,
} from "./local-orchestrator-fixture.ts";

const budgets = { maxExecutionMs: 1000, maxRetries: 2, maxTokens: 500 };
const goal = {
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
const operator = { kind: "operator" } as const;
const human = { kind: "human" } as const;
const host = { kind: "host" } as const;
const base = "a".repeat(40);

type Store = ReturnType<typeof orchestratorFixture>["store"];

function registerGoal(store: Store, content: unknown = goal) {
  const proposal = store.proposeGoal(content, operator);
  const receipt = store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: human,
  });
  return receipt.goalId!;
}

function registerV2Task(store: Store) {
  store.configureNextTaskSource({ next: goalAcceptanceTask });
  store.configureWorkflow("v2");
  const id = registerGoal(store);
  store.configureWorkflow("v1");
  const [first] = store.listTasks(id);
  assert.ok(first);
  return { id, first };
}

test("Workplace shows Investigator activity and preserves the Operator hold during an attachment", async () => {
  using fixture = orchestratorFixture("conductor-store-");
  const { store, root } = fixture;
  const { first } = registerV2Task(store);
  const read = () => readOperatorTask(store, root, first.id);
  const cause = { stage: "implement", target: "src/", evidence: "fixture" };
  const start = (revision: number, executionId: string, attachment: boolean) =>
    store.workflowWrite((_, audit) => {
      audit.append("task.investigator-started", "task", first.id, {
        revision,
        executionId,
        cause,
        attachment,
      });
      return audit.at;
    });
  const held = store.transitionV2Task(first.id, 0, {
    stage: "implement",
    reason: "no-changes",
    holdReason: "no-changes",
    baseMainCommit: base,
  })!;
  const since = start(held.revision, "investigator-1", false);
  const diagnosing = (await read())?.workflow;
  assert.deepEqual(diagnosing?.investigator, { since, attachment: false });
  assert.deepEqual(diagnosing.wait, {
    since,
    lastProgressAt: since,
    waitingFor: "investigator",
    nextAutomatic: "investigator-result",
  });

  const limited = store.transitionV2Task(first.id, held.revision, {
    stage: "implement",
    reason: "task-budget",
    holdReason: "task-budget",
  })!;
  const attachmentSince = start(limited.revision, "investigator-2", true);
  const attaching = (await read())?.workflow;
  assert.deepEqual(attaching?.investigator, {
    since: attachmentSince,
    attachment: true,
  });
  assert.equal(attaching.holdReason, "task-budget");
  assert.equal(attaching.wait?.waitingFor, "task-budget");
  assert.equal(attaching.wait?.nextAutomatic, null);

  const diagnosis = {
    class: "task-content",
    recommended: "executor-fix",
    evidence: [{ kind: "log", ref: "FAILED: fixture assertion" }],
  };
  const decision = { action: "human", reason: "task-budget" };
  store.workflowWrite((db, audit) => {
    audit.append("task.investigator-finished", "task", first.id, {
      revision: limited.revision,
      executionId: "investigator-2",
      cause,
      classification: diagnosis.class,
      recommended: diagnosis.recommended,
      evidenceDigest: contentDigest(diagnosis.evidence),
      decision,
    });
    db.query("INSERT INTO v2_diagnoses VALUES (?, ?, ?)").run(
      "investigator-2",
      first.id,
      JSON.stringify(diagnosis),
    );
  });
  const finished = (await read())?.workflow;
  assert.equal(finished?.investigator, undefined);
  assert.deepEqual(finished?.diagnosis, { diagnosis, decision });

  const screened = await readOperatorTask(
    store,
    root,
    first.id,
    async (...text) => {
      if (
        text.some(
          (value) =>
            typeof value === "string" && value.includes("fixture assertion"),
        )
      )
        throw new Error("screened");
    },
  );
  assert.deepEqual(screened?.workflow?.diagnosis, { decision });
  const reply = await read();
  await screenOperatorReadReply(
    "task.get",
    reply,
    JSON.stringify(reply),
    async (serialized) => {
      if (
        typeof serialized === "string" &&
        serialized.includes("fixture assertion")
      )
        throw new Error("screened");
    },
  );
  assert.deepEqual(reply?.workflow?.diagnosis, { decision });
});

test("Inbox keeps a human hold when stored recovery details cannot be read", async (t) => {
  using fixture = orchestratorFixture("conductor-store-");
  const { store } = fixture;
  const { first } = registerV2Task(store);
  const warn = t.mock.method(console, "warn", () => {});
  const source = { store, target: "fixture" };
  const setHold = (
    holdReason: string,
    stage: "plan" | "implement" = "implement",
  ) =>
    store.transitionV2Task(first.id, store.v2Task(first.id)!.revision, {
      stage,
      reason: holdReason,
      holdReason,
      baseMainCommit: base,
    })!;
  const held = setHold("task-budget");
  // SQLite accepts JSON null, but this table normally stores a recovery snapshot.
  store.workflowWrite((db) =>
    db.query("INSERT INTO v2_recovery VALUES (?, 'null')").run(first.id),
  );
  assert.throws(() => store.v2TaskOperatorView(first.id), {
    code: "read-failed",
  });
  const id = `task-v2-held:${first.id}:${held.revision}`;
  const item = projectOperatorInbox(source).find((entry) => entry.id === id);
  assert.partialDeepStrictEqual(item, { at: held.updatedAt, weight: "action" });
  assert.ok((await conciergeInbox(source)).some((entry) => entry.id === id));

  setHold("base-unavailable", "plan");
  assert.ok(
    projectOperatorInbox(source).every(
      ({ subject }) => subject.taskId !== first.id,
    ),
  );
  const laterBaseHold = setHold("base-unavailable");
  assert.ok(
    projectOperatorInbox(source).some(
      ({ id }) => id === `task-v2-held:${first.id}:${laterBaseHold.revision}`,
    ),
  );

  for (const code of [
    "withdraw-pending",
    "investigator-replan",
    "env-missing",
  ]) {
    const state = setHold(code);
    if (code === "env-missing")
      store.workflowWrite((_db, audit) =>
        audit.append("task.repair-state", "task", first.id, {
          revision: state.revision,
          cause: "environment",
          status: "investigating",
        }),
      );
    assert.ok(
      projectOperatorInbox(source).every(
        ({ subject }) => subject.taskId !== first.id,
      ),
      code,
    );
  }

  for (const stage of ["human-review", "merge-queue"] as const) {
    store.transitionV2Task(first.id, store.v2Task(first.id)!.revision, {
      stage,
      reason: "fixture",
      holdReason: null,
      candidateCommit: "b".repeat(40),
    });
    const previousCalls = warn.mock.callCount();
    assert.ok(
      projectOperatorInbox(source).every(
        ({ subject }) => subject.taskId !== first.id,
      ),
    );
    assert.deepEqual(warn.mock.calls[previousCalls]?.arguments, [
      `受付箱で Task ${first.id}（${stage}）の待機情報を読み取れませんでした。`,
    ]);
  }
});

test("Unreadable question details do not remove the Task hold from either inbox", async (t) => {
  using fixture = orchestratorFixture("conductor-store-");
  const { store } = fixture;
  const { first } = registerV2Task(store);
  t.mock.method(console, "warn", () => {});
  const held = store.transitionV2Task(first.id, 0, {
    stage: "implement",
    reason: "executor-question",
    holdReason: "executor-question",
    baseMainCommit: base,
  })!;
  store.workflowWrite((db, audit) =>
    db
      .query(
        `INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
              VALUES ('broken-question', ?, 'task.question-asked', 'task', ?, 'null')`,
      )
      .run(audit.at, first.id),
  );
  assert.throws(() => store.v2TaskOperatorView(first.id), {
    code: "read-failed",
  });
  const source = { store, target: "fixture" };
  const id = `task-v2-held:${first.id}:${held.revision}`;
  for (const items of [
    projectOperatorInbox(source),
    await conciergeInbox(source),
  ])
    assert.partialDeepStrictEqual(
      items.find((item) => item.id === id),
      {
        kind: "task-v2-held",
        state: "open",
        weight: "action",
      },
    );
});

test("v2 registration records Goal workflow, footprint and initial Task proposal", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  const legacy = registerGoal(store);
  const { id, first } = registerV2Task(store);
  assert.equal(store.goalWorkflow(legacy), "v1");
  assert.equal(store.goalWorkflow(id), "v2");
  assert.deepEqual(first.content.acceptance, ["Pass", RELEASABLE_MAIN]);
  assert.equal(store.getProposal(first.proposalId)?.source.kind, "host");
  assert.equal(store.v2Task(first.id)?.stage, "plan");
  assert.deepEqual(
    store.workflowRead((db) =>
      db
        .query(
          "SELECT task_id AS taskId, paths_json AS paths FROM footprints WHERE goal_id = ? AND kind = 'predicted' ORDER BY rowid",
        )
        .all(id),
    ),
    [
      { taskId: null, paths: JSON.stringify(goal.scope.paths) },
      { taskId: first.id, paths: JSON.stringify(first.content.paths) },
    ],
  );
});

test("v2 Goal registration leaves no legacy decomposition", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  const legacy = registerGoal(store);
  const { id } = registerV2Task(store);
  assert.ok(store.goalDecomposition(legacy));
  assert.equal(store.goalDecomposition(id), null);
});

test("the synthesized v2 Task honors the configured registration approval", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  store.setProjectDefaults({ "task-registration": "human" }, operator);
  store.configureNextTaskSource({ next: goalAcceptanceTask });
  store.configureWorkflow("v2");
  const id = registerGoal(store);
  const task = store
    .listProposals({ status: "pending" })
    .find(({ kind }) => kind === "task");
  assert.ok(task);
  assert.equal(task.source.kind, "host");
  assert.deepEqual(store.listTasks(id), []);
  assert.equal(store.nextStartableV2Task(), null);
  const approval = store.decide(task.id, {
    digest: task.digest,
    decision: "approve",
    answerer: human,
  });
  assert.ok(approval.taskId);
  assert.equal(store.v2Task(approval.taskId)?.stage, "plan");
});

test("legacy readyTasks and claimTask exclude v2 Tasks", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  const { first } = registerV2Task(store);
  assert.equal(
    store.readyTasks(100, []).some(({ id }) => id === first.id),
    false,
  );
  assert.equal(store.claimTask(first.id), null);
});

test("v2 Task registration refuses Task dependencies", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  const { first } = registerV2Task(store);
  assert.throws(
    () =>
      store.proposeTask({ ...first.content, dependsOn: [first.id] }, operator),
    { code: "task-constraints" },
  );
});

test("v2 Task registration requires the Executor actor", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  const { first } = registerV2Task(store);
  assert.throws(
    () =>
      store.proposeTask(
        { ...first.content, actor: "Researcher", paths: [] },
        operator,
      ),
    { code: "task-constraints" },
  );
});

for (const [stage, runnable] of [
  ["plan", true],
  ["implement", true],
  ["check", true],
  ["ai-review", true],
  ["human-review", false],
  ["merge-queue", false],
  ["done", false],
  ["withdrawn", false],
] as const) {
  test(`Conductor starts ${stage} only when eligible and unheld`, () => {
    using fixture = orchestratorFixture("conductor-stage-");
    const { store } = fixture;
    const { first } = registerV2Task(store);
    const staged = store.transitionV2Task(first.id, 0, {
      stage,
      reason: "fixture",
      baseMainCommit: base,
      candidateCommit: "b".repeat(40),
      holdReason: null,
    });
    assert.equal(staged?.stage, stage);
    assert.ok(staged);
    assert.equal(
      store.nextStartableV2Task()?.taskId,
      runnable ? first.id : undefined,
    );
    assert.equal(store.beginV2Stage(first.id, staged.revision), runnable);
    if (runnable) {
      const held = store.transitionV2Task(first.id, staged.revision, {
        stage,
        reason: "hold",
        holdReason: "needs-scope",
      });
      assert.equal(held?.holdReason, "needs-scope");
      assert.ok(held);
      assert.equal(store.nextStartableV2Task(), null);
      assert.equal(store.beginV2Stage(first.id, held.revision), false);
    }
  });
}

test("the earliest nonterminal Task blocks later Tasks and terminal stages leave Goal completion to the Planner", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  store.configureNextTaskSource({ next: goalAcceptanceTask });
  store.configureWorkflow("v2");
  const id = registerGoal(store);
  const [first] = store.listTasks(id);
  assert.ok(first);
  const second = store.proposeTask(
    { ...first.content, title: "Follow-up" },
    host,
  );
  assert.equal(second.status, "registered");
  assert.equal(store.nextGoalPlanningTurn(), undefined);
  assert.equal(store.nextStartableV2Task()?.taskId, first.id);
  assert.equal(store.beginV2Stage(second.taskId, 0), false);
  assert.equal(store.beginV2Stage(first.id, 1), false);
  assert.equal(store.beginV2Stage(first.id, 0), true);

  store.transitionV2Task(first.id, 0, {
    stage: "plan",
    reason: "hold",
    holdReason: "needs-scope",
  });
  assert.equal(store.nextStartableV2Task(), null);
  store.transitionV2Task(first.id, 1, {
    stage: "human-review",
    reason: "review-pass",
    holdReason: null,
    baseMainCommit: base,
    candidateCommit: "b".repeat(40),
  });
  assert.equal(store.nextStartableV2Task(), null);
  assert.equal(store.getTask(first.id)?.status, "registered");
  store.transitionV2Task(first.id, 2, { stage: "done", reason: "pr-merged" });
  assert.equal(store.getTask(first.id)?.status, "succeeded");
  assert.equal(store.nextStartableV2Task()?.taskId, second.taskId);
  assert.equal(store.getGoal(id)?.status, "active");
  store.transitionV2Task(second.taskId, 0, {
    stage: "withdrawn",
    reason: "operator-withdraw",
  });
  assert.equal(store.getTask(second.taskId)?.status, "cancelled");
  assert.equal(store.getGoal(id)?.status, "active");
  assert.equal(
    store
      .listEvents({ subjectId: id, limit: 20 })
      .filter(({ kind }) => kind === "goal.v2-completed").length,
    0,
  );
  assert.throws(
    () =>
      store.transitionV2Task(first.id, 3, {
        stage: "done",
        reason: "field-only update",
        candidateCommit: "c".repeat(40),
      }),
    { code: "invalid-params" },
  );
});

test("the per-Goal limit admits the first two nonterminal v2 Tasks by rowid", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  const { first } = registerV2Task(store);
  const second = store.proposeTask({ ...first.content, title: "Second" }, host);
  const third = store.proposeTask({ ...first.content, title: "Third" }, host);
  assert.equal(second.status, "registered");
  assert.equal(third.status, "registered");

  assert.equal(store.nextStartableV2Task()?.taskId, first.id);
  assert.equal(store.beginV2Stage(first.id, 0), true);
  assert.equal(store.beginV2Stage(second.taskId, 0), false);

  using concurrent = openTestStore(state.filename, undefined, {
    maxActiveTasksPerGoal: 2,
  });
  const limitTwo = concurrent.store;
  assert.equal(limitTwo.nextStartableV2Task()?.taskId, first.id);
  assert.equal(limitTwo.beginV2Stage(first.id, 0), true);
  assert.equal(limitTwo.beginV2Stage(second.taskId, 0), true);
  assert.equal(limitTwo.beginV2Stage(third.taskId, 0), false);

  limitTwo.transitionV2Task(first.id, 0, {
    stage: "plan",
    reason: "hold",
    holdReason: "needs-scope",
  });
  assert.equal(store.nextStartableV2Task(), null);
  assert.equal(limitTwo.nextStartableV2Task()?.taskId, second.taskId);

  limitTwo.transitionV2Task(second.taskId, 0, {
    stage: "plan",
    reason: "hold",
    holdReason: "base-unavailable",
  });
  const retryBefore = limitTwo.v2Task(second.taskId)!.updatedAt;
  assert.equal(store.nextRetryableV2Plan(retryBefore), null);
  assert.equal(
    limitTwo.nextRetryableV2Plan(retryBefore)?.taskId,
    second.taskId,
  );

  limitTwo.transitionV2Task(second.taskId, 1, {
    stage: "implement",
    reason: "started",
    holdReason: null,
    baseMainCommit: base,
  });
  const execution = limitTwo.createExecution({
    actor: "Executor",
    mode: "task",
    taskId: second.taskId,
    requestedBy: host,
  });
  assert.equal(limitTwo.getExecution(execution.id)?.status, "queued");
  assert.equal(limitTwo.nextStartableV2Task(), null);

  limitTwo.transitionV2Task(first.id, 1, {
    stage: "withdrawn",
    reason: "operator-withdraw",
  });
  assert.equal(limitTwo.nextStartableV2Task()?.taskId, third.taskId);
});

for (const pinFirst of [true, false]) {
  test(`lowering the Goal limit preserves pinned Tasks (first pinned: ${pinFirst})`, () => {
    using state = orchestratorFixture("conductor-store-");
    using concurrent = openTestStore(state.filename, undefined, {
      maxActiveTasksPerGoal: 2,
    });
    const { store } = concurrent;
    const { first } = registerV2Task(store);
    const second = store.proposeTask(
      { ...first.content, title: "Second" },
      host,
    );
    const third = store.proposeTask({ ...first.content, title: "Third" }, host);
    assert.equal(second.status, "registered");
    assert.equal(third.status, "registered");

    const pinned = pinFirst ? [first.id, second.taskId] : [second.taskId];
    for (const taskId of pinned) {
      assert.equal(store.beginV2Stage(taskId, 0), true);
      store.transitionV2Task(taskId, 0, {
        stage: "implement",
        reason: "fixture-start",
        baseMainCommit: base,
      });
    }
    store.close();

    using reopened = openTestStore(state.filename, undefined, {
      maxActiveTasksPerGoal: 1,
    });
    const lower = reopened.store;
    const seen = new Set<string>();
    for (const taskId of pinned) {
      assert.equal(lower.nextStartableV2Task(seen)?.taskId, taskId);
      assert.equal(lower.beginV2Stage(taskId, 1), true);
      seen.add(taskId);
    }
    assert.equal(lower.nextStartableV2Task(seen), null);
    if (!pinFirst) assert.equal(lower.beginV2Stage(first.id, 0), false);
    assert.equal(lower.beginV2Stage(third.taskId, 0), false);
  });
}

test("switching to v1 leaves active v2 Goals for the v2 runtime", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  store.configureNextTaskSource({ next: goalAcceptanceTask });
  store.configureWorkflow("v2");
  const id = registerGoal(store);
  const [task] = store.listTasks(id);
  store.transitionV2Task(task!.id, 0, {
    stage: "done",
    reason: "pr-merged",
    baseMainCommit: base,
    candidateCommit: "b".repeat(40),
  });
  assert.equal(store.hasV2Workflow(), true);
  store.configureWorkflow("v1");
  assert.equal(store.getGoal(id)?.status, "active");
  assert.equal(store.goalWorkflow(id), "v2");
  assert.equal(store.hasV2Workflow(), true);
});

test("v1 configuration holds unfinished v2 Tasks with the workflow-specific reason", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  store.configureNextTaskSource({ next: goalAcceptanceTask });
  store.configureWorkflow("v2");
  const goalId = registerGoal(store);
  const [task] = store.listTasks(goalId);
  store.configureWorkflow("v1");
  store.holdSuspendedV2Tasks("workflow-v1-configured");
  assert.equal(store.v2Task(task!.id)?.holdReason, "workflow-v1-configured");
  assert.equal(store.nextStartableV2Task(), null);
});

test("Goal turn facts exclude held done and withdrawn Tasks", () => {
  using state = orchestratorFixture("conductor-store-terminal-facts-");
  const { store } = state;
  const done = registerV2Task(store);
  const withdrawn = registerV2Task(store);
  const terminal = (taskId: string, stage: "done" | "withdrawn") => {
    const held = store.transitionV2Task(taskId, 0, {
      stage: "implement",
      reason: "fixture",
      baseMainCommit: base,
      candidateCommit: "b".repeat(40),
      holdReason: "publish-disabled",
    })!;
    assert.ok(
      store.transitionV2Task(taskId, held.revision, {
        stage,
        reason: stage === "done" ? "pr-merged" : "operator-withdraw",
        holdReason: "publish-disabled",
      }),
    );
  };
  terminal(done.first.id, "done");
  terminal(withdrawn.first.id, "withdrawn");
  const facts = store.goalTurnFacts([done.id, withdrawn.id]);
  assert.equal(facts.get(done.id)?.heldTasks, 0);
  assert.equal(facts.get(withdrawn.id)?.heldTasks, 0);
});

test("inbox rows omit held done and withdrawn Tasks", () => {
  using state = orchestratorFixture("conductor-store-terminal-inbox-");
  const { store } = state;
  const done = registerV2Task(store);
  const withdrawn = registerV2Task(store);
  const terminal = (taskId: string, stage: "done" | "withdrawn") => {
    const held = store.transitionV2Task(taskId, 0, {
      stage: "implement",
      reason: "fixture",
      baseMainCommit: base,
      candidateCommit: "b".repeat(40),
      holdReason: "publish-disabled",
    })!;
    assert.ok(
      store.transitionV2Task(taskId, held.revision, {
        stage,
        reason: stage === "done" ? "pr-merged" : "operator-withdraw",
        holdReason: "publish-disabled",
      }),
    );
  };
  terminal(done.first.id, "done");
  terminal(withdrawn.first.id, "withdrawn");
  const rows = store.inboxRows(false, "1970-01-01T00:00:00.000Z");
  assert.equal(
    rows.some(({ taskId }) => taskId === done.first.id),
    false,
  );
  assert.equal(
    rows.some(({ taskId }) => taskId === withdrawn.first.id),
    false,
  );
});

test("inbox omits a withdrawn Task with unreadable recovery", (t) => {
  using state = orchestratorFixture("conductor-store-terminal-recovery-");
  const { store } = state;
  const { first } = registerV2Task(store);
  t.mock.method(console, "warn", () => {});
  const held = store.transitionV2Task(first.id, 0, {
    stage: "implement",
    reason: "fixture",
    baseMainCommit: base,
    holdReason: "task-budget",
  })!;
  assert.ok(
    store.transitionV2Task(first.id, held.revision, {
      stage: "withdrawn",
      reason: "operator-withdraw",
      holdReason: "task-budget",
    }),
  );
  store.workflowWrite((db) =>
    db.query("INSERT INTO v2_recovery VALUES (?, 'null')").run(first.id),
  );
  assert.throws(() => store.v2TaskOperatorView(first.id), {
    code: "read-failed",
  });
  assert.equal(
    store
      .inboxRows(false, "1970-01-01T00:00:00.000Z")
      .some(({ taskId }) => taskId === first.id),
    false,
  );
});

test("operator problems omit held done and withdrawn Tasks", () => {
  using state = orchestratorFixture("conductor-store-terminal-problems-");
  const { store } = state;
  const done = registerV2Task(store);
  const withdrawn = registerV2Task(store);
  const terminal = (taskId: string, stage: "done" | "withdrawn") => {
    const held = store.transitionV2Task(taskId, 0, {
      stage: "implement",
      reason: "fixture",
      baseMainCommit: base,
      candidateCommit: "b".repeat(40),
      holdReason: "publish-disabled",
    })!;
    assert.ok(
      store.transitionV2Task(taskId, held.revision, {
        stage,
        reason: stage === "done" ? "pr-merged" : "operator-withdraw",
        holdReason: "publish-disabled",
      }),
    );
  };
  terminal(done.first.id, "done");
  terminal(withdrawn.first.id, "withdrawn");
  const problems = operatorProblems(store);
  assert.equal(
    problems.some(({ taskId }) => taskId === done.first.id),
    false,
  );
  assert.equal(
    problems.some(({ taskId }) => taskId === withdrawn.first.id),
    false,
  );
});

test("base fence ignores authorized merges for done and withdrawn Tasks", () => {
  using state = orchestratorFixture("conductor-store-terminal-fence-");
  const { store } = state;
  const done = registerV2Task(store);
  const withdrawn = registerV2Task(store);
  const terminal = (taskId: string, stage: "done" | "withdrawn") => {
    const started = store.transitionV2Task(taskId, 0, {
      stage: "implement",
      reason: "fixture",
      baseMainCommit: base,
      candidateCommit: "b".repeat(40),
    })!;
    assert.ok(
      store.transitionV2Task(taskId, started.revision, {
        stage,
        reason: stage === "done" ? "pr-merged" : "operator-withdraw",
      }),
    );
  };
  terminal(done.first.id, "done");
  terminal(withdrawn.first.id, "withdrawn");
  const destination = {
    remote: "origin",
    repository: "example/docs",
    base: "main",
    branch: "main",
  };
  store.workflowWrite((_db, audit) =>
    audit.append("task.publish-authorized", "task", withdrawn.first.id, {
      operationId: randomUUID(),
      destination,
      step: "merge",
      head: "b".repeat(40),
      base,
      number: 7,
      method: "squash",
    }),
  );
  assert.equal(
    store.workflowRead((db) => v2BaseFenced(db, destination, base)),
    false,
  );
});

test("decision snapshot excludes candidates from done and withdrawn Tasks", () => {
  using state = orchestratorFixture("conductor-store-terminal-decisions-");
  const { store } = state;
  const done = registerV2Task(store);
  const withdrawn = registerV2Task(store);
  const terminal = (taskId: string, stage: "done" | "withdrawn") => {
    const started = store.transitionV2Task(taskId, 0, {
      stage: "implement",
      reason: "fixture",
      baseMainCommit: base,
      candidateCommit: "b".repeat(40),
    })!;
    store.transitionV2Task(taskId, started.revision, {
      stage,
      reason: stage === "done" ? "pr-merged" : "operator-withdraw",
    });
    store.workflowWrite((_db, audit) => {
      const grayId = audit.append("policy.gray-allowed", "task", taskId, {
        category: plannerQuestionCandidateCategory,
        basis: "acceptance-criteria",
        digest: "c".repeat(64),
        questionText: "Which behavior should be preserved?",
      });
      audit.append("task.question-answered", "task", taskId, {
        writer: "planner",
        grayId,
        text: "Preserve the documented behavior.",
      });
    });
  };
  terminal(done.first.id, "done");
  terminal(withdrawn.first.id, "withdrawn");
  assert.deepEqual(
    store.humanDecisionSnapshot().plannerQuestionCandidates ?? [],
    [],
  );
});

test("startup recovery leaves live and v1 executions alone", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  const legacyGoal = registerGoal(store);
  const legacy = store.createExecution({
    actor: "Planner",
    mode: "replanning",
    goalId: legacyGoal,
    requestedBy: host,
  });
  const session = store.startSession("Concierge", "different-launcher");
  store.configureNextTaskSource({ next: goalAcceptanceTask });
  store.configureWorkflow("v2");
  const execution = (start: boolean) => {
    const goalId = registerGoal(store);
    const [task] = store.listTasks(goalId);
    assert.ok(task);
    store.transitionV2Task(task.id, 0, {
      stage: "implement",
      reason: "started",
      baseMainCommit: base,
    });
    const { id } = store.createExecution({
      actor: "Executor",
      mode: "task",
      taskId: task.id,
      requestedBy: host,
    });
    if (start) store.startExecution(id);
    return { id, taskId: task.id };
  };
  const running = execution(true);
  const queued = execution(false);

  using other = openTestStore(state.filename);
  assert.equal(other.store.recoverInterruptedV2Executions(), 0);
  assert.equal(store.getExecution(running.id)?.status, "running");
  assert.equal(store.getExecution(queued.id)?.status, "queued");
  store.endSession(session.id);
  assert.equal(other.store.recoverInterruptedV2Executions(), 2);
  assert.equal(other.store.recoverInterruptedV2Executions(), 0);
  for (const { id, taskId } of [running, queued]) {
    assert.equal(store.getExecution(id)?.status, "failed");
    assert.deepEqual(store.getExecution(id)?.result, { code: "interrupted" });
    assert.equal(store.getTask(taskId)?.status, "registered");
    assert.equal(store.v2Task(taskId)?.stage, "implement");
  }
  assert.equal(store.getExecution(legacy.id)?.status, "queued");
});

test("oversized synthesized Task holds its Goal without registering partial work", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  store.configureNextTaskSource({ next: goalAcceptanceTask });
  store.configureWorkflow("v2");
  const id = registerGoal(store, {
    ...goal,
    acceptance: Array.from({ length: 32 }, (_, n) => `Criterion ${n}`),
  });
  assert.equal(store.goalWorkflow(id), "v2");
  assert.equal(store.getGoal(id)?.status, "active");
  assert.deepEqual(store.listTasks(id), []);
  assert.deepEqual(
    store
      .listEvents({ subjectId: id, limit: 20 })
      .find(({ kind }) => kind === "goal.v2-held")?.data,
    { reason: "task-too-large" },
  );
});

test("transition audit precedes the stage row and existing v26 stores gain terminal immutability", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  store.configureNextTaskSource({ next: goalAcceptanceTask });
  store.configureWorkflow("v2");
  const id = registerGoal(store);
  const [task] = store.listTasks(id);
  assert.ok(task);
  store.workflowWrite((db) =>
    db.exec(`
    DROP TRIGGER task_stages_no_terminal_update;
    CREATE TRIGGER require_stage_event BEFORE UPDATE ON task_stages
    WHEN NOT EXISTS (
      SELECT 1 FROM events WHERE kind = 'task.stage-changed' AND subject_id = NEW.task_id
        AND json_extract(data, '$.from') = OLD.stage
        AND json_extract(data, '$.to') = NEW.stage
    )
    BEGIN SELECT RAISE(ABORT, 'audit must precede transition'); END;
  `),
  );
  const terminal = store.transitionV2Task(task.id, 0, {
    stage: "withdrawn",
    reason: "operator-withdraw",
  });
  assert.equal(terminal?.stage, "withdrawn");
  using reopened = openTestStore(state.filename);
  assert.throws(
    () =>
      reopened.store.workflowWrite((db) =>
        db.exec(`
      DROP TRIGGER require_stage_event;
      UPDATE task_stages SET revision = revision + 1, hold_reason = 'terminal-change';
    `),
      ),
    { code: "write-failed" },
  );
  assert.deepEqual(store.knownV2Task(task.id), terminal);
});

test("v2 records the configured scope-growth override while preserving hard stops", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  store.configureNextTaskSource({ next: goalAcceptanceTask });
  store.configureWorkflow("v2");
  const goalId = registerGoal(store);
  const [task] = store.listTasks(goalId);
  assert.ok(task);
  store.setScopeGrowth("off", "operator-ui");
  store.setScopeGrowth("off", "operator-ui", goalId);
  store.transitionV2Task(task.id, 0, {
    stage: "implement",
    reason: "started",
    baseMainCommit: base,
  });
  assert.equal(store.beginV2Stage(task.id, 1), true);
  assert.equal(
    store.scopeGrowthRules(task, { v2: true }).scopeGrowthOff,
    false,
  );
  const pin = { base, candidate: "b".repeat(40), digest: "c".repeat(64) };
  const allowed = store.recordScopeGrants(
    task.id,
    pin,
    [{ path: "outside.ts", newMode: "100644" }],
    {},
    undefined,
    { v2: true },
  );
  assert.deepEqual(allowed.grants, [
    {
      path: "outside.ts",
      categories: ["goal-scope-outside", "unmarked-uniform-gate"],
    },
  ]);
  const refused = store.recordScopeGrants(
    task.id,
    pin,
    [{ path: ".github/workflows/example.yml", newMode: "100644" }],
    {},
    undefined,
    { v2: true },
  );
  assert.deepEqual(refused.denied, [
    { path: ".github/workflows/example.yml", reason: "git-control" },
  ]);
  assert.deepEqual(
    store
      .listEvents({ subjectId: task.id, limit: 20 })
      .find(({ kind }) => kind === "task.scope-growth-overridden")?.data,
    { workflow: "v2", project: "off", goal: "off", effective: "on" },
  );
});

test("v2 holds appear in operator attention while withdrawn Goals return to planning", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  const held = registerV2Task(store);
  const withdrawn = registerV2Task(store);
  const healthy = registerV2Task(store);
  store.configureNextTaskSource({ next: goalAcceptanceTask });
  store.configureWorkflow("v2");
  const oversized = registerGoal(store, {
    ...goal,
    acceptance: Array.from({ length: 32 }, (_, n) => `Criterion ${n}`),
  });
  store.transitionV2Task(held.first.id, 0, {
    stage: "plan",
    holdReason: "stage-retry-limit",
    reason: "stage-retry-limit",
  });
  store.transitionV2Task(withdrawn.first.id, 0, {
    stage: "withdrawn",
    reason: "operator-withdraw",
  });
  const rows = (problemsOnly: boolean) =>
    store
      .inboxRows(false, "", problemsOnly)
      .filter(({ kind }) => kind === "goal-v2-held" || kind === "task-v2-held");
  for (const problemsOnly of [false, true]) {
    const actual = rows(problemsOnly);
    assert.equal(actual.length, 2);
    assert.ok(actual.every(({ goalId }) => goalId !== healthy.id));
    const byGoal = new Map(actual.map((row) => [row.goalId, row]));
    assert.partialDeepStrictEqual(byGoal.get(held.id), {
      kind: "task-v2-held",
      code: "stage-retry-limit",
      taskId: held.first.id,
      resolved: 0,
    });
    assert.equal(store.nextGoalPlanningTurn()?.goal.id, withdrawn.id);
    assert.partialDeepStrictEqual(byGoal.get(oversized), {
      kind: "goal-v2-held",
      code: "task-too-large",
      taskId: null,
    });
  }
  store.workflowWrite((_db, audit) =>
    audit.append("goal.v2-held", "goal", oversized, {
      reason: "invalid-answer",
    }),
  );
  const problems = operatorProblems(store).filter(({ kind }) =>
    kind.endsWith("-v2-held"),
  );
  assert.equal(problems.length, 2);
  assert.partialDeepStrictEqual(
    problems.find(({ taskId }) => taskId === held.first.id),
    {
      code: "stage-retry-limit",
      detail: "ワークフロー v2 の保留 (stage-retry-limit)",
    },
  );
  const taskProblem = problems.find(({ kind }) => kind === "task-v2-held");
  const goalProblem = problems.find(({ kind }) => kind === "goal-v2-held");
  assert.ok(taskProblem && "guidance" in taskProblem);
  assert.ok(goalProblem && "guidance" in goalProblem);
  assert.match(taskProblem.guidance ?? "", /再試行を使い切りました.*task\.get/);
  assert.match(
    goalProblem.guidance ?? "",
    /goal\.planner-rejected.*field.*rule.*goal\.editNote/,
  );
  store.resumeV2Task(held.first.id, 1, "operator-ui");
  assert.ok(rows(true).every(({ goalId }) => goalId !== held.id));
});

test("v2 hold guidance names the Check only at the check stage and covers every environment hold", async () => {
  using state = orchestratorFixture("conductor-store-");
  const { store, root } = state;
  const holds = [
    ["implement", "stage-retry-limit"],
    ["plan", "env-update-disabled"],
    ["plan", "env-update-out-of-scope"],
    ["plan", "env-unconfigured"],
  ] as const;
  const tasks = holds.map(([stage, hold]) => {
    const { first } = registerV2Task(store);
    store.transitionV2Task(first.id, 0, {
      stage,
      holdReason: hold,
      reason: hold,
      ...(stage === "implement" && { baseMainCommit: base }),
    });
    return first.id;
  });
  const problems = operatorProblems(store);
  const guidance = tasks.map(
    (id) =>
      problems.find(({ taskId }) => taskId === id) as
        { guidance?: string } | undefined,
  );
  const [retry, disabled, outside, unconfigured] = guidance.map(
    (problem) => problem?.guidance ?? "",
  );
  assert.match(retry!, /retryHistory/);
  assert.doesNotMatch(retry!, /Check/);
  assert.match(disabled!, /environment\.autoBuild/);
  assert.match(outside!, /Task 詳細で対象のファイルと保留理由/);
  assert.doesNotMatch(outside!, /置き換え/);
  assert.match(unconfigured!, /env-unconfigured/);
  assert.equal(
    (await readOperatorTask(store, root, tasks[0]!))?.heldCheckRun,
    undefined,
  );
  assert.equal(
    v2HoldGuidance("task-v2-held", "stage-retry-limit", "check"),
    v2HoldGuidance("task-v2-held", "verification-infrastructure"),
  );
});

test("v2 Tasks refuse legacy integration proposals and leave Goal completion to the Planner", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  const { id, first } = registerV2Task(store);
  assert.throws(
    () =>
      store.proposeIntegration(
        {
          goalId: id,
          taskId: first.id,
          branch: goalBranch(id),
          base,
          candidate: "b".repeat(40),
          digest: "c".repeat(64),
          changedPaths: ["src/example.ts"],
          review: { result: "pass" },
        },
        "review-run",
      ),
    { code: "workflow-v2" },
  );

  store.transitionV2Task(first.id, 0, {
    stage: "done",
    reason: "pr-merged",
    baseMainCommit: base,
    candidateCommit: "b".repeat(40),
  });
  assert.equal(store.getGoal(id)?.status, "active");
  assert.equal(store.goalIsPublishReady(id), false);
});

test("v2 execution creation requires the host, a matching stage and a runnable Task", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  const { id, first } = registerV2Task(store);
  const session = store.startSession("Concierge", "guard-test");
  const execute = {
    actor: "Executor",
    mode: "task",
    taskId: first.id,
    requestedBy: host,
  } as const;
  assert.throws(() => store.createExecution(execute), {
    code: "invalid-transition",
  });
  const revision = store.transitionV2Task(first.id, 0, {
    stage: "implement",
    reason: "started",
    baseMainCommit: base,
  })!.revision;
  assert.throws(
    () =>
      store.createExecution({
        ...execute,
        requestedBy: {
          kind: "actor",
          actor: "Concierge",
          sessionId: session.id,
        },
      }),
    { code: "workflow-v2" },
  );
  assert.throws(
    () =>
      store.createExecution({
        ...execute,
        actor: "Reviewer",
        mode: "verification",
      }),
    { code: "invalid-transition" },
  );
  store.transitionV2Task(first.id, revision, {
    stage: "implement",
    reason: "no-changes",
    holdReason: "no-changes",
  });
  assert.throws(() => store.createExecution(execute), {
    code: "invalid-transition",
  });
  for (const mode of ["task-decomposition", "replanning"]) {
    assert.throws(
      () =>
        store.createExecution({
          actor: "Planner",
          mode,
          goalId: id,
          requestedBy: host,
        }),
      { code: "workflow-v2" },
    );
  }
});

test("aggregate Check approval evidence drops the patch, paths, then definition diff", async () => {
  using f = orchestratorFixture("conductor-store-");
  const { first } = registerV2Task(f.store);
  const held = f.store.transitionV2Task(
    first.id,
    f.store.v2Task(first.id)!.revision,
    {
      stage: "check",
      reason: "check-approval-required",
      holdReason: "check-approval-required",
      baseMainCommit: base,
      branch: `lo/task-${first.id.slice(0, 8)}`,
      candidateCommit: "b".repeat(40),
    },
  )!;
  const content = {
    v: 1 as const,
    protectedPaths: Array.from(
      { length: 800 },
      (_, i) => `inputs/${i}/${"移".repeat(55)}`,
    ),
    definitions: [],
  };
  const diff = {
    before: content,
    after: {
      ...content,
      protectedPaths: [...content.protectedPaths].reverse(),
    },
  };
  const inputs = ["grading/launch.sh"];
  const request = {
    revision: held.revision,
    base,
    head: "b".repeat(40),
    checkDefinitionVersion: "c".repeat(64),
    configVersion: "d".repeat(64),
    reviewRuleVersion: "e".repeat(64),
    definitionDiff: diff,
    inputsChanged: inputs,
    inputsOmitted: 0,
    inputPatch: "+fixture patch",
    inputPatchOmitted: false,
  };
  const small = { ...request, definitionDiff: null };
  assert.deepEqual(boundV2CheckApprovalRequest(small, inputs), small);
  const patchOverflow = { ...small, inputPatch: "語".repeat(90_000) };
  assert.deepEqual(boundV2CheckApprovalRequest(patchOverflow, inputs), {
    ...small,
    inputPatch: null,
    inputPatchOmitted: true,
  });
  const smallerDiff = {
    before: {
      ...content,
      protectedPaths: content.protectedPaths.slice(0, 640),
    },
    after: { ...content, protectedPaths: content.protectedPaths.slice(160) },
  };
  const longPaths = content.protectedPaths.slice(0, 400);
  const pathsOverflow = {
    ...request,
    definitionDiff: smallerDiff,
    inputsChanged: longPaths,
  };
  assert.ok(Buffer.byteLength(JSON.stringify(pathsOverflow)) > 256 * 1024);
  assert.deepEqual(boundV2CheckApprovalRequest(pathsOverflow, longPaths), {
    ...pathsOverflow,
    inputsChanged: [],
    inputsOmitted: longPaths.length,
    inputsChangedDigest: contentDigest(longPaths),
    inputPatch: null,
    inputPatchOmitted: true,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(request)) > 256 * 1024);
  const bounded = boundV2CheckApprovalRequest(request, inputs);
  f.store.workflowWrite((db, audit) => {
    audit.append("task.check-approval-required", "task", first.id, {
      revision: held.revision,
      checkDefinitionVersion: request.checkDefinitionVersion,
    });
    saveV2CheckEvidence(db, first.id, held.revision, "approval", bounded);
  });
  assert.partialDeepStrictEqual(
    f.store.workflowRead((db) => v2CheckApprovalRequest(db, held)),
    {
      checkDefinitionVersion: request.checkDefinitionVersion,
      definitionDiff: null,
      definitionDiffDigest: contentDigest(diff),
      definitionDiffOmitted: true,
      inputsChanged: [],
      inputsChangedDigest: contentDigest(inputs),
      inputsOmitted: 1,
      inputPatch: null,
      inputPatchOmitted: true,
    },
  );
  const source = { store: f.store, target: "test" };
  const id = `task-v2-held:${first.id}:${held.revision}`;
  for (const items of [
    projectOperatorInbox(source),
    await conciergeInbox(source),
  ])
    assert.partialDeepStrictEqual(
      items.find((item) => item.id === id),
      {
        kind: "task-v2-held",
        title: `Task ${first.ref} · 検査定義の変更`,
        state: "open",
        weight: "action",
      },
    );
});

test("an exhausted v2 journal cannot reserve a retry note for attempt 64", () => {
  using state = orchestratorFixture("conductor-store-");
  const { store } = state;
  const { first } = registerV2Task(store);
  const candidate = "b".repeat(40);
  store.transitionV2Task(first.id, 0, {
    stage: "human-review",
    reason: "fixture",
    baseMainCommit: base,
    candidateCommit: candidate,
    journalAttempt: MAX_V2_JOURNAL_ATTEMPT,
    prNumber: 1,
  });
  store.workflowWrite((_, audit) =>
    audit.append("task.publish-ready", "task", first.id, {
      head: candidate,
      base,
      number: 1,
      journalAttempt: MAX_V2_JOURNAL_ATTEMPT,
    }),
  );
  for (const note of ["First revision", "Second revision"]) {
    const result = store.operatorV2TaskAction(
      first.id,
      store.v2Task(first.id)!.revision,
      "revise",
      "cli",
      note,
    );
    assert.equal(result?.journalAttempt, MAX_V2_JOURNAL_ATTEMPT);
    assert.equal(result?.holdReason, "journal-attempt-limit");
    store.resumeV2Task(first.id, result!.revision, "cli");
  }
  assert.equal(
    store.workflowRead((db) =>
      db
        .query("SELECT 1 FROM task_retry_notes WHERE task_id = ?")
        .get(first.id),
    ),
    null,
  );
});

test("opening an older store installs the Task and Goal reservation indexes", () => {
  using f = orchestratorFixture("conductor-reservation-index-");
  const { first, id } = registerV2Task(f.store);
  const execution = f.store.reserveConductorExecution(randomUUID(), {
    work: "question",
    task: f.store.knownV2Task(first.id)!,
    goalId: id,
  })!;
  const indexes = [
    "events_conductor_finished_v1",
    "events_conductor_goal_started_v1",
    "events_conductor_task_started_v1",
  ];
  f.store.workflowWrite((db) => {
    for (const index of indexes) db.exec(`DROP INDEX ${index}`);
  });
  using reopened = openTestStore(f.filename);
  const { store } = reopened;
  store.workflowRead((db) => {
    const names = db
      .query<{ name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'index' AND name GLOB 'events_conductor_*' ORDER BY name",
      )
      .all();
    assert.deepEqual(
      names.map(({ name }) => name),
      indexes,
    );
    assert.equal(conductorReserved(db, { taskId: first.id }), true);
    assert.equal(conductorReserved(db, { goalId: id }), true);
    assert.equal(
      conductorReserved(db, { taskId: first.id, goalId: id }, execution.id),
      false,
    );
  });
  f.store.settleConductorExecution(execution, {
    executionId: execution.id,
    outcome: "interrupted",
  });
  assert.equal(
    store.workflowRead((db) =>
      conductorReserved(db, { taskId: first.id, goalId: id }),
    ),
    false,
  );
});

test("an existing schema v28 store gains an append-only pacing proposal table", () => {
  using f = orchestratorFixture("conductor-store-v28-");
  const { first, id } = registerV2Task(f.store);
  f.store.workflowWrite((db) => {
    assert.deepEqual(db.query("PRAGMA user_version").get(), {
      user_version: 28,
    });
    db.exec("DROP TABLE task_pacing_proposals");
  });
  using reopened = openTestStore(f.filename);
  const { store } = reopened;
  assert.equal(store.getTask(first.id)?.id, first.id);
  store.workflowWrite((db, audit) => {
    assert.deepEqual(db.query("PRAGMA user_version").get(), {
      user_version: 28,
    });
    db.query(
      `INSERT INTO task_pacing_proposals (proposal_id, goal_id, planner_execution_id, kind, at)
      SELECT proposal_id, goal_id, ?, 'start', ? FROM tasks WHERE id = ?`,
    ).run("fixture-execution", audit.at, first.id);
    assert.throws(
      () =>
        db
          .query(
            "UPDATE task_pacing_proposals SET kind = 'start' WHERE goal_id = ?",
          )
          .run(id),
      /append-only/,
    );
    assert.throws(
      () =>
        db.query("DELETE FROM task_pacing_proposals WHERE goal_id = ?").run(id),
      /append-only/,
    );
    assert.throws(
      () =>
        db.exec(
          "INSERT OR REPLACE INTO task_pacing_proposals SELECT * FROM task_pacing_proposals",
        ),
      /append-only/,
    );
  });
});
