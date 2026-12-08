import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { GitIntegrationError } from "../src/git-integration.ts";
import {
  carriesMergeQueueApproval,
  decideMergeQueueResult,
  nextMergeQueueEntry,
  prepareMergeQueueCandidate,
  type MergeQueueInput,
  type MergeQueueResult,
} from "../src/local-orchestrator/merge-queue.ts";

const message = "Rebased task\n\nCo-authored-by: Test <test@example.invalid>\n";
const versions = { checkDefinition: "checks-v1", reviewRule: "review-v1" };
const approvalVersions = {
  checkDefinitionVersion: versions.checkDefinition,
  reviewRuleVersion: versions.reviewRule,
};
const defaultDecision = { approvals: [], versions };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "merge-queue-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, "repo");
  const stagingRoot = join(root, "staging");
  mkdirSync(repository);
  mkdirSync(stagingRoot);
  const git = (...args: string[]) =>
    execFileSync("/usr/bin/git", args, {
      cwd: repository,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    }).trimEnd();
  const write = (path: string, data: string) =>
    writeFileSync(join(repository, path), data);
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "--quiet", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet", "-b", "main", "--template=");
  const refs = () => git("for-each-ref", "--format=%(refname) %(objectname)");
  const worktrees = () => git("worktree", "list", "--porcelain");
  const prepare = (
    baseMain: string,
    candidate: string,
    ontoMain: string,
    options?: Partial<MergeQueueInput>,
  ) =>
    prepareMergeQueueCandidate({
      repository,
      stagingRoot,
      baseMain,
      candidate,
      ontoMain,
      commitMessage: message,
      ...options,
    });
  return {
    root,
    repository,
    stagingRoot,
    git,
    write,
    commit,
    refs,
    worktrees,
    prepare,
  };
}

test("local probe reports only no-op candidates and writes no commit or ref", async (t) => {
  const f = fixture(t);
  f.write("task", "base\n");
  const base = f.commit("base");
  f.git("switch", "-c", "task");
  f.write("task", "candidate\n");
  const candidate = f.commit("candidate");
  f.git("switch", "main");
  f.write("other", "upstream\n");
  const clean = f.commit("upstream");
  f.write("task", "conflict\n");
  const conflict = f.commit("conflicting upstream");
  f.write("task", "candidate\n");
  const applied = f.commit("already applied upstream");

  const probe = (head: string, ontoMain: string) =>
    prepareMergeQueueCandidate(
      {
        repository: f.repository,
        stagingRoot: f.stagingRoot,
        baseMain: base,
        candidate: head,
        ontoMain,
        commitMessage: message,
      },
      true,
    );
  const commits = () =>
    f
      .git("cat-file", "--batch-all-objects", "--batch-check")
      .split("\n")
      .filter((entry) => entry.includes(" commit "))
      .sort();
  const before = { refs: f.refs(), commits: commits() };

  assert.partialDeepStrictEqual(await probe(candidate, applied), {
    result: "already-applied",
    ontoMain: applied,
  });
  assert.deepEqual(await probe(base, clean), { result: "empty" });
  assert.equal(await probe(candidate, base), undefined);
  assert.equal(await probe(candidate, clean), undefined);
  assert.equal(await probe(candidate, conflict), undefined);
  await assert.rejects(probe(candidate, "f".repeat(40)), {
    code: "git-failed",
  });
  assert.deepEqual({ refs: f.refs(), commits: commits() }, before);
  assert.deepEqual(readdirSync(f.stagingRoot), []);
});

