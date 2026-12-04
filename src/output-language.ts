export const OUTPUT_LANGUAGES = ["ja", "en"] as const;
export type OutputLanguage = (typeof OUTPUT_LANGUAGES)[number];

export const OUTPUT_LANGUAGE_NAMES: Record<OutputLanguage, string> = {
  ja: "Japanese",
  en: "English",
};

export function isOutputLanguage(value: unknown): value is OutputLanguage {
  return OUTPUT_LANGUAGES.some((language) => language === value);
}

export function outputLanguageInstruction(
  language: OutputLanguage | undefined | null,
): string {
  if (language == null) return "";
  return ` Write all text meant for human readers (titles, descriptions, acceptance criteria, plans and reasons) in ${OUTPUT_LANGUAGE_NAMES[language]} (${language}). Keep JSON keys, enum values, identifiers, file paths, commands and code unchanged.`;
}
