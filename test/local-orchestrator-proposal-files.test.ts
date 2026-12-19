import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { LocalGitIntegration } from "../src/git-integration.ts";
import { addProject } from "../src/config/projects.ts";
import { createPreviewMethods } from "../spike/operator-ui/preview-fixtures.ts";
import { runCli } from "../src/local-orchestrator/cli.ts";
import { createCredentialScanner } from "../src/local-orchestrator/credential-scan.ts";
import { goalBranch } from "../src/local-orchestrator/model.ts";
import {
  dispatchOperatorProposalFiles,
  listenOperatorApi,
} from "../src/local-orchestrator/operator-api.ts";
import {
  operatorProposal,
  readOperatorTask,
} from "../src/local-orchestrator/operator-read.ts";
import {
  proposalFileContent,
  proposalFileDiff,
  proposalFiles,
} from "../src/local-orchestrator/proposal-files.ts";
import {
  prepareTargetDirectory,
  resolveTarget,
} from "../src/local-orchestrator/target.ts";
import { localGit, taskJournal } from "../src/local-orchestrator/tasks.ts";
import {
  isProposal,
  isProposalFileContent,
  isProposalFileDiff,
  isProposalFiles,
} from "../src/operator-ui/web/protocol.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";
import { configEnv, initConfigRepo } from "./config-fixture.ts";

type Tree = Record<
  string,
  string | Buffer | { mode: "100755" | "120000"; text: string | Buffer }
>;
const host = { kind: "host" } as const;
const budgets = { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 };
const gitFixtureTestOptions = { timeout: 30_000 };

