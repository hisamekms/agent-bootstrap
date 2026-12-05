import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import {
  readOperatorGoal,
  screenOperatorReadReply,
} from "../src/local-orchestrator/operator-api.ts";
import { failureReason } from "../src/local-orchestrator/operator-attention.ts";
import {
  goalTimeline,
  readOperatorRecentGoalEvents,
} from "../src/local-orchestrator/operator-read.ts";
import type {
  GoalTimelineEvent,
  OrchestratorStore,
} from "../src/local-orchestrator/store.ts";
import { validGoalRecords } from "../src/operator-ui/web/protocol.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (filename: string) => {
    query(sql: string): { run(...params: (string | number)[]): unknown };
    close(): void;
  };
};

const budgets = { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 };
const goalContent = {
  title: "Goal fixture",
  description: "Goal description",
  acceptance: ["Pass"],
  scope: {
    paths: ["src/x/"],
    profiles: ["base"],
    actors: ["Executor"],
    maxTasks: 8,
    budgets,
  },
};

function registerGoal(store: OrchestratorStore) {
  const proposal = store.proposeGoal(goalContent, { kind: "operator" });
  const { goalId, ref } = store.decide(proposal.id, {
    decision: "approve",
    answerer: { kind: "human" },
    digest: proposal.digest,
  });
  assert.ok(goalId && ref);
  return { goalId, ref };
}

function registerTask(store: OrchestratorStore, goalId: string) {
  const proposal = store.proposeTask(
    {
      goalId,
      title: "Task fixture",
      description: "",
      acceptance: ["Pass"],
      actor: "Executor",
      profile: "base",
      paths: ["src/x/a.ts"],
      dependsOn: [],
      budgets,
    },
    { kind: "host" },
  );
  if (proposal.status === "registered")
    return { taskId: proposal.taskId, ref: proposal.ref };
  const { taskId, ref } = store.decide(proposal.id, {
    decision: "approve",
    answerer: { kind: "human" },
    digest: proposal.digest,
  });
  assert.ok(taskId && ref);
  return { taskId, ref };
}

const clock = (position: number) => new Date(position * 1000).toISOString();

function event(
  position: number,
  kind: string,
  data: GoalTimelineEvent["data"] = {},
  taskRef?: string,
  replacementRef?: string,
): GoalTimelineEvent {
  return {
    id: String(position),
    position,
    at: clock(position),
    kind,
    data,
    ...(taskRef && { taskRef }),
    ...(replacementRef && { replacementRef }),
  };
}

test("Goal milestones link Tasks, collapse waits and exclude internal steps", () => {
  const task = "G20-2";
  const status = (position: number, state: string, code?: string) =>
    event(position, "task.status", { status: state, code }, task);
  const events = [
    event(1, "goal.proposed"),
    event(2, "proposal.decided", { decision: "approve" }),
    event(3, "goal.decomposition-finished", {
      status: "succeeded",
      taskCount: 3,
    }),
    event(4, "task.registered", {}, task),
    status(5, "running"),
    event(6, "execution.started", { model: "MODEL TEXT" }, task),
    event(7, "environment.package-diff", { diff: "MODEL TEXT" }, task),
    status(8, "awaiting-integration"),
    event(9, "concierge.task-failure-signal", {}, task),
    status(10, "awaiting-integration"),
    status(11, "failed", "no-changes"),
    event(
      12,
      "task.retried",
      { origin: { kind: "actor", authorization: "grant" } },
      task,
    ),
    status(13, "registered"),
    status(14, "running"),
    event(
      15,
      "host-check.finished",
      { name: "build\u202e", exitStatus: 1 },
      task,
    ),
    event(16, "host-check.passed", {}, task),
    event(17, "task.integrated", {}, task),
    status(18, "succeeded"),
    event(19, "task.superseded", {}, task, "G20-21"),
    event(20, "task.withdrawn", {}, "G20-3"),
    event(21, "publish.pr-opened", { prNumber: 12 }),
    event(22, "publish.auto-merge-set", { method: "squash" }),
    event(23, "publish.pr-merged", { prNumber: 12 }),
  ];
  const record = goalTimeline({
    events: events.toReversed(),
    reasons: new Map([["grant", "Try it again."]]),
  });
  assert.deepEqual(
    record.entries.map(({ at }) => at),
    [23, 22, 21, 20, 19, 18, 17, 16, 15, 12, 11, 10, 5, 4, 3, 2, 1].map(clock),
  );
  assert.deepEqual(
    record.entries.slice(0, 3).map(({ text, tone }) => [text, tone]),
    [
      ["PR #12 がマージされた", "success"],
      ["自動マージを有効にした", "neutral"],
      ["PR #12 を作った", "neutral"],
    ],
  );
  assert.equal(record.entries[4]?.text, "G20-2 を G20-21 に置き換えた");
  assert.match(record.entries[8]!.text, /build\\u202e/);
  assert.equal(record.entries[8]?.tone, "failed");
  assert.deepEqual(record.entries[9], {
    at: clock(12),
    text: "Concierge が G20-2 をやり直した",
    tone: "concierge",
    taskRef: task,
    reason: "Try it again.",
  });
  assert.equal(record.entries[10]?.note, failureReason("no-changes"));
  assert.ok(
    record.entries.some(({ text }) => text === "計画を立てた（Task 3 件）"),
  );
  assert.ok(validGoalRecords("goal.get", { ref: "G20", record }));
});

