import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import { stopCodesByKind } from "../src/generated/domain/stop-codes.ts";
import * as current from "../src/local-orchestrator/v2-task-action-rules.ts";
import * as legacy from "./fixtures/v2-task-action-rules-3b68414.ts";

type Action = legacy.V2TaskAction;
type StateFacts = Parameters<typeof legacy.v2TaskActionStateError>[1];
type ActionFacts = Parameters<typeof legacy.v2TaskActionDecision>[1];
type PlannerFacts = Parameters<typeof legacy.plannerOverturnError>[0];
type Stage = ActionFacts["state"]["stage"];

const actions = [
  "approve",
  "revise",
  "rebuild",
  "withdraw",
  "resume",
  "accept-merged",
  "close-as-withdrawn",
  "approve-checks",
  "reject-checks",
] as const satisfies readonly Action[];
const stages = [
  "plan",
  "implement",
  "check",
  "ai-review",
  "human-review",
  "merge-queue",
  "done",
  "withdrawn",
] as const satisfies readonly Stage[];
const registeredHolds = Object.values(stopCodesByKind).flatMap((codes) =>
  codes.map((code) =>
    code.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase(),
  ),
);
const namedHolds = [
  null,
  ...new Set([
    ...registeredHolds,
    "rate-limit",
    "rate-limited",
    "transient-stage-retry",
    "host-network-outage",
  ]),
];
const reviewKinds = [undefined, "human", "rule"] as const;
const goalStatuses = [null, undefined, "active", "done", "cancelled"] as const;
const bools = [false, true] as const;

function booleanRows<Key extends string>(keys: readonly Key[]) {
  return Array.from(
    { length: 2 ** keys.length },
    (_, bits) =>
      Object.fromEntries(
        keys.map((key, index) => [key, Boolean(bits & (1 << index))]),
      ) as Record<Key, boolean>,
  );
}

const stateRows = booleanRows([
  "revisionMatches",
  "goalDiscarding",
  "hostCheckPresent",
]);
const decisionRows = booleanRows([
  "hasPr",
  "publishReady",
  "unresolvedMerge",
  "checkRequestMatches",
  "checkConfigurationCurrent",
  "heldMergeObserved",
  "plannerOverturnBoundaryHeld",
]);
const plannerRows = booleanRows([
  "goalDiscarding",
  "hasJournalRoom",
  "unresolvedMerge",
  "hasAnswer",
]);
const hostChecks: legacy.TaskActionHostCheck[] = [null];
for (const status of [
  "running",
  "tampered",
  "interrupted",
  "host-fault",
] as const)
  hostChecks.push({ status }, { status, workflow: "v2" }, {
    status,
    workflow: undefined,
  } as unknown as legacy.TaskActionHostCheck);

function compareState(action: Action, facts: StateFacts) {
  const before = legacy.v2TaskActionStateError(action, facts);
  const after = current.v2TaskActionStateError(action, facts);
  if (after !== before)
    assert.equal(after, before, JSON.stringify({ action, facts }));
}

function compareDecision(action: Action, facts: ActionFacts) {
  const before = legacy.v2TaskActionDecision(action, facts);
  const after = current.v2TaskActionDecision(action, facts);
  if (after !== before)
    assert.equal(after, before, JSON.stringify({ action, facts }));
}

test("all actions and state guard facts agree with 3b68414", () => {
  for (const action of actions) {
    assert.equal(
      current.v2TaskActionBlockedByGoalDiscard(action),
      legacy.v2TaskActionBlockedByGoalDiscard(action),
      action,
    );
    for (const { revisionMatches, ...facts } of stateRows) {
      const revision = revisionMatches ? 4 : 3;
      for (const state of [null, undefined])
        compareState(action, { ...facts, revision, state } as StateFacts);
      for (const stage of stages)
        for (const holdReason of namedHolds)
          compareState(action, {
            ...facts,
            revision,
            state: { stage, holdReason, revision: 4 },
          });
    }
  }
});

test(
  "all actions, stages, named holds and decision facts agree with 3b68414",
  { timeout: 60_000 },
  () => {
    for (const action of actions)
      for (const stage of stages)
        for (const holdReason of namedHolds)
          for (const latestReviewKind of reviewKinds)
            for (const { hasPr, ...facts } of decisionRows)
              compareDecision(action, {
                ...facts,
                latestReviewKind,
                state: { stage, holdReason, prNumber: hasPr ? 1 : null },
              });
  },
);

