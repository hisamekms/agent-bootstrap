import { seedLegacyRetirement } from "./local-orchestrator-fixture.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import {
  canonicalJson,
  contentDigest,
  goalBranch,
  type IntegrationContent,
  validateTaskContent,
} from "../src/local-orchestrator/model.ts";
import {
  operatorGoal,
  operatorProblems,
  operatorTask,
  readOperatorTask,
} from "../src/local-orchestrator/operator-read.ts";

import {
  answerFromPanel,
  answerManyFromPanel,
  parsePanelAnswer,
} from "../src/local-orchestrator/proposal-answer.ts";
import {
  type Answerer,
  type OrchestratorStore,
} from "../src/local-orchestrator/store.ts";
import { integrateApprovedProposal } from "../src/local-orchestrator/tasks.ts";

import {
  openTestStore,
  orchestratorFixture,
} from "./local-orchestrator-fixture.ts";

const host = { kind: "host" } as const;
const operator = { kind: "operator" } as const;
const human = { kind: "human", channel: "operator-ui" } as const;
const delegate = {
  kind: "human",
  delegate: {
    agent: "claude-code",
    session: "fixture",
    authorization: "fixture",
  },
} as const;
const budgets = { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 };
const goalContent = {
  title: "Goal",
  description: "",
  acceptance: ["Pass"],
  scope: {
    paths: ["src/"],
    profiles: ["base"],
    actors: ["Executor"],
    maxTasks: 3,
    budgets,
  },
};
const taskContent = {
  title: "Task",
  description: "",
  acceptance: ["Pass"],
  actor: "Executor",
  profile: "base",
  paths: ["src/a.ts"],
  dependsOn: [],
  budgets,
};

const base = "a".repeat(40);
type Store = OrchestratorStore;
type Proposal = { id: string; digest: string };
type Database = {
  exec(sql: string): void;
  query(sql: string): {
    all(): unknown[];
    get(...parameters: string[]): unknown;
    run(...parameters: string[]): void;
  };
  [Symbol.dispose](): void;
};
const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (filename: string) => Database;
};

function approve(store: Store, row: Proposal, answerer: Answerer = human) {
  return store.decide(row.id, {
    digest: row.digest,
    decision: "approve",
    answerer,
  });
}

function goal(store: Store) {
  return approve(store, store.proposeGoal(goalContent, operator)).goalId!;
}

function register(store: Store, goalId: string, overrides: object = {}) {
  const result = store.proposeTask(
    { ...taskContent, goalId, ...overrides },
    host,
  );
  if (result.status === "registered") return result.taskId;
  return approve(store, result).taskId!;
}

function integrateProposal(
  store: Store,
  taskId: string,
  changedPaths = ["src/a.ts"],
  evidence: Pick<IntegrationContent, "verified" | "symlinks"> = {
    verified: true,
    symlinks: [],
  },
) {
  const { goalId } = store.getTask(taskId)!;
  assert.ok(store.claimTask(taskId));
  const execution = store.createExecution({
    taskId,
    actor: "Reviewer",
    mode: "review",
    requestedBy: host,
  });
  store.startExecution(execution.id);
  const pin = {
    base: store.goalIntegrationHead(goalId) ?? base,
    candidate: "b" + randomUUID().replaceAll("-", "") + "0000000",
    digest: "c".repeat(64),
  };
  store.finishExecution(execution.id, "succeeded", { review: "pass", pin });
  return store.proposeIntegration(
    {
      taskId,
      goalId,
      branch: goalBranch(goalId),
      ...pin,
      changedPaths,
      ...evidence,
      review: { result: "pass" },
    },
    execution.id,
  );
}

function finishIntegration(store: Store, proposal: Proposal) {
  const { approvalId } = store.approvedIntegration(proposal.id);
  store.beginIntegration(proposal.id, proposal.digest, approvalId);
  store.assertIntegrationAuthorization(proposal.id, approvalId);
  store.finishIntegration(proposal.id, "completed", "fixture");
}

