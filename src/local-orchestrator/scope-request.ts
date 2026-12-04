import { treePath } from "../git-integration.ts";
import { WORKER_SCOPE_REQUEST_LIMIT } from "../sandbox-runtime.ts";
import { foldTreePath } from "../workspace-tree.ts";
import {
  builtInCredentialScanner,
  maskCredentials,
  type CredentialScanner,
} from "./credential-scan.ts";
import { terminalControlPattern } from "./display-text.ts";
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
