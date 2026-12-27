// 手動実行: bun run test/terminal-stage-literals-mutations.ts
// 各変異は preload で読み込み、実 DB のテストで検査する。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  mutationHarnessTimeoutMs,
  throwIfMutationHarnessTimedOut,
  throwIfMutationTestTimedOut,
} from "./mutation-harness-timeout.ts";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

const terminalStageLiteralsTimeoutMs = mutationHarnessTimeoutMs;

type Mutation = {
  label: string;
  path: string;
  testFile: string;
  testName: string;
  before: string;
  behaviorallyObservable?: boolean;
};

const testFile = "test/goal-planning.test.ts";
const mutations: Mutation[] = [
  {
    label: "prepareGoalHandoffs の対象抽出",
    path: "src/local-orchestrator/store.ts",
    testFile,
    testName: "prepareGoalHandoffs records a withdrawn Task's executor handoff",
    before: "AND stage IN (${terminalStageList}) ORDER BY updated_at, task_id",
  },
  {
    label: "idleGoal の終端判定",
    path: "src/local-orchestrator/goal-planning-store.ts",
    testFile,
    testName:
      "idle planning and planning triggers include both terminal stage records",
    before:
      "WHERE t.goal_id = g.id AND (s.stage NOT IN (${terminalStageList})\n      OR",
  },
  {
    label: "planningTrigger の終端イベント判定",
    path: "src/local-orchestrator/goal-planning-store.ts",
    testFile,
    testName:
      "idle planning and planning triggers include both terminal stage records",
    before: "json_extract(e.data, '$.to') IN (${terminalStageList})",
  },
  {
    label: "appendTerminalTaskNotes の終端記録",
    path: "src/local-orchestrator/goal-planning-store.ts",
    testFile,
    testName: "prepareGoalHandoffs records a withdrawn Task's executor handoff",
    before:
      "s.stage IN (${terminalStageList})\n             AND e.subject_kind",
  },
  {
    label: "heldTasks 集計の終端判定",
    path: "src/local-orchestrator/store.ts",
    testFile: "test/conductor-store.test.ts",
    testName: "Goal turn facts exclude held done and withdrawn Tasks",
    before:
      'AND s.stage NOT IN (${terminalStageList}) AND NOT ${v2AiHold("s")}) AS heldTasks,',
  },
  {
    label: "operator problems の終端判定",
    path: "src/local-orchestrator/store.ts",
    testFile: "test/conductor-store.test.ts",
    testName: "operator problems omit held done and withdrawn Tasks",
    before:
      "AND s.stage NOT IN (${terminalStageList})\n            AND (${v2StageRecordRejected",
  },
  {
    label: "holdSuspendedV2Tasks の候補抽出",
    path: "src/local-orchestrator/store.ts",
    testFile: "test/local-orchestrator-v2-store-holds.test.ts",
    testName: "workflow suspension: publish-disabled, audit fails false",
    before:
      "JOIN goals g ON g.id = s.goal_id WHERE g.status = 'active'\n          AND s.stage NOT IN (${terminalStageList})",
    behaviorallyObservable: false,
  },
  {
    label: "inbox waits の終端判定",
    path: "src/local-orchestrator/store.ts",
    testFile: "test/conductor-store.test.ts",
    testName: "inbox omits a withdrawn Task with unreadable recovery",
    before:
      "JOIN goal_workflows w ON w.goal_id = g.id AND w.workflow = 'v2'\n               WHERE s.stage NOT IN (${terminalStageList})",
  },
  {
    label: "v2BaseFenced の終端判定",
    path: "src/local-orchestrator/workflow-store.ts",
    testFile: "test/conductor-store.test.ts",
    testName:
      "base fence ignores authorized merges for done and withdrawn Tasks",
    before:
      "SELECT 1 FROM task_stages s WHERE s.task_id = e.subject_id\n           AND s.stage NOT IN (${terminalStageList})",
  },
  {
    label: "operatorGoalTurn の破棄中 Task 判定",
    path: "src/local-orchestrator/operator-read.ts",
    testFile,
    testName: "discarding Goal ownership ignores done and withdrawn Tasks",
    before:
      "WHERE s.goal_id = ?\n           AND s.stage NOT IN (${terminalStageList})\n           AND s.hold_reason <> 'withdraw-pending' ORDER BY s.rowid LIMIT 1",
  },
  {
    label: "decisionSnapshot の終端 Task 除外",
    path: "src/local-orchestrator/decision-history.ts",
    testFile: "test/conductor-store.test.ts",
    testName:
      "decision snapshot excludes candidates from done and withdrawn Tasks",
    before:
      "AND s.stage NOT IN (${terminalStageList})\n           AND NOT EXISTS (",
  },
  {
    label: "Investigator 候補の終端判定",
    path: "src/local-orchestrator/investigator-runtime.ts",
    testFile: "test/investigator-holds.test.ts",
    testName: "Investigator skips withdrawn held Tasks when routing candidates",
    before:
      "AND s.stage NOT IN (${terminalStageList}) ORDER BY s.updated_at, s.task_id",
  },
  {
    label: "stall observations の終端判定",
    path: "src/local-orchestrator/stall-detection.ts",
    testFile: "test/local-orchestrator-operator-read.test.ts",
    testName:
      "stall observation clears a withdrawn Task's earlier stall as inactive",
    before:
      "AND (s.stage NOT IN (${terminalStageList}) OR t.status IN ('running', 'awaiting-host-check', 'failed'))",
  },
];

