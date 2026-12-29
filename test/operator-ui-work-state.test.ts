import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  GoalSummary,
  SlowExecution,
  TaskSummary,
} from "../src/operator-ui/web/protocol.ts";
import {
  compareWorkStates,
  goalProgressFraction,
  goalWorkState,
  remainingWording,
  taskProgressFraction,
  taskWorkState,
  workStateIcon,
  workStateLabel,
  type WorkState,
  primaryLabelLimit,
  shortPrimaryLabel,
  shortPrimaryLabels,
} from "../src/operator-ui/web/work-state.ts";

const initialGoal = {
  status: "active",
  turn: { owner: "idle", reason: { kind: "idle" } },
  publish: {
    enabled: true,
    state: "pending",
    branch: "goal",
    autoMerge: "off",
    autoMergeSource: "project",
  },
} satisfies Parameters<typeof goalWorkState>[0];

test("work states share labels, icons and a single sort order", () => {
  const states: WorkState[] = [
    "waiting",
    "ai",
    "done",
    "failed",
    "yours",
    "cancelled",
  ];
  states.sort(compareWorkStates);
  assert.deepEqual(states, [
    "yours",
    "failed",
    "ai",
    "waiting",
    "done",
    "cancelled",
  ]);
  assert.deepEqual(states.map(workStateLabel), [
    "あなたの番",
    "停止中",
    "実行中",
    "順番待ち",
    "完了",
    "取り消し",
  ]);
  assert.deepEqual(states.map(workStateIcon), [
    "person",
    "failed",
    "sparkle",
    null,
    "check",
    null,
  ]);
});

test("every Goal next action maps to a work state before the turn fallback", () => {
  type Next = NonNullable<GoalSummary["nextAction"]>;
  const actions = {
    failed: [
      {
        kind: "failed",
        taskRef: "G1-1",
        code: "verification-failed",
        task: null,
      },
      "failed",
    ],
    "publish-failed": [
      {
        kind: "publish-failed",
        code: "publish-poll-failed",
        republish: true,
        discard: false,
      },
      "failed",
    ],
    "pr-closed": [
      { kind: "pr-closed", prNumber: 1, republish: true, discard: true },
      "failed",
    ],
    "retry-decomposition": [{ kind: "retry-decomposition" }, "failed"],
    "decomposition-input-too-large": [
      { kind: "decomposition-input-too-large" },
      "failed",
    ],
    "dependency-cancelled": [
      {
        kind: "dependency-cancelled",
        dependencies: [{ id: "goal", ref: "G1" }],
        discard: true,
      },
      "failed",
    ],
    approvals: [{ kind: "approvals", count: 2 }, "yours"],
    "pr-review": [{ kind: "pr-review" }, "yours"],
    "host-check": [
      {
        kind: "host-check",
        proposal: {} as Extract<Next, { kind: "host-check" }>["proposal"],
      },
      "yours",
    ],
    "not-planned": [{ kind: "not-planned" }, "yours"],
    "empty-decomposition": [{ kind: "empty-decomposition" }, "yours"],
    merged: [{ kind: "merged", completion: null }, "yours"],
    idle: [{ kind: "idle", tasks: [{ id: "task", ref: "G1-1" }] }, "yours"],
    decomposing: [{ kind: "decomposing" }, "ai"],
    "waiting-for-pr": [{ kind: "waiting-for-pr" }, "waiting"],
    "discard-task-held": [
      {
        kind: "discard-task-held",
        task: { id: "task-id", ref: "T1", holdReason: "foreign-head" },
      },
      "yours",
    ],
    "waiting-for-work": [{ kind: "waiting-for-work" }, "waiting"],
  } satisfies {
    [K in Next["kind"]]: [Next & { kind: K }, WorkState];
  };
  for (const [nextAction, state] of Object.values(actions))
    assert.equal(
      goalWorkState({ ...initialGoal, nextAction }),
      state,
      nextAction.kind,
    );

  assert.equal(
    goalWorkState({
      ...initialGoal,
      status: "cancelled",
      nextAction: actions.failed[0],
    }),
    "cancelled",
  );
  // A done Goal whose publish failed still needs the operator.
  assert.equal(
    goalWorkState({
      ...initialGoal,
      status: "done",
      nextAction: actions["publish-failed"][0],
    }),
    "failed",
  );
  assert.equal(goalWorkState({ ...initialGoal, status: "done" }), "done");
});

