import type { GoalDependency } from "./store.ts";

export const MISSING_GOAL_DEPENDENCY = "依存先が見つかりません";

export function goalDependencySummary(
  dependencies: readonly GoalDependency[],
): { goalDependencyMissing?: true; waitingForGoals?: string[] } {
  if (dependencies.some(({ status }) => status === "missing"))
    return { goalDependencyMissing: true };
  const waitingForGoals = dependencies.flatMap((entry) =>
    entry.status !== "missing" && entry.status !== "done" && !entry.released
      ? [entry.ref]
      : [],
  );
  return waitingForGoals.length ? { waitingForGoals } : {};
}

/** A fresh global pattern per call, so callers never share `lastIndex`. */
export function terminalControlPattern(): RegExp {
  return /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
}
export function bidiControlPattern(): RegExp {
  return /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
}
export function escapeTerminalControls(text: string): string {
  return text.replace(terminalControlPattern(), (character) =>
    character
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
}

const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// Paths are pasted into an unknown shell (POSIX, fish, ...). Only characters
// that no common shell treats specially are emitted, and nothing is quoted.
const shellSafePath = /^[A-Za-z0-9._/@+=,-]+$/;

export const GIT_DIFF_PATHS_OMITTED = "パスに特殊な文字があるため省略";

/**
 * A copyable `git diff` command for an operator, or null when the commits are
 * not full lowercase object IDs. Candidate-controlled paths are listed only
 * when every path is shell-safe unquoted; otherwise all paths are dropped and
 * a separate note line comes first.
 */
export function gitDiffCommand(
  base: string,
  head: string,
  paths: readonly string[],
): string | null {
  if (!fullSha.test(base) || !fullSha.test(head)) return null;
  const listed = paths.every(
    (path) => shellSafePath.test(path) && !path.startsWith("-"),
  );
  const command = ["git diff", base, head, "--", ...(listed ? paths : [])].join(
    " ",
  );
  return listed ? command : `${GIT_DIFF_PATHS_OMITTED}\n${command}`;
}
