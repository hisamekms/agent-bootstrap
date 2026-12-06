import { gitDiffSections, quoteGitPath } from "./git-integration.ts";
import { MICROSANDBOX_LIMITS } from "./microsandbox.ts";
import type { SandboxFile } from "./sandbox-runtime.ts";

const summaryLimit = 64 * 1024;
// Leave room for the host-owned research MCP configuration.
const reviewBytes = MICROSANDBOX_LIMITS.workspaceBytes - 1024;
const reviewCount = MICROSANDBOX_LIMITS.files - 1;

export function candidateReviewFiles(input: {
  base: string;
  candidate: string;
  checkout?: true;
  paths: readonly string[];
  diff: Uint8Array;
  otherFiles: readonly SandboxFile[];
}): SandboxFile[] {
  const { base, candidate, checkout, paths, diff, otherFiles } = input;
  const { fileBytes } = MICROSANDBOX_LIMITS;
  const remaining =
    reviewBytes -
    otherFiles.reduce((sum, file) => sum + file.bytes.byteLength, 0);
  const slots = reviewCount - otherFiles.length;
  const bytes = Buffer.from(diff.buffer, diff.byteOffset, diff.byteLength);
  const patches = new Map<string, Buffer[]>();
  for (const section of gitDiffSections(bytes)) {
    const newline = section.indexOf(10);
    if (newline < 0) continue;
    const header = section.toString("ascii", 0, newline);
    const parts = patches.get(header);
    if (parts) parts.push(section);
    else patches.set(header, [section]);
  }
  const summary = {
    base,
    candidate,
    ...(checkout && { checkout: "/workspace" }),
    changes: [] as { path: string; status: string; diff?: string }[],
    fullDiff: false,
    omitted: paths.length,
  };
  const fullDiff =
    slots >= 2 &&
    bytes.length <= fileBytes &&
    bytes.length + Buffer.byteLength(JSON.stringify(summary)) <= remaining;
  summary.fullDiff = fullDiff;
  // Reserve the longest form of the omission count while building the summary.
  let summaryBytes = Buffer.byteLength(JSON.stringify(summary));
  const delivered: SandboxFile[] = [];
  const summaryBudget = Math.min(
    summaryLimit,
    remaining - (fullDiff ? bytes.length : 0),
  );
  const listedPatches: (Buffer[] | undefined)[] = [];
  for (const path of paths) {
    const parts = patches.get(
      `diff --git ${quoteGitPath("a/" + path)} ${quoteGitPath("b/" + path)}`,
    );
    const first = parts?.[0];
    const modeStart = first ? first.indexOf(10) + 1 : 0;
    const modeHeader = first?.toString("ascii", modeStart, modeStart + 18);
    // A regular file replacing a symlink (or vice versa) has two sections.
    const status =
      parts && parts.length > 1
        ? "type-changed"
        : modeHeader?.startsWith("new file mode ")
          ? "added"
          : modeHeader?.startsWith("deleted file mode ")
            ? "deleted"
            : "modified";
    const change = { path, status };
    const size =
      Buffer.byteLength(JSON.stringify(change)) +
      Number(summary.changes.length > 0);
    if (summaryBytes + size > summaryBudget) break;
    summary.changes.push(change);
    listedPatches.push(parts);
    summaryBytes += size;
  }
  if (!fullDiff) {
    let patchBytes = 0;
    for (const [index, change] of summary.changes.entries()) {
      if (delivered.length + 1 >= slots) break;
      const parts = listedPatches[index];
      if (!parts) continue;
      const size = parts.reduce((sum, part) => sum + part.length, 0);
      if (size > fileBytes) continue;
      const path = `candidate-diff/${String(index + 1).padStart(4, "0")}.diff`;
      const extra = Buffer.byteLength(`,"diff":"${path}"`);
      if (
        summaryBytes + extra > summaryBudget ||
        summaryBytes + extra + patchBytes + size > remaining
      )
        continue;
      change.diff = path;
      summaryBytes += extra;
      patchBytes += size;
      delivered.push({
        path,
        bytes: parts.length === 1 ? parts[0]! : Buffer.concat(parts, size),
      });
    }
  }
  const omitted = paths.length - summary.changes.length;
  const summaryFile = {
    path: "candidate.summary.json",
    bytes: Buffer.from(
      JSON.stringify({ ...summary, omitted: omitted || undefined }),
    ),
  };
  return [
    summaryFile,
    ...(fullDiff ? [{ path: "candidate.diff", bytes }] : delivered),
  ];
}
