import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { reservedConductorExecutions } from "../src/local-orchestrator/conductor-execution.ts";
import { contentDigest } from "../src/local-orchestrator/model.ts";
import { ClaudeRunError } from "../src/local-orchestrator/claude-errors.ts";
import type { CredentialScanner } from "../src/local-orchestrator/credential-scan.ts";
import {
  answerExecutorQuestion,
  executorQuestion,
  saveExecutorQuestion,
  type PlannerAnswerHistory,
} from "../src/local-orchestrator/executor-question.ts";
import {
  planGoal,
  type GoalPlanner,
} from "../src/local-orchestrator/goal-planning.ts";
import {
  pendingPlannerAnswerCorrections,
  writeGoalNote,
} from "../src/local-orchestrator/goal-planning-store.ts";
import {
  dispatchPolicy,
  isShutdownBlockedMethod,
  taskReviewAction,
} from "../src/local-orchestrator/operator-api.ts";
import {
  beginCheckRun,
  MAX_V2_JOURNAL_ATTEMPT,
  transitionV2Task,
} from "../src/local-orchestrator/workflow-store.ts";
import { validTaskChanges } from "../src/operator-ui/web/protocol.ts";
import {
  corruptStageCollisions,
  openTestStore,
  orchestratorFixture,
} from "./local-orchestrator-fixture.ts";

const main = "a".repeat(40);
const scope = {
  paths: ["docs/"],
  profiles: ["base"],
  actors: ["Executor"],
  maxTasks: 4,
  budgets: { maxExecutionMs: 1000, maxRetries: 4, maxTokens: 500 },
};
const question = {
  kind: "specification",
  basis: "repo-doc",
  target: "example order",
  evidence: "The existing example is ascending.",
  text: "Which order should the example use?",
} as const;
const taskContent = {
  title: "Update the example",
  description: "",
  acceptance: ["Show the example"],
  paths: ["docs/example.md"],
  actor: "Executor",
  profile: "base",
  dependsOn: [],
  budgets: scope.budgets,
};

type Store = ReturnType<typeof orchestratorFixture>["store"];

