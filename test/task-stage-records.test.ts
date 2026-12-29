import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { automaticRetryAttempt } from "../src/generated/domain/Workflow.ts";
import { MAX_REVISIONS } from "../src/integration-journal.ts";
import {
  decideTaskFlowChange,
  stages,
  type Stage,
} from "../src/local-orchestrator/conductor.ts";
import {
  executorQuestion,
  saveExecutorQuestion,
} from "../src/local-orchestrator/executor-question.ts";
import {
  finishHostOutageProbe,
  latestHostOutageProbe,
  v2AttemptJournalName,
  type HostOutageProbe,
} from "../src/local-orchestrator/host-outage-probe.ts";
import { ContractError } from "../src/local-orchestrator/model.ts";
import {
  taskHostCheckAction,
  taskQuestionAction,
  taskReviewAction,
} from "../src/local-orchestrator/operator-api.ts";
import {
  operatorGoal,
  operatorNow,
  operatorTask,
  operatorTaskList,
} from "../src/local-orchestrator/operator-read.ts";
import {
  DEFAULT_MAX_STOP_DEADLINE_MS,
  safeTime,
} from "../src/local-orchestrator/stop-reasons.ts";
import type { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import {
  collisionLimit,
  MAX_EXECUTOR_CHECKPOINTS_PER_ROUND,
  MAX_V2_JOURNAL_ATTEMPT,
  transitionV2Task,
  v2Task,
  type V2TaskChange,
  type WorkflowAudit,
} from "../src/local-orchestrator/workflow-store.ts";
import {
  corruptStageCollisions,
  corruptTaskStageName,
  savedTaskStage,
  orchestratorFixture,
} from "./local-orchestrator-fixture.ts";

const at = "2026-12-22T00:00:00.000Z";
const base = "a".repeat(40);
const candidate = "b".repeat(64);
const branch = "lo/task-01234567";
const collecting = process.env.AB_STAGE_RECORD_SNAPSHOTS === "1";
const legacy = process.env.AB_STAGE_RECORD_REFERENCE === "1";
const budgets = { maxExecutionMs: 1000, maxRetries: 2, maxTokens: 500 };

function registerTasks(store: OrchestratorStore) {
  store.configureWorkflow("v2");
  const goal = store.proposeGoal(
    {
      title: "Stage records",
      description: "",
      acceptance: ["Keep stage records"],
      scope: {
        paths: ["docs/"],
        profiles: ["base"],
        actors: ["Executor"],
        maxTasks: 2,
        budgets,
      },
    },
    { kind: "operator" },
  );
  const { goalId } = store.decide(goal.id, {
    digest: goal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  assert.ok(goalId);
  return ["one", "two"].map((name) => {
    const receipt = store.proposeTask(
      {
        goalId,
        title: "Record " + name,
        description: "",
        acceptance: ["Keep the record"],
        paths: ["docs/" + name + ".md"],
        actor: "Executor",
        profile: "base",
        dependsOn: [],
        budgets,
      },
      { kind: "host" },
    );
    assert.equal(receipt.status, "registered");
    return receipt.taskId;
  }) as [string, string];
}

function snapshot(label: string, value: unknown) {
  if (collecting)
    console.log("STAGE_RECORD " + JSON.stringify({ label, value }));
}

test("stage record writes match the legacy validation and journal order", () => {
  using fixture = orchestratorFixture("stage-record-");
  const { store } = fixture;
  const [taskId, siblingId] = registerTasks(store);
  const rollback = Symbol();
  function compare(
    label: string,
    change: V2TaskChange,
    expected: "written" | "rejected" | "held" | "stale",
    {
      from = "check",
      attempt = 1,
      revision = 1,
    }: { from?: Stage; attempt?: number; revision?: number } = {},
  ) {
    const failure = store.workflowRead((db) => {
      try {
        db.transaction(() => {
          db.query(
            `UPDATE task_stages SET stage = ?, base_main_commit = ?,
            candidate_commit = ?, journal_attempt = ?, hold_reason = 'credential-leak',
            revision = revision + 1, updated_at = ? WHERE task_id = ?`,
          ).run(from, base, candidate, attempt, at, taskId);
          db.query(
            `UPDATE task_stages SET branch = ?, revision = revision + 1
            WHERE task_id = ?`,
          ).run(branch, siblingId);
          const events: unknown[] = [];
          const audit: WorkflowAudit = {
            at,
            append(kind, subject, id, data) {
              assert.equal(id, taskId);
              events.push({ kind, subject, data });
              return "stage-record-fixture";
            },
          };
          let outcome: typeof expected;
          try {
            const result = transitionV2Task(
              db,
              audit,
              taskId,
              revision,
              change,
            );
            outcome = !result
              ? "stale"
              : result.holdReason === "journal-attempt-limit"
                ? "held"
                : "written";
          } catch (error) {
            if (!(error instanceof ContractError)) throw error;
            outcome = "rejected";
          }
          assert.equal(outcome, expected, label);
          const journalRejected =
            (from === "done" || from === "withdrawn") &&
            revision === 1 &&
            (change.journalAttempt ?? attempt) > Math.max(attempt, 63);
          assert.equal(
            events.length,
            outcome === "written" || outcome === "held" || journalRejected
              ? 1
              : 0,
            label,
          );
          const {
            taskId: _taskId,
            goalId: _goalId,
            ...row
          } = v2Task(db, taskId)!;
          snapshot(label, { outcome, row, events });
          throw rollback;
        }).immediate();
      } catch (error) {
        if (error !== rollback) return { error };
      }
    });
    if (failure) throw failure.error;
  }

  const update = { stage: "check", reason: "fixture" } as const;
  for (const from of stages)
    for (const stage of stages)
      for (const baseMainCommit of [null, base])
        for (const candidateCommit of [null, candidate]) {
          const terminal = from === "done" || from === "withdrawn";
          const missingBase =
            !baseMainCommit && stage !== "plan" && stage !== "withdrawn";
          const missingCandidate =
            !candidateCommit &&
            (stage === "human-review" ||
              stage === "merge-queue" ||
              stage === "done");
          compare(
            `${from}/${stage}/base=${!!baseMainCommit}/candidate=${!!candidateCommit}`,
            {
              ...update,
              stage,
              baseMainCommit,
              candidateCommit,
              holdReason: null,
            },
            terminal || missingBase || missingCandidate
              ? "rejected"
              : "written",
            { from },
          );
        }

  const numbers = [
    -Infinity,
    -1,
    -0.5,
    -0,
    0,
    0.5,
    1,
    62,
    63,
    63.5,
    64,
    64.5,
    65,
    Infinity,
    NaN,
  ];
  for (const attempt of [0, 1, 62, 63, 64])
    for (const journalAttempt of [undefined, ...numbers]) {
      const limit =
        journalAttempt !== undefined &&
        journalAttempt > attempt &&
        journalAttempt > 63;
      const invalid =
        journalAttempt !== undefined &&
        (!Number.isInteger(journalAttempt) || journalAttempt < 0);
      compare(
        `attempt=${attempt}/requested=${String(journalAttempt)}`,
        {
          ...update,
          journalAttempt,
          ...(limit && { reason: "", stage: "done", holdReason: null }),
        },
        limit ? "held" : invalid ? "rejected" : "written",
        { attempt },
      );
    }
  compare(
    "journal limit wins over a terminal destination",
    { ...update, stage: "done", journalAttempt: 64 },
    "held",
  );
  compare(
    "journal limit cannot update a terminal source",
    { ...update, journalAttempt: 65 },
    "stale",
    { from: "done" },
  );
  compare(
    "stale revision precedes journal limit",
    { ...update, journalAttempt: 65 },
    "stale",
    { revision: 0 },
  );
  compare("unknown stage", { ...update, stage: "future" as Stage }, "rejected");
  compare("conflicting branch", { ...update, branch }, "rejected");
  compare("valid branch", { ...update, branch: "lo/task-deadbeef" }, "written");
  compare(
    "invalid branch",
    { ...update, branch: "lo/task-DEADBEEF" },
    "rejected",
  );
  const textCases = [
    [
      "reason",
      ["a", "x".repeat(256), "😀".repeat(128)],
      ["", "x".repeat(257), "😀".repeat(129), "a\0b"],
    ],
    [
      "holdReason",
      [null, "future-hold", "a".repeat(64)],
      ["", "a".repeat(65), "undefined", "space here", "a\0b"],
    ],
    ["baseMainCommit", [base, candidate], ["", "A".repeat(40), "a".repeat(39)]],
    [
      "candidateCommit",
      [null, base, candidate],
      ["", "A".repeat(64), "a".repeat(63)],
    ],
    [
      "checkDigest",
      [null, candidate],
      [base, "B".repeat(64), candidate + "\n"],
    ],
    [
      "candidateDigest",
      [null, "a", "😀".repeat(100)],
      ["", "x".repeat(201), "😀".repeat(101), "a\0b"],
    ],
    ["patchId", [null, "a", "x".repeat(200)], ["", "x".repeat(201), "a\0b"]],
    [
      "workSessionId",
      [null, "a._:/@+-", "1".repeat(200)],
      ["", "-a", "é", "x".repeat(201), "a\0b"],
    ],
  ] as const;
  for (const [field, valid, invalid] of textCases) {
    for (const [index, value] of valid.entries())
      compare(
        `${field}/valid/${index}`,
        { ...update, [field]: value },
        "written",
      );
    for (const [index, value] of invalid.entries())
      compare(
        `${field}/invalid/${index}`,
        { ...update, [field]: value },
        "rejected",
      );
  }
  for (const field of ["prNumber", "roundTrips", "collisions"] as const)
    for (const [index, value] of [
      null,
      -1,
      0,
      0.5,
      1,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 1,
      NaN,
    ].entries()) {
      const valid =
        field === "prNumber"
          ? value === null || value === 1 || value === Number.MAX_SAFE_INTEGER
          : value === 0 || value === 1 || value === Number.MAX_SAFE_INTEGER;
      compare(
        `${field}/${index}`,
        { ...update, [field]: value },
        valid ? "written" : "rejected",
      );
    }
});

test("stage record limits and saved probe attempt match the previous host values", () => {
  snapshot("limits", {
    MAX_REVISIONS,
    DEFAULT_MAX_STOP_DEADLINE_MS,
    MAX_V2_JOURNAL_ATTEMPT,
    MAX_EXECUTOR_CHECKPOINTS_PER_ROUND,
    collisionLimit,
  });
  assert.deepEqual(
    [
      MAX_REVISIONS,
      DEFAULT_MAX_STOP_DEADLINE_MS,
      MAX_V2_JOURNAL_ATTEMPT,
      MAX_EXECUTOR_CHECKPOINTS_PER_ROUND,
      collisionLimit,
    ],
    [6, 86_400_000, 63, 8, 3],
  );
  for (const current of [0, 1, 62, 63, 64])
    for (const saved of [undefined, null, 0, 1, 62, 63]) {
      const attempt = automaticRetryAttempt(safeTime(saved), current, true);
      assert.equal(attempt, saved ?? current + 1);
      snapshot(`retry/${current}/${saved}`, attempt);
    }
});

function corrupt(store: OrchestratorStore, id: string, assignment: string) {
  store.workflowWrite((db) => {
    db.exec("PRAGMA ignore_check_constraints = ON");
    try {
      db.query(
        `UPDATE task_stages SET ${assignment}, revision = revision + 1
        WHERE task_id = ?`,
      ).run(id);
    } finally {
      db.exec("PRAGMA ignore_check_constraints = OFF");
    }
  });
  return store.v2Task(id)!;
}

test("stage record containment differences for malformed saved rows", () => {
  for (const action of ["replace", "inherit", "stale"] as const) {
    using fixture = orchestratorFixture("stage-record-delta-");
    const { store } = fixture;
    const [taskId] = registerTasks(store);
    const before = corrupt(
      store,
      taskId,
      "stage = 'check', base_main_commit = NULL",
    );
    const initial = store.listEvents({ subjectId: taskId, limit: 100 }).length;
    const apply = () =>
      store.transitionV2Task(
        taskId,
        action === "stale" ? before.revision - 1 : before.revision,
        {
          stage: "check",
          reason: "fixture",
          ...(action === "replace" && { baseMainCommit: base }),
        },
      );
    const oldWrite = legacy && action === "replace";
    if (legacy && action === "inherit")
      assert.throws(apply, { code: "invalid-params" });
    else if (oldWrite) assert.ok(apply());
    else assert.equal(apply(), null);
    const applied = store.v2Task(taskId)!.revision !== before.revision;
    const events = store
      .listEvents({ subjectId: taskId, limit: 100 })
      .slice(0, -initial)
      .map(({ kind }) => kind);
    const expectedEvents = legacy
      ? oldWrite
        ? ["task.stage-changed"]
        : []
      : ["task.hold-command-rejected"];
    assert.deepEqual(
      { applied, events },
      { applied: oldWrite, events: expectedEvents },
    );
    snapshot("corrupt/" + action, { applied, events });
  }
});

test(
  "a stage record rejection rolls back the outer write even when the rejection is already audited",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-rollback-");
    const { store } = fixture;
    const [taskId, siblingId] = registerTasks(store);
    const broken = corrupt(store, taskId, "collisions = -1");
    const sibling = store.v2Task(siblingId)!;
    const before = store.listEvents({ limit: 100 });
    const notices: string[] = [];
    store.setTaskHoldRejectionReporter((id) => notices.push(id));

    for (let i = 0; i < 2; i++) {
      store.workflowWrite((_db, audit) => {
        assert.ok(
          store.transitionV2Task(siblingId, sibling.revision, {
            stage: "plan",
            reason: "fixture",
          }),
        );
        store.transitionV2Task(taskId, broken.revision, {
          stage: "plan",
          reason: "fixture",
        });
        audit.append("task.recovery-exhausted", "task", taskId, {});
      });
      assert.deepEqual(store.v2Task(taskId), broken);
      assert.deepEqual(store.v2Task(siblingId), sibling);
      const events = store.listEvents({ limit: 100 });
      assert.deepEqual(events.slice(1), before);
      assert.partialDeepStrictEqual(events[0], {
        kind: "task.hold-command-rejected",
        data: { request: { actor: "host", route: "stage-record" } },
      });
    }
    assert.deepEqual(notices, [taskId]);
    assert.equal(store.beginV2Stage(siblingId, sibling.revision), true);
  },
);

test(
  "a malformed revision stays excluded even when its SQLite integer rounds in JavaScript",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-revision-");
    const { store } = fixture;
    const [taskId, siblingId] = registerTasks(store);
    store.workflowWrite((db) => {
      db.exec("DROP TRIGGER task_stages_revision_update");
      db.query(
        "UPDATE task_stages SET revision = 9007199254740993 WHERE task_id = ?",
      ).run(taskId);
    });
    store.auditInvalidV2TaskStages();
    store.auditInvalidV2TaskStages();
    assert.equal(store.nextStartableV2Task()?.taskId, siblingId);
    const rejections = store
      .listEvents({ subjectId: taskId, limit: 100 })
      .filter(({ kind }) => kind === "task.hold-command-rejected");
    assert.equal(rejections.length, 1);
    assert.partialDeepStrictEqual(rejections[0]?.data, {
      recordRevision: "9007199254740993",
    });
    // The inbox compares against the exact SQLite revision, not the rounded JSON number.
    assert.partialDeepStrictEqual(
      store.inboxRows(false, at, true).find((row) => row.taskId === taskId),
      { kind: "task-v2-held", holdCommandRejected: 1 },
    );
  },
);

test(
  "a stage record audit requires the stage-record route",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-route-");
    const { store } = fixture;
    const [taskId] = registerTasks(store);
    const state = corrupt(store, taskId, "collisions = -1");
    store.workflowWrite((_db, audit) =>
      audit.append("task.hold-command-rejected", "task", taskId, {
        revision: state.revision,
        recordRevision: String(state.revision),
        request: { actor: "host", route: "goal-discard" },
      }),
    );
    store.auditInvalidV2TaskStages();
    store.auditInvalidV2TaskStages();
    assert.deepEqual(
      store
        .listEvents({ subjectId: taskId, limit: 100 })
        .filter(({ kind }) => kind === "task.hold-command-rejected")
        .map(
          ({ data }) => (data as { request: { route: string } }).request.route,
        ),
      ["stage-record", "goal-discard"],
    );
  },
);

