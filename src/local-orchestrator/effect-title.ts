import type { OutputLanguage } from "../output-language.ts";

const titleLimits = { ja: 20, en: 40 };

export const effectTitleInstruction =
  " Write each title as a short noun phrase describing what will change when the work is done. Follow the configured output language. " +
  `Use at most ${titleLimits.ja} characters in Japanese and about ${titleLimits.en} characters in English. ` +
  " Put ADR or other document numbers, line numbers and internal identifiers in the description, outside the title.";

const referenceOnly =
  /^(?:ADR\s*\d+|行\s*\d+|L\d+|規則\s*\d+)(?:[\s、,・:：／/–—~〜～-]+(?:ADR\s*\d+|行\s*\d+|L\d+|規則\s*\d+|\d+))*$/iu;

export function effectTitleIssues(
  title: string,
  language?: OutputLanguage,
): ("reference-only" | "too-long")[] {
  const effectiveLanguage =
    language ??
    (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(title)
      ? "ja"
      : "en");
  return [
    ...(referenceOnly.test(title.normalize("NFKC").trim())
      ? ["reference-only" as const]
      : []),
    ...(Array.from(title).length > titleLimits[effectiveLanguage]
      ? ["too-long" as const]
      : []),
  ];
}
