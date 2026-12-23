import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { parseConfig } from "../src/config/layers.ts";
import {
  answerExecutorQuestion,
  executorQuestion,
  saveExecutorQuestion,
} from "../src/local-orchestrator/executor-question.ts";
import {
  humanWaitReminderEvent,
  humanWaitDigestEvent,
  humanWaitSchedule,
  legacyHumanWaitReminderStages,
} from "../src/local-orchestrator/human-wait-reminder.ts";
import {
  collectHumanWaitDigest,
  countHumanWaits,
  createHumanWaitDigestPoll,
  formatInboxItem,
  projectInbox,
  remindHumanWaits,
} from "../src/local-orchestrator/inbox.ts";
import { goalBranch } from "../src/local-orchestrator/model.ts";
import { aiPending } from "../src/local-orchestrator/operator-attention.ts";
import { dispatchPolicy } from "../src/local-orchestrator/operator-api.ts";
import {
  operatorNow,
  projectOperatorInbox,
} from "../src/local-orchestrator/operator-read.ts";
import type { PlannerQuestionGrounding } from "../src/local-orchestrator/question-schema.ts";
import { classify } from "../src/operator-ui/push/notifier.ts";
import { createPreviewMethods } from "../spike/operator-ui/preview-fixtures.ts";
import type { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import {
  transitionV2Task,
  type RecoveryWait,
  type WorkflowAudit,
} from "../src/local-orchestrator/workflow-store.ts";
import {
  appendLegacyFixtureEvent,
  openTestStore,
  orchestratorFixture,
} from "./local-orchestrator-fixture.ts";

const hour = 60 * 60_000;
const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (filename: string) => {
    exec(sql: string): void;
    close(): void;
  };
};
const operator = { kind: "operator" } as const;
const budgets = { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 };
const goalContent = {
  title: "Goal の題名",
  description: "",
  acceptance: ["Pass"],
  scope: {
    paths: ["src/"],
    profiles: ["base"],
    actors: ["Executor"],
    maxTasks: 8,
    budgets,
  },
};

