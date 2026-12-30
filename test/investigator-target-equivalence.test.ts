import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import {
  investigatorHoldKind,
  reviewConcernCanExpire,
  investigatorTargetRecordDecision,
} from "../src/generated/domain/Workflow.ts";
import {
  selectInvestigatorTargets,
  type InvestigatorOptions,
} from "../src/local-orchestrator/investigator-runtime.ts";
import { heldDiagnosisContext } from "../src/local-orchestrator/investigator-store.ts";
import { REVIEW_CONCERN_RECOVERY_MS } from "../src/local-orchestrator/stop-reasons.ts";
import type { Connection } from "../src/local-orchestrator/store.ts";
import type { WorkflowAudit } from "../src/local-orchestrator/workflow-store.ts";
import { at, base, candidate, digest, fixture } from "./conductor-fixture.ts";
import { selectInvestigatorTargets as reference } from "./fixtures/investigator-target-cbf701d0/investigator-runtime.ts";

const time = Date.parse(at);
const revision = 4;
const budget = { maxAttempts: 2, maxElapsedMs: 500 };
const reviewDeadline = time + REVIEW_CONCERN_RECOVERY_MS;
const attachmentStop = { kind: "budget-exhausted", code: "round-trip-limit" };
const diagnosableStop = {
  kind: "human-only",
  code: "actor-failed",
  diagnosable: true,
};

type Case = {
  hold: string | null;
  stage?: string;
  stop?: object;
  investigate?: boolean;
  planner?: true;
  busy?: boolean;
  invalidStageCount?: boolean;
  interrupted?:
    | "resumable"
    | "invalid-cause"
    | "invalid-id"
    | "empty-id"
    | "invalid-attachment"
    | undefined;
  wait?:
    | "boundary"
    | "dependency"
    | "recovery"
    | "boundary-and-dependency"
    | undefined;
  currentRoute?: string | undefined;
  previousRoute?: string | undefined;
  now?: number;
  repeated?: boolean;
  prior?:
    | "same-revision"
    | "same-hold"
    | "same-cause"
    | "older-same-hold"
    | "corrupt"
    | undefined;
  recovery?:
    | "limit-attempts"
    | "limit-time"
    | "before-limit"
    | "corrupt"
    | "corrupt-attempts-at-limit"
    | "corrupt-attempts-below-limit"
    | undefined;
  repair?: "failed" | "old-failed" | "corrupt" | undefined;
  origin?: "valid" | "corrupt" | undefined;
};

type Fixture = ReturnType<typeof fixture>;
type RelatedRecords = {
  sourceTask?: string;
  dependencyGoal?: string;
  taskId?: string;
};

function registerDependency(f: Fixture) {
  const proposal = f.store.proposeGoal(
    { ...f.store.getGoal(f.goalId)!.content, title: "Fixture dependency" },
    { kind: "operator" },
  );
  const { goalId } = f.store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  assert.ok(goalId);
  return goalId;
}

