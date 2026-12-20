import { workflowV1RemovedNext } from "../src/local-orchestrator/workflow-runtime.ts";
import { seedLegacyConciergeGrant } from "./local-orchestrator-fixture.ts";
import { ActorRunner } from "../src/local-orchestrator/runner.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { startConcierge } from "../src/local-orchestrator/concierge.ts";
import { projectInbox } from "../src/local-orchestrator/inbox.ts";
import {
  dispatchPolicy,
  goalAutoMergeAction,
  operatorAction,
} from "../src/local-orchestrator/operator-api.ts";
import {
  operatorGoal,
  operatorNow,
  operatorStatus,
  readOperatorProblems,
} from "../src/local-orchestrator/operator-read.ts";
import { answerFromPanel } from "../src/local-orchestrator/proposal-answer.ts";
import { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import { requireWorkflowV2 } from "../src/local-orchestrator/workflow-runtime.ts";
import { TaskPublisher } from "../src/publish/tasks.ts";
import {
  conciergeFailure,
  prepareConciergeState,
} from "../spike/local-orchestrator/concierge.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (filename: string) => {
    exec(sql: string): unknown;
    query(sql: string): { run(...args: string[]): unknown };
    [Symbol.dispose](): void;
  };
};

const origin = { kind: "operator" } as const;
const goal = {
  title: "Fixture Goal",
  description: "",
  acceptance: ["Pass"],
  scope: {
    paths: ["docs/"],
    profiles: ["base"],
    actors: ["Executor"],
    maxTasks: 4,
    budgets: { maxExecutionMs: 1000, maxRetries: 0, maxTokens: 500 },
  },
};

function register(store: OrchestratorStore) {
  const proposal = store.proposeGoal(goal, origin);
  const { goalId } = store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  return store.getGoal(goalId!)!;
}

function addEvent(
  db: InstanceType<typeof Database>,
  goalId: string,
  kind: string,
  data: string,
) {
  db.query(
    "INSERT INTO events (id, at, kind, subject_kind, subject_id, data) VALUES (?, ?, ?, 'goal', ?, ?)",
  ).run(randomUUID(), new Date().toISOString(), kind, goalId, data);
}

test("v2 operator actions return not-found for an unknown Goal", async () => {
  using state = orchestratorFixture("lo-cutover-missing-goal-");
  const { store } = state;
  store.enableV2Runtime();
  const before = store.listEvents({ limit: 20 });
  const missing = { error: { code: "not-found" } };
  for (const id of [randomUUID(), "g999"]) {
    assert.equal(store.isLegacyGoal(id), false);
    assert.deepEqual(
      await operatorAction(store, "goal.discard", { id, confirm: id }),
      missing,
    );
    assert.deepEqual(
      await dispatchPolicy(store, "goal.setPolicy", {
        goalId: id,
        gate: "integration",
        value: "human",
      }),
      missing,
    );
    assert.deepEqual(
      await goalAutoMergeAction(store, {
        id,
        method: "off",
        confirm: "0".repeat(64),
      }),
      missing,
    );
  }
  assert.deepEqual(store.listEvents({ limit: 20 }), before);
});

