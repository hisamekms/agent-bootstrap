import { seedLegacyRetirement } from "./local-orchestrator-fixture.ts";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import {
  configRoot,
  projectConfigDirectory,
  userConfigPath,
  writePrivateConfig,
} from "../src/config/layers.ts";
import { addProject } from "../src/config/projects.ts";
import { runCli } from "../src/local-orchestrator/cli.ts";
import { pinnedCheckConfiguration } from "../src/local-orchestrator/check-approval.ts";
import { goalAcceptanceTask } from "../src/local-orchestrator/next-task.ts";
import {
  canonicalJson,
  contentDigest,
} from "../src/local-orchestrator/model.ts";
import {
  prepareTargetDirectory,
  resolveTarget,
} from "../src/local-orchestrator/target.ts";
import { saveV2CheckEvidence } from "../src/local-orchestrator/workflow-store.ts";
import { configEnv, fixtureGit, initConfigRepo } from "./config-fixture.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (filename: string) => {
    query(sql: string): { run(...values: string[]): unknown };
    close(): void;
  };
};

const goal = {
  title: "Release goal",
  description: "Document the build.",
  acceptance: ["The build is documented."],
  scope: {
    paths: ["docs/"],
    profiles: ["base"],
    actors: ["Executor"],
    maxTasks: 3,
    budgets: { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 },
  },
  policies: { integration: "agent" },
};
const origin = {
  kind: "actor",
  actor: "Planner",
  executionId: "execution-1",
} as const;
const delegate = {
  agent: "claude-code",
  session: "session_01",
  authorization: 'Operator said "approved" \u202e',
};
const delegationFlags = [
  "--on-behalf",
  "--delegate-session",
  delegate.session,
  "--authorization",
  delegate.authorization,
];

async function cli(
  { root, filename }: ReturnType<typeof orchestratorFixture>,
  args: string[],
  {
    isTTY = false,
    answer,
    target,
    useTargetDb = false,
  }: {
    isTTY?: boolean;
    answer?: (question: string, stdout: string) => string | undefined;
    target?: string;
    useTargetDb?: boolean;
  } = {},
) {
  let stdout = "";
  let stderr = "";
  const questions: string[] = [];
  const code = await runCli(
    [
      ...(useTargetDb ? [] : ["--db", filename]),
      ...(target ? ["--target", target] : []),
      ...args,
    ],
    {
      stdin: process.stdin,
      stdout: { write: (text) => (stdout += text) },
      stderr: { write: (text) => (stderr += text) },
      isTTY,
      prompt(question) {
        questions.push(question);
        return answer?.(question, stdout);
      },
    },
    root,
    configEnv(root),
  );
  return { code, stdout, stderr, questions };
}

function cliTarget(root: string) {
  const target = initConfigRepo(join(root, "repo"));
  addProject(target, undefined, configEnv(root));
  return target;
}

test("discard-goal checks the terminal and reports an unknown Goal", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const args = ["discard-goal", "goal-id"];
  const unattended = await cli(state, args);
  assert.equal(unattended.code, 1);
  assert.match(unattended.stderr, /requires a terminal/);
  const untargeted = await cli(state, args, { isTTY: true });
  assert.equal(untargeted.code, 1);
  assert.match(untargeted.stderr, /not-found/);
  assert.equal(untargeted.stdout, "");
  assert.deepEqual(untargeted.questions, []);
});

test("discard-goal refuses an old Goal before prompting and keeps history", async () => {
  using state = orchestratorFixture("lo-cli-discard-");
  const { store, root } = state;
  const target = cliTarget(root);
  const proposal = store.proposeGoal(goal, origin);
  const { goalId } = store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  const before = store.listEvents({ limit: 50 });
  const result = await cli(state, ["discard-goal", "g1"], {
    target,
    isTTY: true,
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /workflow-v1-removed/);
  assert.deepEqual(result.questions, []);
  const shown = await cli(state, ["show", "g1"]);
  assert.equal(shown.code, 0);
  assert.partialDeepStrictEqual(JSON.parse(shown.stdout), {
    id: goalId,
    status: "active",
    history: "v1 の履歴",
  });
  assert.deepEqual(store.listEvents({ limit: 50 }), before);
});

test("Goal policy commands return not-found for an unknown Goal before prompting", async () => {
  using state = orchestratorFixture("lo-cli-missing-goal-");
  const before = state.store.listEvents({ limit: 20 });
  for (const args of [
    ["policy", "goal", "missing-goal", "integration", "agent"],
    ["policy", "scope-growth", "off", "--goal", "g999"],
  ]) {
    const result = await cli(state, args, { isTTY: true });
    assert.deepEqual(result, {
      code: 1,
      stdout: "",
      stderr: "not-found\n",
      questions: [],
    });
  }
  assert.deepEqual(state.store.listEvents({ limit: 20 }), before);
});

test("status reports counts and pending gates, and show and proposals include content and origin", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store } = state;
  const { id, digest } = store.proposeGoal(goal, origin);
  const status = await cli(state, ["status"]);
  assert.equal(status.code, 0);
  assert.deepEqual(JSON.parse(status.stdout), {
    counts: { goals: 0, tasks: 0, proposals: 1, pending: 1 },
    publish: {
      enabled: false,
      remote: "origin",
      base: "main",
      autoMerge: "off",
      mergeMethod: "squash",
    },
    recentTasks: [],
    recentExecutions: [],
    pending: [
      {
        id,
        kind: "goal",
        ref: null,
        goalRef: null,
        taskRef: null,
        title: goal.title,
        gate: "goal-registration",
        effectivePolicy: "human",
        policySource: "default",
        loosening: ["integration"],
      },
    ],
  });

  const shown = await cli(state, ["show", id]);
  assert.equal(shown.code, 0);
  assert.partialDeepStrictEqual(JSON.parse(shown.stdout), {
    id,
    digest,
    gate: "goal-registration",
    effectivePolicy: "human",
    policySource: "default",
    loosening: ["integration"],
    content: goal,
    origin,
  });
  const pending = await cli(state, ["proposals", "--status", "pending"]);
  assert.equal(pending.code, 0);
  assert.deepEqual(JSON.parse(pending.stdout), [JSON.parse(shown.stdout)]);
  const rejected = await cli(state, ["proposals", "--status", "rejected"]);
  assert.equal(rejected.code, 0);
  assert.deepEqual(JSON.parse(rejected.stdout), []);
});

test("CLI accepts case-insensitive Goal and Task refs and event subjects", async () => {
  using state = orchestratorFixture("lo-cli-refs-");
  const proposed = state.store.proposeGoal(goal, origin);
  const { goalId } = state.store.decide(proposed.id, {
    digest: proposed.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  const announced = await cli(state, ["show", "g1"]);
  assert.equal(announced.code, 0);
  assert.partialDeepStrictEqual(JSON.parse(announced.stdout), {
    id: goalId,
    ref: "G1",
  });
  const taskProposal = state.store.proposeTask(
    {
      title: "Task",
      description: "",
      acceptance: ["Pass"],
      goalId,
      actor: "Executor",
      profile: "base",
      paths: goal.scope.paths,
      budgets: goal.scope.budgets,
      dependsOn: [],
    },
    { kind: "host" },
  );
  const taskId =
    taskProposal.status === "registered"
      ? taskProposal.taskId
      : state.store.decide(taskProposal.id, {
          digest: taskProposal.digest,
          decision: "approve",
          answerer: { kind: "human" },
        }).taskId;
  const shown = await cli(state, ["show", "g1-1"]);
  assert.equal(shown.code, 0);
  assert.partialDeepStrictEqual(JSON.parse(shown.stdout), {
    id: taskId,
    ref: "G1-1",
  });
  const events = await cli(state, ["events", "--subject", "g1-1"]);
  assert.equal(events.code, 0);
  assert.equal(JSON.parse(events.stdout)[0].subjectId, taskId);
  assert.ok(taskId);
  assert.ok(state.store.claimTask(taskId));
  state.store.failTask(taskId, "test-failed");
  const retried = await cli(state, ["retry-task", "g1-1"], {
    isTTY: true,
    answer: () => "retry-task G1-1",
  });
  assert.equal(retried.code, 1);
  assert.match(retried.stderr, /workflow-v1-removed/);
  assert.equal(retried.stdout, "");
  assert.equal(state.store.getTask(taskId)?.retries, 0);
  assert.equal((await cli(state, ["show", "g2-1"])).code, 1);
});

test("proposal display identifies policy loosening and leaves old pending Tasks in history", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store } = state;
  store.setProjectDefaults(
    { "goal-registration": "agent" },
    { kind: "operator" },
  );
  const proposal = store.proposeGoal(
    {
      ...goal,
      policies: { ...goal.policies, "task-registration": "agent" },
    },
    origin,
  );
  const shown = await cli(state, ["show", proposal.id]);
  assert.equal(shown.code, 0);
  assert.partialDeepStrictEqual(JSON.parse(shown.stdout), {
    effectivePolicy: "agent",
    policySource: "default",
    loosening: ["task-registration", "integration"],
    humanApprovalRequired: true,
  });

  const { goalId } = store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  assert.ok(goalId);
  store.proposeTask(
    {
      goalId,
      title: "Out-of-scope task",
      description: "",
      acceptance: ["Pass"],
      actor: "Executor",
      profile: "base",
      paths: ["src/outside.ts"],
      dependsOn: [],
      budgets: goal.scope.budgets,
    },
    origin,
  );
  const status = await cli(state, ["status"]);
  assert.equal(status.code, 0);
  assert.partialDeepStrictEqual(JSON.parse(status.stdout), {
    counts: { goals: 1, tasks: 0, proposals: 2, pending: 0 },
    pending: [],
  });
});