test(
  "a stage record with only a saved journal attempt of 65 is rejected",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-attempt-");
    const { store } = fixture;
    const [taskId] = registerTasks(store);
    const state = corrupt(store, taskId, "journal_attempt = 65");
    assert.equal(
      store.transitionV2Task(taskId, state.revision, {
        stage: "plan",
        reason: "otherwise-valid",
        journalAttempt: 64,
      }),
      null,
    );
    assert.deepEqual(store.v2Task(taskId), state);
    assert.partialDeepStrictEqual(
      store.listEvents({ subjectId: taskId, limit: 1 })[0],
      {
        kind: "task.hold-command-rejected",
        data: { recordRevision: String(state.revision) },
      },
    );
  },
);

for (const [action, stage, holdReason] of [
  ["withdraw", "implement", null],
  ["resume", "implement", "task-budget"],
  ["approve", "human-review", null],
  ["revise", "human-review", null],
  ["rebuild", "implement", "collision-limit"],
] as const) {
  test(
    `a malformed stage record rejects operator ${action} and commits only the rejection audit`,
    { skip: collecting },
    async () => {
      using fixture = orchestratorFixture("stage-record-operator-");
      const { store } = fixture;
      const [taskId] = registerTasks(store);
      const review = stage === "human-review";
      const state = store.transitionV2Task(taskId, 0, {
        stage,
        reason: "fixture",
        baseMainCommit: base,
        holdReason,
        ...(review && { candidateCommit: candidate, prNumber: 1 }),
      });
      assert.ok(state);
      if (review)
        store.workflowWrite((_db, audit) =>
          audit.append("task.publish-ready", "task", taskId, {
            head: candidate,
            base,
            number: state.prNumber,
            journalAttempt: state.journalAttempt,
            checkVersion: state.checkDigest,
            patchId: "fixture-patch",
          }),
        );
      corruptStageCollisions(store, taskId);
      const rows = () =>
        store.workflowRead((db) =>
          ["tasks", "task_stages", "task_retry_notes", "v2_recovery"].map(
            (table) => db.query(`SELECT * FROM ${table} ORDER BY rowid`).all(),
          ),
        );
      const before = rows();
      const auditBefore = store.listEvents({ limit: 100 });
      const act = (revision: number) =>
        taskReviewAction(
          store,
          {
            id: taskId,
            revision,
            action,
            ...(action === "revise" && {
              note: "Add a test for the missing case.",
            }),
          },
          "operator-ui",
        );
      assert.deepEqual(await act(state.revision), {
        error: { code: "invalid-params" },
      });
      assert.deepEqual(rows(), before);
      const events = store.listEvents({ limit: 100 });
      assert.deepEqual(events.slice(1), auditBefore);
      assert.partialDeepStrictEqual(events[0], {
        kind: "task.hold-command-rejected",
        subjectId: taskId,
        data: {
          revision: state.revision,
          request: { actor: "operator", origin: "operator-ui", route: action },
        },
      });
      const repaired = corrupt(store, taskId, "collisions = 0");
      const reply = await act(repaired.revision);
      assert.ok("result" in reply && reply.result, JSON.stringify(reply));
    },
  );
}

