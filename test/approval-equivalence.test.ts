import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkRequestConfigurationMatches,
  legacyApprovalRulesMatch,
  mergeAuthorizationCurrent,
} from "../src/generated/domain/Workflow.ts";
import {
  approvalText,
  matchesCheckApprovalBinding,
  validCheckApprovalBinding,
  type CheckApprovalBinding,
} from "../src/local-orchestrator/check-approval.ts";
import {
  carriesMergeQueueApproval,
  carriesStrictMergeQueueApproval,
  decideMergeQueueResult,
  type MergeQueueResult,
} from "../src/local-orchestrator/merge-queue.ts";
import type {
  Connection,
  OrchestratorStore,
} from "../src/local-orchestrator/store.ts";
import {
  v2ApprovedChecks,
  v2CheckApprovalLineage,
  v2CheckGateEvidence,
  v2ChecksCurrent,
  v2MergeApproval,
  v2MergeAuthorization,
  v2MergeTuple,
  v2RebaseApprovalSource,
  type V2Task,
} from "../src/local-orchestrator/workflow-store.ts";
import * as legacy from "./fixtures/approvals-e2d8851e.ts";
import { fixtureGit, initConfigRepo } from "./config-fixture.ts";
import {
  appendLegacyFixtureEvent,
  orchestratorFixture,
} from "./local-orchestrator-fixture.ts";

const base = "a".repeat(40);
const head = "b".repeat(40);
const nextBase = "c".repeat(40);
const nextHead = "d".repeat(40);
const digest = "e".repeat(64);
const rules = "f".repeat(64);
const taskId = "task-1";
const binding = {
  base,
  head,
  checkDefinitionVersion: digest,
  reviewRuleVersion: rules,
};
const state: V2Task = {
  taskId,
  goalId: "goal-1",
  stage: "merge-queue",
  holdReason: null,
  branch: "lo/task-abcd1234",
  baseMainCommit: base,
  candidateCommit: head,
  candidateDigest: digest,
  patchId: "patch",
  journalAttempt: 1,
  prNumber: 7,
  roundTrips: 1,
  collisions: 0,
  workSessionId: null,
  checkDigest: digest,
  revision: 1,
  updatedAt: "2026-12-24T00:00:00Z",
};

const human = { answerer: { kind: "human" }, origin: "cli", action: "approve" };
const rule = {
  answerer: { kind: "rule", rule: "ai-tier" },
  aiReviewRunId: "review-run",
  goalAutoMergeRevision: 10,
};
const versions = {
  reviewRulesVersion: rules,
  checkVersion: digest,
  goalAutoMerge: { method: "squash", revision: 10 },
  tierRule: { mode: "ai-tier" as const, sampleRate: 0 },
};

