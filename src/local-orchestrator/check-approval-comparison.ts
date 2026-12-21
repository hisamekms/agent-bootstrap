import { gradingInputPatch } from "./check-inputs.ts";

export type CheckApprovalComparison = {
  approvalId: string;
  previousHead: string;
  previousDigest: string | null;
  currentDigest: string | null;
  reason:
    | "approval-subject-changed"
    | "approval-subject-unavailable"
    | "approval-already-lapsed"
    | "approval-carry-over-disabled";
  changedPaths: readonly string[];
  patch: string | null;
  omitted: boolean;
};

export async function checkApprovalComparison(
  gitDir: string,
  head: string,
  evidence: Omit<CheckApprovalComparison, "changedPaths" | "patch" | "omitted">,
  paths: readonly string[],
  incomplete = false,
): Promise<CheckApprovalComparison> {
  const changedPaths = [];
  let bytes = 0;
  for (const path of [...new Set(paths)].sort()) {
    bytes += Buffer.byteLength(JSON.stringify(path)) + 1;
    if (bytes > 16 * 1024) {
      incomplete = true;
      break;
    }
    changedPaths.push(path);
  }
  const patch = changedPaths.length
    ? ((
        await gradingInputPatch(
          gitDir,
          evidence.previousHead,
          head,
          changedPaths,
        ).catch(() => null)
      )?.toString("utf8") ?? null)
    : null;
  const fits =
    patch !== null && Buffer.byteLength(JSON.stringify(patch)) <= 32 * 1024;
  return {
    ...evidence,
    changedPaths,
    patch: fits ? patch : null,
    omitted: incomplete || (changedPaths.length > 0 && !fits),
  };
}

export function checkApprovalComparisonAudit({
  changedPaths,
  patch: _patch,
  omitted,
  ...comparison
}: CheckApprovalComparison) {
  return { ...comparison, changedPathCount: changedPaths.length, omitted };
}