test("Goal milestones distinguish a Task start from integration and host-check waits", () => {
  const events = [
    ["running", "integration-in-progress"],
    ["running", "integration-uncertain"],
    ["awaiting-integration", "verification-diff-unavailable"],
    ["awaiting-host-check", "host-check-approved-pending-run"],
  ].map(([status, code], i) =>
    event(i + 1, "task.status", { status, code }, "G1-1"),
  );
  assert.deepEqual(
    goalTimeline({ events }).entries.map(({ text, tone }) => [text, tone]),
    [
      ["G1-1 がホスト検査の実行待ちになった", "waiting"],
      ["G1-1 が検証の差分待ちになった", "waiting"],
    ],
  );
});

test("the Goal record shows a PR recovered after it already merged", () => {
  const { entries } = goalTimeline({
    events: [
      event(1, "publish.pr-opened", {
        recovered: true,
        record: { pr: { number: 12, state: "merged" } },
      }),
    ],
  });
  assert.deepEqual(entries, [
    {
      at: clock(1),
      text: "PR #12 がマージされた",
      tone: "success",
    },
  ]);
});

test("Goal record keeps the newest 60 entries and carries the store omission flag", () => {
  const events = Array.from({ length: 61 }, (_, i) =>
    event(i + 1, "task.status", { status: "succeeded" }, "G1-1"),
  );
  const capped = goalTimeline({ events });
  assert.equal(capped.earlierEventsOmitted, true);
  assert.deepEqual(
    capped.entries.map(({ at }) => at),
    events
      .slice(1)
      .reverse()
      .map(({ at }) => at),
  );
  assert.deepEqual(goalTimeline({ events: [], earlierEventsOmitted: true }), {
    entries: [],
    earlierEventsOmitted: true,
  });
});