test(
  "operator rejection of a malformed stage record does not copy the invalid hold to the audit",
  { skip: collecting },
  async () => {
    using fixture = orchestratorFixture("stage-record-operator-audit-");
    const { store } = fixture;
    const [taskId] = registerTasks(store);
    const state = corrupt(store, taskId, "hold_reason = printf('%09000d', 0)");
    assert.deepEqual(
      await taskReviewAction(
        store,
        { id: taskId, revision: state.revision, action: "withdraw" },
        "operator-ui",
      ),
      { error: { code: "invalid-params" } },
    );
    const rejection = store.listEvents({ subjectId: taskId, limit: 1 })[0];
    assert.equal(rejection?.kind, "task.hold-command-rejected");
    assert.deepEqual(rejection.data, {
      revision: state.revision,
      request: { actor: "operator", origin: "operator-ui", route: "withdraw" },
    });
  },
);

test(
  "a malformed stage record leaves the Executor question pending after rejecting the operator answer",
  { skip: collecting },
  async () => {
    using fixture = orchestratorFixture("stage-record-question-");
    const { store } = fixture;
    const [taskId] = registerTasks(store);
    const state = store.transitionV2Task(taskId, 0, {
      stage: "implement",
      reason: "fixture",
      baseMainCommit: base,
      holdReason: "executor-question",
    });
    assert.ok(state);
    const question = store.workflowWrite((db, audit) => {
      saveExecutorQuestion(
        db,
        audit,
        state,
        {
          kind: "specification",
          basis: "repo-doc",
          target: "example order",
          evidence: "The existing example is ascending.",
          text: "Which order should the example use?",
          card: {
            type: "spec-choice",
            question: "Which order?",
            options: [{ label: "Ascending", outcome: "Use ascending order" }],
            points: [],
          },
        },
        "executor-fixture",
      );
      return executorQuestion(db, state);
    });
    assert.ok(question?.pending);
    corruptStageCollisions(store, taskId);
    const note = store.getGoalNote(state.goalId);
    const decisions = store.humanDecisionSnapshot();
    const before = store.listEvents({ limit: 100 });
    const input = {
      id: taskId,
      revision: state.revision,
      questionId: question.id,
      text: "Use ascending order.",
      selectedLabel: "Ascending",
    };
    const reply = await taskQuestionAction(store, input, "cli");
    assert.deepEqual(store.getGoalNote(state.goalId), note);
    assert.deepEqual(store.humanDecisionSnapshot(), decisions);
    assert.deepEqual(store.v2Task(taskId), { ...state, collisions: -1 });
    assert.deepEqual(
      store.workflowRead((db) => executorQuestion(db, state)),
      question,
    );
    assert.deepEqual(reply, { error: { code: "invalid-params" } });
    const [rejection, ...events] = store.listEvents({ limit: 100 });
    assert.deepEqual(events, before);
    assert.partialDeepStrictEqual(rejection, {
      kind: "task.hold-command-rejected",
      subjectId: taskId,
      data: {
        revision: state.revision,
        request: {
          actor: "operator",
          origin: "cli",
          route: "answer-executor-question",
        },
      },
    });

    const repaired = corrupt(store, taskId, "collisions = 0");
    const retried = await taskQuestionAction(
      store,
      { ...input, revision: repaired.revision },
      "cli",
    );
    assert.ok("result" in retried && retried.result, JSON.stringify(retried));
  },
);

