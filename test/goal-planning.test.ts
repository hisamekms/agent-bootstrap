import { ConfigError } from "../src/config/messages.ts";
import { createHash } from "node:crypto";
import {
  canonicalJson,
  contentDigest,
} from "../src/local-orchestrator/model.ts";
import { runCli } from "../src/local-orchestrator/cli.ts";
import { classify } from "../src/operator-ui/push/notifier.ts";
import { plannerCreatedTask } from "../src/local-orchestrator/investigator-store.ts";
import { WaitingConductor as Conductor } from "./local-orchestrator-fixture.ts";
import { decisionAskBackFile } from "../src/local-orchestrator/decision-ask-back.ts";
import { saveExecutorQuestion } from "../src/local-orchestrator/executor-question.ts";
import { GitIntegrationError } from "../src/git-integration.ts";
import { codexRoleCommand } from "../src/codex-exec.ts";
import { plannerAnswerStrictTransportSchema } from "../src/local-orchestrator/planner-answer.ts";
import { workSessionAdapter } from "../src/work-session.ts";
import { WORK_SESSION_MAX_BYTES } from "../src/sandbox-runtime.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { conciergeContextFromCommit } from "../src/local-orchestrator/concierge.ts";
import {
  createTaskExecutor,
  taskBranch,
} from "../src/local-orchestrator/tasks.ts";
import { readTar } from "../src/oci-image.ts";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import { claudeRoleHarness, codexRoleHarness } from "../src/actors.ts";
import { readInstructionLayers } from "../src/instruction-layers.ts";
import { ClaudeRunError } from "../src/local-orchestrator/claude-errors.ts";
import {
  createCredentialScanner,
  CredentialScanIncomplete,
  type CredentialScanner,
} from "../src/local-orchestrator/credential-scan.ts";
import { frameExecutorProgress } from "../src/local-orchestrator/feedback-bundle.ts";
import {
  goalNoteFiles,
  sliceForActor,
} from "../src/local-orchestrator/goal-note.ts";
import { writeGoalNote } from "../src/local-orchestrator/goal-planning-store.ts";
import {
  idlePlanningGoals,
  planningTrigger,
} from "../src/local-orchestrator/goal-planning-store.ts";
import {
  planGoal,
  GoalPlannerFailure,
  type GoalPlanner,
  type GoalPlannerInput,
} from "../src/local-orchestrator/goal-planning.ts";
import {
  decisionAskBackAction,
  dispatchPolicy,
  operatorAction,
  readOperatorGoal,
  screenOperatorReadReply,
} from "../src/local-orchestrator/operator-api.ts";
import { ActorRunner } from "../src/local-orchestrator/runner.ts";
import {
  operatorGoal,
  operatorProblems,
  readOperatorProblems,
  operatorTask,
  operatorTaskList,
  operatorProposal,
  projectOperatorInbox,
  readOperatorTask,
} from "../src/local-orchestrator/operator-read.ts";
import {
  isProposal,
  validTaskChanges,
} from "../src/operator-ui/web/protocol.ts";
import {
  conciergeInbox,
  projectInbox,
} from "../src/local-orchestrator/inbox.ts";
import {
  finishCheckRun,
  saveExecutorCheckpoint,
  saveV2CheckEvidence,
  transitionV2Task,
} from "../src/local-orchestrator/workflow-store.ts";
import {
  executorWorkSessionId,
  plannerWorkSessionId,
  WorkSessionStore,
} from "../src/work-session.ts";
import {
  appendLegacyFixtureEvent,
  claudeResult,
  openTestStore,
  orchestratorFixture,
  seedLegacyTaskText,
} from "./local-orchestrator-fixture.ts";

const main = "a".repeat(40);
const checkoutAudit = {
  delivery: "checkout",
  treeDigest: "f".repeat(64),
  withheld: 0,
} as const;
const candidate = "b".repeat(40);
const squashCommit = "c".repeat(40);
const budgets = { maxExecutionMs: 500, maxRetries: 1, maxTokens: 500 };
const goalContent = {
  title: "Document the fixtures",
  description: "Write an offline example.",
  acceptance: ["Explain the fixture"],
  scope: {
    actors: ["Executor"],
    profiles: ["base"],
    paths: ["docs/"],
    maxTasks: 5,
    budgets,
  },
};
const taskContent = {
  title: "Add example",
  description: "Write docs",
  acceptance: ["Explain usage"],
  paths: ["docs/example.md"],
  actor: "Executor",
  profile: "base",
  dependsOn: [],
  budgets,
};
type Store = ReturnType<typeof orchestratorFixture>["store"];

function register(store: Store, content: unknown = goalContent) {
  const proposal = store.proposeGoal(content, { kind: "operator" });
  return store.decide(proposal.id, {
    digest: proposal.digest,
    answerer: { kind: "human" },
    decision: "approve",
  }).goalId!;
}

function fixture() {
  const state = orchestratorFixture("goal-planning-");
  state.store.configureWorkflow("v2");
  return state;
}

function clarificationConductor(
  store: ReturnType<typeof fixture>["store"],
  askDecisionAuthor: NonNullable<
    ConstructorParameters<typeof Conductor>[0]["askDecisionAuthor"]
  >,
  tryVmJobSlot: ConstructorParameters<
    typeof Conductor
  >[0]["tryVmJobSlot"] = () => () => {},
) {
  return new Conductor({
    store,
    tasks: {
      readV2VerificationDigest: () => "f".repeat(64),
      initializeV2: async () => assert.fail("unexpected Task initialization"),
      openV2: async () => assert.fail("unexpected Task opening"),
    },
    currentMain: async () => assert.fail("unexpected main read"),
    askDecisionAuthor,
    tryVmJobSlot,
  });
}

function answer(
  { request, executionId }: GoalPlannerInput,
  decision: object,
  context = {},
) {
  return {
    invocationId: executionId,
    answer: JSON.stringify({
      readNoteVersion: request.readNoteVersion,
      triggerEventId: request.triggerEventId,
      ...context,
      decision,
    }),
  };
}

function nextTask(adoptedHandoffIds: string[] = []) {
  return {
    kind: "next",
    remaining: ["Verify the example"],
    tasks: [
      {
        title: taskContent.title,
        description: taskContent.description,
        acceptance: taskContent.acceptance,
        predictedPaths: taskContent.paths,
        pacing: { kind: "start" },
        overlap: "low",
        impact: "Docs only",
        rationale: "Start with the example",
        adoptedHandoffIds,
      },
    ],
  };
}

function completion(kind: string, id: string) {
  return {
    kind: "complete",
    evidence: [{ criterionId: "criterion-1", refs: [{ kind, id }] }],
  };
}

async function turn(
  store: Store,
  run: GoalPlanner["run"],
  contains: GoalPlanner["contains"] = async () => false,
  now?: number,
) {
  const input = store.nextGoalPlanningTurn(now);
  assert.ok(input);
  return planGoal(
    store,
    async () => main,
    { run, contains },
    input,
    () => true,
  );
}

test("the Conductor registers a Planner Task with a reference-only title and audits the advisory", async () => {
  using f = fixture();
  const { store, root } = f;
  const goalId = register(store);
  const title = "ADR 0014 L4";
  await turn(store, async (input) => {
    const actor = runner(store, async (plan, id) => {
      const prompt = plan.command.argv.join(" ");
      assert.match(
        prompt,
        /title as a short noun phrase describing what will change/,
      );
      assert.match(prompt, /configured output language/);
      assert.match(
        prompt,
        /at most 20 characters in Japanese and about 40 characters in English/,
      );
      assert.match(
        prompt,
        /document numbers, line numbers and internal identifiers in the description/,
      );
      const decision = nextTask();
      decision.tasks[0]!.title = title;
      return {
        id,
        outcome: "ok",
        response: Buffer.from(
          claudeResult({ result: answer(input, decision).answer }),
        ),
      };
    });
    return actor.runGoalPlanner(input, root, () => false);
  });
  const [task] = store.listTasks(goalId);
  assert.equal(task?.content.title, title);
  assert.partialDeepStrictEqual(
    store
      .listEvents({ subjectId: task!.id, limit: 20 })
      .find(({ kind }) => kind === "task.auto-registered")?.data,
    { titleIssues: ["reference-only"] },
  );
});

function addTask(store: Store, goalId: string) {
  const receipt = store.proposeTask(
    { ...taskContent, goalId },
    { kind: "host" },
  );
  assert.equal(receipt.status, "registered");
  return receipt.taskId;
}

test("prepareGoalHandoffs records a withdrawn Task's executor handoff", async () => {
  using f = fixture();
  const goalId = register(f.store);
  const taskId = addTask(f.store, goalId);
  const doneTaskId = addTask(f.store, goalId);
  const doneInitial = f.store.transitionV2Task(doneTaskId, 0, {
    stage: "implement",
    reason: "fixture",
    baseMainCommit: main,
    candidateCommit: candidate,
  })!;
  f.store.transitionV2Task(doneTaskId, doneInitial.revision, {
    stage: "done",
    reason: "pr-merged",
  });
  const initial = f.store.transitionV2Task(taskId, 0, {
    stage: "implement",
    reason: "fixture",
    baseMainCommit: main,
    candidateCommit: candidate,
  })!;
  const executionId = randomUUID();
  f.store.workflowWrite((db, audit) => {
    audit.append("conductor.execution-started", "task", taskId, {
      executionId,
      reservedGoalId: goalId,
      work: "task",
    });
    saveExecutorCheckpoint(
      db,
      audit,
      initial,
      candidate,
      "Verified the local fixture.",
      executionId,
    );
    transitionV2Task(db, audit, taskId, initial.revision, {
      stage: "withdrawn",
      reason: "operator-withdraw",
    });
    audit.append("conductor.execution-finished", "task", taskId, {
      executionId,
      outcome: "succeeded",
    });
  });

  assert.equal(f.store.prepareGoalHandoffs(goalId), true);
  assert.equal(
    f.store
      .getGoalNote(goalId)!
      .sections["findings-handoff"].some(
        ({ provenance }) =>
          provenance.taskId === taskId &&
          provenance.executionId === executionId,
      ),
    true,
  );
  assert.equal(
    f.store
      .getGoalNote(goalId)!
      .sections["host-records"]?.some(
        ({ provenance, stage }) =>
          provenance.taskId === taskId && stage === "withdrawn",
      ),
    true,
  );
});

test("idle planning and planning triggers include both terminal stage records", () => {
  using f = fixture();
  const goalId = register(f.store);
  const terminalTask = (stage: "done" | "withdrawn") => {
    const taskId = addTask(f.store, goalId);
    const state = f.store.transitionV2Task(taskId, 0, {
      stage: "implement",
      reason: "fixture",
      baseMainCommit: main,
      candidateCommit: candidate,
    })!;
    f.store.transitionV2Task(taskId, state.revision, {
      stage,
      reason: stage === "done" ? "pr-merged" : "operator-withdraw",
    });
    return taskId;
  };
  terminalTask("done");
  const withdrawnTaskId = terminalTask("withdrawn");
  const withdrawnEvent = f.store
    .listEvents({ subjectId: withdrawnTaskId, limit: 20 })
    .find(
      ({ kind, data }) =>
        kind === "task.stage-changed" &&
        (data as { to?: string }).to === "withdrawn",
    );
  assert.ok(withdrawnEvent);
  f.store.workflowRead((db) => {
    assert.deepEqual(idlePlanningGoals(db), [{ id: goalId }]);
    assert.equal(planningTrigger(db, goalId), withdrawnEvent.id);
  });
});

test("discarding Goal ownership ignores done and withdrawn Tasks", () => {
  using f = fixture();
  const goalId = register(f.store);
  const terminal = (stage: "done" | "withdrawn") => {
    const taskId = addTask(f.store, goalId);
    const started = f.store.transitionV2Task(taskId, 0, {
      stage: "implement",
      reason: "fixture",
      baseMainCommit: main,
      candidateCommit: candidate,
      holdReason: "publish-disabled",
    })!;
    f.store.transitionV2Task(taskId, started.revision, {
      stage,
      reason: stage === "done" ? "pr-merged" : "operator-withdraw",
      holdReason: "publish-disabled",
    });
  };
  terminal("done");
  terminal("withdrawn");
  f.store.workflowWrite((_db, audit) =>
    audit.append("goal.discard-authorized", "goal", goalId, {
      workflow: "v2",
      origin: "fixture",
    }),
  );
  assert.deepEqual(operatorGoal(f.store, goalId)?.turn, {
    owner: "ai",
    reason: { kind: "discarding" },
  });
});

test("v2 Planner registers Goal-external paths and records them as plan evidence", async () => {
  using f = fixture();
  const { store } = f;
  const goalId = register(store);
  const decision = nextTask();
  const outside = "support/example.ts";
  decision.tasks[0]!.predictedPaths = ["docs/example.md", outside];
  assert.equal(
    await turn(store, async (input) => answer(input, decision)),
    true,
  );
  assert.deepEqual(store.listProposals({ status: "pending" }), []);
  const [task] = store.listTasks(goalId);
  assert.ok(task);
  assert.deepEqual(task.content.paths, decision.tasks[0]!.predictedPaths);
  assert.partialDeepStrictEqual(
    store
      .listEvents({ subjectId: task.id, limit: 20 })
      .find(({ kind }) => kind === "task.auto-registered")?.data,
    { proposalId: task.proposalId, outsideGoalPaths: [outside] },
  );
  const proposal = await operatorProposal(store, f.root, task.proposalId);
  assert.ok(isProposal(proposal));
  assert.partialDeepStrictEqual(proposal, {
    status: "registered",
    pathsAreAdvisory: true,
    pathViolations: [outside],
  });
  const detail = await readOperatorTask(store, f.root, task.id);
  assert.ok(validTaskChanges("task.get", detail));
  assert.deepEqual(detail?.outsideGoalPaths, [outside]);
});

test("a v2 Planner Task outside Goal paths still needs approval under a token rule", async () => {
  using f = fixture();
  const { store } = f;
  const goalId = register(store);
  store.setRules(
    [
      {
        id: "budget-review",
        name: "Budget review",
        gate: "task-registration",
        action: "human",
        enabled: true,
        order: 0,
        conditions: { maxTokens: budgets.maxTokens },
      },
    ],
    "cli",
  );
  const decision = nextTask();
  decision.tasks[0]!.predictedPaths = ["outside.md"];
  assert.equal(
    await turn(store, async (input) => answer(input, decision)),
    true,
  );
  assert.deepEqual(store.listTasks(goalId), []);
  const [proposal] = store.listProposals({ status: "pending" });
  assert.ok(proposal);
  assert.partialDeepStrictEqual(store.getProposalDetails(proposal.id), {
    gate: "task-registration",
    policy: "human",
    source: "rule",
    ruleId: "budget-review",
  });
  assert.deepEqual(store.pendingRegistrationApprovals(0, 10).ids, []);
  assert.partialDeepStrictEqual(
    store
      .listEvents({ subjectId: goalId, limit: 20 })
      .find(({ kind }) => kind === "goal.planner-settled")?.data,
    { reason: "needs-human" },
  );
  assert.ok(
    store.decide(proposal.id, {
      digest: proposal.digest,
      decision: "approve",
      answerer: { kind: "human" },
    }).taskId,
  );
});

for (const toolchain of ["bun", "bun-glibc"] as const) {
  test(`Planner's next Task uses ${toolchain} when the Goal omits profiles`, async () => {
    using state = orchestratorFixture("goal-planning-", undefined, toolchain);
    const { store } = state;
    store.configureWorkflow("v2");
    const { profiles: _profiles, ...scope } = goalContent.scope;
    const id = register(store, { ...goalContent, scope });
    assert.deepEqual(store.getGoal(id)?.content.scope.profiles, [
      toolchain,
      "base",
      "db",
      "browser",
    ]);
    await turn(store, async (input) => answer(input, nextTask()));
    assert.deepEqual(
      store.listTasks(id).map(({ content }) => content.profile),
      [toolchain],
    );
  });
}

function merge(
  store: Store,
  taskId: string,
  commit: string,
  detail: string | null = null,
) {
  const state = store.knownV2Task(taskId)!;
  store.workflowWrite((db, audit) => {
    const operationId = randomUUID();
    audit.append("task.publish-authorized", "task", taskId, {
      step: "observe-merge",
      operationId,
      revision: state.revision,
    });
    audit.append("task.publish-result", "task", taskId, {
      step: "observe-merge",
      state: "merged",
      number: 7,
      destination: { repository: "owner/repo" },
      head: candidate,
      mergeCommit: commit,
      operationId,
      detail,
    });
    transitionV2Task(db, audit, taskId, state.revision, {
      stage: "done",
      reason: "pr-merged",
      baseMainCommit: main,
      candidateCommit: candidate,
      prNumber: 7,
    });
  });
  return store
    .listEvents({ subjectId: taskId, limit: 20 })
    .find(({ kind }) => kind === "task.publish-result")!.id;
}

test("the Conductor schedules the first Planner turn under the VM slot", async () => {
  using f = fixture();
  const id = register(f.store);
  assert.deepEqual(f.store.listTasks(id), []);
  let held = false;
  const conductor = new Conductor({
    store: f.store,
    tasks: {
      readV2VerificationDigest: () => "f".repeat(64),
      initializeV2: async () => assert.fail("no task before Planner"),
      openV2: async () => assert.fail("no task before Planner"),
    },
    currentMain: async () => main,
    tryVmJobSlot() {
      assert.equal(held, false);
      held = true;
      return () => {
        held = false;
      };
    },
    goalPlanner: {
      async run(input) {
        assert.equal(held, true);
        assert.ok(
          f.store
            .listEvents({ subjectId: id, limit: 10 })
            .some(({ kind }) => kind === "goal.planner-authorized"),
        );
        return answer(input, nextTask());
      },
      async contains() {
        return false;
      },
    },
  });
  assert.equal(await conductor.tick(), true);
  assert.equal(held, false);
  assert.equal(f.store.listTasks(id).length, 1);
  assert.equal(f.store.nextGoalPlanningTurn(), undefined);
});

test("a human Goal note survives restart with immutable versions and provenance", () => {
  using f = fixture();
  const id = register(f.store);
  const original = f.store.getGoalNote(id)!;
  assert.equal(original.version, 1);
  assert.equal(
    original.sections["purpose-acceptance"][0]?.provenance.writer,
    "human",
  );
  assert.equal(
    original.sections["purpose-acceptance"][0]?.provenance.sourceRecordId,
    f.store.getGoal(id)?.proposalId,
  );
  assert.throws(() =>
    f.store.editHumanGoalNote(
      id,
      1,
      { text: "forged", change: "scope" },
      "agent" as never,
    ),
  );
  assert.equal(
    f.store.editHumanGoalNote(
      id,
      1,
      { text: "Docs are already sufficient", change: "specification" },
      "operator-ui",
    ),
    null,
  );
  assert.equal(
    f.store.editHumanGoalNote(
      id,
      1,
      { text: "stale edit", change: "implementation" },
      "cli",
    ),
    "stale-goal-note",
  );
  using reopened = openTestStore(f.filename);
  const note = reopened.store.getGoalNote(id)!;
  assert.equal(note.version, 2);
  assert.notEqual(note.digest, original.digest);
  assert.deepEqual(
    note.sections["purpose-acceptance"],
    original.sections["purpose-acceptance"],
  );
  assert.equal(note.sections.decisions[0]?.provenance.trust, "canonical");
  assert.equal(
    reopened.store.workflowRead((db) =>
      db
        .query<{ count: number }>(
          "SELECT count(*) AS count FROM goal_note_versions WHERE goal_id = ?",
        )
        .get(id),
    )?.count,
    2,
  );
});

test("a long Goal seeds during registration and its canonical criteria fit per-file limits", () => {
  using f = fixture();
  const description = "d".repeat(20_000);
  const acceptance = Array.from({ length: 24 }, (_, i) =>
    String(i).padEnd(20_000, "a"),
  );
  const id = register(f.store, { ...goalContent, description, acceptance });
  const note = f.store.getGoalNote(id)!;
  assert.equal(
    note.sections["purpose-acceptance"][0]!.purpose,
    `${goalContent.title}\n\n${description}`,
  );
  assert.deepEqual(
    note.sections["purpose-acceptance"][0]!.acceptance.map(({ text }) => text),
    acceptance,
  );
  const files = goalNoteFiles(sliceForActor(note, "reviewer"));
  assert.ok(files.length > 1);
  assert.ok(files.every(({ bytes }) => bytes.length <= 256 * 1024));
});

