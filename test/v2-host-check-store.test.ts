import assert from "node:assert/strict";
import { test } from "node:test";
import type { CheckRunStart } from "../src/local-orchestrator/check-runner.ts";
import type { HostCheckOutcome } from "../src/local-orchestrator/host-check-run.ts";
import { goalAcceptanceTask } from "../src/local-orchestrator/next-task.ts";
import { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import {
  saveV2HostCheckRequest,
  type V2HostCheckRequest,
} from "../src/local-orchestrator/v2-host-check-store.ts";
import { transitionV2Task } from "../src/local-orchestrator/workflow-store.ts";
import {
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
const pass: HostCheckOutcome = {
  exitStatus: 0,
  durationMs: 1,
  timedOut: false,
  stdoutDigest,
  stderrDigest,
  tail: "",
};

function fixture() {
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
        maxTasks: 1,
        budgets: { maxRetries: 3, maxExecutionMs: 1000, maxTokens: 500 },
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
    return store.v2Task(taskId)!;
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
  ) {
    store.answerV2HostCheck(taskId, state().revision, {
      origin,
      decision: "approve",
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
  let releases = 0;
  const recoverySlot = () => () => {
    releases++;
  };
  reopened.store.recoverHostCheck(recoverySlot);
  assert.equal(reopened.store.hostCheckJob()?.status, "running");
  assert.equal(releases, 1);
  t.mock.method(process, "kill", (pid: number, signal: number) => {
    assert.equal(pid, process.pid);
    assert.equal(signal, 0);
    throw Object.assign(new Error("No such process"), { code: "ESRCH" });
  });
  reopened.store.recoverHostCheck(recoverySlot);
  assert.equal(releases, 2);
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
  const held = reopened.store.v2Task(taskId)!;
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
