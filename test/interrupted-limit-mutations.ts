// 手動実行: bun run test/interrupted-limit-mutations.ts
// preload で変異を適用し、モデルと生成物は書き換えない。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

const model = "src/generated/domain/Workflow.ts";
const store = "src/local-orchestrator/workflow-store.ts";
const runtime = "src/local-orchestrator/conductor-runtime.ts";
const testFile = "test/conductor-runtime.test.ts";
const reasonTests = "resolution recovery uses the pinned candidate";
const limitTests =
  "consecutive interrupted attempts|consecutive Check interruptions|intervening retry record";

type Mutation = {
  label: string;
  path: string;
  before: string;
  after: string;
  testPattern: string;
  functionName?: string;
};

const rules: Mutation[] = [
  ...["interrupted", "executor-prompt-changed", "executor-vm-not-started"].map(
    (reason) => ({
      label: `${reason} をやり直し理由から外す`,
      path: model,
      functionName: "stageRetryReason",
      before: `(reason === '${reason}')`,
      after: "false",
      testPattern: `${reasonTests} after ${reason}$`,
    }),
  ),
  {
    label: "environment-resolution-resumed をやり直し理由に加える",
    path: model,
    functionName: "stageRetryReason",
    before: "(reason === 'executor-vm-not-started')",
    after:
      "((reason === 'executor-vm-not-started') || (reason === 'environment-resolution-resumed'))",
    testPattern: reasonTests,
  },
  {
    label: "上限を 1 から 2 にする",
    path: model,
    functionName: "interruptionLimitReached",
    before: ">= 1",
    after: ">= 2",
    testPattern: limitTests,
  },
  {
    label: "implement とほかの段階の分岐を入れ替える",
    path: model,
    functionName: "interruptionLimitReached",
    before: "(implementing ?",
    after: "(!implementing ?",
    testPattern: limitTests,
  },
];

const wiring: Mutation[] = [
  {
    label: "回復の理由を探すとき最後の理由をそのまま使う",
    path: store,
    before: 'stageRetryReason(lastStageReason ?? "")',
    after: "false",
    testPattern: reasonTests,
  },
  {
    label: "SQL でやり直しの記録を飛ばさない",
    path: store,
    before: "options?.skipStageRetry ? 1 : 0",
    after: "0",
    testPattern: reasonTests,
  },
  {
    label: "implement の中断件数をモデルへ渡さない",
    path: store,
    before: "interruptionLimitReached(\n    interruptedInRound,",
    after: "interruptionLimitReached(\n    0,",
    testPattern: limitTests,
  },
  {
    label: "Conductor がモデルの上限判定を使わない",
    path: runtime,
    before: "v2InterruptionLimitReached(db, task.id, state)",
    after: "false",
    testPattern: limitTests,
  },
];
const mutations = [...rules, ...wiring];

function run(testPattern: string, index?: number) {
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(index === undefined
        ? []
        : ["--preload", "./test/interrupted-limit-mutations.ts"]),
      "--test-name-pattern",
      testPattern,
      testFile,
    ],
    {
      env: {
        ...process.env,
        AB_INTERRUPTED_LIMIT_MUTATION: index?.toString(),
      },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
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
  const baseline = run(`${reasonTests}|${limitTests}`);
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  let detected = 0;
  for (const [index, mutation] of mutations.entries()) {
    const result = run(mutation.testPattern, index);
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
  const mutation = mutations[Number(process.env.AB_INTERRUPTED_LIMIT_MUTATION)];
  assert.ok(mutation);
  preloadStoreHoldSource(
    "interrupted-limit-mutation",
    new RegExp("/" + mutation.path.replace(".", "\\.") + "$"),
    (path) => {
      const source = readFileSync(path, "utf8");
      if (!mutation.functionName) return replaceOnce(source, mutation);
      const declaration = new RegExp(
        `export function ${mutation.functionName}\\([^}]+\\}`,
      );
      const match = source.match(declaration);
      assert.ok(match, mutation.label);
      return source.replace(declaration, () => replaceOnce(match[0], mutation));
    },
  );
}
