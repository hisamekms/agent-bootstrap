// Run from the repository root with bun test/conductor-hold-mutations.ts.
// Bun's preload hook replaces one expression per process in memory.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import {
  exposeRecoveryHoldMethods,
  recoveryHoldCases,
  runConductorHoldTests,
} from "./conductor-hold-process.ts";
import { enumMatchCaseMutations } from "./enum-match-mutation-cases.ts";
import { preloadStoreHoldSource as preloadSource } from "./v2-store-hold-process.ts";

const workflowPath = "src/generated/domain/Workflow.ts";
const runtimePath = "src/local-orchestrator/conductor-runtime.ts";
const modelTests = "test/conductor-hold-model.test.ts";
const commands = [
  "ActorFailed",
  "HoldRecoveryLimit",
  "HoldRecoveryDeadline",
  "HoldConductorError",
  "HoldEnvironmentResolution",
  "HoldAdvisoryBoundary",
  "HoldPlannerQuestion",
  "HoldScopeHandoff",
];

type Mutation = {
  path: string;
  label: string;
  before: string;
  after: string;
  start?: number;
  pattern: string;
  file?: string;
};

function readTree(path: string) {
  return ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
}

function replaceNode(node: ts.Node, after: string) {
  return { before: node.getText(), start: node.getStart(), after };
}

const workflow = readTree(workflowPath);
const functions = new Map(
  workflow.statements
    .filter(ts.isFunctionDeclaration)
    .map((fn) => [fn.name?.text, fn]),
);
const modelCommandMutations: Mutation[] = [];
const modelRequiresMutations: Mutation[] = [];
for (const command of commands) {
  const test = {
    path: workflowPath,
    file: modelTests,
    pattern: "Conductor hold model " + command,
  };
  const body = functions.get(`decide${command}TaskFlow`)?.body;
  assert.ok(body, command);
  modelCommandMutations.push({
    ...test,
    label: command,
    ...replaceNode(
      body,
      "{ return () => err({ type: 'Workflow.InvalidTaskTransition' }); }",
    ),
  });
  const requires = functions.get(`check${command}TaskFlowRequires`)?.body;
  assert.ok(requires, command);
  for (const condition of requires.statements.filter(ts.isIfStatement)) {
    modelRequiresMutations.push({
      ...test,
      label: command + " " + condition.thenStatement.getText(),
      ...replaceNode(condition.expression, "false"),
    });
  }
}
// Keep the other clauses in a conjunction when removing each check.
function findConjunction(node: ts.Node): ts.BinaryExpression | undefined {
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  )
    return node;
  return node.forEachChild(findConjunction);
}

function conjunctionClauses(node: ts.Expression): ts.Expression[] {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  )
    return [
      ...conjunctionClauses(node.left),
      ...conjunctionClauses(node.right),
    ];
  return [node];
}

for (const [command, name] of [
  ["HoldRecoveryDeadline", "beforeWait"],
  ["HoldAdvisoryBoundary", "replaceableHold"],
] as const) {
  const body = functions.get(`check${command}TaskFlowRequires`)?.body;
  const guard = body?.statements
    .filter(ts.isIfStatement)
    .find(
      (condition) => condition.thenStatement.getText() === `return '${name}';`,
    );
  assert.ok(guard, name);
  const conjunction = findConjunction(guard.expression);
  assert.ok(conjunction, name);
  for (const clause of conjunctionClauses(conjunction)) {
    const cases = enumMatchCaseMutations(clause);
    const edits = cases.length
      ? cases
      : [{ node: clause, replacement: "true", label: clause.getText() }];
    for (const { node, replacement, label } of edits)
      modelRequiresMutations.push({
        path: workflowPath,
        file: modelTests,
        pattern: "Conductor hold model " + command,
        label: command + " " + name + " " + label,
        ...replaceNode(node, replacement),
      });
  }
}

