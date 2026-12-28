// 手動実行: bun run test/planning-admission-mutations.ts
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
const goalPlanning = "src/local-orchestrator/goal-planning.ts";
const goalStore = "src/local-orchestrator/goal-planning-store.ts";
const store = "src/local-orchestrator/store.ts";

const rules = [
  ["試行の上限を 3 回にする", "plannerAttemptLimit", "return 2;", "return 3;"],
  ["試行の上限を 1 回にする", "plannerAttemptLimit", "return 2;", "return 1;"],
  ["走査の上限を 4 回にする", "goalNoteScanLimit", "return 3;", "return 4;"],
  ["走査の上限を 2 回にする", "goalNoteScanLimit", "return 3;", "return 2;"],
  [
    "待ち時間を 31 秒刻みにする",
    "plannerScanRetryDelayMs",
    "30000 * failures",
    "31000 * failures",
  ],
  [
    "credential-leak を境界の保留から外す",
    "goalBoundaryHoldReasons",
    "'credential-leak', ",
    "",
  ],
  [
    "scan-incomplete を境界の保留から外す",
    "goalBoundaryHoldReasons",
    ", 'scan-incomplete'",
    "",
  ],
  ...(["Settled", "Blocked", "ScanHold", "AttemptLimit", "Start"] as const).map(
    (branch) =>
      [
        `${branch} の判定結果を変える`,
        "planningAdmission",
        `'${branch}'`,
        // 候補選定では Start と AttemptLimit のどちらも turn を返す。
        branch === "Start" || branch === "AttemptLimit"
          ? "'Settled'"
          : "'Start'",
      ] as const,
  ),
] as const;

const wiring = [
  [
    "試行を使い切った turn を候補選定と同じ優先順で判定する",
    goalPlanning,
    /^export async function planGoal\([\s\S]*?^}/m,
    "turn.attempts >= plannerAttemptLimit()",
    `require("../generated/domain/Workflow.ts").planningAdmission(
      Boolean(turn.settled),
      Boolean(turn.blocked),
      turn.attempts,
      turn.scanFailures,
      false,
    ) === "AttemptLimit"`,
  ],
  [
    "境界の古い記録を優先する",
    goalStore,
    /^function latestGoalBoundaryRecord\([\s\S]*?^}/m,
    "ORDER BY ${alias}.rowid DESC LIMIT 1",
    "ORDER BY ${alias}.rowid ASC LIMIT 1",
  ],
  [
    "境界の保留解除を読まない",
    goalStore,
    /^function latestGoalBoundaryRecord\([\s\S]*?^}/m,
    "${alias}.kind = 'goal.boundary-hold-cleared' OR\n        ",
    "",
  ],
  [
    "走査の失敗を試行に数える",
    goalStore,
    /^export function planningState\([\s\S]*?^}/m,
    "WHERE r.subject_id = ?1",
    "WHERE 0 AND r.subject_id = ?1",
  ],
  [
    "retryAt を待つ判定に使わない",
    store,
    /^  \*goalPlanningCandidates\([\s\S]*?^  }/m,
    "retryAt !== undefined && now < retryAt",
    "false",
  ],
] as const;

const mutations = [
  ...rules.map(
    ([label, name, before, after]) =>
      [
        label,
        model,
        new RegExp(`^export function ${name}\\([\\s\\S]*?^}`, "m"),
        before,
        after,
      ] as const,
  ),
  ...wiring,
];

const testNames = [
  "stale replies get one durable re-ask",
  "two interrupted Planner launches",
  "planGoal rejects exhausted attempts on a supplied turn",
  "saved .* boundary hold blocks Planner admission",
  "incomplete transcript screen is retried",
  "Planner scan retries back off",
  "unreadable saved Planner scan timestamp",
].join("|");

function run(index?: number) {
  const label =
    index === undefined ? "planning-admission baseline" : mutations[index]![0];
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(index === undefined
        ? []
        : ["--preload", "./test/planning-admission-mutations.ts"]),
      "--test-name-pattern",
      testNames,
      "test/goal-planning.test.ts",
    ],
    {
      env: {
        ...process.env,
        AB_PLANNING_ADMISSION_MUTATION: index?.toString(),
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

if (import.meta.main) {
  const baseline = run();
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  let detected = 0;
  for (const [index, [label]] of mutations.entries()) {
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
  const mutation =
    mutations[Number(process.env.AB_PLANNING_ADMISSION_MUTATION)];
  assert.ok(mutation);
  const [label, path, declaration, before, after] = mutation;
  preloadStoreHoldSource(
    "planning-admission-mutation",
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
