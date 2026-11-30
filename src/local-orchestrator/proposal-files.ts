import type { GitDiffFile } from "../git-integration.ts";
import { ClaudeRunError } from "./claude-errors.ts";
import {
  builtInCredentialScanner,
  credentialScanClean,
  maskCredentialSpans,
  maxCredentialMasks,
  proposalCredentialCheck,
  type CredentialScanner,
} from "./credential-scan.ts";
import { escapeTerminalControls } from "./display-text.ts";
import { allowsPath, ContractError } from "./model.ts";
import { credentialMaskMarker, withheldField } from "./proposal-screening.ts";
import type { OrchestratorStore } from "./store.ts";
import { localGit, pinnedDiff } from "./tasks.ts";

const KiB = 1024;
const pathLimit = 4 * KiB;
const patchLimit = 256 * KiB;
const contentLimit = 512 * KiB;
const listBudget = 768 * KiB;
const detailBudget = 900 * KiB;
const fileLimit = 2000;
const changedLineLimit = 20_000;
const missingMode = "000000";
const linkMode = "120000";

type FileStatus = "added" | "deleted" | "modified" | "type-changed";
type DisplayText = string | typeof withheldField;
type Binding = {
  id: string;
  digest: string;
  diffDigest: string;
  base: string;
  candidate: string;
};
type FileMetadata = {
  status: FileStatus;
  binary: boolean;
  symlink: boolean;
  renamedFrom?: string;
  renamedTo?: string;
  oldSize?: number;
  newSize?: number;
};
type FileEntry = FileMetadata & {
  path: DisplayText;
  added: number | null;
  removed: number | null;
  outOfScope: boolean;
  humanReview: boolean;
  withheld?: true;
};
export type ProposalFiles = Binding & {
  kind: "integration" | "host-check";
  files: FileEntry[];
  omitted: number;
};
export type ProposalFileDiff = Binding &
  FileMetadata & {
    path: string;
    oldTarget?: DisplayText;
    newTarget?: DisplayText;
    patch: DisplayText | null;
    patchBytes: number;
    truncated: boolean;
    masked: boolean;
  };
export type ProposalFileContent = Binding &
  Pick<FileMetadata, "status" | "binary" | "symlink"> & {
    path: string;
    size: number;
    content: DisplayText | null;
    truncated: boolean;
    masked: boolean;
    changedLines: number[];
  };

type PinnedFile = GitDiffFile & {
  hunks: string;
  hunkBytes: number;
  patchBytes: number;
  renamedFrom?: string;
  renamedTo?: string;
};
type Check = ReturnType<typeof proposalCredentialCheck>;

function diffMismatch(): never {
  throw new Error("Pinned diff metadata mismatch");
}

