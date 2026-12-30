import { runLocalGit } from "../git-integration.ts";
import { validateCheckCommitId } from "./check-inputs.ts";

export interface ReviewAutoMerge {
  mode: "human-only" | "ai-tier";
  maxChangedFiles?: number;
  maxChangedLines?: number;
  sampleRate: number;
}

export const defaultReviewAutoMerge: ReviewAutoMerge = Object.freeze({
  mode: "human-only",
  sampleRate: 0,
});

import type { ReviewTierReason } from "./review-reasons.ts";

export interface ReviewTier {
  tier: "human" | "ai";
  reasons: ReviewTierReason[];
  paths: string[];
  outsidePredicted: number;
  outsidePredictedPaths: string[];
  changedFiles?: number;
  changedLines?: number;
}

export async function reviewDiff(
  repository: string,
  base: string,
  head: string,
) {
  validateCheckCommitId(base);
  validateCheckCommitId(head);
  const { stdout } = await runLocalGit(
    "/usr/bin/git",
    [
      "diff",
      "--numstat",
      "-z",
      "--no-relative",
      // Treat renames as a deletion and an addition so both paths are checked.
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
      base,
      head,
      "--",
    ],
    { cwd: repository, gitDir: repository, maxBuffer: 8 * 1024 * 1024 },
  );
  if (!stdout.length) return { paths: [], lines: 0, binary: false };
  const records = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(stdout)
    .split("\0");
  if (records.pop() !== "") throw new Error("Invalid Git diff");
  const paths: string[] = [];
  let lines = 0;
  let binary = false;
  for (const record of records) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/u.exec(record);
    if (!match) throw new Error("Invalid Git numstat record");
    const [, added, removed, path] = match;
    paths.push(path!);
    if (added === "-" || removed === "-") binary = true;
    else lines += Number(added) + Number(removed);
  }
  return { paths, lines, binary };
}
