import { blobPrefixLimit, type GitDiffFile } from "../git-integration.ts";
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
const listBudget = 640 * KiB;
const detailBudget = 768 * KiB;
const fileLimit = 2000;
const changedLineLimit = 20_000;
const missingMode = "000000";
const linkMode = "120000";
const emptyBlob = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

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
  oldMode: string;
  newMode: string;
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
  scopeGrant?: ReturnType<
    OrchestratorStore["taskScopeGrants"]
  >[number]["categories"];
  withheld?: true;
  escapedPath?: true;
};
export type ProposalFiles = Binding & {
  kind: "integration" | "host-check";
  files: FileEntry[];
  omitted: number;
};
type TextFlags = { crlf?: true; invalidUtf8?: true };

export type ProposalFileDiff = Binding &
  TextFlags &
  FileMetadata & {
    path: string;
    oldTarget?: DisplayText;
    newTarget?: DisplayText;
    patch: DisplayText;
    patchBytes: number;
    truncated: boolean;
    masked: boolean;
  };
export type ProposalFileContent = Binding &
  TextFlags &
  Pick<
    FileMetadata,
    "status" | "binary" | "symlink" | "oldMode" | "newMode"
  > & {
    path: string;
    size: number;
    content: DisplayText | null;
    truncated: boolean;
    masked: boolean;
    changedLines: number[];
    tooLarge?: true;
  };

type PinnedFile = GitDiffFile & {
  invalidUtf8: boolean;
  sectionOffset: number;
  hunkOffset: number;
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

function decodeText(bytes: Uint8Array) {
  try {
    return {
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes,
      ),
      invalidUtf8: false,
    };
  } catch {
    return {
      text: Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      ).toString("utf8"),
      invalidUtf8: true,
    };
  }
}

function bindSections(
  diff: Buffer,
  wholeText: string,
  entries: GitDiffFile[],
): PinnedFile[] {
  const sectionStart = "diff --git ";
  const sections: Buffer[] = [];
  for (let start = 0; start < diff.length;) {
    const next = diff.indexOf("\n" + sectionStart, start) + 1 || diff.length;
    sections.push(diff.subarray(start, next));
    start = next;
  }
  if (sections.length !== entries.length) diffMismatch();
  let offset = 0;
  const files = entries.map((entry, i) => {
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
      (entry.oldOid !== entry.newOid && indexes.length !== 1) ||
      (indexes.length === 1 &&
        !new RegExp(
          `^index ${entry.oldOid}\\.\\.${entry.newOid}(?: [0-7]{6})?$`,
        ).test(indexes[0]!))
    )
      diffMismatch();
    const hunks =
      hunkStart < 0 ? Buffer.alloc(0) : section.subarray(hunkStart + 1);
    const decoded = decodeText(hunks);
    const sectionOffset = offset;
    const hunkOffset = offset + header.length + Number(hunkStart >= 0);
    offset = hunkOffset + decoded.text.length;
    if (wholeText.slice(hunkOffset, offset) !== decoded.text) diffMismatch();
    return {
      sectionOffset,
      hunkOffset,
      ...entry,
      hunks: decoded.text,
      invalidUtf8: decoded.invalidUtf8,
      hunkBytes: hunks.length,
      patchBytes: section.length,
    };
  });
  if (offset !== wholeText.length) diffMismatch();
  return files;
}

