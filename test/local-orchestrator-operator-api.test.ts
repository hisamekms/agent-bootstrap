import type { MemorySearchResult } from "../src/local-orchestrator/memory.ts";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  Stats,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, Server } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { createCredentialScanner } from "../src/local-orchestrator/credential-scan.ts";
import { goalAcceptanceTask } from "../src/local-orchestrator/next-task.ts";
import {
  conciergeTerminalSize,
  createConciergeTerminalHub,
} from "../src/local-orchestrator/concierge-terminal.ts";
import type { TerminalExit } from "../src/sandbox-runtime.ts";
import {
  dispatchPolicy,
  hostCheckRequestDisplay,
  listenOperatorApi,
  operatorAction,
  readOperatorGoal,
  readOperatorGoalList,
  screenOperatorReadReply,
  taskHostCheckAction,
  type TaskSupersedePreview,
} from "../src/local-orchestrator/operator-api.ts";
import {
  saveV2HostCheckRequest,
  type V2HostCheckRequest,
} from "../src/local-orchestrator/v2-host-check-store.ts";
import { transitionV2Task } from "../src/local-orchestrator/workflow-store.ts";
import { goalHumanReviewReader } from "../src/local-orchestrator/human-review-paths.ts";
import { projectInbox } from "../src/local-orchestrator/inbox.ts";
import { classify } from "../src/operator-ui/push/notifier.ts";
import { goalBranch } from "../src/local-orchestrator/model.ts";
import { OrchestratorStoreError } from "../src/local-orchestrator/store.ts";
import {
  operatorGoal,
  operatorGoalList,
  operatorInbox,
  operatorProposal,
  operatorProblems,
  operatorStatus,
  operatorTask,
  operatorTaskList,
  readOperatorProblems,
  readOperatorTask,
} from "../src/local-orchestrator/operator-read.ts";
import {
  answerFromPanel,
  answerManyFromPanel,
  parsePanelAnswer,
} from "../src/local-orchestrator/proposal-answer.ts";
import {
  openTestStore,
  orchestratorFixture,
  seedLegacyTaskText,
} from "./local-orchestrator-fixture.ts";
import { fixtureGit, initConfigRepo } from "./config-fixture.ts";
import { PublishError } from "../src/publish/port.ts";
import { remoteGoalBranch } from "../src/publish/journal.ts";

const goal = {
  title: "A Goal",
  description: "",
  acceptance: ["Pass"],
  scope: {
    paths: ["src/"],
    profiles: ["base"],
    actors: ["Executor"],
    maxTasks: 4,
    budgets: { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 },
  },
};

test("operator host Check answers require the current revision, digest, and exposure acknowledgement", async () => {
  const taskId = "task-1";
  const revision = 4;
  const approvalDigest = "a".repeat(64);
  const request: V2HostCheckRequest & { revision: number } = {
    type: "host-check",
    revision,
    attempt: 1,
    binding: {
      base: "a".repeat(40),
      head: "b".repeat(40),
      checkDefinitionVersion: "checks",
      reviewRuleVersion: "rules",
    },
    pin: { digest: approvalDigest, protectedPaths: [], checks: [] },
    exposure: "Runs on the host",
  };
  const store: Parameters<typeof taskHostCheckAction>[0] = {
    v2Task: () => null,
    v2HostCheckRequest(id) {
      assert.equal(id, taskId);
      return request;
    },
    answerV2HostCheck: () => assert.fail("The answer must not be written"),
  };
  const params = {
    taskId,
    revision,
    decision: "approve",
    approvalDigest,
    acknowledgeExposure: true,
  };
  const check = async (values: object, code: string) =>
    assert.deepEqual(
      await taskHostCheckAction(
        store,
        { ...params, ...values },
        {
          refreshV2HostCheckRequest: async () =>
            assert.fail("Unexpected refresh"),
        },
      ),
      { error: { code } },
    );
  await check({ acknowledgeExposure: false }, "invalid-params");
  await check({ origin: "delegated" }, "invalid-params");
  await check({ revision: revision - 1 }, "stale-task-stage");
  await check({ approvalDigest: "b".repeat(64) }, "stale-digest");
  assert.deepEqual(
    await taskHostCheckAction(
      {
        ...store,
        v2HostCheckRequest: () => ({
          ...request,
          previousPinUnavailable: true,
        }),
      },
      params,
      {
        refreshV2HostCheckRequest: async () =>
          assert.fail("Unexpected refresh"),
      },
    ),
    { error: { code: "approval-inputs-unavailable" } },
  );
  assert.deepEqual(
    await taskHostCheckAction(store, params, {
      refreshV2HostCheckRequest: async () => ({
        ...request,
        pin: { ...request.pin, digest: "b".repeat(64) },
      }),
    }),
    { error: { code: "stale-digest" } },
  );
});

test("operator Task details bound and screen host Check carry-over evidence and allow rejection", async () => {
  using fixture = orchestratorFixture("lo-op-host-check-");
  const { store } = fixture;
  store.configureWorkflow("v2");
  store.configureNextTaskSource({ next: goalAcceptanceTask });
  const proposal = store.proposeGoal(goal, { kind: "operator" });
  const { goalId } = store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  assert.ok(goalId);
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const digest = "c".repeat(64);
  const next = store.nextStartableV2Task()!;
  const { taskId } = next;
  const task = store.transitionV2Task(taskId, next.revision, {
    stage: "check",
    reason: "fixture-candidate",
    baseMainCommit: base,
    candidateCommit: head,
    candidateDigest: digest,
  });
  assert.ok(task);
  const pathList = [
    "bun.lock",
    ...Array.from(
      { length: 6 },
      (_, index) => `src/${index}-${"a".repeat(3500)}.ts`,
    ),
  ];
  const since = {
    changedPaths: pathList,
    proposalId: "previous-check",
    declarationChanged: false,
    executableChanged: true,
    keychainChanged: false,
    environmentChanged: true,
    protectedPathsChanged: false,
  };
  const request: V2HostCheckRequest = {
    type: "host-check",
    attempt: task.journalAttempt,
    binding: {
      base,
      head,
      checkDefinitionVersion: digest,
      reviewRuleVersion: store.v2ReviewRulesVersion(goalId),
    },
    pin: {
      digest,
      protectedPaths: [],
      carryOverDiff: { changedPaths: pathList },
      checks: [
        {
          name: "host",
          declarationDigest: digest,
          argv: ["/bin/true"],
          envNames: [],
          keychainServices: [],
          vmCount: 0,
          timeoutMs: 1000,
          matchedPaths: [],
          carryOver: {
            pathsDigest: digest,
            executableSha256: digest,
            executablePath: "/private/fixture",
            since,
          },
        },
      ],
    },
    exposure: "Host access",
  };
  store.workflowWrite((db, audit) => {
    saveV2HostCheckRequest(db, audit, task, request);
    transitionV2Task(db, audit, taskId, task.revision, {
      stage: "check",
      reason: "host-check-required",
      holdReason: "host-check-required",
    });
  });
  const stored = store.v2HostCheckRequest(taskId);
  assert.ok(stored);
  const display = await hostCheckRequestDisplay(stored);
  const preview = { changedPaths: pathList.slice(0, 5), truncated: true };
  assert.deepEqual(display.carryOverDiff, preview);
  assert.deepEqual(display.checks[0]?.carryOver, {
    since: { ...since, ...preview },
  });
  await assert.rejects(
    hostCheckRequestDisplay(stored, async (...sources) => {
      if (sources.includes(pathList.at(-1)!))
        throw new Error("credential-leak");
    }),
    /credential-leak/,
  );
  const rejected = await taskHostCheckAction(
    store,
    {
      taskId,
      revision: display.revision,
      decision: "reject",
      approvalDigest: digest,
      acknowledgeExposure: false,
    },
    { refreshV2HostCheckRequest: async () => request },
  );
  assert.deepEqual(rejected, { result: store.v2Task(taskId) });
  assert.equal(store.v2Task(taskId)?.stage, "implement");
});

test("operator closed-PR discard requires a publisher observation on confirmation", async () => {
  using state = orchestratorFixture("lo-op-discard-pr-");
  const { store, root } = state;
  const proposal = store.proposeGoal(goal, { kind: "operator" });
  const { goalId } = store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  const { id, ref } = store.getGoal(goalId!)!;
  const observation = {
    number: 12,
    state: "closed",
    head: "a".repeat(40),
  } as const;
  store.recordGoalPublish(id, "publish.pr-closed", {
    destination: {
      repository: "fixture/project",
      remote: "origin",
      base: "main",
      branch: remoteGoalBranch({ id, ref }),
    },
    phase: "complete",
    head: observation.head,
    pr: {
      ...observation,
      url: "https://github.com/fixture/project/pull/12",
      autoMerge: "off",
    },
  });
  const params = {
    id,
    confirm: ref,
    expectedHead: null,
    expectedClosedPrNumber: 12,
  };
  const unavailable = { error: { code: "goal-pr-state-unavailable" } };
  const discard = (destination?: Parameters<typeof operatorAction>[4]) =>
    operatorAction(store, root, "goal.discard", params, destination);
  assert.deepEqual(await discard(), unavailable);
  const publish = async () => assert.fail("unexpected publish");
  assert.deepEqual(
    await discard({ target: root, publisher: { publish } }),
    unavailable,
  );
  let observationFailure: "offline" | "audit" | undefined = "offline";
  let observations = 0;
  const target = {
    target: root,
    publisher: {
      publish,
      async withClosedPrObservation<T>(
        this: { publish: typeof publish },
        goalId: string,
        number: number,
        apply: (observed: typeof observation) => Promise<T>,
      ): Promise<T> {
        assert.equal(this.publish, publish);
        assert.equal(goalId, id);
        assert.equal(number, observation.number);
        observations++;
        if (observationFailure === "audit")
          throw new PublishError("publish-audit-failed");
        if (observationFailure === "offline")
          throw new OrchestratorStoreError("goal-pr-state-unavailable");
        return apply(observation);
      },
    },
  };
  assert.deepEqual(await discard(target), unavailable);
  assert.equal(store.getGoal(id)?.status, "active");
  observationFailure = "audit";
  assert.deepEqual(await discard(target), {
    error: { code: "publish-audit-failed" },
  });
  observationFailure = undefined;
  assert.deepEqual(await discard(target), {
    result: { id, ref, status: "cancelled" },
  });
  assert.equal(observations, 3);
});

