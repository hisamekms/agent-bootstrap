import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import {
  goalBoundaryHoldRecord,
  plannerScanFailures,
  planningState,
  planningTrigger,
} from "../src/local-orchestrator/goal-planning-store.ts";
import type {
  Connection,
  OrchestratorStore,
} from "../src/local-orchestrator/store.ts";
import {
  goalBoundaryHoldRecord as previousBoundaryHold,
  plannerScanFailures as previousScanFailures,
  planningState as previousPlanningState,
} from "./fixtures/planning-admission-4ec3385e/goal-planning-store.ts";
import { PreviousPlanningCandidates } from "./fixtures/planning-admission-4ec3385e/store.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

const records = [
  ["goal.planner-authorized", {}],
  ["goal.planner-settled", {}],
  ["goal.planner-rejected", { reason: "scan-incomplete" }],
  ["goal.planner-rejected", { reason: "planner-actor-failed" }],
  ["goal.v2-held", { reason: "credential-leak" }],
  ["goal.v2-held", { reason: "scan-incomplete" }],
  ["goal.v2-held", { reason: "needs-human" }],
  ["goal.v2-held", {}],
  ["goal.v2-held", { reason: 42 }],
  ["goal.boundary-hold-cleared", {}],
  ["goal.planner-rejected", { reason: "scan-incomplete" }, "other-trigger"],
  ["goal.v2-held", { reason: "credential-leak" }, "other-goal"],
] as const;

type Record = (typeof records)[number];
type Candidate = ReturnType<OrchestratorStore["nextGoalPlanningCandidate"]>;
type Observation = { candidate: Candidate; holds: unknown[] };

function* histories(
  remaining: number,
  history: readonly Record[] = [],
): Generator<readonly Record[]> {
  yield history;
  if (remaining === 0) return;
  for (const record of records)
    yield* histories(remaining - 1, [...history, record]);
}

function withJournalRows<T>(db: Connection, run: () => T): T {
  db.exec("SAVEPOINT planning_admission_fixture");
  try {
    return run();
  } finally {
    db.exec("ROLLBACK TO planning_admission_fixture");
    db.exec("RELEASE planning_admission_fixture");
  }
}