for (const [assignment, route] of [
  ["collisions = -1", "stage-record"],
  ["round_trips = -1", "goal-discard"],
  ["stage = 'unrecognized'", "goal-discard"],
] as const) {
  test(
    `Goal discard withdraws the sibling of a malformed stage record with ${assignment}`,
    { skip: collecting },
    () => {
      using fixture = orchestratorFixture("stage-record-discard-request-");
      const { store } = fixture;
      const [taskId, siblingId] = registerTasks(store);
      const { goalId } = store.v2Task(taskId)!;
      const state = corrupt(store, taskId, assignment);
      const saved = savedTaskStage(store, taskId);
      const { ref } = store.getGoal(goalId)!;
      assert.equal(store.v2GoalDiscardTaskCount(goalId), 2);
      assert.equal(
        store.discardV2Goal(goalId, ref, "operator-ui").status,
        "discarding",
      );
      assert.equal(store.v2GoalDiscardRequested(goalId), true);
      assert.deepEqual(store.v2Task(taskId), state);
      assert.deepEqual(savedTaskStage(store, taskId), saved);
      assert.equal(store.v2Task(siblingId)?.holdReason, "withdraw-pending");
      assert.partialDeepStrictEqual(
        store.listEvents({ subjectId: taskId, limit: 1 })[0],
        {
          kind: "task.hold-command-rejected",
          data: { request: { actor: "host", route } },
        },
      );
    },
  );
}