function seed(
  f: Fixture,
  db: Connection,
  audit: WorkflowAudit,
  input: Case,
  { sourceTask, dependencyGoal, taskId: targetTaskId }: RelatedRecords,
) {
  const { goalId } = f;
  const taskId = targetTaskId ?? f.taskId;
  const stage = input.stage ?? "implement";
  const currentRevision =
    db
      .query<{ revision: number }>(
        "SELECT revision FROM task_stages WHERE task_id = ?",
      )
      .get(taskId)?.revision ?? f.stage().revision;
  for (let prior = currentRevision; prior < revision - 1; prior++)
    db.query(
      "UPDATE task_stages SET revision = revision + 1 WHERE task_id = ?",
    ).run(taskId);
  db.query(
    `UPDATE task_stages SET revision = ?, updated_at = ?, stage = ?, hold_reason = ?,
      base_main_commit = ?, candidate_commit = ?, candidate_digest = ?,
      journal_attempt = 2, collisions = ? WHERE task_id = ?`,
  ).run(
    revision,
    at,
    stage,
    input.hold,
    base,
    candidate,
    digest,
    input.invalidStageCount ? -1 : 0,
    taskId,
  );
  const append = (kind: Parameters<WorkflowAudit["append"]>[0], data: object) =>
    audit.append(kind, "task", taskId, data);
  if (input.repeated)
    append("task.stage-changed", {
      revision: revision - 1,
      hold: "review-concern",
      attempt: 1,
      base,
      candidate,
      candidateDigest: digest,
    });
  append("task.stage-changed", {
    revision,
    hold: input.hold,
    ...(input.stop && { stop: input.stop }),
    ...(input.wait === "recovery" && {
      recoveryWait: {
        startedAtMs: time,
        stop: {
          kind: "recoverable",
          code: input.hold,
          condition: {
            kind: "time",
            retryAtMs: time + 100,
            hostResponseId: "fixture",
          },
          deadlineMs: time + 1000,
        },
      },
    }),
  });
  if (input.wait === "boundary" || input.wait === "boundary-and-dependency")
    audit.append("goal.v2-held", "goal", goalId, { reason: "scan-incomplete" });
  if (input.wait === "dependency" || input.wait === "boundary-and-dependency") {
    assert.ok(dependencyGoal);
    db.query(
      "UPDATE goals SET content_json = json_set(content_json, '$.dependsOn', json_array(?)) WHERE id = ?",
    ).run(dependencyGoal, goalId);
  }
  if (input.currentRoute)
    append("task.scope-routed", { revision, action: input.currentRoute });
  if (input.previousRoute)
    append("task.scope-routed", {
      revision: revision - 1,
      action: input.previousRoute,
    });
  const { prior, interrupted, recovery, repair, origin } = input;
  if (prior || interrupted || recovery || origin) {
    const state = f.stage();
    const { cause } = heldDiagnosisContext(db, state, input.now ?? time);
    const different = { ...cause, evidence: "d".repeat(64) };
    if (prior)
      append("task.investigator-finished", {
        revision:
          prior === "same-revision"
            ? revision
            : prior === "older-same-hold"
              ? revision - 2
              : revision - 1,
        executionId: "previous-investigation",
        cause:
          prior === "corrupt"
            ? null
            : prior === "same-cause"
              ? cause
              : different,
        decision: {
          action: "human",
          reason:
            prior === "same-hold" || prior === "older-same-hold"
              ? input.hold
              : "recommended-human",
        },
      });
    if (interrupted)
      append("task.investigator-started", {
        revision,
        executionId:
          interrupted === "invalid-id"
            ? 42
            : interrupted === "empty-id"
              ? ""
              : "interrupted-investigation",
        cause: interrupted === "invalid-cause" ? null : cause,
        attachment: interrupted === "invalid-attachment" ? 0 : false,
      });
    if (recovery) {
      const attempt = { kind: "investigator-call", cause };
      const attempts =
        recovery === "limit-attempts"
          ? [attempt, attempt]
          : recovery === "corrupt-attempts-at-limit"
            ? [null, null]
            : recovery === "corrupt-attempts-below-limit"
              ? [null]
              : [attempt];
      db.query("INSERT INTO v2_recovery VALUES (?, ?)").run(
        taskId,
        JSON.stringify(
          recovery === "corrupt"
            ? null
            : {
                attempts,
                elapsedMs:
                  recovery === "limit-time"
                    ? budget.maxElapsedMs
                    : budget.maxElapsedMs - 1,
              },
        ),
      );
    }
    if (origin) {
      assert.ok(sourceTask);
      const proposalId = db
        .query<{ proposalId: string }>(
          "SELECT proposal_id AS proposalId FROM tasks WHERE id = ?",
        )
        .get(sourceTask)!.proposalId;
      db.query("INSERT INTO task_supersessions VALUES (?, ?, ?, ?)").run(
        sourceTask,
        taskId,
        proposalId,
        at,
      );
      audit.append("task.investigator-finished", "task", sourceTask, {
        cause,
        decision: { action: "replan" },
      });
      audit.append("task.diagnosis-withdraw-authorized", "task", sourceTask, {
        replacementTaskId: taskId,
        diagnosisClass: origin === "valid" ? "task-content" : "unrecognized",
      });
    }
  }
  if (repair)
    append("task.repair-state", {
      revision: repair === "old-failed" ? revision - 1 : revision,
      status: "failed",
      action: repair === "corrupt" ? "unknown" : "retry-stage",
      cause: "infrastructure",
      reason: "repair-action-failed",
    });
}

