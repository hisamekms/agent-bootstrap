// Run via conductor-hold-equivalence.test.ts or with --preload ./test/conductor-hold-rejection-preload.ts.
// The preload exposes the private Conductor methods used here.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  reservedConductorExecutions,
  type ConductorExecution,
} from "../src/local-orchestrator/conductor-execution.ts";
import type { Connection } from "../src/local-orchestrator/store.ts";
import type { RecoveryAttempt } from "../src/local-orchestrator/stop-reasons.ts";
import {
  recordV2RecoveryAttempt,
  recordV2RecoveryDuration,
  v2RecoverySnapshot,
  type RecoveryWait,
  type V2Task,
  type V2TaskChange,
  type WorkflowAudit,
} from "../src/local-orchestrator/workflow-store.ts";
import { at, base, digest, fixture } from "./conductor-fixture.ts";

type RecoveryHoldTestMethods = {
  stopRejectedTask(
    taskId: string,
    execution: ConductorExecution,
  ): "hold-rejected";
  holdExpiredRecovery(state: V2Task): boolean;
  scheduleRecovery(
    db: Connection,
    audit: WorkflowAudit,
    state: V2Task,
    attempt: RecoveryAttempt,
    change: Omit<V2TaskChange, "stage">,
    stageLimit: () => boolean,
  ): V2Task | null;
};

const legacy = process.env.AB_CONDUCTOR_HOLD_REFERENCE === "1";
const now = Date.parse(at);
const budget = { maxAttempts: 1, maxElapsedMs: 1000 };
const wait: RecoveryWait = {
  startedAtMs: now - 1000,
  stop: {
    kind: "recoverable",
    code: "transient-stage-retry",
    deadlineMs: now,
    condition: { kind: "time", retryAtMs: now, hostResponseId: "fixture" },
  },
};

for (const holdReason of [
  "withdraw-pending",
  "planner-overturn-pending",
  "merged-unbound",
  "credential-leak",
  "host-check-interrupted",
]) {
  test(`conductor hold rejection: expired wait with a boundary hold (${holdReason})`, async () => {
    using f = fixture({ clock: () => now });
    const before = f.store.transitionV2Task(f.taskId, 0, {
      stage: "plan",
      reason: holdReason,
      holdReason,
    })!;
    // Bypass the waiting-list query's hold filter, while leaving the row current.
    f.store.waitingV2Tasks = () => [{ state: before, wait }];
    const events = () => f.store.listEvents({ subjectId: f.taskId, limit: 30 });
    const oldEvents = events();
    const tick = () => f.conductor().tick();
    if (legacy) {
      assert.equal(await tick(), true);
      assert.partialDeepStrictEqual(f.stage(), {
        stage: before.stage,
        holdReason: "recovery-deadline-passed",
        roundTrips: before.roundTrips,
        journalAttempt: before.journalAttempt,
        revision: before.revision + 1,
      });
      assert.deepEqual(
        events()
          .slice(0, 2)
          .map(({ kind }) => kind),
        ["task.stage-changed", "task.recovery-wait-finished"],
      );
    } else {
      assert.equal(await tick(), true);
      assert.deepEqual(f.stage(), before);
      assert.deepEqual(events().slice(1), oldEvents);
      assert.equal(events()[0]?.kind, "task.hold-command-rejected");
      assert.deepEqual(events()[0]?.data, {
        revision: before.revision,
        stage: before.stage,
        holdReason,
      });
      assert.deepEqual(f.errors, [
        { taskId: f.taskId, code: "hold-command-rejected" },
      ]);
    }
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.journal(), []);
  });
}

