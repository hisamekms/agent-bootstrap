import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { automaticRetryAttempt } from "../src/generated/domain/Workflow.ts";
import { MAX_REVISIONS } from "../src/integration-journal.ts";
import { stages, type Stage } from "../src/local-orchestrator/conductor.ts";
import { ContractError } from "../src/local-orchestrator/model.ts";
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
      task: store.v2Task(taskId)!,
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
