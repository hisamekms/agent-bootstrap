import { createPreviewMethods } from "../spike/operator-ui/preview-fixtures.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activityLabel,
  planningDraft,
  chunkInput,
  clampSize,
  decodeBase64,
  encodeBase64,
  estimateLabel,
  formatDuration,
  formatTimestamp,
  formatTokens,
  pendingDecisions,
  groupProblems,
  isProposal,
  isProposalFiles,
  isProposalFileDiff,
  isProposalFileContent,
  isRef,
  retryCommand,
  settingLabel,
  statusRepository,
  validConciergeActions,
  validGoalRecords,
  validReviewFindings,
  validRetryOffers,
  validProjectInstructions,
  validOutputLanguageSettings,
  validTaskChanges,
  type Activity,
  type PanelInboxItem,
  type Problem,
} from "../src/operator-ui/web/protocol.ts";

test("Workplace accepts bounded review correction metadata", () => {
  const taskRefs = Array.from({ length: 50 }, (_, i) => `G1-${i + 1}`);
  const history = {
    previous: [],
    candidates: [],
    acceptedUnknownVerdictCount: 53,
    acceptedUnknownVerdictTaskCount: 51,
    acceptedUnknownVerdictUnlinkedEventCount: 2,
    acceptedUnknownVerdictTaskRefs: taskRefs,
    acceptedUnknownVerdictThrough: "b3dd9d88-cbae-489f-8d6e-0869c7fbf078",
  };
  const valid = (data: unknown) =>
    validTaskChanges("decision.humanHistory", data);
  assert.equal(valid(history), true);
  for (const counts of [
    { acceptedUnknownVerdictTaskCount: 49 },
    { acceptedUnknownVerdictTaskCount: 52 },
    { acceptedUnknownVerdictUnlinkedEventCount: 3 },
    { acceptedUnknownVerdictUnlinkedEventCount: -1 },
    { acceptedUnknownVerdictUnlinkedEventCount: 1.5 },
    { acceptedUnknownVerdictUnlinkedEventCount: "2" },
    { acceptedUnknownVerdictUnlinkedEventCount: undefined },
  ]) {
    assert.equal(valid({ ...history, ...counts }), false);
  }
  assert.equal(
    valid({
      ...history,
      acceptedUnknownVerdictTaskRefs: [...taskRefs, "G1-51"],
    }),
    false,
  );
  assert.equal(
    valid({
      ...history,
      acceptedUnknownVerdictTaskRefs: ["private fixture", ...taskRefs.slice(1)],
    }),
    false,
  );
  assert.equal(
    valid({ ...history, acceptedUnknownVerdictThrough: "private fixture" }),
    false,
  );
  assert.equal(valid({ ...history, notes: "private fixture" }), false);
});

test("Workplace validates adopted rules and improvement write receipts", () => {
  const rule = {
    id: "a".repeat(64),
    type: "scope-add",
    answer: { kind: "Y" },
    count: 3,
    adoptedAt: "2026-12-12T12:00:00.000Z",
  };
  assert.equal(validTaskChanges("decision.adoptedRules", [rule]), true);
  assert.equal(
    validTaskChanges("decision.adoptedRules", [{ ...rule, adoptedAt: "明日" }]),
    false,
  );
  assert.equal(
    validTaskChanges("decision.adoptedRules", [
      { ...rule, answer: { kind: "other" } },
    ]),
    false,
  );
  for (const method of [
    "decision.markReviewCorrectionsSeen",
    "decision.removeRule",
    "inbox.returnSample",
  ] as const) {
    assert.equal(validTaskChanges(method, {}), true);
    assert.equal(validTaskChanges(method, { detail: "unexpected" }), false);
  }
});

test("Workplace validates Goal records and their Task links", () => {
  const milestone = {
    at: "2026-12-01T08:00:00.000Z",
    tone: "concierge",
    taskRef: "G2-1",
    text: "Concierge retried G2-1",
  };
  const detail = { ref: "G2", tasks: [{ ref: "G2-1" }, { ref: null }] };
  const valid = (record: unknown) =>
    validGoalRecords("goal.get", { ...detail, record });
  assert.equal(valid({ entries: [] }), true);
  assert.equal(valid({ entries: [], unavailable: true }), true);
  assert.equal(
    valid({
      entries: [
        {
          ...milestone,
          note: "n".repeat(1000),
          reason: "First line\nSecond line",
        },
        { ...milestone, reasonWithheld: true },
      ],
      earlierEventsOmitted: true,
    }),
    true,
  );
  assert.equal(valid({ entries: Array(100).fill(milestone) }), true);
  assert.equal(
    valid({ entries: [{ ...milestone, text: "G2-1 を G2-10 に置き換えた" }] }),
    true,
  );
  for (const record of [
    undefined,
    { entries: Array(101).fill(milestone) },
    { entries: [], earlierEventsOmitted: false },
    { entries: [], earlierEventsOmitted: undefined },
    { entries: [], unavailable: false },
    { entries: [], unavailable: undefined },
    { entries: [milestone], unavailable: true },
    { entries: [], unavailable: true, earlierEventsOmitted: true },
    { entries: [], events: [] },
  ])
    assert.equal(valid(record), false);

  for (const change of [
    { at: "2026-12-01T08:00:00+09:00" },
    { at: "2026-42-01T08:00:00.000Z" },
    { tone: "other" },
    { text: "" },
    { text: "t".repeat(501) },
    { text: "retry\u202e" },
    { text: "Retried the Task" },
    { text: "Retried G2-10" },
    { text: "Retried G2-1 and G2-1" },
    { text: "Retried OtherG2-1" },
    { note: "n".repeat(1001) },
    { note: "one\ntwo" },
    { reason: "r".repeat(4097) },
    { reason: "retry\u001b" },
    { reason: "retry\u202e" },
    { reason: undefined },
    { reason: "", reasonWithheld: true },
    { reasonWithheld: false },
    { taskRef: null },
    { taskRef: "G2-01" },
    { taskRef: "G2-1<img" },
    { taskRef: "G2/1" },
    { taskRef: "G2..1" },
    { taskRef: "G2-1\n" },
    { taskRef: "G2-2" },
    { taskRef: "G2" },
    { output: {} },
  ])
    assert.equal(valid({ entries: [{ ...milestone, ...change }] }), false);

  // An older Task can be outside the detail's paged Task list.
  assert.equal(
    validGoalRecords("goal.get", {
      ref: "G2",
      tasks: [],
      record: { entries: [milestone] },
    }),
    true,
  );
  assert.equal(
    validGoalRecords("goal.get", {
      ref: "G21",
      tasks: [{ ref: "G2-1" }],
      record: { entries: [milestone] },
    }),
    false,
  );
});