test("supersedes is optional canonical content, and ordinary proposals and answers reject it", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const goalId = goal(store);
  const ordinary = { ...taskContent, goalId };
  const existing = register(store, goalId);
  const extra = { ...ordinary, supersedes: existing };
  assert.equal(
    canonicalJson(validateTaskContent(ordinary)),
    canonicalJson(ordinary),
  );
  assert.equal(
    contentDigest(validateTaskContent(ordinary)),
    contentDigest(ordinary),
  );
  assert.deepEqual(validateTaskContent(extra), extra);
  assert.notEqual(contentDigest(extra), contentDigest(ordinary));
  for (const origin of [
    operator,
    host,
    ...(
      ["Planner", "Concierge", "Executor", "Reviewer", "Researcher"] as const
    ).map((actor) => ({ kind: "actor", actor }) as const),
  ]) {
    assert.throws(() => store.proposeTask(extra, origin), {
      code: "task-constraints",
    });
  }
  store.setGoalPolicy(goalId, "task-registration", "agent", "operator-ui");
  const pending = store.proposeTask(ordinary, operator);
  assert.equal(pending.status, "pending");
  using db = new Database(state.filename);
  db.query(
    "UPDATE proposals SET content_json = ?, digest = ? WHERE id = ?",
  ).run(canonicalJson(extra), contentDigest(extra), pending.id);
  assert.throws(
    () => approve(store, { id: pending.id, digest: contentDigest(extra) }),
    { code: "task-constraints" },
  );
  const answer = parsePanelAnswer({
    id: pending.id,
    digest: contentDigest(extra),
    decision: "approve",
    takeover: true,
  });
  assert.deepEqual(await answerFromPanel(store, state.root, answer), {
    id: pending.id,
    error: { code: "task-constraints" },
  });
  store.setGoalPolicy(goalId, "task-registration", "human", "operator-ui");
  assert.deepEqual(
    await answerManyFromPanel(store, state.root, {
      answers: [
        { id: pending.id, digest: contentDigest(extra), decision: "approve" },
      ],
    }),
    [{ id: pending.id, error: { code: "task-constraints" } }],
  );
  assert.equal(store.getProposal(pending.id)?.status, "pending");
  assert.equal(store.listTasks(goalId).length, 1);
});

test("Workplace reads v1 replacement and withdrawal history in a v2 store", async () => {
  using state = orchestratorFixture("lo-supersede-history-");
  const { store } = state;
  const goalId = goal(store);
  const original = register(store, goalId);
  const replacement = register(store, goalId);
  const withdrawn = register(store, goalId);
  seedLegacyRetirement(store, original, replacement);
  seedLegacyRetirement(store, withdrawn);
  const history = store.listEvents({ limit: 100 });
  store.enableV2Runtime();

  const goalDetail = operatorGoal(store, goalId);
  assert.equal(goalDetail?.turn.reason.kind, "v1-history");
  assert.partialDeepStrictEqual(goalDetail?.progress, {
    total: 3,
    done: 0,
    retired: 2,
  });
  const first = await readOperatorTask(store, state.root, original);
  const second = await readOperatorTask(store, state.root, replacement);
  const last = await readOperatorTask(store, state.root, withdrawn);
  assert.deepEqual(first?.retired, {
    kind: "superseded",
    replacement: { id: replacement, ref: "G1-2" },
  });
  assert.deepEqual(second?.supersedes, { id: original, ref: "G1-1" });
  assert.deepEqual(last?.retired, { kind: "withdrawn" });
  assert.ok(
    first?.timeline.attempts.some(({ events }) =>
      events.some(({ text }) => text.includes("置き換え")),
    ),
  );
  assert.equal(operatorProblems(store, true).length, 0);
  assert.deepEqual(store.listEvents({ limit: 100 }), history);
});

test("v15 rebuilds Task retirements from events when reopening v14", async () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const id = goal(store);
  const old = register(store, id);
  const other = register(store, id);
  const replacement = register(store, id);
  const replacementRef = store.getTask(replacement)!.ref;
  seedLegacyRetirement(store, old, replacement);
  seedLegacyRetirement(store, other);
  store.close();
  const supersessions = "SELECT * FROM task_supersessions";
  const withdrawals = "SELECT * FROM task_withdrawals";
  const original = (() => {
    using db = new Database(state.filename);
    const rows = [db.query(supersessions).all(), db.query(withdrawals).all()];
    db.exec(
      "DROP TABLE task_supersessions; DROP TABLE task_withdrawals; PRAGMA user_version=14",
    );
    return rows;
  })();
  using reopened = openTestStore(state.filename);
  using db = new Database(state.filename);
  assert.deepEqual(
    [db.query(supersessions).all(), db.query(withdrawals).all()],
    original,
  );
  assert.deepEqual(db.query("PRAGMA user_version").get(), { user_version: 28 });
  assert.deepEqual(db.query("PRAGMA foreign_key_check").all(), []);
  assert.deepEqual(reopened.store.taskDependency(id, old), {
    ref: replacementRef,
    status: "registered",
  });
});