test(
  "Goal discard rolls back all writes when a stage record has an overlong hold",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-discard-overlong-");
    const { store } = fixture;
    const [siblingId, taskId] = registerTasks(store);
    const state = corrupt(store, taskId, "hold_reason = printf('%09000d', 0)");
    const sibling = store.v2Task(siblingId);
    const { ref } = store.getGoal(state.goalId)!;
    const events = store.listEvents({ limit: 100 });

    assert.throws(() => store.discardV2Goal(state.goalId, ref, "operator-ui"), {
      code: "invalid-params",
    });
    assert.equal(store.v2GoalDiscardRequested(state.goalId), false);
    assert.deepEqual(store.v2Task(taskId), state);
    assert.deepEqual(store.v2Task(siblingId), sibling);
    assert.deepEqual(store.listEvents({ limit: 100 }), events);
  },
);

test(
  "Goal discard recovery skips a malformed stage record and continues with a sibling",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-discard-");
    const { store } = fixture;
    const [taskId, siblingId] = registerTasks(store);
    const state = corrupt(store, taskId, "collisions = -1");
    store.workflowWrite((_db, audit) =>
      audit.append("goal.discard-authorized", "goal", state.goalId, {
        workflow: "v2",
        origin: { kind: "operator", channel: "operator-ui" },
        deferred: [taskId, siblingId],
      }),
    );
    const before = store.listEvents({ subjectId: taskId, limit: 100 });
    store.recoverV2GoalDiscards();
    assert.deepEqual(store.v2Task(taskId), state);
    assert.deepEqual(
      store.listEvents({ subjectId: taskId, limit: 100 }),
      before,
    );
    assert.equal(store.v2Task(siblingId)?.holdReason, "withdraw-pending");

    store.auditInvalidV2TaskStages();
    const repaired = corrupt(store, taskId, "collisions = 0");
    store.recoverV2GoalDiscards();
    assert.partialDeepStrictEqual(store.v2Task(taskId), {
      holdReason: "withdraw-pending",
      revision: repaired.revision + 1,
    });
  },
);

test(
  "terminal stage records stay out of the audit sweep and the held inbox",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-terminal-");
    const { store } = fixture;
    const [done, withdrawn] = registerTasks(store);
    for (const [taskId, stage] of [
      [done, "done"],
      [withdrawn, "withdrawn"],
    ] as const) {
      const state = corrupt(
        store,
        taskId,
        `stage = '${stage}', base_main_commit = '${base}',
         candidate_commit = '${candidate}', collisions = -1`,
      );
      assert.equal(store.getGoal(state.goalId)?.status, "active");
      const before = store.listEvents({ subjectId: taskId, limit: 100 });
      store.auditInvalidV2TaskStages();
      assert.deepEqual(
        store.listEvents({ subjectId: taskId, limit: 100 }),
        before,
      );
      // Simulate a stage-record rejection already written by an earlier version.
      store.workflowWrite((_db, audit) =>
        audit.append("task.hold-command-rejected", "task", taskId, {
          revision: state.revision,
          recordRevision: String(state.revision),
          request: { actor: "host", route: "stage-record" },
        }),
      );
      assert.ok(
        !store
          .inboxRows(false, at, true)
          .some((row) => row.taskId === taskId && row.kind === "task-v2-held"),
      );
    }
  },
);

