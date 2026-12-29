import type { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import { type RunDecisionAskBack } from "../src/local-orchestrator/decision-ask-back.ts";
import { type ConductorCompletion } from "../src/local-orchestrator/conductor-execution.ts";
import { WaitingConductor } from "./local-orchestrator-fixture.ts";
import { type V2HostCheckExecution } from "../src/local-orchestrator/v2-host-checks.ts";
import {
  saveExecutorQuestion,
  type CapturedQuestion,
} from "../src/local-orchestrator/executor-question.ts";
import { saveExecutorCheckpoint } from "../src/local-orchestrator/workflow-store.ts";
import { WorkerCheckpointSaved } from "../src/reviewed-integration.ts";
import type { CheckConfiguration } from "../src/local-orchestrator/check-approval.ts";
import { type VerificationCheckRunner } from "../src/local-orchestrator/check-runner.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { claudeRoleHarness } from "../src/actors.ts";
import type { ProfileName } from "../src/sandbox-profiles.ts";
import {
  IntegrationJournal,
  type IntegrationEvent,
} from "../src/integration-journal.ts";
import { ClaudeRunError } from "../src/local-orchestrator/claude-errors.ts";
import { type CredentialScanner } from "../src/local-orchestrator/credential-scan.ts";
import {
  createTaskExecutor,
  type ActorResult,
} from "../src/local-orchestrator/tasks.ts";
import { Conductor } from "../src/local-orchestrator/conductor-runtime.ts";
import { observeHostRecovery } from "../src/local-orchestrator/host-recovery.ts";
import { v2AttemptJournalName } from "../src/local-orchestrator/host-outage-probe.ts";
import { goalAcceptanceTask } from "../src/local-orchestrator/next-task.ts";
import type { ScopeChange } from "../src/local-orchestrator/scope-growth.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

export const base = "a".repeat(40);
export const candidate = "b".repeat(40);
export const digest = "c".repeat(64);
export const checkDigest = "d".repeat(64);
export const patchId = "e".repeat(40);
export const at = "2026-12-06T00:00:00.000Z";
export const pin = { base, candidate, digest };
export function startAdvisoryEnvironment(
  store: OrchestratorStore,
  taskId: string,
) {
  const { id } = store.createExecution({
    actor: "Reviewer",
    mode: "advisory-check",
    requestedBy: { kind: "host" },
    taskId,
  });
  store.startExecution(id);
  store.recordTaskEnvironment(id, {
    kind: "environment.started",
    invocationId: randomUUID(),
    key: checkDigest,
    cacheHit: true,
  });
  return id;
}

export type Options = {
  investigator?: Pick<
    ConstructorParameters<typeof Conductor>[0],
    "investigate" | "goalPlanner" | "workplaceRepair"
  >;
  maxRetries?: number;
  questions?: CapturedQuestion[];
  askDecisionAuthor?: RunDecisionAskBack;
  plannerQuestion?: (
    input: Parameters<
      NonNullable<ConstructorParameters<typeof Conductor>[0]["askPlanner"]>
    >[0],
  ) => Promise<unknown>;
  plannerRepositoryCitations?: readonly string[];
  paths?: string[];
  profile?: "bun";
  changes?: ScopeChange[];
  check?: "pass" | "revise" | "infra";
  review?: "pass" | "revise" | "concern";
  reviewNotes?: string;
  rawReviewAnswer?: string;
  verification?: boolean;
  verificationFingerprint?: string;
  onCurrentCandidate?: () => void;
  resolvedChecksDigest?: string;
  noSlot?: boolean;
  currentMain?: () => string;
  importV2Base?: NonNullable<
    ConstructorParameters<typeof Conductor>[0]["tasks"]["importV2Base"]
  >;
  onCurrentMain?: (options?: { fresh?: boolean; finishingWork?: true }) => void;
  canStartWork?: () => boolean;
  onSlotRequest?: (profile?: ProfileName, failOnConfigError?: true) => void;
  executorMayProvision?: boolean;
  runProvisioner?: () => Promise<void>;
  pacingMaxWaitMs?: number;
  splitExecutorVmJobs?: true;
  deferExecutorVmForExclusiveTurn?: () => boolean;
  registerInitialTask?: true | "operator";
  vmJobs?: {
    poll: NonNullable<ConstructorParameters<typeof Conductor>[0]["pollVmJobs"]>;
    conductor: (profile?: ProfileName) => (() => void) | undefined;
    executor: NonNullable<
      ConstructorParameters<typeof Conductor>[0]["tryExecutorVmSlot"]
    >;
    cancelExecutorWait: NonNullable<
      ConstructorParameters<typeof Conductor>[0]["cancelExecutorVmWait"]
    >;
  };
  branchCollision?: boolean;
  branchError?: Error;
  workerError?: Error;
  readV2Note?: NonNullable<
    ConstructorParameters<typeof Conductor>[0]["tasks"]["readV2Note"]
  >;
  allowConcurrentSlots?: boolean;
  goalConcurrency?: number;
  vmSlots?: number;
  projectConcurrency?: number;
  runWorker?: (taskId: string) => Promise<void>;
  runVerify?: () => Promise<void>;
  runReview?: () => Promise<void>;
  onCompletion?: (completion: ConductorCompletion) => void;
  onExecutionError?: (error: unknown) => void;
  onTaskError?: (taskId: string, code: string) => void;
  onOpen?: () => Promise<void>;
  cancelVmWait?: (executionId: string) => void;
  hasExclusiveVmWait?: (executionId: string) => boolean;
  workerObservation?: (id: string, observed: ActorResult) => void;
  revisionPin?: () => typeof pin;
  verifyObservation?: (id: string, observed: ActorResult) => void;
  onJournalRead?: () => void;
  onReadV2Journal?: () => Promise<void>;
  onJournalNoteRead?: () => Promise<void>;
  readRecoverySettings?: NonNullable<
    ConstructorParameters<
      typeof Conductor
    >[0]["tasks"]["readV2RecoverySettings"]
  >;
  reviewerObservation?: (id: string, observed: ActorResult) => void;
  recovery?: Pick<
    ConstructorParameters<typeof Conductor>[0],
    "recoveryBudget" | "recoveryDeadlineMs" | "observeHostRecovery"
  >;
  observedRecovery?: true;
  mainUnavailable?: boolean;
  resolve?: boolean;
  resolveError?: Error;
  stopAfterResolve?: boolean;
  clock?: () => number;
  rejectionEvidence?: Uint8Array;
  checkConfiguration?: CheckConfiguration;
  candidatePin?: typeof pin;
  runCheck?: VerificationCheckRunner["run"];
  allowAdvisorySlot?: () => boolean;
  v2HostChecks?: V2HostCheckExecution;
  scan?: CredentialScanner;
};

export function fixture(options: Options = {}) {
  const database = orchestratorFixture(
    "conductor-",
    undefined,
    options.profile,
    options.goalConcurrency === undefined
      ? undefined
      : { maxActiveTasksPerGoal: options.goalConcurrency },
  );
  const { store } = database;
  let currentPin = options.candidatePin ?? pin;
  const feedback: string[] = [];

  try {
    if (!options.registerInitialTask)
      store.configureNextTaskSource({ next: goalAcceptanceTask });
    store.configureWorkflow("v2");
    const goal = store.proposeGoal(
      {
        title: "Update the docs",
        description: "",
        acceptance: ["Explain the fixture"],
        scope: {
          actors: ["Executor"],
          profiles: [options.profile ?? "base"],
          paths: options.paths ?? ["docs/"],
          maxTasks: 3,
          budgets: {
            maxRetries: options.maxRetries ?? 3,
            maxTokens: 500,
            maxExecutionMs: 1000,
          },
        },
      },
      { kind: "operator" },
    );
    const { goalId } = store.decide(goal.id, {
      decision: "approve",
      answerer: { kind: "human" },
      digest: goal.digest,
    });
    if (options.registerInitialTask) {
      const task = store.proposeTask(
        goalAcceptanceTask(store.getGoal(goalId!)!),
        {
          kind:
            options.registerInitialTask === "operator" ? "operator" : "host",
        },
      );
      assert.equal(task.status, "registered");
    }
    const state = () => store.nextStartableV2Task();
    const taskId = state()!.taskId;
    const stage = () => store.knownV2Task(taskId)!;
    const journals = new Map<string, IntegrationEvent[]>();
    const journalKey = (
      activeStore: typeof store,
      id: string,
      attempt: number,
      probeId?: string,
    ) =>
      activeStore.workflowRead(
        (db) =>
          `${id}:${v2AttemptJournalName(db, id, attempt, probeId).slice(3)}`,
      );
    const calls: string[] = [];
    const errors: { taskId: string; code: string }[] = [];
    const heldSlots = new Set<string>();
    const advisorySlotOwner = options.allowConcurrentSlots
      ? "advisory"
      : taskId;
    const slotHeld = (owner = taskId) => heldSlots.has(owner);
    let slotRequests = 0;
    let canContinue = true;
    const questionTurns = options.questions?.slice() ?? [];
    const { vmJobs } = options;
    const harness = claudeRoleHarness({
      auth: { mode: "external" },
      model: "fixture",
      tools: [],
    });
    const holdSlot = (
      activeStore: typeof store,
      release: (() => void) | undefined,
      owner = activeStore.currentConductorExecution?.subjectId ?? taskId,
    ) => {
      if (!release) return;
      assert.equal(heldSlots.has(owner), false);
      if (!options.allowConcurrentSlots) assert.equal(heldSlots.size, 0);
      heldSlots.add(owner);
      return () => {
        assert.ok(heldSlots.delete(owner));
        release();
      };
    };
    const optionsForRuntime = (
      store: typeof database.store,
    ): ConstructorParameters<typeof Conductor>[0] => ({
      store,
      ...options.recovery,
      ...(options.observedRecovery && {
        observeHostRecovery: () => observeHostRecovery(store),
      }),
      ...options.investigator,
      splitExecutorVmJobs: () => options.splitExecutorVmJobs === true,
      vmSlots: () => options.vmSlots ?? 1,
      projectConcurrency: () => options.projectConcurrency,
      pacingMaxWaitMs: options.pacingMaxWaitMs,
      ...(options.deferExecutorVmForExclusiveTurn && {
        deferExecutorVmForExclusiveTurn:
          options.deferExecutorVmForExclusiveTurn,
      }),
      ...(options.checkConfiguration && {
        checkConfiguration: options.checkConfiguration,
      }),
      canContinue: () => canContinue,
      ...(options.plannerQuestion && {
        async askPlanner(input) {
          assert.equal(slotHeld(input.taskId), true);
          calls.push("ask-planner");
          return {
            answer: await options.plannerQuestion!(input),
            repositoryCitations: options.plannerRepositoryCitations ?? [
              "README.md",
            ],
          };
        },
      }),
      ...(options.askDecisionAuthor && {
        askDecisionAuthor: options.askDecisionAuthor,
      }),
      onTaskError: (taskId, code) => {
        errors.push({ taskId, code });
        options.onTaskError?.(taskId, code);
      },
      ...(options.onCompletion && { onCompletion: options.onCompletion }),
      ...(options.onExecutionError && {
        onExecutionError: options.onExecutionError,
      }),
      ...(options.cancelVmWait && { cancelVmWait: options.cancelVmWait }),
      ...(options.hasExclusiveVmWait && {
        hasExclusiveVmWait: options.hasExclusiveVmWait,
      }),
      ...(options.clock && { clock: options.clock }),
      readChecks: () =>
        options.resolvedChecksDigest
          ? { digest: options.resolvedChecksDigest, protectedPaths: [] }
          : null,
      async currentMain(fresh) {
        assert.equal(fresh?.fresh, true);
        options.onCurrentMain?.(fresh);
        calls.push("current-main");
        if (options.mainUnavailable) throw new Error("fresh-main-unavailable");
        return options.currentMain?.() ?? currentPin.base;
      },
      scan:
        options.scan ??
        (async (value) => {
          if (value === "elsewhere/credential-marker")
            throw new ClaudeRunError("credential-leak");
        }),
      tryAdvisoryVmSlot() {
        if (options.allowAdvisorySlot?.() === false || heldSlots.size) return;
        return holdSlot(
          store,
          vmJobs ? vmJobs.conductor() : () => {},
          advisorySlotOwner,
        );
      },
      tryVmJobSlot(profile, failOnConfigError) {
        slotRequests++;
        options.onSlotRequest?.(profile, failOnConfigError);
        if (options.noSlot) return;
        return holdSlot(store, vmJobs ? vmJobs.conductor(profile) : () => {});
      },
      ...(vmJobs && {
        pollVmJobs: vmJobs.poll,
        tryExecutorVmSlot: (request) =>
          holdSlot(store, vmJobs.executor(request)),
        cancelExecutorVmWait: vmJobs.cancelExecutorWait,
      }),
      tasks: {
        readV2Note: createTaskExecutor({
          store,
          directory: database.root,
          repoRoot: database.root,
          worker: () => harness,
          reviewer: harness,
          host: {
            async runWorker() {
              assert.fail("Unexpected host Worker");
            },
            async runReviewer() {
              assert.fail("Unexpected host Reviewer");
            },
            async runVerification() {
              assert.fail("Unexpected host Verification");
            },
          },
        }).readV2Note!,
        ...(options.readV2Note && { readV2Note: options.readV2Note }),
        ...(options.importV2Base && { importV2Base: options.importV2Base }),
        async readV2Journal(id, attempt) {
          if (options.onReadV2Journal) await options.onReadV2Journal();
          return [...(journals.get(journalKey(store, id, attempt)) ?? [])];
        },
        readV2RecoverySettings: () => options.readRecoverySettings?.(),
        readV2VerificationDigest: () =>
          options.verification === false
            ? undefined
            : (options.verificationFingerprint ?? checkDigest),
        async initializeV2(task, target) {
          assert.equal(target.branch, `lo/task-${task.id.slice(0, 8)}`);
          assert.equal(target.base, currentPin.base);
          calls.push("initialize");
          if (options.branchError) throw options.branchError;
          return !options.branchCollision;
        },
        async openV2(task, target) {
          if (options.onOpen) await options.onOpen();
          const { base, candidate, digest } = currentPin;
          const pin = { base, candidate, digest };
          const key = journalKey(
            store,
            task.id,
            target.attempt,
            target.conductorExecution?.hostOutageProbe?.executionId,
          );
          const events = journals.get(key) ?? [];
          journals.set(key, events);
          if (target.resumePin && !events.length) {
            assert.deepEqual(target.resumePin, pin);
            events.push({ kind: "candidate.created", candidate, digest, at });
          }
          return {
            ...(options.executorMayProvision && { executorMayProvision: true }),
            patchId: async () => patchId,
            journal: {
              read: async () => {
                options.onJournalRead?.();
                return [...events];
              },
              ...(options.rejectionEvidence && {
                readNote: async (hash) => {
                  assert.equal(hash, digest);
                  await options.onJournalNoteRead?.();
                  return options.rejectionEvidence!;
                },
              }),
            },
            flow: {
              ...(options.v2HostChecks && {
                v2HostChecks: options.v2HostChecks,
              }),
              ...(options.runCheck && {
                verificationCheckRunner: {
                  async run(request) {
                    const slotOwner =
                      store.currentConductorExecution?.target.work ===
                      "advisory-check"
                        ? advisorySlotOwner
                        : task.id;
                    assert.equal(slotHeld(slotOwner), true);
                    assert.equal(request.commit, pin.candidate);
                    assert.equal(request.sandbox.verification, true);
                    assert.ok(
                      store
                        .listEvents({ subjectId: task.id, limit: 2 })
                        .some(({ kind }) => kind === "check.vm-authorized"),
                    );
                    calls.push("configured-check");
                    return options.runCheck!(request);
                  },
                },
              }),
              async worker(
                run,
                revise,
                observed,
                checkFeedback,
                diagnosisFeedback,
              ) {
                const admit = target.admitExecutorVm;
                if (admit) {
                  events.push({ kind: "requested", base, target: digest, at });
                  if (options.executorMayProvision) {
                    const provisioner = await admit("provisioner", run);
                    using _provisionerLease = {
                      [Symbol.dispose]: provisioner.release,
                    };
                    provisioner.assertCurrent();
                    calls.push("provisioner");
                    await options.runProvisioner?.();
                  }
                }
                const lease = await admit?.("worker", run);
                using _slotLease = lease && { [Symbol.dispose]: lease.release };
                lease?.assertCurrent();
                if (diagnosisFeedback) feedback.push(diagnosisFeedback.notes);
                if (checkFeedback) {
                  assert.deepEqual(checkFeedback.pin, pin);
                  feedback.push(checkFeedback.notes);
                }

                assert.equal(slotHeld(task.id), true);
                assert.equal(store.getExecution(run)?.status, "running");
                assert.equal(store.getTask(task.id)?.status, "registered");
                if (options.workerError) throw options.workerError;
                calls.push(revise ? "revise" : "worker");
                if (options.runWorker) await options.runWorker(task.id);
                options.workerObservation?.(run, observed);
                const question = questionTurns.shift();
                if (question) {
                  const state = store.knownV2Task(task.id)!;
                  store.workflowWrite((db, audit) => {
                    saveExecutorCheckpoint(db, audit, state, base, null, run);
                    saveExecutorQuestion(db, audit, state, question, run);
                  });
                  throw new WorkerCheckpointSaved();
                }
                if (observed.outcome === "failed")
                  throw new Error("fixture worker failure");
                if (revise && options.revisionPin)
                  currentPin = options.revisionPin();
                events.push({
                  kind: "candidate.created",
                  candidate: currentPin.candidate,
                  digest: currentPin.digest,
                  at,
                });
                return currentPin;
              },
              async verify(run, observed) {
                assert.equal(slotHeld(task.id), true);
                assert.equal(store.getExecution(run)?.status, "running");
                calls.push("verify");
                events.push({ kind: "verification.authorized", ...pin, at });
                if (options.runVerify) await options.runVerify();
                options.verifyObservation?.(run, observed);
                if (observed.outcome === "failed") {
                  observed.code = "verification-infrastructure";
                  events.push({
                    kind: "verification.finished",
                    run,
                    digest,
                    review: "concern",
                    failure: "infrastructure",
                    at,
                  });
                  return false;
                }
                const review = options.check ?? "pass";
                if (review === "infra") {
                  observed.code = "verification-infrastructure";
                  events.push({
                    kind: "verification.finished",
                    run,
                    digest,
                    review: "concern",
                    failure: "infrastructure",
                    at,
                  });
                } else {
                  events.push({
                    kind: "verification.finished",
                    run,
                    digest,
                    review,
                    at,
                  });
                }
                return review === "pass";
              },
              async review(run, observed) {
                assert.equal(slotHeld(task.id), true);
                assert.equal(store.getExecution(run)?.status, "running");
                calls.push("review");
                events.push({ kind: "review.authorized", ...pin, at });
                if (options.runReview) await options.runReview();
                options.reviewerObservation?.(run, observed);
                if (observed.outcome === "failed")
                  throw new Error("fixture reviewer failure");
                const review = options.review ?? "pass";
                if (review === "concern") {
                  const retryRun = randomUUID();
                  events.push(
                    {
                      kind: "review.answer",
                      run,
                      digest,
                      at,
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
                      run,
                      digest,
                      at,
                      evidence: {
                        attempt: 2,
                        result: "requested",
                        retryRun,
                      },
                    },
                    {
                      kind: "review.answer",
                      run,
                      digest,
                      at,
                      evidence: {
                        attempt: 2,
                        result: "rejected",
                        reason: "verdict-changed",
                        retryRun,
                      },
                    },
                  );
                }
                events.push({
                  kind: "review.submitted",
                  run,
                  digest,
                  review,
                  at,
                });
                return {
                  ...pin,
                  review,
                  ...(options.reviewNotes !== undefined && {
                    notes: options.reviewNotes,
                  }),
                  ...(options.rawReviewAnswer !== undefined && {
                    rawAnswer: options.rawReviewAnswer,
                  }),
                };
              },
              async reject() {
                calls.push("reject");
                events.push({
                  kind: "candidate.rejected",
                  digest,
                  notes: digest,
                  at,
                });
              },
              async changes() {
                return (
                  options.changes ?? [
                    { path: "docs/example.md", newMode: "100644" },
                  ]
                );
              },
              async currentCandidate() {
                options.onCurrentCandidate?.();
                return pin;
              },
              ...(options.resolve && {
                async resolve() {
                  calls.push("resolve");
                  if (options.resolveError) throw options.resolveError;
                  events.push({
                    kind: "candidate.created",
                    candidate,
                    digest,
                    resolved: true,
                    at,
                  });
                  if (options.stopAfterResolve) canContinue = false;
                },
              }),
              async journalScopeGrant(granted, grant) {
                events.push({ kind: "scope.granted", ...granted, grant, at });
              },
            },
          };
        },
      },
    });
    const stageEvents = () =>
      store.workflowRead((db) =>
        db
          .query<{ data: string }>(
            "SELECT data FROM events WHERE kind = 'task.stage-changed' AND subject_id = ? ORDER BY rowid",
          )
          .all(taskId)
          .map(({ data }) => JSON.parse(data)),
      );
    const journal = (attempt = 0, id = taskId) => {
      const key = journalKey(store, id, attempt);
      if (!journals.has(key)) journals.set(key, []);
      return journals.get(key)!;
    };
    return {
      ...database,
      goalId: goalId!,
      taskId,
      stage,
      stageEvents,
      calls,
      slotRequests: () => slotRequests,
      slotHeld,
      errors,
      feedback,
      changePin(next: typeof pin) {
        currentPin = next;
      },
      journal,
      async saveV2Note(taskId: string, attempt: number, note: string) {
        const probeId =
          store.currentConductorExecution?.hostOutageProbe?.executionId;
        const name = store.workflowRead((db) =>
          v2AttemptJournalName(db, taskId, attempt, probeId),
        );
        const root = join(database.root, "integrations", taskId, name);
        mkdirSync(root, { recursive: true, mode: 0o700 });
        return new IntegrationJournal(root, taskId).saveNote(note);
      },
      stopScheduling: () => {
        canContinue = false;
      },
      resumeScheduling: () => {
        canContinue = true;
      },
      conductor: (
        activeStore = store,
        investigator?: Options["investigator"],
        detached = false,
      ) =>
        new (detached ? Conductor : WaitingConductor)({
          ...optionsForRuntime(activeStore),
          ...(options.canStartWork && { canStartWork: options.canStartWork }),
          ...investigator,
        }),
    };
  } catch (error) {
    database[Symbol.dispose]();
    throw error;
  }
}
