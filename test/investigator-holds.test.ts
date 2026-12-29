import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ConductorExecution,
  reservedConductorExecutions,
} from "../src/local-orchestrator/conductor-execution.ts";
import { tickInvestigator } from "../src/local-orchestrator/investigator-runtime.ts";
import { ConfigError } from "../src/config/messages.ts";
import { CredentialScanIncomplete } from "../src/local-orchestrator/credential-scan.ts";
import { GoalPlannerFailure } from "../src/local-orchestrator/goal-planning.ts";
import { escalateQuestion } from "../src/local-orchestrator/executor-question.ts";
import { heldDiagnosisContext } from "../src/local-orchestrator/investigator-store.ts";
import { OrchestratorStoreError } from "../src/local-orchestrator/store.ts";
import { recordRepair } from "../src/local-orchestrator/repair-store.ts";
import {
  auditRejectedTaskHold,
  recordRejectedTaskHold,
} from "../src/local-orchestrator/task-hold-rejection.ts";
import {
  classifyStop,
  type StopReason,
} from "../src/local-orchestrator/stop-reasons.ts";
import {
  finishV2HostCheck,
  interruptV2HostCheck,
} from "../src/local-orchestrator/v2-host-check-store.ts";
import {
  beginCheckRun,
  MAX_V2_JOURNAL_ATTEMPT,
  recordV2RecoveryAttempt,
  recordV2RecoveryDuration,
  type V2Task,
} from "../src/local-orchestrator/workflow-store.ts";
import {
  at,
  base,
  candidate,
  digest,
  fixture,
  type Options,
} from "./conductor-fixture.ts";
import { corruptStageCollisions } from "./local-orchestrator-fixture.ts";

type Fixture = ReturnType<typeof fixture>;
type Setup = (fixture: Fixture, state: V2Task) => void;
type AuditFault =
  | "conductor.result-applied"
  | "task.stage-changed"
  | "task.investigator-finished"
  | "task.repair-action-finished"
  | "task.repair-state"
  | "task.question-escalated"
  | "host-check.v2-settled"
  | "task.hold-command-rejected"
  | "task.scope-replan-finished";
const now = Date.parse(at);
const snapshotMode = process.env.AB_INVESTIGATOR_HOLD_SNAPSHOTS === "1";
const legacy = process.env.AB_INVESTIGATOR_HOLD_LEGACY === "1";
const protectedHolds = [
  "withdraw-pending",
  "planner-overturn-pending",
  "merged-unbound",
  "credential-leak",
  "host-check-interrupted",
] as const;

function task(
  f: Fixture,
  stage: V2Task["stage"],
  holdReason: string | null,
  fields = {},
) {
  return f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage,
    reason: "fixture-setup",
    holdReason,
    baseMainCommit: base,
    candidateCommit: candidate,
    candidateDigest: digest,
    ...fields,
  })!;
}

function rejectAudit(f: Fixture, kind: AuditFault) {
  f.store.workflowWrite((db) =>
    db.exec(`
    CREATE TEMP TRIGGER reject_fixture_audit BEFORE INSERT ON events
    WHEN NEW.kind = '${kind}'
      ${kind === "task.repair-state" ? "AND json_extract(NEW.data, '$.status') = 'failed'" : ""}
    BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END;
  `),
  );
}

function observations(f: Fixture) {
  return f.store
    .listEvents({ subjectId: f.taskId, limit: 100 })
    .toReversed()
    .filter(({ kind }) =>
      /^(task\.(stage-changed|investigator-|scope-replan-|repair-|hold-command-rejected|question-|recovery-attempt|recovery-exhausted)|host-check\.|check\.)/.test(
        kind,
      ),
    )
    .map(({ kind, data }) => ({ kind, data }));
}

