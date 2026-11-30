import { createHash } from "node:crypto";
import { join } from "node:path";
import { localGoalChangedPaths } from "../git-integration.ts";
import { foldTreePath } from "../workspace-tree.ts";
import { compilePathGlob } from "./delegation.ts";
import { ContractError, scopePath, unique } from "./model.ts";

export const humanReviewReason = "human-review-paths";
export const humanReviewDiffUnavailable = "human-review-diff-unavailable";

export function supersedePathNeedsCaution(path: string) {
  const key = foldTreePath(path);
  const filename = key.split("/").at(-1);
  return (
    key.startsWith(".github/") ||
    filename === ".gitmodules" ||
    filename === ".gitattributes"
  );
}

export function humanReviewDigest(paths: readonly string[]) {
  if (paths.length)
    return createHash("sha256").update(JSON.stringify(paths)).digest("hex");
}

export function validateHumanReviewPatterns(value: unknown) {
  return unique(value, 0, 64, (entry) => {
    const path = scopePath(entry);
    if (
      path.length > 160 ||
      path
        .replace(/\/$/, "")
        .split("/")
        .some((part) => part.includes("**") && part !== "**")
    )
      throw new ContractError();
    return foldTreePath(path);
  });
}

export function humanReviewMatcher(patterns: readonly string[]) {
  const literal = patterns
    .filter((path) => !path.includes("*"))
    .map(foldTreePath);
  const globs = patterns
    .filter((path) => path.includes("*"))
    .map((path) => compilePathGlob(foldTreePath(path).replace(/\/$/, "/**/*")));
  return (paths: readonly string[]) =>
    paths.filter((path) => {
      const key = foldTreePath(path);
      return (
        literal.some((pattern) =>
          pattern.endsWith("/")
            ? key.startsWith(pattern)
            : key === pattern || key.startsWith(pattern + "/"),
        ) || globs.some((match) => match(key))
      );
    });
}

export type HumanReviewReader = ((
  base: string | null,
  head: string,
  remoteBase?: string | null,
) => readonly string[]) & {
  enabled?: () => boolean;
  matchPaths?: (paths: readonly string[]) => readonly string[];
};

export function goalHumanReviewReader(
  directory: string,
  readPatterns: () => readonly string[],
): HumanReviewReader {
  const cache = new Map<string, readonly string[]>();
  const read: HumanReviewReader = (base, head, remoteBase) => {
    const patterns = readPatterns();
    if (!patterns.length) return [];
    if (!base || remoteBase === null) throw new ContractError();
    if (base === head && remoteBase === undefined) return [];
    const key = JSON.stringify([
      base,
      head,
      humanReviewDigest(patterns),
      remoteBase,
    ]);
    const cached = cache.get(key);
    if (cached) {
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    const changes = localGoalChangedPaths(
      join(directory, "repository.git"),
      base,
      head,
      remoteBase,
    );
    const paths = Object.freeze(humanReviewMatcher(patterns)(changes));
    cache.set(key, paths);
    if (cache.size > 32) cache.delete(cache.keys().next().value!);
    return paths;
  };
  read.matchPaths = (paths) => humanReviewMatcher(readPatterns())(paths);
  read.enabled = () => readPatterns().length > 0;
  return read;
}