test("Workplace limits recent Goal events to their compact projection", () => {
  const milestone = {
    at: "2026-12-01T08:00:00Z",
    tone: "success",
    text: "Integrated G2-1",
    goalRef: "G2",
    taskRef: "G2-1",
  };
  const valid = (entries: unknown) =>
    validGoalRecords("goal.recent", { entries });
  const { taskRef: _, ...fields } = milestone;
  const goalMilestone = { ...fields, text: "G2 が完了した" };
  assert.equal(valid([milestone, goalMilestone]), true);
  for (const text of [
    "G20 が完了した",
    "G2-1",
    "G2 G2 が完了した",
    "Goal が完了した",
  ])
    assert.equal(valid([{ ...goalMilestone, text }]), false);
  assert.equal(valid([]), true);
  assert.equal(valid(Array(20).fill(milestone)), true);
  assert.equal(valid(Array(21).fill(milestone)), false);
  assert.equal(
    validGoalRecords("goal.recent", {
      entries: [],
      earlierEventsOmitted: true,
    }),
    false,
  );
  for (const change of [
    { goalRef: "G2-1" },
    { goalRef: "G2/1" },
    { goalRef: "G2..1" },
    { goalRef: "G2<" },
    { tone: "other" },
    { goalRef: "G02" },
    { goalRef: "G2\n" },
    { taskRef: "G20-1" },
    { taskRef: "G1-3", text: "Integrated G1-3" },
    { taskRef: "G2-0" },
    { taskRef: undefined },
    { text: "Integrated\nTask" },
    { text: "Integrated the Task" },
    { note: "extra" },
    { reason: "extra" },
    { reasonWithheld: true },
    { id: "task-id" },
  ])
    assert.equal(valid([{ ...milestone, ...change }]), false);
});

test("preview Goal records and recent events share valid links and order", () => {
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const recent = methods["goal.recent"]({});
  assert.ok(validGoalRecords("goal.recent", recent));
  assert.ok(recent.entries.length >= 8);
  assert.ok(recent.entries.some(({ taskRef }) => taskRef));
  assert.ok(recent.entries.some(({ taskRef }) => !taskRef));
  const newestFirst = (entries: { at: string }[]) =>
    assert.deepEqual(
      entries.map(({ at }) => at),
      entries
        .map(({ at }) => at)
        .sort()
        .reverse(),
    );
  newestFirst(recent.entries);
  for (const goal of methods["goal.list"]({})) {
    const detail = methods["goal.get"]({ id: goal.id });
    assert.ok(validGoalRecords("goal.get", detail), goal.ref);
    newestFirst(detail.record.entries);
  }
  for (const { goalRef, at, text, taskRef } of recent.entries) {
    const detail = methods["goal.get"]({ id: goalRef });
    assert.ok(
      detail.record.entries.some(
        (entry) =>
          entry.at === at &&
          entry.taskRef === taskRef &&
          (!taskRef || entry.text === text),
      ),
    );
  }
});

test("Workplace validates retry override offers on each read surface", () => {
  const retryBeyondLimit = {
    limit: 3,
    retries: 4,
    overrides: 1,
    overrideLimit: 3,
  };
  const task = {
    status: "failed",
    canRetry: false,
    retries: 4,
    retryBeyondLimit,
  };
  const problem = {
    kind: "task-failed",
    canRetry: false,
    expectedRetries: 4,
    retryBeyondLimit,
  };
  const goal = {
    status: "active",
    nextAction: {
      kind: "failed",
      next: "Retry the Task after verification.",
      task: {
        status: "failed",
        retry: null,
        retryBeyondLimit,
        canSupersede: true,
        canWithdraw: true,
        supersedeDraft: true,
        failedAt: "2026-12-04T00:00:00.000Z",
      },
    },
  };
  assert.equal(validRetryOffers("task.get", task), true);
  assert.equal(validRetryOffers("problem.list", [problem]), true);
  assert.equal(validRetryOffers("goal.get", goal), true);
  assert.equal(validRetryOffers("goal.list", [goal]), true);
  for (const invalidTask of [
    { status: "unknown" },
    { status: "registered" },
    { canWithdraw: undefined },
    { canWithdraw: "true" },
    { failedAt: "yesterday" },
    { canSupersede: false },
    { canSupersede: undefined },
    { supersedeDraft: false },
  ]) {
    const invalidGoal = {
      ...goal,
      nextAction: {
        ...goal.nextAction,
        task: { ...goal.nextAction.task, ...invalidTask },
      },
    };
    assert.equal(validRetryOffers("goal.get", invalidGoal), false);
    assert.equal(validRetryOffers("goal.list", [invalidGoal]), false);
  }
  assert.equal(
    validRetryOffers("task.get", { ...task, canRetry: true }),
    false,
  );
  assert.equal(
    validRetryOffers("problem.list", [{ ...problem, expectedRetries: 3 }]),
    false,
  );
  assert.equal(
    validRetryOffers("goal.get", { ...goal, status: "cancelled" }),
    false,
  );
  for (const malformed of [
    null,
    { ...retryBeyondLimit, extra: true },
    { ...retryBeyondLimit, overrides: 3 },
    { ...retryBeyondLimit, overrides: 1.5 },
    { ...retryBeyondLimit, retries: 6 },
    { ...retryBeyondLimit, limit: 0 },
    { retries: 4, overrides: 1, overrideLimit: 3 },
  ]) {
    assert.equal(
      validRetryOffers("task.get", { ...task, retryBeyondLimit: malformed }),
      false,
    );
  }
});

test("Workplace validates Worker note shapes and failure placements", () => {
  const task = (workerNote: unknown, code = "no-changes") => ({
    failure: { code, workerNote },
  });
  const problems = (workerNote: unknown, code = "no-changes") => [
    { kind: "task-failed", code, workerNote },
  ];
  for (const note of [
    null,
    { withheld: true },
    { text: "**Stopped**", masked: false },
  ]) {
    assert.ok(validReviewFindings("task.get", task(note)));
    assert.ok(validReviewFindings("problem.list", problems(note)));
    assert.equal(
      validReviewFindings("task.get", task(note, "candidate-failed")),
      false,
    );
    assert.equal(
      validReviewFindings("problem.list", problems(note, "review-concern")),
      false,
    );
    assert.equal(
      validReviewFindings("goal.get", {
        nextAction: {
          kind: "failed",
          code: "no-changes",
          task: { workerNote: note },
        },
      }),
      true,
    );
    assert.equal(
      validReviewFindings("goal.get", {
        nextAction: {
          kind: "failed",
          code: "review-concern",
          task: { workerNote: note },
        },
      }),
      false,
    );
    assert.equal(
      validReviewFindings("goal.get", {
        nextAction: { kind: "failed", code: "no-changes", workerNote: note },
      }),
      false,
    );
    assert.equal(validReviewFindings("goal.list", [task(note)]), false);
  }
  for (const note of [
    "plain text",
    { withheld: true, text: "extra property" },
    { text: "あ".repeat(6000), masked: false },
    { text: "control\0character", masked: false },
  ]) {
    assert.equal(validReviewFindings("task.get", task(note)), false);
    assert.equal(validReviewFindings("problem.list", problems(note)), false);
  }
});

