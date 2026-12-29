import assert from "node:assert/strict";
import { test } from "node:test";
import {
  investigatorScopeStops,
  investigatorTargetCanStart,
  investigatorTargetChecksAttachment,
  investigatorTargetDecision,
  investigatorTargetFresh,
  investigatorTargetHold,
  investigatorTargetReadsAttachmentBudget,
  investigatorTargetReviewConcern,
  investigatorTargetStop,
  type InvestigatorTargetDecision,
} from "../src/generated/domain/Workflow.ts";
import {
  target as legacyTarget,
  type TargetFacts,
} from "./fixtures/investigator-target-56e7082b/decisions.ts";
import { holdReasons } from "./fixtures/investigator-target-56e7082b/hold-reasons.ts";

function target(facts: TargetFacts): InvestigatorTargetDecision {
  const { stage, holdReason, run, stop, revision, prior } = facts;
  const stageDecision = investigatorTargetDecision({
    kind: "Stage",
    validStage: facts.validStage,
  });
  if (stageDecision !== "Target") return stageDecision;

  const hold = investigatorTargetHold(holdReason ?? undefined);
  const scopeDecision = investigatorTargetDecision({
    kind: "Scope",
    hold,
    ...(facts.currentRoute !== undefined && {
      currentRoute: facts.currentRoute,
    }),
    ...(facts.previousRoute !== undefined && {
      previousRoute: facts.previousRoute,
    }),
  });
  if (scopeDecision !== "Target") return scopeDecision;

  const replanning = hold === "Replanning";
  const reviewConcern = investigatorTargetReviewConcern(hold, stage);
  const fresh = investigatorTargetFresh(
    !!run,
    reviewConcern && facts.reviewExpired && !run,
  );
  const canStart = investigatorTargetCanStart(
    facts.investigate,
    replanning,
    reviewConcern,
  );
  const waitingDecision = investigatorTargetDecision({
    kind: "Waiting",
    fresh,
    canStart,
    goalBoundary: facts.goalBoundary,
    goalWaiting: facts.goalWaiting,
    recoveryWaiting: facts.recoveryWaiting,
    stage,
    hold,
  });
  if (waitingDecision !== "Target") return waitingDecision;

  const stopClass = investigatorTargetStop(
    stop.kind,
    stop.diagnosable,
    stop.code,
  );
  const repeated = reviewConcern && facts.priorReviewConcern;
  const priorFacts = prior && { priorRevision: prior.revision };
  const diagnosisDecision = investigatorTargetDecision({
    kind: "Diagnosis",
    replanning,
    fresh,
    repeated,
    stop: stopClass,
    revision,
    ...priorFacts,
  });
  if (diagnosisDecision !== "Target") return diagnosisDecision;

  const checkAttachment = investigatorTargetChecksAttachment(
    replanning,
    fresh,
    repeated,
    stopClass,
  );
  const attachmentDecision = investigatorTargetDecision({
    kind: "Attachment",
    checkAttachment,
    exhausted: facts.exhausted,
    fallbackExhausted:
      checkAttachment &&
      investigatorTargetReadsAttachmentBudget(
        facts.exhausted,
        facts.hasSnapshot,
      ) &&
      facts.fallbackExhausted,
    revision,
    ...priorFacts,
    sameHold: prior?.decision?.reason === holdReason,
    sameCause: facts.sameCause,
    reviewConcern,
  });
  if (attachmentDecision !== "Target") return attachmentDecision;

  const repairDecision = investigatorTargetDecision({
    kind: "Repair",
    invalidRepair: facts.invalidRepair,
  });
  if (repairDecision !== "Target") return repairDecision;
  return investigatorTargetDecision({
    kind: "Routing",
    malformed: facts.malformed,
    invalidOrigin: facts.invalidOrigin,
    hasSnapshot: facts.hasSnapshot,
    hasRun: !!run,
    validRunCause: !!run?.validCause,
    ...(typeof run?.executionId === "string" && { runId: run.executionId }),
    validRunAttachment: typeof run?.attachment === "boolean",
  });
}

const revision = 3;
const base: TargetFacts = {
  validStage: true,
  stage: "check",
  holdReason: "actor-failed",
  investigate: true,
  reviewExpired: false,
  priorReviewConcern: false,
  goalBoundary: false,
  goalWaiting: false,
  recoveryWaiting: false,
  stop: { kind: "human-only", diagnosable: true, code: "actor-failed" },
  revision,
  sameCause: false,
  hasSnapshot: true,
  exhausted: false,
  fallbackExhausted: false,
  invalidRepair: false,
  invalidOrigin: false,
  malformed: false,
};

const bools = [false, true] as const;
const priorRevisions = [
  undefined,
  revision - 2,
  revision - 1,
  revision,
  revision + 1,
];
const validRun = {
  validCause: true,
  executionId: "saved-run",
  attachment: false,
};
const runs = [
  undefined,
  validRun,
  { ...validRun, validCause: false },
  { ...validRun, executionId: 1 },
  { ...validRun, executionId: "" },
  { ...validRun, attachment: null },
];
const waits = bools.flatMap((goalBoundary) =>
  bools.flatMap((goalWaiting) =>
    bools.map((recoveryWaiting) => ({
      goalBoundary,
      goalWaiting,
      recoveryWaiting,
    })),
  ),
);