for (const command of ["OperatorOverturnPlanner", "RestartMergeReview"]) {
  const guard = functions
    .get(`check${command}TaskFlowRequires`)
    ?.body?.statements.find(ts.isIfStatement);
  assert.ok(guard && ts.isPrefixUnaryExpression(guard.expression), command);
  const cases = enumMatchCaseMutations(guard.expression.operand);
  assert.ok(cases.length, command);
  for (const { node, replacement, label } of cases)
    modelRequiresMutations.push({
      path: workflowPath,
      file: "test/workflow-enum-match-equivalence.test.ts",
      pattern: command + " sources",
      label: command + " " + label,
      ...replaceNode(node, replacement),
    });
}

const runtime = readTree(runtimePath);
const calls: ts.CallExpression[] = [];
function collectCalls(node: ts.Node) {
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.expression.getText() === "taskFlowFromAnyState"
  )
    calls.push(node);
  node.forEachChild(collectCalls);
}
runtime.forEachChild(collectCalls);
// Recovery entry points are covered by automatic-resume-mutations; keep this
// harness focused on the conductor commands listed below.
const conductorCommands = new Set([
  "holdRecoveryDeadline",
  "holdAdvisoryBoundary",
  "holdConductorError",
  "holdEnvironmentResolution",
  "actorFailed",
  "holdScopeHandoff",
  "holdRecoveryLimit",
  "holdPlannerQuestion",
]);
const conductorCalls = calls.filter(
  (call) =>
    ts.isPropertyAccessExpression(call.expression) &&
    conductorCommands.has(call.expression.name.text),
);
// In source order, exercise the public entry point that reaches each command.
const cases = [
  ["holdRecoveryDeadline", "expired waiting rate-limited"],
  [
    "holdAdvisoryBoundary",
    "automatic resume parity: advisory at Check new-finding",
  ],
  ["holdConductorError", "missing-base"],
  ["holdEnvironmentResolution", "resolution-base-config"],
  ["actorFailed", "check-config"],
  ["actorFailed", "recorded stall"],
  ["actorFailed", "host outage"],
  ["holdScopeHandoff", "scope-human"],
  ["holdRecoveryLimit", "actor recovery elapsed"],
  ["actorFailed", "actor recovery transient-wait"],
  ["holdRecoveryLimit", "actor recovery stage-limit"],
  ["holdRecoveryLimit", "actor recovery rate-journal-limit"],
  ["actorFailed", "actor recovery rate-wait"],
  ["holdRecoveryDeadline", "actor recovery transient-expired"],
  ["holdEnvironmentResolution", "resolution-interrupted"],
  ["holdRecoveryLimit", "flaky-budget"],
  ["holdPlannerQuestion", "planner-config"],
] as const;
assert.equal(conductorCalls.length, cases.length);
const wrongCommandMutations = conductorCalls.map((call, index): Mutation => {
  const [command, scenario] = cases[index]!;
  assert.equal(call.expression.getText(), "taskFlowFromAnyState." + command);
  return {
    path: runtimePath,
    label: `${scenario} calls interrupted in place of ${command}`,
    pattern: "conductor hold parity: " + scenario,
    ...replaceNode(
      call,
      "taskFlowFromAnyState.interrupted(flow, { restartImplementation: false, limitReached: false })",
    ),
  };
});