test("Planner asks are accepted on active Goal details and matching problem rows", () => {
  const problem = {
    kind: "goal-v2-held",
    code: "needs-human",
    goalId: "goal-22",
    holdInboxId: "goal-v2-held:hold-22",
  };
  for (const plannerAsk of [
    {
      text: "どの案にしますか？\nA. 続ける",
      invocationId: "planner-run",
      holdEventId: "hold-22",
      noteVersion: 2,
    },
    { withheld: true },
    { unavailable: true },
  ]) {
    assert.ok(
      validReviewFindings("goal.get", { status: "active", plannerAsk }),
    );
    assert.ok(
      validReviewFindings("problem.list", [{ ...problem, plannerAsk }]),
    );
    assert.equal(
      validReviewFindings("goal.get", { status: "done", plannerAsk }),
      false,
    );
    assert.equal(
      validReviewFindings("problem.list", [
        { ...problem, code: "scan-incomplete", plannerAsk },
      ]),
      false,
    );
  }
  assert.equal(
    validReviewFindings("problem.list", [
      { ...problem, plannerAsk: { text: "missing provenance" } },
    ]),
    false,
  );
});

test("Workplace validates structured Planner ask options, recommendation and bounds", () => {
  const structured = {
    question: "Which plan?",
    options: [
      { label: "A", text: "Keep it." },
      { label: "B", text: "Change it." },
    ],
    recommended: { label: "A", reason: "Keep compatibility." },
    criterionIds: ["criterion-7"],
  };
  const valid = (ask: unknown) =>
    validReviewFindings("goal.get", {
      status: "active",
      plannerAsk: {
        text: "Choose a plan.",
        invocationId: "run",
        holdEventId: "hold-22",
        noteVersion: 2,
        structured: ask,
        criteria:
          ask === structured
            ? [{ id: "criterion-7", text: "Keep compatibility." }]
            : [],
      },
    });
  assert.equal(valid(structured), true);
  assert.equal(
    valid({ ...structured, recommended: null, criterionIds: [] }),
    true,
  );
  for (const ask of [
    null,
    { ...structured, extra: true },
    {
      ...structured,
      options: [
        { ...structured.options[0], extra: true },
        structured.options[1],
      ],
    },
    { ...structured, options: structured.options.slice(0, 1) },
    { ...structured, question: "x".repeat(1025) },
    { ...structured, criterionIds: [7] },
    { ...structured, recommended: { ...structured.recommended, label: "C" } },
  ])
    assert.equal(valid(ask), false);
});

test("Workplace validates bounded Worker scope requests on Task failures", () => {
  const valid = {
    paths: ["package.json", ".github/workflows/ci.yml"],
    reason: { text: "<img src=x onerror=alert(1)>", masked: false },
    observedPaths: ["scripts/check-csv.ts"],
    humanReviewPaths: [".github/workflows/ci.yml"],
  };
  const task = (scopeRequest: unknown, code = "needs-scope") => ({
    status: "failed",
    failure: { code, scopeRequest },
  });
  assert.ok(validReviewFindings("task.get", task(valid)));
  assert.ok(
    validReviewFindings("task.get", task({ paths: valid.paths, reason: null })),
  );
  assert.ok(
    validReviewFindings(
      "task.get",
      task({ ...valid, reason: { withheld: true } }),
    ),
  );
  for (const scopeRequest of [
    null,
    { paths: valid.paths },
    { ...valid, extra: true },
    { ...valid, reason: "plain text" },
    { ...valid, reason: { text: "a".repeat(16_385), masked: false } },
    { ...valid, paths: [] },
    { ...valid, paths: Array.from({ length: 9 }, (_, i) => `file${i}`) },
    { ...valid, paths: ["package.json", 5] },
    { ...valid, paths: ["あ".repeat(1366)] },
    { ...valid, paths: ["src/../package.json"] },
    { ...valid, paths: ["package.json", "PACKAGE.JSON"] },
    { ...valid, observedPaths: Array(21).fill("file") },
    { ...valid, observedPaths: ["a".repeat(257)] },
    { ...valid, observedPaths: [false] },
    { ...valid, humanReviewPaths: Array(9).fill(valid.paths[1]) },
    { ...valid, humanReviewPaths: ["unrequested-file"] },
  ]) {
    assert.equal(validReviewFindings("task.get", task(scopeRequest)), false);
  }
  assert.equal(
    validReviewFindings("task.get", task(valid, "no-changes")),
    false,
  );
  assert.equal(validReviewFindings("task.get", { scopeRequest: valid }), false);
  assert.equal(
    validReviewFindings("task.get", { ...task(valid), status: "running" }),
    false,
  );
  assert.equal(
    validReviewFindings("problem.list", [
      { kind: "task-failed", code: "needs-scope", scopeRequest: valid },
    ]),
    false,
  );
});

test("Workplace validates review findings on each detail surface", () => {
  const goal = (reviewFindings: unknown, code = "review-concern") => ({
    nextAction: { kind: "failed", code, task: { reviewFindings } },
  });
  const task = (reviewFindings: unknown, code = "review-concern") => ({
    failure: { code, reviewFindings },
  });
  const problems = (reviewFindings: unknown, code = "review-concern") => [
    { kind: "task-failed", code, reviewFindings },
  ];
  for (const reviewFindings of [
    null,
    { withheld: true },
    { text: "変更を見直してください。\n1. `src/`", masked: false },
    { text: "［伏せ字］", masked: true },
  ]) {
    assert.equal(validReviewFindings("goal.get", goal(reviewFindings)), true);
    assert.equal(validReviewFindings("task.get", task(reviewFindings)), true);
    assert.equal(
      validReviewFindings("problem.list", problems(reviewFindings)),
      true,
    );
    assert.equal(
      validReviewFindings("goal.list", [goal(reviewFindings)]),
      false,
    );
    assert.equal(
      validReviewFindings(
        "goal.get",
        goal(reviewFindings, "verification-failed"),
      ),
      false,
    );
    assert.equal(
      validReviewFindings(
        "task.get",
        task(reviewFindings, "verification-failed"),
      ),
      false,
    );
    assert.equal(
      validReviewFindings(
        "problem.list",
        problems(reviewFindings, "verification-failed"),
      ),
      false,
    );
  }

  for (const malformed of [
    undefined,
    false,
    "fix",
    [],
    { withheld: "true" },
    { withheld: true, text: "fix" },
    { text: "fix", masked: false, extra: true },
    { text: "fix" },
    { text: "fix", masked: "false" },
    { text: 42, masked: false },
    { text: "", masked: false },
    { text: "要".repeat(5500), masked: false },
    { text: "fix\u001b", masked: false },
  ]) {
    assert.equal(validReviewFindings("goal.get", goal(malformed)), false);
    assert.equal(validReviewFindings("task.get", task(malformed)), false);
    assert.equal(
      validReviewFindings("problem.list", problems(malformed)),
      false,
    );
  }
  assert.equal(
    validReviewFindings("goal.list", [
      { nextAction: { kind: "failed", code: "review-concern", task: {} } },
    ]),
    true,
  );
  assert.equal(
    validReviewFindings("goal.list", [
      { nextAction: { reviewFindings: null } },
    ]),
    false,
  );
  assert.equal(
    validReviewFindings("goal.get", {
      nextAction: {
        kind: "idle",
        code: "review-concern",
        task: { reviewFindings: null },
      },
    }),
    false,
  );
  assert.equal(
    validReviewFindings("problem.list", [
      { kind: "path-violation", code: "review-concern", reviewFindings: null },
    ]),
    false,
  );
});

