import { storedObject } from "../src/local-orchestrator/stored-json.ts";
import {
  automaticResumeReference,
  automaticResumeSnapshot,
} from "./automatic-resume-process.ts";
import { projectInbox } from "../src/local-orchestrator/inbox.ts";
import {
  queueDecisionAskBack,
  tickDecisionAskBack,
} from "../src/local-orchestrator/decision-ask-back.ts";
import {
  stages,
  taskFlowFromAnyState,
  type Stage,
} from "../src/local-orchestrator/conductor.ts";
import {
  recordConductorBoundary,
  reservedConductorExecutions,
  StaleConductorExecution,
  type ConductorCompletion,
  type ConductorExecution,
} from "../src/local-orchestrator/conductor-execution.ts";
import { WaitingConductor } from "./local-orchestrator-fixture.ts";
import type { PacingAnswer } from "../src/local-orchestrator/planner-answer.ts";
import { contentDigest } from "../src/local-orchestrator/model.ts";
import {
  dispatchPolicy,
  hostCheckRequestDisplay,
  screenOperatorReadReply,
  taskHostCheckAction,
} from "../src/local-orchestrator/operator-api.ts";
import {
  emptyHostCheckOutcome,
  type HostCheckOutcome,
} from "../src/local-orchestrator/host-check-run.ts";
import { parseHostChecks } from "../src/local-orchestrator/host-checks.ts";
import {
  refreshV2HostCheckRequest,
  type V2HostCheckExecution,
  type V2HostCheckInputs,
} from "../src/local-orchestrator/v2-host-checks.ts";
import {
  consecutiveDiagnosisReplans,
  heldDiagnosisContext,
  v2Diagnosis,
} from "../src/local-orchestrator/investigator-store.ts";
import {
  MAX_V2_JOURNAL_ATTEMPT,
  recordTaskPacingProposal,
  recordV2RecoveryAttempt,
  recordV2RecoveryDuration,
  restartV2CheckChange,
  saveV2CheckEvidence,
  v2ExecutorCheckpoint,
  v2CheckFeedback,
  v2RecoverySnapshot,
  v2TaskPullRequestCheck,
} from "../src/local-orchestrator/workflow-store.ts";
import {
  planStallEvents,
  readStalls,
  taskStageStalled,
} from "../src/local-orchestrator/stall-detection.ts";
import type { Diagnosis } from "../src/local-orchestrator/investigator.ts";
import {
  hasRepairAttemptsRemaining,
  latestRepair,
  recordRepair,
  repairInProgress,
} from "../src/local-orchestrator/repair-store.ts";
import {
  operatorNow,
  operatorTask,
  projectOperatorInbox,
  readOperatorTask,
} from "../src/local-orchestrator/operator-read.ts";
import { Readable } from "node:stream";
import { runCli } from "../src/local-orchestrator/cli.ts";
import { configEnv } from "./config-fixture.ts";
import { githubGh } from "../src/publish/github-gh.ts";
import { TaskPublisher, taskPublishGit } from "../src/publish/tasks.ts";
import { HostAuditError } from "../src/trusted-host.ts";
import { EnvironmentError } from "../src/environments/adapter.ts";
import {
  classifyStop,
  REVIEW_CONCERN_RECOVERY_MS,
} from "../src/local-orchestrator/stop-reasons.ts";
import { failureGuide } from "../src/local-orchestrator/operator-attention.ts";
import { taskQuestionAction } from "../src/local-orchestrator/operator-api.ts";
import {
  saveExecutorQuestion,
  type PlannerAnswerHistory,
  type CapturedQuestion,
} from "../src/local-orchestrator/executor-question.ts";
import {
  GoalPlannerFailure,
  planGoal,
} from "../src/local-orchestrator/goal-planning.ts";
import { goalHumanReviewReader } from "../src/local-orchestrator/human-review-paths.ts";
import {
  recordGoalWorkflow,
  saveExecutorCheckpoint,
  transitionV2Task,
  v2BaseFenced,
  v2CollisionRebuildPending,
} from "../src/local-orchestrator/workflow-store.ts";
import { FEEDBACK_BUNDLE_MAX_BYTES } from "../src/local-orchestrator/feedback-bundle.ts";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempDisposableSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { VerificationCheckError } from "../src/local-orchestrator/check-runner.ts";
import { parseChecksConfig } from "../src/local-orchestrator/checks.ts";
import { taskReviewAction } from "../src/local-orchestrator/operator-api.ts";
import type { ExecResult } from "../src/sandbox-runtime.ts";
import {
  OrchestratorStoreError,
  OrchestratorStore,
} from "../src/local-orchestrator/store.ts";
import { WorkerNeedsScopeError } from "../src/reviewed-integration.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { BASE_PROTECTED_PATHS } from "../src/local-orchestrator/checks.ts";
import {
  configRoot,
  parseConfig,
  userConfigPath,
  writePrivateConfig,
} from "../src/config/layers.ts";
import {
  createVmJobWaiter,
  tryStartVmJob,
} from "../src/local-orchestrator/vm-job.ts";
import { ConfigError } from "../src/config/messages.ts";
import type { ProfileName } from "../src/sandbox-profiles.ts";
import { InstructionLayerError } from "../src/instruction-layers.ts";
import { IntegrationJournalWriteError } from "../src/integration-journal.ts";
import { ClaudeRunError } from "../src/local-orchestrator/claude-errors.ts";
import { CredentialScanIncomplete } from "../src/local-orchestrator/credential-scan.ts";
import { pendingAdvisoryCheckNames } from "../src/local-orchestrator/v2-advisory-checks.ts";
import { classifyTransientFailure } from "../src/transient-failure.ts";
import {
  createV2HostCheckInputs,
  ensurePrivateRepository,
  importGoalBase,
  localGit,
  taskBranch,
  type ActorResult,
} from "../src/local-orchestrator/tasks.ts";
import { observeHostRecovery } from "../src/local-orchestrator/host-recovery.ts";
import {
  latestHostOutageProbe,
  outageProbeQuestionPending,
} from "../src/local-orchestrator/host-outage-probe.ts";
import { BASE_RETRY_MS } from "../src/local-orchestrator/stop-reasons.ts";
import {
  goalAcceptanceTask,
  RELEASABLE_MAIN,
} from "../src/local-orchestrator/next-task.ts";
import {
  corruptGoalStatus,
  corruptStageCollisions,
  corruptTaskStageName,
  savedTaskStage,
  openTestStore,
  orchestratorFixture,
  reopenAfterSchedulerStop,
  startTestScheduler,
} from "./local-orchestrator-fixture.ts";
import {
  base,
  candidate,
  digest,
  checkDigest,
  patchId,
  at,
  pin,
  type Options,
  fixture,
  startAdvisoryEnvironment,
} from "./conductor-fixture.ts";

test("Conductor tick audits a Goal excluded from scheduling by its invalid status", async () => {
  using f = fixture();
  const { store, goalId } = f;
  corruptGoalStatus(store, goalId);
  const rejection = () =>
    store
      .listEvents({ subjectId: goalId, limit: 30 })
      .find(({ kind }) => kind === "goal.status-record-rejected");
  assert.equal(rejection(), undefined);
  await f.conductor().tick();
  assert.deepEqual(rejection()?.data, { reason: "invalid-goal-status" });
});

test("a Task prepared before Workplace admission closes remains unstarted", async () => {
  let open = true;
  let closeOnRead = false;
  using f = fixture({
    canStartWork: () => open,
    onJournalRead() {
      if (closeOnRead) open = false;
    },
  });
  const conductor = f.conductor();
  await conductor.tick();
  const before = f.stage();
  assert.equal(before.stage, "implement");
  closeOnRead = true;
  await conductor.tick();
  assert.deepEqual(f.stage(), before);
  assert.ok(!f.calls.includes("worker"));
  assert.equal(f.slotHeld(), false);
  closeOnRead = false;
  open = true;
  await conductor.tick();
  assert.equal(f.stage().stage, "check");
  assert.ok(f.calls.includes("worker"));
});

test("v2 Task goes from approval to a pinned candidate awaiting human review", async () => {
  using f = fixture();
  const { store, taskId } = f;
  const initial = store.getTask(taskId)!;
  assert.ok(initial.content.acceptance.includes(RELEASABLE_MAIN));
  store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER require_current_audit BEFORE UPDATE ON task_stages
    WHEN NOT EXISTS (
      SELECT 1 FROM events WHERE rowid = (SELECT max(rowid) FROM events)
        AND kind = 'task.stage-changed' AND subject_id = NEW.task_id
        AND json_extract(data, '$.from') = OLD.stage
        AND json_extract(data, '$.to') = NEW.stage
    )
    BEGIN SELECT RAISE(ABORT, 'missing audit preceding stage update'); END;
  `),
  );
  const conductor = f.conductor();
  for (const step of ["implement", "check", "ai-review", "human-review"]) {
    await conductor.tick();
    assert.equal(f.stage().stage, step);
    assert.equal(store.getTask(taskId)?.status, "registered");
  }
  await conductor.tick();
  assert.deepEqual(f.calls, [
    "current-main",
    "initialize",
    "worker",
    "verify",
    "review",
  ]);
  assert.equal(f.stage().candidateCommit, candidate);
  assert.equal(f.stage().candidateDigest, digest);
  assert.equal(f.stage().patchId, patchId);
  assert.equal(f.stage().checkDigest, checkDigest);
  assert.deepEqual(
    f.stageEvents().map(({ to }) => to),
    ["plan", "plan", "implement", "check", "ai-review", "human-review"],
  );
  assert.deepEqual(
    store.workflowRead((db) =>
      db
        .query(
          "SELECT check_name, commit_oid, location, mode, point, status FROM check_runs",
        )
        .all(),
    ),
    [
      {
        check_name: "verification",
        commit_oid: candidate,
        location: "verification-vm",
        mode: "gate",
        point: "before-ai-review",
        status: "passed",
      },
    ],
  );
});

test("a stage audit injection rolls back the row and fences the verification side effect", async () => {
  using f = fixture();
  const conductor = f.conductor();
  await conductor.tick();
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER reject_check_audit BEFORE INSERT ON events
    WHEN NEW.kind = 'task.stage-changed' AND json_extract(NEW.data, '$.to') = 'check'
    BEGIN SELECT RAISE(ABORT, 'injected stage audit failure'); END;
  `),
  );
  await assert.rejects(conductor.tick());
  assert.equal(f.stage().stage, "implement");
  await assert.rejects(conductor.tick());
  assert.deepEqual(f.calls, ["current-main", "initialize", "worker"]);
  assert.ok(!f.stageEvents().some(({ to }) => to === "check"));
  assert.equal(
    f.store.workflowRead((db) => db.query("SELECT 1 FROM check_runs").get()),
    null,
  );
});

function stageRecordOutcomeEvidence(
  f: ReturnType<typeof fixture>,
  taskId = f.taskId,
) {
  return f.store.workflowRead((db) => ({
    feedback: db
      .query("SELECT * FROM v2_check_evidence WHERE task_id = ?")
      .all(taskId),
    diagnoses: db
      .query("SELECT * FROM v2_diagnoses WHERE task_id = ?")
      .all(taskId),
    events: db
      .query(
        `SELECT kind, data FROM events WHERE subject_id = ? AND kind IN (
          'footprint.recorded', 'check.run-finished', 'task.check-feedback',
          'task.review-feedback', 'task.scope-routed', 'task.investigator-finished',
          'task.scope-replan-finished', 'task.diagnosis-replan-retry-scheduled',
          'task.repair-state', 'task.repair-action-authorized', 'task.recovery-duration',
          'task.recovery-attempt', 'task.recovery-wait-finished', 'conductor.result-applied')
        ORDER BY rowid`,
      )
      .all(taskId),
  }));
}

function assertStageWriteRejected(
  f: ReturnType<typeof fixture>,
  executionId: string,
) {
  const events = f.store.listEvents({ subjectId: f.taskId, limit: 100 });
  assert.ok(
    !events.some(
      ({ kind, data }) =>
        kind === "conductor.result-applied" &&
        (data as { executionId: string }).executionId === executionId,
    ),
  );
  assert.partialDeepStrictEqual(
    events.find(({ kind }) => kind === "conductor.execution-finished")?.data,
    { executionId, outcome: "failed" },
  );
  assert.deepEqual(recoveryEvents(f, "task.hold-command-rejected"), [
    {
      revision: f.stage().revision,
      recordRevision: String(f.stage().revision),
      request: { actor: "host", route: "stage-record" },
    },
  ]);
}

// 段階遷移の直前まで進め、付随監査と同じトランザクションで保存行を壊す。
function corruptStageAfterAudit(f: ReturnType<typeof fixture>, kind: string) {
  f.store.workflowRead((db) => {
    db.exec("DROP TRIGGER task_stages_revision_update");
    db.exec(`CREATE TEMP TRIGGER corrupt_stage_after_audit AFTER INSERT ON events
      WHEN NEW.kind = '${kind}'
      BEGIN
        UPDATE task_stages SET collisions = 9007199254740992
        WHERE task_id = '${f.taskId}';
      END;`);
  });
}

test("a stage record malformed during plan rolls back verification pinning", async () => {
  let executionId: string | undefined;
  const options: Options = { goalConcurrency: 2 };
  using f = fixture(options);
  const before = f.stage();
  options.currentMain = () => {
    if (!executionId) {
      executionId = f.store.requireConductorExecution().id;
      corruptStageCollisions(f.store, f.taskId);
    }
    return base;
  };
  const conductor = f.conductor();
  await conductor.tick();
  assert.ok(executionId);
  assert.deepEqual(f.stage(), { ...before, collisions: -1 });
  assert.deepEqual(recoveryEvents(f, "task.verification-pinned"), []);
  assertStageWriteRejected(f, executionId);
  const sibling = secondInvestigatorTask(f);
  assert.equal(await conductor.tick(), true);
  assert.equal(f.store.v2Task(sibling)?.stage, "implement");
});

async function assertStageRecordOutcomeContained(
  f: ReturnType<typeof fixture>,
  conductor: ReturnType<typeof f.conductor>,
  saved: ReturnType<typeof f.stage>,
  evidence: ReturnType<typeof stageRecordOutcomeEvidence>,
) {
  const assertRejected = () => {
    assert.deepEqual(f.stage(), { ...saved, collisions: -1 });
    assert.deepEqual(stageRecordOutcomeEvidence(f), evidence);
    assert.deepEqual(recoveryEvents(f, "task.hold-command-rejected"), [
      {
        revision: saved.revision,
        recordRevision: String(saved.revision),
        request: { actor: "host", route: "stage-record" },
      },
    ]);
  };
  assertRejected();
  const sibling = secondInvestigatorTask(f);
  assert.equal(await conductor.tick(), true);
  assert.equal(f.store.v2Task(sibling)?.stage, "implement");
  assert.equal(await conductor.tick(), true);
  assert.equal(f.store.v2Task(sibling)?.stage, "check");
  assertRejected();
}

for (const [label, stage, check, review] of [
  ["Worker", "implement", "pass", "pass"],
  ["Verification pass", "check", "pass", "pass"],
  ["Verification revise", "check", "revise", "pass"],
  ["Verification infrastructure retry", "check", "infra", "pass"],
  ["Review revise", "ai-review", "pass", "revise"],
  ["Review concern", "ai-review", "pass", "concern"],
] as const) {
  test(`a stage record malformed during ${label} leaves the host outcome unwritten`, async () => {
    let saved: ReturnType<typeof f.stage> | undefined;
    const corrupt = () => {
      if (saved) return;
      saved = f.stage();
      corruptStageCollisions(f.store, f.taskId);
    };
    using f = fixture({
      goalConcurrency: 2,
      check,
      review,
      ...(stage === "implement" && { workerObservation: corrupt }),
      ...(stage === "check" && { verifyObservation: corrupt }),
      ...(stage === "ai-review" && { reviewerObservation: corrupt }),
    });
    const conductor = f.conductor();
    for (let turn = 0; turn < stages.indexOf(stage); turn++)
      assert.equal(await conductor.tick(), true);
    assert.equal(f.stage().stage, stage);
    const evidence = stageRecordOutcomeEvidence(f);

    await conductor.tick();

    assert.ok(saved);
    assert.equal(saved.stage, stage);
    await assertStageRecordOutcomeContained(f, conductor, saved, evidence);
  });
}

test("a scope grant audit failure prevents the candidate from reaching Check", async () => {
  using f = fixture({
    changes: [{ path: "elsewhere/explanation.md", newMode: "100644" }],
  });
  const conductor = f.conductor();
  await conductor.tick();
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER reject_scope_grant_audit BEFORE INSERT ON events
    WHEN NEW.kind = 'task.scope-granted'
    BEGIN SELECT RAISE(ABORT, 'injected scope grant audit failure'); END;
  `),
  );
  await assert.rejects(conductor.tick());
  assert.equal(f.stage().stage, "implement");
  assert.equal(f.stage().candidateCommit, null);
  assert.deepEqual(f.store.taskScopeGrants(f.taskId, pin), []);
  assert.ok(!f.journal().some(({ kind }) => kind === "scope.granted"));
  assert.deepEqual(f.calls, ["current-main", "initialize", "worker"]);
});

test("stage start audit injection prevents Worker launch", async () => {
  using f = fixture();
  const conductor = f.conductor();
  await conductor.tick();
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER reject_stage_start BEFORE INSERT ON events
    WHEN NEW.kind = 'task.stage-started'
    BEGIN SELECT RAISE(ABORT, 'injected start audit failure'); END;
  `),
  );
  await assert.rejects(conductor.tick());
  assert.deepEqual(f.calls, ["current-main", "initialize"]);
});

test("a CheckRun audit injection prevents verification from starting", async () => {
  using f = fixture();
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER reject_check_run_audit BEFORE INSERT ON events
    WHEN NEW.kind = 'check.run-started'
    BEGIN SELECT RAISE(ABORT, 'injected check run audit failure'); END;
  `),
  );
  await assert.rejects(conductor.tick());
  assert.equal(f.stage().stage, "check");
  assert.ok(!f.calls.includes("verify"));
  assert.equal(
    f.store.workflowRead((db) => db.query("SELECT 1 FROM check_runs").get()),
    null,
  );
});

test("fresh-main failures persist a hold and honor the backoff across a restart", async () => {
  let now = Date.now();
  const options: Options = {
    mainUnavailable: true,
    clock: () => now,
    investigator: {
      async investigate() {
        return assert.fail("host-owned base retry must not be diagnosed");
      },
    },
  };
  using f = fixture(options);
  await f.conductor().tick();
  assert.equal(f.stage().holdReason, "base-unavailable");
  assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId)?.wait, {
    waitingFor: "base-unavailable",
    nextAutomatic: "base-retry",
  });
  assert.equal(f.store.v2HoldOwnedByAi(f.taskId), true);
  assert.equal(f.store.goalTurnFacts([f.goalId]).get(f.goalId)?.heldTasks, 0);
  const source = { store: f.store, target: "fixture" };
  assert.ok(
    projectOperatorInbox(source).every(
      ({ subject }) => subject.taskId !== f.taskId,
    ),
  );
  assert.equal(operatorNow(source).yourTurn.count, 0);
  assert.equal(f.store.nextStartableV2Task(), null);
  const heldAt = Date.parse(f.stage().updatedAt);
  const resumed = f.conductor();
  options.mainUnavailable = false;
  now = heldAt + BASE_RETRY_MS - 1;
  await resumed.tick();
  assert.deepEqual(f.calls, ["current-main"]);
  now = heldAt + BASE_RETRY_MS;
  await resumed.tick();
  assert.deepEqual(f.calls, ["current-main", "current-main", "initialize"]);
  assert.equal(f.stage().stage, "implement");
  assert.equal(f.stage().holdReason, null);
  assert.equal(f.slotRequests(), 0);
});

test("Conductor refuses missing verification and waits for the shared VM slot", async () => {
  using missing = fixture({ verification: false });
  assert.throws(missing.conductor, ConfigError);
  using busy = fixture({ noSlot: true });
  const conductor = busy.conductor();
  await conductor.tick();
  await conductor.tick();
  assert.equal(busy.stage().stage, "implement");
  assert.deepEqual(busy.calls, ["current-main", "initialize"]);
});

for (const executorMayProvision of [false, true]) {
  test(`Conductor selects admission for Executor (provisioning: ${executorMayProvision}), Check and Reviewer`, async () => {
    const profiles: (ProfileName | undefined)[] = [];
    using f = fixture({
      profile: "bun",
      executorMayProvision,
      onSlotRequest: (profile) => profiles.push(profile),
    });
    const conductor = f.conductor();
    for (let stage = 0; stage < 4; stage++) await conductor.tick();
    assert.deepEqual(f.calls, [
      "current-main",
      "initialize",
      "worker",
      "verify",
      "review",
    ]);
    assert.deepEqual(profiles, [
      executorMayProvision ? undefined : "bun",
      undefined,
      "base",
    ]);
  });
}

test("changing the legacy verification suite cannot reuse an unchanged effective Check digest", async () => {
  const options = {
    resolvedChecksDigest: "f".repeat(64),
    verificationFingerprint: checkDigest,
  };
  using f = fixture(options);
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  assert.equal(f.stage().checkDigest, options.resolvedChecksDigest);
  options.verificationFingerprint = "f".repeat(64);
  await f.conductor().tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.stage().holdReason, "verification-config-changed");
  assert.ok(!f.calls.includes("verify"));
});

test("a v2 Task registered for a previous Bun toolchain holds before it can launch", async () => {
  using f = fixture({ profile: "bun" });
  await f.conductor().tick();
  using reconfigured = openTestStore(f.filename, "bun-glibc");
  await f.conductor(reconfigured.store).tick();
  assert.equal(f.stage().stage, "implement");
  assert.equal(f.stage().holdReason, "toolchain-profile");
  assert.deepEqual(f.calls, ["current-main", "initialize"]);
});

test("a private Task branch prefix collision holds the plan before running a Worker", async () => {
  using f = fixture({ branchCollision: true });
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  assert.equal(f.stage().holdReason, "branch-collision");
  assert.deepEqual(f.calls, ["current-main", "initialize"]);
});

test("unreadable pinned instructions put the Task on a durable hold", async () => {
  using f = fixture({
    branchError: new InstructionLayerError(
      "instruction-layer-unreadable",
      "AGENTS.md",
      "target",
    ),
  });
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  assert.equal(f.stage().stage, "plan");
  assert.equal(f.stage().holdReason, "instruction-layer-unreadable");
  assert.deepEqual(f.calls, ["current-main", "initialize"]);
});

test("check and review failures consume round trips and use the earlier journal as revision context", async () => {
  for (const stage of ["check", "review"] as const) {
    using f = fixture({ [stage]: "revise", maxRetries: 2 });
    const conductor = f.conductor();
    await conductor.tick();
    for (let i = 0; i < 2; i++) {
      await conductor.tick();
      await conductor.tick();
      if (stage === "review") await conductor.tick();
      assert.equal(f.stage().stage, "implement");
      assert.equal(f.stage().roundTrips, i + 1);
    }
    assert.equal(f.stage().holdReason, "round-trip-limit");
    assert.equal(f.stage().journalAttempt, 0);
    assert.equal(f.calls.filter((call) => call === "revise").length, 1);
  }
});

test("verification infrastructure failures and review concerns hold their own stage", async () => {
  using broken = fixture({ check: "infra" });
  const checking = broken.conductor();
  for (let i = 0; i < 5; i++) await checking.tick();
  assert.equal(broken.stage().stage, "check");
  assert.equal(broken.stage().holdReason, "stage-retry-limit");
  assert.equal(broken.stage().roundTrips, 0);
  using concern = fixture({
    review: "concern",
    reviewNotes: "The result changes on empty input.",
  });
  const reviewing = concern.conductor();
  for (let i = 0; i < 4; i++) await reviewing.tick();
  assert.equal(concern.stage().stage, "ai-review");
  assert.equal(concern.stage().holdReason, "review-concern");
  let investigated = false;
  const diagnosis = concern.conductor(concern.store, {
    async investigate(input) {
      investigated = true;
      assert.equal(input.reviewFindings, "The result changes on empty input.");
      assert.partialDeepStrictEqual(input.trace, {
        reviewAnswers: [
          {
            kind: "review.answer",
            evidence: {
              attempt: 1,
              result: "invalid",
              reason: "notes-too-long",
              answerBytes: 3013,
              verdict: "revise",
            },
          },
          {
            kind: "review.answer",
            evidence: { attempt: 2, result: "requested" },
          },
          {
            kind: "review.answer",
            evidence: {
              attempt: 2,
              result: "rejected",
              reason: "verdict-changed",
            },
          },
        ],
      });
      return diagnose("human");
    },
  });
  await diagnosis.tick();
  assert.equal(investigated, true);
});

for (const findings of [
  undefined,
  "The fallback branch may drop the first record.",
]) {
  test(`review concern ${findings ? "with an unknown diagnosis" : "without findings"} retries with a new Reviewer`, async () => {
    const reviewerIds: string[] = [];
    let diagnoses = 0;
    const options: Options = {
      review: "concern",
      ...(findings
        ? { rawReviewAnswer: JSON.stringify({ notes: findings }) }
        : { reviewNotes: "Reviewer returned no answer." }),
      reviewerObservation: (id) => reviewerIds.push(id),
      investigator: {
        async investigate(input) {
          diagnoses++;
          assert.equal(input.reviewFindings, findings);
          return diagnose("human", "unknown");
        },
      },
    };
    using f = fixture(options);
    const conductor = f.conductor();
    for (let i = 0; i < 4; i++) await conductor.tick();
    assert.equal(f.stage().holdReason, "review-concern");
    assert.ok(
      !projectOperatorInbox({ store: f.store, target: "fixture" }).some(
        ({ kind, subject }) =>
          kind === "task-v2-held" && subject.taskId === f.taskId,
      ),
    );
    await conductor.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "ai-review",
      holdReason: null,
      journalAttempt: 1,
      roundTrips: 0,
      candidateCommit: candidate,
    });
    assert.deepEqual(
      recoveryEvents(f, "task.recovery-attempt").map(({ kind }) => kind),
      findings
        ? ["investigator-call", "investigator-stage-retry"]
        : ["investigator-stage-retry"],
    );
    options.review = "pass";
    f.store.prepareV2CarriedReview = async () =>
      assert.fail("a stage retry must launch a new Reviewer");
    await conductor.tick();
    assert.equal(f.stage().stage, "human-review");
    assert.equal(f.stage().holdReason, null);
    assert.equal(f.calls.filter((call) => call === "verify").length, 1);
    assert.equal(new Set(reviewerIds).size, 2);
    assert.equal(diagnoses, findings ? 1 : 0);
  });
}

for (const failure of [
  "investigator-failed",
  "invalid-diagnosis",
  "investigator-interrupted",
  "investigator-unavailable",
] as const) {
  test(`a first review concern retries after ${failure}`, async () => {
    let calls = 0;
    using f = fixture({
      review: "concern",
      reviewNotes: "The fallback may drop the first record.",
      ...(failure !== "investigator-unavailable" && {
        investigator: {
          async investigate() {
            calls++;
            if (failure === "investigator-failed")
              throw new Error("fixture failure");
            return { class: "invalid" };
          },
        },
      }),
    });
    const conductor = f.conductor();
    for (let i = 0; i < 4; i++) await conductor.tick();
    const held = f.stage();
    assert.equal(held.holdReason, "review-concern");
    if (failure === "investigator-interrupted")
      f.store.workflowWrite((db, audit) => {
        const { cause } = heldDiagnosisContext(db, held, Date.now());
        recordV2RecoveryAttempt(
          db,
          audit,
          f.taskId,
          {
            maxAttempts: 24,
            maxElapsedMs: 60_000,
          },
          { kind: "investigator-call", cause },
        );
        audit.append("task.investigator-started", "task", f.taskId, {
          executionId: randomUUID(),
          revision: held.revision,
          cause,
          attachment: false,
        });
      });

    await f.conductor().tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "ai-review",
      holdReason: null,
      journalAttempt: held.journalAttempt + 1,
      roundTrips: 0,
      candidateCommit: held.candidateCommit,
    });
    assert.deepEqual(routing(f), {
      action: "retry-stage",
      reason: "unknown-review-concern",
      stageRetries: 1,
    });
    assert.equal(
      recoveryEvents(f, "task.investigator-finished").at(-1)?.failure,
      failure,
    );
    assert.deepEqual(
      recoveryEvents(f, "task.recovery-attempt").map(({ kind }) => kind),
      failure === "investigator-unavailable"
        ? ["investigator-stage-retry"]
        : ["investigator-call", "investigator-stage-retry"],
    );
    await conductor.tick();
    assert.equal(f.stage().holdReason, "review-concern");
    await conductor.tick();
    assert.equal(f.stage().holdReason, "investigator-human");
    assert.deepEqual(routing(f), { action: "human", reason: "repeat-hold" });
    assert.equal(
      calls,
      failure === "investigator-failed" || failure === "invalid-diagnosis"
        ? 1
        : 0,
    );
  });
}

test("a new candidate after executor-fix gets its own first review concern", async () => {
  let diagnoses = 0;
  using f = fixture({
    review: "concern",
    reviewNotes: "The fallback drops the first record.",
    investigator: {
      async investigate() {
        return ++diagnoses === 1
          ? diagnose("executor-fix")
          : diagnose("retry-stage");
      },
    },
  });
  const conductor = f.conductor();
  for (let i = 0; i < 5; i++) await conductor.tick();
  assert.equal(f.stage().stage, "implement");
  // Keep the digest and base to exercise the candidate comparison and the
  // generic repeat guard, which uses the same cause for these two concerns.
  const next = { ...pin, candidate: "1".repeat(40) };
  f.changePin(next);
  for (let i = 0; i < 3; i++) await conductor.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    candidateCommit: next.candidate,
    holdReason: "review-concern",
  });
  await conductor.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    holdReason: null,
    journalAttempt: 2,
    roundTrips: 1,
  });
  assert.equal(diagnoses, 2);
});

for (const [changed, fields] of [
  ["base", { baseMainCommit: "1".repeat(40) }],
  ["digest", { candidateDigest: "2".repeat(64) }],
  ["neither", {}],
] as const) {
  test(`a review concern compares the entire pin when ${changed} changed`, async () => {
    using f = fixture({ review: "concern" });
    const conductor = f.conductor();
    for (let i = 0; i < 3; i++) await conductor.tick();
    holdForDiagnosis(f, "review-concern", f.taskId, { candidateDigest: null });
    await conductor.tick();
    assert.equal(f.stage().journalAttempt, 1);
    holdForDiagnosis(f, "review-concern", f.taskId, fields);
    await conductor.tick();
    if (changed === "neither") {
      assert.equal(f.stage().holdReason, "investigator-human");
      assert.deepEqual(routing(f), { action: "human", reason: "repeat-hold" });
      assert.equal(f.stage().journalAttempt, 1);
    } else {
      assert.equal(f.stage().holdReason, null);
      assert.equal(f.stage().journalAttempt, 2);
    }
  });
}

test("a first review concern can retry after a different AI review failure already retried", async () => {
  using f = fixture({
    review: "concern",
    reviewNotes: "The first check of empty input was inconclusive.",
    investigator: {
      async investigate() {
        return diagnose("retry-stage");
      },
    },
  });
  const conductor = f.conductor();
  for (let i = 0; i < 4; i++) await conductor.tick();
  f.store.workflowWrite((db, audit) =>
    recordV2RecoveryAttempt(
      db,
      audit,
      f.taskId,
      {
        maxAttempts: 24,
        maxElapsedMs: 60_000,
      },
      {
        kind: "investigator-stage-retry",
        cause: { stage: "ai-review", target: "actor-failed", evidence: digest },
      },
    ),
  );
  await conductor.tick();
  assert.equal(f.stage().holdReason, null);
  assert.equal(f.stage().journalAttempt, 1);
  assert.equal(routing(f)?.reason, "recommended-retry-stage");
});

test("a different AI review failure can retry after a review concern already retried", async () => {
  const options: Options = {
    review: "concern",
    investigator: {
      async investigate() {
        return diagnose("retry-stage");
      },
    },
  };
  using f = fixture(options);
  const conductor = f.conductor();
  for (let i = 0; i < 4; i++) await conductor.tick();
  assert.equal(f.stage().holdReason, "review-concern");
  await conductor.tick();
  assert.equal(f.stage().journalAttempt, 1);

  options.reviewerObservation = (_, observed) => {
    observed.outcome = "failed";
  };
  await conductor.tick();
  assert.equal(f.stage().holdReason, "actor-failed");
  await conductor.tick();
  assert.deepEqual(routing(f), {
    action: "retry-stage",
    reason: "recommended-retry-stage",
    stageRetries: 1,
  });
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "ai-review",
    holdReason: null,
    journalAttempt: 2,
    roundTrips: 0,
    candidateCommit: candidate,
  });
  delete options.reviewerObservation;
  options.review = "pass";
  await conductor.tick();
  assert.equal(f.stage().stage, "human-review");
  assert.equal(f.calls.filter((call) => call === "review").length, 3);
});

for (const rawAnswer of [
  "Unstructured reviewer output identifies a potentially dropped record.",
  JSON.stringify({
    notes: "The rejected JSON answer mentions a dropped record.",
  }),
]) {
  test(`a review concern with ${rawAnswer.startsWith("{") ? "decoded JSON" : "non-JSON"} raw evidence retries review instead of returning to Executor`, async () => {
    const evidence = rawAnswer.startsWith("{")
      ? (JSON.parse(rawAnswer).notes as string)
      : rawAnswer;
    let calls = 0;
    using f = fixture({
      review: "concern",
      reviewNotes: "Reviewer answer was not valid review JSON.",
      rawReviewAnswer: rawAnswer,
      investigator: {
        async investigate(input) {
          calls++;
          assert.equal(input.reviewFindings, evidence);
          return {
            ...diagnose("executor-fix"),
            evidence: [{ kind: "trace", ref: evidence }],
          };
        },
      },
    });
    const conductor = f.conductor();
    for (let i = 0; i < 4; i++) await conductor.tick();
    const held = f.stage();
    assert.equal(held.holdReason, "review-concern");
    await conductor.tick();
    assert.deepEqual(routing(f), {
      action: "retry-stage",
      reason: "unknown-review-concern",
      stageRetries: 1,
    });
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "ai-review",
      holdReason: null,
      journalAttempt: held.journalAttempt + 1,
      roundTrips: held.roundTrips,
      baseMainCommit: held.baseMainCommit,
      candidateCommit: held.candidateCommit,
      candidateDigest: held.candidateDigest,
    });
    assert.deepEqual(
      recoveryEvents(f, "task.recovery-attempt").map(({ kind }) => kind),
      ["investigator-call", "investigator-stage-retry"],
    );
    await conductor.tick();
    assert.equal(f.stage().holdReason, "review-concern");
    await conductor.tick();
    assert.equal(f.stage().holdReason, "investigator-human");
    assert.deepEqual(routing(f), { action: "human", reason: "repeat-hold" });
    assert.equal(f.stage().journalAttempt, held.journalAttempt + 1);
    assert.equal(calls, 1);
    assert.deepEqual(f.feedback, []);
    assert.equal(f.calls.filter((call) => call === "worker").length, 1);
    assert.equal(f.calls.filter((call) => call === "review").length, 2);
  });
}

test("the decision card withholds raw review diagnostics", async () => {
  using f = fixture({
    review: "concern",
    reviewNotes: "Reviewer answer was not valid review JSON.",
    rawReviewAnswer: "An invalid Reviewer response in prose.",
  });
  const conductor = f.conductor();
  for (let i = 0; i < 7; i++) await conductor.tick();
  assert.equal(f.stage().holdReason, "investigator-human");
  const task = await readOperatorTask(f.store, f.root, f.taskId);
  assert.equal(task?.workflow?.originalHoldReason, "review-concern");
  assert.equal(task?.workflow?.reviewFindings, undefined);
});

for (const hasInvestigator of [true, false]) {
  test(`a legacy unscreened review finding stops ${hasInvestigator ? "Investigator launch" : "shortcut re-review"}`, async () => {
    const finding = "fixture legacy confidential review finding";
    using f = fixture({
      review: "concern",
      reviewNotes: "Reviewer answer was not valid review JSON.",
      scan: async (...sources) => {
        if (sources.includes(finding))
          throw hasInvestigator
            ? new CredentialScanIncomplete()
            : new ClaudeRunError("credential-leak");
      },
      ...(hasInvestigator && {
        investigator: {
          async investigate() {
            assert.fail("the legacy finding must be screened before launch");
          },
        },
      }),
    });
    const conductor = f.conductor();
    for (let i = 0; i < 4; i++) await conductor.tick();
    const held = f.stage();
    const execution = f.store
      .recentTaskExecutions(f.taskId)
      .find(({ mode }) => mode === "review")!;
    f.store.workflowRead((db) =>
      db
        .query(
          `UPDATE executions SET result_json = json_set(result_json, '$.rawAnswer', ?)
        WHERE id = ?`,
        )
        .run(
          String.raw`{"notes":"fixture legacy \u0063onfidential review finding"}`,
          execution.id,
        ),
    );
    await conductor.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      holdReason: hasInvestigator ? "scan-incomplete" : "credential-leak",
      journalAttempt: held.journalAttempt,
    });
    assert.equal(f.calls.filter((call) => call === "review").length, 1);
    assert.ok(
      !recoveryEvents(f, "task.recovery-attempt").some(
        ({ kind }) => kind === "investigator-stage-retry",
      ),
    );
  });
}

test("the review concern shortcut observes the journal-attempt limit before charging", async () => {
  using f = fixture();
  const conductor = f.conductor();
  for (let i = 0; i < 3; i++) await conductor.tick();
  holdForDiagnosis(f, "review-concern", f.taskId, {
    journalAttempt: MAX_V2_JOURNAL_ATTEMPT,
  });
  await conductor.tick();
  assert.equal(f.stage().holdReason, "journal-attempt-limit");
  assert.equal(f.stage().journalAttempt, MAX_V2_JOURNAL_ATTEMPT);
  assert.deepEqual(recoveryEvents(f, "task.recovery-attempt"), []);
  assert.deepEqual(routing(f), {
    action: "human",
    reason: "journal-attempt-limit",
  });
});

for (const hasInvestigator of [false, true]) {
  test(`the review concern ${hasInvestigator ? "Investigator admission" : "shortcut"} rechecks the Task budget after screening`, async () => {
    const recoveryBudget = { maxAttempts: 1, maxElapsedMs: 60_000 };
    let spendBudget = false;
    let diagnoses = 0;
    using f = fixture({
      review: "concern",
      reviewNotes: "A finding requiring screening.",
      recovery: { recoveryBudget },
      ...(hasInvestigator && {
        investigator: {
          async investigate() {
            diagnoses++;
            return diagnose("retry-stage");
          },
        },
      }),
      async scan() {
        if (!spendBudget) return;
        spendBudget = false;
        f.store.workflowWrite((db, audit) =>
          recordV2RecoveryAttempt(db, audit, f.taskId, recoveryBudget, {
            kind: "investigator-call",
            cause: heldDiagnosisContext(db, f.stage(), Date.now()).cause,
          }),
        );
      },
    });
    const conductor = f.conductor();
    for (let i = 0; i < 4; i++) await conductor.tick();
    assert.equal(f.stage().holdReason, "review-concern");
    assert.equal(f.store.v2HoldOwnedByAi(f.taskId), true);
    spendBudget = true;
    await conductor.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      holdReason: "task-budget",
      journalAttempt: 0,
    });
    assert.deepEqual(routing(f), { action: "human", reason: "task-budget" });
    assert.equal(f.store.v2HoldOwnedByAi(f.taskId), false);
    assert.equal(diagnoses, 0);
    assert.deepEqual(recoveryEvents(f, "task.investigator-started"), []);
    assert.equal(
      recoveryEvents(f, "task.recovery-exhausted").at(-1)?.kind,
      hasInvestigator ? "investigator-call" : "investigator-stage-retry",
    );
  });
}

for (const reason of [
  "missing-goal-note",
  "goal-handoff-unavailable",
] as const) {
  test(`a review concern reaches the Operator immediately on ${reason}`, async () => {
    using f = fixture({
      review: "concern",
      reviewNotes: "A finding to diagnose.",
      investigator: {
        async investigate() {
          assert.fail("preparation was blocked");
        },
      },
    });
    const conductor = f.conductor();
    for (let i = 0; i < 4; i++) await conductor.tick();
    if (reason === "missing-goal-note") f.store.getGoalNote = () => null;
    else f.store.prepareGoalHandoffs = () => false;
    await conductor.tick();
    assert.equal(f.stage().holdReason, "investigator-human");
    assert.deepEqual(routing(f), { action: "human", reason });
    assert.equal(f.store.v2HoldOwnedByAi(f.taskId), false);
  });
}

test("an unstarted review concern returns to the inbox after its recovery deadline", async () => {
  let open = true;
  let blockPreparation = false;
  using f = fixture({
    review: "concern",
    reviewNotes: "A finding to diagnose.",
    canStartWork: () => open,
    async onReadV2Journal() {
      if (blockPreparation) open = false;
    },
    investigator: {
      async investigate() {
        assert.fail("the Investigator was never admitted");
      },
    },
  });
  const conductor = f.conductor();
  for (let i = 0; i < 4; i++) await conductor.tick();
  const inInbox = () =>
    projectOperatorInbox({ store: f.store, target: "fixture" }).some(
      ({ kind, subject, weight }) =>
        kind === "task-v2-held" &&
        subject.taskId === f.taskId &&
        weight === "action",
    );
  blockPreparation = true;
  await conductor.tick();
  assert.equal(open, false);
  assert.equal(f.stage().holdReason, "review-concern");
  assert.ok(!inInbox());
  assert.deepEqual(recoveryEvents(f, "task.investigator-started"), []);

  f.store.workflowRead((db) =>
    db
      .query(
        "UPDATE task_stages SET updated_at = ?, revision = revision + 1 WHERE task_id = ?",
      )
      .run(
        new Date(Date.now() - REVIEW_CONCERN_RECOVERY_MS - 1000).toISOString(),
        f.taskId,
      ),
  );
  assert.equal(f.store.v2HoldOwnedByAi(f.taskId), false);
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.wait?.nextAutomatic, null);
  assert.ok(inInbox());
  open = true;
  await conductor.tick();
  assert.equal(f.stage().holdReason, "investigator-human");
  assert.deepEqual(routing(f), {
    action: "human",
    reason: "review-concern-recovery-timeout",
  });
  assert.ok(inInbox());
});

test("a diagnosed review concern sends the screened findings back to the same WorkSession", async () => {
  const reviewNotes =
    "The fallback drops the first record when input is empty.";
  using f = fixture({
    review: "concern",
    reviewNotes,
    investigator: {
      async investigate(input) {
        assert.equal(input.reviewFindings, reviewNotes);
        return diagnose("executor-fix");
      },
    },
  });
  const conductor = f.conductor();
  for (let i = 0; i < 4; i++) await conductor.tick();
  const held = f.stage();
  await conductor.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "implement",
    holdReason: null,
    roundTrips: 1,
    workSessionId: held.workSessionId,
    journalAttempt: held.journalAttempt + 1,
  });
  assert.equal(routing(f)?.action, "executor-fix");
  await conductor.tick();
  assert.ok(f.feedback[0]?.includes(reviewNotes));
});

test("a review concern can restart the Task VM and review the pinned candidate", async () => {
  const options: Options = {
    review: "concern",
    reviewNotes: "The Reviewer could not finish loading the candidate.",
    investigator: {
      async investigate(input) {
        assert.equal(input.reviewFindings, options.reviewNotes);
        return diagnose("restart-task-vm", "infrastructure");
      },
    },
  };
  using f = fixture(options);
  const conductor = f.conductor();
  for (let i = 0; i < 4; i++) await conductor.tick();
  const held = f.stage();
  assert.equal(held.holdReason, "review-concern");
  await conductor.tick();
  assert.equal(routing(f)?.action, "restart-task-vm");
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "ai-review",
    holdReason: null,
    journalAttempt: held.journalAttempt + 1,
    candidateCommit: held.candidateCommit,
    workSessionId: held.workSessionId,
    roundTrips: held.roundTrips,
  });
  const events = f.store
    .listEvents({ subjectId: f.taskId, limit: 30 })
    .toReversed();
  const authorized = events.findIndex(
    ({ kind }) => kind === "task.repair-action-authorized",
  );
  const applied = events.findIndex(
    ({ kind, data }) =>
      kind === "task.stage-changed" &&
      (data as { reason: string }).reason === "investigator-restart-task-vm",
  );
  assert.ok(authorized >= 0 && authorized < applied);
  assert.deepEqual(
    recoveryEvents(f, "task.recovery-attempt").map(({ kind }) => kind),
    ["investigator-call", "investigator-repair-action"],
  );
  options.review = "pass";
  await conductor.tick();
  assert.equal(f.stage().stage, "human-review");
  assert.equal(f.calls.filter((call) => call === "review").length, 2);
  assert.equal(
    operatorNow({ store: f.store, target: "fixture" }).repairs[0]?.status,
    "fixed",
  );
});

test("a review concern can replan a Planner-created Task within the Goal", async () => {
  const reviewNotes =
    "The Task combines two changes that must be prepared in order.";
  using f = fixture({
    review: "concern",
    reviewNotes,
    investigator: {
      async investigate(input) {
        assert.equal(input.reviewFindings, reviewNotes);
        return diagnose("replan");
      },
      goalPlanner: replacementPlanner(),
    },
  });
  markPlannerTask(f);
  const conductor = f.conductor();
  for (let i = 0; i < 4; i++) await conductor.tick();
  assert.equal(f.stage().holdReason, "review-concern");
  await conductor.tick();
  assert.equal(f.stage().holdReason, "investigator-replan");
  assert.equal(routing(f)?.action, "replan");
  await conductor.tick();
  assert.equal(f.stage().stage, "withdrawn");
  assert.ok(
    f.store
      .listTasks(f.goalId)
      .some(({ content }) => content.title === "Replacement Task"),
  );
});

test("an ab-code review concern retains the repair draft for Workplace update", async () => {
  const reviewNotes = "The host omitted the candidate input from the review.";
  const draft = {
    title: "Keep candidate input in review",
    objective:
      "Preserve credential screening when preparing the candidate input",
    acceptance: ["Record the input preparation outcome"],
    trustBoundary: "touches" as const,
  };
  using f = fixture({
    review: "concern",
    reviewNotes,
    investigator: {
      async investigate(input) {
        assert.equal(input.reviewFindings, reviewNotes);
        return { ...diagnose("human", "ab-code"), repairDraft: draft };
      },
    },
  });
  const conductor = f.conductor();
  for (let i = 0; i < 4; i++) await conductor.tick();
  assert.equal(f.stage().holdReason, "review-concern");
  await conductor.tick();
  assert.equal(f.stage().holdReason, "repair-failed");
  assert.equal(routing(f)?.action, "human");
  assert.equal(f.store.listTasks(f.goalId).length, 1);
  assert.partialDeepStrictEqual(
    f.store.workplaceUpdateResumable()[0]?.repairDraft,
    {
      draft: { ...draft, suggestedIntegration: "pr-only" },
    },
  );
});

test("a repeated concern on the same candidate sends the newest screened findings to the decision card", async () => {
  const options: Options = { review: "concern" };
  using f = fixture(options);
  const conductor = f.conductor();
  for (let i = 0; i < 5; i++) await conductor.tick();
  options.reviewNotes = "The second review identifies a dropped record.";
  await f.conductor().tick();
  await f.conductor().tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "ai-review",
    holdReason: "investigator-human",
    roundTrips: 0,
    candidateCommit: candidate,
    journalAttempt: 1,
  });
  assert.equal(f.stageEvents().at(-1).reason, "repeat-hold");
  assert.ok(
    projectOperatorInbox({ store: f.store, target: "fixture" }).some(
      ({ kind, subject, weight }) =>
        kind === "task-v2-held" &&
        subject.taskId === f.taskId &&
        weight === "action",
    ),
  );
  const task = await readOperatorTask(f.store, f.root, f.taskId);
  assert.deepEqual(task?.workflow?.reviewFindings, {
    text: options.reviewNotes,
    masked: false,
  });
  const withheld = await readOperatorTask(
    f.store,
    f.root,
    f.taskId,
    async (...sources) => {
      if (
        sources.some((source) => String(source).includes(options.reviewNotes!))
      )
        throw new ClaudeRunError("credential-leak");
    },
  );
  assert.deepEqual(withheld?.workflow?.reviewFindings, { withheld: true });
  assert.equal(await f.conductor().tick(), false);
  assert.equal(f.calls.filter((call) => call === "review").length, 2);
});

for (const failure of ["credential-leak", "scan-incomplete"] as const) {
  test(`screening a review concern holds at the ${failure} boundary`, async () => {
    const findings = "fixture confidential review finding";
    using f = fixture({
      review: "concern",
      rawReviewAnswer: '{"notes":"fixture \\u0063onfidential review finding"}',
      async scan(...sources) {
        if (sources.includes(findings)) {
          if (failure === "credential-leak") throw new ClaudeRunError(failure);
          throw new CredentialScanIncomplete();
        }
      },
      investigator: {
        async investigate() {
          assert.fail("boundary stop");
        },
      },
    });
    const conductor = f.conductor();
    for (let i = 0; i < 4; i++) await conductor.tick();
    assert.equal(f.stage().holdReason, failure);
    assert.equal(f.stageEvents().at(-1).stop.kind, "boundary-violation");
    assert.equal(await conductor.tick(), false);
    const execution = f.store
      .recentTaskExecutions(f.taskId)
      .find(({ mode }) => mode === "review");
    assert.ok(execution);
    assert.equal(Object.hasOwn(execution.result as object, "rawAnswer"), false);
  });
}

test("a concern diagnosis can spend the last Task budget attempt before automatic re-review", async () => {
  using f = fixture({
    review: "concern",
    reviewNotes: "Unclear whether empty input is required.",
    recovery: { recoveryBudget: { maxAttempts: 1, maxElapsedMs: 60_000 } },
    investigator: {
      async investigate() {
        return diagnose("human", "unknown");
      },
    },
  });
  const conductor = f.conductor();
  for (let i = 0; i < 5; i++) await conductor.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    holdReason: "task-budget",
    roundTrips: 0,
    journalAttempt: 0,
  });
  assert.deepEqual(
    recoveryEvents(f, "task.recovery-attempt").map(({ kind }) => kind),
    ["investigator-call"],
  );
  assert.equal(f.calls.filter((call) => call === "review").length, 1);
});

for (const operation of [
  "retry",
  "fix",
  "handoff",
  "handoff outcome",
] as const) {
  test(`a review concern ${operation} requires a durable audit`, async () => {
    const options: Options = {
      review: "concern",
      ...(operation === "fix" && {
        reviewNotes: "The fallback drops the first record.",
        investigator: {
          async investigate() {
            return diagnose("executor-fix");
          },
        },
      }),
    };
    using f = fixture(options);
    const conductor = f.conductor();
    const repeated = operation.startsWith("handoff");
    for (let i = 0; i < (repeated ? 6 : 4); i++) await conductor.tick();
    const before = f.stage();
    const attempts = recoveryEvents(f, "task.recovery-attempt").length;
    f.store.workflowRead((db) =>
      db.exec(`
      CREATE TEMP TRIGGER reject_review_recovery BEFORE INSERT ON events
      WHEN NEW.kind = '${operation === "retry" ? "task.recovery-attempt" : operation === "handoff outcome" ? "task.investigator-finished" : "task.stage-changed"}'
      BEGIN SELECT RAISE(ABORT, 'injected review recovery audit failure'); END;
    `),
    );
    await assert.rejects(conductor.tick(), { code: "write-failed" });
    assert.deepEqual(f.stage(), before);
    assert.equal(before.holdReason, "review-concern");
    assert.equal(
      recoveryEvents(f, "task.recovery-attempt").length,
      attempts + (operation === "fix" ? 1 : 0),
    );
    assert.equal(
      f.calls.filter((call) => call === "review").length,
      repeated ? 2 : 1,
    );
    assert.deepEqual(f.feedback, []);
  });
}

for (const [path, newMode, reason] of [
  [".git/config", "100644", "path-violation"],
  [".github/workflows/build.yaml", "100644", "path-violation"],
  ["elsewhere/link", "120000", "path-violation"],
  ["elsewhere/credential-marker", "100644", "credential-leak"],
] as const) {
  test(`forced v2 scope growth holds ${path}`, async () => {
    using f = fixture({ changes: [{ path, newMode }] });
    f.store.setScopeGrowth("off", "cli");
    f.store.setScopeGrowth("off", "cli", f.goalId);
    const conductor = f.conductor();
    await conductor.tick();
    await conductor.tick();
    await conductor.tick();
    assert.equal(f.stage().holdReason, reason);
    assert.equal(f.stage().stage, "implement");
    assert.deepEqual(f.calls, [
      "current-main",
      "initialize",
      "worker",
      "reject",
    ]);
  });
}

test("v2 records a forced scope grant and classifies human-review and protected paths", async () => {
  using allowed = fixture({
    changes: [{ path: "elsewhere/explanation.md", newMode: "100644" }],
  });
  const { store, taskId } = allowed;
  store.setScopeGrowth("off", "cli");
  store.setScopeGrowth("off", "cli", allowed.goalId);
  const conductor = allowed.conductor();
  for (let i = 0; i < 4; i++) await conductor.tick();
  assert.equal(allowed.stage().stage, "human-review");
  assert.deepEqual(allowed.calls, [
    "current-main",
    "initialize",
    "worker",
    "verify",
    "review",
  ]);
  assert.ok(
    store.workflowRead((db) =>
      db
        .query(
          "SELECT 1 FROM events WHERE subject_id = ? AND kind = 'task.scope-growth-overridden'",
        )
        .get(taskId),
    ),
  );
  assert.ok(
    store.workflowRead((db) =>
      db
        .query(
          "SELECT 1 FROM task_scope_grants WHERE task_id = ? AND path = ? AND journaled = 1",
        )
        .get(taskId, "elsewhere/explanation.md"),
    ),
  );

  using protectedScope = fixture({
    changes: [{ path: "AGENTS.md", newMode: "100644" }],
  });
  protectedScope.store.setScopeGrowth("off", "cli");
  const outside = protectedScope.conductor();
  await outside.tick();
  await outside.tick();
  assert.equal(protectedScope.stage().stage, "check");
  assert.deepEqual(
    protectedScope.store.taskScopeGrants(protectedScope.taskId, pin),
    [
      {
        path: "AGENTS.md",
        categories: [
          "human-review",
          "goal-scope-outside",
          "unmarked-uniform-gate",
        ],
      },
    ],
  );

  using reviewed = fixture({
    paths: ["src/", ...BASE_PROTECTED_PATHS],
    changes: [
      { path: "src/credentials.ts", newMode: "100644" },
      { path: BASE_PROTECTED_PATHS[0]!, newMode: "100644" },
    ],
  });
  reviewed.store.setRules(
    [
      {
        id: "review-credentials",
        name: "Credential boundary",
        action: "human",
        gate: "integration",
        enabled: true,
        order: 0,
        conditions: { pathsWithin: ["src/credentials.ts"] },
      },
    ],
    "cli",
  );
  const inside = reviewed.conductor();
  for (let i = 0; i < 4; i++) await inside.tick();
  assert.equal(reviewed.stage().stage, "human-review");
  const grants = new Map(
    reviewed.store
      .taskScopeGrants(reviewed.taskId, pin)
      .map(({ path, categories }) => [path, categories]),
  );
  assert.ok(grants.get(BASE_PROTECTED_PATHS[0]!)?.includes("human-review"));
  assert.ok(grants.get(BASE_PROTECTED_PATHS[0]!)?.includes("protected"));
  assert.ok(grants.get("src/credentials.ts")?.includes("human-review"));
});

test("recovery advances a durable candidate without launching another Worker", async () => {
  using f = fixture();
  await f.conductor().tick();
  f.journal().push({ kind: "candidate.created", candidate, digest, at });
  const resumed = f.conductor();
  await resumed.tick();
  assert.equal(f.stage().stage, "check");
  assert.deepEqual(f.calls, ["current-main", "initialize"]);
});

test("recovery retains the credential hard-stop code from screened journal evidence", async () => {
  using f = fixture({
    rejectionEvidence: Buffer.from(
      JSON.stringify([
        { path: "[withheld]", symlink: false, reason: "credential" },
      ]),
    ),
  });
  await f.conductor().tick();
  f.journal().push(
    { kind: "candidate.created", candidate, digest, at },
    { kind: "denied", reason: "path-violation", paths: digest, at },
    { kind: "candidate.rejected", digest, notes: digest, at },
  );
  await f.conductor().tick();
  assert.equal(f.stage().stage, "implement");
  assert.equal(f.stage().holdReason, "credential-leak");
  assert.deepEqual(f.calls, ["current-main", "initialize"]);
});

function interruptedActor(
  f: ReturnType<typeof fixture>,
  mode: "task" | "verification" | "review",
) {
  const { id } = f.store.createExecution({
    actor: mode === "task" ? "Executor" : "Reviewer",
    mode,
    taskId: f.taskId,
    requestedBy: { kind: "host" },
  });
  f.store.startExecution(id);
  return id;
}

test("recovery holds a durable Reviewer credential failure left after authorization", async () => {
  using f = fixture();
  const conductor = f.conductor();
  for (let i = 0; i < 3; i++) await conductor.tick();
  const run = interruptedActor(f, "review");
  f.journal().push({ kind: "review.authorized", ...pin, at });
  f.store.finishExecution(run, "failed", { code: "credential-leak" });
  const restarted = f.conductor();
  await restarted.tick();
  await restarted.tick();
  assert.equal(f.stage().stage, "ai-review");
  assert.equal(f.stage().holdReason, "credential-leak");
  assert.equal(f.stage().journalAttempt, 0);
  assert.deepEqual(f.calls, ["current-main", "initialize", "worker", "verify"]);
});

test("recovery holds a durable Executor failure that preceded journal authorization", async () => {
  using f = fixture();
  await f.conductor().tick();
  const { id } = f.store.createExecution({
    actor: "Executor",
    mode: "task",
    taskId: f.taskId,
    requestedBy: { kind: "host" },
  });
  f.store.startExecution(id);
  f.store.finishExecution(id, "failed", {
    code: "instruction-layer-unavailable",
  });
  await f.conductor().tick();
  assert.equal(f.stage().holdReason, "instruction-layer-unavailable");
  assert.deepEqual(f.calls, ["current-main", "initialize"]);
});

test("recovery reruns verification on the candidate when interrupted before authorization", async () => {
  using f = fixture();
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  const run = f.store.beginCheckRun({
    taskId: f.taskId,
    name: "verification",
    commit: candidate,
    digest: checkDigest,
    location: "verification-vm",
    mode: "gate",
    point: "before-ai-review",
  });
  interruptedActor(f, "verification");
  assert.equal(f.store.recoverInterruptedV2Executions(), 1);
  const restarted = f.conductor();
  await restarted.tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.stage().candidateCommit, candidate);
  assert.equal(f.stage().journalAttempt, 0);
  assert.equal(
    f.store.workflowRead((db) =>
      db
        .query<{ status: string }>("SELECT status FROM check_runs WHERE id = ?")
        .get(run),
    )?.status,
    "interrupted",
  );
  await restarted.tick();
  assert.equal(f.stage().stage, "ai-review");
  assert.deepEqual(f.calls, ["current-main", "initialize", "worker", "verify"]);
});

for (const review of ["pass", "revise"] as const) {
  test(`recovery advances stored verification ${review} and closes its CheckRun`, async () => {
    using f = fixture();
    const conductor = f.conductor();
    await conductor.tick();
    await conductor.tick();
    const runId = f.store.beginCheckRun({
      taskId: f.taskId,
      name: "verification",
      commit: candidate,
      digest: checkDigest,
      location: "verification-vm",
      mode: "gate",
      point: "before-ai-review",
    });
    const run = interruptedActor(f, "verification");
    f.journal().push(
      { kind: "verification.authorized", ...pin, at },
      { kind: "verification.finished", run, digest, review, at },
    );
    assert.equal(f.store.recoverInterruptedV2Executions(), 1);
    await f.conductor().tick();
    assert.equal(
      f.stage().stage,
      review === "pass" ? "ai-review" : "implement",
    );
    assert.ok(!f.calls.includes("verify"));
    assert.equal(
      f.store.workflowRead(
        (db) =>
          db
            .query<{ status: string }>(
              "SELECT status FROM check_runs WHERE id = ?",
            )
            .get(runId)?.status,
      ),
      review === "pass" ? "passed" : "failed",
    );
  });

  test(`recovery advances stored AI review ${review} without another Reviewer`, async () => {
    using f = fixture();
    const conductor = f.conductor();
    for (let i = 0; i < 3; i++) await conductor.tick();
    const run = interruptedActor(f, "review");
    f.journal().push(
      { kind: "review.authorized", ...pin, at },
      { kind: "review.submitted", run, digest, review, at },
    );
    assert.equal(f.store.recoverInterruptedV2Executions(), 1);
    await f.conductor().tick();
    assert.equal(
      f.stage().stage,
      review === "pass" ? "human-review" : "implement",
    );
    assert.ok(!f.calls.includes("review"));
  });
}

for (const [ticks, tail] of [
  [1, { kind: "requested", base, target: randomUUID() }],
  [1, { kind: "candidate.authorized", run: randomUUID(), digest }],
  [1, { kind: "environment.resolve-authorized", run: randomUUID(), digest }],
  [2, { kind: "verification.authorized", ...pin }],
  [3, { kind: "review.authorized", ...pin }],
  [3, { kind: "review.noted", run: randomUUID(), notes: digest }],
] as const) {
  test(`recovery starts a new journal after an uncertain ${tail.kind}`, async () => {
    using f = fixture();
    const conductor = f.conductor();
    for (let i = 0; i < ticks; i++) await conductor.tick();
    f.journal().push({ ...tail, at });
    const count = f.calls.length;
    const resumed = f.conductor();
    await resumed.tick();
    const state = f.stage();
    assert.equal(state.stage, "implement");
    assert.equal(state.baseMainCommit, base);
    assert.equal(state.journalAttempt, 1);
    assert.equal(state.roundTrips, 0);
    assert.equal(f.calls.length, count);
    await resumed.tick();
    assert.equal(f.stage().stage, "check");
    assert.equal(f.calls.at(-1), "worker");
  });
}

test("D20 restart keeps a genuine recorded Reviewer concern", async () => {
  using f = fixture();
  const conductor = f.conductor();
  for (let i = 0; i < 3; i++) await conductor.tick();
  const run = interruptedActor(f, "review");
  f.journal().push(
    { kind: "review.authorized", ...pin, at },
    { kind: "review.submitted", run, digest, review: "concern", at },
  );
  assert.equal(f.store.recoverInterruptedV2Executions(), 1);
  await f.conductor().tick();
  assert.equal(f.stage().stage, "ai-review");
  assert.equal(f.stage().holdReason, "review-concern");
  assert.ok(!f.calls.includes("review"));
});

test("a persistent Task error holds only that Task and leaves another Goal runnable", async () => {
  using f = fixture();
  const { store } = f;
  const first = store.getGoal(f.goalId)!;
  const proposal = store.proposeGoal(
    { ...first.content, title: "Second Goal" },
    { kind: "operator" },
  );
  const { goalId } = store.decide(proposal.id, {
    decision: "approve",
    answerer: { kind: "human" },
    digest: proposal.digest,
  });
  const second = store.listTasks(goalId!)[0]!;
  store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "implement",
    baseMainCommit: base,
    reason: "test-missing-branch",
  });
  const conductor = f.conductor();
  assert.equal(await conductor.tick(), true);
  assert.equal(f.stage().holdReason, "conductor-error");
  assert.equal(f.stageEvents().at(-1)?.reason, "missing-v2-base");
  assert.equal(store.v2Task(second.id)?.stage, "implement");

  store.resumeV2Task(f.taskId, f.stage().revision, "operator-ui");
  assert.equal(await conductor.tick(), true);
  assert.equal(f.stage().holdReason, "conductor-error");
  assert.equal(store.v2Task(second.id)?.stage, "check");
  assert.deepEqual(f.errors, [
    { taskId: f.taskId, code: "missing-v2-base" },
    { taskId: f.taskId, code: "missing-v2-base" },
  ]);
});

test("a Task review over the VM budget is held and another Goal's Executor starts", async () => {
  let reviewerOverBudget = false;
  using f = fixture({
    profile: "bun",
    onSlotRequest(profile, failOnConfigError) {
      if (reviewerOverBudget && profile === "base" && failOnConfigError)
        throw new ConfigError(
          "vmJobs.memoryMiB",
          "The Reviewer profile exceeds the shared budget.",
          "Choose an eligible profile.",
        );
    },
  });
  const conductor = f.conductor();
  for (let stage = 0; stage < 3; stage++) await conductor.tick();
  assert.equal(f.stage().stage, "ai-review");

  const goal = f.store.getGoal(f.goalId)!;
  const proposal = f.store.proposeGoal(
    { ...goal.content, title: "Second Goal" },
    { kind: "operator" },
  );
  const { goalId } = f.store.decide(proposal.id, {
    decision: "approve",
    answerer: { kind: "human" },
    digest: proposal.digest,
  });
  const second = f.store.listTasks(goalId!)[0]!;
  reviewerOverBudget = true;

  assert.equal(await conductor.tick(), true);
  assert.equal(f.stage().holdReason, "config-invalid");
  assert.equal(f.stageEvents().at(-1)?.reason, "config-invalid");
  assert.deepEqual(f.errors, [{ taskId: f.taskId, code: "config-invalid" }]);
  assert.equal(f.store.v2Task(second.id)?.stage, "implement");
  assert.equal(await conductor.tick(), true);
  assert.equal(f.store.v2Task(second.id)?.stage, "check");
  assert.ok(!f.calls.includes("review"));
});

test("a mismatched journal candidate holds the pinned check without verifying", async () => {
  using f = fixture();
  await f.conductor().tick();
  await f.conductor().tick();
  f.journal().push({ kind: "candidate.created", candidate: base, digest, at });
  await f.conductor().tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.stage().candidateCommit, candidate);
  assert.equal(f.stage().holdReason, "conductor-error");
  assert.deepEqual(f.errors, [
    { taskId: f.taskId, code: "candidate-mismatch" },
  ]);
  assert.ok(!f.calls.includes("verify"));
});

test("an integration journal write failure propagates through the v2 actor", async () => {
  using f = fixture({
    workerError: new IntegrationJournalWriteError(
      new Error("injected journal write failure"),
    ),
  });
  await f.conductor().tick();
  await assert.rejects(f.conductor().tick(), { code: "journal-write-failed" });
  assert.equal(f.stage().stage, "implement");
  assert.equal(f.stage().holdReason, null);
  assert.deepEqual(f.errors, [
    { taskId: f.taskId, code: "journal-write-failed" },
  ]);
});

test("Conductor still rejects ticks after a stage audit failure quarantines the store", async () => {
  using f = fixture();
  const conductor = f.conductor();
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER reject_stage_start BEFORE INSERT ON events
    WHEN NEW.kind = 'task.stage-started'
    BEGIN SELECT RAISE(ABORT, 'injected stage audit failure'); END;
  `),
  );
  await assert.rejects(conductor.tick(), { code: "write-failed" });
  f.store.workflowRead((db) => db.exec("DROP TRIGGER reject_stage_start"));
  await assert.rejects(conductor.tick(), { code: "write-failed" });
  assert.equal(f.stage().stage, "plan");
  assert.equal(f.stage().holdReason, null);
});

test("a failed conductor-error audit rolls back the hold and blocks subsequent work", async () => {
  using f = fixture();
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "implement",
    baseMainCommit: base,
    reason: "test-missing-branch",
  });
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER reject_error_hold BEFORE INSERT ON events
    WHEN json_extract(NEW.data, '$.hold') = 'conductor-error'
    BEGIN SELECT RAISE(ABORT, 'injected hold audit failure'); END;
  `),
  );
  await assert.rejects(f.conductor().tick(), { code: "write-failed" });
  assert.equal(f.stage().holdReason, null);
});

for (const { stage, hold, ticks, action, after } of [
  {
    stage: "implement",
    hold: "path-violation",
    ticks: 2,
    action: "worker",
    after: "check",
  },
  {
    stage: "check",
    hold: "stage-retry-limit",
    ticks: 5,
    action: "verify",
    after: "ai-review",
  },
  {
    stage: "ai-review",
    hold: "review-concern",
    ticks: 4,
    action: "review",
    after: "human-review",
  },
] as const) {
  test(`operator resume reruns ${stage} in a new journal`, async () => {
    const options: Options = {
      ...(stage === "implement" && {
        changes: [{ path: ".github/workflows/test.yml", newMode: "100644" }],
      }),
      ...(stage === "check" && { check: "infra" }),
      ...(stage === "ai-review" && { review: "concern" }),
    };
    using f = fixture(options);
    for (let i = 0; i < ticks; i++) await f.conductor().tick();
    assert.equal(f.stage().holdReason, hold);
    assert.equal(f.stage().stage, stage);
    const priorCalls = stage === "check" ? 3 : 1;
    assert.equal(f.calls.filter((call) => call === action).length, priorCalls);
    const before = f.stage();
    const resumed = f.store.resumeV2Task(
      f.taskId,
      before.revision,
      "operator-ui",
    )!;
    assert.equal(resumed.journalAttempt, before.journalAttempt + 1);
    assert.equal(resumed.candidateCommit, before.candidateCommit);
    assert.equal(resumed.candidateDigest, before.candidateDigest);
    assert.equal(resumed.holdReason, null);
    delete options.changes;
    delete options.check;
    delete options.review;
    await f.conductor().tick();
    assert.equal(f.stage().stage, after);
    assert.equal(
      f.calls.filter((call) => call === action).length,
      priorCalls + 1,
    );
    assert.equal(f.stage().candidateCommit, candidate);
  });
}

test("two consecutive interrupted attempts hold the Task without consuming round trips", async () => {
  using f = fixture();
  await f.conductor().tick();
  const interruption = { kind: "requested", base, target: digest, at } as const;
  f.journal().push(interruption);
  await f.conductor().tick();
  assert.equal(f.stage().journalAttempt, 1);
  f.journal(1).push(interruption);
  await f.conductor().tick();
  assert.equal(f.stage().holdReason, "interrupted-limit");
  assert.equal(f.stage().roundTrips, 0);
  assert.equal(f.stage().journalAttempt, 1);
  assert.equal(await f.conductor().tick(), false);
  assert.ok(!f.calls.includes("worker"));
});

test("an intervening retry record keeps the implementation interruption limit", async () => {
  using f = fixture();
  await f.conductor().tick();
  const interruption = { kind: "requested", base, target: digest, at } as const;
  f.journal().push(interruption);
  await f.conductor().tick();
  const state = f.stage();
  assert.equal(state.journalAttempt, 1);
  assert.ok(
    f.store.transitionV2Task(f.taskId, state.revision, {
      stage: state.stage,
      reason: "executor-vm-not-started",
    }),
  );
  f.journal(1).push(interruption);
  await f.conductor().tick();
  assert.equal(f.stage().holdReason, "interrupted-limit");
  assert.equal(f.stage().journalAttempt, 1);
});

test("operator resume resets the implementation interruption allowance", async () => {
  using f = fixture();
  const conductor = f.conductor();
  await conductor.tick();
  const interruption = { kind: "requested", base, target: digest, at } as const;
  for (const attempt of [0, 1]) {
    f.journal(attempt).push(interruption);
    await conductor.tick();
  }
  const held = f.stage();
  assert.equal(held.holdReason, "interrupted-limit");
  const resumed = f.store.resumeV2Task(f.taskId, held.revision, "operator-ui")!;
  assert.equal(f.stageEvents().at(-1)?.reason, "operator-resume");
  f.journal(resumed.journalAttempt).push(interruption);
  await conductor.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "implement",
    holdReason: null,
    journalAttempt: resumed.journalAttempt + 1,
  });
});

test("two consecutive Check interruptions reach the interruption limit on the pinned candidate", async () => {
  using f = fixture();
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  for (const holdReason of [null, "interrupted-limit"]) {
    interruptedActor(f, "verification");
    assert.equal(f.store.recoverInterruptedV2Executions(), 1);
    await f.conductor().tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "check",
      candidateCommit: candidate,
      holdReason,
    });
  }
  assert.ok(!f.calls.includes("verify"));
});

async function interruptPinnedStage(
  f: ReturnType<typeof fixture>,
  conductor: ReturnType<ReturnType<typeof fixture>["conductor"]>,
  mode: "verification" | "review",
) {
  const run = interruptedActor(f, mode);
  f.store.finishExecution(run, "failed", {
    code: "interrupted",
    stoppedByConductor: true,
  });
  await conductor.tick();
}

for (const [stage, mode, ticks] of [
  ["check", "verification", 2],
  ["ai-review", "review", 3],
] as const) {
  for (const reason of [
    "executor-vm-not-started",
    "executor-prompt-changed",
    undefined,
  ] as const) {
    test(`${stage} reaches the interruption limit across ${reason ?? "a record without a reason"}`, async () => {
      using f = fixture();
      const conductor = f.conductor();
      for (let i = 0; i < ticks; i++) await conductor.tick();
      await interruptPinnedStage(f, conductor, mode);
      const first = f.stage();
      assert.partialDeepStrictEqual(first, {
        stage,
        candidateCommit: candidate,
        holdReason: null,
        journalAttempt: 1,
      });
      assert.equal(f.stageEvents().at(-1)?.reason, "interrupted");
      if (reason === undefined) {
        recordSameStageEvent(f, reason, first.revision, stage);
      } else {
        assert.ok(
          f.store.transitionV2Task(f.taskId, first.revision, { stage, reason }),
        );
      }
      await interruptPinnedStage(f, conductor, mode);
      assert.partialDeepStrictEqual(f.stage(), {
        stage,
        candidateCommit: candidate,
        holdReason: "interrupted-limit",
        journalAttempt: 1,
        roundTrips: first.roundTrips,
      });
    });
  }
}

test("a Check interruption leaves a retry for the next candidate", async () => {
  const next = { ...pin, candidate: "e".repeat(40) };
  using f = fixture({ check: "revise", revisionPin: () => next });
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  await interruptPinnedStage(f, conductor, "verification");
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "check",
    candidateCommit: candidate,
    holdReason: null,
  });

  await conductor.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "implement",
    holdReason: null,
    roundTrips: 1,
  });
  assert.partialDeepStrictEqual(f.stageEvents().at(-1), {
    from: "check",
    to: "implement",
  });
  await conductor.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "check",
    candidateCommit: next.candidate,
    holdReason: null,
  });
  assert.partialDeepStrictEqual(f.stageEvents().at(-1), {
    from: "implement",
    to: "check",
  });
  const before = f.stage();
  await interruptPinnedStage(f, conductor, "verification");
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "check",
    candidateCommit: next.candidate,
    holdReason: null,
    journalAttempt: before.journalAttempt + 1,
    roundTrips: before.roundTrips,
  });
});

function recordSameStageEvent(
  f: ReturnType<typeof fixture>,
  reason: string | undefined,
  revision: unknown,
  stage: Stage = "implement",
) {
  f.store.workflowRead((db) =>
    db
      .query(
        `INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
         VALUES (?, ?, 'task.stage-changed', 'task', ?, ?)`,
      )
      .run(
        randomUUID(),
        at,
        f.taskId,
        JSON.stringify({
          from: stage,
          to: stage,
          reason,
          revision,
        }),
      ),
  );
}

for (const [offset, boundary] of [
  [0, "before"],
  [1, "at"],
] as const) {
  test(`an interruption ${boundary} the implementation round start does not use its allowance`, async () => {
    using f = fixture();
    const conductor = f.conductor();
    await conductor.tick();
    const state = f.stage();
    const round = f.store.transitionV2Task(f.taskId, state.revision, {
      stage: "implement",
      reason: "candidate-rejected",
    })!;
    assert.equal(round.revision, state.revision + 1);
    recordSameStageEvent(f, "interrupted", state.revision + offset);
    f.journal(round.journalAttempt).push({
      kind: "requested",
      base,
      target: digest,
      at,
    });
    await conductor.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "implement",
      holdReason: null,
      journalAttempt: round.journalAttempt + 1,
    });
  });
}

test("a fractional implementation round start does not reset the interruption allowance", async () => {
  using f = fixture();
  const conductor = f.conductor();
  await conductor.tick();
  const interruption = { kind: "requested", base, target: digest, at } as const;
  f.journal().push(interruption);
  await conductor.tick();
  const first = f.stage();
  assert.equal(first.journalAttempt, 1);
  recordSameStageEvent(f, "candidate-rejected", first.revision + 0.5);
  f.journal(1).push(interruption);
  await conductor.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "implement",
    holdReason: "interrupted-limit",
    journalAttempt: first.journalAttempt,
  });
});

test("an invalid round start does not load checkpoints or Check feedback from an earlier round", async () => {
  using f = fixture();
  await f.conductor().tick();
  const earlier = f.stage();
  f.store.workflowWrite((db, audit) => {
    saveExecutorCheckpoint(db, audit, earlier, candidate, null);
    saveV2CheckEvidence(db, f.taskId, earlier.revision, "feedback", {
      notes: "Earlier Check feedback",
    });
  });
  const current = f.store.transitionV2Task(f.taskId, earlier.revision, {
    stage: "implement",
    reason: "executor-prompt-changed",
  })!;
  const evidence = () =>
    f.store.workflowRead((db) => ({
      checkpoint: v2ExecutorCheckpoint(db, current)?.commit,
      feedback: v2CheckFeedback(db, current)?.notes,
    }));
  assert.deepEqual(evidence(), {
    checkpoint: candidate,
    feedback: "Earlier Check feedback",
  });
  for (const revision of ["invalid", earlier.revision + 0.5]) {
    recordSameStageEvent(f, "candidate-rejected", revision);
    assert.deepEqual(
      evidence(),
      { checkpoint: undefined, feedback: undefined },
      JSON.stringify(revision),
    );
  }
});

test("an invalid round start does not load reject-checks feedback from an earlier round", async () => {
  using f = fixture();
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  const rejected = f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "implement",
    reason: "reject-checks",
  })!;
  const feedback = () =>
    f.store.workflowRead((db) => v2CheckFeedback(db, rejected));
  assert.equal(feedback()?.revision, rejected.revision);
  recordSameStageEvent(f, "candidate-rejected", rejected.revision + 0.5);
  assert.equal(feedback(), undefined);
});

for (const revision of [null, "invalid", 0.5]) {
  test(`an interrupted record with revision ${JSON.stringify(revision)} uses the implementation allowance across a round start and operator resume`, async () => {
    using f = fixture();
    const conductor = f.conductor();
    recordSameStageEvent(f, "interrupted", revision);
    await conductor.tick();
    const interruption = {
      kind: "requested",
      base,
      target: digest,
      at,
    } as const;
    f.journal().push(interruption);
    await conductor.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "implement",
      holdReason: "interrupted-limit",
      journalAttempt: 0,
      roundTrips: 0,
    });
    const resumed = f.store.resumeV2Task(
      f.taskId,
      f.stage().revision,
      "operator-ui",
    )!;
    assert.partialDeepStrictEqual(f.stageEvents().at(-1), {
      reason: "operator-resume",
      revision: resumed.revision,
    });
    f.journal(resumed.journalAttempt).push(interruption);
    await conductor.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "implement",
      holdReason: "interrupted-limit",
      journalAttempt: resumed.journalAttempt,
      roundTrips: 0,
    });
  });
}

for (const [reason, revision] of [
  ["operator-resume", "999"],
  ["environment-resolution-resumed", "999"],
  ["operator-resume", 999.5],
] as const) {
  test(`an invalid ${reason} revision ${JSON.stringify(revision)} leaves later integer interruptions countable`, async () => {
    using f = fixture();
    const conductor = f.conductor();
    await conductor.tick();
    recordSameStageEvent(f, reason, revision);
    const interruption = {
      kind: "requested",
      base,
      target: digest,
      at,
    } as const;
    f.journal().push(interruption);
    await conductor.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      holdReason: null,
      journalAttempt: 1,
    });
    f.journal(1).push(interruption);
    await conductor.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      holdReason: "interrupted-limit",
      journalAttempt: 1,
    });
  });
}

for (const latest of [
  "interrupted",
  "executor-prompt-changed",
  "executor-vm-not-started",
  "environment-resolution-resumed",
] as const) {
  test(`resolution recovery uses the pinned candidate after ${latest}`, async () => {
    using f = fixture({ resolve: true });
    await f.conductor().tick();
    const state = f.stage();
    assert.ok(
      f.store.transitionV2Task(f.taskId, state.revision, {
        stage: "implement",
        reason: "environment-resolution-resumed",
        journalAttempt: state.journalAttempt + 1,
        candidateCommit: candidate,
        candidateDigest: digest,
      }),
    );
    if (latest !== "environment-resolution-resumed") {
      assert.ok(
        f.store.transitionV2Task(f.taskId, f.stage().revision, {
          stage: "implement",
          reason: latest,
        }),
      );
    }
    await f.conductor().tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "check",
      candidateCommit: candidate,
      holdReason: null,
    });
    assert.equal(f.calls.filter((call) => call === "resolve").length, 1);
    assert.ok(!f.calls.includes("worker"));
  });
}

test("resolution recovery ignores earlier Check feedback after a stage retry", async () => {
  using f = fixture({ resolve: true });
  const conductor = f.conductor();
  await conductor.tick();
  const resumed = f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "implement",
    reason: "environment-resolution-resumed",
    candidateCommit: candidate,
    candidateDigest: digest,
  })!;
  f.store.workflowWrite((db) =>
    saveV2CheckEvidence(db, f.taskId, resumed.revision, "feedback", {
      candidate,
      digest,
      notes: "Earlier Check feedback",
    }),
  );
  const retry = f.store.transitionV2Task(f.taskId, resumed.revision, {
    stage: "implement",
    reason: "executor-vm-not-started",
  })!;
  assert.equal(
    f.store.workflowRead((db) => v2CheckFeedback(db, retry))?.notes,
    "Earlier Check feedback",
  );
  f.journal(retry.journalAttempt).push({
    kind: "candidate.created",
    candidate,
    digest,
    resolved: true,
    at,
  });
  await conductor.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "check",
    candidateCommit: candidate,
    holdReason: null,
  });
  assert.deepEqual(f.feedback, []);
  assert.ok(!f.calls.includes("revise"));
});

test("recovery pins a completed resolve without running it again", async () => {
  using f = fixture({ resolve: true, stopAfterResolve: true });
  await f.conductor().tick();
  await f.conductor().tick();
  assert.equal(f.stage().stage, "implement");
  assert.equal(f.calls.filter((call) => call === "resolve").length, 1);

  f.resumeScheduling();
  await f.conductor().tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.calls.filter((call) => call === "resolve").length, 1);
  assert.equal(f.calls.filter((call) => call === "worker").length, 1);
});

test("one VM slot still holds a second interruption after saving a Bun autoBuild candidate as interrupted-limit", async () => {
  using f = fixture({ profile: "bun", resolve: true });
  const conductor = f.conductor();
  await conductor.tick();
  const requested = { kind: "requested", base, target: digest, at } as const;
  f.journal().push(requested);
  interruptedActor(f, "task");
  assert.equal(f.store.recoverInterruptedV2Executions(), 1);
  await conductor.tick();

  f.journal(1).push(requested, {
    kind: "candidate.created",
    candidate,
    digest,
    at,
  });
  interruptedActor(f, "task");
  assert.equal(f.store.recoverInterruptedV2Executions(), 1);
  await conductor.tick();
  assert.equal(f.stage().holdReason, "interrupted-limit");
  assert.ok(!f.calls.includes("resolve"));
});

test("split Executor waits do not use the interruption limit, while an admitted VM does", async () => {
  const options: Options = {
    profile: "bun",
    splitExecutorVmJobs: true,
    noSlot: true,
  };
  using f = fixture(options);
  let conductor = f.conductor();
  await conductor.tick();
  for (let index = 0; index < 2; index++) {
    assert.equal(await conductor.tick(), false);
    assert.equal(conductor.hasWaitingExecutorVm, true);
    if (index === 0) {
      // Workplace restarted before it could close the waiting execution.
      assert.equal(f.store.recoverInterruptedV2Executions(), 1);
    }
    await conductor.stop();
    conductor = f.conductor();
    assert.equal(await conductor.tick(), true);
    assert.equal(f.stage().holdReason, null);
    assert.equal(f.stageEvents().at(-1)?.reason, "executor-vm-not-started");
  }

  for (let index = 0; index < 2; index++) {
    const state = f.stage();
    assert.ok(f.store.beginV2Stage(f.taskId, state.revision, true));
    const run = interruptedActor(f, "task");
    assert.ok(
      f.store.authorizeV2ExecutorVm(f.taskId, state.revision, "worker", run),
    );
    f.journal(state.journalAttempt).push({
      kind: "requested",
      base,
      target: digest,
      at,
    });
    assert.equal(f.store.recoverInterruptedV2Executions(), 1);
    assert.equal(await conductor.tick(), true);
    assert.equal(
      f.stage().holdReason,
      index === 0 ? null : "interrupted-limit",
    );
  }
  assert.equal(f.calls.includes("worker"), false);
});

test("two Workplace drains at the Worker slot keep the Executor interruption allowance", async () => {
  let open = true;
  let workerSlot = false;
  const options: Options = {
    profile: "bun",
    splitExecutorVmJobs: true,
    executorMayProvision: true,
    canStartWork: () => open,
    onSlotRequest(profile) {
      options.noSlot = profile === "bun" && !workerSlot;
    },
  };
  using f = fixture(options);
  const conductor = f.conductor();
  await conductor.tick();
  for (let count = 1; count <= 2; count++) {
    await conductor.tick();
    assert.equal(conductor.hasWaitingExecutorVm, true);
    assert.equal(
      f.calls.filter((call) => call === "provisioner").length,
      count,
    );
    open = false;
    await conductor.tick();
    assert.equal(conductor.hasWaitingExecutorVm, false);
    assert.equal(f.slotHeld(), false);
    assert.equal(f.stage().holdReason, null);
    assert.partialDeepStrictEqual(f.store.recentTaskExecutions(f.taskId)[0], {
      status: "cancelled",
      result: { code: "workplace-drain-active" },
    });
    open = true;
    await conductor.tick();
    assert.equal(f.stage().stage, "implement");
    assert.equal(f.stage().holdReason, null);
  }
  workerSlot = true;
  await conductor.tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.stage().roundTrips, 0);
  assert.equal(
    f.stageEvents().filter(({ reason }) => reason === "interrupted").length,
    0,
  );
});

for (const blocker of ["host check", "Goal dependency"] as const) {
  test(`a ${blocker} interrupts a split Executor wait without consuming the limit`, async () => {
    using f = fixture({
      profile: "bun",
      splitExecutorVmJobs: true,
      noSlot: true,
    });
    const conductor = f.conductor();
    await conductor.tick();
    await conductor.tick();
    assert.equal(conductor.hasWaitingExecutorVm, true);

    const original = f.store.getGoal(f.goalId)!;
    const proposal = f.store.proposeGoal(
      { ...original.content, title: `Fixture ${blocker}` },
      { kind: "operator" },
    );
    const { goalId } = f.store.decide(proposal.id, {
      decision: "approve",
      answerer: { kind: "human" },
      digest: proposal.digest,
    });
    assert.ok(goalId);
    f.store.workflowWrite((db) => {
      if (blocker === "host check") {
        const [other] = f.store.listTasks(goalId);
        db.query(
          `INSERT INTO host_check_runs
           (proposal_id, task_id, retries, status, check_name, pid)
           VALUES (?, ?, 0, 'interrupted', 'fixture', ?)`,
        ).run(proposal.id, other!.id, process.pid);
      } else {
        db.query(
          "UPDATE goals SET content_json = json_set(content_json, '$.dependsOn', json_array(?)) WHERE id = ?",
        ).run(goalId, f.goalId);
      }
    });
    await conductor.tick();
    assert.equal(conductor.hasWaitingExecutorVm, false);
    assert.equal(f.store.recentTaskExecutions(f.taskId)[0]?.status, "failed");
    if (blocker === "host check")
      f.store.clearInterruptedHostCheck(proposal.id, "operator-ui");
    else f.store.releaseGoalDependency(f.goalId, goalId);

    assert.equal(await conductor.tick(), true);
    assert.equal(f.stage().holdReason, null);
    assert.equal(f.stageEvents().at(-1)?.reason, "executor-vm-not-started");
    assert.ok(!f.calls.includes("worker"));
  });
}

for (const kind of ["task.vm-phase-authorized", "conductor.vm-slot-acquired"]) {
  test(`a resumed Executor wait requires the ${kind} audit`, async () => {
    const options: Options = {
      profile: "bun",
      splitExecutorVmJobs: true,
      noSlot: true,
    };
    using f = fixture(options);
    const conductor = f.conductor();
    await conductor.tick();
    await conductor.tick();
    assert.equal(conductor.hasWaitingExecutorVm, true);
    f.store.workflowRead((db) =>
      db.exec(`
    CREATE TRIGGER reject_vm_authorization BEFORE INSERT ON events
    WHEN NEW.kind = '${kind}'
    BEGIN SELECT RAISE(ABORT, 'injected admission audit failure'); END;
  `),
    );
    options.noSlot = false;
    await assert.rejects(conductor.tick(), { code: "write-failed" });
    assert.equal(conductor.hasWaitingExecutorVm, false);
    assert.equal(f.slotHeld(), false);
    assert.ok(!f.calls.includes("worker"));
  });
}

test("a split Executor waiting for a slot lets another Goal plan", async () => {
  const options: Options = {
    profile: "bun",
    splitExecutorVmJobs: true,
    noSlot: true,
  };
  using f = fixture(options);
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  assert.equal(conductor.hasWaitingExecutorVm, true);

  const first = f.store.getGoal(f.goalId)!;
  const proposal = f.store.proposeGoal(
    { ...first.content, title: "Second Goal while the VM is busy" },
    { kind: "operator" },
  );
  const { goalId } = f.store.decide(proposal.id, {
    decision: "approve",
    answerer: { kind: "human" },
    digest: proposal.digest,
  });
  const second = f.store.listTasks(goalId!)[0]!;
  assert.equal(await conductor.tick(), true);
  assert.equal(f.store.v2Task(second.id)?.stage, "implement");
  assert.equal(conductor.hasWaitingExecutorVm, true);
  assert.ok(!f.calls.includes("worker"));

  options.noSlot = false;
  await conductor.tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(conductor.hasWaitingExecutorVm, false);
});

function approveAnotherGoal(f: ReturnType<typeof fixture>, title: string) {
  const goal = f.store.getGoal(f.goalId)!;
  const proposal = f.store.proposeGoal(
    { ...goal.content, title },
    { kind: "operator" },
  );
  const { goalId } = f.store.decide(proposal.id, {
    decision: "approve",
    answerer: { kind: "human" },
    digest: proposal.digest,
  });
  assert.ok(goalId);
  return goalId;
}

test("D20 tickAndWait keeps one Check execution while the VM slot is busy", async () => {
  let now = Date.now();
  const options: Options = { clock: () => now };
  using f = fixture(options);
  const conductor = f.conductor(undefined, undefined, true);
  await conductor.tickAndWait();
  await conductor.tickAndWait();
  assert.equal(f.stage().stage, "check");
  const audit = () =>
    f.store
      .listEvents({ subjectId: f.taskId, limit: 60 })
      .filter(({ kind }) => kind.startsWith("conductor."));
  const before = audit();
  options.noSlot = true;
  try {
    assert.equal(await conductor.tickAndWait(), false);
    const [waiting] = conductor.executions;
    assert.equal(waiting?.status, "waiting-for-slot");
    const parked = audit();
    assert.deepEqual(
      parked.slice(0, parked.length - before.length).map(({ kind }) => kind),
      [
        "conductor.vm-slot-waiting",
        "conductor.effect-authorized",
        "conductor.execution-started",
      ],
    );
    assert.partialDeepStrictEqual(parked[0]?.data, {
      executionId: waiting!.executionId,
      reason: "pool-unavailable",
      snapshot: { kind: "exclusive", slotLimit: 1 },
    });
    for (let poll = 0; poll < 3; poll++) {
      now += 100;
      assert.equal(await conductor.tickAndWait(), false);
      assert.deepEqual(conductor.executions, [waiting]);
      assert.deepEqual(audit(), parked);
    }
    assert.equal(f.calls.includes("verify"), false);
    options.noSlot = false;
    assert.equal(await conductor.tickAndWait(), true);
    assert.equal(f.stage().stage, "ai-review");
    assert.equal(conductor.hasWaitingVm, false);
    assert.partialDeepStrictEqual(
      audit().find(({ kind }) => kind === "conductor.vm-slot-acquired")?.data,
      {
        executionId: waiting!.executionId,
        waitId: (parked[0]!.data as { waitId: string }).waitId,
        waitedMs: 300,
        overtakes: 0,
      },
    );
    assert.partialDeepStrictEqual(audit()[0]?.data, {
      executionId: waiting!.executionId,
      outcome: "succeeded",
    });
  } finally {
    await conductor.stop();
  }
});

test("D16 a VM wait records each reason once across repeated polls", async () => {
  const opening = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<void>();
  const resource = { budget: null, used: null, requested: null };
  let now = Date.now();
  let queuedExclusive = false;
  let admissionBusy = false;
  let poolPolls = 0;
  using f = fixture({
    registerInitialTask: true,
    vmSlots: 2,
    clock: () => now,
    async onOpen() {
      if (f.store.requireConductorExecution().subjectId === f.taskId) {
        opening.resolve();
        await prepared.promise;
      }
    },
    hasExclusiveVmWait: () => queuedExclusive,
    vmJobs: {
      poll: (run) => run(),
      conductor: () => {
        poolPolls++;
        f.store.requireConductorExecution().vmJobObservation = {
          waitReason: admissionBusy ? "admission-busy" : "cpu-budget",
          snapshot: {
            kind: "shared",
            slotsUsed: 1,
            slotLimit: 2,
            cpus: resource,
            memoryMiB: resource,
          },
        };
        return undefined;
      },
      executor: () => assert.fail("unexpected split Executor"),
      cancelExecutorWait: () => {},
    },
  });
  pinFixtureExecutor(f, f.taskId);
  const goal = registerFixtureGoal(f, "VM wait behind preparation");
  const later = registerFixtureTask(f, goal, "Later Task");
  pinFixtureExecutor(f, later);
  const conductor = f.conductor(undefined, undefined, true);
  try {
    assert.equal(await conductor.tick(), true);
    const [earlier] = conductor.executions;
    assert.equal(earlier?.taskId, f.taskId);
    await Promise.race([
      opening.promise,
      conductor.waitForCompletion(earlier!.executionId).then(() => {
        assert.fail("the earlier Executor did not start preparing");
      }),
    ]);
    assert.equal(await conductor.tickAndWait(), false);
    const waiting = conductor.executions.find(({ taskId }) => taskId === later);
    assert.equal(waiting?.status, "waiting-for-slot");
    for (let poll = 0; poll < 12; poll++) {
      now += 1_000;
      queuedExclusive = poll % 3 !== 2;
      admissionBusy = poll % 3 === 0;
      assert.equal(await conductor.tickAndWait(), false);
    }
    assert.equal(poolPolls, 8);
    const waits = f.store
      .listEvents({ subjectId: later, limit: 50 })
      .filter(({ kind }) => kind === "conductor.vm-slot-waiting")
      .reverse();
    assert.deepEqual(
      waits.map(({ data }) => (data as { reason: string }).reason),
      ["earlier-preparation", "admission-busy", "cpu-budget"],
    );
    const waitId = (waits[0]!.data as { waitId: string }).waitId;
    assert.ok(waitId);
    for (const { data } of waits)
      assert.partialDeepStrictEqual(data, {
        waitId,
        executionId: waiting!.executionId,
      });
  } finally {
    prepared.resolve();
    await conductor.stop();
  }
});

test("D16 stopping closes a parked VM wait once", async () => {
  using f = fixture({ noSlot: true });
  const conductor = f.conductor(undefined, undefined, true);
  await conductor.tickAndWait();
  await conductor.tickAndWait();
  assert.equal(conductor.hasWaitingVm, true);
  const [wait] = recoveryEvents(f, "conductor.vm-slot-waiting");
  assert.ok(wait);
  await conductor.stop();
  await conductor.stop();
  const exits = recoveryEvents(f, "conductor.vm-slot-wait-ended");
  assert.equal(exits.length, 1);
  assert.partialDeepStrictEqual(exits[0], {
    executionId: wait.executionId,
    waitId: wait.waitId,
    outcome: "stopped",
  });
  assert.deepEqual(recoveryEvents(f, "conductor.vm-slot-acquired"), []);
});

for (const failed of [false, true]) {
  test(`D20 releases the host turn when ${failed ? "work throws" : "settlement returns false"}`, async (t) => {
    using vmState = mkdtempDisposableSync(
      join(realpathSync(tmpdir()), "conductor-turn-cleanup-"),
    );
    const env = configEnv(vmState.path);
    writePrivateConfig(userConfigPath(env), configRoot(env), {
      version: 1,
      vmJobs: { slots: 2 },
    });
    const shared = { exclusive: false };
    const blocker = tryStartVmJob(env, shared);
    assert.ok(blocker);
    const waiter = createVmJobWaiter(env, () => ({ exclusive: true }));
    const failure = new HostAuditError("fixture");
    const options: Options = {};
    let owner: string | undefined;
    options.cancelVmWait = (id) => {
      if (id === owner) waiter.cancel();
    };
    using f = fixture(options);
    const conductor = f.conductor(undefined, undefined, true);
    try {
      await conductor.tickAndWait();
      await conductor.tickAndWait();
      assert.equal(f.stage().stage, "check");
      options.onSlotRequest = () => {
        owner = f.store.requireConductorExecution().id;
        assert.equal(waiter.tryStart(undefined), undefined);
        assert.ok(waiter.pending);
        if (failed) throw failure;
      };
      if (failed) {
        await assert.rejects(conductor.tickAndWait(), failure);
      } else {
        const settle = f.store.settleConductorExecution.bind(f.store);
        t.mock.method(
          f.store,
          "settleConductorExecution",
          (...args: Parameters<typeof settle>) => {
            // Simulate an already recorded completion while cleanup is still due.
            assert.ok(settle(...args));
            const duplicate = settle(...args);
            assert.equal(duplicate, false);
            return duplicate;
          },
        );
        await conductor.tickAndWait();
      }
      assert.ok(owner);
      const next = tryStartVmJob(env, shared);
      assert.ok(next, "the finished execution no longer blocks shared jobs");
      next();
    } finally {
      blocker();
      waiter.cancel();
      await conductor.stop();
    }
  });
}

test("D20 uses a finite order when a candidate has no eligibility timestamp", () => {
  using f = fixture();
  assert.ok(Number.isFinite(f.store.conductorReadyOrder(f.goalId).at));
  assert.ok(
    Number.isFinite(
      f.store.conductorReadyOrder(f.goalId, undefined, undefined, NaN).at,
    ),
  );
});

test("D20 a deferred split Executor keeps its ID through both waits", async () => {
  let priorExclusive = true;
  const options: Options = {
    splitExecutorVmJobs: true,
    deferExecutorVmForExclusiveTurn: () => priorExclusive,
    noSlot: true,
  };
  using f = fixture(options);
  const conductor = f.conductor(undefined, undefined, true);
  try {
    await conductor.tickAndWait();
    assert.equal(await conductor.tickAndWait(), false);
    const [waiting] = conductor.executions;
    assert.equal(waiting?.status, "waiting-for-slot");
    assert.equal(await conductor.tickAndWait(), false);
    assert.deepEqual(conductor.executions, [waiting]);
    assert.equal(f.slotRequests(), 0);
    priorExclusive = false;
    await conductor.tickAndWait();
    assert.equal(conductor.hasWaitingExecutorVm, true);
    assert.deepEqual(conductor.executions, [waiting]);
    options.noSlot = false;
    await conductor.tickAndWait();
    assert.equal(f.stage().stage, "check");
    assert.equal(conductor.hasWaitingVm, false);
  } finally {
    await conductor.stop();
  }
});

test("D20 tick returns while a Worker holds its lease and discards a late result", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const completions: ConductorCompletion[] = [];
  let workers = 0;
  using f = fixture({
    onCompletion: (completion) => completions.push(completion),
    workerObservation(_id, observed) {
      if (workers === 1)
        Object.assign(observed, {
          tokens: 525,
          usage: { input: 500, output: 25, cacheCreation: 0, cacheRead: 0 },
          invocationId: "fixture-worker-invocation",
          code: "credential-leak",
        });
    },
    runWorker: async () => {
      workers++;
      started.resolve();
      await release.promise;
    },
  });
  const conductor = f.conductor(undefined, undefined, true);
  await conductor.tickAndWait();
  await conductor.tick();
  await started.promise;
  const [work] = conductor.executions;
  const result = conductor.waitForCompletion(work!.executionId);
  let changed: ReturnType<typeof f.store.transitionV2Task>;
  try {
    assert.equal(work?.status, "running");
    assert.equal(work?.taskId, f.taskId);
    assert.equal(f.slotHeld(f.taskId), true);
    assert.equal(await conductor.tick(), false);
    assert.equal(workers, 1);
    changed = f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage: "implement",
      reason: "operator-resume",
    });
    assert.ok(changed);
  } finally {
    release.resolve();
    await result;
  }
  assert.equal(f.stage().revision, changed.revision);
  assert.equal(f.stage().candidateCommit, null);
  assert.partialDeepStrictEqual(f.store.taskUsage(f.taskId), {
    tokens: 525,
    overBudget: true,
    usage: { input: 500, output: 25 },
  });
  assert.partialDeepStrictEqual(f.store.recentTaskExecutions(f.taskId)[0], {
    status: "cancelled",
    result: {
      code: "stale-task-stage",
      invocationId: "fixture-worker-invocation",
    },
  });
  assert.equal(
    f.store
      .listEvents({ subjectId: f.taskId, limit: 60 })
      .filter(({ kind }) => kind === "task.budget-exceeded").length,
    1,
  );
  assert.deepEqual(completions.at(-1), {
    executionId: work!.executionId,
    outcome: "discarded",
    reason: "task-version-changed",
  });
  assert.partialDeepStrictEqual(
    f.store
      .listEvents({ subjectId: f.taskId, limit: 60 })
      .find(({ kind }) => kind === "conductor.execution-finished")?.data,
    { boundaryReason: "credential-leak" },
  );
  assert.equal(f.slotHeld(f.taskId), false);
  await conductor.tickAndWait();
  assert.equal(f.stage().journalAttempt, changed.journalAttempt + 1);
  assert.equal(f.stage().stage, "implement");
  await conductor.tickAndWait();
  assert.equal(workers, 2);
  assert.equal(f.stage().stage, "check");
});

for (const code of [
  "scan-incomplete",
  "path-violation",
  "unsafe-input-symlink",
]) {
  test(`D20 stopping an Executor records its ${code} boundary failure`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    using f = fixture({
      async runWorker() {
        entered.resolve();
        await release.promise;
      },
      workerObservation(_, observed) {
        observed.outcome = "failed";
        observed.code = code;
      },
    });
    const conductor = f.conductor(undefined, undefined, true);
    await conductor.tickAndWait();
    await conductor.tick();
    await entered.promise;
    const stopped = conductor.stop();
    release.resolve();
    await stopped;
    assert.partialDeepStrictEqual(
      f.store.recentTaskExecutions(f.taskId)[0]?.result,
      { code },
    );
    const completion = f.store
      .listEvents({ subjectId: f.taskId, limit: 50 })
      .find(({ kind }) => kind === "conductor.execution-finished");
    assert.partialDeepStrictEqual(completion?.data, {
      outcome: "interrupted",
      boundaryReason: code,
    });
  });
}

test("D20 stop wins against an execution still preparing its Task", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  using f = fixture({
    async onOpen() {
      signal = f.store.requireConductorExecution().abort.signal;
      entered.resolve();
      await release.promise;
    },
  });
  const conductor = f.conductor(undefined, undefined, true);
  await conductor.tickAndWait();
  await conductor.tick();
  await entered.promise;
  const stopped = conductor.stop();
  try {
    assert.equal(signal?.aborted, true);
    assert.equal(conductor.executions.length, 1);
    assert.equal(await conductor.tick(), false);
    assert.equal(f.slotRequests(), 0);
  } finally {
    release.resolve();
    await stopped;
  }
  assert.deepEqual(conductor.executions, []);
  assert.equal(f.calls.includes("worker"), false);
  assert.partialDeepStrictEqual(
    f.store
      .listEvents({ subjectId: f.taskId, limit: 40 })
      .find(({ kind }) => kind === "conductor.execution-finished")?.data,
    { outcome: "interrupted" },
  );
});

test("D20 drain returns exclusive waiters in order and keeps a running reservation on reopen", async () => {
  const queued = new Set<string>();
  const admitted = new Set<string>();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const workers: string[] = [];
  const completions: ConductorCompletion[] = [];
  let running: string | undefined;
  using f = fixture({
    splitExecutorVmJobs: true,
    executorMayProvision: true,
    onCompletion: (completion) => completions.push(completion),
    vmJobs: {
      poll: (run) => run(),
      conductor: () => () => {},
      executor({ profile }) {
        const id = f.store.requireConductorExecution().subjectId;
        if (admitted.has(id)) return () => {};
        assert.equal(
          profile,
          undefined,
          "Provisioner requests an exclusive lease",
        );
        queued.add(id);
      },
      cancelExecutorWait() {
        const id = f.store.requireConductorExecution().subjectId;
        assert.ok(queued.delete(id));
      },
    },
    async runWorker(id) {
      workers.push(id);
      if (id === running) {
        entered.resolve();
        await finish.promise;
      }
    },
  });
  const second = f.store.listTasks(
    approveAnotherGoal(f, "Second waiting Task"),
  )[0]!.id;
  const conductor = f.conductor(undefined, undefined, true);
  try {
    for (let step = 0; step < 4; step++) await conductor.tickAndWait();
    assert.deepEqual([...queued], [f.taskId, second]);
    const waiting = conductor.executions;
    assert.ok(waiting.every(({ status }) => status === "waiting-for-slot"));
    running = f.store.listTasks(
      approveAnotherGoal(f, "Task running during drain"),
    )[0]!.id;
    admitted.add(running);
    await conductor.tickAndWait();
    await conductor.tick();
    await entered.promise;
    const active = conductor.executions.find(
      ({ taskId }) => taskId === running,
    )!;
    const done = conductor.waitForCompletion(active.executionId);
    conductor.admissionChanged(false);
    await conductor.tick();
    assert.deepEqual([...queued], []);
    assert.deepEqual(conductor.executions, [active]);
    const [endedWait] = recoveryEvents(f, "conductor.vm-slot-wait-ended");
    assert.partialDeepStrictEqual(endedWait, {
      executionId: waiting.find(({ taskId }) => taskId === f.taskId)
        ?.executionId,
      outcome: "drain",
    });
    for (const { executionId } of waiting)
      assert.deepEqual(
        completions.find((event) => event.executionId === executionId),
        {
          executionId,
          outcome: "interrupted",
          reason: "workplace-drain-active",
        },
      );
    conductor.admissionChanged(true);
    assert.equal(await conductor.tick(), false);
    assert.deepEqual(conductor.executions, [active]);
    assert.deepEqual(workers, [running]);
    finish.resolve();
    await done;
    assert.equal(f.store.v2Task(running)?.stage, "check");

    admitted.add(f.taskId);
    admitted.add(second);
    for (let step = 0; step < 12 && workers.length < 3; step++)
      await conductor.tickAndWait();
    assert.deepEqual(workers, [running, f.taskId, second]);
    assert.equal(
      f.store.v2TaskOperatorView(f.taskId)?.recoveryUsage?.attempts ?? 0,
      0,
    );
  } finally {
    finish.resolve();
    await conductor.stop();
  }
});

test("D20 stop waits for the running lease after another reservation fails to clean up", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const failure = new HostAuditError("fixture");
  let running: string | undefined;
  using f = fixture({
    splitExecutorVmJobs: true,
    vmJobs: {
      poll: (run) => run(),
      conductor: () => () => {},
      executor: () =>
        f.store.requireConductorExecution().subjectId === running
          ? () => {}
          : undefined,
      cancelExecutorWait() {
        throw failure;
      },
    },
    async runWorker() {
      entered.resolve();
      await finish.promise;
    },
  });
  const conductor = f.conductor(undefined, undefined, true);
  try {
    await conductor.tickAndWait();
    await conductor.tickAndWait();
    assert.equal(conductor.hasWaitingExecutorVm, true);
    running = f.store.listTasks(
      approveAnotherGoal(f, "Task cleaning up at stop"),
    )[0]!.id;
    await conductor.tickAndWait();
    await conductor.tick();
    await entered.promise;
    const stopped = conductor.stop();
    let rejected = false;
    const checked = assert.rejects(stopped, (error) => {
      rejected = true;
      return error instanceof AggregateError && error.errors.includes(failure);
    });
    try {
      await setImmediate();
      assert.equal(rejected, false);
      assert.equal(f.slotHeld(running), true);
    } finally {
      finish.resolve();
      await checked;
    }
    assert.equal(f.slotHeld(running), false);
    assert.deepEqual(conductor.executions, []);
  } finally {
    finish.resolve();
    await conductor.stop().catch(() => {});
  }
});

test("D20 onTaskError timers can write after the reporting execution ends", async () => {
  const written = Promise.withResolvers<void>();
  let taskError = false;
  using f = fixture({
    async onOpen() {
      throw new Error("fixture-open-failed");
    },
    onTaskError() {
      taskError = true;
      void setImmediate()
        .then(() => {
          assert.equal(f.store.currentConductorExecution, undefined);
          f.store.workflowWrite((db) =>
            db.exec("CREATE TEMP TABLE scheduler_wake (recorded INTEGER)"),
          );
        })
        .then(written.resolve, written.reject);
    },
  });
  const conductor = f.conductor(undefined, undefined, true);
  await conductor.tickAndWait();
  await conductor.tickAndWait();
  assert.equal(taskError, true);
  await written.promise;
  assert.equal(f.stage().holdReason, "conductor-error");
});

test("D20 restart verifies the old owner before resuming a durable Task stage", async () => {
  using f = fixture();
  await f.conductor().tick();
  const session = f.store.startSession(
    "Concierge",
    randomUUID(),
    "scheduler",
    digest,
  );
  const previous = f.store.reserveConductorExecution(randomUUID(), {
    work: "stage",
    task: f.stage(),
  })!;
  const waitId = randomUUID();
  f.store.runConductorExecution(previous, () =>
    f.store.conductorWrite((_db, audit) => {
      const data = {
        executionId: previous.id,
        waitId,
        phase: "job",
        reason: "cpu-budget",
        waitedMs: 0,
        overtakes: 0,
      };
      audit.append("conductor.vm-slot-waiting", "task", f.taskId, data);
      audit.append("conductor.vm-slot-overtaken", "task", f.taskId, {
        ...data,
        waitedMs: 800,
        overtakes: 1,
        overtakenBy: {
          executionId: randomUUID(),
          subject: "goal",
          subjectId: f.goalId,
          phase: "job",
        },
      });
    }),
  );
  reservedConductorExecutions.delete(previous.id);
  using reopened = openTestStore(f.filename);
  const { store } = reopened;
  const settled = () =>
    store
      .listEvents({ subjectId: f.taskId, limit: 50 })
      .filter(
        ({ kind, data }) =>
          kind === "conductor.execution-finished" &&
          (data as { executionId: string }).executionId === previous.id,
      );
  await store.recoverConductorSessions(async () => false);
  assert.deepEqual(store.reconciliationPreview().sessions, [session.id]);
  await store.recoverConductorExecutions(async () =>
    assert.fail("scheduler still active"),
  );
  assert.deepEqual(settled(), []);
  await store.recoverConductorSessions(async (pid) => {
    assert.equal(pid, process.pid);
    return true;
  });
  assert.deepEqual(store.reconciliationPreview().sessions, []);
  await assert.rejects(
    store.recoverConductorExecutions(async (pid) => {
      assert.equal(pid, process.pid);
      return false;
    }),
    /conductor-previous-resources-active/,
  );
  assert.deepEqual(settled(), []);
  await store.recoverConductorExecutions(async () => true);
  await store.recoverConductorExecutions(async () =>
    assert.fail("already reconciled"),
  );
  assert.equal(settled().length, 1);
  assert.partialDeepStrictEqual(settled()[0]!.data, {
    outcome: "interrupted",
    reason: "runtime-restarted",
  });
  const exits = recoveryEvents(f, "conductor.vm-slot-wait-ended");
  assert.equal(exits.length, 1);
  assert.partialDeepStrictEqual(exits[0], {
    waitId,
    waitedMs: 800,
    overtakes: 1,
    outcome: "runtime-restarted",
  });
  await f.conductor(store).tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.calls.filter((call) => call === "worker").length, 1);
});

test("D20 restart respects the Goal Planner's durable two-attempt limit", async () => {
  let calls = 0;
  using f = fixture({
    registerInitialTask: true,
    investigator: {
      goalPlanner: {
        contains: async () => false,
        async run() {
          calls++;
          throw new HostAuditError("fixture");
        },
      },
    },
  });
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "plan",
    reason: "fixture-paused",
    holdReason: "fixture-paused",
  });
  const goalId = approveAnotherGoal(f, "Goal interrupted twice");
  for (let count = 1; count <= 2; count++) {
    using session = openTestStore(f.filename);
    const { store } = session;
    const conductor = f.conductor(store);
    // Model losing the closing Conductor audit at the crash.
    store.workflowRead((db) =>
      db.exec(`CREATE TEMP TRIGGER refuse_finish BEFORE INSERT ON events
      WHEN NEW.kind = 'conductor.execution-finished'
      BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
    );
    await assert.rejects(conductor.tick(), { code: "write-failed" });
    assert.equal(calls, count);
    using recovered = openTestStore(f.filename);
    await recovered.store.recoverConductorExecutions(async () => true);
  }
  using restarted = openTestStore(f.filename);
  await f.conductor(restarted.store).tick();
  assert.equal(calls, 2);
  assert.partialDeepStrictEqual(
    restarted.store
      .listEvents({ subjectId: goalId, limit: 50 })
      .find(({ kind }) => kind === "goal.v2-held")?.data,
    { reason: "planner-interrupted" },
  );
});

test("D20 invalidates a parked stage before it requests another lease", async () => {
  const completions: ConductorCompletion[] = [];
  const options: Options = {
    noSlot: true,
    onCompletion: (completion) => completions.push(completion),
  };
  using f = fixture(options);
  const conductor = f.conductor(undefined, undefined, true);
  await conductor.tickAndWait();
  await conductor.tick();
  await setImmediate();
  const [work] = conductor.executions;
  assert.equal(work?.status, "waiting-for-slot");
  const done = conductor.waitForCompletion(work!.executionId);
  const requests = f.slotRequests();
  const state = f.stage();
  assert.ok(
    f.store.transitionV2Task(f.taskId, state.revision, {
      stage: state.stage,
      reason: "base-rebased",
      baseMainCommit: candidate,
    }),
  );
  options.noSlot = false;
  await conductor.tick();
  await done;
  assert.equal(f.slotRequests(), requests);
  assert.equal(f.calls.includes("worker"), false);
  assert.deepEqual(completions.at(-1), {
    executionId: work!.executionId,
    outcome: "discarded",
    reason: "task-version-changed",
  });
});

test("D20 accepts notifications once in completion order, even when the first job finishes last", () => {
  using f = fixture();
  const otherGoal = approveAnotherGoal(f, "Another Task for completion order");
  const [otherTask] = f.store.listTasks(otherGoal);
  assert.equal(
    f.store.reserveConductorExecution(randomUUID(), {
      task: { ...f.stage(), baseMainCommit: candidate },
      work: "stage",
    }),
    undefined,
  );
  const old = f.store.reserveConductorExecution(randomUUID(), {
    task: f.stage(),
    work: "stage",
  })!;
  assert.equal(
    f.store.reserveConductorExecution(randomUUID(), {
      task: f.stage(),
      work: "investigate",
    }),
    undefined,
  );
  const second = f.store.reserveConductorExecution(randomUUID(), {
    task: f.store.knownV2Task(otherTask!.id)!,
    work: "stage",
  })!;
  const finish = (execution: typeof old) =>
    f.store.settleConductorExecution(execution, {
      executionId: execution.id,
      outcome: "succeeded",
    });
  assert.ok(finish(second));
  assert.equal(finish(second), false);
  const before = f.stage();
  f.store.transitionV2Task(f.taskId, before.revision, {
    stage: before.stage,
    reason: "external-revision",
    journalAttempt: before.journalAttempt + 1,
  });
  assert.throws(
    () =>
      f.store.runConductorExecution(old, () =>
        f.store.authorizeConductorEffect(),
      ),
    StaleConductorExecution,
  );
  assert.deepEqual(finish(old), {
    executionId: old.id,
    outcome: "discarded",
    reason: "task-version-changed",
  });
  assert.equal(finish(old), false);
  const next = f.store.reserveConductorExecution(randomUUID(), {
    task: f.stage(),
    work: "stage",
  })!;
  assert.throws(
    () =>
      f.store.runConductorExecution(old, () =>
        f.store.authorizeConductorEffect(),
      ),
    StaleConductorExecution,
  );
  assert.equal(finish(old), false);
  assert.equal(
    f.store.reserveConductorExecution(randomUUID(), {
      task: f.stage(),
      work: "stage",
    }),
    undefined,
  );
  assert.ok(finish(next));
  const notified = f.store.workflowRead((db) =>
    db
      .query<{ id: string }>(
        `SELECT json_extract(data, '$.executionId') AS id FROM events
      WHERE kind = 'conductor.execution-finished' ORDER BY rowid`,
      )
      .all(),
  );
  assert.deepEqual(
    notified.map(({ id }) => id),
    [second.id, old.id, next.id],
  );
});

test("D20 each parked Executor retains its ID and only charges its own recovery time", async () => {
  let now = Date.parse(at);
  const admitted = new Set<string>();
  const durations = new Map<string, number>();
  const options: Options = {
    profile: "bun",
    splitExecutorVmJobs: true,
    clock: () => now,
    vmJobs: {
      poll: (run) => run(),
      conductor: () => () => {},
      executor: () =>
        admitted.has(f.store.currentConductorExecution!.subjectId)
          ? () => {}
          : undefined,
      cancelExecutorWait: () => {},
    },
    async runWorker(taskId) {
      const elapsed = durations.get(taskId);
      assert.ok(elapsed);
      now += elapsed;
    },
  };
  using f = fixture(options);
  const conductor = f.conductor(undefined, undefined, true);
  await conductor.tickAndWait();
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "implement",
    reason: "fixture-paused",
    holdReason: "fixture-paused",
  });
  const otherGoal = approveAnotherGoal(f, "Second recovery budget");
  const [other] = f.store.listTasks(otherGoal);
  await conductor.tickAndWait();
  const recovering = [f.taskId, other!.id];
  durations.set(f.taskId, 11);
  durations.set(other!.id, 29);
  for (const taskId of recovering) {
    const state = f.store.knownV2Task(taskId)!;
    assert.equal(state.stage, "implement");
    f.store.transitionV2Task(taskId, state.revision, {
      stage: state.stage,
      reason: "investigator-stage-retry",
      holdReason: null,
    });
  }
  try {
    await conductor.tick();
    await setImmediate();
    await conductor.tick();
    await setImmediate();
    const parked = conductor.executions;
    assert.equal(parked.length, 2);
    assert.ok(parked.every(({ status }) => status === "waiting-for-slot"));
    for (const taskId of [other!.id, f.taskId]) {
      now += 60_000;
      admitted.add(taskId);
      const item = parked.find((work) => work.taskId === taskId)!;
      const done = conductor.waitForCompletion(item.executionId);
      await conductor.tick();
      await done;
      assert.equal(f.store.v2Task(taskId)?.stage, "check");
      assert.equal(
        f.store.v2TaskOperatorView(taskId)?.recoveryUsage?.elapsedMs,
        durations.get(taskId),
      );
      const launches = f.store
        .listEvents({ subjectId: taskId, limit: 80 })
        .filter(({ kind }) => kind === "conductor.execution-started")
        .filter(
          ({ data }) =>
            (data as { executionId: string }).executionId === item.executionId,
        );
      assert.equal(launches.length, 1);
    }
  } finally {
    await conductor.stop();
  }
});

for (const failure of [
  "conductor.execution-started",
  "conductor.effect-authorized",
  "conductor.result-applied",
  "conductor.execution-finished",
]) {
  test(`D20 fails closed when ${failure} cannot be recorded`, async () => {
    const reported = Promise.withResolvers<unknown>();
    using f = fixture({ onExecutionError: reported.resolve });
    const conductor = f.conductor(undefined, undefined, true);
    await conductor.tickAndWait();
    const before = f.stage();
    f.store.workflowRead((db) =>
      db.exec(`
      CREATE TRIGGER reject_conductor_audit BEFORE INSERT ON events
      WHEN NEW.kind = '${failure}'
      BEGIN SELECT RAISE(ABORT, 'injected conductor audit failure'); END;
    `),
    );
    if (failure === "conductor.execution-started") {
      await assert.rejects(conductor.tick(), { code: "write-failed" });
    } else {
      await conductor.tick();
      const error = await reported.promise;
      assert.ok(error instanceof OrchestratorStoreError);
      assert.equal(error.code, "write-failed");
      assert.equal(await conductor.tick(), false);
      await assert.rejects(conductor.stop(), AggregateError);
    }
    if (failure === "conductor.execution-finished") {
      assert.equal(f.stage().stage, "check");
      assert.deepEqual(conductor.executions, []);
      const checked = f.store
        .listEvents({ subjectId: f.taskId, limit: 50 })
        .find(
          ({ kind, data }) =>
            kind === "conductor.execution-started" &&
            (data as { version: { task: { stage: string } } }).version.task
              .stage === "implement",
        );
      assert.ok(checked);
      assert.ok(
        !f.store
          .listEvents({ subjectId: f.taskId, limit: 50 })
          .some(
            ({ kind, data }) =>
              kind === "conductor.execution-finished" &&
              (data as { executionId: string }).executionId ===
                (checked.data as { executionId: string }).executionId,
          ),
      );
    } else {
      assert.equal(f.stage().revision, before.revision);
      assert.equal(f.stage().stage, "implement");
    }
    assert.equal(f.slotHeld(f.taskId), false);
    assert.equal(
      f.calls.includes("worker"),
      failure === "conductor.result-applied" ||
        failure === "conductor.execution-finished",
    );
    assert.equal(f.calls.includes("verify"), false);
  });
}

test("D20 tick surfaces a detached execution error without an error callback", async () => {
  using f = fixture();
  const conductor = f.conductor(undefined, undefined, true);
  await conductor.tickAndWait();
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER reject_effect_audit BEFORE INSERT ON events
    WHEN NEW.kind = 'conductor.effect-authorized'
    BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END
  `),
  );
  await conductor.tick();
  await setImmediate();
  await assert.rejects(conductor.tick(), { code: "write-failed" });
  await assert.rejects(conductor.stop(), AggregateError);
  assert.ok(!f.calls.includes("worker"));
});

test("D20 the v2 runtime requires a reserved execution before running Planner", async () => {
  using f = fixture({ registerInitialTask: true });
  f.store.enableV2Runtime();
  const goalId = registerFixtureGoal(f, "Goal without a reserved execution");
  const candidate = f.store.nextGoalPlanningCandidate(Date.now());
  assert.equal(candidate?.goal.id, goalId);
  await assert.rejects(
    planGoal(
      f.store,
      async () => assert.fail("unreserved main read"),
      {
        contains: async () => false,
        run: async () => assert.fail("unreserved Planner"),
      },
      candidate!,
      () => true,
    ),
    /execution-context-missing/,
  );
});

test("D20 skips a Goal whose historical text cannot seed its note", async () => {
  const starts: string[] = [];
  using f = fixture({
    registerInitialTask: true,
    investigator: {
      goalPlanner: {
        contains: async () => false,
        async run({ goalId }) {
          starts.push(goalId);
          throw new GoalPlannerFailure("fixture-stop", true);
        },
      },
    },
  });
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "plan",
    reason: "fixture-paused",
    holdReason: "fixture-paused",
  });
  f.store.configureWorkflow("v1");
  const legacy = approveAnotherGoal(
    f,
    "Historical Goal with an oversized note",
  );
  const content = f.store.getGoal(legacy)!.content;
  f.store.workflowWrite((db, audit) => {
    // Older records can contain more Goal text than registration accepts now.
    const acceptance = Array.from(
      { length: 32 },
      (_, i) => i + "\u0001".repeat(18_000),
    );
    db.query("UPDATE goals SET content_json = ? WHERE id = ?").run(
      JSON.stringify({ ...content, acceptance }),
      legacy,
    );
    recordGoalWorkflow(db, audit, legacy, "v2");
  });
  f.store.configureWorkflow("v2");
  const available = approveAnotherGoal(f, "Goal after the blocked note");
  const conductor = f.conductor(undefined, undefined, true);
  assert.equal(await conductor.tickAndWait(), false);
  assert.equal(f.store.getGoalNote(legacy), null);
  const holds = () =>
    f.store
      .listEvents({ subjectId: legacy, limit: 30 })
      .filter(({ kind }) => kind === "goal.v2-held");
  assert.deepEqual(
    holds().map(({ data }) => data),
    [{ reason: "section-limit" }],
  );
  assert.equal(await conductor.tickAndWait(), true);
  assert.deepEqual(starts, [available]);
  assert.equal(holds().length, 1);
});

test("D20 serializes Planner work for a Goal and discards an answer to an edited note", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const completions: ConductorCompletion[] = [];
  let starts = 0;
  using f = fixture({
    registerInitialTask: true,
    onCompletion: (completion) => completions.push(completion),
    investigator: {
      goalPlanner: {
        contains: async () => false,
        async run() {
          starts++;
          entered.resolve();
          await release.promise;
          throw new GoalPlannerFailure("credential-leak", true);
        },
      },
    },
  });
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "plan",
    reason: "fixture-paused",
    holdReason: "fixture-paused",
  });
  const goalId = approveAnotherGoal(f, "Goal with a concurrently edited note");
  const conductor = f.conductor(undefined, undefined, true);
  const other = f.conductor(undefined, undefined, true);
  await conductor.tick();
  await entered.promise;
  const [work] = conductor.executions;
  const finished = conductor.waitForCompletion(work!.executionId);
  try {
    assert.equal(work?.goalId, goalId);
    assert.equal(f.slotHeld(goalId), true);
    assert.equal(await other.tick(), false);
    assert.equal(starts, 1);
    const note = f.store.getGoalNote(goalId)!;
    f.store.editHumanGoalNote(
      goalId,
      note.version,
      {
        text: "Use the revised wording in the guide.",
        change: "implementation",
      },
      "operator-ui",
    );
  } finally {
    release.resolve();
    await finished;
  }
  assert.deepEqual(f.store.listTasks(goalId), []);
  assert.deepEqual(completions, [
    {
      executionId: work!.executionId,
      outcome: "discarded",
      reason: "goal-trigger-changed",
    },
  ]);
  assert.partialDeepStrictEqual(
    f.store
      .listEvents({ subjectId: goalId, limit: 50 })
      .find(({ kind }) => kind === "conductor.execution-finished")?.data,
    { boundaryReason: "credential-leak" },
  );
  assert.equal(f.slotHeld(goalId), false);
  assert.equal(f.store.nextGoalPlanningTurn()?.attempts, 0);
});

test("D20 starts Goal Y's Planner while Goal X holds a VM slot", async () => {
  const capacity = 2;
  let held = 0;
  let exclusive = false;
  const acquire = (shared: boolean) => {
    if (exclusive || held === capacity || (!shared && held > 0)) return;
    exclusive = !shared;
    held++;
    return () => {
      held--;
      exclusive = false;
    };
  };
  let now = Date.parse(at);
  const finishWork = Promise.withResolvers<void>();
  const plannerStarts: { goalId: string; held: number }[] = [];
  using f = fixture({
    registerInitialTask: true,
    vmSlots: capacity,
    allowConcurrentSlots: true,
    splitExecutorVmJobs: true,
    clock: () => now,
    runWorker: () => finishWork.promise,
    vmJobs: {
      poll: (run) => run(),
      conductor: (profile) => acquire(profile !== undefined),
      executor: () => acquire(true),
      cancelExecutorWait: () => {},
    },
    investigator: {
      goalPlanner: {
        contains: async () => true,
        async run({ goalId, executionId, request }) {
          assert.equal(f.slotHeld(goalId), true);
          plannerStarts.push({ goalId, held });
          await finishWork.promise;
          return {
            invocationId: executionId,
            answer: JSON.stringify({
              readNoteVersion: request.readNoteVersion,
              triggerEventId: request.triggerEventId,
              decision: {
                kind: "next",
                remaining: ["Update the guide"],
                tasks: [
                  {
                    title: "Update the guide",
                    description: "Explain the example",
                    acceptance: ["The guide explains the example"],
                    predictedPaths: ["guide/example.md"],
                    pacing: { kind: "start" },
                    overlap: "low",
                    impact: "Guide only",
                    rationale: "Start with the example",
                    adoptedHandoffIds: [],
                  },
                ],
              },
            }),
          };
        },
      },
    },
  });
  const conductor = f.conductor(undefined, undefined, true);
  const tickAndObserve = async () => {
    await conductor.tick();
    await Promise.all(
      conductor.executions.map(({ executionId }) =>
        conductor.waitForCompletion(executionId),
      ),
    );
  };
  await tickAndObserve();
  assert.equal(f.stage().stage, "implement");

  const ticks = [conductor.tick()];
  // Observe tick rejections even while the fake actors are still blocked.
  void ticks[0]!.catch(() => {});
  let goalY: string;
  let completions: Promise<boolean>[] = [];
  try {
    await setImmediate();
    assert.equal(f.calls.filter((call) => call === "worker").length, 1);
    assert.equal(held, 1);
    assert.equal(exclusive, false);

    const first = f.store.getGoal(f.goalId)!;
    const proposal = f.store.proposeGoal(
      {
        ...first.content,
        title: "Goal Y while Goal X implements",
        scope: { ...first.content.scope, paths: ["guide/"] },
      },
      { kind: "operator" },
    );
    const { goalId } = f.store.decide(proposal.id, {
      decision: "approve",
      answerer: { kind: "human" },
      digest: proposal.digest,
    });
    assert.ok(goalId);
    goalY = goalId;
    assert.deepEqual(f.store.listTasks(goalY), []);
    now += 1_000;
    assert.equal(f.store.nextGoalPlanningTurn(now)?.goal.id, goalY);
    assert.equal(capacity - held, 1);

    const waking = conductor.tick();
    ticks.push(waking);
    void waking.catch(() => {});
    await waking;
    completions = conductor.executions.map(({ executionId }) =>
      conductor.waitForCompletion(executionId),
    );
    assert.equal(f.stage().stage, "implement");
    await setImmediate();
    assert.deepEqual(plannerStarts, [{ goalId: goalY, held: 2 }]);
    assert.equal(held, 2);
    assert.equal(exclusive, false);
    assert.equal(
      f.store
        .listEvents({ subjectId: goalY, limit: 30 })
        .filter(({ kind }) => kind === "goal.planner-authorized").length,
      1,
    );
  } finally {
    finishWork.resolve();
    await Promise.allSettled([
      ...ticks,
      ...conductor.executions.map(({ executionId }) =>
        conductor.waitForCompletion(executionId),
      ),
    ]);
  }

  await Promise.all([...ticks, ...completions]);

  assert.deepEqual(f.errors, []);
  assert.deepEqual(
    f.store
      .listEvents({ subjectId: goalY, limit: 30 })
      .filter(({ kind }) => kind === "goal.planner-rejected"),
    [],
  );
  assert.equal(held, 0);
});

function registerFixtureGoal(
  f: ReturnType<typeof fixture>,
  title: string,
  profile?: ProfileName,
) {
  const content = f.store.getGoal(f.goalId)!.content;
  const proposal = f.store.proposeGoal(
    {
      ...content,
      title,
      scope: { ...content.scope, ...(profile && { profiles: [profile] }) },
    },
    { kind: "operator" },
  );
  const { goalId } = f.store.decide(proposal.id, {
    decision: "approve",
    answerer: { kind: "human" },
    digest: proposal.digest,
  });
  assert.ok(goalId);
  return goalId;
}

function registerFixtureTask(
  f: ReturnType<typeof fixture>,
  goalId: string,
  title: string,
) {
  const proposal = f.store.proposeTask(
    { ...goalAcceptanceTask(f.store.getGoal(goalId)!), title },
    { kind: "host" },
  );
  assert.equal(proposal.status, "registered");
  return proposal.taskId;
}

function pinFixtureExecutor(f: ReturnType<typeof fixture>, taskId: string) {
  const state = f.store.knownV2Task(taskId)!;
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.verification-pinned", "task", taskId, {
      verificationDigest: checkDigest,
    }),
  );
  const pinned = f.store.transitionV2Task(taskId, state.revision, {
    stage: "implement",
    reason: "fixture-pinned",
    baseMainCommit: base,
    branch: `lo/task-${taskId.slice(0, 8)}`,
  });
  assert.ok(pinned);
  return pinned;
}

test("D20 one slot keeps a Task's Check ahead of the next waiting Executor", async () => {
  const options: Options = { registerInitialTask: true, noSlot: true };
  using f = fixture(options);
  pinFixtureExecutor(f, f.taskId);
  const laterGoal = registerFixtureGoal(
    f,
    "Later Executor while the host slot is busy",
  );
  const later = registerFixtureTask(f, laterGoal, "Later Executor");
  pinFixtureExecutor(f, later);
  let laterOpens = 0;
  options.onOpen = async () => {
    if (f.store.requireConductorExecution().subjectId === later) laterOpens++;
  };
  const starts = () =>
    f.store
      .listEvents({ subjectId: later, limit: 50 })
      .filter(({ kind }) => kind === "conductor.execution-started").length;
  const hostGoal = registerFixtureGoal(f, "Task that can plan without a VM");
  const hostTask = registerFixtureTask(f, hostGoal, "Host-only plan");
  const conductor = f.conductor(undefined, undefined, true);
  try {
    await conductor.tickAndWait();
    assert.equal(f.store.v2Task(hostTask)?.stage, "implement");
    assert.deepEqual(
      conductor.executions.map(({ taskId }) => taskId),
      [f.taskId],
    );
    assert.equal(f.slotRequests(), 1);
    assert.equal(starts(), 1);
    assert.equal(laterOpens, 1);
    for (let tick = 0; tick < 5; tick++) await conductor.tickAndWait();
    assert.equal(starts(), 1);
    assert.equal(laterOpens, 1);

    f.store.transitionV2Task(later, f.store.v2Task(later)!.revision, {
      stage: "implement",
      reason: "fixture-revised",
    });
    for (let tick = 0; tick < 5; tick++) await conductor.tickAndWait();
    assert.equal(starts(), 2);
    assert.equal(laterOpens, 2);

    options.noSlot = false;
    await conductor.tickAndWait();
    assert.equal(f.stage().stage, "check");
    await conductor.tickAndWait();
    assert.equal(f.stage().stage, "ai-review");
    assert.equal(f.store.v2Task(later)?.stage, "implement");
    assert.deepEqual(
      f.calls.filter((call) => call === "worker" || call === "verify"),
      ["worker", "verify"],
    );
    await conductor.tickAndWait();
    await conductor.tickAndWait();
    assert.equal(f.store.v2Task(later)?.stage, "check");
    assert.equal(starts(), 3);
    assert.equal(laterOpens, 3);
  } finally {
    await conductor.stop();
  }
});

for (const gate of ["Goal cap", "Pacing target", "Pacing deadline"] as const) {
  test(`D20 a Task freed by the ${gate} follows an older eligible Goal`, async (t) => {
    const now = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now });
    t.after(() => t.mock.timers.reset());
    const starts: string[] = [];
    using f = fixture({
      registerInitialTask: true,
      vmSlots: 2,
      pacingMaxWaitMs: 1_000,
      investigator: {
        goalPlanner: {
          contains: async () => false,
          async run({ goalId, executionId }) {
            starts.push(goalId);
            return { invocationId: executionId, answer: "{}" };
          },
        },
      },
    });
    const pinned = pinFixtureExecutor(f, f.taskId);
    const active = f.store.transitionV2Task(f.taskId, pinned.revision, {
      stage: "implement",
      reason: "auth-required",
      holdReason: "auth-required",
    })!;
    const waitGoal =
      gate === "Goal cap"
        ? f.goalId
        : registerFixtureGoal(f, "Task pacing behind started work");
    const waiting = registerFixtureTask(
      f,
      waitGoal,
      "Task waiting to become eligible",
    );
    if (gate !== "Goal cap") {
      const task = f.store.getTask(waiting)!;
      f.store.workflowWrite((db, audit) =>
        recordTaskPacingProposal(
          db,
          audit,
          task.proposalId,
          waitGoal,
          randomUUID(),
          {
            title: task.content.title,
            description: task.content.description,
            acceptance: task.content.acceptance,
            predictedPaths: task.content.paths,
            pacing: { kind: "wait", goalId: f.goalId, taskId: f.taskId },
            rationale: "Wait for the running Task",
            overlap: "high",
            impact: "Docs only",
            adoptedHandoffIds: [],
          },
        ),
      );
    }
    const conductor = f.conductor(undefined, undefined, true);
    assert.equal(await conductor.tickAndWait(), false);
    assert.equal(f.store.v2Task(waiting)?.stage, "plan");
    if (gate !== "Goal cap")
      assert.ok(
        f.store
          .listEvents({ subjectId: waitGoal, limit: 25 })
          .some(({ kind }) => kind === "pacing.resolved"),
      );

    t.mock.timers.setTime(now + 100);
    const older = registerFixtureGoal(
      f,
      "Goal eligible before Task's wait clears",
    );
    t.mock.timers.setTime(now + 1_000);
    if (gate !== "Pacing deadline")
      f.store.transitionV2Task(f.taskId, active.revision, {
        stage: "withdrawn",
        reason: "operator-withdraw",
      });
    assert.equal(await conductor.tickAndWait(), true);
    assert.deepEqual(starts, [older]);
    assert.equal(f.store.v2Task(waiting)?.stage, "plan");
    // On an event-time tie, the release event precedes the Planner rejection.
    for (
      let tick = 0;
      tick < 5 && f.store.v2Task(waiting)?.stage === "plan";
      tick++
    )
      await conductor.tickAndWait();
    assert.equal(f.store.v2Task(waiting)?.stage, "implement");
  });
}

for (const vmSlots of [1, 2]) {
  test(`D20 compares the Goal trigger with the Task's next stage at ${vmSlots} VM slots`, async () => {
    const worker = Promise.withResolvers<void>();
    let plannerCalls = 0;
    using f = fixture({
      registerInitialTask: true,
      vmSlots,
      runWorker: () => worker.promise,
      investigator: {
        goalPlanner: {
          contains: async () => false,
          async run({ executionId }) {
            plannerCalls++;
            return { invocationId: executionId, answer: "{}" };
          },
        },
      },
    });
    const conductor = f.conductor(undefined, undefined, true);
    await conductor.tickAndWait();
    await conductor.tick();
    const [running] = conductor.executions;
    assert.ok(running);
    try {
      registerFixtureGoal(f, "Goal approved before the Task enters Check");
    } finally {
      worker.resolve();
      await conductor.waitForCompletion(running.executionId);
    }
    assert.equal(f.stage().stage, "check");
    await conductor.tickAndWait();
    assert.equal(plannerCalls, vmSlots === 1 ? 0 : 1);
    assert.equal(f.stage().stage, vmSlots === 1 ? "ai-review" : "check");
  });
}

test("D20 puts a Planner retry behind an already approved Goal", async () => {
  const starts: string[] = [];
  using f = fixture({
    registerInitialTask: true,
    vmSlots: 2,
    investigator: {
      goalPlanner: {
        contains: async () => false,
        async run({ goalId, executionId }) {
          starts.push(goalId);
          return { invocationId: executionId, answer: "{}" };
        },
      },
    },
  });
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "plan",
    reason: "fixture-paused",
    holdReason: "fixture-paused",
  });
  const first = registerFixtureGoal(f, "First Goal with a Planner retry");
  const second = registerFixtureGoal(f, "Second Goal waiting for Planner");
  const conductor = f.conductor(undefined, undefined, true);
  for (let tick = 0; tick < 3; tick++) await conductor.tickAndWait();
  assert.deepEqual(starts, [first, second, first]);
});

test("D20 four VM slots honor the Goal cap and a lowered project cap", async () => {
  const starts: string[] = [];
  const finish = new Map<
    string,
    ReturnType<typeof Promise.withResolvers<void>>
  >();
  const options: Options = {
    registerInitialTask: true,
    allowConcurrentSlots: true,
    vmSlots: 4,
    goalConcurrency: 2,
    projectConcurrency: 4,
    async runWorker(taskId) {
      const work = Promise.withResolvers<void>();
      finish.set(taskId, work);
      starts.push(taskId);
      await work.promise;
    },
  };
  using f = fixture(options);
  const sibling = registerFixtureTask(f, f.goalId, "Second sibling");
  const goalLimited = registerFixtureTask(f, f.goalId, "Third sibling");
  const otherGoal = registerFixtureGoal(f, "A second active Goal");
  const other = registerFixtureTask(f, otherGoal, "Other Task");
  const otherSibling = registerFixtureTask(f, otherGoal, "Other sibling");
  const lastGoal = registerFixtureGoal(f, "A third active Goal");
  const last = registerFixtureTask(f, lastGoal, "Later Goal's Task");
  for (const id of [f.taskId, sibling, other, otherSibling, last])
    pinFixtureExecutor(f, id);
  const conductor = f.conductor(undefined, undefined, true);
  const tick = async () => {
    const launched = await conductor.tick();
    await setImmediate();
    return launched;
  };
  const complete = async (taskId: string) => {
    const turn = conductor.executions.find((work) => work.taskId === taskId)!;
    finish.get(taskId)!.resolve();
    await conductor.waitForCompletion(turn.executionId);
  };
  try {
    for (let count = 0; count < 4; count++) assert.equal(await tick(), true);
    assert.deepEqual(starts, [f.taskId, sibling, other, otherSibling]);
    assert.equal(f.store.v2Task(goalLimited)?.baseMainCommit, null);
    assert.equal(await tick(), false);
    options.projectConcurrency = 2;
    await complete(f.taskId);
    assert.equal(await tick(), false);
    await complete(other);
    assert.equal(await tick(), false);
    await complete(otherSibling);
    assert.equal(await tick(), true);
    assert.equal(starts.at(-1), last);
  } finally {
    for (const work of finish.values()) work.resolve();
    await conductor.stop();
  }
});

for (const resource of ["cpus", "memoryMiB"] as const) {
  test(`D20 limits overtakes when a Task waits for ${resource}`, async () => {
    using vmState = mkdtempDisposableSync(
      join(realpathSync(tmpdir()), "conductor-budget-"),
    );
    const env = configEnv(vmState.path);
    writePrivateConfig(userConfigPath(env), configRoot(env), {
      version: 1,
      vmJobs: { slots: 2, [resource]: 2 },
    });
    const acquire = (profile?: ProfileName) =>
      tryStartVmJob(env, {
        exclusive: profile === undefined,
        weight: { [resource]: profile === "bun" ? 2 : 1 },
      });
    const waiter = createVmJobWaiter(env, (profile?: ProfileName) => ({
      exclusive: profile === undefined,
      weight: { [resource]: profile === "bun" ? 2 : 1 },
    }));
    const poll = (profile?: ProfileName) => {
      const release = waiter.tryStart(profile);
      f.store.requireConductorExecution().vmJobObservation = waiter.observation;
      return release;
    };
    const blocker = acquire("base");
    assert.ok(blocker);
    const starts: string[] = [];
    using f = fixture({
      registerInitialTask: true,
      profile: "bun",
      vmSlots: 2,
      goalConcurrency: 3,
      allowConcurrentSlots: true,
      runWorker: async (taskId) => {
        assert.ok(
          f.store
            .listEvents({ subjectId: taskId, limit: 30 })
            .some(({ kind }) => kind === "conductor.vm-slot-acquired"),
        );
        starts.push(taskId);
      },
      vmJobs: {
        poll: (run) => run(),
        conductor: poll,
        executor: ({ profile }) => poll(profile),
        cancelExecutorWait: () => {},
      },
    });
    const lighterGoal = registerFixtureGoal(f, "Lightweight Tasks", "base");
    const lighter = [
      "First light Task",
      "Second light Task",
      "Third light Task",
    ].map((title) => registerFixtureTask(f, lighterGoal, title));
    pinFixtureExecutor(f, f.taskId);
    for (const id of lighter) pinFixtureExecutor(f, id);
    const conductor = f.conductor(undefined, undefined, true);
    const tick = async () => {
      await conductor.tick();
      await setImmediate();
    };
    try {
      await tick();
      const [older] = conductor.executions;
      assert.equal(older?.taskId, f.taskId);
      assert.equal(older?.status, "waiting-for-slot");
      await tick();
      await tick();
      await tick();
      await tick();
      assert.deepEqual(starts, lighter.slice(0, 2));
      assert.equal(conductor.executions[0]?.executionId, older?.executionId);
      const waits = recoveryEvents(f, "conductor.vm-slot-waiting");
      assert.equal(waits.length, 1);
      assert.partialDeepStrictEqual(waits[0], {
        executionId: older?.executionId,
        reason: resource === "cpus" ? "cpu-budget" : "memory-budget",
        snapshot: {
          kind: "shared",
          slotsUsed: 1,
          slotLimit: 2,
          [resource]: { budget: 2, used: 1, requested: 2 },
        },
      });
      const overtaken = recoveryEvents(f, "conductor.vm-slot-overtaken");
      assert.deepEqual(
        overtaken.map(({ overtakes, overtakenBy }) => [
          overtakes,
          overtakenBy.subjectId,
        ]),
        [
          [1, lighter[0]],
          [2, lighter[1]],
        ],
      );
      assert.ok(
        overtaken.every(
          ({ waitId, overtakenBy }) =>
            waitId === waits[0].waitId &&
            typeof overtakenBy.executionId === "string",
        ),
      );
      assert.equal(
        conductor.executions.find((work) => work.taskId === lighter[2])?.status,
        "waiting-for-slot",
      );
      // A host-only plan can still proceed once the older VM candidates park.
      const nextGoal = registerFixtureGoal(f, "Host-only Task plan", "base");
      const hostOnly = registerFixtureTask(f, nextGoal, "Pin without a VM");
      for (
        let count = 0;
        count < 6 && f.store.v2Task(hostOnly)?.stage === "plan";
        count++
      )
        await tick();
      assert.equal(f.store.v2Task(hostOnly)?.stage, "implement");
      blocker();
      await tick();
      assert.deepEqual(starts, [...lighter.slice(0, 2), f.taskId]);
      assert.partialDeepStrictEqual(
        recoveryEvents(f, "conductor.vm-slot-acquired")[0],
        {
          executionId: older?.executionId,
          waitId: waits[0].waitId,
          overtakes: 2,
          snapshot: {
            slotsUsed: 0,
            [resource]: { budget: 2, used: 0, requested: 2 },
          },
        },
      );
    } finally {
      blocker();
      await conductor.stop();
    }
  });
}

test("D16 an overtake audit failure rolls back the allocation before Worker starts", async () => {
  let allowLater = false;
  using f = fixture({
    registerInitialTask: true,
    profile: "bun",
    vmSlots: 2,
    vmJobs: {
      poll: (run) => run(),
      conductor: (profile) =>
        allowLater && profile === "base" ? () => {} : undefined,
      executor: () => assert.fail("unexpected split Executor"),
      cancelExecutorWait: () => {},
    },
  });
  const goal = registerFixtureGoal(f, "Lighter Goal", "base");
  const later = registerFixtureTask(f, goal, "Later Task");
  pinFixtureExecutor(f, f.taskId);
  pinFixtureExecutor(f, later);
  const conductor = f.conductor(undefined, undefined, true);
  await conductor.tickAndWait();
  assert.equal(conductor.hasWaitingVm, true);
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER reject_vm_overtake BEFORE INSERT ON events
    WHEN NEW.kind = 'conductor.vm-slot-overtaken'
    BEGIN SELECT RAISE(ABORT, 'injected overtake audit failure'); END;
  `),
  );
  try {
    allowLater = true;
    await assert.rejects(conductor.tickAndWait(), { code: "write-failed" });
    assert.equal(f.slotHeld(later), false);
    assert.ok(!f.calls.includes("worker"));
    assert.ok(
      !f.store
        .listEvents({ subjectId: later, limit: 30 })
        .some(({ kind }) => kind === "conductor.vm-slot-acquired"),
    );
    assert.deepEqual(recoveryEvents(f, "conductor.vm-slot-overtaken"), []);
  } finally {
    // The audit failure quarantines the writer, including wait settlement.
    await conductor
      .stop()
      .catch((error) => assert.ok(error instanceof AggregateError));
  }
});

for (const slots of [1, 2]) {
  test(`D16 audits one running exclusive job in a ${slots}-slot pool`, async () => {
    using vmState = mkdtempDisposableSync(
      join(realpathSync(tmpdir()), "conductor-exclusive-audit-"),
    );
    const env = configEnv(vmState.path);
    writePrivateConfig(userConfigPath(env), configRoot(env), {
      version: 1,
      vmJobs: { slots, cpus: 4, memoryMiB: 2048 },
    });
    const blocker = tryStartVmJob(env, {
      exclusive: true,
      weight: { cpus: 2, memoryMiB: 1024 },
    });
    assert.ok(blocker);
    const waiter = createVmJobWaiter(env, (_profile?: ProfileName) => ({
      weight: { cpus: 1, memoryMiB: 512 },
    }));
    using f = fixture({
      registerInitialTask: true,
      vmSlots: slots,
      cancelVmWait: waiter.cancel,
      vmJobs: {
        poll: (run) => run(),
        conductor(profile) {
          const release = waiter.tryStart(profile);
          f.store.requireConductorExecution().vmJobObservation =
            waiter.observation;
          return release;
        },
        executor: () => assert.fail("unexpected split Executor"),
        cancelExecutorWait: () => {},
      },
    });
    pinFixtureExecutor(f, f.taskId);
    const conductor = f.conductor(undefined, undefined, true);
    try {
      assert.equal(await conductor.tickAndWait(), false);
      assert.equal(conductor.hasWaitingVm, true);
      const [wait] = recoveryEvents(f, "conductor.vm-slot-waiting");
      assert.partialDeepStrictEqual(wait, {
        reason: "exclusive-running",
        snapshot: {
          kind: slots === 1 ? "exclusive" : "shared",
          slotsUsed: 1,
          slotLimit: slots,
          cpus: { budget: 4, used: 2, requested: 1 },
          memoryMiB: { budget: 2048, used: 1024, requested: 512 },
        },
      });
      blocker();
      assert.equal(await conductor.tickAndWait(), true);
      assert.partialDeepStrictEqual(
        recoveryEvents(f, "conductor.vm-slot-acquired")[0],
        {
          waitId: wait.waitId,
          snapshot: { slotsUsed: 0, cpus: { used: 0 }, memoryMiB: { used: 0 } },
        },
      );
    } finally {
      blocker();
      await conductor.stop();
    }
  });
}

test("D20 a queued exclusive Check runs before a later shared Executor", async () => {
  using vmState = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "conductor-exclusive-"),
  );
  const env = configEnv(vmState.path);
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    vmJobs: { slots: 2 },
  });
  const makeWaiter = () =>
    createVmJobWaiter(env, (profile?: ProfileName) => ({
      exclusive: profile === undefined,
    }));
  const waiters = new Map<string, ReturnType<typeof makeWaiter>>();
  const worker = Promise.withResolvers<void>();
  using f = fixture({
    registerInitialTask: true,
    vmSlots: 2,
    allowConcurrentSlots: true,
    runWorker: (taskId) =>
      taskId === f.taskId ? worker.promise : Promise.resolve(),
    vmJobs: {
      poll: (run) => run(),
      conductor(profile) {
        const execution = f.store.requireConductorExecution();
        const { id } = execution;
        const waiter = waiters.get(id) ?? makeWaiter();
        waiters.set(id, waiter);
        const release = waiter.tryStart(profile);
        execution.vmJobObservation = waiter.observation;
        return release;
      },
      executor: () => assert.fail("unexpected split Executor"),
      cancelExecutorWait: () => {},
    },
    hasExclusiveVmWait: (id) => waiters.get(id)?.pending === true,
    cancelVmWait: (id) => waiters.get(id)?.cancel(),
  });
  pinFixtureExecutor(f, f.taskId);
  const checkGoal = registerFixtureGoal(f, "Goal ready for an exclusive Check");
  const checkTask = registerFixtureTask(f, checkGoal, "Exclusive Check Task");
  const checked = pinFixtureExecutor(f, checkTask);
  f.store.transitionV2Task(checkTask, checked.revision, {
    stage: "check",
    reason: "fixture-candidate",
    candidateCommit: candidate,
    candidateDigest: digest,
  });
  const laterGoal = registerFixtureGoal(f, "Later shared Goal");
  const later = registerFixtureTask(f, laterGoal, "Later shared Task");
  pinFixtureExecutor(f, later);
  const conductor = f.conductor(undefined, undefined, true);
  const tick = async () => {
    assert.equal(await conductor.tick(), true);
    await setImmediate();
  };
  try {
    await tick();
    const [running] = conductor.executions;
    assert.equal(running?.taskId, f.taskId);
    await tick();
    const check = conductor.executions.find(
      (work) => work.taskId === checkTask,
    )!;
    assert.equal(waiters.get(check.executionId)?.pending, true);
    assert.partialDeepStrictEqual(
      f.store
        .listEvents({ subjectId: checkTask, limit: 30 })
        .find(({ kind }) => kind === "conductor.vm-slot-waiting")?.data,
      {
        reason: "exclusive-drain",
        snapshot: { kind: "exclusive", slotsUsed: 1 },
      },
    );
    await tick();
    assert.equal(
      conductor.executions.find((work) => work.taskId === later)?.status,
      "waiting-for-slot",
    );
    assert.deepEqual(f.calls, ["worker"]);
    assert.partialDeepStrictEqual(
      f.store
        .listEvents({ subjectId: later, limit: 30 })
        .find(({ kind }) => kind === "conductor.vm-slot-waiting")?.data,
      { reason: "exclusive-queue", snapshot: { kind: "shared" } },
    );
    worker.resolve();
    await conductor.waitForCompletion(running!.executionId);
    await tick();
    assert.deepEqual(f.calls, ["worker", "verify"]);
    await tick();
    assert.deepEqual(f.calls, ["worker", "verify", "worker"]);
  } finally {
    worker.resolve();
    await conductor.stop();
    for (const waiter of waiters.values()) waiter.cancel();
  }
});

test("D20 split Executor bounds exclusive overtakes and returns the Provisioner lease before Worker", async () => {
  using vmState = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "conductor-deferred-build-"),
  );
  const env = configEnv(vmState.path);
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    vmJobs: { slots: 2 },
  });
  const makeWaiter = () =>
    createVmJobWaiter(env, (profile?: ProfileName) => ({
      exclusive: profile === undefined,
    }));
  const waiters = new Map<
    string,
    { waiter: ReturnType<typeof makeWaiter>; owner: object }
  >();
  const effects: string[] = [];
  const building = Promise.withResolvers<void>();
  const finishBuild = Promise.withResolvers<void>();
  const running = Promise.withResolvers<void>();
  const finishWorker = Promise.withResolvers<void>();
  const poll = (profile?: ProfileName): (() => void) | undefined => {
    const execution = f.store.requireConductorExecution();
    const request = waiters.get(execution.id) ?? {
      waiter: makeWaiter(),
      owner: {},
    };
    waiters.set(execution.id, request);
    const release = request.waiter.tryStart(profile, request.owner);
    if (release)
      effects.push(
        execution.target.task?.stage === "check"
          ? execution.subjectId
          : profile
            ? "worker"
            : "provisioner",
      );
    return release;
  };
  using f = fixture({
    registerInitialTask: true,
    vmSlots: 2,
    splitExecutorVmJobs: true,
    executorMayProvision: true,
    deferExecutorVmForExclusiveTurn: () =>
      [...waiters.values()].some(({ waiter }) => waiter.pending),
    allowConcurrentSlots: true,
    hasExclusiveVmWait: (id) => waiters.get(id)?.waiter.pending === true,
    cancelVmWait: (id) => waiters.get(id)?.waiter.cancel(),
    vmJobs: {
      poll: (run) => run(),
      conductor: poll,
      executor: ({ profile }) => poll(profile),
      cancelExecutorWait: () =>
        waiters.get(f.store.requireConductorExecution().id)?.waiter.cancel(),
    },
    async runProvisioner() {
      building.resolve();
      await finishBuild.promise;
    },
    async runWorker() {
      running.resolve();
      await finishWorker.promise;
    },
  });
  const check = (title: string) => {
    const goal = registerFixtureGoal(f, title);
    const id = registerFixtureTask(f, goal, title);
    const pinned = pinFixtureExecutor(f, id);
    f.store.transitionV2Task(id, pinned.revision, {
      stage: "check",
      reason: "fixture-candidate",
      candidateCommit: candidate,
      candidateDigest: digest,
    });
    return id;
  };
  const older = check("Older exclusive");
  pinFixtureExecutor(f, f.taskId);
  const newer = [
    "First exclusive overtake",
    "Second exclusive overtake",
    "Third exclusive overtake",
  ].map(check);
  const blocker = tryStartVmJob(env, { exclusive: false });
  assert.ok(blocker);
  const conductor = f.conductor(undefined, undefined, true);
  const tick = async () => {
    await conductor.tick();
    await setImmediate();
  };
  const queued = (taskId: string) => {
    const id = conductor.executions.find(
      (work) => work.taskId === taskId,
    )?.executionId;
    return id && waiters.get(id)?.waiter.pending;
  };
  try {
    for (let attempt = 0; attempt < 5; attempt++) await tick();
    assert.equal(queued(older), true);
    assert.equal(
      conductor.executions.find((work) => work.taskId === f.taskId)?.status,
      "waiting-for-slot",
    );
    assert.equal(queued(newer[0]!), true);
    assert.equal(queued(newer[1]!), true);
    assert.equal(queued(newer[2]!), undefined);
    assert.deepEqual(effects, []);
    blocker();
    for (let attempt = 0; attempt < 4; attempt++) await tick();
    assert.deepEqual(effects, [older, ...newer.slice(0, 2), "provisioner"]);
    await building.promise;
    assert.equal(tryStartVmJob(env, { exclusive: false }), undefined);
    finishBuild.resolve();
    await running.promise;
    assert.deepEqual(effects, [
      older,
      ...newer.slice(0, 2),
      "provisioner",
      "worker",
    ]);
    const shared = tryStartVmJob(env, { exclusive: false });
    assert.ok(shared);
    shared();
  } finally {
    finishBuild.resolve();
    finishWorker.resolve();
    blocker();
    await conductor.stop();
    for (const { waiter } of waiters.values()) waiter.cancel();
  }
});

for (const withdraw of [false, true]) {
  test(`a queued Check keeps its exclusive turn when a waiting Executor ${withdraw ? "is withdrawn" : "moves from Provisioner to Worker"}`, async () => {
    using vmState = mkdtempDisposableSync(
      join(realpathSync(tmpdir()), "conductor-turn-"),
    );
    const env = configEnv(vmState.path);
    writePrivateConfig(userConfigPath(env), configRoot(env), {
      version: 1,
      vmJobs: { slots: 2 },
    });
    const waiter = () =>
      createVmJobWaiter(env, (profile?: ProfileName) => ({
        exclusive: profile === undefined,
      }));
    const checkWaiter = waiter();
    const executorWaiter = waiter();
    using f = fixture({
      profile: "bun",
      splitExecutorVmJobs: true,
      executorMayProvision: true,
      vmJobs: {
        poll: checkWaiter.poll,
        conductor: checkWaiter.tryStart,
        executor: (request) =>
          executorWaiter.tryStart(request.profile, request),
        cancelExecutorWait: executorWaiter.cancelRequest,
      },
    });
    const { store } = f;
    const original = store.getGoal(f.goalId)!;
    store.transitionV2Task(f.taskId, f.stage().revision, {
      stage: "plan",
      reason: "fixture-paused",
      holdReason: "fixture-paused",
    });
    const proposal = store.proposeGoal(
      { ...original.content, title: "Second Goal with a Check" },
      { kind: "operator" },
    );
    const { goalId } = store.decide(proposal.id, {
      decision: "approve",
      answerer: { kind: "human" },
      digest: proposal.digest,
    });
    const [checkTask] = store.listTasks(goalId!);
    assert.ok(checkTask);
    const conductor = f.conductor();
    await conductor.tick();
    await conductor.tick();
    assert.equal(store.v2Task(checkTask.id)?.stage, "check");
    store.transitionV2Task(f.taskId, f.stage().revision, {
      stage: "plan",
      reason: "fixture-resumed",
      holdReason: null,
    });
    await conductor.tick();
    assert.equal(f.stage().stage, "implement");
    f.calls.length = 0;

    const blocker = tryStartVmJob(env, { exclusive: false });
    assert.ok(blocker);
    try {
      await conductor.tick();
      assert.ok(conductor.hasWaitingExecutorVm);
      assert.ok(executorWaiter.pending);
      assert.ok(checkWaiter.pending);
      assert.deepEqual(f.calls, []);
      if (withdraw)
        store.operatorV2TaskAction(
          f.taskId,
          f.stage().revision,
          "withdraw",
          "operator-ui",
        );
      blocker();

      await conductor.tick();
      if (withdraw) {
        assert.partialDeepStrictEqual(
          recoveryEvents(f, "conductor.vm-slot-wait-ended")[0],
          {
            outcome: "cancelled",
            phase: "provisioner",
          },
        );
        assert.ok(checkWaiter.pending);
        const lateShared = tryStartVmJob(env, { exclusive: false });
        lateShared?.();
        assert.equal(lateShared, undefined);
        await conductor.tick();
        assert.deepEqual(f.calls, ["verify"]);
      } else {
        assert.ok(conductor.hasWaitingExecutorVm);
        await conductor.tick();
        assert.deepEqual(f.calls, ["provisioner", "verify", "worker"]);
      }
      assert.equal(store.v2Task(checkTask.id)?.stage, "ai-review");
    } finally {
      blocker();
      checkWaiter.cancel();
      executorWaiter.cancel();
      await conductor.stop();
    }
  });
}

for (const interruptedAfterResume of [false, true]) {
  test(`the interruption limit preserves a candidate waiting for resolution${interruptedAfterResume ? " and allows one retry after operator resume" : ""}`, async () => {
    using f = fixture({
      profile: "bun",
      resolve: true,
      splitExecutorVmJobs: true,
    });
    await f.conductor().tick();
    const requested = { kind: "requested", base, target: digest, at } as const;
    const saved = { kind: "candidate.created", candidate, digest, at } as const;
    const interrupt = () => {
      interruptedActor(f, "task");
      assert.equal(f.store.recoverInterruptedV2Executions(), 1);
    };

    // The first interruption happened before the Worker had made a candidate.
    f.journal().push(requested);
    interrupt();
    await f.conductor().tick();
    assert.equal(f.stage().journalAttempt, 1);
    assert.equal(f.stage().holdReason, null);

    // The later Worker saved its candidate before waiting to resolve it.
    f.journal(1).push(requested, saved);
    interrupt();
    await f.conductor().tick();
    const held = f.stage();
    assert.partialDeepStrictEqual(held, {
      stage: "implement",
      holdReason: "environment-resolve-interrupted",
      candidateCommit: candidate,
      candidateDigest: digest,
      journalAttempt: 1,
      roundTrips: 0,
    });
    assert.deepEqual(f.journal(1), [requested, saved]);
    assert.ok(!f.calls.includes("resolve"));

    const resumed = f.store.resumeV2Task(
      f.taskId,
      held.revision,
      "operator-ui",
    )!;
    assert.equal(resumed.candidateCommit, candidate);
    assert.equal(resumed.candidateDigest, digest);
    assert.equal(resumed.journalAttempt, 2);
    if (interruptedAfterResume) {
      f.journal(2).push(requested, saved);
      interrupt();
      await f.conductor().tick();
      assert.equal(f.stage().holdReason, null);
      assert.equal(f.stage().journalAttempt, 2);
      assert.ok(!f.calls.includes("resolve"));
    }
    await f.conductor().tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "check",
      candidateCommit: candidate,
      candidateDigest: digest,
      roundTrips: 0,
    });
    assert.equal(f.calls.filter((call) => call === "resolve").length, 1);
    assert.ok(!f.calls.some((call) => call === "worker" || call === "revise"));
  });
}

for (const authorized of [false, true]) {
  test(`recovery preserves the Worker candidate when resolution was ${authorized ? "authorized" : "waiting for admission"}`, async () => {
    using f = fixture({ resolve: true });
    await f.conductor().tick();
    f.journal().push(
      { kind: "requested", base, target: digest, at },
      { kind: "candidate.created", candidate, digest, at },
    );
    const { id } = f.store.createExecution({
      actor: "Executor",
      mode: "task",
      taskId: f.taskId,
      requestedBy: { kind: "host" },
    });
    f.store.startExecution(id);
    if (authorized)
      f.journal().push({
        kind: "environment.resolve-authorized",
        run: id,
        digest,
        at,
        separateVmJob: true,
      });
    assert.equal(f.store.recoverInterruptedV2Executions(), 1);
    const restarted = f.conductor();
    await restarted.tick();
    assert.equal(f.stage().journalAttempt, 0);
    await restarted.tick();
    assert.equal(f.stage().candidateCommit, candidate);
    assert.equal(f.stage().candidateDigest, digest);
    assert.ok(!f.calls.includes("worker"));
    if (authorized) {
      assert.equal(f.stage().holdReason, "environment-resolve-interrupted");
      assert.ok(!f.calls.includes("resolve"));
      f.store.operatorV2TaskAction(
        f.taskId,
        f.stage().revision,
        "resume",
        "operator-ui",
      );
      await restarted.tick();
      assert.equal(f.stage().stage, "check");
      assert.equal(f.stage().candidateCommit, candidate);
      assert.equal(f.calls.filter((call) => call === "resolve").length, 1);
      assert.ok(!f.calls.includes("worker"));
    } else {
      assert.equal(f.stage().stage, "check");
      assert.equal(f.calls.filter((call) => call === "resolve").length, 1);
    }
  });
}

test("resuming resolution keeps the candidate while Verification configuration is stale", async () => {
  const options = { resolve: true, verificationFingerprint: checkDigest };
  using f = fixture(options);
  const conductor = f.conductor();
  await conductor.tick();
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "implement",
    reason: "environment-resolve-config-changed",
    holdReason: "environment-resolve-config-changed",
    candidateCommit: candidate,
    candidateDigest: digest,
  });

  const resume = () =>
    f.store.operatorV2TaskAction(
      f.taskId,
      f.stage().revision,
      "resume",
      "operator-ui",
    );
  options.verificationFingerprint = "f".repeat(64);
  resume();
  await conductor.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "implement",
    holdReason: "environment-resolve-config-changed",
    candidateCommit: candidate,
    candidateDigest: digest,
  });
  assert.ok(!f.calls.includes("resolve"));

  options.verificationFingerprint = checkDigest;
  resume();
  await conductor.tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.stage().candidateCommit, candidate);
  assert.equal(f.calls.filter((call) => call === "resolve").length, 1);
  assert.ok(!f.calls.includes("worker"));
});

const scopeReason = "The audit module needs a corresponding update.";
const scopeEvidence = {
  paths: ["src/audit.ts"],
  reasonDigest: digest,
  reasonBytes: Buffer.byteLength(scopeReason),
};

function journalScopeRequest(f: InvestigatorFixture) {
  f.journal().push(
    { kind: "denied", reason: "no-changes", at },
    {
      kind: "scope.requested",
      status: "valid",
      ...scopeEvidence,
      notes: scopeEvidence.reasonDigest,
      at,
    },
  );
}

test("a stage record malformed during scope routing leaves the host outcome unwritten", async () => {
  let saved: ReturnType<typeof f.stage> | undefined;
  using f = fixture({
    goalConcurrency: 2,
    async runWorker(taskId) {
      if (taskId === f.taskId) throw new WorkerNeedsScopeError(scopeEvidence);
    },
    async readV2Note() {
      assert.equal(saved, undefined);
      saved = f.stage();
      f.store.withoutConductorExecution(() =>
        corruptStageCollisions(f.store, f.taskId),
      );
      return Buffer.from(scopeReason);
    },
  });
  const conductor = f.conductor();
  assert.equal(await conductor.tick(), true);
  const evidence = stageRecordOutcomeEvidence(f);

  await conductor.tick();

  assert.ok(saved);
  await assertStageRecordOutcomeContained(f, conductor, saved, evidence);
});

test("v2 routes repeated needs-scope directly to Planner and applies the consecutive Goal limit", async () => {
  let replans = 0;
  let diagnoses = 0;
  let evidence = scopeEvidence;
  const planner = replacementPlanner();
  using f = fixture({
    async runWorker() {
      throw new WorkerNeedsScopeError(evidence);
    },
    readV2Note: async () => Buffer.from(scopeReason),
    investigator: {
      async investigate() {
        diagnoses++;
        return diagnose("human");
      },
      goalPlanner: {
        ...planner,
        async run(input) {
          replans++;
          assert.deepEqual(input.replan?.scopeRequest, {
            paths: evidence.paths,
            reason: scopeReason,
          });
          return planner.run(input);
        },
      },
    },
  });
  markPlannerTask(f);
  let taskId = f.taskId;
  for (let priorReplans = 0; priorReplans <= 2; priorReplans++) {
    evidence = { ...scopeEvidence, paths: [`src/audit-${priorReplans}.ts`] };
    const conductor = f.conductor();
    await conductor.tick(); // Initialize.
    const session = f.store.v2Task(taskId)?.workSessionId;
    assert.ok(session);
    await conductor.tick(); // First scope request.
    assert.partialDeepStrictEqual(f.store.v2Task(taskId), {
      stage: "implement",
      holdReason: null,
      roundTrips: 1,
      journalAttempt: 1,
      workSessionId: session,
    });
    // A new Conductor reads the reply and the one-reply allowance from audit.
    const restarted = f.conductor();
    await restarted.tick(); // Second scope request.
    const expectsReplan = priorReplans < 2;
    assert.partialDeepStrictEqual(f.store.v2Task(taskId), {
      holdReason: expectsReplan ? "scope-replan" : "replan-limit",
      roundTrips: 1,
    });
    const routed = f.store
      .listEvents({ subjectId: taskId, limit: 50 })
      .filter(({ kind }) => kind === "task.scope-routed");
    assert.partialDeepStrictEqual(routed[0]?.data, {
      action: expectsReplan ? "replan" : "human",
      stop: { kind: "scope-recovery", code: "needs-scope" },
    });
    if (expectsReplan) {
      assert.equal(
        f.store.v2TaskOperatorView(taskId)?.wait?.nextAutomatic,
        "scope-replan",
      );
      await restarted.tick();
      const retired = f.store.taskRetirement(taskId);
      assert.equal(retired?.kind, "superseded");
      taskId = retired!.replacement.id;
    } else {
      await restarted.tick();
      assert.equal(f.store.v2Task(taskId)?.holdReason, "replan-limit");
    }
  }
  assert.equal(replans, 2);
  assert.equal(diagnoses, 0);
  assert.equal(
    f.store.workflowRead((db) => consecutiveDiagnosisReplans(db, f.goalId)),
    2,
  );
});

test("a canonical Goal exclusion sends the first needs-scope directly to Planner", async () => {
  using f = fixture({
    workerError: new WorkerNeedsScopeError(scopeEvidence),
    readV2Note: async () => Buffer.from(scopeReason),
    investigator: {
      investigate: async () => assert.fail("unexpected Investigator call"),
      goalPlanner: replacementPlanner(),
    },
  });
  markPlannerTask(f);
  f.store.editHumanGoalNote(
    f.goalId,
    f.store.getGoalNote(f.goalId)!.version,
    {
      text: "署名・監査・ハッシュは範囲外",
      change: "scope",
    },
    "operator-ui",
  );
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "implement",
    holdReason: "scope-replan",
    roundTrips: 0,
    journalAttempt: 0,
  });
  await conductor.tick();
  assert.equal(f.stage().stage, "withdrawn");
  assert.deepEqual(f.feedback, []);
});

for (const hasPr of [false, true]) {
  test(`scope replan hands off a ${hasPr ? "Planner Task with a PR" : "human-registered Task"} before launching Planner`, async () => {
    let calls = 0;
    using f = fixture({
      registerInitialTask: hasPr ? true : "operator",
      workerError: new WorkerNeedsScopeError(scopeEvidence),
      readV2Note: async () => Buffer.from(scopeReason),
      investigator: {
        goalPlanner: {
          ...replacementPlanner(),
          async run(input) {
            calls++;
            return replacementPlanner().run(input);
          },
        },
      },
    });
    const conductor = f.conductor();
    await conductor.tick();
    if (hasPr) {
      markPlannerTask(f);
      f.store.transitionV2Task(f.taskId, f.stage().revision, {
        stage: "implement",
        reason: "fixture-pr",
        prNumber: 42,
      });
    }
    await conductor.tick();
    assert.equal(f.stage().roundTrips, 1);
    await conductor.tick();
    assert.equal(f.stage().holdReason, "investigator-human");
    assert.partialDeepStrictEqual(
      f.store
        .listEvents({ subjectId: f.taskId, limit: 20 })
        .find(({ kind }) => kind === "task.scope-routed")?.data,
      { action: "human" },
    );
    await conductor.tick();
    assert.equal(calls, 0);
  });
}

test("an Executor hold set during needs-scope closes the execution", async () => {
  using f = fixture({
    async runWorker() {
      holdForDiagnosis(f, "auth-failed");
      journalScopeRequest(f);
      throw new WorkerNeedsScopeError(scopeEvidence);
    },
  });
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  assert.equal(f.stage().holdReason, "auth-failed");
  assert.partialDeepStrictEqual(f.store.recentTaskExecutions(f.taskId)[0], {
    status: "failed",
    result: { code: "no-changes" },
  });
  assert.ok(f.store.recentTaskExecutions(f.taskId)[0]?.finishedAt);
});

for (const failAudit of [false, true])
  test(`conductor hold parity: a replacement requesting the same path after a sibling resets the Goal replan count (audit failure ${failAudit})`, async () => {
    let calls = 0;
    let investigations = 0;
    const planner = replacementPlanner();
    using f = fixture({
      clock: () => Date.parse(at),
      goalConcurrency: 2,
      workerError: new WorkerNeedsScopeError(scopeEvidence),
      readV2Note: async () => Buffer.from(scopeReason),
      investigator: {
        async investigate() {
          investigations++;
          return diagnose("human");
        },
        goalPlanner: {
          ...planner,
          async run(input) {
            calls++;
            return planner.run(input);
          },
        },
      },
    });
    const conductor = await enterScopeReplan(f);
    await conductor.tick();
    const retirement = f.store.taskRetirement(f.taskId);
    assert.equal(retirement?.kind, "superseded");
    const replacement = retirement!.replacement.id;
    const count = () =>
      f.store.workflowRead((db) => consecutiveDiagnosisReplans(db, f.goalId));
    assert.equal(count(), 1);
    const sibling = secondInvestigatorTask(f);
    const ready = f.store.knownV2Task(sibling)!;
    assert.equal(
      f.store.transitionV2Task(sibling, ready.revision, {
        stage: "done",
        reason: "fixture-sibling-merged",
        baseMainCommit: base,
        candidateCommit: candidate,
        candidateDigest: digest,
      })?.stage,
      "done",
    );
    assert.equal(count(), 0);
    const restarted = f.conductor();
    await restarted.tick();
    await restarted.tick();
    assert.partialDeepStrictEqual(f.store.v2Task(replacement), {
      holdReason: null,
      roundTrips: 1,
    });
    await compareConductorHold(
      f,
      "scope-repeated",
      "repeated-scope-request",
      failAudit,
      () => restarted.tick(),
      replacement,
    );
    if (failAudit) {
      assert.equal(calls, 1);
      assert.equal(investigations, 0);
      return;
    }
    const replyRoute = f.store
      .listEvents({ subjectId: replacement, limit: 30 })
      .find(
        ({ kind, data }) =>
          kind === "task.scope-routed" &&
          (data as { action?: string }).action === "reply",
      );
    assert.ok(replyRoute);
    assert.equal(
      Object.hasOwn(replyRoute.data as Record<string, unknown>, "repeated"),
      false,
    );
    assert.equal(
      f.store.v2Task(replacement)?.holdReason,
      "repeated-scope-request",
    );
    const repeatedRoute = f.store
      .listEvents({ subjectId: replacement, limit: 30 })
      .find(({ kind }) => kind === "task.scope-routed");
    assert.equal(
      (repeatedRoute?.data as { repeated?: boolean } | undefined)?.repeated,
      true,
    );
    assert.equal(
      (repeatedRoute?.data as { action?: string } | undefined)?.action,
      "human",
    );
    await restarted.tick();
    await restarted.tick();
    assert.equal(calls, 1);
    assert.equal(investigations, 0);
  });

test("scope request at the journal attempt limit cannot reply", async () => {
  using f = fixture({
    workerError: new WorkerNeedsScopeError(scopeEvidence),
    readV2Note: async () => Buffer.from(scopeReason),
    investigator: { goalPlanner: replacementPlanner() },
  });
  markPlannerTask(f);
  const conductor = f.conductor();
  await conductor.tick();
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "implement",
    reason: "fixture-journal-limit",
    journalAttempt: MAX_V2_JOURNAL_ATTEMPT,
  });
  await conductor.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    holdReason: "scope-replan",
    journalAttempt: MAX_V2_JOURNAL_ATTEMPT,
    roundTrips: 0,
  });
});

test("scope routing leaves the Task unchanged when Goal discard starts during the note read", async () => {
  using f = fixture({
    workerError: new WorkerNeedsScopeError(scopeEvidence),
    async readV2Note() {
      // The discard origin can exist before a deferred Task withdrawal.
      f.store.workflowWrite((_db, audit) =>
        audit.append("goal.discard-authorized", "goal", f.goalId, {
          workflow: "v2",
          origin: { kind: "operator", channel: "operator-ui" },
          deferred: [f.taskId],
        }),
      );
      return Buffer.from(scopeReason);
    },
  });
  const conductor = f.conductor();
  await conductor.tick();
  const before = f.stage();
  await conductor.tick();
  assert.ok(f.store.v2GoalDiscardRequested(f.goalId));
  assert.deepEqual(f.stage(), before);
  assert.ok(
    !f.store
      .listEvents({ subjectId: f.taskId, limit: 20 })
      .some(({ kind }) => kind === "task.scope-routed"),
  );
});

test("recovered scope evidence requires an eligible Executor failure", async () => {
  using f = fixture();
  await f.conductor().tick();
  const executionId = interruptedActor(f, "task");
  f.store.finishExecution(executionId, "failed", { code: "credential-leak" });
  assert.throws(
    () =>
      f.store.recordTaskScopeRequest(
        f.taskId,
        { ...scopeEvidence, attempt: 0, executionId },
        { v2: true, recovered: true },
      ),
    { code: "invalid-transition" },
  );
  assert.ok(
    !f.store
      .listEvents({ subjectId: f.taskId, limit: 20 })
      .some(({ kind }) => kind === "task.scope-requested"),
  );
});

for (const ineligible of ["not-failed", "not-started", "non-host"] as const) {
  test(`recovered scope evidence rejects ${ineligible} execution`, async () => {
    using f = fixture();
    await f.conductor().tick();
    const { id } = f.store.createExecution({
      actor: "Executor",
      mode: "task",
      taskId: f.taskId,
      requestedBy: { kind: "host" },
    });
    f.store.startExecution(id);
    f.store.finishExecution(
      id,
      ineligible === "not-failed" ? "succeeded" : "failed",
      { code: "no-changes" },
    );
    if (ineligible === "not-started") {
      f.store.workflowWrite((db) =>
        db
          .query("UPDATE executions SET started_at = NULL WHERE id = ?")
          .run(id),
      );
    }
    if (ineligible === "non-host") {
      f.store.workflowWrite((db) =>
        db
          .query("UPDATE executions SET requested_by_json = ? WHERE id = ?")
          .run(JSON.stringify({ kind: "operator" }), id),
      );
    }
    assert.throws(
      () =>
        f.store.recordTaskScopeRequest(
          f.taskId,
          { ...scopeEvidence, attempt: 0, executionId: id },
          { v2: true, recovered: true },
        ),
      { code: "invalid-transition" },
    );
    assert.ok(
      !f.store
        .listEvents({ subjectId: f.taskId, limit: 20 })
        .some(({ kind }) => kind === "task.scope-requested"),
    );
  });
}

test("recovered scope evidence records an eligible no-changes Executor failure", async () => {
  using f = fixture();
  await f.conductor().tick();
  const executionId = interruptedActor(f, "task");
  f.store.finishExecution(executionId, "failed", { code: "no-changes" });
  assert.equal(
    f.store.recordTaskScopeRequest(
      f.taskId,
      { ...scopeEvidence, attempt: 0, executionId },
      { v2: true, recovered: true },
    ),
    true,
  );
  assert.ok(
    f.store
      .listEvents({ subjectId: f.taskId, limit: 20 })
      .some(({ kind }) => kind === "task.scope-requested"),
  );
});

async function enterScopeReplan(f: InvestigatorFixture) {
  markPlannerTask(f);
  const conductor = f.conductor();
  for (let i = 0; i < 3; i++) await conductor.tick();
  assert.equal(f.stage().holdReason, "scope-replan");
  return conductor;
}

test("a stage record malformed during a Planner replacement leaves the failure outcome unwritten", async () => {
  let saved: ReturnType<typeof f.stage> | undefined;
  let evidence: ReturnType<typeof stageRecordOutcomeEvidence> | undefined;
  using f = fixture({
    goalConcurrency: 2,
    async runWorker(taskId) {
      if (taskId === f.taskId) throw new WorkerNeedsScopeError(scopeEvidence);
    },
    readV2Note: async () => Buffer.from(scopeReason),
    investigator: {
      goalPlanner: {
        ...replacementPlanner(),
        async run() {
          saved = f.stage();
          evidence = stageRecordOutcomeEvidence(f);
          f.store.withoutConductorExecution(() =>
            corruptStageCollisions(f.store, f.taskId),
          );
          throw new GoalPlannerFailure("planner-actor-failed", true);
        },
      },
    },
  });
  const conductor = await enterScopeReplan(f);

  await conductor.tick();

  assert.ok(saved);
  assert.ok(evidence);
  await assertStageRecordOutcomeContained(f, conductor, saved, evidence);
});

for (const phase of ["authorization", "retry"] as const) {
  test(`a stage record malformed during Planner replacement ${phase} blocks its audit`, async () => {
    let executionId: string | undefined;
    let plannerCalls = 0;
    const corrupt = () => {
      executionId = f.store.requireConductorExecution().id;
      corruptStageCollisions(f.store, f.taskId);
    };
    const options: Options = {
      workerError: new WorkerNeedsScopeError(scopeEvidence),
      readV2Note: async () => Buffer.from(scopeReason),
      investigator: {
        goalPlanner: {
          ...replacementPlanner(),
          async run() {
            plannerCalls++;
            corrupt();
            throw new Error("fixture Planner failure");
          },
        },
      },
    };
    using f = fixture(options);
    const conductor = await enterScopeReplan(f);
    const saved = f.stage();
    if (phase === "authorization")
      options.currentMain = () => {
        corrupt();
        return base;
      };

    await conductor.tick();

    assert.ok(executionId);
    assert.deepEqual(f.stage(), { ...saved, collisions: -1 });
    assert.equal(plannerCalls, Number(phase === "retry"));
    assert.equal(
      recoveryEvents(f, "task.diagnosis-replan-authorized").length,
      Number(phase === "retry"),
    );
    assert.deepEqual(
      recoveryEvents(f, "task.diagnosis-replan-retry-scheduled"),
      [],
    );
    assertStageWriteRejected(f, executionId);
  });
}

for (const [failure, reason] of [
  ["main advances", "stale-planner-answer"],
  ["the Goal note changes", "stale-planner-answer"],
  ["Planner fails", "planner-actor-failed"],
  ["Planner returns invalid JSON", "invalid-json"],
  ["Planner returns the wrong answer kind", "invalid-answer"],
  ["Planner proposes a directory without a trailing slash", "directory-path"],
] as const) {
  test(`scope-replan retries when ${failure} and replaces the Task`, async () => {
    let now = Date.parse(at);
    let main = base;
    const executionIds: string[] = [];
    const planner = replacementPlanner();
    const run: typeof planner.run = async (input) => {
      executionIds.push(input.executionId);
      assert.equal(input.main, main);
      const result = await planner.run(input);
      if (executionIds.length > 1) return result;
      switch (failure) {
        case "main advances":
          main = "e".repeat(40);
          return result;
        case "the Goal note changes":
          f.store.editHumanGoalNote(
            f.goalId,
            input.note.version,
            { text: "Use the latest formatting.", change: "implementation" },
            "operator-ui",
          );
          return result;
        case "Planner fails":
          throw new Error("fixture Planner failure");
        case "Planner returns invalid JSON":
          return { ...result, answer: "{" };
        case "Planner proposes a directory without a trailing slash":
          return replacementPlanner(["docs"]).run(input);
        case "Planner returns the wrong answer kind": {
          const answer = JSON.parse(result.answer);
          answer.decision = {
            kind: "next",
            tasks: answer.decision.tasks,
            remaining: [],
          };
          return { ...result, answer: JSON.stringify(answer) };
        }
      }
    };
    using f = fixture({
      clock: () => now,
      currentMain: () => main,
      workerError: new WorkerNeedsScopeError(scopeEvidence),
      readV2Note: async () => Buffer.from(scopeReason),
      investigator: {
        investigate: async () => assert.fail("unexpected Investigator call"),
        goalPlanner: {
          ...planner,
          run,
          async validateTask(task) {
            if (task.paths.includes("docs"))
              throw new GoalPlannerFailure("directory-path");
          },
        },
      },
    });
    const conductor = await enterScopeReplan(f);
    const held = f.stage();
    await conductor.tick();
    assert.deepEqual(f.stage(), held);
    assert.equal(
      operatorNow({ store: f.store, target: "fixture" }).yourTurn.count,
      0,
    );
    assert.partialDeepStrictEqual(
      f.store
        .listEvents({ subjectId: f.taskId, limit: 30 })
        .find(({ kind }) => kind === "task.diagnosis-replan-retry-scheduled")
        ?.data,
      { executionId: executionIds[0], retryAtMs: now + BASE_RETRY_MS, reason },
    );
    assert.equal(
      f.store.workflowRead((db) => consecutiveDiagnosisReplans(db, f.goalId)),
      0,
    );
    using reopened = openTestStore(f.filename);
    const restarted = f.conductor(reopened.store);
    now += BASE_RETRY_MS - 1;
    assert.equal(await restarted.tick(), false);
    assert.equal(executionIds.length, 1);
    now++;
    await restarted.tick();
    assert.equal(new Set(executionIds).size, 2);
    assert.equal(f.store.taskRetirement(f.taskId)?.kind, "superseded");
    assert.equal(
      f.store.workflowRead((db) => consecutiveDiagnosisReplans(db, f.goalId)),
      1,
    );
  });
}

test("scope-replan hands off only after both transient Planner attempts fail", async () => {
  let now = Date.parse(at);
  let calls = 0;
  let diagnoses = 0;
  using f = fixture({
    clock: () => now,
    workerError: new WorkerNeedsScopeError(scopeEvidence),
    readV2Note: async () => Buffer.from(scopeReason),
    investigator: {
      async investigate() {
        diagnoses++;
        return diagnose("human");
      },
      goalPlanner: {
        ...replacementPlanner(),
        async run() {
          calls++;
          throw new GoalPlannerFailure("planner-actor-failed");
        },
      },
    },
  });
  const conductor = await enterScopeReplan(f);
  await conductor.tick();
  assert.equal(f.stage().holdReason, "scope-replan");
  now += BASE_RETRY_MS;
  await conductor.tick();
  assert.equal(f.stage().holdReason, "replan-retry-limit");
  assert.partialDeepStrictEqual(
    f.store
      .listEvents({ subjectId: f.taskId, limit: 30 })
      .find(({ kind }) => kind === "task.scope-replan-finished")?.data,
    {
      decision: { action: "human", reason: "replan-retry-limit" },
      lastFailure: "planner-actor-failed",
    },
  );
  await conductor.tick();
  assert.equal(calls, 2);
  assert.equal(diagnoses, 0);
});

test("scope replan rechecks the saved reason before Planner runs", async () => {
  let rejectReason = false;
  let plannerCalls = 0;
  const planner = replacementPlanner();
  using f = fixture({
    workerError: new WorkerNeedsScopeError(scopeEvidence),
    readV2Note: async () => Buffer.from(scopeReason),
    scan: async (...sources) => {
      if (rejectReason && sources.includes(scopeReason))
        throw new CredentialScanIncomplete();
    },
    investigator: {
      goalPlanner: {
        ...planner,
        async run(input) {
          plannerCalls++;
          return planner.run(input);
        },
      },
    },
  });
  const conductor = await enterScopeReplan(f);
  rejectReason = true;
  await conductor.tick();
  assert.equal(f.stage().holdReason, "scan-incomplete");
  assert.equal(plannerCalls, 0);
});

test("scope replan stops when the Planner answer contains a credential", async () => {
  using f = fixture({
    workerError: new WorkerNeedsScopeError(scopeEvidence),
    readV2Note: async () => Buffer.from(scopeReason),
    investigator: {
      goalPlanner: {
        ...replacementPlanner(),
        async run(input) {
          const result = await replacementPlanner().run(input);
          return {
            ...result,
            answer: result.answer.replace(
              "The Planner chose a different file",
              "Bearer " + "a".repeat(32),
            ),
          };
        },
      },
    },
  });
  const conductor = await enterScopeReplan(f);
  await conductor.tick();
  assert.equal(f.stage().holdReason, "credential-leak");
  assert.ok(
    !f.store
      .listEvents({ subjectId: f.taskId, limit: 20 })
      .some(({ kind }) => kind === "task.diagnosis-replan-retry-scheduled"),
  );
});

for (const when of [
  "while queued",
  "while reading main",
  "before retrying a failed answer",
  "before recording a replacement",
] as const) {
  test(`scope replan stops at the Goal limit ${when}`, async () => {
    let armed = false;
    let calls = 0;
    let investigatorCalls = 0;
    const planner = replacementPlanner();
    const reachLimit = () =>
      f.store.workflowWrite((_db, audit) => {
        for (let i = 0; i < 2; i++)
          audit.append(
            "task.diagnosis-withdraw-authorized",
            "task",
            sibling,
            {},
          );
      });
    using f = fixture({
      goalConcurrency: 2,
      workerError: new WorkerNeedsScopeError(scopeEvidence),
      readV2Note: async () => Buffer.from(scopeReason),
      onCurrentMain(options) {
        if (!armed || !options?.fresh) return;
        if (when === "while reading main" && !options.finishingWork)
          reachLimit();
        if (when === "before recording a replacement" && options.finishingWork)
          reachLimit();
      },
      investigator: {
        async investigate(input) {
          if (input.taskId === f.taskId) investigatorCalls++;
          return diagnose("human");
        },
        goalPlanner: {
          ...planner,
          async run(input) {
            calls++;
            if (when === "before retrying a failed answer") {
              reachLimit();
              throw new GoalPlannerFailure("planner-actor-failed");
            }
            return planner.run(input);
          },
        },
      },
    });
    const conductor = await enterScopeReplan(f);
    const sibling = secondInvestigatorTask(f);
    holdForDiagnosis(f, "auth-failed", sibling);
    const slots = f.slotRequests();
    if (when === "while queued") reachLimit();
    armed = true;
    await conductor.tick();
    assert.equal(f.stage().holdReason, "replan-limit");
    assert.equal(calls, when.startsWith("while") ? 0 : 1);
    const routed = f.store
      .listEvents({ subjectId: f.taskId, limit: 30 })
      .find(({ kind }) => kind === "task.scope-routed");
    assert.equal(
      (routed?.data as { repeated?: boolean } | undefined)?.repeated,
      undefined,
    );
    await conductor.tick();
    await conductor.tick();
    assert.equal(investigatorCalls, 0);
    if (when === "while queued") assert.equal(f.slotRequests(), slots);
    assert.ok(!f.store.taskRetirement(f.taskId));
    assert.ok(
      !f.store
        .listEvents({ subjectId: f.taskId, limit: 30 })
        .some(({ kind }) => kind === "task.diagnosis-replan-retry-scheduled"),
    );
  });
}

for (const failure of ["credential-leak", "retry-audit"] as const) {
  test(`scope-replan stops on ${failure} before a Planner retry`, async () => {
    let calls = 0;
    using f = fixture({
      workerError: new WorkerNeedsScopeError(scopeEvidence),
      readV2Note: async () => Buffer.from(scopeReason),
      investigator: {
        investigate: async () => assert.fail("unexpected Investigator call"),
        goalPlanner: {
          ...replacementPlanner(),
          async run() {
            calls++;
            throw new GoalPlannerFailure(
              failure === "retry-audit" ? "planner-actor-failed" : failure,
            );
          },
        },
      },
    });
    const conductor = await enterScopeReplan(f);
    if (failure === "retry-audit") {
      f.store.workflowRead((db) =>
        db.exec(`
        CREATE TEMP TRIGGER reject_replan_retry BEFORE INSERT ON events
        WHEN NEW.kind = 'task.diagnosis-replan-retry-scheduled'
        BEGIN SELECT RAISE(ABORT, 'fixture'); END
      `),
      );
      await assert.rejects(conductor.tick(), { code: "write-failed" });
      assert.equal(f.stage().holdReason, "scope-replan");
    } else {
      await conductor.tick();
      assert.equal(f.stage().holdReason, "credential-leak");
    }
    assert.equal(calls, 1);
    assert.ok(
      !f.store
        .listEvents({ subjectId: f.taskId, limit: 30 })
        .some(({ kind }) => kind === "task.diagnosis-replan-retry-scheduled"),
    );
  });
}

for (const event of ["task.scope-requested", "task.scope-routed"] as const) {
  test(`needs-scope recovers after the audit rejects ${event}`, async () => {
    let first = true;
    using f = fixture({
      async runWorker(): Promise<void> {
        if (!first) return;
        first = false;
        journalScopeRequest(f);
        throw new WorkerNeedsScopeError(scopeEvidence);
      },
      readV2Note: async () => Buffer.from(scopeReason),
      investigator: {
        investigate: async () => assert.fail("unexpected Investigator call"),
        goalPlanner: {
          ...replacementPlanner(),
          run: async () => assert.fail("unexpected Planner call"),
        },
      },
    });
    const conductor = f.conductor();
    await conductor.tick();
    f.store.workflowRead((db) =>
      db.exec(`
      CREATE TRIGGER reject_scope_audit BEFORE INSERT ON events
      WHEN NEW.kind = '${event}' BEGIN SELECT RAISE(ABORT, 'fixture'); END
    `),
    );
    await assert.rejects(conductor.tick(), { code: "write-failed" });
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "implement",
      holdReason: null,
      roundTrips: 0,
      journalAttempt: 0,
    });
    const workSessionId = f.stage().workSessionId;
    assert.deepEqual(f.feedback, []);
    const execution = f.store.recentTaskExecutions(f.taskId)[0]!;
    using reopened = openTestStore(f.filename);
    const { store } = reopened;
    const restored = event === "task.scope-requested";
    await store.recoverConductorExecutions(async () => true);
    assert.equal(store.recoverInterruptedV2Executions(), restored ? 1 : 0);
    const restarted = f.conductor(store);
    await assert.rejects(restarted.tick(), { code: "write-failed" });
    assert.equal(store.v2Task(f.taskId)?.roundTrips, 0);
    assert.deepEqual(f.feedback, []);

    using writable = openTestStore(f.filename);
    await writable.store.recoverConductorExecutions(async () => true);
    writable.store.workflowRead((db) =>
      db.exec("DROP TRIGGER reject_scope_audit"),
    );
    const resumed = f.conductor(writable.store);
    await resumed.tick();
    assert.partialDeepStrictEqual(writable.store.v2Task(f.taskId), {
      stage: "implement",
      holdReason: null,
      roundTrips: 1,
      journalAttempt: 1,
      workSessionId,
    });
    const requests = writable.store
      .listEvents({ subjectId: f.taskId, limit: 50 })
      .filter(({ kind }) => kind === "task.scope-requested");
    assert.equal(requests.length, 1);
    assert.partialDeepStrictEqual(requests[0]?.data, {
      ...scopeEvidence,
      executionId: execution.id,
      ...(restored && { recovered: true }),
    });
    await resumed.tick();
    assert.equal(writable.store.v2Task(f.taskId)?.stage, "check");
    assert.equal(f.feedback.length, 1);
  });
}

test("legacy scope hold supplies only a screened reason to Investigator", async () => {
  const scanned: unknown[] = [];
  let calls = 0;
  using f = fixture({
    readV2Note: async () => Buffer.from(scopeReason),
    scan: async (...sources) => {
      scanned.push(...sources);
    },
    investigator: {
      async investigate(input) {
        calls++;
        assert.ok(scanned.includes(scopeReason));
        assert.partialDeepStrictEqual(input.trace, {
          scopeRequest: { paths: scopeEvidence.paths, reason: scopeReason },
        });
        return diagnose("human");
      },
    },
  });
  const conductor = f.conductor();
  await conductor.tick();
  holdForDiagnosis(f, "needs-scope");
  f.journal().push({
    kind: "scope.requested",
    status: "valid",
    ...scopeEvidence,
    notes: digest,
    at,
  });
  await conductor.tick();
  assert.equal(calls, 1);
});

test("v2 recovers a valid scope journal tail after a stopped Executor", async () => {
  const journaled = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  using f = fixture({
    async runWorker(): Promise<void> {
      journalScopeRequest(f);
      journaled.resolve();
      await resume.promise;
      throw new WorkerNeedsScopeError(scopeEvidence);
    },
    readV2Note: async () => Buffer.from(scopeReason),
    investigator: {
      investigate: async () => assert.fail("unexpected Investigator call"),
    },
  });
  const conductor = f.conductor();
  await conductor.tick();
  const workSessionId = f.stage().workSessionId;
  const running = conductor.tick();
  await journaled.promise;
  const stopping = conductor.stop();
  resume.resolve();
  await Promise.all([running, stopping]);
  assert.partialDeepStrictEqual(f.store.recentTaskExecutions(f.taskId)[0], {
    status: "failed",
    result: { code: "interrupted" },
  });
  assert.equal(f.stage().roundTrips, 0);
  const started = f.store.listEvents({ subjectId: f.taskId, limit: 30 });
  assert.ok(!started.some(({ kind }) => kind === "task.scope-requested"));
  await f.conductor().tick();
  assert.partialDeepStrictEqual(f.stage(), {
    holdReason: null,
    journalAttempt: 1,
    roundTrips: 1,
    workSessionId,
  });
  const events = f.store.listEvents({ subjectId: f.taskId, limit: 30 });
  assert.partialDeepStrictEqual(
    events.find(({ kind }) => kind === "task.scope-requested")?.data,
    { recovered: true, ...scopeEvidence },
  );
  assert.ok(events.some(({ kind }) => kind === "task.scope-routed"));
});

test("v2 recovers an invalid scope journal tail as no changes", async () => {
  using f = fixture();
  await f.conductor().tick();
  interruptedActor(f, "task");
  f.journal().push(
    { kind: "denied", reason: "no-changes", at },
    {
      kind: "scope.requested",
      status: "invalid",
      cause: "invalid-json",
      at,
    },
  );
  assert.equal(f.store.recoverInterruptedV2Executions(), 1);
  await f.conductor().tick();
  assert.equal(f.stage().holdReason, "no-changes");
  assert.deepEqual(f.calls, ["current-main", "initialize"]);
});

test("v2 keeps an Executor boundary stop ahead of journaled scope evidence", async () => {
  using f = fixture({
    readV2Note: async () => assert.fail("unexpected scope recovery"),
  });
  await f.conductor().tick();
  const run = interruptedActor(f, "task");
  journalScopeRequest(f);
  f.store.finishExecution(run, "failed", { code: "credential-leak" });
  await f.conductor().tick();
  assert.equal(f.stage().holdReason, "credential-leak");
});

test("v2 recovers a recorded legacy scope failure as no changes", async () => {
  using f = fixture();
  await f.conductor().tick();
  const { id } = f.store.createExecution({
    actor: "Executor",
    mode: "task",
    taskId: f.taskId,
    requestedBy: { kind: "host" },
  });
  f.store.startExecution(id);
  f.store.finishExecution(id, "failed", { code: "needs-scope" });
  await f.conductor().tick();
  assert.equal(f.stage().holdReason, "no-changes");
  assert.deepEqual(f.calls, ["current-main", "initialize"]);
});

const vmGate = {
  name: "gate",
  argv: ["test-fixture"],
  mode: "gate",
  where: "verification-vm",
  when: ["before-ai-review"],
  inputs: ["grading/launch.sh"],
};

function checkRepository(
  change:
    | "none"
    | "definition"
    | "remove-gate"
    | "input"
    | "invalid"
    | "invalid-base"
    | "large-patch" = "none",
) {
  const root = mkdtempSync(join(tmpdir(), "conductor-checks-"));
  const git = (...args: string[]) =>
    execFileSync("/usr/bin/git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ALLOW_PROTOCOL: "",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.test",
        GIT_AUTHOR_DATE: at,
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.test",
        GIT_COMMITTER_DATE: at,
      },
    }).trim();
  const write = (path: string, content: string) => {
    const filename = join(root, path);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, content);
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet", "--template=", "--initial-branch=main");
  const declaration = (definition: object) =>
    write(
      ".agent-bootstrap/project.json",
      JSON.stringify({
        version: 1,
        checks: { definitions: [definition] },
      }),
    );
  if (change !== "none")
    declaration(change === "invalid-base" ? { ...vmGate, inputs: [] } : vmGate);
  write("grading/launch.sh", "echo enabled");
  const base = commit();
  git("switch", "--quiet", "-c", "candidate");
  if (change === "definition")
    declaration({ ...vmGate, argv: ["changed-check"] });
  if (change === "remove-gate") declaration({ ...vmGate, mode: "advisory" });
  if (change === "input") write("grading/launch.sh", "echo changed");
  if (change === "invalid") declaration({ ...vmGate, inputs: [] });
  if (change === "large-patch")
    write("grading/launch.sh", "echo changed for the fixture\n".repeat(1300));
  write("docs/example.md", "Candidate");
  const candidate = commit();
  return {
    root,
    base,
    candidatePin: { base, candidate, digest },
    gitDir: join(root, ".git"),
    main: () => git("rev-parse", "main"),
    readAt: (commit: string, path: string) => git("show", `${commit}:${path}`),
    advanceMain(path: string, content: string) {
      git("switch", "--quiet", "main");
      write(path, content);
      const head = commit();
      git("switch", "--quiet", "candidate");
      return head;
    },
    commitHead() {
      write("docs/example.md", "New candidate");
      return commit();
    },
    sameTreeHead() {
      git("commit", "--allow-empty", "-qm", "Same tree");
      return git("rev-parse", "HEAD");
    },
    [Symbol.dispose]() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const checkExit = (exitCode = 0, stdout = ""): ExecResult => ({
  status: "exited",
  exitCode,
  stdout: Buffer.from(stdout),
  stderr: new Uint8Array(),
});

function recordedChecks(
  f: Pick<ReturnType<typeof fixture>, "store" | "taskId">,
) {
  return f.store.workflowRead((db) =>
    db
      .query<{
        name: string;
        status: string;
        commit: string;
        digest: string;
        location: string;
        mode: string;
        point: string;
        rerun: number;
        code: string | null;
      }>(
        `SELECT check_name AS name, status, commit_oid AS "commit", check_digest AS digest,
      location, mode, point, rerun, json_extract(result_json, '$.code') AS code
      FROM check_runs WHERE task_id = ? ORDER BY rowid`,
      )
      .all(f.taskId),
  );
}

async function implement(f: ReturnType<typeof fixture>) {
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  assert.equal(f.stage().stage, "check");
  return conductor;
}

test("Check approval requests audit a stale displayed request without writing an approval", async () => {
  using repo = checkRepository("definition");
  using f = fixture({
    candidatePin: repo.candidatePin,
    verification: false,
    checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
  });
  const conductor = await implement(f);
  await conductor.tick();
  const before = f.stage();
  assert.equal(before.holdReason, "check-approval-required");
  f.store.workflowRead((db) =>
    db
      .query(
        `UPDATE v2_check_evidence
        SET data = json_set(data, '$.configVersion', 'stale')
        WHERE task_id = ? AND kind = 'approval' AND revision = ?`,
      )
      .run(f.taskId, before.revision),
  );
  assert.throws(
    () =>
      f.store.operatorV2TaskAction(
        f.taskId,
        Number(before.revision),
        "approve-checks",
        "cli",
      ),
    { code: "invalid-transition" },
  );
  assert.deepEqual(f.stage(), before);
  const events = f.store.listEvents({ subjectId: f.taskId, limit: 50 });
  assert.partialDeepStrictEqual(
    events.find(({ kind }) => kind === "task.hold-command-rejected")?.data,
    {
      revision: before.revision,
      request: { actor: "operator", route: "approve-checks" },
    },
  );
  assert.ok(!events.some(({ kind }) => kind === "task.operator-action"));
});

for (const [field, value, condition] of [
  ["checkApproval.head", "invalid", "malformed"],
  ["checkApproval.base", "invalid", "malformed"],
  ["checkApproval.checkDefinitionVersion", false, "malformed"],
  ["journalAttempt", null, "malformed"],
  ["origin", "concierge", "malformed"],
  ["checkApproval.head", "f".repeat(40), "stale"],
  ["checkApproval.base", "f".repeat(40), "stale"],
  ["checkApproval.reviewRuleVersion", "previous-version", "stale"],
  ["journalAttempt", 2, "stale"],
] as const) {
  test(`Check approval requests human review again for a ${condition} saved ${field}`, async () => {
    using repo = checkRepository("definition");
    using f = fixture({
      candidatePin: repo.candidatePin,
      verification: false,
      checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
      async runCheck() {
        return checkExit();
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    f.store.operatorV2TaskAction(
      f.taskId,
      f.stage().revision,
      "approve-checks",
      "cli",
    );
    const approval = f.store
      .listEvents({ subjectId: f.taskId, limit: 50 })
      .find(({ kind }) => kind === "task.operator-action")!;
    f.store.workflowRead((db) => {
      db.exec("DROP TRIGGER events_no_update");
      db.query(
        "UPDATE events SET data = json_set(data, ?, json(?)) WHERE id = ?",
      ).run("$." + field, JSON.stringify(value), approval.id);
    });
    await conductor.tick();
    assert.equal(f.stage().holdReason, "check-approval-required");
    assert.deepEqual(recordedChecks(f), []);
    const lapsed = f.store
      .listEvents({ subjectId: f.taskId, limit: 50 })
      .find(({ kind }) => kind === "task.check-approval-lapsed");
    if (condition === "malformed")
      assert.partialDeepStrictEqual(lapsed?.data, {
        approvalId: approval.id,
        reason: "approval-binding-invalid",
      });
    else assert.equal(lapsed, undefined);
    f.store.operatorV2TaskAction(
      f.taskId,
      f.stage().revision,
      "approve-checks",
      "cli",
    );
    await conductor.tick();
    assert.equal(f.stage().stage, "ai-review");
  });
}

for (const change of ["definition", "input"] as const) {
  test(`a changed Check ${change} waits for human approval before running the pinned candidate`, async () => {
    using repo = checkRepository(change);
    const commands: string[][] = [];
    using f = fixture({
      candidatePin: repo.candidatePin,
      verification: false,
      checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
      async runCheck({ command }) {
        commands.push([...command.argv]);
        return checkExit();
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    const request = f.store.v2TaskOperatorView(f.taskId)?.checkApproval;
    assert.ok(request);
    assert.equal(f.stage().holdReason, "check-approval-required");
    assert.equal(request.head, repo.candidatePin.candidate);
    assert.equal(request.base, repo.base);
    assert.equal(Boolean(request.definitionDiff), change === "definition");
    assert.deepEqual(
      request.inputsChanged,
      change === "input" ? ["grading/launch.sh"] : [],
    );
    if (change === "input") {
      assert.match(String(request.inputPatch), /-echo enabled/);
      assert.match(String(request.inputPatch), /\+echo changed/);
    }
    assert.deepEqual(recordedChecks(f), []);
    for (const action of ["approve-checks", "reject-checks"] as const) {
      for (const origin of [
        "concierge",
        "host-api",
        "agent",
        { kind: "actor", actor: "Executor" },
      ]) {
        const revision: number = Number(request.revision);
        assert.deepEqual(
          await taskReviewAction(
            f.store,
            { id: f.taskId, revision, action },
            origin,
          ),
          { error: { code: "approval-forbidden" } },
        );
        assert.throws(
          () =>
            f.store.operatorV2TaskAction(f.taskId, revision, action, origin),
          { code: "approval-forbidden" },
        );
      }
    }
    const params = {
      id: f.taskId,
      revision: Number(request.revision),
      action: "approve-checks",
    };
    assert.deepEqual(
      await taskReviewAction(
        f.store,
        { ...params, revision: Number(request.revision) - 1 },
        "operator-ui",
      ),
      {
        error: { code: "invalid-transition" },
      },
    );
    assert.ok(
      "result" in (await taskReviewAction(f.store, params, "operator-ui")),
    );
    await conductor.tick();
    assert.equal(f.stage().stage, "ai-review");
    assert.equal(f.stage().checkDigest, request.checkDefinitionVersion);
    assert.equal(
      f.store.v2MergeVersions(f.stage()).checkVersion,
      request.checkDefinitionVersion,
    );
    assert.deepEqual(commands, [
      change === "definition" ? ["changed-check"] : vmGate.argv,
    ]);
    assert.partialDeepStrictEqual(recordedChecks(f)[0], {
      name: "gate",
      status: "passed",
      location: "verification-vm",
      mode: "gate",
      point: "before-ai-review",
      commit: request.head,
    });
    assert.match(recordedChecks(f)[0]!.digest, /^[a-f0-9]{64}$/);
    await conductor.tick();
    assert.equal(f.stage().stage, "human-review");
    assert.equal(f.calls.includes("verify"), false);
  });
}

test("rejecting CheckApproval spends one round trip and feeds the rejection into revision", async () => {
  using repo = checkRepository("definition");
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
  });
  const conductor = await implement(f);
  await conductor.tick();
  f.store.operatorV2TaskAction(
    f.taskId,
    f.stage().revision,
    "reject-checks",
    "cli",
  );
  assert.equal(f.stage().stage, "implement");
  assert.equal(f.stage().roundTrips, 1);
  await conductor.tick();
  assert.ok(f.calls.includes("revise"));
  assert.match(f.feedback[0]!, /operator rejected/);
});

test("approval is invalidated on a new head or effective Check configuration", async () => {
  for (const change of ["head", "config"] as const) {
    using repo = checkRepository("input");
    let local = parseChecksConfig(
      { definitions: [{ ...vmGate, name: "local" }] },
      "local",
    );
    using f = fixture({
      candidatePin: repo.candidatePin,
      checkConfiguration: {
        gitDir: repo.gitDir,
        readLocal: () => ({ checks: local }),
      },
      async runCheck() {
        throw new Error("Unapproved check started");
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    const old = f.store.v2TaskOperatorView(f.taskId)!.checkApproval!;
    f.store.operatorV2TaskAction(
      f.taskId,
      Number(old.revision),
      "approve-checks",
      "cli",
    );
    if (change === "head") {
      const newPin = { ...repo.candidatePin, candidate: repo.commitHead() };
      f.changePin(newPin);
      f.store.transitionV2Task(f.taskId, f.stage().revision, {
        stage: "check",
        reason: "operator-resume",
        journalAttempt: 1,
        candidateCommit: newPin.candidate,
      });
    } else {
      local = parseChecksConfig(
        {
          definitions: [{ ...vmGate, name: "local", argv: ["changed-local"] }],
        },
        "local",
      );
    }
    await conductor.tick();
    const next = f.store.v2TaskOperatorView(f.taskId)!.checkApproval!;
    assert.ok(next);
    if (change === "head") assert.notEqual(next.head, old.head);
    else
      assert.notEqual(next.checkDefinitionVersion, old.checkDefinitionVersion);
    assert.deepEqual(recordedChecks(f), []);
  }
});

for (const scenario of [
  "fail",
  "flaky",
  "infra",
  "boundary",
  "scan-incomplete",
  "no-gates",
] as const) {
  test(`configured Check stage handles ${scenario} with durable evidence`, async () => {
    using repo = checkRepository();
    const definitions: object[] = [
      {
        ...vmGate,
        ...(scenario === "no-gates" ? { mode: "advisory" } : {}),
        ...(scenario === "flaky" ? { flaky: "retry-once" } : {}),
      },
    ];
    if (scenario === "boundary")
      definitions.push({ ...vmGate, name: "z-later" });
    const checks = parseChecksConfig({ definitions }, "local");
    let runs = 0;
    using f = fixture({
      candidatePin: repo.candidatePin,
      maxRetries: 2,
      checkConfiguration: {
        gitDir: repo.gitDir,
        readLocal: () => ({ checks, hostChecks: [{ name: "native" }] }),
      },
      async runCheck() {
        runs++;
        if (scenario === "infra")
          throw new VerificationCheckError("vm-start-failed");
        if (scenario === "boundary")
          return checkExit(0, `Bearer ${"x".repeat(24)}`);
        if (scenario === "scan-incomplete")
          return {
            ...checkExit(0, "partial"),
            stderr: Buffer.alloc(16 * 1024 * 1024),
          };
        return scenario === "fail" || (scenario === "flaky" && runs === 1)
          ? checkExit(1, "fixture assertion failed")
          : checkExit();
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    if (scenario === "infra") {
      for (let retry = 0; retry < 2; retry++) {
        assert.equal(f.stage().holdReason, null);
        await f.conductor().tick();
      }
      assert.equal(f.stage().roundTrips, 0);
    }
    const expected = {
      fail: ["implement", null, ["failed"]],
      flaky: ["ai-review", null, ["failed", "passed"]],
      infra: ["check", "stage-retry-limit", ["error", "error", "error"]],
      boundary: ["check", "credential-leak", ["error", "skipped"]],
      "scan-incomplete": ["check", "scan-incomplete", ["error"]],
      "no-gates": ["check", "no-gates", []],
    }[scenario];
    assert.deepEqual(
      [
        f.stage().stage,
        f.stage().holdReason,
        recordedChecks(f).map(({ status }) => status),
      ],
      expected,
    );
    assert.ok(!f.calls.includes("review"));
    assert.ok(!f.calls.includes("verify"));
    if (scenario === "boundary") assert.equal(runs, 1);
    if (scenario === "flaky")
      assert.equal(
        recoveryEvents(f, "task.recovery-attempt")[0].kind,
        "flaky-check-retry",
      );
    if (scenario === "flaky" || scenario === "infra")
      assert.deepEqual(
        recordedChecks(f).map(({ rerun }) => rerun),
        scenario === "infra" ? [0, 1, 1] : [0, 1],
      );
    if (scenario === "fail") {
      await conductor.tick();
      assert.match(f.feedback[0]!, /fixture assertion failed/);
      assert.ok(f.calls.includes("revise"));
    }
  });
}

test("a pending Planner correction discards an obsolete Check approval request", async () => {
  using repo = checkRepository("definition");
  const screening = Promise.withResolvers<void>();
  const finishScreening = Promise.withResolvers<void>();
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
    questions: [routineQuestion],
    plannerQuestion: async () => plannerAnswer(),
    async scan(source) {
      if (
        typeof source !== "string" ||
        !source.startsWith('{"definitionDiff":')
      )
        return;
      screening.resolve();
      await finishScreening.promise;
    },
  });
  const conductor = f.conductor(undefined, undefined, true);
  try {
    for (let i = 0; i < 4; i++) await conductor.tickAndWait();
    const before = f.stage();
    assert.equal(before.stage, "check");
    const [answer] = f.store.plannerAnswerHistory().entries;
    assert.ok(answer?.canOverturn);
    assert.equal(await conductor.tick(), true);
    const [running] = conductor.executions;
    assert.ok(running);
    const completed = conductor.waitForCompletion(running.executionId);
    await Promise.race([
      screening.promise,
      completed.then(() =>
        assert.fail("Check approval screening never started"),
      ),
    ]);
    assert.deepEqual(
      await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
        taskRef: answer.taskRef,
        answerEventId: answer.answerEventId,
        expectedRevision: answer.revision,
        text: "Use descending order.",
      }),
      { result: { delivery: "pending" } },
    );
    finishScreening.resolve();
    await completed;

    assert.partialDeepStrictEqual(f.stage(), {
      stage: "implement",
      holdReason: null,
      journalAttempt: before.journalAttempt + 1,
      roundTrips: before.roundTrips + 1,
      candidateCommit: null,
    });
    assert.match(f.store.v2OperatorNote(f.taskId)!, /Use descending order/);
    const approvalRequests = () =>
      f.store
        .listEvents({ subjectId: f.taskId, limit: 100 })
        .filter(({ kind }) => kind === "task.check-approval-required");
    assert.deepEqual(approvalRequests(), []);
    await conductor.tickAndWait();
    await conductor.tickAndWait();
    assert.equal(f.stage().holdReason, "check-approval-required");
    assert.equal(approvalRequests().length, 1);
    assert.ok(f.store.v2TaskOperatorView(f.taskId)?.checkApproval);
  } finally {
    finishScreening.resolve();
    await conductor.stop();
  }
});

for (const [code, holdReason] of [
  ["command-not-found", "check-command-not-found"],
  ["env-unavailable", "env-fetch-failed"],
] as const) {
  test(`configured Check holds immediately for ${code}`, async () => {
    using repo = checkRepository();
    const checks = parseChecksConfig({ definitions: [vmGate] }, "local");
    using f = fixture({
      candidatePin: repo.candidatePin,
      maxRetries: 2,
      checkConfiguration: {
        gitDir: repo.gitDir,
        readLocal: () => ({ checks }),
      },
      async runCheck() {
        throw new VerificationCheckError(
          code,
          code === "env-unavailable"
            ? { environmentFailure: "env-fetch-failed" }
            : {},
        );
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    assert.partialDeepStrictEqual(f.stage(), { stage: "check", holdReason });
    assert.deepEqual(recoveryEvents(f, "task.recovery-attempt"), []);
    assert.deepEqual(
      recordedChecks(f).map(({ status, code, rerun }) => ({
        status,
        code,
        rerun,
      })),
      [{ status: "error", code, rerun: 0 }],
    );
  });
}

test("configured Check audit faults prevent VM starts and roll back operator approval", async () => {
  for (const event of [
    "check.run-started",
    "check.vm-authorized",
    "task.operator-action",
  ]) {
    using repo = checkRepository(
      event === "task.operator-action" ? "definition" : "none",
    );
    const checks = parseChecksConfig({ definitions: [vmGate] }, "local");
    using f = fixture({
      candidatePin: repo.candidatePin,
      checkConfiguration: {
        gitDir: repo.gitDir,
        readLocal: () => ({ checks }),
      },
      async runCheck() {
        throw new Error("VM started without audit");
      },
    });
    const conductor = await implement(f);
    if (event === "task.operator-action") await conductor.tick();
    const revision = f.stage().revision;
    f.store.workflowRead((db) =>
      db.exec(
        `CREATE TEMP TRIGGER reject_check_audit BEFORE INSERT ON events
        WHEN NEW.kind = '${event}' BEGIN SELECT RAISE(ABORT, 'fixture fault'); END;`,
      ),
    );
    if (event === "task.operator-action")
      assert.throws(
        () =>
          f.store.operatorV2TaskAction(
            f.taskId,
            revision,
            "approve-checks",
            "cli",
          ),
        { code: "write-failed" },
      );
    else await assert.rejects(conductor.tick(), { code: "write-failed" });
    assert.equal(f.stage().revision, revision);
    assert.deepEqual(recordedChecks(f), []);
    assert.ok(!f.calls.includes("configured-check"));
  }
});

for (const reason of ["check-failed", "reject-checks"] as const) {
  test(`restart pins a new journal candidate after ${reason} without reusing feedback`, async () => {
    using repo = checkRepository(
      reason === "reject-checks" ? "definition" : "none",
    );
    const checks = parseChecksConfig({ definitions: [vmGate] }, "local");
    using f = fixture({
      candidatePin: repo.candidatePin,
      checkConfiguration: {
        gitDir: repo.gitDir,
        readLocal: () => (reason === "check-failed" ? { checks } : {}),
      },
      async runCheck() {
        return checkExit(1, "fixture assertion failed");
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    if (reason === "reject-checks")
      f.store.operatorV2TaskAction(
        f.taskId,
        f.stage().revision,
        "reject-checks",
        "cli",
      );
    assert.equal(f.stage().stage, "implement");
    const next = { ...repo.candidatePin, candidate: repo.commitHead() };
    f.changePin(next);
    f.journal().push({
      kind: "candidate.created",
      candidate: next.candidate,
      digest,
      at,
    });

    using reopened = openTestStore(f.filename);
    await f.conductor(reopened.store).tick();
    assert.partialDeepStrictEqual(reopened.store.v2Task(f.taskId), {
      stage: "check",
      candidateCommit: next.candidate,
    });
    assert.deepEqual(f.feedback, []);
    assert.equal(f.calls.includes("revise"), false);
  });
}

for (const drift of ["review-rules", "config", "shutdown"] as const) {
  test(`approved Check handles ${drift} between approval matching and gate start`, async () => {
    using repo = checkRepository("input");
    let localReads = 0;
    let changeAt = Infinity;
    let local = parseChecksConfig(
      { definitions: [{ ...vmGate, name: "local" }] },
      "local",
    );
    using f = fixture({
      candidatePin: repo.candidatePin,
      verification: false,
      checkConfiguration: {
        gitDir: repo.gitDir,
        readLocal() {
          if (++localReads === changeAt) {
            if (drift === "shutdown") f.stopScheduling();
            if (drift === "config")
              local = parseChecksConfig(
                {
                  definitions: [
                    { ...vmGate, name: "local", argv: ["different"] },
                  ],
                },
                "local",
              );
          }
          return { checks: local };
        },
      },
      async runCheck() {
        assert.fail("Runner started without a current binding");
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    const before = f.store.v2TaskOperatorView(f.taskId)!.checkApproval!;
    f.store.operatorV2TaskAction(
      f.taskId,
      Number(before.revision),
      "approve-checks",
      "cli",
    );
    const afterApproval = f.stage().revision;
    if (drift === "review-rules") {
      const readReviewRules = f.store.v2ReviewRulesVersion.bind(f.store);
      let reads = 0;
      f.store.v2ReviewRulesVersion = (goalId) => {
        if (++reads === 2)
          f.store.configureV2MergeVersions(
            () => ({ checkVersion: null }),
            () => ({ mode: "ai-tier", sampleRate: 0 }),
          );
        return readReviewRules(goalId);
      };
    } else {
      changeAt = localReads + 2;
    }

    await conductor.tick();
    assert.deepEqual(recordedChecks(f), []);
    assert.deepEqual(f.errors, []);
    if (drift === "shutdown") {
      assert.equal(f.stage().revision, afterApproval);
      assert.equal(f.stage().holdReason, null);
      return;
    }
    const after = f.store.v2TaskOperatorView(f.taskId)!.checkApproval!;
    assert.ok(Number(after.revision) > afterApproval);
    assert.match(String(after.inputPatch), /\+echo changed/);
    assert.notEqual(
      drift === "review-rules" ? after.reviewRuleVersion : after.configVersion,
      drift === "review-rules"
        ? before.reviewRuleVersion
        : before.configVersion,
    );
  });
}

test("an invalid candidate Check declaration is audited and fed back to the Worker", async () => {
  using repo = checkRepository("invalid");
  using f = fixture({
    candidatePin: repo.candidatePin,
    verification: false,
    checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
    async runCheck() {
      assert.fail("Invalid declaration started a Check");
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  assert.equal(f.stage().stage, "implement");
  assert.equal(f.stage().roundTrips, 1);
  assert.equal(f.stage().holdReason, null);
  assert.deepEqual(recordedChecks(f), []);
  assert.ok(
    f.store
      .listEvents({ subjectId: f.taskId, limit: 5 })
      .some(({ kind }) => kind === "task.check-feedback"),
  );

  await conductor.tick();
  assert.match(f.feedback[0]!, /Invalid candidate Check declaration/);
  assert.match(
    f.feedback[0]!,
    /checks\.definitions\[0\]\.inputs.*at least one grading input/,
  );
  assert.ok(f.calls.includes("revise"));
});

for (const layer of ["base", "candidate"] as const)
  test(`v2 surfaces a missing trigger-free VM gate on the pinned ${layer}`, async () => {
    using repo = checkRepository(layer === "base" ? "none" : "remove-gate");
    const checks = parseChecksConfig(
      {
        definitions: [{ ...vmGate, name: "conditional", triggers: ["src/"] }],
      },
      "local",
    );
    using f = fixture({
      candidatePin: repo.candidatePin,
      verification: false,
      checkConfiguration: {
        gitDir: repo.gitDir,
        readLocal: () => ({ checks }),
      },
      async runCheck() {
        assert.fail("Invalid configuration started a Check");
      },
    });
    const conductor = f.conductor();
    await conductor.tick();
    await conductor.tick();
    const hint =
      /At least one verification VM gate at each point must omit triggers/;
    if (layer === "base") {
      assert.equal(f.stage().holdReason, "check-config-invalid");
      const problem = f.store
        .listEvents({ subjectId: f.taskId, limit: 20 })
        .find(({ kind }) => kind === "task.check-config-invalid");
      assert.match(JSON.stringify(problem), hint);
    } else {
      assert.equal(f.stage().stage, "check");
      await conductor.tick();
      assert.equal(f.stage().stage, "implement");
      await conductor.tick();
      assert.match(f.feedback[0]!, hint);
    }
    assert.deepEqual(f.errors, []);
    assert.deepEqual(recordedChecks(f), []);
  });

test("a stage record malformed during Check configuration rejection rolls back the diagnostic", async () => {
  using repo = checkRepository("none");
  const checks = parseChecksConfig(
    { definitions: [{ ...vmGate, name: "conditional", triggers: ["src/"] }] },
    "local",
  );
  using f = fixture({
    candidatePin: repo.candidatePin,
    verification: false,
    checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({ checks }) },
  });
  const conductor = f.conductor();
  await conductor.tick();
  const saved = f.stage();
  corruptStageAfterAudit(f, "task.check-config-invalid");
  await conductor.tick();

  assert.deepEqual(f.stage(), saved);
  assert.deepEqual(recoveryEvents(f, "task.check-config-invalid"), []);
  assert.deepEqual(recordedChecks(f), []);
  const finished = recoveryEvents(f, "conductor.execution-finished").at(-1) as
    { executionId: string } | undefined;
  assert.ok(finished);
  assertStageWriteRejected(f, finished.executionId);
});

for (const stage of ["human-review", "merge-queue"] as const)
  test(`restarting Check from ${stage} restores the pin for invalid candidate feedback`, async () => {
    using repo = checkRepository("invalid");
    using f = fixture({
      candidatePin: repo.candidatePin,
      verification: false,
      checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
    });
    const conductor = await implement(f);
    const publishing = f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage,
      reason: "test-publish-stage",
    })!;
    f.store.transitionV2Task(
      f.taskId,
      publishing.revision,
      restartV2CheckChange(publishing),
    );
    await conductor.tick();
    assert.equal(f.stage().stage, "implement");
    await conductor.tick();
    assert.match(f.feedback[0]!, /Invalid candidate Check declaration/);
    assert.ok(f.calls.includes("revise"));
    assert.deepEqual(f.errors, []);
  });

test("the Worker only receives screened feedback from an earlier Check revision", async () => {
  using repo = checkRepository("invalid");
  using f = fixture({
    candidatePin: repo.candidatePin,
    verification: false,
    checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
  });
  const conductor = await implement(f);
  await conductor.tick();
  const marker = ["sk", "ant", "fixture".repeat(5)].join("-");
  const revision = f.stage().revision;
  f.store.workflowWrite((db) =>
    db
      .query(
        "UPDATE v2_check_evidence SET data = ? WHERE task_id = ? AND revision = ? AND kind = 'feedback'",
      )
      .run(
        JSON.stringify({ notes: JSON.stringify([marker]) }),
        f.taskId,
        revision,
      ),
  );
  await conductor.tick();
  assert.deepEqual(f.feedback, []);
  assert.equal(f.stage().holdReason, "credential-leak");
  const audit = f.store
    .listEvents({ subjectId: f.taskId, limit: 30 })
    .find(({ kind }) => kind === "task.feedback-withheld");
  assert.partialDeepStrictEqual(audit?.data, { phase: "delivery" });
  assert.ok(!JSON.stringify(audit).includes(marker));
});

for (const layer of ["base", "local"] as const)
  test(`v2 holds when the ${layer} Verification VM gate has no grading inputs`, async () => {
    using repo = checkRepository(layer === "base" ? "invalid-base" : "none");
    const checks =
      layer === "local"
        ? parseChecksConfig(
            { definitions: [{ ...vmGate, inputs: [] }] },
            "local",
          )
        : undefined;
    using f = fixture({
      candidatePin: repo.candidatePin,
      verification: false,
      checkConfiguration: {
        gitDir: repo.gitDir,
        readLocal: () => ({ checks }),
      },
    });
    const conductor = f.conductor();
    await conductor.tick();
    await conductor.tick();
    assert.equal(f.stage().holdReason, "check-config-invalid");
    assert.deepEqual(f.errors, []);
    assert.deepEqual(recordedChecks(f), []);
    const problem = f.store
      .listEvents({ subjectId: f.taskId, limit: 20 })
      .find(({ kind }) => kind === "task.check-config-invalid");
    assert.ok(problem);
    const detail = JSON.stringify(problem);
    assert.match(detail, /inputs/);
    assert.match(detail, /at least one grading input path/);
    const revision = f.stage().revision;
    await conductor.tick();
    assert.equal(f.stage().revision, revision);
  });

for (const refusal of ["configured", "incomplete"] as const)
  test(`invalid candidate feedback is withheld after a ${refusal} scan refusal`, async () => {
    const marker = "at least one grading input";
    using repo = checkRepository("invalid");
    let scanned = false;
    using f = fixture({
      candidatePin: repo.candidatePin,
      verification: false,
      checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
      async scan(...sources) {
        if (
          !sources.some(
            (source) => typeof source === "string" && source.includes(marker),
          )
        )
          return;
        scanned = true;
        if (refusal === "configured")
          throw new ClaudeRunError("credential-leak");
        if (refusal === "incomplete") throw new CredentialScanIncomplete();
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    assert.equal(f.stage().stage, "check");
    assert.equal(
      f.stage().holdReason,
      refusal === "incomplete" ? "scan-incomplete" : "credential-leak",
    );
    assert.ok(scanned);
    const audit = f.store
      .listEvents({ subjectId: f.taskId, limit: 5 })
      .find(({ kind }) => kind === "task.feedback-withheld");
    assert.partialDeepStrictEqual(audit?.data, { phase: "capture" });
    assert.ok(!JSON.stringify(audit).includes(marker));
    const stored = f.store.workflowRead((db) =>
      db
        .query(
          "SELECT data FROM v2_check_evidence WHERE task_id = ? AND kind = 'feedback'",
        )
        .get(f.taskId),
    );
    assert.equal(stored, null);
    await conductor.tick();
    assert.deepEqual(f.feedback, []);
  });

test("human approval audit identifies omitted input patches and definition diffs", async () => {
  using repo = checkRepository("large-patch");
  using f = fixture({
    candidatePin: repo.candidatePin,
    verification: false,
    checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
  });
  const conductor = await implement(f);
  await conductor.tick();
  const request = f.store.v2TaskOperatorView(f.taskId)!.checkApproval!;
  assert.deepEqual(request.inputsChanged, ["grading/launch.sh"]);
  assert.equal(request.inputPatch, null);
  assert.equal(request.inputPatchOmitted, true);
  // Exercise the operator audit with a stored request whose definition diff
  // was also omitted. The binding must still match the live configuration.
  f.store.workflowWrite((db) =>
    db
      .query(
        "UPDATE v2_check_evidence SET data = json_set(data, '$.definitionDiffOmitted', json('true')) WHERE task_id = ? AND revision = ? AND kind = 'approval'",
      )
      .run(f.taskId, Number(request.revision)),
  );
  f.store.operatorV2TaskAction(
    f.taskId,
    Number(request.revision),
    "approve-checks",
    "cli",
  );
  const approval = f.store
    .listEvents({ subjectId: f.taskId, limit: 5 })
    .find(({ kind }) => kind === "task.operator-action");
  assert.partialDeepStrictEqual(approval?.data, {
    action: "approve-checks",
    inputPatchDisplayed: false,
    definitionDiffDisplayed: false,
    checkApproval: { checkDefinitionVersion: request.checkDefinitionVersion },
  });
});

for (const previouslyApproved of [false, true]) {
  test(`resuming unreadable Check evidence requires a fresh approval (previous approval: ${previouslyApproved})`, async () => {
    using repo = checkRepository("input");
    using f = fixture({
      candidatePin: repo.candidatePin,
      verification: false,
      checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
      async runCheck() {
        return checkExit();
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    const request = f.store.v2TaskOperatorView(f.taskId)!.checkApproval!;
    assert.equal(f.stage().holdReason, "check-approval-required");
    if (previouslyApproved) {
      f.store.operatorV2TaskAction(
        f.taskId,
        f.stage().revision,
        "approve-checks",
        "cli",
      );
      // 同じ候補と設定に対する新しい要求が、古い承認に優先する。
      const renewed = f.store.transitionV2Task(f.taskId, f.stage().revision, {
        stage: "check",
        reason: "check-approval-required",
        holdReason: "check-approval-required",
      })!;
      f.store.workflowWrite((db, audit) => {
        const evidence = { ...request, revision: renewed.revision };
        audit.append(
          "task.check-approval-required",
          "task",
          f.taskId,
          evidence,
        );
        saveV2CheckEvidence(
          db,
          f.taskId,
          renewed.revision,
          "approval",
          evidence,
        );
      });
    }
    const damaged = f.stage();
    f.store.workflowWrite((db) =>
      db
        .query(
          "UPDATE v2_check_evidence SET data = json_set(data, '$.inputPatch', 7) WHERE task_id = ? AND revision = ? AND kind = 'approval'",
        )
        .run(f.taskId, damaged.revision),
    );

    const resumed = f.store.resumeV2Task(f.taskId, damaged.revision, "cli");
    assert.partialDeepStrictEqual(resumed, {
      stage: "check",
      holdReason: null,
    });
    await conductor.tick();
    assert.equal(f.stage().holdReason, "check-approval-required");
    assert.ok(f.stage().revision > damaged.revision);
    assert.deepEqual(recordedChecks(f), []);
    const fresh = f.store.v2TaskOperatorView(f.taskId)!.checkApproval!;
    assert.equal(fresh.inputPatch, request.inputPatch);
    assert.match(String(fresh.inputPatch), /\+echo changed/);
    f.store.operatorV2TaskAction(
      f.taskId,
      f.stage().revision,
      "approve-checks",
      "cli",
    );
    await conductor.tick();
    assert.equal(f.stage().stage, "ai-review");
    assert.equal(recordedChecks(f).length, 1);
  });
}

test("resuming a Check approval hold at another stage is refused", async () => {
  using repo = checkRepository("input");
  using f = fixture({
    candidatePin: repo.candidatePin,
    verification: false,
    checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
  });
  const conductor = await implement(f);
  await conductor.tick();
  assert.equal(f.stage().holdReason, "check-approval-required");
  const approvedRevision = f.stage().revision;
  f.store.workflowWrite((db) => {
    db.query(
      "UPDATE task_stages SET stage = 'ai-review', revision = revision + 1 WHERE task_id = ?",
    ).run(f.taskId);
    db.query(
      "UPDATE v2_check_evidence SET revision = revision + 1 WHERE task_id = ? AND revision = ? AND kind = 'approval'",
    ).run(f.taskId, approvedRevision);
  });
  const held = f.stage();
  assert.throws(() => f.store.resumeV2Task(f.taskId, held.revision, "cli"), {
    code: "invalid-transition",
  });
  await conductor.tick();
  assert.deepEqual(f.stage(), held);
  assert.ok(!f.calls.includes("review"));
  assert.deepEqual(recordedChecks(f), []);
  assert.partialDeepStrictEqual(
    recoveryEvents(f, "task.hold-command-rejected").at(-1),
    { revision: held.revision, request: { route: "resume" } },
  );
});

test("review-rule drift before AI review reruns gates even without CheckApproval", async () => {
  using repo = checkRepository();
  const checks = parseChecksConfig({ definitions: [vmGate] }, "local");
  using f = fixture({
    candidatePin: repo.candidatePin,
    verification: false,
    checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({ checks }) },
    async runCheck() {
      return checkExit();
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  const before = f.stage();
  assert.equal(before.stage, "ai-review");

  f.store.configureV2MergeVersions(
    () => ({ checkVersion: null }),
    () => ({ mode: "ai-tier", sampleRate: 0 }),
  );
  await conductor.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "check",
    checkDigest: null,
    candidateCommit: before.candidateCommit,
    journalAttempt: before.journalAttempt + 1,
  });
  assert.ok(!f.calls.includes("review"));
  await conductor.tick();
  assert.equal(f.stage().stage, "ai-review");
  assert.deepEqual(
    recordedChecks(f).map(({ status, rerun }) => [status, rerun]),
    [
      ["passed", 0],
      ["passed", 1],
    ],
  );
});

test("failed Check feedback omits whole lines while preserving JSON and Unicode", async () => {
  using repo = checkRepository();
  const definitions = Array.from({ length: 12 }, (_, index) => ({
    ...vmGate,
    name: `gate-${index}`,
  }));
  const checks = parseChecksConfig({ definitions }, "local");
  using f = fixture({
    candidatePin: repo.candidatePin,
    verification: false,
    checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({ checks }) },
    async runCheck() {
      return checkExit(1, "🧪".repeat(800) + '\\"');
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  await conductor.tick();
  const [notes] = f.feedback;
  assert.ok(notes);
  assert.ok(Buffer.byteLength(notes) <= FEEDBACK_BUNDLE_MAX_BYTES);
  assert.doesNotMatch(notes, /�/);
  const lines = notes
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
  assert.partialDeepStrictEqual(lines[0], {
    type: "failed-check",
    name: "gate-0",
    location: "verification-vm",
    exitCode: 1,
  });
  assert.ok(lines.some(({ tailTruncated }) => tailTruncated));
  assert.match(notes, /\[Feedback truncated\]/);
});

test("v2 legacy verification recovers its result after a transient journal read failure", async () => {
  let failRead = false;
  using f = fixture({
    verifyObservation() {
      failRead = true;
    },
    onJournalRead() {
      if (!failRead) return;
      failRead = false;
      throw new Error("transient journal read failure");
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  const held = f.stage();
  assert.equal(held.holdReason, "conductor-error");
  assert.deepEqual(
    recordedChecks(f).map(({ status }) => status),
    ["running"],
  );
  assert.equal(f.journal().at(-1)?.kind, "verification.finished");

  // Retry result recording in the same journal attempt.
  f.store.transitionV2Task(f.taskId, held.revision, {
    stage: "check",
    reason: "operator-resume",
    holdReason: null,
  });
  await f.conductor().tick();
  assert.equal(f.stage().stage, "ai-review");
  assert.deepEqual(
    recordedChecks(f).map(({ status }) => status),
    ["passed"],
  );
  assert.equal(f.calls.filter((call) => call === "verify").length, 1);
});

test("v2 Goal discard waits for a live candidate Check without an execution row", async () => {
  using repo = checkRepository("definition");
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
    async runCheck() {
      entered.resolve();
      await finish.promise;
      return checkExit();
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  f.store.operatorV2TaskAction(
    f.taskId,
    f.stage().revision,
    "approve-checks",
    "cli",
  );
  const publisher = new TaskPublisher({
    store: f.store,
    directory: f.root,
    config: { enabled: false },
    git: taskPublishGit(f.root, f.root),
    provider: githubGh(f.root, {}, async () => assert.fail("remote command")),
  });
  const checking = conductor.tick();
  try {
    await Promise.race([
      entered.promise,
      checking.then(() => assert.fail("Check did not enter the runner")),
    ]);
    assert.deepEqual(f.store.reconciliationPreview().executions, []);
    const { id, ref } = f.store.getGoal(f.goalId)!;
    const discard = () => f.store.discardV2Goal(id, ref, "operator-ui");
    assert.equal(discard().status, "discarding");
    await publisher.tick();
    assert.equal(discard().status, "discarding");
    assert.equal(f.stage().holdReason, "withdraw-pending");
    assert.deepEqual(
      recordedChecks(f).map(({ status }) => status),
      ["running"],
    );
  } finally {
    finish.resolve();
    await checking;
  }
  assert.deepEqual(
    recordedChecks(f).map(({ status }) => status),
    ["interrupted"],
  );
  await publisher.tick();
  assert.equal(f.stage().stage, "withdrawn");
  assert.equal(f.store.getGoal(f.goalId)?.status, "cancelled");
});

test("v2 Goal discard interrupts legacy verification while recovery reads its result", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  using f = fixture({
    rejectionEvidence: Buffer.from("Verification failed."),
    async onJournalNoteRead() {
      entered.resolve();
      await finish.promise;
    },
  });
  await implement(f);
  const runId = f.store.beginCheckRun({
    taskId: f.taskId,
    name: "verification",
    commit: candidate,
    digest: checkDigest,
    location: "verification-vm",
    mode: "gate",
    point: "before-ai-review",
  });
  const run = interruptedActor(f, "verification");
  f.journal().push(
    { kind: "verification.authorized", ...pin, at },
    {
      kind: "verification.finished",
      run,
      digest,
      review: "revise",
      notes: digest,
      at,
    },
  );
  f.store.finishExecution(run, "failed", { code: "verification-failed" });
  const publisher = new TaskPublisher({
    store: f.store,
    directory: f.root,
    config: { enabled: false },
    git: taskPublishGit(f.root, f.root),
    provider: githubGh(f.root, {}, async () => assert.fail("remote command")),
  });
  const recovering = f.conductor().tick();
  try {
    await Promise.race([
      entered.promise,
      recovering.then(() => assert.fail("Recovery did not read the note")),
    ]);
    const { id, ref } = f.store.getGoal(f.goalId)!;
    assert.equal(
      f.store.discardV2Goal(id, ref, "operator-ui").status,
      "discarding",
    );
    await publisher.tick();
    assert.equal(f.stage().holdReason, "withdraw-pending");
  } finally {
    finish.resolve();
    await recovering;
  }
  assert.deepEqual(
    recordedChecks(f).map(({ status }) => status),
    ["interrupted"],
  );
  assert.partialDeepStrictEqual(
    f.store
      .listEvents({ subjectId: f.taskId, limit: 10 })
      .find(({ kind }) => kind === "check.run-finished")?.data,
    { runId, status: "interrupted" },
  );
  await publisher.tick();
  assert.equal(f.stage().stage, "withdrawn");
  assert.equal(f.store.getGoal(f.goalId)?.status, "cancelled");
});

test("v2 legacy verification interrupts a stale run after operator withdrawal", async () => {
  using f = fixture({
    verifyObservation() {
      f.store.operatorV2TaskAction(
        f.taskId,
        f.stage().revision,
        "withdraw",
        "cli",
      );
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  assert.equal(f.stage().holdReason, "withdraw-pending");
  assert.deepEqual(
    recordedChecks(f).map(({ status }) => status),
    ["interrupted"],
  );
});

test("v2 legacy verification reruns after review-rule drift before AI review", async () => {
  using f = fixture();
  const conductor = await implement(f);
  await conductor.tick();
  assert.equal(f.stage().stage, "ai-review");

  f.store.configureV2MergeVersions(
    () => ({ checkVersion: checkDigest }),
    () => ({ mode: "ai-tier", sampleRate: 0 }),
  );
  await conductor.tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.stage().checkDigest, null);
  assert.ok(!f.calls.includes("review"));

  await conductor.tick();
  assert.equal(f.stage().stage, "ai-review");
  assert.equal(f.calls.filter((call) => call === "verify").length, 2);
});

test("restart restores a Check boundary hold before reevaluating stale approval", async () => {
  using repo = checkRepository("input");
  using f = fixture({
    candidatePin: repo.candidatePin,
    verification: false,
    checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
    async runCheck() {
      f.stopScheduling();
      return checkExit(0, `Bearer ${"x".repeat(24)}`);
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  f.store.operatorV2TaskAction(
    f.taskId,
    f.stage().revision,
    "approve-checks",
    "cli",
  );
  await conductor.tick();
  assert.equal(f.stage().holdReason, null);
  assert.partialDeepStrictEqual(recordedChecks(f)[0], {
    code: "credential-leak",
  });

  f.resumeScheduling();
  using reopened = openTestStore(f.filename);
  reopened.store.configureV2MergeVersions(
    () => ({ checkVersion: null }),
    () => ({ mode: "ai-tier", sampleRate: 0 }),
  );
  await f.conductor(reopened.store).tick();
  assert.equal(reopened.store.v2Task(f.taskId)?.holdReason, "credential-leak");
  assert.equal(
    reopened.store.v2TaskOperatorView(f.taskId)?.checkApproval,
    undefined,
  );
  assert.equal(f.calls.filter((call) => call === "configured-check").length, 1);
});

test("an unreadable pinned candidate is a host error without Worker feedback", async () => {
  using repo = checkRepository();
  using f = fixture({
    candidatePin: { ...repo.candidatePin, candidate: "f".repeat(40) },
    checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
  });
  const conductor = await implement(f);
  await conductor.tick();
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "check",
    holdReason: "conductor-error",
    roundTrips: 0,
  });
  assert.deepEqual(f.feedback, []);
  assert.deepEqual(recordedChecks(f), []);
});

for (const change of ["shutdown", "verification-config"] as const) {
  test(`v2 legacy verification rejects ${change} during candidate loading before authorization`, async () => {
    const options: Options = {};
    using f = fixture(options);
    const conductor = await implement(f);
    options.onCurrentCandidate = () => {
      if (change === "shutdown") f.stopScheduling();
      else options.verificationFingerprint = "f".repeat(64);
    };
    await conductor.tick();
    assert.equal(f.stage().stage, "check");
    assert.equal(
      f.stage().holdReason,
      change === "shutdown" ? null : "verification-config-changed",
    );
    assert.deepEqual(recordedChecks(f), []);
    assert.ok(!f.calls.includes("verify"));
  });
}

function savedRecoveryAttempts(store: OrchestratorStore, taskId: string) {
  const snapshot = store.workflowRead((db) => v2RecoverySnapshot(db, taskId));
  if (!snapshot) return;
  assert.ok(Array.isArray(snapshot.attempts));
  const attempts: unknown[] = snapshot.attempts;
  return attempts.map((entry) => {
    const attempt = storedObject(entry);
    assert.ok(attempt);
    return attempt;
  });
}

function recoveryEvents(f: ReturnType<typeof fixture>, kind: string) {
  return f.store.workflowRead((db) =>
    db
      .query<{ data: string }>(
        "SELECT data FROM events WHERE kind = ? AND subject_id = ? ORDER BY rowid",
      )
      .all(kind, f.taskId)
      .map(({ data }) => JSON.parse(data)),
  );
}

const automaticWaitCodes = [
  "transient-stage-retry",
  "rate-limited",
  "rate-limit",
  "host-network-outage",
] as const;

function seedAutomaticWait(
  f: ReturnType<typeof fixture>,
  stage: (typeof stages)[number],
  code: (typeof automaticWaitCodes)[number],
  condition: import("../src/local-orchestrator/workflow-store.ts").RecoveryWait["stop"]["condition"],
  journalAttempt?: number,
) {
  const now = Date.parse(at);
  const state = f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage,
    reason: "fixture",
    holdReason: code,
    baseMainCommit: base,
    candidateCommit: candidate,
    candidateDigest: digest,
    journalAttempt: 2,
    recoveryWait: {
      startedAtMs: now - 100,
      stop: { kind: "recoverable", code, deadlineMs: now + 60_000, condition },
      ...(journalAttempt === undefined
        ? {}
        : { retryFields: { journalAttempt } }),
    },
  });
  assert.ok(state);
  return state;
}

function automaticResumeAudit(f: ReturnType<typeof fixture>) {
  return f.store.workflowRead((db) =>
    db
      .query<{ kind: string; data: string }>(
        `SELECT kind, data FROM events
      WHERE subject_id IN (?, 'project') AND kind IN (
        'task.stage-changed', 'task.recovery-wait-finished',
        'project.stall-outage-probe-started', 'check.advisory-notice')
      ORDER BY rowid`,
      )
      .all(f.taskId)
      .map(({ kind, data }) => ({ kind, data: JSON.parse(data) })),
  );
}

const dueCondition = {
  kind: "time",
  hostResponseId: "fixture",
  retryAtMs: Date.parse(at),
} as const;

test("a malformed stage record cannot resume an otherwise due recovery wait", async () => {
  using f = fixture({ clock: () => Date.parse(at), observedRecovery: true });
  const saved = seedAutomaticWait(
    f,
    "implement",
    "transient-stage-retry",
    dueCondition,
    3,
  );
  assert.equal(f.store.waitingV2Tasks().length, 1);
  corruptStageCollisions(f.store, f.taskId);
  assert.deepEqual(f.store.waitingV2Tasks(), []);
  const conductor = f.conductor();
  try {
    await conductor.tick();
    await conductor.tick();
    assert.deepEqual(f.stage(), { ...saved, collisions: -1 });
    assert.deepEqual(f.calls, []);
    assert.deepEqual(recoveryEvents(f, "task.recovery-wait-finished"), []);
    assert.deepEqual(recoveryEvents(f, "task.hold-command-rejected"), [
      {
        revision: saved.revision,
        recordRevision: String(saved.revision),
        request: { actor: "host", route: "stage-record" },
      },
    ]);
  } finally {
    await conductor.stop();
  }
});

test("a stage record malformed during an expired wait stays out of the same tick's probe", async () => {
  let expireOnNextRead = false;
  using f = fixture({
    observedRecovery: true,
    clock() {
      const expired = expireOnNextRead;
      expireOnNextRead = false;
      return Date.parse(at) + (expired ? 60_000 : 0);
    },
  });
  automaticOutage(f);
  const saved = seedAutomaticWait(
    f,
    "implement",
    "transient-stage-retry",
    dueCondition,
  );
  const before = automaticResumeAudit(f);
  const readWaiting = f.store.waitingV2Tasks.bind(f.store);
  f.store.waitingV2Tasks = () => {
    const waiting = readWaiting();
    assert.equal(waiting[0]?.state.revision, saved.revision);
    f.store.waitingV2Tasks = readWaiting;
    corruptStageCollisions(f.store, f.taskId);
    expireOnNextRead = true;
    return waiting;
  };
  const reserve = f.store.reserveConductorExecution.bind(f.store);
  f.store.reserveConductorExecution = (...args) => {
    assert.notEqual(args[1].task?.taskId, f.taskId);
    return reserve(...args);
  };
  const conductor = f.conductor();
  assert.equal(await conductor.tick(), true);

  assert.deepEqual(f.stage(), { ...saved, collisions: -1 });
  assert.deepEqual(automaticResumeAudit(f), before);
  assert.equal(recoveryEvents(f, "task.hold-command-rejected").length, 1);
});

function automaticOutage(f: ReturnType<typeof fixture>) {
  return f.store.workflowWrite((_db, audit) =>
    audit.append("project.stall-outage-detected", "project", "project", {
      cause: "host-network",
      observedAt: at,
    }),
  );
}

test("a stage record malformed during probe start releases the tentative probe reservation", async () => {
  const now = Date.parse(at);
  using f = fixture({ clock: () => now, observedRecovery: true });
  const saved = seedAutomaticWait(
    f,
    "implement",
    "transient-stage-retry",
    dueCondition,
  );
  automaticOutage(f);
  corruptStageAfterAudit(f, "project.stall-outage-probe-started");

  await f.conductor().tick();

  assert.deepEqual(f.stage(), saved);
  assert.deepEqual(f.calls, []);
  assert.equal(f.store.workflowRead(latestHostOutageProbe), null);
  const finished = recoveryEvents(f, "conductor.execution-finished")[0] as
    { executionId: string } | undefined;
  assert.ok(finished);
  assertStageWriteRejected(f, finished.executionId);
});

for (const stage of stages.slice(0, 6)) {
  for (const code of automaticWaitCodes) {
    for (const timed of [true, false]) {
      const label = `automatic resume parity: wait ${stage} / ${code} / ${timed ? "time" : "condition"}`;
      test(label, async () => {
        using f = fixture({
          clock: () => Date.parse(at),
          observedRecovery: true,
        });
        const condition = timed
          ? dueCondition
          : {
              kind: "condition" as const,
              outageEventId: automaticOutage(f),
            };
        if (!timed)
          f.store.workflowWrite((_db, audit) =>
            audit.append("project.stall-outage-cleared", "project", "project", {
              cause: "host-network",
              observedAt: at,
            }),
          );
        const savedAttempt = timed ? 0 : undefined;
        const before = seedAutomaticWait(
          f,
          stage,
          code,
          condition,
          savedAttempt,
        );
        const tail = automaticResumeAudit(f).length;
        const changed = await f.conductor().tick();
        assert.equal(changed, true);
        const task = f.stage();
        const event = f.stageEvents().at(-1);
        assert.partialDeepStrictEqual(task, {
          stage,
          holdReason: null,
          journalAttempt: savedAttempt ?? before.journalAttempt,
          revision: before.revision + 1,
        });
        assert.equal(
          event.reason,
          timed ? "recovery-resumed" : "host-recovery-resumed",
        );
        const finished = recoveryEvents(f, "task.recovery-wait-finished");
        assert.partialDeepStrictEqual(finished[0], {
          originalCode: code,
          result: "resume",
        });
        assert.deepEqual(f.calls, []);
        const audit = automaticResumeAudit(f).slice(tail);
        assert.deepEqual(
          audit.map(({ kind }) => kind),
          ["task.recovery-wait-finished", "task.stage-changed"],
        );
        automaticResumeSnapshot(label, { before, task, audit });
      });
    }
  }
}

for (const savedAttempt of [undefined, 0, 4]) {
  const label = `automatic resume parity: probe saved attempt ${savedAttempt}`;
  test(label, async () => {
    using f = fixture({ clock: () => Date.parse(at), observedRecovery: true });
    const outageEventId = automaticOutage(f);
    const before = seedAutomaticWait(
      f,
      "plan",
      "transient-stage-retry",
      dueCondition,
      savedAttempt,
    );
    const tail = automaticResumeAudit(f).length;
    assert.equal(await f.conductor().tick(), true);
    const probe = f.store.workflowRead(latestHostOutageProbe)?.probe;
    const event = f
      .stageEvents()
      .find(({ reason }) => reason === "host-outage-probe-started");
    assert.ok(probe);
    assert.ok(event);
    assert.equal(probe.outageEventId, outageEventId);
    assert.equal(probe.journalAttempt, savedAttempt ?? 3);
    assert.partialDeepStrictEqual(event, {
      from: "plan",
      to: "plan",
      attempt: probe.journalAttempt,
    });
    assert.equal(event.hold, undefined);
    const audit = automaticResumeAudit(f).slice(tail, tail + 2);
    assert.deepEqual(
      audit.map(({ kind }) => kind),
      ["project.stall-outage-probe-started", "task.stage-changed"],
    );
    automaticResumeSnapshot(label, { before, probe, audit });
  });
}

for (const rejection of [false, true]) {
  for (const probe of [false, true]) {
    const route = probe ? "host-outage-probe" : "automatic-recovery";
    test(`automatic resume wiring: ${route} audit ${rejection ? "rollback" : "commits"}`, async (t) => {
      using f = fixture({
        clock: () => Date.parse(at),
        observedRecovery: true,
      });
      if (probe) automaticOutage(f);
      const before = seedAutomaticWait(
        f,
        "plan",
        "transient-stage-retry",
        dueCondition,
      );
      if (probe) {
        const { startHostOutageProbe } = taskFlowFromAnyState;
        t.mock.method(
          taskFlowFromAnyState,
          "startHostOutageProbe",
          (...[flow, params]: Parameters<typeof startHostOutageProbe>) =>
            startHostOutageProbe({ ...flow, hold: "credential-leak" }, params),
        );
      } else {
        const { resumeAutomaticRecovery } = taskFlowFromAnyState;
        t.mock.method(
          taskFlowFromAnyState,
          "resumeAutomaticRecovery",
          (...[flow, params]: Parameters<typeof resumeAutomaticRecovery>) =>
            resumeAutomaticRecovery(
              { ...flow, hold: "credential-leak" },
              params,
            ),
        );
      }
      const conductor = f.conductor();
      if (rejection) {
        f.store.workflowRead((db) =>
          db.exec(`CREATE TEMP TRIGGER reject_auto_hold BEFORE INSERT ON events
          WHEN NEW.kind = 'task.hold-command-rejected'
          BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
        );
        await assert.rejects(conductor.tick(), { code: "write-failed" });
        assert.deepEqual(f.errors, []);
      } else {
        await conductor.tick();
        assert.deepEqual(f.errors, [
          { taskId: f.taskId, code: "hold-command-rejected" },
        ]);
        using reopened = openTestStore(f.filename);
        await f.conductor(reopened.store).tick();
        assert.deepEqual(f.errors, [
          { taskId: f.taskId, code: "hold-command-rejected" },
        ]);
        assert.deepEqual(recoveryEvents(f, "task.hold-command-rejected"), [
          {
            revision: before.revision,
            stage: before.stage,
            holdReason: before.holdReason,
            request: { actor: "host", route },
          },
        ]);
      }
      assert.deepEqual(f.stage(), before);
      assert.equal(f.store.workflowRead(latestHostOutageProbe), null);
      assert.deepEqual(recoveryEvents(f, "task.recovery-wait-finished"), []);
      assert.deepEqual(f.calls, []);
    });
  }
}

for (const probe of [false, true]) {
  const route = probe ? "host-outage-probe" : "automatic-recovery";
  test(`automatic resume wiring: ${route} rechecks the selected wait`, async (t) => {
    using f = fixture({ clock: () => Date.parse(at), observedRecovery: true });
    if (probe) automaticOutage(f);
    const before = seedAutomaticWait(
      f,
      "plan",
      "transient-stage-retry",
      dueCondition,
    );
    const rejection = {
      revision: before.revision,
      stage: before.stage,
      holdReason: before.holdReason,
      request: { actor: "host", route: "advisory-boundary" },
    };
    const tail = automaticResumeAudit(f).length;
    const readWaiting = f.store.waitingV2Tasks.bind(f.store);
    const selected = t.mock.method(f.store, "waitingV2Tasks", () => {
      const waiting = readWaiting();
      assert.deepEqual(
        waiting.map(({ state }) => state),
        [before],
      );
      // 別経路の拒否で、Task の revision を変えずに待ちを読めなくする。
      f.store.workflowWrite((_db, audit) =>
        audit.append("task.hold-command-rejected", "task", f.taskId, rejection),
      );
      return waiting;
    });

    await f.conductor().tick();

    assert.equal(selected.mock.callCount(), 1);
    assert.deepEqual(f.stage(), before);
    assert.deepEqual(readWaiting(), []);
    assert.deepEqual(automaticResumeAudit(f).slice(tail), []);
    assert.deepEqual(recoveryEvents(f, "task.hold-command-rejected"), [
      rejection,
    ]);
    assert.deepEqual(f.calls, []);
  });
}

for (const corrupt of [
  "hold",
  "code",
  "revision",
  "retry-time",
  "deadline",
  "evidence",
  "condition-kind",
  "attempt",
  "resume-flag",
] as const) {
  const label = `automatic resume parity: corrupt wait ${corrupt}`;
  test(label, async () => {
    using f = fixture({ clock: () => Date.parse(at), goalConcurrency: 2 });
    const before = seedAutomaticWait(f, "plan", "rate-limit", dueCondition);
    const { wait } = f.store.waitingV2Tasks()[0]!;
    const sibling = registerFixtureTask(f, f.goalId, "Healthy Task");
    f.store.workflowWrite((_db, audit) =>
      audit.append("task.stage-changed", "task", f.taskId, {
        reason: "fixture",
        revision: before.revision - Number(corrupt === "revision"),
        hold: corrupt === "hold" ? "credential-leak" : before.holdReason,
        recoveryWait: {
          ...wait,
          ...(corrupt === "attempt" && { retryFields: { journalAttempt: 64 } }),
          ...(corrupt === "resume-flag" && { resumeRecovery: false }),
          stop: {
            ...wait.stop,
            ...(corrupt === "code" && { code: "rate-limited" }),
            ...(corrupt === "deadline" && { deadlineMs: null }),
            condition: {
              ...dueCondition,
              ...(corrupt === "retry-time" && { retryAtMs: null }),
              ...(corrupt === "evidence" && { hostResponseId: " " }),
              ...(corrupt === "condition-kind" && {
                kind: "future-condition",
                outageEventId: "future-outage",
                recovered: true,
              }),
            },
          },
        },
      }),
    );
    assert.deepEqual(f.store.waitingV2Tasks(), []);
    const conductor = f.conductor();
    assert.equal(await conductor.tick(), true);
    assert.deepEqual(f.stage(), before);
    assert.equal(f.store.v2Task(sibling)?.stage, "implement");
    const rejected = recoveryEvents(f, "task.hold-command-rejected");
    assert.equal(rejected.length, Number(!automaticResumeReference));
    assert.deepEqual(recoveryEvents(f, "task.recovery-wait-finished"), []);
    if (!automaticResumeReference) {
      assert.partialDeepStrictEqual(rejected[0], {
        request: { actor: "host", route: "automatic-recovery" },
      });
      await conductor.tick();
      assert.deepEqual(f.errors, [
        { taskId: f.taskId, code: "hold-command-rejected" },
      ]);
    }
    automaticResumeSnapshot(label, { task: before, rejected });
  });
}

function transientWorker(now: () => number) {
  return (id: string, observed: ActorResult) => {
    observed.outcome = "failed";
    observed.failure = { class: "exit-nonzero", tail: "network unavailable" };
    const classified = classifyTransientFailure(
      { outcome: "failed", timedOut: false, failureClass: "exit-nonzero" },
      {
        invocationId: id,
        gatewayQuarantined: false,
        events: [
          {
            invocationId: id,
            sandboxId: randomUUID(),
            phase: "dns",
            protocol: "udp",
            queryId: randomUUID(),
            sequence: 1,
            recordedAt: new Date(now()).toISOString(),
            qname: "fixture.invalid",
            qtype: 1,
            decision: "allow",
            reasonCode: "allowlisted-host",
            policyId: "default",
            answerIps: [],
            responseCode: "SERVFAIL",
          },
        ],
      },
      now(),
    );
    assert.equal(classified.kind, "network-transient");
    if (classified.kind === "network-transient")
      observed.networkTransient = classified;
  };
}

function addOutageTask(f: ReturnType<typeof fixture>, title: string) {
  const receipt = f.store.proposeTask(
    { ...goalAcceptanceTask(f.store.getGoal(f.goalId)!), title },
    { kind: "host" },
  );
  assert.equal(receipt.status, "registered");
  return receipt.taskId;
}

async function detectOutage(
  f: ReturnType<typeof fixture>,
  conductor: ReturnType<ReturnType<typeof fixture>["conductor"]>,
  clock: () => number,
  stageTurns = 2,
) {
  const sibling = addOutageTask(f, "Second network failure");
  for (let turn = 0; turn < 2 * stageTurns; turn++) await conductor.tick();
  for (const id of [f.taskId, sibling])
    assert.equal(f.store.v2Task(id)?.holdReason, "transient-stage-retry");
  assert.equal(
    f.store.observeTaskStalls({}, () => Math.max(Date.now(), clock())),
    true,
  );
  assert.ok(observeHostRecovery(f.store).outage);
  return sibling;
}

for (const mode of ["scope", "infrastructure", "actor failure"] as const) {
  test(`a stage record malformed during probe settlement stops the ${mode} outcome`, async () => {
    let now = Date.now();
    let probing = false;
    let workersOffline = mode === "scope";
    let observed:
      | {
          taskId: string;
          evidence: ReturnType<typeof stageRecordOutcomeEvidence>;
        }
      | undefined;
    const capture = () => {
      const { hostOutageProbe } = f.store.requireConductorExecution();
      assert.ok(hostOutageProbe);
      const { taskId } = hostOutageProbe;
      observed = { taskId, evidence: stageRecordOutcomeEvidence(f, taskId) };
    };
    using f = fixture({
      clock: () => now,
      observedRecovery: true,
      goalConcurrency: 3,
      workerObservation(id, result) {
        if (workersOffline && !probing) transientWorker(() => now)(id, result);
      },
      ...(mode === "scope" && {
        async runWorker() {
          if (!probing) return;
          capture();
          throw new WorkerNeedsScopeError(scopeEvidence);
        },
        readV2Note: async () => Buffer.from(scopeReason),
      }),
      ...(mode !== "scope" && {
        check: "infra" as const,
        verifyObservation(id, result) {
          if (!probing) {
            transientWorker(() => now)(id, result);
            return;
          }
          capture();
          if (mode === "actor failure") {
            result.outcome = "failed";
            result.failure = { class: "usage-limit", tail: "usage limited" };
          }
        },
      }),
    });
    const conductor = f.conductor();
    if (mode === "scope") {
      await detectOutage(f, conductor, () => now);
      now += 30_000;
    } else {
      for (let turn = 0; turn < 3; turn++) await conductor.tick();
      const retry = f.store.v2TaskOperatorView(f.taskId)?.recoveryWait?.stop
        .condition;
      assert.ok(retry?.kind === "time");
      addOutageTask(f, "First Executor network fault");
      addOutageTask(f, "Second Executor network fault");
      now += 100;
      workersOffline = true;
      for (let turn = 0; turn < 4; turn++) await conductor.tick();
      assert.equal(
        f.store.observeTaskStalls({}, () => Math.max(Date.now(), now)),
        true,
      );
      now = retry.retryAtMs;
    }
    // 結果の入り口では正しい行を返し、probe 枠の終了監査を書いた時点で壊す。
    // SQLite の整数には入るが、段階の回数としては範囲外の値を使う。
    const guard = f.store.workflowRead((db) => {
      const row = db
        .query<{ sql: string }>(
          "SELECT sql FROM sqlite_schema WHERE name = 'task_stages_revision_update'",
        )
        .get()!;
      db.exec(`DROP TRIGGER task_stages_revision_update;
        CREATE TEMP TRIGGER corrupt_probe_stage AFTER INSERT ON events
        WHEN NEW.kind = 'project.stall-outage-probe-finished'
        BEGIN
          UPDATE task_stages SET collisions = 9007199254740992
          WHERE task_id = json_extract(NEW.data, '$.taskId');
        END;`);
      return row.sql;
    });
    try {
      probing = true;
      await conductor.tick();
    } finally {
      f.store.workflowRead((db) => {
        db.exec("DROP TRIGGER corrupt_probe_stage");
        db.exec(guard);
      });
    }
    assert.ok(observed);
    const { taskId, evidence } = observed;
    const { probe, finished, result, retryAtMs } = f.store.workflowRead(
      latestHostOutageProbe,
    )!;
    assert.equal(probe.taskId, taskId);
    assert.equal(finished, 1);
    assert.equal(result, "failed");
    assert.equal(retryAtMs, now + 120_000);
    assert.partialDeepStrictEqual(f.store.v2Task(taskId), {
      revision: probe.revision,
      collisions: 9007199254740992,
      holdReason: null,
    });
    assert.deepEqual(stageRecordOutcomeEvidence(f, taskId), evidence);
    assert.partialDeepStrictEqual(
      f.store
        .listEvents({ subjectId: taskId, limit: 30 })
        .find(({ kind }) => kind === "task.hold-command-rejected")?.data,
      { request: { actor: "host", route: "stage-record" } },
    );
    assert.ok(observeHostRecovery(f.store).outage);
    const sibling = f.store
      .waitingV2Tasks()
      .find(
        ({ state, wait }) =>
          state.taskId !== taskId && wait.stop.code === "transient-stage-retry",
      );
    assert.ok(sibling);
    now = retryAtMs;
    probing = workersOffline = false;
    assert.equal(await conductor.tick(), true);
    const nextProbe = f.store.workflowRead(latestHostOutageProbe)!;
    assert.notEqual(nextProbe.probe.executionId, probe.executionId);
    assert.equal(nextProbe.probe.taskId, sibling.state.taskId);
  });
}

for (const action of ["reply", "replan", "audit-failure"] as const) {
  test(`a scope request in a host outage probe routes to ${action}`, async () => {
    let now = Date.now();
    let online = false;
    let probedTask: string | undefined;
    let replans = 0;
    const planner = replacementPlanner();
    using f = fixture({
      clock: () => now,
      observedRecovery: true,
      goalConcurrency: 3,
      workerObservation(id, observed) {
        if (!online) transientWorker(() => now)(id, observed);
      },
      async runWorker(taskId): Promise<void> {
        if (!online) return;
        probedTask = taskId;
        const state = f.store.knownV2Task(taskId)!;
        const reasonDigest = await f.saveV2Note(
          taskId,
          state.journalAttempt,
          scopeReason,
        );
        throw new WorkerNeedsScopeError({ ...scopeEvidence, reasonDigest });
      },
      investigator: {
        investigate: async () => assert.fail("Unexpected Investigator call"),
        goalPlanner: {
          ...planner,
          async run(input) {
            replans++;
            assert.deepEqual(input.replan?.scopeRequest, {
              paths: scopeEvidence.paths,
              reason: scopeReason,
            });
            return planner.run(input);
          },
        },
      },
    });
    if (action === "replan") {
      f.store.editHumanGoalNote(
        f.goalId,
        f.store.getGoalNote(f.goalId)!.version,
        {
          text: "署名・監査・ハッシュは範囲外",
          change: "scope",
        },
        "operator-ui",
      );
    }
    const conductor = f.conductor();
    const sibling = await detectOutage(f, conductor, () => now);
    for (const id of [f.taskId, sibling]) markPlannerTask(f, id);
    online = true;
    now += 30_000;
    if (action === "audit-failure") {
      f.store.workflowRead((db) =>
        db.exec(`CREATE TEMP TRIGGER reject_scope_wait BEFORE INSERT ON events
          WHEN NEW.kind = 'task.recovery-wait-finished'
          BEGIN SELECT RAISE(ABORT, 'injected wait audit failure'); END`),
      );
      await assert.rejects(conductor.tick(), { code: "write-failed" });
      assert.ok(observeHostRecovery(f.store).outage);
      assert.equal(f.store.workflowRead(latestHostOutageProbe)?.finished, 0);
      assert.equal(f.store.v2Task(probedTask!)?.roundTrips, 0);
      assert.equal(
        f.store
          .listEvents({ subjectId: probedTask!, limit: 30 })
          .some(({ kind }) => kind === "task.scope-routed"),
        false,
      );
      return;
    }

    assert.equal(await conductor.tick(), true);
    const { probe, result } = f.store.workflowRead(latestHostOutageProbe)!;
    assert.equal(probe.taskId, probedTask);
    assert.equal(result, "succeeded");
    assert.equal(observeHostRecovery(f.store).outage, undefined);
    const state = f.store.knownV2Task(probe.taskId)!;
    assert.equal(state.holdReason, action === "reply" ? null : "scope-replan");
    assert.equal(state.roundTrips, action === "reply" ? 1 : 0);
    const events = f.store.listEvents({ subjectId: probe.taskId, limit: 30 });
    assert.partialDeepStrictEqual(
      events.find(({ kind }) => kind === "task.recovery-wait-finished")?.data,
      { result: "resume", originalCode: "transient-stage-retry" },
    );
    if (action === "reply") {
      assert.ok(f.store.workflowRead((db) => v2CheckFeedback(db, state)));
    } else {
      const restarted = f.conductor();
      for (let turn = 0; turn < 3 && replans === 0; turn++)
        await restarted.tick();
      assert.equal(replans, 1);
      assert.equal(f.store.taskRetirement(probe.taskId)?.kind, "superseded");
    }
  });
}

for (const result of [
  "rebuild",
  "recheck",
  "boundary",
  "rebuild-audit-failure",
] as const) {
  test(`a host outage probe audits the end of its wait on ${result}`, async () => {
    let now = Date.now();
    const options: Options = {
      clock: () => now,
      observedRecovery: true,
      goalConcurrency: 3,
      ...(result === "recheck"
        ? { reviewerObservation: transientWorker(() => now) }
        : { workerObservation: transientWorker(() => now) }),
    };
    using f = fixture(options);
    const conductor = f.conductor();
    const sibling = await detectOutage(
      f,
      conductor,
      () => now,
      result === "recheck" ? 4 : 2,
    );
    delete options.workerObservation;
    if (result === "boundary") {
      options.workerError = new ClaudeRunError("credential-leak");
    } else if (result === "recheck") {
      f.store.v2ReviewRulesVersion = () => digest;
    } else {
      for (const taskId of [f.taskId, sibling]) {
        const state = f.store.knownV2Task(taskId)!;
        f.store.workflowWrite((_db, audit) =>
          audit.append("task.operator-action", "task", taskId, {
            action: "rebuild",
            journalAttempt: state.journalAttempt + 1,
          }),
        );
      }
    }
    if (result === "rebuild-audit-failure") {
      f.store.workflowRead((db) =>
        db.exec(`CREATE TEMP TRIGGER reject_rebuild_wait BEFORE INSERT ON events
          WHEN NEW.kind = 'task.recovery-wait-finished'
          BEGIN SELECT RAISE(ABORT, 'injected wait audit failure'); END`),
      );
    }
    now += 30_000;
    if (result === "rebuild-audit-failure") {
      await assert.rejects(conductor.tick(), { code: "write-failed" });
    } else {
      assert.equal(await conductor.tick(), true);
    }
    const { probe, finished } = f.store.workflowRead(latestHostOutageProbe)!;
    const state = f.store.knownV2Task(probe.taskId)!;
    assert.ok(observeHostRecovery(f.store).outage);
    const events = f.store.listEvents({ subjectId: probe.taskId, limit: 30 });
    const finish = events.filter(
      ({ kind }) => kind === "task.recovery-wait-finished",
    );
    if (result === "rebuild-audit-failure") {
      assert.equal(finished, 0);
      assert.equal(finish.length, 0);
      assert.equal(state.revision, probe.revision);
      assert.equal(
        events.some(({ kind }) => kind === "task.base-updated"),
        false,
      );
      return;
    }
    assert.equal(finished, 1);
    assert.equal(finish.length, 1);
    assert.partialDeepStrictEqual(finish[0]?.data, {
      result: result === "boundary" ? "human" : "resume",
      originalCode: "transient-stage-retry",
    });
    assert.equal(
      state.holdReason,
      result === "boundary" ? "credential-leak" : null,
    );
    assert.equal(state.revision, probe.revision + 1);
    if (result === "recheck") {
      assert.equal(state.stage, "check");
      assert.equal(state.journalAttempt, probe.journalAttempt + 1);
    }
  });
}

for (const saved of [undefined, 0]) {
  test(`outage probe checks the question at its journal attempt (saved=${saved})`, () => {
    using f = fixture({ clock: () => Date.parse(at) });
    const state = seedAutomaticWait(
      f,
      "implement",
      "transient-stage-retry",
      dueCondition,
      saved,
    );
    const wait = f.store.waitingV2Tasks()[0]!.wait;
    const pending = () =>
      f.store.workflowRead((db) => outageProbeQuestionPending(db, state, wait));
    assert.equal(pending(), false);
    f.store.workflowWrite((db, audit) =>
      saveExecutorQuestion(
        db,
        audit,
        { ...state, journalAttempt: saved ?? state.journalAttempt + 1 },
        routineQuestion,
      ),
    );
    assert.equal(pending(), true);
  });
}

test("a pending Executor question leaves the outage probe to another Task", async () => {
  let now = Date.now();
  let online = false;
  const workers: string[] = [];
  using f = fixture({
    clock: () => now,
    observedRecovery: true,
    goalConcurrency: 3,
    async runWorker(taskId) {
      if (online) workers.push(taskId);
    },
    workerObservation(id, observed) {
      if (!online) transientWorker(() => now)(id, observed);
    },
  });
  const conductor = f.conductor();
  addOutageTask(f, "Second Executor network fault");
  addOutageTask(f, "Third Executor network fault");
  for (let turn = 0; turn < 6; turn++) await conductor.tick();
  const waiting = f.store.waitingV2Tasks();
  assert.equal(waiting.length, 3);
  const blocked = waiting[0]!.state.taskId;
  const other = waiting[1]!.state.taskId;
  const state = f.store.knownV2Task(blocked)!;
  f.store.workflowWrite((db, audit) =>
    saveExecutorQuestion(
      db,
      audit,
      { ...state, journalAttempt: state.journalAttempt + 1 },
      routineQuestion,
    ),
  );
  assert.equal(
    f.store.observeTaskStalls({}, () => Math.max(Date.now(), now)),
    true,
  );
  assert.ok(observeHostRecovery(f.store).outage);
  now += 30_000;
  online = true;
  assert.equal(await conductor.tick(), true);
  assert.deepEqual(workers, [other]);
  assert.equal(
    f.store.workflowRead(latestHostOutageProbe)?.probe.taskId,
    other,
  );
  assert.equal(observeHostRecovery(f.store).outage, undefined);
});

test("the stall monitor reevaluates an outage when the only retry is awaiting a question", async () => {
  let now = Date.now();
  let online = false;
  using f = fixture({
    clock: () => now,
    observedRecovery: true,
    goalConcurrency: 3,
    workerObservation(id, observed) {
      if (!online) transientWorker(() => now)(id, observed);
    },
    plannerQuestion: async () => plannerAnswer(),
  });
  const conductor = f.conductor();
  const sibling = await detectOutage(f, conductor, () => now);
  f.store.operatorV2TaskAction(
    sibling,
    f.store.v2Task(sibling)!.revision,
    "withdraw",
    "operator-ui",
  );
  const state = f.stage();
  f.store.workflowWrite((db, audit) =>
    saveExecutorQuestion(
      db,
      audit,
      { ...state, journalAttempt: state.journalAttempt + 1 },
      routineQuestion,
    ),
  );
  now += 30_000;
  online = true;
  await conductor.tick();
  assert.equal(f.store.workflowRead(latestHostOutageProbe), null);
  assert.equal(f.stage().revision, state.revision);
  assert.equal(
    f.store.observeTaskStalls({}, () => now),
    true,
  );
  assert.equal(observeHostRecovery(f.store).outage, undefined);
  for (let turn = 0; turn < 3 && !f.calls.includes("ask-planner"); turn++)
    await conductor.tick();
  assert.ok(f.calls.includes("ask-planner"));
});

for (const savedAttempt of [undefined, MAX_V2_JOURNAL_ATTEMPT]) {
  test(`the stall monitor uses the journal limit for a probe (saved=${savedAttempt})`, () => {
    const now = Date.parse(at);
    using f = fixture({ clock: () => now, observedRecovery: true });
    const outageEventId = automaticOutage(f);
    const state = seedAutomaticWait(
      f,
      "plan",
      "transient-stage-retry",
      dueCondition,
      savedAttempt,
    );
    const wait = f.store.waitingV2Tasks()[0]!.wait;
    assert.ok(
      f.store.transitionV2Task(f.taskId, state.revision, {
        stage: "plan",
        reason: "fixture",
        journalAttempt: MAX_V2_JOURNAL_ATTEMPT,
        recoveryWait: wait,
      }),
    );
    f.store.workflowWrite((_db, audit) => {
      const executionId = "prior-probe";
      audit.append("project.stall-outage-probe-started", "project", "project", {
        executionId,
        taskId: f.taskId,
        outageEventId,
        outageDeadlineMs: now + 60_000,
      });
      audit.append(
        "project.stall-outage-probe-finished",
        "project",
        "project",
        {
          executionId,
          result: "failed",
        },
      );
    });
    f.store.observeTaskStalls({}, () => now);
    assert.equal(
      Boolean(observeHostRecovery(f.store).outage),
      savedAttempt !== undefined,
    );
  });
}

for (const questionCount of [1, 2]) {
  test(`the stall monitor clears an outage after a failed probe with pending questions (${questionCount} Tasks)`, async () => {
    let now = Date.now();
    using f = fixture({
      clock: () => now,
      observedRecovery: true,
      goalConcurrency: 3,
      workerObservation: transientWorker(() => now),
    });
    const conductor = f.conductor();
    const sibling = await detectOutage(f, conductor, () => now);
    const outageId = observeHostRecovery(f.store).outage!.id;

    now += 30_000;
    assert.equal(await conductor.tick(), true);
    const failed = f.store.workflowRead(latestHostOutageProbe);
    assert.ok(failed && failed.retryAtMs !== null);
    assert.partialDeepStrictEqual(failed, { finished: 1, result: "failed" });
    assert.equal(failed.probe.ordinal, 1);
    assert.ok(now < failed.retryAtMs && now < failed.probe.deadlineMs);
    assert.equal(observeHostRecovery(f.store).outage?.id, outageId);

    for (const taskId of [f.taskId, sibling]) {
      const state = f.store.knownV2Task(taskId)!;
      assert.equal(state.holdReason, "transient-stage-retry");
      if (questionCount === 1 && taskId !== failed.probe.taskId) {
        assert.equal(
          f.store.operatorV2TaskAction(
            taskId,
            state.revision,
            "withdraw",
            "operator-ui",
          )?.holdReason,
          "withdraw-pending",
        );
        continue;
      }
      f.store.workflowWrite((db, audit) =>
        saveExecutorQuestion(
          db,
          audit,
          { ...state, journalAttempt: state.journalAttempt + 1 },
          routineQuestion,
        ),
      );
    }

    assert.equal(
      f.store.observeTaskStalls({}, () => now),
      true,
    );
    const recovery = observeHostRecovery(f.store);
    assert.equal(recovery.outage, undefined);
    assert.ok(recovery.recoveredOutageEventIds?.includes(outageId));
  });
}

for (const failedProbe of [false, true]) {
  test(`Operator resumes preserve host outage probes ${failedProbe ? "during backoff" : "before the first probe"}`, async () => {
    let now = Date.now();
    let online = false;
    using f = fixture({
      clock: () => now,
      observedRecovery: true,
      goalConcurrency: 3,
      workerObservation(id, observed) {
        if (!online) transientWorker(() => now)(id, observed);
      },
    });
    const conductor = f.conductor();
    const sibling = await detectOutage(f, conductor, () => now);
    const retained = addOutageTask(f, "Wait for the network to recover");
    assert.equal(await conductor.tick(), true);
    assert.equal(f.store.v2Task(retained)?.holdReason, "host-network-outage");
    const initialRetry = f.store.v2TaskOperatorView(f.taskId)!.recoveryWait!
      .stop.condition;
    assert.ok(initialRetry.kind === "time");
    let due = initialRetry.retryAtMs;
    if (failedProbe) {
      now = due;
      assert.equal(await conductor.tick(), true);
      due = f.store.workflowRead(latestHostOutageProbe)!.retryAtMs!;
    }

    using operator = openTestStore(f.filename);
    operator.store.configureWorkflow("v2");
    for (const id of [f.taskId, sibling]) {
      const before = f.store.v2TaskOperatorView(id)!;
      const resumed = operator.store.resumeV2Task(
        id,
        Number(before.revision),
        "operator-ui",
      );
      assert.partialDeepStrictEqual(resumed, {
        holdReason: "transient-stage-retry",
        journalAttempt: before.journalAttempt,
        revision: before.revision + 1,
      });
      assert.deepEqual(
        f.store.v2TaskOperatorView(id)?.recoveryWait,
        before.recoveryWait,
      );
      const events = f.store.listEvents({ subjectId: id, limit: 20 });
      assert.ok(events.some(({ kind }) => kind === "task.operator-action"));
      assert.ok(
        events.every(({ kind }) => kind !== "task.recovery-wait-finished"),
      );
    }

    online = true;
    now = due - 1;
    assert.equal(await conductor.tick(), false);
    now++;
    assert.equal(await conductor.tick(), true);
    const probe = f.store.workflowRead(latestHostOutageProbe)!;
    assert.equal(probe.finished, 1);
    assert.equal(probe.probe.ordinal, failedProbe ? 2 : 1);
    assert.equal(f.store.v2Task(probe.probe.taskId)?.stage, "check");
    assert.equal(observeHostRecovery(f.store).outage, undefined);
    assert.equal(await conductor.tick(), true);
    assert.equal(await conductor.tick(), true);
    for (const id of [f.taskId, sibling, retained])
      assert.equal(f.store.v2Task(id)?.holdReason, null);
  });
}

for (const discardGoal of [false, true]) {
  test(`outage recovery continues after a failed probe and ${discardGoal ? "Goal discard" : "withdrawal of all retry candidates"}`, async () => {
    let now = Date.now();
    let online = false;
    using f = fixture({
      clock: () => now,
      observedRecovery: true,
      goalConcurrency: 3,
      workerObservation(id, observed) {
        if (!online) transientWorker(() => now)(id, observed);
      },
    });
    const conductor = f.conductor();
    const sibling = await detectOutage(f, conductor, () => now);
    const outageId = observeHostRecovery(f.store).outage!.id;
    const retainedGoal = approveAnotherGoal(f, "Wait for the network");
    const [retained] = f.store.listTasks(retainedGoal);
    assert.ok(retained);
    assert.equal(await conductor.tick(), true);
    const wait = f.store.v2TaskOperatorView(retained.id)?.recoveryWait;
    assert.ok(wait);
    assert.equal(wait.stop.code, "host-network-outage");

    now += 30_000;
    assert.equal(await conductor.tick(), true);
    const failed = f.store.workflowRead(latestHostOutageProbe);
    assert.ok(failed?.finished && failed.retryAtMs !== null);
    assert.ok(failed.retryAtMs > now);
    assert.equal(
      f.store.v2Task(failed.probe.taskId)?.holdReason,
      "transient-stage-retry",
    );
    if (discardGoal) {
      const { id, ref } = f.store.getGoal(f.goalId)!;
      assert.equal(
        f.store.discardV2Goal(id, ref, "operator-ui").status,
        "discarding",
      );
    } else {
      const withdraw = (id: string) =>
        f.store.operatorV2TaskAction(
          id,
          f.store.v2Task(id)!.revision,
          "withdraw",
          "operator-ui",
        );
      assert.equal(withdraw(f.taskId)?.holdReason, "withdraw-pending");
      assert.equal(
        f.store.observeTaskStalls({}, () => now),
        false,
      );
      assert.equal(observeHostRecovery(f.store).outage?.id, outageId);
      assert.equal(withdraw(sibling)?.holdReason, "withdraw-pending");
    }

    now++;
    assert.ok(now < wait.stop.deadlineMs && now < failed.retryAtMs);
    assert.equal(
      f.store.observeTaskStalls({}, () => now),
      true,
    );
    assert.equal(observeHostRecovery(f.store).outage, undefined);
    assert.ok(
      observeHostRecovery(f.store).recoveredOutageEventIds?.includes(outageId),
    );
    online = true;
    assert.equal(await conductor.tick(), true);
    assert.equal(f.store.v2Task(retained.id)?.holdReason, null);
    assert.equal(await conductor.tick(), true);
    assert.equal(f.store.v2Task(retained.id)?.stage, "implement");
    assert.equal(
      f.store.workflowRead(latestHostOutageProbe)?.probe.executionId,
      failed.probe.executionId,
    );
  });
}

test("host outage probes grow their interval without rewriting failed executions or charging recovery", async () => {
  let now = Date.now();
  let online = false;
  let probing = false;
  const failed: string[] = [];
  using f = fixture({
    clock: () => now,
    observedRecovery: true,
    goalConcurrency: 3,
    workerObservation(id, observed) {
      if (online) return;
      failed.push(id);
      if (probing) now += 1_000;
      transientWorker(() => now)(id, observed);
    },
  });
  const initial = f.conductor();
  const sibling = await detectOutage(f, initial, () => now);
  const retained = addOutageTask(f, "Wait for host recovery");
  assert.equal(await initial.tick(), true);
  assert.equal(f.store.v2Task(retained)?.holdReason, "host-network-outage");
  const original = f.store.v2TaskOperatorView(f.taskId)!;
  const waiting = new Map(
    [f.taskId, sibling].map((id) => [
      id,
      {
        state: f.store.knownV2Task(id)!,
        usage: f.store.v2TaskOperatorView(id)?.recoveryUsage,
      },
    ]),
  );
  const due = original.recoveryWait?.stop.condition;
  assert.equal(due?.kind, "time");
  now = due.retryAtMs;
  probing = true;
  let conductor = initial;
  using restarting = openTestStore(f.filename, undefined, {
    maxActiveTasksPerGoal: 3,
  });
  restarting.store.configureWorkflow("v2");
  for (const delay of [120_000, 60_000, 120_000]) {
    assert.equal(await conductor.tick(), true);
    const probe = f.store.workflowRead(latestHostOutageProbe)!;
    const attempted = f.store.knownV2Task(probe.probe.taskId)!;
    const original = waiting.get(attempted.taskId)!;
    assert.equal(probe.retryAtMs, now + delay);
    assert.equal(attempted.holdReason, "transient-stage-retry");
    assert.equal(attempted.journalAttempt, original.state.journalAttempt);
    assert.equal(attempted.roundTrips, 0);
    assert.deepEqual(
      f.store.v2TaskOperatorView(attempted.taskId)?.recoveryUsage,
      original.usage,
    );
    assert.equal(
      f.store.observeTaskStalls({}, () => now),
      false,
    );
    // Reopen before the next deadline, including after the original retry windows.
    conductor = f.conductor(restarting.store);
    now += delay - 1;
    assert.equal(await conductor.tick(), false);
    now++;
  }
  online = true;
  assert.equal(await conductor.tick(), true);
  const succeeded = f.store.workflowRead(latestHostOutageProbe)!.probe.taskId;
  assert.equal(f.store.v2Task(succeeded)?.stage, "check");
  assert.equal(observeHostRecovery(f.store).outage, undefined);
  assert.equal(
    f.store.observeTaskStalls({}, () => now),
    false,
  );
  assert.partialDeepStrictEqual(
    f.store
      .listEvents({ subjectId: "project", limit: 20 })
      .find(({ kind }) => kind === "project.stall-outage-cleared")?.data,
    { reason: "probe-succeeded" },
  );
  for (const id of failed)
    assert.equal(f.store.getExecution(id)?.status, "failed");
  assert.equal(failed.length, 5);
  for (const [id, original] of waiting)
    assert.deepEqual(
      f.store.v2TaskOperatorView(id)?.recoveryUsage,
      original.usage,
    );
  await conductor.tick();
  await conductor.tick();
  for (const id of [sibling, retained])
    assert.equal(f.store.v2Task(id)?.holdReason, null);
  assert.equal(
    f.store
      .listEvents({ subjectId: "project", limit: 20 })
      .filter(({ kind }) => kind === "project.stall-outage-probe-started")
      .length,
    4,
  );
});

test("a host outage probe charges Reviewer revise and preserves the round-trip limit", async () => {
  let now = Date.now();
  let online = false;
  let reviewed: string | undefined;
  using f = fixture({
    clock: () => now,
    observedRecovery: true,
    goalConcurrency: 3,
    maxRetries: 1,
    review: "revise",
    reviewerObservation(id, observed) {
      if (online) reviewed = id;
      else transientWorker(() => now)(id, observed);
    },
  });
  const conductor = f.conductor();
  await detectOutage(f, conductor, () => now, 4);
  const retained = addOutageTask(f, "Wait for Reviewer recovery");
  assert.equal(await conductor.tick(), true);
  assert.equal(f.store.v2Task(retained)?.holdReason, "host-network-outage");
  now += 30_000;
  online = true;
  assert.equal(await conductor.tick(), true);
  assert.equal(f.store.getExecution(reviewed!)?.status, "succeeded");
  assert.equal(observeHostRecovery(f.store).outage, undefined);
  const task = f.store.knownV2Task(
    f.store.workflowRead(latestHostOutageProbe)!.probe.taskId,
  )!;
  assert.partialDeepStrictEqual(task, {
    stage: "implement",
    roundTrips: 1,
    holdReason: "round-trip-limit",
  });
  assert.ok(f.store.workflowRead((db) => v2CheckFeedback(db, task)));
  await conductor.tick();
  await conductor.tick();
  assert.equal(f.store.v2Task(retained)?.holdReason, null);
  assert.equal(f.store.v2Task(task.taskId)?.holdReason, "round-trip-limit");
});

test("a host outage probe adopts a successful candidate after the wait deadline", async () => {
  let now = Date.now();
  let finishAt: number | undefined;
  using f = fixture({
    clock: () => now,
    observedRecovery: true,
    goalConcurrency: 3,
    workerObservation(id, observed) {
      if (finishAt !== undefined) now = finishAt;
      else transientWorker(() => now)(id, observed);
    },
  });
  const conductor = f.conductor();
  const sibling = await detectOutage(f, conductor, () => now);
  const retained = addOutageTask(f, "Expire while Executor is working");
  await conductor.tick();
  finishAt =
    Math.max(
      ...[f.taskId, sibling, retained].map(
        (id) => f.store.v2TaskOperatorView(id)!.recoveryWait!.stop.deadlineMs,
      ),
    ) + 1;
  now += 30_000;
  assert.equal(await conductor.tick(), true);
  const completed = f.store.workflowRead(latestHostOutageProbe)!.probe.taskId;
  assert.partialDeepStrictEqual(f.store.v2Task(completed), {
    stage: "check",
    candidateCommit: candidate,
    holdReason: null,
  });
  assert.equal(observeHostRecovery(f.store).outage, undefined);
  assert.partialDeepStrictEqual(
    f.store
      .listEvents({ subjectId: completed, limit: 20 })
      .find(({ kind }) => kind === "task.recovery-wait-finished")?.data,
    { result: "resume" },
  );
  await conductor.tick();
  await conductor.tick();
  for (const id of [f.taskId, sibling, retained].filter(
    (id) => id !== completed,
  ))
    assert.equal(f.store.v2Task(id)?.holdReason, "recovery-deadline-passed");
});

for (const phase of [
  "between phases",
  "waiting for Worker VM",
  "while acquiring Worker VM",
] as const) {
  test(`a split Executor outage probe expires ${phase} and releases the turn`, async () => {
    let now = Date.now();
    let deadline: number | undefined;
    let workerQueued = false;
    let cancellations = 0;
    let expiredLeaseReleases = 0;
    using f = fixture({
      clock: () => now,
      observedRecovery: true,
      goalConcurrency: 3,
      vmSlots: 2,
      splitExecutorVmJobs: true,
      executorMayProvision: true,
      workerObservation: transientWorker(() => now),
      async runProvisioner() {
        if (deadline !== undefined && phase === "between phases")
          now = deadline;
      },
      vmJobs: {
        poll: (run) => run(),
        conductor: () => () => {},
        executor({ profile }) {
          if (
            deadline !== undefined &&
            phase === "waiting for Worker VM" &&
            profile
          ) {
            workerQueued = true;
            return;
          }
          if (
            deadline !== undefined &&
            phase === "while acquiring Worker VM" &&
            profile
          ) {
            now = deadline;
            return () => {
              expiredLeaseReleases++;
            };
          }
          return () => {};
        },
        cancelExecutorWait() {
          cancellations++;
          workerQueued = false;
        },
      },
    });
    const initial = f.conductor();
    await detectOutage(f, initial, () => now);
    deadline = f.store.v2TaskOperatorView(f.taskId)!.recoveryWait!.stop
      .deadlineMs;
    now += 30_000;
    const conductor = f.conductor(undefined, undefined, true);
    try {
      assert.equal(
        await conductor.tickAndWait(),
        phase !== "waiting for Worker VM",
      );
      if (phase === "waiting for Worker VM") {
        assert.equal(workerQueued, true);
        assert.equal(conductor.hasWaitingExecutorVm, true);
        now = deadline;
        for (let turn = 0; turn < 3 && conductor.executions.length; turn++)
          await conductor.tickAndWait();
      }
      const probe = f.store.workflowRead(latestHostOutageProbe)!;
      assert.equal(probe.finished, 1);
      assert.deepEqual(conductor.executions, []);
      assert.equal(workerQueued, false);
      assert.equal(cancellations, 1);
      assert.equal(
        expiredLeaseReleases,
        Number(phase === "while acquiring Worker VM"),
      );
      assert.equal(
        f.store.v2Task(probe.probe.taskId)?.holdReason,
        "recovery-deadline-passed",
      );
      assert.equal(f.calls.filter((call) => call === "worker").length, 2);
    } finally {
      await conductor.stop();
    }
  });
}

test("a host outage probe holds a Reviewer concern without charging and allows re-review", async () => {
  let now = Date.now();
  let online = false;
  const reviewed: string[] = [];
  const options: Options = {
    clock: () => now,
    observedRecovery: true,
    goalConcurrency: 3,
    maxRetries: 1,
    reviewerObservation(id, observed) {
      reviewed.push(id);
      if (!online) transientWorker(() => now)(id, observed);
    },
  };
  using f = fixture(options);
  const conductor = f.conductor();
  await detectOutage(f, conductor, () => now, 4);
  now += 30_000;
  online = true;
  options.review = "concern";
  assert.equal(await conductor.tick(), true);
  const probed = f.store.workflowRead(latestHostOutageProbe)!.probe.taskId;
  const subject = f.store.knownV2Task(probed)!;
  assert.partialDeepStrictEqual(subject, {
    stage: "ai-review",
    holdReason: "review-concern",
    roundTrips: 0,
  });
  assert.equal(f.store.getExecution(reviewed[2]!)?.status, "failed");
  assert.equal(observeHostRecovery(f.store).outage, undefined);
  const peer = f.store.listTasks(f.goalId).find(({ id }) => id !== probed)!;
  options.review = "pass";
  for (let turn = 0; turn < 6 && (await conductor.tick()); turn++) {
    if (
      f.store.v2Task(peer.id)?.stage === "human-review" &&
      f.store.v2Task(probed)?.stage === "human-review"
    )
      break;
  }
  assert.equal(f.store.v2Task(peer.id)?.stage, "human-review");
  assert.partialDeepStrictEqual(f.store.v2Task(probed), {
    stage: "human-review",
    holdReason: null,
    roundTrips: 0,
  });
  assert.equal(reviewed.length, 5);
});

for (const [check, name] of [
  [
    "pass",
    "an offline Verification pass advances the Task without clearing the outage",
  ],
  [
    "pass-alone",
    "the stall monitor reevaluates an outage after the last probe passes offline Verification",
  ],
  [
    "revise",
    "a Verification failure ends the outage early and holds at the round-trip limit",
  ],
  [
    "infra",
    "a Verification infrastructure failure ends the outage and uses the ordinary retry",
  ],
] as const) {
  test(name, async () => {
    let now = Date.now();
    let workersOffline = false;
    let verificationOffline = true;
    const options: Options = {
      clock: () => now,
      observedRecovery: true,
      goalConcurrency: 3,
      maxRetries: 1,
      workerObservation(id, observed) {
        if (workersOffline) transientWorker(() => now)(id, observed);
      },
      verifyObservation(id, observed) {
        if (verificationOffline) transientWorker(() => now)(id, observed);
      },
    };
    using f = fixture(options);
    const conductor = f.conductor();
    for (let turn = 0; turn < 3; turn++) await conductor.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "check",
      holdReason: "transient-stage-retry",
    });
    const peers = [
      addOutageTask(f, "First Executor network fault"),
      addOutageTask(f, "Second Executor network fault"),
    ];
    const retry = f.store.v2TaskOperatorView(f.taskId)!.recoveryWait!.stop
      .condition;
    assert.ok(retry.kind === "time");
    now += 100;
    workersOffline = true;
    for (let turn = 0; turn < 4; turn++) await conductor.tick();
    assert.equal(
      f.store.observeTaskStalls({}, () => Math.max(Date.now(), now)),
      true,
    );
    now = retry.retryAtMs;
    options.check = check === "pass-alone" ? "pass" : check;
    verificationOffline = false;
    assert.equal(await conductor.tick(), true);
    if (check === "pass" || check === "pass-alone") {
      assert.partialDeepStrictEqual(f.stage(), {
        stage: "ai-review",
        roundTrips: 0,
        holdReason: null,
      });
      assert.ok(observeHostRecovery(f.store).outage);
      if (check === "pass-alone") {
        for (const peer of peers)
          f.store.operatorV2TaskAction(
            peer,
            f.store.v2Task(peer)!.revision,
            "withdraw",
            "operator-ui",
          );
        assert.equal(
          f.store.observeTaskStalls({}, () => now),
          true,
        );
        assert.equal(observeHostRecovery(f.store).outage, undefined);
        return;
      }
      assert.equal(
        f.store.observeTaskStalls({}, () => now),
        false,
      );
      assert.ok(observeHostRecovery(f.store).outage);
      now += 100;
      workersOffline = false;
      assert.equal(await conductor.tick(), true);
      assert.equal(observeHostRecovery(f.store).outage, undefined);
      return;
    }
    assert.equal(observeHostRecovery(f.store).outage, undefined);
    assert.partialDeepStrictEqual(
      f.store
        .listEvents({ subjectId: "project", limit: 30 })
        .find(({ kind }) => kind === "project.stall-outage-cleared")?.data,
      {
        reason: "probe-stage-failed",
        stageFailure:
          check === "infra" ? "verification-infrastructure" : "check-failed",
      },
    );
    if (check === "infra") {
      assert.partialDeepStrictEqual(f.stage(), {
        stage: "check",
        roundTrips: 0,
        holdReason: null,
      });
      return;
    }
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "implement",
      roundTrips: 1,
      holdReason: "round-trip-limit",
    });
    assert.ok(f.store.workflowRead((db) => v2CheckFeedback(db, f.stage())));
    now += 100;
    await conductor.tick();
    await conductor.tick();
    for (const id of peers) assert.equal(f.store.v2Task(id)?.holdReason, null);
  });
}

test("a boundary exception during a host outage probe audits the end of its wait", async () => {
  let now = Date.now();
  let probing = false;
  using f = fixture({
    clock: () => now,
    observedRecovery: true,
    goalConcurrency: 3,
    workerObservation: transientWorker(() => now),
    async onOpen() {
      if (probing) throw new ClaudeRunError("credential-leak");
    },
  });
  const conductor = f.conductor();
  await detectOutage(f, conductor, () => now);
  now += 30_000;
  probing = true;
  assert.equal(await conductor.tick(), true);
  const { probe, finished, result } = f.store.workflowRead(
    latestHostOutageProbe,
  )!;
  assert.equal(finished, 1);
  assert.equal(result, "failed");
  assert.equal(f.store.v2Task(probe.taskId)?.holdReason, "conductor-error");
  const waits = f.store
    .listEvents({ subjectId: probe.taskId, limit: 30 })
    .filter(({ kind }) => kind === "task.recovery-wait-finished");
  assert.equal(waits.length, 1);
  assert.partialDeepStrictEqual(waits[0]?.data, {
    result: "human",
    originalCode: "transient-stage-retry",
  });
  assert.ok(observeHostRecovery(f.store).outage);
});

for (const boundary of [false, true]) {
  test(`a malformed stage record leaves its probe wait open on ${boundary ? "boundary failure" : "stage failure"}`, async () => {
    let now = Date.now();
    let probing = false;
    using f = fixture({
      clock: () => now,
      observedRecovery: true,
      goalConcurrency: 3,
      workerObservation: transientWorker(() => now),
      async onOpen() {
        if (!probing) return;
        const { hostOutageProbe } = f.store.requireConductorExecution();
        assert.ok(hostOutageProbe);
        corruptStageCollisions(f.store, hostOutageProbe.taskId);
        throw boundary
          ? new ClaudeRunError("credential-leak")
          : new Error("verification-config-changed");
      },
    });
    const conductor = f.conductor();
    await detectOutage(f, conductor, () => now);
    now += 30_000;
    probing = true;

    assert.equal(await conductor.tick(), true);

    const { probe, finished } = f.store.workflowRead(latestHostOutageProbe)!;
    assert.equal(finished, 1);
    assert.partialDeepStrictEqual(f.store.v2Task(probe.taskId), {
      revision: probe.revision,
      journalAttempt: probe.journalAttempt,
      holdReason: null,
      collisions: -1,
    });
    const events = f.store.listEvents({ subjectId: probe.taskId, limit: 30 });
    assert.ok(
      !events.some(({ kind }) => kind === "task.recovery-wait-finished"),
    );
    assert.partialDeepStrictEqual(
      events.find(({ kind }) => kind === "task.hold-command-rejected")?.data,
      { request: { actor: "host", route: "stage-record" } },
    );
    assert.ok(observeHostRecovery(f.store).outage);
  });
}

test("a non-boundary probe exception records its reason and ends the outage", async () => {
  let now = Date.now();
  let probing = false;
  using f = fixture({
    clock: () => now,
    observedRecovery: true,
    goalConcurrency: 3,
    workerObservation: transientWorker(() => now),
    async onOpen() {
      if (probing) throw new Error("verification-config-changed");
    },
  });
  const conductor = f.conductor();
  await detectOutage(f, conductor, () => now);
  now += 30_000;
  probing = true;
  assert.equal(await conductor.tick(), true);
  const { probe } = f.store.workflowRead(latestHostOutageProbe)!;
  assert.equal(f.store.v2Task(probe.taskId)?.holdReason, "conductor-error");
  assert.partialDeepStrictEqual(
    f.store
      .listEvents({ subjectId: probe.taskId, limit: 30 })
      .find(
        ({ kind, data }) =>
          kind === "task.stage-changed" &&
          data !== null &&
          typeof data === "object" &&
          "reason" in data &&
          data.reason === "verification-config-changed",
      )?.data,
    { reason: "verification-config-changed" },
  );
  assert.equal(observeHostRecovery(f.store).outage, undefined);
});

for (const stage of ["human-review", "merge-queue"] as const) {
  for (const scenario of [
    "before expiry",
    "at expiry",
    "after a write",
  ] as const) {
    test(`conductor hold probe difference: ${stage} rejects invalid Check config ${scenario}`, async (t) => {
      const legacy = process.env.AB_CONDUCTOR_HOLD_REFERENCE === "1";
      const expires = scenario === "at expiry";
      const committed = !legacy && scenario === "after a write";
      const startedAt = Date.parse(at);
      const deadline = startedAt + 10 * 60_000;
      let now = startedAt + 30_000;
      using repo = checkRepository("invalid-base");
      using f = fixture({
        clock: () => now,
        observedRecovery: true,
        candidatePin: repo.candidatePin,
        checkConfiguration: {
          gitDir: repo.gitDir,
          readLocal() {
            const active = f.store.workflowRead(latestHostOutageProbe);
            assert.equal(active?.finished, 0);
            assert.equal(f.stage().holdReason, null);
            if (expires) now = deadline;
            return {};
          },
        },
        recovery: { recoveryDeadlineMs: deadline - startedAt },
      });
      const recoveryWait = {
        startedAtMs: startedAt,
        stop: {
          kind: "recoverable",
          code: "transient-stage-retry",
          deadlineMs: deadline,
          condition: {
            kind: "time",
            retryAtMs: now,
            hostResponseId: "fixture",
          },
        },
        retryFields: { journalAttempt: 3 },
      } as const;
      const before = f.store.transitionV2Task(f.taskId, 0, {
        stage,
        reason: recoveryWait.stop.code,
        holdReason: recoveryWait.stop.code,
        baseMainCommit: repo.candidatePin.base,
        branch: taskBranch(f.taskId),
        candidateCommit: repo.candidatePin.candidate,
        candidateDigest: repo.candidatePin.digest,
        journalAttempt: 2,
        roundTrips: 1,
        recoveryWait,
      })!;
      const outage = f.store.workflowWrite((_db, audit) =>
        audit.append("project.stall-outage-detected", "project", "project", {
          cause: "host-network",
          observedAt: at,
        }),
      );
      const conductor = f.conductor();
      if (committed) {
        // Exercise a probe that has committed Task fields before unwinding.
        const write = f.store.conductorWrite.bind(f.store);
        t.mock.method(
          f.store,
          "conductorWrite",
          (...args: Parameters<typeof write>) => {
            try {
              return write(...args);
            } catch (error) {
              if (
                error instanceof OrchestratorStoreError &&
                error.code === "invalid-params"
              )
                write((db, audit) => {
                  const current = f.stage();
                  assert.ok(
                    transitionV2Task(db, audit, f.taskId, current.revision, {
                      stage: current.stage,
                      patchId,
                      reason: "fixture-probe-result",
                    }),
                  );
                });
              throw error;
            }
          },
        );
      }
      assert.equal(await conductor.tick(), true);

      const expectedHold = legacy
        ? "check-config-invalid"
        : expires
          ? "recovery-deadline-passed"
          : "transient-stage-retry";
      assert.partialDeepStrictEqual(f.stage(), {
        stage,
        holdReason: expectedHold,
        revision: before.revision + (committed ? 3 : 2),
        journalAttempt: legacy || committed ? 3 : before.journalAttempt,
        candidateCommit: before.candidateCommit,
        patchId: committed ? patchId : before.patchId,
        roundTrips: before.roundTrips,
      });
      const probe = f.store.workflowRead(latestHostOutageProbe)!;
      assert.partialDeepStrictEqual(probe, {
        finished: 1,
        result: "failed",
        ownerFinished: 1,
        probe: { taskId: f.taskId, outageEventId: outage },
      });
      assert.equal(observeHostRecovery(f.store).outage?.id, outage);
      assert.equal(
        f.store
          .listEvents({ subjectId: f.taskId, limit: 30 })
          .filter(({ kind }) => kind === "task.check-config-invalid").length,
        Number(legacy),
      );
      assert.deepEqual(
        recoveryEvents(f, "task.recovery-wait-finished").map(
          ({ result }) => result,
        ),
        legacy ? ["resume"] : ["human"],
      );
      assert.deepEqual(f.calls, []);
      assert.equal(f.slotRequests(), 0);

      if (!legacy) {
        const restored = f.stageEvents().at(-1);
        assert.partialDeepStrictEqual(restored, {
          revision: f.stage().revision,
          hold: expectedHold,
        });
        assert.equal(Object.hasOwn(restored, "recoveryWait"), false);
        assert.ok(
          f.store
            .listEvents({ subjectId: f.taskId, limit: 30 })
            .some(({ kind }) => kind === "task.hold-command-rejected"),
        );
        assert.deepEqual(f.errors, [
          { taskId: f.taskId, code: "hold-command-rejected" },
        ]);
        using reopened = openTestStore(f.filename);
        reopened.store.configureWorkflow("v2");
        const source = { store: reopened.store, target: "test" };
        const heldItem = () =>
          projectInbox(source).find(
            ({ kind, subject }) =>
              kind === "task-v2-held" && subject.taskId === f.taskId,
          );
        assert.match(heldItem()?.title ?? "", /保留コマンドが拒否されました/);
        assert.equal(heldItem()?.recoveryWait, undefined);
        const restarted = f.conductor(reopened.store);
        assert.equal(await restarted.tick(), false);
        assert.equal(reopened.store.v2Task(f.taskId)?.holdReason, expectedHold);
        assert.deepEqual(reopened.store.waitingV2Tasks(), []);
        now = probe.retryAtMs!;

        const stopped = f.stage();
        const revision = stopped.revision + 1;
        const held = reopened.store.transitionV2Task(
          f.taskId,
          stopped.revision,
          {
            stage,
            reason: "fixture-fence",
          },
        );
        assert.ok(held);
        assert.deepEqual(held, {
          ...stopped,
          revision,
          updatedAt: held.updatedAt,
        });
        assert.equal(heldItem()?.id, `task-v2-held:${f.taskId}:${revision}`);
        assert.doesNotMatch(heldItem()!.title, /保留コマンドが拒否されました/);
        assert.equal(heldItem()?.recoveryWait, undefined);
        assert.equal(operatorNow(source).yourTurn.count, 1);
        assert.deepEqual(reopened.store.waitingV2Tasks(), []);
        assert.equal(await restarted.tick(), false);
        assert.deepEqual(
          reopened.store.workflowRead(latestHostOutageProbe),
          probe,
        );
        reopened.store.workflowWrite((_db, audit) =>
          audit.append("project.stall-outage-cleared", "project", "project", {
            cause: "host-network",
            observedAt: new Date(now).toISOString(),
          }),
        );
        assert.equal(observeHostRecovery(reopened.store).outage, undefined);
        assert.equal(await restarted.tick(), false);
        assert.deepEqual(reopened.store.v2Task(f.taskId), held);
        assert.deepEqual(f.calls, []);
      }
    });
  }
}

for (const [failure, superseded] of [
  ["boundary", false],
  ["stage", false],
  ["boundary", true],
  ["stage", true],
] as const) {
  test(`an outage probe ${failure} failure during a pending Planner correction${superseded ? " with a newer probe" : ""}`, async () => {
    const boundary = failure === "boundary";
    let now = Date.now();
    let offline = false;
    let probing = false;
    const failWorker = transientWorker(() => now);
    const opened = Promise.withResolvers<ConductorExecution>();
    const finishOpen = Promise.withResolvers<void>();
    using f = fixture({
      clock: () => now,
      observedRecovery: true,
      goalConcurrency: 3,
      questions: [routineQuestion],
      plannerQuestion: async () => plannerAnswer(),
      workerObservation(id, observed) {
        if (offline) failWorker(id, observed);
      },
      async onOpen() {
        if (!probing) return;
        opened.resolve(f.store.requireConductorExecution());
        await finishOpen.promise;
        throw boundary
          ? new ClaudeRunError("credential-leak")
          : new Error("verification-config-changed");
      },
    });
    const conductor = f.conductor(undefined, undefined, true);
    try {
      for (let turn = 0; turn < 3; turn++) await conductor.tickAndWait();
      assert.equal(f.store.plannerAnswerHistory().entries.length, 1);
      offline = true;
      await conductor.tickAndWait();
      now += 1_000;
      const sibling = addOutageTask(f, "Second network failure");
      await conductor.tickAndWait();
      await conductor.tickAndWait();
      for (const id of [f.taskId, sibling])
        assert.equal(f.store.v2Task(id)?.holdReason, "transient-stage-retry");
      assert.equal(
        f.store.observeTaskStalls({}, () => now),
        true,
      );
      assert.ok(observeHostRecovery(f.store).outage);
      now += 30_000;
      probing = true;
      assert.equal(await conductor.tick(), true);
      const execution = await opened.promise;
      const probe = execution.hostOutageProbe;
      assert.ok(probe);
      assert.equal(probe.taskId, f.taskId);
      const before = f.store.knownV2Task(probe.taskId)!;
      const [answer] = f.store.plannerAnswerHistory().entries;
      assert.ok(answer?.canOverturn);
      assert.deepEqual(
        await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
          taskRef: answer.taskRef,
          answerEventId: answer.answerEventId,
          expectedRevision: answer.revision,
          text: "Use descending order.",
        }),
        { result: { delivery: "pending" } },
      );
      assert.equal(
        f.store.v2Task(probe.taskId)?.holdReason,
        "planner-overturn-pending",
      );

      const newerExecutionId = superseded ? randomUUID() : undefined;
      if (newerExecutionId)
        f.store.workflowWrite((_db, audit) =>
          audit.append(
            "project.stall-outage-probe-started",
            "project",
            "project",
            {
              ...probe,
              executionId: newerExecutionId,
              taskId: sibling,
              ordinal: probe.ordinal + 1,
            },
          ),
        );

      finishOpen.resolve();
      await conductor.waitForCompletion(execution.id);
      assert.partialDeepStrictEqual(f.store.v2Task(probe.taskId), {
        stage: "implement",
        holdReason: boundary ? "credential-leak" : null,
        roundTrips: before.roundTrips + (boundary ? 0 : 1),
        journalAttempt: before.journalAttempt + (boundary ? 0 : 1),
      });
      assert.deepEqual(f.errors, []);
      const waits = f.store
        .listEvents({ subjectId: probe.taskId, limit: 30 })
        .filter(({ kind }) => kind === "task.recovery-wait-finished");
      if (newerExecutionId) {
        assert.deepEqual(waits, []);
        assert.ok(observeHostRecovery(f.store).outage);
        assert.partialDeepStrictEqual(
          f.store.workflowRead(latestHostOutageProbe),
          {
            probe: { executionId: newerExecutionId },
            finished: 0,
          },
        );
        const finishes = f.store
          .listEvents({ subjectId: "project", limit: 30 })
          .filter(({ kind }) => kind === "project.stall-outage-probe-finished");
        assert.deepEqual(finishes, []);
        return;
      }
      assert.partialDeepStrictEqual(
        f.store.workflowRead(latestHostOutageProbe),
        {
          probe: { executionId: execution.id },
          finished: 1,
          result: boundary ? "failed" : "stage-failed",
        },
      );
      assert.equal(waits.length, 1);
      assert.partialDeepStrictEqual(waits[0]?.data, {
        result: boundary ? "human" : "resume",
        originalCode: "transient-stage-retry",
        pausedMs: now - probe.wait.startedAtMs,
      });
      assert.equal(Boolean(observeHostRecovery(f.store).outage), boundary);
      if (boundary) {
        const held = f.store.knownV2Task(probe.taskId)!;
        assert.partialDeepStrictEqual(
          f.store
            .listEvents({ subjectId: probe.taskId, limit: 30 })
            .find(({ kind }) => kind === "task.stage-changed")?.data,
          { stop: { kind: "boundary-violation", code: "credential-leak" } },
        );
        assert.equal(f.store.nextStartableV2Task(), null);
        assert.equal(f.store.v2OperatorNote(probe.taskId), undefined);
        f.store.resumeV2Task(probe.taskId, held.revision, "operator-ui");
        assert.partialDeepStrictEqual(f.store.v2Task(probe.taskId), {
          holdReason: null,
          roundTrips: before.roundTrips + 1,
          journalAttempt: before.journalAttempt + 1,
        });
        assert.match(
          f.store.v2OperatorNote(probe.taskId)!,
          /Use descending order/,
        );
      }
    } finally {
      finishOpen.resolve();
      await conductor.stop();
    }
  });
}

test("a discarded outage probe fences the journal attempt before another Worker runs", async () => {
  let now = Date.now();
  let probing = false;
  const entered = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  using f = fixture({
    clock: () => now,
    observedRecovery: true,
    goalConcurrency: 3,
    workerObservation: transientWorker(() => now),
    async runWorker(taskId) {
      if (probing) {
        entered.resolve(taskId);
        await release.promise;
      }
    },
  });
  const conductor = f.conductor();
  const sibling = await detectOutage(f, conductor, () => now);
  probing = true;
  now += 30_000;
  const active = conductor.tick();
  const taskId = await entered.promise;
  let attempt: number;
  try {
    const task = f.store.knownV2Task(taskId)!;
    attempt = task.journalAttempt;
    assert.ok(
      f.store.transitionV2Task(taskId, task.revision, {
        stage: task.stage,
        reason: "operator-resume",
      }),
    );
  } finally {
    release.resolve();
    await active;
    probing = false;
  }
  const { probe } = f.store.workflowRead(latestHostOutageProbe)!;
  assert.partialDeepStrictEqual(
    f.store
      .listEvents({ subjectId: taskId, limit: 30 })
      .find(
        ({ kind, data }) =>
          kind === "conductor.execution-finished" &&
          data !== null &&
          typeof data === "object" &&
          "executionId" in data &&
          data.executionId === probe.executionId,
      )?.data,
    { executionId: probe.executionId, outcome: "discarded" },
  );
  const otherId = taskId === f.taskId ? sibling : f.taskId;
  const other = f.store.knownV2Task(otherId)!;
  assert.ok(
    f.store.operatorV2TaskAction(
      otherId,
      other.revision,
      "withdraw",
      "operator-ui",
    ),
  );
  await conductor.tick();
  f.store.observeTaskStalls({}, () => now);
  assert.equal(observeHostRecovery(f.store).outage, undefined);
  const workerCalls = f.calls.filter((call) => call === "worker").length;
  for (
    let turn = 0;
    turn < 3 && f.store.v2Task(taskId)?.journalAttempt === attempt;
    turn++
  )
    await conductor.tick();
  assert.equal(f.store.v2Task(taskId)?.journalAttempt, attempt + 1);
  assert.equal(f.calls.filter((call) => call === "worker").length, workerCalls);
});

test("the next host outage probe tries a different Task after a network failure", async () => {
  let now = Date.now();
  let online = false;
  using f = fixture({
    clock: () => now,
    observedRecovery: true,
    goalConcurrency: 3,
    workerObservation(id, observed) {
      if (!online) transientWorker(() => now)(id, observed);
    },
  });
  const conductor = f.conductor();
  await detectOutage(f, conductor, () => now);
  now += 30_000;
  assert.equal(await conductor.tick(), true);
  const first = f.store.workflowRead(latestHostOutageProbe)!;
  assert.equal(
    f.store.v2Task(first.probe.taskId)?.holdReason,
    "transient-stage-retry",
  );
  assert.ok(observeHostRecovery(f.store).outage);
  now = first.retryAtMs!;
  online = true;
  assert.equal(await conductor.tick(), true);
  const second = f.store.workflowRead(latestHostOutageProbe)!;
  assert.notEqual(second.probe.taskId, first.probe.taskId);
  assert.equal(f.store.v2Task(second.probe.taskId)?.stage, "check");
  assert.equal(observeHostRecovery(f.store).outage, undefined);
});

for (const exclusive of [true, false]) {
  test(`a parked split Executor gives way to a host outage probe (${exclusive ? "exclusive" : "shared"} wait)`, async () => {
    let now = Date.now();
    let blocked: string | undefined;
    let queued = false;
    let cancellations = 0;
    let online = false;
    using f = fixture({
      observedRecovery: true,
      goalConcurrency: 3,
      vmSlots: 2,
      splitExecutorVmJobs: true,
      executorMayProvision: exclusive,
      deferExecutorVmForExclusiveTurn: () => exclusive && queued,
      clock: () => now,
      workerObservation(id, observed) {
        if (!online) transientWorker(() => now)(id, observed);
      },
      vmJobs: {
        poll: (run) => run(),
        conductor: () => () => {},
        executor({ profile }) {
          if (f.store.requireConductorExecution().subjectId === blocked) {
            assert.equal(profile, exclusive ? undefined : "base");
            queued = true;
            return;
          }
          if (!exclusive || !queued) return () => {};
        },
        cancelExecutorWait() {
          assert.equal(f.store.requireConductorExecution().subjectId, blocked);
          assert.equal(queued, true);
          queued = false;
          cancellations++;
        },
      },
    });
    const conductor = f.conductor();
    const park = async (id: string) => {
      blocked = id;
      assert.equal(await conductor.tickAndWait(), true);
      assert.equal(await conductor.tickAndWait(), false);
      assert.equal(queued, true);
      assert.equal(conductor.hasWaitingExecutorVm, true);
    };
    try {
      if (!exclusive) await park(f.taskId);
      const failed = [
        exclusive ? f.taskId : addOutageTask(f, "First network failure"),
        addOutageTask(f, "Second network failure"),
      ];
      for (let turn = 0; turn < 4; turn++) await conductor.tickAndWait();
      for (const id of failed)
        assert.equal(f.store.v2Task(id)?.holdReason, "transient-stage-retry");
      if (exclusive)
        await park(addOutageTask(f, "Wait for the exclusive slot"));
      const waiting = blocked!;
      assert.equal(queued, true);
      f.store.workflowWrite((_db, audit) =>
        audit.append("project.stall-outage-detected", "project", "project", {
          cause: "host-network",
          observedAt: new Date(now).toISOString(),
        }),
      );
      now += 30_000;
      online = true;
      assert.equal(await conductor.tickAndWait(), true);
      assert.equal(cancellations, 1);
      assert.equal(queued, false);
      assert.deepEqual(conductor.executions, []);
      assert.equal(f.store.v2Task(waiting)?.holdReason, "host-network-outage");
      const probe = f.store.workflowRead(latestHostOutageProbe)!;
      assert.equal(probe.finished, 1);
      assert.ok(failed.includes(probe.probe.taskId));
      assert.equal(f.store.v2Task(probe.probe.taskId)?.stage, "check");
      assert.equal(observeHostRecovery(f.store).outage, undefined);

      blocked = undefined;
      for (
        let turn = 0;
        turn < 8 && f.store.v2Task(waiting)?.stage !== "check";
        turn++
      )
        await conductor.tickAndWait();
      assert.partialDeepStrictEqual(f.store.v2Task(waiting), {
        stage: "check",
        holdReason: null,
      });
    } finally {
      await conductor.stop();
    }
  });
}

for (const wired of [false, true]) {
  test(`a 25-second host outage permits the first retry at 30 seconds (wired=${wired})`, async () => {
    let now = Date.now();
    let online = false;
    const successful: number[] = [];
    using f = fixture({
      clock: () => now,
      ...(wired && { observedRecovery: true }),
      goalConcurrency: 3,
      workerObservation(id, observed) {
        if (online) successful.push(now);
        else transientWorker(() => now)(id, observed);
      },
    });
    const conductor = f.conductor();
    await detectOutage(f, conductor, () => now);
    const start = now;
    now = start + 25_000;
    online = true;
    assert.equal(await conductor.tick(), false);
    now = start + 30_000;
    await conductor.tick();
    if (!wired) {
      await conductor.tick();
      await conductor.tick();
    }
    assert.deepEqual(successful, [start + 30_000]);
  });
}

test("a second Task keeps its original retry time during a short staggered outage", async () => {
  const start = Date.now();
  let now = start;
  const executed: string[] = [];
  using f = fixture({
    clock: () => now,
    observedRecovery: true,
    goalConcurrency: 3,
    workerObservation(id, observed) {
      executed.push(id);
      if (executed.length === 2) now = start + 10_000;
      if (now < start + 35_000) transientWorker(() => now)(id, observed);
    },
  });
  const conductor = f.conductor();
  const sibling = await detectOutage(f, conductor, () => now);
  now = start + 30_000;
  assert.equal(await conductor.tick(), true);
  assert.equal(f.store.getExecution(executed[2]!)?.status, "failed");
  now = start + 39_999;
  assert.equal(await conductor.tick(), false);
  now++;
  assert.equal(await conductor.tick(), true);
  assert.equal(f.store.getExecution(executed[3]!)?.status, "succeeded");
  assert.equal(f.store.v2Task(sibling)?.stage, "check");
});

test("host outage probe intervals cap at ten minutes and expire to the Operator", async () => {
  let now = Date.now();
  using f = fixture({
    clock: () => now,
    observedRecovery: true,
    goalConcurrency: 3,
    workerObservation: transientWorker(() => now),
  });
  const conductor = f.conductor();
  const sibling = await detectOutage(f, conductor, () => now);
  const retained = addOutageTask(f, "Hold until the deadline");
  assert.equal(await conductor.tick(), true);
  const deadline = f.store.v2TaskOperatorView(f.taskId)!.recoveryWait!.stop
    .deadlineMs;
  now += 30_000;
  for (const interval of [
    120_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000,
  ]) {
    assert.equal(await conductor.tick(), true);
    assert.equal(
      f.store.workflowRead(latestHostOutageProbe)?.retryAtMs,
      now + interval,
    );
    now += interval;
  }
  assert.equal(f.calls.filter((call) => call === "worker").length, 9);
  now = Math.max(
    deadline,
    f.store.v2TaskOperatorView(retained)!.recoveryWait!.stop.deadlineMs,
  );
  for (let turn = 0; turn < 3; turn++)
    assert.equal(await conductor.tick(), true);
  assert.equal(f.stage().holdReason, "recovery-deadline-passed");
  assert.equal(f.store.v2Task(sibling)?.holdReason, "recovery-deadline-passed");
  assert.equal(
    f.store.v2Task(retained)?.holdReason,
    "recovery-deadline-passed",
  );
  assert.equal(f.calls.filter((call) => call === "worker").length, 9);
});

test("a running host outage probe keeps its exclusive reservation on another connection", async () => {
  let now = Date.now();
  let probing = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  using f = fixture({
    clock: () => now,
    observedRecovery: true,
    goalConcurrency: 3,
    async runWorker() {
      if (probing) {
        entered.resolve();
        await release.promise;
      }
    },
    workerObservation: transientWorker(() => now),
  });
  const conductor = f.conductor();
  const sibling = await detectOutage(f, conductor, () => now);
  probing = true;
  now += 30_000;
  const active = conductor.tick();
  try {
    await entered.promise;
    using reopened = openTestStore(f.filename);
    assert.equal(await f.conductor(reopened.store).tick(), false);
    assert.equal(f.calls.filter((call) => call === "worker").length, 3);
    const activeProbe = reopened.store.workflowRead(latestHostOutageProbe);
    assert.ok(activeProbe && !activeProbe.finished);
    const otherTask =
      activeProbe.probe.taskId === f.taskId ? sibling : f.taskId;
    assert.equal(
      reopened.store.operatorV2TaskAction(
        otherTask,
        reopened.store.v2Task(otherTask)!.revision,
        "withdraw",
        "operator-ui",
      )?.holdReason,
      "withdraw-pending",
    );
    assert.equal(
      reopened.store.observeTaskStalls({}, () => now),
      false,
    );
    assert.equal(
      observeHostRecovery(reopened.store).outage?.id,
      activeProbe.probe.outageEventId,
    );
  } finally {
    release.resolve();
    await active;
  }
});

for (const auditPhase of ["started", "finished", "clearance"] as const) {
  test(`host outage probe fails closed when its ${auditPhase} audit cannot be written`, async () => {
    let now = Date.now();
    let online = false;
    using f = fixture({
      clock: () => now,
      observedRecovery: true,
      goalConcurrency: 3,
      workerObservation(id, observed) {
        if (!online) transientWorker(() => now)(id, observed);
      },
    });
    const conductor = f.conductor();
    await detectOutage(f, conductor, () => now);
    f.store.workflowRead((db) =>
      db.exec(`
        CREATE TEMP TRIGGER reject_probe_audit BEFORE INSERT ON events
        WHEN NEW.kind = '${
          auditPhase === "clearance"
            ? "project.stall-outage-cleared"
            : `project.stall-outage-probe-${auditPhase}`
        }'
        BEGIN SELECT RAISE(ABORT, 'injected probe audit failure'); END
      `),
    );
    now += 30_000;
    online = true;
    await assert.rejects(conductor.tick(), { code: "write-failed" });
    assert.equal(
      f.calls.filter((call) => call === "worker").length,
      auditPhase === "started" ? 2 : 3,
    );
    assert.ok(observeHostRecovery(f.store).outage);
    assert.equal(f.stage().stage, "implement");
    if (auditPhase === "started") {
      assert.equal(f.stage().holdReason, "transient-stage-retry");
      return;
    }
    using reopened = openTestStore(f.filename);
    reopened.store.configureWorkflow("v2");
    await reopened.store.recoverConductorExecutions(async () => true);
    const restarted = f.conductor(reopened.store);
    assert.equal(await restarted.tick(), true);
    assert.equal(f.stage().holdReason, "transient-stage-retry");
    assert.equal(await restarted.tick(), false);
    assert.equal(f.calls.filter((call) => call === "worker").length, 3);
    now += 120_000;
    assert.equal(await restarted.tick(), true);
    assert.equal(f.calls.filter((call) => call === "worker").length, 4);
  });
}

test("only host network evidence retries the failed stage and the wait releases its slot", async () => {
  let now = Date.parse(at);
  const options: Options = {
    clock: () => now,
    investigator: {
      async investigate() {
        return assert.fail("a host recovery wait must not be diagnosed");
      },
    },
    workerObservation: transientWorker(() => now),
  };
  using f = fixture(options);
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  assert.equal(f.stage().stage, "implement");
  assert.equal(f.stage().holdReason, "transient-stage-retry");
  const waiting = f.store.v2TaskOperatorView(f.taskId)?.recoveryWait;
  assert.deepEqual(waiting?.stop.condition.kind, "time");
  const slotRequests = f.slotRequests();
  using reopened = openTestStore(f.filename);
  reopened.store.configureWorkflow("v2");
  const resumed = f.conductor(reopened.store);
  assert.equal(await resumed.tick(), false);
  assert.equal(f.slotRequests(), slotRequests);
  assert.deepEqual(f.calls, ["current-main", "initialize", "worker"]);
  now += 30_000;
  delete options.workerObservation;
  await resumed.tick();
  assert.equal(f.slotRequests(), slotRequests);
  await resumed.tick();
  assert.equal(f.stage().stage, "check");
  assert.deepEqual(f.calls, ["current-main", "initialize", "worker", "worker"]);
  assert.equal(
    recoveryEvents(f, "task.recovery-wait-finished")[0].elapsedMs,
    0,
  );

  using claimed = fixture({
    workerObservation(_, observed) {
      observed.outcome = "failed";
      observed.failure = {
        class: "exit-nonzero",
        tail: "DNS SERVFAIL and network unavailable",
      };
    },
  });
  await claimed.conductor().tick();
  await claimed.conductor().tick();
  assert.equal(claimed.stage().holdReason, "actor-failed");
  assert.deepEqual(recoveryEvents(claimed, "task.recovery-attempt"), []);
});

test("stored idle-only evidence cannot schedule a transient retry", async () => {
  using f = fixture({
    workerObservation(_, observed) {
      observed.outcome = "failed";
      observed.failure = { class: "exit-nonzero", tail: "fixture failure" };
      observed.networkTransient = {
        kind: "network-transient",
        evidence: {
          servfail: 0,
          connectFailed: 0,
          idleTimeouts: 2,
          window: { fromMs: Date.parse(at) - 30_000, toMs: Date.parse(at) },
        },
      };
    },
  });
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  assert.equal(f.stage().holdReason, "actor-failed");
  assert.deepEqual(recoveryEvents(f, "task.recovery-attempt"), []);
});

for (const result of ["resumes", "expires to human", "fails closed"] as const) {
  test(`host outage waits across a store restart and ${result}`, async () => {
    const expires = result === "expires to human";
    let now = Date.parse(at);
    using f = fixture({
      clock: () => now,
      observedRecovery: true,
      investigator: {
        async investigate() {
          return assert.fail("a host recovery wait must not be diagnosed");
        },
      },
      recovery: { recoveryDeadlineMs: 60_000 },
    });
    const outageId = f.store.workflowWrite((_db, audit) =>
      audit.append("project.stall-outage-detected", "project", "project", {
        cause: "host-network",
        observedAt: at,
      }),
    );
    await f.conductor().tick();
    assert.equal(f.stage().holdReason, "host-network-outage");
    assert.deepEqual(f.calls, []);
    const waiting = f.store.v2TaskOperatorView(f.taskId)!.recoveryWait;
    assert.deepEqual(waiting?.stop.condition, {
      kind: "condition",
      outageEventId: outageId,
    });
    using reopened = openTestStore(f.filename);
    reopened.store.configureWorkflow("v2");
    const conductor = f.conductor(reopened.store);
    assert.equal(await conductor.tick(), false);
    f.store.workflowWrite((_db, audit) =>
      audit.append("project.stall-outage-cleared", "project", "project", {
        cause: "model-overloaded",
      }),
    );
    assert.equal(await conductor.tick(), false);
    now += expires ? 60_000 : 15_000;
    f.store.workflowWrite((_db, audit) =>
      audit.append("project.stall-outage-cleared", "project", "project", {
        cause: "host-network",
        observedAt: new Date(now).toISOString(),
      }),
    );
    if (result === "fails closed") {
      reopened.store.workflowRead((db) =>
        db.exec(`
          CREATE TEMP TRIGGER reject_outage_resume BEFORE INSERT ON events
          WHEN NEW.kind = 'task.recovery-wait-finished'
          BEGIN SELECT RAISE(ABORT, 'injected recovery audit failure'); END
        `),
      );
      await assert.rejects(conductor.tick(), { code: "write-failed" });
      assert.equal(f.stage().holdReason, "host-network-outage");
      assert.equal(recoveryEvents(f, "task.recovery-wait-finished").length, 0);
      assert.equal(f.slotRequests(), 0);
      assert.deepEqual(f.calls, []);
      return;
    }
    await conductor.tick();
    assert.equal(
      reopened.store.v2Task(f.taskId)?.holdReason,
      expires ? "recovery-deadline-passed" : null,
    );
    assert.equal(
      reopened.store.v2TaskOperatorView(f.taskId)?.recoveryWait,
      undefined,
    );
    assert.equal(
      f.stageEvents().at(-1).stop?.kind,
      expires ? "human-only" : undefined,
    );
    assert.equal(f.slotRequests(), 0);
    assert.equal(
      recoveryEvents(f, "task.recovery-wait-finished")[0].originalCode,
      "host-network-outage",
    );
    assert.deepEqual(recoveryEvents(f, "task.recovery-attempt"), []);
    using restarted = openTestStore(f.filename);
    restarted.store.configureWorkflow("v2");
    await f.conductor(restarted.store).tick();
    assert.deepEqual(f.calls, expires ? [] : ["current-main", "initialize"]);
    assert.equal(recoveryEvents(f, "task.recovery-wait-finished").length, 1);
  });
}

for (const reset of [
  "verified",
  "unknown",
  "invalid",
  "too-late",
  "expired",
] as const) {
  test(`usage limit reset evidence: ${reset}`, async () => {
    let now = Date.parse(at);
    let failedExecutionId: string | undefined;
    const resetAtMs = now + (reset === "too-late" ? 2 * 3_600_000 : 1_000);
    const options: Options = {
      clock: () => now,
      observedRecovery: true,
      workerObservation(id, observed) {
        failedExecutionId = id;
        observed.outcome = "failed";
        observed.failure = {
          class: "usage-limit",
          tail: "Reset in 1 second",
          ...(reset !== "unknown" && {
            resetAtMs: reset === "invalid" ? resetAtMs + 0.5 : resetAtMs,
          }),
        };
      },
    };
    using f = fixture(options);
    const conductor = f.conductor();
    await conductor.tick();
    await conductor.tick();
    assert.equal(f.stage().holdReason, "rate-limited");
    const waits = reset === "verified" || reset === "expired";
    assert.equal(
      f.stageEvents().at(-1).stop.kind,
      waits ? "recoverable" : "human-only",
    );
    assert.deepEqual(
      f.store.v2TaskOperatorView(f.taskId)?.recoveryWait?.stop.condition,
      waits
        ? {
            kind: "time",
            hostResponseId: failedExecutionId,
            retryAtMs: resetAtMs,
          }
        : undefined,
    );
    using reopened = openTestStore(f.filename);
    reopened.store.configureWorkflow("v2");
    const resumed = f.conductor(reopened.store);
    const slotRequests = f.slotRequests();
    assert.equal(await resumed.tick(), false);
    assert.equal(f.slotRequests(), slotRequests);
    now += reset === "expired" ? 30 * 60_000 : 1_000;
    delete options.workerObservation;
    assert.equal(await resumed.tick(), waits);
    assert.equal(f.slotRequests(), slotRequests);
    assert.equal(
      f.stage().holdReason,
      reset === "verified"
        ? null
        : reset === "expired"
          ? "recovery-deadline-passed"
          : "rate-limited",
    );
    if (reset === "verified") {
      using restarted = openTestStore(f.filename);
      restarted.store.configureWorkflow("v2");
      await f.conductor(restarted.store).tick();
      assert.equal(f.stage().stage, "check");
      assert.equal(f.calls.filter((call) => call === "worker").length, 2);
    } else if (reset === "expired") {
      assert.equal(
        recoveryEvents(f, "task.recovery-wait-finished")[0].originalCode,
        "rate-limited",
      );
      assert.equal(await resumed.tick(), false);
      assert.equal(f.slotRequests(), slotRequests);
    }
    assert.equal(
      recoveryEvents(f, "task.recovery-wait-finished").length,
      Number(waits),
    );
    assert.deepEqual(recoveryEvents(f, "task.recovery-attempt"), []);
  });
}

for (const limit of ["attempts", "elapsed-time", "stage"] as const) {
  test(`recovery enforces the ${limit} limit and records repeated cause evidence`, async () => {
    let now = Date.parse(at);
    const elapsedMs = 6 * 3_600_000;
    let runDuration = 0;
    using f = fixture({
      clock: () => now,
      recovery: {
        recoveryBudget: {
          maxAttempts: limit === "attempts" ? 1 : 24,
          maxElapsedMs: elapsedMs,
        },
      },
      workerObservation(id, observed) {
        now += runDuration;
        transientWorker(() => now)(id, observed);
      },
    });
    const conductor = f.conductor();
    await conductor.tick();
    await conductor.tick();
    now += 30_000;
    await conductor.tick();
    now += 12 * 3_600_000; // The retry is queued, with no VM running.
    runDuration = limit === "elapsed-time" ? elapsedMs : 0;
    await conductor.tick();
    if (limit === "stage") {
      now += 120_000;
      await conductor.tick();
      await conductor.tick();
      assert.equal(f.stage().holdReason, "stage-retry-limit");
      assert.deepEqual(
        recoveryEvents(f, "task.recovery-attempt").map(
          ({ sameCause }) => sameCause,
        ),
        [false, true],
      );
    } else {
      assert.equal(f.stage().holdReason, "task-budget");
      assert.equal(
        recoveryEvents(f, "task.recovery-exhausted")[0].exhaustion,
        limit,
      );
    }
    assert.equal(f.stageEvents().at(-1).stop.kind, "budget-exhausted");
    assert.equal(f.stage().roundTrips, 0);
  });
}

test("unknown holds are boundary stops and recovery audit failure prevents the retry", async () => {
  let now = Date.parse(at);
  using unknown = fixture({ goalConcurrency: 2 });
  unknown.store.transitionV2Task(unknown.taskId, 0, {
    stage: "plan",
    reason: "new-code",
    holdReason: "new-code",
  });
  assert.deepEqual(unknown.stageEvents().at(-1).stop, {
    kind: "boundary-violation",
    code: "unknown-stop",
    originalCode: "new-code",
  });
  const conductor = unknown.conductor();
  assert.equal(await conductor.tick(), false);
  const sibling = registerFixtureTask(unknown, unknown.goalId, "Healthy Task");
  assert.equal(await conductor.tick(), true);
  assert.equal(unknown.store.v2Task(sibling)?.stage, "implement");
  assert.equal(unknown.stage().holdReason, "new-code");

  using f = fixture({
    clock: () => now,
    workerObservation: transientWorker(() => now),
  });
  await f.conductor().tick();
  await f.conductor().tick();
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TEMP TRIGGER reject_resume_audit BEFORE INSERT ON events
    WHEN NEW.kind = 'task.recovery-wait-finished'
    BEGIN SELECT RAISE(ABORT, 'injected recovery audit failure'); END
  `),
  );
  now += 30_000;
  await assert.rejects(f.conductor().tick(), { code: "write-failed" });
  assert.equal(f.stage().holdReason, "transient-stage-retry");
  assert.equal(f.calls.filter((call) => call === "worker").length, 1);
});

test("a transient Reviewer retry preserves the candidate and successful Check", async () => {
  let now = Date.parse(at);
  const options: Options = {
    clock: () => now,
    reviewerObservation: transientWorker(() => now),
  };
  using f = fixture(options);
  const conductor = await implement(f);
  await conductor.tick();
  await conductor.tick();
  assert.equal(f.stage().stage, "ai-review");
  assert.equal(f.stage().holdReason, "transient-stage-retry");
  now += 30_000;
  delete options.reviewerObservation;
  await conductor.tick();
  await conductor.tick();
  assert.equal(f.stage().stage, "human-review");
  assert.equal(f.stage().candidateCommit, candidate);
  assert.equal(f.calls.filter((call) => call === "verify").length, 1);
  assert.equal(f.calls.filter((call) => call === "review").length, 2);
});

test("flaky Check retries require a durable budget charge before runner launch", async () => {
  using repo = checkRepository();
  const checks = parseChecksConfig(
    {
      definitions: [{ ...vmGate, flaky: "retry-once" }],
    },
    "local",
  );
  let runs = 0;
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: {
      gitDir: repo.gitDir,
      readLocal: () => ({ checks }),
    },
    async runCheck() {
      runs++;
      return checkExit(1, "fixture failure");
    },
  });
  const conductor = await implement(f);
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TEMP TRIGGER reject_flaky_recovery BEFORE INSERT ON events
    WHEN NEW.kind = 'task.recovery-attempt'
    BEGIN SELECT RAISE(ABORT, 'injected recovery audit failure'); END
  `),
  );
  await assert.rejects(conductor.tick(), { code: "write-failed" });
  assert.equal(runs, 1);
});

test("a flaky Check charges only its rerun duration", async () => {
  let now = Date.parse(at);
  let runs = 0;
  using repo = checkRepository();
  const checks = parseChecksConfig(
    { definitions: [{ ...vmGate, flaky: "retry-once" }] },
    "local",
  );
  using f = fixture({
    clock: () => now,
    candidatePin: repo.candidatePin,
    checkConfiguration: {
      gitDir: repo.gitDir,
      readLocal: () => ({ checks }),
    },
    async runCheck() {
      if (++runs === 1) {
        now += 7 * 3_600_000;
        return checkExit(1, "fixture failure");
      }
      now += 60_000;
      return checkExit(0, "fixture success");
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  assert.equal(f.stage().stage, "ai-review");
  assert.equal(runs, 2);
  assert.deepEqual(f.store.v2TaskOperatorView(f.taskId)?.recoveryUsage, {
    attempts: 1,
    elapsedMs: 60_000,
  });
});

test("a stage record malformed during a flaky Check retry rolls back exhaustion and retains the prior Check result", async () => {
  using repo = checkRepository();
  const checks = parseChecksConfig(
    { definitions: [{ ...vmGate, flaky: "retry-once" }] },
    "local",
  );
  const budget = { maxAttempts: 1, maxElapsedMs: 1000 };
  let runs = 0;
  let executionId: string | undefined;
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: {
      gitDir: repo.gitDir,
      readLocal: () => ({ checks }),
    },
    recovery: { recoveryBudget: budget },
    async runCheck() {
      runs++;
      executionId = f.store.requireConductorExecution().id;
      // finish の書き込みには段階遷移がない。
      corruptStageCollisions(f.store, f.taskId);
      return checkExit(1, "fixture failure");
    },
  });
  const conductor = await implement(f);
  f.store.workflowWrite((db, audit) =>
    recordV2RecoveryAttempt(db, audit, f.taskId, budget, {
      kind: "flaky-check-retry",
      cause: { stage: "check", target: "fixture", evidence: digest },
    }),
  );
  const saved = f.stage();
  const recovery = f.store.workflowRead((db) =>
    v2RecoverySnapshot(db, f.taskId),
  );
  await conductor.tick();

  assert.ok(executionId);
  assert.equal(runs, 1);
  assert.deepEqual(f.stage(), { ...saved, collisions: -1 });
  assert.deepEqual(recoveryEvents(f, "task.recovery-exhausted"), []);
  assert.deepEqual(
    f.store.workflowRead((db) => v2RecoverySnapshot(db, f.taskId)),
    recovery,
  );
  assert.deepEqual(
    recordedChecks(f).map(({ status }) => status),
    ["failed"],
  );
  assert.deepEqual(
    recoveryEvents(f, "task.hold-command-rejected").map(
      (data) => (data as { request: object }).request,
    ),
    [{ actor: "host", route: "stage-record" }],
  );
  // finish の適用監査は残り、再試行の拒否で実行は failed になる。
  assert.equal(
    recoveryEvents(f, "conductor.result-applied").filter(
      (data) => (data as { executionId: string }).executionId === executionId,
    ).length,
    1,
  );
  assert.partialDeepStrictEqual(
    recoveryEvents(f, "conductor.execution-finished").at(-1),
    {
      executionId,
      outcome: "failed",
    },
  );
});

test("overnight human holds and normal Executor work do not consume the six-hour recovery budget", async () => {
  let now = Date.parse(at);
  const minute = 60_000;
  const failure = transientWorker(() => now);
  const options: Options = { clock: () => now, workerObservation: failure };
  using f = fixture(options);
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  now += 30_000;
  await conductor.tick();
  options.workerObservation = (_, observed) => {
    now += minute;
    observed.outcome = "failed";
    observed.failure = { class: "exit-nonzero", tail: "fixture error" };
  };
  await conductor.tick();
  assert.equal(f.stage().holdReason, "actor-failed");
  now += 12 * 60 * minute;
  f.store.resumeV2Task(f.taskId, f.stage().revision, "operator-ui");
  options.workerObservation = (id, observed) => {
    now += 7 * 60 * minute; // The Operator requested this run.
    failure(id, observed);
  };
  await conductor.tick();
  assert.equal(f.stage().holdReason, "transient-stage-retry");
  assert.deepEqual(f.store.v2TaskOperatorView(f.taskId)?.recoveryUsage, {
    attempts: 2,
    elapsedMs: minute,
  });
});

for (const hold of ["task-budget", "stage-retry-limit"] as const) {
  test(`resuming a ${hold} hold audits the prior usage and enables recovery again`, async () => {
    let now = Date.parse(at);
    const failure = transientWorker(() => now);
    let duration = 0;
    using f = fixture({
      clock: () => now,
      recovery: {
        recoveryBudget: {
          maxAttempts: hold === "task-budget" ? 1 : 24,
          maxElapsedMs: 6 * 3_600_000,
        },
      },
      workerObservation(id, observed) {
        now += duration;
        failure(id, observed);
      },
    });
    const conductor = f.conductor();
    await conductor.tick();
    await conductor.tick();
    duration = 60_000;
    now += 30_000;
    await conductor.tick();
    await conductor.tick();
    if (hold === "stage-retry-limit") {
      now += 120_000;
      await conductor.tick();
      await conductor.tick();
    }
    assert.equal(f.stage().holdReason, hold);
    const prior = f.store.v2TaskOperatorView(f.taskId)?.recoveryUsage;
    assert.deepEqual(prior, {
      attempts: hold === "task-budget" ? 1 : 2,
      elapsedMs: hold === "task-budget" ? duration : 2 * duration,
    });
    now += 12 * 3_600_000;
    if (hold === "task-budget") {
      using reopened = openTestStore(f.filename);
      reopened.store.configureWorkflow("v2");
      reopened.store.workflowRead((db) =>
        db.exec(`CREATE TEMP TRIGGER reject_reset_audit BEFORE INSERT ON events
          WHEN NEW.kind = 'task.recovery-budget-reset'
          BEGIN SELECT RAISE(ABORT, 'injected reset audit failure'); END`),
      );
      const before = f.stage();
      assert.throws(
        () =>
          reopened.store.resumeV2Task(f.taskId, before.revision, "operator-ui"),
        { code: "write-failed" },
      );
      assert.deepEqual(f.stage(), before);
      assert.deepEqual(
        f.store.v2TaskOperatorView(f.taskId)?.recoveryUsage,
        prior,
      );
    }
    f.store.resumeV2Task(f.taskId, f.stage().revision, "operator-ui");
    assert.partialDeepStrictEqual(
      recoveryEvents(f, "task.recovery-budget-reset")[0],
      {
        reason: hold,
        previousUsage: prior,
      },
    );
    assert.deepEqual(f.store.v2TaskOperatorView(f.taskId)?.recoveryUsage, {
      attempts: 0,
      elapsedMs: 0,
    });
    await conductor.tick();
    assert.equal(f.stage().holdReason, "transient-stage-retry");
  });
}

test("Check retries with host transient evidence and preserves the candidate", async () => {
  let now = Date.parse(at);
  const options: Options = {
    clock: () => now,
    verifyObservation: transientWorker(() => now),
  };
  using f = fixture(options);
  const conductor = await implement(f);
  await conductor.tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.stage().holdReason, "transient-stage-retry");
  const slotRequests = f.slotRequests();
  assert.equal(await conductor.tick(), false);
  assert.equal(f.slotRequests(), slotRequests);
  now += 30_000;
  delete options.verifyObservation;
  await conductor.tick();
  await conductor.tick();
  assert.equal(f.stage().stage, "ai-review");
  assert.equal(f.stage().candidateCommit, candidate);
  assert.equal(f.calls.filter((call) => call === "verify").length, 2);
  assert.equal(f.calls.filter((call) => call === "worker").length, 1);
});

test("a zero transient wait deadline produces a deadline hold without a budget charge", async () => {
  const now = Date.parse(at);
  using f = fixture({
    clock: () => now,
    recovery: { recoveryDeadlineMs: 0 },
    workerObservation: transientWorker(() => now),
  });
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  assert.equal(f.stage().holdReason, "recovery-deadline-passed");
  assert.deepEqual(recoveryEvents(f, "task.recovery-attempt"), []);
  assert.partialDeepStrictEqual(
    recoveryEvents(f, "task.recovery-wait-finished")[0],
    {
      result: "human",
      originalCode: "transient-stage-retry",
    },
  );
});

test("a stage record malformed during a transient failure leaves the deadline outcome unwritten", async () => {
  const now = Date.parse(at);
  let saved: ReturnType<typeof f.stage> | undefined;
  using f = fixture({
    clock: () => now,
    goalConcurrency: 2,
    recovery: { recoveryDeadlineMs: 0 },
    workerObservation(id, observed) {
      if (saved) return;
      saved = f.stage();
      transientWorker(() => now)(id, observed);
      corruptStageCollisions(f.store, f.taskId);
    },
  });
  const conductor = f.conductor();
  assert.equal(await conductor.tick(), true);
  const evidence = stageRecordOutcomeEvidence(f);

  await conductor.tick();

  assert.ok(saved);
  await assertStageRecordOutcomeContained(f, conductor, saved, evidence);
});

test("a stage record malformed during active recovery leaves its duration uncharged", async () => {
  let now = Date.parse(at);
  let executionId: string | undefined;
  using f = fixture({
    clock: () => now,
    workerObservation() {
      now += 1000;
      executionId = f.store.requireConductorExecution().id;
      corruptStageCollisions(f.store, f.taskId);
    },
  });
  const conductor = f.conductor();
  await conductor.tick();
  const saved = f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "implement",
    reason: "recovery-resumed",
  });
  assert.ok(saved);
  await conductor.tick();

  assert.ok(executionId);
  assert.deepEqual(f.stage(), { ...saved, collisions: -1 });
  assert.deepEqual(recoveryEvents(f, "task.recovery-duration"), []);
  assertStageWriteRejected(f, executionId);
});

test("an infrastructure retry allowance belongs to the current Check visit", async () => {
  const options: Options = { check: "infra", maxRetries: 1 };
  using f = fixture(options);
  const conductor = await implement(f);
  await conductor.tick();
  options.check = "pass";
  await conductor.tick();
  assert.equal(f.stage().stage, "ai-review");

  const reviewed = f.stage();
  f.store.transitionV2Task(
    f.taskId,
    reviewed.revision,
    restartV2CheckChange(reviewed),
  );
  options.check = "infra";
  await conductor.tick();
  await conductor.tick();
  assert.equal(f.stage().holdReason, null);
  await conductor.tick();
  assert.equal(f.stage().holdReason, "stage-retry-limit");
  assert.equal(f.stage().candidateCommit, candidate);
  assert.equal(recoveryEvents(f, "task.recovery-attempt").length, 3);
});

test("transient waits honor the configured deadline across a backwards clock adjustment", async () => {
  let now = Date.parse(at);
  const started = now;
  using f = fixture({
    clock: () => now,
    recovery: { recoveryDeadlineMs: 10_000 },
    workerObservation: transientWorker(() => now),
  });
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  const wait = f.store.v2TaskOperatorView(f.taskId)!.recoveryWait!;
  assert.equal(wait.stop.deadlineMs, started + 10_000);
  const slotRequests = f.slotRequests();
  now = started - 5_000;
  assert.equal(await conductor.tick(), false);
  now = started + 9_999;
  assert.equal(await conductor.tick(), false);
  now++;
  assert.equal(await conductor.tick(), true);
  assert.equal(f.stage().holdReason, "recovery-deadline-passed");
  assert.equal(f.slotRequests(), slotRequests);
  assert.equal(
    recoveryEvents(f, "task.recovery-wait-finished")[0].originalCode,
    "transient-stage-retry",
  );
});

for (const expired of [false, true]) {
  test(`the Operator can resume a recovery wait ${expired ? "after" : "before"} its deadline`, async () => {
    let now = Date.now() + (expired ? -5 : 5) * 60_000;
    const options: Options = {
      clock: () => now,
      recovery: { recoveryDeadlineMs: 90_000 },
      workerObservation: transientWorker(() => now),
    };
    using f = fixture(options);
    const conductor = f.conductor();
    await conductor.tick();
    await conductor.tick();
    f.store.resumeV2Task(f.taskId, f.stage().revision, "operator-ui");
    assert.equal(f.stage().holdReason, null);
    assert.equal(f.store.v2TaskOperatorView(f.taskId)?.recoveryWait, undefined);
    assert.partialDeepStrictEqual(
      recoveryEvents(f, "task.recovery-wait-finished")[0],
      {
        result: expired ? "operator-resumed" : "operator-cancelled",
        originalCode: "transient-stage-retry",
      },
    );
    now += expired ? 90_000 : 0;
    delete options.workerObservation;
    await conductor.tick();
    assert.equal(f.stage().stage, "check");
  });
}

test("invalid private recovery settings surface once and leave the Conductor disabled", async () => {
  let reads = 0;
  using f = fixture({
    readRecoverySettings() {
      reads++;
      return parseConfig({ version: 1, recovery: { deadlineMs: -1 } }, "local")
        .recovery;
    },
  });
  const conductor = f.conductor();
  await assert.rejects(
    conductor.tick(),
    (error) =>
      error instanceof ConfigError &&
      /local.json.*recovery.deadlineMs/.test(error.message),
  );
  assert.equal(await conductor.tick(), false);
  assert.equal(await conductor.tick(), false);
  assert.equal(reads, 1);
  assert.equal(f.stage().stage, "plan");
  assert.equal(f.slotRequests(), 0);
  assert.deepEqual(f.calls, []);
});

const routineQuestion = {
  kind: "routine",
  target: "example ordering",
  evidence: "The base uses ascending order.",
  text: "Which order should the example use?",
} as const;

function plannerAnswer(
  text = "Use the base order.",
  citations: readonly string[] = ["README.md"],
) {
  return { kind: "answer", text, basis: "repo-doc", citations };
}

test("D20 a one-slot wait remembers VM probes for questions and diagnosis", async () => {
  using f = fixture({
    registerInitialTask: true,
    noSlot: true,
    plannerQuestion: async () => assert.fail("Planner used the occupied slot"),
    investigator: {
      investigate: async () =>
        assert.fail("Investigator used the occupied slot"),
    },
  });
  pinFixtureExecutor(f, f.taskId);
  const conductor = f.conductor(undefined, undefined, true);
  try {
    await conductor.tickAndWait();
    assert.equal(conductor.executions[0]?.status, "waiting-for-slot");

    const questionGoal = registerFixtureGoal(f, "Goal with a routine question");
    const questionTask = registerFixtureTask(
      f,
      questionGoal,
      "Task waiting for Planner",
    );
    const question = pinFixtureExecutor(f, questionTask);
    f.store.workflowWrite((db, audit) =>
      saveExecutorQuestion(db, audit, question, routineQuestion),
    );

    const diagnosisGoal = registerFixtureGoal(
      f,
      "Goal waiting for a diagnosis",
    );
    const diagnosisTask = registerFixtureTask(
      f,
      diagnosisGoal,
      "Task waiting for Investigator",
    );
    pinFixtureExecutor(f, diagnosisTask);
    holdForDiagnosis(f, "actor-failed", diagnosisTask);

    const starts = (taskId: string) =>
      f.store
        .listEvents({ subjectId: taskId, limit: 40 })
        .filter(({ kind }) => kind === "conductor.execution-started").length;
    for (let tick = 0; tick < 5; tick++) await conductor.tickAndWait();
    assert.equal(starts(questionTask), 1);
    assert.equal(starts(diagnosisTask), 1);

    // The question's Task revision is unchanged, but the Planner's inputs changed.
    const note = f.store.getGoalNote(questionGoal)!;
    assert.equal(
      f.store.editHumanGoalNote(
        questionGoal,
        note.version,
        {
          purpose: "Keep the order consistent in every example.",
          acceptance: f.store.getGoal(questionGoal)!.content.acceptance,
        },
        "operator-ui",
      ),
      null,
    );
    assert.equal(f.store.v2Task(questionTask)?.revision, question.revision);
    for (let tick = 0; tick < 5; tick++) await conductor.tickAndWait();
    assert.equal(starts(questionTask), 2);
    assert.equal(starts(diagnosisTask), 1);
  } finally {
    await conductor.stop();
  }
});

test("Executor releases the only slot, then resumes its WorkSession after a Planner answer", async () => {
  const question = { ...routineQuestion, kind: "specification" } as const;
  using f = fixture({
    questions: [question],
    async plannerQuestion(input) {
      assert.deepEqual(input.question, question);
      assert.equal(input.main, base);
      assert.equal(input.note.goalId, f.goalId);
      return {
        ...plannerAnswer("Use ascending order.", [
          input.note.sections["purpose-acceptance"][0]!.provenance
            .sourceRecordId,
        ]),
        basis: "acceptance-criteria",
      };
    },
  });
  const conductor = f.conductor();
  await conductor.tick();
  const session = f.stage().workSessionId;
  await conductor.tick();
  assert.equal(f.slotHeld(), false);
  assert.deepEqual(f.calls, ["current-main", "initialize", "worker"]);
  assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId)?.wait, {
    waitingFor: "planner",
    nextAutomatic: "planner-turn",
    since:
      f.store.v2TaskOperatorView(f.taskId)?.question &&
      f.store
        .listEvents({ subjectId: f.taskId, limit: 100 })
        .find(({ kind }) => kind === "task.question-asked")?.at,
  });
  await conductor.tick();
  assert.equal(f.slotHeld(), false);
  assert.deepEqual(f.calls.slice(-2), ["worker", "ask-planner"]);
  const qa = f.store.getGoalNote(f.goalId)?.sections.qa[0];
  assert.equal(qa?.response?.text, "Use ascending order.");
  assert.equal(qa?.response?.provenance.writer, "planner");
  assert.equal(qa?.question.provenance.taskId, f.taskId);
  assert.ok(qa?.question.provenance.executionId);
  const citation = f.store.getGoalNote(f.goalId)!.sections[
    "purpose-acceptance"
  ][0]!.provenance.sourceRecordId;
  assert.partialDeepStrictEqual(
    f.store.getGoalNote(f.goalId)?.sections.decisions.at(-1),
    {
      provenance: { writer: "planner", trust: "ai-judgment" },
      provisional: { basis: "acceptance-criteria", citations: [citation] },
    },
  );
  const digest = contentDigest([citation]);
  assert.partialDeepStrictEqual(
    f.store
      .listEvents({ subjectId: f.taskId, limit: 100 })
      .find(({ kind }) => kind === "policy.gray-allowed")?.data,
    { basis: "acceptance-criteria", digest, questionKind: "specification" },
  );
  assert.partialDeepStrictEqual(
    f.store.humanDecisionSnapshot().plannerQuestionCandidates?.[0],
    {
      taskId: f.taskId,
      basis: "acceptance-criteria",
      digest,
      questionText: question.text,
      text: "Use ascending order.",
    },
  );
  assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
    holdReason: null,
    question: { pending: false, canAnswer: false },
    plannerAnswers: [
      {
        questionText: question.text,
        text: "Use ascending order.",
        basis: "acceptance-criteria",
        citations: [citation],
      },
    ],
  });
  await conductor.tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.stage().workSessionId, session);
  assert.deepEqual(f.calls.slice(-3), ["worker", "ask-planner", "worker"]);
});

test("a Planner answer can cite the audited terminal stage of a sibling Task", async () => {
  let terminalEventId: string;
  using f = fixture({
    questions: [routineQuestion],
    async plannerQuestion({ note }) {
      assert.partialDeepStrictEqual(note.sections["host-records"], [
        {
          stage: "withdrawn",
          provenance: {
            writer: "conductor",
            trust: "host-record",
            sourceRecordId: terminalEventId,
            executionId: null,
          },
        },
      ]);
      return {
        ...plannerAnswer("Use the remaining Task.", [terminalEventId]),
        basis: "goal-note",
      };
    },
  });
  const sibling = registerFixtureTask(f, f.goalId, "Superseded Task");
  f.store.transitionV2Task(sibling, f.store.v2Task(sibling)!.revision, {
    stage: "withdrawn",
    reason: "fixture-withdrawn",
  });
  terminalEventId = f.store
    .listEvents({ subjectId: sibling, limit: 20 })
    .find(({ kind }) => kind === "task.stage-changed")!.id;
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  await conductor.tick();
  assert.partialDeepStrictEqual(
    f.store.v2TaskOperatorView(f.taskId)?.plannerAnswers,
    [{ basis: "goal-note", citations: [terminalEventId] }],
  );
});

for (const stage of ["implement", "check", "ai-review"] as const) {
  test(`Planner overturn defers while ${stage} runs and resumes the same WorkSession`, async () => {
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const pause = async () => {
      started.resolve();
      await finished.promise;
    };
    let executions = 0;
    using f = fixture({
      questions: [routineQuestion],
      plannerQuestion: async () => plannerAnswer(),
      async runWorker() {
        if (++executions === 2 && stage === "implement") await pause();
      },
      ...(stage === "check" && { runVerify: pause }),
      ...(stage === "ai-review" && { runReview: pause }),
    });
    const conductor = f.conductor(undefined, undefined, true);
    try {
      await conductor.tickAndWait(); // pin base
      await conductor.tickAndWait(); // first Executor asks a question
      await conductor.tickAndWait(); // Planner answers
      for (let i = 0; i < 2 && f.stage().stage !== stage; i++)
        await conductor.tickAndWait();
      const before = f.stage();
      assert.equal(before.stage, stage);
      const history = await dispatchPolicy(
        f.store,
        "decision.plannerAnswers",
        {},
      );
      assert.ok(history && "result" in history);
      const [entry] = (history.result as PlannerAnswerHistory).entries;
      assert.ok(entry?.canOverturn);
      assert.equal(await conductor.tick(), true);
      await started.promise;
      const [running] = conductor.executions;
      assert.ok(running);
      assert.deepEqual(
        await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
          taskRef: entry.taskRef,
          answerEventId: entry.answerEventId,
          expectedRevision: entry.revision,
          text: "Use descending order.",
        }),
        { result: { delivery: "pending" } },
      );
      assert.partialDeepStrictEqual(f.stage(), {
        stage,
        holdReason: "planner-overturn-pending",
        journalAttempt: before.journalAttempt,
        roundTrips: before.roundTrips,
        workSessionId: before.workSessionId,
        candidateCommit: before.candidateCommit,
      });
      assert.partialDeepStrictEqual(
        f.store.v2TaskOperatorView(f.taskId)?.wait,
        {
          waitingFor: "planner-overturn-pending",
          nextAutomatic: "apply-planner-overturn",
        },
      );
      assert.equal(await conductor.tick(), false);
      finished.resolve();
      await conductor.waitForCompletion(running.executionId);
      assert.partialDeepStrictEqual(f.stage(), {
        stage: "implement",
        holdReason: null,
        journalAttempt: before.journalAttempt + 1,
        roundTrips: before.roundTrips + 1,
        workSessionId: before.workSessionId,
        candidateCommit: null,
      });
      assert.match(f.store.v2OperatorNote(f.taskId)!, /Use descending order/);
      const taskEvents = f.store.listEvents({
        subjectId: f.taskId,
        limit: 100,
      });
      assert.partialDeepStrictEqual(
        taskEvents.find(({ kind }) => kind === "conductor.execution-finished")
          ?.data,
        { executionId: running.executionId, outcome: "discarded" },
      );
      const previousExecutions = executions;
      await conductor.tickAndWait();
      assert.equal(executions, previousExecutions + 1);
      assert.equal(f.stage().stage, "check");
      assert.equal(f.stage().workSessionId, before.workSessionId);
      assert.ok(
        f.stageEvents().every(({ hold }) => hold !== "conductor-error"),
      );
      assert.deepEqual(f.errors, []);
    } finally {
      finished.resolve();
      await conductor.stop();
    }
  });
}

for (const [code, holdReason, priorBoundary] of [
  ["verification-config-changed", null, undefined],
  ["fixture-open-failed", "unknown-stop", undefined],
  ["fixture-open-failed", "credential-leak", "credential-leak"],
] as const) {
  test(`a pending Planner correction handles a preparation error classified as ${holdReason ?? "non-boundary"}`, async () => {
    const opening = Promise.withResolvers<void>();
    const finishOpen = Promise.withResolvers<void>();
    const options: Options = {
      questions: [routineQuestion],
      plannerQuestion: async () => plannerAnswer(),
    };
    using f = fixture(options);
    const conductor = f.conductor(undefined, undefined, true);
    try {
      for (let i = 0; i < 3; i++) await conductor.tickAndWait();
      const [answer] = f.store.plannerAnswerHistory().entries;
      assert.ok(answer?.canOverturn);
      options.onOpen = async () => {
        opening.resolve();
        await finishOpen.promise;
        if (priorBoundary) {
          recordConductorBoundary(f.store, priorBoundary);
          recordConductorBoundary(f.store, "scan-incomplete");
        }
        throw new Error(code);
      };
      assert.equal(await conductor.tick(), true);
      await opening.promise;
      const [running] = conductor.executions;
      assert.ok(running);
      assert.deepEqual(
        await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
          taskRef: answer.taskRef,
          answerEventId: answer.answerEventId,
          expectedRevision: answer.revision,
          text: "Use descending order.",
        }),
        { result: { delivery: "pending" } },
      );
      finishOpen.resolve();
      await conductor.waitForCompletion(running.executionId);
      assert.deepEqual(f.errors, []);
      assert.partialDeepStrictEqual(f.stage(), {
        stage: "implement",
        holdReason,
        roundTrips: holdReason ? 0 : 1,
      });
      if (holdReason)
        assert.partialDeepStrictEqual(
          f.store
            .listEvents({ subjectId: f.taskId, limit: 30 })
            .find(({ kind }) => kind === "task.stage-changed")?.data,
          {
            stop: {
              kind: "boundary-violation",
              code: holdReason,
              ...(priorBoundary ? {} : { originalCode: code }),
            },
          },
        );
    } finally {
      finishOpen.resolve();
      await conductor.stop();
    }
  });
}

for (const [failure, overlappingAdvisory] of [
  ["credential-leak", false],
  ["scan-incomplete", false],
  ["scan-incomplete", true],
] as const) {
  test(`a pending Planner correction can be resumed after Check reports ${failure}${overlappingAdvisory ? " and advisory Check reports a leak" : ""}`, async () => {
    using repo = checkRepository();
    const gateStarted = Promise.withResolvers<void>();
    const gateVerdict = Promise.withResolvers<ExecResult>();
    const advisoryStarted = Promise.withResolvers<void>();
    const advisoryVerdict = Promise.withResolvers<ExecResult>();
    const unscannable = "fixture output with incomplete scan";
    const leak = () => checkExit(0, `Bearer ${"x".repeat(24)}`);
    let pauseGate = !overlappingAdvisory;
    using f = fixture({
      allowConcurrentSlots: overlappingAdvisory,
      candidatePin: repo.candidatePin,
      checkConfiguration: advisoryChecksConfig(repo.gitDir),
      questions: [routineQuestion],
      plannerQuestion: async () => plannerAnswer(),
      async scan(...sources) {
        if (sources.some((source) => String(source) === unscannable))
          throw new CredentialScanIncomplete();
      },
      async runCheck({ command }) {
        if (command.argv[0] === "advice") {
          advisoryStarted.resolve();
          return advisoryVerdict.promise;
        }
        if (!pauseGate) return checkExit();
        gateStarted.resolve();
        return gateVerdict.promise;
      },
    });
    const conductor = f.conductor(undefined, undefined, true);
    const advisory = f.conductor(undefined, undefined, true);
    try {
      for (let i = 0; i < 4; i++) await conductor.tickAndWait();
      assert.equal(f.stage().stage, "check");
      let advisoryId: string | undefined;
      if (overlappingAdvisory) {
        await conductor.tickAndWait();
        await conductor.tickAndWait();
        assert.equal(f.stage().stage, "human-review");
        assert.equal(await advisory.tick(), true);
        await advisoryStarted.promise;
        advisoryId = advisory.executions[0]!.executionId;
        f.store.transitionV2Task(f.taskId, f.stage().revision, {
          stage: "check",
          reason: "fixture-rerun-check",
          journalAttempt: f.stage().journalAttempt + 1,
        });
        pauseGate = true;
      }
      const before = f.stage();
      const [answer] = f.store.plannerAnswerHistory().entries;
      assert.ok(answer?.canOverturn);
      assert.equal(await conductor.tick(), true);
      await gateStarted.promise;
      const gateId = conductor.executions[0]!.executionId;
      assert.deepEqual(
        await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
          taskRef: answer.taskRef,
          answerEventId: answer.answerEventId,
          expectedRevision: answer.revision,
          text: "Use descending order.",
        }),
        { result: { delivery: "pending" } },
      );
      assert.equal(f.stage().holdReason, "planner-overturn-pending");
      gateVerdict.resolve(
        failure === "credential-leak" ? leak() : checkExit(0, unscannable),
      );
      await conductor.waitForCompletion(gateId);
      assert.partialDeepStrictEqual(f.stage(), {
        stage: "check",
        holdReason: failure,
        journalAttempt: before.journalAttempt,
        candidateCommit: before.candidateCommit,
      });
      if (advisoryId) {
        advisoryVerdict.resolve(leak());
        await advisory.waitForCompletion(advisoryId);
        assert.partialDeepStrictEqual(advisoryNotices(f), [
          { kind: "task-v2-advisory-notice", weight: "info" },
        ]);
      }
      const held = f.stage();
      assert.equal(held.holdReason, advisoryId ? "credential-leak" : failure);
      const task = await readOperatorTask(f.store, f.root, f.taskId);
      assert.partialDeepStrictEqual(task?.workflow, {
        plannerOverturnBoundaryHeld: true,
        wait: { nextAutomatic: null },
      });
      assert.partialDeepStrictEqual(f.store.workplaceUpdateResumable(), [
        { ref: answer.taskRef, holdCode: held.holdReason },
      ]);
      assert.equal(await conductor.tick(), false);
      assert.equal(f.store.v2OperatorNote(f.taskId), undefined);
      f.store.resumeV2Task(f.taskId, held.revision, "operator-ui");
      assert.partialDeepStrictEqual(f.stage(), {
        stage: "implement",
        holdReason: null,
        roundTrips: before.roundTrips + 1,
        journalAttempt: before.journalAttempt + 1,
        candidateCommit: null,
        candidateDigest: null,
        checkDigest: null,
      });
      assert.match(f.store.v2OperatorNote(f.taskId)!, /Use descending order/);
      assert.partialDeepStrictEqual(
        f.store
          .listEvents({ subjectId: f.taskId, limit: 30 })
          .find(({ kind }) => kind === "task.work-session-reset-requested")
          ?.data,
        {
          revision: f.stage().revision,
          reason: held.holdReason,
          decision: "operator-resume",
        },
      );
      if (failure === "credential-leak") {
        const nextPin = { ...repo.candidatePin, candidate: repo.commitHead() };
        f.changePin(nextPin);
        await conductor.tickAndWait();
        assert.partialDeepStrictEqual(f.stage(), {
          stage: "check",
          holdReason: null,
          candidateCommit: nextPin.candidate,
        });
        await conductor.tickAndWait();
        const laterHold = f.stage();
        assert.partialDeepStrictEqual(laterHold, {
          stage: "check",
          holdReason: "credential-leak",
        });
        assert.throws(
          () =>
            f.store.resumeV2Task(f.taskId, laterHold.revision, "operator-ui"),
          { code: "invalid-transition" },
        );
        assert.deepEqual(f.store.workplaceUpdateResumable(), []);
        assert.deepEqual(f.stage(), laterHold);
      }
    } finally {
      gateVerdict.resolve(checkExit());
      advisoryVerdict.resolve(checkExit());
      await Promise.all([conductor.stop(), advisory.stop()]);
    }
  });
}

test("restart holds a pending Planner correction when the old execution never settled", async () => {
  using f = fixture({
    questions: [routineQuestion],
    plannerQuestion: async () => plannerAnswer(),
  });
  const conductor = f.conductor();
  for (let i = 0; i < 3; i++) await conductor.tick();
  const before = f.stage();
  const execution = f.store.reserveConductorExecution(randomUUID(), {
    work: "stage",
    task: before,
  });
  assert.ok(execution);
  try {
    const [answer] = f.store.plannerAnswerHistory().entries;
    assert.ok(answer?.canOverturn);
    assert.deepEqual(
      await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
        taskRef: answer.taskRef,
        answerEventId: answer.answerEventId,
        expectedRevision: answer.revision,
        text: "Use descending order.",
      }),
      { result: { delivery: "pending" } },
    );
    recordConductorBoundary(f.store, "credential-leak", execution);
  } finally {
    // Simulate the loss of in-memory execution state on process exit.
    reservedConductorExecutions.delete(execution.id);
  }
  using reopened = openTestStore(f.filename);
  const { store } = reopened;
  await store.recoverConductorExecutions(async (pid) => pid === process.pid);
  const held = store.v2TaskOperatorView(f.taskId)!;
  assert.partialDeepStrictEqual(held, {
    stage: before.stage,
    holdReason: "unknown-stop",
    journalAttempt: before.journalAttempt,
    plannerOverturnBoundaryHeld: true,
  });
  assert.equal(store.nextStartableV2Task(), null);
  assert.equal(store.v2OperatorNote(f.taskId), undefined);
  assert.partialDeepStrictEqual(
    store
      .listEvents({ subjectId: f.taskId, limit: 30 })
      .find(({ kind }) => kind === "task.stage-changed")?.data,
    {
      reason: "planner-overturn-boundary",
      stop: {
        kind: "boundary-violation",
        code: "unknown-stop",
        originalCode: "runtime-restarted",
      },
    },
  );
  store.resumeV2Task(f.taskId, held.revision, "operator-ui");
  assert.partialDeepStrictEqual(store.v2Task(f.taskId), {
    stage: "implement",
    holdReason: null,
    journalAttempt: before.journalAttempt + 1,
  });
  assert.partialDeepStrictEqual(
    store
      .listEvents({ subjectId: f.taskId, limit: 30 })
      .find(({ kind }) => kind === "task.work-session-reset-requested")?.data,
    {
      revision: store.v2Task(f.taskId)!.revision,
      reason: "unknown-stop",
      decision: "operator-resume",
    },
  );
  assert.match(store.v2OperatorNote(f.taskId)!, /Use descending order/);
});

test("resuming a credential-leak hold during collision rebuild delivers the Planner correction to the Executor", async () => {
  const importing = Promise.withResolvers<void>();
  const finishImport = Promise.withResolvers<void>();
  const instructions: (string | undefined)[] = [];
  const imports: string[] = [];
  let main = base;
  using f = fixture({
    questions: [routineQuestion],
    plannerQuestion: async () => plannerAnswer(),
    currentMain: () => main,
    async importV2Base(commit) {
      imports.push(commit);
      if (imports.length === 1) {
        importing.resolve();
        await finishImport.promise;
        recordConductorBoundary(f.store, "credential-leak");
      }
    },
    async runWorker(taskId) {
      instructions.push(f.store.v2OperatorNote(taskId));
    },
  });
  const conductor = f.conductor(undefined, undefined, true);
  try {
    for (let i = 0; i < 4; i++) await conductor.tickAndWait();
    assert.equal(f.stage().stage, "check");
    const collision = holdForDiagnosis(f, "collision-limit", f.taskId, {
      collisions: 3,
    });
    const rebuilding = f.store.operatorV2TaskAction(
      f.taskId,
      collision.revision,
      "rebuild",
      "operator-ui",
    )!;
    assert.equal(rebuilding.stage, "implement");
    assert.equal(await conductor.tick(), true);
    const [running] = conductor.executions;
    assert.ok(running);
    await Promise.race([
      importing.promise,
      conductor.waitForCompletion(running.executionId).then(() => {
        assert.fail("Implement settled before base import");
      }),
    ]);
    const [answer] = f.store.plannerAnswerHistory().entries;
    assert.ok(answer?.canOverturn);
    assert.deepEqual(
      await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
        taskRef: answer.taskRef,
        answerEventId: answer.answerEventId,
        expectedRevision: answer.revision,
        text: "Use descending order.",
      }),
      { result: { delivery: "pending" } },
    );
    finishImport.resolve();
    await conductor.waitForCompletion(running.executionId);
    const held = f.stage();
    assert.partialDeepStrictEqual(held, {
      stage: "implement",
      holdReason: "credential-leak",
      journalAttempt: rebuilding.journalAttempt,
    });
    assert.equal(
      f.store.workflowRead((db) => v2CollisionRebuildPending(db, held)),
      true,
    );
    assert.equal(f.store.v2OperatorNote(f.taskId), undefined);
    using faulted = openTestStore(f.filename);
    faulted.store.workflowRead((db) =>
      db.exec(`
        CREATE TEMP TRIGGER reject_rebuild_carry BEFORE INSERT ON events
        WHEN NEW.kind = 'task.collision-rebuild-carried'
        BEGIN SELECT RAISE(ABORT, 'fixture fault'); END;
      `),
    );
    assert.throws(
      () => faulted.store.resumeV2Task(f.taskId, held.revision, "operator-ui"),
      { code: "write-failed" },
    );
    assert.deepEqual(f.stage(), held);
    assert.equal(f.store.v2OperatorNote(f.taskId), undefined);
    assert.equal(await conductor.tick(), false);
    f.store.resumeV2Task(f.taskId, held.revision, "operator-ui");
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "implement",
      holdReason: null,
      journalAttempt: held.journalAttempt + 1,
      roundTrips: held.roundTrips + 1,
    });
    assert.partialDeepStrictEqual(
      f.store
        .listEvents({ subjectId: f.taskId, limit: 30 })
        .find(({ kind }) => kind === "task.work-session-reset-requested")?.data,
      {
        revision: f.stage().revision,
        reason: "credential-leak",
        decision: "operator-resume",
      },
    );
    const previousWorkers = instructions.length;
    main = "f".repeat(40);
    f.changePin({ ...pin, base: main });
    await conductor.tickAndWait();
    assert.deepEqual(imports, [base, main]);
    assert.equal(f.stage().baseMainCommit, main);
    assert.equal(instructions.length, previousWorkers);
    await conductor.tickAndWait();
    assert.equal(f.stage().stage, "check");
    assert.equal(instructions.length, previousWorkers + 1);
    assert.match(instructions.at(-1)!, /Use descending order/);
    assert.deepEqual(f.errors, []);
  } finally {
    finishImport.resolve();
    await conductor.stop();
  }
});

test("a Planner correction during Implement creates a new recovery stage run", async () => {
  const options: Options = {
    clock: () => Date.parse(at),
    questions: [routineQuestion],
    plannerQuestion: async () => plannerAnswer(),
  };
  using f = fixture(options);
  const conductor = f.conductor();
  for (let i = 0; i < 3; i++) await conductor.tick();
  const [answer] = f.store.plannerAnswerHistory().entries;
  assert.ok(answer?.canOverturn);
  assert.deepEqual(
    await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
      taskRef: answer.taskRef,
      answerEventId: answer.answerEventId,
      expectedRevision: answer.revision,
      text: "Use descending order.",
    }),
    { result: { delivery: "revision" } },
  );
  const revised = f.stage();
  assert.equal(revised.stage, "implement");
  options.workerObservation = transientWorker(options.clock!);
  await conductor.tick();
  assert.equal(f.stage().holdReason, "transient-stage-retry");
  assert.partialDeepStrictEqual(
    recoveryEvents(f, "task.recovery-attempt").at(-1),
    {
      kind: "transient-stage-retry",
      stageRun: contentDigest([
        revised.stage,
        revised.roundTrips,
        revised.candidateCommit,
        revised.revision,
      ]),
    },
  );
});

test("questions in a human-routed Planner basis go straight to the operator", async () => {
  using f = fixture({
    questions: [{ ...routineQuestion, basis: "repo-doc" }],
    plannerQuestion: async () => assert.fail("Planner must not be called"),
  });
  f.store.setPlannerQuestionRouting("repo-doc", true);
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  await conductor.tick();
  assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
    holdReason: "executor-question",
    question: { canAnswer: true, reason: "planner-basis-ask-human" },
  });
  assert.ok(
    !f.store
      .listEvents({ subjectId: f.taskId, limit: 30 })
      .some(({ kind }) => kind === "task.question-planner-started"),
  );
});

for (const question of [
  routineQuestion,
  { ...routineQuestion, basis: "repo-doc" },
] as const) {
  test(`a question with ${"basis" in question ? "a different" : "no suggested"} basis stays delegated when another basis is human-routed`, async () => {
    using f = fixture({
      questions: [question],
      plannerQuestion: async () => plannerAnswer(),
    });
    f.store.setPlannerQuestionRouting("goal-note", true);
    const conductor = f.conductor();
    await conductor.tick();
    await conductor.tick();
    await conductor.tick();
    assert.equal(
      f.store.v2TaskOperatorView(f.taskId)?.plannerAnswers?.length,
      1,
    );
  });
}

test("a Planner answer is escalated if its confirmed basis is human-routed", async () => {
  using f = fixture({
    questions: [{ ...routineQuestion, basis: "existing-behavior" }],
    plannerQuestion: async () => plannerAnswer(),
  });
  f.store.setPlannerQuestionRouting("repo-doc", true);
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  await conductor.tick();
  assert.ok(f.calls.includes("ask-planner"));
  assert.partialDeepStrictEqual(f.store.v2TaskOperatorView(f.taskId), {
    holdReason: "executor-question",
    question: { canAnswer: true, reason: "planner-basis-ask-human" },
  });
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.plannerAnswers, undefined);
});

test("an invalid VM budget holds a pending Executor question before Planner launch", async () => {
  let invalidBudget = false;
  using f = fixture({
    questions: [routineQuestion],
    plannerQuestion: async () => assert.fail("Planner called"),
    onSlotRequest(profile) {
      if (invalidBudget && profile === "base")
        throw new ConfigError(
          "vmJobs",
          "Fixture budget exceeded",
          "Increase the budget",
        );
    },
  });
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  invalidBudget = true;
  assert.equal(await conductor.tick(), true);
  assert.equal(
    f.store.v2TaskOperatorView(f.taskId)?.holdReason,
    "config-invalid",
  );
  assert.equal(await conductor.tick(), false);
  assert.ok(
    !f.store
      .listEvents({ subjectId: f.taskId, limit: 30 })
      .some(({ kind }) => kind === "task.question-planner-started"),
  );
});

test("a mixed-trust citation list sends a follow-up question to the Operator", async () => {
  using f = fixture({
    questions: [
      routineQuestion,
      { ...routineQuestion, target: "a different example" },
    ],
    async plannerQuestion({ note }) {
      const prior = note.sections.decisions.find((entry) => entry.provisional);
      if (!prior) return plannerAnswer();
      return {
        ...plannerAnswer("Use the same order again.", [
          note.sections["purpose-acceptance"][0]!.provenance.sourceRecordId,
          prior.provenance.sourceRecordId,
        ]),
        basis: "goal-note",
      };
    },
  });
  const conductor = f.conductor();
  for (let index = 0; index < 5; index++) await conductor.tick();
  const view = f.store.v2TaskOperatorView(f.taskId);
  assert.partialDeepStrictEqual(view, {
    holdReason: "executor-question",
    question: { reason: "invalid-answer", canAnswer: true },
  });
  assert.equal(view?.plannerAnswers?.length, 1);
});

for (const [question, reason] of [
  [{ ...routineQuestion, kind: "approval" }, "approval"],
  [{ ...routineQuestion, kind: "host-check" }, "host-check"],
  [{ ...routineQuestion, kind: "secrets" }, "secrets"],
  ["scan-incomplete", "scan-incomplete"],
  ["invalid-question", "invalid-question"],
] as const satisfies readonly (readonly [CapturedQuestion, string])[]) {
  test(`Executor question goes directly to the Operator for ${reason}`, async () => {
    using f = fixture({
      questions: [question],
      plannerQuestion: async () => assert.fail("Planner called"),
    });
    const conductor = f.conductor();
    await conductor.tick();
    await conductor.tick();
    const before = f.slotRequests();
    await conductor.tick();
    assert.equal(f.slotRequests(), before);
    assert.equal(f.stage().holdReason, "executor-question");
    const view = f.store.v2TaskOperatorView(f.taskId)!;
    assert.equal(view.question?.reason, reason);
    assert.equal(view.question?.canAnswer, true);
    assert.equal(view.wait?.waitingFor, "operator-answer");
    assert.equal(view.wait?.nextAutomatic, null);
    assert.ok(view.wait?.since);
    assert.ok(view.wait.lastProgressAt >= view.wait.since);
  });
}

for (const [outcome, reason] of [
  [new Error("unavailable"), "planner-failed"],
  [new GoalPlannerFailure("scan-incomplete"), "scan-incomplete"],
  [{ kind: "answer", text: " ", approval: true }, "invalid-answer"],
  [{ kind: "answer", text: "Follow the first example." }, "invalid-answer"],
  [plannerAnswer("Follow the first example.", []), "invalid-answer"],
  [
    plannerAnswer("Follow the first example.", ["does-not-exist.md"]),
    "invalid-answer",
  ],
  [
    { kind: "escalate", text: "This needs a spec decision." },
    "planner-escalated",
  ],
] as const) {
  test(`Planner question hands off to the Operator for ${reason} (${JSON.stringify(outcome)})`, async () => {
    using f = fixture({
      questions: [{ ...routineQuestion, kind: "specification" }],
      plannerQuestion: async () => {
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
    });
    const conductor = f.conductor();
    for (let index = 0; index < 3; index++) await conductor.tick();
    const view = f.store.v2TaskOperatorView(f.taskId)!;
    assert.equal(view.holdReason, "executor-question");
    assert.equal(view.question?.reason, reason);
    if (reason === "planner-escalated")
      assert.equal(view.question?.escalation, "This needs a spec decision.");
    assert.equal(f.slotHeld(), false);
  });
}

test("human answer survives reopening the store and resumes only the pending Executor", async () => {
  using f = fixture({
    questions: [
      {
        ...routineQuestion,
        kind: "specification",
        card: {
          type: "spec-choice",
          question: "Which order?",
          options: [{ label: "Ascending", outcome: "Use ascending order" }],
          points: [],
        },
      },
    ],
  });
  const conductor = f.conductor();
  for (let index = 0; index < 3; index++) await conductor.tick();
  using reopened = openTestStore(f.filename);
  const store = reopened.store;
  const restarted = f.conductor(store);
  const prior = store.v2TaskOperatorView(f.taskId)!;
  assert.equal(await restarted.tick(), false);
  const input = {
    id: f.taskId,
    revision: prior.revision,
    questionId: prior.question!.id,
    text: "Ascending: Use ascending order",
    selectedLabel: "Ascending",
  };
  assert.deepEqual(await taskQuestionAction(store, input, "automation"), {
    error: { code: "approval-forbidden" },
  });
  assert.deepEqual(
    await taskQuestionAction(store, input, "operator-ui", async () => {
      throw new Error("fixture scanner unavailable");
    }),
    { error: { code: "scan-incomplete" } },
  );
  assert.equal(store.v2TaskOperatorView(f.taskId)?.question?.canAnswer, true);
  assert.equal(store.getGoalNote(f.goalId)?.sections.qa.length, 0);
  assert.throws(
    () => store.resumeV2Task(f.taskId, prior.revision, "cli"),
    /invalid-transition/,
  );
  assert.ok(
    "result" in (await taskQuestionAction(store, input, "operator-ui")),
  );
  assert.ok("error" in (await taskQuestionAction(store, input, "operator-ui")));
  assert.equal(store.v2TaskOperatorView(f.taskId)?.question?.writer, "human");
  assert.deepEqual(store.humanDecisionSnapshot(), {
    previous: [
      {
        type: "spec-choice",
        answer: { kind: "choice", label: "Ascending" },
        count: 1,
      },
    ],
    candidates: [],
  });
  const note = store.getGoalNote(f.goalId)!;
  assert.equal(note.sections.decisions.at(-1)?.change, "specification");
  assert.equal(
    note.sections.qa.at(-1)?.response?.provenance.trust,
    "canonical",
  );
  await restarted.tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.stage().workSessionId, prior.workSessionId);
});

test("a changed evidence record spends another attempt, but repeating the same record goes to the Operator", async () => {
  const changed = {
    ...routineQuestion,
    evidence: "The test fixture expects descending order.",
  };
  using f = fixture({
    questions: [
      { ...routineQuestion, kind: "specification" },
      { ...changed, kind: "scope" },
      {
        ...changed,
        kind: "specification",
        text: "Please confirm the order again.",
      },
    ],
    plannerQuestion: async () => plannerAnswer("Follow the test fixture."),
  });
  const conductor = f.conductor();
  for (let index = 0; index < 7; index++) await conductor.tick();
  const view = f.store.v2TaskOperatorView(f.taskId)!;
  assert.equal(view.question?.reason, "repeated-question");
  assert.equal(view.holdReason, "executor-question");
  assert.equal(view.recoveryUsage?.attempts, 2);
  assert.equal(f.calls.filter((call) => call === "ask-planner").length, 2);
});

test("routine answers count toward the three-answer limit and the fourth routine question goes to the Operator", async () => {
  using f = fixture({
    questions: (["routine", "scope", "specification", "routine"] as const).map(
      (kind, index) => ({
        ...routineQuestion,
        kind,
        target: `example ${index}`,
      }),
    ),
    plannerQuestion: async () => plannerAnswer(),
  });
  const conductor = f.conductor();
  for (let index = 0; index < 9; index++) await conductor.tick();
  assert.equal(f.calls.filter((call) => call === "ask-planner").length, 3);
  const view = f.store.v2TaskOperatorView(f.taskId)!;
  assert.equal(view.plannerAnswers?.length, 3);
  assert.equal(view.recoveryUsage?.attempts, 3);
  assert.equal(view.holdReason, "executor-question");
  assert.equal(view.question?.reason, "planner-specification-limit");
  assert.equal(view.question?.canAnswer, true);
});

test("Planner rule candidates expose only screened text and leave the list after a merge or withdrawal", async () => {
  for (const finish of ["merged", "withdrawn"] as const) {
    using f = fixture({
      questions: [routineQuestion],
      plannerQuestion: async () => plannerAnswer("Use the fixture order."),
    });
    const conductor = f.conductor();
    for (let index = 0; index < 3; index++) await conductor.tick();
    const snapshot = (scan?: Parameters<typeof dispatchPolicy>[3]) =>
      dispatchPolicy(f.store, "decision.humanHistory", {}, scan);
    assert.partialDeepStrictEqual(await snapshot(), {
      result: {
        plannerQuestionCandidates: [
          {
            questionText: routineQuestion.text,
            text: "Use the fixture order.",
          },
        ],
      },
    });
    for (const withheld of [routineQuestion.text, "Use the fixture order."]) {
      assert.deepEqual(
        await snapshot(async (...sources) => {
          if (sources.some((source) => String(source).includes(withheld)))
            throw new ClaudeRunError("credential-leak");
        }),
        {
          result: {
            previous: [],
            candidates: [],
            plannerQuestionCandidates: [],
          },
        },
      );
    }
    if (finish === "withdrawn") {
      f.store.transitionV2Task(f.taskId, f.stage().revision, {
        stage: "withdrawn",
        reason: "fixture-withdrawal",
      });
    } else {
      f.store.workflowWrite((_db, audit) => {
        audit.append("task.publish-result", "task", f.taskId, {
          step: "observe-merge",
          state: "merged",
        });
      });
      assert.equal(f.stage().stage, "implement");
    }
    assert.deepEqual(await snapshot(), {
      result: { previous: [], candidates: [] },
    });
  }
});

test("Task reply withholds Planner answers rejected by the complete response scan", async () => {
  const marker = "Fixture answer rejected only in the complete reply.";
  using f = fixture({
    questions: [routineQuestion],
    plannerQuestion: async () => plannerAnswer(marker),
  });
  const conductor = f.conductor();
  for (let index = 0; index < 3; index++) await conductor.tick();
  const reply = await readOperatorTask(f.store, f.root, f.taskId);
  assert.equal(reply?.workflow?.plannerAnswers?.[0]?.text, marker);
  await screenOperatorReadReply(
    "task.get",
    reply,
    JSON.stringify(reply),
    async (source) => {
      if (String(source).includes('"plannerAnswers":'))
        throw new ClaudeRunError("credential-leak");
    },
  );
  assert.equal(reply?.workflow?.plannerAnswers, undefined);
});

test("a failed gray-zone audit rolls back the answer and prevents Executor resumption", async () => {
  using f = fixture({
    questions: [{ ...routineQuestion, kind: "specification" }],
    plannerQuestion: async () => plannerAnswer(),
  });
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  const note = f.store.getGoalNote(f.goalId)!;
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER reject_question_audit BEFORE INSERT ON events
    WHEN NEW.kind = 'policy.gray-allowed'
    BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END;
  `),
  );
  await assert.rejects(conductor.tick(), { code: "write-failed" });
  assert.equal(f.calls.filter((call) => call === "worker").length, 1);
  assert.equal(f.slotHeld(), false);
  assert.deepEqual(f.store.getGoalNote(f.goalId), note);
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.plannerAnswers, undefined);
  assert.ok(
    !f.store
      .listEvents({ subjectId: f.taskId, limit: 100 })
      .some(({ kind }) => kind === "task.question-answered"),
  );
  using reopened = openTestStore(f.filename);
  await reopened.store.recoverConductorExecutions(async () => true);
  await f.conductor(reopened.store).tick();
  assert.equal(
    reopened.store.v2TaskOperatorView(f.taskId)?.question?.reason,
    "planner-interrupted",
  );
  assert.equal(f.calls.filter((call) => call === "ask-planner").length, 1);
});

test("PR 6 Task budget stops a new-evidence re-ask before Planner launch", async () => {
  using f = fixture({
    questions: [
      routineQuestion,
      { ...routineQuestion, evidence: "New evidence in fixture." },
    ],
    recovery: { recoveryBudget: { maxAttempts: 1, maxElapsedMs: 60_000 } },
    plannerQuestion: async () => plannerAnswer("Use the base order."),
  });
  const conductor = f.conductor();
  for (let index = 0; index < 5; index++) await conductor.tick();
  assert.equal(f.stage().holdReason, "task-budget");
  assert.equal(f.calls.filter((call) => call === "ask-planner").length, 1);
  assert.equal(f.slotHeld(), false);
});

test("credential hit in a Planner answer holds the Task without recording the answer", async () => {
  const marker = "fixture blocked credential";
  using f = fixture({
    questions: [routineQuestion],
    plannerQuestion: async () => plannerAnswer(marker),
    scan: async (...sources) => {
      if (sources.includes(marker)) throw new ClaudeRunError("credential-leak");
    },
  });
  const conductor = f.conductor();
  for (let index = 0; index < 3; index++) await conductor.tick();
  assert.equal(f.stage().holdReason, "credential-leak");
  assert.equal(f.store.getGoalNote(f.goalId)?.sections.qa.length, 0);
  assert.ok(
    !JSON.stringify(
      f.store.listEvents({ subjectId: f.taskId, limit: 100 }),
    ).includes(marker),
  );
});

test("D20 serializes simultaneous sibling questions before spending Planner attempts", async () => {
  const workers = Promise.withResolvers<void>();
  const firstAnswer = Promise.withResolvers<void>();
  const starts: string[] = [];
  const notes: number[] = [];
  let investigations = 0;
  using f = fixture({
    vmSlots: 2,
    goalConcurrency: 2,
    allowConcurrentSlots: true,
    investigator: {
      async investigate() {
        investigations++;
        return diagnose("human");
      },
    },
    questions: [
      routineQuestion,
      { ...routineQuestion, text: "Which direction should we use?" },
    ],
    async runWorker(taskId) {
      starts.push(taskId);
      await workers.promise;
    },
    async plannerQuestion({ note }) {
      notes.push(note.sections.qa.length);
      if (notes.length === 1) await firstAnswer.promise;
      return plannerAnswer("Use the document's order.");
    },
  });
  const second = registerFixtureTask(
    f,
    f.goalId,
    "Sibling with a routine question",
  );
  pinFixtureExecutor(f, f.taskId);
  pinFixtureExecutor(f, second);
  const conductor = f.conductor(undefined, undefined, true);
  const tick = async () => {
    const launched = await conductor.tick();
    await setImmediate();
    return launched;
  };
  const complete = () =>
    Promise.all(
      conductor.executions.map(({ executionId }) =>
        conductor.waitForCompletion(executionId),
      ),
    );
  const attempts = (taskId: string) =>
    savedRecoveryAttempts(f.store, taskId)?.filter(
      ({ kind }) => kind === "planner-question",
    ).length ?? 0;
  try {
    assert.equal(await tick(), true);
    assert.equal(await tick(), true);
    assert.deepEqual(starts, [f.taskId, second]);
    workers.resolve();
    await complete();
    assert.equal(await tick(), true);
    const [answering] = conductor.executions;
    assert.equal(answering?.work, "question");
    const waiting = answering?.taskId === f.taskId ? second : f.taskId;
    const diagnosing = registerFixtureTask(
      f,
      f.goalId,
      "Sibling waiting for diagnosis",
    );
    holdForDiagnosis(f, "actor-failed", diagnosing);
    assert.equal(await tick(), false);
    assert.equal(investigations, 0);
    assert.equal(attempts(waiting), 0);
    assert.deepEqual(notes, [0]);
    firstAnswer.resolve();
    await complete();
    assert.equal(await conductor.tickAndWait(), true);
    assert.deepEqual(notes, [0, 1]);
    assert.equal(investigations, 0);
    assert.equal(attempts(f.taskId), 1);
    assert.equal(attempts(second), 1);
    assert.equal(f.store.getGoalNote(f.goalId)?.sections.qa.length, 2);
    for (const id of [f.taskId, second])
      assert.equal(f.store.v2Task(id)?.holdReason, null);
    await conductor.tickAndWait();
    assert.equal(investigations, 1);
  } finally {
    workers.resolve();
    firstAnswer.resolve();
    await conductor.stop();
  }
});

test("D20 defers a merged Task handoff while the Goal's Planner answers a question", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  using f = fixture({
    vmSlots: 2,
    questions: [routineQuestion],
    plannerQuestion: async () => {
      entered.resolve();
      await release.promise;
      return plannerAnswer("Use the base order.");
    },
  });
  const conductor = f.conductor(undefined, undefined, true);
  await conductor.tickAndWait();
  await conductor.tickAndWait();
  const other = f.store.proposeTask(
    {
      ...goalAcceptanceTask(f.store.getGoal(f.goalId)!),
      title: "Task with a terminal handoff",
    },
    { kind: "host" },
  );
  assert.equal(other.status, "registered");
  const taskId = f.store
    .listTasks(f.goalId)
    .find((task) => task.id !== f.taskId)!.id;
  const sibling = f.store.knownV2Task(taskId)!;
  const ready = f.store.transitionV2Task(taskId, sibling.revision, {
    stage: "implement",
    reason: "fixture-pinned",
    baseMainCommit: base,
  })!;
  f.store.workflowWrite((db, audit) =>
    saveExecutorCheckpoint(
      db,
      audit,
      ready,
      base,
      "Findings from the other Task.",
      randomUUID(),
    ),
  );
  await conductor.tick();
  await entered.promise;
  const [work] = conductor.executions;
  const finished = conductor.waitForCompletion(work!.executionId);
  try {
    const note = f.store.getGoalNote(f.goalId)!;
    // Publisher/Operator may use their own connection to the project.
    using publisher = openTestStore(f.filename);
    const terminal = publisher.store.transitionV2Task(taskId, ready.revision, {
      stage: "done",
      reason: "merge-confirmed",
      candidateCommit: candidate,
      candidateDigest: digest,
    });
    assert.equal(terminal?.stage, "done");
    assert.equal(f.store.getGoalNote(f.goalId)?.version, note.version);
    assert.deepEqual(
      f.store.getGoalNote(f.goalId)?.sections["findings-handoff"],
      [],
    );
  } finally {
    release.resolve();
    await finished;
  }
  assert.equal(f.store.getGoalNote(f.goalId)?.sections.qa.length, 1);
  const handoffs = f.store.getGoalNote(f.goalId)!.sections["findings-handoff"];
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0]?.provenance.taskId, taskId);
  const version = f.store.getGoalNote(f.goalId)?.version;
  assert.ok(f.store.prepareGoalHandoffs(f.goalId));
  assert.equal(f.store.getGoalNote(f.goalId)?.version, version);
});

test("D20 restart restores a deferred terminal handoff before the next Planner reads it", async () => {
  let observed: string[] = [];
  using f = fixture({
    investigator: {
      goalPlanner: {
        contains: async () => false,
        async run({ note, executionId }) {
          observed = note.sections["findings-handoff"].map(({ text }) => text);
          return { invocationId: executionId, answer: "{}" };
        },
      },
    },
  });
  const state = pinFixtureExecutor(f, f.taskId);
  f.store.workflowWrite((db, audit) =>
    saveExecutorCheckpoint(
      db,
      audit,
      state,
      base,
      "Deferred handoff.",
      randomUUID(),
    ),
  );
  const before = f.store.getGoalNote(f.goalId)!;
  const execution = f.store.reserveConductorExecution(randomUUID(), {
    work: "plan",
    goalId: f.goalId,
  })!;
  // A different process has no live execution objects. The unfinished
  // journal entry still owns the Goal until restart reconciliation.
  reservedConductorExecutions.delete(execution.id);
  {
    using publisher = openTestStore(f.filename);
    assert.equal(
      publisher.store.reserveConductorExecution(randomUUID(), {
        work: "plan",
        goalId: f.goalId,
      }),
      undefined,
    );
    assert.equal(
      publisher.store.transitionV2Task(f.taskId, state.revision, {
        stage: "done",
        reason: "merge-confirmed",
        candidateCommit: candidate,
        candidateDigest: digest,
      })?.stage,
      "done",
    );
    assert.equal(f.store.getGoalNote(f.goalId)?.version, before.version);
  }
  using reopened = openTestStore(f.filename);
  await reopened.store.recoverConductorExecutions(
    async (pid) => pid === process.pid,
  );
  const after = reopened.store.getGoalNote(f.goalId)!;
  assert.equal(after.version, before.version + 1);
  assert.equal(await f.conductor(reopened.store).tick(), true);
  assert.deepEqual(observed, ["Deferred handoff."]);
  await reopened.store.recoverConductorExecutions(async () =>
    assert.fail("already settled"),
  );
  assert.equal(reopened.store.getGoalNote(f.goalId)?.version, after.version);
});

function holdExecutorQuestion(
  store: ReturnType<typeof fixture>["store"],
  taskId: string,
  text: string,
) {
  const state = store.knownV2Task(taskId)!;
  const held = store.transitionV2Task(taskId, state.revision, {
    stage: "implement",
    baseMainCommit: base,
    holdReason: "executor-question",
    reason: "executor-question",
  })!;
  store.workflowWrite((db, audit) =>
    saveExecutorQuestion(
      db,
      audit,
      held,
      {
        ...routineQuestion,
        kind: "specification",
        text,
      },
      randomUUID(),
    ),
  );
  return store.decisionAskBackTarget("task", taskId)!;
}

test("D16 an ask-back without a reservable Task finishes without requesting a slot", async (t) => {
  using f = fixture({
    askDecisionAuthor: async () =>
      assert.fail("unreserved clarification launched"),
  });
  const target = holdExecutorQuestion(f.store, f.taskId, "Which format?");
  assert.equal(await queueDecisionAskBack(f.store, target, ""), null);
  t.mock.method(f.store, "v2Task", () => null);
  const conductor = f.conductor();
  assert.equal(await conductor.tick(), true);
  assert.equal(f.slotRequests(), 0);
  assert.deepEqual(recoveryEvents(f, "conductor.execution-started"), []);
  assert.partialDeepStrictEqual(
    recoveryEvents(f, "decision.ask-back-finished").at(-1),
    { failure: "failed" },
  );
});

test("D16 an ask-back whose stage becomes unknown after selection is audited at reservation", async (t) => {
  using f = fixture();
  const { store, taskId } = f;
  const target = holdExecutorQuestion(store, taskId, "Which format?");
  assert.equal(await queueDecisionAskBack(store, target, ""), null);
  const revision = store.knownV2Task(taskId)!.revision;
  const readTarget = store.decisionAskBackTarget.bind(store);
  t.mock.method(
    store,
    "decisionAskBackTarget",
    (...args: Parameters<typeof readTarget>) => {
      const selected = readTarget(...args);
      corruptTaskStageName(store, taskId);
      return selected;
    },
  );
  let reservations = 0;
  assert.equal(
    await tickDecisionAskBack(
      store,
      async () => assert.fail("malformed Task launched"),
      () => assert.fail("malformed Task took a slot"),
      () => true,
      undefined,
      () => true,
      async (work) => {
        assert.equal(work.task?.taskId, taskId);
        reservations++;
        assert.equal(
          store.reserveConductorExecution(randomUUID(), work),
          undefined,
        );
        return false;
      },
    ),
    false,
  );
  assert.equal(reservations, 1);
  assert.deepEqual(recoveryEvents(f, "task.hold-command-rejected"), [
    {
      revision,
      recordRevision: String(revision),
      request: { actor: "host", route: "stage-record" },
    },
  ]);
  assert.deepEqual(recoveryEvents(f, "decision.ask-back-finished"), []);
});

test("D16 an ask-back that expires while waiting finishes without acquiring a slot", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  t.after(() => t.mock.timers.reset());
  using f = fixture({
    noSlot: true,
    askDecisionAuthor: async () =>
      assert.fail("expired clarification launched"),
  });
  const target = holdExecutorQuestion(f.store, f.taskId, "Which format?");
  assert.equal(await queueDecisionAskBack(f.store, target, ""), null);
  const conductor = f.conductor();
  try {
    assert.equal(await conductor.tick(), false);
    const [wait] = recoveryEvents(f, "conductor.vm-slot-waiting");
    assert.ok(wait);
    t.mock.timers.setTime(now + 300_001);
    assert.equal(await conductor.tick(), true);
    assert.equal(f.slotRequests(), 1);
    assert.deepEqual(recoveryEvents(f, "conductor.vm-slot-acquired"), []);
    const exits = recoveryEvents(f, "conductor.vm-slot-wait-ended");
    assert.equal(exits.length, 1);
    assert.partialDeepStrictEqual(exits[0], {
      waitId: wait.waitId,
      executionId: wait.executionId,
      outcome: "succeeded",
    });
    assert.partialDeepStrictEqual(
      recoveryEvents(f, "conductor.execution-finished").at(-1),
      { executionId: wait.executionId, outcome: "succeeded" },
    );
    assert.partialDeepStrictEqual(
      recoveryEvents(f, "decision.ask-back-finished").at(-1),
      { failure: "timed-out" },
    );
  } finally {
    await conductor.stop();
  }
});

for (const work of ["ask-back", "Investigator"] as const) {
  test(`D16 ${work} requires a VM allocation audit even when releasing the lease fails`, async (t) => {
    const auditError = new OrchestratorStoreError("write-failed");
    let launches = 0;
    let releases = 0;
    using f = fixture({
      askDecisionAuthor: async () => {
        launches++;
        return "Use the first format.";
      },
      investigator: {
        async investigate() {
          launches++;
          return diagnose("human");
        },
      },
      vmJobs: {
        poll: (run) => run(),
        conductor: () => () => {
          releases++;
          throw new Error("fixture release failure");
        },
        executor: () => assert.fail("unexpected split Executor"),
        cancelExecutorWait: () => {},
      },
    });
    if (work === "ask-back") {
      const target = holdExecutorQuestion(f.store, f.taskId, "Which format?");
      assert.equal(await queueDecisionAskBack(f.store, target, ""), null);
    } else {
      holdForDiagnosis(f);
    }
    t.mock.method(f.store, "conductorWrite", () => {
      throw auditError;
    });
    const conductor = f.conductor();
    await assert.rejects(conductor.tick(), (error) => error === auditError);
    assert.equal(f.slotRequests(), 1);
    assert.equal(releases, 1);
    assert.equal(launches, 0);
    assert.equal(f.slotHeld(), false);
    assert.deepEqual(recoveryEvents(f, "conductor.vm-slot-acquired"), []);
    await conductor.stop();
  });
}

test("D20 closes a stale ask-back by its request while subsequent requests continue", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  t.after(() => t.mock.timers.reset());
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  using f = fixture({
    async askDecisionAuthor(input) {
      calls.push(input.questionId);
      input.authorize({ mode: "fixture" });
      if (calls.length === 1) {
        entered.resolve();
        await release.promise;
        return "Old explanation from the answered question.";
      }
      return "Either approach fits the approved scope.";
    },
  });
  const { store } = f;
  const first = holdExecutorQuestion(
    store,
    f.taskId,
    "Which format should we use?",
  );
  assert.equal(await queueDecisionAskBack(store, first, ""), null);
  const conductor = f.conductor(undefined, undefined, true);
  await conductor.tick();
  const [execution] = conductor.executions;
  const done = conductor.waitForCompletion(execution!.executionId);
  let next: ReturnType<typeof holdExecutorQuestion>;
  try {
    await Promise.race([
      entered.promise,
      done.then(() => assert.fail("Clarification did not start")),
    ]);
    store.operatorAnswerExecutorQuestion(
      f.taskId,
      f.stage().revision,
      first.questionId,
      "Use the first format.",
      "operator-ui",
    );
    t.mock.timers.setTime(now + 60_000);
    next = holdExecutorQuestion(
      store,
      f.taskId,
      "Which heading should we use?",
    );
    assert.equal(await queueDecisionAskBack(store, next, ""), null);
  } finally {
    release.resolve();
    await Promise.allSettled([done]);
  }
  await done;
  const finished = (id: string) =>
    store
      .listEvents({ subjectId: id, limit: 50 })
      .filter(({ kind }) => kind === "decision.ask-back-finished");
  assert.equal(finished(f.taskId).length, 1);
  assert.partialDeepStrictEqual(finished(f.taskId)[0]?.data, {
    questionId: first.questionId,
    failure: "failed",
  });
  assert.ok(!Object.hasOwn(finished(f.taskId)[0]!.data as object, "answer"));
  assert.partialDeepStrictEqual(
    store
      .listEvents({ subjectId: f.taskId, limit: 50 })
      .find(({ kind }) => kind === "conductor.execution-finished")?.data,
    {
      executionId: execution!.executionId,
      outcome: "discarded",
      reason: "task-version-changed",
    },
  );

  t.mock.timers.setTime(now + 300_001);
  const goalId = approveAnotherGoal(f, "Another clarification after expiry");
  const other = holdExecutorQuestion(
    store,
    store.listTasks(goalId)[0]!.id,
    "Which content should we use?",
  );
  assert.equal(await queueDecisionAskBack(store, other, ""), null);
  assert.equal(await conductor.tickAndWait(), true);
  assert.equal(await conductor.tickAndWait(), true);
  assert.deepEqual(calls, [
    first.questionId,
    next.questionId,
    other.questionId,
  ]);
  assert.equal(finished(f.taskId).length, 2);
  assert.partialDeepStrictEqual(finished(f.taskId)[0]?.data, {
    questionId: next.questionId,
    answer: "Either approach fits the approved scope.",
  });
  assert.partialDeepStrictEqual(finished(other.id)[0]?.data, {
    questionId: other.questionId,
    answer: "Either approach fits the approved scope.",
  });
});

test("D20 restart closes a started decision clarification without sending it again", async () => {
  let sends = 0;
  using f = fixture({
    async askDecisionAuthor() {
      sends++;
      throw new HostAuditError("fixture");
    },
  });
  const target = holdExecutorQuestion(
    f.store,
    f.taskId,
    "Which format should we use?",
  );
  assert.equal(await queueDecisionAskBack(f.store, target, ""), null);
  f.store.workflowRead((db) =>
    db.exec(`CREATE TEMP TRIGGER refuse_finish BEFORE INSERT ON events
    WHEN NEW.kind = 'conductor.execution-finished'
    BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
  );
  await assert.rejects(f.conductor().tick(), { code: "write-failed" });
  assert.equal(sends, 1);
  using restarted = openTestStore(f.filename);
  await restarted.store.recoverConductorExecutions(async () => true);
  await f.conductor(restarted.store).tick();
  assert.equal(sends, 1);
  assert.equal(
    restarted.store.v2TaskOperatorView(f.taskId)?.question?.canAnswer,
    true,
  );
  const finished = restarted.store
    .listEvents({ subjectId: f.taskId, limit: 30 })
    .filter(({ kind }) => kind === "decision.ask-back-finished");
  assert.equal(finished.length, 1);
  assert.partialDeepStrictEqual(finished[0]?.data, {
    questionId: target.questionId,
    failure: "failed",
  });
});

for (const expired of [false, true]) {
  test(`D20 closes an ${expired ? "expired" : "obsolete"} ask-back before reserving another turn`, async (t) => {
    const now = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now });
    t.after(() => t.mock.timers.reset());
    let calls = 0;
    using f = fixture({
      async askDecisionAuthor() {
        calls++;
        return "The second option is easier to verify.";
      },
    });
    const { store } = f;
    const first = holdExecutorQuestion(
      store,
      f.taskId,
      "Which format should we use?",
    );
    assert.equal(await queueDecisionAskBack(store, first, ""), null);
    const request = store
      .listEvents({ subjectId: f.taskId, limit: 20 })
      .find(({ kind }) => kind === "decision.ask-back-requested")!;
    if (expired) {
      store.workflowWrite((_db, audit) =>
        audit.append("decision.ask-back-started", "task", f.taskId, {
          questionId: first.questionId,
          executionId: (request.data as { executionId: string }).executionId,
        }),
      );
    }
    t.mock.timers.setTime(now + 60_000);
    store.operatorAnswerExecutorQuestion(
      f.taskId,
      f.stage().revision,
      first.questionId,
      "Use the first format.",
      "operator-ui",
    );
    const next = holdExecutorQuestion(
      store,
      f.taskId,
      "Which heading should we use?",
    );
    assert.equal(await queueDecisionAskBack(store, next, ""), null);
    if (expired) t.mock.timers.setTime(now + 300_001);
    const conductor = f.conductor(undefined, undefined, true);
    assert.equal(await conductor.tickAndWait(), true);
    assert.equal(calls, 0);
    assert.equal(f.slotRequests(), 0);
    const events = store.listEvents({ subjectId: f.taskId, limit: 35 });
    assert.ok(
      !events.some(({ kind }) => kind === "conductor.execution-started"),
    );
    assert.partialDeepStrictEqual(
      events.find(({ kind }) => kind === "decision.ask-back-finished")?.data,
      {
        questionId: first.questionId,
        failure: expired ? "timed-out" : "failed",
      },
    );
    assert.equal(await conductor.tickAndWait(), true);
    assert.equal(calls, 1);
  });
}

for (const edit of [
  "a human note edit",
  "a human answer to another Task",
] as const) {
  test(`D20 sends a Planner question to the Operator after ${edit}`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const completions: ConductorCompletion[] = [];
    let now = Date.parse(at);
    const duration = 18_000;
    using f = fixture({
      vmSlots: 2,
      clock: () => now,
      questions: [routineQuestion],
      onCompletion: (completion) => completions.push(completion),
      plannerQuestion: async () => {
        entered.resolve();
        await release.promise;
        return plannerAnswer("Use the original order.");
      },
    });
    const conductor = f.conductor(undefined, undefined, true);
    await conductor.tickAndWait();
    await conductor.tickAndWait();
    await conductor.tick();
    await entered.promise;
    const [work] = conductor.executions;
    const finished = conductor.waitForCompletion(work!.executionId);
    try {
      assert.equal(work?.work, "question");
      assert.equal(f.slotHeld(f.taskId), true);
      const note = f.store.getGoalNote(f.goalId)!;
      if (edit === "a human note edit") {
        f.store.editHumanGoalNote(
          f.goalId,
          note.version,
          {
            text: "Use the revised order.",
            change: "implementation",
          },
          "operator-ui",
        );
      } else {
        const other = f.store.proposeTask(
          {
            ...goalAcceptanceTask(f.store.getGoal(f.goalId)!),
            title: "Another Executor question in the same Goal",
          },
          { kind: "host" },
        );
        assert.equal(other.status, "registered");
        const otherId = f.store
          .listTasks(f.goalId)
          .find(({ id }) => id !== f.taskId)!.id;
        const ask = holdExecutorQuestion(
          f.store,
          otherId,
          "Which formatting fits?",
        );
        assert.ok(
          f.store.operatorAnswerExecutorQuestion(
            otherId,
            f.store.v2Task(otherId)!.revision,
            ask.questionId,
            "Use the revised formatting.",
            "operator-ui",
          ),
        );
        assert.equal(f.store.getGoalNote(f.goalId)?.version, note.version + 1);
        assert.ok(
          !f.store
            .listEvents({ subjectId: f.goalId, limit: 30 })
            .some(({ kind }) => kind === "goal.note-human-edited"),
        );
      }
    } finally {
      now += duration;
      release.resolve();
      await finished;
    }
    assert.equal(
      f.store.v2TaskOperatorView(f.taskId)?.question?.reason,
      "planner-context-changed",
    );
    assert.deepEqual(f.store.v2TaskOperatorView(f.taskId)?.recoveryUsage, {
      attempts: 1,
      elapsedMs: duration,
    });
    assert.deepEqual(
      f.store
        .getGoalNote(f.goalId)
        ?.sections.qa.map(({ response }) => response?.text),
      edit === "a human note edit" ? [] : ["Use the revised formatting."],
    );
    assert.deepEqual(completions.at(-1), {
      executionId: work!.executionId,
      outcome: "discarded",
      reason: "goal-note-human-edited",
    });
  });
}

test("Planner authorization is durable before launch and a charged turn is not replayed", async () => {
  let now = Date.now();
  using f = fixture({
    clock: () => now,
    questions: [routineQuestion],
    plannerQuestion: async () => {
      now += 31;
      throw new HostAuditError("fixture");
    },
  });
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  f.store.workflowWrite((db) =>
    db.exec(`CREATE TEMP TRIGGER refuse_question BEFORE INSERT ON events
      WHEN NEW.kind = 'task.question-planner-started'
      BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
  );
  await assert.rejects(conductor.tick());
  assert.equal(f.calls.includes("ask-planner"), false);
  assert.equal(f.slotHeld(), false);
  using reopened = openTestStore(f.filename);
  assert.equal(await f.conductor(reopened.store).tick(), false);
  await reopened.store.recoverConductorExecutions(
    async (pid) => pid === process.pid,
  );
  await assert.rejects(f.conductor(reopened.store).tick(), HostAuditError);
  using restarted = openTestStore(f.filename);
  await restarted.store.recoverConductorExecutions(
    async (pid) => pid === process.pid,
  );
  await f.conductor(restarted.store).tick();
  assert.equal(
    restarted.store.v2TaskOperatorView(f.taskId)?.question?.reason,
    "planner-interrupted",
  );
  assert.equal(f.calls.filter((call) => call === "ask-planner").length, 1);
  assert.equal(
    restarted.store.v2TaskOperatorView(f.taskId)?.recoveryUsage?.elapsedMs,
    31,
  );
});

test("D20 records question time when a Task revision invalidates the answer", async () => {
  let now = Date.now();
  const entered = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  using f = fixture({
    clock: () => now,
    questions: [routineQuestion],
    async plannerQuestion() {
      entered.resolve();
      await answer.promise;
      throw new StaleConductorExecution("task-version-changed");
    },
  });
  const conductor = f.conductor(undefined, undefined, true);
  await conductor.tickAndWait();
  await conductor.tickAndWait();
  await conductor.tick();
  await entered.promise;
  const [work] = conductor.executions;
  const finished = conductor.waitForCompletion(work!.executionId);
  try {
    f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage: "implement",
      reason: "operator-resume",
    });
  } finally {
    now += 19;
    answer.resolve();
    await finished;
  }
  assert.partialDeepStrictEqual(
    f.store
      .listEvents({ subjectId: f.taskId, limit: 50 })
      .find(({ kind }) => kind === "conductor.execution-finished")?.data,
    { outcome: "discarded", questionDurationMs: 19 },
  );
});

test("D20 finishes a valid question answer with Workplace admission closed", async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  using f = fixture({
    questions: [routineQuestion],
    async plannerQuestion() {
      entered.resolve();
      await resume.promise;
      return plannerAnswer("Use the base order.");
    },
  });
  const conductor = f.conductor(undefined, undefined, true);
  await conductor.tickAndWait();
  await conductor.tickAndWait();
  await conductor.tick();
  await entered.promise;
  const [work] = conductor.executions;
  const result = conductor.waitForCompletion(work!.executionId);
  try {
    conductor.admissionChanged(false);
    assert.equal(await conductor.tick(), false);
  } finally {
    resume.resolve();
    await result;
  }
  assert.equal(
    f.store.v2TaskOperatorView(f.taskId)?.question?.writer,
    "planner",
  );
  assert.equal(f.slotHeld(), false);
  assert.deepEqual(conductor.executions, []);
  assert.equal(await conductor.tick(), false);
  assert.equal(f.calls.filter((call) => call === "worker").length, 1);
  await conductor.stop();
});

test("task-answer requires a TTY and records CLI provenance", async () => {
  using f = fixture({ questions: [{ ...routineQuestion, kind: "scope" }] });
  const conductor = f.conductor();
  for (let index = 0; index < 3; index++) await conductor.tick();
  const output: string[] = [];
  const io = {
    stdin: Readable.from([]),
    stdout: { write: (message: string) => output.push(message) },
    stderr: { write: (message: string) => output.push(message) },
    isTTY: false,
    prompt: () => "Use the current example scope.",
  };
  const args = ["--db", f.filename, "task-answer", f.taskId];
  assert.equal(await runCli(args, io, f.root, configEnv(f.root)), 1);
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.question?.canAnswer, true);
  assert.equal(
    await runCli(args, { ...io, isTTY: true }, f.root, configEnv(f.root)),
    0,
    output.join("\n"),
  );
  assert.ok(output.join("\n").includes(routineQuestion.text));
  assert.partialDeepStrictEqual(
    f.store
      .listEvents({ subjectId: f.taskId, limit: 20 })
      .find(({ kind }) => kind === "task.question-answered")?.data,
    { origin: "cli", writer: "human" },
  );
  await conductor.tick();
  assert.equal(f.stage().stage, "check");
});

test("a pending Operator answer does not prevent another Task from running", async () => {
  using f = fixture({
    questions: [{ ...routineQuestion, kind: "specification" }],
  });
  const conductor = f.conductor();
  for (let index = 0; index < 3; index++) await conductor.tick();
  const otherGoal = f.store.proposeGoal(
    {
      ...f.store.getGoal(f.goalId)!.content,
      title: "The other Goal",
    },
    { kind: "operator" },
  );
  const approved = f.store.decide(otherGoal.id, {
    digest: otherGoal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  const otherTask = f.store.listTasks(approved.goalId!)[0]!;
  await conductor.tick();
  await conductor.tick();
  assert.equal(f.store.v2Task(otherTask.id)?.stage, "check");
  assert.equal(f.stage().holdReason, "executor-question");
});

test("a screened Planner answer is recorded while the Conductor drains", async () => {
  const text = "Use the base order.";
  const scanned: unknown[] = [];
  using f = fixture({
    questions: [routineQuestion],
    scan: async (...sources) => {
      scanned.push(...sources);
    },
    plannerQuestion: async () => {
      f.stopScheduling();
      return plannerAnswer(text);
    },
  });
  const conductor = f.conductor();
  for (let index = 0; index < 3; index++) await conductor.tick();
  assert.ok(scanned.includes(text));
  assert.equal(f.slotHeld(), false);
  assert.equal(
    f.store.getGoalNote(f.goalId)?.sections.qa.at(-1)?.response?.text,
    text,
  );
  assert.equal(
    f.store.v2TaskOperatorView(f.taskId)?.question?.writer,
    "planner",
  );
  assert.equal(f.calls.filter((call) => call === "worker").length, 1);
  f.resumeScheduling();
  using restarted = openTestStore(f.filename);
  await f.conductor(restarted.store).tick();
  assert.equal(restarted.store.v2Task(f.taskId)?.stage, "check");
});

test("a malformed stage record leaves a screened Planner answer unwritten", async () => {
  using f = fixture({
    questions: [routineQuestion],
    plannerQuestion: async () => {
      corruptStageCollisions(f.store, f.taskId);
      return plannerAnswer("Use the base order.");
    },
  });
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  const note = f.store.getGoalNote(f.goalId);
  const state = f.stage();

  await conductor.tick();

  assert.deepEqual(f.stage(), { ...state, collisions: -1 });
  assert.deepEqual(f.store.getGoalNote(f.goalId), note);
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.question?.pending, true);
  const events = f.store.listEvents({ subjectId: f.taskId, limit: 30 });
  assert.ok(
    !events.some(({ kind }) =>
      ["policy.gray-allowed", "task.question-answered"].includes(kind),
    ),
  );
  assert.partialDeepStrictEqual(
    events.find(({ kind }) => kind === "task.hold-command-rejected")?.data,
    { request: { actor: "host", route: "stage-record" } },
  );
});

test("Planner elapsed time counts against the Task recovery budget", async () => {
  let time = Date.parse(at);
  const turnDurationMs = 1100;
  using f = fixture({
    questions: [routineQuestion],
    recovery: { recoveryBudget: { maxAttempts: 24, maxElapsedMs: 2000 } },
    clock: () => time,
    plannerQuestion: async () => {
      time += turnDurationMs;
      return plannerAnswer("Use the base order.");
    },
  });
  const conductor = f.conductor();
  await conductor.tick();
  await conductor.tick();
  const before =
    f.store.v2TaskOperatorView(f.taskId)?.recoveryUsage?.elapsedMs ?? 0;
  await conductor.tick();
  const after = f.store.v2TaskOperatorView(f.taskId);
  assert.equal(after?.question?.writer, "planner");
  assert.equal(
    after?.recoveryUsage?.elapsedMs,
    Number(before) + turnDurationMs,
  );
});

for (const action of ["resume", "answer"] as const) {
  test(`Operator can ${action} when a Planner turn exhausts the Task recovery budget`, async () => {
    let time = Date.parse(at);
    using f = fixture({
      questions: [routineQuestion],
      recovery: { recoveryBudget: { maxAttempts: 24, maxElapsedMs: 1000 } },
      clock: () => time,
      plannerQuestion: async () => {
        time += 1100;
        return plannerAnswer("Use the base order.");
      },
    });
    const conductor = f.conductor();
    for (let index = 0; index < 3; index++) await conductor.tick();
    assert.equal(f.stage().holdReason, "task-budget");
    assert.equal(f.store.getGoalNote(f.goalId)?.sections.qa.length, 0);
    assert.deepEqual(f.store.v2TaskOperatorView(f.taskId)?.recoveryUsage, {
      attempts: 1,
      elapsedMs: 1100,
    });
    const view = f.store.v2TaskOperatorView(f.taskId)!;
    if (action === "resume") {
      f.store.resumeV2Task(f.taskId, view.revision, "cli");
      await conductor.tick();
      const resumed = f.store.v2TaskOperatorView(f.taskId)!;
      assert.equal(resumed.holdReason, "executor-question");
      assert.equal(resumed.question?.reason, "planner-task-budget");
      assert.deepEqual(resumed.recoveryUsage, { attempts: 0, elapsedMs: 0 });
    } else {
      assert.ok(
        "result" in
          (await taskQuestionAction(
            f.store,
            {
              id: f.taskId,
              revision: view.revision,
              questionId: view.question!.id,
              text: "Use the displayed order.",
            },
            "cli",
          )),
      );
      const resumed = f.store.v2TaskOperatorView(f.taskId)!;
      assert.equal(resumed.holdReason, null);
      assert.equal(resumed.question?.writer, "human");
      assert.deepEqual(resumed.recoveryUsage, view.recoveryUsage);
    }
    assert.equal(f.calls.filter((call) => call === "ask-planner").length, 1);
  });
}

test("question history keeps the latest escalation after duplicate answer events", async () => {
  using f = fixture({
    questions: [routineQuestion],
    plannerQuestion: async () => ({
      kind: "escalate",
      text: "Ask the Operator.",
    }),
  });
  const conductor = f.conductor();
  for (let index = 0; index < 3; index++) await conductor.tick();
  const id = f.store.v2TaskOperatorView(f.taskId)!.question!.id;
  f.store.workflowWrite((_db, audit) => {
    for (const text of ["First", "Second", "Latest"])
      audit.append("task.question-answered", "task", f.taskId, {
        id,
        text,
        writer: "human",
      });
  });
  const question = f.store.v2TaskOperatorView(f.taskId)?.question;
  assert.equal(question?.response, "Latest");
  assert.equal(question?.escalation, "Ask the Operator.");
  assert.equal(question?.reason, "planner-escalated");
});

const diagnose = (
  recommended: Diagnosis["recommended"],
  classification: Diagnosis["class"] = "task-content",
): Diagnosis => ({
  class: classification,
  evidence: [{ kind: "trace", ref: "The held stage failed" }],
  recommended,
});

type InvestigatorFixture = ReturnType<typeof fixture>;

function holdForDiagnosis(
  env: InvestigatorFixture,
  holdReason = "actor-failed",
  taskId = env.taskId,
  fields: Partial<
    import("../src/local-orchestrator/workflow-store.ts").V2TaskChange
  > = {},
) {
  const state = env.store.knownV2Task(taskId)!;
  return env.store.transitionV2Task(taskId, state.revision, {
    stage: state.stage,
    reason: holdReason,
    holdReason,
    ...fields,
  })!;
}

function routing(env: InvestigatorFixture, taskId = env.taskId) {
  return env.store.workflowRead(
    (db) => storedObject(v2Diagnosis(db, taskId)?.decision) ?? undefined,
  );
}

test("a stage record malformed during Investigator execution leaves the host outcome unwritten", async () => {
  let saved: ReturnType<typeof f.stage> | undefined;
  let evidence: ReturnType<typeof stageRecordOutcomeEvidence> | undefined;
  using f = fixture({
    goalConcurrency: 2,
    investigator: {
      async investigate() {
        saved = f.stage();
        evidence = stageRecordOutcomeEvidence(f);
        f.store.withoutConductorExecution(() =>
          corruptStageCollisions(f.store, f.taskId),
        );
        return diagnose("restart-workplace-component", "infrastructure");
      },
      workplaceRepair: {
        available: () => true,
        async restart() {
          return assert.fail("A malformed stage cannot authorize the repair");
        },
      },
    },
  });
  holdForDiagnosis(f, "env-missing");
  const conductor = f.conductor();

  await conductor.tick();

  assert.ok(saved);
  assert.ok(evidence);
  await assertStageRecordOutcomeContained(f, conductor, saved, evidence);
});

for (const hasEvidence of [true, false]) {
  test(`Executor environment preparation handles ${hasEvidence ? "a host-observed fetch failure" : "a build failure without host evidence"}`, async () => {
    let now = Date.parse(at);
    let builds = 0;
    let diagnoses = 0;
    const code = hasEvidence ? "env-fetch-failed" : "env-build-failed";
    using env = fixture({
      clock: () => now,
      profile: "bun",
      splitExecutorVmJobs: true,
      executorMayProvision: true,
      async runProvisioner() {
        if (++builds > 1) return;
        const error = new EnvironmentError(code);
        if (hasEvidence) {
          const observed: ActorResult = {};
          transientWorker(() => now)(randomUUID(), observed);
          assert.ok(observed.networkTransient);
          error.networkTransient = observed.networkTransient;
        }
        throw error;
      },
      investigator: {
        async investigate(input) {
          diagnoses++;
          assert.match(JSON.stringify(input.trace), new RegExp(code));
          return diagnose("human", "environment");
        },
      },
    });
    const conductor = env.conductor();
    await conductor.tick();
    const { journalAttempt } = env.stage();
    await conductor.tick();
    assert.partialDeepStrictEqual(env.stage(), {
      stage: "implement",
      holdReason: hasEvidence ? "transient-stage-retry" : code,
      roundTrips: 0,
    });
    assert.equal(builds, 1);
    assert.equal(diagnoses, 0);
    assert.ok(!env.calls.includes("worker"));
    if (hasEvidence) {
      now += 30_000;
      await conductor.tick();
      await conductor.tick();
      assert.partialDeepStrictEqual(env.stage(), {
        stage: "check",
        holdReason: null,
        roundTrips: 0,
        journalAttempt: journalAttempt + 1,
      });
      assert.equal(builds, 2);
      assert.equal(diagnoses, 0);
      assert.deepEqual(
        recoveryEvents(env, "task.recovery-attempt").map(({ kind }) => kind),
        ["transient-stage-retry"],
      );
    } else {
      await conductor.tick();
      assert.equal(diagnoses, 1);
      assert.equal(builds, 1);
      assert.deepEqual(routing(env), {
        action: "human",
        reason: "recommended-human",
      });
      assert.partialDeepStrictEqual(env.stage(), {
        holdReason: "repair-failed",
        roundTrips: 0,
        journalAttempt,
      });
      assert.ok(
        projectOperatorInbox({ store: env.store, target: "fixture" }).some(
          ({ kind, subject, weight }) =>
            kind === "task-v2-held" &&
            subject.taskId === env.taskId &&
            weight === "action",
        ),
      );
    }
  });
}

test("Investigator adds screened feedback and resumes the Executor's Task and WorkSession", async () => {
  let calls = 0;
  const env = fixture();
  try {
    const { store, taskId } = env;
    const service = env.conductor();
    await service.tick();
    const original = env.stage();
    assert.equal(original.stage, "implement");
    store.workflowWrite((db, audit) => {
      saveExecutorCheckpoint(db, audit, original, candidate, null);
    });
    holdForDiagnosis(env);
    // Use the same fake ports with an Investigator for the held Task.
    const conductor = env.conductor(store, {
      async investigate(input) {
        calls++;
        assert.equal(input.taskId, taskId);
        assert.equal(env.slotHeld(), true);
        assert.ok(
          store
            .listEvents({ subjectId: taskId, limit: 5 })
            .some(({ kind }) => kind === "task.investigator-started"),
        );
        return diagnose("executor-fix");
      },
    });
    assert.equal(await conductor.tick(), true);
    assert.equal(env.stage().roundTrips, 1);
    assert.equal(env.stage().workSessionId, original.workSessionId);
    assert.equal(routing(env)?.action, "executor-fix");
    assert.equal(
      store.workflowRead((db) => v2CheckFeedback(db, env.stage()))?.previous,
      candidate,
    );
    await conductor.tick();
    assert.match(env.feedback[0] ?? "", /"type":"diagnosis"/);
    assert.equal(env.stage().stage, "check");
    assert.equal(env.stage().roundTrips, 1);
    assert.equal(calls, 1);
  } finally {
    env[Symbol.dispose]();
  }
});

test("Investigator retry is separately budgeted, and the same hold goes to the Operator", async () => {
  let calls = 0;
  const env = fixture({
    workerObservation(_, observed) {
      observed.outcome = "failed";
    },
    investigator: {
      async investigate() {
        calls++;
        return diagnose("retry-stage");
      },
    },
  });
  try {
    const conductor = env.conductor();
    await conductor.tick();
    await conductor.tick();
    const held = env.stage();
    assert.equal(held.holdReason, "actor-failed");
    await conductor.tick();
    assert.equal(env.stage().stage, "implement");
    assert.equal(env.stage().holdReason, null);
    assert.equal(env.stage().roundTrips, 0);
    assert.equal(env.stage().journalAttempt, held.journalAttempt + 1);
    assert.deepEqual(
      savedRecoveryAttempts(env.store, env.taskId)?.map(({ kind }) => kind),
      ["investigator-call", "investigator-stage-retry"],
    );
    await conductor.tick();
    assert.equal(env.stage().holdReason, "actor-failed");
    await conductor.tick();
    assert.equal(env.stage().holdReason, "investigator-human");
    assert.equal(routing(env)?.reason, "repeat-hold");
    assert.equal(env.stage().roundTrips, 0);
    assert.equal(env.calls.filter((call) => call === "worker").length, 2);
    assert.equal(calls, 1);
  } finally {
    env[Symbol.dispose]();
  }
});

test("Investigator can diagnose changed evidence on the same Task within the budget", async () => {
  let calls = 0;
  const env = fixture({
    investigator: {
      async investigate() {
        return diagnose(++calls === 1 ? "retry-stage" : "human");
      },
    },
  });
  try {
    const conductor = env.conductor();
    await conductor.tick();
    holdForDiagnosis(env, "actor-failed");
    await conductor.tick();
    holdForDiagnosis(env, "env-missing");
    await conductor.tick();
    assert.equal(calls, 2);
    assert.equal(routing(env)?.reason, "recommended-human");
  } finally {
    env[Symbol.dispose]();
  }
});

for (const [label, answer, hold, reason] of [
  ["human", () => diagnose("human"), "investigator-human", "recommended-human"],
  [
    "unknown",
    () => diagnose("retry-stage", "unknown"),
    "investigator-human",
    "unknown-class",
  ],
  [
    "invalid",
    () => ({ ...diagnose("retry-stage"), extra: true }),
    "investigator-human",
    "invalid-diagnosis",
  ],
  [
    "failed",
    () => {
      throw new Error("fake failure");
    },
    "investigator-human",
    "investigator-failed",
  ],
  [
    "credential hit",
    () => ({
      ...diagnose("human"),
      evidence: [{ kind: "log", ref: "elsewhere/credential-marker" }],
    }),
    "credential-leak",
    "hard-stop",
  ],
] as const) {
  test(`Investigator ${label} answer hands off to the Operator`, async () => {
    const env = fixture({
      scan: async (...sources) => {
        if (sources.includes("elsewhere/credential-marker"))
          throw new ClaudeRunError("credential-leak");
      },
      investigator: {
        async investigate() {
          return answer();
        },
      },
    });
    try {
      holdForDiagnosis(env);
      await env.conductor().tick();
      assert.equal(env.stage().holdReason, hold);
      assert.equal(routing(env)?.reason, reason);
      assert.ok(
        !JSON.stringify(
          env.store.listEvents({ subjectId: env.taskId, limit: 15 }),
        ).includes("credential-marker"),
      );
    } finally {
      env[Symbol.dispose]();
    }
  });
}

for (const code of [
  "auth-required",
  "usage-limit",
  "rate-limited",
  "host-network-outage",
  "transient-stage-retry",
  "check-retry",
  "goal-note-scan-retry",
  "host-recovery-resumed",
  "recovery-resumed",
  "recovery-deadline-passed",
  "credential-leak",
  "path-violation",
  "host-check-required",
  "check-approval-required",
  "task-budget",
]) {
  test(`Investigator skips ${code}`, async () => {
    let calls = 0;
    const env = fixture({
      investigator: {
        async investigate() {
          calls++;
          return diagnose("human");
        },
      },
    });
    try {
      holdForDiagnosis(env, code);
      assert.equal(await env.conductor().tick(), false);
      assert.equal(calls, 0);
      assert.equal(env.stage().holdReason, code);
    } finally {
      env[Symbol.dispose]();
    }
  });
}

test("Conductor commits the limit hand-off before asking for an Investigator slot", async () => {
  let calls = 0;
  const options: Options = {
    noSlot: true,
    investigator: {
      async investigate() {
        calls++;
        return diagnose("retry-stage");
      },
    },
  };
  const env = fixture(options);
  try {
    holdForDiagnosis(env, "actor-failed", env.taskId, { collisions: 3 });
    const conductor = env.conductor();
    assert.equal(await conductor.tick(), true);
    assert.equal(env.stage().holdReason, "collision-limit");
    assert.equal(env.slotRequests(), 0);
    assert.equal(await conductor.tick(), false);
    assert.equal(calls, 0);
    options.noSlot = false;
    assert.equal(await conductor.tick(), true);
    assert.equal(calls, 1);
    assert.equal(env.stage().holdReason, "collision-limit");
    assert.equal(routing(env)?.reason, "collision-limit");
  } finally {
    env[Symbol.dispose]();
  }
});

test("Investigator only attaches a diagnosis to a collision-limit hold", async () => {
  using env = fixture({
    investigator: {
      async investigate() {
        return diagnose("executor-fix");
      },
    },
  });
  const conductor = env.conductor();
  await conductor.tick();
  const held = holdForDiagnosis(env, "collision-limit", env.taskId, {
    collisions: 3,
  });
  assert.equal(await conductor.tick(), true);
  assert.deepEqual(env.stage(), held);
  assert.deepEqual(routing(env), {
    action: "human",
    reason: "collision-limit",
  });
  assert.equal(
    storedObject(env.store.v2TaskOperatorView(env.taskId)?.diagnosis?.diagnosis)
      ?.recommended,
    "executor-fix",
  );
  assert.equal(await conductor.tick(), false);
  assert.deepEqual(env.feedback, []);
});

test("collision rebuild cannot import a base when effect authorization cannot be recorded", async () => {
  const imports: string[] = [];
  using env = fixture({
    async importV2Base(base) {
      imports.push(base);
    },
  });
  const conductor = await implement(env);
  const held = holdForDiagnosis(env, "collision-limit", env.taskId, {
    collisions: 3,
  });
  env.store.operatorV2TaskAction(env.taskId, held.revision, "rebuild", "cli");
  const before = env.stage();
  env.store.workflowRead((db) =>
    db.exec(`
    CREATE TEMP TRIGGER reject_rebuild_effect BEFORE INSERT ON events
    WHEN NEW.kind = 'conductor.effect-authorized'
    BEGIN SELECT RAISE(ABORT, 'fixture fault'); END;
  `),
  );
  await assert.rejects(conductor.tick(), { code: "write-failed" });
  assert.deepEqual(imports, []);
  assert.deepEqual(env.stage(), before);
});

test("a stage record malformed during rebuild rolls back the base update", async () => {
  let executionId: string | undefined;
  using f = fixture({
    async importV2Base() {
      executionId = f.store.requireConductorExecution().id;
      corruptStageCollisions(f.store, f.taskId);
    },
  });
  const conductor = await implement(f);
  const held = holdForDiagnosis(f, "collision-limit", f.taskId, {
    collisions: 3,
  });
  const saved = f.store.operatorV2TaskAction(
    f.taskId,
    held.revision,
    "rebuild",
    "cli",
  );
  await conductor.tick();

  assert.ok(executionId);
  assert.deepEqual(f.stage(), { ...saved, collisions: -1 });
  assert.deepEqual(recoveryEvents(f, "task.base-updated"), []);
  assertStageWriteRejected(f, executionId);
});

test("collision rebuild from a previous attempt does not delay the Worker", async () => {
  using f = fixture();
  const conductor = f.conductor();
  await conductor.tick();
  const implementing = f.stage();
  assert.equal(implementing.stage, "implement");
  assert.ok(
    f.store.transitionV2Task(f.taskId, implementing.revision, {
      stage: "implement",
      reason: "operator-resume",
      journalAttempt: implementing.journalAttempt + 1,
    }),
  );
  f.store.workflowWrite((_db, audit) => {
    audit.append("task.operator-action", "task", f.taskId, {
      action: "rebuild",
      journalAttempt: implementing.journalAttempt,
    });
  });
  await conductor.tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.calls.filter((call) => call === "worker").length, 1);
});

for (const [subject, action] of [
  ["task", "resume"],
  ["goal", "rebuild"],
  ["task", "future-rebuild"],
] as const) {
  test(`collision rebuild does not start from a ${subject} ${action} record`, async () => {
    using f = fixture();
    const conductor = f.conductor();
    await conductor.tick();
    const implementing = f.stage();
    assert.equal(implementing.stage, "implement");
    f.store.workflowWrite((_db, audit) =>
      audit.append("task.operator-action", subject, f.taskId, {
        action,
        journalAttempt: implementing.journalAttempt,
      }),
    );

    await conductor.tick();
    assert.equal(f.stage().stage, "check");
    assert.equal(f.calls.filter((call) => call === "worker").length, 1);
  });
}

for (const [label, data] of [
  ["rebuild false", { rebuild: false }],
  ["rebuild missing", {}],
] as const) {
  test(`collision rebuild pins a fresh base after a base update with ${label}`, async () => {
    const latest = "f".repeat(40);
    let main = base;
    using f = fixture({ currentMain: () => main });
    const conductor = await implement(f);
    const held = holdForDiagnosis(f, "collision-limit", f.taskId, {
      collisions: 3,
    });
    const requested = f.store.operatorV2TaskAction(
      f.taskId,
      held.revision,
      "rebuild",
      "cli",
    );
    assert.ok(requested);
    f.store.workflowWrite((_db, audit) =>
      audit.append("task.base-updated", "task", f.taskId, {
        ...data,
        base: requested.baseMainCommit,
        journalAttempt: requested.journalAttempt,
      }),
    );
    main = latest;

    await conductor.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "implement",
      baseMainCommit: latest,
      journalAttempt: requested.journalAttempt,
    });
    assert.equal(f.calls.filter((call) => call === "worker").length, 1);
  });
}

test("collision rebuild evidence does not change how a held Check resumes", async () => {
  using f = fixture();
  await implement(f);
  const held = holdForDiagnosis(f, "verification-infrastructure");
  f.store.workflowWrite((_db, audit) => {
    audit.append("task.operator-action", "task", f.taskId, {
      action: "rebuild",
      journalAttempt: held.journalAttempt,
    });
  });
  f.store.resumeV2Task(f.taskId, held.revision, "cli");
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "check",
    holdReason: null,
    journalAttempt: held.journalAttempt + 1,
  });
});

test("collision rebuild resumes base preparation and retries a later Check without rebuilding again", async () => {
  const latest = "f".repeat(40);
  let mainUnavailable = false;
  let importUnavailable = true;
  let main = base;
  const imports: string[] = [];
  using env = fixture({
    currentMain() {
      if (mainUnavailable) throw new Error("fixture main unavailable");
      return main;
    },
    async importV2Base(commit) {
      imports.push(commit);
      if (importUnavailable) throw new Error("fixture import unavailable");
    },
    investigator: {
      async investigate() {
        return diagnose("human");
      },
    },
  });
  const conductor = env.conductor();
  await conductor.tick();
  await conductor.tick();
  const held = holdForDiagnosis(env, "collision-limit", env.taskId, {
    collisions: 3,
  });
  assert.equal(held.stage, "check");
  env.store.operatorV2TaskAction(env.taskId, held.revision, "rebuild", "cli");
  const attempt = env.stage().journalAttempt;
  const workerRuns = () => env.calls.filter((call) => call === "worker").length;
  mainUnavailable = true;
  for (const failure of ["base-unavailable", "base-import-failed"] as const) {
    await conductor.tick();
    assert.partialDeepStrictEqual(env.stage(), {
      stage: "implement",
      holdReason: failure,
      baseMainCommit: base,
      journalAttempt: attempt,
    });
    await conductor.tick();
    assert.equal(env.stage().holdReason, "collision-limit");
    assert.equal(
      env.store.v2TaskOperatorView(env.taskId)?.originalHoldReason,
      failure,
    );
    assert.equal(workerRuns(), 1);
    env.store.resumeV2Task(env.taskId, env.stage().revision, "cli");
    assert.equal(env.stage().journalAttempt, attempt);
    mainUnavailable = false;
    main = latest;
  }
  importUnavailable = false;
  const freshPin = { ...pin, base: latest, candidate: "1".repeat(40) };
  env.changePin(freshPin);
  await conductor.tick();
  assert.deepEqual(imports, [latest, latest]);
  assert.equal(env.calls.filter((call) => call === "current-main").length, 4);
  assert.equal(env.stage().baseMainCommit, latest);
  assert.equal(workerRuns(), 1);
  await conductor.tick();
  assert.equal(workerRuns(), 2);
  assert.equal(env.stage().stage, "check");
  const failed = holdForDiagnosis(env, "verification-infrastructure");
  await conductor.tick();
  assert.equal(env.stage().holdReason, "collision-limit");
  assert.equal(
    env.store.v2TaskOperatorView(env.taskId)?.originalHoldReason,
    "verification-infrastructure",
  );
  env.store.resumeV2Task(env.taskId, env.stage().revision, "cli");
  assert.partialDeepStrictEqual(env.stage(), {
    stage: "check",
    holdReason: null,
    collisions: 3,
    candidateCommit: failed.candidateCommit,
    journalAttempt: failed.journalAttempt + 1,
  });
  await conductor.tick();
  assert.equal(env.stage().stage, "ai-review");
  assert.equal(env.stage().candidateCommit, freshPin.candidate);
  assert.equal(workerRuns(), 2);
  assert.equal(env.calls.filter((call) => call === "verify").length, 1);
});

function secondInvestigatorTask(env: InvestigatorFixture) {
  const original = env.store.getTask(env.taskId)!;
  const proposal = env.store.proposeTask(
    { ...original.content, title: "Second Task", paths: ["docs/second.md"] },
    { kind: "host" },
  );
  assert.equal(proposal.status, "registered");
  return proposal.taskId;
}

for (const action of ["unknown", "constructor", "__proto__", 0, null]) {
  test(`Investigator rejects a malformed stored repair action (${JSON.stringify(action)}) and repairs another Task in the same tick`, async () => {
    const investigated: string[] = [];
    using f = fixture({
      goalConcurrency: 2,
      investigator: {
        async investigate({ taskId }) {
          investigated.push(taskId);
          return diagnose("retry-stage", "infrastructure");
        },
      },
    });
    const sibling = secondInvestigatorTask(f);
    const held = holdForDiagnosis(f, "host-error");
    holdForDiagnosis(f, "host-error", sibling);
    f.store.workflowWrite((_db, audit) =>
      audit.append("task.repair-state", "task", f.taskId, {
        revision: held.revision,
        cause: "infrastructure",
        status: "failed",
        reason: "repair-action-failed",
        action,
      }),
    );

    const conductor = f.conductor();
    assert.equal(await conductor.tick(), true);
    assert.deepEqual(investigated, [sibling]);
    assert.equal(f.store.v2Task(sibling)?.holdReason, null);
    assert.equal(routing(f, sibling)?.action, "retry-stage");
    assert.deepEqual(f.stage(), held);
    assert.deepEqual(recoveryEvents(f, "task.repair-action-authorized"), []);
    assert.deepEqual(recoveryEvents(f, "task.hold-command-rejected"), [
      {
        revision: held.revision,
        stage: held.stage,
        holdReason: held.holdReason,
        request: { actor: "host", route: "repair-action-record" },
      },
    ]);
    assert.ok(
      projectOperatorInbox({ store: f.store, target: "fixture" }).some(
        ({ kind, subject, weight }) =>
          kind === "task-v2-held" &&
          subject.taskId === f.taskId &&
          weight === "action",
      ),
    );
  });
}

const storedRepairFailures: {
  label: string;
  stored: Record<string, string>;
}[] = [
  { label: "no action", stored: { cause: "infrastructure" } },
  {
    label: "a valid action",
    stored: { action: "retry-stage", cause: "infrastructure" },
  },
  { label: "no cause", stored: { action: "retry-stage" } },
];
for (const { label, stored } of storedRepairFailures) {
  test(`Investigator repairs a Task with stored repair failure for ${label}`, async () => {
    const investigated: string[] = [];
    using f = fixture({
      investigator: {
        async investigate({ taskId }) {
          investigated.push(taskId);
          return diagnose("retry-stage", "infrastructure");
        },
      },
    });
    const held = holdForDiagnosis(f);
    f.store.workflowWrite((_db, audit) =>
      audit.append("task.repair-state", "task", f.taskId, {
        revision: held.revision,
        status: "failed",
        reason: "repair-action-failed",
        ...stored,
      }),
    );

    assert.equal(await f.conductor().tick(), true);
    assert.deepEqual(investigated, [f.taskId]);
    assert.equal(f.stage().holdReason, null);
    assert.equal(routing(f)?.action, "retry-stage");
    assert.deepEqual(recoveryEvents(f, "task.hold-command-rejected"), []);
  });
}

test("Investigator ignores the action and cause of an older repair failure", async () => {
  const investigated: unknown[] = [];
  using f = fixture({
    investigator: {
      async investigate({ repair }) {
        investigated.push(repair);
        return diagnose("retry-stage", "infrastructure");
      },
    },
  });
  const held = holdForDiagnosis(f);
  const prior = { ...held, revision: held.revision - 1 };
  f.store.workflowWrite((_db, audit) => {
    for (const executionId of ["prior-resume-1", "prior-resume-2"])
      audit.append("task.repair-action-authorized", "task", f.taskId, {
        revision: prior.revision,
        executionId,
        action: "resume-task",
      });
    recordRepair(audit, prior, "environment", {
      status: "failed",
      reason: "repair-action-failed",
      action: "resume-task",
    });
  });

  assert.equal(await f.conductor().tick(), true);
  assert.deepEqual(investigated, [undefined]);
  assert.equal(f.stage().holdReason, null);
  assert.equal(routing(f)?.action, "retry-stage");
});

function insertMalformedRepair(
  f: InvestigatorFixture,
  taskId: string,
  data: string,
) {
  f.store.workflowWrite((db) => {
    db.exec("PRAGMA ignore_check_constraints = ON");
    try {
      db.query(
        `INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
         VALUES ('fixture-repair-state', ?, 'task.repair-state', 'task', ?, ?)`,
      ).run(at, taskId, data);
    } finally {
      db.exec("PRAGMA ignore_check_constraints = OFF");
    }
  });
}

const nulRepair = (revision: number) =>
  JSON.stringify({
    revision,
    status: "investigating",
    cause: "infrastructure",
  }) + "\0x";

test("Conductor restart recovers a VM wait with malformed repair-state history", async () => {
  using f = fixture({});
  const sibling = secondInvestigatorTask(f);
  const previous = f.store.reserveConductorExecution(randomUUID(), {
    work: "stage",
    task: f.stage(),
  });
  assert.ok(previous);
  const wait = {
    executionId: previous.id,
    waitId: randomUUID(),
    phase: "job",
    reason: "cpu-budget",
    waitedMs: 800,
    overtakes: 0,
  };
  try {
    f.store.runConductorExecution(previous, () =>
      f.store.conductorWrite((_db, audit) =>
        audit.append("conductor.vm-slot-waiting", "task", f.taskId, wait),
      ),
    );
    // The damaged row must be newer than the matching VM wait.
    insertMalformedRepair(f, f.taskId, "{");
  } finally {
    reservedConductorExecutions.delete(previous.id);
  }

  using reopened = openTestStore(f.filename);
  const { store } = reopened;
  const siblingState = store.knownV2Task(sibling)!;
  try {
    await assert.doesNotReject(() =>
      store.recoverConductorExecutions(async (pid) => pid === process.pid),
    );
  } finally {
    assert.doesNotThrow(() => {
      const changed = store.transitionV2Task(sibling, siblingState.revision, {
        stage: siblingState.stage,
        reason: "host-error",
        holdReason: "host-error",
      });
      assert.equal(changed?.revision, siblingState.revision + 1);
    });
  }
  assert.deepEqual(recoveryEvents(f, "conductor.vm-slot-wait-ended"), [
    { ...wait, outcome: "runtime-restarted" },
  ]);
  const finished = recoveryEvents(f, "conductor.execution-finished");
  assert.equal(finished.length, 1);
  assert.partialDeepStrictEqual(finished[0], {
    executionId: previous.id,
    outcome: "interrupted",
    reason: "runtime-restarted",
  });
});

test("merge fence ignores malformed repair-state events", () => {
  using f = fixture({});
  insertMalformedRepair(f, f.taskId, "{");
  const base = "a".repeat(40);
  const destination = {
    repository: "example/project",
    base: "main",
    remote: "origin",
    branch: "work",
  };
  const fenced = () =>
    f.store.workflowWrite((db) => v2BaseFenced(db, destination, base));
  assert.doesNotThrow(() => assert.equal(fenced(), false));

  f.store.workflowWrite((_db, audit) =>
    audit.append("task.publish-authorized", "task", f.taskId, {
      operationId: randomUUID(),
      step: "merge",
      destination,
      base,
    }),
  );
  assert.equal(fenced(), true);
});

for (const [label, corrupt] of [
  ["JSON", () => "{"],
  ["NUL", nulRepair],
] as const) {
  for (const action of ["resume", "withdraw"] as const) {
    test(`operator can ${action} after repair-state rejection (${label})`, async () => {
      using f = fixture({
        goalConcurrency: 2,
        investigator: {
          async investigate({ taskId }) {
            assert.notEqual(taskId, f.taskId);
            return diagnose("retry-stage", "infrastructure");
          },
        },
      });
      const held = holdForDiagnosis(f);
      insertMalformedRepair(f, f.taskId, corrupt(held.revision));
      const conductor = f.conductor();
      await conductor.tick();
      assert.equal(f.store.v2HoldOwnedByAi(f.taskId), false);
      assert.equal(recoveryEvents(f, "task.hold-command-rejected").length, 1);

      const sibling = secondInvestigatorTask(f);
      const operate = () =>
        action === "resume"
          ? f.store.resumeV2Task(f.taskId, held.revision, "operator-ui")
          : f.store.operatorV2TaskAction(
              f.taskId,
              held.revision,
              action,
              "operator-ui",
            );
      let changed: ReturnType<typeof operate> | undefined;
      try {
        changed = operate();
      } finally {
        assert.doesNotThrow(() => {
          holdForDiagnosis(f, "host-error", sibling);
        });
        await assert.doesNotReject(async () => {
          assert.equal(await conductor.tick(), true);
        });
        assert.equal(routing(f, sibling)?.action, "retry-stage");
      }
      assert.equal(changed?.stage, held.stage);
      assert.equal(
        changed?.holdReason,
        action === "resume" ? null : "withdraw-pending",
      );
    });
  }
}

const malformedRepairCases: {
  label: string;
  data: (revision: number) => string;
  prior?: "first" | "last";
  latest?: "investigating" | "restart";
  brokenRecovery?: true;
  interrupted?: true;
}[] = [
  ...["constructor", { a: 1 }, 0, null].map((cause) => ({
    label: `cause (${JSON.stringify(cause)})`,
    data: (revision: number) =>
      JSON.stringify({
        revision,
        status: "failed",
        reason: "repair-action-failed",
        cause,
        ...(cause === "constructor" && { action: "retry-stage" }),
      }),
  })),
  { label: "JSON", data: () => "{" },
  { label: "latest NUL", data: nulRepair },
  {
    label: "prior NUL",
    data: (revision) => nulRepair(revision - 1),
    prior: "first",
    latest: "investigating",
  },
  { label: "null", data: () => "null" },
  { label: "array", data: () => "[]" },
  { label: "string", data: () => '"x"' },
  ...["weird", "malformed"].map((status) => ({
    label: `status ${status}`,
    data: (revision: number) => JSON.stringify({ revision, status }),
  })),
  {
    label: "string revision",
    data: (revision: number) =>
      JSON.stringify({
        revision: String(revision),
        status: "investigating",
        cause: "infrastructure",
      }),
  },
  {
    label: "boolean revision",
    data: () => '{"revision":true,"status":"fixed","cause":"infrastructure"}',
  },
  ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((revision) => ({
    label: `revision ${revision}`,
    data: () =>
      JSON.stringify({ revision, status: "fixed", cause: "infrastructure" }),
  })),
  {
    label: "prior JSON (first)",
    data: () => "{",
    prior: "first",
    latest: "investigating",
  },
  {
    label: "prior JSON (last)",
    data: () => "{",
    prior: "last",
    latest: "restart",
  },
  ...[
    "null",
    '"x"',
    '{"revision":1,"status":"weird","cause":"infrastructure"}',
    '{"revision":"1","status":"investigating","cause":"infrastructure"}',
    '{"revision":1,"status":"failed","reason":"repair-action-failed","action":"constructor"}',
  ].map((raw) => ({
    label: `prior structure ${raw}`,
    data: () => raw,
    prior: "first" as const,
    latest: "investigating" as const,
  })),
  { label: "with broken recovery", data: () => "{", brokenRecovery: true },
  {
    label: "with an unfinished investigation",
    data: () => "{",
    interrupted: true,
  },
  {
    label: "duplicate revision",
    data: (revision) =>
      `{"revision":${revision},"revision":${revision + 1},"status":"investigating","cause":"infrastructure"}`,
  },
];
for (const {
  label,
  data,
  prior,
  latest,
  brokenRecovery,
  interrupted,
} of malformedRepairCases) {
  test(`Investigator rejects malformed repair-state ${label} and repairs another Task in the same tick`, async (t) => {
    const investigated: string[] = [];
    const now = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now });
    t.after(() => t.mock.timers.reset());
    using f = fixture({
      goalConcurrency: 2,
      investigator: {
        async investigate({ taskId }) {
          investigated.push(taskId);
          return diagnose("retry-stage", "infrastructure");
        },
      },
    });
    const sibling = secondInvestigatorTask(f);
    if (prior === "last") {
      holdForDiagnosis(f, "host-error", sibling);
      t.mock.timers.setTime(now + 1000);
    }
    const held = holdForDiagnosis(
      f,
      brokenRecovery ? "round-trip-limit" : "actor-failed",
    );
    if (prior !== "last") {
      t.mock.timers.setTime(now + 1000);
      holdForDiagnosis(f, "host-error", sibling);
    }
    const siblingUpdatedAt = f.store.v2Task(sibling)!.updatedAt;
    assert.ok(
      prior === "last"
        ? siblingUpdatedAt < held.updatedAt
        : held.updatedAt < siblingUpdatedAt,
    );
    insertMalformedRepair(f, f.taskId, data(held.revision));
    if (prior) {
      f.store.workflowWrite((_db, audit) =>
        recordRepair(
          audit,
          held,
          "infrastructure",
          latest === "restart"
            ? { status: "repairing", action: "restart-workplace-component" }
            : { status: "investigating" },
        ),
      );
    }
    if (brokenRecovery)
      f.store.workflowWrite((db) =>
        db
          .query("INSERT OR REPLACE INTO v2_recovery VALUES (?, 'null')")
          .run(f.taskId),
      );

    if (interrupted) {
      f.store.workflowWrite((db, audit) => {
        const { cause } = heldDiagnosisContext(db, held, now);
        audit.append("task.investigator-started", "task", f.taskId, {
          executionId: randomUUID(),
          revision: held.revision,
          cause,
          attachment: false,
        });
      });
      assert.equal(f.store.v2HoldOwnedByAi(f.taskId), true);
    }
    const { repair, active } = f.store.workflowRead((db) => ({
      repair: latestRepair(db, f.taskId),
      active: db
        .query<{ active: number }>(
          `SELECT ${repairInProgress("s")} AS active FROM task_stages s WHERE s.task_id = ?`,
        )
        .get(f.taskId)?.active,
    }));
    assert.equal(repair, null);
    assert.equal(active, 0);

    await assert.doesNotReject(async () => {
      assert.equal(await f.conductor().tick(), true);
    });
    assert.deepEqual(investigated, [sibling]);
    assert.equal(f.store.v2Task(sibling)?.holdReason, null);
    assert.equal(routing(f, sibling)?.action, "retry-stage");
    assert.deepEqual(f.stage(), held);
    assert.deepEqual(recoveryEvents(f, "task.repair-action-authorized"), []);
    assert.deepEqual(recoveryEvents(f, "task.hold-command-rejected"), [
      {
        revision: held.revision,
        stage: held.stage,
        holdReason: held.holdReason,
        request: { actor: "host", route: "repair-action-record" },
      },
    ]);
    let inbox: ReturnType<typeof projectOperatorInbox> = [];
    assert.doesNotThrow(() => {
      inbox = projectOperatorInbox({ store: f.store, target: "fixture" });
    });
    assert.ok(
      inbox.some(
        ({ kind, subject, weight }) =>
          kind === "task-v2-held" &&
          subject.taskId === f.taskId &&
          weight === "action",
      ),
    );
    assert.equal(f.store.v2HoldOwnedByAi(f.taskId), false);
    const readNow = () => operatorNow({ store: f.store, target: "fixture" });
    let view: ReturnType<typeof readNow> | undefined;
    assert.doesNotThrow(() => {
      view = readNow();
    });
    const task = view?.goals.entries
      .find(({ id }) => id === f.goalId)
      ?.tasks.find(({ id }) => id === f.taskId);
    assert.equal(task?.state, "human");
    assert.equal(
      view?.repairs.find(({ taskId }) => taskId === f.taskId)?.status,
      "withheld",
    );
    assert.notEqual(
      task && "note" in task ? task.note : undefined,
      "自動回復中",
    );
    let hasAttempts: boolean | undefined;
    assert.doesNotThrow(() => {
      hasAttempts = f.store.workflowRead((db) =>
        hasRepairAttemptsRemaining(db, f.taskId),
      );
    });
    assert.equal(hasAttempts, false);
  });
}

for (const repair of [
  { status: "investigating" },
  { status: "repairing", action: "retry-stage" },
  { status: "fixed" },
  { status: "failed", reason: "repair-action-failed" },
] as const) {
  test(`Investigator repairs through valid prior repair-state records with latest status ${repair.status}`, async () => {
    const investigated: string[] = [];
    using f = fixture({
      investigator: {
        async investigate({ taskId }) {
          investigated.push(taskId);
          return diagnose("retry-stage", "infrastructure");
        },
      },
    });
    const held = holdForDiagnosis(f, "host-error");
    f.store.workflowWrite((_db, audit) => {
      const prior = { ...held, revision: held.revision - 1 };
      recordRepair(audit, prior, "infrastructure", { status: "investigating" });
      recordRepair(audit, prior, "infrastructure", repair);
    });
    assert.equal(await f.conductor().tick(), true);
    assert.deepEqual(investigated, [f.taskId]);
    assert.equal(f.stage().holdReason, null);
    assert.equal(routing(f)?.action, "retry-stage");
    assert.deepEqual(recoveryEvents(f, "task.hold-command-rejected"), []);
  });
}

test("repair-action-record refusal gives an abandoned repair to the operator", () => {
  using f = fixture({});
  const held = holdForDiagnosis(f, "repair-failed");
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.hold-command-rejected", "task", f.taskId, {
      revision: held.revision,
      stage: held.stage,
      holdReason: held.holdReason,
      request: { actor: "host", route: "repair-action-record" },
    }),
  );
  assert.equal(f.store.v2HoldOwnedByAi(f.taskId), false);
  assert.ok(
    f.store
      .inboxRows(false, at, true)
      .some(
        ({ kind, taskId, holdCommandRejected }) =>
          kind === "task-v2-held" &&
          taskId === f.taskId &&
          holdCommandRejected === 1,
      ),
  );
  assert.ok(
    projectOperatorInbox({ store: f.store, target: "fixture" }).some(
      ({ kind, subject, weight }) =>
        kind === "task-v2-held" &&
        subject.taskId === f.taskId &&
        weight === "action",
    ),
  );
});

test("repair-state TypeScript and SQL agree on readable in-progress records", () => {
  using f = fixture({});
  const held = holdForDiagnosis(f);
  const current = { revision: held.revision, cause: "infrastructure" };
  for (const { data, active } of [
    { data: { ...current, status: "investigating" }, active: true },
    {
      data: {
        ...current,
        status: "repairing",
        action: "restart-workplace-component",
      },
      active: true,
    },
    {
      data: { ...current, status: "repairing", action: "retry-stage" },
      active: false,
    },
    { data: { ...current, status: "fixed" }, active: false },
    {
      data: {
        ...current,
        revision: held.revision - 1,
        status: "investigating",
      },
      active: false,
    },
  ]) {
    f.store.workflowWrite((_db, audit) =>
      audit.append("task.repair-state", "task", f.taskId, data),
    );
    const { repair, fromSql } = f.store.workflowRead((db) => ({
      repair: latestRepair(db, f.taskId),
      fromSql: db
        .query<{ active: number }>(
          `SELECT ${repairInProgress("s")} AS active FROM task_stages s WHERE s.task_id = ?`,
        )
        .get(f.taskId)?.active,
    }));
    assert.ok(repair);
    const fromTypeScript =
      repair.revision === held.revision &&
      (repair.status === "investigating" ||
        (repair.status === "repairing" &&
          repair.action === "restart-workplace-component"));
    assert.equal(fromTypeScript, active);
    assert.equal(fromSql, Number(active));
  }
});

test("operatorNow projects only validated repair-state fields and authoritative metadata", () => {
  using f = fixture({});
  const held = holdForDiagnosis(f, "repair-failed");
  const taskRef = f.store.getTask(f.taskId)!.ref;
  const eventAt = f.store.workflowWrite((_db, audit) => {
    audit.append("task.repair-state", "task", f.taskId, {
      revision: held.revision,
      cause: "infrastructure",
      status: "failed",
      reason: "valid-failure",
      action: "retry-stage",
      executionId: "fixture-execution",
      taskId: "invalid-id",
      taskRef: "invalid-ref",
      at: "invalid-time",
      unknown: "unexpected",
      draftRecorded: 7,
    });
    return audit.at;
  });
  const read = () => operatorNow({ store: f.store, target: "fixture" });
  assert.deepEqual(read().repairs, [
    {
      taskId: f.taskId,
      taskRef,
      at: eventAt,
      revision: held.revision,
      cause: "infrastructure",
      status: "failed",
      reason: "valid-failure",
      action: "retry-stage",
      executionId: "fixture-execution",
    },
  ]);
  for (const invalid of [{ reason: 7 }, { executionId: {} }]) {
    // Use another Task so the earlier invalid row cannot mask validation of this row.
    const taskId = registerFixtureTask(
      f,
      f.goalId,
      `Invalid ${Object.keys(invalid)[0]}`,
    );
    const state = holdForDiagnosis(f, "repair-failed", taskId);
    const at = f.store.workflowWrite((_db, audit) => {
      audit.append("task.repair-state", "task", taskId, {
        revision: state.revision,
        cause: "infrastructure",
        status: "failed",
        reason: "repair-action-failed",
        ...invalid,
      });
      return audit.at;
    });
    const view = read();
    assert.deepEqual(
      view.repairs.find((row) => row.taskId === taskId),
      {
        taskId,
        taskRef: f.store.getTask(taskId)!.ref,
        at,
        status: "withheld",
      },
    );
    assert.deepEqual(view.repairBanner?.failures, [
      { reason: "valid-failure", count: 1 },
    ]);
  }
});

for (const corruption of ["latest JSON", "prior JSON", "string revision"]) {
  test(`operatorNow withholds corrupt repair-state ${corruption} and lists other Goals and Tasks`, () => {
    using f = fixture({});
    const otherGoal = registerFixtureGoal(f, "Goal with valid repair records");
    const otherTask = registerFixtureTask(f, otherGoal, "Task with a repair");
    const held = holdForDiagnosis(f, "repair-failed");
    const otherHeld = holdForDiagnosis(f, "repair-failed", otherTask);
    insertMalformedRepair(
      f,
      f.taskId,
      corruption === "string revision"
        ? JSON.stringify({
            revision: String(held.revision),
            status: "failed",
            reason: "corrupt-revision",
          })
        : "{",
    );
    f.store.workflowWrite((_db, audit) => {
      if (corruption === "prior JSON")
        recordRepair(audit, held, "infrastructure", {
          status: "failed",
          reason: "corrupt-history",
          action: "resume-task",
        });
      recordRepair(audit, otherHeld, "infrastructure", {
        status: "failed",
        reason: "valid-failure",
        action: "retry-stage",
      });
    });
    assert.doesNotThrow(() => {
      const view = operatorNow({ store: f.store, target: "fixture" });
      assert.equal(view.repairCount, 2);
      assert.deepEqual(
        view.repairs.map(({ taskId, status }) => [taskId, status]),
        [
          [otherTask, "failed"],
          [f.taskId, "withheld"],
        ],
      );
      assert.deepEqual(view.repairBanner?.failures, [
        { reason: "valid-failure", count: 1 },
      ]);
      for (const [goalId, taskId] of [
        [f.goalId, f.taskId],
        [otherGoal, otherTask],
      ])
        assert.ok(
          view.goals.entries
            .find(({ id }) => id === goalId)
            ?.tasks.some(({ id }) => id === taskId),
        );
    });
  });
}

test("Investigator rejects an unknown stored stage and repairs another Task in the same tick", async () => {
  const investigated: string[] = [];
  using f = fixture({
    goalConcurrency: 2,
    investigator: {
      async investigate({ taskId }) {
        investigated.push(taskId);
        return diagnose("retry-stage", "infrastructure");
      },
    },
  });
  const sibling = secondInvestigatorTask(f);
  holdForDiagnosis(f, "host-error");
  holdForDiagnosis(f, "host-error", sibling);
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
  const held = savedTaskStage(f.store, f.taskId);
  assert.equal(held?.stage, "unknown-stage");
  assert.partialDeepStrictEqual(f.store.v2Task(f.taskId), {
    storedStage: "unknown-stage",
  });
  assert.equal(f.store.knownV2Task(f.taskId), null);

  assert.equal(await f.conductor().tick(), true);
  assert.deepEqual(investigated, [sibling]);
  assert.equal(f.store.v2Task(sibling)?.holdReason, null);
  assert.equal(routing(f, sibling)?.action, "retry-stage");
  assert.deepEqual(savedTaskStage(f.store, f.taskId), held);
  assert.deepEqual(recoveryEvents(f, "task.hold-command-rejected"), [
    {
      revision: held.revision,
      recordRevision: String(held.revision),
      request: { actor: "host", route: "stage-record" },
    },
  ]);
});

test("Investigator hands a Task with a missing previous decision to the operator and diagnoses its sibling", async () => {
  const investigated: string[] = [];
  using f = fixture({
    goalConcurrency: 2,
    investigator: {
      async investigate({ taskId }) {
        investigated.push(taskId);
        return diagnose("retry-stage", "infrastructure");
      },
    },
  });
  const sibling = secondInvestigatorTask(f);
  const prior = holdForDiagnosis(f, "host-error");
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.investigator-finished", "task", f.taskId, {
      revision: prior.revision,
      executionId: null,
      cause: {
        stage: prior.stage,
        target: "host-error",
        evidence: "e".repeat(64),
      },
    }),
  );
  const held = holdForDiagnosis(f, "host-error");
  holdForDiagnosis(f, "host-error", sibling);

  // main と違う。決定 2026-12-23 による。
  assert.deepEqual(f.store.v2TaskOperatorView(f.taskId)?.diagnosis, {});
  assert.deepEqual(operatorTask(f.store, f.taskId)?.workflow?.diagnosis, {});
  assert.equal(await f.conductor().tick(), true);
  assert.deepEqual(investigated, [sibling]);
  assert.equal(routing(f, sibling)?.action, "retry-stage");
  assert.equal(f.store.v2Task(sibling)?.holdReason, null);
  assert.equal(f.store.v2Task(f.taskId)?.holdReason, "host-error");
  assert.equal(f.store.v2HoldOwnedByAi(f.taskId), false);
  assert.partialDeepStrictEqual(
    recoveryEvents(f, "task.hold-command-rejected"),
    [
      {
        revision: held.revision,
        request: { actor: "host", route: "investigator-routing" },
      },
    ],
  );
});

test("Investigator commits a later Task's limit hand-off while all VM slots are busy", async () => {
  using env = fixture({
    noSlot: true,
    investigator: {
      async investigate() {
        return assert.fail("no VM slot");
      },
    },
  });
  const second = secondInvestigatorTask(env);
  holdForDiagnosis(env);
  holdForDiagnosis(env, "actor-failed", second, { collisions: 3 });
  assert.equal(await env.conductor().tick(), true);
  assert.equal(env.stage().holdReason, "actor-failed");
  assert.equal(env.store.v2Task(second)?.holdReason, "collision-limit");
  assert.equal(
    env.store.v2TaskOperatorView(second)?.originalHoldReason,
    "actor-failed",
  );
  assert.equal(env.slotRequests(), 0);
});

test("an invalid VM budget holds Investigator recovery before launch", async () => {
  using f = fixture({
    investigator: {
      async investigate() {
        return assert.fail("Investigator called");
      },
    },
    onSlotRequest() {
      throw new ConfigError(
        "vmJobs",
        "Fixture budget exceeded",
        "Increase the budget",
      );
    },
  });
  holdForDiagnosis(f);
  const conductor = f.conductor();
  assert.equal(await conductor.tick(), true);
  assert.equal(f.stage().holdReason, "config-invalid");
  assert.equal(await conductor.tick(), false);
  assert.ok(
    !f.store
      .listEvents({ subjectId: f.taskId, limit: 30 })
      .some(({ kind }) => kind === "task.investigator-authorized"),
  );
});

test("a stage record malformed during Investigator admission blocks the start record and budget charge", async () => {
  let executionId: string | undefined;
  using f = fixture({
    investigator: {
      async investigate() {
        assert.fail("Investigator called");
      },
    },
    onSlotRequest() {
      executionId = f.store.requireConductorExecution().id;
      corruptStageCollisions(f.store, f.taskId);
    },
  });
  const saved = holdForDiagnosis(f);
  await f.conductor().tick();

  assert.ok(executionId);
  assert.deepEqual(f.stage(), { ...saved, collisions: -1 });
  assert.deepEqual(recoveryEvents(f, "task.investigator-started"), []);
  assert.deepEqual(recoveryEvents(f, "task.recovery-attempt"), []);
  assertStageWriteRejected(f, executionId);
});

test("Investigator skips a Goal boundary hold before committing any hand-off", async () => {
  using env = fixture({
    investigator: {
      async investigate() {
        return assert.fail("Goal is held");
      },
    },
  });
  holdForDiagnosis(env, "actor-failed", env.taskId, { collisions: 3 });
  env.store.workflowWrite((_db, audit) =>
    audit.append("goal.v2-held", "goal", env.goalId, {
      reason: "credential-leak",
    }),
  );
  assert.equal(await env.conductor().tick(), false);
  assert.equal(env.stage().holdReason, "actor-failed");
  assert.equal(env.slotRequests(), 0);
});

test("Investigator moves on when another transition invalidates the first launch", async () => {
  const options: Options = {};
  const investigated: string[] = [];
  options.investigator = {
    async investigate({ taskId }) {
      investigated.push(taskId);
      return diagnose("human");
    },
  };
  using env = fixture(options);
  const second = secondInvestigatorTask(env);
  holdForDiagnosis(env);
  holdForDiagnosis(env, "actor-failed", second);
  options.onSlotRequest = () => {
    delete options.onSlotRequest;
    holdForDiagnosis(env, "auth-required");
  };
  assert.equal(await env.conductor().tick(), true);
  assert.deepEqual(investigated, [second]);
  assert.equal(
    env.store.v2TaskOperatorView(second)?.originalHoldReason,
    "actor-failed",
  );
});

test("Investigator audits the final hand-off when recording a stage retry is refused", async () => {
  const budget = { maxAttempts: 10, maxElapsedMs: 10_000 };
  using env = fixture({
    recovery: { recoveryBudget: budget },
    investigator: {
      async investigate() {
        let reads = 0;
        Object.defineProperty(budget, "maxElapsedMs", {
          configurable: true,
          enumerable: true,
          get() {
            // Expire after the routing assessment reads the elapsed limit
            // for validation and then for the exhaustion comparison.
            if (++reads === 3) {
              Object.defineProperty(budget, "maxElapsedMs", { value: 0 });
            }
            return 10_000;
          },
        });
        return diagnose("retry-stage");
      },
    },
  });
  holdForDiagnosis(env);
  await env.conductor().tick();
  assert.deepEqual(routing(env), { action: "human", reason: "task-budget" });
  assert.equal(env.stage().holdReason, "task-budget");
  assert.ok(
    env.store
      .listEvents({ subjectId: env.taskId, limit: 20 })
      .some(({ kind }) => kind === "task.recovery-exhausted"),
  );
});

test("The Investigator spends the last Task attempt without authorizing another recovery", async () => {
  const env = fixture({
    recovery: { recoveryBudget: { maxAttempts: 1, maxElapsedMs: 10_000 } },
    investigator: {
      async investigate() {
        return diagnose("retry-stage");
      },
    },
  });
  try {
    holdForDiagnosis(env);
    await env.conductor().tick();
    assert.equal(env.stage().holdReason, "task-budget");
    assert.equal(routing(env)?.reason, "task-budget");
    assert.equal(savedRecoveryAttempts(env.store, env.taskId)?.length, 1);
  } finally {
    env[Symbol.dispose]();
  }
});

for (const enabled of [true, false]) {
  test(`Restart settles an interrupted Investigator launch without another slot or call (enabled=${enabled})`, async () => {
    let calls = 0;
    using env = fixture();
    const investigator = {
      async investigate() {
        calls++;
        throw new HostAuditError("fake");
      },
    };
    holdForDiagnosis(env);
    if (!enabled)
      env.store.workflowRead((db) =>
        db.exec(`CREATE TEMP TRIGGER refuse_finish BEFORE INSERT ON events
          WHEN NEW.kind = 'conductor.execution-finished'
          BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
      );
    await assert.rejects(
      env.conductor(env.store, investigator).tick(),
      enabled ? HostAuditError : { code: "write-failed" },
    );
    const slots = env.slotRequests();
    using reopened = openTestStore(env.filename);
    await reopened.store.recoverConductorExecutions(async () => true);
    const restarted = env.conductor(
      reopened.store,
      enabled ? investigator : undefined,
    );
    assert.equal(await restarted.tick(), true);
    assert.equal(calls, 1);
    assert.equal(env.slotRequests(), slots);
    assert.equal(env.stage().holdReason, "investigator-human");
    assert.equal(routing(env)?.reason, "investigator-failed");
    assert.partialDeepStrictEqual(
      reopened.store
        .listEvents({ subjectId: env.taskId, limit: 30 })
        .find(({ kind }) => kind === "task.investigator-finished")?.data,
      { failure: "investigator-interrupted" },
    );
    assert.equal(
      env.store.v2TaskOperatorView(env.taskId)?.investigator,
      undefined,
    );
    assert.equal(savedRecoveryAttempts(env.store, env.taskId)?.length, 1);
  });
}

function markPlannerTask(env: InvestigatorFixture, taskId = env.taskId) {
  const task = env.store.getTask(taskId)!;
  env.store.workflowWrite((_db, audit) => {
    audit.append("goal.planner-settled", "goal", task.goalId, {
      proposalId: task.proposalId,
    });
  });
}

function replacementPlanner(paths = ["docs/replacement.md"]) {
  return {
    contains: async () => true,
    async run(
      input: import("../src/local-orchestrator/goal-planning.ts").GoalPlannerInput,
    ) {
      assert.ok(input.replan);
      return {
        invocationId: input.executionId,
        answer: JSON.stringify({
          readNoteVersion: input.note.version,
          triggerEventId: input.request.triggerEventId,
          decision: {
            kind: "withdraw-and-next",
            taskId: input.replan.taskId,
            tasks: [
              {
                title: "Replacement Task",
                description: "Write the docs with revised scope",
                acceptance: ["Docs explain how to run the command"],
                predictedPaths: paths,
                pacing: { kind: "start" },
                overlap: "low",
                impact: "Only touches the docs",
                adoptedHandoffIds: [],
                rationale: "The Planner chose a different file",
              },
            ],
            remaining: [],
          },
        }),
      };
    },
  };
}

test("an admitted Investigator records a stage retry during the drain", async () => {
  let open = true;
  using env = fixture({
    canStartWork: () => open,
    investigator: {
      async investigate() {
        open = false;
        return diagnose("retry-stage", "environment");
      },
    },
  });
  const conductor = env.conductor();
  await conductor.tick();
  holdForDiagnosis(env, "env-missing");
  await conductor.tick();
  assert.equal(routing(env)?.action, "retry-stage");
  assert.equal(env.stage().holdReason, null);
  assert.equal(env.stageEvents().at(-1)?.reason, "investigator-stage-retry");
  await conductor.tick();
  assert.ok(!env.calls.includes("worker"));
  open = true;
  await conductor.tick();
  assert.ok(env.calls.includes("worker"));
});

test("D20 drain cancels Investigator evidence preparation without charging or handing off the diagnosis", async () => {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const completions: ConductorCompletion[] = [];
  let calls = 0;
  using env = fixture({
    onCompletion: (completion) => completions.push(completion),
    async onReadV2Journal() {
      reading.resolve();
      await release.promise;
    },
    investigator: {
      async investigate() {
        calls++;
        return diagnose("retry-stage", "environment");
      },
    },
  });
  const conductor = env.conductor(undefined, undefined, true);
  const starts = () =>
    env.store
      .listEvents({ subjectId: env.taskId, limit: 50 })
      .filter(({ kind }) => kind === "task.investigator-started");
  const diagnosisAttempts = () =>
    savedRecoveryAttempts(env.store, env.taskId)?.filter(
      ({ kind }) => kind === "investigator-call",
    ).length ?? 0;
  try {
    await conductor.tickAndWait();
    holdForDiagnosis(env, "env-missing");
    await conductor.tick();
    const [preparation] = conductor.executions;
    const completed = conductor.waitForCompletion(preparation!.executionId);
    await reading.promise;
    assert.equal(conductor.executions[0]?.status, "preparing");
    assert.equal(starts().length, 0);
    conductor.admissionChanged(false);
    await conductor.tick();
    conductor.admissionChanged(true);
    release.resolve();
    assert.equal(await completed, false);
    assert.deepEqual(completions.at(-1), {
      executionId: preparation!.executionId,
      outcome: "interrupted",
      reason: "workplace-drain-active",
    });
    assert.equal(calls, 0);
    assert.equal(starts().length, 0);
    assert.equal(diagnosisAttempts(), 0);
    assert.equal(routing(env), undefined);
    assert.equal(env.stage().holdReason, "env-missing");
    assert.equal(env.slotHeld(), false);

    assert.equal(await conductor.tickAndWait(), true);
    assert.equal(calls, 1);
    assert.equal(starts().length, 1);
    assert.equal(diagnosisAttempts(), 1);
    assert.equal(routing(env)?.action, "retry-stage");
  } finally {
    release.resolve();
    await conductor.stop();
  }
});

test("a Concierge repair is authorized during the drain and starts after reopening", async () => {
  let open = true;
  let restarts = 0;
  using env = fixture({
    canStartWork: () => open,
    investigator: {
      async investigate() {
        open = false;
        return diagnose("restart-workplace-component", "infrastructure");
      },
      workplaceRepair: {
        available: () => true,
        async restart() {
          restarts++;
          return true;
        },
      },
    },
  });
  holdForDiagnosis(env, "env-missing");
  await env.conductor().tick();
  assert.equal(restarts, 0);
  assert.equal(
    env.stageEvents().at(-1)?.reason,
    "investigator-workplace-restart",
  );
  assert.ok(
    env.store
      .listEvents({ subjectId: env.taskId, limit: 20 })
      .some(({ kind }) => kind === "task.repair-action-authorized"),
  );
  open = true;
  // A replacement host can distinguish queued authorization from a sent restart.
  await env.conductor().tick();
  assert.equal(restarts, 1);
  assert.equal(env.stageEvents().at(-1)?.reason, "repair-action-fixed");
});

test("an admitted Investigator replan keeps the Planner result during the drain", async () => {
  let open = true;
  let finishingReads = 0;
  const planner = replacementPlanner();
  using env = fixture({
    canStartWork: () => open,
    onCurrentMain(options) {
      if (!open) {
        assert.equal(options?.finishingWork, true);
        finishingReads++;
      }
    },
    investigator: {
      investigate: async () => diagnose("replan"),
      goalPlanner: {
        ...planner,
        async run(input) {
          open = false;
          return planner.run(input);
        },
      },
    },
  });
  markPlannerTask(env);
  holdForDiagnosis(env);
  const conductor = env.conductor();
  await conductor.tick();
  assert.equal(env.stage().holdReason, "investigator-replan");
  await conductor.tick();
  assert.equal(finishingReads, 1);
  assert.equal(env.stage().stage, "withdrawn");
  assert.ok(
    env.store
      .listTasks(env.goalId)
      .some(({ content }) => content.title === "Replacement Task"),
  );
});

test("D20 defers a sibling's withdrawal handoff during an Investigator replan", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const planner = replacementPlanner();
  using env = fixture({
    vmSlots: 2,
    goalConcurrency: 2,
    investigator: {
      investigate: async () => diagnose("replan"),
      goalPlanner: {
        ...planner,
        async run(input) {
          entered.resolve();
          await release.promise;
          return planner.run(input);
        },
      },
    },
  });
  markPlannerTask(env);
  holdForDiagnosis(env);
  const sibling = secondInvestigatorTask(env);
  const pinned = pinFixtureExecutor(env, sibling);
  const ready = env.store.transitionV2Task(sibling, pinned.revision, {
    stage: "implement",
    reason: "auth-required",
    holdReason: "auth-required",
  })!;
  env.store.workflowWrite((db, audit) =>
    saveExecutorCheckpoint(
      db,
      audit,
      ready,
      base,
      "Sibling's saved findings.",
      randomUUID(),
    ),
  );
  const conductor = env.conductor(undefined, undefined, true);
  await conductor.tickAndWait();
  assert.equal(env.stage().holdReason, "investigator-replan");
  const note = env.store.getGoalNote(env.goalId)!;
  try {
    await conductor.tick();
    await setImmediate();
    assert.equal(conductor.executions[0]?.work, "replan");
    await entered.promise;
    using operator = openTestStore(env.filename);
    const retired = operator.store.transitionV2Task(sibling, ready.revision, {
      stage: "withdrawn",
      reason: "operator-withdraw",
    });
    assert.equal(retired?.stage, "withdrawn");
    assert.equal(env.store.getGoalNote(env.goalId)?.version, note.version);
  } finally {
    release.resolve();
    await Promise.all(
      conductor.executions.map(({ executionId }) =>
        conductor.waitForCompletion(executionId),
      ),
    );
  }
  assert.equal(env.stage().stage, "withdrawn");
  assert.ok(
    env.store
      .listTasks(env.goalId)
      .some(({ content }) => content.title === "Replacement Task"),
  );
  assert.ok(
    env.store
      .getGoalNote(env.goalId)
      ?.sections["findings-handoff"].some(
        ({ provenance }) => provenance.taskId === sibling,
      ),
  );
});

test("Investigator replans twice, then notifies the Operator, and a Goal merge resets the count", async () => {
  let calls = 0;
  let plannerCalls = 0;
  const planner = replacementPlanner();
  const answers = [
    diagnose("replan"),
    diagnose("replan"),
    diagnose("retry-stage"),
    diagnose("replan"),
  ];
  using env = fixture({
    investigator: {
      async investigate() {
        return answers[calls++];
      },
      goalPlanner: {
        ...planner,
        async run(input) {
          plannerCalls++;
          return planner.run(input);
        },
      },
    },
  });
  markPlannerTask(env);
  const conductor = env.conductor();
  const { store } = env;
  let taskId = env.taskId;
  for (let i = 0; i < 2; i++) {
    holdForDiagnosis(env, i === 0 ? "actor-failed" : "no-changes", taskId);
    const noteVersion = store.getGoalNote(env.goalId)!.version;
    await conductor.tick();
    assert.equal(store.getGoalNote(env.goalId)!.version, noteVersion);
    assert.equal(store.v2Task(taskId)?.holdReason, "investigator-replan");
    await conductor.tick();
    assert.equal(store.v2Task(taskId)?.stage, "withdrawn");
    assert.equal(
      store.workflowRead((db) => consecutiveDiagnosisReplans(db, env.goalId)),
      i + 1,
    );
    const event = store
      .listEvents({ subjectId: taskId, limit: 10 })
      .find(({ kind }) => kind === "task.diagnosis-withdraw-authorized");
    assert.ok(event);
    const { replacementTaskId } = event.data as { replacementTaskId: string };
    assert.equal(
      store.getTask(replacementTaskId)?.content.title,
      "Replacement Task",
    );
    taskId = replacementTaskId;
  }
  holdForDiagnosis(env, "actor-failed", taskId);
  const slots = env.slotRequests();
  await conductor.tick();
  assert.equal(store.v2Task(taskId)?.holdReason, null);
  assert.equal(routing(env, taskId)?.action, "retry-stage");
  holdForDiagnosis(env, "candidate-failed", taskId);
  await conductor.tick();
  assert.equal(store.v2Task(taskId)?.holdReason, "replan-limit");
  assert.equal(routing(env, taskId)?.reason, "replan-limit");
  assert.equal(env.slotRequests(), slots + 2);
  await conductor.tick();
  assert.equal(store.v2Task(taskId)?.holdReason, "replan-limit");
  assert.equal(calls, 4);
  assert.equal(plannerCalls, 2);
  const state = store.knownV2Task(taskId)!;
  store.transitionV2Task(taskId, state.revision, {
    stage: "done",
    reason: "merged",
    holdReason: null,
    baseMainCommit: base,
    candidateCommit: candidate,
    candidateDigest: digest,
  });
  assert.equal(
    store.workflowRead((db) => consecutiveDiagnosisReplans(db, env.goalId)),
    0,
  );
});

for (const [code, reason] of [
  ["actor-failed", "repeat-replacement-class"],
  ["no-changes", "recommended-replan"],
] as const) {
  test(`Replacement diagnosis of the same class with ${code} routes by its cause`, async () => {
    using env = fixture({
      investigator: {
        async investigate() {
          return diagnose("replan");
        },
        goalPlanner: replacementPlanner(),
      },
    });
    markPlannerTask(env);
    const conductor = env.conductor();
    holdForDiagnosis(env, "actor-failed", env.taskId, {
      stage: "ai-review",
      baseMainCommit: base,
      candidateCommit: candidate,
      candidateDigest: digest,
    });
    await conductor.tick();
    await conductor.tick();
    const replacement = env.store
      .listTasks(env.goalId)
      .find(({ id }) => id !== env.taskId)!;
    holdForDiagnosis(env, code, replacement.id, {
      stage: "ai-review",
      baseMainCommit: base,
      candidateCommit: "f".repeat(40),
      candidateDigest: "a".repeat(64),
    });
    await conductor.tick();
    assert.equal(
      env.store.v2Task(replacement.id)?.holdReason,
      code === "actor-failed" ? "investigator-human" : "investigator-replan",
    );
    assert.equal(routing(env, replacement.id)?.reason, reason);
  });
}

for (const plannerEnabled of [true, false]) {
  test(`A pending replan is handled with the Investigator disabled (Planner enabled=${plannerEnabled})`, async () => {
    using env = fixture();
    const goalPlanner = replacementPlanner();
    markPlannerTask(env);
    holdForDiagnosis(env);
    await env
      .conductor(env.store, {
        async investigate() {
          return diagnose("replan");
        },
        goalPlanner,
      })
      .tick();
    assert.equal(env.stage().holdReason, "investigator-replan");
    using reopened = openTestStore(env.filename);
    const restarted = env.conductor(
      reopened.store,
      plannerEnabled ? { goalPlanner } : undefined,
    );
    assert.equal(await restarted.tick(), true);
    if (plannerEnabled) {
      assert.equal(env.stage().stage, "withdrawn");
      assert.equal(env.store.listTasks(env.goalId).length, 2);
    } else {
      assert.equal(env.stage().holdReason, "investigator-human");
      assert.equal(routing(env)?.reason, "replacement-requires-human");
      assert.equal(env.store.listTasks(env.goalId).length, 1);
    }
  });
}

for (const stage of ["human-review", "merge-queue"] as const) {
  test(`Replan refuses to replace a Planner Task at ${stage}`, async () => {
    let plannerCalls = 0;
    using env = fixture({
      investigator: {
        investigate: async () => diagnose("replan"),
        goalPlanner: {
          ...replacementPlanner(),
          async run() {
            plannerCalls++;
            return assert.fail("Planner must not run");
          },
        },
      },
    });
    markPlannerTask(env);
    holdForDiagnosis(env, "actor-failed", env.taskId, {
      stage,
      baseMainCommit: base,
      candidateCommit: candidate,
      candidateDigest: digest,
      prNumber: null,
    });
    const conductor = env.conductor();
    await conductor.tick();
    assert.deepEqual(routing(env), {
      action: "human",
      reason: "replacement-requires-human",
    });
    assert.partialDeepStrictEqual(env.stage(), {
      stage,
      holdReason: "investigator-human",
    });
    assert.equal(await conductor.tick(), false);
    assert.equal(plannerCalls, 0);
    assert.equal(env.store.listTasks(env.goalId).length, 1);
  });
}

test("Replan refuses a human-registered Task before asking Planner", async () => {
  using env = fixture({
    investigator: {
      async investigate() {
        return diagnose("replan");
      },
      goalPlanner: replacementPlanner(),
    },
  });
  const original = env.store.getTask(env.taskId)!;
  const proposal = env.store.proposeTask(
    { ...original.content, title: "Human Task" },
    { kind: "operator" },
  );
  assert.equal(proposal.status, "registered");
  const { taskId } = proposal;
  holdForDiagnosis(env, "actor-failed", taskId);
  await env.conductor().tick();
  assert.equal(env.store.v2Task(taskId)?.holdReason, "investigator-human");
  assert.equal(routing(env, taskId)?.reason, "replacement-requires-human");
});

test("Planner can register a replacement outside Goal paths and its matching diff needs human review", async () => {
  using repo = checkRepository();
  const path = "docs/example.md";
  using env = fixture({
    paths: ["guide/"],
    changes: [{ path, newMode: "100644" }],
    candidatePin: repo.candidatePin,
    investigator: {
      async investigate() {
        return diagnose("replan");
      },
      goalPlanner: replacementPlanner([path]),
    },
  });
  env.store.configureHumanReview(goalHumanReviewReader(env.root, () => [path]));
  markPlannerTask(env);
  holdForDiagnosis(env);
  const conductor = env.conductor();
  await conductor.tick();
  await conductor.tick();
  assert.equal(env.stage().stage, "withdrawn");
  const replacement = env.store
    .listTasks(env.goalId)
    .find(({ id }) => id !== env.taskId);
  assert.ok(replacement);
  assert.deepEqual(replacement.content.paths, [path]);
  assert.equal(
    env.store.getProposal(replacement.proposalId)?.status,
    "registered",
  );
  for (let i = 0; i < 4; i++) await conductor.tick();
  const reviewed = env.store.knownV2Task(replacement.id)!;
  assert.equal(reviewed.stage, "human-review");
  const tier = await env.store.evaluateV2ReviewTier(
    reviewed,
    repo.gitDir,
    env.store.v2MergeVersions(reviewed),
    env.store.workflowRead((db) => env.store.v2ReviewRun(db, reviewed)),
  );
  assert.equal(tier.tier, "human");
  assert.ok(tier.reasons.includes("human-review-paths"));
  assert.deepEqual(tier.paths, [path]);
});

test("Investigator launch audit failure prevents the actor call", async () => {
  let calls = 0;
  using env = fixture({
    investigator: {
      async investigate() {
        calls++;
        return diagnose("human");
      },
    },
  });
  holdForDiagnosis(env);
  env.store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER fail_investigator_intent BEFORE INSERT ON events
    WHEN NEW.kind = 'task.investigator-started'
    BEGIN SELECT RAISE(ABORT, 'test audit unavailable'); END
  `),
  );
  await assert.rejects(env.conductor().tick(), { code: "write-failed" });
  assert.equal(calls, 0);
  assert.equal(
    env.store.workflowRead((db) => v2RecoverySnapshot(db, env.taskId)),
    null,
  );
});

test("Investigator retries Check in place with the same candidate and a new journal", async () => {
  using env = fixture({
    investigator: {
      async investigate(input) {
        assert.match(JSON.stringify(input.trace), /execution.finished/);
        return diagnose("retry-stage", "flaky");
      },
    },
  });
  const conductor = env.conductor();
  await conductor.tick();
  await conductor.tick();
  assert.equal(env.stage().stage, "check");
  const held = holdForDiagnosis(env, "verification-infrastructure");
  await conductor.tick();
  assert.equal(env.stage().holdReason, null);
  assert.equal(env.stage().journalAttempt, held.journalAttempt + 1);
  assert.equal(env.stage().candidateCommit, held.candidateCommit);
  const source = { store: env.store, target: "fixture" };
  assert.equal(operatorNow(source).repairs[0]?.status, "repairing");
  await conductor.tick();
  assert.equal(env.stage().stage, "ai-review");
  assert.equal(operatorNow(source).repairs[0]?.status, "fixed");
  assert.equal(env.calls.filter((call) => call === "worker").length, 1);
  assert.equal(env.calls.filter((call) => call === "verify").length, 1);
});

test("The host retries Check infrastructure before the Investigator attaches at the limit", async () => {
  let calls = 0;
  using env = fixture({
    check: "infra",
    investigator: {
      investigate: async (input) => {
        calls++;
        assert.match(JSON.stringify(input.trace), /stage-retry-limit/);
        return diagnose("human", "infrastructure");
      },
    },
  });
  const conductor = env.conductor();
  for (let i = 0; i < 5; i++) await conductor.tick();
  assert.equal(env.calls.filter((call) => call === "verify").length, 3);
  assert.equal(env.stage().holdReason, "stage-retry-limit");
  assert.equal(calls, 0);
  assert.deepEqual(
    savedRecoveryAttempts(env.store, env.taskId)?.map(({ kind }) => kind),
    ["infrastructure-retry", "infrastructure-retry"],
  );
  await conductor.tick();
  assert.equal(calls, 1);
  assert.equal(env.stage().holdReason, "stage-retry-limit");
  const now = operatorNow({ store: env.store, target: "fixture" });
  assert.equal(now.yourTurn.count, 1);
  assert.partialDeepStrictEqual(
    now.goals.entries
      .flatMap(({ tasks }) => tasks)
      .find(({ id }) => id === env.taskId),
    { state: "human", note: "段階の再試行上限に達した" },
  );
});

test("A successful host retry of Check infrastructure needs no Investigator turn", async () => {
  const options: Options = {
    check: "infra",
    investigator: {
      investigate: async () => assert.fail("unexpected investigation"),
    },
  };
  using env = fixture(options);
  const conductor = env.conductor();
  for (let i = 0; i < 3; i++) await conductor.tick();
  assert.equal(env.stage().holdReason, null);
  assert.equal(env.stage().stage, "check");
  options.check = "pass";
  await conductor.tick();
  assert.equal(env.stage().stage, "ai-review");
  assert.equal(env.calls.filter((call) => call === "verify").length, 2);
});

test("Without an Investigator host-classified failures retain their operator cards", async () => {
  using env = fixture();
  const source = { store: env.store, target: "fixture" };
  const conductor = env.conductor();
  for (const hold of [
    "env-missing",
    "check-command-not-found",
    "verification-infrastructure",
  ]) {
    const state = holdForDiagnosis(env, hold);
    assert.equal(await conductor.tick(), false);
    assert.deepEqual(env.stage(), state);
    assert.ok(
      projectOperatorInbox(source).some(
        ({ kind, subject, weight }) =>
          kind === "task-v2-held" &&
          subject.taskId === env.taskId &&
          weight === "action",
      ),
    );
    const now = operatorNow(source);
    assert.equal(now.yourTurn.count, 1);
    assert.equal(now.repairCount, 0);
    assert.equal(now.repairBanner, null);
  }
});

test("An interrupted repair returns its original hold to the operator if Investigator is disabled", async () => {
  using env = fixture();
  const original = holdForDiagnosis(env, "env-missing");
  await assert.rejects(
    env
      .conductor(env.store, {
        investigate: async () => {
          throw new HostAuditError("fixture");
        },
      })
      .tick(),
    HostAuditError,
  );
  const source = { store: env.store, target: "fixture" };
  assert.equal(operatorNow(source).yourTurn.count, 0);
  await env.conductor().tick();
  assert.deepEqual(env.stage(), original);
  assert.equal(operatorNow(source).yourTurn.count, 1);
  assert.equal(operatorNow(source).repairBanner, null);
});

for (const action of ["executor-fix", "replan"] as const) {
  test(`A task-content diagnosis takes the existing ${action} path after a host trigger`, async () => {
    using env = fixture({
      investigator: {
        investigate: async (input) => {
          assert.equal(input.repair, "environment");
          return diagnose(action, "task-content");
        },
        goalPlanner: replacementPlanner(),
      },
    });
    markPlannerTask(env);
    const conductor = env.conductor();
    await conductor.tick();
    const held = holdForDiagnosis(env, "env-missing");
    await conductor.tick();
    assert.equal(routing(env)?.action, action);
    if (action === "executor-fix") {
      assert.equal(env.stage().holdReason, null);
      assert.equal(env.stage().roundTrips, held.roundTrips + 1);
      assert.equal(env.stage().workSessionId, held.workSessionId);
      await conductor.tick();
      assert.match(env.feedback[0] ?? "", /"type":"diagnosis"/);
    } else {
      assert.equal(env.stage().holdReason, "investigator-replan");
      await conductor.tick();
      assert.equal(env.stage().stage, "withdrawn");
      assert.equal(env.store.listTasks(env.goalId).length, 2);
    }
  });
}

for (const [hold, cause] of [
  ["env-missing", "environment"],
  ["verification-infrastructure", "infrastructure"],
  ["flaky", "flaky"],
] as const) {
  test(`Repair investigates ${cause} and shows declined recovery in the banner and inbox`, async () => {
    let calls = 0;
    using env = fixture({
      investigator: {
        async investigate(input) {
          calls++;
          assert.equal(input.repair, cause);
          assert.equal(operatorNow(source).repairs[0]?.status, "investigating");
          assert.equal(holdItem(), undefined);
          return diagnose("human", cause);
        },
      },
    });
    const source = { store: env.store, target: "fixture" };
    const holdItem = () =>
      projectOperatorInbox(source).find(
        ({ kind, subject }) =>
          kind === "task-v2-held" && subject.taskId === env.taskId,
      );
    holdForDiagnosis(env, hold);
    const conductor = env.conductor();
    await Promise.all([conductor.tick(), conductor.tick()]);
    assert.equal(calls, 1);
    assert.equal(env.stage().holdReason, "repair-failed");
    const now = operatorNow(source);
    assert.equal(now.repairCount, 1);
    assert.equal(now.repairs[0]?.status, "failed");
    assert.deepEqual(now.repairBanner?.failures, [
      { reason: "recommended-human", count: 1 },
    ]);
    assert.equal(now.yourTurn.count, 0);
    assert.equal(
      env.store.v2TaskOperatorView(env.taskId)?.wait?.nextAutomatic,
      null,
    );
    assert.partialDeepStrictEqual(holdItem(), {
      id: `task-v2-held:${env.taskId}:${env.stage().revision}`,
      title: `Task ${env.store.getTask(env.taskId)!.ref} が止まっています（修理を諦めた）`,
      state: "open",
      weight: "action",
    });
    assert.equal(await conductor.tick(), false);
  });
}

test("Repair rejects file edits, replan and other actions outside the host list", async () => {
  for (const proposed of [
    diagnose("executor-fix", "environment"),
    diagnose("replan", "infrastructure"),
    { ...diagnose("retry-stage", "flaky"), recommended: "allow-network" },
  ]) {
    using env = fixture({
      investigator: {
        investigate: async () => proposed,
        goalPlanner: replacementPlanner(),
      },
    });
    markPlannerTask(env);
    const held = holdForDiagnosis(env, "env-missing");
    await env.conductor().tick();
    assert.equal(env.stage().holdReason, "repair-failed");
    assert.equal(env.stage().journalAttempt, held.journalAttempt);
    assert.equal(env.store.listTasks(env.goalId).length, 1);
    assert.ok(
      !env.store
        .listEvents({ subjectId: env.taskId, limit: 30 })
        .some(
          ({ kind, data }) =>
            kind === "task.repair-state" &&
            (data as { status: string }).status === "repairing",
        ),
    );
  }
});

test("Repair never schedules a retry without its audit record", async () => {
  using env = fixture({
    investigator: {
      investigate: async () => diagnose("retry-stage", "environment"),
    },
  });
  const held = holdForDiagnosis(env, "env-missing");
  env.store.workflowWrite((db) =>
    db.exec(`
    CREATE TRIGGER fail_repair_retry BEFORE INSERT ON events
    WHEN NEW.kind = 'task.repair-state' AND json_extract(NEW.data, '$.status') = 'repairing'
    BEGIN SELECT RAISE(ABORT, 'test audit unavailable'); END
  `),
  );
  await assert.rejects(env.conductor().tick(), { code: "write-failed" });
  assert.deepEqual(env.stage(), held);
  assert.deepEqual(
    savedRecoveryAttempts(env.store, env.taskId)?.map(({ kind }) => kind),
    ["investigator-call"],
  );
});

const addedRepairActions = [
  ["resume-task", "Task の再開", "investigator-resume-task"],
  ["restart-task-vm", "Task の VM の再起動", "investigator-restart-task-vm"],
  ["release-slot", "枠の返却", "investigator-release-slot"],
  [
    "restart-workplace-component",
    "Workplace の再起動",
    "investigator-workplace-restart",
  ],
] as const;

for (const [action, label, transition] of addedRepairActions) {
  test(`Repair rejects extra authority or an unlisted variant of ${action}`, async () => {
    for (const proposed of [
      { ...diagnose(action, "infrastructure"), component: "Monitor" },
      {
        ...diagnose(action, "infrastructure"),
        recommended: `${action}-arbitrary`,
      },
    ]) {
      using env = fixture({
        investigator: {
          investigate: async () => proposed,
          workplaceRepair: {
            available: () => true,
            restart: async () => assert.fail("unlisted repair"),
          },
        },
      });
      const conductor = env.conductor();
      await conductor.tick();
      const held = holdForDiagnosis(env, "env-missing");
      await conductor.tick();
      assert.equal(env.stage().holdReason, "repair-failed");
      assert.equal(env.stage().journalAttempt, held.journalAttempt);
      assert.equal(routing(env)?.reason, "invalid-diagnosis");
      assert.ok(
        !env.store
          .listEvents({ subjectId: env.taskId, limit: 30 })
          .some(({ kind }) => kind === "task.repair-action-authorized"),
      );
    }
  });

  test(`Repair commits ${action} authorization before the effect`, async () => {
    let restarts = 0;
    using env = fixture({
      investigator: {
        investigate: async () => diagnose(action, "infrastructure"),
        workplaceRepair: {
          available: () => true,
          async restart() {
            restarts++;
            assert.equal(env.slotHeld(), false);
            using read = openTestStore(env.filename);
            assert.ok(
              read.store
                .listEvents({ subjectId: env.taskId, limit: 30 })
                .some(({ kind }) => kind === "task.repair-action-authorized"),
            );
            return true;
          },
        },
      },
    });
    const conductor = env.conductor();
    await conductor.tick();
    await conductor.tick();
    const held = holdForDiagnosis(env, "verification-infrastructure");
    const oldJournal = env.journal(held.journalAttempt).slice();
    env.store.workflowWrite((db) =>
      db.exec(`
        CREATE TEMP TRIGGER refuse_repair_intent BEFORE INSERT ON events
        WHEN NEW.kind = 'task.repair-action-authorized'
        BEGIN SELECT RAISE(ABORT, 'authorization audit fault'); END
      `),
    );
    await assert.rejects(conductor.tick(), { code: "write-failed" });
    assert.equal(restarts, 0);
    assert.deepEqual(env.stage(), held);
    using recovered = openTestStore(env.filename);
    await recovered.store.recoverConductorExecutions(
      async (pid) => pid === process.pid,
    );
    const restarted = env.conductor(recovered.store);
    // The model turn whose authorization failed is reconciled without replay.
    await restarted.tick();
    recovered.store.transitionV2Task(env.taskId, env.stage().revision, {
      stage: held.stage,
      reason: "verification-infrastructure",
      holdReason: "verification-infrastructure",
    });
    await restarted.tick();
    const events = env.store.listEvents({ subjectId: env.taskId, limit: 50 });
    const authorized = events.findIndex(
      ({ kind }) => kind === "task.repair-action-authorized",
    );
    const applied = events.findIndex(
      ({ kind, data }) =>
        kind === "task.stage-changed" &&
        (data as { reason: string }).reason === transition,
    );
    assert.ok(applied >= 0 && authorized > applied);
    assert.partialDeepStrictEqual(events[authorized]?.data, {
      action,
      attempt: held.journalAttempt,
    });
    const resumed = env.stage();
    assert.equal(
      resumed.journalAttempt,
      held.journalAttempt + Number(action === "restart-task-vm"),
    );
    assert.equal(resumed.workSessionId, held.workSessionId);
    assert.equal(resumed.branch, held.branch);
    assert.equal(resumed.candidateCommit, held.candidateCommit);
    assert.deepEqual(env.journal(held.journalAttempt), oldJournal);
    assert.equal(restarts, Number(action === "restart-workplace-component"));
    if (action !== "restart-workplace-component") {
      assert.equal(resumed.holdReason, null);
      await restarted.tick();
      assert.equal(env.stage().stage, "ai-review");
    }
    assert.equal(
      operatorNow({ store: env.store, target: "fixture" }).repairs[0]?.status,
      "fixed",
    );
  });

  test(`Repair stops repeated failures of ${action} and reads the banner after reopening`, async () => {
    let proposals = 0;
    let restarts = 0;
    const options: Options = {
      investigator: {
        async investigate() {
          proposals++;
          return diagnose(action, "infrastructure");
        },
        workplaceRepair: {
          available: () => true,
          async restart() {
            restarts++;
            return false;
          },
        },
      },
    };
    using env = fixture(options);
    const conductor = env.conductor();
    await conductor.tick();
    holdForDiagnosis(env, "env-missing");
    for (let i = 0; i < 2; i++) {
      await conductor.tick();
      if (action !== "restart-workplace-component") {
        if (action === "release-slot") {
          options.noSlot = true;
          await conductor.tick();
          assert.equal(conductor.hasWaitingVm, true);
          options.noSlot = false;
        }
        holdForDiagnosis(env, "env-missing");
        if (action === "release-slot") {
          // The new hold invalidates the parked stage before the next diagnosis.
          await conductor.tick();
          assert.equal(conductor.hasWaitingVm, false);
        }
      }
      if (i === 0)
        assert.equal(
          operatorNow({ store: env.store, target: "fixture" }).repairBanner,
          null,
        );
      if (action === "restart-workplace-component")
        assert.equal(
          env.stage().holdReason,
          i === 0 ? "env-missing" : "repair-failed",
        );
    }
    using read = openTestStore(env.filename);
    const reopened = env.conductor(read.store);
    await reopened.tick();
    assert.equal(env.stage().holdReason, "repair-failed");
    assert.equal(await reopened.tick(), false);
    assert.equal(proposals, 2);
    assert.equal(restarts, action === "restart-workplace-component" ? 2 : 0);
    const banner = operatorNow({
      store: read.store,
      target: "fixture",
    }).repairBanner;
    assert.equal(banner?.message, `修理役が直せない · ${label}に失敗 ×2`);
    assert.deepEqual(banner?.actionFailures, [{ action, label, count: 2 }]);
  });
}

test("Returning a Goal slot lets an older waiting Task run before the released Task", async () => {
  using env = fixture({
    investigator: {
      investigate: async () => diagnose("release-slot", "infrastructure"),
    },
  });
  const conductor = env.conductor();
  await conductor.tick();
  const second = secondInvestigatorTask(env);
  const held = holdForDiagnosis(env, "env-missing");
  assert.equal(env.store.nextStartableV2Task(), null);
  await conductor.tick();
  assert.equal(env.store.nextStartableV2Task()?.taskId, second);
  await conductor.tick();
  assert.equal(env.store.v2Task(second)?.stage, "implement");
  const sibling = env.store.knownV2Task(second)!;
  env.store.transitionV2Task(second, sibling.revision, {
    stage: "done",
    reason: "fixture-done",
    candidateCommit: candidate,
  });
  assert.equal(env.store.nextStartableV2Task()?.taskId, env.taskId);
  assert.equal(env.stage().baseMainCommit, held.baseMainCommit);
  assert.equal(env.stage().journalAttempt, held.journalAttempt);
  await conductor.tick();
  assert.equal(env.stage().stage, "check");
});

test("Repair leaves a same-attempt resume with unfinished journal work held", async () => {
  using env = fixture({
    investigator: {
      investigate: async () => diagnose("resume-task", "infrastructure"),
    },
  });
  const conductor = env.conductor();
  await conductor.tick();
  const held = holdForDiagnosis(env, "env-missing");
  env
    .journal(held.journalAttempt)
    .push({ kind: "requested", base, target: "fixture", at });
  await conductor.tick();
  assert.equal(routing(env)?.reason, "repair-action-rejected");
  assert.equal(env.stage().holdReason, "repair-failed");
  assert.equal(env.stage().journalAttempt, held.journalAttempt);
});

test("Workplace restart uses one limit across Tasks", async () => {
  let restarts = 0;
  using env = fixture({
    investigator: {
      investigate: async () =>
        diagnose("restart-workplace-component", "infrastructure"),
      workplaceRepair: {
        available: () => true,
        async restart() {
          restarts++;
          return false;
        },
      },
    },
  });
  const conductor = env.conductor();
  holdForDiagnosis(env, "env-missing");
  await conductor.tick();
  await conductor.tick();
  const sibling = secondInvestigatorTask(env);
  holdForDiagnosis(env, "host-error", sibling);
  await conductor.tick();
  assert.equal(restarts, 2);
  assert.equal(routing(env, sibling)?.reason, "repair-action-limit");
  assert.equal(
    operatorNow({ store: env.store, target: "fixture" }).repairBanner?.message,
    "修理役が直せない · Workplace の再起動に失敗 ×2",
  );
});

test("Workplace reconciles a ready Concierge after losing the repair outcome write", async () => {
  let restarts = 0;
  using env = fixture({
    investigator: {
      investigate: async () =>
        diagnose("restart-workplace-component", "infrastructure"),
      workplaceRepair: {
        available: () => true,
        async restart(executionId) {
          restarts++;
          env.store.workflowWrite((_db, audit) =>
            audit.append("concierge.on-demand-ready", "project", "project", {
              repairExecutionId: executionId,
            }),
          );
          return true;
        },
      },
    },
  });
  holdForDiagnosis(env, "env-missing");
  env.store.workflowWrite((db) =>
    db.exec(`
      CREATE TEMP TRIGGER refuse_repair_outcome BEFORE INSERT ON events
      WHEN NEW.kind = 'task.repair-action-finished'
      BEGIN SELECT RAISE(ABORT, 'outcome audit fault'); END
    `),
  );
  await assert.rejects(env.conductor().tick(), { code: "write-failed" });
  using recovered = openTestStore(env.filename);
  assert.equal(await env.conductor(recovered.store).tick(), true);
  assert.equal(restarts, 1);
  const now = operatorNow({ store: recovered.store, target: "fixture" });
  assert.equal(now.repairs[0]?.status, "fixed");
  assert.equal(now.repairBanner, null);
});

for (const superseded of [false, true]) {
  test(`Workplace repair rejects a malformed stage record and leaves another Task writable (superseded=${superseded})`, async () => {
    let saved: ReturnType<typeof env.stage> | undefined;
    using env = fixture({
      investigator: {
        investigate: async () =>
          diagnose("restart-workplace-component", "infrastructure"),
        workplaceRepair: {
          available: () => true,
          async restart() {
            if (superseded)
              env.store.workflowWrite((db, audit) => {
                const repair = latestRepair(db, env.taskId);
                assert.equal(repair?.status, "repairing");
                recordRepair(audit, env.stage(), repair.cause, {
                  status: "failed",
                  reason: "repair-superseded",
                });
              });
            corruptStageCollisions(env.store, env.taskId);
            saved = env.stage();
            return true;
          },
        },
      },
    });
    holdForDiagnosis(env, "env-missing");

    await env.conductor().tick();

    assert.ok(saved);
    assert.deepEqual(env.stage(), saved);
    const events = env.store.listEvents({ subjectId: env.taskId, limit: 30 });
    assert.ok(
      !events.some(({ kind }) => kind === "task.repair-action-finished"),
    );
    assert.partialDeepStrictEqual(
      events.find(({ kind }) => kind === "task.hold-command-rejected")?.data,
      { request: { actor: "host", route: "stage-record" } },
    );
    const sibling = secondInvestigatorTask(env);
    holdForDiagnosis(env, "host-error", sibling);
    assert.equal(env.store.v2Task(sibling)?.holdReason, "host-error");
  });
}

test("Repair records a local ab Task draft and never registers it", async () => {
  const draft = {
    title: "Open the verification environment",
    objective: "Keep the host audit intact when a cache is unavailable",
    acceptance: ["Record the cache error's cause"],
    trustBoundary: "touches",
  };
  using env = fixture({
    investigator: {
      investigate: async () => ({
        ...diagnose("human", "ab-code"),
        repairDraft: draft,
      }),
    },
  });
  holdForDiagnosis(env);
  await env.conductor().tick();
  const now = operatorNow({ store: env.store, target: "fixture" });
  assert.ok(
    now.repairs.some((row) => row.status === "failed" && row.draftRecorded),
  );
  assert.ok(!JSON.stringify(now).includes(draft.objective));
  assert.equal(env.store.listTasks(env.goalId).length, 1);
  const failed = env.store
    .listEvents({ subjectId: env.taskId, limit: 20 })
    .find(
      ({ kind, data }) =>
        kind === "task.repair-state" &&
        (data as { status: string }).status === "failed",
    );
  assert.ok(failed);
  assert.deepEqual((failed.data as { draft: unknown }).draft, {
    ...draft,
    suggestedIntegration: "pr-only",
  });
  holdForDiagnosis(env, "stage-retry-limit");
  await env.conductor().tick();
  const limited = operatorNow({ store: env.store, target: "fixture" });
  const repair = limited.repairs[0];
  assert.ok(repair?.status === "failed" && repair.draftRecorded);
  assert.equal(repair.reason, "stage-retry-limit");
  assert.equal(env.stage().holdReason, "stage-retry-limit");
  assert.equal(limited.yourTurn.count, 1);
  assert.equal(limited.repairBanner, null);
});

test("Workplace update keeps the same repair draft after a repeat hold", async () => {
  const title = "Keep the host audit intact";
  let diagnoses = 0;
  using env = fixture({
    investigator: {
      async investigate() {
        diagnoses++;
        return {
          ...diagnose("human", "ab-code"),
          repairDraft: {
            title,
            objective: "Handle an unavailable cache",
            acceptance: ["Record the cache error's cause"],
            trustBoundary: "touches",
          },
        };
      },
    },
  });
  const { store, taskId } = env;
  const conductor = env.conductor();
  holdForDiagnosis(env);
  await conductor.tick();
  const firstHold = env.stage();
  assert.equal(firstHold.holdReason, "repair-failed");
  const draft = OrchestratorStore.readRepairDrafts(env.filename, {
    limit: 1,
  })[0];
  assert.ok(draft && !("withheld" in draft));
  assert.equal(draft.draft.title, title);
  assert.deepEqual(store.workplaceUpdateResumable()[0]?.repairDraft, draft);

  store.resumeV2Task(taskId, firstHold.revision, "cli");
  holdForDiagnosis(env);
  await conductor.tick();
  const repeatHold = env.stage();
  assert.equal(repeatHold.holdReason, "investigator-human");
  assert.equal(routing(env)?.reason, "repeat-hold");
  assert.equal(diagnoses, 1);
  assert.deepEqual(store.workplaceUpdateResumable()[0]?.repairDraft, draft);

  store.resumeV2Task(taskId, repeatHold.revision, "cli");
  holdForDiagnosis(env, "secret-test-required");
  const unrelated = store.workplaceUpdateResumable()[0];
  assert.equal(unrelated?.holdCode, "secret-test-required");
  assert.equal(unrelated.repairDraft, undefined);
});

test("Repair allows repeated failures up to a durable per-Task limit", async () => {
  let calls = 0;
  using env = fixture({
    investigator: {
      investigate: async () => {
        calls++;
        return diagnose("retry-stage", "infrastructure");
      },
    },
  });
  const conductor = env.conductor();
  for (let attempt = 0; attempt < 4; attempt++) {
    holdForDiagnosis(env, "actor-failed");
    await conductor.tick();
    assert.equal(env.stage().holdReason, null);
  }
  holdForDiagnosis(env, "actor-failed");
  await env.conductor().tick();
  assert.equal(calls, 4);
  assert.equal(env.stage().holdReason, "repair-failed");
  assert.deepEqual(
    operatorNow({ store: env.store, target: "fixture" }).repairBanner?.failures,
    [{ reason: "repair-attempt-limit", count: 1 }],
  );
});

test("Repair enforces the retry-stage action limit independently of the Task limit", async () => {
  for (const attempts of [3, 4]) {
    using env = fixture({
      investigator: {
        investigate: async () => diagnose("retry-stage", "infrastructure"),
      },
    });
    const state = holdForDiagnosis(env);
    env.store.workflowWrite((_db, audit) => {
      for (let attempt = 0; attempt < attempts; attempt++) {
        audit.append("task.repair-action-authorized", "task", state.taskId, {
          revision: state.revision - 1,
          action: "retry-stage",
          executionId: `prior-retry-${attempt}`,
        });
      }
    });
    await env.conductor().tick();
    assert.equal(
      routing(env)?.reason,
      attempts === 3 ? "recommended-retry-stage" : "repair-action-limit",
    );
    assert.equal(
      env.stage().holdReason,
      attempts === 3 ? null : "repair-failed",
    );
  }
});

test("Conductor repairs a recorded stall and counts its Task only once", async () => {
  let clock = Date.now();
  let calls = 0;
  using env = fixture({
    clock: () => clock,
    investigator: {
      investigate: async (input) => {
        calls++;
        assert.equal(input.repair, "stalled");
        assert.equal(
          operatorNow({ store: env.store, target: "fixture" }).repairCount,
          1,
        );
        return diagnose("retry-stage", "infrastructure");
      },
    },
  });
  const conductor = env.conductor();
  const initial = env.stage();
  assert.ok(env.store.beginV2Stage(env.taskId, initial.revision));
  clock += 31 * 60_000;
  env.store.observeTaskStalls({}, () => clock);
  await conductor.tick();
  assert.equal(env.stage().holdReason, "stalled");
  await conductor.tick();
  assert.equal(env.stage().holdReason, null);
  assert.equal(calls, 1);
  await conductor.tick();
  assert.equal(env.stage().stage, "implement");
  assert.equal(
    operatorNow({ store: env.store, target: "fixture" }).repairs[0]?.status,
    "fixed",
  );
});

for (const [label, data, kind = "task.stall-detected"] of [
  ["broken JSON", "{"],
  ["null", "null"],
  ["missing fields", '{"stage":"plan"}'],
  ["wrong types", '{"stage":17,"lastProgressAt":false,"thresholdMs":"1000"}'],
  [
    "invalid timestamp",
    '{"stage":"plan","lastProgressAt":"broken","thresholdMs":1000}',
  ],
  ["broken JSON in a clear event", "{", "task.stall-cleared"],
] as const) {
  test(`a Task's stall record with ${label} does not block another Task`, async () => {
    let now = Date.now();
    let investigations = 0;
    using f = fixture({
      clock: () => now,
      goalConcurrency: 2,
      investigator: {
        investigate: async (input) => {
          assert.equal(input.repair, "stalled");
          investigations++;
          return diagnose("retry-stage", "infrastructure");
        },
      },
    });
    const corruptTask = registerFixtureTask(
      f,
      f.goalId,
      "Damaged stall record",
    );
    assert.ok(f.store.beginV2Stage(f.taskId, f.stage().revision));
    const startedAt = f.store.workflowRead(
      (db) =>
        db
          .query<{ at: string }>(
            "SELECT at FROM events WHERE kind = 'task.stage-started' AND subject_id = ?",
          )
          .get(f.taskId)!.at,
    );
    const corruptEvent = "corrupt-stall-event";
    f.store.workflowWrite((db) => {
      db.exec("PRAGMA ignore_check_constraints = ON");
      try {
        db.query(
          `INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
          VALUES (?, ?, ?, 'task', ?, ?)`,
        ).run(corruptEvent, startedAt, kind, corruptTask, data);
      } finally {
        db.exec("PRAGMA ignore_check_constraints = OFF");
      }
    });
    now = Date.parse(startedAt) + 30 * 60_000 + 1;
    const detection = [
      "task.stall-detected",
      "task",
      f.taskId,
      { stage: "plan", lastProgressAt: startedAt, thresholdMs: 30 * 60_000 },
    ];
    const rejection = { eventId: corruptEvent, kind };
    f.store.workflowRead((db) => {
      assert.equal(readStalls(db).tasks.has(corruptTask), false);
      assert.equal(taskStageStalled(db, corruptTask, "plan"), false);
      assert.deepEqual(
        planStallEvents(db, {}, now, () => false),
        [["stall.record-rejected", "task", corruptTask, rejection], detection],
      );
    });
    const source = { store: f.store, target: "fixture" };
    assert.equal(operatorNow(source, undefined, now).repairCount, 0);
    const rejections = () =>
      f.store.workflowRead((db) =>
        db
          .query<{ data: string }>(
            "SELECT data FROM events WHERE kind = 'stall.record-rejected' AND subject_id = ?",
          )
          .all(corruptTask)
          .map(({ data }) => JSON.parse(data)),
      );
    const conductor = f.conductor();
    f.store.observeTaskStalls({}, () => now);
    assert.deepEqual(rejections(), [rejection]);
    assert.equal(operatorNow(source, undefined, now).repairCount, 1);
    assert.equal(await conductor.tick(), true);
    assert.equal(f.stage().holdReason, "stalled");

    f.store.observeTaskStalls({}, () => now + 1);
    assert.equal(await conductor.tick(), true);
    assert.equal(investigations, 1);
    assert.equal(f.stage().holdReason, null);
    assert.deepEqual(rejections(), [rejection]);
    assert.deepEqual(
      f.store
        .listEvents({ subjectId: f.taskId, limit: 30 })
        .filter(({ kind }) => kind === "task.stall-detected")
        .map(({ data }) => data),
      [detection[3]],
    );
  });
}

test("Conductor sends a stall with an invalid admission time to Investigator", async () => {
  const now = Date.now();
  let investigated = false;
  using f = fixture({
    clock: () => now,
    investigator: {
      investigate: async (input) => {
        assert.equal(input.repair, "stalled");
        investigated = true;
        return diagnose("retry-stage", "infrastructure");
      },
    },
  });
  const { revision, stage } = f.stage();
  f.store.workflowWrite((db) =>
    db
      .query(
        `INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
      VALUES ('invalid-admission', '', 'task.stage-started', 'task', ?, ?)`,
      )
      .run(f.taskId, JSON.stringify({ revision, stage })),
  );
  f.store.observeTaskStalls({}, () => now);
  const conductor = f.conductor();
  assert.equal(await conductor.tick(), true);
  assert.equal(f.stage().holdReason, "stalled");
  assert.equal(await conductor.tick(), true);
  assert.equal(investigated, true);
  assert.equal(f.stage().holdReason, null);
});

test("A stall from an older stage revision cannot hold the next run", async () => {
  let clock = Date.now();
  using env = fixture({
    clock: () => clock,
    investigator: { investigate: async () => assert.fail("stale stall") },
  });
  const initial = env.stage();
  assert.ok(env.store.beginV2Stage(env.taskId, initial.revision));
  clock += 31 * 60_000;
  env.store.observeTaskStalls({}, () => clock);
  const source = { store: env.store, target: "fixture" };
  assert.equal(operatorNow(source).repairCount, 1);
  assert.ok(
    env.store.transitionV2Task(env.taskId, initial.revision, {
      stage: "plan",
      holdReason: null,
      reason: "operator-resume",
    }),
  );
  await env.conductor().tick();
  assert.equal(env.stage().stage, "implement");
  assert.equal(operatorNow(source).repairs.length, 0);
});

test("Conductor keeps a Task waiting for a slot out of stall detection", async () => {
  let clock = Date.now();
  const options: Options = {
    clock: () => clock,
    investigator: { investigate: async () => assert.fail("no stalled stage") },
  };
  using env = fixture(options);
  const conductor = env.conductor();
  await conductor.tick();
  assert.equal(env.stage().stage, "implement");
  options.noSlot = true;
  clock += 120 * 60_000;
  env.store.observeTaskStalls({}, () => clock);
  await conductor.tick();
  assert.equal(env.stage().holdReason, null);
  assert.equal(
    operatorNow({ store: env.store, target: "fixture" }).repairCount,
    0,
  );
});

for (const code of ["auth-required", "usage-limit"]) {
  test(`Repair surfaces only the model prerequisite for ${code}`, async () => {
    using env = fixture({
      investigator: {
        investigate: async () => {
          throw new GoalPlannerFailure(code);
        },
      },
    });
    holdForDiagnosis(env, "env-missing");
    await env.conductor().tick();
    assert.equal(env.stage().holdReason, code);
    const source = { store: env.store, target: "fixture" };
    const prerequisite = projectOperatorInbox(source).find(
      ({ kind, subject }) =>
        kind === "task-v2-held" && subject.taskId === env.taskId,
    );
    assert.ok(prerequisite);
    assert.equal(prerequisite.weight, "action");
    assert.equal(prerequisite.state, "open");
    assert.equal(prerequisite.recoveryWait, undefined);
    assert.equal(
      prerequisite.workplaceNext,
      code === "usage-limit"
        ? "使用量が回復したら Task を再開してください。"
        : "モデルにログインして Task を再開してください。",
    );
    const now = operatorNow(source);
    assert.equal(now.yourTurn.count, 1);
    assert.equal(now.repairBanner, null);
  });
}

test("A Planner answer to complete the Goal cannot withdraw the held Task", async () => {
  using env = fixture({
    investigator: {
      async investigate() {
        return diagnose("replan");
      },
      goalPlanner: {
        contains: async () => true,
        async run({ executionId, note }) {
          return {
            invocationId: executionId,
            answer: JSON.stringify({
              readNoteVersion: note.version,
              triggerEventId: executionId,
              decision: {
                kind: "complete",
                evidence: [
                  {
                    criterionId: "criterion-1",
                    refs: [{ kind: "check-run", id: "check" }],
                  },
                ],
              },
            }),
          };
        },
      },
    },
  });
  markPlannerTask(env);
  const conductor = env.conductor();
  holdForDiagnosis(env);
  await conductor.tick();
  await conductor.tick();
  assert.equal(env.stage().holdReason, "investigator-human");
  assert.equal(env.store.getGoal(env.goalId)?.status, "active");
  assert.equal(env.store.getTask(env.taskId)?.status, "registered");
});

test("An outage after Planner answers leaves a replan pending across restart", async () => {
  const planner = replacementPlanner();
  let outage = false;
  const executions: string[] = [];
  using env = fixture({
    recovery: {
      observeHostRecovery: () =>
        outage
          ? { outage: { id: "fixture-outage", observedAtMs: Date.now() } }
          : {},
    },
    investigator: {
      async investigate() {
        return diagnose("replan");
      },
      goalPlanner: {
        ...planner,
        async run(input) {
          executions.push(input.executionId);
          const result = await planner.run(input);
          if (executions.length === 1) outage = true;
          return result;
        },
      },
    },
  });
  markPlannerTask(env);
  holdForDiagnosis(env);
  await env.conductor().tick();
  await env.conductor().tick();
  assert.equal(env.stage().holdReason, "investigator-replan");
  using reopened = openTestStore(env.filename);
  const conductor = env.conductor(reopened.store);
  await conductor.tick();
  assert.equal(executions.length, 1);
  outage = false;
  await conductor.tick();
  assert.equal(reopened.store.v2Task(env.taskId)?.stage, "withdrawn");
  assert.equal(reopened.store.listTasks(env.goalId).length, 2);
  assert.equal(new Set(executions).size, 2);
});

for (const recover of [true, false]) {
  test(`Replan delays its second authorization after a main read failure (recover=${recover})`, async () => {
    let now = Date.parse(at);
    const options: Options = {
      clock: () => now,
      investigator: {
        async investigate() {
          return diagnose("replan");
        },
        goalPlanner: replacementPlanner(),
      },
    };
    using env = fixture(options);
    markPlannerTask(env);
    holdForDiagnosis(env);
    const conductor = env.conductor();
    await conductor.tick();
    options.mainUnavailable = true;
    await conductor.tick();
    assert.equal(env.stage().holdReason, "investigator-replan");
    const authorizations = () =>
      env.store
        .listEvents({ subjectId: env.taskId, limit: 30 })
        .filter(({ kind }) => kind === "task.diagnosis-replan-authorized");
    assert.equal(authorizations().length, 1);
    const slots = env.slotRequests();
    const executionAudit = () =>
      env.store
        .listEvents({ subjectId: env.taskId, limit: 60 })
        .filter(({ kind }) => kind.startsWith("conductor."));
    const beforeRetry = executionAudit();
    options.mainUnavailable = !recover;
    using reopened = openTestStore(env.filename);
    const restarted = env.conductor(reopened.store);
    assert.equal(await restarted.tick(), false);
    now += BASE_RETRY_MS - 1;
    assert.equal(await restarted.tick(), false);
    assert.equal(authorizations().length, 1);
    assert.equal(env.slotRequests(), slots);
    assert.deepEqual(executionAudit(), beforeRetry);
    now += 1;
    assert.equal(await restarted.tick(), true);
    assert.equal(authorizations().length, 2);
    if (!recover) await restarted.tick();
    assert.equal(env.stage().stage, recover ? "withdrawn" : "plan");
    if (!recover) {
      assert.equal(routing(env)?.reason, "replan-retry-limit");
      assert.equal(
        env.store.v2TaskOperatorView(env.taskId)?.originalHoldReason,
        "actor-failed",
      );
    }
  });
}

test("Investigator attaches a diagnosis to a normal Check round-trip limit hold", async () => {
  let calls = 0;
  using env = fixture({
    check: "revise",
    maxRetries: 1,
    investigator: {
      async investigate() {
        calls++;
        return diagnose("executor-fix");
      },
    },
  });
  const conductor = env.conductor();
  for (let tick = 0; tick < 3; tick++) await conductor.tick();
  assert.equal(env.stage().holdReason, "round-trip-limit");
  const revision = env.stage().revision;
  await conductor.tick();
  await conductor.tick();
  assert.equal(calls, 1);
  assert.equal(env.stage().revision, revision);
  assert.equal(routing(env)?.reason, "round-trip-limit");
});

test("Failed withdrawal authorization leaves the original Task and rolls back replacement", async () => {
  using env = fixture({
    investigator: {
      async investigate() {
        return diagnose("replan");
      },
      goalPlanner: replacementPlanner(),
    },
  });
  markPlannerTask(env);
  holdForDiagnosis(env);
  const conductor = env.conductor();
  await conductor.tick();
  const note = env.store.getGoalNote(env.goalId);
  env.store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER fail_diagnosis_withdraw BEFORE INSERT ON events
    WHEN NEW.kind = 'task.diagnosis-withdraw-authorized'
    BEGIN SELECT RAISE(ABORT, 'test audit unavailable'); END
  `),
  );
  await assert.rejects(conductor.tick(), { code: "write-failed" });
  assert.equal(env.stage().holdReason, "investigator-replan");
  assert.equal(env.store.listTasks(env.goalId).length, 1);
  assert.deepEqual(env.store.getGoalNote(env.goalId), note);
});

test("The final Investigator round trip reaches the limit and hands off without rerunning the Executor", async () => {
  let calls = 0;
  using env = fixture({
    maxRetries: 1,
    investigator: {
      async investigate() {
        calls++;
        return diagnose("executor-fix");
      },
    },
  });
  const conductor = env.conductor();
  await conductor.tick();
  holdForDiagnosis(env);
  await conductor.tick();
  assert.equal(env.stage().holdReason, "round-trip-limit");
  assert.equal(env.stage().roundTrips, 1);
  assert.equal(routing(env)?.reason, "round-trip-limit");
  await conductor.tick();
  assert.equal(calls, 1);
  assert.ok(!env.calls.includes("worker"));
});

function pacingFixture(maxWaitMs?: number) {
  const fixture = orchestratorFixture("conductor-pacing-");
  const { store } = fixture;
  store.configureWorkflow("v2");
  const initialized: string[] = [];
  let now = Date.now();
  let vmAvailable = false;
  const newConductor = (currentMain = async () => base) =>
    new WaitingConductor({
      store,
      currentMain,
      clock: () => now,
      pacingMaxWaitMs: maxWaitMs,
      tryVmJobSlot: () => (vmAvailable ? () => {} : undefined),
      canContinue: () => true,
      tasks: {
        readV2VerificationDigest: () => digest,
        async initializeV2(task) {
          initialized.push(task.id);
          return true;
        },
        async openV2() {
          return {
            patchId: async () => assert.fail("unexpected patch"),
            journal: { read: async () => [] },
            flow: {
              worker: async () => {
                throw new ClaudeRunError("auth-required");
              },
              review: async () => assert.fail("unexpected review"),
              reject: async () => assert.fail("unexpected rejection"),
              changes: async () => assert.fail("unexpected candidate"),
            },
          };
        },
      },
    });
  function task(title: string) {
    const budgets = { maxRetries: 1, maxTokens: 500, maxExecutionMs: 1000 };
    const paths = ["docs/"];
    const proposal = store.proposeGoal(
      {
        title,
        description: "",
        acceptance: ["Document changes"],
        scope: {
          actors: ["Executor"],
          profiles: ["base"],
          paths,
          maxTasks: 2,
          budgets,
        },
      },
      { kind: "operator" },
    );
    const { goalId } = store.decide(proposal.id, {
      decision: "approve",
      answerer: { kind: "human" },
      digest: proposal.digest,
    });
    const content = {
      goalId: goalId!,
      title,
      description: "Fixture Task",
      acceptance: ["Document changes"],
      actor: "Executor",
      profile: "base",
      paths,
      budgets,
      dependsOn: [],
    };
    const receipt = store.proposeTask(content, { kind: "host" });
    assert.equal(receipt.status, "registered");
    return {
      taskId: receipt.taskId,
      goalId: goalId!,
      propose(pacing: PacingAnswer, impact = "Docs only") {
        store.workflowWrite((db, audit) => {
          const executionId = randomUUID();
          recordTaskPacingProposal(
            db,
            audit,
            receipt.id,
            goalId!,
            executionId,
            {
              title,
              description: content.description,
              acceptance: content.acceptance,
              predictedPaths: paths,
              pacing,
              impact,
              overlap: "low",
              rationale: "Fixture rationale",
              adoptedHandoffIds: [],
            },
          );
        });
      },
      holdStarted() {
        store.transitionV2Task(
          receipt.taskId,
          store.v2Task(receipt.taskId)!.revision,
          {
            stage: "implement",
            reason: "fixture-hold",
            holdReason: "needs-scope",
            baseMainCommit: base,
          },
        );
      },
      state: () => store.knownV2Task(receipt.taskId)!,
      decisions: () =>
        store.workflowRead((db) =>
          db
            .query<{
              resolved: string;
              rule: string;
              waited_ms: number;
              wait_goal_id: string | null;
              impact: string | null;
              caution: string | null;
              at: string;
            }>("SELECT * FROM pacing_decisions WHERE task_id = ? ORDER BY id")
            .all(receipt.taskId),
        ),
    };
  }
  const conductor = newConductor();
  return {
    ...fixture,
    task,
    conductor,
    newConductor,
    initialized,
    async launch(runtime = conductor) {
      vmAvailable = true;
      try {
        await runtime.tick();
      } finally {
        vmAvailable = false;
      }
    },
    setClock(value: number) {
      now = value;
    },
  };
}

test("pacing logs one wait without starving a later Goal, then starts when its target reaches done", async () => {
  using f = pacingFixture();
  const target = f.task("Started wait target");
  const waiter = f.task("Waiter");
  const later = f.task("Later Goal");
  target.holdStarted();
  waiter.propose({
    kind: "wait",
    goalId: target.goalId,
    taskId: target.taskId,
  });
  await f.conductor.tick();
  assert.deepEqual(f.initialized, [later.taskId]);
  assert.equal(waiter.state().stage, "plan");
  assert.equal(waiter.state().baseMainCommit, null);
  await f.launch();
  assert.equal(later.decisions()[0]?.rule, "no-planner");
  const waitingOnWaiter = f.task("Waiting Tasks are not targets");
  waitingOnWaiter.propose({
    kind: "wait",
    goalId: waiter.goalId,
    taskId: waiter.taskId,
  });
  later.holdStarted();
  await f.conductor.tick();
  await f.launch();
  assert.equal(waitingOnWaiter.decisions()[0]?.rule, "wait-target-idle");
  const [wait] = waiter.decisions();
  assert.equal(waiter.decisions().length, 1);
  assert.equal(wait?.resolved, "wait");
  assert.equal(wait.rule, "accepted");
  assert.equal(wait.wait_goal_id, target.goalId);
  const waitEvent = f.store
    .listEvents({ subjectId: waiter.goalId, limit: 20 })
    .find(({ kind }) => kind === "pacing.resolved");
  assert.partialDeepStrictEqual(waitEvent?.data, {
    taskId: waiter.taskId,
    waitTaskId: target.taskId,
    goalConcurrency: 1,
    goalActive: 1,
  });
  waitingOnWaiter.holdStarted();
  f.store.transitionV2Task(target.taskId, target.state().revision, {
    stage: "done",
    reason: "fixture-done",
    holdReason: null,
    candidateCommit: candidate,
  });
  f.setClock(Date.parse(wait.at) + 30);
  await f.conductor.tick();
  assert.equal(waiter.state().baseMainCommit, base);
  assert.deepEqual(waiter.decisions(), [wait]);
  f.setClock(Date.parse(wait.at) + 55);
  await f.launch();
  const start = waiter.decisions()[1];
  assert.equal(start?.rule, "wait-target-idle");
  assert.equal(start.waited_ms, 55);
});

for (const [label, maxWaitMs, elapsed, expectedRows] of [
  ["configured timeout", 100, 100, 2],
  ["default timeout", undefined, 3_600_000, 2],
  ["immediate timeout", 0, 0, 1],
] as const) {
  test(`pacing starts after the ${label}`, async () => {
    using f = pacingFixture(maxWaitMs);
    const target = f.task("Started wait target");
    const waiter = f.task("Waiter");
    target.holdStarted();
    waiter.propose({
      kind: "wait",
      goalId: target.goalId,
      taskId: target.taskId,
    });
    await f.conductor.tick();
    if (elapsed > 0) {
      assert.equal(waiter.state().baseMainCommit, null);
      const startOfWait = Date.parse(waiter.decisions()[0]!.at);
      f.setClock(startOfWait + elapsed - 1);
      await f.conductor.tick();
      assert.equal(waiter.state().baseMainCommit, null);
      f.setClock(startOfWait + elapsed);
      await f.conductor.tick();
    }
    assert.equal(waiter.state().baseMainCommit, base);
    await f.launch();
    const decisions = waiter.decisions();
    assert.equal(decisions.length, expectedRows);
    assert.equal(decisions.at(-1)?.rule, "wait-timeout");
    assert.equal(decisions.at(-1)?.waited_ms, elapsed);
  });
}

test("a restarted Conductor times out from the original pacing wait", async () => {
  using f = pacingFixture(100);
  const target = f.task("Started wait target");
  const waiter = f.task("Waiter");
  target.holdStarted();
  waiter.propose({
    kind: "wait",
    goalId: target.goalId,
    taskId: target.taskId,
  });
  await f.conductor.tick();
  const [wait] = waiter.decisions();
  assert.equal(wait?.resolved, "wait");
  assert.equal(waiter.state().baseMainCommit, null);

  const restarted = f.newConductor();
  f.setClock(Date.parse(wait.at) + 99);
  await restarted.tick();
  assert.equal(waiter.state().baseMainCommit, null);
  assert.deepEqual(waiter.decisions(), [wait]);

  f.setClock(Date.parse(wait.at) + 101);
  await restarted.tick();
  assert.equal(waiter.state().baseMainCommit, base);
  await f.launch(restarted);
  const decisions = waiter.decisions();
  assert.equal(decisions.length, 2);
  assert.partialDeepStrictEqual(decisions[1], {
    resolved: "start",
    rule: "wait-timeout",
    waited_ms: 101,
  });
});

test("pacing rechecks a newly started wait target before pinning a base", async () => {
  using f = pacingFixture(100);
  const waiter = f.task("Waiter");
  const target = f.task("Unstarted wait target");
  waiter.propose({
    kind: "wait",
    goalId: target.goalId,
    taskId: target.taskId,
  });
  let mainReads = 0;
  const conductor = f.newConductor(async () => {
    mainReads++;
    target.holdStarted();
    return base;
  });

  await conductor.tick();
  assert.equal(mainReads, 1);
  assert.equal(target.state().baseMainCommit, base);
  assert.equal(waiter.state().baseMainCommit, null);
  assert.deepEqual(waiter.decisions(), []);
  assert.deepEqual(f.initialized, []);
});

test("pacing counts from the plan pin when the Executor acquires a VM slot after restart", async (t) => {
  using f = pacingFixture();
  const createdAt = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: createdAt });
  t.after(() => t.mock.timers.reset());
  const task = f.task("Waiting for a VM slot");
  task.propose({ kind: "start" });
  assert.equal(Date.parse(f.store.getTask(task.taskId)!.createdAt), createdAt);
  const pinnedAt = createdAt + 100;
  t.mock.timers.setTime(pinnedAt);
  f.setClock(pinnedAt);
  await f.conductor.tick();
  assert.equal(task.state().stage, "implement");
  assert.deepEqual(task.decisions(), []);
  const pin = f.store
    .listEvents({ subjectId: task.taskId, limit: 20 })
    .find(({ kind }) => kind === "task.verification-pinned");
  assert.equal(pin?.at, new Date(pinnedAt).toISOString());

  f.setClock(pinnedAt + 200);
  await f.conductor.tick();
  assert.deepEqual(task.decisions(), []);
  assert.equal(f.conductor.hasWaitingVm, true);
  await f.conductor.stop();

  f.setClock(pinnedAt + 350);
  await f.launch(f.newConductor());
  assert.equal(task.decisions().length, 1);
  assert.partialDeepStrictEqual(task.decisions()[0], {
    waited_ms: 350,
    resolved: "start",
  });
  const event = f.store
    .listEvents({ subjectId: task.goalId, limit: 20 })
    .find(({ kind }) => kind === "pacing.resolved");
  assert.partialDeepStrictEqual(event?.data, { waitedMs: 350 });
});

for (const scenario of [
  "unknown",
  "self",
  "caution",
  "long-caution",
  "cycle",
] as const) {
  test(`pacing resolves ${scenario} before starting`, async () => {
    using f = pacingFixture();
    const task = f.task("Candidate");
    const other = scenario === "cycle" ? f.task("Unstarted target") : undefined;
    const caution =
      scenario === "long-caution"
        ? "A".repeat(2001)
        : "Check the overlapping docs";
    switch (scenario) {
      case "unknown":
        task.propose({
          kind: "wait",
          goalId: "unknown-goal",
          taskId: "unknown-task",
        });
        break;
      case "self":
        task.propose({
          kind: "wait",
          goalId: task.goalId,
          taskId: task.taskId,
        });
        break;
      case "caution":
      case "long-caution":
        task.propose(
          { kind: "start-with-caution", note: caution },
          "B".repeat(2001),
        );
        break;
      case "cycle":
        task.propose({
          kind: "wait",
          goalId: other!.goalId,
          taskId: other!.taskId,
        });
        other!.propose({
          kind: "wait",
          goalId: task.goalId,
          taskId: task.taskId,
        });
        break;
    }
    await f.conductor.tick();
    assert.equal(task.state().baseMainCommit, base);
    await f.launch();
    const [start] = task.decisions();
    assert.equal(start?.resolved, "start");
    assert.equal(
      start.rule,
      {
        unknown: "wait-target-idle",
        self: "fallback-invalid",
        caution: "accepted",
        "long-caution": "accepted",
        cycle: "wait-target-idle",
      }[scenario],
    );
    if (scenario === "unknown") assert.equal(start.wait_goal_id, null);
    if (scenario === "caution") {
      assert.equal(start.caution, caution);
      assert.equal(start.impact, null);
    }
    if (scenario === "long-caution") assert.equal(start.caution, null);
    if (other) {
      task.holdStarted();
      await f.conductor.tick();
      assert.equal(other.decisions()[0]?.resolved, "wait");
      assert.equal(other.state().baseMainCommit, null);
    }
  });
}

const nativeGate = {
  name: "host-gate",
  mode: "gate",
  where: "host",
  hostCheck: "native",
  when: ["before-ai-review"],
};

function hostOutcome(
  exitStatus: number | null,
  overrides: Partial<HostCheckOutcome> = {},
): HostCheckOutcome {
  const { failure: _, ...result } = emptyHostCheckOutcome("setup");
  return { ...result, exitStatus, ...overrides };
}

function hostGateFixture(
  repo: ReturnType<typeof checkRepository>,
  options: {
    triggers?: string[];
    inputs?: string[];
    run?: (name: string) => HostCheckOutcome;
    advisory?: boolean;
    carryOver?: boolean;
    second?: boolean;
    revisionPin?: () => typeof pin;
    runVm?: () => string | null | void;
    canStartWork?: () => boolean;
    vmDefinitions?: readonly object[];
    profile?: ProfileName;
  } & Pick<Options, "clock" | "reviewerObservation"> = {},
) {
  const order: string[] = [];
  const declaration = {
    name: "native",
    argv: ["/usr/bin/true"],
    env: { FIXTURE_VAR: "fixture-value" },
    keychain: [{ service: "fixture-service", env: "FIXTURE_KEY" }],
    vmCount: 0,
    timeoutMs: 1000,
    ...(options.triggers && { triggers: options.triggers }),
    ...(options.carryOver && { approvalCarryOver: true }),
  };
  const declarations = parseHostChecks(
    [
      ...(options.second ? [{ ...declaration, name: "second" }] : []),
      declaration,
    ],
    "Edit the fixture.",
  );
  const checks = parseChecksConfig(
    {
      ...(options.profile && { profile: options.profile }),
      definitions: [
        ...(options.vmDefinitions ?? [vmGate]),
        {
          ...nativeGate,
          ...(options.advisory && { mode: "advisory" }),
          ...(options.inputs && { inputs: options.inputs }),
        },
        ...(options.second
          ? [
              {
                ...nativeGate,
                name: "later-in-check-config",
                hostCheck: "second",
              },
            ]
          : []),
      ],
    },
    "local",
  );
  const config = {
    gitDir: repo.gitDir,
    readLocal: () => ({ checks, hostChecks: declarations }),
  };
  const configFile = join(repo.gitDir, "fixture-local.json");
  writeFileSync(configFile, "{}");
  let activeStore: OrchestratorStore;
  const execution: V2HostCheckExecution = {
    configFiles: [configFile],
    readDeclarations: () => declarations,
    readProtectedPaths: () => [],
    archiveDigest: async () => null,
    archive: async () => null,
    pack: async () => {},
    git: {
      async candidateChanges() {
        return [
          {
            path: "docs/example.md",
            oldMode: "000000",
            newMode: "100644",
            target: null,
          },
        ];
      },
      async commitTreeChanges() {
        return [
          {
            path: "docs/outside-trigger.md",
            oldMode: "100644",
            newMode: "100644",
          },
        ];
      },
      async commitTreeEntries() {
        return [
          { path: "docs/example.md", mode: "100644", oid: digest.slice(0, 40) },
        ];
      },
      async protectedPaths() {
        return [];
      },
    },
    runner: {
      async run({ check }) {
        assert.equal(f.slotHeld(), true);
        assert.equal(activeStore.hostCheckJob()?.status, "running");
        assert.deepEqual(check.env, { FIXTURE_VAR: "fixture-value" });
        order.push(check.name);
        return options.run?.(check.name) ?? hostOutcome(0);
      },
    },
  };
  const f = fixture({
    checkConfiguration: config,
    candidatePin: repo.candidatePin,
    currentMain: repo.main,
    ...(options.clock && { clock: options.clock }),
    ...(options.reviewerObservation && {
      reviewerObservation: options.reviewerObservation,
    }),
    ...(options.canStartWork && { canStartWork: options.canStartWork }),
    ...(options.revisionPin && { revisionPin: options.revisionPin }),
    v2HostChecks: execution,
    async runCheck() {
      order.push("vm");
      const environmentArchiveDigest = options.runVm?.();
      return {
        ...checkExit(),
        ...(environmentArchiveDigest !== undefined && {
          environmentArchiveDigest,
        }),
      };
    },
  });
  activeStore = f.store;
  return {
    ...f,
    order,
    checks,
    configFile,
    execution,
    async answer(
      decision: "approve" | "reject" = "approve",
      inputs: V2HostCheckInputs = execution,
      store = f.store,
    ) {
      activeStore = store;
      const request = store.v2HostCheckRequest(f.taskId)!;
      assert.ok(request);
      const reply = await taskHostCheckAction(
        store,
        {
          taskId: f.taskId,
          revision: Number(request.revision),
          decision,
          approvalDigest: request.pin.digest,
          acknowledgeExposure: true,
        },
        {
          refreshV2HostCheckRequest: (id) =>
            refreshV2HostCheckRequest(store, id, config, inputs),
        },
      );
      assert.ok("result" in reply, JSON.stringify(reply));
      return request;
    },
  };
}

function pausedPublisher(store: OrchestratorStore, directory: string) {
  return new TaskPublisher({
    store,
    directory,
    config: { enabled: false },
    git: taskPublishGit(directory, directory),
    provider: githubGh(directory, {}, async () =>
      assert.fail("remote command"),
    ),
  });
}

function assertPendingTask(store: OrchestratorStore, taskId: string) {
  const source = { store, target: "test" };
  assert.partialDeepStrictEqual(
    projectOperatorInbox(source).find(
      ({ subject }) => subject.taskId === taskId,
    ),
    { weight: "action", state: "open" },
  );
  assert.equal(operatorNow(source).yourTurn.count, 1);
}

async function publishFixtureRebase(
  store: OrchestratorStore,
  f: ReturnType<typeof fixture>,
  repo: ReturnType<typeof checkRepository>,
) {
  const task = store.knownV2Task(f.taskId)!;
  assert.equal(task.stage, "human-review");
  const branch = taskBranch(task.taskId);
  assert.equal(task.branch, branch);
  const repository = await ensurePrivateRepository(f.root);
  mkdirSync(join(f.root, "worktrees"));
  const onto = repo.main();
  await importGoalBase(repo.root, repository, repo.candidatePin.candidate);
  const git = localGit(f.root, branch);
  await git.initializePrivateBranch(repo.base, task.taskId);
  await git.pinTaskCandidate(
    task.taskId,
    repo.base,
    repo.candidatePin.candidate,
  );
  const publisher = new TaskPublisher({
    store,
    directory: f.root,
    config: { enabled: true },
    git: taskPublishGit(f.root, repo.root),
    provider: {
      ...githubGh(repo.root, {}, async () => assert.fail("remote command")),
      repository: async () => "fixture/checks",
      findPullRequest: async () => null,
      remoteHead: async (destination) =>
        destination.branch === destination.base ? onto : null,
      async ensureReviewBase(_destination, destinationRepo, head, authorize) {
        assert.equal(destinationRepo, repository);
        assert.equal(head, onto);
        authorize(true);
        await importGoalBase(repo.root, repository, head);
      },
    },
  });
  await publisher.tick();
  const rebased = store.knownV2Task(f.taskId)!;
  assert.partialDeepStrictEqual(rebased, {
    stage: "check",
    holdReason: null,
    baseMainCommit: onto,
    journalAttempt: task.journalAttempt + 1,
  });
  assert.ok(rebased.candidateCommit && rebased.candidateDigest);
  assert.notEqual(rebased.candidateCommit, task.candidateCommit);
  // Make the actual rebased commit available to the fixture's Check readers.
  await importGoalBase(repository, repo.gitDir, rebased.candidateCommit);
  f.changePin({
    base: onto,
    candidate: rebased.candidateCommit,
    digest: rebased.candidateDigest,
  });
}

function fixtureReviewRetry() {
  let now = Date.parse(at);
  let firstReview = true;
  const clock = () => now;
  const fail = transientWorker(clock);
  return {
    options: {
      clock,
      reviewerObservation(id: string, observed: ActorResult) {
        if (!firstReview) return;
        firstReview = false;
        fail(id, observed);
      },
    },
    async finish(
      conductor: ReturnType<ReturnType<typeof fixture>["conductor"]>,
      store: OrchestratorStore,
      taskId: string,
    ) {
      const { journalAttempt, baseMainCommit, candidateCommit } =
        store.knownV2Task(taskId)!;
      await conductor.tick();
      assert.equal(store.v2Task(taskId)?.holdReason, "transient-stage-retry");
      now += 30_000;
      await conductor.tick();
      await conductor.tick();
      assert.partialDeepStrictEqual(store.v2Task(taskId), {
        stage: "human-review",
        holdReason: null,
        baseMainCommit,
        candidateCommit,
        journalAttempt: journalAttempt + 1,
      });
    },
  };
}

for (const related of [false, true]) {
  const movement = related ? "related" : "unrelated";
  test(
    `host Check request survives Workplace restart and ${movement} main movement`,
    { timeout: 15_000 },
    async () => {
      using repo = checkRepository();
      const reviewRetry = fixtureReviewRetry();
      using f = hostGateFixture(repo, {
        ...reviewRetry.options,
        vmDefinitions: [],
        inputs: ["grading/launch.sh"],
        triggers: ["docs/example.md"],
        carryOver: true,
      });
      startTestScheduler(f.store);
      const conductor = await implement(f);
      const publisher = pausedPublisher(f.store, f.root);
      await conductor.tick();
      await publisher.tick();
      const before = f.stage();
      const request = f.store.v2HostCheckRequest(f.taskId);
      assert.ok(request);
      assertPendingTask(f.store, f.taskId);
      repo.advanceMain(
        related ? "grading/launch.sh" : "README.md",
        "Moved main",
      );
      await conductor.stop();
      using reopened = await reopenAfterSchedulerStop(f);
      const { store } = reopened;
      const restarted = f.conductor(store);
      await restarted.tick();
      await pausedPublisher(store, f.root).tick();
      assert.deepEqual(store.v2Task(f.taskId), before);
      assert.deepEqual(store.v2HostCheckRequest(f.taskId), request);
      assertPendingTask(store, f.taskId);

      await f.answer("approve", f.execution, store);
      await restarted.tick();
      assert.partialDeepStrictEqual(store.v2Task(f.taskId), {
        stage: "ai-review",
        holdReason: null,
        baseMainCommit: repo.base,
      });
      assert.deepEqual(f.order, ["native"]);
      assert.equal(
        store
          .listEvents({ subjectId: f.taskId, limit: 50 })
          .filter(({ kind }) => kind === "host-check.v2-requested").length,
        1,
      );
      await reviewRetry.finish(restarted, store, f.taskId);
      await publishFixtureRebase(store, f, repo);
      await restarted.tick();
      const events = store.listEvents({ subjectId: f.taskId, limit: 100 });
      const renewed = store.v2HostCheckRequest(f.taskId);
      assert.ok(request.pin.subjectDigest);
      if (related) {
        assert.ok(renewed);
        assert.equal(store.v2Task(f.taskId)?.holdReason, "host-check-required");
        assert.deepEqual(f.order, ["native"]);
        const { rebaseComparison } = await hostCheckRequestDisplay(renewed);
        assert.partialDeepStrictEqual(rebaseComparison, {
          reason: "approval-subject-changed",
          changedPaths: ["grading/launch.sh"],
          previousHead: request.binding.head,
          previousDigest: request.pin.subjectDigest,
          currentDigest: renewed.pin.subjectDigest,
        });
        assert.notEqual(renewed.pin.subjectDigest, request.pin.subjectDigest);
        assert.match(
          rebaseComparison?.patch ?? "",
          /-echo enabled[\s\S]*\+Moved main/,
        );
        assert.partialDeepStrictEqual(
          events.find(({ kind }) => kind === "host-check.v2-approval-lapsed")
            ?.data,
          {
            previousDigest: request.pin.subjectDigest,
            currentDigest: renewed.pin.subjectDigest,
          },
        );
        assertPendingTask(store, f.taskId);
        await f.answer("approve", f.execution, store);
        await restarted.tick();
      } else {
        assert.equal(renewed, null);
        assert.partialDeepStrictEqual(
          events.find(({ kind }) => kind === "host-check.v2-carried-over")
            ?.data,
          {
            previousDigest: request.pin.subjectDigest,
            currentDigest: request.pin.subjectDigest,
          },
        );
      }
      assert.partialDeepStrictEqual(store.v2Task(f.taskId), {
        stage: "ai-review",
        holdReason: null,
        baseMainCommit: repo.main(),
      });
      assert.deepEqual(f.order, ["native", "native"]);
    },
  );

  for (const hold of [
    "check-approval-required",
    "executor-question",
    "needs-scope",
  ] as const) {
    if (related && hold !== "check-approval-required") continue;
    const title =
      hold === "check-approval-required"
        ? `${hold} survives Workplace restart and ${movement} main movement`
        : `${hold} survives Workplace restart`;
    test(title, { timeout: 15_000 }, async () => {
      using repo = checkRepository(
        hold === "check-approval-required" ? "input" : "none",
      );
      const reviewRetry = fixtureReviewRetry();
      using f = fixture({
        candidatePin: repo.candidatePin,
        currentMain: repo.main,
        ...(hold === "executor-question" && {
          questions: [{ ...routineQuestion, kind: "specification" }],
        }),
        ...(hold === "check-approval-required" && {
          ...reviewRetry.options,
          checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
          runCheck: async () => checkExit(),
        }),
      });
      startTestScheduler(f.store);
      const conductor = f.conductor();
      const publisher = pausedPublisher(f.store, f.root);
      await conductor.tick();
      if (hold === "needs-scope") {
        // Reopen a saved needs-scope hold from before v2 normalized it to no-changes.
        f.store.transitionV2Task(f.taskId, f.stage().revision, {
          stage: "implement",
          reason: hold,
          holdReason: hold,
        });
      } else {
        await conductor.tick();
        await conductor.tick();
      }
      await publisher.tick();
      const before = f.stage();
      const view = f.store.v2TaskOperatorView(f.taskId)!;
      assert.equal(before.holdReason, hold);
      assertPendingTask(f.store, f.taskId);
      if (related && hold === "check-approval-required") {
        repo.advanceMain(
          ".agent-bootstrap/project.json",
          JSON.stringify({
            version: 1,
            checks: { definitions: [{ ...vmGate, argv: ["changed-on-main"] }] },
          }),
        );
      } else if (hold === "check-approval-required") {
        repo.advanceMain("README.md", "Moved main");
      }
      await conductor.stop();
      using reopened = await reopenAfterSchedulerStop(f);
      const { store } = reopened;
      const restarted = f.conductor(store);
      await restarted.tick();
      await pausedPublisher(store, f.root).tick();
      assert.deepEqual(store.v2Task(f.taskId), before);
      assertPendingTask(store, f.taskId);
      if (hold === "check-approval-required") {
        assert.ok(view.checkApproval);
        assert.deepEqual(
          store.v2TaskOperatorView(f.taskId)?.checkApproval,
          view.checkApproval,
        );
        const result = await taskReviewAction(
          store,
          {
            id: f.taskId,
            revision: before.revision,
            action: "approve-checks",
          },
          "operator-ui",
        );
        assert.ok("result" in result, JSON.stringify(result));
      } else if (hold === "executor-question") {
        assert.ok(view.question);
        assert.deepEqual(
          store.v2TaskOperatorView(f.taskId)?.question,
          view.question,
        );
        const result = await taskQuestionAction(
          store,
          {
            id: f.taskId,
            revision: before.revision,
            questionId: view.question.id,
            text: "Use the documented order.",
          },
          "operator-ui",
        );
        assert.ok("result" in result, JSON.stringify(result));
      } else {
        store.resumeV2Task(f.taskId, before.revision, "operator-ui");
      }
      await restarted.tick();
      assert.partialDeepStrictEqual(store.v2Task(f.taskId), {
        stage: hold === "check-approval-required" ? "ai-review" : "check",
        holdReason: null,
        baseMainCommit: repo.base,
      });
      if (hold === "check-approval-required") {
        await reviewRetry.finish(restarted, store, f.taskId);
        const reviewTier = () => {
          const state = store.knownV2Task(f.taskId)!;
          return store.evaluateV2ReviewTier(
            state,
            repo.gitDir,
            store.v2MergeVersions(state),
            store.workflowRead((db) => store.v2ReviewRun(db, state)),
          );
        };
        const beforeRebase = await reviewTier();
        assert.ok(beforeRebase.reasons.includes("check-approval"));
        await publishFixtureRebase(store, f, repo);
        await restarted.tick();
        const renewed = store.v2TaskOperatorView(f.taskId)?.checkApproval;
        assert.ok(view.checkApproval);
        const previousDigest = view.checkApproval.checkDefinitionVersion;
        const events = store.listEvents({ subjectId: f.taskId, limit: 100 });
        if (related) {
          assert.ok(renewed);
          assert.notEqual(renewed.checkDefinitionVersion, previousDigest);
          assert.deepEqual(renewed.inputsChanged, ["grading/launch.sh"]);
          assert.partialDeepStrictEqual(renewed.rebaseComparison, {
            reason: "approval-subject-changed",
            previousHead: view.checkApproval.head,
            previousDigest,
            currentDigest: renewed.checkDefinitionVersion,
            changedPaths: [".agent-bootstrap/project.json"],
          });
          assert.match(
            String(storedObject(renewed.rebaseComparison)?.patch ?? ""),
            /\+.*changed-on-main/,
          );
          assert.partialDeepStrictEqual(
            events.find(({ kind }) => kind === "task.check-approval-lapsed")
              ?.data,
            { previousDigest, currentDigest: renewed.checkDefinitionVersion },
          );
          assertPendingTask(store, f.taskId);
          const response = await taskReviewAction(
            store,
            {
              id: f.taskId,
              revision: renewed.revision,
              action: "approve-checks",
            },
            "operator-ui",
          );
          assert.ok("result" in response, JSON.stringify(response));
          await restarted.tick();
        } else {
          assert.equal(renewed, undefined);
          assert.partialDeepStrictEqual(
            events.find(({ kind }) => kind === "task.check-approval-carried")
              ?.data,
            { previousDigest, currentDigest: previousDigest },
          );
        }
        assert.partialDeepStrictEqual(store.v2Task(f.taskId), {
          stage: "ai-review",
          holdReason: null,
          baseMainCommit: repo.main(),
        });
        if (!related) {
          await restarted.tick();
          const state = store.knownV2Task(f.taskId)!;
          assert.equal(state.stage, "human-review");
          const afterRebase = await reviewTier();
          assert.deepEqual(afterRebase.reasons, beforeRebase.reasons);
        }
      }
    });
  }
}

test(
  "CheckApproval requests approval again after a clean rebase under changed review rules",
  { timeout: 15_000 },
  async () => {
    using repo = checkRepository("input");
    let checks = 0;
    let humanPaths: string[] = [];
    using f = fixture({
      candidatePin: repo.candidatePin,
      currentMain: repo.main,
      checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
      async runCheck() {
        checks++;
        return checkExit();
      },
    });
    f.store.configureHumanReview(
      goalHumanReviewReader(f.root, () => humanPaths),
    );
    const conductor = await implement(f);
    await conductor.tick();
    const approved = f.store.v2TaskOperatorView(f.taskId)?.checkApproval;
    assert.ok(approved);
    f.store.operatorV2TaskAction(
      f.taskId,
      Number(approved.revision),
      "approve-checks",
      "operator-ui",
    );
    await conductor.tick();
    assert.equal(checks, 1);
    await conductor.tick();
    assert.equal(f.stage().stage, "human-review");

    humanPaths = ["docs/elsewhere.md"];
    repo.advanceMain("README.md", "Moved main");
    await publishFixtureRebase(f.store, f, repo);
    await conductor.tick();
    const renewed = f.store.v2TaskOperatorView(f.taskId)?.checkApproval;
    assert.ok(renewed);
    assert.equal(f.stage().holdReason, "check-approval-required");
    assert.equal(renewed.base, repo.main());
    assert.equal(
      renewed.checkDefinitionVersion,
      approved.checkDefinitionVersion,
    );
    assert.notEqual(renewed.reviewRuleVersion, approved.reviewRuleVersion);
    assert.equal(checks, 1);
    const events = f.store.listEvents({ subjectId: f.taskId, limit: 100 });
    assert.ok(
      events.every(
        ({ kind }) =>
          kind !== "task.check-approval-carried" &&
          kind !== "task.check-approval-lapsed",
      ),
    );
  },
);

for (const movement of [
  "trigger",
  "unrelated",
  "unrelated with malformed repair-state",
  "no triggers",
  "review rules",
] as const) {
  const malformedRepair = movement === "unrelated with malformed repair-state";
  test(
    malformedRepair
      ? "host Check rebase carries approval with malformed repair-state history"
      : `host Check rebase compares real Git trees with ${movement} movement`,
    { timeout: 15_000 },
    async () => {
      using repo = checkRepository();
      let humanPaths: string[] = [];
      using f = hostGateFixture(repo, {
        vmDefinitions: [],
        ...(movement !== "no triggers" && {
          triggers: ["docs/example.md", "grading/launch.sh"],
        }),
        carryOver: true,
      });
      const repository = await ensurePrivateRepository(f.root);
      await importGoalBase(repo.root, repository, repo.candidatePin.candidate);
      f.execution.git = localGit(f.root, "candidate");
      f.store.configureHumanReview(
        goalHumanReviewReader(f.root, () => humanPaths),
      );
      const conductor = await implement(f);
      await conductor.tick();
      const approved = await f.answer();
      assert.ok(approved.pin.subjectDigest);
      await conductor.tick();
      assert.deepEqual(f.order, ["native"]);
      await conductor.tick();
      assert.equal(f.stage().stage, "human-review");

      if (movement === "review rules") humanPaths = ["docs/elsewhere.md"];
      const path = movement === "trigger" ? "grading/launch.sh" : "README.md";
      repo.advanceMain(path, "Moved main");
      await publishFixtureRebase(f.store, f, repo);
      if (malformedRepair) insertMalformedRepair(f, f.taskId, "{");
      await assert.doesNotReject(() => conductor.tick());
      const renewed = f.store.v2HostCheckRequest(f.taskId);
      const [carry] = recoveryEvents(f, "host-check.v2-carried-over");
      if (movement === "unrelated" || malformedRepair) {
        assert.partialDeepStrictEqual(f.stage(), {
          stage: "ai-review",
          holdReason: null,
        });
        assert.equal(renewed, null);
        assert.deepEqual(f.order, ["native", "native"]);
        assert.partialDeepStrictEqual(carry, {
          previousDigest: approved.pin.subjectDigest,
          currentDigest: approved.pin.subjectDigest,
        });
      } else {
        assert.ok(renewed?.pin.subjectDigest);
        assert.equal(f.stage().holdReason, "host-check-required");
        assert.equal(renewed.binding.base, repo.main());
        assert.deepEqual(f.order, ["native"]);
        assert.equal(carry, undefined);
        if (movement === "review rules") {
          assert.equal(renewed.pin.subjectDigest, approved.pin.subjectDigest);
          assert.notEqual(
            renewed.binding.reviewRuleVersion,
            approved.binding.reviewRuleVersion,
          );
        } else {
          assert.notEqual(
            renewed.pin.subjectDigest,
            approved.pin.subjectDigest,
          );
          assert.partialDeepStrictEqual(renewed.rebaseComparison, {
            reason: "approval-subject-changed",
            changedPaths: [path],
          });
        }
      }
    },
  );
}

test("CheckApproval survives an infrastructure check-retry on the same candidate", async () => {
  using repo = checkRepository("input");
  let checks = 0;
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
    async runCheck() {
      if (++checks === 1) throw new Error("fixture runner failure");
      return checkExit();
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  const approved = f.store.v2TaskOperatorView(f.taskId)?.checkApproval;
  assert.ok(approved);
  f.store.operatorV2TaskAction(
    f.taskId,
    Number(approved.revision),
    "approve-checks",
    "operator-ui",
  );
  const { journalAttempt } = f.stage();
  await conductor.tick();
  assert.equal(f.stageEvents().at(-1).reason, "check-retry");
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "check",
    holdReason: null,
    candidateCommit: approved.head,
    baseMainCommit: approved.base,
    journalAttempt: journalAttempt + 1,
  });
  await conductor.tick();
  assert.equal(checks, 2);
  assert.equal(f.stage().stage, "ai-review");
  assert.equal(f.store.v2TaskOperatorView(f.taskId)?.checkApproval, undefined);
});

test(
  "CheckApproval is unnecessary when main already has the approved Check definition",
  { timeout: 15_000 },
  async () => {
    using repo = checkRepository("definition");
    using f = fixture({
      candidatePin: repo.candidatePin,
      currentMain: repo.main,
      checkConfiguration: { gitDir: repo.gitDir, readLocal: () => ({}) },
      runCheck: async () => checkExit(),
    });
    const conductor = await implement(f);
    await conductor.tick();
    const approved = f.store.v2TaskOperatorView(f.taskId)?.checkApproval;
    assert.ok(approved);
    f.store.operatorV2TaskAction(
      f.taskId,
      Number(approved.revision),
      "approve-checks",
      "operator-ui",
    );
    await conductor.tick();
    assert.equal(f.stage().stage, "ai-review");

    const file = ".agent-bootstrap/project.json";
    repo.advanceMain(file, repo.readAt(String(approved.head), file));
    await conductor.tick();
    await publishFixtureRebase(f.store, f, repo);
    await conductor.tick();
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "ai-review",
      holdReason: null,
      baseMainCommit: repo.main(),
    });
    const events = f.store.listEvents({ subjectId: f.taskId, limit: 100 });
    assert.equal(
      events.filter(({ kind }) => kind === "task.check-approval-required")
        .length,
      1,
    );
    assert.ok(
      events.every(
        ({ kind }) =>
          kind !== "task.check-approval-carried" &&
          kind !== "task.check-approval-lapsed",
      ),
    );
  },
);

for (const kind of ["host", "check-approval"] as const) {
  test(
    `a failed ${kind} carry audit prevents Check execution after rebase`,
    { timeout: 15_000 },
    async () => {
      using repo = checkRepository(kind === "host" ? "none" : "input");
      let calls = 0;
      using f =
        kind === "host"
          ? hostGateFixture(repo, {
              triggers: ["docs/"],
              carryOver: true,
              run: () => {
                calls++;
                return hostOutcome(0);
              },
            })
          : fixture({
              candidatePin: repo.candidatePin,
              currentMain: repo.main,
              checkConfiguration: {
                gitDir: repo.gitDir,
                readLocal: () => ({}),
              },
              async runCheck() {
                calls++;
                return checkExit();
              },
            });
      const conductor = await implement(f);
      await conductor.tick();
      if ("answer" in f && typeof f.answer === "function") await f.answer();
      else
        f.store.operatorV2TaskAction(
          f.taskId,
          f.stage().revision,
          "approve-checks",
          "operator-ui",
        );
      await conductor.tick();
      assert.equal(calls, 1);

      repo.advanceMain("README.md", "Moved main");
      await conductor.tick();
      await publishFixtureRebase(f.store, f, repo);
      f.store.workflowRead((db) =>
        db.exec(`CREATE TEMP TRIGGER refuse_carry BEFORE INSERT ON events
        WHEN NEW.kind IN ('host-check.v2-carried-over', 'task.check-approval-carried')
        BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
      );
      await assert.rejects(conductor.tick(), { code: "write-failed" });
      assert.equal(calls, 1);
      assert.equal(f.stage().stage, "check");
      assert.equal(f.store.hostCheckJob(), null);
      assert.ok(
        f.store
          .listEvents({ subjectId: f.taskId, limit: 100 })
          .every(
            ({ kind }) =>
              kind !== "task.check-approval-carried" &&
              kind !== "host-check.v2-carried-over",
          ),
      );
    },
  );
}

test(
  "CheckApproval rebase compares declared inputs against the previously approved tree",
  { timeout: 15_000 },
  async () => {
    using repo = checkRepository("input");
    const checks = parseChecksConfig(
      {
        definitions: [
          {
            ...vmGate,
            name: "secondary-gate",
            inputs: ["grading/options.txt"],
          },
        ],
      },
      "local",
    );
    using f = fixture({
      candidatePin: repo.candidatePin,
      currentMain: repo.main,
      checkConfiguration: {
        gitDir: repo.gitDir,
        readLocal: () => ({ checks }),
      },
      runCheck: async () => checkExit(),
    });
    const conductor = await implement(f);
    await conductor.tick();
    const approved = f.store.v2TaskOperatorView(f.taskId)?.checkApproval;
    assert.ok(approved);
    f.store.operatorV2TaskAction(
      f.taskId,
      Number(approved.revision),
      "approve-checks",
      "operator-ui",
    );
    await conductor.tick();
    repo.advanceMain("grading/options.txt", "changed on main");
    await conductor.tick();
    await publishFixtureRebase(f.store, f, repo);
    await conductor.tick();
    const renewed = f.store.v2TaskOperatorView(f.taskId)?.checkApproval;
    assert.ok(renewed);
    assert.equal(renewed.configVersion, approved.configVersion);
    assert.deepEqual(renewed.inputsChanged, ["grading/launch.sh"]);
    assert.partialDeepStrictEqual(renewed.rebaseComparison, {
      reason: "approval-subject-changed",
      changedPaths: ["grading/options.txt"],
    });
    assert.match(
      String(storedObject(renewed.rebaseComparison)?.patch ?? ""),
      /\+changed on main/,
    );
  },
);

test("v2 Check definition approval gates environment preparation", async () => {
  using repo = checkRepository("definition");
  using f = hostGateFixture(repo, { profile: "bun", vmDefinitions: [] });
  f.execution.prepareEnvironment = async (commit, profile, assertCurrent) => {
    assert.equal(commit, repo.candidatePin.candidate);
    assert.equal(profile, "bun");
    assertCurrent();
    f.order.push("prepare");
  };
  const conductor = await implement(f);
  await conductor.tick();
  assert.equal(f.stage().holdReason, "check-approval-required");
  assert.deepEqual(f.order, []);
  f.store.operatorV2TaskAction(
    f.taskId,
    f.stage().revision,
    "approve-checks",
    "cli",
  );
  await conductor.tick();
  assert.equal(f.stage().holdReason, "host-check-required");
  assert.deepEqual(f.order, ["prepare"]);
});

for (const failure of [
  "missing",
  "other-input",
  "build",
  "runner",
  "lock",
] as const) {
  test(`v2 host Check environment preparation handles ${failure}`, async () => {
    using repo = checkRepository();
    using f = hostGateFixture(repo, { profile: "bun" });
    let builds = 0;
    if (failure === "missing" || failure === "other-input") {
      f.execution.archiveDigest = async () => {
        if (failure === "missing") throw new EnvironmentError("env-missing");
        throw new Error("fixture input failure");
      };
    } else {
      f.execution.prepareEnvironment = async () => {
        builds++;
        if (failure === "runner") throw new Error("fixture runner failure");
        throw new EnvironmentError(
          failure === "lock" ? "env-lock-mismatch" : "env-build-failed",
        );
      };
    }
    const conductor = await implement(f);
    await conductor.tick();
    if (failure === "runner") {
      await conductor.tick();
      await conductor.tick();
    }
    assert.equal(f.store.v2HostCheckRequest(f.taskId), null);
    assert.deepEqual(f.order, []);
    assert.equal(
      f.stage().holdReason,
      {
        missing: "host-check-env-missing",
        "other-input": "approval-inputs-unavailable",
        build: "env-build-failed",
        runner: "stage-retry-limit",
        lock: null,
      }[failure],
    );
    if (failure === "lock") {
      assert.equal(f.stage().stage, "implement");
      assert.equal(f.stage().roundTrips, 1);
      return;
    }
    await conductor.tick();
    assert.equal(
      builds,
      failure === "runner" ? 3 : failure === "build" ? 1 : 0,
    );
    if (failure === "missing") {
      assert.equal(
        classifyStop({ code: "host-check-env-missing" }, 0).kind,
        "human-only",
      );
      assert.match(
        failureGuide("host-check-env-missing").steps!,
        /environment build/,
      );
    }
  });
}

for (const change of ["shutdown", "withdraw", "candidate"] as const) {
  test(`v2 host Check discards materials after ${change} during environment preparation`, async () => {
    using repo = checkRepository();
    using f = hostGateFixture(repo, { profile: "bun" });
    let reads = 0;
    f.execution.archiveDigest = async () => {
      reads++;
      return null;
    };
    const conductor = await implement(f);
    f.execution.prepareEnvironment = async (
      _commit,
      _profile,
      assertCurrent,
    ) => {
      assertCurrent();
      assert.equal(f.slotHeld(), true);
      if (change === "shutdown") f.stopScheduling();
      else if (change === "withdraw") {
        assert.ok(
          f.store.transitionV2Task(f.taskId, f.stage().revision, {
            stage: "withdrawn",
            reason: "operator-withdraw",
          }),
        );
      } else {
        const next = { ...repo.candidatePin, candidate: repo.commitHead() };
        f.changePin(next);
        assert.ok(
          f.store.transitionV2Task(f.taskId, f.stage().revision, {
            stage: "check",
            reason: "operator-resume",
            journalAttempt: 1,
            candidateCommit: next.candidate,
            candidateDigest: next.digest,
          }),
        );
      }
      assert.throws(assertCurrent, { name: "CheckStartCancelled" });
    };
    await conductor.tick();
    assert.equal(reads, 0);
    assert.equal(f.store.v2HostCheckRequest(f.taskId), null);
    assert.equal(f.slotHeld(), false);
    if (change !== "withdraw") {
      f.resumeScheduling();
      delete f.execution.prepareEnvironment;
      await f.conductor().tick();
      assert.equal(
        f.store.v2HostCheckRequest(f.taskId)?.binding.head,
        f.stage().candidateCommit,
      );
    }
  });
}

test("D20 environment preparation cannot authorize a build with lost execution context", async () => {
  using repo = checkRepository();
  using f = hostGateFixture(repo, { profile: "bun" });
  const conductor = await implement(f);
  let built = false;
  f.execution.prepareEnvironment = async (_commit, _profile, assertCurrent) => {
    const expected = f.store.requireConductorExecution();
    f.store.withoutConductorExecution(() => {
      assert.throws(
        () => f.store.authorizeConductorEffect(),
        /execution-context-missing/,
      );
      assert.throws(
        () =>
          f.store.workflowWrite(() => {
            built = true;
          }, expected),
        /execution-context-missing/,
      );
      assertCurrent();
      built = true;
    });
  };
  await conductor.tick();
  assert.equal(built, false);
  assert.equal(f.slotHeld(), false);
  assert.equal(f.store.v2HostCheckRequest(f.taskId), null);
  assert.partialDeepStrictEqual(
    f.store
      .listEvents({ subjectId: f.taskId, limit: 50 })
      .find(({ kind }) => kind === "conductor.execution-finished")?.data,
    { outcome: "discarded", reason: "execution-context-missing" },
  );
});

for (const phase of ["plan", "check"] as const) {
  test(`D20 cannot write the ${phase} authorization after losing execution context`, async (t) => {
    let dropContext = false;
    let injected = false;
    using f = fixture({
      onCurrentMain() {
        if (phase === "plan") dropContext = true;
      },
      onCurrentCandidate() {
        if (phase === "check" && f.stage().stage === "check")
          dropContext = true;
      },
    });
    const realWrite = f.store.conductorWrite.bind(f.store);
    const conductor = f.conductor(undefined, undefined, true);
    if (phase === "check") {
      await conductor.tickAndWait();
      await conductor.tickAndWait();
    }
    const before = f.stage();
    t.mock.method(
      f.store,
      "conductorWrite",
      (
        ...[write, expected]: Parameters<OrchestratorStore["conductorWrite"]>
      ) => {
        if (!dropContext) return realWrite(write, expected);
        dropContext = false;
        injected = true;
        return f.store.withoutConductorExecution(() =>
          realWrite(write, expected),
        );
      },
    );
    await conductor.tickAndWait();
    assert.equal(injected, true);
    assert.deepEqual(f.stage(), before);
    assert.equal(
      f.calls.includes(phase === "plan" ? "initialize" : "verify"),
      false,
    );
    const events = f.store.listEvents({ subjectId: f.taskId, limit: 50 });
    assert.equal(
      events.some(
        ({ kind }) =>
          kind ===
          (phase === "plan"
            ? "task.verification-pinned"
            : "check.vm-authorized"),
      ),
      false,
    );
    assert.partialDeepStrictEqual(
      events.find(({ kind }) => kind === "conductor.execution-finished")?.data,
      { outcome: "discarded", reason: "execution-context-missing" },
    );
    await conductor.stop();
  });
}

test("v2 host approval precedes VM commands and host gates follow private declaration order", async () => {
  using repo = checkRepository();
  using f = hostGateFixture(repo, { second: true });
  const conductor = await implement(f);
  await conductor.tick();
  assert.equal(f.stage().holdReason, "host-check-required");
  assert.equal(f.slotHeld(), false);
  assert.equal(f.store.hostCheckJob(), null);
  assert.deepEqual(f.order, []);
  assert.deepEqual(recordedChecks(f), []);
  const slots = f.slotRequests();
  await conductor.tick();
  assert.equal(f.slotRequests(), slots);
  const request = await f.answer();
  assert.deepEqual(
    request.pin.checks.map(({ name }) => name),
    ["second", "native"],
  );
  assert.deepEqual(request.pin.checks[0]!.envNames, [
    "FIXTURE_KEY",
    "FIXTURE_VAR",
  ]);
  assert.equal(JSON.stringify(request).includes("fixture-value"), false);
  await conductor.tick();
  assert.deepEqual(f.order, ["vm", "second", "native"]);
  assert.equal(f.stage().stage, "ai-review");
  assert.equal(f.store.hostCheckJob(), null);
  const hostRuns = recordedChecks(f).filter(
    ({ location }) => location === "host",
  );
  assert.equal(hostRuns.length, 2);
  assert.equal(hostRuns[0]!.commit, request.binding.head);
  assert.match(hostRuns[0]!.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(
    hostRuns.map(({ status }) => status),
    ["passed", "passed"],
  );
  const events = f.store.listEvents({ subjectId: f.taskId, limit: 40 });
  assert.partialDeepStrictEqual(
    events.find(({ kind }) => kind === "host-check.v2-started")!.data,
    {
      ...request.binding,
      digest: request.pin.digest,
    },
  );
});

test("a host Check approved before the drain waits when admission closes in the VM gate", async () => {
  using repo = checkRepository();
  let open = true;
  let pause = true;
  using f = hostGateFixture(repo, {
    canStartWork: () => open,
    runVm() {
      if (pause) open = false;
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  await f.answer();
  const before = f.stage();
  await conductor.tick();
  assert.deepEqual(f.order, ["vm"]);
  assert.deepEqual(f.stage(), before);
  assert.equal(f.store.hostCheckJob(), null);
  assert.equal(f.slotHeld(), false);
  pause = false;
  open = true;
  await conductor.tick();
  assert.deepEqual(f.order, ["vm", "vm", "native"]);
  assert.equal(f.stage().stage, "ai-review");
});

test("v2 host approval rejection returns to implementation with feedback", async () => {
  using repo = checkRepository();
  using f = hostGateFixture(repo);
  const conductor = await implement(f);
  await conductor.tick();
  await f.answer("reject");
  assert.equal(f.stage().stage, "implement");
  assert.equal(f.stage().roundTrips, 1);
  assert.deepEqual(f.order, []);
  await conductor.tick();
  assert.match(f.feedback[0]!, /rejected host Check approval/);
});

test("v2 host start audit failure rolls back the start and prevents runner calls", async () => {
  using repo = checkRepository();
  using f = hostGateFixture(repo);
  const conductor = await implement(f);
  await conductor.tick();
  await f.answer();
  f.store.workflowRead((db) =>
    db.exec(`
    CREATE TRIGGER reject_host_start BEFORE INSERT ON events
    WHEN NEW.kind = 'host-check.v2-started'
    BEGIN SELECT RAISE(ABORT, 'injected host start audit failure'); END;
  `),
  );
  await assert.rejects(conductor.tick(), { code: "write-failed" });
  assert.deepEqual(f.order, ["vm"]);
  assert.ok(recordedChecks(f).every(({ location }) => location !== "host"));
});

for (const scenario of [
  "exit",
  "timeout",
  "host-fault",
  "tampered",
  "credential",
] as const) {
  test(`v2 host check handles ${scenario}`, async () => {
    using repo = checkRepository();
    using f = hostGateFixture(repo, {
      run() {
        if (scenario === "tampered") writeFileSync(f.configFile, "changed");
        return scenario === "host-fault"
          ? emptyHostCheckOutcome("spawn")
          : scenario === "timeout"
            ? hostOutcome(null, { timedOut: true })
            : scenario === "credential"
              ? hostOutcome(1, { tail: `Bearer ${"x".repeat(32)}` })
              : hostOutcome(1, { tail: "native fixture: [redacted]" });
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    await f.answer();
    await conductor.tick();
    const row = recordedChecks(f).at(-1)!;
    assert.equal(row.location, "host");
    if (scenario === "exit" || scenario === "timeout") {
      assert.equal(f.stage().stage, "implement");
      assert.equal(f.stage().roundTrips, 1);
      assert.equal(row.status, scenario === "exit" ? "failed" : "timed-out");
      assert.equal(f.store.hostCheckJob(), null);
      await conductor.tick();
      if (scenario === "exit")
        assert.match(f.feedback[0]!, /native fixture: \[redacted\]/);
    } else if (scenario === "credential") {
      assert.equal(f.stage().holdReason, "credential-leak");
      assert.equal(row.code, "credential-leak");
      assert.ok(
        !JSON.stringify(
          f.store.workflowRead((db) =>
            db.query("SELECT result_json FROM check_runs").all(),
          ),
        ).includes("x".repeat(32)),
      );
    } else {
      assert.equal(
        f.stage().holdReason,
        `host-check-${scenario === "host-fault" ? "fault" : "tampered"}`,
      );
      assert.equal(row.code, scenario);
      const job = f.store.hostCheckJob()!;
      assert.equal(job.status, scenario);
      assert.equal(f.stage().roundTrips, 0);
      f.store.clearInterruptedHostCheck(job.proposalId, "operator-ui");
      assert.equal(f.store.hostCheckJob(), null);
      f.store.operatorV2TaskAction(
        f.taskId,
        f.stage().revision,
        "resume",
        "operator-ui",
      );
      await conductor.tick();
      assert.equal(f.stage().holdReason, "host-check-required");
      assert.deepEqual(f.order, ["vm", "native"]);
    }
  });
}

for (const status of ["interrupted", "tampered"] as const) {
  test(`v2 host check settles a stage record malformed during the runner as ${status}`, async () => {
    using repo = checkRepository();
    const interrupted = status === "interrupted";
    // revision は実行の照合に使い、PR 番号は改変検知のスナップショットに含む。
    const field = interrupted ? "revision" : "pr_number";
    const invalid = 9_007_199_254_740_992;
    let runId: string | undefined;
    using f = hostGateFixture(repo, {
      run() {
        assert.equal(f.store.requireConductorExecution().subjectId, f.taskId);
        const job = f.store.hostCheckJob();
        assert.ok(job && "workflow" in job);
        runId = job.runId;
        f.store.withoutConductorExecution(() =>
          f.store.workflowWrite((db) => {
            const guard = db
              .query<{ sql: string }>(
                "SELECT sql FROM sqlite_schema WHERE name = 'task_stages_revision_update'",
              )
              .get()!;
            db.exec("DROP TRIGGER task_stages_revision_update");
            db.query(
              `UPDATE task_stages SET ${field} = ? WHERE task_id = ?`,
            ).run(invalid, f.taskId);
            db.exec(guard.sql);
          }),
        );
        return hostOutcome(0);
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    await f.answer();
    const approved = f.stage();
    const sibling = f.store.proposeTask(
      {
        ...goalAcceptanceTask(f.store.getGoal(f.goalId)!),
        title: "Continue after host check settlement",
      },
      { kind: "host" },
    );
    assert.equal(sibling.status, "registered");

    await conductor.tick();

    assert.ok(runId);
    assert.deepEqual(f.order, ["vm", "native"]);
    assert.equal(f.slotHeld(), false);
    assert.partialDeepStrictEqual(f.store.blockedHostCheck(), {
      proposalId: runId,
      status,
    });
    assert.partialDeepStrictEqual(recordedChecks(f).at(-1), {
      location: "host",
      status: interrupted ? "interrupted" : "error",
      code: interrupted ? null : "tampered",
    });
    const settled = recoveryEvents(f, "host-check.v2-settled");
    assert.equal(settled.length, 1);
    assert.partialDeepStrictEqual(settled[0], {
      proposalId: runId,
      status,
      ...(interrupted && { interruptedRunId: runId }),
    });
    const finished = recoveryEvents(f, "host-check.v2-finished");
    assert.equal(finished.length, interrupted ? 0 : 1);
    if (!interrupted)
      assert.partialDeepStrictEqual(finished[0], { runId, tampered: true });
    if (interrupted)
      assert.partialDeepStrictEqual(
        recoveryEvents(f, "conductor.execution-finished").at(-1),
        { outcome: "discarded", reason: "task-version-changed" },
      );
    const corrupted = {
      ...approved,
      ...(interrupted ? { revision: invalid } : { prNumber: invalid }),
    };
    assert.deepEqual(f.stage(), corrupted);
    assert.deepEqual(recoveryEvents(f, "task.hold-command-rejected"), [
      {
        revision: corrupted.revision,
        recordRevision: String(corrupted.revision),
        request: { actor: "host", route: "stage-record" },
      },
    ]);

    assert.deepEqual(f.store.clearInterruptedHostCheck(runId, "operator-ui"), {
      id: runId,
    });
    assert.equal(await conductor.tick(), true);
    assert.equal(f.store.v2Task(sibling.taskId)?.stage, "implement");
    assert.deepEqual(f.stage(), corrupted);
  });
}

for (const authority of [
  "auto-merge",
  "other Task action",
  "project policy",
  "review rules",
] as const) {
  test(`v2 host check detects changes to ${authority}`, async () => {
    using repo = checkRepository();
    let otherTaskId: string;
    let privatePatterns: string[] = [];
    using f = hostGateFixture(repo, {
      run() {
        if (authority === "review rules") {
          privatePatterns = ["docs/"];
        } else {
          f.store.workflowWrite((db, audit) => {
            if (authority === "auto-merge")
              audit.append("goal.auto-merge-set", "goal", f.goalId, {
                autoMerge: "squash",
                workflow: "v2",
                origin: "operator-ui",
              });
            else if (authority === "other Task action")
              audit.append("task.operator-action", "task", otherTaskId, {
                action: "approve",
                origin: "operator-ui",
              });
            else
              db.query(
                "UPDATE project_policy SET policies_json = ? WHERE id = 1",
              ).run(
                JSON.stringify({
                  "goal-registration": "agent",
                  "task-registration": "human",
                  integration: "human",
                }),
              );
          });
        }
        return hostOutcome(0);
      },
    });
    if (authority === "review rules")
      f.store.configureHumanReview(
        Object.assign(() => [], { privatePatterns: () => privatePatterns }),
      );
    const conductor = await implement(f);
    await conductor.tick();
    await f.answer();
    if (authority === "other Task action") {
      const other = f.store.proposeGoal(
        { ...f.store.getGoal(f.goalId)!.content, title: "Other Goal" },
        { kind: "operator" },
      );
      const { goalId } = f.store.decide(other.id, {
        digest: other.digest,
        decision: "approve",
        answerer: { kind: "human" },
      });
      otherTaskId = f.store.listTasks(goalId!)[0]!.id;
    }
    await conductor.tick();
    assert.equal(f.stage().holdReason, "host-check-tampered");
    assert.equal(f.store.hostCheckJob()?.status, "tampered");
  });
}

test("v2 host check refuses operator Goal policy and auto-merge writes during the run", async () => {
  using repo = checkRepository();
  using f = hostGateFixture(repo, {
    run() {
      assert.throws(
        () =>
          f.store.setGoalPolicy(
            f.goalId,
            "integration",
            "human",
            "operator-ui",
          ),
        { code: "host-check-blocked" },
      );
      assert.throws(
        () =>
          f.store.setV2GoalAutoMerge(
            f.goalId,
            "squash",
            f.store.goalAutoMergeConfirmations(f.goalId).squash,
            "operator-ui",
          ),
        { code: "host-check-blocked" },
      );
      assert.throws(
        () =>
          f.store.changeVerification(null, () =>
            assert.fail("verification config changed"),
          ),
        { code: "host-check-blocked" },
      );
      for (const origin of [
        { kind: "operator" },
        { kind: "actor", actor: "Concierge" },
      ] as const)
        assert.throws(
          () =>
            f.store.proposeGoal(
              { ...f.store.getGoal(f.goalId)!.content, title: "During run" },
              origin,
            ),
          { code: "host-check-blocked" },
        );
      return hostOutcome(0);
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  await f.answer();
  await conductor.tick();
  assert.deepEqual(f.order, ["vm", "native"]);
  assert.equal(f.stage().stage, "ai-review");
  assert.equal(f.store.hostCheckJob(), null);
});

for (const advisory of [false, true]) {
  test(`v2 skips ${advisory ? "advisory host Checks" : "host gates outside triggers"}`, async () => {
    using repo = checkRepository();
    using f = hostGateFixture(repo, { advisory, triggers: ["native/"] });
    const conductor = await implement(f);
    await conductor.tick();
    assert.deepEqual(f.order, ["vm"]);
    assert.equal(f.stage().stage, "ai-review");
    assert.equal(f.store.v2HostCheckRequest(f.taskId), null);
    assert.partialDeepStrictEqual(recordedChecks(f)[0], {
      location: "host",
      status: "skipped",
      code: advisory ? "host-check-advisory" : "no-trigger",
    });
    f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage: "check",
      reason: "fixture-repeat-check",
    });
    await conductor.tick();
    assert.deepEqual(f.order, ["vm", "vm"]);
    assert.equal(
      recordedChecks(f).filter(({ location }) => location === "host").length,
      1,
    );
  });
}

for (const scenario of [
  "vm-advisory",
  "vm-gate",
  "host-gate",
  "host-only",
] as const) {
  test(`v2 requires an executed gate with a non-matching ${scenario} trigger`, async () => {
    using repo = checkRepository();
    const triggeredVm = {
      ...vmGate,
      name: "triggered-vm",
      triggers: ["src/"],
      ...(scenario === "vm-advisory" && { mode: "advisory" }),
    };
    using f = hostGateFixture(repo, {
      vmDefinitions:
        scenario === "host-only"
          ? []
          : scenario === "host-gate"
            ? [vmGate]
            : [triggeredVm, vmGate],
      advisory: scenario === "vm-advisory" || scenario === "vm-gate",
      triggers: ["native/"],
    });
    const conductor = await implement(f);
    await conductor.tick();
    const hostOnly = scenario === "host-only";
    assert.equal(f.stage().stage, hostOnly ? "check" : "ai-review");
    assert.equal(f.stage().holdReason, hostOnly ? "gates-skipped" : null);
    assert.deepEqual(f.order, hostOnly ? [] : ["vm"]);
    if (scenario === "vm-advisory") {
      assert.equal(
        recordedChecks(f).some(({ name }) => name === triggeredVm.name),
        false,
      );
      await conductor.tick();
      assert.equal(f.stage().stage, "human-review");
      await conductor.tick();
    }
    const location = scenario.startsWith("host-") ? "host" : "verification-vm";
    const name = location === "host" ? nativeGate.name : triggeredVm.name;
    assert.partialDeepStrictEqual(
      recordedChecks(f).find((run) => run.name === name),
      {
        location,
        status: "skipped",
        code: "no-trigger",
      },
    );
    const events = f.store.listEvents({ subjectId: f.taskId, limit: 40 });
    const finish = events.find(
      ({ kind, data }) =>
        kind === "check.run-finished" &&
        (data as { name?: string }).name === name,
    );
    assert.partialDeepStrictEqual(finish?.data, {
      status: "skipped",
      code: "no-trigger",
    });
    assert.ok(!Object.hasOwn(finish?.data as object, "changedPaths"));
    const passed = events.find(({ kind }) => kind === "task.checks-passed");
    if (hostOnly) {
      assert.equal(passed, undefined);
    } else {
      assert.ok(passed);
      const { base, head, checkDefinitionVersion, reviewRuleVersion } =
        passed.data as {
          base: string;
          head: string;
          checkDefinitionVersion: string;
          reviewRuleVersion: string;
        };
      const skipBinding = f.store.workflowRead(
        (db) =>
          db
            .query<{ digest: string }>(
              `SELECT json_extract(result_json, '$.bindingDigest') AS digest
          FROM check_runs WHERE task_id = ? AND check_name = ? AND status = 'skipped'`,
            )
            .get(f.taskId, name)?.digest,
      );
      assert.equal(
        skipBinding,
        contentDigest({
          base,
          head,
          checkDefinitionVersion,
          reviewRuleVersion,
        }),
      );
      if (scenario === "vm-advisory") {
        assert.ok(!Object.hasOwn(passed.data as object, "skippedGates"));
      } else {
        assert.partialDeepStrictEqual(passed.data, {
          gates: [vmGate.name],
          skippedGates: [name],
        });
        assert.deepEqual(
          f.store.workflowRead((db) => v2TaskPullRequestCheck(db, f.stage())),
          {
            status: "passed",
            result: `- ${vmGate.name}: passed\n- ${name}: skipped (no-trigger)`,
          },
        );
      }
    }
    assert.equal(
      events.filter(({ kind }) => kind === "check.vm-authorized").length,
      f.order.length,
    );
  });
}

test("advisory VM Checks wait for idle capacity and survive a scheduler restart", async () => {
  using repo = checkRepository();
  let idleSlot = false;
  let interruptFirstRun = true;
  const started = Promise.withResolvers<void>();
  const commands: string[] = [];
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: {
      gitDir: repo.gitDir,
      readLocal: () => ({
        checks: parseChecksConfig(
          {
            definitions: [
              vmGate,
              { ...vmGate, name: "advice", mode: "advisory", argv: ["advice"] },
            ],
          },
          "local",
        ),
      }),
    },
    allowAdvisorySlot: () => idleSlot,
    async runCheck({ command }) {
      commands.push(command.argv[0]!);
      if (command.argv[0] === "advice" && interruptFirstRun) {
        interruptFirstRun = false;
        const interrupted = Promise.withResolvers<void>();
        command.signal.addEventListener("abort", () => interrupted.resolve(), {
          once: true,
        });
        started.resolve();
        await interrupted.promise;
      }
      return checkExit(command.argv[0] === "advice" ? 1 : 0);
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  assert.equal(f.stage().stage, "ai-review");
  assert.deepEqual(commands, ["test-fixture"]);
  await conductor.tick();
  assert.equal(f.stage().stage, "human-review");
  assert.equal(await conductor.tick(), false);
  assert.deepEqual(commands, ["test-fixture"]);
  await conductor.stop();

  using reopened = openTestStore(f.filename);
  const restarted = f.conductor(reopened.store, undefined, true);
  assert.equal(restarted.hasPendingAdvisoryChecks, true);
  idleSlot = true;
  assert.equal(await restarted.tick(), true);
  await started.promise;
  await restarted.stop();
  assert.equal(f.slotHeld(), false);

  const resumed = f.conductor(reopened.store);
  assert.equal(await resumed.tick(), true);
  assert.equal(reopened.store.v2Task(f.taskId)?.stage, "human-review");
  assert.equal(await resumed.tick(), false);
  assert.deepEqual(commands, ["test-fixture", "advice", "advice"]);
  assert.deepEqual(
    recordedChecks(f).map(({ mode, status }) => [mode, status]),
    [
      ["gate", "passed"],
      ["advisory", "interrupted"],
      ["advisory", "failed"],
    ],
  );
  reopened.store.workflowWrite((_db, audit) => {
    audit.append("check.advisory-notice", "task", f.taskId, {
      head: repo.candidatePin.candidate,
      name: "advice",
      code: "check-failed",
    });
  });
  const [notice, duplicate] = advisoryNotices(f);
  assert.equal(duplicate, undefined);
  assert.equal(notice?.weight, "info");
  assert.match(notice?.title ?? "", /助言検査/);
  assert.ok(
    reopened.store
      .taskTimelineEvents(f.taskId)
      .events.some(
        ({ kind, data }) =>
          kind === "check.advisory-notice" && data.code === "check-failed",
      ),
  );
});

function advisoryChecksConfig(gitDir: string, flaky?: "retry-once") {
  return {
    gitDir,
    readLocal: () => ({
      checks: parseChecksConfig(
        {
          definitions: [
            vmGate,
            {
              ...vmGate,
              name: "advice",
              mode: "advisory",
              argv: ["advice"],
              ...(flaky && { flaky }),
            },
          ],
        },
        "local",
      ),
    }),
  };
}

function advisoryNotices(f: ReturnType<typeof fixture>, now = Date.now()) {
  return projectInbox({ store: f.store, target: "test" }, { now }).filter(
    ({ kind }) => kind === "task-v2-advisory-notice",
  );
}

test("acknowledging one advisory notice leaves another notice actionable", () => {
  using f = fixture();
  const [first, second] = f.store.workflowWrite((_db, audit) => [
    audit.append("check.advisory-notice", "task", f.taskId, {
      head: candidate,
      name: "advice-one",
      code: "credential-leak",
      requiresAcknowledgement: true,
    }),
    audit.append("check.advisory-notice", "task", f.taskId, {
      head: candidate,
      name: "advice-two",
      code: "credential-leak",
      requiresAcknowledgement: true,
    }),
  ]);

  assert.equal(f.store.acknowledgeAdvisoryNotice(first), true);
  const actionable = advisoryNotices(f).filter(
    ({ weight, state }) => weight === "action" && state === "open",
  );
  assert.equal(actionable.length, 1);
  assert.equal(actionable[0]?.id, `task-v2-advisory-notice:${second}`);
});

test("an unacknowledged advisory notice wins deduplication over an older info notice", () => {
  using f = fixture();
  const sticky = f.store.workflowWrite((_db, audit) => {
    const data = { head: candidate, name: "advice", code: "credential-leak" };
    audit.append("check.advisory-notice", "task", f.taskId, data);
    return audit.append("check.advisory-notice", "task", f.taskId, {
      ...data,
      requiresAcknowledgement: true,
    });
  });
  const notices = advisoryNotices(f);
  assert.equal(notices.length, 1);
  assert.partialDeepStrictEqual(notices[0], {
    id: `task-v2-advisory-notice:${sticky}`,
    weight: "action",
    state: "open",
  });
});

test("legacy seen rows and failed audit writes cannot acknowledge advisory notices", () => {
  using f = fixture();
  const eventId = f.store.workflowWrite((db, audit) => {
    const id = audit.append("check.advisory-notice", "task", f.taskId, {
      head: candidate,
      name: "advice",
      code: "credential-leak",
      requiresAcknowledgement: true,
    });
    db.query("INSERT INTO inbox_seen VALUES (?)").run(
      `task-v2-advisory-notice:${id}`,
    );
    db.exec(`CREATE TEMP TRIGGER reject_advisory_acknowledgement BEFORE INSERT ON events
      WHEN NEW.kind = 'check.advisory-notice-acknowledged'
      BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`);
    return id;
  });
  assert.partialDeepStrictEqual(advisoryNotices(f), [
    {
      id: `task-v2-advisory-notice:${eventId}`,
      weight: "action",
      state: "open",
    },
  ]);
  assert.throws(() => f.store.acknowledgeAdvisoryNotice(eventId), {
    code: "write-failed",
  });
  assert.partialDeepStrictEqual(advisoryNotices(f), [
    {
      id: `task-v2-advisory-notice:${eventId}`,
      weight: "action",
      state: "open",
    },
  ]);
});

test("a Planner correction fences the advisory Check and keeps its credential notice until acknowledged", async () => {
  await checkPlannerOverturnAdvisoryNotice(false);
});

test("an overlapping Reviewer settles before the advisory Check records a Planner correction's credential notice", async () => {
  await checkPlannerOverturnAdvisoryNotice(true);
});

async function checkPlannerOverturnAdvisoryNotice(overlap: boolean) {
  using repo = checkRepository();
  const started = Promise.withResolvers<ConductorExecution>();
  const verdict = Promise.withResolvers<ExecResult>();
  const reviewStarted = Promise.withResolvers<void>();
  const reviewFinished = Promise.withResolvers<void>();
  const options: Options = {
    allowConcurrentSlots: overlap,
    candidatePin: repo.candidatePin,
    checkConfiguration: advisoryChecksConfig(repo.gitDir),
    questions: [routineQuestion],
    plannerQuestion: async () => plannerAnswer(),
    async runCheck({ command }) {
      if (command.argv[0] !== "advice") return checkExit();
      started.resolve(f.store.requireConductorExecution());
      return verdict.promise;
    },
  };
  using f = fixture(options);
  const conductor = f.conductor(undefined, undefined, true);
  const foreground = f.conductor(undefined, undefined, true);
  try {
    for (let i = 0; i < 6; i++) await conductor.tickAndWait();
    assert.equal(f.stage().stage, "human-review");
    f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage: "human-review",
      reason: "fixture-pr",
      prNumber: 1,
    });
    assert.equal(conductor.hasPendingAdvisoryChecks, true);
    assert.equal(await conductor.tick(), true);
    const advisory = await started.promise;
    assert.equal(
      f.store.workflowRead((db) => advisory.mismatch(db)),
      undefined,
    );
    let reviewer: string | undefined;
    if (overlap) {
      f.store.transitionV2Task(f.taskId, f.stage().revision, {
        stage: "ai-review",
        reason: "fixture-rerun-review",
        journalAttempt: f.stage().journalAttempt + 1,
      });
      options.runReview = async () => {
        reviewStarted.resolve();
        await reviewFinished.promise;
      };
      assert.equal(await foreground.tick(), true);
      reviewer = foreground.executions[0]?.executionId;
      assert.ok(reviewer);
      await Promise.race([
        reviewStarted.promise,
        foreground.waitForCompletion(reviewer).then(() => {
          assert.fail("Reviewer settled before the fixture ran");
        }),
      ]);
    }
    const [answer] = f.store.plannerAnswerHistory().entries;
    assert.ok(answer?.canOverturn);
    assert.deepEqual(
      await dispatchPolicy(f.store, "decision.overturnPlannerAnswer", {
        taskRef: answer.taskRef,
        answerEventId: answer.answerEventId,
        expectedRevision: answer.revision,
        text: "Use descending order.",
      }),
      { result: { delivery: "pending" } },
    );
    assert.equal(f.stage().holdReason, "planner-overturn-pending");
    assert.equal(
      f.store.workflowRead((db) => advisory.mismatch(db)),
      "task-version-changed",
    );
    assert.equal(conductor.hasPendingAdvisoryChecks, false);
    if (reviewer) {
      reviewFinished.resolve();
      await foreground.waitForCompletion(reviewer);
    }
    verdict.resolve(checkExit(0, `Bearer ${"x".repeat(24)}`));
    await conductor.waitForCompletion(advisory.id);
    assert.partialDeepStrictEqual(f.stage(), {
      stage: "implement",
      holdReason: null,
      roundTrips: 1,
    });
    const audit = f.store
      .listEvents({ subjectId: f.taskId, limit: 40 })
      .find(({ kind }) => kind === "check.advisory-notice");
    assert.partialDeepStrictEqual(audit?.data, {
      code: "credential-leak",
      head: repo.candidatePin.candidate,
      prNumber: 1,
      requiresAcknowledgement: true,
    });
    const [notice] = advisoryNotices(f);
    assert.ok(notice);
    assert.partialDeepStrictEqual(notice, { prNumber: 1, weight: "action" });
    const expired = Date.parse(notice.at!) + 8 * 24 * 60 * 60 * 1000;
    assert.deepEqual(advisoryNotices(f, expired), [notice]);
    const noticeEventId = notice.id.slice("task-v2-advisory-notice:".length);
    assert.equal(f.store.acknowledgeAdvisoryNotice(noticeEventId), true);
    assert.equal(advisoryNotices(f)[0]?.state, "seen");
    assert.deepEqual(advisoryNotices(f, expired), []);
  } finally {
    reviewFinished.resolve();
    verdict.resolve(checkExit());
    await Promise.all([conductor.stop(), foreground.stop()]);
  }
}

for (const retryExit of [0, 1] as const) {
  const status = retryExit === 0 ? "passed" : "failed";
  test(`a flaky advisory Check reports its final result when the retry ${status === "passed" ? "passes" : "fails"}`, async () => {
    using repo = checkRepository();
    let attempts = 0;
    using f = fixture({
      candidatePin: repo.candidatePin,
      checkConfiguration: advisoryChecksConfig(repo.gitDir, "retry-once"),
      async runCheck({ command }) {
        if (command.argv[0] !== "advice") return checkExit();
        return checkExit(++attempts === 1 ? 1 : retryExit);
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    await conductor.tick();
    assert.equal(await conductor.tick(), true);
    assert.equal(await conductor.tick(), false);
    assert.equal(attempts, 2);
    assert.equal(f.stage().holdReason, null);
    assert.deepEqual(
      recordedChecks(f)
        .filter(({ mode }) => mode === "advisory")
        .map(({ status, rerun }) => [status, rerun]),
      [
        ["failed", 0],
        [status, 1],
      ],
    );
    const timeline = f.store.taskTimelineEvents(f.taskId).events;
    assert.ok(
      timeline.some(
        ({ kind, data }) =>
          kind === "check.run-finished" &&
          data.name === "advice" &&
          data.status === "failed",
      ),
    );
    const notices = timeline.filter(
      ({ kind }) => kind === "check.advisory-notice",
    );
    assert.equal(notices.length, retryExit);
    assert.equal(advisoryNotices(f).length, retryExit);
    if (retryExit === 0) {
      f.store.workflowWrite((_db, audit) =>
        audit.append("check.advisory-notice", "task", f.taskId, {
          head: repo.candidatePin.candidate,
          name: "advice",
          code: "check-failed",
          retry: true,
        }),
      );
      assert.deepEqual(advisoryNotices(f), []);
    }
  });
}

test("a flaky advisory Check resumes only the retry after restart", async () => {
  using repo = checkRepository();
  const retryStarted = Promise.withResolvers<void>();
  let attempts = 0;
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: advisoryChecksConfig(repo.gitDir, "retry-once"),
    async runCheck({ command }) {
      if (command.argv[0] !== "advice") return checkExit();
      if (++attempts === 1) return checkExit(1);
      if (attempts === 2) {
        await new Promise<void>((resolve) => {
          command.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
          retryStarted.resolve();
        });
      }
      return checkExit();
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  await conductor.tick();
  const background = f.conductor(f.store, undefined, true);
  assert.equal(await background.tick(), true);
  await retryStarted.promise;
  assert.equal(attempts, 2);
  assert.deepEqual(advisoryNotices(f), []);
  await background.stop();
  assert.deepEqual(advisoryNotices(f), []);

  using reopened = openTestStore(f.filename);
  const restarted = f.conductor(reopened.store);
  assert.equal(restarted.hasPendingAdvisoryChecks, true);
  assert.equal(await restarted.tick(), true);
  assert.equal(await restarted.tick(), false);
  assert.equal(attempts, 3);
  assert.equal(reopened.store.v2Task(f.taskId)?.holdReason, null);
  assert.deepEqual(
    recordedChecks(f)
      .filter(({ mode }) => mode === "advisory")
      .map(({ status, rerun }) => [status, rerun]),
    [
      ["failed", 0],
      ["interrupted", 1],
      ["passed", 1],
    ],
  );
  assert.deepEqual(advisoryNotices(f), []);
});

for (const scenario of [
  "human-review",
  "merge-queue",
  "different-head",
  "different-digest",
  "done",
  "withdraw-pending",
  "withdrawn",
  "goal-discard",
  "goal-discard-with-merge-intent",
  "merged-unbound",
] as const) {
  test(`automatic resume parity: advisory credential boundary respects the current Task state in ${scenario}`, async () => {
    using repo = checkRepository();
    const verdict = Promise.withResolvers<ExecResult>();
    const started =
      Promise.withResolvers<
        NonNullable<typeof f.store.currentConductorExecution>
      >();
    using f = fixture({
      candidatePin: repo.candidatePin,
      checkConfiguration: advisoryChecksConfig(repo.gitDir),
      async runCheck({ command }) {
        if (command.argv[0] !== "advice") return checkExit();
        assert.ok(f.store.currentConductorExecution);
        started.resolve(f.store.currentConductorExecution);
        return verdict.promise;
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    await conductor.tick();
    f.store.transitionV2Task(f.taskId, f.stage().revision, {
      stage: "human-review",
      reason: "fixture-pr",
      prNumber: 1,
    });
    const background = f.conductor(f.store, undefined, true);
    assert.equal(await background.tick(), true);
    const execution = await started.promise;
    const active = background.executions[0]!;
    try {
      if (
        scenario === "merge-queue" ||
        scenario === "goal-discard-with-merge-intent"
      )
        f.store.transitionV2Task(f.taskId, f.stage().revision, {
          stage: "merge-queue",
          reason: "fixture-review-approved",
          prNumber: 1,
        });
      if (scenario === "done")
        f.store.transitionV2Task(f.taskId, f.stage().revision, {
          stage: "done",
          reason: "fixture-merged",
        });
      if (scenario === "different-head" || scenario === "different-digest")
        f.store.transitionV2Task(f.taskId, f.stage().revision, {
          stage: "human-review",
          reason: "fixture-candidate-update",
          ...(scenario === "different-head"
            ? { candidateCommit: repo.sameTreeHead() }
            : { candidateDigest: "f".repeat(64) }),
        });
      if (scenario === "merged-unbound")
        f.store.transitionV2Task(f.taskId, f.stage().revision, {
          stage: "human-review",
          reason: "merged-unbound",
          holdReason: "merged-unbound",
        });
      if (scenario === "withdraw-pending")
        f.store.operatorV2TaskAction(
          f.taskId,
          f.stage().revision,
          "withdraw",
          "operator-ui",
        );
      if (scenario === "withdrawn")
        f.store.transitionV2Task(f.taskId, f.stage().revision, {
          stage: "withdrawn",
          reason: "fixture-withdrawn",
        });
      if (scenario === "goal-discard-with-merge-intent")
        f.store.workflowWrite((_db, audit) =>
          audit.append("task.publish-authorized", "task", f.taskId, {
            step: "merge",
            operationId: randomUUID(),
            number: 1,
            method: "squash",
            base: repo.candidatePin.base,
            head: repo.candidatePin.candidate,
            destination: {
              remote: "origin",
              repository: "example/docs",
              base: "main",
              branch: "ab/fixture",
            },
          }),
        );
      if (
        scenario === "goal-discard" ||
        scenario === "goal-discard-with-merge-intent"
      ) {
        const goal = f.store.getGoal(f.goalId)!;
        assert.equal(
          f.store.discardV2Goal(goal.id, goal.ref, "operator-ui").status,
          "discarding",
        );
        assert.equal(
          f.stage().holdReason,
          scenario === "goal-discard" ? "withdraw-pending" : null,
        );
        background.yieldAdvisorySlot();
      }

      if (scenario === "different-head") {
        assert.throws(
          () =>
            f.store.runConductorExecution(execution, () =>
              startAdvisoryEnvironment(f.store, f.taskId),
            ),
          StaleConductorExecution,
        );
      }
      const before = f.stage();
      const code =
        scenario === "merge-queue" || scenario === "done"
          ? "scan-incomplete"
          : "credential-leak";
      if (code === "scan-incomplete")
        verdict.reject(new CredentialScanIncomplete());
      else verdict.resolve(checkExit(0, `Bearer ${"x".repeat(24)}`));
      await background.waitForCompletion(active.executionId);

      if (scenario === "human-review" || scenario === "merge-queue") {
        const held = f.stage();
        assert.partialDeepStrictEqual(held, {
          stage: "check",
          holdReason: code,
        });
        assert.throws(
          () => f.store.resumeV2Task(f.taskId, held.revision, "operator-ui"),
          {
            code: "invalid-transition",
          },
        );
        assert.deepEqual(f.stage(), held);
      } else {
        assert.deepEqual(f.stage(), before);
      }
      assert.equal(f.stage().roundTrips, 0);
      automaticResumeSnapshot("Advisory " + scenario, {
        before: {
          stage: before.stage,
          holdReason: before.holdReason,
          revision: before.revision,
        },
        after: {
          stage: f.stage().stage,
          holdReason: f.stage().holdReason,
          revision: f.stage().revision,
        },
        stageEvents: f
          .stageEvents()
          .filter((event) => event.revision > before.revision)
          .map(({ from, to, reason, hold, revision, attempt }) => ({
            from,
            to,
            reason,
            hold,
            revision,
            attempt,
          })),
      });
      const sticky = [
        "done",
        "withdraw-pending",
        "withdrawn",
        "goal-discard",
        "goal-discard-with-merge-intent",
        "merged-unbound",
      ].includes(scenario);
      const [notice, duplicate] = advisoryNotices(f);
      assert.ok(notice);
      assert.equal(duplicate, undefined);
      assert.equal(notice.weight, sticky ? "action" : "info");
      assert.equal(notice.subject.taskId, f.taskId);
      assert.match(notice.title, /認証情報/);
      assert.ok(notice.title.includes(code));
      assert.ok(notice.title.includes("advice"));
      assert.ok(!JSON.stringify(notice).includes("x".repeat(24)));
      const expired = Date.parse(notice.at!) + 8 * 24 * 60 * 60 * 1000;
      if (sticky) {
        assert.equal(notice.prNumber, 1);
        assert.match(notice.title, /PR #1/);
        assert.deepEqual(advisoryNotices(f, expired), [notice]);
        f.store.markInboxSeen([notice.id]);
        assert.deepEqual(advisoryNotices(f, expired), [notice]);
        const noticeEventId = notice.id.slice(
          "task-v2-advisory-notice:".length,
        );
        assert.equal(f.store.acknowledgeAdvisoryNotice(noticeEventId), true);
        assert.equal(f.store.acknowledgeAdvisoryNotice(noticeEventId), true);
        assert.partialDeepStrictEqual(advisoryNotices(f)[0], {
          state: "seen",
          weight: "info",
        });
        const acknowledgements = f.store
          .listEvents({ subjectId: f.taskId, limit: 40 })
          .filter(({ kind }) => kind === "check.advisory-notice-acknowledged");
        assert.equal(acknowledgements.length, 1);
        assert.ok(
          Date.parse(acknowledgements[0]!.at) >= Date.parse(notice.at!),
        );
        assert.partialDeepStrictEqual(acknowledgements[0], {
          subjectId: f.taskId,
          data: { noticeEventId, origin: "operator-ui" },
        });
      }
      assert.deepEqual(advisoryNotices(f, expired), []);
      assert.equal(recordedChecks(f).at(-1)?.code, code);
      const finished = f.store
        .listEvents({ subjectId: f.taskId, limit: 40 })
        .find(({ kind }) => kind === "conductor.execution-finished")?.data;
      assert.partialDeepStrictEqual(finished, { boundaryReason: code });
      if (
        scenario === "different-head" ||
        scenario === "goal-discard-with-merge-intent"
      )
        assert.partialDeepStrictEqual(finished, {
          outcome: "discarded",
          reason: "task-version-changed",
        });
    } finally {
      verdict.resolve(checkExit());
      await background.stop();
    }
  });
}

test("a live advisory environment yields when the same Task starts AI review", async () => {
  using repo = checkRepository();
  const started = Promise.withResolvers<string>();
  const options: Options = {
    candidatePin: repo.candidatePin,
    checkConfiguration: advisoryChecksConfig(repo.gitDir),
    async runCheck({ command }) {
      if (command.argv[0] !== "advice") return checkExit();
      const id = startAdvisoryEnvironment(f.store, f.taskId);
      try {
        const interrupted = Promise.withResolvers<void>();
        command.signal.addEventListener("abort", () => interrupted.resolve(), {
          once: true,
        });
        started.resolve(id);
        await interrupted.promise;
        return checkExit();
      } finally {
        f.store.finishExecution(id, "failed", { code: "interrupted" });
      }
    },
  };
  using f = fixture(options);
  const conductor = await implement(f);
  await conductor.tick();
  await conductor.tick();
  const background = f.conductor(f.store, undefined, true);
  assert.equal(await background.tick(), true);
  const environment = await started.promise;
  const active = background.executions[0]!;
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "ai-review",
    reason: "operator-resume",
    journalAttempt: f.stage().journalAttempt + 1,
  });
  assert.equal(f.store.getExecution(environment)?.status, "running");
  assert.equal(f.store.nextStartableV2Task()?.taskId, f.taskId);
  options.noSlot = true;
  await background.tick();
  await background.waitForCompletion(active.executionId);
  options.noSlot = false;
  await background.tickAndWait();
  assert.equal(f.stage().stage, "human-review");
  assert.equal(recordedChecks(f).at(-1)?.status, "interrupted");
});

test("an unexpected advisory preparation failure leaves another Task runnable", async () => {
  using repo = checkRepository();
  let failOpen = false;
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: advisoryChecksConfig(repo.gitDir),
    async onOpen() {
      if (failOpen) throw new Error("fixture journal IO failed");
    },
    async runCheck() {
      return checkExit();
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  await conductor.tick();
  failOpen = true;
  assert.equal(await conductor.tick(), true);
  assert.equal(f.stage().stage, "human-review");
  const [notice, duplicate] = advisoryNotices(f);
  assert.equal(duplicate, undefined);
  assert.equal(notice?.weight, "info");
  assert.match(notice?.title ?? "", /助言検査「advice」で準備に失敗しました$/);
  failOpen = false;
  const goal = approveAnotherGoal(f, "Task after advisory preparation failure");
  const [other] = f.store.listTasks(goal);
  await conductor.tick();
  assert.equal(f.store.v2Task(other!.id)?.stage, "implement");
});

test("a completed advisory Check is reused for a new head with the same tree", async () => {
  using repo = checkRepository();
  using f = hostGateFixture(repo, {
    vmDefinitions: [vmGate, { ...vmGate, name: "advice", mode: "advisory" }],
    advisory: true,
  });
  const conductor = await implement(f);
  await conductor.tick();
  await conductor.tick();
  await conductor.tick();
  assert.deepEqual(f.order, ["vm", "vm"]);

  const head = repo.sameTreeHead();
  const queued = f.store
    .listEvents({ subjectId: f.taskId, limit: 100 })
    .find(({ kind }) => kind === "check.advisory-queued");
  assert.ok(queued);
  const old = queued.data as { binding: Record<string, unknown> };
  const state = f.stage();
  f.store.transitionV2Task(f.taskId, state.revision, {
    stage: "human-review",
    reason: "fixture-candidate-update",
    candidateCommit: head,
    holdReason: state.holdReason,
  });
  f.store.workflowWrite((_db, audit) =>
    audit.append("check.advisory-queued", "task", f.taskId, {
      ...old,
      binding: { ...old.binding, head },
    }),
  );
  assert.equal(await conductor.tick(), true);
  assert.deepEqual(f.order, ["vm", "vm"]);
  assert.ok(
    f.store
      .listEvents({ subjectId: f.taskId, limit: 20 })
      .some(
        ({ kind, data }) =>
          kind === "check.advisory-settled" &&
          (data as { status?: string }).status === "reused",
      ),
  );
});

test("a reused advisory credential finding stops a new head with the same tree", async () => {
  using repo = checkRepository();
  let attempts = 0;
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: advisoryChecksConfig(repo.gitDir),
    async runCheck({ command }) {
      if (command.argv[0] !== "advice") return checkExit();
      attempts++;
      return checkExit(0, `Bearer ${"x".repeat(24)}`);
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  await conductor.tick();
  assert.equal(await conductor.tick(), true);
  assert.equal(f.stage().holdReason, "credential-leak");
  const queued = f.store
    .listEvents({ subjectId: f.taskId, limit: 60 })
    .find(({ kind }) => kind === "check.advisory-queued");
  assert.ok(queued);
  const old = queued.data as { binding: Record<string, unknown> };
  const head = repo.sameTreeHead();
  assert.notEqual(head, old.binding.head);
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "human-review",
    reason: "fixture-candidate-update",
    candidateCommit: head,
    holdReason: null,
  });
  f.store.workflowWrite((_db, audit) =>
    audit.append("check.advisory-queued", "task", f.taskId, {
      ...old,
      binding: { ...old.binding, head },
    }),
  );
  assert.equal(await conductor.tick(), true);
  assert.equal(attempts, 1);
  assert.partialDeepStrictEqual(f.stage(), {
    stage: "check",
    candidateCommit: head,
    holdReason: "credential-leak",
  });
  const events = f.store.listEvents({ subjectId: f.taskId, limit: 30 });
  assert.partialDeepStrictEqual(
    events.find(({ kind }) => kind === "check.advisory-settled")?.data,
    { status: "reused", head },
  );
  assert.partialDeepStrictEqual(
    events.find(({ kind }) => kind === "check.advisory-notice")?.data,
    { code: "credential-leak", name: "advice", head },
  );
});

test("an advisory Check cannot open its workspace if effect authorization audit fails", async () => {
  using repo = checkRepository();
  let monitor = false;
  let opens = 0;
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: advisoryChecksConfig(repo.gitDir),
    async onOpen() {
      if (monitor) opens++;
    },
    async runCheck() {
      return checkExit();
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  await conductor.tick();
  const before = f.stage();
  const runs = recordedChecks(f);
  monitor = true;
  f.store.workflowRead((db) =>
    db.exec(`CREATE TEMP TRIGGER reject_advisory_authorization BEFORE INSERT ON events
      WHEN NEW.kind = 'conductor.effect-authorized'
      BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
  );
  await assert.rejects(conductor.tick(), { code: "write-failed" });
  assert.equal(opens, 0);
  using reopened = openTestStore(f.filename);
  assert.deepEqual(reopened.store.v2Task(f.taskId), before);
  assert.deepEqual(
    recordedChecks({ taskId: f.taskId, store: reopened.store }),
    runs,
  );
});

test("a stage record malformed during Advisory rolls back the notice and Check settlement", async () => {
  using repo = checkRepository();
  let executionId: string | undefined;
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: advisoryChecksConfig(repo.gitDir),
    async runCheck({ command }) {
      if (command.argv[0] !== "advice") return checkExit();
      executionId = f.store.requireConductorExecution().id;
      corruptStageCollisions(f.store, f.taskId);
      return checkExit(0, `Bearer ${"x".repeat(24)}`);
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  await conductor.tick();
  const saved = f.stage();
  await conductor.tick();

  assert.ok(executionId);
  assert.deepEqual(f.stage(), { ...saved, collisions: -1 });
  assert.deepEqual(advisoryNotices(f), []);
  assert.deepEqual(recoveryEvents(f, "check.advisory-settled"), []);
  assert.partialDeepStrictEqual(recordedChecks(f).at(-1), {
    mode: "advisory",
    status: "running",
  });
  assertStageWriteRejected(f, executionId);
  assert.equal(conductor.hasPendingAdvisoryChecks, false);
});

test("an advisory boundary audit failure rolls back the finding and Task transition", async () => {
  using repo = checkRepository();
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: advisoryChecksConfig(repo.gitDir),
    async runCheck({ command }) {
      return command.argv[0] === "advice"
        ? checkExit(0, `Bearer ${"x".repeat(24)}`)
        : checkExit();
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  await conductor.tick();
  const before = f.stage();
  f.store.workflowRead((db) =>
    db.exec(`CREATE TEMP TRIGGER reject_advisory_notice BEFORE INSERT ON events
      WHEN NEW.kind = 'check.advisory-notice'
      BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
  );
  await assert.rejects(conductor.tick(), { code: "write-failed" });

  using reopened = openTestStore(f.filename);
  assert.deepEqual(reopened.store.v2Task(f.taskId), before);
  assert.partialDeepStrictEqual(
    recordedChecks({ taskId: f.taskId, store: reopened.store }).at(-1),
    { mode: "advisory", status: "running", code: null },
  );
  assert.equal(f.conductor(reopened.store).hasPendingAdvisoryChecks, true);
});

test("an advisory environment requires a running attempt in its own reservation", async () => {
  using repo = checkRepository();
  let testAdmission = false;
  let rejected = false;
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: advisoryChecksConfig(repo.gitDir),
    async onOpen() {
      if (!testAdmission) return;
      assert.equal(
        f.store.currentConductorExecution?.target.work,
        "advisory-check",
      );
      assert.throws(() => startAdvisoryEnvironment(f.store, f.taskId), {
        code: "invalid-transition",
      });
      rejected = true;
    },
    async runCheck({ command }) {
      if (command.argv[0] === "advice") {
        const input = {
          actor: "Executor",
          mode: "advisory-check",
          requestedBy: { kind: "host" },
          taskId: f.taskId,
        } as const;
        assert.throws(() => f.store.createExecution(input), {
          code: "invalid-transition",
        });
        const id = startAdvisoryEnvironment(f.store, f.taskId);
        f.store.finishExecution(id, "succeeded", {});
      }
      return checkExit();
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  await conductor.tick();
  testAdmission = true;
  assert.equal(await conductor.tick(), true);
  assert.equal(rejected, true);
  assert.equal(recordedChecks(f).at(-1)?.status, "passed");
});

test("advisory execution creation checks its v2 Task and active reservation guards", async () => {
  using repo = checkRepository();
  let guardChecks = false;
  let guardChecksReached = false;
  let guardError: unknown;
  using f = fixture({
    candidatePin: repo.candidatePin,
    checkConfiguration: advisoryChecksConfig(repo.gitDir),
    async runCheck({ command }) {
      if (command.argv[0] !== "advice" || !guardChecks) return checkExit();
      guardChecksReached = true;
      try {
        const execution = f.store.currentConductorExecution;
        assert.ok(execution);
        const request = {
          actor: "Reviewer",
          mode: "advisory-check",
          requestedBy: { kind: "host" },
          taskId: f.taskId,
        } as const;

        // A valid request proves the reservation has its live advisory-attempt row.
        const id = startAdvisoryEnvironment(f.store, f.taskId);
        f.store.finishExecution(id, "succeeded", {});

        assert.throws(
          () =>
            f.store.createExecution({
              ...request,
              requestedBy: { kind: "operator" },
            }),
          { code: "invalid-transition" },
        );
        const target = execution.target;
        (target as { work: string }).work = "stage";
        assert.throws(() => f.store.createExecution(request), {
          code: "invalid-transition",
        });
        (target as { work: string }).work = "advisory-check";

        (execution as { subjectId: string }).subjectId = "another-task";
        assert.throws(() => f.store.createExecution(request), {
          code: "invalid-transition",
        });

        f.store.configureWorkflow("v1");
        const legacyGoal = registerFixtureGoal(f, "Legacy advisory guard");
        const legacyTask = registerFixtureTask(f, legacyGoal, "Legacy Task");
        // A v1 Task cannot own an advisory reservation. Even if this guard is
        // removed, the later running-attempt query rejects its missing attempt.
        (execution as { subjectId: string }).subjectId = legacyTask;
        assert.equal(f.store.v2Task(legacyTask), null);
        assert.throws(
          () => f.store.createExecution({ ...request, taskId: legacyTask }),
          { code: "invalid-transition" },
        );
        (execution as { subjectId: string }).subjectId = f.taskId;
        f.store.configureWorkflow("v2");
      } catch (error) {
        guardError = error;
      }
      return checkExit();
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  await conductor.tick();
  guardChecks = true;
  assert.equal(await conductor.tick(), true);
  assert.equal(guardChecksReached, true);
  assert.equal(guardError, undefined);
});

test("an advisory Check waits while a foreground turn is parked without a VM lease", async () => {
  using repo = checkRepository();
  let advisorySlotRequests = 0;
  const options: Options = {
    candidatePin: repo.candidatePin,
    checkConfiguration: advisoryChecksConfig(repo.gitDir),
    vmSlots: 2,
    allowAdvisorySlot() {
      advisorySlotRequests++;
      return true;
    },
    async runCheck() {
      return checkExit();
    },
  };
  using f = fixture(options);
  const conductor = await implement(f);
  await conductor.tick();
  await conductor.tick();
  approveAnotherGoal(f, "A foreground Task waiting for a VM");
  const background = f.conductor(f.store, undefined, true);
  try {
    await background.tickAndWait();
    options.noSlot = true;
    assert.equal(await background.tick(), true);
    await setImmediate();
    assert.deepEqual(
      background.executions.map(({ work, status }) => [work, status]),
      [["stage", "waiting-for-slot"]],
    );
    assert.equal(background.hasPendingAdvisoryChecks, true);
    assert.equal(await background.tick(), false);
    assert.equal(advisorySlotRequests, 0);
  } finally {
    await background.stop();
  }
});

for (const [name, change] of [
  ["head", { candidateCommit: candidate }],
  ["base", { baseMainCommit: base }],
  ["candidate digest", { candidateDigest: "f".repeat(64) }],
  ["Check digest", { checkDigest }],
  ["credential-leak hold", { holdReason: "credential-leak" }],
  ["scan-incomplete hold", { holdReason: "scan-incomplete" }],
  ["unknown-stop hold", { holdReason: "unknown-stop" }],
  ["stage", { stage: "check" }],
  ["Goal discard", null],
] as const) {
  test(`queued advisory Checks exclude a Task with changed ${name}`, async () => {
    using repo = checkRepository();
    using f = fixture({
      candidatePin: repo.candidatePin,
      checkConfiguration: advisoryChecksConfig(repo.gitDir),
      async runCheck() {
        return checkExit();
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    await conductor.tick();
    const names = () =>
      f.store.workflowRead((db) => pendingAdvisoryCheckNames(db, f.taskId));
    assert.equal(f.stage().stage, "human-review");
    assert.equal(conductor.hasPendingAdvisoryChecks, true);
    assert.deepEqual(names(), ["advice"]);
    const state = f.stage();
    if (change)
      f.store.transitionV2Task(f.taskId, state.revision, {
        stage: state.stage,
        reason: "fixture-advisory-ineligible",
        ...change,
      });
    else
      f.store.workflowWrite((_db, audit) =>
        audit.append("goal.discard-authorized", "goal", f.goalId, {
          origin: "operator-ui",
          workflow: "v2",
        }),
      );
    assert.deepEqual(names(), []);
    assert.equal(conductor.hasPendingAdvisoryChecks, false);
  });
}

test("an advisory for a replaced candidate never takes a slot", async () => {
  using repo = checkRepository();
  using f = hostGateFixture(repo, {
    vmDefinitions: [vmGate, { ...vmGate, name: "advice", mode: "advisory" }],
    advisory: true,
  });
  const conductor = await implement(f);
  await conductor.tick();
  assert.equal(conductor.hasPendingAdvisoryChecks, true);
  f.store.transitionV2Task(f.taskId, f.stage().revision, {
    stage: "check",
    reason: "fixture-rebase",
    candidateCommit: repo.commitHead(),
    holdReason: "check-approval-required",
  });
  assert.equal(conductor.hasPendingAdvisoryChecks, false);
  assert.equal(await conductor.tick(), false);
  assert.deepEqual(f.order, ["vm"]);
});

test("v2 rechecks a stale skip binding and treats the first execution as a first run", async () => {
  using repo = checkRepository();
  const triggeredVm = { ...vmGate, name: "triggered-vm", triggers: ["src/"] };
  using f = hostGateFixture(repo, {
    vmDefinitions: [triggeredVm, vmGate],
    advisory: true,
    runVm() {
      if (f.order.length === 1)
        f.checks.definitions.find(
          ({ name }) => name === triggeredVm.name,
        )!.triggers = ["docs/"];
    },
  });
  const conductor = await implement(f);
  const firstRevision = f.stage().revision;
  await conductor.tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.stage().holdReason, null);
  assert.equal(f.stage().revision, firstRevision + 1);
  await conductor.tick();
  assert.equal(f.stage().stage, "ai-review");
  assert.deepEqual(
    recordedChecks(f)
      .filter(({ name }) => name === triggeredVm.name)
      .map(({ status, rerun }) => [status, rerun]),
    [
      ["skipped", 0],
      ["passed", 0],
    ],
  );
});

test("v2 rechecks a skipped host gate when its declaration changes during the VM gate", async () => {
  using repo = checkRepository();
  using f = hostGateFixture(repo, { triggers: ["native/"] });
  const readDeclarations = f.execution.readDeclarations;
  f.execution.readDeclarations = () =>
    readDeclarations().map((declaration) =>
      f.order.length ? { ...declaration, triggers: ["docs/"] } : declaration,
    );
  const conductor = await implement(f);
  const firstRevision = f.stage().revision;
  await conductor.tick();
  assert.equal(f.stage().stage, "check");
  assert.equal(f.stage().holdReason, null);
  assert.equal(f.stage().revision, firstRevision + 1);
  await conductor.tick();
  assert.equal(f.stage().holdReason, "host-check-required");
  await f.answer();
  await conductor.tick();
  assert.equal(f.stage().stage, "ai-review");
  assert.deepEqual(f.order, ["vm", "vm", "native"]);
});

test("v2 keeps triggered host and VM gates eligible when the diff is unavailable", async () => {
  using repo = checkRepository();
  const triggeredVm = { ...vmGate, name: "triggered-vm", triggers: ["src/"] };
  using f = hostGateFixture(repo, {
    vmDefinitions: [triggeredVm, vmGate],
    triggers: ["native/"],
  });
  f.execution.git.candidateChanges = async () => {
    throw new Error("Fixture diff unavailable");
  };
  const conductor = await implement(f);
  await conductor.tick();
  assert.equal(f.stage().holdReason, "host-check-required");
  assert.deepEqual(f.order, []);
  await f.answer();
  await conductor.tick();
  assert.equal(f.stage().stage, "ai-review");
  assert.deepEqual(f.order, ["vm", "vm", "native"]);
});

test("v2 carries host approval across an Executor revision outside triggers", async () => {
  using repo = checkRepository();
  let runs = 0;
  using f = hostGateFixture(repo, {
    triggers: ["docs/example.md"],
    carryOver: true,
    run: () => hostOutcome(++runs === 1 ? 1 : 0),
    revisionPin: () => ({ ...repo.candidatePin, candidate: repo.commitHead() }),
  });
  const conductor = await implement(f);
  await conductor.tick();
  await f.answer();
  await conductor.tick();
  const attempt = f.stage().journalAttempt;
  assert.equal(f.stage().stage, "implement");
  await conductor.tick();
  assert.equal(f.stage().stage, "check");
  await conductor.tick();
  assert.equal(
    f.stage().stage,
    "ai-review",
    JSON.stringify({ state: f.stage(), errors: f.errors }),
  );
  assert.equal(f.stage().journalAttempt, attempt);
  assert.deepEqual(f.order, ["vm", "native", "vm", "native"]);
  const carry = f.store
    .listEvents({ subjectId: f.taskId, limit: 40 })
    .find(({ kind }) => kind === "host-check.v2-carried-over");
  assert.ok(carry);
  assert.deepEqual((carry.data as { changedPaths: string[] }).changedPaths, [
    "docs/outside-trigger.md",
  ]);
});

test("host Check definitions reject flaky retry-once", () => {
  assert.throws(
    () =>
      parseChecksConfig(
        { definitions: [{ ...nativeGate, flaky: "retry-once" }] },
        "local",
      ),
    { hint: "Host Checks do not support retry-once." },
  );
});

test("v2 rerequests host approval when the archive pin drifts during VM gates", async () => {
  using repo = checkRepository();
  using f = hostGateFixture(repo, {
    runVm() {
      f.execution.archiveDigest = async () => "d".repeat(64);
    },
  });
  const conductor = await implement(f);
  await conductor.tick();
  const previous = await f.answer();
  await conductor.tick();
  assert.deepEqual(f.order, ["vm"]);
  assert.equal(f.stage().holdReason, "host-check-required");
  const request = f.store.v2HostCheckRequest(f.taskId);
  assert.ok(request);
  assert.notEqual(request.pin.digest, previous.pin.digest);
  assert.partialDeepStrictEqual(request.pin.checks[0]?.carryOver, {
    comparisonOnly: true,
    since: {
      declarationChanged: false,
      executableChanged: false,
      keychainChanged: false,
      environmentChanged: true,
      protectedPathsChanged: false,
    },
  });
  assert.equal(f.store.hostCheckJob(), null);
  assert.equal(f.slotHeld(), false);
});

test("v2 refresh reproduces the executor host approval pin with protected paths", async () => {
  using repo = checkRepository();
  using f = hostGateFixture(repo);
  const protectedPath = "docs/example.md";
  f.execution.git.protectedPaths = async (_base, _head, paths) =>
    paths.filter((path) => path === protectedPath);
  const options = { protectedPaths: () => [protectedPath] };
  const hostInputs = () =>
    createV2HostCheckInputs(
      f.execution.git,
      repo.gitDir,
      f.execution.readDeclarations,
      options,
    );
  Object.assign(f.execution, hostInputs());
  const conductor = await implement(f);
  await conductor.tick();
  const request = await f.answer("approve", hostInputs());
  assert.deepEqual(request.pin.protectedPaths, [protectedPath]);
  await conductor.tick();
  assert.equal(f.stage().stage, "ai-review");
});

for (const source of ["VM gate", "host runner"] as const) {
  test(`v2 holds when the ${source} reports an archive mismatch and the pin is unchanged`, async () => {
    using repo = checkRepository();
    const archive = "d".repeat(64);
    using f = hostGateFixture(repo, {
      runVm: () => (source === "VM gate" ? "e".repeat(64) : archive),
      run: () => emptyHostCheckOutcome("archive-changed"),
    });
    f.execution.archiveDigest = async () => archive;
    const conductor = await implement(f);
    await conductor.tick();
    await f.answer();
    await conductor.tick();
    assert.equal(f.stage().holdReason, "host-check-inputs-unavailable");
    assert.equal(f.store.v2HostCheckRequest(f.taskId), null);
    assert.equal(f.store.hostCheckJob(), null);
    await conductor.tick();
    assert.deepEqual(f.order, source === "VM gate" ? ["vm"] : ["vm", "native"]);
  });
}

for (const archive of [undefined, null, "d".repeat(64)]) {
  test(`v2 host gate proceeds with a VM archive digest of ${archive}`, async () => {
    using repo = checkRepository();
    using f = hostGateFixture(repo, { runVm: () => archive });
    f.execution.archiveDigest = async () => "d".repeat(64);
    const conductor = await implement(f);
    await conductor.tick();
    await f.answer();
    await conductor.tick();
    assert.deepEqual(f.order, ["vm", "native"]);
    assert.equal(f.stage().stage, "ai-review");
  });
}

for (const finishEvent of [
  "host-check.v2-finished",
  "check.run-finished",
] as const) {
  test(`a v2 host finish audit failure interrupts the batch (${finishEvent})`, async () => {
    using repo = checkRepository();
    using f = hostGateFixture(repo);
    const conductor = await implement(f);
    await conductor.tick();
    await f.answer();
    f.store.workflowRead((db) =>
      db.exec(`
    CREATE TRIGGER reject_host_finish BEFORE INSERT ON events
    WHEN NEW.kind = '${finishEvent}'
      AND (NEW.kind <> 'check.run-finished' OR json_extract(NEW.data, '$.location') = 'host')
    BEGIN SELECT RAISE(ABORT, 'injected host finish audit failure'); END;
  `),
    );
    await assert.rejects(conductor.tick(), { code: "write-failed" });
    assert.deepEqual(f.order, ["vm", "native"]);
    assert.equal(recordedChecks(f).at(-1)?.status, "interrupted");
    assert.equal(f.store.hostCheckJob()?.status, "interrupted");
    assert.equal(f.stage().holdReason, "host-check-interrupted");
    assert.equal(f.slotHeld(), false);
    await conductor.tick();
    assert.deepEqual(f.order, ["vm", "native"]);
  });
}

for (const code of [
  "goal-discarding",
  "stale-task-stage",
  "approval-forbidden",
  "invalid-transition",
  "write-failed",
] as const) {
  test(`v2 host batch settles if the next check cannot start (${code})`, async (t) => {
    using repo = checkRepository();
    using f = hostGateFixture(repo, { second: true });
    const conductor = await implement(f);
    await conductor.tick();
    await f.answer();
    const begin = f.store.beginV2HostCheck.bind(f.store);
    t.mock.method(
      f.store,
      "beginV2HostCheck",
      (...args: Parameters<typeof begin>) => {
        if (args[4].index === 1) throw new OrchestratorStoreError(code);
        return begin(...args);
      },
    );
    const interrupted =
      code === "invalid-transition" || code === "write-failed";
    if (code === "write-failed")
      await assert.rejects(conductor.tick(), { code });
    else await conductor.tick();
    if (interrupted) {
      assert.equal(f.stage().holdReason, "host-check-interrupted");
      assert.equal(f.store.hostCheckJob()?.status, "interrupted");
    } else {
      assert.equal(f.store.hostCheckJob(), null);
    }
    assert.deepEqual(f.order, ["vm", "second"]);
    assert.equal(recordedChecks(f).at(-1)?.status, "passed");
    const events = f.store.listEvents({ subjectId: f.taskId, limit: 40 });
    assert.deepEqual(
      events
        .filter(({ kind }) => kind === "host-check.v2-finished")
        .map(({ data }) => (data as { interrupted: boolean }).interrupted),
      [false],
    );
    const settle = events.find(({ kind }) => kind === "host-check.v2-settled");
    assert.ok(settle);
    assert.partialDeepStrictEqual(
      settle.data,
      interrupted
        ? { status: "interrupted", beforeCheckIndex: 1 }
        : { status: "lapsed" },
    );
    await conductor.tick();
    assert.deepEqual(f.order, ["vm", "second"]);
    if (!interrupted) assert.equal(f.stage().holdReason, "host-check-required");
  });
}

test("v2 host interruption preserves the original error when settlement also fails", async (t) => {
  using repo = checkRepository();
  using f = hostGateFixture(repo, { second: true });
  const conductor = await implement(f);
  await conductor.tick();
  await f.answer();
  const begin = f.store.beginV2HostCheck.bind(f.store);
  const original = new OrchestratorStoreError("write-failed");
  const secondary = new Error("interrupt failed");
  t.mock.method(
    f.store,
    "beginV2HostCheck",
    (...args: Parameters<typeof begin>) => {
      if (args[4].index === 1) throw original;
      return begin(...args);
    },
  );
  t.mock.method(f.store, "interruptV2HostChecks", () => {
    throw secondary;
  });
  await assert.rejects(conductor.tick(), (error: unknown) => {
    assert.equal(error, original);
    assert.equal(original.cause, secondary);
    return true;
  });
});

test("an executable removed during the VM pass returns to host approval", async () => {
  using repo = checkRepository();
  const executable = join(repo.gitDir, "host-fixture");
  writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  using f = hostGateFixture(repo, {
    runVm() {
      rmSync(executable);
    },
  });
  const readDeclarations = f.execution.readDeclarations;
  f.execution.readDeclarations = () =>
    readDeclarations().map((d) => ({ ...d, argv: [executable] }));
  const conductor = await implement(f);
  await conductor.tick();
  const original = await f.answer();
  await conductor.tick();
  assert.deepEqual(f.order, ["vm"]);
  assert.equal(f.stage().holdReason, "host-check-required");
  assert.equal(f.store.hostCheckJob(), null);
  const newRequest = f.store.v2HostCheckRequest(f.taskId);
  assert.ok(newRequest);
  assert.ok(newRequest.revision > original.revision);
  assert.equal(newRequest.previousPinUnavailable, true);
  assert.ok(recordedChecks(f).every(({ location }) => location !== "host"));
});

// The comparison process runs these same scheduler turns with the frozen
// Conductor bodies. Compare persisted rows, ordered audit payloads and journals.
async function compareConductorHold(
  f: ReturnType<typeof fixture>,
  label: string,
  expectedHold: string | null,
  failAudit: boolean,
  tick = () => f.conductor().tick(),
  taskId = f.taskId,
) {
  const stage = () => f.store.knownV2Task(taskId)!;
  const before = stage();
  const readTail = () =>
    f.store.workflowRead(
      (db) =>
        db.query<{ end: number }>("SELECT max(rowid) AS end FROM events").get()!
          .end,
    );
  const tail = readTail();
  const calls = f.calls.length;
  if (failAudit) {
    const hold = expectedHold === null ? "NULL" : `'${expectedHold}'`;
    f.store.workflowRead((db) =>
      db.exec(`
        CREATE TEMP TRIGGER reject_conductor_hold BEFORE INSERT ON events
        WHEN NEW.kind = 'task.stage-changed'
          AND json_extract(NEW.data, '$.hold') IS ${hold}
        BEGIN SELECT RAISE(ABORT, 'injected hold audit failure'); END
      `),
    );
    await assert.rejects(tick(), { code: "write-failed" });
    assert.deepEqual(stage(), before);
    const failedCalls = f.calls.slice();
    await assert.rejects(f.conductor().tick(), { code: "write-failed" });
    assert.deepEqual(f.calls, failedCalls);
  } else {
    await tick();
    assert.equal(stage().holdReason, expectedHold);
  }
  const task = stage();
  assert.equal(task.stage, before.stage);
  const events = f.store.workflowRead((db) =>
    db
      .query<{ kind: string; data: string }>(
        `SELECT kind, data FROM events WHERE rowid > ? AND subject_id = ?
          AND (kind LIKE 'task.%' OR kind LIKE 'check.%') ORDER BY rowid`,
      )
      .all(tail, taskId)
      .map(({ kind, data }) => ({ kind, data: JSON.parse(data) })),
  );
  if (failAudit)
    assert.ok(!events.some(({ kind }) => kind === "task.stage-changed"));
  assert.ok(!events.some(({ kind }) => kind === "task.hold-command-rejected"));
  if (process.env.AB_CONDUCTOR_HOLD_SNAPSHOTS === "1") {
    const ids = new Map<string, string>();
    const noteDigest = f.store.getGoalNote(f.goalId)?.digest;
    const snapshot = JSON.stringify(
      {
        label,
        failAudit,
        before,
        task,
        events,
        journals: Array.from(
          new Set([before.journalAttempt, task.journalAttempt]),
          (attempt) => ({ attempt, entries: f.journal(attempt, taskId) }),
        ),
        calls: f.calls.slice(calls),
      },
      // The store timestamps row writes with the wall clock. Recovery times
      // in event payloads come from the fixture clock and remain comparable.
      (key, value) =>
        key === "updatedAt"
          ? "audit-clock"
          : key === "noteDigest" && value === noteDigest
            ? "current-goal-note-digest"
            : value,
    )
      .replaceAll(taskBranch(taskId), "lo/task-fixture")
      .replace(
        /executor-[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g,
        (id) => {
          if (!ids.has(id)) ids.set(id, `id-${ids.size}`);
          return ids.get(id)!;
        },
      );
    console.log("CONDUCTOR_HOLD " + snapshot);
  }
}

for (const stage of [
  "done",
  "withdrawn",
  "human-review",
  "merge-queue",
] as const) {
  for (const code of [
    "rate-limit",
    "rate-limited",
    "transient-stage-retry",
    "host-network-outage",
  ] as const) {
    const terminal = stage === "done" || stage === "withdrawn";
    const kind = terminal ? "terminal wait difference" : "parity";
    const scenarios =
      terminal && code === "transient-stage-retry"
        ? (["expired", "retry due", "retry due during outage"] as const)
        : (["expired"] as const);
    for (const scenario of scenarios) {
      const suffix = scenario === "expired" ? "" : `, ${scenario}`;
      test(`conductor hold ${kind}: saved wait at ${stage} (${code}${suffix})`, async () => {
        const now = Date.parse(at);
        const outage = scenario === "retry due during outage";
        using f = fixture({
          clock: () => now,
          ...(outage && { observedRecovery: true }),
        });
        const before = f.store.transitionV2Task(f.taskId, 0, {
          stage,
          baseMainCommit: base,
          candidateCommit: candidate,
          candidateDigest: digest,
          holdReason: code,
          reason: code,
          recoveryWait: {
            startedAtMs: now - 1_000,
            stop: {
              kind: "recoverable",
              code,
              deadlineMs: scenario === "expired" ? now : now + 60_000,
              condition: {
                kind: "time",
                hostResponseId: "fixture",
                retryAtMs: now,
              },
            },
          },
        })!;
        if (terminal) {
          let outageProbeGoalChecks = 0;
          if (outage) {
            const goalDependencies = f.store.goalDependencies.bind(f.store);
            f.store.goalDependencies = (goalId) => {
              if (goalId === f.goalId) outageProbeGoalChecks++;
              return goalDependencies(goalId);
            };
          }
          const sibling = registerFixtureTask(f, f.goalId, "Healthy Task");
          if (outage)
            f.store.workflowWrite((_db, audit) =>
              audit.append(
                "project.stall-outage-detected",
                "project",
                "project",
                {
                  cause: "host-network",
                  observedAt: at,
                },
              ),
            );
          const conductor = f.conductor();
          assert.equal(f.store.waitingV2Tasks()[0]?.state.taskId, f.taskId);
          if (process.env.AB_CONDUCTOR_HOLD_REFERENCE === "1") {
            await assert.rejects(conductor.tick(), { code: "invalid-params" });
            assert.equal(f.store.v2Task(sibling)?.stage, "plan");
          } else {
            assert.equal(await conductor.tick(), true);
            assert.partialDeepStrictEqual(f.store.v2Task(sibling), {
              stage: outage ? "plan" : "implement",
              holdReason: outage ? "host-network-outage" : null,
            });
            assert.equal(f.store.workflowRead(latestHostOutageProbe), null);
            if (outage) assert.equal(outageProbeGoalChecks, 0);
            assert.deepEqual(
              recoveryEvents(f, "task.recovery-wait-finished"),
              [],
            );
            assert.deepEqual(f.errors, [
              { taskId: f.taskId, code: "hold-command-rejected" },
            ]);
            using reopened = openTestStore(f.filename);
            assert.deepEqual(
              reopened.store.waitingV2Tasks().map(({ state }) => state.taskId),
              outage ? [sibling] : [],
            );
            const rejected = reopened.store
              .listEvents({ subjectId: f.taskId, limit: 30 })
              .filter(({ kind }) => kind === "task.hold-command-rejected");
            assert.equal(rejected.length, 1);
            assert.deepEqual(rejected[0]?.data, {
              revision: before.revision,
              stage,
              holdReason: code,
            });
          }
          assert.deepEqual(f.stage(), before);
          return;
        }
        await compareConductorHold(
          f,
          `saved-wait-${stage}-${code}`,
          "recovery-deadline-passed",
          false,
        );
      });
    }
  }
}

for (const guard of ["before-retry", "stale-revision", "no-wait"] as const) {
  test(`conductor hold parity: waiting guard ${guard}`, async () => {
    const now = Date.parse(at);
    using f = fixture({ clock: () => now });
    const code = "rate-limited";
    f.store.transitionV2Task(f.taskId, 0, {
      stage: "plan",
      holdReason: code,
      reason: code,
      ...(guard !== "no-wait" && {
        recoveryWait: {
          startedAtMs: now,
          stop: {
            kind: "recoverable" as const,
            code,
            deadlineMs: guard === "before-retry" ? now + 10_000 : now,
            condition: {
              kind: "time" as const,
              retryAtMs: now + 1_000,
              hostResponseId: "fixture",
            },
          },
        },
      }),
    });
    if (guard === "stale-revision") {
      const stale = f.store.waitingV2Tasks();
      f.store.transitionV2Task(f.taskId, f.stage().revision, {
        stage: "plan",
        reason: "fixture-fence",
      });
      f.store.waitingV2Tasks = () => stale;
    }
    const before = f.stage();
    await compareConductorHold(f, guard, code, false);
    assert.deepEqual(f.stage(), before);
    assert.deepEqual(f.calls, []);
  });
}

test("conductor hold guard: a rejected stall stops only its Task", async (t) => {
  using f = fixture({
    clock: () => Date.parse(at) + 31 * 60_000,
    goalConcurrency: 2,
    investigator: {
      investigate: async () => assert.fail("Investigator launched"),
    },
  });
  const conductor = f.conductor();
  assert.equal(await conductor.tick(), true);
  const before = f.stage();
  assert.equal(before.stage, "implement");
  assert.ok(f.store.beginV2Stage(f.taskId, before.revision));
  f.store.workflowWrite((_db, audit) =>
    audit.append("task.stall-detected", "task", f.taskId, {
      stage: before.stage,
      lastProgressAt: at,
      thresholdMs: 30 * 60_000,
    }),
  );
  const sibling = registerFixtureTask(f, f.goalId, "Healthy Task");
  const { actorFailed } = taskFlowFromAnyState;
  t.mock.method(
    taskFlowFromAnyState,
    "actorFailed",
    (...[flow, params]: Parameters<typeof actorFailed>) =>
      actorFailed({ ...flow, hold: "credential-leak" }, params),
  );
  const slots = f.slotRequests();
  assert.equal(await conductor.tick(), true);
  assert.ok(f.slotRequests() > slots);
  assert.partialDeepStrictEqual(f.stage(), {
    stage: before.stage,
    holdReason: "conductor-error",
    journalAttempt: before.journalAttempt,
    roundTrips: before.roundTrips,
    revision: before.revision + 1,
  });
  assert.equal(f.store.v2Task(sibling)?.stage, "implement");
  assert.deepEqual(f.errors, [
    { taskId: f.taskId, code: "hold-command-rejected" },
  ]);
  assert.ok(
    f.store
      .listEvents({ subjectId: f.taskId, limit: 30 })
      .some(({ kind }) => kind === "task.hold-command-rejected"),
  );
});

test("conductor hold guard: a rejected environment hold surfaces after Worker settlement", async (t) => {
  using f = fixture({
    profile: "bun",
    clock: () => Date.parse(at),
    resolve: true,
    splitExecutorVmJobs: true,
    resolveError: new ConfigError(
      "vmJobs",
      "fixture budget",
      "Change fixture budget",
    ),
  });
  const conductor = f.conductor();
  await conductor.tick();
  const before = f.stage();
  const { holdEnvironmentResolution } = taskFlowFromAnyState;
  t.mock.method(
    taskFlowFromAnyState,
    "holdEnvironmentResolution",
    (...[flow, params]: Parameters<typeof holdEnvironmentResolution>) =>
      holdEnvironmentResolution({ ...flow, hold: "credential-leak" }, params),
  );
  assert.equal(await conductor.tick(), true);
  assert.partialDeepStrictEqual(f.stage(), {
    stage: before.stage,
    holdReason: "conductor-error",
    journalAttempt: before.journalAttempt,
    roundTrips: before.roundTrips,
    revision: before.revision + 1,
  });
  assert.deepEqual(f.errors, [
    { taskId: f.taskId, code: "hold-command-rejected" },
  ]);
  assert.equal(f.calls.filter((call) => call === "resolve").length, 1);
  assert.equal(f.store.recentTaskExecutions(f.taskId)[0]?.status, "failed");
});

test("conductor hold guard: a rejected error hold settles a background turn", async (t) => {
  const reachedOpen = Promise.withResolvers<void>();
  const releaseOpen = Promise.withResolvers<void>();
  using f = fixture({
    async onOpen() {
      reachedOpen.resolve();
      await releaseOpen.promise;
      throw new Error("fixture-open-failed");
    },
    onExecutionError: () => assert.fail("scheduler failed"),
  });
  const conductor = f.conductor(undefined, undefined, true);
  await conductor.tickAndWait();
  const before = f.stage();
  const { holdConductorError } = taskFlowFromAnyState;
  t.mock.method(
    taskFlowFromAnyState,
    "holdConductorError",
    (...[flow, params]: Parameters<typeof holdConductorError>) =>
      holdConductorError({ ...flow, hold: "withdraw-pending" }, params),
  );
  assert.equal(await conductor.tick(), true);
  await reachedOpen.promise;
  const execution = conductor.executions[0]!;
  const settled = conductor.waitForCompletion(execution.executionId);
  releaseOpen.resolve();
  await settled;
  assert.partialDeepStrictEqual(f.stage(), {
    stage: before.stage,
    holdReason: "conductor-error",
    revision: before.revision + 1,
  });
  assert.deepEqual(f.errors, [
    { taskId: f.taskId, code: "fixture-open-failed" },
    { taskId: f.taskId, code: "hold-command-rejected" },
  ]);
  assert.equal(await conductor.tick(), false);
  await conductor.stop();
});

test("conductor hold guard: a rejected wait fails closed if its audit cannot commit", async () => {
  const now = Date.parse(at);
  using f = fixture({ clock: () => now });
  const code = "rate-limited";
  const before = f.store.transitionV2Task(f.taskId, 0, {
    stage: "done",
    baseMainCommit: base,
    candidateCommit: candidate,
    candidateDigest: digest,
    reason: code,
    holdReason: code,
    recoveryWait: {
      startedAtMs: now - 1000,
      stop: {
        kind: "recoverable",
        code,
        deadlineMs: now,
        condition: { kind: "time", retryAtMs: now, hostResponseId: "fixture" },
      },
    },
  });
  const sibling = registerFixtureTask(f, f.goalId, "Healthy Task");
  f.store.workflowRead((db) =>
    db.exec(`CREATE TEMP TRIGGER reject_hold_audit BEFORE INSERT ON events
      WHEN NEW.kind = 'task.hold-command-rejected'
      BEGIN SELECT RAISE(ABORT, 'injected hold audit failure'); END`),
  );
  await assert.rejects(f.conductor().tick(), { code: "write-failed" });
  assert.deepEqual(f.stage(), before);
  assert.equal(f.store.v2Task(sibling)?.stage, "plan");
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.calls, []);
});

for (const scenario of [
  "new-finding",
  "keep-credential",
  "pending-withdraw",
  "different-pin",
  "audit-failure",
] as const) {
  test(`conductor hold parity: automatic resume parity: advisory at Check ${scenario}`, async () => {
    using repo = checkRepository();
    const started = Promise.withResolvers<void>();
    const verdict = Promise.withResolvers<ExecResult>();
    using f = fixture({
      clock: () => Date.parse(at),
      candidatePin: repo.candidatePin,
      checkConfiguration: advisoryChecksConfig(repo.gitDir),
      async runCheck({ command }) {
        if (command.argv[0] !== "advice") return checkExit();
        started.resolve();
        return verdict.promise;
      },
    });
    const conductor = await implement(f);
    await conductor.tick();
    await conductor.tick();
    const background = f.conductor(f.store, undefined, true);
    assert.equal(await background.tick(), true);
    const execution = background.executions[0]!;
    const failAudit = scenario === "audit-failure";
    try {
      await started.promise;
      const keep = scenario === "keep-credential";
      const hold = keep
        ? "credential-leak"
        : scenario === "pending-withdraw"
          ? "withdraw-pending"
          : null;
      f.store.transitionV2Task(f.taskId, f.stage().revision, {
        stage: "check",
        reason: "fixture-check-overlap",
        holdReason: hold,
        ...(scenario === "different-pin" && {
          candidateDigest: "f".repeat(64),
        }),
      });
      const prior = f.stage();
      await compareConductorHold(
        f,
        "advisory-" + scenario,
        scenario === "different-pin" ? null : (hold ?? "credential-leak"),
        failAudit,
        async () => {
          const completion = background.waitForCompletion(
            execution.executionId,
          );
          if (keep) verdict.reject(new CredentialScanIncomplete());
          else verdict.resolve(checkExit(0, `Bearer ${"x".repeat(24)}`));
          return completion;
        },
      );
      assert.equal(
        f.stage().revision,
        prior.revision + Number(scenario === "new-finding"),
      );
      automaticResumeSnapshot("Advisory Check " + scenario, {
        before: { hold: prior.holdReason, revision: prior.revision },
        after: { hold: f.stage().holdReason, revision: f.stage().revision },
      });
      assert.equal(
        recordedChecks(f).at(-1)?.status,
        failAudit ? "running" : "error",
      );
    } finally {
      verdict.resolve(checkExit());
      const stopped = background.stop();
      if (failAudit)
        await assert.rejects(
          stopped,
          (error) =>
            error instanceof AggregateError &&
            error.errors.length === 1 &&
            error.errors[0] instanceof OrchestratorStoreError &&
            error.errors[0].code === "write-failed",
        );
      else await stopped;
    }
  });
}

for (const failAudit of [false, true]) {
  const audit = failAudit ? " audit failure" : "";
  for (const code of [
    "rate-limit",
    "rate-limited",
    "transient-stage-retry",
    "host-network-outage",
  ] as const) {
    test(`conductor hold parity: expired waiting ${code}${audit}`, async () => {
      const now = Date.parse(at);
      using f = fixture({ clock: () => now });
      f.store.transitionV2Task(f.taskId, 0, {
        stage: "plan",
        reason: code,
        holdReason: code,
        journalAttempt: 2,
        roundTrips: 1,
        recoveryWait: {
          startedAtMs: now - 40_000,
          retryFields: { journalAttempt: 3 },
          stop: {
            kind: "recoverable",
            code,
            deadlineMs: now,
            condition: {
              kind: "time",
              retryAtMs: now - 1,
              hostResponseId: "fixture",
            },
          },
        },
      });
      await compareConductorHold(
        f,
        `deadline-${code}`,
        "recovery-deadline-passed",
        failAudit,
      );
      assert.equal(f.stage().journalAttempt, 2);
      assert.equal(f.stage().roundTrips, 1);
    });
  }

  for (const expired of [false, true]) {
    test(`conductor hold parity: host outage (${expired ? "expired" : "waiting"})${audit}`, async () => {
      const now = Date.parse(at);
      using f = fixture({
        clock: () => now,
        recovery: {
          recoveryDeadlineMs: 30_000,
          observeHostRecovery: () => ({
            outage: {
              id: "outage",
              observedAtMs: now - (expired ? 30_000 : 1_000),
            },
          }),
        },
      });
      await compareConductorHold(
        f,
        `outage-${expired}`,
        "host-network-outage",
        failAudit,
      );
      assert.equal(f.calls.length, 0);
      if (!failAudit)
        assert.equal(Boolean(f.stageEvents().at(-1).recoveryWait), !expired);
    });
  }

  test(`conductor hold parity: recorded stall${audit}`, async () => {
    using f = fixture({
      clock: () => Date.parse(at) + 31 * 60_000,
      investigator: {
        investigate: async () => assert.fail("Investigator launched"),
      },
    });
    assert.ok(f.store.beginV2Stage(f.taskId, f.stage().revision));
    f.store.workflowWrite((_db, audit) =>
      audit.append("task.stall-detected", "task", f.taskId, {
        stage: "plan",
        lastProgressAt: at,
        thresholdMs: 30 * 60_000,
      }),
    );
    await compareConductorHold(f, "stall", "stalled", failAudit);
    assert.equal(f.calls.length, 0);
  });

  for (const kind of [
    "rate-wait",
    "rate-human",
    "rate-journal-limit",
    "transient-wait",
    "transient-expired",
    "transient-journal-limit",
    "stage-limit",
    "budget",
    "elapsed",
  ] as const) {
    test(`conductor hold parity: actor recovery ${kind}${audit}`, async () => {
      let now = Date.parse(at);
      using f = fixture({
        clock: () => now,
        observedRecovery: true,
        recovery: {
          ...(kind === "transient-expired" && { recoveryDeadlineMs: 0 }),
          recoveryBudget: {
            maxAttempts: kind === "budget" ? 1 : 24,
            maxElapsedMs: 1000,
          },
        },
        workerObservation(id, observed) {
          if (kind.startsWith("rate-")) {
            observed.outcome = "failed";
            observed.failure = {
              class: "usage-limit",
              tail: "Reset in 1 second",
              ...(kind !== "rate-human" && { resetAtMs: now + 1000 }),
            };
          } else {
            transientWorker(() => now)(id, observed);
          }
        },
      });
      await f.conductor().tick();
      const state = f.stage();
      const seed = (reason: string, journalAttempt = state.journalAttempt) =>
        f.store.transitionV2Task(f.taskId, state.revision, {
          stage: state.stage,
          reason,
          journalAttempt,
        });
      if (kind.endsWith("journal-limit"))
        seed("fixture", MAX_V2_JOURNAL_ATTEMPT);
      else if (kind === "elapsed") {
        seed("recovery-resumed", state.journalAttempt + 1);
        f.store.workflowWrite((db, audit) =>
          recordV2RecoveryDuration(db, audit, state, 1000),
        );
      } else if (kind === "stage-limit" || kind === "budget") {
        f.store.workflowWrite((db, audit) => {
          for (let i = 0; i < (kind === "stage-limit" ? 2 : 1); i++)
            assert.ok(
              recordV2RecoveryAttempt(
                db,
                audit,
                f.taskId,
                {
                  maxAttempts: 24,
                  maxElapsedMs: 1000,
                },
                {
                  kind: "transient-stage-retry",
                  cause: {
                    stage: state.stage,
                    target: f.taskId,
                    evidence: digest,
                  },
                  stageRun: contentDigest([
                    state.stage,
                    state.roundTrips,
                    state.candidateCommit,
                  ]),
                },
              ).ok,
            );
        });
      }
      const expected = {
        "rate-wait": "rate-limited",
        "rate-human": "rate-limited",
        "rate-journal-limit": "journal-attempt-limit",
        "transient-wait": "transient-stage-retry",
        "transient-expired": "recovery-deadline-passed",
        "transient-journal-limit": "journal-attempt-limit",
        "stage-limit": "stage-retry-limit",
        budget: "task-budget",
        elapsed: "task-budget",
      }[kind];
      await compareConductorHold(f, kind, expected, failAudit);
      if (kind === "elapsed") assert.ok(!f.calls.includes("worker"));
    });
  }

  for (const kind of [
    "scope-reply",
    "scope-human",
    "scope-replan",
    "scope-limit",
  ] as const) {
    test(`conductor hold parity: ${kind}${audit}`, async () => {
      using f = fixture({
        clock: () => Date.parse(at),
        maxRetries: kind === "scope-reply" ? 3 : 1,
        async runWorker() {
          const reasonDigest = await f.saveV2Note(
            f.taskId,
            f.stage().journalAttempt,
            scopeReason,
          );
          throw new WorkerNeedsScopeError({ ...scopeEvidence, reasonDigest });
        },
        ...(kind === "scope-replan" && {
          investigator: { goalPlanner: replacementPlanner() },
        }),
      });
      await f.conductor().tick();
      if (kind === "scope-replan") markPlannerTask(f);
      if (kind === "scope-limit")
        f.store.workflowWrite((_db, audit) => {
          for (let i = 0; i < 3; i++)
            audit.append(
              "task.diagnosis-withdraw-authorized",
              "task",
              f.taskId,
              {
                goalId: f.goalId,
                decision: "replan",
              },
            );
        });
      const hold = {
        "scope-reply": null,
        "scope-human": "investigator-human",
        "scope-replan": "scope-replan",
        "scope-limit": "replan-limit",
      }[kind];
      await compareConductorHold(f, kind, hold, failAudit);
      assert.equal(
        f.stage().roundTrips,
        Number(!failAudit && kind === "scope-reply"),
      );
    });
  }

  for (const kind of [
    "missing-base",
    "slot-config",
    "check-config",
    "resolution-base-config",
    "resolution-config",
    "resolution-interrupted",
    "flaky-budget",
  ] as const) {
    test(`conductor hold parity: ${kind}${audit}`, async () => {
      const now = Date.parse(at);
      using repo =
        kind === "check-config" ||
        kind === "resolution-base-config" ||
        kind === "flaky-budget"
          ? checkRepository()
          : undefined;
      const checks = parseChecksConfig(
        {
          definitions: [
            {
              ...vmGate,
              ...(kind === "flaky-budget"
                ? { flaky: "retry-once" }
                : { triggers: ["src/"] }),
            },
          ],
        },
        "local",
      );
      let invalidSlot = false;
      let runs = 0;
      const options: Options = {
        clock: () => now,
        ...(repo && {
          candidatePin: repo.candidatePin,
          currentMain: () => repo.base,
          checkConfiguration: {
            gitDir: repo.gitDir,
            readLocal: () => ({ checks }),
          },
        }),
        onSlotRequest() {
          if (invalidSlot)
            throw new ConfigError(
              "vmJobs",
              "fixture budget",
              "Change fixture budget",
            );
        },
        async runCheck() {
          runs++;
          return checkExit(1, "fixture failure");
        },
        recovery: { recoveryBudget: { maxAttempts: 1, maxElapsedMs: 1000 } },
      };
      using f = fixture(options);
      const conductor = f.conductor();
      await conductor.tick();
      if (kind === "missing-base") {
        const state = f.stage();
        f.store.transitionV2Task(f.taskId, state.revision, {
          stage: state.stage,
          branch: null,
          reason: "fixture-missing-branch",
        });
      } else if (kind === "slot-config") {
        invalidSlot = true;
      } else if (
        kind === "resolution-config" ||
        kind === "resolution-base-config"
      ) {
        const state = f.stage();
        f.store.transitionV2Task(f.taskId, state.revision, {
          stage: state.stage,
          reason: "environment-resolution-resumed",
          journalAttempt: state.journalAttempt + 1,
          candidateCommit: repo?.candidatePin.candidate ?? candidate,
          candidateDigest: digest,
        });
        options.verificationFingerprint = "f".repeat(64);
      } else if (kind === "resolution-interrupted") {
        f.journal().push({
          kind: "environment.resolve-authorized",
          run: "fixture",
          digest,
          at,
          separateVmJob: true,
        });
      } else if (kind === "flaky-budget") {
        await conductor.tick();
        f.store.workflowWrite((db, audit) =>
          recordV2RecoveryAttempt(
            db,
            audit,
            f.taskId,
            { maxAttempts: 1, maxElapsedMs: 1000 },
            {
              kind: "flaky-check-retry",
              cause: { stage: "check", target: "fixture", evidence: digest },
            },
          ),
        );
      }
      const hold = {
        "missing-base": "conductor-error",
        "slot-config": "config-invalid",
        "check-config": "check-config-invalid",
        "resolution-base-config": "environment-resolve-config-changed",
        "resolution-config": "environment-resolve-config-changed",
        "resolution-interrupted": "environment-resolve-interrupted",
        "flaky-budget": "task-budget",
      }[kind];
      await compareConductorHold(f, kind, hold, failAudit, () =>
        conductor.tick(),
      );
      assert.equal(runs, Number(kind === "flaky-budget"));
    });
  }

  for (const kind of [
    "planner-config",
    "planner-budget",
    "planner-credential",
  ] as const) {
    test(`conductor hold parity: ${kind}${audit}`, async () => {
      let now = Date.parse(at);
      let prepared = false;
      using f = fixture({
        questions: [routineQuestion],
        clock: () => now,
        recovery: { recoveryBudget: { maxAttempts: 24, maxElapsedMs: 1000 } },
        onSlotRequest(profile) {
          if (prepared && profile === "base" && kind === "planner-config")
            throw new ConfigError(
              "vmJobs",
              "fixture budget",
              "Change fixture budget",
            );
        },
        plannerQuestion: async () => {
          if (kind === "planner-credential")
            throw new GoalPlannerFailure("credential-leak");
          assert.equal(kind, "planner-budget");
          now += 1000;
          return plannerAnswer();
        },
      });
      await f.conductor().tick();
      await f.conductor().tick();
      prepared = true;
      const hold = {
        "planner-config": "config-invalid",
        "planner-budget": "task-budget",
        "planner-credential": "credential-leak",
      }[kind];
      await compareConductorHold(f, kind, hold, failAudit);
      assert.equal(f.calls.includes("ask-planner"), kind !== "planner-config");
    });
  }
}

for (const stage of ["check", "human-review"] as const) {
  for (const audit of [
    null,
    "task.stage-changed",
    "task.hold-command-rejected",
  ] as const) {
    test(`automatic resume wiring: advisory ${stage} / ${audit}`, async (t) => {
      using repo = checkRepository();
      const verdict = Promise.withResolvers<ExecResult>();
      const started = Promise.withResolvers<void>();
      using f = fixture({
        candidatePin: repo.candidatePin,
        checkConfiguration: advisoryChecksConfig(repo.gitDir),
        async runCheck({ command }) {
          if (command.argv[0] !== "advice") return checkExit();
          started.resolve();
          return verdict.promise;
        },
      });
      const conductor = await implement(f);
      await conductor.tick();
      await conductor.tick();
      const background = f.conductor(f.store, undefined, true);
      assert.equal(await background.tick(), true);
      const execution = background.executions[0]!;
      try {
        await started.promise;
        const before = f.store.transitionV2Task(f.taskId, f.stage().revision, {
          stage,
          reason: "fixture",
          holdReason: "host-check-interrupted",
        });
        assert.ok(before);
        if (audit !== "task.stage-changed") {
          const { holdAdvisoryBoundary } = taskFlowFromAnyState;
          t.mock.method(
            taskFlowFromAnyState,
            "holdAdvisoryBoundary",
            (...[flow, params]: Parameters<typeof holdAdvisoryBoundary>) =>
              holdAdvisoryBoundary({ ...flow, hold: "merged-unbound" }, params),
          );
        }
        if (audit)
          f.store.workflowRead((db) =>
            db.exec(`CREATE TEMP TRIGGER reject_advisory_transition BEFORE INSERT ON events
            WHEN NEW.kind = '${audit}'
            BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
          );
        const completion = background.waitForCompletion(execution.executionId);
        verdict.reject(new CredentialScanIncomplete());
        if (audit) {
          await assert.rejects(completion, { code: "write-failed" });
          assert.deepEqual(f.errors, []);
          assert.deepEqual(advisoryNotices(f), []);
        } else {
          await completion;
          assert.deepEqual(f.errors, [
            { taskId: f.taskId, code: "hold-command-rejected" },
          ]);
          assert.deepEqual(recoveryEvents(f, "task.hold-command-rejected"), [
            {
              revision: before.revision,
              stage,
              holdReason: before.holdReason,
              request: { actor: "host", route: "advisory-boundary" },
            },
          ]);
          assert.equal(advisoryNotices(f).length, 1);
        }
        assert.deepEqual(f.stage(), before);
      } finally {
        verdict.resolve(checkExit());
        const stopped = background.stop();
        if (audit)
          await assert.rejects(
            stopped,
            (error) =>
              error instanceof AggregateError &&
              error.errors.length === 1 &&
              error.errors[0] instanceof OrchestratorStoreError &&
              error.errors[0].code === "write-failed",
          );
        else await stopped;
      }
    });
  }
}

for (const kind of [
  "task.recovery-wait-finished",
  "task.stage-changed",
] as const) {
  test(`automatic resume wiring: a due timed wait requires ${kind}`, async () => {
    using f = fixture({ clock: () => Date.parse(at) });
    const before = seedAutomaticWait(
      f,
      "implement",
      "rate-limit",
      dueCondition,
      4,
    );
    f.store.workflowRead((db) =>
      db.exec(`CREATE TEMP TRIGGER reject_timed_wait BEFORE INSERT ON events
      WHEN NEW.kind = '${kind}'
      BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`),
    );
    await assert.rejects(f.conductor().tick(), { code: "write-failed" });
    assert.deepEqual(f.stage(), before);
    assert.deepEqual(recoveryEvents(f, "task.recovery-wait-finished"), []);
    assert.deepEqual(f.calls, []);
  });
}