test("show matches store details after the project policy changes", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store } = state;
  const { id, digest } = store.proposeGoal(goal, origin);
  store.decide(id, {
    digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  store.setProjectDefaults(
    { "goal-registration": "agent" },
    { kind: "operator" },
  );

  const details = store.getProposalDetails(id);
  assert.ok(details);
  const {
    policy: effectivePolicy,
    source: policySource,
    ...proposal
  } = details;
  assert.equal(effectivePolicy, "human");
  const shown = await cli(state, ["show", id]);
  assert.equal(shown.code, 0);
  assert.deepEqual(JSON.parse(shown.stdout), {
    ...proposal,
    effectivePolicy,
    policySource,
    baseCommit: null,
  });
});

test("a TTY approval shows the proposal first and records a human answer bound to its digest", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store } = state;
  const { id, digest } = store.proposeGoal(goal, origin);
  const phrase = `approve ${digest.slice(0, 12)}`;
  const untargeted = await cli(state, ["approve", id], { isTTY: true });
  assert.match(untargeted.stderr, /Goal approval with --db requires --target/);
  assert.deepEqual(untargeted.questions, []);
  assert.equal(store.getProposal(id)?.status, "pending");
  const target = cliTarget(state.root);
  const initialMain = fixtureGit(target, "rev-parse", "refs/heads/main");
  fixtureGit(target, "checkout", "-b", "incoming");
  fixtureGit(target, "commit", "--allow-empty", "-m", "new target main");
  const nextMain = fixtureGit(target, "rev-parse", "HEAD");
  fixtureGit(target, "checkout", "-b", "work", initialMain);
  const result = await cli(state, ["approve", id], {
    isTTY: true,
    target,
    answer(question, stdout) {
      assert.equal(question, `Type "${phrase}" to confirm: `);
      assert.equal(JSON.parse(stdout).digest, digest);
      assert.equal(JSON.parse(stdout).content.description, goal.description);
      fixtureGit(
        target,
        "update-ref",
        "refs/heads/main",
        nextMain,
        initialMain,
      );
      return phrase;
    },
  });
  assert.equal(result.code, 0);
  assert.doesNotMatch(result.stdout, /delegated/);
  assert.equal(store.getProposal(id)?.status, "approved");
  assert.equal(store.listGoals()[0]?.planningCommit, null);
  assert.equal(store.goalWorkflow(store.listGoals()[0]!.id), "v2");
  const event = store.listEvents({ subjectId: id, limit: 1 })[0];
  assert.ok(event);
  assert.partialDeepStrictEqual(event, {
    kind: "proposal.decided",
    data: { decision: "approve", digest, answererKind: "human" },
  });
  assert.doesNotMatch(JSON.stringify(event.data), /"delegated"/);
});

test("CLI approval uses the checks-only Bun toolchain for Goals", async () => {
  using state = orchestratorFixture(
    "lo-cli-check-profile-",
    undefined,
    "bun-glibc",
  );
  const { store, root } = state;
  const target = initConfigRepo(join(root, "repo"));
  const env = configEnv(root);
  const project = addProject(target, undefined, env);
  writePrivateConfig(
    join(projectConfigDirectory(project.name, env), "local.json"),
    configRoot(env),
    {
      version: 1,
      workflow: "v2",
      checks: {
        profile: "bun-glibc",
        definitions: [
          {
            name: "unit",
            where: "verification-vm",
            when: ["before-pr"],
            mode: "gate",
            argv: ["bun", "test"],
            inputs: ["package.json"],
          },
        ],
      },
    },
  );
  const { profiles: _profiles, ...scope } = goal.scope;
  for (const proposedScope of [{ ...scope, profiles: ["bun-glibc"] }, scope]) {
    const { id, digest } = store.proposeGoal(
      { ...goal, scope: proposedScope },
      origin,
    );
    const approved = await cli(state, ["approve", id], {
      isTTY: true,
      target,
      answer: () => `approve ${digest.slice(0, 12)}`,
    });
    assert.equal(approved.code, 0, approved.stderr);
    assert.equal(store.getProposal(id)?.status, "approved");
  }
  assert.deepEqual(
    store
      .listGoals()
      .map(({ content }) => content.scope.profiles)
      .sort((a, b) => a.length - b.length),
    [["bun-glibc"], ["bun-glibc", "base", "db", "browser"]],
  );
});

test("v2 Goal registration leaves planning to the scheduler when main disappears during confirmation", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store } = state;
  const { id, digest } = store.proposeGoal(goal, origin);
  const target = cliTarget(state.root);
  const result = await cli(state, ["approve", id], {
    isTTY: true,
    target,
    answer() {
      fixtureGit(target, "update-ref", "-d", "refs/heads/main");
      return `approve ${digest.slice(0, 12)}`;
    },
  });
  assert.equal(result.code, 0);
  assert.equal(store.getProposal(id)?.status, "approved");
  const registered = store.listGoals()[0]!;
  assert.equal(store.goalWorkflow(registered.id), "v2");
  assert.equal(registered.planningCommit, null);
});

test("delegated approvals and rejections use the normal confirmation and display attribution", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store } = state;
  for (const decision of ["approve", "reject"]) {
    const { id, digest } = store.proposeGoal(goal, origin);
    const phrase = `${decision} ${digest.slice(0, 12)}`;
    const result = await cli(state, [decision, id, ...delegationFlags], {
      isTTY: true,
      ...(decision === "approve" && { target: cliTarget(state.root) }),
      answer: () => phrase,
    });
    assert.equal(result.code, 0);
    assert.deepEqual(result.questions, [`Type "${phrase}" to confirm: `]);
    assert.match(result.stdout, /\nAnswer recorded as delegated\.\n$/);
    const shown = await cli(state, ["show", id]);
    assert.equal(shown.code, 0);
    assert.match(shown.stdout, /\\u202e/);
    assert.doesNotMatch(shown.stdout, /\u202e/u);
    assert.deepEqual(JSON.parse(shown.stdout).approval, {
      delegated: true,
      answerer: { kind: "human", delegate },
    });
    assert.equal(
      Object.hasOwn(store.getProposalDetails(id)!, "approval"),
      false,
    );

    const events = await cli(state, [
      "events",
      "--subject",
      id,
      "--limit",
      "1",
    ]);
    assert.equal(events.code, 0);
    assert.partialDeepStrictEqual(JSON.parse(events.stdout)[0], {
      kind: "proposal.decided",
      data: {
        decision,
        answererKind: "human",
        delegated: true,
        agent: delegate.agent,
        session: delegate.session,
      },
    });
    assert.doesNotMatch(events.stdout, /authorization|Operator said/);
  }
});

