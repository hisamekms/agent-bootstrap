import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { exposeRecoveryHoldMethods } from "./conductor-hold-process.ts";
import { preloadStoreHoldSource as preloadSource } from "./v2-store-hold-process.ts";

const fixture = (name: string) =>
  readFileSync(
    import.meta.dirname + "/fixtures/conductor-hold-139c2f0/" + name + ".txt",
    "utf8",
  );

function conductorMethods(source: string) {
  const tree = ts.createSourceFile(
    "conductor-runtime.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const conductor = tree.statements.find(
    (node): node is ts.ClassDeclaration =>
      ts.isClassDeclaration(node) && node.name?.text === "Conductor",
  );
  assert.ok(conductor);
  return conductor.members.filter(ts.isMethodDeclaration);
}

function restoreReference(path: string) {
  const source = readFileSync(path, "utf8");
  const current = conductorMethods(source);
  const methods = conductorMethods(fixture("methods")).map((legacy) => {
    const name = legacy.name.getText();
    const method = current.find((member) => member.name.getText() === name);
    assert.ok(method, name);
    return {
      start: method.getStart(),
      end: method.end,
      text: legacy.getText(),
    };
  });
  const blocks = [
    {
      name: "../automatic-resume-c0ec96e/probe-start",
      start: "          const journalAttempt = automaticRetryAttempt(",
      end: "\n        }, turn.execution);",
    },
    {
      name: "wait",
      start:
        "      if (this.#taskBusy(state.taskId)) continue;\n      const now = this.#now();",
      end: "    }\n    const outage = observation?.outage;",
    },
    {
      name: "configuration",
      start:
        "          const change = requireTaskHold(state, (flow) =>\n            resolutionPin",
      end: "        });\n        return;\n      }\n      if (resolutionPin && error",
    },
    {
      name: "flaky-retry",
      start:
        "                if (!result.ok) {\n                  const code = taskBudgetHold();",
      end: "              const rerun =",
    },
  ].map(({ name, start, end }) => {
    const first = source.indexOf(start);
    const last = source.indexOf(end, first);
    assert.ok(first >= 0 && last > first, name);
    assert.equal(source.indexOf(start, first + start.length), -1, name);
    return {
      start: first,
      end: last,
      text:
        fixture(name) +
        (name === "wait" ? "      if (changed) return true;\n" : ""),
    };
  });
  return [...methods, ...blocks]
    .sort((left, right) => right.start - left.start)
    .reduce(
      (contents, { start, end, text }) =>
        contents.slice(0, start) + text + contents.slice(end),
      source,
    );
}

preloadSource(
  "conductor-hold-reference",
  /\/src\/local-orchestrator\/conductor-runtime\.ts$/,
  (path) => exposeRecoveryHoldMethods(restoreReference(path)),
);
process.env.AB_CONDUCTOR_HOLD_REFERENCE = "1";
