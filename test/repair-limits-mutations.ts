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
const orchestrator = "src/local-orchestrator/store.ts";
const workflowStore = "src/local-orchestrator/workflow-store.ts";
const v2Actions = "src/local-orchestrator/v2-task-action-rules.ts";
const operatorApi = "src/local-orchestrator/operator-api.ts";
const cli = "src/local-orchestrator/cli.ts";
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
const malformedRepairTest = "Investigator rejects malformed repair-state";
const priorRepairTest = malformedRepairTest + " prior JSON";
const priorStructureTest = malformedRepairTest + " prior structure";
const repairParityTest = "repair-state TypeScript and SQL agree";
const abandonedRepairTest =
  "repair-action-record refusal gives an abandoned repair";
const repairProjectionTest =
  "operatorNow projects only validated repair-state fields";
const interruptedRepairTest =
  malformedRepairTest + " with an unfinished investigation";
const withheldRepairTest = "operatorNow withholds corrupt repair-state";
const mergeFenceTest = "merge fence ignores malformed repair-state events";
const olderPrContentMatch = `(
          (kind = 'task.pr-content-observed' AND json_extract(data, '$.digest') = ?4)
          OR (kind = 'task.publish-ready' AND json_extract(data, '$.prContentDigest') = ?4)
          OR (kind = 'task.publish-result'
            AND json_extract(data, '$.step') IN ('create-pr', 'update-pr')
            AND json_extract(data, '$.content') = ?4)
        )`;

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

const repairCauseTest =
  "repair causes and prerequisites match declared mappings";
