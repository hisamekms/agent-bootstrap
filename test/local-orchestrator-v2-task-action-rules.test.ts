import assert from "node:assert/strict";
import { test } from "node:test";
import {
  resumableV2Hold,
  runningV2HostCheckError,
  v2TaskActionBlockedByGoalDiscard,
  v2TaskActionDecision,
  v2TaskActionStateError,
  v2TaskCheckRequestMatches,
  plannerOverturnError,
  type V2TaskAction,
} from "../src/local-orchestrator/v2-task-action-rules.ts";

test("the UI does not offer Resume while a Planner correction waits for execution", () => {
  assert.equal(
    resumableV2Hold({
      stage: "ai-review",
      holdReason: "planner-overturn-pending",
    }),
    false,
  );
});

test("a Check credential-leak hold is resumable only with a pending Planner correction", () => {
  const hold = { stage: "check", holdReason: "credential-leak" } as const;
  assert.equal(resumableV2Hold(hold, true), true);
  assert.equal(resumableV2Hold(hold, false), false);
});

for (const [name, job, expected] of [
  ["no job", null, null],
  ["running legacy job", { status: "running" }, null],
  [
    "running v2 job",
    { status: "running", workflow: "v2" },
    "host-check-blocked",
  ],
  ["interrupted v2 job", { status: "interrupted", workflow: "v2" }, null],
  ["tampered v2 job", { status: "tampered", workflow: "v2" }, null],
  ["faulted v2 job", { status: "host-fault", workflow: "v2" }, null],
] as const) {
  test(`v2 Task action entry / ${name}`, () => {
    assert.equal(runningV2HostCheckError(job), expected);
  });
}

const invalid = "invalid-transition";
const discarding = "goal-discarding";
const currentState = {
  stage: "human-review",
  holdReason: null,
  revision: 4,
} as const;
type StateFacts = Parameters<typeof v2TaskActionStateError>[1];
const stateFacts: StateFacts = {
  state: currentState,
  revision: 4,
  hostCheckPresent: false,
  goalDiscarding: false,
};
const actions = {
  approve: discarding,
  revise: discarding,
  rebuild: discarding,
  withdraw: null,
  resume: null,
  "accept-merged": null,
  "close-as-withdrawn": null,
  "approve-checks": discarding,
  "reject-checks": discarding,
} satisfies Record<V2TaskAction, typeof discarding | null>;

for (const action of Object.keys(actions) as V2TaskAction[]) {
  const discardError = actions[action];
  const cases: [
    string,
    Partial<StateFacts>,
    typeof invalid | typeof discarding | null,
  ][] = [
    ["current Task", {}, action === "rebuild" ? invalid : null],
    ["no v2 state", { state: null }, invalid],
    ["stale revision", { revision: 3 }, invalid],
    ["done", { state: { ...currentState, stage: "done" } }, invalid],
    ["withdrawn", { state: { ...currentState, stage: "withdrawn" } }, invalid],
    [
      "withdrawal pending",
      { state: { ...currentState, holdReason: "withdraw-pending" } },
      invalid,
    ],
    [
      "Planner correction pending",
      { state: { ...currentState, holdReason: "planner-overturn-pending" } },
      action === "withdraw" ? null : invalid,
    ],
    ["host Check job exists", { hostCheckPresent: true }, invalid],
    ["Goal discarding", { goalDiscarding: true }, discardError],
    [
      "Goal discarding with stale revision",
      { goalDiscarding: true, revision: 3 },
      discardError ?? invalid,
    ],
  ];
  for (const [name, overrides, expected] of cases) {
    test(`${action} / ${name}`, () => {
      assert.equal(
        v2TaskActionStateError(action, { ...stateFacts, ...overrides }),
        expected,
      );
    });
  }
}

test("rebuild is available from a collision-limit hold", () => {
  assert.equal(
    v2TaskActionStateError("rebuild", {
      ...stateFacts,
      state: { ...currentState, holdReason: "collision-limit" },
    }),
    null,
  );
});

for (const [name, state] of [
  ["a review-concern hold", { ...currentState, holdReason: "review-concern" }],
  [
    "a collision-limit hold in Plan",
    { ...currentState, stage: "plan", holdReason: "collision-limit" },
  ],
] as const) {
  test(`rebuild rejects ${name}`, () => {
    assert.equal(
      v2TaskActionStateError("rebuild", { ...stateFacts, state }),
      invalid,
    );
  });
}

