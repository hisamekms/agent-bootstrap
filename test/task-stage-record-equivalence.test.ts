import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("stage records have zero differences from origin/main 28dae870", () => {
  function run(reference: boolean) {
    const result = spawnSync(
      process.execPath,
      [
        "test",
        ...(reference
          ? ["--preload", "./test/task-stage-record-reference.ts"]
          : []),
        "--test-name-pattern",
        "stage record (writes|limits|containment)|outage probe checks the question at its journal attempt|pending Executor question leaves the outage probe|stall monitor reevaluates an outage when the only retry|stall monitor uses the journal limit",
        "test/task-stage-records.test.ts",
        "test/conductor-runtime.test.ts",
      ],
      {
        cwd: import.meta.dirname + "/..",
        env: {
          ...process.env,
          AB_STAGE_RECORD_SNAPSHOTS: "1",
          AB_STAGE_RECORD_REFERENCE: reference ? "1" : undefined,
        },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const passed = /^\s*(\d+) pass$/m.exec(result.stderr);
    assert.equal(Number(passed?.[1]), 9, result.stderr);
    return result.stdout
      .split("\n")
      .filter((line) => line.startsWith("STAGE_RECORD "))
      .map((line) => JSON.parse(line.slice("STAGE_RECORD ".length)));
  }

  const malformed = ({ label }: { label: string }) =>
    label.startsWith("corrupt/");
  const legacy = run(true);
  const migrated = run(false);
  const previous = legacy.filter((entry) => !malformed(entry));
  const current = migrated.filter((entry) => !malformed(entry));
  assert.ok(previous.length > 400);
  assert.equal(current.length, previous.length);
  for (const [index, snapshot] of previous.entries())
    assert.deepEqual(current[index], snapshot, snapshot.label);
  const oldCorrupt = legacy.filter(malformed);
  const newCorrupt = migrated.filter(malformed);
  assert.deepEqual(
    newCorrupt.map(({ label }) => label),
    ["corrupt/replace", "corrupt/inherit", "corrupt/stale"],
  );
  assert.deepEqual(
    oldCorrupt.map(({ label }) => label),
    newCorrupt.map(({ label }) => label),
  );
  for (const [index, { value }] of newCorrupt.entries()) {
    assert.notDeepEqual(value, oldCorrupt[index]!.value);
    assert.deepEqual(value, {
      applied: false,
      events: ["task.hold-command-rejected"],
    });
  }
  console.log(
    `${current.length} stage record snapshots, 0 differences; ${newCorrupt.length} malformed rows contained`,
  );
});
