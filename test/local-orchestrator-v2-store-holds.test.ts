import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { Workflow } from "../src/generated/domain/index.ts";
import { pinnedCheckConfiguration } from "../src/local-orchestrator/check-approval.ts";
import { taskFlowFromAnyState } from "../src/local-orchestrator/conductor.ts";
import {
  answerExecutorQuestion,
  executorQuestion,
  saveExecutorQuestion,
} from "../src/local-orchestrator/executor-question.ts";
import {
  MAX_V2_JOURNAL_ATTEMPT,
  requestV2TaskWithdrawal,
  saveV2CheckEvidence,
  type V2Task,
} from "../src/local-orchestrator/workflow-store.ts";
import type { StopReason } from "../src/local-orchestrator/stop-reasons.ts";
import { fixtureGit } from "./config-fixture.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

const legacy = process.env.AB_STORE_HOLDS_REFERENCE === "1";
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
  assert.deepEqual(store.v2Task(before.taskId), row);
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
  if (
    compareJournal &&
    !(reason === "approval-inputs-unavailable" && before.holdReason !== null)
  ) {
    // 比較時は fixture ごとに変わる ID・時刻・Git の fixture コミットだけをそろえる。
    const ids = new Map<string, string>();
    const snapshot = JSON.stringify(events, (_key, value: unknown) => {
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
      if (
        (reason === "approve-checks" || reason === "reject-checks") &&
        value === before.baseMainCommit
      )
        return "<fixture-commit>";
      return value;
    });
    console.log("STORE_HOLD_JOURNAL " + snapshot);
  }
}

function unchanged(store: Store, state: V2Task, after: string) {
  assert.deepEqual(store.v2Task(state.taskId), state);
  assert.deepEqual(since(store, state, after), []);
}

for (const [attempt, discarded] of [
  [4, false],
  [4, true],
  [MAX_V2_JOURNAL_ATTEMPT, true],
] as const) {
  test(["discarded Conductor attempt", attempt, discarded].join(" "), () => {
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
      assert.equal(
        store.runConductorExecution(execution, () =>
          store.fenceDiscardedConductorAttempt(state),
        ),
        discarded,
      );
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
      store.settleConductorExecution(execution, {
        executionId: execution.id,
        outcome: "interrupted",
      });
    }
  });
}

for (const hold of ["executor-question", "task-budget", "credential-leak"]) {
  test("screened human answer while held for " + hold, () => {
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
    if (hold === "credential-leak") {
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
  });
}

test("Planner correction waits for a reserved execution and preserves its boundary stop", () => {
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
    assert.deepEqual(
      store.overturnPlannerAnswer(
        before.taskId,
        answerId,
        "Use descending order.",
        before.revision,
      ),
      { ok: true, delivery: "pending" },
    );
    written(
      store,
      before,
      after,
      "planner-overturn-pending",
      { holdReason: "planner-overturn-pending" },
      ["decision.planner-overturned", "task.stage-changed"],
      { kind: "human-only", code: "planner-overturn-pending" },
    );
    const pending = store.v2Task(before.taskId)!;
    const next = journal(store, pending)[0]!.id;
    execution.boundaryStop = {
      kind: "boundary-violation",
      code: "credential-leak",
    };
    store.settleConductorExecution(execution, {
      executionId: execution.id,
      outcome: "failed",
    });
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
    store.settleConductorExecution(execution, {
      executionId: execution.id,
      outcome: "interrupted",
    });
  }
});

for (const action of ["accept-merged", "close-as-withdrawn"] as const) {
  for (const observed of [false, true]) {
    test([action, "with matching observation", observed].join(" "), () => {
      using f = orchestratorFixture("store-hold-observed-");
      const { store } = f;
      // 修正中に旧 PR のマージが観測された場合。
      const state = seed(store, "implement", "merged-unbound", {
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
          heldRevision: observed ? state.revision : state.revision - 1,
          number: 7,
          head,
        }),
      );
      const after = journal(store, state)[0]!.id;
      const apply = () =>
        store.operatorV2TaskAction(state.taskId, state.revision, action, "cli");
      if (!observed) {
        assert.throws(apply, invalid);
        unchanged(store, state, after);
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

for (const [action, hold, roundTrips] of [
  ["approve-checks", "check-approval-required", 0],
  ["reject-checks", "check-approval-required", 0],
  ["reject-checks", "check-approval-required", 1],
  ["approve-checks", "credential-leak", 0],
  ["reject-checks", "credential-leak", 0],
] as const) {
  test(
    [action, "from", hold, "after", roundTrips, "round trips"].join(" "),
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
        }),
      );
      const after = journal(store, state)[0]!.id;
      const apply = () =>
        store.operatorV2TaskAction(state.taskId, state.revision, action, "cli");
      if (hold !== "check-approval-required") {
        assert.throws(apply, invalid);
        unchanged(store, state, after);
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
    if (mode === "audit-fails")
      store.workflowWrite((db) =>
        db.exec(
          "CREATE TRIGGER reject_stage_audit BEFORE INSERT ON events WHEN NEW.kind = 'task.stage-changed' " +
            "BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END",
        ),
      );
    if (mode === "wrong-hold" || mode === "audit-fails") {
      assert.throws(
        apply,
        mode === "wrong-hold" ? invalid : { code: "write-failed" },
      );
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

for (const [stage, hold] of [
  ["merge-queue", null],
  ["merge-queue", "credential-leak"],
  ["check", null],
] as const) {
  test(
    ["unavailable merge approval inputs at", stage, "with hold", hold].join(
      " ",
    ),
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
      if (!legacy && hold) {
        assert.equal(store.restartV2MergeApproval(state), null);
        unchanged(store, state, after);
        return;
      }
      assert.ok(store.restartV2MergeApproval(state));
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
  test(
    "withdrawal request from " + reason + " keeps its stage and round trips",
    () => {
      using f = orchestratorFixture("store-hold-withdraw-");
      const { store } = f;
      const active = reason === "operator-withdraw";
      const state = seed(store, active ? "implement" : "plan", "no-changes", {
        roundTrips: 1,
      });
      const after = journal(store, state)[0]!.id;
      assert.ok(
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
            ),
      );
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

test("withdrawal request rejects a terminal task without a journal entry", () => {
  using f = orchestratorFixture("store-hold-terminal-");
  const { store } = f;
  const state = seed(store, "done");
  const after = journal(store, state)[0]!.id;
  assert.throws(
    () =>
      store.workflowWrite((db, audit) =>
        requestV2TaskWithdrawal(db, audit, state, "goal-discard"),
      ),
    { code: "invalid-params" },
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
    ])
      assert.deepEqual(result, rejected);
  },
);
