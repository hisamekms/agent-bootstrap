import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { parseConfig } from "../src/config/layers.ts";
import { humanWaitReminderEvent } from "../src/local-orchestrator/human-wait-reminder.ts";
import {
  formatInboxItem,
  projectInbox,
  remindHumanWaits,
} from "../src/local-orchestrator/inbox.ts";
import type { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import {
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

function registerGoal(store: OrchestratorStore) {
  store.configureWorkflow("v2");
  const { goalId } = approve(store, store.proposeGoal(goalContent, operator));
  assert.ok(goalId);
  return goalId;
}

function registerTask(store: OrchestratorStore, goalId: string, title: string) {
  const task = store.proposeTask(
    {
      goalId,
      title,
      description: "",
      acceptance: ["Pass"],
      actor: "Executor",
      profile: "base",
      paths: ["src/a.ts"],
      budgets,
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

test("reminds once after twelve hours, including seen waits and across reopens", () => {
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
  let now = first + 12 * hour - 1;
  const clock = () => now;
  assert.equal(remindHumanWaits(source, 0, clock).size, 0);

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
    6,
  );
});

test("uses the configured threshold and starts over only for a new wait", () => {
  const threshold = parseConfig(
    { version: 1, humanWaitReminderMs: hour },
    "local",
  ).humanWaitReminderMs;
  assert.equal(threshold, hour);
  assert.throws(() =>
    parseConfig({ version: 1, humanWaitReminderMs: hour }, "user"),
  );
  assert.throws(() =>
    parseConfig({ version: 1, humanWaitReminderMs: -1 }, "local"),
  );
  using fixture = orchestratorFixture("human-wait-new-");
  const { store } = fixture;
  const goalId = registerGoal(store);
  const source = { store, target: fixture.root };
  const { taskId } = registerTask(store, goalId, "Task");
  const first = holdTask(store, taskId, "needs-scope");
  holdTask(store, taskId, "needs-scope", "hold-metadata-updated");
  let now = Date.parse(first.updatedAt) + hour - 1;
  const remind = () => remindHumanWaits(source, threshold, () => now);
  assert.equal(remind().size, 0);
  now++;
  assert.equal(remind().size, 1);
  holdTask(store, taskId, "needs-scope", "hold-metadata-updated");
  assert.equal(remind().size, 0);

  holdTask(store, taskId, null);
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