type ActionFacts = Parameters<typeof v2TaskActionDecision>[1];
const reviewState = {
  stage: "human-review",
  holdReason: null,
  prNumber: 1,
} as const;
const actionFacts: ActionFacts = {
  state: reviewState,
  publishReady: true,
  latestReviewKind: undefined,
  unresolvedMerge: false,
  checkRequestMatches: false,
  checkConfigurationCurrent: false,
  heldMergeObserved: false,
  plannerOverturnBoundaryHeld: false,
};
const queued = { ...reviewState, stage: "merge-queue" } as const;
const heldForMerge = { ...queued, holdReason: "merged-unbound" } as const;
const heldForCheck = {
  ...reviewState,
  stage: "check",
  holdReason: "check-approval-required",
} as const;
const implement = { stage: "implement", prNumber: null } as const;

type ActionCase = [string, Partial<ActionFacts>, typeof invalid | null];

for (const action of ["approve", "revise"] as const) {
  const cases: ActionCase[] = [
    ["published human review", {}, null],
    ["publication pending", { publishReady: false }, invalid],
    ["no PR", { state: { ...reviewState, prNumber: null } }, invalid],
    [
      "held for review",
      { state: { ...reviewState, holdReason: "review-concern" } },
      invalid,
    ],
    [
      "queued under a rule",
      { state: queued, latestReviewKind: "rule", publishReady: false },
      action === "revise" ? null : invalid,
    ],
    ["queued with no review decision", { state: queued }, invalid],
    [
      "queued after a human decision",
      { state: queued, latestReviewKind: "human" },
      invalid,
    ],
    [
      "queued with merge in flight",
      { state: queued, latestReviewKind: "rule", unresolvedMerge: true },
      invalid,
    ],
    [
      "queued under a rule, but held",
      { state: heldForMerge, latestReviewKind: "rule" },
      invalid,
    ],
  ];
  for (const [name, overrides, expected] of cases) {
    test(`${action} / ${name}`, () => {
      assert.equal(
        v2TaskActionDecision(action, { ...actionFacts, ...overrides }),
        expected,
      );
    });
  }
}

const withdrawalAndResume: [V2TaskAction, ...ActionCase][] = [
  [
    "withdraw",
    "from plan with no PR",
    { state: { stage: "plan", holdReason: null, prNumber: null } },
    null,
  ],
  ["withdraw", "with an ordinary hold", { state: heldForCheck }, null],
  [
    "withdraw",
    "with an invalid stored hold",
    { state: { ...implement, holdReason: "" } },
    invalid,
  ],
  [
    "withdraw",
    "with an unbound merge",
    { state: heldForMerge, heldMergeObserved: true },
    invalid,
  ],
  ["resume", "without a hold", {}, invalid],
  [
    "resume",
    "a collision hold during implementation",
    { state: { ...implement, holdReason: "collision-limit" } },
    null,
  ],
  [
    "resume",
    "waiting for an Executor answer",
    { state: { ...implement, holdReason: "executor-question" } },
    invalid,
  ],
  [
    "resume",
    "Check credential hold",
    { state: { ...heldForCheck, holdReason: "credential-leak" } },
    invalid,
  ],
  [
    "resume",
    "Check incomplete scan",
    { state: { ...heldForCheck, holdReason: "scan-incomplete" } },
    invalid,
  ],
  [
    "resume",
    "Check retry limit",
    { state: { ...heldForCheck, holdReason: "stage-retry-limit" } },
    null,
  ],
  [
    "resume",
    "AI review concern",
    {
      state: {
        ...reviewState,
        stage: "ai-review",
        holdReason: "review-concern",
      },
    },
    null,
  ],
  [
    "resume",
    "implement credential hold",
    { state: { ...implement, holdReason: "credential-leak" } },
    null,
  ],
  [
    "resume",
    "implement incomplete scan",
    { state: { ...implement, holdReason: "scan-incomplete" } },
    null,
  ],
  [
    "resume",
    "with an unbound merge",
    { state: heldForMerge, heldMergeObserved: true },
    invalid,
  ],
];
for (const [action, name, overrides, expected] of withdrawalAndResume) {
  test(`${action} / ${name}`, () => {
    assert.equal(
      v2TaskActionDecision(action, { ...actionFacts, ...overrides }),
      expected,
    );
  });
}

for (const action of ["accept-merged", "close-as-withdrawn"] as const) {
  const cases: ActionCase[] = [
    [
      "held and observed",
      { state: heldForMerge, heldMergeObserved: true },
      null,
    ],
    ["held with no observation", { state: heldForMerge }, invalid],
    [
      "merge observation with no hold",
      { state: queued, heldMergeObserved: true },
      invalid,
    ],
  ];
  for (const [name, overrides, expected] of cases) {
    test(`${action} / ${name}`, () => {
      assert.equal(
        v2TaskActionDecision(action, { ...actionFacts, ...overrides }),
        expected,
      );
    });
  }
}

const checkState = {
  ...heldForCheck,
  candidateCommit: "head",
  baseMainCommit: "base",
};
const checkRequest = { head: "head", base: "base" };

