import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import ts from "typescript";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

function bodies(tree: ts.SourceFile) {
  const store = tree.statements.find(
    (node): node is ts.ClassDeclaration =>
      ts.isClassDeclaration(node) && node.name?.text === "OrchestratorStore",
  );
  const declarations = store
    ? store.members.filter(ts.isMethodDeclaration)
    : tree.statements.filter(ts.isFunctionDeclaration);
  return new Map(
    declarations.flatMap(({ name, body }) =>
      name && body ? [[name.getText(tree), body] as const] : [],
    ),
  );
}

preloadStoreHoldSource(
  "goal-status-reference",
  /\/src\/(?:local-orchestrator\/(?:workflow-)?store|generated\/domain\/Workflow)\.ts$/,
  (path) => {
    const file = basename(path);
    const parse = (source: string) =>
      bodies(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
    const source = readFileSync(path, "utf8");
    const current = parse(source);
    const fixture = parse(
      readFileSync(
        join(
          import.meta.dirname,
          "fixtures/goal-status-4c27986b",
          file.replace(".ts", ".txt"),
        ),
        "utf8",
      ),
    );
    return [...fixture]
      .map(([name, legacy]) => {
        const body = current.get(name);
        assert.ok(body, name);
        return {
          start: body.getStart(),
          end: body.getEnd(),
          text: legacy.getText(),
        };
      })
      .sort((a, b) => b.start - a.start)
      .reduce(
        (result, { start, end, text }) =>
          result.slice(0, start) + text + result.slice(end),
        source,
      );
  },
);
