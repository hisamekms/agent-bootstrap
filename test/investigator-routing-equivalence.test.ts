import assert from "node:assert/strict";
import { test } from "node:test";
import { stopCodesByKind } from "../src/generated/domain/stop-codes.ts";
import {
  DIAGNOSIS_REPLAN_LIMIT,
  INVESTIGATOR_STAGE_RETRY_LIMIT,
  investigatorAnswerSchema,
  nextConsecutiveReplans,
  routeDiagnosis,
  type Diagnosis,
  type DiagnosisResult,
  type DiagnosisState,
} from "../src/local-orchestrator/investigator.ts";
import {
  classifyStop,
  stopCodeToWire,
  type StopReason,
} from "../src/local-orchestrator/stop-reasons.ts";
import * as reference from "./fixtures/investigator-routing-4c27986b/decisions.ts";

const current = { stage: "check", target: "test", evidence: "sha256:a" };
const otherStage = { ...current, stage: "implement" };
const otherTarget = { ...current, target: "build" };
const otherEvidence = { ...current, evidence: "sha256:b" };
const base: DiagnosisState = {
  taskBudgetExhausted: false,
  roundTrips: 1,
  roundTripLimit: 3,
  collisions: 0,
  collisionLimit: 3,
  stageRetries: 0,
  stageRetryLimit: 1,
  consecutiveReplans: 0,
  mayReplaceTask: true,
  holds: { policy: "pr5", previouslyDiagnosed: false },
};

function diagnosed(
  recommended: Diagnosis["recommended"],
  classification: Diagnosis["class"] = "task-content",
): DiagnosisResult {
  return {
    ok: true,
    diagnosis: {
      class: classification,
      recommended,
      evidence: [{ kind: "trace", ref: "fixture" }],
    },
  };
}

const answers = [
  "failed",
  { ok: false, error: "invalid-json" },
  { ok: false, error: "invalid-diagnosis" },
  { ok: false, error: "credential-leak" },
  ...investigatorAnswerSchema.properties.class.enum.flatMap((classification) =>
    investigatorAnswerSchema.properties.recommended.enum.map((recommended) =>
      diagnosed(recommended, classification),
    ),
  ),
] satisfies (DiagnosisResult | "failed")[];

const verifiedWait = classifyStop(
  {
    code: "rate-limit",
    deadlineMs: 300,
    hostResponse: { id: "response-1", retryAtMs: 120 },
  },
  0,
);
const stops: (StopReason | undefined)[] = [
  undefined,
  ...Object.values(stopCodesByKind).flatMap((codes) =>
    codes.map((code) => classifyStop({ code: stopCodeToWire(code) }, 0)),
  ),
  { kind: "scope-recovery", code: "needs-scope" },
  ...[null, 7, true, [], {}, ""].map((code) => classifyStop({ code }, 0)),
  classifyStop({ code: "rate-limit" }, 0),
  verifiedWait,
];

const histories: DiagnosisState["holds"][] = [
  base.holds,
  { policy: "pr5", previouslyDiagnosed: true },
  {
    policy: "pr5",
    previouslyDiagnosed: false,
    replacedTaskClass: "task-content",
  },
  { policy: "pr6", currentCause: current, previouslyDiagnosedCauses: [] },
  ...[current, otherStage, otherTarget, otherEvidence].flatMap(
    (cause) =>
      [
        {
          policy: "pr6",
          currentCause: current,
          previouslyDiagnosedCauses: [cause],
        },
        {
          policy: "pr6",
          currentCause: current,
          previouslyDiagnosedCauses: [],
          replacedTaskDiagnosis: { class: "task-content", cause },
        },
      ] satisfies DiagnosisState["holds"][],
  ),
  {
    policy: "pr6",
    currentCause: current,
    previouslyDiagnosedCauses: [otherStage, otherEvidence, current],
    replacedTaskDiagnosis: { class: "flaky", cause: current },
  },
];

