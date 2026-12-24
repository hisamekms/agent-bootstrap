import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  queueApprovalCarries,
  queueApprovalNext,
  strictQueueApprovalCarries,
} from "../generated/domain/Workflow.ts";
import {
  commitMessage,
  GitIntegrationError,
  pipeLocalGit,
  runLocalGit,
  streamLocalGit,
} from "../git-integration.ts";

export interface MergeQueueInput {
  readonly repository: string;
  readonly candidate: string;
  readonly baseMain: string;
  readonly ontoMain: string;
  readonly commitMessage: string;
  readonly gitBinary?: string;
  readonly stagingRoot?: string;
}

export type MergeQueueResult =
  | {
      readonly result: "clean";
      readonly rebasedCommit: string;
      readonly ontoMain: string;
      readonly patchIdBefore: string;
      readonly patchIdAfter: string;
      readonly sameIdentity: boolean;
    }
  | {
      readonly result: "conflict";
      readonly files: readonly string[];
      readonly truncated: boolean;
      readonly ontoMain: string;
    }
  | { readonly result: "empty" }
  | {
      readonly result: "already-applied";
      readonly ontoMain: string;
      readonly patchIdBefore: string;
    };

export type AlreadyAppliedResult = Extract<
  MergeQueueResult,
  { result: "empty" | "already-applied" }
>;

const queueGitTimeout = 120_000;
const conflictFileLimit = 1024;
const conflictByteLimit = 256 * 1024;
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