function approve(
  store: OrchestratorStore,
  { id, digest }: { id: string; digest: string },
) {
  return store.decide(id, {
    digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
}

function registerGoal(store: OrchestratorStore, goalBudgets = budgets) {
  store.configureWorkflow("v2");
  const { goalId } = approve(
    store,
    store.proposeGoal(
      { ...goalContent, scope: { ...goalContent.scope, budgets: goalBudgets } },
      operator,
    ),
  );
  assert.ok(goalId);
  return goalId;
}

function registerTask(
  store: OrchestratorStore,
  goalId: string,
  title: string,
  taskBudgets = budgets,
) {
  const task = store.proposeTask(
    {
      goalId,
      title,
      description: "",
      acceptance: ["Pass"],
      actor: "Executor",
      profile: "base",
      paths: ["src/a.ts"],
      budgets: taskBudgets,
      dependsOn: [],
    },
    { kind: "host" },
  );
  assert.equal(task.status, "registered");
  return task;
}

function holdTask(
  store: OrchestratorStore,
  taskId: string,
  code: string | null,
  reason = code ?? "operator-resume",
) {
  return store.transitionV2Task(taskId, store.v2Task(taskId)!.revision, {
    stage: "implement",
    reason,
    holdReason: code,
    baseMainCommit: "a".repeat(40),
  })!;
}

test("reminds once per stage, including seen waits and across reopens", () => {
  using fixture = orchestratorFixture("human-wait-");
  const { store } = fixture;
  const source = { store, target: fixture.root };
  const goalId = registerGoal(store);
  for (const code of [
    "executor-question",
    "host-check-required",
    "check-approval-required",
    "needs-scope",
    "authentication-failed",
  ]) {
    const task = registerTask(store, goalId, `Task の題名 ${code}`);
    holdTask(store, task.taskId, code);
  }
  store.workflowWrite((_db, audit) => {
    audit.append("goal.v2-held", "goal", goalId, {
      reason: "missing-goal-note",
    });
  });
  const original = projectInbox(source);
  assert.equal(original.length, 6);
  const first = Math.min(...original.map(({ at }) => Date.parse(at!)));
  const last = Math.max(...original.map(({ at }) => Date.parse(at!)));
  store.markInboxSeen(original.map(({ id }) => id));
  let now = first + hour - 1;
  const clock = () => now;
  assert.equal(remindHumanWaits(source, undefined, clock).size, 0);

  for (const hours of [1, 4]) {
    using restarted = openTestStore(fixture.filename);
    now = last + hours * hour;
    assert.equal(
      remindHumanWaits(source, undefined, clock).size,
      original.length,
    );
    assert.equal(
      remindHumanWaits({ ...source, store: restarted.store }, undefined, clock)
        .size,
      0,
    );
  }
  using restarted = openTestStore(fixture.filename);
  const reopened = { ...source, store: restarted.store };
  now = last + 12 * hour;
  const issued = remindHumanWaits(reopened, undefined, clock);
  assert.equal(issued.size, original.length);
  for (const item of projectInbox(reopened)) {
    assert.equal(item.state, "seen");
    assert.ok(item.reminder && issued.has(item.reminder.id));
    assert.match(
      formatInboxItem(item),
      /再通知（12 時間経過）.*Goal .*「Goal の題名」/,
    );
    if (item.subject.taskId)
      assert.match(
        item.reminder!.text,
        /Task .*「Task の題名 .*」.*\[[a-z-]+\]/,
      );
  }
  now += 12 * hour;
  using later = openTestStore(fixture.filename);
  assert.equal(
    remindHumanWaits({ ...source, store: later.store }, undefined, clock).size,
    0,
  );
  assert.equal(
    store.workflowRead(
      (db) =>
        db
          .query<{ count: number }>(
            "SELECT count(*) AS count FROM events WHERE kind = ?",
          )
          .get(humanWaitReminderEvent)!.count,
    ),
    18,
  );
});

test("a Task whose automatic repair failed counts as a human wait", () => {
  using fixture = orchestratorFixture("human-wait-repair-failed-");
  const { store } = fixture;
  const goalId = registerGoal(store);
  const { taskId } = registerTask(store, goalId, "Task");
  const held = holdTask(store, taskId, "repair-failed");
  const source = { store, target: fixture.root };
  const start = Date.parse(held.updatedAt);
  assert.equal(store.v2HoldOwnedByAi(taskId), true);
  assert.equal(countHumanWaits(source), 1);
  assert.deepEqual(
    collectHumanWaitDigest(source, "2026-12-21T09:00", start + 5 * hour),
    { count: 1, oldestHours: 5 },
  );
  for (const hours of [1, 4, 12]) {
    const issued = remindHumanWaits(
      source,
      undefined,
      () => start + hours * hour,
    );
    assert.equal(issued.size, 1);
    const [item] = projectInbox(source);
    assert.equal(item?.subject.taskId, taskId);
    assert.ok(item.reminder && issued.has(item.reminder.id));
  }
});

test("a Planner overturn pending hold does not start the next human wait", () => {
  using fixture = orchestratorFixture("human-wait-planner-overturn-");
  const { store } = fixture;
  const source = { store, target: fixture.root };
  const { taskId } = registerTask(store, registerGoal(store), "Task");
  const running = holdTask(store, taskId, null, "started");
  const pendingAt = new Date(Date.parse(running.updatedAt) - 2 * hour);
  store.workflowWrite((db) => {
    appendLegacyFixtureEvent(
      db,
      pendingAt.toISOString(),
      "task.stage-changed",
      "task",
      taskId,
      {
        to: "implement",
        hold: "planner-overturn-pending",
        reason: "planner-overturn-pending",
        revision: running.revision,
        stop: { kind: "human-only", code: "planner-overturn-pending" },
      },
    );
  });
  holdTask(store, taskId, null, "planner-overturned");
  const held = holdTask(store, taskId, "authentication-failed");
  const entry = store
    .listEvents({ subjectId: taskId, limit: 10 })
    .find(({ kind }) => kind === "task.stage-changed");
  assert.ok(entry);
  assert.partialDeepStrictEqual(entry.data, { revision: held.revision });
  const start = Date.parse(held.updatedAt);
  assert.equal(
    remindHumanWaits(source, undefined, () => start + hour - 1).size,
    0,
  );
  assert.equal(remindHumanWaits(source, undefined, () => start + hour).size, 1);
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: taskId, limit: 1 })[0]?.data,
    {
      since: held.updatedAt,
      waitId: `task-human-wait:${entry.id}`,
      thresholdMs: hour,
    },
  );
});