test("delegation flags must be complete and valid before prompting", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store } = state;
  const { id } = store.proposeGoal(goal, origin);
  for (const flags of [
    ["--on-behalf"],
    delegationFlags.slice(1),
    delegationFlags.slice(0, 3),
    delegationFlags.slice(0, 4),
    ["--on-behalf", ...delegationFlags.slice(3)],
    [...delegationFlags, "--on-behalf"],
    [
      "--on-behalf",
      "--delegate-session",
      "invalid id",
      ...delegationFlags.slice(3),
    ],
    [
      "--on-behalf",
      "--delegate-session",
      "s".repeat(201),
      ...delegationFlags.slice(3),
    ],
    [...delegationFlags.slice(0, 4), ""],
    [...delegationFlags.slice(0, 4), "a".repeat(501)],
    [...delegationFlags.slice(0, 4), "line\nbreak"],
  ]) {
    const result = await cli(state, ["approve", id, ...flags], { isTTY: true });
    assert.equal(result.code, 2, JSON.stringify(flags));
    assert.match(result.stderr, /^Usage:/);
    assert.deepEqual(result.questions, []);
  }
  assert.equal(store.getProposal(id)?.status, "pending");
  assert.deepEqual(
    store.listEvents({ subjectId: id, limit: 10 }).map(({ kind }) => kind),
    ["goal.proposed"],
  );
});

test("only an exact confirmation can record a decision, including rejection", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store } = state;
  const { id, digest } = store.proposeGoal(goal, origin);
  const before = store.listEvents({ limit: 10 });
  const phrase = `reject ${digest.slice(0, 12)}`;
  for (const answer of [` ${phrase}`, `${phrase} `, "yes", undefined]) {
    const result = await cli(state, ["reject", id], {
      isTTY: true,
      answer: () => answer,
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Confirmation did not match/);
    assert.equal(store.getProposal(id)?.status, "pending");
    assert.deepEqual(store.listEvents({ limit: 10 }), before);
  }

  const result = await cli(state, ["reject", id], {
    isTTY: true,
    answer: () => phrase,
  });
  assert.equal(result.code, 0);
  assert.equal(store.getProposal(id)?.status, "rejected");
});

test("mutating commands refuse non-TTY input without prompting or writing", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store } = state;
  const { id, digest } = store.proposeGoal(goal, origin);
  const before = store.listEvents({ limit: 10 });
  for (const args of [
    ["approve", id],
    ["reject", id],
    ["goal-clear-boundary-hold", "G1"],
    ["approve", id, ...delegationFlags],
    ["reject", id, ...delegationFlags],
    ["policy", "set", "integration", "agent"],
  ]) {
    const result = await cli(state, args, {
      answer: () => `approve ${digest.slice(0, 12)}`,
    });
    assert.deepEqual(result, {
      code: 1,
      stdout: "",
      stderr: "This command requires a terminal on stdin and stdout.\n",
      questions: [],
    });
  }
  assert.equal(store.getProposal(id)?.status, "pending");
  assert.deepEqual(store.listEvents({ limit: 10 }), before);
});

test("a change during confirmation fails with the stale digest message", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store, filename } = state;
  const { id, digest } = store.proposeGoal(goal, origin);
  const before = store.listEvents({ limit: 10 });
  const result = await cli(state, ["approve", id], {
    isTTY: true,
    target: cliTarget(state.root),
    answer() {
      const changed = { ...goal, title: "Changed while the operator reviewed" };
      const db = new Database(filename);
      try {
        db.query(
          "UPDATE proposals SET content_json = ?, digest = ? WHERE id = ?",
        ).run(canonicalJson(changed), contentDigest(changed), id);
      } finally {
        db.close();
      }
      return `approve ${digest.slice(0, 12)}`;
    },
  });
  assert.equal(result.code, 1);
  assert.equal(
    result.stderr,
    "Proposal content changed. Review the proposal again.\n",
  );
  assert.equal(store.getProposal(id)?.status, "pending");
  assert.deepEqual(store.listEvents({ limit: 10 }), before);
});

test("policy set warns about agent approval and requires a confirmed operator update", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store } = state;
  const args = ["policy", "set", "integration", "agent"];
  const cancelled = await cli(state, args, {
    isTTY: true,
    answer: () => "yes",
  });
  assert.equal(cancelled.code, 1);
  assert.equal(store.effectivePolicy("integration").policy, "human");
  assert.deepEqual(store.listEvents({ limit: 10 }), []);

  const confirmed = await cli(state, args, {
    isTTY: true,
    answer(question, stdout) {
      assert.match(stdout, /^Warning: /);
      assert.equal(question, 'Type "set integration agent" to confirm: ');
      return "set integration agent";
    },
  });
  assert.equal(confirmed.code, 0);
  assert.partialDeepStrictEqual(store.listEvents({ limit: 1 })[0], {
    kind: "project.defaults-set",
    subjectId: "project",
  });
  const shown = await cli(state, ["policy", "show"]);
  assert.equal(shown.code, 0);
  assert.deepEqual(JSON.parse(shown.stdout), {
    "goal-registration": "human",
    "task-registration": "human",
    integration: "agent",
    rules: [],
    scopeGrowth: "on",
    bindsScopeGrowth: false,
    overrides: { goals: [], tasks: [] },
  });
});

test("operator CLI toggles scope growth for a project or one Goal and edits binding marks", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  state.store.configureWorkflow("v2");
  const proposal = state.store.proposeGoal(goal, origin);
  const { goalId } = state.store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  assert.ok(goalId);
  assert.equal((await cli(state, ["policy", "scope-growth", "off"])).code, 1);
  assert.equal(
    (await cli(state, ["policy", "scope-growth", "off"], { isTTY: true })).code,
    0,
  );
  assert.equal(
    (
      await cli(state, ["policy", "scope-growth", "off", "--goal", goalId], {
        isTTY: true,
      })
    ).code,
    0,
  );
  assert.deepEqual(
    JSON.parse(
      (await cli(state, ["policy", "scope-growth", "show", "--goal", goalId]))
        .stdout,
    ),
    {
      project: { scopeGrowth: "off", bindsScopeGrowth: false },
      goal: {
        scopeGrowth: "off",
        bindsScopeGrowth: { "task-registration": false, integration: false },
      },
    },
  );
  assert.equal(
    (
      await cli(
        state,
        [
          "policy",
          "set",
          "task-registration",
          "human",
          "--binds-scope-growth",
          "true",
        ],
        {
          isTTY: true,
          answer: () => "set task-registration human",
        },
      )
    ).code,
    0,
  );
  assert.equal(
    (
      await cli(
        state,
        [
          "policy",
          "goal",
          goalId,
          "integration",
          "human",
          "--binds-scope-growth",
          "true",
        ],
        { isTTY: true },
      )
    ).code,
    0,
  );
  assert.equal(
    state.store.scopeGrowthSettings(goalId).goal?.bindsScopeGrowth.integration,
    true,
  );
  assert.equal(state.store.policySettings().bindsScopeGrowth, true);
});

test("policy CLI edits ordered rules and v2 Goal overrides", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store, root } = state;
  store.configureWorkflow("v2");
  const proposal = store.proposeGoal(goal, origin);
  const { goalId } = store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  const task = store.proposeTask(
    {
      title: "Task",
      description: "",
      acceptance: ["Pass"],
      goalId,
      paths: ["docs/a.md"],
      actor: "Executor",
      profile: "base",
      budgets: goal.scope.budgets,
      dependsOn: [],
    },
    origin,
  );
  assert.equal(task.status, "registered");
  if (task.status !== "registered") throw new Error("Expected a Task");
  const file = join(root, "rules.json");
  writeFileSync(
    file,
    JSON.stringify([
      {
        id: "docs",
        name: "Small docs",
        gate: "integration",
        action: "agent",
        enabled: true,
        order: 0,
        conditions: { maxChangedLines: 50 },
      },
    ]),
  );
  const rulesArgs = ["policy", "rules", "set", "--file", file];
  assert.equal((await cli(state, rulesArgs)).code, 1);
  assert.equal((await cli(state, rulesArgs, { isTTY: true })).code, 1);
  assert.equal(
    (await cli(state, rulesArgs, { isTTY: true, answer: () => "set rules" }))
      .code,
    0,
  );
  assert.equal(
    (
      await cli(state, ["policy", "goal", goalId!, "integration", "human"], {
        isTTY: true,
      })
    ).code,
    0,
  );
  assert.equal(
    (
      await cli(state, ["policy", "task", task.taskId, "agent"], {
        isTTY: true,
        answer: () => "set policy",
      })
    ).code,
    1,
  );
  assert.equal(
    (
      await cli(state, [
        "policy",
        "goal",
        goalId!,
        "goal-registration",
        "agent",
      ])
    ).code,
    2,
  );
  writeFileSync(
    file,
    JSON.stringify([
      {
        id: "bad",
        name: "No facts",
        gate: "integration",
        action: "agent",
        enabled: true,
        order: 0,
        conditions: { categories: ["docs"] },
      },
    ]),
  );
  assert.equal((await cli(state, rulesArgs, { isTTY: true })).code, 1);
  assert.partialDeepStrictEqual(
    JSON.parse((await cli(state, ["policy", "show"])).stdout),
    {
      rules: [{ id: "docs", hitsLast7Days: 0 }],
      overrides: {
        goals: [{ goalId, gate: "integration", value: "human" }],
        tasks: [],
      },
    },
  );
});

