// 手動実行: bun run test/repair-limits-mutations.ts
// 各変異は preload で読み込ませる。モデルや生成物は書き換えない。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { enumMatchCaseMutations } from "./enum-match-mutation-cases.ts";
import {
  mutationHarnessTimeoutMs,
  throwIfMutationHarnessTimedOut,
  throwIfMutationTestTimedOut,
} from "./mutation-harness-timeout.ts";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

const model = "src/generated/domain/Workflow.ts";
const store = "src/local-orchestrator/repair-store.ts";
const runtime = "src/local-orchestrator/investigator-runtime.ts";
const taskLimitTest =
  "Repair allows repeated failures up to a durable per-Task limit";
const retryLimitTest = "Repair enforces the retry-stage action limit";
const workplaceLimitTest =
  "Repair stops repeated failures of restart-workplace-component";
const resumeLimitTest = "Repair stops repeated failures of resume-task";
const stageTest = "investigator repair stage: ";
const stageCheck = "isRepairableStage(state.stage)";
const runnableStages = ["plan", "implement", "check", "ai-review"];
const settlementTest = "Repair settlement: ";

type RuleMutation = readonly [
  name: string,
  before: string,
  after: string,
  pattern: string,
];

const source = ts.createSourceFile(
  model,
  readFileSync(model, "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const actionLimit = source.statements
  .filter(ts.isFunctionDeclaration)
  .find(({ name }) => name?.text === "repairActionLimit");
const limitReturn = actionLimit?.body?.statements[0];
assert.ok(limitReturn && ts.isReturnStatement(limitReturn));
assert.ok(limitReturn.expression);
const actionCases = enumMatchCaseMutations(limitReturn.expression);

function actionLimitMutation(
  kind: string,
  limit: number,
  pattern: string,
): RuleMutation {
  const arm = actionCases.find(({ label }) => label === `case '${kind}'`);
  assert.ok(arm, kind);
  return [
    "repairActionLimit",
    arm.node.getText(),
    arm.replaceResult(String(limit)),
    pattern,
  ];
}

const supersession =
  "((input.operatorResume || (input.nextStage === 'withdrawn')) || input.withdrawPending)";
const actionFailure =
  "(((input.status === 'Repairing') && !(input.restartWorkplace)) && (input.hold === 'Diagnosable'))";
const progression =
  "(((input.status === 'Repairing') && !(input.nextStage === input.previousStage)) && (input.hold === 'NoHold'))";
const settlementRules: RuleMutation[] = [
  ...[
    "implement",
    "check",
    "ai-review",
    "human-review",
    "merge-queue",
    "done",
  ].map((stage): RuleMutation => [
    "repairStageProgressed",
    `(next === '${stage}')`,
    "false",
    settlementTest,
  ]),
  ...["plan", "implement", "check", "ai-review"].map((stage): RuleMutation => [
    "repairStageProgressed",
    `(previous === '${stage}')`,
    "true",
    settlementTest,
  ]),
  ...(
    [
      ["input.operatorResume", "false"],
      ["(input.nextStage === 'withdrawn')", "false"],
      ["input.withdrawPending", "false"],
      [
        actionFailure,
        actionFailure.replace("(input.status === 'Repairing')", "true"),
      ],
      ["!(input.restartWorkplace)", "true"],
      ["(input.hold === 'Diagnosable')", "!(input.hold === 'Diagnosable')"],
      [
        progression,
        progression.replace("(input.status === 'Repairing')", "true"),
      ],
      ["!(input.nextStage === input.previousStage)", "true"],
      ["(input.hold === 'NoHold')", "true"],
      ["(input.status === 'Investigating')", "false"],
      ["(input.hold === 'LeavesConductor')", "false"],
      [
        "(input.status === 'Investigating')",
        "(input.status === 'Investigating' && (input.nextStage !== input.previousStage || input.hold !== 'NoHold'))",
        "a transition without a stage or hold change supersedes an investigation",
      ],
      [
        "(input.hold === 'NoHold')",
        "(input.hold === 'NoHold' || input.hold === 'LeavesConductor')",
        "scope-replan supersedes a repair despite stage progress",
      ],
      [
        "(input.hold === 'Diagnosable')",
        "(input.hold === 'Diagnosable' && input.nextStage === input.previousStage)",
        "a diagnosable hold fails an ordinary repair action despite stage progress",
      ],
      [
        "!(input.restartWorkplace)",
        "(!input.restartWorkplace || input.nextStage !== input.previousStage)",
        "the Workplace restart keeps a diagnosable hold unsettled despite stage progress",
      ],
      ["'Unsettled'", "'Superseded'"],
      [
        `${supersession} ? 'Superseded' : (${actionFailure} ? 'ActionFailed' :`,
        `${actionFailure} ? 'ActionFailed' : (${supersession} ? 'Superseded' :`,
      ],
    ] as const
  ).map(([before, after, label = ""]): RuleMutation => [
    "repairSettlement",
    before,
    after,
    settlementTest + label,
  ]),
];

const rules: RuleMutation[] = [
  ...[3, 5].map((limit): RuleMutation => [
    "maxTaskRepairs",
    "return 4;",
    `return ${limit};`,
    taskLimitTest,
  ]),
  actionLimitMutation("RetryStage", 2, retryLimitTest),
  actionLimitMutation("RetryStage", 5, retryLimitTest),
  ...(
    [
      ["ResumeTask", "resume-task"],
      ["RestartTaskVm", "restart-task-vm"],
      ["ReleaseSlot", "release-slot"],
      ["RestartWorkplaceComponent", "restart-workplace-component"],
    ] as const
  ).flatMap(([kind, action]) =>
    [1, 3].map((limit) =>
      actionLimitMutation(
        kind,
        limit,
        `Repair stops repeated failures of ${action}`,
      ),
    ),
  ),
  [
    "repairableTaskStage",
    "return runnableTaskStage(stage);",
    'return runnableTaskStage(stage) || stage === "human-review";',
    stageTest + "human-review",
  ],
  [
    "repairableTaskStage",
    "return runnableTaskStage(stage);",
    'return runnableTaskStage(stage) || stage === "merge-queue";',
    stageTest + "merge-queue",
  ],
  ...runnableStages.map((stage): RuleMutation => [
    "repairableTaskStage",
    "return runnableTaskStage(stage);",
    `return runnableTaskStage(stage) && stage !== "${stage}";`,
    stageTest + stage,
  ]),
  ...settlementRules,
];

type WiringMutation = readonly [path: string, ...RuleMutation];

const settlementWiring = (
  [
    ['? "NoHold"', '? "LeavesConductor"'],
    ['hold.kind === "recoverable"', "false"],
    ['hold.kind === "human-only" && hold.diagnosable', "false"],
    ["hold.diagnosable", "true"],
    [': "LeavesConductor"', ': "Recoverable"'],
    ['if (settlement === "Unsettled") return;', ""],
    ['? { status: "fixed" }', '? { status: "failed" }'],
    ['reason: "repair-action-failed"', 'reason: "repair-superseded"'],
    ['reason: "repair-superseded"', 'reason: "repair-action-failed"'],
    ['? "fixed"', '? "superseded"'],
    ['? "failed"', '? "superseded"'],
    ['"superseded",', '"failed",'],
    [
      "if (repairing && !restartWorkplace && repair.executionId)",
      "if (!restartWorkplace && repair.executionId)",
    ],
    [
      "if (repairing && !restartWorkplace && repair.executionId)",
      "if (repairing && repair.executionId)",
    ],
    [
      "if (repairing && !restartWorkplace && repair.executionId)",
      "if (repairing && !restartWorkplace)",
    ],
    ['next.holdReason === "withdraw-pending"', "false"],
    ['reason === "operator-resume"', "false"],
  ] as const
).map(([before, after]): WiringMutation => [
  store,
  "settleRepairOnTransition",
  before,
  after,
  settlementTest,
]);

const wiring: WiringMutation[] = [
  ...settlementWiring,
  [
    "src/local-orchestrator/investigator.ts",
    "repairActionKinds",
    '"retry-stage": "RetryStage",\n  "resume-task": "ResumeTask",',
    '"retry-stage": "ResumeTask",\n  "resume-task": "RetryStage",',
    retryLimitTest,
  ],
  [
    store,
    "hasRepairAttemptsRemaining",
    "< maxTaskRepairs()",
    "<= maxTaskRepairs()",
    taskLimitTest,
  ],
  [
    store,
    "isRepairableStage",
    'typeof stage === "string" && repairableTaskStage(stage)',
    "true",
    stageTest + "human-review",
  ],
  [
    runtime,
    "tickInvestigator",
    "if (hasFailedRepairAction && !failedRepairAction)",
    "if (false)",
    "Investigator rejects a malformed stored repair action",
  ],
  [
    runtime,
    "tickInvestigator",
    "lastRepair.revision === state.revision",
    "true",
    "Investigator repairs a Task with stored repair failure for an older revision",
  ],
  [
    runtime,
    "tickInvestigator",
    'Object.hasOwn(failedRepair, "action")',
    "true",
    "Investigator repairs a Task with stored repair failure for no action",
  ],
  [
    runtime,
    "tickInvestigator",
    "!isRepairCause(failedRepair.cause)",
    "false",
    "Investigator rejects malformed repair-state cause",
  ],
  [
    runtime,
    "tickInvestigator",
    'if (lastRepair?.status === "malformed")',
    "if (false)",
    "Investigator rejects malformed repair-state JSON",
  ],
  [
    runtime,
    "tickInvestigator",
    `eligible && ${stageCheck}`,
    "eligible && true",
    stageTest + "human-review",
  ],
  [
    runtime,
    "tickInvestigator",
    `state.prNumber === null &&\n                ${stageCheck}`,
    "state.prNumber === null &&\n                true",
    "Replan refuses to replace a Planner Task at human-review",
  ],
  [
    runtime,
    "tickInvestigator",
    `${stageCheck}\n            ? (launch.repair ?? detectedRepair)`,
    "true\n            ? (launch.repair ?? detectedRepair)",
    "investigator refuses executor-fix for diagnosis class infrastructure at human-review",
  ],
  [
    runtime,
    "tickInvestigator",
    `!state.baseMainCommit ||\n            !${stageCheck}`,
    "!state.baseMainCommit ||\n            !true",
    "investigator refuses executor-fix for diagnosis class task-content at human-review",
  ],
  [
    runtime,
    "tickInvestigator",
    `decision.action === "retry-stage" &&\n          !${stageCheck}`,
    'decision.action === "retry-stage" &&\n          !true',
    "investigator refuses retry-stage for diagnosis class task-content at human-review",
  ],
];

const boundaries: (readonly [
  path: string,
  name: string,
  before: string,
  pattern: string,
])[] = [
  [
    runtime,
    "finishWorkplaceRepair",
    "repairActionUsage(db, taskId, workplaceAction).attempts >=",
    workplaceLimitTest,
  ],
  [
    runtime,
    "tickInvestigator",
    "repairActionUsage(db, state.taskId, proposedRepair).attempts >=",
    retryLimitTest,
  ],
  [
    runtime,
    "tickInvestigator",
    "repairActionUsage(db, state.taskId, action).attempts >=",
    resumeLimitTest,
  ],
  [
    store,
    "readRepairs",
    "failures >= repairActionLimit(action)",
    resumeLimitTest,
  ],
];
wiring.push(
  ...boundaries.map(
    ([path, name, before, pattern]) =>
      [path, name, before, before.replace(">=", ">"), pattern] as const,
  ),
);

const mutations = [
  ...rules.map(([name, before, after, pattern]) => ({
    name,
    before,
    after,
    pattern,
    path: model,
  })),
  ...wiring.map(([path, name, before, after, pattern]) => ({
    name,
    before,
    after,
    pattern,
    path,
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
  let detectedSettlementRules = 0;
  let detectedSettlementWiring = 0;
  for (const [
    index,
    { name, before, after, pattern, path },
  ] of mutations.entries()) {
    const label = `${name}: ${before.trim().replace(/\s+/g, " ")} → ${after.trim().replace(/\s+/g, " ")}`;
    const result = run(pattern, label, index);
    const failed = /^\(fail\) (?!<unknown>)([^\n]+)/m.exec(result.stderr)?.[1];
    if (
      result.status === 1 &&
      failed?.includes(pattern) &&
      result.stderr.includes("ERR_ASSERTION") &&
      !result.stderr.includes("Unhandled error between tests")
    ) {
      detected++;
      if (pattern.startsWith(settlementTest)) {
        if (path === model) detectedSettlementRules++;
        else detectedSettlementWiring++;
      }
      console.log(`検出 ${label} — ${failed}`);
    } else {
      console.error(`未検出 ${label}\n${result.stdout}${result.stderr}`);
    }
  }
  console.log(
    `${detected}/${mutations.length}（モデル ${rules.length}、配線 ${wiring.length}）`,
  );
  console.log(
    `実テストのみで検出した修復の決着の変異: モデル ${detectedSettlementRules}/${settlementRules.length}、配線 ${detectedSettlementWiring}/${settlementWiring.length}`,
  );
  assert.equal(detected, mutations.length);
} else {
  const mutation = mutations[Number(process.env.AB_REPAIR_LIMITS_MUTATION)];
  assert.ok(mutation);
  const { name, before, after, path } = mutation;
  const declaration = new RegExp(
    `^(?:export )?(?:(?:async )?function ${name}\\(|const ${name} = \\{)[\\s\\S]*?^}`,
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
