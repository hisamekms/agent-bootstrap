import { join } from "node:path";
import { pinnedCheckConfiguration } from "../src/local-orchestrator/check-approval.ts";
import { projectInbox } from "../src/local-orchestrator/inbox.ts";
import { fixtureGit } from "./config-fixture.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  heldDiagnosisContext,
  investigatorRecoverySnapshot,
  scopeRoute,
  v2Diagnosis,
  v2InvestigatorRun,
  v2InvestigatorRunView,
} from "../src/local-orchestrator/investigator-store.ts";
import {
  operatorGoal,
  operatorNow,
  operatorTask,
} from "../src/local-orchestrator/operator-read.ts";
import { DEFAULT_TASK_RECOVERY_BUDGET } from "../src/local-orchestrator/stop-reasons.ts";
import {
  OrchestratorStoreError,
  type OrchestratorStore,
} from "../src/local-orchestrator/store.ts";
import {
  type WorkflowAudit,
  deferV2GoalWithdrawal,
  recordV2MergeResult,
  recordV2RecoveryAttempt,
  recordV2RecoveryDuration,
  saveV2CheckEvidence,
  transitionV2Task,
  v2CheckApprovalRequest,
  v2CarrySourceRequiresHumanReview,
  v2CarriedRuleReviewTuple,
  v2ChecksCurrent,
  v2HumanMergeAuthorization,
  v2LatestReviewDecision,
  v2MergeApproval,
  v2MergeAuthorization,
  v2MergeTuple,
  v2RecoveryWait,
  v2RebaseApprovalSource,
  v2ReviewTierEvidence,
  v2RecoverySnapshot,
  v2UnresolvedMergeIntents,
} from "../src/local-orchestrator/workflow-store.ts";
import {
  corruptGoalStatus,
  orchestratorFixture,
} from "./local-orchestrator-fixture.ts";
import { taskWorkState } from "../src/operator-ui/web/work-state.ts";
import { reviewedPrDescription } from "../src/publish/review-evidence.ts";

const budgets = { maxExecutionMs: 1000, maxRetries: 2, maxTokens: 500 };
const base = "a".repeat(40);
const head = "b".repeat(40);

