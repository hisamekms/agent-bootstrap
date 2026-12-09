import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeConfig, parseConfig } from "../src/config/layers.ts";
import { githubGh } from "../src/publish/github-gh.ts";
import { publishDefaults } from "../src/publish/port.ts";

test("publishing config validates Git names and merges private layers only", () => {
  const user = parseConfig(
    {
      version: 1,
      publish: {
        remote: "origin",
        base: "release/stable",
        autoMerge: "merge",
        mergeMethod: "rebase",
      },
    },
    "user",
  );
  const local = parseConfig(
    {
      version: 1,
      publish: { enabled: true, remote: "upstream", autoMerge: "off" },
    },
    "local",
  );
  assert.deepEqual(mergeConfig(user, undefined, local).config.publish, {
    enabled: true,
    remote: "upstream",
    base: "release/stable",
    autoMerge: "off",
    mergeMethod: "rebase",
  });
  assert.equal(
    mergeConfig(user, undefined, local).sources["publish.base"],
    "user",
  );
  assert.equal(publishDefaults.enabled, false);
  assert.equal(publishDefaults.mergeMethod, "squash");
  assert.throws(
    () =>
      parseConfig(
        { version: 1, publish: { mergeMethod: "merge" } },
        "approved",
      ),
    /disallowed/,
  );
  assert.throws(
    () => parseConfig(local, "approved"),
    /publish\. This key is disallowed in this layer\./,
  );
  assert.throws(
    () => mergeConfig(user, local, { version: 1 }),
    /publish\. This key is disallowed in this layer\./,
  );
  for (const enabled of [true, false]) {
    const input = { version: 1 as const, publish: { enabled } };
    assert.throws(() => parseConfig(input, "user"), /publish\.enabled/);
    assert.throws(
      () => mergeConfig(input, undefined, local),
      /publish\.enabled/,
    );
  }
  assert.throws(
    () =>
      parseConfig(
        {
          version: 1,
          publish: { remote: "origin=unexpected" },
        },
        "local",
      ),
    /publish\.remote/,
  );
  for (const field of ["remote", "base"]) {
    for (const value of [
      "--force",
      "@",
      "HEAD",
      "some/../ref",
      "a//b",
      ".hidden",
      "head.lock",
      "a b",
      "a:b",
      "a[b",
      "a\\b",
    ]) {
      assert.throws(
        () => parseConfig({ version: 1, publish: { [field]: value } }, "local"),
        {
          message: new RegExp("publish[.]" + field + "[.]"),
        },
      );
    }
  }
  for (const [key, value] of Object.entries({
    enabled: "true",
    autoMerge: "fast-forward",
    mergeMethod: "off",
  }))
    assert.throws(
      () => parseConfig({ version: 1, publish: { [key]: value } }, "local"),
      { message: new RegExp("publish[.]" + key + "[.]") },
    );
});

const destination = {
  remote: "origin",
  repository: "fixture/project",
  base: "main",
  branch: "ab/g2-aabbccdd",
};
const head = "b".repeat(40);
const prJson = {
  number: 5,
  url: "https://github.com/fixture/project/pull/5",
  state: "OPEN",
  headRefOid: head,
  headRefName: destination.branch,
  baseRefName: "main",
  isCrossRepository: false,
  statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
  autoMergeRequest: { mergeMethod: "SQUASH" },
};
const ok = (stdout = "") => ({ ok: true, stdout, diagnostic: "" });
const failed = (stdout: string, diagnostic: string) => ({
  ok: false,
  stdout,
  diagnostic,
});