function compareOnSavedTask<T>(
  f: Fixture,
  input: Case,
  exercise: (
    db: Connection,
    options: InvestigatorOptions,
    clock: () => number,
    taskBusy: (id: string) => boolean,
    audit: WorkflowAudit,
  ) => T,
  related: RelatedRecords = {},
) {
  const result = f.store.workflowWrite((db, audit) => {
    db.exec("SAVEPOINT investigator_target_fixture");
    db.exec("PRAGMA ignore_check_constraints = ON");
    try {
      seed(f, db, audit, input, related);
      return {
        value: exercise(
          db,
          {
            store: f.store,
            currentMain: async () => base,
            ...(input.investigate !== false && {
              investigate: async () => null,
            }),
            ...(input.planner && {
              goalPlanner: {
                async run() {
                  throw new Error("対象選定では Planner を起動しない");
                },
                async contains() {
                  return true;
                },
              },
            }),
          },
          () => input.now ?? time,
          (id) => input.busy === true && id === f.taskId,
          audit,
        ),
      };
    } catch (error) {
      return { error };
    } finally {
      db.exec("ROLLBACK TO investigator_target_fixture");
      db.exec("RELEASE investigator_target_fixture");
      db.exec("PRAGMA ignore_check_constraints = OFF");
    }
  });
  if ("error" in result) throw result.error;
  return result.value;
}

function* combinations(): Generator<Case> {
  const holds = [
    null,
    "",
    "unknown-hold",
    "constructor",
    "replan-retry-limit",
    "repeated-scope-request",
    "replan-limit",
    "investigator-replan",
    "scope-replan",
    "check-retry",
    "goal-note-scan-retry",
    "host-recovery-resumed",
    "recovery-resumed",
    "base-unavailable",
    "actor-failed",
    "auth-required",
    "needs-scope",
    "credential-leak",
    "task-budget",
    "round-trip-limit",
    "transient-stage-retry",
    "review-concern",
  ];
  const interruptions = [undefined, "resumable", "invalid-cause"] as const;
  for (const hold of holds)
    for (const stage of ["plan", "implement", "ai-review"])
      for (const investigate of [false, true])
        for (const interrupted of interruptions)
          for (const wait of [
            undefined,
            "boundary",
            "dependency",
            "recovery",
          ] as const)
            yield { hold, stage, investigate, interrupted, wait };
  for (const hold of [
    "round-trip-limit",
    "task-budget",
    "review-concern",
    "scope-replan",
    "actor-failed",
  ])
    for (const recovery of [
      undefined,
      "before-limit",
      "limit-attempts",
      "limit-time",
      "corrupt",
      "corrupt-attempts-at-limit",
      "corrupt-attempts-below-limit",
    ] as const)
      for (const prior of [
        undefined,
        "same-revision",
        "same-hold",
        "same-cause",
        "older-same-hold",
        "corrupt",
      ] as const)
        for (const interrupted of interruptions)
          yield {
            hold,
            stage: "ai-review",
            recovery,
            prior,
            interrupted,
            ...((hold === "review-concern" || hold === "scope-replan") && {
              stop: attachmentStop,
            }),
          };
  for (const now of [reviewDeadline - 1, reviewDeadline, reviewDeadline + 1])
    for (const repeated of [false, true])
      for (const investigate of [false, true])
        for (const interrupted of [
          undefined,
          "resumable",
          "invalid-cause",
          "invalid-id",
          "empty-id",
          "invalid-attachment",
        ] as const)
          for (const repair of [
            undefined,
            "failed",
            "old-failed",
            "corrupt",
          ] as const)
            yield {
              hold: "review-concern",
              stage: "ai-review",
              now,
              investigate,
              repeated,
              interrupted,
              repair,
            };
  for (const currentRoute of [undefined, "human", "replan", "unknown"])
    for (const previousRoute of [undefined, "human", "replan"])
      yield {
        hold: "replan-limit",
        currentRoute,
        previousRoute,
        stop: diagnosableStop,
      };
  for (const origin of [undefined, "valid", "corrupt"] as const)
    for (const repair of [undefined, "failed", "corrupt"] as const)
      for (const interrupted of interruptions)
        yield { hold: "actor-failed", origin, repair, interrupted };
  yield { hold: "actor-failed", busy: true };
  yield { hold: "actor-failed", invalidStageCount: true };
  yield { hold: "actor-failed", stage: "unrecognized" };
  yield {
    hold: "transient-stage-retry",
    wait: "recovery",
    stop: diagnosableStop,
  };
  yield {
    hold: "review-concern",
    stage: "ai-review",
    now: reviewDeadline,
    wait: "boundary",
  };
  yield {
    hold: "review-concern",
    stage: "implement",
    stop: diagnosableStop,
    investigate: false,
  };
  yield { hold: "actor-failed", stage: "ai-review" };
  yield {
    hold: "review-concern",
    stage: "ai-review",
    repeated: true,
    stop: { kind: "human-only", code: "auth-required" },
  };
  yield {
    hold: "review-concern",
    stage: "ai-review",
    repeated: true,
    stop: attachmentStop,
    recovery: "limit-attempts",
  };
}

