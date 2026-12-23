import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import ts from "typescript";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

const selection = process.env.AB_AUTOMATIC_RESUME;
const fixture = (name: string) =>
  readFileSync(
    new URL(`./fixtures/automatic-resume-c0ec96e/${name}.txt`, import.meta.url),
    "utf8",
  )
    .trimEnd()
    .replaceAll("taskFlowFromAnyState.", "legacyTaskFlow.");

function replaceRegion(
  source: string,
  start: string,
  end: string,
  replacement: string,
) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  assert.equal(source.indexOf(start, from + start.length), -1, start);
  return source.slice(0, from) + replacement + source.slice(to);
}

const routeEnabled = (route: string) =>
  selection === "reference" || selection === "wiring:" + route;

function restoreReference(path: string) {
  let source = readFileSync(path, "utf8");
  const legacy =
    'import { legacyTaskFlow } from "../../test/automatic-resume-legacy.ts";\n';
  switch (basename(path)) {
    case "conductor-runtime.ts":
      if (routeEnabled("invalid-wait"))
        source = replaceRegion(
          source,
          "    for (const state of store.unusableV2RecoveryWaits()) {",
          "    const waiting = store.waitingV2Tasks();",
          "",
        );
      if (routeEnabled("resume"))
        source = replaceRegion(
          source,
          "        const nowMs = safeTime(now);",
          "\n      });",
          fixture("recovery-resume"),
        );
      if (routeEnabled("advisory"))
        source = replaceRegion(
          source,
          "          const change = decideStoredTaskFlowChange(current, (flow) =>\n            taskFlowFromAnyState.holdAdvisoryBoundary",
          "\n        }\n        return true;\n      }),",
          fixture("advisory-boundary"),
        );
      if (routeEnabled("probe"))
        source = replaceRegion(
          source,
          "          const journalAttempt = automaticRetryAttempt(",
          "\n        }, turn.execution);",
          fixture("probe-start"),
        );
      return legacy + source;
    case "workflow-store.ts":
      if (routeEnabled("withdraw"))
        source = replaceRegion(
          source,
          "export function requestV2TaskWithdrawal(",
          "\n\nexport function v2PlannerOverturnBoundaryHeld",
          fixture("request-withdrawal"),
        );
      if (routeEnabled("journal"))
        source = replaceRegion(
          source,
          "  if (\n    change.journalAttempt !== undefined",
          "\n  const {",
          fixture("journal-limit"),
        );
      return (
        legacy +
        'import { decideTaskFlowChange } from "./conductor.ts";\n' +
        source
      );
    case "store.ts":
      if (routeEnabled("deferred-withdrawal")) {
        const ready = fixture("deferred-withdrawal");
        source = replaceRegion(
          source,
          "  #readyDeferredV2Withdrawals() {",
          "\n\n  #finalizeReadyV2GoalDiscards",
          selection === "reference"
            ? ready
            : ready.replace(
                "!deferV2GoalWithdrawal(this.#db, state)",
                "!hasRejectedTaskHold(this.#db, state.taskId, state.revision) && !deferV2GoalWithdrawal(this.#db, state)",
              ),
        );
      }
      if (routeEnabled("withdrawal-resume"))
        source = replaceRegion(
          source,
          "    const discarding = v2GoalDiscardOrigin(db, current.goalId);",
          '\n    if (stage === "merge-queue"',
          fixture("resume-withdrawal"),
        );
      return legacy + source;
    default:
      assert.fail(path);
  }
}

function removeRequirement(
  source: string,
  command: string,
  requirement: string,
) {
  const tree = ts.createSourceFile(
    "Workflow.ts",
    source,
    ts.ScriptTarget.Latest,
  );
  const check = tree.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) &&
      node.name?.text === `check${command}TaskFlowRequires`,
  );
  const condition = check?.body?.statements
    .filter(ts.isIfStatement)
    .find(
      (statement) =>
        statement.thenStatement.getText(tree) === `return '${requirement}';`,
    )?.expression;
  assert.ok(condition, `${command} / ${requirement}`);
  return (
    source.slice(0, condition.getStart(tree)) +
    "false" +
    source.slice(condition.end)
  );
}

const guardMutations = new Map<string, readonly [RegExp, string, string]>([
  [
    "guard:resume-wait-recheck",
    [
      /\/src\/local-orchestrator\/conductor-runtime\.ts$/,
      "nowMs !== undefined && v2RecoveryWaitMatches(db, current, wait)",
      "nowMs !== undefined",
    ],
  ],
  [
    "guard:probe-wait-recheck",
    [
      /\/src\/local-orchestrator\/conductor-runtime\.ts$/,
      "safeOutageDeadlineMs !== undefined &&\n            v2RecoveryWaitMatches(db, current, wait)",
      "safeOutageDeadlineMs !== undefined",
    ],
  ],
  [
    "guard:wait-start-time",
    [
      /\/src\/generated\/domain\/Workflow\.ts$/,
      " && (nowMs >= wait.startedAtMs)",
      "",
    ],
  ],
  [
    "guard:host-rejection-per-route",
    [
      /\/src\/local-orchestrator\/task-hold-rejection\.ts$/,
      'request && request.actor !== "host"',
      "request",
    ],
  ],
]);

if (selection === "reference" || selection?.startsWith("wiring:")) {
  preloadStoreHoldSource(
    "automatic-resume-reference",
    /\/src\/local-orchestrator\/(conductor-runtime|workflow-store|store)\.ts$/,
    restoreReference,
  );
} else if (selection?.startsWith("requires:")) {
  const [, command, requirement] = selection.split(":");
  assert.ok(command && requirement);
  preloadStoreHoldSource(
    "automatic-resume-requires-mutation",
    /\/src\/generated\/domain\/Workflow\.ts$/,
    (path) =>
      removeRequirement(readFileSync(path, "utf8"), command, requirement),
  );
} else if (selection?.startsWith("guard:")) {
  const mutation = guardMutations.get(selection);
  assert.ok(mutation, selection);
  const [filter, original, replacement] = mutation;
  preloadStoreHoldSource(selection, filter, (path) => {
    const source = readFileSync(path, "utf8");
    assert.equal(source.split(original).length, 2, selection);
    return source.replace(original, replacement);
  });
}