function events() {
  const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
    Database: new (path: string) => Connection;
  };
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE events (
    id TEXT PRIMARY KEY, subject_id TEXT, kind TEXT, subject_kind TEXT, data TEXT
  ) STRICT`);
  const insert = db.query("INSERT INTO events VALUES (?, ?, ?, ?, ?)");
  return {
    db,
    add(
      kind: string,
      data: unknown,
      id = "approval",
      subject = "task",
      task = taskId,
    ) {
      insert.run(id, task, kind, subject, JSON.stringify(data));
    },
    reset() {
      db.exec("DELETE FROM events");
    },
    [Symbol.dispose]() {
      db.close();
    },
  };
}

test("approval parity: Check pins, raw versions and the invariant boundaries", () => {
  const commits = [
    base,
    head,
    digest,
    base.toUpperCase(),
    "a".repeat(39),
    "a".repeat(41),
    "a".repeat(63),
    "a".repeat(65),
    base + "\n",
    "",
    undefined,
  ];
  const labels = [
    digest,
    rules,
    " version ",
    "",
    " \t\u00a0\ufeff",
    "\u200b",
    null,
    false,
    1,
  ];
  const variants = [binding];
  for (const key of [
    "base",
    "head",
    "checkDefinitionVersion",
    "reviewRuleVersion",
  ] as const)
    for (const value of key === "base" || key === "head" ? commits : labels)
      variants.push({ ...binding, [key]: value } as CheckApprovalBinding);

  for (const current of variants) {
    assert.equal(
      validCheckApprovalBinding(current),
      legacy.validCheckApprovalBinding(current),
      JSON.stringify(current),
    );
    for (const approved of variants)
      assert.equal(
        matchesCheckApprovalBinding(approved, current),
        legacy.matchesCheckApprovalBinding(approved, current),
        JSON.stringify({ approved, current }),
      );
  }
  assert.equal(
    validCheckApprovalBinding({
      ...binding,
      base: [base],
    } as unknown as CheckApprovalBinding),
    false,
  );
  assert.equal(
    legacy.validCheckApprovalBinding({
      ...binding,
      base: [base],
    } as unknown as CheckApprovalBinding),
    true,
  );
});

test("approval parity: queue decisions match for every pin, all results and carry policies", () => {
  const clean = {
    result: "clean",
    ontoMain: base,
    rebasedCommit: head,
    patchIdBefore: "patch",
    patchIdAfter: "patch",
    sameIdentity: true,
  } as const;
  const results: MergeQueueResult[] = [
    clean,
    { ...clean, sameIdentity: false },
    { result: "empty" },
    { result: "conflict", ontoMain: nextBase, files: [], truncated: false },
    { result: "already-applied", ontoMain: nextBase, patchIdBefore: "patch" },
  ];
  const current = { ...binding, patchId: "patch", sameIdentity: true };
  const pins = Object.keys(current).filter((key) => key !== "sameIdentity");
  const approvals = Array.from({ length: 2 ** pins.length }, (_, mask) => ({
    ...current,
    kind: "human",
    ...Object.fromEntries(
      pins.filter((_, bit) => mask & (1 << bit)).map((key) => [key, "stale"]),
    ),
  }));
  const queue = [
    [],
    ...approvals.map((a) => [a]),
    ...approvals.map((a) => [approvals[0]!, a]),
  ];
  for (const result of results)
    for (const entries of queue)
      for (const [carries, previous] of [
        [undefined, undefined],
        [carriesMergeQueueApproval, legacy.carriesMergeQueueApproval],
        [
          carriesStrictMergeQueueApproval,
          legacy.carriesStrictMergeQueueApproval,
        ],
        [() => true, () => true],
        [() => false, () => false],
      ] as const) {
        const facts = {
          approvals: entries,
          versions: { checkDefinition: digest, reviewRule: rules },
        };
        assert.deepEqual(
          decideMergeQueueResult(result, {
            ...facts,
            ...(carries && { carries }),
          }),
          legacy.decideMergeQueueResult(result, {
            ...facts,
            ...(previous && { carries: previous }),
          }),
        );
      }
});

test("approval parity: saved Check approval, retries and rebase lineage", () => {
  using saved = events();
  for (const current of [
    state,
    { ...state, baseMainCommit: nextBase, journalAttempt: 2 },
    { ...state, candidateCommit: nextHead, journalAttempt: 2 },
    {
      ...state,
      baseMainCommit: nextBase,
      candidateCommit: nextHead,
      journalAttempt: 2,
    },
    {
      ...state,
      baseMainCommit: nextBase,
      candidateCommit: nextHead,
      journalAttempt: 3,
    },
  ]) {
    for (const step of [
      undefined,
      { base, candidate: head, attempt: 1 },
      { base, candidate: head, attempt: 2 },
      { base, candidate: head, attempt: 0 },
      {
        base: nextBase,
        candidate: head,
        attempt: 2,
        reason: "clean-rebase",
        to: "check",
      },
      {
        base: nextBase,
        candidate: nextHead,
        attempt: 2,
        reason: "clean-rebase",
        to: "check",
      },
      {
        base: nextBase,
        candidate: nextHead,
        attempt: 3,
        reason: "clean-rebase",
        to: "check",
      },
      {
        base: nextBase,
        candidate: nextHead,
        attempt: 2,
        reason: "clean-rebase",
        to: "ai-review",
      },
      {
        base,
        candidate: nextHead,
        attempt: 2,
        reason: "clean-rebase",
        to: "check",
      },
      {
        base: nextBase,
        candidate: nextHead,
        attempt: 2,
        reason: "manual-update",
        to: "check",
      },
    ]) {
      for (const action of [
        "approve-checks",
        "reject-checks",
        "none",
        "superseded",
      ]) {
        saved.reset();
        if (action !== "none")
          saved.add("task.operator-action", {
            ...human,
            action: action === "superseded" ? "approve-checks" : action,
            checkApproval: binding,
            journalAttempt: 1,
          });
        if (step) saved.add("task.stage-changed", step, "step");
        if (action === "superseded")
          saved.add("task.check-approval-required", {}, "new-request");
        const invalidApprovals: string[] = [];
        assert.deepEqual(
          v2ApprovedChecks(saved.db, current, (id) =>
            invalidApprovals.push(id),
          ),
          legacy.v2ApprovedChecks(saved.db, current),
          JSON.stringify({ current, step, action }),
        );
        assert.deepEqual(
          invalidApprovals,
          [],
          JSON.stringify({ current, step, action }),
        );
        assert.equal(
          v2CheckApprovalLineage(saved.db, current, "approval", binding, 1),
          legacy.v2CheckApprovalLineage(
            saved.db,
            current,
            "approval",
            binding,
            1,
          ),
        );
      }
    }
  }
});

test("approval parity: merge tuples, review provenance, Goal revisions and observations", () => {
  using saved = events();
  for (const decision of [
    human,
    { ...human, origin: "operator-ui" },
    { ...human, origin: "concierge" },
    { ...human, action: "revise" },
    { ...human, answerer: { kind: "rule" } },
    rule,
    { ...rule, answerer: { kind: "rule", rule: "other" } },
    { ...rule, goalAutoMergeRevision: 11 },
  ]) {
    const kind =
      "aiReviewRunId" in decision
        ? "task.rule-approval"
        : "task.operator-action";
    for (const goalAutoMerge of [
      versions.goalAutoMerge,
      { method: "merge", revision: 10 },
      { method: "off", revision: 10 },
      { method: "squash", revision: 11 },
      undefined,
    ])
      for (const observed of [undefined, "approval", "different"])
        for (const collisions of [0, 1])
          for (const unavailable of [false, true])
            for (const tierRule of [
              versions.tierRule,
              { mode: "human-only" as const, sampleRate: 0 },
            ]) {
              saved.reset();
              saved.add(kind, { ...v2MergeTuple(state, rules), ...decision });
              const { goalAutoMerge: _, ...common } = versions;
              const current = {
                ...common,
                tierRule,
                humanPathPolicyUnavailable: unavailable,
                ...(goalAutoMerge && { goalAutoMerge }),
              };
              assert.deepEqual(
                v2MergeApproval(
                  saved.db,
                  { ...state, collisions },
                  current,
                  observed,
                ),
                legacy.v2MergeApproval(
                  saved.db,
                  { ...state, collisions },
                  current,
                  observed,
                ),
                JSON.stringify({ decision, current, observed, collisions }),
              );
            }
  }
  const stale = {
    base: nextBase,
    head: nextHead,
    checkVersion: base,
    reviewRulesVersion: base,
    prNumber: 8,
    journalAttempt: 2,
  };
  const fields = Object.entries(stale);
  for (let mask = 0; mask < 2 ** fields.length; mask++) {
    for (const stage of ["merge-queue", "human-review"] as const) {
      for (const decision of [human, rule]) {
        saved.reset();
        saved.add(
          "aiReviewRunId" in decision
            ? "task.rule-approval"
            : "task.operator-action",
          {
            ...v2MergeTuple(state, rules),
            ...decision,
            ...Object.fromEntries(fields.filter((_, bit) => mask & (1 << bit))),
          },
        );
        assert.deepEqual(
          v2MergeApproval(saved.db, { ...state, stage }, versions),
          legacy.v2MergeApproval(saved.db, { ...state, stage }, versions),
          JSON.stringify({ mask, stage, decision }),
        );
      }
    }
  }
  saved.reset();
  assert.equal(v2MergeApproval(saved.db, state, versions), null);
  assert.equal(legacy.v2MergeApproval(saved.db, state, versions), null);
});

test("approval parity: current Check evidence and human-only merge authorization", () => {
  using saved = events();
  for (const config of [undefined, digest, rules])
    for (const check of [null, "", digest, rules, 0, false] as const) {
      saved.reset();
      if (config)
        saved.add(
          "task.verification-pinned",
          { verificationDigest: config },
          "verification",
        );
      for (const expectedVersion of [undefined, digest, rules]) {
        const configured = {
          checkVersion: check as string | null,
          ...(expectedVersion && { verificationVersion: expectedVersion }),
        };
        assert.equal(
          v2ChecksCurrent(saved.db, state, configured),
          legacy.v2ChecksCurrent(saved.db, state, configured),
          JSON.stringify({ config, configured }),
        );
        const matching = { ...state, checkDigest: configured.checkVersion };
        assert.equal(
          v2ChecksCurrent(saved.db, matching, configured),
          legacy.v2ChecksCurrent(saved.db, matching, configured),
          JSON.stringify({ matching, configured }),
        );
        saved.add(
          "task.operator-action",
          { ...v2MergeTuple(state, rules), ...human },
          "approval",
        );
        assert.deepEqual(
          v2MergeApproval(saved.db, state, { ...versions, ...configured }),
          legacy.v2MergeApproval(saved.db, state, {
            ...versions,
            ...configured,
          }),
        );
        saved.db.query("DELETE FROM events WHERE id = 'approval'").run();
      }
    }

  for (const goalMethod of ["off", "squash", "merge"])
    for (const decision of [undefined, human, rule])
      for (const humanReceipt of ["missing", "current", "stale"]) {
        saved.reset();
        const tuple = v2MergeTuple(state, rules);
        if (decision)
          saved.add(
            "aiReviewRunId" in decision
              ? "task.rule-approval"
              : "task.operator-action",
            { ...tuple, ...decision },
          );
        if (humanReceipt !== "missing")
          saved.add(
            "task.merge-authorized",
            {
              ...human,
              approvalId: "approval",
              method: "squash",
              tuple: {
                ...tuple,
                head: humanReceipt === "current" ? head : nextHead,
              },
            },
            "authorization",
          );
        for (const humanOnly of [true, false]) {
          const current = {
            ...versions,
            goalAutoMerge: { method: goalMethod, revision: 10 },
          };
          const previous = legacy.v2MergeAuthorization(
            saved.db,
            state,
            current,
            undefined,
            humanOnly,
          );
          assert.deepEqual(
            v2MergeAuthorization(
              saved.db,
              state,
              current,
              undefined,
              humanOnly,
            ),
            previous,
            JSON.stringify({ goalMethod, decision, humanReceipt, humanOnly }),
          );
        }
      }
});

test("approval parity: displayed Check configuration and legacy review-rule versions", () => {
  const savedVersions = [undefined, null, "", digest, rules, 0, false, 1, []];
  for (const config of savedVersions)
    for (const savedRules of savedVersions) {
      const request = {
        ...binding,
        configVersion: config as string,
        reviewRuleVersion: savedRules as string,
      };
      assert.equal(
        checkRequestConfigurationMatches(
          approvalText(request.reviewRuleVersion),
          rules,
          approvalText(request.configVersion),
          digest,
        ),
        legacy.checkRequestConfigurationCurrent(request, {}, rules, () => ({
          configVersion: digest,
        })),
        JSON.stringify({ config, savedRules }),
      );
    }

  for (const savedRules of savedVersions) {
    const checkedUnder = savedRules as string | null | undefined;
    const previous = legacy.legacyCheckVersion(versions, checkedUnder, rules);
    const current = legacyApprovalRulesMatch(checkedUnder ?? undefined, rules)
      ? digest
      : null;
    if (savedRules === 0 || savedRules === false) {
      assert.equal(previous, digest);
      assert.equal(current, null);
    } else assert.equal(current, previous, JSON.stringify({ savedRules }));
  }
});

test("approval parity: the final merge precheck reads the current approval and authorization", () => {
  using saved = events();
  for (const ready of [false, true])
    for (const decision of [undefined, human, rule]) {
      saved.reset();
      if (decision)
        saved.add(
          decision === rule ? "task.rule-approval" : "task.operator-action",
          { ...v2MergeTuple(state, rules), ...decision },
        );
      if (ready)
        saved.add("task.merge-ready", { approvalId: "approval" }, "ready");
      const currentApproval = v2MergeApproval(saved.db, state, versions);
      const currentAuthorization = v2MergeAuthorization(
        saved.db,
        state,
        versions,
        currentApproval,
      );
      for (const status of [undefined, "active", "cancelled"])
        for (const approvalId of ["approval", "other"])
          for (const authorizationId of [
            "goal-auto-merge:approval:10",
            "rule:approval:10",
            "other",
          ]) {
            const store = { getGoal: () => (status ? { status } : undefined) };
            assert.equal(
              mergeAuthorizationCurrent(
                status === "active",
                currentApproval?.ready === 1,
                approvalId,
                currentApproval?.id,
                authorizationId,
                currentAuthorization?.id,
              ),
              legacy.canSendMerge(
                saved.db,
                state,
                versions,
                store,
                { id: approvalId },
                { id: authorizationId },
              ),
              JSON.stringify({
                decision,
                ready,
                status,
                approvalId,
                authorizationId,
              }),
            );
          }
    }
});

test("approval parity: configured gate evidence binds Check versions and rejects malformed lists", () => {
  using fixture = orchestratorFixture("approval-gates-");
  const { root, store } = fixture;
  initConfigRepo(root);
  const commit = fixtureGit(root, "rev-parse", "HEAD");
  const current = {
    ...state,
    baseMainCommit: commit,
    candidateCommit: commit,
  };
  store.configureV2MergeVersions(
    () => ({ checkVersion: digest }),
    () => undefined,
  );
  store.configureV2Checks({
    gitDir: join(root, ".git"),
    readLocal: () => ({}),
  });
  const pinned = store.v2PinnedCheckConfiguration(current)!;
  const reviewRuleVersion = store.v2ReviewRulesVersion(current.goalId);
  const evidence = {
    ...binding,
    base: current.baseMainCommit,
    head: current.candidateCommit,
    configVersion: pinned.configVersion,
    reviewRuleVersion,
    approvalRequired: false,
    gates: ["lint"],
    skippedGates: ["unit"],
  };
  assert.equal(store.v2MergeVersions(current).checkVersion, digest);
  const append = (overrides: object) =>
    store.workflowWrite((db, audit) =>
      appendLegacyFixtureEvent(
        db,
        audit.at,
        "task.checks-passed",
        "task",
        taskId,
        {
          ...evidence,
          ...overrides,
        },
      ),
    );
  for (const overrides of [
    {},
    { head: nextHead },
    { checkDefinitionVersion: rules },
    { skippedGates: undefined },
    { skippedGates: null },
    { gates: [] },
    ...[undefined, null, "", 0, false, rules, ["lint"]].flatMap((value) => [
      { configVersion: value },
      { reviewRuleVersion: value },
    ]),
  ]) {
    append(overrides);
    store.workflowRead((db) => {
      const previous = legacy.v2CheckGateEvidence(db, current);
      assert.ok(previous);
      assert.deepEqual(v2CheckGateEvidence(db, current), {
        ...previous,
        skippedGates: previous.skippedGates ?? [],
      });
      assert.equal(
        store.v2MergeVersions(current).checkVersion,
        legacy.checkVersionFromGates(
          previous,
          pinned,
          reviewRuleVersion,
          current,
        ),
        JSON.stringify(overrides),
      );
    });
  }

  for (const overrides of [
    { gates: "lint" },
    { gates: ["lint", false] },
    { skippedGates: "unit" },
    { skippedGates: [1] },
  ]) {
    append(overrides);
    store.workflowRead((db) => {
      const previous = legacy.v2CheckGateEvidence(db, current);
      assert.equal(
        legacy.checkVersionFromGates(
          previous,
          pinned,
          reviewRuleVersion,
          current,
        ),
        digest,
      );
      assert.equal(store.v2MergeVersions(current).checkVersion, null);
      assert.deepEqual(v2CheckGateEvidence(db, current)?.gates, []);
    });
  }
  for (const gates of [undefined, null, 0, false, {}]) {
    append({ gates });
    assert.equal(store.v2MergeVersions(current).checkVersion, null);
  }
});

test("approval parity: the review tier preserves stored Goal-revision invalidation", async () => {
  using fixture = orchestratorFixture("approval-voided-");
  const { store } = fixture;
  const old = new legacy.LegacyApprovalStore();
  const current = store.v2MergeVersions(state);
  const field = "goalAutoMergeRevision";
  const tuple = v2MergeTuple(state, rules);
  for (const [subject, changed, savedTuple, difference] of [
    ["task", undefined, tuple, "same"],
    ["task", null, tuple, "same"],
    ["task", [], tuple, "same"],
    ["task", ["head"], tuple, "same"],
    ["task", [field], tuple, "same"],
    ["task", [field], { ...tuple, base: nextBase }, "same"],
    ["task", [field], { ...tuple, head: nextHead }, "same"],
    ["task", [field], { ...tuple, journalAttempt: "1" }, "same"],
    ["goal", [field], tuple, "same"],
    ["task", [false], tuple, "rejected"],
    ["task", "head", tuple, "rejected"],
    ["task", false, tuple, "legacy-error"],
    ["task", 0, tuple, "legacy-error"],
    ["task", { field }, tuple, "legacy-error"],
  ] as const) {
    store.workflowWrite((db, audit) =>
      appendLegacyFixtureEvent(
        db,
        audit.at,
        "task.approval-invalidated",
        subject,
        taskId,
        { changed, tuple: savedTuple },
      ),
    );
    const tier = await store.evaluateV2ReviewTier(
      state,
      undefined,
      current,
      undefined,
    );
    const voided = tier.reasons.includes("rule-approval-void");
    const previous = () =>
      store.workflowRead((db) => old.v2ApprovalVoided(db, state));
    if (difference === "legacy-error")
      assert.throws(previous, { code: "read-failed" });
    else assert.equal(Boolean(previous()), difference === "same" && voided);
    if (difference !== "same") assert.equal(voided, true);
  }
});

test("approval parity: stored rule approvals compare the Goal revision without coercion", async () => {
  using saved = events();
  const { OrchestratorStore: Store } =
    await import("../src/local-orchestrator/store.ts");
  const current = Store.prototype.v2RuleRevisionChanged;
  const old = new legacy.LegacyApprovalStore();
  for (const kind of ["task.rule-approval", "task.operator-action"])
    for (const revision of [undefined, null, false, 0, 10, 11, "10", [], {}]) {
      saved.reset();
      saved.add(kind, { ...human, goalAutoMergeRevision: revision });
      for (const goalRevision of [0, 10, 11]) {
        assert.equal(
          current(saved.db, state, goalRevision),
          old.v2RuleRevisionChanged(saved.db, state, goalRevision),
          JSON.stringify({ kind, revision, goalRevision }),
        );
      }
    }
});

test("approval parity: rule carry requires the same Check, patch, rules and Goal switch", async () => {
  using saved = events();
  const { OrchestratorStore: Store } =
    await import("../src/local-orchestrator/store.ts");
  const old = new legacy.LegacyApprovalStore();
  const current = Store.prototype.v2CarryApproval;
  const stateAfterRebase = {
    ...state,
    baseMainCommit: nextBase,
    candidateCommit: nextHead,
    journalAttempt: 2,
  };
  const full = {
    ...versions,
    pinnedChecks: {} as NonNullable<
      ReturnType<OrchestratorStore["v2MergeVersions"]>["pinnedChecks"]
    >,
    privateHumanPaths: [],
    humanPathPolicyUnavailable: false,
    goalAutoMerge: {
      ...versions.goalAutoMerge,
      method: "squash" as const,
      source: "goal" as const,
      origin: "cli" as const,
      updatedAt: null,
    },
  };
  for (const changed of [
    {},
    { patchId: "other" },
    { checkVersion: rules },
    { reviewRulesVersion: digest },
    { goalAutoMergeRevision: 9 },
    { aiReviewRunId: undefined },
  ]) {
    saved.reset();
    saved.add("task.rule-approval", {
      ...v2MergeTuple(state, rules),
      ...rule,
      patchId: state.patchId,
      ...changed,
    });
    saved.add(
      "task.base-updated",
      { ...v2MergeTuple(stateAfterRebase, rules), carryApprovalId: "approval" },
      "rebase",
    );
    for (const overrides of [
      {},
      { humanPathPolicyUnavailable: true },
      { pinnedChecks: undefined },
      { goalAutoMerge: { ...full.goalAutoMerge, method: "off" as const } },
      { tierRule: { mode: "human-only" } },
    ]) {
      const inputs = { ...full, ...overrides } as ReturnType<
        OrchestratorStore["v2MergeVersions"]
      >;
      assert.deepEqual(
        current(saved.db, stateAfterRebase, inputs),
        old.v2CarryApproval(saved.db, stateAfterRebase, inputs),
      );
    }
  }
});

test("approval rejection: the listed corrupt saved values only tighten the legacy decision", () => {
  using saved = events();
  const tuple = v2MergeTuple(state, rules);
  const invalidTuples = [
    { base: undefined },
    { base: "bad" },
    { head: undefined },
    { head: "bad" },
    { prNumber: -1 },
    { prNumber: 1.5 },
    { prNumber: Number.MAX_SAFE_INTEGER + 1 },
    { journalAttempt: -1 },
    { journalAttempt: 65 },
    { journalAttempt: 1.5 },
    { journalAttempt: Number.MAX_SAFE_INTEGER + 1 },
    { reviewRulesVersion: "" },
  ];
  for (const invalid of invalidTuples) {
    saved.reset();
    saved.add("task.operator-action", { ...tuple, ...invalid, ...human });
    const current = {
      ...state,
      baseMainCommit: "base" in invalid ? (invalid.base ?? null) : base,
      candidateCommit: "head" in invalid ? (invalid.head ?? null) : head,
      prNumber: invalid.prNumber ?? state.prNumber,
      journalAttempt: invalid.journalAttempt ?? state.journalAttempt,
    };
    if (
      ("base" in invalid && invalid.base === undefined) ||
      ("head" in invalid && invalid.head === undefined)
    ) {
      // Historical tuple equality accepted an explicitly stored null.
      saved.reset();
      saved.add("task.operator-action", {
        ...tuple,
        ...human,
        base: current.baseMainCommit,
        head: current.candidateCommit,
      });
    }
    const configuration = {
      ...versions,
      reviewRulesVersion: invalid.reviewRulesVersion ?? rules,
    };
    assert.ok(
      legacy.v2MergeApproval(saved.db, current, configuration),
      JSON.stringify(invalid),
    );
    assert.equal(
      v2MergeApproval(saved.db, current, configuration),
      null,
      JSON.stringify(invalid),
    );
  }

  for (const [label, tampered, observed, subject] of [
    [
      "missing review run",
      { ...rule, aiReviewRunId: undefined },
      undefined,
      "task",
    ],
    [
      "invalid review run type",
      { ...rule, aiReviewRunId: [] },
      undefined,
      "task",
    ],
    [
      "missing observed Goal revision",
      { ...rule, goalAutoMergeRevision: undefined },
      "approval",
      "task",
    ],
    [
      "invalid observed Goal revision",
      { ...rule, goalAutoMergeRevision: -1 },
      "approval",
      "task",
    ],
    [
      "invalid observed Goal revision type",
      { ...rule, goalAutoMergeRevision: "10" },
      "approval",
      "task",
    ],
    ["approval on a different subject kind", human, undefined, "goal"],
  ] as const) {
    saved.reset();
    saved.add(
      subject === "task" ? "task.rule-approval" : "task.operator-action",
      { ...tuple, ...tampered },
      "approval",
      subject,
    );
    assert.ok(
      legacy.v2MergeApproval(saved.db, state, versions, observed),
      label,
    );
    assert.equal(
      v2MergeApproval(saved.db, state, versions, observed),
      null,
      label,
    );
  }

  saved.reset();
  saved.add("task.operator-action", { ...tuple, ...human });
  const invalidGoal = {
    ...versions,
    goalAutoMerge: { method: "squash", revision: -1 },
  };
  assert.ok(legacy.v2MergeAuthorization(saved.db, state, invalidGoal));
  assert.equal(v2MergeAuthorization(saved.db, state, invalidGoal), null);

  saved.add(
    "task.approval-invalidated",
    { ...tuple, ...human },
    "invalidation",
  );
  assert.ok(legacy.v2MergeApproval(saved.db, state, versions));
  assert.equal(v2MergeApproval(saved.db, state, versions), null);
});

test("approval rejection: malformed Check bindings or anchors cannot be carried via retries", () => {
  using saved = events();
  for (const [label, overrides] of [
    [
      "invalid version",
      { checkApproval: { ...binding, reviewRuleVersion: " " } },
    ],
    ["invalid source base", { checkApproval: { ...binding, base: "" } }],
    ["missing source attempt", { journalAttempt: undefined }],
    ["string source attempt", { journalAttempt: "1" }],
    ["negative source attempt", { journalAttempt: -1 }],
    ["fractional source attempt", { journalAttempt: 0.5 }],
    ["wrong answerer", { answerer: { kind: "rule" } }],
    ["missing origin", { origin: undefined }],
  ] as const) {
    saved.reset();
    saved.add("task.operator-action", {
      ...human,
      action: "approve-checks",
      checkApproval: binding,
      journalAttempt: 1,
      ...overrides,
    });
    if (label === "invalid source base") {
      saved.add(
        "task.stage-changed",
        {
          base: nextBase,
          candidate: nextHead,
          attempt: 2,
          reason: "clean-rebase",
          to: "check",
        },
        "next",
      );
    } else {
      saved.add(
        "task.stage-changed",
        { base, candidate: head, attempt: 2 },
        "next",
      );
    }
    const current =
      label === "invalid source base"
        ? {
            ...state,
            baseMainCommit: nextBase,
            candidateCommit: nextHead,
            journalAttempt: 2,
          }
        : { ...state, journalAttempt: 2 };
    const lapsed: string[] = [];
    assert.ok(legacy.v2ApprovedChecks(saved.db, current), label);
    assert.equal(
      v2ApprovedChecks(saved.db, current, (id) => lapsed.push(id)),
      undefined,
      label,
    );
    assert.deepEqual(lapsed, ["approval"], label);
  }
});

test("approval rejection: a human approval damaged after rebase cannot be rebound", () => {
  using saved = events();
  const rebased = {
    ...state,
    baseMainCommit: nextBase,
    candidateCommit: nextHead,
    journalAttempt: 2,
  };
  for (const [damage, canCarry] of [
    [{}, true],
    [{ humanReasons: "human-review-paths" }, false],
    [{ humanReasons: ["human-review-paths", 1] }, false],
    [{ aiReviewRunId: 7 }, false],
    [{ patchId: 7 }, false],
    [{ origin: "concierge" }, false],
    [{ answerer: { kind: "rule" } }, false],
    [{ head: null }, false],
  ] as const) {
    saved.reset();
    saved.add("task.operator-action", {
      ...v2MergeTuple(state, rules),
      ...human,
      humanReasons: ["human-review-paths"],
      ...damage,
    });
    saved.add(
      "task.base-updated",
      {
        ...v2MergeTuple(rebased, rules),
        carryApprovalId: "approval",
      },
      "rebase",
    );
    assert.ok(legacy.v2RebaseApprovalSource(saved.db, rebased));
    assert.equal(
      Boolean(v2RebaseApprovalSource(saved.db, rebased)),
      canCarry,
      JSON.stringify(damage),
    );
  }
});
