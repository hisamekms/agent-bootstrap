import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const prefix = "INVESTIGATOR_HOLD ";

function run(legacy: boolean, pattern: string) {
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(legacy ? ["--preload", "./test/investigator-hold-reference.ts"] : []),
      "--test-name-pattern",
      pattern,
      "test/investigator-holds.test.ts",
    ],
    {
      cwd: import.meta.dirname + "/..",
      env: {
        ...process.env,
        AB_INVESTIGATOR_HOLD_LEGACY: legacy ? "1" : undefined,
        AB_INVESTIGATOR_HOLD_SNAPSHOTS: "1",
      },
      encoding: "utf8",
      timeout: 25_000,
    },
  );
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout
    .split("\n")
    .filter((line) => line.startsWith(prefix))
    .map((line) => JSON.parse(line.slice(prefix.length)));
}

test(
  "Investigator, Executor question and host check holds match 3d5d8ca for consistent inputs",
  { timeout: 50_000 },
  () => {
    const pattern = "investigator hold parity";
    const before = run(true, pattern);
    const after = run(false, pattern);
    assert.ok(before.length > 0);
    assert.equal(after.length, before.length);
    for (const [i, row] of after.entries())
      assert.deepEqual(row, before[i], row.label);
    console.log(`${after.length} matching Task and audit snapshots`);
  },
);

test(
  "Saved holds rejected by TaskFlow have explicit assertions for both implementations",
  { timeout: 50_000 },
  () => {
    const pattern = "investigator hold corrupt:";
    run(true, pattern);
    run(false, pattern);
  },
);
