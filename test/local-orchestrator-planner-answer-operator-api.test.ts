import assert from "node:assert/strict";
import { test } from "node:test";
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
import { writeGoalNote } from "../src/local-orchestrator/goal-planning-store.ts";
import { dispatchPolicy } from "../src/local-orchestrator/operator-api.ts";
import {
  MAX_V2_JOURNAL_ATTEMPT,
  transitionV2Task,
} from "../src/local-orchestrator/workflow-store.ts";
import { validTaskChanges } from "../src/operator-ui/web/protocol.ts";
import {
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

function setup(store: ReturnType<typeof orchestratorFixture>["store"]) {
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
    const state = store.v2Task(taskId)!;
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
      "Use ascending order.",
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

async function history(store: ReturnType<typeof orchestratorFixture>["store"]) {
  const reply = await dispatchPolicy(store, "decision.plannerAnswers", {});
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
    const state = store.v2Task(taskId)!;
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
  assert.deepEqual(store.v2Task(taskId), before);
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
  assert.partialDeepStrictEqual(store.v2Task(taskId), {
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

test("Planner history disables correction at the journal attempt limit", async () => {
  using fixture = orchestratorFixture("planner-answer-attempt-limit-");
  const { store } = fixture;
  const { taskId, taskRef, goalId } = setup(store);
  const [entry] = (await history(store)).entries;
  assert.equal(entry?.canOverturn, true);
  store.workflowWrite((db, audit) => {
    const state = store.v2Task(taskId)!;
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

test("a merged Planner correction reopens planning for a repair Task", async () => {
  using fixture = orchestratorFixture("planner-answer-replan-");
  const { store } = fixture;
  const { goalId, taskId, taskRef } = setup(store);
  const merged = store.workflowWrite((db, audit) => {
    const state = store.v2Task(taskId)!;
    const merged = transitionV2Task(db, audit, taskId, state.revision, {
      stage: "done",
      reason: "pr-merged",
      candidateCommit: "b".repeat(40),
    })!;
    return merged;
  });
  function complete(executionId: string) {
    const turn = store.nextGoalPlanningTurn()!;
    store.workflowWrite((_db, audit) =>
      audit.append("goal.planner-authorized", "goal", goalId, {
        triggerEventId: turn.event,
        executionId,
      }),
    );
    const evidence = {
      main,
      triggerEventId: turn.event,
      noteVersion: turn.note.version,
      executionId,
      invocationId: executionId,
      evidence: [],
    };
    assert.equal(store.completeV2Goal(goalId, evidence), true);
    assert.deepEqual(store.getGoalCompletionEvidence(goalId), evidence);
  }
  complete("original-completion");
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
  assert.deepEqual(store.v2Task(taskId), merged);
  assert.equal(store.getGoal(goalId)?.status, "active");

  async function plan(run: GoalPlanner["run"]) {
    return planGoal(
      store,
      async () => main,
      { run, contains: async () => true },
      store.nextGoalPlanningTurn()!,
      () => true,
    );
  }
  await plan(async ({ request, note, executionId }) => {
    assert.equal(request.plannerAnswerCorrections?.length, 1);
    const [correction] = request.plannerAnswerCorrections!;
    assert.equal(correction?.taskId, taskId);
    assert.equal(request.triggerEventId, correction?.id);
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
  const repair = store.listTasks(goalId).find(({ id }) => id !== taskId);
  assert.equal(repair?.content.description, text);
  assert.ok(repair);
  store.workflowWrite((db, audit) => {
    const state = store.v2Task(repair.id)!;
    transitionV2Task(db, audit, repair.id, state.revision, {
      stage: "done",
      reason: "pr-merged",
      candidateCommit: "c".repeat(40),
      baseMainCommit: main,
    });
  });
  complete("corrected-completion");
  assert.equal(
    store
      .listEvents({ subjectId: goalId, limit: 50 })
      .filter(({ kind }) => kind === "goal.v2-completed").length,
    2,
  );
});
