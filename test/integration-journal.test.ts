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

test("review.authorized validates both optional PR digests", async () => {
  using fixture = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "lo-journal-pr-authorization-"),
  );
  const journal = new IntegrationJournal(fixture.path, randomUUID());
  const authorization = {
    kind: "review.authorized",
    base: "a".repeat(40),
    candidate: "b".repeat(40),
    digest: "c".repeat(64),
  } as const;
  await journal.append(0, authorization);
  const digests = {
    prContentDigest: "d".repeat(64),
    prDescriptionDigest: "e".repeat(64),
  };
  await journal.append(1, { ...authorization, ...digests });
  assert.partialDeepStrictEqual((await journal.read()).at(-1), digests);
  for (const field of Object.keys(digests)) {
    // Write directly to exercise validation of an existing journal as well.
    writeFileSync(
      join(fixture.path, `${journal.id}.3.json`),
      JSON.stringify({
        ...authorization,
        ...digests,
        [field]: "invalid",
        at: "2026-01-01T00:00:00.000Z",
      }),
      { mode: 0o600 },
    );
    await assert.rejects(journal.read(), /Journal could not be read/);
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

test("review.submitted validates the criterion assessment digest and override", async () => {
  using fixture = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "lo-journal-review-criteria-"),
  );
  const id = randomUUID();
  const journal = new IntegrationJournal(fixture.path, id);
  const assessment = {
    kind: "review.submitted",
    run: randomUUID(),
    digest: "a".repeat(64),
    review: "pass",
    criteriaDigest: "b".repeat(64),
    at: "2026-01-01T00:00:00.000Z",
  };
  const override = {
    ...assessment,
    review: "revise",
    override: "criterion-unmet",
    unmetCriterionIds: ["criterion-2-3"],
  };
  const write = (event: unknown) =>
    writeFileSync(join(fixture.path, `${id}.1.json`), JSON.stringify(event), {
      mode: 0o600,
    });
  for (const event of [assessment, override]) {
    write(event);
    assert.deepEqual(await journal.read(), [event]);
  }
  for (const event of [
    { ...assessment, criteriaDigest: "x" },
    { ...override, criteriaDigest: undefined },
    { ...override, override: undefined },
    { ...override, review: "pass" },
    { ...override, unmetCriterionIds: [] },
    { ...override, unmetCriterionIds: ["criterion-2", "criterion-2"] },
    { ...override, unmetCriterionIds: ["fake-2"] },
  ]) {
    write(event);
    await assert.rejects(journal.read(), /Journal could not be read/);
  }
});