test("the activity pill reports waiting, queued work and human turns", () => {
  const idle: Activity = {
    running: [],
    queued: [],
    queuedCount: 0,
    yourTurn: 0,
  };
  assert.equal(activityLabel(idle), "AI は待機中");
  assert.equal(
    activityLabel({ ...idle, yourTurn: 1 }),
    "AI は待機中 · あなたの番 1",
  );
  assert.equal(
    activityLabel({ ...idle, queuedCount: 2 }),
    "AI は待機中 · 順番待ち 2",
  );
  assert.equal(
    activityLabel({
      ...idle,
      queuedCount: 2,
      yourTurn: 3,
      running: [
        {
          id: "exec",
          status: "running",
          actor: "Executor",
          mode: "task",
          goalId: "goal",
          goalRef: "G1",
          goalTitle: "Goal",
          taskId: "task",
          taskRef: "G1-1",
          taskTitle: "Task",
          startedAt: "2026-11-26T00:00:00Z",
          slow: null,
        },
      ],
    }),
    "実行中 1 · 順番待ち 2 · あなたの番 3",
  );
  assert.equal(
    planningDraft("G12", "ログを見やすくする"),
    "G12「ログを見やすくする」が承認されました。Task に分けてください。",
  );
});

test("only canonical Goal and Task refs pass protocol validation", () => {
  for (const value of ["G1", "G123", "G1-1", "G123-456"])
    assert.equal(isRef(value), true);
  for (const value of [
    null,
    "",
    "g1",
    "G0",
    "G01",
    "G1-0",
    "G1-01",
    "G1-2-3",
    "G1\n",
  ])
    assert.equal(isRef(value), false);
});

test("connection metadata only accepts a project and a relative repository path", () => {
  assert.equal(statusRepository({ counts: {} }), null);
  for (const repositoryPath of [".", "Team/Repository"])
    assert.deepEqual(statusRepository({ project: "demo", repositoryPath }), {
      project: "demo",
      repositoryPath,
    });
  for (const repositoryPath of [
    undefined,
    "/repo",
    "../repo",
    "a/../repo",
    "a//b",
    "",
  ])
    assert.throws(
      () => statusRepository({ project: "demo", repositoryPath }),
      /invalid-response/,
    );
});

test("proposal messages reject malformed field markers, controls, and review evidence", () => {
  const details = {
    id: "proposal",
    digest: "a".repeat(64),
    status: "pending",
    kind: "integration",
    gate: "integration",
    effectivePolicy: "human",
    policySource: "default",
    loosening: [],
    origin: { kind: "host" },
    changedPaths: ["a.txt"],
    changedFiles: 1,
    changedLines: null,
    diffStat: "stat\n",
    budgets: { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 },
    pathViolations: [],
    reviewExecutionId: "review",
    modelText: { verdict: "pass", findings: { withheld: true } },
  };
  assert.ok(isProposal(details));
  const approvalFailure = {
    code: "instruction-layer-invalid",
    next: "Fix AGENTS.md on the target's main through human review, then retry.",
  };
  assert.ok(isProposal({ ...details, approvalFailure }));
  assert.ok(!isProposal({ ...details, status: "approved", approvalFailure }));
  assert.ok(
    !isProposal({
      ...details,
      approvalFailure: { ...approvalFailure, code: "host-error" },
    }),
  );
  assert.ok(
    !isProposal({
      ...details,
      approvalFailure: { ...approvalFailure, next: "first\nsecond" },
    }),
  );
  const scopeException = {
    ...details,
    effectivePolicy: "human",
    policySource: "invariant",
    invariant: "scope-exception",
    humanAnswerRequired: true,
    changedPaths: ["outside.ts"],
  } as const;
  assert.ok(isProposal(scopeException));
  assert.equal(
    settingLabel({
      policy: scopeException.effectivePolicy,
      source: scopeException.policySource,
      invariant: scopeException.invariant,
    }),
    "Goal の範囲外に関わる変更は人が判断します。",
  );
  assert.ok(
    isProposal({
      ...details,
      modelText: { verdict: "pass", findings: "First\nSecond" },
    }),
  );
  const masked = {
    ...details,
    diffStat: " ［伏せ字］ | 1 +\n",
    maskedFields: ["diffStat"],
  };
  assert.ok(isProposal(masked));
  for (const fields of [
    [],
    ["diffStat", "diffStat"],
    ["changedPaths"],
    ["findings"],
    ["unexpected"],
    "changedPaths",
  ])
    assert.ok(!isProposal({ ...masked, maskedFields: fields }));
  assert.ok(
    !isProposal({
      ...details,
      changedPaths: ["a/［伏せ字］.txt"],
      maskedFields: ["changedPaths"],
    }),
  );
  for (const replacement of [
    { changedFiles: 2 },
    { changedLines: -1 },
    { changedPaths: ["a\nb.txt"] },
    { reviewExecutionId: null },
    { ruleName: "First\nSecond" },
    { modelText: { verdict: "revise", findings: null } },
    { modelText: { verdict: "pass", findings: "First\nwith\u202econtrols" } },
    {
      modelText: {
        verdict: "pass",
        findings: { withheld: true, text: "extra" },
      },
    },
  ])
    assert.ok(!isProposal({ ...details, ...replacement }));
});

test("a pending Task proposal can report the expected Bun toolchain", () => {
  const details = {
    id: "proposal",
    digest: "a".repeat(64),
    status: "pending",
    kind: "task",
    gate: "task-registration",
    effectivePolicy: "human",
    policySource: "default",
    loosening: [],
    origin: { kind: "operator" },
    paths: ["src/"],
    pathViolations: [],
    actor: "Executor",
    profile: "bun",
    expectedToolchainProfile: "bun-glibc",
    diffStat: null,
    budgets: { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 },
    modelText: { description: "", acceptance: ["Pass"] },
  };
  assert.ok(isProposal(details));
  assert.ok(!isProposal({ ...details, expectedToolchainProfile: "base" }));
});

test("base64 preserves all byte values and split UTF-8 sequences", () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
  assert.equal(encodeBase64(bytes), Buffer.from(bytes).toString("base64"));
  assert.deepEqual(decodeBase64(encodeBase64(bytes)), bytes);
  assert.deepEqual(decodeBase64(""), new Uint8Array());
  assert.throws(() => decodeBase64("!"));

  const utf8 = new TextEncoder().encode("猫");
  assert.deepEqual(
    decodeBase64(encodeBase64(utf8.subarray(0, 1))),
    utf8.subarray(0, 1),
  );
  assert.deepEqual(
    decodeBase64(encodeBase64(utf8.subarray(1))),
    utf8.subarray(1),
  );
});

