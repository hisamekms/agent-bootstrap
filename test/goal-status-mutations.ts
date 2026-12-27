// 手動実行: bun run test/goal-status-mutations.ts
// 各変異は別プロセスに読み込ませる。モデルや生成物は書き換えない。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  mutationHarnessTimeoutMs,
  throwIfMutationHarnessTimedOut,
  throwIfMutationTestTimedOut,
} from "./mutation-harness-timeout.ts";
import ts from "typescript";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

const model = "src/generated/domain/Workflow.ts";
const store = "src/local-orchestrator/store.ts";
const workflow = "src/local-orchestrator/workflow-store.ts";
const runner = "src/local-orchestrator/runner.ts";
const runnerTest = "test/local-orchestrator-runner.test.ts";
const refusedRunTest =
  "drain fails refused Planner and approval executions and runs the next job with VM slot ";
const tree = ts.createSourceFile(
  model,
  readFileSync(model, "utf8"),
  ts.ScriptTarget.Latest,
);

type TestTarget = { file: string; name: string };
type Mutation = {
  label: string;
  path: string;
  before: string;
  after: string;
  target?: TestTarget;
};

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
  assert.ok(guard, `${fn} ${rule}`);
  return { label: rule, path: model, before: guard.getText(tree), after: "" };
}

const invariants = [removeGuard("checkGoalStatusRecord", "knownGoalStatus")];
const requires = [
  removeGuard("checkCompleteGoalLifecycleRequires", "notDiscarding"),
  removeGuard("checkReopenGoalLifecycleRequires", "afterMerge"),
  removeGuard("checkCancelGoalLifecycleRequires", "discardAuthorized"),
  removeGuard("checkCancelGoalLifecycleRequires", "discardIdle"),
];
const terminalCheckCleanup =
  'for (const { id: runId } of runningTerminalTaskChecks(db, goalId))\n    finishCheckRun(db, audit, { runId, status: "interrupted" });';
const discardStatusGuard =
  "const goal = readGoalStatus(db, goalId);\n  if (goal && !validateStoredGoalStatus(db, audit, goalId, goal.status)) return;";
const wiring: Mutation[] = [
  {
    label: "初期状態を誤って保存する",
    path: store,
    before: "initialStoredGoalStatus(),",
    after: '"done",',
  },
  {
    label: "完了結果を保存しない",
    path: store,
    before: "storedGoalStatus(completed.value.Done.aggregate.state)",
    after: '"active"',
  },
  {
    label: "再開結果を保存しない",
    path: store,
    before: "storedGoalStatus(reopened.value.Active.aggregate.state)",
    after: '"done"',
  },
  {
    label: "破棄確定の結果を保存しない",
    path: workflow,
    before: "storedGoalStatus(cancelled.value.Cancelled.aggregate.state)",
    after: '"active"',
  },
  {
    label: "破棄要求で Goal の状態を照合しない",
    path: store,
    before: "!goalAllowsDiscardRequest(modelGoalStatus(status), authorized)",
    after: "false",
  },
  {
    label: "v1 Task の候補選択で Goal の状態を照合しない",
    path: store,
    before:
      "goalIsActive(goal.status) &&\n      goalWorkflow(this.#db, task.goalId)",
    after: "goalWorkflow(this.#db, task.goalId)",
  },
  {
    label: "v2 Task の候補選択で Goal の状態を照合しない",
    path: workflow,
    before:
      "WHERE ${activeGoalStatusSql(\"g.status\")} AND t.status = 'registered'",
    after: "WHERE t.status = 'registered'",
  },
  {
    label: "実行作成でモデルの判定を使わない",
    path: store,
    before: "!goalAllowsExecutionCreation(modelGoalStatus(status))",
    after: "false",
  },
  {
    label: "起動時に不正な Goal を拒否しない",
    path: store,
    before: "goal.status,\n        )\n      ) {\n        // Commit the failure",
    after:
      "goal.status,\n        ) && false\n      ) {\n        // Commit the failure",
  },
  {
    label: "起動拒否を失敗で終えない",
    path: store,
    before:
      "UPDATE executions SET status = 'failed', result_json = ?, finished_at = ? WHERE id = ?",
    after:
      "UPDATE executions SET status = 'queued', result_json = ?, finished_at = ? WHERE id = ?",
    target: {
      file: runnerTest,
      name: `${refusedRunTest}(available|ConfigError)`,
    },
  },
  {
    label: "不正な Goal に Conductor の予約を作る",
    path: store,
    before:
      "if (goal && !validateStoredGoalStatus(db, audit, goal.id, goal.status))\n        return;\n      if (\n        conductorReserved",
    after: "if (\n        conductorReserved",
  },
  {
    label: "不正な Goal の予約済みターンに実行を許可する",
    path: store,
    before: "return goalStatusRejected;",
    after: "void 0;",
  },
  {
    label: "v2 開始の拒否を監査しない",
    path: workflow,
    before:
      "if (goal && !validateStoredGoalStatus(db, audit, task.goalId, goal.status))\n    return false;",
    after: "",
  },
  {
    label: "状態が不正な Goal の破棄確定を監査しない",
    path: workflow,
    before: discardStatusGuard,
    after: "const goal = readGoalStatus(db, goalId);",
  },
  {
    label: "不正な Goal の終端 Task の Check を後処理しない",
    path: workflow,
    before: `${terminalCheckCleanup}\n  ${discardStatusGuard}`,
    after: `${discardStatusGuard}\n  ${terminalCheckCleanup}`,
  },
  {
    label: "未選択の不正な Goal を監査しない",
    path: store,
    before: "const invalid = this.workflowRead(invalidGoalStatuses);",
    after: "const invalid = [];",
  },
  {
    label: "Conductor の tick で不正な Goal を走査しない",
    path: "src/local-orchestrator/conductor-runtime.ts",
    before: "store.auditInvalidGoalStatuses();",
    after: "",
    target: {
      file: "test/conductor-runtime.test.ts",
      name: "Conductor tick audits a Goal excluded from scheduling by its invalid status",
    },
  },
  {
    label: "旧形式の drain で不正な Goal を走査しない",
    path: runner,
    before: "if (legacy) this.#deps.store.auditInvalidGoalStatuses();",
    after: "",
    target: {
      file: runnerTest,
      name: "legacy drain audits a Goal excluded from scheduling by its invalid status",
    },
  },
  {
    label: "runner が起動拒否を投げ直す",
    path: runner,
    before: 'error.code === "goal-inactive"\n      )\n        return;',
    after: 'error.code === "goal-inactive"\n      )\n        throw error;',
    target: {
      file: runnerTest,
      name: `${refusedRunTest}available`,
    },
  },
  {
    label: "VM 枠の設定エラー経路で起動拒否を投げ直す",
    path: runner,
    before:
      'startError.code === "goal-inactive"\n              )\n                continue;',
    after:
      'startError.code === "goal-inactive"\n              )\n                throw startError;',
    target: {
      file: runnerTest,
      name: `${refusedRunTest}ConfigError`,
    },
  },
  {
    label: "状態の拒否を Workplace に表示しない",
    path: store,
    before:
      "WHERE e.kind = '${goalStatusRejected}' AND e.subject_kind = 'goal'",
    after: "WHERE 0",
  },
  {
    label: "不正な状態の Goal を一覧に含める",
    path: store,
    before: 'WHERE ${knownGoalStatusSql("goals.status")}',
    after: "WHERE 1",
  },
];
const mutations: Mutation[] = [...invariants, ...requires, ...wiring];