test("v2 cutover exposes stopped Goals as history and refuses old client mutations", async () => {
  using state = orchestratorFixture("lo-cutover-history-");
  const { store, root } = state;
  const legacy = register(store);
  const task = store.proposeTask(
    {
      goalId: legacy.id,
      title: "Old Task",
      description: "",
      acceptance: ["Pass"],
      paths: ["docs/a.md"],
      actor: "Executor",
      profile: "base",
      dependsOn: [],
      budgets: goal.scope.budgets,
    },
    { kind: "operator" },
  );
  assert.equal(task.status, "registered");
  const pending = store.proposeTask(
    {
      ...store.getTask(task.taskId)!.content,
      paths: ["outside.md"],
    },
    origin,
  );
  assert.equal(pending.status, "pending");
  const queued = store.enqueueGoalDecomposition(legacy.id)!;
  seedLegacyConciergeGrant(store);
  const head = "a".repeat(40);
  const record = {
    destination: {
      repository: "fixture/docs",
      branch: "ab/g1-fixture",
      base: "main",
    },
    phase: "complete",
    head,
    pushedHead: head,
    pr: { number: 7, head, state: "closed", autoMerge: "off" },
  };
  const data = JSON.stringify({ record });
  using db = new Database(state.filename);
  addEvent(db, legacy.id, "publish.pr-closed", data);
  db.query(
    `INSERT INTO goal_publish_audit
     SELECT id, subject_id, kind, at, data FROM events
     WHERE subject_id = ? AND kind = 'publish.pr-closed'`,
  ).run(legacy.id);
  const savedPublishAudit = () =>
    store.workflowRead((db) =>
      db.query("SELECT * FROM goal_publish_audit ORDER BY rowid").all(),
    );
  const auditBefore = savedPublishAudit();

  store.enableV2Runtime();
  store.assertWorkflowV2Startup();
  const active = register(store);
  assert.equal(store.goalWorkflow(active.id), "v2");
  const before = store.listEvents({ limit: 100 });
  assert.equal(operatorGoal(store, legacy.ref)?.turn.reason.kind, "v1-history");
  assert.equal(operatorGoal(store, legacy.ref)?.status, "active");
  assert.equal(operatorGoal(store, legacy.ref)?.publish.prNumber, 7);
  assert.deepEqual(store.goalPublishRecord(legacy.id), record);
  assert.partialDeepStrictEqual(
    OrchestratorStore.inspectWorkflowV1(state.filename)?.history
      .goalPullRequests,
    [{ state: "closed", number: 7 }],
  );

  assert.equal(operatorStatus(store).counts.pending, 0);
  assert.ok(
    !projectInbox({ store, target: root }).some(
      ({ subject }) => subject.goalId === legacy.id,
    ),
  );
  assert.ok(!store.activityRows().some(({ goalId }) => goalId === legacy.id));
  assert.match(
    JSON.stringify(operatorNow({ store, target: root })),
    new RegExp(active.id),
  );
  assert.doesNotMatch(
    JSON.stringify(operatorNow({ store, target: root })),
    new RegExp(legacy.id),
  );
  assert.deepEqual(store.reconciliationPreview().executions, []);
  assert.throws(() => store.startExecution(queued), /workflow-v1-removed/);
  assert.equal(store.getExecution(queued)?.status, "queued");
  const unavailable = async () => assert.fail("unexpected actor launch");
  const runner = new ActorRunner({
    store,
    model: "fixture",
    runPlanner: unavailable,
    runReviewer: unavailable,
    harness: {
      harness: "claude",
      model: "fixture",
      sandbox: { profile: "base" },
      command: () => assert.fail("unexpected command"),
    },
    context: unavailable,
    instructionLayers: unavailable,
    autoApproveRegistrations: true,
  });
  store.schedulableGoalDecompositions = () =>
    assert.fail("legacy decomposition discovery");
  store.hasApprovedHostCheck = () => assert.fail("legacy host-check discovery");
  await runner.drain();
  const rejected = {
    error: { code: "workflow-v1-removed", message: workflowV1RemovedNext },
  };
  assert.deepEqual(
    operatorAction(store, "goal.discard", {
      id: legacy.ref,
      confirm: legacy.ref,
      expectedHead: null,
      withoutPr: true,
    }),
    rejected,
  );
  assert.deepEqual(
    goalAutoMergeAction(store, { id: legacy.ref, method: "off" }),
    rejected,
  );
  for (const method of [
    "goal.export",
    "goal.updateBase",
    "goal.publish",
    "goal.merge",
    "goal.closePr",
    "goal.closePrAndDiscard",
    "goal.completeAfterMerge",
    "concierge.stopActions",
  ])
    assert.deepEqual(await dispatchPolicy(store, method, {}), rejected);
  for (const decision of ["approve", "reject"] as const) {
    const reply = await answerFromPanel(store, root, {
      id: pending.id,
      digest: pending.digest,
      decision,
    });
    assert.ok("error" in reply);
    assert.equal(reply.error.code, "workflow-v1-removed");
  }
  assert.deepEqual(store.listEvents({ limit: 100 }), before);
  assert.deepEqual(savedPublishAudit(), auditBefore);
});