for (const action of ["approve-checks", "reject-checks"] as const) {
  for (const [name, state, request, configured, current, expected] of [
    ["current Check request", checkState, checkRequest, true, true, null],
    ["no Check request", checkState, null, true, true, invalid],
    [
      "incorrect stage",
      { ...checkState, stage: "implement" },
      checkRequest,
      true,
      true,
      invalid,
    ],
    ["no Check configuration", checkState, checkRequest, false, true, invalid],
    [
      "stale Check head",
      checkState,
      { ...checkRequest, head: "other" },
      true,
      true,
      invalid,
    ],
    [
      "stale Check base",
      checkState,
      { ...checkRequest, base: "other" },
      true,
      true,
      invalid,
    ],
    [
      "changed or unreadable configuration",
      checkState,
      checkRequest,
      true,
      false,
      action === "approve-checks" ? invalid : null,
    ],
  ] as const) {
    test(`${action} / ${name}`, () => {
      assert.equal(
        v2TaskActionDecision(action, {
          ...actionFacts,
          state,
          checkRequestMatches: v2TaskCheckRequestMatches(
            state,
            request,
            configured,
          ),
          checkConfigurationCurrent: current,
        }),
        expected,
      );
    });
  }
}

// 各列は入口の結果。Goal 破棄中も、許可された操作は個別の証拠を照合する。
const pendingAndDiscard = {
  approve: [invalid, invalid, discarding],
  revise: [invalid, invalid, discarding],
  rebuild: [invalid, invalid, discarding],
  withdraw: [null, invalid, null],
  resume: [invalid, invalid, null],
  "accept-merged": [invalid, invalid, null],
  "close-as-withdrawn": [invalid, invalid, null],
  "approve-checks": [invalid, invalid, discarding],
  "reject-checks": [invalid, invalid, discarding],
} as const satisfies Record<
  V2TaskAction,
  readonly [typeof invalid | null, typeof invalid, typeof discarding | null]
>;

test("pending holds and Goal discard have distinct Task action allowlists", () => {
  for (const action of Object.keys(pendingAndDiscard) as V2TaskAction[]) {
    assert.deepEqual(
      [
        v2TaskActionStateError(action, {
          ...stateFacts,
          state: { ...currentState, holdReason: "planner-overturn-pending" },
        }),
        v2TaskActionStateError(action, {
          ...stateFacts,
          state: { ...currentState, holdReason: "withdraw-pending" },
        }),
        v2TaskActionStateError(action, { ...stateFacts, goalDiscarding: true }),
      ],
      pendingAndDiscard[action],
      action,
    );
  }
});

test("a collision-limit hold permits Rebuild only past Plan and before terminal stages", () => {
  for (const [stage, expected] of [
    ["plan", invalid],
    ["implement", null],
    ["check", null],
    ["ai-review", null],
    ["human-review", null],
    ["merge-queue", null],
    ["done", invalid],
    ["withdrawn", invalid],
  ] as const) {
    assert.deepEqual(
      [
        v2TaskActionStateError("rebuild", {
          ...stateFacts,
          state: { ...currentState, stage, holdReason: "collision-limit" },
        }),
        v2TaskActionStateError("rebuild", {
          ...stateFacts,
          state: { ...currentState, stage, holdReason: null },
        }),
      ],
      [expected, invalid],
      stage,
    );
  }
});

for (const [holdReason, withoutBoundary, withBoundary] of [
  ["credential-leak", invalid, null],
  ["scan-incomplete", invalid, null],
  ["executor-question", invalid, invalid],
  ["merged-unbound", invalid, invalid],
  ["planner-overturn-pending", invalid, invalid],
  ["stage-retry-limit", null, null],
] as const) {
  test(`Check Resume boundary hold / ${holdReason}`, () => {
    const state = { ...heldForCheck, holdReason };
    assert.deepEqual(
      [false, true].map((plannerOverturnBoundaryHeld) =>
        v2TaskActionDecision("resume", {
          ...actionFacts,
          state,
          plannerOverturnBoundaryHeld,
        }),
      ),
      [withoutBoundary, withBoundary],
    );
    assert.deepEqual(
      [resumableV2Hold(state), resumableV2Hold(state, true)],
      [withoutBoundary === null, withBoundary === null],
    );
  });
}

test("Task state decisions reject malformed holds and unknown stages", () => {
  for (const [stage, holdReason] of [
    ["unrecognized-stage" as never, null],
    ["implement", {} as unknown as string],
  ] as const) {
    assert.equal(
      v2TaskActionStateError("withdraw", {
        ...stateFacts,
        state: { stage, holdReason, revision: 4 },
      }),
      invalid,
      `${stage} / ${holdReason}`,
    );
  }
  assert.equal(
    v2TaskActionStateError("rebuild", {
      ...stateFacts,
      state: { stage: "plan", holdReason: null, revision: 4 },
    }),
    invalid,
  );
  assert.equal(
    v2TaskActionStateError("withdraw", {
      ...stateFacts,
      state: { stage: "plan", holdReason: null, revision: 4 },
    }),
    null,
  );
});