const runtimeMutations: Mutation[] = [
  ...wrongCommandMutations,
  {
    path: runtimePath,
    pattern: "conductor hold parity: host outage",
    label: "host outage persists the pre-command hold",
    before: "...change,\n      reason: stop.code,\n      journalAttempt,",
    after:
      "...change,\n      holdReason: state.holdReason,\n      reason: stop.code,\n      journalAttempt,",
  },
  {
    path: runtimePath,
    pattern: "conductor hold parity: planner-config",
    label: "Planner question persists the pre-command hold",
    before: "...change,\n        reason: code,\n      });\n    };",
    after:
      "...change,\n        holdReason: state.holdReason,\n        reason: code,\n      });\n    };",
  },
  {
    path: runtimePath,
    file: recoveryHoldCases,
    pattern: "conductor hold rejection: expired wait",
    label: "wait deadline writes through command rejection",
    before: `if (!change?.holdReason) {
            this.#recordRejectedHold(db, audit, state.taskId);
            return "hold-rejected" as const;
          }`,
    after: `if (!change?.holdReason) {
            finishV2RecoveryWait(db, audit, state.taskId, wait, now, result);
            return transitionV2Task(db, audit, state.taskId, state.revision, {
              stage: state.stage, reason: "recovery-deadline-passed", holdReason: "recovery-deadline-passed",
            });
          }`,
  },
  {
    path: runtimePath,
    file: recoveryHoldCases,
    pattern: "conductor hold rejection: recovery elapsed",
    label:
      "elapsed recovery commits exhaustion evidence when the hold is rejected",
    before: `const change = requireTaskHold(state, (flow) =>
        taskFlowFromAnyState.holdRecoveryLimit(flow, { code }),
      );
      return !!this.#applyDirectStageChange`,
    after: `const change = decideTaskFlowChange(state, (flow) =>
        taskFlowFromAnyState.holdRecoveryLimit(flow, { code }),
      );
      if (!change) return false;
      return !!this.#applyDirectStageChange`,
  },
  {
    path: runtimePath,
    file: recoveryHoldCases,
    pattern: "conductor hold rejection: recovery wait",
    label:
      "transient recovery commits the attempt when the wait hold is rejected",
    before: `const held = requireTaskHold(state, (flow) =>
            taskFlowFromAnyState.actorFailed(flow, { code: wait.stop.code }),
          );`,
    after: `const held = decideTaskFlowChange(state, (flow) =>
            taskFlowFromAnyState.actorFailed(flow, { code: wait.stop.code }),
          );
          if (!held) return null;`,
  },
  {
    path: runtimePath,
    file: recoveryHoldCases,
    pattern: "conductor hold rejection: recovery (stage-limit|budget)",
    label:
      "recovery commits exhaustion evidence when the limit hold is rejected",
    before: `const held = requireTaskHold(state, (flow) =>
      taskFlowFromAnyState.holdRecoveryLimit(flow, { code }),
    );`,
    after: `const held = decideTaskFlowChange(state, (flow) =>
      taskFlowFromAnyState.holdRecoveryLimit(flow, { code }),
    );
    if (!held) return null;`,
  },
  {
    path: runtimePath,
    pattern: "conductor hold guard: a rejected stall",
    label: "task error handling loses rejection audit",
    before: `    if (error instanceof ConductorHoldRejected)
      return this.#stopRejectedTask(taskId, execution);`,
    after: "",
  },
  {
    path: runtimePath,
    pattern: "conductor hold guard: a rejected stall",
    label: "the scheduler ends its tick after a rejected Task used a slot",
    before: "                usedVmSlot = false;",
    after: "",
  },
  {
    path: runtimePath,
    pattern: "conductor hold guard: a rejected error hold",
    label: "a rejection from the fallback command escapes to the scheduler",
    before:
      "      if (!(failure instanceof ConductorHoldRejected) || probe) throw failure;",
    after: "      throw failure;",
  },
  {
    path: runtimePath,
    pattern: "conductor hold guard: a rejected environment hold",
    label: "Worker settlement swallows a rejected environment hold",
    before: "    if (resolutionRejection) throw resolutionRejection;",
    after: "",
  },
  {
    path: runtimePath,
    pattern: "conductor hold probe difference",
    label: "probe rejection is raised before restoring the recovery hold",
    before: `        } catch (error) {
          if (!(error instanceof ConductorHoldRejected)) throw error;
          holdRejected = turn.holdRejected = true;`,
    after: `        } catch (error) {
          if (!(error instanceof ConductorHoldRejected)) throw error;
          throw error;`,
  },
  {
    path: runtimePath,
    pattern: "conductor hold probe difference: .*after a write",
    label: "probe cleanup leaves a committed Task unheld after rejection",
    before: `          if (holdRejected)
            this.#recordRejectedHold(db, audit, task.id, restoredHold);`,
    after: "",
  },
  {
    path: "src/local-orchestrator/host-outage-probe.ts",
    pattern: "conductor hold probe difference: .*before expiry",
    label: "probe cleanup omits the recorded handoff to a human",
    before: `  if (rejectedHold)
    finishV2RecoveryWait(db, audit, probe.taskId, probe.wait, now, "human");`,
    after: "",
  },
  {
    path: "src/local-orchestrator/host-outage-probe.ts",
    pattern: "conductor hold probe difference: .*before expiry",
    label: "probe cleanup restores an automatic wait after rejection",
    before: "!expired && !rejectedHold && { recoveryWait: probe.wait }",
    after: "!expired && { recoveryWait: probe.wait }",
  },
  {
    path: runtimePath,
    file: recoveryHoldCases,
    pattern: "conductor hold rejection: expired wait",
    label: "rejection cleanup overwrites an existing hold",
    before: `      !state.holdReason &&
      state.stage !== "done" &&`,
    after: `      state.stage !== "done" &&`,
  },
  {
    path: runtimePath,
    pattern: "conductor hold terminal wait difference: .*retry due\\)",
    label: "a terminal saved wait proceeds to automatic resume",
    before: `        state.stage === "done" || state.stage === "withdrawn"
          ? "hold-rejected"
          : evaluateResume(`,
    after: "        evaluateResume(",
  },
  {
    path: runtimePath,
    pattern:
      "conductor hold terminal wait difference: .*retry due during outage",
    label: "an outage probe sees an already rejected terminal Task",
    before: "waiting.filter(({ state }) => !rejectedWaits.has(state.taskId)),",
    after: "waiting,",
  },
  {
    path: "src/local-orchestrator/workflow-store.ts",
    pattern: "conductor hold terminal wait difference",
    label: "a rejected saved wait is eligible again after reopening the store",
    before: `AND e.kind = 'task.hold-command-rejected'
      AND (json_extract(e.data, '$.revision') = \${revision}`,
    after: `AND e.kind = 'task.recovery-wait-finished'
      AND (json_extract(e.data, '$.revision') = \${revision}`,
  },
];
const mutations = [
  ...modelCommandMutations,
  ...modelRequiresMutations,
  ...runtimeMutations,
];

