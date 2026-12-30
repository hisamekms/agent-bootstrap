import assert from "node:assert/strict";
import { test } from "node:test";
import { reportTaskPublisherError } from "../spike/local-orchestrator/concierge.ts";
import { InvalidReviewTierReasons } from "../src/publish/tasks.ts";

test("publisher error reporting exposes only task and reason for malformed reasons", () => {
  const lines: string[] = [];
  const error = new InvalidReviewTierReasons("task-123");
  assert.equal(error.name, "InvalidReviewTierReasons");
  reportTaskPublisherError(error, (line) => lines.push(line));
  assert.deepEqual(lines, ["review-tier-reasons-invalid task=task-123"]);
  assert.doesNotMatch(lines[0]!, /path|broken|\/tmp/);
});

test("publisher error reporting keeps the generic fixed message for other errors", () => {
  const lines: string[] = [];
  reportTaskPublisherError(
    new Error("broken reason at /private/tmp/secret"),
    (line) => lines.push(line),
  );
  assert.deepEqual(lines, ["task-publisher-cycle-failed"]);
});