test("schema 26 migration seeds the long v2 Goal and leaves the v1 Goal without a note", () => {
  using f = fixture();
  f.store.close();
  // Captured with OrchestratorStore at 6de6883 after real v1/v2 registration
  // and Task registration for G2. Neither Goal has an existing Goal note.
  writeFileSync(
    f.filename,
    gunzipSync(
      readFileSync(
        new URL("./fixtures/goal-planning-v26.sqlite.gz", import.meta.url),
      ),
    ),
  );
  using reopened = openTestStore(f.filename);
  const store = reopened.store;
  const id = store.getGoal("G2")!.id;
  assert.equal(store.getGoalNote("G1"), null);
  assert.equal(store.knownV2Task(store.listTasks(id)[0]!.id)?.stage, "plan");
  const note = store.getGoalNote(id)!;
  assert.equal(note.version, 1);
  const canonical = note.sections["purpose-acceptance"][0]!;
  assert.equal(canonical.provenance.writer, "human");
  assert.equal(
    canonical.purpose,
    `Schema 26 fixture\n\n${"Description ".repeat(1000)}`,
  );
  assert.equal(canonical.acceptance[0]!.text, "Acceptance ".repeat(1000));
});

test("a configured scanner screens the assembled seed before approval", async () => {
  using f = fixture();
  const proposal = f.store.proposeGoal(goalContent, { kind: "operator" });
  await assert.rejects(
    f.store.decideAsync(
      proposal.id,
      {
        digest: proposal.digest,
        decision: "approve",
        answerer: { kind: "human" },
      },
      undefined,
      async (...sources) => {
        if (
          sources.includes(`${goalContent.title}\n\n${goalContent.description}`)
        )
          throw new ClaudeRunError("credential-leak");
      },
    ),
    { code: "credential-leak" },
  );
  assert.equal(f.store.getProposalDetails(proposal.id)?.status, "pending");
  assert.equal(f.store.getGoal("G1"), null);
});

test("the configured scanner screens assembled Planner rationale before writing it", async () => {
  using f = fixture();
  const id = register(f.store);
  await planGoal(
    f.store,
    async () => main,
    {
      run: async (input) => answer(input, nextTask()),
      contains: async () => false,
    },
    f.store.nextGoalPlanningTurn()!,
    () => true,
    async (...sources) => {
      if (
        sources.some(
          (source) =>
            typeof source === "string" && source.includes("\nPacing: "),
        )
      )
        throw new ClaudeRunError("credential-leak");
    },
  );
  assert.equal(f.store.goalBoundaryHeld(id), true);
  assert.equal(f.store.getGoalNote(id)?.version, 1);
  assert.deepEqual(f.store.listTasks(id), []);
});

test(
  "long-running Goals rotate old rationale, handoffs and review findings with provenance",
  // This fixture persists 55 rounds of planning and review evidence to SQLite.
  { timeout: 30_000 },
  async () => {
    using f = fixture();
    const id = register(f.store, {
      ...goalContent,
      scope: { ...goalContent.scope, maxTasks: 80 },
    });
    for (let i = 0; i < 55; i++) {
      await turn(f.store, async (input) => answer(input, nextTask()));
      const taskId = f.store
        .listTasks(id)
        .find(({ status }) => status === "registered")!.id;
      f.store.workflowWrite((db, audit) =>
        transitionV2Task(db, audit, taskId, f.store.v2Task(taskId)!.revision, {
          stage: "ai-review",
          reason: "check-passed",
          baseMainCommit: main,
          candidateCommit: candidate,
          candidateDigest: "d".repeat(64),
        }),
      );
      const { id: executionId } = f.store.createExecution({
        actor: "Reviewer",
        mode: "review",
        taskId,
        requestedBy: { kind: "host" },
      });
      f.store.startExecution(executionId);
      f.store.finishExecution(executionId, "succeeded");
      f.store.workflowWrite((db, audit) => {
        const state = f.store.knownV2Task(taskId)!;
        saveExecutorCheckpoint(
          db,
          audit,
          { ...state, baseMainCommit: main },
          candidate,
          frameExecutorProgress(
            Buffer.from(
              JSON.stringify({
                verified: "x".repeat(1950),
                remaining: "",
                next: "Continue",
              }),
            ),
          )!,
          randomUUID(),
        );
        const revision = state.revision + 1;
        saveV2CheckEvidence(db, taskId, revision, "feedback", {
          notes:
            "{broken JSON on one line}\n" +
            JSON.stringify({
              type: "ai-review",
              text: "Preserve this finding",
            }),
        });
        audit.append("task.review-feedback", "task", taskId, {
          revision,
          executionId,
        });
        transitionV2Task(db, audit, taskId, state.revision, {
          stage: "withdrawn",
          reason: "operator-withdraw",
        });
      });
    }
    const note = f.store.getGoalNote(id)!;
    assert.equal(note.sections["plan-rationale"].length, 32);
    assert.equal(note.sections["settled-review-findings"].length, 32);
    assert.ok(note.sections["findings-handoff"].length < 55);
    assert.ok(note.archive && note.archive.count > 4);
    assert.match(note.archive.digest, /^[a-f0-9]{64}$/);
    const planner = sliceForActor(note, "planner");
    assert.deepEqual(planner.archive, note.archive);
    assert.equal(sliceForActor(note, "reviewer").archive, undefined);
    const version = note.version;
    assert.ok(f.store.prepareGoalHandoffs(id));
    assert.equal(f.store.getGoalNote(id)?.version, version);
    const archive = f.store.workflowRead((db) =>
      db
        .query<{ json: string }>(
          "SELECT entries_json AS json FROM goal_note_archives WHERE goal_id = ? ORDER BY version LIMIT 1",
        )
        .get(id),
    );
    assert.ok(JSON.parse(archive!.json)[0].entry.provenance.sourceRecordId);
  },
);

test("Planner adoption links a withdrawn Task's progress to only the selected Executor", async () => {
  using f = fixture();
  const id = register(f.store);
  const taskId = addTask(f.store, id);
  const memo = frameExecutorProgress(
    Buffer.from(
      JSON.stringify({
        verified: "A local fixture passed.",
        remaining: "Follow-up docs",
        next: "Add an example",
      }),
    ),
  )!;
  const executionId = randomUUID();
  f.store.workflowWrite((db, audit) => {
    const state = f.store.knownV2Task(taskId)!;
    saveExecutorCheckpoint(
      db,
      audit,
      { ...state, baseMainCommit: main },
      candidate,
      memo,
      executionId,
    );
    transitionV2Task(db, audit, taskId, state.revision, {
      stage: "withdrawn",
      reason: "operator-withdraw",
    });
  });
  const handoff = f.store.getGoalNote(id)!.sections["findings-handoff"][0]!;
  assert.equal(handoff.provenance.executionId, executionId);
  assert.equal(handoff.provenance.writer, "executor");
  assert.equal(handoff.provenance.trust, "untrusted-data");
  await turn(f.store, async (input) =>
    answer(input, nextTask([handoff.provenance.sourceRecordId])),
  );
  const [task] = f.store.listTasks(id).filter(({ id }) => id !== taskId);
  assert.ok(task);
  const note = f.store.getGoalNote(id)!;
  assert.equal(note.version, 3);
  assert.deepEqual(note.sections.decisions, []);
  assert.equal(
    note.sections["findings-handoff"][0]?.adoption?.sourceRecordId,
    handoff.provenance.sourceRecordId,
  );
  assert.deepEqual(f.store.selectedGoalHandoffs(task.id), [
    handoff.provenance.sourceRecordId,
  ]);
  assert.equal(
    sliceForActor(note, "executor", {
      taskId: task.id,
      selectedHandoffSourceIds: f.store.selectedGoalHandoffs(task.id),
    }).records.at(-1)?.treatment,
    "data",
  );
  assert.equal(sliceForActor(note, "reviewer").records.length, 1);
});

test("the current Planner ask is read from its held note version and screened for operators", async () => {
  using f = fixture();
  const { store, root } = f;
  const id = register(store);
  const text = [
    "criterion-7 の対象範囲はどれにしますか？",
    "A. 既存の利用者のみ",
    "B. すべての利用者",
    "C. 次のリリースまで保留",
    "",
    "推奨: A（互換性を維持できます）",
  ].join("\n");
  for (let i = 0; i < 2; i++)
    await turn(store, async (input) =>
      answer(input, { kind: "propose-decision", text }),
    );
  const note = store.getGoalNote(id)!;
  assert.deepEqual(note.sections.decisions, []);
  const heldEntry = note.sections["plan-rationale"][0]!;
  assert.equal(heldEntry.text, text);
  const hold = store
    .inboxRows(false, "", true)
    .find(({ goalId, code }) => goalId === id && code === "needs-human");
  assert.ok(hold);
  const expected = {
    text,
    invocationId: heldEntry.provenance.sourceRecordId,
    holdEventId: hold.id.slice("goal-v2-held:".length),
    noteVersion: note.version,
  };
  assert.deepEqual(store.v2GoalPlannerAsk(id), {
    ...expected,
    status: "available",
  });
  const project = { store, target: root };
  const concierge = await conciergeInbox(project);
  const conciergeHolds = concierge.filter(
    ({ kind }) => kind === "goal-v2-held",
  );
  assert.deepEqual(
    conciergeHolds.map(({ id }) => id),
    [hold.id],
  );
  assert.partialDeepStrictEqual(conciergeHolds[0], {
    title: "Goal G1 は Planner の質問への人の判断待ちです",
    plannerAsk: { text: text.replaceAll("\n", "\\u000a") },
  });
  assert.deepEqual(
    projectOperatorInbox(project)
      .filter(({ kind }) => kind === "goal-v2-held")
      .map((item) => [item.id, classify(item)]),
    [[hold.id, "decision"]],
  );
  assert.equal(store.nextGoalPlanningTurn(), undefined);

  const goal = await readOperatorGoal(store, root, id);
  const problems = await readOperatorProblems(store, root);
  assert.deepEqual(goal?.plannerAsk, expected);
  assert.partialDeepStrictEqual(problems, [
    {
      kind: "goal-v2-held",
      code: "needs-human",
      holdInboxId: hold.id,
      plannerAsk: expected,
    },
  ]);

  const scan: CredentialScanner = async (...sources) => {
    if (sources.includes(text)) throw new CredentialScanIncomplete();
  };
  const screenedGoal = await readOperatorGoal(store, root, id, {
    scan,
  });
  assert.deepEqual(screenedGoal?.plannerAsk, { withheld: true });
  assert.partialDeepStrictEqual(
    await readOperatorProblems(store, root, false, scan),
    [
      {
        kind: "goal-v2-held",
        plannerAsk: { withheld: true },
      },
    ],
  );

  // Individual fields pass, but together with an adjacent field the reply fails.
  for (const [method, result, adjacentField] of [
    ["goal.get", goal, "goalNote"],
    ["problem.list", problems, "holdInboxId"],
  ] as const) {
    await screenOperatorReadReply(
      method,
      result,
      JSON.stringify(result),
      async (...sources) => {
        if (
          sources.some(
            (source) =>
              typeof source === "string" &&
              source.includes('"plannerAsk":{"text"') &&
              source.includes(`"${adjacentField}":`),
          )
        )
          throw new CredentialScanIncomplete();
      },
    );
  }
  assert.deepEqual(goal?.plannerAsk, { withheld: true });
  assert.partialDeepStrictEqual(problems, [{ plannerAsk: { withheld: true } }]);

  assert.doesNotMatch(JSON.stringify(goal), /既存の利用者のみ/);
  assert.ok(goal?.goalNote?.sections["purpose-acceptance"].length);
  assert.doesNotMatch(JSON.stringify(screenedGoal), /既存の利用者のみ/);
  assert.ok(screenedGoal?.goalNote?.sections["purpose-acceptance"].length);

  // A later note version need not retain this rationale.
  const sourceRecordId = randomUUID();
  const laterAuthor = {
    ...heldEntry.provenance,
    sourceRecordId,
    executionId: sourceRecordId,
  };
  const laterNote = store.workflowWrite((db, audit) =>
    writeGoalNote(
      db,
      audit,
      id,
      {
        ...note.sections,
        "plan-rationale": [
          {
            ...heldEntry,
            provenance: laterAuthor,
            text: "A different rationale.",
          },
        ],
      },
      laterAuthor,
    ),
  );
  assert.ok(laterNote.ok);
  assert.ok(laterNote.note.version > note.version);

  assert.deepEqual(
    (await readOperatorGoal(store, root, id))?.plannerAsk,
    expected,
  );

  assert.equal(
    store.editHumanGoalNote(
      id,
      laterNote.note.version,
      { text: "Keep the approved format.", change: "specification" },
      "operator-ui",
    ),
    null,
  );
  assert.equal(store.nextGoalPlanningTurn()?.goal.id, id);
  assert.equal(store.v2GoalPlannerAsk(id), null);
  assert.equal(
    (await readOperatorGoal(store, root, id))?.plannerAsk,
    undefined,
  );
  assert.deepEqual(await readOperatorProblems(store, root, true), []);
});

test("legacy and unmatched needs-human holds remain visible without a Planner ask", async () => {
  using f = fixture();
  const { store, root } = f;
  const id = register(store);
  for (const data of [{}, { invocationId: randomUUID(), noteVersion: 1 }]) {
    store.workflowWrite((_db, audit) =>
      audit.append("goal.v2-held", "goal", id, {
        reason: "needs-human",
        ...data,
      }),
    );
    assert.equal(store.v2GoalPlannerAsk(id)?.status, "unavailable");
    assert.deepEqual((await readOperatorGoal(store, root, id))?.plannerAsk, {
      unavailable: true,
    });
    assert.partialDeepStrictEqual(await readOperatorProblems(store, root), [
      {
        kind: "goal-v2-held",
        plannerAsk: { unavailable: true },
      },
    ]);
  }
  store.workflowWrite((_db, audit) => {
    audit.append("goal.v2-held", "goal", id, { reason: "scan-incomplete" });
    audit.append("goal.v2-held", "goal", id, { reason: "needs-human" });
  });
  assert.equal(store.v2GoalPlannerAsk(id), null);
  assert.partialDeepStrictEqual(await readOperatorProblems(store, root), [
    {
      kind: "goal-v2-held",
      code: "scan-incomplete",
    },
  ]);
});

const structuredPlannerAsk = {
  question: "Which scope should the example cover?",
  options: [
    { label: "A", text: "Document the offline fixture." },
    { label: "B", text: "Document every fixture." },
  ],
  recommended: { label: "A", reason: "Keep the approved scope." },
  criterionIds: ["criterion-1"],
  card: {
    type: "scope-add",
    question: "全 fixture を対象にしますか？",
    options: [
      { label: "A", outcome: "範囲 維持" },
      { label: "B", outcome: "範囲 拡大" },
    ],
    recommended: "A",
    points: ["承認済みの範囲で足りるか"],
    paths: ["test/fixtures/", "AGENTS.md"],
  },
};

test("repeated human scope answers create a reviewable candidate at three", async () => {
  using f = fixture();
  const { store } = f;
  const id = register(store);
  const settings = store.policySettings();
  const askDecision = async (ask: unknown = structuredPlannerAsk) => {
    await turn(store, async (input) =>
      answer(input, {
        kind: "propose-decision",
        text: "Confirm the scope for the fixtures.",
        ask,
      }),
    );
    const pending = store.v2GoalPlannerAsk(id);
    assert.ok(pending?.status === "available");
    const { invocationId, holdEventId, noteVersion } = pending;
    return { invocationId, holdEventId, noteVersion };
  };
  const accept = async (
    answeredAsk: Awaited<ReturnType<typeof askDecision>>,
  ) => {
    assert.deepEqual(
      await dispatchPolicy(store, "goal.editNote", {
        id,
        version: store.getGoalNote(id)!.version,
        answeredAsk,
        edit: { change: "scope", text: "追加するパス\ntest/fixtures/" },
      }),
      { result: { ok: true } },
    );
  };
  const chooseSpecification = async () => {
    const answeredAsk = await askDecision({
      ...structuredPlannerAsk,
      card: { ...structuredPlannerAsk.card, type: "spec-choice", paths: null },
    });
    assert.deepEqual(
      await dispatchPolicy(store, "goal.editNote", {
        id,
        version: store.getGoalNote(id)!.version,
        answeredAsk,
        selectedLabel: "A",
        edit: {
          change: "specification",
          text: "A: Document the offline fixture.",
        },
      }),
      { result: { ok: true } },
    );
  };
  const previous = (answer: object, count: number) => {
    assert.deepEqual(
      store
        .humanDecisionSnapshot()
        .previous.find(({ type }) => type === "scope-add"),
      { type: "scope-add", answer, count },
    );
  };
  await accept(await askDecision());
  await chooseSpecification();
  await accept(await askDecision());
  previous({ kind: "Y" }, 2);
  assert.deepEqual(store.humanDecisionSnapshot().candidates, []);

  const third = await askDecision();
  const target = { kind: "goal", id, ...third };
  const decline = (destination: string) =>
    dispatchPolicy(store, "decision.declineScope", { target, destination });
  assert.deepEqual(await decline("分ける"), { result: {} });
  assert.deepEqual(await decline("分ける"), { result: {} });
  previous({ kind: "N", destination: "分ける" }, 1);
  assert.deepEqual(await decline("止めておく"), { result: {} });
  previous({ kind: "N", destination: "止めておく" }, 1);
  assert.equal(store.v2GoalPlannerAsk(id)?.status, "available");

  await accept(third);
  previous({ kind: "Y" }, 1);
  await accept(await askDecision());
  previous({ kind: "Y" }, 2);
  assert.deepEqual(store.humanDecisionSnapshot().candidates, []);
  await accept(await askDecision());
  previous({ kind: "Y" }, 3);

  using reopened = openTestStore(f.filename);
  const [candidate] = reopened.store.humanDecisionSnapshot().candidates;
  assert.ok(candidate);
  assert.partialDeepStrictEqual(candidate, {
    type: "scope-add",
    answer: { kind: "Y" },
    count: 3,
  });
  const [gray] = reopened.store.listEvents({
    subjectId: candidate.id,
    limit: 5,
  });
  assert.partialDeepStrictEqual(gray, {
    kind: "policy.gray-allowed",
    data: { category: "human-decision-repeat" },
  });
  assert.deepEqual(
    await dispatchPolicy(reopened.store, "decision.humanHistory", {}),
    { result: reopened.store.humanDecisionSnapshot() },
  );
  const beforeAdoption = store.activityRevision();
  assert.deepEqual(
    await dispatchPolicy(reopened.store, "decision.reviewCandidate", {
      id: candidate.id,
      decision: "adopt",
    }),
    { result: {} },
  );
  assert.deepEqual(store.humanDecisionSnapshot().candidates, []);
  assert.deepEqual(store.policySettings(), settings);
  assert.notEqual(store.activityRevision(), beforeAdoption);
  const [adopted] = store.adoptedDecisionRules();
  assert.deepEqual(adopted, {
    ...candidate,
    adoptedAt: store.listEvents({ subjectId: candidate.id, limit: 1 })[0]?.at,
  });
  assert.deepEqual(await dispatchPolicy(store, "decision.adoptedRules", {}), {
    result: [adopted],
  });
  assert.deepEqual(
    await dispatchPolicy(store, "decision.reviewCandidate", {
      id: candidate.id,
      decision: "reject",
    }),
    { error: { code: "invalid-transition" } },
  );
  const stillNeedsHuman = await askDecision();
  assert.equal(store.v2GoalPlannerAsk(id)?.status, "available");
  await accept(stillNeedsHuman);
  previous({ kind: "Y" }, 4);
  assert.deepEqual(store.humanDecisionSnapshot().candidates, []);
  const beforeRemoval = store.activityRevision();
  for (let attempt = 0; attempt < 2; attempt++)
    assert.deepEqual(
      await dispatchPolicy(reopened.store, "decision.removeRule", {
        id: candidate.id,
      }),
      { result: {} },
    );
  const removals = store
    .listEvents({ subjectId: candidate.id, limit: 10 })
    .filter(({ kind }) => kind === "decision.candidate-removed");
  assert.equal(removals.length, 1);
  assert.deepEqual(removals[0]?.data, { origin: "operator-ui" });
  assert.notEqual(store.activityRevision(), beforeRemoval);
  assert.deepEqual(await dispatchPolicy(store, "decision.adoptedRules", {}), {
    result: [],
  });
  assert.deepEqual(store.humanDecisionSnapshot().candidates, []);
  assert.deepEqual(store.policySettings(), settings);

  await chooseSpecification();
  await chooseSpecification();
  const [specification] = store.humanDecisionSnapshot().candidates;
  assert.ok(specification);
  assert.partialDeepStrictEqual(specification, {
    type: "spec-choice",
    answer: { kind: "choice", label: "A" },
    count: 3,
  });
  assert.deepEqual(
    await dispatchPolicy(store, "decision.reviewCandidate", {
      id: specification.id,
      decision: "reject",
    }),
    { result: {} },
  );
  assert.equal(
    store.listEvents({ subjectId: specification.id, limit: 1 })[0]?.kind,
    "decision.candidate-reviewed",
  );
  assert.deepEqual(
    await dispatchPolicy(store, "decision.removeRule", {
      id: specification.id,
    }),
    { error: { code: "invalid-transition" } },
  );
  assert.deepEqual(store.humanDecisionSnapshot().candidates, []);
});