test("GitHub branch deletion validates inputs and leases only the expected Goal ref", async () => {
  const url = "https://github.com/fixture/project.git";
  const ref = `refs/heads/${destination.branch}`;
  const commands: (readonly string[])[] = [];
  let remoteHead: string | null = head;
  let pushResult = ok(`-\t:${ref}\t[deleted]\n`);
  const provider = githubGh("/checkout", {}, async (_binary, args) => {
    commands.push(args);
    if (args.includes("get-url") || args.includes("--get-url"))
      return ok(`${url}\n`);
    if (args.includes("-v")) return ok(pushRemoteListing(url));
    if (args.includes("ls-remote"))
      return ok(remoteHead ? `${remoteHead}\t${ref}\n` : "");
    assert.ok(args.includes("push"));
    return pushResult;
  });
  for (const branch of ["main", "ab/../foreign", "ab/"])
    await assert.rejects(
      provider.deleteBranch({ ...destination, branch }, head),
      {
        code: "publish-destination-invalid",
      },
    );
  await assert.rejects(provider.deleteBranch(destination, "bad-sha"), {
    code: "publish-stale-head",
  });
  assert.equal(commands.length, 0);
  assert.equal(await provider.deleteBranch(destination, head), "deleted");
  assert.deepEqual(commands.at(-1)?.slice(-11), [
    "push",
    "--porcelain",
    "--no-verify",
    "--no-signed",
    "--no-follow-tags",
    "--recurse-submodules=no",
    "--receive-pack=git-receive-pack",
    `--force-with-lease=${ref}:${head}`,
    "--",
    url,
    `:${ref}`,
  ]);
  assert.ok(commands.at(-1)?.includes(`http.${url}.followRedirects=false`));
  pushResult = failed(`!\t:${ref}\t[rejected] (stale info)\n`, "");
  await assert.rejects(provider.deleteBranch(destination, head), {
    code: "publish-remote-head-changed",
  });
  pushResult = failed("", "push failed");
  await assert.rejects(provider.deleteBranch(destination, head), {
    code: "publish-branch-delete-failed",
  });
  for (const rejection of [
    failed(`!\t:${ref}\t[remote rejected] (repository rule violations)\n`, ""),
    failed("", "remote: Write access to repository not granted.\n"),
  ]) {
    pushResult = rejection;
    await assert.rejects(provider.deleteBranch(destination, head), {
      code: "publish-branch-delete-rejected",
    });
  }
  const attempts = commands.filter((args) => args.includes("push")).length;
  remoteHead = "a".repeat(40);
  await assert.rejects(provider.deleteBranch(destination, head), {
    code: "publish-remote-head-changed",
  });
  remoteHead = null;
  assert.equal(await provider.deleteBranch(destination, head), "absent");
  assert.equal(
    commands.filter((args) => args.includes("push")).length,
    attempts,
  );
});

test("GitHub branch deletion check finds open PRs into other bases", async () => {
  const pr = { ...prJson, baseRefName: "release" };
  const provider = githubGh("/checkout", {}, async (binary, args) => {
    if (binary === "git") return ok("https://github.com/fixture/project.git\n");
    if (args.includes("view")) return ok(JSON.stringify(pr));
    assert.ok(args.includes("list"));
    assert.ok(!args.includes("--base"));
    assert.equal(args[args.indexOf("--head") + 1], destination.branch);
    assert.equal(args[args.indexOf("--state") + 1], "open");
    return ok(JSON.stringify([pr]));
  });
  assert.equal(
    (await provider.findOpenBranchPullRequest(destination))?.number,
    5,
  );
  await assert.rejects(provider.readPullRequest(destination, 5), {
    code: "publish-pr-failed",
  });
  await assert.rejects(
    provider.readPullRequest(destination, 5, {
      detectRetarget: true,
    }),
    {
      code: "publish-destination-changed",
    },
  );
});