test("rebases a multi-commit Task with the same patch ID and keeps refs and a dirty checkout intact", async (t) => {
  const f = fixture(t);
  f.write("task", "base\n");
  const base = f.commit("base");
  f.git("switch", "--quiet", "-c", "task");
  f.write("task", "task step 1\n");
  f.commit("task step 1");
  f.write("second", "task step 2\n");
  const candidate = f.commit("task step 2");
  f.git("switch", "--quiet", "main");
  f.write("upstream", "main\n");
  const onto = f.commit("upstream");

  f.write("task", "user's staged edit\n");
  f.git("add", "task");
  f.write("task", "user's unstaged edit\n");
  f.write("untracked", "user data\n");
  const status = f.git("status", "--porcelain=v1");
  const refs = f.refs();
  const worktrees = f.worktrees();

  const result = await f.prepare(base, candidate, onto);
  assert.equal(result.result, "clean");
  assert.match(result.patchIdBefore, /^[0-9a-f]{64}$/);
  assert.equal(result.patchIdAfter, result.patchIdBefore);
  assert.equal(result.sameIdentity, true);
  assert.equal(f.git("rev-parse", `${result.rebasedCommit}^`), onto);
  assert.equal(f.git("show", `${result.rebasedCommit}:task`), "task step 1");
  assert.equal(f.git("show", `${result.rebasedCommit}:second`), "task step 2");
  assert.equal(f.git("show", `${result.rebasedCommit}:upstream`), "main");
  assert.equal(
    f.git("show", "-s", "--format=%B", result.rebasedCommit),
    message.trimEnd(),
  );
  const approval = {
    kind: "review",
    head: candidate,
    base,
    patchId: result.patchIdBefore,
    ...approvalVersions,
  };
  const stale = { ...approval, kind: "check", patchId: "stale" };
  assert.deepEqual(
    decideMergeQueueResult(result, {
      approvals: [approval],
      versions,
      carries: carriesMergeQueueApproval,
    }),
    { next: "check", carriedApprovals: [approval], rerunGateChecks: true },
  );
  assert.deepEqual(
    decideMergeQueueResult(result, {
      approvals: [approval, stale],
      versions,
      carries: carriesMergeQueueApproval,
    }),
    { next: "review", carriedApprovals: [], rerunGateChecks: true },
  );
  assert.deepEqual(
    decideMergeQueueResult(result, {
      approvals: [approval],
      versions,
    }),
    { next: "review", carriedApprovals: [], rerunGateChecks: true },
  );
  assert.deepEqual(decideMergeQueueResult(result, defaultDecision), {
    next: "review",
    carriedApprovals: [],
    rerunGateChecks: true,
  });
  const currentApproval = {
    ...approval,
    base: result.ontoMain,
    head: result.rebasedCommit,
    patchId: result.patchIdAfter,
  };
  const currentApprovals = [
    currentApproval,
    { ...currentApproval, kind: "check" },
  ];
  assert.deepEqual(
    decideMergeQueueResult(result, {
      approvals: currentApprovals,
      versions,
    }),
    {
      next: "check",
      carriedApprovals: currentApprovals,
      rerunGateChecks: true,
    },
  );
  for (const staleApproval of [
    { ...currentApproval, base },
    { ...currentApproval, head: candidate },
  ]) {
    assert.deepEqual(
      decideMergeQueueResult(result, { approvals: [staleApproval], versions }),
      { next: "review", carriedApprovals: [], rerunGateChecks: true },
    );
  }
  for (const changedVersions of [
    { ...versions, checkDefinition: "checks-v2" },
    { ...versions, reviewRule: "review-v2" },
  ]) {
    const options = { approvals: [currentApproval], versions: changedVersions };
    const review = {
      next: "review",
      carriedApprovals: [],
      rerunGateChecks: true,
    };
    assert.deepEqual(decideMergeQueueResult(result, options), review);
    assert.deepEqual(
      decideMergeQueueResult(result, {
        ...options,
        carries: carriesMergeQueueApproval,
      }),
      review,
    );
  }
  assert.equal(f.git("symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal(f.git("status", "--porcelain=v1"), status);
  assert.equal(f.git("show", ":task"), "user's staged edit");
  assert.equal(
    readFileSync(join(f.repository, "task"), "utf8"),
    "user's unstaged edit\n",
  );
  assert.equal(
    readFileSync(join(f.repository, "untracked"), "utf8"),
    "user data\n",
  );
  assert.equal(f.refs(), refs);
  assert.equal(f.worktrees(), worktrees);
  assert.deepEqual(readdirSync(f.stagingRoot), []);
});

test("partial and complete upstream absorption change approval identity", async (t) => {
  const f = fixture(t);
  const base = f.commit("base");
  f.git("switch", "--quiet", "-c", "task");
  f.write("first", "first\n");
  f.write("second", "second\n");
  const candidate = f.commit("task");
  f.git("switch", "--quiet", "main");
  f.write("first", "first\n");
  const onto = f.commit("absorbed first");
  const partial = await f.prepare(base, candidate, onto);
  assert.equal(partial.result, "clean");
  assert.ok(partial.patchIdBefore);
  assert.ok(partial.patchIdAfter);
  assert.equal(partial.sameIdentity, false);
  const options = {
    approvals: [
      {
        kind: "review",
        base: partial.ontoMain,
        head: partial.rebasedCommit,
        patchId: partial.patchIdAfter,
        ...approvalVersions,
      },
    ],
    versions,
  };
  const review = {
    next: "review",
    carriedApprovals: [],
    rerunGateChecks: true,
  };
  assert.deepEqual(decideMergeQueueResult(partial, options), review);
  assert.deepEqual(
    decideMergeQueueResult(partial, {
      ...options,
      carries: carriesMergeQueueApproval,
    }),
    review,
  );

  f.write("second", "second\n");
  const absorbed = f.commit("absorbed second");
  const complete = await f.prepare(base, candidate, absorbed);
  assert.partialDeepStrictEqual(complete, {
    result: "already-applied",
    ontoMain: absorbed,
  });
  assert.equal(complete.result, "already-applied");
  assert.match(complete.patchIdBefore, /^[a-f0-9]{64}$/);
  assertNoOp(complete);
  assert.deepEqual(readdirSync(f.stagingRoot), []);
});

test("an upstream rename invalidates approvals", async (t) => {
  const f = fixture(t);
  f.write("ab", "old line\n");
  const base = f.commit("base");
  f.git("switch", "--quiet", "-c", "task");
  f.write("ab", "edited line\n");
  const candidate = f.commit("task");
  f.git("switch", "--quiet", "main");
  renameSync(join(f.repository, "ab"), join(f.repository, "a b"));
  const onto = f.commit("rename on main");
  const result = await f.prepare(base, candidate, onto);
  assert.equal(result.result, "clean");
  assert.equal(f.git("show", `${result.rebasedCommit}:a b`), "edited line");
  assert.notEqual(result.patchIdBefore, result.patchIdAfter);
  assert.equal(result.sameIdentity, false);
  assert.equal(decideMergeQueueResult(result, defaultDecision).next, "review");
});

test("an initially empty Task delta is a no-op on current main", async (t) => {
  const f = fixture(t);
  const base = f.commit("base");
  f.git("switch", "--quiet", "-c", "task");
  const candidate = f.commit("empty");
  f.git("switch", "--quiet", "main");
  f.write("upstream", "main");
  const onto = f.commit("upstream");
  const result = await f.prepare(base, candidate, onto);
  assert.deepEqual(result, { result: "empty" });
  assertNoOp(result);
});

test("reports sorted unique conflict paths including literal whitespace and cleans staging", async (t) => {
  const f = fixture(t);
  const paths = ["z", "a\nname", "middle\tname"];
  for (const name of paths) f.write(name, "base\n");
  const base = f.commit("base");
  f.git("switch", "--quiet", "-c", "task");
  for (const name of paths) f.write(name, "task\n");
  const candidate = f.commit("task");
  f.git("switch", "--quiet", "main");
  for (const name of paths) f.write(name, "main\n");
  const onto = f.commit("upstream");

  const refs = f.refs();
  const worktrees = f.worktrees();
  const result = await f.prepare(base, candidate, onto);
  assert.deepEqual(result, {
    result: "conflict",
    files: paths.sort(),
    truncated: false,
    ontoMain: onto,
  });
  assert.deepEqual(decideMergeQueueResult(result, defaultDecision), {
    next: "implement",
    carriedApprovals: [],
    rerunGateChecks: false,
  });
  assert.equal(f.git("status", "--porcelain=v1"), "");
  assert.equal(f.refs(), refs);
  assert.equal(f.worktrees(), worktrees);
  assert.deepEqual(readdirSync(f.stagingRoot), []);
});

for (const longPaths of [false, true]) {
  test(`bounds conflicts by ${longPaths ? "bytes" : "file count"}`, async (t) => {
    const f = fixture(t);
    const directory = longPaths
      ? [0, 1, 2].map((n) => String(n).repeat(200)).join("/") + "/"
      : "";
    if (directory)
      mkdirSync(join(f.repository, directory), { recursive: true });
    const filenames = Array.from(
      { length: longPaths ? 450 : 1030 },
      (_, n) => `${directory}${String(n).padStart(4, "0")}`,
    );
    for (const name of filenames) f.write(name, "base\n");
    const base = f.commit("base");
    f.git("switch", "--quiet", "-c", "task");
    for (const name of filenames) f.write(name, "task\n");
    const candidate = f.commit("task");
    f.git("switch", "--quiet", "main");
    for (const name of filenames) f.write(name, "main\n");
    const onto = f.commit("upstream");
    const result = await f.prepare(base, candidate, onto);
    assert.equal(result.result, "conflict");
    const max = Math.min(
      1024,
      Math.floor((256 * 1024) / (Buffer.byteLength(filenames[0]!) + 1)),
    );
    assert.deepEqual(result.files, filenames.slice(0, max));
    assert.equal(result.truncated, true);
    assert.deepEqual(readdirSync(f.stagingRoot), []);
  });
}

test("replays a rename and symlink as Git objects with stable identity", async (t) => {
  const f = fixture(t);
  f.write("original", "rename me\n");
  const base = f.commit("base");
  f.git("switch", "--quiet", "-c", "task");
  renameSync(join(f.repository, "original"), join(f.repository, "renamed"));
  symlinkSync("renamed", join(f.repository, "link"));
  const candidate = f.commit("rename and link");
  f.git("switch", "--quiet", "main");
  f.write("upstream", "main");
  const onto = f.commit("upstream");
  const result = await f.prepare(base, candidate, onto);
  assert.equal(result.result, "clean");
  assert.equal(result.sameIdentity, true);
  assert.match(f.git("ls-tree", result.rebasedCommit, "link"), /^120000 blob /);
  assert.equal(f.git("show", `${result.rebasedCommit}:link`), "renamed");
  assert.equal(f.git("show", `${result.rebasedCommit}:renamed`), "rename me");
  assert.equal(f.git("ls-tree", result.rebasedCommit, "original"), "");
});

test("cleans the isolated repository after a Git failure with the temporary ref already present", async (t) => {
  const f = fixture(t);
  const base = f.commit("base");
  f.git("switch", "--quiet", "-c", "task");
  f.write("task", "change");
  const candidate = f.commit("task");
  f.git("switch", "--quiet", "main");
  f.write("upstream", "main");
  const onto = f.commit("upstream");
  const refs = f.refs();
  const worktrees = f.worktrees();
  const binary = join(f.root, "fail-merge");
  writeFileSync(
    binary,
    `#!/bin/sh
for argument do
  if [ "$argument" = merge-tree ]; then
    /usr/bin/git rev-parse --verify refs/heads/candidate > "${f.root}/seen-ref" || exit 129
    exit 128
  fi
done
exec /usr/bin/git "$@"
`,
    { mode: 0o700 },
  );
  await assert.rejects(
    f.prepare(base, candidate, onto, { gitBinary: binary }),
    (error: unknown) =>
      error instanceof GitIntegrationError &&
      error.code === "git-failed" &&
      !error.cleanupFailed,
  );
  assert.equal(
    readFileSync(join(f.root, "seen-ref"), "utf8").trim(),
    candidate,
  );
  assert.equal(f.refs(), refs);
  assert.equal(f.worktrees(), worktrees);
  assert.deepEqual(readdirSync(f.stagingRoot), []);
});

test("orders eligible entries by enqueue time and skips busy repositories", () => {
  const entries = [
    { repository: "a", enqueuedAt: 21 },
    { repository: "b", enqueuedAt: 20, id: "first" },
    { repository: "b", enqueuedAt: 20, id: "second" },
    { repository: "c", enqueuedAt: 18 },
  ];
  const invalid = [NaN, Infinity, -Infinity].map((enqueuedAt) => ({
    repository: "invalid",
    enqueuedAt,
  }));
  assert.equal(nextMergeQueueEntry(invalid, new Set()), undefined);
  assert.equal(
    nextMergeQueueEntry([...invalid, ...entries], new Set()),
    entries[3],
  );
  assert.equal(nextMergeQueueEntry(entries, new Set(["c"])), entries[1]);
  assert.equal(nextMergeQueueEntry(entries, new Set(["c", "b"])), entries[0]);
  assert.equal(
    nextMergeQueueEntry(entries, new Set(["a", "b", "c"])),
    undefined,
  );
});

function assertNoOp(result: MergeQueueResult) {
  assert.deepEqual(
    decideMergeQueueResult(result, {
      approvals: [
        {
          kind: "review",
          head: "head",
          base: "base",
          patchId: "id",
          ...approvalVersions,
        },
      ],
      versions,
      carries: () => assert.fail("no-op cannot carry approvals"),
    }),
    { next: "no-op", carriedApprovals: [], rerunGateChecks: false },
  );
}

test("binds file modes even when upstream only changes the executable bit", async (t) => {
  const f = fixture(t);
  f.write("task", "base\n");
  const base = f.commit("base");
  f.git("switch", "-c", "task");
  f.write("task", "candidate\n");
  const candidate = f.commit("task");
  f.git("switch", "main");
  chmodSync(join(f.repository, "task"), 0o755);
  const onto = f.commit("make task executable");
  const result = await f.prepare(base, candidate, onto);
  assert.equal(result.result, "clean");
  assert.equal(result.sameIdentity, false);
  assert.match(f.git("ls-tree", result.rebasedCommit, "task"), /^100755 blob /);
});

test("distinguishes whitespace-only differences in approval identity", async (t) => {
  const f = fixture(t);
  f.write("task", "base\n");
  const base = f.commit("base");
  f.git("switch", "-c", "task");
  f.write("task", "new text\n");
  const candidate = f.commit("task");
  f.write("task", "new  text\n");
  const whitespaceCandidate = f.commit("task with different whitespace");
  const original = await f.prepare(base, candidate, base);
  const changed = await f.prepare(base, whitespaceCandidate, base);
  assert.equal(original.result, "clean");
  assert.equal(changed.result, "clean");
  assert.notEqual(original.patchIdBefore, changed.patchIdBefore);
  assert.equal(
    decideMergeQueueResult(changed, {
      approvals: [
        {
          kind: "review",
          base,
          head: candidate,
          patchId: original.patchIdBefore,
          ...approvalVersions,
        },
      ],
      versions,
      carries: carriesMergeQueueApproval,
    }).next,
    "review",
  );
});

test("rejects unrelated bases on either side of the replay", async (t) => {
  const f = fixture(t);
  const root = f.commit("root");
  const base = f.commit("base");
  f.git("switch", "-c", "other", root);
  const other = f.commit("other");
  for (const [candidate, onto] of [
    [other, base],
    [base, other],
  ] as const)
    await assert.rejects(f.prepare(base, candidate, onto), {
      code: "invalid-ancestry",
    });
  assert.deepEqual(readdirSync(f.stagingRoot), []);
});

test("rejects an invalid commit message or Git without verbatim patch ID", async (t) => {
  const f = fixture(t);
  const base = f.commit("base");
  for (const commitMessage of ["", " \n", "with\0nul", "a".repeat(4097)])
    await assert.rejects(f.prepare(base, base, base, { commitMessage }), {
      code: "invalid-input",
    });
  const gitBinary = join(f.root, "old-git");
  writeFileSync(gitBinary, '#!/bin/sh\nprintf "git version 2.40.9\\n"\n', {
    mode: 0o700,
  });
  await assert.rejects(f.prepare(base, base, base, { gitBinary }), {
    code: "unsupported-git-version",
  });
});

test("streams a patch larger than the candidate diff buffer limit", async (t) => {
  const f = fixture(t);
  const base = f.commit("base");
  f.git("switch", "--quiet", "-c", "task");
  f.write("large", "a".repeat(63).concat("\n").repeat(270_000));
  const candidate = f.commit("large task");
  f.git("switch", "--quiet", "main");
  f.write("upstream", "main\n");
  const onto = f.commit("upstream");
  const result = await f.prepare(base, candidate, onto);
  assert.equal(result.result, "clean");
  assert.notEqual(result.rebasedCommit, candidate);
  assert.equal(result.sameIdentity, true);
});

test("keeps a candidate already on top of current main without rewriting it", async (t) => {
  const f = fixture(t);
  f.write("task", "base\n");
  const base = f.commit("base");
  f.git("switch", "--quiet", "-c", "task");
  f.write("task", "step 1\n");
  const first = f.commit("task step 1");
  f.write("task", "step 2\n");
  const candidate = f.commit("task step 2");
  const before = f.refs();
  const result = await f.prepare(base, candidate, base);
  assert.equal(result.result, "clean");
  assert.equal(result.rebasedCommit, candidate);
  assert.equal(result.patchIdAfter, result.patchIdBefore);
  assert.equal(result.sameIdentity, true);
  const approval = {
    kind: "review",
    base,
    head: candidate,
    patchId: result.patchIdBefore,
    ...approvalVersions,
  };
  assert.deepEqual(
    decideMergeQueueResult(result, { approvals: [approval], versions }),
    { next: "check", carriedApprovals: [approval], rerunGateChecks: true },
  );
  // ontoMain inside the Task history: unchanged head, identity of the rest.
  const partial = await f.prepare(base, candidate, first);
  assert.equal(partial.result, "clean");
  assert.equal(partial.rebasedCommit, candidate);
  assert.equal(partial.sameIdentity, false);
  assert.equal(
    (await f.prepare(base, candidate, candidate)).result,
    "already-applied",
  );
  assert.equal(f.refs(), before);
});