function snapshot(
  f: Fixture,
  label: string,
  prior: ReturnType<typeof observations>,
) {
  if (!snapshotMode) return;
  const {
    updatedAt: _updatedAt,
    taskId: _taskId,
    goalId: _goalId,
    ...state
  } = f.stage();
  const events = observations(f).slice(prior.length);
  const value = JSON.stringify({ label, state, events })
    .replaceAll(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<id>")
    .replaceAll(/lo\/task-[0-9a-f]{8}/g, "<branch>")
    .replaceAll(/executor-[0-9a-f]{64}/g, "<session>")
    .replaceAll(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<time>")
    .replaceAll(/("elapsedMs":)\d+/g, (_match, key: string) => key + "0");
  console.log("INVESTIGATOR_HOLD " + value);
}

const humanDiagnosis = {
  class: "task-content",
  recommended: "human",
  evidence: [{ kind: "trace", ref: "Fixture held Task" }],
};

const regularOptions: Options = {
  investigator: {
    async investigate() {
      return humanDiagnosis;
    },
  },
};

function repeatedCause(f: Fixture, state: V2Task) {
  f.store.workflowWrite((db, audit) =>
    audit.append("task.investigator-finished", "task", state.taskId, {
      revision: state.revision - 1,
      executionId: "previous-investigation",
      cause: heldDiagnosisContext(db, state, now).cause,
      decision: { action: "human", reason: "recommended-human" },
    }),
  );
}

function blockedRepair(f: Fixture, state: V2Task) {
  f.store.workflowWrite((_db, audit) => {
    for (let i = 0; i < 4; i++)
      recordRepair(audit, state, "environment", { status: "investigating" });
  });
}

function exhaustedRestart(f: Fixture, state: V2Task, started = true) {
  const action = "restart-workplace-component";
  const executionId = "pending-restart";
  f.store.workflowWrite((_db, audit) => {
    for (const id of ["old-restart", executionId]) {
      audit.append("task.repair-action-authorized", "task", state.taskId, {
        revision: state.revision,
        action,
        executionId: id,
        deferred: true,
      });
      if (id === "old-restart")
        audit.append("task.repair-action-finished", "task", state.taskId, {
          action,
          executionId: id,
          status: "failed",
        });
    }
    recordRepair(
      audit,
      state,
      "environment",
      { status: "repairing", action },
      executionId,
    );
    if (started)
      audit.append("task.repair-action-started", "task", state.taskId, {
        executionId,
      });
  });
}

type SettlementCase = {
  label: string;
  from?: V2Task["stage"];
  to?: V2Task["stage"];
  hold?: string;
  stop?: StopReason;
  reason?: string;
  repair?: "investigating" | "restart-workplace-component";
  withoutExecutionId?: true;
  expected: "fixed" | "action-failed" | "superseded" | "unsettled";
};

const outageStop = {
  kind: "recoverable",
  code: "host-network-outage",
  condition: { kind: "condition", outageEventId: "fixture-outage" },
  deadlineMs: now + 60_000,
} satisfies StopReason;

const settlementCases: SettlementCase[] = [
  {
    label: "the Workplace restart keeps a diagnosable hold unsettled",
    hold: "env-missing",
    repair: "restart-workplace-component",
    expected: "unsettled",
  },
  {
    label:
      "the Workplace restart keeps a diagnosable hold unsettled despite stage progress",
    to: "ai-review",
    hold: "env-missing",
    repair: "restart-workplace-component",
    expected: "unsettled",
  },
  {
    label:
      "a settled Workplace restart leaves its action audit to the restart handler",
    to: "ai-review",
    repair: "restart-workplace-component",
    expected: "fixed",
  },
  {
    label: "withdrawn takes precedence over a diagnosable hold",
    to: "withdrawn",
    hold: "env-missing",
    expected: "superseded",
  },
  {
    // Exercise the withdrawal code independently of the supplied stop details.
    label: "withdraw-pending takes precedence over a supplied recoverable stop",
    hold: "withdraw-pending",
    stop: outageStop,
    expected: "superseded",
  },
  {
    label: "operator-resume takes precedence over stage progress",
    to: "ai-review",
    reason: "operator-resume",
    expected: "superseded",
  },
  {
    label: "stage progress supersedes an investigation",
    to: "ai-review",
    repair: "investigating",
    expected: "superseded",
  },
  {
    label:
      "a transition without a stage or hold change supersedes an investigation",
    repair: "investigating",
    expected: "superseded",
  },
  {
    label: "a diagnosable hold supersedes an investigation",
    hold: "env-missing",
    repair: "investigating",
    expected: "superseded",
  },
  {
    label: "a recoverable hold supersedes an investigation",
    hold: outageStop.code,
    stop: outageStop,
    repair: "investigating",
    expected: "superseded",
  },
  {
    label: "a diagnosable hold fails an ordinary repair action",
    hold: "env-missing",
    expected: "action-failed",
  },
  {
    label:
      "a diagnosable hold fails an ordinary repair action despite stage progress",
    to: "ai-review",
    hold: "env-missing",
    expected: "action-failed",
  },
  {
    label: "a repair without an execution ID records only its repair state",
    hold: "env-missing",
    withoutExecutionId: true,
    expected: "action-failed",
  },
  {
    label: "a recoverable hold keeps a repair unsettled despite stage progress",
    to: "ai-review",
    hold: outageStop.code,
    stop: outageStop,
    expected: "unsettled",
  },
  {
    label: "an unheld repair at the same stage stays unsettled",
    expected: "unsettled",
  },
  ...["auth-required", "credential-leak", "task-budget"].map(
    (hold): SettlementCase => ({
      label: `${hold} takes the repair out of Conductor's hands`,
      hold,
      expected: "superseded",
    }),
  ),
  {
    label: "scope-replan supersedes a repair despite stage progress",
    to: "ai-review",
    hold: "scope-replan",
    expected: "superseded",
  },
  {
    label: "needs-scope fails a repair despite stage progress",
    to: "ai-review",
    hold: "needs-scope",
    expected: "action-failed",
  },
  {
    label: "needs-scope fails a repair without stage progress",
    hold: "needs-scope",
    expected: "action-failed",
  },
  ...(
    [
      ["plan", "implement"],
      ["implement", "check"],
      ["check", "ai-review"],
      ["ai-review", "human-review"],
      ["ai-review", "merge-queue"],
    ] as const
  ).map(([from, to]): SettlementCase => ({
    label: `${from} to ${to} fixes a repair`,
    from,
    to,
    expected: "fixed",
  })),
  ...(
    [
      "plan",
      "implement",
      "check",
      "ai-review",
      "human-review",
      "merge-queue",
    ] as const
  ).map((from): SettlementCase => ({
    label: `done from ${from} fixes a repair`,
    from,
    to: "done",
    expected: "fixed",
  })),
  ...(
    [
      ["check", "implement"],
      ["ai-review", "check"],
      ["human-review", "ai-review"],
      ["check", "merge-queue"],
    ] as const
  ).map(([from, to]): SettlementCase => ({
    label: `${from} to ${to} supersedes a repair`,
    from,
    to,
    expected: "superseded",
  })),
];

for (const scenario of settlementCases) {
  test(`Repair settlement: ${scenario.label}`, () => {
    using f = fixture();
    const before = task(f, scenario.from ?? "check", null);
    const action =
      scenario.repair === "restart-workplace-component"
        ? scenario.repair
        : "retry-stage";
    const executionId = scenario.withoutExecutionId
      ? undefined
      : "fixture-repair";
    f.store.workflowWrite((_db, audit) =>
      recordRepair(
        audit,
        before,
        "environment",
        scenario.repair === "investigating"
          ? { status: "investigating" }
          : { status: "repairing", action },
        executionId,
      ),
    );
    const prior = observations(f);
    const stage = scenario.to ?? before.stage;
    const hold = scenario.hold ?? null;
    assert.doesNotThrow(() =>
      task(f, stage, hold, {
        reason: scenario.reason ?? "fixture-transition",
        stop: scenario.stop,
      }),
    );
    const next = f.stage();
    assert.equal(next.revision, before.revision + 1);
    assert.equal(next.stage, stage);
    assert.equal(next.holdReason, hold);
    const repairEvents = observations(f)
      .slice(prior.length)
      .filter(({ kind }) => kind.startsWith("task.repair-"));
    if (scenario.expected === "unsettled") {
      assert.deepEqual(repairEvents, []);
      return;
    }
    const outcomes = {
      fixed: { status: "fixed" },
      "action-failed": {
        status: "failed",
        reason: "repair-action-failed",
        action,
      },
      superseded: { status: "failed", reason: "repair-superseded" },
    };
    assert.deepEqual(repairEvents, [
      ...(scenario.repair === undefined && executionId
        ? [
            {
              kind: "task.repair-action-finished",
              data: {
                action,
                executionId,
                status:
                  scenario.expected === "action-failed"
                    ? "failed"
                    : scenario.expected,
              },
            },
          ]
        : []),
      {
        kind: "task.repair-state",
        data: {
          revision: next.revision,
          cause: "environment",
          ...(executionId && { executionId }),
          ...outcomes[scenario.expected],
        },
      },
    ]);
  });
}

type InvestigatorCase = {
  label: string;
  to: string;
  from?: string;
  stage?: V2Task["stage"];
  options?: Options;
  fields?: object;
  setup?: Setup;
  audit?: AuditFault;
};

const investigatorCases: InvestigatorCase[] = [
  {
    label: "expired review",
    from: "review-concern",
    stage: "ai-review",
    to: "investigator-human",
    options: { clock: () => Date.now() + 86_400_000 },
    audit: "task.investigator-finished",
  },
  {
    label: "review journal limit",
    from: "review-concern",
    stage: "ai-review",
    to: "journal-attempt-limit",
    fields: { journalAttempt: MAX_V2_JOURNAL_ATTEMPT },
  },
  {
    label: "elapsed task budget",
    to: "task-budget",
    options: {
      recovery: { recoveryBudget: { maxElapsedMs: 60_000, maxAttempts: 10 } },
    },
    setup: (f, state) =>
      f.store.workflowWrite((db, audit) => {
        recordV2RecoveryDuration(db, audit, state, 60_000);
      }),
  },
  {
    label: "collision limit",
    to: "collision-limit",
    fields: { collisions: 3 },
  },
  {
    label: "round trip limit",
    to: "round-trip-limit",
    fields: { roundTrips: 3 },
  },
  {
    label: "repeat cause",
    to: "investigator-human",
    setup: repeatedCause,
    audit: "task.investigator-finished",
  },
  {
    label: "slot configuration",
    to: "config-invalid",
    options: {
      onSlotRequest() {
        throw new ConfigError("vmJobs", "Fixture refusal", "Fixture budget");
      },
    },
  },
  {
    label: "diagnosis human",
    to: "investigator-human",
    audit: "task.investigator-finished",
  },
  {
    label: "diagnosis credential",
    to: "credential-leak",
    options: {
      investigator: {
        async investigate() {
          throw new GoalPlannerFailure("credential-leak");
        },
      },
    },
    audit: "task.investigator-finished",
  },
  {
    label: "diagnosis prerequisite",
    from: "env-missing",
    to: "auth-required",
    options: {
      investigator: {
        async investigate() {
          throw new GoalPlannerFailure("auth-required");
        },
      },
    },
    audit: "task.repair-state",
  },
  {
    label: "diagnosis repair failed",
    from: "env-missing",
    to: "repair-failed",
    options: {
      investigator: {
        async investigate() {
          return { ...humanDiagnosis, class: "environment" };
        },
      },
    },
  },
  {
    label: "blocked repair",
    from: "env-missing",
    to: "repair-failed",
    setup: blockedRepair,
    audit: "task.repair-state",
  },
  {
    label: "workplace restart exhausted",
    from: "env-missing",
    to: "repair-failed",
    setup: exhaustedRestart,
    audit: "task.repair-action-finished",
  },
  {
    label: "diagnosis replan failure",
    from: "investigator-replan",
    to: "investigator-human",
    audit: "task.investigator-finished",
  },
  {
    label: "scope replan failure",
    from: "scope-replan",
    stage: "implement",
    to: "investigator-human",
    audit: "task.scope-replan-finished",
  },
  {
    label: "scope replan retry limit",
    from: "scope-replan",
    stage: "implement",
    to: "replan-retry-limit",
    setup: (f, state) =>
      f.store.workflowWrite((_db, audit) => {
        for (const executionId of ["first-replan", "second-replan"])
          audit.append(
            "task.diagnosis-replan-authorized",
            "task",
            state.taskId,
            {
              revision: state.revision,
              executionId,
            },
          );
      }),
    audit: "task.scope-replan-finished",
  },
];

for (const entry of investigatorCases)
  for (const fault of [false, true]) {
    const label = `${entry.label} audit failure ${fault}`;
    test("investigator hold parity: " + label, async () => {
      using f = fixture({ ...regularOptions, ...entry.options });
      const before = task(
        f,
        entry.stage ?? "plan",
        entry.from ?? "actor-failed",
        entry.fields,
      );
      entry.setup?.(f, before);
      const prior = observations(f);
      if (fault) {
        rejectAudit(f, entry.audit ?? "task.stage-changed");
        await assert.rejects(f.conductor().tick(), { code: "write-failed" });
        assert.deepEqual(f.stage(), before);
      } else {
        assert.equal(await f.conductor().tick(), true);
        assert.partialDeepStrictEqual(f.stage(), {
          stage: before.stage,
          revision: before.revision + 1,
          journalAttempt: before.journalAttempt,
          roundTrips: before.roundTrips,
          holdReason: entry.to,
        });
        assert.ok(
          !observations(f).some(
            ({ kind }) => kind === "task.hold-command-rejected",
          ),
        );
      }
      snapshot(f, label, prior);
    });
  }

for (const admission of [true, false])
  for (const fault of [true, false]) {
    const label = `review ${admission ? "admission budget" : "missing goal note"} audit failure ${fault}`;
    test("investigator hold parity: " + label, async () => {
      const recoveryBudget = { maxElapsedMs: 60_000, maxAttempts: 1 };
      let spendBudget = false;
      using f = fixture({
        review: "concern",
        reviewNotes: "A finding to diagnose.",
        recovery: { recoveryBudget },
        investigator: {
          async investigate() {
            assert.fail("recovery is blocked before admission");
          },
        },
        async scan() {
          if (!spendBudget) return;
          spendBudget = false;
          f.store.workflowWrite((db, audit) =>
            recordV2RecoveryAttempt(db, audit, f.taskId, recoveryBudget, {
              kind: "investigator-call",
              cause: heldDiagnosisContext(db, f.stage(), now).cause,
            }),
          );
        },
      });
      const conductor = f.conductor();
      for (let i = 0; i < 4; i++) await conductor.tick();
      const before = f.stage();
      assert.equal(before.holdReason, "review-concern");
      if (admission) spendBudget = true;
      else f.store.getGoalNote = () => null;
      const prior = observations(f);
      if (fault) {
        rejectAudit(f, "task.investigator-finished");
        await assert.rejects(conductor.tick(), { code: "write-failed" });
        assert.deepEqual(f.stage(), before);
      } else {
        assert.equal(await conductor.tick(), true);
        assert.partialDeepStrictEqual(f.stage(), {
          stage: before.stage,
          journalAttempt: before.journalAttempt,
          holdReason: admission ? "task-budget" : "investigator-human",
        });
      }
      snapshot(f, label, prior);
    });
  }

function investigatorTick(
  f: Fixture,
  options:
    | Pick<
        Parameters<typeof tickInvestigator>[0],
        | "goalPlanner"
        | "investigate"
        | "scan"
        | "workplaceRepair"
        | "readInvestigatorGuestOutput"
      >
    | undefined = regularOptions.investigator,
  onDispatch?: (execution: ConductorExecution) => void,
  durationNow = () => 0,
) {
  const { store } = f;
  f.conductor();
  return tickInvestigator(
    { store, currentMain: async () => base, ...options },
    { maxAttempts: 10, maxElapsedMs: 60_000 },
    Date.now,
    durationNow,
    () => () => {},
    () => true,
    () => true,
    async (target, _acquire, work) => {
      const execution = store.workflowRead(
        (db) => new ConductorExecution("fixture-investigator", target, db),
      );
      onDispatch?.(execution);
      reservedConductorExecutions.add(execution.id);
      try {
        return await store.runConductorExecution(execution, () =>
          work(async () => () => {}, execution),
        );
      } finally {
        reservedConductorExecutions.delete(execution.id);
      }
    },
  );
}

function seedInterruptedInvestigation(
  f: Fixture,
  state: V2Task,
  attachment = false,
) {
  f.store.workflowWrite((db, audit) =>
    audit.append("task.investigator-started", "task", state.taskId, {
      revision: state.revision,
      executionId: "interrupted-investigation",
      cause: heldDiagnosisContext(db, state, now).cause,
      attachment,
    }),
  );
}

function addInvestigatorTask(f: Fixture, name: string) {
  const original = f.store.getTask(f.taskId)!;
  const receipt = f.store.proposeTask(
    { ...original.content, title: name, paths: [`docs/${name}.md`] },
    { kind: "host" },
  );
  assert.equal(receipt.status, "registered");
  return receipt;
}

test("Investigator skips withdrawn held Tasks when routing candidates", async () => {
  using f = fixture(regularOptions);
  const held = task(f, "implement", "actor-failed");
  const withdrawn = f.store.transitionV2Task(held.taskId, held.revision, {
    stage: "withdrawn",
    reason: "operator-withdraw",
  })!;
  const doneTask = addInvestigatorTask(f, "terminal-done");
  const started = f.store.transitionV2Task(doneTask.taskId, 0, {
    stage: "implement",
    reason: "fixture",
    baseMainCommit: base,
    candidateCommit: candidate,
    holdReason: "actor-failed",
  })!;
  f.store.transitionV2Task(doneTask.taskId, started.revision, {
    stage: "done",
    reason: "pr-merged",
    holdReason: "actor-failed",
  });
  f.store.workflowWrite((db) => {
    for (const taskId of [held.taskId, doneTask.taskId])
      db.query("UPDATE tasks SET status = 'registered' WHERE id = ?").run(
        taskId,
      );
  });
  let calls = 0;
  const result = await investigatorTick(f, {
    async investigate() {
      calls++;
      return humanDiagnosis;
    },
  });
  assert.equal(result, false);
  assert.equal(calls, 0);
  assert.equal(f.store.v2Task(held.taskId)?.revision, withdrawn.revision);
});

test("investigator routing wiring: legacy records use the held code and existing attempt count", async () => {
  using f = fixture(regularOptions);
  const state = task(f, "plan", "actor-failed");
  f.store.workflowWrite((db, audit) => {
    db.query("INSERT INTO v2_recovery VALUES (?, ?)").run(
      state.taskId,
      JSON.stringify({ attempts: [] }),
    );
    audit.append("task.stage-changed", "task", state.taskId, {
      revision: state.revision,
      hold: state.holdReason,
    });
  });
  assert.equal(await investigatorTick(f), true);
  assert.equal(f.stage().holdReason, "investigator-human");
  assert.partialDeepStrictEqual(
    observations(f).findLast(
      ({ kind }) => kind === "task.investigator-finished",
    )?.data,
    { decision: { action: "human", reason: "recommended-human" } },
  );
});

for (const [history, expected] of [
  ["valid", ["recovery", "repair", "origin"]],
  ["corrupt repair", ["recovery", "repair"]],
  ["corrupt attachment budget", ["recovery", "recovery", "repair", "origin"]],
] as const) {
  test(`investigator routing reads: ${history} preserves the candidate read order`, async () => {
    using f = fixture(regularOptions);
    const { store } = f;
    const state = task(
      f,
      "implement",
      history === "corrupt repair" ? "actor-failed" : "round-trip-limit",
    );
    store.workflowWrite((db, audit) => {
      if (history === "corrupt repair")
        audit.append("task.repair-state", "task", state.taskId, {
          status: "unknown",
        });
      if (history === "corrupt attachment budget")
        db.query("INSERT INTO v2_recovery VALUES (?, ?)").run(
          state.taskId,
          JSON.stringify({ attempts: [], elapsedMs: null }),
        );
    });
    const reads: string[] = [];
    const workflowRead = store.workflowRead.bind(store);
    store.workflowRead = (read) =>
      workflowRead((connection) => {
        let collecting = false;
        return read(
          new Proxy(connection, {
            get(target, property, receiver) {
              if (property === "query")
                return (sql: string) => {
                  if (
                    sql.startsWith(
                      "SELECT s.task_id AS taskId FROM task_stages s JOIN goals",
                    )
                  )
                    collecting = true;
                  if (collecting) {
                    if (sql.startsWith("SELECT data FROM v2_recovery"))
                      reads.push("recovery");
                    if (sql.includes("AS readable FROM events e"))
                      reads.push("repair");
                    if (sql.includes("e.data AS history")) reads.push("origin");
                  }
                  return target.query(sql);
                };
              const value: unknown = Reflect.get(target, property, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
        );
      });
    try {
      await investigatorTick(f);
    } finally {
      store.workflowRead = workflowRead;
    }
    assert.deepEqual(reads, expected);
    const rejections = observations(f)
      .filter(({ kind }) => kind === "task.hold-command-rejected")
      .map(({ data }) => data);
    assert.deepEqual(
      rejections,
      history === "valid"
        ? []
        : [
            {
              revision: state.revision,
              stage: state.stage,
              holdReason: state.holdReason,
              request: {
                actor: "host",
                route:
                  history === "corrupt repair"
                    ? "repair-action-record"
                    : "investigator-routing",
              },
            },
          ],
    );
  });
}

for (const [code, canDiagnose] of [
  ["host-error", true],
  ["session-busy", true],
  ["missing-v2-base", false],
] as const) {
  test(`investigator routing wiring: conductor-error uses the saved ${code} stop`, async () => {
    using f = fixture(regularOptions);
    const stop = classifyStop({ code }, now);
    const state = task(f, "implement", "conductor-error", {
      reason: code,
      stop,
    });
    assert.partialDeepStrictEqual(
      observations(f).findLast(({ kind }) => kind === "task.stage-changed")
        ?.data,
      { hold: "conductor-error", stop },
    );
    let diagnoses = 0;
    const changed = await investigatorTick(f, {
      async investigate() {
        diagnoses++;
        return { ...humanDiagnosis, recommended: "retry-stage" };
      },
    });
    assert.deepEqual(f.errors, []);
    assert.ok(
      !observations(f).some(
        ({ kind }) => kind === "task.hold-command-rejected",
      ),
    );
    assert.equal(changed, canDiagnose);
    assert.equal(diagnoses, canDiagnose ? 1 : 0);
    if (canDiagnose)
      assert.partialDeepStrictEqual(f.stage(), {
        stage: state.stage,
        holdReason: null,
        journalAttempt: state.journalAttempt + 1,
      });
    else assert.deepEqual(f.stage(), state);
  });
}

for (const status of ["none", "queued", "running"] as const) {
  test(`investigator routing storage rejection: the only Goal slot with execution ${status}`, async () => {
    using f = fixture({ ...regularOptions, goalConcurrency: 1 });
    const { store } = f;
    task(f, "implement", null);
    const execution =
      status === "none"
        ? undefined
        : store.createExecution({
            actor: "Executor",
            mode: "task",
            requestedBy: { kind: "host" },
            taskId: f.taskId,
          });
    if (execution && status === "running") store.startExecution(execution.id);
    const state = task(f, "implement", "actor-failed");
    const sibling = addInvestigatorTask(f, "healthy");
    store.workflowWrite((_db, audit) =>
      audit.append("task.stage-changed", "task", state.taskId, {
        revision: state.revision,
        hold: state.holdReason,
        stop: null,
      }),
    );
    assert.equal(store.nextStartableV2Task(), null);
    assert.equal(await investigatorTick(f), false);
    assert.equal(store.nextStartableV2Task(), null);
    if (execution) {
      store.finishExecution(execution.id, "cancelled");
    }
    assert.equal(store.nextStartableV2Task(), null);
    assert.equal(
      store.beginV2Stage(
        sibling.taskId,
        store.v2Task(sibling.taskId)!.revision,
      ),
      false,
    );
    assert.deepEqual(f.stage(), state);
    assert.deepEqual(f.errors, [
      { taskId: state.taskId, code: "hold-command-rejected" },
    ]);
  });
}

for (const [holdReason, stop] of [
  ["human-review-required", null],
  [
    "executor-question",
    { kind: "human-only", code: "executor-question", diagnosable: true },
  ],
  ["investigator-human", undefined],
  ["task-budget", undefined],
  ["replan-retry-limit", undefined],
  ["repeated-scope-request", undefined],
  ["replan-limit", undefined],
] as const) {
  test(`investigator routing wiring: leaves ${holdReason} with the operator`, async () => {
    using f = fixture(regularOptions);
    const state = task(f, "implement", holdReason);
    f.store.workflowWrite((db, audit) => {
      db.query("INSERT INTO v2_recovery VALUES (?, 'null')").run(state.taskId);
      if (stop !== undefined)
        audit.append("task.stage-changed", "task", state.taskId, {
          revision: state.revision,
          hold: state.holdReason,
          stop,
        });
      if (holdReason === "replan-limit")
        audit.append("task.scope-routed", "task", state.taskId, {
          revision: state.revision,
          action: "human",
        });
    });
    assert.equal(
      await investigatorTick(f, {
        async investigate() {
          assert.fail("Task is waiting for the operator");
        },
      }),
      false,
    );
    assert.deepEqual(f.stage(), state);
    assert.ok(
      !observations(f).some(
        ({ kind }) => kind === "task.hold-command-rejected",
      ),
    );
    assert.deepEqual(f.errors, []);
  });
}

for (const [holdReason, history] of [
  ["round-trip-limit", "attached"],
  ["collision-limit", "attached"],
  ["round-trip-limit", "exhausted"],
  ["collision-limit", "repeated"],
  ["round-trip-limit", "10 attempts with null elapsed time"],
  ["collision-limit", "11 attempts including a missing cause"],
] as const) {
  test(`investigator routing wiring: skips ${holdReason} with ${history} evidence and older invalid history`, async () => {
    using f = fixture(regularOptions);
    task(f, "implement", "actor-failed");
    const state = task(f, "implement", holdReason);
    f.store.workflowWrite((db, audit) => {
      audit.append("task.investigator-finished", "task", state.taskId, {
        revision: state.revision - 2,
        executionId: "old-investigation",
        decision: { action: "human", reason: "recommended-human" },
      });
      if (history === "exhausted") {
        recordV2RecoveryDuration(db, audit, state, 60_000);
      } else if (
        history === "10 attempts with null elapsed time" ||
        history === "11 attempts including a missing cause"
      ) {
        const attempt = {
          kind: "investigator-call",
          cause: heldDiagnosisContext(db, state, now).cause,
        };
        const attempts: Partial<typeof attempt>[] = Array.from(
          { length: 10 },
          () => attempt,
        );
        const elapsedMs =
          history === "10 attempts with null elapsed time" ? null : 0;
        if (elapsedMs === 0) attempts.push({ kind: attempt.kind });
        db.query("INSERT INTO v2_recovery VALUES (?, ?)").run(
          state.taskId,
          JSON.stringify({ attempts, elapsedMs }),
        );
      } else {
        audit.append("task.investigator-finished", "task", state.taskId, {
          revision: state.revision - (history === "attached" ? 1 : 2),
          executionId: "previous-investigation",
          cause: {
            ...heldDiagnosisContext(db, state, now).cause,
            ...(history === "attached" && { evidence: "sha256:previous" }),
          },
          decision: {
            action: "human",
            reason: history === "attached" ? holdReason : "recommended-human",
          },
        });
      }
    });
    const taskEvents = { subjectId: state.taskId, limit: 100 };
    const before = f.store.listEvents(taskEvents);
    assert.equal(
      await investigatorTick(f, {
        async investigate() {
          assert.fail("The attachment is outside the routing candidates");
        },
      }),
      false,
    );
    assert.deepEqual(f.stage(), state);
    assert.deepEqual(f.store.listEvents(taskEvents), before);
    assert.deepEqual(f.errors, []);
  });
}

test("investigator routing wiring: finishes the interrupted attachment even when the budget is spent", async () => {
  using f = fixture(regularOptions);
  const state = task(f, "implement", "round-trip-limit");
  seedInterruptedInvestigation(f, state, true);
  f.store.workflowWrite((db, audit) =>
    recordV2RecoveryDuration(db, audit, state, 60_000),
  );
  const before = observations(f);
  assert.equal(await investigatorTick(f), true);
  assert.equal(await investigatorTick(f), false);
  assert.deepEqual(f.stage(), state);
  assert.partialDeepStrictEqual(observations(f).slice(before.length), [
    {
      kind: "task.investigator-finished",
      data: {
        executionId: "interrupted-investigation",
        failure: "investigator-interrupted",
        decision: { action: "human", reason: "round-trip-limit" },
      },
    },
  ]);
});

for (const [name, recovery] of [
  ["null recovery snapshot", "null"],
  ["non-array recovery attempts", '{"attempts":"[]"}'],
] as const) {
  test(`investigator routing storage rejection: ${name} cannot exhaust a round-trip-limit attachment`, async () => {
    using f = fixture(regularOptions);
    const state = task(f, "implement", "round-trip-limit");
    f.store.workflowWrite((db) => {
      db.query("INSERT INTO v2_recovery VALUES (?, ?)").run(
        state.taskId,
        recovery,
      );
    });
    const before = observations(f);
    assert.equal(await investigatorTick(f), false);
    assert.deepEqual(f.stage(), state);
    const events = observations(f).slice(before.length);
    assert.deepEqual(
      events.map(({ kind }) => kind),
      ["task.hold-command-rejected"],
    );
    assert.partialDeepStrictEqual(events[0]?.data, {
      revision: state.revision,
      request: { actor: "host", route: "investigator-routing" },
    });
  });
}

test("investigator routing wiring: skips a finished diagnosis at the same revision", async () => {
  using f = fixture(regularOptions);
  const state = task(f, "plan", "actor-failed");
  f.store.workflowWrite((db, audit) =>
    audit.append("task.investigator-finished", "task", state.taskId, {
      revision: state.revision,
      executionId: "finished-investigation",
      cause: {
        ...heldDiagnosisContext(db, state, now).cause,
        evidence: "sha256:other",
      },
      decision: { action: "human", reason: "recommended-human" },
    }),
  );
  const before = observations(f);
  assert.equal(await investigatorTick(f), false);
  assert.deepEqual(f.stage(), state);
  assert.deepEqual(observations(f), before);
  assert.deepEqual(f.errors, []);
});

test("investigator routing wiring: invalid stages in the rejection loop keep the stage-record audit", async () => {
  using f = fixture(regularOptions);
  const state = task(f, "implement", "actor-failed");
  corruptStageCollisions(f.store, f.taskId);
  assert.equal(await investigatorTick(f), false);
  assert.equal(await investigatorTick(f), false);
  assert.deepEqual(
    observations(f).filter(({ kind }) => kind === "task.hold-command-rejected"),
    [
      {
        kind: "task.hold-command-rejected",
        data: {
          revision: state.revision,
          recordRevision: String(state.revision),
          request: { actor: "host", route: "stage-record" },
        },
      },
    ],
  );
});

for (const [stage, target, hold] of [
  ["ai-review", "actor-failed", "stage-retry-limit"],
  ["ai-review", "review-concern", null],
  ["check", "actor-failed", null],
] as const) {
  test(`investigator routing wiring: stage retry routing counts a prior ${stage} retry for ${target} only when applicable`, async () => {
    using f = fixture(regularOptions);
    const state = task(f, "ai-review", "actor-failed");
    f.store.workflowWrite((db, audit) =>
      recordV2RecoveryAttempt(
        db,
        audit,
        state.taskId,
        { maxAttempts: 10, maxElapsedMs: 60_000 },
        {
          kind: "investigator-stage-retry",
          cause: { stage, target, evidence: "sha256:prior" },
        },
      ),
    );
    assert.equal(
      await investigatorTick(f, {
        async investigate() {
          return { ...humanDiagnosis, recommended: "retry-stage" };
        },
      }),
      true,
    );
    assert.equal(f.stage().holdReason, hold);
    assert.partialDeepStrictEqual(
      observations(f).findLast(
        ({ kind }) => kind === "task.investigator-finished",
      )?.data,
      hold
        ? { decision: { action: "human", reason: hold } }
        : {
            decision: {
              action: "retry-stage",
              reason: "recommended-retry-stage",
              stageRetries: 1,
            },
          },
    );
    assert.deepEqual(f.errors, []);
  });
}

for (const [name, seed] of [
  ...[
    ["null recovery snapshot", null],
    ["non-array recovery attempts", { attempts: "[]" }],
    ["null recovery attempt", { attempts: [null] }],
    ["null recovery elapsed time", { attempts: [], elapsedMs: null }],
    ["string recovery elapsed time", { attempts: [], elapsedMs: "0" }],
  ].map(([name, snapshot]): [string, Setup] => [
    String(name),
    (f, state) =>
      f.store.workflowWrite((db) => {
        db.query("INSERT INTO v2_recovery VALUES (?, ?)").run(
          state.taskId,
          JSON.stringify(snapshot),
        );
      }),
  ]),
  [
    "null stop",
    (f, state) =>
      f.store.workflowWrite((_db, audit) =>
        audit.append("task.stage-changed", "task", state.taskId, {
          revision: state.revision,
          hold: state.holdReason,
          stop: null,
        }),
      ),
  ],
  [
    "wrong kind for the saved stop code",
    (f, state) =>
      f.store.workflowWrite((_db, audit) =>
        audit.append("task.stage-changed", "task", state.taskId, {
          revision: state.revision,
          hold: state.holdReason,
          stop: { kind: "boundary-violation", code: "actor-failed" },
        }),
      ),
  ],
  [
    "wrong diagnosable flag for the saved stop code",
    (f, state) =>
      f.store.workflowWrite((_db, audit) =>
        audit.append("task.stage-changed", "task", state.taskId, {
          revision: state.revision,
          hold: state.holdReason,
          stop: {
            kind: "human-only",
            code: "actor-failed",
            diagnosable: false,
          },
        }),
      ),
  ],
  [
    "missing historical cause",
    (f, state) =>
      f.store.workflowWrite((_db, audit) =>
        audit.append("task.investigator-finished", "task", state.taskId, {
          revision: state.revision - 1,
          executionId: "previous-investigation",
          decision: { action: "human", reason: "recommended-human" },
        }),
      ),
  ],
  [
    "empty historical evidence",
    (f, state) =>
      f.store.workflowWrite((_db, audit) =>
        audit.append("task.investigator-finished", "task", state.taskId, {
          revision: state.revision - 1,
          executionId: "previous-investigation",
          cause: { stage: state.stage, target: state.holdReason, evidence: "" },
          decision: { action: "human", reason: "recommended-human" },
        }),
      ),
  ],
  [
    "empty historical stage",
    (f, state) =>
      f.store.workflowWrite((_db, audit) =>
        audit.append("task.investigator-finished", "task", state.taskId, {
          revision: state.revision - 1,
          executionId: "previous-investigation",
          cause: {
            stage: "",
            target: state.holdReason,
            evidence: "sha256:prior",
          },
          decision: { action: "human", reason: "recommended-human" },
        }),
      ),
  ],
  [
    "empty historical target",
    (f, state) =>
      f.store.workflowWrite((_db, audit) =>
        audit.append("task.investigator-finished", "task", state.taskId, {
          revision: state.revision - 1,
          executionId: "previous-investigation",
          cause: { stage: state.stage, target: "", evidence: "sha256:prior" },
          decision: { action: "human", reason: "recommended-human" },
        }),
      ),
  ],
  [
    "non-boolean saved run attachment",
    (f, state) =>
      f.store.workflowWrite((db, audit) =>
        audit.append("task.investigator-started", "task", state.taskId, {
          revision: state.revision,
          executionId: "interrupted-investigation",
          cause: heldDiagnosisContext(db, state, now).cause,
          attachment: "false",
        }),
      ),
  ],
  ...(
    [
      ["null cause", { cause: null }],
      ["empty execution ID", { executionId: "" }],
      ["non-string execution ID", { executionId: 12 }],
    ] as const
  ).map(([name, invalid]): [string, Setup] => [
    `saved run with ${name}`,
    (f, state) =>
      f.store.workflowWrite((db, audit) =>
        audit.append("task.investigator-started", "task", state.taskId, {
          revision: state.revision,
          executionId: "interrupted-investigation",
          cause: heldDiagnosisContext(db, state, now).cause,
          attachment: false,
          ...invalid,
        }),
      ),
  ]),
  ...(
    [
      [
        "non-string replacement target",
        { cause: { stage: "plan", target: 12, evidence: "sha256:prior" } },
      ],
      ["replacement history without a cause", {}],
    ] as const
  ).map(([name, history]): [string, Setup] => [
    name,
    (f, state) => {
      const prior = addInvestigatorTask(f, "replaced");
      f.store.workflowWrite((db, audit) => {
        db.query("INSERT INTO task_supersessions VALUES (?, ?, ?, ?)").run(
          prior.taskId,
          state.taskId,
          f.store.getTask(state.taskId)!.proposalId,
          audit.at,
        );
        audit.append("task.investigator-finished", "task", prior.taskId, {
          revision: 0,
          executionId: "previous-investigation",
          ...history,
          decision: { action: "replan", reason: "recommended-replan" },
        });
        audit.append(
          "task.diagnosis-withdraw-authorized",
          "task",
          prior.taskId,
          {
            replacementTaskId: state.taskId,
            executionId: "previous-investigation",
            diagnosisClass: "task-content",
          },
        );
      });
    },
  ]),
] satisfies [string, Setup][]) {
  test(`investigator routing storage rejection: ${name} leaves its sibling eligible`, async () => {
    const investigated: string[] = [];
    using f = fixture(regularOptions);
    const state = task(f, "plan", "actor-failed");
    seed(f, state);
    const sibling = addInvestigatorTask(f, "healthy");
    f.store.transitionV2Task(
      sibling.taskId,
      f.store.v2Task(sibling.taskId)!.revision,
      {
        stage: "plan",
        reason: "fixture-sibling",
        holdReason: "actor-failed",
      },
    );
    const options = {
      async investigate(input: { taskId: string }) {
        investigated.push(input.taskId);
        return humanDiagnosis;
      },
    };
    assert.equal(await investigatorTick(f, options), true);
    assert.equal(await investigatorTick(f, options), false);
    assert.deepEqual(investigated, [sibling.taskId]);
    assert.deepEqual(f.stage(), state);
    assert.equal(
      f.store.v2Task(sibling.taskId)?.holdReason,
      "investigator-human",
    );
    assert.deepEqual(
      observations(f)
        .filter(({ kind }) => kind === "task.hold-command-rejected")
        .map(({ data }) => data),
      [
        {
          revision: state.revision,
          stage: state.stage,
          holdReason: state.holdReason,
          request: { actor: "host", route: "investigator-routing" },
        },
      ],
    );
    assert.deepEqual(f.errors, [
      { taskId: state.taskId, code: "hold-command-rejected" },
    ]);
  });
}

for (const stage of [
  "plan",
  "implement",
  "check",
  "ai-review",
  "human-review",
  "merge-queue",
] as const) {
  test(`investigator repair stage: ${stage}`, async () => {
    using f = fixture(regularOptions);
    const repairable = stage !== "human-review" && stage !== "merge-queue";
    task(f, stage, "host-error", repairable ? {} : { prNumber: 1 });
    let calls = 0;
    assert.equal(
      await investigatorTick(f, {
        async investigate(input) {
          calls++;
          assert.equal(input.repair, repairable ? "infrastructure" : undefined);
          return { ...humanDiagnosis, class: "infrastructure" };
        },
      }),
      true,
    );
    assert.equal(calls, 1);
    const started = observations(f).find(
      ({ kind }) => kind === "task.investigator-started",
    );
    assert.equal(
      (started?.data as { repair?: string } | undefined)?.repair,
      repairable ? "infrastructure" : undefined,
    );
    assert.equal(
      observations(f).some(({ kind }) => kind === "task.repair-state"),
      repairable,
    );
    assert.deepEqual(f.errors, []);
  });
}

for (const stage of ["human-review", "merge-queue"] as const) {
  for (const [recommended, classification, reason] of [
    ["executor-fix", "infrastructure", "executor-session-unavailable"],
    ["executor-fix", "task-content", "executor-session-unavailable"],
    ["retry-stage", "task-content", "stage-not-retryable"],
  ] as const) {
    test(`investigator refuses ${recommended} for diagnosis class ${classification} at ${stage}`, async () => {
      using f = fixture(regularOptions);
      const held = task(f, stage, "actor-failed", {
        prNumber: 1,
        workSessionId: "fixture-session",
      });
      assert.equal(
        await investigatorTick(f, {
          async investigate() {
            return { ...humanDiagnosis, class: classification, recommended };
          },
        }),
        true,
      );
      const events = observations(f);
      assert.partialDeepStrictEqual(
        events.find(({ kind }) => kind === "task.investigator-finished")?.data,
        { recommended, decision: { action: "human", reason } },
      );
      assert.ok(!events.some(({ kind }) => kind.startsWith("task.repair-")));
      assert.partialDeepStrictEqual(f.stage(), {
        stage,
        journalAttempt: held.journalAttempt,
        holdReason: "investigator-human",
      });
    });
  }
}

test("investigator refuses to diagnose an unknown stored stage", async () => {
  using f = fixture(regularOptions);
  task(f, "implement", "actor-failed");
  f.store.workflowWrite((db) => {
    db.exec("PRAGMA ignore_check_constraints = ON");
    try {
      db.query(
        "UPDATE task_stages SET stage = 'unknown-stage', revision = revision + 1 WHERE task_id = ?",
      ).run(f.taskId);
    } finally {
      db.exec("PRAGMA ignore_check_constraints = OFF");
    }
  });
  const held = f.stage();
  assert.equal(held.stage, "unknown-stage");
  let calls = 0;
  assert.equal(
    await investigatorTick(f, {
      async investigate() {
        calls++;
        return humanDiagnosis;
      },
    }),
    false,
  );
  assert.equal(calls, 0);
  const events = observations(f);
  assert.partialDeepStrictEqual(
    events.find(({ kind }) => kind === "task.hold-command-rejected")?.data,
    { request: { actor: "host", route: "stage-record" } },
  );
  assert.ok(!events.some(({ kind }) => kind.startsWith("task.repair-")));
  assert.deepEqual(f.stage(), held);
});

test("investigator routing storage rejection: a corrupted recovery record rolls back the outcome", async () => {
  using f = fixture(regularOptions);
  const state = task(f, "plan", "actor-failed");
  assert.equal(
    await investigatorTick(f, {
      async investigate() {
        f.store.withoutConductorExecution(() =>
          f.store.workflowWrite((db) => {
            db.query(
              "UPDATE v2_recovery SET data = 'null' WHERE task_id = ?",
            ).run(f.taskId);
          }),
        );
        return humanDiagnosis;
      },
    }),
    false,
  );
  assert.deepEqual(f.stage(), state);
  const events = observations(f);
  assert.ok(events.some(({ kind }) => kind === "task.investigator-started"));
  assert.ok(events.some(({ kind }) => kind === "task.hold-command-rejected"));
  assert.ok(
    !events.some(
      ({ kind }) =>
        kind === "task.investigator-finished" ||
        kind === "task.recovery-duration",
    ),
  );
  assert.deepEqual(f.errors, [
    { taskId: state.taskId, code: "hold-command-rejected" },
  ]);
});

for (const [timing, failure] of [
  ["before candidate selection", "credential-leak"],
  ["before candidate selection", "scan-incomplete"],
  ["during evidence preparation", "credential-leak"],
  ["during evidence preparation", "scan-incomplete"],
] as const) {
  test(`investigator routing protection: records ${failure} when records break ${timing}`, async () => {
    using f = fixture(regularOptions);
    const state = task(f, "plan", "actor-failed");
    if (timing === "before candidate selection")
      f.store.workflowWrite((_db, audit) =>
        audit.append("task.investigator-finished", "task", state.taskId, {
          revision: state.revision - 1,
          executionId: "old-investigation",
          cause: { stage: "", target: "", evidence: "" },
          decision: { action: "human", reason: "recommended-human" },
        }),
      );
    const before = observations(f);
    const evidence =
      failure === "credential-leak"
        ? `Bearer ${"x".repeat(24)}`
        : "fixture guest output";
    let calls = 0;
    let dispatches = 0;
    assert.equal(
      await investigatorTick(
        f,
        {
          async readInvestigatorGuestOutput() {
            if (timing === "during evidence preparation")
              f.store.withoutConductorExecution(() =>
                f.store.workflowWrite((db) => {
                  db.query("INSERT INTO v2_recovery VALUES (?, 'null')").run(
                    state.taskId,
                  );
                }),
              );
            return evidence;
          },
          async scan(...sources) {
            if (failure === "scan-incomplete" && sources.includes(evidence))
              throw new CredentialScanIncomplete();
          },
          async investigate() {
            calls++;
            return humanDiagnosis;
          },
        },
        () => dispatches++,
      ),
      true,
    );
    assert.equal(calls, 0);
    assert.equal(dispatches, timing === "before candidate selection" ? 0 : 1);
    assert.partialDeepStrictEqual(f.stage(), {
      stage: state.stage,
      holdReason: failure,
      revision: state.revision + 1,
    });
    const events = observations(f).slice(before.length);
    assert.deepEqual(
      events.map(({ kind }) => kind),
      ["task.investigator-finished", "task.stage-changed"],
    );
    assert.partialDeepStrictEqual(events[0]?.data, {
      revision: state.revision,
      executionId: null,
      cause: { stage: "plan", target: "actor-failed" },
      failure,
      decision: { action: "human", reason: "hard-stop" },
    });
    assert.ok(!JSON.stringify(events).includes(evidence));
    assert.deepEqual(f.errors, []);
  });
}

for (const [name, duringScreen] of [
  [
    "the revision is already rejected",
    (f, state) =>
      f.store.workflowWrite((db, audit) =>
        recordRejectedTaskHold(db, audit, state, {
          actor: "host",
          route: "investigator-routing",
        }),
      ),
  ],
  [
    "Goal discard is requested",
    (f, state) =>
      f.store.workflowWrite((_db, audit) =>
        audit.append("goal.discard-authorized", "goal", state.goalId, {
          workflow: "v2",
          origin: { kind: "operator", channel: "operator-ui" },
          deferred: [state.taskId],
        }),
      ),
  ],
  [
    "a gate check starts",
    (f, state) =>
      f.store.beginCheckRun({
        taskId: state.taskId,
        name: "fixture-gate-check",
        location: "host",
        mode: "gate",
        point: "before-ai-review",
        commit: candidate,
      }),
  ],
  [
    "a host check job starts",
    (f) =>
      Object.defineProperty(f.store, "hostCheckJob", {
        value: () => ({ status: "running" }),
      }),
  ],
] satisfies [string, Setup][]) {
  test(`investigator routing protection: a rejected candidate leaves the hold unchanged when ${name} during screening`, async (t) => {
    using f = fixture(regularOptions);
    const { store } = f;
    const state = task(f, "check", "actor-failed");
    store.workflowWrite((db) => {
      db.query("INSERT INTO v2_recovery VALUES (?, 'null')").run(state.taskId);
    });
    const taskEvents = { subjectId: state.taskId, limit: 100 };
    let before: ReturnType<typeof store.listEvents> | undefined;
    const write = t.mock.method(store, "workflowWrite");
    assert.equal(
      await investigatorTick(
        f,
        {
          async readInvestigatorGuestOutput() {
            duringScreen(f, state);
            before = store.listEvents(taskEvents);
            write.mock.resetCalls();
            return `Bearer ${"x".repeat(24)}`;
          },
          async investigate() {
            assert.fail("A rejected candidate cannot run the Investigator");
          },
        },
        () => assert.fail("A rejected candidate cannot dispatch work"),
      ),
      false,
    );
    assert.ok(before);
    assert.deepEqual(f.stage(), state);
    assert.deepEqual(store.listEvents(taskEvents), before);
    // The source guard also rejects that revision. The earlier check must
    // return directly without the rollback and second rejection transaction.
    assert.equal(write.mock.callCount(), 1);
  });
}

test("investigator routing protection: a saved boundary stop finishes after recovery history breaks", async () => {
  using f = fixture(regularOptions);
  const state = task(f, "implement", "scan-incomplete", {
    stop: classifyStop({ code: "scan-incomplete" }, now),
  });
  seedInterruptedInvestigation(f, state, true);
  const before = observations(f);
  assert.equal(
    await investigatorTick(f, undefined, () => {
      f.store.workflowWrite((db) => {
        db.query("INSERT INTO v2_recovery VALUES (?, 'null')").run(
          state.taskId,
        );
      });
    }),
    true,
  );
  assert.deepEqual(f.stage(), state);
  assert.partialDeepStrictEqual(observations(f).slice(before.length), [
    {
      kind: "task.investigator-finished",
      data: {
        executionId: "interrupted-investigation",
        failure: "investigator-interrupted",
        decision: { action: "human", reason: "hard-stop" },
      },
    },
  ]);
  assert.deepEqual(f.errors, []);
});

for (const failure of ["credential-leak", "scan-incomplete"] as const) {
  test(`investigator routing protection: records ${failure} when recovery history breaks during diagnosis`, async () => {
    using f = fixture(regularOptions);
    const state = task(f, "plan", "host-error");
    const answer =
      failure === "credential-leak"
        ? `Bearer ${"x".repeat(24)}`
        : "fixture scan failure";
    let elapsedMs = 0;
    assert.equal(
      await investigatorTick(
        f,
        {
          async investigate() {
            f.store.withoutConductorExecution(() =>
              f.store.workflowWrite((db) => {
                db.query(
                  "UPDATE v2_recovery SET data = 'null' WHERE task_id = ?",
                ).run(state.taskId);
              }),
            );
            return answer;
          },
          async scan(...sources) {
            if (failure === "scan-incomplete" && sources.includes(answer))
              throw new CredentialScanIncomplete();
          },
        },
        undefined,
        () => (elapsedMs += 10),
      ),
      true,
    );
    assert.partialDeepStrictEqual(f.stage(), {
      stage: state.stage,
      holdReason: failure,
      revision: state.revision + 1,
    });
    const events = f.store.listEvents({ subjectId: state.taskId, limit: 100 });
    const started = events.find(
      ({ kind }) => kind === "task.investigator-started",
    )?.data as { executionId: string; cause: unknown } | undefined;
    assert.ok(started);
    assert.partialDeepStrictEqual(started, { repair: "infrastructure" });
    assert.partialDeepStrictEqual(
      events.find(({ kind }) => kind === "task.investigator-finished")?.data,
      {
        revision: state.revision,
        executionId: started.executionId,
        cause: started.cause,
        failure,
        decision: { action: "human", reason: "hard-stop" },
      },
    );
    assert.ok(!JSON.stringify(events).includes(answer));
    assert.ok(
      !events.some(
        ({ kind }) =>
          kind === "task.hold-command-rejected" ||
          kind === "task.recovery-duration",
      ),
    );
    assert.deepEqual(f.errors, []);
  });
}

test("investigator routing storage rejection: a model rejection fences the held revision", async () => {
  using f = fixture(regularOptions);
  const state = task(f, "plan", "actor-failed");
  const getTask = f.store.getTask.bind(f.store);
  f.store.getTask = (taskId) => {
    const record = getTask(taskId);
    return (
      record && {
        ...record,
        content: {
          ...record.content,
          budgets: { ...record.content.budgets, maxRetries: NaN },
        },
      }
    );
  };
  const options = {
    async investigate() {
      return { ...humanDiagnosis, recommended: "retry-stage" };
    },
  };
  assert.equal(await investigatorTick(f, options), false);
  assert.equal(await investigatorTick(f, options), false);
  assert.deepEqual(f.stage(), state);
  const events = observations(f);
  assert.equal(
    events.filter(({ kind }) => kind === "task.investigator-started").length,
    1,
  );
  assert.ok(!events.some(({ kind }) => kind === "task.investigator-finished"));
  assert.partialDeepStrictEqual(
    events.filter(({ kind }) => kind === "task.hold-command-rejected"),
    [
      {
        kind: "task.hold-command-rejected",
        data: {
          revision: state.revision,
          request: { actor: "host", route: "investigator-routing" },
        },
      },
    ],
  );
  assert.deepEqual(f.errors, [
    { taskId: state.taskId, code: "hold-command-rejected" },
  ]);
});

test("investigator hold parity: a stale candidate does not apply a failed result", async () => {
  using f = fixture(regularOptions);
  const { store } = f;
  const before = task(f, "plan", "actor-failed", { collisions: 3 });
  const execution = store.workflowRead(
    (db) =>
      new ConductorExecution(
        "fixture-stale-investigator",
        { work: "investigate", task: before },
        db,
      ),
  );
  const getTask = store.getTask.bind(store);
  store.getTask = (taskId) => {
    store.getTask = getTask;
    task(f, "plan", "actor-failed");
    return getTask(taskId);
  };
  reservedConductorExecutions.add(execution.id);
  try {
    assert.equal(
      await store.runConductorExecution(execution, () => investigatorTick(f)),
      false,
    );
  } finally {
    reservedConductorExecutions.delete(execution.id);
  }
  assert.equal(f.stage().revision, before.revision + 1);
  assert.equal(f.stage().holdReason, before.holdReason);
  const events = store.listEvents({ subjectId: f.taskId, limit: 100 });
  assert.equal(
    events.some(({ kind }) => kind === "task.hold-command-rejected"),
    false,
  );
  assert.deepEqual(
    events
      .filter(({ kind }) => kind === "conductor.result-applied")
      .map(({ data }) => (data as { outcome: string }).outcome),
    ["succeeded"],
  );
  assert.deepEqual(f.errors, []);
});

function assertRejected(f: Fixture, before: V2Task) {
  assert.deepEqual(f.stage(), before);
  const rejection = observations(f).filter(
    ({ kind }) => kind === "task.hold-command-rejected",
  );
  assert.deepEqual(rejection, [
    {
      kind: "task.hold-command-rejected",
      data: {
        revision: before.revision,
        stage: before.stage,
        holdReason: before.holdReason,
      },
    },
  ]);
  assert.deepEqual(f.errors, [
    { taskId: before.taskId, code: "hold-command-rejected" },
  ]);
}

for (const hold of protectedHolds) {
  test(`investigator hold corrupt: saved run on ${hold}`, async () => {
    using f = fixture(regularOptions);
    const before = task(f, "implement", hold);
    seedInterruptedInvestigation(f, before);
    const original = f.store.getTask(f.taskId)!;
    const sibling = f.store.proposeTask(
      { ...original.content, title: "Sibling", paths: ["docs/sibling.md"] },
      { kind: "host" },
    );
    assert.equal(sibling.status, "registered");
    f.store.transitionV2Task(
      sibling.taskId,
      f.store.v2Task(sibling.taskId)!.revision,
      {
        stage: "plan",
        reason: "fixture-sibling",
        holdReason: "actor-failed",
      },
    );
    assert.equal(await investigatorTick(f), true);
    if (legacy) {
      assert.equal(f.stage().holdReason, "investigator-human");
      assert.equal(f.stage().stage, before.stage);
      return;
    }
    assertRejected(f, before);
    assert.equal(
      f.store.v2Task(sibling.taskId)?.holdReason,
      "investigator-human",
    );
    assert.equal(await investigatorTick(f), false);
    assertRejected(f, before);
  });
}

test("investigator hold corrupt: a saved restart cannot authorize another effect", async () => {
  let restarts = 0;
  using f = fixture();
  const before = task(f, "implement", "credential-leak");
  exhaustedRestart(f, before, false);
  await investigatorTick(f, {
    workplaceRepair: {
      available: () => true,
      async restart() {
        restarts++;
        return false;
      },
    },
  });
  if (legacy) {
    assert.equal(restarts, 1);
    assert.equal(f.stage().holdReason, "repair-failed");
    assert.equal(f.stage().stage, before.stage);
    return;
  }
  assert.equal(restarts, 0);
  assertRejected(f, before);
});

test("investigator hold corrupt: a saved replan at Check stays held", async () => {
  using f = fixture();
  const before = task(f, "check", "scope-replan");
  assert.equal(await investigatorTick(f, {}), legacy);
  if (legacy) {
    assert.equal(f.stage().holdReason, "investigator-human");
    assert.equal(f.stage().stage, before.stage);
  } else {
    assertRejected(f, before);
  }
});

for (const kind of [
  "task.hold-command-rejected",
  "conductor.result-applied",
] as const)
  test(`investigator hold rejection rolls back the outcome when ${kind} fails`, async () => {
    using f = fixture();
    const before = task(f, "implement", "credential-leak");
    seedInterruptedInvestigation(f, before);
    const prior = observations(f);
    let execution: ConductorExecution | undefined;
    rejectAudit(f, kind);
    await assert.rejects(
      investigatorTick(f, undefined, (dispatched) => {
        execution = dispatched;
      }),
      { code: "write-failed" },
    );
    assert.ok(execution);
    assert.equal(execution.applyingResult, false);
    assert.equal(execution.outcome, undefined);
    assert.deepEqual(f.stage(), before);
    assert.deepEqual(observations(f), prior);
    assert.deepEqual(f.errors, []);
  });

test("an Investigator selected before a hold rejection leaves that revision held", async () => {
  using f = fixture();
  const before = task(f, "check", "actor-failed");
  seedInterruptedInvestigation(f, before);
  assert.equal(
    await investigatorTick(f, undefined, () => {
      f.store.workflowWrite((db, audit) =>
        escalateQuestion(
          db,
          audit,
          before,
          "fixture-question",
          "planner-failed",
        ),
      );
    }),
    false,
  );
  assertRejected(f, before);
});

test("investigator hold corrupt: an unheld question at Check receives a fallback", () => {
  using f = fixture();
  f.conductor();
  const before = task(f, "check", null);
  const prior = observations(f);
  f.store.workflowWrite((db, audit) =>
    escalateQuestion(db, audit, before, "fixture-question", "planner-failed"),
  );
  const hold = legacy ? "executor-question" : "conductor-error";
  assert.partialDeepStrictEqual(f.stage(), {
    stage: before.stage,
    holdReason: hold,
    revision: before.revision + 1,
  });
  if (!legacy)
    assert.deepEqual(
      observations(f)
        .slice(prior.length)
        .map(({ kind }) => kind),
      ["task.stage-changed", "task.hold-command-rejected"],
    );
});

test("a previously rejected unheld revision still receives a fallback hold", () => {
  using f = fixture();
  const before = task(f, "check", null);
  f.store.workflowWrite((db, audit) =>
    auditRejectedTaskHold(db, audit, before),
  );
  assert.deepEqual(f.stage(), before);

  f.store.workflowWrite((db, audit) =>
    recordRejectedTaskHold(db, audit, before),
  );

  assert.partialDeepStrictEqual(f.stage(), {
    stage: before.stage,
    holdReason: "conductor-error",
    revision: before.revision + 1,
  });
  assert.deepEqual(
    observations(f)
      .filter(({ kind }) => kind === "task.hold-command-rejected")
      .map(({ data }) => (data as { revision: number }).revision),
    [before.revision, before.revision + 1],
  );
});

for (const hold of [
  null,
  "executor-question",
  "task-budget",
  "repair-failed",
  ...protectedHolds,
])
  for (const fault of [false, true]) {
    const accepted =
      hold === null || hold === "executor-question" || hold === "task-budget";
    const label = `question ${hold} audit failure ${fault}`;
    test(`investigator hold ${accepted ? "parity" : "corrupt"}: ${label}`, () => {
      using f = fixture();
      f.conductor();
      const before = task(f, "implement", hold);
      const prior = observations(f);
      const escalate = () =>
        f.store.workflowWrite((db, audit) =>
          escalateQuestion(
            db,
            audit,
            before,
            "fixture-question",
            "planner-task-budget",
          ),
        );
      if (fault) {
        rejectAudit(
          f,
          accepted || legacy
            ? "task.question-escalated"
            : "task.hold-command-rejected",
        );
        assert.throws(escalate, { code: "write-failed" });
        assert.deepEqual(observations(f), prior);
        assert.deepEqual(f.stage(), before);
        assert.deepEqual(f.errors, []);
      } else if (accepted || legacy) {
        assert.equal(escalate()?.holdReason, "executor-question");
        assert.equal(f.stage().stage, before.stage);
        assert.equal(f.stage().revision, before.revision + 1);
      } else {
        assert.equal(escalate(), null);
        assertRejected(f, before);
      }
      if (accepted) snapshot(f, label, prior);
    });
  }

type HostJob = Parameters<typeof finishV2HostCheck>[2];
function hostCheck(f: Fixture, state: V2Task) {
  const binding = {
    head: candidate,
    base,
    checkDefinitionVersion: digest,
    reviewRuleVersion: digest,
  };
  const runId = f.store.workflowWrite((db, audit) =>
    beginCheckRun(db, audit, {
      taskId: state.taskId,
      name: "fixture-host-check",
      location: "host",
      mode: "gate",
      digest,
      commit: candidate,
      point: "before-ai-review",
      rerun: false,
    }),
  );
  return {
    workflow: "v2",
    status: "running",
    name: "fixture-host-check",
    taskId: state.taskId,
    pid: process.pid,
    retries: state.journalAttempt,
    revision: state.revision,
    runId,
    proposalId: "fixture-batch",
    approvalId: "fixture-approval",
    requestRevision: 0,
    index: 0,
    checkCount: 1,
    digest,
    binding,
    fault: null,
    msbHome: "/fixture",
  } satisfies HostJob;
}

for (const mode of ["tampered", "fault", "interrupted"] as const)
  for (const hold of [
    null,
    "repair-failed",
    "transient-stage-retry",
    ...protectedHolds,
  ])
    for (const fault of [false, true]) {
      const protectedHold = protectedHolds.some((reason) => reason === hold);
      const label = `host ${mode} from ${hold} audit failure ${fault}`;
      test(`investigator hold ${protectedHold ? "corrupt" : "parity"}: ${label}`, () => {
        using f = fixture();
        f.conductor();
        const before = task(f, "check", hold);
        const job = hostCheck(f, before);
        const prior = observations(f);
        const settle = () =>
          f.store.workflowWrite((db, audit) => {
            if (mode === "interrupted")
              return interruptV2HostCheck(db, audit, job);
            return finishV2HostCheck(
              db,
              audit,
              job,
              {
                exitStatus: mode === "fault" ? null : 0,
                timedOut: false,
                durationMs: 1,
                stdoutDigest: digest,
                stderrDigest: digest,
                tail: "",
              },
              mode === "tampered",
              { status: "error", result: {}, last: true },
            );
          });
        if (fault) {
          rejectAudit(
            f,
            protectedHold && !legacy
              ? "task.hold-command-rejected"
              : "host-check.v2-settled",
          );
          assert.throws(settle, { code: "write-failed" });
          assert.deepEqual(observations(f), prior);
          assert.deepEqual(f.stage(), before);
          assert.deepEqual(f.errors, []);
          const status = f.store.workflowRead(
            (db) =>
              db
                .query<{ status: string }>(
                  "SELECT status FROM check_runs WHERE id = ?",
                )
                .get(job.runId)?.status,
          );
          assert.equal(status, "running");
        } else {
          settle();
          if (protectedHold && !legacy) assertRejected(f, before);
          else {
            assert.equal(f.stage().holdReason, "host-check-" + mode);
            assert.equal(f.stage().stage, before.stage);
            assert.equal(f.stage().revision, before.revision + 1);
          }
        }
        if (!protectedHold) snapshot(f, label, prior);
      });
    }

test("only one committed hold rejection is reported per Task revision across callers", async () => {
  const reported: number[] = [];
  using f = fixture({
    onTaskError(taskId) {
      assert.equal(taskId, f.taskId);
      assert.equal(f.store.currentConductorExecution, undefined);
      const current = f.stage();
      assert.ok(
        observations(f).some(
          ({ kind, data }) =>
            kind === "task.hold-command-rejected" &&
            (data as { revision: number }).revision === current.revision,
        ),
      );
      reported.push(current.revision);
    },
  });
  f.conductor();
  const before = task(f, "check", "credential-leak");
  seedInterruptedInvestigation(f, before);
  exhaustedRestart(f, before, false);
  const job = hostCheck(f, before);
  const escalate = (state: V2Task) =>
    f.store.workflowWrite((db, audit) =>
      escalateQuestion(db, audit, state, "fixture-question", "planner-failed"),
    );

  assert.throws(
    () =>
      f.store.workflowWrite(() => {
        escalate(before);
        throw new OrchestratorStoreError("invalid-params");
      }),
    { code: "invalid-params" },
  );
  assert.deepEqual(reported, []);
  assert.equal(
    observations(f).some(({ kind }) => kind === "task.hold-command-rejected"),
    false,
  );

  escalate(before);
  f.store.workflowWrite((db, audit) => interruptV2HostCheck(db, audit, job));
  assert.equal(
    await investigatorTick(f, undefined, () => {
      assert.fail("a rejected revision must not reach the Investigator");
    }),
    false,
  );
  assertRejected(f, before);
  assert.deepEqual(reported, [before.revision]);

  const next = task(f, "check", "credential-leak");
  escalate(next);
  escalate(next);
  assert.deepEqual(reported, [before.revision, next.revision]);
});

test("a throwing hold rejection reporter preserves the committed Host Check result", () => {
  using f = fixture({
    onTaskError() {
      throw new Error("fixture stderr failure");
    },
  });
  f.conductor();
  const before = task(f, "check", "withdraw-pending");
  const job = hostCheck(f, before);

  const result = f.store.workflowWrite((db, audit) =>
    finishV2HostCheck(
      db,
      audit,
      job,
      {
        exitStatus: 0,
        timedOut: false,
        durationMs: 1,
        stdoutDigest: digest,
        stderrDigest: digest,
        tail: "",
      },
      true,
      { status: "error", result: {}, last: true },
    ),
  );

  assert.deepEqual(result, { blockedReason: "host-check-tampered" });
  assertRejected(f, before);
  assert.ok(
    observations(f).some(
      ({ kind, data }) =>
        kind === "host-check.v2-settled" &&
        (data as { status: string }).status === "tampered",
    ),
  );
});
