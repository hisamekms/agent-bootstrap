// リポジトリのルートで bun test/v2-task-action-mutations.ts を実行する。
// 条件を 1 つだけ外した Workflow を各テストプロセスへメモリ上で読み込む。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  mutationHarnessTimeoutMs,
  throwIfMutationHarnessTimedOut,
  throwIfMutationTestTimedOut,
} from "./mutation-harness-timeout.ts";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  enumMatchCaseMutations,
  generatedMatchBody,
  withoutParens,
} from "./enum-match-mutation-cases.ts";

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
const tree = ts.createSourceFile(
  workflow,
  source,
  ts.ScriptTarget.Latest,
  true,
);

function logicalExpression(node: ts.Expression) {
  if (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  )
    return node;
}

function matchArmWithFalseFallback(node: ts.Expression) {
  const statement = generatedMatchBody(node);
  if (!statement || !ts.isReturnStatement(statement) || !statement.expression)
    return;
  const arm = withoutParens(statement.expression);
  if (!ts.isConditionalExpression(arm)) return;
  let fallback = withoutParens(arm.whenFalse);
  while (ts.isConditionalExpression(fallback)) {
    if (withoutParens(fallback.whenTrue).kind !== ts.SyntaxKind.FalseKeyword)
      return;
    fallback = withoutParens(fallback.whenFalse);
  }
  if (
    ts.isCallExpression(fallback) &&
    fallback.expression.getText(tree) === "$unexpectedMatch"
  )
    return arm.whenTrue;
}

type Condition = {
  node: ts.Node;
  replacement: boolean | string;
  label?: string;
};

function* conditions(
  expression: ts.Expression,
  replacement = true,
): Generator<Condition> {
  const node = withoutParens(expression);
  const cases = enumMatchCaseMutations(node);
  if (cases.length) {
    for (const {
      node: block,
      label,
      result,
      replaceResult,
      replacement,
    } of cases) {
      yield { node: block, label, replacement };
      if (!logicalExpression(withoutParens(result))) continue;
      for (const clause of conditions(result)) {
        const before = source.slice(
          result.getStart(tree),
          clause.node.getStart(tree),
        );
        const after = source.slice(clause.node.getEnd(), result.getEnd());
        // 旧式では外側の論理演算子が置換の真偽を決めていた。
        // match の枝に移した条件は両方の真偽値で検査する。
        const values =
          typeof clause.replacement === "boolean"
            ? [clause.replacement, !clause.replacement]
            : [clause.replacement];
        for (const value of values)
          yield {
            node: block,
            label: `${label}: ${clause.label ?? clause.node.getText(tree)} → ${value}`,
            replacement: replaceResult(before + String(value) + after),
          };
      }
    }
    return;
  }
  // 旧版では Held の判定を外すと false に落ちた。新版でも同じ変異を
  // 作るため、Held の結果だけを false にして未知タグの例外を残す。
  const matchArm = matchArmWithFalseFallback(node);
  if (matchArm) {
    yield { node: matchArm, replacement: false };
    return;
  }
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
  })
  // taskActionReviewReady は taskActionAllowed からだけ呼ばれ、そこで先に
  // validTaskActionState が stage Unknown を退けるため、この case の除去は等価になる。
  .filter(
    ({ name, label }) =>
      !(name === "taskActionReviewReady" && label === "case 'Unknown'"),
  );
assert.ok(mutations.length > 0, "No Task action conditions found");
assert.ok(
  mutations.some(({ label }) => label?.startsWith("case '")),
  "No Task action enum case mutations found",
);

const mutationIndex = "AB_TASK_ACTION_MUTATION_INDEX";
const tests = [
  "test/local-orchestrator-v2-task-action-rules.test.ts",
  "test/task-resume-model.test.ts",
];

function runTests(args: string[], label: string) {
  const result = spawnSync(process.execPath, ["test", ...args, ...tests], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    timeout: mutationHarnessTimeoutMs,
    killSignal: "SIGKILL",
  });
  throwIfMutationHarnessTimedOut(result, label);
  throwIfMutationTestTimedOut(result, label);
  if (result.error) throw result.error;
  return result;
}

if (import.meta.main) {
  const baseline = runTests([], "v2-task-action baseline");
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);

  let detected = 0;
  for (const [
    index,
    { node, replacement, name, label: caseLabel },
  ] of mutations.entries()) {
    process.env[mutationIndex] = String(index);
    const label = `${name}: ${caseLabel ?? `${node.getText(tree)} → ${replacement}`}`;
    const run = runTests(
      ["--bail=1", "--preload", import.meta.filename],
      `v2-task-action mutation ${label}`,
    );
    const output = run.stdout + run.stderr;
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
