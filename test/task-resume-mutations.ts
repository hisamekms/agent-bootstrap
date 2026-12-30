import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { runTaskResumeTests } from "./task-resume-process.ts";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

const commands = [
  "ResumeHeld",
  "ResumeHeld:ordinaryRoute",
  "ResumeWithdrawal",
  "ResumeCollisionRebuild",
  "ResumeEnvironmentResolution",
  "ResumeMergeMethod",
  "ResumeDuringOutage",
  "ResumePlannerQuestion",
  "RestartMergeReview",
  "OperatorOverturnPlanner",
  "WithdrawForPlannerReplacement",
];
const wiring = [
  [
    "ordinary Implement resume",
    "taskFlowFromAnyState.resumeHeld,",
    "taskFlowFromAnyState.resumeEnvironmentResolution,",
  ],
  [
    "resumed withdrawal after already-applied",
    "goalDiscarding: Boolean(discarding),\n            unresolvedMerge:\n              Boolean(discarding) &&\n              v2UnresolvedMergeIntents(db, taskId).length > 0,",
    "goalDiscarding: true, unresolvedMerge: true,",
  ],
  [
    "collision rebuild resumes",
    "taskFlowFromAnyState.resumeCollisionRebuild,",
    "taskFlowFromAnyState.resumeEnvironmentResolution,",
  ],
  [
    "environment-resolve-interrupted",
    "taskFlowFromAnyState.resumeEnvironmentResolution,",
    "taskFlowFromAnyState.resumeMergeMethod,",
  ],
  [
    "merge method resumes",
    "taskFlowFromAnyState.resumeMergeMethod,",
    "taskFlowFromAnyState.resumePlannerQuestion,",
  ],
  [
    "operator recovery wait outage",
    "taskFlowFromAnyState.resumeDuringOutage,",
    "taskFlowFromAnyState.resumeHeld,",
  ],
  [
    "operator resumes with invalid saved wait",
    "      !isRecoverableHold(current.holdReason) &&\n      !wait &&",
    "      !wait &&",
  ],
  [
    "operator rejects invalid saved wait",
    "      !isRecoverableHold(current.holdReason) &&\n      !wait &&",
    '      !isRecoverableHold(current.holdReason) && current.holdReason !== "task-budget" &&\n      !wait &&',
  ],
  [
    "operator rejects invalid saved wait / host-check-interrupted",
    "      !isRecoverableHold(current.holdReason) &&\n      !wait &&",
    '      !isRecoverableHold(current.holdReason) && current.holdReason !== "host-check-interrupted" &&\n      !wait &&',
  ],
  [
    "operator rejects invalid saved wait / implement / credential-leak",
    "      !isRecoverableHold(current.holdReason) &&\n      !wait &&",
    '      !isRecoverableHold(current.holdReason) && current.holdReason !== "credential-leak" &&\n      !wait &&',
  ],
  [
    "Inbox shows the hold when the saved wait is for another hold",
    "${v2CurrentRecoveryWait(`${s}.task_id`, `${s}.revision`, `${s}.hold_reason`)}",
    "${v2CurrentRecoveryWait(`${s}.task_id`, `${s}.revision`, \"json_extract(e.data, '$.hold')\")}",
  ],
  [
    "operator resume rejection records each channel",
    "} else if (task) recordRejectedTaskHold(db, audit, task, request);",
    "} else if (task) recordRejectedTaskHold(db, audit, task);",
  ],
  [
    "direct Planner overturn rejection records Workplace",
    'route: "overturn-planner-answer",',
    'route: "wrong-route",',
  ],
  [
    "direct Planner overturn rejection records Workplace for a negative round-trip count",
    "if (!merged && rejectedRoundTrips)\n        throw new OperatorTaskFlowRejected(state);",
    'if (!merged && rejectedRoundTrips)\n        throw new OperatorTaskFlowRejected(state, "invalid-params");',
    "direct Planner overturn rejection records Workplace",
  ],
  [
    "Planner overturn boundary rejection records Workplace",
    'route: "overturn-planner-answer-boundary",',
    'route: "wrong-route",',
  ],
  [
    "corrupt: Planner scope replacement from Check",
    '          actor: "planner",\n          route: "task-replacement",',
    '          actor: "planner",\n          route: "wrong-route",',
  ],
  [
    "planner question budget with an attempted answer false",
    "taskFlowFromAnyState.resumePlannerQuestion,\n          ),",
    "taskFlowFromAnyState.resumePlannerQuestion,\n          ), journalAttempt: current.journalAttempt + 1,",
  ],
  [
    "restart review operator / check-version",
    "        checksCurrent,\n        reviewRulesChanged,",
    "        checksCurrent: !checksCurrent,\n        reviewRulesChanged,",
  ],
  [
    "pending Planner overturn after settlement",
    'this.#applyPlannerOverturn(db, audit, state, "Pending")',
    'this.#applyPlannerOverturn(db, audit, state, "Immediate")',
  ],
  [
    "pending Planner overturn leaves a running Check untouched when the stage record is malformed",
    `if (
      !validateStoredV2TaskStage(
        db,
        { at: audit.at, append: audit.append },
        state,
      )
    )
      return;`,
    "",
  ],
  [
    "resume Planner boundary credential-leak",
    'this.#applyPlannerOverturn(db, audit, current, "Boundary")',
    'this.#applyPlannerOverturn(db, audit, current, "Pending")',
  ],
  [
    "Planner replacement from implement",
    "...withdrawal,",
    "...withdrawal, holdReason: old.holdReason,",
  ],
] as const;
const modelFile = "test/task-resume-model.test.ts";
const storeFile = "test/task-resume.test.ts";