const legacyAnswerers = [
  ["agent", { kind: "agent", executionId: randomUUID(), model: "fixture" }],
  ["delegate", delegate],
] as const;

async function legacyOutOfScopeFailure(
  state: ReturnType<typeof orchestratorFixture>,
  answerer: (typeof legacyAnswerers)[number][1],
) {
  const { store } = state;
  const id = goal(store);
  const pending = store.proposeTask(
    { ...taskContent, paths: ["package.json"], goalId: id },
    operator,
  );
  assert.throws(() => approve(store, pending, delegate), {
    code: "approval-forbidden",
  });
  const outsideTask = approve(store, pending).taskId!;
  const proposal = integrateProposal(store, outsideTask, ["package.json"]);
  approve(store, proposal);

  // Simulate a legacy row whose recorded identity disagrees with its answerer.
  {
    using db = new Database(state.filename);
    db.query(
      "UPDATE approvals SET answerer_kind = ?, answerer_json = ?, policy = ? WHERE proposal_id = ?",
    ).run(
      answerer.kind === "agent" ? "human" : "agent",
      canonicalJson(answerer),
      "agent",
      proposal.id,
    );
  }
  assert.throws(() => store.approvedIntegration(proposal.id), {
    code: "approval-forbidden",
  });
  assert.equal(store.nextApprovedIntegration(), proposal.id);
  // The refused approval is rejected, so the Task fails and the operator can
  // retry, supersede or withdraw it instead of leaving it stuck.
  await integrateApprovedProposal(store, state.root, proposal.id, true, () => {
    assert.fail("Refused approval reached integration");
  });
  assert.equal(store.getTask(outsideTask)?.status, "failed");
  assert.equal(
    operatorTask(store, outsideTask)?.failure?.code,
    "approval-forbidden",
  );
  assert.equal(store.getProposal(proposal.id)?.status, "approved");
  assert.equal(store.nextApprovedIntegration(), undefined);
  return { id, outsideTask, proposal };
}

for (const [label, answerer] of legacyAnswerers)
  test(`an out-of-Goal integration with mismatched ${label} identity fails as approval-forbidden`, async () => {
    using state = orchestratorFixture("lo-supersede-");
    await legacyOutOfScopeFailure(state, answerer);
  });

test("specific integration invariants still require a human answer outside the Goal", () => {
  using state = orchestratorFixture("lo-supersede-");
  const { store } = state;
  const goalId = goal(store);
  const path = "package.json";
  const proposal = (verified: boolean, symlinks: string[]) =>
    integrateProposal(
      store,
      register(store, goalId, { paths: [path] }),
      [path],
      { verified, symlinks },
    );
  const unverified = proposal(false, [path]);
  const symlink = proposal(true, [path]);
  const missingEvidence = proposal(true, []);
  using db = new Database(state.filename);
  db.query("DELETE FROM integration_policy_facts WHERE proposal_id = ?").run(
    missingEvidence.id,
  );
  for (const [proposal, invariant] of [
    [unverified, "integration-verification"],
    [symlink, "integration-symlinks"],
    [missingEvidence, "integration-symlink-evidence"],
  ] as const) {
    assert.partialDeepStrictEqual(store.getProposalDetails(proposal.id), {
      invariant,
      humanAnswerRequired: true,
    });
    assert.throws(() => store.getProposalForAgentApproval(proposal.id), {
      code: "approval-forbidden",
    });
  }
});

