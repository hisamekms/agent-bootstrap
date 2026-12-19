import { pullRequestContentDigest } from "./pr-content.ts";
import { execFile } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import { homedir } from "node:os";
import {
  checkLocalIntegrationRepositoryFiles,
  validateRepositoryConfig,
} from "../git-integration.ts";
import {
  builtInCredentialScanner,
  credentialScanClean,
  proposalCredentialCheck,
  type CredentialScanner,
} from "../local-orchestrator/credential-scan.ts";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";
import {
  autoMergeMethods,
  normalizePublishMergedAt,
  validPublishRemote,
  validPublishRef,
  PublishError,
  type PublishDestination,
  type PublishCheckState,
  type PublishFailure,
  type PublishProvider,
  type PublishPrFacts,
  type PublishPullRequest,
} from "./port.ts";

const headPattern = /^[0-9a-f]{40}$/;
const repositoryPattern = "[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}";
const remoteUrl = new RegExp(
  `^(?:https://github\\.com/|git@github\\.com:|ssh://git@github\\.com/)(${repositoryPattern})$`,
);
const prFields =
  "number,url,state,headRefOid,headRefName,baseRefOid,baseRefName,isCrossRepository,statusCheckRollup,autoMergeRequest,mergeable,mergeStateStatus,reviewDecision,additions,deletions,changedFiles";

// Relay the credential protocol through the checkout's Git configuration.
// The private repository and the publisher process never receive the helpers'
// configuration or credential contents.
const checkoutCredentialHelper = `!f() {
  case "$1" in
    get) action=fill ;;
    store) action=approve ;;
    erase) action=reject ;;
    *) exit 1 ;;
  esac
  unset GIT_CONFIG_PARAMETERS GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_PREFIX
  exec /usr/bin/git -C "$AB_PUBLISH_CHECKOUT" credential "$action"
}; f`;

type Command = (
  binary: "git" | "gh",
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  stdin?: string,
) => Promise<{ stdout: string; diagnostic: string; ok: boolean }>;

function outsideCheckout(checkout: string, path: string) {
  const fromCheckout = relative(checkout, path);
  return (
    fromCheckout === ".." ||
    fromCheckout.startsWith(".." + sep) ||
    isAbsolute(fromCheckout)
  );
}

