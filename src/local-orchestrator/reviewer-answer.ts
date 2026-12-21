import type { RoleHarness } from "../actors.ts";
import { stripDefaultIgnorable } from "../commit-convention.ts";
import {
  claudeStructuredOutputExhausted,
  parseClaudeCodeResult,
} from "../claude-code.ts";
import { containsCredentialToken } from "../outbound-screen.ts";
import { ClaudeRunError } from "./claude-errors.ts";
import { strictSources } from "./proposal-screening.ts";
import {
  incompleteReviewAnswerFacts,
  LEGACY_REVIEW_ANSWER_LIMIT_BYTES,
  REVIEW_ANSWER_LIMIT_BYTES,
  reviewAnswerFacts,
  type ReviewAnswerRejection,
} from "./review-criteria.ts";

export const rawAnswerLimit = LEGACY_REVIEW_ANSWER_LIMIT_BYTES;

export function reviewerCaptureLimit(answer: string): number {
  return Buffer.byteLength(answer) <= rawAnswerLimit
    ? rawAnswerLimit
    : REVIEW_ANSWER_LIMIT_BYTES;
}

function reviewerResponseText(harness: RoleHarness, response: Uint8Array) {
  const result =
    harness.harness === "claude" ? parseClaudeCodeResult(response) : null;
  return result
    ? result.text === "" && result.structuredOutput !== undefined
      ? JSON.stringify(result.structuredOutput)
      : result.text
    : Buffer.from(response).toString();
}

function reviewerTextContainsCredential(text: string) {
  const normalized = text.replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
  return [text, normalized, stripDefaultIgnorable(normalized)].some(
    containsCredentialToken,
  );
}

function decodedReviewAnswer(answer: string) {
  const trimmed = answer.trim();
  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
  try {
    return JSON.parse(fence?.[1] ?? trimmed) as unknown;
  } catch {
    return undefined;
  }
}

export function reviewConcernSources(notes?: string, rawAnswer?: string) {
  return [
    ...(notes ? [notes] : []),
    ...(rawAnswer
      ? [
          rawAnswer,
          ...strictSources(decodedReviewAnswer(rawAnswer)),
          ...strictSources(reviewConcernText(rawAnswer)),
        ]
      : []),
  ];
}

export function reviewConcernText(answer: string) {
  const decoded = decodedReviewAnswer(answer);
  if (decoded === undefined) return answer.trim() || undefined;
  if (
    decoded &&
    typeof decoded === "object" &&
    "notes" in decoded &&
    typeof decoded.notes === "string"
  )
    return decoded.notes.trim() || undefined;
}

export function v2ReviewerResponseSources(
  harness: RoleHarness,
  response: Uint8Array,
) {
  const text = reviewerResponseText(harness, response);
  // Screen before clipping or selecting a later correction.
  if (reviewerTextContainsCredential(text))
    throw new ClaudeRunError("credential-leak");
  return reviewConcernSources(undefined, text);
}

export function rawReviewerAnswer(
  harness: RoleHarness,
  response: Uint8Array | undefined,
  v2 = false,
): string | undefined {
  if (response === undefined) return undefined;
  // Codex emits one extra byte to signal that the response exceeded its cap.
  if (
    v2 &&
    harness.harness === "codex" &&
    response.byteLength > REVIEW_ANSWER_LIMIT_BYTES
  )
    return undefined;
  const text = reviewerResponseText(harness, response);
  if (v2 && reviewerTextContainsCredential(text)) return undefined;
  const bytes = Buffer.from(text);
  // Streaming decode preserves complete code points at the byte boundary.
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    bytes.subarray(0, v2 ? REVIEW_ANSWER_LIMIT_BYTES : rawAnswerLimit),
    { stream: true },
  );
}

