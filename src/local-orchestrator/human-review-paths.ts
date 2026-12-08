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
  ".agent-bootstrap",
  ".agent-bootstrap/project.json",
  ".agent-bootstrap/actors",
  ACTOR_INSTRUCTION_DIRECTORY,
  ".claude/",
  ".codex/",
  ".cursor/",
  ".gemini/",
  ".mcp.json",
  "CLAUDE.md",
  ".envrc",
  ".husky/",
  "lefthook.yml",
  ".lefthook.yml",
  // An exact entry can replace the directory that contains these settings.
  ".vscode",
  ".vscode/tasks.json",
  ".vscode/settings.json",
  ".circleci/",
  ".gitlab-ci.yml",
  ".buildkite/",
  ".pre-commit-config.yaml",
  ".devcontainer/",
] as const);

function matchesDefault(path: string) {
  const key = foldTreePath(path);
  return DEFAULT_HUMAN_REVIEW_PATHS.some((path) => {
    const pattern = foldTreePath(path);
    return pattern.endsWith("/")
      ? key === pattern.slice(0, -1) || key.startsWith(pattern)
      : key === pattern ||
          (path === AGENTS_INSTRUCTION_PATH && key.startsWith(pattern + "/"));
  });
}

export function matchDefaultHumanReviewPaths(paths: readonly string[]) {
  return paths.filter(matchesDefault);
}

export function supersedePathNeedsCaution(path: string) {
  const key = foldTreePath(path);
  const filename = key.split("/").at(-1);
  return (
    key.startsWith(".github/") ||
    filename === ".gitmodules" ||
    filename === ".gitattributes"
  );
}

export function isRepositoryControlPath(path: string) {
  const key = foldTreePath(path);
  const parts = key.split("/");
  const filename = parts.at(-1);
  return (
    key === ".github" ||
    key === "codeowners" ||
    key === "docs/codeowners" ||
    supersedePathNeedsCaution(path) ||
    filename === foldTreePath(AGENTS_INSTRUCTION_PATH) ||
    filename === "agents.override.md" ||
    filename === "claude.md" ||
    filename === "gemini.md" ||
    filename === ".cursorrules" ||
    parts.includes(".cursor") ||
    parts.includes(".gemini") ||
    parts.includes(".claude") ||
    parts.includes(".codex")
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
  enabled?: (base: string | null, head: string | null) => boolean;
  matchPaths?: (paths: readonly string[]) => readonly string[];
  privatePatterns?: () => readonly string[];
};

export function goalHumanReviewReader(
  directory: string,
  readPrivatePatterns: () => readonly string[],
): HumanReviewReader {
  const repository = join(directory, "repository.git");
  const matcher = (patterns: readonly string[]) => {
    const matchPrivate = humanReviewMatcher(patterns);
    return (paths: readonly string[]) => {
      const privatePaths = new Set(matchPrivate(paths));
      return paths.filter(
        (path) => matchesDefault(path) || privatePaths.has(path),
      );
    };
  };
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
    const patterns = readPrivatePatterns();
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
    const match = matcher(patterns);
    const paths = match(
      localDiffEmpty
        ? []
        : localGoalChangedPaths(repository, base, head, remoteBase),
    );
    if (remoteBase !== undefined)
      paths.push(...read(base, head).filter(matchesDefault));
    // A candidate can edit a protected file by restoring its Goal-base version.
    if (checkCandidate)
      paths.push(
        ...match(localGoalChangedPaths(repository, candidateBase, head)),
      );
    const matched = Object.freeze([...new Set(paths)].sort());
    cache.set(key, matched);
    if (cache.size > 32) cache.delete(cache.keys().next().value!);
    return matched;
  };
  read.privatePatterns = readPrivatePatterns;
  read.matchPaths = (paths) => matcher(readPrivatePatterns())(paths);
  read.enabled = (base, head) => {
    if (readPrivatePatterns().length) return true;
    if (!head) return false;
    try {
      return read(base, head).length > 0;
    } catch {
      return true;
    }
  };
  return read;
}
