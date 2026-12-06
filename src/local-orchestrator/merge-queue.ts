import { isUtf8 } from "node:buffer";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  CANDIDATE_DIFF_MAX_BYTES,
  GitIntegrationError,
  runLocalGit,
} from "../git-integration.ts";

export interface MergeQueueInput {
  readonly repository: string;
  readonly candidate: string;
  readonly baseMain: string;
  readonly ontoMain: string;
  readonly gitBinary?: string;
  readonly stagingRoot?: string;
}

export type MergeQueueResult =
  | {
      readonly result: "clean";
      readonly rebasedCommit: string;
      readonly patchIdBefore: string | null;
      readonly patchIdAfter: string | null;
      readonly sameIdentity: boolean;
    }
  | {
      readonly result: "conflict";
      readonly files: readonly string[];
      readonly ontoMain: string;
    };

const conflictFileLimit = 1024;
const conflictByteLimit = 256 * 1024;
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/**
 * Replay the net Task delta as one three-way merge with baseMain as its
 * explicit base. A private bare repository owns the temporary ref and Git
 * configuration. Only Git objects are written to the source object store.
 * The returned commit is unreferenced until the caller pins or publishes it.
 */
export async function prepareMergeQueueCandidate({
  repository,
  candidate,
  baseMain,
  ontoMain,
  gitBinary = "/usr/bin/git",
  stagingRoot = tmpdir(),
}: MergeQueueInput): Promise<MergeQueueResult> {
  const commits = [baseMain, candidate, ontoMain];
  if (commits.some((commit) => !objectId.test(commit)))
    throw new GitIntegrationError("invalid-object");

  const source = resolve(repository);
  const sourceGit = (args: readonly string[]) =>
    runLocalGit(gitBinary, args, {
      cwd: source,
      env: { GIT_CEILING_DIRECTORIES: dirname(source) },
    });
  const directory = await mkdtemp(join(resolve(stagingRoot), "merge-queue-"));
  try {
    const format = (
      await sourceGit(["rev-parse", "--show-object-format"])
    ).stdout
      .toString()
      .trim();
    if (format !== "sha1" && format !== "sha256")
      throw new GitIntegrationError("unsafe-repository");
    const oidLength = format === "sha1" ? 40 : 64;
    if (commits.some((commit) => commit.length !== oidLength))
      throw new GitIntegrationError("invalid-object");
    const objects = (
      await sourceGit([
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "objects",
      ])
    ).stdout
      .toString()
      .replace(/\n$/, "");
    if (!isAbsolute(objects))
      throw new GitIntegrationError("unsafe-repository");

    await runLocalGit(
      gitBinary,
      [
        "init",
        "--bare",
        "--quiet",
        "--template=",
        "--initial-branch=queue",
        `--object-format=${format}`,
      ],
      { cwd: directory },
    );
    const git = (
      args: readonly string[],
      options?: {
        input?: Buffer;
        maxBuffer?: number;
        allowExitOne?: boolean;
      },
    ) =>
      runLocalGit(gitBinary, args, {
        cwd: directory,
        gitDir: directory,
        env: { GIT_OBJECT_DIRECTORY: objects },
        ...options,
      });
    for (const commit of commits) {
      const type = (await git(["cat-file", "-t", commit])).stdout
        .toString()
        .trim();
      if (type !== "commit") throw new GitIntegrationError("invalid-object");
    }
    const emptyTree = (await git(["mktree"], { input: Buffer.alloc(0) })).stdout
      .toString()
      .trim();

    // Stable patch ID of the full tree-to-tree diff, with three context lines,
    // full binary patches and renames expanded to deletes and adds. Use an empty
    // attributes tree so candidate attributes cannot change diff presentation.
    // Git's stable patch ID ignores whitespace and hunk line offsets.
    async function patchId(from: string, to: string): Promise<string | null> {
      const diff = await git(
        [
          "-c",
          `attr.tree=${emptyTree}`,
          "diff-tree",
          "--no-commit-id",
          "-r",
          "--patch",
          "--binary",
          "--no-renames",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          "--diff-algorithm=myers",
          "--no-indent-heuristic",
          "--unified=3",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          from,
          to,
          "--",
        ],
        { maxBuffer: CANDIDATE_DIFF_MAX_BYTES },
      );
      if (!diff.stdout.length) return null;
      const { stdout } = await git(["patch-id", "--stable"], {
        input: diff.stdout,
      });
      const [id, sourceId, extra] = stdout.toString().trim().split(/\s+/);
      if (
        !id ||
        !objectId.test(id) ||
        !sourceId ||
        !/^0+$/.test(sourceId) ||
        extra !== undefined
      )
        throw new GitIntegrationError("git-failed");
      return id;
    }

    const patchIdBefore = await patchId(baseMain, candidate);
    const ref = "refs/heads/candidate";
    await git(["update-ref", ref, candidate]);
    const merge = await git(
      [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "-z",
        "--merge-base",
        baseMain,
        ontoMain,
        ref,
      ],
      { allowExitOne: true, maxBuffer: CANDIDATE_DIFF_MAX_BYTES },
    );
    if (!isUtf8(merge.stdout))
      throw new GitIntegrationError("unsupported-entry");
    const parts = merge.stdout.toString().split("\0");
    const tree = parts.shift();
    if (!tree || !objectId.test(tree) || parts.pop() !== "")
      throw new GitIntegrationError("git-failed");
    if (merge.exitCode === 1)
      return {
        result: "conflict",
        files: boundedConflictFiles(parts),
        ontoMain,
      };
    if (parts.length) throw new GitIntegrationError("git-failed");

    const ontoTree = (await git(["rev-parse", `${ontoMain}^{tree}`])).stdout
      .toString()
      .trim();
    const rebasedCommit =
      tree === ontoTree
        ? ontoMain
        : (
            await git([
              "commit-tree",
              tree,
              "-p",
              ontoMain,
              "-m",
              `Rebase task ${candidate}`,
            ])
          ).stdout
            .toString()
            .trim();
    if (!objectId.test(rebasedCommit))
      throw new GitIntegrationError("git-failed");
    const patchIdAfter = await patchId(ontoMain, rebasedCommit);
    let sameIdentity = patchIdBefore === patchIdAfter;
    if (sameIdentity && patchIdBefore !== null) {
      // Stable patch ID also removes whitespace from its path headers. Bind
      // approvals to exact paths to detect a rebase retargeted by an upstream rename.
      const changedPaths = (from: string, to: string) =>
        git(
          [
            "diff-tree",
            "--no-commit-id",
            "-r",
            "--name-status",
            "--no-renames",
            "-z",
            from,
            to,
            "--",
          ],
          { maxBuffer: CANDIDATE_DIFF_MAX_BYTES },
        );
      const before = await changedPaths(baseMain, candidate);
      const after = await changedPaths(ontoMain, rebasedCommit);
      sameIdentity = before.stdout.equals(after.stdout);
    }
    return {
      result: "clean",
      rebasedCommit,
      patchIdBefore,
      patchIdAfter,
      sameIdentity,
    };
  } finally {
    // Removing the private repository also removes its temporary ref.
    await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(
      () => {
        throw new GitIntegrationError("cleanup-failed", true);
      },
    );
  }
}

