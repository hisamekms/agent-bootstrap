import { automaticResumeSnapshot } from "./automatic-resume-process.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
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
import { plannerTask } from "../src/local-orchestrator/goal-planning.ts";
import type { PlannerAnswer } from "../src/local-orchestrator/planner-answer.ts";
import {
  beginCheckRun,
  MAX_V2_JOURNAL_ATTEMPT,
  v2MergeTuple,
  type RecoveryWait,
  type V2Task,
  type V2TaskChange,
  type WorkflowAudit,
} from "../src/local-orchestrator/workflow-store.ts";
import {
  base,
  candidate,
  checkDigest,
  fixture,
  patchId,
} from "./conductor-fixture.ts";
import { resumeSnapshotPrefix } from "./task-resume-process.ts";

type WorkflowEvent = Parameters<WorkflowAudit["append"]>[0];

const reference = process.env.AB_TASK_RESUME_PRELOAD === "reference";
const fresh = () => fixture({ registerInitialTask: true });
type Fixture = ReturnType<typeof fresh>;
const question = {
  kind: "specification",
  basis: "repo-doc",
  target: "example order",
  evidence: "The example uses ascending order.",
  text: "Which order should the example use?",
} as const;
const activeStages = stages.slice(0, 6);
const protectedHolds = [
  "withdraw-pending",
  "planner-overturn-pending",
  "merged-unbound",
  "credential-leak",
  "host-check-interrupted",
] as const;
const holdCases = [
  null,
  ...protectedHolds,
  "executor-question",
  "scan-incomplete",
  "unknown-stop",
  "approval-stale",
  "merge-method-not-allowed",
  "environment-resolve-interrupted",
  "environment-resolve-config-changed",
  "stage-retry-limit",
  "task-budget",
  "round-trip-limit",
  "collision-limit",
  "check-approval-required",
  "base-unavailable",
  "rate-limit",
  "host-network-outage",
  "transient-stage-retry",
  "fixture-legacy-actor-code",
  "investigator-replan",
  "scope-replan",
  "pr-closed",
] as const;

function seed(
  f: Fixture,
  stage: V2Task["stage"],
  holdReason: string | null,
  fields: Partial<V2TaskChange> = {},
) {
  return f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage,
    reason: "fixture",
    holdReason,
    baseMainCommit: base,
    candidateCommit: candidate,
    candidateDigest: "fixture-candidate",
    patchId,
    checkDigest,
    journalAttempt: 1,
    roundTrips: 1,
    ...fields,
  })!;
}

function append(f: Fixture, kind: WorkflowEvent, data: object) {
  return f.store.workflowWrite((_, audit) =>
    audit.append(kind, "task", f.taskId, data),
  );
}

function resume(f: Fixture, state: V2Task) {
  return f.store.resumeV2Task(f.taskId, state.revision, "cli");
}

function snapshot(f: Fixture) {
  return {
    task: f.stage(),
    note: f.store.getGoalNote(f.goalId),
    events: f.store.listEvents({ limit: 100 }).toReversed(),
    bookkeeping: f.store.workflowRead((db) => ({
      notes: db.query("SELECT * FROM task_retry_notes").all(),
      withdrawals: db.query("SELECT * FROM task_withdrawals").all(),
      supersessions: db.query("SELECT * FROM task_supersessions").all(),
      recovery: db.query("SELECT * FROM v2_recovery").all(),
    })),
  };
}

function compareSnapshot(
  label: string,
  result: unknown,
  state: ReturnType<typeof snapshot>,
) {
  if (process.env.AB_TASK_RESUME_COMPARE !== "1") return;
  const ids = new Map<string, string>();
  const digests = new Map<string, string>();
  console.log(
    resumeSnapshotPrefix +
      JSON.stringify({ label, result, ...state }, (key, value: unknown) => {
        if (key === "timestampMs" || key === "pausedMs") return "<time>";
        if (key === "pid" && value === process.pid) return "<pid>";
        if (typeof value !== "string") return value;
        // Goal ノートと提案の digest は fixture の ID と時刻を含む。
        if (key === "digest") {
          if (!digests.has(value)) digests.set(value, "digest-" + digests.size);
          return digests.get(value);
        }
        if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value))
          return "<timestamp>";
        return value.replace(
          /\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/g,
          (id) => {
            if (!ids.has(id)) ids.set(id, "uuid-" + ids.size);
            return ids.get(id)!;
          },
        );
      }),
  );
}

function resultOf(apply: () => unknown) {
  try {
    return apply();
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error)) throw error;
    return { error: error.code };
  }
}