test("proposal rendering escapes terminal controls and bounds each displayed field", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store } = state;
  const { id } = store.proposeGoal(
    {
      ...goal,
      // The store rejects control characters in titles but accepts bidi
      // formatting there. Descriptions accept ANSI and other controls.
      title: "Release\u202e\u2066 goal",
      description:
        "\x1b]0;fake title\x07\x1b[31m\u009b\n\r" + "\x1b".repeat(8000),
    },
    origin,
  );
  const shown = await cli(state, ["show", id]);
  assert.equal(shown.code, 0);
  for (const control of ["\x1b", "\x07", "\x9b", "\r", "\u202e", "\u2066"])
    assert.equal(shown.stdout.includes(control), false);
  assert.match(shown.stdout, /Release\\u202e\\u2066 goal/);
  assert.match(
    shown.stdout,
    /\\u001b\]0;fake title\\u0007\\u001b\[31m\\u009b\\n\\r/u,
  );
  assert.match(JSON.parse(shown.stdout).content.description, /…$/u);
  const descriptionLine = shown.stdout
    .split("\n")
    .find((line) => line.includes('"description": '));
  assert.ok(descriptionLine);
  assert.ok(
    descriptionLine.trim().slice('"description": '.length, -1).length <= 4000,
  );

  const status = await cli(state, ["status"]);
  assert.equal(status.code, 0);
  assert.match(status.stdout, /Release\\u202e\\u2066 goal/);
  assert.doesNotMatch(status.stdout, /[\u202e\u2066]/u);
});

test("events filters by subject and limits the newest results", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store } = state;
  const first = store.proposeGoal(goal, origin);
  store.proposeGoal(goal, origin);
  store.decide(first.id, {
    digest: first.digest,
    decision: "reject",
    answerer: { kind: "human" },
  });
  const result = await cli(state, [
    "events",
    "--limit",
    "1",
    "--subject",
    first.id,
  ]);
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout).length, 1);
  assert.partialDeepStrictEqual(JSON.parse(result.stdout)[0], {
    kind: "proposal.decided",
    subjectId: first.id,
  });
  const invalid = await cli(state, ["events", "--limit", "1001"]);
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /^Usage:/);
});