test("GitHub adapter ignores a foreign withdrawal comment and caches the author across close retries", async () => {
  const comment =
    "This Task was withdrawn because its change is already on main.";
  let commented = false;
  let closeAttempts = 0;
  let commentAttempts = 0;
  let loginLookups = 0;
  const comments = [{ body: comment, login: "someone-else", id: "122" }];
  const provider = githubGh(
    "/checkout",
    {},
    async (binary, args, _cwd, _env, body) => {
      assert.equal(binary, "gh");
      if (args[1] === "user") {
        assert.deepEqual(args, ["api", "user", "--jq", ".login"]);
        loginLookups++;
        return ok("fixture-user\n");
      }
      if (args[0] === "api") {
        assert.deepEqual(args, [
          "api",
          "--paginate",
          "repos/fixture/project/issues/5/comments?per_page=100",
          "--jq",
          `.[] | select(.body == ${JSON.stringify(comment)} and .user.login == "fixture-user") | .id`,
        ]);
        return ok(
          comments
            .filter(({ login }) => login === "fixture-user")
            .map(({ id }) => id)
            .join("\n"),
        );
      }
      assert.deepEqual(args.slice(2, 5), [
        "5",
        "--repo",
        "github.com/fixture/project",
      ]);
      if (args[1] === "comment") {
        assert.deepEqual(args.slice(5), ["--body-file", "-"]);
        assert.equal(body, comment);
        commentAttempts++;
        commented = true;
        comments.push({ body: comment, login: "fixture-user", id: "123" });
        return ok();
      }
      assert.equal(args[1], "close");
      assert.equal(commented, true);
      closeAttempts++;
      return closeAttempts === 1
        ? { ok: false, stdout: "", diagnostic: "" }
        : ok();
    },
  );
  assert.deepEqual(
    await provider.ensurePullRequestComment!(destination, 5, comment),
    { outcome: "posted", author: "fixture-user" },
  );
  await assert.rejects(provider.closePullRequest(destination, 5), {
    code: "publish-close-failed",
  });
  assert.deepEqual(
    await provider.ensurePullRequestComment!(destination, 5, comment),
    { outcome: "existing", author: "fixture-user" },
  );
  await provider.closePullRequest(destination, 5);
  assert.equal(commentAttempts, 1);
  assert.equal(closeAttempts, 2);
  assert.equal(loginLookups, 1);
});

for (const [condition, result] of [
  ["gh api user fails", failed("", "unavailable")],
  ["gh api user returns an empty login", ok("\n")],
  ["gh api user returns an invalid login", ok("invalid/login\n")],
] as const) {
  test(`GitHub adapter fails closed and retries lookup when ${condition}`, async () => {
    const commands: string[][] = [];
    let lookedUp = false;
    const provider = githubGh("/checkout", {}, async (_, args) => {
      commands.push([...args]);
      if (args[1] !== "user") return ok();
      if (lookedUp) return ok("fixture-user\n");
      lookedUp = true;
      return result;
    });
    await assert.rejects(
      provider.ensurePullRequestComment!(destination, 5, "Withdrawal comment."),
      { code: "publish-close-failed" },
    );
    const lookup = ["api", "user", "--jq", ".login"];
    assert.deepEqual(commands, [lookup]);
    await provider.ensurePullRequestComment!(
      destination,
      5,
      "Withdrawal comment.",
    );
    assert.deepEqual(commands[1], lookup);
    assert.deepEqual(
      commands.map((args) => args[0]),
      ["api", "api", "api", "pr"],
    );
  });
}

test("GitHub adapter fails closed without posting on a non-numeric comment ID", async () => {
  const commands: string[] = [];
  const provider = githubGh("/checkout", {}, async (_, args) => {
    commands.push(args[0]!);
    return args[1] === "user" ? ok("fixture-user\n") : ok("invalid\n");
  });
  await assert.rejects(
    provider.ensurePullRequestComment!(destination, 5, "Withdrawal comment."),
    { code: "publish-close-failed" },
  );
  assert.deepEqual(commands, ["api", "api"]);
});

