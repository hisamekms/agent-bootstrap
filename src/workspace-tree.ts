import { containsRoot } from "./environments/archive.ts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { win32 } from "node:path";
import { readTar } from "./oci-image.ts";

/**
 * Pure host-side comparison of a Worker workspace tar against a base tree.
 * The base listing comes from `git ls-tree -r -z --full-tree <commit>`
 * (mode, type, oid, path). No I/O.
 */

export type FileMode = "100644" | "100755" | "120000";

export interface TreeEntry {
  mode: FileMode;
  oid: string;
}

export interface WorkspaceFile {
  mode: FileMode;
  bytes: Uint8Array;
}

export interface Change {
  path: string;
  mode: FileMode;
  bytes: Uint8Array;
}

export interface DiffLimits {
  maxFiles?: number;
  maxTotalBytes?: number;
  maxFileBytes?: number;
}

export interface WorkspaceDiff {
  changes: Change[];
  deletions: string[];
  protected: string[];
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });
const MAX_PATH_BYTES = 4096;
const DEFAULT_LIMITS = {
  maxFiles: 10_000,
  maxTotalBytes: 256 * 1024 * 1024,
  maxFileBytes: 64 * 1024 * 1024,
};

function fail(message: string): never {
  throw new Error(message);
}

/** Git blob object id: SHA-1 of `blob <len>\0` + bytes, lowercase hex. */
export function gitBlobOid(bytes: Uint8Array): string {
  return createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}

/**
 * Strict parser for `git ls-tree -r -z --full-tree` output:
 * `<mode> SP <type> SP <oid> TAB <path> NUL`. Only regular blobs and
 * symlinks are accepted; submodules and anything else are rejected.
 */
export function parseLsTree(output: Uint8Array): Map<string, TreeEntry> {
  const result = new Map<string, TreeEntry>();
  let pos = 0;
  while (pos < output.length) {
    let end = output.indexOf(0, pos);
    if (end < 0) fail("Malformed ls-tree output");
    const record = output.subarray(pos, end);
    pos = end + 1;
    const tab = record.indexOf(9);
    if (tab < 0) fail("Malformed ls-tree output");
    let meta: string;
    let path: string;
    try {
      meta = dec.decode(record.subarray(0, tab));
      path = dec.decode(record.subarray(tab + 1));
    } catch {
      fail("Malformed ls-tree output");
    }
    const m = /^([0-7]{6}) ([a-z]+) ([0-9a-f]{40})$/.exec(meta);
    if (m === null || path === "") fail("Malformed ls-tree output");
    const [, mode, type, oid] = m as unknown as [
      string,
      string,
      string,
      string,
    ];
    if (type !== "blob") fail("Unsupported tree entry");
    if (mode !== "100644" && mode !== "100755" && mode !== "120000") {
      fail("Unsupported tree entry");
    }
    if (result.has(path)) fail("Malformed ls-tree output");
    result.set(path, { mode, oid });
  }
  return result;
}

/**
 * Files in a workspace tar (strictly read). Directories are ignored.
 * Regular files get 100755 when any execute bit is set, else 100644.
 * A hardlink takes its target's data and mode (same inode). Symlinks become
 * 120000 with the UTF-8 link name as content. Devices and fifos are rejected.
 */
export class WorkspaceSpecialFileError extends Error {
  readonly path: string;

  constructor(path: string) {
    super("Special files are not allowed");
    this.path = path;
  }
}

export function workspaceFiles(
  tar: Uint8Array,
  excludedRoots: readonly string[] = [],
): Map<string, WorkspaceFile> {
  const roots = new Set(excludedRoots);
  const entries = readTar(tar, undefined, roots.size > 0).filter(
    ({ path }) => !containsRoot(roots, path),
  );
  const regular = new Map<string, WorkspaceFile>();
  for (const e of entries) {
    if (e.type === "file") {
      regular.set(e.path, {
        mode: e.mode & 0o111 ? "100755" : "100644",
        bytes: e.data,
      });
    }
  }
  const out = new Map<string, WorkspaceFile>();
  for (const e of entries) {
    if (e.type === "file") out.set(e.path, regular.get(e.path)!);
    else if (e.type === "hardlink") {
      const target = regular.get(e.linkname);
      if (target === undefined) fail("Hardlink target missing");
      out.set(e.path, target);
    } else if (e.type === "symlink") {
      out.set(e.path, { mode: "120000", bytes: enc.encode(e.linkname) });
    } else if (e.type !== "directory") {
      throw new WorkspaceSpecialFileError(e.path);
    }
  }
  return out;
}

export function matchesTreePaths(
  path: string,
  list: readonly string[],
): boolean {
  const key = foldTreePath(path);
  return list.some((p) => {
    const pattern = foldTreePath(p);
    return pattern.endsWith("/") ? key.startsWith(pattern) : key === pattern;
  });
}

function checkPath(path: string): void {
  if (enc.encode(path).length > MAX_PATH_BYTES) fail("Path is too long");
  if (path.includes("\0")) fail("Invalid path");
  for (const part of path.split("/")) {
    if (part.toLowerCase() === ".git") fail("Path contains .git");
  }
}