test("structured and legacy asks surface together and screening withholds the whole structured ask", async () => {
  using f = fixture();
  const { store, root } = f;
  const text = "Choose which fixtures to document.";
  const legacyId = register(store);
  for (let i = 0; i < 2; i++)
    await turn(store, async (input) =>
      answer(input, { kind: "propose-decision", text }),
    );
  const structuredId = register(store, {
    ...goalContent,
    title: "Document offline fixtures",
  });
  await turn(store, async (input) =>
    answer(input, {
      kind: "propose-decision",
      text,
      ask: structuredPlannerAsk,
    }),
  );
  const legacy = (await readOperatorGoal(store, root, legacyId))?.plannerAsk;
  const goal = await readOperatorGoal(store, root, structuredId);
  const available = goal?.plannerAsk;
  assert.ok(legacy && "text" in legacy);
  assert.equal(Object.hasOwn(legacy, "structured"), false);
  assert.ok(available && "text" in available);
  assert.deepEqual(available.structured, structuredPlannerAsk);
  assert.deepEqual(available.humanReviewPaths, ["AGENTS.md"]);
  assert.deepEqual(available.criteria, [
    { id: "criterion-1", text: goalContent.acceptance[0] },
  ]);
  assert.deepEqual(
    store.workflowRead((db) =>
      db.query("SELECT * FROM goal_planner_asks").all(),
    ),
    [
      {
        invocation_id: available.invocationId,
        goal_id: structuredId,
        note_version: available.noteVersion,
        ask_json: canonicalJson(structuredPlannerAsk),
      },
    ],
  );
  const settled = store.workflowRead((db) =>
    db
      .query<{ data: string }>(
        "SELECT data FROM events WHERE kind = 'goal.planner-settled' AND subject_id = ?",
      )
      .all(structuredId)
      .map(({ data }) => JSON.parse(data)),
  );
  assert.partialDeepStrictEqual(settled.at(-1), {
    structuredAsk: true,
    structuredAskDigest: createHash("sha256")
      .update(canonicalJson(structuredPlannerAsk))
      .digest("hex"),
  });
  const problems = await readOperatorProblems(store, root);
  for (const [id, plannerAsk] of [
    [legacyId, legacy],
    [structuredId, available],
  ] as const) {
    const problem = problems.find(({ goalId }) => goalId === id);
    assert.ok(problem && "plannerAsk" in problem);
    assert.deepEqual(problem.plannerAsk, plannerAsk);
  }

  const sensitive = structuredPlannerAsk.recommended.reason;
  const scan: CredentialScanner = async (...sources) => {
    if (sources.includes(sensitive)) throw new CredentialScanIncomplete();
  };
  const screenedGoal = await readOperatorGoal(store, root, structuredId, {
    scan,
  });
  assert.deepEqual(screenedGoal?.plannerAsk, { withheld: true });
  assert.ok(!JSON.stringify(screenedGoal).includes(text));
  const screenedProblem = (
    await readOperatorProblems(store, root, false, scan)
  ).find(({ goalId }) => goalId === structuredId);
  assert.partialDeepStrictEqual(screenedProblem, {
    plannerAsk: { withheld: true },
  });

  const replyScan: CredentialScanner = async (...sources) => {
    if (
      sources.some(
        (source) => typeof source === "string" && source.includes(sensitive),
      )
    )
      throw new CredentialScanIncomplete();
  };
  await screenOperatorReadReply(
    "goal.get",
    goal,
    JSON.stringify(goal),
    replyScan,
  );
  await screenOperatorReadReply(
    "problem.list",
    problems,
    JSON.stringify(problems),
    replyScan,
  );
  assert.deepEqual(goal?.plannerAsk, { withheld: true });
  assert.ok(!JSON.stringify(goal).includes(text));
  assert.ok(!JSON.stringify(problems).includes(sensitive));
  assert.partialDeepStrictEqual(
    problems.find(({ goalId }) => goalId === structuredId),
    {
      plannerAsk: { withheld: true },
    },
  );
});

for (const repair of [true, false]) {
  test(`invalid Planner ask is returned for repair (corrected: ${repair})`, async () => {
    using f = fixture();
    const { store, root } = f;
    const id = register(store);
    const text = "Choose which fixtures to document.";
    const { card: _card, ...legacy } = structuredPlannerAsk;
    const invalid = {
      ...legacy,
      card: { ...structuredPlannerAsk.card, question: "字".repeat(31) },
    };
    const decision = {
      kind: "propose-decision",
      text,
      ask: invalid,
    };
    await turn(store, async (input) => answer(input, decision));
    assert.equal(store.v2GoalPlannerAsk(id), null);
    assert.partialDeepStrictEqual(
      store
        .listEvents({ subjectId: id, limit: 10 })
        .find(({ kind }) => kind === "goal.planner-rejected")?.data,
      { reason: "invalid-answer", field: "card.question", rule: "too-long" },
    );
    await turn(store, async (input) => {
      assert.equal(input.request.previousFailure, "invalid-answer");
      const actor = runner(store, async (plan, id) => {
        assert.match(
          plan.command.argv.join(" "),
          /card\.question \(too-long\)/,
        );
        return {
          id,
          outcome: "ok",
          response: Buffer.from(
            claudeResult({
              result: answer(input, {
                ...decision,
                ask: repair ? structuredPlannerAsk : invalid,
              }).answer,
            }),
          ),
        };
      });
      return actor.runGoalPlanner(input, root, () => false);
    });
    const available = (await readOperatorGoal(store, root, id))?.plannerAsk;
    assert.ok(available && "text" in available);
    assert.equal(available.text, text);
    assert.deepEqual(
      available.structured,
      repair ? structuredPlannerAsk : legacy,
    );
    assert.equal(store.nextGoalPlanningTurn(), undefined);
  });
}

test("a structured string that fails the write screen prevents the ask and note from being stored", async () => {
  using f = fixture();
  const { store } = f;
  const id = register(store);
  const version = store.getGoalNote(id)?.version;
  const input = store.nextGoalPlanningTurn();
  assert.ok(input);
  await planGoal(
    store,
    async () => main,
    {
      contains: async () => false,
      run: async (input) =>
        answer(input, {
          kind: "propose-decision",
          text: "Choose a scope.",
          ask: structuredPlannerAsk,
        }),
    },
    input,
    () => true,
    async (...sources) => {
      if (sources.includes(structuredPlannerAsk.options[0]!.text))
        throw new CredentialScanIncomplete();
    },
  );
  assert.equal(store.getGoalNote(id)?.version, version);
  assert.equal(
    store.workflowRead(
      (db) =>
        db
          .query<{ reason: string }>(
            `SELECT json_extract(data, '$.reason') AS reason
         FROM events WHERE kind = 'goal.planner-rejected' AND subject_id = ?`,
          )
          .get(id)?.reason,
    ),
    "scan-incomplete",
  );
  assert.equal(store.v2GoalPlannerAsk(id), null);
});

test("Planner ask storage rolls back if the hold cannot be audited", async () => {
  using f = fixture();
  const { store } = f;
  const id = register(store);
  const version = store.getGoalNote(id)?.version;
  store.workflowWrite((db) =>
    db.exec(`
    CREATE TEMP TRIGGER reject_planner_hold BEFORE INSERT ON events
    WHEN NEW.kind = 'goal.v2-held'
    BEGIN SELECT RAISE(ABORT, 'test hold audit failure'); END;
  `),
  );
  await assert.rejects(
    turn(store, async (input) =>
      answer(input, {
        kind: "propose-decision",
        text: "Choose a scope.",
        ask: structuredPlannerAsk,
      }),
    ),
  );
  assert.equal(store.getGoalNote(id)?.version, version);
  assert.deepEqual(
    store.workflowRead((db) =>
      db.query("SELECT * FROM goal_planner_asks").all(),
    ),
    [],
  );
  assert.equal(store.v2GoalPlannerAsk(id), null);
});

test("audit-backed human criteria evidence closes a Goal without any Task", async () => {
  using f = fixture();
  const id = register(f.store);
  const edit = await dispatchPolicy(f.store, "goal.editNote", {
    id,
    version: 1,
    edit: {
      text: "An existing fixture meets criterion-1.",
      change: "specification",
    },
  });
  assert.ok(edit && "result" in edit);
  const decision = f.store.getGoalNote(id)!.sections.decisions[0]!;
  f.store.workflowWrite((db) =>
    db.exec(`
    CREATE TRIGGER require_goal_evidence_before_close BEFORE UPDATE OF status ON goals
    WHEN NEW.status = 'done' AND NOT EXISTS (
      SELECT 1 FROM events WHERE subject_id = NEW.id AND kind = 'goal.v2-completed'
    ) BEGIN SELECT RAISE(ABORT, 'missing completion audit'); END;
  `),
  );
  await turn(f.store, async (input) =>
    answer(
      input,
      completion("human-decision", decision.provenance.sourceRecordId),
    ),
  );
  assert.equal(f.store.getGoal(id)?.status, "done");
  assert.equal(f.store.listTasks(id).length, 0);
  assert.equal(
    (await readOperatorGoal(f.store, f.root, id))?.completionEvidence
      ?.evidence[0]?.refs[0]?.id,
    decision.provenance.sourceRecordId,
  );
});

test("an admitted Planner completes its Goal after Workplace admission closes", async () => {
  using f = fixture();
  const id = register(f.store);
  assert.ok(
    await dispatchPolicy(f.store, "goal.editNote", {
      id,
      version: 1,
      edit: {
        text: "An existing fixture meets criterion-1.",
        change: "specification",
      },
    }),
  );
  const decision = f.store.getGoalNote(id)!.sections.decisions[0]!;
  let open = true;
  let finishingReads = 0;
  const pending = f.store.nextGoalPlanningTurn();
  assert.ok(pending);
  await planGoal(
    f.store,
    async (options) => {
      if (!open) {
        assert.equal(options?.finishingWork, true);
        finishingReads++;
      }
      return main;
    },
    {
      contains: async () => false,
      async run(input) {
        open = false;
        return answer(
          input,
          completion("human-decision", decision.provenance.sourceRecordId),
        );
      },
    },
    pending,
    () => true,
    undefined,
    undefined,
    () => open,
  );
  assert.equal(finishingReads, 1);
  assert.equal(f.store.getGoal(id)?.status, "done");
  assert.equal(
    f.store
      .listEvents({ subjectId: id, limit: 50 })
      .filter(({ kind }) => kind === "goal.planner-authorized").length,
    1,
  );
});

for (const scenario of [
  "inherits",
  "explicit",
  "removed",
  "no echo",
] as const) {
  test(`human decision evidence for a structured ask: ${scenario}`, async () => {
    using f = fixture();
    const { store } = f;
    const id = register(store, {
      ...goalContent,
      acceptance:
        scenario === "explicit"
          ? [...goalContent.acceptance, "Include an invocation example"]
          : goalContent.acceptance,
    });
    await turn(store, async (input) =>
      answer(input, {
        kind: "propose-decision",
        text: "Choose which fixtures to document.",
        ask: structuredPlannerAsk,
      }),
    );
    const ask = store.v2GoalPlannerAsk(id);
    assert.ok(ask?.status === "available" && ask.structured);
    const { invocationId, holdEventId, noteVersion } = ask;
    const answeredAsk = { invocationId, holdEventId, noteVersion };
    const edit = {
      text:
        scenario === "explicit"
          ? "The existing invocation meets (criterion-2)."
          : scenario === "removed"
            ? `The existing fixture is sufficient (criterion-${noteVersion + 2}-1).`
            : "The existing offline fixture is sufficient.",
      change: "specification",
    };
    const params = { id, version: noteVersion, edit };
    if (scenario === "inherits") {
      const original = store.getGoalNote(id);
      for (const mismatch of [
        { invocationId: "other-invocation" },
        { holdEventId: "other-event" },
        { noteVersion: noteVersion + 1 },
      ]) {
        const stale = await dispatchPolicy(store, "goal.editNote", {
          ...params,
          answeredAsk: { ...answeredAsk, ...mismatch },
        });
        assert.deepEqual(stale, {
          error: { code: "invalid-params", message: "stale-planner-ask" },
        });
      }
      for (const invalidParams of [
        { ...params, answeredAsk: { ...answeredAsk, extra: true } },
        { ...params, answeredAsk: { ...answeredAsk, noteVersion: "2" } },
        {
          ...params,
          answeredAsk,
          edit: {
            purpose: goalContent.description,
            acceptance: goalContent.acceptance,
          },
        },
      ]) {
        const invalid = await dispatchPolicy(
          store,
          "goal.editNote",
          invalidParams,
        );
        assert.ok(invalid && "error" in invalid);
        assert.equal(invalid.error.code, "invalid-params");
      }
      assert.deepEqual(store.getGoalNote(id), original);
      assert.equal(
        store
          .listEvents({ subjectId: id, limit: 20 })
          .some(({ kind }) => kind === "goal.note-human-edited"),
        false,
      );
    }
    const saved = await dispatchPolicy(store, "goal.editNote", {
      ...params,
      ...(scenario !== "no echo" && { answeredAsk }),
    });
    assert.ok(saved && "result" in saved);
    const note = store.getGoalNote(id)!;
    const ref = note.sections.decisions[0]!.provenance.sourceRecordId;
    const criterionIds =
      scenario === "no echo"
        ? []
        : [scenario === "explicit" ? "criterion-2" : "criterion-1"];
    const criterionSource =
      scenario === "no echo"
        ? "none"
        : scenario === "explicit"
          ? "text"
          : "ask";
    const event = store
      .listEvents({ subjectId: id, limit: 10 })
      .find(({ kind }) => kind === "goal.note-human-edited");
    assert.partialDeepStrictEqual(event?.data, {
      sourceRecordId: ref,
      criterionIds,
      criterionSource,
      ...(scenario !== "no echo" && {
        answeredAsk: {
          ...answeredAsk,
          structuredAskDigest: createHash("sha256")
            .update(canonicalJson(structuredPlannerAsk))
            .digest("hex"),
        },
      }),
    });
    if (scenario === "no echo")
      assert.equal(Object.hasOwn(event!.data as object, "answeredAsk"), false);
    assert.equal(store.v2GoalPlannerAsk(id), null);
    if (scenario === "inherits") {
      assert.deepEqual(
        await dispatchPolicy(store, "goal.editNote", {
          ...params,
          answeredAsk,
        }),
        { error: { code: "invalid-params", message: "stale-planner-ask" } },
      );
      assert.deepEqual(store.getGoalNote(id), note);
    }
    if (scenario === "removed") {
      // A later criterion must not retroactively acquire this decision as evidence.
      assert.equal(
        store.editHumanGoalNote(
          id,
          note.version,
          {
            purpose: goalContent.description,
            acceptance: ["Explain the replacement fixture"],
          },
          "cli",
        ),
        null,
      );
      const updated = store.getGoalNote(id)!;
      const purposeEdit = store
        .listEvents({ subjectId: id, limit: 10 })
        .find(({ kind }) => kind === "goal.note-human-edited");
      assert.deepEqual(purposeEdit?.data, {
        version: updated.version,
        channel: "cli",
        sourceRecordId:
          updated.sections["purpose-acceptance"][0]!.provenance.sourceRecordId,
      });
    }
    await turn(store, async (input) => {
      assert.deepEqual(
        input.request.evidence.find(({ id }) => id === ref),
        {
          kind: "human-decision",
          id: ref,
          commit: null,
          criterionIds: scenario === "removed" ? [] : criterionIds,
          criterionSource: scenario === "removed" ? "none" : criterionSource,
        },
      );
      const currentCriteria =
        input.note.sections["purpose-acceptance"][0]!.acceptance;
      return answer(input, {
        kind: "complete",
        evidence: currentCriteria.map(({ id }) => ({
          criterionId: id,
          refs: [{ kind: "human-decision", id: ref }],
        })),
      });
    });
    assert.equal(
      store.getGoal(id)?.status,
      scenario === "inherits" ? "done" : "active",
    );
    if (scenario !== "inherits")
      assert.equal(
        store.nextGoalPlanningTurn()?.reason,
        "completion-evidence-invalid",
      );
  });
}

for (const scenario of [
  "merged",
  "held-merge",
  "foreign-pr",
  "check-on-main",
  "check-off-main",
  "check-wrong-candidate",
  "check-withdrawn",
  "check-squash",
  "missing-criterion",
] as const) {
  test(`completion evidence is checked for ${scenario}`, async () => {
    using f = fixture();
    const id = register(
      f.store,
      scenario === "missing-criterion"
        ? {
            ...goalContent,
            acceptance: ["Explain the fixture", "Include an example"],
          }
        : goalContent,
    );
    const task = addTask(
      f.store,
      scenario === "foreign-pr" ? register(f.store) : id,
    );
    let ref = "";
    let kind = "merged-pr";
    if (scenario.startsWith("check-")) {
      kind = "check-run";
      ref = f.store.beginCheckRun({
        taskId: task,
        name: "docs",
        location: "verification-vm",
        mode: "gate",
        point: "before-ai-review",
        commit: scenario === "check-wrong-candidate" ? main : candidate,
      });
      f.store.workflowWrite((db, audit) =>
        finishCheckRun(db, audit, { runId: ref, status: "passed" }),
      );
    }
    if (scenario === "check-withdrawn") {
      f.store.workflowWrite((db, audit) =>
        transitionV2Task(db, audit, task, f.store.v2Task(task)!.revision, {
          stage: "withdrawn",
          reason: "operator-withdraw",
        }),
      );
    } else {
      const pr = merge(
        f.store,
        task,
        scenario === "check-squash" ? squashCommit : candidate,
        scenario === "held-merge" ? "merge-unbound" : null,
      );
      ref ||= pr;
    }
    const valid = ["merged", "check-on-main", "check-squash"].includes(
      scenario,
    );
    const contains = async (commit: string, current: string) => {
      assert.equal(
        commit,
        scenario === "check-squash" ? squashCommit : candidate,
      );
      assert.equal(current, main);
      return scenario !== "check-off-main";
    };
    let attempts = 0;
    const run: GoalPlanner["run"] = async (input) => {
      attempts++;
      if (scenario === "missing-criterion")
        assert.equal(
          input.request.previousFailure,
          attempts === 1 ? undefined : "criterion-coverage",
        );
      return answer(input, completion(kind, ref));
    };
    if (scenario === "missing-criterion") {
      const conductor = new Conductor({
        store: f.store,
        tasks: {
          readV2VerificationDigest: () => "f".repeat(64),
          initializeV2: async () =>
            assert.fail("unexpected Task initialization"),
          openV2: async () => assert.fail("unexpected Task opening"),
        },
        currentMain: async () => main,
        tryVmJobSlot: () => () => {},
        goalPlanner: { run, contains },
      });
      assert.equal(await conductor.tick(), true);
      assert.equal(f.store.getGoal(id)?.status, "active");
      assert.equal(await conductor.tick(), true);
      assert.equal(await conductor.tick(), false);
      const events = f.store.listEvents({ subjectId: id, limit: 30 });
      assert.equal(
        events.filter(({ kind }) => kind === "goal.planner-authorized").length,
        2,
      );
      const holds = events.filter(({ kind }) => kind === "goal.v2-held");
      assert.equal(holds.length, 1);
      assert.partialDeepStrictEqual(holds[0]?.data, {
        reason: "criterion-coverage",
      });
    } else {
      await turn(f.store, run, contains);
      if (!valid) await turn(f.store, run, contains);
    }
    assert.equal(attempts, valid ? 1 : 2);
    assert.equal(f.store.getGoal(id)?.status, valid ? "done" : "active");
    assert.equal(
      f.store.getGoalCompletionEvidence(id)?.evidence[0]?.refs[0]?.id,
      valid ? ref : undefined,
    );
    if (!valid) {
      const code =
        scenario === "missing-criterion"
          ? "criterion-coverage"
          : "completion-evidence-invalid";
      assert.ok(
        f.store
          .inboxRows(false, "", true)
          .some((row) => row.goalId === id && row.code === code),
      );
    }
  });
}