// Verbatim patch ID preserves whitespace and ignores hunk line offsets.
// Hash it with the exact raw paths, statuses and modes, excluding blob IDs.
// Use an empty attributes tree to fix the diff presentation.
async function queuePatchId(
  gitBinary: string,
  gitOptions: Parameters<typeof runLocalGit>[2],
  emptyTree: string,
  from: string,
  to: string,
): Promise<string> {
  const diffArgs = [
    "-c",
    `attr.tree=${emptyTree}`,
    "diff-tree",
    "--no-commit-id",
    "-r",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
  ];
  const stdout = await pipeLocalGit(
    gitBinary,
    [
      ...diffArgs,
      "--patch",
      "--binary",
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
    ["patch-id", "--verbatim"],
    { ...gitOptions, timeout: queueGitTimeout },
  );
  const [id, sourceId, extra] = stdout.toString().trim().split(/\s+/);
  if (
    !id ||
    !objectId.test(id) ||
    !sourceId ||
    !/^0+$/.test(sourceId) ||
    extra !== undefined
  )
    throw new GitIntegrationError("git-failed");
  const identity = createHash("sha256").update(id).update("\0");
  await streamLocalGit(
    gitBinary,
    [...diffArgs, "--raw", "-z", from, to, "--"],
    { ...gitOptions, timeout: queueGitTimeout },
    async (raw) => {
      // Each header is followed by an exact path, which may contain
      // non-UTF-8 bytes. Both fields are NUL-terminated.
      let pathExpected = false;
      for await (const field of nulFields(raw)) {
        if (pathExpected) {
          if (!field.length) throw new GitIntegrationError("git-failed");
          identity.update(field).update("\0");
        } else {
          const modes =
            /^:([0-7]{6} [0-7]{6}) [a-f0-9]+ [a-f0-9]+ ([A-Z])$/.exec(
              field.toString("latin1"),
            );
          if (!modes) throw new GitIntegrationError("git-failed");
          identity.update(`${modes[1]} ${modes[2]}\0`);
        }
        pathExpected = !pathExpected;
      }
      if (pathExpected) throw new GitIntegrationError("git-failed");
    },
  );
  return identity.digest("hex");
}

export async function mergeQueuePatchId(
  repository: string,
  from: string,
  to: string,
) {
  if (!objectId.test(from) || !objectId.test(to))
    throw new GitIntegrationError("invalid-object");
  const gitBinary = "/usr/bin/git";
  const gitOptions = { cwd: repository, gitDir: repository };
  const { stdout } = await runLocalGit(gitBinary, ["mktree"], {
    ...gitOptions,
    input: Buffer.alloc(0),
  });
  return queuePatchId(
    gitBinary,
    gitOptions,
    stdout.toString().trim(),
    from,
    to,
  );
}

/**
 * Replay the net Task delta as one three-way merge with baseMain as its
 * explicit base. A private bare repository owns the temporary ref and Git
 * configuration. Only Git objects are written to the source object store.
 * A clean rebasedCommit is unreferenced and Git GC may prune it. The caller
 * must pin it with a ref (e.g. refs/agent-bootstrap/queue/<task>) before writing
 * audit. Updating the PR branch with this commit is a force push.
 * When ontoMain is already an ancestor of the candidate (for example
 * ontoMain === baseMain), the candidate itself is returned unchanged so its
 * head SHA, and approvals bound to it, stay valid. Otherwise the rewrite is
 * deterministic for the same inputs only if the caller passes the same
 * commit message (author and committer dates are fixed).
 * A probe reports only empty or already-applied outcomes and skips creating
 * a rebased commit.
 */
export function prepareMergeQueueCandidate(
  input: MergeQueueInput,
): Promise<MergeQueueResult>;
export function prepareMergeQueueCandidate(
  input: MergeQueueInput,
  probeOnly: true,
): Promise<AlreadyAppliedResult | undefined>;
export async function prepareMergeQueueCandidate(
  {
    repository,
    candidate,
    baseMain,
    ontoMain,
    commitMessage: message,
    gitBinary = "/usr/bin/git",
    stagingRoot = tmpdir(),
  }: MergeQueueInput,
  probeOnly = false,
): Promise<MergeQueueResult | undefined> {
  const commits = [baseMain, candidate, ontoMain];
  if (commits.some((commit) => !objectId.test(commit)))
    throw new GitIntegrationError("invalid-object");

  const messageBytes = commitMessage(message);
  if (!message.trim()) throw new GitIntegrationError("invalid-input");

  const source = resolve(repository);
  const sourceGit = (args: readonly string[]) =>
    runLocalGit(gitBinary, args, {
      cwd: source,
      env: { GIT_CEILING_DIRECTORIES: dirname(source) },
    });
  const version = (await sourceGit(["--version"])).stdout.toString();
  const match = /^git version (\d+)\.(\d+)\./.exec(version);
  if (
    !match ||
    Number(match[1]) < 2 ||
    (Number(match[1]) === 2 && Number(match[2]) < 41)
  )
    throw new GitIntegrationError("unsupported-git-version");

  const directory = await mkdtemp(join(resolve(stagingRoot), "merge-queue-"));
  let primaryError: unknown;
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
    const gitOptions = {
      cwd: directory,
      gitDir: directory,
      env: { GIT_OBJECT_DIRECTORY: objects },
    };
    const git = (
      args: readonly string[],
      options?: Partial<Parameters<typeof runLocalGit>[2]>,
    ) => runLocalGit(gitBinary, args, { ...gitOptions, ...options });
    // This repository has no remotes, and local Git disables lazy fetching.
    for (const commit of [ontoMain, baseMain, candidate]) {
      const type = (await git(["cat-file", "-t", commit])).stdout
        .toString()
        .trim();
      if (type !== "commit") throw new GitIntegrationError("invalid-object");
    }
    for (const head of [candidate, ontoMain]) {
      const ancestry = await git(
        ["merge-base", "--is-ancestor", baseMain, head],
        {
          allowExitOne: true,
        },
      );
      if (ancestry.exitCode === 1)
        throw new GitIntegrationError("invalid-ancestry");
    }
    const emptyTree = (await git(["mktree"], { input: Buffer.alloc(0) })).stdout
      .toString()
      .trim();
    const beforeTree = (await git(["rev-parse", `${baseMain}^{tree}`])).stdout;
    const candidateTree = (await git(["rev-parse", `${candidate}^{tree}`]))
      .stdout;
    if (beforeTree.equals(candidateTree)) return { result: "empty" };

    const patchId = (from: string, to: string) =>
      queuePatchId(gitBinary, gitOptions, emptyTree, from, to);

    const patchIdBefore = await patchId(baseMain, candidate);
    const upToDate = await git(
      ["merge-base", "--is-ancestor", ontoMain, candidate],
      { allowExitOne: true },
    );
    if (upToDate.exitCode === 0) {
      // Already on top of ontoMain: keep the candidate rather than rewrite it.
      const ontoTree = (await git(["rev-parse", `${ontoMain}^{tree}`])).stdout;
      if (ontoTree.equals(candidateTree))
        return { result: "already-applied", ontoMain, patchIdBefore };
      if (probeOnly) return;
      const patchIdAfter =
        ontoMain === baseMain
          ? patchIdBefore
          : await patchId(ontoMain, candidate);
      return {
        result: "clean",
        ontoMain,
        rebasedCommit: candidate,
        patchIdBefore,
        patchIdAfter,
        sameIdentity: patchIdBefore === patchIdAfter,
      };
    }
    const ref = probeOnly ? candidate : "refs/heads/candidate";
    if (!probeOnly) await git(["update-ref", ref, candidate]);
    const { output: merge, exitCode } = await streamLocalGit(
      gitBinary,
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
      { ...gitOptions, allowExitOne: true, timeout: queueGitTimeout },
      readMergeTree,
    );
    if (exitCode === 1)
      return probeOnly
        ? undefined
        : {
            result: "conflict",
            files: merge.files,
            truncated: merge.truncated,
            ontoMain,
          };
    if (merge.files.length || merge.truncated)
      throw new GitIntegrationError("git-failed");

    const ontoTree = (await git(["rev-parse", `${ontoMain}^{tree}`])).stdout
      .toString()
      .trim();
    if (merge.tree === ontoTree)
      return { result: "already-applied", ontoMain, patchIdBefore };
    if (probeOnly) return;
    const rebasedCommit = (
      await git(["commit-tree", merge.tree, "-p", ontoMain, "-F", "-"], {
        input: messageBytes,
      })
    ).stdout
      .toString()
      .trim();
    if (!objectId.test(rebasedCommit))
      throw new GitIntegrationError("git-failed");
    const patchIdAfter = await patchId(ontoMain, rebasedCommit);
    return {
      result: "clean",
      ontoMain,
      rebasedCommit,
      patchIdBefore,
      patchIdAfter,
      sameIdentity: patchIdBefore === patchIdAfter,
    };
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    // Removing the private repository also removes its temporary ref.
    await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(
      (error: unknown) => {
        throw new GitIntegrationError("cleanup-failed", true, {
          cause: primaryError ?? error,
        });
      },
    );
  }
}

