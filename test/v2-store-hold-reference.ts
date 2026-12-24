import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import ts from "typescript";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

function storeMembers(tree: ts.SourceFile, file: string) {
  if (file === "workflow-store.ts")
    return tree.statements.filter(ts.isFunctionDeclaration);
  const store = tree.statements.find(
    (node): node is ts.ClassDeclaration =>
      ts.isClassDeclaration(node) && node.name?.text === "OrchestratorStore",
  );
  assert.ok(store);
  return store.members.filter(ts.isMethodDeclaration);
}

function withLegacyBodies(path: string) {
  const file = basename(path);
  const current = readFileSync(path, "utf8");
  const fixture = readFileSync(
    join(
      import.meta.dirname,
      "fixtures/v2-store-hold-23642ab",
      file.replace(".ts", ".txt"),
    ),
    "utf8",
  );
  const currentTree = ts.createSourceFile(
    file,
    current,
    ts.ScriptTarget.Latest,
  );
  const legacyTree = ts.createSourceFile(file, fixture, ts.ScriptTarget.Latest);
  const members = storeMembers(currentTree, file);
  const replacements = storeMembers(legacyTree, file).map((method) => {
    const name = method.name?.getText(legacyTree);
    const body = members.find(
      (node) => node.name?.getText(currentTree) === name,
    )?.body;
    assert.ok(body && method.body, name);
    return {
      start: body.getStart(currentTree),
      end: body.getEnd(),
      text: method.body.getText(legacyTree),
    };
  });
  assert.ok(replacements.length, file);
  const restored = replacements
    .sort((a, b) => b.start - a.start)
    .reduce(
      (source, { start, end, text }) =>
        source.slice(0, start) + text + source.slice(end),
      current,
    );
  if (file !== "workflow-store.ts") return restored;
  // 旧遷移本体が参照する形式ガードも旧版の写しから補う。
  const patterns = readFileSync(
    join(
      import.meta.dirname,
      "fixtures/stage-records-28dae870/workflow-store.txt",
    ),
    "utf8",
  )
    .split("\n")
    .slice(0, 2);
  return patterns.join("\n") + "\n" + restored;
}

preloadStoreHoldSource(
  "store-hold-reference",
  /\/src\/local-orchestrator\/(?:workflow-)?store\.ts$/,
  withLegacyBodies,
);