function startStoredOutageProbe(
  store: OrchestratorStore,
  taskId: string,
  now: number,
  deadlineMs: number,
) {
  const state = store.transitionV2Task(taskId, 0, {
    stage: "implement",
    reason: "host-outage-probe",
    baseMainCommit: base,
    journalAttempt: 1,
  });
  assert.ok(state);
  const probe: HostOutageProbe = {
    executionId: randomUUID(),
    outageEventId: randomUUID(),
    taskId,
    revision: state.revision,
    journalAttempt: state.journalAttempt,
    previousAttempt: 0,
    wait: {
      startedAtMs: now - 2000,
      stop: {
        kind: "recoverable",
        code: "transient-stage-retry",
        deadlineMs,
        condition: {
          kind: "time",
          retryAtMs: now - 1500,
          hostResponseId: "fixture",
        },
      },
    },
    outageDeadlineMs: now + 5000,
    deadlineMs,
    ordinal: 1,
  };
  store.workflowWrite((_db, audit) =>
    audit.append(
      "project.stall-outage-probe-started",
      "project",
      "project",
      probe,
    ),
  );
  return { state, probe };
}

for (const retainJournal of [false, true]) {
  test(
    `finishing an expired outage probe for a malformed stage record leaves the Task wait untouched (retainJournal=${retainJournal})`,
    { skip: collecting },
    () => {
      using fixture = orchestratorFixture("stage-record-probe-");
      const { store } = fixture;
      const [taskId] = registerTasks(store);
      const now = Date.parse(at);
      const { state, probe } = startStoredOutageProbe(
        store,
        taskId,
        now,
        now - 1000,
      );
      corruptStageCollisions(store, taskId);
      const before = store.listEvents({ subjectId: taskId, limit: 100 });
      assert.equal(
        store.workflowWrite((db, audit) =>
          finishHostOutageProbe(
            db,
            audit,
            probe,
            now,
            "interrupted",
            undefined,
            retainJournal,
          ),
        ),
        false,
      );
      assert.deepEqual(store.v2Task(taskId), { ...state, collisions: -1 });
      assert.equal(store.workflowRead(latestHostOutageProbe)?.finished, 1);
      const events = store.listEvents({ subjectId: taskId, limit: 100 });
      assert.deepEqual(events.slice(1), before);
      assert.equal(events[0]?.kind, "task.hold-command-rejected");
    },
  );
}

test(
  "a malformed sibling stage record rolls back probe success and retains the probe journal",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-sibling-probe-");
    const { store } = fixture;
    const [taskId, siblingId] = registerTasks(store);
    const now = Date.parse(at);
    const { state, probe } = startStoredOutageProbe(
      store,
      taskId,
      now,
      now + 5000,
    );
    corruptStageCollisions(store, siblingId);
    const sibling = store.v2Task(siblingId)!;
    const before = store.listEvents({ subjectId: taskId, limit: 100 });

    store.workflowWrite((db, audit) => {
      assert.equal(
        finishHostOutageProbe(db, audit, probe, now, "succeeded", randomUUID()),
        true,
      );
      assert.ok(
        transitionV2Task(db, audit, taskId, state.revision, {
          stage: "check",
          reason: "fixture",
        }),
      );
      assert.equal(
        transitionV2Task(db, audit, siblingId, sibling.revision, {
          stage: "implement",
          reason: "fixture",
          baseMainCommit: base,
        }),
        null,
      );
    });

    assert.deepEqual(store.v2Task(taskId), state);
    assert.deepEqual(store.v2Task(siblingId), sibling);
    assert.deepEqual(
      store.listEvents({ subjectId: taskId, limit: 100 }),
      before,
    );
    assert.partialDeepStrictEqual(store.workflowRead(latestHostOutageProbe), {
      finished: 1,
      result: "failed",
      retryAtMs: now + 120_000,
    });
    assert.deepEqual(
      store
        .listEvents({ subjectId: "project", limit: 100 })
        .filter(({ kind }) => kind === "project.stall-outage-probe-finished")
        .map(({ data }) => data),
      [
        {
          executionId: probe.executionId,
          outageEventId: probe.outageEventId,
          taskId,
          journalAttempt: probe.journalAttempt,
          result: "failed",
          retainJournal: true,
          retryAtMs: now + 120_000,
        },
      ],
    );
    assert.equal(
      store.workflowRead((db) =>
        v2AttemptJournalName(db, taskId, state.journalAttempt),
      ),
      `v2-${state.journalAttempt}-probe-${probe.executionId}`,
    );
    const rejections = store
      .listEvents({ limit: 100 })
      .filter(({ kind }) => kind === "task.hold-command-rejected");
    assert.equal(rejections.length, 1);
    assert.partialDeepStrictEqual(rejections[0], {
      subjectId: siblingId,
      data: { request: { actor: "host", route: "stage-record" } },
    });
  },
);

test(
  "workflow suspension audits a malformed stage record and holds the sibling in the same write",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-suspend-");
    const { store } = fixture;
    const [taskId, siblingId] = registerTasks(store);
    const corruptState = corrupt(store, taskId, "collisions = -1");
    const sibling = store.v2Task(siblingId)!;

    store.holdSuspendedV2Tasks("publish-disabled");
    store.holdSuspendedV2Tasks("publish-disabled");

    assert.deepEqual(store.v2Task(taskId), corruptState);
    assert.partialDeepStrictEqual(store.v2Task(siblingId), {
      revision: sibling.revision + 1,
      holdReason: "publish-disabled",
    });
    const rejections = store
      .listEvents({ subjectId: taskId, limit: 30 })
      .filter(({ kind }) => kind === "task.hold-command-rejected");
    assert.equal(rejections.length, 1);
    assert.partialDeepStrictEqual(rejections[0]?.data, {
      revision: corruptState.revision,
      request: { actor: "host", route: "stage-record" },
    });
  },
);