test("GitHub adapter reconciles each withdrawal and correction in order, including legacy bodies", async () => {
  const original = "Withdrawal comment.";
  const followUp = "The Task withdrawal was cancelled because main moved.";
  const legacy = "Legacy withdrawal comment.";
  const comments: string[] = [];
  let posts = 0;
  const provider = githubGh("/checkout", {}, async (_, args, __, ___, body) => {
    if (args[1] === "user") return ok("fixture-user\n");
    if (args[0] === "api") {
      const match = args.at(-1)!;
      return ok(
        comments
          .flatMap((comment, index) =>
            match ===
            `.[] | select(.body == ${JSON.stringify(comment)} and .user.login == ${JSON.stringify(index === 0 ? "someone-else" : "fixture-user")}) | .id`
              ? [String(index + 123)]
              : [],
          )
          .join("\n"),
      );
    }
    assert.equal(args[1], "comment");
    assert.ok(body === followUp || body === original);
    comments.push(body);
    posts++;
    return ok();
  });
  const correct = () =>
    provider.ensurePullRequestComment!(destination, 5, followUp, {
      supersedes: [original, legacy],
      onlyIfPresent: true,
    });
  const withdraw = () =>
    provider.ensurePullRequestComment!(destination, 5, original, {
      supersedes: [followUp],
      equivalentBody: legacy,
    });
  comments.push(legacy); // A foreign legacy comment cannot trigger correction.
  assert.deepEqual(await correct(), {
    outcome: "skipped",
    author: "fixture-user",
  });
  assert.equal(posts, 0);
  comments.push(legacy);
  assert.deepEqual(await withdraw(), {
    outcome: "existing",
    author: "fixture-user",
  });
  assert.equal(posts, 0);
  await correct();
  await correct();
  assert.equal(posts, 1);
  await withdraw();
  await withdraw();
  await correct();
  await correct();
  assert.deepEqual(comments, [legacy, legacy, followUp, original, followUp]);
  assert.equal(posts, 3);
});

