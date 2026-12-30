// 手動実行: bun test/goal-slots-mutations.ts
// preload で変異させ、モデルと生成物をディスク上では書き換えない。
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

type Mutation = {
  label: string;
  path: string;
  name: string;
  edit: (body: string) => string;
};

function replaceOnce(source: string, before: string, after: string) {
  const start = source.indexOf(before);
  assert.ok(start >= 0, before);
  assert.equal(source.indexOf(before, start + before.length), -1, before);
  return source.replace(before, () => after);
}

function mutation(
  label: string,
  path: string,
  name: string,
  before: string,
  after: string,
): Mutation {
  return {
    label,
    path,
    name,
    edit: (body) => replaceOnce(body, before, after),
  };
}

const regressions = [
  mutation(
    "質問待ちを数える",
    model,
    "countsAheadOf",
    " && !(sibling.question)",
    "",
  ),
  mutation(
    "上限の < を <= にする",
    model,
    "goalSlotEligible",
    "ahead < limit",
    "ahead <= limit",
  ),
  mutation(
    "返した位置を無視する",
    model,
    "goalSlotPosition",
    "slot.released ?? slot.registered",
    "slot.registered",
  ),
  mutation(
    "取り直しを無視する",
    workflow,
    "updateGoalSlot",
    "return reacquired;",
    "return previous;",
  ),
  mutation(
    "終わった Task を数える",
    model,
    "countsAheadOf",
    "sibling.active && ",
    "",
  ),
];

const wiring = [
  mutation(
    "記録の処理でモデルを呼ばない",
    workflow,
    "updateGoalSlot",
    'goalSlotUpdate(previous !== undefined, stage !== "", reason)',
    '"StageObserved"',
  ),
  mutation(
    "開始可能の判定でモデルを呼ばない",
    workflow,
    "v2GoalSlotReadyEvent",
    "goalSlotEligible(\n      startedWithoutGoalSlotRelease(candidate),\n      ahead,\n      maxActiveTasksPerGoal,\n    )",
    "ahead < maxActiveTasksPerGoal",
  ),
  mutation(
    "Pacing の稼働判定でモデルを呼ばない",
    workflow,
    "v2PacingTargetRelease",
    "holdsGoalSlot(value)",
    "value.active",
  ),
];

const inversions: Mutation[] = [
  ...[
    "startedWithoutGoalSlotRelease",
    "holdsGoalSlot",
    "countsAheadOf",
    "goalSlotEligible",
    "slotReleaseReason",
  ].map((name) =>
    mutation(`${name} の真偽を反転`, model, name, "return (", "return !("),
  ),
  mutation(
    "goalSlotPosition の順序を反転",
    model,
    "goalSlotPosition",
    "return (",
    "return -(",
  ),
  {
    label: "goalSlotUpdate の判定先を入れ替える",
    path: model,
    name: "goalSlotUpdate",
    edit(body) {
      assert.match(body, /'Reacquired'.*'Released'.*'StageObserved'/);
      return body.replace(
        /'Reacquired'|'Released'|'StageObserved'/g,
        (value) =>
          value === "'Released'"
            ? "'StageObserved'"
            : value === "'StageObserved'"
              ? "'Reacquired'"
              : "'Released'",
      );
    },
  },
];
const mutations = [...regressions, ...wiring, ...inversions];

function run(index?: number) {
  const label =
    index === undefined ? "goal slots baseline" : mutations[index]!.label;
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(index === undefined
        ? []
        : ["--preload", "./test/goal-slots-mutations.ts"]),
      "test/goal-slots-equivalence.test.ts",
    ],
    {
      env: { ...process.env, AB_GOAL_SLOTS_MUTATION: index?.toString() },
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
    const failure = /^\(fail\) (?!<unknown>)([^\n]+)/m.exec(result.stderr)?.[1];
    if (
      result.status === 1 &&
      failure &&
      result.stderr.includes("ERR_ASSERTION") &&
      !result.stderr.includes("Unhandled error between tests")
    ) {
      detected++;
      console.log(`検出 ${label} — ${failure}`);
    } else {
      console.error(`未検出 ${label}\n${result.stdout}${result.stderr}`);
    }
  }
  console.log(`変異を検出 ${detected}/${mutations.length} 件`);
  assert.equal(detected, mutations.length);
} else {
  const selected = mutations[Number(process.env.AB_GOAL_SLOTS_MUTATION)];
  assert.ok(selected);
  preloadStoreHoldSource(
    "goal-slots-mutation",
    new RegExp("/" + selected.path.replace(".", "\\.") + "$"),
    (filename) => {
      const source = readFileSync(filename, "utf8");
      const declaration = new RegExp(
        `^(?:export )?function ${selected.name}\\([\\s\\S]*?^}`,
        "m",
      );
      assert.match(source, declaration, selected.label);
      return source.replace(declaration, (body) => selected.edit(body));
    },
  );
}