function removeRequirement(source: string, name: string) {
  const [command, requirement] = name.split(":");
  const tree = ts.createSourceFile(
    "Workflow.ts",
    source,
    ts.ScriptTarget.Latest,
  );
  const check = tree.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) &&
      node.name?.text === "check" + command + "TaskFlowRequires",
  );
  const condition = check?.body?.statements
    .filter(ts.isIfStatement)
    .find(
      (statement) =>
        !requirement ||
        statement.thenStatement.getText(tree) === `return '${requirement}';`,
    )?.expression;
  assert.ok(condition, command);
  return (
    source.slice(0, condition.getStart(tree)) +
    "false" +
    source.slice(condition.end)
  );
}

export function preloadTaskResumeMutation(selection: string) {
  const command = commands.find((name) => selection === "requires:" + name);
  if (command) {
    preloadStoreHoldSource(
      "resume-requires-mutation",
      /\/src\/generated\/domain\/Workflow\.ts$/,
      (path) => removeRequirement(readFileSync(path, "utf8"), command),
    );
    return;
  }
  const mutation = wiring.find(([label]) => selection === "wiring:" + label);
  assert.ok(mutation, selection);
  const [label, before, after] = mutation;
  preloadStoreHoldSource(
    "resume-wiring-mutation",
    /\/src\/local-orchestrator\/store\.ts$/,
    (path) => {
      const source = readFileSync(path, "utf8");
      assert.equal(source.split(before).length, 2, label);
      return source.replace(before, after);
    },
  );
}

if (import.meta.main) {
  const baseline = runTaskResumeTests(
    undefined,
    modelFile,
    "requires:",
    `task-resume baseline ${modelFile} (requires:)`,
  );
  assert.equal(baseline.status, 0, baseline.output);
  const storeBaseline = runTaskResumeTests(
    undefined,
    storeFile,
    ".",
    `task-resume baseline ${storeFile} (.)`,
  );
  assert.equal(storeBaseline.status, 0, storeBaseline.output);
  let detected = 0;
  for (const [file, mutations] of [
    [
      modelFile,
      commands.map((command) => [`requires:${command}`, "requires:"] as const),
    ],
    [
      storeFile,
      wiring.map(
        ([label, , , pattern]) =>
          [`wiring:${label}`, pattern ?? label] as const,
      ),
    ],
  ] as const) {
    for (const [selection, pattern] of mutations) {
      const { status, output } = runTaskResumeTests(
        selection,
        file,
        pattern,
        `task-resume mutation ${selection} (${file}; ${pattern})`,
      );
      if (
        status === 1 &&
        /^\(fail\) (?!<unknown>)/m.test(output) &&
        !output.includes("Unhandled error between tests")
      ) {
        detected++;
        console.log("FAILS AS EXPECTED " + selection);
      } else {
        console.error("NOT DETECTED " + selection + "\n" + output);
      }
    }
  }
  const total = commands.length + wiring.length;
  console.log(
    `Detected ${detected}/${total} (${commands.length} requirements, ${wiring.length} store wiring)`,
  );
  assert.equal(detected, total);
}