test("Resume rejects an unknown Task stage even when its hold is resumable", () => {
  assert.equal(
    v2TaskActionDecision("resume", {
      ...actionFacts,
      state: {
        stage: "unrecognized-stage" as never,
        holdReason: "collision-limit",
        prNumber: null,
      },
    }),
    invalid,
  );
  assert.equal(
    resumableV2Hold({
      stage: "unrecognized-stage" as never,
      holdReason: "collision-limit",
    }),
    false,
  );
});

test("an unknown Task action is rejected before the generated match", () => {
  for (const value of ["future-action", "constructor", { toString: null }]) {
    const action = value as V2TaskAction;
    assert.equal(v2TaskActionBlockedByGoalDiscard(action), false);
    assert.equal(v2TaskActionStateError(action, stateFacts), invalid);
    assert.equal(
      v2TaskActionStateError(action, { ...stateFacts, goalDiscarding: true }),
      invalid,
    );
    assert.equal(v2TaskActionDecision(action, actionFacts), invalid);
  }
});

test("review actions are unavailable before HumanReview and MergeQueue", () => {
  for (const stage of [
    "plan",
    "implement",
    "check",
    "ai-review",
    "done",
    "withdrawn",
  ] as const) {
    assert.equal(
      v2TaskActionDecision("approve", {
        ...actionFacts,
        state: { stage, holdReason: null, prNumber: 1 },
        publishReady: true,
      }),
      invalid,
      stage,
    );
  }
});

test("Rebuild never resolves an observed merged-unbound hold", () => {
  assert.equal(
    v2TaskActionDecision("rebuild", {
      ...actionFacts,
      state: { ...heldForMerge, prNumber: null },
      heldMergeObserved: true,
    }),
    invalid,
  );
});

test("Rebuild is allowed from an ordinary nonterminal Task state", () => {
  assert.equal(
    v2TaskActionDecision("rebuild", {
      ...actionFacts,
      state: { stage: "implement", holdReason: null, prNumber: null },
    }),
    null,
  );
});

const plannerFacts = {
  state: { stage: "implement", holdReason: null },
  goalStatus: "active",
  hostCheck: null,
  goalDiscarding: false,
  hasJournalRoom: true,
  unresolvedMerge: false,
  hasAnswer: true,
} as const;

const plannerOverturnCases = [
  [
    "a running v2 Host Check",
    { hostCheck: { status: "running", workflow: "v2" } },
    "host-check-blocked",
  ],
  [
    "an unknown stage",
    { state: { stage: "unrecognized-stage" as never, holdReason: null } },
    invalid,
  ],
  [
    "an invalid hold",
    { state: { stage: "implement", holdReason: "" } },
    invalid,
  ],
  [
    "a non-running Host Check",
    { hostCheck: { status: "interrupted", workflow: "v2" } },
    invalid,
  ],
  ["a cancelled Goal", { goalStatus: "cancelled" }, invalid],
  ["a discarding Goal", { goalDiscarding: true }, discarding],
  [
    "a completed Task in a completed Goal",
    { state: { stage: "done", holdReason: null }, goalStatus: "done" },
    null,
  ],
  [
    "a completed Task in a cancelled Goal",
    { state: { stage: "done", holdReason: null }, goalStatus: "cancelled" },
    invalid,
  ],
  [
    "an active Task in a completed Goal",
    { state: { stage: "implement", holdReason: null }, goalStatus: "done" },
    invalid,
  ],
  [
    "a completed Task with an unresolved merge",
    {
      state: { stage: "done", holdReason: null },
      goalStatus: "done",
      unresolvedMerge: true,
    },
    null,
  ],
  [
    "a Task still in Plan",
    { state: { stage: "plan", holdReason: null } },
    invalid,
  ],
  [
    "a withdrawn Task",
    { state: { stage: "withdrawn", holdReason: null } },
    invalid,
  ],
  [
    "a held Task",
    { state: { stage: "implement", holdReason: "collision-limit" } },
    invalid,
  ],
  ["a full journal", { hasJournalRoom: false }, invalid],
  ["a merge already in flight", { unresolvedMerge: true }, "merge-in-flight"],
  ["no Planner answer", { hasAnswer: false }, invalid],
] as const;
for (const [name, overrides, expected] of plannerOverturnCases) {
  test(`Planner overturn / ${name}`, () => {
    assert.equal(
      plannerOverturnError({ ...plannerFacts, ...overrides }),
      expected,
    );
  });
}
