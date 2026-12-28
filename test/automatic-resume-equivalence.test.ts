import assert from "node:assert/strict";
import { test } from "node:test";
import {
  automaticResumePrefix,
  runAutomaticResumeTests,
} from "./automatic-resume-process.ts";

const auditOnly = [
  "terminal withdrawal request",
  ...[
    "hold",
    "code",
    "revision",
    "retry-time",
    "deadline",
    "evidence",
    "condition-kind",
    "attempt",
    "resume-flag",
  ].map((field) => "automatic resume parity: corrupt wait " + field),
];

test(
  "automatic TaskFlow routes match the c0ec96e host transitions and journal",
  { timeout: 160_000 },
  () => {
    const reference = runAutomaticResumeTests("reference");
    const current = runAutomaticResumeTests("current");
    assert.equal(reference.status, 0, reference.output);
    assert.equal(current.status, 0, current.output);
    assert.ok(reference.snapshots.length > 150);
    assert.equal(current.snapshots.length, reference.snapshots.length);
    const parse = (snapshot: string) =>
      JSON.parse(snapshot.slice(automaticResumePrefix.length));
    const expected = new Set(auditOnly);
    for (const [index, snapshot] of reference.snapshots.entries()) {
      const before = parse(snapshot);
      const after = parse(current.snapshots[index]!);
      assert.equal(after.label, before.label);
      if (!expected.delete(before.label)) {
        assert.deepEqual(after, before, before.label);
        continue;
      }
      assert.deepEqual(before.value.rejected, []);
      assert.equal(after.value.rejected.length, 1);
      assert.deepEqual(
        { ...after.value, rejected: [] },
        before.value,
        before.label,
      );
    }
    assert.equal(expected.size, 0);
    console.log(
      `${reference.snapshots.length - auditOnly.length} matching automatic TaskFlow snapshots, ${auditOnly.length} additional rejection audits`,
    );
  },
);