function compare() {
  let checked = 0;
  let differences = 0;
  let first:
    { facts: TargetFacts; actual: string; expected: string } | undefined;
  return {
    check(facts: TargetFacts) {
      const actual = target(facts);
      const expected = legacyTarget(facts);
      checked++;
      if (actual !== expected) {
        differences++;
        first ??= { facts, actual, expected };
      }
    },
    finish(label: string) {
      console.log(`${label}: ${checked} cases, ${differences} differences`);
      assert.equal(differences, 0, JSON.stringify(first));
    },
  };
}

test("investigator routing target parity: hold reasons, stops, prior revisions and runs", () => {
  const parity = compare();
  for (const holdReason of [...holdReasons, "future-hold", "", null])
    for (const stage of [
      "plan",
      "implement",
      "check",
      "ai-review",
      "human-review",
      "merge-queue",
    ])
      for (const kind of [
        "human-only",
        "budget-exhausted",
        "boundary-violation",
        "scope-recovery",
        "recoverable",
      ])
        for (const diagnosable of bools)
          for (const code of ["task-budget", "round-trip-limit"])
            for (const run of runs)
              for (const priorRevision of priorRevisions)
                parity.check({
                  ...base,
                  holdReason,
                  stage,
                  stop: { kind, diagnosable, code },
                  ...(run && { run }),
                  ...(priorRevision !== undefined && {
                    prior: { revision: priorRevision },
                  }),
                });
  parity.finish("hold, stop, prior, run");
});

test("investigator routing target parity: scope and waiting gates", () => {
  const parity = compare();
  const routes = [undefined, "reply", "human", "replan", "future-route"];
  for (const holdReason of [
    "replan-retry-limit",
    "repeated-scope-request",
    "replan-limit",
    "investigator-replan",
    "scope-replan",
    "check-retry",
    "goal-note-scan-retry",
    "host-recovery-resumed",
    "recovery-resumed",
    "base-unavailable",
    "review-concern",
    "actor-failed",
  ])
    for (const stage of ["plan", "check", "ai-review"])
      for (const validStage of bools)
        for (const investigate of bools)
          for (const reviewExpired of bools)
            for (const priorReviewConcern of bools)
              for (const diagnosable of bools)
                for (const run of [undefined, validRun])
                  for (const wait of waits)
                    for (const currentRoute of routes)
                      for (const previousRoute of routes)
                        parity.check({
                          ...base,
                          ...wait,
                          holdReason,
                          stage,
                          validStage,
                          investigate,
                          reviewExpired,
                          priorReviewConcern,
                          stop: { ...base.stop, diagnosable },
                          ...(run && { run }),
                          ...(currentRoute !== undefined && { currentRoute }),
                          ...(previousRoute !== undefined && { previousRoute }),
                        });
  parity.finish("scope and waiting");
});

test("investigator routing target parity: attachment limits and earlier causes", () => {
  const parity = compare();
  for (const holdReason of [
    "round-trip-limit",
    "review-concern",
    "investigator-replan",
    "scope-replan",
    "",
    null,
  ])
    for (const stage of ["check", "ai-review"])
      for (const reviewExpired of bools)
        for (const priorReviewConcern of bools)
          for (const sameCause of bools)
            for (const run of [undefined, validRun])
              for (const stop of [
                base.stop,
                {
                  kind: "budget-exhausted",
                  diagnosable: false,
                  code: "round-trip-limit",
                },
              ])
                for (const [hasSnapshot, exhausted, fallbackExhausted] of [
                  [true, false, false],
                  [true, true, false],
                  [false, false, true],
                  [false, false, false],
                ] as const)
                  for (const priorRevision of priorRevisions)
                    for (const decision of [
                      undefined,
                      { reason: holdReason },
                      { reason: "other-reason" },
                    ])
                      parity.check({
                        ...base,
                        holdReason,
                        stage,
                        reviewExpired,
                        priorReviewConcern,
                        sameCause,
                        hasSnapshot,
                        exhausted,
                        fallbackExhausted,
                        stop,
                        ...(run && { run }),
                        ...(priorRevision !== undefined && {
                          prior: {
                            revision: priorRevision,
                            ...(decision && { decision }),
                          },
                        }),
                      });
  parity.finish("attachment and history");
});

test("investigator routing target parity: overlapping corrupt records", () => {
  const parity = compare();
  for (const validStage of bools)
    for (const hasSnapshot of bools)
      for (const invalidRepair of bools)
        for (const invalidOrigin of bools)
          for (const malformed of bools)
            for (const run of runs)
              parity.check({
                ...base,
                validStage,
                hasSnapshot,
                invalidRepair,
                invalidOrigin,
                malformed,
                ...(run && { run }),
              });
  parity.finish("corrupt records");
});

test("investigator routing target reads: scope and recovery keep their short circuits", () => {
  for (const holdReason of [...holdReasons, "future-hold", "", null])
    for (const currentRoute of [undefined, "human", "replan", "reply"])
      assert.equal(
        investigatorScopeStops(
          investigatorTargetHold(holdReason ?? undefined),
          currentRoute,
          undefined,
        ),
        holdReason === "replan-limit" && currentRoute === "human",
      );
  for (const exhausted of bools)
    for (const hasSnapshot of bools)
      assert.equal(
        investigatorTargetReadsAttachmentBudget(exhausted, hasSnapshot),
        !exhausted && !hasSnapshot,
      );
});
