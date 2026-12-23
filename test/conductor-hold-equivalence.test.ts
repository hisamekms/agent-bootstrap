import assert from "node:assert/strict";
import { test } from "node:test";
import {
  recoveryHoldCases,
  runConductorHoldTests,
  snapshotPrefix,
} from "./conductor-hold-process.ts";

test(
  "Conductor hold commands preserve the frozen scheduler writes",
  { timeout: 65_000 },
  () => {
    const legacy = runConductorHoldTests({
      preload: "./test/conductor-hold-reference.ts",
      snapshots: true,
    });

    const current = runConductorHoldTests({ snapshots: true });
    assert.equal(legacy.status, 0, legacy.output);
    assert.equal(current.status, 0, current.output);
    assert.ok(legacy.snapshots.length > 0);
    assert.equal(current.snapshots.length, legacy.snapshots.length);
    console.log(
      `${current.snapshots.length} matching Conductor hold snapshots`,
    );
    for (const [index, row] of current.snapshots.entries()) {
      const actual = JSON.parse(row.slice(snapshotPrefix.length));
      const before = JSON.parse(
        legacy.snapshots[index]!.slice(snapshotPrefix.length),
      );
      assert.deepEqual(actual, before, actual.label);
    }
  },
);

test(
  "Conductor rejects inconsistent holds atomically where the frozen implementation overwrote them",
  { timeout: 65_000 },
  () => {
    for (const preload of [
      "./test/conductor-hold-reference.ts",
      "./test/conductor-hold-rejection-preload.ts",
    ]) {
      const result = runConductorHoldTests({
        file: recoveryHoldCases,
        pattern: "conductor hold rejection",
        preload,
      });
      assert.equal(result.status, 0, result.output);
    }
  },
);

test(
  "Conductor isolates terminal waits and restores rejected probe holds",
  { timeout: 65_000 },
  () => {
    for (const preload of ["./test/conductor-hold-reference.ts", undefined]) {
      const result = runConductorHoldTests({
        pattern: "conductor hold (terminal wait difference|probe difference)",
        ...(preload && { preload }),
      });
      assert.equal(result.status, 0, result.output);
    }
  },
);
