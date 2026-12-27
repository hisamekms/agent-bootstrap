// Run with bun test/investigator-hold-mutations.ts. Each child sees one
// in-memory source replacement and must fail a test assertion on that change.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  mutationHarnessTimeoutMs,
  throwIfMutationHarnessTimedOut,
  throwIfMutationTestTimedOut,
} from "./mutation-harness-timeout.ts";
import ts from "typescript";
import { enumMatchCaseMutations } from "./enum-match-mutation-cases.ts";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

type Edit = { start: number; before: string; after: string };
type Mutation = Edit & {
  path: string;
  label: string;
  pattern: string;
  test: "model" | "wiring";
};

const workflow = "src/generated/domain/Workflow.ts";
const investigator = "src/local-orchestrator/investigator-runtime.ts";
const question = "src/local-orchestrator/executor-question.ts";
const hostCheck = "src/local-orchestrator/v2-host-check-store.ts";
const rejected = "src/local-orchestrator/task-hold-rejection.ts";
const store = "src/local-orchestrator/store.ts";
const modelTest = "test/investigator-hold-model.test.ts";
const wiringTest = "test/investigator-holds.test.ts";

function tree(path: string) {
  return ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
}

function edit(node: ts.Node, after: string): Edit {
  return { start: node.getStart(), before: node.getText(), after };
}

function findEdit(path: string, before: string, after: string): Edit {
  const source = readFileSync(path, "utf8");
  const start = source.indexOf(before);
  assert.ok(start >= 0, before);
  assert.equal(source.indexOf(before, start + 1), -1, before);
  return { start, before, after };
}

function booleanClauses(
  expression: ts.Expression,
  operator: ts.SyntaxKind.AmpersandAmpersandToken | ts.SyntaxKind.BarBarToken,
): { node: ts.Node; replacement: string; label: string }[] {
  while (ts.isParenthesizedExpression(expression))
    expression = expression.expression;
  if (
    ts.isBinaryExpression(expression) &&
    expression.operatorToken.kind === operator
  )
    return [
      ...booleanClauses(expression.left, operator),
      ...booleanClauses(expression.right, operator),
    ];
  return [
    {
      node: expression,
      label: expression.getText(),
      replacement:
        operator === ts.SyntaxKind.AmpersandAmpersandToken ? "true" : "false",
    },
  ];
}

function modelMutations() {
  const functions = new Map(
    tree(workflow)
      .statements.filter(ts.isFunctionDeclaration)
      .map((node) => [node.name?.text, node.body]),
  );
  const commands = [
    "HoldReviewConcernHandoff",
    "HoldInvestigatorLimit",
    "HoldRepeatedInvestigatorCause",
    "HoldInvestigatorConfiguration",
    "HoldInvestigatorFailure",
    "HoldInvestigatorRepairFailure",
    "HoldInvestigatorDiagnosis",
    "HoldInvestigatorReplanFailure",
    "EscalateExecutorQuestion",
    "HoldBlockedHostCheck",
    "HoldAfterRejectedCommand",
  ];
  const mutations: Mutation[] = [];
  for (const command of commands) {
    const common = {
      path: workflow,
      test: "model",
      pattern: "investigator hold model " + command,
    } as const;
    const decision = functions.get(`decide${command}TaskFlow`);
    assert.ok(decision, command);
    mutations.push({
      ...common,
      label: command,
      ...edit(
        decision,
        "{ return () => err({ type: 'Workflow.InvalidTaskTransition' }); }",
      ),
    });
    const requires = functions.get(`check${command}TaskFlowRequires`);
    assert.ok(requires, command);
    for (const condition of requires.statements.filter(ts.isIfStatement))
      mutations.push({
        ...common,
        label: command + " " + condition.thenStatement.getText(),
        ...edit(condition.expression, "false"),
      });
  }
  const sourceGuard = functions.get("investigatorHoldReplaceable")
    ?.statements[0];
  assert.ok(
    sourceGuard && ts.isReturnStatement(sourceGuard) && sourceGuard.expression,
  );
  for (const { node, replacement, label } of booleanClauses(
    sourceGuard.expression,
    ts.SyntaxKind.AmpersandAmpersandToken,
  ))
    mutations.push({
      path: workflow,
      test: "model",
      pattern: "investigator hold model HoldRepeatedInvestigatorCause",
      label: "investigator source guard " + label,
      ...edit(node, replacement),
    });
  const protectedGuard = functions.get("recoveryHoldProtected")?.statements[0];
  assert.ok(
    protectedGuard &&
      ts.isReturnStatement(protectedGuard) &&
      protectedGuard.expression,
  );
  for (const { node, replacement, label } of booleanClauses(
    protectedGuard.expression,
    ts.SyntaxKind.BarBarToken,
  ))
    mutations.push({
      path: workflow,
      test: "model",
      pattern: "investigator hold model HoldBlockedHostCheck",
      label: "protected recovery hold " + label,
      ...edit(node, replacement),
    });
  const blockedHold = functions.get("blockedHostCheckHold")?.statements[0];
  assert.ok(
    blockedHold && ts.isReturnStatement(blockedHold) && blockedHold.expression,
  );
  const cases = enumMatchCaseMutations(blockedHold.expression, () => "''");
  assert.ok(cases.length);
  for (const { node, replacement, label } of cases)
    mutations.push({
      path: workflow,
      test: "model",
      pattern: "investigator hold model HoldBlockedHostCheck",
      label: "blocked Host Check hold " + label,
      ...edit(node, replacement),
    });
  return mutations;
}

