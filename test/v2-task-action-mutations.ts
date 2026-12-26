// リポジトリのルートで bun test/v2-task-action-mutations.ts を実行する。
// 条件を 1 つだけ外した Workflow を各テストプロセスへメモリ上で読み込む。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

declare const Bun: {
  plugin(options: {
    name: string;
    setup(build: {
      onLoad(
        options: { filter: RegExp },
        load: () => {
          contents: string;
          loader: "ts";
        },
      ): void;
    }): void;
  }): void;
};

const workflow = fileURLToPath(
  new URL("../src/generated/domain/Workflow.ts", import.meta.url),
);
const source = readFileSync(workflow, "utf8");
const tree = ts.createSourceFile(workflow, source, ts.ScriptTarget.Latest);

function logicalExpression(node: ts.Expression) {
  if (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  )
    return node;
}

function withoutParens(node: ts.Expression) {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
}

type Condition = { node: ts.Expression; replacement: boolean };

function* conditions(
  expression: ts.Expression,
  replacement = true,
): Generator<Condition> {
  const node = withoutParens(expression);
  const logical = logicalExpression(node);
  if (ts.isConditionalExpression(node)) {
    // match の生成結果では、残りの枝が同じ真偽値を返すことがある。
    const branch = withoutParens(node.whenTrue).kind;
    if (
      (branch === ts.SyntaxKind.TrueKeyword ||
        branch === ts.SyntaxKind.FalseKeyword) &&
      branch === withoutParens(node.whenFalse).kind
    )
      return;
    // 拒否する枝は飛ばし、許可する枝はその前提を外す。
    const allowed =
      ts.isStringLiteral(node.whenTrue) && node.whenTrue.text === "Allowed";
    yield* conditions(node.condition, allowed);
    if (ts.isConditionalExpression(withoutParens(node.whenFalse)))
      yield* conditions(node.whenFalse);
  } else if (logical) {
    const neutral =
      logical.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken;
    yield* conditions(logical.left, neutral);
    yield* conditions(logical.right, neutral);
  } else if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.ExclamationToken &&
    logicalExpression(withoutParens(node.operand))
  ) {
    yield* conditions(node.operand);
  } else {
    yield { node, replacement };
  }
}

const mutations = tree.statements
  .filter(ts.isFunctionDeclaration)
  .filter((fn) => {
    const declaration = fn.getFullText(tree);
    return (
      declaration.includes("@returns ") &&
      declaration.includes("@see model/workflow/task-actions.dt:")
    );
  })
  .flatMap((fn) => {
    const result = fn.body?.statements.find(ts.isReturnStatement)?.expression;
    const name = fn.name?.text;
    assert.ok(name && result, fn.getText(tree));
    return Array.from(conditions(result), (condition) => ({
      ...condition,
      name,
    }));
  });
assert.ok(mutations.length > 0, "No Task action conditions found");

const mutationIndex = "AB_TASK_ACTION_MUTATION_INDEX";
const tests = [
  "test/v2-task-action-rules-equivalence.test.ts",
  "test/local-orchestrator-v2-task-action-rules.test.ts",
  "test/task-resume-model.test.ts",
];

function runTests(args: string[]) {
  const result = spawnSync(process.execPath, ["test", ...args, ...tests], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return result;
}

if (import.meta.main) {
  const baseline = runTests([]);
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);

  let detected = 0;
  for (const [index, { node, replacement, name }] of mutations.entries()) {
    process.env[mutationIndex] = String(index);
    const run = runTests(["--bail=1", "--preload", import.meta.filename]);
    const output = run.stdout + run.stderr;
    const label = `${name}: ${node.getText(tree)} → ${replacement}`;
    if (run.status === 1 && /\bAssertionError\b/.test(output)) {
      detected++;
      console.log(`FAILS AS EXPECTED ${label}`);
    } else {
      console.error(`NOT DETECTED ${label}`);
      if (run.status !== 0) console.error(output);
    }
  }
  console.log(`Detected ${detected}/${mutations.length} condition removals`);
  assert.equal(detected, mutations.length);
} else {
  const mutation = mutations[Number(process.env[mutationIndex])];
  assert.ok(mutation, "Invalid Task action mutation index");
  const { node, replacement } = mutation;
  Bun.plugin({
    name: "task-action-mutation",
    setup(build) {
      build.onLoad(
        { filter: /\/src\/generated\/domain\/Workflow\.ts$/ },
        () => ({
          contents:
            source.slice(0, node.getStart(tree)) +
            String(replacement) +
            source.slice(node.getEnd()),
          loader: "ts",
        }),
      );
    },
  });
}