function realPath(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function githubCli(checkout: string, path: string) {
  const repo = realPath(checkout);
  for (const directory of path.split(delimiter).filter(isAbsolute)) {
    try {
      const executable = realpathSync(join(directory, "gh"));
      if (!outsideCheckout(repo, executable)) continue;
      accessSync(executable, constants.X_OK);
      return executable;
    } catch {
      // A host PATH entry may not contain gh.
    }
  }
}
const execute: Command = (binary, args, cwd, env, stdin) =>
  new Promise((resolve) => {
    const executable =
      binary === "git" ? "/usr/bin/git" : githubCli(cwd, env.PATH ?? "");
    if (!executable) {
      resolve({ stdout: "", diagnostic: "", ok: false });
      return;
    }
    const child = execFile(
      executable,
      [...args],
      {
        cwd,
        env,
        shell: false,
        timeout: 30_000,
        killSignal: "SIGKILL",
        maxBuffer: 512 * 1024,
      },
      (error, stdout, stderr) =>
        resolve({ stdout, diagnostic: stderr, ok: !error }),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  });

function checkState(row: Record<string, unknown>): PublishCheckState {
  const result = row.conclusion || row.state;
  if (
    [
      "FAILURE",
      "ERROR",
      "CANCELLED",
      "TIMED_OUT",
      "ACTION_REQUIRED",
      "STARTUP_FAILURE",
      "STALE",
    ].some((state) => state === result)
  )
    return "fail";
  return ["SUCCESS", "NEUTRAL", "SKIPPED"].some((state) => state === result)
    ? "pass"
    : "pending";
}

function boundedCheckName(raw: string) {
  let name = "";
  // Reserve room for all 50 checks within a publish journal event.
  for (const char of raw.replace(/\p{C}/gu, " ").trim()) {
    if (Buffer.byteLength(JSON.stringify(name + char)) > 32) break;
    name += char;
  }
  return name.trimEnd();
}

async function checkFacts(
  value: unknown,
  destination: PublishDestination,
  scan?: CredentialScanner,
) {
  if (!Array.isArray(value)) return { checks: "unknown" } as const;
  const checkCounts = { pass: 0, pending: 0, fail: 0 };
  const checkRuns: NonNullable<PublishPrFacts["checkRuns"]> = [];
  if (value.length === 0)
    return { checks: "none", checkRuns, checkCounts } as const;
  const visible: { raw: string; name: string; state: PublishCheckState }[] = [];
  for (const item of value as unknown[]) {
    const row =
      item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const state = checkState(row);
    checkCounts[state]++;
    if (visible.length === 50) continue;
    const label = row.name ?? row.context;
    const raw = typeof label === "string" ? label : "";
    visible.push({ raw, name: boundedCheckName(raw), state });
  }
  // Screen both what GitHub returned and what will appear in the journal.
  const sources = visible.map(({ raw, name }) => [raw, name]);
  const screen = proposalCredentialCheck(scan ?? builtInCredentialScanner);
  const screened = await screen(sources);
  // Reserve space for the pinned destination and other fields in the journal.
  let remaining = 2600 - Buffer.byteLength(JSON.stringify(destination));
  for (const [i, { name, state }] of visible.entries()) {
    const entry = {
      name: credentialScanClean(screened[i] ?? null)
        ? name || "チェック"
        : "名前非表示",
      state,
    };
    remaining -= Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (remaining < 0) break;
    checkRuns.push(entry);
  }
  const checks = checkCounts.fail
    ? "failed"
    : checkCounts.pending
      ? "pending"
      : "passed";
  return { checks, checkRuns, checkCounts } as const;
}

function mergeability(
  row: Record<string, unknown>,
  checks: PublishPullRequest["checks"],
  review: PublishPrFacts["review"],
): NonNullable<PublishPrFacts["mergeable"]> {
  const status = row.mergeStateStatus;
  if (row.mergeable === "CONFLICTING" || status === "DIRTY") return "conflict";
  if (status === "BEHIND" || status === "DRAFT") return "blocked";
  if (status === "BLOCKED") {
    // GitHub also reports BLOCKED while required checks are running. If no
    // other blocker is known, let GitHub decide whether auto-merge can arm.
    return checks === "pending" &&
      row.mergeable === "MERGEABLE" &&
      review !== "review-required" &&
      review !== "changes-requested"
      ? "unknown"
      : "blocked";
  }
  return row.mergeable === "MERGEABLE" && status !== "UNKNOWN"
    ? "clean"
    : "unknown";
}

function reviewDecision(value: unknown): NonNullable<PublishPrFacts["review"]> {
  switch (value) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes-requested";
    case "REVIEW_REQUIRED":
      return "review-required";
    default:
      return "none";
  }
}

async function pullRequest(
  value: unknown,
  destination: PublishDestination,
  scan?: CredentialScanner,
  {
    anyBase = false,
    detectRetarget = false,
    taskDetails = false,
  }: {
    anyBase?: boolean;
    detectRetarget?: boolean;
    taskDetails?: boolean;
  } = {},
): Promise<PublishPullRequest> {
  if (!value || typeof value !== "object")
    throw new PublishError("publish-pr-failed");
  const row = value as Record<string, unknown>;
  const state =
    row.state === "OPEN"
      ? "open"
      : row.state === "MERGED"
        ? "merged"
        : row.state === "CLOSED"
          ? "closed"
          : null;
  const { number, url, headRefOid, baseRefOid } = row;
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    typeof url !== "string" ||
    url.toLowerCase() !==
      `https://github.com/${destination.repository}/pull/${number}`.toLowerCase() ||
    !url.startsWith("https://github.com/") ||
    !state ||
    typeof headRefOid !== "string" ||
    !headPattern.test(headRefOid) ||
    row.headRefName !== destination.branch ||
    !validPublishRef(row.baseRefName) ||
    row.isCrossRepository !== false
  )
    throw new PublishError("publish-pr-failed");
  const baseChanged = !anyBase && row.baseRefName !== destination.base;
  if (baseChanged && !(taskDetails && state !== "open"))
    throw new PublishError(
      detectRetarget ? "publish-destination-changed" : "publish-pr-failed",
    );
  const request = row.autoMergeRequest as
    { mergeMethod?: unknown } | null | undefined;
  const method =
    typeof request?.mergeMethod === "string"
      ? request.mergeMethod.toLowerCase()
      : "off";
  const autoMerge = autoMergeMethods.find((entry) => entry === method);
  if (!autoMerge) throw new PublishError("publish-pr-failed");
  const stats: PublishPrFacts = {};
  for (const key of ["additions", "deletions", "changedFiles"] as const) {
    const value = row[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      stats[key] = value;
  }
  const checkResults = await checkFacts(
    row.statusCheckRollup,
    destination,
    scan,
  );
  const review = reviewDecision(row.reviewDecision);
  return {
    number,
    url,
    head: headRefOid,
    ...(typeof baseRefOid === "string" &&
      headPattern.test(baseRefOid) && {
        baseHead: baseRefOid,
      }),
    state,
    ...(baseChanged && { baseChanged }),
    ...checkResults,
    mergeable: mergeability(row, checkResults.checks, review),
    review,
    ...stats,
    autoMerge,
  };
}

export function githubGh(
  checkout: string,
  hostEnv = process.env,
  run: Command = execute,
  scan?: CredentialScanner,
): PublishProvider {
  const checkoutPath = realPath(checkout);
  const path = hostEnv.PATH?.split(delimiter)
    .filter(
      (entry) =>
        isAbsolute(entry) && outsideCheckout(checkoutPath, realPath(entry)),
    )
    .join(delimiter);
  const ghConfigDir = hostEnv.GH_CONFIG_DIR;
  const commonEnv = {
    HOME: hostEnv.HOME ?? homedir(),
    PATH: path || "/usr/bin:/bin",
    ...(hostEnv.XDG_CONFIG_HOME && {
      XDG_CONFIG_HOME: hostEnv.XDG_CONFIG_HOME,
    }),
    // Git can use gh auth git-credential, which needs the same host login.
    ...(ghConfigDir &&
      isAbsolute(ghConfigDir) && { GH_CONFIG_DIR: ghConfigDir }),
    LC_ALL: "C",
  };
  const gitEnv = {
    ...commonEnv,
    ...(hostEnv.SSH_AUTH_SOCK && { SSH_AUTH_SOCK: hostEnv.SSH_AUTH_SOCK }),
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_GRAFT_FILE: "/dev/null",
    GIT_ALLOW_PROTOCOL: "https:ssh",
    GIT_SSH_COMMAND: "/usr/bin/ssh",
    SSH_ASKPASS_REQUIRE: "never",
    GIT_SSH_VARIANT: "ssh",
  };
  const ghEnv = {
    ...commonEnv,
    GH_HOST: "github.com",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    GH_PAGER: "cat",
    NO_COLOR: "1",
  };
  const git = (args: readonly string[], env: NodeJS.ProcessEnv = gitEnv) =>
    run("git", ["-c", "core.hooksPath=/dev/null", ...args], checkout, env);
  const gh = (args: readonly string[], body?: string) =>
    run("gh", args, checkout, ghEnv, body);
  let commentLogin: Promise<string> | undefined;

  const output = (
    result: Awaited<ReturnType<Command>>,
    code: PublishFailure,
  ) => {
    if (!result.ok) throw new PublishError(code);
    return result.stdout;
  };
  const json = (stdout: string): unknown => {
    try {
      return JSON.parse(stdout) as unknown;
    } catch {
      throw new PublishError("publish-pr-failed");
    }
  };
  const remoteDestination = async (remote: string) => {
    if (!validPublishRemote(remote))
      throw new PublishError("publish-destination-invalid");
    const read = async (push: boolean) => {
      const raw = output(
        await git([
          "remote",
          "get-url",
          ...(push ? ["--push"] : []),
          "--all",
          "--",
          remote,
        ]),
        "publish-destination-invalid",
      );
      const url = raw.replace(/\r?\n$/, "");
      const repository = remoteUrl
        .exec(url)?.[1]
        ?.replace(/\.git$/, "")
        .toLowerCase();
      return { url, repository };
    };
    const [fetch, push] = await Promise.all([read(false), read(true)]);
    const repository = fetch.repository;
    if (
      !repository ||
      repository !== push.repository ||
      repository.endsWith("/.") ||
      repository.endsWith("/..") ||
      repository.endsWith("/")
    )
      throw new PublishError("publish-destination-invalid");
    return { repository, fetchUrl: fetch.url, pushUrl: push.url };
  };
  const checkDestination = async (destination: PublishDestination) => {
    const resolved = await remoteDestination(destination.remote);
    if (resolved.repository !== destination.repository)
      throw new PublishError("publish-destination-changed");
    return resolved;
  };
  const checkTransferUrl = async (url: string, push: boolean, invoke = git) => {
    // Passing a literal URL avoids resolving the configured remote a second
    // time. Git still applies URL rewrites to literals, so reject a second hop.
    const alias = "agent-bootstrap-publish-url-check";
    const resolved = output(
      await invoke(
        push
          ? ["-c", `remote.${alias}.url=${url}`, "remote", "-v"]
          : ["ls-remote", "--get-url", "--", url],
      ),
      "publish-destination-invalid",
    );
    const matches = push
      ? resolved
          .split(/\r?\n/)
          .filter(
            (line) => line.startsWith(`${alias}\t`) && line.endsWith(" (push)"),
          )
      : [resolved.replace(/\r?\n$/, "")];
    const expected = push ? `${alias}\t${url} (push)` : url;
    if (matches.length !== 1 || matches[0] !== expected)
      throw new PublishError("publish-destination-changed");
  };
  const preventRedirects = (url: string) =>
    url.startsWith("https://")
      ? ["-c", `http.${url}.followRedirects=false`]
      : [];
  const ref = (destination: PublishDestination) =>
    `refs/heads/${destination.branch}`;
  const repo = (destination: PublishDestination) => [
    "--repo",
    `github.com/${destination.repository}`,
  ];
  const listPullRequests = async (
    destination: PublishDestination,
    state: "all" | "open",
    anyBase = false,
  ) => {
    const value = json(
      output(
        await gh([
          "pr",
          "list",
          ...repo(destination),
          "--head",
          destination.branch,
          ...(anyBase ? [] : ["--base", destination.base]),
          "--state",
          state,
          "--limit",
          "100",
          "--json",
          prFields,
        ]),
        "publish-pr-failed",
      ),
    );
    if (!Array.isArray(value)) throw new PublishError("publish-pr-failed");
    return value.filter(
      (item) =>
        item && typeof item === "object" && item.isCrossRepository === false,
    );
  };

  const remoteHead = async (destination: PublishDestination) => {
    const { fetchUrl } = await checkDestination(destination);
    await checkTransferUrl(fetchUrl, false);
    const stdout = output(
      await git([
        ...preventRedirects(fetchUrl),
        "ls-remote",
        "--refs",
        "--upload-pack=git-upload-pack",
        "--",
        fetchUrl,
        ref(destination),
      ]),
      "publish-poll-failed",
    ).trim();
    if (!stdout) return null;
    const [head, name] = stdout.split("\t");
    if (!head || !headPattern.test(head) || name !== ref(destination))
      throw new PublishError("publish-poll-failed");
    return head;
  };
  const pushRef = async (
    destination: PublishDestination,
    refspec: string,
    lease?: string,
  ) => {
    const { pushUrl } = await checkDestination(destination);
    await checkTransferUrl(pushUrl, true);
    return git([
      ...preventRedirects(pushUrl),
      "push",
      "--porcelain",
      "--no-verify",
      "--no-signed",
      "--no-follow-tags",
      "--recurse-submodules=no",
      "--receive-pack=git-receive-pack",
      ...(lease ? [`--force-with-lease=${lease}`] : []),
      "--",
      pushUrl,
      refspec,
    ]);
  };

  async function commentLookup(
    destination: PublishDestination,
    number: number,
  ) {
    commentLogin ??= gh(["api", "user", "--jq", ".login"])
      .then((result) => {
        const login = output(result, "publish-close-failed").trim();
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(login))
          throw new PublishError("publish-close-failed");
        return login;
      })
      .catch(() => {
        commentLogin = undefined;
        throw new PublishError("publish-close-failed");
      });
    const login = await commentLogin;
    return {
      login,
      latestComment: async (body: string) => {
        const matches = output(
          await gh([
            "api",
            "--paginate",
            `repos/${destination.repository}/issues/${number}/comments?per_page=100`,
            "--jq",
            `.[] | select(.body == ${JSON.stringify(body)} and .user.login == ${JSON.stringify(login)}) | .id`,
          ]),
          "publish-close-failed",
        ).trim();
        let latest = 0n;
        for (const id of matches ? matches.split("\n") : []) {
          if (!/^[1-9][0-9]*$/.test(id))
            throw new PublishError("publish-close-failed");
          const numericId = BigInt(id);
          if (numericId > latest) latest = numericId;
        }
        return latest;
      },
    };
  }

  return {
    async repository(remote) {
      return (await remoteDestination(remote)).repository;
    },
    remoteHead,
    async deleteBranch(destination, expectedHead) {
      if (
        !validPublishRef(destination.branch) ||
        !destination.branch.startsWith("ab/")
      )
        throw new PublishError("publish-destination-invalid");
      if (!headPattern.test(expectedHead))
        throw new PublishError("publish-stale-head");
      const head = await remoteHead(destination);
      if (head === null) return "absent";
      if (head !== expectedHead)
        throw new PublishError("publish-remote-head-changed");
      const branchRef = ref(destination);
      const result = await pushRef(
        destination,
        `:${branchRef}`,
        `${branchRef}:${expectedHead}`,
      );
      if (!result.ok) {
        const stale =
          /^!\t[^\t\n]+\t\[rejected\] \((?:stale info|remote ref updated since checkout)\)\r?$/m.test(
            result.stdout,
          );
        const refused =
          /^!\t[^\t\r\n]+\t\[remote rejected\](?: \([^\r\n]*\))?\r?$/m.test(
            result.stdout,
          ) ||
          /^(?:remote: (?:Write access to repository not granted\.|Permission to [^\r\n]+ denied to [^\r\n]+\.)|ERROR: Permission to [^\r\n]+ denied to [^\r\n]+\.)\r?$/m.test(
            result.diagnostic,
          );
        throw new PublishError(
          stale
            ? "publish-remote-head-changed"
            : refused
              ? "publish-branch-delete-rejected"
              : "publish-branch-delete-failed",
        );
      }
      return "deleted";
    },
    async push(destination, head, expectedRemoteHead, options) {
      if (
        !headPattern.test(head) ||
        (expectedRemoteHead !== null && !headPattern.test(expectedRemoteHead))
      )
        throw new PublishError("publish-stale-head");
      if (
        !options?.taskLease &&
        expectedRemoteHead &&
        !(await git(["merge-base", "--is-ancestor", expectedRemoteHead, head]))
          .ok
      )
        throw new PublishError("publish-non-fast-forward");
      if (
        options?.taskLease &&
        (!validPublishRef(destination.branch) ||
          !destination.branch.startsWith("ab/") ||
          destination.branch === destination.base)
      )
        throw new PublishError("publish-destination-invalid");
      const branchRef = ref(destination);
      const result = await pushRef(
        destination,
        `${head}:${branchRef}`,
        options?.taskLease
          ? `${branchRef}:${expectedRemoteHead ?? ""}`
          : undefined,
      );
      if (!result.ok) {
        const rejected =
          /^!\t[^\t\n]+\t\[rejected\] \((?:non-fast-forward|fetch first)\)\r?$/m.test(
            result.stdout,
          );
        throw new PublishError(
          rejected ? "publish-non-fast-forward" : "publish-push-failed",
        );
      }
    },
    async ensureReviewBase(destination, repository, baseHead, authorize) {
      if (!headPattern.test(baseHead) || !validPublishRef(destination.branch))
        throw new PublishError("publish-stale-head");
      checkLocalIntegrationRepositoryFiles(repository);
      const local = (args: readonly string[]) =>
        git([`--git-dir=${repository}`, ...args], {
          ...gitEnv,
          GIT_ALLOW_PROTOCOL: "",
          GIT_NO_LAZY_FETCH: "1",
        });
      const code = "publish-poll-failed";
      const ref =
        destination.branch === destination.base
          ? "refs/ab/concierge-base"
          : `refs/ab/remote-base/${destination.branch}`;
      validateRepositoryConfig(
        output(
          await local([
            "config",
            "--local",
            "--no-includes",
            "--null",
            "--list",
          ]),
          code,
        ),
      );
      const isCommit = async () => {
        const result = await local(["cat-file", "-t", baseHead]);
        return result.ok && result.stdout.trim() === "commit";
      };
      const isPinned = async () => {
        const result = await local([
          "for-each-ref",
          "--format=%(refname)%00%(objectname)%00%(symref)",
          ref,
        ]);
        return result.ok && result.stdout.trim() === `${ref}\0${baseHead}\0`;
      };
      if (await isCommit()) {
        if (await isPinned()) return;
        authorize(false);
      } else {
        const { pushUrl } = await checkDestination(destination);
        await checkTransferUrl(pushUrl, false, local);
        authorize(true);
        const https = pushUrl.startsWith("https://");
        const credentials = https
          ? [
              "-c",
              "credential.helper=",
              "-c",
              `credential.${pushUrl}.helper=${checkoutCredentialHelper}`,
              "-c",
              `credential.${pushUrl}.useHttpPath=true`,
            ]
          : [];
        output(
          await git(
            [
              `--git-dir=${repository}`,
              ...credentials,
              ...preventRedirects(pushUrl),
              "-c",
              "fetch.fsckObjects=true",
              // Default negotiation sends local commits as haves, so a moved
              // base transfers only the new history.
              "fetch",
              "--no-tags",
              "--no-prune",
              "--no-prune-tags",
              "--no-recurse-submodules",
              "--no-auto-maintenance",
              "--no-write-fetch-head",
              "--upload-pack=git-upload-pack",
              "--refmap=",
              "--",
              pushUrl,
              baseHead,
            ],
            {
              ...gitEnv,
              GIT_NO_LAZY_FETCH: "1",
              ...(https && { AB_PUBLISH_CHECKOUT: checkout }),
            },
          ),
          code,
        );
        if (!(await isCommit())) throw new PublishError(code);
      }
      // Pin only the verified object. A symbolic ref must never update a branch.
      output(await local(["update-ref", "--no-deref", ref, baseHead]), code);
      if (!(await isPinned())) throw new PublishError(code);
    },
    async findPullRequest(
      destination,
      recoveringHead,
      afterPrNumber = 0,
      options,
    ) {
      const value = await listPullRequests(
        destination,
        recoveringHead ? "all" : "open",
        options?.taskLookup,
      );
      const candidates = value.filter(
        (item) =>
          typeof item.number === "number" && item.number > afterPrNumber,
      );
      const candidate =
        candidates.find((item) => item.state === "OPEN") ??
        candidates.find((item) => item.headRefOid === recoveringHead);
      return candidate
        ? pullRequest(candidate, destination, scan, {
            detectRetarget: options?.taskLookup === true,
          })
        : null;
    },
    async findOpenBranchPullRequest(destination) {
      await checkDestination(destination);
      const candidates = await listPullRequests(destination, "open", true);
      const candidate = candidates.find((item) => item.state === "OPEN");
      return candidate
        ? pullRequest(candidate, destination, scan, { anyBase: true })
        : null;
    },
    async readPullRequest(destination, number, options) {
      const details = options?.taskDetails;
      const detailFields = `${prFields},title,body,mergeCommit,mergedAt`;
      const view = (fields: string) =>
        gh([
          "pr",
          "view",
          String(number),
          ...repo(destination),
          "--json",
          fields,
        ]);
      let result = await view(
        details ? `${detailFields},isInMergeQueue` : prFields,
      );
      if (
        details &&
        !result.ok &&
        /unknown (?:json )?field:?\s*["'`]?isInMergeQueue\b/i.test(
          result.diagnostic,
        )
      )
        result = await view(detailFields);
      const raw = json(output(result, "publish-pr-failed"));
      const pr = await pullRequest(raw, destination, scan, options);
      if (pr.number !== number) throw new PublishError("publish-pr-failed");
      if (!details) return pr;
      const row = raw as {
        title?: unknown;
        body?: unknown;
        mergeCommit?: { oid?: unknown } | null;
        mergedAt?: unknown;
        isInMergeQueue?: unknown;
      };
      if (typeof row.title !== "string" || typeof row.body !== "string")
        throw new PublishError("publish-pr-failed");
      pr.contentDigest = pullRequestContentDigest(row.title, row.body);
      if (pr.state === "open") {
        pr.title = row.title;
        pr.body = row.body;
      }
      if (pr.state === "open") {
        if (row.isInMergeQueue === true) pr.remoteMergeQueue = true;
        if (typeof row.isInMergeQueue !== "boolean")
          pr.remoteMergeQueueUnknown = true;
      }
      if (pr.state === "merged") {
        pr.mergedAt = normalizePublishMergedAt(row.mergedAt);
        if (row.mergeCommit === null || row.mergeCommit === undefined)
          return pr;
        const commit = row.mergeCommit?.oid;
        if (typeof commit !== "string" || !headPattern.test(commit))
          throw new PublishError("publish-pr-failed");
        const commitFacts = async (sha: string) => {
          const result = json(
            output(
              await gh([
                "api",
                `repos/${destination.repository}/git/commits/${sha}`,
              ]),
              "publish-poll-failed",
            ),
          ) as {
            sha?: unknown;
            parents?: { sha?: unknown }[];
            tree?: { sha?: unknown };
          } | null;
          if (result?.sha !== sha) throw new PublishError("publish-pr-failed");
          return result;
        };
        const result = await commitFacts(commit);
        const parents = result.parents;
        const parent = Array.isArray(parents) ? parents[0]?.sha : undefined;
        if (!parents || typeof parent !== "string" || !headPattern.test(parent))
          throw new PublishError("publish-pr-failed");
        pr.mergeCommit = commit;
        pr.mergeBase = parent;
        pr.mergeMethod = "unverified";
        const method =
          parents.length === 1
            ? "squash"
            : parents.length === 2 && parents[1]?.sha === pr.head
              ? "merge"
              : null;
        if (method) {
          const head = await commitFacts(pr.head);
          const tree = result.tree?.sha;
          // On the approved base, the only accepted result is the head's tree.
          if (
            typeof tree === "string" &&
            headPattern.test(tree) &&
            head.tree?.sha === tree
          )
            pr.mergeMethod = method;
        }
      }
      return pr;
    },
    async containsCommit(destination, ancestor, head) {
      if (!headPattern.test(ancestor) || !headPattern.test(head))
        throw new PublishError("publish-stale-head");
      const result = json(
        output(
          await gh([
            "api",
            `repos/${destination.repository}/compare/${ancestor}...${head}?per_page=1`,
          ]),
          "publish-poll-failed",
        ),
      ) as { status?: unknown } | null;
      if (result?.status === "ahead" || result?.status === "identical")
        return true;
      if (result?.status === "behind" || result?.status === "diverged")
        return false;
      throw new PublishError("publish-poll-failed");
    },
    async openPullRequest(destination, title, body) {
      output(
        await gh(
          [
            "pr",
            "create",
            ...repo(destination),
            "--head",
            destination.branch,
            "--base",
            destination.base,
            `--title=${title}`,
            "--body-file",
            "-",
          ],
          body,
        ),
        "publish-pr-failed",
      );
    },
    async updatePullRequest(destination, number, title, body) {
      output(
        await gh(
          [
            "pr",
            "edit",
            String(number),
            ...repo(destination),
            `--title=${title}`,
            "--body-file",
            "-",
          ],
          body,
        ),
        "publish-pr-failed",
      );
    },
    async baseEnforcement(destination) {
      const branch = encodeURIComponent(destination.base);
      try {
        const rules = await gh([
          "api",
          `repos/${destination.repository}/rules/branches/${branch}`,
        ]);
        let status = undefined;
        if (rules.ok) {
          const value = JSON.parse(rules.stdout) as unknown;
          if (Array.isArray(value)) {
            const requirements = value
              .filter((rule) => rule?.type === "required_status_checks")
              .map(
                (rule) => rule.parameters?.strict_required_status_checks_policy,
              );
            if (requirements.includes(true)) return "strict";
            if (
              requirements.length &&
              requirements.every((required) => required === false)
            )
              status = "not-strict" as const;
          }
        }
        const classic = await gh([
          "api",
          `repos/${destination.repository}/branches/${branch}/protection`,
        ]);
        if (classic.ok) {
          const value = JSON.parse(classic.stdout) as {
            required_status_checks?: { strict?: unknown } | null;
          } | null;
          const strict = value?.required_status_checks?.strict;
          if (strict === true) return "strict";
          if (strict === false || value?.required_status_checks === null)
            return "not-strict";
        }
        return status ?? "unknown";
      } catch {
        return "unknown";
      }
    },
    async mergePullRequest(
      destination,
      number,
      method,
      expectedHead,
      mergeMessage,
    ) {
      const message = method === "rebase" ? undefined : mergeMessage;
      const result = await gh(
        [
          "pr",
          "merge",
          String(number),
          ...repo(destination),
          `--${method}`,
          "--match-head-commit",
          expectedHead,
          ...(message?.subject === undefined
            ? []
            : [`--subject=${message.subject}`]),
          ...(message ? ["--body-file", "-"] : []),
        ],
        // gh omits the commit body field if the supplied string is empty.
        message && (message.body || "\n"),
      );
      if (result.ok) return;
      const diagnostic = result.diagnostic ?? "";
      if (
        /(?:squash merges?|merge commits?|rebase merges?|merge method).*(?:not allowed|not enabled|disabled|not supported)|(?:does not allow|does not support) (?:squash|merge commits?|rebase)/i.test(
          diagnostic,
        )
      )
        throw new PublishError("publish-merge-method-not-allowed");
      if (
        /head (?:sha|commit|ref|branch).*(?:does not match|changed|modified|doesn.t match)|expected head (?:sha|commit)/i.test(
          diagnostic,
        )
      )
        throw new PublishError("publish-merge-head-changed");
      if (
        /base (?:branch|sha|commit).*(?:changed|modified)|out.of.date|(?:branch|head).*(?:not up to date|is behind)/i.test(
          diagnostic,
        )
      )
        throw new PublishError("publish-merge-base-moved");
      if (
        /base branch policy|branch protection|protected branch|required (?:status|check|review)|not mergeable|merge conflict|merge queue|cannot be cleanly created|merge.*blocked/i.test(
          diagnostic,
        )
      )
        throw new PublishError("publish-merge-blocked");
      throw new PublishError("publish-merge-failed");
    },
    async findPullRequestComment(destination, number, comment) {
      const { latestComment } = await commentLookup(destination, number);
      return (await latestComment(comment)) > 0n;
    },
    async ensurePullRequestComment(destination, number, comment, options) {
      // The comment and close are separate remote effects. Reconcile the
      // comment first so a successful comment survives a failed close.
      const { login, latestComment } = await commentLookup(destination, number);
      let superseded = 0n;
      for (const body of options?.supersedes ?? []) {
        const id = await latestComment(body);
        if (id > superseded) superseded = id;
      }
      if (options?.onlyIfPresent && !superseded)
        return { outcome: "skipped", author: login };
      if ((await latestComment(comment)) > superseded)
        return { outcome: "existing", author: login };
      if (
        options?.equivalentBody &&
        (await latestComment(options.equivalentBody)) > superseded
      )
        return { outcome: "existing", author: login };
      output(
        await gh(
          [
            "pr",
            "comment",
            String(number),
            ...repo(destination),
            "--body-file",
            "-",
          ],
          comment,
        ),
        "publish-close-failed",
      );
      return { outcome: "posted", author: login };
    },
    async closePullRequest(destination, number) {
      output(
        await gh(["pr", "close", String(number), ...repo(destination)]),
        "publish-close-failed",
      );
    },
    async setAutoMerge(destination, number, method, expectedHead) {
      const result = await gh([
        "pr",
        "merge",
        String(number),
        ...repo(destination),
        ...(method === "off"
          ? ["--disable-auto"]
          : ["--auto", `--${method}`, "--match-head-commit", expectedHead]),
      ]);
      if (!result.ok)
        throw new PublishError(
          /auto.?merge is not (?:allowed|enabled)|auto.?merge.*(?:disabled|not (?:allowed|enabled))|no required (?:status )?checks|protected branch rules not configured|clean status/i.test(
            result.diagnostic,
          )
            ? "auto-merge-unavailable"
            : "publish-auto-merge-failed",
        );
    },
  };
}
