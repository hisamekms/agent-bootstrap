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

test("review.submitted accepts an optional 64-hex PR description digest", async () => {
  using fixture = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "lo-journal-pr-description-"),
  );
  const id = randomUUID();
  const journal = new IntegrationJournal(fixture.path, id);
  const review = {
    kind: "review.submitted",
    run: randomUUID(),
    digest: "a".repeat(64),
    review: "pass",
    prContentDigest: "b".repeat(64),
    at: "2026-01-01T00:00:00.000Z",
  };
  const write = (event: unknown) =>
    writeFileSync(join(fixture.path, `${id}.1.json`), JSON.stringify(event), {
      mode: 0o600,
    });
  write(review);
  assert.deepEqual(await journal.read(), [review]);
  const withDescription = { ...review, prDescriptionDigest: "c".repeat(64) };
  write(withDescription);
  assert.deepEqual(await journal.read(), [withDescription]);
  for (const prDescriptionDigest of ["c".repeat(63), "g".repeat(64), null]) {
    write({ ...review, prDescriptionDigest });
    await assert.rejects(journal.read(), /Journal could not be read/);
  }
});
