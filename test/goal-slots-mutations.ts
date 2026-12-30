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
    " && !(sibling.taskState.question)",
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
    "初回の移動先なしを取り直しと読む",
    workflow,
    "updateGoalSlot",
    'stage === "" && previous !== undefined',
    'stage === ""',
  ),
  mutation(
    "終わった Task を数える",
    model,
    "countsAheadOf",
    "sibling.taskState.active && ",
    "",
  ),
  mutation(
    "終わった候補の開始済みを無視する",
    model,
    "goalSlotEligible",
    "startedWithoutGoalSlotRelease(candidate)",
    "(candidate.taskState.active && startedWithoutGoalSlotRelease(candidate))",
  ),
];

const classification = [
  mutation(
    "返却と段階記録を入れ替える",
    workflow,
    "updateGoalSlot",
    '? "Released"\n        : "StageRecorded"',
    '? "StageRecorded"\n        : "Released"',
  ),
  mutation(
    "返却理由の比較を反転する",
    workflow,
    "updateGoalSlot",
    "event.reason === investigatorReleaseSlotReason()",
    "event.reason !== investigatorReleaseSlotReason()",
  ),
  mutation(
    "返却位置を常に付ける",
    workflow,
    "updateGoalSlot",
    "...(releasePosition !== undefined && { released: releasePosition }),",
    "released: releasePosition ?? position,",
  ),
  mutation(
    "返却位置を常に省く",
    workflow,
    "updateGoalSlot",
    "...(releasePosition !== undefined && { released: releasePosition }),\n    ",
    "",
  ),
  mutation(
    "移動先の読み替えを外す",
    workflow,
    "updateGoalSlot",
    'String(event.stage || "")',
    "event.stage",
  ),
  mutation(
    "取り直しに分類しない",
    workflow,
    "updateGoalSlot",
    'stage === "" && previous !== undefined',
    "false",
  ),
  mutation(
    "既知の Task をすべて取り直しに分類する",
    workflow,
    "updateGoalSlot",
    'stage === "" && previous !== undefined',
    "previous !== undefined",
  ),
];

const wiring = [
  mutation(
    "登録位置の決め方でモデルを呼ばない",
    workflow,
    "updateGoalSlot",
    "goalSlotRegistrationPosition(previous, position)",
    "position",
  ),
  mutation(
    "返却状態の決め方でモデルを呼ばない",
    workflow,
    "updateGoalSlot",
    "goalSlotIsReleased(previous, change)",
    "hasReleaseReason",
  ),
  mutation(
    "返却位置の決め方でモデルを呼ばない",
    workflow,
    "updateGoalSlot",
    "goalSlotReleasePosition(previous, change, position)",
    "position",
  ),
  mutation(
    "Task の状態を決めるモデルに現在の状態を渡さない",
    workflow,
    "updateGoalSlot",
    "      previous,\n    ),",
    "      undefined,\n    ),",
  ),
  mutation(
    "終端段階をモデルに伝えない",
    workflow,
    "updateGoalSlot",
    "!terminalTaskStage(stage)",
    "true",
  ),
  mutation(
    "質問待ちをモデルに伝えない",
    workflow,
    "updateGoalSlot",
    "event.hold === executorQuestionHold()",
    "false",
  ),
  mutation(
    "開始済みをモデルに伝えない",
    workflow,
    "updateGoalSlot",
    "event.base !== null",
    "false",
  ),
  mutation(
    "記録の順番を逆にしてモデルに渡す",
    workflow,
    "updateGoalSlot",
    "event.eventOrder",
    "-event.eventOrder",
  ),
  mutation(
    "先に並ぶ Task の判定でモデルを呼ばない",
    workflow,
    "v2GoalSlotReadyEvent",
    "countsAheadOf(slot, position)",
    "slot.taskState.active",
  ),
  mutation(
    "候補の位置の決め方でモデルを呼ばない",
    workflow,
    "v2GoalSlotReadyEvent",
    "goalSlotPosition(candidate)",
    "candidate.registered",
  ),
  mutation(
    "開始可能の判定でモデルを呼ばない",
    workflow,
    "v2GoalSlotReadyEvent",
    "goalSlotEligible(candidate, ahead, maxActiveTasksPerGoal)",
    "ahead < maxActiveTasksPerGoal",
  ),
  mutation(
    "Pacing の稼働判定でモデルを呼ばない",
    workflow,
    "v2PacingTargetRelease",
    "holdsGoalSlot(value)",
    "value.taskState.active",
  ),
];

const inversions: Mutation[] = [
  ...[
    "startedWithoutGoalSlotRelease",
    "holdsGoalSlot",
    "countsAheadOf",
    "goalSlotEligible",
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
  mutation(
    "返却の理由を入れ替える",
    model,
    "investigatorReleaseSlotReason",
    "'investigator-release-slot'",
    "'other'",
  ),
  mutation(
    "登録位置の優先順を反転",
    model,
    "goalSlotRegistrationPosition",
    "current?.registered ?? position",
    "position ?? current?.registered",
  ),
  mutation(
    "取り直しで返却を消さない",
    model,
    "goalSlotIsReleased",
    "case 'Reacquired': return false;",
    "case 'Reacquired': return current?.released != null;",
  ),
  mutation(
    "枠を返しても返却済みにしない",
    model,
    "goalSlotIsReleased",
    "case 'Released': return true;",
    "case 'Released': return false;",
  ),
  mutation(
    "段階記録で返却の有無を反転",
    model,
    "goalSlotIsReleased",
    "current?.released != null",
    "current?.released == null",
  ),
  mutation(
    "返却に以前の返却位置を使う",
    model,
    "goalSlotReleasePosition",
    "case 'Released': return position;",
    "case 'Released': return current?.released ?? position;",
  ),
  mutation(
    "段階記録で返却位置を更新する",
    model,
    "goalSlotReleasePosition",
    "return current?.released;",
    "return position;",
  ),
  mutation(
    "取り直しで記録された Task の状態を採用する",
    model,
    "goalSlotTaskState",
    "current?.taskState ?? recorded",
    "recorded",
  ),
  mutation(
    "段階の記録で Task の状態を引き継ぐ",
    model,
    "goalSlotTaskState",
    "case 'StageRecorded': return recorded;",
    "case 'StageRecorded': return current?.taskState ?? recorded;",
  ),
  mutation(
    "返却で Task の状態を引き継ぐ",
    model,
    "goalSlotTaskState",
    "case 'Released': case 'StageRecorded': return recorded;",
    "case 'Released': return current?.taskState ?? recorded; case 'StageRecorded': return recorded;",
  ),
];
const mutations = [...regressions, ...classification, ...wiring, ...inversions];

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
