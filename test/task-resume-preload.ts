import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { preloadTaskResumeMutation } from "./task-resume-mutations.ts";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

function storeMethods(source: string) {
  const tree = ts.createSourceFile(
    "store.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const store = tree.statements.find(
    (node): node is ts.ClassDeclaration =>
      ts.isClassDeclaration(node) && node.name?.text === "OrchestratorStore",
  );
  assert.ok(store);
  return store.members.filter(ts.isMethodDeclaration);
}

function withLegacyMethods(path: string) {
  const current = readFileSync(path, "utf8");
  const fixture = readFileSync(
    new URL("./fixtures/task-resume-69e938a/store.txt", import.meta.url),
    "utf8",
  );
  const methods = storeMethods(current);
  return storeMethods(fixture)
    .map((legacy) => {
      const method = methods.find(
        (candidate) => candidate.name.getText() === legacy.name.getText(),
      );
      assert.ok(method, legacy.name.getText());
      return {
        start: method.getStart(),
        end: method.end,
        text: legacy.getText(),
      };
    })
    .sort((a, b) => b.start - a.start)
    .reduce(
      (source, { start, end, text }) =>
        source.slice(0, start) + text + source.slice(end),
      current,
    );
}

const selection = process.env.AB_TASK_RESUME_PRELOAD;
if (selection === "reference") {
  preloadStoreHoldSource(
    "task-resume-reference",
    /\/src\/local-orchestrator\/store\.ts$/,
    withLegacyMethods,
  );
} else if (selection) {
  preloadTaskResumeMutation(selection);
}
