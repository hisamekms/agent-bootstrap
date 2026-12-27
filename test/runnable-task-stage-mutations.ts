// 手動実行: bun run test/runnable-task-stage-mutations.ts
// 各変異は preload で読み込ませる。モデルや生成物は書き換えない。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  mutationHarnessTimeoutMs,
  throwIfMutationHarnessTimedOut,
  throwIfMutationTestTimedOut,
} from "./mutation-harness-timeout.ts";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

const model = "src/generated/domain/Workflow.ts";
const workflow = "src/local-orchestrator/workflow-store.ts";
const discard = "src/local-orchestrator/goal-discard-store.ts";
const conductorTests = "test/conductor-store.test.ts";
const goalTests = "test/goal-status.test.ts";

type Mutation = {
  label: string;
  path: string;
  before: string;
  after: string;
  testFile: string;
};

const plan = "(stage === 'plan')";
const rules: Mutation[] = [
  ...["plan", "implement", "check", "ai-review"].map((stage) => ({
    label: `${stage} を開始対象から外す`,
    path: model,
    before: `(stage === '${stage}')`,
    after: "false",
    testFile: conductorTests,
  })),
  ...["human-review", "merge-queue"].map((stage) => ({
    label: `${stage} を開始対象に加える`,
    path: model,
    before: plan,
    after: `(${plan} || (stage === '${stage}'))`,
    testFile: conductorTests,
  })),
];

const wiring: Mutation[] = [
  {
    label: "開始候補の段階を絞らない",
    path: workflow,
    before: "sqlList(stages.filter(runnableTaskStage))",
    after: "sqlList(stages)",
    testFile: conductorTests,
  },
  ...(
    [
      [
        "v2GoalDiscardTasks",
        "AND stage NOT IN (${terminalStageList})\n        ORDER BY rowid",
      ],
      ["terminalTaskChecks", "AND s.stage IN (${terminalStageList})"],
      ["discardIdle", "AND stage NOT IN (${terminalStageList}))"],
      [
        "deferredV2GoalWithdrawals",
        "AND s.stage NOT IN (${terminalStageList})",
      ],
    ] as const
  ).map(([query, before]) => ({
    label: `${query} で withdrawn を終端から外す`,
    path: discard,
    before,
    after: before.replace("${terminalStageList}", "'done'"),
    testFile: goalTests,
  })),
];
const mutations = [...rules, ...wiring];

function run(testFile: string, index?: number) {
  const label =
    index === undefined
      ? `runnable-task-stage baseline ${testFile}`
      : `runnable-task-stage mutation ${mutations[index]!.label}`;
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(index === undefined
        ? []
        : ["--preload", "./test/runnable-task-stage-mutations.ts"]),
      "--test-name-pattern",
      testFile === conductorTests ? "^Conductor starts " : "^Goal 破棄",
      testFile,
    ],
    {
      env: {
        ...process.env,
        AB_RUNNABLE_TASK_STAGE_MUTATION: index?.toString(),
      },
      encoding: "utf8",
      timeout: mutationHarnessTimeoutMs,
      killSignal: "SIGKILL",
    },
  );
  throwIfMutationHarnessTimedOut(result, label);
  throwIfMutationTestTimedOut(result, label);
  assert.ifError(result.error);
  return result;
}

function replaceOnce(source: string, { before, after, label }: Mutation) {
  const index = source.indexOf(before);
  assert.ok(index >= 0, label);
  assert.equal(source.indexOf(before, index + before.length), -1, label);
  return source.replace(before, () => after);
}

if (import.meta.main) {
  for (const testFile of [conductorTests, goalTests]) {
    const baseline = run(testFile);
    assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  }
  let detected = 0;
  for (const [index, mutation] of mutations.entries()) {
    const result = run(mutation.testFile, index);
    const failed = /^\(fail\) (?!<unknown>)([^\n]+)/m.exec(result.stderr)?.[1];
    if (
      result.status === 1 &&
      failed &&
      !result.stderr.includes("Unhandled error between tests")
    ) {
      detected++;
      console.log(`検出 ${mutation.label} — ${failed}`);
    } else {
      console.error(
        `未検出 ${mutation.label}\n${result.stdout}${result.stderr}`,
      );
    }
  }
  console.log(
    `${detected}/${mutations.length}（モデル ${rules.length}、配線 ${wiring.length}）`,
  );
  assert.equal(detected, mutations.length);
} else {
  const mutation =
    mutations[Number(process.env.AB_RUNNABLE_TASK_STAGE_MUTATION)];
  assert.ok(mutation);
  preloadStoreHoldSource(
    "runnable-task-stage-mutation",
    new RegExp("/" + mutation.path.replace(".", "\\.") + "$"),
    (path) => {
      const source = readFileSync(path, "utf8");
      if (mutation.path !== model) return replaceOnce(source, mutation);
      const declaration =
        /export function runnableTaskStage\(stage: string\): boolean \{[^}]+\}/;
      const match = source.match(declaration);
      assert.ok(match, mutation.label);
      return source.replace(declaration, () => replaceOnce(match[0], mutation));
    },
  );
}