test("investigator routing parity: every stop code, answer class and recommendation", () => {
  for (const stop of stops)
    for (const answer of answers)
      for (const holds of histories) {
        const state = { ...base, holds, ...(stop && { stop }) };
        assert.deepEqual(
          routeDiagnosis(answer, state),
          reference.routeDiagnosis(answer, state),
          JSON.stringify({ stop, answer, holds }),
        );
      }
});

test("investigator routing parity: overlapping stops and counter limits", () => {
  for (const stop of [
    undefined,
    verifiedWait,
    classifyStop({ code: "actor-failed" }, 0),
    classifyStop({ code: "credential-leak" }, 0),
    classifyStop({ code: "human-review" }, 0),
    classifyStop({ code: "journal-attempt-limit" }, 0),
  ])
    for (const answer of answers)
      for (const taskBudgetExhausted of [false, true])
        for (const roundTrips of [0, 2, 3, 4, Number.MAX_SAFE_INTEGER])
          for (const collisions of [2, 3, 4])
            for (const [stageRetries, consecutiveReplans, mayReplaceTask] of [
              [0, 0, true],
              [1, 0, true],
              [2, 0, true],
              [0, 1, true],
              [0, 2, true],
              [0, 3, true],
              [0, 0, false],
              [0, 2, false],
            ] as const) {
              const state = {
                ...base,
                taskBudgetExhausted,
                roundTrips,
                collisions,
                stageRetries,
                consecutiveReplans,
                mayReplaceTask,
                ...(stop && { stop }),
              };
              const actual = routeDiagnosis(answer, state);
              const expected = reference.routeDiagnosis(answer, state);
              assert.deepEqual(
                actual,
                expected,
                JSON.stringify({ answer, state }),
              );
            }
});

test("investigator routing parity: threshold constants and replan counting", () => {
  assert.equal(DIAGNOSIS_REPLAN_LIMIT, reference.DIAGNOSIS_REPLAN_LIMIT);
  assert.equal(
    INVESTIGATOR_STAGE_RETRY_LIMIT,
    reference.INVESTIGATOR_STAGE_RETRY_LIMIT,
  );
  for (const count of [0, 1, 2, 3, Number.MAX_SAFE_INTEGER])
    for (const event of ["merged", "replanned"] as const)
      assert.equal(
        nextConsecutiveReplans(count, event),
        reference.nextConsecutiveReplans(count, event),
      );
});

test("investigator routing rejection: malformed stored numbers never advance", () => {
  const emptyArray: unknown[] = [];
  const unsafe = Number.MAX_SAFE_INTEGER + 1;
  const invalid = [
    undefined,
    null,
    "",
    "0",
    "3",
    "broken",
    false,
    true,
    emptyArray,
    {},
    -1,
    0.5,
    unsafe,
  ];
  // 各行で旧判定が human だった入力を明示する。残りは旧判定の進行を止める。
  const cases = [
    ["roundTrips", "executor-fix", ["3", unsafe]],
    [
      "roundTripLimit",
      "executor-fix",
      [null, "", "0", false, true, emptyArray, -1, 0.5],
    ],
    ["collisions", "executor-fix", ["3", unsafe]],
    ["collisionLimit", "executor-fix", [null, "", "0", false, emptyArray, -1]],
    ["stageRetries", "retry-stage", ["3", true, unsafe]],
    ["stageRetryLimit", "retry-stage", [null, "", "0", false, emptyArray, -1]],
    ["consecutiveReplans", "replan", ["3", unsafe]],
  ] as const;
  for (const [field, recommendation, oldHolds] of cases)
    for (const value of invalid) {
      const state = { ...base, [field]: value };
      const answer = diagnosed(recommendation);
      const previous = reference.routeDiagnosis(answer, state);
      const label = field + "=" + (JSON.stringify(value) ?? "undefined");
      assert.equal(
        previous.action,
        oldHolds.some((old) => old === value) ? "human" : recommendation,
        label,
      );
      assert.deepEqual(
        routeDiagnosis(answer, state),
        { action: "human", reason: "investigator-routing-record" },
        label,
      );
    }
});