test("events shows headers for corrupt repair-state rows", async () => {
  using state = orchestratorFixture("lo-cli-corrupt-repair-events-");
  const taskId = "task-with-repair-history";
  const anotherTaskId = "another-task";
  const nulTaskId = "nul-task";
  const at = "2026-12-29T00:00:00.000Z";
  const repair = "task.repair-state";
  const data = { revision: 0, status: "fixed", cause: "infrastructure" };

  function insert(
    id: string,
    subjectId: string,
    kind: string,
    body: string,
    subjectKind = "task",
  ) {
    state.store.workflowWrite((db) => {
      db.exec("PRAGMA ignore_check_constraints = ON");
      try {
        db.query(
          `INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(id, at, kind, subjectKind, subjectId, body);
      } finally {
        db.exec("PRAGMA ignore_check_constraints = OFF");
      }
    });
  }

  insert("other-task-event", anotherTaskId, "task.test-event", "{}");
  insert("goal-repair", "goal-with-repair", repair, '{"invalid":true}', "goal");
  insert("bad-repair-json", taskId, repair, '{"private":"broken body"');
  insert("valid-repair", taskId, repair, JSON.stringify(data));
  insert("nul-repair-json", taskId, repair, `${JSON.stringify(data)}\0suffix`);

  const corruptHeader = {
    kind: repair,
    at,
    subjectKind: "task",
    subjectId: taskId,
    corrupt: true,
  };
  const subjectArgs = ["events", "--subject", taskId];
  for (const args of [subjectArgs, ["events"]]) {
    const result = await cli(state, args);
    assert.equal(result.code, 0, result.stderr);
    const rows = JSON.parse(result.stdout);
    assert.deepEqual(rows[0], { id: "nul-repair-json", ...corruptHeader });
    assert.deepEqual(rows[1], {
      id: "valid-repair",
      at,
      kind: repair,
      subjectKind: "task",
      subjectId: taskId,
      sessionId: null,
      executionId: null,
      data,
    });
    assert.deepEqual(rows[2], { id: "bad-repair-json", ...corruptHeader });
    assert.equal(rows.length, args === subjectArgs ? 3 : 5);
    if (args !== subjectArgs) {
      assert.deepEqual(rows[3], {
        id: "goal-repair",
        at,
        kind: repair,
        subjectKind: "goal",
        subjectId: "goal-with-repair",
        sessionId: null,
        executionId: null,
        data: { invalid: true },
      });
      assert.deepEqual(rows[4], {
        id: "other-task-event",
        at,
        kind: "task.test-event",
        subjectKind: "task",
        subjectId: anotherTaskId,
        sessionId: null,
        executionId: null,
        data: {},
      });
    }
  }

  assert.throws(
    () => state.store.listEvents({ subjectId: taskId, limit: 10 }),
    {
      code: "read-failed",
    },
  );
  insert("bad-non-repair-json", anotherTaskId, "task.test-event", "{");
  insert("bad-goal-repair-json", "goal-with-bad-repair", repair, "{", "goal");
  insert("nul-non-repair-json", nulTaskId, "task.test-event", "{}\0suffix");
  assert.equal((await cli(state, subjectArgs)).code, 0);
  const nulOnly = await cli(state, ["events", "--subject", nulTaskId]);
  assert.equal(nulOnly.code, 1);
  assert.equal(nulOnly.stdout, "");
  assert.equal(nulOnly.stderr, "Local orchestrator command failed.\n");
  for (const args of [["events"], ["events", "--subject", anotherTaskId]]) {
    const result = await cli(state, args);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "Local orchestrator command failed.\n");
  }
  const goalUnreadable = await cli(state, [
    "events",
    "--subject",
    "goal-with-bad-repair",
  ]);
  assert.equal(goalUnreadable.code, 1);
  assert.equal(goalUnreadable.stdout, "");
  assert.equal(goalUnreadable.stderr, "Local orchestrator command failed.\n");
  assert.throws(() => state.store.listEvents({ limit: 10 }, "diagnostic"), {
    code: "read-failed",
  });
});

test("events marks invalid repair-state rows with their data and ids", async () => {
  using state = orchestratorFixture("lo-cli-invalid-repair-events-");
  const taskId = "task-with-invalid-repairs";
  const valid = { revision: 0, status: "fixed", cause: "infrastructure" };
  const unknownStatus = { ...valid, status: "unknown", extra: { kept: true } };
  const missingReason = { ...valid, status: "failed" };
  const unsafeRevision = { ...valid, revision: Number.MAX_SAFE_INTEGER + 1 };
  const records = [
    { id: "unknown-status", data: unknownStatus, corrupt: true },
    { id: "missing-reason", data: missingReason, corrupt: true },
    {
      id: "duplicate-key",
      data: valid,
      body: `{"status":"investigating",${JSON.stringify(valid).slice(1)}`,
      corrupt: true,
    },
    { id: "unsafe-revision", data: unsafeRevision, corrupt: true },
    { id: "valid-repair", data: valid },
  ];
  const metadata = {
    at: "2026-12-29T00:00:00.000Z",
    kind: "task.repair-state",
    subjectKind: "task",
    subjectId: taskId,
    sessionId: null,
    executionId: null,
  };
  state.store.workflowWrite((db) => {
    const insert = db.query(
      `INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const { id, data, body } of [...records].reverse()) {
      insert.run(
        id,
        metadata.at,
        metadata.kind,
        metadata.subjectKind,
        metadata.subjectId,
        body ?? JSON.stringify(data),
      );
    }
  });
  for (const args of [["events", "--subject", taskId], ["events"]]) {
    const result = await cli(state, args);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(
      JSON.parse(result.stdout),
      records.map(({ id, data, corrupt }) => ({
        id,
        ...metadata,
        data,
        ...(corrupt && { corrupt }),
      })),
    );
  }
  assert.deepEqual(
    state.store.listEvents({ subjectId: taskId, limit: 10 }),
    records.map(({ id, data }) => ({ id, ...metadata, data })),
  );
});

test("repair-drafts reads failed drafts in audit order without changing state", async () => {
  using state = orchestratorFixture("lo-cli-repair-drafts-");
  const { store, root, filename } = state;
  const proposal = store.proposeGoal(goal, origin);
  const { goalId } = store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  const task = store.proposeTask(
    {
      title: "Task",
      description: "",
      acceptance: ["Pass"],
      goalId,
      actor: "Executor",
      profile: "base",
      paths: goal.scope.paths,
      budgets: goal.scope.budgets,
      dependsOn: [],
    },
    { kind: "host" },
  );
  const taskId =
    task.status === "registered"
      ? task.taskId
      : store.decide(task.id, {
          digest: task.digest,
          decision: "approve",
          answerer: { kind: "human" },
        }).taskId;
  assert.ok(taskId);
  const draft = {
    title: "修理\x1b[31m",
    objective: "調査\u009b",
    acceptance: ["確認\r\u202e"],
    trustBoundary: "touches",
    suggestedIntegration: "pr-only",
  };
  const firstAt = "2026-12-13T01:00:00.123Z";
  const lastAt = "2026-12-13T01:00:00.124Z";
  const repair = "task.repair-state";
  const failed = { status: "failed", reason: "ab-code" };
  const withDraft = { ...failed, draft };
  const db = new Database(filename);
  try {
    const insert = db.query(
      "INSERT INTO events (id, at, kind, subject_kind, subject_id, data) VALUES (?, ?, ?, 'task', ?, ?)",
    );
    for (const [id, at, kind, data] of [
      ["first-draft", firstAt, repair, withDraft],
      ["no-draft", firstAt, repair, failed],
      ["other-event", firstAt, "task.other", withDraft],
      ["second-draft", firstAt, repair, withDraft],
      ["third-draft", lastAt, repair, withDraft],
      ["fixed", lastAt, repair, { ...withDraft, status: "fixed" }],
    ] as const)
      insert.run(id, at, kind, taskId, JSON.stringify(data));
  } finally {
    db.close();
  }
  const before = store.listEvents({ limit: 1000 });
  const files = readdirSync(root).sort();
  const database = readFileSync(filename);
  const wal = readFileSync(filename + "-wal");
  const read = async (...args: string[]) => {
    const result = await cli(state, ["repair-drafts", ...args]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.questions, []);
    for (const control of ["\x1b", "\x9b", "\r", "\u202e"])
      assert.equal(result.stdout.includes(control), false);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(await read(), [
    {
      id: "first-draft",
      at: firstAt,
      goalId,
      taskId,
      draft,
      reason: failed.reason,
    },
    {
      id: "second-draft",
      at: firstAt,
      goalId,
      taskId,
      draft,
      reason: failed.reason,
    },
    {
      id: "third-draft",
      at: lastAt,
      goalId,
      taskId,
      draft,
      reason: failed.reason,
    },
  ]);
  for (const since of ["first-draft", "other-event"]) {
    const rows = await read("--since", since, "--limit", "1");
    assert.deepEqual(
      rows.map(({ id }: { id: string }) => id),
      ["second-draft"],
    );
  }
  const rows = await read("--since", "2026-12-13T01:00:00.1239+00:00");
  assert.deepEqual(
    rows.map(({ id }: { id: string }) => id),
    ["third-draft"],
  );
  assert.deepEqual(await read("--since", lastAt), []);
  assert.deepEqual(await read("--since", "third-draft"), []);
  assert.deepEqual(store.listEvents({ limit: 1000 }), before);
  assert.deepEqual(readdirSync(root).sort(), files);
  assert.deepEqual(readFileSync(filename), database);
  assert.deepEqual(readFileSync(filename + "-wal"), wal);

  const env = configEnv(root);
  const privateTitle = "fixture-private-repair-title";
  const privateObjective = "fixture-private-repair-objective";
  const privateReason = "Bearer fixture_private_repair_reason";
  const pem = [
    "-----BEGIN PRIVATE KEY-----",
    "fixture-private-key-body",
    "-----END PRIVATE KEY-----",
  ];
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    claude: {
      leakPatterns: [
        `^${privateTitle}$`,
        `^${privateObjective}$`,
        String.raw`^-----BEGIN PRIVATE KEY-----\r?\n[\s\S]+\r?\n-----END PRIVATE KEY-----$`,
      ],
    },
  });
  const privateDraft = {
    ...draft,
    title: "fixture-withheld-draft-title",
    objective: "fixture-withheld-draft-objective",
    acceptance: ["fixture-withheld-draft-acceptance"],
  };
  const privateFailure = {
    ...failed,
    reason: "fixture-withheld-reason",
    draft: privateDraft,
  };
  const { at, withheldIds, cleanId } = store.workflowWrite((_db, audit) => {
    const withheldIds = [
      { ...privateFailure, draft: { ...privateDraft, title: privateTitle } },
      {
        ...privateFailure,
        draft: { ...privateDraft, objective: privateObjective },
      },
      {
        ...privateFailure,
        draft: {
          ...privateDraft,
          acceptance: [...privateDraft.acceptance, pem.join("\n")],
        },
      },
      { ...privateFailure, reason: privateReason },
    ].map((data) => audit.append(repair, "task", taskId, data));
    const cleanId = audit.append(repair, "task", taskId, withDraft);
    return { at: audit.at, withheldIds, cleanId };
  });
  const beforeScreening = readdirSync(root, { recursive: true }).sort();
  const mixed = await cli(state, ["repair-drafts", "--since", "third-draft"]);
  assert.equal(mixed.code, 0);
  assert.equal(mixed.stderr, "");
  for (const text of [
    privateTitle,
    privateObjective,
    privateReason,
    ...pem,
    privateDraft.title,
    privateDraft.objective,
    ...privateDraft.acceptance,
    privateFailure.reason,
  ])
    assert.equal(mixed.stdout.includes(text), false);
  const withheldRows = withheldIds.map((id) => ({
    id,
    at,
    goalId,
    taskId,
    withheld: "credential-leak",
  }));
  const cleanRow = {
    id: cleanId,
    at,
    goalId,
    taskId,
    draft,
    reason: failed.reason,
  };
  assert.deepEqual(JSON.parse(mixed.stdout), [...withheldRows, cleanRow]);
  assert.deepEqual(await read("--since", "third-draft", "--limit", "1"), [
    withheldRows[0],
  ]);
  assert.deepEqual(await read("--since", withheldIds[3]!), [cleanRow]);
  assert.deepEqual(
    readdirSync(root, { recursive: true }).sort(),
    beforeScreening,
  );

  const setLeakPatterns = (...leakPatterns: string[]) =>
    writePrivateConfig(userConfigPath(env), configRoot(env), {
      version: 1,
      claude: { leakPatterns },
    });
  for (const field of ["id", "at", "goalId", "taskId"] as const) {
    setLeakPatterns(`^${cleanRow[field]}$`);
    const result = await cli(state, [
      "repair-drafts",
      "--since",
      withheldIds[3]!,
    ]);
    assert.equal(result.code, 0, field);
    assert.equal(result.stderr, "", field);
    assert.deepEqual(
      JSON.parse(result.stdout),
      [{ withheld: "credential-leak" }],
      field,
    );
  }
  for (const value of [draft.trustBoundary, draft.suggestedIntegration]) {
    setLeakPatterns(`^${value}$`);
    assert.deepEqual(await read("--since", withheldIds[3]!), [
      { id: cleanId, at, goalId, taskId, withheld: "credential-leak" },
    ]);
  }

  setLeakPatterns("[");
  const invalidConfig = await cli(state, ["repair-drafts", "--since", cleanId]);
  assert.equal(invalidConfig.code, 1);
  assert.equal(invalidConfig.stdout, "");
  assert.equal(invalidConfig.stderr, "scan-incomplete\n");
  setLeakPatterns();

  const invalidRows = [
    { ...privateFailure, draft: "fixture-invalid-draft" },
    { ...privateFailure, draft: null },
    { ...privateFailure, draft: [privateDraft] },
    { ...privateFailure, draft: { ...privateDraft, title: false } },
    { ...privateFailure, draft: { ...privateDraft, objective: [] } },
    {
      ...privateFailure,
      draft: { ...privateDraft, acceptance: "fixture-invalid" },
    },
    { ...privateFailure, draft: { ...privateDraft, acceptance: [false] } },
    {
      ...privateFailure,
      draft: { ...privateDraft, trustBoundary: "fixture-invalid-boundary" },
    },
    {
      ...privateFailure,
      draft: {
        ...privateDraft,
        suggestedIntegration: "fixture-invalid-integration",
      },
    },
    { ...privateFailure, reason: { text: privateReason } },
  ];
  const invalidData = [
    ...invalidRows.map((data) => JSON.stringify(data)),
    '{"status":"failed","draft":"fixture-malformed-json"',
  ];
  const invalidIds = invalidData.map((_, index) => `invalid-draft-${index}`);
  const oversized = "x".repeat(16 * 1024 * 1024 + 1);
  const idMarker = "fixture-oversized-metadata-id";
  const afterMetadataAt = new Date(Date.parse(at) + 1).toISOString();

  // Bypass the event size limit in this fixture to exercise an incomplete scan.
  // The same override allows the malformed JSON fixture.
  const legacyDb = new Database(filename);
  try {
    legacyDb.query("PRAGMA ignore_check_constraints=ON").run();
    const insert = legacyDb.query(
      "INSERT INTO events (id, at, kind, subject_kind, subject_id, data) VALUES (?, ?, ?, 'task', ?, ?)",
    );
    for (const [index, data] of invalidData.entries())
      insert.run(invalidIds[index]!, at, repair, taskId, data);
    insert.run("after-invalid", at, repair, taskId, JSON.stringify(withDraft));
    insert.run(
      "oversized-draft",
      at,
      repair,
      taskId,
      JSON.stringify({
        ...privateFailure,
        draft: {
          ...privateDraft,
          objective: privateDraft.objective + oversized,
        },
      }),
    );
    insert.run(
      "after-oversized",
      at,
      repair,
      taskId,
      JSON.stringify(withDraft),
    );
    // This ID exceeds the scan size limit even when screened on its own.
    insert.run(
      idMarker + oversized,
      at,
      repair,
      taskId,
      JSON.stringify(privateFailure),
    );
    insert.run(
      "after-metadata",
      afterMetadataAt,
      repair,
      taskId,
      JSON.stringify(withDraft),
    );
  } finally {
    legacyDb.close();
  }
  const invalidPage = await cli(state, [
    "repair-drafts",
    "--since",
    cleanId,
    "--limit",
    String(invalidIds.length + 1),
  ]);
  assert.equal(invalidPage.code, 0);
  assert.equal(invalidPage.stderr, "");
  assert.deepEqual(JSON.parse(invalidPage.stdout), [
    ...invalidIds.map((id) => ({ id, withheld: "invalid-draft" })),
    { ...cleanRow, id: "after-invalid" },
  ]);
  assert.deepEqual(await read("--since", invalidIds.at(-1)!, "--limit", "1"), [
    { ...cleanRow, id: "after-invalid" },
  ]);
  const incomplete = await cli(state, [
    "repair-drafts",
    "--since",
    invalidIds.at(-1)!,
  ]);
  assert.equal(incomplete.code, 0);
  assert.equal(incomplete.stderr, "");
  for (const text of [
    privateDraft.title,
    privateDraft.objective,
    ...privateDraft.acceptance,
    privateFailure.reason,
    idMarker,
  ])
    assert.equal(incomplete.stdout.includes(text), false, text);
  const afterMetadata = {
    ...cleanRow,
    id: "after-metadata",
    at: afterMetadataAt,
  };
  assert.deepEqual(JSON.parse(incomplete.stdout), [
    { ...cleanRow, id: "after-invalid" },
    { id: "oversized-draft", at, goalId, taskId, withheld: "scan-incomplete" },
    { ...cleanRow, id: "after-oversized" },
    { withheld: "scan-incomplete" },
    afterMetadata,
  ]);
  assert.deepEqual(await read("--since", "oversized-draft"), [
    { ...cleanRow, id: "after-oversized" },
    { withheld: "scan-incomplete" },
    afterMetadata,
  ]);
  assert.deepEqual(await read("--since", "after-oversized", "--limit", "1"), [
    { withheld: "scan-incomplete" },
  ]);
  assert.deepEqual(await read("--since", at), [afterMetadata]);
});

test("repair-drafts rejects invalid options and does not initialize missing state", async () => {
  using state = orchestratorFixture("lo-cli-repair-drafts-");
  state.store.close();
  const filename = join(state.root, "checkpoint #1?.db");
  const database = readFileSync(state.filename);
  writeFileSync(filename, database, { mode: 0o600 });
  const checkpoint = { ...state, filename };
  const checkpointFiles = readdirSync(state.root).sort();
  const empty = await cli(checkpoint, ["repair-drafts"]);
  assert.equal(empty.code, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), []);
  assert.deepEqual(readdirSync(state.root).sort(), checkpointFiles);
  assert.deepEqual(readFileSync(filename), database);
  for (const args of [
    ["extra"],
    ["--subject", "task-id"],
    ["--limit", "0"],
    ["--limit", "1001"],
    ["--limit", "1.5"],
    ["--limit", "1", "--limit", "2"],
    ["--since"],
    ["--since", "id", "--since", "other-id"],
    ["--since", "2026-02-30T01:00:00Z"],
    ["--since", "2026-12-13T01:00:00+09:00"],
  ]) {
    const result = await cli(state, ["repair-drafts", ...args]);
    assert.equal(result.code, 2, args.join(" "));
    assert.match(result.stderr, /^Usage:/);
  }
  const unknown = await cli(checkpoint, [
    "repair-drafts",
    "--since",
    "unknown-event",
  ]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Audit event .* not found/);
  const target = cliTarget(state.root);
  const files = readdirSync(state.root, { recursive: true }).sort();
  const missing = await cli(state, ["repair-drafts"], {
    target,
    useTargetDb: true,
  });
  assert.equal(missing.code, 1);
  assert.deepEqual(readdirSync(state.root, { recursive: true }).sort(), files);
});

test("repair-drafts refuses a target state directory with loose permissions", async () => {
  using state = orchestratorFixture("lo-cli-repair-drafts-");
  const target = cliTarget(state.root);
  const env = configEnv(state.root);
  const { directory } = await resolveTarget(target, state.root, env);
  await prepareTargetDirectory(state.root, directory, env);
  const database = readFileSync(state.filename);
  const filename = join(directory, "state.db");
  writeFileSync(filename, database, { mode: 0o600 });

  const args = ["repair-drafts"];
  const options = { target, useTargetDb: true };
  chmodSync(directory, 0o770);
  const refused = await cli(state, args, options);
  assert.equal(refused.code, 1);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /Use safe directories without links/);

  chmodSync(directory, 0o700);
  const allowed = await cli(state, args, options);
  assert.equal(allowed.code, 0, allowed.stderr);
  assert.deepEqual(JSON.parse(allowed.stdout), []);
  assert.deepEqual(readdirSync(directory), ["state.db"]);
  assert.deepEqual(readFileSync(filename), database);
});

