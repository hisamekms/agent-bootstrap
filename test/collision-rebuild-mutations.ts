// 手動実行: bun run test/collision-rebuild-mutations.ts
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
const rules = [
  ["implement の条件を外す", "implementing && ", ""],
  [
    "要求を未了扱いから外す",
    "case 'Requested': return true;",
    "case 'Requested': return false;",
  ],
  [
    "持ち越しを未了扱いから外す",
    "case 'Carried': return true;",
    "case 'Carried': return false;",
  ],
  [
    "base の固定を未了扱いする",
    "case 'BasePinned': return false;",
    "case 'BasePinned': return true;",
  ],
  [
    "記録がなくても未了扱いする",
    "case 'None': return false;",
    "case 'None': return true;",
  ],
] as const;

const wiring = [
  [
    "試行番号で絞らない",
    "json_extract(data, '$.journalAttempt') = ?2",
    "?2 IS NOT NULL",
  ],
  [
    "作り直し以外の操作も要求とみなす",
    " AND json_extract(data, '$.action') = 'rebuild'",
    "",
  ],
  [
    "作り直し以外の base 更新も固定とみなす",
    " AND json_extract(data, '$.rebuild') = 1",
    "",
  ],
  ["Task 以外の記録も読む", "subject_kind = 'task' AND ", ""],
  [
    "要求を読まない",
    "(kind = 'task.operator-action' AND json_extract(data, '$.action') = 'rebuild') OR",
    "",
  ],
  ["持ち越しを読まない", "kind = 'task.collision-rebuild-carried' OR", ""],
  [
    "base の固定を読まない",
    "OR\n          (kind = 'task.base-updated' AND json_extract(data, '$.rebuild') = 1)",
    "",
  ],
  [
    "古い記録を優先する",
    "ORDER BY rowid DESC LIMIT 1",
    "ORDER BY rowid ASC LIMIT 1",
  ],
  [
    "モデルを呼ばず常に偽を返す",
    'collisionRebuildPending(state.stage === "implement", latest)',
    "false",
  ],
] as const;

const mutations = [
  ...rules.map(([label, before, after]) => ({
    label,
    before,
    after,
    path: model,
  })),
  ...wiring.map(([label, before, after]) => ({
    label,
    before,
    after,
    path: workflow,
  })),
];

function run(index?: number) {
  const label =
    index === undefined
      ? "collision-rebuild baseline"
      : mutations[index]!.label;
  // None の変異は初回の Worker 実行を変えるため、そこで直接確かめる。
  const pattern =
    mutations[index ?? -1]?.before === "case 'None': return false;"
      ? "collision rebuild from a previous attempt"
      : "collision rebuild|during rebuild";
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(index === undefined
        ? []
        : ["--preload", "./test/collision-rebuild-mutations.ts"]),
      "--test-name-pattern",
      pattern,
      "test/conductor-runtime.test.ts",
    ],
    {
      env: { ...process.env, AB_COLLISION_REBUILD_MUTATION: index?.toString() },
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
  const baseline = run();
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  let detected = 0;
  for (const [index, { label }] of mutations.entries()) {
    const result = run(index);
    const failed = /^\(fail\) (?!<unknown>)([^\n]+)/m.exec(result.stderr)?.[1];
    if (
      result.status === 1 &&
      failed &&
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
  const mutation = mutations[Number(process.env.AB_COLLISION_REBUILD_MUTATION)];
  assert.ok(mutation);
  const { path, label, before, after } = mutation;
  const declaration =
    path === model
      ? /^export function collisionRebuildPending\([\s\S]*?^}/m
      : /^export function v2CollisionRebuildPending\([\s\S]*?^}/m;
  preloadStoreHoldSource(
    "collision-rebuild-mutation",
    new RegExp("/" + path.replace(".", "\\.") + "$"),
    (filename) => {
      const source = readFileSync(filename, "utf8");
      const match = source.match(declaration);
      assert.ok(match, label);
      const start = match[0].indexOf(before);
      assert.ok(start >= 0, label);
      assert.equal(match[0].indexOf(before, start + before.length), -1, label);
      return source.replace(declaration, () =>
        match[0].replace(before, () => after),
      );
    },
  );
}