test("out-of-Goal protected paths retain the direct-human route when reopened", () => {
  using state = orchestratorFixture("lo-protected-integration-");
  const { store } = state;
  const goalId = goal(store);
  store.setGoalPolicy(goalId, "integration", "agent", "operator-ui");
  store.configureIntegrationProtectedPaths(() => ["package.json"]);
  const taskId = register(store, goalId, { paths: ["package.json"] });
  const proposal = integrateProposal(store, taskId, ["package.json"]);
  using reopened = openTestStore(state.filename);
  assert.partialDeepStrictEqual(
    reopened.store.getProposalDetails(proposal.id),
    {
      policy: "human",
      invariant: "integration-protected-paths",
    },
  );
  assert.throws(() => approve(reopened.store, proposal, delegate), {
    code: "approval-forbidden",
  });
  approve(reopened.store, proposal);
});

test("host-check pass requires an independent integration decision unless the operator explicitly combines it", () => {
  for (const { combined, changedPath, approved } of [
    { combined: false, changedPath: "src/a.ts", approved: false },
    { combined: true, changedPath: "src/a.ts", approved: true },
    { combined: true, changedPath: "package.json", approved: false },
  ]) {
    using state = orchestratorFixture("lo-supersede-");
    const { store } = state;
    const goalId = goal(store);
    store.setGoalPolicy(goalId, "integration", "agent", "operator-ui");
    const taskId = register(store, goalId, { paths: [changedPath] });
    assert.ok(store.claimTask(taskId));
    const pin = { base, candidate: "b".repeat(40), digest: "c".repeat(64) };
    for (const mode of ["verification", "review"] as const) {
      const { id } = store.createExecution({
        taskId,
        actor: "Reviewer",
        mode,
        requestedBy: host,
      });
      store.startExecution(id);
      store.finishExecution(id, "succeeded", {
        pin,
        ...(mode === "review" && { review: "pass" }),
      });
    }
    const executionId = store
      .recentTaskExecutions(taskId)
      .find(({ mode }) => mode === "review")!.id;
    const hostCheck = {
      digest: "d".repeat(64),
      protectedPaths: changedPath === "package.json" ? [changedPath] : [],
      checks: [
        {
          name: "fixture",
          declarationDigest: "e".repeat(64),
          matchedPaths: [changedPath],
          argv: ["/fixture"],
          envNames: [],
          keychainServices: [],
          vmCount: 0,
        },
      ],
    };
    const hostProposalId = store.proposeHostCheck(
      {
        taskId,
        goalId,
        branch: goalBranch(goalId),
        ...pin,
        changedPaths: [changedPath],
        verified: true,
        symlinks: [],
        review: { result: "pass" },
        hostCheck,
      },
      executionId,
    );
    const { digest } = store.getProposal(hostProposalId)!;
    store.decide(hostProposalId, {
      digest,
      approvalDigest: hostCheck.digest,
      acknowledgeExposure: true,
      decision: "approve",
      answerer: human,
      ...(combined && {
        integrateOnPass: { acknowledgeProtected: hostCheck.protectedPaths },
      }),
    });
    store.beginHostCheck(hostProposalId, 0, null);
    assert.equal(
      store.recordHostCheck(
        hostProposalId,
        {
          exitStatus: 0,
          timedOut: false,
          durationMs: 1,
          stdoutDigest: "0".repeat(64),
          stderrDigest: "0".repeat(64),
          tail: "",
        },
        false,
      ),
      false,
    );
    store.finishHostChecks(hostProposalId);
    const integration = store
      .listProposals()
      .find(({ kind }) => kind === "integration")!;
    const details = store.getProposalDetails(integration.id);
    assert.equal(details?.status, approved ? "approved" : "pending");
    assert.deepEqual(
      store.combinedHostCheckProtectedPaths(integration.id),
      combined ? hostCheck.protectedPaths : undefined,
    );
    if (changedPath === "package.json") {
      assert.partialDeepStrictEqual(details, {
        policy: "human",
        source: "invariant",
        invariant: "integration-protected-paths",
        humanAnswerRequired: true,
      });
      assert.throws(() => store.getProposalForAgentApproval(integration.id), {
        code: "approval-forbidden",
      });
      assert.throws(() => approve(store, integration, delegate), {
        code: "approval-forbidden",
      });
    }
    if (!approved) {
      store.decide(integration.id, {
        digest: integration.digest,
        decision: "approve",
        answerer: human,
        ...(details?.policy === "agent" && { takeover: true }),
      });
    }
    finishIntegration(store, integration);
  }
});
