import { workerCommitMessageBudget } from "./sandbox-runtime.ts";

export interface CommitConvention {
  readonly convention: "conventional";
  readonly types: readonly string[];
  readonly scopes?: readonly string[];
  readonly subjectLanguage?: string;
  readonly maxSubjectLength: number;
}

export const commitType = /^[a-z][a-z0-9-]{0,31}$/u;
export const commitScope = /^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/u;
export const commitScopeLimit = 32;
export const commitSubjectLimit = 72;
export const commitMessageRevisionNote =
  "The host rejected the previous commit message because it was missing or its subject did not follow the configured commit convention. Write a commit message to /tmp/agent-bootstrap/commit-message using the rules in the Task instructions.";

export class CommitMessageError extends Error {
  readonly code = "invalid-commit-subject";

  constructor() {
    super(commitMessageRevisionNote);
  }
}

export function validCommitSubject(subject: string, rules: CommitConvention) {
  if (
    subject.trim() !== subject ||
    /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(subject) ||
    [...subject].length > rules.maxSubjectLength
  )
    return false;
  const match = /^([^( !:]+)(?:\(([^)]+)\))?!?: (\S.*)$/u.exec(subject);
  if (!match || !rules.types.includes(match[1]!)) return false;
  const scope = match[2];
  if (scope === undefined) return rules.scopes === undefined;
  return (
    scope.length <= commitScopeLimit &&
    commitScope.test(scope) &&
    (rules.scopes?.includes(scope) ?? true)
  );
}

export function commitConventionInstructions(rules: CommitConvention) {
  return [
    `Use Conventional Commits with the format ${rules.scopes ? "type(scope): subject" : "type: subject or type(scope): subject"}. An optional ! before the colon marks a breaking change.`,
    `Allowed types: ${rules.types.join(", ")}.`,
    rules.scopes
      ? `A scope is required. Allowed scopes: ${rules.scopes.join(", ")}.`
      : "A scope is optional. Use up to 32 characters with lowercase ASCII letters and digits in segments separated by single dots, underscores, slashes or hyphens.",
    ...(rules.subjectLanguage
      ? [
          `Write the subject text in the configured language ${JSON.stringify(rules.subjectLanguage)}.`,
        ]
      : []),
    `Limit the entire first line, including the prefix, to ${rules.maxSubjectLength} Unicode code points. An optional body may follow.`,
    `Keep ${workerCommitMessageBudget}.`,
  ].join(" ");
}

export function stripDefaultIgnorable(text: string): string {
  return text.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");
}

export function visibleCommitMessageLine(line: string): string {
  return stripDefaultIgnorable(line)
    .replace(/\u2800/gu, "")
    .trimStart();
}

export function isCommitMessageTrailer(line: string): boolean {
  return /^(?:Agent-Bootstrap-|(?:Co-authored-by|Signed-off-by):)/i.test(
    visibleCommitMessageLine(line),
  );
}
