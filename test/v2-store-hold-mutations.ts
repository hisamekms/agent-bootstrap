// リポジトリのルートで bun test/v2-store-hold-mutations.ts を実行する。
// 変異は Bun の preload で読み込み、作業ツリーを書き換えない。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import {
  preloadStoreHoldSource,
  runStoreHoldTests,
} from "./v2-store-hold-process.ts";

const workflowPath = "src/generated/domain/Workflow.ts";
const source = readFileSync(workflowPath, "utf8");
const tree = ts.createSourceFile(workflowPath, source, ts.ScriptTarget.Latest);
const functions = new Map(
  tree.statements
    .filter(ts.isFunctionDeclaration)
    .map((fn) => [fn.name?.text, fn]),
);
const commands = [
  "DiscardedConductorAttempt",
  "RejectCredentialQuestionAnswer",
  "QueuePlannerOverturn",
  "HoldPlannerOverturnBoundary",
  "AcceptObservedMerge",
  "CloseObservedMergeAsWithdrawn",
  "ApproveHeldChecks",
  "RejectHeldChecks",
  "RebuildAfterCollision",
  "HoldUnavailableApprovalInputs",
  "RequestWithdrawal",
  "HoldForWorkflowSuspension",
  "HoldJournalAttemptLimit",
];

type Mutation = { label: string; node: ts.Node; replacement: string };

function withoutParens(node: ts.Expression) {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
}

function* removeConditions(
  label: string,
  expression: ts.Expression,
): Generator<Mutation> {
  const node = withoutParens(expression);
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  ) {
    yield* removeConditions(label, node.left);
    yield* removeConditions(label, node.right);
  } else {
    yield {
      label: label + " (" + node.getText(tree) + ")",
      node,
      replacement: "true",
    };
  }
}

const commandMutations = commands.map((command) => {
  const body = functions.get("decide" + command + "TaskFlow")?.body;
  assert.ok(body, command);
  return {
    label: command,
    node: body,
    replacement:
      "{ return () => err({ type: 'Workflow.InvalidTaskTransition' }); }",
  };
});
const requirementMutations = commands.flatMap((command) => {
  const guards =
    functions
      .get("check" + command + "TaskFlowRequires")
      ?.body?.statements.filter(ts.isIfStatement) ?? [];
  return guards.flatMap(({ expression, thenStatement }) => {
    // 生成された if (!(条件)) return 'requires 名' の条件を一つずつ外す。
    const negated = withoutParens(expression);
    const label = command + " " + thenStatement.getText(tree);
    if (
      !ts.isPrefixUnaryExpression(negated) ||
      negated.operator !== ts.SyntaxKind.ExclamationToken
    )
      return [{ label, node: expression, replacement: "false" }];
    const node = withoutParens(negated.operand);
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    )
      return [
        { label, node, replacement: "true" },
        ...removeConditions(label, node),
      ];
    return Array.from(removeConditions(label, node));
  });
});
const storePath = "src/local-orchestrator/store.ts";
const workflowStorePath = "src/local-orchestrator/workflow-store.ts";
const storeMutations = [
  {
    path: storePath,
    label: "store: persist the pre-command Planner hold",
    before: `...change,
          reason: plannerOverturnPendingHold(),`,
    after: `stage: state.stage,
          holdReason: state.holdReason,
          roundTrips: state.roundTrips,
          reason: plannerOverturnPendingHold(),`,
  },
  {
    path: storePath,
    label: "store: swap accept and close commands",
    before: `? taskFlowFromAnyState.acceptObservedMerge
            : taskFlowFromAnyState.closeObservedMergeAsWithdrawn`,
    after: `? taskFlowFromAnyState.closeObservedMergeAsWithdrawn
            : taskFlowFromAnyState.acceptObservedMerge`,
  },
  {
    path: storePath,
    label: "store: write an approval-inputs hold even when requires rejects it",
    before: `if (!change) return null;
        return transitionV2Task(db, audit, current.taskId, current.revision, {
          ...change,
          reason: approvalInputsUnavailableHold(),`,
    after: `return transitionV2Task(db, audit, current.taskId, current.revision, {
          ...(change ?? { stage: state.stage, holdReason: approvalInputsUnavailableHold() }),
          reason: approvalInputsUnavailableHold(),`,
  },
  {
    path: storePath,
    label: "store: persist the pre-command suspension hold",
    before: `...change,
          reason,
        });
      }
    });
  }

  hasV2Workflow`,
    after: `stage: state.stage,
          holdReason: state.holdReason,
          reason,
        });
      }
    });
  }

  hasV2Workflow`,
  },
  {
    path: workflowStorePath,
    label: "workflow-store: persist the pre-command hold at the journal limit",
    before: "...limit,",
    after: "stage: current.stage, holdReason: current.holdReason,",
  },
];
const modelMutations = [...commandMutations, ...requirementMutations].map(
  ({ label, node, replacement }) => ({
    path: workflowPath,
    label,
    before: node.getText(tree),
    after: replacement,
    start: node.getStart(tree),
  }),
);
const mutations: {
  path: string;
  label: string;
  before: string;
  after: string;
  start?: number;
}[] = [...modelMutations, ...storeMutations];

if (import.meta.main) {
  const baseline = runStoreHoldTests();
  assert.equal(baseline.status, 0, baseline.output);
  console.log("BASELINE PASSES");

  let detected = 0;
  for (const [index, { label }] of mutations.entries()) {
    const { status, output } = runStoreHoldTests(
      String(index),
      false,
      `v2-store-hold mutation ${label}`,
    );
    const failure = /^\(fail\) (?!<unknown>)([^\n]+)/m.exec(output);
    if (
      status === 1 &&
      failure &&
      !output.includes("Unhandled error between tests")
    ) {
      detected++;
      console.log("FAILS AS EXPECTED " + label + " — " + failure[1]);
    } else {
      console.error("NOT DETECTED " + label + "\n" + output);
    }
  }
  console.log(
    "Detected " +
      detected +
      "/" +
      mutations.length +
      " (" +
      commandMutations.length +
      " commands, " +
      requirementMutations.length +
      " requirements and clauses, " +
      storeMutations.length +
      " store wiring)",
  );
  assert.equal(detected, mutations.length);
} else {
  const mutation = mutations[Number(process.env.AB_STORE_HOLDS_PRELOAD)];
  assert.ok(mutation);
  const { path, before, after, start: offset } = mutation;
  const original = readFileSync(path, "utf8");
  const start = offset ?? original.indexOf(before);
  assert.ok(start >= 0 && original.startsWith(before, start), mutation.label);
  if (offset === undefined) {
    assert.equal(
      original.indexOf(before, start + before.length),
      -1,
      mutation.label,
    );
  }
  const suffix = new RegExp("/" + path.replace(".", "\\.") + "$");
  preloadStoreHoldSource(
    "store-hold-mutation",
    suffix,
    () =>
      original.slice(0, start) + after + original.slice(start + before.length),
  );
}
