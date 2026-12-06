import { gitDiffSections, quoteGitPath } from "./git-integration.ts";
import { MICROSANDBOX_LIMITS } from "./microsandbox.ts";
import type { SandboxFile } from "./sandbox-runtime.ts";

const summaryLimit = 64 * 1024;
// Leave room for the host-owned research MCP configuration.
const reviewBytes = MICROSANDBOX_LIMITS.workspaceBytes - 1024;
const reviewCount = MICROSANDBOX_LIMITS.files - 1;

type Change = {
  path: string;
  status: string;
  diffDelivered: boolean;
  diff?: string;
};
type PathList = { changes: Change[]; bytes: number };
const numberedFile = (directory: string, index: number, extension: string) =>
  `${directory}/${String(index + 1).padStart(4, "0")}.${extension}`;

export function candidateReviewFiles(input: {
  base: string;
  candidate: string;
  checkout?: true;
  baseCheckout?: true;
  /** Why the base tree was not delivered, when a build was attempted. */
  baseCheckoutUnavailable?: string;
  paths: readonly string[];
  diff: Uint8Array;
  otherFiles: readonly SandboxFile[];
}) {
  const {
    base,
    candidate,
    checkout,
    baseCheckout,
    baseCheckoutUnavailable,
    paths,
    diff,
    otherFiles,
  } = input;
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
  const entries = paths.map((path, index) => {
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
    const change: Change = { path, status, diffDelivered: false };
    return {
      change,
      entryBytes: Buffer.byteLength(JSON.stringify(change)),
      parts,
      patchBytes: parts?.reduce((sum, part) => sum + part.length, 0) ?? 0,
      diffPath: numberedFile("candidate-diff", index, "diff"),
    };
  });

  const summary = {
    base,
    candidate,
    ...(checkout && { checkout: "/workspace" }),
    ...(baseCheckout && { baseCheckout: "/workspace-base" }),
    ...(!baseCheckout &&
      baseCheckoutUnavailable && {
        baseCheckoutUnavailable: { reason: baseCheckoutUnavailable },
      }),
    changes: [] as Change[],
    fullDiff: false,
    omitted: undefined as number | undefined,
    pathFiles: undefined as string[] | undefined,
  };
  const summaryBytes = Buffer.byteLength(JSON.stringify(summary));
  const omissionBytes = Buffer.byteLength(`,"omitted":${paths.length}`);
  const inlineLimit = Math.min(summaryLimit, remaining) - summaryBytes;
  // Pack with diffDelivered: false, the longer of the two values.
  const refBytes = (path: string) => Buffer.byteLength(`,"diff":"${path}"`);
  const packInline = (limit: number) => {
    const list: PathList = { changes: [], bytes: 0 };
    for (const { change, entryBytes } of entries) {
      const size = entryBytes + Number(list.changes.length > 0);
      if (list.bytes + size > limit) break;
      list.changes.push(change);
      list.bytes += size;
    }
    return list;
  };

  const canDeliverFull = (used: number, pathFiles: number) =>
    slots > pathFiles + 1 &&
    bytes.length <= fileBytes &&
    used + bytes.length <= remaining;
  const referenceReserve = entries
    .filter(({ patchBytes }) => patchBytes > 0 && patchBytes <= fileBytes)
    .slice(0, Math.max(0, slots - 1))
    .reduce((sum, { diffPath }) => sum + refBytes(diffPath), 0);
  const packChunks = (referenceBytes: number, extraSummaryBytes = 0) => {
    const chunks: (PathList & { path: string })[] = [];
    let listed = 0;
    let used = summaryBytes + extraSummaryBytes + ',"pathFiles":[]'.length;
    for (const { change, entryBytes } of entries) {
      let chunk = chunks.at(-1);
      if (!chunk || chunk.bytes + 1 + entryBytes > fileBytes - referenceBytes) {
        const path = numberedFile("candidate-paths", chunks.length, "json");
        // The new path reference and the chunk's array brackets.
        const overhead =
          Buffer.byteLength(JSON.stringify(path)) +
          Number(chunks.length > 0) +
          2;
        if (
          chunks.length + 1 >= slots ||
          entryBytes + 2 > fileBytes - referenceBytes ||
          used + overhead + entryBytes > remaining
        )
          break;
        chunk = { path, changes: [], bytes: 2 };
        chunks.push(chunk);
        used += overhead;
      }
      const size = entryBytes + Number(chunk.changes.length > 0);
      if (used + size > remaining) break;
      chunk.changes.push(change);
      chunk.bytes += size;
      used += size;
      listed++;
    }
    return { chunks, listed, used };
  };

  let inline = packInline(inlineLimit);
  let chunks: ReturnType<typeof packChunks>["chunks"] = [];
  let listed = inline.changes.length;
  let used = summaryBytes + inline.bytes;
  if (
    listed < paths.length ||
    (!canDeliverFull(used, 0) &&
      inline.bytes + referenceReserve > inlineLimit &&
      slots > 2)
  ) {
    let packed = packChunks(0);
    if (packed.listed === paths.length) {
      // Reserve room for references without sacrificing a full diff or the
      // last available patch slot.
      if (
        !canDeliverFull(packed.used, packed.chunks.length) &&
        referenceReserve
      ) {
        const reserved = packChunks(referenceReserve);
        if (
          reserved.listed === paths.length &&
          reserved.chunks.length + 1 < slots
        )
          packed = reserved;
      }
    } else if (listed < paths.length) {
      // Neither layout can carry the complete list. Make space for the
      // omission count before choosing the larger partial list.
      inline = packInline(inlineLimit - omissionBytes);
      listed = inline.changes.length;
      used = summaryBytes + omissionBytes + inline.bytes;
      packed = packChunks(0, omissionBytes);
    }
    if (
      packed.listed > listed ||
      (packed.listed === paths.length &&
        paths.length > 0 &&
        packed.chunks.length + 1 < slots)
    ) {
      ({ chunks, listed, used } = packed);
      summary.pathFiles = chunks.map(({ path }) => path);
    }
  }
  const omitted = paths.length - listed;
  summary.omitted = omitted || undefined;
  if (chunks.length === 0) summary.changes = inline.changes;
  summary.fullDiff = canDeliverFull(used, chunks.length);

  const diffs: SandboxFile[] = [];
  if (summary.fullDiff) {
    for (let index = 0; index < listed; index++)
      entries[index]!.change.diffDelivered = true;
    diffs.push({ path: "candidate.diff", bytes });
  } else {
    let index = 0;
    for (const list of chunks.length ? chunks : [inline]) {
      const limit = chunks.length
        ? fileBytes
        : inlineLimit - (omitted ? omissionBytes : 0);
      for (const change of list.changes) {
        if (diffs.length + chunks.length + 1 >= slots) break;
        const { parts, patchBytes, diffPath } = entries[index++]!;
        // Switching diffDelivered from false to true saves one byte.
        const extra = refBytes(diffPath) - 1;
        if (
          !parts ||
          patchBytes > fileBytes ||
          list.bytes + extra > limit ||
          used + extra + patchBytes > remaining
        )
          continue;
        change.diff = diffPath;
        change.diffDelivered = true;
        list.bytes += extra;
        used += extra + patchBytes;
        diffs.push({
          path: diffPath,
          bytes:
            parts.length === 1 ? parts[0]! : Buffer.concat(parts, patchBytes),
        });
      }
    }
  }
  const files: SandboxFile[] =
    slots < 1 || summaryBytes + (omitted ? omissionBytes : 0) > remaining
      ? []
      : [
          {
            path: "candidate.summary.json",
            bytes: Buffer.from(JSON.stringify(summary)),
          },
          ...chunks.map(({ path, changes }) => ({
            path,
            bytes: Buffer.from(JSON.stringify(changes)),
          })),
          ...diffs,
        ];
  // Nothing delivered: every path is unseen, so callers fail closed.
  if (!files.length)
    return { files, omitted: Math.max(paths.length, 1), completeDiff: false };
  return {
    files,
    omitted,
    completeDiff: summary.fullDiff || diffs.length === paths.length,
  };
}