test("investigator routing target hold classification accepts unknown and empty holds", () => {
  for (const hold of [undefined, null, "", "future-hold", "__proto__"])
    assert.equal(
      Reflect.apply(investigatorHoldKind, undefined, [hold, false]),
      "Other",
    );
});

test("investigator routing target selection: record decision truth table", () => {
  for (const interrupted of ["None", "Corrupt", "Resumable"] as const)
    for (const invalidRepair of [false, true])
      for (const invalidRouting of [false, true])
        for (const invalidOrigin of [false, true])
          for (const invalidRecovery of [false, true]) {
            const expected = invalidRepair
              ? "RejectRepairRecord"
              : invalidRouting ||
                  invalidOrigin ||
                  invalidRecovery ||
                  interrupted === "Corrupt"
                ? "RejectRoutingRecord"
                : "Accept";
            assert.equal(
              investigatorTargetRecordDecision(
                interrupted,
                invalidRepair,
                invalidRouting,
                invalidOrigin,
                invalidRecovery,
              ),
              expected,
              JSON.stringify({
                interrupted,
                invalidRepair,
                invalidRouting,
                invalidOrigin,
                invalidRecovery,
              }),
            );
          }
});

test("investigator routing target selection: review concern expiry truth table", () => {
  for (const interrupted of ["None", "Corrupt", "Resumable"] as const)
    assert.equal(
      reviewConcernCanExpire(interrupted),
      interrupted !== "Resumable",
    );
});

const driftedTargetRecordDecision: typeof investigatorTargetRecordDecision =
  () => "Accept";