function boundedConflictFiles(paths: readonly string[]): string[] {
  const files: string[] = [];
  let bytes = 0;
  for (const path of [...new Set(paths)].sort()) {
    const size = Buffer.byteLength(path) + 1; // Include the NUL path separator.
    if (files.length === conflictFileLimit || bytes + size > conflictByteLimit)
      break;
    files.push(path);
    bytes += size;
  }
  return files;
}

export function decideMergeQueueResult(result: MergeQueueResult) {
  if (result.result === "clean" && result.sameIdentity)
    return {
      next: "check",
      carryApprovals: true,
      rerunGateChecks: true,
    } as const;
  return {
    next: "implement",
    carryApprovals: false,
    rerunGateChecks: false,
    collision:
      result.result === "conflict" ? "conflict" : "patch-identity-changed",
  } as const;
}

export interface MergeQueueEntry {
  /** Canonical repository identity supplied by the host. */
  readonly repository: string;
  readonly enqueuedAt: number;
}

/**
 * FIFO among eligible entries. Ties follow input order. The caller claims the
 * selected repository before scheduling more work, with one in flight per repo.
 */
export function nextMergeQueueEntry<T extends MergeQueueEntry>(
  queued: readonly T[],
  inFlightRepositories: ReadonlySet<string>,
): T | undefined {
  let next: T | undefined;
  for (const entry of queued) {
    if (inFlightRepositories.has(entry.repository)) continue;
    if (!next || entry.enqueuedAt < next.enqueuedAt) next = entry;
  }
  return next;
}