test("panel shows one rounded estimate with the current-plan qualification", () => {
  assert.equal(estimateLabel(null), "");
  assert.equal(estimateLabel(0), "");
  assert.equal(estimateLabel(1), "あと約 1 分（現時点の計画では）");
  assert.equal(estimateLabel(120_001), "あと約 2 分（現時点の計画では）");
});

test("panel formats timestamps in local time or as recent ages", () => {
  const date = new Date(2026, 10, 25, 9, 40, 34, 4);
  const at = date.toISOString();
  const now = date.getTime();
  assert.equal(formatTimestamp(at, now), "たった今");
  assert.equal(formatTimestamp(at, now + 8 * 60_000), "8 分前");
  assert.equal(formatTimestamp(at, now + 86_400_000), "11/25 09:40");
  assert.equal(formatTimestamp(at, now - 1), "11/25 09:40");
  assert.equal(formatTimestamp(null, now), "—");
});

test("panel formats whole minutes and groups token counts", () => {
  assert.equal(formatDuration(59_999), "1 分未満");
  assert.equal(formatDuration(60_000), "1 分");
  assert.equal(formatDuration(245_000), "4 分");
  assert.equal(formatDuration(1_800_000), "30 分");
  assert.equal(
    `${formatTokens(22_140)} / ${formatTokens(200_000)}`,
    "22,140 / 200,000",
  );
  assert.equal(formatTokens(null), "—");
});

test("input chunks preserve bytes and fit the 16 KiB decoded limit", () => {
  const limit = 16 * 1024;
  const bytes = Uint8Array.from(
    { length: limit * 2 + 1 },
    (_, index) => index % 251,
  );
  const chunks = [...chunkInput(bytes)];
  assert.deepEqual(
    chunks.map((chunk) => chunk.length),
    [limit, limit, 1],
  );
  assert.deepEqual(
    Buffer.concat(chunks.map((chunk) => decodeBase64(encodeBase64(chunk)))),
    Buffer.from(bytes),
  );
  assert.deepEqual([...chunkInput(new Uint8Array())], []);
  assert.deepEqual(
    [...chunkInput(bytes.subarray(0, limit))].map((chunk) => chunk.length),
    [limit],
  );
});

test("resize uses integer dimensions within the host limits", () => {
  assert.deepEqual(clampSize(80, 24), { cols: 80, rows: 24 });
  assert.deepEqual(clampSize(80.9, 24.9), { cols: 80, rows: 24 });
  assert.deepEqual(clampSize(0, -2), { cols: 20, rows: 5 });
  assert.deepEqual(clampSize(501, 201), { cols: 500, rows: 200 });
  assert.deepEqual(clampSize(Number.NaN, Number.POSITIVE_INFINITY), {
    cols: 20,
    rows: 200,
  });
});

function inboxItem(
  kind: PanelInboxItem["kind"],
  extra: Partial<PanelInboxItem> = {},
): PanelInboxItem {
  return {
    id: kind,
    kind,
    weight: "action",
    state: "open",
    title: kind,
    at: null,
    subject: {},
    next: "agent-bootstrap inbox",
    ...extra,
  };
}

test("decision cards keep unresolved approvals and checklist actions in host order", () => {
  const task = inboxItem("task-registration", { state: "seen" });
  const integration = inboxItem("integration");
  const checklist = inboxItem("secret-test-required");
  const rows = [
    inboxItem("task-running", { weight: "info" }),
    task,
    inboxItem("execution-over-budget"),
    inboxItem("goal-registration", { state: "resolved" }),
    integration,
    inboxItem("task-failed"),
    checklist,
  ];
  assert.deepEqual(pendingDecisions(rows), [task, integration, checklist]);
});

test("problem cards group each Task's reports and keep unrelated reports distinct", () => {
  const failed = {
    at: "2026-11-26T00:00:00.000Z",
    goalId: "goal",
    taskId: "task",
    ref: "G1-1",
    goalRef: "G1",
    taskRef: "G1-1",
    title: "Task",
    kind: "task-failed",
    code: "unknown",
    canRetry: true,
    detail: "Task failed",
    canWithdraw: false,
    canSupersede: false,
  } as const satisfies Problem;
  const over = {
    at: "2026-11-26T00:00:00.000Z",
    goalId: "goal",
    taskId: "task",
    ref: "G1-1",
    goalRef: "G1",
    taskRef: "G1-1",
    title: "Task",
    kind: "execution-over-budget",
    executionId: "one",
    detail: "Budget exceeded",
  } as const satisfies Problem;
  const other = { ...over, taskId: null, executionId: "two" };
  const third = { ...over, taskId: null, executionId: "three" };
  assert.deepEqual(groupProblems([over, other, failed, third]), [
    [over, failed],
    [other],
    [third],
  ]);
});

test("the retry action copies the host's target-qualified CLI command for the same Task", () => {
  const command = `agent-bootstrap --target '/project with spaces' retry-task task-full-id`;
  const failure = inboxItem("task-failed", {
    subject: { taskId: "task-full-id" },
    next: command,
  });
  assert.equal(retryCommand("task-full-id", [failure]), command);
  assert.equal(retryCommand("task", [failure]), undefined);
  assert.equal(
    retryCommand("task-full-id", [{ ...failure, state: "resolved" }]),
    undefined,
  );
  assert.equal(
    retryCommand("task-full-id", [
      { ...failure, next: "agent-bootstrap show task-full-id" },
    ]),
    undefined,
  );
});