test(
  "host Check and Planner overturn precedence agree with 3b68414",
  { timeout: 60_000 },
  () => {
    const states = [
      null,
      ...stages.flatMap((stage) =>
        namedHolds.map((holdReason) => ({ stage, holdReason })),
      ),
    ];
    for (const hostCheck of hostChecks) {
      assert.equal(
        current.runningV2HostCheckError(hostCheck),
        legacy.runningV2HostCheckError(hostCheck),
      );
      for (const goalStatus of goalStatuses)
        for (const state of states)
          for (const row of plannerRows) {
            const facts = {
              ...row,
              state,
              hostCheck,
              goalStatus,
            } as PlannerFacts;
            const before = legacy.plannerOverturnError(facts);
            const after = current.plannerOverturnError(facts);
            if (after !== before)
              assert.equal(after, before, JSON.stringify(facts));
          }
    }
  },
);

test("Check request binding agrees with 3b68414 for every fact", () => {
  const rows = booleanRows([
    "present",
    "configured",
    "headMatches",
    "baseMatches",
  ]);
  for (const stage of stages)
    for (const { present, configured, headMatches, baseMatches } of rows) {
      const state = {
        stage,
        candidateCommit: "candidate",
        baseMainCommit: "base",
      };
      const request = present
        ? {
            head: headMatches ? "candidate" : "other",
            base: baseMatches ? "base" : "other",
          }
        : null;
      assert.equal(
        current.v2TaskCheckRequestMatches(state, request, configured),
        legacy.v2TaskCheckRequestMatches(state, request, configured),
        JSON.stringify({ state, request, configured }),
      );
    }
});

test("resume agrees with 3b68414 for every stage and known hold code", () => {
  for (const stage of stages)
    for (const holdReason of [...namedHolds, "future-hold"]) {
      const state = { stage, holdReason };
      assert.equal(
        current.resumableV2Hold(state),
        legacy.resumableV2Hold(state),
        JSON.stringify(state),
      );
      for (const boundaryHeld of bools) {
        assert.equal(
          current.resumableV2Hold(state, boundaryHeld),
          legacy.resumableV2Hold(state, boundaryHeld),
          JSON.stringify({ state, boundaryHeld }),
        );
      }
    }
});

const openHold = fc
  .stringMatching(/^[a-z0-9-]{1,64}$/)
  .filter((hold) => hold !== "undefined");

test("10,000 generated action inputs agree with 3b68414", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(...actions),
      fc.record({
        stage: fc.constantFrom(...stages),
        holdReason: fc.oneof(
          fc.constantFrom(...namedHolds, "future-hold"),
          openHold,
        ),
      }),
      fc.constantFrom(...reviewKinds),
      fc.constantFrom(...decisionRows),
      fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
      fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER - 1 }),
      fc.constantFrom(...stateRows),
      (
        action,
        stageAndHold,
        latestReviewKind,
        { hasPr, ...facts },
        prNumber,
        revision,
        row,
      ) => {
        const state = { ...stageAndHold, prNumber: hasPr ? prNumber : null };
        compareDecision(action, { ...facts, state, latestReviewKind });
        compareState(action, {
          ...row,
          state: { ...state, revision },
          revision: row.revisionMatches ? revision : revision + 1,
        });
        assert.equal(
          current.resumableV2Hold(state, facts.plannerOverturnBoundaryHeld),
          legacy.resumableV2Hold(state, facts.plannerOverturnBoundaryHeld),
        );
      },
    ),
    { seed: 20261222, numRuns: 10_000 },
  );
});

const invalid = "invalid-transition";
const reviewState = {
  stage: "human-review",
  holdReason: null,
  prNumber: 1,
} as const;
const decisionFacts: ActionFacts = {
  state: reviewState,
  publishReady: true,
  latestReviewKind: undefined,
  unresolvedMerge: false,
  checkRequestMatches: true,
  checkConfigurationCurrent: true,
  heldMergeObserved: true,
  plannerOverturnBoundaryHeld: true,
};
const entryFacts: StateFacts = {
  state: { ...reviewState, revision: 4 },
  revision: 4,
  goalDiscarding: false,
  hostCheckPresent: false,
};
const plannerFacts: PlannerFacts = {
  state: reviewState,
  goalStatus: "active",
  hostCheck: null,
  goalDiscarding: false,
  hasJournalRoom: true,
  unresolvedMerge: false,
  hasAnswer: true,
};

test("Resume decisions agree with 3b68414 when the Planner boundary flag is omitted", () => {
  const { plannerOverturnBoundaryHeld: _, ...facts } = decisionFacts;
  for (const holdReason of namedHolds) {
    compareDecision("resume", {
      ...facts,
      state: { stage: "check", holdReason, prNumber: null },
    } as ActionFacts);
  }
});

function assertTransitionPair(
  before: unknown,
  after: unknown,
  expectedBefore: unknown,
) {
  assert.deepEqual([before, after], [expectedBefore, invalid]);
}

