import { resolve } from "node:path";
import {
  GitIntegrationError,
  runLocalGit,
  streamLocalGit,
} from "../git-integration.ts";
import { humanReviewMatcher } from "./human-review-paths.ts";
import { contentDigest } from "./model.ts";

export const GRADING_INPUT_PATH_LIMIT = 1024;
const gitOutputLimit = 8 * 1024 * 1024;

function git(
  gitDir: string,
  args: readonly string[],
  maxBuffer = gitOutputLimit,
) {
  const directory = resolve(gitDir);
  return runLocalGit("/usr/bin/git", args, {
    cwd: directory,
    gitDir: directory,
    maxBuffer,
  });
}

export function validateCheckCommitId(commit: string) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
    throw new Error("Checks require a full Git commit ID");
}

async function requireCommit(gitDir: string, commit: string) {
  validateCheckCommitId(commit);
  const { stdout } = await git(gitDir, ["cat-file", "-t", commit]);
  if (stdout.toString().trim() !== "commit")
    throw new Error("Checks require a pinned Git commit");
}

function gitRecords(stdout: Buffer) {
  if (!stdout.length) return [];
  const records = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(stdout)
    .split("\0");
  if (records.pop() !== "" || records.includes(""))
    throw new Error("Invalid Git path listing");
  return records;
}

async function* streamedGitRecords(stdout: AsyncIterable<Buffer>) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  for await (const chunk of stdout) {
    let start = 0;
    for (
      let end = chunk.indexOf(0);
      end !== -1;
      end = chunk.indexOf(0, start)
    ) {
      const part = chunk.subarray(start, end);
      const size = pendingBytes + part.length;
      if (size > gitOutputLimit) throw new GitIntegrationError("output-limit");
      yield decoder.decode(
        pending.length ? Buffer.concat([...pending, part], size) : part,
      );
      pending = [];
      pendingBytes = 0;
      start = end + 1;
    }
    if (start < chunk.length) {
      pendingBytes += chunk.length - start;
      // Bound a single malformed or oversized record without limiting the tree.
      if (pendingBytes > gitOutputLimit)
        throw new GitIntegrationError("output-limit");
      pending.push(chunk.subarray(start));
    }
  }
  if (pendingBytes) throw new Error("Invalid Git path listing");
}

function checkPathCount(count: number) {
  if (count > GRADING_INPUT_PATH_LIMIT)
    throw new Error("Grading inputs exceed the 1024-path limit");
}

/** Fingerprint the committed grading inputs using the protected-path matcher. */
export async function gradingInputDigest(
  gitDir: string,
  commit: string,
  inputs: readonly string[],
  definitionDigest: string,
) {
  await requireCommit(gitDir, commit);
  const patterns = [...new Set(inputs)].sort();
  const entries = new Map<string, [mode: string, oid: string]>();
  if (patterns.length) {
    const directory = resolve(gitDir);
    const matchInputs = humanReviewMatcher(patterns);
    try {
      await streamLocalGit(
        "/usr/bin/git",
        ["ls-tree", "-r", "-z", commit],
        { cwd: directory, gitDir: directory },
        async (stdout) => {
          for await (const record of streamedGitRecords(stdout)) {
            const entry = /^(\d{6}) (blob|commit) ([0-9a-f]+)\t([^\0]+)$/u.exec(
              record,
            );
            if (!entry || entry[3]!.length !== commit.length)
              throw new Error("Invalid Git tree entry");
            const [, mode, type, oid, path] = entry;
            if (!mode || !oid || !path)
              throw new Error("Invalid Git tree entry");
            if (!matchInputs([path]).length) continue;
            if (type !== "blob")
              throw new Error("Grading inputs must be Git blobs");
            if (entries.has(path)) throw new Error("Duplicate Git tree path");
            entries.set(path, [mode, oid]);
            checkPathCount(entries.size);
          }
        },
      );
    } finally {
      // Preserve the path-limit diagnostic after the Git stream is closed.
      checkPathCount(entries.size);
    }
  }
  const paths = [...entries.keys()].sort();
  const indexes = new Map(paths.map((path, index) => [path, index]));
  return contentDigest({
    v: 1,
    definitionDigest,
    // Reference one sorted blob table even when many patterns overlap.
    blobs: paths.map((path) => [path, ...entries.get(path)!]),
    inputs: patterns.map((pattern) => [
      pattern,
      humanReviewMatcher([pattern])(paths).map((path) => indexes.get(path)!),
    ]),
  });
}

/** Compare the two trees directly, including both sides of renamed inputs. */
export async function gradingInputChanges(
  gitDir: string,
  base: string,
  candidate: string,
  inputs: readonly string[],
): Promise<string[]> {
  await Promise.all(
    [...new Set([base, candidate])].map((commit) =>
      requireCommit(gitDir, commit),
    ),
  );
  if (inputs.length === 0 || base === candidate) return [];
  const { stdout } = await git(gitDir, [
    "diff",
    "--name-only",
    "-z",
    "--no-relative",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
    base,
    candidate,
    "--",
  ]);
  // Apply the same case-folding and glob semantics as the input digest.
  const changed = humanReviewMatcher(inputs)(gitRecords(stdout)).sort();
  checkPathCount(changed.length);
  return changed;
}

/** Read a bounded patch for display. Approval still binds all input changes. */
export async function gradingInputPatch(
  gitDir: string,
  base: string,
  candidate: string,
  paths: readonly string[],
) {
  validateCheckCommitId(base);
  validateCheckCommitId(candidate);
  try {
    const { stdout } = await git(
      gitDir,
      [
        "--literal-pathspecs",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--no-renames",
        "--ignore-submodules=none",
        base,
        candidate,
        "--",
        ...paths,
      ],
      32 * 1024,
    );
    return stdout;
  } catch (error) {
    if (error instanceof GitIntegrationError && error.code === "output-limit")
      return null;
    throw error;
  }
}
