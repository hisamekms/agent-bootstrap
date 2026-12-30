import assert from "node:assert/strict";
import { test } from "node:test";
import {
  resumeSnapshotPrefix,
  runTaskResumeTests,
} from "./task-resume-process.ts";

test(
  "operator and Planner resume preserve the 69e938a Task transitions and audit order",
  { timeout: 125_000 },
  () => {
    const before = runTaskResumeTests("reference");
    const after = runTaskResumeTests();
    assert.equal(before.status, 0, before.output);
    assert.equal(after.status, 0, after.output);
    assert.ok(before.snapshots.length > 200);

    const differences = before.snapshots.flatMap((line, index) => {
      const other = after.snapshots[index];
      if (line === other) return [];
      assert.ok(other);
      const old = JSON.parse(line.slice(resumeSnapshotPrefix.length));
      const next = JSON.parse(other.slice(resumeSnapshotPrefix.length));
      assert.equal(old.label, next.label);
      return [old.label];
    });
    assert.equal(after.snapshots.length, before.snapshots.length);
    // 保存データの不整合を止める差だけを許容する。Task の状態と監査は
    // 個々のケースで旧実装と新実装の両方について検証する。
    assert.deepEqual(differences, [
      "resume matrix: plan / check-approval-required",
      "resume matrix: implement / check-approval-required",
      "resume matrix: ai-review / check-approval-required",
      "resume matrix: human-review / check-approval-required",
      "resume matrix: merge-queue / check-approval-required",
      "corrupt: automatic restart with credential-leak",
      "corrupt: Planner scope replacement from Check",
    ]);
    console.log(
      `${after.snapshots.length - differences.length} matching Task resume snapshots, ${differences.length} corrupt inputs fenced`,
    );
  },
);
