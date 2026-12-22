import { createHash } from "node:crypto";
import {
  isCommitMessageTrailer,
  validCommitSubject,
  type CommitConvention,
} from "../commit-convention.ts";
import { PublishError } from "./port.ts";
import type { RecordedPlannerQuestionAnswer } from "../local-orchestrator/executor-question.ts";

export function pullRequestContentDigest(title: string, body: string) {
  return createHash("sha256")
    .update(JSON.stringify([title, body.replace(/\r\n?/g, "\n").trimEnd()]))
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
export const TASK_PR_BODY_LIMIT = 60_000;
const DESCRIPTION_MARKER = "\n\n[PR description truncated]";
const DESCRIPTION_INTRO =
  "## Description\n\nWritten by the Executor. Shown as plain text.\n\n";

export type TaskPullRequestCheck = { status: string; result: string | null };

function cap(text: string, limit: number, marker: string) {
  return text.length <= limit
    ? text
    : text.slice(0, limit - marker.length).toWellFormed() + marker;
}

function fencedText(text: string) {
  let fenceLength = 3;
  for (const run of text.matchAll(/`+/g))
    fenceLength = Math.max(fenceLength, run[0].length + 1);
  const fence = "`".repeat(fenceLength);
  return `${fence}text\n${text}\n${fence}`;
}

function fencedDescription(text: string) {
  return `${DESCRIPTION_INTRO}${fencedText(text)}\n\n`;
}

function fitDescription(text: string, available: number) {
  const minimum = DESCRIPTION_MARKER.length + 1;
  let budget = Math.min(
    TASK_PR_DESCRIPTION_LIMIT,
    available - fencedDescription("").length,
  );
  if (!text || budget < minimum) return { description: "", section: "" };
  let description = cap(text, budget, DESCRIPTION_MARKER);
  let section = fencedDescription(description);
  if (section.length <= available) return { description, section };

  // Longer backtick runs grow both fences. Find the largest text budget
  // whose resulting section still fits.
  let low = minimum;
  let high = Math.min(budget, text.length) - 1;
  if (high < low) return { description: "", section: "" };
  while (low < high) {
    budget = Math.ceil((low + high) / 2);
    if (
      fencedDescription(cap(text, budget, DESCRIPTION_MARKER)).length <=
      available
    )
      low = budget;
    else high = budget - 1;
  }
  description = cap(text, low, DESCRIPTION_MARKER);
  section = fencedDescription(description);
  return { description, section };
}

function fitPlannerAnswers(
  answers: readonly RecordedPlannerQuestionAnswer[],
  available: number,
) {
  if (answers.length === 0) return "";
  const heading = "\n\n## Planner が答えた質問";
  const entries = answers.map(
    ({ questionText, text, basis, citations }) =>
      "\n\n" +
      fencedText(
        `質問\n${display(questionText)}\n\n回答（暫定）\n${display(text)}\n\n根拠（${basis}）\n${citations.map(display).join("\n")}`,
      ),
  );
  const full = heading + entries.join("");
  if (full.length <= available) return full;
  const omitted = "\n\n[一部の回答は Workplace の Task 詳細に表示]";
  if (heading.length + omitted.length > available) return "";
  let section = heading;
  for (const entry of entries) {
    if (section.length + entry.length + omitted.length > available) break;
    section += entry;
  }
  return section + omitted;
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
  plannerAnswers = [],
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
  plannerAnswers?: readonly RecordedPlannerQuestionAnswer[];
}) {
  const [subject = "", ...messageBody] = commitMessage.split("\n");
  let title = display(subject);
  if (!validCommitSubject(title, commits ?? defaultCommits)) {
    if (commits) throw new PublishError("publish-invalid-title");
    const summary = display(taskTitle).replace(/\s+/gu, " ").trim();
    title = `chore: ${Array.from(summary).slice(0, 65).join("").trimEnd() || taskRef}`;
  }
  const descriptionText = display(
    messageBody
      .filter((line) => !isCommitMessageTrailer(line))
      .join("\n")
      .trim(),
  );
  const taskSections = [
    `## Task ${taskRef}\n\n${display(taskTitle)}\n\n${display(taskDescription)}`,
    `## Acceptance criteria\n\n${acceptance.map((line) => `- ${display(line)}`).join("\n")}`,
    `## Verification\n\n${check.status} at \`${candidateCommit}\`${checkDigest ? `\n\nCheck version: \`${checkDigest}\`` : ""}\n\n${display(check.result ?? "")}`,
  ].join("\n\n");
  const hostSections =
    taskSections +
    fitPlannerAnswers(plannerAnswers, TASK_PR_BODY_LIMIT - taskSections.length);
  const { description, section } = fitDescription(
    descriptionText,
    TASK_PR_BODY_LIMIT - hostSections.length,
  );
  const body = cap(
    section + hostSections,
    TASK_PR_BODY_LIMIT,
    "\n\n[PR body truncated]",
  );
  return {
    title,
    body,
    description,
    digest: pullRequestContentDigest(title, body),
    descriptionDigest: createHash("sha256")
      .update(JSON.stringify([title, description]))
      .digest("hex"),
  };
}