// 意図した差。2026-12-22 の人の決定に従い、保存された不正な事実から操作を許可しない。
for (const [label, fields, resumeBefore, approveBefore, plannerBefore] of [
  [
    "unknown stage",
    { stage: "future-stage", holdReason: "review-concern" },
    true,
    invalid,
    invalid,
  ],
  [
    "inherited property as stage",
    { stage: "constructor", holdReason: "review-concern" },
    true,
    invalid,
    invalid,
  ],
  ["missing hold", { holdReason: undefined }, false, null, null],
  ["empty hold", { holdReason: "" }, false, null, null],
  ["invalid hold code", { holdReason: "undefined" }, true, invalid, invalid],
  ["non-string hold", { holdReason: 1 }, true, invalid, invalid],
  [
    "overlong hold code",
    { holdReason: "a".repeat(65) },
    true,
    invalid,
    invalid,
  ],
] as const) {
  test(`stored state compatibility / ${label}`, () => {
    const state = {
      ...reviewState,
      ...fields,
      revision: 4,
    } as unknown as ActionFacts["state"] & NonNullable<StateFacts["state"]>;
    const entry = { ...entryFacts, state };
    const decision = { ...decisionFacts, state };
    const planner = { ...plannerFacts, state };
    assertTransitionPair(
      legacy.v2TaskActionStateError("withdraw", entry),
      current.v2TaskActionStateError("withdraw", entry),
      null,
    );
    assertTransitionPair(
      legacy.v2TaskActionDecision("approve", decision),
      current.v2TaskActionDecision("approve", decision),
      approveBefore,
    );
    assertTransitionPair(
      legacy.v2TaskActionDecision("resume", decision),
      current.v2TaskActionDecision("resume", decision),
      resumeBefore ? null : invalid,
    );
    assert.deepEqual(
      [
        legacy.resumableV2Hold(state, true),
        current.resumableV2Hold(state, true),
      ],
      [resumeBefore, false],
    );
    assertTransitionPair(
      legacy.plannerOverturnError(planner),
      current.plannerOverturnError(planner),
      plannerBefore,
    );
  });
}

for (const [label, state, overrides, expectedBefore] of [
  [
    "missing hold during Goal discard",
    { stage: "plan", holdReason: undefined },
    { goalDiscarding: true },
    "goal-discarding",
  ],
  [
    "unknown stage during merge",
    { stage: "future-stage", holdReason: null },
    { unresolvedMerge: true },
    "merge-in-flight",
  ],
] as const) {
  test(`stored Planner overturn precedence / ${label}`, () => {
    const facts = {
      ...plannerFacts,
      ...overrides,
      state: state as unknown as PlannerFacts["state"],
    };
    assertTransitionPair(
      legacy.plannerOverturnError(facts),
      current.plannerOverturnError(facts),
      expectedBefore,
    );
  });
}

for (const [label, revision] of [
  ["negative", -1],
  ["fractional", 1.5],
  ["unsafe", Number.MAX_SAFE_INTEGER + 1],
  ["missing", undefined],
] as const) {
  test(`stored revision compatibility / ${label}`, () => {
    const facts = {
      ...entryFacts,
      state: { ...reviewState, revision },
      revision,
    } as StateFacts;
    assertTransitionPair(
      legacy.v2TaskActionStateError("approve", facts),
      current.v2TaskActionStateError("approve", facts),
      null,
    );
  });
}

for (const prNumber of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"]) {
  test(`stored PR number compatibility / ${JSON.stringify(prNumber)}`, () => {
    const facts = {
      ...decisionFacts,
      state: { ...reviewState, prNumber },
    } as ActionFacts;
    assertTransitionPair(
      legacy.v2TaskActionDecision("approve", facts),
      current.v2TaskActionDecision("approve", facts),
      null,
    );
  });
}

type CheckState = Parameters<typeof legacy.v2TaskCheckRequestMatches>[0];
type CheckRequest = Parameters<typeof legacy.v2TaskCheckRequestMatches>[1];

const checkPins = { head: "head", base: "base" };
for (const [label, pins, storedRequest, expectedBefore] of [
  ["missing request", checkPins, undefined, TypeError],
  ...(
    [
      ["missing", undefined],
      ["null", null],
      ["empty", ""],
      ["non-string", 4],
    ] as const
  ).flatMap(([label, oid]) =>
    (["head", "base"] as const).map((field) => {
      const pins = { ...checkPins, [field]: oid };
      return [`${label} ${field}`, pins, pins, true] as const;
    }),
  ),
] as const) {
  test(`stored Check binding compatibility / ${label}`, () => {
    const state = {
      stage: "check",
      candidateCommit: pins.head,
      baseMainCommit: pins.base,
    } as CheckState;
    const request = storedRequest as unknown as CheckRequest;
    if (expectedBefore === TypeError) {
      assert.throws(
        () => legacy.v2TaskCheckRequestMatches(state, request, true),
        TypeError,
      );
    } else {
      assert.equal(
        legacy.v2TaskCheckRequestMatches(state, request, true),
        expectedBefore,
      );
    }
    assert.equal(
      current.v2TaskCheckRequestMatches(state, request, true),
      false,
    );
  });
}
