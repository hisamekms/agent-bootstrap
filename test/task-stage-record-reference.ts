import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

// origin/main 28dae8707bc15be8d8ecb18590a7c0c109b23ae5 の写し。
const fixture = (name: string) =>
  readFileSync(
    new URL(`./fixtures/stage-records-28dae870/${name}.txt`, import.meta.url),
    "utf8",
  );

const replaceLine = (source: string, line: string) => {
  const head = line.slice(0, line.indexOf(" = ")).split(":")[0]!;
  const start = source.match(new RegExp(`^${head}\\s*=`, "m"))?.index;
  assert.ok(start !== undefined, head);
  return (
    source.slice(0, start) + line + source.slice(source.indexOf(";", start) + 1)
  );
};

preloadStoreHoldSource(
  "stage-record-reference",
  /\/src\/(?:integration-journal|local-orchestrator\/(?:workflow-store|stop-reasons|host-outage-probe|stall-detection))\.ts$/,
  (path) => {
    const source = readFileSync(path, "utf8");
    const name = basename(path, ".ts");
    if (name === "workflow-store") {
      const functionStart = "export function transitionV2Task(";
      const original = fixture(name);
      let head = source.slice(0, source.indexOf(functionStart));
      const [branch, hold, terminal, ...limits] = original
        .slice(0, original.indexOf(functionStart))
        .trim()
        .split("\n");
      const terminalImport =
        'import { terminalStageList, terminalStages } from "./terminal-stages.ts";';
      assert.equal(head.split(terminalImport).length - 1, 1);
      head = head.replace(
        terminalImport,
        `import { terminalStageList } from "./terminal-stages.ts";\n${terminal}`,
      );
      for (const line of limits) head = replaceLine(head, line);
      return (
        head +
        branch +
        "\n" +
        hold +
        "\n" +
        original.slice(original.indexOf(functionStart))
      );
    }
    if (name === "integration-journal" || name === "stop-reasons") {
      const line = fixture("limits").trim().split("\n")[
        name === "integration-journal" ? 0 : 1
      ]!;
      return replaceLine(source, line);
    }
    const retry =
      /automaticRetryAttempt\(\s*safeTime\(wait\.retryFields\?\.journalAttempt\),\s*state\.journalAttempt,\s*true,?\s*\)/g;
    assert.equal([...source.matchAll(retry)].length, 1, name);
    return source.replace(retry, `(${fixture(name).trim()})`);
  },
);