test("Goal store bounds milestones, attaches plans and keeps Goal histories separate", () => {
  using fixture = orchestratorFixture("lo-goal-timeline-");
  const { store } = fixture;
  const a = registerGoal(store);
  const b = registerGoal(store);
  const firstPlan = store.enqueueGoalDecomposition(a.goalId);
  assert.ok(firstPlan);
  store.startExecution(firstPlan);
  store.finishExecution(firstPlan, "failed", {});
  store.retryGoalDecomposition(a.goalId);
  const plan = store.enqueueGoalDecomposition(a.goalId);
  assert.ok(plan);
  store.startExecution(plan);
  store.finishExecution(plan, "succeeded", {
    proposals: [{ id: randomUUID() }],
  });
  const aTask = registerTask(store, a.goalId);
  const bTask = registerTask(store, b.goalId);
  assert.ok(store.claimTask(aTask.taskId));
  store.failTask(aTask.taskId, "no-changes");
  store.recordGoalPublish(b.goalId, "publish.pr-opened", null, {
    prNumber: 12,
  });

  // Simulate the publish journal from an automatic merge and a later observation.
  const db = new Database(fixture.filename);
  try {
    const append = db.query(
      "INSERT INTO events (id, at, kind, subject_kind, subject_id, data) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const audit = (
      position: number,
      kind: string,
      subject: string,
      id: string,
      data: unknown,
    ) =>
      append.run(
        randomUUID(),
        clock(position),
        kind,
        subject,
        id,
        JSON.stringify(data),
      );
    for (const position of [1, 2])
      audit(position, "publish.polled", "goal", b.goalId, {
        record: { pr: { number: 12, state: "merged" } },
      });
    audit(3, "task.scope-requested", "task", bTask.taskId, {
      reason: "model text",
    });
    audit(4, "task.status", "task", bTask.taskId, {
      status: "awaiting-host-check",
    });

    const history = store.goalTimelineEvents(a.ref);
    assert.equal(history.earlierEventsOmitted, false);
    assert.deepEqual(
      new Set(history.events.flatMap(({ taskRef }) => taskRef ?? [])),
      new Set([aTask.ref]),
    );
    assert.ok(!history.events.some(({ kind }) => kind.startsWith("publish.")));
    assert.ok(history.events.some(({ kind }) => kind === "proposal.decided"));
    assert.ok(
      history.events.some(
        ({ kind, data }) =>
          kind === "goal.decomposition-finished" && data.status === "failed",
      ),
    );

    assert.ok(
      history.events.some(
        ({ kind, data }) =>
          kind === "goal.decomposition-finished" && data.taskCount === 1,
      ),
    );
    assert.ok(
      !history.events.some(({ kind }) => kind.startsWith("execution.")),
    );
    assert.ok(
      history.events.every(
        ({ position }, i) =>
          i === 0 || position < history.events[i - 1]!.position,
      ),
    );
    assert.deepEqual(
      store
        .recentGoalEvents(2)
        .map(({ kind, goalRef, taskRef }) => [kind, goalRef, taskRef]),
      [
        ["task.status", b.ref, bTask.ref],
        ["task.scope-requested", b.ref, bTask.ref],
      ],
    );
    const recent = readOperatorRecentGoalEvents(store);
    assert.ok(validGoalRecords("goal.recent", recent));
    assert.equal(
      recent.entries.filter(
        ({ text }) => text === "G2 で PR #12 がマージされた",
      ).length,
      1,
    );
    assert.ok(!JSON.stringify(recent).includes("model text"));
    assert.ok(
      recent.entries.some(
        ({ goalRef, tone }) => goalRef === a.ref && tone === "failed",
      ),
    );
    db.query("UPDATE goals SET status = 'cancelled' WHERE id = ?").run(
      b.goalId,
    );
    assert.ok(
      store.recentGoalEvents(10).every(({ goalRef }) => goalRef === a.ref),
    );

    for (let i = 0; i < 205; i++)
      audit(i + 5, "task.status", "task", aTask.taskId, {
        status: "awaiting-integration",
      });
    const bounded = store.goalTimelineEvents(a.ref);
    assert.equal(bounded.events.filter(({ taskRef }) => taskRef).length, 200);
    assert.equal(bounded.earlierEventsOmitted, true);
    const projected = goalTimeline(bounded);
    assert.equal(projected.earlierEventsOmitted, true);
    assert.equal(
      projected.entries.filter(({ tone }) => tone === "waiting").length,
      1,
    );
  } finally {
    db.close();
  }
});

test("Goal detail screens the executed Concierge authorization and withholds reasons on a reply match", async () => {
  using fixture = orchestratorFixture("lo-goal-reason-");
  const { store, root } = fixture;
  const { goalId } = registerGoal(store);
  const sessionId = store.startSession("Concierge", "test-runtime").id;
  store.recordConciergeActionsSetting(["recovery"]);

  const retry = (reason: string) => {
    const { taskId } = registerTask(store, goalId);
    assert.ok(store.claimTask(taskId));
    store.failTask(taskId, "no-changes");
    const channel = store.authorizeConciergeAction({
      sessionId,
      callId: randomUUID(),
      action: "task.retry",
      taskId,
      binding: { expectedRetries: 0 },
      reason,
      basis: "own-judgement",
    });
    store.retryTask(taskId, 0, channel);
  };
  retry("Rejected by field scan.");
  retry("Field passes, response refuses.\u202e");
  const scan = async (...sources: readonly (string | Uint8Array)[]) => {
    if (
      sources.some((text) => String(text).includes("Rejected by field scan."))
    )
      throw new Error("fixture refuses an individual reason");
  };
  const detail = await readOperatorGoal(store, root, goalId, {
    target: root,
    scan,
  });
  assert.ok(detail);
  const concierge = detail.record.entries.filter(
    ({ tone }) => tone === "concierge",
  );
  assert.equal(concierge.length, 2);
  assert.equal(concierge[0]?.reason, "Field passes, response refuses.\\u202e");
  assert.equal(concierge[1]?.reasonWithheld, true);
  await screenOperatorReadReply(
    "goal.get",
    detail,
    JSON.stringify(detail),
    async (source) => {
      if (String(source).includes("Field passes, response refuses."))
        throw new Error("fixture refuses the serialized reply");
    },
  );
  assert.ok(
    concierge.every(
      (entry) => entry.reasonWithheld && !Object.hasOwn(entry, "reason"),
    ),
  );
  assert.ok(validGoalRecords("goal.get", detail));
});