function registerGoal(store: OrchestratorStore, dependsOn?: string[]) {
  const goal = store.proposeGoal(
    {
      title: "Read saved records",
      description: "",
      acceptance: ["Keep the saved evidence"],
      scope: {
        paths: ["docs/"],
        profiles: ["base"],
        actors: ["Executor"],
        maxTasks: 2,
        budgets,
      },
      ...(dependsOn && { dependsOn }),
    },
    { kind: "operator" },
  );
  const { goalId } = store.decide(goal.id, {
    digest: goal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  assert.ok(goalId);
  return goalId;
}

function registerTask(store: OrchestratorStore, goalId: string, name: string) {
  const receipt = store.proposeTask(
    {
      goalId,
      title: name,
      description: "",
      acceptance: ["Keep the Task readable"],
      paths: [`docs/${name}.md`],
      actor: "Executor",
      profile: "base",
      dependsOn: [],
      budgets,
    },
    { kind: "host" },
  );
  assert.equal(receipt.status, "registered");
  return receipt.taskId;
}

function fixtureWithTasks() {
  const fixture = orchestratorFixture("db-read-boundary-");
  fixture.store.configureWorkflow("v2");
  const goalId = registerGoal(fixture.store);
  const taskId = registerTask(fixture.store, goalId, "one");
  const siblingId = registerTask(fixture.store, goalId, "two");
  return { ...fixture, goalId, taskId, siblingId };
}

const attempt = {
  kind: "transient-stage-retry",
  cause: { stage: "implement", target: "Executor", evidence: "d".repeat(64) },
} as const;

for (const [
  label,
  savedAttempt,
  elapsedMs,
  durationResult,
  validBudget,
  validInvestigator,
] of [
  ["future attempt", { ...attempt, kind: "future-retry" }, 2, 5, true, false],
  ["numeric stageRun", { ...attempt, stageRun: 3 }, 2, 5, true, true],
  ["null stageRun", { ...attempt, stageRun: null }, 2, 5, true, true],
  ["string waitMs", { ...attempt, waitMs: "5" }, 2, 5, true, true],
  ["null waitMs", { ...attempt, waitMs: null }, 2, 5, true, true],
  ["null elapsedMs", attempt, null, 3, true, false],
  ["negative elapsedMs", attempt, -2, 1, false, false],
  ["string elapsedMs", attempt, "2", "23", false, false],
  ["fractional elapsedMs", attempt, 2.5, 5.5, false, false],
] as const) {
  test(`recovery history keeps ${label}`, () => {
    using f = fixtureWithTasks();
    const { store, taskId, siblingId } = f;
    const state = store.knownV2Task(taskId)!;
    store.workflowWrite((db) =>
      db
        .query("INSERT INTO v2_recovery VALUES (?, ?)")
        .run(taskId, JSON.stringify({ attempts: [savedAttempt], elapsedMs })),
    );
    const usage = { attempts: 1, elapsedMs: elapsedMs ?? 0 };
    assert.deepEqual(store.v2TaskOperatorView(taskId)?.recoveryUsage, usage);
    assert.deepEqual(
      operatorTask(store, taskId)?.workflow?.recoveryUsage,
      usage,
    );
    const now = operatorNow({ store, target: "fixture" });
    assert.deepEqual(
      now.goals.entries.flatMap(({ tasks }) => tasks.map(({ id }) => id)),
      [taskId, siblingId],
    );
    assert.deepEqual(
      store.workflowRead((db) => investigatorRecoverySnapshot(db, taskId)),
      validInvestigator ? { attempts: [savedAttempt], elapsedMs } : null,
    );
    store.workflowWrite((db, audit) => {
      const account = () =>
        recordV2RecoveryAttempt(
          db,
          audit,
          taskId,
          DEFAULT_TASK_RECOVERY_BUDGET,
          attempt,
        );
      if (validBudget) assert.equal(account().ok, true);
      else assert.throws(account, RangeError);
    });
    store.workflowWrite((db, audit) =>
      recordV2RecoveryDuration(db, audit, state, 3),
    );
    assert.deepEqual(
      store.workflowRead((db) => v2RecoverySnapshot(db, taskId)),
      {
        attempts: validBudget ? [savedAttempt, attempt] : [savedAttempt],
        elapsedMs: durationResult,
      },
    );
  });
}

for (const [attempts, count] of [
  [[1], 1],
  ["x", 1],
  [{ length: 4 }, 4],
] as const) {
  test(`recovery display uses the saved length for ${JSON.stringify(attempts)}`, () => {
    using f = fixtureWithTasks();
    const { store, taskId, siblingId } = f;
    const state = store.knownV2Task(taskId)!;
    store.workflowWrite((db) =>
      db
        .query("INSERT INTO v2_recovery VALUES (?, ?)")
        .run(taskId, JSON.stringify({ attempts })),
    );
    assert.deepEqual(store.v2TaskOperatorView(taskId)?.recoveryUsage, {
      attempts: count,
      elapsedMs: 0,
    });
    assert.deepEqual(operatorTask(store, taskId)?.workflow?.recoveryUsage, {
      attempts: count,
      elapsedMs: 0,
    });
    // main と違う。決定 2026-12-23 による。
    const now = operatorNow({ store, target: "fixture" });
    assert.deepEqual(
      now.goals.entries.flatMap(({ tasks }) => tasks.map(({ id }) => id)),
      [taskId, siblingId],
    );
    assert.equal(
      store.workflowRead((db) => investigatorRecoverySnapshot(db, taskId)),
      null,
    );
    store.workflowWrite((db, audit) => {
      assert.throws(
        () =>
          recordV2RecoveryAttempt(
            db,
            audit,
            taskId,
            DEFAULT_TASK_RECOVERY_BUDGET,
            attempt,
          ),
        TypeError,
      );
      recordV2RecoveryDuration(db, audit, state, 3);
    });
    assert.deepEqual(
      store.workflowRead((db) => v2RecoverySnapshot(db, taskId)),
      {
        attempts,
        elapsedMs: 3,
      },
    );
  });
}

test("Now counts a retry with a saved stage and incomplete cause metadata", () => {
  using f = fixtureWithTasks();
  const { store, taskId } = f;
  const current = store.knownV2Task(taskId)!;
  assert.ok(
    store.transitionV2Task(taskId, current.revision, {
      stage: "implement",
      baseMainCommit: base,
      reason: "fixture",
    }),
  );
  store.workflowWrite((db, audit) => {
    audit.append("task.stage-started", "task", taskId, { stage: "implement" });
    db.query("INSERT INTO v2_recovery VALUES (?, ?)").run(
      taskId,
      JSON.stringify({
        attempts: [
          { kind: "transient-stage-retry", cause: { stage: "implement" } },
        ],
      }),
    );
  });
  const now = operatorNow({ store, target: "fixture" });
  assert.partialDeepStrictEqual(
    now.goals.entries
      .flatMap(({ tasks }) => tasks)
      .find(({ id }) => id === taskId),
    { state: "running", note: "再試行 1回目" },
  );
});

for (const data of ["null", "{}", "{"]) {
  test(`missing recovery counts still reject the Task read for ${data}`, () => {
    using f = fixtureWithTasks();
    f.store.workflowWrite((db) => {
      db.exec("PRAGMA ignore_check_constraints = ON");
      try {
        db.query("INSERT INTO v2_recovery VALUES (?, ?)").run(f.taskId, data);
      } finally {
        db.exec("PRAGMA ignore_check_constraints = OFF");
      }
    });
    assert.throws(() => f.store.v2TaskOperatorView(f.taskId), {
      code: "read-failed",
    });
    // main と違う。決定 2026-12-23 による。
    assert.doesNotThrow(() => {
      const now = operatorNow({ store: f.store, target: "fixture" });
      assert.deepEqual(
        now.goals.entries.flatMap(({ tasks }) => tasks.map(({ id }) => id)),
        [f.taskId, f.siblingId],
      );
    });
  });
}

test("an unknown unheld stage shows as the operator's turn", () => {
  using f = fixtureWithTasks();
  f.store.workflowWrite((db) => {
    db.exec("PRAGMA ignore_check_constraints = ON");
    try {
      db.query(
        "UPDATE task_stages SET stage = 'future-stage', revision = revision + 1 WHERE task_id = ?",
      ).run(f.taskId);
    } finally {
      db.exec("PRAGMA ignore_check_constraints = OFF");
    }
  });
  const task = operatorTask(f.store, f.taskId);
  assert.ok(task);
  assert.equal(task.workflow?.stage, "future-stage");
  assert.equal(task.workflow?.holdReason, null);
  assert.equal(f.store.knownV2Task(f.taskId), null);
  // main と違う。決定 2026-12-23 による。
  assert.equal(
    taskWorkState(task, {
      needsDecision: false,
      blocked: false,
      running: false,
    }),
    "yours",
  );
});

for (const [fields, waitingFor, nextAutomatic] of [
  [{}, "investigator", "investigator-result"],
  [{ attachment: null }, "investigator", "investigator-result"],
  [{ attachment: 0 }, "investigator", "investigator-result"],
  [{ attachment: false }, "investigator", "investigator-result"],
  [{ attachment: "false" }, "host-error", null],
  [{ attachment: 7 }, "host-error", null],
  [{ attachment: true }, "host-error", null],
] as const) {
  test(`Investigator run displays saved fields ${JSON.stringify(fields)}`, () => {
    using f = fixtureWithTasks();
    const { store, taskId } = f;
    const state = store.transitionV2Task(
      taskId,
      store.knownV2Task(taskId)!.revision,
      {
        stage: "implement",
        baseMainCommit: base,
        holdReason: "host-error",
        reason: "host-error",
      },
    );
    assert.ok(state);
    const at = store.workflowWrite((db, audit) => {
      audit.append("task.investigator-started", "task", taskId, {
        revision: state.revision,
        ...fields,
      });
      assert.deepEqual(v2InvestigatorRunView(db, state), {
        at: audit.at,
        ...fields,
      });
      return audit.at;
    });
    const view = store.v2TaskOperatorView(taskId);
    assert.deepEqual(view?.investigator, { since: at, ...fields });
    assert.partialDeepStrictEqual(view?.wait, { waitingFor, nextAutomatic });
  });
}

for (const metadata of [
  {},
  { operationId: 7, head: 11, base: false, number: "4" },
]) {
  test(`damaged merge intent still defers Goal withdrawal (${Object.keys(metadata).length} fields)`, () => {
    using f = fixtureWithTasks();
    const { store, taskId, siblingId, goalId } = f;
    store.workflowWrite((_, audit) =>
      audit.append("task.publish-authorized", "task", taskId, {
        step: "merge",
        ...metadata,
      }),
    );
    const state = store.knownV2Task(taskId)!;
    store.workflowRead((db) => {
      assert.equal(v2UnresolvedMergeIntents(db, taskId).length, 1);
      assert.equal(deferV2GoalWithdrawal(db, state), true);
    });
    assert.equal(store.v2GoalDiscardTaskCount(goalId), 1);
    assert.equal(
      store.discardV2Goal(goalId, store.getGoal(goalId)!.ref, "operator-ui")
        .status,
      "discarding",
    );
    assert.deepEqual(store.v2Task(taskId), state);
    assert.equal(store.v2Task(siblingId)?.holdReason, "withdraw-pending");
  });
}

test("a merge result retains a partial destination and an unfamiliar method", () => {
  using f = fixtureWithTasks();
  const { store, taskId } = f;
  const intent = {
    step: "merge",
    operationId: "one",
    head,
    base,
    number: 4,
    destination: { repository: "owner/repo" },
    method: "future-method",
  };
  store.workflowWrite((db, audit) => {
    audit.append("task.publish-authorized", "task", taskId, intent);
    recordV2MergeResult(
      audit,
      taskId,
      v2UnresolvedMergeIntents(db, taskId)[0]!,
      { state: "open", accepted: false },
    );
    assert.deepEqual(v2UnresolvedMergeIntents(db, taskId), []);
  });
  assert.deepEqual(store.listEvents({ subjectId: taskId, limit: 1 })[0]?.data, {
    ...intent,
    state: "open",
    accepted: false,
  });
});

for (const [reviewDigest, carriedFrom, trigger] of [
  [7, null, "human"],
  ["saved-digest", "saved-authorization", null],
  ["saved-digest", 0, null],
] as const) {
  test(`human merge authorization validates the saved carry reference ${JSON.stringify(carriedFrom)}`, () => {
    using f = fixtureWithTasks();
    const { store, taskId } = f;
    const checkVersion = "c".repeat(64);
    store.configureV2MergeVersions(
      () => ({ checkVersion }),
      () => undefined,
    );
    const current = store.knownV2Task(taskId)!;
    const state = store.transitionV2Task(taskId, current.revision, {
      stage: "merge-queue",
      reason: "fixture",
      baseMainCommit: base,
      candidateCommit: head,
      candidateDigest: "d".repeat(64),
      prNumber: 4,
      checkDigest: checkVersion,
    });
    assert.ok(state);
    const versions = store.v2MergeVersions(state);
    const tuple = v2MergeTuple(state, versions.reviewRulesVersion);
    const origin = "operator-ui";
    const method = "merge";
    const { id, approvalId } = store.workflowWrite((_, audit) => {
      const answerer = { kind: "human" };
      const approvalId = audit.append("task.operator-action", "task", taskId, {
        ...tuple,
        action: "approve",
        answerer,
        origin,
      });
      const id = audit.append("task.merge-authorized", "task", taskId, {
        approvalId,
        answerer,
        origin,
        method,
        tuple,
        reviewDigest,
        carriedFrom,
      });
      return { id, approvalId };
    });
    const { approval, authorization } = store.workflowRead((db) => ({
      approval: v2MergeApproval(db, state, versions),
      authorization: v2MergeAuthorization(db, state, versions),
    }));
    assert.equal(approval?.id, approvalId);
    assert.deepEqual(
      authorization,
      trigger && { id, origin, method, reviewDigest, carriedFrom, trigger },
    );
  });
}

const carryTuples = [
  { base, head, journalAttempt: 1 },
  { base: "c".repeat(40), head: "d".repeat(40), journalAttempt: 2 },
  { base: "e".repeat(40), head: "f".repeat(40), journalAttempt: 3 },
].map((tuple) => ({
  ...tuple,
  prNumber: 4,
  checkVersion: "saved-check",
  reviewRulesVersion: "saved-rules",
}));

type CarryTuple = (typeof carryTuples)[number];

const humanCarryDecision = {
  action: "approve",
  answerer: { kind: "human" },
  origin: "operator-ui",
};
const ruleCarryDecision = {
  answerer: { kind: "rule", rule: "ai-tier" },
  aiReviewRunId: "saved-review",
  goalAutoMergeRevision: 3,
};

function appendCarryApproval(
  audit: WorkflowAudit,
  taskId: string,
  kind: "human" | "rule",
  tuple: CarryTuple,
  fields: object = {},
) {
  const data = {
    ...tuple,
    patchId: "identical-patch",
    ...(kind === "human" ? humanCarryDecision : ruleCarryDecision),
    ...fields,
  };
  const id = audit.append(
    kind === "human" ? "task.operator-action" : "task.rule-approval",
    "task",
    taskId,
    data,
  );
  return { id, kind, data, ready: 0 };
}

function appendCarryRebase(
  audit: WorkflowAudit,
  taskId: string,
  source: { id: string; data: CarryTuple },
  target: CarryTuple,
  fields: object = {},
  kind: "task.base-updated" | "task.merge-ready" = "task.base-updated",
) {
  return audit.append(kind, "task", taskId, {
    previousBase: source.data.base,
    base: target.base,
    head: target.head,
    journalAttempt: target.journalAttempt,
    carryApprovalId: source.id,
    ...fields,
  });
}

function appendCarryAuthorization(
  audit: WorkflowAudit,
  taskId: string,
  approval: { id: string; data: CarryTuple },
  carriedFrom: string | null,
  fields: object = {},
) {
  const {
    base,
    head,
    journalAttempt,
    prNumber,
    checkVersion,
    reviewRulesVersion,
  } = approval.data;
  return audit.append("task.merge-authorized", "task", taskId, {
    approvalId: approval.id,
    answerer: humanCarryDecision.answerer,
    origin: "operator-ui",
    method: "squash",
    reviewDigest: "saved-digest",
    tuple: {
      base,
      head,
      journalAttempt,
      prNumber,
      checkVersion,
      reviewRulesVersion,
    },
    carriedFrom,
    ...fields,
  });
}

for (const hops of [1, 2]) {
  test(`human approval carry chain resolves ${hops} rebase(s)`, () => {
    using f = fixtureWithTasks();
    const { store, taskId } = f;
    store.workflowWrite((db, audit) => {
      let approval = appendCarryApproval(
        audit,
        taskId,
        "human",
        carryTuples[0]!,
      );
      let authorization = appendCarryAuthorization(
        audit,
        taskId,
        approval,
        null,
      );
      for (const tuple of carryTuples.slice(1, hops + 1)) {
        appendCarryRebase(audit, taskId, approval, tuple);
        approval = appendCarryApproval(audit, taskId, "human", tuple, {
          carriedFrom: approval.id,
          answerer: { kind: "human", carried: true },
        });
        const carriedFrom = authorization;
        authorization = appendCarryAuthorization(
          audit,
          taskId,
          approval,
          carriedFrom,
        );
        assert.deepEqual(v2HumanMergeAuthorization(db, taskId, approval), {
          id: authorization,
          method: "squash",
          origin: "operator-ui",
          reviewDigest: "saved-digest",
          carriedFrom,
        });
      }
    });
  });
}

for (const [label, damage] of [
  ["missing rebase", { missingRebase: true }],
  ["rebase points to another approval", { otherRebaseApproval: true }],
  ["rebase head mismatch", { rebase: { head: "9".repeat(40) } }],
  [
    "rebase previousBase mismatch",
    { rebase: { previousBase: "9".repeat(40) } },
  ],
  ["rebase attempt mismatch", { rebase: { journalAttempt: 3 } }],
  ["rebase base mismatch", { rebase: { base: "9".repeat(40) } }],
  ["rebase after carried approval", { lateRebase: true }],
  ["rebase before source approval", { earlyRebase: true }],
  ["rebase on another Task", { otherTaskRebase: true }],
  ["rebase kind mismatch", { wrongRebaseKind: true }],
  ["patchId mismatch", { approval: { patchId: "different-patch" } }],
  [
    "empty source patchId",
    { source: { patchId: "" }, approval: { patchId: "" } },
  ],
  [
    "non-string source patchId",
    { source: { patchId: 7 }, approval: { patchId: 7 } },
  ],
  [
    "reviewRulesVersion mismatch",
    { source: { reviewRulesVersion: "old-rules" } },
  ],
  ["prNumber mismatch", { source: { prNumber: 5 } }],
  ["source revised", { source: { action: "revise" } }],
  ["non-human source answerer", { source: { answerer: { kind: "rule" } } }],
  ["different source origin", { source: { origin: "concierge" } }],
  ["source subject kind is not Task", { nonTaskSource: true }],
  ["invalid source tuple", { source: { head: "invalid-commit" } }],
  ["invalid carried tuple", { target: { head: "invalid-commit" } }],
  ["attempt gap", { attemptGap: true }],
  ["missing source approval", { missingApproval: true }],
  [
    "source authorization after carried authorization",
    { lateAuthorization: true },
  ],
  [
    "authorization points to an approval event",
    { approvalAsAuthorization: true },
  ],
  [
    "approval points to an authorization event",
    { authorizationAsApproval: true },
  ],
  ["method mismatch", { authorization: { method: "merge" } }],
  [
    "reviewDigest mismatch",
    { authorization: { reviewDigest: "other-digest" } },
  ],
  ["origin mismatch", { authorization: { origin: "cli" } }],
  ["source on another Task", { otherTask: true }],
  ["source is a rule approval", { ruleSource: true }],
  ["approval points to itself", { selfApproval: true }],
  ["authorization points to itself", { selfAuthorization: true }],
] as const) {
  test(`human approval carry rejects ${label}`, () => {
    using f = fixtureWithTasks();
    const { store, taskId, siblingId } = f;
    const carriedId = store.workflowWrite((db, audit) => {
      const sourceTask = "otherTask" in damage ? siblingId : taskId;
      const source = appendCarryApproval(
        audit,
        sourceTask,
        "ruleSource" in damage ? "rule" : "human",
        carryTuples[0]!,
        "source" in damage ? damage.source : {},
      );
      const requested = {
        ...("attemptGap" in damage ? carryTuples[2]! : carryTuples[1]!),
        ...("target" in damage && damage.target),
      };
      const sourceAuthorization = appendCarryAuthorization(
        audit,
        taskId,
        source,
        null,
      );
      const rebase = () => {
        const otherApproval =
          "otherRebaseApproval" in damage
            ? appendCarryApproval(audit, taskId, "human", carryTuples[0]!).id
            : source.id;
        const id = appendCarryRebase(
          audit,
          "otherTaskRebase" in damage ? siblingId : sourceTask,
          source,
          requested,
          {
            carryApprovalId: otherApproval,
            ...("rebase" in damage && damage.rebase),
          },
          "wrongRebaseKind" in damage
            ? "task.merge-ready"
            : "task.base-updated",
        );
        if ("earlyRebase" in damage) {
          db.exec("DROP TRIGGER events_no_update");
          db.query("UPDATE events SET rowid = 0 WHERE id = ?").run(id);
        }
      };
      if (
        !("missingRebase" in damage) &&
        !("lateRebase" in damage) &&
        !("selfApproval" in damage)
      )
        rebase();
      const carried = appendCarryApproval(audit, taskId, "human", requested, {
        carriedFrom:
          "missingApproval" in damage
            ? "absent-approval"
            : "authorizationAsApproval" in damage
              ? sourceAuthorization
              : source.id,
        answerer: { kind: "human", carried: true },
        ...("approval" in damage && damage.approval),
      });
      if ("lateRebase" in damage) rebase();
      if ("earlyRebase" in damage) {
        // rebase rowid was moved below the source when it was appended.
      }
      if ("nonTaskSource" in damage) {
        db.exec("DROP TRIGGER events_no_update");
        db.query("UPDATE events SET subject_kind = 'goal' WHERE id = ?").run(
          source.id,
        );
      }
      if ("selfApproval" in damage)
        appendCarryRebase(audit, taskId, carried, requested);
      const authorization = appendCarryAuthorization(
        audit,
        taskId,
        carried,
        "approvalAsAuthorization" in damage
          ? source.id
          : "selfApproval" in damage
            ? appendCarryAuthorization(audit, taskId, carried, null)
            : sourceAuthorization,
        "authorization" in damage ? damage.authorization : {},
      );
      if ("selfApproval" in damage || "selfAuthorization" in damage) {
        const id = "selfApproval" in damage ? carried.id : authorization;
        db.exec("DROP TRIGGER events_no_update");
        db.query(
          "UPDATE events SET data = json_set(data, '$.carriedFrom', id) WHERE id = ?",
        ).run(id);
      }
      if ("lateAuthorization" in damage) {
        // 参照と承認の組を保ったまま、監査上の順序だけを逆にする。
        db.exec("DROP TRIGGER events_no_update");
        db.query(
          "UPDATE events SET rowid = (SELECT max(rowid) + 1 FROM events) WHERE id = ?",
        ).run(sourceAuthorization);
      }
      return carried.id;
    });
    const { latest, authorization } = store.workflowRead((db) => {
      const latest = v2LatestReviewDecision(db, taskId);
      return {
        latest,
        authorization: latest && v2HumanMergeAuthorization(db, taskId, latest),
      };
    });
    assert.ok(latest);
    assert.equal(latest.id, carriedId);
    assert.equal(latest.kind, "human");
    assert.equal(authorization, null);
  });
}

for (const [label, damage] of [
  ["intact chain", {}],
  ["missing rebase", { missingRebase: true }],
  ["review run mismatch", { source: { aiReviewRunId: "old-review" } }],
  ["Goal revision mismatch", { source: { goalAutoMergeRevision: 2 } }],
  ["human source", { humanSource: true }],
  ["checkVersion mismatch", { source: { checkVersion: "old-check" } }],
  ["broken earlier link", { brokenEarlierLink: true }],
] as const) {
  test(`rule approval carry uses the correct review tuple: ${label}`, async () => {
    using f = fixtureWithTasks();
    const { store, taskId, root } = f;
    const original = carryTuples[0]!;
    const current = carryTuples[2]!;
    const intact = label === "intact chain";
    const state = {
      ...store.knownV2Task(taskId)!,
      baseMainCommit: current.base,
      candidateCommit: current.head,
      journalAttempt: current.journalAttempt,
      prNumber: current.prNumber,
    };
    const appendPass = (
      audit: WorkflowAudit,
      tuple: CarryTuple,
      digest: string,
    ) =>
      audit.append("task.ai-review-passed", "task", taskId, {
        base: tuple.base,
        head: tuple.head,
        journalAttempt: tuple.journalAttempt,
        run: ruleCarryDecision.aiReviewRunId,
        prDescriptionDigest: digest,
      });
    const approval = store.workflowWrite((db, audit) => {
      appendPass(audit, original, "original-description");
      let source = appendCarryApproval(
        audit,
        taskId,
        "humanSource" in damage ? "human" : "rule",
        original,
        "source" in damage ? damage.source : {},
      );
      let target = { ...current, journalAttempt: 2 };
      if (intact || "brokenEarlierLink" in damage) {
        const middle = carryTuples[1]!;
        if (intact) appendCarryRebase(audit, taskId, source, middle);
        source = appendCarryApproval(audit, taskId, "rule", middle, {
          carriedFrom: source.id,
        });
        target = current;
      }
      if (!("missingRebase" in damage))
        appendCarryRebase(audit, taskId, source, target);
      const approval = appendCarryApproval(audit, taskId, "rule", target, {
        carriedFrom: source.id,
      });
      assert.deepEqual(
        v2CarriedRuleReviewTuple(db, taskId, approval),
        intact ? original : null,
      );
      return approval;
    });
    const currentState = {
      ...state,
      journalAttempt: approval.data.journalAttempt,
    };
    assert.deepEqual(
      await reviewedPrDescription(store, root, currentState, approval),
      intact
        ? { digest: "original-description", reviewedObservedContent: false }
        : { digest: null },
    );
    store.workflowWrite((_, audit) =>
      appendPass(audit, approval.data, "current-description"),
    );
    assert.deepEqual(
      await reviewedPrDescription(store, root, currentState, approval),
      {
        digest: intact ? "original-description" : "current-description",
        reviewedObservedContent: false,
      },
    );
  });
}

const malformedCarryMarkers = {
  "string marker": "true",
  "number marker": 1,
  "object marker": {},
  "false marker": false,
  "false marker with a source": false,
  "null marker": null,
} as const;

for (const scenario of [
  "missing rebase",
  "rebase names another approval",
  "different head",
  "different patchId",
  "skipped attempt",
  "missing reference",
  "reference is an approval, not an authorization",
  "different method",
  "different reviewDigest",
  "different origin",
  "different approval origin",
  "another Task",
  "rule approval",
  "self reference",
  "self authorization reference",
  "carried marker without a source",
  "two rebases with a missing first rebase",
  "two approval-only rebases with a missing first rebase",
  "one rebase",
  "two rebases",
  "approval without a merge authorization",
  ...(Object.keys(
    malformedCarryMarkers,
  ) as (keyof typeof malformedCarryMarkers)[]),
] as const) {
  test(`human approval carry verifies its source: ${scenario}`, () => {
    using f = fixtureWithTasks();
    const { store, goalId, taskId, siblingId } = f;
    store.setV2GoalAutoMerge(
      goalId,
      "squash",
      store.goalAutoMergeConfirmations(goalId).squash,
      "operator-ui",
    );
    const checkVersion = "c".repeat(64);
    store.configureV2MergeVersions(
      () => ({ checkVersion }),
      () => undefined,
    );
    const missingFirstRebase =
      scenario === "two rebases with a missing first rebase" ||
      scenario === "two approval-only rebases with a missing first rebase";
    const rebases = scenario === "two rebases" || missingFirstRebase ? 2 : 1;
    const malformedMarker = Object.hasOwn(malformedCarryMarkers, scenario);
    const state = store.transitionV2Task(
      taskId,
      store.knownV2Task(taskId)!.revision,
      {
        stage: "merge-queue",
        reason: "fixture",
        baseMainCommit: base,
        candidateCommit: head,
        candidateDigest: "d".repeat(64),
        prNumber: 4,
        checkDigest: checkVersion,
        journalAttempt: scenario === "skipped attempt" ? 2 : rebases,
      },
    )!;
    const versions = store.v2MergeVersions(state);
    assert.equal(versions.goalAutoMerge.method, "squash");
    const tuple = v2MergeTuple(state, versions.reviewRulesVersion);
    const human = { kind: "human" };
    const original = {
      ...tuple,
      base: "e".repeat(40),
      head: "f".repeat(40),
      journalAttempt: 0,
    };
    const { approval, authorizationId } = store.workflowWrite((db, audit) => {
      const sourceTask = scenario === "another Task" ? siblingId : taskId;
      const initialDecision = {
        ...original,
        action: "approve",
        answerer:
          scenario === "rule approval"
            ? { kind: "rule", rule: "ai-tier" }
            : human,
        origin: "operator-ui",
        patchId: "patch",
        humanReasons: [],
      };
      let approvalId = audit.append(
        scenario === "rule approval"
          ? "task.rule-approval"
          : "task.operator-action",
        "task",
        sourceTask,
        initialDecision,
      );
      const otherApproval =
        scenario === "rebase names another approval"
          ? audit.append(
              "task.operator-action",
              "task",
              taskId,
              initialDecision,
            )
          : undefined;
      const receipt = {
        answerer: human,
        method: "squash",
        origin: "operator-ui",
        reviewDigest: "review-digest",
      };
      let authorizationId: string | undefined =
        scenario === "approval without a merge authorization" ||
        scenario === "two approval-only rebases with a missing first rebase" ||
        scenario === "different approval origin" ||
        malformedMarker
          ? undefined
          : audit.append("task.merge-authorized", "task", sourceTask, {
              ...receipt,
              approvalId,
              tuple: original,
            });
      let previousBase = original.base;
      for (let hop = 1; hop <= rebases; hop++) {
        const target =
          hop === rebases
            ? tuple
            : {
                ...tuple,
                base: "1".repeat(40),
                head: "2".repeat(40),
                journalAttempt: hop,
              };
        if (scenario !== "missing rebase" && !(missingFirstRebase && hop === 1))
          audit.append("task.base-updated", "task", taskId, {
            ...target,
            previousBase,
            carryApprovalId: otherApproval ?? approvalId,
            ...(scenario === "different head" && { head: original.head }),
          });
        const sourceId = approvalId;
        approvalId = audit.append("task.operator-action", "task", taskId, {
          ...initialDecision,
          ...target,
          answerer:
            scenario === "missing reference"
              ? human
              : {
                  ...human,
                  carried: malformedMarker
                    ? malformedCarryMarkers[
                        scenario as keyof typeof malformedCarryMarkers
                      ]
                    : true,
                },
          ...((!malformedMarker || scenario === "false marker with a source") &&
            scenario !== "carried marker without a source" && {
              carriedFrom:
                scenario === "missing reference"
                  ? "missing-approval"
                  : sourceId,
            }),
          ...(scenario === "different patchId" && { patchId: "changed" }),
          ...(scenario === "different approval origin" && { origin: "cli" }),
        });
        if (authorizationId)
          authorizationId = audit.append(
            "task.merge-authorized",
            "task",
            taskId,
            {
              ...receipt,
              approvalId,
              tuple: target,
              carriedFrom:
                scenario === "reference is an approval, not an authorization"
                  ? sourceId
                  : authorizationId,
              ...(scenario === "different method" && { method: "merge" }),
              ...(scenario === "different reviewDigest" && {
                reviewDigest: "changed",
              }),
              ...(scenario === "different origin" && { origin: "cli" }),
            },
          );
        if (
          scenario === "self reference" ||
          scenario === "self authorization reference"
        ) {
          const id =
            scenario === "self reference" ? approvalId : authorizationId!;
          db.exec("DROP TRIGGER events_no_update");
          db.query(
            "UPDATE events SET data = json_set(data, '$.carriedFrom', ?) WHERE id = ?",
          ).run(id, id);
        }
        previousBase = target.base!;
      }
      audit.append("task.publish-ready", "task", taskId, {
        ...tuple,
        number: tuple.prNumber,
      });
      const recorded = v2LatestReviewDecision(db, taskId)!;
      return {
        approval: { ...recorded, data: { ...recorded.data, ...tuple } },
        authorizationId,
      };
    });

    const valid =
      scenario === "one rebase" ||
      scenario === "two rebases" ||
      scenario === "approval without a merge authorization";
    if (scenario === "missing rebase" || scenario === "one rebase") {
      const next = {
        ...state,
        baseMainCommit: "3".repeat(40),
        candidateCommit: "4".repeat(40),
        journalAttempt: state.journalAttempt + 1,
      };
      store.workflowWrite((db, audit) => {
        audit.append("task.base-updated", "task", taskId, {
          ...v2MergeTuple(next, versions.reviewRulesVersion),
          previousBase: state.baseMainCommit,
          carryApprovalId: approval.id,
          humanApproval: true,
        });
        assert.equal(
          v2RebaseApprovalSource(db, next)?.id,
          valid ? approval.id : undefined,
        );
      });
    }
    store.workflowRead((db) => {
      assert.equal(
        v2MergeApproval(db, state, versions)?.id,
        valid ? approval.id : undefined,
      );
      const authorization = v2MergeAuthorization(db, state, versions);
      if (valid) {
        assert.equal(
          authorization?.trigger,
          authorizationId ? "carried-human" : "goal-auto-merge",
        );
        if (authorizationId) assert.equal(authorization?.id, authorizationId);
      } else {
        assert.equal(authorization, null);
        assert.equal(v2MergeAuthorization(db, state, versions, approval), null);
      }
    });
    assert.equal(
      store.restartV2MergeApproval(state)?.stage,
      valid ? undefined : "human-review",
    );
    const invalidations = store
      .listEvents({ subjectId: taskId, limit: 100 })
      .filter(({ kind }) => kind === "task.approval-invalidated");
    assert.equal(invalidations.length, valid ? 0 : 1);
    if (!valid) {
      assert.partialDeepStrictEqual(invalidations[0]?.data, {
        approvalId: approval.id,
        reason: "carry-source-unverified",
      });
      assert.equal(
        store.v2TaskOperatorView(taskId)?.wait?.waitingFor,
        "human-review",
      );
      if (malformedMarker) {
        const requiresHumanReview = store.workflowWrite((db, audit) => {
          audit.append("task.operator-action", "task", taskId, {
            ...approval.data,
            revision: state.revision,
          });
          audit.append("task.stage-changed", "task", taskId, {
            reason: "operator-approve",
            to: "merge-queue",
            revision: state.revision + 1,
            base: tuple.base,
            candidate: tuple.head,
            prNumber: tuple.prNumber,
            attempt: tuple.journalAttempt,
          });
          return v2CarrySourceRequiresHumanReview(db, state);
        });
        assert.equal(requiresHumanReview, true);
      }
    }
  });
}

const savedTierPayload = {
  tier: "ai",
  reasons: [],
  paths: ["guide"],
  outsidePredicted: 1,
  outsidePredictedPaths: ["guide"],
};

function recordSavedTier(
  store: OrchestratorStore,
  taskId: string,
  overrides: Record<string, unknown>,
  { withCurrentTier = false } = {},
) {
  const current = store.knownV2Task(taskId)!;
  const state = store.transitionV2Task(taskId, current.revision, {
    stage: "human-review",
    reason: "fixture",
    baseMainCommit: base,
    candidateCommit: head,
    candidateDigest: "d".repeat(64),
    prNumber: 7,
  });
  assert.ok(state);
  const versions = store.v2MergeVersions(state);
  return store.workflowWrite((db, audit) => {
    const tuple = v2MergeTuple(state, versions.reviewRulesVersion);
    audit.append("task.publish-ready", "task", taskId, {
      ...tuple,
      number: state.prNumber,
    });
    const checksCurrent = v2ChecksCurrent(db, state, versions);
    const goalAutoMergeRevision = versions.goalAutoMerge.revision;
    const currentTier = {
      ...tuple,
      goalAutoMergeRevision,
      checkConfigVersion: versions.pinnedChecks?.configVersion ?? null,
      checksCurrent,
      ...savedTierPayload,
    };
    if (withCurrentTier)
      audit.append("task.review-tier", "task", taskId, currentTier);
    const data = {
      ...currentTier,
      ...overrides,
      ...(overrides.journalAttempt === true && {
        journalAttempt: Boolean(state.journalAttempt),
      }),
      ...(overrides.goalAutoMergeRevision === true && {
        goalAutoMergeRevision: Boolean(goalAutoMergeRevision),
      }),
      ...(overrides.checksCurrent === 1 && {
        checksCurrent: Number(checksCurrent),
      }),
    };
    audit.append(
      "task.review-tier",
      "task",
      taskId,
      Object.fromEntries(
        Object.entries(data).filter(([, value]) => value !== undefined),
      ),
    );
    return v2ReviewTierEvidence(db, state, versions);
  });
}

for (const [label, overrides] of [
  ["missing reasons", { reasons: undefined }],
  ["null reasons", { reasons: null }],
  ["object reasons", { reasons: {} }],
  ["numeric reasons", { reasons: 7 }],
  ["string reasons", { reasons: "xy" }],
  ["numeric reason entry", { reasons: [7] }],
  ["null reason entry", { reasons: [null] }],
  ["unknown reason entry", { reasons: ["bogus"] }],
  ["human tier with numeric reason entry", { tier: "human", reasons: [7] }],
  ["numeric tier", { tier: 7 }],
  ["unknown tier", { tier: "future-tier" }],
  ["string paths", { paths: "x" }],
  ["duplicate review reasons", { reasons: ["size-limit", "size-limit"] }],
  ["too many review paths", { paths: Array(33).fill("src/file.ts") }],
  ["control character review path", { paths: ["src/\u0001file.ts"] }],
  [
    "already marked malformed review tier",
    { reasons: "broken", malformedReasons: true },
  ],
  ["numeric path entry", { paths: [4] }],
  ["negative outsidePredicted", { outsidePredicted: -1 }],
  ["null outsidePredictedPaths", { outsidePredictedPaths: null }],
  ["numeric outsidePredictedPaths entry", { outsidePredictedPaths: [4] }],
  ["boolean changedFiles", { changedFiles: false }],
  ["null changedLines", { changedLines: null }],
  ["boolean journalAttempt", { journalAttempt: true }],
  ["boolean goalAutoMergeRevision", { goalAutoMergeRevision: true }],
  ["numeric checksCurrent", { checksCurrent: 1 }],
  ["missing checkConfigVersion", { checkConfigVersion: undefined }],
  ["missing checkVersion", { checkVersion: undefined }],
  ["string prNumber", { prNumber: "7" }],
  ["numeric malformedReasons marker", { malformedReasons: 1 }],
  ["string journalAttempt", { journalAttempt: "1" }],
  ["missing goalAutoMergeRevision", { goalAutoMergeRevision: undefined }],
  ["null goalAutoMergeRevision", { goalAutoMergeRevision: null }],
  ["string checksCurrent", { checksCurrent: "true" }],
  ["missing checksCurrent", { checksCurrent: undefined }],
  ["numeric head", { head: 7 }],
  ["malformed binding with marker", { head: 7, malformedReasons: true }],
  ["numeric base", { base: 7 }],
  ["null reviewRulesVersion", { reviewRulesVersion: null }],
] as const) {
  test(`Review tier evidence normalizes ${label}`, () => {
    using f = fixtureWithTasks();
    const expected = {
      tier: "human",
      reasons: ["review-tier-reasons-invalid"],
      paths: [],
    };
    assert.doesNotThrow(() =>
      assert.deepEqual(recordSavedTier(f.store, f.taskId, overrides), {
        malformed: true,
        ...((label === "already marked malformed review tier" ||
          label === "malformed binding with marker") && {
          marked: true,
        }),
        review: { ...expected, outsidePredicted: 0, outsidePredictedPaths: [] },
      }),
    );
    assert.deepEqual(
      f.store.v2TaskOperatorView(f.taskId)?.reviewTier,
      expected,
    );
    const state = f.store.knownV2Task(f.taskId)!;
    f.store.operatorV2TaskAction(f.taskId, state.revision, "approve", "cli");
    assert.equal(f.store.knownV2Task(f.taskId)?.stage, "merge-queue");
    const approval = f.store.workflowRead((db) =>
      v2LatestReviewDecision(db, f.taskId),
    );
    assert.partialDeepStrictEqual(approval?.data, {
      action: "approve",
      humanReasons: expected.reasons,
    });
  });
}

test("Review tier evidence keeps well-formed AI and human tiers", () => {
  for (const overrides of [
    {},
    {
      tier: "human",
      reasons: ["protected-paths"],
      changedFiles: 1,
      changedLines: 0,
    },
  ]) {
    using f = fixtureWithTasks();
    assert.deepEqual(recordSavedTier(f.store, f.taskId, overrides), {
      malformed: false,
      review: { ...savedTierPayload, ...overrides },
    });
    assert.deepEqual(f.store.v2TaskOperatorView(f.taskId)?.reviewTier, {
      tier: overrides.tier ?? savedTierPayload.tier,
      reasons: overrides.reasons ?? savedTierPayload.reasons,
      paths: savedTierPayload.paths,
    });
  }
});

test("Review tier evidence preserves the marker on an older matching broken binding", () => {
  using f = fixtureWithTasks();
  const damaged = recordSavedTier(f.store, f.taskId, {
    checksCurrent: 1,
    malformedReasons: true,
  });
  assert.deepEqual(damaged, {
    malformed: true,
    marked: true,
    review: {
      tier: "human",
      reasons: ["review-tier-reasons-invalid"],
      paths: [],
      outsidePredicted: 0,
      outsidePredictedPaths: [],
    },
  });
  const state = f.store.knownV2Task(f.taskId)!;
  const versions = f.store.v2MergeVersions(state);
  f.store.workflowWrite((db, audit) =>
    audit.append("task.review-tier", "task", f.taskId, {
      ...v2MergeTuple(state, versions.reviewRulesVersion),
      head: "c".repeat(40),
      tier: "ai",
      reasons: [],
      paths: [],
      outsidePredicted: 0,
      outsidePredictedPaths: [],
      goalAutoMergeRevision: versions.goalAutoMerge.revision,
      checkConfigVersion: versions.pinnedChecks?.configVersion ?? null,
      checksCurrent: v2ChecksCurrent(db, state, versions),
    }),
  );

  const saved = f.store.workflowRead((db) =>
    v2ReviewTierEvidence(db, state, versions),
  );
  assert.equal(saved?.malformed, true);
  assert.equal(saved?.marked, true);
});

test("Review tier evidence checks the latest binding before using an older match", () => {
  using f = fixtureWithTasks();
  assert.partialDeepStrictEqual(
    recordSavedTier(f.store, f.taskId, { head: 7 }, { withCurrentTier: true }),
    { malformed: true, review: { tier: "human" } },
  );
});

test("Review tier evidence keeps a matching record behind a valid different tuple", () => {
  using f = fixtureWithTasks();
  assert.deepEqual(
    recordSavedTier(
      f.store,
      f.taskId,
      {
        head: "c".repeat(40),
        tier: "human",
        reasons: ["review-tier-reasons-invalid"],
      },
      { withCurrentTier: true },
    ),
    { malformed: false, review: savedTierPayload },
  );
});

test("Review tier evidence starts fresh for a valid different tuple", () => {
  using f = fixtureWithTasks();
  assert.equal(
    recordSavedTier(f.store, f.taskId, {
      head: "c".repeat(40),
      tier: "human",
      reasons: ["review-tier-reasons-invalid"],
    }),
    null,
  );
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.reviewTier, undefined);
});

for (const broken of [
  "to",
  "revision",
  "base",
  "candidate",
  "prNumber",
  "attempt",
  "approved kind",
  "approved after approval",
  "action",
  "approval kind",
  "carried marker",
] as const) {
  test(`carry invalidation binding rejects a mismatch in ${broken}`, () => {
    using f = fixtureWithTasks();
    const { store, taskId } = f;
    const current = store.knownV2Task(taskId)!;
    const state = store.transitionV2Task(taskId, current.revision, {
      stage: "human-review",
      reason: "fixture",
      baseMainCommit: base,
      candidateCommit: head,
      candidateDigest: "d".repeat(64),
      prNumber: 17,
      journalAttempt: 3,
    });
    assert.ok(state);
    const requiresHumanReview = store.workflowWrite((db, audit) => {
      audit.append("task.approval-invalidated", "task", taskId, {
        reason: "carry-source-unverified",
      });
      const approval = {
        action: broken === "action" ? "revise" : "approve",
        revision: state.revision,
        base: broken === "base" ? "f".repeat(40) : base,
        head,
        prNumber: broken === "prNumber" ? 18 : 17,
        journalAttempt: broken === "attempt" ? 4 : 3,
        answerer: {
          kind: "human",
          ...(broken === "carried marker" && { carried: true }),
        },
        origin: "operator-ui",
      };
      const appendStage = () =>
        audit.append(
          broken === "approved kind"
            ? "task.operator-action"
            : "task.stage-changed",
          "task",
          taskId,
          {
            reason: "operator-approve",
            to: broken === "to" ? "human-review" : "merge-queue",
            revision:
              broken === "revision" ? state.revision + 2 : state.revision + 1,
            base,
            candidate: broken === "candidate" ? "e".repeat(40) : head,
            prNumber: 17,
            attempt: 3,
          },
        );
      if (broken === "approved after approval") appendStage();
      audit.append(
        broken === "approval kind"
          ? "task.rule-approval"
          : "task.operator-action",
        "task",
        taskId,
        approval,
      );
      if (broken !== "approved after approval") appendStage();
      return v2CarrySourceRequiresHumanReview(db, state);
    });
    assert.equal(requiresHumanReview, true);
  });
}

test("the latest review decision keeps malformed ancillary fields for display and history", () => {
  using f = fixtureWithTasks();
  const { store, taskId } = f;
  const checkVersion = "c".repeat(64);
  store.configureV2MergeVersions(
    () => ({ checkVersion }),
    () => undefined,
  );
  const state = store.transitionV2Task(
    taskId,
    store.knownV2Task(taskId)!.revision,
    {
      stage: "merge-queue",
      reason: "fixture",
      baseMainCommit: base,
      candidateCommit: head,
      candidateDigest: "d".repeat(64),
      checkDigest: checkVersion,
      prNumber: 4,
    },
  );
  assert.ok(state);
  const versions = store.v2MergeVersions(state);
  const approval = {
    ...v2MergeTuple(state, versions.reviewRulesVersion),
    action: "approve",
    origin: "operator-ui",
    answerer: { kind: "human", rule: 7, carried: "saved" },
    carriedFrom: 7,
    aiReviewRunId: 11,
    patchId: false,
    humanReasons: ["protected-path", 17],
    sampleRate: "1",
    goalAutoMergeRevision: "3",
    tuple: "old-tuple",
  };
  store.workflowWrite((db, audit) => {
    const approvalId = audit.append(
      "task.operator-action",
      "task",
      taskId,
      approval,
    );
    assert.deepEqual(v2LatestReviewDecision(db, taskId)?.data, approval);
    assert.equal(v2MergeApproval(db, state, versions), null);
    audit.append("task.base-updated", "task", taskId, {
      base,
      head,
      journalAttempt: state.journalAttempt,
      carryApprovalId: approvalId,
    });
    // Malformed reasons cannot authorize carrying the human decision forward.
    assert.equal(v2RebaseApprovalSource(db, state), null);
  });
  assert.equal(
    store.v2TaskOperatorView(taskId)?.merge?.approvalCarriedFrom,
    undefined,
  );
  assert.equal(
    operatorTask(store, taskId)?.workflow?.merge?.approvalCarriedFrom,
    undefined,
  );

  store.workflowWrite((db, audit) => {
    const invalidOrigin = { ...approval, origin: 3 };
    audit.append("task.operator-action", "task", taskId, invalidOrigin);
    assert.deepEqual(v2LatestReviewDecision(db, taskId)?.data, invalidOrigin);
    assert.equal(v2MergeApproval(db, state, versions), null);

    const invalidated = {
      changed: ["goalAutoMergeRevision"],
      tuple: ["legacy"],
    };
    audit.append("task.approval-invalidated", "task", taskId, {
      ...invalidated,
      action: "approve",
    });
    assert.deepEqual(v2LatestReviewDecision(db, taskId)?.data, invalidated);
    assert.equal(v2MergeApproval(db, state, versions), null);
  });
});

test("a recorded recovery wait keeps a code outside the recoverable list", () => {
  using f = fixtureWithTasks();
  const { store, taskId } = f;
  const current = store.knownV2Task(taskId)!;
  const state = store.transitionV2Task(taskId, current.revision, {
    stage: "implement",
    reason: "fixture",
    baseMainCommit: base,
    holdReason: "env-missing",
  });
  assert.ok(state);
  const wait = {
    startedAtMs: 100,
    stop: {
      kind: "recoverable",
      code: "env-missing",
      deadlineMs: 300,
      condition: { kind: "time", retryAtMs: 200, hostResponseId: "response" },
    },
  };
  store.workflowWrite((db, audit) => {
    audit.append("task.stage-changed", "task", taskId, {
      revision: state.revision,
      hold: state.holdReason,
      recoveryWait: wait,
    });
    assert.deepEqual(v2RecoveryWait(db, state), wait);
  });
  assert.equal(
    store.v2TaskOperatorView(taskId)?.wait?.nextAutomatic,
    "1970-01-01T00:00:00.200Z",
  );
});

test("diagnosis and scope history keeps unknown decisions and malformed fields", () => {
  using f = fixtureWithTasks();
  const { store, taskId } = f;
  const state = store.knownV2Task(taskId)!;
  const record = {
    revision: state.revision,
    executionId: "past-run",
    cause: attempt.cause,
    decision: { action: "future-action", reason: "future-reason" },
    prior: ["future-item"],
  };
  store.workflowWrite((db, audit) => {
    audit.append("task.investigator-finished", "task", taskId, record);
    assert.deepEqual(v2Diagnosis(db, taskId), record);
    const held = heldDiagnosisContext(db, state, Date.parse(audit.at));
    assert.deepEqual(held.prior, [record]);
    assert.equal(held.malformedRoutingRecord, false);

    for (const fields of [
      {},
      { decision: 3 },
      { decision: { action: 7 } },
      { decision: { action: "human", reason: 7 } },
    ]) {
      const damaged = {
        revision: state.revision,
        executionId: null,
        ...fields,
      };
      audit.append("task.investigator-finished", "task", taskId, damaged);
      assert.deepEqual(v2Diagnosis(db, taskId), damaged);
    }
    const scope = {
      revision: state.revision,
      executionId: "past-run",
      action: "future-action",
    };
    audit.append("task.scope-routed", "task", taskId, scope);
    assert.deepEqual(scopeRoute(db, state), scope);
  });
  store.workflowWrite((db, audit) => {
    const other = store.knownV2Task(f.siblingId)!;
    const run = {
      revision: other.revision,
      executionId: "past-run",
      cause: attempt.cause,
      attachment: false,
      repair: "future-repair",
    };
    audit.append("task.investigator-started", "task", other.taskId, run);
    assert.deepEqual(v2InvestigatorRun(db, other), { ...run, at: audit.at });
  });
});

for (const [label, extras, configuredVersion, accepted] of [
  ["binding without configuration", {}, false, false],
  ["invalid config version", { configVersion: 7 }, false, false],
  [
    "unreadable binding and evidence",
    { configVersion: 7, inputPatch: undefined },
    false,
    false,
  ],
  ["stale config version", { configVersion: "f".repeat(64) }, false, false],
  ["empty patch", { inputPatch: "" }, true, true],
  ["malformed optional revision", { revision: "old" }, true, true],
  ["missing input patch", { inputPatch: undefined }, true, false],
  ["numeric input patch", { inputPatch: 7, inputsOmitted: 1 }, true, false],
  ["missing changed inputs", { inputsChanged: undefined }, true, false],
  ["non-array changed inputs", { inputsChanged: "not-an-array" }, true, false],
  ["non-string changed input", { inputsChanged: ["a", 7] }, true, false],
  ["missing definition diff", { definitionDiff: undefined }, true, false],
  ["non-object definition diff", { definitionDiff: 7 }, true, false],
  [
    "incomplete definition diff",
    { definitionDiff: { before: null } },
    true,
    false,
  ],
  [
    "old definition diff",
    { definitionDiff: { before: { v: 99, gates: "historical" }, after: null } },
    true,
    false,
  ],
  ["unexplained missing patch", { inputsChanged: ["a"] }, true, false],
  [
    "omitted input patch",
    { inputsChanged: ["a"], inputPatchOmitted: true },
    true,
    true,
  ],
  [
    "omitted input paths",
    { inputsOmitted: 1, inputPatchOmitted: true },
    true,
    true,
  ],
  [
    "legacy patch for a subset of paths",
    { inputPatch: "partial diff", inputsChanged: ["a"], inputsOmitted: 1 },
    true,
    true,
  ],
  [
    "unknown rebase reason",
    { rebaseComparison: { reason: "future-reason" } },
    true,
    true,
  ],
] as const) {
  test(`Check approval validates stored evidence: ${label}`, () => {
    using f = fixtureWithTasks();
    const { store, taskId, goalId, root, siblingId } = f;
    fixtureGit(root, "init", "--template=", "--object-format=sha1");
    const tree = fixtureGit(root, "mktree");
    const commit = fixtureGit(root, "commit-tree", tree, "-m", "check fixture");
    const configuration = { gitDir: join(root, ".git"), readLocal: () => ({}) };
    store.configureV2Checks(configuration);
    const request = {
      base: commit,
      head: commit,
      checkDefinitionVersion: "d".repeat(64),
      reviewRuleVersion: store.v2ReviewRulesVersion(goalId),
      inputPatch: null,
      inputsChanged: [],
      inputsOmitted: 0,
      inputPatchOmitted: false,
      definitionDiff: null,
      ...(configuredVersion && {
        configVersion: pinnedCheckConfiguration(configuration, commit)
          .configVersion,
      }),
      ...extras,
    };
    const state = store.workflowWrite((db, audit) => {
      const current = store.knownV2Task(taskId)!;
      const state = transitionV2Task(db, audit, taskId, current.revision, {
        stage: "check",
        reason: "check-approval-required",
        holdReason: "check-approval-required",
        baseMainCommit: commit,
        candidateCommit: commit,
      });
      assert.ok(state);
      saveV2CheckEvidence(
        db,
        taskId,
        state.revision,
        "approval",
        Object.fromEntries(
          Object.entries(request).filter(([, value]) => value !== undefined),
        ),
      );
      return state;
    });
    const approve = () =>
      store.operatorV2TaskAction(
        taskId,
        state.revision,
        "approve-checks",
        "cli",
      );
    if (accepted) {
      const display = store.workflowRead((db) =>
        v2CheckApprovalRequest(db, state),
      );
      assert.equal(display?.evidenceUnreadable, undefined);
      assert.equal(
        display?.inputPatch,
        request.inputsOmitted ? null : request.inputPatch,
      );
      assert.equal(approve()?.holdReason, null);
      const approval = store
        .listEvents({ subjectId: taskId, limit: 10 })
        .find(({ kind }) => kind === "task.operator-action");
      assert.ok(approval);
      assert.equal(
        (approval.data as Record<string, unknown>).inputPatchDisplayed,
        request.inputPatchOmitted || request.inputsOmitted > 0
          ? false
          : undefined,
      );
    } else {
      const bindingUnreadable =
        label === "binding without configuration" ||
        label === "invalid config version";
      const title = () =>
        projectInbox({ store, target: "test" }).find(
          ({ kind }) => kind === "task-v2-held",
        )?.title ?? "";
      const reason = bindingUnreadable
        ? "binding-unreadable"
        : label === "stale config version"
          ? "stale-display"
          : "evidence-unreadable";
      const titles = {
        "binding-unreadable": /構成やコミットの情報を読めません/,
        "stale-display": /承認情報が古く/,
        "evidence-unreadable": /承認証拠を読めません/,
      };
      assert.match(title(), /検査定義の変更/);
      assert.throws(approve, (error: unknown) => {
        assert.ok(error instanceof OrchestratorStoreError);
        assert.equal(error.constructor.name, "OperatorApprovalRejected");
        assert.equal(error.code, "invalid-transition");
        assert.equal("reason" in error && error.reason, reason);
        return true;
      });
      assert.deepEqual(store.knownV2Task(taskId), state);
      const events = store.listEvents({ subjectId: taskId, limit: 10 });
      assert.ok(!events.some(({ kind }) => kind === "task.operator-action"));
      assert.partialDeepStrictEqual(
        events.find(({ kind }) => kind === "task.hold-command-rejected")?.data,
        {
          revision: state.revision,
          request: { route: "approve-checks" },
          reason,
        },
      );
      assert.match(title(), titles[reason]);
      const display = store.workflowRead((db) =>
        v2CheckApprovalRequest(db, state),
      );
      assert.equal(display?.base, commit);
      assert.equal(display?.head, commit);
      const evidenceUnreadable = reason === "evidence-unreadable";
      assert.equal(
        display?.evidenceUnreadable,
        evidenceUnreadable ? true : undefined,
      );
      if (evidenceUnreadable) {
        const field = label.includes("definition")
          ? "definitionDiff"
          : label.includes("changed input")
            ? "inputsChanged"
            : "inputPatch";
        assert.deepEqual(display?.unreadableEvidence, [field]);
        assert.equal(display?.[field], undefined);
        if (field !== "inputsChanged")
          assert.deepEqual(display?.inputsChanged, request.inputsChanged);
        if (field !== "definitionDiff")
          assert.equal(display?.definitionDiff, null);
      }
      const sibling = store.knownV2Task(siblingId)!;
      assert.equal(
        store.operatorV2TaskAction(
          siblingId,
          sibling.revision,
          "withdraw",
          "cli",
        )?.holdReason,
        "withdraw-pending",
      );
    }
  });
}

test("Goal output preserves unknown status and auto-merge method", () => {
  using f = orchestratorFixture("db-read-boundary-goal-");
  const { store } = f;
  const id = registerGoal(store);
  const dependent = registerGoal(store, [id]);
  const task = registerTask(store, id, "exportable");
  store.workflowWrite((db, audit) => {
    db.query("UPDATE goals SET base_commit = ? WHERE id = ?").run(base, id);
    db.query("UPDATE tasks SET status = 'succeeded' WHERE id = ?").run(task);
    audit.append("goal.auto-merge-set", "goal", id, {
      autoMerge: "future-method",
    });
  });
  corruptGoalStatus(store, id);
  assert.equal(store.getGoal(id)?.status, "paused");
  assert.equal(store.goalAutoMerge(id).method, "future-method");
  assert.equal(operatorGoal(store, id)?.status, "paused");
  assert.equal(operatorGoal(store, id)?.publish.autoMerge, "future-method");
  assert.equal(
    operatorGoal(store, dependent)?.dependencies?.[0]?.status,
    "paused",
  );
  assert.equal(store.goalIsPublishReady(id), true);
});