test("GitHub adapter uses explicit repo and refs, strips token variables and feeds PR body through stdin", async () => {
  const commands: Parameters<NonNullable<Parameters<typeof githubGh>[2]>>[] =
    [];
  const provider = githubGh(
    "/checkout",
    {
      HOME: "/homedir",
      PATH: ".:/fake-bin::relative:/checkout/node_modules/.bin",
      GH_CONFIG_DIR: "/private-gh-config",
      GH_TOKEN: "fixture",
      GITHUB_TOKEN: "fixture",
      GIT_CONFIG_COUNT: "2",
      SSH_AUTH_SOCK: "/ssh",
    },
    async (...command) => {
      commands.push(command);
      const [binary, args] = command;
      if (binary === "git" && args.includes("get-url"))
        return ok(
          args.includes("--push")
            ? "git@github.com:fixture/project.git\n"
            : "https://github.com/Fixture/Project.git\n",
        );
      if (binary === "git" && args.includes("-v"))
        return ok(pushRemoteListing("git@github.com:fixture/project.git"));
      if (binary === "git" && args.includes("--get-url"))
        return ok(args.at(-1) + "\n");
      if (binary === "git" && args.includes("ls-remote"))
        return ok(`${head}\trefs/heads/${destination.branch}\n`);
      if (args.includes("view")) {
        assert.ok(args.at(-1)?.split(",").includes("baseRefOid"));
        return ok(JSON.stringify({ ...prJson, baseRefOid: "a".repeat(40) }));
      }
      return ok();
    },
  );
  await assert.rejects(provider.repository("origin=unexpected"), {
    code: "publish-destination-invalid",
  });
  assert.equal(commands.length, 0);
  assert.equal(await provider.repository("origin"), destination.repository);
  assert.equal(await provider.remoteHead(destination), head);
  const priorHead = "a".repeat(40);
  await provider.push(destination, head, priorHead);
  await provider.openPullRequest(
    destination,
    "--literal title",
    "fixture body",
  );
  await provider.setAutoMerge(destination, 5, "rebase", head);
  assert.deepEqual(await provider.readPullRequest(destination, 5), {
    number: 5,
    url: prJson.url,
    state: "open",
    head,
    baseHead: priorHead,
    checks: "failed",
    checkRuns: [{ name: "チェック", state: "fail" }],
    checkCounts: { pass: 0, pending: 0, fail: 1 },
    mergeable: "unknown",
    review: "none",
    autoMerge: "squash",
  });

  await provider.mergePullRequest(destination, 5, "squash", head, {
    subject: "--literal title",
    body: "fixture body\nwith a second line",
  });
  assert.deepEqual(commands.at(-1)?.[1], [
    "pr",
    "merge",
    "5",
    "--repo",
    "github.com/fixture/project",
    "--squash",
    "--match-head-commit",
    head,
    "--subject=--literal title",
    "--body-file",
    "-",
  ]);
  assert.equal(commands.at(-1)?.[4], "fixture body\nwith a second line");
  const largeBody = "検".repeat(60_000);
  await provider.mergePullRequest(destination, 5, "merge", head, {
    subject: "Merge pull request #5 from fixture/task",
    body: largeBody,
  });
  assert.deepEqual(commands.at(-1)?.[1], [
    "pr",
    "merge",
    "5",
    "--repo",
    "github.com/fixture/project",
    "--merge",
    "--match-head-commit",
    head,
    "--subject=Merge pull request #5 from fixture/task",
    "--body-file",
    "-",
  ]);
  assert.equal(commands.at(-1)?.[4], largeBody);
  await provider.mergePullRequest(destination, 5, "squash", head, {
    subject: "Empty body",
    body: "",
  });
  assert.deepEqual(commands.at(-1)?.[1].slice(-3), [
    "--subject=Empty body",
    "--body-file",
    "-",
  ]);
  assert.equal(commands.at(-1)?.[4], "\n");
  await provider.mergePullRequest(destination, 5, "merge", head, {
    body: "Title only",
  });
  assert.deepEqual(commands.at(-1)?.[1].slice(-2), ["--body-file", "-"]);
  assert.ok(!commands.at(-1)?.[1].some((arg) => arg.startsWith("--subject")));
  assert.equal(commands.at(-1)?.[4], "Title only");
  await provider.closePullRequest(destination, 5);
  assert.deepEqual(commands.at(-1)?.[1], [
    "pr",
    "close",
    "5",
    "--repo",
    "github.com/fixture/project",
  ]);

  for (const [binary, , cwd, env] of commands) {
    assert.equal(cwd, "/checkout");
    assert.equal(env.PATH, "/fake-bin");
    assert.equal(env.GH_CONFIG_DIR, "/private-gh-config");
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.GIT_CONFIG_COUNT, undefined);
    assert.equal(env.SSH_AUTH_SOCK, binary === "git" ? "/ssh" : undefined);
  }
  const push = commands.find(([, args]) => args.includes("push"))!;
  assert.deepEqual(push[1].slice(-3), [
    "--",
    "git@github.com:fixture/project.git",
    `${head}:refs/heads/${destination.branch}`,
  ]);
  assert.ok(push[1].every((arg) => arg !== "-f" && !arg.startsWith("--force")));
  assert.deepEqual(
    commands.find(([, args]) => args.includes("merge-base"))?.[1].slice(-4),
    ["merge-base", "--is-ancestor", priorHead, head],
  );
  const create = commands.find(([, args]) => args.includes("create"))!;
  assert.equal(create[4], "fixture body");
  assert.deepEqual(create[1].slice(-3), [
    "--title=--literal title",
    "--body-file",
    "-",
  ]);
  const merge = commands.find(([, args]) => args.includes("merge"))!;
  assert.deepEqual(merge[1].slice(-4), [
    "--auto",
    "--rebase",
    "--match-head-commit",
    head,
  ]);
});