test("every Goal turn reason maps an active Goal without a next action", () => {
  type Turn = GoalSummary["turn"];
  type Reason = Turn["reason"];
  const turns = {
    discarding: [{ owner: "ai", reason: { kind: "discarding" } }, "waiting"],
    cancelled: [
      { owner: "stopped", reason: { kind: "cancelled" } },
      "cancelled",
    ],
    approvals: [
      { owner: "human", reason: { kind: "approvals", count: 1 } },
      "yours",
    ],
    "dependency-cancelled": [
      {
        owner: "human",
        reason: { kind: "dependency-cancelled", goalRefs: ["G1"] },
      },
      "yours",
    ],
    "dependency-missing": [
      { owner: "human", reason: { kind: "dependency-missing" } },
      "failed",
    ],
    "waiting-for-goals": [
      {
        owner: "idle",
        reason: { kind: "waiting-for-goals", goalRefs: ["G1"] },
      },
      "waiting",
    ],
    "retry-decomposition": [
      { owner: "human", reason: { kind: "retry-decomposition" } },
      "yours",
    ],
    "decomposition-input-too-large": [
      { owner: "human", reason: { kind: "decomposition-input-too-large" } },
      "failed",
    ],
    failed: [
      {
        owner: "stopped",
        reason: {
          kind: "failed",
          taskRef: "G1-1",
          code: "verification-failed",
        },
      },
      "waiting",
    ],
    decomposing: [{ owner: "ai", reason: { kind: "decomposing" } }, "ai"],
    planning: [{ owner: "ai", reason: { kind: "planning" } }, "ai"],
    "task-held": [
      { owner: "human", reason: { kind: "task-held", count: 1 } },
      "yours",
    ],
    running: [
      {
        owner: "ai",
        reason: { kind: "running", actor: "Executor", taskRef: "G1-1" },
      },
      "ai",
    ],
    queued: [{ owner: "ai", reason: { kind: "queued" } }, "ai"],
    "empty-decomposition": [
      { owner: "human", reason: { kind: "empty-decomposition" } },
      "yours",
    ],
    "not-planned": [
      { owner: "idle", reason: { kind: "not-planned" } },
      "waiting",
    ],
    publishing: [{ owner: "ai", reason: { kind: "publishing" } }, "ai"],
    exported: [
      { owner: "done", reason: { kind: "exported", branch: "goal" } },
      "done",
    ],
    exportable: [{ owner: "done", reason: { kind: "exportable" } }, "done"],
    completed: [{ owner: "done", reason: { kind: "completed" } }, "done"],
    merged: [
      { owner: "stopped", reason: { kind: "merged", prNumber: 1 } },
      "waiting",
    ],
    "pr-closed": [
      { owner: "stopped", reason: { kind: "pr-closed", prNumber: 1 } },
      "waiting",
    ],
    "publish-failed": [
      {
        owner: "stopped",
        reason: { kind: "publish-failed", code: "publish-poll-failed" },
      },
      "waiting",
    ],
    "pr-open": [
      {
        owner: "ai",
        reason: {
          kind: "pr-open",
          prNumber: 1,
          autoMerge: "squash",
          checks: "pending",
        },
      },
      "waiting",
    ],
    "v1-history": [
      { owner: "stopped", reason: { kind: "v1-history" } },
      "waiting",
    ],
    idle: [{ owner: "idle", reason: { kind: "idle" } }, "waiting"],
  } satisfies {
    [K in Reason["kind"]]: [Turn & { reason: Reason & { kind: K } }, WorkState];
  };
  for (const [turn, state] of Object.values(turns))
    assert.equal(
      goalWorkState({ ...initialGoal, turn }),
      state,
      turn.reason.kind,
    );

  const open = {
    ...turns["pr-open"][0],
    owner: "human",
    reason: { ...turns["pr-open"][0].reason, autoMerge: "off" },
  } as const;
  const goal = { ...initialGoal, turn: open };
  assert.equal(goalWorkState(goal), "yours");
  assert.equal(
    goalWorkState({
      ...goal,
      turn: { ...open, owner: "ai" },
      publish: { ...goal.publish, prActionOutcome: "unknown" },
    }),
    "waiting",
  );
  assert.equal(
    goalWorkState({
      ...goal,
      publish: { ...goal.publish, closeDiscard: { stage: "close-pr" } },
    }),
    "waiting",
  );
  assert.equal(
    goalWorkState({
      ...goal,
      turn: turns["pr-open"][0],
      nextAction: { kind: "approvals", count: 1 },
    }),
    "yours",
  );
});