test(
  "a malformed unheld stage is audited once and does not take its sibling's slot",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-corrupt-");
    const { store } = fixture;
    const [taskId, siblingId] = registerTasks(store);
    const before = corrupt(
      store,
      taskId,
      "stage = 'check', base_main_commit = NULL",
    );
    const notices: unknown[] = [];
    store.setTaskHoldRejectionReporter((id, code) =>
      notices.push({ id, code }),
    );
    assert.equal(store.beginV2Stage(taskId, before.revision), false);
    store.auditInvalidV2TaskStages();
    assert.deepEqual(store.v2Task(taskId), before);
    assert.deepEqual(notices, [{ id: taskId, code: "hold-command-rejected" }]);
    assert.deepEqual(
      store
        .listEvents({ subjectId: taskId, limit: 100 })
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
    assert.partialDeepStrictEqual(
      store.inboxRows(false, at, true).find((row) => row.taskId === taskId),
      { kind: "task-v2-held", holdCommandRejected: 1 },
    );
    assert.equal(store.nextStartableV2Task()?.taskId, siblingId);
    assert.equal(store.beginV2Stage(siblingId, 0), true);
  },
);

for (const [assignment, stage] of [
  ["'future-stage'", "future-stage"],
  ["7", 7],
]) {
  test(`unknown stage ${assignment} stays visible and outside TaskFlow`, async () => {
    using fixture = orchestratorFixture("unknown-stage-");
    const { store } = fixture;
    const [taskId, siblingId] = registerTasks(store);
    if (typeof stage === "number") {
      // TEXT affinity would turn 7 into "7" before it reaches the reader.
      store.workflowWrite((db) => {
        const columns = db
          .query<{ name: string }>("PRAGMA main.table_info(task_stages)")
          .all();
        const select = columns.map(({ name }) =>
          name === "stage" ? "+stage AS stage" : name,
        );
        db.exec(
          `CREATE TEMP TABLE task_stages AS SELECT ${select.join(", ")} FROM main.task_stages`,
        );
      });
    }
    const task = corrupt(
      store,
      taskId,
      `stage = ${assignment}, hold_reason = 'host-check-required'`,
    );
    const before = savedTaskStage(store, taskId)!;
    assert.equal(before.stage, stage);
    assert.ok("storedStage" in task);
    assert.equal(task.storedStage, stage);
    assert.equal(
      decideTaskFlowChange({ ...task, stage: before.stage }, () =>
        assert.fail("entered TaskFlow"),
      ),
      null,
    );
    assert.equal(store.v2TaskOperatorView(taskId)?.stage, stage);
    const goal = operatorGoal(store, task.goalId);
    assert.ok(goal);
    for (const summary of [
      operatorTask(store, taskId),
      operatorTaskList(store, task.goalId)?.find(({ id }) => id === taskId),
      goal.tasks.find(({ id }) => id === taskId),
    ]) {
      assert.ok(summary);
      assert.equal(summary.workflowStage, stage);
      assert.equal(summary.status, undefined);
      assert.equal(summary.stage, undefined);
    }
    const now = operatorNow({ store, target: "fixture" });
    assert.equal(now.yourTurn.count, 1);
    assert.equal(
      now.goals.entries[0]?.tasks.find(({ id }) => id === taskId)?.state,
      "human",
    );
    assert.deepEqual(
      await taskHostCheckAction(
        store,
        {
          taskId,
          revision: before.revision,
          decision: "reject",
          approvalDigest: "a".repeat(64),
          acknowledgeExposure: false,
        },
        {},
      ),
      { error: { code: "invalid-transition" } },
    );
    assert.throws(() => store.resumeV2Task(taskId, before.revision, "cli"), {
      code: "invalid-params",
    });
    assert.deepEqual(
      store.listEvents({ subjectId: taskId, limit: 1 })[0]?.data,
      {
        revision: before.revision,
        request: { actor: "operator", origin: "cli", route: "resume" },
      },
    );
    store.holdSuspendedV2Tasks("publish-disabled");
    assert.deepEqual(savedTaskStage(store, taskId), before);
    assert.equal(store.v2Task(siblingId)?.holdReason, "publish-disabled");
  });
}

test(
  "a valid change cannot repair and release an unreadable stored hold",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-held-");
    const { store } = fixture;
    const [taskId] = registerTasks(store);
    const before = corrupt(
      store,
      taskId,
      "hold_reason = '', journal_attempt = 65",
    );
    assert.equal(
      store.transitionV2Task(taskId, before.revision, {
        stage: "check",
        reason: "otherwise-valid",
        holdReason: null,
        baseMainCommit: base,
        journalAttempt: 1,
      }),
      null,
    );
    assert.deepEqual(store.v2Task(taskId), before);
    assert.equal(
      store.listEvents({ subjectId: taskId, limit: 1 })[0]?.kind,
      "task.hold-command-rejected",
    );
  },
);

for (const status of ["queued", "running"] as const) {
  test(
    `a malformed stage still takes a Goal slot while its execution is ${status}`,
    { skip: collecting },
    () => {
      using fixture = orchestratorFixture("stage-record-live-slot-");
      const { store } = fixture;
      const [taskId, siblingId] = registerTasks(store);
      assert.equal(store.v2GoalConcurrency, 1);
      assert.ok(
        store.transitionV2Task(taskId, 0, {
          stage: "implement",
          reason: "fixture",
          baseMainCommit: base,
        }),
      );
      const executionId = store.createExecution({
        actor: "Executor",
        mode: "task",
        requestedBy: { kind: "host" },
        taskId,
      }).id;
      if (status === "running") store.startExecution(executionId);
      corruptStageCollisions(store, taskId);
      store.auditInvalidV2TaskStages();
      assert.equal(store.nextStartableV2Task(), null);
      assert.equal(store.beginV2Stage(siblingId, 0), false);
      assert.equal(store.getExecution(executionId)?.status, status);
      store.finishExecution(executionId, "cancelled");
      assert.equal(store.nextStartableV2Task()?.taskId, siblingId);
      assert.equal(store.beginV2Stage(siblingId, 0), true);
    },
  );
}

