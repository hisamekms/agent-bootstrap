import { createHash } from "node:crypto";
import { join } from "node:path";
import { localGoalChangedPaths } from "../git-integration.ts";
import {
  ACTOR_INSTRUCTION_DIRECTORY,
  AGENTS_INSTRUCTION_PATH,
} from "../instruction-layers.ts";
import { foldTreePath } from "../workspace-tree.ts";
import { compilePathGlob } from "./delegation.ts";
import { ContractError, scopePath, unique } from "./model.ts";

export const humanReviewReason = "human-review-paths";
export const humanReviewDiffUnavailable = "human-review-diff-unavailable";
export const DEFAULT_HUMAN_REVIEW_PATHS = Object.freeze([
  AGENTS_INSTRUCTION_PATH,
  ACTOR_INSTRUCTION_DIRECTORY,
] as const);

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
  candidateBase?: string,
) => readonly string[]) & {
  enabled?: () => boolean;
  matchPaths?: (paths: readonly string[]) => readonly string[];
};

export function goalHumanReviewReader(
  directory: string,
  readPrivatePatterns: () => readonly string[],
): HumanReviewReader {
  const repository = join(directory, "repository.git");
  const matchDefaults = humanReviewMatcher(DEFAULT_HUMAN_REVIEW_PATHS);
  const effectivePatterns = () => [
    ...DEFAULT_HUMAN_REVIEW_PATHS,
    ...readPrivatePatterns(),
  ];
  const cache = new Map<string, readonly string[]>();
  const read: HumanReviewReader = (base, head, remoteBase, candidateBase) => {
    // A candidate needs a comparison base even with no private patterns.
    if (!base || remoteBase === null) throw new ContractError();
    const localDiffEmpty = base === head && remoteBase === undefined;
    const checkCandidate =
      remoteBase === undefined &&
      candidateBase !== undefined &&
      candidateBase !== base;
    if (localDiffEmpty && !checkCandidate) return [];
    const patterns = effectivePatterns();
    const key = JSON.stringify([
      base,
      head,
      humanReviewDigest(patterns),
      remoteBase,
      candidateBase,
    ]);
    const cached = cache.get(key);
    if (cached) {
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    const paths = humanReviewMatcher(patterns)(
      localDiffEmpty
        ? []
        : localGoalChangedPaths(repository, base, head, remoteBase),
    );
    // A candidate can edit a protected file by restoring its Goal-base version.
    if (checkCandidate)
      paths.push(
        ...matchDefaults(
          localGoalChangedPaths(repository, candidateBase, head),
        ),
      );
    const matched = Object.freeze([...new Set(paths)].sort());
    cache.set(key, matched);
    if (cache.size > 32) cache.delete(cache.keys().next().value!);
    return matched;
  };
  read.matchPaths = (paths) => humanReviewMatcher(effectivePatterns())(paths);
  read.enabled = () => true;
  return read;
}
