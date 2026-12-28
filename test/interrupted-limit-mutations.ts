// 手動実行: bun run test/interrupted-limit-mutations.ts
// preload で変異を適用し、モデルと生成物は書き換えない。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

const model = "src/generated/domain/Workflow.ts";
const store = "src/local-orchestrator/workflow-store.ts";
const runtime = "src/local-orchestrator/conductor-runtime.ts";
const runtimeTests = "test/conductor-runtime.test.ts";
const storeTests = "test/interrupted-limit-equivalence.test.ts";
const reasonTests = "resolution recovery uses the pinned candidate";
const limitTests =
  "consecutive interrupted attempts|consecutive Check interruptions|intervening retry record|reaches the interruption limit across";
const malformedInterruptionTests = "an interrupted record with revision";
const malformedResumeTests =
  'revision "999" leaves later integer interruptions countable';
const boundaryTests = "保留・段階の変更は中断上限の検索を止める";
const isolationTests = "壊れた中断と再開の記録";
const integerResumeRevision =
  "AND typeof(json_extract(data, '$.revision')) = 'integer'\n                    AND json_extract(data, '$.revision') >= ?2";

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
    label: "中断そのものを中断上限の検索で飛ばす",
    path: model,
    functionName: "interruptionRetryReason",
    before: "stageRetryReason(reason) && !(reason === 'interrupted')",
    after: "stageRetryReason(reason)",
    testPattern: limitTests,
  },
  {
    label: "上限を 1 から 2 にする",
    path: model,
    functionName: "maxAutomaticInterruptionRestarts",
    before: "return 1;",
    after: "return 2;",
    testPattern: limitTests,
  },
  {
    label: "SQL の候補にない理由をモデルのやり直し理由に加える",
    path: model,
    functionName: "stageRetryReason",
    before: "(reason === 'executor-vm-not-started')",
    after:
      "((reason === 'executor-vm-not-started') || (reason === 'unknown-reason'))",
    testPattern: "モデルの既知のやり直し理由を SQL の候補が網羅する",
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
    label: "implement 以外で最後の理由をそのまま使う",
    path: store,
    before:
      'lastV2StageReason(db, taskId, { skipStageRetry: "except-interrupted" })',
    after: "lastV2StageReason(db, taskId)",
    testPattern: "reaches the interruption limit across",
  },
  ...[
    ["保留の記録", "OR json_extract(data, '$.hold') IS NOT NULL"],
    [
      "段階が変わった記録",
      "OR json_extract(data, '$.from') IS NOT json_extract(data, '$.to')",
    ],
  ].map(([label, before]) => ({
    label: `${label}を中断上限の検索で飛ばす`,
    path: store,
    before: before!,
    after: "",
    testPattern: boundaryTests,
  })),
  {
    label: "理由のない同段階・保留なしの記録で中断上限の検索を止める",
    path: store,
    before: "NOT IN (${skippedReasons})",
    after:
      'NOT IN (${skippedReasons})${keepInterrupted ? " OR json_extract(data, \'$.reason\') IS NULL" : ""}',
    testPattern:
      "reaches the interruption limit across a record without a reason",
  },
  {
    label: "整数でない中断の revision を従来の比較だけで数える",
    path: store,
    before: "typeof(json_extract(data, '$.revision')) <> 'integer'",
    after: "0",
    testPattern: malformedInterruptionTests,
  },
  {
    label: "整数でない再開の revision を起点に使う",
    path: store,
    before: integerResumeRevision,
    after: "AND json_extract(data, '$.revision') >= ?2",
    testPattern: malformedResumeTests,
  },
  {
    label: "小数の再開の revision を起点に使う",
    path: store,
    before: integerResumeRevision,
    after: integerResumeRevision.replace(
      "= 'integer'",
      "IN ('integer','real')",
    ),
    testPattern:
      "operator-resume revision 999\\.5 leaves later integer interruptions countable",
  },
  {
    label: "ほかの Task の再開の revision を起点に使う",
    path: store,
    before:
      "WHERE subject_kind = 'task' AND subject_id = ?1 AND kind = 'task.stage-changed'\n                    AND json_extract(data, '$.reason') IN",
    after:
      "WHERE subject_kind = 'task' AND kind = 'task.stage-changed'\n                    AND json_extract(data, '$.reason') IN",
    testPattern: isolationTests,
  },
  {
    label: "中断の件数にほかの Task の記録を含める",
    path: store,
    before:
      "SELECT count(*) AS count FROM events WHERE subject_kind = 'task' AND subject_id = ?1",
    after: "SELECT count(*) AS count FROM events WHERE subject_kind = 'task'",
    testPattern: isolationTests,
  },
  {
    label: "implement の中断件数をモデルへ渡さない",
    path: store,
    before: "interruptionLimitReached(\n    interruptedInRound,",
    after: "interruptionLimitReached(\n    0,",
    testPattern: limitTests,
  },
  {
    label: "operator-resume を中断の数え直しの起点から外す",
    path: store,
    before: '  "operator-resume",\n  "environment-resolution-resumed",',
    after: '  "environment-resolution-resumed",',
    testPattern:
      "operator resume resets the implementation interruption allowance",
  },
  {
    label: "中断を数えるラウンドの始まりを常に 0 にする",
    path: store,
    before:
      "v2ImplementationRoundStart(db, state, { integerRevisionOnly: true })",
    after: "0",
    testPattern: "an interruption before the implementation round start",
  },
  {
    label: "中断上限で整数でないラウンドの起点をそのまま使う",
    path: store,
    before:
      "v2ImplementationRoundStart(db, state, { integerRevisionOnly: true })",
    after: "v2ImplementationRoundStart(db, state)",
    testPattern: "最新の実装ラウンドの revision が 2\\.5",
  },
  {
    label: "実装ラウンドの起点と同じ revision の中断を数える",
    path: store,
    before: "OR json_extract(data, '$.revision') > COALESCE(",
    after: "OR json_extract(data, '$.revision') >= COALESCE(",
    testPattern: "an interruption at the implementation round start",
  },
  {
    label: "Check のフィードバックを探すときやり直しの記録を飛ばさない",
    path: runtime,
    before: "lastV2StageReason(db, state.taskId, { skipStageRetry: true })",
    after: "lastV2StageReason(db, state.taskId)",
    testPattern:
      "resolution recovery ignores earlier Check feedback after a stage retry",
  },
  {
    label: "Conductor がモデルの上限判定を使わない",
    path: runtime,
    before: "v2InterruptionLimitReached(db, state)",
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
      runtimeTests,
      storeTests,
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
  const baseline = run(
    mutations.map(({ testPattern }) => testPattern).join("|"),
  );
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