test("stale replies get one durable re-ask across restart", async () => {
  using f = fixture();
  const id = register(f.store);
  await turn(f.store, async (input) =>
    answer(input, nextTask(), { triggerEventId: "past-event" }),
  );
  assert.deepEqual(f.store.listTasks(id), []);
  f.store.close();
  using reopened = openTestStore(f.filename);
  await turn(reopened.store, async (input) => {
    assert.equal(input.request.previousFailure, "stale-planner-answer");
    return answer(input, nextTask(), {
      readNoteVersion: input.request.readNoteVersion + 1,
    });
  });
  assert.equal(reopened.store.nextGoalPlanningTurn(), undefined);
  assert.ok(
    reopened.store
      .inboxRows(false, "", true)
      .some(({ code }) => code === "stale-planner-answer"),
  );
});

test("two interrupted Planner launches settle the trigger without launching again", async () => {
  using f = fixture();
  const id = register(f.store);
  const { store } = f;
  const candidate = store.nextGoalPlanningCandidate(Infinity);
  assert.ok(candidate);
  store.workflowWrite((_db, audit) => {
    for (const executionId of ["interrupted-first", "interrupted-second"])
      audit.append("goal.planner-authorized", "goal", id, {
        triggerEventId: candidate.event,
        executionId,
      });
  });

  const exhausted = store.nextGoalPlanningCandidate(Infinity);
  assert.equal(exhausted?.attempts, 2);
  let launches = 0;
  await turn(store, async (input) => {
    launches++;
    return answer(input, nextTask());
  });
  assert.equal(launches, 0);
  assert.equal(store.nextGoalPlanningCandidate(Infinity), undefined);
  assert.partialDeepStrictEqual(
    store
      .listEvents({ subjectId: id, limit: 20 })
      .find(({ kind }) => kind === "goal.planner-settled")?.data,
    { reason: "planner-interrupted", triggerEventId: candidate.event },
  );
});

for (const [state, overrides] of [
  ["scan failures", { attempts: 2, scanFailures: 3 }],
  ["settlement", { attempts: 2, settled: 1 }],
  ["a boundary hold", { attempts: 3, blocked: 1 }],
] as const) {
  test(`planGoal rejects exhausted attempts on a supplied turn with ${state}`, async () => {
    using f = fixture();
    const { store } = f;
    const id = register(store);
    const candidate = store.nextGoalPlanningCandidate(Infinity);
    assert.ok(candidate);

    const handled = await planGoal(
      store,
      async () => assert.fail("unexpected main read"),
      {
        run: async () => assert.fail("unexpected Planner launch"),
        contains: async () => assert.fail("unexpected commit lookup"),
      },
      { ...candidate, ...overrides },
      () => true,
    );

    assert.equal(handled, true);
    assert.deepEqual(
      store
        .listEvents({ subjectId: id, limit: 20 })
        .filter(({ kind }) => kind === "goal.planner-rejected")
        .map(({ data }) => data),
      [
        {
          triggerEventId: candidate.event,
          executionId: null,
          reason: "planner-interrupted",
        },
      ],
    );
  });
}

for (const reason of ["credential-leak", "scan-incomplete"] as const) {
  test(`a saved ${reason} boundary hold blocks Planner admission until cleared`, async () => {
    using f = fixture();
    const id = register(f.store);
    const { store } = f;
    assert.ok(store.nextGoalPlanningCandidate(Infinity));
    store.workflowWrite((_db, audit) => {
      audit.append("goal.v2-held", "goal", id, { reason });
    });
    assert.equal(store.goalBoundaryHoldReason(id), reason);
    assert.equal(store.nextGoalPlanningCandidate(Infinity), undefined);
    await store.clearGoalBoundaryHold(id, "cli", f.root);
    assert.equal(store.goalBoundaryHoldReason(id), undefined);
    assert.equal(store.nextGoalPlanningCandidate(Infinity)?.goal.id, id);
  });
}

test("goal changes during the Planner call supersede a previously valid reply", async () => {
  using f = fixture();
  const id = register(f.store);
  await turn(f.store, async (input) => {
    assert.equal(
      f.store.editHumanGoalNote(
        id,
        1,
        { text: "Human changed direction", change: "specification" },
        "cli",
      ),
      null,
    );
    return answer(input, nextTask());
  });
  assert.deepEqual(f.store.listTasks(id), []);
  assert.equal(f.store.nextGoalPlanningTurn()?.note.version, 2);
});

test("a boundary hold during planning prevents an otherwise valid Task proposal", async () => {
  using f = fixture();
  const id = register(f.store);
  await turn(f.store, async (input) => {
    f.store.workflowWrite((_db, audit) =>
      audit.append("goal.v2-held", "goal", id, { reason: "credential-leak" }),
    );
    return answer(input, nextTask());
  });
  assert.deepEqual(f.store.listTasks(id), []);
  assert.equal(f.store.getGoalNote(id)?.version, 1);
  assert.ok(
    f.store
      .inboxRows(false, "", true)
      .some(({ code }) => code === "credential-leak"),
  );
});

test("a Goal changed during Planner input screening prevents actor launch", async () => {
  using f = fixture();
  const id = register(f.store);
  let edited = false;
  const actor = runner(
    f.store,
    async () => assert.fail("stale Planner launch"),
    async () => {
      if (!edited) {
        edited = true;
        f.store.editHumanGoalNote(
          id,
          1,
          { text: "Use the new format.", change: "specification" },
          "cli",
        );
      }
    },
  );
  await turn(f.store, (input) =>
    actor.runGoalPlanner(input, f.root, () => true),
  );
  assert.equal(f.store.nextGoalPlanningTurn()?.note.version, 2);
  assert.equal(
    f.store
      .listEvents({ subjectId: id, limit: 100 })
      .some(({ kind }) => kind === "goal.note-delivered"),
    false,
  );
});

test("audit failure prevents Planner launch and Goal closure", async () => {
  for (const kind of ["goal.planner-authorized", "goal.v2-completed"]) {
    using f = fixture();
    const id = register(f.store);
    assert.equal(
      f.store.editHumanGoalNote(
        id,
        1,
        { text: "Approved evidence for criterion-1", change: "specification" },
        "cli",
      ),
      null,
    );
    const source =
      f.store.getGoalNote(id)!.sections.decisions[0]!.provenance.sourceRecordId;
    f.store.workflowWrite((db) =>
      db.exec(`
      CREATE TRIGGER fail_goal_audit BEFORE INSERT ON events WHEN NEW.kind = '${kind}'
      BEGIN SELECT RAISE(ABORT, 'fake audit failure'); END;
    `),
    );
    let launches = 0;
    await assert.rejects(
      turn(f.store, async (input) => {
        launches++;
        return answer(input, completion("human-decision", source));
      }),
      { code: "write-failed" },
    );
    assert.equal(launches, kind === "goal.planner-authorized" ? 0 : 1);
    using reopened = openTestStore(f.filename);
    assert.equal(reopened.store.getGoal(id)?.status, "active");
    assert.equal(reopened.store.getGoalCompletionEvidence(id), null);
  }
});

function runner(
  store: Store,
  runPlanner: ConstructorParameters<typeof ActorRunner>[0]["runPlanner"],
  scan?: ConstructorParameters<typeof ActorRunner>[0]["scan"],
  context: ConstructorParameters<
    typeof ActorRunner
  >[0]["context"] = async () => [],
  preparePlannerWorkspace?: NonNullable<
    ConstructorParameters<typeof ActorRunner>[0]["tasks"]
  >["preparePlannerWorkspace"],
) {
  return new ActorRunner({
    store,
    runPlanner,
    ...(preparePlannerWorkspace && {
      tasks: {
        preparePlannerWorkspace,
        open: async () => assert.fail("unexpected Task"),
        diff: async () => assert.fail("unexpected diff"),
      },
    }),
    ...(scan && { scan }),
    model: "haiku",
    harness: claudeRoleHarness({
      tools: [],
      auth: { mode: "external" },
      model: "haiku",
    }),
    runReviewer: async () => {
      throw new Error("unexpected reviewer");
    },
    instructionLayers: (commit, role) =>
      readInstructionLayers(
        { instructionFile: async () => ({ state: "absent" }) },
        commit,
        role,
      ),
    context,
  });
}

for (const scenario of ["checkout", "run-failure", "fallback"] as const) {
  test(`Planner binds source to pinned main on a goal turn (${scenario})`, async () => {
    using f = fixture();
    const goalId = register(f.store);
    const request = f.store.nextGoalPlanningTurn()!;
    const repository = { gitDir: "/fixture/git", tree: "/fixture/tree.tar" };
    const fallback = scenario === "fallback";
    const runError = new Error("fixture run failure");
    let prepared = false;
    let cleaned = false;
    let ran = false;
    const actor = runner(
      f.store,
      async (plan, id) => {
        assert.ok(prepared);
        assert.equal(cleaned, false);
        assert.deepEqual(
          plan.sandbox.repository,
          fallback ? undefined : repository,
        );
        const repoFiles = plan.sandbox.readOnlyFiles
          ?.map(({ path }) => path)
          .filter((path) => path.startsWith("repo/"));
        assert.deepEqual(
          repoFiles,
          fallback ? ["repo/README.md", "repo/files.txt"] : [],
        );
        const prompt = plan.command.argv.join(" ");
        if (fallback)
          assert.match(prompt, /checkout is unavailable.*\/review\/repo\//);
        else {
          assert.ok(prompt.includes(main));
          assert.match(prompt, /read-only at \/workspace/);
        }
        assert.partialDeepStrictEqual(
          f.store
            .listEvents({ subjectId: goalId, limit: 30 })
            .find(({ kind }) => kind === "goal.note-delivered")?.data,
          {
            source: fallback
              ? { commit: main, delivery: "context", reason: "output-limit" }
              : { commit: main, ...checkoutAudit },
          },
        );
        ran = true;
        if (scenario === "run-failure") throw runError;
        return {
          id,
          outcome: "ok",
          response: Buffer.from(
            claudeResult({
              result: JSON.stringify({
                readNoteVersion: request.note.version,
                triggerEventId: request.event,
                decision: nextTask(),
              }),
            }),
          ),
        };
      },
      undefined,
      async (commit, goalRepository) => {
        assert.ok(fallback);
        assert.equal(commit, main);
        assert.equal(goalRepository, false);
        return [
          { path: "README.md", bytes: Buffer.from("README") },
          { path: "files.txt", bytes: Buffer.from("README.md") },
        ];
      },
      async (commit) => {
        assert.equal(commit, main);
        prepared = true;
        if (fallback) throw new GitIntegrationError("output-limit");
        return {
          repository,
          treeDigest: checkoutAudit.treeDigest,
          withheld: checkoutAudit.withheld,
          cleanup: async () => {
            cleaned = true;
          },
        };
      },
    );
    await turn(f.store, async (input) => {
      const pending = actor.runGoalPlanner(input, f.root, () => false);
      if (scenario === "run-failure") {
        await assert.rejects(pending, (error) => error === runError);
        throw new GoalPlannerFailure("fixture-run-failure");
      }
      return pending;
    });
    assert.ok(ran);
    assert.equal(cleaned, !fallback);
    assert.equal(
      f.store.listTasks(goalId).length,
      scenario === "run-failure" ? 0 : 1,
    );
  });
}

for (const scenario of [
  "checkout",
  "custom-pattern",
  "unsafe-link",
  "import-failed",
  "fallback-scan-incomplete",
] as const) {
  test(`Planner prepares a screened pinned source (${scenario})`, async () => {
    using f = fixture();
    let goalId = register(f.store);
    let request = f.store.nextGoalPlanningTurn()!;
    const checkout = scenario === "checkout" || scenario === "custom-pattern";
    const repoRoot = join(f.root, "checkout");
    const directory = join(f.root, "state");
    mkdirSync(repoRoot);
    mkdirSync(directory, { mode: 0o700 });
    const git = (...args: string[]) =>
      execFileSync("/usr/bin/git", args, {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "Fixture",
          GIT_AUTHOR_EMAIL: "fixture@localhost",
          GIT_COMMITTER_NAME: "Fixture",
          GIT_COMMITTER_EMAIL: "fixture@localhost",
        },
      }).trim();
    git("init", "--quiet", "--template=", "--initial-branch=main");
    writeFileSync(join(repoRoot, "README.md"), "fixture README");
    if (scenario === "checkout") {
      writeFileSync(join(repoRoot, "withheld.txt"), "Bearer " + "a".repeat(30));
      writeFileSync(join(repoRoot, "incomplete.txt"), "fixture source");
      mkdirSync(join(repoRoot, ".LoCaL"));
      writeFileSync(join(repoRoot, ".LoCaL", "x"), "local fixture");
    }
    if (scenario === "custom-pattern")
      writeFileSync(join(repoRoot, "withheld.txt"), "fixture-custom-match");
    if (scenario === "unsafe-link")
      symlinkSync("/fixture/absolute", join(repoRoot, "unsafe"));
    git("add", ".");
    git("commit", "--quiet", "-m", "Planner fixture");
    const pinned = git("rev-parse", "HEAD");
    const unused = () => assert.fail("unexpected actor invocation");
    const executor = createTaskExecutor({
      repoRoot:
        scenario === "import-failed" || scenario === "fallback-scan-incomplete"
          ? join(repoRoot, "missing")
          : repoRoot,
      directory,
      store: f.store,
      worker: unused,
      reviewer: claudeRoleHarness({
        tools: [],
        auth: { mode: "external" },
        model: "haiku",
      }),
      host: { runWorker: unused, runReviewer: unused, runVerification: unused },
    });
    let calls = 0;
    let checked = false;
    const reason =
      scenario === "unsafe-link" ? "unsupported-entry" : "import-failed";
    const actor = runner(
      f.store,
      async (plan, id) => {
        calls++;
        const events = f.store.listEvents({ subjectId: goalId, limit: 30 });
        const delivered = events.find(
          ({ kind }) => kind === "goal.note-delivered",
        )?.data;
        const repository = plan.sandbox.repository;
        if (checkout) {
          assert.ok(repository);
          const archive = readFileSync(repository.tree);
          assert.deepEqual(
            readTar(archive, undefined, true).map(({ path, data }) => [
              path,
              Buffer.from(data).toString(),
            ]),
            [["README.md", "fixture README"]],
          );
          assert.equal(
            git(
              `--git-dir=${repository.gitDir}`,
              "cat-file",
              "--batch-all-objects",
              "--batch-check",
            ),
            "",
          );
          assert.equal(
            git(`--git-dir=${repository.gitDir}`, "for-each-ref"),
            "",
          );
          assert.partialDeepStrictEqual(delivered, {
            source: {
              commit: pinned,
              delivery: "checkout",
              treeDigest: createHash("sha256").update(archive).digest("hex"),
              withheld: scenario === "checkout" ? 2 : 1,
            },
          });
          assert.deepEqual(
            events
              .filter(({ kind }) => kind === "goal.planner-context-withheld")
              .map(({ data }) => data),
            [
              {
                executionId: id,
                reason: "credential-leak",
                digest: createHash("sha256")
                  .update("withheld.txt")
                  .digest("hex"),
              },
              ...(scenario === "checkout"
                ? [
                    {
                      executionId: id,
                      reason: "scan-incomplete",
                      digest: createHash("sha256")
                        .update("incomplete.txt")
                        .digest("hex"),
                    },
                  ]
                : []),
            ],
          );
          assert.match(
            plan.command.argv.join(" "),
            /There is no Git history.*Files that failed credential screening were withheld.*Never quote secret or credential-like values/,
          );
        } else {
          assert.equal(repository, undefined);
          assert.ok(
            plan.sandbox.readOnlyFiles?.some(
              ({ path }) => path === "repo/README.md",
            ),
          );
          assert.ok(
            plan.sandbox.readOnlyFiles?.some(
              ({ path }) => path === "repo/files.txt",
            ),
          );
          assert.partialDeepStrictEqual(delivered, {
            source: { commit: pinned, delivery: "context", reason },
          });
        }
        checked = true;
        return {
          id,
          outcome: "ok",
          response: Buffer.from(
            claudeResult({
              result: JSON.stringify({
                readNoteVersion: request.note.version,
                triggerEventId: request.event,
                decision: nextTask(),
              }),
            }),
          ),
        };
      },
      scenario === "custom-pattern"
        ? createCredentialScanner(
            { leakPatterns: ["fixture-custom-match"] },
            directory,
            () => {},
          )
        : async (...sources) => {
            if (
              (scenario === "checkout" &&
                sources.includes("repo/incomplete.txt")) ||
              (scenario === "fallback-scan-incomplete" &&
                sources.includes("repo/README.md"))
            )
              throw new CredentialScanIncomplete();
          },
      (commit, goalRepository, options) => {
        assert.ok(!checkout);
        assert.equal(commit, pinned);
        assert.equal(goalRepository, false);
        assert.equal(options?.screenedFallback, true);
        return conciergeContextFromCommit(
          repoRoot,
          directory,
          pinned,
          false,
          false,
        );
      },
      executor.preparePlannerWorkspace,
    );
    const plan = () =>
      planGoal(
        f.store,
        async () => pinned,
        {
          contains: async () => false,
          run: (input) => {
            const result = actor.runGoalPlanner(input, f.root, () => false);
            if (scenario !== "fallback-scan-incomplete") return result;
            return assert
              .rejects(result, { code: "scan-incomplete" })
              .then(() => {
                throw new GoalPlannerFailure("scan-incomplete");
              });
          },
        },
        request,
        () => true,
      );
    await plan();
    assert.equal(calls, scenario === "fallback-scan-incomplete" ? 0 : 1);
    assert.equal(checked, scenario !== "fallback-scan-incomplete");
    assert.equal(f.store.listTasks(goalId).length, calls);
    if (scenario === "custom-pattern") {
      const evidence = () =>
        readdirSync(directory).filter((path) =>
          path.startsWith("credential-leak-"),
        );
      const firstEvidence = evidence();
      assert.equal(firstEvidence.length, 1);
      goalId = register(f.store, {
        ...goalContent,
        title: "Plan another fixture",
      });
      request = f.store.nextGoalPlanningTurn()!;
      assert.equal(request.note.goalId, goalId);
      await plan();
      assert.equal(calls, 2);
      assert.equal(f.store.listTasks(goalId).length, 1);
      assert.deepEqual(evidence(), firstEvidence);
    }
    const worktrees = join(directory, "worktrees");
    if (existsSync(worktrees)) assert.deepEqual(readdirSync(worktrees), []);
  });
}

test("A Codex Planner reads the strict answer schema with nullable fields required", async () => {
  using f = fixture();
  register(f.store);
  let schema: unknown;
  await turn(f.store, (input) => {
    const actor = new ActorRunner({
      store: f.store,
      runPlanner: async (plan) => {
        const file = plan.sandbox.readOnlyFiles?.find(({ path }) =>
          path.endsWith("planner-answer-schema.json"),
        );
        schema = file && JSON.parse(Buffer.from(file.bytes).toString());
        throw new Error("captured");
      },
      model: "gpt-6.2-sol",
      harness: claudeRoleHarness({
        tools: [],
        auth: { mode: "external" },
        model: "haiku",
      }),
      plannerHarness: codexRoleHarness(
        { endpoint: { kind: "host-port", port: 8080 }, model: "gpt-6.2-sol" },
        [],
      ),
      runReviewer: async () => {
        throw new Error("unexpected reviewer");
      },
      instructionLayers: (commit, role) =>
        readInstructionLayers(
          { instructionFile: async () => ({ state: "absent" }) },
          commit,
          role,
        ),
      context: async () => [],
    });
    return actor
      .runGoalPlanner(input, f.root, () => false)
      .catch(() => {
        throw new GoalPlannerFailure("captured");
      });
  }).catch(() => {});
  assert.deepEqual(schema, plannerAnswerStrictTransportSchema);
});

test("A Claude Planner answer that omits the recommendation stores it as null", async () => {
  using f = fixture();
  const id = register(f.store);
  const {
    recommended: _recommended,
    card: { recommended: _cardRecommended, ...card },
    ...details
  } = structuredPlannerAsk;
  const ask = { ...details, card };
  await turn(f.store, (input) => {
    const actor = runner(f.store, async (_plan, id) => ({
      id,
      outcome: "ok",
      response: Buffer.from(
        claudeResult({
          result: answer(input, {
            kind: "propose-decision",
            text: "Choose a scope.",
            ask,
          }).answer,
        }),
      ),
    }));
    return actor.runGoalPlanner(input, f.root, () => false);
  });
  const plannerAsk = (await readOperatorGoal(f.store, f.root, id))?.plannerAsk;
  assert.ok(plannerAsk && "text" in plannerAsk);
  assert.deepEqual(plannerAsk.structured, { ...ask, recommended: null });
});