test("v2 cutover blocks Task Publisher before an unresolved legacy operation can mutate anything", () => {
  using state = orchestratorFixture("lo-cutover-blocked-");
  const { store, filename, root } = state;
  const legacy = register(store);
  using db = new Database(filename);
  addEvent(
    db,
    legacy.id,
    "publish.authorized",
    '{"step":"merge-pr","prNumber":42}',
  );
  // A second authorization is also an attempt without evidence of a result.
  addEvent(
    db,
    legacy.id,
    "publish.authorized",
    '{"step":"merge-pr","prNumber":42}',
  );
  addEvent(
    db,
    legacy.id,
    "publish.polled",
    JSON.stringify({
      record: {
        phase: "complete",
        closeDiscard: { stage: "delete-branch" },
        pr: { number: 43, state: "closed" },
      },
    }),
  );
  store.enableV2Runtime();
  const before = store.listEvents({ limit: 100 });
  const publisher = new TaskPublisher({
    store,
    directory: root,
    get git(): never {
      return assert.fail("unexpected Git call");
    },
    get provider(): never {
      return assert.fail("unexpected provider call");
    },
  });
  assert.throws(
    () => publisher.start(),
    /workflow-v1-cutover-blocked.*pr-action-without-result G1 PR #42/,
  );
  assert.throws(
    () => store.assertWorkflowV2Startup(),
    (error: Error) => {
      assert.match(error.message, /close-discard G1 PR #43/);
      assert.doesNotMatch(error.message, /remote-auto-merge-unknown G1 PR #43/);
      return true;
    },
  );
  assert.deepEqual(store.listEvents({ limit: 100 }), before);
  assert.equal(store.getGoal(legacy.ref)?.status, "active");
});

test("v2 cutover judges publish phase and remote settings from the last observation of every Goal PR", () => {
  const cases = [
    { status: "active", prState: "merged", phase: "complete", codes: [] },
    { status: "active", prState: "closed", phase: "complete", codes: [] },
    {
      status: "active",
      prState: "open",
      phase: "complete",
      codes: [
        "goal-pr-open",
        "remote-auto-merge-enabled",
        "remote-merge-queue",
      ],
    },
    {
      status: "active",
      prState: "unknown",
      phase: "complete",
      codes: [
        "goal-pr-state-unknown",
        "remote-auto-merge-enabled",
        "remote-merge-queue",
      ],
    },
    { status: "done", prState: "merged", phase: "auto-merge", codes: [] },
    { status: "cancelled", prState: "closed", phase: "pr", codes: [] },
    { status: "done", prState: null, phase: "push", codes: [] },
    {
      status: "active",
      prState: "merged",
      phase: "pr",
      codes: ["publish-incomplete"],
    },
    {
      status: "done",
      prState: "merged",
      phase: "auto-merge",
      earlierPr: 41,
      codes: [
        "publish-incomplete",
        "goal-pr-open",
        "remote-auto-merge-enabled",
        "remote-merge-queue",
      ],
    },
  ] as const;
  for (const entry of cases) {
    using state = orchestratorFixture("lo-cutover-pr-observation-");
    const { store, filename } = state;
    const legacy = register(store);
    using db = new Database(filename);
    db.query("UPDATE goals SET status = ? WHERE id = ?").run(
      entry.status,
      legacy.id,
    );
    const observe = (number: number | null, prState: string | null) =>
      addEvent(
        db,
        legacy.id,
        "publish.polled",
        JSON.stringify({
          record: {
            phase: entry.phase,
            pr:
              number === null
                ? null
                : {
                    number,
                    state: prState,
                    autoMerge: "squash",
                    remoteMergeQueue: true,
                  },
          },
        }),
      );
    if (entry.prState !== null)
      observe("earlierPr" in entry ? entry.earlierPr : 42, "open");
    observe(entry.prState === null ? null : 42, entry.prState);
    const before = store.listEvents({ limit: 100 });
    const report = OrchestratorStore.inspectWorkflowV1(filename)!;
    assert.deepEqual(
      report.sideEffects.map(({ code }) => code),
      entry.codes,
    );
    if (entry.prState === "merged" || entry.prState === "closed")
      assert.ok(
        report.history.goalPullRequests.some(
          ({ state, autoMerge }) =>
            state === entry.prState && autoMerge === "squash",
        ),
      );
    store.enableV2Runtime();
    if (entry.codes.length)
      assert.throws(
        () => store.assertWorkflowV2Startup(),
        /workflow-v1-cutover-blocked/,
      );
    else assert.doesNotThrow(() => store.assertWorkflowV2Startup());
    assert.deepEqual(store.listEvents({ limit: 100 }), before);
  }
});

test("v2 cutover handles reopened, unidentified, and repository-specific PR observations", () => {
  using state = orchestratorFixture("lo-cutover-pr-boundaries-");
  const { store, filename } = state;
  const legacy = register(store);
  using db = new Database(filename);
  const setStatus = (status: string) =>
    db.query("UPDATE goals SET status = ? WHERE id = ?").run(status, legacy.id);
  const observe = (record: object) =>
    addEvent(db, legacy.id, "publish.polled", JSON.stringify({ record }));
  const report = () => OrchestratorStore.inspectWorkflowV1(filename)!;
  const codes = () => report().sideEffects.map(({ code }) => code);

  setStatus("cancelled");
  observe({
    destination: { repository: "other/project" },
    pr: { number: 42, state: "merged", autoMerge: "off" },
    disarmFailure: "fixture",
  });
  observe({
    destination: { repository: "org/project" },
    pr: { number: 42, state: "closed", autoMerge: "off" },
    pollFailure: "fixture",
  });
  assert.deepEqual(
    report().issues.filter(({ code }) => code === "cancelled-goal-pr-merged"),
    [
      {
        code: "cancelled-goal-pr-merged",
        goal: legacy.ref,
        prNumber: 42,
        repository: "other/project",
        message: "取り下げ済みの Goal にマージ済みの PR があります。",
      },
    ],
  );
  assert.equal(report().history.goalPullRequests.length, 2);
  assert.deepEqual(codes(), []);
  store.enableV2Runtime();
  assert.doesNotThrow(() => store.assertWorkflowV2Startup());

  for (const key of ["pollFailure", "disarmFailure"]) {
    observe({
      destination: { repository: "org/project" },
      pr: { number: 42, state: "open", autoMerge: "off" },
      [key]: "fixture",
    });
    assert.deepEqual(codes(), ["goal-pr-open", "remote-auto-merge-unknown"]);
    assert.throws(
      () => store.assertWorkflowV2Startup(),
      /workflow-v1-cutover-blocked/,
    );
  }
  observe({
    destination: { repository: "org/project" },
    pr: { number: 42, state: "closed", autoMerge: "off" },
  });
  setStatus("done");
  observe({ phase: "auto-merge", pr: {} });
  assert.deepEqual(codes(), ["goal-pr-state-unknown", "publish-incomplete"]);
  assert.throws(
    () => store.assertWorkflowV2Startup(),
    /workflow-v1-cutover-blocked/,
  );
});

test("v2 cutover retains unresolved mutations and approvals on terminal Goals and PRs", () => {
  using state = orchestratorFixture("lo-cutover-terminal-mutations-");
  const { store, filename } = state;
  const legacy = register(store);
  using db = new Database(filename);
  db.query("UPDATE goals SET status = 'done' WHERE id = ?").run(legacy.id);
  addEvent(
    db,
    legacy.id,
    "publish.polled",
    JSON.stringify({
      record: {
        phase: "auto-merge",
        pr: { number: 42, state: "merged", autoMerge: "squash" },
        pendingMutation: { step: "auto-merge" },
        closeDiscard: { stage: "delete-branch" },
        prActionOutcome: "unknown",
      },
    }),
  );
  for (const step of ["merge-pr", "close-pr"])
    addEvent(
      db,
      legacy.id,
      "publish.authorized",
      JSON.stringify({ step, prNumber: 42 }),
    );
  assert.deepEqual(
    OrchestratorStore.inspectWorkflowV1(filename)?.sideEffects.map(
      ({ code }) => code,
    ),
    [
      "auto-merge",
      "close-discard",
      "pr-action-unknown",
      "pr-action-without-result",
      "pr-action-without-result",
    ],
  );
  assert.throws(
    () => store.assertWorkflowV2Startup(),
    /workflow-v1-cutover-blocked/,
  );
});

for (const readFailed of [false, true]) {
  const code = readFailed
    ? "workflow-v1-read-failed"
    : "workflow-v1-cutover-blocked";
  test(`Concierge startup and launcher stop at ${code}`, async (t) => {
    using state = orchestratorFixture("lo-concierge-cutover-");
    const { store, filename, root } = state;
    const legacy = register(store);
    using db = new Database(filename);
    if (readFailed) db.exec("ALTER TABLE events RENAME TO unreadable_events");
    else
      addEvent(
        db,
        legacy.id,
        "publish.authorized",
        '{"step":"close-pr","prNumber":42}',
      );
    const before = readFileSync(`${filename}-wal`);
    const unexpected = async () => assert.fail("unexpected actor launch");
    const recovery = t.mock.method(
      store,
      "recoverInterruptedV2Executions",
      () => {
        assert.fail("unexpected recovery");
      },
    );
    const expected = new RegExp(code);
    await assert.rejects(
      startConcierge(
        {
          store,
          config: { version: 1 },
          baseImage: "fixture",
          auth: { mode: "external" },
          install: { binary: "fixture", packageDir: "fixture" },
          snapshot: unexpected,
          host: {
            prepareConciergeVolume: unexpected,
            runConcierge: unexpected,
            runPlanner: unexpected,
            runReviewer: unexpected,
          },
        },
        {
          repoRoot: root,
          model: "fixture",
          conductorMsbHomeDigest: "a".repeat(64),
        },
      ),
      expected,
    );
    assert.throws(
      () => prepareConciergeState(store, undefined),
      (error: Error) => {
        assert.match(error.message, expected);
        assert.match(conciergeFailure("open state", error), expected);
        return true;
      },
    );
    assert.equal(recovery.mock.callCount(), 0);
    assert.deepEqual(readFileSync(`${filename}-wal`), before);
  });
}

test("workflow settings permit the default and compatibility v2 and report where to repair v1", () => {
  requireWorkflowV2(undefined, "fixture");
  requireWorkflowV2("v2", "fixture");
  assert.throws(() => requireWorkflowV2("v1", "fixture"), {
    message: /workflow-v1-removed.*fixture.*local.json/,
    next: /config edit --project fixture/,
  });
});

test("workflow diagnosis preserves the database and WAL bytes after a writer exits without closing", () => {
  using state = orchestratorFixture("lo-cutover-wal-");
  state.store.close();
  const writer = spawnSync(process.execPath, [
    "--no-env-file",
    "-e",
    `
    import { Database } from "bun:sqlite";
    const db = new Database(process.argv.at(-1));
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE fixture_unclosed (value TEXT);");
    db.exec("INSERT INTO fixture_unclosed VALUES ('committed');");
    process.kill(process.pid, "SIGKILL");
  `,
    state.filename,
  ]);
  assert.equal(writer.signal, "SIGKILL");
  const wal = `${state.filename}-wal`;
  const before = readFileSync(state.filename);
  const beforeWal = readFileSync(wal);
  assert.ok(beforeWal.length > 0);
  assert.equal(
    OrchestratorStore.inspectWorkflowV1(state.filename)?.counts.goals,
    0,
  );
  assert.deepEqual(readFileSync(state.filename), before);
  assert.deepEqual(readFileSync(wal), beforeWal);
});

test("problem.list keeps regular rows when the legacy records are resolved, malformed or unavailable", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  using state = orchestratorFixture("lo-cutover-problems-");
  const { store, filename, root } = state;
  store.enableV2Runtime();
  const [completed, opened, invalid, held] = Array.from({ length: 4 }, () =>
    register(store),
  );
  assert.ok(completed && opened && invalid && held);
  using db = new Database(filename);
  for (const [entry, status, prState] of [
    [completed, "done", "merged"],
    [opened, "cancelled", "open"],
    [invalid, "active", "open"],
  ] as const) {
    db.query("UPDATE goals SET status = ? WHERE id = ?").run(status, entry.id);
    addEvent(
      db,
      entry.id,
      "publish.polled",
      JSON.stringify({
        record: { pr: { number: 1, state: prState, autoMerge: "off" } },
      }),
    );
  }
  db.exec("DROP TRIGGER goals_ref_immutable");
  db.query("UPDATE goals SET ref = 'invalid-reference' WHERE id = ?").run(
    invalid.id,
  );
  db.exec(`DROP INDEX events_goal_pr_state_v1;
    DROP INDEX events_goal_record_milestones_v1;
    DROP INDEX events_recent_goal_milestones_v1;`);
  db.exec("PRAGMA ignore_check_constraints=ON");
  addEvent(db, invalid.id, "publish.failed", "{");
  addEvent(db, held.id, "goal.v2-held", '{"reason":"invalid-answer"}');
  const rows = await readOperatorProblems(store, root, true);
  assert.deepEqual(
    warn.mock.calls.map(({ arguments: args }) => args),
    [["形の合わない旧記録を 2 件省略しました。"]],
  );
  assert.deepEqual(
    rows
      .filter(({ kind }) => kind === "legacy-records-on-v2")
      .map(({ goalId }) => goalId),
    [opened.id],
  );
  assert.ok(
    rows.some(
      ({ kind, goalId }) => kind === "goal-v2-held" && goalId === held.id,
    ),
  );
  // Fail the legacy SELECT while keeping the ordinary reads connected.
  const workflowRead = store.workflowRead.bind(store);
  store.workflowRead = (read) =>
    workflowRead((connection) =>
      read(
        new Proxy(connection, {
          get(target, property, receiver) {
            if (property === "query")
              return (sql: string) => {
                if (sql.includes("WITH legacy_publish AS"))
                  throw new Error("fixture read error");
                return target.query(sql);
              };
            const value: unknown = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      ),
    );
  try {
    const withoutLegacy = await readOperatorProblems(store, root, true);
    assert.deepEqual(warn.mock.calls.at(-1)?.arguments, [
      "v2 の Goal の旧記録を読み取れませんでした。",
    ]);
    assert.deepEqual(
      withoutLegacy,
      rows.filter(({ kind }) => kind !== "legacy-records-on-v2"),
    );
  } finally {
    store.workflowRead = workflowRead;
  }
});