function rejectAudit(f: Fixture, kind: WorkflowEvent) {
  f.store.workflowWrite((db) =>
    db.exec(`CREATE TEMP TRIGGER reject_resume_audit BEFORE INSERT ON events
    WHEN NEW.kind = '${kind}' BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
  );
}

for (const stage of stages) {
  for (const hold of holdCases) {
    const label = `resume matrix: ${stage} / ${hold}`;
    test(label, () => {
      using f = fresh();
      const before = seed(f, stage, hold);
      const denied =
        !activeStages.includes(stage) ||
        hold === null ||
        hold === "withdraw-pending" ||
        hold === "planner-overturn-pending" ||
        hold === "merged-unbound" ||
        hold === "executor-question" ||
        (!reference &&
          hold === "check-approval-required" &&
          stage !== "check") ||
        (stage === "check" &&
          (hold === "scan-incomplete" || hold === "credential-leak"));
      const result = resultOf(() => resume(f, before));
      if (denied) {
        assert.deepEqual(result, { error: "invalid-transition" });
        assert.deepEqual(f.stage(), before);
      } else {
        assert.deepEqual(result, f.stage());
        assert.partialDeepStrictEqual(f.stage(), {
          stage:
            stage === "merge-queue" && hold === "approval-stale"
              ? "check"
              : stage,
          holdReason: null,
          roundTrips: before.roundTrips,
          revision: before.revision + 1,
        });
      }
      compareSnapshot(label, result, snapshot(f));
    });
  }
}

function mergeReview(
  f: Fixture,
  hold: string | null,
  current: boolean,
  reviewRulesChanged = false,
  ready = false,
) {
  const state = seed(f, "merge-queue", hold, { prNumber: 7 });
  f.store.configureV2MergeVersions(
    () => ({ checkVersion: current ? checkDigest : null }),
    () => undefined,
  );
  const versions = f.store.v2MergeVersions(state);
  const id = append(f, "task.operator-action", {
    ...v2MergeTuple(
      state,
      reviewRulesChanged ? "old-review-rules" : versions.reviewRulesVersion,
    ),
    action: ready ? "approve" : "revise",
    origin: "cli",
    answerer: { kind: "human" },
  });
  if (ready) append(f, "task.merge-ready", { approvalId: id });
  return state;
}

function savedWait(mode: "open" | "expired"): RecoveryWait {
  return {
    startedAtMs: 0,
    stop: {
      kind: "recoverable",
      code: "transient-stage-retry",
      deadlineMs: mode === "expired" ? 1 : 8_000_000_000_000,
      condition: {
        kind: "time",
        retryAtMs: 0,
        hostResponseId: "host-response",
      },
    },
  };
}

function appendSavedWait(
  f: Fixture,
  state: V2Task,
  {
    hold = state.holdReason,
    retryAtMs = 0,
    startedAtMs = 0,
  }: {
    hold?: string | null;
    retryAtMs?: unknown;
    startedAtMs?: number | null;
  } = {},
) {
  const wait = savedWait("open");
  append(f, "task.stage-changed", {
    revision: state.revision,
    hold,
    recoveryWait: {
      ...wait,
      startedAtMs,
      stop: {
        ...wait.stop,
        code: hold,
        condition:
          hold === "host-network-outage"
            ? { kind: "condition", outageEventId: "outage-event" }
            : { ...wait.stop.condition, retryAtMs },
      },
    },
  });
}

function questionForBudget(f: Fixture, started: boolean) {
  const state = seed(f, "implement", "task-budget");
  f.store.workflowWrite((db, audit) => {
    saveExecutorQuestion(db, audit, state, question);
    if (started)
      audit.append("task.question-planner-started", "task", state.taskId, {
        id: executorQuestion(db, state)!.id,
        executionId: "planner-fixture",
      });
  });
  return state;
}

function answeredQuestion(
  f: Fixture,
  stage: V2Task["stage"] = "implement",
  roundTrips = 1,
) {
  const state = seed(f, "implement", null);
  f.store.workflowWrite((db, audit) => {
    saveExecutorQuestion(db, audit, state, question, "executor-fixture");
    const result = answerExecutorQuestion(
      db,
      audit,
      state,
      executorQuestion(db, state)!,
      "Use ascending order.",
      {
        writer: "planner",
        executionId: "planner-fixture",
        grounding: { basis: "repo-doc", citations: ["docs/example.md:1"] },
      },
    );
    assert.ok(result.ok && result.next);
  });
  const answer = f.store
    .listEvents({ subjectId: f.taskId, limit: 20 })
    .find(({ kind }) => kind === "task.question-answered")!;
  const before = seed(f, stage, null, { roundTrips });
  return {
    before,
    overturn: (revision = before.revision) =>
      f.store.overturnPlannerAnswer(
        f.taskId,
        answer.id,
        "Use descending order.",
        revision,
      ),
  };
}

function pendingOverturn(f: Fixture) {
  const { before, overturn } = answeredQuestion(f, "check");
  const execution = f.store.reserveConductorExecution("fixture-conductor", {
    work: "stage",
    task: before,
  })!;
  try {
    assert.deepEqual(overturn(), { ok: true, delivery: "pending" });
  } catch (error) {
    reservedConductorExecutions.delete(execution.id);
    throw error;
  }
  return {
    settle: () =>
      f.store.settleConductorExecution(execution, {
        executionId: execution.id,
        outcome: "failed",
      }),
    execution,
  };
}

function corruptRoundTrips(f: Fixture) {
  f.store.workflowWrite((db) => {
    db.exec("PRAGMA ignore_check_constraints = ON");
    try {
      db.query(
        "UPDATE task_stages SET round_trips = -1, revision = revision + 1 WHERE task_id = ?",
      ).run(f.taskId);
    } finally {
      db.exec("PRAGMA ignore_check_constraints = OFF");
    }
  });
  return f.stage();
}

function plannerReplacement(f: Fixture, stage: V2Task["stage"], hold: string) {
  const before = seed(f, stage, hold);
  const task = f.store.getTask(f.taskId)!;
  const executionId = "planner-replacement";
  const invocationId = "planner-invocation";
  f.store.workflowWrite((_, audit) => {
    audit.append("goal.planner-settled", "goal", f.goalId, {
      proposalId: task.proposalId,
    });
    audit.append("task.diagnosis-replan-authorized", "task", f.taskId, {
      revision: before.revision,
      executionId,
    });
  });
  const answer = {
    kind: "next",
    readNoteVersion: f.store.getGoalNote(f.goalId)!.version,
    triggerEventId: executionId,
    tasks: [
      {
        title: "Replacement",
        description: "Replace the Task",
        acceptance: ["Write a replacement doc"],
        predictedPaths: ["docs/replacement.md"],
        pacing: { kind: "start" },
        overlap: "low",
        impact: "Docs only",
        adoptedHandoffIds: [],
        rationale: "The new path fits the Task",
      },
    ],
    remaining: [],
  } satisfies Extract<PlannerAnswer, { kind: "next" }>;
  const goal = f.store.getGoal(f.goalId)!;
  return () =>
    f.store.recordPlannerTask(
      f.goalId,
      executionId,
      invocationId,
      answer,
      [plannerTask(goal, answer.tasks[0]!, "base")],
      {
        taskId: f.taskId,
        revision: before.revision,
        diagnosis: {
          class: "task-content",
          recommended: "replan",
          evidence: [{ kind: "trace", ref: "fixture" }],
        },
      },
    );
}

type Route = {
  label: string;
  prepare(f: Fixture): { apply: () => unknown; cleanup?: () => void };
  output: Partial<V2Task>;
  audit: readonly WorkflowEvent[];
};
const routes: Route[] = [
  {
    label: "ordinary Implement resume",
    prepare(f) {
      const state = seed(f, "implement", "credential-leak");
      return { apply: () => resume(f, state) };
    },
    output: {
      stage: "implement",
      holdReason: null,
      journalAttempt: 2,
      candidateCommit: null,
    },
    audit: ["task.operator-action", "task.work-session-reset-requested"],
  },
  {
    label: "resumed withdrawal after already-applied",
    prepare(f) {
      const state = seed(f, "implement", "host-check-interrupted");
      append(f, "task.already-applied", {
        onto: base,
        result: "already-applied",
      });
      return { apply: () => resume(f, state) };
    },
    output: {
      stage: "implement",
      holdReason: "withdraw-pending",
      journalAttempt: 1,
    },
    audit: ["task.operator-action"],
  },
  {
    label: "resumed withdrawal after operator withdrawal",
    prepare(f) {
      const state = seed(f, "merge-queue", "publish-failed");
      append(f, "task.operator-action", { action: "withdraw" });
      return { apply: () => resume(f, state) };
    },
    output: {
      stage: "merge-queue",
      holdReason: "withdraw-pending",
      journalAttempt: 1,
    },
    audit: ["task.operator-action"],
  },
  ...[false, true].map((mergeInFlight): Route => ({
    label: `discard recovery with merge in flight ${mergeInFlight}`,
    prepare(f) {
      const state = seed(f, "merge-queue", "credential-leak", { prNumber: 7 });
      f.store.workflowWrite((_, audit) =>
        audit.append("goal.discard-authorized", "goal", f.goalId, {
          workflow: "v2",
          origin: "cli",
        }),
      );
      if (mergeInFlight)
        append(f, "task.publish-authorized", {
          step: "merge",
          operationId: "pending-merge",
          head: candidate,
          base,
          number: 7,
        });
      return { apply: () => resume(f, state) };
    },
    output: {
      stage: "merge-queue",
      holdReason: mergeInFlight ? null : "withdraw-pending",
      journalAttempt: 1,
    },
    audit: ["task.operator-action"],
  })),
  {
    label: "collision rebuild resumes without advancing its attempt",
    prepare(f) {
      const state = seed(f, "implement", "credential-leak");
      append(f, "task.collision-rebuild-carried", {
        journalAttempt: state.journalAttempt,
      });
      return { apply: () => resume(f, state) };
    },
    output: {
      stage: "implement",
      holdReason: null,
      journalAttempt: 1,
      candidateCommit: candidate,
    },
    audit: ["task.operator-action"],
  },
  ...[
    "environment-resolve-interrupted",
    "environment-resolve-config-changed",
  ].map((hold): Route => ({
    label: hold,
    prepare(f) {
      const state = seed(f, "implement", hold);
      return { apply: () => resume(f, state) };
    },
    output: {
      stage: "implement",
      holdReason: null,
      journalAttempt: 2,
      candidateCommit: candidate,
    },
    audit: ["task.operator-action"],
  })),
  {
    label: "merge method resumes the ready approval",
    prepare(f) {
      const state = mergeReview(
        f,
        "merge-method-not-allowed",
        true,
        false,
        true,
      );
      return { apply: () => resume(f, state) };
    },
    output: { stage: "merge-queue", holdReason: null, journalAttempt: 1 },
    audit: ["task.operator-action", "task.merge-ready"],
  },
  ...(["outage", "cancel", "expired"] as const).map((mode): Route => ({
    label: `operator recovery wait ${mode}`,
    prepare(f) {
      const state = seed(f, "check", "transient-stage-retry", {
        recoveryWait: savedWait(mode === "expired" ? "expired" : "open"),
      });
      if (mode === "outage")
        f.store.workflowWrite((_, audit) =>
          audit.append("project.stall-outage-detected", "project", "project", {
            cause: "host-network",
          }),
        );
      return { apply: () => resume(f, state) };
    },
    output: {
      stage: "check",
      holdReason: mode === "outage" ? "transient-stage-retry" : null,
      journalAttempt: mode === "outage" ? 1 : 2,
    },
    audit:
      mode === "outage"
        ? ["task.operator-action"]
        : ["task.operator-action", "task.recovery-wait-finished"],
  })),
  ...[null, "invalid"].map((retryAtMs): Route => ({
    label: `operator resumes with corrupt retry time ${retryAtMs}`,
    prepare(f) {
      const state = seed(f, "check", "transient-stage-retry");
      appendSavedWait(f, state, { retryAtMs });
      f.store.workflowWrite((_, audit) =>
        audit.append("project.stall-outage-detected", "project", "project", {
          cause: "host-network",
        }),
      );
      assert.deepEqual(f.store.waitingV2Tasks(), []);
      return { apply: () => resume(f, state) };
    },
    output: { stage: "check", holdReason: null, journalAttempt: 2 },
    audit: ["task.operator-action"],
  })),
  ...[false, true].map((started): Route => ({
    label: `planner question budget with an attempted answer ${started}`,
    prepare(f) {
      const state = questionForBudget(f, started);
      return { apply: () => resume(f, state) };
    },
    output: {
      stage: "implement",
      holdReason: started ? "executor-question" : null,
      journalAttempt: 1,
    },
    audit: [
      "task.operator-action",
      "task.recovery-budget-reset",
      ...(started ? ["task.question-escalated" as const] : []),
    ],
  })),
  ...[false, true].flatMap((operator) =>
    ["check-version", "review-rules", "rereview"].map((why): Route => ({
      label: `restart review ${operator ? "operator" : "publisher"} / ${why}`,
      prepare(f) {
        const state = mergeReview(
          f,
          operator ? "approval-stale" : null,
          why !== "check-version",
          why === "review-rules",
        );
        return {
          apply: () =>
            operator ? resume(f, state) : f.store.restartV2MergeApproval(state),
        };
      },
      output: {
        stage: why === "rereview" ? "ai-review" : "check",
        holdReason: null,
        journalAttempt: 2,
        patchId: why === "rereview" ? patchId : null,
      },
      audit: [
        operator ? "task.operator-action" : "task.approval-invalidated",
        ...(why === "rereview" ? [] : ["task.verification-pinned" as const]),
      ],
    })),
  ),
  {
    label: "publisher invalidates rule approval after Goal revision",
    prepare(f) {
      const state = seed(f, "merge-queue", null, { prNumber: 7 });
      append(f, "task.rule-approval", { goalAutoMergeRevision: -1 });
      return { apply: () => f.store.restartV2MergeApproval(state) };
    },
    output: { stage: "human-review", holdReason: null, journalAttempt: 1 },
    audit: ["task.approval-invalidated"],
  },
  ...[1, 2].map((roundTrips): Route => ({
    label: `immediate Planner overturn at round ${roundTrips}`,
    prepare(f) {
      return { apply: answeredQuestion(f, "ai-review", roundTrips).overturn };
    },
    output: {
      stage: "implement",
      holdReason: roundTrips === 1 ? null : "round-trip-limit",
      roundTrips: roundTrips + 1,
      journalAttempt: 2,
      checkDigest: null,
    },
    audit: ["decision.planner-overturned"],
  })),
  {
    label: "pending Planner overturn after settlement",
    prepare(f) {
      const { settle, execution } = pendingOverturn(f);
      return {
        apply: settle,
        cleanup: () => reservedConductorExecutions.delete(execution.id),
      };
    },
    output: {
      stage: "implement",
      holdReason: null,
      journalAttempt: 2,
      roundTrips: 2,
    },
    audit: ["conductor.execution-finished"],
  },
  ...["credential-leak", "scan-incomplete", "unknown-stop"].map(
    (code): Route => ({
      label: `resume Planner boundary ${code}`,
      prepare(f) {
        const state = seed(f, "check", code, {
          reason: "planner-overturn-boundary",
        });
        return { apply: () => resume(f, state) };
      },
      output: {
        stage: "implement",
        holdReason: null,
        journalAttempt: 2,
        roundTrips: 2,
        candidateCommit: null,
      },
      audit: ["task.operator-action", "task.work-session-reset-requested"],
    }),
  ),
  {
    label: "legacy journal cap during operator resume",
    prepare(f) {
      const state = seed(f, "implement", "credential-leak", {
        journalAttempt: MAX_V2_JOURNAL_ATTEMPT,
      });
      return { apply: () => resume(f, state) };
    },
    output: {
      stage: "implement",
      holdReason: "journal-attempt-limit",
      journalAttempt: MAX_V2_JOURNAL_ATTEMPT,
    },
    audit: ["task.operator-action"],
  },
  ...[
    ["implement", "scope-replan"],
    ["plan", "investigator-replan"],
    ["check", "investigator-replan"],
    ["ai-review", "investigator-replan"],
  ].map(([stage, hold]): Route => ({
    label: `Planner replacement from ${stage} / ${hold}`,
    prepare(f) {
      return { apply: plannerReplacement(f, stage as V2Task["stage"], hold!) };
    },
    output: { stage: "withdrawn", holdReason: null, journalAttempt: 1 },
    audit: ["task.diagnosis-withdraw-authorized", "goal.planner-settled"],
  })),
];

for (const { label, prepare, output, audit } of routes) {
  for (const fault of [null, "task.stage-changed", ...audit] as const) {
    const name = fault === null ? label : `${label} / audit failure ${fault}`;
    test(name, () => {
      using f = fresh();
      const { apply, cleanup } = prepare(f);
      try {
        const before = snapshot(f);
        if (fault) rejectAudit(f, fault);
        const result = resultOf(apply);
        const after = snapshot(f);
        if (fault) {
          assert.deepEqual(result, { error: "write-failed" });
          assert.deepEqual(after, before);
        } else {
          assert.partialDeepStrictEqual(after.task, {
            ...output,
            revision: before.task.revision + 1,
          });
          const events = after.events.slice(before.events.length);
          assert.ok(
            events.some(
              ({ kind, subjectId }) =>
                kind === "task.stage-changed" && subjectId === f.taskId,
            ),
          );
          for (const kind of audit)
            assert.ok(
              events.some((event) => event.kind === kind),
              kind,
            );
          assert.deepEqual(f.errors, []);
        }
        compareSnapshot(name, result, after);
      } finally {
        cleanup?.();
      }
    });
  }
}

const corruptCases = [
  {
    label: "corrupt: automatic restart with credential-leak",
    prepare(f: Fixture) {
      const state = mergeReview(f, "credential-leak", false);
      return () => f.store.restartV2MergeApproval(state);
    },
    legacyStage: "check",
  },
  {
    label: "corrupt: Planner scope replacement from Check",
    prepare: (f: Fixture) => plannerReplacement(f, "check", "scope-replan"),
    legacyStage: "withdrawn",
    request: {
      actor: "planner",
      route: "task-replacement",
      executionId: "planner-replacement",
      invocationId: "planner-invocation",
    },
  },
] as const;

for (const scenario of corruptCases) {
  const { label, prepare, legacyStage } = scenario;
  test(label, () => {
    using f = fresh();
    f.conductor(); // Store の拒否通知を fixture が受け取る。
    const apply = prepare(f);
    const before = snapshot(f);
    const result = resultOf(apply);
    const after = snapshot(f);
    if (reference) {
      assert.partialDeepStrictEqual(after.task, {
        stage: legacyStage,
        holdReason: null,
      });
    } else {
      assert.deepEqual(after.task, before.task);
      assert.deepEqual(after.note, before.note);
      assert.deepEqual(after.bookkeeping, before.bookkeeping);
      const events = after.events.slice(before.events.length);
      assert.deepEqual(
        events.map(({ kind }) => kind),
        ["task.hold-command-rejected"],
      );
      assert.deepEqual(events[0]!.data, {
        revision: before.task.revision,
        stage: before.task.stage,
        holdReason: before.task.holdReason,
        ...("request" in scenario && { request: scenario.request }),
      });
      assert.deepEqual(f.errors, [
        { taskId: f.taskId, code: "hold-command-rejected" },
      ]);
    }
    compareSnapshot(label, result, after);
  });

  if (!reference && process.env.AB_TASK_RESUME_COMPARE !== "1")
    test(label + " / audit failure task.hold-command-rejected", () => {
      using f = fresh();
      const apply = prepare(f);
      const before = snapshot(f);
      rejectAudit(f, "task.hold-command-rejected");
      assert.throws(apply, { code: "write-failed" });
      assert.deepEqual(snapshot(f), before);
    });
}

if (!reference && process.env.AB_TASK_RESUME_COMPARE !== "1") {
  for (const hold of [
    "transient-stage-retry",
    "rate-limited",
    "rate-limit",
    "host-network-outage",
  ] as const) {
    for (const [fault, saved] of [
      ["corrupt time", { startedAtMs: null }],
      [
        "different hold",
        {
          hold: hold === "rate-limit" ? "transient-stage-retry" : "rate-limit",
        },
      ],
    ] as const) {
      for (const channel of ["cli", "operator-ui"] as const) {
        test(`operator resumes with invalid saved wait / ${hold} / ${fault} / ${channel}`, () => {
          using f = fresh();
          const state = seed(f, "check", hold);
          appendSavedWait(f, state, saved);
          assert.deepEqual(f.store.waitingV2Tasks(), []);
          const before = snapshot(f);

          assert.partialDeepStrictEqual(
            f.store.resumeV2Task(f.taskId, state.revision, channel),
            {
              stage: "check",
              revision: state.revision + 1,
              holdReason: null,
              journalAttempt: 2,
            },
          );
          const events = snapshot(f).events.slice(before.events.length);
          assert.deepEqual(
            events.map(({ kind }) => kind),
            ["task.operator-action", "task.stage-changed"],
          );
          assert.partialDeepStrictEqual(events[0]!.data, {
            action: "resume",
            origin: channel,
            answerer: { kind: "human" },
          });
        });
      }
    }
  }

  const recoveryHolds = new Set([
    "transient-stage-retry",
    "rate-limited",
    "rate-limit",
    "host-network-outage",
  ]);
  const preAuditRejectHolds = new Set([
    "withdraw-pending",
    "planner-overturn-pending",
    "merged-unbound",
    "credential-leak",
    "executor-question",
    "scan-incomplete",
  ]);
  const corruptWaitRejectHolds = [
    ...protectedHolds,
    ...holdCases.filter(
      (hold): hold is Exclude<(typeof holdCases)[number], null> =>
        hold !== null && !recoveryHolds.has(hold),
    ),
  ];
  for (const hold of new Set(corruptWaitRejectHolds)) {
    for (const [fault, saved] of [
      ["corrupt retry time", { retryAtMs: null }],
      ["wait for another hold", { hold: "transient-stage-retry" }],
    ] as const) {
      test(`operator rejects invalid saved wait / ${hold} / ${fault}`, () => {
        using f = fresh();
        const state = seed(f, "check", hold);
        appendSavedWait(f, state, saved);
        assert.deepEqual(f.store.waitingV2Tasks(), []);
        const before = snapshot(f);

        assert.throws(
          () => f.store.resumeV2Task(f.taskId, state.revision, "operator-ui"),
          { code: "invalid-transition" },
        );

        const after = snapshot(f);
        assert.deepEqual(after.task, before.task);
        assert.deepEqual(after.bookkeeping, before.bookkeeping);
        assert.deepEqual(
          after.events
            .slice(before.events.length)
            .map(({ kind, subjectId, data }) => ({ kind, subjectId, data })),
          preAuditRejectHolds.has(hold)
            ? []
            : [
                {
                  kind: "task.hold-command-rejected",
                  subjectId: f.taskId,
                  data: {
                    revision: state.revision,
                    stage: state.stage,
                    holdReason: hold,
                    request: {
                      actor: "operator",
                      origin: "operator-ui",
                      route: "resume",
                    },
                  },
                },
              ],
        );
      });
    }
  }

  for (const hold of ["credential-leak", "scan-incomplete"] as const) {
    for (const [fault, saved] of [
      ["corrupt retry time", { retryAtMs: null }],
      ["wait for another hold", { hold: "transient-stage-retry" }],
    ] as const) {
      test(`operator rejects invalid saved wait / implement / ${hold} / ${fault}`, () => {
        using f = fresh();
        const state = seed(f, "implement", hold);
        appendSavedWait(f, state, saved);
        const before = snapshot(f);
        assert.throws(
          () => f.store.resumeV2Task(f.taskId, state.revision, "operator-ui"),
          { code: "invalid-transition" },
        );
        const after = snapshot(f);
        assert.deepEqual(after.task, before.task);
        assert.deepEqual(after.bookkeeping, before.bookkeeping);
        assert.deepEqual(
          after.events
            .slice(before.events.length)
            .map(({ kind, subjectId, data }) => ({ kind, subjectId, data })),
          [
            {
              kind: "task.hold-command-rejected",
              subjectId: f.taskId,
              data: {
                revision: state.revision,
                stage: state.stage,
                holdReason: hold,
                request: {
                  actor: "operator",
                  origin: "operator-ui",
                  route: "resume",
                },
              },
            },
          ],
        );
      });
    }
  }

  for (const [hold, prepare, expected] of [
    [
      "approval-stale",
      (f: Fixture) => mergeReview(f, "approval-stale", true),
      { stage: "ai-review", holdReason: null },
    ],
    [
      "environment-resolve-interrupted",
      (f: Fixture) => seed(f, "implement", "environment-resolve-interrupted"),
      { stage: "implement", holdReason: null },
    ],
    [
      "environment-resolve-config-changed",
      (f: Fixture) =>
        seed(f, "implement", "environment-resolve-config-changed"),
      { stage: "implement", holdReason: null },
    ],
    [
      "merge-method-not-allowed",
      (f: Fixture) =>
        mergeReview(f, "merge-method-not-allowed", true, false, true),
      { stage: "merge-queue", holdReason: null },
    ],
  ] as const) {
    for (const [fault, saved] of [
      ["corrupt retry time", { retryAtMs: null }],
      ["wait for another hold", { hold: "transient-stage-retry" }],
    ] as const) {
      test(`operator resumes early hold despite invalid saved wait / ${hold} / ${fault}`, () => {
        using f = fresh();
        const state = prepare(f);
        appendSavedWait(f, state, saved);
        const before = snapshot(f);
        const resumed = f.store.resumeV2Task(
          f.taskId,
          state.revision,
          "operator-ui",
        );
        assert.partialDeepStrictEqual(resumed, expected);
        const after = snapshot(f);
        assert.deepEqual(
          after.events.slice(before.events.length).map(({ kind }) => kind),
          hold === "merge-method-not-allowed"
            ? ["task.operator-action", "task.stage-changed", "task.merge-ready"]
            : ["task.operator-action", "task.stage-changed"],
        );
      });
    }
  }

  test("Inbox shows the hold when the saved wait is for another hold", (t) => {
    using f = fresh();
    const state = seed(f, "check", "rate-limited");
    const heldRows = () =>
      f.store
        .inboxRows(false, "")
        .filter(
          ({ taskId, kind }) => taskId === f.taskId && kind === "task-v2-held",
        );

    // 詳細を読めない場合に、受付箱が保留を表示する経路も通す。
    f.store.workflowWrite((db) =>
      db.query("INSERT INTO v2_recovery VALUES (?, 'null')").run(f.taskId),
    );
    assert.throws(() => f.store.v2TaskOperatorView(f.taskId), {
      code: "read-failed",
    });
    t.mock.method(console, "warn", () => {});

    appendSavedWait(f, state);
    assert.deepEqual(heldRows(), []);

    appendSavedWait(f, state, { hold: "transient-stage-retry" });
    const rows = heldRows();
    assert.equal(rows.length, 1);
    assert.partialDeepStrictEqual(rows[0], {
      id: `task-v2-held:${f.taskId}:${state.revision}`,
      code: state.holdReason,
      resolved: 0,
    });
  });

  test("operator resume rejection records each channel", () => {
    using f = fresh();
    const state = seed(f, "check", "check-approval-required", {
      reason: "planner-overturn-boundary",
    });
    const before = snapshot(f);
    for (const channel of ["cli", "cli", "operator-ui"] as const)
      assert.throws(
        () => f.store.resumeV2Task(f.taskId, state.revision, channel),
        { code: "invalid-transition" },
      );
    const after = snapshot(f);
    assert.deepEqual(after.task, before.task);
    assert.deepEqual(after.bookkeeping, before.bookkeeping);
    const events = after.events.slice(before.events.length);
    assert.deepEqual(
      events.map(({ kind }) => kind),
      ["task.hold-command-rejected", "task.hold-command-rejected"],
    );
    assert.deepEqual(
      events.map(({ data }) => data),
      ["cli", "operator-ui"].map((origin) => ({
        revision: state.revision,
        stage: state.stage,
        holdReason: state.holdReason,
        request: { actor: "operator", origin, route: "resume" },
      })),
    );
  });

  test("operator rejection leaves no partial action when audit fails", () => {
    using f = fresh();
    const state = seed(f, "check", "check-approval-required", {
      reason: "planner-overturn-boundary",
    });
    const before = snapshot(f);
    rejectAudit(f, "task.hold-command-rejected");
    assert.throws(() => resume(f, state), { code: "write-failed" });
    assert.deepEqual(snapshot(f), before);
  });

  test("direct Planner overturn rejection records Workplace", () => {
    using f = fresh();
    const { overturn } = answeredQuestion(f, "check");
    const state = corruptRoundTrips(f);
    const before = snapshot(f);

    assert.throws(() => overturn(state.revision), {
      code: "invalid-transition",
    });

    const after = snapshot(f);
    assert.deepEqual(after.task, state);
    assert.deepEqual(after.note, before.note);
    assert.deepEqual(after.bookkeeping, before.bookkeeping);
    assert.deepEqual(
      after.events
        .slice(before.events.length)
        .map(({ kind, data }) => ({ kind, data })),
      [
        {
          kind: "task.hold-command-rejected",
          data: {
            revision: state.revision,
            stage: state.stage,
            holdReason: state.holdReason,
            request: {
              actor: "operator",
              origin: "operator-ui",
              route: "overturn-planner-answer",
            },
          },
        },
      ],
    );
  });

  test("pending Planner overturn leaves a running Check untouched when the stage record is malformed", () => {
    using f = fresh();
    const { settle, execution } = pendingOverturn(f);
    try {
      const state = corruptRoundTrips(f);
      const runId = f.store.workflowWrite((db, audit) =>
        beginCheckRun(db, audit, {
          taskId: f.taskId,
          name: "verification",
          mode: "gate",
          point: "before-ai-review",
          location: "verification-vm",
          commit: state.candidateCommit!,
        }),
      );
      const prior = snapshot(f);
      assert.partialDeepStrictEqual(settle(), { outcome: "discarded" });
      const after = snapshot(f);
      assert.deepEqual(after.task, state);
      assert.deepEqual(after.note, prior.note);
      assert.deepEqual(after.bookkeeping, prior.bookkeeping);
      assert.deepEqual(
        f.store.workflowRead((db) =>
          db.query("SELECT status FROM check_runs WHERE id = ?").get(runId),
        ),
        { status: "running" },
      );
      const events = after.events.slice(prior.events.length);
      assert.deepEqual(
        events.map(({ kind }) => kind),
        ["conductor.execution-finished", "task.hold-command-rejected"],
      );
      assert.partialDeepStrictEqual(events[1]?.data, {
        request: { actor: "host", route: "stage-record" },
      });
    } finally {
      reservedConductorExecutions.delete(execution.id);
    }
  });

  test("Planner overturn boundary rejection records Workplace", () => {
    using f = fresh();
    const { settle, execution } = pendingOverturn(f);
    try {
      const state = corruptRoundTrips(f);
      execution.boundaryStop = {
        kind: "boundary-violation",
        code: "credential-leak",
      };
      const before = snapshot(f);

      assert.partialDeepStrictEqual(settle(), { outcome: "discarded" });

      const after = snapshot(f);
      assert.deepEqual(after.task, state);
      const events = after.events.slice(before.events.length);
      assert.deepEqual(
        events.map(({ kind }) => kind),
        ["conductor.execution-finished", "task.hold-command-rejected"],
      );
      assert.deepEqual(events[1]!.data, {
        revision: state.revision,
        stage: state.stage,
        holdReason: "planner-overturn-pending",
        request: {
          actor: "operator",
          origin: "operator-ui",
          route: "overturn-planner-answer-boundary",
        },
      });
    } finally {
      reservedConductorExecutions.delete(execution.id);
    }
  });

  for (const fault of [false, true]) {
    test(`corrupt pending Planner overturn at Plan / audit fails ${fault}`, () => {
      using f = fresh();
      f.conductor();
      const { settle, execution } = pendingOverturn(f);
      const state = seed(f, "plan", "planner-overturn-pending");
      const prior = snapshot(f);
      if (fault) rejectAudit(f, "task.hold-command-rejected");
      try {
        if (fault) {
          assert.throws(settle, { code: "write-failed" });
          assert.deepEqual(snapshot(f), prior);
          assert.deepEqual(f.errors, []);
          return;
        }
        assert.partialDeepStrictEqual(settle(), { outcome: "discarded" });
        assert.deepEqual(f.stage(), state);
        assert.deepEqual(f.errors, [
          { taskId: f.taskId, code: "hold-command-rejected" },
        ]);
        assert.deepEqual(
          snapshot(f).events.findLast(
            ({ kind }) => kind === "task.hold-command-rejected",
          )?.data,
          {
            revision: state.revision,
            stage: state.stage,
            holdReason: state.holdReason,
            request: {
              actor: "operator",
              origin: "operator-ui",
              route: "overturn-planner-answer-settlement",
            },
          },
        );

        const oldTask = f.store.getTask(f.taskId)!;
        const receipt = f.store.proposeTask(
          {
            ...oldTask.content,
            title: "Independent task",
            paths: ["docs/other.md"],
          },
          { kind: "host" },
        );
        assert.equal(receipt.status, "registered");
        const other = f.store.transitionV2Task(receipt.taskId, 0, {
          stage: "plan",
          reason: "fixture",
          holdReason: "base-unavailable",
        })!;
        assert.equal(
          f.store.resumeV2Task(other.taskId, other.revision, "cli")?.holdReason,
          null,
        );
      } finally {
        reservedConductorExecutions.delete(execution.id);
      }
    });
  }
}

function seedWithdrawalResume(
  f: Fixture,
  stage: V2Task["stage"],
  hold: string | null,
  boundary: boolean,
  mergeInFlight = true,
) {
  const state = seed(f, stage, hold, {
    ...(boundary && { reason: "planner-overturn-boundary" }),
    prNumber: 7,
  });
  f.store.workflowWrite((_, audit) =>
    audit.append("goal.discard-authorized", "goal", f.goalId, {
      workflow: "v2",
      origin: "cli",
    }),
  );
  if (mergeInFlight)
    append(f, "task.publish-authorized", {
      step: "merge",
      operationId: "pending-merge",
      head: candidate,
      base,
      number: 7,
    });
  return state;
}

for (const stage of stages) {
  for (const hold of [
    null,
    ...protectedHolds,
    "executor-question",
    "scan-incomplete",
    "legacy-actor-hold",
  ] as const) {
    for (const boundary of [false, true]) {
      const label = `automatic resume parity: withdrawal with merge / ${stage} / ${hold} / boundary ${boundary}`;
      test(label, () => {
        using f = fresh();
        const before = seedWithdrawalResume(f, stage, hold, boundary);
        const count = f.store.listEvents({ limit: 100 }).length;
        const result = resultOf(() => resume(f, before));
        const task = f.stage();
        const denied =
          !activeStages.includes(stage) ||
          hold === null ||
          hold === "withdraw-pending" ||
          hold === "planner-overturn-pending" ||
          hold === "merged-unbound" ||
          hold === "executor-question" ||
          (stage === "check" &&
            !boundary &&
            (hold === "credential-leak" || hold === "scan-incomplete"));
        if (denied) {
          assert.deepEqual(result, { error: "invalid-transition" });
          assert.deepEqual(task, before);
        } else {
          assert.partialDeepStrictEqual(task, {
            stage,
            holdReason: null,
            journalAttempt: before.journalAttempt,
            revision: before.revision + 1,
          });
        }
        const events = f.store
          .listEvents({ limit: 100 })
          .toReversed()
          .slice(count)
          .map(({ kind, data }) => ({ kind, data }));
        automaticResumeSnapshot(label, { before, task, events });
      });
    }
  }
}

for (const fault of [
  null,
  "task.operator-action",
  "task.stage-changed",
  "task.hold-command-rejected",
] as const) {
  test(
    `automatic resume wiring: Check withdrawal with unresolved merge / ${fault}`,
    { skip: reference },
    (t) => {
      using f = fresh();
      f.conductor();
      const before = seedWithdrawalResume(f, "check", "credential-leak", true);
      const old = snapshot(f);
      if (fault === null || fault === "task.hold-command-rejected") {
        const { resumeWithdrawal } = taskFlowFromAnyState;
        t.mock.method(
          taskFlowFromAnyState,
          "resumeWithdrawal",
          (...[flow, params]: Parameters<typeof resumeWithdrawal>) =>
            resumeWithdrawal(flow, { ...params, boundary: false }),
        );
      }
      if (fault) rejectAudit(f, fault);
      assert.throws(() => resume(f, before), {
        code: fault ? "write-failed" : "invalid-transition",
      });
      if (fault) {
        assert.deepEqual(snapshot(f), old);
        assert.deepEqual(f.errors, []);
      } else {
        assert.deepEqual(f.stage(), before);
        assert.deepEqual(f.errors, [
          { taskId: f.taskId, code: "hold-command-rejected" },
        ]);
        assert.deepEqual(
          snapshot(f)
            .events.slice(old.events.length)
            .map(({ kind, data }) => ({ kind, data })),
          [
            {
              kind: "task.hold-command-rejected",
              data: {
                revision: before.revision,
                stage: "check",
                holdReason: "credential-leak",
                request: { actor: "operator", origin: "cli", route: "resume" },
              },
            },
          ],
        );
      }
    },
  );
}