function pairRenames(files: PinnedFile[]) {
  const deleted = new Map<string, PinnedFile[]>();
  const key = (mode: string, oid: string) => mode + ":" + oid;
  for (const file of files) {
    if (file.newMode !== missingMode || file.oldOid === emptyBlob) continue;
    const match = key(file.oldMode, file.oldOid);
    const candidates = deleted.get(match) ?? [];
    candidates.push(file);
    deleted.set(match, candidates);
  }
  // Pop one deletion per addition, preserving Git's file order.
  for (const candidates of deleted.values()) candidates.reverse();
  for (const file of files) {
    if (file.oldMode !== missingMode) continue;
    const from = deleted.get(key(file.newMode, file.newOid))?.pop();
    if (from) {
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
  const diff = Buffer.from(await pinnedDiff(git, proposal.content));
  const { text: wholeText } = decodeText(diff);
  const files = bindSections(
    diff,
    wholeText,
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
    wholeText,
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
  return {
    status,
    symlink,
    binary: file.added === null,
    oldMode: file.oldMode,
    newMode: file.newMode,
  };
}

function blobOids(file: PinnedFile) {
  return [
    ...(file.oldMode !== missingMode ? [file.oldOid] : []),
    ...(file.newMode !== missingMode ? [file.newOid] : []),
  ];
}

async function safePaths(check: Check, files: readonly PinnedFile[]) {
  const paths = files.map(({ path }) => path);
  const escaped = paths.map((path) =>
    escapeTerminalControls(escapeIgnorableCodePoints(path)),
  );
  const counts = new Map<string, number>();
  for (const path of escaped) counts.set(path, (counts.get(path) ?? 0) + 1);
  const results = await check(paths.map((path) => [path]));
  const safe = new Map<string, string>();
  for (const [index, path] of paths.entries()) {
    const display = escaped[index]!;
    if (
      counts.get(display) === 1 &&
      Buffer.byteLength(display) <= pathLimit &&
      credentialScanClean(results[index]!)
    )
      safe.set(path, display);
  }
  const recheck = [...safe].filter(([path, display]) => path !== display);
  const scanned = await check(recheck.map(([, display]) => [display]));
  for (const [index, [path]] of recheck.entries())
    if (!credentialScanClean(scanned[index]!)) safe.delete(path);
  return safe;
}

function displayMetadata(
  file: PinnedFile,
  paths: Map<string, string>,
  sizes: Map<string, number>,
) {
  const canShowPath = paths.has(file.path);
  const renamedFrom = file.renamedFrom && paths.get(file.renamedFrom);
  const renamedTo = file.renamedTo && paths.get(file.renamedTo);
  const oldSize =
    canShowPath && file.added === null ? sizes.get(file.oldOid) : undefined;
  const newSize =
    canShowPath && file.added === null ? sizes.get(file.newOid) : undefined;
  return {
    ...fileMetadata(file),
    ...(canShowPath && renamedFrom && { renamedFrom }),
    ...(canShowPath && renamedTo && { renamedTo }),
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
  const paths = await safePaths(check, files);
  const grants = new Map(
    store
      .taskScopeGrants(proposal.content.taskId, proposal.content)
      .map(({ path, categories }) => [path, categories] as const),
  );
  const ordered = files
    .map((file) => ({
      file,
      outOfScope: !allowsPath(goal.content.scope.paths, file.path),
      humanReview: reviewPaths.has(file.path) || fileMetadata(file).symlink,
    }))
    .sort(
      (a, b) =>
        Number(b.outOfScope || b.humanReview || !paths.has(b.file.path)) -
          Number(a.outOfScope || a.humanReview || !paths.has(a.file.path)) ||
        Number(grants.has(b.file.path)) - Number(grants.has(a.file.path)),
    )
    .slice(0, fileLimit);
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
    const path = paths.get(file.path);
    const scopeGrant = path === undefined ? undefined : grants.get(file.path);
    const entry: FileEntry = {
      ...displayMetadata(file, paths, sizes),
      outOfScope,
      humanReview,
      ...(scopeGrant && { scopeGrant }),
      added: file.added,
      removed: file.removed,
      ...(path !== undefined
        ? { path, ...(path !== file.path && { escapedPath: true }) }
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
  const paths = await safePaths(read.check, read.files);
  const file = read.files.find((entry) => paths.get(entry.path) === path);
  if (!file) return null;
  const screening = await screenDiff(read.check, read.wholeText, file);
  return { ...read, file, paths, screening };
}

async function screenDiff(
  check: Check,
  wholeText: string,
  file: PinnedFile,
): Promise<DiffScreen> {
  const released: DiffScreen = { patch: true, content: [] };
  const withheld: DiffScreen = { patch: false, content: null };
  const [whole] = await check([[wholeText]]);
  if (credentialScanClean(whole!)) return released;
  const matches = whole?.[0];
  if (!matches) return withheld;
  const end = file.hunkOffset + file.hunks.length;
  const relevant = matches.filter(
    ({ span: [from, to] }) => from < end && to > file.sectionOffset,
  );
  // A match wholly inside another file's section is not released here.
  if (!relevant.length) return released;
  const [local] = await check([[file.hunks]]);
  const spans = local?.[0];
  // A local match must cover each global match touching this section before
  // independently masked text is released.
  const patch =
    !!spans &&
    relevant.every(({ span: [from, to] }) =>
      spans.some(
        ({ span: [start, end] }) =>
          start + file.hunkOffset <= from && to <= end + file.hunkOffset,
      ),
    );
  // Candidate content lacks removed lines, which can complete a context rule
  // for a value on a kept line. Content is released only if it contains no
  // text of a match touching this file outside removed lines.
  const removed: [number, number][] = [];
  for (const { 0: line, index } of file.hunks.matchAll(linePattern))
    if (line.startsWith("-"))
      removed.push([
        file.hunkOffset + index,
        file.hunkOffset + index + line.length,
      ]);
  if (!patch) return withheld;
  const content = relevant
    .filter(
      ({ span: [from, to] }) =>
        !removed.some(([start, end]) => start <= from && to <= end),
    )
    .map(({ span: [from, to] }) => wholeText.slice(from, to));
  return { patch, content: content.some((text) => !text) ? null : content };
}

type DiffScreen = {
  patch: boolean;
  /** Matched texts that released content must not contain; null withholds. */
  content: string[] | null;
};

function contentScreen(screening: DiffScreen): Screen {
  return screening.content ?? false;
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

async function screenText(
  check: Check,
  raw: string,
  patch: boolean,
  localizable: Screen,
) {
  const value = await screenOwnText(check, raw, patch, localizable !== false);
  if (
    Array.isArray(localizable) &&
    typeof value.value === "string" &&
    localizable.some((text) => (value.value as string).includes(text))
  )
    return { value: withheldField, masked: false };
  return value;
}

/** false withholds; true or a list of forbidden texts releases screened text. */
type Screen = boolean | string[];

async function screenOwnText(
  check: Check,
  raw: string,
  patch: boolean,
  localizable: boolean,
) {
  const [result] = await check([[raw]]);
  if (credentialScanClean(result!))
    return { value: localizable ? raw : withheldField, masked: false };
  if (!localizable) return { value: withheldField, masked: false };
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

function escapeIgnorableCodePoints(text: string) {
  return text.replace(/\p{Default_Ignorable_Code_Point}/gu, (character) =>
    character
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
}

function escapeLine(line: string) {
  return escapeIgnorableCodePoints(line)
    .split("\t")
    .map(escapeTerminalControls)
    .join("\t");
}

const linePattern = /[^\n]*\n|[^\n]+$/g;
const noNewline = "\\ No newline at end of file";
const patchLine = /^[+ -]/;

function usesCrlf(raw: string, patch: boolean) {
  if (!patch) return !/(?<!\r)\n/.test(raw);
  for (const { 0: line, index } of raw.matchAll(linePattern)) {
    // Git adds a synthetic LF before this marker, so that line's own ending
    // is not a line ending and does not count here.
    if (
      patchLine.test(line) &&
      !line.endsWith("\r\n") &&
      !raw.startsWith(noNewline, index + line.length)
    )
      return false;
  }
  return true;
}

async function displayText(
  check: Check,
  raw: string,
  byteLimit: number,
  jsonLimit: number,
  patch: boolean,
  localizable: Screen,
) {
  const { value, masked } = await screenText(check, raw, patch, localizable);
  if (typeof value !== "string")
    return { text: value, masked, truncated: false, crlf: false };
  let bytes = 0;
  let jsonBytes = 0;
  const lines: string[] = [];
  let truncated = false;
  let crlf = false;
  const uniformCrlf = usesCrlf(raw, patch);
  // Masks preserve line breaks, but may obscure a patch line's prefix.
  const originalLines = patch && masked ? raw.matchAll(linePattern) : undefined;
  for (const line of value.matchAll(linePattern)) {
    const source = line[0];
    const original = originalLines?.next().value ?? line;
    const hasNewline = source.endsWith("\n");
    const stripCr =
      uniformCrlf &&
      source.endsWith("\r\n") &&
      (!patch ||
        (patchLine.test(original[0]) &&
          !raw.startsWith(noNewline, original.index + original[0].length)));
    const lineText = source.slice(
      0,
      hasNewline ? (stripCr ? -2 : -1) : undefined,
    );
    const escaped = escapeLine(lineText) + (hasNewline ? "\n" : "");
    bytes += Buffer.byteLength(escaped);
    jsonBytes += Buffer.byteLength(JSON.stringify(escaped)) - 2;
    if (bytes > byteLimit || jsonBytes > jsonLimit) {
      truncated = true;
      break;
    }
    lines.push(escaped);
    crlf ||= stripCr;
  }
  const text = lines.join("");
  const [result] = await check([[text]]);
  const clean = credentialScanClean(result!);
  return {
    text: clean ? text : withheldField,
    masked,
    truncated,
    crlf: clean && crlf,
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
  const { file, git, check, binding, paths, screening } = read;
  const sizes = await git.blobSizes(file.added === null ? blobOids(file) : []);
  const result: ProposalFileDiff = {
    ...binding,
    ...displayMetadata(file, paths, sizes),
    path,
    patch: "",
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
    const decoded = decodeText(bytes);
    const target = await displayText(
      check,
      decoded.text,
      24 * KiB,
      48 * KiB,
      false,
      contentScreen(screening),
    );
    if (decoded.invalidUtf8) result.invalidUtf8 = true;
    if (target.crlf) result.crlf = true;
    result[field] = target.text;
    result.masked ||= target.masked;
  }
  const budget = detailBudget - Buffer.byteLength(JSON.stringify(result)) - 64;
  const patch = await displayText(
    check,
    file.hunks,
    patchLimit,
    budget,
    true,
    screening.patch,
  );
  result.patch = patch.text;
  result.truncated = patch.truncated || file.hunkBytes > patchLimit;
  result.masked ||= patch.masked;
  if (patch.crlf) result.crlf = true;
  if (file.invalidUtf8) result.invalidUtf8 = true;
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
  const { file, git, check, binding, screening } = read;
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
      file.added === null ? 0 : blobPrefixLimit,
    );
    result.size = size;
    if (!result.binary) {
      if (size > blobPrefixLimit) {
        result.content = withheldField;
        result.tooLarge = true;
        return checkedReply(check, result, detailBudget);
      }
      const decoded = decodeText(bytes);
      result.changedLines = changedLines(file.hunks);
      const budget =
        detailBudget - Buffer.byteLength(JSON.stringify(result)) - 64;
      const view = await displayText(
        check,
        decoded.text,
        contentLimit,
        budget,
        false,
        contentScreen(screening),
      );
      result.content = view.text;
      result.truncated = view.truncated;
      result.masked = view.masked;
      if (view.crlf) result.crlf = true;
      if (decoded.invalidUtf8) result.invalidUtf8 = true;
    }
  }
  return checkedReply(check, result, detailBudget);
}
