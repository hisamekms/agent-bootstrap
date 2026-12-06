import type { RoleHarness } from "../actors.ts";
import { parseClaudeCodeResult } from "../claude-code.ts";

export const rawAnswerLimit = 4096;

export function rawReviewerAnswer(
  harness: RoleHarness,
  response: Uint8Array | undefined,
): string | undefined {
  if (response === undefined) return undefined;
  const result =
    harness.harness === "claude" ? parseClaudeCodeResult(response) : null;
  const bytes = Buffer.from(
    result
      ? result.text === "" && result.structuredOutput !== undefined
        ? JSON.stringify(result.structuredOutput)
        : result.text
      : Buffer.from(response).toString(),
  );
  // Streaming decode preserves complete code points at the byte boundary.
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    bytes.subarray(0, rawAnswerLimit),
    { stream: true },
  );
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
