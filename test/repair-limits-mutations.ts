// 手動実行: bun run test/repair-limits-mutations.ts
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
const store = "src/local-orchestrator/repair-store.ts";
const taskLimitTest =
  "Repair allows repeated failures up to a durable per-Task limit";
const stageTest = "investigator repair stage: ";
const runnableStages = ["plan", "implement", "check", "ai-review"];

type RuleMutation = readonly [
  name: string,
  before: string,
  after: string,
  pattern: string,
];

const rules: RuleMutation[] = [
  ...[3, 5].map((limit): RuleMutation => [
    "maxTaskRepairs",
    "return 4;",
    `return ${limit};`,
    taskLimitTest,
  ]),
  [
    "repairActionLimit",
    "case 'RetryStage': return maxTaskRepairs();",
    "case 'RetryStage': return 2;",
    "Repair enforces the retry-stage action limit",
  ],
  ...[
    ["ResumeTask", "resume-task"],
    ["RestartTaskVm", "restart-task-vm"],
    ["ReleaseSlot", "release-slot"],
    ["RestartWorkplaceComponent", "restart-workplace-component"],
  ].flatMap(([kind, action]) =>
    [1, 3].map((limit): RuleMutation => [
      "repairActionLimit",
      `case '${kind}': return 2;`,
      `case '${kind}': return ${limit};`,
      `Repair stops repeated failures of ${action}`,
    ]),
  ),
  [
    "repairableTaskStage",
    "return runnableTaskStage(stage);",
    'return runnableTaskStage(stage) || stage === "human-review";',
    stageTest + "human-review",
  ],
  ...runnableStages.map((stage): RuleMutation => [
    "repairableTaskStage",
    "return runnableTaskStage(stage);",
    `return runnableTaskStage(stage) && stage !== "${stage}";`,
    stageTest + stage,
  ]),
];

const wiring: RuleMutation[] = [
  [
    "hasRepairAttemptsRemaining",
    "< maxTaskRepairs()",
    "<= maxTaskRepairs()",
    taskLimitTest,
  ],
  [
    "isRepairableStage",
    'typeof stage === "string" && repairableTaskStage(stage)',
    "true",
    stageTest + "human-review",
  ],
];

const mutations = [
  ...rules.map(([name, before, after, pattern]) => ({
    name,
    before,
    after,
    pattern,
    path: model,
  })),
  ...wiring.map(([name, before, after, pattern]) => ({
    name,
    before,
    after,
    pattern,
    path: store,
  })),
];

function run(pattern: string, label: string, index?: number) {
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(index === undefined
        ? []
        : ["--preload", "./test/repair-limits-mutations.ts"]),
      "--test-name-pattern",
      pattern,
      "test/investigator-holds.test.ts",
      "test/conductor-runtime.test.ts",
    ],
    {
      env: { ...process.env, AB_REPAIR_LIMITS_MUTATION: index?.toString() },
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

if (import.meta.main) {
  const pattern = [...new Set(mutations.map(({ pattern }) => pattern))].join(
    "|",
  );
  const baseline = run(pattern, "repair limits baseline");
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  let detected = 0;
  for (const [index, { name, after, pattern }] of mutations.entries()) {
    const label = `${name} → ${after}`;
    const result = run(pattern, label, index);
    const failed = /^\(fail\) (?!<unknown>)([^\n]+)/m.exec(result.stderr)?.[1];
    if (
      result.status === 1 &&
      failed?.includes(pattern) &&
      result.stderr.includes("ERR_ASSERTION") &&
      !result.stderr.includes("Unhandled error between tests")
    ) {
      detected++;
      console.log(`検出 ${label} — ${failed}`);
    } else {
      console.error(`未検出 ${label}\n${result.stdout}${result.stderr}`);
    }
  }
  console.log(
    `${detected}/${mutations.length}（モデル ${rules.length}、配線 ${wiring.length}）`,
  );
  assert.equal(detected, mutations.length);
} else {
  const mutation = mutations[Number(process.env.AB_REPAIR_LIMITS_MUTATION)];
  assert.ok(mutation);
  const { name, before, after, path } = mutation;
  const declaration = new RegExp(
    `^export function ${name}\\([\\s\\S]*?^}`,
    "m",
  );
  preloadStoreHoldSource(
    "repair-limits-mutation",
    new RegExp("/" + path.replace(".", "\\.") + "$"),
    (filename) => {
      const source = readFileSync(filename, "utf8");
      const match = source.match(declaration);
      assert.ok(match, name);
      const start = match[0].indexOf(before);
      assert.ok(start >= 0, before);
      assert.equal(match[0].indexOf(before, start + before.length), -1, before);
      return source.replace(declaration, () =>
        match[0].replace(before, () => after),
      );
    },
  );
}