test("Workplace validates Task change previews, receipts, and retirement fields", () => {
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const { taskId: id, goalId } = methods["problem.list"]({})[0]!;
  assert.ok(id && goalId);
  const supersedeParams = {
    id,
    addedPaths: ["package.json"],
    description: "Do not change package.json",
    acceptance: ["Changes only under spec/"],
  };
  const preview = methods["task.supersedePreview"](supersedeParams);
  const withdraw = methods["task.withdrawPreview"]({ id });
  const descriptionWarning = {
    field: "description",
    line: preview.content.description,
    path: "package.json",
  };
  const acceptanceWarning = {
    field: "acceptance",
    index: 0,
    line: preview.content.acceptance[0],
    path: "package.json",
  };
  assert.deepEqual(preview.contradictions, [
    descriptionWarning,
    acceptanceWarning,
  ]);
  assert.equal(validTaskChanges("task.supersedePreview", preview), true);
  assert.equal(validTaskChanges("task.withdrawPreview", withdraw), true);
  assert.equal(
    validTaskChanges("task.withdrawPreview", {
      ...withdraw,
      dependents: [
        {
          id: "pending",
          ref: null,
          title: "<img onerror=x>",
          status: "pending",
        },
      ],
      goalOutcome: "others-remain",
    }),
    true,
  );
  for (const change of [
    { confirm: preview.confirm + " " },
    { revision: null },
    {
      addedFiles: [
        { path: "package.json", humanReview: "true", caution: false },
      ],
    },
    { addedFiles: [{ path: "other", humanReview: true, caution: false }] },
    {
      addedFiles: [
        { path: "package.json", humanReview: true, caution: "true" },
      ],
    },
    { original: { ...preview.original, paths: [false] } },
    { goalPaths: [] },
    { content: { ...preview.content, profile: "invalid" } },
    { scopeDelta: { ...preview.scopeDelta, outsideGoalScope: 1 } },
    { contradictions: undefined },
    { contradictions: Array(33).fill(descriptionWarning) },
    { contradictions: [{ ...descriptionWarning, field: "title" }] },
    { contradictions: [{ ...descriptionWarning, path: "README.md" }] },
    { contradictions: [{ ...descriptionWarning, index: 0 }] },
    { contradictions: [{ ...descriptionWarning, line: " " }] },
    { contradictions: [{ ...acceptanceWarning, index: 1 }] },
    { contradictions: [{ ...acceptanceWarning, extra: true }] },
  ])
    assert.equal(
      validTaskChanges("task.supersedePreview", { ...preview, ...change }),
      false,
    );
  for (const change of [
    { goalOutcome: "unexpected" },
    { revision: "not-a-digest" },
    { confirm: "withdraw-task G8-1 0" },
    {
      dependents: [
        { id: "pending", ref: null, title: "Task", status: "registered" },
      ],
    },
  ])
    assert.equal(
      validTaskChanges("task.withdrawPreview", { ...withdraw, ...change }),
      false,
    );
  const task = methods["task.get"]({ id });
  const problem = methods["problem.list"]({})[0]!;
  assert.equal(validTaskChanges("task.get", task), true);
  const round = { round: 1, verdict: "concern" };
  for (const fields of [
    { failure: "infrastructure", runtimeCode: "invalid-input" },
    { failure: "no-result", runtimeCode: "output-limit" },
    {},
  ])
    assert.equal(
      validTaskChanges("task.get", {
        ...task,
        verificationRounds: [{ ...round, ...fields }],
      }),
      true,
    );
  for (const fields of [
    { failure: "unknown" },
    { runtimeCode: "unsafe code" },
    { runtimeCode: "x".repeat(49) },
    { runtimeCode: null },
  ])
    assert.equal(
      validTaskChanges("task.get", {
        ...task,
        verificationRounds: [{ ...round, ...fields }],
      }),
      false,
    );
  assert.equal(
    validTaskChanges("task.get", { ...task, canSupersede: undefined }),
    false,
  );
  assert.equal(
    validTaskChanges("task.get", { ...task, status: "running" }),
    false,
  );
  assert.equal(validTaskChanges("problem.list", [problem]), true);
  assert.equal(
    validTaskChanges("problem.list", [{ ...problem, resolved: true }]),
    false,
  );
  assert.equal(
    validTaskChanges("problem.list", [{ ...problem, canWithdraw: "yes" }]),
    false,
  );

  const receipt = methods["task.supersede"]({
    ...supersedeParams,
    confirm: preview.confirm,
    revision: preview.revision,
  });
  assert.equal(validTaskChanges("task.supersede", receipt), true);
  assert.equal(
    validTaskChanges("task.supersede", { ...receipt, replacementRef: "G1" }),
    false,
  );
  const detail = methods["goal.get"]({ id: goalId });
  assert.equal(validTaskChanges("goal.get", detail), true);
  assert.equal(
    validTaskChanges("goal.get", {
      ...detail,
      progress: { ...detail.progress, retired: 10 },
    }),
    false,
  );
  const source = detail.tasks.find((task) => task.id === id)!;
  assert.equal(
    validTaskChanges("task.list", [{ ...source, status: "failed" }]),
    false,
  );
  assert.equal(
    validTaskChanges("task.list", [
      { ...source, retired: { kind: "superseded", replacement: null } },
    ]),
    false,
  );
  assert.equal(
    validTaskChanges("task.list", [
      { ...source, supersedes: { id: "id", ref: false } },
    ]),
    false,
  );
  const replacement = methods["task.withdrawPreview"]({
    id: receipt.replacementTaskId,
  });
  const cancelled = methods["task.withdraw"]({
    id: replacement.id,
    confirm: replacement.confirm,
    revision: replacement.revision,
  });
  assert.equal(validTaskChanges("task.withdraw", cancelled), true);
  assert.equal(
    validTaskChanges("task.withdraw", { ...cancelled, status: "failed" }),
    false,
  );
});

test("Only Task detail carries model draft text and failed problem rows carry its flag", () => {
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const problem = methods["problem.list"]({}).find(
    (row) => row.kind === "task-failed" && row.canSupersede,
  )!;
  assert.ok(problem.taskId);
  const task = methods["task.get"]({ id: problem.taskId });
  const draft = {
    description: "<b>multiline</b>\ntext",
    acceptance: ["Pass"],
    addedFiles: ["package.json"],
    at: "2026-11-30T01:02:03.000Z",
  };
  const validDraft = (supersedeDraft: unknown) =>
    validTaskChanges("task.get", { ...task, supersedeDraft });
  assert.equal(validDraft(draft), true);
  assert.equal(
    validDraft({ ...draft, conciergeRefusal: "outside-goal-scope" }),
    true,
  );
  assert.equal(validDraft({ addedFiles: [], at: draft.at }), true);
  for (const invalid of [
    true,
    null,
    { ...draft, digest: "unexpected" },
    { ...draft, conciergeRefusal: "unexpected" },
    { ...draft, at: 1 },
    { ...draft, addedFiles: undefined },
    { ...draft, addedFiles: [1] },
    { ...draft, addedFiles: Array.from({ length: 9 }, () => "file") },
    { ...draft, description: [] },
    { ...draft, acceptance: [1] },
    { ...draft, acceptance: Array.from({ length: 33 }, () => "Pass") },
  ])
    assert.equal(validDraft(invalid), false);
  assert.equal(
    validTaskChanges("task.get", {
      ...task,
      status: "registered",
      supersedeDraft: draft,
    }),
    false,
  );
  assert.equal(
    validTaskChanges("problem.list", [{ ...problem, supersedeDraft: true }]),
    true,
  );
  assert.equal(
    validTaskChanges("problem.list", [
      { ...problem, kind: "path-violation", supersedeDraft: true },
    ]),
    true,
  );
  for (const invalid of [
    { ...problem, supersedeDraft: false },
    { ...problem, supersedeDraft: draft },
    { ...problem, supersedeDraft: true, canSupersede: false },
  ])
    assert.equal(validTaskChanges("problem.list", [invalid]), false);
});