/** The CLI text helps explain a rejected transport without accepting or keeping it. */
export function rejectedTaskReviewerOutput(
  harness: RoleHarness,
  response: Uint8Array,
  answerLimit: number,
  allowErrorCorrection: boolean,
):
  | {
      reason: ReviewAnswerRejection;
      answerBytes: number;
      facts?: ReturnType<typeof reviewAnswerFacts>;
      recoverableError?: true;
    }
  | { executionFailed: true } {
  const parsed =
    harness.harness === "claude" ? parseClaudeCodeResult(response, true) : null;
  const recoverableError =
    allowErrorCorrection && claudeStructuredOutputExhausted(parsed);
  if (parsed?.isError && !recoverableError) return { executionFailed: true };
  const answerBytes = parsed
    ? Buffer.byteLength(parsed.text)
    : response.byteLength;
  const oversized = answerBytes > answerLimit;
  let text: string;
  try {
    text =
      parsed?.text ??
      new TextDecoder("utf-8", { fatal: true }).decode(response);
  } catch {
    return { reason: oversized ? "answer-too-long" : "not-utf8", answerBytes };
  }
  const recovery = recoverableError ? { recoverableError: true as const } : {};
  if (!answerBytes)
    return {
      reason: recoverableError
        ? "structured-output-exhausted"
        : "missing-answer",
      answerBytes,
      ...recovery,
    };
  let result: unknown;
  let json = true;
  try {
    result = JSON.parse(text);
  } catch {
    json = false;
    const recovered = parsed && unfenceAnswer(harness, Buffer.from(text));
    if (recovered) {
      try {
        result = JSON.parse(Buffer.from(recovered).toString());
      } catch {
        // No complete review object was recoverable.
      }
    }
  }
  const facts =
    result === undefined
      ? incompleteReviewAnswerFacts(text)
      : reviewAnswerFacts(result);
  // Error diagnostics can flag a weaker correction but cannot confirm a pass.
  if (recoverableError && facts.verdict === "pass") facts.verdict = undefined;
  return {
    reason: recoverableError
      ? "structured-output-exhausted"
      : oversized
        ? "answer-too-long"
        : json
          ? "missing-structured-output"
          : "not-json",
    answerBytes,
    ...recovery,
    facts,
  };
}

export function taskReviewerOutput(
  harness: RoleHarness,
  response: Uint8Array | undefined,
): Uint8Array | undefined {
  const answer = harness.reviewerOutput
    ? harness.reviewerOutput(response)
    : response;
  return unfenceAnswer(harness, answer);
}

/** Unwraps a whole Claude Code answer or extracts a trailing JSON object.
 * Role harnesses with a schema pass only the CLI-validated object here; the
 * text recovery serves only answers produced without a schema. */
export function unfenceAnswer(
  harness: RoleHarness,
  answer: Uint8Array | undefined,
): Uint8Array | undefined {
  if (!answer || harness.harness !== "claude") return answer;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(answer).trim();
  } catch {
    return answer;
  }
  const wholeFence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(text);
  const unfenced = wholeFence?.[1]?.trim() ?? text;
  try {
    JSON.parse(unfenced);
    return Buffer.from(unfenced);
  } catch {
    // An answer without a schema can include prose before the JSON.
  }
  let attempts = 0;
  // Pair opening and closing fences in order, including blocks with other tags.
  for (const fence of text.matchAll(
    /^```([^`\r\n]*)\r?\n([\s\S]*?)^```[ \t]*(?=\r?$)/gm,
  )) {
    if (
      fence.index === 0 ||
      fence.index + fence[0].length !== text.length ||
      !/^(?:json)?[ \t]*$/.test(fence[1]!)
    )
      continue;
    const candidate = fence[2]!.trim();
    attempts++;
    if (isJsonObject(candidate)) return Buffer.from(candidate);
  }
  for (const line of unfenced.matchAll(/^[ \t]*\{/gm)) {
    if (attempts++ === 64) break;
    const candidate = unfenced.slice(line.index + line[0].length - 1);
    if (isJsonObject(candidate)) return Buffer.from(candidate);
  }
  return Buffer.from(unfenced);
}

function isJsonObject(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}