async function* nulFields(chunks: AsyncIterable<Buffer>) {
  let pending: Buffer[] = [];
  for await (const chunk of chunks) {
    let start = 0;
    for (
      let end = chunk.indexOf(0);
      end !== -1;
      end = chunk.indexOf(0, start)
    ) {
      const field = chunk.subarray(start, end);
      yield pending.length ? Buffer.concat([...pending, field]) : field;
      pending = [];
      start = end + 1;
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
  }
  if (pending.length) throw new GitIntegrationError("git-failed");
}

async function readMergeTree(stdout: AsyncIterable<Buffer>) {
  let tree: string | undefined;
  const paths: string[] = [];
  let truncated = false;
  for await (const field of nulFields(stdout)) {
    if (!isUtf8(field)) throw new GitIntegrationError("unsupported-entry");
    const value = field.toString();
    if (tree === undefined) {
      if (!objectId.test(value)) throw new GitIntegrationError("git-failed");
      tree = value;
      continue;
    }
    if (!value) throw new GitIntegrationError("git-failed");
    // Keep the lexicographically first unique paths regardless of Git's
    // output order, even if the full conflict manifest is very large.
    let start = 0;
    let end = paths.length;
    while (start < end) {
      const middle = Math.floor((start + end) / 2);
      if (paths[middle]! < value) start = middle + 1;
      else end = middle;
    }
    if (paths[start] === value) continue;
    paths.splice(start, 0, value);
    if (paths.length > conflictFileLimit) {
      paths.pop();
      truncated = true;
    }
  }
  if (!tree) throw new GitIntegrationError("git-failed");

  let bytes = 0;
  for (const [index, path] of paths.entries()) {
    bytes += Buffer.byteLength(path) + 1;
    if (bytes > conflictByteLimit)
      return { tree, files: paths.slice(0, index), truncated: true };
  }
  return { tree, files: paths, truncated };
}

export interface ApprovalBinding {
  readonly kind: string;
  readonly head: string;
  readonly base: string;
  readonly patchId: string;
  readonly checkDefinitionVersion: string;
  readonly reviewRuleVersion: string;
}

interface QueueApprovalCandidate {
  readonly base: string;
  readonly head: string;
  readonly patchId: string;
  readonly sameIdentity: boolean;
  readonly checkDefinitionVersion: string;
  readonly reviewRuleVersion: string;
}

/** Permissive policy for future use only under human-defined low-risk conditions. */
export function carriesMergeQueueApproval(
  approval: ApprovalBinding,
  candidate: QueueApprovalCandidate,
): boolean {
  return queueApprovalCarries(approval, candidate, candidate.sameIdentity);
}

export function carriesStrictMergeQueueApproval(
  approval: ApprovalBinding,
  candidate: QueueApprovalCandidate,
): boolean {
  return strictQueueApprovalCarries(
    approval,
    candidate,
    candidate.sameIdentity,
  );
}

/**
 * A clean candidate reruns gate checks. It also reruns AI and human review
 * unless it has approvals and every approval carries.
 */
export function decideMergeQueueResult<T extends ApprovalBinding>(
  result: MergeQueueResult,
  {
    approvals,
    versions,
    carries = carriesStrictMergeQueueApproval,
  }: {
    readonly approvals: readonly T[];
    readonly versions: {
      readonly checkDefinition: string;
      readonly reviewRule: string;
    };
    readonly carries?: (
      approval: T,
      candidate: QueueApprovalCandidate,
    ) => boolean;
  },
): {
  readonly next: "check" | "review" | "implement" | "no-op";
  readonly carriedApprovals: readonly T[];
  readonly rerunGateChecks: boolean;
} {
  let allCarry = false;
  if (result.result === "clean") {
    const candidate = {
      base: result.ontoMain,
      head: result.rebasedCommit,
      patchId: result.patchIdAfter,
      sameIdentity: result.sameIdentity,
      checkDefinitionVersion: versions.checkDefinition,
      reviewRuleVersion: versions.reviewRule,
    };
    allCarry = approvals.every((approval) => carries(approval, candidate));
  }
  const decision = queueApprovalNext(
    result.result,
    approvals.length > 0,
    allCarry,
  );
  const next = {
    Check: "check",
    Review: "review",
    Implement: "implement",
    NoOp: "no-op",
  } as const;
  return {
    next: next[decision],
    carriedApprovals: decision === "Check" ? [...approvals] : [],
    rerunGateChecks: decision === "Check" || decision === "Review",
  };
}

export interface MergeQueueEntry {
  /** Canonical repository identity supplied by the host. */
  readonly repository: string;
  readonly enqueuedAt: number;
}

/**
 * FIFO among eligible entries, skipping non-finite timestamps. Ties follow
 * input order. The caller claims the repository before scheduling more work,
 * with one in flight per repo.
 */
export function nextMergeQueueEntry<T extends MergeQueueEntry>(
  queued: readonly T[],
  inFlightRepositories: ReadonlySet<string>,
): T | undefined {
  let next: T | undefined;
  for (const entry of queued) {
    if (
      !Number.isFinite(entry.enqueuedAt) ||
      inFlightRepositories.has(entry.repository)
    )
      continue;
    if (!next || entry.enqueuedAt < next.enqueuedAt) next = entry;
  }
  return next;
}