test("operator no-PR discard validates confirmation and preserves the target branch", async () => {
  using state = orchestratorFixture("lo-op-discard-");
  const { store, root } = state;
  const register = () => {
    const proposal = store.proposeGoal(goal, { kind: "operator" });
    const { goalId } = store.decide(proposal.id, {
      digest: proposal.digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
    return store.getGoal(goalId!)!;
  };
  const { id, ref } = register();
  const target = initConfigRepo(join(root, "target"));
  const main = fixtureGit(target, "rev-parse", "main");
  const branch = goalBranch(id);
  fixtureGit(target, "checkout", "-b", branch);
  fixtureGit(target, "commit", "--allow-empty", "-m", "exported work");
  const head = fixtureGit(target, "rev-parse", branch);
  fixtureGit(target, "checkout", "main");
  const privateGit = join(root, "repository.git");
  fixtureGit(root, "clone", "--bare", "--template=", target, privateGit);
  fixtureGit(privateGit, "config", "--remove-section", "remote.origin");

  const detail = (id: string) => readOperatorGoal(store, root, id);
  const summary = async (id: string) =>
    (await readOperatorGoalList(store, root)).find((row) => row.id === id)!;
  const checkEligibility = async (
    id: string,
    detailEligible: boolean,
    listEligible = detailEligible,
  ) => {
    const goalDetail = await detail(id);
    assert.ok(goalDetail);
    if (detailEligible)
      assert.deepEqual(goalDetail.discardBinding, { withoutPr: true });
    else assert.equal("discardBinding" in goalDetail, false);
    for (const [row, expected] of [
      [goalDetail, detailEligible],
      [await summary(id), listEligible],
    ] as const) {
      assert.ok(row);
      assert.equal("discardWithoutPr" in row, expected);
      if (expected) assert.equal(row.discardWithoutPr, true);
    }
  };
  const discard = (params: object) =>
    operatorAction(store, root, "goal.discard", {
      id,
      confirm: ref,
      expectedHead: head,
      ...params,
    });
  store.recordGoalCommit(id, main, "base");
  const host = { kind: "host" } as const;
  const registered = store.proposeTask(
    {
      title: "Registered Task",
      goalId: id,
      description: "",
      acceptance: ["Pass"],
      actor: "Executor",
      profile: "base",
      paths: ["src/a.ts"],
      budgets: goal.scope.budgets,
      dependsOn: [],
    },
    host,
  );
  assert.equal(registered.status, "registered");
  const { taskId } = registered;
  assert.equal((await summary(id)).status, "active");
  await checkEligibility(id, true, false);

  assert.ok(store.claimTask(taskId));
  const review = store.createExecution({
    taskId,
    actor: "Reviewer",
    mode: "review",
    requestedBy: host,
  }).id;
  store.startExecution(review);
  const pin = { base: main, candidate: head, digest: "c".repeat(64) };
  store.finishExecution(review, "succeeded", { review: "pass", pin });
  const integration = store.proposeIntegration(
    {
      taskId,
      goalId: id,
      branch,
      ...pin,
      changedPaths: ["src/a.ts"],
      review: { result: "pass" },
    },
    review,
  );
  store.decide(integration.id, {
    digest: integration.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  const { approvalId } = store.approvedIntegration(integration.id);
  store.beginIntegration(integration.id, integration.digest, approvalId);
  store.finishIntegration(integration.id, "completed", "ok");
  store.auditGoalExport(id, branch, null, head, true);
  assert.deepEqual((await summary(id)).turn, {
    owner: "done",
    reason: { kind: "exported", branch },
  });
  await checkEligibility(id, true);
  assert.deepEqual(await discard({}), {
    error: { code: "invalid-params" },
  });
  assert.equal(store.getGoal(id)?.status, "active");
  for (const expectedClosedPrNumber of [0, -1, 1.5, "1", undefined]) {
    assert.deepEqual(await discard({ expectedClosedPrNumber }), {
      error: { code: "invalid-params" },
    });
  }
  for (const withoutPr of [false, null, 1, "true", undefined]) {
    assert.deepEqual(await discard({ withoutPr }), {
      error: { code: "invalid-params" },
    });
  }
  assert.deepEqual(
    await discard({ withoutPr: true, expectedClosedPrNumber: 1 }),
    { error: { code: "invalid-params" } },
  );
  assert.deepEqual(await discard({ withoutPr: true, confirm: id }), {
    error: { code: "confirmation-mismatch" },
  });
  assert.deepEqual(await discard({ withoutPr: true, expectedHead: main }), {
    error: { code: "stale-base" },
  });

  const publishGoal = register();
  const { id: published, ref: publishedRef } = publishGoal;
  const failed = store.proposeTask(
    { ...store.getTask(taskId)!.content, goalId: published },
    host,
  );
  assert.equal(failed.status, "registered");
  assert.ok(store.claimTask(failed.taskId));
  store.failTask(failed.taskId, "no-changes");
  const problem = async () => {
    const row = (await readOperatorProblems(store, root)).find(
      ({ taskId }) => taskId === failed.taskId,
    );
    assert.ok(row);
    return row;
  };
  assert.equal((await problem()).goalDiscardable, true);
  store.recordGoalPublish(published, "publish.authorized", null);
  await checkEligibility(published, false);
  assert.equal("goalDiscardable" in (await problem()), false);
  store.recordGoalPublish(published, "publish.pr-opened", {
    destination: {
      remote: "origin",
      repository: "example/project",
      branch: remoteGoalBranch(publishGoal),
      base: "main",
    },
    head,
    phase: "complete",
    pr: {
      number: 1,
      url: "https://github.com/example/project/pull/1",
      state: "open",
      head,
      autoMerge: "off",
    },
  });
  await checkEligibility(published, false);
  assert.equal("goalDiscardable" in (await problem()), false);
  assert.deepEqual(
    await discard({ id: published, confirm: publishedRef, withoutPr: true }),
    { error: { code: "stale-confirmation" } },
  );
  const open = store.goalPublishRecord(published)!;
  store.recordGoalPublish(published, "publish.pr-closed", {
    ...open,
    pr: { ...open.pr!, state: "closed" },
  });
  const closed = await detail(published);
  assert.deepEqual(closed?.discardBinding, { expectedClosedPrNumber: 1 });
  assert.equal(closed?.discardWithoutPr, undefined);
  assert.equal((await problem()).goalDiscardable, true);
  assert.partialDeepStrictEqual(closed?.nextAction, {
    kind: "pr-closed",
    discard: true,
  });

  const busy = register();
  assert.ok(store.enqueueGoalDecomposition(busy.id));
  await checkEligibility(busy.id, false);
  assert.deepEqual(await discard({ withoutPr: true }), {
    result: { id, ref, status: "cancelled" },
  });
  assert.equal(fixtureGit(privateGit, "branch", "--list", branch), "");
  assert.equal(fixtureGit(target, "rev-parse", branch), head);
  assert.equal(fixtureGit(target, "rev-parse", "main"), main);
  await checkEligibility(id, false);

  const unreadable = register();
  await checkEligibility(unreadable.id, true, false);
  unlinkSync(join(privateGit, "config"));
  assert.equal((await detail(unreadable.id))?.headAvailable, false);
  await checkEligibility(unreadable.id, false);
});

test("operator output language reads, sets and clears the Workplace override", async () => {
  using fixture = orchestratorFixture("lo-op-language-");
  const { store } = fixture;
  const get = (params: unknown = {}) =>
    dispatchPolicy(store, "settings.getOutputLanguage", params);
  const set = (params: unknown) =>
    dispatchPolicy(store, "settings.setOutputLanguage", params);
  const config = { language: "en", source: "local" } as const;
  store.configureOutputLanguage(config);
  assert.deepEqual(await get(), {
    result: { workplace: null, config, effective: "en" },
  });
  assert.deepEqual(await set({ language: "ja" }), { result: { ok: true } });
  assert.deepEqual(await get(), {
    result: { workplace: "ja", config, effective: "ja" },
  });
  for (const params of [
    {},
    { language: "fr" },
    { language: 1 },
    { language: "en", extra: true },
  ])
    assert.deepEqual(await set(params), { error: { code: "invalid-params" } });
  assert.deepEqual(await get({ extra: true }), {
    error: { code: "invalid-params" },
  });
  assert.deepEqual(await set({ language: null }), { result: { ok: true } });
  assert.deepEqual(await get(), {
    result: { workplace: null, config, effective: "en" },
  });
});

test("operator settings dispatch screens project instruction reads and writes and reports a stale version", async () => {
  using fixture = orchestratorFixture("lo-op-project-instructions-");
  const { store } = fixture;
  const screen = createCredentialScanner(
    { leakPatterns: ["fixture-private-pattern"] },
    fixture.root,
    () => {},
  );
  const get = () =>
    dispatchPolicy(store, "settings.getProjectInstructions", {}, screen);
  const set = (text: unknown, expectedVersion: unknown, extra = {}) =>
    dispatchPolicy(
      store,
      "settings.setProjectInstructions",
      { text, expectedVersion, ...extra },
      screen,
    );
  assert.deepEqual(
    await dispatchPolicy(
      store,
      "settings.setProjectInstructions",
      { text: "operator policy", expectedVersion: 0 },
      async () => {
        throw new Error("scanner unavailable");
      },
    ),
    { error: { code: "write-failed" } },
  );
  assert.equal(store.getProjectInstructions(), null);
  assert.deepEqual(await get(), { result: null });
  assert.deepEqual(await set("fixture-private-pattern", 0), {
    error: { code: "credential-leak" },
  });
  assert.equal(store.getProjectInstructions(), null);
  assert.deepEqual(await set("text", undefined), {
    error: { code: "invalid-params" },
  });
  assert.deepEqual(await set("text", 0, { origin: "Concierge" }), {
    error: { code: "invalid-params" },
  });
  assert.deepEqual(await set("text\r", 0), {
    error: { code: "instruction-layer-invalid" },
  });
  assert.partialDeepStrictEqual(await set("方針", 0), {
    result: { text: "方針", bytes: 6, version: 1, origin: "operator-ui" },
  });
  assert.deepEqual(await get(), { result: store.getProjectInstructions() });
  assert.deepEqual(await set("text", 0), {
    error: { code: "project-instructions-stale" },
  });
  store.setProjectInstructions("fixture-private-pattern", "cli", 1);
  const { text: _withheld, ...metadata } = store.getProjectInstructions()!;
  assert.deepEqual(await get(), { result: { ...metadata, withheld: true } });
  assert.partialDeepStrictEqual(await set("", 2), {
    result: { text: "", version: 3 },
  });
});

test("saving Project instructions validates every role against committed target files", async () => {
  using fixture = orchestratorFixture("lo-op-project-fit-");
  const { root, store } = fixture;
  const target = initConfigRepo(join(root, "checkout"));
  const options = { target, stateDirectory: root };
  const set = (text: string, expectedVersion = 0) =>
    dispatchPolicy(
      store,
      "settings.setProjectInstructions",
      { text, expectedVersion },
      undefined,
      options,
    );
  writeFileSync(join(target, "AGENTS.md"), "a".repeat(17 * 1024));
  fixtureGit(target, "add", ".");
  fixtureGit(target, "commit", "-m", "Add target-wide instructions");
  assert.partialDeepStrictEqual(await set("p".repeat(32 * 1024)), {
    error: { code: "instruction-layer-too-large" },
  });

  const actors = join(target, ".agent-bootstrap", "actors");
  mkdirSync(actors, { recursive: true });
  writeFileSync(join(actors, "reviewer.md"), "r".repeat(20 * 1024));
  fixtureGit(target, "add", ".");
  fixtureGit(target, "commit", "-m", "Add Reviewer instructions");
  assert.partialDeepStrictEqual(await set("p".repeat(12 * 1024)), {
    error: { code: "instruction-layer-too-large" },
  });
  assert.equal(store.getProjectInstructions(), null);

  writeFileSync(join(actors, "reviewer.md"), "\x01".repeat(23 * 1024));
  fixtureGit(target, "add", ".");
  fixtureGit(
    target,
    "commit",
    "-m",
    "Add instructions that exceed the Codex literal limit",
  );
  // Repository layers that fail on their own must not block layer 2 edits.
  const repositoryTooLarge = (await set("small")) as {
    result: Record<string, unknown>;
  };
  assert.equal(repositoryTooLarge.result.version, 1);
  assert.match(String(repositoryTooLarge.result.warning), /could not be read/);

  fixtureGit(target, "branch", "review-base");
  fixtureGit(target, "rm", "-r", ".agent-bootstrap");
  fixtureGit(target, "commit", "-m", "Shorten the local layers");
  const session = store.startSession("Concierge", "fixture-run", true);
  store.recordSessionSnapshot(
    session.id,
    fixtureGit(target, "rev-parse", "review-base"),
    { source: "local-main" },
  );
  // The active Concierge base, not local main, is checked.
  assert.match(
    String(
      ((await set("", 1)) as { result: Record<string, unknown> }).result
        .warning,
    ),
    /could not be read/,
  );
  store.endSession(session.id);
  assert.partialDeepStrictEqual(await set("p".repeat(32 * 1024), 2), {
    error: { code: "instruction-layer-too-large" },
  });
  const { result } = (await set("small", 2)) as {
    result: Record<string, unknown>;
  };
  assert.equal(result.version, 3);
  assert.equal(result.warning, undefined);
});

test("saving Project instructions warns and persists when the base cannot be read", async () => {
  using fixture = orchestratorFixture("lo-op-unreadable-project-");
  const { store, root } = fixture;
  const reply = await dispatchPolicy(
    store,
    "settings.setProjectInstructions",
    { text: "new policy", expectedVersion: 0 },
    undefined,
    { target: join(root, "missing-checkout"), stateDirectory: root },
  );
  assert.partialDeepStrictEqual(reply, { result: { version: 1 } });
  assert.match(
    (reply as { result: { warning: string } }).result.warning,
    /target base could not be read/,
  );
  assert.equal(store.getProjectInstructions()?.text, "new policy");
});

test("operator delegation methods validate, audit and expose the effective settings", async () => {
  using fixture = orchestratorFixture("lo-op-policy-");
  const { store } = fixture;
  const operator = { kind: "operator" } as const;
  const planner = { kind: "actor", actor: "Planner" } as const;
  const call = (method: string, params: object) =>
    dispatchPolicy(store, method, params);
  const ok = { result: { ok: true } };
  const invalid = { error: { code: "invalid-params" } };
  const original = store.policySettings();
  assert.deepEqual(await call("policy.get", {}), { result: original });
  assert.deepEqual(original.defaults, {
    "goal-registration": "human",
    "task-registration": "human",
    integration: "human",
  });
  assert.deepEqual(original.rules, []);
  assert.ok(original.invariants.includes("policy-loosening"));

  const proposal = store.proposeGoal(goal, operator);
  const { goalId } = store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  const task = store.proposeTask(
    {
      goalId,
      title: "Document",
      description: "",
      acceptance: ["Pass"],
      category: "docs",
      actor: "Executor",
      profile: "base",
      paths: ["src/a.md"],
      dependsOn: [],
      budgets: goal.scope.budgets,
    },
    planner,
  );
  if (task.status !== "registered")
    throw new Error("Expected automatic registration");
  const { taskId } = task;
  assert.deepEqual(
    await call("policy.setDefault", { gate: "integration", policy: "agent" }),
    ok,
  );
  assert.deepEqual(
    await call("goal.setPolicy", {
      goalId,
      gate: "integration",
      value: "human",
    }),
    ok,
  );
  assert.deepEqual(
    await call("task.setIntegrationPolicy", { taskId, value: "agent" }),
    ok,
  );
  assert.partialDeepStrictEqual(operatorGoal(store, goalId!), {
    policyOverrides: { "task-registration": "inherit", integration: "human" },
  });
  assert.partialDeepStrictEqual(operatorTask(store, taskId), {
    category: "docs",
    integrationPolicy: "agent",
    effectiveIntegrationPolicy: { policy: "agent", source: "operator-task" },
  });
  assert.deepEqual(
    await call("task.setIntegrationPolicy", {
      taskId,
      value: "rule",
      expected: "human",
    }),
    { error: { code: "stale-policy" } },
  );

  const rule = {
    id: "small",
    name: "Small integration",
    gate: "integration",
    action: "agent",
    enabled: true,
    order: 0,
    conditions: { maxChangedFiles: 2 },
  };
  assert.deepEqual(
    await call("policy.setRules", {
      rules: [rule],
      expectedRevision: original.rulesRevision,
    }),
    ok,
  );
  assert.deepEqual(
    await call("policy.setRules", {
      rules: [],
      expectedRevision: original.rulesRevision,
    }),
    { error: { code: "stale-policy" } },
  );
  assert.deepEqual(
    await dispatchPolicy(store, "policy.setRules", { rules: [] }, async () => {
      throw new Error("screened");
    }),
    { error: { code: "write-failed" } },
  );
  assert.deepEqual(store.policySettings().rules, [
    { ...rule, hitsLast7Days: 0 },
  ]);

  for (const [method, params] of [
    ["policy.get", { extra: true }],
    ["policy.setDefault", { gate: "other", policy: "agent" }],
    ["policy.setDefault", { gate: "integration", policy: "inherit" }],
    [
      "policy.setRules",
      { rules: [{ ...rule, conditions: { categories: ["docs"] } }] },
    ],
    ["policy.setRules", { rules: [], expectedRevision: "invalid" }],
    ["goal.setPolicy", { goalId, gate: "goal-registration", value: "agent" }],
    ["goal.setPolicy", { goalId, gate: "integration", value: "rule" }],
    ["task.setIntegrationPolicy", { taskId, value: "inherit" }],
    ["decision.history", { limit: 0 }],
    ["decision.history", { limit: 1.1 }],
  ] as const)
    assert.deepEqual(await call(method, params), invalid, method);
  assert.deepEqual(
    await call("task.setIntegrationPolicy", {
      taskId: "missing",
      value: "human",
    }),
    { error: { code: "not-found" } },
  );
  assert.deepEqual(await call("decision.history", {}), { result: [] });

  assert.deepEqual(
    await call("policy.setDefault", {
      gate: "goal-registration",
      policy: "agent",
    }),
    ok,
  );
  const agentProposal = store.proposeGoal(goal, planner);
  const execution = store.createExecution({
    actor: "Reviewer",
    mode: "approval",
    requestedBy: { kind: "host" },
    approvalProposalId: agentProposal.id,
  });
  store.startExecution(execution.id);
  const decision = store.decide(agentProposal.id, {
    digest: agentProposal.digest,
    decision: "approve",
    reasons: ["Reviewer model text"],
    answerer: {
      kind: "agent",
      executionId: execution.id,
      model: "claude-test",
    },
  });
  assert.partialDeepStrictEqual(await call("decision.history", { limit: 1 }), {
    result: [
      {
        goalId: decision.goalId,
        taskId: null,
        result: "approve",
        setting: { policy: "agent", source: "default" },
        reasons: ["Reviewer model text"],
      },
    ],
  });
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: taskId, limit: 1 })[0],
    {
      kind: "task.policy-set",
      data: { origin: "operator-ui", before: "rule", after: "agent" },
    },
  );
  assert.ok(
    store
      .listEvents({ subjectId: "project", limit: 10 })
      .some(
        ({ kind, data }) =>
          kind === "project.defaults-set" &&
          (data as { origin: string }).origin === "operator-ui",
      ),
  );
});

test("operator socket writes scope growth settings and delegation bindings", async () => {
  using fixture = orchestratorFixture("lo-op-scope-growth-");
  const { store } = fixture;
  const proposal = store.proposeGoal(goal, { kind: "operator" });
  const { goalId } = store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  assert.ok(goalId);
  const call = (method: string, params: object) =>
    dispatchPolicy(store, method, params);
  const ok = { result: { ok: true } };
  assert.deepEqual(
    await call("policy.setScopeGrowth", { goalId, scopeGrowth: "off" }),
    ok,
  );
  assert.deepEqual(
    await call("policy.setDefault", {
      gate: "task-registration",
      policy: "human",
      bindsScopeGrowth: true,
    }),
    ok,
  );
  assert.deepEqual(
    await call("goal.setPolicy", {
      goalId,
      gate: "task-registration",
      value: "human",
      bindsScopeGrowth: true,
    }),
    ok,
  );
  assert.deepEqual(await call("policy.getScopeGrowth", { goalId }), {
    result: {
      project: { scopeGrowth: "on", bindsScopeGrowth: true },
      goal: {
        scopeGrowth: "off",
        bindsScopeGrowth: { "task-registration": true, integration: false },
      },
    },
  });
  assert.deepEqual(
    await call("policy.setScopeGrowth", { scopeGrowth: false }),
    { error: { code: "invalid-params" } },
  );
  assert.deepEqual(
    await call("policy.setDefault", {
      gate: "integration",
      policy: "human",
      bindsScopeGrowth: true,
    }),
    { error: { code: "invalid-params" } },
  );
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: goalId, limit: 2 })[1],
    {
      kind: "goal.scope-growth-set",
      data: { scopeGrowth: "off", origin: "operator-ui" },
    },
  );
});

test("policy settings screen rule names that may be masked in proposal evidence", async () => {
  using fixture = orchestratorFixture("lo-op-policy-mask-");
  const { root, store } = fixture;
  const rule = {
    id: "small",
    name: "project-only",
    gate: "integration",
    action: "agent",
    enabled: true,
    order: 0,
    conditions: { maxChangedFiles: 2 },
  };
  store.setRules([rule], "cli");
  const scan = createCredentialScanner(
    { leakPatterns: ["^project-only$"] },
    root,
    () => {},
  );
  assert.deepEqual(await dispatchPolicy(store, "policy.get", {}, scan), {
    error: { code: "read-failed" },
  });
  store.setRules([{ ...rule, name: "sk-ant-" + "x".repeat(30) }], "cli");
  assert.deepEqual(await dispatchPolicy(store, "policy.get", {}), {
    error: { code: "read-failed" },
  });
});