test(
  "reserving a Conductor turn audits a malformed stage without creating a reservation",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-reserve-");
    const { store } = fixture;
    const [taskId] = registerTasks(store);
    const task = corrupt(store, taskId, "collisions = -1");
    if (task.stage === undefined) assert.fail("expected known stage");
    assert.equal(
      store.reserveConductorExecution(randomUUID(), { work: "stage", task }),
      undefined,
    );
    assert.deepEqual(
      store
        .listEvents({ subjectId: taskId, limit: 100 })
        .filter(
          ({ kind }) =>
            kind === "conductor.execution-started" ||
            kind === "task.hold-command-rejected",
        )
        .map(({ kind }) => kind),
      ["task.hold-command-rejected"],
    );
  },
);

test(
  "an audit failure leaves the malformed stage and cannot authorize launch",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-audit-");
    const { store } = fixture;
    const [taskId] = registerTasks(store);
    const before = corrupt(store, taskId, "round_trips = -1");
    const notices: string[] = [];
    store.setTaskHoldRejectionReporter((id) => notices.push(id));
    store.workflowRead((db) =>
      db.exec(`CREATE TEMP TRIGGER reject_stage_audit BEFORE INSERT ON events
    WHEN NEW.kind = 'task.hold-command-rejected'
    BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
    );
    assert.throws(() => store.beginV2Stage(taskId, before.revision), {
      code: "write-failed",
    });
    assert.deepEqual(store.v2Task(taskId), before);
    assert.deepEqual(notices, []);
    assert.ok(
      !store
        .listEvents({ subjectId: taskId, limit: 100 })
        .some(
          ({ kind }) =>
            kind === "task.stage-started" ||
            kind === "task.hold-command-rejected",
        ),
    );
  },
);

test(
  "an already reserved Conductor turn cannot authorize effects for a malformed stage",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-effect-");
    const { store } = fixture;
    const [taskId] = registerTasks(store);
    const execution = store.reserveConductorExecution(randomUUID(), {
      work: "stage",
      task: store.knownV2Task(taskId)!,
    });
    assert.ok(execution);
    try {
      // SQLite の古い異常を再現し、予約時の revision と同じ行でも検証する。
      corruptStageCollisions(store, taskId);
      assert.throws(
        () =>
          store.runConductorExecution(execution, () =>
            store.authorizeConductorEffect(),
          ),
        { message: "stage-record" },
      );
      const kinds = store
        .listEvents({ subjectId: taskId, limit: 100 })
        .map(({ kind }) => kind);
      assert.ok(kinds.includes("task.hold-command-rejected"));
      assert.ok(!kinds.includes("conductor.effect-authorized"));
    } finally {
      store.settleConductorExecution(execution, {
        executionId: execution.id,
        outcome: "interrupted",
      });
    }
  },
);

test(
  "direct execution creation audits the malformed stage before returning a denial",
  { skip: collecting },
  () => {
    using fixture = orchestratorFixture("stage-record-queue-");
    const { store } = fixture;
    const [taskId] = registerTasks(store);
    corrupt(store, taskId, "stage = 'implement', base_main_commit = NULL");
    assert.throws(
      () =>
        store.createExecution({
          actor: "Executor",
          mode: "task",
          requestedBy: { kind: "host" },
          taskId,
        }),
      { code: "invalid-transition" },
    );
    assert.equal(
      store.listEvents({ subjectId: taskId, limit: 1 })[0]?.kind,
      "task.hold-command-rejected",
    );
  },
);

test("a Check stays running when its Task stage becomes unknown at the same revision", () => {
  using f = orchestratorFixture("stage-record-running-check-");
  const { store } = f;
  const [taskId] = registerTasks(store);
  const state = store.transitionV2Task(
    taskId,
    store.knownV2Task(taskId)!.revision,
    {
      stage: "check",
      baseMainCommit: base,
      candidateCommit: candidate,
      reason: "fixture",
    },
  );
  assert.ok(state);
  const runId = store.beginCheckRun({
    taskId,
    name: "verification",
    location: "verification-vm",
    mode: "gate",
    point: "before-ai-review",
    commit: candidate,
  });
  corruptTaskStageName(store, taskId);
  assert.partialDeepStrictEqual(store.v2Task(taskId), {
    revision: state.revision,
    storedStage: "future-stage",
  });
  const before = store.listEvents({ subjectId: taskId, limit: 20 });
  const checkRun = () =>
    store.workflowRead((db) =>
      db.query("SELECT status FROM check_runs WHERE id = ?").get(runId),
    );

  store.interruptStaleConductorCheck(state, runId);
  assert.deepEqual(checkRun(), { status: "running" });
  assert.deepEqual(store.listEvents({ subjectId: taskId, limit: 20 }), before);

  store.interruptStaleConductorCheck(state, runId, true);
  assert.deepEqual(checkRun(), { status: "interrupted" });
});

test("a missing stage row preserves the v2 execution transition errors", () => {
  using f = orchestratorFixture("stage-record-missing-");
  const { store } = f;
  const [taskId] = registerTasks(store);
  store.workflowWrite((db) =>
    db
      .query(
        "CREATE TEMP TABLE task_stages AS SELECT * FROM main.task_stages WHERE task_id <> ?",
      )
      .run(taskId),
  );
  assert.equal(store.v2Task(taskId), null);
  for (const [mode, code] of [
    ["task", "invalid-transition"],
    ["observation", "workflow-v2"],
  ] as const)
    assert.throws(
      () =>
        store.createExecution({
          actor: "Executor",
          mode,
          requestedBy: { kind: "host" },
          taskId,
        }),
      { code },
    );
});
