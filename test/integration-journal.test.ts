import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { IntegrationJournal } from "../src/integration-journal.ts";

test("candidate.failed keeps an optional, well-formed runtimeCode", async () => {
  using fixture = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "lo-journal-candidate-failed-"),
  );
  const id = randomUUID();
  const journal = new IntegrationJournal(fixture.path, id);
  const requested = {
    kind: "requested",
    target: "a".repeat(64),
    base: "b".repeat(40),
    at: "2026-01-01T00:00:00.000Z",
  };
  const write = (index: number, event: unknown) =>
    writeFileSync(
      join(fixture.path, `${id}.${index}.json`),
      JSON.stringify(event),
      {
        mode: 0o600,
      },
    );
  write(1, requested);
  const failed = {
    kind: "candidate.failed",
    cleanup: "complete",
    at: "2026-01-01T00:00:01.000Z",
  };
  write(2, failed);
  assert.deepEqual(await journal.read(), [requested, failed]);
  const withCode = { ...failed, runtimeCode: "output-limit" };
  write(2, withCode);
  assert.deepEqual(await journal.read(), [requested, withCode]);
  for (const runtimeCode of ["Output-Limit", "", 3, "x".repeat(49)]) {
    write(2, { ...failed, runtimeCode });
    await assert.rejects(journal.read());
  }
});