test("reconcile requires typed confirmation, audits recovery and releases exclusive start", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store, filename } = state;
  const proposal = store.proposeGoal(goal, origin);
  const { goalId } = store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  const task = store.proposeTask(
    {
      goalId,
      title: "Task",
      description: "",
      acceptance: ["Done"],
      actor: "Executor",
      profile: "base",
      paths: ["docs/"],
      budgets: goal.scope.budgets,
      dependsOn: [],
    },
    origin,
  );
  assert.equal(task.status, "registered");
  const session = store.startSession(
    "Concierge",
    "runtime",
    true,
    "a".repeat(64),
  );
  assert.ok(store.claimTask(task.taskId));
  const requestedBy = { kind: "host" } as const;
  const running = store.createExecution({
    actor: "Executor",
    mode: "task",
    taskId: task.taskId,
    requestedBy,
  });
  store.startExecution(running.id);
  const queued = store.createExecution({
    actor: "Planner",
    mode: "goal-design",
    requestedBy,
  });
  assert.throws(
    () => store.startSession("Concierge", "new", true, "a".repeat(64)),
    /use the operator CLI reconcile command/,
  );
  const nonTTY = await cli(state, ["reconcile"]);
  assert.equal(nonTTY.code, 1);
  assert.equal(nonTTY.questions.length, 0);
  assert.equal(
    (
      await cli(state, ["reconcile"], {
        isTTY: true,
        answer: () => "reconcile 4",
      })
    ).code,
    1,
  );
  const changed = await cli(state, ["reconcile"], {
    isTTY: true,
    answer: () => {
      store.startExecution(queued.id);
      return "reconcile 2";
    },
  });
  assert.match(changed.stderr, /list changed/);
  assert.equal(store.getTask(task.taskId)?.status, "running");

  const db = new Database(filename);
  try {
    db.query(
      "CREATE TRIGGER deny_reconcile BEFORE INSERT ON events WHEN NEW.kind = 'execution.finished' BEGIN SELECT RAISE(ABORT, 'audit failure'); END",
    ).run();
    const blocked = await cli(state, ["reconcile"], {
      isTTY: true,
      answer: () => "reconcile 2",
    });
    assert.equal(blocked.code, 1);
    assert.equal(store.getExecution(running.id)?.status, "running");
    assert.equal(
      store.listEvents({ subjectId: session.id, limit: 1 })[0]?.kind,
      "session.started",
    );
    db.query("DROP TRIGGER deny_reconcile").run();
  } finally {
    db.close();
  }

  const stillQueued = store.createExecution({
    actor: "Planner",
    mode: "goal-design",
    requestedBy,
  });
  const recovered = await cli(state, ["reconcile"], {
    isTTY: true,
    answer: () => "reconcile 3",
  });
  assert.equal(recovered.code, 0);
  assert.match(recovered.stdout, /"reconciled"/);
  assert.match(recovered.stdout, new RegExp(stillQueued.id));
  for (const id of [queued.id, stillQueued.id]) {
    assert.partialDeepStrictEqual(store.getExecution(id), {
      status: "failed",
      result: { code: "interrupted" },
    });
    assert.partialDeepStrictEqual(
      store.listEvents({ subjectId: id, limit: 1 })[0],
      {
        kind: "execution.finished",
        executionId: id,
        data: { status: "failed", code: "interrupted", origin: "operator" },
      },
    );
  }
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: session.id, limit: 1 })[0],
    {
      kind: "session.ended",
      sessionId: session.id,
    },
  );
  assert.equal(store.getExecution(running.id)?.status, "running");
  assert.equal(store.getTask(task.taskId)?.status, "running");
  const empty = await cli(state, ["reconcile"], { isTTY: true });
  assert.equal(empty.code, 0);
  assert.deepEqual(JSON.parse(empty.stdout).reconciled, {
    sessions: [],
    executions: [],
    tasks: [],
  });
  store.enableV2Runtime();
  assert.ok(store.startSession("Concierge", "new", true, "a".repeat(64)));
});

