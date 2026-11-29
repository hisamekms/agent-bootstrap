import { LocalGitIntegration } from "../git-integration.ts";

export function slashlessDirectories(
  paths: readonly string[],
  treePaths: Iterable<string>,
): string[] {
  const candidates = new Set(paths.filter((path) => !path.endsWith("/")));
  if (candidates.size === 0) return [];
  const directories = new Set<string>();
  for (const path of treePaths) {
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
      const prefix = path.slice(0, i);
      if (candidates.has(prefix)) directories.add(prefix);
    }
    if (directories.size === candidates.size) break;
  }
  return [...candidates].filter((path) => directories.has(path));
}

export class ScopePathError extends Error {
  readonly code = "directory-path";
  readonly paths: readonly string[];

  constructor(paths: readonly string[], commit: string) {
    const names = paths.map((path) => JSON.stringify(path)).join(", ");
    const fixed = paths.map((path) => JSON.stringify(`${path}/`)).join(", ");
    super(
      `${paths.length === 1 ? "Path" : "Paths"} ${names} ${paths.length === 1 ? "is a directory" : "are directories"} in commit ${commit.slice(0, 12)}. Add a trailing "/" (${fixed}) to grant files under ${paths.length === 1 ? "it" : "them"}. A path without a trailing "/" matches only that exact path.`,
    );
    this.paths = paths;
  }
}

export type ScopeTreeReader = (
  commit: string,
) => Promise<readonly string[] | null>;

export async function assertNoSlashlessDirectories(
  paths: readonly string[],
  commit: string | null,
  readTree: ScopeTreeReader | undefined,
): Promise<void> {
  if (commit === null || !readTree || paths.every((path) => path.endsWith("/")))
    return;
  let tree: readonly string[] | null;
  try {
    tree = await readTree(commit);
  } catch {
    tree = null;
  }
  // An unreadable tree must not stall proposals. Exact matching and the
  // fail-closed integration path check still apply.
  if (tree === null) return;
  const directories = slashlessDirectories(paths, tree);
  if (directories.length > 0) throw new ScopePathError(directories, commit);
}

export function gitScopeTreeReader(repository: string): ScopeTreeReader {
  return async (commit) => {
    try {
      return (await LocalGitIntegration.committedTree(repository, commit))
        .paths;
    } catch {
      return null;
    }
  };
}