test("a Planner overturn starts a new reminder window when review is ready again", () => {
  using fixture = orchestratorFixture("human-wait-planner-overturn-review-");
  const { store } = fixture;
  const source = { store, target: fixture.root };
  const { taskId } = registerTask(store, registerGoal(store), "Task");
  const base = "a".repeat(40);

  function publishReview(head: string, at?: string) {
    store.workflowWrite((db, audit) => {
      const state = store.v2Task(taskId)!;
      const review = transitionV2Task(db, audit, taskId, state.revision, {
        stage: "human-review",
        reason: "review-pass",
        baseMainCommit: base,
        candidateCommit: head,
        prNumber: 1,
      })!;
      appendLegacyFixtureEvent(
        db,
        at ?? audit.at,
        "task.publish-ready",
        "task",
        taskId,
        {
          awaitingHuman: true,
          base,
          head,
          number: review.prNumber,
          journalAttempt: review.journalAttempt,
          checkVersion: review.checkDigest,
        },
      );
    });
    const published = store
      .listEvents({ subjectId: taskId, limit: 10 })
      .find(({ kind }) => kind === "task.publish-ready");
    assert.ok(published);
    assert.ok(
      projectInbox(source).some(
        ({ kind, subject }) =>
          kind === "task-v2-review" && subject.taskId === taskId,
      ),
    );
    return published;
  }

  const first = publishReview(
    "b".repeat(40),
    new Date(Date.now() - 2 * hour).toISOString(),
  );
  const remind = (at: number) => remindHumanWaits(source, [hour], () => at);
  assert.equal(remind(Date.parse(first.at) + hour).size, 1);
  store.workflowWrite((db, audit) => {
    const state = store.v2Task(taskId)!;
    audit.append("decision.planner-overturned", "task", taskId, {
      answerer: { kind: "human" },
    });
    transitionV2Task(db, audit, taskId, state.revision, {
      stage: "implement",
      reason: "planner-overturned",
      candidateCommit: null,
      journalAttempt: state.journalAttempt + 1,
    });
  });
  assert.ok(
    !projectInbox(source).some(({ kind }) => kind === "task-v2-review"),
  );

  const second = publishReview("c".repeat(40));
  const start = Date.parse(second.at);
  assert.equal(remind(start + hour - 1).size, 0);
  assert.equal(remind(start + hour).size, 1);
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: taskId, limit: 1 })[0]?.data,
    {
      since: second.at,
      waitId: `task-human-wait:${second.id}`,
      thresholdMs: hour,
    },
  );
});

test("the inbox excludes a pending Planner overturn when wait details fail", (t) => {
  using fixture = orchestratorFixture("human-wait-planner-overturn-fallback-");
  const { store } = fixture;
  const source = { store, target: fixture.root };
  const goalId = registerGoal(store);
  const pending = registerTask(store, goalId, "Planner correction");
  holdTask(store, pending.taskId, "planner-overturn-pending");
  const held = registerTask(store, goalId, "Human wait");
  holdTask(store, held.taskId, "authentication-failed");
  const warning = t.mock.method(console, "warn", () => {});
  t.mock.method(store, "v2CarriedReviewPending", () => {
    throw new Error("fixture wait details unavailable");
  });

  assert.deepEqual(
    projectInbox(source)
      .filter(({ kind }) => kind === "task-v2-held")
      .map(({ subject }) => subject.taskId),
    [held.taskId],
  );
  assert.equal(warning.mock.callCount(), 2);
});

test("a failed Investigator repair starts the human wait at handoff", () => {
  using fixture = orchestratorFixture("human-wait-investigator-failed-");
  const { store } = fixture;
  const source = { store, target: fixture.root };
  const { taskId } = registerTask(store, registerGoal(store), "Repair");
  const previous = store.v2Task(taskId)!.revision;
  const old = new Date(Date.now() - 5 * hour).toISOString();
  store.workflowWrite((db) => {
    appendLegacyFixtureEvent(db, old, "task.stage-changed", "task", taskId, {
      to: "implement",
      hold: "env-missing",
      revision: previous,
      stop: { kind: "human-only", diagnosable: true },
    });
    appendLegacyFixtureEvent(
      db,
      old,
      "task.investigator-started",
      "task",
      taskId,
      {
        revision: previous,
        attachment: false,
      },
    );
  });
  holdTask(store, taskId, "env-missing", "investigator-workplace-restart");
  const handedBack = holdTask(
    store,
    taskId,
    "repair-failed",
    "repair-action-failed",
  );
  const start = Date.parse(handedBack.updatedAt);
  assert.equal(
    projectInbox(source).find(({ kind }) => kind === "task-v2-held")?.subject
      .taskId,
    taskId,
  );
  assert.equal(
    remindHumanWaits(source, undefined, () => start + hour - 1).size,
    0,
  );
  assert.equal(remindHumanWaits(source, undefined, () => start + hour).size, 1);
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: taskId, limit: 1 })[0]?.data,
    {
      since: handedBack.updatedAt,
      thresholdMs: hour,
    },
  );
});

test("an old audit receipt counts as the final stage", () => {
  using fixture = orchestratorFixture("human-wait-legacy-");
  const { store } = fixture;
  const source = { store, target: fixture.root };
  store.proposeGoal(goalContent, operator);
  const item = projectInbox(source)[0]!;
  const start = Date.parse(item.at!);
  store.workflowWrite((_db, audit) => {
    audit.append(humanWaitReminderEvent, "project", "project", {
      waitId: item.id,
      waitedMs: 6 * hour,
    });
  });
  assert.equal(
    remindHumanWaits(source, undefined, () => start + 6 * hour).size,
    0,
  );
  assert.equal(
    remindHumanWaits(source, undefined, () => start + 12 * hour).size,
    0,
  );
});

test("the legacy reminder setting accepts non-negative milliseconds only in local config", () => {
  for (const ms of [0, 6 * hour]) {
    const config = { version: 1, humanWaitReminderMs: ms };
    assert.equal(parseConfig(config, "local").humanWaitReminderMs, ms);
    assert.throws(() => parseConfig(config, "user"));
  }
  assert.throws(() =>
    parseConfig({ version: 1, humanWaitReminderMs: -1 }, "local"),
  );
});

