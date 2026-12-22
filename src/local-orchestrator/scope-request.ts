import { treePath } from "../git-integration.ts";
import { WORKER_SCOPE_REQUEST_LIMIT } from "../sandbox-runtime.ts";
import { foldTreePath } from "../workspace-tree.ts";
import {
  builtInCredentialScanner,
  maskCredentials,
  type CredentialScanner,
} from "./credential-scan.ts";
import { terminalControlPattern } from "./display-text.ts";
import type { GoalNote } from "./goal-note.ts";
import { allowsPath, scopePath } from "./model.ts";
import { slashlessDirectories } from "./scope-directories.ts";

export const scopeRequestInvalidCauses = [
  "unavailable",
  "invalid-json",
  "invalid-shape",
  "invalid-paths",
  "directory-path",
  "all-in-scope",
  "no-human-rule",
  "invalid-reason",
  "credential",
  "evidence-unavailable",
] as const;

export type ScopeRequestInvalidCause =
  (typeof scopeRequestInvalidCauses)[number];

export type ScopeRequestEvidence = {
  paths: readonly string[];
  reasonDigest: string;
  reasonBytes: number;
};

export const scopeReply =
  "Task の paths は見積もり。必要なら編集してよい。人の承認が要るかは host が差分で決める";

export type ScopeRequestReader = (
  taskId: string,
  attempt: number,
  digest: string,
  limit: number,
) => Promise<Uint8Array>;

export async function screenedScopeRequest(
  evidence: ScopeRequestEvidence,
  read: (digest: string, limit: number) => Promise<Uint8Array>,
  scan?: CredentialScanner,
) {
  const { paths, reasonDigest, reasonBytes } = evidence;
  const bytes = await read(reasonDigest, WORKER_SCOPE_REQUEST_LIMIT);
  if (bytes.byteLength !== reasonBytes) throw new Error("scope-note-size");
  const reason = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  const data = { paths, reason };
  const sources = [bytes, ...paths, reason, JSON.stringify(data)];
  await builtInCredentialScanner(...sources);
  if (scan && scan !== builtInCredentialScanner) await scan(...sources);
  return data;
}

const areaAliases: Readonly<Record<string, string>> = {
  署名: "signature",
  監査: "audit",
  ハッシュ: "hash",
};

function* excludedScopeLists(text: string) {
  let inExclusionList = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const bullet = /^(?:[-+*]|\d+[.)])\s+(.+)$/u.exec(trimmed)?.[1];
    const content = (bullet ?? trimmed.replace(/^#{1,6}\s+/u, "")).replace(
      /(?:（[^（）]*）|\([^()]*\))(?:\s*(?:（[^（）]*）|\([^()]*\)))*(?=\s*(?:[。.]|$))/gu,
      "",
    );
    if (/^(?:範囲外|対象外|out of scope)\s*[:：]?$/iu.test(content)) {
      inExclusionList = true;
      continue;
    }
    if (inExclusionList && bullet) {
      yield content;
      continue;
    }
    inExclusionList = false;
    for (const sentence of content.split("。")) {
      const clause = sentence.trim();
      const list =
        /^(?:範囲外|対象外|out of scope)\s*[:：]\s*(.+)$/iu.exec(clause)?.[1] ??
        /^(.+?)(?:は\s*(?:範囲外|対象外)(?:です|とする|とします)?|\s+(?:is|are) out of scope)\s*\.?$/iu.exec(
          clause,
        )?.[1];
      if (list) yield list;
    }
  }
}

