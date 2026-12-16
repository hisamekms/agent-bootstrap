import {
  appendLegacyFixtureEvent,
  seedLegacyRetry,
  seedLegacyConciergeGrant,
} from "./local-orchestrator-fixture.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createGuestOutputLog } from "../src/guest-output.ts";
import {
  readOperatorTask,
  taskTimeline,
  type TaskTimelineInputs,
} from "../src/local-orchestrator/operator-read.ts";
import type { TaskTimelineEvent } from "../src/local-orchestrator/store.ts";
import { validTaskTimeline } from "../src/operator-ui/web/protocol.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

const budgets = { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 };
const goalContent = {
  title: "Goal",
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
const taskContent = {
  title: "Task",
  description: "",
  acceptance: ["Pass"],
  actor: "Executor",
  profile: "base",
  paths: ["src/x/a.ts"],
  dependsOn: [],
  budgets,
};

function setup(prefix: string) {
  const state = orchestratorFixture(prefix);
  const { store } = state;
  const goal = store.proposeGoal(goalContent, { kind: "operator" });
  const { goalId } = store.decide(goal.id, {
    decision: "approve",
    answerer: { kind: "human" },
    digest: goal.digest,
  });
  assert.ok(goalId);
  store.recordGoalCommit(goalId, "b".repeat(40), "base");
  const register = () => {
    const proposal = store.proposeTask(
      { ...taskContent, goalId },
      { kind: "host" },
    );
    if (proposal.status === "registered") return proposal.taskId;
    return store.decide(proposal.id, {
      decision: "approve",
      answerer: { kind: "human" },
      digest: proposal.digest,
    }).taskId!;
  };
  const run = (taskId: string, status: "succeeded" | "failed") => {
    const { id } = store.createExecution({
      actor: "Executor",
      mode: "task",
      taskId,
      requestedBy: { kind: "host" },
    });
    store.startExecution(id);
    return {
      id,
      finish: () => store.finishExecution(id, status, {}),
    };
  };
  return { state, store, register, run };
}

function seedLegacyFailureWait(
  store: ReturnType<typeof setup>["store"],
  sessionId: string,
  taskId: string,
) {
  store.workflowWrite((db, audit) => {
    appendLegacyFixtureEvent(
      db,
      audit.at,
      "concierge.signal-blocked",
      "session",
      sessionId,
      {
        reason: "task-failure",
        blockReason: "operator-active",
        taskIds: [taskId],
      },
    );
  });
}

test("the Task record groups events by attempt with origins, Concierge reasons and guest output", async () => {
  const { state, store, register, run } = setup("lo-timeline-");
  using _state = state;
  const directory = join(state.root, "runtime");
  mkdirSync(directory, { mode: 0o700 });
  const sessionId = store.startSession("Concierge", "test-runtime").id;
  seedLegacyConciergeGrant(store);
  const taskId = register();

  // Attempt 1: the Executor stops without changes.
  assert.ok(store.claimTask(taskId));
  const first = run(taskId, "failed");
  first.finish();
  store.failTask(taskId, "no-changes");
  seedLegacyFailureWait(store, sessionId, taskId);
  seedLegacyFailureWait(store, sessionId, taskId);
  store.workflowWrite((db, audit) => {
    const signalId = "a".repeat(32);
    for (const outcome of ["pending", "submitted", "delivered"]) {
      appendLegacyFixtureEvent(
        db,
        audit.at,
        "concierge.task-failure-signal",
        "session",
        sessionId,
        {
          signalId,
          outcome,
          delivery: "monitor",
          taskIds: [taskId],
          tasks: 1,
        },
      );
    }
  });
  seedLegacyRetry(store, taskId, 0, {
    sessionId,
    reason: "The scope was fixed upstream.\u202e Retry.",
  });
  assert.ok(store.claimTask(taskId));
  const log = createGuestOutputLog({ stateDirectory: directory, mode: "full" });
  log.add("archive", {
    code: 2,
    stdout: "",
    stderr: "tar: packages/core/node_modules: Cannot stat\n",
  });
  const record = await log.persist();
  assert.ok(record);
  const second = run(taskId, "failed");
  const invocationId = randomUUID();
  const key = "c".repeat(64);
  store.recordTaskEnvironment(second.id, {
    kind: "environment.started",
    invocationId,
    key,
    cacheHit: false,
  });
  store.recordTaskEnvironment(second.id, {
    kind: "environment.finished",
    invocationId,
    key,
    cacheHit: false,
    durationMs: 1,
    size: 0,
    failure: "env-build-failed",
    guestOutput: record,
  });
  second.finish();
  store.failTask(taskId, "env-build-failed", undefined, "Executor", second.id);

  // Attempt 3: the operator retries with an instruction and the run succeeds.
  seedLegacyRetry(store, taskId, 1, "operator-ui", "Use the new lockfile.");
  assert.ok(store.claimTask(taskId));
  const third = run(taskId, "succeeded");
  third.finish();

  const detail = await readOperatorTask(store, directory, taskId);
  assert.ok(detail);
  const { timeline } = detail;
  assert.ok(validTaskTimeline(timeline));
  assert.deepEqual(
    timeline.attempts.map(({ attempt, origin, outcome }) => [
      attempt,
      origin,
      outcome,
    ]),
    [
      [3, "operator", "active"],
      [2, "concierge", "failed"],
      [1, "plan", "failed"],
    ],
  );
  const [latest, middle, oldest] = timeline.attempts;
  assert.deepEqual(
    latest!.events.map(({ text, tone }) => [text, tone]),
    [
      ["やり直しを始めた", "neutral"],
      ["AI が実行を始めた", "neutral"],
      ["AI の実行が終わった", "success"],
    ],
  );
  assert.equal(latest!.events[0]!.retryNote, 2);
  assert.ok(
    detail.retryHistory.some(
      ({ attempt, note }) => attempt === 2 && note === "Use the new lockfile.",
    ),
  );

  // The Concierge's reason is escaped and attached to its retry.
  const retried = middle!.events[0]!;
  assert.equal(retried.text, "Concierge がやり直しを始めた");
  assert.equal(retried.tone, "concierge");
  assert.equal(retried.reason, "The scope was fixed upstream.\\u202e Retry.");
  assert.equal(middle!.failureCode, "env-build-failed");
  assert.match(middle!.summary, /env-build-failed/);
  // The environment failure folds into the failing event with its output.
  const failure = middle!.events.find(({ tone }) => tone === "failed")!;
  assert.ok(failure.output?.tail?.includes("Cannot stat"));
  assert.equal(
    failure.output?.path,
    join(directory, "guest-output", `${record.id}.log`),
  );
  assert.ok(!middle!.events.some(({ text }) => text.includes("決めた")));

  // Waits are kept once per reason; the delivery is recorded.
  assert.deepEqual(
    oldest!.events.map(({ text, tone }) => [text, tone]),
    [
      ["計画から登録した", "neutral"],
      ["AI が実行を始めた", "neutral"],
      ["AI の実行が失敗で終わった", "neutral"],
      [oldest!.events[3]!.text, "failed"],
      ["Concierge への知らせを待たせた", "waiting"],
      ["Concierge に失敗を知らせた（Monitor）", "neutral"],
    ],
  );
  assert.equal(oldest!.events[4]!.note, "あなたが 2 分以内に入力していたため");
  // Only the failure events are red.
  assert.deepEqual(
    timeline.attempts
      .flatMap(({ events }) => events)
      .filter(({ tone }) => tone === "failed").length,
    2,
  );
});

test("a long Task record keeps retry boundaries and real attempt numbers", async () => {
  const { state, store, register } = setup("lo-timeline-truncated-");
  using _state = state;
  const session = store.startSession("Concierge", "test-runtime").id;
  seedLegacyConciergeGrant(store);
  const id = register();
  assert.ok(store.claimTask(id));
  store.failTask(id, "no-changes");

  for (let i = 0; i < 600; i++) seedLegacyFailureWait(store, session, id);

  const first = (await readOperatorTask(store, state.root, id))!.timeline;
  assert.ok(validTaskTimeline(first));
  assert.equal(first.attemptEventsOmitted, true);
  assert.equal(first.earlierAttemptsOmitted, undefined);
  assert.equal(first.attempts[0]?.events[0]?.text, "計画から登録した");
  assert.equal(first.attempts[0]?.outcome, "failed");

  seedLegacyRetry(store, id, 0);
  assert.ok(store.claimTask(id));
  store.failTask(id, "no-changes");
  seedLegacyRetry(store, id, 1);

  const { events } = store.taskTimelineEvents(id);
  assert.equal(events[0]?.kind, "task.retried");
  const retried = (await readOperatorTask(store, state.root, id))!.timeline;
  assert.ok(validTaskTimeline(retried));
  assert.equal(retried.earlierAttemptsOmitted, true);
  assert.equal(retried.attemptEventsOmitted, undefined);
  assert.deepEqual(
    retried.attempts.map(({ attempt, origin, outcome }) => [
      attempt,
      origin,
      outcome,
    ]),
    [
      [3, "operator", "active"],
      [2, "operator", "failed"],
    ],
  );
  assert.ok(
    retried.attempts.every(
      ({ events }) => events[0]?.text === "やり直しを始めた",
    ),
  );
});

test("a Concierge wait only appears on the failed Task covered by the wait", async () => {
  const { state, store, register } = setup("lo-timeline-signal-block-");
  using _state = state;
  const session = store.startSession("Concierge", "test-runtime").id;
  const older = register();
  assert.ok(store.claimTask(older));
  store.failTask(older, "no-changes");

  // Recovery only signals failures recorded since it was enabled.
  seedLegacyConciergeGrant(store);
  const newer = register();
  assert.ok(store.claimTask(newer));
  store.failTask(newer, "no-changes");
  seedLegacyFailureWait(store, session, newer);

  const waits = async (id: string) =>
    (await readOperatorTask(
      store,
      state.root,
      id,
    ))!.timeline.attempts[0]!.events.filter(
      ({ text }) => text === "Concierge への知らせを待たせた",
    );
  assert.equal((await waits(older)).length, 0);
  assert.equal((await waits(newer)).length, 1);
});

test("a single-attempt Task has one attempt and a withheld reason stays withheld", () => {
  const at = (minute: number) =>
    `2026-12-05T10:${String(minute).padStart(2, "0")}:00.000Z`;
  let position = 0;
  const event = (
    kind: string,
    minute: number,
    data: Record<string, unknown> = {},
    extra: Partial<TaskTimelineEvent> = {},
  ): TaskTimelineEvent => ({
    id: `e${++position}`,
    position,
    at: at(minute),
    kind,
    subjectId: "task-1",
    data,
    sessionId: null,
    executionId: null,
    actor: null,
    mode: null,
    ...extra,
  });
  const single: TaskTimelineInputs = {
    status: "succeeded",
    events: [
      event("task.registered", 1),
      event("execution.started", 2, {}, { actor: "Executor", mode: "task" }),
      event("environment.started", 2, { operation: "update", cacheHit: false }),
      event("environment.finished", 3, {
        operation: "update",
        cacheHit: false,
      }),
      event("environment.package-diff", 3, {
        packageDiff: {
          added: [],
          removed: [],
          changed: [{ name: "domaintrail", from: ["0.16.0"], to: ["0.17.0"] }],
          totals: { added: 0, removed: 0, changed: 173 },
        },
      }),
      event("host-check.passed", 4),
      event("task.status", 4, { status: "succeeded" }),
      event("task.integrated", 4),
    ],
    updatePackages: ["domaintrail"],
  };
  const { attempts } = taskTimeline(single);
  assert.equal(attempts.length, 1);
  assert.deepEqual(
    attempts[0]!.events.map(({ text }) => text),
    [
      "計画から登録した",
      "AI が実行を始めた",
      "依存の更新を始めた（domaintrail）",
      "依存の更新が終わった",
      "ホストでの確認を通った",
      "完了した",
      "Goal のブランチに統合した",
    ],
  );
  assert.equal(
    attempts[0]!.events[3]!.note,
    "domaintrail 0.16.0 → 0.17.0、ほか 172 件",
  );
  assert.equal(
    attempts[0]!.events.find(({ text }) => text === "ホストでの確認を通った")
      ?.tone,
    "success",
  );
  assert.equal(attempts[0]!.outcome, "succeeded");
  assert.ok(validTaskTimeline({ attempts }));

  // A replacement, a host requeue beyond the limit, and a withheld reason.
  position = 0;
  const replaced = taskTimeline({
    status: "cancelled",
    supersedesRef: "G20-1",
    replacementRef: "G20-3",
    events: [
      event("task.registered", 1),
      event("task.status", 2, { status: "failed", code: "env-lock-mismatch" }),
      event("task.retried", 3, {
        retries: 1,
        origin: { kind: "host" },
        lockConflictProposal: "p1",
      }),
      event("task.status", 4, { status: "failed", code: "no-changes" }),
      event("task.retried", 5, {
        retries: 2,
        origin: { kind: "operator", channel: "operator-ui" },
        beyondLimit: true,
      }),
      event("concierge.action-authorized", 6, {
        action: "task.supersede",
        taskId: "task-1",
      }),
      event("task.superseded", 7, {
        origin: { kind: "actor", authorization: "e6" },
      }),
    ],
    reasons: new Map([["e6", null]]),
  });
  assert.deepEqual(
    replaced.attempts.map(({ attempt, origin, outcome, beyondLimit }) => [
      attempt,
      origin,
      outcome,
      beyondLimit ?? false,
    ]),
    [
      [3, "operator", "cancelled", true],
      [2, "host", "failed", false],
      [1, "supersede", "failed", false],
    ],
  );
  assert.equal(
    replaced.attempts[2]!.events[0]!.text,
    "G20-1 の置き換えとして登録した",
  );
  const superseded = replaced.attempts[0]!.events.at(-1)!;
  assert.equal(superseded.text, "Concierge がG20-3 に置き換えた");
  assert.equal(superseded.reasonWithheld, true);
  assert.equal(superseded.reason, undefined);
  // The authorization that led to the replacement is not listed twice.
  assert.equal(replaced.attempts[0]!.events.length, 2);
  assert.match(replaced.attempts[0]!.events[0]!.note!, /上限を超えた/);
  assert.ok(validTaskTimeline(replaced));
});

test("the Task record validation is strict", () => {
  const entry = {
    at: "2026-12-05T10:00:00.000Z",
    tone: "failed",
    text: "依存の環境を作れません",
  };
  const attempt = {
    attempt: 1,
    startedAt: "2026-12-05T10:00:00.000Z",
    origin: "plan",
    outcome: "failed",
    summary: "s",
    failureCode: "env-build-failed",
    events: [entry],
  };
  assert.ok(validTaskTimeline({ attempts: [attempt] }));
  for (const invalid of [
    undefined,
    { attempts: [attempt], extra: 1 },
    { attempts: [attempt], earlierAttemptsOmitted: "true" },
    { attempts: [attempt], attemptEventsOmitted: false },
    { attempts: [{ ...attempt, origin: "someone" }] },
    { attempts: [{ ...attempt, outcome: "active" }] },
    { attempts: [{ ...attempt, attempt: 0 }] },
    { attempts: [{ ...attempt, startedAt: "yesterday" }] },
    { attempts: [{ ...attempt, events: [{ ...entry, tone: "red" }] }] },
    { attempts: [{ ...attempt, events: [{ ...entry, text: "" }] }] },
    { attempts: [{ ...attempt, events: [{ ...entry, text: "a‮b" }] }] },
    { attempts: [{ ...attempt, events: [{ ...entry, html: "<b>" }] }] },
    {
      attempts: [{ ...attempt, events: [{ ...entry, reason: "x\u001b[2J" }] }],
    },
    {
      attempts: [
        {
          ...attempt,
          events: [{ ...entry, reason: "x", reasonWithheld: true }],
        },
      ],
    },
    {
      attempts: [
        {
          ...attempt,
          events: [
            { ...entry, output: { path: "relative", lines: 1, tail: "x" } },
          ],
        },
      ],
    },
    {
      attempts: [
        {
          ...attempt,
          events: [
            {
              ...entry,
              output: { path: "/a", lines: 1, tail: "x", withheld: true },
            },
          ],
        },
      ],
    },
  ])
    assert.equal(validTaskTimeline(invalid), false, JSON.stringify(invalid));
});