test("the legacy reminder setting derives three stages or uses the defaults", () => {
  const minute = 60_000;
  for (const [ms, stages] of [
    [undefined, undefined],
    [0, undefined],
    [6 * hour, [hour, 4 * hour, 6 * hour]],
    [hour, [20 * minute, 40 * minute, hour]],
    [1, [1, 2, 3]],
  ] as const)
    assert.deepEqual(legacyHumanWaitReminderStages(ms), stages);
});

test("uses the configured threshold and starts over only for a new wait", () => {
  const stages = [hour, 2 * hour, 3 * hour];
  const config = parseConfig(
    {
      version: 1,
      humanWaitReminderStagesMs: stages,
      humanWaitDigestTimes: ["08:15", "20:30"],
    },
    "local",
  );
  assert.deepEqual(config.humanWaitReminderStagesMs, stages);
  assert.deepEqual(config.humanWaitDigestTimes, ["08:15", "20:30"]);
  assert.deepEqual(
    parseConfig({ version: 1, humanWaitDigestTimes: [] }, "local")
      .humanWaitDigestTimes,
    [],
  );
  for (const invalid of [
    { humanWaitReminderStagesMs: [hour] },
    { humanWaitReminderStagesMs: [hour, hour, 3 * hour] },
    { humanWaitDigestTimes: ["24:00"] },
    { humanWaitDigestTimes: ["08:15", "08:15"] },
    { humanWaitDigestTimes: Array.from({ length: 9 }, (_, i) => `0${i}:00`) },
  ])
    assert.throws(() => parseConfig({ version: 1, ...invalid }, "local"));
  assert.throws(() =>
    parseConfig({ version: 1, humanWaitReminderStagesMs: stages }, "user"),
  );
  assert.throws(() =>
    parseConfig({ version: 1, humanWaitDigestTimes: [] }, "user"),
  );
  using fixture = orchestratorFixture("human-wait-new-");
  const { store } = fixture;
  const goalId = registerGoal(store);
  const source = { store, target: fixture.root };
  const { taskId } = registerTask(store, goalId, "Task");
  const first = holdTask(store, taskId, "needs-scope");
  holdTask(store, taskId, "needs-scope", "hold-metadata-updated");
  let now = Date.parse(first.updatedAt) + hour - 1;
  const remind = () =>
    remindHumanWaits(source, config.humanWaitReminderStagesMs, () => now);
  assert.equal(remind().size, 0);
  now++;
  assert.equal(remind().size, 1);
  holdTask(store, taskId, "needs-scope", "hold-metadata-updated");
  assert.equal(remind().size, 0);

  store.resumeV2Task(taskId, store.v2Task(taskId)!.revision, "operator-ui");
  assert.equal(
    projectInbox(source).some(({ reminder }) => reminder),
    false,
  );
  const next = holdTask(store, taskId, "needs-scope");
  now = Date.parse(next.updatedAt) + hour - 1;
  assert.equal(remind().size, 0);
  now++;
  assert.equal(remind().size, 1);
});

test("skips answered proposals and released holds even after their deadlines", () => {
  using fixture = orchestratorFixture("human-wait-answered-");
  const { store } = fixture;
  const goalId = registerGoal(store);
  const source = { store, target: fixture.root };
  const { taskId } = registerTask(store, goalId, "Task");
  const held = holdTask(store, taskId, "executor-question");
  const proposal = store.proposeGoal(
    { ...goalContent, title: "別の Goal" },
    operator,
  );
  assert.equal(projectInbox(source).length, 2);
  assert.equal(
    remindHumanWaits(
      source,
      undefined,
      () => Date.parse(held.updatedAt) + 2 * hour,
    ).size,
    2,
  );
  approve(store, proposal);
  holdTask(store, taskId, null);
  assert.equal(
    remindHumanWaits(
      source,
      undefined,
      () => Date.parse(held.updatedAt) + 13 * hour,
    ).size,
    0,
  );
});

test("a busy reminder write leaves the store usable and is retried once", () => {
  using fixture = orchestratorFixture("human-wait-busy-");
  const { store } = fixture;
  const goalId = registerGoal(store);
  const { taskId } = registerTask(store, goalId, "Task");
  const held = holdTask(store, taskId, "needs-scope");
  const source = { store, target: fixture.root };
  const remind = () =>
    remindHumanWaits(
      source,
      undefined,
      () => Date.parse(held.updatedAt) + 12 * hour,
    );

  const concurrent = new Database(fixture.filename);
  try {
    concurrent.exec("BEGIN IMMEDIATE");
    try {
      assert.throws(remind, { code: "write-failed" });
    } finally {
      concurrent.exec("ROLLBACK");
    }
  } finally {
    concurrent.close();
  }
  assert.equal(
    projectInbox(source).some(({ reminder }) => reminder),
    false,
  );
  assert.ok(
    approve(
      store,
      store.proposeGoal({ ...goalContent, title: "次の Goal" }, operator),
    ).goalId,
  );
  const issued = remind();
  assert.equal(issued.size, 1);
  const item = projectInbox(source).find(
    ({ subject }) => subject.taskId === taskId,
  );
  assert.ok(item?.reminder && issued.has(item.reminder.id));
  assert.equal(remind().size, 0);
});