test("investigator routing target selection: host guards reject one corrupt Task and keep its sibling when the model accepts", () => {
  using f = fixture();
  const content = f.store.getTask(f.taskId)!.content;
  const source = f.store.proposeTask(
    { ...content, title: "Replacement origin" },
    { kind: "host" },
  );
  const sibling = f.store.proposeTask(
    { ...content, title: "Eligible sibling" },
    { kind: "host" },
  );
  assert.equal(source.status, "registered");
  assert.equal(sibling.status, "registered");

  let expectedEvidence: unknown;
  const cases: { input: Case; sourceTask?: string }[] = [
    {
      input: {
        hold: "actor-failed",
        stop: diagnosableStop,
        interrupted: "invalid-cause",
      },
    },
    {
      input: {
        hold: "actor-failed",
        stop: diagnosableStop,
        repair: "failed",
        origin: "corrupt",
        recovery: "before-limit",
      },
      sourceTask: source.taskId,
    },
    {
      input: {
        hold: "actor-failed",
        stop: diagnosableStop,
        recovery: "corrupt",
      },
    },
  ];
  for (const { input, sourceTask } of cases) {
    const evidence: unknown = compareOnSavedTask<unknown>(
      f,
      input,
      (db, options, clock, busy, audit) => {
        seed(
          f,
          db,
          audit,
          { hold: "actor-failed", stop: diagnosableStop },
          { taskId: sibling.taskId },
        );
        let evidence: unknown;
        assert.doesNotThrow(() => {
          const result = selectInvestigatorTargets(
            options,
            budget,
            clock,
            busy,
            driftedTargetRecordDecision,
          );
          assert.deepEqual(
            result.rejected.map(({ state }) => state.taskId),
            [f.taskId],
          );
          assert.deepEqual(
            result.candidates.map(({ state }) => state.taskId),
            [sibling.taskId],
          );
          assert.equal(result.rejected[0]?.evidence !== undefined, true);
          evidence = result.rejected[0]?.evidence;
        });
        return evidence;
      },
      { ...(sourceTask && { sourceTask }) },
    );
    if (expectedEvidence === undefined) expectedEvidence = evidence;
    else assert.deepEqual(evidence, expectedEvidence);
  }
});

test(
  "investigator routing target selection, rejections and SQL match cbf701d0",
  { timeout: 60_000 },
  () => {
    using f = fixture();
    f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage: "ai-review",
      reason: "fixture-review",
      baseMainCommit: base,
      candidateCommit: candidate,
      candidateDigest: digest,
    });
    const review = f.store.createExecution({
      actor: "Reviewer",
      mode: "review",
      taskId: f.taskId,
      requestedBy: { kind: "host" },
    });
    f.store.startExecution(review.id);
    f.store.finishExecution(review.id, "failed", {
      code: "review-concern",
      pin: { base, candidate, digest },
      notes: "fixture review evidence",
    });
    const original = f.store.getTask(f.taskId)!;
    const source = f.store.proposeTask(
      { ...original.content, title: "Source task", paths: ["docs/source.md"] },
      { kind: "host" },
    );
    assert.equal(source.status, "registered");
    const dependencyGoal = registerDependency(f);
    let count = 0;
    const differences: { input: Case; before: unknown; after: unknown }[] = [];
    for (const input of combinations()) {
      compareOnSavedTask(
        f,
        input,
        (db, options, clock, busy) => {
          const before = readWithTrace(db, () =>
            reference(options, budget, clock, busy),
          );
          const after = readWithTrace(db, () =>
            selectInvestigatorTargets(options, budget, clock, busy),
          );
          if (!isDeepStrictEqual(before, after))
            differences.push({ input, before, after });
        },
        { sourceTask: source.taskId, dependencyGoal },
      );
      count++;
    }
    console.log(
      `Investigator 対象選定と SQL の旧新比較 ${count} 件、差分 ${differences.length} 件`,
    );
    assert.equal(count, 2_550);
    assert.equal(
      differences.length,
      0,
      JSON.stringify(differences.slice(0, 2), null, 2),
    );
  },
);

type QueryCall = {
  sql: string;
  method: "get" | "all" | "iterate" | "run";
  args: Parameters<ReturnType<Connection["query"]>["get"]>;
};

// 同じ実 DB に対するすべての SQL と引数を、実際に文を実行した順に記録する。
// ストア経由の Goal 依存の読み出しも同じ接続を通る。
function readWithTrace<T>(db: Connection, read: () => T) {
  const calls: QueryCall[] = [];
  const query = db.query;
  db.query = function <T>(sql: string) {
    const statement = query.call(db, sql) as ReturnType<typeof db.query<T>>;
    const record = (method: QueryCall["method"], args: QueryCall["args"]) =>
      calls.push({ sql, method, args });
    return {
      get(...args: QueryCall["args"]) {
        record("get", args);
        return statement.get(...args);
      },
      all(...args: QueryCall["args"]) {
        record("all", args);
        return statement.all(...args);
      },
      iterate(...args: QueryCall["args"]) {
        record("iterate", args);
        return statement.iterate(...args);
      },
      run(...args: QueryCall["args"]) {
        record("run", args);
        return statement.run(...args);
      },
    };
  };
  try {
    return { result: read(), calls };
  } finally {
    db.query = query;
  }
}

