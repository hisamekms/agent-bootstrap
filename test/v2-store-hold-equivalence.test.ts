import assert from "node:assert/strict";
import { test } from "node:test";
import type { V2Task } from "../src/local-orchestrator/workflow-store.ts";
import { runStoreHoldTests, snapshotPrefix } from "./v2-store-hold-process.ts";

type Snapshot = {
  label: string;
  before: V2Task;
  task: V2Task;
  events: { kind: string }[];
};

// 意図した差。2026-12-22 の決定に従い、不整合な呼び出しでも境界の保留を維持する。
const intentionalDifferences = [
  {
    input: {
      label: "unavailable approval inputs on a held task",
      stage: "merge-queue",
      holdReason: "credential-leak",
    },
    legacy: {
      stage: "merge-queue",
      holdReason: "approval-inputs-unavailable",
      revisionDelta: 1,
      journalKinds: ["task.stage-changed"],
    },
    current: {
      stage: "merge-queue",
      holdReason: "credential-leak",
      revisionDelta: 0,
      journalKinds: [],
    },
  },
] as const;

function snapshots(selection?: "reference"): Snapshot[] {
  const { status, stdout, output } = runStoreHoldTests(selection, true);
  assert.equal(status, 0, output);
  const rows = stdout
    .split("\n")
    .filter((line) => line.startsWith(snapshotPrefix))
    .map((line) => JSON.parse(line.slice(snapshotPrefix.length)) as Snapshot);
  assert.ok(rows.length > 0, output);
  return rows;
}

test(
  "store hold commands match the frozen DB and journal behavior",
  { timeout: 65_000 },
  () => {
    const legacy = snapshots("reference");
    const current = snapshots();
    assert.equal(current.length, legacy.length);

    const seen = new Set<string>();
    for (const [index, actual] of current.entries()) {
      const old = legacy[index]!;
      assert.equal(actual.label, old.label);
      const difference = intentionalDifferences.find(
        ({ input }) => input.label === actual.label,
      );
      if (!difference) {
        assert.deepEqual(actual, old, `snapshot ${index + 1}: ${actual.label}`);
        continue;
      }
      assert.ok(!seen.has(actual.label), actual.label);
      seen.add(actual.label);
      assert.deepEqual(actual.before, old.before);
      assert.partialDeepStrictEqual(actual.before, {
        stage: difference.input.stage,
        holdReason: difference.input.holdReason,
      });
      for (const [snapshot, expected] of [
        [old, difference.legacy],
        [actual, difference.current],
      ] as const) {
        assert.deepEqual(snapshot.task, {
          ...snapshot.before,
          stage: expected.stage,
          holdReason: expected.holdReason,
          revision: snapshot.before.revision + expected.revisionDelta,
        });
        assert.deepEqual(
          snapshot.events.map(({ kind }) => kind),
          expected.journalKinds,
        );
      }
      // この差で段階が進んだり、先にあった保留が外れたりしない。
      assert.equal(actual.task.stage, actual.before.stage);
      assert.equal(actual.task.holdReason, actual.before.holdReason);
    }
    assert.equal(seen.size, intentionalDifferences.length);
  },
);