test("retired Workflow v1 commands refuse direct calls before prompting or writing", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const before = state.store.listEvents({ limit: 100 });
  for (const args of [
    ["retry-task", "G1-1"],
    ["update-goal-base", "G1"],
    ["export-goal-branch", "G1"],
    ["publish-goal", "G1"],
    ["merge-goal", "G1"],
    ["close-goal-pr", "G1"],
    ["complete-goal", "G1"],
  ]) {
    const result = await cli(state, args);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^workflow-v1-removed\nnext: Use Workplace/);
    assert.deepEqual(result.questions, []);
    assert.equal(result.stdout, "");
  }
  assert.deepEqual(state.store.listEvents({ limit: 100 }), before);
});

test("show-execution escapes raw reviewer answers for the terminal", async () => {
  using state = orchestratorFixture("local-orchestrator-cli-");
  const { store } = state;
  const proposed = store.proposeGoal(goal, origin);
  const { goalId } = store.decide(proposed.id, {
    digest: proposed.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  assert.ok(goalId);
  const { id } = store.createExecution({
    actor: "Reviewer",
    mode: "approval",
    requestedBy: { kind: "host" },
    goalId,
  });
  const rawAnswer = "untrusted\u001b[31m\u009b\u202e";
  store.startExecution(id);
  const usage = {
    tokens: 501,
    usage: { input: 500, output: 1, cacheCreation: 0, cacheRead: 0 },
  };
  store.finishExecution(id, "failed", { rawAnswer, ...usage });
  const result = await cli(state, ["show-execution", id]);
  assert.equal(result.code, 0);
  const report = { ...usage, maxTokens: 500, overBudget: true };
  assert.partialDeepStrictEqual(JSON.parse(result.stdout), {
    result: { rawAnswer, ...report },
    tokenUsage: report,
  });
  const status = await cli(state, ["status"]);
  assert.partialDeepStrictEqual(JSON.parse(status.stdout), {
    recentExecutions: [{ id, ...report }],
  });
  for (const control of ["\u001b", "\u009b", "\u202e"])
    assert.equal(result.stdout.includes(control), false);
});

test("CLI shows retirement progress, rejects forged supersedes, and has no retirement commands", async () => {
  using state = orchestratorFixture("lo-cli-retirement-");
  const { store } = state;
  const draft = store.proposeGoal(goal, origin);
  const { goalId } = store.decide(draft.id, {
    digest: draft.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  const content = {
    goalId,
    title: "Task",
    description: "",
    acceptance: ["Pass"],
    actor: "Executor",
    profile: "base",
    paths: ["docs/a.md"],
    dependsOn: [],
    budgets: goal.scope.budgets,
  };
  const registered = store.proposeTask(content, origin);
  if (registered.status !== "registered")
    throw new Error("Expected Task registration");
  const { taskId } = registered;
  for (const command of ["withdraw-task", "supersede-task"]) {
    const refused = await cli(state, [command, taskId], { isTTY: true });
    assert.equal(refused.code, 2);
  }
  assert.equal(store.getTask(taskId)?.status, "registered");
  seedLegacyRetirement(store, taskId);
  const shown = await cli(state, ["show", goalId!]);
  assert.partialDeepStrictEqual(JSON.parse(shown.stdout), {
    progress: { total: 1, done: 0, retired: 1 },
  });

  const pending = store.proposeTask(
    { ...content, paths: ["outside.md"] },
    origin,
  );
  const forged = {
    ...store.getProposal(pending.id)!.content,
    supersedes: taskId,
  };
  const digest = contentDigest(forged);
  const db = new Database(state.filename);
  try {
    db.query(
      "UPDATE proposals SET content_json = ?, digest = ? WHERE id = ?",
    ).run(canonicalJson(forged), digest, pending.id);
  } finally {
    db.close();
  }
  const refused = await cli(state, ["approve", pending.id], {
    isTTY: true,
    answer: () => `approve ${digest.slice(0, 12)}`,
  });
  assert.equal(refused.code, 1);
  assert.deepEqual(refused.questions, []);
  assert.match(refused.stderr, /workflow-v1-removed/);
  assert.equal(store.getProposal(pending.id)?.status, "pending");
});

test("task-review rebuild parses and confirms the collision recovery revision", async () => {
  using state = orchestratorFixture("lo-cli-rebuild-");
  const { store } = state;
  store.configureNextTaskSource({ next: goalAcceptanceTask });
  store.configureWorkflow("v2");
  const proposal = store.proposeGoal(goal, { kind: "operator" });
  const { goalId } = store.decide(proposal.id, {
    decision: "approve",
    answerer: { kind: "human" },
    digest: proposal.digest,
  });
  const { id, ref } = store.listTasks(goalId!)[0]!;
  const held = store.transitionV2Task(id, store.v2Task(id)!.revision, {
    stage: "implement",
    baseMainCommit: "a".repeat(40),
    holdReason: "collision-limit",
    collisions: 3,
    reason: "collision-limit",
  })!;
  const phrase = `task-rebuild ${ref} ${held.revision}`;
  const result = await cli(state, ["task-review", ref, "rebuild"], {
    isTTY: true,
    answer: () => phrase,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.questions, [`Type "${phrase}" to confirm: `]);
  assert.partialDeepStrictEqual(store.v2Task(id), {
    holdReason: null,
    collisions: 3,
    journalAttempt: held.journalAttempt + 1,
  });
});

test("task-review parser rejects resume", async () => {
  using state = orchestratorFixture("lo-cli-task-review-resume-");
  const result = await cli(state, ["task-review", "G1-1", "resume"]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /task-review/);
  assert.deepEqual(result.questions, []);
});

for (const { label, fields, malformedDisplay, omitted } of [
  { label: "missing base", fields: { base: undefined } },
  { label: "numeric base", fields: { base: 7 }, omitted: true },
  { label: "missing head", fields: { head: undefined } },
  { label: "null head", fields: { head: null }, omitted: true },
  {
    label: "unreadable binding and evidence",
    fields: { configVersion: 7, inputPatch: undefined },
    malformedDisplay: true,
  },
  {
    label: "missing inputPatch",
    fields: { inputPatch: undefined },
    malformedDisplay: true,
  },
  {
    label: "numeric inputPatch",
    fields: { inputPatch: 7 },
    malformedDisplay: true,
  },
  {
    label: "numeric inputPatch even when inputs were omitted",
    fields: { inputPatch: 7, inputsOmitted: 1 },
    malformedDisplay: true,
  },
  {
    label: "non-string changed input",
    fields: { inputsChanged: ["docs/guide.md", 7] },
    malformedDisplay: true,
  },
  {
    label: "unreadable definition diff",
    fields: { definitionDiff: { before: "unreadable", after: null } },
    malformedDisplay: true,
  },
  { label: "stale configuration", fields: { configVersion: "f".repeat(64) } },
  { label: "valid evidence", fields: {} },
]) {
  test(`CLI confirms and audits Check hold actions with ${label}`, async () => {
    using f = orchestratorFixture("lo-cli-check-approval-");
    const { store, root } = f;
    const target = cliTarget(root);
    const env = configEnv(root);
    const { directory } = await resolveTarget(target, root, env);
    await prepareTargetDirectory(root, directory, env);
    const gitDir = join(directory, "repository.git");
    fixtureGit(
      root,
      "init",
      "--bare",
      "--template=",
      "--object-format=sha1",
      gitDir,
    );
    const tree = fixtureGit(gitDir, "mktree");
    const commit = fixtureGit(
      gitDir,
      "commit-tree",
      tree,
      "-m",
      "check fixture",
    );
    const configVersion = pinnedCheckConfiguration(
      { gitDir, readLocal: () => ({}) },
      commit,
    ).configVersion;
    store.configureNextTaskSource({ next: goalAcceptanceTask });
    store.configureWorkflow("v2");
    const brokenAnchor = "base" in fields || "head" in fields;
    const rejection = malformedDisplay
      ? "evidence-unreadable"
      : brokenAnchor
        ? "binding-unreadable"
        : "configVersion" in fields
          ? "stale-display"
          : null;

    for (const [action, code, rejected] of [
      ["withdraw", 0, false],
      ["resume", 0, false],
      ["approve-checks", rejection ? 1 : 0, Boolean(rejection)],
      ["reject-checks", brokenAnchor ? 1 : 0, false],
      ["approve", 1, false],
    ] as const) {
      const proposal = store.proposeGoal(
        { ...goal, title: `Check hold for ${action}` },
        { kind: "operator" },
      );
      const { goalId } = store.decide(proposal.id, {
        decision: "approve",
        answerer: { kind: "human" },
        digest: proposal.digest,
      });
      assert.ok(goalId);
      const { id, ref } = store.listTasks(goalId)[0]!;
      const held = store.transitionV2Task(id, store.v2Task(id)!.revision, {
        stage: "check",
        reason: "check-approval-required",
        holdReason: "check-approval-required",
        baseMainCommit: commit,
        candidateCommit: commit,
      })!;
      store.workflowWrite((db) => {
        const evidence = Object.assign(
          {
            base: commit,
            head: commit,
            configVersion,
            checkDefinitionVersion: "d".repeat(64),
            reviewRuleVersion: store.v2ReviewRulesVersion(goalId),
            inputPatchOmitted: omitted ?? false,
            definitionDiffOmitted: omitted ?? false,
            inputPatch: omitted ? null : "fixture diff",
            inputsChanged: ["docs/guide.md"],
            definitionDiff: null,
          },
          fields,
        );
        saveV2CheckEvidence(
          db,
          id,
          held.revision,
          "approval",
          Object.fromEntries(
            Object.entries(evidence).filter(([, value]) => value !== undefined),
          ),
        );
      });
      const previous = new Set(
        store.listEvents({ subjectId: id, limit: 30 }).map(({ id }) => id),
      );
      const phrase = `task-${action} ${ref} ${held.revision}`;
      const args =
        action === "resume"
          ? ["task-resume", ref]
          : ["task-review", ref, action];
      const result = await cli(f, args, {
        target,
        isTTY: true,
        answer: () => phrase,
      });
      assert.equal(result.code, code, `${action}: ${result.stderr}`);
      assert.deepEqual(result.questions, [`Type "${phrase}" to confirm: `]);
      if (code) assert.match(result.stderr, /invalid-transition/);
      if (code && !rejected)
        assert.doesNotMatch(result.stderr, /invalid-transition:/);
      if (malformedDisplay) {
        assert.match(result.stdout, /Check approval evidence is unreadable/);
        assert.match(result.stdout, /unreadableEvidence/);
        assert.ok(result.stdout.includes(commit));
      }
      if (omitted) {
        assert.match(
          result.stdout,
          /grading input diff exceeds the display limit/,
        );
        assert.match(
          result.stdout,
          /Check definition diff exceeds the display limit/,
        );
        assert.doesNotMatch(result.stdout, /git diff /);
      }
      const audit = store
        .listEvents({ subjectId: id, limit: 30 })
        .filter(
          ({ id, kind }) =>
            !previous.has(id) &&
            [
              "task.operator-action",
              "task.stage-changed",
              "task.hold-command-rejected",
            ].includes(kind),
        )
        .reverse();
      assert.deepEqual(
        audit.map(({ kind }) => kind),
        code === 0
          ? ["task.operator-action", "task.stage-changed"]
          : rejected
            ? ["task.hold-command-rejected"]
            : [],
        action,
      );
      if (code === 0) {
        assert.partialDeepStrictEqual(audit[0]?.data, {
          action,
          origin: "cli",
          revision: held.revision,
        });
        assert.partialDeepStrictEqual(audit[1]?.data, {
          revision: held.revision + 1,
        });
      } else if (rejected) {
        assert.equal(
          result.stderr.trimEnd().split("\n").at(-1),
          `invalid-transition: ${rejection}`,
        );
        assert.partialDeepStrictEqual(audit[0]?.data, {
          revision: held.revision,
          request: { actor: "operator", origin: "cli", route: action },
          reason: rejection,
        });
      }
    }
  });
}

test("Task merge authorization requires a terminal", async () => {
  using fixture = orchestratorFixture("lo-cli-task-merge-");
  for (const args of [
    ["task-merge", "G1-1", "squash"],
    ["task-review", "G1-1", "approve", "--merge", "merge"],
  ]) {
    const result = await cli(fixture, args);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /requires a terminal/);
    assert.deepEqual(result.questions, []);
  }
  const result = await cli(fixture, ["task-merge", "G1-1", "rebase"], {
    isTTY: true,
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /merge-method-unsupported/);
  assert.deepEqual(result.questions, []);
});

test("v2 Goal auto-merge requires a terminal and a revision-bound phrase", async () => {
  using fixture = orchestratorFixture("lo-cli-v2-goal-auto-merge-");
  const { store } = fixture;
  store.configureWorkflow("v2");
  const proposal = store.proposeGoal(goal, { kind: "operator" });
  const { goalId } = store.decide(proposal.id, {
    decision: "approve",
    answerer: { kind: "human" },
    digest: proposal.digest,
  });
  assert.ok(goalId);
  const { ref } = store.getGoal(goalId)!;
  const args = ["set-auto-merge", ref, "squash"];
  const nonTty = await cli(fixture, args);
  assert.match(nonTty.stderr, /requires a terminal/);
  const wrong = await cli(fixture, args, {
    isTTY: true,
    answer: () => `set-auto-merge ${ref} squash`,
  });
  assert.equal(wrong.code, 1);
  assert.equal(store.goalAutoMerge(goalId).method, "off");
  const accepted = await cli(fixture, args, {
    isTTY: true,
    answer: () => `set-auto-merge ${ref} 0 squash`,
  });
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.equal(store.goalAutoMerge(goalId).method, "squash");
  const invalid = await cli(fixture, ["set-auto-merge", "G999", "rebase"]);
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /^Usage:/);
  assert.deepEqual(invalid.questions, []);
});