async function proposalFixture(
  state: ReturnType<typeof orchestratorFixture>,
  before: Tree,
  after: Tree,
  options: {
    protectedPaths?: string[];
    wrongDigest?: boolean;
    environmentGrants?: readonly string[];
  } = {},
) {
  const { root, store } = state;
  const repository = join(root, "repository.git");
  const env = {
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = (args: string[], input?: string | Buffer) =>
    execFileSync("/usr/bin/git", args, {
      cwd: root,
      encoding: "utf8",
      input,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  git(["init", "--bare", "--template=", repository]);
  const local = (args: string[], input?: string | Buffer) =>
    git(["--git-dir", repository, ...args], input);
  const cache = new Map<string | Buffer, string>();
  function tree(files: Tree) {
    const dirs = new Map<string, Tree>();
    const rows: string[] = [];
    for (const [path, file] of Object.entries(files)) {
      const slash = path.indexOf("/");
      if (slash >= 0) {
        const dirname = path.slice(0, slash);
        let dir = dirs.get(dirname);
        if (!dir) dirs.set(dirname, (dir = Object.create(null) as Tree));
        dir[path.slice(slash + 1)] = file;
        continue;
      }
      const regular = typeof file === "string" || Buffer.isBuffer(file);
      const text = regular ? file : file.text;
      let blob = cache.get(text);
      if (!blob) {
        blob = local(["hash-object", "-w", "--stdin"], text);
        cache.set(text, blob);
      }
      rows.push(`${regular ? "100644" : file.mode} blob ${blob}\t${path}\0`);
    }
    for (const [dirname, files] of dirs)
      rows.push(`040000 tree ${tree(files)}\t${dirname}\0`);
    return local(["mktree", "-z"], rows.join(""));
  }
  const base = local(["commit-tree", tree(before), "-m", "Base"]);
  const candidate = local([
    "commit-tree",
    tree(after),
    "-p",
    base,
    "-m",
    "Candidate",
  ]);
  const goal = store.proposeGoal(
    {
      title: "Inspect a proposed change",
      description: "",
      acceptance: ["Pass"],
      scope: {
        paths: ["src/", ...(options.environmentGrants ?? [])],
        profiles: ["base"],
        actors: ["Executor"],
        maxTasks: 4,
        budgets,
      },
    },
    { kind: "operator" },
  );
  const approve = (p: { id: string; digest: string }) =>
    store.decide(p.id, {
      digest: p.digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
  const goalId = approve(goal).goalId!;
  const branch = goalBranch(goalId);
  store.recordGoalCommit(goalId, base, "base");
  local(["update-ref", "refs/heads/" + branch, base]);
  const reader = localGit(root, branch);
  const changed = await reader.candidateChanges(base, candidate);
  const changedPaths = changed.map(({ path }) => path);
  const task = store.proposeTask(
    {
      title: "Change files",
      goalId,
      description: "",
      acceptance: ["Pass"],
      actor: "Executor",
      profile: "base",
      paths: [
        ...new Set(
          changedPaths
            .filter((path) => !options.environmentGrants?.includes(path))
            .map((path) => (path.startsWith("src/") ? "src/" : path)),
        ),
      ],
      budgets,
      dependsOn: [],
    },
    host,
  );
  const taskId = ("taskId" in task ? task.taskId : approve(task).taskId)!;
  assert.ok(store.claimTask(taskId));
  const diff = await reader.diff(base, candidate);
  const pin = {
    base,
    candidate,
    digest: options.wrongDigest
      ? "a".repeat(64)
      : createHash("sha256").update(diff).digest("hex"),
  };
  const content = {
    ...pin,
    goalId,
    taskId,
    branch,
    changedPaths,
    symlinks: changed
      .filter(
        ({ oldMode, newMode }) => oldMode === "120000" || newMode === "120000",
      )
      .map(({ path }) => path),
    review: { result: "pass" as const },
  };
  if (options.environmentGrants) {
    const recorded = store.recordScopeGrants(taskId, pin, changed, {
      environmentKeys: new Set(options.environmentGrants),
    });
    assert.ok(recorded.grantId);
    mkdirSync(join(root, "integrations", taskId), {
      recursive: true,
      mode: 0o700,
    });
    await taskJournal(root, taskId, 0).append(0, {
      kind: "scope.granted",
      ...pin,
      grant: recorded.grantId,
    });
    store.finishScopeGrant(taskId, recorded.grantId, true);
  }
  if (options.protectedPaths) {
    const verification = store.createExecution({
      taskId,
      actor: "Reviewer",
      mode: "verification",
      requestedBy: host,
    }).id;
    store.startExecution(verification);
    store.finishExecution(verification, "succeeded", { pin });
  }
  const review = store.createExecution({
    taskId,
    actor: "Reviewer",
    mode: "review",
    requestedBy: host,
  }).id;
  store.startExecution(review);
  store.finishExecution(review, "succeeded", { review: "pass", pin });
  const id = options.protectedPaths
    ? store.proposeHostCheck(
        {
          ...content,
          verified: true,
          hostCheck: {
            digest: "d".repeat(64),
            protectedPaths: options.protectedPaths,
            checks: [
              {
                name: "fixture",
                declarationDigest: "e".repeat(64),
                argv: ["/fixture/check"],
                matchedPaths: ["src/a"],
                envNames: [],
                keychainServices: [],
                vmCount: 0,
              },
            ],
          },
        },
        review,
      )
    : store.proposeIntegration(content, review).id;
  const { digest } = store.getProposal(id)!;
  return {
    id,
    taskId,
    local,
    digest,
    diffDigest: pin.digest,
    base,
    candidate,
    goalProposalId: goal.id,
    files: () => proposalFiles(store, root, id),
    diff: (path: string) => proposalFileDiff(store, root, id, path),
    content: (path: string) => proposalFileContent(store, root, id, path),
    checkoutAndMoveBranch() {
      const checkout = join(root, "checkout");
      local(["worktree", "add", "--detach", checkout, candidate]);
      writeFileSync(join(checkout, "src", "a"), "changed on disk\n");
      local(["update-ref", "refs/heads/" + branch, candidate, base]);
    },
  };
}

test(
  "reads only exact changed paths from the pinned commits",
  gitFixtureTestOptions,
  async () => {
    using state = orchestratorFixture("lo-files-");
    const path = "src/a";
    const fixture = await proposalFixture(
      state,
      {
        [path]: "one\nold\nthree\n",
        "src/unchanged": "same\n",
      },
      {
        [path]: "one\nnew\tword\nthree\n",
        "src/unchanged": "same\n",
      },
    );
    const request = (
      method: Parameters<typeof dispatchOperatorProposalFiles>[2],
      params: unknown,
    ) => dispatchOperatorProposalFiles(state.store, state.root, method, params);
    const notFound = { error: { code: "not-found" } };
    const invalid = { error: { code: "invalid-params" } };
    for (const id of ["unknown", fixture.goalProposalId]) {
      assert.deepEqual(await request("proposal.files", { id }), notFound);
      assert.deepEqual(
        await request("proposal.fileDiff", { id, path }),
        notFound,
      );
      assert.deepEqual(
        await request("proposal.fileContent", { id, path }),
        notFound,
      );
    }
    for (const method of [
      "proposal.fileDiff",
      "proposal.fileContent",
    ] as const) {
      for (const other of ["../x", "/src/a", "./src/a", "src/unchanged"])
        assert.deepEqual(
          await request(method, { id: fixture.id, path: other }),
          notFound,
        );
      for (const bad of [null, 1, "a".repeat(4097)])
        assert.deepEqual(
          await request(method, { id: fixture.id, path: bad }),
          invalid,
        );
      assert.deepEqual(
        await request(method, { id: fixture.id, path, commit: fixture.base }),
        invalid,
      );
    }
    const read = () =>
      Promise.all([fixture.files(), fixture.diff(path), fixture.content(path)]);
    const views = await read();
    const [files, diff, content] = views;
    assert.ok(
      isProposalFiles(files) &&
        isProposalFileDiff(diff) &&
        isProposalFileContent(content),
    );
    assert.deepEqual(
      files.files.map(({ path }) => path),
      [path],
    );
    assert.notEqual(files.digest, files.diffDigest);
    for (const view of views)
      assert.partialDeepStrictEqual(view, {
        id: fixture.id,
        digest: fixture.digest,
        diffDigest: fixture.diffDigest,
        base: fixture.base,
        candidate: fixture.candidate,
      });
    assert.equal(
      diff.patch,
      "@@ -1,3 +1,3 @@\n one\n-old\n+new\tword\n three\n",
    );
    assert.equal(content.content, "one\nnew\tword\nthree\n");
    assert.deepEqual(content.changedLines, [2]);
    fixture.checkoutAndMoveBranch();
    assert.deepEqual(await read(), views);
  },
);

test(
  "rejects a mismatched pinned diff digest",
  gitFixtureTestOptions,
  async () => {
    using state = orchestratorFixture("lo-files-pin-");
    const { id } = await proposalFixture(
      state,
      {},
      { "src/a": "new\n" },
      { wrongDigest: true },
    );
    for (const method of [
      "proposal.files",
      "proposal.fileDiff",
      "proposal.fileContent",
    ] as const)
      assert.deepEqual(
        await dispatchOperatorProposalFiles(state.store, state.root, method, {
          id,
          ...(method !== "proposal.files" && { path: "src/a" }),
        }),
        { error: { code: "read-failed" } },
      );
  },
);

test(
  "classifies binary, rename, delete, add, symlink and mode-only changes",
  gitFixtureTestOptions,
  async () => {
    using state = orchestratorFixture("lo-files-kinds-");
    const fixture = await proposalFixture(
      state,
      {
        "src/a": "before\n",
        "src/binary": Buffer.from([0, 1]),
        "src/from": "moved\n",
        "src/remove": "deleted\n",
        "src/old link": { mode: "120000", text: "a" },
        'src/möd"e': "same\n",
      },
      {
        "src/a": "after\n",
        "src/binary": Buffer.from([0, 2, 3]),
        "src/to": "moved\n",
        "src/add": "added\n",
        "src/link": { mode: "120000", text: "a" },
        'src/möd"e': { mode: "100755", text: "same\n" },
        "z-outside": "out of scope\n",
      },
    );
    const list = await fixture.files();
    assert.ok(isProposalFiles(list));
    assert.deepEqual(
      list.files.slice(0, 3).map(({ path }) => path),
      ["src/link", "src/old link", "z-outside"],
    );
    const file = (path: string) =>
      list.files.find((entry) => entry.path === path);
    assert.partialDeepStrictEqual(file("src/link"), {
      status: "added",
      symlink: true,
      humanReview: true,
    });
    assert.partialDeepStrictEqual(file("z-outside"), {
      status: "added",
      outOfScope: true,
    });
    assert.partialDeepStrictEqual(file("src/from"), {
      status: "deleted",
      renamedTo: "src/to",
    });
    assert.partialDeepStrictEqual(file("src/to"), {
      status: "added",
      renamedFrom: "src/from",
    });
    assert.partialDeepStrictEqual(file("src/remove"), { status: "deleted" });
    assert.partialDeepStrictEqual(file("src/add"), { status: "added" });
    assert.partialDeepStrictEqual(file("src/binary"), {
      status: "modified",
      binary: true,
      added: null,
      removed: null,
      oldSize: 2,
      newSize: 3,
    });
    assert.partialDeepStrictEqual(await fixture.diff("src/binary"), {
      binary: true,
      patch:
        "@@ -1 +1 @@\n-\\u0000\\u0001\n\\ No newline at end of file\n+\\u0000\\u0002\\u0003\n\\ No newline at end of file\n",
      oldSize: 2,
      newSize: 3,
    });
    assert.partialDeepStrictEqual(await fixture.content("src/binary"), {
      binary: true,
      size: 3,
      content: null,
      changedLines: [],
    });
    assert.partialDeepStrictEqual(await fixture.diff("src/link"), {
      symlink: true,
      newTarget: "a",
    });
    assert.partialDeepStrictEqual(await fixture.diff("src/old link"), {
      symlink: true,
      oldTarget: "a",
    });
    assert.partialDeepStrictEqual(await fixture.content("src/link"), {
      symlink: true,
      content: "a",
      changedLines: [1],
    });
    assert.partialDeepStrictEqual(await fixture.content("src/remove"), {
      status: "deleted",
      size: 0,
      content: null,
      changedLines: [],
    });
    assert.partialDeepStrictEqual(await fixture.diff('src/möd"e'), {
      status: "modified",
      oldMode: "100644",
      newMode: "100755",
      patch: "",
    });
  },
);

test(
  "binds host-check previews and prioritizes protected paths",
  gitFixtureTestOptions,
  async () => {
    using state = orchestratorFixture("lo-files-host-");
    const fixture = await proposalFixture(
      state,
      { "src/a": "before\n" },
      {
        "src/a": "after\n",
        "src/z": "protected\n",
        "src/zz-link": { mode: "120000", text: "a" },
      },
      { protectedPaths: ["src/z"] },
    );
    const list = await fixture.files();
    assert.ok(isProposalFiles(list));
    assert.equal(list.kind, "host-check");
    assert.partialDeepStrictEqual(list.files[1], {
      path: "src/zz-link",
      symlink: true,
      humanReview: true,
      oldMode: "000000",
      newMode: "120000",
    });
    assert.partialDeepStrictEqual(list.files[0], {
      path: "src/z",
      humanReview: true,
      outOfScope: false,
    });
    assert.ok(isProposalFileDiff(await fixture.diff("src/z")));
    assert.ok(isProposalFileContent(await fixture.content("src/z")));
  },
);

test(
  "shows pinned scope grants and environment changes on host-check approval",
  { timeout: 15_000 },
  async () => {
    using state = orchestratorFixture("lo-scope-grant-display-");
    const packageBefore = {
      scripts: { verify: "old check", unchanged: "same" },
    };
    const packageAfter = {
      scripts: { verify: "new check", unchanged: "same" },
    };
    const pin = await proposalFixture(
      state,
      {
        "src/a": "before\n",
        "package.json": JSON.stringify(packageBefore),
        "bun.lock": "one\n",
      },
      {
        "src/a": "after\n",
        "package.json": JSON.stringify(packageAfter),
        "bun.lock": "one\ntwo\n",
      },
      { protectedPaths: [], environmentGrants: ["bun.lock", "package.json"] },
    );
    const files = await pin.files();
    assert.ok(isProposalFiles(files));
    assert.deepEqual(
      files.files
        .filter(({ scopeGrant }) => scopeGrant)
        .map(({ path }) => path),
      ["bun.lock", "package.json"],
    );
    assert.ok(files.files[0]?.scopeGrant?.includes("environment-key"));
    const task = await readOperatorTask(state.store, state.root, pin.taskId);
    assert.deepEqual(
      task?.scopeGrants?.map(({ path }) => path),
      ["bun.lock", "package.json"],
    );
    const approval = await operatorProposal(state.store, state.root, pin.id);
    assert.ok(isProposal(approval) && approval.kind === "host-check");
    assert.deepEqual(approval.scopeGrowthEnvironment, {
      paths: ["bun.lock", "package.json"],
      scripts: [
        {
          path: "package.json",
          diff: '- "verify": "old check"\n+ "verify": "new check"',
        },
      ],
      lockfiles: [
        { path: "bun.lock", status: "modified", added: 1, removed: 0 },
      ],
      truncated: false,
    });
    await assert.rejects(
      operatorProposal(
        state.store,
        state.root,
        pin.id,
        createCredentialScanner(
          { leakPatterns: ["^new check$"] },
          state.root,
          () => {},
        ),
      ),
      /credential-leak/,
    );
    const checkout = initConfigRepo(join(state.root, "checkout"));
    const env = configEnv(state.root);
    addProject(checkout, undefined, env);
    const { directory } = await resolveTarget(checkout, state.root, env);
    await prepareTargetDirectory(state.root, directory, env);
    renameSync(
      join(state.root, "repository.git"),
      join(directory, "repository.git"),
    );
    let shown: unknown;
    let stderr = "";
    const code = await runCli(
      ["--db", state.filename, "--target", checkout, "show", pin.id],
      {
        stdin: process.stdin,
        stdout: { write() {} },
        stderr: {
          write(text) {
            stderr += text;
          },
        },
        json(text) {
          shown = JSON.parse(text);
        },
        isTTY: false,
        prompt: () => assert.fail("show requested confirmation"),
      },
      state.root,
      env,
    );
    assert.equal(code, 0, stderr);
    assert.partialDeepStrictEqual(shown, {
      scopeGrowthEnvironment: approval.scopeGrowthEnvironment,
    });
  },
);

test("bounds full patch, blob preview, JSON escaping and changed line metadata", async () => {
  using state = orchestratorFixture("lo-files-limits-");
  const path = "src/a";
  const c0Path = "src/controls";
  const original = "keep this line\n".repeat(18_000);
  const added = "added line with text\t\n".repeat(24_000);
  const controls = "\x1b".repeat(150) + "\n";
  const fixture = await proposalFixture(
    state,
    { [path]: original },
    {
      [path]: original + added,
      [c0Path]: controls.repeat(1000) + "bidi:\u202e\n",
    },
  );
  const patch = await fixture.diff(path);
  assert.ok(patch && typeof patch.patch === "string" && patch.truncated);
  assert.ok(Buffer.byteLength(patch.patch) <= 256 * 1024);
  assert.ok(patch.patch.endsWith("\t\n") && patch.patchBytes > 256 * 1024);
  const result = await fixture.content(path);
  assert.ok(result && typeof result.content === "string" && result.truncated);
  assert.equal(result.size, Buffer.byteLength(original + added));
  assert.ok(Buffer.byteLength(result.content) <= 512 * 1024);
  assert.ok(result.content.endsWith("\t\n"));
  assert.equal(result.changedLines.length, 20_000);
  assert.equal(result.changedLines.at(0), 18_001);
  assert.equal(result.changedLines.at(-1), 38_000);
  const escaped = await fixture.content(c0Path);
  assert.ok(
    escaped && typeof escaped.content === "string" && escaped.truncated,
  );
  assert.ok(
    escaped.content.startsWith("\\u001b") && !escaped.content.includes("\x1b"),
  );
  assert.ok(Buffer.byteLength(JSON.stringify(escaped)) < 768 * 1024);
});

test("clips display content to the serialized reply budget", async () => {
  using state = orchestratorFixture("lo-files-json-");
  const path = "src/a";
  const raw = ('"'.repeat(999) + "\n").repeat(500);
  const fixture = await proposalFixture(state, {}, { [path]: raw });
  const result = await fixture.content(path);
  assert.ok(result && typeof result.content === "string");
  assert.equal(result.size, Buffer.byteLength(raw));
  assert.equal(result.truncated, true);
  assert.ok(result.content.endsWith("\n"));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 768 * 1024);
  assert.equal(result.changedLines.length, 500);
});

test("caps the number of list entries and counts omissions", async () => {
  using state = orchestratorFixture("lo-files-count-");
  const after = Object.fromEntries(
    Array.from({ length: 2003 }, (_, i) => [
      `src/file-${String(i).padStart(4, "0")}`,
      "x\n",
    ]),
  );
  const fixture = await proposalFixture(state, {}, after);
  const list = await fixture.files();
  assert.ok(isProposalFiles(list));
  assert.equal(list.files.length, 2000);
  assert.equal(list.omitted, 3);
});

test("masks credentials, withholds unmappable fields and disallows withheld paths", async () => {
  using state = orchestratorFixture("lo-files-screen-");
  const token = "sk-ant-" + "a".repeat(32);
  const privatePath = "src/" + token;
  const path = "src/a";
  const fixture = await proposalFixture(
    state,
    {},
    {
      [path]: `${token}\nunmappable-fixture-secret\ncontrols:\t\u202e\n`,
      [privatePath]: "regular content\n",
    },
  );
  const views = await Promise.all([
    fixture.files(),
    fixture.diff(path),
    fixture.content(path),
  ]);
  const [list, diff, content] = views;
  assert.ok(
    isProposalFiles(list) &&
      isProposalFileDiff(diff) &&
      isProposalFileContent(content),
  );
  assert.partialDeepStrictEqual(list.files[0], {
    path: { withheld: true },
    withheld: true,
  });
  assert.ok(
    diff.masked &&
      typeof diff.patch === "string" &&
      diff.patch.includes("+［伏せ字］\n"),
  );
  assert.ok(
    content.masked &&
      typeof content.content === "string" &&
      content.content.includes("controls:\t\\u202e"),
  );
  assert.ok(!JSON.stringify(views).includes(token));
  assert.equal(await fixture.diff(privatePath), null);
  assert.equal(await fixture.content(privatePath), null);
  const scan = async (...sources: readonly (string | Uint8Array)[]) => {
    if (
      sources.some((source) =>
        source.toString().includes("unmappable-fixture-secret"),
      )
    )
      throw new Error("no spans available");
  };
  for (const [reader, field] of [
    [proposalFileDiff, "patch"],
    [proposalFileContent, "content"],
  ] as const) {
    const result = await reader(
      state.store,
      state.root,
      fixture.id,
      path,
      scan,
    );
    assert.partialDeepStrictEqual(result, {
      [field]: { withheld: true },
      masked: false,
    });
    assert.ok(!JSON.stringify(result).includes("unmappable-fixture-secret"));
  }
  const crossField = async (...sources: readonly (string | Uint8Array)[]) => {
    if (
      sources.some((source) => source.toString().includes('"status":"added"'))
    )
      throw new Error("serialized reply blocked");
  };
  await assert.rejects(
    proposalFiles(state.store, state.root, fixture.id, crossField),
    { code: "credential-leak" },
  );
});

test("operator API round-trips each file read with its wire validator", async (t) => {
  using state = orchestratorFixture("lo-files-api-", realpathSync("/tmp"));
  const path = "src/a";
  const { id } = await proposalFixture(state, {}, { [path]: "new\n" });
  const requests = [
    ["proposal.files", { id }, isProposalFiles],
    ["proposal.fileDiff", { id, path }, isProposalFileDiff],
    ["proposal.fileContent", { id, path }, isProposalFileContent],
  ] as const;
  for (const [method, params, valid] of requests) {
    const reply = await dispatchOperatorProposalFiles(
      state.store,
      state.root,
      method,
      params,
    );
    assert.ok("result" in reply && valid(reply.result));
  }
  const api = await listenOperatorApi({
    stateDirectory: state.root,
    store: state.store,
    target: "/fixture",
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
    t.diagnostic(
      "Unix sockets are unavailable, so the three dispatch checks ran in process.",
    );
    return null;
  });
  if (!api) return;
  const socket = createConnection(join(state.root, "operator", "api.sock"));
  const reader = createInterface({ input: socket });
  const lines = reader[Symbol.asyncIterator]();
  try {
    await once(socket, "connect");
    for (const [i, [method, params, valid]] of requests.entries()) {
      socket.write(JSON.stringify({ id: i, method, params }) + "\n");
      const reply = JSON.parse((await lines.next()).value!);
      assert.equal(reply.id, i);
      assert.ok(valid(reply.result));
    }
  } finally {
    reader.close();
    socket.destroy();
    await api.close();
  }
});

test("preview supplies valid file reads for integration and host-check proposals", () => {
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  for (const id of [
    "proposal-import-integration",
    "proposal-host-check-1",
    "proposal-host-check-2",
  ]) {
    const proposal = methods["proposal.get"]({ id });
    const list = methods["proposal.files"]({ id });
    assert.ok(isProposalFiles(list));
    assert.equal(list.digest, proposal.digest);
    const path = list.files[0]?.path;
    assert.equal(typeof path, "string");
    if (typeof path !== "string") throw new Error("Missing preview path");
    assert.ok(isProposalFileDiff(methods["proposal.fileDiff"]({ id, path })));
    assert.ok(
      isProposalFileContent(methods["proposal.fileContent"]({ id, path })),
    );
  }
});

test("binds sections for paths that Git quotes in diff headers", async () => {
  using state = orchestratorFixture("lo-files-quoted-");
  const paths = ["src/日本語.txt", "src/with space.txt", 'src/q"uote.txt'];
  const fixture = await proposalFixture(
    state,
    Object.fromEntries(paths.map((path) => [path, "old\n"])),
    Object.fromEntries(paths.map((path) => [path, "new\n"])),
  );
  const legacyDiff = fixture.local([
    "diff",
    "--no-renames",
    "--text",
    "--full-index",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    fixture.base,
    fixture.candidate,
  ]);
  assert.equal(
    createHash("sha256")
      .update(legacyDiff + "\n")
      .digest("hex"),
    fixture.diffDigest,
  );
  const files = await fixture.files();
  assert.deepEqual(
    files?.files.map(({ path }) => path).sort(),
    [...paths].sort(),
  );
  for (const path of paths) {
    const diff = await fixture.diff(path);
    assert.equal(diff?.patch, "@@ -1 +1 @@\n-old\n+new\n");
    const content = await fixture.content(path);
    assert.equal(content?.content, "new\n");
  }
});

test("rename hints require equal non-empty blobs and equal modes", async () => {
  using state = orchestratorFixture("lo-files-rename-modes-");
  const fixture = await proposalFixture(
    state,
    {
      "src/empty-old": "",
      "src/mode-old": "same bytes\n",
      "src/link-old": { mode: "120000", text: "a" },
    },
    {
      "src/empty-new": "",
      "src/mode-new": { mode: "100755", text: "same bytes\n" },
      "src/link-new": "a",
    },
  );
  const list = await fixture.files();
  assert.ok(isProposalFiles(list));
  assert.equal(list.files.length, 6);
  for (const file of list.files) {
    assert.equal(file.renamedFrom, undefined);
    assert.equal(file.renamedTo, undefined);
  }
  assert.partialDeepStrictEqual(await fixture.content("src/mode-new"), {
    oldMode: "000000",
    newMode: "100755",
  });
});

test(
  "control paths use exactly their screened escaped selectors",
  gitFixtureTestOptions,
  async () => {
    using state = orchestratorFixture("lo-files-control-path-");
    const before = "src/a\u202e\u2028\u2066b";
    const escaped = "src/a\\u202e\\u2028\\u2066b";
    const privatePath = "src/z\u202e" + "sk-ant-" + "a".repeat(32);
    const fixture = await proposalFixture(
      state,
      {},
      {
        [before]: "visible\n",
        [privatePath]: "withheld\n",
      },
    );
    const list = await fixture.files();
    assert.ok(isProposalFiles(list));
    assert.deepEqual(
      list.files.map(({ path, escapedPath }) => [path, escapedPath]),
      [
        [{ withheld: true }, undefined],
        [escaped, true],
      ],
    );
    assert.equal((await fixture.diff(escaped))?.path, escaped);
    assert.partialDeepStrictEqual(await fixture.content(escaped), {
      path: escaped,
      content: "visible\n",
    });
    for (const path of [
      before,
      escaped.replace("202e", "202E"),
      privatePath,
      privatePath.replace("\u202e", "\\u202e"),
    ]) {
      assert.equal(await fixture.diff(path), null);
      assert.equal(await fixture.content(path), null);
    }
  },
);

test("default-ignorable paths require their exact escaped selectors", async () => {
  using state = orchestratorFixture("lo-files-ignorable-path-");
  const path = "src/a\u3164b";
  const escaped = "src/a\\u3164b";
  const fixture = await proposalFixture(state, {}, { [path]: "visible\n" });
  const list = await fixture.files();
  assert.ok(isProposalFiles(list));
  assert.deepEqual(
    list.files.map(({ path, escapedPath }) => [path, escapedPath]),
    [[escaped, true]],
  );
  const diff = await fixture.diff(escaped);
  const content = await fixture.content(escaped);
  assert.ok(isProposalFileDiff(diff) && isProposalFileContent(content));
  assert.equal(diff.path, escaped);
  assert.equal(content.path, escaped);
  assert.equal(await fixture.diff(path), null);
  assert.equal(await fixture.content(path), null);
  const scan = async (...sources: readonly (string | Uint8Array)[]) => {
    if (sources.some((source) => source === escaped))
      throw new Error("escaped path blocked");
  };
  const screened = await proposalFiles(
    state.store,
    state.root,
    fixture.id,
    scan,
  );
  assert.partialDeepStrictEqual(screened?.files[0], {
    path: { withheld: true },
    withheld: true,
  });
});

test(
  "CRLF, invalid UTF-8, and ignorable code points are reported or escaped",
  gitFixtureTestOptions,
  async () => {
    using state = orchestratorFixture("lo-files-text-fidelity-");
    const path = "src/a";
    const symlink = "src/link";
    const fixture = await proposalFixture(
      state,
      {
        [path]: "old\r\n",
      },
      {
        [path]: Buffer.concat([
          Buffer.from("line\t\u115f\ufe0f\u{e0100}\x01\r\r\n"),
          Buffer.from([0xff, 0x0d, 0x0a]),
        ]),
        "src/lone-cr": "ends in CR\r",
        [symlink]: { mode: "120000", text: Buffer.from([0x61, 0xff]) },
      },
    );
    const diff = await fixture.diff(path);
    const content = await fixture.content(path);
    const target = await fixture.diff(symlink);
    const targetContent = await fixture.content(symlink);
    assert.ok(isProposalFileDiff(diff) && isProposalFileContent(content));
    const expected = "line\t\\u115f\\ufe0f\\udb40\\udd00\\u0001\\u000d";
    assert.equal(diff.patch, `@@ -1 +1,2 @@\n-old\n+${expected}\n+�\n`);
    assert.equal(content.content, `${expected}\n�\n`);
    for (const view of [diff, content])
      assert.partialDeepStrictEqual(view, { crlf: true, invalidUtf8: true });
    assert.partialDeepStrictEqual(target, {
      newTarget: "a�",
      invalidUtf8: true,
    });
    const loneDiff = await fixture.diff("src/lone-cr");
    const loneContent = await fixture.content("src/lone-cr");
    assert.match(loneDiff?.patch as string, /ends in CR\\u000d/);
    assert.equal(loneContent?.content, "ends in CR\\u000d");
    assert.equal(loneDiff?.crlf, undefined);
    assert.equal(loneContent?.crlf, undefined);
    const scan = createCredentialScanner(
      { leakPatterns: ["No(?= newline at end of file)"] },
      state.root,
      () => {},
    );
    const maskedMarker = await proposalFileDiff(
      state.store,
      state.root,
      fixture.id,
      "src/lone-cr",
      scan,
    );
    assert.partialDeepStrictEqual(maskedMarker, { masked: true });
    assert.match(maskedMarker?.patch as string, /ends in CR\\u000d/);
    assert.partialDeepStrictEqual(targetContent, {
      content: "a�",
      invalidUtf8: true,
    });
  },
);

test(
  "mixed endings and CRLF to LF conversions preserve visible CRs",
  gitFixtureTestOptions,
  async () => {
    using state = orchestratorFixture("lo-files-mixed-crlf-");
    const mixed = "src/mixed";
    const converted = "src/converted";
    const unfinished = "src/unfinished";
    const fixture = await proposalFixture(
      state,
      { [converted]: "same\r\n" },
      {
        [mixed]: "first\r\n\r\nlast\n",
        [converted]: "same\n",
        [unfinished]: "first\r\nlast\r",
      },
    );
    assert.equal(
      (await fixture.diff(mixed))?.patch,
      "@@ -0,0 +1,3 @@\n+first\\u000d\n+\\u000d\n+last\n",
    );
    assert.equal(
      (await fixture.content(mixed))?.content,
      "first\\u000d\n\\u000d\nlast\n",
    );
    assert.equal(
      (await fixture.diff(converted))?.patch,
      "@@ -1 +1 @@\n-same\\u000d\n+same\n",
    );
    assert.match(
      String((await fixture.diff(unfinished))?.patch),
      /\+first\n\+last\\u000d\n/,
    );
    // Only the final line's own CR is content; the CRLF line is stripped.
    assert.equal((await fixture.diff(unfinished))?.crlf, true);
    for (const result of [
      await fixture.diff(mixed),
      await fixture.content(mixed),
      await fixture.diff(converted),
      await fixture.content(converted),
    ]) {
      assert.ok(result);
      assert.equal(result.crlf, undefined);
    }
    assert.partialDeepStrictEqual(await fixture.content(unfinished), {
      content: "first\nlast\\u000d",
      crlf: true,
    });
  },
);

test("whole-blob screening includes unchanged lines beyond the display cap and withholds blobs over 8 MiB", async () => {
  using state = orchestratorFixture("lo-files-content-screening-");
  const common = "unchanged line\n".repeat(40_000);
  const credentials =
    '"accessToken": "alpha",\n' +
    common +
    '"refreshToken": "beta",\n"expiresAt": 99\n';
  const huge = "another unchanged line\n".repeat(385_000);
  const fixture = await proposalFixture(
    state,
    {
      "src/a": "old\n" + credentials,
      "src/huge": "old\n" + huge,
    },
    {
      "src/a": "new\n" + credentials,
      "src/huge": "new\n" + huge,
    },
  );
  const content = await fixture.content("src/a");
  assert.ok(isProposalFileContent(content));
  assert.equal(content.masked, true);
  assert.equal(content.truncated, true);
  assert.equal(typeof content.content, "string");
  assert.match(String(content.content), /"accessToken": ［伏せ字］/);
  assert.doesNotMatch(String(content.content), /alpha/);
  const oversized = await fixture.content("src/huge");
  assert.ok(isProposalFileContent(oversized));
  assert.partialDeepStrictEqual(oversized, {
    tooLarge: true,
    content: { withheld: true },
  });
});

test("full diff scanning withholds cross-file credential fragments from otherwise clean reads", async () => {
  using state = orchestratorFixture("lo-files-cross-screening-");
  const fixture = await proposalFixture(
    state,
    {},
    {
      "src/a": '"accessToken": "alpha",\n' + "sk-ant-" + "a".repeat(32) + "\n",
      "src/b": '"refreshToken": "beta",\n',
      "src/c": '"expiresAt": 99\n',
    },
  );
  for (const path of ["src/a", "src/b", "src/c"]) {
    assert.partialDeepStrictEqual(await fixture.diff(path), {
      patch: { withheld: true },
      masked: false,
    });
    assert.partialDeepStrictEqual(await fixture.content(path), {
      content: { withheld: true },
      masked: false,
    });
  }
});

test("a pinned patch missing the changed blob index fails closed", async (t) => {
  using state = orchestratorFixture("lo-files-missing-index-");
  const original = LocalGitIntegration.prototype.diff;
  t.mock.method(
    LocalGitIntegration.prototype,
    "diff",
    async function (
      this: LocalGitIntegration,
      ...args: Parameters<LocalGitIntegration["diff"]>
    ) {
      const diff = await original.apply(this, args);
      return Buffer.from(
        Buffer.from(diff)
          .toString()
          .replace(/^index .*\n/m, ""),
      );
    },
  );
  const fixture = await proposalFixture(
    state,
    { "src/a": "old\n" },
    { "src/a": "new\n" },
  );
  await assert.rejects(fixture.diff("src/a"), {
    message: "Pinned diff metadata mismatch",
  });
});

for (const [name, alter] of [
  ["length", (diff: string) => diff + "\n"],
  ["hunk text", (diff: string) => diff.replace("+new\n", "+bad\n")],
] as const) {
  test(`a mismatch in decoded diff ${name} fails closed`, async (t) => {
    using state = orchestratorFixture("lo-files-decoded-offset-");
    const fixture = await proposalFixture(
      state,
      { "src/a": "old\n" },
      { "src/a": "new\n" },
    );
    const decode = TextDecoder.prototype.decode;
    t.mock.method(
      TextDecoder.prototype,
      "decode",
      function (this: TextDecoder, ...args: Parameters<TextDecoder["decode"]>) {
        const text = decode.apply(this, args);
        return text.startsWith("diff --git a/src/a ") ? alter(text) : text;
      },
    );
    for (const read of [
      fixture.files,
      () => fixture.diff("src/a"),
      () => fixture.content("src/a"),
    ])
      await assert.rejects(read(), {
        message: "Pinned diff metadata mismatch",
      });
  });
}

test("the file list stays within the serialized 640 KiB budget", async () => {
  using state = orchestratorFixture("lo-files-list-budget-");
  const after = Object.fromEntries(
    Array.from({ length: 1850 }, (_, index) => [
      `src/${index}-${"x".repeat(225)}`,
      { mode: "100755" as const, text: "x\n" },
    ]),
  );
  const before = Object.fromEntries(
    Object.keys(after).map((path) => [path, "x\n"]),
  );
  const fixture = await proposalFixture(state, before, after);
  const list = await fixture.files();
  assert.ok(isProposalFiles(list));
  assert.ok(Buffer.byteLength(JSON.stringify(list)) <= 640 * 1024);
  assert.ok(list.omitted > 0);
  assert.equal(list.files.length + list.omitted, 1850);
});

test("blobPrefix clears its timer when Git fails to spawn", async (t) => {
  using state = orchestratorFixture("lo-files-blob-spawn-");
  const reader = new LocalGitIntegration({
    binary: join(state.root, "missing-git"),
    repository: state.root,
    stagingRoot: state.root,
    branch: "test",
  });
  const oid = "a".repeat(40);
  t.mock.method(reader, "blobSizes", async () => new Map([[oid, 3]]));
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  let timer: ReturnType<typeof set> | undefined;
  let cleared = false;
  t.mock.method(globalThis, "setTimeout", (...args: Parameters<typeof set>) => {
    const value = set(...args);
    if (args[1] === 10_000) timer = value;
    return value;
  });
  t.mock.method(
    globalThis,
    "clearTimeout",
    (value: Parameters<typeof clear>[0]) => {
      if (timer !== undefined && value === timer) cleared = true;
      clear(value);
    },
  );
  await assert.rejects(reader.blobPrefix(oid, 2), { code: "git-failed" });
  assert.equal(cleared, true);
});

test("a credential in one file masks that file and leaves other files readable", async () => {
  using state = orchestratorFixture("lo-files-other-file-");
  const token = "sk-ant-" + "a".repeat(32);
  const fixture = await proposalFixture(
    state,
    {},
    { "src/a": `key ${token}\n`, "src/b": "plain\n" },
  );
  const secret = await fixture.diff("src/a");
  assert.equal(secret?.masked, true);
  assert.ok(!JSON.stringify(secret).includes(token));
  assert.partialDeepStrictEqual(await fixture.diff("src/b"), {
    patch: "@@ -0,0 +1 @@\n+plain\n",
    masked: false,
  });
  assert.partialDeepStrictEqual(await fixture.content("src/b"), {
    content: "plain\n",
  });
});

test("a localized removal is masked in the patch and releases clean candidate content", async () => {
  using state = orchestratorFixture("lo-files-removed-credential-");
  const token = "sk-ant-" + "a".repeat(32);
  const path = "src/a";
  const fixture = await proposalFixture(
    state,
    { [path]: `${token}\nplain\n` },
    { [path]: "plain\n" },
  );
  const diff = await fixture.diff(path);
  assert.partialDeepStrictEqual(diff, {
    patch: "@@ -1,2 +1 @@\n-［伏せ字］\n plain\n",
    masked: true,
  });
  assert.partialDeepStrictEqual(await fixture.content(path), {
    content: "plain\n",
    masked: false,
  });
});

test("content stays withheld when removed lines complete a match on a kept line", async () => {
  using state = orchestratorFixture("lo-files-context-rule-");
  const fixture = await proposalFixture(
    state,
    { "src/a": '"refreshToken": "beta",\n"expiresAt": 99,\n' },
    { "src/a": '"accessToken": "alpha-value",\n' },
  );
  const diff = await fixture.diff("src/a");
  assert.ok(!JSON.stringify(diff).includes("alpha-value"));
  const content = await fixture.content("src/a");
  assert.ok(!JSON.stringify(content).includes("alpha-value"));
  assert.deepEqual(content?.content, { withheld: true });
});

test("a CRLF file without a final newline keeps uniform CR stripping", async () => {
  using state = orchestratorFixture("lo-files-crlf-eof-");
  const fixture = await proposalFixture(state, {}, { "src/a": "a\r\nb" });
  assert.partialDeepStrictEqual(await fixture.diff("src/a"), {
    patch: "@@ -0,0 +1,2 @@\n+a\n+b\n\\ No newline at end of file\n",
    crlf: true,
  });
  assert.partialDeepStrictEqual(await fixture.content("src/a"), {
    content: "a\nb",
    crlf: true,
  });
});