test("operator API answers return per-item errors in order and audit the panel origin", async () => {
  using fixture = orchestratorFixture("lo-op-answer-");
  const { root, store } = fixture;
  const origin = { kind: "operator" } as const;
  const propose = () => {
    const { id, digest } = store.proposeGoal(goal, origin);
    return { id, digest };
  };
  const first = propose();
  const second = propose();
  const stale = { ...first, digest: "0".repeat(64), decision: "approve" };
  assert.deepEqual(
    await answerFromPanel(store, root, parsePanelAnswer(stale)),
    { id: first.id, error: { code: "stale-digest" } },
  );
  const approve = { ...first, decision: "approve" };
  const missing = { ...approve, id: "missing" };
  const screened: unknown[] = [];
  assert.deepEqual(
    await answerManyFromPanel(
      store,
      root,
      {
        answers: [
          stale,
          approve,
          missing,
          approve,
          { ...second, decision: "reject" },
        ],
      },
      async (source) => {
        const text = String(source);
        if (text.startsWith("{") || text.startsWith("["))
          screened.push(JSON.parse(text));
      },
    ),
    [
      { id: first.id, error: { code: "stale-digest" } },
      { id: first.id, ok: true },
      { id: "missing", error: { code: "not-found" } },
      { id: first.id, error: { code: "invalid-transition" } },
      { id: second.id, ok: true },
    ],
  );
  assert.partialDeepStrictEqual(screened, [
    [first.id, first.id, "missing", first.id, second.id],
    {
      modelText: { description: goal.description, acceptance: goal.acceptance },
    },
    { content: { title: goal.title } },
    { id: second.id, digest: second.digest, status: "pending" },
  ]);
  assert.equal(store.getProposal(first.id)?.status, "approved");
  assert.equal(store.getProposal(second.id)?.status, "rejected");
  for (const [proposal, decision] of [
    [first, "approve"],
    [second, "reject"],
  ] as const) {
    assert.partialDeepStrictEqual(
      store.listEvents({ subjectId: proposal.id, limit: 1 })[0],
      {
        kind: "proposal.decided",
        data: {
          digest: proposal.digest,
          decision,
          answererKind: "human",
          origin: { kind: "operator", channel: "operator-ui" },
        },
      },
    );
  }
  const third = propose();
  const pending = { ...third, decision: "approve" };
  for (const invalid of [
    { ...pending, delegate: {} },
    { ...pending, choice: "option" },
    { ...pending, decision: "abstain" },
    { ...pending, takeover: false },
    { ...pending, digest: "a".repeat(12) },
    { ...pending, id: "invalid id" },
  ]) {
    assert.throws(
      () => parsePanelAnswer(invalid),
      /Invalid local orchestrator input/,
    );
    await assert.rejects(
      answerManyFromPanel(store, root, { answers: [pending, invalid] }),
      /Invalid local orchestrator input/,
    );
  }
  for (const answers of [[], Array(21).fill(pending)])
    await assert.rejects(
      answerManyFromPanel(store, root, { answers }),
      /Invalid local orchestrator input/,
    );
  assert.deepEqual(parsePanelAnswer({ ...pending, takeover: true }), {
    id: third.id,
    digest: third.digest,
    decision: "approve",
    takeover: true,
  });
  await assert.rejects(
    answerManyFromPanel(store, root, {
      answers: [pending, { ...pending, takeover: true }],
    }),
    /Invalid local orchestrator input/,
  );
  await assert.rejects(
    answerManyFromPanel(
      store,
      root,
      { answers: [pending, missing] },
      async () => {
        throw new Error("screening failed");
      },
    ),
    /screening failed/,
  );
  assert.equal(store.getProposal(third.id)?.status, "pending");
});

test("operator API enforces decision-specific human requirements under an agent policy", async () => {
  using fixture = orchestratorFixture("lo-op-answer-policy-");
  const { root, store } = fixture;
  const host = { kind: "host" } as const;
  const operator = { kind: "operator" } as const;
  store.setProjectDefaults({ "goal-registration": "agent" }, operator);
  const normal = store.proposeGoal(goal, host);
  // An approval widening policy requires a human. A rejection may still be delegated.
  const loosening = store.proposeGoal(
    { ...goal, policies: { integration: "agent" } },
    host,
  );
  const answer = (
    proposal: { id: string; digest: string },
    decision: "approve" | "reject",
  ) =>
    answerFromPanel(store, root, {
      id: proposal.id,
      digest: proposal.digest,
      decision,
    });
  for (const decision of ["approve", "reject"] as const)
    assert.deepEqual(await answer(normal, decision), {
      id: normal.id,
      error: { code: "approval-forbidden" },
    });
  const inbox = operatorInbox(
    store,
    projectInbox({ store, target: "/fixture" }),
  );
  assert.partialDeepStrictEqual(
    inbox.find(({ subject }) => subject.proposalId === normal.id),
    {
      answer: {
        digest: normal.digest,
        approve: false,
        reject: false,
        takeover: true,
      },
    },
  );
  assert.partialDeepStrictEqual(
    inbox.find(({ subject }) => subject.proposalId === loosening.id),
    {
      answer: {
        approve: true,
        reject: false,
        takeover: true,
        digest: loosening.digest,
        title: goal.title,
        agentGates: ["integration"],
      },
    },
  );
  assert.deepEqual(await answer(loosening, "reject"), {
    id: loosening.id,
    error: { code: "approval-forbidden" },
  });
  assert.deepEqual(await answer(loosening, "approve"), {
    id: loosening.id,
    ok: true,
  });
  assert.equal(store.getProposal(normal.id)?.status, "pending");

  store.setProjectDefaults({ "goal-registration": "human" }, operator);
  assert.deepEqual(
    await answerFromPanel(store, root, {
      id: normal.id,
      digest: normal.digest,
      decision: "approve",
      takeover: true,
    }),
    { id: normal.id, error: { code: "approval-forbidden" } },
  );
  assert.deepEqual(
    await answerFromPanel(
      store,
      root,
      {
        id: normal.id,
        digest: normal.digest,
        decision: "approve",
      },
      async () => {
        store.setProjectDefaults({ "goal-registration": "agent" }, operator);
      },
    ),
    { id: normal.id, error: { code: "approval-forbidden" } },
  );
  assert.equal(store.getProposal(normal.id)?.status, "pending");
});

test("Workplace single and batch approvals accept masked fields but block withheld fields", async () => {
  using fixture = orchestratorFixture("lo-op-mask-");
  const { root, store } = fixture;
  const token = "sk-ant-" + "x".repeat(30);
  const propose = (description: string) => {
    const { id, digest } = store.proposeGoal(
      { ...goal, description },
      { kind: "operator" },
    );
    return { id, digest, decision: "approve" } as const;
  };
  const single = propose(`Example: ${token}`);
  const batch = propose("Use demo-key in the example");
  const withheld = propose("external-only");
  const scanner = createCredentialScanner(
    { leakPatterns: ["demo-key", "external-only|伏せ字］(?= for this)"] },
    root,
    () => {},
  );
  assert.deepEqual(await answerFromPanel(store, root, single, scanner), {
    id: single.id,
    ok: true,
  });
  const unmaskable = propose(`Example: ${token} for this`);
  assert.deepEqual(
    await answerManyFromPanel(
      store,
      root,
      { answers: [unmaskable, batch] },
      scanner,
    ),
    [
      { id: unmaskable.id, error: { code: "write-failed" } },
      { id: batch.id, ok: true },
    ],
  );
  assert.deepEqual(
    await answerFromPanel(store, root, withheld, async (...fields) => {
      if (fields.includes("external-only")) throw new Error();
    }),
    { id: withheld.id, error: { code: "write-failed" } },
  );
  assert.equal(store.getProposal(unmaskable.id)?.status, "pending");
  assert.equal(store.getProposal(withheld.id)?.status, "pending");
});

