import { createHash } from "node:crypto";
import {
  validCommitSubject,
  type CommitConvention,
} from "../commit-convention.ts";
import { PublishError } from "./port.ts";

export function pullRequestContentDigest(title: string, body: string) {
  return createHash("sha256")
    .update(JSON.stringify([title, body.trimEnd()]))
    .digest("hex");
}

const defaultCommits = {
  convention: "conventional",
  types: [
    "feat",
    "fix",
    "docs",
    "refactor",
    "test",
    "chore",
    "build",
    "ci",
    "perf",
    "style",
    "revert",
  ],
  maxSubjectLength: 72,
} satisfies CommitConvention;

function display(text: string) {
  return text
    .replace(/@/g, "＠")
    .replace(/#/g, "＃")
    .replace(/[<>]/g, (c) => (c === "<" ? "＜" : "＞"))
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" ? c : " "));
}

export const TASK_PR_DESCRIPTION_LIMIT = 16_000;

export type TaskPullRequestCheck = { status: string; result: string | null };

function cap(text: string, limit: number, marker: string) {
  return text.length <= limit
    ? text
    : text.slice(0, limit - marker.length).toWellFormed() + marker;
}

export function renderTaskPullRequest({
  taskRef,
  taskTitle,
  taskDescription,
  acceptance,
  candidateCommit,
  checkDigest,
  check,
  commitMessage,
  commits,
}: {
  taskRef: string;
  taskTitle: string;
  taskDescription: string;
  acceptance: readonly string[];
  candidateCommit: string;
  checkDigest: string | null;
  check: TaskPullRequestCheck;
  commitMessage: string;
  commits?: CommitConvention | undefined;
}) {
  const [subject = "", ...messageBody] = commitMessage.split("\n");
  let title = display(subject);
  if (!validCommitSubject(title, commits ?? defaultCommits)) {
    if (commits) throw new PublishError("publish-invalid-title");
    const summary = display(taskTitle).replace(/\s+/gu, " ").trim();
    title = `chore: ${Array.from(summary).slice(0, 65).join("").trimEnd() || taskRef}`;
  }
  const description = cap(
    display(
      messageBody
        .filter((line) => !/^\s*Agent-Bootstrap-[\w-]+:/i.test(line))
        .join("\n")
        .trim(),
    ),
    TASK_PR_DESCRIPTION_LIMIT,
    "\n\n[PR description truncated]",
  );
  const body = cap(
    [
      ...(description ? [`## Description\n\n${description}`] : []),
      `## Task ${taskRef}\n\n${display(taskTitle)}\n\n${display(taskDescription)}`,
      `## Acceptance criteria\n\n${acceptance.map((line) => `- ${display(line)}`).join("\n")}`,
      `## Verification\n\n${check.status} at \`${candidateCommit}\`${checkDigest ? `\n\nCheck version: \`${checkDigest}\`` : ""}\n\n${display(check.result ?? "")}`,
    ].join("\n\n"),
    60_000,
    "\n\n[PR body truncated]",
  );
  return {
    title,
    body,
    description,
    digest: pullRequestContentDigest(title, body),
  };
}