function wiringMutations() {
  const mutations: Mutation[] = [];
  const scenarios = [
    [
      investigator,
      [
        ["holdReviewConcernHandoff", "expired review"],
        [
          "holdInvestigatorFailure",
          "records scan-incomplete when records break before candidate selection",
        ],
        ["holdInvestigatorRepairFailure", "workplace restart exhausted"],
        ["holdInvestigatorLimit", "collision limit"],
        ["holdRepeatedInvestigatorCause", "repeat cause"],
        ["holdInvestigatorFailure", "diagnosis prerequisite"],
        ["holdInvestigatorRepairFailure", "diagnosis repair failed"],
        ["holdInvestigatorFailure", "diagnosis credential"],
        ["holdInvestigatorDiagnosis", "diagnosis human"],
        ["holdInvestigatorRepairFailure", "blocked repair"],
        ["holdInvestigatorConfiguration", "slot configuration"],
        ["holdInvestigatorReplanFailure", "scope replan failure"],
      ],
    ],
    [question, [["escalateExecutorQuestion", "question null"]]],
    [hostCheck, [["holdBlockedHostCheck", "host tampered from null"]]],
    [rejected, [["holdAfterRejectedCommand", "an unheld question at Check"]]],
  ] as const;
  for (const [path, cases] of scenarios) {
    const references: ts.PropertyAccessExpression[] = [];
    function visit(node: ts.Node) {
      if (
        ts.isPropertyAccessExpression(node) &&
        node.expression.getText() === "taskFlowFromAnyState"
      )
        references.push(node);
      node.forEachChild(visit);
    }
    tree(path).forEachChild(visit);
    assert.equal(references.length, cases.length, path);
    for (const [i, reference] of references.entries()) {
      const [command, scenario] = cases[i]!;
      assert.equal(reference.name.text, command);
      mutations.push({
        path,
        test: "wiring",
        pattern: scenario,
        label: scenario + " calls the wrong command",
        ...edit(
          reference.name,
          path === rejected
            ? "escalateExecutorQuestion"
            : "holdAfterRejectedCommand",
        ),
      });
    }
  }
  for (const [path, scenario, before, after] of [
    [
      investigator,
      "slot configuration audit failure false",
      "return { ...change, holdReason: change.holdReason };",
      "return { ...change, holdReason: state.holdReason };",
    ],
    [
      question,
      "question null audit failure false",
      "...change,\n    reason: change.holdReason,",
      "...change,\n    holdReason: state.holdReason,\n    reason: change.holdReason,",
    ],
    [
      hostCheck,
      "host tampered from null audit failure false",
      "...change,\n      reason: change.holdReason,",
      "...change,\n      holdReason: state.holdReason,\n      reason: change.holdReason,",
    ],
    [
      investigator,
      "saved run on credential-leak",
      `recordRejectedTaskHold(
            db,
            audit,
            current,
            error.routingRecord
              ? { actor: "host", route: "investigator-routing" }
              : undefined,
          );`,
      "void current;",
    ],
    [
      question,
      "question withdraw-pending audit failure false",
      "return fresh ? recordRejectedTaskHold(db, audit, fresh) : null;",
      "return null;",
    ],
    [
      hostCheck,
      "host tampered from withdraw-pending audit failure false",
      "return recordRejectedTaskHold(db, audit, state);",
      "return null;",
    ],
    [
      rejected,
      "only one committed hold rejection",
      ": hasRejectedTaskHold(db, taskId, revision)",
      ": false",
    ],
    [
      store,
      "only one committed hold rejection",
      "this.#pendingRejectedHolds?.push(id);",
      "void id;",
    ],
    [
      investigator,
      "only one committed hold rejection",
      'AND NOT ${v2HoldCommandRejected("s.task_id", "s.revision")}',
      "AND 1",
    ],
    [
      investigator,
      "only one committed hold rejection",
      'AND NOT ${v2HoldCommandRejected("a.subject_id", "json_extract(a.data, \'$.revision\')")}',
      "AND 1",
    ],
    [
      investigator,
      "a stale candidate does not apply a failed result",
      '          if (current?.revision !== state.revision) return null;\n          conductorResult(store, "failed");',
      '          conductorResult(store, "failed");\n          if (current?.revision !== state.revision) return null;',
    ],
    [
      investigator,
      "an Investigator selected before a hold rejection",
      "hasRejectedTaskHold(db, current.taskId, current.revision)",
      "false",
    ],
  ]) {
    assert.ok(path && scenario && before && after);
    mutations.push({
      path,
      test: "wiring",
      pattern: scenario,
      label: scenario + " ignores the command result or rejection",
      ...findEdit(path, before, after),
    });
  }
  return mutations;
}

