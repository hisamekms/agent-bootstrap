import {
  automaticResumeReference,
  automaticResumeSnapshot,
} from "./automatic-resume-process.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { Workflow } from "../src/generated/domain/index.ts";
import { pinnedCheckConfiguration } from "../src/local-orchestrator/check-approval.ts";
import {
  stages,
  taskFlowFromAnyState,
} from "../src/local-orchestrator/conductor.ts";
import { reservedConductorExecutions } from "../src/local-orchestrator/conductor-execution.ts";
import {
  answerExecutorQuestion,
  executorQuestion,
  saveExecutorQuestion,
} from "../src/local-orchestrator/executor-question.ts";
import { auditRejectedTaskHold } from "../src/local-orchestrator/task-hold-rejection.ts";
import {
  MAX_V2_JOURNAL_ATTEMPT,
  recordV2MergeResult,
  requestV2TaskWithdrawal,
  saveV2CheckEvidence,
  type V2Task,
} from "../src/local-orchestrator/workflow-store.ts";
import type { StopReason } from "../src/local-orchestrator/stop-reasons.ts";
import { fixtureGit } from "./config-fixture.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";
import { snapshotPrefix } from "./v2-store-hold-process.ts";

const legacy = process.env.AB_STORE_HOLDS_PRELOAD === "reference";
const unavailableWhileHeld = "unavailable approval inputs on a held task";
const compareJournal = process.env.AB_STORE_HOLDS_COMPARE === "1";
const base = "a".repeat(40);
const candidate = "b".repeat(40);
const budgets = { maxExecutionMs: 1000, maxRetries: 2, maxTokens: 500 };
const invalid = { code: "invalid-transition" };
const question = {
  kind: "specification",
  basis: "repo-doc",
  target: "example order",
  evidence: "The example uses ascending order.",
  text: "Which order should the example use?",
} as const;

type Store = ReturnType<typeof orchestratorFixture>["store"];