// Git C-quotes the entire prefixed path if any byte needs escaping.
function quoteGitPath(path: string) {
  if (!/[^ -~]|["\\]/u.test(path)) return path;
  const escapes: Record<number, string> = {
    7: "\\a",
    8: "\\b",
    9: "\\t",
    10: "\\n",
    11: "\\v",
    12: "\\f",
    13: "\\r",
    34: '\\"',
    92: "\\\\",
  };
  return (
    '"' +
    Array.from(
      Buffer.from(path),
      (byte) =>
        escapes[byte] ??
        (byte < 32 || byte >= 127
          ? "\\" + byte.toString(8).padStart(3, "0")
          : String.fromCharCode(byte)),
    ).join("") +
    '"'
  );
}

function bindSections(diff: Buffer, entries: GitDiffFile[]): PinnedFile[] {
  const sectionStart = "diff --git ";
  const sections: Buffer[] = [];
  for (let start = 0; start < diff.length;) {
    const next = diff.indexOf("\n" + sectionStart, start) + 1 || diff.length;
    sections.push(diff.subarray(start, next));
    start = next;
  }
  if (sections.length !== entries.length) diffMismatch();
  return entries.map((entry, i) => {
    const section = sections[i]!;
    const hunkStart = section.indexOf("\n@@ ");
    const header = section
      .subarray(0, hunkStart < 0 ? undefined : hunkStart)
      .toString("utf8");
    const [first, ...lines] = header.split("\n");
    if (
      first !==
      sectionStart +
        quoteGitPath("a/" + entry.path) +
        " " +
        quoteGitPath("b/" + entry.path)
    )
      diffMismatch();
    const indexes = lines.filter((line) => line.startsWith("index "));
    if (
      indexes.length > 1 ||
      (indexes.length === 1 &&
        !new RegExp(
          `^index ${entry.oldOid}\\.\\.${entry.newOid}(?: [0-7]{6})?$`,
        ).test(indexes[0]!))
    )
      diffMismatch();
    const hunks =
      hunkStart < 0 ? Buffer.alloc(0) : section.subarray(hunkStart + 1);
    return {
      ...entry,
      hunks: hunks.toString("utf8").toWellFormed(),
      hunkBytes: hunks.length,
      patchBytes: section.length,
    };
  });
}

function pairRenames(files: PinnedFile[]) {
  const deleted = new Map<string, PinnedFile>();
  for (const file of files)
    if (file.newMode === missingMode && !deleted.has(file.oldOid))
      deleted.set(file.oldOid, file);
  for (const file of files) {
    if (file.oldMode !== missingMode) continue;
    const from = deleted.get(file.newOid);
    if (from) {
      deleted.delete(file.newOid);
      file.renamedFrom = from.path;
      from.renamedTo = file.path;
    }
  }
}

async function loadProposal(
  store: OrchestratorStore,
  directory: string,
  id: string,
  scan?: CredentialScanner,
) {
  const proposal = store.getProposalDetails(id, {
    includeHostCheckReviewPaths: true,
  });
  if (proposal?.kind !== "integration" && proposal?.kind !== "host-check")
    return null;
  const { branch, base, candidate, digest: diffDigest } = proposal.content;
  const git = localGit(directory, branch);
  const diff = await pinnedDiff(git, proposal.content);
  const files = bindSections(
    Buffer.from(diff),
    await git.diffFiles(base, candidate),
  );
  pairRenames(files);
  const binding: Binding = {
    id,
    digest: proposal.digest,
    diffDigest,
    base,
    candidate,
  };
  return {
    proposal,
    git,
    files,
    binding,
    check: proposalCredentialCheck(
      scan ?? builtInCredentialScanner,
      binding.digest,
    ),
  };
}

type Loaded = NonNullable<Awaited<ReturnType<typeof loadProposal>>>;

function fileMetadata(file: PinnedFile) {
  const symlink = file.oldMode === linkMode || file.newMode === linkMode;
  const status: FileStatus =
    file.oldMode === missingMode
      ? "added"
      : file.newMode === missingMode
        ? "deleted"
        : (file.oldMode === linkMode) !== (file.newMode === linkMode)
          ? "type-changed"
          : "modified";
  return { status, symlink, binary: file.added === null };
}

function blobOids(file: PinnedFile) {
  return [
    ...(file.oldMode !== missingMode ? [file.oldOid] : []),
    ...(file.newMode !== missingMode ? [file.newOid] : []),
  ];
}

async function safePaths(check: Check, files: readonly PinnedFile[]) {
  const paths = [
    ...new Set(
      files.flatMap(({ path, renamedFrom, renamedTo }) =>
        [path, renamedFrom, renamedTo].filter(
          (value): value is string => value !== undefined,
        ),
      ),
    ),
  ];
  const results = await check(paths.map((path) => [path]));
  // Masking or escaping a path could make it select a different file.
  return new Set(
    paths.filter(
      (path, index) =>
        credentialScanClean(results[index]!) &&
        escapeTerminalControls(path) === path,
    ),
  );
}

function displayMetadata(
  file: PinnedFile,
  paths: Set<string>,
  sizes: Map<string, number>,
) {
  const { renamedFrom, renamedTo } = file;
  const canShowPath = paths.has(file.path);
  const oldSize =
    canShowPath && file.added === null ? sizes.get(file.oldOid) : undefined;
  const newSize =
    canShowPath && file.added === null ? sizes.get(file.newOid) : undefined;
  return {
    ...fileMetadata(file),
    ...(canShowPath &&
      renamedFrom &&
      paths.has(renamedFrom) && { renamedFrom }),
    ...(canShowPath && renamedTo && paths.has(renamedTo) && { renamedTo }),
    ...(oldSize !== undefined && { oldSize }),
    ...(newSize !== undefined && { newSize }),
  };
}

async function checkedReply<T>(
  check: Check,
  result: T,
  budget: number,
): Promise<T> {
  const serialized = JSON.stringify(result);
  if (Buffer.byteLength(serialized) > budget)
    throw new Error("Proposal file reply exceeds budget");
  const [scanned] = await check([[serialized]]);
  if (!credentialScanClean(scanned!))
    throw new ClaudeRunError("credential-leak");
  return result;
}

export async function proposalFiles(
  store: OrchestratorStore,
  directory: string,
  id: string,
  scan?: CredentialScanner,
): Promise<ProposalFiles | null> {
  const read = await loadProposal(store, directory, id, scan);
  if (!read) return null;
  const { proposal, binding, git, files, check } = read;
  const task = store.getTask(proposal.content.taskId);
  const goal = task && store.getGoal(task.content.goalId);
  if (!goal) throw new Error("Missing proposal Goal scope");
  const reviewPaths = new Set(
    proposal.kind === "integration"
      ? [
          ...(proposal.humanReviewPaths ?? []),
          ...(proposal.content.symlinks ?? []),
        ]
      : [
          ...(proposal.hostCheckHumanReviewPaths ?? []),
          ...proposal.content.hostCheck.protectedPaths,
        ],
  );
  const ordered = files
    .map((file) => ({
      file,
      outOfScope: !allowsPath(goal.content.scope.paths, file.path),
      humanReview:
        reviewPaths.has(file.path) ||
        (proposal.kind === "integration" && fileMetadata(file).symlink),
    }))
    .sort(
      (a, b) =>
        Number(b.outOfScope || b.humanReview) -
        Number(a.outOfScope || a.humanReview),
    )
    .slice(0, fileLimit);
  const paths = await safePaths(
    check,
    ordered.map(({ file }) => file),
  );
  const sizes = await git.blobSizes(
    ordered.flatMap(({ file }) =>
      paths.has(file.path) && file.added === null ? blobOids(file) : [],
    ),
  );
  const result: ProposalFiles = {
    ...binding,
    kind: proposal.kind,
    files: [],
    omitted: files.length,
  };
  let bytes = Buffer.byteLength(JSON.stringify(result));
  for (const { file, outOfScope, humanReview } of ordered) {
    const entry: FileEntry = {
      ...displayMetadata(file, paths, sizes),
      outOfScope,
      humanReview,
      added: file.added,
      removed: file.removed,
      ...(paths.has(file.path)
        ? { path: file.path }
        : { path: withheldField, withheld: true }),
    };
    bytes +=
      Buffer.byteLength(JSON.stringify(entry)) +
      Number(result.files.length > 0);
    if (bytes > listBudget) break;
    result.files.push(entry);
  }
  result.omitted -= result.files.length;
  return checkedReply(check, result, listBudget);
}

async function selectFile(read: Loaded | null, path: string) {
  if (!read) return null;
  const file = read.files.find((entry) => entry.path === path);
  if (!file) return null;
  const paths = await safePaths(read.check, [file]);
  return paths.has(path) ? { ...read, file, paths } : null;
}

function filePath(value: unknown) {
  if (typeof value !== "string" || Buffer.byteLength(value) > pathLimit)
    throw new ContractError();
  return value;
}

function retainPatchMarkers(raw: string, spans: readonly [number, number][]) {
  let text = "";
  let offset = 0;
  for (const [start, end] of spans) {
    text += raw.slice(offset, start);
    if ((start === 0 || raw[start - 1] === "\n") && /[+-]/.test(raw[start]!))
      text += raw[start];
    text += credentialMaskMarker;
    offset = end;
  }
  return text + raw.slice(offset);
}

async function screenText(check: Check, raw: string, patch = false) {
  const [result] = await check([[raw]]);
  if (credentialScanClean(result!)) return { value: raw, masked: false };
  const matches = result?.[0];
  const masked =
    matches &&
    matches.length <= maxCredentialMasks &&
    maskCredentialSpans(raw, matches);
  if (!masked) return { value: withheldField, masked: false };
  const value = patch ? retainPatchMarkers(raw, masked.spans) : masked.text;
  const [recheck] = await check([[value]]);
  return {
    value: credentialScanClean(recheck!) ? value : withheldField,
    masked: true,
  };
}

function escapeLine(line: string) {
  return line.split("\t").map(escapeTerminalControls).join("\t");
}

async function displayText(
  check: Check,
  raw: string,
  byteLimit: number,
  jsonLimit: number,
  patch = false,
  endAtLine = false,
) {
  const { value, masked } = await screenText(check, raw, patch);
  if (typeof value !== "string")
    return { text: value, masked, truncated: false };
  let bytes = 0;
  let jsonBytes = 0;
  const lines: string[] = [];
  let truncated = false;
  for (const line of value.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const source = line[0];
    const escaped =
      escapeLine(source.slice(0, source.endsWith("\n") ? -1 : undefined)) +
      (source.endsWith("\n") ? "\n" : "");
    bytes += Buffer.byteLength(escaped);
    jsonBytes += Buffer.byteLength(JSON.stringify(escaped)) - 2;
    if (
      bytes > byteLimit ||
      jsonBytes > jsonLimit ||
      (endAtLine && !source.endsWith("\n"))
    ) {
      truncated = true;
      break;
    }
    lines.push(escaped);
  }
  const text = lines.join("");
  const [result] = await check([[text]]);
  return {
    text: credentialScanClean(result!) ? text : withheldField,
    masked,
    truncated,
  };
}

export async function proposalFileDiff(
  store: OrchestratorStore,
  directory: string,
  id: string,
  value: unknown,
  scan?: CredentialScanner,
): Promise<ProposalFileDiff | null> {
  const path = filePath(value);
  const read = await selectFile(
    await loadProposal(store, directory, id, scan),
    path,
  );
  if (!read) return null;
  const { file, git, check, binding, paths } = read;
  const sizes = await git.blobSizes(file.added === null ? blobOids(file) : []);
  const result: ProposalFileDiff = {
    ...binding,
    ...displayMetadata(file, paths, sizes),
    path,
    patch: null,
    patchBytes: file.patchBytes,
    truncated: false,
    masked: false,
  };
  for (const [field, mode, oid] of [
    ["oldTarget", file.oldMode, file.oldOid],
    ["newTarget", file.newMode, file.newOid],
  ] as const) {
    if (mode !== linkMode) continue;
    const { bytes, size } = await git.blobPrefix(oid, pathLimit);
    if (size > pathLimit) {
      result[field] = withheldField;
      continue;
    }
    const target = await displayText(
      check,
      bytes.toString("utf8"),
      24 * KiB,
      48 * KiB,
    );
    result[field] = target.text;
    result.masked ||= target.masked;
  }
  if (!result.binary) {
    const budget =
      detailBudget - Buffer.byteLength(JSON.stringify(result)) - 64;
    const patch = await displayText(
      check,
      file.hunks,
      patchLimit,
      budget,
      true,
    );
    result.patch = patch.text;
    result.truncated = patch.truncated || file.hunkBytes > patchLimit;
    result.masked ||= patch.masked;
  }
  return checkedReply(check, result, detailBudget);
}

function changedLines(hunks: string) {
  const changed: number[] = [];
  let next = 0;
  for (const [line] of hunks.matchAll(/[^\n]+/g)) {
    switch (line[0]) {
      case "@": {
        const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (!header) diffMismatch();
        next = Number(header[1]);
        if (!Number.isSafeInteger(next)) diffMismatch();
        break;
      }
      case "+":
        if (!Number.isSafeInteger(next) || next < 1) diffMismatch();
        changed.push(next++);
        if (changed.length === changedLineLimit) return changed;
        break;
      case " ":
        next++;
        break;
    }
  }
  return changed;
}

export async function proposalFileContent(
  store: OrchestratorStore,
  directory: string,
  id: string,
  value: unknown,
  scan?: CredentialScanner,
): Promise<ProposalFileContent | null> {
  const path = filePath(value);
  const read = await selectFile(
    await loadProposal(store, directory, id, scan),
    path,
  );
  if (!read) return null;
  const { file, git, check, binding } = read;
  const result: ProposalFileContent = {
    ...binding,
    ...fileMetadata(file),
    path,
    size: 0,
    content: null,
    truncated: false,
    masked: false,
    changedLines: [],
  };
  if (result.status !== "deleted") {
    const { bytes, size } = await git.blobPrefix(
      file.newOid,
      result.binary ? 0 : contentLimit,
    );
    result.size = size;
    if (!result.binary) {
      // Drop the final partial line when the byte cap may have cut a credential.
      const capped = size > bytes.length;
      result.changedLines = changedLines(file.hunks);
      const budget =
        detailBudget - Buffer.byteLength(JSON.stringify(result)) - 64;
      const view = await displayText(
        check,
        bytes.toString("utf8").toWellFormed(),
        contentLimit,
        budget,
        false,
        capped,
      );
      result.content = view.text;
      result.truncated = capped || view.truncated;
      result.masked = view.masked;
    }
  }
  return checkedReply(check, result, detailBudget);
}
