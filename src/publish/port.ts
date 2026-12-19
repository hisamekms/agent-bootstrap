export const mergeMethods = ["squash", "merge", "rebase"] as const;
export type MergeMethod = (typeof mergeMethods)[number];
export type TaskMergeMethod = "squash" | "merge";
export type BaseEnforcement = "strict" | "not-strict" | "unknown";

export function isTaskMergeMethod(value: unknown): value is TaskMergeMethod {
  return value === "squash" || value === "merge";
}
export const autoMergeMethods = ["off", ...mergeMethods] as const;
export type AutoMerge = (typeof autoMergeMethods)[number];

export interface PublishConfig {
  enabled: boolean;
  remote: string;
  base: string;
  autoMerge: AutoMerge;
  mergeMethod: MergeMethod;
}

export function validPublishRef(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value) <= 255 &&
    !value.startsWith("-") &&
    !value.endsWith(".") &&
    value !== "@" &&
    value !== "HEAD" &&
    !/[~^:?*[\\]|\.\.|@\{/.test(value) &&
    !Array.from(value).some(
      (char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127,
    ) &&
    value
      .split("/")
      .every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"))
  );
}

export function validPublishRemote(value: unknown): value is string {
  return validPublishRef(value) && !value.includes("=");
}

export const publishDefaults: PublishConfig = {
  enabled: false,
  remote: "origin",
  base: "main",
  autoMerge: "off",
  mergeMethod: "squash",
};

export interface PublishDestination {
  remote: string;
  repository: string;
  base: string;
  branch: string;
}

export function githubPullRequestUrl(repository: unknown, number: number) {
  if (
    typeof repository !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/.test(
      repository,
    ) ||
    !Number.isSafeInteger(number) ||
    number < 1
  )
    return undefined;
  return `https://github.com/${repository}/pull/${number}`;
}

export type PublishChecks =
  "none" | "pending" | "failed" | "passed" | "unknown";
export type PublishCheckState = "pass" | "pending" | "fail";

export interface PublishPrFacts {
  checkRuns?: { name: string; state: PublishCheckState }[];
  checkCounts?: Record<PublishCheckState, number>;
  mergeable?: "clean" | "conflict" | "blocked" | "unknown";
  review?: "approved" | "changes-requested" | "review-required" | "none";
  additions?: number;
  deletions?: number;
  changedFiles?: number;
}

export interface PublishPullRequest extends PublishPrFacts {
  number: number;
  url: string;
  state: "open" | "merged" | "closed";
  head: string;
  baseHead?: string;
  contentDigest?: string;
  title?: string;
  body?: string;
  mergeCommit?: string;
  mergeBase?: string;
  mergeMethod?: "squash" | "merge" | "unverified";
  baseChanged?: boolean;
  remoteMergeQueue?: boolean;
  remoteMergeQueueUnknown?: true;
  mergedAt?: string;
  checks?: PublishChecks;
  autoMerge: AutoMerge;
}

export type PublishFailure =
  | "publish-disabled"
  | "publish-not-ready"
  | "publish-busy"
  | "publish-stale-head"
  | "publish-destination-invalid"
  | "publish-destination-changed"
  | "publish-remote-head-changed"
  | "publish-export-failed"
  | "branch-checked-out"
  | "non-fast-forward"
  | "invalid-object"
  | "unsafe-repository"
  | "publish-non-fast-forward"
  | "publish-screen-blocked"
  | "publish-invalid-title"
  | "publish-push-failed"
  | "publish-pr-failed"
  | "publish-merge-failed"
  | "publish-merge-head-changed"
  | "publish-merge-base-moved"
  | "publish-merge-blocked"
  | "publish-merge-method-not-allowed"
  | "publish-merge-pending"
  | "publish-merge-outcome-unknown"
  | "pr-retargeted"
  | "publish-close-failed"
  | "publish-close-unconfirmed"
  | "publish-comment-unsupported"
  | "publish-branch-delete-failed"
  | "publish-branch-delete-rejected"
  | "publish-checks-failed"
  | "publish-checks-pending"
  | "publish-checks-unknown"
  | "publish-not-mergeable"
  | "publish-no-checks"
  | "publish-auto-merge-failed"
  | "auto-merge-disarm-failed"
  | "auto-merge-unavailable"
  | "publish-poll-failed"
  | "publish-audit-failed";

export class PublishError extends Error {
  readonly code: PublishFailure;

  constructor(code: PublishFailure) {
    super(code);
    this.code = code;
  }
}

export function normalizePublishMergedAt(value: unknown): string {
  if (typeof value !== "string" || value.length > 64)
    throw new PublishError("publish-pr-failed");
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()))
    throw new PublishError("publish-pr-failed");
  return date.toISOString();
}

export interface PullRequestCommentOutcome {
  outcome: "posted" | "existing" | "skipped";
  author: string;
}

export interface PublishProvider {
  repository(remote: string): Promise<string>;
  remoteHead(destination: PublishDestination): Promise<string | null>;
  deleteBranch(
    destination: PublishDestination,
    expectedHead: string,
  ): Promise<"deleted" | "absent">;
  push(
    destination: PublishDestination,
    head: string,
    expectedRemoteHead: string | null,
    options?: { taskLease: true },
  ): Promise<void>;
  ensureReviewBase(
    destination: PublishDestination,
    repository: string,
    baseHead: string,
    authorize: (transfer: boolean) => void,
  ): Promise<void>;
  findPullRequest(
    destination: PublishDestination,
    recoveringHead?: string,
    afterPrNumber?: number,
    options?: { taskLookup: true },
  ): Promise<PublishPullRequest | null>;
  findOpenBranchPullRequest(
    destination: PublishDestination,
  ): Promise<PublishPullRequest | null>;
  readPullRequest(
    destination: PublishDestination,
    number: number,
    options?: { detectRetarget: true; taskDetails?: true },
  ): Promise<PublishPullRequest>;
  containsCommit?(
    destination: PublishDestination,
    ancestor: string,
    head: string,
  ): Promise<boolean>;
  openPullRequest(
    destination: PublishDestination,
    title: string,
    body: string,
  ): Promise<void>;
  updatePullRequest?(
    destination: PublishDestination,
    number: number,
    title: string,
    body: string,
  ): Promise<void>;
  baseEnforcement?(destination: PublishDestination): Promise<BaseEnforcement>;
  mergePullRequest(
    destination: PublishDestination,
    number: number,
    method: MergeMethod,
    expectedHead: string,
    mergeMessage?: { subject?: string; body: string },
  ): Promise<void>;
  findPullRequestComment?(
    destination: PublishDestination,
    number: number,
    comment: string,
  ): Promise<boolean>;
  ensurePullRequestComment?(
    destination: PublishDestination,
    number: number,
    comment: string,
    options?: {
      // A newer comment must follow the latest matching body, if there is one.
      readonly supersedes: readonly string[];
      readonly onlyIfPresent?: boolean;
      readonly equivalentBody?: string;
    },
  ): Promise<PullRequestCommentOutcome>;
  closePullRequest(
    destination: PublishDestination,
    number: number,
  ): Promise<void>;
  setAutoMerge(
    destination: PublishDestination,
    number: number,
    method: AutoMerge,
    expectedHead: string,
  ): Promise<void>;
}