function run(mutation: Mutation, index?: number) {
  const label = `terminal-stage-literals ${index === undefined ? "baseline" : "mutation"} ${mutation.label}`;
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(index === undefined
        ? []
        : ["--preload", "./test/terminal-stage-literals-mutations.ts"]),
      "--test-name-pattern",
      mutation.testName,
      mutation.testFile,
    ],
    {
      env: { ...process.env, AB_TERMINAL_STAGE_MUTATION: index?.toString() },
      encoding: "utf8",
      timeout: terminalStageLiteralsTimeoutMs,
      killSignal: "SIGKILL",
    },
  );
  throwIfMutationHarnessTimedOut(result, label, terminalStageLiteralsTimeoutMs);
  throwIfMutationTestTimedOut(result, label);
  if (result.error) throw result.error;
  return result;
}

function inject(path: string, mutation: Mutation) {
  const escaped = path.replaceAll("/", "\\/").replaceAll(".", "\\.");
  preloadStoreHoldSource(
    "terminal-stage-literal-mutation",
    new RegExp(`/${escaped}$`),
    (sourcePath) => {
      const source = readFileSync(sourcePath, "utf8");
      assert.equal(source.split(mutation.before).length - 1, 1, mutation.label);
      return source.replace(
        mutation.before,
        mutation.before.replace("${terminalStageList}", "'done'"),
      );
    },
  );
}

if (import.meta.main) {
  let detected = 0;
  let equivalent = 0;
  for (const [index, mutation] of mutations.entries()) {
    const baseline = run(mutation);
    assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
    const result = run(mutation, index);
    if (
      mutation.behaviorallyObservable !== false &&
      result.status === 1 &&
      /\(fail\)/.test(result.stdout + result.stderr)
    ) {
      detected++;
      console.log(`検出 ${mutation.label}`);
    } else if (
      mutation.behaviorallyObservable === false &&
      result.status === 0
    ) {
      equivalent++;
      console.log(`同値変異 ${mutation.label}`);
    } else {
      console.error(
        `未検出 ${mutation.label}\n${result.stdout}${result.stderr}`,
      );
    }
  }
  console.log(`${detected}/${mutations.length} 検出、同値 ${equivalent}`);
  assert.equal(detected + equivalent, mutations.length);
} else {
  const index = Number(process.env.AB_TERMINAL_STAGE_MUTATION);
  const mutation = mutations[index];
  assert.ok(mutation);
  inject(mutation.path, mutation);
}
