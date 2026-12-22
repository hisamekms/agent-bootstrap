// リポジトリのルートで bun test/v2-store-hold-mutations.ts を実行する。
// 旧 store と変異したモデルは Bun の preload で読み込み、作業ツリーを書き換えない。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";

declare const Bun: {
  plugin(options: {
    name: string;
    setup(build: {
      onLoad(
        options: { filter: RegExp },
        load: (args: { path: string }) => { contents: string; loader: "ts" },
      ): void;
    }): void;
  }): void;
};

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
    assert.ok(
      ts.isPrefixUnaryExpression(negated) &&
        negated.operator === ts.SyntaxKind.ExclamationToken,
    );
    const label = command + " " + thenStatement.getText(tree);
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
const mutations = [...commandMutations, ...requirementMutations];
const mode = "AB_STORE_HOLDS_PRELOAD";
const reference = "AB_STORE_HOLDS_REFERENCE";

function runTests(selection?: string, compare = false) {
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(selection === undefined ? [] : ["--preload", import.meta.filename]),
      "test/local-orchestrator-v2-store-holds.test.ts",
    ],
    {
      env: {
        ...process.env,
        [mode]: selection,
        [reference]: selection === "reference" ? "1" : undefined,
        AB_STORE_HOLDS_COMPARE: compare ? "1" : undefined,
      },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

if (import.meta.main) {
  const [currentJournal, legacyJournal] = [undefined, "reference"].map(
    (selection) => {
      const { status, output } = runTests(selection, true);
      assert.equal(status, 0, output);
      console.log(
        selection === "reference" ? "REFERENCE PASSES" : "BASELINE PASSES",
      );
      return output
        .split("\n")
        .filter((line) => line.startsWith("STORE_HOLD_JOURNAL "));
    },
  );
  assert.ok(currentJournal?.length);
  assert.deepEqual(currentJournal, legacyJournal);
  console.log("Identical changed Task journals: " + currentJournal.length);

  let detected = 0;
  for (const [index, { label }] of mutations.entries()) {
    const { status, output } = runTests(String(index));
    if (status === 1 && /^\(fail\) (?!<unknown>)/m.test(output)) {
      detected++;
      console.log("FAILS AS EXPECTED " + label);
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
      " requirements and clauses)",
  );
  assert.equal(detected, mutations.length);
} else if (process.env[mode] === "reference") {
  // 作業開始時の origin/main。旧コードは比較の実行時だけ読む。
  const commit = "23642ab7bc40d59f8c65c4f92d8b5d70f5f407ff";
  Bun.plugin({
    name: "store-hold-reference",
    setup(build) {
      build.onLoad(
        { filter: /\/src\/local-orchestrator\/(?:workflow-)?store\.ts$/ },
        ({ path }) => ({
          contents: execFileSync(
            "git",
            [
              "show",
              commit + ":src/local-orchestrator/" + path.split("/").at(-1),
            ],
            { encoding: "utf8" },
          ),
          loader: "ts",
        }),
      );
    },
  });
} else {
  const mutation = mutations[Number(process.env[mode])];
  assert.ok(mutation);
  const { node, replacement } = mutation;
  Bun.plugin({
    name: "store-hold-mutation",
    setup(build) {
      build.onLoad(
        { filter: /\/src\/generated\/domain\/Workflow\.ts$/ },
        () => ({
          contents:
            source.slice(0, node.getStart(tree)) +
            replacement +
            source.slice(node.getEnd()),
          loader: "ts",
        }),
      );
    },
  });
}
