import { ClaudeRunError } from "./claude-errors.ts";
import type { CredentialScanner } from "./credential-scan.ts";
import {
  boundedPathViolation,
  MAX_PATH_VIOLATIONS,
  type PathViolation,
} from "./path-violations.ts";
import { treePath } from "../git-integration.ts";
import { foldTreePath } from "../workspace-tree.ts";
import { allowsPath, scopePath } from "./model.ts";
import type { PathViolationReason } from "./path-violations.ts";

export const scopeGrowthReasons = {
  "human-review": "A human-review path or rule applies to the candidate.",
  protected: "The candidate changes a protected Check path.",
  deletion: "A regular file can be restored through Git.",
  "executable-mode":
    "Execution remains subject to the VM or a host-check approval.",
  "environment-key":
    "The active environment adapter rebuilds under its existing restrictions.",
  "many-grants": "The candidate needs a large number of path grants.",
  "goal-scope-outside": "The change is outside the Goal’s declared intent.",
  "unmarked-uniform-gate": "The uniform gate does not bind scope growth.",
} as const;

export type ScopeGrowthCategory = keyof typeof scopeGrowthReasons;
export type ScopeGrant = { path: string; categories: ScopeGrowthCategory[] };
export type ScopeChange = {
  path: string;
  newMode: string;
  oldMode?: string;
  target?: string | null | undefined;
};
export type ScopeGrowthFacts = {
  environmentKeys?: ReadonlySet<string>;
  collisions?: ReadonlySet<string>;
  typeChanges?: ReadonlySet<string>;
  protectedPaths?: ReadonlySet<string>;
  credentials?: ReadonlySet<string>;
};
export type ScopeGrowthPolicy = {
  disabled: boolean;
  humanRule: boolean;
  unmarkedUniformGate: boolean;
};

export function scopeCollisions(
  base: Iterable<string>,
  added: Iterable<string>,
) {
  const claims = new Map<string, string>();
  const collisions = new Set<string>();
  function claim(path: string) {
    const key = foldTreePath(path);
    const previous = claims.get(key);
    if (previous === undefined) claims.set(key, path);
    else if (previous !== path) collisions.add(key);
  }
  function claimPath(path: string) {
    claim(path);
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1))
      claim(path.slice(0, i));
  }
  for (const path of base) claimPath(path);
  const additions = [...added];
  for (const path of additions) claimPath(path);
  return new Set(
    additions.filter((path) => {
      const parts = foldTreePath(path).split("/");
      return parts.some((_, i) =>
        collisions.has(parts.slice(0, i + 1).join("/")),
      );
    }),
  );
}

/** Git reports directory swaps as additions and deletions of leaves. */
export function scopeTreeTypeChanges(
  base: ReadonlySet<string>,
  changes: readonly ScopeChange[],
) {
  const changedTypes = new Set<string>();
  const added = new Set(
    changes
      .filter(({ oldMode }) => !oldMode || oldMode === "000000")
      .map(({ path }) => path),
  );
  function checkAncestors(path: string, ancestors: ReadonlySet<string>) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      const parent = path.slice(0, i);
      if (ancestors.has(parent)) {
        changedTypes.add(path);
        changedTypes.add(parent);
      }
    }
  }
  for (const path of added) checkAncestors(path, base);
  for (const { path, newMode } of changes)
    if (newMode === "000000") checkAncestors(path, added);
  return changedTypes;
}

export function scopeStop(
  { path, oldMode = "000000", newMode }: ScopeChange,
  facts: ScopeGrowthFacts,
): PathViolationReason | undefined {
  if (facts.credentials?.has(path)) return "credential";
  const parts = foldTreePath(path).split("/");
  if (
    parts[0] === ".github" ||
    parts.some(
      (part) =>
        part === ".git" || part === ".gitmodules" || part === ".gitattributes",
    )
  )
    return "git-control";
  try {
    scopePath(path);
    treePath(path);
  } catch {
    return "invalid-path";
  }
  const kind = (mode: string) => mode.slice(0, 2);
  if (oldMode === "160000" || newMode === "160000") return "gitlink";
  if (
    facts.typeChanges?.has(path) ||
    (oldMode !== "000000" &&
      newMode !== "000000" &&
      kind(oldMode) !== kind(newMode))
  )
    return "type-change";
  if (oldMode === "120000" || newMode === "120000") return "symlink";
  if (
    [oldMode, newMode].some(
      (mode) => !["000000", "100644", "100755"].includes(mode),
    )
  )
    return "non-regular";
  if (facts.collisions?.has(path)) return "case-collision";
}

export function classifyScopeGrowth(
  changes: readonly ScopeChange[],
  goalPaths: readonly string[],
  facts: ScopeGrowthFacts,
  humanReview: ReadonlySet<string>,
  priorGrants: number,
  policyFor: (path: string) => ScopeGrowthPolicy,
  options?: { v2: true },
) {
  const grants: ScopeGrant[] = [];
  const denied: { path: string; reason: PathViolationReason }[] = [];
  for (const change of changes) {
    const { path, oldMode, newMode } = change;
    const stop = scopeStop(change, facts);
    const policy = stop ? undefined : policyFor(path);
    const reason =
      stop ??
      (options?.v2
        ? undefined
        : policy?.disabled
          ? "scope-growth-off"
          : humanReview.has(path)
            ? "human-review"
            : facts.protectedPaths?.has(path)
              ? "protected"
              : policy?.humanRule
                ? "human-rule"
                : undefined);
    if (reason) {
      denied.push({ path, reason });
      continue;
    }
    const categories: ScopeGrowthCategory[] = [];
    if (options?.v2) {
      if (humanReview.has(path) || policy?.humanRule)
        categories.push("human-review");
      if (facts.protectedPaths?.has(path)) categories.push("protected");
    }
    if (!allowsPath(goalPaths, path)) categories.push("goal-scope-outside");
    if (newMode === "000000") categories.push("deletion");
    if (
      ((!oldMode || oldMode === "000000" || oldMode === "100644") &&
        newMode === "100755") ||
      (oldMode === "100755" && newMode === "100644")
    )
      categories.push("executable-mode");
    if (facts.environmentKeys?.has(path)) categories.push("environment-key");
    if (priorGrants + changes.length > 16) categories.push("many-grants");
    if (policy?.unmarkedUniformGate) categories.push("unmarked-uniform-gate");
    grants.push({ path, categories });
  }
  return { grants, denied };
}

/** The path itself can contain a match even if its rejection was structural. */
export async function scopeViolations(
  changes: readonly ScopeChange[],
  reasons: ReadonlyMap<string, PathViolationReason>,
  scan: CredentialScanner,
): Promise<PathViolation[]> {
  const violations: PathViolation[] = [];
  for (const { path, oldMode, newMode } of changes) {
    const reason = reasons.get(path);
    if (!reason) continue;
    let displayPath = reason === "credential" ? "[withheld]" : path;
    try {
      await scan(path);
    } catch (error) {
      if (
        !(error instanceof ClaudeRunError) ||
        error.code !== "credential-leak"
      )
        throw error;
      displayPath = "[withheld]";
    }
    violations.push(
      boundedPathViolation(
        displayPath,
        oldMode === "120000" || newMode === "120000",
        reason,
      ),
    );
    if (violations.length === MAX_PATH_VIOLATIONS) break;
  }
  await scan(JSON.stringify(violations), ...violations.map(({ path }) => path));
  return violations;
}