function* scopeAreaItems(list: string) {
  // A slash separates names when spaced or between Japanese words.
  // Preserve separators inside backticked paths.
  const separators = list.matchAll(
    /(`[^`]*`)|[、・,／]|\band\b|および|及び|\s+[とや/]\s+|(?<=[\p{Script=Han}\p{Script=Katakana}a-z0-9ー`」])\s*[とや]\s*(?=[\p{Script=Han}\p{Script=Katakana}a-z0-9ー`「])|(?<=[\p{Script=Han}\p{Script=Katakana}ー])\/(?=[\p{Script=Han}\p{Script=Katakana}ー])/giu,
  );
  let start = 0;
  for (const separator of separators) {
    if (separator[1]) continue;
    yield list.slice(start, separator.index);
    start = separator.index + separator[0].length;
  }
  yield list.slice(start);
}

function splitCamelCase(text: string) {
  return text
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/gu, "$1 $2");
}

/** Only explicit exclusions in canonical, human-authored Goal text steer this route. */
export function requestsExcludedScope(
  note: GoalNote | null,
  request: { paths: readonly string[]; reason: string },
): boolean {
  if (!note) return false;
  const { "purpose-acceptance": purpose, decisions, qa } = note.sections;
  const human = ({
    provenance,
  }:
    | (typeof purpose)[number]
    | (typeof decisions)[number]
    | NonNullable<(typeof qa)[number]["response"]>) =>
    provenance.writer === "human" && provenance.trust === "canonical";
  const texts = [
    ...purpose
      .filter(human)
      .flatMap(({ purpose, acceptance }) => [
        purpose,
        ...acceptance.map(({ text }) => text),
      ]),
    ...decisions.filter(human).map(({ text }) => text),
    ...qa.flatMap(({ response }) =>
      response?.kind === "answer" && human(response) ? [response.text] : [],
    ),
  ];
  const evidence = [...request.paths, request.reason].join(" ");
  const requestedWords = new Set(
    `${evidence} ${splitCamelCase(evidence)}`
      .toLowerCase()
      .match(/[a-z0-9]+/gu),
  );
  const reason = request.reason.toLowerCase();
  const splitReason = splitCamelCase(request.reason).toLowerCase();
  return texts.some((text) =>
    Array.from(excludedScopeLists(text)).some((list) =>
      Array.from(scopeAreaItems(list)).some((item) => {
        const area = item
          .replace(/[`「」]/gu, "")
          .trim()
          .replace(/\s*の\s*(?:変更|修正|編集)$/u, "")
          .toLowerCase();
        if (!area || area === "なし" || area === "-") return false;
        const prefix = area.replace(/\*\*$/u, "").replace(/\/$/u, "");
        return (
          request.paths.some((path) => {
            const normalized = path.toLowerCase();
            return normalized === prefix || normalized.startsWith(prefix + "/");
          }) ||
          (Object.hasOwn(areaAliases, area) &&
            requestedWords.has(areaAliases[area]!)) ||
          (/^[a-z0-9]+$/u.test(area)
            ? requestedWords.has(area)
            : reason.includes(area) || splitReason.includes(area))
        );
      }),
    ),
  );
}

export function canRecoverScopeExecution(code: unknown) {
  return (
    code === "no-changes" ||
    code === "interrupted" ||
    code === "needs-scope" ||
    code === "scope-request-unrecorded"
  );
}

export function validScopeRequestPaths(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8)
    return false;
  const seen = new Set<string>();
  try {
    for (const entry of value) {
      const path = scopePath(entry);
      const key = foldTreePath(path);
      if (
        path.includes(":") ||
        path.trim() !== path ||
        terminalControlPattern().test(path) ||
        path.endsWith("/") ||
        key.split("/").includes(".git") ||
        seen.has(key)
      )
        return false;
      treePath(path);
      seen.add(key);
    }
  } catch {
    return false;
  }
  return true;
}

export async function validateScopeRequest(
  bytes: Uint8Array,
  taskPaths: readonly string[] | undefined,
  treePaths: Iterable<string>,
  scan: CredentialScanner = builtInCredentialScanner,
  humanPaths?: (paths: readonly string[]) => readonly string[],
): Promise<
  | { status: "valid"; paths: string[]; reason: string }
  | { status: "invalid"; cause: ScopeRequestInvalidCause }
> {
  const invalid = (cause: ScopeRequestInvalidCause) =>
    ({ status: "invalid", cause }) as const;
  if (bytes.byteLength > WORKER_SCOPE_REQUEST_LIMIT)
    return invalid("unavailable");
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    );
  } catch {
    return invalid("invalid-json");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    return invalid("invalid-shape");
  const input = value as Record<string, unknown>;
  if (
    Object.keys(input).sort().join(",") !== "outcome,paths,reason" ||
    input.outcome !== "needs-scope"
  )
    return invalid("invalid-shape");
  const { paths, reason: rawReason } = input;
  if (!validScopeRequestPaths(paths)) return invalid("invalid-paths");
  try {
    if (slashlessDirectories(paths, treePaths).length)
      return invalid("directory-path");
    const requested = paths.filter(
      (path) => taskPaths !== undefined && !allowsPath(taskPaths, path),
    );
    if (!requested.length) return invalid("all-in-scope");
    if (typeof rawReason !== "string") return invalid("invalid-reason");
    const reason = rawReason.replaceAll("\r\n", "\n").toWellFormed();
    if (reason.includes("\0") || Array.from(reason).length > 500)
      return invalid("invalid-reason");
    await scan(
      ...paths,
      JSON.stringify(paths),
      ...paths.map((path) => JSON.stringify(path)),
    );
    const masked = await maskCredentials(reason, [], scan);
    if (!masked) return invalid("credential");
    await scan(masked.text, JSON.stringify(masked.text));
    const eligible = humanPaths?.(requested) ?? requested;
    if (!eligible.length) return invalid("no-human-rule");
    return { status: "valid", paths: [...eligible], reason: masked.text };
  } catch {
    return invalid("credential");
  }
}
