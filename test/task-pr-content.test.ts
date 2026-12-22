import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  pullRequestContentDigest,
  renderTaskPullRequest,
  TASK_PR_BODY_LIMIT,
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

const descriptionIntro =
  "## Description\n\nWritten by the Executor. Shown as plain text.\n\n";

const plannerAnswer = {
  id: "fixture-question",
  questionText: "Which format?\n```",
  text: "Use the example.\n````\n## Verification",
  basis: "repo-doc",
  citations: ["docs/@team#example<draft>.md:2"],
} as const;

test("PR Planner answers keep nested fences and headings inside a plain-text block", () => {
  const { body } = renderTaskPullRequest({
    ...input,
    plannerAnswers: [plannerAnswer],
  });
  const fence = "`".repeat(5);
  assert.equal(
    body,
    hostBody +
      "\n\n## Planner が答えた質問\n\n" +
      `${fence}text\n質問\n${plannerAnswer.questionText}\n\n回答（暫定）\n${plannerAnswer.text.replace("##", "＃＃")}\n\n根拠（repo-doc）\ndocs/＠team＃example＜draft＞.md:2\n${fence}`,
  );
});

test("PR Planner answer overflow keeps complete fences and adds an omission notice", () => {
  const first = renderTaskPullRequest({
    ...input,
    plannerAnswers: [plannerAnswer],
  }).body;
  const marker = "\n\n[一部の回答は Workplace の Task 詳細に表示]";
  const padding = "x".repeat(TASK_PR_BODY_LIMIT - first.length - marker.length);
  const rendered = renderTaskPullRequest({
    ...input,
    check: { ...input.check, result: input.check.result + padding },
    plannerAnswers: [
      plannerAnswer,
      {
        ...plannerAnswer,
        id: "second",
        questionText: "Second question\n## Task heading",
      },
    ],
  });
  assert.equal(rendered.body.length, TASK_PR_BODY_LIMIT);
  assert.equal(
    rendered.body,
    first.replace(input.check.result, input.check.result + padding) + marker,
  );
});

test("a commit without a description preserves the Task PR layout and digest", () => {
  assert.deepEqual(renderTaskPullRequest(input), {
    title: "docs: update guide",
    body: hostBody,
    description: "",
    digest: pullRequestContentDigest("docs: update guide", hostBody),
    descriptionDigest: createHash("sha256")
      .update(JSON.stringify(["docs: update guide", ""]))
      .digest("hex"),
  });
});

test("PR digests normalize body line endings and keep existing host digests", () => {
  const { title, body, digest } = renderTaskPullRequest({
    ...input,
    taskDescription: "First\r\nsecond\rthird",
    commitMessage: "docs: update guide\r\n\r\nDescription\rmore",
    check: { status: "passed", result: "Result\r\n" },
  });
  assert.ok(!title.includes("\r") && !body.includes("\r"));
  assert.equal(
    digest,
    createHash("sha256")
      .update(JSON.stringify([title, body.trimEnd()]))
      .digest("hex"),
  );
  assert.equal(
    pullRequestContentDigest(title, body.replaceAll("\n", "\r\n") + "\r\n \t"),
    digest,
  );
  assert.equal(
    pullRequestContentDigest(title, body.replaceAll("\n", "\r")),
    digest,
  );
});

test("the sanitized description comes first and keeps the commit truncation marker", () => {
  const marker =
    "[agent-bootstrap: commit message truncated from 4500 to 3500 bytes]";
  const rendered = renderTaskPullRequest({
    ...input,
    commitMessage:
      "docs: update guide\n\nUsage for @team\n\n" +
      marker +
      "\n\n \u200bAgent-Bootstrap-Worker-Run: run-1\nAgent-Bootstrap-Other: host metadata\n",
  });
  assert.equal(rendered.description, `Usage for ＠team\n\n${marker}`);
  assert.equal(
    rendered.body,
    `${descriptionIntro}\`\`\`text\n${rendered.description}\n\`\`\`\n\n${hostBody}`,
  );
});

test("Executor Markdown stays inside a fence longer than any backtick run", () => {
  const markdown = [
    "![](https://example.invalid/image)",
    "[link](https://example.invalid/link)",
    "[ref]: https://example.invalid/reference",
    "Verification",
    "---",
    "**passed**",
    "GH-123",
    "Fixes https://github.com/o/r/issues/5",
    "```",
    "````",
  ].join("\n");
  const rendered = renderTaskPullRequest({
    ...input,
    commitMessage: `docs: update guide\n\n${markdown}`,
  });
  const fence = "`".repeat(5);
  assert.equal(rendered.description, markdown);
  assert.equal(
    rendered.body,
    `${descriptionIntro}${fence}text\n${markdown}\n${fence}\n\n${hostBody}`,
  );
  assert.equal(
    rendered.descriptionDigest,
    createHash("sha256")
      .update(JSON.stringify([rendered.title, markdown]))
      .digest("hex"),
  );
  const rebased = renderTaskPullRequest({
    ...input,
    candidateCommit: "c".repeat(40),
    commitMessage: `docs: update guide\n\n${markdown}`,
  });
  assert.notEqual(rebased.digest, rendered.digest);
  assert.equal(rebased.descriptionDigest, rendered.descriptionDigest);
});

test("description and whole PR body each have a well-formed truncation boundary", () => {
  const rendered = renderTaskPullRequest({
    ...input,
    commitMessage: `docs: update guide\n\nx${"😺".repeat(TASK_PR_DESCRIPTION_LIMIT)}`,
  });
  assert.equal(rendered.description.length, TASK_PR_DESCRIPTION_LIMIT);
  assert.ok(rendered.description.isWellFormed());
  assert.ok(rendered.description.endsWith("\n\n[PR description truncated]"));
  assert.ok(
    rendered.body.endsWith(`[PR description truncated]\n\`\`\`\n\n${hostBody}`),
  );

  const oversized = renderTaskPullRequest({
    ...input,
    taskDescription: "😺".repeat(60_000),
  });
  assert.equal(oversized.body.length, 60_000);
  assert.ok(oversized.body.isWellFormed());
  assert.ok(oversized.body.endsWith("\n\n[PR body truncated]"));
});

test("the description yields space to the complete host sections", () => {
  const task = { ...input, taskDescription: "x".repeat(59_000) };
  const host = renderTaskPullRequest(task).body;
  const rendered = renderTaskPullRequest({
    ...task,
    commitMessage: `docs: update guide\n\n${"`".repeat(3000)}`,
  });
  const prefix = rendered.description.split("\n", 1)[0]!;
  const fence = "`".repeat(prefix.length + 1);
  assert.ok(prefix.length > 2);
  assert.ok(rendered.description.length < TASK_PR_DESCRIPTION_LIMIT);
  assert.equal(rendered.description, `${prefix}\n\n[PR description truncated]`);
  assert.equal(
    rendered.body,
    `${descriptionIntro}${fence}text\n${rendered.description}\n${fence}\n\n${host}`,
  );
  assert.ok(60_000 - rendered.body.length < 3);
});

test("the description is omitted when the host sections leave too little room", () => {
  const task = {
    ...input,
    taskDescription: "x".repeat(60_000 - hostBody.length - 10),
  };
  const hostOnly = renderTaskPullRequest(task);
  const rendered = renderTaskPullRequest({
    ...task,
    commitMessage: "docs: update guide\n\nA little more detail.",
  });
  assert.ok(hostOnly.body.endsWith(input.check.result));
  assert.deepEqual(rendered, hostOnly);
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