const orderCases: Record<string, Case> = {
  再計画の再試行上限は人が扱う: { hold: "replan-retry-limit" },
  繰り返した範囲変更は人が扱う: { hold: "repeated-scope-request" },
  "現在の scope route が human": {
    hold: "replan-limit",
    currentRoute: "human",
    previousRoute: "replan",
  },
  "前の scope route が replan": {
    hold: "replan-limit",
    previousRoute: "replan",
  },
  "Investigator 不在": { hold: "actor-failed", investigate: false },
  "計画時の base 待ちはホストが扱う": {
    hold: "base-unavailable",
    stage: "plan",
    stop: diagnosableStop,
  },
  "実装時の base-unavailable は診断できる": {
    hold: "base-unavailable",
    stage: "implement",
    stop: diagnosableStop,
  },
  "ホストによる Check 再試行": { hold: "check-retry", stop: diagnosableStop },
  "ホストによる Goal メモの再試行": {
    hold: "goal-note-scan-retry",
    stop: diagnosableStop,
  },
  ホストによる復旧後の再開: {
    hold: "host-recovery-resumed",
    stop: diagnosableStop,
  },
  ホストによる回復後の再開: { hold: "recovery-resumed", stop: diagnosableStop },
  "Goal 境界が Goal 待ちに優先": {
    hold: "actor-failed",
    wait: "boundary-and-dependency",
  },
  "Goal 待ちが回復待ちに優先": { hold: "actor-failed", wait: "dependency" },
  回復待ち: { hold: "transient-stage-retry", wait: "recovery" },
  診断だけでは壊れた予算を再読込しない: {
    hold: "actor-failed",
    recovery: "corrupt",
  },
  添付で正常な上限前の予算を再読込しない: {
    hold: "round-trip-limit",
    recovery: "before-limit",
  },
  添付は壊れた予算を再読込する: {
    hold: "round-trip-limit",
    recovery: "corrupt-attempts-at-limit",
  },
  中断した添付は壊れた予算を再読込しない: {
    hold: "round-trip-limit",
    interrupted: "resumable",
    recovery: "corrupt",
  },
  壊れた修復記録では置き換え元を読まない: {
    hold: "actor-failed",
    repair: "corrupt",
    prior: "corrupt",
  },
  有効な修復記録を確認してから置き換え元を読む: {
    hold: "actor-failed",
    repair: "failed",
  },
  "Planner が設定された場合は置き換え可否を読む": {
    hold: "actor-failed",
    planner: true,
  },
  "review-concern の証拠と再発": {
    hold: "review-concern",
    stage: "ai-review",
    repeated: true,
    stop: { kind: "human-only", code: "auth-required" },
  },
  "中断した review-concern は期限に達しても再開できる": {
    hold: "review-concern",
    stage: "ai-review",
    now: reviewDeadline,
    interrupted: "resumable",
  },
};

for (const [label, input] of Object.entries(orderCases))
  test(`investigator routing SQL: ${label}`, () => {
    using f = fixture();
    const related =
      input.wait === "dependency" || input.wait === "boundary-and-dependency"
        ? { dependencyGoal: registerDependency(f) }
        : {};
    compareOnSavedTask(
      f,
      input,
      (db, options, clock, busy) => {
        const before = readWithTrace(db, () =>
          reference(options, budget, clock, busy),
        );
        const after = readWithTrace(db, () =>
          selectInvestigatorTargets(options, budget, clock, busy),
        );
        assert.ok(before.calls.length >= 2);
        assert.deepEqual(after.calls, before.calls);
        assert.deepEqual(after.result, before.result);
      },
      related,
    );
  });