function task(store: Store) {
  store.configureWorkflow("v2");
  const proposed = store.proposeGoal(
    {
      title: "Example",
      description: "",
      acceptance: ["Show the example"],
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
  const { goalId } = store.decide(proposed.id, {
    digest: proposed.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  assert.ok(goalId);
  const receipt = store.proposeTask(
    {
      goalId,
      title: "Update the example",
      description: "",
      acceptance: ["Show the example"],
      paths: ["docs/example.md"],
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

function seed(
  store: Store,
  stage: V2Task["stage"],
  holdReason: string | null = null,
  fields: Partial<V2Task> = {},
) {
  const taskId = task(store);
  const before = store.transitionV2Task(taskId, 0, {
    stage,
    reason: "fixture",
    baseMainCommit: base,
    candidateCommit: candidate,
    holdReason,
    ...fields,
  });
  assert.ok(before);
  return before;
}

function journal(store: Store, state: V2Task) {
  return store.listEvents({ subjectId: state.taskId, limit: 100 });
}

function since(store: Store, state: V2Task, after: string) {
  const events = journal(store, state);
  const index = events.findIndex(({ id }) => id === after);
  assert.notEqual(index, -1);
  return events.slice(0, index).reverse();
}

// 旧 store と新 store の両方で、同じ行と同じジャーナル順序・遷移データを検査する。
function written(
  store: Store,
  before: V2Task,
  after: string,
  reason: string,
  expected: Partial<V2Task>,
  kinds: readonly string[] = ["task.stage-changed"],
  stop?: StopReason,
) {
  const events = since(store, before, after);
  assert.deepEqual(
    events.map(({ kind }) => kind),
    kinds,
  );
  const event = events.find(({ kind }) => kind === "task.stage-changed");
  assert.ok(event);
  const row = {
    ...before,
    ...expected,
    revision: before.revision + 1,
    updatedAt: event.at,
  };
  const saved = store.knownV2Task(before.taskId);
  assert.deepEqual(saved, row);
  assert.deepEqual(event.data, {
    from: before.stage,
    to: row.stage,
    revision: row.revision,
    reason,
    ...(row.holdReason && { hold: row.holdReason }),
    ...(stop && { stop }),
    roundTrips: row.roundTrips,
    collisions: row.collisions,
    attempt: row.journalAttempt,
    ...(row.baseMainCommit && { base: row.baseMainCommit }),
    ...(row.candidateCommit && { candidate: row.candidateCommit }),
    ...(row.candidateDigest && { candidateDigest: row.candidateDigest }),
    ...(row.patchId && { patchId: row.patchId }),
    ...(row.checkDigest && { checkDigest: row.checkDigest }),
    ...(row.prNumber && { prNumber: row.prNumber }),
  });
  snapshot(
    store,
    before,
    events,
    reason === "approval-inputs-unavailable" && before.holdReason !== null
      ? unavailableWhileHeld
      : reason,
    reason === "approve-checks" || reason === "reject-checks"
      ? before.baseMainCommit
      : null,
  );
}

function snapshot(
  store: Store,
  before: V2Task,
  events: ReturnType<typeof since>,
  label: string,
  fixtureCommit: string | null = null,
) {
  if (!compareJournal) return;
  // fixture ごとに変わる ID・時刻・Git コミットをそろえる。
  const ids = new Map<string, string>();
  const normalized = JSON.stringify(
    { label, before, task: store.knownV2Task(before.taskId), events },
    (_key, value: unknown) => {
      if (typeof value !== "string") return value;
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value))
        return "<timestamp>";
      if (
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          value,
        )
      ) {
        if (!ids.has(value)) ids.set(value, "uuid-" + ids.size);
        return ids.get(value);
      }
      return value === fixtureCommit ? "<fixture-commit>" : value;
    },
  );
  console.log(snapshotPrefix + normalized);
}

function unchanged(
  store: Store,
  state: V2Task,
  after: string,
  label = "unchanged",
  fixtureCommit: string | null = null,
) {
  const events = since(store, state, after);
  assert.deepEqual(store.knownV2Task(state.taskId), state);
  assert.deepEqual(events, []);
  snapshot(store, state, events, label, fixtureCommit);
}

function rejectStageAudit(store: Store) {
  store.workflowWrite((db) =>
    db.exec(`CREATE TRIGGER reject_stage_audit BEFORE INSERT ON events
      WHEN NEW.kind = 'task.stage-changed'
      BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
  );
}

function auditFailure(
  store: Store,
  state: V2Task,
  after: string,
  apply: () => unknown,
  fixtureCommit: string | null = null,
) {
  rejectStageAudit(store);
  const events = store.listEvents({ limit: 100 });
  assert.throws(apply, { code: "write-failed" });
  assert.deepEqual(store.listEvents({ limit: 100 }), events);
  unchanged(store, state, after, "audit-failed", fixtureCommit);
}

for (const [attempt, discarded, auditFails = false] of [
  [4, false],
  [4, true],
  [MAX_V2_JOURNAL_ATTEMPT, true],
  [4, true, true],
] as const) {
  test(
    [
      "discarded Conductor attempt",
      attempt,
      discarded,
      "audit fails",
      auditFails,
    ].join(" "),
    () => {
      using f = orchestratorFixture("store-hold-fence-");
      const { store } = f;
      const state = seed(store, "implement", null, { journalAttempt: attempt });
      if (discarded)
        store.workflowWrite((_, audit) => {
          audit.append("conductor.effect-authorized", "task", state.taskId, {
            executionId: "discarded",
            running: true,
          });
          audit.append("conductor.execution-finished", "task", state.taskId, {
            executionId: "discarded",
            outcome: "discarded",
            work: "stage",
            version: { task: { stage: state.stage, attempt } },
          });
        });
      const execution = store.reserveConductorExecution("next", {
        work: "stage",
        task: state,
      });
      assert.ok(execution);
      try {
        const after = journal(store, state)[0]!.id;
        const fence = () =>
          store.runConductorExecution(execution, () =>
            store.fenceDiscardedConductorAttempt(state),
          );
        if (auditFails) {
          auditFailure(store, state, after, fence);
          return;
        }
        assert.equal(fence(), discarded);
        if (!discarded) {
          unchanged(store, state, after);
          return;
        }
        const exhausted = attempt === MAX_V2_JOURNAL_ATTEMPT;
        written(
          store,
          state,
          after,
          exhausted ? "journal-attempt-limit" : "conductor-stale-result",
          exhausted
            ? { holdReason: "journal-attempt-limit" }
            : { journalAttempt: attempt + 1 },
          ["task.stage-changed", "conductor.result-applied"],
          exhausted
            ? { kind: "budget-exhausted", code: "journal-attempt-limit" }
            : undefined,
        );
      } finally {
        if (auditFails) reservedConductorExecutions.delete(execution.id);
        else
          store.settleConductorExecution(execution, {
            executionId: execution.id,
            outcome: "interrupted",
          });
      }
    },
  );
}

for (const [hold, auditFails = false] of [
  ["executor-question"],
  ["task-budget"],
  ["credential-leak"],
  ["executor-question", true],
] as const) {
  test(
    "screened human answer while held for " +
      hold +
      ", audit fails " +
      auditFails,
    () => {
      using f = orchestratorFixture("store-hold-question-");
      const { store } = f;
      const state = seed(store, "implement", hold);
      const id = store.workflowWrite((db, audit) => {
        saveExecutorQuestion(db, audit, state, question);
        return executorQuestion(db, state)!.id;
      });
      const after = journal(store, state)[0]!.id;
      const answer = () =>
        store.operatorAnswerExecutorQuestion(
          state.taskId,
          state.revision,
          id,
          "Fixture answer.",
          "cli",
          true,
        );
      if (auditFails) {
        auditFailure(store, state, after, answer);
        assert.equal(
          store.workflowRead((db) => executorQuestion(db, state)?.answered),
          false,
        );
      } else if (hold === "credential-leak") {
        assert.throws(answer, invalid);
        unchanged(store, state, after);
      } else {
        assert.equal(answer(), null);
        written(
          store,
          state,
          after,
          "credential-leak",
          { holdReason: "credential-leak" },
          ["task.stage-changed"],
          { kind: "boundary-violation", code: "credential-leak" },
        );
        assert.equal(
          store.workflowRead((db) => executorQuestion(db, state)?.answered),
          false,
        );
      }
    },
  );
}

for (const mode of ["valid", "queue-audit-fails", "boundary-audit-fails"]) {
  test("Planner correction waits for a reserved execution: " + mode, () => {
    using f = orchestratorFixture("store-hold-overturn-");
    const { store } = f;
    const starting = seed(store, "implement");
    const before = store.workflowWrite((db, audit) => {
      saveExecutorQuestion(db, audit, starting, question, "executor-fixture");
      const result = answerExecutorQuestion(
        db,
        audit,
        starting,
        executorQuestion(db, starting)!,
        "Use ascending order.",
        {
          writer: "planner",
          executionId: "planner-fixture",
          grounding: { basis: "repo-doc", citations: ["docs/example.md:1"] },
        },
      );
      assert.ok(result.ok && result.next);
      return result.next;
    });
    const answerId = journal(store, before).find(
      ({ kind }) => kind === "task.question-answered",
    )!.id;
    const execution = store.reserveConductorExecution("active", {
      work: "stage",
      task: before,
    });
    assert.ok(execution);
    try {
      const after = journal(store, before)[0]!.id;
      assert.throws(
        () =>
          store.overturnPlannerAnswer(
            before.taskId,
            answerId,
            "Use descending order.",
            before.revision - 1,
          ),
        invalid,
      );
      unchanged(store, before, after);
      const overturn = () =>
        store.overturnPlannerAnswer(
          before.taskId,
          answerId,
          "Use descending order.",
          before.revision,
        );
      if (mode === "queue-audit-fails") {
        const note = store.getGoalNote(before.goalId);
        auditFailure(store, before, after, overturn);
        assert.deepEqual(store.getGoalNote(before.goalId), note);
        assert.equal(
          store.workflowRead((db) =>
            db
              .query("SELECT 1 FROM task_retry_notes WHERE task_id = ?")
              .get(before.taskId),
          ),
          null,
        );
        return;
      }
      assert.deepEqual(overturn(), { ok: true, delivery: "pending" });
      written(
        store,
        before,
        after,
        "planner-overturn-pending",
        { holdReason: "planner-overturn-pending" },
        ["decision.planner-overturned", "task.stage-changed"],
        { kind: "human-only", code: "planner-overturn-pending" },
      );
      const pending = store.knownV2Task(before.taskId)!;
      const next = journal(store, pending)[0]!.id;
      execution.boundaryStop = {
        kind: "boundary-violation",
        code: "credential-leak",
      };
      const settle = () =>
        store.settleConductorExecution(execution, {
          executionId: execution.id,
          outcome: "failed",
        });
      if (mode === "boundary-audit-fails") {
        auditFailure(store, pending, next, settle);
        return;
      }
      settle();
      written(
        store,
        pending,
        next,
        "planner-overturn-boundary",
        { holdReason: "credential-leak" },
        ["conductor.execution-finished", "task.stage-changed"],
        execution.boundaryStop,
      );
    } finally {
      if (mode !== "valid") reservedConductorExecutions.delete(execution.id);
      else
        store.settleConductorExecution(execution, {
          executionId: execution.id,
          outcome: "interrupted",
        });
    }
  });
}

for (const action of ["accept-merged", "close-as-withdrawn"] as const) {
  for (const [stage, mode] of [
    ["implement", "stale"],
    ["implement", "valid"],
    ["plan", "stale"],
    ["plan", "valid"],
    ["plan", "audit-fails"],
  ] as const) {
    test([action, "from", stage, mode].join(" "), () => {
      using f = orchestratorFixture("store-hold-observed-");
      const { store } = f;
      // 修正中に旧 PR のマージが観測された場合。
      const state = seed(store, stage, "merged-unbound", {
        prNumber: 7,
        candidateDigest: "candidate",
        patchId: "patch",
        checkDigest: "d".repeat(64),
      });
      const head = "e".repeat(40);
      store.workflowWrite((_, audit) =>
        audit.append("task.publish-result", "task", state.taskId, {
          step: "observe-merge",
          state: "merged",
          heldRevision: mode === "stale" ? state.revision - 1 : state.revision,
          number: 7,
          head,
        }),
      );
      const after = journal(store, state)[0]!.id;
      const apply = () =>
        store.operatorV2TaskAction(state.taskId, state.revision, action, "cli");
      if (mode === "stale") {
        assert.throws(apply, invalid);
        unchanged(store, state, after);
        return;
      }
      if (mode === "audit-fails") {
        auditFailure(store, state, after, apply);
        return;
      }
      assert.ok(apply());
      written(
        store,
        state,
        after,
        action,
        {
          holdReason: null,
          ...(action === "accept-merged"
            ? {
                stage: "done",
                candidateCommit: head,
                candidateDigest: null,
                patchId: null,
                checkDigest: null,
              }
            : { stage: "withdrawn" }),
        },
        ["task.operator-action", "task.stage-changed"],
      );
    });
  }
}

for (const [action, hold, roundTrips, auditFails = false] of [
  ["approve-checks", "check-approval-required", 0],
  ["reject-checks", "check-approval-required", 0],
  ["reject-checks", "check-approval-required", 1],
  ["approve-checks", "credential-leak", 0],
  ["reject-checks", "credential-leak", 0],
  ["approve-checks", "check-approval-required", 0, true],
  ["reject-checks", "check-approval-required", 0, true],
] as const) {
  test(
    [
      action,
      "from",
      hold,
      "after",
      roundTrips,
      "round trips, audit fails",
      auditFails,
    ].join(" "),
    () => {
      using f = orchestratorFixture("store-hold-checks-");
      const { store, root } = f;
      fixtureGit(root, "init", "--template=", "--object-format=sha1");
      const tree = fixtureGit(root, "mktree");
      const commit = fixtureGit(
        root,
        "commit-tree",
        tree,
        "-m",
        "check fixture",
      );
      const configuration = {
        gitDir: join(root, ".git"),
        readLocal: () => ({}),
      };
      store.configureV2Checks(configuration);
      const state = seed(store, "check", hold, {
        baseMainCommit: commit,
        candidateCommit: commit,
        roundTrips,
      });
      store.workflowWrite((db) =>
        saveV2CheckEvidence(db, state.taskId, state.revision, "approval", {
          base: commit,
          head: commit,
          configVersion: pinnedCheckConfiguration(configuration, commit)
            .configVersion,
          checkDefinitionVersion: "d".repeat(64),
          reviewRuleVersion: store.v2ReviewRulesVersion(state.goalId),
          inputPatch: "fixture diff",
          inputsChanged: ["grading/fixture.sh"],
          inputsOmitted: 0,
          inputPatchOmitted: false,
          definitionDiff: null,
        }),
      );
      const after = journal(store, state)[0]!.id;
      const apply = () =>
        store.operatorV2TaskAction(state.taskId, state.revision, action, "cli");
      if (hold !== "check-approval-required") {
        assert.throws(apply, invalid);
        unchanged(store, state, after, "invalid Check decision", commit);
        return;
      }
      if (auditFails) {
        auditFailure(store, state, after, apply, commit);
        return;
      }
      assert.ok(apply());
      const reject = action === "reject-checks";
      const exhausted = reject && roundTrips === 1;
      written(
        store,
        state,
        after,
        action,
        {
          stage: reject ? "implement" : "check",
          holdReason: exhausted ? "round-trip-limit" : null,
          roundTrips: roundTrips + Number(reject),
        },
        ["task.operator-action", "task.stage-changed"],
        exhausted
          ? { kind: "budget-exhausted", code: "round-trip-limit" }
          : undefined,
      );
    },
  );
}

for (const mode of [
  "valid",
  "journal-limit",
  "wrong-hold",
  "audit-fails",
] as const) {
  test("collision rebuild: " + mode, () => {
    using f = orchestratorFixture("store-hold-rebuild-");
    const { store } = f;
    const state = seed(
      store,
      "check",
      mode === "wrong-hold" ? "credential-leak" : "collision-limit",
      {
        journalAttempt: mode === "journal-limit" ? MAX_V2_JOURNAL_ATTEMPT : 2,
        roundTrips: 1,
        candidateDigest: "candidate",
        patchId: "patch",
        checkDigest: "d".repeat(64),
      },
    );
    const after = journal(store, state)[0]!.id;
    const apply = () =>
      store.operatorV2TaskAction(
        state.taskId,
        state.revision,
        "rebuild",
        "cli",
      );
    if (mode === "audit-fails") {
      auditFailure(store, state, after, apply);
      return;
    }
    if (mode === "wrong-hold") {
      assert.throws(apply, invalid);
      unchanged(store, state, after);
      return;
    }
    assert.ok(apply());
    if (mode === "journal-limit") {
      written(
        store,
        state,
        after,
        "journal-attempt-limit",
        { holdReason: "journal-attempt-limit" },
        ["task.operator-action", "task.stage-changed"],
        { kind: "budget-exhausted", code: "journal-attempt-limit" },
      );
      return;
    }
    written(
      store,
      state,
      after,
      "operator-rebuild",
      {
        stage: "implement",
        holdReason: null,
        journalAttempt: 3,
        candidateCommit: null,
        candidateDigest: null,
        patchId: null,
        checkDigest: null,
      },
      [
        "task.operator-action",
        "task.work-session-reset-requested",
        "task.stage-changed",
      ],
    );
  });
}

for (const [stage, hold, auditFails = false] of [
  ["merge-queue", null],
  ["merge-queue", "credential-leak"],
  ["check", null],
  ["merge-queue", null, true],
] as const) {
  test(
    [
      "unavailable merge approval inputs at",
      stage,
      "with hold",
      hold,
      "audit fails",
      auditFails,
    ].join(" "),
    () => {
      using f = orchestratorFixture("store-hold-approval-inputs-");
      const { store } = f;
      const state = seed(store, stage, hold);
      store.configureV2MergeVersions(
        () => {
          throw new Error("fixture read failure");
        },
        () => undefined,
      );
      const after = journal(store, state)[0]!.id;
      // 2026-12-22 の決定。通常の呼び出し元は保留のない MergeQueue のみ。
      // 旧 DB / 呼び出しの不整合     | 旧                          | 新
      // MergeQueue + credential-leak | approval-inputs-unavailable | credential-leak
      const restart = () => store.restartV2MergeApproval(state);
      if (auditFails) {
        auditFailure(store, state, after, restart);
        return;
      }
      if (!legacy && hold) {
        assert.equal(restart(), null);
        unchanged(store, state, after, unavailableWhileHeld);
        return;
      }
      assert.ok(restart());
      written(
        store,
        state,
        after,
        "approval-inputs-unavailable",
        { holdReason: "approval-inputs-unavailable" },
        ["task.stage-changed"],
        { kind: "human-only", code: "approval-inputs-unavailable" },
      );
    },
  );
}

for (const reason of ["operator-withdraw", "goal-discard"] as const) {
  for (const auditFails of [false, true]) {
    test(
      "withdrawal request from " + reason + ", audit fails " + auditFails,
      () => {
        using f = orchestratorFixture("store-hold-withdraw-");
        const { store } = f;
        const active = reason === "operator-withdraw";
        const state = seed(store, active ? "implement" : "plan", "no-changes", {
          roundTrips: 1,
        });
        const after = journal(store, state)[0]!.id;
        const withdraw = () =>
          active
            ? store.operatorV2TaskAction(
                state.taskId,
                state.revision,
                "withdraw",
                "cli",
              )
            : store.discardV2Goal(
                state.goalId,
                store.getGoal(state.goalId)!.ref,
                "cli",
              );
        if (auditFails) {
          auditFailure(store, state, after, withdraw);
          return;
        }
        assert.ok(withdraw());
        written(
          store,
          state,
          after,
          reason,
          { holdReason: "withdraw-pending" },
          active
            ? ["task.operator-action", "task.stage-changed"]
            : ["task.stage-changed"],
          { kind: "human-only", code: "withdraw-pending" },
        );
      },
    );
  }
}

for (const action of ["approve", "revise"] as const) {
  for (const auditFails of [false, true]) {
    test(
      "operator " + action + " from HumanReview, audit fails " + auditFails,
      () => {
        using f = orchestratorFixture("store-hold-review-");
        const { store } = f;
        const state = seed(store, "human-review", null, {
          prNumber: 7,
          roundTrips: 1,
          candidateDigest: "candidate",
          patchId: "patch",
        });
        store.workflowWrite((_, audit) =>
          audit.append("task.publish-ready", "task", state.taskId, {
            number: state.prNumber,
            head: state.candidateCommit,
            base: state.baseMainCommit,
            journalAttempt: state.journalAttempt,
          }),
        );
        const after = journal(store, state)[0]!.id;
        const revise = action === "revise";
        const apply = () =>
          store.operatorV2TaskAction(
            state.taskId,
            state.revision,
            action,
            "cli",
            ...(revise ? ["Revise the example."] : []),
          );
        if (auditFails) {
          auditFailure(store, state, after, apply);
          assert.equal(
            store.workflowRead((db) =>
              db
                .query("SELECT 1 FROM task_retry_notes WHERE task_id = ?")
                .get(state.taskId),
            ),
            null,
          );
          return;
        }
        assert.ok(apply());
        written(
          store,
          state,
          after,
          revise ? "operator-revise" : "operator-approve",
          revise
            ? {
                stage: "implement",
                roundTrips: 2,
                holdReason: "round-trip-limit",
                journalAttempt: state.journalAttempt + 1,
                candidateCommit: null,
                candidateDigest: null,
                patchId: null,
              }
            : { stage: "merge-queue" },
          ["task.operator-action", "task.stage-changed"],
          revise
            ? { kind: "budget-exhausted", code: "round-trip-limit" }
            : undefined,
        );
      },
    );
  }
}

for (const [reason, auditFails = false] of [
  ["publish-disabled"],
  ["verification-unconfigured"],
  ["workflow-v1-configured"],
  ["workflow-v1-configured", true],
] as const) {
  test("workflow suspension: " + reason + ", audit fails " + auditFails, () => {
    using f = orchestratorFixture("store-hold-suspension-");
    const { store } = f;
    const states = [
      seed(store, "plan"),
      seed(store, "implement", "publish-disabled", { roundTrips: 1 }),
      seed(store, "check", "verification-unconfigured"),
      seed(store, "merge-queue", "credential-leak"),
      seed(store, "human-review", "merged-unbound"),
      seed(store, "done"),
      seed(store, "withdrawn"),
    ];
    const malformed = seed(store, "plan");
    store.workflowWrite((db) => {
      db.exec("PRAGMA ignore_check_constraints = ON");
      try {
        db.query(
          "UPDATE task_stages SET hold_reason = '', revision = revision + 1 WHERE task_id = ?",
        ).run(malformed.taskId);
      } finally {
        db.exec("PRAGMA ignore_check_constraints = OFF");
      }
    });
    states.push(store.knownV2Task(malformed.taskId)!);
    const inactive = seed(store, "plan");
    store.workflowWrite((db) =>
      db
        .query("UPDATE goals SET status = 'cancelled' WHERE id = ?")
        .run(inactive.goalId),
    );
    states.push(inactive);
    const rows = states.map((state) => ({
      state,
      after: journal(store, state)[0]!.id,
    }));
    const apply = () => store.holdSuspendedV2Tasks(reason);
    if (auditFails) {
      // 一括更新の途中の監査を落とし、先に更新した行も巻き戻ることを検査する。
      store.workflowWrite((db) =>
        db.exec(`CREATE TRIGGER reject_suspension_audit BEFORE INSERT ON events
          WHEN NEW.kind = 'task.stage-changed' AND EXISTS (
            SELECT 1 FROM events WHERE kind = 'task.stage-changed'
              AND json_extract(data, '$.reason') = 'workflow-v1-configured'
          )
          BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
      );
      assert.throws(apply, { code: "write-failed" });
    } else apply();
    for (const { state, after } of rows) {
      const replace =
        reason === "workflow-v1-configured" &&
        (state.holdReason === "publish-disabled" ||
          state.holdReason === "verification-unconfigured");
      if (
        auditFails ||
        state === inactive ||
        state.stage === "done" ||
        state.stage === "withdrawn" ||
        (state.holdReason !== null && !replace)
      ) {
        unchanged(store, state, after);
      } else {
        written(
          store,
          state,
          after,
          reason,
          { holdReason: reason },
          ["task.stage-changed"],
          { kind: "human-only", code: reason },
        );
      }
    }
  });
}

for (const auditFails of [false, true]) {
  test(
    "journal attempt cap replaces the requested change, audit fails " +
      auditFails,
    () => {
      using f = orchestratorFixture("store-hold-journal-limit-");
      const { store } = f;
      const state = seed(store, "check", "collision-limit", {
        journalAttempt: MAX_V2_JOURNAL_ATTEMPT,
        roundTrips: 1,
        candidateDigest: "candidate",
        patchId: "patch",
      });
      const after = journal(store, state)[0]!.id;
      const apply = () =>
        store.transitionV2Task(state.taskId, state.revision, {
          stage: "implement",
          reason: "fixture retry",
          holdReason: null,
          journalAttempt: state.journalAttempt + 1,
          roundTrips: 2,
          candidateCommit: null,
          candidateDigest: null,
          patchId: null,
        });
      if (auditFails) {
        auditFailure(store, state, after, apply);
        return;
      }
      assert.ok(apply());
      written(
        store,
        state,
        after,
        "journal-attempt-limit",
        { holdReason: "journal-attempt-limit" },
        ["task.stage-changed"],
        { kind: "budget-exhausted", code: "journal-attempt-limit" },
      );
    },
  );
}

const automaticOverwriteHolds = [
  null,
  "withdraw-pending",
  "planner-overturn-pending",
  "merged-unbound",
  "credential-leak",
  "host-check-interrupted",
  "fixture-legacy-actor-code",
] as const;

function applyAutomaticOverwrite(store: Store, state: V2Task, limit: boolean) {
  return limit
    ? store.transitionV2Task(state.taskId, state.revision, {
        stage: "withdrawn",
        reason: "fixture",
        holdReason: null,
        journalAttempt: state.journalAttempt + 1,
        roundTrips: state.roundTrips + 1,
      })
    : store.workflowWrite((db, audit) =>
        requestV2TaskWithdrawal(db, audit, state, "goal-discard"),
      );
}

for (const limit of [true, false]) {
  const reason = limit ? "journal-attempt-limit" : "goal-discard";
  const holdReason = limit ? "journal-attempt-limit" : "withdraw-pending";
  for (const stage of stages.slice(0, 6)) {
    for (const hold of automaticOverwriteHolds) {
      const label = `automatic resume parity: overwrite ${reason} ${stage} / ${hold}`;
      test(label, () => {
        using f = orchestratorFixture("automatic-hold-overwrite-");
        const { store } = f;
        const before = seed(store, stage, hold, {
          journalAttempt: MAX_V2_JOURNAL_ATTEMPT,
        });
        const after = journal(store, before)[0]!.id;
        assert.ok(applyAutomaticOverwrite(store, before, limit));
        written(
          store,
          before,
          after,
          reason,
          { holdReason },
          ["task.stage-changed"],
          limit
            ? { kind: "budget-exhausted", code: "journal-attempt-limit" }
            : { kind: "human-only", code: "withdraw-pending" },
        );
        automaticResumeSnapshot(label, {
          before,
          task: store.knownV2Task(before.taskId),
          events: since(store, before, after).map(({ kind, data }) => ({
            kind,
            data,
          })),
        });
      });
    }
  }
  for (const fault of [
    null,
    "task.stage-changed",
    "task.hold-command-rejected",
  ] as const) {
    test(
      `automatic resume wiring: ${reason} / ${fault}`,
      { skip: legacy || compareJournal },
      (t) => {
        using f = orchestratorFixture("automatic-hold-overwrite-");
        const { store } = f;
        const before = seed(store, "check", "credential-leak", {
          journalAttempt: MAX_V2_JOURNAL_ATTEMPT,
        });
        const after = journal(store, before)[0]!.id;
        const apply = () => applyAutomaticOverwrite(store, before, limit);
        if (fault === "task.stage-changed") {
          auditFailure(store, before, after, apply);
          return;
        }
        if (limit) {
          const { holdJournalAttemptLimit } = taskFlowFromAnyState;
          t.mock.method(
            taskFlowFromAnyState,
            "holdJournalAttemptLimit",
            (flow: Workflow.TaskFlow) =>
              holdJournalAttemptLimit({ ...flow, state: "Done" }),
          );
        } else {
          const { requestWithdrawal } = taskFlowFromAnyState;
          t.mock.method(
            taskFlowFromAnyState,
            "requestWithdrawal",
            (flow: Workflow.TaskFlow) =>
              requestWithdrawal({ ...flow, state: "Done" }),
          );
        }
        if (fault) {
          store.workflowRead((db) =>
            db.exec(`CREATE TEMP TRIGGER reject_overwrite_audit BEFORE INSERT ON events
          WHEN NEW.kind = 'task.hold-command-rejected'
          BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
          );
          assert.throws(apply, { code: "write-failed" });
          unchanged(store, before, after);
        } else {
          assert.equal(apply(), null);
          assert.equal(apply(), null);
          assert.deepEqual(store.knownV2Task(before.taskId), before);
          assert.deepEqual(
            since(store, before, after).map(({ kind, data }) => ({
              kind,
              data,
            })),
            [
              {
                kind: "task.hold-command-rejected",
                data: {
                  revision: before.revision,
                  stage: before.stage,
                  holdReason: before.holdReason,
                  request: { actor: "host", route: reason },
                },
              },
            ],
          );
        }
      },
    );
  }
}

test("automatic resume parity: terminal withdrawal request", () => {
  using f = orchestratorFixture("store-hold-terminal-");
  const { store } = f;
  const state = seed(store, "done");
  const after = journal(store, state)[0]!.id;
  const request = () =>
    store.workflowWrite((db, audit) =>
      requestV2TaskWithdrawal(db, audit, state, "goal-discard"),
    );
  if (legacy || automaticResumeReference) {
    assert.throws(request, { code: "invalid-params" });
    assert.deepEqual(store.knownV2Task(state.taskId), state);
    assert.deepEqual(since(store, state, after), []);
  } else {
    assert.equal(request(), null);
    assert.deepEqual(store.knownV2Task(state.taskId), state);
    assert.deepEqual(
      since(store, state, after).map(({ kind }) => kind),
      ["task.hold-command-rejected"],
    );
  }
  automaticResumeSnapshot("terminal withdrawal request", {
    task: store.knownV2Task(state.taskId),
    rejected: since(store, state, after).map(({ kind, data }) => ({
      kind,
      data,
    })),
  });
});

test("operator withdrawal and Goal discard preserve an unbound observed merge", () => {
  using f = orchestratorFixture("store-hold-unbound-withdrawal-");
  const { store } = f;
  const state = seed(store, "merge-queue", "merged-unbound", { prNumber: 7 });
  const after = journal(store, state)[0]!.id;
  assert.throws(
    () =>
      store.operatorV2TaskAction(
        state.taskId,
        state.revision,
        "withdraw",
        "cli",
      ),
    invalid,
  );
  assert.equal(
    store.discardV2Goal(state.goalId, store.getGoal(state.goalId)!.ref, "cli")
      .status,
    "discarding",
  );
  unchanged(store, state, after);
});

// 外側の承認や観測のガードを通らずに TaskFlow 自身の requires を確かめる。
test(
  "TaskFlow rejects holds and facts outside the store command contracts",
  { skip: legacy },
  () => {
    const id = Workflow.makeTaskId("fixture");
    assert.ok(id.ok);
    const implement = {
      id: id.value,
      state: "Implement",
      hold: "",
      roundTrips: 0,
    } as const;
    const check = {
      ...implement,
      state: "Check",
      hold: "credential-leak",
    } as const;
    const pending = { ...implement, hold: "planner-overturn-pending" };
    const rejected = {
      ok: false,
      error: { type: "Workflow.InvalidTaskTransition" },
    };
    for (const result of [
      taskFlowFromAnyState.discardedConductorAttempt(implement, {
        discarded: false,
        exhausted: false,
      }),
      taskFlowFromAnyState.rejectCredentialQuestionAnswer(implement),
      taskFlowFromAnyState.queuePlannerOverturn(check),
      taskFlowFromAnyState.holdPlannerOverturnBoundary(implement, {
        code: "credential-leak",
      }),
      taskFlowFromAnyState.holdPlannerOverturnBoundary(pending, { code: "" }),
      taskFlowFromAnyState.holdPlannerOverturnBoundary(pending, {
        code: "check-approval-required",
      }),
      taskFlowFromAnyState.acceptObservedMerge(implement),
      taskFlowFromAnyState.closeObservedMergeAsWithdrawn(implement),
      taskFlowFromAnyState.approveHeldChecks(check),
      taskFlowFromAnyState.rejectHeldChecks(check, budgets),
      taskFlowFromAnyState.rebuildAfterCollision(check),
      taskFlowFromAnyState.holdUnavailableApprovalInputs({
        ...check,
        state: "MergeQueue",
      }),
      taskFlowFromAnyState.holdForWorkflowSuspension(implement, {
        reason: "credential-leak",
      }),
      taskFlowFromAnyState.holdForWorkflowSuspension(check, {
        reason: "workflow-v1-configured",
      }),
      taskFlowFromAnyState.holdForWorkflowSuspension(
        { ...implement, hold: "verification-unconfigured" },
        {
          reason: "publish-disabled",
        },
      ),
      taskFlowFromAnyState.holdForWorkflowSuspension(
        { ...implement, hold: "credential-leak" },
        {
          reason: "verification-unconfigured",
        },
      ),
      taskFlowFromAnyState.holdForWorkflowSuspension(
        { ...implement, hold: "publish-disabled" },
        {
          reason: "verification-unconfigured",
        },
      ),
    ])
      assert.deepEqual(result, rejected);
  },
);

test(
  "automatic resume wiring: deferred Goal discard skips a rejected Task and continues",
  { skip: legacy },
  (t) => {
    using f = orchestratorFixture("automatic-deferred-withdrawal-");
    const { store } = f;
    const protectedTask = seed(store, "check", "credential-leak");
    const otherTask = seed(store, "check", "host-check-interrupted");
    store.workflowWrite((_db, audit) => {
      for (const state of [protectedTask, otherTask])
        audit.append("goal.discard-authorized", "goal", state.goalId, {
          workflow: "v2",
          origin: { kind: "operator", channel: "cli" },
        });
    });
    const { requestWithdrawal } = taskFlowFromAnyState;
    t.mock.method(
      taskFlowFromAnyState,
      "requestWithdrawal",
      (flow: Workflow.TaskFlow) =>
        requestWithdrawal(
          flow.hold === "credential-leak" ? { ...flow, state: "Done" } : flow,
        ),
    );
    store.recoverV2GoalDiscards();
    assert.deepEqual(store.knownV2Task(protectedTask.taskId), protectedTask);
    assert.equal(
      store.v2Task(otherTask.taskId)?.holdReason,
      "withdraw-pending",
    );
    store.recoverV2GoalDiscards();
    assert.deepEqual(store.knownV2Task(protectedTask.taskId), protectedTask);
    assert.equal(
      journal(store, protectedTask).filter(
        ({ kind }) => kind === "task.hold-command-rejected",
      ).length,
      1,
    );
  },
);

test("automatic resume audit: one host rejection per Task revision across routes", () => {
  using f = orchestratorFixture("automatic-rejection-");
  const { store } = f;
  const before = seed(store, "check", "transient-stage-retry");
  const other = seed(store, "check", "transient-stage-retry");
  assert.equal(other.revision, before.revision);
  const first = { actor: "host", route: "automatic-recovery" } as const;
  const second = { actor: "host", route: "host-outage-probe" } as const;
  store.workflowWrite((db, audit) => {
    auditRejectedTaskHold(db, audit, before, first);
    auditRejectedTaskHold(db, audit, before, second);
    auditRejectedTaskHold(db, audit, other, first);
  });
  const next = store.transitionV2Task(before.taskId, before.revision, {
    stage: before.stage,
    holdReason: before.holdReason,
    reason: "fixture",
  });
  assert.ok(next);
  store.workflowWrite((db, audit) => {
    auditRejectedTaskHold(db, audit, next, second);
    auditRejectedTaskHold(db, audit, next, first);
  });

  const rejections = (state: V2Task) =>
    journal(store, state)
      .filter(({ kind }) => kind === "task.hold-command-rejected")
      .map(({ data }) => data);
  assert.deepEqual(rejections(next), [
    {
      revision: next.revision,
      stage: next.stage,
      holdReason: next.holdReason,
      request: second,
    },
    {
      revision: before.revision,
      stage: before.stage,
      holdReason: before.holdReason,
      request: first,
    },
  ]);
  assert.deepEqual(rejections(other), [
    {
      revision: other.revision,
      stage: other.stage,
      holdReason: other.holdReason,
      request: first,
    },
  ]);
});

for (const request of [
  { actor: "host", route: "automatic-recovery" },
  { actor: "operator", origin: "cli", route: "resume" },
] as const) {
  const label = `automatic resume parity: deferred withdrawal after ${request.route} rejection`;
  test(label, () => {
    using f = orchestratorFixture("automatic-deferred-merge-");
    const { store } = f;
    const before = seed(
      store,
      "merge-queue",
      request.actor === "host" ? "rate-limited" : "credential-leak",
      { prNumber: 7 },
    );
    const goal = store.getGoal(before.goalId)!;
    const intent = {
      operationId: "pending-merge",
      head: candidate,
      base,
      number: 7,
      method: "squash",
      destination: {
        remote: "origin",
        repository: "example/docs",
        base: "main",
        branch: "ab/fixture",
      },
    } as const;
    store.workflowWrite((_db, audit) => {
      audit.append("task.publish-authorized", "task", before.taskId, {
        step: "merge",
        ...intent,
      });
      audit.append("task.hold-command-rejected", "task", before.taskId, {
        revision: before.revision,
        stage: before.stage,
        holdReason: before.holdReason,
        request,
      });
    });
    assert.equal(
      store.discardV2Goal(goal.id, goal.ref, "cli").status,
      "discarding",
    );
    store.recoverV2GoalDiscards();
    assert.deepEqual(store.knownV2Task(before.taskId), before);

    store.workflowWrite((_db, audit) =>
      recordV2MergeResult(audit, before.taskId, intent, { state: "abandoned" }),
    );
    assert.deepEqual(store.knownV2Task(before.taskId), before);
    const after = journal(store, before)[0]!.id;
    store.recoverV2GoalDiscards();

    const task = store.knownV2Task(before.taskId);
    assert.partialDeepStrictEqual(task, {
      stage: before.stage,
      holdReason: "withdraw-pending",
      revision: before.revision + 1,
    });
    const events = since(store, before, after).map(({ kind, data }) => ({
      kind,
      data,
    }));
    assert.deepEqual(
      events.map(({ kind }) => kind),
      ["task.stage-changed"],
    );
    assert.partialDeepStrictEqual(events[0]!.data, { reason: "goal-discard" });
    automaticResumeSnapshot(label, { before, task, events });
  });
}