export function foldTreePath(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

export const unsafeInputSymlinkNext =
  "Replace absolute or escaping symlinks with relative links inside the repository, then retry using the corrected commit.";

export function isSafeSymlinkTarget(path: string, bytes: Uint8Array): boolean {
  // Keep the blob bytes intact. Git and tar use '/' as the directory separator.
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PATH_BYTES) return false;
  const target = Buffer.from(bytes).toString("latin1");
  if (win32.isAbsolute(target) || /[\0\r\n]/.test(target)) return false;
  // Git tree entries have real parent directories, so leading ".." components
  // can ascend at most to the root. Once the target descends it may encounter
  // another symlink. If every link follows this rule, each expansion stays
  // within the tree and no later ".." can ascend from the expanded location.
  let remainingParents = path.split("/").length - 1;
  let descended = false;
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (descended || --remainingParents < 0) return false;
    } else {
      descended = true;
    }
  }
  return true;
}

export function checkSecretWorkspace(tar: Uint8Array, maxBytes: number): void {
  for (const entry of readTar(tar, maxBytes, true)) {
    if (
      (entry.type === "symlink" &&
        !isSafeSymlinkTarget(entry.path, enc.encode(entry.linkname))) ||
      !["file", "directory", "symlink", "hardlink"].includes(entry.type) ||
      entry.path.split("/").some((part) => part.toLowerCase() === ".git")
    )
      fail("Unsafe secret-run workspace entry");
  }
}

export const SECRET_WORKSPACE_MAX_BYTES = 1024 ** 3;

export async function checkSecretWorkspaceArchive(path: string): Promise<void> {
  const archive = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await archive.stat();
    if (!info.isFile() || info.size > SECRET_WORKSPACE_MAX_BYTES)
      fail("Invalid workspace archive");
    const bytes = Buffer.alloc(info.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await archive.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!bytesRead) fail("Workspace archive changed");
      offset += bytesRead;
    }
    if ((await archive.stat()).size !== info.size)
      fail("Workspace archive changed");
    checkSecretWorkspace(bytes, SECRET_WORKSPACE_MAX_BYTES);
  } finally {
    await archive.close();
  }
}

export function checkTreeCollisions(paths: Iterable<string>): void {
  const claimed = new Map<string, { path: string; directory: boolean }>();
  const claim = (path: string, directory: boolean) => {
    const key = foldTreePath(path);
    const previous = claimed.get(key);
    if (!previous) claimed.set(key, { path, directory });
    else if (previous.path !== path)
      fail("Paths collide on a case-insensitive checkout");
    else if (previous.directory !== directory)
      fail("Path is both a file and a directory");
  };
  for (const path of paths) {
    claim(path, false);
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1))
      claim(path.slice(0, i), true);
  }
}

function byPath<T>(key: (v: T) => string) {
  return (a: T, b: T) =>
    Buffer.compare(Buffer.from(key(a)), Buffer.from(key(b)));
}

export function diffWorkspace(input: {
  base: ReadonlyMap<string, TreeEntry>;
  workspace: ReadonlyMap<string, WorkspaceFile>;
  scope?: readonly string[];
  protectedPaths?: readonly string[];
  limits?: DiffLimits;
}): WorkspaceDiff {
  const { base, workspace, scope, protectedPaths = [] } = input;
  const limits = { ...DEFAULT_LIMITS, ...input.limits };
  const inScope = (p: string) =>
    scope === undefined || matchesTreePaths(p, scope);

  const changes: Change[] = [];
  const deletions: string[] = [];
  const resulting = new Set(workspace.keys());

  for (const [path, file] of workspace) {
    checkPath(path);
    if (file.mode === "120000" && !isSafeSymlinkTarget(path, file.bytes))
      fail("Unsafe symlink target");
    const old = base.get(path);
    if (
      old !== undefined &&
      old.mode === file.mode &&
      old.oid === gitBlobOid(file.bytes)
    ) {
      continue;
    }
    if (!inScope(path)) fail("Change outside the allowed paths");
    if (file.bytes.length > limits.maxFileBytes) fail("File is too large");
    changes.push({ path, mode: file.mode, bytes: file.bytes });
  }
  for (const path of base.keys()) {
    if (workspace.has(path)) continue;
    if (inScope(path)) deletions.push(path);
    else resulting.add(path); // sparse checkout: stays in the resulting tree
  }

  checkTreeCollisions(resulting);

  if (changes.length + deletions.length > limits.maxFiles) {
    fail("Too many changed files");
  }
  let total = 0;
  for (const c of changes) total += c.bytes.length;
  if (total > limits.maxTotalBytes) fail("Changes are too large");

  changes.sort(byPath((c: Change) => c.path));
  deletions.sort(byPath((p: string) => p));
  const flagged = [
    ...changes
      .filter(
        (c) => c.mode === "120000" || matchesTreePaths(c.path, protectedPaths),
      )
      .map((c) => c.path),
    ...deletions.filter((p) => matchesTreePaths(p, protectedPaths)),
  ].sort(byPath((p: string) => p));
  return { changes, deletions, protected: flagged };
}