for (const mode of ["diagnosis", "scope", "scope scan"] as const) {
  const name = {
    diagnosis:
      "A diagnosis replan delivers the Goal note without a Planner session audit",
    scope: "Planner receives scopeRequest in task-diagnosis.json",
    "scope scan": "Planner screens decoded scopeRequest fields before launch",
  }[mode];
  test(name, async () => {
    using f = fixture();
    const goalId = register(f.store);
    const taskId = addTask(f.store, goalId);
    const state = f.store.knownV2Task(taskId)!;
    const held = f.store.transitionV2Task(taskId, state.revision, {
      stage: state.stage,
      reason: "recommended-replan",
      holdReason: "investigator-replan",
    })!;
    const executionId = randomUUID();
    const staleExecutionId = randomUUID();
    f.store.workflowWrite((_db, audit) => {
      for (const id of [staleExecutionId, executionId])
        audit.append("task.diagnosis-replan-authorized", "task", taskId, {
          revision: held.revision,
          executionId: id,
        });
    });
    const note = f.store.getGoalNote(goalId)!;
    const scopeRequest = {
      paths: ["src/audit.ts"],
      reason: "Check the audit update.",
    };
    let launches = 0;
    const actor = runner(
      f.store,
      async (plan, id) => {
        launches++;
        assert.equal(plan.command.workSession, undefined);
        const prompt = plan.command.argv.find((arg) =>
          arg.includes(
            mode === "diagnosis"
              ? "If the data supports replanning"
              : "requires a replan after a scope request",
          ),
        );
        assert.ok(prompt);
        assert.match(
          prompt,
          /The id of merged-pr evidence is a host record ID\. Use it in evidence refs and cite pull requests in prose as PR #<prNumber>\./,
        );
        assert.match(
          prompt,
          /Cite a human-decision evidence ID only for a criterion listed in its criterionIds\./,
        );
        const diagnosis = plan.sandbox.readOnlyFiles?.find(
          ({ path }) => path === "task-diagnosis.json",
        );
        assert.ok(diagnosis);
        if (mode === "scope")
          assert.deepEqual(
            JSON.parse(Buffer.from(diagnosis.bytes).toString()).scopeRequest,
            scopeRequest,
          );
        return {
          id,
          outcome: "ok",
          response: Buffer.from(claudeResult({ result: "{}" })),
        };
      },
      async (...sources) => {
        if (mode === "scope scan" && sources.includes(scopeRequest.reason))
          throw new CredentialScanIncomplete();
      },
    );
    const input: GoalPlannerInput = {
      goalId,
      executionId,
      main,
      note,
      replan: {
        taskId,
        revision: held.revision,
        ...(mode !== "diagnosis" && { scopeRequest }),
        diagnosis: {
          class: "task-content",
          evidence: [{ kind: "trace", ref: "fixture evidence" }],
          recommended: "replan",
        },
      },
      request: {
        readNoteVersion: note.version,
        triggerEventId: executionId,
        main,
        goalScope: f.store.getGoal(goalId)!.content.scope,
        goalConcurrency: 1,
        activeTasks: [],
        activeTasksTruncated: false,
        tasks: [],
        evidence: [],
      },
    };
    if (mode === "scope scan") {
      await assert.rejects(
        actor.runGoalPlanner(input, f.root, () => true),
        {
          code: "scan-incomplete",
        },
      );
      assert.equal(launches, 0);
      return;
    }
    await assert.rejects(
      actor.runGoalPlanner(
        { ...input, executionId: staleExecutionId },
        f.root,
        () => true,
      ),
      { code: "stale-planner-answer" },
    );
    await actor.runGoalPlanner(input, f.root, () => true);
    assert.equal(launches, 1);
    const kinds = f.store
      .listEvents({ subjectId: goalId, limit: 30 })
      .map(({ kind }) => kind);
    assert.ok(kinds.includes("goal.note-delivered"));
    assert.ok(!kinds.includes("goal.planner-session"));
  });
}

const session = "b912f718-c524-49ba-ae8d-647901e2a0d3";
const frame = (text = "prior Planner turn") =>
  Buffer.from(
    `projects/-review/${session}.jsonl\n${JSON.stringify({ text })}\n`,
  );

test("asking the Planner resumes its session and leaves the decision open", async () => {
  using f = fixture();
  const { store } = f;
  const id = register(store);
  await turn(store, async (input) =>
    answer(input, {
      kind: "propose-decision",
      text: "Choose which fixtures to document.",
      ask: structuredPlannerAsk,
    }),
  );
  const hold = store.v2GoalPlannerAsk(id)!;
  const subject = { kind: "goal", id, questionId: hold.holdEventId };
  const noteBefore = store.getGoalNote(id);
  const sessionId = store.goalPlannerSessionId(id);
  const sessions = new WorkSessionStore(f.root);
  const original = {
    status: "exited" as const,
    exitCode: 0,
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    workSession: frame(),
  };
  await sessions.capture(sessionId, "claude", original);
  const snapshot = await sessions.load(sessionId, "claude");
  const inbox = () =>
    projectOperatorInbox({ store, target: "fixture" }).find(
      (item) => item.id === `goal-v2-held:${hold.holdEventId}`,
    );
  assert.deepEqual(
    await decisionAskBackAction(store, { ...subject, note: "利点を教えて" }),
    {
      result: { queued: true },
    },
  );
  assert.partialDeepStrictEqual(inbox(), {
    askBack: { actor: "Planner", state: "asking", round: 1, remaining: 2 },
  });
  assert.deepEqual(await decisionAskBackAction(store, subject), {
    error: { code: "ask-back-pending" },
  });
  const modelStarted = Promise.withResolvers<void>();
  const modelFinished = Promise.withResolvers<void>();
  const actor = runner(store, async (plan, executionId, _context, options) => {
    assert.ok(plan.command.workSession?.restore);
    assert.equal(options?.decisionClarification, true);
    assert.equal(options?.plannerQuestion, true);
    const file = plan.sandbox.readOnlyFiles?.find(
      ({ path }) => path === "decision-question.json",
    );
    assert.ok(file);
    assert.partialDeepStrictEqual(
      JSON.parse(Buffer.from(file.bytes).toString()),
      {
        question: { text: "Choose which fixtures to document." },
        note: "利点を教えて",
      },
    );
    assert.ok(
      store
        .listEvents({ subjectId: id, limit: 30 })
        .some(({ kind }) => kind === "decision.ask-back-authorized"),
    );
    modelStarted.resolve();
    await modelFinished.promise;
    return {
      id: executionId,
      outcome: "ok",
      workSession: frame("clarification turn"),
      response: Buffer.from(
        claudeResult({
          result: JSON.stringify({
            kind: "answer",
            text: "既存の fixture なら再現しやすいです。",
          }),
        }),
      ),
    };
  });
  let released = false;
  const work = clarificationConductor(
    store,
    (input) => actor.explainPlannerDecision(input, f.root, true),
    () => () => {
      released = true;
    },
  ).tick();
  await Promise.race([
    modelStarted.promise,
    work.then(() => assert.fail("Planner did not start")),
  ]);
  assert.equal(released, false);
  assert.partialDeepStrictEqual(inbox(), { askBack: { state: "asking" } });
  assert.deepEqual(store.v2GoalPlannerAsk(id), hold);
  modelFinished.resolve();
  assert.equal(await work, true);
  assert.equal(released, true);
  assert.partialDeepStrictEqual(inbox(), {
    askBack: {
      state: "finished",
      answer: "既存の fixture なら再現しやすいです。",
    },
  });
  assert.deepEqual(store.getGoalNote(id), noteBefore);
  assert.deepEqual(await sessions.load(sessionId, "claude"), snapshot);
  const refreshed = projectOperatorInbox({ store, target: "fixture" });
  await screenOperatorReadReply(
    "inbox.list",
    refreshed,
    JSON.stringify(refreshed),
    async (...sources) => {
      if (sources.some((source) => String(source).includes("再現しやすい")))
        throw new ClaudeRunError("credential-leak");
    },
  );
  assert.partialDeepStrictEqual(
    refreshed.find((item) => item.id === inbox()?.id),
    {
      askBack: { state: "finished", failure: "credential-leak" },
    },
  );
  assert.doesNotMatch(JSON.stringify(refreshed), /再現しやすい/);
  assert.partialDeepStrictEqual(
    store
      .listEvents({ subjectId: id, limit: 30 })
      .find(({ kind }) => kind === "decision.ask-back-finished")?.data,
    {
      answer: "既存の fixture なら再現しやすいです。",
      trust: "untrusted-data",
    },
  );
});