test("GitHub PR facts bound and screen names and aggregate checks beyond the display limit", async () => {
  const raw = {
    ...prJson,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    additions: 57,
    deletions: 4,
    changedFiles: 3,
    statusCheckRollup: [
      { name: "build", conclusion: "SUCCESS" },
      { context: "integration\nchecks", state: "PENDING" },
      { name: "sk-ant-" + "a".repeat(32), conclusion: "SUCCESS" },
      { name: "long " + "画".repeat(140), conclusion: "SKIPPED" },
      ...Array.from({ length: 46 }, () => ({
        name: "test",
        conclusion: "SUCCESS",
      })),
      { name: "hidden failure", conclusion: "TIMED_OUT" },
    ],
  };
  const provider = githubGh("/checkout", {}, async (_binary, args) => {
    const fields = args.at(-1)?.split(",");
    for (const field of [
      "statusCheckRollup",
      "mergeable",
      "mergeStateStatus",
      "reviewDecision",
      "additions",
      "deletions",
      "changedFiles",
    ])
      assert.ok(fields?.includes(field));
    return ok(JSON.stringify(raw));
  });
  const result = await provider.readPullRequest(destination, 5);
  assert.partialDeepStrictEqual(result, {
    checks: "failed",
    checkCounts: { pass: 49, pending: 1, fail: 1 },
    mergeable: "clean",
    review: "approved",
    additions: 57,
    deletions: 4,
    changedFiles: 3,
  });
  assert.equal(result.checkRuns?.length, 50);
  assert.deepEqual(result.checkRuns?.slice(0, 3), [
    { name: "build", state: "pass" },
    { name: "integration checks", state: "pending" },
    { name: "名前非表示", state: "pass" },
  ]);
  assert.ok(
    Buffer.byteLength(JSON.stringify(result.checkRuns?.[3]?.name)) <= 32,
  );
  assert.doesNotMatch(JSON.stringify(result), /sk-ant-|hidden failure/);
  raw.mergeable = "CONFLICTING";
  raw.reviewDecision = "CHANGES_REQUESTED";
  assert.partialDeepStrictEqual(
    await provider.readPullRequest(destination, 5),
    {
      mergeable: "conflict",
      review: "changes-requested",
    },
  );
  raw.mergeable = "MERGEABLE";
  raw.mergeStateStatus = "BLOCKED";
  raw.reviewDecision = "REVIEW_REQUIRED";
  raw.statusCheckRollup = [{ name: "test", conclusion: "PENDING" }];
  assert.partialDeepStrictEqual(
    await provider.readPullRequest(destination, 5),
    {
      checks: "pending",
      mergeable: "blocked",
      review: "review-required",
    },
  );
  raw.reviewDecision = "APPROVED";
  assert.partialDeepStrictEqual(
    await provider.readPullRequest(destination, 5),
    {
      checks: "pending",
      mergeable: "unknown",
      review: "approved",
    },
  );
  raw.reviewDecision = "REVIEW_REQUIRED";
  raw.statusCheckRollup = [];
  assert.partialDeepStrictEqual(
    await provider.readPullRequest(destination, 5),
    {
      checks: "none",
      checkRuns: [],
      checkCounts: { pass: 0, pending: 0, fail: 0 },
      mergeable: "blocked",
      review: "review-required",
    },
  );
});

function pushRemoteListing(url: string) {
  return `agent-bootstrap-publish-url-check\t${url} (push)\n`;
}

test("GitHub adapter reports missing and non-array PR checks as unknown", async () => {
  for (const statusCheckRollup of [undefined, null, {}]) {
    const provider = githubGh("/checkout", {}, async () =>
      ok(JSON.stringify({ ...prJson, statusCheckRollup })),
    );
    const pr = await provider.readPullRequest(destination, 5);
    assert.equal(pr.checks, "unknown");
    assert.equal(pr.checkCounts, undefined);
    assert.equal(pr.checkRuns, undefined);
  }
});

