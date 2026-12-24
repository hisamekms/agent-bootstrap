// リポジトリのルートで bun test/task-stage-record-mutations.ts を実行する。
// 変異は Bun の preload で適用し、作業ツリーの生成物を書き換えない。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

const workflow = "src/generated/domain/Workflow.ts";
const store = "src/local-orchestrator/workflow-store.ts";
const orchestrator = "src/local-orchestrator/store.ts";
const conductor = "src/local-orchestrator/conductor-runtime.ts";
const investigator = "src/local-orchestrator/investigator-runtime.ts";
const publisher = "src/publish/tasks.ts";
const model = readFileSync(workflow, "utf8");
const tree = ts.createSourceFile(workflow, model, ts.ScriptTarget.Latest);
const testArgs = [
  "--test-name-pattern",
  "stage record|malformed|unreadable stored hold|^requires:|^automatic wait:|outage probe checks the question at its journal attempt|pending Executor question leaves the outage probe|stall monitor uses the journal limit",
  "test/task-stage-records.test.ts",
  "test/automatic-resume-model.test.ts",
  "test/conductor-runtime.test.ts",
  "test/task-publish.test.ts",
  "test/v2-host-check-store.test.ts",
  "test/local-orchestrator-planner-answer-operator-api.test.ts",
];

function removeGuard(fn: string, rule: string) {
  const declaration = tree.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === fn,
  );
  const guard = declaration?.body?.statements.find(
    (node): node is ts.IfStatement =>
      ts.isIfStatement(node) &&
      node.thenStatement.getText(tree).includes(`'${rule}'`),
  );
  assert.ok(guard, fn + " " + rule);
  return {
    label: fn + " " + rule,
    path: workflow,
    before: guard.getText(tree),
    after: "",
  };
}

const invariants = [
  "knownStage",
  "baseRequired",
  "candidateRequired",
  "uniqueBranch",
  "storedJournalAttempt",
  "positivePrNumber",
  "storedRoundTrips",
  "storedCollisions",
].map((rule) => removeGuard("checkTaskStageRecord", rule));
const requirements = [
  ...["matchingWait", "waitDue", "hostAvailable"].map((rule) =>
    removeGuard("checkResumeAutomaticRecoveryTaskFlowRequires", rule),
  ),
  ...["transientWait", "waitDue", "probeWindow", "journalRoom"].map((rule) =>
    removeGuard("checkStartHostOutageProbeTaskFlowRequires", rule),
  ),
];
const boundaries = [
  {
    label: "inclusive wait start",
    path: workflow,
    before: "(nowMs >= wait.startedAtMs)",
    after: "(nowMs > wait.startedAtMs)",
  },
  {
    label: "over-budget journal increase",
    path: workflow,
    before: "(requestedAttempt > maxJournalAttempt())",
    after: "(requestedAttempt >= maxJournalAttempt())",
  },
  {
    label: "legacy journal value 64 can remain unchanged",
    path: workflow,
    before: "(requestedAttempt > currentAttempt)",
    after: "(requestedAttempt >= currentAttempt)",
  },
  {
    label: "allow saved journal attempt 65",
    path: workflow,
    before: "(taskStageRecord.journalAttempt <= maxStoredJournalAttempt())",
    after: "(taskStageRecord.journalAttempt <= maxStoredJournalAttempt() + 1)",
  },
];
const probe = "automaticRetryAttempt(\n";
const operatorStageGuard =
  'if (state && !validStoredV2TaskStage(state))\n        throw new OperatorTaskFlowRejected(state, "invalid-params");';