const taskFacts = { needsDecision: false, blocked: false, running: false };

test("Task stages distinguish runs, host blocks, and human decisions", () => {
  const stages = {
    registered: ["registered", "waiting"],
    running: ["running", "ai"],
    review: ["running", "ai"],
    "awaiting-host-check": ["awaiting-host-check", "waiting"],
    "awaiting-integration": ["awaiting-integration", "waiting"],
    failed: ["failed", "failed"],
    cancelled: ["cancelled", "cancelled"],
    done: ["succeeded", "done"],
  } satisfies Record<
    NonNullable<TaskSummary["stage"]>,
    [TaskSummary["status"], WorkState]
  >;
  for (const stage of Object.keys(stages) as (keyof typeof stages)[]) {
    const [status, expected] = stages[stage];
    assert.equal(taskWorkState({ stage, status }, taskFacts), expected, stage);
  }
  assert.equal(
    taskWorkState(
      {
        stage: "running",
        status: "running",
        workflowHoldReason: "needs-scope",
      },
      { ...taskFacts, running: true },
    ),
    "yours",
  );
  for (const [hold, expected] of [
    ["stalled", "failed"],
    ["repair-failed", "failed"],
    ["investigator-replan", "ai"],
  ] as const)
    assert.equal(
      taskWorkState(
        { stage: "running", status: "running", workflowHoldReason: hold },
        taskFacts,
      ),
      expected,
    );
  assert.equal(
    taskWorkState(
      {
        stage: "running",
        status: "running",
        workflowHoldReason: "stalled",
        workflowHoldOwner: "ai",
      },
      taskFacts,
    ),
    "ai",
  );
  for (const stage of ["awaiting-host-check", "awaiting-integration"] as const)
    assert.equal(
      taskWorkState(
        { stage, status: stage },
        { ...taskFacts, needsDecision: true },
      ),
      "yours",
    );
  const host = {
    stage: "awaiting-host-check",
    status: "awaiting-host-check",
  } as const;
  assert.equal(
    taskWorkState(host, { ...taskFacts, needsDecision: true, running: true }),
    "ai",
  );
  assert.equal(
    taskWorkState(host, {
      ...taskFacts,
      needsDecision: true,
      running: true,
      blocked: true,
    }),
    "failed",
  );
  assert.equal(
    taskWorkState(
      { stage: "review", status: "running" },
      { ...taskFacts, needsDecision: true },
    ),
    "ai",
  );
});

const timing = (elapsedMs: number, remainingMs: number | null) =>
  ({ elapsedMs, estimate: { basis: "current-plan", remainingMs } }) as const;

test("Goal progress weights a complete set of timed Tasks and falls back to counts", () => {
  const progress = {
    running: 1,
    failed: 0,
    awaitingIntegration: 0,
    total: 4,
    done: 1,
    cancelled: 1,
  };
  const goal = { progress };
  const tasks = [
    { status: "succeeded", ...timing(60, 0) },
    { status: "running", ...timing(10, 30) },
    { status: "registered", ...timing(0, 100) },
    { status: "cancelled", ...timing(10, null) },
  ] as const;
  assert.equal(goalProgressFraction(goal, tasks), 0.35);
  assert.equal(goalProgressFraction(goal), 1 / 3);
  assert.equal(goalProgressFraction(goal, tasks.slice(0, 2)), 1 / 3);
  assert.equal(
    goalProgressFraction(
      goal,
      tasks.slice(0, 3).map((task) => ({
        ...task,
        estimate: { ...task.estimate, remainingMs: null },
      })),
    ),
    1 / 3,
  );
  assert.equal(
    goalProgressFraction({ progress: { ...progress, total: 1 } }),
    0,
  );
  assert.equal(goalProgressFraction({ progress: { ...progress, done: 5 } }), 1);
  assert.equal(
    goalProgressFraction({ progress: { ...progress, done: -1 } }),
    0,
  );
});