function setup(store: Store, answerText = "Use ascending order.") {
  store.configureWorkflow("v2");
  const proposed = store.proposeGoal(
    {
      title: "Example",
      description: "",
      acceptance: ["Show the example"],
      scope,
    },
    { kind: "operator" },
  );
  const { goalId } = store.decide(proposed.id, {
    digest: proposed.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  assert.ok(goalId);
  const receipt = store.proposeTask(
    { ...taskContent, goalId },
    { kind: "host" },
  );
  assert.equal(receipt.status, "registered");
  const taskId = receipt.taskId;
  const taskRef = store.getTask(taskId)!.ref;
  store.workflowWrite((db, audit) => {
    const state = store.knownV2Task(taskId)!;
    const pinned = transitionV2Task(db, audit, taskId, state.revision, {
      stage: "implement",
      reason: "started",
      baseMainCommit: main,
      workSessionId: "same-session",
    })!;
    saveExecutorQuestion(db, audit, pinned, question, "executor-fixture");
    const answer = answerExecutorQuestion(
      db,
      audit,
      pinned,
      executorQuestion(db, pinned)!,
      answerText,
      {
        writer: "planner",
        executionId: "planner-fixture",
        grounding: { basis: "repo-doc", citations: ["docs/example.md:3"] },
      },
    );
    assert.ok(answer.ok, JSON.stringify(answer));
  });
  return { goalId, taskId, taskRef };
}

async function history(
  store: Store,
  before?: number,
  scan?: CredentialScanner,
) {
  const reply = await dispatchPolicy(
    store,
    "decision.plannerAnswers",
    { before },
    scan,
  );
  assert.ok(reply && "result" in reply);
  assert.ok(validTaskChanges("decision.plannerAnswers", reply.result));
  return reply.result as PlannerAnswerHistory;
}

test("operator Planner correction replaces the canonical record, counts one revision, and audits atomically", async () => {
  using fixture = orchestratorFixture("planner-answer-revision-");
  let { store } = fixture;
  const { goalId, taskId, taskRef } = setup(store);
  const first = await history(store);
  const [entry] = first.entries;
  assert.partialDeepStrictEqual(entry, {
    taskRef,
    basis: "repo-doc",
    questionText: question.text,
    text: "Use ascending order.",
    citations: ["docs/example.md:3"],
    overturned: false,
    canOverturn: true,
  });
  const original = store.getGoalNote(goalId)!;
  const before = store.workflowWrite((db, audit) => {
    const state = store.knownV2Task(taskId)!;
    return transitionV2Task(db, audit, taskId, state.revision, {
      stage: "check",
      reason: "candidate-pinned",
      candidateCommit: "b".repeat(40),
    })!;
  });
  const { answerEventId } = entry!;
  const params = { taskRef, answerEventId, text: "Use descending order." };
  store.workflowWrite((db) =>
    db.exec(`
    CREATE TRIGGER reject_overturn BEFORE INSERT ON events
    WHEN NEW.kind = 'decision.planner-overturned'
    BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END
  `),
  );
  assert.deepEqual(
    await dispatchPolicy(store, "decision.overturnPlannerAnswer", params),
    { error: { code: "write-failed" } },
  );
  assert.deepEqual(store.getGoalNote(goalId), original);
  assert.deepEqual(store.knownV2Task(taskId), before);
  using reopened = openTestStore(fixture.filename);
  store = reopened.store;
  store.workflowWrite((db) => db.exec("DROP TRIGGER reject_overturn"));
  assert.deepEqual(
    await dispatchPolicy(store, "decision.overturnPlannerAnswer", params),
    { result: { delivery: "revision" } },
  );
  assert.deepEqual(
    await dispatchPolicy(store, "decision.overturnPlannerAnswer", params),
    { error: { code: "invalid-transition" } },
  );

  const canonical = store.getGoalNote(goalId)!;
  assert.equal(canonical.version, original.version + 1);
  assert.partialDeepStrictEqual(canonical.sections.qa[0]?.response, {
    text: params.text,
    provenance: { writer: "human", trust: "canonical" },
  });
  assert.equal(canonical.sections.decisions.length, 1);
  assert.equal(canonical.sections.decisions[0]?.text, params.text);
  assert.equal(canonical.sections.decisions[0]?.provisional, undefined);
  assert.partialDeepStrictEqual(store.knownV2Task(taskId), {
    stage: "implement",
    workSessionId: before.workSessionId,
    roundTrips: before.roundTrips + 1,
    journalAttempt: before.journalAttempt + 1,
    candidateCommit: null,
  });
  assert.match(store.v2OperatorNote(taskId)!, /Use descending order\./);
  const audits = store
    .listEvents({ subjectId: taskId, limit: 50 })
    .filter(({ kind }) => kind === "decision.planner-overturned");
  assert.equal(audits.length, 1);
  assert.partialDeepStrictEqual(audits[0]?.data, {
    answerEventId,
    basis: "repo-doc",
    afterMerge: false,
    answerer: { kind: "human" },
    textDigest: contentDigest(params.text),
  });

  const revised = await history(store);
  assert.partialDeepStrictEqual(revised.entries[0], {
    overturned: true,
    canOverturn: false,
  });
  assert.deepEqual(
    revised.stats.find(({ basis }) => basis === "repo-doc"),
    { basis: "repo-doc", total: 1, overturned: 1, askHuman: false },
  );
  assert.deepEqual(
    revised.stats.find(({ basis }) => basis === "goal-note"),
    { basis: "goal-note", total: 0, overturned: 0, askHuman: false },
  );
  const routing = { basis: "repo-doc", askHuman: true };
  assert.deepEqual(
    await dispatchPolicy(store, "settings.setPlannerQuestionRouting", routing),
    { result: { ok: true } },
  );
  assert.deepEqual(
    (await history(store)).stats.find(({ basis }) => basis === routing.basis),
    { ...routing, total: 1, overturned: 1 },
  );
});

test("a malformed stage record rejects Planner correction without changing the Goal note or retry notes", async () => {
  using fixture = orchestratorFixture("planner-answer-stage-record-");
  const { store } = fixture;
  const { taskId, goalId, taskRef } = setup(store);
  const [entry] = (await history(store)).entries;
  assert.ok(entry?.canOverturn);
  corruptStageCollisions(store, taskId);
  const state = store.knownV2Task(taskId);
  const note = store.getGoalNote(goalId);
  const before = store.listEvents({ limit: 100 });
  const retryNotes = () =>
    store.workflowRead((db) =>
      db
        .query(
          "SELECT * FROM task_retry_notes WHERE task_id = ? ORDER BY attempt",
        )
        .all(taskId),
    );
  const retries = retryNotes();
  const reply = await dispatchPolicy(store, "decision.overturnPlannerAnswer", {
    taskRef,
    answerEventId: entry.answerEventId,
    expectedRevision: entry.revision,
    text: "Use descending order.",
  });
  assert.deepEqual(store.getGoalNote(goalId), note);
  assert.deepEqual(retryNotes(), retries);
  assert.deepEqual(store.knownV2Task(taskId), state);
  assert.deepEqual(reply, { error: { code: "invalid-params" } });
  const [rejection, ...events] = store.listEvents({ limit: 100 });
  assert.deepEqual(events, before);
  assert.partialDeepStrictEqual(rejection, {
    kind: "task.hold-command-rejected",
    subjectId: taskId,
    data: {
      revision: entry.revision,
      request: {
        actor: "operator",
        origin: "operator-ui",
        route: "overturn-planner-answer",
      },
    },
  });
});

test("Planner correction rejects a revision from a stale history card", async () => {
  using fixture = orchestratorFixture("planner-answer-stale-");
  const { store } = fixture;
  const { taskId, goalId, taskRef } = setup(store);
  const [entry] = (await history(store)).entries;
  assert.ok(entry?.canOverturn);
  const note = store.getGoalNote(goalId);
  const current = store.transitionV2Task(taskId, entry.revision, {
    stage: "check",
    reason: "fixture-candidate-created",
    candidateCommit: "b".repeat(40),
  });
  assert.ok(current);
  const params = {
    taskRef,
    answerEventId: entry.answerEventId,
    text: "Use descending order.",
  };
  assert.deepEqual(
    await dispatchPolicy(store, "decision.overturnPlannerAnswer", {
      ...params,
      expectedRevision: entry.revision,
    }),
    { error: { code: "invalid-transition" } },
  );
  assert.deepEqual(store.getGoalNote(goalId), note);
  assert.deepEqual(store.knownV2Task(taskId), current);
  assert.deepEqual(
    await dispatchPolicy(store, "decision.overturnPlannerAnswer", {
      ...params,
      expectedRevision: current.revision,
    }),
    { result: { delivery: "revision" } },
  );
});

for (const [scenario, code] of [
  ["held", "invalid-transition"],
  ["merge-in-flight", "merge-in-flight"],
  ["goal-discarding", "goal-discarding"],
  ["host-check", "host-check-blocked"],
  ["interrupted-host-check", "invalid-transition"],
  ["plan", "invalid-transition"],
  ["withdrawn", "invalid-transition"],
  ["withdrawn-malformed-stage-record", "invalid-transition"],
] as const) {
  test(`Planner correction refuses ${scenario}`, async () => {
    using fixture = orchestratorFixture("planner-answer-guard-");
    const { store } = fixture;
    const { taskId, goalId, taskRef } = setup(store);
    const [entry] = (await history(store)).entries;
    assert.ok(entry?.canOverturn);
    store.workflowWrite((db, audit) => {
      const state = store.knownV2Task(taskId)!;
      switch (scenario) {
        case "held":
          transitionV2Task(db, audit, taskId, state.revision, {
            stage: state.stage,
            reason: "fixture-held",
            holdReason: "executor-question",
          });
          break;
        case "merge-in-flight": {
          const head = "b".repeat(40);
          transitionV2Task(db, audit, taskId, state.revision, {
            stage: "merge-queue",
            reason: "fixture-merge-queue",
            candidateCommit: head,
            prNumber: 1,
          });
          audit.append("task.publish-authorized", "task", taskId, {
            step: "merge",
            operationId: randomUUID(),
            number: 1,
            method: "squash",
            base: main,
            head,
            destination: {
              remote: "origin",
              repository: "example/docs",
              base: "main",
              branch: "ab/fixture",
            },
          });
          break;
        }
        case "goal-discarding":
          audit.append("goal.discard-authorized", "goal", goalId, {
            workflow: "v2",
            origin: "operator-ui",
          });
          break;
        case "host-check":
        case "interrupted-host-check": {
          const runId = beginCheckRun(db, audit, {
            taskId,
            name: "docs",
            location: "host",
            point: "before-ai-review",
            mode: "gate",
            commit: main,
          });
          const proposalId = randomUUID();
          audit.append("host-check.v2-started", "task", taskId, {
            runId,
            proposalId,
          });
          if (scenario === "interrupted-host-check")
            audit.append("host-check.v2-settled", "task", taskId, {
              proposalId,
              status: "interrupted",
            });
          break;
        }
        case "plan":
        case "withdrawn":
        case "withdrawn-malformed-stage-record":
          transitionV2Task(db, audit, taskId, state.revision, {
            stage: scenario === "plan" ? "plan" : "withdrawn",
            reason: "fixture-stage",
          });
          break;
      }
    });
    if (scenario === "withdrawn-malformed-stage-record")
      corruptStageCollisions(store, taskId);
    const note = store.getGoalNote(goalId);
    const state = store.knownV2Task(taskId);
    assert.deepEqual(
      await dispatchPolicy(store, "decision.overturnPlannerAnswer", {
        taskRef,
        answerEventId: entry.answerEventId,
        text: "Use descending order.",
      }),
      { error: { code } },
    );
    assert.deepEqual(store.getGoalNote(goalId), note);
    assert.deepEqual(store.knownV2Task(taskId), state);
    assert.equal((await history(store)).entries[0]?.canOverturn, false);
  });
}

test("Planner correction rejects another Task's answer even within the same Goal", async () => {
  using fixture = orchestratorFixture("planner-answer-task-");
  const { store } = fixture;
  const { goalId, taskId } = setup(store);
  const [first] = (await history(store)).entries;
  assert.ok(first?.canOverturn);
  const other = store.proposeTask(
    {
      ...taskContent,
      goalId,
      title: "Other example",
      paths: ["docs/other.md"],
    },
    { kind: "host" },
  );
  assert.equal(other.status, "registered");
  const otherTask = store.getTask(other.taskId)!;
  const otherState = store.knownV2Task(other.taskId)!;
  store.transitionV2Task(other.taskId, otherState.revision, {
    stage: "implement",
    reason: "fixture-started",
    baseMainCommit: main,
  });
  const note = store.getGoalNote(goalId);
  assert.deepEqual(
    await dispatchPolicy(store, "decision.overturnPlannerAnswer", {
      taskRef: otherTask.ref,
      answerEventId: first.answerEventId,
      text: "Use descending order.",
    }),
    { error: { code: "invalid-transition" } },
  );
  assert.deepEqual(store.getGoalNote(goalId), note);
  assert.equal(store.v2Task(taskId)?.roundTrips, 0);
  assert.equal(store.v2Task(other.taskId)?.roundTrips, 0);
});

test("Planner correction protects a decision that is no longer provisional", async () => {
  using fixture = orchestratorFixture("planner-answer-canonical-");
  const { store } = fixture;
  const { goalId, taskRef } = setup(store);
  const [entry] = (await history(store)).entries;
  assert.ok(entry?.canOverturn);
  const original = store.getGoalNote(goalId)!;
  store.workflowWrite((db, audit) => {
    const decisions = original.sections.decisions.map(
      ({ provisional: _provisional, ...decision }) => decision,
    );
    assert.ok(
      writeGoalNote(
        db,
        audit,
        goalId,
        {
          ...original.sections,
          decisions,
        },
        original.sections["purpose-acceptance"][0]!.provenance,
      ).ok,
    );
  });
  const canonical = store.getGoalNote(goalId);
  assert.deepEqual(
    await dispatchPolicy(store, "decision.overturnPlannerAnswer", {
      taskRef,
      answerEventId: entry.answerEventId,
      text: "Use descending order.",
    }),
    { error: { code: "invalid-transition" } },
  );
  assert.deepEqual(store.getGoalNote(goalId), canonical);
  assert.equal((await history(store)).entries[0]?.canOverturn, false);
});

test("Planner correction screens credentials at the store boundary", async () => {
  using fixture = orchestratorFixture("planner-answer-store-screen-");
  const { store } = fixture;
  const { goalId, taskId, taskRef } = setup(store);
  const [entry] = (await history(store)).entries;
  assert.ok(entry?.canOverturn);
  const note = store.getGoalNote(goalId);
  const state = store.knownV2Task(taskId);
  assert.deepEqual(
    store.overturnPlannerAnswer(
      taskRef,
      entry.answerEventId,
      `ghp_${"x".repeat(36)}`,
    ),
    { ok: false, error: "credential-leak" },
  );
  assert.deepEqual(store.getGoalNote(goalId), note);
  assert.deepEqual(store.knownV2Task(taskId), state);
});

function scannerFor(marker: string): CredentialScanner {
  return async (...sources) => {
    if (sources.some((source) => String(source).includes(marker)))
      throw new ClaudeRunError("credential-leak");
  };
}

test("Planner correction screens the operator's text with the project scanner", async () => {
  using fixture = orchestratorFixture("planner-answer-api-screen-");
  const { store } = fixture;
  const { goalId, taskId, taskRef } = setup(store);
  const [entry] = (await history(store)).entries;
  assert.ok(entry?.canOverturn);
  const note = store.getGoalNote(goalId);
  const state = store.knownV2Task(taskId);
  const text = "fixture-private-value";
  assert.deepEqual(
    await dispatchPolicy(
      store,
      "decision.overturnPlannerAnswer",
      {
        taskRef,
        answerEventId: entry.answerEventId,
        text,
      },
      scannerFor(text),
    ),
    { error: { code: "credential-leak" } },
  );
  assert.deepEqual(store.getGoalNote(goalId), note);
  assert.deepEqual(store.knownV2Task(taskId), state);
});

test("Planner history withholds a screened row and preserves statistics and the cursor", async () => {
  using fixture = orchestratorFixture("planner-answer-history-screen-");
  const { store } = fixture;
  for (let i = 0; i < 20; i++) setup(store, `Public answer ${i}.`);
  const marker = "fixture-private-answer";
  const { taskRef } = setup(store, marker);
  const full = await history(store);
  assert.equal(full.entries.length, 20);
  assert.equal(full.entries[0]?.taskRef, taskRef);
  assert.ok(full.nextBefore);
  const scan = scannerFor(marker);
  const visible = await history(store, undefined, scan);
  assert.deepEqual(visible, { ...full, entries: full.entries.slice(1) });
  const next = await history(store, visible.nextBefore, scan);
  assert.deepEqual(
    next.entries.map(({ text }) => text),
    ["Public answer 0."],
  );
});

test("Planner correction is blocked during Workplace shutdown", () => {
  assert.equal(isShutdownBlockedMethod("decision.overturnPlannerAnswer"), true);
  assert.equal(isShutdownBlockedMethod("decision.plannerAnswers"), false);
});

test("Planner correction holds the Task at the round-trip limit", async () => {
  using fixture = orchestratorFixture("planner-answer-round-trip-");
  const { store } = fixture;
  const { taskId, taskRef } = setup(store);
  const [entry] = (await history(store)).entries;
  assert.ok(entry?.canOverturn);
  const before = store.transitionV2Task(taskId, entry.revision, {
    stage: "implement",
    reason: "fixture-near-limit",
    roundTrips: scope.budgets.maxRetries - 1,
  });
  assert.ok(before);
  assert.deepEqual(
    await dispatchPolicy(store, "decision.overturnPlannerAnswer", {
      taskRef,
      answerEventId: entry.answerEventId,
      text: "Use descending order.",
    }),
    { result: { delivery: "held" } },
  );
  assert.partialDeepStrictEqual(store.knownV2Task(taskId), {
    stage: "implement",
    roundTrips: scope.budgets.maxRetries,
    holdReason: "round-trip-limit",
    workSessionId: before.workSessionId,
  });
  assert.equal(store.nextStartableV2Task(), null);
});

test("Planner history disables correction at the journal attempt limit", async () => {
  using fixture = orchestratorFixture("planner-answer-attempt-limit-");
  const { store } = fixture;
  const { taskId, taskRef, goalId } = setup(store);
  const [entry] = (await history(store)).entries;
  assert.equal(entry?.canOverturn, true);
  store.workflowWrite((db, audit) => {
    const state = store.knownV2Task(taskId)!;
    const exhausted = transitionV2Task(db, audit, taskId, state.revision, {
      stage: state.stage,
      reason: "fixture-attempt-limit",
      journalAttempt: MAX_V2_JOURNAL_ATTEMPT,
    });
    assert.equal(exhausted?.holdReason, null);
  });
  const [limited] = (await history(store)).entries;
  assert.equal(limited?.canOverturn, false);
  const note = store.getGoalNote(goalId);
  assert.deepEqual(
    await dispatchPolicy(store, "decision.overturnPlannerAnswer", {
      taskRef,
      answerEventId: entry!.answerEventId,
      text: "Use descending order.",
    }),
    { error: { code: "invalid-transition" } },
  );
  assert.deepEqual(store.getGoalNote(goalId), note);
});

for (const section of ["qa", "decisions"] as const) {
  test(`Planner history disables correction when the original ${section} entry is missing`, async () => {
    using fixture = orchestratorFixture("planner-answer-missing-record-");
    const { store } = fixture;
    const { goalId, taskRef } = setup(store);
    const note = store.getGoalNote(goalId)!;
    store.workflowWrite((db, audit) => {
      const result = writeGoalNote(
        db,
        audit,
        goalId,
        { ...note.sections, [section]: [] },
        note.sections["purpose-acceptance"][0]!.provenance,
      );
      assert.ok(result.ok, JSON.stringify(result));
    });
    const [entry] = (await history(store)).entries;
    assert.partialDeepStrictEqual(entry, {
      taskRef,
      overturned: false,
      canOverturn: false,
    });
    assert.deepEqual(
      await dispatchPolicy(store, "decision.overturnPlannerAnswer", {
        taskRef,
        answerEventId: entry!.answerEventId,
        text: "Use descending order.",
      }),
      { error: { code: "invalid-transition" } },
    );
  });
}

test("a pending Planner correction survives Conductor restart and waits for the operator", async () => {
  using fixture = orchestratorFixture("planner-answer-restart-");
  const { store } = fixture;
  const { taskId, taskRef } = setup(store);
  const state = store.knownV2Task(taskId)!;
  const before = store.transitionV2Task(taskId, state.revision, {
    stage: "check",
    reason: "fixture-candidate-created",
    candidateCommit: "b".repeat(40),
  })!;
  const [entry] = (await history(store)).entries;
  assert.ok(entry?.canOverturn);
  const executionId = randomUUID();
  assert.ok(
    store.reserveConductorExecution(executionId, {
      work: "stage",
      task: before,
    }),
  );
  const runId = store.workflowWrite((db, audit) =>
    beginCheckRun(db, audit, {
      taskId,
      name: "verification",
      location: "verification-vm",
      point: "before-ai-review",
      mode: "gate",
      commit: before.candidateCommit!,
    }),
  );
  try {
    assert.deepEqual(
      await dispatchPolicy(store, "decision.overturnPlannerAnswer", {
        taskRef,
        answerEventId: entry.answerEventId,
        text: "Use descending order.",
      }),
      { result: { delivery: "pending" } },
    );
    const pending = store.knownV2Task(taskId)!;
    assert.throws(
      () => store.resumeV2Task(taskId, pending.revision, "operator-ui"),
      {
        code: "invalid-transition",
      },
    );
    assert.equal(pending.holdReason, "planner-overturn-pending");
  } finally {
    reservedConductorExecutions.delete(executionId);
  }

  using reopened = openTestStore(fixture.filename);
  await reopened.store.recoverConductorExecutions(async () => true);
  const held = reopened.store.v2TaskOperatorView(taskId)!;
  assert.partialDeepStrictEqual(held, {
    stage: "check",
    holdReason: "unknown-stop",
    plannerOverturnBoundaryHeld: true,
    candidateCommit: before.candidateCommit,
    workSessionId: before.workSessionId,
    journalAttempt: before.journalAttempt,
    roundTrips: before.roundTrips,
  });
  assert.equal(reopened.store.v2OperatorNote(taskId), undefined);
  assert.equal(reopened.store.nextStartableV2Task(), null);
  assert.deepEqual(
    reopened.store.workflowRead((db) =>
      db.query("SELECT status FROM check_runs WHERE id = ?").get(runId),
    ),
    { status: "interrupted" },
  );
  assert.partialDeepStrictEqual(
    await taskReviewAction(
      reopened.store,
      { id: taskId, revision: held.revision, action: "resume" },
      "operator-ui",
    ),
    {
      result: {
        stage: "implement",
        holdReason: null,
        candidateCommit: null,
        revision: held.revision + 1,
        journalAttempt: before.journalAttempt + 1,
        roundTrips: before.roundTrips + 1,
      },
    },
  );
  const reset = reopened.store
    .listEvents({ subjectId: taskId, limit: 50 })
    .find(({ kind }) => kind === "task.work-session-reset-requested");
  assert.partialDeepStrictEqual(reset?.data, {
    reason: "unknown-stop",
    decision: "operator-resume",
    revision: reopened.store.v2Task(taskId)!.revision,
  });
  assert.match(reopened.store.v2OperatorNote(taskId)!, /Use descending order/);
  await reopened.store.recoverConductorExecutions(async () => true);
  assert.equal(
    reopened.store.v2Task(taskId)?.roundTrips,
    before.roundTrips + 1,
  );
});

async function mergedCorrection(store: Store, corrupt = false) {
  const { goalId, taskId, taskRef } = setup(store);
  const head = "b".repeat(40);
  const { merged, mergeId } = store.workflowWrite((db, audit) => {
    const state = store.knownV2Task(taskId)!;
    const operationId = randomUUID();
    audit.append("task.publish-authorized", "task", taskId, {
      step: "observe-merge",
      operationId,
      revision: state.revision,
    });
    const mergeId = audit.append("task.publish-result", "task", taskId, {
      step: "observe-merge",
      operationId,
      state: "merged",
      number: 1,
      head,
      mergeCommit: main,
      detail: null,
    });
    const merged = transitionV2Task(db, audit, taskId, state.revision, {
      stage: "done",
      reason: "pr-merged",
      candidateCommit: head,
      prNumber: 1,
    })!;
    return { merged, mergeId };
  });
  const evidence = [
    {
      criterionId: "criterion-1",
      refs: [{ kind: "merged-pr" as const, id: mergeId }],
    },
  ];
  function complete(executionId: string) {
    const turn = store.nextGoalPlanningTurn()!;
    store.workflowWrite((_db, audit) =>
      audit.append("goal.planner-authorized", "goal", goalId, {
        triggerEventId: turn.event,
        executionId,
      }),
    );
    return store.completeV2Goal(goalId, {
      main,
      triggerEventId: turn.event,
      noteVersion: turn.note.version,
      executionId,
      invocationId: executionId,
      evidence,
    });
  }
  assert.equal(complete("original-completion"), true);
  if (corrupt) corruptStageCollisions(store, taskId);
  const [entry] = (await history(store)).entries;
  assert.ok(entry);
  const { answerEventId } = entry;
  const text = "Use descending order.";
  assert.deepEqual(
    await dispatchPolicy(store, "decision.overturnPlannerAnswer", {
      taskRef,
      answerEventId,
      text,
    }),
    { result: { delivery: "planning" } },
  );
  assert.deepEqual(
    store.knownV2Task(taskId),
    corrupt ? { ...merged, collisions: -1 } : merged,
  );
  assert.equal(store.getGoal(goalId)?.status, "active");

  function plan(run: GoalPlanner["run"]) {
    return planGoal(
      store,
      async () => main,
      { run, contains: async () => true },
      store.nextGoalPlanningTurn()!,
      () => true,
    );
  }

  async function registerRepair() {
    await plan(async ({ request, note, executionId }) => {
      assert.equal(request.plannerAnswerCorrections?.length, 1);
      const [correction] = request.plannerAnswerCorrections!;
      assert.equal(correction?.taskId, taskId);
      assert.partialDeepStrictEqual(note.sections.qa[0]?.response, {
        text,
        provenance: {
          writer: "human",
          sourceRecordId: correction?.sourceRecordId,
        },
      });
      return {
        invocationId: executionId,
        answer: JSON.stringify({
          readNoteVersion: request.readNoteVersion,
          triggerEventId: request.triggerEventId,
          decision: {
            kind: "next",
            remaining: [],
            tasks: [
              {
                title: "Correct example order",
                description: text,
                acceptance: [text],
                predictedPaths: taskContent.paths,
                pacing: { kind: "start" },
                overlap: "low",
                impact: "Docs only",
                adoptedHandoffIds: [],
                rationale: "Apply the operator's corrected answer.",
              },
            ],
          },
        }),
      };
    });
    const repair = store
      .listTasks(goalId)
      .find(({ id, status }) => id !== taskId && status === "registered");
    assert.equal(repair?.content.description, text);
    assert.ok(repair);
    return repair;
  }
  return { goalId, complete, plan, evidence, registerRepair };
}

test("a merged Planner correction reopens Goal planning with a malformed terminal stage record", async () => {
  using fixture = orchestratorFixture("planner-answer-terminal-stage-record-");
  await mergedCorrection(fixture.store, true);
});

test("the store refuses Goal completion before a Planner correction has a repair Task", async () => {
  using fixture = orchestratorFixture("planner-answer-completion-");
  const { store } = fixture;
  const { goalId, complete } = await mergedCorrection(store);
  assert.equal(complete("completion-before-repair"), false);
  assert.equal(store.getGoal(goalId)?.status, "active");
});

test("the Planner rejects Goal completion before a Planner correction has a repair Task", async () => {
  using fixture = orchestratorFixture("planner-answer-plan-completion-");
  const { store } = fixture;
  const { goalId, plan, evidence } = await mergedCorrection(store);
  await plan(async ({ request, executionId }) => {
    assert.equal(request.plannerAnswerCorrections?.length, 1);
    assert.ok(
      request.evidence.some(({ id }) => id === evidence[0]!.refs[0]!.id),
    );
    return {
      invocationId: executionId,
      answer: JSON.stringify({
        readNoteVersion: request.readNoteVersion,
        triggerEventId: request.triggerEventId,
        decision: { kind: "complete", evidence },
      }),
    };
  });
  assert.partialDeepStrictEqual(
    store
      .listEvents({ subjectId: goalId, limit: 50 })
      .find(({ kind }) => kind === "goal.planner-rejected")?.data,
    { reason: "planner-correction-needs-task" },
  );
  assert.equal(store.getGoal(goalId)?.status, "active");
});

test("a cancelled repair Task restores the pending Planner correction", async () => {
  using fixture = orchestratorFixture("planner-answer-cancelled-repair-");
  const { store } = fixture;
  const { goalId, registerRepair } = await mergedCorrection(store);
  const pending = () =>
    store.workflowRead((db) => pendingPlannerAnswerCorrections(db, goalId));
  const original = pending();
  assert.equal(original.length, 1);
  const repair = await registerRepair();
  assert.deepEqual(pending(), []);
  const state = store.knownV2Task(repair.id)!;
  assert.ok(
    store.transitionV2Task(repair.id, state.revision, {
      stage: "withdrawn",
      reason: "fixture-withdrawn",
    }),
  );
  assert.equal(store.getTask(repair.id)?.status, "cancelled");
  assert.deepEqual(pending(), original);
});

test("a merged Planner correction reopens planning for a repair Task", async () => {
  using fixture = orchestratorFixture("planner-answer-replan-");
  const { store } = fixture;
  const { goalId, complete, registerRepair } = await mergedCorrection(store);
  const repair = await registerRepair();
  const state = store.knownV2Task(repair.id)!;
  assert.ok(
    store.transitionV2Task(repair.id, state.revision, {
      stage: "done",
      reason: "pr-merged",
      candidateCommit: "c".repeat(40),
      baseMainCommit: main,
    }),
  );
  assert.equal(complete("corrected-completion"), true);
  assert.equal(
    store
      .listEvents({ subjectId: goalId, limit: 50 })
      .filter(({ kind }) => kind === "goal.v2-completed").length,
    2,
  );
});
