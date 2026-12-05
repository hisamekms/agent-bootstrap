import { escapeTerminalControls } from "./analysis.ts";

const reasons = [
  "outside-goal",
  "invalid-path",
  "git-control",
  "symlink",
  "gitlink",
  "type-change",
  "non-regular",
  "case-collision",
  "credential",
  "human-review",
  "protected",
  "human-rule",
  "scope-growth-off",
  "symlink-target",
  "candidate-denied",
] as const;
export type PathViolationReason = (typeof reasons)[number];
export type PathViolation = {
  path: string;
  symlink: boolean;
  reason?: PathViolationReason;
};
export const MAX_PATH_VIOLATIONS = 20;

/** Failure codes whose Task status records the paths that caused them. */
export function failureHasPaths(code: string | null | undefined) {
  return code === "path-violation" || code === "env-update-out-of-scope";
}
const maxPathLength = 256;

export function boundedPathViolation(
  path: string,
  symlink: boolean,
  reason?: PathViolationReason,
): PathViolation {
  const details = { symlink, ...(reason && { reason }) };
  let escaped = "";
  for (const character of path) {
    const piece =
      character === "\\" ? "\\\\" : escapeTerminalControls(character);
    if (escaped.length + piece.length > maxPathLength - 1)
      return { path: escaped + "…", ...details };
    escaped += piece;
  }
  return { path: escaped, ...details };
}

export function readPathViolations(
  value: unknown,
): PathViolation[] | undefined {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_PATH_VIOLATIONS
  )
    return;
  const paths: PathViolation[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return;
    const { path, symlink, reason } = item as Partial<PathViolation>;
    if (
      typeof path !== "string" ||
      path.length > maxPathLength ||
      typeof symlink !== "boolean" ||
      (reason !== undefined && !reasons.includes(reason))
    )
      return;
    if (escapeTerminalControls(path) !== path) return;
    paths.push({ path, symlink, ...(reason && { reason }) });
  }
  return paths;
}
