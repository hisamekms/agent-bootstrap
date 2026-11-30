import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { realpathSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { createPreviewMethods } from "../spike/operator-ui/preview-fixtures.ts";
import { goalBranch } from "../src/local-orchestrator/model.ts";
import {
  dispatchOperatorProposalFiles,
  listenOperatorApi,
} from "../src/local-orchestrator/operator-api.ts";
import {
  proposalFileContent,
  proposalFileDiff,
  proposalFiles,
} from "../src/local-orchestrator/proposal-files.ts";
import { localGit } from "../src/local-orchestrator/tasks.ts";
import {
  isProposalFileContent,
  isProposalFileDiff,
  isProposalFiles,
} from "../src/operator-ui/web/protocol.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

type Tree = Record<
  string,
  string | Buffer | { mode: "100755" | "120000"; text: string }
>;
const host = { kind: "host" } as const;
const budgets = { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 };

async function proposalFixture(
  state: ReturnType<typeof orchestratorFixture>,
  before: Tree,
  after: Tree,
  options: { protectedPaths?: string[]; wrongDigest?: boolean } = {},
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
        paths: ["src/"],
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
          changedPaths.map((path) => (path.startsWith("src/") ? "src/" : path)),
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

test("reads only exact changed paths from the pinned commits", async () => {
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
  for (const method of ["proposal.fileDiff", "proposal.fileContent"] as const) {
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
  assert.equal(diff.patch, "@@ -1,3 +1,3 @@\n one\n-old\n+new\tword\n three\n");
  assert.equal(content.content, "one\nnew\tword\nthree\n");
  assert.deepEqual(content.changedLines, [2]);
  fixture.checkoutAndMoveBranch();
  assert.deepEqual(await read(), views);
});

test("rejects a mismatched pinned diff digest", async () => {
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
});

test("classifies binary, rename, delete, add, symlink and mode-only changes", async () => {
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
    patch: null,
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
    patch: "",
  });
});

test("binds host-check previews and prioritizes protected paths", async () => {
  using state = orchestratorFixture("lo-files-host-");
  const fixture = await proposalFixture(
    state,
    { "src/a": "before\n" },
    {
      "src/a": "after\n",
      "src/z": "protected\n",
    },
    { protectedPaths: ["src/z"] },
  );
  const list = await fixture.files();
  assert.ok(isProposalFiles(list));
  assert.equal(list.kind, "host-check");
  assert.partialDeepStrictEqual(list.files[0], {
    path: "src/z",
    humanReview: true,
    outOfScope: false,
  });
  assert.ok(isProposalFileDiff(await fixture.diff("src/z")));
  assert.ok(isProposalFileContent(await fixture.content("src/z")));
});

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
  assert.ok(Buffer.byteLength(JSON.stringify(escaped)) < 900 * 1024);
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
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 900 * 1024);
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
  assert.partialDeepStrictEqual(list.files[1], {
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
