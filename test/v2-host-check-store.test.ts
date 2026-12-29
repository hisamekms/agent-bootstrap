import assert from "node:assert/strict";
import { test } from "node:test";
import type { CheckRunStart } from "../src/local-orchestrator/check-runner.ts";
import type { HostCheckOutcome } from "../src/local-orchestrator/host-check-run.ts";
import { contentDigest } from "../src/local-orchestrator/model.ts";
import { goalAcceptanceTask } from "../src/local-orchestrator/next-task.ts";
import { taskHostCheckAction } from "../src/local-orchestrator/operator-api.ts";
import { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import {
  saveV2HostCheckRequest,
  type V2HostCheckRequest,
} from "../src/local-orchestrator/v2-host-check-store.ts";
import { transitionV2Task } from "../src/local-orchestrator/workflow-store.ts";
import {
  corruptStageCollisions,
  openTestStore,
  orchestratorFixture,
} from "./local-orchestrator-fixture.ts";

const base = "a".repeat(40);
const first = "b".repeat(40);
const revised = "c".repeat(40);
const digest = "d".repeat(64);
const carryOver = {
  pathsDigest: digest,
  executablePath: "/bin/true",
  executableSha256: digest,
  environmentArchiveDigest: null,
  protectedPathsDigest: digest,
};
const stdoutDigest = "e".repeat(64);
const stderrDigest = "f".repeat(64);
const budgets = { maxRetries: 3, maxExecutionMs: 1000, maxTokens: 500 };
const pass: HostCheckOutcome = {
  exitStatus: 0,
  durationMs: 1,
  timedOut: false,
  stdoutDigest,
  stderrDigest,
  tail: "",
};

function fixture(maxTasks = 1) {
  const database = orchestratorFixture("v2-host-check-");
  const { store } = database;
  store.configureWorkflow("v2");
  store.configureNextTaskSource({ next: goalAcceptanceTask });
  const goal = store.proposeGoal(
    {
      title: "Verify host approval",
      description: "",
      acceptance: ["Record the host job"],
      scope: {
        actors: ["Executor"],
        profiles: ["base"],
        paths: ["docs/"],
        maxTasks,
        budgets,
      },
    },
    { kind: "operator" },
  );
  const { goalId } = store.decide(goal.id, {
    decision: "approve",
    answerer: { kind: "human" },
    digest: goal.digest,
  });
  assert.ok(goalId);
  const reviewRuleVersion = store.v2ReviewRulesVersion(goalId);
  const taskId = store.nextStartableV2Task()!.taskId;
  function state() {
    return store.knownV2Task(taskId)!;
  }
  store.transitionV2Task(taskId, state().revision, {
    stage: "check",
    reason: "fixture-candidate",
    baseMainCommit: base,
    candidateCommit: first,
    candidateDigest: digest,
  });
  function request(
    head = first,
    names = ["host"],
    attempt = 0,
  ): V2HostCheckRequest {
    return {
      type: "host-check",
      binding: {
        base,
        head,
        checkDefinitionVersion: digest,
        reviewRuleVersion,
      },
      attempt,
      exposure: "Host access",
      pin: {
        digest: head === first ? digest : stdoutDigest,
        protectedPaths: [],
        checks: names.map((name) => ({
          name,
          declarationDigest: digest,
          matchedPaths: ["docs/fixture.md"],
          argv: ["/bin/true"],
          timeoutMs: 1000,
          envNames: [],
          keychainServices: [],
          vmCount: 0,
          carryOver,
        })),
      },
    };
  }
  function open(approval: V2HostCheckRequest) {
    const current = state();
    store.workflowWrite((db, audit) => {
      saveV2HostCheckRequest(db, audit, current, approval);
      transitionV2Task(db, audit, taskId, current.revision, {
        stage: "check",
        reason: "host-check-required",
        holdReason: "host-check-required",
      });
    });
  }
  function answer(
    approval: V2HostCheckRequest,
    origin = "operator-ui",
    acknowledgeExposure = true,
    decision: "approve" | "reject" = "approve",
  ) {
    store.answerV2HostCheck(taskId, state().revision, {
      origin,
      decision,
      digest: approval.pin.digest,
      binding: approval.binding,
      pin: approval.pin,
      acknowledgeExposure,
    });
  }
  return { ...database, taskId, state, request, open, answer };
}

function run(approval: V2HostCheckRequest, index = 0): CheckRunStart {
  return {
    commit: approval.binding.head,
    name: approval.pin.checks[index]!.name,
    digest,
    location: "host",
    mode: "gate",
    point: "before-ai-review",
    rerun: false,
  };
}

test("v2 host approval is human-only, survives a stage retry, and is consumed at first start", (t) => {
  using env = fixture();
  const { store, taskId, state } = env;
  const approval = env.request(first, ["prepare", "host"]);
  env.open(approval);
  assert.equal(store.v2HostCheckRequest(taskId)?.pin.digest, digest);
  assert.throws(() => env.answer(approval, "cli"), {
    code: "approval-forbidden",
  });
  assert.throws(() => env.answer(approval, "operator-ui", false), {
    code: "invalid-params",
  });
  env.answer(approval);
  store.transitionV2Task(taskId, state().revision, {
    stage: "check",
    reason: "verification-retry",
  });
  const { binding, pin } = approval;
  const current = state();
  const authorization = store.v2HostCheckAuthorization(current, binding, pin);
  assert.ok(authorization);
  const batchId = store.beginV2HostCheck(current, binding, pin, run(approval), {
    index: 0,
    msbHome: null,
    authorization,
  });
  assert.match(store.v2HostCheckTamperDigest(taskId), /^[a-f0-9]{64}$/);
  const second = { index: 1, msbHome: "/tmp/host-msb", authorization, batchId };
  assert.throws(
    () =>
      store.beginV2HostCheck(current, binding, pin, run(approval, 1), second),
    { code: "approval-forbidden" },
  );
  store.finishV2HostCheck(current, batchId, pass, false, {
    status: "passed",
    result: { code: "passed" },
    last: false,
  });
  const runId = store.beginV2HostCheck(
    current,
    binding,
    pin,
    run(approval, 1),
    second,
  );
  assert.partialDeepStrictEqual(
    OrchestratorStore.inspectHostCheckJob(env.filename),
    {
      proposalId: batchId,
      runId,
      status: "running",
      msbHome: "/tmp/host-msb",
    },
  );
  assert.equal(store.nextStartableV2Task(), null);

  using reopened = openTestStore(env.filename);
  reopened.store.recoverHostCheck();
  reopened.store.recoverHostCheck(() => undefined);
  assert.equal(reopened.store.hostCheckJob()?.status, "running");
  const kill = t.mock.method(process, "kill", (pid: number, signal: number) => {
    assert.equal(pid, process.pid);
    assert.equal(signal, 0);
    throw Object.assign(new Error("Permission denied"), { code: "EPERM" });
  });
  reopened.store.recoverHostCheck();
  assert.equal(reopened.store.hostCheckJob()?.status, "running");
  assert.equal(kill.mock.callCount(), 1);
  let releases = 0;
  const recoverySlot = () => () => {
    releases++;
  };
  reopened.store.recoverHostCheck(recoverySlot);
  assert.equal(releases, 1);
  assert.equal(kill.mock.callCount(), 1);
  reopened.store.recoverHostCheck(() => assert.fail("Already interrupted"));
  assert.partialDeepStrictEqual(reopened.store.blockedHostCheck(), {
    proposalId: batchId,
    status: "interrupted",
    name: "host",
  });
  assert.equal(
    reopened.store.v2Task(taskId)?.holdReason,
    "host-check-interrupted",
  );
  const row = reopened.store.workflowRead((db) =>
    db.query("SELECT status FROM check_runs WHERE id = ?").get(runId),
  );
  assert.deepEqual(row, { status: "interrupted" });
  assert.throws(
    () => reopened.store.clearInterruptedHostCheck(batchId, "cli"),
    { code: "approval-forbidden" },
  );
  reopened.store.clearInterruptedHostCheck(batchId, "operator-ui");
  assert.equal(reopened.store.hostCheckJob(), null);
  const held = reopened.store.knownV2Task(taskId)!;
  assert.equal(held.holdReason, "host-check-interrupted");
  const resumed = reopened.store.resumeV2Task(
    taskId,
    held.revision,
    "operator-ui",
  )!;
  assert.equal(
    reopened.store.v2HostCheckAuthorization(resumed, binding, pin),
    undefined,
  );
  assert.equal(
    reopened.store.v2HostCheckCarryOverSource(resumed, binding),
    undefined,
  );
});

test("running v2 host jobs refuse Goal discard and operator Task mutations", () => {
  using env = fixture();
  const { store, state, taskId } = env;
  const approval = env.request();
  env.open(approval);
  env.answer(approval);
  const current = state();
  const goal = store.getGoal(current.goalId)!;
  const { binding, pin } = approval;
  const authorization = store.v2HostCheckAuthorization(current, binding, pin)!;
  store.beginV2HostCheck(current, binding, pin, run(approval), {
    index: 0,
    msbHome: null,
    authorization,
  });
  assert.throws(() => store.discardV2Goal(goal.id, goal.ref, "operator-ui"), {
    code: "host-check-blocked",
  });
  for (const action of ["withdraw", "resume", "approve-checks"] as const)
    assert.throws(
      () =>
        store.operatorV2TaskAction(
          taskId,
          current.revision,
          action,
          "operator-ui",
        ),
      { code: "host-check-blocked" },
    );
  assert.deepEqual(state(), current);
  assert.equal(store.v2GoalDiscardRequested(goal.id), false);
});

test("v2 host job lookup installs its partial index on an existing store", () => {
  using env = fixture();
  const version = env.store.workflowWrite((db) => {
    db.exec("DROP INDEX check_runs_host");
    return db.query("PRAGMA user_version").get();
  });
  using reopened = openTestStore(env.filename);
  const plan = reopened.store.workflowRead((db) => {
    assert.deepEqual(db.query("PRAGMA user_version").get(), version);
    return db
      .query<{ detail: string }>(
        `EXPLAIN QUERY PLAN SELECT id FROM check_runs
       WHERE location = 'host' AND status <> 'skipped' ORDER BY rowid DESC LIMIT 1`,
      )
      .all();
  });
  assert.ok(plan.some(({ detail }) => detail.includes("check_runs_host")));
  assert.equal(reopened.store.hostCheckJob(), null);
});

test("v2 host crash recovery between checks preserves the passed run", () => {
  using env = fixture();
  const { store, state, taskId } = env;
  const approval = env.request(first, ["prepare", "host"]);
  env.open(approval);
  env.answer(approval);
  const current = state();
  const { binding, pin } = approval;
  const authorization = store.v2HostCheckAuthorization(current, binding, pin)!;
  const batchId = store.beginV2HostCheck(current, binding, pin, run(approval), {
    index: 0,
    msbHome: null,
    authorization,
  });
  store.finishV2HostCheck(current, batchId, pass, false, {
    status: "passed",
    result: { code: "passed" },
    last: false,
  });
  using reopened = openTestStore(env.filename);
  reopened.store.recoverHostCheck(() => () => {});
  const row = reopened.store.workflowRead((db) =>
    db.query("SELECT status FROM check_runs WHERE id = ?").get(batchId),
  );
  assert.deepEqual(row, { status: "passed" });
  const events = reopened.store.listEvents({ subjectId: taskId, limit: 30 });
  assert.equal(
    events.filter(({ kind }) => kind === "host-check.v2-finished").length,
    1,
  );
  assert.partialDeepStrictEqual(
    events.find(({ kind }) => kind === "host-check.v2-settled")?.data,
    { status: "interrupted", beforeCheckIndex: 1 },
  );
});

test("v2 host request evidence requires a valid binding for the actual candidate", () => {
  using env = fixture();
  const { store, state, request } = env;
  store.workflowWrite((db, audit) => {
    const current = state();
    const approval = request();
    assert.throws(() =>
      saveV2HostCheckRequest(db, audit, current, request(revised)),
    );
    assert.throws(() =>
      saveV2HostCheckRequest(db, audit, current, {
        ...approval,
        binding: { ...approval.binding, reviewRuleVersion: "" },
      }),
    );
    saveV2HostCheckRequest(db, audit, current, approval);
  });
});

test("v2 host tamper snapshots ignore Task progress and track host authorization evidence", () => {
  using env = fixture();
  const { store, taskId, state } = env;
  const original = store.v2HostCheckTamperDigest(taskId);
  store.transitionV2Task(taskId, state().revision, {
    stage: "check",
    reason: "verification-retry",
  });
  store.workflowWrite((_db, audit) =>
    audit.append("task.question-answered", "task", taskId, {}),
  );
  assert.equal(store.v2HostCheckTamperDigest(taskId), original);
  env.open(env.request());
  const requested = store.v2HostCheckTamperDigest(taskId);
  assert.notEqual(requested, original);
  store.workflowWrite((db) =>
    db
      .query("UPDATE v2_check_evidence SET data = '{}' WHERE task_id = ?")
      .run(taskId),
  );
  assert.notEqual(store.v2HostCheckTamperDigest(taskId), requested);
});

test("v2 host tamper snapshots track the running Task's candidate binding", () => {
  using env = fixture();
  const { store, taskId, state } = env;
  const original = store.v2HostCheckTamperDigest(taskId);
  store.transitionV2Task(taskId, state().revision, {
    stage: "check",
    reason: "fixture-candidate-change",
    candidateCommit: revised,
  });
  assert.notEqual(store.v2HostCheckTamperDigest(taskId), original);
});

for (const boundary of [
  "reject",
  "clear",
  "blocking settle",
  "scope grant",
] as const) {
  test(`v2 host carry-over excludes approvals before a later ${boundary}`, () => {
    using env = fixture();
    const { store, state, taskId } = env;
    const approval = env.request();
    env.open(approval);
    env.answer(approval);
    store.transitionV2Task(taskId, state().revision, {
      stage: "check",
      reason: "fixture-revision",
      candidateCommit: revised,
    });
    const revision = env.request(revised);
    const source = store.v2HostCheckCarryOverSource(state(), revision.binding)!;
    assert.ok(source);
    if (boundary === "reject") {
      env.open(revision);
      env.answer(revision, "operator-ui", false, "reject");
      store.transitionV2Task(taskId, state().revision, {
        stage: "check",
        reason: "fixture-revision",
      });
    } else if (boundary === "scope grant") {
      store.workflowWrite((db, audit) =>
        db
          .query(
            `INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
         VALUES (?, ?, 'task.scope-granted', 'task', ?, '{}')`,
          )
          .run(crypto.randomUUID(), audit.at, taskId),
      );
    } else {
      const event = (
        {
          clear: "host-check.v2-cleared",
          "blocking settle": "host-check.v2-settled",
        } as const
      )[boundary];
      store.workflowWrite((_db, audit) =>
        audit.append(event, "task", taskId, {
          approvalId: "another-batch-approval",
          status: "interrupted",
        }),
      );
    }
    assert.equal(
      store.v2HostCheckCarryOverSource(state(), revision.binding),
      undefined,
    );
    env.open(revision);
    env.answer(revision);
    assert.equal(
      store.v2HostCheckCarryOverSource(state(), revision.binding)?.candidate,
      revised,
    );
  });
}

test("v2 host authorization checks the decision binding against the stored request", () => {
  using env = fixture();
  const { store, state, taskId } = env;
  const approval = env.request();
  env.open(approval);
  store.workflowWrite((db, audit) => {
    audit.append("host-check.v2-decided", "task", taskId, {
      decision: "approve",
      origin: "operator-ui",
      answerer: { kind: "human" },
      acknowledgeExposure: true,
      journalAttempt: state().journalAttempt,
      requestRevision: state().revision,
      requestDigest: contentDigest(approval),
      ...approval.binding,
      head: revised,
    });
    transitionV2Task(db, audit, taskId, state().revision, {
      stage: "check",
      holdReason: null,
      reason: "fixture-approval",
    });
  });
  const { binding, pin } = approval;
  assert.equal(store.v2HostCheckCarryOverSource(state(), binding), undefined);
  assert.equal(
    store.v2HostCheckAuthorization(state(), binding, pin),
    undefined,
  );
});

test("v2 host carry-over binds Task attempt and base and invalidates the direct source on fault", () => {
  using env = fixture();
  const { store, taskId, state } = env;
  const approval = env.request();
  env.open(approval);
  env.answer(approval);
  const { binding, pin } = approval;
  const direct = store.v2HostCheckAuthorization(state(), binding, pin)!;
  const firstRun = store.beginV2HostCheck(
    state(),
    binding,
    pin,
    run(approval),
    {
      index: 0,
      msbHome: null,
      authorization: direct,
    },
  );
  store.finishV2HostCheck(state(), firstRun, pass, false, {
    status: "passed",
    result: { code: "passed" },
    last: true,
  });
  assert.equal(
    store.v2HostCheckAuthorization(state(), binding, pin),
    undefined,
  );
  store.transitionV2Task(taskId, state().revision, {
    stage: "check",
    reason: "fixture-revision",
    candidateCommit: revised,
  });
  const revision = env.request(revised);
  const source = store.v2HostCheckCarryOverSource(state(), revision.binding)!;
  assert.equal(source.candidate, first);
  assert.equal(source.proposalId, direct.approvalId);
  assert.equal(
    store.v2HostCheckCarryOverSource(
      { ...state(), journalAttempt: 1 },
      revision.binding,
    ),
    undefined,
  );
  const newBase = "0".repeat(40);
  assert.equal(
    store.v2HostCheckCarryOverSource(
      { ...state(), baseMainCommit: newBase },
      { ...revision.binding, base: newBase },
    ),
    undefined,
  );
  const carriedPin = {
    ...revision.pin,
    carryOverDiff: { changedPaths: ["README.md"] },
    checks: revision.pin.checks.map((check) => ({
      ...check,
      carryOver: {
        ...carryOver,
        since: {
          proposalId: source.proposalId,
          changedPaths: [],
          declarationChanged: false,
          executableChanged: false,
          keychainChanged: false,
          environmentChanged: false,
          protectedPathsChanged: false,
        },
      },
    })),
  };
  const authorization = store.v2HostCheckAuthorization(
    state(),
    revision.binding,
    carriedPin,
  )!;
  assert.equal(authorization.carriedOverFrom, direct.approvalId);
  const carriedRun = store.beginV2HostCheck(
    state(),
    revision.binding,
    carriedPin,
    run(revision),
    {
      index: 0,
      msbHome: null,
      authorization,
    },
  );
  const fault = store.finishV2HostCheck(
    state(),
    carriedRun,
    {
      ...pass,
      exitStatus: null,
      failure: "setup",
    },
    false,
    { status: "error", result: { code: "host-fault" }, last: true },
  );
  assert.equal(fault, "host-check-fault");
  assert.partialDeepStrictEqual(store.blockedHostCheck(), {
    status: "host-fault",
    fault: "setup",
  });
  store.clearInterruptedHostCheck(carriedRun, "operator-ui");
  assert.equal(
    store.v2HostCheckCarryOverSource(state(), revision.binding),
    undefined,
  );
  assert.equal(state().holdReason, "host-check-fault");
});

test("v2 host carry-over requires a new clean rebase after retrying a carried batch", () => {
  using env = fixture();
  const { store, taskId, state } = env;
  const original = env.request();
  const approval = {
    ...original,
    pin: { ...original.pin, subjectDigest: digest },
  };
  env.open(approval);
  env.answer(approval);

  const next = env.request(revised, ["host"], 1);
  const binding = { ...next.binding, base: "0".repeat(40) };
  const pin = { ...next.pin, subjectDigest: digest };
  store.transitionV2Task(taskId, state().revision, {
    stage: "check",
    reason: "clean-rebase",
    baseMainCommit: binding.base,
    candidateCommit: binding.head,
    journalAttempt: 1,
  });
  const authorization = store.v2HostCheckAuthorization(state(), binding, pin);
  assert.ok(authorization?.carriedOverFrom);
  const runId = store.beginV2HostCheck(state(), binding, pin, run(next), {
    index: 0,
    msbHome: null,
    authorization,
  });
  store.finishV2HostCheck(state(), runId, pass, false, {
    status: "passed",
    result: { code: "passed" },
    last: true,
  });
  store.transitionV2Task(taskId, state().revision, {
    stage: "check",
    reason: "check-retry",
    journalAttempt: 2,
  });
  assert.equal(
    store.v2HostCheckAuthorization(state(), binding, pin),
    undefined,
  );

  const rebased = { ...binding, base: "1".repeat(40), head: "2".repeat(40) };
  store.transitionV2Task(taskId, state().revision, {
    stage: "check",
    reason: "clean-rebase",
    baseMainCommit: rebased.base,
    candidateCommit: rebased.head,
    journalAttempt: 3,
  });
  assert.deepEqual(
    store.v2HostCheckAuthorization(state(), rebased, {
      ...pin,
      digest: stderrDigest,
    }),
    authorization,
  );
});

test("v2 host start rolls back consumption and the run if its audit event fails", () => {
  using env = fixture();
  const { store, state } = env;
  const approval = env.request();
  env.open(approval);
  env.answer(approval);
  const { pin, binding } = approval;
  const authorization = store.v2HostCheckAuthorization(state(), binding, pin)!;
  store.workflowWrite((db) =>
    db.exec(`
    CREATE TRIGGER fail_host_check_audit BEFORE INSERT ON events
    WHEN NEW.kind = 'host-check.v2-started'
    BEGIN SELECT RAISE(ABORT, 'host-check audit unavailable'); END;
  `),
  );
  assert.throws(
    () =>
      store.beginV2HostCheck(state(), binding, pin, run(approval), {
        index: 0,
        msbHome: null,
        authorization,
      }),
    { code: "write-failed" },
  );
  assert.equal(store.hostCheckJob(), null);
  assert.equal(
    store.workflowRead((db) =>
      db.query("SELECT id FROM check_runs WHERE location = 'host'").get(),
    ),
    null,
  );
  assert.deepEqual(
    store.v2HostCheckAuthorization(state(), binding, pin),
    authorization,
  );
});

for (const decision of ["approve", "reject"] as const) {
  test(`a malformed stage record rejects host Check ${decision} without deciding the request`, async () => {
    using env = fixture();
    const { store, state, taskId } = env;
    env.open(env.request());
    corruptStageCollisions(store, taskId);
    const current = state();
    const request = store.v2HostCheckRequest(taskId);
    assert.ok(request);
    const before = store.listEvents({ limit: 100 });
    const evidence = () =>
      store.workflowRead((db) =>
        db
          .query(
            "SELECT * FROM v2_check_evidence WHERE task_id = ? ORDER BY revision, kind",
          )
          .all(taskId),
      );
    const priorEvidence = evidence();
    let wakes = 0;
    const reply = await taskHostCheckAction(
      store,
      {
        taskId,
        revision: current.revision,
        decision,
        approvalDigest: request.pin.digest,
        acknowledgeExposure: true,
      },
      {
        refreshV2HostCheckRequest: async (id) => store.v2HostCheckRequest(id),
        wakeV2HostCheck: () => {
          wakes++;
        },
      },
    );
    assert.deepEqual(state(), current);
    assert.deepEqual(store.v2HostCheckRequest(taskId), request);
    assert.deepEqual(evidence(), priorEvidence);
    assert.equal(wakes, 0);
    assert.deepEqual(reply, { error: { code: "invalid-params" } });
    const [rejection, ...events] = store.listEvents({ limit: 100 });
    assert.deepEqual(events, before);
    assert.partialDeepStrictEqual(rejection, {
      kind: "task.hold-command-rejected",
      subjectId: taskId,
      data: {
        revision: current.revision,
        request: {
          actor: "operator",
          origin: "operator-ui",
          route: `${decision}-host-check`,
        },
      },
    });
  });
}

test("v2 host start audits a malformed stage before consuming the approval", () => {
  using env = fixture();
  const { store, state, taskId } = env;
  const approval = env.request();
  env.open(approval);
  env.answer(approval);
  const { binding, pin } = approval;
  const approved = state();
  const authorization = store.v2HostCheckAuthorization(approved, binding, pin);
  assert.ok(authorization);
  corruptStageCollisions(store, taskId);
  assert.throws(
    () =>
      store.beginV2HostCheck(approved, binding, pin, run(approval), {
        index: 0,
        msbHome: null,
        authorization,
      }),
    { code: "stale-task-stage" },
  );
  assert.equal(store.hostCheckJob(), null);
  assert.equal(
    store.workflowRead((db) =>
      db.query("SELECT id FROM check_runs WHERE location = 'host'").get(),
    ),
    null,
  );
  assert.deepEqual(
    store
      .listEvents({ subjectId: taskId, limit: 100 })
      .filter(
        ({ kind }) =>
          kind === "host-check.v2-started" ||
          kind === "task.hold-command-rejected",
      )
      .map(({ kind }) => kind),
    ["task.hold-command-rejected"],
  );
});

for (const action of [
  "interrupt",
  "recover",
  "tampered",
  "host-fault",
  "quarantined interrupt",
] as const) {
  test(`v2 host Check settles a malformed stage record on ${action}`, () => {
    using env = fixture(2);
    const { store, state, taskId } = env;
    const sibling = store.proposeTask(
      {
        goalId: state().goalId,
        title: "Sibling Task",
        description: "",
        acceptance: ["Continue after the host check"],
        paths: ["docs/sibling.md"],
        actor: "Executor",
        profile: "base",
        dependsOn: [],
        budgets,
      },
      { kind: "host" },
    );
    assert.equal(sibling.status, "registered");

    const approval = env.request();
    env.open(approval);
    env.answer(approval);
    const approved = state();
    const { binding, pin } = approval;
    const authorization = store.v2HostCheckAuthorization(
      approved,
      binding,
      pin,
    )!;
    const runId = store.beginV2HostCheck(
      approved,
      binding,
      pin,
      run(approval),
      {
        index: 0,
        msbHome: null,
        authorization,
      },
    );
    assert.equal(store.nextStartableV2Task(), null);
    corruptStageCollisions(store, taskId);
    const corrupted = state();

    if (action === "recover") store.close();
    using recovered =
      action === "recover" ? openTestStore(env.filename) : undefined;
    const active = recovered?.store ?? store;
    assert.equal(active.hostCheckJob()?.status, "running");
    const finish = (
      outcome: HostCheckOutcome,
      tampered: boolean,
      code: string,
    ) =>
      store.finishV2HostCheck(approved, runId, outcome, tampered, {
        status: "error",
        result: { code },
        last: true,
      });

    const blocked = action === "tampered" || action === "host-fault";
    if (blocked) {
      const tampered = action === "tampered";
      const outcome: HostCheckOutcome = tampered
        ? pass
        : { ...pass, failure: "setup" };
      assert.equal(
        finish(outcome, tampered, action),
        tampered ? "host-check-tampered" : "host-check-fault",
      );
    } else if (action === "recover") {
      let released = false;
      active.recoverHostCheck(() => () => {
        released = true;
      });
      assert.equal(released, true);
    } else {
      if (action === "quarantined interrupt") {
        store.workflowWrite((db) =>
          db.exec(`CREATE TRIGGER reject_host_finish BEFORE INSERT ON events
            WHEN NEW.kind = 'host-check.v2-finished'
            BEGIN SELECT RAISE(ABORT, 'injected host finish audit failure'); END`),
        );
        assert.throws(() => finish(pass, true, "tampered"), {
          code: "write-failed",
        });
        assert.equal(store.hostCheckJob()?.status, "running");
      }
      active.interruptV2HostChecks(approved, runId);
    }

    const status = blocked ? action : "interrupted";
    assert.partialDeepStrictEqual(active.blockedHostCheck(), {
      proposalId: runId,
      status,
    });
    assert.deepEqual(
      active.workflowRead((db) =>
        db.query("SELECT status FROM check_runs WHERE id = ?").get(runId),
      ),
      { status: blocked ? "error" : "interrupted" },
    );
    const events = active.listEvents({ subjectId: taskId, limit: 30 });
    const settlements = events.filter(
      ({ kind }) => kind === "host-check.v2-settled",
    );
    assert.equal(settlements.length, 1);
    assert.partialDeepStrictEqual(settlements[0]?.data, {
      proposalId: runId,
      status,
      ...(!blocked && { interruptedRunId: runId }),
    });
    const finishes = events.filter(
      ({ kind }) => kind === "host-check.v2-finished",
    );
    assert.equal(finishes.length, blocked ? 1 : 0);
    if (blocked)
      assert.partialDeepStrictEqual(finishes[0]?.data, {
        runId,
        tampered: action === "tampered",
      });
    const rejections = events.filter(
      ({ kind }) => kind === "task.hold-command-rejected",
    );
    assert.equal(rejections.length, 1);
    assert.partialDeepStrictEqual(rejections[0]?.data, {
      revision: approved.revision,
      request: { actor: "host", route: "stage-record" },
    });
    assert.deepEqual(active.knownV2Task(taskId), corrupted);

    if (action === "quarantined interrupt") {
      assert.throws(() => active.workflowWrite(() => {}), {
        code: "write-failed",
      });
      active.close();
    }
    using reopened =
      action === "quarantined interrupt"
        ? openTestStore(env.filename)
        : undefined;
    const cleared = reopened?.store ?? active;
    assert.deepEqual(cleared.clearInterruptedHostCheck(runId, "operator-ui"), {
      id: runId,
    });
    assert.equal(cleared.hostCheckJob(), null);
    assert.equal(cleared.nextStartableV2Task()?.taskId, sibling.taskId);
    assert.equal(cleared.beginV2Stage(sibling.taskId, 0), true);
  });
}