test("Workplace withholds prose spanning whitespace and blocks scope and policy matches", async () => {
  using fixture = orchestratorFixture("lo-op-mask-");
  const { root, store } = fixture;
  const origin = { kind: "operator" } as const;
  const mockToken = "sk-ant-" + "x".repeat(30);
  const proposal = store.proposeGoal(
    {
      ...goal,
      description:
        '{"accessToken":"Approval relevant prose","refreshToken":"fake","expiresAt":123}',
      scope: { ...goal.scope, paths: [`docs/${mockToken}/.github/workflows`] },
    },
    origin,
  );
  const display = await operatorProposal(store, root, proposal.id);
  assert.partialDeepStrictEqual(display, {
    modelText: { description: { withheld: true } },
    paths: { withheld: true },
  });
  assert.equal(display?.maskedFields, undefined);
  assert.doesNotMatch(
    JSON.stringify(display),
    /Approval relevant prose|sk-ant-/,
  );

  const approve = (
    { id, digest }: { id: string; digest: string },
    patterns: string[] = [],
  ) =>
    answerFromPanel(
      store,
      root,
      { id, digest, decision: "approve" },
      createCredentialScanner({ leakPatterns: patterns }, root, () => {}),
    );
  for (const blocked of [
    proposal,
    store.proposeGoal(
      {
        ...goal,
        scope: {
          ...goal.scope,
          paths: [`docs/${mockToken}/.github/workflows`],
        },
      },
      origin,
    ),
    store.proposeGoal(
      {
        ...goal,
        description:
          '{"accessToken":"Approval relevant prose","refreshToken":"fake","expiresAt":123}',
      },
      origin,
    ),
  ]) {
    assert.deepEqual(await approve(blocked), {
      id: blocked.id,
      error: { code: "write-failed" },
    });
    assert.equal(store.getProposal(blocked.id)?.status, "pending");
  }
  const scoped = store.proposeGoal(goal, origin);
  assert.deepEqual(await approve(scoped, ["^base$"]), {
    id: scoped.id,
    error: { code: "write-failed" },
  });

  const { goalId } = store.decide(scoped.id, {
    digest: scoped.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  store.setRules(
    [
      {
        id: "private-rule",
        name: "Private Rule",
        gate: "task-registration",
        action: "human",
        enabled: true,
        order: 0,
        conditions: { pathsWithin: ["src/**"] },
      },
    ],
    "cli",
  );
  const task = store.proposeTask(
    {
      title: "Task",
      goalId,
      description: "Update the source.",
      acceptance: ["Pass"],
      actor: "Executor",
      profile: "base",
      paths: ["src/a.ts"],
      dependsOn: [],
      budgets: goal.scope.budgets,
      policies: { integration: "human" },
    },
    { kind: "actor", actor: "Planner" },
  );
  const rules = ["^private-rule$", "^Private Rule$"];
  const scan = createCredentialScanner({ leakPatterns: rules }, root, () => {});
  assert.partialDeepStrictEqual(
    await operatorProposal(store, root, task.id, scan),
    {
      ruleId: { withheld: true },
      ruleName: { withheld: true },
    },
  );
  for (const patterns of [rules, ['^\\{"integration":"human"\\}$']]) {
    assert.deepEqual(await approve(task, patterns), {
      id: task.id,
      error: { code: "write-failed" },
    });
  }
});

test("panel approval refuses a rule changed after its preview was screened", async () => {
  using fixture = orchestratorFixture("lo-rule-race-");
  const { root, store } = fixture;
  const origin = { kind: "operator" } as const;
  const goalProposal = store.proposeGoal(goal, origin);
  const { goalId } = store.decide(goalProposal.id, {
    digest: goalProposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  const rule = {
    id: "source-rule",
    name: "Source changes",
    gate: "task-registration",
    action: "human",
    enabled: true,
    order: 0,
    conditions: { pathsWithin: ["src/**"] },
  };
  store.setRules([rule], "cli");
  const proposal = store.proposeTask(
    {
      goalId,
      title: "Task",
      description: "Update the source.",
      acceptance: ["Pass"],
      actor: "Executor",
      profile: "base",
      paths: ["src/a.ts"],
      dependsOn: [],
      budgets: goal.scope.budgets,
    },
    { kind: "actor", actor: "Planner" },
  );
  assert.equal(proposal.status, "pending");
  assert.equal(store.getProposalDetails(proposal.id)?.ruleName, rule.name);
  const answer = await answerFromPanel(
    store,
    root,
    { id: proposal.id, digest: proposal.digest, decision: "approve" },
    async (source) => {
      if (String(source).includes('"content":'))
        store.setRules([{ ...rule, name: "Changed rule" }], "cli");
    },
  );
  assert.deepEqual(answer, {
    id: proposal.id,
    error: { code: "stale-policy" },
  });
  assert.equal(store.getProposal(proposal.id)?.status, "pending");
});

test("panel takeover and a pinned Reviewer race like a human CLI answer", async () => {
  using fixture = orchestratorFixture("lo-op-takeover-");
  const { root, store } = fixture;
  const host = { kind: "host" } as const;
  store.setProjectDefaults(
    { "goal-registration": "agent" },
    { kind: "operator" },
  );
  for (const reviewerFirst of [false, true]) {
    const { id, digest } = store.proposeGoal(goal, host);
    const execution = store.createExecution({
      actor: "Reviewer",
      mode: "approval",
      requestedBy: host,
      approvalProposalId: id,
    });
    store.startExecution(execution.id);
    const reviewer = () =>
      store.decide(id, {
        digest,
        decision: "approve",
        answerer: {
          kind: "agent",
          executionId: execution.id,
          model: "reviewer",
        },
      });
    assert.throws(
      () =>
        store.decide(id, {
          digest,
          decision: "approve",
          answerer: {
            kind: "agent",
            executionId: execution.id,
            model: "reviewer",
          },
          takeover: true,
        }),
      /Invalid local orchestrator input/,
    );
    const params = { id, digest, decision: "reject", takeover: true } as const;
    assert.deepEqual(
      await answerFromPanel(store, root, { ...params, digest: "0".repeat(64) }),
      { id, error: { code: "stale-digest" } },
    );
    // The Reviewer can close the proposal between the panel preview and write.
    const result = await answerFromPanel(store, root, params, async () => {
      if (reviewerFirst) reviewer();
    });
    if (reviewerFirst) {
      assert.deepEqual(result, { id, error: { code: "invalid-transition" } });
    } else {
      assert.deepEqual(result, { id, ok: true });
      assert.throws(reviewer, { code: "invalid-transition" });
      store.finishExecution(execution.id, "failed", { code: "actor-failed" });
      assert.partialDeepStrictEqual(store.getExecution(execution.id), {
        status: "cancelled",
        result: { code: "approval-superseded" },
      });
    }
    const decisions = store
      .listEvents({ subjectId: id, limit: 10 })
      .filter(({ kind }) => kind === "proposal.decided");
    assert.equal(decisions.length, 1);
    assert.partialDeepStrictEqual(decisions[0], {
      data: reviewerFirst
        ? {
            digest,
            decision: "approve",
            answererKind: "agent",
            policy: "agent",
          }
        : {
            digest,
            decision: "reject",
            answererKind: "human",
            policy: "agent",
            origin: { kind: "operator", channel: "operator-ui" },
          },
    });
    assert.equal(
      store.getProposal(id)?.status,
      reviewerFirst ? "approved" : "rejected",
    );
  }
});

test("operator retry override requires explicit confirmation and accepts the higher retry count", async () => {
  using fixture = orchestratorFixture("lo-op-override-");
  const { store, root } = fixture;
  const { failed: id } = readFixture(store);
  for (let retries = 0; retries < 6; retries++) {
    store.retryTask(id, retries);
    assert.ok(store.claimTask(id));
    store.failTask(id, "test-failed");
  }
  const request = (params: object) =>
    operatorAction(store, root, "task.retry", params);
  const base = { id, expectedRetries: 6 };
  const override = {
    ...base,
    beyondLimit: true,
    confirm: `retry-beyond-limit ${id} 6`,
  };
  const events = store.listEvents({ subjectId: id, limit: 50 });
  for (const params of [
    { ...base, beyondLimit: true },
    { ...base, confirm: override.confirm },
    { ...override, confirm: 3 },
    { ...override, beyondLimit: false },
    { ...override, beyondLimit: "true" },
    { ...override, extra: true },
    { ...override, expectedRetries: 13 },
  ]) {
    assert.deepEqual(await request(params), {
      error: { code: "invalid-params" },
    });
  }
  assert.deepEqual(await request({ ...override, confirm: "mismatch" }), {
    error: { code: "confirmation-mismatch" },
  });
  assert.deepEqual(store.listEvents({ subjectId: id, limit: 50 }), events);
  assert.partialDeepStrictEqual(await request(override), {
    result: { id, status: "registered", retries: 7 },
  });
  assert.ok(store.claimTask(id));
  store.failTask(id, "test-failed");
  assert.partialDeepStrictEqual(
    await request({
      ...override,
      expectedRetries: 7,
      confirm: `retry-beyond-limit ${id} 7`,
    }),
    { result: { retries: 8 } },
  );
});

function socketFixture() {
  const state = orchestratorFixture("lo-op-", realpathSync("/tmp"));
  const { store, root } = state;
  return {
    state,
    options: { stateDirectory: root, store, target: "/fixture" },
    directory: join(root, "operator"),
    path: join(root, "operator", "api.sock"),
  };
}

test(
  "operator socket refuses old mutations and still answers current Goal proposals",
  { timeout: 5000 },
  async () => {
    const { state, options, path } = socketFixture();
    using fixture = state;
    const { store } = fixture;
    store.enableV2Runtime();
    const proposal = store.proposeGoal(goal, { kind: "operator" });
    const api = await listenOperatorApi(options);
    try {
      const client = await operatorClient(path, "");
      const before = store.listEvents({ limit: 20 });
      for (const method of [
        "task.retry",
        "goal.closePrAndDiscard",
        "concierge.stopActions",
      ]) {
        assert.deepEqual((await client.request(method)).error, {
          code: "workflow-v1-removed",
        });
      }
      assert.deepEqual(store.listEvents({ limit: 20 }), before);
      assert.deepEqual(
        (
          await client.request("proposal.answer", {
            id: proposal.id,
            decision: "approve",
            digest: proposal.digest,
          })
        ).result,
        { id: proposal.id, ok: true },
      );
      assert.equal(store.goalWorkflow(store.listGoals()[0]!.id), "v2");
    } finally {
      await api.close();
    }
  },
);

test(
  "operator API validates and screens retry instructions before saving the attempt",
  { timeout: 5000 },
  async () => {
    const { state, options } = socketFixture();
    using fixture = state;
    const { store } = fixture;
    const { failed } = readFixture(store);
    let unavailable = false;
    const configured = createCredentialScanner(
      { leakPatterns: ["fixture-private-pattern"] },
      fixture.root,
      () => {},
    );
    const destination = {
      ...options,
      async scan(...sources: readonly (string | Uint8Array)[]) {
        if (unavailable) throw new Error("scanner unavailable");
        await configured(...sources);
      },
    };
    const request = (params: object) =>
      operatorAction(store, fixture.root, "task.retry", params, destination);
    const retry = (note: unknown) =>
      request({ id: failed, expectedRetries: 0, note });
    const invalid = { code: "retry-note-invalid" };
    for (const note of [
      null,
      1,
      {},
      "",
      " \t\n　",
      "🛠".repeat(2001),
      "x\0",
      "x\x1b",
      "x\x7f",
      "x\x85",
      "x\r\ny",
      "\ud800",
    ]) {
      assert.deepEqual(await retry(note), { error: invalid });
    }
    assert.deepEqual(
      await request({ id: failed, expectedRetries: 0, note: "x", extra: true }),
      { error: { code: "invalid-params" } },
    );
    const credential = { code: "retry-note-credential" };
    assert.deepEqual(await retry("fixture-private-pattern"), {
      error: credential,
    });
    assert.deepEqual(await retry("Bearer " + "a".repeat(24)), {
      error: credential,
    });
    unavailable = true;
    assert.deepEqual(await retry("organic text"), { error: credential });
    unavailable = false;
    assert.equal(store.getTask(failed)?.status, "failed");
    assert.deepEqual(store.taskRetryHistory(failed), []);
    assert.equal(store.taskRetryNote(failed, 1), undefined);

    for (const hidden of [
      "\u202e",
      "\u200b",
      "\u{e0041}",
      "\u2028",
      "\ue000",
      "\ufe0f",
      "\u{e0100}",
      "\u3164",
      "\u200d",
    ])
      assert.deepEqual(await retry("visible" + hidden), {
        error: { code: "retry-note-invalid" },
      });
    const note = " \t" + "🛠".repeat(1994) + "\n<>&";
    assert.partialDeepStrictEqual(await retry(note), {
      result: { retries: 1 },
    });
    assert.deepEqual(await retry("x"), {
      error: { code: "task-retry-changed" },
    });
    const event = store.listEvents({ subjectId: failed, limit: 1 })[0]!;
    assert.equal(event.kind, "task.retried");
    assert.deepEqual(event.data, {
      retries: 1,
      origin: { kind: "operator", channel: "operator-ui" },
      budgetReset: true,
      note: {
        sha256: createHash("sha256").update(note).digest("hex"),
        length: 2000,
      },
    });
    assert.equal(store.taskRetryNote(failed, 1), note);
    const detail = await readOperatorTask(
      store,
      fixture.root,
      failed,
      destination.scan,
    );
    assert.deepEqual(detail?.retryHistory, [
      {
        at: event.at,
        attempt: 1,
        note: note.replace("\t", "    "),
      },
    ]);
  },
);

test("operator API refuses public and linked socket directories and preserves occupants", async () => {
  const { state, options, directory, path } = socketFixture();
  using fixture = state;
  assert.equal(fixture.root, options.stateDirectory);
  mkdirSync(directory, { mode: 0o755 });
  await assert.rejects(listenOperatorApi(options), /safe directories/);
  assert.equal(statSync(directory).mode & 0o777, 0o755);
  chmodSync(directory, 0o700);
  symlinkSync(directory, join(directory, "operator"));
  await assert.rejects(
    listenOperatorApi({ ...options, stateDirectory: directory }),
    /safe directories/,
  );
  writeFileSync(path, "existing", { mode: 0o600 });
  await assert.rejects(listenOperatorApi(options), /already exists/);
  assert.ok(statSync(path).isFile());
  unlinkSync(path);
});

test(
  "operator API replaces a stale socket and refuses a live one",
  { timeout: 5000 },
  async () => {
    const { state, options, path } = socketFixture();
    using fixture = state;
    assert.equal(fixture.root, options.stateDirectory);
    const first = await listenOperatorApi(options);
    try {
      await assert.rejects(listenOperatorApi(options), /already running/);
    } finally {
      await first.close();
    }
    // A launcher that died left its socket file without a listener.
    const died = spawnSync(process.execPath, [
      "-e",
      `require("node:net").createServer().listen(${JSON.stringify(path)}, () => process.exit(0))`,
    ]);
    assert.equal(died.status, 0);
    assert.ok(statSync(path).isSocket());
    const second = await listenOperatorApi(options);
    await second.close();
  },
);

test(
  "operator API lists, marks, subscribes and reads safe proposal metadata",
  { timeout: 5000 },
  async () => {
    const { state, options, directory, path } = socketFixture();
    using fixture = state;
    const { store } = fixture;
    const { id, digest } = store.proposeGoal(goal, { kind: "operator" });
    const repository = { project: "demo", repositoryPath: "team/demo" };
    const api = await listenOperatorApi({ ...options, repository, pollMs: 20 });
    try {
      assert.equal(statSync(directory).mode & 0o777, 0o700);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.ok(statSync(path).isSocket());
      const socket = createConnection(path);
      const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
      await once(socket, "connect");
      const reply = async () => JSON.parse((await lines.next()).value!);
      let seq = 0;
      const request = async (method: string, params: object = {}) => {
        const id = ++seq;
        // A client can split a line across writes and may see a notification before the response.
        const wire = JSON.stringify({ id, method, params });
        socket.write(wire.slice(0, 5));
        socket.write(wire.slice(5) + "\n");
        const response = await reply();
        assert.equal(response.id, id);
        return response;
      };
      for (const method of [
        "concierge.attach",
        "concierge.input",
        "concierge.resize",
      ]) {
        assert.deepEqual((await request(method)).error, {
          code: "terminal-unavailable",
        });
      }
      const item = `goal-registration:${id}`;
      assert.deepEqual(
        (await request("status")).result,
        JSON.parse(JSON.stringify({ ...operatorStatus(store), ...repository })),
      );
      assert.partialDeepStrictEqual(
        (await request("proposal.get", { id })).result,
        {
          id,
          digest,
          effectivePolicy: "human",
          diffStat: null,
        },
      );
      assert.deepEqual(
        (await request("proposal.get", { id: "unknown" })).error,
        { code: "not-found" },
      );
      assert.deepEqual(
        (await request("proposal.answer", { secret: "never returned" })).error,
        { code: "invalid-params" },
      );
      assert.deepEqual(
        (
          await request("proposal.answer", {
            id,
            digest: "0".repeat(64),
            decision: "approve",
          })
        ).error,
        { code: "stale-digest" },
      );
      assert.deepEqual(
        (await request("inbox.list", { includeResolved: "yes" })).error,
        { code: "invalid-params" },
      );
      assert.deepEqual(
        (await request("inbox.markSeen", { ids: Array(201).fill(item) })).error,
        { code: "invalid-params" },
      );
      assert.partialDeepStrictEqual((await request("inbox.list")).result[0], {
        id: item,
        answer: { id, digest, approve: true, reject: true },
      });
      assert.deepEqual((await request("inbox.subscribe")).result, {
        subscribed: true,
      });
      assert.deepEqual(
        (await request("inbox.markSeen", { ids: [item, item, "unknown"] }))
          .result,
        { marked: 1 },
      );
      assert.deepEqual(await reply(), {
        method: "inbox.changed",
        params: { ids: [item] },
      });
      assert.equal((await request("inbox.list")).result[0].state, "seen");
      assert.deepEqual(
        (await request("proposal.answer", { id, digest, decision: "reject" }))
          .result,
        { id, ok: true },
      );
      assert.deepEqual(await reply(), {
        method: "inbox.changed",
        params: { ids: [item] },
      });
      assert.deepEqual((await request("inbox.list")).result, []);
      assert.equal(
        (await request("inbox.list", { includeResolved: true })).result[0]
          .state,
        "resolved",
      );
      const batchClient = await operatorClient(path, "");
      const next = store.proposeGoal(goal, { kind: "operator" });
      assert.deepEqual(
        (
          await batchClient.request("proposal.answerMany", {
            answers: [
              { id, digest, decision: "approve" },
              { id: next.id, digest: next.digest, decision: "approve" },
            ],
          })
        ).result,
        [
          { id, error: { code: "invalid-transition" } },
          { id: next.id, ok: true },
        ],
      );
    } finally {
      await api.close();
    }
    assert.equal(existsSync(path), false);
  },
);

test(
  "operator API bounds connections and lines, and rejects malformed input without echoing it",
  { timeout: 5000 },
  async () => {
    const { state, options, path } = socketFixture();
    using fixture = state;
    assert.equal(fixture.store, options.store);
    const api = await listenOperatorApi({ ...options, maxLineBytes: 128 });
    try {
      const clients = [];
      for (let i = 0; i < 8; i++) {
        const socket = createConnection(path);
        await once(socket, "connect");
        clients.push(socket);
      }
      const extra = createConnection(path);
      extra.on("error", () => {});
      await once(extra, "close");
      const malformed = clients[0]!;
      const lines = createInterface({ input: malformed })[
        Symbol.asyncIterator
      ]();
      malformed.write("{never returned}\n");
      assert.deepEqual(JSON.parse((await lines.next()).value!), {
        id: null,
        error: { code: "invalid-request" },
      });
      const oversized = clients[1]!;
      const closed = once(oversized, "close");
      oversized.write("x".repeat(129));
      await closed;
    } finally {
      await api.close();
    }
    assert.equal(existsSync(path), false);
  },
);

async function operatorClient(path: string, prefix = "concierge.") {
  const socket = createConnection(path);
  const reader = createInterface({ input: socket });
  const lines = reader[Symbol.asyncIterator]();
  await once(socket, "connect");
  const next = async () => JSON.parse((await lines.next()).value!);
  let seq = 0;
  return {
    socket,
    reader,
    next,
    async request(method: string, params: object = {}) {
      const id = ++seq;
      socket.write(
        JSON.stringify({ id, method: prefix + method, params }) + "\n",
      );
      const response = await next();
      assert.equal(response.id, id);
      return response;
    },
  };
}

test("review correction acknowledgements preserve later events at the same timestamp", async () => {
  using state = orchestratorFixture("lo-correction-seen-");
  const { store } = state;
  const correction = { attempt: 2, result: "accepted-unknown-verdict" };
  const [first, second, wrongKind] = store.workflowWrite((_db, audit) => [
    audit.append("task.review-answer", "task", "missing-task", correction),
    audit.append("task.review-answer", "task", "missing-task", correction),
    audit.append("task.review-answer", "task", "missing-task", {
      ...correction,
      result: "failed",
    }),
  ]);
  assert.deepEqual(store.humanDecisionSnapshot(), {
    previous: [],
    candidates: [],
    acceptedUnknownVerdictCount: 2,
    acceptedUnknownVerdictTaskCount: 0,
    acceptedUnknownVerdictUnlinkedEventCount: 2,
    acceptedUnknownVerdictTaskRefs: [],
    acceptedUnknownVerdictThrough: second,
  });
  assert.equal(
    await dispatchPolicy(store, "decision.markReviewCorrectionsSeen", {
      through: first,
    }),
    undefined,
  );
  assert.equal(store.markReviewCorrectionsSeen(wrongKind), false);
  assert.equal(store.markReviewCorrectionsSeen(first), true);
  assert.equal(store.markReviewCorrectionsSeen(first), true);
  assert.equal(store.humanDecisionSnapshot().acceptedUnknownVerdictCount, 1);

  const events = store.listEvents({ limit: 20 });
  const marks = events.filter(
    ({ kind }) => kind === "decision.review-corrections-seen",
  );
  assert.equal(marks.length, 1);
  const original = events.find(({ id }) => id === first)!;
  assert.equal(original.at, events.find(({ id }) => id === second)!.at);
  assert.partialDeepStrictEqual(marks[0], {
    subjectId: "review-corrections",
    data: {
      throughEventId: first,
      throughAt: original.at,
      origin: "operator-ui",
    },
  });
  assert.ok(Date.parse(marks[0]!.at) >= Date.parse(original.at));
  store.workflowWrite((db) =>
    db.exec(`CREATE TRIGGER fixture_refuse_mark BEFORE INSERT ON events
      WHEN NEW.kind = 'decision.review-corrections-seen'
      BEGIN SELECT RAISE(ABORT, 'fixture audit failed'); END`),
  );
  assert.throws(() => store.markReviewCorrectionsSeen(second));
  assert.equal(store.humanDecisionSnapshot().acceptedUnknownVerdictCount, 1);
  using reopened = openTestStore(state.filename);
  assert.equal(
    reopened.store.humanDecisionSnapshot().acceptedUnknownVerdictCount,
    1,
  );
  reopened.store.workflowWrite((db) =>
    db.exec("DROP TRIGGER fixture_refuse_mark"),
  );
  assert.equal(reopened.store.markReviewCorrectionsSeen(second), true);
  assert.equal(reopened.store.markReviewCorrectionsSeen(first), true);
  assert.deepEqual(reopened.store.humanDecisionSnapshot(), {
    previous: [],
    candidates: [],
  });
});

test("review correction history bounds verified Task refs and counts every unseen event", async () => {
  using state = orchestratorFixture("lo-correction-refs-");
  const { store } = state;
  const taskIds = Array.from({ length: 52 }, () => {
    const proposal = store.proposeGoal(goal, { kind: "operator" });
    const { goalId } = store.decide(proposal.id, {
      digest: proposal.digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
    const receipt = store.proposeTask(
      {
        goalId: goalId!,
        title: "Correction fixture",
        description: "",
        acceptance: ["Pass"],
        paths: ["src/fixture.ts"],
        actor: "Executor",
        profile: "base",
        dependsOn: [],
        budgets: goal.scope.budgets,
      },
      { kind: "operator" },
    );
    assert.equal(receipt.status, "registered");
    return receipt.taskId;
  });
  const through = store.workflowWrite((db, audit) => {
    db.exec("DROP TRIGGER tasks_ref_immutable");
    db.query("UPDATE tasks SET ref = 'private-fixture-ref' WHERE id = ?").run(
      taskIds[0]!,
    );
    let last = "";
    for (const id of [
      ...taskIds.slice(1),
      taskIds[51]!,
      taskIds[0]!,
      taskIds[0]!,
      "missing-task",
    ])
      last = audit.append("task.review-answer", "task", id, {
        attempt: 2,
        result: "accepted-unknown-verdict",
        notes: "private-fixture-answer",
      });
    return last;
  });
  const snapshot = await dispatchPolicy(store, "decision.humanHistory", {});
  assert.deepEqual(snapshot, {
    result: {
      previous: [],
      candidates: [],
      acceptedUnknownVerdictCount: 55,
      acceptedUnknownVerdictTaskCount: 51,
      acceptedUnknownVerdictUnlinkedEventCount: 3,
      acceptedUnknownVerdictTaskRefs: Array.from(
        { length: 50 },
        (_, i) => `G${52 - i}-1`,
      ),
      acceptedUnknownVerdictThrough: through,
    },
  });
  assert.equal(store.markReviewCorrectionsSeen(through), true);
  assert.deepEqual(store.humanDecisionSnapshot(), {
    previous: [],
    candidates: [],
  });
});

test("human operator socket acknowledges review corrections and validates the watermark", async (t) => {
  const { state, options, path } = socketFixture();
  using fixture = state;
  const { store } = fixture;
  const api = await listenOperatorApi({
    ...options,
    scan: async (...sources) => {
      if (sources.includes("{}")) throw new Error("fixture scanner failure");
    },
  }).catch((error: unknown) => {
    if (
      typeof error === "object" &&
      error &&
      "code" in error &&
      error.code === "EPERM"
    ) {
      t.skip("local sockets are unavailable");
      return null;
    }
    throw error;
  });
  if (!api) return;
  try {
    const { request, socket } = await operatorClient(path, "");
    try {
      const through = store.workflowWrite((_db, audit) =>
        audit.append("task.review-answer", "task", "missing-task", {
          attempt: 2,
          result: "accepted-unknown-verdict",
        }),
      );
      const method = "decision.markReviewCorrectionsSeen";
      assert.equal(
        (await request("decision.humanHistory")).result
          .acceptedUnknownVerdictThrough,
        through,
      );
      assert.deepEqual(
        (await request(method, { through, at: "2026-12-15" })).error,
        { code: "invalid-params" },
      );
      assert.deepEqual((await request(method, { through: "missing" })).error, {
        code: "invalid-transition",
      });
      assert.equal(
        store.humanDecisionSnapshot().acceptedUnknownVerdictCount,
        1,
      );
      assert.deepEqual((await request(method, { through })).result, {});
      assert.deepEqual((await request("decision.humanHistory")).result, {
        previous: [],
        candidates: [],
      });
      assert.partialDeepStrictEqual(
        store
          .listEvents({ limit: 10 })
          .find(({ kind }) => kind === "decision.review-corrections-seen"),
        { data: { throughEventId: through } },
      );
    } finally {
      socket.destroy();
    }
  } finally {
    await api.close();
  }
});

function registeredGoalDependency(
  store: ReturnType<typeof orchestratorFixture>["store"],
) {
  const register = (content: typeof goal & { dependsOn?: string[] }) => {
    const { id, digest } = store.proposeGoal(content, { kind: "operator" });
    const { goalId } = store.decide(id, {
      digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
    return store.getGoal(goalId!)!;
  };
  const prerequisite = register(goal);
  const dependent = register({ ...goal, dependsOn: [prerequisite.ref] });
  return { prerequisite, dependent };
}

test("operator action releases a Goal dependency once and validates both keys", async () => {
  using fixture = orchestratorFixture("lo-op-release-dependency-");
  const { store, root } = fixture;
  const { prerequisite, dependent } = registeredGoalDependency(store);
  const request = (params: object) =>
    operatorAction(store, root, "goal.releaseDependency", params);
  const params = { id: dependent.ref, dependencyId: prerequisite.ref };
  assert.deepEqual(await request({ id: dependent.ref }), {
    error: { code: "invalid-params" },
  });
  assert.deepEqual(await request({ ...params, dependencyId: dependent.id }), {
    error: { code: "invalid-transition" },
  });
  const beforeRelease = store.activityRevision();
  assert.deepEqual(await request(params), { result: { ok: true } });
  assert.deepEqual(await request(params), {
    error: { code: "invalid-transition" },
  });
  assert.partialDeepStrictEqual(store.goalDependencies(dependent.id), [
    { id: prerequisite.id, released: true },
  ]);
  assert.ok(store.activityRevision() > beforeRelease);
  assert.ok(
    store
      .schedulableGoalDecompositions()
      .some(({ goalId }) => goalId === dependent.id),
  );
  assert.partialDeepStrictEqual(
    store.listEvents({
      subjectId: dependent.id,
      limit: 1,
    })[0],
    {
      kind: "goal.dependency-released",
      data: {
        dependencyGoalId: prerequisite.id,
        dependencyRef: prerequisite.ref,
        dependencyStatus: "active",
        origin: "operator-ui",
      },
    },
  );
});

test("operator Goal detail and base update report a waiting dependency", async () => {
  using fixture = orchestratorFixture("lo-op-waiting-base-");
  const { store, root } = fixture;
  const { dependent } = registeredGoalDependency(store);
  const target = { target: root };
  const detail = await readOperatorGoal(store, root, dependent.id, target);
  assert.deepEqual(detail?.baseUpdateBlocked, { reason: "goal-waiting" });
  assert.equal(detail?.baseUpdatePreview, undefined);
  assert.deepEqual(
    await operatorAction(
      store,
      root,
      "goal.updateBase",
      {
        id: dependent.ref,
        from: "a".repeat(40),
        to: "b".repeat(40),
        confirm: "update-goal-base G2 bbbbbbbbbbbb",
      },
      target,
    ),
    { error: { code: "goal-waiting" } },
  );
});

test("operator socket releases a registered Goal dependency by ref", async (t) => {
  const { state, options, path } = socketFixture();
  using fixture = state;
  const { prerequisite, dependent } = registeredGoalDependency(fixture.store);
  const api = await listenOperatorApi(options).catch((error: unknown) => {
    if (
      typeof error === "object" &&
      error &&
      "code" in error &&
      error.code === "EPERM"
    ) {
      t.skip("local sockets are unavailable");
      return null;
    }
    throw error;
  });
  if (!api) return;
  try {
    const { request, socket } = await operatorClient(path, "");
    try {
      const method = "goal.releaseDependency";
      const params = { id: dependent.ref, dependencyId: prerequisite.ref };
      assert.deepEqual((await request(method, params)).result, { ok: true });
      assert.partialDeepStrictEqual(
        fixture.store.goalDependencies(dependent.id),
        [{ id: prerequisite.id, released: true }],
      );
    } finally {
      socket.destroy();
    }
  } finally {
    await api.close();
  }
});

test(
  "operator activity subscribes to execution changes and serves refs and actions",
  { timeout: 5000 },
  async () => {
    const { state, options, path } = socketFixture();
    using fixture = state;
    const { store } = fixture;
    const proposed = store.proposeGoal(goal, { kind: "operator" });
    const { goalId } = store.decide(proposed.id, {
      digest: proposed.digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
    const api = await listenOperatorApi({ ...options, pollMs: 10 });
    try {
      const client = await operatorClient(path, "");
      try {
        assert.partialDeepStrictEqual(
          await client.request("goal.get", { id: "g1" }),
          {
            result: {
              id: goalId,
              ref: "G1",
              head: null,
              exportPreview: null,
              exportBlockReason: null,
            },
          },
        );
        assert.deepEqual(
          (await client.request("task.get", { id: "g1-8" })).error,
          { code: "not-found" },
        );
        assert.deepEqual((await client.request("activity.subscribe")).result, {
          subscribed: true,
        });
        assert.ok(goalId);
        const execution = store.createExecution({
          actor: "Planner",
          mode: "task-decomposition",
          goalId,
          requestedBy: { kind: "host" },
        });
        assert.deepEqual(await client.next(), {
          method: "activity.changed",
          params: {},
        });
        assert.partialDeepStrictEqual(
          (await client.request("activity.get")).result,
          {
            queued: [{ id: execution.id, goalRef: "G1" }],
            queuedCount: 1,
          },
        );
        store.startExecution(execution.id);
        assert.deepEqual(await client.next(), {
          method: "activity.changed",
          params: {},
        });
        assert.partialDeepStrictEqual(
          (await client.request("activity.get")).result,
          {
            running: [{ id: execution.id, goalRef: "G1", slow: null }],
            queuedCount: 0,
          },
        );
        assert.deepEqual(
          (
            await client.request("goal.discard", {
              id: "g1",
              confirm: "G1",
              expectedHead: null,
              withoutPr: true,
            })
          ).error,
          { code: "goal-busy" },
        );
        assert.deepEqual(
          (await client.request("concierge.draft", { text: "draft" })).error,
          { code: "terminal-unavailable" },
        );
        assert.deepEqual(
          (
            await client.request("goal.export", {
              id: "g1",
              confirm: "export-goal-branch G1 111111111111",
              expectedHead: "1".repeat(40),
            })
          ).error,
          { code: "export-unavailable" },
        );
      } finally {
        client.reader.close();
        client.socket.destroy();
      }
    } finally {
      await api.close();
    }
  },
);

test(
  "operator API replays filtered terminal output and transfers input ownership",
  { timeout: 5000 },
  async () => {
    const { state, options, path } = socketFixture();
    using fixture = state;
    const terminal = createConciergeTerminalHub();
    const { promise: finished, resolve } =
      Promise.withResolvers<TerminalExit>();
    const inputs: Buffer[] = [];
    const sizes: number[][] = [];
    terminal.data(Buffer.from("y" + "x".repeat(512 * 1024)));
    terminal.data(Buffer.from("\x1b]52;hidden\x07hello"));
    terminal.start({
      finished,
      terminal: {
        write: (data) => inputs.push(Buffer.from(data)),
        resize: (cols, rows) => sizes.push([cols, rows]),
      },
    });
    const api = await listenOperatorApi({
      ...options,
      store: fixture.store,
      terminal,
    });
    try {
      const first = await operatorClient(path);
      const second = await operatorClient(path);
      assert.deepEqual((await first.request("attach")).result, {
        replay: Buffer.from("x".repeat(512 * 1024 - 5) + "hello").toString(
          "base64",
        ),
      });
      terminal.data(Buffer.from("\x1b]0;title\x1b\\first"));
      assert.deepEqual(await first.next(), {
        method: "concierge.output",
        params: { data: Buffer.from("first").toString("base64") },
      });
      const input = Buffer.alloc(16 * 1024, 0xff);
      assert.deepEqual(
        (await first.request("input", { data: input.toString("base64") }))
          .result,
        {},
      );
      assert.deepEqual(inputs, [input]);
      for (const data of [
        Buffer.alloc(16 * 1024 + 1).toString("base64"),
        "QQ=!",
      ]) {
        assert.deepEqual((await first.request("input", { data })).error, {
          code: "invalid-params",
        });
      }
      for (const [cols, rows] of [
        [19, 24],
        [501, 24],
        [80, 4],
        [80, 201],
        [80.5, 24],
      ]) {
        assert.deepEqual(
          (await first.request("resize", { cols, rows })).error,
          { code: "invalid-params" },
        );
      }
      assert.deepEqual((await second.request("attach")).result, {
        replay: Buffer.from(
          "x".repeat(512 * 1024 - 10) + "hellofirst",
        ).toString("base64"),
      });
      assert.deepEqual(await first.next(), {
        method: "concierge.notice",
        params: { code: "input-transferred" },
      });
      assert.deepEqual((await first.request("input", { data: "YQ==" })).error, {
        code: "terminal-read-only",
      });
      assert.deepEqual(
        (await first.request("resize", { cols: 20, rows: 5 })).error,
        { code: "terminal-read-only" },
      );
      assert.deepEqual(
        (await second.request("resize", { cols: 20, rows: 5 })).result,
        {},
      );
      assert.deepEqual(sizes, [[20, 5]]);
      assert.deepEqual(
        (await second.request("input", { data: "YQ==" })).result,
        {},
      );
      assert.deepEqual(inputs, [input, Buffer.from("a")]);
      terminal.data(Buffer.from("both"));
      const output = {
        method: "concierge.output",
        params: { data: "Ym90aA==" },
      };
      assert.deepEqual(await first.next(), output);
      assert.deepEqual(await second.next(), output);
      resolve({ exitCode: 7 });
      for (const client of [first, second]) {
        assert.deepEqual(await client.next(), {
          method: "concierge.exit",
          params: { exitCode: 7 },
        });
        for (const method of ["attach", "input", "resize"]) {
          assert.deepEqual((await client.request(method)).error, {
            code: "terminal-exited",
          });
        }
      }
    } finally {
      await api.close();
    }
  },
);

test(
  "operator API disconnects a terminal client over the pending-output limit",
  { timeout: 5000 },
  async () => {
    const { state, options, path } = socketFixture();
    using fixture = state;
    const terminal = createConciergeTerminalHub();
    terminal.start({
      finished: new Promise(() => {}),
      terminal: { write() {}, resize() {} },
    });
    const api = await listenOperatorApi({
      ...options,
      store: fixture.store,
      terminal,
    });
    try {
      const client = await operatorClient(path);
      assert.deepEqual((await client.request("attach")).result, { replay: "" });
      client.reader.close();
      client.socket.pause();
      const closed = once(client.socket, "close");
      const chunk = Buffer.alloc(400 * 1024, 0x78);
      for (let i = 0; i < 8; i++) terminal.data(chunk);
      client.socket.resume();
      await closed;
    } finally {
      await api.close();
    }
  },
);

test("terminal hub maintains bounded filtered replay and ends the stream independently of sockets", async () => {
  const hub = createConciergeTerminalHub();
  const { promise: finished, resolve } = Promise.withResolvers<TerminalExit>();
  const received: object[] = [];
  const send = (event: object) => received.push(event);
  const second = () => {};
  assert.equal(hub.status, "terminal-unavailable");
  hub.data(Buffer.alloc(512 * 1024, 0x78));
  hub.data(Buffer.from("\x1b]8;;hidden"));
  hub.start({ finished, terminal: { write() {}, resize() {} } });
  assert.equal(hub.status, "ready");
  assert.equal(
    hub.attach(send),
    Buffer.alloc(512 * 1024, 0x78).toString("base64"),
  );
  hub.data(Buffer.from("\x1b\\hi"));
  assert.equal(
    hub.attach(second),
    Buffer.from("x".repeat(512 * 1024 - 2) + "hi").toString("base64"),
  );
  assert.equal(hub.ownsInput(send), false);
  assert.equal(hub.ownsInput(second), true);
  hub.detach(second);
  assert.equal(hub.ownsInput(second), false);
  resolve({ exitCode: 7 });
  await finished;
  hub.data(Buffer.from("late"));
  assert.equal(hub.status, "terminal-exited");
  assert.deepEqual(received, [
    { method: "concierge.output", params: { data: "aGk=" } },
    { method: "concierge.notice", params: { code: "input-transferred" } },
    { method: "concierge.exit", params: { exitCode: 7 } },
  ]);
});

function readFixture(
  store: ReturnType<typeof orchestratorFixture>["store"],
  failedTitle = "Failed Task",
  base = "a".repeat(40),
) {
  const host = { kind: "host" } as const;
  const approve = ({ id, digest }: { id: string; digest: string }) =>
    store.decide(id, {
      digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
  const { goalId } = approve(store.proposeGoal(goal, { kind: "operator" }));
  assert.ok(goalId);
  store.recordGoalCommit(goalId, base, "base");
  const task = (title: string, dependsOn: string[] = []) => {
    const result = store.proposeTask(
      {
        title,
        goalId,
        description: "<script>task description</script>",
        acceptance: ["Pass"],
        actor: "Executor",
        profile: "base",
        paths: ["src/a.ts"],
        budgets: goal.scope.budgets,
        dependsOn,
      },
      host,
    );
    assert.equal(result.status, "registered");
    return result.taskId;
  };
  const failed = task(failedTitle);
  const reviewed = task("Reviewed Task");
  const registered = task("Registered Task");
  assert.ok(store.claimTask(failed));
  const execution = store.createExecution({
    taskId: failed,
    actor: "Executor",
    mode: "task",
    requestedBy: host,
  }).id;
  store.startExecution(execution);
  store.finishExecution(execution, "failed", {
    tokens: 501,
    rawAnswer: "must stay private",
  });
  const rejectedPaths = [{ path: "private/rejected", symlink: false }];
  store.failTask(failed, "path-violation", rejectedPaths);
  assert.ok(store.claimTask(reviewed));
  function startReview(taskId: string) {
    const review = store.createExecution({
      taskId,
      actor: "Reviewer",
      mode: "review",
      requestedBy: host,
    }).id;
    store.startExecution(review);
    return review;
  }
  const review = startReview(reviewed);

  function proposeReviewed(taskId = reviewed, reviewId = review) {
    const pin = { base, candidate: "b".repeat(40), digest: "c".repeat(64) };
    store.finishExecution(reviewId, "succeeded", { review: "pass", pin });
    return store.proposeIntegration(
      {
        taskId,
        goalId: goalId!,
        branch: goalBranch(goalId!),
        ...pin,
        changedPaths: ["src/a.ts"],
        review: { result: "pass" },
      },
      reviewId,
    );
  }
  function finishReviewed(taskId = reviewed, reviewId = review) {
    const integration = proposeReviewed(taskId, reviewId);
    approve(integration);
    const { approvalId } = store.approvedIntegration(integration.id);
    store.beginIntegration(integration.id, integration.digest, approvalId);
    store.finishIntegration(integration.id, "completed", "ok");
  }
  return {
    goalId,
    task,
    failed,
    reviewed,
    registered,
    execution,
    rejectedPaths,
    startReview,
    proposeReviewed,
    finishReviewed,
  };
}

test(
  "operator API observes projected human decisions, failures and completions only when active",
  { timeout: 5_000 },
  async (t) => {
    const { state, options } = socketFixture();
    using fixture = state;
    const { store } = fixture;
    const { failed, proposeReviewed } = readFixture(store);
    const human = proposeReviewed();
    const operator = { kind: "operator" } as const;
    const registered = store.proposeGoal(goal, operator);
    const { goalId } = store.decide(registered.id, {
      digest: registered.digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
    assert.ok(goalId);
    store.operatorDeviceWrite((db) =>
      db.query("UPDATE goals SET status = 'done' WHERE id = ?").run(goalId),
    );
    store.setProjectDefaults({ "goal-registration": "agent" }, operator);
    const agent = store.proposeGoal(goal, { kind: "actor", actor: "Planner" });
    assert.equal(store.getProposalDetails(agent.id)?.policy, "agent");

    const inactive = Promise.withResolvers<void>();
    const snapshot = Promise.withResolvers<ReturnType<typeof operatorInbox>>();
    // The API timer is unref'd because the real host has other work to keep it alive.
    const timeout = setTimeout(() => {
      const error = new Error("Inbox observer did not poll");
      inactive.reject(error);
      snapshot.reject(error);
    }, 2_000);
    void snapshot.promise.catch(() => {});
    let active = false;
    let projections = 0;
    let inactivePolls = 0;
    try {
      const observerOptions = {
        ...options,
        pollMs: 10,
        secretTests: () => {
          projections++;
          return [];
        },
        observeInboxActive: () => {
          if (!active && ++inactivePolls === 2) inactive.resolve();
          return active;
        },
        observeInbox: snapshot.resolve,
      };
      const api = await listenOperatorApi(observerOptions).catch(
        (error: unknown) => {
          if (
            !error ||
            typeof error !== "object" ||
            !("code" in error) ||
            error.code !== "EPERM"
          )
            throw error;
          // The observer has no clients. Substitute a socket marker for the
          // filesystem checks when the sandbox forbids binding a real socket.
          t.diagnostic(
            "Unix socket binding blocked, using the API poller without transport",
          );
          let marker: { dev: number; ino: number } | undefined;
          const isSocket = Stats.prototype.isSocket;
          t.mock.method(Stats.prototype, "isSocket", function (this: Stats) {
            return (
              (this.dev === marker?.dev && this.ino === marker.ino) ||
              isSocket.call(this)
            );
          });
          t.mock.method(
            Server.prototype,
            "listen",
            function (this: Server, path: string, ready: () => void) {
              writeFileSync(path, "");
              marker = statSync(path);
              ready();
              return this;
            },
          );
          t.mock.method(
            Server.prototype,
            "close",
            function (this: Server, closed: () => void) {
              closed();
              return this;
            },
          );
          return listenOperatorApi(observerOptions);
        },
      );
      try {
        await inactive.promise;
        assert.equal(projections, 0);
        active = true;
        const items = await snapshot.promise;
        const humanItem = items.find(
          ({ subject }) => subject.proposalId === human.id,
        )!;
        const agentItem = items.find(
          ({ subject }) => subject.proposalId === agent.id,
        )!;
        const failure = items.find(
          ({ kind, subject }) =>
            kind === "task-failed" && subject.taskId === failed,
        )!;
        const completion = items.find(
          ({ kind, subject }) =>
            kind === "goal-completed" && subject.goalId === goalId,
        )!;
        assert.partialDeepStrictEqual(humanItem, {
          kind: "integration",
          state: "open",
          answer: { approve: true, reject: true },
        });
        assert.partialDeepStrictEqual(agentItem, {
          kind: "goal-registration",
          state: "open",
          answer: { approve: false, reject: false, takeover: true },
        });
        assert.equal(failure.state, "open");
        assert.equal(completion.state, "open");
        assert.deepEqual(
          [humanItem, agentItem, failure, completion].map(classify),
          ["decision", undefined, "failure", "completion"],
        );
        assert.ok(
          items.some(
            ({ subject, state }) =>
              subject.proposalId === registered.id && state === "resolved",
          ),
        );
        assert.equal(
          items.filter((item) => classify(item) === "decision").length,
          1,
        );
      } finally {
        await api.close();
      }
    } finally {
      clearTimeout(timeout);
    }
  },
);

test("operator integration answers honor the human invariant and the CLI diff precondition", async () => {
  using fixture = orchestratorFixture("lo-op-integration-answer-");
  const { root, store } = fixture;
  store.setProjectDefaults({ integration: "agent" }, { kind: "operator" });
  const { reviewed, proposeReviewed } = readFixture(store);
  const { id, digest, humanAnswerRequired } = proposeReviewed();
  assert.equal(humanAnswerRequired, true);
  const items = operatorInbox(
    store,
    projectInbox({ store, target: "/fixture" }),
  );
  assert.partialDeepStrictEqual(
    items.find(({ subject }) => subject.proposalId === id),
    {
      answer: {
        kind: "integration",
        approve: true,
        reject: true,
        title: "Reviewed Task",
      },
    },
  );
  const scan = async () => {};
  assert.deepEqual(
    await answerFromPanel(
      store,
      root,
      { id, digest, decision: "approve" },
      scan,
    ),
    { id, error: { code: "write-failed" } },
  );
  assert.equal(store.getProposal(id)?.status, "pending");
  assert.equal(store.nextApprovedIntegration(), undefined);
  assert.deepEqual(
    await answerFromPanel(
      store,
      root,
      { id, digest, decision: "reject" },
      scan,
    ),
    { id, ok: true },
  );
  assert.equal(store.getTask(reviewed)?.status, "failed");
});

test("operator read projections use scoped durable Task state and safe metadata", () => {
  using state = orchestratorFixture("lo-op-read-");
  const { store } = state;
  const {
    goalId,
    failed,
    reviewed,
    registered,
    execution,
    rejectedPaths,
    finishReviewed,
  } = readFixture(store);
  const summary = operatorGoalList(store, "active")[0]!;
  assert.partialDeepStrictEqual(summary, {
    id: goalId,
    status: "active",
    progress: {
      done: 0,
      total: 3,
      failed: 1,
      running: 1,
      awaitingIntegration: 0,
    },
    estimate: { basis: "current-plan", remainingMs: null },
  });
  assert.deepEqual(operatorGoalList(store, "done"), []);
  assert.deepEqual(
    operatorGoal(store, goalId)?.tasks.map(({ id, stage }) => [id, stage]),
    [
      [failed, "failed"],
      [reviewed, "review"],
      [registered, "registered"],
    ],
  );
  assert.equal(operatorTaskList(store, "missing"), null);
  assert.equal(operatorTask(store, "missing"), null);
  assert.partialDeepStrictEqual(operatorTask(store, failed)!, {
    tokensUsed: 501,
    failure: { code: "path-violation", stage: "running", rejectedPaths },
    executions: [{ id: execution, actor: "Executor", tokens: 501 }],
  });
  assert.doesNotMatch(
    JSON.stringify(operatorTask(store, failed)),
    /must stay private|category/,
  );
  assert.deepEqual(
    Object.keys(operatorTask(store, failed)!.events[0]!).sort(),
    ["at", "kind"],
  );
  const problems = operatorProblems(store);
  assert.equal(problems.length, 2);
  assert.partialDeepStrictEqual(
    problems.find(({ kind }) => kind === "path-violation"),
    {
      goalId,
      taskId: failed,
      canRetry: true,
      rejectedPaths,
    },
  );
  assert.partialDeepStrictEqual(
    problems.find(({ kind }) => kind === "execution-over-budget"),
    {
      goalId,
      taskId: failed,
      executionId: execution,
      title: "Failed Task",
    },
  );
  const planning = store.createExecution({
    goalId,
    actor: "Planner",
    mode: "plan",
    requestedBy: { kind: "host" },
  });
  store.startExecution(planning.id);
  store.finishExecution(planning.id, "succeeded", { tokens: 501 });
  assert.partialDeepStrictEqual(
    operatorProblems(store).find(
      ({ executionId }) => executionId === planning.id,
    ),
    {
      goalId,
      taskId: null,
      title: goal.title,
    },
  );
  finishReviewed();
  assert.equal(operatorGoalList(store)[0]?.progress.done, 1);
  assert.equal(
    typeof operatorGoalList(store)[0]?.estimate.remainingMs,
    "number",
  );
  assert.equal(
    typeof operatorTask(store, registered)?.estimate.remainingMs,
    "number",
  );
  assert.equal(operatorTask(store, reviewed)?.stage, "done");
  store.retryTask(failed, 0);
  assert.equal(operatorTask(store, failed)?.stage, "registered");
  assert.equal(operatorTask(store, failed)?.elapsedMs, 0);
  assert.ok(
    !operatorProblems(store).some(({ kind }) => kind === "path-violation"),
  );

  assert.ok(store.claimTask(registered));
  const blocked = store.createExecution({
    taskId: registered,
    actor: "Executor",
    mode: "task",
    requestedBy: { kind: "host" },
  });
  store.startExecution(blocked.id);
  store.finishExecution(blocked.id, "failed", {
    code: "path-violation",
    rejectedPaths,
    rawAnswer: "exclude execution output",
  });
  const violation = () =>
    operatorProblems(store).filter(({ kind }) => kind === "path-violation");
  assert.partialDeepStrictEqual(violation(), [
    { taskId: registered, executionId: blocked.id, rejectedPaths },
  ]);
  assert.doesNotMatch(JSON.stringify(violation()), /exclude execution output/);
  const legacy = store.createExecution({
    taskId: registered,
    actor: "Executor",
    mode: "task",
    requestedBy: { kind: "host" },
  });
  store.startExecution(legacy.id);
  store.finishExecution(legacy.id, "failed", { code: "path-violation" });
  assert.partialDeepStrictEqual(
    violation().find(({ executionId }) => executionId === legacy.id),
    { taskId: registered, kind: "path-violation" },
  );
  store.failTask(registered, "path-violation", rejectedPaths);
  assert.partialDeepStrictEqual(violation(), [
    { taskId: registered, canRetry: true, rejectedPaths },
  ]);

  const other = readFixture(store);
  assert.equal(
    typeof operatorGoal(store, other.goalId)?.estimate.remainingMs,
    "number",
  );
  assert.equal(
    typeof operatorTask(store, other.registered)?.estimate.remainingMs,
    "number",
  );
});

test("problems drop early path violations after success and disappear when the Goal is discarded", async () => {
  using state = orchestratorFixture("lo-op-problems-");
  const { store } = state;
  const { goalId, failed, registered, startReview, finishReviewed } =
    readFixture(store);
  assert.ok(store.claimTask(registered));
  const startAttempt = () => {
    const { id } = store.createExecution({
      taskId: registered,
      actor: "Executor",
      mode: "task",
      requestedBy: { kind: "host" },
    });
    store.startExecution(id);
    return id;
  };
  const taskProblems = (includeResolved = false) =>
    operatorProblems(store, includeResolved).filter(
      ({ taskId }) => taskId === registered,
    );
  const paths = (attempt: number) => [
    { path: `private/rejected-${attempt}`, symlink: false },
  ];
  for (let attempt = 1; attempt <= 4; attempt++) {
    const executionId = startAttempt();
    const rejectedPaths = paths(attempt);
    store.finishExecution(executionId, "failed", {
      code: "path-violation",
      rejectedPaths,
    });
    assert.partialDeepStrictEqual(taskProblems(), [
      { kind: "path-violation", executionId, rejectedPaths },
    ]);
    if (attempt % 2 === 0) {
      store.failTask(registered, "path-violation", rejectedPaths);
      store.retryTask(registered, attempt / 2 - 1);
      assert.deepEqual(taskProblems(), []);
      assert.ok(store.claimTask(registered));
    }
  }

  const successful = startAttempt();
  assert.deepEqual(taskProblems(), []);
  store.finishExecution(successful, "succeeded", {});
  finishReviewed(registered, startReview(registered));
  assert.equal(store.getTask(registered)?.status, "succeeded");
  assert.deepEqual(taskProblems(), []);
  const latestPaths = paths(4);
  assert.partialDeepStrictEqual(taskProblems(true), [
    { kind: "path-violation", rejectedPaths: latestPaths, canRetry: false },
  ]);

  finishReviewed();
  assert.equal(
    operatorProblems(store).filter(({ taskId }) => taskId === failed).length,
    2,
  );
  await store.discardGoal(goalId, null, async () => {});
  assert.equal(store.getGoal(goalId)?.status, "cancelled");
  assert.deepEqual(operatorProblems(store), []);
  assert.partialDeepStrictEqual(taskProblems(true), [
    { kind: "path-violation", rejectedPaths: latestPaths, canRetry: false },
  ]);
});

test("problem.list uses default reply screening when Planner ask text is present", async () => {
  const problem = {
    kind: "goal-v2-held",
    code: "needs-human",
    title: '{"accessToken":"fixture-access","refreshToken":"fixture-refresh"}',
    plannerAsk: {
      text: '{"expiresAt":1}',
      invocationId: "planner-invocation",
      noteVersion: 2,
    },
  };
  const result = [problem];
  await screenOperatorReadReply("problem.list", result, JSON.stringify(result));
  assert.deepEqual(problem.plannerAsk, { withheld: true });
});

test("operator API keeps default problem.list scans scoped to replies with findings text", async (t) => {
  const { state, options, path } = socketFixture();
  using fixture = state;
  const title = "Check sk-ant-" + "a".repeat(32);
  const { failed } = readFixture(fixture.store, "Legacy title");
  seedLegacyTaskText(fixture.filename, "Legacy title", title);
  const api = await listenOperatorApi(options).catch((error: unknown) => {
    if (
      typeof error === "object" &&
      error &&
      "code" in error &&
      error.code === "EPERM"
    ) {
      t.skip("local sockets are unavailable");
      return null;
    }
    throw error;
  });
  if (!api) return;
  try {
    const client = await operatorClient(path, "");
    try {
      const { result } = await client.request("problem.list");
      assert.partialDeepStrictEqual(result, [{ taskId: failed, title }]);
      assert.ok(
        result.every((row: object) => !Object.hasOwn(row, "reviewFindings")),
      );
    } finally {
      client.socket.destroy();
    }
  } finally {
    await api.close();
  }
});

test("operator API withholds findings without failing problem.list on an unrelated built-in match", async (t) => {
  const { state, options, path } = socketFixture();
  using fixture = state;
  const { store } = fixture;
  const title = "Check sk-ant-" + "a".repeat(32);
  const { failed, reviewed, startReview } = readFixture(store, "Legacy title");
  seedLegacyTaskText(fixture.filename, "Legacy title", title);
  store.finishExecution(startReview(reviewed), "failed", {
    code: "review-concern",
    rawAnswer: "Check the update order.",
  });
  store.failTask(reviewed, "review-concern");
  const api = await listenOperatorApi(options).catch((error: unknown) => {
    if (
      typeof error === "object" &&
      error &&
      "code" in error &&
      error.code === "EPERM"
    ) {
      t.skip("local sockets are unavailable");
      return null;
    }
    throw error;
  });
  if (!api) return;
  try {
    const client = await operatorClient(path, "");
    try {
      const { result } = await client.request("problem.list");
      type Row = { taskId: string; title: string; reviewFindings?: unknown };
      const rows = result as Row[];
      assert.ok(
        rows.some((row) => row.taskId === failed && row.title === title),
      );
      assert.deepEqual(
        rows.find((row) => row.taskId === reviewed)?.reviewFindings,
        { withheld: true },
      );
    } finally {
      client.socket.destroy();
    }
  } finally {
    await api.close();
  }
});

test("operator API withholds findings that fail the complete response scan", async (t) => {
  const { state, options, path } = socketFixture();
  using fixture = state;
  const { store } = fixture;
  const { goalId, failed, reviewed, startReview } = readFixture(store);
  const failReview = (taskId: string, rawAnswer: string) => {
    store.finishExecution(startReview(taskId), "failed", {
      code: "review-concern",
      rawAnswer,
    });
    store.failTask(taskId, "review-concern");
  };
  await store.retryTask(failed, 0);
  failReview(reviewed, "Check the update order.");
  let rejectFindings = false;
  const api = await listenOperatorApi({
    ...options,
    async scan(...sources) {
      if (
        rejectFindings &&
        sources.some((source) =>
          String(source).includes('"reviewFindings":{"text":'),
        )
      )
        throw new Error("fixture rejects findings in the full reply");
    },
  }).catch((error: unknown) => {
    if (
      typeof error === "object" &&
      error &&
      "code" in error &&
      error.code === "EPERM"
    ) {
      t.skip("local sockets are unavailable");
      return null;
    }
    throw error;
  });
  if (!api) return;
  try {
    const client = await operatorClient(path, "");
    try {
      for (const expected of [
        { text: "Check the update order.", masked: false },
        { withheld: true },
      ]) {
        rejectFindings = "withheld" in expected;
        const goal = await client.request("goal.get", { id: goalId });
        assert.deepEqual(goal.result.nextAction.task.reviewFindings, expected);
        const task = await client.request("task.get", { id: reviewed });
        assert.deepEqual(task.result.failure.reviewFindings, expected);
        const problems = await client.request("problem.list");
        assert.partialDeepStrictEqual(problems.result, [
          { kind: "task-failed", taskId: reviewed, reviewFindings: expected },
        ]);
      }
    } finally {
      client.socket.destroy();
    }
  } finally {
    await api.close();
  }

  await store.retryTask(reviewed, 0);
  assert.ok(store.claimTask(failed));
  assert.ok(store.claimTask(reviewed));
  failReview(failed, JSON.stringify({ accessToken: "fixture-access" }));
  failReview(
    reviewed,
    JSON.stringify({
      refreshToken: "fixture-refresh",
      expiresAt: "fixture-expiry",
    }),
  );
  const defaults = await listenOperatorApi(options);
  try {
    const client = await operatorClient(path, "");
    try {
      const { result } = await client.request("problem.list");
      assert.deepEqual(
        result.map((row: { reviewFindings: unknown }) => row.reviewFindings),
        [{ withheld: true }, { withheld: true }],
      );
    } finally {
      client.socket.destroy();
    }
  } finally {
    await defaults.close();
  }
});

test(
  "operator API validates, screens and serves Goal, Task and problem reads",
  { timeout: 5000 },
  async () => {
    const { state, options, path } = socketFixture();
    using fixture = state;
    const { store } = fixture;
    const { goalId, failed, reviewed, rejectedPaths, finishReviewed } =
      readFixture(store);
    const screened: unknown[] = [];
    let reject = false;
    const api = await listenOperatorApi({
      ...options,
      async scan(...sources) {
        if (sources.length === 1) {
          screened.push(JSON.parse(String(sources[0])));
          if (reject) throw new Error("secret must not escape");
        }
      },
    });
    try {
      const client = await operatorClient(path, "");
      for (const { method, params, invalid, check } of [
        {
          method: "goal.list",
          params: { status: "active" },
          invalid: { status: "running" },
          check: (result: unknown) =>
            assert.partialDeepStrictEqual(result, [
              { id: goalId, status: "active" },
            ]),
        },
        {
          method: "goal.get",
          params: { id: goalId },
          invalid: {},
          check: (result: unknown) =>
            assert.partialDeepStrictEqual(result, {
              id: goalId,
              branch: goalBranch(goalId),
              baseCommit: "a".repeat(40),
              scope: goal.scope,
            }),
        },
        {
          method: "task.list",
          params: { goalId },
          invalid: { goalId: 99 },
          check: (result: unknown) =>
            assert.partialDeepStrictEqual(result, [
              { id: failed, stage: "failed" },
              { id: reviewed, stage: "review" },
            ]),
        },
        {
          method: "task.get",
          params: { id: failed },
          invalid: { id: "invalid id" },
          check: (result: unknown) =>
            assert.partialDeepStrictEqual(result, {
              id: failed,
              failure: { rejectedPaths },
            }),
        },
        {
          method: "problem.list",
          params: { includeResolved: true },
          invalid: { includeResolved: "yes" },
          check: (result: unknown) =>
            assert.partialDeepStrictEqual(result, [
              { taskId: failed, kind: "path-violation" },
            ]),
        },
      ]) {
        const { result } = await client.request(method, params);
        check(result);
        assert.deepEqual(screened.pop(), result);
        assert.deepEqual((await client.request(method, invalid)).error, {
          code: "invalid-params",
        });
        reject = true;
        // A refused reply may be rescanned after withholding notes.
        const before = screened.length;
        assert.deepEqual((await client.request(method, params)).error, {
          code: "read-failed",
        });
        assert.ok(screened.length > before);
        screened.length = before;
        reject = false;
      }
      for (const [method, params] of [
        ["goal.get", { id: "missing" }],
        ["task.get", { id: "missing" }],
        ["task.list", { goalId: "missing" }],
      ] as const) {
        assert.deepEqual((await client.request(method, params)).error, {
          code: "not-found",
        });
      }
      assert.deepEqual(
        (await client.request("goal.list", { status: "cancelled" })).result,
        [],
      );
      assert.deepEqual(screened, [[]]);
      finishReviewed();
      await store.discardGoal(goalId, null, async () => {});
      for (const params of [{}, { includeResolved: false }]) {
        assert.deepEqual(
          (await client.request("problem.list", params)).result,
          [],
        );
      }
      assert.partialDeepStrictEqual(
        (await client.request("problem.list", { includeResolved: true }))
          .result,
        [
          { taskId: failed, kind: "path-violation" },
          { taskId: failed, kind: "execution-over-budget" },
        ],
      );
    } finally {
      await api.close();
    }
  },
);

test("operator Task previews pin confirmations and screen scope grants", async () => {
  using fixture = orchestratorFixture("lo-op-task-change-");
  const { store, root } = fixture;
  const { failed, registered } = readFixture(store);
  store.configureHumanReview(
    goalHumanReviewReader(root, () => ["package.json"]),
  );
  const blocked = new Set([
    "fixture-screened",
    JSON.stringify(["private list"]),
    JSON.stringify(["src/a.ts", "src/combined.ts"]),
  ]);
  const scan = async (...sources: readonly (string | Uint8Array)[]) => {
    if (
      sources.some(
        (source) => typeof source === "string" && blocked.has(source),
      )
    )
      throw new Error("blocked");
  };
  const call = (method: Parameters<typeof operatorAction>[2], params: object) =>
    operatorAction(store, root, method, params, { target: "/fixture", scan });
  const confirmation = { error: { code: "confirmation-mismatch" } };
  const withdraw = await call("task.withdrawPreview", { id: registered });
  const { revision } = store.previewWithdrawTask(registered);
  assert.deepEqual(withdraw, {
    result: {
      id: registered,
      ref: "G1-3",
      confirm: "withdraw-task G1-3 0",
      dependents: [],
      goalOutcome: "others-remain",
      revision,
    },
  });
  assert.deepEqual(
    await call("task.withdraw", {
      id: registered,
      confirm: "withdraw-task G1-3 0 ",
      revision,
    }),
    confirmation,
  );
  assert.deepEqual(
    await call("task.withdraw", {
      id: registered,
      confirm: "withdraw-task G1-3 0",
      revision: "0".repeat(64),
    }),
    confirmation,
  );
  assert.deepEqual(
    await call("task.withdraw", {
      id: registered,
      confirm: "withdraw-task G1-3 0",
    }),
    { error: { code: "invalid-params" } },
  );
  assert.deepEqual(
    await call("task.withdraw", {
      id: registered,
      confirm: "withdraw-task G1-3 0",
      revision,
    }),
    {
      result: { id: registered, ref: "G1-3", status: "cancelled" },
    },
  );

  const params = {
    id: failed,
    addedPaths: [
      "src/extra.ts",
      "package.json",
      ".gitmodules",
      "src/nested/.gitattributes",
      ".github/workflows/check.yml",
    ],
    description: "package.json の scripts は変えません",
  };
  const getPreview = async () => {
    const reply = await call("task.supersedePreview", params);
    assert.ok("result" in reply, JSON.stringify(reply));
    return reply.result as TaskSupersedePreview;
  };
  const preview = await getPreview();
  const { id, ...input } = params;
  const storePreview = store.previewSupersedeTask(id, input);
  assert.equal(preview.digest, storePreview.digest);
  assert.equal(preview.confirm, storePreview.confirm);
  blocked.add(JSON.stringify(preview.original.acceptance));
  assert.deepEqual(
    await call("task.supersedePreview", {
      ...params,
      acceptance: ["Different"],
    }),
    {
      error: { code: "scope-grant-credential" },
    },
  );
  blocked.delete(JSON.stringify(preview.original.acceptance));
  assert.partialDeepStrictEqual(preview, {
    ref: "G1-1",
    confirm: `supersede-task G1-1 ${preview.digest.slice(0, 12)}`,
    original: {
      description: "<script>task description</script>",
      acceptance: ["Pass"],
      paths: ["src/a.ts"],
    },
    goalPaths: ["src/"],
    content: { description: params.description, supersedes: failed },
    contradictions: [
      { field: "description", line: params.description, path: "package.json" },
    ],
    addedFiles: [
      { path: "src/extra.ts", humanReview: false, caution: false },
      { path: "package.json", humanReview: true, caution: false },
      { path: ".gitmodules", humanReview: false, caution: true },
      { path: "src/nested/.gitattributes", humanReview: false, caution: true },
      {
        path: ".github/workflows/check.yml",
        humanReview: false,
        caution: true,
      },
    ],
    scopeDelta: {
      addedPaths: params.addedPaths,
      outsideGoalScope: [
        "package.json",
        ".gitmodules",
        ".github/workflows/check.yml",
      ],
    },
  });
  assert.equal(store.getTask(failed)?.status, "failed");
  const pinned = {
    ...params,
    confirm: preview.confirm,
    revision: preview.revision,
  };
  assert.deepEqual(
    await call("task.supersede", { ...pinned, confirm: "wrong" }),
    confirmation,
  );
  store.retryTask(failed, 0);
  assert.ok(store.claimTask(failed));
  store.failTask(failed, "test-failed");
  assert.deepEqual(await call("task.supersede", pinned), confirmation);
  for (const [input, code] of [
    [{ id: failed, addedPaths: ["new/"] }, "scope-grant-directory"],
    [{ id: failed, addedPaths: [".git/config"] }, "scope-grant-invalid"],
    [{ id: failed, addedPaths: [] }, "task-supersede-unchanged"],
    [{ id: failed, addedPaths: [], acceptance: [] }, "task-constraints"],
    [{ ...params, extra: true }, "invalid-params"],
    [{ ...params, acceptance: [0] }, "invalid-params"],
    [{ ...params, description: "fixture-screened" }, "scope-grant-credential"],
  ] as const)
    assert.deepEqual(await call("task.supersedePreview", input), {
      error: { code },
    });

  for (const edit of [
    { description: "fixture-screened" },
    { acceptance: ["private list"] },
    { addedPaths: ["src/combined.ts"] },
  ]) {
    const { id, ...input } = { ...params, ...edit };
    const unscanned = store.previewSupersedeTask(id, input);
    assert.deepEqual(
      await call("task.supersede", {
        id,
        ...input,
        confirm: unscanned.confirm,
        revision: unscanned.revision,
      }),
      { error: { code: "scope-grant-credential" } },
    );
    assert.equal(store.getTask(id)?.status, "failed");
  }
  const fresh = await getPreview();
  assert.equal(fresh.confirm, preview.confirm);
  assert.notEqual(fresh.revision, preview.revision);
  const reply = await call("task.supersede", {
    ...pinned,
    revision: fresh.revision,
  });
  assert.partialDeepStrictEqual(reply, {
    result: {
      id: failed,
      ref: "G1-1",
      status: "cancelled",
      replacementRef: "G1-4",
      digest: preview.digest,
      scopeDelta: preview.scopeDelta,
    },
  });
});

test(
  "operator socket blocks Task changes during shutdown and keeps previews available",
  { timeout: 5000 },
  async () => {
    const { state, options, path } = socketFixture();
    using fixture = state;
    const { failed, registered } = readFixture(fixture.store);
    const api = await listenOperatorApi(options);
    const socket = createConnection(path);
    try {
      const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
      await once(socket, "connect");
      let seq = 0;
      async function request(method: string, params: object) {
        const id = ++seq;
        socket.write(JSON.stringify({ id, method, params }) + "\n");
        const reply = JSON.parse((await lines.next()).value!);
        assert.equal(reply.id, id);
        return reply;
      }
      const input = { id: failed, addedPaths: ["extra.ts"] };
      const replacement = (await request("task.supersedePreview", input))
        .result;
      const withdrawal = (
        await request("task.withdrawPreview", { id: registered })
      ).result;
      assert.ok(replacement && withdrawal);
      assert.deepEqual(
        (await request("settings.setOutputLanguage", { language: "ja" }))
          .result,
        { ok: true },
      );
      await api.stopWrites();
      for (const [method, params] of [
        [
          "task.supersede",
          {
            ...input,
            confirm: replacement.confirm,
            revision: replacement.revision,
          },
        ],
        [
          "task.withdraw",
          {
            id: registered,
            confirm: withdrawal.confirm,
            revision: withdrawal.revision,
          },
        ],
        [
          "task.answerHostCheck",
          {
            taskId: registered,
            revision: 4,
            decision: "approve",
            approvalDigest: "a".repeat(64),
            acknowledgeExposure: true,
          },
        ],
        ["settings.setOutputLanguage", { language: null }],
      ] as const)
        assert.deepEqual((await request(method, params)).error, {
          code: "workplace-stopping",
        });
      assert.deepEqual(
        (await request("task.withdrawPreview", { id: registered })).result,
        withdrawal,
      );
      assert.deepEqual(
        (await request("task.supersedePreview", input)).result,
        replacement,
      );
      assert.deepEqual(
        (await request("settings.getOutputLanguage", {})).result,
        { workplace: "ja", config: null, effective: "ja" },
      );
      assert.equal(fixture.store.getTask(failed)?.status, "failed");
      assert.equal(fixture.store.getTask(registered)?.status, "registered");
    } finally {
      socket.destroy();
      await api.close();
    }
  },
);

test("operator withdrawal rejects confirmation while a dependent remains", async () => {
  using fixture = orchestratorFixture("lo-op-withdraw-dependent-");
  const { store, root } = fixture;
  const { failed, task } = readFixture(store);
  const dependent = task("<img onerror=alert(1)>", [failed]);
  const reply = await operatorAction(store, root, "task.withdrawPreview", {
    id: failed,
  });
  assert.partialDeepStrictEqual(reply, {
    result: {
      confirm: "withdraw-task G1-1 0",
      dependents: [
        {
          id: dependent,
          ref: "G1-4",
          title: "<img onerror=alert(1)>",
          status: "registered",
        },
      ],
      goalOutcome: "others-remain",
    },
  });
  assert.deepEqual(
    await operatorAction(store, root, "task.withdraw", {
      id: failed,
      confirm: "withdraw-task G1-1 0",
      revision: store.previewWithdrawTask(failed).revision,
    }),
    { error: { code: "task-has-dependents" } },
  );
  assert.equal(store.getTask(failed)?.status, "failed");
});

test("operator scope grants reject known directories without a trailing slash", async () => {
  using fixture = orchestratorFixture("lo-op-task-directory-");
  const { store, root } = fixture;
  const repo = join(root, "repository.git");
  const git = (args: string[], input?: string) => {
    const result = spawnSync("/usr/bin/git", args, {
      cwd: root,
      input,
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(["init", "--bare", "--template=", repo]);
  const local = (args: string[], input?: string) =>
    git(["--git-dir", repo, ...args], input);
  const blob = local(["hash-object", "-w", "--stdin"], "fixture");
  const subtree = local(
    ["mktree"],
    `100644 blob ${blob}	a.ts
`,
  );
  const tree = local(
    ["mktree"],
    `040000 tree ${subtree}	src
`,
  );
  const base = local(["commit-tree", tree, "-m", "Fixture"]);
  const { failed: id } = readFixture(store, "Needs a file", base);
  const input = { addedPaths: ["src"] };
  const preview = store.previewSupersedeTask(id, input);
  const error = { error: { code: "scope-grant-directory" } };
  assert.deepEqual(
    await operatorAction(store, root, "task.supersedePreview", {
      id,
      ...input,
    }),
    error,
  );
  assert.deepEqual(
    await operatorAction(store, root, "task.supersede", {
      id,
      ...input,
      confirm: preview.confirm,
      revision: preview.revision,
    }),
    error,
  );
  assert.equal(store.getTask(id)?.status, "failed");
});

test("the operator API supports human memory edits and per-version seen state", async () => {
  using fixture = orchestratorFixture("lo-op-memory-");
  const { store } = fixture;
  const sessionId = store.startSession("Concierge", "test").id;
  const key = "context/example";
  const entry = {
    key,
    summary: "Example",
    tags: ["pinned"],
    body: "Japanese 日本語 body",
  };
  await store.putMemory(entry, { channel: "concierge", sessionId });
  const call = (method: string, params: object) =>
    dispatchPolicy(store, method, params);
  const search = async () => {
    const reply = await call("memory.search", {
      text: "日本語",
      key: "context/",
      tags: { all: ["pinned"] },
    });
    assert.ok(reply && "result" in reply);
    const result = reply.result as MemorySearchResult;
    assert.ok(result.items[0]);
    return result.items[0];
  };
  assert.equal((await search()).unseen, true);
  assert.equal(Object.hasOwn(await search(), "body"), false);
  assert.deepEqual(await call("memory.get", { key }), {
    result: store.getMemory(key),
  });
  assert.deepEqual(await call("memory.markSeen", { key, expectedVersion: 1 }), {
    result: { ok: true },
  });
  assert.equal((await search()).unseen, false);
  assert.deepEqual(await call("memory.put", { ...entry, expectedVersion: 0 }), {
    error: { code: "memory-stale" },
  });
  assert.deepEqual(
    await call("memory.put", {
      ...entry,
      expectedVersion: 1,
      author: "concierge",
    }),
    { error: { code: "invalid-params" } },
  );
  assert.partialDeepStrictEqual(
    await call("memory.put", { ...entry, expectedVersion: 1 }),
    { result: { version: 2 } },
  );
  assert.equal((await search()).author, "human");
  assert.deepEqual(await call("memory.delete", { key, expectedVersion: 1 }), {
    error: { code: "memory-stale" },
  });
  assert.partialDeepStrictEqual(
    await call("memory.delete", { key, expectedVersion: 2 }),
    { result: { version: 3 } },
  );
  assert.deepEqual(await call("memory.get", { key }), { result: null });
});

test("the operator can delete screened memory and acknowledge Concierge deletions of human entries", async () => {
  using fixture = orchestratorFixture("lo-op-memory-recovery-");
  const { store } = fixture;
  const scan = createCredentialScanner(
    { leakPatterns: ["Newly screened"] },
    fixture.root,
    () => {},
  );
  const call = (method: string, params: object) =>
    dispatchPolicy(store, method, params, scan);
  const key = "context/screened";
  const entry = {
    key,
    summary: "Summary",
    tags: ["pinned"],
    body: "Newly screened content",
  };
  const { updatedAt, version } = await store.putMemory(entry, {
    channel: "cli",
  });
  assert.deepEqual(await call("memory.search", {}), {
    result: {
      items: [
        {
          key,
          version,
          updatedAt,
          author: "human",
          withheld: "credential-screening",
        },
      ],
      truncated: false,
    },
  });
  assert.equal(
    store
      .listEvents({ limit: 30 })
      .some(({ kind }) => kind === "memory.search"),
    false,
  );
  assert.deepEqual(await call("memory.get", { key }), {
    error: { code: "credential-leak" },
  });
  assert.partialDeepStrictEqual(
    await call("memory.delete", { key, expectedVersion: version }),
    {
      result: { key, version: 2 },
    },
  );

  const sessionId = store.startSession("Concierge", "test").id;
  const concierge = { channel: "concierge", sessionId } as const;
  const human = await store.putMemory(
    { ...entry, body: "Fresh body" },
    { channel: "cli" },
  );
  const deleted = store.deleteMemory(
    { key, expectedVersion: human.version },
    concierge,
  );
  const agent = await store.putMemory(
    { ...entry, key: "context/agent", body: "Agent body" },
    concierge,
  );
  store.deleteMemory(
    { key: agent.key, expectedVersion: agent.version },
    concierge,
  );
  assert.deepEqual(await call("memory.search", {}), {
    result: { items: [], truncated: false, deletions: [deleted] },
  });
  assert.deepEqual(
    await call("memory.markSeen", {
      key,
      expectedVersion: deleted.version,
      deleted: true,
    }),
    {
      result: { ok: true },
    },
  );
  assert.deepEqual(await call("memory.search", {}), {
    result: { items: [], truncated: false },
  });
});

test("managed terminal keeps clients, replay and input ownership across a recycle", async () => {
  const hub = createConciergeTerminalHub({ managed: true });
  const before = Promise.withResolvers<TerminalExit>();
  const after = Promise.withResolvers<TerminalExit>();
  const received: { method: string; params: { code?: string } | object }[] = [];
  const owner = (event: (typeof received)[number]) => received.push(event);
  const writes: string[] = [];
  const sizes: number[][] = [];
  const terminal = {
    write(input: Uint8Array) {
      writes.push(Buffer.from(input).toString());
    },
    resize(cols: number, rows: number) {
      sizes.push([cols, rows]);
    },
  };
  const border = "─".repeat(conciergeTerminalSize.cols);
  const inputBox = (text = "") =>
    `\x1b[30;1H${border}\r\n❯\u00a0` +
    (text.match(/.{1,116}/gu) ?? [""]).join("\r\n  ") +
    `\x1b[7m \x1b[27m\r\n${border}\r\n  ⏵⏵ auto mode on\r\x1b[2A\x1b[3G`;
  const signalId = "f".repeat(32);
  const onAbortPaste = () => false;
  hub.data(Buffer.from(inputBox() + "\x1b[34;1H❯ 1. Confirm"));
  hub.start({ terminal, finished: before.promise });
  assert.throws(
    () => hub.pasteLifecycleSignal(signalId, onAbortPaste),
    /unavailable/,
  );
  // Erase the menu row and park the cursor on the prompt row again.
  hub.data(Buffer.from("\x1b[2K\x1b[31;3H"));
  assert.equal(hub.canPasteLifecycleSignal, true);
  hub.data(Buffer.from("\x1b[2J\x1b[H"));
  hub.data(Buffer.from(" ".repeat(4100)));
  hub.data(Buffer.from(" Do you want to continue?"));
  // Redraw a valid box above the marker after the long output run.
  hub.data(Buffer.from(inputBox()));
  assert.throws(
    () => hub.pasteLifecycleSignal(signalId, onAbortPaste),
    /unavailable/,
  );
  hub.data(Buffer.from("\x1b[2J" + inputBox() + "\x1b[H"));
  hub.attach(owner);
  hub.data(Buffer.from("old output"));
  hub.write(Buffer.from("draft"));
  assert.throws(
    () => hub.pasteLifecycleSignal(signalId, onAbortPaste),
    /unavailable/,
  );
  hub.write(Buffer.from("\r"));
  hub.data(Buffer.from("sent\x1b[2J" + inputBox()));
  assert.throws(
    () => hub.pasteLifecycleSignal(signalId + "\n", onAbortPaste),
    /signal ID/,
  );
  hub.pasteLifecycleSignal(signalId, onAbortPaste);
  const paste = writes.at(-1)!.slice("\x1b[200~".length, -"\x1b[201~".length);
  hub.data(Buffer.from("\x1b[2J" + inputBox(paste)));
  hub.submitLifecycleSignal();
  hub.beginRecycle();
  assert.equal(hub.status, "terminal-restarting");
  assert.equal(hub.ownsInput(owner), true);
  assert.throws(() => hub.write(Buffer.from("hi")), /terminal-restarting/);
  hub.start({ terminal, finished: after.promise });
  hub.resize(80, 24);
  assert.deepEqual(hub.terminalSize, { cols: 80, rows: 24 });
  assert.deepEqual(sizes, []);
  // The replacement PTY is attached, and its original viewport still fits this box.
  hub.data(Buffer.from("\x1b[2J" + inputBox()));
  before.resolve({ exitCode: null });
  await before.promise;
  hub.finishRecycle();
  assert.equal(hub.status, "ready");
  assert.equal(hub.ownsInput(owner), true);
  assert.equal(hub.canPasteLifecycleSignal, true);
  hub.data(Buffer.from("new output"));
  assert.match(
    Buffer.from(hub.attach(owner), "base64").toString(),
    /old output[\s\S]*Concierge VM restart[\s\S]*new output/,
  );
  assert.deepEqual(
    received
      .filter(({ method }) => method === "concierge.notice")
      .map(({ params }) => params),
    [
      { code: "host-signal" },
      { code: "recycle-started" },
      { code: "recycle-finished" },
    ],
  );
  assert.equal(
    received.some(({ method }) => method === "concierge.exit"),
    false,
  );
  hub.exit({ exitCode: 0 });
  assert.deepEqual(received.at(-1), {
    method: "concierge.exit",
    params: { exitCode: 0 },
  });
});

test("idle terminal replays startup at the attached size and tolerates a failed resize", () => {
  const hub = createConciergeTerminalHub({ managed: true, onDemand() {} });
  const sizes: number[][] = [];
  assert.equal(hub.status, "terminal-idle");
  hub.resize(80, 25);
  hub.prepareOnDemand();
  const attachedSize = hub.terminalSize;
  hub.resize(90, 30);
  assert.deepEqual(hub.terminalSize, { cols: 90, rows: 30 });
  const border = "─".repeat(attachedSize.cols);
  const inputBox = (row: number) =>
    `\x1b[${row};1H${border}\r\n❯\u00a0\x1b[7m \x1b[27m\r\n${border}\x1b[${row + 1};3H`;
  // At 80 columns the menu marker wraps to row 22 and survives erasing row 21.
  hub.data(
    Buffer.from(
      "\x1b[21;1H" +
        " ".repeat(80) +
        "❯ 1. Confirm\x1b[21;1H\x1b[2K" +
        inputBox(23),
    ),
  );
  let ready = false;
  hub.start(
    {
      terminal: {
        write() {},
        resize(cols, rows) {
          sizes.push([cols, rows]);
          throw new Error("PTY closed");
        },
      },
      finished: new Promise(() => {}),
    },
    () => {
      ready = true;
    },
    attachedSize,
  );
  assert.deepEqual(sizes, [[90, 30]]);
  assert.equal(ready, true);
  assert.equal(hub.lifecycleSignalBlock, "dialog-visible");
  // A failed PTY resize keeps the screen at the attached size.
  hub.data(Buffer.from("\x1b[2J" + inputBox(attachedSize.rows - 2)));
  assert.equal(hub.canPasteLifecycleSignal, true);
});

test("idle terminal skips startup resize when attached at the requested size", () => {
  const hub = createConciergeTerminalHub({ managed: true, onDemand() {} });
  let resizeCalls = 0;
  hub.resize(90, 30);
  hub.start(
    {
      terminal: {
        write() {},
        resize() {
          resizeCalls++;
        },
      },
      finished: new Promise(() => {}),
    },
    undefined,
    hub.terminalSize,
  );
  assert.equal(resizeCalls, 0);
  assert.equal(hub.status, "ready");
});

test(
  "operator Concierge lifecycle methods validate parameters and respect write stop",
  { timeout: 5000 },
  async () => {
    const { state, options, path } = socketFixture();
    using _fixture = state;
    let attempts = 0;
    let resets = 0;
    const concierge = {
      state: "stopped",
      automaticSignalEnabled: true,
      errorCode: "concierge-start-failed",
      nextRetryAt: "2026-12-01T12:00:00.000Z",
    } as const;
    const api = await listenOperatorApi({
      ...options,
      conciergeLifecycle: () => concierge,
      restartConcierge: () => {
        attempts++;
        return undefined;
      },
      newConciergeSession: () => {
        resets++;
        return undefined;
      },
    });
    try {
      const client = await operatorClient(path, "");
      try {
        assert.deepEqual(
          (await client.request("activity.get")).result.concierge,
          concierge,
        );
        assert.deepEqual(
          (await client.request("concierge.restart", { force: true })).error,
          { code: "invalid-params" },
        );
        assert.deepEqual(
          (await client.request("concierge.restart")).result,
          {},
        );
        assert.deepEqual(
          (await client.request("concierge.newSession", { force: true })).error,
          { code: "invalid-params" },
        );
        assert.deepEqual(
          (await client.request("concierge.newSession")).result,
          {},
        );
        await api.stopWrites();
        assert.deepEqual((await client.request("concierge.restart")).error, {
          code: "workplace-stopping",
        });
        assert.equal(attempts, 1);
        assert.deepEqual((await client.request("concierge.newSession")).error, {
          code: "workplace-stopping",
        });
        assert.equal(resets, 1);
        assert.deepEqual(
          (await client.request("activity.get")).result.concierge,
          concierge,
        );
      } finally {
        client.socket.destroy();
      }
    } finally {
      await api.close();
    }
  },
);

test(
  "operator can resize an owned idle terminal but rejects resize while restarting",
  { timeout: 5000 },
  async () => {
    const { state, options, path } = socketFixture();
    using _fixture = state;
    const terminal = createConciergeTerminalHub({
      managed: true,
      onDemand() {},
    });
    const sizes: number[][] = [];
    const api = await listenOperatorApi({ ...options, terminal });
    try {
      const client = await operatorClient(path, "");
      try {
        assert.deepEqual((await client.request("concierge.newSession")).error, {
          code: "concierge-new-session-unsupported",
        });
        const size = { cols: 93, rows: 31 };
        assert.deepEqual(
          (await client.request("concierge.resize", size)).error,
          {
            code: "terminal-read-only",
          },
        );
        assert.equal(
          (await client.request("concierge.attach")).result.status,
          "terminal-idle",
        );
        assert.deepEqual(
          (await client.request("concierge.resize", { ...size, rows: 0 }))
            .error,
          { code: "invalid-params" },
        );
        assert.deepEqual(
          (await client.request("concierge.resize", size)).result,
          {},
        );
        terminal.start({
          terminal: {
            write() {},
            resize: (cols, rows) => sizes.push([cols, rows]),
          },
          finished: new Promise(() => {}),
        });
        assert.deepEqual(terminal.terminalSize, size);
        assert.deepEqual(sizes, []);
        terminal.beginRecycle();
        assert.equal((await client.next()).method, "concierge.output");
        assert.deepEqual(await client.next(), {
          method: "concierge.notice",
          params: { code: "recycle-started" },
        });
        assert.deepEqual(
          (await client.request("concierge.resize", { cols: 80, rows: 24 }))
            .error,
          { code: "terminal-restarting" },
        );
        assert.deepEqual(terminal.terminalSize, size);
        assert.deepEqual(sizes, []);
      } finally {
        client.socket.destroy();
      }
    } finally {
      await api.close();
    }
  },
);

test("terminal draft tracking distinguishes editing, controls and observed submit", () => {
  const hub = createConciergeTerminalHub({ managed: true });
  hub.start({
    terminal: { write() {}, resize() {} },
    finished: new Promise(() => {}),
  });
  const write = (data: string) => hub.write(Buffer.from(data));
  const output = () => hub.data(Buffer.from("redraw"));
  const draft = (expected: boolean) =>
    assert.equal(hub.activity.pendingDraft, expected);
  for (const control of [
    "\x1b[I",
    "\x1b[O",
    "\x1b[A",
    "\x1bOD",
    "\x1b",
    "\x1b[<0;10;8M",
    "\x1b[M !!",
    "\x03",
    "\x15",
  ]) {
    write(control);
    draft(false);
  }
  write("本文");
  draft(true);
  for (const newline of ["\x1b\r", "\\\r", "combined\r\n", "abc\rx"]) {
    write(newline);
    output();
    draft(true);
  }
  write("\\");
  write("\r");
  output();
  draft(true);
  write("\x1b");
  write("\r");
  output();
  draft(true);
  write("\r");
  draft(true);
  write("\x1b[I");
  output();
  draft(false);
  write("\x1b[200~\x1b[201~");
  draft(true);
  write("\x1b[200~first\rsecond\x1b[201~");
  write("\x15");
  write("\x7f");
  output();
  draft(true);
  write("追加\r");
  draft(true);
  output();
  draft(false);
  write("\x1b[20");
  write("0~first\r");
  output();
  draft(true);
  write("second\x1b[20");
  write("1~\r");
  draft(true);
  output();
  draft(false);
  write("draft");
  write("\x03");
  draft(false);
});