test("Task progress uses timing during execution and the stage position otherwise", () => {
  const stageFractions = {
    registered: 0,
    running: 0.25,
    review: 0.5,
    "awaiting-host-check": 0.5,
    "awaiting-integration": 0.75,
    done: 1,
    cancelled: 1,
    failed: 0,
  } satisfies Record<NonNullable<TaskSummary["stage"]>, number>;
  for (const stage of Object.keys(
    stageFractions,
  ) as (keyof typeof stageFractions)[]) {
    const status =
      stage === "review" ? "running" : stage === "done" ? "succeeded" : stage;
    assert.equal(
      taskProgressFraction({ stage, status, ...timing(20, null) }),
      stageFractions[stage],
      stage,
    );
  }
  assert.equal(
    taskProgressFraction({
      status: "running",
      stage: "running",
      ...timing(20, 60),
    }),
    0.25,
  );
  assert.equal(
    taskProgressFraction({
      status: "running",
      stage: "review",
      ...timing(40, 10),
    }),
    0.8,
  );
  assert.equal(
    taskProgressFraction({
      status: "running",
      stage: "running",
      ...timing(0, 0),
    }),
    0.25,
  );
  assert.equal(
    taskProgressFraction({
      status: "failed",
      stage: "failed",
      failureStage: "review",
      ...timing(20, null),
    }),
    0.5,
  );
});

test("remaining wording selects one hint and rounds at minute, five-minute and hour scales", () => {
  for (const [minutes, text] of [
    [0, "あと 1 分"],
    [1.49, "あと 1 分"],
    [1.5, "あと 2 分"],
    [9.49, "あと 9 分"],
    [9.5, "あと 10 分"],
    [10, "あと 10 分"],
    [12.49, "あと 10 分"],
    [12.5, "あと 15 分"],
    [18, "あと 20 分"],
    [59.99, "あと 60 分"],
    [60, "あと約 1 時間"],
    [90, "あと約 2 時間"],
  ] as const)
    assert.deepEqual(
      remainingWording({ state: "ai", remainingMs: minutes * 60_000 }),
      { text, tone: "text" },
    );

  const slow = {
    reason: "longer-than-usual",
    elapsedMs: 100,
    typicalMs: 20,
  } satisfies SlowExecution;
  const waiting = {
    state: "waiting",
    remainingMs: 120_000,
    externalWait: true,
    dependencyRef: "G2-1",
  } as const;
  assert.deepEqual(remainingWording({ ...waiting, slow, state: "done" }), {
    text: "完了",
    tone: "muted",
  });
  assert.deepEqual(remainingWording({ ...waiting, slow, state: "failed" }), {
    text: "停止中",
    tone: "danger",
  });
  assert.deepEqual(remainingWording({ ...waiting, slow, state: "yours" }), {
    text: "あなたの番",
    tone: "text",
  });
  assert.deepEqual(remainingWording({ ...waiting, slow }), {
    text: "長引いている",
    tone: "slow",
  });
  assert.deepEqual(remainingWording(waiting), {
    text: "G2-1 のあと",
    tone: "muted",
  });
  assert.deepEqual(remainingWording({ ...waiting, dependencyRef: null }), {
    text: "あと少し",
    tone: "muted",
  });
  assert.deepEqual(remainingWording({ state: "yours", remainingMs: null }), {
    text: "あなたの番",
    tone: "text",
  });
  assert.deepEqual(remainingWording({ state: "waiting", remainingMs: null }), {
    text: "未定",
    tone: "muted",
  });
});

test("primary buttons get short names that fit the fixed column", () => {
  for (const label of [
    ...Object.keys(shortPrimaryLabels),
    "待つ",
    "案を作成中…",
    "もう一度送る",
    "手で完了にする",
    "やり直す",
    "判断する",
  ])
    assert.ok(
      [...shortPrimaryLabel(label)].length <= primaryLabelLimit,
      `${label} → ${shortPrimaryLabel(label)}`,
    );
  assert.equal(shortPrimaryLabel("もう一度送る"), "もう一度送る");
});