test("proposal path validators accept the escaped form of U+3164", () => {
  const preview = createPreviewMethods(
    () => {},
    () => {},
  );
  const id = "proposal-import-integration";
  const list = preview["proposal.files"]({ id });
  const file = list.files[0]!;
  const params = { id, path: String(file.path) };
  const diff = preview["proposal.fileDiff"](params);
  const content = preview["proposal.fileContent"](params);
  for (const [path, accepted] of [
    ["src/path\\u3164", true],
    ["src/path\u3164", false],
  ] as const) {
    assert.equal(
      isProposalFiles({
        ...list,
        files: [{ ...file, path, ...(accepted && { escapedPath: true }) }],
      }),
      accepted,
    );
    assert.equal(isProposalFileDiff({ ...diff, path }), accepted);
    assert.equal(isProposalFileContent({ ...content, path }), accepted);
  }
});

test("proposal file validators accept escaped previews, binary patches, and withholding flags", () => {
  const preview = createPreviewMethods(
    () => {},
    () => {},
  );
  const id = "proposal-import-integration";
  const list = preview["proposal.files"]({ id });
  const file = list.files[0]!;
  assert.equal(typeof file.path, "string");
  const path = String(file.path);
  const diff = preview["proposal.fileDiff"]({ id, path });
  const content = preview["proposal.fileContent"]({ id, path });
  assert.equal(
    isProposalFiles({
      ...list,
      files: [{ ...file, path: "src/control\\u0009", escapedPath: true }],
    }),
    true,
  );
  assert.equal(
    isProposalFiles({
      ...list,
      files: [{ ...file, oldMode: "n/a" }],
    }),
    false,
  );
  assert.equal(
    isProposalFileDiff({
      ...diff,
      binary: true,
      patch: "@@ -1 +1 @@\n-\\u0000\n+\\ufe0f\n",
      invalidUtf8: true,
      crlf: true,
    }),
    true,
  );
  assert.equal(
    isProposalFileDiff({ ...diff, binary: true, patch: null }),
    false,
  );
  assert.equal(isProposalFileDiff({ ...diff, patch: "\ufe0f" }), false);
  assert.equal(
    isProposalFileContent({
      ...content,
      content: { withheld: true },
      size: 9 * 1024 * 1024,
      tooLarge: true,
    }),
    true,
  );
  assert.equal(isProposalFileContent({ ...content, tooLarge: true }), false);
});

test("Workplace validates carried-over host-check provenance, paths and pin evidence", () => {
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const proposal = methods["proposal.get"]({ id: "proposal-host-check-2" });
  assert.ok(proposal.kind === "host-check");
  const carriedOver = {
    sourceProposalId: "old-gate",
    sourceApprovalId: "old-answer",
    approvedAt: "2026-12-01T08:00:00.000Z",
    approver: { kind: "human", channel: "operator-ui" },
  };
  const check = proposal.checks[0]!;
  const carryOver = {
    pathsDigest: "a".repeat(64),
    executableSha256: "b".repeat(64),
    executablePath: "/fixture/check",
    environmentArchiveDigest: null,
    protectedPathsDigest: "c".repeat(64),
    since: {
      proposalId: "old-gate",
      changedPaths: [],
      truncated: true,
      declarationChanged: false,
      executableChanged: false,
      keychainChanged: false,
      environmentChanged: false,
      protectedPathsChanged: true,
    },
  };
  const evidence = (value: unknown) => ({
    ...proposal,
    carriedOver,
    checks: [{ ...check, carryOver: value }],
  });
  assert.ok(isProposal(evidence(carryOver)));
  for (const invalid of [
    { ...carryOver, executablePath: "relative/check" },
    { ...carryOver, environmentArchiveDigest: "bad" },
    { ...carryOver, protectedPathsDigest: false },
    { ...carryOver, since: { ...carryOver.since, environmentChanged: null } },
    { ...carryOver, since: { ...carryOver.since, protectedPathsChanged: 1 } },
  ])
    assert.equal(isProposal(evidence(invalid)), false);
  assert.equal(
    isProposal({
      ...evidence(carryOver),
      carriedOver: { ...carriedOver, sourceApprovalId: null },
    }),
    false,
  );

  const event = {
    ...carriedOver,
    proposalId: "new-gate",
    changedPaths: ["outside/one", "outside/two"],
    truncated: true,
  };
  const task = {
    status: "awaiting-host-check",
    canSupersede: false,
    canWithdraw: false,
    timeline: { attempts: [] },
  };
  assert.ok(
    validTaskChanges("task.get", { ...task, hostCheckCarryOvers: [event] }),
  );
  for (const changedPaths of [
    ["/absolute"],
    ["../escape"],
    ["z", "a"],
    ["duplicate", "duplicate"],
    Array.from({ length: 257 }, (_, index) => String(index).padStart(3, "0")),
  ])
    assert.equal(
      validTaskChanges("task.get", {
        ...task,
        hostCheckCarryOvers: [{ ...event, changedPaths }],
      }),
      false,
    );
});

test("Workplace output language protocol checks values, sources and precedence", () => {
  const get = "settings.getOutputLanguage";
  const config = { language: "en", source: "local" };
  const file = { workplace: null, config, effective: "en" };
  for (const reply of [
    { workplace: null, config: null, effective: null },
    file,
    { ...file, workplace: "ja", effective: "ja" },
  ])
    assert.equal(validOutputLanguageSettings(get, reply), true);
  for (const reply of [
    null,
    { workplace: null, effective: null },
    { workplace: null, config: null },
    { ...file, workplace: "fr" },
    { ...file, config: { ...config, language: "FR" } },
    { ...file, config: { ...config, source: "Workplace" } },
    { ...file, workplace: "ja" },
    { ...file, extra: true },
  ])
    assert.equal(validOutputLanguageSettings(get, reply), false);
});

test("Workplace validates Concierge action state, history and stop replies", () => {
  const get = "concierge.actions";
  const stop = "concierge.stopActions";
  const pushes: string[] = [];
  const methods = createPreviewMethods(
    ({ method }) => pushes.push(method),
    () => {},
  );
  const view = methods[get]({});
  const { state, actions } = view;
  assert.equal(validConciergeActions(get, view), true);
  assert.equal(actions.length, 2);
  assert.equal(
    validConciergeActions(get, {
      ...view,
      actions: Array.from({ length: 100 }, () => actions[0]),
    }),
    true,
  );
  for (const reply of [
    { ...view, extra: true },
    { ...view, state: { ...state, extra: true } },
    { ...view, state: { ...state, source: "config" } },
    { ...view, state: { ...state, groups: ["other"] } },
    { ...view, state: { ...state, groups: [] } },
    { ...view, state: { ...state, enabled: false } },
    { ...view, state: { ...state, stoppedGroups: ["recovery"] } },
    { ...view, actions: [{ ...actions[0], action: "task.delete" }] },
    { ...view, actions: [{ ...actions[0], extra: true }] },
    { ...view, actions: [{ ...actions[0], basis: "human" }] },
    { ...view, actions: [{ ...actions[0], outcome: "done" }] },
    { ...view, actions: [{ ...actions[0], reason: 1 }] },
    { ...view, actions: [{ ...actions[0], refusal: "other" }] },
    {
      ...view,
      actions: [{ ...actions[0], code: null, refusal: "human-task" }],
    },
    { ...view, actions: Array.from({ length: 101 }, () => actions[0]) },
  ])
    assert.equal(validConciergeActions(get, reply), false);

  const stopped = methods[stop]({});
  assert.deepEqual(stopped, { stopped: true });
  assert.equal(validConciergeActions(stop, stopped), true);
  assert.deepEqual(methods[get]({}).state.stoppedGroups, ["recovery"]);
  assert.equal(validConciergeActions(get, methods[get]({})), true);
  assert.deepEqual(methods[stop]({}), { stopped: false });
  assert.deepEqual(pushes, ["activity.changed"]);
  assert.equal(validConciergeActions(stop, { stopped: false }), true);
  for (const reply of [{}, { stopped: 1 }, { stopped: true, extra: true }])
    assert.equal(validConciergeActions(stop, reply), false);
  assert.equal(validConciergeActions("status", null), true);
});