test("GitHub adapter refuses ambiguous remotes and untrusted PR responses and maps command errors", async () => {
  let remote =
    "https://github.com/fixture/project.git\nhttps://other.example/project\n";
  let response = {
    ...prJson,
    url: "https://evil.example/fixture/project/pull/5",
  };
  let rewrittenPushUrl: string | undefined;
  let pushes = 0;
  const provider = githubGh("/checkout", {}, async (_, args) => {
    const alias = args.find((arg) =>
      arg.startsWith("remote.agent-bootstrap-publish-url-check.url="),
    );
    if (alias)
      return ok(pushRemoteListing(rewrittenPushUrl ?? alias.split("=")[1]!));
    if (args.includes("get-url")) return ok(remote);
    if (args.includes("push")) {
      pushes++;
      return failed(
        "!\tsource:destination\t[rejected] (fetch first)\n",
        "private diagnostic",
      );
    }
    if (args.includes("merge"))
      return failed(
        "",
        "GraphQL: Protected branch rules not configured for this branch",
      );
    return ok(JSON.stringify(response));
  });
  await assert.rejects(provider.repository("origin"), {
    code: "publish-destination-invalid",
  });
  remote = "https://github.com/fixture/project.git\n";
  rewrittenPushUrl = "https://github.com/fixture/other.git";
  await assert.rejects(provider.push(destination, head, null), {
    code: "publish-destination-changed",
  });
  assert.equal(pushes, 0);
  rewrittenPushUrl = undefined;
  await assert.rejects(provider.push(destination, head, null), {
    code: "publish-non-fast-forward",
  });
  await assert.rejects(provider.readPullRequest(destination, 5), {
    code: "publish-pr-failed",
  });
  await assert.rejects(provider.setAutoMerge(destination, 5, "squash", head), {
    code: "auto-merge-unavailable",
  });
  response = { ...prJson, state: "MERGED" };
  assert.equal(
    (await provider.readPullRequest(destination, 5)).state,
    "merged",
  );
});

test("the adapter detects a chained URL rewrite using real local Git", async () => {
  using checkout = mkdtempDisposableSync(join(tmpdir(), "publish-remote-"));
  const git = (args: readonly string[]) => {
    const { stdout, stderr, status } = spawnSync("/usr/bin/git", args, {
      cwd: checkout.path,
      env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      encoding: "utf8",
    });
    return { stdout, diagnostic: stderr, ok: status === 0 };
  };
  const configured = "https://github.com/fixture/configured.git";
  const pinned = "https://github.com/fixture/project.git";
  const other = "https://github.com/fixture/other.git";
  for (const args of [
    ["init", "--quiet", "--template="],
    ["remote", "add", "origin", configured],
    ["config", `url.${pinned}.insteadOf`, configured],
  ])
    assert.ok(git(args).ok);
  let pushes = 0;
  const provider = githubGh(checkout.path, {}, async (binary, args) => {
    assert.equal(binary, "git");
    if (args.includes("push")) {
      assert.ok(args.includes(`http.${pinned}.followRedirects=false`));
      pushes++;
      return ok();
    }
    return git(args);
  });
  await provider.push(destination, head, null);
  assert.ok(git(["config", `url.${other}.insteadOf`, pinned]).ok);
  assert.equal(await provider.repository("origin"), destination.repository);
  await assert.rejects(provider.push(destination, head, null), {
    code: "publish-destination-changed",
  });
  await assert.rejects(provider.remoteHead(destination), {
    code: "publish-destination-changed",
  });
  assert.equal(pushes, 1);
});

test("GitHub merge classifies rejected sends while matching the expected head", async () => {
  let response = ok();
  const provider = githubGh("/checkout", {}, async (_binary, args) => {
    assert.deepEqual(args, [
      "pr",
      "merge",
      "5",
      "--repo",
      "github.com/fixture/project",
      "--squash",
      "--match-head-commit",
      head,
    ]);
    return response;
  });
  await provider.mergePullRequest(destination, 5, "squash", head);
  for (const [diagnostic, code] of [
    [
      "Head SHA does not match the expected head SHA",
      "publish-merge-head-changed",
    ],
    ["The head branch is not up to date", "publish-merge-base-moved"],
    ["Base branch policy prohibits the merge", "publish-merge-blocked"],
    [
      "Squash merges are not allowed on this repository",
      "publish-merge-method-not-allowed",
    ],
    [
      "Merge commits are not allowed on this repository",
      "publish-merge-method-not-allowed",
    ],
    ["Connection timed out", "publish-merge-failed"],
  ]) {
    response = failed("", diagnostic!);
    await assert.rejects(
      provider.mergePullRequest(destination, 5, "squash", head),
      { code },
    );
  }
});