test("a rejected reminder audit rolls back without disabling ordinary writes", () => {
  using fixture = orchestratorFixture("human-wait-audit-");
  const { store } = fixture;
  const goalId = registerGoal(store);
  const { taskId } = registerTask(store, goalId, "Task");
  const held = holdTask(store, taskId, "needs-scope");
  const source = { store, target: fixture.root };
  const remind = () =>
    remindHumanWaits(
      source,
      undefined,
      () => Date.parse(held.updatedAt) + 12 * hour,
    );
  const concurrent = new Database(fixture.filename);
  try {
    concurrent.exec(`CREATE TRIGGER reject_reminder BEFORE INSERT ON events
      WHEN NEW.kind = '${humanWaitReminderEvent}'
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
    assert.throws(remind, { code: "write-failed" });
    assert.equal(
      projectInbox(source).some(({ reminder }) => reminder),
      false,
    );
    assert.ok(
      approve(
        store,
        store.proposeGoal({ ...goalContent, title: "次の Goal" }, operator),
      ).goalId,
    );
    concurrent.exec("DROP TRIGGER reject_reminder");
    assert.equal(remind().size, 1);
    assert.equal(remind().size, 0);
  } finally {
    concurrent.close();
  }
});

test("a human answer committed while reading the inbox invalidates the reminder observation", () => {
  using fixture = orchestratorFixture("human-wait-stale-");
  using concurrent = openTestStore(fixture.filename);
  const { store } = fixture;
  const proposal = store.proposeGoal(goalContent, operator);
  const at = Date.parse(projectInbox({ store, target: fixture.root })[0]!.at!);
  let admissions = 0;
  const source = {
    store,
    target: fixture.root,
    workplaceAdmission: () => {
      if (++admissions === 1) approve(concurrent.store, proposal);
      return [];
    },
  };
  assert.equal(
    remindHumanWaits(source, undefined, () => at + 12 * hour).size,
    0,
  );
  assert.equal(admissions, 1);
  assert.equal(
    store
      .listEvents({ limit: 20 })
      .some(({ kind }) => kind === humanWaitReminderEvent),
    false,
  );
});

test("a recovery hold is excluded and downtime produces only the highest stage", () => {
  using fixture = orchestratorFixture("human-wait-downtime-");
  const { store } = fixture;
  const source = { store, target: fixture.root };
  const goalId = registerGoal(store);
  const recovery = registerTask(store, goalId, "Recovery");
  const now = Date.now();
  store.transitionV2Task(recovery.taskId, 0, {
    stage: "plan",
    holdReason: "rate-limited",
    reason: "rate-limited",
    recoveryWait: {
      startedAtMs: now,
      stop: {
        kind: "recoverable",
        code: "rate-limited",
        deadlineMs: now + hour,
        condition: {
          kind: "time",
          retryAtMs: now + 1000,
          hostResponseId: "fixture",
        },
      },
    },
  });
  store.workflowWrite((_db, audit) =>
    audit.append("goal.v2-held", "goal", goalId, { reason: "usage-limit" }),
  );

  const task = registerTask(store, goalId, "Human decision");
  const held = holdTask(store, task.taskId, "needs-scope");
  const clock = () => Date.parse(held.updatedAt) + 20 * hour;
  assert.equal(countHumanWaits(source), 1);
  assert.equal(
    projectOperatorInbox(source).filter((item) => classify(item) === "decision")
      .length,
    1,
  );
  assert.equal(operatorNow(source).yourTurn.count, 1);
  assert.equal(remindHumanWaits(source, undefined, clock).size, 1);
  assert.equal(remindHumanWaits(source, undefined, clock).size, 0);
  const [receipt] = store
    .listEvents({ limit: 20 })
    .filter(({ kind }) => kind === humanWaitReminderEvent);
  assert.equal(receipt?.subjectId, task.taskId);
  assert.partialDeepStrictEqual(receipt?.data, { thresholdMs: 12 * hour });
  assert.ok(
    !projectInbox(source).find(
      ({ subject }) => subject.taskId === recovery.taskId,
    )?.reminder,
  );
});

test("Tasks held without usable recovery waits stay visible and start human reminders", () => {
  using fixture = orchestratorFixture("human-wait-recovery-");
  const { store } = fixture;
  const source = { store, target: fixture.root };
  const goalId = registerGoal(store);
  const now = Date.now();
  const holds = [
    "usage-limit",
    "rate-limit",
    "rate-limited",
    "host-network-outage",
    "transient-stage-retry",
  ];
  const taskIds = holds.map((code) => {
    const { taskId } = registerTask(store, goalId, code);
    store.transitionV2Task(taskId, 0, {
      stage: "plan",
      holdReason: code,
      reason: code,
      ...(code === "rate-limited" && {
        // An old stop classification by itself is not a scheduled wait.
        stop: {
          kind: "recoverable",
          code,
          deadlineMs: now + hour,
          condition: {
            kind: "time",
            retryAtMs: now + 1000,
            hostResponseId: "fixture",
          },
        },
      }),
      ...(code === "host-network-outage" && {
        recoveryWait: { startedAtMs: now } as RecoveryWait,
      }),
    });
    return taskId;
  });

  assert.deepEqual(store.waitingV2Tasks(), []);
  assert.equal(countHumanWaits(source), holds.length);
  assert.equal(operatorNow(source).yourTurn.count, holds.length);
  assert.equal(
    remindHumanWaits(source, undefined, () => now + 2 * hour).size,
    holds.length,
  );
  for (const taskId of taskIds) {
    const events = store.listEvents({ subjectId: taskId, limit: 10 });
    const entry = events.find(({ kind }) => kind === "task.stage-changed");
    const receipt = events.find(({ kind }) => kind === humanWaitReminderEvent);
    assert.ok(entry);
    assert.partialDeepStrictEqual(receipt?.data, {
      since: entry.at,
      waitId: `task-human-wait:${entry.id}`,
    });
  }
});

for (const legacyAfterHandoff of [false, true]) {
  test(`a delegated integration uses the human handoff and ignores earlier receipts (${legacyAfterHandoff ? "with" : "without"} a legacy receipt after handoff)`, () => {
    using fixture = orchestratorFixture("human-wait-agent-");
    const { store } = fixture;
    const source = { store, target: fixture.root };
    const host = { kind: "host" } as const;
    store.configureWorkflow("v1");
    const { goalId } = approve(store, store.proposeGoal(goalContent, operator));
    assert.ok(goalId);
    const pin = {
      base: "a".repeat(40),
      candidate: "b".repeat(40),
      digest: "c".repeat(64),
    };
    store.recordGoalCommit(goalId, pin.base, "base");
    store.setProjectDefaults({ integration: "agent" }, operator);
    const { taskId } = registerTask(store, goalId, "Delegated integration");
    assert.ok(store.claimTask(taskId));
    const verification = store.createExecution({
      actor: "Reviewer",
      mode: "verification",
      requestedBy: host,
      taskId,
    });
    store.startExecution(verification.id);
    store.finishExecution(verification.id, "succeeded", { pin });
    const review = store.createExecution({
      actor: "Reviewer",
      mode: "review",
      requestedBy: host,
      taskId,
    });
    store.startExecution(review.id);
    store.finishExecution(review.id, "succeeded", { review: "pass", pin });
    const proposal = store.proposeIntegration(
      {
        ...pin,
        taskId,
        goalId,
        branch: goalBranch(goalId),
        changedPaths: ["src/a.ts"],
        review: { result: "pass" },
        verified: true,
        symlinks: [],
      },
      review.id,
    );
    const legacyWaitId = projectInbox(source).find(
      ({ subject }) => subject.proposalId === proposal.id,
    )!.id;
    const legacyReceipt = () =>
      store.workflowWrite((_db, audit) =>
        audit.append(humanWaitReminderEvent, "task", taskId, {
          waitId: legacyWaitId,
          waitedMs: 12 * hour,
        }),
      );
    let finishedAt = 0;
    for (const attempt of [1, 2]) {
      const execution = store.createExecution({
        actor: "Reviewer",
        mode: "approval",
        requestedBy: host,
        goalId,
        taskId,
        approvalProposalId: proposal.id,
      });
      store.startExecution(execution.id);
      const item = projectOperatorInbox(source).find(
        ({ subject }) => subject.proposalId === proposal.id,
      );
      assert.ok(item && aiPending(item));
      assert.equal(countHumanWaits(source), 0, `attempt ${attempt}`);
      assert.equal(
        remindHumanWaits(source, undefined, () => Date.now() + 12 * hour).size,
        0,
      );
      if (attempt === 2) legacyReceipt();
      store.finishExecution(execution.id, "failed", {
        code: "contract-violation",
      });
      finishedAt = Date.parse(store.getExecution(execution.id)!.finishedAt!);
    }
    if (legacyAfterHandoff) legacyReceipt();
    assert.equal(countHumanWaits(source), 1);
    assert.equal(
      remindHumanWaits(source, undefined, () => finishedAt + hour - 1).size,
      0,
    );
    assert.equal(
      remindHumanWaits(source, undefined, () => finishedAt + hour).size,
      legacyAfterHandoff ? 0 : 1,
    );
  });
}

test("invalid local reminder settings warn and fall back to the default schedule", (t) => {
  using fixture = orchestratorFixture("human-wait-config-fallback-");
  const source = { store: fixture.store, target: fixture.root };
  fixture.store.proposeGoal(goalContent, operator);
  const start = Date.parse(projectInbox(source)[0]!.at!);
  let config = '{"version":1,';
  const warning = t.mock.method(console, "warn", () => {});
  const readStages = humanWaitSchedule(
    () => parseConfig(JSON.parse(config), "local").humanWaitReminderStagesMs,
    "local.json read failed",
  );
  assert.equal(
    remindHumanWaits(source, readStages(), () => start + hour - 1).size,
    0,
  );
  assert.equal(
    remindHumanWaits(source, readStages(), () => start + hour).size,
    1,
  );
  assert.equal(warning.mock.callCount(), 1);
  config = JSON.stringify({
    version: 1,
    humanWaitReminderStagesMs: [hour, 2 * hour, 3 * hour],
  });
  assert.equal(
    remindHumanWaits(source, readStages(), () => start + 2 * hour).size,
    1,
  );
  assert.equal(warning.mock.callCount(), 1);
});

test("preview badge, home, push classification and digest use the same decision count", () => {
  using fixture = orchestratorFixture("human-wait-preview-");
  const preview = createPreviewMethods(
    () => {},
    () => {},
    true,
  );
  const previewRows = preview["inbox.list"]({});
  const sample = {
    ...previewRows[0]!,
    subject: {},
    state: "open",
    weight: "action",
    at: null,
  } as const;
  const rows: typeof previewRows = [
    ...previewRows,
    { ...sample, id: "workplace-update:unknown", kind: "workplace-update" },
    { ...sample, id: "usage-limit", kind: "task-v2-held", recoveryWait: true },
    { ...sample, id: "auth-renewal", kind: "auth-renewal" },
  ];
  preview["inbox.list"] = () => [...rows];
  const source = {
    store: fixture.store,
    target: fixture.root,
    // Carry over each preview answer without looking it up in the empty test store.
    workplaceUpdates: () =>
      rows.map(
        ({ subject: { proposalId: _proposalId, ...subject }, ...item }) => ({
          ...item,
          subject,
        }),
      ),
  };
  const count = preview["inbox.humanWaitCount"]({}).count;
  assert.ok(count > 0 && count < rows.length);
  assert.equal(preview["workplace.now"]({}).yourTurn.count, count);
  assert.equal(
    rows.filter((item) => classify(item) === "decision").length,
    count,
  );
  assert.equal(countHumanWaits(source), count);
  assert.equal(
    collectHumanWaitDigest(source, "2026-12-21T09:00", Date.now())?.count,
    count,
  );
});

test("invalid digest settings warn and fall back to the default slots", (t) => {
  using fixture = orchestratorFixture("human-wait-digest-config-");
  const source = {
    store: fixture.store,
    target: fixture.root,
    secretTests: () => [
      { variable: "FIXTURE_KEY", version: "1", passed: false },
    ],
  };
  const warning = t.mock.method(console, "warn", () => {});
  let config = '{"version":1,';
  let at = new Date(2026, 11, 21, 9).getTime();
  const poll = createHumanWaitDigestPoll(
    source,
    () => parseConfig(JSON.parse(config), "local").humanWaitDigestTimes,
    () => at,
  );
  assert.deepEqual(poll(), { count: 1, expiresAt: at + 12 * hour });
  at += 60_000;
  assert.equal(poll(), undefined);
  assert.equal(warning.mock.callCount(), 1);
  config = JSON.stringify({ version: 1, humanWaitDigestTimes: ["10:30"] });
  at = new Date(2026, 11, 21, 10, 30).getTime();
  assert.deepEqual(poll(), { count: 1, expiresAt: at + 24 * hour });
  assert.equal(warning.mock.callCount(), 1);
});

test("the digest counts Planner answers and later human overturns by audit window", async () => {
  using fixture = orchestratorFixture("planner-answer-digest-");
  const { store } = fixture;
  const source = { store, target: fixture.root };
  const correctionBudgets = { ...budgets, maxRetries: 2 };
  const goalId = registerGoal(store, correctionBudgets);
  const at = (hours: number) => new Date(2026, 11, 21, hours);
  const answer = (
    time: Date,
    basis: PlannerQuestionGrounding["basis"],
    writer = "planner",
  ) => {
    const { taskId } = registerTask(
      store,
      goalId,
      `Question about ${basis}`,
      correctionBudgets,
    );
    const state = holdTask(store, taskId, null, "started");
    store.workflowWrite((db) => {
      const audit: WorkflowAudit = {
        at: time.toISOString(),
        append(kind, subjectKind, subjectId, data) {
          appendLegacyFixtureEvent(
            db,
            audit.at,
            kind,
            subjectKind,
            subjectId,
            data,
          );
          return db
            .query<{ id: string }>(
              "SELECT id FROM events WHERE rowid = last_insert_rowid()",
            )
            .get()!.id;
        },
      };
      saveExecutorQuestion(
        db,
        audit,
        state,
        {
          kind: "specification",
          target: basis,
          evidence: "The fixture describes this behavior.",
          text: "Which behavior is specified?",
        },
        "executor-fixture",
      );
      const question = executorQuestion(db, state);
      assert.ok(question);
      const result = answerExecutorQuestion(
        db,
        audit,
        state,
        question,
        "Follow the existing fixture.",
        writer === "human"
          ? { writer, origin: "operator-ui" }
          : {
              writer: "planner",
              executionId: "planner-fixture",
              grounding: { basis, citations: ["src/a.ts:1"] },
            },
      );
      assert.ok(result.ok, JSON.stringify(result));
    });
    const event = store
      .listEvents({ subjectId: taskId, limit: 10 })
      .find(({ kind }) => kind === "task.question-answered");
    assert.ok(event);
    return {
      taskRef: store.getTask(taskId)!.ref,
      answerEventId: event.id,
      expectedRevision: store.v2Task(taskId)!.revision,
    };
  };
  const overturn = async (entry: ReturnType<typeof answer>) =>
    assert.deepEqual(
      await dispatchPolicy(store, "decision.overturnPlannerAnswer", {
        ...entry,
        text: "Use the corrected specification.",
      }),
      { result: { delivery: "revision" } },
    );
  const route = async (
    basis: PlannerQuestionGrounding["basis"],
    askHuman: boolean,
  ) =>
    assert.deepEqual(
      await dispatchPolicy(store, "settings.setPlannerQuestionRouting", {
        basis,
        askHuman,
      }),
      { result: { ok: true } },
    );

  answer(at(-4), "repo-doc");
  const earlier = answer(at(8), "existing-behavior");
  let now = at(9).getTime();
  const poll = createHumanWaitDigestPoll(source, undefined, () => now);
  assert.deepEqual(poll(), {
    count: 0,
    expiresAt: at(21).getTime(),
    plannerAnswers: [
      {
        basis: "existing-behavior",
        answered: 1,
        overturned: 0,
        askHuman: false,
      },
    ],
  });
  const revised = answer(at(10), "acceptance-criteria");
  answer(at(11), "acceptance-criteria");
  answer(at(12), "implementation-means");
  answer(at(13), "goal-note", "human");
  await overturn(revised);
  await overturn(earlier);
  await route("repo-doc", true);
  await route("acceptance-criteria", true);
  await route("existing-behavior", true);
  await route("existing-behavior", false);
  now = at(21).getTime();
  const expected = [
    { basis: "existing-behavior", answered: 0, overturned: 1, askHuman: false },
    {
      basis: "acceptance-criteria",
      answered: 2,
      overturned: 1,
      askHuman: true,
    },
    {
      basis: "implementation-means",
      answered: 1,
      overturned: 0,
      askHuman: false,
    },
  ];
  using reopened = openTestStore(fixture.filename);
  const restored = { ...source, store: reopened.store };
  const afterRestart = createHumanWaitDigestPoll(
    restored,
    undefined,
    () => now,
  );
  assert.deepEqual(afterRestart(), {
    count: 0,
    expiresAt: at(33).getTime(),
    plannerAnswers: expected,
  });
  const receipt = store.listEvents({ subjectId: "project", limit: 1 })[0];
  assert.equal(receipt?.kind, humanWaitDigestEvent);
  assert.deepEqual(receipt?.data, {
    slot: "2026-12-21T21:00",
    count: 0,
    plannerAnswers: expected,
  });
  assert.equal(
    collectHumanWaitDigest(source, "2026-12-21T21:00", now),
    undefined,
  );
  now = at(33).getTime();
  assert.equal(afterRestart(), undefined);
});

test("a digest can catch up across midnight through three hours after its slot", () => {
  using fixture = orchestratorFixture("human-wait-digest-midnight-");
  const source = {
    store: fixture.store,
    target: fixture.root,
    secretTests: () => [
      { variable: "FIXTURE_KEY", version: "1", passed: false },
    ],
  };
  let at = new Date(2026, 11, 22, 2, 30, 0, 1).getTime();
  const times = () => ["23:30", "12:00"];
  assert.equal(createHumanWaitDigestPoll(source, times, () => at)(), undefined);
  at -= 1;
  assert.deepEqual(createHumanWaitDigestPoll(source, times, () => at)(), {
    count: 1,
    expiresAt: new Date(2026, 11, 22, 12).getTime(),
  });
  using reopened = openTestStore(fixture.filename);
  assert.equal(
    createHumanWaitDigestPoll(
      { ...source, store: reopened.store },
      times,
      () => at,
    )(),
    undefined,
  );
});
