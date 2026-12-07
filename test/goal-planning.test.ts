import { Conductor } from "../src/local-orchestrator/conductor-runtime.ts";
import { codexRoleCommand } from "../src/codex-exec.ts";
import { workSessionAdapter } from "../src/work-session.ts";
import { WORK_SESSION_MAX_BYTES } from "../src/sandbox-runtime.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeRoleHarness } from "../src/actors.ts";
import { readInstructionLayers } from "../src/instruction-layers.ts";
import { ClaudeRunError } from "../src/local-orchestrator/claude-errors.ts";
import { frameExecutorProgress } from "../src/local-orchestrator/feedback-bundle.ts";
import { sliceForActor } from "../src/local-orchestrator/goal-note.ts";
import {
  planGoal,
  type GoalPlanner,
  type GoalPlannerInput,
} from "../src/local-orchestrator/goal-planning.ts";
import {
  dispatchPolicy,
  readOperatorGoal,
} from "../src/local-orchestrator/operator-api.ts";
import { ActorRunner } from "../src/local-orchestrator/runner.ts";
import {
  finishCheckRun,
  saveExecutorCheckpoint,
  transitionV2Task,
} from "../src/local-orchestrator/workflow-store.ts";
import { plannerWorkSessionId } from "../src/work-session.ts";
import {
  claudeResult,
  openTestStore,
  orchestratorFixture,
} from "./local-orchestrator-fixture.ts";

const main = "a".repeat(40);
const candidate = "b".repeat(40);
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

function register(store: Store, content = goalContent) {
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
) {
  const input = store.nextGoalPlanningTurn();
  assert.ok(input);
  return planGoal(
    store,
    async () => main,
    { run, contains },
    input,
    () => true,
  );
}

function addTask(store: Store, goalId: string) {
  const receipt = store.proposeTask(
    { ...taskContent, goalId },
    { kind: "host" },
  );
  assert.equal(receipt.status, "registered");
  return receipt.taskId;
}

function merge(
  store: Store,
  taskId: string,
  commit: string,
  detail: string | null = null,
) {
  const state = store.v2Task(taskId)!;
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

test("version 26 migration seeds the note for a Goal with an open Task", () => {
  using f = fixture();
  const id = register(f.store);
  const taskId = addTask(f.store, id);
  f.store.workflowWrite((db) =>
    db.exec("DROP TABLE goal_note_versions; PRAGMA user_version=26"),
  );
  f.store.close();
  using reopened = openTestStore(f.filename);
  assert.equal(reopened.store.v2Task(taskId)?.stage, "plan");
  const note = reopened.store.getGoalNote(id)!;
  assert.equal(note.version, 1);
  assert.equal(
    note.sections["purpose-acceptance"][0]?.provenance.writer,
    "human",
  );
});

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
    const state = f.store.v2Task(taskId)!;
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

test("Planner scope and specification requests appear as needs-human without altering decisions", async () => {
  using f = fixture();
  const id = register(f.store);
  await turn(f.store, async (input) =>
    answer(input, {
      kind: "propose-decision",
      text: "Change the requested format.",
    }),
  );
  const note = f.store.getGoalNote(id)!;
  assert.deepEqual(note.sections.decisions, []);
  assert.equal(
    note.sections["plan-rationale"][0]?.text,
    "Change the requested format.",
  );
  assert.ok(
    f.store
      .inboxRows(false, "", true)
      .some(({ goalId, code }) => goalId === id && code === "needs-human"),
  );
  assert.equal(f.store.nextGoalPlanningTurn(), undefined);
  assert.equal(
    f.store.editHumanGoalNote(
      id,
      note.version,
      { text: "Keep the approved format.", change: "specification" },
      "operator-ui",
    ),
    null,
  );
  assert.equal(f.store.nextGoalPlanningTurn()?.goal.id, id);
});

test("audit-backed human criteria evidence closes a Goal without any Task", async () => {
  using f = fixture();
  const id = register(f.store);
  const edit = await dispatchPolicy(f.store, "goal.editNote", {
    id,
    version: 1,
    edit: {
      text: "An existing fixture meets the criterion.",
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

for (const scenario of [
  "merged",
  "held-merge",
  "foreign-pr",
  "check-on-main",
  "check-off-main",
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
        commit: candidate,
      });
      f.store.workflowWrite((db, audit) =>
        finishCheckRun(db, audit, { runId: ref, status: "passed" }),
      );
    }
    const pr = merge(
      f.store,
      task,
      candidate,
      scenario === "held-merge" ? "merge-unbound" : null,
    );
    ref ||= pr;
    const valid = scenario === "merged" || scenario === "check-on-main";
    const contains = async (commit: string, current: string) => {
      assert.equal(commit, candidate);
      assert.equal(current, main);
      return scenario !== "check-off-main";
    };
    let attempts = 0;
    const run: GoalPlanner["run"] = async (input) => {
      attempts++;
      return answer(input, completion(kind, ref));
    };
    await turn(f.store, run, contains);
    if (!valid) await turn(f.store, run, contains);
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
    f.store.editHumanGoalNote(
      id,
      1,
      { text: "mock scanner hit", change: "scope" },
      "cli",
      "credential-leak",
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
        { text: "Approved evidence", change: "specification" },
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
) {
  return new ActorRunner({
    store,
    runPlanner,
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
    context: async () => [],
  });
}

const session = "b912f718-c524-49ba-ae8d-647901e2a0d3";
const frame = (text = "prior Planner turn") =>
  Buffer.from(
    `projects/-review/${session}.jsonl\n${JSON.stringify({ text })}\n`,
  );

for (const scenario of [
  "resume",
  "invalid",
  "too-large",
  "role-mount",
] as const) {
  test(`Planner WorkSession ${scenario} after restart`, async () => {
    using f = fixture();
    const id = register(f.store);
    let calls = 0;
    const invoke: ConstructorParameters<
      typeof ActorRunner
    >[0]["runPlanner"] = async (plan, id) => {
      calls++;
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
        calls > 1 && scenario === "resume",
      );
      return {
        id,
        outcome: "ok",
        response: Buffer.from(claudeResult({ result: "{}" })),
        workSession: frame(),
      };
    };
    const first = runner(f.store, invoke);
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
    const second = runner(reopened.store, invoke);
    await turn(reopened.store, (input) =>
      second.runGoalPlanner(input, f.root, () => scenario !== "role-mount"),
    );
    assert.equal(calls, 2);
    const events = reopened.store.listEvents({ subjectId: id, limit: 30 });
    const launch = events.find(
      ({ kind, data }) =>
        kind === "goal.planner-session" &&
        data !== null &&
        typeof data === "object" &&
        "mode" in data,
    )?.data as { mode: string; reason?: string } | undefined;
    assert.equal(launch?.mode, scenario === "resume" ? "resume" : "fresh");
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
  assert.match(
    resume.argv[2]!,
    /-C \/review resume .*sandbox_mode="read-only"/,
  );
  assert.doesNotMatch(
    resume.argv[2]!,
    /--dangerously-bypass-approvals-and-sandbox/,
  );
});

test("a second transcript screen refusal persists the boundary hold before capture", async () => {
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
  assert.ok(
    events.slice(withheld + 1).some(({ kind }) => kind === "goal.v2-held"),
  );
  assert.equal(f.store.nextGoalPlanningTurn(), undefined);
});