const hostOutcomes = [
  {
    label: "mark a rejected stage result as applied",
    path: orchestrator,
    before: "!stageRejected &&\n        (execution.applyingResult ||",
    after: "(execution.applyingResult ||",
  },
  {
    label:
      "write stage feedback or a Check result before validating the saved stage",
    path: conductor,
    before: "if (current && !validateStoredV2TaskStage(db, audit, current))",
    after: "if (false)",
  },
  {
    label: "finish an expired wait before validating the saved stage",
    path: conductor,
    before: "const current = currentV2TaskForWrite(db, audit, state);",
    after: "const current = v2Task(db, state.taskId);",
  },
  {
    label: "route a scope request before validating the saved stage",
    path: conductor,
    before:
      "!currentV2TaskForWrite(db, audit, state) ||\n        store.v2GoalDiscardRequested",
    after:
      "v2Task(db, state.taskId)?.revision !== state.revision ||\n        store.v2GoalDiscardRequested",
  },
  {
    label: "retry Verification before validating the saved stage",
    path: conductor,
    before:
      "if (!currentV2TaskForWrite(db, audit, state)) return;\n      const probe",
    after:
      "if (v2Task(db, state.taskId)?.revision !== state.revision) return;\n      const probe",
  },
  {
    label:
      "record recovery from an actor failure before validating the saved stage",
    path: conductor,
    before:
      "if (!currentV2TaskForWrite(db, audit, state)) return;\n      if (\n        !probeNetworkFailure",
    after:
      "if (v2Task(db, state.taskId)?.revision !== state.revision) return;\n      if (\n        !probeNetworkFailure",
  },
  {
    label: "record an Investigator outcome before validating the saved stage",
    path: investigator,
    before:
      "!currentV2TaskForWrite(db, audit, state) ||\n          v2InvestigatorRun(db, state)?.executionId !== launch.executionId",
    after:
      "v2Task(db, state.taskId)?.revision !== state.revision ||\n          v2InvestigatorRun(db, state)?.executionId !== launch.executionId",
  },
  {
    label:
      "record a Planner replacement failure before validating the saved stage",
    path: investigator,
    before:
      "!currentV2TaskForWrite(db, audit, state) ||\n        (authorizedExecution &&",
    after:
      "v2Task(db, state.taskId)?.revision !== state.revision ||\n        (authorizedExecution &&",
  },
  ...[
    ["scope", "{ executionId }"],
    [
      "infrastructure retry",
      '{\n          stageFailure: "verification-infrastructure",\n        }',
    ],
    ["actor failure", "{\n          stageFailure: failure.code,\n        }"],
  ].map(([route, evidence]) => ({
    label: `record the ${route} outcome after a rejected probe settlement`,
    path: conductor,
    before: `!this.#finishProbeStage(db, audit, probe, ${evidence})`,
    after: `!this.#finishProbeStage(db, audit, probe, ${evidence}) && false`,
  })),
];
const wiring = [
  ...hostOutcomes,
  {
    label: "skip stage record validation on write",
    path: store,
    before: "!checkTaskStageRecord({",
    after: "!(() => [])({",
  },
  {
    label: "allow a write from a malformed saved stage",
    path: store,
    before: "!validateStoredV2TaskStage(db, audit, current) ||",
    after: "",
  },
  {
    label: "start a malformed saved stage",
    path: store,
    before: "!validateStoredV2TaskStage(db, audit, task) ||",
    after: "",
  },
  {
    label: "leave a malformed Task in the Goal's slot queue",
    path: store,
    before:
      'AND NOT ${v2StageRecordRejected("task_stages.task_id", "task_stages.revision")}',
    after: "",
  },
  {
    label: "free a Goal slot while a malformed Task still has a live execution",
    path: store,
    before:
      'AND ${v2StageRecordRejected("quarantined.task_id", "quarantined.revision")}',
    after: "AND 0",
  },
  {
    label: "expose a recovery wait for a malformed stage",
    path: store,
    before: "if (!validStoredV2TaskStage(task)) return null;",
    after: "",
  },
  {
    label: "ignore the malformed-stage audit",
    path: store,
    before: 'if (rejected)\n    audit.append("task.hold-command-rejected"',
    after: 'if (false)\n    audit.append("task.hold-command-rejected"',
  },
  {
    label: "ignore the exact SQLite revision for a hold rejection",
    path: store,
    before:
      " OR json_extract(e.data, '$.recordRevision') = CAST(${revision} AS TEXT)",
    after: "",
  },
  {
    label: "accept any hold rejection as a stage record audit",
    path: store,
    before: "AND json_extract(e.data, '$.request.route') = 'stage-record'",
    after: "",
  },
  {
    label: "write operator actions before validating the saved stage",
    path: orchestrator,
    before: operatorStageGuard + "\n      const stateError =",
    after: "const stateError =",
  },
  {
    label: "answer an Executor question before validating the saved stage",
    path: orchestrator,
    before: operatorStageGuard + "\n      const question =",
    after: "const question =",
  },
  {
    label: "correct a Planner answer before validating the saved stage",
    path: orchestrator,
    before:
      "!validStoredV2TaskStage(current) &&\n        (!rejectedRoundTrips ||",
    after: "false && (!rejectedRoundTrips ||",
  },
  {
    label: "reject Planner correction at a malformed terminal stage",
    path: orchestrator,
    before: "!terminalTaskStage(current.stage) &&",
    after: "",
  },
  {
    label: "authorize direct merge before validating the saved stage",
    path: orchestrator,
    before:
      operatorStageGuard + "\n      if (state) this.#assertGoalNotDiscarding",
    after: "if (state) this.#assertGoalNotDiscarding",
  },
  {
    label: "settle a Workplace repair before validating the saved stage",
    path: "src/local-orchestrator/investigator-runtime.ts",
    before:
      'if (\n      current?.revision === revision &&\n      !validateStoredV2TaskStage(db, audit, current)\n    ) {\n      conductorResult(store, "failed");\n      return false;\n    }',
    after: "",
  },
  {
    label: "record a Planner answer before validating the saved stage",
    path: "src/local-orchestrator/executor-question.ts",
    before:
      '!validateStoredV2TaskStage(db, audit, current)\n  )\n    return { ok: false, error: "stage-record-rejected" } as const;',
    after:
      'false\n  )\n    return { ok: false, error: "stage-record-rejected" } as const;',
  },
  {
    label: "decide a host Check before validating the saved stage",
    path: orchestrator,
    before:
      "this.#assertGoalNotDiscarding(task.goalId);\n      const state = v2Task(db, task.id);\n      " +
      operatorStageGuard,
    after:
      "this.#assertGoalNotDiscarding(task.goalId);\n      const state = v2Task(db, task.id);",
  },
  {
    label: "copy the malformed stage and hold to the operator rejection audit",
    path: orchestrator,
    before:
      "{ taskId: current.taskId, revision: current.revision },\n            request,",
    after: "current,\n            request,",
  },
  {
    label: "retry Goal discard on a malformed stage",
    path: orchestrator,
    before: "validStoredV2TaskStage(state) &&",
    after: "",
  },
  {
    label: "sweep terminal stage records",
    path: store,
    before: ") AND s.stage NOT IN (${terminalStageList})\n        AND NOT",
    after: ") AND NOT",
  },
  {
    label: "show a terminal stage record rejection in the inbox",
    path: orchestrator,
    before:
      "AND s.stage NOT IN ('done', 'withdrawn')\n            AND (${v2StageRecordRejected",
    after: "AND (${v2StageRecordRejected",
  },
  {
    label: "finish a Task recovery wait before validating the saved stage",
    path: "src/local-orchestrator/host-outage-probe.ts",
    before:
      "if (!state || !validateStoredV2TaskStage(db, audit, state)) return false;",
    after: "if (!state) return false;",
  },
  ...['"resume"', "result"].map((result) => ({
    label: `finish the ${result} wait after a rejected probe settlement`,
    path: "src/local-orchestrator/conductor-runtime.ts",
    before:
      "if (!finished) return false;\n    finishV2RecoveryWait(db, audit, probe.taskId, probe.wait, now, " +
      result +
      ");",
    after: `finishV2RecoveryWait(db, audit, probe.taskId, probe.wait, now, ${result});`,
  })),
  {
    label: "bypass the journal-limit hold",
    path: store,
    before: "journalAttemptLimitExceeded(\n",
    after: "false && journalAttemptLimitExceeded(\n",
  },
  {
    label: "authorize effects for a malformed saved stage",
    path: orchestrator,
    before:
      "if (task && !validateStoredV2TaskStage(db, audit, task)) return false;",
    after: "",
  },
  {
    label: "reserve a Conductor turn for a malformed stage",
    path: orchestrator,
    before: "if (task && !validateStoredV2TaskStage(db, audit, task)) return;",
    after: "",
  },
  {
    label: "consume a host Check approval for a malformed stage",
    path: orchestrator,
    before: "if (!validateStoredV2TaskStage(db, audit, stage)) return null;",
    after: "",
  },
  {
    label: "skip the stage record at direct execution creation",
    path: orchestrator,
    before:
      "!validateStoredV2TaskStage(this.#db, this.#workflowAudit(at), current)",
    after: "false",
  },
  {
    label: "sweep no malformed records before publication",
    path: publisher,
    before: "store.auditInvalidV2TaskStages();",
    after: "",
  },
  {
    label: "poll an already-rejected stage for publication",
    path: publisher,
    before: 'AND NOT ${v2StageRecordRejected("s.task_id", "s.revision")}',
    after: "",
  },
  {
    label:
      "authorize publication or record an already-applied rebase after the stage becomes malformed",
    path: publisher,
    before:
      "if (!validateStoredV2TaskStage(db, audit, current)) return rejected;",
    after: "",
  },
  {
    label: "record a merge observation after the stage becomes malformed",
    path: publisher,
    before:
      "current?.revision !== state.revision ||\n        !validateStoredV2TaskStage(db, audit, current)",
    after: "current?.revision !== state.revision",
  },
  ...["host-outage-probe", "stall-detection"].map((file) => ({
    label: file + " uses the non-probe attempt",
    path: `src/local-orchestrator/${file}.ts`,
    before:
      probe +
      "        safeTime(wait.retryFields?.journalAttempt),\n" +
      "        state.journalAttempt,\n" +
      "        true,",
    after:
      "automaticRetryAttempt(safeTime(wait.retryFields?.journalAttempt), state.journalAttempt, false,",
  })),
];
const mutations = [...invariants, ...requirements, ...boundaries, ...wiring];