test("GitHub reports strict rules or classic protection and preserves uncertainty", async () => {
  const branch = { ...destination, base: "releases/stable" };
  let rules = ok(
    JSON.stringify([
      {
        type: "required_status_checks",
        parameters: { strict_required_status_checks_policy: true },
      },
    ]),
  );
  let protection = failed("", "HTTP 403");
  const provider = githubGh("/checkout", {}, async (_binary, args) => {
    assert.equal(args[0], "api");
    if (args[1] === "repos/fixture/project/rules/branches/releases%2Fstable")
      return rules;
    assert.equal(
      args[1],
      "repos/fixture/project/branches/releases%2Fstable/protection",
    );
    return protection;
  });
  assert.equal(await provider.baseEnforcement?.(branch), "strict");
  rules = ok("[]");
  protection = ok(
    JSON.stringify({ required_status_checks: { strict: false } }),
  );
  assert.equal(await provider.baseEnforcement?.(branch), "not-strict");
  protection = ok(JSON.stringify({ required_status_checks: { strict: true } }));
  assert.equal(await provider.baseEnforcement?.(branch), "strict");
  protection = failed("", "HTTP 403");
  assert.equal(await provider.baseEnforcement?.(branch), "unknown");
});

test("GitHub Task detail reports a merged PR before its merge commit is available", async () => {
  const provider = githubGh("/checkout", {}, async (_binary, args) => {
    assert.deepEqual(args.slice(0, 2), ["pr", "view"]);
    return ok(
      JSON.stringify({
        ...prJson,
        state: "MERGED",
        title: "Title",
        body: "",
        autoMergeRequest: null,
        mergeCommit: null,
        mergedAt: "2026-12-08T00:00:00Z",
      }),
    );
  });
  const pr = await provider.readPullRequest(destination, 5, {
    detectRetarget: true,
    taskDetails: true,
  });
  assert.equal(pr.state, "merged");
  assert.equal(pr.mergeCommit, undefined);
  assert.equal(pr.mergeBase, undefined);
  assert.equal(pr.mergeMethod, undefined);
});

test("GitHub Task detail detects a remote merge queue entry", async () => {
  let isInMergeQueue = true;
  const provider = githubGh("/checkout", {}, async (_binary, args) => {
    assert.deepEqual(args.slice(0, 2), ["pr", "view"]);
    assert.match(args.at(-1) ?? "", /,isInMergeQueue$/);
    return ok(
      JSON.stringify({ ...prJson, title: "Title", body: "", isInMergeQueue }),
    );
  });
  const options = { detectRetarget: true, taskDetails: true } as const;
  assert.equal(
    (await provider.readPullRequest(destination, 5, options)).remoteMergeQueue,
    true,
  );
  isInMergeQueue = false;
  assert.equal(
    (await provider.readPullRequest(destination, 5, options)).remoteMergeQueue,
    undefined,
  );
});

test("GitHub Task detail retries when gh does not support the merge queue field", async () => {
  const requests: string[] = [];
  const provider = githubGh("/checkout", {}, async (_binary, args) => {
    const fields = args.at(-1)!;
    requests.push(fields);
    return fields.endsWith(",isInMergeQueue")
      ? failed("", 'Unknown JSON field: "isInMergeQueue"')
      : ok(JSON.stringify({ ...prJson, title: "Title", body: "" }));
  });
  const pr = await provider.readPullRequest(destination, 5, {
    detectRetarget: true,
    taskDetails: true,
  });
  assert.equal(pr.remoteMergeQueue, undefined);
  assert.equal(pr.remoteMergeQueueUnknown, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0], `${requests[1]},isInMergeQueue`);
});