if (import.meta.main) {
  for (const [file, pattern] of [
    [modelTests, "Conductor hold model"],
    [
      undefined,
      "conductor hold (parity|guard|probe difference|terminal wait difference)",
    ],
    [recoveryHoldCases, "conductor hold rejection"],
  ] as const) {
    const baseline = runConductorHoldTests({
      file,
      pattern,
      ...(file === recoveryHoldCases && {
        preload: "./test/conductor-hold-rejection-preload.ts",
      }),
    });
    assert.equal(baseline.status, 0, baseline.output);
  }
  let detected = 0;
  for (const [mutation, { label, file, pattern }] of mutations.entries()) {
    const result = runConductorHoldTests({
      file,
      pattern,
      preload: "./test/conductor-hold-mutations.ts",
      mutation,
    });
    const failure = /^\(fail\) (?!<unknown>)([^\n]+)/m.exec(result.output);
    if (
      result.status === 1 &&
      failure &&
      !result.output.includes("Unhandled error between tests")
    ) {
      detected++;
      console.log("FAILS AS EXPECTED " + label + " — " + failure[1]);
    } else {
      console.error("NOT DETECTED " + label + "\n" + result.output);
    }
  }
  console.log(
    `Detected ${detected}/${mutations.length} (${modelCommandMutations.length} commands, ${modelRequiresMutations.length} requirements and clauses, ${runtimeMutations.length} runtime wiring)`,
  );
  assert.equal(detected, mutations.length);
} else {
  const mutation = mutations[Number(process.env.AB_CONDUCTOR_HOLD_MUTATION)];
  assert.ok(mutation);
  const { path, before, after, start: offset, label } = mutation;
  const original = readFileSync(path, "utf8");
  const start = offset ?? original.indexOf(before);
  assert.ok(start >= 0 && original.startsWith(before, start), label);
  if (offset === undefined)
    assert.equal(original.indexOf(before, start + before.length), -1, label);
  const source =
    original.slice(0, start) + after + original.slice(start + before.length);
  preloadSource(
    "conductor-hold-mutation",
    new RegExp("/" + path.replace(".", "\\.") + "$"),
    () =>
      mutation.file === recoveryHoldCases
        ? exposeRecoveryHoldMethods(source)
        : source,
  );
}
