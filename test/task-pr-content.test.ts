import { test } from "node:test";
import assert from "node:assert/strict";
import {
  pullRequestContentDigest,
  renderTaskPullRequest,
  TASK_PR_DESCRIPTION_LIMIT,
} from "../src/publish/pr-content.ts";
import { PublishError } from "../src/publish/port.ts";

const input = {
  taskRef: "T1",
  taskTitle: "Update the guide",
  taskDescription: "Document <usage> for @team.",
  acceptance: ["Explain #setup."],
  candidateCommit: "a".repeat(40),
  checkDigest: "b".repeat(64),
  check: { status: "passed", result: '{"tests":1}' },
  commitMessage: "docs: update guide\n\nAgent-Bootstrap-Worker-Run: run-1\n",
};

const hostBody =
  "## Task T1\n\nUpdate the guide\n\nDocument ＜usage＞ for ＠team." +
  "\n\n## Acceptance criteria\n\n- Explain ＃setup." +
  `\n\n## Verification\n\npassed at \`${input.candidateCommit}\`` +
  `\n\nCheck version: \`${input.checkDigest}\`\n\n{"tests":1}`;

test("a commit without a description preserves the Task PR layout and digest", () => {
  assert.deepEqual(renderTaskPullRequest(input), {
    title: "docs: update guide",
    body: hostBody,
    description: "",
    digest: pullRequestContentDigest("docs: update guide", hostBody),
  });
});

test("the sanitized description comes first and keeps the commit truncation marker", () => {
  const marker =
    "[agent-bootstrap: commit message truncated from 4500 to 3500 bytes]";
  const rendered = renderTaskPullRequest({
    ...input,
    commitMessage:
      "docs: update guide\n\nUsage for @team\n\n" +
      marker +
      "\n\nAgent-Bootstrap-Worker-Run: run-1\nAgent-Bootstrap-Other: host metadata\n",
  });
  assert.equal(rendered.description, `Usage for ＠team\n\n${marker}`);
  assert.equal(
    rendered.body,
    `## Description\n\n${rendered.description}\n\n${hostBody}`,
  );
});

test("description and whole PR body each have a well-formed truncation boundary", () => {
  const rendered = renderTaskPullRequest({
    ...input,
    commitMessage: `docs: update guide\n\nx${"😺".repeat(TASK_PR_DESCRIPTION_LIMIT)}`,
  });
  assert.equal(rendered.description.length, TASK_PR_DESCRIPTION_LIMIT);
  assert.ok(rendered.description.isWellFormed());
  assert.ok(rendered.description.endsWith("\n\n[PR description truncated]"));
  assert.ok(rendered.body.endsWith(hostBody));

  const oversized = renderTaskPullRequest({
    ...input,
    taskDescription: "😺".repeat(60_000),
  });
  assert.equal(oversized.body.length, 60_000);
  assert.ok(oversized.body.isWellFormed());
  assert.ok(oversized.body.endsWith("\n\n[PR body truncated]"));
});

test("the title falls back without configured rules and rejects invalid strict titles", () => {
  const invalid = { ...input, commitMessage: "Updated the guide" };
  assert.equal(renderTaskPullRequest(invalid).title, "chore: Update the guide");
  assert.throws(
    () =>
      renderTaskPullRequest({
        ...invalid,
        commits: {
          convention: "conventional",
          types: ["docs"],
          maxSubjectLength: 72,
        },
      }),
    (error) =>
      error instanceof PublishError && error.code === "publish-invalid-title",
  );
});