const repairCauseRules: RuleMutation[] = [
  ...[
    "stalled",
    "environment",
    "check-command-not-found",
    "env-build-failed",
    "env-fetch-failed",
    "env-missing",
    "flaky",
    "infrastructure",
    "actor-unavailable",
    "attempt-open-failed",
    "base-import-failed",
    "host-error",
    "mount-busy",
    "timed-out",
    "verification-infrastructure",
  ].map((code): RuleMutation => [
    "hostRepairCause",
    `'${code}'`,
    `'removed-${code}'`,
    repairCauseTest,
  ]),
  ...[
    "auth-required",
    "authentication-failed",
    "codex-auth",
    "siwc-missing",
    "siwc-rejected",
    "usage-limit",
    "rate-limited",
  ].map((code): RuleMutation => [
    "humanRepairPrerequisite",
    `'${code}'`,
    `'removed-${code}'`,
    repairCauseTest,
  ]),
  ...["Stalled", "Environment", "Flaky", "Infrastructure"].map(
    (cause): RuleMutation => [
      "hostRepairCause",
      `'${cause}'`,
      "'None'",
      repairCauseTest,
    ],
  ),
  ...["AuthRequired", "UsageLimit"].map((prerequisite): RuleMutation => [
    "humanRepairPrerequisite",
    `'${prerequisite}'`,
    "'None'",
    repairCauseTest,
  ]),
  ["hostRepairCause", "'None'", "'Stalled'", repairCauseTest],
  ["humanRepairPrerequisite", "'None'", "'AuthRequired'", repairCauseTest],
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
  ...repairCauseRules,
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
    "src/local-orchestrator/repair-store.ts",
    "hostRepairCause",
    "hostRepairCauseCodes[modelHostRepairCause(hold ?? undefined)]",
    "hostRepairCauseCodes.Stalled",
    repairCauseTest,
  ],
  [
    "src/local-orchestrator/repair-store.ts",
    "hostRepairCause",
    "hold ?? undefined",
    "hold?.trim() ?? undefined",
    repairCauseTest,
  ],
  [
    "src/local-orchestrator/repair-store.ts",
    "humanRepairPrerequisite",
    "modelHumanRepairPrerequisite(code)",
    'modelHumanRepairPrerequisite(code?.toLowerCase() ?? "")',
    repairCauseTest,
  ],
  [
    "src/local-orchestrator/investigator.ts",
    "repairActionNames",
    'RetryStage: "retry-stage",\n  ResumeTask: "resume-task",',
    'RetryStage: "resume-task",\n  ResumeTask: "retry-stage",',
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
    "selectInvestigatorTargets",
    'if (records === "RejectRepairRecord")',
    "if (false)",
    malformedRepairTest + " JSON",
  ],
  [
    runtime,
    "selectInvestigatorTargets",
    'if (records === "RejectRepairRecord")',
    'if (records === "RejectRepairRecord" && snapshot)',
    malformedRepairTest + " with broken recovery",
  ],
  [
    runtime,
    "selectInvestigatorTargets",
    "lastRepair.revision === state.revision",
    "true",
    "Investigator ignores the action and cause of an older repair failure",
  ],
  [
    store,
    "repairInProgress",
    '${validRepairRecord("e.data")}',
    "json_valid(e.data)",
    malformedRepairTest + " string revision",
  ],
  [
    store,
    "repairInProgress",
    " AND NOT ${malformedPriorRepair}",
    "",
    priorRepairTest,
  ],
  [
    store,
    "repairInProgress",
    "json_extract(e.data, '$.revision') = ${s}.revision",
    "1",
    repairParityTest,
  ],
  [
    store,
    "repairOwnsHold",
    "AND NOT ${repairHoldRejected(s)}",
    "",
    abandonedRepairTest,
  ],
  [
    orchestrator,
    "v2AiHold",
    "AND NOT ${repairHoldRejected(s)}",
    "",
    abandonedRepairTest,
  ],
  [
    orchestrator,
    "inboxRows",
    "if (holdReason && repairRejected)",
    "if (false)",
    interruptedRepairTest,
  ],
  [
    orchestrator,
    "v2AutomaticHold",
    "NOT ${repairHoldRejected(s)} AND ",
    "",
    interruptedRepairTest,
  ],
  [
    "src/local-orchestrator/human-wait-reminder.ts",
    "taskWaitStart",
    " AND kind <> 'task.repair-state'",
    "",
    interruptedRepairTest,
  ],
  [
    "src/local-orchestrator/operator-now.ts",
    "recoveryAttempts",
    "if (!(error instanceof SyntaxError)) throw error;",
    "throw error;",
    "missing recovery counts still reject the Task read",
  ],
  [
    store,
    "latestRepair",
    "if (!row.readable) return null;",
    "",
    priorRepairTest,
  ],
  [
    store,
    "malformedPriorRepair",
    'NOT (${validRepairRecord("prior.data")})',
    "NOT json_valid(prior.data)",
    priorStructureTest,
  ],
  [
    store,
    "malformedPriorRepair",
    "prior.rowid < e.rowid",
    "prior.rowid > e.rowid",
    priorRepairTest,
  ],
  [
    store,
    "repairAttempts",
    '${validRepairRecord("data")}',
    "json_valid(data)",
    priorStructureTest,
  ],
  [
    store,
    "repairAttempts",
    `CASE WHEN json_valid(data) THEN
          json_extract(data, '$.status') = 'investigating' END`,
    "json_extract(data, '$.status') = 'investigating'",
    priorRepairTest,
  ],
  [
    store,
    "hasRepairAttemptsRemaining",
    "attempts !== null && ",
    "",
    priorRepairTest,
  ],
  [
    store,
    "validRepairRecord",
    "instr(CAST(${data} AS BLOB), x'00') = 0 AND ",
    "",
    malformedRepairTest + " latest NUL",
  ],
  [
    store,
    "validRepairRecord",
    `\${type("revision")} IN ('integer', 'real')`,
    "1",
    malformedRepairTest + " boolean revision",
  ],
  [
    store,
    "validRepairRecord",
    '${value("revision")} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}',
    "1",
    malformedRepairTest + " revision",
  ],
  [
    store,
    "validRepairRecord",
    '${value("revision")} = CAST(${value("revision")} AS INTEGER)',
    "1",
    malformedRepairTest + " revision 1.5",
  ],
  [
    store,
    "validRepairRecord",
    '${oneOf("status", repairStatuses)}',
    "1",
    priorStructureTest,
  ],
  [
    store,
    "validRepairRecord",
    'coalesce(${oneOf("action", repairActions)}, 0)',
    '${type("action")} IS NOT NULL',
    "Investigator rejects a malformed stored repair action",
  ],
  [
    store,
    "validRepairRecord",
    'coalesce(${oneOf("cause", repairCauses)}, 0)',
    '${type("cause")} IS NOT NULL',
    malformedRepairTest + " cause",
  ],
  [
    store,
    "validRepairRecord",
    `\${type("reason")} IS 'text'`,
    '${type("reason")} IS NOT NULL',
    repairProjectionTest,
  ],
  [
    store,
    "validRepairRecord",
    `(\${type("executionId")} IS NULL OR \${type("executionId")} IS 'text')`,
    "1",
    repairProjectionTest,
  ],
  [
    store,
    "validRepairRecord",
    "NOT EXISTS (SELECT 1 FROM json_each(${data}) GROUP BY key HAVING count(*) > 1)",
    "1",
    malformedRepairTest + " duplicate revision",
  ],
  [
    store,
    "readRepairs",
    'if (repair === null) return { ...row, status: "withheld" as const };',
    "",
    withheldRepairTest,
  ],
  [
    store,
    "readRepairs",
    "readable ? parseRepairRecord(data) : null",
    "parseRepairRecord(data)",
    withheldRepairTest + " prior JSON",
  ],
  [
    store,
    "readRepairs",
    "CASE WHEN ${readableRepairRecord} THEN",
    'CASE WHEN ${validRepairRecord("e.data")} THEN',
    withheldRepairTest,
  ],
  [
    store,
    "readRepairs",
    `        ...row,
        revision,`,
    `        ...row,
        ...JSON.parse(data),
        revision,`,
    repairProjectionTest,
  ],
  [
    runtime,
    "selectInvestigatorTargets",
    `eligible && ${stageCheck}`,
    "eligible && true",
    stageTest + "human-review",
  ],
  [
    runtime,
    "selectInvestigatorTargets",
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

wiring.push(
  [
    "src/local-orchestrator/conductor-execution.ts",
    "interruptConductorVmWait",
    `AND CASE WHEN kind IN ('conductor.vm-slot-waiting', 'conductor.vm-slot-overtaken',
                              'conductor.vm-slot-acquired', 'conductor.vm-slot-wait-ended')
         THEN json_extract(data, '$.executionId') = ? END`,
    `AND json_extract(data, '$.executionId') = ?
       AND kind IN ('conductor.vm-slot-waiting', 'conductor.vm-slot-overtaken',
                    'conductor.vm-slot-acquired', 'conductor.vm-slot-wait-ended')`,
    "Conductor restart recovers a VM wait with malformed repair-state history",
  ],
  [
    workflowStore,
    "v2CollisionRebuildPending",
    `AND CASE WHEN (
          (kind = 'task.operator-action' AND json_extract(data, '$.action') = 'rebuild') OR
          kind = 'task.collision-rebuild-carried' OR
          (kind = 'task.base-updated' AND json_extract(data, '$.rebuild') = 1)
        ) THEN json_extract(data, '$.journalAttempt') = ?2 END`,
    `AND json_extract(data, '$.journalAttempt') = ?2 AND (
          (kind = 'task.operator-action' AND json_extract(data, '$.action') = 'rebuild') OR
          kind = 'task.collision-rebuild-carried' OR
          (kind = 'task.base-updated' AND json_extract(data, '$.rebuild') = 1)
        )`,
    "operator can resume after repair-state rejection",
  ],
  [
    "src/publish/observed-pr.ts",
    "wasPrContentOnOlderHead",
    `AND CASE WHEN kind IN ('task.pr-content-observed', 'task.publish-ready', 'task.publish-result') THEN
        json_extract(data, '$.number') = ?2
        AND json_extract(data, '$.head') != ?3
        AND ${olderPrContentMatch}
      END`,
    `AND json_extract(data, '$.number') = ?2
      AND json_extract(data, '$.head') != ?3
      AND ${olderPrContentMatch}`,
    "publisher replaces an older observed edit with a pre-normalization digest after a malformed repair-state",
  ],
  [
    "src/local-orchestrator/v2-host-check-store.ts",
    "hostApprovalRebase",
    `ON carry.subject_id = approval.subject_id AND carry.rowid > approval.rowid
     WHERE approval.id = ? AND approval.subject_id = ?
       AND CASE WHEN carry.subject_kind = 'task' AND carry.kind = 'host-check.v2-carried-over' THEN
         json_extract(carry.data, '$.approvalId') = approval.id
         AND json_extract(carry.data, '$.currentDigest') = ?
       END`,
    `ON carry.subject_kind = 'task' AND carry.subject_id = approval.subject_id
       AND carry.rowid > approval.rowid AND carry.kind = 'host-check.v2-carried-over'
     WHERE approval.id = ? AND approval.subject_id = ?
       AND json_extract(carry.data, '$.approvalId') = approval.id
       AND json_extract(carry.data, '$.currentDigest') = ?`,
    "host Check rebase carries approval with malformed repair-state history",
  ],
  [
    workflowStore,
    "v2BaseFenced",
    `WHERE CASE WHEN e.kind = 'task.publish-result' THEN
       json_extract(e.data, '$.destination.repository') = ?1 COLLATE NOCASE
       AND json_extract(e.data, '$.destination.base') = ?2
       AND json_extract(e.data, '$.step') IN ('merge', 'observe-merge')
       AND json_extract(e.data, '$.mergeBase') = ?3 END`,
    `WHERE json_extract(e.data, '$.destination.repository') = ?1 COLLATE NOCASE
       AND json_extract(e.data, '$.destination.base') = ?2
       AND e.kind = 'task.publish-result'
       AND json_extract(e.data, '$.step') IN ('merge', 'observe-merge')
       AND json_extract(e.data, '$.mergeBase') = ?3`,
    mergeFenceTest,
  ],
  [
    workflowStore,
    "v2BaseFenced",
    `WHERE CASE WHEN e.kind = 'task.publish-authorized' THEN
       json_extract(e.data, '$.destination.repository') = ?1 COLLATE NOCASE
       AND json_extract(e.data, '$.destination.base') = ?2
       AND json_extract(e.data, '$.step') = 'merge'
       AND json_extract(e.data, '$.base') = ?3 END`,
    `WHERE json_extract(e.data, '$.destination.repository') = ?1 COLLATE NOCASE
       AND json_extract(e.data, '$.destination.base') = ?2
       AND e.kind = 'task.publish-authorized'
       AND json_extract(e.data, '$.step') = 'merge'
       AND json_extract(e.data, '$.base') = ?3`,
    mergeFenceTest,
  ],
  [
    "src/local-orchestrator/operator-read.ts",
    "operatorTask",
    "store.listTaskEventHeaders(id, 10)",
    "store.listEvents({ subjectId: id, limit: 10 }).map(({ kind, at }) => ({ kind, at }))",
    "operatorTask reads repair-state event metadata with deeply nested JSON",
  ],
  [
    "src/local-orchestrator/cli.ts",
    "execute",
    'store.listEvents(options, "diagnostic")',
    "store.listEvents(options)",
    "events shows headers for corrupt repair-state rows",
  ],
  [
    orchestrator,
    "listEvents",
    'kind !== "task.repair-state" ||',
    "",
    "events shows headers for corrupt repair-state rows",
  ],
  [
    orchestrator,
    "listEvents",
    'row.subjectKind !== "task" ||',
    "",
    "events shows headers for corrupt repair-state rows",
  ],
  [
    orchestrator,
    "listEvents",
    `CASE WHEN kind = 'task.repair-state' AND subject_kind = 'task'
              THEN NOT (\${validRepairRecord("data")}) END`,
    `NOT (\${validRepairRecord("data")})`,
    "events shows headers for corrupt repair-state rows",
  ],
  [
    orchestrator,
    "listEvents",
    " AND subject_kind = 'task'",
    "",
    "events shows headers for corrupt repair-state rows",
  ],
  [
    orchestrator,
    "listEvents",
    'NOT (${validRepairRecord("data")})',
    "0",
    "events marks invalid repair-state rows with their data and ids",
  ],
  [
    orchestrator,
    "listEvents",
    "                id,",
    "",
    "events shows headers for corrupt repair-state rows",
  ],
  [
    cli,
    "parseCommand",
    "oneOf(args[1], v2TaskReviewActions)",
    'oneOf(args[1], [...v2TaskReviewActions, "resume"])',
    "task-review parser rejects resume",
  ],
  [
    operatorApi,
    "operatorTaskReviewActions",
    '"resume",',
    "",
    "task review entry points keep their allowlists fixed",
  ],
  [
    orchestrator,
    "operatorV2TaskAction",
    "oneOf(action, storeTaskReviewActions);",
    "void action;",
    "store rejects unknown actions before accessing task state",
  ],
  [
    v2Actions,
    "v2TaskReviewActions",
    '"reject-checks",',
    '"reject-check",',
    "task review entry points keep their allowlists fixed",
  ],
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
      "test/repair-cause-equivalence.test.ts",
      "test/repair-cause-mappings.test.ts",
      "test/conductor-runtime.test.ts",
      "test/db-read-boundary.test.ts",
      "test/local-orchestrator-operator-read.test.ts",
      "test/local-orchestrator-cli.test.ts",
      "test/task-publish.test.ts",
      "test/enum-table-direction.test.ts",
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
  let detectedRepairCauseRules = 0;
  let detectedRepairCauseWiring = 0;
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
      if (pattern === repairCauseTest && path === model) {
        detectedRepairCauseRules++;
      }
      if (pattern === repairCauseTest && path === store) {
        detectedRepairCauseWiring++;
      }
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
  console.log(
    `独立テストで検出した修復原因・人の前提条件の変異: ${detectedRepairCauseRules}/${repairCauseRules.length}`,
  );
  console.log(
    `独立テストで検出した対応表ラッパーの変異: ${detectedRepairCauseWiring}/${wiring.filter(([path, , , , pattern]) => path === store && pattern === repairCauseTest).length}`,
  );
  assert.equal(detected, mutations.length);
} else {
  const mutation = mutations[Number(process.env.AB_REPAIR_LIMITS_MUTATION)];
  assert.ok(mutation);
  const { name, before, after, path } = mutation;
  preloadStoreHoldSource(
    "repair-limits-mutation",
    new RegExp("/" + path.replace(".", "\\.") + "$"),
    (filename) => {
      const contents = readFileSync(filename, "utf8");
      const file = ts.createSourceFile(
        filename,
        contents,
        ts.ScriptTarget.Latest,
        true,
      );
      const declarations: ts.Node[] = [];
      function visit(node: ts.Node) {
        if (
          (ts.isFunctionDeclaration(node) ||
            ts.isVariableDeclaration(node) ||
            (ts.isMethodDeclaration(node) && node.body !== undefined)) &&
          node.name?.getText(file) === name
        )
          declarations.push(node);
        ts.forEachChild(node, visit);
      }
      visit(file);
      assert.equal(declarations.length, 1, name);
      const declaration = declarations[0];
      assert.ok(declaration);
      const original = declaration.getText(file);
      const start = original.indexOf(before);
      assert.ok(start >= 0, before);
      assert.equal(original.indexOf(before, start + before.length), -1, before);
      return (
        contents.slice(0, declaration.getStart(file)) +
        original.replace(before, () => after) +
        contents.slice(declaration.end)
      );
    },
  );
}