test(
  "Planner の集計・境界記録・候補判定が長さ 0〜4 の記録で 4ec3385e と一致する",
  { timeout: 60_000 },
  () => {
    using f = orchestratorFixture("planning-admission-equivalence-");
    const { store } = f;
    store.configureWorkflow("v2");
    const proposal = store.proposeGoal(
      {
        title: "Document planning",
        description: "Add a fixture.",
        acceptance: ["Explain the fixture"],
        scope: {
          actors: ["Executor"],
          profiles: ["base"],
          paths: ["docs/"],
          maxTasks: 5,
          budgets: { maxExecutionMs: 500, maxRetries: 1, maxTokens: 500 },
        },
      },
      { kind: "operator" },
    );
    const { goalId: id } = store.decide(proposal.id, {
      digest: proposal.digest,
      answerer: { kind: "human" },
      decision: "approve",
    });
    assert.ok(id);
    const previous = new PreviousPlanningCandidates(
      store.getGoal.bind(store),
      store.workflowWrite.bind(store),
    );
    const baseAt = Date.parse("2026-01-01T12:00:00Z");
    const scanCounts = new Set<number>();
    const candidateInputs = new Set<string>();
    let journalComparisons = 0;
    let candidateComparisons = 0;
    let differences = 0;
    let invalidTimeChecks = 0;
    let firstDifference: unknown;

    const compareHistories = (db: Connection) => {
      const trigger = planningTrigger(db, id)!;
      assert.ok(trigger);
      const insert = db.query(
        `INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
         VALUES (?, ?, ?, 'goal', ?, ?)`,
      );
      const latestPosition = db.query<{ position: number }>(
        "SELECT max(rowid) AS position FROM events",
      );
      const newHolds = db.query<{ data: string }>(
        "SELECT data FROM events WHERE rowid > ? AND kind = 'goal.v2-held'",
      );
      const observe = (next: () => Candidate): Observation =>
        withJournalRows(db, () => {
          const position = latestPosition.get()!.position;
          return {
            candidate: next(),
            holds: newHolds.all(position).map(({ data }) => JSON.parse(data)),
          };
        });

      const compare = (before: unknown, after: unknown, scenario: object) => {
        if (isDeepStrictEqual(before, after)) return;
        differences++;
        firstDifference ??= { ...scenario, before, after };
      };

      for (const history of histories(4)) {
        const hasAuthorization = history.some(
          ([kind]) => kind === "goal.planner-authorized",
        );
        const hasRejection = history.some(
          ([kind]) => kind === "goal.planner-rejected",
        );
        const hasScanFailure = history.some(
          ([kind, data]) =>
            kind === "goal.planner-rejected" &&
            data.reason === "scan-incomplete",
        );
        // 対照になる記録がある場合だけ、実行 ID と時刻の変種を作る。
        const executionIds =
          hasAuthorization && hasRejection
            ? ["matching", "different"]
            : ["matching"];
        const invalidTimes = hasScanFailure ? [false, true] : [false];
        for (const executionId of executionIds) {
          for (const invalidTime of invalidTimes) {
            withJournalRows(db, () => {
              let consecutiveScans = 0;
              for (const [index, [kind, data, scope]] of history.entries()) {
                const scan =
                  kind === "goal.planner-rejected" &&
                  data.reason === "scan-incomplete";
                if (scope !== "other-goal") {
                  if (scan) consecutiveScans++;
                  else if (
                    kind === "goal.planner-rejected" ||
                    kind === "goal.planner-settled" ||
                    kind === "goal.boundary-hold-cleared"
                  )
                    consecutiveScans = 0;
                }
                insert.run(
                  `fixture-${index}`,
                  scan && invalidTime
                    ? "unreadable-time"
                    : new Date(baseAt - index * 1_000).toISOString(),
                  kind,
                  scope === "other-goal" ? "other-goal" : id,
                  JSON.stringify({
                    ...data,
                    triggerEventId:
                      scope === "other-trigger" ? "other-trigger" : trigger,
                    executionId:
                      kind === "goal.planner-authorized"
                        ? "matching"
                        : executionId,
                  }),
                );
              }
              scanCounts.add(consecutiveScans);
              const event = planningTrigger(db, id)!;
              const state = previousPlanningState(db, id, event);
              const scan = previousScanFailures(db, id);
              const hold = previousBoundaryHold(db, id);
              const scenario = { history, executionId, invalidTime };
              journalComparisons++;
              compare(
                { state, scan, hold },
                {
                  state: planningState(db, id, event),
                  scan: plannerScanFailures(db, id),
                  hold: goalBoundaryHoldRecord(db, id),
                },
                scenario,
              );

              const turn = { event, ...state, scan };
              // 記録の全順列で SQL の結果を比較する。候補の判定と待ち時間は、
              // 同じ集計結果と境界記録を持つ履歴のうち 1 件で実際の Store を通す。
              const candidateInput = JSON.stringify([
                turn,
                hold,
                consecutiveScans,
              ]);
              if (candidateInputs.has(candidateInput)) return;
              candidateInputs.add(candidateInput);
              const retryAt =
                scan[0] && Date.parse(scan[0].at) + 30_000 * scan.length;
              const times =
                retryAt === undefined || invalidTime
                  ? [baseAt]
                  : [retryAt - 1, retryAt, retryAt + 1];
              for (const now of times) {
                const before: Observation = observe((): Candidate => {
                  const next = previous
                    .goalPlanningCandidates(now, [{ id, turn }])
                    .next();
                  return next.done ? undefined : next.value;
                });
                const after = observe(() =>
                  store.nextGoalPlanningCandidate(now),
                );
                if (
                  invalidTime &&
                  scan.length > 0 &&
                  scan.length < 3 &&
                  !state.settled &&
                  !state.blocked
                ) {
                  invalidTimeChecks++;
                  assert.equal(Number.isNaN(before.candidate?.retryAt), true);
                  assert.deepEqual(before.holds, []);
                  assert.deepEqual(after, {
                    candidate: undefined,
                    holds: [
                      { triggerEventId: event, reason: "scan-incomplete" },
                    ],
                  });
                } else {
                  candidateComparisons++;
                  compare(before, after, { ...scenario, now });
                }
              }
            });
          }
        }
      }
    };
    store.workflowRead((db) => withJournalRows(db, () => compareHistories(db)));

    console.log(
      `Planner 判定の比較 ${journalComparisons} 件（集計）、${candidateComparisons} 件（候補）、差分 ${differences} 件、時刻破損による保留 ${invalidTimeChecks} 件`,
    );
    assert.deepEqual([...scanCounts].sort(), [0, 1, 2, 3, 4]);
    assert.equal(journalComparisons, 40_733);
    assert.equal(candidateComparisons, 3_081);
    assert.equal(differences, 0, JSON.stringify(firstDifference));
    assert.equal(invalidTimeChecks, 53);
  },
);