function run(index?: number, target?: TestTarget) {
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(index === undefined
        ? []
        : ["--preload", "./test/goal-status-mutations.ts"]),
      ...(target ? ["--test-name-pattern", target.name] : []),
      target?.file ?? "test/goal-status.test.ts",
    ],
    {
      env: { ...process.env, AB_GOAL_STATUS_MUTATION: index?.toString() },
      encoding: "utf8",
      timeout: mutationHarnessTimeoutMs,
      killSignal: "SIGKILL",
    },
  );
  throwIfMutationHarnessTimedOut(
    result,
    `${index === undefined ? "goal-status baseline" : `goal-status mutation ${mutations[index]!.label}`}${target ? ` (${target.name})` : ""}`,
  );
  throwIfMutationTestTimedOut(
    result,
    `${index === undefined ? "goal-status baseline" : `goal-status mutation ${mutations[index]!.label}`}${target ? ` (${target.name})` : ""}`,
  );
  assert.ifError(result.error);
  return result;
}

if (import.meta.main) {
  const baseline = run();
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  let detected = 0;
  for (const [index, mutation] of mutations.entries()) {
    if (mutation.target) {
      const baseline = run(undefined, mutation.target);
      assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
    }
    const result = run(index, mutation.target);
    const failed = /^\(fail\) (?!<unknown>)([^\n]+)/m.exec(result.stderr)?.[1];
    if (
      result.status === 1 &&
      failed &&
      !result.stderr.includes("Unhandled error between tests")
    ) {
      detected++;
      console.log(`検出 ${mutation.label} — ${failed}`);
    } else {
      console.error(
        `未検出 ${mutation.label}\n${result.stdout}${result.stderr}`,
      );
    }
  }
  console.log(
    `${detected}/${mutations.length}（invariant ${invariants.length}、requires ${requires.length}、配線 ${wiring.length}）`,
  );
  assert.equal(detected, mutations.length);
} else {
  const mutation = mutations[Number(process.env.AB_GOAL_STATUS_MUTATION)];
  assert.ok(mutation);
  preloadStoreHoldSource(
    "goal-status-mutation",
    new RegExp("/" + mutation.path.replace(".", "\\.") + "$"),
    (path) => {
      const source = readFileSync(path, "utf8");
      const first = source.indexOf(mutation.before);
      assert.ok(first >= 0, mutation.label);
      assert.equal(
        source.indexOf(mutation.before, first + mutation.before.length),
        -1,
        mutation.label,
      );
      return source.replace(mutation.before, mutation.after);
    },
  );
}