for (const scenario of ["elapsed", "wait", "stage-limit", "budget"] as const) {
  test(`conductor hold rejection: recovery ${scenario} with a saved hold`, () => {
    using f = fixture({
      clock: () => now,
      recovery: { recoveryBudget: budget },
    });
    const before = f.store.transitionV2Task(f.taskId, 0, {
      stage: "implement",
      baseMainCommit: base,
      reason: "credential-leak",
      holdReason: "credential-leak",
      roundTrips: 1,
    })!;
    const attempt: RecoveryAttempt = {
      kind: "transient-stage-retry",
      cause: { stage: "implement", target: f.taskId, evidence: digest },
    };
    if (scenario === "elapsed")
      f.store.workflowWrite((db, audit) =>
        recordV2RecoveryDuration(db, audit, before, budget.maxElapsedMs),
      );
    if (scenario === "budget")
      f.store.workflowWrite((db, audit) =>
        assert.ok(
          recordV2RecoveryAttempt(db, audit, f.taskId, budget, attempt).ok,
        ),
      );
    const execution = f.store.reserveConductorExecution(randomUUID(), {
      work: "stage",
      task: before,
    });
    assert.ok(execution);
    const recovery = () =>
      f.store.workflowRead((db) => v2RecoverySnapshot(db, f.taskId));
    const events = () => f.store.listEvents({ subjectId: f.taskId, limit: 30 });
    const priorRecovery = recovery();
    const priorEvents = events();
    const conductor = f.conductor() as unknown as {
      recoveryHoldTestMethods: RecoveryHoldTestMethods;
    };
    const { holdExpiredRecovery, scheduleRecovery } =
      conductor.recoveryHoldTestMethods;
    const apply = () =>
      f.store.runConductorExecution(execution, () => {
        if (scenario === "elapsed") return holdExpiredRecovery(before);
        return f.store.conductorWrite((db, audit) =>
          scheduleRecovery(
            db,
            audit,
            before,
            attempt,
            scenario === "wait"
              ? {
                  reason: wait.stop.code,
                  holdReason: wait.stop.code,
                  recoveryWait: wait,
                }
              : { reason: "stage-retry-limit" },
            () => scenario === "stage-limit",
          ),
        );
      });
    try {
      if (legacy) {
        assert.ok(apply());
        assert.partialDeepStrictEqual(f.stage(), {
          stage: before.stage,
          holdReason:
            scenario === "wait"
              ? "transient-stage-retry"
              : scenario === "stage-limit"
                ? "stage-retry-limit"
                : "task-budget",
          roundTrips: before.roundTrips,
          journalAttempt: before.journalAttempt,
          revision: before.revision + 1,
        });
        assert.deepEqual(
          events()
            .slice(0, 3)
            .map(({ kind }) => kind),
          [
            "conductor.result-applied",
            "task.stage-changed",
            scenario === "wait"
              ? "task.recovery-attempt"
              : "task.recovery-exhausted",
          ],
        );
        if (scenario === "wait")
          assert.deepEqual(recovery(), { attempts: [attempt], elapsedMs: 0 });
        else assert.deepEqual(recovery(), priorRecovery);
      } else {
        assert.throws(apply, { code: "invalid-params" });
        assert.deepEqual(recovery(), priorRecovery);
        assert.deepEqual(events(), priorEvents);
        assert.deepEqual(f.stage(), before);
      }
      assert.deepEqual(f.calls, []);
      assert.deepEqual(f.journal(), []);
    } finally {
      f.store.settleConductorExecution(
        execution,
        {
          executionId: execution.id,
          outcome: legacy ? "succeeded" : "failed",
        },
        undefined,
        now,
      );
    }
  });
}

if (!legacy) {
  for (const prior of ["succeeded", undefined] as const) {
    test(`conductor hold rejection: failed audit restores result flags (${prior})`, () => {
      using f = fixture();
      const before = f.stage();
      const execution = f.store.reserveConductorExecution(randomUUID(), {
        work: "stage",
        task: before,
      })!;
      execution.applyingResult = prior !== undefined;
      if (prior !== undefined) execution.outcome = prior;
      const events = f.store.listEvents({ limit: 100 });
      const conductor = f.conductor() as unknown as {
        recoveryHoldTestMethods: RecoveryHoldTestMethods;
      };
      f.store.workflowRead((db) =>
        db.exec(`CREATE TEMP TRIGGER reject_hold_audit BEFORE INSERT ON events
        WHEN NEW.kind = 'task.hold-command-rejected'
        BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
      );
      try {
        assert.throws(
          () =>
            f.store.runConductorExecution(execution, () =>
              conductor.recoveryHoldTestMethods.stopRejectedTask(
                f.taskId,
                execution,
              ),
            ),
          { code: "write-failed" },
        );
        assert.equal(execution.applyingResult, prior !== undefined);
        assert.equal(execution.outcome, prior);
        assert.deepEqual(f.stage(), before);
        assert.deepEqual(f.store.listEvents({ limit: 100 }), events);
        assert.deepEqual(f.errors, []);
      } finally {
        // 書き込み失敗で Store が隔離されたため、テストのプロセス内予約だけを解放する。
        reservedConductorExecutions.delete(execution.id);
      }
    });
  }
}