test("Workplace project instruction protocol validates versioned text and stale saves", () => {
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const get = "settings.getProjectInstructions";
  const set = "settings.setProjectInstructions";
  assert.equal(methods[get]({}), null);
  assert.equal(validProjectInstructions(get, null), true);
  assert.equal(validProjectInstructions(set, null), false);
  const first = methods[set]({
    text: "方針 <b>literal</b>",
    expectedVersion: 0,
  });
  assert.equal(first.bytes, new TextEncoder().encode(first.text).byteLength);
  assert.equal(validProjectInstructions(set, first), true);
  assert.equal(validProjectInstructions(get, methods[get]({})), true);
  const { text, ...metadata } = first;
  assert.equal(
    validProjectInstructions(get, { ...metadata, withheld: true }),
    true,
  );
  assert.equal(
    validProjectInstructions(get, { ...metadata, text, withheld: true }),
    false,
  );
  assert.equal(
    validProjectInstructions(set, { ...metadata, withheld: true }),
    false,
  );
  assert.equal(
    validProjectInstructions(set, { ...first, warning: "Base unavailable" }),
    true,
  );
  for (const bad of [
    { ...first, version: 0 },
    { ...first, version: 1.2 },
    { ...first, bytes: first.text.length },
    { ...first, sha256: "bad" },
    { ...first, createdAt: "bad" },
    { ...first, origin: "Concierge" },
    { ...first, extra: true },
  ])
    assert.equal(validProjectInstructions(get, bad), false);
  assert.throws(() => methods[set]({ text: "stale", expectedVersion: 0 }), {
    message: "project-instructions-stale",
  });
  const cleared = methods[set]({ text: "", expectedVersion: first.version });
  assert.partialDeepStrictEqual(cleared, { version: 2, bytes: 0, text: "" });
  assert.equal(validProjectInstructions(get, cleared), true);
});

test("Task merge protocol validates authorization receipts and inbox actions", () => {
  assert.equal(
    validTaskChanges("task.merge", { queued: true, revision: 7 }),
    true,
  );
  for (const invalid of [
    { queued: false, revision: 7 },
    { queued: true, revision: -1 },
    { queued: true, revision: 7, method: "squash" },
  ]) {
    assert.equal(validTaskChanges("task.merge", invalid), false);
  }
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-4" });
  const at = "2026-12-08T00:00:00.000Z";
  const workflow = {
    ...task.workflow!,
    merge: {
      authorized: true,
      trigger: "human",
      method: "squash",
      reviewDigest: "a".repeat(64),
      lastPrecheck: { at, matched: true },
      remoteEnforcement: "strict",
    },
    wait: { waitingFor: "remote-checks", deadline: at },
  };
  assert.equal(validTaskChanges("task.get", { ...task, workflow }), true);
  assert.equal(
    validTaskChanges("task.get", {
      ...task,
      workflow: { ...workflow, merge: { ...workflow.merge, method: "rebase" } },
    }),
    false,
  );
  assert.equal(
    validTaskChanges("task.get", {
      ...task,
      workflow: { ...workflow, wait: { waitingFor: "remote-checks" } },
    }),
    false,
  );
  for (const waitingFor of ["merge-fence", "merge-commit-pending"]) {
    assert.equal(
      validTaskChanges("task.get", {
        ...task,
        workflow: { ...workflow, wait: { waitingFor, deadline: at } },
      }),
      true,
    );
    assert.equal(
      validTaskChanges("task.get", {
        ...task,
        workflow: { ...workflow, wait: { waitingFor } },
      }),
      false,
    );
  }
  assert.equal(
    validTaskChanges("task.get", {
      ...task,
      workflow: {
        ...workflow,
        merge: { ...workflow.merge, reviewDigest: "invalid" },
      },
    }),
    false,
  );
  const actions = { squash: true, merge: true };
  assert.equal(
    validTaskChanges("inbox.list", [
      {
        kind: "task-v2-merge",
        taskMerge: { revision: 7, actions },
      },
    ]),
    true,
  );
  assert.equal(
    validTaskChanges("inbox.list", [
      {
        kind: "task-v2-merge",
        taskMerge: { revision: 7, actions: { rebase: true } },
      },
    ]),
    false,
  );
});

test("Task protocol accepts tier evidence and automatic merge triggers", () => {
  assert.equal(
    validTaskChanges("goal.setAutoMerge", {
      autoMerge: "squash",
      autoMergeSource: "goal",
    }),
    true,
  );
  assert.equal(
    validTaskChanges("goal.setAutoMerge", {
      autoMerge: true,
      autoMergeSource: "goal",
    }),
    false,
  );
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-4" });
  assert.equal(validTaskChanges("task.get", task), true);
  for (const trigger of ["rule", "goal-auto-merge", "carried-human"]) {
    assert.equal(
      validTaskChanges("task.get", {
        ...task,
        workflow: {
          ...task.workflow,
          merge: {
            authorized: true,
            trigger,
            method: "squash",
            ...(trigger === "carried-human" && {
              approvalCarriedFrom: "93513ab9-587b-4967-a4e2-57b8da63121f",
            }),
          },
        },
      }),
      true,
    );
  }
  assert.equal(
    validTaskChanges("task.get", {
      ...task,
      workflow: {
        ...task.workflow,
        reviewTier: {
          tier: "human",
          reasons: ["repository-control-paths", "human-approval-not-carried"],
          paths: ["docs/deep/AGENTS.md"],
        },
      },
    }),
    true,
  );
  for (const reviewTier of [
    { tier: "unknown", reasons: [], paths: [] },
    { tier: "human", reasons: ["unknown"], paths: [] },
    {
      tier: "human",
      reasons: ["size-limit"],
      paths: Array.from({ length: 33 }, () => "docs/file"),
    },
  ]) {
    assert.equal(
      validTaskChanges("task.get", {
        ...task,
        workflow: { ...task.workflow, reviewTier },
      }),
      false,
    );
  }
});