function run(index?: number) {
  const execution = spawnSync(
    process.execPath,
    [
      "test",
      ...(index === undefined
        ? []
        : ["--preload", "./test/task-stage-record-mutations.ts"]),
      ...testArgs,
    ],
    {
      cwd: import.meta.dirname + "/..",
      env: {
        ...process.env,
        CLAUDECODE: undefined,
        AB_STAGE_RECORD_MUTATION: index?.toString(),
      },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.ifError(execution.error);
  return execution;
}

if (import.meta.main) {
  const baseline = run();
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  let detected = 0;
  for (const [index, mutation] of mutations.entries()) {
    const result = run(index);
    const failed = /^\(fail\) (?!<unknown>)([^\n]+)/m.exec(result.stderr)?.[1];
    if (
      result.status === 1 &&
      failed &&
      !result.stderr.includes("Unhandled error between tests")
    ) {
      detected++;
      console.log("FAILS AS EXPECTED " + mutation.label + " — " + failed);
    } else {
      console.error(
        "NOT DETECTED " + mutation.label + "\n" + result.stdout + result.stderr,
      );
    }
  }
  console.log(
    `Detected ${detected}/${mutations.length} (${invariants.length} invariants, ${requirements.length} requires, ${boundaries.length} model boundaries, ${wiring.length} wiring)`,
  );
  assert.equal(detected, mutations.length);
} else {
  const mutation = mutations[Number(process.env.AB_STAGE_RECORD_MUTATION)];
  assert.ok(mutation);
  preloadStoreHoldSource(
    "task-stage-record-mutation",
    new RegExp("/" + mutation.path.replace(".", "\\.") + "$"),
    (path) => {
      const source = readFileSync(path, "utf8");
      const start = source.indexOf(mutation.before);
      assert.ok(start >= 0, mutation.label);
      assert.equal(
        source.indexOf(mutation.before, start + mutation.before.length),
        -1,
        mutation.label,
      );
      return source.replace(mutation.before, mutation.after);
    },
  );
}