function run(mutation?: Mutation, selection?: Mutation["test"]) {
  const file =
    (mutation?.test ?? selection) === "model" ? modelTest : wiringTest;
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(mutation
        ? [
            "--preload",
            "./test/investigator-hold-mutations.ts",
            "--test-name-pattern",
            mutation.pattern,
          ]
        : []),
      file,
    ],
    {
      cwd: import.meta.dirname + "/..",
      env: {
        ...process.env,
        AB_INVESTIGATOR_HOLD_MUTATION: mutation
          ? JSON.stringify(mutation)
          : undefined,
      },
      encoding: "utf8",
      timeout: mutationHarnessTimeoutMs,
      killSignal: "SIGKILL",
    },
  );
  throwIfMutationHarnessTimedOut(
    result,
    mutation
      ? `investigator-hold mutation ${mutation.label}`
      : `investigator-hold baseline ${selection ?? "default"}`,
  );
  throwIfMutationTestTimedOut(
    result,
    mutation
      ? `investigator-hold mutation ${mutation.label}`
      : `investigator-hold baseline ${selection ?? "default"}`,
  );
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

const configured = process.env.AB_INVESTIGATOR_HOLD_MUTATION;
if (configured) {
  const mutation: Mutation = JSON.parse(configured);
  preloadStoreHoldSource(
    "investigator-hold-mutation",
    new RegExp("/" + mutation.path.replaceAll(".", "\\.") + "$"),
    (path) => {
      const source = readFileSync(path, "utf8");
      const end = mutation.start + mutation.before.length;
      assert.equal(
        source.slice(mutation.start, end),
        mutation.before,
        mutation.label,
      );
      return (
        source.slice(0, mutation.start) + mutation.after + source.slice(end)
      );
    },
  );
} else {
  for (const selection of ["model", "wiring"] as const) {
    const baseline = run(undefined, selection);
    assert.equal(baseline.status, 0, baseline.output);
  }
  for (const mutations of [modelMutations(), wiringMutations()]) {
    for (const mutation of mutations) {
      const { status, output } = run(mutation);
      assert.equal(status, 1, mutation.label + "\n" + output);
      assert.match(output, /AssertionError:/, mutation.label + "\n" + output);
    }
    console.log(
      `${mutations[0]!.test}: ${mutations.length}/${mutations.length} mutations detected`,
    );
  }
}