test("an Executor clarification collects only its explanation and lets the human answer during the turn", async () => {
  using f = fixture();
  const { store } = f;
  const goal = register(store);
  const taskId = addTask(store, goal);
  const repo = join(f.root, "source");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync(
      "/usr/bin/git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@localhost",
        ...args,
      ],
      {
        cwd: repo,
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
  git("init", "--quiet", "--template=", "--initial-branch=main");
  git("commit", "--quiet", "--allow-empty", "-m", "Fixture");
  const base = git("rev-parse", "HEAD");
  const harness = claudeRoleHarness({
    tools: [],
    auth: { mode: "external" },
    model: "haiku",
  });
  const question = {
    kind: "specification",
    target: "order",
    evidence: "Existing fixtures sort by name.",
    text: "Which order should the fixtures use?",
  } as const;
  const exec = createTaskExecutor({
    directory: f.root,
    store,
    repoRoot: repo,
    worker: () => harness,
    reviewer: harness,
    host: {
      async runWorker(plan, executionId, _context, options) {
        assert.ok(executionId);
        assert.ok(plan.command.workSession?.restore);
        assert.equal(options?.decisionClarification, true);
        assert.deepEqual(plan.collectPaths, [decisionAskBackFile]);
        assert.equal(plan.collectTree, undefined);
        assert.equal(plan.sandbox.repository, undefined);
        const fields = plan.sandbox.readOnlyFiles?.find(
          ({ path }) => path === "task-fields.txt",
        );
        assert.ok(fields);
        assert.deepEqual(JSON.parse(Buffer.from(fields.bytes).toString()), {
          question,
          note: "",
        });
        const state = store.knownV2Task(taskId)!;
        const pending = store.v2TaskOperatorView(taskId)?.question;
        assert.ok(pending?.canAnswer);
        assert.ok(
          store.operatorAnswerExecutorQuestion(
            taskId,
            state.revision,
            pending.id,
            "名前順にする。",
            "operator-ui",
          ),
        );
        return {
          id: executionId,
          outcome: "ok",
          artifacts: {
            files: [
              {
                path: decisionAskBackFile,
                bytes: Buffer.from("名前順なら既存の並びを保てます。"),
              },
            ],
          },
        };
      },
      runReviewer: async () => assert.fail("unexpected Reviewer"),
      runVerification: async () => assert.fail("unexpected Verification"),
    },
  });
  assert.equal(
    await exec.initializeV2(store.getTask(taskId)!, {
      branch: taskBranch(taskId),
      base,
    }),
    true,
  );
  const state = store.transitionV2Task(taskId, 0, {
    stage: "implement",
    baseMainCommit: base,
    holdReason: "executor-question",
    reason: "executor-question",
  })!;
  const holdInboxId = `task-v2-held:${taskId}:${state.revision}`;
  const taskHold = async () =>
    (await readOperatorProblems(store, f.root)).find(
      (problem) => problem.kind === "task-v2-held" && problem.taskId === taskId,
    );
  const holdWithoutQuestion = await taskHold();
  assert.ok(holdWithoutQuestion);
  assert.ok(!Object.hasOwn(holdWithoutQuestion, "holdInboxId"));
  store.workflowWrite((db, audit) =>
    saveExecutorQuestion(db, audit, state, question, randomUUID()),
  );
  assert.partialDeepStrictEqual(await taskHold(), { holdInboxId });
  const source = { store, target: f.root };
  assert.deepEqual(
    projectOperatorInbox(source)
      .filter(
        ({ kind, subject }) =>
          kind === "task-v2-held" && subject.taskId === taskId,
      )
      .map((item) => [item.id, classify(item)]),
    [[holdInboxId, "decision"]],
  );
  assert.deepEqual(
    (await conciergeInbox(source))
      .filter(
        ({ kind, subject }) =>
          kind === "task-v2-held" && subject.taskId === taskId,
      )
      .map(({ id, title }) => [id, title]),
    [
      [
        holdInboxId,
        `Task ${store.getTask(taskId)!.ref} が止まっています（Executor の質問）`,
      ],
    ],
  );
  const pending = store.decisionAskBackTarget("task", taskId)!;
  const sessionId = executorWorkSessionId(taskId);
  const sessions = new WorkSessionStore(f.root);
  await sessions.capture(sessionId, "claude", {
    status: "exited",
    exitCode: 0,
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    workSession: Buffer.from(`projects/-workspace/${session}.jsonl\n{}\n`),
  });
  const snapshot = await sessions.load(sessionId, "claude");
  assert.deepEqual(
    await decisionAskBackAction(store, {
      kind: "task",
      id: taskId,
      questionId: pending.questionId,
    }),
    {
      result: { queued: true },
    },
  );
  let actorError: unknown;
  const conductor = new Conductor({
    store,
    tasks: { ...exec, readV2VerificationDigest: () => main },
    currentMain: async () => base,
    async askDecisionAuthor(input) {
      try {
        return await exec.explainExecutorDecision(input);
      } catch (error) {
        actorError = error;
        throw error;
      }
    },
    tryVmJobSlot: () => () => {},
  });
  assert.equal(await conductor.tick(), true);
  assert.ifError(actorError);
  assert.equal(store.v2Task(taskId)?.holdReason, null);
  assert.equal(
    store.v2TaskOperatorView(taskId)?.question?.response,
    "名前順にする。",
  );
  assert.equal(store.decisionAskBackTarget("task", taskId), undefined);
  assert.deepEqual(await sessions.load(sessionId, "claude"), snapshot);
  assert.partialDeepStrictEqual(
    store
      .listEvents({ subjectId: taskId, limit: 30 })
      .find(({ kind }) => kind === "decision.ask-back-finished")?.data,
    { answer: "名前順なら既存の並びを保てます。" },
  );
});

test("invalid explanations, credential hits and actor failures use the per-question limit", async () => {
  using f = fixture();
  const { store } = f;
  const id = register(store);
  await turn(store, async (input) =>
    answer(input, {
      kind: "propose-decision",
      text: "Which fixture?",
      ask: structuredPlannerAsk,
    }),
  );
  const hold = store.v2GoalPlannerAsk(id)!;
  const subject = { kind: "goal", id, questionId: hold.holdEventId };
  assert.deepEqual(
    await decisionAskBackAction(store, { ...subject, note: "複数\n行" }),
    {
      error: { code: "invalid-params" },
    },
  );
  const token = "Bearer " + "x".repeat(32);
  assert.deepEqual(
    await decisionAskBackAction(store, { ...subject, note: token }),
    {
      error: { code: "credential-leak" },
    },
  );
  for (const [value, failure] of [
    ["\u001b[2JUnsafe", "invalid-answer"],
    [token, "credential-leak"],
    [new Error("sensitive model diagnostic"), "failed"],
  ] as const) {
    assert.deepEqual(await decisionAskBackAction(store, subject), {
      result: { queued: true },
    });
    assert.equal(
      await clarificationConductor(store, async (input) => {
        input.authorize({ mode: "fresh" });
        if (value instanceof Error) throw value;
        return value;
      }).tick(),
      true,
    );
    assert.partialDeepStrictEqual(
      projectOperatorInbox({ store, target: "fixture" }).find(
        ({ id }) => id === `goal-v2-held:${hold.holdEventId}`,
      ),
      { askBack: { state: "finished", failure } },
    );
  }
  assert.deepEqual(await decisionAskBackAction(store, subject), {
    error: { code: "ask-back-limit" },
  });
  assert.deepEqual(store.v2GoalPlannerAsk(id), hold);
  const log = JSON.stringify(store.listEvents({ subjectId: id, limit: 40 }));
  for (const forbidden of [token, "Unsafe", "sensitive model diagnostic"])
    assert.ok(!log.includes(forbidden));
});

test("a clarification with an invalid VM budget finishes visibly before launch", async () => {
  using f = fixture();
  const { store } = f;
  const id = register(store);
  await turn(store, async (input) =>
    answer(input, {
      kind: "propose-decision",
      text: "Which fixture?",
      ask: structuredPlannerAsk,
    }),
  );
  const hold = store.v2GoalPlannerAsk(id)!;
  const subject = { kind: "goal", id, questionId: hold.holdEventId };
  assert.deepEqual(await decisionAskBackAction(store, subject), {
    result: { queued: true },
  });
  const run = async () => assert.fail("unexpected clarification");
  const admit = () => {
    throw new ConfigError(
      "vmJobs",
      "Fixture budget exceeded",
      "Increase the budget",
    );
  };
  const conductor = clarificationConductor(store, run, admit);
  assert.equal(await conductor.tick(), true);
  assert.equal(await conductor.tick(), false);
  assert.partialDeepStrictEqual(
    projectOperatorInbox({ store, target: "fixture" }).find(
      ({ id }) => id === `goal-v2-held:${hold.holdEventId}`,
    ),
    { askBack: { state: "finished", failure: "config-invalid" } },
  );
  assert.ok(
    !store
      .listEvents({ subjectId: id, limit: 30 })
      .some(({ kind }) => kind === "decision.ask-back-started"),
  );
});

test("expired clarifications settle without a VM slot and do not answer the question", async () => {
  using f = fixture();
  const { store } = f;
  const id = register(store);
  await turn(store, async (input) =>
    answer(input, {
      kind: "propose-decision",
      text: "Which fixture?",
      ask: structuredPlannerAsk,
    }),
  );
  const hold = store.v2GoalPlannerAsk(id)!;
  const executionId = randomUUID();
  store.workflowWrite((_db, audit) => {
    const record = { questionId: hold.holdEventId, executionId };
    audit.append("decision.ask-back-requested", "goal", id, {
      ...record,
      deadline: "2000-01-01T00:00:00.000Z",
      round: 1,
      note: "",
    });
    audit.append("decision.ask-back-started", "goal", id, record);
  });
  assert.equal(
    await clarificationConductor(
      store,
      async () => assert.fail("expired request launched"),
      () => assert.fail("expired request acquired a VM slot"),
    ).tick(),
    true,
  );
  assert.partialDeepStrictEqual(
    store
      .listEvents({ subjectId: id, limit: 30 })
      .find(({ kind }) => kind === "decision.ask-back-finished")?.data,
    { failure: "timed-out", executionId },
  );
  assert.deepEqual(store.v2GoalPlannerAsk(id), hold);
  const subject = { kind: "goal", id, questionId: hold.holdEventId };
  assert.deepEqual(await decisionAskBackAction(store, subject), {
    result: { queued: true },
  });
  await clarificationConductor(store, async () => "字".repeat(700)).tick();
  assert.partialDeepStrictEqual(
    projectOperatorInbox({ store, target: "fixture" }).find(
      ({ id }) => id === `goal-v2-held:${hold.holdEventId}`,
    ),
    { askBack: { state: "finished", failure: "invalid-answer" } },
  );
});

for (const scenario of [
  "resume",
  "resume-retry",
  "invalid",
  "too-large",
  "role-mount",
] as const) {
  test(`Planner WorkSession ${scenario} after restart`, async () => {
    using f = fixture();
    const id = register(f.store);
    let calls = 0;
    let checkedCalls = 0;
    let cleanups = 0;
    let preparations = 0;
    const repository = { gitDir: "/fixture/git", tree: "/fixture/tree.tar" };
    const prepare = async (commit: string) => {
      assert.equal(commit, main);
      preparations++;
      return {
        repository,
        treeDigest: checkoutAudit.treeDigest,
        withheld: checkoutAudit.withheld,
        cleanup: async () => {
          cleanups++;
        },
      };
    };
    const invoke: ConstructorParameters<
      typeof ActorRunner
    >[0]["runPlanner"] = async (plan, id) => {
      calls++;
      assert.deepEqual(plan.sandbox.repository, repository);
      assert.equal(cleanups, calls === 1 ? 0 : 1);
      assert.ok(plan.command.argv.every((arg) => arg.length <= 8192));
      assert.equal(
        plan.sandbox.readOnlyFiles?.some(
          ({ path }) => path === "goal-note.txt",
        ),
        true,
      );
      assert.equal(
        plan.command.argv.some((arg) => arg.includes("--json-schema")),
        true,
      );
      if (scenario === "role-mount")
        assert.equal(plan.command.workSession, undefined);
      else
        assert.ok(
          plan.command.workSession?.capture.includes("projects/-review/"),
        );
      assert.equal(
        !!plan.command.workSession?.restore,
        calls === 2 && (scenario === "resume" || scenario === "resume-retry"),
      );
      checkedCalls++;
      if (calls === 2 && scenario === "resume-retry")
        return { id, outcome: "failed", failure: { class: "prompt-too-long" } };
      return {
        id,
        outcome: "ok",
        response: Buffer.from(claudeResult({ result: "{}" })),
        workSession: frame(),
      };
    };
    const first = runner(f.store, invoke, undefined, undefined, prepare);
    await turn(f.store, (input) =>
      first.runGoalPlanner(input, f.root, () => scenario !== "role-mount"),
    );
    const snapshot = join(
      f.root,
      "work-sessions",
      plannerWorkSessionId(id),
      "snapshot",
    );
    if (scenario === "invalid") writeFileSync(snapshot, "broken state");
    if (scenario === "too-large")
      writeFileSync(snapshot, Buffer.alloc(WORK_SESSION_MAX_BYTES + 1024));
    f.store.close();
    using reopened = openTestStore(f.filename);
    const second = runner(
      reopened.store,
      invoke,
      undefined,
      undefined,
      prepare,
    );
    await turn(reopened.store, (input) =>
      second.runGoalPlanner(input, f.root, () => scenario !== "role-mount"),
    );
    assert.equal(checkedCalls, scenario === "resume-retry" ? 3 : 2);
    assert.equal(preparations, 2);
    assert.equal(cleanups, 2);
    const events = reopened.store.listEvents({ subjectId: id, limit: 30 });
    const launch = events.find(
      ({ kind, data }) =>
        kind === "goal.planner-session" &&
        data !== null &&
        typeof data === "object" &&
        "mode" in data,
    )?.data as { mode: string; reason?: string } | undefined;
    assert.equal(launch?.mode, scenario === "resume" ? "resume" : "fresh");
    if (scenario === "resume-retry") {
      assert.equal(launch?.reason, "session-resume-failed");
      assert.partialDeepStrictEqual(
        events.find(({ kind }) => kind === "goal.note-delivered")?.data,
        { source: { commit: main, ...checkoutAudit } },
      );
    }
    if (scenario === "invalid" || scenario === "too-large")
      assert.equal(launch?.reason, `session-state-${scenario}`);
  });
}

for (const leak of [
  "decoded-answer",
  "transcript-with-invalid-answer",
] as const) {
  test(`Planner ${leak} match holds once and persists no matched text`, async () => {
    using f = fixture();
    const id = register(f.store);
    const marker = "fixture scanner marks this text";
    const actor = runner(
      f.store,
      async (_plan, id) => ({
        id,
        outcome: "ok",
        ...(leak === "decoded-answer" && {
          response: Buffer.from(
            claudeResult({ result: JSON.stringify({ note: marker }) }),
          ),
        }),
        workSession: frame(
          leak === "decoded-answer" ? "clean transcript" : marker,
        ),
      }),
      async (...sources) => {
        if (
          sources.some(
            (item) =>
              Buffer.from(item).toString() === marker ||
              Buffer.from(item).toString().includes(`"text":"${marker}"`),
          )
        )
          throw new ClaudeRunError("credential-leak");
      },
    );
    await turn(f.store, (input) =>
      actor.runGoalPlanner(input, f.root, () => true),
    );
    assert.equal(f.store.nextGoalPlanningTurn(), undefined);
    assert.equal(f.store.getGoalNote(id)?.version, 1);
    assert.ok(
      f.store
        .inboxRows(false, "", true)
        .some(({ code }) => code === "credential-leak"),
    );
    assert.doesNotMatch(
      JSON.stringify(f.store.listEvents({ subjectId: id, limit: 100 })),
      /fixture scanner marks/,
    );
  });
}

test("Codex Planner commands use the read-only schema path and a read-only resume", async () => {
  const owner = plannerWorkSessionId("goal-for-codex");
  const task = {
    role: "Planner",
    answer: "goal-turn",
    prompt: "Read the note",
    timeoutMs: 1000,
  } as const;
  const options = {
    endpoint: { kind: "host-port", port: 8080 },
    model: "gpt-6.2-sol",
    workSessionEnabled: true,
  } as const;
  const start = codexRoleCommand(
    { ...task, workSession: { workSessionId: owner } },
    options,
  );
  assert.match(
    start.argv[2]!,
    /-s read-only .* --output-schema \/review\/planner-answer-schema.json/,
  );
  const path = `sessions/2026/12/06/rollout-2026-12-06T11-22-33-${session}.jsonl`;
  const captured = await workSessionAdapter("codex").captureSessionState(
    owner,
    {
      status: "exited",
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      workSession: Buffer.from(path + "\n{}\n"),
    },
  );
  assert.ok("state" in captured);
  const resume = codexRoleCommand(
    { ...task, workSession: { workSessionId: owner, resume: captured.state } },
    options,
  );
  assert.ok(resume.workSession?.restore);
  for (const command of [start, resume])
    assert.doesNotMatch(command.argv[2]!, /You do not need any tools/);
  const disabled = codexRoleCommand(
    { ...task, workSession: { workSessionId: owner, resume: captured.state } },
    { ...options, workSessionEnabled: false },
  );
  assert.equal(disabled.workSession, undefined);
  assert.match(disabled.argv[2]!, /--ephemeral/);
  assert.doesNotMatch(resume.argv[2]!, /--output-schema/);
  assert.match(
    resume.argv[2]!,
    /-C \/review resume .*sandbox_mode="read-only"/,
  );
  assert.doesNotMatch(
    resume.argv[2]!,
    /--dangerously-bypass-approvals-and-sandbox/,
  );
});

test("Planner rejection audits the schema field and rule without the answer text", async () => {
  using f = fixture();
  const goalId = register(f.store);
  const privateText = "回答の本文";
  let executionId: string | undefined;
  let triggerEventId: string | undefined;
  const malformed: GoalPlanner["run"] = (input) => {
    executionId = input.executionId;
    triggerEventId = input.request.triggerEventId;
    return Promise.resolve(
      answer(input, {
        kind: "next",
        tasks: [{ ...nextTask().tasks[0], description: privateText }],
      }),
    );
  };
  await turn(f.store, malformed);
  // A retry is still pending, so the rejection explains the Goal.
  assert.equal(
    (await readOperatorGoal(f.store, f.root, goalId))?.lastPlannerRejection
      ?.rule,
    "missing-field",
  );
  await turn(f.store, malformed, undefined, Infinity);
  const rejected = f.store
    .listEvents({ subjectId: goalId, limit: 10 })
    .find(({ kind }) => kind === "goal.planner-rejected");
  assert.deepEqual(rejected?.data, {
    triggerEventId,
    executionId,
    reason: "invalid-answer",
    field: "decision.remaining",
    rule: "missing-field",
  });
  assert.ok(!JSON.stringify(rejected).includes(privateText));
  const diagnostic = {
    reason: "invalid-answer",
    field: "decision.remaining",
    rule: "missing-field",
  };
  assert.partialDeepStrictEqual(
    await readOperatorGoal(f.store, f.root, goalId),
    {
      lastPlannerRejection: diagnostic,
    },
  );
  assert.partialDeepStrictEqual(
    operatorProblems(f.store).find((row) => row.goalId === goalId),
    {
      lastPlannerRejection: diagnostic,
    },
  );

  // A note edit starts a new planning turn: the old rejection no longer
  // explains the Goal, and an accepted turn keeps it hidden.
  const edit = await dispatchPolicy(f.store, "goal.editNote", {
    id: goalId,
    version: f.store.getGoalNote(goalId)!.version,
    edit: { text: "Answer with the per-kind shape.", change: "specification" },
  });
  assert.ok(edit && "result" in edit);
  const hidden = async () =>
    assert.equal(
      (await readOperatorGoal(f.store, f.root, goalId))?.lastPlannerRejection,
      undefined,
    );
  await hidden();
  await turn(f.store, async (input) => answer(input, nextTask()));
  await hidden();
});

test("v2 Planner gets answer limits, labeled PR evidence and same-trigger retry guidance", async () => {
  using f = fixture();
  const goalId = register(f.store);
  const taskId = addTask(f.store, goalId);
  const evidenceId = merge(f.store, taskId, candidate);
  const privateText = "model-generated payload ".repeat(20);
  const prompts: string[] = [];
  const requests: GoalPlannerInput["request"][] = [];
  const run: GoalPlanner["run"] = (input) => {
    const actor = runner(f.store, async (plan, id) => {
      const prompt = plan.command.argv.find((arg) =>
        arg.includes("Wait only for a Task"),
      );
      assert.ok(prompt);
      const request = plan.sandbox.readOnlyFiles?.find(
        ({ path }) => path === "request.json",
      );
      assert.ok(request);
      prompts.push(prompt);
      requests.push(JSON.parse(Buffer.from(request.bytes).toString("utf8")));
      const decision =
        prompts.length === 1
          ? { ...nextTask(), remaining: [privateText] }
          : completion("merged-pr", evidenceId);
      return {
        id,
        outcome: "ok",
        response: Buffer.from(
          claudeResult({ result: answer(input, decision).answer }),
        ),
      };
    });
    return actor.runGoalPlanner(input, f.root, () => false);
  };

  await turn(f.store, run);
  await turn(f.store, run, async (commit) => commit === candidate, Infinity);
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.match(prompt, /title of at most 256 characters/);
    assert.match(prompt, /limited to 4096 characters/);
    assert.match(prompt, /IDs are limited to 256 characters/);
    assert.match(
      prompt,
      /at most 16 tasks, 64 remaining items, and 32 acceptance items per task/,
    );
    assert.match(prompt, /The host returns invalid asks with a field and rule/);
    assert.match(prompt, /question \(up to 30 characters\)/);
    assert.match(prompt, /host record ID.*PR #<prNumber>/);
    assert.ok(!prompt.includes(privateText));
  }
  assert.doesNotMatch(prompts[0]!, /The previous answer/);
  assert.match(
    prompts[1]!,
    /rejected at decision\.remaining\[0\] \(too-long\)/,
  );
  assert.equal(requests[0]?.triggerEventId, requests[1]?.triggerEventId);
  assert.deepEqual(requests[1]?.evidence, [
    {
      kind: "merged-pr",
      id: evidenceId,
      commit: candidate,
      head: candidate,
      taskId,
      prNumber: 7,
    },
  ]);
  assert.equal(f.store.getGoal(goalId)?.status, "done");
});

test("an incomplete transcript screen is retried without a hold", async () => {
  using f = fixture();
  const id = register(f.store);
  let screens = 0;
  const actor = runner(
    f.store,
    async (_plan, id) => ({
      id,
      outcome: "ok",
      response: Buffer.from(claudeResult({ result: "{}" })),
      workSession: frame("second screen fixture"),
    }),
    async (...sources) => {
      if (
        sources.some((source) =>
          Buffer.from(source).toString().includes("second screen fixture"),
        ) &&
        ++screens === 2
      )
        throw new Error("mock scanner stopped");
    },
  );
  await turn(f.store, (input) =>
    actor.runGoalPlanner(input, f.root, () => true),
  );
  const events = f.store.listEvents({ subjectId: id, limit: 100 });
  const withheld = events.findIndex(
    ({ kind, data }) =>
      kind === "goal.planner-session" &&
      typeof data === "object" &&
      data !== null &&
      "reason" in data &&
      data.reason === "session-state-screen-blocked",
  );
  assert.notEqual(withheld, -1);
  assert.equal(
    events.some(({ kind }) => kind === "goal.v2-held"),
    false,
  );
  assert.equal(f.store.nextGoalPlanningTurn(), undefined);
  assert.equal(f.store.nextGoalPlanningTurn(Infinity)?.attempts, 0);
  await turn(
    f.store,
    async (input) => answer(input, nextTask()),
    undefined,
    Infinity,
  );
  assert.equal(f.store.listTasks(id).length, 1);
});

test("Planner scan retries back off, survive restart, and hold the Goal until cleared", async () => {
  using f = fixture();
  const id = register(f.store);
  let launches = 0;
  const incomplete = async () => {
    launches++;
    throw new GoalPlannerFailure("scan-incomplete");
  };
  const lastFailureAt = (store: Store) =>
    Date.parse(
      store
        .listEvents({ subjectId: id, limit: 10 })
        .find(({ kind }) => kind === "goal.planner-rejected")!.at,
    );
  assert.equal(await turn(f.store, incomplete), false);
  const secondAt = lastFailureAt(f.store) + 30_000;
  assert.equal(f.store.nextGoalPlanningTurn(secondAt - 1), undefined);
  f.store.close();
  using reopened = openTestStore(f.filename);
  const { store } = reopened;
  const retry = store.nextGoalPlanningTurn(secondAt);
  assert.equal(retry?.scanFailures, 1);
  assert.equal(retry?.retryAt, secondAt);
  assert.equal(await turn(store, incomplete, undefined, secondAt), false);
  const thirdAt = lastFailureAt(store) + 60_000;
  assert.equal(store.nextGoalPlanningTurn(thirdAt - 1), undefined);
  assert.equal(await turn(store, incomplete, undefined, thirdAt), true);
  assert.equal(launches, 3);
  assert.equal(store.nextGoalPlanningTurn(Infinity), undefined);
  assert.equal(store.goalBoundaryHoldReason(id), "scan-incomplete");
  const detail = await readOperatorGoal(store, f.root, id);
  assert.equal(detail?.goalBoundaryHeld, true);
  assert.equal(detail?.goalBoundaryHoldReason, "scan-incomplete");
  assert.ok(
    store
      .inboxRows(false, "", true)
      .some(({ code }) => code === "scan-incomplete"),
  );
  await store.clearGoalBoundaryHold(id, "cli", f.root);
  assert.equal(store.goalBoundaryHeld(id), false);
  assert.equal(store.nextGoalPlanningTurn()?.scanFailures, 0);
  assert.equal(
    await turn(store, async (input) => answer(input, nextTask())),
    true,
  );
  assert.equal(store.listTasks(id).length, 1);
});

test("an unreadable saved Planner scan timestamp creates an operator-visible hold", async () => {
  using f = fixture();
  const id = register(f.store);
  const candidate = f.store.nextGoalPlanningCandidate(Infinity);
  assert.ok(candidate);
  f.store.workflowWrite((db) =>
    appendLegacyFixtureEvent(
      db,
      "unreadable-time",
      "goal.planner-rejected",
      "goal",
      id,
      {
        triggerEventId: candidate.event,
        reason: "scan-incomplete",
      },
    ),
  );
  f.store.close();
  using reopened = openTestStore(f.filename);
  const { store } = reopened;
  assert.equal(store.goalBoundaryHoldReason(id), undefined);
  assert.equal(store.nextGoalPlanningCandidate(Infinity), undefined);
  assert.equal(store.nextGoalPlanningCandidate(Infinity), undefined);
  assert.deepEqual(
    store
      .listEvents({ subjectId: id, limit: 20 })
      .filter(({ kind }) => kind === "goal.v2-held")
      .map(({ data }) => data),
    [{ triggerEventId: candidate.event, reason: "scan-incomplete" }],
  );
  assert.equal(
    (await readOperatorGoal(store, f.root, id))?.goalBoundaryHoldReason,
    "scan-incomplete",
  );
  await store.clearGoalBoundaryHold(id, "cli", f.root);
  assert.equal(store.nextGoalPlanningTurn()?.scanFailures, 0);
});

test("a successful Planner turn resets the Goal scan failure count", async () => {
  using f = fixture();
  const id = register(f.store);
  const incomplete = async () => {
    throw new GoalPlannerFailure("scan-incomplete");
  };
  for (let i = 0; i < 2; i++)
    await turn(f.store, incomplete, undefined, Infinity);
  await turn(
    f.store,
    async (input) =>
      answer(input, {
        kind: "propose-decision",
        text: "Confirm the example.",
        ask: structuredPlannerAsk,
      }),
    undefined,
    Infinity,
  );
  const note = f.store.getGoalNote(id)!;
  assert.equal(note.sections["plan-rationale"].length, 1);
  assert.equal(
    f.store.editHumanGoalNote(
      id,
      note.version,
      {
        text: "Keep the existing example.",
        change: "specification",
      },
      "cli",
    ),
    null,
  );
  assert.equal(f.store.nextGoalPlanningTurn()?.scanFailures, 0);
  for (let i = 0; i < 2; i++)
    await turn(f.store, incomplete, undefined, Infinity);
  assert.equal(f.store.goalBoundaryHeld(id), false);
  assert.equal(f.store.nextGoalPlanningTurn(Infinity)?.scanFailures, 2);
});

test("a human decision unrelated to the acceptance criterion cannot close a Goal", async () => {
  using f = fixture();
  const id = register(f.store);
  f.store.editHumanGoalNote(
    id,
    1,
    { text: "General approval, criterion-10", change: "specification" },
    "cli",
  );
  const ref =
    f.store.getGoalNote(id)!.sections.decisions[0]!.provenance.sourceRecordId;
  const event = f.store
    .listEvents({ subjectId: id, limit: 10 })
    .find(({ kind }) => kind === "goal.note-human-edited");
  assert.partialDeepStrictEqual(event?.data, {
    sourceRecordId: ref,
    criterionIds: [],
    criterionSource: "none",
  });
  await turn(f.store, async (input) => {
    assert.deepEqual(input.request.evidence, [
      {
        kind: "human-decision",
        id: ref,
        commit: null,
        criterionIds: [],
        criterionSource: "none",
      },
    ]);
    return answer(input, completion("human-decision", ref));
  });
  assert.equal(f.store.getGoal(id)?.status, "active");
  assert.equal(
    f.store.nextGoalPlanningTurn()?.reason,
    "completion-evidence-invalid",
  );
});

test("human note edits reject stale, invalid, and refused inputs without holding the Goal", async () => {
  using f = fixture();
  const id = register(f.store);
  const original = f.store.getGoalNote(id);
  const edit = { text: "Write a different example", change: "scope" };
  const stale = await dispatchPolicy(f.store, "goal.editNote", {
    id,
    version: 2,
    edit,
  });
  assert.ok(stale && "error" in stale);
  assert.equal(stale.error.message, "stale-goal-note");
  for (const bad of [
    { ...edit, purpose: "Change purpose", acceptance: ["new"] },
    { purpose: "Purpose", acceptance: ["duplicate", "duplicate"] },
    { text: "Change", change: "unknown" },
  ]) {
    const invalid = await dispatchPolicy(f.store, "goal.editNote", {
      id,
      version: 1,
      edit: bad,
    });
    assert.ok(invalid && "error" in invalid);
    assert.equal(invalid.error.code, "invalid-params");
  }
  for (const scanner of [
    async () => {
      throw new ClaudeRunError("credential-leak");
    },
    async () => {
      throw new Error("mock scanner timeout");
    },
  ]) {
    const refused = await dispatchPolicy(
      f.store,
      "goal.editNote",
      { id, version: 1, edit },
      scanner,
    );
    assert.ok(refused && "error" in refused);
  }
  const builtin = await dispatchPolicy(f.store, "goal.editNote", {
    id,
    version: 1,
    edit: { ...edit, text: "Bearer " + "a".repeat(30) },
  });
  assert.ok(builtin && "error" in builtin);
  assert.deepEqual(f.store.getGoalNote(id), original);
  assert.equal(f.store.goalBoundaryHeld(id), false);
});

test("a human can clear a Goal boundary hold and discard the Planner snapshot", async () => {
  using f = fixture();
  const id = register(f.store);
  const sessionId = plannerWorkSessionId(id);
  const sessions = new WorkSessionStore(f.root);
  await sessions.capture(
    sessionId,
    "claude",
    {
      status: "exited",
      exitCode: 0,
      stdout: new Uint8Array(),
      stderr: new Uint8Array(),
      workSession: frame(),
    },
    () => {},
  );
  const snapshot = join(f.root, "work-sessions", sessionId, "snapshot");
  assert.ok(existsSync(snapshot));
  await turn(f.store, async () => {
    throw new GoalPlannerFailure("credential-leak");
  });
  assert.equal(f.store.nextGoalPlanningTurn(), undefined);
  const result = await dispatchPolicy(
    f.store,
    "goal.clearBoundaryHold",
    { id },
    undefined,
    {
      stateDirectory: f.root,
      target: f.root,
      localConfigFile: join(f.root, "local.json"),
    },
  );
  assert.ok(result && "result" in result);
  assert.equal(existsSync(snapshot), false);
  assert.notEqual(f.store.goalPlannerSessionId(id), sessionId);
  assert.equal(f.store.goalBoundaryHeld(id), false);
  assert.equal(f.store.nextGoalPlanningTurn()?.attempts, 0);
  assert.ok(
    !f.store
      .inboxRows(false, "", true)
      .some(({ code }) => code === "credential-leak"),
  );
});

test("Planner omits a credential-bearing repository file and still receives clean context", async () => {
  using f = fixture();
  const id = register(f.store);
  const request = f.store.nextGoalPlanningTurn()!;
  const actor = runner(
    f.store,
    async (plan, executionId) => {
      const paths = plan.sandbox.readOnlyFiles?.map(({ path }) => path);
      assert.ok(paths?.includes("repo/clean.txt"));
      assert.ok(!paths?.includes("repo/withheld.txt"));
      return {
        id: executionId,
        outcome: "ok",
        response: Buffer.from(
          claudeResult({
            result: JSON.stringify({
              readNoteVersion: request.note.version,
              triggerEventId: request.event,
              decision: nextTask(),
            }),
          }),
        ),
      };
    },
    undefined,
    async () => [
      { path: "withheld.txt", bytes: Buffer.from("Bearer " + "a".repeat(30)) },
      { path: "clean.txt", bytes: Buffer.from("clean") },
    ],
  );
  await turn(f.store, (input) =>
    actor.runGoalPlanner(input, f.root, () => false),
  );
  assert.equal(f.store.goalBoundaryHeld(id), false);
  assert.equal(f.store.listTasks(id).length, 1);
  const events = f.store.listEvents({ subjectId: id, limit: 30 });
  assert.ok(
    events.some(({ kind }) => kind === "goal.planner-context-withheld"),
  );
  assert.partialDeepStrictEqual(
    events.find(({ kind }) => kind === "goal.note-delivered")?.data,
    {
      source: {
        commit: main,
        delivery: "context",
        reason: "checkout-unavailable",
      },
    },
  );
});

test("Codex question Planner supports both one-shot and read-only resumed runs", async () => {
  const task = {
    role: "Planner",
    answer: "executor-question",
    prompt: "Answer the Executor question",
    timeoutMs: 1000,
  } as const;
  const options = {
    endpoint: { kind: "host-port", port: 8080 },
    model: "gpt-6.2-sol",
    workSessionEnabled: true,
  } as const;
  const command = codexRoleCommand(task, options);
  assert.equal(command.workSession, undefined);
  assert.match(command.argv[2]!, /--ephemeral/);
  assert.match(
    command.argv[2]!,
    /-s read-only .* --output-schema \/review\/planner-answer-schema.json/,
  );
  assert.match(command.argv[2]!, /head -c 65536 \/tmp\/plan.txt/);
  const owner = plannerWorkSessionId(randomUUID());
  const captured = await workSessionAdapter("codex").captureSessionState(
    owner,
    {
      status: "exited",
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      workSession: Buffer.from(
        `sessions/2026/12/06/rollout-2026-12-06T11-22-33-${session}.jsonl\n{}\n`,
      ),
    },
  );
  assert.ok("state" in captured);
  const resumed = codexRoleCommand(
    { ...task, workSession: { workSessionId: owner, resume: captured.state } },
    options,
  );
  assert.ok(resumed.workSession?.restore);
  assert.match(
    resumed.argv[2]!,
    /-C \/review resume .*sandbox_mode="read-only"/,
  );
  assert.doesNotMatch(
    resumed.argv[2]!,
    /--dangerously-bypass-approvals-and-sandbox/,
  );
});

function batchDecision(count: number) {
  const single = nextTask();
  return {
    ...single,
    tasks: Array.from({ length: count }, (_, index) => ({
      ...single.tasks[0]!,
      title: `Example ${index + 1}`,
      pacing:
        index === 1
          ? {
              kind: "start-with-caution",
              note: "Coordinate edits to the example.",
            }
          : { kind: "start" },
    })),
  };
}

for (const scenario of ["built-in", "configured", "incomplete"] as const) {
  test(`the Planner screens each active Task entry (${scenario})`, async () => {
    using f = fixture();
    const { store } = f;
    const otherGoalId = register(store);
    const safeTaskId = addTask(store, otherGoalId);
    const title = "Legacy active Task fixture";
    const flagged = store.proposeTask(
      { ...taskContent, goalId: otherGoalId, title },
      { kind: "host" },
    );
    assert.equal(flagged.status, "registered");
    for (const taskId of [safeTaskId, flagged.taskId]) {
      store.transitionV2Task(taskId, 0, {
        stage: "implement",
        reason: "fixture-start",
        baseMainCommit: main,
      });
    }
    const goalId = register(store);
    const credential = "Bearer " + "a".repeat(30);
    if (scenario === "built-in")
      seedLegacyTaskText(f.filename, title, credential);

    let launches = 0;
    let executionId: string | undefined;
    const actor = runner(
      store,
      async (plan, id) => {
        launches++;
        const file = plan.sandbox.readOnlyFiles?.find(
          ({ path }) => path === "request.json",
        );
        assert.ok(file);
        const raw = Buffer.from(file.bytes).toString();
        assert.ok(!raw.includes(credential));
        assert.ok(!raw.includes(title));
        const request = JSON.parse(raw);
        assert.equal(request.activeTasksTruncated, true);
        assert.deepEqual(request.activeTasks, [
          {
            taskId: safeTaskId,
            goalId: otherGoalId,
            title: taskContent.title,
            stage: "implement",
            predictedPaths: taskContent.paths,
          },
        ]);
        return {
          id,
          outcome: "ok",
          response: Buffer.from(claudeResult({ result: "{}" })),
        };
      },
      async (...sources) => {
        if (!sources.includes(title)) return;
        if (scenario === "incomplete") throw new CredentialScanIncomplete();
        if (scenario === "configured")
          throw new ClaudeRunError("credential-leak");
      },
    );
    await turn(store, async (input) => {
      executionId = input.executionId;
      assert.equal(input.request.activeTasksTruncated, false);
      await actor.runGoalPlanner(input, f.root, () => false);
      return answer(input, nextTask());
    });
    const events = store
      .listEvents({ subjectId: goalId, limit: 30 })
      .filter(({ kind }) => kind === "goal.planner-context-withheld");
    if (scenario === "incomplete") {
      assert.equal(launches, 0);
      assert.deepEqual(events, []);
      const rejection = store
        .listEvents({ subjectId: goalId, limit: 30 })
        .find(({ kind }) => kind === "goal.planner-rejected");
      assert.partialDeepStrictEqual(rejection?.data, {
        reason: "scan-incomplete",
      });
      assert.equal(store.nextGoalPlanningTurn(), undefined);
      assert.deepEqual(store.listTasks(goalId), []);
    } else {
      assert.equal(launches, 1);
      assert.equal(events.length, 1);
      assert.deepEqual(events[0]?.data, {
        executionId,
        reason: "active-task-withheld",
        omitted: 1,
        taskIds: [flagged.taskId],
      });
      assert.equal(store.goalBoundaryHeld(goalId), false);
      assert.equal(store.listTasks(goalId).length, 1);
    }
  });
}

for (const [limit, count, error] of [
  [1, 2, "expected-one-next-task"],
  [2, 3, "too-many-next-tasks"],
  [2, 2, "fixture-validation-failed"],
] as const) {
  test(`Planner batch rejection is atomic (${error})`, async () => {
    using f = fixture();
    using concurrent = openTestStore(f.filename, undefined, {
      maxActiveTasksPerGoal: limit,
    });
    const { store } = concurrent;
    store.configureWorkflow("v2");
    const goalId = register(store);
    const validated: string[] = [];
    assert.equal(
      await planGoal(
        store,
        async () => main,
        {
          run: async (input) => answer(input, batchDecision(count)),
          contains: async () => false,
          async validateTask(task) {
            validated.push(task.title);
            if (validated.length === 2)
              throw new GoalPlannerFailure("fixture-validation-failed");
          },
        },
        store.nextGoalPlanningTurn()!,
        () => true,
      ),
      true,
    );
    assert.deepEqual(
      validated,
      count === limit ? ["Example 1", "Example 2"] : [],
    );
    assert.deepEqual(store.listTasks(goalId), []);
    assert.equal(
      store.getGoalNote(goalId)?.sections["plan-rationale"].length,
      0,
    );
    assert.equal(
      store.workflowRead((db) =>
        db.query("SELECT * FROM task_pacing_proposals").all(),
      ).length,
      0,
    );
    assert.equal(store.nextGoalPlanningTurn()?.reason, error);
  });
}

test("a write failure on the second Task rolls back the batch and its Goal note", async () => {
  using f = fixture();
  using concurrent = openTestStore(f.filename, undefined, {
    maxActiveTasksPerGoal: 2,
  });
  const { store } = concurrent;
  store.configureWorkflow("v2");
  const goalId = register(store);
  const note = store.getGoalNote(goalId);
  store.workflowWrite((db) =>
    db.exec(`
      CREATE TRIGGER fail_second_pacing_proposal BEFORE INSERT ON task_pacing_proposals
      WHEN EXISTS (
        SELECT 1 FROM task_pacing_proposals
        WHERE planner_execution_id = NEW.planner_execution_id
      )
      BEGIN SELECT RAISE(ABORT, 'fixture failure on second Task'); END;
    `),
  );
  await assert.rejects(
    turn(store, async (input) => answer(input, batchDecision(2))),
    { code: "write-failed" },
  );

  using reopened = openTestStore(f.filename);
  assert.deepEqual(reopened.store.listTasks(goalId), []);
  assert.deepEqual(reopened.store.getGoalNote(goalId), note);
  assert.deepEqual(
    reopened.store.workflowRead((db) =>
      db.query("SELECT * FROM task_pacing_proposals").all(),
    ),
    [],
  );
});

test("a registered Task starts while its pending sibling prevents Goal replanning", async () => {
  using f = fixture();
  using concurrent = openTestStore(f.filename, undefined, {
    maxActiveTasksPerGoal: 2,
  });
  const { store } = concurrent;
  store.configureWorkflow("v2");
  const goalId = register(store, {
    ...goalContent,
    scope: { ...goalContent.scope, maxTasks: 1 },
  });
  await turn(store, async (input) => answer(input, batchDecision(2)));
  const tasks = store.listTasks(goalId);
  assert.equal(tasks.length, 1);
  const task = tasks[0]!;
  const settled = store
    .listEvents({ subjectId: goalId, limit: 20 })
    .find(({ kind }) => kind === "goal.planner-settled");
  assert.partialDeepStrictEqual(settled?.data, {
    taskCount: 2,
    reason: "needs-human",
  });
  const pending = store.listProposals({ status: "pending" });
  assert.equal(pending.length, 1);
  assert.partialDeepStrictEqual(pending[0], {
    kind: "task",
    content: { goalId, title: "Example 2" },
  });

  const conductor = new Conductor({
    store,
    tasks: {
      readV2VerificationDigest: () => "f".repeat(64),
      async initializeV2(started) {
        assert.equal(started.id, task.id);
        return true;
      },
      openV2: async () => assert.fail("unexpected Executor"),
    },
    currentMain: async () => main,
    tryVmJobSlot: () => assert.fail("base pinning requires no VM"),
    canContinue: () => true,
  });
  await conductor.tick();
  const state = store.knownV2Task(task.id)!;
  assert.equal(state.baseMainCommit, main);
  assert.equal(state.stage, "implement");
  store.transitionV2Task(task.id, state.revision, {
    stage: "withdrawn",
    reason: "operator-withdraw",
  });
  assert.equal(store.nextGoalPlanningTurn(), undefined);
});

test("the Planner registers two overlapping Tasks in answer order and the Conductor pins both within the Goal limit", async () => {
  using f = fixture();
  using concurrent = openTestStore(f.filename, undefined, {
    maxActiveTasksPerGoal: 2,
  });
  const { store } = concurrent;
  store.configureWorkflow("v2");
  const goalId = register(store);
  await turn(store, async (input) => {
    assert.equal(input.request.goalConcurrency, 2);
    const reply = answer(input, batchDecision(2));
    const actor = runner(store, async (plan, id) => {
      assert.ok(
        plan.command.argv.some((arg) =>
          arg.includes(
            "Propose one to goalConcurrency Tasks that can proceed in parallel",
          ),
        ),
      );
      return {
        id,
        outcome: "ok",
        response: Buffer.from(claudeResult({ result: reply.answer })),
      };
    });
    return actor.runGoalPlanner(input, f.root, () => false);
  });
  const [first, second] = store.listTasks(goalId);
  assert.deepEqual(
    [first?.content.title, second?.content.title],
    ["Example 1", "Example 2"],
  );
  assert.ok(first && second);
  assert.deepEqual(second.content.dependsOn, []);
  assert.equal(
    store.workflowRead((db) => plannerCreatedTask(db, second.id)),
    true,
  );
  assert.equal(
    second.content.description,
    taskContent.description +
      "\n\nPlanner caution (pacing): Coordinate edits to the example.",
  );
  assert.deepEqual(
    store.workflowRead((db) =>
      db
        .query("SELECT kind, overlap FROM task_pacing_proposals ORDER BY rowid")
        .all(),
    ),
    [
      { kind: "start", overlap: "low" },
      { kind: "start-with-caution", overlap: "low" },
    ],
  );
  const rationale = store
    .getGoalNote(goalId)
    ?.sections["plan-rationale"].map(({ text }) => text)
    .join("\n");
  assert.match(
    rationale!,
    /Task 1: Example 1\nStart with the example\nPacing:.*\nTask 2: Example 2\nStart with the example\nPacing:.*\nRemaining:/,
  );
  const settled = store
    .listEvents({ subjectId: goalId, limit: 20 })
    .find(({ kind }) => kind === "goal.planner-settled");
  assert.partialDeepStrictEqual(settled?.data, {
    taskCount: 2,
    goalConcurrency: 2,
    predictedOverlaps: 1,
    grayZone: "parallel-merge-combination",
  });
  assert.equal(store.nextGoalPlanningTurn(), undefined);

  const thirdTask = addTask(store, goalId);
  const initialized: string[] = [];
  const conductor = new Conductor({
    store,
    tasks: {
      readV2VerificationDigest: () => "f".repeat(64),
      async initializeV2(task) {
        initialized.push(task.id);
        return true;
      },
      openV2: async () =>
        assert.fail("the fixture holds the Tasks after initialization"),
    },
    currentMain: async () => main,
    tryVmJobSlot: () => assert.fail("base pinning requires no VM"),
    canContinue: () => true,
  });
  for (const task of [first, second]) {
    await conductor.tick();
    const state = store.knownV2Task(task.id)!;
    assert.equal(state.baseMainCommit, main);
    assert.equal(state.stage, "implement");
    store.transitionV2Task(task.id, state.revision, {
      stage: state.stage,
      holdReason: "needs-scope",
      reason: "fixture-hold",
    });
  }
  assert.deepEqual(initialized, [first.id, second.id]);
  assert.equal(store.nextStartableV2Task(), null);
  assert.equal(store.beginV2Stage(thirdTask, 0), false);
});

for (const bound of ["row count", "file size"] as const) {
  test(`Planner bounds active Task context by ${bound}`, async () => {
    using f = fixture();
    const { store } = f;
    const goalId = register(store);
    addTask(store, goalId); // An unstarted Task should never appear as a wait target.
    const pathPrefix = bound === "file size" ? "folder".repeat(30) + "/" : "";
    const predictedPaths = Array.from(
      { length: 33 },
      (_, i) => `docs/${pathPrefix}${pathPrefix}file-${i}.md`,
    );
    const taskIds: string[] = [];
    for (let i = 0; i < (bound === "row count" ? 33 : 32); i++) {
      const other = register(store);
      const receipt = store.proposeTask(
        { ...taskContent, goalId: other, paths: predictedPaths },
        { kind: "host" },
      );
      assert.equal(receipt.status, "registered");
      taskIds.push(receipt.taskId);
      store.transitionV2Task(receipt.taskId, 0, {
        stage: "implement",
        reason: "fixture-start",
        baseMainCommit: main,
      });
    }
    const waitingGoal = register(store);
    const fake = runner(store, async (plan, id) => {
      assert.ok(
        plan.command.argv.some((arg) =>
          arg.includes("Propose exactly one next Task"),
        ),
      );
      assert.ok(
        plan.command.argv.some((arg) =>
          arg.includes(
            "Wait only for a Task listed in request.json activeTasks",
          ),
        ),
      );
      assert.ok(
        plan.command.argv.some((arg) => arg.includes("activeTasksTruncated")),
      );
      const file = plan.sandbox.readOnlyFiles?.find(
        ({ path }) => path === "request.json",
      );
      assert.ok(file);
      const request = JSON.parse(Buffer.from(file.bytes).toString());
      assert.equal(request.goalConcurrency, 1);
      assert.equal(request.activeTasksTruncated, true);
      assert.deepEqual(
        request.activeTasks.map(({ taskId }: { taskId: string }) => taskId),
        taskIds.slice(0, 32),
      );
      assert.deepEqual(
        request.activeTasks[0].predictedPaths,
        predictedPaths.slice(0, 32),
      );
      assert.equal(request.activeTasks[0].stage, "implement");
      const shownPaths = request.activeTasks.flatMap(
        ({ predictedPaths }: { predictedPaths: string[] }) => predictedPaths,
      );
      if (bound === "file size") assert.ok(shownPaths.length < 32 * 32);
      else assert.equal(shownPaths.length, 32 * 32);
      return {
        id,
        outcome: "ok",
        response: Buffer.from(claudeResult({ result: "{}" })),
      };
    });
    assert.equal(store.nextGoalPlanningTurn()?.goal.id, waitingGoal);
    let inspected = false;
    await turn(store, async (input) => {
      assert.equal(input.request.activeTasksTruncated, bound === "row count");
      await fake.runGoalPlanner(input, f.root, () => true);
      inspected = true;
      return answer(input, nextTask());
    });
    assert.ok(inspected);
  });
}

test("a batch adopts all handoffs in one Goal note and supplies each Task its own handoff", async () => {
  using f = fixture();
  using concurrent = openTestStore(f.filename, undefined, {
    maxActiveTasksPerGoal: 2,
  });
  const { store } = concurrent;
  store.configureWorkflow("v2");
  const goalId = register(store);
  const priorTasks = [addTask(store, goalId), addTask(store, goalId)];
  for (const [index, taskId] of priorTasks.entries()) {
    const memo = frameExecutorProgress(
      Buffer.from(
        JSON.stringify({
          verified: `Fixture ${index + 1} passed.`,
          remaining: "Follow-up docs",
          next: "Add an example",
        }),
      ),
    )!;
    store.workflowWrite((db, audit) => {
      const state = store.knownV2Task(taskId)!;
      saveExecutorCheckpoint(
        db,
        audit,
        { ...state, baseMainCommit: main },
        candidate,
        memo,
        randomUUID(),
      );
      transitionV2Task(db, audit, taskId, state.revision, {
        stage: "withdrawn",
        reason: "operator-withdraw",
      });
    });
  }
  const previous = store.getGoalNote(goalId)!;
  const handoffIds = previous.sections["findings-handoff"].map(
    ({ provenance }) => provenance.sourceRecordId,
  );
  assert.equal(handoffIds.length, 2);
  const decision = batchDecision(2);
  for (const [index, task] of decision.tasks.entries())
    task.adoptedHandoffIds = [handoffIds[index]!];
  await turn(store, async (input) => answer(input, decision));
  const note = store.getGoalNote(goalId)!;
  assert.equal(note.version, previous.version + 1);
  assert.deepEqual(
    note.sections["findings-handoff"].map(
      ({ adoption }) => adoption?.sourceRecordId,
    ),
    handoffIds,
  );
  const tasks = store
    .listTasks(goalId)
    .filter(({ id }) => !priorTasks.includes(id));
  assert.deepEqual(
    tasks.map(({ id }) => store.selectedGoalHandoffs(id)),
    handoffIds.map((id) => [id]),
  );
});

test("discarding a v2 Goal lapses pending Planner proposals and clears its inbox", async () => {
  using f = fixture();
  const { store } = f;
  store.configureGoalPublishing({ enabled: true });
  const id = register(store);
  const { ref } = store.getGoal(id)!;
  store.setGoalPolicy(id, "task-registration", "human", "operator-ui");
  const decision = nextTask();
  decision.tasks[0]!.predictedPaths = ["outside.md"];
  await turn(store, async (input) => answer(input, decision));
  assert.deepEqual(store.listTasks(id), []);
  const [proposal] = store.listProposals({ status: "pending" });
  assert.ok(proposal);
  assert.ok(
    projectInbox({ store, target: f.root }).some(
      ({ subject }) => subject.goalId === id,
    ),
  );
  assert.ok(
    store
      .listEvents({ subjectId: id, limit: 20 })
      .some(
        ({ kind, data }) =>
          kind === "goal.planner-settled" &&
          (data as { reason?: string }).reason === "needs-human",
      ),
  );

  const snapshot = () => ({
    goal: store.getGoal(id),
    proposal: store.getProposal(proposal.id),
    tasks: store.listTasks(id),
    events: store.listEvents({ limit: 100 }),
  });
  const before = snapshot();
  assert.throws(() => store.discardV2Goal(id, ref, "concierge"), {
    code: "approval-forbidden",
  });
  assert.deepEqual(snapshot(), before);
  for (const legacy of [
    { expectedHead: null },
    { withoutPr: true },
    { expectedClosedPrNumber: 1 },
  ])
    assert.deepEqual(
      await operatorAction(store, "goal.discard", {
        id,
        confirm: ref,
        ...legacy,
      }),
      { error: { code: "invalid-params" } },
    );
  assert.deepEqual(
    await operatorAction(store, "goal.discard", { id, confirm: id }),
    { error: { code: "confirmation-mismatch" } },
  );
  assert.deepEqual(
    await operatorAction(store, "goal.discard", { id, confirm: ref }),
    { result: { id, ref, status: "cancelled" } },
  );
  assert.equal(store.getProposal(proposal.id)?.status, "lapsed");
  assert.deepEqual(projectInbox({ store, target: f.root }), []);
  assert.partialDeepStrictEqual(await readOperatorGoal(store, f.root, id), {
    discarded: true,
    publish: { state: "cancelled", taskPullRequests: true },
  });
  assert.ok(
    projectInbox({ store, target: f.root }, { includeResolved: true }).some(
      (item) =>
        item.subject.proposalId === proposal.id && item.state === "resolved",
    ),
  );
});

test("the Goal hold returns to the operator when Planner Task approval is exhausted", async () => {
  using f = fixture();
  const { store } = f;
  const goalId = register(store);
  store.setGoalPolicy(goalId, "task-registration", "agent", "operator-ui");
  await turn(store, async (input) => answer(input, nextTask()));
  const [proposal] = store.listProposals({ status: "pending" });
  assert.ok(proposal);
  assert.equal(store.getProposalDetails(proposal.id)?.policy, "agent");
  const settled = store
    .listEvents({ subjectId: goalId, limit: 20 })
    .find(({ kind }) => kind === "goal.planner-settled");
  assert.partialDeepStrictEqual(settled?.data, {
    reason: "awaiting-agent-approval",
  });
  const hold = () =>
    projectInbox({ store, target: f.root }).find(
      ({ kind, subject }) =>
        kind === "goal-v2-held" && subject.proposalId === proposal.id,
    );
  assert.partialDeepStrictEqual(hold(), {
    weight: "info",
    title: "Goal G1 は AI による Task 提案の承認待ちです",
  });
  assert.ok(operatorProblems(store).every(({ goalId: id }) => id !== goalId));

  const { id } = store.createExecution({
    actor: "Reviewer",
    mode: "approval",
    requestedBy: { kind: "host" },
    goalId,
    approvalProposalId: proposal.id,
  });
  store.startExecution(id);
  store.finishExecution(id, "failed", { code: "contract-violation" });
  assert.deepEqual(store.exhaustedAgentApproval(proposal.id), {
    code: "contract-violation",
  });
  assert.partialDeepStrictEqual(hold(), { weight: "action" });
  assert.partialDeepStrictEqual(
    operatorProblems(store).find(
      ({ kind, goalId: id }) => kind === "goal-v2-held" && id === goalId,
    ),
    { code: "pending-task-proposal" },
  );
});

test("Planner settlement and the scheduler agree on an agent's reject-only first review", async () => {
  using f = fixture();
  const { store } = f;
  const goalId = register(store);
  store.setGoalPolicy(goalId, "task-registration", "agent", "operator-ui");
  store.setGoalPolicy(goalId, "integration", "human", "operator-ui");
  const input = store.nextGoalPlanningTurn();
  assert.ok(input);
  await planGoal(
    store,
    async () => main,
    {
      run: async (request) => answer(request, nextTask()),
      contains: async () => false,
      async validateTask(task) {
        Object.assign(task, { policies: { integration: "agent" } });
      },
    },
    input,
    () => true,
  );
  const [proposal] = store.listProposals({ status: "pending" });
  assert.ok(proposal);
  assert.partialDeepStrictEqual(store.getProposalDetails(proposal.id), {
    policy: "agent",
    humanApprovalRequired: true,
  });
  assert.deepEqual(store.pendingRegistrationApprovals(0, 10).ids, [
    proposal.id,
  ]);
  assert.equal(store.proposalAwaitsAgentApproval(proposal.id), true);
  const settled = store
    .listEvents({ subjectId: goalId, limit: 20 })
    .find(({ kind }) => kind === "goal.planner-settled");
  assert.partialDeepStrictEqual(settled?.data, {
    reason: "awaiting-agent-approval",
  });
});

test("goal.registered records the workflow-specific auto-merge default", () => {
  using f = fixture();
  const { store } = f;
  store.configureGoalPublishing({ enabled: true, autoMerge: "squash" });
  const v2 = register(store);
  store.configureWorkflow("v1");
  const v1 = register(store);
  for (const [id, autoMerge] of [
    [v2, "off"],
    [v1, "squash"],
  ] as const) {
    const event = store
      .listEvents({ subjectId: id, limit: 20 })
      .find(({ kind }) => kind === "goal.registered");
    assert.partialDeepStrictEqual(event?.data, { autoMerge });
    assert.equal(store.goalAutoMerge(id).method, autoMerge);
  }
});

test("Task detail and Goal Task list identify an approval carry in progress", () => {
  using f = fixture();
  const { store } = f;
  const goalId = register(store);
  const taskId = addTask(store, goalId);
  const initial = store.transitionV2Task(
    taskId,
    store.v2Task(taskId)!.revision,
    {
      stage: "ai-review",
      reason: "checks-passed",
      baseMainCommit: main,
      candidateCommit: candidate,
    },
  );
  assert.ok(initial);
  assert.equal(operatorTask(store, taskId)?.workflowCarryPending, undefined);
  store.transitionV2Task(taskId, initial.revision, {
    stage: "ai-review",
    reason: "carry-review-pending",
  });
  for (const task of [
    operatorTask(store, taskId),
    operatorTaskList(store, goalId)?.[0],
  ]) {
    assert.partialDeepStrictEqual(task, {
      workflowStage: "ai-review",
      workflowCarryPending: true,
    });
  }
});

for (const savedAs of ["missing ID", "legacy ref"] as const) {
  test(`a Goal with a ${savedAs} waits for discard while a healthy Goal is planned`, async () => {
    using f = fixture();
    const { store } = f;
    const blocked = register(store);
    const healthy = register(store);
    const ref = store.getGoal(blocked)!.ref;
    const missing =
      savedAs === "missing ID" ? randomUUID() : store.getGoal(healthy)!.ref;
    store.workflowWrite((db) => {
      db.query(
        "UPDATE goals SET content_json = json_set(content_json, '$.dependsOn', json_array(?, ?)) WHERE id = ?",
      ).run(missing, randomUUID(), blocked);
    });

    assert.throws(() => store.assertGoalPlanningReady(blocked), {
      code: "goal-waiting",
    });
    store.assertGoalPlanningReady(healthy);
    assert.throws(() => store.releaseGoalDependency(blocked, missing), {
      code: "invalid-transition",
    });
    assert.throws(() => store.releaseGoalDependency(blocked, healthy), {
      code: "invalid-transition",
    });
    assert.deepEqual(
      store.workflowRead((db) =>
        db.query("SELECT * FROM goal_dependency_releases").all(),
      ),
      [],
    );

    const source = { store, target: f.root };
    const notices = () =>
      projectOperatorInbox(source).filter(
        ({ kind }) => kind === "goal-dependency-missing",
      );
    const id = `goal-dependency-missing:${blocked}`;
    const assertNotice = () => {
      const items = notices();
      assert.equal(items.length, 1);
      assert.partialDeepStrictEqual(items[0], {
        id,
        title: `${ref} の依存先が見つかりません`,
        weight: "action",
        subject: { goalId: blocked, goalRef: ref },
      });
    };
    assertNotice();
    const detail = await readOperatorGoal(store, f.root, blocked);
    assert.deepEqual(detail?.turn, {
      owner: "human",
      reason: { kind: "dependency-missing" },
    });
    assert.ok(detail?.v2Discard);

    const planned: string[] = [];
    const conductor = new Conductor({
      store,
      tasks: {
        readV2VerificationDigest: () => "f".repeat(64),
        initializeV2: async () => assert.fail("unexpected Task initialization"),
        openV2: async () => assert.fail("unexpected Task opening"),
      },
      currentMain: async () => main,
      tryVmJobSlot: () => () => {},
      goalPlanner: {
        contains: async () => false,
        async run(input) {
          planned.push(input.goalId);
          return answer(input, nextTask());
        },
      },
    });
    await conductor.tick();
    assert.deepEqual(planned, [healthy]);
    assert.deepEqual(store.listTasks(blocked), []);
    assert.equal(store.nextGoalPlanningTurn(), undefined);
    assertNotice();
    await conductor.tick();
    assert.deepEqual(planned, [healthy]);
    assertNotice();
    store.markInboxSeen([id]);
    assertNotice();
    assert.equal(
      (await conciergeInbox(source)).filter((item) => item.id === id).length,
      1,
    );

    assert.equal(
      store.discardV2Goal(blocked, ref, "operator-ui").status,
      "cancelled",
    );
    assert.equal(store.getGoal(healthy)?.status, "active");
    assert.deepEqual(notices(), []);
    assert.equal(
      projectInbox(source, { includeResolved: true }).find(
        (item) => item.id === id,
      )?.state,
      "resolved",
    );
  });
}

test("a late Planner answer is audited and cannot advance a discarding Goal", async () => {
  using f = fixture();
  const { store } = f;
  const id = register(store);
  const { ref } = store.getGoal(id)!;
  const launched = Promise.withResolvers<GoalPlannerInput>();
  const done = Promise.withResolvers<void>();
  const running = turn(store, async (input) => {
    launched.resolve(input);
    await done.promise;
    return answer(input, nextTask());
  });
  const input = await launched.promise;
  assert.equal(store.getExecution(input.executionId), null);
  assert.equal(store.discardV2Goal(id, ref, "operator-ui").status, "cancelled");
  assert.equal(
    (await readOperatorGoal(store, f.root, id))?.status,
    "cancelled",
  );
  assert.equal(store.nextGoalPlanningTurn(), undefined);
  assert.throws(() => addTask(store, id), { code: "goal-discarding" });

  done.resolve();
  await running;
  assert.deepEqual(store.listTasks(id), []);
  assert.deepEqual(store.listProposals({ status: "pending" }), []);
  assert.equal(store.getExecution(input.executionId), null);
  assert.equal(store.getGoal(id)?.status, "cancelled");
  assert.ok(
    store
      .listEvents({ subjectId: id, limit: 30 })
      .some(
        ({ kind, data }) =>
          kind === "goal.planner-rejected" &&
          (data as { reason?: string }).reason === "goal-discarding",
      ),
  );
});

test("discard audit failure preserves the Goal, Tasks, executions and proposals", () => {
  using f = fixture();
  const { store } = f;
  const id = register(store);
  const { ref } = store.getGoal(id)!;
  const taskId = addTask(store, id);
  store.transitionV2Task(taskId, 0, {
    stage: "implement",
    reason: "planned",
    baseMainCommit: main,
  });
  const queued = store.createExecution({
    actor: "Executor",
    mode: "task",
    requestedBy: { kind: "host" },
    taskId,
  });
  store.setGoalPolicy(id, "task-registration", "human", "operator-ui");
  const pending = store.proposeTask(
    { ...taskContent, goalId: id, paths: ["outside.md"] },
    { kind: "host" },
  );
  assert.equal(pending.status, "pending");
  store.workflowWrite((db) =>
    db.exec(`
    CREATE TRIGGER fail_goal_discard BEFORE INSERT ON events
    WHEN NEW.kind = 'goal.discard-authorized'
    BEGIN SELECT RAISE(ABORT, 'fixture audit write failed'); END;
  `),
  );
  const snapshot = () =>
    store.workflowRead((db) =>
      [
        "goals",
        "tasks",
        "task_stages",
        "executions",
        "proposals",
        "events",
      ].map((table) => db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()),
    );
  const before = snapshot();
  assert.throws(() => store.discardV2Goal(id, ref, "operator-ui"), {
    code: "write-failed",
  });
  assert.deepEqual(snapshot(), before);
  assert.throws(() => store.startExecution(queued.id), {
    code: "write-failed",
  });
});

test("Goal discard cancels queued executions and waits for a running Task result", () => {
  using f = fixture();
  const { store } = f;
  const id = register(store);
  const { ref } = store.getGoal(id)!;
  const taskId = addTask(store, id);
  store.transitionV2Task(taskId, 0, {
    stage: "implement",
    reason: "planned",
    baseMainCommit: main,
  });
  const stage = store.knownV2Task(taskId)!;
  const running = store.createExecution({
    actor: "Executor",
    mode: "task",
    requestedBy: { kind: "host" },
    taskId,
  });
  store.startExecution(running.id);
  const researchRequest = {
    callerExecutionId: running.id,
    callerActor: "Executor" as const,
    question: "Find documentation for the fixture.",
  };
  const research = store.requestResearch(researchRequest);
  assert.equal(research.status, "requested");
  const queued = store.createExecution({
    actor: "Planner",
    mode: "goal-design",
    requestedBy: { kind: "host" },
    goalId: id,
  });

  assert.equal(
    store.discardV2Goal(id, ref, "operator-ui").status,
    "discarding",
  );
  assert.equal(store.getExecution(queued.id)?.status, "cancelled");
  assert.equal(store.getExecution(running.id)?.status, "running");
  assert.deepEqual(store.requestResearch(researchRequest), {
    status: "refused",
    code: "goal-discarding",
  });
  assert.deepEqual(store.startResearch(research.id, "fixture-researcher"), {
    status: "refused",
    code: "goal-discarding",
  });
  assert.equal(store.nextStartableV2Task(), null);
  assert.throws(
    () =>
      store.createExecution({
        actor: "Executor",
        mode: "task",
        requestedBy: { kind: "host" },
        taskId,
      }),
    { code: "goal-discarding" },
  );
  assert.equal(
    store.transitionV2Task(taskId, stage.revision, {
      stage: "check",
      reason: "implemented",
      candidateCommit: candidate,
    }),
    null,
  );
  const pending = store.knownV2Task(taskId)!;
  assert.equal(pending.holdReason, "withdraw-pending");
  // A terminal Task alone is insufficient to finalize a Goal with live work.
  store.transitionV2Task(taskId, pending.revision, {
    stage: "withdrawn",
    reason: "operator-withdraw",
    holdReason: null,
  });
  assert.equal(store.getGoal(id)?.status, "active");
  store.finishExecution(running.id, "succeeded", { candidate });
  assert.equal(store.getExecution(running.id)?.status, "cancelled");
  assert.equal(store.getGoal(id)?.status, "cancelled");
});

test("discard of a v1 Goal returns the retired workflow error", async () => {
  using f = orchestratorFixture("v1-discard-");
  const id = register(f.store);
  const { ref } = f.store.getGoal(id)!;
  assert.deepEqual(
    await operatorAction(f.store, "goal.discard", { id, confirm: ref }),
    {
      error: {
        code: "workflow-v1-removed",
        message:
          "Use Workplace for Workflow v2 actions. Use show or events for v1 history.",
      },
    },
  );
  assert.equal(f.store.getGoal(id)?.status, "active");
});

test("a reopened Store can reconcile a discarding Goal after a recovery audit failure", () => {
  using f = fixture();
  const id = register(f.store);
  f.store.workflowWrite((db, audit) => {
    audit.append("goal.discard-authorized", "goal", id, {
      workflow: "v2",
      origin: { kind: "operator", channel: "operator-ui" },
      tasks: [],
    });
    db.exec(`CREATE TRIGGER fail_discard_finalization BEFORE INSERT ON events
      WHEN NEW.kind = 'goal.status'
      BEGIN SELECT RAISE(ABORT, 'fixture recovery audit write failed'); END;`);
  });
  f.store.close();
  {
    using reopened = openTestStore(f.filename);
    assert.equal(reopened.store.getGoal(id)?.status, "active");
    assert.throws(() => reopened.store.recoverV2GoalDiscards(), {
      code: "write-failed",
    });
    assert.equal(reopened.store.getGoal(id)?.status, "active");
  }

  using reopened = openTestStore(f.filename);
  assert.equal(reopened.store.getGoal(id)?.status, "active");
  reopened.store.workflowWrite((db) =>
    db.exec("DROP TRIGGER fail_discard_finalization"),
  );
  const preview = reopened.store.reconciliationPreview();
  reopened.store.reconcile(preview);
  reopened.store.reconcile(preview);
  assert.equal(reopened.store.getGoal(id)?.status, "cancelled");
  assert.equal(
    reopened.store
      .listEvents({ subjectId: id, limit: 30 })
      .filter(({ kind }) => kind === "goal.status").length,
    1,
  );
});

test("large v2 Goal discard audits the Task count and sorted ID digest", () => {
  using f = fixture();
  const { store } = f;
  const count = 101;
  const id = register(store, {
    ...goalContent,
    scope: { ...goalContent.scope, maxTasks: count },
  });
  const ids = Array.from({ length: count }, () => addTask(store, id));
  store.discardV2Goal(id, store.getGoal(id)!.ref, "operator-ui");
  assert.deepEqual(
    store
      .listEvents({ subjectId: id, limit: 30 })
      .find(({ kind }) => kind === "goal.discard-authorized")?.data,
    {
      workflow: "v2",
      origin: { kind: "operator", channel: "operator-ui" },
      taskCount: count,
      taskDigest: contentDigest(ids.toSorted()),
      deferred: [],
    },
  );
  assert.ok(
    ids.every(
      (taskId) => store.v2Task(taskId)?.holdReason === "withdraw-pending",
    ),
  );
});

test("v2 Goal discard audit fits 96 deferred IDs alongside the Task digest", () => {
  using f = fixture();
  const { store } = f;
  const id = register(store, {
    ...goalContent,
    scope: { ...goalContent.scope, maxTasks: 196 },
  });
  const tasks = Array.from({ length: 100 }, () => addTask(store, id));
  const deferred = Array.from({ length: 96 }, () => addTask(store, id));
  for (const deferredId of deferred)
    store.transitionV2Task(deferredId, store.v2Task(deferredId)!.revision, {
      stage: "merge-queue",
      reason: "fixture-merged-unbound",
      holdReason: "merged-unbound",
      baseMainCommit: main,
      candidateCommit: candidate,
    });
  store.discardV2Goal(id, store.getGoal(id)!.ref, "operator-ui");
  const event = store.workflowRead((db) =>
    db
      .query<{ data: string }>(
        "SELECT data FROM events WHERE subject_id = ? AND kind = 'goal.discard-authorized'",
      )
      .get(id),
  );
  assert.ok(event);
  assert.ok(Buffer.byteLength(event.data) < 4096);
  assert.deepEqual(JSON.parse(event.data), {
    workflow: "v2",
    origin: { kind: "operator", channel: "operator-ui" },
    taskCount: tasks.length,
    taskDigest: contentDigest(tasks.toSorted()),
    deferred,
  });
});

test("the CLI discards a v2 Goal with its typed ref and the local database", async () => {
  using f = fixture();
  const id = register(f.store);
  const { ref } = f.store.getGoal(id)!;
  const output: unknown[] = [];
  const code = await runCli(
    ["--db", f.filename, "discard-goal", ref],
    {
      stdin: process.stdin,
      stdout: { write() {} },
      stderr: { write: (message) => assert.fail(message) },
      isTTY: true,
      prompt: (message) => {
        assert.match(message, new RegExp(ref));
        return ref;
      },
      json: (serialized) => output.push(JSON.parse(serialized)),
    },
    f.root,
  );
  assert.equal(code, 0);
  assert.deepEqual(output.at(-1), { id, ref, status: "cancelled" });
  assert.equal(f.store.getGoal(id)?.status, "cancelled");
});
